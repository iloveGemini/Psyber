import type { Database } from "bun:sqlite";
import { redactSecrets } from "../../core/redact.ts";
import type { ChatModelClient } from "../../llm/client.ts";
import { parseScreenProgress, type HubPlotSource } from "./types.ts";

const HUB_PLOT_SYSTEM_PROMPT = [
  "你是一个客观简洁的观影档案分集剧情整理器（无记忆、只看输入材料）。",
  "请仅根据下方本场伴看已经记录下来的逐轮客观剧情摘要，按时间顺序合并成一段连贯、客观的分集剧情梗概。",
  "要求：",
  "1. 只整合输入中已经演到的客观剧情进展与关键转折，总长度控制在 120–360 字；",
  "2. 严禁凭常识或外部知识补写输入里没出现的剧情、结局或未出场人物，绝不剧透；",
  "3. 绝不使用第一人称，不写观后感、不评价演员演技、不复述观众闲聊；",
  "4. 保持自然流畅的中文叙述，不加 Markdown 标题或多余前缀。",
].join("\n");

const MAX_PLOT_BODY_CHARS = 1000;
const DEFAULT_PLOT_TIMEOUT_MS = 30_000;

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

/**
 * 收集一场伴看 [sinceEventId, untilEventId] 内所有客观剧情片段：
 * - 用户/唤醒事件的 metadata.cinemaDigest（逐轮伴看摘要）
 * - kind='cinema_relay' 且 metadata.summarized === true 的前情收拢摘要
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
    if (!cleaned) return;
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
      if (meta.summarized !== true) continue;
      if (meta.activitySessionId && meta.activitySessionId !== opts.activitySessionId) continue;
      const parsed = parseScreenProgress({
        title: typeof meta.title === "string" ? meta.title : opts.title,
        episodeTitle: typeof meta.episodeTitle === "string" ? meta.episodeTitle : undefined,
        progress: typeof meta.progress === "string" ? meta.progress : undefined,
      });
      const label = parsed.episodeGroupLabel !== "正片" ? parsed.episodeGroupLabel : fallbackLabel;
      const order = parsed.progressValue > 0 ? parsed.progressValue : fallbackOrder;
      addSnippet(label, order, row.content);
      continue;
    }

    if (typeof meta.cinemaDigest === "string" && meta.cinemaDigest.trim().length > 0) {
      const snap =
        meta.cinemaSnapshot && typeof meta.cinemaSnapshot === "object" && !Array.isArray(meta.cinemaSnapshot)
          ? (meta.cinemaSnapshot as Record<string, unknown>)
          : undefined;
      const parsed = parseScreenProgress({
        title: typeof snap?.title === "string" ? snap.title : opts.title,
        episodeTitle: typeof snap?.episodeTitle === "string" ? snap.episodeTitle : undefined,
        progress: typeof snap?.progress === "string" ? snap.progress : undefined,
        positionSec: typeof snap?.positionSec === "number" ? snap.positionSec : undefined,
      });
      const label = parsed.episodeGroupLabel !== "正片" ? parsed.episodeGroupLabel : fallbackLabel;
      const order = parsed.progressValue > 0 ? parsed.progressValue : fallbackOrder;
      addSnippet(label, order, meta.cinemaDigest);
    }
  }

  return Array.from(groups.entries()).map(([anchorLabel, g]) => ({
    anchorLabel,
    anchorOrder: g.anchorOrder,
    snippets: g.snippets,
  }));
}

/** 构造基于 digest 模型槽位的无记忆分集剧情合成器 */
export function createDigestPlotSynthesizer(digestModel: ChatModelClient): HubPlotSynthesizerFn {
  return async (input) => {
    if (input.snippets.length === 0) return null;
    const parts: string[] = [
      `作品：《${input.title}》 · 位置：${input.anchorLabel}`,
    ];
    if (input.verifiedCharacters && input.verifiedCharacters.length > 0) {
      parts.push(`已核实角色名单：\n${input.verifiedCharacters.slice(0, 20).join("\n")}`);
    }
    const bodyText = input.snippets
      .map((s, i) => `${i + 1}. ${s}`)
      .join("\n")
      .slice(0, 6000);
    parts.push(`本场伴看已记录的逐轮客观剧情片段：\n${bodyText}`);
    parts.push("请基于以上片段合并成连贯、客观的分集剧情梗概（120–360 字，严禁补充未演内容）。");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("PLOT_DIGEST_TIMEOUT")), DEFAULT_PLOT_TIMEOUT_MS);
    const onParentAbort = () => controller.abort(input.signal?.reason);
    if (input.signal) {
      if (input.signal.aborted) controller.abort(input.signal.reason);
      else input.signal.addEventListener("abort", onParentAbort, { once: true });
    }

    try {
      let text = "";
      for await (const chunk of digestModel.stream({
        systemPrompt: HUB_PLOT_SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: parts.join("\n\n"),
            timestamp: Date.now(),
          },
        ],
        tools: [],
        maxTokens: 512,
        thinkingLevel: "off",
        signal: controller.signal,
      })) {
        if (controller.signal.aborted) return null;
        if (chunk.type === "error") return null;
        if (chunk.type === "text_delta") {
          text += chunk.delta;
        }
      }
      const cleaned = redactSecrets(text.replace(/\s+/g, " ").trim()).text;
      if (!cleaned) return null;
      return cleaned.length > MAX_PLOT_BODY_CHARS
        ? `${cleaned.slice(0, MAX_PLOT_BODY_CHARS - 1)}…`
        : cleaned;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onParentAbort);
    }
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
