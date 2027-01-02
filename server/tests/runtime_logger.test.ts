import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hashBearerToken } from "../src/api/app.ts";
import { VirtualClock } from "../src/core/clock.ts";
import {
  DEFAULT_DIAGNOSTICS_CONFIG,
  mergeDiagnosticsConfig,
  saveConfig,
} from "../src/core/config.ts";
import {
  FileRuntimeLogger,
  MemoryLogger,
  NoopLogger,
  ProcessCrashReporter,
  noopLogger,
  sanitizeLogError,
  sanitizeLogMeta,
  sanitizeLogPath,
  sanitizeLogUrl,
  writeCrashLogSync,
} from "../src/core/logger.ts";
import { AsyncMutex } from "../src/core/mutex.ts";
import { analyzeBashCommand, buildBashPolicy } from "../src/extensions/bash.ts";
import { registerFsTools } from "../src/extensions/fs_tools.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import { NotificationHub } from "../src/notifications/hub.ts";
import { ToolRegistry, type ToolExecutionContext } from "../src/tools/registry.ts";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeToolCtx(): ToolExecutionContext {
  return {
    turnId: "turn-log-1",
    sessionId: "sess-log-1",
    mode: "chat",
    touchedMemoryPaths: new Set<string>(),
    expressionCount: 0,
    expressions: [],
  };
}

describe("Spec 15 Slice 1 · 统一运行日志与安全边界", () => {
  test("sanitizeLogPath / sanitizeLogUrl / sanitizeLogError / sanitizeLogMeta 全面阻断凭证、路径与原文泄露", () => {
    const dataDir = "/tmp/psyber-synth-data";
    const fakeAnthropic = "sk-ant-api03-SECRETVALUE1234567890abcdefghijklmnop";
    const fakeOpenAi = "sk-proj-ANOTHERSECRET1234567890abcdefghijklmnop";
    const fakeJwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyMTIzNDU2Nzg5MCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const fakeBearer = "Bearer abcdefghijklmnopqrstuvwxyz123456";

    // 受保护路径整段折叠，绝不保留文件名
    expect(sanitizeLogPath(`${dataDir}/private/secret-title.md`, dataDir)).toBe("[private]");
    expect(sanitizeLogPath(`${dataDir}/user_drawer/note.md`, dataDir)).toBe("[user_drawer]");
    expect(sanitizeLogPath(`${dataDir}/desk/draft.md`, dataDir)).toBe("[desk]");
    expect(sanitizeLogPath(`${dataDir}/library/music/song.mp3`, dataDir)).toBe("[library]");
    expect(sanitizeLogPath("private/secret-title.md", dataDir)).toBe("[private]");
    expect(sanitizeLogPath("user_drawer/note.md", dataDir)).toBe("[user_drawer]");
    expect(sanitizeLogPath("desk/draft.md", dataDir)).toBe("[desk]");
    expect(sanitizeLogPath("library/music/song.mp3", dataDir)).toBe("[library]");
    expect(sanitizeLogPath(`${dataDir}/memory/core/self.md`, dataDir)).toBe(
      "<dataDir>/memory/core/self.md",
    );
    expect(sanitizeLogPath(path.join(os.homedir(), ".psyber", "custom", "x.json"))).toBe(
      "~/.psyber/custom/x.json",
    );

    // URL 剥离账密、query、hash、媒体文件名与高熵 ID
    const cleanedUrl = sanitizeLogUrl(
      "https://user:superpass@media.example.com/library/music/favorite-song.mp3?token=abc&sig=123#frag",
    );
    expect(cleanedUrl).toBe("https://media.example.com/[library]");
    expect(cleanedUrl).not.toContain("user");
    expect(cleanedUrl).not.toContain("superpass");
    expect(cleanedUrl).not.toContain("favorite-song");
    expect(cleanedUrl).not.toContain("token=");
    expect(cleanedUrl).not.toContain("#frag");

    const cleanedApiUrl = sanitizeLogUrl(
      "https://api.example.com/v1/items/550e8400-e29b-41d4-a716-446655440000/track.mp3?k=v",
    );
    expect(cleanedApiUrl).toBe("https://api.example.com/v1/items/:id/[file]");

    // sanitizeLogError 剥离 JSON body、长引文与凭证，并截断至 ≤ 160 字符
    const noisyErr = Object.assign(
      new Error(
        `Upstream failed with body {"prompt":"这是绝不能进日志的私人对话原文很长很长","key":"${fakeAnthropic}"} and "这是一段非常非常长的引文不应该出现在运行日志里的原文内容" Authorization: ${fakeBearer} ${fakeOpenAi} ${fakeJwt} ${"x".repeat(300)}`,
      ),
      { status: 502 },
    );
    const sanitizedErr = sanitizeLogError(noisyErr, dataDir);
    expect(sanitizedErr.status).toBe(502);
    expect(sanitizedErr.code).toBe("HTTP_502");
    expect(Array.from(sanitizedErr.summary).length).toBeLessThanOrEqual(160);
    expect(sanitizedErr.summary).not.toContain(fakeAnthropic);
    expect(sanitizedErr.summary).not.toContain(fakeOpenAi);
    expect(sanitizedErr.summary).not.toContain(fakeJwt);
    expect(sanitizedErr.summary).not.toContain("abcdefghijklmnopqrstuvwxyz123456");
    expect(sanitizedErr.summary).not.toContain("私人对话原文");
    expect(sanitizedErr.summary).not.toContain("不应该出现在运行日志里的原文内容");

    // sanitizeLogMeta 递归脱敏敏感键、路径、URL，保留 token 计数字段，并严格封顶 ≤ 2 KiB
    const largeMeta: Record<string, unknown> = {
      docPath: `${dataDir}/private/secret-title.md`,
      secretPath: `${dataDir}/private/secret-title.md`,
      drawerPath: "user_drawer/note.md",
      endpoint: "https://api.example.com/songs/my-secret-song.mp3?auth=xyz",
      apiKey: fakeAnthropic,
      token: "custom-raw-token-value-12345",
      inputTokens: 1234,
      maxTokens: 4096,
      jwtField: fakeJwt,
    };
    for (let i = 0; i < 20; i++) {
      largeMeta[`blob_${i}`] = `item-${i}-${"中".repeat(120)}`;
    }
    const cleanMeta = sanitizeLogMeta(largeMeta, dataDir)!;
    expect(cleanMeta.docPath).toBe("[private]");
    expect(cleanMeta.secretPath).toBe("[已隐藏]");
    expect(cleanMeta.drawerPath).toBe("[user_drawer]");
    expect(cleanMeta.endpoint).toBe("https://api.example.com/songs/[file]");
    expect(cleanMeta.apiKey).toBe("[已隐藏]");
    expect(cleanMeta.token).toBe("[已隐藏]");
    expect(cleanMeta.inputTokens).toBe(1234);
    expect(cleanMeta.maxTokens).toBe(4096);
    expect(JSON.stringify(cleanMeta)).not.toContain(fakeAnthropic);
    expect(JSON.stringify(cleanMeta)).not.toContain(fakeJwt);
    expect(JSON.stringify(cleanMeta)).not.toContain("secret-title.md");
    expect(JSON.stringify(cleanMeta)).not.toContain("my-secret-song");
    expect(Buffer.byteLength(JSON.stringify(cleanMeta), "utf8")).toBeLessThanOrEqual(2048);
  });

  test("NoopLogger 与 MemoryLogger 零落盘隔离，且 msg 长度封顶 ≤ 240 字符", () => {
    expect(noopLogger).toBeInstanceOf(NoopLogger);
    expect(noopLogger.getStats()).toEqual({ droppedLogCount: 0, writeErrors: 0 });
    noopLogger.error("boot", "test.noop", "should not write");

    const clock = new VirtualClock(1_767_321_600_000, "Asia/Shanghai");
    const mem = new MemoryLogger({ clock, dataDir: "/tmp/nonexistent-mem-logger" });
    mem.warn("recall", "recall.embedding_degraded", `${"长".repeat(320)} private/secret-title.md`, {
      meta: { key: "sk-proj-1234567890abcdefghijklmnop" },
    });
    const entries = mem.getEntries();
    expect(entries.length).toBe(1);
    expect(entries[0]!.ts).toBe(1_767_321_600_000);
    expect(Array.from(entries[0]!.msg).length).toBeLessThanOrEqual(240);
    expect(entries[0]!.msg).not.toContain("secret-title.md");
    expect(JSON.stringify(entries[0]!.meta)).not.toContain("sk-proj-1234567890abcdefghijklmnop");
    mem.clear();
    expect(mem.getEntries().length).toBe(0);
  });

  test("FileRuntimeLogger 轮转上限、appendOnly 不轮转、零 stdout 污染与队列溢出计数", async () => {
    const tmpDir = await makeTempDir("psyber-log-rotate-");
    const stdoutWrites: string[] = [];
    const stderrWrites: string[] = [];
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    (process.stdout as { write: typeof process.stdout.write }).write = ((chunk: string | Uint8Array) => {
      stdoutWrites.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;

    try {
      const clock = new VirtualClock(1_767_321_600_000, "Asia/Shanghai");
      // 1. rotateEnabled: true，logMaxFileMb=1, logMaxFiles=3，触发多次轮转
      const logger = new FileRuntimeLogger({
        dataDir: tmpDir,
        clock,
        rotateEnabled: true,
        config: {
          enabled: true,
          fileLevel: "debug",
          consoleLevel: "warn",
          logMaxFileMb: 1,
          logMaxFiles: 3,
        },
        stderr: (chunk) => stderrWrites.push(chunk),
      });

      const filler = "a".repeat(220);
      // 写入足够多条并适度让出事件循环，验证异步批刷与同步 flush 交错时均能正确轮转至 .1/.2 且封顶 ≤ 3
      for (let i = 0; i < 9_000; i++) {
        logger.info("engine", "test.bulk", `${i}-${filler}`);
        if (i % 500 === 499) {
          logger.flushSync();
          await new Promise((r) => setTimeout(r, 2));
        }
      }
      logger.error("engine", "test.error", "触发同步落盘错误记录");
      logger.close();

      expect(stdoutWrites.length).toBe(0);
      expect(stderrWrites.length).toBe(1);
      expect(stderrWrites[0]).toContain("test.error");

      const logsDir = path.join(tmpDir, "logs");
      const files = (await fs.readdir(logsDir)).sort();
      expect(files).toContain("system.jsonl");
      expect(files).toContain("system.jsonl.1");
      expect(files).toContain("system.jsonl.2");
      expect(files).not.toContain("system.jsonl.3");
      expect(files.length).toBeLessThanOrEqual(3);

      // 2. rotateEnabled: false（CLI 模式）超过 1 MiB 也绝不 rename/轮转
      const cliDir = await makeTempDir("psyber-log-cli-");
      try {
        const cliLogger = new FileRuntimeLogger({
          dataDir: cliDir,
          clock,
          rotateEnabled: false,
          config: {
            enabled: true,
            fileLevel: "info",
            consoleLevel: "error",
            logMaxFileMb: 1,
            logMaxFiles: 3,
          },
          stderr: (chunk) => stderrWrites.push(chunk),
        });
        for (let i = 0; i < 4_500; i++) {
          cliLogger.info("boot", "cli.bulk", `${i}-${filler}`);
          if (i % 500 === 499) {
            cliLogger.flushSync();
          }
        }
        cliLogger.close();
        const cliFiles = await fs.readdir(path.join(cliDir, "logs"));
        expect(cliFiles).toEqual(["system.jsonl"]);
        const st = await fs.stat(path.join(cliDir, "logs", "system.jsonl"));
        expect(st.size).toBeGreaterThan(1024 * 1024);
      } finally {
        await fs.rm(cliDir, { recursive: true, force: true });
      }

      // 3. 队列溢出丢弃最旧 debug/info 并累计 droppedLogCount
      const overflowDir = await makeTempDir("psyber-log-overflow-");
      try {
        const overflowLogger = new FileRuntimeLogger({
          dataDir: overflowDir,
          clock,
          rotateEnabled: true,
          config: {
            enabled: true,
            fileLevel: "debug",
            consoleLevel: "error",
            logMaxFileMb: 4,
            logMaxFiles: 3,
          },
          stderr: (chunk) => stderrWrites.push(chunk),
        });
        // 先压入 32 条触发一次异步批刷占住 inFlight，确保后续 warn 与 debug 留在内存中真实触发溢出淘汰
        for (let i = 0; i < 32; i++) {
          overflowLogger.debug("engine", "test.prime", `p-${i}`);
        }
        overflowLogger.warn("engine", "test.keep_warn", "must-survive");
        for (let i = 0; i < 1_100; i++) {
          overflowLogger.debug("engine", "test.q", `m-${i}`);
        }
        expect(overflowLogger.getStats().droppedLogCount).toBeGreaterThanOrEqual(50);
        overflowLogger.close();
        const overflowContent = await fs.readFile(path.join(overflowDir, "logs", "system.jsonl"), "utf8");
        expect(overflowContent).toContain("test.keep_warn");
      } finally {
        await fs.rm(overflowDir, { recursive: true, force: true });
      }
    } finally {
      (process.stdout as { write: typeof process.stdout.write }).write = origStdoutWrite;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("崩溃日志豁免 diagnostics.enabled = false，三阶段上报器无缝升级", async () => {
    const tmpDir = await makeTempDir("psyber-log-crash-");
    const stderrWrites: string[] = [];
    try {
      const clock = new VirtualClock(1_767_321_600_000, "Asia/Shanghai");

      // Stage 0: 尚未绑定 dataDir，仅写 stderr
      const reporter = new ProcessCrashReporter({
        clock,
        stderr: (chunk) => stderrWrites.push(chunk),
      });
      reporter.report("process.uncaught_exception", new Error("stage0 sk-proj-SECRET1234567890abcdefghij"));
      expect(stderrWrites.length).toBe(1);
      expect(stderrWrites[0]).not.toContain("SECRET1234567890");
      expect(await fs.stat(path.join(tmpDir, "logs", "system.jsonl")).catch(() => null)).toBeNull();

      // Stage 1a: 绑定 dataDir，即使无 FileRuntimeLogger 也同步落盘 system.jsonl
      reporter.setDataDir(tmpDir);
      const longErr = new Error("stage1a boom private/secret-title.md");
      longErr.stack = `Error: stage1a boom\n${"at fn (/tmp/app.ts:1:1)\n".repeat(120)}`;
      reporter.report("process.unhandled_rejection", longErr);

      // Stage 1b: 绑定 enabled=false 的 FileRuntimeLogger，常规日志不落盘，但 logCrash 必须落盘
      const logger = new FileRuntimeLogger({
        dataDir: tmpDir,
        clock,
        rotateEnabled: true,
        config: {
          enabled: false,
          fileLevel: "error",
          consoleLevel: "error",
          logMaxFileMb: 4,
          logMaxFiles: 3,
        },
        stderr: (chunk) => stderrWrites.push(chunk),
      });
      logger.error("engine", "should.skip", "disabled logger should skip this");
      reporter.setLogger(logger);
      reporter.report("process.uncaught_exception", new Error("stage1b crash sk-ant-api03-1234567890abcdefghijklmno"));
      logger.close();

      // 直接调用 writeCrashLogSync 也豁免
      writeCrashLogSync(tmpDir, "process.unhandled_rejection", new Error("direct crash"), clock.now(), {
        stderr: (chunk) => stderrWrites.push(chunk),
      });

      const content = await fs.readFile(path.join(tmpDir, "logs", "system.jsonl"), "utf8");
      const lines = content
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event: string; meta?: { stack?: string } });
      expect(lines.length).toBe(3);
      expect(lines.map((l) => l.event)).toEqual([
        "process.unhandled_rejection",
        "process.uncaught_exception",
        "process.unhandled_rejection",
      ]);
      expect(content).not.toContain("should.skip");
      expect(content).not.toContain("secret-title.md");
      expect(content).not.toContain("1234567890abcdefghijklmno");
      expect(Array.from(lines[0]!.meta?.stack ?? "").length).toBeLessThanOrEqual(1_500);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("日志目录不可写时静默降级、累计 writeErrors 且 60s 内节流 stderr 告警", async () => {
    const tmpDir = await makeTempDir("psyber-log-ro-");
    const stderrWrites: string[] = [];
    try {
      // 用同名普通文件占位 logs，确保 mkdir/appendFile 稳定失败（无视当前用户权限）
      await fs.writeFile(path.join(tmpDir, "logs"), "not-a-directory", "utf8");
      const clock = new VirtualClock(1_767_321_600_000, "Asia/Shanghai");
      const logger = new FileRuntimeLogger({
        dataDir: tmpDir,
        clock,
        rotateEnabled: true,
        config: {
          enabled: true,
          fileLevel: "info",
          consoleLevel: "error",
          logMaxFileMb: 4,
          logMaxFiles: 3,
        },
        stderr: (chunk) => stderrWrites.push(chunk),
      });

      logger.error("boot", "err.1", "first");
      logger.error("boot", "err.2", "second");
      expect(logger.getStats().writeErrors).toBe(2);
      const writeWarnCount1 = stderrWrites.filter((s) => s.includes("logger.write_failed")).length;
      expect(writeWarnCount1).toBe(1);

      clock.advance(60_000);
      logger.error("boot", "err.3", "third");
      expect(logger.getStats().writeErrors).toBe(3);
      const writeWarnCount2 = stderrWrites.filter((s) => s.includes("logger.write_failed")).length;
      expect(writeWarnCount2).toBe(2);
      logger.close();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("bash 与 fs_* 硬拦截 <dataDir>/logs 及其 jsonl 文件，不误伤 desk 内同名普通目录", async () => {
    const dataDir = await makeTempDir("psyber-log-guard-");
    try {
      await fs.mkdir(path.join(dataDir, "desk", "logs"), { recursive: true });
      await fs.mkdir(path.join(dataDir, "logs"), { recursive: true });
      await fs.writeFile(path.join(dataDir, "desk", "logs", "app.log"), "ok", "utf8");
      for (const name of ["system.jsonl", "pulse.jsonl", "review.jsonl", "perception.jsonl"]) {
        await fs.writeFile(path.join(dataDir, "logs", name), "{}\n", "utf8");
      }

      const policy = await buildBashPolicy(dataDir);
      const cwd = policy.deskDir;

      for (const name of ["system.jsonl", "pulse.jsonl", "review.jsonl", "perception.jsonl"]) {
        const abs = path.join(dataDir, "logs", name);
        expect((await analyzeBashCommand(`cat ${abs}`, cwd, policy)).decision).toBe("block");
        expect((await analyzeBashCommand(`cat logs/${name}`, cwd, policy)).decision).toBe("block");
        expect((await analyzeBashCommand(`cat ../logs/${name}`, cwd, policy)).decision).toBe("block");
      }
      expect((await analyzeBashCommand(`ls ${path.join(dataDir, "logs")}`, cwd, policy)).decision).toBe(
        "block",
      );
      expect((await analyzeBashCommand("ls logs", policy.dataDir, policy)).decision).toBe("block");

      // desk 下普通项目 logs/app.log 仍可正常只读放行
      expect((await analyzeBashCommand("cat logs/app.log", cwd, policy)).decision).toBe("auto");

      // fs_* 工具同样硬拦截 <dataDir>/logs/*
      const registry = new ToolRegistry();
      registerFsTools(registry, {
        dataDir,
        getConfig: () =>
          ({
            instanceId: "test-inst",
            timezone: "Asia/Shanghai",
            door: { state: "open", note: null, updatedAt: 0 },
            auth: { devices: [] },
          }),
      });
      const fsRead = registry.get("fs_read")!;
      const fsWrite = registry.get("fs_write")!;
      const readRes = await fsRead.execute(
        { space: "desk", path: path.join(dataDir, "logs", "system.jsonl") },
        makeToolCtx(),
      );
      expect(readRes.ok).toBe(false);
      const writeRes = await fsWrite.execute(
        { space: "desk", path: path.join(dataDir, "logs", "pulse.jsonl"), content: "tamper" },
        makeToolCtx(),
      );
      expect(writeRes.ok).toBe(false);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("mergeDiagnosticsConfig 边界裁剪与 GET/PATCH /api/v1/settings 校验及热更新生效", async () => {
    expect(mergeDiagnosticsConfig()).toEqual(DEFAULT_DIAGNOSTICS_CONFIG);
    expect(
      mergeDiagnosticsConfig(undefined, {
        logMaxFileMb: 999,
        logMaxFiles: 0,
        retentionDays: 3,
        slowLockMs: 10,
        slowTurnMs: 999_999,
        fileLevel: "debug",
        consoleLevel: "error",
        enabled: false,
      }),
    ).toEqual({
      enabled: false,
      fileLevel: "debug",
      consoleLevel: "error",
      logMaxFileMb: 20,
      logMaxFiles: 1,
      retentionDays: 7,
      slowLockMs: 200,
      slowTurnMs: 120_000,
    });

    const dataDir = await makeTempDir("psyber-diag-settings-");
    const clock = new VirtualClock(1_767_321_600_000, "Asia/Shanghai");
    const token = "diag-test-token-123456";
    const memLogger = new MemoryLogger({ clock, dataDir });
    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      logger: memLogger,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
    });

    try {
      runtime.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Test Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);

      const getRes = await runtime.app.request("/api/v1/settings", {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as { diagnostics: typeof DEFAULT_DIAGNOSTICS_CONFIG };
      expect(getJson.diagnostics).toEqual(DEFAULT_DIAGNOSTICS_CONFIG);

      // 非法范围 / 非法枚举返回 400
      for (const bad of [
        { fileLevel: "verbose" },
        { consoleLevel: "fatal" },
        { logMaxFileMb: 21 },
        { logMaxFiles: 0 },
        { retentionDays: 6 },
        { slowLockMs: 100 },
        { slowTurnMs: 1000 },
        { logMaxFileMb: 2.5 },
      ]) {
        const badRes = await runtime.app.request("/api/v1/settings", {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ diagnostics: bad }),
        });
        expect(badRes.status).toBe(400);
      }

      // 合法 PATCH 立即热更新 MemoryLogger（fileLevel 升至 warn 后 info 被过滤）
      const patchRes = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          diagnostics: {
            fileLevel: "warn",
            consoleLevel: "error",
            logMaxFileMb: 6,
            logMaxFiles: 5,
            retentionDays: 45,
            slowLockMs: 1500,
            slowTurnMs: 20000,
          },
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as {
        settings: { diagnostics: typeof DEFAULT_DIAGNOSTICS_CONFIG };
      };
      expect(patchJson.settings.diagnostics.fileLevel).toBe("warn");
      expect(patchJson.settings.diagnostics.logMaxFileMb).toBe(6);

      memLogger.clear();
      runtime.logger.info("api", "test.info_filtered", "should be filtered");
      runtime.logger.warn("api", "test.warn_kept", "should be recorded");
      expect(memLogger.getEntries().map((e) => e.event)).toEqual(["test.warn_kept"]);
    } finally {
      await runtime.stop({ waitTimeoutMs: 1000 });
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("NotificationHub 与 AsyncMutex 静默降级及慢锁告警事件正确上报", async () => {
    const clock = new VirtualClock(1_767_321_600_000, "Asia/Shanghai");
    const mem = new MemoryLogger({ clock });

    const hub = new NotificationHub({
      clock,
      logger: mem,
      hasActiveForegroundClient: () => false,
      getConfig: () => ({
        instanceId: "inst-n",
        timezone: "Asia/Shanghai",
        door: { state: "open", note: null, updatedAt: 0 },
        auth: { devices: [] },
        notifications: {
          desktop: { enabled: false },
          webhook: { enabled: true, url: "https://hook.example.com/notify?secret=xyz" },
          bark: { enabled: false },
          ntfy: { enabled: false, topic: "" },
        },
      }),
      fetchImpl: (async () =>
        new Response("nope sk-proj-1234567890abcdefghij", { status: 500 })) as unknown as typeof fetch,
    });

    const failRes = await hub.notify({ kind: "wake", title: "hi", body: "secret body", turnId: "t1" });
    expect(failRes.failedChannels).toEqual(["webhook"]);
    const entries = mem.getEntries();
    expect(entries.some((e) => e.event === "notify.failed" && e.level === "warn")).toBe(true);
    expect(JSON.stringify(entries)).not.toContain("secret body");

    // 验证 AsyncMutex 慢等待告警
    const mutex = new AsyncMutex({
      now: () => clock.now(),
      getSlowWaitMs: () => 2000,
      onSlowWait: (waitMs) => {
        mem.warn("engine", "lock.slow_wait", "互斥锁等待超时", { durationMs: waitMs });
      },
    });
    let releaseFirst!: () => void;
    const first = mutex.runExclusive(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    const second = mutex.runExclusive(async () => {});
    await Promise.resolve();
    clock.advance(2500);
    releaseFirst();
    await Promise.all([first, second]);
    expect(mem.getEntries().some((e) => e.event === "lock.slow_wait" && e.durationMs === 2500)).toBe(
      true,
    );
  });

  test("审查回归：crash stack 头脱敏、code 密钥拦截、Windows/空格/多协议 URL/macOS realpath、非字符串敏感键、并发刷盘、失败 PATCH 不污染、bash desk 放行", async () => {
    const tmpRoot = await makeTempDir("psyber-log-review-");
    const stderrWrites: string[] = [];
    try {
      const clock = new VirtualClock(1_767_321_600_000, "Asia/Shanghai");
      const fakeSecret = "sk-ant-api03-REVIEWSECRET1234567890abcdefghijklmno";

      // 1. crash stack 头部回显 prompt / JSON body / secret 时被替换成 sanitized summary
      const crashErr = new Error(
        `Boom {"prompt":"绝对不能泄露的私人对话原文","key":"${fakeSecret}"} "很长很长的原始引文绝对不能出现在堆栈头部"`,
      );
      crashErr.stack = `${crashErr.name}: ${crashErr.message}\n    at foo (${path.join(tmpRoot, "memory", "core", "self.md")}:1:1)\n    at bar (${path.join(tmpRoot, "private", "secret-diary.md")}:2:2)`;
      const crashEntry = writeCrashLogSync(tmpRoot, "process.uncaught_exception", crashErr, clock.now(), {
        stderr: (chunk) => stderrWrites.push(chunk),
      });
      const stack = String(crashEntry.meta?.stack ?? "");
      expect(stack).not.toContain(fakeSecret);
      expect(stack).not.toContain("绝对不能泄露的私人对话原文");
      expect(stack).not.toContain("绝对不能出现在堆栈头部");
      expect(stack).not.toContain("secret-diary.md");
      expect(stack).toContain("[private]");
      expect(stack).toContain("<dataDir>/memory/core/self.md");
      expect(Array.from(stack).length).toBeLessThanOrEqual(1_500);

      // 2. input.code 匹配 SAFE_CODE_RE 但实际含密钥时被替换为 REDACTED
      const mem = new MemoryLogger({ clock, dataDir: tmpRoot });
      mem.warn("llm", "test.code_secret", "测试 code 脱敏", {
        code: "sk-ant-api03-1234567890abcdefghijklmnop",
        meta: {
          winPath: "C:\\Users\\demo\\.psyber\\private\\secret-title.md",
          spacedProtected: "private/my secret diary.md",
          wsUrl: "wss://user:pass@stream.example.com/library/music/song.mp3?token=abc#h",
          ftpUrl: "ftp://host.example.com/desk/draft.md?k=v",
          fileUrl: `file://${path.join(tmpRoot, "private", "hidden.md")}`,
          fileSelfUrl: `file://${path.join(tmpRoot, "memory", "core", "self.md")}`,
          nestedSecretObj: undefined,
          apiKey: { nested: "xyz-secret-object" },
          secret: ["a", "b"],
        },
      });
      const entry = mem.getEntries()[0]!;
      expect(entry.code).toBe("REDACTED");
      const meta = entry.meta!;
      expect(meta.winPath).toBe("[private]");
      expect(meta.spacedProtected).toBe("[private]");
      expect(meta.wsUrl).toBe("wss://stream.example.com/[library]");
      expect(meta.ftpUrl).toBe("ftp://host.example.com/[desk]");
      expect(meta.fileUrl).toBe("[private]");
      expect(meta.fileSelfUrl).toBe("<dataDir>/memory/core/self.md");
      expect(meta.apiKey).toBe("[已隐藏]");
      expect(meta.secret).toBe("[已隐藏]");
      const serialized = JSON.stringify(entry);
      expect(serialized).not.toContain("my secret diary");
      expect(serialized).not.toContain("secret-title.md");
      expect(serialized).not.toContain("hidden.md");
      expect(serialized).not.toContain("xyz-secret-object");

      // 3. macOS /private/var/... 真实路径下 dataDir 普通子路径不被误折为 [private]
      const realTmpRoot = await fs.realpath(tmpRoot);
      const selfReal = path.join(realTmpRoot, "memory", "core", "self.md");
      expect(sanitizeLogPath(selfReal, tmpRoot)).toBe("<dataDir>/memory/core/self.md");
      expect(sanitizeLogPath(path.join(realTmpRoot, "private", "x.md"), tmpRoot)).toBe("[private]");

      // 3b. 带空格私密文件名整段折叠，避免半截脱敏绕过日志清洗与导出门禁
      const spacedErr1 = sanitizeLogError(
        new Error(`read failed ${path.join(tmpRoot, "private", "my secret diary.md")} ENOENT`),
        tmpRoot,
      );
      expect(spacedErr1.summary).toBe("read failed [private] ENOENT");
      expect(spacedErr1.summary).not.toContain("secret");
      expect(spacedErr1.summary).not.toContain("diary");

      const spacedErr2 = sanitizeLogError(
        new Error("open user_drawer/2026 diary note.md failed"),
        tmpRoot,
      );
      expect(spacedErr2.summary).toBe("open [user_drawer] failed");
      expect(spacedErr2.summary).not.toContain("diary");
      expect(spacedErr2.summary).not.toContain("note.md");

      const spacedErr3 = sanitizeLogError(
        new Error(`open ${path.join(realTmpRoot, "private", "folder with spaces", "sub file.sealed")} failed`),
        tmpRoot,
      );
      expect(spacedErr3.summary).toBe("open [private] failed");
      expect(spacedErr3.summary).not.toContain("folder with spaces");
      expect(spacedErr3.summary).not.toContain("sub file");

      // 4. 并发 info 批刷 + error 同步刷 + close + 轮转（零丢失、无轮转损坏、close 后不再写）
      const raceDir = await makeTempDir("psyber-log-race-");
      try {
        const raceLogger = new FileRuntimeLogger({
          dataDir: raceDir,
          clock,
          rotateEnabled: true,
          config: {
            enabled: true,
            fileLevel: "info",
            consoleLevel: "error",
            logMaxFileMb: 1,
            logMaxFiles: 2,
          },
          stderr: (chunk) => stderrWrites.push(chunk),
        });
        const expectedEvents = new Set<string>();
        const payloadPad = "p".repeat(160);
        for (let i = 0; i < 400; i++) {
          const ev = `race.info.${i}`;
          expectedEvents.add(ev);
          raceLogger.info("engine", ev, `${i}-${payloadPad}`);
          if (i % 50 === 25) {
            const errEv = `race.error.${i}`;
            expectedEvents.add(errEv);
            raceLogger.error("engine", errEv, `err-${i}-${payloadPad}`);
          }
        }
        raceLogger.close();
        raceLogger.info("engine", "race.after_close", "should-not-appear");
        // 等待已发起的异步 appendFile 落定
        await new Promise((r) => setTimeout(r, 80));

        const raceFiles = await fs.readdir(path.join(raceDir, "logs"));
        expect(raceFiles.length).toBeLessThanOrEqual(2);
        const foundEvents = new Set<string>();
        for (const f of raceFiles) {
          const text = await fs.readFile(path.join(raceDir, "logs", f), "utf8");
          expect(text).not.toContain("race.after_close");
          for (const line of text.trim().split("\n").filter(Boolean)) {
            const parsed = JSON.parse(line) as { event: string };
            foundEvents.add(parsed.event);
          }
        }
        for (const ev of expectedEvents) {
          expect(foundEvents.has(ev)).toBe(true);
        }
      } finally {
        await fs.rm(raceDir, { recursive: true, force: true });
      }

      // 5. PATCH /api/v1/settings 含合法 diagnostics + 非法其他字段时不得提前变更在线 logger 配置
      const settingsDir = await makeTempDir("psyber-diag-atomic-");
      const token = "diag-atomic-token-123456";
      const liveLogger = new MemoryLogger({ clock, dataDir: settingsDir });
      const runtime = await bootPsyberRuntime({
        dataDir: settingsDir,
        clock,
        logger: liveLogger,
        startHeartbeatTimer: false,
        catchUpMissedBedtime: false,
      });
      try {
        runtime.config.auth.devices.push({
          deviceId: "dev-atomic",
          tokenHash: hashBearerToken(token),
          deviceName: "Test Mac",
          platform: "macos",
          createdAt: clock.now(),
          lastSeenAt: clock.now(),
        });
        await saveConfig(settingsDir, runtime.config);

        const badPatch = await runtime.app.request("/api/v1/settings", {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            diagnostics: { fileLevel: "error", enabled: false },
            llm: { maxInlineVideoDurationSec: 999999 },
          }),
        });
        expect(badPatch.status).toBe(400);

        liveLogger.clear();
        runtime.logger.info("api", "atomic.info_still_logged", "logger must not mutate on failed patch");
        expect(liveLogger.getEntries().map((e) => e.event)).toEqual(["atomic.info_still_logged"]);
      } finally {
        await runtime.stop({ waitTimeoutMs: 1000 });
        await fs.rm(settingsDir, { recursive: true, force: true });
      }

      // 6. bash 放行 desk/my-app/logs/system.jsonl，同时仍拦截 dataDir logs 与 ~/.psyber/*/logs/*
      const bashDir = await makeTempDir("psyber-bash-desk-logs-");
      try {
        await fs.mkdir(path.join(bashDir, "desk", "my-app", "logs"), { recursive: true });
        await fs.writeFile(
          path.join(bashDir, "desk", "my-app", "logs", "system.jsonl"),
          "{}\n",
          "utf8",
        );
        const policy = await buildBashPolicy(bashDir);
        const cwd = policy.deskDir;
        expect((await analyzeBashCommand("cat my-app/logs/system.jsonl", cwd, policy)).decision).toBe(
          "auto",
        );
        expect(
          (await analyzeBashCommand("cat desk/my-app/logs/system.jsonl", policy.dataDir, policy))
            .decision,
        ).toBe("confirm");
        expect(
          (await analyzeBashCommand(`cat ${path.join(bashDir, "logs", "system.jsonl")}`, cwd, policy))
            .decision,
        ).toBe("block");
        expect((await analyzeBashCommand("cat logs/system.jsonl", cwd, policy)).decision).toBe("block");
        expect(
          (await analyzeBashCommand("cat ~/.psyber/test/logs/system.jsonl", cwd, policy)).decision,
        ).toBe("block");
      } finally {
        await fs.rm(bashDir, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
