import fs from "node:fs/promises";
import path from "node:path";
import type { Database } from "bun:sqlite";
import type { Clock } from "./clock.ts";
import { mergeMediaCleanupConfig, type PsyberConfig } from "./config.ts";
import { noopLogger, sanitizeLogError, type RuntimeLogger } from "./logger.ts";
import { STRUCTURAL_MEDIA_ORIGINS } from "./media.ts";

export { STRUCTURAL_MEDIA_ORIGINS };

/** 瞬态媒体资产：走 transientTtlHours（默认 24 小时） */
export const TRANSIENT_MEDIA_ORIGINS = new Set<string>([
  "cinema_frame",
  "music_listen",
  "system_audio",
]);

/** 聊天与创作媒体资产：走 chatMediaTtlDays（默认 30 天） */
export const CHAT_MEDIA_ORIGINS = new Set<string>([
  "user_upload",
  "creative",
]);

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const MEDIA_REF_RE = /(?:media:|\/api\/v1\/media\/|media\/(?:[a-f0-9]{2}\/)?)([a-f0-9]{64})(?![a-f0-9])/gi;
const TEXT_SCAN_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
  ".html",
  ".htm",
  ".csv",
  ".toml",
]);
const MAX_TEXT_SCAN_BYTES = 2 * 1024 * 1024; // 2 MiB
const SKIP_DIR_NAMES = new Set([".git", "node_modules", ".tmp"]);

export interface MediaCleanupResult {
  enabled: boolean;
  scannedCount: number;
  protectedCount: number;
  skippedActiveSessionCount: number;
  deletedCount: number;
  freedBytes: number;
  deletedHashes: string[];
}

/**
 * 从任意文本中提取媒体仓 SHA-256 哈希引用（支持 media:<hash>、media/<hash>、media/<ab>/<hash>、/api/v1/media/<hash>）。
 */
export function extractMediaHashesFromText(text: string): Set<string> {
  const out = new Set<string>();
  if (!text) return out;
  MEDIA_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MEDIA_REF_RE.exec(text)) !== null) {
    if (match[1]) {
      out.add(match[1].toLowerCase());
    }
  }
  return out;
}

async function scanDirectoryForMediaRefs(dirPath: string, out: Set<string>): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIR_NAMES.has(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    const absPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await scanDirectoryForMediaRefs(absPath, out);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!TEXT_SCAN_EXTENSIONS.has(ext)) continue;
    try {
      const stat = await fs.stat(absPath);
      if (stat.size > MAX_TEXT_SCAN_BYTES) continue;
      const content = await fs.readFile(absPath, "utf8");
      for (const h of extractMediaHashesFromText(content)) {
        out.add(h);
      }
    } catch {
      // 单文件读取失败静默跳过
    }
  }
}

function queryRowsSafe<T>(db: Database, sql: string): T[] {
  try {
    return db.query(sql).all() as T[];
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/no such table/i.test(msg)) {
      return [];
    }
    throw err;
  }
}

/**
 * 收集所有受 GC Roots 保护的媒体哈希集合：
 * 1) 配置中的双人头像（config.avatars）
 * 2) SQLite 持久表（stickers、hub_items、hub_notes、hub_book_chapters、user_collections）
 * 3) 本地持久空间目录文本引用（memory/、desk/、private/、user_drawer/）
 */
export async function collectProtectedMediaHashes(opts: {
  db: Database;
  dataDir: string;
  config: PsyberConfig;
}): Promise<Set<string>> {
  const protectedHashes = new Set<string>();
  const addHash = (raw: unknown): void => {
    if (typeof raw === "string" && SHA256_HEX_RE.test(raw.trim())) {
      protectedHashes.add(raw.trim().toLowerCase());
    }
  };
  const scanText = (raw: unknown): void => {
    if (typeof raw !== "string" || !raw) return;
    for (const h of extractMediaHashesFromText(raw)) {
      protectedHashes.add(h);
    }
  };

  // 1) 双人头像
  addHash(opts.config.avatars?.userHash);
  addHash(opts.config.avatars?.residentHash);

  // 2) SQLite 结构性与收藏/笔记表
  for (const row of queryRowsSafe<{ media_hash: string | null }>(
    opts.db,
    "SELECT media_hash FROM stickers WHERE media_hash IS NOT NULL",
  )) {
    addHash(row.media_hash);
  }
  for (const row of queryRowsSafe<{ cover_media_hash: string | null; meta_json: string | null }>(
    opts.db,
    "SELECT cover_media_hash, meta_json FROM hub_items",
  )) {
    addHash(row.cover_media_hash);
    scanText(row.meta_json);
  }
  for (const row of queryRowsSafe<{ quote_text: string | null; body: string | null }>(
    opts.db,
    "SELECT quote_text, body FROM hub_notes",
  )) {
    scanText(row.quote_text);
    scanText(row.body);
  }
  for (const row of queryRowsSafe<{ content_json: string | null }>(
    opts.db,
    "SELECT content_json FROM hub_book_chapters",
  )) {
    scanText(row.content_json);
  }
  for (const row of queryRowsSafe<{
    media_hash: string | null;
    excerpt: string | null;
    note: string | null;
  }>(opts.db, "SELECT media_hash, excerpt, note FROM user_collections")) {
    addHash(row.media_hash);
    scanText(row.excerpt);
    scanText(row.note);
  }

  // 3) 持久化文本目录（memory/、desk/、private/、user_drawer/）
  const scanRoots = [
    path.join(opts.dataDir, "memory"),
    path.join(opts.dataDir, "desk"),
    path.join(opts.dataDir, "private"),
    path.join(opts.dataDir, "user_drawer"),
  ];
  await Promise.all(scanRoots.map((dir) => scanDirectoryForMediaRefs(dir, protectedHashes)));

  return protectedHashes;
}

/**
 * 引用感知媒体仓分级清理（Mark-and-Sweep GC）：
 * - 永远保护结构性资产（sticker / hub_cover / hub_book_image）、所有 GC Roots 引用与活跃伴看会话帧；
 * - 瞬态资产（cinema_frame / music_listen / system_audio）按 transientTtlHours 过期淘汰；
 * - 聊天与创作资产（user_upload / creative）按 chatMediaTtlDays 过期淘汰（设为 0 永不清理）；
 * - 淘汰仅删除磁盘原文件并将 media_assets.expired 置 1，保留数据库行与事件摘要，客户端收到 410 MEDIA_EXPIRED。
 */
export async function runMediaCleanup(opts: {
  db: Database;
  dataDir: string;
  clock: Clock;
  config: PsyberConfig;
  logger?: RuntimeLogger;
}): Promise<MediaCleanupResult> {
  const cleanupCfg = mergeMediaCleanupConfig(opts.config.mediaCleanup);
  if (!cleanupCfg.enabled) {
    return {
      enabled: false,
      scannedCount: 0,
      protectedCount: 0,
      skippedActiveSessionCount: 0,
      deletedCount: 0,
      freedBytes: 0,
      deletedHashes: [],
    };
  }

  const nowMs = opts.clock.now();
  const protectedHashes = await collectProtectedMediaHashes({
    db: opts.db,
    dataDir: opts.dataDir,
    config: opts.config,
  });

  const activeSessionIds = new Set<string>(
    queryRowsSafe<{ id: string }>(
      opts.db,
      "SELECT id FROM activity_sessions WHERE status IN ('active', 'stale')",
    ).map((r) => r.id),
  );

  const rows = opts.db
    .query(
      "SELECT hash, ext, size_bytes, origin, activity_session_id, pinned, created_at FROM media_assets WHERE expired = 0",
    )
    .all() as Array<{
    hash: string;
    ext: string;
    size_bytes: number;
    origin: string;
    activity_session_id: string | null;
    pinned: number;
    created_at: number;
  }>;

  let protectedCount = 0;
  let skippedActiveSessionCount = 0;
  let deletedCount = 0;
  let freedBytes = 0;
  const deletedHashes: string[] = [];

  const recheckStmt = opts.db.query(
    "SELECT created_at, pinned, expired FROM media_assets WHERE hash = ?",
  );
  const markExpiredStmt = opts.db.query(
    "UPDATE media_assets SET expired = 1 WHERE hash = ? AND created_at = ? AND pinned = 0",
  );

  for (const row of rows) {
    const lowerHash = row.hash.toLowerCase();
    if (row.pinned === 1 || STRUCTURAL_MEDIA_ORIGINS.has(row.origin) || protectedHashes.has(lowerHash)) {
      protectedCount += 1;
      continue;
    }
    if (row.activity_session_id && activeSessionIds.has(row.activity_session_id)) {
      skippedActiveSessionCount += 1;
      continue;
    }

    let ttlMs: number | null = null;
    if (TRANSIENT_MEDIA_ORIGINS.has(row.origin)) {
      if (cleanupCfg.transientTtlHours <= 0) continue;
      ttlMs = cleanupCfg.transientTtlHours * 3_600_000;
    } else if (CHAT_MEDIA_ORIGINS.has(row.origin)) {
      if (cleanupCfg.chatMediaTtlDays <= 0) continue;
      ttlMs = cleanupCfg.chatMediaTtlDays * 86_400_000;
    } else {
      // 未知来源保守跳过
      protectedCount += 1;
      continue;
    }

    if (nowMs - row.created_at < ttlMs) {
      continue;
    }

    const latest = recheckStmt.get(row.hash) as {
      created_at: number;
      pinned: number;
      expired: number;
    } | null;
    if (!latest || latest.expired === 1 || latest.pinned === 1 || latest.created_at !== row.created_at) {
      if (latest?.pinned === 1) {
        protectedCount += 1;
      }
      continue;
    }

    const absPath = path.join(opts.dataDir, "media", lowerHash.slice(0, 2), `${lowerHash}.${row.ext}`);
    try {
      await fs.unlink(absPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        const sanitized = sanitizeLogError(err, opts.dataDir);
        (opts.logger ?? noopLogger).warn("media", "media.cleanup_unlink_failed", "清理过期媒体文件失败，已跳过该项", {
          code: sanitized.code ?? sanitized.name,
          meta: { hashPrefix: lowerHash.slice(0, 12), error: sanitized },
        });
        continue;
      }
    }

    markExpiredStmt.run(row.hash, row.created_at);
    deletedCount += 1;
    freedBytes += Number.isFinite(row.size_bytes) ? row.size_bytes : 0;
    deletedHashes.push(lowerHash);
  }

  return {
    enabled: true,
    scannedCount: rows.length,
    protectedCount,
    skippedActiveSessionCount,
    deletedCount,
    freedBytes,
    deletedHashes,
  };
}
