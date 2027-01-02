import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SystemClock, type Clock } from "./clock.ts";
import { redactSecrets, redactUnknownJson, detectSecrets } from "./redact.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogModule =
  | "boot"
  | "api"
  | "sse"
  | "engine"
  | "llm"
  | "memory"
  | "recall"
  | "tidy"
  | "review"
  | "reflect"
  | "gist"
  | "digest"
  | "tools"
  | "mcp"
  | "mood"
  | "pulse"
  | "perception"
  | "notify"
  | "cinema"
  | "hub"
  | "music"
  | "space"
  | "backup"
  | "media"
  | "process";

export interface SystemLogEntry {
  /** Unix 毫秒时间戳（必须取自注入的 Clock.now()） */
  ts: number;
  /** 进程 ID，便于区分常驻主服务与附属 CLI 进程 */
  pid: number;
  level: LogLevel;
  module: LogModule;
  /** 点分稳定事件名，如 "llm.fallback" / "recall.embedding_degraded" */
  event: string;
  /** 固定模板拼接的简短可读中文摘要（上限 240 字符） */
  msg: string;
  turnId?: string;
  sessionId?: string;
  jobId?: string;
  durationMs?: number;
  code?: string;
  /** 经白名单键名 + 路径/URL 清洗 + redactUnknownJson 处理后的精简结构化字段（序列化 ≤ 2 KiB） */
  meta?: Record<string, unknown>;
}

export type LogInput = Omit<SystemLogEntry, "ts" | "pid">;
export type LogExtra = Omit<LogInput, "level" | "module" | "event" | "msg">;

export interface RuntimeLoggerStats {
  droppedLogCount: number;
  writeErrors: number;
}

export interface RuntimeLoggerConfig {
  enabled: boolean;
  fileLevel: LogLevel;
  consoleLevel: LogLevel;
  logMaxFileMb: number;
  logMaxFiles: number;
}

export interface RuntimeLogger {
  debug(module: LogModule, event: string, msg: string, extra?: LogExtra): void;
  info(module: LogModule, event: string, msg: string, extra?: LogExtra): void;
  warn(module: LogModule, event: string, msg: string, extra?: LogExtra): void;
  error(module: LogModule, event: string, msg: string, extra?: LogExtra): void;
  log(input: LogInput): void;
  flushSync(): void;
  close(): void;
  getStats(): RuntimeLoggerStats;
  updateConfig?(config: Partial<RuntimeLoggerConfig>): void;
  logCrash?(event: "process.uncaught_exception" | "process.unhandled_rejection", err: unknown): void;
}

export interface SanitizedLogError {
  name: string;
  status?: number;
  code?: string;
  summary: string;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const MAX_MSG_CHARS = 240;
const MAX_ERROR_SUMMARY_CHARS = 160;
const MAX_CRASH_STACK_CHARS = 1_500;
const MAX_META_BYTES = 2_048;
const MAX_META_DEPTH = 6;
const MAX_META_ARRAY = 32;
const MAX_META_KEYS = 32;
const MAX_META_STRING_CHARS = 300;
const MAX_QUEUE_LEN = 1_000;
const FLUSH_BATCH_SIZE = 32;
const FLUSH_INTERVAL_MS = 250;
const WRITE_ERROR_THROTTLE_MS = 60_000;
const SYSTEM_LOG_FILENAME = "system.jsonl";

const PROTECTED_PATH_SEGMENTS = new Set(["private", "user_drawer", "desk", "library"]);

const MEDIA_OR_DOC_EXT_RE =
  /\.(?:mp3|flac|wav|m4a|aac|ogg|opus|wma|mp4|mkv|mov|webm|avi|m4v|ts|jpg|jpeg|png|webp|gif|heic|heif|avif|bmp|pdf|epub|mobi|azw3|md|txt|doc|docx|sealed|zip|tar|gz)$/i;

const UUID_OR_HEX_RE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/i;

const SENSITIVE_META_KEY_RE =
  /(?:api[_-]?key|secret|pass(?:word|wd|phrase)?|authorization|cookie|credential|bearer|private[_-]?key|refresh[_-]?token|access[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|bot[_-]?token|device[_-]?key|ntfy[_-]?token|^token$)/i;

const NON_SECRET_TOKEN_COUNT_RE =
  /^(?:max|min|input|output|total|prompt|completion|cache(?:[_-]?read|[_-]?write)?|context|used|limit|budget|page|next[_-]?page|prev[_-]?page|continuation|cursor)[_-]?tokens?$/i;

const SAFE_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

const DEFAULT_FILE_LOGGER_CONFIG: RuntimeLoggerConfig = {
  enabled: true,
  fileLevel: "info",
  consoleLevel: "warn",
  logMaxFileMb: 4,
  logMaxFiles: 3,
};

function truncateChars(input: string, maxChars: number): string {
  const chars = Array.from(input);
  if (chars.length <= maxChars) return input;
  if (maxChars <= 1) return chars.slice(0, maxChars).join("");
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function normalizeSlashes(raw: string): string {
  return raw.replace(/\\/g, "/");
}

function trimTrailingSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

function isHighEntropySegment(seg: string): boolean {
  if (UUID_OR_HEX_RE.test(seg)) return true;
  if (seg.length < 16) return false;
  if (/^[A-Za-z0-9_-]+$/.test(seg) && /[A-Za-z]/.test(seg) && /\d/.test(seg)) {
    return true;
  }
  return false;
}

const realpathCache = new Map<string, string>();

function getDataDirCandidates(dataDir?: string): string[] {
  if (!dataDir?.trim()) return [];
  const raw = trimTrailingSlash(normalizeSlashes(dataDir.trim()));
  const resolved = trimTrailingSlash(normalizeSlashes(path.resolve(dataDir)));
  const out = new Set<string>([raw, resolved]);
  let real = realpathCache.get(resolved);
  if (real === undefined) {
    try {
      real = trimTrailingSlash(normalizeSlashes(fs.realpathSync(resolved)));
    } catch {
      real = "";
    }
    if (realpathCache.size > 32) realpathCache.clear();
    realpathCache.set(resolved, real);
  }
  if (real) out.add(real);
  // 优先匹配更长的路径（例如 macOS /private/var/folders/... 先于 /var/folders/...）
  return Array.from(out).filter(Boolean).sort((a, b) => b.length - a.length);
}

function collapseProtectedRemainder(rel: string): string | null {
  const trimmed = rel.replace(/^[\\/]+/, "");
  const first = trimmed.split(/[\\/]/)[0]?.toLowerCase() ?? "";
  if (PROTECTED_PATH_SEGMENTS.has(first)) {
    return `[${first}]`;
  }
  return null;
}

/**
 * 清洗单条路径（所有日志级别强制执行）：
 * - 先匹配 `<dataDir>`（含 `fs.realpathSync` 解析后的 macOS `/private/var/...` 真实路径），避免误伤临时目录；
 * - 命中 `private/`、`user_drawer/`、`desk/`、`library/` 时整段折叠为 `[private]` 等，绝不保留文件名；
 * - 其余 `<dataDir>` 前缀替换为 `<dataDir>`，用户主目录替换为 `~`。
 */
export function sanitizeLogPath(raw: string, dataDir?: string): string {
  if (!raw) return raw;
  let normalized = normalizeSlashes(raw.trim());
  if (normalized.toLowerCase().startsWith("file://")) {
    normalized = normalized.slice("file://".length);
    if (/^\/[A-Za-z]:\//.test(normalized)) {
      normalized = normalized.slice(1);
    }
  }
  const home = trimTrailingSlash(normalizeSlashes(os.homedir()));

  for (const dd of getDataDirCandidates(dataDir)) {
    if (normalized === dd) return "<dataDir>";
    if (normalized.startsWith(`${dd}/`)) {
      const rest = normalized.slice(dd.length + 1);
      const collapsed = collapseProtectedRemainder(rest);
      if (collapsed) return collapsed;
      return redactSecrets(`<dataDir>/${rest}`).text;
    }
  }

  // 兜底检查相对或绝对路径中的受保护目录段（如 private/secret-title.md、/any/user_drawer/note.md）
  const segMatch = /(?:^|\/)(private|user_drawer|desk|library)(?:\/|$)/i.exec(normalized);
  if (segMatch?.[1]) {
    return `[${segMatch[1].toLowerCase()}]`;
  }

  if (home) {
    if (normalized === home) return "~";
    if (normalized.startsWith(`${home}/`)) {
      return redactSecrets(`~/${normalized.slice(home.length + 1)}`).text;
    }
  }

  return redactSecrets(normalized).text;
}

/**
 * 清洗 URL（所有日志级别强制执行）：
 * - `file://` 直接委托 `sanitizeLogPath`（保留 `<dataDir>` 还原并折叠受保护目录）；
 * - `http/https/ws/wss/ftp` 剥离账号密码、query 参数与 hash 片段，保留 `origin + 清洗后的路径模板`。
 */
export function sanitizeLogUrl(raw: string, dataDir?: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  if (/^file:\/\//i.test(trimmed)) {
    return sanitizeLogPath(trimmed, dataDir);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    const stripped = trimmed.split(/[?#]/)[0] ?? "";
    return redactSecrets(sanitizeLogPath(stripped, dataDir)).text;
  }

  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";

  const origin = parsed.origin && parsed.origin !== "null" ? parsed.origin : `${parsed.protocol}//${parsed.host}`;
  const rawSegments = parsed.pathname.split("/");
  const outSegments: string[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i]!;
    if (!seg) continue;
    let decoded = seg;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      decoded = seg;
    }
    const lower = decoded.toLowerCase();
    if (PROTECTED_PATH_SEGMENTS.has(lower)) {
      outSegments.push(`[${lower}]`);
      break;
    }
    if (MEDIA_OR_DOC_EXT_RE.test(decoded)) {
      outSegments.push("[file]");
    } else if (isHighEntropySegment(decoded)) {
      outSegments.push(":id");
    } else {
      outSegments.push(seg);
    }
  }

  const sanitizedPath = outSegments.length > 0 ? `/${outSegments.join("/")}` : "/";
  return redactSecrets(`${origin}${sanitizedPath}`).text;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const PROTECTED_PATH_EXT_PATTERN =
  "mp3|flac|wav|m4a|aac|ogg|opus|wma|mp4|mkv|mov|webm|avi|m4v|ts|jpg|jpeg|png|webp|gif|heic|heif|avif|bmp|pdf|epub|mobi|azw3|md|txt|doc|docx|rtf|org|json|jsonl|yaml|yml|csv|bak|log|tmp|html|htm|xml|sql|sqlite|pages|xls|xlsx|ppt|pptx|sealed|zip|tar|gz|7z|rar";

const PROTECTED_REMAINDER_SOURCE = `(?:[^"'<>）)】、，。；:\\r\\n]{0,120}?\\.(?:${PROTECTED_PATH_EXT_PATTERN})(?=$|[\\s"'<>）)】、，。；:\\r\\n])|[^\\s"'<>）)】、，。；:\\r\\n]+)`;

function sanitizeEmbeddedPathsAndUrls(input: string, dataDir?: string): string {
  if (!input) return input;
  let out = input;

  // 1. 先替换内嵌 URL（覆盖 http/https/ws/wss/ftp/file），避免 query/文件名泄露
  out = out.replace(/(?:https?|wss?|ftp|file):\/\/[^\s"'<>）)】、，。；]+/gi, (match) => {
    return sanitizeLogUrl(match, dataDir);
  });

  // 2. 替换 dataDir 前缀（兼容 POSIX / 与 Windows \ 以及 macOS /private/var realpath）
  //    受保护子目录优先按有界懒匹配吞到常见文件扩展名结尾，防止带空格文件名半截脱敏
  for (const dd of getDataDirCandidates(dataDir)) {
    const pattern = escapeRegExp(dd).replace(/\//g, "[\\\\/]");
    const protectedRe = new RegExp(
      `${pattern}[\\\\/](private|user_drawer|desk|library)(?:[\\\\/]${PROTECTED_REMAINDER_SOURCE})?(?=$|[\\s"'<>）)】、，。；:\\r\\n])`,
      "gi",
    );
    out = out.replace(protectedRe, (_full, seg: string) => `[${seg.toLowerCase()}]`);

    const re = new RegExp(`${pattern}(?:[\\\\/]([^\\s"'<>）)】、，。；:]+))?`, "g");
    out = out.replace(re, (_full, rest?: string) => {
      if (!rest) return "<dataDir>";
      const collapsed = collapseProtectedRemainder(rest);
      if (collapsed) return collapsed;
      return `<dataDir>/${normalizeSlashes(rest)}`;
    });
  }

  // 3. 折叠文本中直接出现的相对或绝对受保护目录路径（兼容 POSIX /、Windows \ 与带空格文件名）
  const bareProtectedRe = new RegExp(
    `(?:(?:\\.{0,2}|~|[A-Za-z]:)[\\\\/])?(?:[^\\s"'<>）)】、，。；:\\/\\\\]+[\\\\/])*(private|user_drawer|desk|library)[\\\\/]${PROTECTED_REMAINDER_SOURCE}`,
    "gi",
  );
  out = out.replace(bareProtectedRe, (_full, seg: string) => `[${seg.toLowerCase()}]`);

  // 4. 替换用户主目录前缀
  const home = trimTrailingSlash(normalizeSlashes(os.homedir()));
  if (home) {
    const pattern = escapeRegExp(home).replace(/\//g, "[\\\\/]");
    const homeRe = new RegExp(`${pattern}(?=[\\\\/]|$|[\\s"'<>）)】、，。；:])`, "g");
    out = out.replace(homeRe, "~");
  }

  return out;
}

/**
 * 提取安全异常摘要（所有日志级别强制执行）：
 * - 仅保留 `name`、`status`、`code` 与极短摘要（≤ 160 字符）；
 * - 剥离换行、长引文、疑似 HTTP/JSON 响应体，并过 `redactSecrets` 与路径/URL 清洗。
 */
export function sanitizeLogError(err: unknown, dataDir?: string): SanitizedLogError {
  if (err === null || err === undefined) {
    return { name: "UnknownError", summary: "未知异常" };
  }

  let name = "Error";
  let status: number | undefined;
  let code: string | undefined;
  let rawMessage = "";

  if (err instanceof Error) {
    name = truncateChars((err.name || "Error").replace(/[\r\n]+/g, " ").trim(), 64) || "Error";
    rawMessage = err.message ?? "";
    const rec = err as unknown as Record<string, unknown>;
    const rawStatus =
      typeof rec.status === "number"
        ? rec.status
        : typeof rec.statusCode === "number"
          ? rec.statusCode
          : rec.response && typeof rec.response === "object"
            ? (rec.response as Record<string, unknown>).status
            : undefined;
    if (typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599) {
      status = rawStatus;
    }
    if (typeof rec.code === "string" && SAFE_CODE_RE.test(rec.code.trim())) {
      code = rec.code.trim();
    }
  } else if (typeof err === "object") {
    const rec = err as Record<string, unknown>;
    if (typeof rec.name === "string" && rec.name.trim()) {
      name = truncateChars(rec.name.replace(/[\r\n]+/g, " ").trim(), 64);
    }
    const rawStatus =
      typeof rec.status === "number"
        ? rec.status
        : typeof rec.statusCode === "number"
          ? rec.statusCode
          : undefined;
    if (typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599) {
      status = rawStatus;
    }
    if (typeof rec.code === "string" && SAFE_CODE_RE.test(rec.code.trim())) {
      code = rec.code.trim();
    }
    if (typeof rec.message === "string") {
      rawMessage = rec.message;
    } else {
      rawMessage = "非 Error 对象异常";
    }
  } else {
    name = typeof err === "string" ? "Error" : typeof err;
    rawMessage = typeof err === "string" ? err : String(err);
  }

  if (!code && status !== undefined) {
    code = `HTTP_${status}`;
  }

  let summary = rawMessage.slice(0, 4_096).replace(/[\r\n\t]+/g, " ");
  // 剥离 JSON / HTML 响应体与长引文，防止服务商报错把提示词/网页原文带进日志
  summary = summary.replace(/\{[\s\S]*\}/g, "[body]");
  summary = summary.replace(/\[[\s\S]{24,}\]/g, "[body]");
  summary = summary.replace(/<(!doctype|html|body|head)[\s\S]*/gi, "[html]");
  summary = summary.replace(/"[^"]{16,}"/g, '"[已省略]"');
  summary = summary.replace(/'[^']{16,}'/g, "'[已省略]'");
  summary = summary.replace(/“[^”]{12,}”/g, "“[已省略]”");
  summary = summary.replace(/`[^`]{16,}`/g, "`[已省略]`");
  summary = redactSecrets(summary).text;
  summary = sanitizeEmbeddedPathsAndUrls(summary, dataDir);
  summary = summary.replace(/\s+/g, " ").trim();
  if (!summary) {
    summary = status !== undefined ? `HTTP ${status}` : name;
  }
  summary = truncateChars(summary, MAX_ERROR_SUMMARY_CHARS);

  return {
    name,
    ...(status !== undefined ? { status } : {}),
    ...(code ? { code } : {}),
    summary,
  };
}

function sanitizeLogMessage(msg: string, dataDir?: string): string {
  const flattened = String(msg ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  const redacted = redactSecrets(flattened).text;
  const cleaned = sanitizeEmbeddedPathsAndUrls(redacted, dataDir);
  return truncateChars(cleaned, MAX_MSG_CHARS);
}

function sanitizeMetaString(raw: string, dataDir?: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^(?:https?|wss?|ftp|file):\/\/\S+$/i.test(trimmed)) {
    return truncateChars(sanitizeLogUrl(trimmed, dataDir), MAX_META_STRING_CHARS);
  }
  const normalized = normalizeSlashes(trimmed);
  const startsWithPathOrProtected =
    /^(?:\/|~\/|\.\.?\/|[A-Za-z]:\/)/.test(normalized) ||
    /^(?:private|user_drawer|desk|library)(?:\/|$)/i.test(normalized);
  if (startsWithPathOrProtected) {
    return truncateChars(sanitizeLogPath(trimmed, dataDir), MAX_META_STRING_CHARS);
  }
  const cleaned = sanitizeEmbeddedPathsAndUrls(
    redactSecrets(raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ")).text,
    dataDir,
  );
  return truncateChars(cleaned, MAX_META_STRING_CHARS);
}

function sanitizeMetaValue(value: unknown, dataDir: string | undefined, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "string") return sanitizeMetaString(value, dataDir);
  if (depth >= MAX_META_DEPTH) return "[max_depth]";
  if (value instanceof Error) return sanitizeLogError(value, dataDir);
  if (Array.isArray(value)) {
    const sliced = value.slice(0, MAX_META_ARRAY).map((item) => sanitizeMetaValue(item, dataDir, depth + 1));
    if (value.length > MAX_META_ARRAY) {
      sliced.push(`[+${value.length - MAX_META_ARRAY}]`);
    }
    return sliced;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of entries) {
      if (count >= MAX_META_KEYS) {
        out._truncated = true;
        break;
      }
      if (v === undefined) continue;
      if (
        !(typeof v === "number" && NON_SECRET_TOKEN_COUNT_RE.test(k)) &&
        !NON_SECRET_TOKEN_COUNT_RE.test(k) &&
        SENSITIVE_META_KEY_RE.test(k)
      ) {
        out[k] = "[已隐藏]";
      } else {
        out[k] = sanitizeMetaValue(v, dataDir, depth + 1);
      }
      count += 1;
    }
    return out;
  }
  return truncateChars(String(value), MAX_META_STRING_CHARS);
}

/**
 * 清洗结构化附加字段（所有日志级别强制执行）：
 * - 递归清洗字符串中的路径、URL 与凭证（含 `redactUnknownJson`）；
 * - 敏感字段键名对应字符串强制替换为 `[已隐藏]`；
 * - 严格将序列化后 UTF-8 体积封顶于 2 KiB。
 */
export function sanitizeLogMeta(
  meta: Record<string, unknown> | undefined,
  dataDir?: string,
): Record<string, unknown> | undefined {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  const walked = sanitizeMetaValue(meta, dataDir, 0);
  if (!walked || typeof walked !== "object" || Array.isArray(walked)) return undefined;
  const redacted = redactUnknownJson(walked as Record<string, unknown>).value;
  const keys = Object.keys(redacted);
  if (keys.length === 0) return undefined;

  let json = "";
  try {
    json = JSON.stringify(redacted);
  } catch {
    return { _truncated: true };
  }
  if (Buffer.byteLength(json, "utf8") <= MAX_META_BYTES) {
    return redacted;
  }

  // 超 2 KiB 时优先按序列化体积从大到小裁剪键值，保证返回对象严格 ≤ 2 KiB
  const working: Record<string, unknown> = { ...redacted, _truncated: true };
  const rankedKeys = Object.keys(working)
    .filter((k) => k !== "_truncated")
    .map((k) => ({ k, size: Buffer.byteLength(JSON.stringify(working[k]) ?? "", "utf8") }))
    .sort((a, b) => b.size - a.size);

  for (const { k } of rankedKeys) {
    const val = working[k];
    if (typeof val === "string" && val.length > 64) {
      working[k] = truncateChars(val, 64);
      if (Buffer.byteLength(JSON.stringify(working), "utf8") <= MAX_META_BYTES) {
        return working;
      }
    }
    delete working[k];
    if (Buffer.byteLength(JSON.stringify(working), "utf8") <= MAX_META_BYTES) {
      return working;
    }
  }
  return { _truncated: true };
}

function sanitizeOptionalId(raw: unknown, maxChars = 96): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return truncateChars(redactSecrets(trimmed).text, maxChars);
}

function buildSanitizedEntry(
  input: LogInput,
  opts: { pid: number; nowMs: number; dataDir?: string },
): SystemLogEntry {
  const turnId = sanitizeOptionalId(input.turnId, 96);
  const sessionId = sanitizeOptionalId(input.sessionId, 96);
  const jobId = sanitizeOptionalId(input.jobId, 96);
  let code: string | undefined;
  if (typeof input.code === "string") {
    const trimmedCode = input.code.trim();
    if (SAFE_CODE_RE.test(trimmedCode)) {
      code = detectSecrets(trimmedCode).length > 0 ? "REDACTED" : trimmedCode;
    }
  }
  const durationMs =
    typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs >= 0
      ? Math.round(input.durationMs)
      : undefined;
  const meta = sanitizeLogMeta(input.meta, opts.dataDir);
  return {
    ts: opts.nowMs,
    pid: opts.pid,
    level: input.level,
    module: input.module,
    event: truncateChars(String(input.event || "unknown").trim(), 96),
    msg: sanitizeLogMessage(input.msg, opts.dataDir),
    ...(turnId ? { turnId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(jobId ? { jobId } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(code ? { code } : {}),
    ...(meta ? { meta } : {}),
  };
}

function formatStderrLine(entry: SystemLogEntry): string {
  const tag = `[psyber][${entry.level}][${entry.module}]`;
  const codePart = entry.code ? ` (${entry.code})` : "";
  const durPart = entry.durationMs !== undefined ? ` ${entry.durationMs}ms` : "";
  return `${tag} ${entry.event}${codePart}${durPart}: ${entry.msg}\n`;
}

function sanitizeCrashStack(
  err: unknown,
  sanitizedErr: SanitizedLogError,
  dataDir?: string,
): string | undefined {
  if (!(err instanceof Error)) return undefined;
  const header = `${sanitizedErr.name}: ${sanitizedErr.summary}`;
  if (!err.stack) return truncateChars(header, MAX_CRASH_STACK_CHARS);
  const frameMatch = /^[ \t]+at\s/m.exec(err.stack);
  if (!frameMatch) return truncateChars(header, MAX_CRASH_STACK_CHARS);
  const framesRaw = err.stack.slice(frameMatch.index);
  const cleanedFrames = sanitizeEmbeddedPathsAndUrls(redactSecrets(framesRaw).text, dataDir);
  return truncateChars(`${header}\n${cleanedFrames}`, MAX_CRASH_STACK_CHARS);
}

function buildCrashEntry(
  event: "process.uncaught_exception" | "process.unhandled_rejection",
  err: unknown,
  opts: { dataDir?: string | null; pid: number; nowMs: number },
): SystemLogEntry {
  const dataDir = opts.dataDir ?? undefined;
  const sanitizedErr = sanitizeLogError(err, dataDir);
  const stack = sanitizeCrashStack(err, sanitizedErr, dataDir);
  const msg =
    event === "process.uncaught_exception"
      ? `进程发生未捕获异常（${sanitizedErr.code ?? sanitizedErr.name}）`
      : `进程发生未处理的 Promise 拒绝（${sanitizedErr.code ?? sanitizedErr.name}）`;
  const meta: Record<string, unknown> = {
    error: sanitizedErr,
    ...(stack ? { stack } : {}),
  };
  // 崩溃现场单独保留 stack 至 1500 字符（不被普通 2 KiB meta 字符串截断到 300 字符）
  const baseEntry = buildSanitizedEntry(
    {
      level: "error",
      module: "process",
      event,
      msg,
      code: sanitizedErr.code ?? sanitizedErr.name,
    },
    { pid: opts.pid, nowMs: opts.nowMs, dataDir },
  );
  return {
    ...baseEntry,
    meta,
  };
}

/**
 * 同步写出崩溃日志（豁免 `diagnostics.enabled = false` 开关）：
 * - 始终向 `stderr` 输出（严禁触碰 `stdout`）；
 * - 若 `dataDir` 已解析，则同步追加 `<dataDir>/logs/system.jsonl`（纯 O_APPEND，不执行轮转，绝不抛错）。
 */
export function writeCrashLogSync(
  dataDir: string | null,
  event: "process.uncaught_exception" | "process.unhandled_rejection",
  err: unknown,
  nowMs: number,
  opts?: { pid?: number; stderr?: (chunk: string) => void },
): SystemLogEntry {
  const pid = opts?.pid ?? process.pid;
  const stderr = opts?.stderr ?? ((chunk: string) => process.stderr.write(chunk));
  const entry = buildCrashEntry(event, err, { dataDir, pid, nowMs });

  try {
    stderr(formatStderrLine(entry));
  } catch {
    // 忽略 stderr 自身异常
  }

  if (dataDir) {
    try {
      const logPath = path.join(dataDir, "logs", SYSTEM_LOG_FILENAME);
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf8");
    } catch {
      // 崩溃收尾绝不抛二次异常
    }
  }
  return entry;
}

/**
 * 进程三阶段崩溃上报器（Stage 0: 仅 stderr -> Stage 1a: 绑定 dataDir -> Stage 1b: 绑定 RuntimeLogger）。
 */
export class ProcessCrashReporter {
  private dataDir: string | null;
  private logger: RuntimeLogger | null;
  private readonly clock: Clock;
  private readonly stderr?: (chunk: string) => void;
  private uncaughtExceptions = 0;
  private unhandledRejections = 0;

  constructor(opts?: {
    dataDir?: string | null;
    logger?: RuntimeLogger | null;
    clock?: Clock;
    stderr?: (chunk: string) => void;
  }) {
    this.dataDir = opts?.dataDir ?? null;
    this.logger = opts?.logger ?? null;
    this.clock = opts?.clock ?? new SystemClock();
    this.stderr = opts?.stderr;
  }

  setDataDir(dataDir: string): void {
    this.dataDir = dataDir;
  }

  setLogger(logger: RuntimeLogger): void {
    this.logger = logger;
  }

  report(
    event: "process.uncaught_exception" | "process.unhandled_rejection",
    err: unknown,
  ): void {
    if (event === "process.uncaught_exception") this.uncaughtExceptions += 1;
    else this.unhandledRejections += 1;
    if (this.logger?.logCrash) {
      this.logger.logCrash(event, err);
      return;
    }
    writeCrashLogSync(this.dataDir, event, err, this.clock.now(), {
      stderr: this.stderr,
    });
  }

  getCounts(): { uncaughtExceptions: number; unhandledRejections: number } {
    return {
      uncaughtExceptions: this.uncaughtExceptions,
      unhandledRejections: this.unhandledRejections,
    };
  }
}

/** 模块级默认无操作日志器（零磁盘 I/O、零终端输出） */
export class NoopLogger implements RuntimeLogger {
  debug(_module: LogModule, _event: string, _msg: string, _extra?: LogExtra): void {}
  info(_module: LogModule, _event: string, _msg: string, _extra?: LogExtra): void {}
  warn(_module: LogModule, _event: string, _msg: string, _extra?: LogExtra): void {}
  error(_module: LogModule, _event: string, _msg: string, _extra?: LogExtra): void {}
  log(_input: LogInput): void {}
  flushSync(): void {}
  close(): void {}
  getStats(): RuntimeLoggerStats {
    return { droppedLogCount: 0, writeErrors: 0 };
  }
}

export const noopLogger = new NoopLogger();

/** 单元测试用内存日志收集器（零磁盘 I/O，完整执行白名单脱敏与清洗） */
export class MemoryLogger implements RuntimeLogger {
  private readonly clock: Clock;
  private readonly dataDir?: string;
  private readonly pid: number;
  private config: RuntimeLoggerConfig;
  private readonly entries: SystemLogEntry[] = [];

  constructor(opts?: {
    clock?: Clock;
    dataDir?: string;
    pid?: number;
    config?: Partial<RuntimeLoggerConfig>;
  }) {
    this.clock = opts?.clock ?? new SystemClock();
    this.dataDir = opts?.dataDir;
    this.pid = opts?.pid ?? process.pid;
    this.config = {
      enabled: opts?.config?.enabled ?? true,
      fileLevel: opts?.config?.fileLevel ?? "debug",
      consoleLevel: opts?.config?.consoleLevel ?? "warn",
      logMaxFileMb: opts?.config?.logMaxFileMb ?? 4,
      logMaxFiles: opts?.config?.logMaxFiles ?? 3,
    };
  }

  updateConfig(config: Partial<RuntimeLoggerConfig>): void {
    this.config = { ...this.config, ...config };
  }

  debug(module: LogModule, event: string, msg: string, extra?: LogExtra): void {
    this.log({ level: "debug", module, event, msg, ...(extra ?? {}) });
  }

  info(module: LogModule, event: string, msg: string, extra?: LogExtra): void {
    this.log({ level: "info", module, event, msg, ...(extra ?? {}) });
  }

  warn(module: LogModule, event: string, msg: string, extra?: LogExtra): void {
    this.log({ level: "warn", module, event, msg, ...(extra ?? {}) });
  }

  error(module: LogModule, event: string, msg: string, extra?: LogExtra): void {
    this.log({ level: "error", module, event, msg, ...(extra ?? {}) });
  }

  log(input: LogInput): void {
    if (!this.config.enabled) return;
    if (LEVEL_RANK[input.level] < LEVEL_RANK[this.config.fileLevel]) return;
    const entry = buildSanitizedEntry(input, {
      pid: this.pid,
      nowMs: this.clock.now(),
      dataDir: this.dataDir,
    });
    this.entries.push(entry);
  }

  logCrash(event: "process.uncaught_exception" | "process.unhandled_rejection", err: unknown): void {
    this.entries.push(
      buildCrashEntry(event, err, {
        dataDir: this.dataDir,
        pid: this.pid,
        nowMs: this.clock.now(),
      }),
    );
  }

  getEntries(): SystemLogEntry[] {
    return [...this.entries];
  }

  clear(): void {
    this.entries.length = 0;
  }

  flushSync(): void {}
  close(): void {}
  getStats(): RuntimeLoggerStats {
    return { droppedLogCount: 0, writeErrors: 0 };
  }
}

interface QueuedLine {
  level: LogLevel;
  line: string;
}

export interface FileRuntimeLoggerOptions {
  dataDir: string;
  clock: Clock;
  config?: Partial<RuntimeLoggerConfig>;
  /** 仅常驻主服务设为 true 执行原子轮转；附属 CLI 进程必须设为 false（纯 O_APPEND） */
  rotateEnabled: boolean;
  pid?: number;
  /** 默认直接写入 process.stderr.write（严禁使用 stdout） */
  stderr?: (chunk: string) => void;
}

/**
 * 生产级 JSONL 运行日志器：
 * - 全部终端回显强制走 `stderr`（保护 `mcp_stdio.ts` JSON-RPC 2.0 `stdout` 通道）；
 * - `debug`/`info`/`warn` 内存队列异步批写（250ms 或满 32 条，上限 1000 条溢出丢旧低级条目）；
 * - `error`、`flushSync()`、`close()` 与崩溃记录同步落盘；
 * - 单写者轮转：仅 `rotateEnabled: true` 时执行 `system.jsonl` → `.1` → `.2` 原子轮转；
 * - 磁盘故障静默降级并 60s 节流告警至 `stderr`，绝不阻塞主业务。
 */
export class FileRuntimeLogger implements RuntimeLogger {
  private readonly dataDir: string;
  private readonly logPath: string;
  private readonly clock: Clock;
  private readonly rotateEnabled: boolean;
  private readonly pid: number;
  private readonly stderrWriter: (chunk: string) => void;
  private config: RuntimeLoggerConfig;
  private queue: QueuedLine[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private asyncWriteInFlight = false;
  private dirEnsured = false;
  private droppedLogCount = 0;
  private writeErrors = 0;
  private lastWriteErrStderrMs = -Infinity;
  private closed = false;

  constructor(opts: FileRuntimeLoggerOptions) {
    this.dataDir = opts.dataDir;
    this.logPath = path.join(opts.dataDir, "logs", SYSTEM_LOG_FILENAME);
    this.clock = opts.clock;
    this.rotateEnabled = opts.rotateEnabled;
    this.pid = opts.pid ?? process.pid;
    this.stderrWriter = opts.stderr ?? ((chunk: string) => process.stderr.write(chunk));
    this.config = {
      enabled: opts.config?.enabled ?? DEFAULT_FILE_LOGGER_CONFIG.enabled,
      fileLevel: opts.config?.fileLevel ?? DEFAULT_FILE_LOGGER_CONFIG.fileLevel,
      consoleLevel: opts.config?.consoleLevel ?? DEFAULT_FILE_LOGGER_CONFIG.consoleLevel,
      logMaxFileMb: clampInt(opts.config?.logMaxFileMb, DEFAULT_FILE_LOGGER_CONFIG.logMaxFileMb, 1, 20),
      logMaxFiles: clampInt(opts.config?.logMaxFiles, DEFAULT_FILE_LOGGER_CONFIG.logMaxFiles, 1, 10),
    };
  }

  updateConfig(config: Partial<RuntimeLoggerConfig>): void {
    this.config = {
      enabled: typeof config.enabled === "boolean" ? config.enabled : this.config.enabled,
      fileLevel: config.fileLevel ?? this.config.fileLevel,
      consoleLevel: config.consoleLevel ?? this.config.consoleLevel,
      logMaxFileMb: clampInt(config.logMaxFileMb, this.config.logMaxFileMb, 1, 20),
      logMaxFiles: clampInt(config.logMaxFiles, this.config.logMaxFiles, 1, 10),
    };
  }

  debug(module: LogModule, event: string, msg: string, extra?: LogExtra): void {
    this.log({ level: "debug", module, event, msg, ...(extra ?? {}) });
  }

  info(module: LogModule, event: string, msg: string, extra?: LogExtra): void {
    this.log({ level: "info", module, event, msg, ...(extra ?? {}) });
  }

  warn(module: LogModule, event: string, msg: string, extra?: LogExtra): void {
    this.log({ level: "warn", module, event, msg, ...(extra ?? {}) });
  }

  error(module: LogModule, event: string, msg: string, extra?: LogExtra): void {
    this.log({ level: "error", module, event, msg, ...(extra ?? {}) });
  }

  log(input: LogInput): void {
    if (this.closed || !this.config.enabled) return;
    const rank = LEVEL_RANK[input.level];
    const shouldConsole = rank >= LEVEL_RANK[this.config.consoleLevel];
    const shouldFile = rank >= LEVEL_RANK[this.config.fileLevel];
    if (!shouldConsole && !shouldFile) return;

    const entry = buildSanitizedEntry(input, {
      pid: this.pid,
      nowMs: this.clock.now(),
      dataDir: this.dataDir,
    });

    if (shouldConsole) {
      this.safeStderrWrite(formatStderrLine(entry));
    }

    if (!shouldFile) return;

    const line = `${JSON.stringify(entry)}\n`;
    if (input.level === "error") {
      // error 直接连同当前队列同步落盘，不经 enqueue() 以免误驱逐已入队的 debug/info
      this.flushSync(line);
      return;
    }

    this.enqueue(input.level, line);
    if (this.queue.length >= FLUSH_BATCH_SIZE) {
      this.scheduleAsyncFlush();
    } else {
      this.ensureFlushTimer();
    }
  }

  logCrash(event: "process.uncaught_exception" | "process.unhandled_rejection", err: unknown): void {
    const entry = buildCrashEntry(event, err, {
      dataDir: this.dataDir,
      pid: this.pid,
      nowMs: this.clock.now(),
    });
    this.safeStderrWrite(formatStderrLine(entry));
    // 先把内存队列连同崩溃现场一并同步落盘（豁免 enabled = false 与级别过滤）
    this.flushSync(`${JSON.stringify(entry)}\n`);
  }

  flushSync(extraLine?: string): void {
    this.clearFlushTimer();
    if (this.queue.length === 0 && !extraLine) return;
    const batch = this.queue.splice(0, this.queue.length);
    const payload = batch.map((q) => q.line).join("") + (extraLine ?? "");
    try {
      this.ensureLogDirSync();
      // 若有异步 appendFile 正在飞行中，跳过本次轮转避免改名竞态，仅安全 O_APPEND
      if (this.rotateEnabled && !this.asyncWriteInFlight) {
        this.rotateIfNeededSync(Buffer.byteLength(payload, "utf8"));
      }
      fs.appendFileSync(this.logPath, payload, "utf8");
    } catch (err) {
      this.dirEnsured = false;
      this.handleWriteFailure(err);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearFlushTimer();
    this.flushSync();
  }

  getStats(): RuntimeLoggerStats {
    return {
      droppedLogCount: this.droppedLogCount,
      writeErrors: this.writeErrors,
    };
  }

  private enqueue(level: LogLevel, line: string): void {
    if (this.queue.length >= MAX_QUEUE_LEN) {
      // 优先丢弃最旧的 debug/info，若队列全为 warn/error 则丢弃最旧条目
      let dropIdx = this.queue.findIndex((q) => q.level === "debug" || q.level === "info");
      if (dropIdx < 0) dropIdx = 0;
      this.queue.splice(dropIdx, 1);
      this.droppedLogCount += 1;
    }
    this.queue.push({ level, line });
  }

  private ensureLogDirSync(): void {
    if (this.dirEnsured) return;
    fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
    this.dirEnsured = true;
  }

  private ensureFlushTimer(): void {
    if (this.flushTimer !== null || this.closed) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.scheduleAsyncFlush();
    }, FLUSH_INTERVAL_MS);
    this.flushTimer.unref?.();
  }

  private clearFlushTimer(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private scheduleAsyncFlush(): void {
    this.clearFlushTimer();
    if (this.asyncWriteInFlight || this.closed || this.queue.length === 0) return;
    void this.flushAsyncLoop();
  }

  private async flushAsyncLoop(): Promise<void> {
    this.asyncWriteInFlight = true;
    try {
      while (!this.closed && this.queue.length > 0) {
        const batch = this.queue.splice(0, this.queue.length);
        const payload = batch.map((q) => q.line).join("");
        try {
          this.ensureLogDirSync();
          // 同步完成检查与原子轮转后再异步追加，杜绝 sync/async 并发 rename 竞态
          if (this.rotateEnabled) {
            this.rotateIfNeededSync(Buffer.byteLength(payload, "utf8"));
          }
          await fsp.appendFile(this.logPath, payload, "utf8");
        } catch (err) {
          this.dirEnsured = false;
          this.handleWriteFailure(err);
          break;
        }
      }
    } finally {
      this.asyncWriteInFlight = false;
      if (!this.closed && this.queue.length > 0) {
        this.ensureFlushTimer();
      }
    }
  }

  private renameReplaceSync(src: string, dst: string): void {
    try {
      fs.renameSync(src, dst);
    } catch {
      // 兼容不支持 POSIX 原子覆盖rename的目标文件系统（如部分 Windows 场景）
      try {
        fs.rmSync(dst, { force: true });
        fs.renameSync(src, dst);
      } catch {
        // ignore
      }
    }
  }

  private pruneExcessRotatedFilesSync(maxFiles: number): void {
    const dir = path.dirname(this.logPath);
    const prefix = `${SYSTEM_LOG_FILENAME}.`;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.startsWith(prefix)) continue;
        const suffix = name.slice(prefix.length);
        if (!/^\d+$/.test(suffix)) continue;
        const idx = Number(suffix);
        if (Number.isInteger(idx) && idx >= maxFiles) {
          try {
            fs.rmSync(path.join(dir, name), { force: true });
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }

  private rotateIfNeededSync(incomingBytes: number): void {
    const maxBytes = this.config.logMaxFileMb * 1024 * 1024;
    let size = 0;
    try {
      size = fs.statSync(this.logPath).size;
    } catch {
      return;
    }
    const maxFiles = this.config.logMaxFiles;
    if (size === 0 || size + incomingBytes <= maxBytes) return;

    if (maxFiles <= 1) {
      try {
        fs.rmSync(this.logPath, { force: true });
      } catch {
        // ignore
      }
      this.pruneExcessRotatedFilesSync(maxFiles);
      return;
    }

    for (let i = maxFiles - 2; i >= 1; i--) {
      const src = `${this.logPath}.${i}`;
      const dst = `${this.logPath}.${i + 1}`;
      if (fs.existsSync(src)) {
        this.renameReplaceSync(src, dst);
      }
    }
    this.renameReplaceSync(this.logPath, `${this.logPath}.1`);
    this.pruneExcessRotatedFilesSync(maxFiles);
  }

  private safeStderrWrite(chunk: string): void {
    try {
      this.stderrWriter(chunk);
    } catch {
      // 忽略 stderr 自身异常
    }
  }

  private handleWriteFailure(err: unknown): void {
    this.writeErrors += 1;
    const nowMs = this.clock.now();
    if (nowMs - this.lastWriteErrStderrMs >= WRITE_ERROR_THROTTLE_MS) {
      this.lastWriteErrStderrMs = nowMs;
      const sanitized = sanitizeLogError(err, this.dataDir);
      this.safeStderrWrite(
        `[psyber][warn][boot] logger.write_failed (${sanitized.code ?? sanitized.name}): 运行日志写盘失败，已静默降级\n`,
      );
    }
  }
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(val)));
}
