import crypto from "node:crypto";
import type { Database } from "bun:sqlite";
import { localDateStartMs, localDay, type Clock } from "./clock.ts";
import { DEFAULT_TELEMETRY_MAX_ROWS } from "./db.ts";
import {
  noopLogger,
  sanitizeLogError,
  sanitizeLogMeta,
  sanitizeLogPath,
  type RuntimeLogger,
} from "./logger.ts";
import { redactSecrets } from "./redact.ts";

export { DEFAULT_TELEMETRY_MAX_ROWS };

export const TELEMETRY_PRUNE_CURSOR_KEY = "diagnostics_prune";
const MS_PER_DAY = 86_400_000;
const WRITE_ERROR_THROTTLE_MS = 60_000;
const MAX_SUMMARY_CHARS = 200;
const PRUNE_BATCH_SIZE = 5_000;
const SHORT_CACHE_GAP_MAX_SEC = 240;
const MIN_CACHE_EVAL_INPUT_TOKENS = 2_048;

export type LlmCallPurpose =
  | "chat"
  | "wake"
  | "solitude"
  | "tidy"
  | "review"
  | "revision"
  | "reflect"
  | "gist"
  | "digest"
  | "recall_decision"
  | "embedding"
  | "pulse_gate"
  | "cinema_relay"
  | "plot_synth"
  | "image_gen"
  | "replay_lite"
  | "probe";

export type PrefixResetReason =
  | "session_start"
  | "rollover"
  | "bedtime"
  | "config_change"
  | "mcp_return"
  | "model_switch"
  | "restart";

export interface ContextCharsBreakdown {
  system: number;
  continuity: number;
  history: number;
  runtime: number;
  recall: number;
}

export interface PrefixCacheTraceMeta {
  prefixHash?: string;
  prefixChanged?: boolean;
  resetReason?: PrefixResetReason | null;
  prevTurnGapSec?: number | null;
  providerSupportsCache?: boolean;
  /** 由上下文拼装器标记是否与上一轮同会话且同主模型 */
  sameSessionAndModel?: boolean;
  /** 构造该 meta 时预期的 provider:model，供动态路由核对实际落点是否发生切换 */
  targetModelKey?: string;
  contextChars?: ContextCharsBreakdown;
}

export interface LlmCallTrace {
  turnId?: string;
  sessionId?: string;
  jobId?: string;
  slot?: string;
  prefixMeta?: PrefixCacheTraceMeta;
  /** 内层封装跳过二次记账（如 DynamicChatModel 调 PiAiChatClient、DynamicDecisionClient 降级调 chatModel） */
  skipTelemetry?: boolean;
}

export type LlmCallStatus = "ok" | "error" | "timeout" | "aborted";

export interface LlmCallStatInput {
  purpose: LlmCallPurpose;
  turnId?: string | null;
  sessionId?: string | null;
  jobId?: string | null;
  provider: string;
  model: string;
  slot?: string | null;
  status: LlmCallStatus;
  stopReason?: string | null;
  errorCode?: string | null;
  isFallback?: boolean;
  fallbackFrom?: string | null;
  retryCount?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  estimatedCostUsd?: number;
  ttftMs?: number | null;
  durationMs: number;
  prefixHash?: string | null;
  prefixChanged?: boolean;
  prefixResetReason?: PrefixResetReason | null;
  unexpectedCacheMiss?: boolean;
  prevTurnGapSec?: number | null;
  contextChars?: ContextCharsBreakdown | null;
}

export type RuntimeEventCategory =
  | "job"
  | "turn_timing"
  | "tool"
  | "notification"
  | "upstream";

export type RuntimeEventStatus =
  | "ok"
  | "degraded"
  | "skipped"
  | "failed"
  | "blocked"
  | "suppressed"
  | "rate_limited";

export interface RuntimeEventStatInput {
  category: RuntimeEventCategory;
  name: string;
  status: RuntimeEventStatus;
  durationMs?: number;
  turnId?: string | null;
  sessionId?: string | null;
  code?: string | null;
  summary?: string | null;
  metrics?: Record<string, unknown> | null;
}

export interface TelemetryUsageBucket {
  /** 与现有 UsageBucket.fromJson 兼容：scope=all 下同 callCount */
  turnCount: number;
  callCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number;
  estimatedCostUsd: number;
}

export interface AllScopeUsageStats {
  scope: "all";
  unit: "calls";
  coverageSince: number | null;
  today: TelemetryUsageBucket;
  total: TelemetryUsageBucket;
  range: TelemetryUsageBucket;
  activeBucket: TelemetryUsageBucket;
  rangeDays: number | null;
  daily: Array<{ date: string } & TelemetryUsageBucket>;
  byModel: Array<{ model: string } & TelemetryUsageBucket>;
  byPurpose: Array<{ purpose: LlmCallPurpose; bucket: TelemetryUsageBucket }>;
}

export interface LlmSummary {
  totalCalls: number;
  errorCount: number;
  errorRate: number;
  fallbackCount: number;
  unexpectedCacheMisses: number;
  avgTtftMs: number | null;
  p95TtftMs: number | null;
  byPurpose: Array<{
    purpose: string;
    calls: number;
    errors: number;
    fallbacks: number;
    avgDurationMs: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    estimatedCostUsd: number;
  }>;
  bySlot: Array<{
    slot: string;
    calls: number;
    errors: number;
    fallbacks: number;
    avgDurationMs: number;
  }>;
  byProviderModel: Array<{
    provider: string;
    model: string;
    calls: number;
    errors: number;
    errorRate: number;
    avgDurationMs: number;
    avgTtftMs: number | null;
    estimatedCostUsd: number;
  }>;
}

export interface LatencyStat {
  avgMs: number | null;
  p95Ms: number | null;
}

export interface TurnLatencySummary {
  turnCount: number;
  silentCount: number;
  total: LatencyStat;
  lockWaitMs: LatencyStat;
  recallMs: LatencyStat;
  assembleMs: LatencyStat;
  mediaPrepMs: LatencyStat;
  ttftMs: LatencyStat;
  llmTotalMs: LatencyStat;
  toolsTotalMs: LatencyStat;
  persistMs: LatencyStat;
}

export interface JobSummaryItem {
  name: string;
  total: number;
  ok: number;
  failed: number;
  skipped: number;
  degraded: number;
  lastRunAt: number | null;
  lastStatus: string | null;
  lastDurationMs: number | null;
  consecutiveFailures: number;
}

export interface ToolSummaryItem {
  name: string;
  total: number;
  failed: number;
  blocked: number;
  avgDurationMs: number;
  p95DurationMs: number;
  failRate: number;
}

export interface NotificationSummary {
  total: number;
  sentCount: number;
  failedCount: number;
  suppressedCount: number;
  failedChannels: Array<{ channel: string; count: number }>;
  suppressedReasons: Array<{ reason: string; count: number }>;
}

export interface UpstreamSummaryItem {
  name: string;
  total: number;
  rateLimited: number;
  errors: number;
  recoveries: number;
  lastStatus: string | null;
  lastAt: number | null;
}

export interface RecentDowngradeCounts {
  embeddingDegraded: number;
  decisionErrors: number;
  unexpectedCacheMisses: number;
  backupFailures: number;
}

export interface TurnDiagnosticsResult {
  turnId: string;
  timing: {
    name: string;
    status: string;
    durationMs: number;
    createdAt: number;
    metrics: Record<string, unknown> | null;
  } | null;
  llmCalls: Array<{
    createdAt: number;
    purpose: string;
    provider: string;
    model: string;
    slot: string | null;
    status: string;
    stopReason: string | null;
    errorCode: string | null;
    isFallback: boolean;
    fallbackFrom: string | null;
    retryCount: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    estimatedCostUsd: number;
    ttftMs: number | null;
    durationMs: number;
    prefixHash: string | null;
    prefixChanged: boolean;
    prefixResetReason: string | null;
    unexpectedCacheMiss: boolean;
    prevTurnGapSec: number | null;
    contextChars: ContextCharsBreakdown | null;
  }>;
  tools: Array<{
    createdAt: number;
    name: string;
    status: string;
    durationMs: number;
    code: string | null;
    metrics: Record<string, unknown> | null;
  }>;
}

export interface TelemetryPruneResult {
  llmDeleted: number;
  eventsDeleted: number;
  llmCapped: number;
  eventsCapped: number;
}

export interface TelemetryStoreOptions {
  db: Database;
  clock: Clock;
  logger?: RuntimeLogger;
  dataDir?: string;
  isEnabled?: () => boolean;
  getRetentionDays?: () => number;
  /** 单表硬行数上限（默认 200_000） */
  maxRowsPerTable?: number;
}

const FORBIDDEN_METRIC_KEY_RE =
  /(?:^|[_-])(?:args|arguments|prompt|response|output|tool[_-]?output|content|summary|text|body|query|title|url|raw[_-]?body|payload|messages?|password|secret|api[_-]?key|authorization|cookie|bearer|access[_-]?token|refresh[_-]?token|auth[_-]?token|device[_-]?key)(?:$|[_-])/i;

const SAFE_SHORT_CODE_RE = /^[A-Za-z0-9_.:/-]{1,96}$/;

function truncateChars(input: string, maxChars: number): string {
  const chars = Array.from(input);
  if (chars.length <= maxChars) return input;
  if (maxChars <= 1) return chars.slice(0, maxChars).join("");
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function finiteNonNegInt(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  return Math.max(0, Math.round(raw));
}

function finiteNonNegFloat(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  return Math.max(0, raw);
}

/** 计算 Static Prefix 的前 12 位小写十六进制 SHA-256 指纹 */
export function computePrefixHash(staticPrefix: string): string {
  return crypto.createHash("sha256").update(staticPrefix, "utf8").digest("hex").slice(0, 12);
}

/**
 * 判断服务商与模型是否明确支持 Prompt Caching：
 * - 官方 Anthropic / OpenAI / Google / Google Vertex 支持；
 * - OpenRouter 仅在模型为 Claude / GPT / o1 / o3 / o4 / Gemini / DeepSeek 时判定支持；
 * - 通用 openai-compat 中转站默认返回 false，避免无缓存网关频繁误报意外破缓存。
 */
export function doesProviderSupportPromptCache(
  provider: string,
  model: string,
  kind?: string,
): boolean {
  const p = (kind ?? provider).trim().toLowerCase();
  const m = model.trim().toLowerCase();
  if (p === "anthropic" || p === "openai" || p === "google" || p === "google-vertex") {
    return true;
  }
  if (p === "openrouter") {
    return /(?:^|\/)(?:claude|gpt|o1|o3|o4|gemini|deepseek)(?:[-@.:/]|$)/i.test(m);
  }
  if (p === "deepseek") {
    return true;
  }
  return false;
}

/**
 * 严格按 Spec 15 §3.2 双条件判定是否属于「意外破缓存」：
 * 1. 同会话同模型下，`prefixChanged === true` 且 `resetReason === null`；
 * 2. 同会话同模型下，`prefixChanged === false`、`providerSupportsCache === true`、
 *    `prevTurnGapSec <= 240`、`inputTokens >= 2048` 且 `cacheReadTokens === 0`。
 */
export function evaluateUnexpectedCacheMiss(params: {
  sameSessionAndModel: boolean;
  prefixChanged: boolean;
  resetReason: PrefixResetReason | null;
  providerSupportsCache: boolean;
  prevTurnGapSec: number | null;
  inputTokens: number;
  cacheReadTokens: number;
}): {
  unexpected: boolean;
  reason: "unreasoned_prefix_change" | "short_gap_zero_cache_read" | null;
} {
  if (!params.sameSessionAndModel) {
    return { unexpected: false, reason: null };
  }
  if (params.prefixChanged && params.resetReason === null) {
    return { unexpected: true, reason: "unreasoned_prefix_change" };
  }
  if (
    !params.prefixChanged &&
    params.providerSupportsCache &&
    params.prevTurnGapSec !== null &&
    Number.isFinite(params.prevTurnGapSec) &&
    params.prevTurnGapSec >= 0 &&
    params.prevTurnGapSec <= SHORT_CACHE_GAP_MAX_SEC &&
    params.inputTokens >= MIN_CACHE_EVAL_INPUT_TOKENS &&
    params.cacheReadTokens === 0
  ) {
    return { unexpected: true, reason: "short_gap_zero_cache_read" };
  }
  return { unexpected: false, reason: null };
}

/** 按当时价格快照计算单次调用预估费用（USD，单价单位：$/1M tokens） */
export function estimateTokenCostUsd(
  cost:
    | { input: number; output: number; cacheRead?: number; cacheWrite?: number }
    | undefined,
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  },
): number {
  if (!cost) return 0;
  const total =
    (finiteNonNegInt(usage.inputTokens) * finiteNonNegFloat(cost.input) +
      finiteNonNegInt(usage.outputTokens) * finiteNonNegFloat(cost.output) +
      finiteNonNegInt(usage.cacheReadTokens) * finiteNonNegFloat(cost.cacheRead) +
      finiteNonNegInt(usage.cacheWriteTokens) * finiteNonNegFloat(cost.cacheWrite)) /
    1_000_000;
  return Number.isFinite(total) ? Number(total.toFixed(8)) : 0;
}

function sanitizeTelemetrySummary(raw: string | null | undefined, dataDir?: string): string | null {
  if (!raw) return null;
  if (!raw.trim()) return null;
  // 统一走 sanitizeLogError：剥离引文、JSON/HTML 响应体、URL query、密钥及受保护目录文件名
  let cleaned = sanitizeLogError(raw, dataDir).summary;
  cleaned = cleaned
    .replace(/(?:~|\.\.)[\\/][^\s"'<>）)】、，。；:]+/g, (match) =>
      /(?:private|user_drawer|desk|library)/i.test(match)
        ? sanitizeLogPath(match, dataDir)
        : "[path]",
    )
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? truncateChars(cleaned, MAX_SUMMARY_CHARS) : null;
}

function sanitizeTelemetryId(raw: string | null | undefined, maxChars = 96): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return truncateChars(redactSecrets(trimmed).text, maxChars);
}

function sanitizeTelemetryMetrics(
  metrics: Record<string, unknown> | null | undefined,
  dataDir?: string,
): string | null {
  if (!metrics || typeof metrics !== "object" || Array.isArray(metrics)) return null;
  const filtered: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(metrics)) {
    if (v === undefined || FORBIDDEN_METRIC_KEY_RE.test(k)) continue;
    if (v === null || typeof v === "boolean") {
      filtered[k] = v;
    } else if (typeof v === "number") {
      if (Number.isFinite(v)) filtered[k] = v;
    } else if (typeof v === "string") {
      const t = v.trim();
      if (SAFE_SHORT_CODE_RE.test(t)) {
        filtered[k] = redactSecrets(t).text;
      }
    } else if (Array.isArray(v)) {
      const safeArr = v
        .slice(0, 16)
        .filter((item): item is string | number | boolean => {
          if (typeof item === "number") return Number.isFinite(item);
          if (typeof item === "boolean") return true;
          return typeof item === "string" && SAFE_SHORT_CODE_RE.test(item.trim());
        })
        .map((item) => (typeof item === "string" ? redactSecrets(item.trim()).text : item));
      if (safeArr.length > 0) filtered[k] = safeArr;
    }
  }
  const sanitized = sanitizeLogMeta(filtered, dataDir);
  if (!sanitized || Object.keys(sanitized).length === 0) return null;
  try {
    return JSON.stringify(sanitized);
  } catch {
    return null;
  }
}

function makeUsageAcc() {
  return {
    callCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    estimatedCostUsd: 0,
  };
}

function finalizeUsageBucket(acc: ReturnType<typeof makeUsageAcc>): TelemetryUsageBucket {
  const denom = acc.inputTokens + acc.cacheReadTokens;
  const cacheHitRate = denom > 0 ? Number((acc.cacheReadTokens / denom).toFixed(4)) : 0;
  return {
    turnCount: acc.callCount,
    callCount: acc.callCount,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    cacheHitRate,
    estimatedCostUsd: Number(acc.estimatedCostUsd.toFixed(6)),
  };
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * 派生观测统计存储（llm_call_stats / runtime_events_stats）：
 * - 每条写入均走独立短 SQLite 语句，绝不并入 events 主事务或 MemoryTx；
 * - 写入失败仅递增 writeErrors 并按 60s 节流向 stderr 告警，绝不抛错打断主业务；
 * - 全模块统一使用注入的 Clock.now()，绝不裸调 Date.now()。
 */
export class TelemetryStore {
  private readonly db: Database;
  private readonly clock: Clock;
  private readonly logger: RuntimeLogger;
  private readonly dataDir?: string;
  private readonly isEnabled: () => boolean;
  private readonly getRetentionDays: () => number;
  private readonly maxRowsPerTable: number;
  private writeErrors = 0;
  private lastWriteErrStderrMs = -Infinity;

  constructor(opts: TelemetryStoreOptions) {
    this.db = opts.db;
    this.clock = opts.clock;
    this.logger = opts.logger ?? noopLogger;
    this.dataDir = opts.dataDir;
    this.isEnabled = opts.isEnabled ?? (() => true);
    this.getRetentionDays = opts.getRetentionDays ?? (() => 30);
    this.maxRowsPerTable =
      typeof opts.maxRowsPerTable === "number" &&
      Number.isFinite(opts.maxRowsPerTable) &&
      opts.maxRowsPerTable >= 1
        ? Math.floor(opts.maxRowsPerTable)
        : DEFAULT_TELEMETRY_MAX_ROWS;
  }

  getStats(): { writeErrors: number } {
    return { writeErrors: this.writeErrors };
  }

  recordLlmCall(input: LlmCallStatInput): void {
    if (!this.isEnabled()) return;
    try {
      const nowMs = this.clock.now();
      const ctxJson = input.contextChars
        ? JSON.stringify({
            system: finiteNonNegInt(input.contextChars.system),
            continuity: finiteNonNegInt(input.contextChars.continuity),
            history: finiteNonNegInt(input.contextChars.history),
            runtime: finiteNonNegInt(input.contextChars.runtime),
            recall: finiteNonNegInt(input.contextChars.recall),
          })
        : null;
      this.db
        .query(
          `INSERT INTO llm_call_stats (
            created_at, purpose, turn_id, session_id, job_id,
            provider, model, slot, status, stop_reason, error_code,
            is_fallback, fallback_from, retry_count,
            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
            estimated_cost_usd, ttft_ms, duration_ms,
            prefix_hash, prefix_changed, prefix_reset_reason,
            unexpected_cache_miss, prev_turn_gap_sec, context_chars_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          nowMs,
          input.purpose,
          sanitizeTelemetryId(input.turnId),
          sanitizeTelemetryId(input.sessionId),
          sanitizeTelemetryId(input.jobId),
          sanitizeTelemetryId(input.provider, 64) ?? "unknown",
          sanitizeTelemetryId(input.model, 128) ?? "unknown",
          sanitizeTelemetryId(input.slot, 48),
          input.status,
          sanitizeTelemetryId(input.stopReason, 48),
          sanitizeTelemetryId(input.errorCode, 64),
          input.isFallback ? 1 : 0,
          sanitizeTelemetryId(input.fallbackFrom, 160),
          finiteNonNegInt(input.retryCount),
          finiteNonNegInt(input.inputTokens),
          finiteNonNegInt(input.outputTokens),
          finiteNonNegInt(input.cacheReadTokens),
          finiteNonNegInt(input.cacheWriteTokens),
          Number(finiteNonNegFloat(input.estimatedCostUsd).toFixed(8)),
          typeof input.ttftMs === "number" && Number.isFinite(input.ttftMs)
            ? Math.max(0, Math.round(input.ttftMs))
            : null,
          finiteNonNegInt(input.durationMs),
          sanitizeTelemetryId(input.prefixHash, 32),
          input.prefixChanged ? 1 : 0,
          input.prefixResetReason ?? null,
          input.unexpectedCacheMiss ? 1 : 0,
          typeof input.prevTurnGapSec === "number" && Number.isFinite(input.prevTurnGapSec)
            ? Math.max(0, Math.round(input.prevTurnGapSec))
            : null,
          ctxJson,
        );
    } catch (err) {
      this.handleWriteError("llm_call_stats", err);
    }
  }

  recordRuntimeEvent(input: RuntimeEventStatInput): void {
    if (!this.isEnabled()) return;
    try {
      const nowMs = this.clock.now();
      this.db
        .query(
          `INSERT INTO runtime_events_stats (
            created_at, category, name, status, duration_ms,
            turn_id, session_id, code, summary, metrics_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          nowMs,
          input.category,
          sanitizeTelemetryId(input.name, 96) ?? "unknown",
          input.status,
          finiteNonNegInt(input.durationMs),
          sanitizeTelemetryId(input.turnId),
          sanitizeTelemetryId(input.sessionId),
          sanitizeTelemetryId(input.code, 64),
          sanitizeTelemetrySummary(input.summary, this.dataDir),
          sanitizeTelemetryMetrics(input.metrics, this.dataDir),
        );
    } catch (err) {
      this.handleWriteError("runtime_events_stats", err);
    }
  }

  getAllScopeUsageStats(timeZone: string, opts?: { days?: number }): AllScopeUsageStats {
    const nowMs = this.clock.now();
    const todayKey = localDay(nowMs, timeZone);
    const todayStartMs = localDateStartMs(todayKey, timeZone);
    const rangeDays =
      opts?.days !== undefined && Number.isFinite(opts.days) && opts.days >= 1
        ? Math.min(365, Math.floor(opts.days))
        : null;
    const cutoffDayKey =
      rangeDays === null
        ? null
        : rangeDays === 1
          ? todayKey
          : localDay(nowMs - (rangeDays - 1) * MS_PER_DAY, timeZone);
    const cutoffStartMs =
      cutoffDayKey !== null ? localDateStartMs(cutoffDayKey, timeZone) : null;

    type AggRow = {
      call_count: number;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
      estimated_cost_usd: number;
    };
    const toBucket = (r: AggRow | null | undefined): TelemetryUsageBucket =>
      finalizeUsageBucket({
        callCount: finiteNonNegInt(r?.call_count),
        inputTokens: finiteNonNegInt(r?.input_tokens),
        outputTokens: finiteNonNegInt(r?.output_tokens),
        cacheReadTokens: finiteNonNegInt(r?.cache_read_tokens),
        cacheWriteTokens: finiteNonNegInt(r?.cache_write_tokens),
        estimatedCostUsd: finiteNonNegFloat(r?.estimated_cost_usd),
      });

    const minRow = this.db
      .query("SELECT MIN(created_at) AS min_ts FROM llm_call_stats")
      .get() as { min_ts: number | null } | null;
    const coverageSince = typeof minRow?.min_ts === "number" ? minRow.min_ts : null;

    const sumCols = `COUNT(*) AS call_count,
      COALESCE(SUM(input_tokens), 0) AS input_tokens,
      COALESCE(SUM(output_tokens), 0) AS output_tokens,
      COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
      COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
      COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd`;

    const total = toBucket(
      this.db.query(`SELECT ${sumCols} FROM llm_call_stats`).get() as AggRow | null,
    );
    const today = toBucket(
      this.db
        .query(`SELECT ${sumCols} FROM llm_call_stats WHERE created_at >= ?`)
        .get(todayStartMs) as AggRow | null,
    );
    const rangeWhere = cutoffStartMs !== null ? "WHERE created_at >= ?" : "";
    const rangeArgs = cutoffStartMs !== null ? [cutoffStartMs] : [];
    const range =
      cutoffStartMs === null
        ? total
        : toBucket(
            this.db
              .query(`SELECT ${sumCols} FROM llm_call_stats ${rangeWhere}`)
              .get(...rangeArgs) as AggRow | null,
          );

    const modelRows = this.db
      .query(`SELECT model, ${sumCols} FROM llm_call_stats ${rangeWhere} GROUP BY model`)
      .all(...rangeArgs) as Array<{ model: string } & AggRow>;
    const byModel = modelRows
      .map((r) => ({ model: r.model, ...toBucket(r) }))
      .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.inputTokens - a.inputTokens);

    const purposeRows = this.db
      .query(`SELECT purpose, ${sumCols} FROM llm_call_stats ${rangeWhere} GROUP BY purpose`)
      .all(...rangeArgs) as Array<{ purpose: LlmCallPurpose } & AggRow>;
    const byPurpose = purposeRows
      .map((r) => ({ purpose: r.purpose, bucket: toBucket(r) }))
      .sort(
        (a, b) =>
          b.bucket.estimatedCostUsd - a.bucket.estimatedCostUsd ||
          b.bucket.callCount - a.bucket.callCount,
      );

    // 按小时分桶 SQL 聚合后再按目标时区折叠为日，兼顾夏令时精度与低内存（90 天 ≤ 2160 桶）
    const hourRows = this.db
      .query(
        `SELECT CAST(created_at / 3600000 AS INTEGER) AS hour_bucket, ${sumCols}
         FROM llm_call_stats ${rangeWhere}
         GROUP BY hour_bucket`,
      )
      .all(...rangeArgs) as Array<{ hour_bucket: number } & AggRow>;
    const dailyMap = new Map<string, ReturnType<typeof makeUsageAcc>>();
    for (const r of hourRows) {
      const dayKey = localDay(r.hour_bucket * 3_600_000, timeZone);
      let dAcc = dailyMap.get(dayKey);
      if (!dAcc) {
        dAcc = makeUsageAcc();
        dailyMap.set(dayKey, dAcc);
      }
      dAcc.callCount += finiteNonNegInt(r.call_count);
      dAcc.inputTokens += finiteNonNegInt(r.input_tokens);
      dAcc.outputTokens += finiteNonNegInt(r.output_tokens);
      dAcc.cacheReadTokens += finiteNonNegInt(r.cache_read_tokens);
      dAcc.cacheWriteTokens += finiteNonNegInt(r.cache_write_tokens);
      dAcc.estimatedCostUsd += finiteNonNegFloat(r.estimated_cost_usd);
    }

    const dailyLimit = rangeDays !== null ? Math.min(90, rangeDays) : 30;
    const daily = Array.from(dailyMap.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .slice(0, dailyLimit)
      .map(([date, acc]) => ({ date, ...finalizeUsageBucket(acc) }));

    return {
      scope: "all",
      unit: "calls",
      coverageSince,
      today,
      total,
      range,
      activeBucket: range,
      rangeDays,
      daily,
      byModel,
      byPurpose,
    };
  }

  getLlmSummary(sinceMs: number): LlmSummary {
    const groupedRows = this.db
      .query(
        `SELECT purpose, provider, model, COALESCE(NULLIF(slot, ''), 'unknown') AS slot,
                COUNT(*) AS calls,
                SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS errors,
                SUM(is_fallback) AS fallbacks,
                SUM(unexpected_cache_miss) AS unexpected_misses,
                SUM(duration_ms) AS duration_sum,
                SUM(input_tokens) AS input_tokens,
                SUM(output_tokens) AS output_tokens,
                SUM(cache_read_tokens) AS cache_read_tokens,
                SUM(estimated_cost_usd) AS estimated_cost_usd,
                SUM(CASE WHEN ttft_ms IS NOT NULL AND ttft_ms >= 0 THEN ttft_ms ELSE 0 END) AS ttft_sum,
                SUM(CASE WHEN ttft_ms IS NOT NULL AND ttft_ms >= 0 THEN 1 ELSE 0 END) AS ttft_cnt
         FROM llm_call_stats
         WHERE created_at >= ?
         GROUP BY purpose, provider, model, COALESCE(NULLIF(slot, ''), 'unknown')`,
      )
      .all(sinceMs) as Array<{
      purpose: string;
      provider: string;
      model: string;
      slot: string;
      calls: number;
      errors: number;
      fallbacks: number;
      unexpected_misses: number;
      duration_sum: number;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      estimated_cost_usd: number;
      ttft_sum: number;
      ttft_cnt: number;
    }>;

    let totalCalls = 0;
    let errorCount = 0;
    let fallbackCount = 0;
    let unexpectedCacheMisses = 0;

    const byPurposeMap = new Map<
      string,
      {
        calls: number;
        errors: number;
        fallbacks: number;
        durationSum: number;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        estimatedCostUsd: number;
      }
    >();
    const bySlotMap = new Map<
      string,
      { calls: number; errors: number; fallbacks: number; durationSum: number }
    >();
    const byModelMap = new Map<
      string,
      {
        provider: string;
        model: string;
        calls: number;
        errors: number;
        durationSum: number;
        ttftSum: number;
        ttftCnt: number;
        estimatedCostUsd: number;
      }
    >();

    for (const r of groupedRows) {
      const calls = finiteNonNegInt(r.calls);
      const errors = finiteNonNegInt(r.errors);
      const fallbacks = finiteNonNegInt(r.fallbacks);
      const durationSum = finiteNonNegInt(r.duration_sum);
      const inputTokens = finiteNonNegInt(r.input_tokens);
      const outputTokens = finiteNonNegInt(r.output_tokens);
      const cacheReadTokens = finiteNonNegInt(r.cache_read_tokens);
      const estimatedCostUsd = finiteNonNegFloat(r.estimated_cost_usd);
      const ttftSum = finiteNonNegInt(r.ttft_sum);
      const ttftCnt = finiteNonNegInt(r.ttft_cnt);

      totalCalls += calls;
      errorCount += errors;
      fallbackCount += fallbacks;
      unexpectedCacheMisses += finiteNonNegInt(r.unexpected_misses);

      let p = byPurposeMap.get(r.purpose);
      if (!p) {
        p = {
          calls: 0,
          errors: 0,
          fallbacks: 0,
          durationSum: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          estimatedCostUsd: 0,
        };
        byPurposeMap.set(r.purpose, p);
      }
      p.calls += calls;
      p.errors += errors;
      p.fallbacks += fallbacks;
      p.durationSum += durationSum;
      p.inputTokens += inputTokens;
      p.outputTokens += outputTokens;
      p.cacheReadTokens += cacheReadTokens;
      p.estimatedCostUsd += estimatedCostUsd;

      let s = bySlotMap.get(r.slot);
      if (!s) {
        s = { calls: 0, errors: 0, fallbacks: 0, durationSum: 0 };
        bySlotMap.set(r.slot, s);
      }
      s.calls += calls;
      s.errors += errors;
      s.fallbacks += fallbacks;
      s.durationSum += durationSum;

      const pmKey = `${r.provider}/${r.model}`;
      let pm = byModelMap.get(pmKey);
      if (!pm) {
        pm = {
          provider: r.provider,
          model: r.model,
          calls: 0,
          errors: 0,
          durationSum: 0,
          ttftSum: 0,
          ttftCnt: 0,
          estimatedCostUsd: 0,
        };
        byModelMap.set(pmKey, pm);
      }
      pm.calls += calls;
      pm.errors += errors;
      pm.durationSum += durationSum;
      pm.ttftSum += ttftSum;
      pm.ttftCnt += ttftCnt;
      pm.estimatedCostUsd += estimatedCostUsd;
    }

    const ttftStats = this.querySqlLatencyStat(
      "llm_call_stats",
      "ttft_ms",
      "created_at >= ? AND ttft_ms IS NOT NULL AND ttft_ms >= 0",
      [sinceMs],
    );

    return {
      totalCalls,
      errorCount,
      errorRate: totalCalls > 0 ? Number((errorCount / totalCalls).toFixed(4)) : 0,
      fallbackCount,
      unexpectedCacheMisses,
      avgTtftMs: ttftStats.avgMs,
      p95TtftMs: ttftStats.p95Ms,
      byPurpose: Array.from(byPurposeMap.entries())
        .map(([purpose, v]) => ({
          purpose,
          calls: v.calls,
          errors: v.errors,
          fallbacks: v.fallbacks,
          avgDurationMs: Math.round(v.durationSum / v.calls),
          inputTokens: v.inputTokens,
          outputTokens: v.outputTokens,
          cacheReadTokens: v.cacheReadTokens,
          estimatedCostUsd: Number(v.estimatedCostUsd.toFixed(6)),
        }))
        .sort((a, b) => b.calls - a.calls),
      bySlot: Array.from(bySlotMap.entries())
        .map(([slot, v]) => ({
          slot,
          calls: v.calls,
          errors: v.errors,
          fallbacks: v.fallbacks,
          avgDurationMs: Math.round(v.durationSum / v.calls),
        }))
        .sort((a, b) => b.calls - a.calls),
      byProviderModel: Array.from(byModelMap.values())
        .map((v) => ({
          provider: v.provider,
          model: v.model,
          calls: v.calls,
          errors: v.errors,
          errorRate: Number((v.errors / v.calls).toFixed(4)),
          avgDurationMs: Math.round(v.durationSum / v.calls),
          avgTtftMs: v.ttftCnt > 0 ? Math.round(v.ttftSum / v.ttftCnt) : null,
          estimatedCostUsd: Number(v.estimatedCostUsd.toFixed(6)),
        }))
        .sort((a, b) => b.calls - a.calls),
    };
  }

  private querySqlLatencyStat(
    table: "llm_call_stats" | "runtime_events_stats",
    valueExpr: string,
    whereClause: string,
    args: Array<string | number>,
  ): LatencyStat {
    const agg = this.db
      .query(
        `SELECT COUNT(*) AS cnt, AVG(${valueExpr}) AS avg_ms
         FROM ${table}
         WHERE ${whereClause}`,
      )
      .get(...args) as { cnt: number; avg_ms: number | null } | null;
    const cnt = agg?.cnt ?? 0;
    if (cnt === 0 || agg?.avg_ms === null || agg?.avg_ms === undefined) {
      return { avgMs: null, p95Ms: null };
    }
    const p95Offset = Math.min(cnt - 1, Math.max(0, Math.ceil(cnt * 0.95) - 1));
    const p95Row = this.db
      .query(
        `SELECT ${valueExpr} AS v
         FROM ${table}
         WHERE ${whereClause}
         ORDER BY ${valueExpr} ASC
         LIMIT 1 OFFSET ?`,
      )
      .get(...args, p95Offset) as { v: number | null } | null;
    return {
      avgMs: Math.round(agg.avg_ms),
      p95Ms: typeof p95Row?.v === "number" && Number.isFinite(p95Row.v) ? Math.round(p95Row.v) : null,
    };
  }

  getTurnLatencySummary(sinceMs: number): TurnLatencySummary {
    const counts = this.db
      .query(
        `SELECT COUNT(*) AS turn_count,
                COALESCE(SUM(CASE WHEN json_valid(metrics_json) AND json_extract(metrics_json, '$.silent') = 1 THEN 1 ELSE 0 END), 0) AS silent_count
         FROM runtime_events_stats
         WHERE category = 'turn_timing' AND created_at >= ?`,
      )
      .get(sinceMs) as { turn_count: number; silent_count: number } | null;
    const metricStat = (key: string): LatencyStat => {
      const expr = `json_extract(metrics_json, '$.${key}')`;
      return this.querySqlLatencyStat(
        "runtime_events_stats",
        `CAST(${expr} AS REAL)`,
        `category = 'turn_timing' AND created_at >= ? AND json_valid(metrics_json) AND json_type(metrics_json, '$.${key}') IN ('integer', 'real') AND CAST(${expr} AS REAL) >= 0`,
        [sinceMs],
      );
    };

    return {
      turnCount: counts?.turn_count ?? 0,
      silentCount: counts?.silent_count ?? 0,
      total: this.querySqlLatencyStat(
        "runtime_events_stats",
        "duration_ms",
        "category = 'turn_timing' AND created_at >= ?",
        [sinceMs],
      ),
      lockWaitMs: metricStat("lockWaitMs"),
      recallMs: metricStat("recallMs"),
      assembleMs: metricStat("assembleMs"),
      mediaPrepMs: metricStat("mediaPrepMs"),
      ttftMs: metricStat("ttftMs"),
      llmTotalMs: metricStat("llmTotalMs"),
      toolsTotalMs: metricStat("toolsTotalMs"),
      persistMs: metricStat("persistMs"),
    };
  }

  getJobSummary(sinceMs: number): JobSummaryItem[] {
    const statusRows = this.db
      .query(
        `SELECT name,
                COUNT(*) AS total,
                SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok_cnt,
                SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_cnt,
                SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped_cnt,
                SUM(CASE WHEN status = 'degraded' THEN 1 ELSE 0 END) AS degraded_cnt
         FROM runtime_events_stats
         WHERE category = 'job' AND created_at >= ?
         GROUP BY name`,
      )
      .all(sinceMs) as Array<{
      name: string;
      total: number;
      ok_cnt: number;
      failed_cnt: number;
      skipped_cnt: number;
      degraded_cnt: number;
    }>;
    if (statusRows.length === 0) return [];

    const latestRows = this.db
      .query(
        `WITH ranked AS (
           SELECT name, status, duration_ms, created_at,
                  ROW_NUMBER() OVER (PARTITION BY name ORDER BY created_at DESC, id DESC) AS rn
           FROM runtime_events_stats
           WHERE category = 'job' AND created_at >= ?
         )
         SELECT name, status, duration_ms, created_at
         FROM ranked
         WHERE rn = 1`,
      )
      .all(sinceMs) as Array<{
      name: string;
      status: string;
      duration_ms: number;
      created_at: number;
    }>;
    const latestByName = new Map(latestRows.map((r) => [r.name, r]));

    const failStreakRows = this.db
      .query(
        `WITH ranked AS (
           SELECT name, status,
                  ROW_NUMBER() OVER (PARTITION BY name ORDER BY created_at DESC, id DESC) AS rn
           FROM runtime_events_stats
           WHERE category = 'job' AND created_at >= ? AND status != 'skipped'
         ),
         first_non_fail AS (
           SELECT name, MIN(rn) AS stop_rn
           FROM ranked
           WHERE status != 'failed'
           GROUP BY name
         )
         SELECT r.name, COUNT(*) AS streak
         FROM ranked r
         LEFT JOIN first_non_fail f ON f.name = r.name
         WHERE r.status = 'failed' AND (f.stop_rn IS NULL OR r.rn < f.stop_rn)
         GROUP BY r.name`,
      )
      .all(sinceMs) as Array<{ name: string; streak: number }>;
    const streakByName = new Map(failStreakRows.map((r) => [r.name, finiteNonNegInt(r.streak)]));

    return statusRows
      .map((r) => {
        const latest = latestByName.get(r.name);
        return {
          name: r.name,
          total: finiteNonNegInt(r.total),
          ok: finiteNonNegInt(r.ok_cnt),
          failed: finiteNonNegInt(r.failed_cnt),
          skipped: finiteNonNegInt(r.skipped_cnt),
          degraded: finiteNonNegInt(r.degraded_cnt),
          lastRunAt: latest?.created_at ?? null,
          lastStatus: latest?.status ?? null,
          lastDurationMs: latest?.duration_ms ?? null,
          consecutiveFailures: streakByName.get(r.name) ?? 0,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getToolSummary(sinceMs: number): ToolSummaryItem[] {
    const aggRows = this.db
      .query(
        `SELECT name,
                COUNT(*) AS total,
                SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_cnt,
                SUM(CASE WHEN status = 'blocked' THEN 1 ELSE 0 END) AS blocked_cnt,
                AVG(duration_ms) AS avg_ms
         FROM runtime_events_stats
         WHERE category = 'tool' AND created_at >= ?
         GROUP BY name`,
      )
      .all(sinceMs) as Array<{
      name: string;
      total: number;
      failed_cnt: number;
      blocked_cnt: number;
      avg_ms: number;
    }>;
    if (aggRows.length === 0) return [];

    const p95Rows = this.db
      .query(
        `WITH ordered AS (
           SELECT name, duration_ms,
                  ROW_NUMBER() OVER (PARTITION BY name ORDER BY duration_ms ASC) AS rn,
                  COUNT(*) OVER (PARTITION BY name) AS cnt
           FROM runtime_events_stats
           WHERE category = 'tool' AND created_at >= ?
         )
         SELECT name, duration_ms AS p95_ms
         FROM ordered
         WHERE rn = CAST(((cnt * 95 + 99) / 100) AS INTEGER)`,
      )
      .all(sinceMs) as Array<{ name: string; p95_ms: number }>;
    const p95ByName = new Map(p95Rows.map((r) => [r.name, Math.round(finiteNonNegFloat(r.p95_ms))]));

    return aggRows
      .map((r) => {
        const total = finiteNonNegInt(r.total);
        const failed = finiteNonNegInt(r.failed_cnt);
        return {
          name: r.name,
          total,
          failed,
          blocked: finiteNonNegInt(r.blocked_cnt),
          avgDurationMs: Math.round(finiteNonNegFloat(r.avg_ms)),
          p95DurationMs: p95ByName.get(r.name) ?? 0,
          failRate: total > 0 ? Number((failed / total).toFixed(4)) : 0,
        };
      })
      .sort((a, b) => b.failed - a.failed || b.total - a.total);
  }

  getNotificationSummary(sinceMs: number): NotificationSummary {
    const agg = this.db
      .query(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE
                  WHEN status = 'ok' OR (json_valid(metrics_json) AND json_type(metrics_json, '$.sentChannels') = 'array' AND json_array_length(metrics_json, '$.sentChannels') > 0)
                  THEN 1 ELSE 0 END), 0) AS sent_cnt,
                COALESCE(SUM(CASE
                  WHEN status = 'failed' OR (json_valid(metrics_json) AND json_type(metrics_json, '$.failedChannels') = 'array' AND json_array_length(metrics_json, '$.failedChannels') > 0)
                  THEN 1 ELSE 0 END), 0) AS failed_cnt,
                COALESCE(SUM(CASE WHEN status = 'suppressed' THEN 1 ELSE 0 END), 0) AS suppressed_cnt
         FROM runtime_events_stats
         WHERE category = 'notification' AND created_at >= ?`,
      )
      .get(sinceMs) as {
      total: number;
      sent_cnt: number;
      failed_cnt: number;
      suppressed_cnt: number;
    } | null;

    const failedChannelRows = this.db
      .query(
        `SELECT j.value AS channel, COUNT(*) AS cnt
         FROM runtime_events_stats r,
              json_each(r.metrics_json, '$.failedChannels') j
         WHERE r.category = 'notification'
           AND r.created_at >= ?
           AND json_valid(r.metrics_json)
           AND json_type(r.metrics_json, '$.failedChannels') = 'array'
           AND typeof(j.value) = 'text'
           AND j.value != ''
         GROUP BY j.value
         ORDER BY cnt DESC`,
      )
      .all(sinceMs) as Array<{ channel: string; cnt: number }>;

    const suppressedReasonRows = this.db
      .query(
        `SELECT COALESCE(
                  NULLIF(CASE WHEN json_valid(metrics_json) AND json_type(metrics_json, '$.suppressedReason') = 'text' THEN json_extract(metrics_json, '$.suppressedReason') ELSE NULL END, ''),
                  NULLIF(code, ''),
                  'unknown'
                ) AS reason,
                COUNT(*) AS cnt
         FROM runtime_events_stats
         WHERE category = 'notification' AND created_at >= ? AND status = 'suppressed'
         GROUP BY reason
         ORDER BY cnt DESC`,
      )
      .all(sinceMs) as Array<{ reason: string; cnt: number }>;

    return {
      total: agg?.total ?? 0,
      sentCount: agg?.sent_cnt ?? 0,
      failedCount: agg?.failed_cnt ?? 0,
      suppressedCount: agg?.suppressed_cnt ?? 0,
      failedChannels: failedChannelRows.map((r) => ({ channel: r.channel, count: r.cnt })),
      suppressedReasons: suppressedReasonRows.map((r) => ({ reason: r.reason, count: r.cnt })),
    };
  }

  getUpstreamSummary(sinceMs: number): UpstreamSummaryItem[] {
    const aggRows = this.db
      .query(
        `SELECT name,
                COUNT(*) AS total,
                SUM(CASE WHEN status = 'rate_limited' THEN 1 ELSE 0 END) AS rate_limited_cnt,
                SUM(CASE WHEN status IN ('failed', 'degraded') THEN 1 ELSE 0 END) AS errors_cnt,
                SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS recoveries_cnt
         FROM runtime_events_stats
         WHERE category = 'upstream' AND created_at >= ?
         GROUP BY name`,
      )
      .all(sinceMs) as Array<{
      name: string;
      total: number;
      rate_limited_cnt: number;
      errors_cnt: number;
      recoveries_cnt: number;
    }>;
    if (aggRows.length === 0) return [];

    const latestRows = this.db
      .query(
        `WITH ranked AS (
           SELECT name, status, created_at,
                  ROW_NUMBER() OVER (PARTITION BY name ORDER BY created_at DESC, id DESC) AS rn
           FROM runtime_events_stats
           WHERE category = 'upstream' AND created_at >= ?
         )
         SELECT name, status, created_at
         FROM ranked
         WHERE rn = 1`,
      )
      .all(sinceMs) as Array<{ name: string; status: string; created_at: number }>;
    const latestByName = new Map(latestRows.map((r) => [r.name, r]));

    return aggRows
      .map((r) => {
        const latest = latestByName.get(r.name);
        return {
          name: r.name,
          total: finiteNonNegInt(r.total),
          rateLimited: finiteNonNegInt(r.rate_limited_cnt),
          errors: finiteNonNegInt(r.errors_cnt),
          recoveries: finiteNonNegInt(r.recoveries_cnt),
          lastStatus: latest?.status ?? null,
          lastAt: latest?.created_at ?? null,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getRecentDowngradeCounts(sinceMs: number): RecentDowngradeCounts {
    const embRow = this.db
      .query(
        `SELECT COUNT(*) AS cnt FROM llm_call_stats
         WHERE purpose = 'embedding' AND status != 'ok' AND created_at >= ?`,
      )
      .get(sinceMs) as { cnt: number } | null;
    const decRow = this.db
      .query(
        `SELECT COUNT(*) AS cnt FROM llm_call_stats
         WHERE purpose IN ('recall_decision', 'pulse_gate') AND status != 'ok' AND created_at >= ?`,
      )
      .get(sinceMs) as { cnt: number } | null;
    const missRow = this.db
      .query(
        `SELECT COUNT(*) AS cnt FROM llm_call_stats
         WHERE unexpected_cache_miss = 1 AND created_at >= ?`,
      )
      .get(sinceMs) as { cnt: number } | null;
    const backupRow = this.db
      .query(
        `SELECT COUNT(*) AS cnt FROM runtime_events_stats
         WHERE category = 'job' AND name IN ('backup_local', 'backup_cloud')
           AND status = 'failed' AND created_at >= ?`,
      )
      .get(sinceMs) as { cnt: number } | null;
    return {
      embeddingDegraded: embRow?.cnt ?? 0,
      decisionErrors: decRow?.cnt ?? 0,
      unexpectedCacheMisses: missRow?.cnt ?? 0,
      backupFailures: backupRow?.cnt ?? 0,
    };
  }

  getTurnDiagnostics(turnId: string): TurnDiagnosticsResult {
    const timingRow = this.db
      .query(
        `SELECT name, status, duration_ms, created_at, metrics_json
         FROM runtime_events_stats
         WHERE category = 'turn_timing' AND turn_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
      )
      .get(turnId) as {
      name: string;
      status: string;
      duration_ms: number;
      created_at: number;
      metrics_json: string | null;
    } | null;

    const llmRows = this.db
      .query(
        `SELECT created_at, purpose, provider, model, slot, status, stop_reason, error_code,
                is_fallback, fallback_from, retry_count,
                input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                estimated_cost_usd, ttft_ms, duration_ms,
                prefix_hash, prefix_changed, prefix_reset_reason,
                unexpected_cache_miss, prev_turn_gap_sec, context_chars_json
         FROM llm_call_stats
         WHERE turn_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(turnId) as Array<{
      created_at: number;
      purpose: string;
      provider: string;
      model: string;
      slot: string | null;
      status: string;
      stop_reason: string | null;
      error_code: string | null;
      is_fallback: number;
      fallback_from: string | null;
      retry_count: number;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
      estimated_cost_usd: number;
      ttft_ms: number | null;
      duration_ms: number;
      prefix_hash: string | null;
      prefix_changed: number;
      prefix_reset_reason: string | null;
      unexpected_cache_miss: number;
      prev_turn_gap_sec: number | null;
      context_chars_json: string | null;
    }>;

    const toolRows = this.db
      .query(
        `SELECT created_at, name, status, duration_ms, code, metrics_json
         FROM runtime_events_stats
         WHERE category = 'tool' AND turn_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(turnId) as Array<{
      created_at: number;
      name: string;
      status: string;
      duration_ms: number;
      code: string | null;
      metrics_json: string | null;
    }>;

    return {
      turnId,
      timing: timingRow
        ? {
            name: timingRow.name,
            status: timingRow.status,
            durationMs: timingRow.duration_ms,
            createdAt: timingRow.created_at,
            metrics: parseJsonObject(timingRow.metrics_json),
          }
        : null,
      llmCalls: llmRows.map((r) => ({
        createdAt: r.created_at,
        purpose: r.purpose,
        provider: r.provider,
        model: r.model,
        slot: r.slot,
        status: r.status,
        stopReason: r.stop_reason,
        errorCode: r.error_code,
        isFallback: r.is_fallback === 1,
        fallbackFrom: r.fallback_from,
        retryCount: r.retry_count,
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
        cacheReadTokens: r.cache_read_tokens,
        cacheWriteTokens: r.cache_write_tokens,
        estimatedCostUsd: r.estimated_cost_usd,
        ttftMs: r.ttft_ms,
        durationMs: r.duration_ms,
        prefixHash: r.prefix_hash,
        prefixChanged: r.prefix_changed === 1,
        prefixResetReason: r.prefix_reset_reason,
        unexpectedCacheMiss: r.unexpected_cache_miss === 1,
        prevTurnGapSec: r.prev_turn_gap_sec,
        contextChars: parseJsonObject(r.context_chars_json) as ContextCharsBreakdown | null,
      })),
      tools: toolRows.map((r) => ({
        createdAt: r.created_at,
        name: r.name,
        status: r.status,
        durationMs: r.duration_ms,
        code: r.code,
        metrics: parseJsonObject(r.metrics_json),
      })),
    };
  }

  /**
   * 滚动清理派生统计表（Spec 15 §3.6）：
   * 1. 按 retentionDays 删除超期记录；
   * 2. 每表硬封顶 maxRowsPerTable（默认 200,000），溢出部分按 id ASC 分批删除；
   * 3. 刷新 task_cursors["diagnostics_prune"] 游标，同步推迟 24h 独立兜底计时器。
   */
  pruneNow(retentionDaysOverride?: number): TelemetryPruneResult {
    const nowMs = this.clock.now();
    const rawDays = retentionDaysOverride ?? this.getRetentionDays();
    const retentionDays = Math.max(1, Math.min(365, Math.floor(Number.isFinite(rawDays) ? rawDays : 30)));
    const cutoffMs = nowMs - retentionDays * MS_PER_DAY;

    const llmRes = this.db
      .query("DELETE FROM llm_call_stats WHERE created_at < ?")
      .run(cutoffMs);
    const eventsRes = this.db
      .query("DELETE FROM runtime_events_stats WHERE created_at < ?")
      .run(cutoffMs);

    const llmCapped = this.enforceRowCap("llm_call_stats");
    const eventsCapped = this.enforceRowCap("runtime_events_stats");

    const result: TelemetryPruneResult = {
      llmDeleted: llmRes.changes,
      eventsDeleted: eventsRes.changes,
      llmCapped,
      eventsCapped,
    };

    try {
      this.db
        .query(
          `INSERT INTO task_cursors (task_key, last_event_id, meta_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(task_key) DO UPDATE SET
             last_event_id = excluded.last_event_id,
             meta_json = excluded.meta_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          TELEMETRY_PRUNE_CURSOR_KEY,
          String(nowMs),
          JSON.stringify({ lastPruneAt: nowMs, retentionDays, ...result }),
          nowMs,
        );
    } catch (err) {
      this.handleWriteError("task_cursors:diagnostics_prune", err);
    }

    return result;
  }

  /**
   * 24h 独立兜底清理检查（不依赖 bedtime 是否触发）：
   * 距上次清理达到 minIntervalMs 或从未清理过时立即调用 pruneNow()。
   */
  pruneIfNeeded(minIntervalMs = MS_PER_DAY): boolean {
    try {
      const nowMs = this.clock.now();
      const row = this.db
        .query("SELECT last_event_id, updated_at FROM task_cursors WHERE task_key = ?")
        .get(TELEMETRY_PRUNE_CURSOR_KEY) as { last_event_id: string; updated_at: number } | null;
      const lastPruneAt = row ? Math.max(Number(row.last_event_id) || 0, row.updated_at || 0) : null;
      if (lastPruneAt !== null && nowMs - lastPruneAt < minIntervalMs) {
        return false;
      }
      this.pruneNow();
      return true;
    } catch (err) {
      this.handleWriteError("pruneIfNeeded", err);
      return false;
    }
  }

  clearStats(): void {
    this.db.exec("DELETE FROM llm_call_stats; DELETE FROM runtime_events_stats;");
  }

  private enforceRowCap(table: "llm_call_stats" | "runtime_events_stats"): number {
    const countRow = this.db
      .query(`SELECT COUNT(*) AS cnt FROM ${table}`)
      .get() as { cnt: number } | null;
    let remaining = (countRow?.cnt ?? 0) - this.maxRowsPerTable;
    let deleted = 0;
    while (remaining > 0) {
      const batch = Math.min(PRUNE_BATCH_SIZE, remaining);
      const res = this.db
        .query(
          `DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} ORDER BY id ASC LIMIT ?)`,
        )
        .run(batch);
      if (res.changes <= 0) break;
      deleted += res.changes;
      remaining -= res.changes;
    }
    return deleted;
  }

  private handleWriteError(target: string, err: unknown): void {
    this.writeErrors += 1;
    const nowMs = this.clock.now();
    if (nowMs - this.lastWriteErrStderrMs >= WRITE_ERROR_THROTTLE_MS) {
      this.lastWriteErrStderrMs = nowMs;
      const reason = err instanceof Error ? err.name : "Error";
      try {
        process.stderr.write(
          `[psyber][warn][boot] telemetry.write_failed (${reason}): 统计表写入失败（${target}），已静默降级\n`,
        );
      } catch {
        // 忽略 stderr 自身异常
      }
      this.logger.warn("boot", "telemetry.write_failed", `派生统计表写入失败（${target}），已静默降级`, {
        code: reason,
      });
    }
  }
}
