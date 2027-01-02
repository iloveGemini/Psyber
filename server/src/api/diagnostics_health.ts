import fs from "node:fs";
import path from "node:path";
import { detectSecrets } from "../core/redact.ts";
import type {
  JobSummaryItem,
  LlmSummary,
  NotificationSummary,
  ToolSummaryItem,
  TurnLatencySummary,
  UpstreamSummaryItem,
} from "../core/telemetry.ts";

const MS_PER_HOUR = 3_600_000;
const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

export type HealthStatus = "ok" | "warn" | "error";

export interface HealthCheckItem {
  id:
    | "process_memory"
    | "sqlite_wal"
    | "memory_cursors"
    | "vector_index"
    | "llm_and_cache"
    | "backups"
    | "mcp_and_tools"
    | "notifications";
  label: string;
  status: HealthStatus;
  summary: string;
  hint: string;
}

export interface ProcessSnapshot {
  uptimeSec: number;
  pid: number;
  rssBytes: number;
  heapUsedBytes: number;
  eventLoopLagP95Ms: number;
  uncaughtExceptions: number;
  unhandledRejections: number;
  droppedLogCount: number;
  telemetryWriteErrors: number;
}

export interface StorageSnapshot {
  sqliteBytes: number;
  walBytes: number;
  eventsCount: number;
  mediaBytes: number;
  mediaAssetCount: number;
  logsBytes: number;
  lastLocalBackupAt: number | null;
  lastLocalBackupStatus: "ok" | "failed" | "none";
  lastCloudBackupAt: number | null;
  lastCloudBackupStatus: "ok" | "failed" | "none";
  consecutiveBackupFailures: number;
  memoryGitDirty: boolean;
  memoryGitIndexLock: boolean;
}

export interface CursorLagItem {
  lagItems: number;
  lagHours: number;
  lastUpdatedAt: number | null;
}

export interface MemoryDiagnosticsSnapshot {
  activeCardsCount: number;
  eligibleCardsCount: number;
  vectorCoveredCount: number;
  vectorCoverageRate: number;
  frontmatterErrorCount: number;
  disputedCardsCount: number;
  embeddingConfigured: boolean;
  cursorLag: {
    daily_wrapup: CursorLagItem;
    bedtime: CursorLagItem;
    reflect_daily: CursorLagItem;
    reflect_weekly: CursorLagItem;
  };
  downgrades24h: {
    embeddingDegraded: number;
    decisionErrors: number;
    radarSkips: number;
    unexpectedCacheMisses: number;
  };
}

export interface McpDiagnosticsEntry {
  id: string;
  enabled: boolean;
  status: "connected" | "degraded" | "disabled";
  restartCount: number;
}

export interface ConnectionsSnapshot {
  sseOnlineTotal: number;
  sseForeground: number;
  sseBackground: number;
  syncResetCount: number;
  mcpServers: McpDiagnosticsEntry[];
  cowatchActive: boolean;
  cowatchRecoveries: number;
}

export interface DiagnosticsSummary {
  generatedAt: number;
  rangeDays: number;
  overallStatus: HealthStatus;
  checks: HealthCheckItem[];
  process: ProcessSnapshot;
  storage: StorageSnapshot;
  memory: MemoryDiagnosticsSnapshot;
  llm: LlmSummary;
  turnLatency: TurnLatencySummary;
  jobs: JobSummaryItem[];
  tools: ToolSummaryItem[];
  notifications: NotificationSummary;
  upstream: UpstreamSummaryItem[];
  connections: ConnectionsSnapshot;
}

/** 终态导出脱敏门禁拦截错误（严禁携带任何命中原文） */
export class DiagnosticsRedactionError extends Error {
  readonly code = "DIAGNOSTICS_REDACTION_FAILED";
  readonly hitKinds: string[];

  constructor(hitKinds: string[]) {
    super(`导出诊断包未通过安全自检（命中类别：${hitKinds.join("、")}），已拒绝导出`);
    this.name = "DiagnosticsRedactionError";
    this.hitKinds = hitKinds;
  }
}

/** 轻量事件循环卡顿采样器：1s 周期、60 样本环形数组，unref() 绝不阻塞进程退出 */
export class EventLoopLagMonitor {
  private readonly samples: number[] = [];
  private readonly maxSamples = 60;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTickAt: number;
  private disposed = false;

  constructor(intervalMs = 1_000) {
    this.lastTickAt = performance.now();
    this.timer = setInterval(() => {
      const now = performance.now();
      const lagMs = Math.max(0, now - this.lastTickAt - intervalMs);
      this.lastTickAt = now;
      this.pushSample(lagMs);
    }, intervalMs);
    this.timer.unref?.();
  }

  private pushSample(ms: number): void {
    const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
    if (this.samples.length >= this.maxSamples) {
      this.samples.shift();
    }
    this.samples.push(safe);
  }

  recordSampleForTest(ms: number): void {
    this.pushSample(ms);
  }

  getP95Ms(): number {
    if (this.samples.length === 0) return 0;
    const sorted = [...this.samples].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
    return Math.round(sorted[idx]!);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeSlashes(raw: string): string {
  return raw.replace(/\\/g, "/");
}

function trimTrailingSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

function getDataDirCandidates(dataDir?: string): string[] {
  if (!dataDir?.trim()) return [];
  const raw = trimTrailingSlash(normalizeSlashes(dataDir.trim()));
  const resolved = trimTrailingSlash(normalizeSlashes(path.resolve(dataDir)));
  const set = new Set<string>([raw, resolved]);
  try {
    const real = trimTrailingSlash(normalizeSlashes(fs.realpathSync(resolved)));
    if (real) set.add(real);
  } catch {
    // 目录不存在或无权限时忽略 realpath 变体
  }
  return Array.from(set).filter(Boolean).sort((a, b) => b.length - a.length);
}

/**
 * 共享终态导出脱敏门禁（HTTP POST /api/v1/diagnostics/export 与 CLI diag.ts --export 共用）：
 * - 调用 detectSecrets(jsonText) 扫描明文凭证；
 * - 扫描未折叠的 `<dataDir>/private`、`<dataDir>/user_drawer`（含 realpath 与 Windows 反斜杠）
 *   以及裸 `private/<name>`、`user_drawer/<name>` 路径片段；
 * - 不误伤占位符 `[private]` / `[user_drawer]` 及与 dataDir 无关的 macOS 系统路径 `/private/var/...` / `/private/tmp/...` / `/private/etc/...`；
 * - 返回值仅含命中的规则类别名，绝不含任何原文或真实路径。
 */
export function assertExportBundleSafe(
  jsonText: string,
  dataDir?: string,
): { ok: true } | { ok: false; hitKinds: string[] } {
  const hits = new Set<string>();

  for (const m of detectSecrets(jsonText)) {
    hits.add(`secret:${m.ruleId}`);
  }

  // 仅在导出终态门禁拦截裸 "Bearer <token>"（不改动通用 redact.ts，以免误伤日常聊天/记忆）
  const bareBearerRe = /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})/gi;
  let bm: RegExpExecArray | null;
  while ((bm = bareBearerRe.exec(jsonText)) !== null) {
    const token = bm[1]!;
    if (
      /^(?:your|my|example|sample|dummy|test|demo|placeholder|changeme|replace[_-]?me|redacted|hidden|masked)[_-]/i.test(
        token,
      ) ||
      /^(?:example|sample|dummy|placeholder|changeme|redacted|hidden|masked|token|bearer)[_-]*(?:here|value|placeholder|example)?$/i.test(
        token,
      ) ||
      /^(.)\1+$/.test(token)
    ) {
      continue;
    }
    hits.add("secret:bare_bearer_token");
    break;
  }

  for (const candidate of getDataDirCandidates(dataDir)) {
    const escaped = escapeRegExp(candidate).replace(/\//g, "(?:\\\\\\\\|\\\\|\\/)");
    const re = new RegExp(`${escaped}(?:\\\\\\\\|\\\\|\\/)(private|user_drawer)(?=$|[\\\\/\\]"'\\s,;})])`, "gi");
    let m: RegExpExecArray | null;
    while ((m = re.exec(jsonText)) !== null) {
      hits.add(`unredacted_path:data_dir_${m[1]!.toLowerCase()}`);
    }
  }

  // 检测 JSON 序列化文本中的裸 private/... 或 user_drawer/... 路径片段（兼容 POSIX / 与 JSON 转义 \\）
  const bareDrawerRe = /(?<![A-Za-z0-9_])user_drawer(?:\\\\\\\\|\\\\|\\|\/)[^\]"'\\\s,;})]+/gi;
  if (bareDrawerRe.test(jsonText)) {
    hits.add("unredacted_path:user_drawer");
  }

  const barePrivateRe = /(?<![A-Za-z0-9_])private(?:\\\\\\\\|\\\\|\\|\/)([^\]"'\\/\s,;})]+)/gi;
  let pm: RegExpExecArray | null;
  while ((pm = barePrivateRe.exec(jsonText)) !== null) {
    const nextSeg = pm[1]!.toLowerCase();
    const startIdx = pm.index;
    const prevChar = startIdx > 0 ? jsonText[startIdx - 1] : "";
    const prevBeforeSlash = startIdx > 1 ? jsonText[startIdx - 2] : "";
    const isRootMacSystemPrefix =
      prevChar === "/" &&
      (prevBeforeSlash === "" || /[\s"'(\[:=;,>]/.test(prevBeforeSlash)) &&
      (nextSeg === "var" || nextSeg === "tmp" || nextSeg === "etc");
    // 仅跳过根级 macOS 系统目录前缀 /private/var/...、/private/tmp/...、/private/etc/...（前提是未命中上方 dataDir 规则）
    if (isRootMacSystemPrefix) {
      continue;
    }
    hits.add("unredacted_path:private");
    break;
  }

  if (hits.size > 0) {
    return { ok: false, hitKinds: Array.from(hits).sort() };
  }
  return { ok: true };
}

export interface HealthEvaluationInput {
  process: Pick<ProcessSnapshot, "rssBytes" | "eventLoopLagP95Ms" | "uncaughtExceptions" | "uptimeSec">;
  storage: Pick<
    StorageSnapshot,
    | "walBytes"
    | "lastLocalBackupAt"
    | "lastCloudBackupStatus"
    | "consecutiveBackupFailures"
  >;
  memory: {
    embeddingConfigured: boolean;
    vectorCoverageRate: number;
    embeddingDegraded24h: number;
    maxCursorLagHours: number;
    tidyConsecutiveFailures: number;
    exemptCursorsReason: "departed" | "memory_mcp" | null;
  };
  llm24h: {
    mainCalls: number;
    mainErrorRate: number;
    fallbackCount: number;
    unexpectedCacheMisses: number;
  };
  cloudBackupEnabled: boolean;
  mcpServers: McpDiagnosticsEntry[];
  tools24h: ToolSummaryItem[];
  notifications24h: NotificationSummary;
  nowMs: number;
}

/**
 * Spec 15 §4 确定性健康评级纯函数（红 / 黄 / 绿）：
 * 每项均返回一句话白话结论与可执行排查方向，供 HTTP API、CLI 与单元测试共用。
 */
export function evaluateHealthChecks(input: HealthEvaluationInput): HealthCheckItem[] {
  const checks: HealthCheckItem[] = [];

  // 1. 进程与内存
  {
    const { rssBytes, eventLoopLagP95Ms, uncaughtExceptions } = input.process;
    const rssGib = (rssBytes / GIB).toFixed(2);
    if (uncaughtExceptions > 0 || rssBytes >= 2 * GIB) {
      checks.push({
        id: "process_memory",
        label: "进程与内存",
        status: "error",
        summary:
          uncaughtExceptions > 0
            ? `出现 ${uncaughtExceptions} 次未捕获异常，内存 ${rssGib} GiB`
            : `常驻内存已达 ${rssGib} GiB（≥ 2 GiB）`,
        hint: "检查伴看长跑或外部子进程是否泄漏，查看崩溃日志并在必要时重启服务",
      });
    } else if (rssBytes >= GIB || eventLoopLagP95Ms >= 250) {
      checks.push({
        id: "process_memory",
        label: "进程与内存",
        status: "warn",
        summary: `内存 ${rssGib} GiB，事件循环延迟 P95 ${eventLoopLagP95Ms}ms`,
        hint: "检查伴看长跑或外部子进程负载，留意是否持续上涨",
      });
    } else {
      checks.push({
        id: "process_memory",
        label: "进程与内存",
        status: "ok",
        summary: `内存 ${rssGib} GiB，延迟 P95 ${eventLoopLagP95Ms}ms`,
        hint: "运行平稳",
      });
    }
  }

  // 2. SQLite WAL
  {
    const walMib = (input.storage.walBytes / MIB).toFixed(1);
    if (input.storage.walBytes >= 256 * MIB) {
      checks.push({
        id: "sqlite_wal",
        label: "SQLite WAL",
        status: "error",
        summary: `WAL 文件已膨胀至 ${walMib} MiB（≥ 256 MiB）`,
        hint: "可能存在长读事务阻碍 WAL 合并，建议检查卡住的查询或重启服务",
      });
    } else if (input.storage.walBytes >= 64 * MIB) {
      checks.push({
        id: "sqlite_wal",
        label: "SQLite WAL",
        status: "warn",
        summary: `WAL 文件偏大：${walMib} MiB（≥ 64 MiB）`,
        hint: "留意是否有未关闭的只读连接或长时间查询阻碍检查点合并",
      });
    } else {
      checks.push({
        id: "sqlite_wal",
        label: "SQLite WAL",
        status: "ok",
        summary: `WAL 体积 ${walMib} MiB`,
        hint: "处于健康范围",
      });
    }
  }

  // 3. 记忆整理游标
  {
    const { exemptCursorsReason, maxCursorLagHours, tidyConsecutiveFailures } = input.memory;
    if (exemptCursorsReason === "departed") {
      checks.push({
        id: "memory_cursors",
        label: "记忆整理游标",
        status: "ok",
        summary: "已处于告别纪念态，暂停整理游标告警",
        hint: "只读 archive 模式无需推进整理游标",
      });
    } else if (exemptCursorsReason === "memory_mcp") {
      checks.push({
        id: "memory_cursors",
        label: "记忆整理游标",
        status: "ok",
        summary: "对外记忆 MCP 出差模式已开启，暂停内部整理游标告警",
        hint: "关闭出差模式后自动恢复整理与游标推进",
      });
    } else if (maxCursorLagHours >= 72 || tidyConsecutiveFailures >= 3) {
      checks.push({
        id: "memory_cursors",
        label: "记忆整理游标",
        status: "error",
        summary:
          tidyConsecutiveFailures >= 3
            ? `整理任务连续失败 ${tidyConsecutiveFailures} 次，游标滞后 ${maxCursorLagHours.toFixed(1)} 小时`
            : `整理游标已滞后 ${maxCursorLagHours.toFixed(1)} 小时（≥ 72h）`,
        hint: "检查模型额度与连通性，并查看 tidy 模块的错误日志",
      });
    } else if (maxCursorLagHours >= 36) {
      checks.push({
        id: "memory_cursors",
        label: "记忆整理游标",
        status: "warn",
        summary: `整理游标已滞后 ${maxCursorLagHours.toFixed(1)} 小时（≥ 36h）`,
        hint: "检查模型槽位是否限流或近期整理任务是否被跳过",
      });
    } else {
      checks.push({
        id: "memory_cursors",
        label: "记忆整理游标",
        status: "ok",
        summary:
          maxCursorLagHours > 0
            ? `最大待处理滞后 ${maxCursorLagHours.toFixed(1)} 小时`
            : "游标已追平最新对话",
        hint: "整理节奏正常",
      });
    }
  }

  // 4. 向量索引覆盖
  {
    const { embeddingConfigured, vectorCoverageRate, embeddingDegraded24h } = input.memory;
    const pct = (vectorCoverageRate * 100).toFixed(1);
    if (!embeddingConfigured) {
      checks.push({
        id: "vector_index",
        label: "向量索引覆盖",
        status: "ok",
        summary: "未配置 embedding 槽位，当前使用本地 FTS5 检索",
        hint: "如需语义召回，可在模型设置中配置 embedding 槽位",
      });
    } else if (vectorCoverageRate < 0.8 || embeddingDegraded24h >= 5) {
      checks.push({
        id: "vector_index",
        label: "向量索引覆盖",
        status: "error",
        summary: `向量覆盖率 ${pct}%，近 24h 降级 ${embeddingDegraded24h} 次`,
        hint: "检查 embedding 槽位额度、密钥或网络超时设置",
      });
    } else if (vectorCoverageRate < 0.95) {
      checks.push({
        id: "vector_index",
        label: "向量索引覆盖",
        status: "warn",
        summary: `向量覆盖率 ${pct}%（< 95%）`,
        hint: "检查近期新增卡片是否因限流或超时未能完成向量化",
      });
    } else {
      checks.push({
        id: "vector_index",
        label: "向量索引覆盖",
        status: "ok",
        summary: `向量覆盖率 ${pct}%，近 24h 降级 ${embeddingDegraded24h} 次`,
        hint: "向量索引健康",
      });
    }
  }

  // 5. 模型与缓存
  {
    const { mainCalls, mainErrorRate, fallbackCount, unexpectedCacheMisses } = input.llm24h;
    const errPct = (mainErrorRate * 100).toFixed(1);
    if (mainCalls > 0 && mainErrorRate >= 0.3) {
      checks.push({
        id: "llm_and_cache",
        label: "模型与缓存",
        status: "error",
        summary: `近 24h 主模型错误率 ${errPct}%（${mainCalls} 次调用）`,
        hint: "检查对应服务商密钥、账户余额、限流或网络连通性",
      });
    } else if (
      (mainCalls > 0 && mainErrorRate >= 0.1) ||
      fallbackCount >= 3 ||
      unexpectedCacheMisses >= 3
    ) {
      checks.push({
        id: "llm_and_cache",
        label: "模型与缓存",
        status: "warn",
        summary: `近 24h 错误率 ${errPct}%，主备切换 ${fallbackCount} 次，意外破缓存 ${unexpectedCacheMisses} 次`,
        hint: "检查主服务商稳定性、限流情况或 Static Prefix 是否频繁变动",
      });
    } else {
      checks.push({
        id: "llm_and_cache",
        label: "模型与缓存",
        status: "ok",
        summary:
          mainCalls > 0
            ? `近 24h 错误率 ${errPct}%，降级 ${fallbackCount} 次，意外破缓存 ${unexpectedCacheMisses} 次`
            : "近 24h 无主模型调用",
        hint: "模型与缓存表现平稳",
      });
    }
  }

  // 6. 本地 / 云端备份
  {
    const { lastLocalBackupAt, lastCloudBackupStatus, consecutiveBackupFailures } = input.storage;
    const ageHours =
      lastLocalBackupAt !== null ? Math.max(0, (input.nowMs - lastLocalBackupAt) / MS_PER_HOUR) : null;
    const noBackupAndOld = lastLocalBackupAt === null && input.process.uptimeSec >= 7 * 86_400;
    const noBackupAndWarn = lastLocalBackupAt === null && input.process.uptimeSec >= 48 * 3_600;
    if (consecutiveBackupFailures >= 3 || (ageHours !== null && ageHours >= 168) || noBackupAndOld) {
      checks.push({
        id: "backups",
        label: "本地 / 云端备份",
        status: "error",
        summary:
          consecutiveBackupFailures >= 3
            ? `备份连续失败 ${consecutiveBackupFailures} 次`
            : ageHours !== null
              ? `距上次本地热备已 ${Math.round(ageHours / 24)} 天（≥ 7 天）`
              : "运行超过 7 天仍无本地热备记录",
        hint: "检查数据目录可写性、云盘同步状态及加密备份口令",
      });
    } else if (
      (ageHours !== null && ageHours >= 48) ||
      noBackupAndWarn ||
      (input.cloudBackupEnabled && lastCloudBackupStatus === "failed")
    ) {
      checks.push({
        id: "backups",
        label: "本地 / 云端备份",
        status: "warn",
        summary:
          input.cloudBackupEnabled && lastCloudBackupStatus === "failed"
            ? "最近一次云端加密备份失败"
            : ageHours !== null
              ? `距上次本地热备已 ${Math.round(ageHours)} 小时（≥ 48h）`
              : "运行超过 48 小时尚未生成本地热备",
        hint: "检查目标目录可写性、云盘空间或备份口令配置",
      });
    } else {
      checks.push({
        id: "backups",
        label: "本地 / 云端备份",
        status: "ok",
        summary:
          ageHours !== null
            ? `上次本地热备在 ${ageHours < 1 ? "1 小时内" : `${Math.round(ageHours)} 小时前`}`
            : "新实例尚未到达首次热备周期",
        hint: "备份状态正常",
      });
    }
  }

  // 7. 外部 MCP / 工具
  {
    const enabledMcps = input.mcpServers.filter((m) => m.enabled);
    const degradedMcps = enabledMcps.filter((m) => m.status === "degraded");
    const maxRestarts = enabledMcps.reduce((max, m) => Math.max(max, m.restartCount ?? 0), 0);
    const failingTools = input.tools24h.filter((t) => t.total >= 5 && t.failRate >= 0.3);
    if (degradedMcps.length >= 2 || maxRestarts >= 3) {
      checks.push({
        id: "mcp_and_tools",
        label: "外部 MCP / 工具",
        status: "error",
        summary:
          degradedMcps.length >= 2
            ? `${degradedMcps.length} 个已启用 MCP 处于降级不可用状态`
            : `MCP 伴生进程已重启 ${maxRestarts} 次`,
        hint: "前往「MCP 扩展」尝试重连，并查看对应 mcp 模块错误日志",
      });
    } else if (degradedMcps.length === 1 || failingTools.length > 0) {
      const parts: string[] = [];
      if (degradedMcps.length === 1) parts.push(`MCP「${degradedMcps[0]!.id}」降级`);
      if (failingTools.length > 0) parts.push(`${failingTools.length} 个工具 24h 失败率 ≥ 30%`);
      checks.push({
        id: "mcp_and_tools",
        label: "外部 MCP / 工具",
        status: "warn",
        summary: parts.join("，"),
        hint: "前往「MCP 扩展」尝试重连或查看 tools 模块错误码",
      });
    } else {
      checks.push({
        id: "mcp_and_tools",
        label: "外部 MCP / 工具",
        status: "ok",
        summary:
          enabledMcps.length > 0
            ? `${enabledMcps.length} 个已启用 MCP 正常在线`
            : "工具调用状态正常",
        hint: "扩展与工具运行平稳",
      });
    }
  }

  // 8. 离线通知
  {
    const { sentCount, failedCount, failedChannels } = input.notifications24h;
    if (failedCount > 0 && sentCount === 0) {
      checks.push({
        id: "notifications",
        label: "离线通知",
        status: "error",
        summary: `近 24h 离线推送全部失败（${failedCount} 次）`,
        hint: "检查 Bark / ntfy / Webhook 令牌与网络连通性",
      });
    } else if (failedChannels.length > 0 || failedCount > 0) {
      const chNames = failedChannels.map((c) => c.channel).join("、") || "部分通道";
      checks.push({
        id: "notifications",
        label: "离线通知",
        status: "warn",
        summary: `近 24h 存在通道投递失败：${chNames}`,
        hint: "检查对应推送通道的令牌、地址或超时配置",
      });
    } else {
      checks.push({
        id: "notifications",
        label: "离线通知",
        status: "ok",
        summary: sentCount > 0 ? `近 24h 已成功投递 ${sentCount} 条` : "近 24h 无投递失败",
        hint: "通知通道正常",
      });
    }
  }

  return checks;
}
