import fs from "node:fs";
import path from "node:path";
import type { Database } from "bun:sqlite";
import YAML from "yaml";
import type { Clock } from "../core/clock.ts";
import { mergeBackupConfig, mergeMemoryMcpConfig, type PsyberConfig } from "../core/config.ts";
import {
  noopLogger,
  sanitizeLogError,
  sanitizeLogMeta,
  sanitizeLogPath,
  sanitizeLogUrl,
  type RuntimeLogger,
  type SystemLogEntry,
} from "../core/logger.ts";
import { redactSecrets, redactUnknownJson } from "../core/redact.ts";
import type {
  TelemetryStore,
  TurnDiagnosticsResult,
} from "../core/telemetry.ts";
import { splitFrontmatter } from "../memory/frontmatter.ts";
import {
  assertExportBundleSafe,
  DiagnosticsRedactionError,
  evaluateHealthChecks,
  EventLoopLagMonitor,
  type ConnectionsSnapshot,
  type CursorLagItem,
  type DiagnosticsSummary,
  type HealthCheckItem,
  type HealthEvaluationInput,
  type HealthStatus,
  type McpDiagnosticsEntry,
  type MemoryDiagnosticsSnapshot,
  type ProcessSnapshot,
  type StorageSnapshot,
} from "./diagnostics_health.ts";

export {
  assertExportBundleSafe,
  DiagnosticsRedactionError,
  evaluateHealthChecks,
  EventLoopLagMonitor,
  type ConnectionsSnapshot,
  type CursorLagItem,
  type DiagnosticsSummary,
  type HealthCheckItem,
  type HealthEvaluationInput,
  type HealthStatus,
  type McpDiagnosticsEntry,
  type MemoryDiagnosticsSnapshot,
  type ProcessSnapshot,
  type StorageSnapshot,
};

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const MAX_CLIENT_LOGS_EXPORT = 200;
const MAX_EXPORT_RECENT_LOGS = 200;
const MAX_LOG_LIMIT = 200;
const DEFAULT_LOG_LIMIT = 80;
const MAX_FRONTMATTER_SCAN_FILES = 2_000;
const FRONTMATTER_SCAN_CACHE_TTL_MS = 60_000;
const MEMORY_GIT_DIRTY_CACHE_TTL_MS = 30_000;
const LOG_REVERSE_CHUNK_BYTES = 64 * 1024;
const DAILY_BACKUP_RE = /^psyber-(\d{8})\.sqlite$/;
const SYSTEM_LOG_FILE_RE = /^system\.jsonl(?:\.(\d+))?$/;

export type LogFilterLevel = "all" | "warn_error" | "error" | "warn" | "info" | "debug";

export interface SystemLogQueryParams {
  level?: LogFilterLevel;
  module?: string;
  turnId?: string;
  q?: string;
  beforeTs?: number;
  beforeCursor?: string;
  limit?: number;
}

export interface SystemLogQueryResult {
  entries: SystemLogEntry[];
  hasMore: boolean;
  nextBeforeTs: number | null;
  nextCursor: string | null;
}

export interface TurnDiagnosticsPayload extends TurnDiagnosticsResult {
  logs: SystemLogEntry[];
}

export interface DiagnosticsClearResult {
  ok: true;
  scope: "stats" | "logs" | "all";
  clearedStats: boolean;
  removedLogFiles: number;
}

export interface BackupRunSnapshot {
  ok: boolean;
  at: number;
  error?: string;
}

export interface DiagnosticsServiceDeps {
  dataDir: string;
  db: Database;
  clock: Clock;
  logger?: RuntimeLogger;
  telemetry: TelemetryStore;
  version: string;
  getConfig: () => PsyberConfig;
  getSanitizedSettings: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  getMemorySnapshot?: () => {
    activeCardsCount?: number;
    frontmatterErrorCount?: number;
    disputedCardsCount?: number;
  };
  getConnectionsSnapshot?: () => {
    sseOnlineTotal: number;
    sseForeground: number;
    sseBackground: number;
    syncResetCount: number;
  };
  getBackupSnapshot?: () => {
    lastCloudBackupRun?: BackupRunSnapshot;
  };
  getCowatchSnapshot?: () => {
    active: boolean;
    recoveryCount: number;
  };
  getMcpSnapshot?: () => McpDiagnosticsEntry[];
  eventLoopMonitor?: EventLoopLagMonitor;
  getCrashCounts?: () => { uncaughtExceptions: number; unhandledRejections: number };
  /** 仅离线单测用于验证终态脱敏门禁硬拦截路径 */
  preExportGateTransformForTest?: (jsonText: string) => string;
  /** 可选注入，便于单测验证进程内存阈值 */
  getProcessMemoryForTest?: () => { rssBytes: number; heapUsedBytes: number; uptimeSec: number };
}

function safeStatSize(filePath: string): number {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function safeDirSizeBytes(dirPath: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of entries) {
    const full = path.join(dirPath, ent.name);
    if (ent.isFile()) {
      total += safeStatSize(full);
    } else if (ent.isDirectory()) {
      total += safeDirSizeBytes(full);
    }
  }
  return total;
}

function readLatestLocalBackupAt(dataDir: string): number | null {
  const backupsDir = path.join(dataDir, "backups");
  let entries: string[];
  try {
    entries = fs.readdirSync(backupsDir);
  } catch {
    return null;
  }
  let latestMs: number | null = null;
  for (const name of entries) {
    if (!DAILY_BACKUP_RE.test(name)) continue;
    try {
      const st = fs.statSync(path.join(backupsDir, name));
      if (st.isFile() && (latestMs === null || st.mtimeMs > latestMs)) {
        latestMs = Math.floor(st.mtimeMs);
      }
    } catch {
      // 忽略单文件 stat 异常
    }
  }
  return latestMs;
}

async function checkMemoryGitDirty(memoryDir: string): Promise<boolean> {
  const gitDir = path.join(memoryDir, ".git");
  if (!fs.existsSync(gitDir)) return false;
  try {
    const proc = Bun.spawn(["git", "-C", memoryDir, "status", "--porcelain"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }, 2_000);
    timer.unref?.();
    const [stdout, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    if (exitCode !== 0) return false;
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

function scanFrontmatterErrorCount(memoryDir: string): number {
  let errors = 0;
  let scanned = 0;
  const walk = (dir: string) => {
    if (scanned >= MAX_FRONTMATTER_SCAN_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (scanned >= MAX_FRONTMATTER_SCAN_FILES) return;
      if (ent.name === ".git") continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && ent.name.endsWith(".md")) {
        scanned += 1;
        try {
          const content = fs.readFileSync(full, "utf8");
          const { yamlText } = splitFrontmatter(content);
          if (yamlText !== null) {
            const parsed = YAML.parse(yamlText);
            if (parsed !== null && parsed !== undefined && (typeof parsed !== "object" || Array.isArray(parsed))) {
              errors += 1;
            }
          }
        } catch {
          errors += 1;
        }
      }
    }
  };
  walk(memoryDir);
  return errors;
}

function listRotatedSystemLogPaths(logsDir: string): Array<{ idx: number; fullPath: string }> {
  let entries: string[];
  try {
    entries = fs.readdirSync(logsDir);
  } catch {
    return [];
  }
  const matched: Array<{ idx: number; fullPath: string }> = [];
  for (const name of entries) {
    const m = SYSTEM_LOG_FILE_RE.exec(name);
    if (!m) continue;
    const idx = m[1] ? Number(m[1]) : 0;
    if (!Number.isInteger(idx) || idx < 0) continue;
    matched.push({ idx, fullPath: path.join(logsDir, name) });
  }
  // 0 (system.jsonl) -> 1 (.1) -> 2 (.2)，对应由新到旧
  matched.sort((a, b) => a.idx - b.idx);
  return matched;
}

function parseLogCursor(raw: string | undefined): { ts: number; fileIdx: number; byteOffset: number } | null {
  if (!raw?.trim()) return null;
  const m = /^(\d+):(\d+):(\d+)$/.exec(raw.trim());
  if (!m) return null;
  const ts = Number(m[1]);
  const fileIdx = Number(m[2]);
  const byteOffset = Number(m[3]);
  if (!Number.isSafeInteger(ts) || !Number.isSafeInteger(fileIdx) || !Number.isSafeInteger(byteOffset)) {
    return null;
  }
  return { ts, fileIdx, byteOffset };
}

/**
 * 从文件尾部按 64 KiB 字节块逆向迭代每一行（仅按 0x0A 切分字节，再整行 UTF-8 解码，
 * 严禁跨块截断多字节中文字符；endOffset 传前次返回行的 byteOffset 可 O(1) seek 续翻）。
 */
function* readLinesReverseSync(
  filePath: string,
  endOffset?: number,
): Generator<{ text: string; byteOffset: number }> {
  let fd: number;
  let size: number;
  try {
    fd = fs.openSync(filePath, "r");
    size = fs.fstatSync(fd).size;
  } catch {
    return;
  }
  try {
    let pos = endOffset !== undefined ? Math.max(0, Math.min(size, endOffset)) : size;
    if (pos <= 0) return;
    let carry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    const scratch = Buffer.allocUnsafe(LOG_REVERSE_CHUNK_BYTES);

    while (pos > 0) {
      const readSize = Math.min(LOG_REVERSE_CHUNK_BYTES, pos);
      pos -= readSize;
      const bytesRead = fs.readSync(fd, scratch, 0, readSize, pos);
      if (bytesRead <= 0) break;
      const chunk = scratch.subarray(0, bytesRead);
      const buf = carry.length > 0 ? Buffer.concat([chunk, carry]) : Buffer.from(chunk);

      let lineEnd = buf.length;
      for (let i = buf.length - 1; i >= 0; i--) {
        if (buf[i] === 0x0a) {
          let sliceEnd = lineEnd;
          if (sliceEnd > i + 1 && buf[sliceEnd - 1] === 0x0d) sliceEnd -= 1;
          if (sliceEnd > i + 1) {
            yield {
              text: buf.subarray(i + 1, sliceEnd).toString("utf8"),
              byteOffset: pos + i + 1,
            };
          }
          lineEnd = i;
        }
      }
      carry = buf.subarray(0, lineEnd);
    }

    if (carry.length > 0) {
      const end = carry[carry.length - 1] === 0x0d ? carry.length - 1 : carry.length;
      if (end > 0) {
        yield {
          text: carry.subarray(0, end).toString("utf8"),
          byteOffset: 0,
        };
      }
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

function matchesLogLevel(entryLevel: string, filter: LogFilterLevel): boolean {
  if (filter === "all") return true;
  if (filter === "warn_error") return entryLevel === "warn" || entryLevel === "error";
  return entryLevel === filter;
}

function sanitizeClientLogEntry(raw: unknown, dataDir: string): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (typeof rec.ts === "number" && Number.isFinite(rec.ts)) out.ts = Math.round(rec.ts);
  if (typeof rec.level === "string" && ["debug", "info", "warn", "error"].includes(rec.level)) {
    out.level = rec.level;
  } else {
    out.level = "info";
  }
  for (const k of ["source", "category", "event", "method", "code", "reason"] as const) {
    if (typeof rec[k] === "string" && rec[k].trim()) {
      out[k] = redactSecrets(rec[k].trim().slice(0, 120)).text;
    }
  }
  if (typeof rec.status === "number" && Number.isFinite(rec.status)) out.status = rec.status;
  if (typeof rec.statusCode === "number" && Number.isFinite(rec.statusCode)) {
    out.statusCode = rec.statusCode;
  }
  if (typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs)) {
    out.durationMs = Math.max(0, Math.round(rec.durationMs));
  }
  if (typeof rec.path === "string" && rec.path.trim()) {
    out.path = sanitizeLogPath(rec.path, dataDir);
  }
  if (typeof rec.url === "string" && rec.url.trim()) {
    out.url = sanitizeLogUrl(rec.url, dataDir);
  }
  if (typeof rec.msg === "string" && rec.msg.trim()) {
    out.msg = sanitizeLogError(rec.msg, dataDir).summary;
  }
  if (rec.error !== undefined) {
    out.error = sanitizeLogError(rec.error, dataDir);
  }
  if (typeof rec.stack === "string" && rec.stack.trim()) {
    out.stack = sanitizeLogPath(redactSecrets(rec.stack.slice(0, 800)).text, dataDir);
  }
  if (rec.meta && typeof rec.meta === "object" && !Array.isArray(rec.meta)) {
    const cleanedMeta = sanitizeLogMeta(rec.meta as Record<string, unknown>, dataDir);
    if (cleanedMeta) out.meta = cleanedMeta;
  }
  return redactUnknownJson(out).value;
}

function formatExportFilename(nowMs: number, timeZone: string): string {
  try {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    const parts: Record<string, string> = {};
    for (const p of fmt.formatToParts(new Date(nowMs))) {
      parts[p.type] = p.value;
    }
    return `psyber-diag-${parts.year}${parts.month}${parts.day}-${parts.hour}${parts.minute}${parts.second}.json`;
  } catch {
    const d = new Date(nowMs);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `psyber-diag-${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}.json`;
  }
}

/**
 * 外圈运行时诊断聚合服务（Spec 15 §3.7 / §4 / §6）：
 * - 零写盘实时组装进程/存储/记忆/模型/任务/工具/通知/连接快照；
 * - 复用 TelemetryStore、FileRuntimeLogger 产物与 redact/sanitize 工具，绝不反向污染 core/。
 */
export class DiagnosticsService {
  private readonly dataDir: string;
  private readonly db: Database;
  private readonly clock: Clock;
  private readonly logger: RuntimeLogger;
  private readonly telemetry: TelemetryStore;
  private readonly version: string;
  private readonly getConfig: () => PsyberConfig;
  private readonly getSanitizedSettings: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  private readonly getMemorySnapshot?: DiagnosticsServiceDeps["getMemorySnapshot"];
  private readonly getConnectionsSnapshot?: DiagnosticsServiceDeps["getConnectionsSnapshot"];
  private readonly getBackupSnapshot?: DiagnosticsServiceDeps["getBackupSnapshot"];
  private readonly getCowatchSnapshot?: DiagnosticsServiceDeps["getCowatchSnapshot"];
  private readonly getMcpSnapshot?: DiagnosticsServiceDeps["getMcpSnapshot"];
  private readonly eventLoopMonitor?: EventLoopLagMonitor;
  private readonly getCrashCounts?: DiagnosticsServiceDeps["getCrashCounts"];
  private readonly preExportGateTransformForTest?: (jsonText: string) => string;
  private readonly getProcessMemoryForTest?: DiagnosticsServiceDeps["getProcessMemoryForTest"];
  private memoryGitDirtyCache: { atMs: number; value: boolean } | null = null;
  private frontmatterErrorCache: { atMs: number; value: number } | null = null;

  constructor(deps: DiagnosticsServiceDeps) {
    this.dataDir = deps.dataDir;
    this.db = deps.db;
    this.clock = deps.clock;
    this.logger = deps.logger ?? noopLogger;
    this.telemetry = deps.telemetry;
    this.version = deps.version;
    this.getConfig = deps.getConfig;
    this.getSanitizedSettings = deps.getSanitizedSettings;
    this.getMemorySnapshot = deps.getMemorySnapshot;
    this.getConnectionsSnapshot = deps.getConnectionsSnapshot;
    this.getBackupSnapshot = deps.getBackupSnapshot;
    this.getCowatchSnapshot = deps.getCowatchSnapshot;
    this.getMcpSnapshot = deps.getMcpSnapshot;
    this.eventLoopMonitor = deps.eventLoopMonitor;
    this.getCrashCounts = deps.getCrashCounts;
    this.preExportGateTransformForTest = deps.preExportGateTransformForTest;
    this.getProcessMemoryForTest = deps.getProcessMemoryForTest;
  }

  async getSummary(days = 7): Promise<DiagnosticsSummary> {
    const rangeDays = Number.isFinite(days) ? Math.max(1, Math.min(90, Math.floor(days))) : 7;
    const nowMs = this.clock.now();
    const sinceMs = nowMs - rangeDays * MS_PER_DAY;
    const since24hMs = nowMs - MS_PER_DAY;
    const cfg = this.getConfig();

    const procMem = this.getProcessMemoryForTest?.() ?? {
      rssBytes: process.memoryUsage().rss,
      heapUsedBytes: process.memoryUsage().heapUsed,
      uptimeSec: Math.floor(process.uptime()),
    };
    const crashes = this.getCrashCounts?.() ?? { uncaughtExceptions: 0, unhandledRejections: 0 };
    const logStats = this.logger.getStats();
    const telemetryStats = this.telemetry.getStats();
    const processSnap: ProcessSnapshot = {
      uptimeSec: procMem.uptimeSec,
      pid: process.pid,
      rssBytes: procMem.rssBytes,
      heapUsedBytes: procMem.heapUsedBytes,
      eventLoopLagP95Ms: this.eventLoopMonitor?.getP95Ms() ?? 0,
      uncaughtExceptions: crashes.uncaughtExceptions,
      unhandledRejections: crashes.unhandledRejections,
      droppedLogCount: logStats.droppedLogCount,
      telemetryWriteErrors: telemetryStats.writeErrors,
    };

    const sqlitePath = path.join(this.dataDir, "psyber.sqlite");
    const sqliteBytes = safeStatSize(sqlitePath);
    const walBytes = safeStatSize(`${sqlitePath}-wal`);
    const logsBytes = safeDirSizeBytes(path.join(this.dataDir, "logs"));
    let eventsCount = 0;
    try {
      const r = this.db.query("SELECT COUNT(*) AS cnt FROM events").get() as { cnt: number } | null;
      eventsCount = r?.cnt ?? 0;
    } catch {
      eventsCount = 0;
    }
    let mediaBytes = 0;
    let mediaAssetCount = 0;
    try {
      const r = this.db
        .query("SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM media_assets")
        .get() as { cnt: number; bytes: number } | null;
      mediaAssetCount = r?.cnt ?? 0;
      mediaBytes = r?.bytes ?? 0;
    } catch {
      mediaAssetCount = 0;
      mediaBytes = 0;
    }

    const cloudBackupEnabled = mergeBackupConfig(cfg.backup).cloud.enabled;
    const lastLocalBackupAt = readLatestLocalBackupAt(this.dataDir);
    const jobs30d = this.telemetry.getJobSummary(nowMs - 30 * MS_PER_DAY);
    const localJob = jobs30d.find((j) => j.name === "backup_local");
    const cloudJob = jobs30d.find((j) => j.name === "backup_cloud");
    const cloudRuntimeRun = this.getBackupSnapshot?.().lastCloudBackupRun;

    const lastLocalBackupStatus: StorageSnapshot["lastLocalBackupStatus"] = localJob
      ? localJob.lastStatus === "failed"
        ? "failed"
        : "ok"
      : lastLocalBackupAt !== null
        ? "ok"
        : "none";
    const lastCloudBackupAt = cloudRuntimeRun?.at ?? cloudJob?.lastRunAt ?? null;
    const lastCloudBackupStatus: StorageSnapshot["lastCloudBackupStatus"] = cloudRuntimeRun
      ? cloudRuntimeRun.ok
        ? "ok"
        : "failed"
      : cloudJob
        ? cloudJob.lastStatus === "failed"
          ? "failed"
          : "ok"
        : "none";
    const consecutiveBackupFailures = Math.max(
      localJob?.consecutiveFailures ?? 0,
      cloudBackupEnabled ? (cloudJob?.consecutiveFailures ?? 0) : 0,
    );

    const memoryDir = path.join(this.dataDir, "memory");
    const memoryGitIndexLock = fs.existsSync(path.join(memoryDir, ".git", "index.lock"));
    let memoryGitDirty: boolean;
    if (
      this.memoryGitDirtyCache !== null &&
      nowMs >= this.memoryGitDirtyCache.atMs &&
      nowMs - this.memoryGitDirtyCache.atMs < MEMORY_GIT_DIRTY_CACHE_TTL_MS
    ) {
      memoryGitDirty = this.memoryGitDirtyCache.value;
    } else {
      memoryGitDirty = await checkMemoryGitDirty(memoryDir);
      this.memoryGitDirtyCache = { atMs: nowMs, value: memoryGitDirty };
    }

    const storageSnap: StorageSnapshot = {
      sqliteBytes,
      walBytes,
      eventsCount,
      mediaBytes,
      mediaAssetCount,
      logsBytes,
      lastLocalBackupAt,
      lastLocalBackupStatus,
      lastCloudBackupAt,
      lastCloudBackupStatus,
      consecutiveBackupFailures,
      memoryGitDirty,
      memoryGitIndexLock,
    };

    const memorySnap = this.collectMemorySnapshot(cfg, nowMs, since24hMs);
    const llm = this.telemetry.getLlmSummary(sinceMs);
    const llm24hSummary = this.telemetry.getLlmSummary(since24hMs);
    const turnLatency = this.telemetry.getTurnLatencySummary(sinceMs);
    const jobs = this.telemetry.getJobSummary(sinceMs);
    const tools = this.telemetry.getToolSummary(sinceMs);
    const tools24h = this.telemetry.getToolSummary(since24hMs);
    const notifications = this.telemetry.getNotificationSummary(sinceMs);
    const notifications24h = this.telemetry.getNotificationSummary(since24hMs);
    const upstream = this.telemetry.getUpstreamSummary(sinceMs);

    const connBase = this.getConnectionsSnapshot?.() ?? {
      sseOnlineTotal: 0,
      sseForeground: 0,
      sseBackground: 0,
      syncResetCount: 0,
    };
    const mcpServers = this.getMcpSnapshot?.() ?? [];
    const cowatch = this.getCowatchSnapshot?.() ?? { active: false, recoveryCount: 0 };
    const connectionsSnap: ConnectionsSnapshot = {
      ...connBase,
      mcpServers,
      cowatchActive: cowatch.active,
      cowatchRecoveries: cowatch.recoveryCount,
    };

    // 计算近 24h 主模型错误率（chat/wake/solitude 或 slot==='chat'；无主调用时错误率置 0）
    const mainLlm24h = this.getMainModelStats24h(since24hMs);
    // tidy 连续失败窗口与备份一致采用 30 天，避免超过 24h 的连续故障灯自动变绿
    const tidyConsecutiveFailures =
      jobs30d.find((j) => j.name === "tidy")?.consecutiveFailures ?? 0;

    const exemptCursorsReason: HealthEvaluationInput["memory"]["exemptCursorsReason"] =
      cfg.door?.state === "departed"
        ? "departed"
        : mergeMemoryMcpConfig(cfg.memoryMcp).enabled
          ? "memory_mcp"
          : null;
    const maxCursorLagHours = Math.max(
      memorySnap.cursorLag.daily_wrapup.lagHours,
      memorySnap.cursorLag.bedtime.lagHours,
    );

    const checks = evaluateHealthChecks({
      process: processSnap,
      storage: storageSnap,
      memory: {
        embeddingConfigured: memorySnap.embeddingConfigured,
        vectorCoverageRate: memorySnap.vectorCoverageRate,
        embeddingDegraded24h: memorySnap.downgrades24h.embeddingDegraded,
        maxCursorLagHours,
        tidyConsecutiveFailures,
        exemptCursorsReason,
      },
      llm24h: {
        mainCalls: mainLlm24h.calls,
        mainErrorRate: mainLlm24h.errorRate,
        fallbackCount: llm24hSummary.fallbackCount,
        unexpectedCacheMisses: llm24hSummary.unexpectedCacheMisses,
      },
      cloudBackupEnabled,
      mcpServers,
      tools24h,
      notifications24h,
      nowMs,
    });

    const overallStatus: HealthStatus = checks.some((c) => c.status === "error")
      ? "error"
      : checks.some((c) => c.status === "warn")
        ? "warn"
        : "ok";

    return {
      generatedAt: nowMs,
      rangeDays,
      overallStatus,
      checks,
      process: processSnap,
      storage: storageSnap,
      memory: memorySnap,
      llm,
      turnLatency,
      jobs,
      tools,
      notifications,
      upstream,
      connections: connectionsSnap,
    };
  }

  querySystemLogs(params: SystemLogQueryParams = {}): SystemLogQueryResult {
    const level: LogFilterLevel = params.level ?? "warn_error";
    const limit =
      typeof params.limit === "number" && Number.isFinite(params.limit)
        ? Math.max(1, Math.min(MAX_LOG_LIMIT, Math.floor(params.limit)))
        : DEFAULT_LOG_LIMIT;
    const moduleFilter = params.module?.trim() || null;
    const turnIdFilter = params.turnId?.trim() || null;
    const qFilter = params.q?.trim().toLowerCase() || null;
    const beforeCursor = parseLogCursor(params.beforeCursor);
    const beforeTs =
      beforeCursor === null &&
      typeof params.beforeTs === "number" &&
      Number.isFinite(params.beforeTs)
        ? params.beforeTs
        : null;

    const logsDir = path.join(this.dataDir, "logs");
    const files = listRotatedSystemLogPaths(logsDir);
    const matches: Array<{ entry: SystemLogEntry; cursor: string }> = [];

    for (const file of files) {
      if (beforeCursor !== null && file.idx < beforeCursor.fileIdx) continue;
      const startByteOffset =
        beforeCursor !== null && file.idx === beforeCursor.fileIdx
          ? beforeCursor.byteOffset
          : undefined;
      for (const { text, byteOffset } of readLinesReverseSync(file.fullPath, startByteOffset)) {
        const line = text.trim();
        if (!line) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          // 坏行静默跳过，绝不抛 500
          continue;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const entry = parsed as SystemLogEntry;
        if (typeof entry.ts !== "number" || typeof entry.level !== "string") continue;
        if (beforeCursor !== null && entry.ts > beforeCursor.ts) continue;
        if (beforeTs !== null && entry.ts >= beforeTs) continue;
        if (!matchesLogLevel(entry.level, level)) continue;
        if (moduleFilter && entry.module !== moduleFilter) continue;
        if (turnIdFilter && entry.turnId !== turnIdFilter) continue;
        if (qFilter) {
          const hay = `${entry.event ?? ""}\n${entry.msg ?? ""}\n${entry.code ?? ""}`.toLowerCase();
          if (!hay.includes(qFilter)) continue;
        }
        matches.push({ entry, cursor: `${entry.ts}:${file.idx}:${byteOffset}` });
        if (matches.length > limit) {
          const page = matches.slice(0, limit);
          const last = page[page.length - 1]!;
          return {
            entries: page.map((m) => m.entry),
            hasMore: true,
            nextBeforeTs: last.entry.ts,
            nextCursor: last.cursor,
          };
        }
      }
    }

    return {
      entries: matches.map((m) => m.entry),
      hasMore: false,
      nextBeforeTs: null,
      nextCursor: null,
    };
  }

  getTurnDiagnostics(turnId: string): TurnDiagnosticsPayload {
    const base = this.telemetry.getTurnDiagnostics(turnId);
    const logs = this.querySystemLogs({ turnId, level: "all", limit: 100 }).entries;
    return {
      turnId: base.turnId,
      timing: base.timing,
      llmCalls: base.llmCalls,
      tools: base.tools,
      logs,
    };
  }

  async buildExportBundle(clientLogs?: unknown[]): Promise<{ filename: string; json: string }> {
    const nowMs = this.clock.now();
    const cfg = this.getConfig();
    const summary = await this.getSummary(7);
    const recentLogs = this.querySystemLogs({
      level: "warn_error",
      limit: MAX_EXPORT_RECENT_LOGS,
    }).entries;
    const settings = await this.getSanitizedSettings();
    const sanitizedClientLogs = Array.isArray(clientLogs)
      ? clientLogs
          .slice(0, MAX_CLIENT_LOGS_EXPORT)
          .map((item) => sanitizeClientLogEntry(item, this.dataDir))
          .filter((item): item is Record<string, unknown> => item !== null)
      : [];

    const bundle = {
      exportedAt: nowMs,
      version: this.version,
      summary,
      recentLogs,
      settings,
      clientLogs: sanitizedClientLogs,
    };

    let json = JSON.stringify(bundle, null, 2);
    if (this.preExportGateTransformForTest) {
      json = this.preExportGateTransformForTest(json);
    }

    const gate = assertExportBundleSafe(json, this.dataDir);
    if (!gate.ok) {
      this.logger.error(
        "api",
        "diagnostics.export_redaction_failed",
        "导出诊断包终态安全自检未通过，已拒绝导出",
        {
          code: "DIAGNOSTICS_REDACTION_FAILED",
          meta: { hitKinds: gate.hitKinds },
        },
      );
      throw new DiagnosticsRedactionError(gate.hitKinds);
    }

    return {
      filename: formatExportFilename(nowMs, cfg.timezone || "UTC"),
      json,
    };
  }

  clear(scope: "stats" | "logs" | "all"): DiagnosticsClearResult {
    let clearedStats = false;
    let removedLogFiles = 0;

    if (scope === "stats" || scope === "all") {
      this.telemetry.clearStats();
      clearedStats = true;
    }

    if (scope === "logs" || scope === "all") {
      this.logger.flushSync();
      const logsDir = path.join(this.dataDir, "logs");
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(logsDir);
      } catch {
        entries = [];
      }
      for (const name of entries) {
        // 严格仅删除 system.jsonl 与 system.jsonl.<N>，绝不触碰 pulse/review/perception 等专项日志
        if (!SYSTEM_LOG_FILE_RE.test(name)) continue;
        try {
          fs.rmSync(path.join(logsDir, name), { force: true });
          removedLogFiles += 1;
        } catch {
          // 忽略单个文件删除异常
        }
      }
    }

    return {
      ok: true,
      scope,
      clearedStats,
      removedLogFiles,
    };
  }

  private getMainModelStats24h(since24hMs: number): { calls: number; errorRate: number } {
    try {
      const row = this.db
        .query(
          `SELECT COUNT(*) AS total,
                  SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS errs
           FROM llm_call_stats
           WHERE created_at >= ?
             AND (slot = 'chat' OR purpose IN ('chat', 'wake', 'solitude'))`,
        )
        .get(since24hMs) as { total: number; errs: number | null } | null;
      const calls = row?.total ?? 0;
      const errs = row?.errs ?? 0;
      return {
        calls,
        errorRate: calls > 0 ? Number((errs / calls).toFixed(4)) : 0,
      };
    } catch {
      return { calls: 0, errorRate: 0 };
    }
  }

  private collectMemorySnapshot(
    cfg: PsyberConfig,
    nowMs: number,
    since24hMs: number,
  ): MemoryDiagnosticsSnapshot {
    const extSnap = this.getMemorySnapshot?.();
    const allowExternalSensitive = cfg.recall?.sensitive?.allowExternalEmbedding === true;
    const embeddingConfigured = Boolean(cfg.llm?.slots?.embedding?.provider && cfg.llm?.slots?.embedding?.model);

    let activeCardsCount = extSnap?.activeCardsCount ?? 0;
    let disputedCardsCount = extSnap?.disputedCardsCount ?? 0;
    let eligibleCardsCount = 0;
    let vectorCoveredCount = 0;

    try {
      if (extSnap?.activeCardsCount === undefined) {
        const activeRow = this.db
          .query("SELECT COUNT(*) AS cnt FROM card_index WHERE status != 'obsolete'")
          .get() as { cnt: number } | null;
        activeCardsCount = activeRow?.cnt ?? 0;
      }
      if (extSnap?.disputedCardsCount === undefined) {
        const disputedRow = this.db
          .query("SELECT COUNT(*) AS cnt FROM card_index WHERE status = 'disputed'")
          .get() as { cnt: number } | null;
        disputedCardsCount = disputedRow?.cnt ?? 0;
      }
      const eligibleFilter = allowExternalSensitive
        ? ""
        : "AND space != 'sensitive'";
      const eligibleRow = this.db
        .query(
          `SELECT COUNT(*) AS cnt FROM card_index
           WHERE status != 'obsolete'
             AND space NOT IN ('core', 'self', 'user', 'gists', 'reflections')
             AND kind != 'reflection'
             ${eligibleFilter}`,
        )
        .get() as { cnt: number } | null;
      eligibleCardsCount = eligibleRow?.cnt ?? 0;

      const modelKey = embeddingConfigured
        ? `${cfg.llm!.slots!.embedding!.provider.trim()}:${cfg.llm!.slots!.embedding!.model.trim().replace(/^models\//, "")}`
        : null;
      const coveredRow = modelKey
        ? (this.db
            .query(
              `SELECT COUNT(DISTINCT c.path) AS cnt
               FROM card_index c
               JOIN card_embeddings e ON e.path = c.path
               WHERE c.status != 'obsolete'
                 AND c.space NOT IN ('core', 'self', 'user', 'gists', 'reflections')
                 AND c.kind != 'reflection'
                 ${allowExternalSensitive ? "" : "AND c.space != 'sensitive'"}
                 AND e.model_key = ?`,
            )
            .get(modelKey) as { cnt: number } | null)
        : (this.db
            .query(
              `SELECT COUNT(DISTINCT c.path) AS cnt
               FROM card_index c
               JOIN card_embeddings e ON e.path = c.path
               WHERE c.status != 'obsolete'
                 AND c.space NOT IN ('core', 'self', 'user', 'gists', 'reflections')
                 AND c.kind != 'reflection'
                 ${allowExternalSensitive ? "" : "AND c.space != 'sensitive'"}`,
            )
            .get() as { cnt: number } | null);
      vectorCoveredCount = coveredRow?.cnt ?? 0;
    } catch {
      // 索引表缺失或只读异常时安全降级为 0
    }

    const vectorCoverageRate =
      eligibleCardsCount > 0
        ? Number(Math.min(1, vectorCoveredCount / eligibleCardsCount).toFixed(4))
        : 1;
    let frontmatterErrorCount: number;
    if (extSnap?.frontmatterErrorCount !== undefined) {
      frontmatterErrorCount = extSnap.frontmatterErrorCount;
    } else if (
      this.frontmatterErrorCache !== null &&
      nowMs >= this.frontmatterErrorCache.atMs &&
      nowMs - this.frontmatterErrorCache.atMs < FRONTMATTER_SCAN_CACHE_TTL_MS
    ) {
      frontmatterErrorCount = this.frontmatterErrorCache.value;
    } else {
      frontmatterErrorCount = scanFrontmatterErrorCount(path.join(this.dataDir, "memory"));
      this.frontmatterErrorCache = { atMs: nowMs, value: frontmatterErrorCount };
    }

    const cursorLag = {
      daily_wrapup: this.computeEventCursorLag("daily_wrapup", nowMs),
      bedtime: this.computeEventCursorLag("bedtime", nowMs),
      reflect_daily: this.computeTimeCursorLag("reflect_daily", nowMs),
      reflect_weekly: this.computeTimeCursorLag("reflect_weekly", nowMs),
    };

    const downgrades = this.telemetry.getRecentDowngradeCounts(since24hMs);
    let radarSkips = 0;
    try {
      const r = this.db
        .query(
          `SELECT COUNT(*) AS cnt FROM runtime_events_stats
           WHERE category = 'job' AND name = 'radar' AND status IN ('skipped', 'degraded', 'failed')
             AND created_at >= ?`,
        )
        .get(since24hMs) as { cnt: number } | null;
      radarSkips = r?.cnt ?? 0;
    } catch {
      radarSkips = 0;
    }

    return {
      activeCardsCount,
      eligibleCardsCount,
      vectorCoveredCount,
      vectorCoverageRate,
      frontmatterErrorCount,
      disputedCardsCount,
      embeddingConfigured,
      cursorLag,
      downgrades24h: {
        embeddingDegraded: downgrades.embeddingDegraded,
        decisionErrors: downgrades.decisionErrors,
        radarSkips,
        unexpectedCacheMisses: downgrades.unexpectedCacheMisses,
      },
    };
  }

  private computeEventCursorLag(taskKey: "daily_wrapup" | "bedtime", nowMs: number): CursorLagItem {
    try {
      const cur = this.db
        .query("SELECT last_event_id, updated_at FROM task_cursors WHERE task_key = ?")
        .get(taskKey) as { last_event_id: string; updated_at: number } | null;
      const lastId = cur?.last_event_id ?? "";
      const lastUpdatedAt = cur?.updated_at ?? null;
      const pending = this.db
        .query(
          `SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest_ts
           FROM events
           WHERE status = 'active'
             AND kind IN ('chat', 'door_note')
             AND id > ?`,
        )
        .get(lastId) as { cnt: number; oldest_ts: number | null } | null;
      const lagItems = pending?.cnt ?? 0;
      const lagHours =
        lagItems > 0 && typeof pending?.oldest_ts === "number"
          ? Number(Math.max(0, (nowMs - pending.oldest_ts) / MS_PER_HOUR).toFixed(2))
          : 0;
      return { lagItems, lagHours, lastUpdatedAt };
    } catch {
      return { lagItems: 0, lagHours: 0, lastUpdatedAt: null };
    }
  }

  private computeTimeCursorLag(
    taskKey: "reflect_daily" | "reflect_weekly",
    nowMs: number,
  ): CursorLagItem {
    try {
      const cur = this.db
        .query("SELECT meta_json, updated_at FROM task_cursors WHERE task_key = ?")
        .get(taskKey) as { meta_json: string | null; updated_at: number } | null;
      let lastRunAt: number | null = cur?.updated_at ?? null;
      if (cur?.meta_json) {
        try {
          const parsed = JSON.parse(cur.meta_json) as { last_run_at?: unknown };
          if (typeof parsed.last_run_at === "number" && Number.isFinite(parsed.last_run_at)) {
            lastRunAt = parsed.last_run_at;
          }
        } catch {
          // 忽略损坏游标 JSON
        }
      }
      const pending = this.db
        .query(
          `SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest_ts
           FROM events
           WHERE status = 'active'
             AND kind IN ('chat', 'door_note')
             AND created_at > ?`,
        )
        .get(lastRunAt ?? 0) as { cnt: number; oldest_ts: number | null } | null;
      const lagItems = pending?.cnt ?? 0;
      const lagHours =
        lagItems > 0 && typeof pending?.oldest_ts === "number"
          ? Number(Math.max(0, (nowMs - pending.oldest_ts) / MS_PER_HOUR).toFixed(2))
          : 0;
      return { lagItems, lagHours, lastUpdatedAt: lastRunAt };
    } catch {
      return { lagItems: 0, lagHours: 0, lastUpdatedAt: null };
    }
  }
}

export async function readOptionalJsonBody(req: Request): Promise<
  { ok: true; value: Record<string, unknown> } | { ok: false; error: string }
> {
  try {
    const text = await req.text();
    if (!text.trim()) return { ok: true, value: {} };
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "请求体必须为 JSON 对象" };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, error: "请求体不是合法 JSON" };
  }
}
