import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeSettings } from "../src/api/admin_routes.ts";
import {
  assertExportBundleSafe,
  DiagnosticsRedactionError,
  DiagnosticsService,
  type DiagnosticsSummary,
} from "../src/api/diagnostics_service.ts";
import { resolveDataDir } from "../src/bootstrap.ts";
import { SystemClock } from "../src/core/clock.ts";
import { mergeDiagnosticsConfig, type PsyberConfig } from "../src/core/config.ts";
import { loadCredentials } from "../src/core/credentials.ts";
import { runMigrations } from "../src/core/db.ts";
import { noopLogger } from "../src/core/logger.ts";
import { TelemetryStore } from "../src/core/telemetry.ts";
import { EventStore } from "../src/store/events.ts";

interface CliArgs {
  dataDir: string;
  days: number;
  errorsLimit: number;
  json: boolean;
  exportPath: string | null;
}

function expandHome(raw: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/")) return path.join(os.homedir(), raw.slice(2));
  return path.resolve(raw);
}

function parseArgs(argv: string[]): CliArgs {
  let dataDir = resolveDataDir();
  let days = 7;
  let errorsLimit = 20;
  let json = false;
  let exportPath: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = expandHome(argv[++i]!);
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = expandHome(arg.slice("--data-dir=".length));
    } else if (arg === "--days" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 90) {
        throw new Error("--days 须为 1..90 之间的整数");
      }
      days = n;
    } else if (arg.startsWith("--days=")) {
      const n = Number(arg.slice("--days=".length));
      if (!Number.isInteger(n) || n < 1 || n > 90) {
        throw new Error("--days 须为 1..90 之间的整数");
      }
      days = n;
    } else if (arg === "--errors" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0 || n > 200) {
        throw new Error("--errors 须为 0..200 之间的整数");
      }
      errorsLimit = n;
    } else if (arg.startsWith("--errors=")) {
      const n = Number(arg.slice("--errors=".length));
      if (!Number.isInteger(n) || n < 0 || n > 200) {
        throw new Error("--errors 须为 0..200 之间的整数");
      }
      errorsLimit = n;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--export" && argv[i + 1]) {
      exportPath = expandHome(argv[++i]!);
    } else if (arg.startsWith("--export=")) {
      exportPath = expandHome(arg.slice("--export=".length));
    } else if (arg === "--help" || arg === "-h") {
      process.stderr.write(
        "用法: bun run diag [--data-dir <dir>] [--days <1..90>] [--errors <N>] [--json] [--export <path>]\n",
      );
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return { dataDir, days, errorsLimit, json, exportPath };
}

function readOfflineConfig(dataDir: string): PsyberConfig {
  const fallback: PsyberConfig = {
    instanceId: "offline",
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    auth: { devices: [] },
    door: { state: "open", note: null, updatedAt: 0 },
    llm: {
      providers: {},
      slots: {},
      thinking: { enabled: false },
    },
    diagnostics: mergeDiagnosticsConfig(),
  };
  try {
    const raw = fs.readFileSync(path.join(dataDir, "config.json"), "utf8");
    const parsed = JSON.parse(raw) as Partial<PsyberConfig>;
    return {
      ...fallback,
      ...parsed,
      door: parsed.door ?? fallback.door,
      auth: parsed.auth ?? fallback.auth,
      llm: parsed.llm ?? fallback.llm,
      diagnostics: mergeDiagnosticsConfig(parsed.diagnostics),
    };
  } catch {
    return fallback;
  }
}

interface LiveDaemonSession {
  summary: DiagnosticsSummary;
  baseUrl: string;
  token: string;
  tempDeviceId?: string;
}

async function tryFetchLiveDaemonSummary(
  dataDir: string,
  days: number,
): Promise<LiveDaemonSession | null> {
  const pairPath = path.join(dataDir, "local_pair.json");
  let info: { secret?: unknown; port?: unknown; host?: unknown; protocol?: unknown };
  try {
    info = JSON.parse(fs.readFileSync(pairPath, "utf8")) as typeof info;
  } catch {
    return null;
  }
  const secret = typeof info.secret === "string" ? info.secret.trim() : "";
  const port = typeof info.port === "number" && Number.isFinite(info.port) ? info.port : null;
  if (!port) return null;
  const rawHost = typeof info.host === "string" ? info.host.trim() : "";
  const host =
    !rawHost || rawHost === "0.0.0.0" || rawHost === "::" ? "127.0.0.1" : rawHost;
  const protocol = info.protocol === "https" ? "https" : "http";
  const baseUrl = `${protocol}://${host}:${port}`;

  const envToken = process.env.PSYBER_DIAG_TOKEN?.trim();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1_500);
  timer.unref?.();
  try {
    let token = envToken ?? "";
    let tempDeviceId: string | undefined;
    if (!token) {
      if (!secret) return null;
      const pairRes = await fetch(`${baseUrl}/api/v1/auth/local-pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          secret,
          deviceName: "diag-cli",
          platform: "cli",
          clientId: "psyber-diag-cli",
        }),
        signal: ac.signal,
      });
      if (!pairRes.ok) return null;
      const pairJson = (await pairRes.json()) as { token?: unknown; deviceId?: unknown };
      token = typeof pairJson.token === "string" ? pairJson.token : "";
      tempDeviceId = typeof pairJson.deviceId === "string" ? pairJson.deviceId : undefined;
      if (!token) return null;
    }
    const sumRes = await fetch(`${baseUrl}/api/v1/diagnostics/summary?days=${days}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: ac.signal,
    });
    if (!sumRes.ok) {
      if (tempDeviceId && token) {
        await revokeTempDevice(baseUrl, token, tempDeviceId);
      }
      return null;
    }
    const summary = (await sumRes.json()) as DiagnosticsSummary;
    return { summary, baseUrl, token, tempDeviceId };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function revokeTempDevice(baseUrl: string, token: string, deviceId: string): Promise<void> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 1_000);
  timer.unref?.();
  try {
    await fetch(`${baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ revokeDeviceIds: [deviceId] }),
      signal: ac.signal,
    });
  } catch {
    // ignore cleanup errors
  } finally {
    clearTimeout(timer);
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function renderHumanReport(
  summary: DiagnosticsSummary,
  recentErrors: unknown[],
  mode: "live" | "offline",
  dataDir: string,
): string {
  const statusIcon = (s: string) => (s === "error" ? "[红]" : s === "warn" ? "[黄]" : "[绿]");
  const lines: string[] = [
    `Psyber 运行诊断（${mode === "live" ? "在线服务" : "离线只读"} · 近 ${summary.rangeDays} 天）`,
    `数据目录: ${dataDir}`,
    `总体状态: ${statusIcon(summary.overallStatus)} ${summary.overallStatus}`,
    "",
    "健康检查:",
  ];
  for (const ch of summary.checks) {
    lines.push(`  ${statusIcon(ch.status)} ${ch.label}: ${ch.summary}`);
    if (ch.status !== "ok") {
      lines.push(`       排查方向: ${ch.hint}`);
    }
  }
  lines.push(
    "",
    `资源: RSS ${formatBytes(summary.process.rssBytes)} | 延迟 P95 ${summary.process.eventLoopLagP95Ms}ms | SQLite ${formatBytes(summary.storage.sqliteBytes)} | WAL ${formatBytes(summary.storage.walBytes)} | 日志 ${formatBytes(summary.storage.logsBytes)}`,
    `记忆: 活跃卡片 ${summary.memory.activeCardsCount} | 向量覆盖 ${(summary.memory.vectorCoverageRate * 100).toFixed(1)}% | frontmatter 异常 ${summary.memory.frontmatterErrorCount}`,
    `模型: 总调用 ${summary.llm.totalCalls} | 错误 ${summary.llm.errorCount} | 降级 ${summary.llm.fallbackCount} | 意外破缓存 ${summary.llm.unexpectedCacheMisses}`,
  );
  if (recentErrors.length > 0) {
    lines.push("", `近期告警/错误 (${recentErrors.length} 条):`);
    for (const item of recentErrors as Array<Record<string, unknown>>) {
      const ts = typeof item.ts === "number" ? new Date(item.ts).toISOString() : "-";
      lines.push(`  [${String(item.level ?? "?")}] ${ts} ${String(item.module ?? "")}.${String(item.event ?? "")}: ${String(item.msg ?? "")}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cfg = readOfflineConfig(args.dataDir);
  const clock = new SystemClock(() => cfg.timezone);

  const sqlitePath = path.join(args.dataDir, "psyber.sqlite");
  let db: Database | null = null;
  if (fs.existsSync(sqlitePath)) {
    try {
      db = new Database(sqlitePath, { readonly: true });
    } catch (err) {
      const code = (err as { code?: string })?.code ?? "";
      const msg = err instanceof Error ? err.message : String(err);
      if (
        code === "SQLITE_READONLY" ||
        code === "SQLITE_CANTOPEN" ||
        /readonly|unable to open/i.test(msg)
      ) {
        process.stderr.write(
          `只读打开 SQLite 失败（${code || "SQLITE_READONLY"}）：WAL 模式数据库在只读目录上无法创建 -shm 共享内存文件；请确保目录可写，或在主服务在线时运行。\n`,
        );
        process.exit(1);
      }
      throw err;
    }
  }

  let live: LiveDaemonSession | null = null;
  let fallbackDb: Database | null = null;
  let deviceRevoked = false;
  let exitCode = 0;

  const cleanupLiveDevice = async () => {
    if (deviceRevoked || !live?.tempDeviceId || !live.token) return;
    deviceRevoked = true;
    await revokeTempDevice(live.baseUrl, live.token, live.tempDeviceId);
  };

  const onSignal = (sig: NodeJS.Signals) => {
    void cleanupLiveDevice().finally(() => {
      fallbackDb?.close();
      db?.close();
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    live = await tryFetchLiveDaemonSummary(args.dataDir, args.days);
    const mode: "live" | "offline" = live ? "live" : "offline";

    let dummyDb: Database;
    if (db) {
      dummyDb = db;
    } else {
      fallbackDb = new Database(":memory:");
      runMigrations(fallbackDb, clock.now());
      dummyDb = fallbackDb;
    }
    const telemetry = new TelemetryStore({
      db: dummyDb,
      clock,
      logger: noopLogger,
      dataDir: args.dataDir,
      isEnabled: () => false,
    });
    const events = new EventStore(dummyDb, clock);
    const svc = new DiagnosticsService({
      dataDir: args.dataDir,
      db: dummyDb,
      clock,
      logger: noopLogger,
      telemetry,
      version: "0.1.0",
      getConfig: () => cfg,
      getSanitizedSettings: async () => {
        const creds = await loadCredentials(args.dataDir).catch(() => ({
          apiKeys: {},
          channelTokens: {},
        }));
        return sanitizeSettings(cfg, creds, {
          version: "0.1.0",
          clock,
          getConfig: () => cfg,
          events,
          getActiveSessionId: () => "",
          dataDir: args.dataDir,
          logger: noopLogger,
        }) as Record<string, unknown>;
      },
    });

    const summary = live?.summary ?? (await svc.getSummary(args.days));
    const recentErrors =
      args.errorsLimit > 0
        ? svc.querySystemLogs({ level: "warn_error", limit: args.errorsLimit }).entries
        : [];

    if (args.exportPath) {
      let exportedJson: string | null = null;
      if (live?.token) {
        const res = await fetch(`${live.baseUrl}/api/v1/diagnostics/export`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${live.token}`,
            "content-type": "application/json",
          },
          body: "{}",
        });
        if (!res.ok) {
          let errDetail = "";
          try {
            const errBody = (await res.json()) as {
              error?: { code?: unknown; message?: unknown };
            };
            const errCode =
              typeof errBody.error?.code === "string" ? errBody.error.code.trim() : "";
            if (errCode) errDetail = ` · ${errCode}`;
          } catch {
            // 忽略非 JSON 错误体
          }
          process.stderr.write(`在线导出诊断包失败（HTTP ${res.status}${errDetail}）\n`);
          exitCode = 1;
        } else {
          exportedJson = await res.text();
        }
      } else {
        const bundle = await svc.buildExportBundle();
        exportedJson = bundle.json;
      }

      if (exportedJson !== null) {
        // 与 HTTP 端点共用同一终态脱敏门禁，未通过绝不落盘
        const gate = assertExportBundleSafe(exportedJson, args.dataDir);
        if (!gate.ok) {
          process.stderr.write(
            `DIAGNOSTICS_REDACTION_FAILED: 终态脱敏自检未通过，拒绝写入导出文件（命中类别：${gate.hitKinds.join("、")}）\n`,
          );
          exitCode = 1;
        } else {
          fs.mkdirSync(path.dirname(args.exportPath), { recursive: true });
          fs.writeFileSync(args.exportPath, exportedJson, "utf8");
        }
      }
    }

    if (exitCode === 0) {
      if (args.json) {
        process.stdout.write(
          `${JSON.stringify({ mode, dataDir: args.dataDir, summary, recentErrors, ...(args.exportPath ? { exportedTo: args.exportPath } : {}) }, null, 2)}\n`,
        );
      } else {
        process.stdout.write(renderHumanReport(summary, recentErrors, mode, args.dataDir));
        if (args.exportPath) {
          process.stdout.write(`已导出脱敏诊断包: ${args.exportPath}\n`);
        }
      }
    }
  } catch (err) {
    if (err instanceof DiagnosticsRedactionError) {
      process.stderr.write(
        `DIAGNOSTICS_REDACTION_FAILED: ${err.hitKinds.join(",")}\n`,
      );
      exitCode = 1;
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`诊断执行失败: ${msg}\n`);
      exitCode = 1;
    }
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await cleanupLiveDevice();
    fallbackDb?.close();
    db?.close();
  }
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}

void main();
