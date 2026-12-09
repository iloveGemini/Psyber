import {
  mergeWebSearchConfig,
  type PsyberConfig,
  type WebSearchConfig,
} from "../core/config.ts";
import type { StoredCredentials } from "../core/credentials.ts";
import { redactSecrets } from "../core/redact.ts";
import type { ToolExecutionContext, ToolRegistry } from "../tools/registry.ts";

export const TAVILY_SEARCH_ENDPOINT = "https://api.tavily.com/search";
export const MAX_WEB_SEARCH_QUERY_CHARS = 400;
export const MAX_WEB_SEARCH_SNIPPET_CHARS = 800;
export const MAX_WEB_SEARCH_OUTPUT_CHARS = 8_000;

export interface RegisterWebSearchDeps {
  getConfig: () => PsyberConfig;
  loadCredentials: () => Promise<StoredCredentials>;
  fetchImpl?: typeof fetch;
  /** 可覆盖端点地址（仅用于离线单测） */
  tavilyEndpoint?: string;
}

interface TavilySearchResultItem {
  title?: string;
  url?: string;
  content?: string;
  published_date?: string;
  score?: number;
}

interface TavilySearchResponse {
  answer?: string;
  results?: TavilySearchResultItem[];
}

/** 判定内置联网搜索当前是否满足常驻 Tier 1 条件（开关开启且已配置对应服务商 Key） */
export function isWebSearchReady(
  cfg: PsyberConfig | undefined,
  creds: StoredCredentials | undefined,
): boolean {
  const ws = mergeWebSearchConfig(cfg?.webSearch);
  if (!ws.enabled) return false;
  if (ws.provider === "tavily") {
    return Boolean(creds?.tavilyApiKey?.trim());
  }
  return false;
}

function clampMaxResults(raw: unknown, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return Math.max(1, Math.min(10, Math.floor(fallback)));
  }
  return Math.max(1, Math.min(10, Math.floor(raw)));
}

function normalizeTopic(raw: unknown): "general" | "news" {
  return raw === "news" ? "news" : "general";
}

function normalizeTimeRange(raw: unknown): "day" | "week" | "month" | "year" | undefined {
  if (raw === "day" || raw === "week" || raw === "month" || raw === "year") {
    return raw;
  }
  return undefined;
}

function formatTavilyResults(query: string, data: TavilySearchResponse): string {
  const sections: string[] = [];
  const answer = typeof data.answer === "string" ? data.answer.trim() : "";
  if (answer) {
    sections.push(`综合摘要：${answer}`);
  }
  const items = Array.isArray(data.results) ? data.results : [];
  if (items.length > 0) {
    const lines: string[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const title = (typeof item.title === "string" && item.title.trim()) || "（无标题）";
      const url = typeof item.url === "string" ? item.url.trim() : "";
      const published =
        typeof item.published_date === "string" && item.published_date.trim()
          ? ` · ${item.published_date.trim()}`
          : "";
      const rawSnippet = typeof item.content === "string" ? item.content.replace(/\s+/g, " ").trim() : "";
      const snippet =
        rawSnippet.length > MAX_WEB_SEARCH_SNIPPET_CHARS
          ? `${rawSnippet.slice(0, MAX_WEB_SEARCH_SNIPPET_CHARS)}…`
          : rawSnippet;
      const head = url ? `${i + 1}. **${title}**${published}\n   ${url}` : `${i + 1}. **${title}**${published}`;
      lines.push(snippet ? `${head}\n   ${snippet}` : head);
    }
    sections.push(lines.join("\n\n"));
  }
  if (sections.length === 0) {
    return `未搜索到与「${query}」相关的公开网页结果。`;
  }
  const full = sections.join("\n\n");
  if (full.length <= MAX_WEB_SEARCH_OUTPUT_CHARS) {
    return full;
  }
  return `${full.slice(0, MAX_WEB_SEARCH_OUTPUT_CHARS)}\n…（搜索结果已截断，原始长度 ${full.length} 字符）`;
}

async function executeTavilySearch(
  params: {
    query: string;
    topic: "general" | "news";
    timeRange?: "day" | "week" | "month" | "year";
    maxResults: number;
    apiKey: string;
    wsConfig: WebSearchConfig;
    endpoint: string;
    fetchImpl: typeof fetch;
    signal?: AbortSignal;
  },
): Promise<{ ok: boolean; output: string }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, params.wsConfig.timeoutMs);

  const onParentAbort = () => controller.abort();
  if (params.signal) {
    if (params.signal.aborted) {
      clearTimeout(timer);
      return { ok: false, output: "联网搜索已中止。" };
    }
    params.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  try {
    const payload: Record<string, unknown> = {
      query: params.query,
      topic: params.topic,
      max_results: params.maxResults,
      search_depth: "basic",
      include_answer: true,
    };
    if (params.timeRange) {
      payload.time_range = params.timeRange;
    }

    const resp = await params.fetchImpl(params.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${params.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (resp.status === 401 || resp.status === 403) {
      return {
        ok: false,
        output: "联网搜索鉴权失败（Tavily API Key 无效或额度不足），请到设置中核对密钥。",
      };
    }
    if (resp.status === 429) {
      return {
        ok: false,
        output: "联网搜索暂时触发频控（429），请稍后再试。",
      };
    }
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      const safeErr = redactSecrets(errText.slice(0, 200)).text.trim();
      return {
        ok: false,
        output: safeErr
          ? `联网搜索服务返回异常（HTTP ${resp.status}）：${safeErr}`
          : `联网搜索服务返回异常（HTTP ${resp.status}）。`,
      };
    }

    let data: TavilySearchResponse;
    try {
      data = (await resp.json()) as TavilySearchResponse;
    } catch {
      return { ok: false, output: "联网搜索返回了无法解析的响应格式。" };
    }
    return { ok: true, output: formatTavilyResults(params.query, data) };
  } catch (err) {
    if (timedOut) {
      return {
        ok: false,
        output: `联网搜索超时（超过 ${Math.round(params.wsConfig.timeoutMs / 1000)} 秒），请稍后重试。`,
      };
    }
    if (params.signal?.aborted) {
      return { ok: false, output: "联网搜索已中止。" };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, output: `联网搜索请求失败：${redactSecrets(msg).text}` };
  } finally {
    clearTimeout(timer);
    if (params.signal) {
      params.signal.removeEventListener("abort", onParentAbort);
    }
  }
}

/**
 * 注册内置原生 Tier 1 联网搜索工具 `web_search`。
 * 仅在配置启用且对应服务商 Key 就绪时注册，避免未配置时白占 Static Prefix；
 * 外部 MCP 抖动重连也不会影响它的常驻稳定性。
 */
export function registerWebSearchTool(
  registry: ToolRegistry,
  deps: RegisterWebSearchDeps,
): void {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const endpoint = deps.tavilyEndpoint ?? TAVILY_SEARCH_ENDPOINT;

  registry.register({
    name: "web_search",
    tier: 1,
    security: "auto",
    description:
      "联网实时搜索公开网页与新闻（返回摘要与链接；需要精读某条网页全文时再配合扩展工具 web_fetch）。",
    tags: ["web", "search", "network", "tavily", "联网", "搜索", "新闻", "查资料"],
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        topic: { type: "string", enum: ["general", "news"] },
        time_range: { type: "string", enum: ["day", "week", "month", "year"] },
        max_results: { type: "integer" },
      },
      required: ["query"],
    },
    execute: async (args, ctx: ToolExecutionContext) => {
      const rawQuery = typeof args.query === "string" ? args.query.trim() : "";
      if (!rawQuery) {
        return { ok: false, output: "web_search 缺少搜索关键词 query。" };
      }
      const query = rawQuery.slice(0, MAX_WEB_SEARCH_QUERY_CHARS);
      const wsConfig = mergeWebSearchConfig(deps.getConfig()?.webSearch);
      if (!wsConfig.enabled) {
        return { ok: false, output: "内置联网搜索已在设置中关闭。" };
      }

      const creds = await deps.loadCredentials();
      const apiKey = creds.tavilyApiKey?.trim() ?? "";
      if (!apiKey) {
        return { ok: false, output: "尚未配置 Tavily API Key，无法执行联网搜索。" };
      }

      const topic = normalizeTopic(args.topic);
      const timeRange = normalizeTimeRange(args.time_range);
      const maxResults = clampMaxResults(args.max_results, wsConfig.defaultMaxResults);

      return executeTavilySearch({
        query,
        topic,
        timeRange,
        maxResults,
        apiKey,
        wsConfig,
        endpoint,
        fetchImpl,
        signal: ctx.signal,
      });
    },
  });
}

/**
 * 按最新配置与凭证热同步 `web_search` 在 ToolRegistry 中的注册状态：
 * 就绪时注册为 Tier 1，停用或清空密钥时立即注销。
 */
export function syncWebSearchToolRegistration(
  registry: ToolRegistry,
  cfg: PsyberConfig,
  creds: StoredCredentials,
  deps: RegisterWebSearchDeps,
): boolean {
  if (isWebSearchReady(cfg, creds)) {
    if (!registry.get("web_search")) {
      registerWebSearchTool(registry, deps);
    }
    return true;
  }
  registry.unregister("web_search");
  return false;
}
