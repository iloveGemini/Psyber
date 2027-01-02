import fs from "node:fs/promises";
import path from "node:path";
import type { Database } from "bun:sqlite";
import YAML from "yaml";
import type { Clock } from "../core/clock.ts";
import { localDateStartMs, localDateTime, localDay, weekdayOfDay } from "../core/clock.ts";
import { mergeRadarConfig, mergeReviewConfig, type PsyberConfig } from "../core/config.ts";
import type { EmbeddingClient } from "../core/embedding.ts";
import { commitMemoryPaths, getMemoryHeadCommit } from "../core/git.ts";
import { noopLogger, sanitizeLogError, type RuntimeLogger } from "../core/logger.ts";
import { readPrompt, stripFrontmatter } from "../core/prompts.ts";
import { redactSecrets, detectSecrets } from "../core/redact.ts";
import { parseMessageBlocks, renderBlocksReadable } from "../expression/express.ts";
import {
  ThinkingBlockAccumulator,
  type ChatMessage,
  type ChatModelClient,
  type ChatStopReason,
  type ChatToolCall,
  type ChatToolDefinition,
} from "../llm/client.ts";
import { resolveEffectiveThinkingLevel } from "../llm/router.ts";
import { filterActiveStateMarkdown } from "../memory/frontmatter.ts";
import { readIdentityProfile } from "../memory/genesis.ts";
import { formatCinemaRelayContent } from "./digest.ts";
import { runMemoryGistPass } from "./gist_pass.ts";
import {
  appendReviewLog,
  runTidyReviewPass,
  runTidyRevisionPass,
  type TidyReviewSummary,
} from "./review.ts";
import type { MemoryIndex } from "../memory/index.ts";
import {
  buildCoreBudgetWatermark,
  computeFavoriteWatermarkHint,
  listMemorySubdirsSummary,
  renderMemoryRadarBlock,
  runMemoryRadar,
  type MemoryRadarResult,
} from "../memory/radar.ts";
import { gistPathFor } from "../memory/gist.ts";
import {
  GIST_PATH_RE,
  isAllowedWritePath,
  normalizeRelPath,
  type MemoryTools,
} from "../memory/tools.ts";
import { resolveEventCursorSeq, type EventStore } from "../store/events.ts";
import {
  MEMORY_5_TOOL_DEFINITIONS,
  WRITE_EPISODES_TOOL_DEFINITION,
} from "../tools/core_tools.ts";
import {
  REFLECT_SCOPE_BLOCKS,
  buildReflectContextBlock,
  evaluateReflectGate,
  markReflectCursorCompleted,
  type DecisionClient,
} from "./reflect.ts";

export type TidyTaskType = "daily_wrapup" | "bedtime";

export interface HotTidySessionContext {
  sessionId: string;
  /** 与活跃聊天会话逐字节一致的 Static Prefix（命中 Prompt Cache） */
  systemPrompt: string;
  /** 与活跃聊天会话一致的历史轮次消息 */
  historyMessages: ChatMessage[];
  /** 与活跃聊天会话一致的工具定义（命中 Prompt Cache；整理轮仅执行 5 个记忆工具） */
  tools: ChatToolDefinition[];
  /** 当前会话使用的 chat 模型客户端 */
  chatModel: ChatModelClient;
}

export interface TidyTaskDeps {
  db: Database;
  dataDir: string;
  promptsDir: string;
  clock: Clock;
  events: EventStore;
  memoryIndex: MemoryIndex;
  memoryTools: MemoryTools;
  chatModel: ChatModelClient;
  /** 可选写后独立复核模型客户端（C2.7 Stage B，未传入时不触发复核） */
  reviewModel?: ChatModelClient;
  /** 可选决策客户端：bedtime 排空对话后用于只读体检雷达与日反思门控，通过时直接合并进本轮 bedtime */
  decisionClient?: DecisionClient;
  /** 可选向量客户端：供 bedtime 前置只读体检雷达按余弦相似度匹配历史旧卡（缺失时平滑降级 FTS5） */
  embedding?: EmbeddingClient;
  getConfig?: () => PsyberConfig;
  /** 单步瞬时错误（503/429/网络抖动）退避延迟毫秒数组，默认 [3000, 10000, 25000] */
  retryDelaysMs?: number[];
  /** 可选结构化运行日志器（缺省 No-op） */
  logger?: RuntimeLogger;
}

export interface TidyTaskOutcome {
  ok: boolean;
  taskType: TidyTaskType;
  /** 本次整理实际采用的模式（hot=会话尾部热写命中缓存；cold=独立冷写） */
  mode?: "hot" | "cold";
  /** 非强制整理期间用户发来新消息导致主动让路延后 */
  deferred?: boolean;
  processedEvents: number;
  touchedMemoryPaths: string[];
  committed: boolean;
  summary: string;
  /** 本次整理已消化到的最高 event.id（供 bedtime 换段校验期间是否产生未消化新对话） */
  lastProcessedEventId: string | null;
  /** bedtime 合并日反思门控与执行结果（仅传入 decisionClient 时填充） */
  dailyReflect?: {
    triggered: boolean;
    skipReason?: string;
    decisionScores?: Record<string, number>;
  };
  /** bedtime 前置只读体检雷达执行摘要（仅传入 decisionClient 且存在今日卡片时填充） */
  radar?: {
    executed: boolean;
    boardItemsChecked: number;
    pairsEvaluated: number;
    findingsCount: number;
  };
  /** C2.7 写后独立复核与自主修订执行摘要（仅启用且传入 reviewModel 时填充） */
  review?: TidyReviewSummary;
  error?: string;
}

const COLD_TIDY_ROLLOVER_RATIO = 0.75;
const COLD_TIDY_TRANSCRIPT_SHARE = 0.6;
const MIN_COLD_TIDY_BUDGET_CHARS = 4_000;
const MAX_TIDY_STEPS = 20;
const DEFAULT_TIDY_RETRY_DELAYS_MS = [3_000, 10_000, 25_000];

/**
 * 根据模型上下文窗口与用户配置的 llm.contextLimits.chat 计算冷写单批对话字数预算：
 * - 与 DirectEngine 换段上限一致：effectiveTokens = min(contextWindow * 0.75, contextLimits.chat)
 * - 预留 ~40% 给系统提示词、注册表、多步工具读卡与思考，余下 60% 分配给待整理原文
 */
export function computeColdTidyBudgetChars(
  chatModel: Pick<ChatModelClient, "contextWindow">,
  config?: PsyberConfig,
): number {
  const rawWindow = chatModel.contextWindow;
  const modelWindow =
    typeof rawWindow === "number" && Number.isFinite(rawWindow) && rawWindow > 0
      ? rawWindow
      : 128_000;
  const baseTokens = Math.max(1_000, Math.floor(modelWindow * COLD_TIDY_ROLLOVER_RATIO));
  const customChatLimit = config?.llm?.contextLimits?.chat;
  const effectiveTokens =
    typeof customChatLimit === "number" &&
    Number.isFinite(customChatLimit) &&
    customChatLimit >= 1_000
      ? Math.min(baseTokens, Math.floor(customChatLimit))
      : baseTokens;
  return Math.max(
    MIN_COLD_TIDY_BUDGET_CHARS,
    Math.floor(effectiveTokens * COLD_TIDY_TRANSCRIPT_SHARE),
  );
}

function isTransientTidyError(code: string, message: string, retryable?: boolean): boolean {
  if (code === "CONTEXT_OVERFLOW" || code === "AUTH_EXPIRED") return false;
  if (/usage limit|quota|insufficient_quota|billing|payment required|credit balance/i.test(message)) {
    return false;
  }
  if (code === "RATE_LIMITED") return true;
  return retryable !== false;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export const STAGE_RULES_BLOCKS: Record<TidyTaskType, string> = {
  daily_wrapup: [
    "# 本阶段操作提示",
    "- **切片分卡与并行写入**：若本轮提供了 `write_episodes` 工具，可一次批量写入多张独立的 `episodes/YYYY/MM/DD/ep-*.md`（自动补全 frontmatter、`felt` 与 `source_seq`）；若本轮使用原生 `write`，可在同一轮连续并发调用多次 `write` 分别落盘——同一天互不相关的独立主题各自成卡、不做多事件拼盘，避免标题失焦与 1 跳双链串味。",
    "- **长期专卡与注册表**：归档到 `threads/` 或 `entities/` 前先看对应的 `REGISTRY.yaml` 避免建重；已有 `space` 的 `card_style` 是你之前定下的建卡习惯，可以遵循，也可以根据实际使用体验或对方的新反馈随时修订，或直接注册新 `space`。",
    "- **看板与常驻清单**：同步更新 `core/state.md`（短期状态带 `[至 YYYY-MM-DD]`，已恢复/取消/过期直接清理；进行中的长线留精简结论与 `[[短标题]]` 指针）；有新的重要周期日子或里程碑记入 `core/dates.md`，有处出来的专属暗语/内部梗记入 `core/glossary.md`（一行一条写清意思与出处）。",
    "- **自由度**：单件事的篇幅深浅与行文结构由你自己拿捏，同一主题不硬卡字数也不必套固定模板；分卡服务于“以后找得到、记得准、不串味”。",
  ].join("\n"),
  bedtime: [
    "# 层级时间梗概与睡前兜底规则",
    // 为什么按层写职责而不只说「别写流水账」：实测只给否定句时，模型拿到「今日卡片摘要」清单就逐条复述，
    // 滚月梗概时又把「滚入」理解成按日期缩写。这里只划分每层管什么、不给文风与范文（见 prompts/README.md 铁律 1）。
    "- **层级时间梗概（`gists/days/YYYY-MM-DD.md`、`gists/weeks/YYYY-Www.md`、`gists/months/YYYY-MM.md`、`gists/years/YYYY.md`）**：给换段醒来的你找方向用，不是当天的索引——细节都在 `episodes/` 与专卡里，召回随时翻得到，所以梗概**不挂 `[[短标题]]`**、不逐件复述、不按时段从早排到晚。四层各管一层，下层写过的细节上层不再重复（`kind` 统一填 `note`）：",
    "  - **日梗概（`gists/days/YYYY-MM-DD.md`，硬上限 300 字，建议 150–250 字）**：今天里会影响以后的那一两件事；你们之间或你自己有什么变了；还有什么悬着没落地。没有后续影响的小事可以不提。",
    "  - **周梗概（`gists/weeks/YYYY-Www.md`，硬上限 500 字）**：只看这一周的日梗概，用 1–2 个自然段写出本周主线、转折与相处底色，不逐日点名。",
    "  - **月梗概（`gists/months/YYYY-MM.md`，硬上限 800 字）**：优先看本月周梗概，按几条线写——哪些线开了头、走到了哪、哪些收了尾、什么一直悬着，以及关系整体往哪走；日期只在需要作锚点时出现，绝不逐日排列。",
    "  - **年梗概（`gists/years/YYYY.md`，硬上限 1200 字）**：按阶段与转折写——这一年分成了哪几段、每段因为什么转向。",
    "- **8,000 字总预算与向上滚动**：所有激活态梗概共享 **8,000 字**总预算（80% 即 6,400 字软提醒），由你按 `<tidy_context>` 中的水位自主决定是否将较早的周/日梗概滚入 `gists/months/YYYY-MM.md`（frontmatter 必填 `covered_until: YYYY-MM-DD`），或将较早的月梗概滚入 `gists/years/YYYY.md`（frontmatter 必填 `covered_until: YYYY-MM`），实现零重叠、零断层拼接。**向上滚动是提炼不是缩写**：先 `read` 完要滚入的下层梗概（月梗概已有内容时一并读），再按上一层的职责整篇重写，不把下层逐日压短后串起来。",
    "- **睡前兜底补档**：若回看今日摘要发现遗漏了值得收藏的内容（`favorite/`）或跨天长线/实体归档（对照 `threads/REGISTRY.yaml`、`entities/REGISTRY.yaml`），顺手补齐并用 `[[短标题]]` 串好。",
  ].join("\n"),
};

export const BEDTIME_HOUSEKEEPING_STAGE_RULES = [
  "# 睡前反思、体检核实与看板对账规则",
  "- **时间梗概由随后的独立纯净梗概轮负责**：本步**不要**写或改 `gists/` 下的时间梗概文件。",
  "- **看板与专卡兜底**：对照 `<memory_radar>` 与今日卡片摘要，清理 `core/state.md` 已恢复或过期条目并刷新长线进度；若发现遗漏了值得逐字留存的原话（`favorite/`）或跨天长线/实体归档（对照 `threads/REGISTRY.yaml`、`entities/REGISTRY.yaml`），顺手补齐并用 `[[短标题]]` 串好。",
].join("\n");

export const BEDTIME_HOUSEKEEPING_TASK_BLOCKS = {
  plain:
    "今晚执行【睡前体检核实与看板对账】（时间梗概 gists/ 将在随后的独立梗概轮单独写作，本步无需写 gists/）。**允许改动范围**：`core/state.md`，以及需要核实合并或补双链的 `favorite/`、`threads/`、`entities/`。请对照 `<memory_radar>` 核实并清理过时状态或补齐双链。",
  withDailyReflect:
    "今晚执行【深度日反思与看板核实】（时间梗概 gists/ 将在随后的独立梗概轮单独写作，本步无需写 gists/）。**允许改动范围**：`reflections/days/YYYY-MM-DD-<slug>.md`、`core/`（`self/user/boundaries/mirror/open/state/dates/glossary`）、`lessons/`，以及兜底补齐的 `favorite/`、`threads/`、`entities/`。请依照 `<daily_reflect_guide>`、`<reflect_context>` 与 `<memory_radar>` 完成深度反思与看板清理。",
} as const;

export const TASK_SPECIFIC_BLOCKS: Record<TidyTaskType, string> = {
  daily_wrapup:
    "本步聚焦事实整理与归档，**允许改动范围仅限**：`episodes/YYYY/MM/DD/ep-*.md`、`threads/`（含 `threads/lists/` 与 `REGISTRY.yaml`）、`entities/`（含 `REGISTRY.yaml`）、`favorite/`、`sensitive/`、`core/state.md`、`core/dates.md`、`core/glossary.md`。按上方四个问题自主判断并完成：近期情景与短期状态、长期专题/实体/收藏/高敏分流（存一份、用 `[[短标题]]` 互链）、以及过期或错误内容的修订与归档。",
  bedtime: BEDTIME_HOUSEKEEPING_TASK_BLOCKS.plain,
};

async function readOptional(absPath: string): Promise<string | null> {
  try {
    const t = await fs.readFile(absPath, "utf8");
    return t.trim() ? t.trim() : null;
  } catch {
    return null;
  }
}

export function formatTidyAttachmentSuffix(
  metadataJson: string | null,
  opts?: { includeMediaHashes?: boolean },
): string {
  if (!metadataJson) return "";
  try {
    const parsed = JSON.parse(metadataJson) as {
      attachments?: unknown;
      videoClip?: { durationSec?: unknown; frameHashes?: unknown };
      voiceClip?: { mediaHash?: unknown; durationSec?: unknown; source?: unknown };
      attachmentDigest?: unknown;
      cinemaDigest?: unknown;
      cinemaSnapshot?: { title?: unknown; progress?: unknown };
    };
    const attachments = Array.isArray(parsed.attachments)
      ? parsed.attachments.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
    const videoDuration =
      parsed.videoClip &&
      typeof parsed.videoClip.durationSec === "number" &&
      Number.isFinite(parsed.videoClip.durationSec)
        ? Math.max(1, Math.round(parsed.videoClip.durationSec))
        : null;
    const voiceClip =
      parsed.voiceClip && typeof parsed.voiceClip === "object"
        ? {
            mediaHash:
              typeof parsed.voiceClip.mediaHash === "string" &&
              /^[a-f0-9]{64}$/i.test(parsed.voiceClip.mediaHash.trim())
                ? parsed.voiceClip.mediaHash.trim().toLowerCase()
                : null,
            durationSec:
              typeof parsed.voiceClip.durationSec === "number" &&
              Number.isFinite(parsed.voiceClip.durationSec)
                ? Math.max(1, Math.round(parsed.voiceClip.durationSec))
                : null,
            source: parsed.voiceClip.source === "system_audio" ? "system_audio" : "mic",
          }
        : null;
    const digest =
      typeof parsed.attachmentDigest === "string" && parsed.attachmentDigest.trim().length > 0
        ? redactSecrets(parsed.attachmentDigest.trim()).text
        : null;
    const cinemaDigest =
      typeof parsed.cinemaDigest === "string" && parsed.cinemaDigest.trim().length > 0
        ? redactSecrets(parsed.cinemaDigest.trim()).text
        : null;
    const parts: string[] = [];
    if (attachments.length > 0 || videoDuration !== null || voiceClip !== null || digest) {
      const hashHint =
        opts?.includeMediaHashes && attachments.length > 0
          ? ` (${attachments.map((h) => `media/${h}`).join(", ")})`
          : "";
      const voiceHashHint =
        opts?.includeMediaHashes && voiceClip?.mediaHash
          ? ` (media/${voiceClip.mediaHash})`
          : "";
      const voiceLabel = voiceClip
        ? voiceClip.source === "system_audio"
          ? voiceClip.durationSec !== null
            ? `分享了约 ${voiceClip.durationSec} 秒电脑音频${voiceHashHint}`
            : `分享了电脑音频${voiceHashHint}`
          : voiceClip.durationSec !== null
            ? `附带了约 ${voiceClip.durationSec} 秒语音${voiceHashHint}`
            : `附带了语音${voiceHashHint}`
        : null;
      const labels: string[] = [];
      if (videoDuration !== null) {
        labels.push(`附带了约 ${videoDuration} 秒短视频`);
      } else if (attachments.length > 0) {
        labels.push(`附带了 ${attachments.length} 张图片${hashHint}`);
      }
      if (voiceLabel) {
        labels.push(voiceLabel);
      }
      const label = labels.length > 0 ? labels.join("、") : "附带了媒体附件";
      parts.push(digest ? `[${label} · 摘要：${digest}]` : `[${label}]`);
    }
    if (cinemaDigest) {
      const prog =
        parsed.cinemaSnapshot && typeof parsed.cinemaSnapshot.progress === "string"
          ? parsed.cinemaSnapshot.progress.split("/")[0]?.trim() ?? ""
          : "";
      const cinemaLabel = prog ? `伴看 ${prog}` : "伴看剧情";
      parts.push(`[${cinemaLabel} · 摘要：${cinemaDigest}]`);
    }
    return parts.length > 0 ? ` ${parts.join(" ")}` : "";
  } catch {
    return "";
  }
}

export function clipExcerpt(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(20, maxChars - 1))}…`;
}

/** 工具输出头尾截断（默认总上限 500 字）：保留首尾关键路径/主题与结果结论，过滤大段正文噪音 */
export function clipHeadTail(text: string, maxChars = 500): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const headLen = Math.floor(maxChars / 2);
  const tailLen = maxChars - headLen;
  const omitted = trimmed.length - maxChars;
  return `${trimmed.slice(0, headLen)}…（省略中间 ${omitted} 字）…${trimmed.slice(trimmed.length - tailLen)}`;
}

/** 统一折算单条事件在整理/搬家预算与低量日攒批中的有效字数（工具输出按头尾 500 字截断 + 头部开销封顶 600 字） */
export function effectiveEventChars(role: string, content: string): number {
  return role === "tool" ? Math.min(content.length, 600) : content.length;
}

export function tailSlice(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `…（前文略）\n${text.slice(text.length - maxChars)}`;
}

export function episodeDirForDay(dayStr: string): string {
  const [y, m, d] = dayStr.split("-");
  return `episodes/${y}/${m}/${d}`;
}

export interface GistWatermarkInfo {
  totalChars: number;
  budgetChars: number;
  softWarnChars: number;
  nearLimit: boolean;
}

export function buildTidyContextBlock(opts: {
  taskType: TidyTaskType;
  targetDay: string;
  gistWatermark?: GistWatermarkInfo;
  forbidGistTarget?: boolean;
}): string {
  const weekday = weekdayOfDay(opts.targetDay);
  const dayDir = episodeDirForDay(opts.targetDay);
  const lines = [
    "<tidy_context>",
    `当前日期：${opts.targetDay}（${weekday}）`,
    `任务类型：${opts.taskType}`,
    `今日情景目录：${dayDir}/（切片 ep-<slug>.md）`,
  ];
  if (opts.taskType === "bedtime" && !opts.forbidGistTarget) {
    lines.push(`日梗概目标：${gistPathFor("day", opts.targetDay)}（单日 150–250 字，上限 300 字）`);
    if (opts.gistWatermark) {
      const { totalChars, budgetChars, softWarnChars, nearLimit } = opts.gistWatermark;
      const pct = Math.round((totalChars / budgetChars) * 100);
      if (nearLimit) {
        lines.push(
          `时间梗概水位：${totalChars} / ${budgetChars} 字（已达 ${pct}%，超过 ${softWarnChars} 字软水位；建议将较早的周/日梗概滚入 gists/months/YYYY-MM.md 或将较早的月梗概滚入 gists/years/YYYY.md，并在 frontmatter 标明 covered_until）`,
        );
      } else {
        lines.push(
          `时间梗概水位：${totalChars} / ${budgetChars} 字（${pct}%，水位充裕；可按需自主决定是否将较早的周/日/月梗概向上滚动合并并标明 covered_until）`,
        );
      }
    }
  }
  lines.push("</tidy_context>");
  return lines.join("\n");
}

function parseOptionalSummary(text: string, touched: string[]): string {
  const match = /\{[\s\S]*"summary"\s*:\s*"([^"]+)"[\s\S]*\}/.exec(text);
  if (match && match[1].trim()) {
    return match[1].trim().slice(0, 60);
  }
  return touched.length > 0 ? `update ${touched.join(", ")}` : "无新增记忆";
}

export interface RawEventRow {
  id: string;
  seq: number;
  turn_id: string | null;
  status: string;
  role: string;
  kind: string;
  content: string;
  metadata: string | null;
  created_at: number;
}

/** 将单条事件渲染为第一人称整理话单行（严格遮罩用户撤回消息原文；工具输出仅保留头尾最多 500 字；omitTimestamp=true 时不贴逐行精确时刻） */
export function formatTidyTranscriptLine(
  e: RawEventRow,
  timeZone: string,
  userLabel: string,
  opts?: { includeMediaHashes?: boolean; omitTimestamp?: boolean },
): string {
  const prefixStamp = opts?.omitTimestamp ? "" : `[${localDateTime(e.created_at, timeZone)}] `;
  const attSuffix = formatTidyAttachmentSuffix(e.metadata, opts);
  let safeContent = redactSecrets(e.content).text;
  let safeAside = "";
  // 助手含内联贴纸 blocks（含纯贴纸回复）或旧版 expressions 贴纸时，保留自然贴纸语义，避免话单出现空行；同时提取心里话 aside
  if (e.role === "assistant" && e.metadata) {
    try {
      const parsedMeta = JSON.parse(e.metadata) as {
        blocks?: unknown;
        expressions?: Array<{ sticker?: { id?: unknown; label?: unknown } }>;
        aside?: unknown;
      };
      if (typeof parsedMeta.aside === "string" && parsedMeta.aside.trim().length > 0) {
        safeAside = redactSecrets(parsedMeta.aside.trim()).text;
      }
      const blocks = parseMessageBlocks(parsedMeta.blocks);
      if (blocks && blocks.some((b) => b.type !== "text")) {
        safeContent = redactSecrets(renderBlocksReadable(blocks)).text;
      } else if (!safeContent.trim() && Array.isArray(parsedMeta.expressions)) {
        const stickerLabels = parsedMeta.expressions
          .map((ex) => {
            const label =
              typeof ex?.sticker?.label === "string" && ex.sticker.label.trim()
                ? ex.sticker.label.trim()
                : typeof ex?.sticker?.id === "string" && ex.sticker.id.trim()
                  ? ex.sticker.id.trim()
                  : "";
            return label ? `[贴纸: ${label}]` : "";
          })
          .filter(Boolean);
        if (stickerLabels.length > 0) {
          safeContent = stickerLabels.join(" ");
        }
      }
    } catch {
      // 忽略损坏 JSON
    }
  }
  const asideSuffix = safeAside ? `（心里话：${safeAside}）` : "";
  if (e.role === "tool" || e.kind === "tool_result") {
    let toolName = "";
    let argsHint = "";
    let okFlag: boolean | undefined;
    if (e.metadata) {
      try {
        const parsed = JSON.parse(e.metadata) as {
          toolName?: unknown;
          arguments?: unknown;
          ok?: unknown;
        };
        if (typeof parsed.toolName === "string" && parsed.toolName.trim()) {
          toolName = parsed.toolName.trim();
        }
        if (parsed.arguments && typeof parsed.arguments === "object") {
          const rawArgs = redactSecrets(JSON.stringify(parsed.arguments)).text;
          if (rawArgs && rawArgs !== "{}") {
            argsHint = rawArgs.length > 160 ? `${rawArgs.slice(0, 159)}…` : rawArgs;
          }
        }
        if (typeof parsed.ok === "boolean") {
          okFlag = parsed.ok;
        }
      } catch {
        // 忽略损坏 JSON
      }
    }
    const statusTag = okFlag === false ? " · 失败" : okFlag === true ? " · 成功" : "";
    const header = toolName
      ? `[工具 ${toolName}${argsHint ? `(${argsHint})` : ""}${statusTag}]`
      : `[工具${statusTag}]`;
    const clipped = clipHeadTail(safeContent, 500);
    return `${prefixStamp}${header} ${clipped || "（无输出）"}`;
  }
  if (e.kind === "wake_trigger") {
    return `${prefixStamp}[系统唤醒] ${safeContent}`;
  }
  if (e.kind === "cinema_relay") {
    let parsedMeta: Record<string, unknown> | null = null;
    if (e.metadata) {
      try {
        const raw = JSON.parse(e.metadata) as unknown;
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          parsedMeta = raw as Record<string, unknown>;
        }
      } catch {
        // 忽略损坏 JSON
      }
    }
    return `${prefixStamp}${formatCinemaRelayContent(safeContent, parsedMeta)}`;
  }
  if (e.status === "retracted") {
    if (e.role === "user") {
      return `${prefixStamp}${userLabel}: （${userLabel}撤回了一条消息）`;
    }
    return `${prefixStamp}我: ${safeContent}${attSuffix}${asideSuffix}（已撤回，${userLabel}看不到内容）`;
  }
  if (e.kind === "door_note") {
    return `${prefixStamp}[${userLabel}从门缝塞进来的纸条 · 当时门处于关闭状态] ${safeContent}${attSuffix}`;
  }
  if (e.role === "assistant" && e.kind === "wake" && e.metadata) {
    try {
      const meta = JSON.parse(e.metadata) as { silent?: unknown };
      if (meta.silent === true) {
        return safeAside
          ? `${prefixStamp}我: [未发言｜心里话：${safeAside}]`
          : `${prefixStamp}我: [保持安静，未发言]`;
      }
    } catch {
      // 忽略损坏 JSON
    }
  }
  return e.role === "user"
    ? `${prefixStamp}${userLabel}: ${safeContent}${attSuffix}`
    : `${prefixStamp}我: ${safeContent}${attSuffix}${asideSuffix}`;
}

function coarsePeriodLabel(hour: number): string {
  if (hour < 6) return "凌晨";
  if (hour < 12) return "上午";
  if (hour < 14) return "中午";
  if (hour < 18) return "下午";
  if (hour < 20) return "傍晚";
  return "晚间";
}

const TRANSCRIPT_GAP_DIVIDER_MS = 30 * 60_000;

/**
 * 渲染去逐行精确时间戳的整理话单：仅在日期切换、粗时段切换（凌晨/上午/中午/下午/傍晚/晚间）或间隔 >= 30 分钟时插入一条分组头，
 * 从源头消除情景卡片里的笔录式 `13:38`/`21:33` 时间戳污染。
 */
export function formatTidyTranscript(
  rows: RawEventRow[],
  timeZone: string,
  userLabel: string,
  opts?: { includeMediaHashes?: boolean },
): string {
  if (rows.length === 0) return "";
  const out: string[] = [];
  let lastDay = "";
  let lastPeriod = "";
  let lastAtMs: number | null = null;

  for (const e of rows) {
    const dt = localDateTime(e.created_at, timeZone); // YYYY-MM-DD HH:MM
    const day = dt.slice(0, 10);
    const hour = Number(dt.slice(11, 13));
    const period = coarsePeriodLabel(Number.isFinite(hour) ? hour : 12);
    const gapMs = lastAtMs !== null ? Math.max(0, e.created_at - lastAtMs) : 0;

    if (day !== lastDay || period !== lastPeriod || gapMs >= TRANSCRIPT_GAP_DIVIDER_MS) {
      let gapNote = "";
      if (lastAtMs !== null && day === lastDay && gapMs >= TRANSCRIPT_GAP_DIVIDER_MS) {
        const mins = Math.round(gapMs / 60_000);
        gapNote = mins >= 60 ? `（约 ${Math.round(mins / 60)} 小时后）` : `（约 ${mins} 分钟后）`;
      }
      out.push(`--- ${day} ${period}${gapNote} ---`);
      lastDay = day;
      lastPeriod = period;
    }
    out.push(formatTidyTranscriptLine(e, timeZone, userLabel, { ...opts, omitTimestamp: true }));
    lastAtMs = e.created_at;
  }
  return out.join("\n");
}

interface BatchEpisodeEntryInput {
  day?: unknown;
  slug?: unknown;
  title?: unknown;
  text?: unknown;
  felt?: unknown;
  pinned?: unknown;
  source_seq?: unknown;
}

function isValidCalendarDate(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const [y, m, d] = day.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m! - 1 &&
    dt.getUTCDate() === d
  );
}

function buildEpisodeMarkdownFromEntry(
  entry: BatchEpisodeEntryInput,
  defaultDay: string,
  defaultSourceSeq: [number, number] | null,
): { ok: true; relPath: string; markdown: string } | { ok: false; error: string } {
  const rawDay = typeof entry.day === "string" && entry.day.trim() ? entry.day.trim() : defaultDay;
  if (!isValidCalendarDate(rawDay)) {
    return { ok: false, error: `day 须为合法日历日期 YYYY-MM-DD，收到: ${rawDay}` };
  }
  const rawSlug = typeof entry.slug === "string" ? entry.slug.trim().replace(/^ep-/, "").replace(/\.md$/, "") : "";
  if (!rawSlug || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(rawSlug)) {
    return { ok: false, error: `slug 仅允许英文/数字/下划线/连字符且非空，收到: ${String(entry.slug ?? "")}` };
  }
  const title = typeof entry.title === "string" ? entry.title.trim() : "";
  if (!title) {
    return { ok: false, error: `ep-${rawSlug} 缺少 title` };
  }
  const text = typeof entry.text === "string" ? entry.text.trim() : "";
  if (!text) {
    return { ok: false, error: `ep-${rawSlug} 缺少正文 text` };
  }
  const felt = typeof entry.felt === "string" && entry.felt.trim() ? entry.felt.trim().replace(/[\r\n]+/g, " ") : undefined;
  const pinned = entry.pinned === true ? true : undefined;

  let sourceSeq = defaultSourceSeq;
  if (entry.source_seq !== undefined) {
    if (
      Array.isArray(entry.source_seq) &&
      entry.source_seq.length === 2 &&
      typeof entry.source_seq[0] === "number" &&
      typeof entry.source_seq[1] === "number" &&
      Number.isInteger(entry.source_seq[0]) &&
      Number.isInteger(entry.source_seq[1]) &&
      entry.source_seq[0] >= 1 &&
      entry.source_seq[1] >= entry.source_seq[0]
    ) {
      sourceSeq = [entry.source_seq[0], entry.source_seq[1]];
    } else {
      return {
        ok: false,
        error: `ep-${rawSlug} 的 source_seq 须为正整数递增区间 [start_seq, end_seq]`,
      };
    }
  }

  const fm: Record<string, unknown> = {
    title,
    kind: "episode",
    status: "active",
    ...(pinned ? { pinned: true } : {}),
    created: rawDay,
    updated: rawDay,
    ...(felt ? { felt } : {}),
    ...(sourceSeq ? { source_seq: sourceSeq } : {}),
  };
  const [y, m, d] = rawDay.split("-");
  const relPath = `episodes/${y}/${m}/${d}/ep-${rawSlug}.md`;
  const yamlBlock = YAML.stringify(fm, { lineWidth: 0 }).trim();
  return { ok: true, relPath, markdown: `---\n${yamlBlock}\n---\n\n${text}\n` };
}

function getBedtimeLastRunAt(db: Database, nowMs: number, timeZone: string): number {
  const row = db
    .query("SELECT meta_json FROM task_cursors WHERE task_key = 'bedtime'")
    .get() as { meta_json: string | null } | null;
  if (row?.meta_json) {
    try {
      const parsed = JSON.parse(row.meta_json) as { last_run_at?: number };
      if (typeof parsed.last_run_at === "number" && Number.isFinite(parsed.last_run_at)) {
        return parsed.last_run_at;
      }
    } catch {
      // 忽略损坏的 meta_json
    }
  }
  return localDateStartMs(localDay(nowMs, timeZone), timeZone);
}

/**
 * 读取现行 core/state.md（按 targetDay 过滤已过期条目）供整理轮对账；
 * 在 daily_wrapup 时一并注入现行 core/glossary.md 与 core/dates.md 防重复登记暗语或纪念日。
 */
async function buildCoreSummaryMaterial(
  memoryDir: string,
  targetDay: string,
  opts: { includeGlossaryAndDates?: boolean } = {},
): Promise<string | null> {
  const [stateRaw, glossaryRaw, datesRaw] = await Promise.all([
    readOptional(path.join(memoryDir, "core/state.md")),
    opts.includeGlossaryAndDates ? readOptional(path.join(memoryDir, "core/glossary.md")) : Promise.resolve(null),
    opts.includeGlossaryAndDates ? readOptional(path.join(memoryDir, "core/dates.md")) : Promise.resolve(null),
  ]);
  const parts: string[] = [];
  if (stateRaw) {
    const filtered = filterActiveStateMarkdown(stateRaw, targetDay);
    if (filtered) {
      parts.push(`# 现行 core/state.md（按 ${targetDay} 过滤后，供短期状态对账）\n${tailSlice(filtered, 1500)}`);
    }
  }
  if (glossaryRaw) {
    const body = stripFrontmatter(glossaryRaw).trim();
    if (body) {
      parts.push(`# 现行 core/glossary.md（防重复记暗语）\n${tailSlice(body, 800)}`);
    }
  }
  if (datesRaw) {
    const body = stripFrontmatter(datesRaw).trim();
    if (body) {
      parts.push(`# 现行 core/dates.md（防重复记日子）\n${tailSlice(body, 800)}`);
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

/**
 * 整理轮各阶段的写入路径硬守卫（与 STAGE_RULES_BLOCKS / TASK_SPECIFIC_BLOCKS 职责白名单保持一致）：
 * - daily_wrapup：仅允许 episodes/、threads/、entities/、favorite/、sensitive/、core/state.md、core/dates.md、core/glossary.md；
 * - bedtime（无日反思）：放行看板/专卡/切片补链与纠偏，拦截 gists/（若 forbidGistIndexWrite）、reflections/ 与 core/{self,user,boundaries,mirror,open}.md；
 * - bedtime（合并日反思）：仅拦截 gists/（交由独立纯净梗概轮写作），放行 reflections/、core/*、lessons/ 等反思产物。
 */
export function checkTidyStageWritePath(
  rawPath: string,
  opts: { taskType: TidyTaskType; includeDailyReflect?: boolean; forbidGistIndexWrite?: boolean },
): { ok: true; rel: string } | { ok: false; reason: string } {
  const norm = normalizeRelPath(rawPath);
  if (!norm.ok || !norm.rel) {
    return { ok: false, reason: norm.ok ? "path 不能为空" : norm.error };
  }
  const rel = norm.rel;
  const lower = rel.toLowerCase();

  if (opts.forbidGistIndexWrite && (GIST_PATH_RE.test(rel) || lower.startsWith("gists/"))) {
    return {
      ok: false,
      reason: `时间梗概 ${rel} 将在随后的独立梗概轮单独写作，本步无需改动 gists/`,
    };
  }

  if (opts.taskType === "daily_wrapup") {
    if (GIST_PATH_RE.test(rel) || lower.startsWith("gists/")) {
      return {
        ok: false,
        reason: `事实整理轮（daily_wrapup）不写时间梗概 gists/（由睡前独立梗概轮负责），已拦截 ${rel}`,
      };
    }
    const allowed =
      lower.startsWith("episodes/") ||
      lower.startsWith("threads/") ||
      lower.startsWith("entities/") ||
      lower.startsWith("favorite/") ||
      lower.startsWith("sensitive/") ||
      lower === "core/state.md" ||
      lower === "core/dates.md" ||
      lower === "core/glossary.md";
    if (!allowed) {
      return {
        ok: false,
        reason: `事实整理轮（daily_wrapup）仅允许写入 episodes/、threads/、entities/、favorite/、sensitive/、core/state.md、core/dates.md 与 core/glossary.md（core/self|user|boundaries|mirror|open.md、reflections/ 与 lessons/ 留待反思轮修订），已拦截 ${rel}`,
      };
    }
    return { ok: true, rel };
  }

  if (opts.taskType === "bedtime" && !opts.includeDailyReflect) {
    const allowed =
      lower.startsWith("episodes/") ||
      lower.startsWith("threads/") ||
      lower.startsWith("entities/") ||
      lower.startsWith("favorite/") ||
      lower.startsWith("sensitive/") ||
      lower.startsWith("lessons/") ||
      lower === "core/state.md" ||
      lower === "core/dates.md" ||
      lower === "core/glossary.md" ||
      (!opts.forbidGistIndexWrite && (GIST_PATH_RE.test(rel) || lower.startsWith("gists/")));
    if (!allowed) {
      return {
        ok: false,
        reason: `本步为睡前看板对账与专卡核实（未触发深度日反思），不允许改动 ${rel}（reflections/ 与核心常驻画像仅在触发深度反思轮时修订）`,
      };
    }
  }

  return { ok: true, rel };
}

/** 执行单批整理写作轮（内部复用，严格校验沙箱路径后再记录内存回滚备份；支持会话尾部热写与独立冷写） */
interface ContinuedTidyConversation {
  systemPrompt: string;
  messages: ChatMessage[];
}

async function executeSingleTidyPass(
  deps: TidyTaskDeps,
  opts: {
    taskType: TidyTaskType;
    batch: RawEventRow[];
    extraMaterials?: string[];
    nightDate?: string;
    gistWatermark?: GistWatermarkInfo;
    hotSession?: HotTidySessionContext | null;
    /** 单批排空后的同会话续接上下文（保持 systemPrompt 与前序消息逐字节不变以命中 KV Cache） */
    continueFrom?: ContinuedTidyConversation | null;
    includeDailyReflect?: boolean;
    /** bedtime 分离出独立 gist 写作轮时，暂不在此步推进 bedtime 游标且禁止本步写入 gists/ */
    skipBedtimeCursor?: boolean;
    stageRulesOverride?: string;
    taskSpecificOverride?: string;
    forbidGistIndexWrite?: boolean;
    signal?: AbortSignal;
  },
): Promise<TidyTaskOutcome & { overflowed?: boolean; conversation?: ContinuedTidyConversation }> {
  const { dataDir, promptsDir, clock, events, memoryIndex, memoryTools, chatModel } = deps;
  const memoryDir = path.join(dataDir, "memory");
  const cursorId = events.getCursor("daily_wrapup") ?? "";
  const hot = opts.hotSession ?? null;
  const cont = opts.continueFrom ?? null;
  const activeModel = hot ? hot.chatModel : chatModel;
  const activeTools = hot
    ? hot.tools
    : opts.taskType === "daily_wrapup"
      ? [...MEMORY_5_TOOL_DEFINITIONS, WRITE_EPISODES_TOOL_DEFINITION]
      : MEMORY_5_TOOL_DEFINITIONS;
  const batchSourceSeq: [number, number] | null =
    opts.batch.length > 0
      ? [opts.batch[0]!.seq, opts.batch[opts.batch.length - 1]!.seq]
      : null;
  const stageRulesBlock = opts.stageRulesOverride ?? STAGE_RULES_BLOCKS[opts.taskType];
  const taskSpecificBlock =
    opts.taskSpecificOverride ??
    (opts.taskType === "bedtime" && opts.includeDailyReflect
      ? BEDTIME_HOUSEKEEPING_TASK_BLOCKS.withDailyReflect
      : TASK_SPECIFIC_BLOCKS[opts.taskType]);

  const targetDay = opts.nightDate ?? localDay(clock.now(), clock.timeZone);

  const [selfMd, userMd, tidyPrompt, threadReg, entReg, lessonReg, subdirsSummary, coreMaterial, identity] = await Promise.all([
    hot || cont ? Promise.resolve(null) : readOptional(path.join(memoryDir, "core", "self.md")),
    hot || cont ? Promise.resolve(null) : readOptional(path.join(memoryDir, "core", "user.md")),
    cont
      ? Promise.resolve(null)
      : readPrompt(promptsDir, "tidy.md", {
          STAGE_RULES_BLOCK: stageRulesBlock,
          TASK_SPECIFIC_BLOCK: taskSpecificBlock,
        }),
    readOptional(path.join(memoryDir, "threads", "REGISTRY.yaml")),
    readOptional(path.join(memoryDir, "entities", "REGISTRY.yaml")),
    readOptional(path.join(memoryDir, "lessons", "REGISTRY.yaml")),
    listMemorySubdirsSummary(memoryDir),
    buildCoreSummaryMaterial(memoryDir, targetDay, {
      includeGlossaryAndDates: opts.taskType === "daily_wrapup",
    }),
    readIdentityProfile(dataDir, clock.now(), clock.timeZone),
  ]);
  const radarCfgForHint = mergeRadarConfig(deps.getConfig?.()?.radar);
  const favoriteWatermarkHint = computeFavoriteWatermarkHint(memoryIndex, clock.now(), {
    maxTotal: radarCfgForHint.favoriteMaxTotal,
    maxPerFolder: radarCfgForHint.favoriteMaxPerFolder,
  });
  const userLabel = identity.userName ?? identity.userPronoun ?? "TA";

  let systemPrompt: string;
  let messages: ChatMessage[];

  if (cont) {
    // 同会话续接：保持 Step 1 的 systemPrompt 与前序消息逐字节不变，直接复用原话与刚写完的卡片上下文命中 KV Cache
    systemPrompt = cont.systemPrompt;
    const contParts: string[] = [
      `<bedtime_phase>\n上一阶段（事实切片与归档）已完成并提交。现在切换至睡前阶段，请直接结合上方原话与刚写好的卡片完成以下规则与目标（不必重复 read 刚才已写的全文）：\n\n${stageRulesBlock}\n\n${taskSpecificBlock}\n</bedtime_phase>`,
      buildTidyContextBlock({
        taskType: opts.taskType,
        targetDay,
        gistWatermark: opts.gistWatermark,
        forbidGistTarget: opts.forbidGistIndexWrite,
      }),
    ];
    if (opts.extraMaterials && opts.extraMaterials.length > 0) {
      contParts.push(...opts.extraMaterials);
    }
    if (coreMaterial) contParts.push(coreMaterial);
    messages = [
      ...cont.messages,
      { role: "user", content: contParts.join("\n\n"), timestamp: clock.now() },
    ];
  } else if (hot) {
    // 会话尾部热写：严格保持 Static Prefix 与历史消息前缀逐字节不变以命中 KV Prompt Cache
    systemPrompt = hot.systemPrompt;
    const tailParts: string[] = [
      `<tidy_mode task="${opts.taskType}">\n${tidyPrompt!.body}\n</tidy_mode>`,
      buildTidyContextBlock({
        taskType: opts.taskType,
        targetDay,
        gistWatermark: opts.gistWatermark,
        forbidGistTarget: opts.forbidGistIndexWrite,
      }),
    ];
    if (opts.batch.length > 0) {
      const firstStamp = localDateTime(opts.batch[0]!.created_at, clock.timeZone);
      const lastStamp = localDateTime(opts.batch[opts.batch.length - 1]!.created_at, clock.timeZone);
      tailParts.push(
        `# 热写说明\n以上对话历史即本次待整理的 ${opts.batch.length} 条记录（${firstStamp} ~ ${lastStamp}）。现在进入静默整理轮，请仅调用记忆工具（glob / grep / read / write / edit）完成归档，最后输出一行纯 JSON 汇总，不要写任何对外回复。`,
      );
    } else {
      tailParts.push(
        opts.forbidGistIndexWrite
          ? `# 热写说明\n请结合刚才的对话与下方今日已整理卡片摘要完成睡前反思与看板对账（时间梗概将在随后的独立梗概轮写作，本步不要写 gists/）。仅调用记忆工具（glob / grep / read / write / edit），最后输出一行纯 JSON 汇总，不要写任何对外回复。`
          : `# 热写说明\n请结合刚才的对话与下方今日已整理卡片摘要完成睡前日梗概整理。仅调用记忆工具（glob / grep / read / write / edit），最后输出一行纯 JSON 汇总，不要写任何对外回复。`,
      );
    }
    if (opts.extraMaterials && opts.extraMaterials.length > 0) {
      tailParts.push(...opts.extraMaterials);
    }
    if (coreMaterial) tailParts.push(coreMaterial);
    if (subdirsSummary) tailParts.push(subdirsSummary);
    if (favoriteWatermarkHint) tailParts.push(favoriteWatermarkHint);
    if (threadReg) tailParts.push(`# threads/REGISTRY.yaml\n${threadReg}`);
    if (entReg) tailParts.push(`# entities/REGISTRY.yaml\n${entReg}`);
    if (lessonReg) tailParts.push(`# lessons/REGISTRY.yaml\n${lessonReg}`);

    messages = [
      ...hot.historyMessages,
      { role: "user", content: tailParts.join("\n\n"), timestamp: clock.now() },
    ];
  } else {
    const sysSections: string[] = [];
    if (selfMd) sysSections.push(`<self>\n${selfMd}\n</self>`);
    if (userMd) sysSections.push(`<user>\n${userMd}\n</user>`);
    sysSections.push(tidyPrompt!.body);
    systemPrompt = sysSections.join("\n\n");

    const transcriptText = formatTidyTranscript(opts.batch, clock.timeZone, userLabel, {
      includeMediaHashes: true,
    });
    const seqHint = batchSourceSeq ? `，seq ${batchSourceSeq[0]}..${batchSourceSeq[1]}` : "";

    const materialParts: string[] = [
      buildTidyContextBlock({
        taskType: opts.taskType,
        targetDay,
        gistWatermark: opts.gistWatermark,
        forbidGistTarget: opts.forbidGistIndexWrite,
      }),
      `# 待整理对话（共 ${opts.batch.length} 条${seqHint}）\n${transcriptText || "（无新增对话，请完成睡前总结）"}`,
    ];
    if (opts.extraMaterials && opts.extraMaterials.length > 0) {
      materialParts.push(...opts.extraMaterials);
    }
    if (coreMaterial) materialParts.push(coreMaterial);
    if (subdirsSummary) materialParts.push(subdirsSummary);
    if (favoriteWatermarkHint) materialParts.push(favoriteWatermarkHint);
    if (threadReg) materialParts.push(`# threads/REGISTRY.yaml\n${threadReg}`);
    if (entReg) materialParts.push(`# entities/REGISTRY.yaml\n${entReg}`);
    if (lessonReg) materialParts.push(`# lessons/REGISTRY.yaml\n${lessonReg}`);

    messages = [
      { role: "user", content: materialParts.join("\n\n"), timestamp: clock.now() },
    ];
  }

  const backups = new Map<string, Uint8Array | null>();
  const touched = new Set<string>();

  const recordBackupIfSafe = async (rawPath: string): Promise<string | null> => {
    const norm = normalizeRelPath(rawPath);
    if (!norm.ok || !norm.rel || !isAllowedWritePath(norm.rel)) {
      return null;
    }
    const rel = norm.rel;
    if (!backups.has(rel)) {
      const abs = path.join(memoryDir, rel);
      try {
        const bytes = await fs.readFile(abs);
        backups.set(rel, bytes);
      } catch {
        backups.set(rel, null);
      }
    }
    return rel;
  };

  const rollback = async (): Promise<void> => {
    for (const [rel, before] of backups.entries()) {
      const abs = path.join(memoryDir, rel);
      if (before === null) {
        await fs.rm(abs, { force: true });
        memoryIndex.removeFromIndex(rel);
      } else {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, before);
        await memoryIndex.reindexFile(rel);
      }
    }
  };

  const executeWriteEpisodesBatch = async (
    rawEntries: unknown,
    recordBackupFn: (rawPath: string) => Promise<string | null>,
    onWritten: (relPath: string) => void,
  ): Promise<{ ok: boolean; output: string }> => {
    if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
      return { ok: false, output: "write_episodes 缺少非空 entries 数组" };
    }
    const writtenPaths: string[] = [];
    const seenBatchPaths = new Set<string>();
    const warnings: string[] = [];
    const errs: string[] = [];
    for (let i = 0; i < rawEntries.length; i++) {
      const item = rawEntries[i];
      if (!item || typeof item !== "object") {
        errs.push(`第 ${i + 1} 条不是对象`);
        continue;
      }
      const built = buildEpisodeMarkdownFromEntry(
        item as BatchEpisodeEntryInput,
        targetDay,
        batchSourceSeq,
      );
      if (!built.ok) {
        errs.push(`第 ${i + 1} 条: ${built.error}`);
        continue;
      }
      if (seenBatchPaths.has(built.relPath)) {
        errs.push(`第 ${i + 1} 条: 同批次重复路径 ${built.relPath}，请使用不同 slug`);
        continue;
      }
      seenBatchPaths.add(built.relPath);
      const safeRel = await recordBackupFn(built.relPath);
      const wRes = await memoryTools.write(built.relPath, built.markdown);
      if (wRes.ok && safeRel) {
        onWritten(safeRel);
        writtenPaths.push(safeRel);
        const noteIdx = wRes.output.indexOf("（");
        if (noteIdx !== -1) {
          warnings.push(`${safeRel}${wRes.output.slice(noteIdx)}`);
        }
      } else {
        errs.push(`${built.relPath}: ${wRes.output}`);
      }
    }
    const warnSuffix = warnings.length > 0 ? `\n提醒：${warnings.join("；")}` : "";
    return errs.length === 0
      ? {
          ok: true,
          output: `已批量写入 ${writtenPaths.length} 张情景切片：${writtenPaths.join("、")}${warnSuffix}`,
        }
      : {
          ok: writtenPaths.length > 0,
          output: `成功写入 ${writtenPaths.length} 张（${writtenPaths.join("、") || "无"}）；失败 ${errs.length} 张：${errs.join("；")}${warnSuffix}`,
        };
  };

  const cfgForTidy = deps.getConfig?.();
  const effectiveThinkingLevel = cfgForTidy ? resolveEffectiveThinkingLevel(cfgForTidy) : undefined;
  const effectiveThinkingBudget = cfgForTidy?.llm?.thinking?.budgetTokens;
  const retryDelays = deps.retryDelaysMs ?? DEFAULT_TIDY_RETRY_DELAYS_MS;

  let finalText = "";
  let failedReason: string | null = null;
  let overflowed = false;
  let deferred = false;

  const maxSteps = opts.includeDailyReflect ? MAX_TIDY_STEPS + 6 : MAX_TIDY_STEPS;

  try {
    for (let step = 0; step < maxSteps; step++) {
      if (opts.signal?.aborted) {
        deferred = true;
        break;
      }
      let stepText = "";
      const stepThinkingAcc = new ThinkingBlockAccumulator();
      let stepStopReason: ChatStopReason | undefined;
      const stepToolCalls: ChatToolCall[] = [];

      // 单步瞬时错误（503/high demand/429/网络抖动）原地退避重试，保留已完成的工具轮次与工作区文件
      for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
        stepText = "";
        stepThinkingAcc.reset();
        stepStopReason = undefined;
        stepToolCalls.length = 0;
        let attemptError: { code: string; message: string; retryable?: boolean } | null = null;

        try {
          for await (const chunk of activeModel.stream({
            purpose: "tidy",
            systemPrompt,
            messages,
            tools: activeTools,
            ...(hot ? { sessionId: hot.sessionId } : {}),
            ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
            ...(effectiveThinkingBudget !== undefined
              ? { thinkingBudgetTokens: effectiveThinkingBudget }
              : {}),
            signal: opts.signal,
          })) {
            if (opts.signal?.aborted) {
              deferred = true;
              break;
            }
            if (chunk.type === "error") {
              if (chunk.code === "CONTEXT_OVERFLOW") {
                overflowed = true;
              }
              attemptError = { code: chunk.code, message: chunk.message, retryable: chunk.retryable };
              break;
            }
            if (chunk.type === "thinking_delta") {
              stepThinkingAcc.push(chunk);
            } else if (chunk.type === "text_delta") {
              stepText += chunk.delta;
            } else if (chunk.type === "tool_call") {
              stepToolCalls.push({
                id: chunk.id,
                name: chunk.name,
                arguments: chunk.args,
                ...(chunk.thoughtSignature ? { thoughtSignature: chunk.thoughtSignature } : {}),
              });
            } else if (chunk.type === "usage") {
              if (chunk.stopReason) stepStopReason = chunk.stopReason;
            }
          }
        } catch (streamErr) {
          if (opts.signal?.aborted) {
            deferred = true;
          } else {
            const msg = streamErr instanceof Error ? streamErr.message : String(streamErr);
            attemptError = { code: "PROVIDER_ERROR", message: msg, retryable: true };
          }
        }

        if (deferred) break;
        if (!attemptError) {
          finalText += stepText;
          break;
        }

        const canRetry =
          attempt < retryDelays.length &&
          isTransientTidyError(attemptError.code, attemptError.message, attemptError.retryable);
        if (canRetry) {
          const waitMs = retryDelays[attempt]!;
          (deps.logger ?? noopLogger).warn(
            "tidy",
            "llm.retry",
            "记忆整理轮遇到瞬时错误，准备退避重试",
            {
              code: attemptError.code,
              meta: {
                taskType: opts.taskType,
                step: step + 1,
                attempt: attempt + 1,
                maxAttempts: retryDelays.length,
                waitMs,
                error: sanitizeLogError(attemptError.message, deps.dataDir),
              },
            },
          );
          await sleepWithAbort(waitMs, opts.signal);
          if (opts.signal?.aborted) {
            deferred = true;
            break;
          }
          continue;
        }

        failedReason = `${attemptError.code}: ${attemptError.message}`;
        break;
      }

      if (deferred || failedReason) break;
      if (stepStopReason === "length") {
        failedReason =
          "OUTPUT_TRUNCATED: 模型输出达到上限（length）被截断，已回滚本次整理且未推进游标（可调大该模型的 maxTokens）";
        break;
      }
      if (
        stepToolCalls.length === 0 &&
        stepText.trim().length === 0 &&
        stepThinkingAcc.hasAny()
      ) {
        failedReason =
          "EMPTY_OUTPUT: 模型仅输出思考过程、未产出正文或工具调用，已回滚本次整理且未推进游标";
        break;
      }
      if (stepToolCalls.length === 0) {
        messages.push({
          role: "assistant",
          content: stepText || '{"summary": "完成本轮整理"}',
          ...stepThinkingAcc.toAssistantFields(),
          ...(activeModel.modelId ? { model: activeModel.modelId } : {}),
          ...(activeModel.providerId ? { provider: activeModel.providerId } : {}),
          timestamp: clock.now(),
        });
        break;
      }

      messages.push({
        role: "assistant",
        content: stepText,
        ...stepThinkingAcc.toAssistantFields(),
        toolCalls: stepToolCalls,
        ...(activeModel.modelId ? { model: activeModel.modelId } : {}),
        ...(activeModel.providerId ? { provider: activeModel.providerId } : {}),
        timestamp: clock.now(),
      });

      for (const tc of stepToolCalls) {
        if (opts.signal?.aborted) {
          deferred = true;
          break;
        }
        let res = {
          ok: false,
          output: hot
            ? `整理轮仅允许使用记忆工具（glob/grep/read/write/edit），已忽略 ${tc.name}`
            : `未知工具 ${tc.name}`,
        };
        const p = String(tc.arguments.path ?? "");
        if (tc.name === "glob") {
          res = await memoryTools.glob(String(tc.arguments.pattern ?? ""));
        } else if (tc.name === "grep") {
          res = await memoryTools.grep(
            String(tc.arguments.pattern ?? ""),
            typeof tc.arguments.path === "string" ? tc.arguments.path : undefined,
            Boolean(tc.arguments.include_archived),
          );
        } else if (tc.name === "read") {
          res = await memoryTools.read(p, {
            offset: typeof tc.arguments.offset === "number" ? tc.arguments.offset : undefined,
            limit: typeof tc.arguments.limit === "number" ? tc.arguments.limit : undefined,
            countAccess: false,
          });
        } else if (tc.name === "write") {
          const stageCheck = checkTidyStageWritePath(p, {
            taskType: opts.taskType,
            includeDailyReflect: opts.includeDailyReflect,
            forbidGistIndexWrite: opts.forbidGistIndexWrite,
          });
          if (!stageCheck.ok) {
            res = { ok: false, output: stageCheck.reason };
          } else {
            const safeRel = await recordBackupIfSafe(p);
            res = await memoryTools.write(p, String(tc.arguments.content ?? ""));
            if (res.ok && safeRel) touched.add(safeRel);
          }
        } else if (tc.name === "edit") {
          const stageCheck = checkTidyStageWritePath(p, {
            taskType: opts.taskType,
            includeDailyReflect: opts.includeDailyReflect,
            forbidGistIndexWrite: opts.forbidGistIndexWrite,
          });
          if (!stageCheck.ok) {
            res = { ok: false, output: stageCheck.reason };
          } else {
            const safeRel = await recordBackupIfSafe(p);
            res = await memoryTools.edit(
              p,
              String(tc.arguments.old_string ?? ""),
              String(tc.arguments.new_string ?? ""),
            );
            if (res.ok && safeRel) touched.add(safeRel);
          }
        } else if (tc.name === "write_episodes") {
          res = await executeWriteEpisodesBatch(
            tc.arguments.entries,
            recordBackupIfSafe,
            (relPath) => touched.add(relPath),
          );
        }

        messages.push({
          role: "toolResult",
          toolCallId: tc.id,
          toolName: tc.name,
          content: res.output,
          isError: !res.ok,
          timestamp: clock.now(),
        });
      }
      if (deferred) break;
    }
  } catch (err) {
    if (opts.signal?.aborted) {
      deferred = true;
    } else {
      failedReason = (err as Error).message;
    }
  }

  if (deferred || failedReason) {
    await rollback();
    return {
      ok: false,
      taskType: opts.taskType,
      mode: hot ? "hot" : "cold",
      ...(deferred ? { deferred: true } : {}),
      ...(overflowed ? { overflowed: true } : {}),
      processedEvents: 0,
      touchedMemoryPaths: [],
      committed: false,
      summary: "",
      lastProcessedEventId: cursorId || null,
      error: deferred ? "DEFERRED_BY_USER" : (failedReason ?? "整理失败"),
    };
  }

  let summary = parseOptionalSummary(finalText, Array.from(touched));
  let reviewSummary: TidyReviewSummary | undefined;
  let reviewCommitSuffix = "";
  const reviewCfg = mergeReviewConfig(cfgForTidy?.review);

  // C2.7 Stage B（写后独立只读复核）+ Stage C（Psyber 自主修订）：仅对带原始对话的整理轮执行，全程非阻塞降级
  if (opts.batch.length > 0 && reviewCfg.enabled && deps.reviewModel && !opts.signal?.aborted) {
    const stageATouched = Array.from(touched);
    const transcriptText = formatTidyTranscript(opts.batch, clock.timeZone, userLabel, {
      includeMediaHashes: true,
    });
    const reviewStartMs = Date.now();
    const reviewRes = await runTidyReviewPass({
      promptsDir,
      memoryDir,
      clock,
      reviewModel: deps.reviewModel,
      transcriptText,
      touchedMemoryPaths: stageATouched,
      backups,
      timeoutMs: reviewCfg.timeoutMs,
      config: cfgForTidy,
      signal: opts.signal,
      logger: deps.logger,
    });
    const stageBMs = Math.max(0, Date.now() - reviewStartMs);
    let stageCMs: number | undefined;
    let stageCTouchedCount: number | undefined;
    let reviewStage: "stage_b" | "stage_c" = "stage_b";

    if (!reviewRes.ok) {
      const rawErr = reviewRes.error ?? "";
      const safeCode =
        /^[A-Z][A-Z0-9_]{1,63}$/.test(rawErr) && detectSecrets(rawErr).length === 0
          ? rawErr
          : "REVIEW_FAILED";
      (deps.logger ?? noopLogger).warn(
        "review",
        "review.stage_b_degraded",
        "写后复核 Stage B 降级跳过，保留 Stage A 写入",
        {
          code: safeCode,
          meta: {
            taskType: opts.taskType,
            timedOut: Boolean(reviewRes.timedOut),
            ...(rawErr ? { error: sanitizeLogError(rawErr, deps.dataDir) } : {}),
          },
        },
      );
      reviewSummary = {
        status: "skipped",
        rawIssuesCount: reviewRes.rawIssuesCount,
        filteredIssuesCount: 0,
        droppedIssuesCount: reviewRes.droppedIssues.length,
        fixed: 0,
        rejected: 0,
        reason: reviewRes.error,
      };
      reviewCommitSuffix = " [review: skipped]";
    } else if (reviewRes.validIssues.length === 0) {
      reviewSummary = {
        status: "passed",
        rawIssuesCount: reviewRes.rawIssuesCount,
        filteredIssuesCount: 0,
        droppedIssuesCount: reviewRes.droppedIssues.length,
        fixed: 0,
        rejected: 0,
      };
      reviewCommitSuffix = " [review: fixed=0, rejected=0]";
    } else {
      reviewStage = "stage_c";
      const stageCStartMs = Date.now();
      const revRes = await runTidyRevisionPass({
        promptsDir,
        memoryDir,
        clock,
        activeModel,
        activeTools,
        ...(hot ? { sessionId: hot.sessionId } : {}),
        systemPrompt,
        stageAMessages: messages,
        validIssues: reviewRes.validIssues,
        memoryTools,
        memoryIndex,
        checkWritePath: (rawPath) =>
          checkTidyStageWritePath(rawPath, {
            taskType: opts.taskType,
            includeDailyReflect: opts.includeDailyReflect,
            forbidGistIndexWrite: opts.forbidGistIndexWrite,
          }),
        executeWriteEpisodes: executeWriteEpisodesBatch,
        timeoutMs: reviewCfg.timeoutMs,
        config: cfgForTidy,
        signal: opts.signal,
      });
      stageCMs = Math.max(0, Date.now() - stageCStartMs);
      stageCTouchedCount = revRes.touchedPaths.length;

      if (!revRes.ok) {
        const rawErr = revRes.error ?? "";
        const safeCode =
          /^[A-Z][A-Z0-9_]{1,63}$/.test(rawErr) && detectSecrets(rawErr).length === 0
            ? rawErr
            : "REVISION_FAILED";
        (deps.logger ?? noopLogger).warn(
          "review",
          "review.stage_c_rolled_back",
          "自主修订 Stage C 异常，已仅回滚 Stage C 并保留 Stage A",
          {
            code: safeCode,
            meta: {
              taskType: opts.taskType,
              validIssuesCount: reviewRes.validIssues.length,
              ...(rawErr ? { error: sanitizeLogError(rawErr, deps.dataDir) } : {}),
            },
          },
        );
        reviewSummary = {
          status: "skipped",
          rawIssuesCount: reviewRes.rawIssuesCount,
          filteredIssuesCount: reviewRes.validIssues.length,
          droppedIssuesCount: reviewRes.droppedIssues.length,
          fixed: 0,
          rejected: 0,
          reason: revRes.error,
        };
        reviewCommitSuffix = " [review: skipped]";
      } else {
        for (const relPath of revRes.touchedPaths) touched.add(relPath);
        messages = revRes.messages;
        if (revRes.unparsed || !revRes.parsedSummary) {
          reviewSummary = {
            status: "unparsed",
            rawIssuesCount: reviewRes.rawIssuesCount,
            filteredIssuesCount: reviewRes.validIssues.length,
            droppedIssuesCount: reviewRes.droppedIssues.length,
            fixed: 0,
            rejected: 0,
          };
          reviewCommitSuffix = " [review: unparsed]";
        } else {
          if (revRes.parsedSummary.fixed > 0 && revRes.parsedSummary.summary) {
            summary = revRes.parsedSummary.summary;
          }
          reviewSummary = {
            status: "revised",
            rawIssuesCount: reviewRes.rawIssuesCount,
            filteredIssuesCount: reviewRes.validIssues.length,
            droppedIssuesCount: reviewRes.droppedIssues.length,
            fixed: revRes.parsedSummary.fixed,
            rejected: revRes.parsedSummary.rejected,
            ...(revRes.parsedSummary.summary ? { summary: revRes.parsedSummary.summary } : {}),
          };
          reviewCommitSuffix = ` [review: fixed=${revRes.parsedSummary.fixed}, rejected=${revRes.parsedSummary.rejected}]`;
        }
      }
    }

    const reviewModelLabel = [deps.reviewModel.providerId, deps.reviewModel.modelId]
      .filter((s): s is string => Boolean(s && s.trim()))
      .join("/");
    const droppedReasons = reviewRes.droppedIssues.map((d) => d.reason);
    await appendReviewLog(dataDir, {
      ts: new Date(clock.now()).toISOString(),
      taskType: opts.taskType,
      mode: hot ? "hot" : "cold",
      status: reviewSummary.status,
      stage: reviewStage,
      ...(reviewModelLabel ? { model: reviewModelLabel } : {}),
      timeoutMs: reviewCfg.timeoutMs,
      stageBMs,
      ...(stageCMs !== undefined ? { stageCMs } : {}),
      totalMs: Math.max(0, Date.now() - reviewStartMs),
      batchEvents: opts.batch.length,
      stageATouchedCount: stageATouched.length,
      ...(stageCTouchedCount !== undefined ? { stageCTouchedCount } : {}),
      rawIssuesCount: reviewSummary.rawIssuesCount,
      filteredIssuesCount: reviewSummary.filteredIssuesCount,
      droppedIssuesCount: reviewSummary.droppedIssuesCount,
      ...(droppedReasons.length > 0 ? { droppedReasons } : {}),
      fixed: reviewSummary.fixed,
      rejected: reviewSummary.rejected,
      ...(reviewSummary.summary ? { summary: reviewSummary.summary } : {}),
      ...(reviewSummary.reason ? { error: reviewSummary.reason } : {}),
    }, deps.logger);
  }

  const touchedList = Array.from(touched);
  if (summary === "无新增记忆" && touchedList.length > 0) {
    summary = `update ${touchedList.join(", ")}`;
  }
  const commitTag = opts.taskType === "bedtime" && opts.includeDailyReflect ? "bedtime+reflect" : opts.taskType;
  const committed =
    touchedList.length > 0
      ? await commitMemoryPaths(dataDir, touchedList, `memory(${commitTag}): ${summary}${reviewCommitSuffix}`)
      : false;

  const lastProcessedId = opts.batch.length > 0 ? opts.batch[opts.batch.length - 1].id : cursorId;
  if (opts.batch.length > 0) {
    events.setCursor("daily_wrapup", lastProcessedId);
  }
  if (opts.taskType === "bedtime" && !opts.skipBedtimeCursor) {
    events.setCursor("bedtime", lastProcessedId, {
      last_gist_date: opts.nightDate ?? null,
      last_run_at: clock.now(),
    });
  }

  return {
    ok: true,
    taskType: opts.taskType,
    mode: hot ? "hot" : "cold",
    processedEvents: opts.batch.length,
    touchedMemoryPaths: touchedList,
    committed,
    summary,
    lastProcessedEventId: lastProcessedId || null,
    ...(reviewSummary ? { review: reviewSummary } : {}),
    conversation: { systemPrompt, messages },
  };
}

function queryPendingEventRows(
  db: Database,
  cursorId: string,
  maxSeq?: number | null,
  excludeEventIds?: ReadonlySet<string>,
): RawEventRow[] {
  // 优先按 cursorId 反查实际 seq 后以 seq > cursorSeq 查询，避免排队消息 moveEventToTail 后旧 ULID 导致漏整理
  const cursorSeq = resolveEventCursorSeq(db, cursorId);
  const hasMaxSeq = typeof maxSeq === "number" && Number.isFinite(maxSeq);
  const rows = (
    cursorSeq !== null
      ? hasMaxSeq
        ? db
            .query(
              `SELECT id, seq, turn_id, status, role, kind, content, metadata, created_at
               FROM events
               WHERE status IN ('active', 'retracted')
                 AND role IN ('user', 'assistant', 'tool')
                 AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result', 'cinema_relay')
                 AND seq > ?
                 AND seq <= ?
               ORDER BY seq ASC`,
            )
            .all(cursorSeq, maxSeq)
        : db
            .query(
              `SELECT id, seq, turn_id, status, role, kind, content, metadata, created_at
               FROM events
               WHERE status IN ('active', 'retracted')
                 AND role IN ('user', 'assistant', 'tool')
                 AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result', 'cinema_relay')
                 AND seq > ?
               ORDER BY seq ASC`,
            )
            .all(cursorSeq)
      : hasMaxSeq
        ? db
            .query(
              `SELECT id, seq, turn_id, status, role, kind, content, metadata, created_at
               FROM events
               WHERE status IN ('active', 'retracted')
                 AND role IN ('user', 'assistant', 'tool')
                 AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result', 'cinema_relay')
                 AND id > ?
                 AND seq <= ?
               ORDER BY seq ASC`,
            )
            .all(cursorId, maxSeq)
        : db
            .query(
              `SELECT id, seq, turn_id, status, role, kind, content, metadata, created_at
               FROM events
               WHERE status IN ('active', 'retracted')
                 AND role IN ('user', 'assistant', 'tool')
                 AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result', 'cinema_relay')
                 AND id > ?
               ORDER BY seq ASC`,
            )
            .all(cursorId)
  ) as RawEventRow[];
  if (!excludeEventIds || excludeEventIds.size === 0) return rows;
  return rows.filter((r) => !excludeEventIds.has(r.id));
}

function queryNextPendingBatch(
  db: Database,
  cursorId: string,
  maxSeq?: number | null,
  budgetChars = MIN_COLD_TIDY_BUDGET_CHARS,
  excludeEventIds?: ReadonlySet<string>,
): RawEventRow[] {
  const allPending = queryPendingEventRows(db, cursorId, maxSeq, excludeEventIds);

  const batch: RawEventRow[] = [];
  let chars = 0;
  for (let i = 0; i < allPending.length; i++) {
    const ev = allPending[i];
    const effectiveLen = effectiveEventChars(ev.role, ev.content);
    const nextChars = chars + effectiveLen;
    if (batch.length > 0 && nextChars > budgetChars && ev.turn_id !== batch[batch.length - 1].turn_id) {
      break;
    }
    batch.push(ev);
    chars = nextChars;
  }
  return batch;
}

/**
 * Ring 1 单队列单轮记忆整理任务（daily_wrapup / bedtime）：
 * - daily_wrapup：按 10_000 字循环切批排空（可选 maxSeq 截断）
 * - bedtime：先循环排空剩余未整理对话，再由独立纯净梗概轮写当日 gists/days/YYYY-MM-DD.md；
 *   并报告当前激活态梗概水位（共享 8000 字预算、80% 软提醒），由 AI 自主决定是否向上滚动并更新 covered_until。
 */
function queryAllPendingEvents(
  db: Database,
  cursorId: string,
  maxSeq?: number | null,
  excludeEventIds?: ReadonlySet<string>,
): RawEventRow[] {
  return queryPendingEventRows(db, cursorId, maxSeq, excludeEventIds);
}

const REVIEW_STATUS_PRIORITY: Record<TidyReviewSummary["status"], number> = {
  passed: 0,
  revised: 1,
  unparsed: 2,
  skipped: 3,
};

function mergeTidyReviewSummary(
  prev: TidyReviewSummary | undefined,
  next: TidyReviewSummary | undefined,
): TidyReviewSummary | undefined {
  if (!next) return prev;
  if (!prev) return next;
  const status =
    REVIEW_STATUS_PRIORITY[next.status] >= REVIEW_STATUS_PRIORITY[prev.status]
      ? next.status
      : prev.status;
  const summary = next.summary ?? prev.summary;
  const reason = next.reason ?? prev.reason;
  return {
    status,
    rawIssuesCount: prev.rawIssuesCount + next.rawIssuesCount,
    filteredIssuesCount: prev.filteredIssuesCount + next.filteredIssuesCount,
    droppedIssuesCount: prev.droppedIssuesCount + next.droppedIssuesCount,
    fixed: prev.fixed + next.fixed,
    rejected: prev.rejected + next.rejected,
    ...(summary ? { summary } : {}),
    ...(reason ? { reason } : {}),
  };
}

export async function runMemoryTidyTask(
  deps: TidyTaskDeps,
  opts: {
    taskType: TidyTaskType;
    nightDate?: string;
    maxSeq?: number | null;
    excludeEventIds?: ReadonlySet<string>;
    hotSession?: HotTidySessionContext | null;
    isHistoricalReplay?: boolean;
    historicalDistanceNote?: string;
    extraMaterials?: string[];
    signal?: AbortSignal;
  },
): Promise<TidyTaskOutcome> {
  let activeHotSession = opts.hotSession ?? null;

  if (opts.taskType === "daily_wrapup") {
    let totalDrained = 0;
    const allTouched = new Set<string>();
    let anyCommitted = false;
    let lastSummary = "无新增记忆";
    let lastProcessedEventId = deps.events.getCursor("daily_wrapup");
    let lastReview: TidyReviewSummary | undefined;

    // 优先尝试会话尾部热写（吃满 KV Cache）；仅在 CONTEXT_OVERFLOW 时自动降级回 10k 分批冷写
    if (activeHotSession) {
      const cursorId = deps.events.getCursor("daily_wrapup") ?? "";
      const allPending = queryAllPendingEvents(deps.db, cursorId, opts.maxSeq, opts.excludeEventIds);
      if (allPending.length === 0) {
        return {
          ok: true,
          taskType: "daily_wrapup",
          mode: "hot",
          processedEvents: 0,
          touchedMemoryPaths: [],
          committed: false,
          summary: "无新增记忆",
          lastProcessedEventId,
        };
      }
      const hotRes = await executeSingleTidyPass(deps, {
        taskType: "daily_wrapup",
        batch: allPending,
        nightDate: opts.nightDate,
        hotSession: activeHotSession,
        signal: opts.signal,
      });
      if (hotRes.ok) {
        return {
          ok: true,
          taskType: "daily_wrapup",
          mode: "hot",
          processedEvents: hotRes.processedEvents,
          touchedMemoryPaths: hotRes.touchedMemoryPaths,
          committed: hotRes.committed,
          summary: hotRes.summary,
          lastProcessedEventId: hotRes.lastProcessedEventId,
          ...(hotRes.review ? { review: hotRes.review } : {}),
        };
      }
      if (hotRes.deferred || !hotRes.overflowed) {
        return {
          ...hotRes,
          processedEvents: 0,
          touchedMemoryPaths: [],
          committed: false,
          lastProcessedEventId,
        };
      }
      // 热写遭遇 CONTEXT_OVERFLOW：降级回分批冷写兜底
      activeHotSession = null;
    }

    let coldBudgetChars = computeColdTidyBudgetChars(deps.chatModel, deps.getConfig?.());
    while (true) {
      const cursorId = deps.events.getCursor("daily_wrapup") ?? "";
      const batch = queryNextPendingBatch(
        deps.db,
        cursorId,
        opts.maxSeq,
        coldBudgetChars,
        opts.excludeEventIds,
      );
      if (batch.length === 0) break;
      const passRes = await executeSingleTidyPass(deps, {
        taskType: "daily_wrapup",
        batch,
        extraMaterials: opts.extraMaterials,
        nightDate: opts.nightDate,
        signal: opts.signal,
      });
      if (!passRes.ok) {
        if (
          passRes.overflowed &&
          batch.length > 1 &&
          coldBudgetChars > MIN_COLD_TIDY_BUDGET_CHARS
        ) {
          coldBudgetChars = Math.max(
            MIN_COLD_TIDY_BUDGET_CHARS,
            Math.floor(coldBudgetChars / 2),
          );
          continue;
        }
        return {
          ...passRes,
          mode: "cold",
          processedEvents: totalDrained,
          touchedMemoryPaths: Array.from(allTouched),
          committed: anyCommitted,
          lastProcessedEventId,
        };
      }
      totalDrained += passRes.processedEvents;
      for (const p of passRes.touchedMemoryPaths) allTouched.add(p);
      if (passRes.committed) anyCommitted = true;
      lastSummary = passRes.summary;
      lastProcessedEventId = passRes.lastProcessedEventId ?? lastProcessedEventId;
      lastReview = mergeTidyReviewSummary(lastReview, passRes.review);
    }

    return {
      ok: true,
      taskType: "daily_wrapup",
      mode: "cold",
      processedEvents: totalDrained,
      touchedMemoryPaths: Array.from(allTouched),
      committed: anyCommitted,
      summary: lastSummary,
      lastProcessedEventId,
      ...(lastReview ? { review: lastReview } : {}),
    };
  }

  // bedtime：步骤 1 —— 优先热写排空游标后剩余未整理对话，超容自动降级冷写；单批排空时保留上下文供步骤 2 续接命中缓存
  let totalDrained = 0;
  const allTouched = new Set<string>();
  let anyCommitted = false;
  let usedMode: "hot" | "cold" = activeHotSession ? "hot" : "cold";
  let continuedConv: ContinuedTidyConversation | null = null;
  let lastReview: TidyReviewSummary | undefined;

  if (activeHotSession) {
    const cursorId = deps.events.getCursor("daily_wrapup") ?? "";
    const allPending = queryAllPendingEvents(deps.db, cursorId, opts.maxSeq, opts.excludeEventIds);
    if (allPending.length > 0) {
      const hotDrain = await executeSingleTidyPass(deps, {
        taskType: "daily_wrapup",
        batch: allPending,
        nightDate: opts.nightDate,
        hotSession: activeHotSession,
        signal: opts.signal,
      });
      if (hotDrain.ok) {
        totalDrained += hotDrain.processedEvents;
        for (const p of hotDrain.touchedMemoryPaths) allTouched.add(p);
        if (hotDrain.committed) anyCommitted = true;
        if (hotDrain.review) lastReview = hotDrain.review;
        continuedConv = hotDrain.conversation ?? null;
      } else if (hotDrain.deferred || !hotDrain.overflowed) {
        return {
          ...hotDrain,
          taskType: "bedtime",
        };
      } else {
        activeHotSession = null;
        usedMode = "cold";
      }
    }
  }

  if (!activeHotSession) {
    let coldBudgetChars = computeColdTidyBudgetChars(deps.chatModel, deps.getConfig?.());
    let coldPassCount = 0;
    while (true) {
      const cursorId = deps.events.getCursor("daily_wrapup") ?? "";
      const batch = queryNextPendingBatch(
        deps.db,
        cursorId,
        opts.maxSeq,
        coldBudgetChars,
        opts.excludeEventIds,
      );
      if (batch.length === 0) break;
      const drainRes = await executeSingleTidyPass(deps, {
        taskType: "daily_wrapup",
        batch,
        extraMaterials: opts.extraMaterials,
        nightDate: opts.nightDate,
        signal: opts.signal,
      });
      if (!drainRes.ok) {
        if (
          drainRes.overflowed &&
          batch.length > 1 &&
          coldBudgetChars > MIN_COLD_TIDY_BUDGET_CHARS
        ) {
          coldBudgetChars = Math.max(
            MIN_COLD_TIDY_BUDGET_CHARS,
            Math.floor(coldBudgetChars / 2),
          );
          continue;
        }
        return {
          ...drainRes,
          taskType: "bedtime",
          mode: "cold",
        };
      }
      coldPassCount += 1;
      totalDrained += drainRes.processedEvents;
      for (const p of drainRes.touchedMemoryPaths) allTouched.add(p);
      if (drainRes.committed) anyCommitted = true;
      lastReview = mergeTidyReviewSummary(lastReview, drainRes.review);
      // 仅当整个待整理队列在单批内一次排空时，保留会话供 bedtime 步骤 2 续接；多批切分则走独立冷写防上下文不全
      continuedConv = coldPassCount === 1 ? (drainRes.conversation ?? null) : null;
    }
  }

  // bedtime：步骤 2 —— 注入今日已整理卡片摘要 + 当前激活态梗概水位 + 日反思门控（通过时同轮合并执行）
  const nowMs = deps.clock.now();
  const tz = deps.clock.timeZone;
  const targetDay = opts.nightDate ?? localDay(nowMs, tz);
  const memoryDir = path.join(deps.dataDir, "memory");
  const sinceMs = Math.min(
    getBedtimeLastRunAt(deps.db, nowMs, tz),
    localDateStartMs(targetDay, tz),
  );
  const extraMaterials: string[] = [];

  const recentCards = deps.memoryIndex
    .listAllRows()
    .filter(
      (r) =>
        r.kind !== "reflection" &&
        (r.updated_at >= sinceMs || allTouched.has(r.path)) &&
        (r.space === "episodes" ||
          r.space.startsWith("thread:") ||
          r.space.startsWith("entity:") ||
          r.space === "favorite" ||
          r.space === "lessons"),
    );

  // 仅当传入 decisionClient 时在 bedtime 前跑只读体检雷达 + 日反思门控，通过则同轮合并写 rf-*.md 与日梗概
  let radarRes: MemoryRadarResult | null = null;
  let radarMeta: TidyTaskOutcome["radar"];
  if (deps.decisionClient && recentCards.length > 0 && !opts.signal?.aborted) {
    radarRes = await runMemoryRadar({
      db: deps.db,
      dataDir: deps.dataDir,
      promptsDir: deps.promptsDir,
      clock: deps.clock,
      memoryIndex: deps.memoryIndex,
      decisionClient: deps.decisionClient,
      embedding: deps.embedding,
      scope: "bedtime",
      targetDay,
      newCardPaths: recentCards.map((c) => c.path),
      radarConfig: deps.getConfig?.()?.radar,
      episodeFadeDays: deps.getConfig?.()?.recall?.episodeFadeDays,
      includeOpenBoardInBlock: false,
      signal: opts.signal,
      logger: deps.logger,
    });
    radarMeta = {
      executed: radarRes.executed,
      boardItemsChecked: radarRes.boardItemsChecked,
      pairsEvaluated: radarRes.pairsEvaluated,
      findingsCount: radarRes.findings.filter(
        (f) => !(f.source === "board" && f.targetPath === "core/open.md"),
      ).length,
    };
  }

  let dailyReflectMeta: TidyTaskOutcome["dailyReflect"];
  let mergedDailyReflect = false;
  let dailyReflectHeadBefore: string | null = null;
  if (deps.decisionClient && !opts.signal?.aborted) {
    const gate = await evaluateReflectGate(
      {
        db: deps.db,
        dataDir: deps.dataDir,
        clock: deps.clock,
        decisionClient: deps.decisionClient,
        logger: deps.logger,
      },
      {
        scope: "daily",
        targetDay,
        radarHint: radarRes?.reflectGateHint ?? null,
        signal: opts.signal,
      },
    );
    dailyReflectHeadBefore = gate.headCommit;
    dailyReflectMeta = {
      triggered: gate.shouldReflect,
      ...(gate.skipReason ? { skipReason: gate.skipReason } : {}),
      ...(gate.decisionScores ? { decisionScores: gate.decisionScores } : {}),
    };
    if (gate.shouldReflect) {
      mergedDailyReflect = true;
      if (radarRes && radarMeta) {
        radarMeta.findingsCount = radarRes.findings.length;
      }
      const [reflectPrompt, openMd, coreWatermark] = await Promise.all([
        readPrompt(deps.promptsDir, "reflect.md", {
          SHARED_SCHEMA_BLOCK: "",
          REFLECT_SCOPE_BLOCK: REFLECT_SCOPE_BLOCKS.daily,
        }),
        readOptional(path.join(memoryDir, "core", "open.md")),
        buildCoreBudgetWatermark(memoryDir),
      ]);
      extraMaterials.push(`<daily_reflect_guide>\n${reflectPrompt.body}\n</daily_reflect_guide>`);
      extraMaterials.push(
        buildReflectContextBlock({
          scope: "daily",
          targetDay,
          changedPaths: gate.changedPaths,
          dailyRefPaths: gate.dailyRefPaths,
          isHistoricalReplay: opts.isHistoricalReplay,
          historicalDistanceNote: opts.historicalDistanceNote,
        }),
      );
      if (openMd) {
        const openBody = stripFrontmatter(openMd).trim();
        if (openBody) {
          extraMaterials.push(`# 现行 core/open.md（未完挂念与待观察问号）\n${tailSlice(openBody, 1500)}`);
        }
      }
      if (coreWatermark) {
        extraMaterials.push(coreWatermark);
      }
    }
  }

  if (radarRes && radarRes.findings.length > 0 && !opts.signal?.aborted) {
    const radarBlock = mergedDailyReflect
      ? renderMemoryRadarBlock(radarRes.findings, {
          scope: "bedtime",
          includeOpenBoard: true,
          maxItems: mergeRadarConfig(deps.getConfig?.()?.radar).maxFindingsDaily,
        })
      : radarRes.renderedBlock;
    if (radarBlock) {
      extraMaterials.push(radarBlock);
    }
  }

  if (recentCards.length > 0) {
    const cardLines: string[] = [];
    let excerptBudget = 2400;
    for (const c of recentCards) {
      const header = `- ${c.path}（${c.kind} · ${c.status}）：${c.title}`;
      if (excerptBudget > 60) {
        const raw = await readOptional(path.join(memoryDir, c.path));
        if (raw) {
          const excerpt = clipExcerpt(stripFrontmatter(raw), Math.min(350, excerptBudget));
          if (excerpt) {
            excerptBudget -= excerpt.length;
            cardLines.push(`${header}\n  摘要：${excerpt}`);
            continue;
          }
        }
      }
      cardLines.push(header);
    }
    extraMaterials.push(`# 今日已整理卡片摘要（共 ${recentCards.length} 张）\n${cardLines.join("\n")}`);
  }

  // bedtime 步骤 2（按需）：仅当触发深度日反思或体检雷达扫出线索时，先跑一轮反思与看板核实（不写 gists/，留给下方独立纯净梗概轮）
  const needsBedtimeHousekeeping =
    mergedDailyReflect || (radarRes !== null && radarRes.findings.length > 0);
  let lastSummary = "完成睡前整理";
  let lastProcessedEventId = deps.events.getCursor("daily_wrapup");

  if (needsBedtimeHousekeeping) {
    const housekeepingOverride = mergedDailyReflect
      ? BEDTIME_HOUSEKEEPING_TASK_BLOCKS.withDailyReflect
      : BEDTIME_HOUSEKEEPING_TASK_BLOCKS.plain;

    let bedtimeRes = await executeSingleTidyPass(deps, {
      taskType: "bedtime",
      batch: [],
      extraMaterials,
      nightDate: targetDay,
      hotSession: activeHotSession,
      continueFrom: continuedConv,
      includeDailyReflect: mergedDailyReflect,
      skipBedtimeCursor: true,
      stageRulesOverride: BEDTIME_HOUSEKEEPING_STAGE_RULES,
      taskSpecificOverride: housekeepingOverride,
      forbidGistIndexWrite: true,
      signal: opts.signal,
    });
    if (!bedtimeRes.ok && bedtimeRes.overflowed && (continuedConv || activeHotSession)) {
      usedMode = "cold";
      bedtimeRes = await executeSingleTidyPass(deps, {
        taskType: "bedtime",
        batch: [],
        extraMaterials,
        nightDate: targetDay,
        includeDailyReflect: mergedDailyReflect,
        skipBedtimeCursor: true,
        stageRulesOverride: BEDTIME_HOUSEKEEPING_STAGE_RULES,
        taskSpecificOverride: housekeepingOverride,
        forbidGistIndexWrite: true,
        signal: opts.signal,
      });
    }

    if (!bedtimeRes.ok) {
      return {
        ...bedtimeRes,
        mode: usedMode,
        ...(dailyReflectMeta ? { dailyReflect: dailyReflectMeta } : {}),
        ...(radarMeta ? { radar: radarMeta } : {}),
      };
    }
    for (const p of bedtimeRes.touchedMemoryPaths) allTouched.add(p);
    if (bedtimeRes.committed) anyCommitted = true;
    lastSummary = bedtimeRes.summary;
    lastProcessedEventId = bedtimeRes.lastProcessedEventId ?? lastProcessedEventId;

    if (mergedDailyReflect) {
      const newHead = (await getMemoryHeadCommit(deps.dataDir)) ?? dailyReflectHeadBefore;
      markReflectCursorCompleted(deps.db, "daily", deps.clock.now(), {
        targetDay,
        commitHash: newHead,
        committed: bedtimeRes.committed,
      });
    }
  }

  // bedtime 步骤 3：独立纯净时间梗概写作轮（加载 prompts/gist.md，隔离 Schema/注册表/雷达污染，强制硬字数与格式门禁）
  const gistRes = await runMemoryGistPass(
    {
      dataDir: deps.dataDir,
      promptsDir: deps.promptsDir,
      clock: deps.clock,
      memoryIndex: deps.memoryIndex,
      memoryTools: deps.memoryTools,
      chatModel: deps.chatModel,
      getConfig: deps.getConfig,
      retryDelaysMs: deps.retryDelaysMs,
      logger: deps.logger,
    },
    {
      targetDay,
      recentCards: recentCards.map((c) => ({
        path: c.path,
        kind: c.kind,
        status: c.status,
        title: c.title,
      })),
      signal: opts.signal,
    },
  );
  if (!gistRes.ok) {
    return {
      ok: false,
      taskType: "bedtime",
      mode: usedMode,
      ...(gistRes.deferred ? { deferred: true } : {}),
      processedEvents: totalDrained,
      touchedMemoryPaths: Array.from(allTouched),
      committed: anyCommitted,
      summary: lastSummary,
      lastProcessedEventId,
      ...(dailyReflectMeta ? { dailyReflect: dailyReflectMeta } : {}),
      ...(radarMeta ? { radar: radarMeta } : {}),
      error: gistRes.error ?? "时间梗概写作失败",
    };
  }
  for (const p of gistRes.touchedMemoryPaths) allTouched.add(p);
  if (gistRes.committed) anyCommitted = true;
  if (gistRes.summary) lastSummary = gistRes.summary;

  const finalCursorId = deps.events.getCursor("daily_wrapup") ?? "";
  deps.events.setCursor("bedtime", finalCursorId, {
    last_gist_date: targetDay,
    last_run_at: deps.clock.now(),
  });

  return {
    ok: true,
    taskType: "bedtime",
    mode: usedMode,
    processedEvents: totalDrained,
    touchedMemoryPaths: Array.from(allTouched),
    committed: anyCommitted,
    summary: lastSummary,
    lastProcessedEventId: finalCursorId || null,
    ...(dailyReflectMeta ? { dailyReflect: dailyReflectMeta } : {}),
    ...(radarMeta ? { radar: radarMeta } : {}),
    ...(lastReview ? { review: lastReview } : {}),
  };
}
