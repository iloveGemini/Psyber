#!/usr/bin/env bun
/**
 * Psyber 云端加密备份与恢复 CLI：
 * - 备份：bun run backup [--dry-run] [--data-dir <dir>] [--target <dir>] [--passphrase <pass>]
 * - 恢复：bun run restore --input <snapshot.tar.gz.enc> [--assets <assetsDir>] [--to <dataDir>] [--passphrase <pass>] [--force]
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  isTargetInsideDataDir,
  MIN_BACKUP_PASSPHRASE_LENGTH,
  performCloudBackup,
  resolveCloudBackupRootDir,
  restoreFromEncryptedSnapshot,
  syncAssetsMirror,
} from "../src/core/backup.ts";
import { localDay, SystemClock } from "../src/core/clock.ts";
import { mergeBackupConfig, type PsyberConfig } from "../src/core/config.ts";
import { loadCredentials } from "../src/core/credentials.ts";
import { openDatabase } from "../src/core/db.ts";

const VALUE_FLAGS = new Set(["data-dir", "target", "passphrase", "input", "assets", "to"]);
const BOOLEAN_FLAGS = new Set(["dry-run", "force", "help", "h"]);

function expandHome(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2));
  return path.resolve(trimmed);
}

function parseArgs(argv: string[]): { mode: "backup" | "restore"; flags: Record<string, string | boolean> } {
  const flags: Record<string, string | boolean> = {};
  let mode: "backup" | "restore" = "backup";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (i === 0 && (arg === "backup" || arg === "restore")) {
      mode = arg;
      continue;
    }
    if (arg === "--restore") {
      mode = "restore";
      continue;
    }
    if (!arg.startsWith("--")) {
      if (arg === "-h") {
        flags.h = true;
        continue;
      }
      throw new Error(`无法识别的参数：${arg}`);
    }
    const body = arg.slice(2);
    const eqIdx = body.indexOf("=");
    if (eqIdx > 0) {
      const key = body.slice(0, eqIdx);
      if (!VALUE_FLAGS.has(key)) {
        throw new Error(`未知或不支持赋值的参数：--${key}`);
      }
      flags[key] = body.slice(eqIdx + 1);
      continue;
    }
    if (BOOLEAN_FLAGS.has(body)) {
      flags[body] = true;
      continue;
    }
    if (VALUE_FLAGS.has(body)) {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error(`参数 --${body} 缺少取值`);
      }
      flags[body] = next;
      i += 1;
      continue;
    }
    throw new Error(`未知参数：${arg}（可用 --help 查看用法）`);
  }
  return { mode, flags };
}

function printHelp(): void {
  console.log(`Psyber 云端加密备份与恢复工具

用法：
  bun run backup [--dry-run] [--data-dir <dir>] [--target <dir>] [--passphrase <pass>]
  bun run restore --input <file.tar.gz.enc> [--assets <assetsDir>] [--to <dataDir>] [--passphrase <pass>] [--force]

环境变量：
  PSYBER_DATA_DIR           默认数据目录（默认 ~/.psyber/default）
  PSYBER_BACKUP_PASSPHRASE  推荐通过环境变量传入加密/解密口令（避免命令行历史留痕，优先于 credentials.json）
`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function detectLiveInstancePid(dataDir: string): Promise<number | null> {
  const localPairPath = path.join(dataDir, "local_pair.json");
  try {
    const raw = await fs.readFile(localPairPath, "utf8");
    const parsed = JSON.parse(raw) as { pid?: unknown };
    const pid = typeof parsed.pid === "number" ? parsed.pid : -1;
    if (isPidAlive(pid)) return pid;
  } catch {
    // 无 local_pair.json 或无法解析时视为无运行中实例记录
  }
  return null;
}

async function readExistingConfig(dataDir: string): Promise<PsyberConfig> {
  const cfgPath = path.join(dataDir, "config.json");
  let raw: string;
  try {
    raw = await fs.readFile(cfgPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`找不到配置文件：${cfgPath}（请检查 --data-dir 或 PSYBER_DATA_DIR 是否正确）`);
    }
    throw err;
  }
  const parsed = JSON.parse(raw) as Partial<PsyberConfig>;
  if (!parsed || typeof parsed !== "object" || typeof parsed.instanceId !== "string" || !parsed.instanceId.trim()) {
    throw new Error(`配置文件无效或缺少 instanceId：${cfgPath}`);
  }
  return {
    ...parsed,
    instanceId: parsed.instanceId,
    timezone: typeof parsed.timezone === "string" && parsed.timezone.trim() ? parsed.timezone : "UTC",
    door: parsed.door ?? { state: "open", note: null, updatedAt: 0 },
    auth: { devices: Array.isArray(parsed.auth?.devices) ? parsed.auth.devices : [] },
    backup: mergeBackupConfig(parsed.backup),
  } as PsyberConfig;
}

async function runBackupCli(flags: Record<string, string | boolean>): Promise<void> {
  const dataDir = expandHome(
    (typeof flags["data-dir"] === "string" ? flags["data-dir"] : process.env.PSYBER_DATA_DIR) ||
      "~/.psyber/default",
  );
  const dryRun = flags["dry-run"] === true;

  // 先确认目录与核心库真实存在，绝不在拼错路径时静默创建空库与随机 config.json
  const dirStat = await fs.stat(dataDir).catch(() => null);
  if (!dirStat?.isDirectory()) {
    console.error(`错误：数据目录不存在：${dataDir}`);
    process.exit(1);
  }
  const dbPath = path.join(dataDir, "psyber.sqlite");
  const dbStat = await fs.stat(dbPath).catch(() => null);
  if (!dbStat?.isFile()) {
    console.error(`错误：找不到数据库文件：${dbPath}`);
    process.exit(1);
  }

  const cfg = await readExistingConfig(dataDir);
  const localClock = new SystemClock(() => cfg.timezone);

  if (typeof flags.target === "string" && flags.target.trim()) {
    cfg.backup = mergeBackupConfig(cfg.backup, {
      cloud: { ...mergeBackupConfig(cfg.backup).cloud, targetDir: flags.target.trim() },
    });
  }

  const cloudCfg = mergeBackupConfig(cfg.backup).cloud;
  if (cloudCfg.targetDir && (await isTargetInsideDataDir(cloudCfg.targetDir, dataDir))) {
    console.error("错误：备份目标目录不能位于当前数据目录内部。");
    process.exit(1);
  }

  if (dryRun) {
    // --dry-run 完全只读，不打开 SQLite（避免触发 WAL 创建或模式变更）
    const targetRootDir = resolveCloudBackupRootDir(cloudCfg.targetDir, cfg.instanceId);
    const compactDay = localDay(localClock.now(), localClock.timeZone).replace(/-/g, "");
    const assets = await syncAssetsMirror(dataDir, path.join(targetRootDir, "assets"), {
      syncMedia: cloudCfg.syncMedia,
      syncStickers: cloudCfg.syncStickers,
      syncLibrary: cloudCfg.syncLibrary,
      dryRun: true,
    });
    console.log(`[dry-run] 目标根目录：${targetRootDir}`);
    console.log(`[dry-run] 计划快照名：psyber-core-${compactDay}.tar.gz.enc`);
    console.log(
      `[dry-run] 媒体增量镜像：待复制 ${assets.copiedFiles} 个文件（${(assets.copiedBytes / 1024 / 1024).toFixed(2)} MB），已跳过 ${assets.skippedFiles} 个`,
    );
    return;
  }

  const creds = await loadCredentials(dataDir);
  const passphrase =
    typeof flags.passphrase === "string" && flags.passphrase.trim().length > 0
      ? flags.passphrase
      : typeof process.env.PSYBER_BACKUP_PASSPHRASE === "string" &&
          process.env.PSYBER_BACKUP_PASSPHRASE.trim().length > 0
        ? process.env.PSYBER_BACKUP_PASSPHRASE
        : (creds.backupPassphrase ?? "");

  if (passphrase.trim().length === 0 || passphrase.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    console.error(
      `错误：缺少有效加密口令（至少 ${MIN_BACKUP_PASSPHRASE_LENGTH} 位，且不能全为空格）。请通过 PSYBER_BACKUP_PASSPHRASE、--passphrase 或设置页配置。`,
    );
    process.exit(1);
  }

  const db = openDatabase(dbPath);
  try {
    const res = await performCloudBackup({
      db,
      dataDir,
      clock: localClock,
      config: cfg,
      passphrase,
      dryRun: false,
    });
    if (!res) {
      console.error("错误：已有同目录备份任务在运行中。");
      process.exit(1);
    }
    console.log(`云端加密备份完成：${res.snapshotPath}`);
    console.log(
      `快照大小：${(res.snapshotBytes / 1024).toFixed(1)} KB | 轮转清理：${res.removedSnapshots.length} 份 | 媒体同步：新增 ${res.assets.copiedFiles} 个 / 跳过 ${res.assets.skippedFiles} 个`,
    );
  } finally {
    db.close();
  }
}

async function runRestoreCli(flags: Record<string, string | boolean>): Promise<void> {
  const inputRaw = typeof flags.input === "string" ? flags.input.trim() : "";
  if (!inputRaw) {
    console.error("错误：请通过 --input <file.tar.gz.enc> 指定加密快照路径。");
    process.exit(1);
  }
  const inputPath = expandHome(inputRaw);
  const inputStat = await fs.stat(inputPath).catch(() => null);
  if (!inputStat?.isFile()) {
    console.error(`错误：找不到有效的备份快照文件：${inputPath}`);
    process.exit(1);
  }

  const targetDataDir = expandHome(
    (typeof flags.to === "string" ? flags.to : process.env.PSYBER_DATA_DIR) || "~/.psyber/default",
  );
  const livePid = await detectLiveInstancePid(targetDataDir);
  if (livePid !== null && flags.force !== true) {
    console.error(
      `错误：检测到目标实例可能正在运行（PID ${livePid}，来自 local_pair.json）。请先停止服务再离线恢复（或改用设置页在线暂存恢复）；若确认该 PID 已失效，可追加 --force。`,
    );
    process.exit(1);
  }

  let assetsDir: string | undefined;
  if (typeof flags.assets === "string" && flags.assets.trim()) {
    assetsDir = expandHome(flags.assets);
  } else if (path.basename(path.dirname(inputPath)) === "snapshots") {
    assetsDir = path.join(path.dirname(path.dirname(inputPath)), "assets");
  }

  let savedPass = "";
  try {
    const creds = await loadCredentials(targetDataDir);
    savedPass = creds.backupPassphrase ?? "";
  } catch {
    savedPass = "";
  }
  const passphrase =
    typeof flags.passphrase === "string" && flags.passphrase.trim().length > 0
      ? flags.passphrase
      : typeof process.env.PSYBER_BACKUP_PASSPHRASE === "string" &&
          process.env.PSYBER_BACKUP_PASSPHRASE.trim().length > 0
        ? process.env.PSYBER_BACKUP_PASSPHRASE
        : savedPass;
  if (passphrase.trim().length === 0) {
    console.error("错误：请通过 PSYBER_BACKUP_PASSPHRASE 或 --passphrase 提供解密口令。");
    process.exit(1);
  }

  let existingDevices: PsyberConfig["auth"]["devices"] = [];
  let existingMcpTokens: NonNullable<PsyberConfig["memoryMcp"]>["tokens"] = [];
  try {
    const existingCfg = await readExistingConfig(targetDataDir);
    existingDevices = existingCfg.auth?.devices ?? [];
    existingMcpTokens = existingCfg.memoryMcp?.tokens ?? [];
  } catch {
    // 恢复至全新目录时不存在既有 config.json
  }

  const encryptedBytes = await fs.readFile(inputPath);
  const res = await restoreFromEncryptedSnapshot({
    encryptedBytes,
    targetDataDir,
    passphrase,
    assetsDir,
    preserveExistingConfigAuth: existingDevices,
    preserveExistingMemoryMcpTokens: existingMcpTokens,
  });
  console.log(`恢复成功（快照日期 ${res.manifest.localDay}，实例 ${res.manifest.instanceId}）`);
  console.log(`已恢复项目：${res.restoredItems.join(", ")}`);
  if (res.restoredAssetFiles > 0) {
    console.log(`已回填媒体/贴纸文件：${res.restoredAssetFiles} 个`);
  }
  if (res.preRestoreBackupPath) {
    console.log(`原有数据库保险副本：${res.preRestoreBackupPath}`);
  }
  console.log("提示：如 Psyber 服务正在运行，请务必先停止服务再离线恢复，并重启服务加载新数据库。");
}

async function main(): Promise<void> {
  const { mode, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || flags.h) {
    printHelp();
    return;
  }
  if (mode === "restore") {
    await runRestoreCli(flags);
  } else {
    await runBackupCli(flags);
  }
}

main().catch((err) => {
  console.error("执行失败：", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
