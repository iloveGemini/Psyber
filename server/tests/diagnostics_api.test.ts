import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApp, hashBearerToken } from "../src/api/app.ts";
import { sanitizeSettings } from "../src/api/admin_routes.ts";
import {
  assertExportBundleSafe,
  DiagnosticsService,
  evaluateHealthChecks,
  EventLoopLagMonitor,
  type HealthEvaluationInput,
} from "../src/api/diagnostics_service.ts";
import { VirtualClock } from "../src/core/clock.ts";
import {
  initDataDir,
  loadOrCreateConfig,
  mergeBackupConfig,
  saveConfig,
  type PsyberConfig,
} from "../src/core/config.ts";
import { loadCredentials, saveCredentials } from "../src/core/credentials.ts";
import { openDatabase, runMigrations } from "../src/core/db.ts";
import { MemoryLogger, ProcessCrashReporter } from "../src/core/logger.ts";
import { TelemetryStore } from "../src/core/telemetry.ts";
import { EventStore } from "../src/store/events.ts";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;
const HOUR = 3_600_000;
const DAY = 86_400_000;

async function makeTempDir(prefix = "psyber-diag-"): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeBaseHealthInput(nowMs: number): HealthEvaluationInput {
  return {
    process: {
      rssBytes: 200 * MIB,
      eventLoopLagP95Ms: 12,
      uncaughtExceptions: 0,
      uptimeSec: 3600,
    },
    storage: {
      walBytes: 4 * MIB,
      lastLocalBackupAt: nowMs - 2 * HOUR,
      lastCloudBackupStatus: "ok",
      consecutiveBackupFailures: 0,
    },
    memory: {
      embeddingConfigured: true,
      vectorCoverageRate: 0.99,
      embeddingDegraded24h: 0,
      maxCursorLagHours: 2,
      tidyConsecutiveFailures: 0,
      exemptCursorsReason: null,
    },
    llm24h: {
      mainCalls: 20,
      mainErrorRate: 0,
      fallbackCount: 0,
      unexpectedCacheMisses: 0,
    },
    cloudBackupEnabled: true,
    mcpServers: [{ id: "fetch", enabled: true, status: "connected", restartCount: 0 }],
    tools24h: [{ name: "web_search", total: 10, failed: 0, blocked: 0, avgDurationMs: 200, p95DurationMs: 400, failRate: 0 }],
    notifications24h: {
      total: 2,
      sentCount: 2,
      failedCount: 0,
      suppressedCount: 0,
      failedChannels: [],
      suppressedReasons: [],
    },
    nowMs,
  };
}

async function createTestHarness(opts?: {
  preExportGateTransformForTest?: (jsonText: string) => string;
  configOverrides?: Partial<PsyberConfig>;
}) {
  const dataDir = await makeTempDir();
  const nowMs = Date.UTC(2027, 0, 2, 12, 0, 0);
  const clock = new VirtualClock(nowMs, "Asia/Shanghai");
  await initDataDir(dataDir);
  const cfg = await loadOrCreateConfig(dataDir, nowMs);
  const token = "diag-test-bearer-token-123456";
  cfg.auth.devices = [
    {
      deviceId: "dev-1",
      tokenHash: hashBearerToken(token),
      deviceName: "Test Mac",
      platform: "macos",
      createdAt: nowMs,
      lastSeenAt: nowMs,
    },
  ];
  Object.assign(cfg, opts?.configOverrides);
  await saveConfig(dataDir, cfg);
  await saveCredentials(dataDir, {
    apiKeys: { openai: "sk-proj-supersecretkeyvalue1234567890" },
    channelTokens: { bark_device_key: "bark-secret-key-9876543210" },
  });

  const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
  runMigrations(db, nowMs);
  const logger = new MemoryLogger({ clock, dataDir });
  const telemetry = new TelemetryStore({ db, clock, logger, dataDir });
  const events = new EventStore(db, clock);
  const crashReporter = new ProcessCrashReporter({ dataDir, logger, clock, stderr: () => {} });
  const loopMonitor = new EventLoopLagMonitor(60_000);
  loopMonitor.recordSampleForTest(15);

  const diagnostics = new DiagnosticsService({
    dataDir,
    db,
    clock,
    logger,
    telemetry,
    version: "0.1.0-test",
    getConfig: () => cfg,
    getSanitizedSettings: async () => {
      const creds = await loadCredentials(dataDir);
      return sanitizeSettings(cfg, creds, {
        version: "0.1.0-test",
        clock,
        getConfig: () => cfg,
        events,
        getActiveSessionId: () => "sess-1",
        dataDir,
        logger,
      }) as Record<string, unknown>;
    },
    getConnectionsSnapshot: () => ({
      sseOnlineTotal: 3,
      sseForeground: 2,
      sseBackground: 1,
      syncResetCount: 1,
    }),
    getCowatchSnapshot: () => ({ active: true, recoveryCount: 2 }),
    getMcpSnapshot: () => [
      { id: "fetch", enabled: true, status: "connected", restartCount: 0 },
    ],
    eventLoopMonitor: loopMonitor,
    getCrashCounts: () => crashReporter.getCounts(),
    preExportGateTransformForTest: opts?.preExportGateTransformForTest,
  });

  const app = createApp({
    version: "0.1.0-test",
    clock,
    getConfig: () => cfg,
    events,
    getActiveSessionId: () => "sess-1",
    dataDir,
    db,
    logger,
    telemetry,
    diagnostics,
  });

  const authHeaders = { authorization: `Bearer ${token}` };
  const cleanup = async () => {
    loopMonitor.dispose();
    db.close();
    await fsp.rm(dataDir, { recursive: true, force: true });
  };

  return { dataDir, clock, cfg, db, logger, telemetry, events, diagnostics, app, authHeaders, cleanup };
}

describe("Spec 15 Slice 3 · evaluateHealthChecks deterministic thresholds", () => {
  const nowMs = Date.UTC(2027, 0, 2, 12, 0, 0);

  test("all 8 checks pass green under healthy metrics", () => {
    const checks = evaluateHealthChecks(makeBaseHealthInput(nowMs));
    expect(checks).toHaveLength(8);
    expect(checks.every((c) => c.status === "ok")).toBe(true);
  });

  test("process_memory warn and error branches", () => {
    const warnRss = makeBaseHealthInput(nowMs);
    warnRss.process.rssBytes = 1.2 * GIB;
    expect(evaluateHealthChecks(warnRss).find((c) => c.id === "process_memory")?.status).toBe("warn");

    const warnLag = makeBaseHealthInput(nowMs);
    warnLag.process.eventLoopLagP95Ms = 250;
    expect(evaluateHealthChecks(warnLag).find((c) => c.id === "process_memory")?.status).toBe("warn");

    const errRss = makeBaseHealthInput(nowMs);
    errRss.process.rssBytes = 2.1 * GIB;
    expect(evaluateHealthChecks(errRss).find((c) => c.id === "process_memory")?.status).toBe("error");

    const errCrash = makeBaseHealthInput(nowMs);
    errCrash.process.uncaughtExceptions = 1;
    expect(evaluateHealthChecks(errCrash).find((c) => c.id === "process_memory")?.status).toBe("error");
  });

  test("sqlite_wal warn and error branches", () => {
    const warn = makeBaseHealthInput(nowMs);
    warn.storage.walBytes = 64 * MIB;
    expect(evaluateHealthChecks(warn).find((c) => c.id === "sqlite_wal")?.status).toBe("warn");

    const err = makeBaseHealthInput(nowMs);
    err.storage.walBytes = 256 * MIB;
    expect(evaluateHealthChecks(err).find((c) => c.id === "sqlite_wal")?.status).toBe("error");
  });

  test("memory_cursors warn, error, and exemptions (departed / memory_mcp)", () => {
    const warn = makeBaseHealthInput(nowMs);
    warn.memory.maxCursorLagHours = 36;
    expect(evaluateHealthChecks(warn).find((c) => c.id === "memory_cursors")?.status).toBe("warn");

    const errLag = makeBaseHealthInput(nowMs);
    errLag.memory.maxCursorLagHours = 72;
    expect(evaluateHealthChecks(errLag).find((c) => c.id === "memory_cursors")?.status).toBe("error");

    const errFail = makeBaseHealthInput(nowMs);
    errFail.memory.tidyConsecutiveFailures = 3;
    expect(evaluateHealthChecks(errFail).find((c) => c.id === "memory_cursors")?.status).toBe("error");

    const exemptDeparted = makeBaseHealthInput(nowMs);
    exemptDeparted.memory.maxCursorLagHours = 200;
    exemptDeparted.memory.tidyConsecutiveFailures = 10;
    exemptDeparted.memory.exemptCursorsReason = "departed";
    expect(evaluateHealthChecks(exemptDeparted).find((c) => c.id === "memory_cursors")?.status).toBe("ok");

    const exemptMcp = makeBaseHealthInput(nowMs);
    exemptMcp.memory.maxCursorLagHours = 200;
    exemptMcp.memory.exemptCursorsReason = "memory_mcp";
    expect(evaluateHealthChecks(exemptMcp).find((c) => c.id === "memory_cursors")?.status).toBe("ok");
  });

  test("vector_index unconfigured, warn, and error branches", () => {
    const unconf = makeBaseHealthInput(nowMs);
    unconf.memory.embeddingConfigured = false;
    unconf.memory.vectorCoverageRate = 0.1;
    unconf.memory.embeddingDegraded24h = 9;
    expect(evaluateHealthChecks(unconf).find((c) => c.id === "vector_index")?.status).toBe("ok");

    const warn = makeBaseHealthInput(nowMs);
    warn.memory.vectorCoverageRate = 0.94;
    expect(evaluateHealthChecks(warn).find((c) => c.id === "vector_index")?.status).toBe("warn");

    const errCov = makeBaseHealthInput(nowMs);
    errCov.memory.vectorCoverageRate = 0.79;
    expect(evaluateHealthChecks(errCov).find((c) => c.id === "vector_index")?.status).toBe("error");

    const errDeg = makeBaseHealthInput(nowMs);
    errDeg.memory.embeddingDegraded24h = 5;
    expect(evaluateHealthChecks(errDeg).find((c) => c.id === "vector_index")?.status).toBe("error");
  });

  test("llm_and_cache warn and error branches", () => {
    const warnErr = makeBaseHealthInput(nowMs);
    warnErr.llm24h.mainErrorRate = 0.1;
    expect(evaluateHealthChecks(warnErr).find((c) => c.id === "llm_and_cache")?.status).toBe("warn");

    const warnFb = makeBaseHealthInput(nowMs);
    warnFb.llm24h.fallbackCount = 3;
    expect(evaluateHealthChecks(warnFb).find((c) => c.id === "llm_and_cache")?.status).toBe("warn");

    const warnMiss = makeBaseHealthInput(nowMs);
    warnMiss.llm24h.unexpectedCacheMisses = 3;
    expect(evaluateHealthChecks(warnMiss).find((c) => c.id === "llm_and_cache")?.status).toBe("warn");

    const err = makeBaseHealthInput(nowMs);
    err.llm24h.mainErrorRate = 0.3;
    expect(evaluateHealthChecks(err).find((c) => c.id === "llm_and_cache")?.status).toBe("error");
  });

  test("backups warn and error branches", () => {
    const warnAge = makeBaseHealthInput(nowMs);
    warnAge.storage.lastLocalBackupAt = nowMs - 48 * HOUR;
    expect(evaluateHealthChecks(warnAge).find((c) => c.id === "backups")?.status).toBe("warn");

    const warnCloud = makeBaseHealthInput(nowMs);
    warnCloud.storage.lastCloudBackupStatus = "failed";
    expect(evaluateHealthChecks(warnCloud).find((c) => c.id === "backups")?.status).toBe("warn");

    const errAge = makeBaseHealthInput(nowMs);
    errAge.storage.lastLocalBackupAt = nowMs - 7 * DAY;
    expect(evaluateHealthChecks(errAge).find((c) => c.id === "backups")?.status).toBe("error");

    const errConsec = makeBaseHealthInput(nowMs);
    errConsec.storage.consecutiveBackupFailures = 3;
    expect(evaluateHealthChecks(errConsec).find((c) => c.id === "backups")?.status).toBe("error");
  });

  test("mcp_and_tools warn and error branches", () => {
    const warnMcp = makeBaseHealthInput(nowMs);
    warnMcp.mcpServers = [{ id: "fetch", enabled: true, status: "degraded", restartCount: 0 }];
    expect(evaluateHealthChecks(warnMcp).find((c) => c.id === "mcp_and_tools")?.status).toBe("warn");

    const warnTool = makeBaseHealthInput(nowMs);
    warnTool.tools24h = [
      { name: "bash", total: 5, failed: 2, blocked: 0, avgDurationMs: 100, p95DurationMs: 200, failRate: 0.4 },
    ];
    expect(evaluateHealthChecks(warnTool).find((c) => c.id === "mcp_and_tools")?.status).toBe("warn");

    const errTwoMcps = makeBaseHealthInput(nowMs);
    errTwoMcps.mcpServers = [
      { id: "fetch", enabled: true, status: "degraded", restartCount: 0 },
      { id: "github", enabled: true, status: "degraded", restartCount: 0 },
    ];
    expect(evaluateHealthChecks(errTwoMcps).find((c) => c.id === "mcp_and_tools")?.status).toBe("error");

    const errRestarts = makeBaseHealthInput(nowMs);
    errRestarts.mcpServers = [{ id: "chrome", enabled: true, status: "connected", restartCount: 3 }];
    expect(evaluateHealthChecks(errRestarts).find((c) => c.id === "mcp_and_tools")?.status).toBe("error");
  });

  test("notifications warn and error branches", () => {
    const warn = makeBaseHealthInput(nowMs);
    warn.notifications24h = {
      total: 2,
      sentCount: 1,
      failedCount: 1,
      suppressedCount: 0,
      failedChannels: [{ channel: "bark", count: 1 }],
      suppressedReasons: [],
    };
    expect(evaluateHealthChecks(warn).find((c) => c.id === "notifications")?.status).toBe("warn");

    const err = makeBaseHealthInput(nowMs);
    err.notifications24h = {
      total: 2,
      sentCount: 0,
      failedCount: 2,
      suppressedCount: 0,
      failedChannels: [{ channel: "bark", count: 2 }],
      suppressedReasons: [],
    };
    expect(evaluateHealthChecks(err).find((c) => c.id === "notifications")?.status).toBe("error");
  });
});

describe("Spec 15 Slice 3 · assertExportBundleSafe terminal gate", () => {
  test("passes safe placeholders and unrelated macOS system paths", () => {
    const safeJson = JSON.stringify({
      note: "[private] and [user_drawer]",
      tmp: "/private/var/folders/ab/cd/T/other-tool",
      other: "/private/tmp/cache-file",
      ok: true,
    });
    expect(assertExportBundleSafe(safeJson, "/Users/demo/.psyber/test")).toEqual({ ok: true });
  });

  test("blocks plaintext API keys, dataDir/private, bare private/, Windows backslashes, and user_drawer/", () => {
    const apiHit = assertExportBundleSafe('{"k":"sk-proj-abcdefghijklmnopqrstuvwxyz123456"}');
    expect(apiHit.ok).toBe(false);
    if (!apiHit.ok) {
      expect(apiHit.hitKinds.some((k) => k.startsWith("secret:"))).toBe(true);
      expect(JSON.stringify(apiHit)).not.toContain("sk-proj-");
    }

    const dataDirPath = "/private/var/folders/xy/psyber-data";
    const ddHit = assertExportBundleSafe(
      JSON.stringify({ p: `${dataDirPath}/private/secret-title.md` }),
      dataDirPath,
    );
    expect(ddHit.ok).toBe(false);
    if (!ddHit.ok) {
      expect(ddHit.hitKinds).toContain("unredacted_path:data_dir_private");
      expect(JSON.stringify(ddHit)).not.toContain("secret-title");
    }

    const barePrivateHit = assertExportBundleSafe('{"p":"private/secret-title.md"}');
    expect(barePrivateHit.ok).toBe(false);
    if (!barePrivateHit.ok) {
      expect(barePrivateHit.hitKinds).toContain("unredacted_path:private");
    }

    const winHit = assertExportBundleSafe(JSON.stringify({ p: "C:\\data\\user_drawer\\note.md" }));
    expect(winHit.ok).toBe(false);
    if (!winHit.ok) {
      expect(winHit.hitKinds).toContain("unredacted_path:user_drawer");
      expect(JSON.stringify(winHit)).not.toContain("note.md");
    }

    // Bare "Bearer <token>" without "Authorization:" must trip terminal export gate
    const bareBearerHit = assertExportBundleSafe('{"msg":"failed Bearer prodLiveTokenValue1234567890"}');
    expect(bareBearerHit.ok).toBe(false);
    if (!bareBearerHit.ok) {
      expect(bareBearerHit.hitKinds).toContain("secret:bare_bearer_token");
      expect(JSON.stringify(bareBearerHit)).not.toContain("prodLiveTokenValue");
    }
    expect(assertExportBundleSafe('{"msg":"Bearer example_placeholder_token"}')).toEqual({ ok: true });
    expect(assertExportBundleSafe('{"msg":"Bearer [已隐藏:认证令牌]"}')).toEqual({ ok: true });
  });
});

describe("Spec 15 Slice 3 · diagnostics HTTP API", () => {
  test("requires Bearer token auth on all 5 routes", async () => {
    const h = await createTestHarness();
    try {
      const checks = [
        await h.app.request("/api/v1/diagnostics/summary"),
        await h.app.request("/api/v1/diagnostics/logs"),
        await h.app.request("/api/v1/diagnostics/turns/turn-1"),
        await h.app.request("/api/v1/diagnostics/export", { method: "POST" }),
        await h.app.request("/api/v1/diagnostics/stats?scope=stats", { method: "DELETE" }),
      ];
      for (const res of checks) {
        expect(res.status).toBe(401);
      }
    } finally {
      await h.cleanup();
    }
  });

  test("GET /api/v1/diagnostics/summary returns full structure and validates days", async () => {
    const h = await createTestHarness();
    try {
      h.telemetry.recordLlmCall({
        purpose: "chat",
        turnId: "t-1",
        sessionId: "sess-1",
        provider: "openai",
        model: "gpt-test",
        slot: "chat",
        status: "ok",
        durationMs: 420,
        ttftMs: 120,
        inputTokens: 300,
        outputTokens: 80,
      });
      h.telemetry.recordRuntimeEvent({
        category: "job",
        name: "backup_local",
        status: "ok",
        durationMs: 50,
      });

      const badRes = await h.app.request("/api/v1/diagnostics/summary?days=abc", {
        headers: h.authHeaders,
      });
      expect(badRes.status).toBe(400);

      const res = await h.app.request("/api/v1/diagnostics/summary?days=999", {
        headers: h.authHeaders,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, any>;
      expect(body.rangeDays).toBe(90);
      expect(["ok", "warn", "error"]).toContain(body.overallStatus);
      expect(body.checks).toHaveLength(8);
      expect(body.process.eventLoopLagP95Ms).toBe(15);
      expect(body.storage.eventsCount).toBe(0);
      expect(body.llm.totalCalls).toBe(1);
      expect(body.connections.sseOnlineTotal).toBe(3);
      expect(body.connections.sseForeground).toBe(2);
      expect(body.connections.sseBackground).toBe(1);
      expect(body.connections.cowatchActive).toBe(true);
      expect(body.connections.cowatchRecoveries).toBe(2);
      expect(body.connections.mcpServers).toHaveLength(1);
    } finally {
      await h.cleanup();
    }
  });

  test("GET /api/v1/diagnostics/logs paginates across rotated files and skips malformed JSON", async () => {
    const h = await createTestHarness();
    try {
      const logsDir = path.join(h.dataDir, "logs");
      fs.mkdirSync(logsDir, { recursive: true });
      const mk = (ts: number, level: string, mod: string, event: string, msg: string, turnId?: string, code?: string) =>
        JSON.stringify({ ts, pid: 100, level, module: mod, event, msg, ...(turnId ? { turnId } : {}), ...(code ? { code } : {}) });

      fs.writeFileSync(
        path.join(logsDir, "system.jsonl.2"),
        [mk(100, "error", "tidy", "tidy.failed", "整理失败", "t-old", "TIMEOUT")].join("\n") + "\n",
      );
      fs.writeFileSync(
        path.join(logsDir, "system.jsonl.1"),
        [
          mk(200, "info", "boot", "boot.ready", "启动完成"),
          "{not valid json!!!",
          mk(300, "warn", "recall", "recall.embedding_degraded", "向量降级", "t-2", "EMBEDDING_UNAVAILABLE"),
        ].join("\n") + "\n",
      );
      fs.writeFileSync(
        path.join(logsDir, "system.jsonl"),
        [
          mk(400, "debug", "engine", "engine.debug", "调试细节", "t-2"),
          mk(500, "error", "llm", "llm.error", "调用失败", "t-2", "RATE_LIMITED"),
        ].join("\n") + "\n",
      );

      // Default level=warn_error skips info/debug and malformed JSON
      const page1 = await h.app.request("/api/v1/diagnostics/logs?limit=2", { headers: h.authHeaders });
      expect(page1.status).toBe(200);
      const p1 = (await page1.json()) as any;
      expect(p1.entries.map((e: any) => e.ts)).toEqual([500, 300]);
      expect(p1.hasMore).toBe(true);
      expect(p1.nextBeforeTs).toBe(300);

      const page2 = await h.app.request(`/api/v1/diagnostics/logs?limit=2&beforeTs=${p1.nextBeforeTs}`, {
        headers: h.authHeaders,
      });
      const p2 = (await page2.json()) as any;
      expect(p2.entries.map((e: any) => e.ts)).toEqual([100]);
      expect(p2.hasMore).toBe(false);
      expect(p2.nextBeforeTs).toBeNull();

      const filtered = await h.app.request("/api/v1/diagnostics/logs?level=all&module=recall&q=embedding", {
        headers: h.authHeaders,
      });
      const fj = (await filtered.json()) as any;
      expect(fj.entries).toHaveLength(1);
      expect(fj.entries[0].ts).toBe(300);

      const byTurn = await h.app.request("/api/v1/diagnostics/logs?level=all&turnId=t-2", {
        headers: h.authHeaders,
      });
      const bj = (await byTurn.json()) as any;
      expect(bj.entries.map((e: any) => e.ts)).toEqual([500, 400, 300]);
    } finally {
      await h.cleanup();
    }
  });

  test("GET /api/v1/diagnostics/turns/:turnId aggregates without chat content or tool args/output", async () => {
    const h = await createTestHarness();
    try {
      const logsDir = path.join(h.dataDir, "logs");
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, "system.jsonl"),
        JSON.stringify({
          ts: h.clock.now(),
          pid: 1,
          level: "warn",
          module: "llm",
          event: "llm.fallback",
          msg: "已切换至备用模型",
          turnId: "turn-xyz",
          code: "RATE_LIMITED",
        }) + "\n",
      );
      h.telemetry.recordRuntimeEvent({
        category: "turn_timing",
        name: "chat",
        status: "ok",
        durationMs: 900,
        turnId: "turn-xyz",
        metrics: { recallMs: 50, llmTotalMs: 700, toolsTotalMs: 120, content: "SECRET_CHAT_TEXT" },
      });
      h.telemetry.recordLlmCall({
        purpose: "chat",
        turnId: "turn-xyz",
        provider: "openai",
        model: "gpt-test",
        slot: "chat",
        status: "ok",
        durationMs: 700,
        ttftMs: 150,
        prefixHash: "abcdef123456",
        contextChars: { system: 100, continuity: 50, history: 200, runtime: 30, recall: 80 },
      });
      h.telemetry.recordRuntimeEvent({
        category: "tool",
        name: "web_search",
        status: "ok",
        durationMs: 120,
        turnId: "turn-xyz",
        metrics: { tier: 2, args: "SECRET_ARGS", output: "SECRET_OUTPUT" },
      });

      const res = await h.app.request("/api/v1/diagnostics/turns/turn-xyz", {
        headers: h.authHeaders,
      });
      expect(res.status).toBe(200);
      const raw = await res.text();
      expect(raw).not.toContain("SECRET_CHAT_TEXT");
      expect(raw).not.toContain("SECRET_ARGS");
      expect(raw).not.toContain("SECRET_OUTPUT");
      const body = JSON.parse(raw);
      expect(body.turnId).toBe("turn-xyz");
      expect(body.timing.durationMs).toBe(900);
      expect(body.llmCalls).toHaveLength(1);
      expect(body.tools).toHaveLength(1);
      expect(body.logs).toHaveLength(1);
    } finally {
      await h.cleanup();
    }
  });

  test("DELETE /api/v1/diagnostics/stats enforces query param scope and protects specialized logs", async () => {
    const h = await createTestHarness();
    try {
      const logsDir = path.join(h.dataDir, "logs");
      fs.mkdirSync(logsDir, { recursive: true });
      const writeLogFiles = () => {
        fs.writeFileSync(path.join(logsDir, "system.jsonl"), '{"ts":1,"level":"warn","module":"api","event":"e","msg":"m"}\n');
        fs.writeFileSync(path.join(logsDir, "system.jsonl.1"), '{"ts":0,"level":"warn","module":"api","event":"e","msg":"m"}\n');
        fs.writeFileSync(path.join(logsDir, "pulse.jsonl"), '{"ok":true}\n');
        fs.writeFileSync(path.join(logsDir, "review.jsonl"), '{"ok":true}\n');
        fs.writeFileSync(path.join(logsDir, "perception.jsonl"), '{"ok":true}\n');
      };
      const seedStats = () => {
        h.telemetry.recordLlmCall({
          purpose: "chat",
          provider: "openai",
          model: "gpt-test",
          status: "ok",
          durationMs: 100,
        });
      };

      writeLogFiles();
      seedStats();

      // Missing scope even with body must return 400
      const noScope = await h.app.request("/api/v1/diagnostics/stats", {
        method: "DELETE",
        headers: { ...h.authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ scope: "all" }),
      });
      expect(noScope.status).toBe(400);
      expect(((await noScope.json()) as any).error.code).toBe("INVALID_SCOPE");

      const badScope = await h.app.request("/api/v1/diagnostics/stats?scope=everything", {
        method: "DELETE",
        headers: h.authHeaders,
      });
      expect(badScope.status).toBe(400);

      // scope=stats clears DB stats only
      const statsOnly = await h.app.request("/api/v1/diagnostics/stats?scope=stats", {
        method: "DELETE",
        headers: h.authHeaders,
      });
      expect(statsOnly.status).toBe(200);
      expect(await statsOnly.json()).toEqual({
        ok: true,
        scope: "stats",
        clearedStats: true,
        removedLogFiles: 0,
      });
      expect(h.telemetry.getLlmSummary(0).totalCalls).toBe(0);
      expect(fs.existsSync(path.join(logsDir, "system.jsonl"))).toBe(true);

      // scope=logs deletes system.jsonl* only, leaves pulse/review/perception intact
      const logsOnly = await h.app.request("/api/v1/diagnostics/stats?scope=logs", {
        method: "DELETE",
        headers: h.authHeaders,
      });
      expect(logsOnly.status).toBe(200);
      expect(await logsOnly.json()).toEqual({
        ok: true,
        scope: "logs",
        clearedStats: false,
        removedLogFiles: 2,
      });
      expect(fs.existsSync(path.join(logsDir, "system.jsonl"))).toBe(false);
      expect(fs.existsSync(path.join(logsDir, "system.jsonl.1"))).toBe(false);
      expect(fs.existsSync(path.join(logsDir, "pulse.jsonl"))).toBe(true);
      expect(fs.existsSync(path.join(logsDir, "review.jsonl"))).toBe(true);
      expect(fs.existsSync(path.join(logsDir, "perception.jsonl"))).toBe(true);

      // scope=all clears both
      writeLogFiles();
      seedStats();
      const allRes = await h.app.request("/api/v1/diagnostics/stats?scope=all", {
        method: "DELETE",
        headers: h.authHeaders,
      });
      expect(allRes.status).toBe(200);
      expect(h.telemetry.getLlmSummary(0).totalCalls).toBe(0);
      expect(fs.existsSync(path.join(logsDir, "system.jsonl"))).toBe(false);
      expect(fs.existsSync(path.join(logsDir, "pulse.jsonl"))).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  test("POST /api/v1/diagnostics/export sanitizes clientLogs and sets attachment header", async () => {
    const h = await createTestHarness();
    try {
      const res = await h.app.request("/api/v1/diagnostics/export", {
        method: "POST",
        headers: { ...h.authHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          clientLogs: [
            {
              ts: h.clock.now(),
              level: "error",
              source: "http",
              url: "https://example.com/api/v1/media/track.mp3?token=sk-proj-secret1234567890123456",
              path: `${h.dataDir}/private/secret-diary.md`,
              msg: "请求失败 Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456",
            },
          ],
        }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("content-disposition")).toMatch(
        /^attachment; filename="psyber-diag-\d{8}-\d{6}\.json"$/,
      );
      const raw = await res.text();
      expect(raw).not.toContain("secret-diary.md");
      expect(raw).not.toContain("sk-proj-supersecretkeyvalue1234567890");
      expect(raw).not.toContain("sk-proj-secret1234567890123456");
      expect(raw).not.toContain("bark-secret-key-9876543210");
      expect(raw).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
      expect(raw).toContain("[private]");
      const parsed = JSON.parse(raw);
      expect(parsed.summary).toBeDefined();
      expect(parsed.settings).toBeDefined();
      expect(parsed.clientLogs).toHaveLength(1);
    } finally {
      await h.cleanup();
    }
  });

  test("POST /api/v1/diagnostics/export hard-rejects leaked API key and logs content-free error", async () => {
    const leakedKey = "sk-proj-leakedtestkeyvalue1234567890";
    const h = await createTestHarness({
      preExportGateTransformForTest: (json) => json.replace('"exportedAt":', `"leak":"${leakedKey}","exportedAt":`),
    });
    try {
      const res = await h.app.request("/api/v1/diagnostics/export", { method: "POST", headers: h.authHeaders });
      expect(res.status).toBe(500);
      const raw = await res.text();
      expect(raw).not.toContain(leakedKey);
      const body = JSON.parse(raw);
      expect(body.error.code).toBe("DIAGNOSTICS_REDACTION_FAILED");

      const logged = h.logger
        .getEntries()
        .find((e) => e.event === "diagnostics.export_redaction_failed");
      expect(logged).toBeDefined();
      expect(logged?.level).toBe("error");
      expect(JSON.stringify(logged)).not.toContain(leakedKey);
    } finally {
      await h.cleanup();
    }
  });

  test("POST /api/v1/diagnostics/export hard-rejects leaked private/ and user_drawer/ paths", async () => {
    for (const leakedPath of ["private/secret-title.md", "user_drawer/note.md"]) {
      const h = await createTestHarness({
        preExportGateTransformForTest: (json) =>
          json.replace('"exportedAt":', `"badPath":"${leakedPath}","exportedAt":`),
      });
      try {
        const res = await h.app.request("/api/v1/diagnostics/export", { method: "POST", headers: h.authHeaders });
        expect(res.status).toBe(500);
        const raw = await res.text();
        expect(raw).not.toContain("secret-title.md");
        expect(raw).not.toContain("note.md");
        expect(JSON.parse(raw).error.code).toBe("DIAGNOSTICS_REDACTION_FAILED");

        const logged = h.logger
          .getEntries()
          .find((e) => e.event === "diagnostics.export_redaction_failed");
        expect(logged).toBeDefined();
        expect(JSON.stringify(logged)).not.toContain("secret-title.md");
        expect(JSON.stringify(logged)).not.toContain("note.md");
      } finally {
        await h.cleanup();
      }
    }
  });
});

describe("Spec 15 Slice 3 · offline CLI diag.ts smoke test", () => {
  test("runs read-only against temp dataDir, exports safely, and never writes logs/", async () => {
    const tmpDir = await makeTempDir("psyber-diag-cli-");
    const exportFile = path.join(tmpDir, "exported-diag.json");
    try {
      await initDataDir(tmpDir);
      const cfg = await loadOrCreateConfig(tmpDir, Date.UTC(2027, 0, 2, 12, 0, 0));
      await saveConfig(tmpDir, cfg);
      const db = openDatabase(path.join(tmpDir, "psyber.sqlite"));
      runMigrations(db, Date.UTC(2027, 0, 2, 12, 0, 0));
      db.close();

      const serverRoot = path.resolve(import.meta.dir, "..");
      const proc = Bun.spawn(
        ["bun", "run", "scripts/diag.ts", "--data-dir", tmpDir, "--json", "--errors", "10", "--export", exportFile],
        {
          cwd: serverRoot,
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, PSYBER_DATA_DIR: tmpDir },
        },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);

      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      const parsed = JSON.parse(stdout);
      expect(parsed.mode).toBe("offline");
      expect(parsed.summary.checks).toHaveLength(8);
      expect(fs.existsSync(exportFile)).toBe(true);
      const exported = JSON.parse(fs.readFileSync(exportFile, "utf8"));
      expect(exported.summary.checks).toHaveLength(8);

      // Must not write anything into <tmpDir>/logs
      const logsDir = path.join(tmpDir, "logs");
      const logsExist = fs.existsSync(logsDir) ? fs.readdirSync(logsDir) : [];
      expect(logsExist).toEqual([]);

      // Must not create ~/.psyber/default/logs
      const defaultLogs = path.join(os.homedir(), ".psyber", "default", "logs");
      expect(fs.existsSync(defaultLogs)).toBe(false);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("regression: beforeCursor paginates same-ms log entries with zero drops/duplicates", async () => {
    const h = await createTestHarness();
    try {
      const logsDir = path.join(h.dataDir, "logs");
      fs.mkdirSync(logsDir, { recursive: true });
      const sameTs = 1798891200000;
      const lines = [1, 2, 3, 4, 5].map((n) =>
        JSON.stringify({
          ts: sameTs,
          pid: 1,
          level: "error",
          module: "llm",
          event: `e.${n}`,
          msg: `err ${n}`,
        }),
      );
      fs.writeFileSync(path.join(logsDir, "system.jsonl"), lines.join("\n") + "\n");

      const collected: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      while (pages < 5) {
        pages += 1;
        const url = cursor
          ? `/api/v1/diagnostics/logs?limit=2&beforeCursor=${encodeURIComponent(cursor)}`
          : "/api/v1/diagnostics/logs?limit=2";
        const res = await h.app.request(url, { headers: h.authHeaders });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          entries: Array<{ event: string }>;
          hasMore: boolean;
          nextCursor: string | null;
        };
        collected.push(...body.entries.map((e) => e.event));
        if (!body.hasMore) break;
        expect(body.nextCursor).toBeTruthy();
        cursor = body.nextCursor;
      }
      expect(collected).toEqual(["e.5", "e.4", "e.3", "e.2", "e.1"]);
      expect(pages).toBe(3);

      const badCursor = await h.app.request("/api/v1/diagnostics/logs?beforeCursor=bad", {
        headers: h.authHeaders,
      });
      expect(badCursor.status).toBe(400);
    } finally {
      await h.cleanup();
    }
  });

  test("regression: tidyConsecutiveFailures uses 30d window, cloud failures ignored when disabled, eligibleCardsCount & Gemini models/ normalized, clientLogs keeps category", async () => {
    const h = await createTestHarness();
    try {
      h.cfg.llm = {
        providers: h.cfg.llm?.providers ?? {},
        thinking: h.cfg.llm?.thinking ?? { enabled: false },
        slots: {
          ...(h.cfg.llm?.slots ?? {}),
          embedding: { provider: "google", model: "models/gemini-embedding-001" },
        },
      };
      const baseBackup = mergeBackupConfig(h.cfg.backup);
      h.cfg.backup = mergeBackupConfig(baseBackup, {
        cloud: { ...baseBackup.cloud, enabled: false },
      });
      const now = h.clock.now();
      // 3 consecutive tidy failures older than 24h (within 30d)
      for (const hAgo of [72, 48, 30]) {
        h.clock.setTime(now - hAgo * HOUR);
        h.telemetry.recordRuntimeEvent({ category: "job", name: "tidy", status: "failed", durationMs: 50 });
      }
      // 3 consecutive backup_cloud failures while cloud backup is disabled
      for (const hAgo of [5, 4, 3]) {
        h.clock.setTime(now - hAgo * HOUR);
        h.telemetry.recordRuntimeEvent({ category: "job", name: "backup_cloud", status: "failed", durationMs: 50 });
      }
      h.clock.setTime(now);

      // Seed 2 eligible cards, 1 core card (excluded), 1 covered with normalized model_key "google:gemini-embedding-001"
      h.db
        .query(
          `INSERT INTO card_index (path, space, title, kind, status, content_hash, created_at, updated_at)
           VALUES ('episodes/a.md', 'episodes', 'A', 'episode', 'active', 'h1', ?, ?),
                  ('episodes/b.md', 'episodes', 'B', 'episode', 'active', 'h2', ?, ?),
                  ('core/self.md', 'core', 'Self', 'core', 'active', 'h3', ?, ?)`,
        )
        .run(now, now, now, now, now, now);
      h.db
        .query(
          `INSERT INTO card_embeddings (path, model_key, chunk_index, total_chunks, content_hash, chunk_hash, heading, char_start, char_end, dim, vec, updated_at)
           VALUES ('episodes/a.md', 'google:gemini-embedding-001', 0, 1, 'h1', 'c1', '', 0, 10, 1, X'0000803f', ?)`,
        )
        .run(now);

      const res = await h.app.request("/api/v1/diagnostics/summary", { headers: h.authHeaders });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.checks.find((c: any) => c.id === "memory_cursors").status).toBe("error");
      expect(body.storage.consecutiveBackupFailures).toBe(0);
      expect(body.checks.find((c: any) => c.id === "backups").status).toBe("ok");
      expect(body.memory.eligibleCardsCount).toBe(2);
      expect(body.memory.vectorCoveredCount).toBe(1);
      expect(body.memory.vectorCoverageRate).toBe(0.5);

      const expRes = await h.app.request("/api/v1/diagnostics/export", {
        method: "POST",
        headers: { ...h.authHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          clientLogs: [{ ts: now, level: "warn", category: "network", source: "http", msg: "timeout" }],
        }),
      });
      expect(expRes.status).toBe(200);
      const exported = (await expRes.json()) as any;
      expect(exported.clientLogs[0].category).toBe("network");
    } finally {
      await h.cleanup();
    }
  });

  test("regression: reverse chunked log reader crosses 64 KiB boundary with UTF-8 Chinese and no trailing newline", async () => {
    const h = await createTestHarness();
    try {
      const logsDir = path.join(h.dataDir, "logs");
      fs.mkdirSync(logsDir, { recursive: true });
      const baseTs = 1798891200000;
      const pad = "中文多字节日志填充内容".repeat(45); // ~1.5 KB per line -> > 150 KB total
      const lines: string[] = [];
      for (let i = 1; i <= 105; i++) {
        lines.push(
          JSON.stringify({
            ts: baseTs + i,
            pid: 1,
            level: "warn",
            module: "engine",
            event: `chunk.${i}`,
            msg: `第${i}条-${pad}`,
          }),
        );
      }
      // Deliberately omit trailing newline to cover EOF partial-line path
      fs.writeFileSync(path.join(logsDir, "system.jsonl"), lines.join("\n"), "utf8");

      const events: string[] = [];
      let cursor: string | null = null;
      let guard = 0;
      while (guard++ < 10) {
        const url = cursor
          ? `/api/v1/diagnostics/logs?limit=30&beforeCursor=${encodeURIComponent(cursor)}`
          : "/api/v1/diagnostics/logs?limit=30";
        const res = await h.app.request(url, { headers: h.authHeaders });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          entries: Array<{ event: string; msg: string }>;
          hasMore: boolean;
          nextCursor: string | null;
        };
        for (const e of body.entries) {
          expect(e.msg).not.toContain("\uFFFD");
          events.push(e.event);
        }
        if (!body.hasMore) break;
        cursor = body.nextCursor;
      }
      expect(events).toHaveLength(105);
      expect(events[0]).toBe("chunk.105");
      expect(events[104]).toBe("chunk.1");
    } finally {
      await h.cleanup();
    }
  });

  test("regression: SQL aggregations match exact counts, P95, streaks, JSON metrics, and frontmatter TTL cache", async () => {
    const h = await createTestHarness();
    try {
      const now = h.clock.now();
      // 1. Tool P95 over 21 samples (10..210 step 10) -> ceil(21 * 0.95) = 20th = 200
      for (let i = 1; i <= 21; i++) {
        h.telemetry.recordRuntimeEvent({
          category: "tool",
          name: "p95_tool",
          status: i <= 3 ? "failed" : "ok",
          durationMs: i * 10,
        });
      }
      // 2. Job consecutive failures ignore 'skipped'
      const jobSeq: Array<"ok" | "failed" | "skipped"> = ["ok", "failed", "skipped", "failed", "skipped"];
      for (let i = 0; i < jobSeq.length; i++) {
        h.clock.setTime(now + i * 1000);
        h.telemetry.recordRuntimeEvent({
          category: "job",
          name: "tidy",
          status: jobSeq[i]!,
          durationMs: 100 + i,
        });
      }
      // 3. Notifications + malformed metrics_json safety
      h.telemetry.recordRuntimeEvent({
        category: "notification",
        name: "wake",
        status: "degraded",
        metrics: { sentChannels: ["desktop"], failedChannels: ["bark", "ntfy"], suppressedReason: null },
      });
      h.telemetry.recordRuntimeEvent({
        category: "notification",
        name: "wake",
        status: "suppressed",
        code: "sleep_window",
        metrics: { sentChannels: [], failedChannels: [], suppressedReason: "sleep_window" },
      });
      h.db
        .query(
          `INSERT INTO runtime_events_stats (created_at, category, name, status, duration_ms, metrics_json)
           VALUES (?, 'notification', 'wake', 'failed', 0, '{broken-json')`,
        )
        .run(now);
      h.db
        .query(
          `INSERT INTO runtime_events_stats (created_at, category, name, status, duration_ms, metrics_json)
           VALUES (?, 'turn_timing', 'chat', 'ok', 1200, '{"lockWaitMs":50,"recallMs":150,"silent":true}')`,
        )
        .run(now);
      // 4. LLM weighted avg TTFT & P95
      for (const ttft of [100, 200, 300, 400, 500]) {
        h.telemetry.recordLlmCall({
          purpose: "chat",
          provider: "openai",
          model: "gpt-test",
          slot: "chat",
          status: "ok",
          durationMs: ttft + 50,
          ttftMs: ttft,
        });
      }
      h.telemetry.recordLlmCall({
        purpose: "tidy",
        provider: "openai",
        model: "gpt-test",
        slot: "memory_task",
        status: "error",
        durationMs: 90,
      });

      const tools = h.telemetry.getToolSummary(0);
      expect(tools[0]).toMatchObject({ name: "p95_tool", total: 21, failed: 3, p95DurationMs: 200 });
      const jobs = h.telemetry.getJobSummary(0);
      expect(jobs[0]).toMatchObject({ name: "tidy", total: 5, ok: 1, failed: 2, skipped: 2, consecutiveFailures: 2, lastStatus: "skipped" });
      const notif = h.telemetry.getNotificationSummary(0);
      expect(notif.total).toBe(3);
      expect(notif.sentCount).toBe(1);
      expect(notif.failedCount).toBe(2);
      expect(notif.suppressedCount).toBe(1);
      expect(notif.failedChannels.map((c) => c.channel).sort()).toEqual(["bark", "ntfy"]);
      expect(notif.suppressedReasons).toEqual([{ reason: "sleep_window", count: 1 }]);
      const turnLat = h.telemetry.getTurnLatencySummary(0);
      expect(turnLat.turnCount).toBe(1);
      expect(turnLat.silentCount).toBe(1);
      expect(turnLat.lockWaitMs).toEqual({ avgMs: 50, p95Ms: 50 });
      expect(turnLat.recallMs).toEqual({ avgMs: 150, p95Ms: 150 });
      const llm = h.telemetry.getLlmSummary(0);
      expect(llm.totalCalls).toBe(6);
      expect(llm.errorCount).toBe(1);
      expect(llm.avgTtftMs).toBe(300);
      expect(llm.p95TtftMs).toBe(500);
      expect(llm.byProviderModel[0]?.avgTtftMs).toBe(300);

      // 5. Frontmatter scan TTL cache (reuses within 60s, refreshes after 60s)
      const memDir = path.join(h.dataDir, "memory", "episodes");
      fs.mkdirSync(memDir, { recursive: true });
      const badCard = path.join(memDir, "bad.md");
      fs.writeFileSync(badCard, "---\nbad: [unclosed\n---\nbody\n", "utf8");
      h.clock.setTime(now + 10_000);
      const s1 = await (await h.app.request("/api/v1/diagnostics/summary", { headers: h.authHeaders })).json() as any;
      expect(s1.memory.frontmatterErrorCount).toBe(1);

      fs.rmSync(badCard);
      h.clock.setTime(now + 30_000);
      const s2 = await (await h.app.request("/api/v1/diagnostics/summary", { headers: h.authHeaders })).json() as any;
      expect(s2.memory.frontmatterErrorCount).toBe(1);

      h.clock.setTime(now + 75_000);
      const s3 = await (await h.app.request("/api/v1/diagnostics/summary", { headers: h.authHeaders })).json() as any;
      expect(s3.memory.frontmatterErrorCount).toBe(0);
    } finally {
      await h.cleanup();
    }
  });

  test("regression: diag.ts live mode prints error.code on export failure and revokes temp device", async () => {
    const tmpDir = await makeTempDir("psyber-diag-live-");
    let revokedIds: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/api/v1/auth/local-pair") {
          return Response.json({ token: "temp-tok", deviceId: "temp-dev-1" });
        }
        if (u.pathname === "/api/v1/diagnostics/summary") {
          return Response.json({
            generatedAt: Date.now(),
            rangeDays: 7,
            overallStatus: "ok",
            checks: [],
            process: { uptimeSec: 10, pid: 1, rssBytes: 100, heapUsedBytes: 50, eventLoopLagP95Ms: 1, uncaughtExceptions: 0, unhandledRejections: 0, droppedLogCount: 0, telemetryWriteErrors: 0 },
            storage: { sqliteBytes: 0, walBytes: 0, eventsCount: 0, mediaBytes: 0, mediaAssetCount: 0, logsBytes: 0, lastLocalBackupAt: null, lastLocalBackupStatus: "none", lastCloudBackupAt: null, lastCloudBackupStatus: "none", consecutiveBackupFailures: 0, memoryGitDirty: false, memoryGitIndexLock: false },
            memory: { activeCardsCount: 0, eligibleCardsCount: 0, vectorCoveredCount: 0, vectorCoverageRate: 1, frontmatterErrorCount: 0, disputedCardsCount: 0, embeddingConfigured: false, cursorLag: { daily_wrapup: { lagItems: 0, lagHours: 0, lastUpdatedAt: null }, bedtime: { lagItems: 0, lagHours: 0, lastUpdatedAt: null }, reflect_daily: { lagItems: 0, lagHours: 0, lastUpdatedAt: null }, reflect_weekly: { lagItems: 0, lagHours: 0, lastUpdatedAt: null } }, downgrades24h: { embeddingDegraded: 0, decisionErrors: 0, radarSkips: 0, unexpectedCacheMisses: 0 } },
            llm: { totalCalls: 0, errorCount: 0, errorRate: 0, fallbackCount: 0, unexpectedCacheMisses: 0, avgTtftMs: null, p95TtftMs: null, byPurpose: [], bySlot: [], byProviderModel: [] },
            turnLatency: { turnCount: 0, silentCount: 0, total: { avgMs: null, p95Ms: null }, lockWaitMs: { avgMs: null, p95Ms: null }, recallMs: { avgMs: null, p95Ms: null }, assembleMs: { avgMs: null, p95Ms: null }, mediaPrepMs: { avgMs: null, p95Ms: null }, ttftMs: { avgMs: null, p95Ms: null }, llmTotalMs: { avgMs: null, p95Ms: null }, toolsTotalMs: { avgMs: null, p95Ms: null }, persistMs: { avgMs: null, p95Ms: null } },
            jobs: [],
            tools: [],
            notifications: { total: 0, sentCount: 0, failedCount: 0, suppressedCount: 0, failedChannels: [], suppressedReasons: [] },
            upstream: [],
            connections: { sseOnlineTotal: 0, sseForeground: 0, sseBackground: 0, syncResetCount: 0, mcpServers: [], cowatchActive: false, cowatchRecoveries: 0 },
          });
        }
        if (u.pathname === "/api/v1/diagnostics/export") {
          return Response.json(
            { error: { code: "DIAGNOSTICS_REDACTION_FAILED", message: "blocked" } },
            { status: 500 },
          );
        }
        if (u.pathname === "/api/v1/settings" && req.method === "PATCH") {
          const body = (await req.json()) as { revokeDeviceIds?: string[] };
          revokedIds = body.revokeDeviceIds ?? [];
          return Response.json({ ok: true });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      await initDataDir(tmpDir);
      fs.writeFileSync(
        path.join(tmpDir, "local_pair.json"),
        JSON.stringify({ secret: "s", port: server.port, host: "0.0.0.0", protocol: "http" }),
      );
      const exportFile = path.join(tmpDir, "should-not-exist.json");
      const proc = Bun.spawn(
        ["bun", "run", "scripts/diag.ts", "--data-dir", tmpDir, "--export", exportFile],
        {
          cwd: path.resolve(import.meta.dir, ".."),
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, PSYBER_DATA_DIR: tmpDir },
        },
      );
      const [stderr, exitCode] = await Promise.all([
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(exitCode).toBe(1);
      expect(stderr).toContain("DIAGNOSTICS_REDACTION_FAILED");
      expect(fs.existsSync(exportFile)).toBe(false);
      expect(revokedIds).toEqual(["temp-dev-1"]);
    } finally {
      server.stop(true);
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
