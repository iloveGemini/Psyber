import type { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Clock } from "../../core/clock.ts";
import { readLegacySealedDrawerEntry } from "../../core/legacy_sealed.ts";
import { ulid } from "../../core/ulid.ts";
import type { EventStore } from "../../store/events.ts";
import { resolveRealPathSafe } from "../bash.ts";
import {
  buildExcerpt,
  canActorMoveToDrawer,
  computeCapsuleState,
  parseUnlockAtMs,
  deriveMarkdownTitle,
  inferAuthor,
  inferContributors,
  inferNoteKind,
  isCapsuleConcealed,
  mergeContributor,
  normalizeUnlockAtInput,
  parseChecklistSummary,
  parseSpaceMarkdown,
  parseTimestampMs,
  serializeSpaceMarkdown,
} from "./frontmatter.ts";
import {
  VALID_COLLECTION_KINDS,
  type CapsuleState,
  type CollectionKind,
  type DeskCardRecord,
  type DeskDoorNoteItem,
  type DeskFileSummary,
  type DeskNoteDetail,
  type DeskNoteSummary,
  type DeskOverview,
  type DeskRuntimeSnippet,
  type DrawerAccessDecision,
  type DrawerAccessRequestRecord,
  type DrawerAccessRequestStatus,
  type ResidentDrawerEntrySummary,
  type SpaceActor,
  type SpaceFrontmatter,
  type SpaceNoteKind,
  type UserCollectionItem,
  type UserDrawerNoteDetail,
  type UserDrawerNoteSummary,
  type UserSharePayload,
  type VisibleUserNoteForResident,
} from "./types.ts";

const MAX_SCAN_DEPTH = 4;
const MAX_SCAN_ENTRIES = 300;
const MAX_NOTE_CONTENT_CHARS = 256_000;
const NOTE_ID_RE = /^[\p{Script=Han}a-zA-Z0-9_-]{1,80}$/u;
const HIDDEN_PRIVATE_PREFIX = "_hidden";

const IMAGE_EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
};

const TEXT_EXT_TO_MIME: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".ini": "text/plain",
  ".conf": "text/plain",
  ".env": "text/plain",
  ".json": "application/json",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".toml": "application/toml",
  ".xml": "application/xml",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".js": "text/javascript",
  ".jsx": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".py": "text/x-python",
  ".dart": "text/x-dart",
  ".swift": "text/x-swift",
  ".go": "text/x-go",
  ".rs": "text/x-rust",
  ".java": "text/x-java",
  ".kt": "text/x-kotlin",
  ".c": "text/x-c",
  ".h": "text/x-c",
  ".cpp": "text/x-c++",
  ".hpp": "text/x-c++",
  ".sh": "text/x-shellscript",
  ".bash": "text/x-shellscript",
  ".zsh": "text/x-shellscript",
  ".sql": "application/sql",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".scss": "text/x-scss",
  ".less": "text/x-less",
  ".vue": "text/plain",
};

const BINARY_EXT_TO_MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".epub": "application/epub+zip",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".doc": "application/msword",
  ".xls": "application/vnd.ms-excel",
  ".ppt": "application/vnd.ms-powerpoint",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;

export function isMarkdownFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext === ".md" || ext === ".markdown";
}

function guessMimeType(filePath: string): { mimeType: string; isImage: boolean; isKnownBinary: boolean } {
  const ext = path.extname(filePath).toLowerCase();
  const img = IMAGE_EXT_TO_MIME[ext];
  if (img) return { mimeType: img, isImage: true, isKnownBinary: ext !== ".svg" };
  const txt = TEXT_EXT_TO_MIME[ext];
  if (txt) return { mimeType: txt, isImage: false, isKnownBinary: false };
  const bin = BINARY_EXT_TO_MIME[ext];
  if (bin) return { mimeType: bin, isImage: false, isKnownBinary: true };
  return { mimeType: "application/octet-stream", isImage: false, isKnownBinary: false };
}

function isLikelyBinaryBuffer(buf: Buffer): boolean {
  const probeLen = Math.min(buf.length, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function extractXmlOrHtmlTitle(raw: string): string | undefined {
  // 限制扫描前缀与属性长度，避免畸形未闭合 `<title ` 引发二次方正则回溯阻塞事件循环
  const head = raw.slice(0, 65_536);
  const match = head.match(/<title\b[^>]{0,256}>([\s\S]{1,320}?)<\/title>/i);
  if (!match) return undefined;
  const cleaned = match[1]!
    .replace(/<[^>]{0,256}>/g, "")
    // 单遍解码数字与命名 HTML 实体，避免二次解码与代理项码点注入
    .replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos|nbsp));/gi, (full, hex?: string, dec?: string, named?: string) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
          return "";
        }
        return String.fromCodePoint(code);
      }
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
          return "";
        }
        return String.fromCodePoint(code);
      }
      switch ((named ?? "").toLowerCase()) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        case "nbsp":
          return " ";
        default:
          return full;
      }
    })
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || undefined;
}

function buildDelimitedTableExcerpt(raw: string, delimiter: string): string | undefined {
  let text = raw;
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!text.trim()) return undefined;

  const sep = delimiter[0] ?? ",";
  let maxCols = 0;
  let nonEmptyRows = 0;
  let rowCols = 0;
  let rowHasContent = false;
  let cell = "";
  let inQuotes = false;

  const commitRow = () => {
    rowCols += 1;
    if (cell.trim().length > 0) rowHasContent = true;
    cell = "";
    if (rowHasContent) {
      nonEmptyRows += 1;
      if (rowCols > maxCols) maxCols = rowCols;
    }
    rowCols = 0;
    rowHasContent = false;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < text.length && text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === sep) {
      rowCols += 1;
      if (cell.trim().length > 0) rowHasContent = true;
      cell = "";
    } else if (ch === "\n") {
      commitRow();
    } else {
      cell += ch;
    }
  }
  commitRow();

  if (nonEmptyRows === 0) return undefined;
  const dataRows = Math.max(0, nonEmptyRows - 1);
  return `表格 · ${dataRows > 0 ? `${dataRows} 行数据` : "1 行"} × ${maxCols} 列`;
}

function normalizeRelPosix(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/[^\p{Script=Han}a-zA-Z0-9_-]/gu, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
  return cleaned || "note";
}

function formatDatePrefix(ms: number): string {
  const d = new Date(ms);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function isHiddenSegment(seg: string): boolean {
  return seg.startsWith(".") || seg === ".psyber-tmp";
}

function isHiddenPrivatePath(relPath: string): boolean {
  const norm = normalizeRelPosix(relPath);
  const segs = norm.split("/");
  return segs.some(
    (s) => isHiddenSegment(s) || s.toLowerCase() === HIDDEN_PRIVATE_PREFIX,
  );
}

interface CollectionRow {
  id: string;
  kind: string;
  title: string | null;
  excerpt: string;
  note: string;
  media_hash: string | null;
  source_event_id: string | null;
  source_session_id: string | null;
  source_hub_item_id: string | null;
  source_author: string | null;
  source_created_at: number | null;
  tags: string;
  created_at: number;
  updated_at: number;
}

interface RequestRow {
  id: string;
  requester: string;
  target_owner: string;
  target_id: string;
  target_title: string;
  reason: string;
  status: string;
  share_event_id: string | null;
  desk_path: string | null;
  reply_note: string;
  created_at: number;
  decided_at: number | null;
}

function mapCollectionRow(row: CollectionRow): UserCollectionItem {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(row.tags);
    if (Array.isArray(parsed)) {
      tags = parsed.filter((t): t is string => typeof t === "string");
    }
  } catch {
    tags = [];
  }
  return {
    id: row.id,
    kind: (VALID_COLLECTION_KINDS.has(row.kind as CollectionKind)
      ? row.kind
      : "quote") as CollectionKind,
    title: row.title,
    excerpt: row.excerpt,
    note: row.note,
    mediaHash: row.media_hash,
    mediaUrl: row.media_hash ? `/api/v1/media/${row.media_hash}` : null,
    sourceEventId: row.source_event_id,
    sourceSessionId: row.source_session_id,
    sourceHubItemId: row.source_hub_item_id,
    sourceAuthor:
      row.source_author === "user" || row.source_author === "resident"
        ? row.source_author
        : null,
    sourceCreatedAt: row.source_created_at,
    tags,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRequestRow(row: RequestRow): DrawerAccessRequestRecord {
  return {
    id: row.id,
    requester: row.requester === "resident" ? "resident" : "user",
    targetOwner: row.target_owner === "user" ? "user" : "resident",
    targetId: row.target_id,
    targetTitle: row.target_title,
    reason: row.reason,
    status: row.status as DrawerAccessRequestStatus,
    shareEventId: row.share_event_id,
    deskPath: row.desk_path,
    replyNote: row.reply_note,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

export class DeskOwnershipError extends Error {
  readonly code = "DESK_OWNERSHIP_FORBIDDEN";
  constructor(message: string) {
    super(message);
    this.name = "DeskOwnershipError";
  }
}

export class CapsuleSealedError extends Error {
  readonly code = "CAPSULE_SEALED";
  constructor(message = "这封时间胶囊尚未拆封，请先拆开火漆后再分享") {
    super(message);
    this.name = "CapsuleSealedError";
  }
}

export class FileTooLargeError extends Error {
  readonly code = "FILE_TOO_LARGE";
  constructor(message = "文件过大（超过 20 MB 限制）") {
    super(message);
    this.name = "FileTooLargeError";
  }
}

export interface SpaceServiceDeps {
  dataDir: string;
  db: Database;
  events: EventStore;
  clock: Clock;
  getInstanceId: () => string;
  /** 当用户在共享书桌新建/粘便利贴/编辑文件时触发（供可选「同屋在场感」记录极轻屋内动态） */
  onUserDeskActivity?: (info: { pinned?: boolean; title?: string }) => void;
}

/**
 * Spec 09 共享书桌（desk/）与双向对称抽屉（private/ & user_drawer/ + user_collections）核心服务。
 * 严格单向依赖：仅依赖 core/ 与 store/，绝不侵入 memory/ 内圈。
 */
export class SpaceService {
  readonly deskDir: string;
  readonly privateDir: string;
  readonly userDrawerDir: string;
  readonly userNotesDir: string;
  private readonly tmpDir: string;
  private readonly trashDeskDir: string;
  private readonly legacyBackupDir: string;

  constructor(private readonly deps: SpaceServiceDeps) {
    this.deskDir = path.join(deps.dataDir, "desk");
    this.privateDir = path.join(deps.dataDir, "private");
    this.userDrawerDir = path.join(deps.dataDir, "user_drawer");
    this.userNotesDir = path.join(this.userDrawerDir, "notes");
    this.tmpDir = path.join(deps.dataDir, ".tmp");
    this.trashDeskDir = path.join(deps.dataDir, ".trash", "desk");
    this.legacyBackupDir = path.join(deps.dataDir, "backups", "legacy-sealed");
  }

  async ensureDirs(): Promise<void> {
    await Promise.all([
      fs.mkdir(this.deskDir, { recursive: true }),
      fs.mkdir(this.privateDir, { recursive: true }),
      fs.mkdir(this.userNotesDir, { recursive: true }),
      fs.mkdir(this.tmpDir, { recursive: true }),
    ]);
  }

  /**
   * 一次性平滑迁移历史 private/*.sealed 为明文 Markdown，原文件移入 backups/legacy-sealed/ 留底。
   */
  async migrateLegacySealedDrawer(): Promise<{ migrated: number; skipped: number; failed: number }> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.privateDir);
    } catch {
      return { migrated: 0, skipped: 0, failed: 0 };
    }
    const sealedFiles = entries.filter((f) => f.endsWith(".sealed"));
    if (sealedFiles.length === 0) {
      return { migrated: 0, skipped: 0, failed: 0 };
    }
    const instanceId = this.deps.getInstanceId();
    await fs.mkdir(this.legacyBackupDir, { recursive: true });
    let migrated = 0;
    let skipped = 0;
    let failed = 0;
    for (const file of sealedFiles) {
      const id = file.slice(0, -".sealed".length);
      const srcPath = path.join(this.privateDir, file);
      const targetMd = path.join(this.privateDir, `${id}.md`);
      try {
        let alreadyExists = false;
        try {
          await fs.access(targetMd);
          alreadyExists = true;
        } catch {
          alreadyExists = false;
        }
        if (alreadyExists) {
          await fs.rename(srcPath, path.join(this.legacyBackupDir, file));
          skipped += 1;
          continue;
        }
        const entry = await readLegacySealedDrawerEntry(this.privateDir, id, instanceId);
        if (!entry) {
          failed += 1;
          continue;
        }
        const md = serializeSpaceMarkdown(
          {
            title: entry.title,
            kind: "note",
            author: "resident",
            created: new Date(entry.createdAt).toISOString(),
            updated: new Date(entry.updatedAt).toISOString(),
          },
          entry.content,
        );
        await this.atomicWriteFile(targetMd, md);
        await fs.rename(srcPath, path.join(this.legacyBackupDir, file));
        migrated += 1;
      } catch (err) {
        console.warn(`[space] 迁移历史封蜡文件失败 (${file}):`, err);
        failed += 1;
      }
    }
    return { migrated, skipped, failed };
  }

  private async atomicWriteFile(absTarget: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(absTarget), { recursive: true });
    await fs.mkdir(this.tmpDir, { recursive: true });
    const tmpPath = path.join(this.tmpDir, `space-${crypto.randomUUID()}.tmp`);
    try {
      const fh = await fs.open(tmpPath, "w");
      try {
        await fh.writeFile(content, "utf8");
        await fh.sync();
      } finally {
        await fh.close();
      }
      await fs.rename(tmpPath, absTarget);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  private async resolveSafePath(
    rootDir: string,
    rawRelPath: string,
  ): Promise<{ relPath: string; absPath: string }> {
    const norm = normalizeRelPosix(rawRelPath);
    if (!norm) {
      throw new Error("文件路径不能为空");
    }
    if (norm.includes("\0") || norm.startsWith("/") || norm.startsWith("~") || /^[a-zA-Z]:/.test(norm)) {
      throw new Error("仅允许空间内相对路径");
    }
    const segs = norm.split("/");
    for (const seg of segs) {
      if (!seg || seg === "." || seg === ".." || isHiddenSegment(seg)) {
        throw new Error(`非法路径段：${seg}`);
      }
    }
    await fs.mkdir(rootDir, { recursive: true });
    const realRoot = await resolveRealPathSafe(rootDir);
    const absPath = path.resolve(realRoot, norm);
    const realTarget = await resolveRealPathSafe(absPath);
    const relFromRoot = path.relative(realRoot, realTarget);
    if (!relFromRoot || relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
      throw new Error("目标路径越出允许空间目录");
    }
    const relSegs = relFromRoot.split(path.sep);
    for (const seg of relSegs) {
      if (!seg || seg === "." || seg === ".." || isHiddenSegment(seg)) {
        throw new Error(`非法路径段：${seg}`);
      }
    }
    // 返回解析符号链接后的规范相对路径，防止 `preview.txt -> secret-capsule.md` 绕过扩展名或隐藏段守卫
    return { relPath: relSegs.join("/"), absPath: realTarget };
  }

  private async scanDirRecursive(
    rootDir: string,
    opts: { skipPrivateHidden?: boolean } = {},
  ): Promise<Array<{ relPath: string; absPath: string; size: number; mtimeMs: number; birthtimeMs: number }>> {
    const out: Array<{ relPath: string; absPath: string; size: number; mtimeMs: number; birthtimeMs: number }> = [];
    const walk = async (curAbs: string, curRel: string, depth: number): Promise<void> => {
      if (depth > MAX_SCAN_DEPTH || out.length >= MAX_SCAN_ENTRIES) return;
      let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean; isSymbolicLink: () => boolean }>;
      try {
        entries = await fs.readdir(curAbs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (out.length >= MAX_SCAN_ENTRIES) break;
        if (isHiddenSegment(entry.name)) continue;
        if (opts.skipPrivateHidden && entry.name.toLowerCase() === HIDDEN_PRIVATE_PREFIX) continue;
        if (entry.isSymbolicLink()) continue;
        const childRel = curRel ? `${curRel}/${entry.name}` : entry.name;
        const childAbs = path.join(curAbs, entry.name);
        if (entry.isDirectory()) {
          await walk(childAbs, childRel, depth + 1);
        } else if (entry.isFile()) {
          try {
            const st = await fs.stat(childAbs);
            out.push({
              relPath: childRel,
              absPath: childAbs,
              size: st.size,
              mtimeMs: Math.floor(st.mtimeMs),
              birthtimeMs: Math.floor(st.birthtimeMs || st.mtimeMs),
            });
          } catch {
            // 忽略并发移除文件
          }
        }
      }
    };
    await walk(rootDir, "", 0);
    return out;
  }

  private async pickUniqueFilename(dir: string, baseSlug: string, ext = ".md"): Promise<string> {
    const clean = sanitizeSlug(baseSlug);
    let candidate = `${clean}${ext}`;
    for (let i = 2; i < 100; i += 1) {
      try {
        await fs.access(path.join(dir, candidate));
        candidate = `${clean}-${i}${ext}`;
      } catch {
        return candidate;
      }
    }
    return `${clean}-${ulid(this.deps.clock.now()).slice(-6).toLowerCase()}${ext}`;
  }

  // ==================== 1. 共享书桌（<dataDir>/desk/） ====================

  private static readonly DESK_UNSEEN_CURSOR = "desk:user_unseen";
  private static readonly DESK_USER_TOUCHED_CURSOR = "desk:user_touched";
  private static readonly DESK_RESIDENT_TOUCHED_CURSOR = "desk:resident_touched";

  private readDeskUserTouchedMap(): Record<string, { updatedAt: number; action: string }> {
    const raw = this.deps.events.getCursor(SpaceService.DESK_USER_TOUCHED_CURSOR);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: Record<string, { updatedAt: number; action: string }> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        const norm = normalizeRelPosix(k);
        if (!norm || !v || typeof v !== "object" || Array.isArray(v)) continue;
        const rec = v as Record<string, unknown>;
        const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
        const action = typeof rec.action === "string" && rec.action.trim() ? rec.action.trim() : "updated";
        out[norm] = { updatedAt, action };
      }
      return out;
    } catch {
      return {};
    }
  }

  private writeDeskUserTouchedMap(map: Record<string, { updatedAt: number; action: string }>): void {
    const entries = Object.entries(map)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, 200);
    this.deps.events.setCursor(
      SpaceService.DESK_USER_TOUCHED_CURSOR,
      JSON.stringify(Object.fromEntries(entries)),
    );
  }

  private readDeskResidentTouchedMap(): Record<string, number> {
    const raw = this.deps.events.getCursor(SpaceService.DESK_RESIDENT_TOUCHED_CURSOR);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        const norm = normalizeRelPosix(k);
        if (!norm || typeof v !== "number" || !Number.isFinite(v)) continue;
        out[norm] = v;
      }
      return out;
    } catch {
      return {};
    }
  }

  private writeDeskResidentTouchedMap(map: Record<string, number>): void {
    const entries = Object.entries(map)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 200);
    this.deps.events.setCursor(
      SpaceService.DESK_RESIDENT_TOUCHED_CURSOR,
      JSON.stringify(Object.fromEntries(entries)),
    );
  }

  /** 记录用户在书桌上的新建/编辑/拆封/搬入操作（含共写 resident 条目与非 .md 文件） */
  markDeskUserActivity(
    relPath: string,
    action: "created" | "updated" | "unsealed" | "moved" = "updated",
  ): void {
    const norm = normalizeRelPosix(relPath);
    if (!norm) return;
    const map = this.readDeskUserTouchedMap();
    map[norm] = { updatedAt: this.deps.clock.now(), action };
    this.writeDeskUserTouchedMap(map);
  }

  /** 当用户删除或移出书桌文件时清理对应触达记录 */
  clearDeskUserActivity(relPath: string): void {
    const norm = normalizeRelPosix(relPath);
    if (!norm) return;
    const map = this.readDeskUserTouchedMap();
    if (norm in map) {
      delete map[norm];
      this.writeDeskUserTouchedMap(map);
    }
    const resMap = this.readDeskResidentTouchedMap();
    if (norm in resMap) {
      delete resMap[norm];
      this.writeDeskResidentTouchedMap(resMap);
    }
  }

  private readDeskUnseenMap(): Record<string, { updatedAt: number; action: string }> {
    const raw = this.deps.events.getCursor(SpaceService.DESK_UNSEEN_CURSOR);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: Record<string, { updatedAt: number; action: string }> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        const norm = normalizeRelPosix(k);
        if (!norm || !v || typeof v !== "object" || Array.isArray(v)) continue;
        const rec = v as Record<string, unknown>;
        const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
        const action = typeof rec.action === "string" && rec.action.trim() ? rec.action.trim() : "updated";
        out[norm] = { updatedAt, action };
      }
      return out;
    } catch {
      return {};
    }
  }

  private writeDeskUnseenMap(map: Record<string, { updatedAt: number; action: string }>): void {
    const entries = Object.entries(map)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, 200);
    this.deps.events.setCursor(
      SpaceService.DESK_UNSEEN_CURSOR,
      JSON.stringify(Object.fromEntries(entries)),
    );
  }

  /** 记录 Psyber 新写入/修改/搬上书桌的文件，供前端亮起轻量未看提醒并避免其自身编辑误触发用户改动 */
  markDeskResidentUpdate(relPath: string, action: "created" | "updated" | "moved" = "updated"): void {
    const norm = normalizeRelPosix(relPath);
    if (!norm) return;
    const nowMs = this.deps.clock.now();
    const map = this.readDeskUnseenMap();
    map[norm] = { updatedAt: nowMs, action };
    this.writeDeskUnseenMap(map);
    const resMap = this.readDeskResidentTouchedMap();
    resMap[norm] = nowMs;
    this.writeDeskResidentTouchedMap(resMap);
  }

  /** 用户打开、编辑、拆封、删除或移出某个书桌文件后清除其未看提醒；返回是否确实清掉了标记 */
  markDeskUserSeen(relPath: string): boolean {
    const norm = normalizeRelPosix(relPath);
    if (!norm) return false;
    const map = this.readDeskUnseenMap();
    if (!(norm in map)) return false;
    delete map[norm];
    this.writeDeskUnseenMap(map);
    return true;
  }

  markAllDeskUserSeen(): boolean {
    const map = this.readDeskUnseenMap();
    if (Object.keys(map).length === 0) return false;
    this.writeDeskUnseenMap({});
    return true;
  }

  /** 返回当前仍存在于磁盘且用户尚未点开查看的书桌更新路径列表（自动清理已删除的残留键） */
  async getDeskUnseenPaths(): Promise<string[]> {
    const map = this.readDeskUnseenMap();
    const keys = Object.keys(map);
    if (keys.length === 0) return [];
    const alive: string[] = [];
    let pruned = false;
    for (const rel of keys) {
      try {
        const resolved = await this.resolveSafePath(this.deskDir, rel);
        await fs.access(resolved.absPath);
        alive.push(rel);
      } catch {
        delete map[rel];
        pruned = true;
      }
    }
    if (pruned) this.writeDeskUnseenMap(map);
    alive.sort((a, b) => (map[b]?.updatedAt ?? 0) - (map[a]?.updatedAt ?? 0));
    return alive;
  }

  async listDesk(opts: { doorLimit?: number } = {}): Promise<DeskOverview> {
    await fs.mkdir(this.deskDir, { recursive: true });
    const scanned = await this.scanDirRecursive(this.deskDir);
    const unseenMap = this.readDeskUnseenMap();
    const existingPaths = new Set<string>();
    const items: DeskNoteSummary[] = [];
    const files: DeskFileSummary[] = [];

    for (const f of scanned) {
      existingPaths.add(f.relPath);
      const hasUnread = f.relPath in unseenMap;
      if (isMarkdownFile(f.relPath)) {
        try {
          const raw = await fs.readFile(f.absPath, "utf8");
          const summary = this.buildDeskNoteSummary(f.relPath, raw, f.birthtimeMs, f.mtimeMs);
          if (hasUnread) summary.hasUnreadUpdate = true;
          items.push(summary);
        } catch {
          // 跳过不可读文件
        }
      } else {
        const { mimeType, isImage } = guessMimeType(f.relPath);
        files.push({
          path: f.relPath,
          name: path.basename(f.relPath),
          mimeType,
          isImage,
          size: f.size,
          updatedAt: f.mtimeMs,
          ...(hasUnread ? { hasUnreadUpdate: true } : {}),
        });
      }
    }

    let pruned = false;
    for (const key of Object.keys(unseenMap)) {
      if (!existingPaths.has(key)) {
        delete unseenMap[key];
        pruned = true;
      }
    }
    if (pruned) this.writeDeskUnseenMap(unseenMap);
    const unseenCount = Object.keys(unseenMap).length;

    items.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
    files.sort((a, b) => b.updatedAt - a.updatedAt);

    const doorLimit = Math.max(1, Math.min(100, opts.doorLimit ?? 30));
    const doorNotes = this.listRecentDoorNotes(doorLimit);
    return { items, files, doorNotes, unseenCount };
  }

  private buildDeskNoteSummary(
    relPath: string,
    raw: string,
    birthtimeMs: number,
    mtimeMs: number,
  ): DeskNoteSummary {
    const { frontmatter, body } = parseSpaceMarkdown(raw);
    const title = deriveMarkdownTitle(frontmatter, body, relPath);
    const checklistSummary = parseChecklistSummary(body);
    const kind = inferNoteKind(frontmatter, checklistSummary);
    const author = inferAuthor(frontmatter, "resident");
    const contributors = inferContributors(frontmatter, author);
    const coauthored = contributors.includes("user") && contributors.includes("resident");
    const canUserMoveToDrawer = canActorMoveToDrawer(author, contributors, "user");
    const capsuleState = computeCapsuleState(
      frontmatter.unlock_at,
      frontmatter.unsealed_at,
      this.deps.clock.now(),
    );
    const concealed = isCapsuleConcealed(capsuleState);
    const createdAt = parseTimestampMs(frontmatter.created, birthtimeMs);
    const updatedAt = Math.max(parseTimestampMs(frontmatter.updated, mtimeMs), mtimeMs);
    return {
      path: relPath,
      title,
      kind,
      author,
      contributors,
      coauthored,
      canUserMoveToDrawer,
      pinned: frontmatter.pinned === true,
      excerpt: concealed ? "" : buildExcerpt(body),
      ...(!concealed && checklistSummary ? { checklistSummary } : {}),
      images: concealed ? [] : (frontmatter.images ?? []),
      ...(frontmatter.unlock_at ? { unlockAt: frontmatter.unlock_at } : {}),
      ...(frontmatter.unsealed_at ? { unsealedAt: frontmatter.unsealed_at } : {}),
      capsuleState,
      createdAt,
      updatedAt,
    };
  }

  private listRecentDoorNotes(limit: number): DeskDoorNoteItem[] {
    const readCursor = this.deps.events.getCursor("door_notes_read") ?? "";
    const rows = this.deps.db
      .query(
        `SELECT id, role, content, metadata, created_at
         FROM events
         WHERE kind = 'door_note' AND status = 'active'
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{
        id: string;
        role: string;
        content: string;
        metadata: string | null;
        created_at: number;
      }>;
    return rows.map((r) => {
      let openedAt: number | undefined;
      if (r.metadata) {
        try {
          const parsed = JSON.parse(r.metadata) as { openedAt?: unknown };
          if (typeof parsed.openedAt === "number") openedAt = parsed.openedAt;
        } catch {
          // ignore
        }
      }
      const role = r.role === "assistant" ? "assistant" : "user";
      return {
        id: r.id,
        role,
        content: r.content,
        createdAt: r.created_at,
        ...(openedAt ? { openedAt } : {}),
        ...(role === "user" ? { readByResident: Boolean(readCursor && r.id <= readCursor) } : {}),
      };
    });
  }

  async readDeskFile(
    rawRelPath: string,
    opts: { maskSealed?: boolean } = {},
  ): Promise<DeskNoteDetail | null> {
    const { relPath, absPath } = await this.resolveSafePath(this.deskDir, rawRelPath);
    let st: Awaited<ReturnType<typeof fs.stat>>;
    try {
      st = await fs.stat(absPath);
    } catch {
      return null;
    }
    if (!st.isFile()) return null;
    const { mimeType, isKnownBinary } = guessMimeType(relPath);
    const createdAt = Math.floor(st.birthtimeMs || st.mtimeMs);
    const updatedAt = Math.floor(st.mtimeMs);
    const tooLargeForPreview = !isKnownBinary && st.size > MAX_TEXT_PREVIEW_BYTES;
    const isMarkdown = isMarkdownFile(relPath);
    const readMarkdownHeaderSummary = async (headerRaw: string): Promise<DeskNoteDetail> => {
      const summary = this.buildDeskNoteSummary(relPath, headerRaw, createdAt, updatedAt);
      return {
        ...summary,
        excerpt: "",
        images: isCapsuleConcealed(summary.capsuleState) ? [] : summary.images,
        content: "",
        raw: "",
        mimeType,
        size: st.size,
        isBinary: true,
        ...(tooLargeForPreview ? { tooLargeForPreview: true } : {}),
      };
    };
    if (isKnownBinary || tooLargeForPreview) {
      if (isMarkdown && tooLargeForPreview) {
        let headerRaw = "";
        let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
        try {
          handle = await fs.open(absPath, "r");
          const sliceBuf = Buffer.alloc(Math.min(st.size, 16 * 1024));
          const { bytesRead } = await handle.read(sliceBuf, 0, sliceBuf.length, 0);
          headerRaw = sliceBuf.subarray(0, bytesRead).toString("utf8");
        } catch {
          headerRaw = "";
        } finally {
          await handle?.close().catch(() => {});
        }
        return readMarkdownHeaderSummary(headerRaw);
      }
      return {
        path: relPath,
        title: path.basename(relPath),
        kind: "note",
        author: "resident",
        contributors: ["resident"],
        coauthored: false,
        canUserMoveToDrawer: false,
        pinned: false,
        excerpt: "",
        images: [],
        capsuleState: "none",
        createdAt,
        updatedAt,
        content: "",
        raw: "",
        mimeType,
        size: st.size,
        isBinary: true,
        ...(tooLargeForPreview ? { tooLargeForPreview: true } : {}),
      };
    }
    const buf = await fs.readFile(absPath);
    if (isLikelyBinaryBuffer(buf)) {
      if (isMarkdown) {
        return readMarkdownHeaderSummary(buf.subarray(0, 16 * 1024).toString("utf8"));
      }
      return {
        path: relPath,
        title: path.basename(relPath),
        kind: "note",
        author: "resident",
        contributors: ["resident"],
        coauthored: false,
        canUserMoveToDrawer: false,
        pinned: false,
        excerpt: "",
        images: [],
        capsuleState: "none",
        createdAt,
        updatedAt,
        content: "",
        raw: "",
        mimeType,
        size: st.size,
        isBinary: true,
      };
    }
    const raw = buf.toString("utf8");
    if (!isMarkdown) {
      return {
        path: relPath,
        title: path.basename(relPath),
        kind: "note",
        author: "resident",
        contributors: ["resident"],
        coauthored: false,
        canUserMoveToDrawer: false,
        pinned: false,
        excerpt: "",
        images: [],
        capsuleState: "none",
        createdAt,
        updatedAt,
        content: raw,
        raw,
        mimeType,
        size: st.size,
        isBinary: false,
      };
    }
    const { body } = parseSpaceMarkdown(raw);
    const summary = this.buildDeskNoteSummary(
      relPath,
      raw,
      createdAt,
      updatedAt,
    );
    if (opts.maskSealed && isCapsuleConcealed(summary.capsuleState)) {
      return { ...summary, content: "", raw: "", mimeType, size: st.size, isBinary: false };
    }
    return { ...summary, content: body, raw, mimeType, size: st.size, isBinary: false };
  }

  async statDeskRawFile(
    rawRelPath: string,
  ): Promise<{ path: string; absPath: string; size: number; mtimeMs: number; mimeType: string; name: string } | null> {
    const { relPath, absPath } = await this.resolveSafePath(this.deskDir, rawRelPath);
    let st: Awaited<ReturnType<typeof fs.stat>>;
    try {
      st = await fs.stat(absPath);
    } catch {
      return null;
    }
    if (!st.isFile()) return null;
    if (st.size > 20 * 1024 * 1024) {
      throw new FileTooLargeError("文件过大（超过 20 MB 限制）");
    }
    if (isMarkdownFile(relPath)) {
      const raw = await fs.readFile(absPath, "utf8");
      const { frontmatter } = parseSpaceMarkdown(raw);
      const capsuleState = computeCapsuleState(
        frontmatter.unlock_at,
        frontmatter.unsealed_at,
        this.deps.clock.now(),
      );
      if (isCapsuleConcealed(capsuleState)) {
        throw new CapsuleSealedError("这封时间胶囊尚未拆封，拆开火漆前暂不支持读取原始文件");
      }
    }
    const { mimeType } = guessMimeType(relPath);
    return {
      path: relPath,
      absPath,
      size: st.size,
      mtimeMs: Math.floor(st.mtimeMs),
      mimeType,
      name: path.basename(relPath),
    };
  }

  async readDeskRawFile(
    rawRelPath: string,
  ): Promise<{ bytes: Uint8Array; mimeType: string; name: string } | null> {
    const meta = await this.statDeskRawFile(rawRelPath);
    if (!meta) return null;
    const buf = await fs.readFile(meta.absPath);
    return {
      bytes: new Uint8Array(buf),
      mimeType: meta.mimeType,
      name: meta.name,
    };
  }

  async inspectDeskCapsule(rawRelPath: string): Promise<{
    concealed: boolean;
    capsuleState: CapsuleState;
    title: string;
    unlockAt?: string;
  } | null> {
    const { relPath, absPath } = await this.resolveSafePath(this.deskDir, rawRelPath);
    if (!isMarkdownFile(relPath)) return null;
    try {
      const st = await fs.stat(absPath);
      if (!st.isFile()) return null;
      const raw = await fs.readFile(absPath, "utf8");
      const { frontmatter, body } = parseSpaceMarkdown(raw);
      const capsuleState = computeCapsuleState(
        frontmatter.unlock_at,
        frontmatter.unsealed_at,
        this.deps.clock.now(),
      );
      return {
        concealed: isCapsuleConcealed(capsuleState),
        capsuleState,
        title: deriveMarkdownTitle(frontmatter, body, relPath),
        ...(frontmatter.unlock_at ? { unlockAt: frontmatter.unlock_at } : {}),
      };
    } catch {
      return null;
    }
  }

  async createDeskNote(input: {
    title?: string;
    kind?: SpaceNoteKind;
    content: string;
    pinned?: boolean;
    images?: string[];
    unlockAt?: string;
    folder?: string;
    author?: SpaceActor;
  }): Promise<DeskNoteDetail> {
    const content = input.content ?? "";
    if (content.length > MAX_NOTE_CONTENT_CHARS) {
      throw new Error("正文过长");
    }
    const normalizedUnlockAt = normalizeUnlockAtInput(input.unlockAt);
    await fs.mkdir(this.deskDir, { recursive: true });
    const rawFolder = input.folder?.trim() ?? "";
    let safeFolder = "";
    let targetDir = this.deskDir;
    if (rawFolder) {
      const resolvedFolder = await this.resolveSafePath(this.deskDir, rawFolder);
      safeFolder = resolvedFolder.relPath;
      targetDir = resolvedFolder.absPath;
      await fs.mkdir(targetDir, { recursive: true });
    }
    const nowMs = this.deps.clock.now();
    const nowIso = new Date(nowMs).toISOString();
    const title = (input.title?.trim() || deriveMarkdownTitle({}, content, "")).slice(0, 100);
    const slug = `${formatDatePrefix(nowMs)}-${sanitizeSlug(title)}`;
    const filename = await this.pickUniqueFilename(targetDir, slug, ".md");
    const relPath = safeFolder ? `${safeFolder}/${filename}` : filename;
    const kind: SpaceNoteKind =
      input.kind === "checklist" || input.kind === "note"
        ? input.kind
        : parseChecklistSummary(content)
          ? "checklist"
          : "note";
    const creator: SpaceActor = input.author ?? "user";
    const fm: SpaceFrontmatter = {
      title,
      kind,
      author: creator,
      contributors: [creator],
      pinned: input.pinned === true,
      ...(input.images && input.images.length > 0 ? { images: input.images } : {}),
      ...(normalizedUnlockAt ? { unlock_at: normalizedUnlockAt } : {}),
      created: nowIso,
      updated: nowIso,
    };
    const raw = serializeSpaceMarkdown(fm, content);
    const absTarget = path.join(targetDir, filename);
    await this.atomicWriteFile(absTarget, raw);
    const detail = await this.readDeskFile(relPath);
    if (!detail) throw new Error("创建书桌笔记后回读失败");
    if (creator === "user") {
      this.deps.onUserDeskActivity?.({ pinned: detail.pinned, title: detail.title });
    }
    return detail;
  }

  async updateDeskFile(input: {
    path: string;
    title?: string;
    content?: string;
    kind?: SpaceNoteKind;
    pinned?: boolean;
    images?: string[];
    unlockAt?: string | null;
  }): Promise<DeskNoteDetail | null> {
    const { relPath, absPath } = await this.resolveSafePath(this.deskDir, input.path);
    if (!isMarkdownFile(relPath)) {
      throw new Error("仅支持编辑 Markdown 笔记");
    }
    let existingRaw: string;
    let st: Awaited<ReturnType<typeof fs.stat>>;
    try {
      st = await fs.stat(absPath);
      if (!st.isFile()) return null;
      existingRaw = await fs.readFile(absPath, "utf8");
    } catch {
      return null;
    }
    const { frontmatter: oldFm, body: oldBody } = parseSpaceMarkdown(existingRaw);
    const nowMs = this.deps.clock.now();
    const oldCapsuleState = computeCapsuleState(oldFm.unlock_at, oldFm.unsealed_at, nowMs);
    if (
      isCapsuleConcealed(oldCapsuleState) &&
      (input.title !== undefined ||
        input.content !== undefined ||
        input.kind !== undefined ||
        input.images !== undefined)
    ) {
      throw new CapsuleSealedError("这封时间胶囊尚未拆封，请先拆开火漆后再编辑正文");
    }
    const nextContent = input.content !== undefined ? input.content : oldBody;
    if (nextContent.length > MAX_NOTE_CONTENT_CHARS) {
      throw new Error("正文过长");
    }
    const oldAuthor = inferAuthor(oldFm, "resident");
    const oldContributors = inferContributors(oldFm, oldAuthor);
    const editedContent =
      input.title !== undefined ||
      input.content !== undefined ||
      input.kind !== undefined ||
      input.images !== undefined ||
      input.unlockAt !== undefined;
    const nextContributors = editedContent
      ? mergeContributor(oldContributors, "user")
      : oldContributors;
    let nextUnlockAt = oldFm.unlock_at;
    let nextUnsealedAt = oldFm.unsealed_at;
    if (input.unlockAt === null) {
      nextUnlockAt = undefined;
      nextUnsealedAt = undefined;
    } else if (input.unlockAt !== undefined) {
      const normalized = normalizeUnlockAtInput(input.unlockAt);
      nextUnlockAt = normalized;
      if (!normalized || normalized !== oldFm.unlock_at) {
        nextUnsealedAt = undefined;
      }
    }
    const nextFm: SpaceFrontmatter = {
      ...oldFm,
      title:
        input.title !== undefined
          ? input.title.trim().slice(0, 100) || deriveMarkdownTitle({}, nextContent, relPath)
          : oldFm.title ?? deriveMarkdownTitle(oldFm, nextContent, relPath),
      kind:
        input.kind === "checklist" || input.kind === "note"
          ? input.kind
          : oldFm.kind ?? (parseChecklistSummary(nextContent) ? "checklist" : "note"),
      author: oldAuthor,
      contributors: nextContributors,
      pinned: input.pinned !== undefined ? input.pinned : oldFm.pinned === true,
      images: input.images !== undefined ? input.images : oldFm.images,
      unlock_at: nextUnlockAt,
      unsealed_at: nextUnsealedAt,
      created: oldFm.created ?? new Date(Math.floor(st.birthtimeMs || st.mtimeMs)).toISOString(),
      updated: new Date(nowMs).toISOString(),
    };
    const raw = serializeSpaceMarkdown(nextFm, nextContent);
    await this.atomicWriteFile(absPath, raw);
    const detail = await this.readDeskFile(relPath);
    if (detail && (editedContent || input.pinned !== undefined)) {
      this.deps.onUserDeskActivity?.({ pinned: detail.pinned, title: detail.title });
    }
    return detail;
  }

  /**
   * 拆封书桌时间胶囊：写入 unsealed_at，绝不修改 author 或 contributors（拆封不等于共创编辑）。
   */
  async unsealDeskNote(rawRelPath: string): Promise<DeskNoteDetail | null> {
    const { relPath, absPath } = await this.resolveSafePath(this.deskDir, rawRelPath);
    if (!isMarkdownFile(relPath)) {
      throw new Error("仅支持拆封 Markdown 时间胶囊笔记");
    }
    let existingRaw: string;
    let st: Awaited<ReturnType<typeof fs.stat>>;
    try {
      st = await fs.stat(absPath);
      if (!st.isFile()) return null;
      existingRaw = await fs.readFile(absPath, "utf8");
    } catch {
      return null;
    }
    const { frontmatter: oldFm, body } = parseSpaceMarkdown(existingRaw);
    if (parseUnlockAtMs(oldFm.unlock_at) === null || oldFm.unsealed_at) {
      return this.readDeskFile(relPath);
    }
    const nowIso = new Date(this.deps.clock.now()).toISOString();
    const oldAuthor = inferAuthor(oldFm, "resident");
    const oldContributors = inferContributors(oldFm, oldAuthor);
    const nextFm: SpaceFrontmatter = {
      ...oldFm,
      author: oldAuthor,
      contributors: oldContributors,
      unsealed_at: nowIso,
      created: oldFm.created ?? new Date(Math.floor(st.birthtimeMs || st.mtimeMs)).toISOString(),
      updated: oldFm.updated ?? nowIso,
    };
    await this.atomicWriteFile(absPath, serializeSpaceMarkdown(nextFm, body));
    return this.readDeskFile(relPath);
  }

  async deleteDeskFile(rawRelPath: string): Promise<boolean> {
    const { relPath, absPath } = await this.resolveSafePath(this.deskDir, rawRelPath);
    try {
      const st = await fs.stat(absPath);
      if (!st.isFile()) return false;
    } catch {
      return false;
    }
    await fs.mkdir(this.trashDeskDir, { recursive: true });
    const trashName = `${this.deps.clock.now()}-${path.basename(relPath)}`;
    await fs.rename(absPath, path.join(this.trashDeskDir, trashName));
    return true;
  }

  async moveDeskToUserDrawer(rawRelPath: string): Promise<UserDrawerNoteDetail | null> {
    const { relPath, absPath } = await this.resolveSafePath(this.deskDir, rawRelPath);
    if (!isMarkdownFile(relPath)) {
      throw new DeskOwnershipError("目前仅支持将自己放上书桌的 Markdown 笔记收回抽屉");
    }
    const existing = await this.readDeskFile(relPath);
    if (!existing) return null;
    if (existing.coauthored) {
      throw new DeskOwnershipError("这是你们共同编辑过的共创笔记，不能单方面收回私密抽屉（可复制到私藏匣留底）");
    }
    if (!existing.canUserMoveToDrawer) {
      throw new DeskOwnershipError("这是对方放上书桌的笔记，不能收进你的私密抽屉（可复制到私藏匣留底）");
    }
    const { frontmatter: oldFm, body } = parseSpaceMarkdown(existing.raw);
    const nowMs = this.deps.clock.now();
    const noteId = ulid(nowMs);
    const nextFm: SpaceFrontmatter = {
      title: existing.title,
      kind: existing.kind,
      author: "user",
      visible_title: false,
      ...(oldFm.images && oldFm.images.length > 0 ? { images: oldFm.images } : {}),
      ...(oldFm.unlock_at ? { unlock_at: oldFm.unlock_at } : {}),
      ...(oldFm.unsealed_at ? { unsealed_at: oldFm.unsealed_at } : {}),
      created: oldFm.created ?? new Date(existing.createdAt).toISOString(),
      updated: new Date(nowMs).toISOString(),
    };
    const destAbs = path.join(this.userNotesDir, `${noteId}.md`);
    await this.atomicWriteFile(destAbs, serializeSpaceMarkdown(nextFm, body));
    await fs.unlink(absPath);
    return this.readUserNote(noteId);
  }

  /**
   * 为 DirectEngine 构建书桌卡元数据（供 Psyber 写/改/搬上书桌后直出 DeskCard）。
   */
  async buildDeskCardFromPath(
    rawRelPath: string,
    action: "created" | "updated" | "moved",
  ): Promise<DeskCardRecord | null> {
    const { relPath, absPath } = await this.resolveSafePath(this.deskDir, rawRelPath);
    try {
      const st = await fs.stat(absPath);
      if (!st.isFile()) return null;
      const ext = path.extname(relPath).toLowerCase();
      const isMarkdown = isMarkdownFile(relPath);
      if (!isMarkdown) {
        const { mimeType } = guessMimeType(relPath);
        let title = path.basename(relPath);
        let excerpt: string | undefined;
        if (st.size <= 512 * 1024) {
          if (ext === ".html" || ext === ".htm" || ext === ".svg") {
            const buf = await fs.readFile(absPath);
            if (!isLikelyBinaryBuffer(buf)) {
              const extracted = extractXmlOrHtmlTitle(buf.toString("utf8"));
              if (extracted) title = extracted;
            }
          } else if (ext === ".csv" || ext === ".tsv") {
            const buf = await fs.readFile(absPath);
            if (!isLikelyBinaryBuffer(buf)) {
              excerpt = buildDelimitedTableExcerpt(buf.toString("utf8"), ext === ".tsv" ? "\t" : ",");
            }
          }
        }
        return {
          path: relPath,
          title,
          action,
          ...(excerpt ? { excerpt } : {}),
          isMarkdown: false,
          mimeType,
          size: st.size,
        };
      }
      const raw = await fs.readFile(absPath, "utf8");
      const { frontmatter, body } = parseSpaceMarkdown(raw);
      const title = deriveMarkdownTitle(frontmatter, body, relPath);
      const checklistSummary = parseChecklistSummary(body);
      const kind = inferNoteKind(frontmatter, checklistSummary);
      const capsuleState = computeCapsuleState(
        frontmatter.unlock_at,
        frontmatter.unsealed_at,
        this.deps.clock.now(),
      );
      const concealed = isCapsuleConcealed(capsuleState);
      return {
        path: relPath,
        title,
        action,
        ...(concealed ? {} : { excerpt: buildExcerpt(body, 120) }),
        kind,
        ...(frontmatter.pinned === true ? { pinned: true } : {}),
        isMarkdown: true,
        ...(frontmatter.unlock_at ? { unlockAt: frontmatter.unlock_at } : {}),
        ...(capsuleState !== "none" ? { capsuleState } : {}),
      };
    } catch {
      return null;
    }
  }

  /**
   * 构建注入 Dynamic Tail `<desk>` 的极简客观书桌线索：
   * - 置顶便利贴/清单（最多 3 张，总预算 ≤ 600 字）
   * - 用户近期新放上/修改的书桌条目（updatedAt > seenAtMs，最多 5 条）
   */
  async buildDeskRuntimeContext(seenAtMs: number): Promise<DeskRuntimeSnippet> {
    const overview = await this.listDesk({ doorLimit: 1 });
    const pinnedItems = overview.items.filter((i) => i.pinned).slice(0, 5);
    const touched = this.readDeskUserTouchedMap();
    const residentTouched = this.readDeskResidentTouchedMap();
    const existingPaths = new Set<string>([
      ...overview.items.map((i) => i.path),
      ...overview.files.map((f) => f.path),
    ]);
    let pruned = false;
    for (const k of Object.keys(touched)) {
      if (!existingPaths.has(k)) {
        delete touched[k];
        pruned = true;
      }
    }
    if (pruned) this.writeDeskUserTouchedMap(touched);
    let resPruned = false;
    for (const k of Object.keys(residentTouched)) {
      if (!existingPaths.has(k)) {
        delete residentTouched[k];
        resPruned = true;
      }
    }
    if (resPruned) this.writeDeskResidentTouchedMap(residentTouched);

    const freshUserItems = overview.items
      .map((item) => {
        const hasTouched = item.path in touched;
        const touchedAt = touched[item.path]?.updatedAt ?? 0;
        const fallbackAt =
          !hasTouched && !(item.path in residentTouched) && item.author === "user"
            ? item.updatedAt
            : 0;
        const effectiveAt = Math.max(touchedAt, fallbackAt);
        return { item, effectiveAt };
      })
      .filter((entry) => entry.effectiveAt > seenAtMs)
      .sort((a, b) => b.effectiveAt - a.effectiveAt)
      .slice(0, 5);

    const freshUserFiles = overview.files
      .map((file) => ({
        file,
        effectiveAt: touched[file.path]?.updatedAt ?? 0,
      }))
      .filter((entry) => entry.effectiveAt > seenAtMs)
      .sort((a, b) => b.effectiveAt - a.effectiveAt)
      .slice(0, 3);

    if (pinnedItems.length === 0 && freshUserItems.length === 0 && freshUserFiles.length === 0) {
      return { block: "", maxUserUpdatedAt: null };
    }

    const lines: string[] = [];
    let maxUserUpdatedAt: number | null = null;
    for (const entry of freshUserItems) {
      if (maxUserUpdatedAt === null || entry.effectiveAt > maxUserUpdatedAt) {
        maxUserUpdatedAt = entry.effectiveAt;
      }
    }
    for (const entry of freshUserFiles) {
      if (maxUserUpdatedAt === null || entry.effectiveAt > maxUserUpdatedAt) {
        maxUserUpdatedAt = entry.effectiveAt;
      }
    }

    if (pinnedItems.length > 0) {
      lines.push("桌边置顶便利贴：");
      let pinnedChars = 0;
      for (const item of pinnedItems) {
        let snippet: string;
        if (item.capsuleState === "sealed") {
          snippet = `时间胶囊 · 封存至 ${item.unlockAt ?? "未来"}（到期前暂不展开正文）`;
        } else if (item.capsuleState === "ready") {
          snippet = `时间胶囊 · 已到 ${item.unlockAt ?? "拆封日"}，等待拆封火漆`;
        } else {
          const detail = await this.readDeskFile(item.path);
          const unchecked: string[] = [];
          if (detail && item.kind === "checklist") {
            for (const ln of detail.content.split(/\r?\n/)) {
              const m = /^\s*[-*]\s+\[\s\]\s+(.+)$/.exec(ln);
              if (m && m[1]?.trim()) unchecked.push(m[1].trim());
            }
          }
          snippet =
            item.kind === "checklist"
              ? unchecked.length > 0
                ? `未勾 ${unchecked.length} 项：${unchecked.slice(0, 4).join(" / ")}`
                : "已全部勾选"
              : item.excerpt;
        }
        const whoTag = item.coauthored
          ? "共创"
          : item.author === "user"
            ? "对方粘的"
            : "我粘的";
        const clippedSnippet = Array.from(snippet).slice(0, 160).join("");
        const row = `- [${item.path} · ${whoTag}] 《${item.title}》：${clippedSnippet}`;
        if (pinnedChars + row.length > 700 && pinnedChars > 0) break;
        lines.push(row);
        pinnedChars += row.length;
      }
    }

    if (freshUserItems.length > 0 || freshUserFiles.length > 0) {
      lines.push("对方最近在书桌上放了或改动了以下内容：");
      for (const { item } of freshUserItems) {
        const preview =
          item.capsuleState === "sealed"
            ? `—— 时间胶囊 · 封存至 ${item.unlockAt ?? "未来"}（到期前暂不展开正文）`
            : item.capsuleState === "ready"
              ? `—— 时间胶囊 · 已到 ${item.unlockAt ?? "拆封日"}，等待拆封火漆`
              : item.excerpt
                ? `—— ${item.excerpt.slice(0, 120)}`
                : "";
        lines.push(`- [${item.path}] 《${item.title}》${preview}`);
      }
      for (const { file } of freshUserFiles) {
        lines.push(`- [${file.path}] ${file.name}（新文件）`);
      }
    }

    lines.push(
      '书桌全文可用 fs_read(space="desk", path=...) 查看，写随笔或粘置顶便利贴用 fs_write/fs_edit(space="desk", pinned=true, ...)。',
    );
    return {
      block: lines.join("\n"),
      maxUserUpdatedAt,
    };
  }

  /**
   * Layer 1（会话开头 `<session_baseline>`）：仅输出桌边置顶便利贴基线，整个会话冻结一次。
   */
  async buildDeskBaseline(): Promise<string> {
    const overview = await this.listDesk({ doorLimit: 1 });
    const pinnedItems = overview.items.filter((i) => i.pinned).slice(0, 5);
    if (pinnedItems.length === 0) return "";

    const lines: string[] = ["桌边置顶便利贴："];
    let pinnedChars = 0;
    for (const item of pinnedItems) {
      let snippet: string;
      if (item.capsuleState === "sealed") {
        snippet = `时间胶囊 · 封存至 ${item.unlockAt ?? "未来"}（到期前暂不展开正文）`;
      } else if (item.capsuleState === "ready") {
        snippet = `时间胶囊 · 已到 ${item.unlockAt ?? "拆封日"}，等待拆封火漆`;
      } else {
        const detail = await this.readDeskFile(item.path);
        const unchecked: string[] = [];
        if (detail && item.kind === "checklist") {
          for (const ln of detail.content.split(/\r?\n/)) {
            const m = /^\s*[-*]\s+\[\s\]\s+(.+)$/.exec(ln);
            if (m && m[1]?.trim()) unchecked.push(m[1].trim());
          }
        }
        snippet =
          item.kind === "checklist"
            ? unchecked.length > 0
              ? `未勾 ${unchecked.length} 项：${unchecked.slice(0, 4).join(" / ")}`
              : "已全部勾选"
            : item.excerpt;
      }
      const whoTag = item.coauthored
        ? "共创"
        : item.author === "user"
          ? "对方粘的"
          : "我粘的";
      const clippedSnippet = Array.from(snippet).slice(0, 160).join("");
      const row = `- [${item.path} · ${whoTag}] 《${item.title}》：${clippedSnippet}`;
      if (pinnedChars + row.length > 700 && pinnedChars > 0) break;
      lines.push(row);
      pinnedChars += row.length;
    }
    lines.push(
      '书桌全文可用 fs_read(space="desk", path=...) 查看，写随笔或粘置顶便利贴用 fs_write/fs_edit(space="desk", pinned=true, ...)。',
    );
    return lines.join("\n");
  }

  /**
   * Layer 2（一次性固化进 `<turn_event>`）：仅返回 `effectiveAt > seenAtMs` 的用户书桌变动单行摘要。
   */
  async buildDeskDelta(
    seenAtMs: number,
  ): Promise<{ lines: string[]; maxUserUpdatedAt: number | null }> {
    const overview = await this.listDesk({ doorLimit: 1 });
    const touched = this.readDeskUserTouchedMap();
    const residentTouched = this.readDeskResidentTouchedMap();
    const existingPaths = new Set<string>([
      ...overview.items.map((i) => i.path),
      ...overview.files.map((f) => f.path),
    ]);
    let pruned = false;
    for (const k of Object.keys(touched)) {
      if (!existingPaths.has(k)) {
        delete touched[k];
        pruned = true;
      }
    }
    if (pruned) this.writeDeskUserTouchedMap(touched);
    let resPruned = false;
    for (const k of Object.keys(residentTouched)) {
      if (!existingPaths.has(k)) {
        delete residentTouched[k];
        resPruned = true;
      }
    }
    if (resPruned) this.writeDeskResidentTouchedMap(residentTouched);

    const freshUserItems = overview.items
      .map((item) => {
        const hasTouched = item.path in touched;
        const touchedAt = touched[item.path]?.updatedAt ?? 0;
        const fallbackAt =
          !hasTouched && !(item.path in residentTouched) && item.author === "user"
            ? item.updatedAt
            : 0;
        const effectiveAt = Math.max(touchedAt, fallbackAt);
        return { item, effectiveAt };
      })
      .filter((entry) => entry.effectiveAt > seenAtMs)
      .sort((a, b) => b.effectiveAt - a.effectiveAt)
      .slice(0, 5);

    const freshUserFiles = overview.files
      .map((file) => ({
        file,
        effectiveAt: touched[file.path]?.updatedAt ?? 0,
      }))
      .filter((entry) => entry.effectiveAt > seenAtMs)
      .sort((a, b) => b.effectiveAt - a.effectiveAt)
      .slice(0, 3);

    if (freshUserItems.length === 0 && freshUserFiles.length === 0) {
      return { lines: [], maxUserUpdatedAt: null };
    }

    let maxUserUpdatedAt: number | null = null;
    for (const entry of freshUserItems) {
      if (maxUserUpdatedAt === null || entry.effectiveAt > maxUserUpdatedAt) {
        maxUserUpdatedAt = entry.effectiveAt;
      }
    }
    for (const entry of freshUserFiles) {
      if (maxUserUpdatedAt === null || entry.effectiveAt > maxUserUpdatedAt) {
        maxUserUpdatedAt = entry.effectiveAt;
      }
    }

    const lines: string[] = [];
    for (const { item } of freshUserItems) {
      const pinTag = item.pinned ? " · 置顶" : "";
      const preview =
        item.capsuleState === "sealed"
          ? `（时间胶囊 · 封存至 ${item.unlockAt ?? "未来"}）`
          : item.capsuleState === "ready"
            ? `（时间胶囊 · 已到 ${item.unlockAt ?? "拆封日"}，待拆封）`
            : item.excerpt
              ? `：${Array.from(item.excerpt).slice(0, 100).join("")}`
              : "";
      lines.push(`书桌变动：[${item.path}${pinTag}] 《${item.title}》${preview}`);
    }
    for (const { file } of freshUserFiles) {
      lines.push(`书桌新文件：[${file.path}] ${file.name}`);
    }
    return { lines, maxUserUpdatedAt };
  }

  /** 供 Pulse 态势板读取的书桌未读用户变动信号（纯客观单行） */
  async getDeskPulseSignals(seenAtMs: number): Promise<string[]> {
    const overview = await this.listDesk({ doorLimit: 1 });
    const touched = this.readDeskUserTouchedMap();
    const residentTouched = this.readDeskResidentTouchedMap();
    const freshTitles: string[] = [];
    const freshItems = overview.items
      .map((item) => {
        const hasTouched = item.path in touched;
        const touchedAt = touched[item.path]?.updatedAt ?? 0;
        const fallbackAt =
          !hasTouched && !(item.path in residentTouched) && item.author === "user"
            ? item.updatedAt
            : 0;
        return {
          item,
          effectiveAt: Math.max(touchedAt, fallbackAt),
        };
      })
      .filter((entry) => entry.effectiveAt > seenAtMs)
      .sort((a, b) => b.effectiveAt - a.effectiveAt)
      .slice(0, 3);
    for (const { item } of freshItems) {
      freshTitles.push(`《${item.title}》`);
    }
    const freshFiles = overview.files
      .map((file) => ({ file, effectiveAt: touched[file.path]?.updatedAt ?? 0 }))
      .filter((entry) => entry.effectiveAt > seenAtMs)
      .sort((a, b) => b.effectiveAt - a.effectiveAt)
      .slice(0, 2);
    for (const { file } of freshFiles) {
      freshTitles.push(file.name);
    }
    if (freshTitles.length === 0) return [];
    return [`对方在书桌上放了或改动了 ${freshTitles.join("、")}`];
  }

  // ==================== 2. 我的抽屉 · 随手记/日记/私人清单 ====================

  private noteAbsPath(id: string): string {
    if (!NOTE_ID_RE.test(id)) {
      throw new Error("非法笔记 ID");
    }
    return path.join(this.userNotesDir, `${id}.md`);
  }

  private buildUserNoteSummary(
    id: string,
    raw: string,
    birthtimeMs: number,
    mtimeMs: number,
  ): UserDrawerNoteSummary {
    const { frontmatter, body } = parseSpaceMarkdown(raw);
    const title = deriveMarkdownTitle(frontmatter, body, `${id}.md`);
    const checklistSummary = parseChecklistSummary(body);
    const kind = inferNoteKind(frontmatter, checklistSummary);
    const capsuleState = computeCapsuleState(
      frontmatter.unlock_at,
      frontmatter.unsealed_at,
      this.deps.clock.now(),
    );
    const concealed = isCapsuleConcealed(capsuleState);
    const createdAt = parseTimestampMs(frontmatter.created, birthtimeMs);
    const updatedAt = Math.max(parseTimestampMs(frontmatter.updated, mtimeMs), mtimeMs);
    return {
      id,
      title,
      kind,
      visibleTitle: frontmatter.visible_title === true,
      excerpt: concealed ? "" : buildExcerpt(body),
      ...(!concealed && checklistSummary ? { checklistSummary } : {}),
      images: concealed ? [] : (frontmatter.images ?? []),
      ...(frontmatter.unlock_at ? { unlockAt: frontmatter.unlock_at } : {}),
      ...(frontmatter.unsealed_at ? { unsealedAt: frontmatter.unsealed_at } : {}),
      capsuleState,
      createdAt,
      updatedAt,
    };
  }

  async listUserNotes(opts: { kind?: SpaceNoteKind; q?: string } = {}): Promise<UserDrawerNoteSummary[]> {
    await fs.mkdir(this.userNotesDir, { recursive: true });
    let entries: string[];
    try {
      entries = await fs.readdir(this.userNotesDir);
    } catch {
      return [];
    }
    const out: UserDrawerNoteSummary[] = [];
    const qLower = opts.q?.trim().toLowerCase() ?? "";
    for (const file of entries) {
      // `user_drawer/notes/` 统一由服务端托管为 `<ulid>.md`，与 `noteAbsPath` 保持一致防 404 和重 ID
      if (!file.toLowerCase().endsWith(".md") || isHiddenSegment(file)) continue;
      const id = file.slice(0, -3);
      if (!NOTE_ID_RE.test(id)) continue;
      const abs = path.join(this.userNotesDir, file);
      try {
        const st = await fs.stat(abs);
        if (!st.isFile()) continue;
        const raw = await fs.readFile(abs, "utf8");
        const summary = this.buildUserNoteSummary(
          id,
          raw,
          Math.floor(st.birthtimeMs || st.mtimeMs),
          Math.floor(st.mtimeMs),
        );
        if (opts.kind && summary.kind !== opts.kind) continue;
        if (qLower) {
          const hay = `${summary.title}\n${summary.excerpt}`.toLowerCase();
          if (!hay.includes(qLower)) continue;
        }
        out.push(summary);
      } catch {
        // skip
      }
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out;
  }

  /**
   * 仅供 Psyber drawer_list_user 调用：严格仅返回显式勾选 visible_title=true 的标题清单，绝不返回正文！
   */
  async listVisibleUserNotesForResident(): Promise<VisibleUserNoteForResident[]> {
    const notes = await this.listUserNotes();
    const pendingRows = this.deps.db
      .query(
        `SELECT id, target_id FROM drawer_access_requests
         WHERE requester = 'resident' AND target_owner = 'user' AND status = 'pending'`,
      )
      .all() as Array<{ id: string; target_id: string }>;
    const pendingByTarget = new Map<string, string>();
    for (const r of pendingRows) pendingByTarget.set(r.target_id, r.id);

    return notes
      .filter((n) => n.visibleTitle)
      .map((n) => ({
        id: n.id,
        title: n.title,
        kind: n.kind,
        updatedAt: n.updatedAt,
        ...(pendingByTarget.has(n.id) ? { pendingRequestId: pendingByTarget.get(n.id) } : {}),
      }));
  }

  /**
   * 仅汇总用户抽屉中显式开放标题（visibleTitle === true）且在 seenAtMs 后新建或更新的条目。
   * 严格只暴露标题，绝不泄漏正文。
   */
  async buildVisibleUserDrawerTitlesContext(
    seenAtMs: number,
  ): Promise<{ block: string; maxUpdatedAt: number | null }> {
    const visible = await this.listVisibleUserNotesForResident();
    const fresh = visible
      .filter((n) => n.updatedAt > seenAtMs)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 5);
    if (fresh.length === 0) {
      return { block: "", maxUpdatedAt: null };
    }
    let maxUpdatedAt = 0;
    for (const n of fresh) {
      if (n.updatedAt > maxUpdatedAt) maxUpdatedAt = n.updatedAt;
    }
    const titles = fresh.map((n) => `「${n.title}」`).join("、");
    return {
      block: `对方抽屉新露出或更新了开放标题的笔记：${titles}（仅标题可见，正文仍私密；如需查阅可调用 drawer_request_access）`,
      maxUpdatedAt,
    };
  }

  /** 供 Pulse 态势板读取的用户抽屉新露出或更新开放标题信号（严格仅标题，不漏正文） */
  async getUserDrawerTitlePulseSignals(seenAtMs: number): Promise<string[]> {
    const visible = await this.listVisibleUserNotesForResident();
    const fresh = visible
      .filter((n) => n.updatedAt > seenAtMs)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 3);
    if (fresh.length === 0) return [];
    const titles = fresh.map((n) => `「${n.title}」`).join("、");
    return [`对方抽屉里新露出或更新了开放标题的笔记 ${titles}`];
  }

  async readUserNote(
    id: string,
    opts: { maskSealed?: boolean } = {},
  ): Promise<UserDrawerNoteDetail | null> {
    const abs = this.noteAbsPath(id);
    let st: Awaited<ReturnType<typeof fs.stat>>;
    try {
      st = await fs.stat(abs);
      if (!st.isFile()) return null;
    } catch {
      return null;
    }
    const raw = await fs.readFile(abs, "utf8");
    const { body } = parseSpaceMarkdown(raw);
    const summary = this.buildUserNoteSummary(
      id,
      raw,
      Math.floor(st.birthtimeMs || st.mtimeMs),
      Math.floor(st.mtimeMs),
    );
    if (opts.maskSealed && isCapsuleConcealed(summary.capsuleState)) {
      return { ...summary, content: "", raw: "" };
    }
    return { ...summary, content: body, raw };
  }

  async createUserNote(input: {
    title?: string;
    kind?: SpaceNoteKind;
    content: string;
    visibleTitle?: boolean;
    images?: string[];
    unlockAt?: string;
  }): Promise<UserDrawerNoteDetail> {
    const content = input.content ?? "";
    if (content.length > MAX_NOTE_CONTENT_CHARS) {
      throw new Error("正文过长");
    }
    const normalizedUnlockAt = normalizeUnlockAtInput(input.unlockAt);
    await fs.mkdir(this.userNotesDir, { recursive: true });
    const nowMs = this.deps.clock.now();
    const nowIso = new Date(nowMs).toISOString();
    const id = ulid(nowMs);
    const title = (input.title?.trim() || deriveMarkdownTitle({}, content, "")).slice(0, 100);
    const kind: SpaceNoteKind =
      input.kind === "checklist" || input.kind === "note"
        ? input.kind
        : parseChecklistSummary(content)
          ? "checklist"
          : "note";
    const fm: SpaceFrontmatter = {
      title,
      kind,
      author: "user",
      visible_title: input.visibleTitle === true,
      ...(input.images && input.images.length > 0 ? { images: input.images } : {}),
      ...(normalizedUnlockAt ? { unlock_at: normalizedUnlockAt } : {}),
      created: nowIso,
      updated: nowIso,
    };
    await this.atomicWriteFile(this.noteAbsPath(id), serializeSpaceMarkdown(fm, content));
    const detail = await this.readUserNote(id);
    if (!detail) throw new Error("创建抽屉笔记后回读失败");
    return detail;
  }

  async updateUserNote(
    id: string,
    patch: {
      title?: string;
      kind?: SpaceNoteKind;
      content?: string;
      visibleTitle?: boolean;
      images?: string[];
      unlockAt?: string | null;
    },
  ): Promise<UserDrawerNoteDetail | null> {
    const existing = await this.readUserNote(id);
    if (!existing) return null;
    const { frontmatter: oldFm, body: oldBody } = parseSpaceMarkdown(existing.raw);
    const nowMs = this.deps.clock.now();
    if (
      isCapsuleConcealed(existing.capsuleState) &&
      (patch.title !== undefined ||
        patch.content !== undefined ||
        patch.kind !== undefined ||
        patch.images !== undefined)
    ) {
      throw new CapsuleSealedError("这封时间胶囊尚未拆封，请先拆开火漆后再编辑正文");
    }
    const nextContent = patch.content !== undefined ? patch.content : oldBody;
    if (nextContent.length > MAX_NOTE_CONTENT_CHARS) {
      throw new Error("正文过长");
    }
    const nextVisible =
      patch.visibleTitle !== undefined ? patch.visibleTitle : oldFm.visible_title === true;
    const nextTitle =
      patch.title !== undefined
        ? patch.title.trim().slice(0, 100) || deriveMarkdownTitle({}, nextContent, `${id}.md`)
        : existing.title;
    let nextUnlockAt = oldFm.unlock_at;
    let nextUnsealedAt = oldFm.unsealed_at;
    if (patch.unlockAt === null) {
      nextUnlockAt = undefined;
      nextUnsealedAt = undefined;
    } else if (patch.unlockAt !== undefined) {
      const normalized = normalizeUnlockAtInput(patch.unlockAt);
      nextUnlockAt = normalized;
      if (!normalized || normalized !== oldFm.unlock_at) {
        nextUnsealedAt = undefined;
      }
    }
    const nextFm: SpaceFrontmatter = {
      title: nextTitle,
      kind:
        patch.kind === "checklist" || patch.kind === "note"
          ? patch.kind
          : oldFm.kind ?? (parseChecklistSummary(nextContent) ? "checklist" : "note"),
      author: "user",
      visible_title: nextVisible,
      images: patch.images !== undefined ? patch.images : oldFm.images,
      unlock_at: nextUnlockAt,
      unsealed_at: nextUnsealedAt,
      created: oldFm.created ?? new Date(existing.createdAt).toISOString(),
      updated: new Date(nowMs).toISOString(),
    };
    await this.atomicWriteFile(this.noteAbsPath(id), serializeSpaceMarkdown(nextFm, nextContent));
    // 如果用户把笔记从“露标题”改回“藏深处”，自动撤回针对它的 pending 请求
    if (!nextVisible) {
      this.deps.db
        .query(
          `UPDATE drawer_access_requests
           SET status = 'cancelled', decided_at = ?
           WHERE target_owner = 'user' AND target_id = ? AND status = 'pending'`,
        )
        .run(nowMs, id);
    }
    return this.readUserNote(id);
  }

  /**
   * 拆封我的抽屉时间胶囊：写入 unsealed_at 并返回包含正文的详情。
   */
  async unsealUserNote(id: string): Promise<UserDrawerNoteDetail | null> {
    const existing = await this.readUserNote(id);
    if (!existing) return null;
    const { frontmatter: oldFm, body } = parseSpaceMarkdown(existing.raw);
    if (parseUnlockAtMs(oldFm.unlock_at) === null || oldFm.unsealed_at) {
      return existing;
    }
    const nowIso = new Date(this.deps.clock.now()).toISOString();
    const nextFm: SpaceFrontmatter = {
      ...oldFm,
      unsealed_at: nowIso,
      created: oldFm.created ?? new Date(existing.createdAt).toISOString(),
      updated: oldFm.updated ?? nowIso,
    };
    await this.atomicWriteFile(this.noteAbsPath(id), serializeSpaceMarkdown(nextFm, body));
    return this.readUserNote(id);
  }

  async deleteUserNote(id: string): Promise<boolean> {
    const abs = this.noteAbsPath(id);
    try {
      await fs.unlink(abs);
    } catch {
      return false;
    }
    this.deps.db
      .query(
        `UPDATE drawer_access_requests
         SET status = 'cancelled', decided_at = ?
         WHERE target_owner = 'user' AND target_id = ? AND status = 'pending'`,
      )
      .run(this.deps.clock.now(), id);
    return true;
  }

  async moveUserNoteToDesk(
    id: string,
  ): Promise<{ deskPath: string; item: DeskNoteDetail; resolvedRequests: DrawerAccessRequestRecord[] } | null> {
    const existing = await this.readUserNote(id);
    if (!existing) return null;
    await fs.mkdir(this.deskDir, { recursive: true });
    const { frontmatter: oldFm, body } = parseSpaceMarkdown(existing.raw);
    const nowMs = this.deps.clock.now();
    const slug = `${formatDatePrefix(existing.createdAt)}-${sanitizeSlug(existing.title)}`;
    const filename = await this.pickUniqueFilename(this.deskDir, slug, ".md");
    const nextFm: SpaceFrontmatter = {
      title: existing.title,
      kind: existing.kind,
      author: "user",
      contributors: ["user"],
      pinned: false,
      ...(oldFm.images && oldFm.images.length > 0 ? { images: oldFm.images } : {}),
      ...(oldFm.unlock_at ? { unlock_at: oldFm.unlock_at } : {}),
      ...(oldFm.unsealed_at ? { unsealed_at: oldFm.unsealed_at } : {}),
      created: oldFm.created ?? new Date(existing.createdAt).toISOString(),
      updated: new Date(nowMs).toISOString(),
    };
    await this.atomicWriteFile(path.join(this.deskDir, filename), serializeSpaceMarkdown(nextFm, body));
    await fs.unlink(this.noteAbsPath(id));

    const pendingRows = this.deps.db
      .query(
        `SELECT id FROM drawer_access_requests
         WHERE target_owner = 'user' AND target_id = ? AND status = 'pending'`,
      )
      .all(id) as Array<{ id: string }>;
    const resolvedRequests: DrawerAccessRequestRecord[] = [];
    if (pendingRows.length > 0) {
      this.deps.db
        .query(
          `UPDATE drawer_access_requests
           SET status = 'moved_to_desk', desk_path = ?, decided_at = ?
           WHERE target_owner = 'user' AND target_id = ? AND status = 'pending'`,
        )
        .run(filename, nowMs, id);
      for (const r of pendingRows) {
        const updated = this.deps.db
          .query("SELECT * FROM drawer_access_requests WHERE id = ?")
          .get(r.id) as RequestRow | null;
        if (updated) resolvedRequests.push(mapRequestRow(updated));
      }
    }

    const item = await this.readDeskFile(filename);
    if (!item) throw new Error("搬上书桌后回读失败");
    return { deskPath: filename, item, resolvedRequests };
  }

  // ==================== 3. 我的抽屉 · 私藏匣（user_collections） ====================

  listCollections(opts: {
    kind?: CollectionKind;
    q?: string;
    limit?: number;
    before?: string;
  } = {}): UserCollectionItem[] {
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.kind && VALID_COLLECTION_KINDS.has(opts.kind)) {
      where.push("kind = ?");
      params.push(opts.kind);
    }
    if (opts.before) {
      where.push("id < ?");
      params.push(opts.before);
    }
    if (opts.q?.trim()) {
      const like = `%${opts.q.trim()}%`;
      where.push("(title LIKE ? OR excerpt LIKE ? OR note LIKE ? OR tags LIKE ?)");
      params.push(like, like, like, like);
    }
    const sql = `
      SELECT * FROM user_collections
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `;
    const rows = this.deps.db.query(sql).all(...(params as []), limit) as CollectionRow[];
    return rows.map(mapCollectionRow);
  }

  createCollection(input: {
    kind: CollectionKind;
    title?: string | null;
    excerpt?: string;
    note?: string;
    mediaHash?: string | null;
    sourceEventId?: string | null;
    sourceSessionId?: string | null;
    sourceHubItemId?: string | null;
    sourceAuthor?: SpaceActor | null;
    sourceCreatedAt?: number | null;
    tags?: string[];
  }): { item: UserCollectionItem; duplicate: boolean } {
    if (!VALID_COLLECTION_KINDS.has(input.kind)) {
      throw new Error(`不支持的收藏类型：${input.kind}`);
    }
    const normalizedMediaHash = input.mediaHash?.trim() || null;
    // 同消息同类型（及同媒体哈希）软去重：若已收藏直接更新批注/返回原条目，支持单条多图消息分别收藏不同媒体
    if (input.sourceEventId) {
      const existing = (
        normalizedMediaHash
          ? this.deps.db
              .query(
                `SELECT * FROM user_collections WHERE source_event_id = ? AND kind = ? AND media_hash = ? LIMIT 1`,
              )
              .get(input.sourceEventId, input.kind, normalizedMediaHash)
          : this.deps.db
              .query(
                `SELECT * FROM user_collections WHERE source_event_id = ? AND kind = ? AND media_hash IS NULL LIMIT 1`,
              )
              .get(input.sourceEventId, input.kind)
      ) as CollectionRow | null;
      if (existing) {
        if (input.note?.trim() && input.note.trim() !== existing.note) {
          const updated = this.updateCollection(existing.id, { note: input.note.trim() });
          if (updated) return { item: updated, duplicate: true };
        }
        return { item: mapCollectionRow(existing), duplicate: true };
      }
    }
    const nowMs = this.deps.clock.now();
    const id = ulid(nowMs);
    const tags = Array.isArray(input.tags)
      ? Array.from(new Set(input.tags.map((t) => t.trim()).filter(Boolean))).slice(0, 12)
      : [];
    this.deps.db
      .query(
        `INSERT INTO user_collections (
          id, kind, title, excerpt, note, media_hash,
          source_event_id, source_session_id, source_hub_item_id,
          source_author, source_created_at, tags, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.kind,
        input.title?.trim() ? input.title.trim().slice(0, 120) : null,
        (input.excerpt ?? "").trim().slice(0, 8000),
        (input.note ?? "").trim().slice(0, 2000),
        normalizedMediaHash,
        input.sourceEventId?.trim() || null,
        input.sourceSessionId?.trim() || null,
        input.sourceHubItemId?.trim() || null,
        input.sourceAuthor === "user" || input.sourceAuthor === "resident"
          ? input.sourceAuthor
          : null,
        typeof input.sourceCreatedAt === "number" ? input.sourceCreatedAt : null,
        JSON.stringify(tags),
        nowMs,
        nowMs,
      );
    const row = this.deps.db
      .query("SELECT * FROM user_collections WHERE id = ?")
      .get(id) as CollectionRow;
    return { item: mapCollectionRow(row), duplicate: false };
  }

  updateCollection(
    id: string,
    patch: { title?: string | null; note?: string; tags?: string[] },
  ): UserCollectionItem | null {
    const existing = this.deps.db
      .query("SELECT * FROM user_collections WHERE id = ?")
      .get(id) as CollectionRow | null;
    if (!existing) return null;
    const nowMs = this.deps.clock.now();
    const nextTitle =
      patch.title === undefined
        ? existing.title
        : patch.title?.trim()
          ? patch.title.trim().slice(0, 120)
          : null;
    const nextNote =
      patch.note === undefined ? existing.note : patch.note.trim().slice(0, 2000);
    const nextTags =
      patch.tags === undefined
        ? existing.tags
        : JSON.stringify(
            Array.from(new Set(patch.tags.map((t) => t.trim()).filter(Boolean))).slice(0, 12),
          );
    this.deps.db
      .query(
        `UPDATE user_collections
         SET title = ?, note = ?, tags = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(nextTitle, nextNote, nextTags, nowMs, id);
    const row = this.deps.db
      .query("SELECT * FROM user_collections WHERE id = ?")
      .get(id) as CollectionRow;
    return mapCollectionRow(row);
  }

  deleteCollection(id: string): boolean {
    const res = this.deps.db.query("DELETE FROM user_collections WHERE id = ?").run(id);
    return res.changes > 0;
  }

  // ==================== 4. TA 的抽屉（<dataDir>/private/）与双向查阅请求 ====================

  /**
   * 仅返回 Psyber 抽屉中非隐藏条目的标题清单（绝不返回任何正文）。
   */
  async listResidentDrawerForUser(): Promise<ResidentDrawerEntrySummary[]> {
    await fs.mkdir(this.privateDir, { recursive: true });
    const scanned = await this.scanDirRecursive(this.privateDir, { skipPrivateHidden: true });
    const pendingRows = this.deps.db
      .query(
        `SELECT id, target_id FROM drawer_access_requests
         WHERE requester = 'user' AND target_owner = 'resident' AND status = 'pending'`,
      )
      .all() as Array<{ id: string; target_id: string }>;
    const pendingByPath = new Map<string, string>();
    for (const r of pendingRows) pendingByPath.set(r.target_id, r.id);

    const out: ResidentDrawerEntrySummary[] = [];
    for (const f of scanned) {
      if (f.relPath.endsWith(".sealed")) continue;
      if (isHiddenPrivatePath(f.relPath)) continue;
      const ext = path.extname(f.relPath).toLowerCase();
      let title = path.basename(f.relPath, ext);
      let createdAt = f.birthtimeMs;
      let updatedAt = f.mtimeMs;
      if (isMarkdownFile(f.relPath)) {
        try {
          const raw = await fs.readFile(f.absPath, "utf8");
          const { frontmatter, body } = parseSpaceMarkdown(raw);
          if (frontmatter.hidden === true) continue;
          title = deriveMarkdownTitle(frontmatter, body, f.relPath);
          createdAt = parseTimestampMs(frontmatter.created, f.birthtimeMs);
          updatedAt = Math.max(parseTimestampMs(frontmatter.updated, f.mtimeMs), f.mtimeMs);
        } catch {
          continue;
        }
      }
      out.push({
        path: f.relPath,
        title,
        createdAt,
        updatedAt,
        ...(pendingByPath.has(f.relPath) ? { pendingRequestId: pendingByPath.get(f.relPath) } : {}),
      });
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out;
  }

  /**
   * 仅限服务端在 Psyber 主动调用 share(from_private_path) 或同意查阅请求时读取。
   */
  async readResidentPrivateFile(
    rawRelPath: string,
  ): Promise<{ path: string; title: string; content: string; raw: string; images: string[] } | null> {
    const { relPath, absPath } = await this.resolveSafePath(this.privateDir, rawRelPath);
    try {
      const st = await fs.stat(absPath);
      if (!st.isFile()) return null;
      const raw = await fs.readFile(absPath, "utf8");
      const { frontmatter, body } = parseSpaceMarkdown(raw);
      const title = deriveMarkdownTitle(frontmatter, body, relPath);
      return {
        path: relPath,
        title,
        content: body.trim() || raw.trim(),
        raw,
        images: frontmatter.images ?? [],
      };
    } catch {
      return null;
    }
  }

  async moveResidentPrivateToDesk(
    rawRelPath: string,
    preferredDeskPath?: string,
  ): Promise<{ deskPath: string; card: DeskCardRecord } | null> {
    const { relPath, absPath } = await this.resolveSafePath(this.privateDir, rawRelPath);
    try {
      const st = await fs.stat(absPath);
      if (!st.isFile()) return null;
    } catch {
      return null;
    }
    await fs.mkdir(this.deskDir, { recursive: true });
    const ext = path.extname(relPath).toLowerCase();
    let targetDeskRel: string;
    if (preferredDeskPath?.trim()) {
      targetDeskRel = (await this.resolveSafePath(this.deskDir, preferredDeskPath)).relPath;
    } else {
      const base = path.basename(relPath, ext);
      targetDeskRel = await this.pickUniqueFilename(this.deskDir, base, ext || ".md");
    }
    const destResolved = await this.resolveSafePath(this.deskDir, targetDeskRel);
    if (isMarkdownFile(relPath)) {
      const raw = await fs.readFile(absPath, "utf8");
      const { frontmatter, body } = parseSpaceMarkdown(raw);
      const nowMs = this.deps.clock.now();
      const nextFm: SpaceFrontmatter = {
        ...frontmatter,
        title: deriveMarkdownTitle(frontmatter, body, relPath),
        author: "resident",
        contributors: ["resident"],
        hidden: undefined,
        updated: new Date(nowMs).toISOString(),
      };
      await this.atomicWriteFile(destResolved.absPath, serializeSpaceMarkdown(nextFm, body));
      await fs.unlink(absPath);
    } else {
      await fs.mkdir(path.dirname(destResolved.absPath), { recursive: true });
      await fs.rename(absPath, destResolved.absPath);
    }
    const card = await this.buildDeskCardFromPath(destResolved.relPath, "moved");
    if (!card) throw new Error("搬上书桌后构建书桌卡失败");
    return { deskPath: destResolved.relPath, card };
  }

  listAccessRequests(opts: { limit?: number } = {}): {
    incoming: DrawerAccessRequestRecord[];
    outgoing: DrawerAccessRequestRecord[];
  } {
    const limit = Math.max(1, Math.min(100, opts.limit ?? 30));
    const fetchSide = (targetOwner: SpaceActor): DrawerAccessRequestRecord[] => {
      const pending = this.deps.db
        .query(
          `SELECT * FROM drawer_access_requests
           WHERE target_owner = ? AND status = 'pending'
           ORDER BY created_at DESC`,
        )
        .all(targetOwner) as RequestRow[];
      const recent = this.deps.db
        .query(
          `SELECT * FROM drawer_access_requests
           WHERE target_owner = ? AND status != 'pending'
           ORDER BY COALESCE(decided_at, created_at) DESC
           LIMIT ?`,
        )
        .all(targetOwner, limit) as RequestRow[];
      return [...pending, ...recent].map(mapRequestRow);
    };
    return {
      incoming: fetchSide("user"),
      outgoing: fetchSide("resident"),
    };
  }

  listPendingRequestsForResident(limit = 5): DrawerAccessRequestRecord[] {
    const rows = this.deps.db
      .query(
        `SELECT * FROM drawer_access_requests
         WHERE target_owner = 'resident' AND status = 'pending'
         ORDER BY created_at ASC
         LIMIT ?`,
      )
      .all(limit) as RequestRow[];
    return rows.map(mapRequestRow);
  }

  async createRequestByUser(input: {
    targetPath: string;
    reason?: string;
  }): Promise<DrawerAccessRequestRecord> {
    const visible = await this.listResidentDrawerForUser();
    const normTarget = normalizeRelPosix(input.targetPath);
    const found = visible.find((e) => e.path === normTarget);
    if (!found) {
      throw new Error("找不到对应可请求的抽屉条目");
    }
    const dup = this.deps.db
      .query(
        `SELECT * FROM drawer_access_requests
         WHERE requester = 'user' AND target_owner = 'resident' AND target_id = ? AND status = 'pending'
         LIMIT 1`,
      )
      .get(found.path) as RequestRow | null;
    if (dup) {
      return mapRequestRow(dup);
    }
    const nowMs = this.deps.clock.now();
    const id = ulid(nowMs);
    this.deps.db
      .query(
        `INSERT INTO drawer_access_requests (
          id, requester, target_owner, target_id, target_title, reason, status, created_at
        ) VALUES (?, 'user', 'resident', ?, ?, ?, 'pending', ?)`,
      )
      .run(id, found.path, found.title, (input.reason ?? "").trim().slice(0, 200), nowMs);
    const row = this.deps.db
      .query("SELECT * FROM drawer_access_requests WHERE id = ?")
      .get(id) as RequestRow;
    return mapRequestRow(row);
  }

  async createRequestByResident(input: {
    noteId: string;
    reason?: string;
  }): Promise<DrawerAccessRequestRecord> {
    const visible = await this.listVisibleUserNotesForResident();
    const found = visible.find((n) => n.id === input.noteId.trim());
    if (!found) {
      throw new Error("对方抽屉中没有对外部露标题的对应条目");
    }
    const dup = this.deps.db
      .query(
        `SELECT * FROM drawer_access_requests
         WHERE requester = 'resident' AND target_owner = 'user' AND target_id = ? AND status = 'pending'
         LIMIT 1`,
      )
      .get(found.id) as RequestRow | null;
    if (dup) {
      return mapRequestRow(dup);
    }
    const nowMs = this.deps.clock.now();
    const id = ulid(nowMs);
    this.deps.db
      .query(
        `INSERT INTO drawer_access_requests (
          id, requester, target_owner, target_id, target_title, reason, status, created_at
        ) VALUES (?, 'resident', 'user', ?, ?, ?, 'pending', ?)`,
      )
      .run(id, found.id, found.title, (input.reason ?? "").trim().slice(0, 200), nowMs);
    const row = this.deps.db
      .query("SELECT * FROM drawer_access_requests WHERE id = ?")
      .get(id) as RequestRow;
    return mapRequestRow(row);
  }

  async decideRequestByUser(input: {
    id: string;
    decision: DrawerAccessDecision;
    replyNote?: string;
  }): Promise<{
    request: DrawerAccessRequestRecord;
    userShare?: UserSharePayload;
    deskPath?: string;
    deskItem?: DeskNoteDetail;
  }> {
    const existing = this.deps.db
      .query("SELECT * FROM drawer_access_requests WHERE id = ?")
      .get(input.id) as RequestRow | null;
    if (!existing || existing.target_owner !== "user") {
      throw new Error("找不到对应的查阅请求");
    }
    if (existing.status !== "pending") {
      throw new Error(`该查阅请求已处理（当前状态：${existing.status}）`);
    }
    const nowMs = this.deps.clock.now();
    const replyNote = (input.replyNote ?? "").trim().slice(0, 200);

    if (input.decision === "decline") {
      this.deps.db
        .query(
          `UPDATE drawer_access_requests
           SET status = 'declined', reply_note = ?, decided_at = ?
           WHERE id = ?`,
        )
        .run(replyNote, nowMs, existing.id);
      const updated = this.deps.db
        .query("SELECT * FROM drawer_access_requests WHERE id = ?")
        .get(existing.id) as RequestRow;
      return { request: mapRequestRow(updated) };
    }

    if (input.decision === "move_to_desk") {
      const moved = await this.moveUserNoteToDesk(existing.target_id);
      if (!moved) {
        throw new Error("原抽屉条目已不存在，无法搬上书桌");
      }
      this.deps.db
        .query(
          `UPDATE drawer_access_requests
           SET status = 'moved_to_desk', desk_path = ?, reply_note = ?, decided_at = ?
           WHERE id = ?`,
        )
        .run(moved.deskPath, replyNote, nowMs, existing.id);
      const updated = this.deps.db
        .query("SELECT * FROM drawer_access_requests WHERE id = ?")
        .get(existing.id) as RequestRow;
      return {
        request: mapRequestRow(updated),
        deskPath: moved.deskPath,
        deskItem: moved.item,
      };
    }

    // approve_once：原件留在 user_drawer，打包一次性分享载荷送入当前会话
    const note = await this.readUserNote(existing.target_id);
    if (!note) {
      throw new Error("原抽屉条目已不存在");
    }
    if (isCapsuleConcealed(note.capsuleState)) {
      throw new CapsuleSealedError();
    }
    this.deps.db
      .query(
        `UPDATE drawer_access_requests
         SET status = 'approved_once', reply_note = ?, decided_at = ?
         WHERE id = ?`,
      )
      .run(replyNote, nowMs, existing.id);
    const updated = this.deps.db
      .query("SELECT * FROM drawer_access_requests WHERE id = ?")
      .get(existing.id) as RequestRow;
    return {
      request: mapRequestRow(updated),
      userShare: {
        noteId: note.id,
        requestId: existing.id,
        title: note.title,
        content: note.content,
        ...(note.images.length > 0 ? { images: note.images } : {}),
        oneTime: true,
      },
    };
  }

  attachShareEventToRequest(requestId: string, eventId: string): void {
    this.deps.db
      .query("UPDATE drawer_access_requests SET share_event_id = ? WHERE id = ?")
      .run(eventId, requestId);
  }

  revertRequestToPending(requestId: string): DrawerAccessRequestRecord | null {
    this.deps.db
      .query(
        `UPDATE drawer_access_requests
         SET status = 'pending', share_event_id = NULL, desk_path = NULL, reply_note = '', decided_at = NULL
         WHERE id = ? AND status = 'approved_once'`,
      )
      .run(requestId);
    const row = this.deps.db
      .query("SELECT * FROM drawer_access_requests WHERE id = ?")
      .get(requestId) as RequestRow | null;
    return row ? mapRequestRow(row) : null;
  }

  listRequestsByIds(ids: string[]): DrawerAccessRequestRecord[] {
    const out: DrawerAccessRequestRecord[] = [];
    for (const id of ids) {
      const row = this.deps.db
        .query("SELECT * FROM drawer_access_requests WHERE id = ?")
        .get(id) as RequestRow | null;
      if (row) out.push(mapRequestRow(row));
    }
    return out;
  }

  async decideRequestByResident(input: {
    id: string;
    decision: DrawerAccessDecision;
    replyNote?: string;
  }): Promise<{
    request: DrawerAccessRequestRecord;
    sharePayload?: { title: string; content: string; fromPrivatePath: string; images?: string[] };
    deskPath?: string;
    deskCard?: DeskCardRecord;
  }> {
    const existing = this.deps.db
      .query("SELECT * FROM drawer_access_requests WHERE id = ?")
      .get(input.id) as RequestRow | null;
    if (!existing || existing.target_owner !== "resident") {
      throw new Error("找不到对应的查阅请求");
    }
    if (existing.status !== "pending") {
      throw new Error(`该查阅请求已处理（当前状态：${existing.status}）`);
    }
    const nowMs = this.deps.clock.now();
    const replyNote = (input.replyNote ?? "").trim().slice(0, 200);

    if (input.decision === "decline") {
      this.deps.db
        .query(
          `UPDATE drawer_access_requests
           SET status = 'declined', reply_note = ?, decided_at = ?
           WHERE id = ?`,
        )
        .run(replyNote, nowMs, existing.id);
      const updated = this.deps.db
        .query("SELECT * FROM drawer_access_requests WHERE id = ?")
        .get(existing.id) as RequestRow;
      return { request: mapRequestRow(updated) };
    }

    if (input.decision === "move_to_desk") {
      const moved = await this.moveResidentPrivateToDesk(existing.target_id);
      if (!moved) {
        throw new Error("抽屉里找不到对应条目，无法搬上书桌");
      }
      this.deps.db
        .query(
          `UPDATE drawer_access_requests
           SET status = 'moved_to_desk', desk_path = ?, reply_note = ?, decided_at = ?
           WHERE id = ?`,
        )
        .run(moved.deskPath, replyNote, nowMs, existing.id);
      const updated = this.deps.db
        .query("SELECT * FROM drawer_access_requests WHERE id = ?")
        .get(existing.id) as RequestRow;
      return {
        request: mapRequestRow(updated),
        deskPath: moved.deskPath,
        deskCard: moved.card,
      };
    }

    // approve_once：读取 private/ 原文以一次性 ShareCard 递出，原件仍留 private/
    const entry = await this.readResidentPrivateFile(existing.target_id);
    if (!entry) {
      throw new Error("抽屉里找不到对应条目");
    }
    this.deps.db
      .query(
        `UPDATE drawer_access_requests
         SET status = 'approved_once', reply_note = ?, decided_at = ?
         WHERE id = ?`,
      )
      .run(replyNote, nowMs, existing.id);
    const updated = this.deps.db
      .query("SELECT * FROM drawer_access_requests WHERE id = ?")
      .get(existing.id) as RequestRow;
    return {
      request: mapRequestRow(updated),
      sharePayload: {
        title: entry.title,
        content: entry.content,
        fromPrivatePath: entry.path,
        ...(entry.images.length > 0 ? { images: entry.images } : {}),
      },
    };
  }

  cancelRequestByUser(id: string): DrawerAccessRequestRecord | null {
    const existing = this.deps.db
      .query("SELECT * FROM drawer_access_requests WHERE id = ?")
      .get(id) as RequestRow | null;
    if (!existing || existing.requester !== "user" || existing.status !== "pending") {
      return null;
    }
    const nowMs = this.deps.clock.now();
    this.deps.db
      .query(
        `UPDATE drawer_access_requests
         SET status = 'cancelled', decided_at = ?
         WHERE id = ?`,
      )
      .run(nowMs, id);
    const updated = this.deps.db
      .query("SELECT * FROM drawer_access_requests WHERE id = ?")
      .get(id) as RequestRow;
    return mapRequestRow(updated);
  }
}
