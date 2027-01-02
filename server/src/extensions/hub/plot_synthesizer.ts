import type { Database } from "bun:sqlite";
import type { ThinkingLevel } from "../../core/config.ts";
import { sanitizeCharactersForPlotDigest } from "../../core/cinema_format.ts";
import { redactSecrets } from "../../core/redact.ts";
import type { ChatModelClient } from "../../llm/client.ts";
import {
  isPlaceholderCinemaTitle,
  normalizeMatchKey,
  parseScreenProgress,
  type HubPlotSource,
  type HubScreenMeta,
} from "./types.ts";

const HUB_PLOT_SYSTEM_PROMPT = [
  "你是一个客观精炼的观影档案剧情整理器（无记忆、只看输入材料）。",
  "请仅根据下方本场伴看记录下来的带时间轴客观剧情片段，梳理人物关系与核心因果，合并写成一段结构完整、前后连贯的中文剧情梗概。",
  "要求：",
  "1. 叙事结构与去水：先交代故事背景与核心人物关系，再按「起因与主线冲突 → 关键发展与转折 → 结局收束」流畅展开；若为多线并行叙事，按各自故事线清晰分段交代再写交汇，禁止一句一跳线；主动合并相邻几秒内重复描述同一场戏的碎片，省略不影响主线的琐碎过渡镜头（如坐车导航、闲聊寒暄），严禁写成“随后……同时……随后……接着……”的报菜名流水账；",
  "2. 篇幅与分段：严格按本次指令给出的目标字数与自然段数输出（用空行分段），确保从开端到结尾完整覆盖，不虎头蛇尾；",
  "3. 人物称呼统一规范：参考「参考角色名单」对齐人物身份与对应关系。若名单已给出中文角色名，统一使用该中文名；若名单中仅提供了外文或汉语拼音角色名（如英文名、韩文罗马音或拼音），而输入片段中已经出现明确的剧中中文人名/译名，优先统一采用输入中的中文角色名并在全文锁定同一称呼，绝不中英/拼音混杂或把同一角色拆成两个人；严禁将演员真实姓名写入剧情梗概，也严禁写出“某某饰演/饰”等戏外表述；若各片段存在明显 OCR 同音误字，结合上下文自动纠偏统一；",
  "4. 过滤无关噪音：彻底忽略片头/片尾演职员滚动字幕、职员表、出品方、下集预告、广告弹窗与播放器界面提示，绝不写入剧情梗概；",
  "5. 严禁剧透与编造：绝不凭常识或外部知识补写输入里没出现的剧情、结局或未出场人物；",
  "6. 绝不使用第一人称，不写观后感、不评价演员演技、不复述观众闲聊，不加 Markdown 标题、项目符号或多余前缀。",
].join("\n");

const HUB_PLOT_CHUNK_SYSTEM_PROMPT = [
  "你是一个客观精炼的观影档案分幕剧情压缩器（无记忆、只看输入材料）。",
  "下方是同一部电影或同一集中的连续一段带时间轴观影记录，请按因果与时间顺序提炼这一幕的客观剧情进展与关键转折（180–320 字）。",
  "要求：",
  "1. 若提供了「此前阶段前情」，仅用于延续人物身份、统一中文称呼与前后因果，严禁重复复述前情已写过的内容；",
  "2. 统一人物中文称呼：若角色名单仅为外文/拼音而本段或前情已出现稳定中文角色名，优先统一用中文名；严禁将演员真实姓名写入剧情或写“某某饰演”；",
  "3. 合并相邻重复片段，省略无关过渡细节，彻底忽略片头/片尾演职员表、下集预告与播放器提示；",
  "4. 只保留已演出的客观事实，不补写未演剧情、不评价、不用第一人称、不加 Markdown 标题。",
].join("\n");

const MAX_PLOT_BODY_CHARS = 1500;
const SINGLE_PASS_SNIPPETS_CHAR_LIMIT = 18_000;
const MAP_CHUNK_CHAR_LIMIT = 9_000;
const MAP_PRIOR_SUMMARY_MAX_CHARS = 900;
const LONG_MOVIE_RUNTIME_MIN = 150;
const LONG_MOVIE_SNIPPETS_CHARS = 5500;
const DEFAULT_PLOT_TIMEOUT_MS = 60_000;
const DEFAULT_PLOT_MAX_ATTEMPTS = 2;
const DEFAULT_PLOT_RETRY_DELAY_MS = 3_000;
const DEFAULT_PLOT_THINKING_LEVEL: ThinkingLevel = "low";

const PURE_NOISE_SNIPPET_RE =
  /^(?:(?:本段)?(?:仅|只)?(?:显示|包含|出现)?(?:片头|片尾|演职员表|职员表|字幕滚动|下集预告|预告片|暂停|加载中|无实质剧情|无新剧情)[。！!.\s]*)$/;

const CREDITS_NOISE_TOKEN_RE =
  /(?:片尾字幕|演职员表?|职员表|滚动字幕|出品人|总?制片人|监制|联合出品|下集预告|预告片|敬请期待|版权所有)/g;

const LEADING_CLOCK_TAG_RE = /^\[~?\d{1,2}:\d{2}(?::\d{2})?\]\s*/;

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

/** 清理合成后的剧情正文：保留自然段落换行（\n\n），规整行内空白并剥离偶发 Markdown 标题 */
function cleanSynthesizedPlotText(raw: string, maxChars: number): string | null {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return null;
  const paragraphs = normalized
    .split(/\n+/)
    .map((para) =>
      para
        .replace(/^\s*#{1,6}\s+/, "")
        .replace(/[ \t\f\v]+/g, " ")
        .trim(),
    )
    .filter((para) => para.length > 0);
  if (paragraphs.length === 0) return null;
  const redacted = redactSecrets(paragraphs.join("\n\n")).text.trim();
  if (!redacted) return null;
  return redacted.length > maxChars ? `${redacted.slice(0, maxChars - 1)}…` : redacted;
}

function formatSecClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) {
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function attachClockTimestamp(cleanedText: string, sec: number, rawProgress?: string): string {
  if (LEADING_CLOCK_TAG_RE.test(cleanedText)) return cleanedText;
  let clock = "";
  if (sec > 0) {
    clock = formatSecClock(sec);
  } else if (typeof rawProgress === "string" && rawProgress.trim()) {
    const left = rawProgress.split("/")[0]?.trim() ?? "";
    const match = left.match(/(\d{1,2}:\d{2}(?::\d{2})?)/);
    if (match) clock = match[1]!;
  }
  return clock ? `[${clock}] ${cleanedText}` : cleanedText;
}

export interface DigestPlotSynthesizerOptions {
  /** 单次摘要模型调用超时（毫秒，默认 60_000） */
  timeoutMs?: number;
  /** 最大尝试次数（默认 2，即首调失败/超时后自动短退避重试 1 次） */
  maxAttempts?: number;
  /** 两次尝试间的退避间隔（毫秒，默认 3_000） */
  retryDelayMs?: number;
  /** 单次直通合成的最大片段总字数（默认 18_000，整部电影直接一次看全） */
  singlePassCharLimit?: number;
  /** 超出直通上限时，链式分幕 Map-Reduce 每幕字符预算（默认 9_000） */
  mapChunkCharLimit?: number;
  /** 全篇合成思考深度（默认 "low"，底层模型不支持思考时由协议层自动降级忽略） */
  thinkingLevel?: ThinkingLevel;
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
  /** 已知演员真名列表（用于在送入全篇合成前从角色“又称”中剥离演员真名，防把演员当角色写进剧情） */
  castNames?: string[];
  /** 是否为电影类完整正片（结合 hub_items.meta.mediaType === 'movie' 或 anchorLabel === '正片'） */
  isMovie?: boolean;
  /** 作品片长（分钟，用于区分标准电影与 2.5h+ 超长片的篇幅档位） */
  runtimeMin?: number;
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
 * 每条片段自动保留播放进度时间锚点（如 [00:17:25]），按集标签分组（电影自动归正为「正片」），并保留每组最大进度坐标。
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
    mediaType?: HubScreenMeta["mediaType"];
    sourceAliases?: string[];
    /** 可选作品标题白名单（含规范片名与 sourceAliases），用于过滤同一独看会话换剧后的跨剧残留片段 */
    allowedDramaTitles?: string[];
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
  const addSnippet = (
    label: string,
    anchorOrder: number,
    rawText: string,
    sec = 0,
    rawProgress?: string,
  ) => {
    const cleaned = redactSecrets(rawText.replace(/\s+/g, " ").trim()).text;
    const dedupeCore = cleaned.replace(LEADING_CLOCK_TAG_RE, "").trim();
    if (!dedupeCore || isNoisePlotSnippet(dedupeCore)) return;
    const key = label.trim() || "正片";
    let g = groups.get(key);
    if (!g) {
      g = { anchorOrder: Math.max(1, anchorOrder), snippets: [], seen: new Set() };
      groups.set(key, g);
    }
    if (anchorOrder > g.anchorOrder) {
      g.anchorOrder = anchorOrder;
    }
    if (!g.seen.has(dedupeCore)) {
      g.seen.add(dedupeCore);
      g.snippets.push(attachClockTimestamp(cleaned, sec, rawProgress));
    }
  };

  const fallbackOrder = Math.max(1, opts.fallbackProgressValue ?? 0);
  const fallbackLabel =
    opts.mediaType === "movie" ? "正片" : opts.fallbackEpisodeLabel?.trim() || "正片";

  const allowedDramaKeys = new Set(
    (Array.isArray(opts.allowedDramaTitles) ? opts.allowedDramaTitles : [])
      .map((t) => normalizeMatchKey(String(t ?? "")))
      .filter(Boolean),
  );
  const matchesAllowedDrama = (rawDrama?: unknown): boolean => {
    if (allowedDramaKeys.size === 0) return true;
    if (typeof rawDrama !== "string") return true;
    const trimmed = rawDrama.trim();
    if (!trimmed || isPlaceholderCinemaTitle(trimmed)) return true;
    const key = normalizeMatchKey(trimmed);
    return !key || allowedDramaKeys.has(key);
  };

  // 独看记录模式（Spec 12 §4.1）不写 events，客观剧情段落保存在 activity_sessions.metadata.soloRelaySegments；
  // 先读取独看段落（若中途热切换为一起看，后续会与 events 中的 cinema_relay / cinemaDigest 自动去重合并）
  const sessionMetaRow = db
    .query("SELECT metadata FROM activity_sessions WHERE id = ?")
    .get(opts.activitySessionId) as { metadata: string | null } | null;
  if (sessionMetaRow?.metadata) {
    try {
      const sMeta = JSON.parse(sessionMetaRow.metadata) as Record<string, unknown>;
      const soloSegs = Array.isArray(sMeta.soloRelaySegments) ? sMeta.soloRelaySegments : [];
      for (const rawSeg of soloSegs) {
        if (!rawSeg || typeof rawSeg !== "object") continue;
        const seg = rawSeg as Record<string, unknown>;
        if (!matchesAllowedDrama(seg.dramaName)) continue;
        const rawContent = typeof seg.content === "string" ? seg.content.trim() : "";
        if (!rawContent) continue;
        const text =
          seg.summarized === true
            ? rawContent
            : rawContent.length > 600
              ? `${rawContent.slice(0, 599)}…`
              : rawContent;
        const rawProgress = typeof seg.progress === "string" ? seg.progress : undefined;
        const parsed = parseScreenProgress({
          title: typeof seg.title === "string" ? seg.title : opts.title,
          episodeTitle: typeof seg.episodeTitle === "string" ? seg.episodeTitle : undefined,
          progress: rawProgress,
          mediaType: opts.mediaType,
          sourceAliases: opts.sourceAliases,
        });
        const label = parsed.episodeGroupLabel !== "正片" ? parsed.episodeGroupLabel : fallbackLabel;
        const order = parsed.progressValue > 0 ? parsed.progressValue : fallbackOrder;
        addSnippet(label, order, text, parsed.sec, rawProgress);
      }
    } catch {
      // 忽略损坏 metadata
    }
  }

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

    // 若未用 seq 边界，严格要求带相同 activitySessionId（含 cinemaSnapshot.sessionId），防止历史其他场次事件混入
    if (!startRow || !endRow || endRow.seq < startRow.seq) {
      const snapSid =
        meta.cinemaSnapshot &&
        typeof meta.cinemaSnapshot === "object" &&
        !Array.isArray(meta.cinemaSnapshot) &&
        typeof (meta.cinemaSnapshot as Record<string, unknown>).sessionId === "string"
          ? ((meta.cinemaSnapshot as Record<string, unknown>).sessionId as string)
          : undefined;
      const eventSid =
        typeof meta.activitySessionId === "string" ? meta.activitySessionId : snapSid;
      if (eventSid !== opts.activitySessionId) {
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
      const rawProgress = typeof meta.progress === "string" ? meta.progress : undefined;
      const parsed = parseScreenProgress({
        title: typeof meta.title === "string" ? meta.title : opts.title,
        episodeTitle: typeof meta.episodeTitle === "string" ? meta.episodeTitle : undefined,
        progress: rawProgress,
        mediaType: opts.mediaType,
        sourceAliases: opts.sourceAliases,
      });
      const label = parsed.episodeGroupLabel !== "正片" ? parsed.episodeGroupLabel : fallbackLabel;
      const order = parsed.progressValue > 0 ? parsed.progressValue : fallbackOrder;
      addSnippet(label, order, text, parsed.sec, rawProgress);
      continue;
    }

    const snap =
      meta.cinemaSnapshot && typeof meta.cinemaSnapshot === "object" && !Array.isArray(meta.cinemaSnapshot)
        ? (meta.cinemaSnapshot as Record<string, unknown>)
        : undefined;

    if (typeof meta.cinemaDigest === "string" && meta.cinemaDigest.trim().length > 0) {
      const rawProgress = typeof snap?.progress === "string" ? snap.progress : undefined;
      const parsed = parseScreenProgress({
        title: typeof snap?.title === "string" ? snap.title : opts.title,
        episodeTitle: typeof snap?.episodeTitle === "string" ? snap.episodeTitle : undefined,
        progress: rawProgress,
        positionSec: typeof snap?.positionSec === "number" ? snap.positionSec : undefined,
        mediaType: opts.mediaType,
        sourceAliases: opts.sourceAliases,
      });
      const label = parsed.episodeGroupLabel !== "正片" ? parsed.episodeGroupLabel : fallbackLabel;
      const order = parsed.progressValue > 0 ? parsed.progressValue : fallbackOrder;
      addSnippet(label, order, meta.cinemaDigest, parsed.sec, rawProgress);
    } else if (snap) {
      // 当轮 cinemaDigest 失败或跳过时，回退从伴看快照提取精简台词时间轴，避免整段遗漏
      const fallbackText = extractFallbackWeavedSnippet(snap);
      if (fallbackText.length >= 16) {
        const rawProgress = typeof snap.progress === "string" ? snap.progress : undefined;
        const parsed = parseScreenProgress({
          title: typeof snap.title === "string" ? snap.title : opts.title,
          episodeTitle: typeof snap.episodeTitle === "string" ? snap.episodeTitle : undefined,
          progress: rawProgress,
          positionSec: typeof snap.positionSec === "number" ? snap.positionSec : undefined,
          mediaType: opts.mediaType,
          sourceAliases: opts.sourceAliases,
        });
        const label = parsed.episodeGroupLabel !== "正片" ? parsed.episodeGroupLabel : fallbackLabel;
        const order = parsed.progressValue > 0 ? parsed.progressValue : fallbackOrder;
        addSnippet(label, order, fallbackText, parsed.sec, rawProgress);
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

function buildPriorStagesPreview(stageSummaries: string[], maxChars: number): string {
  if (stageSummaries.length === 0) return "";
  const kept: string[] = [];
  let used = 0;
  for (let i = stageSummaries.length - 1; i >= 0; i -= 1) {
    const item = stageSummaries[i]!;
    if (kept.length > 0 && used + item.length + 1 > maxChars) break;
    kept.unshift(item);
    used += item.length + 1;
  }
  return kept.join("\n");
}

/**
 * 构造基于 digest 模型槽位的无记忆全篇/分集剧情合成器：
 * - 单次直通上限默认 18,000 字（绝大多数电影一次看完完整时间轴，不再盲切失忆）；
 * - 真正超长时走「链式分幕 Map-Reduce」（后一幕压缩自动带入前面阶段摘要作前情）；
 * - 散场合成默认启用轻量 thinkingLevel="low"（模型不支持时协议层自动降级），按电影/超长片/单集给足篇幅与自然分段。
 */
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
  const singlePassCharLimit =
    typeof opts.singlePassCharLimit === "number" &&
    Number.isFinite(opts.singlePassCharLimit) &&
    opts.singlePassCharLimit >= 500
      ? Math.floor(opts.singlePassCharLimit)
      : SINGLE_PASS_SNIPPETS_CHAR_LIMIT;
  const mapChunkCharLimit =
    typeof opts.mapChunkCharLimit === "number" &&
    Number.isFinite(opts.mapChunkCharLimit) &&
    opts.mapChunkCharLimit >= 400
      ? Math.floor(opts.mapChunkCharLimit)
      : MAP_CHUNK_CHAR_LIMIT;
  const thinkingLevel: ThinkingLevel = opts.thinkingLevel ?? DEFAULT_PLOT_THINKING_LEVEL;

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
          purpose: "plot_synth",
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
          thinkingLevel,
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
          const cleaned = cleanSynthesizedPlotText(text, MAX_PLOT_BODY_CHARS);
          if (cleaned) {
            return cleaned;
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

    const numbered = input.snippets.map((s, i) => `${i + 1}. ${s}`);
    const fullBody = numbered.join("\n");

    const isMovie = Boolean(input.isMovie) || input.anchorLabel.trim() === "正片";
    const isLongMovie =
      isMovie &&
      ((typeof input.runtimeMin === "number" &&
        Number.isFinite(input.runtimeMin) &&
        input.runtimeMin >= LONG_MOVIE_RUNTIME_MIN) ||
        fullBody.length >= LONG_MOVIE_SNIPPETS_CHARS);

    const lengthGuide = isLongMovie
      ? "500–750 字，按起承转合分 2–4 个自然段（若为多线叙事请按故事线分段再写交汇）"
      : isMovie
        ? "350–550 字，按起承转合分 2–3 个自然段（若为多线叙事请按故事线分段）"
        : "180–350 字，分 1–2 个自然段";
    // 为 thinkingLevel="low" 预留充裕输出空间，避免思考 token 挤压正文截断
    const finalMaxTokens = isLongMovie ? 2560 : isMovie ? 2048 : 1536;

    const sanitizedChars = sanitizeCharactersForPlotDigest(input.verifiedCharacters, input.castNames);
    const charHeader =
      sanitizedChars.length > 0
        ? `参考角色名单（用于对齐人物身份；若名单仅为外文/拼音而片段中已有明确剧中中文名，优先统一采用中文角色名；严禁把演员真名写成角色名或写“某某饰演”）：\n${sanitizedChars.join("\n")}`
        : "";
    const metaHeader = [
      `作品：《${input.title}》`,
      `位置：${input.anchorLabel}`,
      ...(isMovie && typeof input.runtimeMin === "number" && input.runtimeMin > 0
        ? [`片长：约 ${Math.round(input.runtimeMin)} 分钟`]
        : []),
    ].join(" · ");

    // 绝大多数电影与单集直接一次直通，完整看到全局时间轴与人物线索，零盲切失忆
    if (fullBody.length <= singlePassCharLimit) {
      const parts = [
        metaHeader,
        ...(charHeader ? [charHeader] : []),
        `本场伴看按时间顺序记录的客观剧情片段（含播放进度时间戳）：\n${fullBody}`,
        `请先梳理核心人物与主线因果，基于以上全部记录合并成连贯、完整的客观剧情梗概（${lengthGuide}；合并相邻碎片、省略无关过渡、禁用“随后/接着”流水账、严禁补充未演内容、忽略演职员表与下集预告）。`,
      ];
      return callDigestOnce(HUB_PLOT_SYSTEM_PROMPT, parts.join("\n\n"), finalMaxTokens, input.signal);
    }

    // 超长记录：两阶段「链式分幕 Map-Reduce」——后一幕自动携带前面阶段摘要作前情，彻底避免失忆切段
    const chunks = chunkNumberedSnippets(input.snippets, mapChunkCharLimit);
    const stageSummaries: string[] = [];
    for (let idx = 0; idx < chunks.length; idx += 1) {
      if (input.signal?.aborted) return null;
      const chunkLines = chunks[idx]!;
      const priorStages = buildPriorStagesPreview(stageSummaries, MAP_PRIOR_SUMMARY_MAX_CHARS);
      const mapParts = [
        `${metaHeader} · 第 ${idx + 1}/${chunks.length} 幕`,
        ...(charHeader ? [charHeader] : []),
        ...(priorStages
          ? [
              `此前阶段已整理前情（仅供延续人物身份、称呼统一与因果脉络，本幕只提炼新推进剧情，勿重复前情）：\n${priorStages}`,
            ]
          : []),
        `本幕带时间轴观影记录：\n${chunkLines.join("\n")}`,
        "请按因果与时间顺序提炼这一幕的客观剧情进展与关键转折（180–320 字，仅基于本幕新内容）。",
      ];
      const stageOut = await callDigestOnce(
        HUB_PLOT_CHUNK_SYSTEM_PROMPT,
        mapParts.join("\n\n"),
        1024,
        input.signal,
      );
      if (stageOut) {
        stageSummaries.push(`【第 ${idx + 1} 幕】${stageOut.replace(/\n+/g, " ")}`);
      } else {
        // 单幕失败时保底保留该幕精简原文，绝不静默丢弃整段剧情
        const fallbackSlice = chunkLines.join(" ").slice(0, 360);
        stageSummaries.push(`【第 ${idx + 1} 幕】${fallbackSlice}`);
      }
    }

    if (stageSummaries.length === 0 || input.signal?.aborted) return null;

    const reduceParts = [
      metaHeader,
      ...(charHeader ? [charHeader] : []),
      `按时间顺序整理的分幕客观剧情摘要：\n${stageSummaries.join("\n")}`,
      `请将以上全部分幕摘要融合成连贯、完整的客观剧情梗概（${lengthGuide}；覆盖全片/全集起承转合、统一中文人名、禁用“随后/接着”流水账、严禁补充未演内容、忽略演职员表与下集预告）。`,
    ];
    return callDigestOnce(
      HUB_PLOT_SYSTEM_PROMPT,
      reduceParts.join("\n\n"),
      finalMaxTokens,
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
  castNames?: string[];
  isMovie?: boolean;
  runtimeMin?: number;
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
        castNames: opts.castNames,
        isMovie: opts.isMovie,
        runtimeMin: opts.runtimeMin,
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
