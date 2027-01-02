import type { Database } from "bun:sqlite";
import type { Clock } from "../../core/clock.ts";
import type { HubConfig, HubOpenListConfig, PsyberConfig } from "../../core/config.ts";
import type { MediaStore } from "../../core/media.ts";
import type { MusicService } from "../music/service.ts";
import { extractTitleAndYearHint } from "../cinema/cowatch/text_utils.ts";
import { normalizeNeteaseId } from "./music_netease.ts";
import type { HubPlotSynthesizerFn } from "./plot_synthesizer.ts";
import {
  HubError,
  isPlaceholderCinemaTitle,
  normalizeMatchKey,
  type HubActor,
  type HubEnrichStatus,
  type HubItemDetail,
  type HubItemKind,
  type HubItemMeta,
  type HubItemRecord,
  type HubItemSummary,
  type HubMusicTrackEntry,
  type HubMusicType,
  type HubNoteRecord,
  type HubNoteType,
  type HubParticipantMode,
  type HubParticipantRecord,
  type HubParticipantStatus,
  type HubPlotEntryRecord,
  type HubRecentNoteHint,
  type HubStance,
  type HubUnreadReason,
} from "./types.ts";


/**
 * 规范化并校验架子作品绑定的 memory/threads 相对路径。
 * - 传 null / undefined / 空串时返回 null（用于解绑）
 * - 允许自动兼容 memory/threads/... 或 ./threads/... 及反斜杠
 * - 拒绝路径穿越、绝对路径、控制字符、非 threads/ 前缀或非 .md 后缀
 */
export function normalizeMemoryThreadPath(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") {
    throw new HubError("INVALID_MEMORY_THREAD_PATH", "关联笔记路径必须是字符串或空值", 400);
  }
  let p = raw.trim().replace(/\\/g, "/");
  if (!p) return null;
  if (/[\x00-\x1f\x7f]/.test(p)) {
    throw new HubError("INVALID_MEMORY_THREAD_PATH", "关联笔记路径包含非法控制字符", 400);
  }
  if (p.startsWith("/")) {
    throw new HubError(
      "INVALID_MEMORY_THREAD_PATH",
      "关联笔记路径必须是相对于 memory/ 的路径（如 threads/foo.md）",
      400,
    );
  }
  while (p.startsWith("./")) {
    p = p.slice(2);
  }
  if (p.startsWith("memory/")) {
    p = p.slice("memory/".length);
  }
  p = p.replace(/\/+/g, "/");
  const segments = p.split("/");
  if (segments.some((seg) => seg === ".." || seg === "." || seg.length === 0)) {
    throw new HubError("INVALID_MEMORY_THREAD_PATH", "关联笔记路径包含非法段或路径穿越", 400);
  }
  if (!p.startsWith("threads/") || !p.toLowerCase().endsWith(".md") || p.toLowerCase().endsWith("/.md")) {
    throw new HubError(
      "INVALID_MEMORY_THREAD_PATH",
      "关联笔记路径必须指向 threads/ 下的 .md 文件（如 threads/xxx.md）",
      400,
    );
  }
  return p;
}

export interface HubItemRow {
  id: string;
  kind: string;
  title: string;
  subtitle: string | null;
  creator: string | null;
  year: number | null;
  overview: string | null;
  cover_media_hash: string | null;
  tags_json: string;
  local_path: string | null;
  external_ref: string | null;
  memory_thread_path: string | null;
  meta_json: string;
  match_key: string;
  locked_fields_json: string;
  enrich_status: string;
  enriched_at: number | null;
  created_by: string;
  created_at: number;
  updated_at: number;
}

export interface HubParticipantRow {
  item_id: string;
  actor: string;
  status: string;
  mode: string;
  progress_unit: string | null;
  progress_value: number;
  furthest_progress_value?: number | null;
  progress_max: number | null;
  progress_label: string | null;
  stance: string | null;
  impression: string | null;
  recommended_by: string | null;
  recommendation_note: string | null;
  started_at: number | null;
  finished_at: number | null;
  updated_at: number;
}

export interface HubNoteRow {
  id: string;
  item_id: string;
  actor: string;
  note_type: string;
  anchor_order: number;
  anchor_label: string | null;
  quote_text: string | null;
  body: string;
  spoiler_guard: number;
  opened_by_other_at: number | null;
  reply_to_note_id?: string | null;
  created_at: number;
  updated_at: number;
}

export interface HubPlotRow {
  id: string;
  item_id: string;
  anchor_order: number;
  anchor_label: string;
  body: string;
  source: string;
  activity_session_id: string | null;
  created_at: number;
}

export interface HubBookChapterRow {
  item_id: string;
  chapter_index: number;
  title: string;
  char_count: number;
  para_count: number;
  content_json: string;
  source_hash: string;
}

export function safeParseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  } catch {
    return [];
  }
}

export function safeParseMeta(raw: string): HubItemMeta {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as HubItemMeta;
    }
    return {};
  } catch {
    return {};
  }
}

export function normalizeHubTrackEntries(rawTracks: unknown, maxCount = 200): HubMusicTrackEntry[] {
  if (!Array.isArray(rawTracks)) return [];
  const out: HubMusicTrackEntry[] = [];
  for (const t of rawTracks) {
    if (!t || typeof t !== "object") continue;
    const rec = t as Record<string, unknown>;
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    const rawId = typeof rec.id === "string" ? rec.id.trim() : "";
    const rawNcm = typeof rec.neteaseId === "string" ? rec.neteaseId.trim() : "";
    const neteaseId = normalizeNeteaseId(rawNcm || rawId);
    if (!title || !neteaseId || !/^\d+$/.test(neteaseId)) continue;
    const artist =
      typeof rec.artist === "string" && rec.artist.trim() ? rec.artist.trim() : "未知歌手";
    out.push({
      id: rawId.startsWith("netease:") ? rawId : `netease:${neteaseId}`,
      neteaseId,
      title,
      artist,
      ...(typeof rec.album === "string" && rec.album.trim() ? { album: rec.album.trim() } : {}),
      ...(typeof rec.durationSec === "number" && Number.isFinite(rec.durationSec) && rec.durationSec > 0
        ? { durationSec: Math.round(rec.durationSec) }
        : {}),
      ...(typeof rec.coverUrl === "string" && rec.coverUrl.trim()
        ? { coverUrl: rec.coverUrl.trim() }
        : {}),
      ...(rec.addedBy === "user" || rec.addedBy === "resident" ? { addedBy: rec.addedBy } : {}),
      ...(typeof rec.addedAt === "number" && Number.isFinite(rec.addedAt)
        ? { addedAt: rec.addedAt }
        : {}),
    });
    if (out.length >= maxCount) break;
  }
  return out;
}

export function mapItemRow(row: HubItemRow): HubItemRecord {
  const hash = row.cover_media_hash?.trim() || null;
  return {
    id: row.id,
    kind: row.kind as HubItemKind,
    title: row.title,
    subtitle: row.subtitle,
    creator: row.creator,
    year: row.year,
    overview: row.overview,
    coverMediaHash: hash,
    coverUrl: hash ? `/api/v1/media/${hash}` : null,
    tags: safeParseStringArray(row.tags_json),
    localPath: row.local_path,
    externalRef: row.external_ref,
    memoryThreadPath: row.memory_thread_path,
    meta: safeParseMeta(row.meta_json),
    matchKey: row.match_key,
    lockedFields: safeParseStringArray(row.locked_fields_json),
    enrichStatus: row.enrich_status as HubEnrichStatus,
    enrichedAt: row.enriched_at,
    createdBy: row.created_by as HubActor,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapParticipantRow(row: HubParticipantRow): HubParticipantRecord {
  return {
    itemId: row.item_id,
    actor: row.actor as HubActor,
    status: row.status as HubParticipantStatus,
    mode: (row.mode === "together" ? "together" : "solo") as HubParticipantMode,
    progressUnit: row.progress_unit,
    progressValue: row.progress_value,
    furthestProgressValue: Math.max(row.furthest_progress_value ?? 0, row.progress_value),
    progressMax: row.progress_max,
    progressLabel: row.progress_label,
    stance: (row.stance as HubStance | null) ?? null,
    impression: row.impression,
    recommendedBy: (row.recommended_by as HubActor | null) ?? null,
    recommendationNote: row.recommendation_note,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
  };
}

export function mapNoteRow(row: HubNoteRow): HubNoteRecord {
  return {
    id: row.id,
    itemId: row.item_id,
    actor: row.actor as HubActor,
    noteType: (row.note_type === "excerpt" ? "excerpt" : "note") as HubNoteType,
    anchorOrder: row.anchor_order,
    anchorLabel: row.anchor_label,
    quoteText: row.quote_text,
    body: row.body,
    spoilerGuard: row.spoiler_guard !== 0,
    openedByOtherAt: row.opened_by_other_at,
    replyToNoteId: row.reply_to_note_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapPlotRow(row: HubPlotRow): HubPlotEntryRecord {
  return {
    id: row.id,
    itemId: row.item_id,
    anchorOrder: row.anchor_order,
    anchorLabel: row.anchor_label,
    body: row.body,
    source: row.source === "cinema_digest" ? "cinema_digest" : "cinema_concat",
    activitySessionId: row.activity_session_id,
    createdAt: row.created_at,
  };
}

export function normalizeWatchSourceUrl(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") {
    throw new HubError("INVALID_WATCH_SOURCE_URL", "观看链接必须为字符串", 400);
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    throw new HubError("INVALID_WATCH_SOURCE_URL", "观看链接包含非法空白或控制字符", 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HubError("INVALID_WATCH_SOURCE_URL", "观看链接格式无效（须为 http:// 或 https:// 链接）", 400);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new HubError("INVALID_WATCH_SOURCE_URL", "观看链接仅支持 http:// 或 https:// 网址", 400);
  }
  return parsed.toString();
}

export function sanitizeWatchSourceField(raw: unknown, maxLen = 120): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

export function computeSnippetsSig(snippets: string[]): string {
  // FNV-1a 32-bit over joined snippets so rewind/late segments force a re-synthesis without a schema change.
  const joined = snippets.join("\n\0");
  let hash = 0x811c9dc5;
  for (let i = 0; i < joined.length; i += 1) {
    hash ^= joined.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${snippets.length}:${(hash >>> 0).toString(16)}`;
}

export interface HubServiceDeps {
  db: Database;
  dataDir: string;
  clock: Clock;
  media: MediaStore;
  getConfig: () => PsyberConfig;
  /** 可选：持久化更新 hub.openlist 配置（同步更新运行时内存配置与 <dataDir>/config.json） */
  saveOpenListConfig?: (next: HubOpenListConfig) => Promise<void>;
  /** 可选音乐服务引用（单向依赖 hub -> music，供音乐建档、歌词与一键送唱片角播放） */
  music?: MusicService;
  fetchImpl?: typeof fetch;
  logger?: import("../../core/logger.ts").RuntimeLogger;
  telemetry?: import("../../core/telemetry.ts").TelemetryStore;
  synthesizePlot?: HubPlotSynthesizerFn;
  isDigestConfigured?: () => boolean;
  onUpdated?: (itemId: string) => void;
  onDeleted?: (itemId: string) => void;
  /** 当用户首次显式拆阅 Psyber 的剧透折叠批注时触发（用于写入 hub.note.opened 系统事实） */
  onNoteOpenedByUser?: (info: {
    itemId: string;
    itemTitle: string;
    noteId: string;
    anchorLabel: string | null;
  }) => void;
  /** 当用户在架上留下新批注或回复批注时触发（用于写入 hub.note.added 系统事实，防剧透折叠时不透传正文） */
  onNoteAddedByUser?: (info: {
    itemId: string;
    itemTitle: string;
    itemKind: HubItemKind;
    noteId: string;
    noteType: HubNoteType;
    anchorLabel: string | null;
    replyToNoteId: string | null;
    repliedToActor: HubActor | null;
    lockedForResident: boolean;
    bodyExcerpt: string | null;
  }) => void;
  /** 当 Psyber 在架上留下新批注或回复批注时触发（用于推送通知与携带 noteEvent 的 SSE，防剧透折叠时不透传正文） */
  onNoteAddedByResident?: (info: {
    itemId: string;
    itemTitle: string;
    itemKind: HubItemKind;
    noteId: string;
    noteType: HubNoteType;
    anchorLabel: string | null;
    replyToNoteId: string | null;
    isReplyToUser: boolean;
    lockedForUser: boolean;
    bodyExcerpt: string | null;
  }) => void;
  /** 当用户在书架推进电子书/纸书阅读进度时触发（供可选「同屋在场感」记录极轻屋内动态） */
  onUserBookProgress?: (info: {
    itemId: string;
    title: string;
    status: HubParticipantStatus;
    progressLabel: string | null;
  }) => void;
  /** 当影视条目通过 TMDB 校准改名并记录原名别名时触发（供活跃伴看同步规范剧名） */
  onScreenAliasBound?: (info: {
    itemId: string;
    sourceAlias: string;
    canonicalTitle: string;
  }) => void;
}

export function mergeSourceAliases(
  existing: string[] | undefined,
  rawAliases: Array<string | null | undefined>,
  canonicalTitle: string,
): string[] {
  const canonKey = normalizeMatchKey(canonicalTitle);
  const seen = new Set<string>();
  const out: string[] = [];
  const pushOne = (raw?: string | null) => {
    const clean = (raw ?? "").trim();
    if (!clean || isPlaceholderCinemaTitle(clean)) return;
    const key = normalizeMatchKey(clean);
    if (!key || key === canonKey || seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };
  for (const prev of existing ?? []) {
    if (typeof prev === "string") pushOne(prev);
  }
  for (const raw of rawAliases) {
    pushOne(raw);
    const hint = extractTitleAndYearHint(raw ?? "");
    if (hint.title && hint.title !== (raw ?? "").trim()) {
      pushOne(hint.title);
    }
  }
  return out.slice(-20);
}

export type HubUnseenMap = Record<
  string,
  { updatedAt: number; reason: HubUnreadReason; noteUpdatedAt?: number }
>;

export interface HubCreateItemInput {
  kind?: HubItemKind;
  title: string;
  subtitle?: string | null;
  creator?: string | null;
  year?: number | null;
  overview?: string | null;
  tags?: string[];
  externalRef?: string | null;
  memoryThreadPath?: string | null;
  createdBy?: HubActor;
  status?: HubParticipantStatus;
  recommendationNote?: string | null;
  tmdbId?: number;
  mediaType?: "tv" | "movie";
  musicType?: HubMusicType;
  neteaseId?: string;
  isCustomPlaylist?: boolean;
  albumName?: string;
  albumId?: string;
  durationSec?: number;
  coverUrl?: string;
  tracks?: HubMusicTrackEntry[];
  isbn?: string | null;
  publisher?: string | null;
  autoEnrich?: boolean;
}

export interface HubUpsertParticipantPatch {
  status?: HubParticipantStatus;
  mode?: HubParticipantMode;
  season?: number;
  episode?: number;
  positionSec?: number;
  chapter?: number;
  para?: number;
  progressValue?: number;
  progressMax?: number | null;
  progressLabel?: string | null;
  stance?: HubStance | null;
  impression?: string | null;
  recommendedBy?: HubActor | null;
  recommendationNote?: string | null;
}

export interface HubServiceHost {
  readonly deps: HubServiceDeps;
  readonly inFlightEnrich: Map<string, Promise<HubItemRecord | null>>;
  readonly enrichControllers: Map<string, AbortController>;
  readonly enrichSeq: Map<string, number>;
  isStopped(): boolean;
  getHubConfig(): HubConfig;
  isEnabled(): boolean;
  getItemById(id: string): HubItemRecord | null;
  getItemSummary(itemId: string): HubItemSummary | null;
  getItemDetail(itemId: string, viewer: HubActor): HubItemDetail;
  findItemByTitle(kind: HubItemKind, title: string): HubItemRecord | null;
  findItemByExternalRef(kind: HubItemKind, externalRef: string): HubItemRecord | null;
  createItem(input: HubCreateItemInput): HubItemSummary;
  deleteItem(itemId: string): boolean;
  getParticipant(itemId: string, actor: HubActor): HubParticipantRecord | null;
  upsertParticipant(itemId: string, actor: HubActor, patch: HubUpsertParticipantPatch): HubParticipantRecord;
  readUnseenMap(): HubUnseenMap;
  writeUnseenMap(map: HubUnseenMap): void;
  computeRecentNoteHintsForUser(
    item: HubItemRecord,
    userPart: HubParticipantRecord | null,
    limit?: number,
  ): HubRecentNoteHint[];
  setMemoryThreadPath(itemId: string, rawPath: string | null): HubItemRecord;
  cancelInFlightEnrich(itemId: string, reason: string): number;
  scheduleEnrich(
    itemId: string,
    opts?: {
      tmdbId?: number;
      mediaType?: "tv" | "movie";
      mergeDuplicateByExternalRef?: boolean;
    },
  ): void;
  setEnrichStatus(itemId: string, status: HubEnrichStatus): void;
  enrichMusicItem(
    itemId: string,
    opts?: { fallbackCoverUrl?: string; signal?: AbortSignal },
  ): Promise<HubItemRecord | null>;
}
