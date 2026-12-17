import type { Database } from "bun:sqlite";
import { redactSecrets } from "../../core/redact.ts";
import type { ChatModelClient } from "../../llm/client.ts";
import { parseScreenProgress, type HubPlotSource } from "./types.ts";

const HUB_PLOT_SYSTEM_PROMPT = [
  "你是一个客观简洁的观影档案分集剧情整理器（无记忆、只看输入材料）。",
  "请仅根据下方本场伴看已经记录下来的逐轮客观剧情摘要，按时间顺序合并成一段连贯、客观的剧情梗概。",
  "要求：",
  "1. 篇幅控制：若为单集剧集/综艺，控制在 150–300 字；若为完整电影（「正片」），控制在 250–500 字，确保从开端到结尾完整覆盖，不虎头蛇尾；",
  "2. 严格人名规范：优先并统一使用「已核实角色名单」中的标准中文人名，严禁中英混杂或输出汉语拼音人名（如 Yi Qin'e、Hu Sanyuan 等一律写标准中文名）；若各片段中同一角色存在明显 OCR 同音误字或译名抖动，以「已核实角色名单」为准统一纠偏；",
  "3. 过滤无关噪音：彻底忽略片尾演职员滚动字幕、职员表、出品方、下集预告、广告弹窗与播放器界面提示，绝不写入剧情梗概；",
  "4. 严禁凭常识或外部知识补写输入里没出现的剧情、结局或未出场人物，绝不剧透；",
  "5. 绝不使用第一人称，不写观后感、不评价演员演技、不复述观众闲聊；",
  "6. 保持自然流畅的中文叙述，不加 Markdown 标题或多余前缀。",
].join("\n");

const HUB_PLOT_CHUNK_SYSTEM_PROMPT = [
  "你是一个客观简洁的观影档案阶段剧情压缩器（无记忆、只看输入材料）。",
  "下方是同一集/同一部电影中的连续一段观影记录片段，请按时间顺序提炼出这一阶段的客观剧情进展与关键转折（100–200 字）。",
  "要求：",
  "1. 严格使用「已核实角色名单」中的标准中文人名，绝不混用汉语拼音或英文字母拼写中文人名；",
  "2. 彻底忽略片尾演职员表、下集预告与播放器提示；",
  "3. 只保留已演出的客观事实，不补写、不评价、不加标题。",
].join("\n");

const MAX_PLOT_BODY_CHARS = 1000;
const SINGLE_PASS_SNIPPETS_CHAR_LIMIT = 3500;
const MAP_CHUNK_CHAR_LIMIT = 3000;
const DEFAULT_PLOT_TIMEOUT_MS = 45_000;
const DEFAULT_PLOT_MAX_ATTEMPTS = 2;
const DEFAULT_PLOT_RETRY_DELAY_MS = 3_000;

const PURE_NOISE_SNIPPET_RE =
  /^(?:(?:本段)?(?:仅|只)?(?:显示|包含|出现)?(?:片头|片尾|演职员表|职员表|字幕滚动|下集预告|预告片|暂停|加载中|无实质剧情|无新剧情)[。！!.\s]*)$/;

const CREDITS_NOISE_TOKEN_RE =
  /(?:片尾字幕|演职员表?|职员表|滚动字幕|出品人|总?制片人|监制|联合出品|下集预告|预告片|敬请期待|版权所有)/g;

function isNoisePlotSnippet(text: string): boolean {
  const clean = text.trim();
  if (!clean) return true;
  if (PURE_NOISE_SNIPPET_RE.test(clean)) return true;
  if (clean.length < 12 && /(?:片尾|演职员|下集预告|无字幕|暂无字幕|暂停中)/.test(clean)) {
    return true;
  }
  if (clean.length <= 90) {
    const matches = clean.match(CREDITS_NOISE_TOKEN_RE);
    if (matches && new Set(matches).size >= 2) {
      return true;
    }
  }
  return false;
}

export interface DigestPlotSynthesizerOptions {
  /** 单次摘要模型调用超时（毫秒，默认 45_000） */
  timeoutMs?: number;
  /** 最大尝试次数（默认 2，即首调失败/超时后自动短退避重试 1 次） */
  maxAttempts?: number;
  /** 两次尝试间的退避间隔（毫秒，默认 3_000） */
  retryDelayMs?: number;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface CollectedEpisodeGroup {
  anchorLabel: string;
  anchorOrder: number;
  snippets: string[];
}

export interface HubPlotSynthesizeInput {
  title: string;
  anchorLabel: string;
  snippets: string[];
  verifiedCharacters?: string[];
  signal?: AbortSignal;
}

export type HubPlotSynthesizerFn = (input: HubPlotSynthesizeInput) => Promise<string | null>;

interface RawSessionEventRow {
  id: string;
  seq: number;
  kind: string;
  content: string;
  metadata: string | null;
}

function extractFallbackWeavedSnippet(snap?: Record<string, unknown>): string {
  if (!snap || !Array.isArray(snap.weavedTimeline)) return "";
  const lines = snap.weavedTimeline
    .filter((x): x is string => typeof x === "string")
    .map((x) => x.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !line.startsWith("📍") &&
        line !== "[更早台词]" &&
        line !== "- (近期无台词)",
    );
  if (lines.length === 0) return "";
  const joined = lines.join(" / ");
  return joined.length > 420 ? `${joined.slice(0, 419)}…` : joined;
}

/**
 * 收集一场伴看 [sinceEventId, untilEventId] 内所有客观剧情片段：
 * - 用户/唤醒事件的 metadata.cinemaDigest（逐轮伴看摘要）；若当轮摘要缺失但有有效台词时间轴，回退提取精简台词片段
 * - kind='cinema_relay' 的前情收拢摘要（优先 summarized=true；未成功摘要时回退提取裁剪后的原始台词）
 * 按集标签分组，并保留每组最大进度坐标（至少为 1，保证未看观众触发防剧透）。
 */
export function collectCinemaSessionPlotGroups(
  db: Database,
  opts: {
    activitySessionId: string;
    title: string;
    sinceEventId?: string | null;
    untilEventId?: string | null;
    fallbackProgressValue?: number;
    fallbackEpisodeLabel?: string;
  },
): CollectedEpisodeGroup[] {
  const startRow = opts.sinceEventId
    ? (db.query("SELECT seq FROM events WHERE id = ?").get(opts.sinceEventId) as { seq: number } | null)
    : null;
  const endRow = opts.untilEventId
    ? (db.query("SELECT seq FROM events WHERE id = ?").get(opts.untilEventId) as { seq: number } | null)
    : null;

  let rows: RawSessionEventRow[] = [];
  if (startRow && endRow && endRow.seq >= startRow.seq) {
    rows = db
      .query(
        `SELECT id, seq, kind, content, metadata FROM events
         WHERE seq >= ? AND seq <= ? AND status != 'deleted'
         ORDER BY seq ASC`,
      )
      .all(startRow.seq, endRow.seq) as RawSessionEventRow[];
  } else {
    rows = db
      .query(
        `SELECT id, seq, kind, content, metadata FROM events
         WHERE activity = 'cinema' AND status != 'deleted'
         ORDER BY seq ASC`,
      )
      .all() as RawSessionEventRow[];
  }

  const groups = new Map<string, { anchorOrder: number; snippets: string[]; seen: Set<string> }>();
  const addSnippet = (label: string, anchorOrder: number, rawText: string) => {
    const cleaned = redactSecrets(rawText.replace(/\s+/g, " ").trim()).text;
    if (!cleaned || isNoisePlotSnippet(cleaned)) return;
    const key = label.trim() || "正片";
    let g = groups.get(key);
    if (!g) {
      g = { anchorOrder: Math.max(1, anchorOrder), snippets: [], seen: new Set() };
      groups.set(key, g);
    }
    if (anchorOrder > g.anchorOrder) {
      g.anchorOrder = anchorOrder;
    }
    if (!g.seen.has(cleaned)) {
      g.seen.add(cleaned);
      g.snippets.push(cleaned);
    }
  };

  const fallbackOrder = Math.max(1, opts.fallbackProgressValue ?? 0);
  const fallbackLabel = opts.fallbackEpisodeLabel?.trim() || "正片";

  for (const row of rows) {
    let meta: Record<string, unknown> = {};
    if (row.metadata) {
      try {
        const parsed = JSON.parse(row.metadata);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          meta = parsed as Record<string, unknown>;
        }
      } catch {
        meta = {};
      }
    }

    // 若未用 seq 边界，严格要求带相同 activitySessionId，防止历史其他场次事件混入
    if (!startRow || !endRow || endRow.seq < startRow.seq) {
      if (meta.activitySessionId !== opts.activitySessionId) {
        continue;
      }
    }

    if (row.kind === "cinema_relay") {
      if (meta.activitySessionId && meta.activitySessionId !== opts.activitySessionId) continue;
      const rawRelay = row.content.trim();
      if (!rawRelay) continue;
      const text =
        meta.summarized === true
          ? rawRelay
          : rawRelay.length > 600
            ? `${rawRelay.slice(0, 599)}…`
            : rawRelay;
      const parsed = parseScreenProgress({
        title: typeof meta.title === "string" ? meta.title : opts.title,
        episodeTitle: typeof meta.episodeTitle === "string" ? meta.episodeTitle : undefined,
        progress: typeof meta.progress === "string" ? meta.progress : undefined,
      });
      const label = parsed.episodeGroupLabel !== "正片" ? parsed.episodeGroupLabel : fallbackLabel;
      const order = parsed.progressValue > 0 ? parsed.progressValue : fallbackOrder;
      addSnippet(label, order, text);
      continue;
    }

    const snap =
      meta.cinemaSnapshot && typeof meta.cinemaSnapshot === "object" && !Array.isArray(meta.cinemaSnapshot)
        ? (meta.cinemaSnapshot as Record<string, unknown>)
        : undefined;

    if (typeof meta.cinemaDigest === "string" && meta.cinemaDigest.trim().length > 0) {
      const parsed = parseScreenProgress({
        title: typeof snap?.title === "string" ? snap.title : opts.title,
        episodeTitle: typeof snap?.episodeTitle === "string" ? snap.episodeTitle : undefined,
        progress: typeof snap?.progress === "string" ? snap.progress : undefined,
        positionSec: typeof snap?.positionSec === "number" ? snap.positionSec : undefined,
      });
      const label = parsed.episodeGroupLabel !== "正片" ? parsed.episodeGroupLabel : fallbackLabel;
      const order = parsed.progressValue > 0 ? parsed.progressValue : fallbackOrder;
      addSnippet(label, order, meta.cinemaDigest);
    } else if (snap) {
      // 当轮 cinemaDigest 失败或跳过时，回退从伴看快照提取精简台词时间轴，避免整段遗漏
      const fallbackText = extractFallbackWeavedSnippet(snap);
      if (fallbackText.length >= 16) {
        const parsed = parseScreenProgress({
          title: typeof snap.title === "string" ? snap.title : opts.title,
          episodeTitle: typeof snap.episodeTitle === "string" ? snap.episodeTitle : undefined,
          progress: typeof snap.progress === "string" ? snap.progress : undefined,
          positionSec: typeof snap.positionSec === "number" ? snap.positionSec : undefined,
        });
        const label = parsed.episodeGroupLabel !== "正片" ? parsed.episodeGroupLabel : fallbackLabel;
        const order = parsed.progressValue > 0 ? parsed.progressValue : fallbackOrder;
        addSnippet(label, order, fallbackText);
      }
    }
  }

  return Array.from(groups.entries()).map(([anchorLabel, g]) => ({
    anchorLabel,
    anchorOrder: g.anchorOrder,
    snippets: g.snippets,
  }));
}

/** 按字符预算将长片段列表切分为顺序分段（绝不截断单个片段尾部，避免电影/长剧后半段丢失） */
function chunkNumberedSnippets(snippets: string[], maxChunkChars: number): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentChars = 0;

  for (let i = 0; i < snippets.length; i += 1) {
    const line = `${i + 1}. ${snippets[i]!}`;
    if (current.length > 0 && currentChars + line.length + 1 > maxChunkChars) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(line);
    currentChars += line.length + 1;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

/** 构造基于 digest 模型槽位的无记忆分集剧情合成器（超长片段自动两阶段 Map-Reduce 合成 + 内置短退避重试） */
export function createDigestPlotSynthesizer(
  digestModel: ChatModelClient,
  opts: DigestPlotSynthesizerOptions = {},
): HubPlotSynthesizerFn {
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.floor(opts.timeoutMs)
      : DEFAULT_PLOT_TIMEOUT_MS;
  const maxAttempts =
    typeof opts.maxAttempts === "number" && Number.isFinite(opts.maxAttempts) && opts.maxAttempts >= 1
      ? Math.min(4, Math.floor(opts.maxAttempts))
      : DEFAULT_PLOT_MAX_ATTEMPTS;
  const retryDelayMs =
    typeof opts.retryDelayMs === "number" && Number.isFinite(opts.retryDelayMs) && opts.retryDelayMs >= 0
      ? Math.floor(opts.retryDelayMs)
      : DEFAULT_PLOT_RETRY_DELAY_MS;

  const callDigestOnce = async (
    systemPrompt: string,
    promptText: string,
    maxTokens: number,
    signal?: AbortSignal,
  ): Promise<string | null> => {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (signal?.aborted) return null;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("PLOT_DIGEST_TIMEOUT")), timeoutMs);
      const onParentAbort = () => controller.abort(signal?.reason);
      if (signal) {
        if (signal.aborted) controller.abort(signal.reason);
        else signal.addEventListener("abort", onParentAbort, { once: true });
      }

      let failed = false;
      try {
        let text = "";
        for await (const chunk of digestModel.stream({
          systemPrompt,
          messages: [
            {
              role: "user",
              content: promptText,
              timestamp: Date.now(),
            },
          ],
          tools: [],
          maxTokens,
          thinkingLevel: "off",
          signal: controller.signal,
        })) {
          if (controller.signal.aborted) {
            failed = true;
            break;
          }
          if (chunk.type === "error") {
            if (chunk.retryable === false) {
              return null;
            }
            failed = true;
            break;
          }
          if (chunk.type === "text_delta") {
            text += chunk.delta;
          }
        }
        if (!failed && !controller.signal.aborted) {
          const cleaned = redactSecrets(text.replace(/\s+/g, " ").trim()).text;
          if (cleaned) {
            return cleaned.length > MAX_PLOT_BODY_CHARS
              ? `${cleaned.slice(0, MAX_PLOT_BODY_CHARS - 1)}…`
              : cleaned;
          }
        }
      } catch {
        // 本次尝试超时或模型异常，若还有剩余次数则退避重试
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onParentAbort);
      }

      if (signal?.aborted) return null;
      if (attempt < maxAttempts) {
        const waited = await sleepWithAbort(retryDelayMs * attempt, signal);
        if (!waited) return null;
      }
    }
    return null;
  };

  return async (input) => {
    if (input.snippets.length === 0) return null;
    if (input.signal?.aborted) return null;

    const isMovie = input.anchorLabel.trim() === "正片";
    const lengthGuide = isMovie ? "250–500 字" : "150–300 字";
    const charHeader =
      input.verifiedCharacters && input.verifiedCharacters.length > 0
        ? `已核实角色名单（请严格统一使用以下中文名）：\n${input.verifiedCharacters.slice(0, 20).join("\n")}`
        : "";

    const numbered = input.snippets.map((s, i) => `${i + 1}. ${s}`);
    const fullBody = numbered.join("\n");

    // 短/中等长度直接单轮合成
    if (fullBody.length <= SINGLE_PASS_SNIPPETS_CHAR_LIMIT) {
      const parts = [
        `作品：《${input.title}》 · 位置：${input.anchorLabel}`,
        ...(charHeader ? [charHeader] : []),
        `本场伴看已记录的逐轮客观剧情片段：\n${fullBody}`,
        `请基于以上片段合并成连贯、客观的剧情梗概（${lengthGuide}，严禁补充未演内容，忽略演职员表与下集预告）。`,
      ];
      return callDigestOnce(HUB_PLOT_SYSTEM_PROMPT, parts.join("\n\n"), isMovie ? 768 : 512, input.signal);
    }

    // 超长片段（如完整电影或超长单集）：两阶段 Map-Reduce 分段压缩再汇总，彻底消除 6000 字硬截断丢尾部问题
    const chunks = chunkNumberedSnippets(input.snippets, MAP_CHUNK_CHAR_LIMIT);
    const stageSummaries: string[] = [];
    for (let idx = 0; idx < chunks.length; idx += 1) {
      if (input.signal?.aborted) return null;
      const chunkLines = chunks[idx]!;
      const mapParts = [
        `作品：《${input.title}》 · 位置：${input.anchorLabel} · 第 ${idx + 1}/${chunks.length} 段`,
        ...(charHeader ? [charHeader] : []),
        `本段观影记录：\n${chunkLines.join("\n")}`,
        "请按时间顺序压缩提炼这一阶段的客观剧情进展（100–200 字，仅基于本段内容）。",
      ];
      const stageOut = await callDigestOnce(
        HUB_PLOT_CHUNK_SYSTEM_PROMPT,
        mapParts.join("\n\n"),
        384,
        input.signal,
      );
      if (stageOut) {
        stageSummaries.push(`【第 ${idx + 1} 阶段】${stageOut}`);
      } else {
        // 单段失败时保底保留该段精简原文，绝不静默丢弃整段剧情
        const fallbackSlice = chunkLines.join(" ").slice(0, 320);
        stageSummaries.push(`【第 ${idx + 1} 阶段】${fallbackSlice}`);
      }
    }

    if (stageSummaries.length === 0 || input.signal?.aborted) return null;

    const reduceParts = [
      `作品：《${input.title}》 · 位置：${input.anchorLabel}`,
      ...(charHeader ? [charHeader] : []),
      `按时间顺序整理的各阶段客观剧情摘要：\n${stageSummaries.join("\n")}`,
      `请将以上全部阶段摘要合并为一段连贯、完整的客观剧情梗概（${lengthGuide}，覆盖全片/全集起承转合，严禁补充未演内容，忽略演职员表与下集预告）。`,
    ];
    return callDigestOnce(
      HUB_PLOT_SYSTEM_PROMPT,
      reduceParts.join("\n\n"),
      isMovie ? 768 : 512,
      input.signal,
    );
  };
}

/** 合并整集剧情：优先用无记忆 digest 槽位合成；不可用或失败时降级为逐条实录拼接 */
export async function buildEpisodePlotBody(opts: {
  title: string;
  anchorLabel: string;
  snippets: string[];
  verifiedCharacters?: string[];
  synthesizer?: HubPlotSynthesizerFn;
  signal?: AbortSignal;
}): Promise<{ body: string; source: HubPlotSource } | null> {
  if (opts.snippets.length === 0) return null;
  if (opts.synthesizer) {
    try {
      const merged = await opts.synthesizer({
        title: opts.title,
        anchorLabel: opts.anchorLabel,
        snippets: opts.snippets,
        verifiedCharacters: opts.verifiedCharacters,
        signal: opts.signal,
      });
      if (merged && merged.trim().length > 0) {
        return { body: merged.trim(), source: "cinema_digest" };
      }
    } catch {
      // 安全降级为原文拼接
    }
  }
  const concat = opts.snippets.join("\n").trim();
  if (!concat) return null;
  const bounded =
    concat.length > MAX_PLOT_BODY_CHARS
      ? `${concat.slice(0, MAX_PLOT_BODY_CHARS - 1)}…`
      : concat;
  return { body: bounded, source: "cinema_concat" };
}
