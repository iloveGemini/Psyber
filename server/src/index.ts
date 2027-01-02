import os from "node:os";
import path from "node:path";
import {
  DEFAULT_DISCOVERY_PORT,
  getLanUrls,
  startLanDiscoveryResponder,
  type LanDiscoveryResponder,
} from "./api/discovery.ts";
import { buildPairQrPayload, isLoopbackIp } from "./api/pairing.ts";
import { renderTerminalQr } from "./api/qr.ts";
import { bootPsyberRuntime, resolveDataDir } from "./bootstrap.ts";
import { SystemClock } from "./core/clock.ts";
import {
  ProcessCrashReporter,
  sanitizeLogError,
  type RuntimeLogger,
} from "./core/logger.ts";
import { readIdentityProfile } from "./memory/genesis.ts";

export { DynamicChatModel } from "./llm/router.ts";
export {
  bootPsyberRuntime,
  resolveDataDir,
  type BootOptions,
  type CinemaRelayTickResult,
  type PsyberRuntime,
} from "./bootstrap.ts";

async function main(crashReporter: ProcessCrashReporter): Promise<void> {
  // Stage 1a: dataDir 解析完成即绑定到崩溃上报器，确保 config 损坏或启动异常也能同步落盘 system.jsonl
  const dataDir = resolveDataDir();
  crashReporter.setDataDir(dataDir);

  const mcpOnly =
    process.argv.includes("--mcp-only") || process.env.PSYBER_MEMORY_MCP === "1";
  const port = Number(process.env.PSYBER_PORT || 3721);
  // Spec 05 §5.3：默认监听 0.0.0.0 供局域网移动端扫码直连，仅本机使用可设 127.0.0.1
  const host = process.env.PSYBER_HOST || "0.0.0.0";
  const tlsCertPath = process.env.PSYBER_TLS_CERT?.trim();
  const tlsKeyPath = process.env.PSYBER_TLS_KEY?.trim();
  const protocol: "http" | "https" = tlsCertPath && tlsKeyPath ? "https" : "http";
  const allowedOrigins = (process.env.PSYBER_CORS_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const requestIps = new WeakMap<Request, string>();
  const resolvePairUrls = () => {
    const lan = getLanUrls(port, protocol);
    return lan.length > 0 ? lan : [`${protocol}://127.0.0.1:${port}`];
  };

  const runtime = await bootPsyberRuntime({
    dataDir,
    httpPort: port,
    protocol,
    writeLocalPairFile: true,
    activeLocalPairPath: path.join(os.homedir(), ".psyber", "active_local_pair.json"),
    allowedOrigins,
    mcpOnly,
    getClientIp: (req) => requestIps.get(req) ?? "unknown",
    getPairUrls: resolvePairUrls,
    onLoggerCreated: (logger) => crashReporter.setLogger(logger),
    crashCounts: () => crashReporter.getCounts(),
  });
  const logger: RuntimeLogger = runtime.logger;
  process.once("beforeExit", () => {
    logger.flushSync();
  });

  const server = Bun.serve({
    hostname: host,
    port,
    // SSE 长连接心跳间隔 25s，必须禁用 Bun 默认 10s idleTimeout，避免流式生成中途被服务端强行断流
    idleTimeout: 0,
    ...(tlsCertPath && tlsKeyPath
      ? { tls: { cert: Bun.file(tlsCertPath), key: Bun.file(tlsKeyPath) } }
      : {}),
    fetch(req, srv) {
      const ip = srv.requestIP(req)?.address;
      if (ip) {
        requestIps.set(req, ip);
      }
      return runtime.app.fetch(req);
    },
  });

  console.log(`Psyber server listening on ${protocol}://${host}:${port} (dataDir=${runtime.dataDir})`);
  if (mcpOnly || runtime.config.memoryMcp?.enabled) {
    console.log(
      `[psyber] 记忆 MCP 出差模式已开启（mode=${runtime.config.memoryMcp?.accessMode ?? "read_only"}, endpoint=${protocol}://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}/mcp），内部对话与作息心跳已暂停以防记忆分叉。`,
    );
  }
  if (protocol === "http" && !isLoopbackIp(host)) {
    console.log(
      "[psyber] 安全提示：当前局域网以明文 HTTP 监听，请仅在可信 Wi-Fi 或 Tailscale 下配对；如需加密可配置 PSYBER_TLS_CERT 与 PSYBER_TLS_KEY。",
    );
  }

  let discovery: LanDiscoveryResponder | null = null;
  if (!isLoopbackIp(host) && process.env.PSYBER_DISCOVERY !== "0") {
    const discoveryPort = Number(process.env.PSYBER_DISCOVERY_PORT || DEFAULT_DISCOVERY_PORT);
    let cachedResidentName: string | null = null;
    void readIdentityProfile(runtime.dataDir, runtime.clock.now(), runtime.config.timezone)
      .then((id) => {
        cachedResidentName = id.residentName;
      })
      .catch(() => {});
    try {
      discovery = await startLanDiscoveryResponder({
        port: discoveryPort,
        httpPort: port,
        protocol,
        version: "0.1.0",
        getInstanceId: () => runtime.config.instanceId,
        getResidentName: () => cachedResidentName,
        getUrls: resolvePairUrls,
      });
      console.log(`[psyber] 局域网自动发现已启用（UDP ${discovery.port}，仅广播发现信息，不含配对码）`);
    } catch (err) {
      const s = sanitizeLogError(err, runtime.dataDir);
      logger.warn("boot", "boot.discovery_failed", "局域网自动发现启动失败（不影响主服务）", {
        code: s.code ?? s.name,
        meta: { error: s },
      });
    }
  }

  const printPairCodeWithQr = (prefix: string) => {
    const pair = runtime.pairing.issueCode();
    const urls = resolvePairUrls();
    const qrPayload = buildPairQrPayload(urls, pair.code);
    console.log(`${prefix}（5 分钟有效）：${pair.code}`);
    console.log(`[psyber] 候选连接地址：${urls.join(" , ")}`);
    try {
      console.log(renderTerminalQr(qrPayload));
    } catch {
      // 载荷过长或终端不支持时回退文本提示
    }
  };

  const forcePair =
    process.argv.includes("--pair") ||
    process.argv.includes("-p") ||
    process.env.PSYBER_PAIR === "1" ||
    process.env.PSYBER_ISSUE_PAIR === "1";

  // 首次无已配对设备，或启动时带 --pair 选项时，自动打印 8 位一次性配对码与终端二维码
  if (runtime.config.auth.devices.length === 0 || forcePair) {
    printPairCodeWithQr(
      runtime.config.auth.devices.length === 0
        ? "[psyber] 尚未配对任何客户端，一次性配对码"
        : "[psyber] 已手动请求签发新设备配对码",
    );
  } else {
    console.log(
      `[psyber] 当前已有 ${runtime.config.auth.devices.length} 台已配对设备。如需配对新客户端，可在本终端按 p 回车，或在桌面端设置「工具与设备」生成扫码二维码。`,
    );
  }

  // 交互式终端模式下，支持随时在控制台按 p / pair 回车签发新配对码
  let ttyListener: ((chunk: string) => void) | null = null;
  if (process.stdin.isTTY) {
    process.stdin.setEncoding("utf-8");
    ttyListener = (chunk: string) => {
      const text = chunk.trim().toLowerCase();
      if (text === "p" || text === "pair") {
        printPairCodeWithQr("[psyber] 控制台交互签发一次性配对码");
      }
    };
    process.stdin.on("data", ttyListener);
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      console.log(`[psyber] 再次收到 ${signal}，立即强制退出。`);
      process.exit(130);
      return;
    }
    shuttingDown = true;
    console.log(
      `[psyber] 收到 ${signal}，正在等待后台整理收尾并安全停机（再次按 Ctrl+C 可立即退出）...`,
    );
    if (ttyListener) {
      process.stdin.off("data", ttyListener);
      process.stdin.pause();
      (process.stdin as { unref?: () => void }).unref?.();
    }

    const hardExitTimer = setTimeout(() => {
      logger.warn("boot", "boot.shutdown_timeout", "停机收尾超过 5 秒，已自动强制退出", {
        code: "SHUTDOWN_TIMEOUT",
      });
      logger.flushSync();
      process.exit(0);
    }, 5_000);
    hardExitTimer.unref?.();

    try {
      runtime.sse.disconnectAll();
      void server.stop(true);
      await discovery?.close();
      await runtime.stop({ waitTimeoutMs: 4_000 });
    } catch (err) {
      const s = sanitizeLogError(err, runtime.dataDir);
      logger.error("boot", "boot.shutdown_error", "停机过程中出现异常", {
        code: s.code ?? s.name,
        meta: { error: s },
      });
      logger.flushSync();
    } finally {
      clearTimeout(hardExitTimer);
      process.exit(0);
    }
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("SIGUSR2", () => {
    void runtime.reloadMemoryMcpConfigFromDisk().catch((err) => {
      const s = sanitizeLogError(err, runtime.dataDir);
      logger.error("boot", "boot.memory_mcp_reload_failed", "重载 memoryMcp 配置失败", {
        code: s.code ?? s.name,
        meta: { error: s },
      });
    });
  });
}

if (import.meta.main) {
  // Stage 0: resolveDataDir 完成前先注册进程级崩溃钩子（此时仅写 stderr）
  const crashReporter = new ProcessCrashReporter({ clock: new SystemClock() });
  process.on("uncaughtException", (err) => {
    crashReporter.report("process.uncaught_exception", err);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    crashReporter.report("process.unhandled_rejection", reason);
  });

  main(crashReporter).catch((err) => {
    crashReporter.report("process.uncaught_exception", err);
    process.exit(1);
  });
}
