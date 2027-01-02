import crypto from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Database } from "bun:sqlite";
import { localDay, type Clock } from "./clock.ts";
import {
  mergeBackupConfig,
  mergeMemoryMcpConfig,
  type MemoryMcpToken,
  type PairedDevice,
  type PsyberConfig,
} from "./config.ts";
import { noopLogger, sanitizeLogError, type RuntimeLogger } from "./logger.ts";

const DAILY_BACKUP_RE = /^psyber-(\d{8})\.sqlite$/;
const CLOUD_SNAPSHOT_RE = /^psyber-core-(\d{8})\.tar\.gz\.enc$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const LOCAL_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_KEEP_DAILY_COUNT = 7;

/** 加密快照二进制魔数头：PSYBENC1（8B）+ salt（32B）+ iv（12B）+ authTag（16B）+ ciphertext */
const ENC_MAGIC = Buffer.from("PSYBENC1", "ascii");
const ENC_SALT_BYTES = 32;
const ENC_IV_BYTES = 12;
const ENC_TAG_BYTES = 16;
const ENC_HEADER_BYTES = ENC_MAGIC.length + ENC_SALT_BYTES + ENC_IV_BYTES + ENC_TAG_BYTES;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;
const SQLITE_HEADER_MAGIC = Buffer.from("SQLite format 3\0", "ascii");

/** 备份加密口令最小长度（新加密与保存强制执行；解密保持兼容任意非空口令） */
export const MIN_BACKUP_PASSPHRASE_LENGTH = 8;
/** 备份包传输体积上限（512 MB） */
export const MAX_BACKUP_UPLOAD_BYTES = 512 * 1024 * 1024;
/** 归档解包总字节安全上限（2 GB，防压缩炸弹） */
const MAX_BACKUP_UNPACKED_BYTES = 2 * 1024 * 1024 * 1024;
/** 待重启应用的暂存恢复目录（独立于 .tmp/，不会被启动自愈 cleanupTransientLocks 清空） */
export const PENDING_RESTORE_DIR_NAME = ".pending_restore";
const PENDING_RESTORE_META_FILE = "pending.json";
const STAGE_DIR_NAME_RE = /^stage-[A-Za-z0-9-]+$/;

const CORE_BACKUP_DIRS = ["memory", "desk", "private", "user_drawer"] as const;
const ASSET_SYNC_DIRS = ["media", "stickers", "library"] as const;

/** 进程级统一单飞锁（按数据目录绝对路径隔离），本地热备、云端快照与一键导出共用 */
const snapshotInFlight = new Set<string>();
/** 进程级暂存恢复单飞锁（按目标数据目录绝对路径隔离），防止并发导入在 .pending_restore/ 互相清理 */
const restoreStageInFlight = new Set<string>();

/** 备份/恢复专用结构化错误（供 API 层精确映射 HTTP 状态码，避免匹配中文文案） */
export class BackupError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "BackupError";
  }
}

export interface BackupManifest {
  schemaVersion: 1;
  instanceId: string;
  localDay: string;
  createdAt: number;
  includes: string[];
  sqliteBytes: number;
  sqliteSha256: string;
}

export interface AssetSyncStats {
  copiedFiles: number;
  skippedFiles: number;
  copiedBytes: number;
}

export interface CloudBackupResult {
  ok: boolean;
  dryRun: boolean;
  targetRootDir: string;
  snapshotFilename: string;
  snapshotPath: string;
  snapshotBytes: number;
  localDay: string;
  createdAt: number;
  removedSnapshots: string[];
  assets: AssetSyncStats;
  error?: string;
}

export interface CloudBackupSnapshotItem {
  filename: string;
  localDay: string;
  sizeBytes: number;
  mtimeMs: number;
  fullPath: string;
}

export interface PendingRestoreSummary {
  stagedAt: number;
  restoredDay: string;
  instanceId: string;
  restoredItems: string[];
  hasAssetsDir: boolean;
}

export interface CloudBackupStatus {
  enabled: boolean;
  passphraseConfigured: boolean;
  configuredTargetDir: string;
  defaultIcloudDir: string;
  resolvedRootDir: string;
  targetDirExists: boolean;
  targetDirWritable: boolean;
  localSqliteBackupCount: number;
  snapshots: CloudBackupSnapshotItem[];
  pendingRestore?: PendingRestoreSummary;
  lastRun?: {
    ok: boolean;
    at: number;
    snapshotFilename?: string;
    snapshotBytes?: number;
    copiedAssets?: number;
    error?: string;
  };
}

export interface RestoreSnapshotResult {
  ok: true;
  manifest: BackupManifest;
  restoredItems: string[];
  restoredAssetFiles: number;
  preRestoreBackupPath?: string;
}

export interface StageRestoreResult {
  ok: true;
  staged: true;
  manifest: BackupManifest;
  restoredItems: string[];
  stagedAt: number;
}

interface PendingRestoreMeta {
  version: 1;
  stagedAt: number;
  stageDirName: string;
  manifest: BackupManifest;
  restoredItems: string[];
  assetsDir?: string;
}

/** 返回当前平台默认的云端备份根目录（macOS 指向 iCloud Drive/PsyberBackups） */
export function getDefaultIcloudBackupDir(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") {
    return path.join(
      os.homedir(),
      "Library",
      "Mobile Documents",
      "com~apple~CloudDocs",
      "PsyberBackups",
    );
  }
  return path.join(os.homedir(), "PsyberBackups");
}

export function expandBackupHomePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2));
  return trimmed;
}

/** 判断 candidatePath 是否位于 parentDir 目录内（含等于 parentDir 本身） */
export function isPathInsideDir(parentDir: string, candidatePath: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 解析最终写入的实例级云端备份根目录：<baseTargetDir>/<instanceId> */
export function resolveCloudBackupRootDir(
  targetDir: string | undefined,
  instanceId: string,
): string {
  const base =
    typeof targetDir === "string" && targetDir.trim()
      ? path.resolve(expandBackupHomePath(targetDir))
      : getDefaultIcloudBackupDir();
  const safeInstance = instanceId.replace(/[^A-Za-z0-9._-]/g, "_") || "default";
  return path.join(base, safeInstance);
}

/** 检查备份目标路径是否落入 dataDir 内部（包含符号链接真实路径穿透），防递归打包膨胀 */
export async function isTargetInsideDataDir(targetDir: string, dataDir: string): Promise<boolean> {
  const resolvedTarget = path.resolve(expandBackupHomePath(targetDir));
  const resolvedData = path.resolve(dataDir);
  if (isPathInsideDir(resolvedData, resolvedTarget)) {
    return true;
  }
  const realData = await fs.realpath(resolvedData).catch(() => resolvedData);
  // 逐级向上找目标路径首个已存在的祖先，解析真实路径后再比对
  let cursor = resolvedTarget;
  const suffixParts: string[] = [];
  while (true) {
    try {
      const realCursor = await fs.realpath(cursor);
      const effectiveTarget = suffixParts.length > 0
        ? path.join(realCursor, ...suffixParts.reverse())
        : realCursor;
      return isPathInsideDir(realData, effectiveTarget);
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      suffixParts.push(path.basename(cursor));
      cursor = parent;
    }
  }
  return false;
}

function scryptAsync(
  passphrase: string,
  salt: Buffer,
  keyLen: number,
  options: crypto.ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(passphrase, salt, keyLen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

function prepareEncryptInputs(passphrase: string): { cleanPass: string; salt: Buffer; iv: Buffer } {
  // 仅用 trim() 拦截纯空白口令；保留真实口令的首尾空格，避免与用户输入不一致
  if (passphrase.trim().length === 0 || passphrase.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    throw new BackupError(
      "PASSPHRASE_TOO_SHORT",
      400,
      `加密口令至少需要 ${MIN_BACKUP_PASSPHRASE_LENGTH} 个字符（且不能全为空格）`,
    );
  }
  return {
    cleanPass: passphrase,
    salt: crypto.randomBytes(ENC_SALT_BYTES),
    iv: crypto.randomBytes(ENC_IV_BYTES),
  };
}

function parseEncryptedEnvelope(
  encrypted: Uint8Array,
  passphrase: string,
): { cleanPass: string; salt: Buffer; iv: Buffer; tag: Buffer; ciphertext: Buffer } {
  const buf = Buffer.isBuffer(encrypted) ? encrypted : Buffer.from(encrypted);
  if (buf.length < ENC_HEADER_BYTES) {
    throw new BackupError("INVALID_BACKUP", 400, "备份文件已损坏或不是有效的 Psyber 加密快照");
  }
  if (!buf.subarray(0, ENC_MAGIC.length).equals(ENC_MAGIC)) {
    throw new BackupError(
      "INVALID_BACKUP",
      400,
      "文件格式不匹配：不是 Psyber 加密备份快照（缺少 PSYBENC1 文件头）",
    );
  }
  if (passphrase.trim().length === 0) {
    throw new BackupError("PASSPHRASE_REQUIRED", 400, "请输入解密口令");
  }
  const cleanPass = passphrase;
  let offset = ENC_MAGIC.length;
  const salt = buf.subarray(offset, offset + ENC_SALT_BYTES);
  offset += ENC_SALT_BYTES;
  const iv = buf.subarray(offset, offset + ENC_IV_BYTES);
  offset += ENC_IV_BYTES;
  const tag = buf.subarray(offset, offset + ENC_TAG_BYTES);
  offset += ENC_TAG_BYTES;
  const ciphertext = buf.subarray(offset);
  return { cleanPass, salt, iv, tag, ciphertext };
}

function aesGcmEncrypt(plain: Uint8Array, key: Buffer, salt: Buffer, iv: Buffer): Uint8Array {
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([ENC_MAGIC, salt, iv, tag, encrypted]);
}

function aesGcmDecrypt(ciphertext: Buffer, key: Buffer, iv: Buffer, tag: Buffer): Uint8Array {
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new BackupError("INVALID_BACKUP", 400, "解密失败：口令错误或备份文件已被篡改/损坏");
  }
}

/** 同步加密（供离线单测/脚本使用；服务端异步路径请用 encryptBufferAsync） */
export function encryptBuffer(plain: Uint8Array, passphrase: string): Uint8Array {
  const { cleanPass, salt, iv } = prepareEncryptInputs(passphrase);
  const key = crypto.scryptSync(cleanPass, salt, 32, SCRYPT_PARAMS);
  return aesGcmEncrypt(plain, key, salt, iv);
}

/** 同步解密（供离线单测/脚本使用；服务端异步路径请用 decryptBufferAsync） */
export function decryptBuffer(encrypted: Uint8Array, passphrase: string): Uint8Array {
  const { cleanPass, salt, iv, tag, ciphertext } = parseEncryptedEnvelope(encrypted, passphrase);
  const key = crypto.scryptSync(cleanPass, salt, 32, SCRYPT_PARAMS);
  return aesGcmDecrypt(ciphertext, key, iv, tag);
}

/** 异步 scrypt + AES-256-GCM 加密，避免阻塞单进程事件循环 */
export async function encryptBufferAsync(plain: Uint8Array, passphrase: string): Promise<Uint8Array> {
  const { cleanPass, salt, iv } = prepareEncryptInputs(passphrase);
  const key = await scryptAsync(cleanPass, salt, 32, SCRYPT_PARAMS);
  return aesGcmEncrypt(plain, key, salt, iv);
}

/** 异步 scrypt + AES-256-GCM 解密并校验认证标签，避免阻塞单进程事件循环 */
export async function decryptBufferAsync(encrypted: Uint8Array, passphrase: string): Promise<Uint8Array> {
  const { cleanPass, salt, iv, tag, ciphertext } = parseEncryptedEnvelope(encrypted, passphrase);
  const key = await scryptAsync(cleanPass, salt, 32, SCRYPT_PARAMS);
  return aesGcmDecrypt(ciphertext, key, iv, tag);
}

/** 流式计算文件 SHA-256（避免将大 SQLite/资产文件整包读入内存） */
async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

async function readSqliteHeader(filePath: string): Promise<Buffer | null> {
  const fh = await fs.open(filePath, "r").catch(() => null);
  if (!fh) return null;
  try {
    const buf = Buffer.alloc(SQLITE_HEADER_MAGIC.length);
    const { bytesRead } = await fh.read(buf, 0, SQLITE_HEADER_MAGIC.length, 0);
    return bytesRead === SQLITE_HEADER_MAGIC.length ? buf : null;
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * 清理过期的每日 SQLite 备份：
 * - 保留最近 keepDailyCount（默认 7）份按本地日命名的备份，绝不误删 psyber-latest.sqlite 当前指向目标。
 */
export async function rotateDailyBackups(
  backupsDir: string,
  keepDailyCount = DEFAULT_KEEP_DAILY_COUNT,
): Promise<string[]> {
  const keepCount = Math.max(1, keepDailyCount);
  const latestLink = path.join(backupsDir, "psyber-latest.sqlite");
  let latestTarget: string | null = null;
  try {
    latestTarget = path.basename(await fs.readlink(latestLink));
  } catch {
    latestTarget = null;
  }

  let entries: string[];
  try {
    entries = await fs.readdir(backupsDir);
  } catch {
    return [];
  }

  const dailyFiles = entries
    .map((name) => {
      const m = DAILY_BACKUP_RE.exec(name);
      return m ? { name, dateKey: m[1]! } : null;
    })
    .filter((item): item is { name: string; dateKey: string } => item !== null)
    .sort((a, b) => b.dateKey.localeCompare(a.dateKey));

  const keepSet = new Set<string>(dailyFiles.slice(0, keepCount).map((f) => f.name));
  if (latestTarget) keepSet.add(latestTarget);

  const removed: string[] = [];
  for (const file of dailyFiles) {
    if (keepSet.has(file.name)) continue;
    await fs.rm(path.join(backupsDir, file.name), { force: true });
    removed.push(file.name);
  }
  return removed;
}

/**
 * 执行一次 SQLite 在线一致性热备（对齐 Spec 05 §4.1）：
 * 1. 按实例本地时区命名 psyber-YYYYMMDD.sqlite（绝不用 UTC toISOString()）；
 * 2. 参数化 VACUUM INTO 临时文件后原子 rename，防断电留下半截备份；
 * 3. 原子更新 psyber-latest.sqlite 软链并执行最近 7 份轮转；
 * 4. 统一单飞锁防与云端快照/导出并发重入。
 */
export async function performSqliteBackup(
  db: Database,
  dataDir: string,
  clock: Clock,
  opts: { keepDailyCount?: number } = {},
): Promise<string | null> {
  const lockKey = path.resolve(dataDir);
  if (snapshotInFlight.has(lockKey)) {
    return null;
  }
  snapshotInFlight.add(lockKey);

  const backupsDir = path.join(dataDir, "backups");
  const dateStr = localDay(clock.now(), clock.timeZone).replace(/-/g, "");
  const tmpFile = path.join(backupsDir, `psyber-${dateStr}.${crypto.randomUUID()}.sqlite.tmp`);
  const targetFile = path.join(backupsDir, `psyber-${dateStr}.sqlite`);
  const latestLink = path.join(backupsDir, "psyber-latest.sqlite");

  try {
    await fs.mkdir(backupsDir, { recursive: true });
    await fs.rm(tmpFile, { force: true });

    db.run("VACUUM INTO ?", [tmpFile]);
    await fs.rename(tmpFile, targetFile);

    const tmpLink = path.join(backupsDir, `.psyber-latest.${crypto.randomUUID()}.tmp`);
    await fs.symlink(path.basename(targetFile), tmpLink);
    await fs.rename(tmpLink, latestLink);

    await rotateDailyBackups(backupsDir, opts.keepDailyCount ?? DEFAULT_KEEP_DAILY_COUNT);
    return targetFile;
  } finally {
    await fs.rm(tmpFile, { force: true }).catch(() => {});
    snapshotInFlight.delete(lockKey);
  }
}

/** 根据 YYYYMMDD 计算 ISO 周标识（YYYY-Www），供轻轮转每周锚点去重 */
function isoWeekKeyFromYyyymmdd(yyyymmdd: string): string {
  const y = Number(yyyymmdd.slice(0, 4));
  const m = Number(yyyymmdd.slice(4, 6));
  const d = Number(yyyymmdd.slice(6, 8));
  const date = new Date(Date.UTC(y, m - 1, d));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((date.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

/**
 * 云端核心加密快照轻轮转：
 * - 保留最新 keepDaily 份（默认 7）；
 * - 在 keepDaily 之外，额外保留最近 keepWeekly 个尚未被日快照覆盖的 ISO 周内各自最新的一份锚点（默认 4）；
 * - 绝不删除最新一份快照。
 */
export async function rotateCloudSnapshots(
  snapshotsDir: string,
  keepDaily = 7,
  keepWeekly = 4,
): Promise<string[]> {
  const dailyLimit = Math.max(1, keepDaily);
  const weeklyLimit = Math.max(0, keepWeekly);
  let entries: string[];
  try {
    entries = await fs.readdir(snapshotsDir);
  } catch {
    return [];
  }

  const files = entries
    .map((name) => {
      const m = CLOUD_SNAPSHOT_RE.exec(name);
      return m ? { name, dateKey: m[1]! } : null;
    })
    .filter((item): item is { name: string; dateKey: string } => item !== null)
    .sort((a, b) => b.dateKey.localeCompare(a.dateKey));

  const keepSet = new Set<string>();
  const dailyWeeks = new Set<string>();
  const dailyFiles = files.slice(0, dailyLimit);
  for (const f of dailyFiles) {
    keepSet.add(f.name);
    dailyWeeks.add(isoWeekKeyFromYyyymmdd(f.dateKey));
  }

  if (weeklyLimit > 0) {
    const keptExtraWeeks = new Set<string>();
    for (const f of files.slice(dailyLimit)) {
      const wk = isoWeekKeyFromYyyymmdd(f.dateKey);
      // 跳过已被日快照覆盖的周，确保 keepWeekly 真正“额外”保留 N 个更早的周锚点
      if (dailyWeeks.has(wk) || keptExtraWeeks.has(wk)) continue;
      if (keptExtraWeeks.size >= weeklyLimit) break;
      keptExtraWeeks.add(wk);
      keepSet.add(f.name);
    }
  }

  if (files[0]) keepSet.add(files[0].name);

  const removed: string[] = [];
  for (const f of files) {
    if (keepSet.has(f.name)) continue;
    await fs.rm(path.join(snapshotsDir, f.name), { force: true });
    removed.push(f.name);
  }
  return removed;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * 递归复制普通文件与目录（严格跳过符号链接与特殊文件，防软链逃逸带出敏感凭据或系统文件）。
 */
async function copyDirRecursive(srcDir: string, destDir: string): Promise<void> {
  await fs.mkdir(destDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, destPath);
    }
    // 明确跳过符号链接、FIFO、socket 等非普通条目
  }
}

/** 构造脱敏后的 config.json（保留 instanceId 与所有设置，剥离 auth.devices 与 memoryMcp.tokens 哈希） */
function sanitizeConfigForSnapshot(cfg: PsyberConfig): PsyberConfig {
  return {
    ...cfg,
    auth: {
      devices: [],
    },
    ...(cfg.memoryMcp
      ? {
          memoryMcp: {
            ...cfg.memoryMcp,
            tokens: [],
          },
        }
      : {}),
  };
}

/** 异步执行系统 tar 命令，避免同步阻塞单进程事件循环；禁用 macOS AppleDouble 扩展属性文件 */
async function runTarAsync(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["tar", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

/** 校验 tar 条目安全性（禁止绝对路径、.. 越界、符号链接、硬链接、设备节点与 FIFO，并在解压前拦阻超限压缩炸弹） */
async function validateTarArchiveEntries(archivePath: string): Promise<void> {
  const namesRes = await runTarAsync(["-tzf", archivePath]);
  if (namesRes.exitCode !== 0) {
    throw new BackupError("INVALID_BACKUP", 400, "备份压缩包读取失败，文件可能已损坏");
  }
  const names = namesRes.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  for (const rawName of names) {
    if (rawName.includes("\0")) {
      throw new BackupError("INVALID_BACKUP", 400, "备份压缩包包含非法空字节路径");
    }
    const normalized = rawName.replace(/\\/g, "/");
    if (normalized.startsWith("/")) {
      throw new BackupError("INVALID_BACKUP", 400, `备份压缩包包含非法绝对路径：${rawName}`);
    }
    const segments = normalized.split("/");
    if (segments.some((seg) => seg === "..")) {
      throw new BackupError("INVALID_BACKUP", 400, `备份压缩包包含非法越界路径：${rawName}`);
    }
  }

  const listRes = await runTarAsync(["-tvzf", archivePath]);
  if (listRes.exitCode !== 0) {
    throw new BackupError("INVALID_BACKUP", 400, "备份压缩包条目清单校验失败，文件可能已损坏");
  }
  const lines = listRes.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  let declaredBytes = 0;
  for (const line of lines) {
    const typeChar = line[0];
    // 仅放行普通文件('-') 与目录('d')；拒绝符号链接('l')、硬链接('h')、设备/FIFO/socket 等
    if (typeChar !== "-" && typeChar !== "d") {
      throw new BackupError("INVALID_BACKUP", 400, `备份压缩包包含不安全的条目类型（${typeChar}），已拒绝恢复`);
    }
    if (typeChar === "-") {
      // 兼容 GNU tar（第 2 列为 user/group，第 3 列为字节数）与 BSD tar（第 5 列为字节数）
      const parts = line.trim().split(/\s+/);
      const sizeToken = parts[1]?.includes("/") ? parts[2] : parts[4];
      if (sizeToken && /^\d+$/.test(sizeToken)) {
        declaredBytes += Number(sizeToken);
        if (declaredBytes > MAX_BACKUP_UNPACKED_BYTES) {
          throw new BackupError("INVALID_BACKUP", 400, "备份包声明的解包体积超过安全上限（2 GB），已拒绝解压");
        }
      }
    }
  }
}

/** 解包后递归确认目录内不存在符号链接且总解包体积未超限 */
async function verifyExtractedTreeSafe(rootDir: string): Promise<void> {
  let totalBytes = 0;
  const realRoot = await fs.realpath(rootDir);
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const st = await fs.lstat(fullPath);
      if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
        throw new BackupError("INVALID_BACKUP", 400, `备份包内包含非法链接或特殊文件：${entry.name}`);
      }
      if (!isPathInsideDir(realRoot, await fs.realpath(fullPath))) {
        throw new BackupError("INVALID_BACKUP", 400, `备份包内存在逃逸路径：${entry.name}`);
      }
      if (st.isFile()) {
        totalBytes += st.size;
        if (totalBytes > MAX_BACKUP_UNPACKED_BYTES) {
          throw new BackupError("INVALID_BACKUP", 400, "备份包解包体积超过安全上限（2 GB），已中止");
        }
      } else if (st.isDirectory()) {
        await walk(fullPath);
      }
    }
  };
  await walk(rootDir);
}

/** 内部打包并加密核心快照（调用方须持有 snapshotInFlight 锁） */
async function buildEncryptedCoreSnapshotBytes(opts: {
  db: Database;
  dataDir: string;
  clock: Clock;
  config: PsyberConfig;
  passphrase: string;
}): Promise<{ bytes: Uint8Array; filename: string; manifest: BackupManifest }> {
  const { db, dataDir, clock, config, passphrase } = opts;
  if (passphrase.trim().length === 0 || passphrase.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    throw new BackupError(
      "PASSPHRASE_TOO_SHORT",
      400,
      `加密口令至少需要 ${MIN_BACKUP_PASSPHRASE_LENGTH} 个字符（且不能全为空格）`,
    );
  }
  const cleanPass = passphrase;

  const nowMs = clock.now();
  const dayStr = localDay(nowMs, clock.timeZone);
  const compactDay = dayStr.replace(/-/g, "");
  const filename = `psyber-core-${compactDay}.tar.gz.enc`;

  const tmpRoot = path.join(dataDir, ".tmp");
  await fs.mkdir(tmpRoot, { recursive: true });
  const workDir = path.join(tmpRoot, `backup-stage-${crypto.randomUUID()}`);
  const stageDir = path.join(workDir, "payload");
  const archivePath = path.join(workDir, `psyber-core-${compactDay}.tar.gz`);

  try {
    await fs.mkdir(stageDir, { recursive: true });

    // 1. SQLite 在线一致性热备（流式哈希，避免整库进内存）
    const stagedSqlite = path.join(stageDir, "psyber.sqlite");
    db.run("VACUUM INTO ?", [stagedSqlite]);
    const sqliteStat = await fs.stat(stagedSqlite);
    const sqliteSha256 = await computeFileSha256(stagedSqlite);

    const includes: string[] = ["psyber.sqlite", "config.json", "manifest.json"];

    // 2. 脱敏 config.json（保留 instanceId 与所有设置，剥离 auth.devices 与 memoryMcp.tokens）
    const sanitizedCfg = sanitizeConfigForSnapshot(config);
    await fs.writeFile(
      path.join(stageDir, "config.json"),
      JSON.stringify(sanitizedCfg, null, 2) + "\n",
      "utf8",
    );

    // 3. 复制核心目录（memory/ 含 .git，以及 desk / private / user_drawer；跳过符号链接）
    for (const dirName of CORE_BACKUP_DIRS) {
      const src = path.join(dataDir, dirName);
      if (await pathExists(src)) {
        await copyDirRecursive(src, path.join(stageDir, dirName));
        includes.push(`${dirName}/`);
      }
    }

    // 4. 若存在 DEPARTED.md（且为普通文件），一并归档
    const departedSrc = path.join(dataDir, "DEPARTED.md");
    const departedStat = await fs.lstat(departedSrc).catch(() => null);
    if (departedStat?.isFile()) {
      await fs.copyFile(departedSrc, path.join(stageDir, "DEPARTED.md"));
      includes.push("DEPARTED.md");
    }

    const manifest: BackupManifest = {
      schemaVersion: 1,
      instanceId: config.instanceId,
      localDay: dayStr,
      createdAt: nowMs,
      includes,
      sqliteBytes: sqliteStat.size,
      sqliteSha256,
    };
    await fs.writeFile(
      path.join(stageDir, "manifest.json"),
      JSON.stringify(manifest, null, 2) + "\n",
      "utf8",
    );

    // 5. 异步打包 tar.gz（macOS/Linux 系统内置 tar，不阻塞事件循环）
    const tarRes = await runTarAsync(["-czf", archivePath, "-C", stageDir, "."]);
    if (tarRes.exitCode !== 0) {
      const stderr = tarRes.stderr.trim();
      throw new BackupError(
        "PACK_FAILED",
        500,
        `打包核心快照失败：${stderr || `tar 退出码 ${tarRes.exitCode}`}`,
      );
    }

    const tarBytes = await fs.readFile(archivePath);
    const encryptedBytes = await encryptBufferAsync(tarBytes, cleanPass);
    return { bytes: encryptedBytes, filename, manifest };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 打包并加密一份完整核心快照（供一键导出直接调用，与本地/云端备份共享单飞锁）。
 * 严禁包含：credentials.json、logs/、backups/、.tmp/、.pending_restore/、local_pair.json。
 */
export async function createEncryptedCoreSnapshotBytes(opts: {
  db: Database;
  dataDir: string;
  clock: Clock;
  config: PsyberConfig;
  passphrase: string;
}): Promise<{ bytes: Uint8Array; filename: string; manifest: BackupManifest }> {
  const lockKey = path.resolve(opts.dataDir);
  if (snapshotInFlight.has(lockKey)) {
    throw new BackupError("BACKUP_IN_FLIGHT", 409, "当前已有备份或导出任务正在进行中，请稍候");
  }
  snapshotInFlight.add(lockKey);
  try {
    return await buildEncryptedCoreSnapshotBytes(opts);
  } finally {
    snapshotInFlight.delete(lockKey);
  }
}

async function syncSingleAssetDir(
  srcDir: string,
  destDir: string,
  dryRun: boolean,
  stats: AssetSyncStats,
  opts: { contentAddressed: boolean; compareHashOnSameSize?: boolean },
): Promise<void> {
  if (!(await pathExists(srcDir))) return;
  if (!dryRun) {
    await fs.mkdir(destDir, { recursive: true });
  }
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".tmp") || entry.name.endsWith(".tmp")) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await syncSingleAssetDir(srcPath, destPath, dryRun, stats, opts);
    } else if (entry.isFile()) {
      const srcStat = await fs.stat(srcPath);
      let needCopy = true;
      try {
        const destStat = await fs.stat(destPath);
        if (destStat.isFile() && destStat.size === srcStat.size) {
          if (opts.contentAddressed) {
            needCopy = false;
          } else if (opts.compareHashOnSameSize) {
            const [srcHash, destHash] = await Promise.all([
              computeFileSha256(srcPath),
              computeFileSha256(destPath),
            ]);
            needCopy = srcHash !== destHash;
          } else if (Math.abs(destStat.mtimeMs - srcStat.mtimeMs) < 2) {
            needCopy = false;
          }
        }
      } catch {
        needCopy = true;
      }
      if (!needCopy) {
        stats.skippedFiles += 1;
        continue;
      }
      if (!dryRun) {
        await fs.mkdir(path.dirname(destPath), { recursive: true });
        const tmpDest = `${destPath}.${crypto.randomUUID()}.tmp`;
        try {
          await fs.copyFile(srcPath, tmpDest);
          // 保留源 mtime，确保后续非内容寻址目录增量判定准确且能捕获同大小修改
          await fs.utimes(tmpDest, srcStat.atime, srcStat.mtime).catch(() => {});
          await fs.rename(tmpDest, destPath);
        } finally {
          await fs.rm(tmpDest, { force: true }).catch(() => {});
        }
      }
      stats.copiedFiles += 1;
      stats.copiedBytes += srcStat.size;
    }
  }
}

/**
 * 增量镜像同步 media/、stickers/ 及可选 library/ 到云端 assets/ 目录：
 * - media/ 按 SHA-256 哈希命名，按文件存在性与字节数跳过；
 * - stickers/ 与 library/ 非内容寻址，按字节数 + mtime 判定增量，避免同长度改写漏同步；
 * - 默认只增不删，避免本地 media_cleanup 清理过期的未引用文件时误抹云端存档。
 */
export async function syncAssetsMirror(
  dataDir: string,
  assetsDir: string,
  opts: {
    syncMedia: boolean;
    syncStickers: boolean;
    syncLibrary: boolean;
    dryRun?: boolean;
  },
): Promise<AssetSyncStats> {
  const stats: AssetSyncStats = { copiedFiles: 0, skippedFiles: 0, copiedBytes: 0 };
  const dryRun = Boolean(opts.dryRun);
  if (opts.syncMedia) {
    await syncSingleAssetDir(path.join(dataDir, "media"), path.join(assetsDir, "media"), dryRun, stats, {
      contentAddressed: true,
    });
  }
  if (opts.syncStickers) {
    await syncSingleAssetDir(
      path.join(dataDir, "stickers"),
      path.join(assetsDir, "stickers"),
      dryRun,
      stats,
      { contentAddressed: false },
    );
  }
  if (opts.syncLibrary) {
    await syncSingleAssetDir(
      path.join(dataDir, "library"),
      path.join(assetsDir, "library"),
      dryRun,
      stats,
      { contentAddressed: false },
    );
  }
  return stats;
}

/**
 * 执行一次完整的云端自动/手动备份（核心加密快照轻轮转 + 媒体单份增量镜像）。
 */
export async function performCloudBackup(opts: {
  db: Database;
  dataDir: string;
  clock: Clock;
  config: PsyberConfig;
  passphrase: string;
  dryRun?: boolean;
}): Promise<CloudBackupResult | null> {
  const lockKey = path.resolve(opts.dataDir);
  if (snapshotInFlight.has(lockKey)) {
    return null;
  }
  snapshotInFlight.add(lockKey);

  const backupCfg = mergeBackupConfig(opts.config.backup).cloud;
  const targetRootDir = resolveCloudBackupRootDir(backupCfg.targetDir, opts.config.instanceId);
  const snapshotsDir = path.join(targetRootDir, "snapshots");
  const assetsDir = path.join(targetRootDir, "assets");
  const dryRun = Boolean(opts.dryRun);

  try {
    if (backupCfg.targetDir && (await isTargetInsideDataDir(backupCfg.targetDir, opts.dataDir))) {
      throw new BackupError("INVALID_TARGET_DIR", 400, "云端备份目标目录不能位于当前数据目录内部");
    }

    const nowMs = opts.clock.now();
    const dayStr = localDay(nowMs, opts.clock.timeZone);
    const compactDay = dayStr.replace(/-/g, "");
    const snapshotFilename = `psyber-core-${compactDay}.tar.gz.enc`;
    const snapshotPath = path.join(snapshotsDir, snapshotFilename);

    if (dryRun) {
      const assets = await syncAssetsMirror(opts.dataDir, assetsDir, {
        syncMedia: backupCfg.syncMedia,
        syncStickers: backupCfg.syncStickers,
        syncLibrary: backupCfg.syncLibrary,
        dryRun: true,
      });
      return {
        ok: true,
        dryRun: true,
        targetRootDir,
        snapshotFilename,
        snapshotPath,
        snapshotBytes: 0,
        localDay: dayStr,
        createdAt: nowMs,
        removedSnapshots: [],
        assets,
      };
    }

    const { bytes, manifest } = await buildEncryptedCoreSnapshotBytes({
      db: opts.db,
      dataDir: opts.dataDir,
      clock: opts.clock,
      config: opts.config,
      passphrase: opts.passphrase,
    });

    await fs.mkdir(snapshotsDir, { recursive: true });
    const tmpTarget = path.join(snapshotsDir, `.${snapshotFilename}.${crypto.randomUUID()}.tmp`);
    try {
      await fs.writeFile(tmpTarget, bytes);
      await fs.rename(tmpTarget, snapshotPath);
    } finally {
      await fs.rm(tmpTarget, { force: true }).catch(() => {});
    }

    const removedSnapshots = await rotateCloudSnapshots(
      snapshotsDir,
      backupCfg.keepDaily,
      backupCfg.keepWeekly,
    );

    const assets = await syncAssetsMirror(opts.dataDir, assetsDir, {
      syncMedia: backupCfg.syncMedia,
      syncStickers: backupCfg.syncStickers,
      syncLibrary: backupCfg.syncLibrary,
      dryRun: false,
    });

    return {
      ok: true,
      dryRun: false,
      targetRootDir,
      snapshotFilename,
      snapshotPath,
      snapshotBytes: bytes.length,
      localDay: manifest.localDay,
      createdAt: manifest.createdAt,
      removedSnapshots,
      assets,
    };
  } finally {
    snapshotInFlight.delete(lockKey);
  }
}

/** 解密、安全校验 tar 条目、解压并强校 manifest.json + SQLite 文件头 + 必填 SHA-256 */
async function extractAndVerifySnapshot(
  encryptedBytes: Uint8Array,
  passphrase: string,
  extractDir: string,
  workDir: string,
): Promise<BackupManifest> {
  const tarGzBytes = await decryptBufferAsync(encryptedBytes, passphrase);
  const archivePath = path.join(workDir, "snapshot.tar.gz");
  await fs.mkdir(extractDir, { recursive: true });
  await fs.writeFile(archivePath, tarGzBytes);

  await validateTarArchiveEntries(archivePath);

  const extractRes = await runTarAsync([
    "-xzf",
    archivePath,
    "-C",
    extractDir,
    "--no-same-owner",
    "--no-same-permissions",
  ]);
  if (extractRes.exitCode !== 0) {
    const stderr = extractRes.stderr.trim();
    throw new BackupError(
      "INVALID_BACKUP",
      400,
      `解压备份包失败：${stderr || `tar 退出码 ${extractRes.exitCode}`}`,
    );
  }

  await verifyExtractedTreeSafe(extractDir);

  let manifest: BackupManifest;
  try {
    const manifestRaw = await fs.readFile(path.join(extractDir, "manifest.json"), "utf8");
    manifest = JSON.parse(manifestRaw) as BackupManifest;
  } catch {
    throw new BackupError("INVALID_BACKUP", 400, "备份包缺少有效的 manifest.json");
  }
  if (
    !manifest ||
    manifest.schemaVersion !== 1 ||
    typeof manifest.instanceId !== "string" ||
    !manifest.instanceId.trim() ||
    typeof manifest.localDay !== "string" ||
    !LOCAL_DAY_RE.test(manifest.localDay)
  ) {
    throw new BackupError("INVALID_BACKUP", 400, "备份清单 manifest.json 格式或版本不受支持");
  }
  if (typeof manifest.sqliteSha256 !== "string" || !SHA256_HEX_RE.test(manifest.sqliteSha256)) {
    throw new BackupError("INVALID_BACKUP", 400, "备份清单缺少有效的 psyber.sqlite SHA-256 校验值");
  }

  const extractedSqlite = path.join(extractDir, "psyber.sqlite");
  const header = await readSqliteHeader(extractedSqlite);
  if (!header || !header.equals(SQLITE_HEADER_MAGIC)) {
    throw new BackupError("INVALID_BACKUP", 400, "备份包内的 psyber.sqlite 无效或已损坏");
  }
  const actualHash = await computeFileSha256(extractedSqlite);
  if (actualHash.toLowerCase() !== manifest.sqliteSha256.toLowerCase()) {
    throw new BackupError("INVALID_BACKUP", 400, "psyber.sqlite SHA-256 校验失败，已中止恢复");
  }

  return manifest;
}

/** 解密并校验快照清单（不写入目标目录） */
export async function inspectEncryptedSnapshot(
  encryptedBytes: Uint8Array,
  passphrase: string,
): Promise<BackupManifest> {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-inspect-"));
  const extractDir = path.join(workDir, "extract");
  try {
    return await extractAndVerifySnapshot(encryptedBytes, passphrase, extractDir, workDir);
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function movePathWithFallback(src: string, dest: string): Promise<void> {
  try {
    await fs.rename(src, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EXDEV") {
      const st = await fs.lstat(src);
      if (st.isDirectory()) {
        await copyDirRecursive(src, dest);
      } else {
        await fs.copyFile(src, dest);
      }
      await fs.rm(src, { recursive: true, force: true });
      return;
    }
    throw err;
  }
}

async function readExistingConfigAuth(
  dataDir: string,
): Promise<{ devices: PairedDevice[]; mcpTokens: MemoryMcpToken[] }> {
  try {
    const raw = await fs.readFile(path.join(dataDir, "config.json"), "utf8");
    const parsed = JSON.parse(raw) as Partial<PsyberConfig>;
    return {
      devices: Array.isArray(parsed.auth?.devices) ? parsed.auth.devices : [],
      mcpTokens: Array.isArray(parsed.memoryMcp?.tokens) ? parsed.memoryMcp.tokens : [],
    };
  } catch {
    return { devices: [], mcpTokens: [] };
  }
}

async function collectRestoredItems(extractDir: string): Promise<string[]> {
  const items: string[] = ["psyber.sqlite"];
  if (await pathExists(path.join(extractDir, "config.json"))) items.push("config.json");
  for (const dirName of CORE_BACKUP_DIRS) {
    if (await pathExists(path.join(extractDir, dirName))) items.push(`${dirName}/`);
  }
  if (await pathExists(path.join(extractDir, "DEPARTED.md"))) items.push("DEPARTED.md");
  return items;
}

/**
 * 将已解包并校验通过的快照目录原子应用至目标数据目录（供离线 CLI 与启动阶段应用暂存恢复共用）。
 * - 留存原数据库（含 -wal/-shm）与原核心目录到 backups/pre-restore-<ts>*；
 * - 失败时自动回滚已替换的目录/文件；
 * - 严禁覆盖目标目录原有的 credentials.json 与 local_pair.json。
 */
async function applyExtractedSnapshot(opts: {
  extractDir: string;
  manifest: BackupManifest;
  targetDataDir: string;
  assetsDir?: string;
  preserveExistingConfigAuth?: PairedDevice[];
  preserveExistingMemoryMcpTokens?: MemoryMcpToken[];
  nowMs?: number;
  logger?: RuntimeLogger;
}): Promise<RestoreSnapshotResult> {
  const { extractDir, manifest, targetDataDir } = opts;
  await fs.mkdir(targetDataDir, { recursive: true });

  const ts = opts.nowMs ?? Date.now();
  const backupsDir = path.join(targetDataDir, "backups");
  const preRestoreBundleDir = path.join(backupsDir, `pre-restore-${ts}`);
  const restoredItems: string[] = [];
  const swappedPaths: Array<{ dest: string; backup: string }> = [];
  const createdPaths: string[] = [];

  const targetSqlite = path.join(targetDataDir, "psyber.sqlite");
  const targetConfigPath = path.join(targetDataDir, "config.json");
  const destDeparted = path.join(targetDataDir, "DEPARTED.md");
  const preRestoreConfigBackup = path.join(preRestoreBundleDir, "config.json");
  const preRestoreDepartedBackup = path.join(preRestoreBundleDir, "DEPARTED.md");
  let preRestoreBackupPath: string | undefined;
  let hadPreRestoreSqlite = false;
  let sqliteReplaced = false;
  let hadPreRestoreConfig = false;
  let configReplaced = false;
  let hadPreRestoreDeparted = false;
  let departedTouched = false;

  try {
    // 1. 若目标目录已有数据库，连同 -wal/-shm 完整备份为 pre-restore 保险副本
    if (await pathExists(targetSqlite)) {
      await fs.mkdir(backupsDir, { recursive: true });
      preRestoreBackupPath = path.join(backupsDir, `pre-restore-${ts}.sqlite`);
      await fs.copyFile(targetSqlite, preRestoreBackupPath);
      for (const suffix of ["-wal", "-shm"] as const) {
        if (await pathExists(`${targetSqlite}${suffix}`)) {
          await fs.copyFile(`${targetSqlite}${suffix}`, `${preRestoreBackupPath}${suffix}`);
        }
      }
      hadPreRestoreSqlite = true;
    }

    // 2. 清理旧 -wal / -shm 并原子替换主库
    sqliteReplaced = true;
    await fs.rm(`${targetSqlite}-wal`, { force: true }).catch(() => {});
    await fs.rm(`${targetSqlite}-shm`, { force: true }).catch(() => {});
    const tmpSqlite = path.join(targetDataDir, `.psyber.sqlite.restore.${crypto.randomUUID()}.tmp`);
    try {
      await fs.copyFile(path.join(extractDir, "psyber.sqlite"), tmpSqlite);
      await fs.rename(tmpSqlite, targetSqlite);
    } catch (err) {
      await fs.rm(tmpSqlite, { force: true }).catch(() => {});
      throw err;
    }
    restoredItems.push("psyber.sqlite");

    // 3. 恢复 config.json（保留现有已配对设备与对外记忆 MCP 令牌，防掉登录或复活已吊销令牌）
    const extractedConfigPath = path.join(extractDir, "config.json");
    if (await pathExists(extractedConfigPath)) {
      const cfgRaw = await fs.readFile(extractedConfigPath, "utf8");
      const parsedCfg = JSON.parse(cfgRaw) as PsyberConfig;
      parsedCfg.auth = {
        devices: opts.preserveExistingConfigAuth ?? [],
      };
      if (parsedCfg.memoryMcp || (opts.preserveExistingMemoryMcpTokens?.length ?? 0) > 0) {
        parsedCfg.memoryMcp = mergeMemoryMcpConfig(parsedCfg.memoryMcp, {
          tokens: opts.preserveExistingMemoryMcpTokens ?? [],
        });
      }
      if (await pathExists(targetConfigPath)) {
        await fs.mkdir(preRestoreBundleDir, { recursive: true });
        await fs.copyFile(targetConfigPath, preRestoreConfigBackup);
        hadPreRestoreConfig = true;
      }
      const tmpCfg = path.join(targetDataDir, `.config.restore.${crypto.randomUUID()}.tmp`);
      try {
        await fs.writeFile(tmpCfg, JSON.stringify(parsedCfg, null, 2) + "\n", "utf8");
        await fs.rename(tmpCfg, targetConfigPath);
        configReplaced = true;
      } catch (err) {
        await fs.rm(tmpCfg, { force: true }).catch(() => {});
        throw err;
      }
      restoredItems.push("config.json");
    }

    // 4. 原子切换核心目录（先将原目录迁入 pre-restore 保险区，再迁入新目录，失败可回滚）
    for (const dirName of CORE_BACKUP_DIRS) {
      const srcSub = path.join(extractDir, dirName);
      if (!(await pathExists(srcSub))) continue;
      const destSub = path.join(targetDataDir, dirName);
      const stagingSub = path.join(targetDataDir, `.${dirName}.restore.${crypto.randomUUID()}.tmp`);
      await copyDirRecursive(srcSub, stagingSub);
      try {
        if (await pathExists(destSub)) {
          await fs.mkdir(preRestoreBundleDir, { recursive: true });
          const backupSub = path.join(preRestoreBundleDir, dirName);
          await movePathWithFallback(destSub, backupSub);
          swappedPaths.push({ dest: destSub, backup: backupSub });
        } else {
          createdPaths.push(destSub);
        }
        await fs.rename(stagingSub, destSub);
        restoredItems.push(`${dirName}/`);
      } catch (err) {
        await fs.rm(stagingSub, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
    }

    // 5. 恢复 DEPARTED.md（快照含该文件时原子替换，快照不含时清除残留告别文件并留存旧副本）
    const extractedDeparted = path.join(extractDir, "DEPARTED.md");
    const destDepartedExists = await pathExists(destDeparted);
    if (await pathExists(extractedDeparted)) {
      if (destDepartedExists) {
        await fs.mkdir(preRestoreBundleDir, { recursive: true });
        await fs.copyFile(destDeparted, preRestoreDepartedBackup);
        hadPreRestoreDeparted = true;
      }
      const tmpDeparted = path.join(targetDataDir, `.DEPARTED.restore.${crypto.randomUUID()}.tmp`);
      try {
        await fs.copyFile(extractedDeparted, tmpDeparted);
        await fs.rename(tmpDeparted, destDeparted);
        departedTouched = true;
      } catch (err) {
        await fs.rm(tmpDeparted, { force: true }).catch(() => {});
        throw err;
      }
      restoredItems.push("DEPARTED.md");
    } else if (destDepartedExists) {
      await fs.mkdir(preRestoreBundleDir, { recursive: true });
      await fs.copyFile(destDeparted, preRestoreDepartedBackup);
      hadPreRestoreDeparted = true;
      await fs.rm(destDeparted, { force: true });
      departedTouched = true;
    }
  } catch (err) {
    // 全量回滚已切换的目录、DEPARTED.md、config.json 与 SQLite（含 -wal/-shm），避免留下半截数据目录
    for (const p of createdPaths.reverse()) {
      await fs.rm(p, { recursive: true, force: true }).catch(() => {});
    }
    for (const { dest, backup } of swappedPaths.reverse()) {
      await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
      await movePathWithFallback(backup, dest).catch(() => {});
    }
    if (departedTouched) {
      if (hadPreRestoreDeparted && (await pathExists(preRestoreDepartedBackup))) {
        await fs.copyFile(preRestoreDepartedBackup, destDeparted).catch(() => {});
      } else {
        await fs.rm(destDeparted, { force: true }).catch(() => {});
      }
    }
    if (configReplaced) {
      if (hadPreRestoreConfig && (await pathExists(preRestoreConfigBackup))) {
        await fs.copyFile(preRestoreConfigBackup, targetConfigPath).catch(() => {});
      } else {
        await fs.rm(targetConfigPath, { force: true }).catch(() => {});
      }
    }
    if (sqliteReplaced) {
      await fs.rm(`${targetSqlite}-wal`, { force: true }).catch(() => {});
      await fs.rm(`${targetSqlite}-shm`, { force: true }).catch(() => {});
      if (hadPreRestoreSqlite && preRestoreBackupPath && (await pathExists(preRestoreBackupPath))) {
        await fs.copyFile(preRestoreBackupPath, targetSqlite).catch(() => {});
        for (const suffix of ["-wal", "-shm"] as const) {
          if (await pathExists(`${preRestoreBackupPath}${suffix}`)) {
            await fs.copyFile(`${preRestoreBackupPath}${suffix}`, `${targetSqlite}${suffix}`).catch(() => {});
          }
        }
      } else {
        await fs.rm(targetSqlite, { force: true }).catch(() => {});
      }
    }
    throw err;
  }

  // 6. 可选：从云端 assetsDir 回填 media / stickers / library（独立容错，不因媒体目录瞬时不可读回滚已切换的核心数据）
  let restoredAssetFiles = 0;
  if (opts.assetsDir && (await pathExists(opts.assetsDir))) {
    try {
      for (const assetSub of ASSET_SYNC_DIRS) {
        const srcAsset = path.join(opts.assetsDir, assetSub);
        if (!(await pathExists(srcAsset))) continue;
        const stats: AssetSyncStats = { copiedFiles: 0, skippedFiles: 0, copiedBytes: 0 };
        await syncSingleAssetDir(srcAsset, path.join(targetDataDir, assetSub), false, stats, {
          contentAddressed: assetSub === "media",
          compareHashOnSameSize: assetSub !== "media",
        });
        restoredAssetFiles += stats.copiedFiles;
      }
    } catch (err) {
      const sanitized = sanitizeLogError(err, targetDataDir);
      (opts.logger ?? noopLogger).warn(
        "backup",
        "backup.restore_asset_backfill_failed",
        "恢复云端附属媒体资源失败（核心快照已成功应用）",
        {
          code: sanitized.code ?? sanitized.name,
          meta: { error: sanitized },
        },
      );
    }
  }

  return {
    ok: true,
    manifest,
    restoredItems,
    restoredAssetFiles,
    ...(preRestoreBackupPath ? { preRestoreBackupPath } : {}),
  };
}

/**
 * 离线安全恢复加密核心快照（供 CLI `bun run restore` 及单测直接调用；切勿在活跃 DB 连接上直接调用）。
 */
export async function restoreFromEncryptedSnapshot(opts: {
  encryptedBytes: Uint8Array;
  targetDataDir: string;
  passphrase: string;
  assetsDir?: string;
  preserveExistingConfigAuth?: PairedDevice[];
  preserveExistingMemoryMcpTokens?: MemoryMcpToken[];
  nowMs?: number;
  logger?: RuntimeLogger;
}): Promise<RestoreSnapshotResult> {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-restore-"));
  const extractDir = path.join(workDir, "extract");
  try {
    const manifest = await extractAndVerifySnapshot(
      opts.encryptedBytes,
      opts.passphrase,
      extractDir,
      workDir,
    );
    return await applyExtractedSnapshot({
      extractDir,
      manifest,
      targetDataDir: opts.targetDataDir,
      assetsDir: opts.assetsDir,
      preserveExistingConfigAuth: opts.preserveExistingConfigAuth,
      preserveExistingMemoryMcpTokens: opts.preserveExistingMemoryMcpTokens,
      nowMs: opts.nowMs,
      logger: opts.logger,
    });
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 在线暂存加密快照恢复至 <dataDir>/.pending_restore/，绝不碰运行中的 SQLite / config.json / memory/。
 * 下次重启时由 bootPsyberRuntime 调用 applyPendingRestore 在打开数据库前原子应用。
 */
export async function stageEncryptedSnapshotRestore(opts: {
  encryptedBytes: Uint8Array;
  targetDataDir: string;
  passphrase: string;
  assetsDir?: string;
  nowMs?: number;
}): Promise<StageRestoreResult> {
  const lockKey = path.resolve(opts.targetDataDir);
  if (restoreStageInFlight.has(lockKey)) {
    throw new BackupError("RESTORE_IN_FLIGHT", 409, "当前已有恢复暂存任务正在进行中，请稍候");
  }
  restoreStageInFlight.add(lockKey);

  const pendingRoot = path.join(opts.targetDataDir, PENDING_RESTORE_DIR_NAME);
  const stageDirName = `stage-${crypto.randomUUID()}`;
  const stageDir = path.join(pendingRoot, stageDirName);
  const extractDir = path.join(stageDir, "extract");

  try {
    await fs.mkdir(pendingRoot, { recursive: true });
    const manifest = await extractAndVerifySnapshot(
      opts.encryptedBytes,
      opts.passphrase,
      extractDir,
      stageDir,
    );
    // 清理临时压缩包，仅保留校验通过的 extract/ 供启动切换
    await fs.rm(path.join(stageDir, "snapshot.tar.gz"), { force: true }).catch(() => {});

    const restoredItems = await collectRestoredItems(extractDir);
    const stagedAt = opts.nowMs ?? Date.now();
    const meta: PendingRestoreMeta = {
      version: 1,
      stagedAt,
      stageDirName,
      manifest,
      restoredItems,
      ...(opts.assetsDir ? { assetsDir: opts.assetsDir } : {}),
    };

    const metaPath = path.join(pendingRoot, PENDING_RESTORE_META_FILE);
    const tmpMeta = path.join(pendingRoot, `.${PENDING_RESTORE_META_FILE}.${crypto.randomUUID()}.tmp`);
    await fs.writeFile(tmpMeta, JSON.stringify(meta, null, 2) + "\n", "utf8");
    await fs.rename(tmpMeta, metaPath);

    // 移除旧的暂存目录（仅在新的 pending.json 原子落盘之后清理）
    const entries = await fs.readdir(pendingRoot).catch(() => [] as string[]);
    for (const name of entries) {
      if (name === PENDING_RESTORE_META_FILE || name === stageDirName) continue;
      if (STAGE_DIR_NAME_RE.test(name)) {
        await fs.rm(path.join(pendingRoot, name), { recursive: true, force: true }).catch(() => {});
      }
    }

    return { ok: true, staged: true, manifest, restoredItems, stagedAt };
  } catch (err) {
    await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  } finally {
    restoreStageInFlight.delete(lockKey);
  }
}

/** 读取待重启应用的暂存恢复摘要（供 /api/v1/backup/status 展示） */
export async function getPendingRestoreInfo(dataDir: string): Promise<PendingRestoreSummary | undefined> {
  const metaPath = path.join(dataDir, PENDING_RESTORE_DIR_NAME, PENDING_RESTORE_META_FILE);
  try {
    const raw = await fs.readFile(metaPath, "utf8");
    const meta = JSON.parse(raw) as PendingRestoreMeta;
    if (meta.version !== 1 || !STAGE_DIR_NAME_RE.test(meta.stageDirName) || !meta.manifest) {
      return undefined;
    }
    return {
      stagedAt: meta.stagedAt,
      restoredDay: meta.manifest.localDay,
      instanceId: meta.manifest.instanceId,
      restoredItems: Array.isArray(meta.restoredItems) ? meta.restoredItems : [],
      hasAssetsDir: Boolean(meta.assetsDir),
    };
  } catch {
    return undefined;
  }
}

/**
 * 启动阶段（在 loadOrCreateConfig 与 openDatabase 之前）原子应用暂存恢复。
 * 保留当前磁盘 config.json 的 auth.devices 与 memoryMcp.tokens，防重启后掉登录或复活已吊销令牌。
 */
export async function applyPendingRestore(
  dataDir: string,
  nowMs?: number,
  logger?: RuntimeLogger,
): Promise<RestoreSnapshotResult | null> {
  const pendingRoot = path.join(dataDir, PENDING_RESTORE_DIR_NAME);
  const metaPath = path.join(pendingRoot, PENDING_RESTORE_META_FILE);
  let raw: string;
  try {
    raw = await fs.readFile(metaPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }

  const meta = JSON.parse(raw) as PendingRestoreMeta;
  if (meta.version !== 1 || !STAGE_DIR_NAME_RE.test(meta.stageDirName) || !meta.manifest) {
    throw new BackupError("INVALID_PENDING_RESTORE", 500, "暂存恢复元数据 pending.json 无效，已中止启动");
  }
  const stageDir = path.join(pendingRoot, meta.stageDirName);
  const extractDir = path.join(stageDir, "extract");
  const realPendingRoot = await fs.realpath(pendingRoot);
  const realExtractDir = await fs.realpath(extractDir).catch(() => null);
  if (!realExtractDir || !isPathInsideDir(realPendingRoot, realExtractDir)) {
    throw new BackupError("INVALID_PENDING_RESTORE", 500, "暂存恢复目录缺失或越界，已中止启动");
  }

  const { devices, mcpTokens } = await readExistingConfigAuth(dataDir);
  const res = await applyExtractedSnapshot({
    extractDir: realExtractDir,
    manifest: meta.manifest,
    targetDataDir: dataDir,
    assetsDir: meta.assetsDir,
    preserveExistingConfigAuth: devices,
    preserveExistingMemoryMcpTokens: mcpTokens,
    nowMs,
    logger,
  });

  await fs.rm(pendingRoot, { recursive: true, force: true }).catch(() => {});
  return res;
}

/** 逐级向上寻找第一个已存在的祖先目录探测可写性 */
async function checkPathWritableRecursive(targetPath: string): Promise<boolean> {
  let cursor = path.resolve(targetPath);
  while (true) {
    try {
      await fs.stat(cursor);
      await fs.access(cursor, fs.constants.W_OK);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        return false;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) return false;
      cursor = parent;
    }
  }
}

/** 读取本地与云端备份状态，供设置页与 CLI 展示 */
export async function getCloudBackupStatus(opts: {
  dataDir: string;
  config: PsyberConfig;
  passphraseConfigured: boolean;
  lastRun?: CloudBackupStatus["lastRun"];
}): Promise<CloudBackupStatus> {
  const backupCfg = mergeBackupConfig(opts.config.backup).cloud;
  const defaultIcloudDir = getDefaultIcloudBackupDir();
  const resolvedRootDir = resolveCloudBackupRootDir(backupCfg.targetDir, opts.config.instanceId);
  const snapshotsDir = path.join(resolvedRootDir, "snapshots");

  let localSqliteBackupCount = 0;
  try {
    const localEntries = await fs.readdir(path.join(opts.dataDir, "backups"));
    localSqliteBackupCount = localEntries.filter((n) => DAILY_BACKUP_RE.test(n)).length;
  } catch {
    localSqliteBackupCount = 0;
  }

  let targetDirExists = false;
  try {
    const st = await fs.stat(resolvedRootDir);
    targetDirExists = st.isDirectory();
  } catch {
    targetDirExists = false;
  }
  const targetDirWritable = await checkPathWritableRecursive(resolvedRootDir);

  const snapshots: CloudBackupSnapshotItem[] = [];
  try {
    const entries = await fs.readdir(snapshotsDir);
    for (const name of entries) {
      const m = CLOUD_SNAPSHOT_RE.exec(name);
      if (!m) continue;
      const fullPath = path.join(snapshotsDir, name);
      const st = await fs.stat(fullPath).catch(() => null);
      if (!st || !st.isFile()) continue;
      const rawDay = m[1]!;
      snapshots.push({
        filename: name,
        localDay: `${rawDay.slice(0, 4)}-${rawDay.slice(4, 6)}-${rawDay.slice(6, 8)}`,
        sizeBytes: st.size,
        mtimeMs: Math.floor(st.mtimeMs),
        fullPath,
      });
    }
    snapshots.sort((a, b) => b.localDay.localeCompare(a.localDay) || b.mtimeMs - a.mtimeMs);
  } catch {
    // 快照目录尚未创建
  }

  const pendingRestore = await getPendingRestoreInfo(opts.dataDir);

  return {
    enabled: backupCfg.enabled,
    passphraseConfigured: opts.passphraseConfigured,
    configuredTargetDir: backupCfg.targetDir,
    defaultIcloudDir,
    resolvedRootDir,
    targetDirExists,
    targetDirWritable,
    localSqliteBackupCount,
    snapshots,
    ...(pendingRestore ? { pendingRestore } : {}),
    ...(opts.lastRun ? { lastRun: opts.lastRun } : {}),
  };
}
