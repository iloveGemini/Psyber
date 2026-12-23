import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BackupError,
  decryptBuffer,
  encryptBuffer,
  encryptBufferAsync,
  getCloudBackupStatus,
  inspectEncryptedSnapshot,
  performCloudBackup,
  restoreFromEncryptedSnapshot,
  rotateCloudSnapshots,
  stageEncryptedSnapshotRestore,
} from "../src/core/backup.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { loadOrCreateConfig, mergeMemoryMcpConfig } from "../src/core/config.ts";
import { loadCredentials, saveCredentials } from "../src/core/credentials.ts";
import { openDatabase } from "../src/core/db.ts";
import { bootPsyberRuntime, type PsyberRuntime } from "../src/index.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const cleanupDirs: string[] = [];
const activeRuntimes: PsyberRuntime[] = [];

async function makeTempDir(prefix = "psyber-cloud-backup-test-"): Promise<string> {
  const dir = path.join(os.tmpdir(), `${prefix}${crypto.randomUUID()}`);
  await fs.mkdir(dir, { recursive: true });
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeRuntimes.length > 0) {
    const rt = activeRuntimes.pop()!;
    await rt.stop().catch(() => {});
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("核心快照加密与解密（AES-256-GCM + scrypt）", () => {
  test("正常往返加解密、8 位口令下限、错误口令拒绝、密文篡改认证失败", () => {
    const plain = new TextEncoder().encode("Psyber secret memory payload 测试内容");
    const encrypted = encryptBuffer(plain, "my-strong-pass");

    expect(encrypted.length).toBeGreaterThan(plain.length);
    const decrypted = decryptBuffer(encrypted, "my-strong-pass");
    expect(new TextDecoder().decode(decrypted)).toBe("Psyber secret memory payload 测试内容");

    // 低于 8 位与纯空格均拒绝；带首尾空格的口令原样保留
    expect(() => encryptBuffer(plain, "1234567")).toThrow(/至少需要 8 个字符/);
    expect(() => encryptBuffer(plain, "        ")).toThrow(/不能全为空格/);
    const spacedPass = "  my-pass  ";
    const spacedEnc = encryptBuffer(plain, spacedPass);
    expect(new TextDecoder().decode(decryptBuffer(spacedEnc, spacedPass))).toBe(
      "Psyber secret memory payload 测试内容",
    );
    expect(() => decryptBuffer(spacedEnc, "my-pass")).toThrow(/解密失败/);

    // 错误口令拒绝
    expect(() => decryptBuffer(encrypted, "wrong-pass")).toThrow(/解密失败/);

    // 篡改密文字节拒绝
    const tampered = new Uint8Array(encrypted);
    tampered[tampered.length - 1] ^= 0xff;
    expect(() => decryptBuffer(tampered, "my-strong-pass")).toThrow(/解密失败/);

    // 非法文件头拒绝
    const badMagic = new TextEncoder().encode(
      "NOT_PSYBENC_HEADER_0000000000000000000000000000000000000000000000000000",
    );
    expect(() => decryptBuffer(badMagic, "my-strong-pass")).toThrow(/PSYBENC1/);
  });

  test("拒绝包含符号链接的 tar.gz 归档与缺少 sqliteSha256 的清单", async () => {
    const work = await makeTempDir("psyber-evil-tar-");
    const payloadDir = path.join(work, "payload");
    await fs.mkdir(payloadDir, { recursive: true });
    await fs.writeFile(path.join(payloadDir, "manifest.json"), JSON.stringify({
      schemaVersion: 1,
      instanceId: "inst-1",
      localDay: "2026-11-20",
      createdAt: 1,
      includes: [],
      sqliteBytes: 16,
      // 故意缺失 sqliteSha256
    }));
    await fs.writeFile(path.join(payloadDir, "psyber.sqlite"), "SQLite format 3\0");
    await fs.symlink("/etc/hosts", path.join(payloadDir, "evil_link"));

    const evilTarPath = path.join(work, "evil.tar.gz");
    const proc = Bun.spawnSync(["tar", "-czf", evilTarPath, "-C", payloadDir, "."]);
    expect(proc.exitCode).toBe(0);
    const evilEnc = await encryptBufferAsync(await fs.readFile(evilTarPath), "strong-pass-1");

    await expect(inspectEncryptedSnapshot(evilEnc, "strong-pass-1")).rejects.toThrow(BackupError);
    await expect(inspectEncryptedSnapshot(evilEnc, "strong-pass-1")).rejects.toThrow(/不安全/);

    // 移除软链后，缺少 sqliteSha256 仍必须拒绝并返回 400
    await fs.rm(path.join(payloadDir, "evil_link"));
    const noHashTarPath = path.join(work, "nohash.tar.gz");
    const proc2 = Bun.spawnSync(["tar", "-czf", noHashTarPath, "-C", payloadDir, "."]);
    expect(proc2.exitCode).toBe(0);
    const noHashEnc = await encryptBufferAsync(await fs.readFile(noHashTarPath), "strong-pass-1");
    let caught: unknown;
    try {
      await inspectEncryptedSnapshot(noHashEnc, "strong-pass-1");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BackupError);
    expect((caught as BackupError).status).toBe(400);
    expect((caught as BackupError).message).toMatch(/SHA-256/);
  });
});

describe("云端核心快照轻轮转（keepDaily + 额外 keepWeekly）", () => {
  test("keepDaily=7, keepWeekly=4 在日快照之外额外保留 4 个更早的 ISO 周锚点", async () => {
    const snapDir = await makeTempDir("psyber-rotate-");
    // 构造跨 6 周的日期序列（每天一份，共 36 天：2026-10-01 ~ 2026-11-05）
    const dates: string[] = [];
    const base = Date.UTC(2026, 9, 1);
    for (let i = 0; i < 36; i++) {
      const d = new Date(base + i * 86_400_000);
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth() + 1).padStart(2, "0");
      const day = String(d.getUTCDate()).padStart(2, "0");
      const compact = `${y}${m}${day}`;
      dates.push(compact);
      await fs.writeFile(path.join(snapDir, `psyber-core-${compact}.tar.gz.enc`), "x", "utf8");
    }

    const removed = await rotateCloudSnapshots(snapDir, 7, 4);
    const remaining = (await fs.readdir(snapDir)).sort();

    // 最新 7 天必留（20261030 ~ 20261105，覆盖 W44/W45）
    for (const compact of dates.slice(-7)) {
      expect(remaining).toContain(`psyber-core-${compact}.tar.gz.enc`);
    }
    // 额外保留 4 个更早的 ISO 周锚点（W43/W42/W41/W40 各 1 份），总计 7 + 4 = 11 份
    expect(remaining.length).toBe(11);
    expect(removed.length).toBe(36 - 11);
    expect(remaining).toContain("psyber-core-20261025.tar.gz.enc"); // W43
    expect(remaining).toContain("psyber-core-20261018.tar.gz.enc"); // W42
    expect(remaining).toContain("psyber-core-20261011.tar.gz.enc"); // W41
    expect(remaining).toContain("psyber-core-20261004.tar.gz.enc"); // W40
    expect(remaining).toContain("psyber-core-20261105.tar.gz.enc");
  });

  test("keepDaily=30, keepWeekly=4 仍会在 30 天窗口之外额外保留 4 个周锚点", async () => {
    const snapDir = await makeTempDir("psyber-rotate-30-");
    const base = Date.UTC(2026, 8, 1);
    for (let i = 0; i < 65; i++) {
      const d = new Date(base + i * 86_400_000);
      const compact = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
      await fs.writeFile(path.join(snapDir, `psyber-core-${compact}.tar.gz.enc`), "x", "utf8");
    }

    await rotateCloudSnapshots(snapDir, 30, 4);
    const remaining = await fs.readdir(snapDir);
    expect(remaining.length).toBe(34);
  });
});

describe("performCloudBackup & restoreFromEncryptedSnapshot 端到端", () => {
  test("脱敏 auth.devices 与 memoryMcp.tokens、跳过软链、捕获同长度贴纸修改、备份 WAL、祖先目录可写性准确", async () => {
    const dataDir = await makeTempDir("psyber-src-");
    const cloudBase = await makeTempDir("psyber-icloud-");
    const restoreDir = await makeTempDir("psyber-restore-target-");
    const clock = new VirtualClock(0, "Asia/Shanghai");
    clock.jumpToWallClock(2026, 11, 20, 23, 50, 0);

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
    });
    activeRuntimes.push(runtime);

    // 写入测试数据：对话、memory + .git、desk（含软链陷阱）、media、stickers、credentials、logs
    runtime.events.append({
      sessionId: runtime.engine.getActiveSessionId(),
      role: "user",
      kind: "chat",
      content: "这是一条要被加密备份的重要记忆",
    });
    await fs.mkdir(path.join(dataDir, "memory", ".git", "refs"), { recursive: true });
    await fs.writeFile(path.join(dataDir, "memory", ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    await fs.writeFile(path.join(dataDir, "memory", "soul.md"), "# Soul\n测试灵魂\n", "utf8");
    await fs.mkdir(path.join(dataDir, "desk"), { recursive: true });
    await fs.writeFile(path.join(dataDir, "desk", "note.md"), "书桌便签", "utf8");
    await fs.symlink("/etc/hosts", path.join(dataDir, "desk", "symlink_leak"));
    await fs.mkdir(path.join(dataDir, "media"), { recursive: true });
    await fs.writeFile(path.join(dataDir, "media", "photo1.jpg"), Buffer.from([1, 2, 3, 4, 5]));
    await fs.mkdir(path.join(dataDir, "stickers"), { recursive: true });
    const stickerPath = path.join(dataDir, "stickers", "cat.png");
    await fs.writeFile(stickerPath, Buffer.from([9, 8, 7]));
    await fs.mkdir(path.join(dataDir, "logs"), { recursive: true });
    await fs.writeFile(path.join(dataDir, "logs", "server.log"), "secret-log-line", "utf8");
    await saveCredentials(dataDir, {
      apiKeys: { openai: "sk-top-secret-key" },
      channelTokens: {},
      backupPassphrase: "test-pass-999",
    });

    const cfg = await loadOrCreateConfig(dataDir, clock.now());
    cfg.auth.devices.push({
      deviceId: "dev-1",
      deviceName: "My Mac",
      platform: "macos",
      tokenHash: "sha256-fake-token-hash",
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });
    cfg.memoryMcp = mergeMemoryMcpConfig(undefined, {
      tokens: [
        {
          id: "tok-old",
          name: "Old MCP",
          tokenHash: "sha256-old-mcp-token",
          createdAt: clock.now(),
        },
      ],
    });
    const nestedCloudBase = path.join(cloudBase, "not-yet-created", "deep");
    cfg.backup = {
      cloud: {
        enabled: true,
        targetDir: nestedCloudBase,
        keepDaily: 7,
        keepWeekly: 4,
        syncMedia: true,
        syncStickers: true,
        syncLibrary: false,
      },
    };

    // 父目录尚未创建时，仍应向上找到可写祖先并返回 targetDirWritable: true
    const preStatus = await getCloudBackupStatus({
      dataDir,
      config: cfg,
      passphraseConfigured: true,
    });
    expect(preStatus.targetDirExists).toBe(false);
    expect(preStatus.targetDirWritable).toBe(true);

    // 第 1 次云备份
    const run1 = await performCloudBackup({
      db: runtime.db,
      dataDir,
      clock,
      config: cfg,
      passphrase: "test-pass-999",
    });
    expect(run1).not.toBeNull();
    expect(run1!.ok).toBe(true);
    expect(run1!.snapshotFilename).toBe("psyber-core-20261120.tar.gz.enc");
    const initialAssetCount = run1!.assets.copiedFiles;
    expect(initialAssetCount).toBeGreaterThanOrEqual(2);
    expect(run1!.assets.skippedFiles).toBe(0);

    // 第 2 次云备份：删 photo1.jpg（验证云端只增不删），新增 photo2.jpg，并把 cat.png 改成等字节新内容 + 新 mtime
    await fs.rm(path.join(dataDir, "media", "photo1.jpg"));
    await fs.writeFile(path.join(dataDir, "media", "photo2.jpg"), Buffer.from([10, 20]));
    await fs.writeFile(stickerPath, Buffer.from([1, 2, 3]));
    const futureDate = new Date(Date.now() + 5000);
    await fs.utimes(stickerPath, futureDate, futureDate);
    clock.jumpToWallClock(2026, 11, 21, 23, 50, 0);
    const run2 = await performCloudBackup({
      db: runtime.db,
      dataDir,
      clock,
      config: cfg,
      passphrase: "test-pass-999",
    });
    expect(run2!.assets.copiedFiles).toBe(2); // photo2.jpg + 同长度改写的 cat.png
    expect(run2!.assets.skippedFiles).toBe(initialAssetCount - 2);
    expect(
      await fs
        .access(path.join(run2!.targetRootDir, "assets", "media", "photo1.jpg"))
        .then(() => true)
        .catch(() => false),
    ).toBe(true);
    expect(
      Buffer.from(await fs.readFile(path.join(run2!.targetRootDir, "assets", "stickers", "cat.png"))),
    ).toEqual(Buffer.from([1, 2, 3]));

    // inspectEncryptedSnapshot 校验
    const encBytes = await fs.readFile(run2!.snapshotPath);
    const manifest = await inspectEncryptedSnapshot(encBytes, "test-pass-999");
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.localDay).toBe("2026-11-21");
    expect(manifest.includes).toContain("psyber.sqlite");
    expect(manifest.includes).toContain("memory/");

    // 在恢复目标目录预埋旧 sqlite + 脏 WAL + 既有 credentials.json
    await fs.writeFile(path.join(restoreDir, "psyber.sqlite"), "old-sqlite-bytes", "utf8");
    await fs.writeFile(path.join(restoreDir, "psyber.sqlite-wal"), "stale-wal", "utf8");
    await fs.writeFile(path.join(restoreDir, "psyber.sqlite-shm"), "stale-shm", "utf8");
    await saveCredentials(restoreDir, {
      apiKeys: { openai: "sk-keep-me" },
      channelTokens: {},
      backupPassphrase: "keep-pass",
    });

    const restored = await restoreFromEncryptedSnapshot({
      encryptedBytes: encBytes,
      targetDataDir: restoreDir,
      passphrase: "test-pass-999",
      assetsDir: path.join(run2!.targetRootDir, "assets"),
      preserveExistingConfigAuth: [
        {
          deviceId: "dev-preserved",
          deviceName: "Preserved Device",
          platform: "macos",
          tokenHash: "preserved-hash",
          createdAt: 12345,
          lastSeenAt: 12345,
        },
      ],
      preserveExistingMemoryMcpTokens: [
        {
          id: "tok-current",
          name: "Current MCP",
          tokenHash: "sha256-current-mcp",
          createdAt: 12345,
        },
      ],
      nowMs: 1700000000000,
    });

    expect(restored.ok).toBe(true);
    expect(restored.preRestoreBackupPath).toContain("pre-restore-1700000000000.sqlite");
    // 旧 WAL 也随 pre-restore 一并留存
    expect(
      await fs.readFile(`${restored.preRestoreBackupPath!}-wal`, "utf8"),
    ).toBe("stale-wal");
    expect(restored.restoredAssetFiles).toBe(initialAssetCount + 1);

    // 校验旧 WAL/SHM 已从活跃路径清理
    expect(await fs.access(path.join(restoreDir, "psyber.sqlite-wal")).then(() => true).catch(() => false)).toBe(false);
    expect(await fs.access(path.join(restoreDir, "psyber.sqlite-shm")).then(() => true).catch(() => false)).toBe(false);

    // 校验 credentials.json 未被覆盖，logs/ 与 desk/symlink_leak 未被带入
    const credsAfter = await loadCredentials(restoreDir);
    expect(credsAfter.apiKeys.openai).toBe("sk-keep-me");
    expect(await fs.access(path.join(restoreDir, "logs")).then(() => true).catch(() => false)).toBe(false);
    expect(
      await fs.lstat(path.join(restoreDir, "desk", "symlink_leak")).then(() => true).catch(() => false),
    ).toBe(false);

    // 校验 config.json 保留了 auth.devices 与 memoryMcp.tokens，且不泄露源端旧令牌
    const restoredCfg = JSON.parse(await fs.readFile(path.join(restoreDir, "config.json"), "utf8"));
    expect(restoredCfg.auth.devices).toHaveLength(1);
    expect(restoredCfg.auth.devices[0].deviceId).toBe("dev-preserved");
    expect(restoredCfg.memoryMcp.tokens).toHaveLength(1);
    expect(restoredCfg.memoryMcp.tokens[0].id).toBe("tok-current");

    // 校验恢复后的 SQLite 可独立打开并查到备份前的对话
    const restoredDb = openDatabase(path.join(restoreDir, "psyber.sqlite"));
    try {
      const row = restoredDb
        .query("SELECT content FROM events WHERE content LIKE '%加密备份的重要记忆%'")
        .get() as { content: string } | null;
      expect(row?.content).toBe("这是一条要被加密备份的重要记忆");
    } finally {
      restoredDb.close();
    }

    const status = await getCloudBackupStatus({
      dataDir,
      config: cfg,
      passphraseConfigured: true,
    });
    expect(status.snapshots).toHaveLength(2);
    expect(status.snapshots[0]!.localDay).toBe("2026-11-21");
  });
});

describe("HTTP API 全链路（安全校验、暂存恢复与重启原子切换）", () => {
  test("targetDir 防护、snapshotPath 白名单、在线暂存不碰活跃库、重启自动生效且保留新设备", async () => {
    const dataDir = await makeTempDir("psyber-api-backup-");
    const cloudBase = await makeTempDir("psyber-api-icloud-");
    const outsideDir = await makeTempDir("psyber-outside-");
    const clock = new VirtualClock(0, "Asia/Shanghai");
    clock.jumpToWallClock(2026, 11, 22, 10, 0, 0);

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
    });
    activeRuntimes.push(runtime);

    const code = runtime.pairing.issueCode().code;
    const pairJson = (await (
      await runtime.app.request("/api/v1/auth/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, deviceName: "Test Mac", platform: "macos" }),
      })
    ).json()) as { token: string };
    const authHeaders = { authorization: `Bearer ${pairJson.token}` };

    // 写入备份前消息
    runtime.events.append({
      sessionId: runtime.engine.getActiveSessionId(),
      role: "user",
      kind: "chat",
      content: "备份前的核心对话",
    });

    // 1. 拒绝短口令、dataDir 内路径与超长路径
    expect(
      (
        await runtime.app.request("/api/v1/settings", {
          method: "PATCH",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ backupSecrets: { passphrase: "short" } }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await runtime.app.request("/api/v1/settings", {
          method: "PATCH",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ backup: { cloud: { targetDir: path.join(dataDir, "desk", "bak") } } }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await runtime.app.request("/api/v1/settings", {
          method: "PATCH",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ backup: { cloud: { targetDir: `/${"a".repeat(600)}` } } }),
        })
      ).status,
    ).toBe(400);

    // 2. PATCH 合法配置 + 口令不回显明文
    const patchRes = await runtime.app.request("/api/v1/settings", {
      method: "PATCH",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        backup: {
          cloud: {
            enabled: true,
            targetDir: cloudBase,
            keepDaily: 7,
            keepWeekly: 4,
            syncMedia: true,
            syncStickers: true,
            syncLibrary: false,
          },
        },
        backupSecrets: { passphrase: "api-secret-passphrase" },
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchBodyText = await patchRes.text();
    expect(patchBodyText).not.toContain("api-secret-passphrase");

    // 3. 手动触发云备份
    const runRes = await runtime.app.request("/api/v1/backup/run", {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(runRes.status).toBe(200);
    const runJson = (await runRes.json()) as { ok: boolean; snapshotFilename: string; snapshotPath: string };
    expect(runJson.snapshotFilename).toBe("psyber-core-20261122.tar.gz.enc");

    // 4. snapshotPath 白名单拦截越界文件与软链
    const outsideFile = path.join(outsideDir, "secret.bin");
    await fs.writeFile(outsideFile, "do-not-read", "utf8");
    const forbiddenRes = await runtime.app.request("/api/v1/backup/import", {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ snapshotPath: outsideFile }),
    });
    expect(forbiddenRes.status).toBe(403);

    const symlinkInSnapshots = path.join(path.dirname(runJson.snapshotPath), "evil-link.tar.gz.enc");
    await fs.symlink(outsideFile, symlinkInSnapshots);
    const symRes = await runtime.app.request("/api/v1/backup/import", {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ snapshotPath: symlinkInSnapshots }),
    });
    expect(symRes.status).toBe(403);

    // 5. 导出加密包
    const exportRes = await runtime.app.request("/api/v1/backup/export", {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(exportRes.status).toBe(200);
    const exportedBytes = new Uint8Array(await exportRes.arrayBuffer());

    // 在备份之后再写入一条消息，用来验证“在线暂存不会立刻覆盖活跃库，重启后才切换”
    runtime.events.append({
      sessionId: runtime.engine.getActiveSessionId(),
      role: "user",
      kind: "chat",
      content: "备份之后的临时对话",
    });

    // 6. 错误口令 -> 400
    const badForm = new FormData();
    badForm.append("file", new Blob([exportedBytes]), "psyber-core-20261122.tar.gz.enc");
    badForm.append("passphrase", "wrong-pass");
    expect(
      (
        await runtime.app.request("/api/v1/backup/import", {
          method: "POST",
          headers: authHeaders,
          body: badForm,
        })
      ).status,
    ).toBe(400);

    // 7. 正确口令上传 -> 暂存恢复（不破坏当前活跃库）
    const goodForm = new FormData();
    goodForm.append("file", new Blob([exportedBytes]), "psyber-core-20261122.tar.gz.enc");
    const goodImportRes = await runtime.app.request("/api/v1/backup/import", {
      method: "POST",
      headers: authHeaders,
      body: goodForm,
    });
    expect(goodImportRes.status).toBe(200);
    const goodImportJson = (await goodImportRes.json()) as {
      ok: boolean;
      staged: boolean;
      restartRequired: boolean;
      restartRecommended: boolean;
      restoredDay: string;
    };
    expect(goodImportJson.ok).toBe(true);
    expect(goodImportJson.staged).toBe(true);
    expect(goodImportJson.restartRequired).toBe(true);
    expect(goodImportJson.restartRecommended).toBe(true);
    expect(goodImportJson.restoredDay).toBe("2026-11-22");

    // 状态接口可见 pendingRestore
    const stJson = (await (
      await runtime.app.request("/api/v1/backup/status", { headers: authHeaders })
    ).json()) as { pendingRestore?: { restoredDay: string } };
    expect(stJson.pendingRestore?.restoredDay).toBe("2026-11-22");

    // 活跃库在重启前仍保持“备份之后的临时对话”完好
    const beforeRestartRow = runtime.db
      .query("SELECT content FROM events WHERE content = '备份之后的临时对话'")
      .get() as { content: string } | null;
    expect(beforeRestartRow?.content).toBe("备份之后的临时对话");

    // 停机并重启 -> 自动原子应用暂存恢复，保留原已配对设备
    await runtime.stop();
    activeRuntimes.pop();

    const rebooted = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
    });
    activeRuntimes.push(rebooted);

    expect(
      rebooted.db.query("SELECT content FROM events WHERE content = '备份前的核心对话'").get(),
    ).not.toBeNull();
    expect(
      rebooted.db.query("SELECT content FROM events WHERE content = '备份之后的临时对话'").get(),
    ).toBeNull();
    // 原先已配对的设备依然有效（重启后无需重新配对）
    const checkAuth = await rebooted.app.request("/api/v1/backup/status", { headers: authHeaders });
    expect(checkAuth.status).toBe(200);
    const afterStatus = (await checkAuth.json()) as { pendingRestore?: unknown };
    expect(afterStatus.pendingRestore).toBeUndefined();
    // 确认 config.json 保留且未留 .pending_restore
    expect(
      await fs.access(path.join(dataDir, ".pending_restore")).then(() => true).catch(() => false),
    ).toBe(false);
  });

  test("CLI 传错 --data-dir 直接报错且不会误建空目录；拒绝未知参数与活跃实例离线覆盖", async () => {
    const base = await makeTempDir("psyber-cli-missing-");
    const ghostDir = path.join(base, "does-not-exist");
    const cwd = path.resolve(import.meta.dir, "..");

    const proc = Bun.spawnSync(["bun", "run", "scripts/backup.ts", "--data-dir", ghostDir, "--dry-run"], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).not.toBe(0);
    expect(await fs.access(ghostDir).then(() => true).catch(() => false)).toBe(false);

    // 未知参数 / 缺值参数直接报错
    const badFlag = Bun.spawnSync(["bun", "run", "scripts/backup.ts", "--typo-flag"], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(badFlag.exitCode).not.toBe(0);
    const missingVal = Bun.spawnSync(["bun", "run", "scripts/backup.ts", "--passphrase"], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(missingVal.exitCode).not.toBe(0);

    // 目标目录存在指向活跃 PID 的 local_pair.json 时，离线 restore 默认拒绝覆盖
    const liveDir = await makeTempDir("psyber-cli-live-");
    const dummySnap = path.join(base, "dummy.tar.gz.enc");
    await fs.writeFile(dummySnap, "stub", "utf8");
    await fs.writeFile(
      path.join(liveDir, "local_pair.json"),
      JSON.stringify({ pid: process.pid }),
      "utf8",
    );
    const liveRestore = Bun.spawnSync(
      ["bun", "run", "scripts/backup.ts", "restore", "--input", dummySnap, "--to", liveDir],
      { cwd, stdout: "pipe", stderr: "pipe" },
    );
    expect(liveRestore.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(liveRestore.stderr)).toContain("可能正在运行");
  });
});

describe("回归测试：口令空格保留、并发暂存锁、残留清理与事务回滚", () => {
  test("自动 triggerBackup 保留口令首尾空格，解密需精确匹配原口令", async () => {
    const dataDir = await makeTempDir("psyber-spaced-pass-");
    const cloudBase = await makeTempDir("psyber-spaced-icloud-");
    const clock = new VirtualClock(0, "Asia/Shanghai");
    clock.jumpToWallClock(2026, 11, 23, 23, 55, 0);

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
    });
    activeRuntimes.push(runtime);

    const spacedPass = "  spaced-pass  ";
    await saveCredentials(dataDir, {
      apiKeys: {},
      channelTokens: {},
      backupPassphrase: spacedPass,
    });
    runtime.config.backup = {
      cloud: {
        enabled: true,
        targetDir: cloudBase,
        keepDaily: 7,
        keepWeekly: 4,
        syncMedia: false,
        syncStickers: false,
        syncLibrary: false,
      },
    };

    await runtime.triggerBackup();

    const status = await getCloudBackupStatus({
      dataDir,
      config: runtime.config,
      passphraseConfigured: true,
    });
    expect(status.snapshots).toHaveLength(1);
    const encBytes = await fs.readFile(status.snapshots[0]!.fullPath);
    const manifest = await inspectEncryptedSnapshot(encBytes, spacedPass);
    expect(manifest.localDay).toBe("2026-11-23");
    await expect(inspectEncryptedSnapshot(encBytes, "spaced-pass")).rejects.toThrow(/解密失败/);
  });

  test("恢复告别前快照自动清理残留 DEPARTED.md，并在目录切换失败时全量回滚 SQLite/WAL/config", async () => {
    const srcDir = await makeTempDir("psyber-rollback-src-");
    const cloudBase = await makeTempDir("psyber-rollback-cloud-");
    const restoreDir = await makeTempDir("psyber-rollback-dest-");
    const clock = new VirtualClock(0, "Asia/Shanghai");
    clock.jumpToWallClock(2026, 11, 24, 12, 0, 0);

    const runtime = await bootPsyberRuntime({
      dataDir: srcDir,
      clock,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
    });
    activeRuntimes.push(runtime);
    await fs.mkdir(path.join(srcDir, "memory"), { recursive: true });
    await fs.writeFile(path.join(srcDir, "memory", "soul.md"), "# Clean Snapshot\n", "utf8");

    runtime.config.backup = {
      cloud: {
        enabled: true,
        targetDir: cloudBase,
        keepDaily: 7,
        keepWeekly: 4,
        syncMedia: false,
        syncStickers: false,
        syncLibrary: false,
      },
    };
    const backupRes = await performCloudBackup({
      db: runtime.db,
      dataDir: srcDir,
      clock,
      config: runtime.config,
      passphrase: "rollback-pass-1",
    });
    const encBytes = await fs.readFile(backupRes!.snapshotPath);

    // 1) 正常恢复：目标目录存在残留 DEPARTED.md，恢复不含该文件的快照后应清除并备份到 pre-restore
    await fs.writeFile(path.join(restoreDir, "DEPARTED.md"), "stale farewell", "utf8");
    const cleanRes = await restoreFromEncryptedSnapshot({
      encryptedBytes: encBytes,
      targetDataDir: restoreDir,
      passphrase: "rollback-pass-1",
      nowMs: 1700000001000,
    });
    expect(cleanRes.ok).toBe(true);
    expect(
      await fs.access(path.join(restoreDir, "DEPARTED.md")).then(() => true).catch(() => false),
    ).toBe(false);
    expect(
      await fs.readFile(path.join(restoreDir, "backups", "pre-restore-1700000001000", "DEPARTED.md"), "utf8"),
    ).toBe("stale farewell");

    // 2) 目录切换失败时，SQLite + WAL + config.json + DEPARTED.md 必须全量回滚
    const failDir = await makeTempDir("psyber-rollback-fail-");
    const failTs = 1700000002000;
    await fs.writeFile(path.join(failDir, "psyber.sqlite"), "orig-sqlite-content", "utf8");
    await fs.writeFile(path.join(failDir, "psyber.sqlite-wal"), "orig-wal-content", "utf8");
    await fs.writeFile(path.join(failDir, "config.json"), '{"original":true}\n', "utf8");
    await fs.writeFile(path.join(failDir, "DEPARTED.md"), "orig-departed", "utf8");
    await fs.mkdir(path.join(failDir, "memory"), { recursive: true });
    await fs.writeFile(path.join(failDir, "memory", "orig.md"), "keep-me", "utf8");
    // 预置同名普通文件阻塞 memory 目录移入 pre-restore，确定性触发 Step 4 失败
    await fs.mkdir(path.join(failDir, "backups", `pre-restore-${failTs}`), { recursive: true });
    await fs.writeFile(path.join(failDir, "backups", `pre-restore-${failTs}`, "memory"), "blocker", "utf8");

    await expect(
      restoreFromEncryptedSnapshot({
        encryptedBytes: encBytes,
        targetDataDir: failDir,
        passphrase: "rollback-pass-1",
        nowMs: failTs,
      }),
    ).rejects.toThrow();

    expect(await fs.readFile(path.join(failDir, "psyber.sqlite"), "utf8")).toBe("orig-sqlite-content");
    expect(await fs.readFile(path.join(failDir, "psyber.sqlite-wal"), "utf8")).toBe("orig-wal-content");
    expect(await fs.readFile(path.join(failDir, "config.json"), "utf8")).toBe('{"original":true}\n');
    expect(await fs.readFile(path.join(failDir, "DEPARTED.md"), "utf8")).toBe("orig-departed");
    expect(await fs.readFile(path.join(failDir, "memory", "orig.md"), "utf8")).toBe("keep-me");
  });

  test("并发 stageEncryptedSnapshotRestore 返回 409 RESTORE_IN_FLIGHT 且不破坏暂存目录", async () => {
    const srcDir = await makeTempDir("psyber-conc-src-");
    const cloudBase = await makeTempDir("psyber-conc-cloud-");
    const targetDir = await makeTempDir("psyber-conc-dest-");
    const clock = new VirtualClock(0, "Asia/Shanghai");
    clock.jumpToWallClock(2026, 11, 25, 9, 0, 0);

    const runtime = await bootPsyberRuntime({
      dataDir: srcDir,
      clock,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
    });
    activeRuntimes.push(runtime);
    runtime.config.backup = {
      cloud: {
        enabled: true,
        targetDir: cloudBase,
        keepDaily: 7,
        keepWeekly: 4,
        syncMedia: false,
        syncStickers: false,
        syncLibrary: false,
      },
    };
    const backupRes = await performCloudBackup({
      db: runtime.db,
      dataDir: srcDir,
      clock,
      config: runtime.config,
      passphrase: "concurrent-pass-1",
    });
    const encBytes = await fs.readFile(backupRes!.snapshotPath);

    const [r1, r2] = await Promise.allSettled([
      stageEncryptedSnapshotRestore({
        encryptedBytes: encBytes,
        targetDataDir: targetDir,
        passphrase: "concurrent-pass-1",
      }),
      stageEncryptedSnapshotRestore({
        encryptedBytes: encBytes,
        targetDataDir: targetDir,
        passphrase: "concurrent-pass-1",
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(BackupError);
    expect((rejected[0]!.reason as BackupError).code).toBe("RESTORE_IN_FLIGHT");
    expect((rejected[0]!.reason as BackupError).status).toBe(409);

    const pendingMeta = JSON.parse(
      await fs.readFile(path.join(targetDir, ".pending_restore", "pending.json"), "utf8"),
    ) as { stageDirName: string };
    expect(
      await fs
        .access(path.join(targetDir, ".pending_restore", pendingMeta.stageDirName, "extract", "psyber.sqlite"))
        .then(() => true)
        .catch(() => false),
    ).toBe(true);
  });
});
