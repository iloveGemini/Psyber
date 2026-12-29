import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Database } from "bun:sqlite";
import type { Clock } from "../../core/clock.ts";
import {
  mergeHubConfig,
  saveConfig,
  type HubConfig,
  type HubOpenListConfig,
  type OpenListAuthMode,
  type PsyberConfig,
} from "../../core/config.ts";
import { loadCredentials, saveCredentials } from "../../core/credentials.ts";
import type { MediaStore } from "../../core/media.ts";
import { redactSecrets } from "../../core/redact.ts";
import { ulid } from "../../core/ulid.ts";
import type { ActivitySessionView, CinemaEndedSummary } from "../cinema.ts";
import type { MusicService } from "../music/service.ts";
import type { MusicPlaybackState, MusicPlaylistSummary, MusicTrack } from "../music/types.ts";
import {
  formatBookParagraphForLlm,
  inferBookFormatFromFilename,
  parseBookBytes,
  parseBookImageToken,
  extractEpubTocEntries,
  type BookFormat,
  type ParsedBookChapter,
  type ParsedBookImage,
  type ParsedBookResult,
} from "./book_parser.ts";
import { extractBookSpineStyle } from "./book_spine.ts";
import {
  buildNeteaseExternalRef,
  downloadMusicCover,
  fetchNeteaseHubDetails,
  fetchNeteaseTrackLyrics,
  normalizeNeteaseId,
  searchNeteaseMusicCandidates,
} from "./music_netease.ts";

import { cleanEpisodeTitle, extractTitleAndYearHint } from "../cinema/cowatch/text_utils.ts";
import { isNativeVideoApp } from "../cinema/cowatch/windows.ts";
import {
  buildEpisodePlotBody,
  collectCinemaSessionPlotGroups,
  type HubPlotSynthesizerFn,
} from "./plot_synthesizer.ts";
import {
  downloadTmdbPoster,
  fetchTmdbDetails,
  isTmdbRateLimitError,
  pickBestTmdbCandidate,
  searchTmdbMulti,
  searchTmdbSmart,
} from "./tmdb.ts";
import {
  basenameOpenListPath,
  ensurePathWithinRoot,
  findMatchingSubtitle,
  isVideoFileName,
  isWeakParsedTitle,
  joinOpenListPath,
  normalizeOpenListPath,
  OpenListClient,
  parseMediaFromFullPath,
  stripLeadingReleaseNoise,
  validateOpenListBaseUrl,
  type OpenListBrowseEntry,
  type OpenListResolvedPlayback,
} from "./openlist.ts";
import {
  BOOK_CHAPTER_STRIDE,
  BOOK_SPINE_STYLE_VERSION,
  decodeBookProgress,
  encodeBookProgress,
  formatBookNoteAnchorLabel,
  formatBookProgressLabel,
  getHubStatusLabel,
  HubError,
  isPlaceholderCinemaTitle,
  effectiveProgressValue,
  isSpoilerLocked,
  isValidHubMusicType,
  isValidNoteType,
  isValidParticipantStatus,
  isValidStance,
  normalizeMatchKey,
  parseBookProgressLabel,
  parseScreenProgress,
  type HubActor,
  type HubBookChapterDetail,
  type HubBookChapterSummary,
  type HubBookMeta,
  type HubBookSearchHit,
  type HubBookSearchResult,
  type HubBookTocEntry,
  type HubBookTocView,
  type HubEnrichStatus,
  type HubItemDetail,
  type HubItemKind,
  type HubItemMeta,
  type HubItemRecord,
  type HubItemSummary,
  type HubMusicLyricsView,
  type HubMusicMeta,
  type HubMusicSearchCandidate,
  type HubMusicTrackEntry,
  type HubMusicType,
  type HubNoteRecord,
  type HubNoteType,
  type HubNoteView,
  type HubParticipantMode,
  type HubParticipantRecord,
  type HubParticipantStatus,
  type HubPlotEntryRecord,
  type HubPlotEntryView,
  type HubRecentNoteHint,
  type HubScreenMeta,
  type HubStance,
  type HubUnreadReason,
  type HubWatchSource,
  type TmdbSearchCandidate,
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

interface HubItemRow {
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

interface HubParticipantRow {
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

interface HubNoteRow {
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

interface HubPlotRow {
  id: string;
  item_id: string;
  anchor_order: number;
  anchor_label: string;
  body: string;
  source: string;
  activity_session_id: string | null;
  created_at: number;
}

interface HubBookChapterRow {
  item_id: string;
  chapter_index: number;
  title: string;
  char_count: number;
  para_count: number;
  content_json: string;
  source_hash: string;
}

function safeParseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  } catch {
    return [];
  }
}

function safeParseMeta(raw: string): HubItemMeta {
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

function normalizeHubTrackEntries(rawTracks: unknown, maxCount = 200): HubMusicTrackEntry[] {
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

function mapItemRow(row: HubItemRow): HubItemRecord {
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

function mapParticipantRow(row: HubParticipantRow): HubParticipantRecord {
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

function mapNoteRow(row: HubNoteRow): HubNoteRecord {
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

function mapPlotRow(row: HubPlotRow): HubPlotEntryRecord {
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

function normalizeWatchSourceUrl(raw: unknown): string | null {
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

function sanitizeWatchSourceField(raw: unknown, maxLen = 120): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function computeSnippetsSig(snippets: string[]): string {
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

export class HubService {
  private readonly pendingPlotTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; summary: CinemaEndedSummary }
  >();
  private readonly inFlightPlots = new Map<string, Promise<void>>();
  private readonly pendingSoloPlotReruns = new Map<
    string,
    { summary: CinemaEndedSummary; targetItemId?: string }
  >();
  private readonly lastSynthesizedPlotSig = new Map<string, string>();
  private readonly inFlightEnrich = new Map<string, Promise<HubItemRecord | null>>();
  private readonly enrichControllers = new Map<string, AbortController>();
  private readonly enrichSeq = new Map<string, number>();
  private readonly resynthControllers = new Map<string, AbortController>();
  private readonly tocDepthBackfilled = new Set<string>();
  private readonly inFlightSpineBackfill = new Map<string, Promise<void>>();
  private readonly spineBackfillQueue: Array<{ itemId: string; coverMediaHash: string }> = [];
  private readonly spineBackfillQueuedIds = new Set<string>();
  private readonly spineBackfillAttempted = new Set<string>();
  private spineBackfillUpdatedSinceNotify = 0;
  private spineBackfillLastUpdatedId: string | null = null;
  private readonly openlistClient = new OpenListClient();
  private openlistConfigLock: Promise<void> = Promise.resolve();
  private readonly inFlightOpenListImports = new Map<
    string,
    Promise<
      | { outcome: "imported"; summary: HubItemSummary; rateLimitMessage?: string }
      | {
          outcome: "merged";
          summary: HubItemSummary;
          replacedWatchSource: boolean;
          rateLimitMessage?: string;
        }
      | {
          outcome: "skipped";
          summary: HubItemSummary;
          reason: "same_path" | "watch_source_conflict";
          existingWatchSource?: HubWatchSource | null;
          rateLimitMessage?: string;
        }
    >
  >();
  private stopped = false;

  constructor(private readonly deps: HubServiceDeps) {}

  getHubConfig(): HubConfig {
    return mergeHubConfig(this.deps.getConfig().hub);
  }

  isEnabled(): boolean {
    return this.getHubConfig().enabled;
  }

  /** 优雅停机：清理尚未触发的延迟归档计时器并中止在途补全请求 */
  stop(): void {
    this.stopped = true;
    for (const entry of this.pendingPlotTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.pendingPlotTimers.clear();
    this.pendingSoloPlotReruns.clear();
    this.lastSynthesizedPlotSig.clear();
    for (const ac of this.enrichControllers.values()) {
      ac.abort(new Error("HUB_STOPPED"));
    }
    this.enrichControllers.clear();
    for (const ac of this.resynthControllers.values()) {
      ac.abort(new Error("HUB_STOPPED"));
    }
    this.resynthControllers.clear();
    this.spineBackfillQueue.length = 0;
    this.spineBackfillQueuedIds.clear();
  }

  /** 等待所有已调度的分集剧情归档与 TMDB 补全任务落地（测试与优雅收尾用） */
  async flushBackgroundTasks(): Promise<void> {
    while (
      this.pendingPlotTimers.size > 0 ||
      this.inFlightPlots.size > 0 ||
      this.pendingSoloPlotReruns.size > 0 ||
      this.inFlightEnrich.size > 0
    ) {
      if (this.stopped) break;
      const timers = Array.from(this.pendingPlotTimers.entries());
      this.pendingPlotTimers.clear();
      for (const [, entry] of timers) {
        clearTimeout(entry.timer);
        const prevJob = this.inFlightPlots.get(entry.summary.sessionId);
        if (prevJob) {
          await prevJob.catch(() => undefined);
        }
        await this.synthesizeSessionPlots(entry.summary);
      }
      if (this.inFlightPlots.size === 0 && this.inFlightEnrich.size === 0) {
        if (this.pendingPlotTimers.size === 0 && this.pendingSoloPlotReruns.size === 0) break;
      }
      await Promise.allSettled([
        ...Array.from(this.inFlightPlots.values()),
        ...Array.from(this.inFlightEnrich.values()),
      ]);
    }
    while (this.inFlightSpineBackfill.size > 0 || this.spineBackfillQueue.length > 0) {
      if (this.stopped) break;
      this.pumpBookSpineBackfill();
      if (this.inFlightSpineBackfill.size === 0) break;
      await Promise.allSettled(Array.from(this.inFlightSpineBackfill.values()));
    }
  }

  // ── TMDB 凭证（强制 0600 存 credentials.json） ────────────────────────────

  async getTmdbKeyStatus(): Promise<{ configured: boolean }> {
    const creds = await loadCredentials(this.deps.dataDir);
    return { configured: Boolean(creds.tmdbApiKey?.trim()) };
  }

  async setTmdbApiKey(rawKey: string | null): Promise<{ configured: boolean }> {
    const creds = await loadCredentials(this.deps.dataDir);
    const trimmed = typeof rawKey === "string" ? rawKey.trim() : "";
    if (trimmed) {
      creds.tmdbApiKey = trimmed;
    } else {
      delete creds.tmdbApiKey;
    }
    await saveCredentials(this.deps.dataDir, creds);
    return { configured: Boolean(trimmed) };
  }

  private async readTmdbApiKey(): Promise<string | null> {
    const creds = await loadCredentials(this.deps.dataDir);
    return creds.tmdbApiKey?.trim() || null;
  }

  // ── OpenList 只读影视片库接入（Spec 12 §4.2） ────────────────────────────

  private async readOpenListCredentials(): Promise<{
    token: string | null;
    password: string | null;
  }> {
    const creds = await loadCredentials(this.deps.dataDir);
    return {
      token: creds.openlistToken?.trim() || null,
      password: creds.openlistPassword || null,
    };
  }

  async getOpenListConfigView(): Promise<
    HubOpenListConfig & { tokenConfigured: boolean; passwordConfigured: boolean }
  > {
    const cfg = this.getHubConfig().openlist;
    const creds = await this.readOpenListCredentials();
    return {
      ...cfg,
      tokenConfigured: Boolean(creds.token),
      passwordConfigured: Boolean(creds.password),
    };
  }

  private isSameOpenListCredentialScope(a: string, b: string): boolean {
    const scopeOf = (raw: string): string | null => {
      try {
        const u = new URL(validateOpenListBaseUrl(raw));
        const p = u.pathname.replace(/\/+$/, "");
        return `${u.origin}${p}`;
      } catch {
        return null;
      }
    };
    const sa = scopeOf(a);
    const sb = scopeOf(b);
    return sa !== null && sb !== null ? sa === sb : a.trim() === b.trim();
  }

  async updateOpenListConfig(patch: {
    enabled?: boolean;
    baseUrl?: string;
    rootPath?: string;
    authMode?: OpenListAuthMode;
    username?: string;
    timeoutMs?: number;
    token?: string | null;
    password?: string | null;
  }): Promise<HubOpenListConfig & { tokenConfigured: boolean; passwordConfigured: boolean }> {
    const run = async (): Promise<
      HubOpenListConfig & { tokenConfigured: boolean; passwordConfigured: boolean }
    > => {
      const prev = this.getHubConfig().openlist;
      const nextBaseUrl =
        patch.baseUrl !== undefined ? validateOpenListBaseUrl(patch.baseUrl) : prev.baseUrl;
      const nextRootPath =
        patch.rootPath !== undefined
          ? normalizeOpenListPath(patch.rootPath, "/")
          : prev.rootPath;
      const nextAuthMode: OpenListAuthMode =
        patch.authMode === "guest" || patch.authMode === "token" || patch.authMode === "password"
          ? patch.authMode
          : prev.authMode;
      const nextUsername =
        patch.username !== undefined ? patch.username.trim() : prev.username;
      const nextTimeoutMs =
        typeof patch.timeoutMs === "number" && Number.isFinite(patch.timeoutMs)
          ? Math.max(2000, Math.min(30_000, Math.floor(patch.timeoutMs)))
          : prev.timeoutMs;
      const nextEnabled = typeof patch.enabled === "boolean" ? patch.enabled : prev.enabled;

      const nextCfg: HubOpenListConfig = {
        enabled: nextEnabled,
        baseUrl: nextBaseUrl,
        rootPath: nextRootPath,
        authMode: nextAuthMode,
        username: nextUsername,
        timeoutMs: nextTimeoutMs,
      };

      const scopeChanged = !this.isSameOpenListCredentialScope(nextBaseUrl, prev.baseUrl);
      const usernameChanged = nextUsername !== prev.username;
      const shouldClearToken = scopeChanged && patch.token === undefined;
      const shouldClearPassword = (scopeChanged || usernameChanged) && patch.password === undefined;

      const persistCfg = async (targetCfg: HubOpenListConfig): Promise<void> => {
        if (this.deps.saveOpenListConfig) {
          await this.deps.saveOpenListConfig(targetCfg);
        } else {
          const currentFull = this.deps.getConfig();
          const nextHub = mergeHubConfig(currentFull.hub, { openlist: targetCfg });
          await saveConfig(this.deps.dataDir, { ...currentFull, hub: nextHub });
          currentFull.hub = nextHub;
        }
      };

      // 先落盘非敏感配置再写 0600 凭证；跨 origin/子路径或改用户名时自动清理旧凭证防外泄，写失败则回滚配置
      await persistCfg(nextCfg);
      if (
        patch.token !== undefined ||
        patch.password !== undefined ||
        shouldClearToken ||
        shouldClearPassword
      ) {
        try {
          const creds = await loadCredentials(this.deps.dataDir);
          let changed = false;
          if (patch.token !== undefined) {
            const trimmed = typeof patch.token === "string" ? patch.token.trim() : "";
            if (trimmed) creds.openlistToken = trimmed;
            else delete creds.openlistToken;
            changed = true;
          } else if (shouldClearToken && creds.openlistToken !== undefined) {
            delete creds.openlistToken;
            changed = true;
          }
          if (patch.password !== undefined) {
            if (typeof patch.password === "string" && patch.password.length > 0) {
              creds.openlistPassword = patch.password;
            } else {
              delete creds.openlistPassword;
            }
            changed = true;
          } else if (shouldClearPassword && creds.openlistPassword !== undefined) {
            delete creds.openlistPassword;
            changed = true;
          }
          if (changed) {
            await saveCredentials(this.deps.dataDir, creds);
          }
        } catch (err) {
          try {
            await persistCfg(prev);
          } catch {
            // best-effort rollback
          }
          throw err;
        }
      }

      this.openlistClient.clearCache();
      const creds = await this.readOpenListCredentials();
      return {
        ...nextCfg,
        tokenConfigured: Boolean(creds.token),
        passwordConfigured: Boolean(creds.password),
      };
    };

    const prevLock = this.openlistConfigLock;
    let releaseLock!: () => void;
    this.openlistConfigLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    await prevLock;
    try {
      return await run();
    } finally {
      releaseLock();
    }
  }

  async testOpenListConnection(
    draft?: {
      baseUrl?: string;
      rootPath?: string;
      authMode?: OpenListAuthMode;
      username?: string;
      timeoutMs?: number;
      token?: string | null;
      password?: string | null;
    },
    signal?: AbortSignal,
  ): Promise<{ ok: true; rootPath: string; userBasePath: string; itemCount: number }> {
    const saved = this.getHubConfig().openlist;
    const savedCreds = await this.readOpenListCredentials();
    const effectiveCfg: HubOpenListConfig = {
      enabled: true,
      baseUrl:
        draft?.baseUrl !== undefined ? validateOpenListBaseUrl(draft.baseUrl) : saved.baseUrl,
      rootPath:
        draft?.rootPath !== undefined
          ? normalizeOpenListPath(draft.rootPath, "/")
          : saved.rootPath,
      authMode:
        draft?.authMode === "guest" || draft?.authMode === "token" || draft?.authMode === "password"
          ? draft.authMode
          : saved.authMode,
      username: draft?.username !== undefined ? draft.username.trim() : saved.username,
      timeoutMs:
        typeof draft?.timeoutMs === "number" && Number.isFinite(draft.timeoutMs)
          ? Math.max(2000, Math.min(30_000, Math.floor(draft.timeoutMs)))
          : saved.timeoutMs,
    };
    const sameOrigin = this.isSameOpenListCredentialScope(effectiveCfg.baseUrl, saved.baseUrl);
    const sameUsername = effectiveCfg.username === saved.username;
    const effectiveCreds = {
      token:
        draft?.token !== undefined
          ? typeof draft.token === "string" && draft.token.trim()
            ? draft.token.trim()
            : null
          : sameOrigin
            ? savedCreds.token
            : null,
      password:
        draft?.password !== undefined
          ? typeof draft.password === "string" && draft.password.length > 0
            ? draft.password
            : null
          : sameOrigin && sameUsername
            ? savedCreds.password
            : null,
    };
    // 测试连接使用独立临时客户端，避免污染线上缓存
    const tester = new OpenListClient();
    return tester.testConnection({
      config: effectiveCfg,
      credentials: effectiveCreds,
      fetchImpl: this.deps.fetchImpl,
      signal,
    });
  }

  private buildOpenListLinkIndex(): Map<string, { id: string; title: string }> {
    const rows = this.deps.db
      .query("SELECT * FROM hub_items WHERE kind = 'screen'")
      .all() as HubItemRow[];
    const map = new Map<string, { id: string; title: string }>();
    for (const row of rows) {
      const item = mapItemRow(row);
      const ws = item.meta.watchSource;
      if (ws?.kind === "openlist" && ws.openlistPath) {
        try {
          map.set(normalizeOpenListPath(ws.openlistPath), { id: item.id, title: item.title });
        } catch {
          // ignore malformed historical path
        }
      }
    }
    return map;
  }

  private async requireEnabledOpenListContext(signal?: AbortSignal) {
    const cfg = this.getHubConfig().openlist;
    if (!cfg.enabled) {
      throw new HubError("OPENLIST_DISABLED", "尚未启用 OpenList 片库，请先在影院片库设置中开启并测试连接", 400);
    }
    const creds = await this.readOpenListCredentials();
    return {
      config: cfg,
      credentials: creds,
      fetchImpl: this.deps.fetchImpl,
      signal,
    };
  }

  async browseOpenList(
    rawPath?: string | null,
    opts?: { refresh?: boolean; signal?: AbortSignal },
  ): Promise<{
    path: string;
    rootPath: string;
    entries: OpenListBrowseEntry[];
  }> {
    const ctx = await this.requireEnabledOpenListContext(opts?.signal);
    const rootPath = normalizeOpenListPath(ctx.config.rootPath, "/");
    const targetPath = rawPath?.trim() ? ensurePathWithinRoot(rawPath, rootPath) : rootPath;
    const listed = await this.openlistClient.listDir(ctx, targetPath, {
      refresh: opts?.refresh === true,
    });
    const linkIndex = this.buildOpenListLinkIndex();

    const entries: OpenListBrowseEntry[] = [];
    for (const raw of listed.entries) {
      const isDir = raw.is_dir === true;
      const isVideo = !isDir && isVideoFileName(raw.name, raw.type);
      if (!isDir && !isVideo) continue;
      const fullPath = joinOpenListPath(listed.path, raw.name);
      const linked = linkIndex.get(fullPath);
      const parsed = parseMediaFromFullPath(fullPath, isDir, rootPath);
      entries.push({
        name: raw.name,
        path: fullPath,
        isDir,
        isVideo,
        size: typeof raw.size === "number" && Number.isFinite(raw.size) ? raw.size : 0,
        modified: typeof raw.modified === "string" && raw.modified.trim() ? raw.modified.trim() : null,
        hasSubtitle: isVideo ? findMatchingSubtitle(raw.name, listed.entries) !== null : false,
        parsed,
        linkedItemId: linked?.id ?? null,
        linkedItemTitle: linked?.title ?? null,
      });
    }

    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true, sensitivity: "base" });
    });

    return {
      path: listed.path,
      rootPath,
      entries,
    };
  }

  private findExistingScreenForOpenListImport(opts: {
    candidateTitles: string[];
    resolvedTmdb: { tmdbId: number; mediaType: "movie" | "tv"; year?: number | null } | null;
    yearHint?: number | null;
  }): HubItemRecord | null {
    // 1. 优先按 TMDB 唯一 external_ref 精确匹配（零误合并）
    if (opts.resolvedTmdb) {
      const ref = `tmdb:${opts.resolvedTmdb.mediaType}/${Math.floor(opts.resolvedTmdb.tmdbId)}`;
      const byRef = this.findItemByExternalRef("screen", ref);
      if (byRef) return byRef;
    }

    // 2. 兜底按标题/别名归一化匹配（仅在无 TMDB ID 冲突且年份不冲突时自动并入）
    const effectiveYear =
      typeof opts.yearHint === "number" && Number.isFinite(opts.yearHint)
        ? Math.floor(opts.yearHint)
        : typeof opts.resolvedTmdb?.year === "number" && Number.isFinite(opts.resolvedTmdb.year)
          ? Math.floor(opts.resolvedTmdb.year)
          : null;
    for (const rawTitle of opts.candidateTitles) {
      const clean = rawTitle.trim();
      if (!clean || isPlaceholderCinemaTitle(clean)) continue;
      const candidate = this.findItemByTitle("screen", clean);
      if (!candidate) continue;

      const extMatch =
        candidate.externalRef && /^tmdb:(movie|tv)\/(\d+)$/.exec(candidate.externalRef.trim());
      const boundTmdbId =
        typeof candidate.meta.tmdbId === "number" && Number.isFinite(candidate.meta.tmdbId)
          ? Math.floor(candidate.meta.tmdbId)
          : extMatch
            ? Number.parseInt(extMatch[2]!, 10)
            : null;
      const boundMediaType =
        candidate.meta.mediaType === "movie" || candidate.meta.mediaType === "tv"
          ? candidate.meta.mediaType
          : extMatch
            ? (extMatch[1] as "movie" | "tv")
            : null;
      if (opts.resolvedTmdb && boundTmdbId !== null) {
        if (
          boundTmdbId !== Math.floor(opts.resolvedTmdb.tmdbId) ||
          (boundMediaType !== null && boundMediaType !== opts.resolvedTmdb.mediaType)
        ) {
          continue;
        }
      }
      if (
        effectiveYear !== null &&
        typeof candidate.year === "number" &&
        Number.isFinite(candidate.year) &&
        Math.abs(candidate.year - effectiveYear) > 1
      ) {
        continue;
      }
      return candidate;
    }
    return null;
  }

  private async importSingleOpenListEntry(
    opts: {
      path: string;
      isDir: boolean;
      status?: HubParticipantStatus;
      tmdbId?: number;
      mediaType?: "movie" | "tv";
      title?: string;
      year?: number;
      replaceWatchSource?: boolean;
      skipEnrich?: boolean;
      stopOnTmdbRateLimit?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<
    | { outcome: "imported"; summary: HubItemSummary; rateLimitMessage?: string }
    | {
        outcome: "merged";
        summary: HubItemSummary;
        replacedWatchSource: boolean;
        rateLimitMessage?: string;
      }
    | {
        outcome: "skipped";
        summary: HubItemSummary;
        reason: "same_path" | "watch_source_conflict";
        existingWatchSource?: HubWatchSource | null;
        rateLimitMessage?: string;
      }
  > {
    const cfg = this.getHubConfig().openlist;
    const safePath = ensurePathWithinRoot(opts.path, cfg.rootPath);
    while (true) {
      const inFlight = this.inFlightOpenListImports.get(safePath);
      if (!inFlight) break;
      const first = await inFlight;
      // 若后发请求明确要求覆盖片源而前一个任务因冲突跳过，放行继续执行覆盖逻辑
      if (
        opts.replaceWatchSource === true &&
        first.outcome === "skipped" &&
        first.reason === "watch_source_conflict"
      ) {
        continue;
      }
      return {
        outcome: "skipped",
        summary: first.summary,
        reason: first.outcome === "skipped" ? first.reason : "same_path",
        existingWatchSource:
          first.outcome === "skipped" && first.existingWatchSource !== undefined
            ? first.existingWatchSource
            : (first.summary.item.meta.watchSource ?? null),
        ...(first.rateLimitMessage ? { rateLimitMessage: first.rateLimitMessage } : {}),
      };
    }
    const job = this.runImportSingleOpenListEntry(safePath, opts, signal);
    this.inFlightOpenListImports.set(safePath, job);
    try {
      return await job;
    } finally {
      if (this.inFlightOpenListImports.get(safePath) === job) {
        this.inFlightOpenListImports.delete(safePath);
      }
    }
  }

  private async runImportSingleOpenListEntry(
    safePath: string,
    opts: {
      path: string;
      isDir: boolean;
      status?: HubParticipantStatus;
      tmdbId?: number;
      mediaType?: "movie" | "tv";
      title?: string;
      year?: number;
      replaceWatchSource?: boolean;
      skipEnrich?: boolean;
      stopOnTmdbRateLimit?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<
    | { outcome: "imported"; summary: HubItemSummary; rateLimitMessage?: string }
    | {
        outcome: "merged";
        summary: HubItemSummary;
        replacedWatchSource: boolean;
        rateLimitMessage?: string;
      }
    | {
        outcome: "skipped";
        summary: HubItemSummary;
        reason: "same_path" | "watch_source_conflict";
        existingWatchSource?: HubWatchSource | null;
        rateLimitMessage?: string;
      }
  > {
    const linkIndex = this.buildOpenListLinkIndex();
    const existingLink = linkIndex.get(safePath);
    if (existingLink) {
      const summary = this.getItemSummary(existingLink.id);
      if (summary) {
        return {
          outcome: "skipped",
          summary,
          reason: "same_path",
          existingWatchSource: summary.item.meta.watchSource ?? null,
        };
      }
    }

    const cfg = this.getHubConfig().openlist;
    const baseName = basenameOpenListPath(safePath);
    const parsed = parseMediaFromFullPath(safePath, opts.isDir, cfg.rootPath);
    const finalTitle = opts.title?.trim() || parsed.title || baseName;
    // 保留 openlist.ts 对蓝光原盘/剧场版等单部电影目录的推断，不再无脑用 isDir 强覆盖为 tv
    const explicitMediaType = opts.mediaType ?? parsed.mediaType;
    const directTmdbId = opts.tmdbId ?? parsed.tmdbId ?? undefined;
    const yearHint = typeof opts.year === "number" ? opts.year : parsed.year;
    const altTitles = [...(parsed.altTitle ? [parsed.altTitle] : [])];
    let rateLimitMessage: string | undefined;

    // 导入前先预解析 TMDB 候选，命中已有片单条目时直接挂片源，避免“先建卡再刮削”产生重复条目
    let resolvedTmdb: { tmdbId: number; mediaType: "movie" | "tv"; year?: number | null } | null =
      directTmdbId
        ? { tmdbId: Math.floor(directTmdbId), mediaType: explicitMediaType, year: yearHint ?? null }
        : null;
    if (!resolvedTmdb && !opts.skipEnrich) {
      try {
        const apiKey = await this.readTmdbApiKey();
        if (apiKey && !signal?.aborted) {
          const titleHint = extractTitleAndYearHint(finalTitle);
          const searchQuery = stripLeadingReleaseNoise(titleHint.title || finalTitle);
          const effectiveYear = titleHint.year ?? yearHint ?? null;
          const candidates = await searchTmdbSmart(
            searchQuery,
            {
              apiKey,
              config: this.getHubConfig().tmdb,
              fetchImpl: this.deps.fetchImpl,
              signal,
            },
            {
              mediaType: explicitMediaType,
              ...(effectiveYear !== null ? { year: effectiveYear } : {}),
              ...(altTitles.length > 0 ? { altTitles } : {}),
            },
          );
          const best = pickBestTmdbCandidate(searchQuery, candidates, effectiveYear, altTitles);
          if (best) {
            resolvedTmdb = {
              tmdbId: best.tmdbId,
              mediaType: best.mediaType,
              year: best.year,
            };
          }
        }
      } catch (err) {
        if (signal?.aborted && opts.stopOnTmdbRateLimit) throw err;
        if (isTmdbRateLimitError(err)) {
          // 批量导入遇 TMDB 限流直接抛出，避免继续建出一批未刮削空壳卡片
          if (opts.stopOnTmdbRateLimit) throw err;
          rateLimitMessage = err.message;
        }
        // TMDB 预检失败不阻断建档与片源挂载，仍继续走本地标题查重
      }
    }

    const rawStemAlias = opts.isDir ? baseName : baseName.replace(/\.[^.]+$/, "");
    const ws: HubWatchSource = {
      kind: "openlist",
      appName: "IINA",
      bundleId: "com.colliderli.iina",
      openlistPath: safePath,
      openlistIsDir: opts.isDir,
      updatedAt: this.deps.clock.now(),
      userEdited: true,
      appEdited: true,
    };

    const existingTarget = this.findExistingScreenForOpenListImport({
      candidateTitles: [finalTitle, parsed.title, ...(parsed.altTitle ? [parsed.altTitle] : [])],
      resolvedTmdb,
      yearHint,
    });
    if (existingTarget) {
      const existingWs = existingTarget.meta.watchSource;
      let isSameOpenListPath = false;
      if (existingWs?.kind === "openlist" && existingWs.openlistPath) {
        try {
          isSameOpenListPath = normalizeOpenListPath(existingWs.openlistPath) === safePath;
        } catch {
          isSameOpenListPath = false;
        }
      }
      // 仅当旧卡已有不同 openlistPath 或原生视频 App 锚点时视为片源冲突；仅手填网页兜底链接时无损挂上 OpenList
      const hasConflictWs =
        Boolean(existingWs) &&
        !isSameOpenListPath &&
        (existingWs!.kind === "openlist" ||
          existingWs!.kind === "app" ||
          Boolean(existingWs!.bundleId?.trim()) ||
          Boolean(existingWs!.appName?.trim()));
      if (hasConflictWs && opts.replaceWatchSource !== true) {
        const conflictSummary = this.getItemSummary(existingTarget.id);
        if (conflictSummary) {
          return {
            outcome: "skipped",
            summary: conflictSummary,
            reason: "watch_source_conflict",
            existingWatchSource: existingWs ?? null,
          };
        }
      }

      const mergedWs: HubWatchSource = {
        ...ws,
        ...(existingWs?.url ? { url: existingWs.url } : {}),
        ...(isSameOpenListPath && existingWs?.openlistLastFile
          ? { openlistLastFile: existingWs.openlistLastFile }
          : {}),
        urlEdited: existingWs?.urlEdited === true,
      };
      const mergedAliases = this.mergeSourceAliases(
        existingTarget.meta.sourceAliases,
        [rawStemAlias, parsed.title, ...(parsed.altTitle ? [parsed.altTitle] : [])],
        existingTarget.title,
      );
      const nextMeta: HubScreenMeta = {
        ...existingTarget.meta,
        ...(existingTarget.meta.mediaType ? {} : { mediaType: resolvedTmdb?.mediaType ?? explicitMediaType }),
        ...(mergedAliases.length > 0 ? { sourceAliases: mergedAliases } : {}),
        watchSource: mergedWs,
      };
      const nowMs = this.deps.clock.now();
      this.deps.db
        .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(nextMeta), nowMs, existingTarget.id);
      this.deps.onUpdated?.(existingTarget.id);

      // 旧卡尚未刮削完成时补拉 TMDB 详情（尊重用户手改 lockedFields，不覆盖双人状态）
      if (!opts.skipEnrich && !rateLimitMessage && existingTarget.enrichStatus !== "done" && resolvedTmdb) {
        try {
          await this.enrichItem(existingTarget.id, {
            tmdbId: resolvedTmdb.tmdbId,
            mediaType: resolvedTmdb.mediaType,
            signal,
            onError: (err) => {
              if (isTmdbRateLimitError(err)) {
                rateLimitMessage = err.message;
              }
            },
          });
        } catch {
          // 补全失败不影响已挂载的片源
        }
      }
      const refreshedExisting = this.getItemSummary(existingTarget.id);
      if (refreshedExisting) {
        return {
          outcome: "merged",
          summary: refreshedExisting,
          replacedWatchSource: hasConflictWs && opts.replaceWatchSource === true,
          ...(rateLimitMessage ? { rateLimitMessage } : {}),
        };
      }
    }

    // 不提前锁死自动推测的年份/标题，仅将解析年份与备选标题作为临时 hint 透传 TMDB 智能检索
    const created = this.createItem({
      kind: "screen",
      title: finalTitle,
      ...(typeof opts.year === "number" ? { year: opts.year } : {}),
      createdBy: "user",
      status: opts.status ?? "want",
      mediaType: resolvedTmdb?.mediaType ?? explicitMediaType,
      ...(directTmdbId ? { tmdbId: directTmdbId } : {}),
      autoEnrich: false,
    });

    const existingItem = this.getItemById(created.item.id)!;
    const mergedAliases = this.mergeSourceAliases(
      existingItem.meta.sourceAliases,
      [rawStemAlias, parsed.title, ...(parsed.altTitle ? [parsed.altTitle] : [])],
      finalTitle,
    );
    const nextMeta: HubScreenMeta = {
      ...existingItem.meta,
      mediaType: resolvedTmdb?.mediaType ?? explicitMediaType,
      ...(mergedAliases.length > 0 ? { sourceAliases: mergedAliases } : {}),
      watchSource: ws,
    };
    const nowMs = this.deps.clock.now();
    this.deps.db
      .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextMeta), nowMs, created.item.id);
    this.deps.onUpdated?.(created.item.id);

    if (!opts.skipEnrich && !rateLimitMessage) {
      try {
        await this.enrichItem(created.item.id, {
          ...(resolvedTmdb
            ? { tmdbId: resolvedTmdb.tmdbId, mediaType: resolvedTmdb.mediaType }
            : { searchMediaType: explicitMediaType, ...(yearHint ? { yearHint } : {}), ...(altTitles.length > 0 ? { altTitles } : {}) }),
          signal,
          onError: (err) => {
            if (isTmdbRateLimitError(err)) {
              rateLimitMessage = err.message;
            }
          },
        });
      } catch {
        // TMDB 刮削失败不阻断已建档的片单与 IINA 播放源
      }
    } else if (!opts.skipEnrich && rateLimitMessage) {
      // 预检阶段即因 TMDB 429 跳过补全时，显式标为 failed 以便详情页展示准确状态与提示
      this.setEnrichStatus(created.item.id, "failed");
    }

    const refreshed = this.getItemSummary(created.item.id) ?? created;
    return {
      outcome: "imported",
      summary: refreshed,
      ...(rateLimitMessage ? { rateLimitMessage } : {}),
    };
  }

  async importFromOpenList(
    input:
      | {
          mode?: "single";
          path: string;
          isDir?: boolean;
          status?: HubParticipantStatus;
          tmdbId?: number;
          mediaType?: "movie" | "tv";
          title?: string;
          year?: number;
          replaceWatchSource?: boolean;
        }
      | {
          mode: "directory";
          dirPath: string;
          status?: HubParticipantStatus;
          throttleMs?: number;
          maxItems?: number;
          skipPaths?: string[];
        },
    signal?: AbortSignal,
  ): Promise<{
    imported: HubItemSummary[];
    merged: Array<{ path: string; item: HubItemSummary; replacedWatchSource: boolean }>;
    skipped: Array<{
      path: string;
      itemId: string;
      title: string;
      reason: "same_path" | "watch_source_conflict";
      existingWatchSource?: HubWatchSource | null;
    }>;
    errors: Array<{ path: string; error: string }>;
    totalCandidates?: number;
    alreadyImportedCount?: number;
    remainingCount?: number;
    stoppedReason?: "max_items" | "rate_limited" | "aborted" | null;
    rateLimited?: boolean;
    rateLimitMessage?: string | null;
  }> {
    const ctx = await this.requireEnabledOpenListContext(signal);

    if (input.mode === "directory") {
      const safeDir = ensurePathWithinRoot(input.dirPath, ctx.config.rootPath);
      const listed = await this.openlistClient.listDir(ctx, safeDir, { refresh: false });
      const candidates = listed.entries
        .filter((e) => e.is_dir === true || isVideoFileName(e.name, e.type))
        .sort((a, b) => {
          const aDir = a.is_dir === true;
          const bDir = b.is_dir === true;
          if (aDir !== bDir) return aDir ? -1 : 1;
          return a.name.localeCompare(b.name, "zh-Hans-CN", {
            numeric: true,
            sensitivity: "base",
          });
        });

      // 在切片前先过滤已绑定 openlistPath 的条目与本轮续导跳过路径（如已报片源冲突的条目），确保连续点击「导入本目录」不会卡死
      const linkIndex = this.buildOpenListLinkIndex();
      const skipPathSet = new Set<string>();
      for (const rawSkip of (input.skipPaths ?? []).slice(0, 500)) {
        if (typeof rawSkip !== "string" || !rawSkip.trim()) continue;
        try {
          skipPathSet.add(ensurePathWithinRoot(rawSkip, ctx.config.rootPath));
        } catch {
          // 忽略越界或畸形的跳过路径
        }
      }
      const pendingCandidates: typeof candidates = [];
      let alreadyImportedCount = 0;
      for (const entry of candidates) {
        const fullPath = joinOpenListPath(listed.path, entry.name);
        if (linkIndex.has(fullPath)) {
          alreadyImportedCount += 1;
          continue;
        }
        if (skipPathSet.has(fullPath)) {
          continue;
        }
        pendingCandidates.push(entry);
      }

      const maxItems = Math.max(1, Math.min(50, Math.floor(input.maxItems ?? 30)));
      const throttleMs = Math.max(0, Math.min(2000, Math.floor(input.throttleMs ?? 350)));
      const batch = pendingCandidates.slice(0, maxItems);
      const imported: HubItemSummary[] = [];
      const merged: Array<{ path: string; item: HubItemSummary; replacedWatchSource: boolean }> = [];
      const skipped: Array<{
        path: string;
        itemId: string;
        title: string;
        reason: "same_path" | "watch_source_conflict";
        existingWatchSource?: HubWatchSource | null;
      }> = [];
      const errors: Array<{ path: string; error: string }> = [];
      let processedCount = 0;
      let stoppedReason: "max_items" | "rate_limited" | "aborted" | null = null;
      let rateLimited = false;
      let rateLimitMessage: string | null = null;

      for (const [idx, entry] of batch.entries()) {
        if (signal?.aborted) {
          stoppedReason = "aborted";
          break;
        }
        const fullPath = joinOpenListPath(listed.path, entry.name);
        try {
          const res = await this.importSingleOpenListEntry(
            {
              path: fullPath,
              isDir: entry.is_dir === true,
              status: input.status,
              stopOnTmdbRateLimit: true,
            },
            signal,
          );
          processedCount += 1;
          if (res.outcome === "skipped") {
            skipped.push({
              path: fullPath,
              itemId: res.summary.item.id,
              title: res.summary.item.title,
              reason: res.reason,
              ...(res.existingWatchSource ? { existingWatchSource: res.existingWatchSource } : {}),
            });
          } else if (res.outcome === "merged") {
            merged.push({
              path: fullPath,
              item: res.summary,
              replacedWatchSource: res.replacedWatchSource,
            });
            if (res.rateLimitMessage) {
              rateLimited = true;
              stoppedReason = "rate_limited";
              rateLimitMessage = `${res.rateLimitMessage}；已提前暂停本批导入（已挂载片源但刮削失败的条目可在详情页重试补全）`;
              break;
            }
          } else {
            imported.push(res.summary);
            if (res.rateLimitMessage) {
              rateLimited = true;
              stoppedReason = "rate_limited";
              rateLimitMessage = `${res.rateLimitMessage}；已提前暂停本批导入（已入库但刮削失败的条目可在详情页重试补全）`;
              break;
            }
          }
        } catch (err) {
          if (signal?.aborted) {
            stoppedReason = "aborted";
            break;
          }
          const msg = err instanceof Error ? err.message : String(err);
          errors.push({ path: fullPath, error: msg });
          if (
            (err instanceof HubError && err.code === "OPENLIST_RATE_LIMITED") ||
            isTmdbRateLimitError(err)
          ) {
            rateLimited = true;
            stoppedReason = "rate_limited";
            rateLimitMessage = msg;
            break;
          }
          processedCount += 1;
        }
        // 温和节流，避免短时间密集访问触发 TMDB / 网盘风控
        if (throttleMs > 0 && idx + 1 < batch.length && !signal?.aborted) {
          await new Promise<void>((resolve) => {
            const onAbort = () => {
              clearTimeout(t);
              resolve();
            };
            const t = setTimeout(() => {
              signal?.removeEventListener("abort", onAbort);
              resolve();
            }, throttleMs);
            signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
      }
      const remainingCount = Math.max(0, pendingCandidates.length - processedCount);
      if (!stoppedReason && remainingCount > 0) {
        stoppedReason = "max_items";
      }
      return {
        imported,
        merged,
        skipped,
        errors,
        totalCandidates: candidates.length,
        alreadyImportedCount,
        remainingCount,
        stoppedReason,
        rateLimited,
        rateLimitMessage,
      };
    }

    const safePath = ensurePathWithinRoot(input.path, ctx.config.rootPath);
    let isDir = input.isDir;
    if (isDir === undefined) {
      const info = await this.openlistClient.getFile(ctx, safePath);
      isDir = info.is_dir === true;
    }
    const res = await this.importSingleOpenListEntry(
      {
        path: safePath,
        isDir,
        status: input.status,
        tmdbId: input.tmdbId,
        mediaType: input.mediaType,
        title: input.title,
        year: input.year,
        replaceWatchSource: input.replaceWatchSource,
      },
      signal,
    );
    if (res.outcome === "skipped") {
      return {
        imported: [],
        merged: [],
        skipped: [
          {
            path: safePath,
            itemId: res.summary.item.id,
            title: res.summary.item.title,
            reason: res.reason,
            ...(res.existingWatchSource ? { existingWatchSource: res.existingWatchSource } : {}),
          },
        ],
        errors: [],
        ...(res.rateLimitMessage
          ? { rateLimited: true, rateLimitMessage: res.rateLimitMessage }
          : {}),
      };
    }
    if (res.outcome === "merged") {
      return {
        imported: [],
        merged: [
          {
            path: safePath,
            item: res.summary,
            replacedWatchSource: res.replacedWatchSource,
          },
        ],
        skipped: [],
        errors: [],
        ...(res.rateLimitMessage
          ? { rateLimited: true, rateLimitMessage: res.rateLimitMessage }
          : {}),
      };
    }
    return {
      imported: [res.summary],
      merged: [],
      skipped: [],
      errors: [],
      ...(res.rateLimitMessage
        ? { rateLimited: true, rateLimitMessage: res.rateLimitMessage }
        : {}),
    };
  }

  async resolveOpenListPlayback(
    input: {
      itemId?: string;
      path?: string;
      isDir?: boolean;
      episodePath?: string;
      season?: number;
      episode?: number;
      recordLastFile?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<OpenListResolvedPlayback & { itemId?: string; title?: string }> {
    const ctx = await this.requireEnabledOpenListContext(signal);
    let sourcePath = input.path?.trim() || "";
    let isDir = input.isDir;
    const explicitEpisode = input.episode !== undefined;
    let preferredSeason = input.season ?? null;
    let preferredEpisode = input.episode ?? null;
    let lastPlayedFile: string | null = null;
    let boundItem: HubItemRecord | null = null;

    if (input.itemId?.trim()) {
      boundItem = this.getItemById(input.itemId.trim());
      if (!boundItem) {
        throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
      }
      const ws = boundItem.meta.watchSource;
      if (!ws || ws.kind !== "openlist" || !ws.openlistPath) {
        throw new HubError("OPENLIST_NOT_BOUND", "该作品尚未绑定 OpenList 片源", 400);
      }
      sourcePath = ws.openlistPath;
      isDir = ws.openlistIsDir === true;
      lastPlayedFile = ws.openlistLastFile ?? null;
      if (!input.episodePath && preferredEpisode === null) {
        const userPart = this.getParticipant(boundItem.id, "user");
        if (userPart && userPart.progressValue > 0) {
          const decodedSeason = Math.floor(userPart.progressValue / 1_000_000);
          const decodedEp = Math.floor((userPart.progressValue % 1_000_000) / 10_000);
          if (decodedEp > 0) {
            preferredSeason = decodedSeason > 0 ? decodedSeason : null;
            preferredEpisode = decodedEp;
          }
        }
      }
    }

    if (!sourcePath) {
      throw new HubError("OPENLIST_PATH_REQUIRED", "请提供 itemId 或 OpenList 文件路径", 400);
    }

    const resolved = await this.openlistClient.resolvePlayback(ctx, {
      sourcePath,
      isDir,
      episodePath: input.episodePath,
      preferredSeason,
      preferredEpisode,
      lastPlayedFile,
      // 未显式指定集数时优先续播用户上次用 IINA 实际打开的集，避免「仅播放第 5 集」下次又退回第 2 集
      preferLastPlayed: !explicitEpisode,
    });

    const shouldRecord = input.recordLastFile !== false;
    if (shouldRecord && boundItem && resolved.isDirSource) {
      // 重读最新行并局部更新 watchSource.openlistLastFile，避免并发覆盖且不打乱架子 updated_at 排序
      const latest = this.getItemById(boundItem.id);
      const latestWs = latest?.meta.watchSource;
      if (
        latest &&
        latestWs?.kind === "openlist" &&
        latestWs.openlistPath === sourcePath &&
        latestWs.openlistLastFile !== resolved.filePath
      ) {
        const nowMs = this.deps.clock.now();
        const nextMeta: HubScreenMeta = {
          ...latest.meta,
          watchSource: {
            ...latestWs,
            openlistLastFile: resolved.filePath,
            updatedAt: nowMs,
          },
        };
        this.deps.db
          .query("UPDATE hub_items SET meta_json = ? WHERE id = ?")
          .run(JSON.stringify(nextMeta), latest.id);
      }
    }

    return {
      ...resolved,
      ...(boundItem ? { itemId: boundItem.id, title: boundItem.title } : {}),
    };
  }

  async searchTmdb(query: string, signal?: AbortSignal): Promise<TmdbSearchCandidate[]> {
    const apiKey = await this.readTmdbApiKey();
    if (!apiKey) {
      throw new HubError("TMDB_KEY_NOT_CONFIGURED", "尚未配置 TMDB API Key", 400);
    }
    const q = query.trim();
    if (!q) return [];
    try {
      return await searchTmdbMulti(q, {
        apiKey,
        config: this.getHubConfig().tmdb,
        fetchImpl: this.deps.fetchImpl,
        signal,
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = redactSecrets(
        rawMsg.replace(/([?&]api_key=)[^&\s]+/gi, "$1[REDACTED]"),
      ).text;
      throw new HubError("TMDB_SEARCH_FAILED", `TMDB 搜索失败：${safeMsg}`, 502);
    }
  }

  // ── 未看更新提醒（Psyber 新写批注/感想/收歌/添曲，用户点开详情自动消标） ──

  private static readonly HUB_UNSEEN_CURSOR = "hub:user_unseen";

  private readUnseenMap(): Record<
    string,
    { updatedAt: number; reason: HubUnreadReason; noteUpdatedAt?: number }
  > {
    const row = this.deps.db
      .query("SELECT last_event_id FROM task_cursors WHERE task_key = ?")
      .get(HubService.HUB_UNSEEN_CURSOR) as { last_event_id: string } | null;
    if (!row?.last_event_id) return {};
    try {
      const parsed = JSON.parse(row.last_event_id) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: Record<
        string,
        { updatedAt: number; reason: HubUnreadReason; noteUpdatedAt?: number }
      > = {};
      for (const [id, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (!id.trim() || !v || typeof v !== "object" || Array.isArray(v)) continue;
        const rec = v as Record<string, unknown>;
        const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
        const rawReason = rec.reason;
        const reason: HubUnreadReason =
          rawReason === "note" || rawReason === "progress" || rawReason === "item" || rawReason === "track"
            ? rawReason
            : "note";
        const noteUpdatedAt =
          typeof rec.noteUpdatedAt === "number" && Number.isFinite(rec.noteUpdatedAt)
            ? rec.noteUpdatedAt
            : undefined;
        out[id] = {
          updatedAt,
          reason,
          ...(noteUpdatedAt !== undefined ? { noteUpdatedAt } : {}),
        };
      }
      return out;
    } catch {
      return {};
    }
  }

  private writeUnseenMap(
    map: Record<string, { updatedAt: number; reason: HubUnreadReason; noteUpdatedAt?: number }>,
  ): void {
    const entries = Object.entries(map)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, 200);
    const serialized = JSON.stringify(Object.fromEntries(entries));
    this.deps.db
      .query(
        `INSERT INTO task_cursors (task_key, last_event_id, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(task_key) DO UPDATE SET last_event_id = excluded.last_event_id, updated_at = excluded.updated_at`,
      )
      .run(HubService.HUB_UNSEEN_CURSOR, serialized, this.deps.clock.now());
  }

  /** 记录 Psyber 主动在架子上的新产出，供前端亮起轻量未看提醒 */
  markResidentUpdate(
    itemId: string,
    reason: HubUnreadReason,
    opts: { emit?: boolean } = {},
  ): void {
    const cleanId = itemId.trim();
    if (!cleanId) return;
    const map = this.readUnseenMap();
    const nowMs = this.deps.clock.now();
    const noteUpdatedAt = reason === "note" ? nowMs : map[cleanId]?.noteUpdatedAt;
    map[cleanId] = {
      updatedAt: nowMs,
      reason,
      ...(noteUpdatedAt !== undefined ? { noteUpdatedAt } : {}),
    };
    this.writeUnseenMap(map);
    if (opts.emit !== false) {
      this.deps.onUpdated?.(cleanId);
    }
  }

  /** 用户点开作品详情或删除作品后清除未看提醒；返回是否确实清掉了标记 */
  markUserSeen(itemId: string): boolean {
    const cleanId = itemId.trim();
    if (!cleanId) return false;
    const map = this.readUnseenMap();
    if (!(cleanId in map)) return false;
    delete map[cleanId];
    this.writeUnseenMap(map);
    this.deps.onUpdated?.(cleanId);
    return true;
  }

  /** 返回当前仍存在于 hub_items 且用户尚未点开的未看作品 ID 列表及按品类拆分的计数（自动清理已删除残留） */
  getUnseenSummary(): {
    itemIds: string[];
    bookUnseen: number;
    musicUnseen: number;
    screenUnseen: number;
  } {
    if (!this.isEnabled()) {
      return { itemIds: [], bookUnseen: 0, musicUnseen: 0, screenUnseen: 0 };
    }
    const map = this.readUnseenMap();
    const keys = Object.keys(map);
    if (keys.length === 0) {
      return { itemIds: [], bookUnseen: 0, musicUnseen: 0, screenUnseen: 0 };
    }
    const alive: string[] = [];
    let bookUnseen = 0;
    let musicUnseen = 0;
    let screenUnseen = 0;
    let pruned = false;
    for (const id of keys) {
      const row = this.deps.db.query("SELECT kind FROM hub_items WHERE id = ?").get(id) as {
        kind?: string;
      } | null;
      if (row) {
        alive.push(id);
        if (row.kind === "book") bookUnseen += 1;
        else if (row.kind === "music") musicUnseen += 1;
        else if (row.kind === "screen") screenUnseen += 1;
      } else {
        delete map[id];
        pruned = true;
      }
    }
    if (pruned) this.writeUnseenMap(map);
    alive.sort((a, b) => (map[b]?.updatedAt ?? 0) - (map[a]?.updatedAt ?? 0));
    return { itemIds: alive, bookUnseen, musicUnseen, screenUnseen };
  }

  /** 返回当前仍存在于 hub_items 且用户尚未点开的未看作品 ID 列表（自动清理已删除残留） */
  getUnseenItemIds(): string[] {
    return this.getUnseenSummary().itemIds;
  }

  // ── 作品总档 CRUD ────────────────────────────────────────────────────────

  getItemById(id: string): HubItemRecord | null {
    const row = this.deps.db.query("SELECT * FROM hub_items WHERE id = ?").get(id) as HubItemRow | null;
    return row ? mapItemRow(row) : null;
  }

  private mergeSourceAliases(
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

  findItemByTitle(kind: HubItemKind, title: string): HubItemRecord | null {
    const rawTrimmed = title.trim();
    const key = normalizeMatchKey(rawTrimmed);
    if (!key) return null;
    const directRow = this.deps.db
      .query("SELECT * FROM hub_items WHERE kind = ? AND match_key = ? ORDER BY updated_at DESC LIMIT 1")
      .get(kind, key) as HubItemRow | null;
    if (directRow) return mapItemRow(directRow);

    if (kind === "screen") {
      const cleaned = extractTitleAndYearHint(rawTrimmed).title;
      const cleanedKey = cleaned ? normalizeMatchKey(cleaned) : "";
      if (cleanedKey && cleanedKey !== key) {
        const cleanedRow = this.deps.db
          .query("SELECT * FROM hub_items WHERE kind = 'screen' AND match_key = ? ORDER BY updated_at DESC LIMIT 1")
          .get(cleanedKey) as HubItemRow | null;
        if (cleanedRow) return mapItemRow(cleanedRow);
      }
      const rows = this.deps.db
        .query("SELECT * FROM hub_items WHERE kind = 'screen' AND meta_json LIKE '%sourceAliases%' ORDER BY updated_at DESC LIMIT 200")
        .all() as HubItemRow[];
      for (const row of rows) {
        const item = mapItemRow(row);
        const aliases = Array.isArray(item.meta.sourceAliases) ? item.meta.sourceAliases : [];
        if (
          aliases.some((alias) => {
            if (typeof alias !== "string") return false;
            const ak = normalizeMatchKey(alias);
            return Boolean(ak && (ak === key || (cleanedKey && ak === cleanedKey)));
          })
        ) {
          return item;
        }
      }

      // 精确匹配 TMDB 原名/外文名/繁简副标题（跳过占位符与弱标题），覆盖如「饮食男女」vs「飲食男女」或外文原名文件名
      const subtitleRows = this.deps.db
        .query(
          `SELECT * FROM hub_items
           WHERE kind = 'screen'
             AND subtitle IS NOT NULL
             AND length(trim(subtitle)) > 0
           ORDER BY updated_at DESC`,
        )
        .all() as HubItemRow[];
      for (const row of subtitleRows) {
        const sub = (row.subtitle ?? "").trim();
        if (!sub || isPlaceholderCinemaTitle(sub) || isWeakParsedTitle(sub)) continue;
        const sk = normalizeMatchKey(sub);
        if (sk && (sk === key || (cleanedKey && sk === cleanedKey))) {
          return mapItemRow(row);
        }
      }

      // 反查已绑定 OpenList 片源的文件名（跳过剧集目录内可能为 01.mkv / S01E01.mkv 的 lastFile；电影目录的 lastFile 即正片文件名，纳入反查）
      const openListRows = this.deps.db
        .query(
          `SELECT * FROM hub_items
           WHERE kind = 'screen'
             AND json_extract(meta_json, '$.watchSource.kind') = 'openlist'
             AND length(trim(coalesce(json_extract(meta_json, '$.watchSource.openlistPath'), ''))) > 0
           ORDER BY updated_at DESC`,
        )
        .all() as HubItemRow[];
      for (const row of openListRows) {
        const item = mapItemRow(row);
        const ws = item.meta.watchSource;
        const isMovieDir = ws?.openlistIsDir === true && item.meta.mediaType === "movie";
        const candidatePaths = [
          ws?.openlistPath,
          ...(ws?.openlistIsDir === true && !isMovieDir ? [] : [ws?.openlistLastFile]),
        ].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
        const matched = candidatePaths.some((p) => {
          let base = "";
          try {
            base = basenameOpenListPath(p);
          } catch {
            base = p.split("/").pop() ?? "";
          }
          if (!base) return false;
          const cleanBase = extractTitleAndYearHint(base).title;
          if (!cleanBase || isPlaceholderCinemaTitle(cleanBase) || isWeakParsedTitle(cleanBase)) {
            return false;
          }
          const baseKey = normalizeMatchKey(cleanBase);
          return Boolean(baseKey && (baseKey === key || (cleanedKey && baseKey === cleanedKey)));
        });
        if (matched) return item;
      }
    }
    return null;
  }

  findItemByExternalRef(kind: HubItemKind, externalRef: string): HubItemRecord | null {
    const ref = externalRef.trim();
    if (!ref) return null;
    const row = this.deps.db
      .query("SELECT * FROM hub_items WHERE kind = ? AND external_ref = ? ORDER BY updated_at DESC LIMIT 1")
      .get(kind, ref) as HubItemRow | null;
    return row ? mapItemRow(row) : null;
  }

  listItems(opts: {
    kind?: HubItemKind | "all";
    status?: HubParticipantStatus;
    actor?: HubActor;
    query?: string;
    playableOnly?: boolean;
    limit?: number;
  } = {}): HubItemSummary[] {
    const kind = opts.playableOnly ? "screen" : (opts.kind ?? "screen");
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 100)));
    const qLower = opts.query?.trim().toLowerCase() ?? "";
    const hasPostFilter = Boolean(qLower || opts.actor || opts.status);
    const rows = opts.playableOnly
      ? (this.deps.db
          .query(
            `SELECT * FROM hub_items
             WHERE kind = 'screen'
               AND json_extract(meta_json, '$.watchSource.kind') = 'openlist'
               AND length(trim(coalesce(json_extract(meta_json, '$.watchSource.openlistPath'), ''))) > 0
             ORDER BY updated_at DESC`,
          )
          .all() as HubItemRow[])
      : kind === "all"
        ? hasPostFilter
          ? (this.deps.db
              .query("SELECT * FROM hub_items WHERE kind IN ('screen', 'music', 'book') ORDER BY updated_at DESC")
              .all() as HubItemRow[])
          : (this.deps.db
              .query("SELECT * FROM hub_items WHERE kind IN ('screen', 'music', 'book') ORDER BY updated_at DESC LIMIT ?")
              .all(limit) as HubItemRow[])
        : hasPostFilter
          ? (this.deps.db
              .query("SELECT * FROM hub_items WHERE kind = ? ORDER BY updated_at DESC")
              .all(kind) as HubItemRow[])
          : (this.deps.db
              .query("SELECT * FROM hub_items WHERE kind = ? ORDER BY updated_at DESC LIMIT ?")
              .all(kind, limit) as HubItemRow[]);

    const unseenMap = this.readUnseenMap();
    const out: HubItemSummary[] = [];

    for (const row of rows) {
      if (out.length >= limit) break;
      const item = mapItemRow(row);
      if (opts.playableOnly) {
        const ws = item.meta.watchSource;
        if (item.kind !== "screen" || ws?.kind !== "openlist" || !ws.openlistPath) continue;
      }
      if (qLower) {
        const albumHint = typeof item.meta.albumName === "string" ? item.meta.albumName : "";
        const haystack =
          `${item.title} ${item.subtitle ?? ""} ${item.creator ?? ""} ${albumHint} ${item.tags.join(" ")}`.toLowerCase();
        if (!haystack.includes(qLower)) continue;
      }

      const partRows = this.deps.db
        .query("SELECT * FROM hub_participants WHERE item_id = ?")
        .all(item.id) as HubParticipantRow[];
      let userPart: HubParticipantRecord | null = null;
      let residentPart: HubParticipantRecord | null = null;
      for (const p of partRows) {
        const mapped = mapParticipantRow(p);
        if (mapped.actor === "user") userPart = mapped;
        else if (mapped.actor === "resident") residentPart = mapped;
      }

      if (opts.actor && opts.status) {
        const target = opts.actor === "user" ? userPart : residentPart;
        if (!target || target.status !== opts.status) continue;
      } else if (opts.actor) {
        const target = opts.actor === "user" ? userPart : residentPart;
        if (!target) continue;
      } else if (opts.status) {
        if (userPart?.status !== opts.status && residentPart?.status !== opts.status) continue;
      }

      if (
        item.kind === "book" &&
        item.coverMediaHash &&
        item.meta.spineStyle?.version !== BOOK_SPINE_STYLE_VERSION
      ) {
        this.scheduleBookSpineBackfill(item.id, item.coverMediaHash);
      }

      const noteCountRow = this.deps.db
        .query("SELECT COUNT(*) AS cnt FROM hub_notes WHERE item_id = ?")
        .get(item.id) as { cnt: number } | null;
      const plotCountRow = this.deps.db
        .query("SELECT COUNT(*) AS cnt FROM hub_plot_entries WHERE item_id = ?")
        .get(item.id) as { cnt: number } | null;

      const unreadEntry = unseenMap[item.id];
      const hasUnreadNote =
        unreadEntry?.reason === "note" || typeof unreadEntry?.noteUpdatedAt === "number";
      const recentNoteHint = hasUnreadNote
        ? this.computeRecentNoteHintForUser(item, userPart)
        : null;
      out.push({
        item,
        participants: { user: userPart, resident: residentPart },
        noteCount: noteCountRow?.cnt ?? 0,
        plotCount: plotCountRow?.cnt ?? 0,
        ...(unreadEntry
          ? { hasUnreadUpdate: true, unreadReason: unreadEntry.reason }
          : {}),
        ...(recentNoteHint ? { recentNoteHint } : {}),
      });
    }
    return out;
  }

  createItem(input: {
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
  }): HubItemSummary {
    const kind = input.kind ?? "screen";
    if (kind !== "screen" && kind !== "music" && kind !== "book") {
      throw new HubError("UNSUPPORTED_KIND", `暂不支持品类：${String(kind)}`, 400);
    }

    const createdBy: HubActor = input.createdBy === "resident" ? "resident" : "user";

    if (kind === "music") {
      return this.createMusicItemInternal({ ...input, createdBy });
    }
    if (kind === "book") {
      return this.createBookItemInternal({ ...input, createdBy });
    }

    const title = (input.title ?? "").trim();
    if (!title) {
      throw new HubError("INVALID_TITLE", "作品标题不能为空", 400);
    }
    if (
      input.tmdbId !== undefined &&
      (!Number.isInteger(input.tmdbId) || input.tmdbId <= 0)
    ) {
      throw new HubError("INVALID_TMDB_ID", "tmdbId 须为正整数", 400);
    }
    const nowMs = this.deps.clock.now();
    const id = ulid(nowMs);
    const matchKey = normalizeMatchKey(title);

    // 显式手填的客观字段立即锁定，后续 TMDB 补全不会覆盖它们；仅传 title 时留空让 TMDB 填补
    const locked = new Set<string>();
    const subtitle = typeof input.subtitle === "string" && input.subtitle.trim() ? input.subtitle.trim() : null;
    if (subtitle !== null) locked.add("subtitle");
    const creator = typeof input.creator === "string" && input.creator.trim() ? input.creator.trim() : null;
    if (creator !== null) locked.add("creator");
    const year =
      typeof input.year === "number" && Number.isFinite(input.year) && input.year >= 1880 && input.year <= 2100
        ? Math.floor(input.year)
        : null;
    if (year !== null) locked.add("year");
    const overview = typeof input.overview === "string" && input.overview.trim() ? input.overview.trim() : null;
    if (overview !== null) locked.add("overview");
    const tags = Array.isArray(input.tags)
      ? input.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim())
      : [];
    if (tags.length > 0) locked.add("tags");
    const externalRef =
      typeof input.externalRef === "string" && input.externalRef.trim() ? input.externalRef.trim() : null;
    if (externalRef !== null) locked.add("external_ref");
    const memoryThreadPath = normalizeMemoryThreadPath(input.memoryThreadPath);

    const shouldAutoEnrich = input.autoEnrich !== false;
    const initialEnrichStatus: HubEnrichStatus = shouldAutoEnrich ? "pending" : "none";

    this.deps.db
      .query(
        `INSERT INTO hub_items
         (id, kind, title, subtitle, creator, year, overview, cover_media_hash, tags_json, local_path, external_ref, memory_thread_path, meta_json, match_key, locked_fields_json, enrich_status, enriched_at, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, '{}', ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        kind,
        title,
        subtitle,
        creator,
        year,
        overview,
        JSON.stringify(tags),
        externalRef,
        memoryThreadPath,
        matchKey,
        JSON.stringify(Array.from(locked)),
        initialEnrichStatus,
        createdBy,
        nowMs,
        nowMs,
      );

    if (input.status && isValidParticipantStatus(input.status)) {
      this.upsertParticipant(id, createdBy, { status: input.status });
    }

    this.deps.onUpdated?.(id);

    if (shouldAutoEnrich) {
      this.scheduleEnrich(id, {
        ...(input.tmdbId && input.mediaType ? { tmdbId: input.tmdbId, mediaType: input.mediaType } : {}),
      });
    }

    const summary = this.getItemSummary(id)!;
    return summary;
  }

  private createMusicItemInternal(input: {
    title?: string;
    subtitle?: string | null;
    creator?: string | null;
    year?: number | null;
    overview?: string | null;
    tags?: string[];
    externalRef?: string | null;
    memoryThreadPath?: string | null;
    createdBy: HubActor;
    status?: HubParticipantStatus;
    recommendationNote?: string | null;
    musicType?: HubMusicType;
    neteaseId?: string;
    isCustomPlaylist?: boolean;
    albumName?: string;
    albumId?: string;
    durationSec?: number;
    coverUrl?: string;
    tracks?: HubMusicTrackEntry[];
    autoEnrich?: boolean;
  }): HubItemSummary {
    const musicType: HubMusicType = isValidHubMusicType(input.musicType) ? input.musicType : "track";
    const isCustomPlaylist = musicType === "playlist" && input.isCustomPlaylist === true;

    const rawNeteaseId =
      typeof input.neteaseId === "string" && input.neteaseId.trim()
        ? normalizeNeteaseId(input.neteaseId)
        : typeof input.externalRef === "string" && /^netease:/i.test(input.externalRef.trim())
          ? normalizeNeteaseId(input.externalRef)
          : "";

    if (!isCustomPlaylist) {
      if (!rawNeteaseId || !/^\d+$/.test(rawNeteaseId)) {
        throw new HubError(
          "INVALID_NETEASE_ID",
          "音乐架子目前仅支持从网易云添加单曲/专辑/歌单，或新建双人主题歌单（请提供有效的网易云 ID）",
          400,
        );
      }
      const externalRef = buildNeteaseExternalRef(musicType, rawNeteaseId);
      const existing = this.findItemByExternalRef("music", externalRef);
      if (existing) {
        if (input.memoryThreadPath !== undefined) {
          this.setMemoryThreadPath(existing.id, input.memoryThreadPath);
        }
        if (input.status && isValidParticipantStatus(input.status)) {
          const existingPart = this.getParticipant(existing.id, input.createdBy);
          if (!existingPart) {
            this.upsertParticipant(existing.id, input.createdBy, {
              status: input.status,
              ...(input.recommendationNote
                ? { recommendedBy: input.createdBy, recommendationNote: input.recommendationNote }
                : {}),
            });
          }
        }
        return this.getItemSummary(existing.id)!;
      }
    }

    const title =
      (input.title ?? "").trim() ||
      (isCustomPlaylist ? "" : `${musicType === "album" ? "专辑" : musicType === "playlist" ? "歌单" : "单曲"} ${rawNeteaseId}`);
    if (!title) {
      throw new HubError("INVALID_TITLE", isCustomPlaylist ? "主题歌单名称不能为空" : "音乐标题不能为空", 400);
    }

    const nowMs = this.deps.clock.now();
    const id = ulid(nowMs);
    const matchKey = normalizeMatchKey(title);
    const subtitle = typeof input.subtitle === "string" && input.subtitle.trim() ? input.subtitle.trim() : null;
    const creator =
      typeof input.creator === "string" && input.creator.trim()
        ? input.creator.trim()
        : isCustomPlaylist
          ? "双人主题歌单"
          : null;
    const year =
      typeof input.year === "number" && Number.isFinite(input.year) && input.year >= 1900 && input.year <= 2100
        ? Math.floor(input.year)
        : null;
    const overview = typeof input.overview === "string" && input.overview.trim() ? input.overview.trim() : null;
    const defaultTag = isCustomPlaylist
      ? "主题歌单"
      : musicType === "album"
        ? "专辑"
        : musicType === "playlist"
          ? "歌单"
          : "单曲";
    const tags = Array.isArray(input.tags) && input.tags.length > 0
      ? input.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim())
      : [defaultTag];
    const externalRef = isCustomPlaylist ? null : buildNeteaseExternalRef(musicType, rawNeteaseId);
    const memoryThreadPath = normalizeMemoryThreadPath(input.memoryThreadPath);

    const cleanTracks = normalizeHubTrackEntries(input.tracks, 200);

    const meta: HubMusicMeta = {
      musicType,
      source: "netease",
      ...(rawNeteaseId ? { neteaseId: rawNeteaseId } : {}),
      ...(input.albumName ? { albumName: input.albumName } : {}),
      ...(input.albumId ? { albumId: input.albumId } : {}),
      ...(typeof input.durationSec === "number" && input.durationSec > 0
        ? { durationSec: Math.round(input.durationSec) }
        : {}),
      ...(musicType === "playlist" ? { isCustomPlaylist } : {}),
      ...(musicType === "album" || musicType === "playlist"
        ? { trackCount: cleanTracks.length, tracks: cleanTracks }
        : {}),
    };

    const shouldAutoEnrich = !isCustomPlaylist && input.autoEnrich !== false;
    const initialEnrichStatus: HubEnrichStatus = isCustomPlaylist
      ? "done"
      : shouldAutoEnrich
        ? "pending"
        : "none";

    this.deps.db
      .query(
        `INSERT INTO hub_items
         (id, kind, title, subtitle, creator, year, overview, cover_media_hash, tags_json, local_path, external_ref, memory_thread_path, meta_json, match_key, locked_fields_json, enrich_status, enriched_at, created_by, created_at, updated_at)
         VALUES (?, 'music', ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        title,
        subtitle,
        creator,
        year,
        overview,
        JSON.stringify(tags),
        externalRef,
        memoryThreadPath,
        JSON.stringify(meta),
        matchKey,
        initialEnrichStatus,
        isCustomPlaylist ? nowMs : null,
        input.createdBy,
        nowMs,
        nowMs,
      );

    if (input.status && isValidParticipantStatus(input.status)) {
      this.upsertParticipant(id, input.createdBy, {
        status: input.status,
        ...(input.recommendationNote
          ? { recommendedBy: input.createdBy, recommendationNote: input.recommendationNote }
          : {}),
      });
    }

    this.deps.onUpdated?.(id);

    if (shouldAutoEnrich) {
      this.scheduleMusicEnrich(id, { fallbackCoverUrl: input.coverUrl });
    } else if (input.coverUrl || cleanTracks[0]?.coverUrl) {
      this.scheduleMusicCoverDownload(id, input.coverUrl ?? cleanTracks[0]?.coverUrl);
    }

    return this.getItemSummary(id)!;
  }

  getItemSummary(itemId: string): HubItemSummary | null {
    const item = this.getItemById(itemId);
    if (!item) return null;
    const partRows = this.deps.db
      .query("SELECT * FROM hub_participants WHERE item_id = ?")
      .all(itemId) as HubParticipantRow[];
    let userPart: HubParticipantRecord | null = null;
    let residentPart: HubParticipantRecord | null = null;
    for (const p of partRows) {
      const mapped = mapParticipantRow(p);
      if (mapped.actor === "user") userPart = mapped;
      else if (mapped.actor === "resident") residentPart = mapped;
    }
    const noteCountRow = this.deps.db
      .query("SELECT COUNT(*) AS cnt FROM hub_notes WHERE item_id = ?")
      .get(itemId) as { cnt: number } | null;
    const plotCountRow = this.deps.db
      .query("SELECT COUNT(*) AS cnt FROM hub_plot_entries WHERE item_id = ?")
      .get(itemId) as { cnt: number } | null;
    return {
      item,
      participants: { user: userPart, resident: residentPart },
      noteCount: noteCountRow?.cnt ?? 0,
      plotCount: plotCountRow?.cnt ?? 0,
    };
  }

  /** 获取单部作品详情，并严格按 viewer 视角执行双向防剧透过滤 */
  getItemDetail(itemId: string, viewer: HubActor): HubItemDetail {
    const summary = this.getItemSummary(itemId);
    if (!summary) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }
    const viewerPart = viewer === "user" ? summary.participants.user : summary.participants.resident;

    const noteRows = this.deps.db
      .query("SELECT * FROM hub_notes WHERE item_id = ? ORDER BY anchor_order ASC, created_at ASC")
      .all(itemId) as HubNoteRow[];
    const notes: HubNoteView[] = noteRows.map((row) => {
      const rec = mapNoteRow(row);
      const isOwn = rec.actor === viewer;
      const locked =
        !isOwn && rec.openedByOtherAt !== null
          ? false
          : isSpoilerLocked({
              viewer: viewerPart,
              anchorOrder: rec.anchorOrder,
              spoilerGuard: rec.spoilerGuard,
              isOwn,
            });
      return {
        id: rec.id,
        itemId: rec.itemId,
        actor: rec.actor,
        noteType: rec.noteType,
        anchorOrder: rec.anchorOrder,
        anchorLabel: rec.anchorLabel,
        spoilerGuard: rec.spoilerGuard,
        locked,
        quoteText: locked ? null : rec.quoteText,
        body: locked ? null : rec.body,
        openedByOtherAt: rec.openedByOtherAt,
        replyToNoteId: rec.replyToNoteId,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      };
    });

    const plotRows = this.deps.db
      .query("SELECT * FROM hub_plot_entries WHERE item_id = ? ORDER BY anchor_order ASC, created_at ASC")
      .all(itemId) as HubPlotRow[];
    const plots: HubPlotEntryView[] = plotRows.map((row) => {
      const rec = mapPlotRow(row);
      const locked = isSpoilerLocked({
        viewer: viewerPart,
        anchorOrder: rec.anchorOrder,
        spoilerGuard: true,
        isOwn: false,
      });
      return {
        id: rec.id,
        itemId: rec.itemId,
        anchorOrder: rec.anchorOrder,
        anchorLabel: rec.anchorLabel,
        source: rec.source,
        activitySessionId: rec.activitySessionId,
        locked,
        body: locked ? null : rec.body,
        createdAt: rec.createdAt,
      };
    });

    return {
      item: summary.item,
      participants: summary.participants,
      notes,
      plots,
    };
  }

  /** 手改作品客观资料：改动过的字段自动进入 locked_fields_json，以后 TMDB 补全永不覆盖 */
  patchItem(
    itemId: string,
    patch: {
      title?: string;
      subtitle?: string | null;
      creator?: string | null;
      year?: number | null;
      overview?: string | null;
      tags?: string[];
      externalRef?: string | null;
      memoryThreadPath?: string | null;
      meta?: Partial<HubScreenMeta>;
      watchSource?:
        | {
            kind?: "app" | "url" | "openlist";
            appName?: string | null;
            bundleId?: string | null;
            url?: string | null;
            openlistPath?: string | null;
            openlistIsDir?: boolean;
            openlistLastFile?: string | null;
          }
        | null;
    },
  ): HubItemRecord {
    const existing = this.getItemById(itemId);
    if (!existing) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }
    const locked = new Set(existing.lockedFields);
    let title = existing.title;
    let subtitle = existing.subtitle;
    let creator = existing.creator;
    let year = existing.year;
    let overview = existing.overview;
    let tags = existing.tags;
    let externalRef = existing.externalRef;
    let memoryThreadPath = existing.memoryThreadPath;
    let meta = { ...existing.meta };

    if (patch.title !== undefined) {
      const t = patch.title.trim();
      if (!t) throw new HubError("INVALID_TITLE", "作品标题不能为空", 400);
      title = t;
      locked.add("title");
    }
    if (patch.subtitle !== undefined) {
      subtitle = typeof patch.subtitle === "string" && patch.subtitle.trim() ? patch.subtitle.trim() : null;
      locked.add("subtitle");
    }
    if (patch.creator !== undefined) {
      creator = typeof patch.creator === "string" && patch.creator.trim() ? patch.creator.trim() : null;
      locked.add("creator");
    }
    if (patch.year !== undefined) {
      const minYear = existing.kind === "book" ? 1400 : 1880;
      year =
        typeof patch.year === "number" && Number.isFinite(patch.year) && patch.year >= minYear && patch.year <= 2100
          ? Math.floor(patch.year)
          : null;
      locked.add("year");
    }
    if (patch.overview !== undefined) {
      overview = typeof patch.overview === "string" && patch.overview.trim() ? patch.overview.trim() : null;
      locked.add("overview");
    }
    if (patch.tags !== undefined && Array.isArray(patch.tags)) {
      tags = patch.tags
        .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        .map((t) => t.trim());
      locked.add("tags");
    }
    if (patch.externalRef !== undefined) {
      externalRef =
        typeof patch.externalRef === "string" && patch.externalRef.trim() ? patch.externalRef.trim() : null;
      locked.add("external_ref");
    }
    if (patch.memoryThreadPath !== undefined) {
      memoryThreadPath = normalizeMemoryThreadPath(patch.memoryThreadPath);
    }
    if (patch.meta && typeof patch.meta === "object" && !Array.isArray(patch.meta)) {
      meta = { ...meta, ...patch.meta };
    }
    if (patch.watchSource !== undefined) {
      if (patch.watchSource === null) {
        delete meta.watchSource;
      } else {
        const prevWs = meta.watchSource;
        const patchHasUrl = patch.watchSource.url !== undefined;
        const patchHasApp =
          patch.watchSource.appName !== undefined || patch.watchSource.bundleId !== undefined;
        const patchHasOpenListPath = patch.watchSource.openlistPath !== undefined;
        const patchHasOpenList =
          patchHasOpenListPath ||
          patch.watchSource.openlistIsDir !== undefined ||
          patch.watchSource.openlistLastFile !== undefined;
        const switchingAwayFromOpenList =
          (patch.watchSource.kind === "app" || patch.watchSource.kind === "url") &&
          !patchHasOpenListPath;
        const nextUrl = patchHasUrl
          ? normalizeWatchSourceUrl(patch.watchSource.url)
          : (prevWs?.url ?? null);
        const nextOpenListPath = patchHasOpenListPath
          ? typeof patch.watchSource.openlistPath === "string" &&
            patch.watchSource.openlistPath.trim()
            ? normalizeOpenListPath(patch.watchSource.openlistPath)
            : null
          : switchingAwayFromOpenList
            ? null
            : (prevWs?.openlistPath ?? null);
        const openListPathChanged =
          nextOpenListPath !== (prevWs?.openlistPath ?? null);
        const nextOpenListIsDir =
          nextOpenListPath === null
            ? false
            : patch.watchSource.openlistIsDir !== undefined
              ? Boolean(patch.watchSource.openlistIsDir)
              : openListPathChanged
                ? false
                : prevWs?.openlistIsDir === true;
        const nextOpenListLastFile =
          nextOpenListPath === null || !nextOpenListIsDir
            ? null
            : patch.watchSource.openlistLastFile !== undefined
              ? typeof patch.watchSource.openlistLastFile === "string" &&
                patch.watchSource.openlistLastFile.trim()
                ? normalizeOpenListPath(patch.watchSource.openlistLastFile)
                : null
              : openListPathChanged
                ? null
                : (prevWs?.openlistLastFile ?? null);
        const switchingToOpenList =
          Boolean(nextOpenListPath) && prevWs?.kind !== "openlist";
        const nextAppName =
          patch.watchSource.appName !== undefined
            ? sanitizeWatchSourceField(patch.watchSource.appName, 80)
            : switchingToOpenList
              ? "IINA"
              : nextOpenListPath && !prevWs?.appName
                ? "IINA"
                : (prevWs?.appName ?? null);
        const nextBundleId =
          patch.watchSource.bundleId !== undefined
            ? sanitizeWatchSourceField(patch.watchSource.bundleId, 160)
            : switchingToOpenList
              ? "com.colliderli.iina"
              : nextOpenListPath && !prevWs?.bundleId
                ? "com.colliderli.iina"
                : (prevWs?.bundleId ?? null);
        if (!nextBundleId && !nextUrl && !nextOpenListPath) {
          delete meta.watchSource;
        } else {
          const nextKind: "app" | "url" | "openlist" = nextOpenListPath
            ? "openlist"
            : patch.watchSource.kind === "app" || patch.watchSource.kind === "url"
              ? patch.watchSource.kind
              : nextBundleId
                ? "app"
                : "url";
          const nextUrlEdited = patchHasUrl ? nextUrl !== null : prevWs?.urlEdited === true;
          const nextAppEdited = patchHasApp
            ? Boolean(nextAppName || nextBundleId)
            : nextOpenListPath
              ? prevWs?.appEdited === true || switchingToOpenList
              : prevWs?.appEdited === true && Boolean(nextAppName || nextBundleId);
          const ws: HubWatchSource = {
            kind: nextKind,
            appName: nextAppName,
            bundleId: nextBundleId,
            url: nextUrl,
            ...(nextOpenListPath
              ? {
                  openlistPath: nextOpenListPath,
                  openlistIsDir: nextOpenListIsDir,
                  ...(nextOpenListLastFile ? { openlistLastFile: nextOpenListLastFile } : {}),
                }
              : {}),
            updatedAt: this.deps.clock.now(),
            userEdited: Boolean(nextUrlEdited || nextAppEdited || patchHasOpenList || nextOpenListPath),
            urlEdited: nextUrlEdited,
            appEdited: nextAppEdited,
          };
          meta = { ...meta, watchSource: ws };
        }
      }
    }

    const nowMs = this.deps.clock.now();
    this.deps.db
      .query(
        `UPDATE hub_items
         SET title = ?, subtitle = ?, creator = ?, year = ?, overview = ?,
             tags_json = ?, external_ref = ?, memory_thread_path = ?,
             meta_json = ?, match_key = ?, locked_fields_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        title,
        subtitle,
        creator,
        year,
        overview,
        JSON.stringify(tags),
        externalRef,
        memoryThreadPath,
        JSON.stringify(meta),
        normalizeMatchKey(title),
        JSON.stringify(Array.from(locked)),
        nowMs,
        itemId,
      );

    this.deps.onUpdated?.(itemId);
    return this.getItemById(itemId)!;
  }

  deleteItem(itemId: string): boolean {
    const existing = this.getItemById(itemId);
    if (!existing) return false;
    this.cancelInFlightEnrich(itemId, "ITEM_DELETED");
    const plotRows = this.deps.db
      .query("SELECT id FROM hub_plot_entries WHERE item_id = ?")
      .all(itemId) as Array<{ id: string }>;
    for (const p of plotRows) {
      const ac = this.resynthControllers.get(p.id);
      if (ac) {
        ac.abort(new Error("ITEM_DELETED"));
        this.resynthControllers.delete(p.id);
      }
    }
    this.deps.db.query("DELETE FROM hub_items WHERE id = ?").run(itemId);
    if (existing.kind === "book") {
      const managedDir = path.join(this.deps.dataDir, "library", "books", itemId);
      try {
        if (existsSync(managedDir)) {
          rmSync(managedDir, { recursive: true, force: true });
        }
      } catch {
        // 清理失败不影响已删除的数据库记录
      }
    }
    this.deps.onDeleted?.(itemId);
    this.deps.onUpdated?.(itemId);
    return true;
  }

  /**
   * 将重复条目（sourceItemId）合并进主条目（targetItemId）：
   * - 仅支持同品类 `screen` 或 `music`（电子书涉及磁盘目录搬迁暂不开放）；
   * - 全流程在单 SQLite 事务中完成：保留主卡 `id` 与非空字段，状态不倒退、进度取更靠后者、
   *   迁移 `hub_notes`、`hub_plot_entries`、`hub_activity_links` 与私藏匣引用，合并别名与缺失片源后删除副卡。
   */
  mergeItems(
    targetItemId: string,
    opts: {
      sourceItemId: string;
      preferSourceWatchSource?: boolean;
    },
  ): {
    detail: HubItemDetail;
    mergedFromId: string;
    moved: {
      participants: number;
      notes: number;
      plots: number;
      activityLinks: number;
    };
  } {
    const sourceItemId = opts.sourceItemId.trim();
    if (!sourceItemId) {
      throw new HubError("MISSING_SOURCE_ITEM_ID", "请选择要合并的重复条目", 400);
    }
    if (targetItemId === sourceItemId) {
      throw new HubError("SAME_ITEM_MERGE", "不能将作品合并到它自己", 400);
    }

    const target = this.getItemById(targetItemId);
    if (!target) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到主条目", 404);
    }
    const source = this.getItemById(sourceItemId);
    if (!source) {
      throw new HubError("SOURCE_ITEM_NOT_FOUND", "架子上找不到待合并的副条目", 404);
    }
    if (target.kind !== source.kind) {
      throw new HubError("KIND_MISMATCH", "只能合并相同品类的条目", 400);
    }
    if (target.kind !== "screen" && target.kind !== "music") {
      throw new HubError("MERGE_UNSUPPORTED_KIND", "当前仅支持合并影视或音乐条目", 400);
    }

    this.cancelInFlightEnrich(sourceItemId, "ITEM_MERGED");
    const sourcePlotRows = this.deps.db
      .query("SELECT id FROM hub_plot_entries WHERE item_id = ?")
      .all(sourceItemId) as Array<{ id: string }>;
    for (const p of sourcePlotRows) {
      const ac = this.resynthControllers.get(p.id);
      if (ac) {
        ac.abort(new Error("ITEM_MERGED"));
        this.resynthControllers.delete(p.id);
      }
    }

    const statusRank: Record<HubParticipantStatus, number> = {
      want: 0,
      paused: 1,
      dropped: 2,
      doing: 3,
      done: 4,
    };
    const nowMs = this.deps.clock.now();
    const targetLocked = new Set(target.lockedFields);
    const sourceLocked = new Set(source.lockedFields);

    const adoptField = <T>(
      fieldName: string,
      tVal: T | null,
      sVal: T | null,
      isEmpty: (v: T | null) => boolean,
    ): T | null => {
      if (!isEmpty(tVal)) return tVal;
      if (!isEmpty(sVal)) {
        if (sourceLocked.has(fieldName)) targetLocked.add(fieldName);
        return sVal;
      }
      return tVal;
    };
    const isBlankStr = (v: string | null) => !v || !v.trim();
    const nextSubtitle = adoptField("subtitle", target.subtitle, source.subtitle, isBlankStr);
    const nextCreator = adoptField("creator", target.creator, source.creator, isBlankStr);
    const nextYear = adoptField("year", target.year, source.year, (v) => v === null);
    const nextOverview = adoptField("overview", target.overview, source.overview, isBlankStr);
    const nextCover = adoptField(
      "cover_media_hash",
      target.coverMediaHash,
      source.coverMediaHash,
      isBlankStr,
    );
    const extractTmdbIdFromRef = (ref: string | null | undefined): number | null => {
      if (!ref) return null;
      const m = /^tmdb:(?:movie|tv)\/(\d+)$/.exec(ref.trim());
      return m?.[1] ? Number.parseInt(m[1], 10) : null;
    };
    const targetBoundTmdbId =
      target.kind === "screen" &&
      typeof (target.meta as HubScreenMeta).tmdbId === "number" &&
      Number.isFinite((target.meta as HubScreenMeta).tmdbId)
        ? Math.floor((target.meta as HubScreenMeta).tmdbId!)
        : extractTmdbIdFromRef(target.externalRef);
    const sourceRefTmdbId = extractTmdbIdFromRef(source.externalRef);
    const canAdoptExternalRef =
      target.kind !== "screen" ||
      targetBoundTmdbId === null ||
      sourceRefTmdbId === null ||
      targetBoundTmdbId === sourceRefTmdbId;
    const nextExternalRef = canAdoptExternalRef
      ? adoptField("external_ref", target.externalRef, source.externalRef, isBlankStr)
      : target.externalRef;
    const nextThreadPath = target.memoryThreadPath || source.memoryThreadPath || null;

    const mergedTags: string[] = [];
    const tagSeen = new Set<string>();
    for (const tag of [...target.tags, ...source.tags]) {
      const t = tag.trim();
      if (t && !tagSeen.has(t.toLowerCase())) {
        tagSeen.add(t.toLowerCase());
        mergedTags.push(t);
      }
    }

    const nextMeta: HubItemMeta = { ...target.meta };
    if (target.kind === "screen") {
      const tMeta = target.meta as HubScreenMeta;
      const sMeta = source.meta as HubScreenMeta;
      const mergedAliases = this.mergeSourceAliases(
        tMeta.sourceAliases,
        [...(sMeta.sourceAliases ?? []), source.title],
        target.title,
      );
      if (mergedAliases.length > 0) nextMeta.sourceAliases = mergedAliases;

      if (tMeta.tmdbId === undefined && sMeta.tmdbId !== undefined) {
        nextMeta.tmdbId = sMeta.tmdbId;
        if (sMeta.mediaType) nextMeta.mediaType = sMeta.mediaType;
        if (sMeta.cast && sMeta.cast.length > 0) nextMeta.cast = sMeta.cast;
        if (sMeta.seasons !== undefined) nextMeta.seasons = sMeta.seasons;
        if (sMeta.episodes !== undefined) nextMeta.episodes = sMeta.episodes;
        if (sMeta.runtimeMin !== undefined) nextMeta.runtimeMin = sMeta.runtimeMin;
      } else if (!tMeta.mediaType && sMeta.mediaType) {
        nextMeta.mediaType = sMeta.mediaType;
      }

      const charSeen = new Set<string>();
      const mergedChars: string[] = [];
      for (const ch of [...(tMeta.verifiedCharacters ?? []), ...(sMeta.verifiedCharacters ?? [])]) {
        const key = normalizeMatchKey(ch);
        if (key && !charSeen.has(key)) {
          charSeen.add(key);
          mergedChars.push(ch);
        }
      }
      if (mergedChars.length > 0) nextMeta.verifiedCharacters = mergedChars;

      if (sMeta.watchSource && (!tMeta.watchSource || opts.preferSourceWatchSource === true)) {
        nextMeta.watchSource = sMeta.watchSource;
      }
    } else if (target.kind === "music") {
      const tTracks = Array.isArray((target.meta as { tracks?: unknown[] }).tracks)
        ? (target.meta as { tracks: unknown[] }).tracks
        : [];
      const sTracks = Array.isArray((source.meta as { tracks?: unknown[] }).tracks)
        ? (source.meta as { tracks: unknown[] }).tracks
        : [];
      if (tTracks.length === 0 && sTracks.length > 0) {
        (nextMeta as { tracks?: unknown[] }).tracks = sTracks;
      }
    }

    const adoptedDoneEnrich =
      target.enrichStatus !== "done" &&
      source.enrichStatus === "done" &&
      Boolean(source.externalRef?.trim()) &&
      nextExternalRef === source.externalRef;
    const nextEnrichStatus = adoptedDoneEnrich ? "done" : target.enrichStatus;
    const nextEnrichedAt = adoptedDoneEnrich ? (source.enrichedAt ?? nowMs) : target.enrichedAt;

    const moved = { participants: 0, notes: 0, plots: 0, activityLinks: 0 };

    const tx = this.deps.db.transaction(() => {
      this.deps.db
        .query(
          `UPDATE hub_items
           SET subtitle = ?, creator = ?, year = ?, overview = ?, cover_media_hash = ?,
               tags_json = ?, external_ref = ?, memory_thread_path = ?, meta_json = ?,
               locked_fields_json = ?, enrich_status = ?, enriched_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextSubtitle,
          nextCreator,
          nextYear,
          nextOverview,
          nextCover,
          JSON.stringify(mergedTags),
          nextExternalRef,
          nextThreadPath,
          JSON.stringify(nextMeta),
          JSON.stringify(Array.from(targetLocked)),
          nextEnrichStatus,
          nextEnrichedAt,
          nowMs,
          targetItemId,
        );

      const sourceParticipants = this.deps.db
        .query("SELECT * FROM hub_participants WHERE item_id = ?")
        .all(sourceItemId) as HubParticipantRow[];
      for (const sp of sourceParticipants) {
        const tp = this.deps.db
          .query("SELECT * FROM hub_participants WHERE item_id = ? AND actor = ?")
          .get(targetItemId, sp.actor) as HubParticipantRow | null;
        if (!tp) {
          this.deps.db
            .query("UPDATE hub_participants SET item_id = ? WHERE item_id = ? AND actor = ?")
            .run(targetItemId, sourceItemId, sp.actor);
          moved.participants += 1;
        } else {
          const tRank = isValidParticipantStatus(tp.status) ? statusRank[tp.status] : 0;
          const sRank = isValidParticipantStatus(sp.status) ? statusRank[sp.status] : 0;
          const nextStatus =
            sRank > tRank
              ? sp.status
              : sRank < tRank
                ? tp.status
                : sp.updated_at > tp.updated_at
                  ? sp.status
                  : tp.status;
          const sameUnit = (tp.progress_unit ?? "") === (sp.progress_unit ?? "");
          let useSourceProgress = false;
          if (sameUnit) {
            if (sRank > tRank && sp.progress_value > 0) {
              useSourceProgress = true;
            } else if (tRank > sRank && tp.status === "done") {
              useSourceProgress = false;
            } else if (
              sRank === tRank &&
              tp.status === "done" &&
              tp.progress_value === 0 &&
              sp.progress_value > 0
            ) {
              useSourceProgress = true;
            } else {
              useSourceProgress = sp.progress_value > tp.progress_value;
            }
          } else if (tp.progress_value === 0 && sp.progress_value > 0) {
            useSourceProgress = sRank >= tRank || tp.status !== "done";
          }
          const nextMode = tp.mode === "together" || sp.mode === "together" ? "together" : tp.mode;
          const nextStarted =
            tp.started_at !== null && sp.started_at !== null
              ? Math.min(tp.started_at, sp.started_at)
              : (tp.started_at ?? sp.started_at);
          const nextFinished =
            tp.finished_at !== null && sp.finished_at !== null
              ? Math.max(tp.finished_at, sp.finished_at)
              : (tp.finished_at ?? sp.finished_at);
          const nextProgressValue = useSourceProgress ? sp.progress_value : tp.progress_value;
          const nextFurthestProgressValue = sameUnit
            ? Math.max(
                tp.furthest_progress_value ?? 0,
                sp.furthest_progress_value ?? 0,
                tp.progress_value,
                sp.progress_value,
                nextProgressValue,
              )
            : Math.max(
                useSourceProgress
                  ? (sp.furthest_progress_value ?? 0)
                  : (tp.furthest_progress_value ?? 0),
                nextProgressValue,
              );
          this.deps.db
            .query(
              `UPDATE hub_participants
               SET status = ?, mode = ?, progress_unit = ?, progress_value = ?,
                   furthest_progress_value = ?,
                   progress_max = ?, progress_label = ?, stance = ?, impression = ?,
                   recommended_by = ?, recommendation_note = ?,
                   started_at = ?, finished_at = ?, updated_at = ?
               WHERE item_id = ? AND actor = ?`,
            )
            .run(
              nextStatus,
              nextMode,
              useSourceProgress ? sp.progress_unit : tp.progress_unit,
              nextProgressValue,
              nextFurthestProgressValue,
              useSourceProgress ? sp.progress_max : tp.progress_max,
              useSourceProgress ? sp.progress_label : tp.progress_label,
              tp.stance?.trim() ? tp.stance : sp.stance,
              tp.impression?.trim() ? tp.impression : sp.impression,
              tp.recommended_by?.trim() ? tp.recommended_by : sp.recommended_by,
              tp.recommendation_note?.trim() ? tp.recommendation_note : sp.recommendation_note,
              nextStarted,
              nextFinished,
              Math.max(tp.updated_at, sp.updated_at),
              targetItemId,
              sp.actor,
            );
          this.deps.db
            .query("DELETE FROM hub_participants WHERE item_id = ? AND actor = ?")
            .run(sourceItemId, sp.actor);
          moved.participants += 1;
        }
      }

      moved.notes = this.deps.db
        .query("UPDATE hub_notes SET item_id = ? WHERE item_id = ?")
        .run(targetItemId, sourceItemId).changes;
      moved.plots = this.deps.db
        .query("UPDATE hub_plot_entries SET item_id = ? WHERE item_id = ?")
        .run(targetItemId, sourceItemId).changes;
      moved.activityLinks = this.deps.db
        .query("UPDATE hub_activity_links SET item_id = ? WHERE item_id = ?")
        .run(targetItemId, sourceItemId).changes;

      const hasCollections = this.deps.db
        .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_collections'")
        .get();
      if (hasCollections) {
        this.deps.db
          .query("UPDATE user_collections SET source_hub_item_id = ? WHERE source_hub_item_id = ?")
          .run(targetItemId, sourceItemId);
      }

      this.deps.db.query("DELETE FROM hub_items WHERE id = ?").run(sourceItemId);
    });
    tx();

    // 静默清理已删除副条目的未看标记，避免触发针对已删除 ID 的 onUpdated SSE
    const unseenMap = this.readUnseenMap();
    if (sourceItemId in unseenMap) {
      delete unseenMap[sourceItemId];
      this.writeUnseenMap(unseenMap);
    }

    this.deps.onDeleted?.(sourceItemId);
    this.deps.onUpdated?.(targetItemId);
    return {
      detail: this.getItemDetail(targetItemId, "user"),
      mergedFromId: sourceItemId,
      moved,
    };
  }

  // ── TMDB 异步/同步客观资料补全 ───────────────────────────────────────────

  private cancelInFlightEnrich(itemId: string, reason: string): number {
    const nextSeq = (this.enrichSeq.get(itemId) ?? 0) + 1;
    this.enrichSeq.set(itemId, nextSeq);
    const prevAc = this.enrichControllers.get(itemId);
    if (prevAc) {
      prevAc.abort(new Error(reason));
      this.enrichControllers.delete(itemId);
    }
    return nextSeq;
  }

  private scheduleEnrich(
    itemId: string,
    opts?: {
      tmdbId?: number;
      mediaType?: "tv" | "movie";
      mergeDuplicateByExternalRef?: boolean;
    },
  ): void {
    const job = this.enrichItem(itemId, opts).catch(() => null);
    this.inFlightEnrich.set(itemId, job);
    void job.finally(() => {
      if (this.inFlightEnrich.get(itemId) === job) {
        this.inFlightEnrich.delete(itemId);
      }
    });
  }

  async enrichItem(
    itemId: string,
    opts: {
      tmdbId?: number;
      mediaType?: "tv" | "movie";
      searchMediaType?: "tv" | "movie";
      yearHint?: number | null;
      altTitles?: string[];
      /** 仅伴看自动建档后的自动刮削启用：命中同一 TMDB external_ref 且未手改锁字段时自动合并回旧卡 */
      mergeDuplicateByExternalRef?: boolean;
      signal?: AbortSignal;
      onError?: (err: unknown) => void;
    } = {},
  ): Promise<HubItemRecord | null> {
    if (
      opts.tmdbId !== undefined &&
      (!Number.isInteger(opts.tmdbId) || opts.tmdbId <= 0)
    ) {
      throw new HubError("INVALID_TMDB_ID", "tmdbId 须为正整数", 400);
    }
    const existing = this.getItemById(itemId);
    if (!existing) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }
    if (existing.kind === "music") {
      return this.enrichMusicItem(itemId, { signal: opts.signal });
    }
    if (existing.kind !== "screen") {
      return existing;
    }

    // 中止同一作品更早的在途补全，用单调序号彻底防止先发后至覆盖手动匹配或留下孤儿海报
    const mySeq = this.cancelInFlightEnrich(itemId, "ENRICH_SUPERSEDED");
    const localAc = new AbortController();
    this.enrichControllers.set(itemId, localAc);
    const onParentAbort = () => localAc.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) localAc.abort(opts.signal.reason);
      else opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }

    const isStillCurrent = () =>
      !this.stopped &&
      !localAc.signal.aborted &&
      this.enrichSeq.get(itemId) === mySeq;

    try {
      const apiKey = await this.readTmdbApiKey();
      if (!isStillCurrent()) return this.getItemById(itemId);
      if (!apiKey) {
        if (this.getItemById(itemId)) this.setEnrichStatus(itemId, "no_key");
        return this.getItemById(itemId);
      }

      this.setEnrichStatus(itemId, "pending");
      const reqCtx = {
        apiKey,
        config: this.getHubConfig().tmdb,
        fetchImpl: this.deps.fetchImpl,
        signal: localAc.signal,
      };

      let mediaType = opts.mediaType;
      let tmdbId = opts.tmdbId;
      if (!mediaType || !tmdbId) {
        const titleHint = extractTitleAndYearHint(existing.title);
        const searchQuery = stripLeadingReleaseNoise(titleHint.title || existing.title);
        const effectiveYear = titleHint.year ?? opts.yearHint ?? existing.year;
        const preferredType =
          opts.searchMediaType ??
          (existing.meta.mediaType === "movie" || existing.meta.mediaType === "tv"
            ? existing.meta.mediaType
            : undefined);
        const altTitles = opts.altTitles ?? [];
        const candidates = await searchTmdbSmart(searchQuery, reqCtx, {
          ...(preferredType ? { mediaType: preferredType } : {}),
          ...(effectiveYear !== null && effectiveYear !== undefined ? { year: effectiveYear } : {}),
          ...(altTitles.length > 0 ? { altTitles } : {}),
        });
        if (!isStillCurrent()) return this.getItemById(itemId);
        const best = pickBestTmdbCandidate(searchQuery, candidates, effectiveYear, altTitles);
        if (!best) {
          if (this.getItemById(itemId)) this.setEnrichStatus(itemId, "not_found");
          return this.getItemById(itemId);
        }
        mediaType = best.mediaType;
        tmdbId = best.tmdbId;
      }

      const details = await fetchTmdbDetails(mediaType, tmdbId, reqCtx);
      if (!isStillCurrent()) return this.getItemById(itemId);
      const beforePoster = this.getItemById(itemId);
      if (!beforePoster) return null;

      // 伴看自动建档后若 TMDB 解析出架子上已存在的同一作品（如未知外文别名或繁简首播未命中），自动合并回旧卡以保留旧卡片源与关联
      if (
        opts.mergeDuplicateByExternalRef === true &&
        !opts.tmdbId &&
        details.externalRef &&
        beforePoster.lockedFields.length === 0
      ) {
        const existingByRef = this.findItemByExternalRef("screen", details.externalRef);
        if (existingByRef && existingByRef.id !== itemId) {
          const prevTitle = beforePoster.title;
          const merged = this.mergeItems(existingByRef.id, { sourceItemId: itemId });
          if (
            normalizeMatchKey(prevTitle) !== normalizeMatchKey(merged.detail.item.title) &&
            !isPlaceholderCinemaTitle(prevTitle)
          ) {
            this.deps.onScreenAliasBound?.({
              itemId: merged.detail.item.id,
              sourceAlias: prevTitle,
              canonicalTitle: merged.detail.item.title,
            });
          }
          return merged.detail.item;
        }
      }

      let downloadedCoverHash: string | null = null;
      if (!beforePoster.lockedFields.includes("cover_media_hash") && details.posterPath) {
        downloadedCoverHash = await downloadTmdbPoster(
          details.posterPath,
          this.deps.media,
          this.deps.clock.now(),
          reqCtx,
        );
      }

      // 海报下载完成后再次校验序号与记录存活，防止中途删除或被新匹配取代
      if (!isStillCurrent()) return this.getItemById(itemId);
      const latest = this.getItemById(itemId);
      if (!latest) return null;
      const locked = new Set(latest.lockedFields);

      const coverMediaHash =
        !locked.has("cover_media_hash") && downloadedCoverHash
          ? downloadedCoverHash
          : latest.coverMediaHash;

      const nextTitle = !locked.has("title") && details.title ? details.title : latest.title;
      const nextSubtitle = !locked.has("subtitle") ? details.subtitle : latest.subtitle;
      const nextCreator = !locked.has("creator") ? details.creator : latest.creator;
      const nextYear = !locked.has("year") ? details.year : latest.year;
      const nextOverview = !locked.has("overview") ? details.overview : latest.overview;
      const nextTags = !locked.has("tags") && details.tags.length > 0 ? details.tags : latest.tags;
      const nextExternalRef = !locked.has("external_ref") ? details.externalRef : latest.externalRef;

      // 切换影视类型（如剧集改配电影）时清除旧 TMDB 专属字段，仅保留伴看 verifiedCharacters 与原名别名等非 TMDB 信息
      const prevTitle = latest.title;
      const cleanedPrevMeta: HubScreenMeta = { ...latest.meta };
      const existingAliases = Array.isArray(latest.meta.sourceAliases) ? latest.meta.sourceAliases : [];
      delete cleanedPrevMeta.mediaType;
      delete cleanedPrevMeta.tmdbId;
      delete cleanedPrevMeta.cast;
      delete cleanedPrevMeta.seasons;
      delete cleanedPrevMeta.episodes;
      delete cleanedPrevMeta.runtimeMin;
      const mergedAliases =
        normalizeMatchKey(prevTitle) !== normalizeMatchKey(nextTitle)
          ? this.mergeSourceAliases(existingAliases, [prevTitle], nextTitle)
          : this.mergeSourceAliases(existingAliases, [], nextTitle);
      const mergedMeta: HubScreenMeta = {
        ...cleanedPrevMeta,
        ...details.meta,
        ...(mergedAliases.length > 0 ? { sourceAliases: mergedAliases } : {}),
      };
      const nowMs = this.deps.clock.now();

      this.deps.db
        .query(
          `UPDATE hub_items
           SET title = ?, subtitle = ?, creator = ?, year = ?, overview = ?,
               cover_media_hash = ?, tags_json = ?, external_ref = ?,
               meta_json = ?, match_key = ?, enrich_status = 'done', enriched_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextTitle,
          nextSubtitle,
          nextCreator,
          nextYear,
          nextOverview,
          coverMediaHash,
          JSON.stringify(nextTags),
          nextExternalRef,
          JSON.stringify(mergedMeta),
          normalizeMatchKey(nextTitle),
          nowMs,
          nowMs,
          itemId,
        );

      if (normalizeMatchKey(prevTitle) !== normalizeMatchKey(nextTitle) && !isPlaceholderCinemaTitle(prevTitle)) {
        this.deps.onScreenAliasBound?.({
          itemId,
          sourceAlias: prevTitle,
          canonicalTitle: nextTitle,
        });
      }

      this.deps.onUpdated?.(itemId);
      return this.getItemById(itemId);
    } catch (err) {
      // 被新补全取代、作品已删除或主动停机时绝不覆盖状态为 failed
      if (isStillCurrent() && this.getItemById(itemId)) {
        this.setEnrichStatus(itemId, "failed");
        opts.onError?.(err);
      }
      return this.getItemById(itemId);
    } finally {
      opts.signal?.removeEventListener("abort", onParentAbort);
      if (this.enrichControllers.get(itemId) === localAc) {
        this.enrichControllers.delete(itemId);
      }
    }
  }

  /**
   * 将伴看原始剧名/本地文件名永久绑定到指定 TMDB 条目：
   * - 优先复用同 `tmdb:{mediaType}/{tmdbId}` 已有架子条目，其次复用未绑定其他 TMDB ID 的同名条目，否则新建；
   * - 将原始剧名写入 `meta.sourceAliases`（不新建数据库表），拉取 TMDB 详情与海报，并改链活跃伴看会话。
   */
  async bindCinemaTitleToTmdb(opts: {
    sourceAlias?: string;
    tmdbId: number;
    mediaType: "tv" | "movie";
    titleHint?: string;
    sessionId?: string;
    signal?: AbortSignal;
  }): Promise<HubItemRecord> {
    if (!Number.isInteger(opts.tmdbId) || opts.tmdbId <= 0) {
      throw new HubError("INVALID_TMDB_ID", "tmdbId 须为正整数", 400);
    }
    const cleanAlias = (opts.sourceAlias ?? "").trim();
    const usableAlias = cleanAlias && !isPlaceholderCinemaTitle(cleanAlias) ? cleanAlias : "";
    const externalRef = `tmdb:${opts.mediaType}/${Math.floor(opts.tmdbId)}`;

    const targetTmdbId = Math.floor(opts.tmdbId);
    let target = this.findItemByExternalRef("screen", externalRef);
    let created = false;
    if (!target && usableAlias) {
      const byAlias = this.findItemByTitle("screen", usableAlias);
      if (byAlias) {
        const boundId = typeof byAlias.meta.tmdbId === "number" ? Math.floor(byAlias.meta.tmdbId) : null;
        const boundType = byAlias.meta.mediaType ?? null;
        if (!boundId || (boundId === targetTmdbId && boundType === opts.mediaType)) {
          target = byAlias;
        }
      }
    }
    if (!target) {
      const fallbackTitle = (opts.titleHint ?? "").trim() || usableAlias || `TMDB ${targetTmdbId}`;
      target = this.createItem({
        kind: "screen",
        title: fallbackTitle,
        createdBy: "user",
        tmdbId: targetTmdbId,
        mediaType: opts.mediaType,
        autoEnrich: false,
      }).item;
      created = true;
    }

    const enriched =
      (await this.enrichItem(target.id, {
        tmdbId: targetTmdbId,
        mediaType: opts.mediaType,
        signal: opts.signal,
      })) ?? this.getItemById(target.id);
    if (!enriched) {
      throw new HubError("ITEM_NOT_FOUND", "绑定后找不到目标作品", 404);
    }
    if (enriched.enrichStatus === "no_key") {
      if (created) this.deleteItem(target.id);
      throw new HubError("TMDB_KEY_NOT_CONFIGURED", "尚未配置 TMDB API Key", 400);
    }
    if (
      enriched.enrichStatus !== "done" ||
      enriched.meta.tmdbId !== targetTmdbId ||
      enriched.meta.mediaType !== opts.mediaType
    ) {
      if (created) this.deleteItem(target.id);
      throw new HubError("TMDB_ENRICH_FAILED", "拉取 TMDB 资料失败，未完成绑定", 502);
    }

    const nowMs = this.deps.clock.now();
    if (usableAlias) {
      const conflictKeys = new Set<string>();
      const rawKey = normalizeMatchKey(usableAlias);
      if (rawKey) conflictKeys.add(rawKey);
      const cleanedAlias = extractTitleAndYearHint(usableAlias).title;
      const cleanedKey = cleanedAlias ? normalizeMatchKey(cleanedAlias) : "";
      if (cleanedKey) conflictKeys.add(cleanedKey);
      if (conflictKeys.size > 0) {
        const otherRows = this.deps.db
          .query(
            "SELECT id, meta_json FROM hub_items WHERE kind = 'screen' AND id != ? AND meta_json LIKE '%sourceAliases%'",
          )
          .all(enriched.id) as Array<{ id: string; meta_json: string }>;
        for (const row of otherRows) {
          const otherMeta = safeParseMeta(row.meta_json);
          const otherAliases = Array.isArray(otherMeta.sourceAliases) ? otherMeta.sourceAliases : [];
          const filtered = otherAliases.filter((a) => {
            if (typeof a !== "string") return false;
            const ak = normalizeMatchKey(a);
            const ack = normalizeMatchKey(extractTitleAndYearHint(a).title);
            return !(conflictKeys.has(ak) || (ack && conflictKeys.has(ack)));
          });
          if (filtered.length !== otherAliases.length) {
            const nextOtherMeta: HubScreenMeta = { ...otherMeta };
            if (filtered.length > 0) {
              nextOtherMeta.sourceAliases = filtered;
            } else {
              delete nextOtherMeta.sourceAliases;
            }
            this.deps.db
              .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
              .run(JSON.stringify(nextOtherMeta), nowMs, row.id);
            this.deps.onUpdated?.(row.id);
          }
        }
      }
    }

    const prevAliases = Array.isArray(enriched.meta.sourceAliases) ? enriched.meta.sourceAliases : [];
    const nextAliases = this.mergeSourceAliases(prevAliases, [usableAlias], enriched.title);
    if (JSON.stringify(nextAliases) !== JSON.stringify(prevAliases)) {
      const nextMeta: HubScreenMeta = {
        ...enriched.meta,
        ...(nextAliases.length > 0 ? { sourceAliases: nextAliases } : {}),
      };
      this.deps.db
        .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(nextMeta), nowMs, enriched.id);
      this.deps.onUpdated?.(enriched.id);
    }

    if (opts.sessionId?.trim()) {
      this.deps.db
        .query(
          `INSERT INTO hub_activity_links (activity_session_id, item_id, plot_status, created_at, updated_at)
           VALUES (?, ?, 'none', ?, ?)
           ON CONFLICT(activity_session_id) DO UPDATE SET item_id = excluded.item_id, updated_at = excluded.updated_at`,
        )
        .run(opts.sessionId.trim(), enriched.id, nowMs, nowMs);
    }

    return this.getItemById(enriched.id) ?? enriched;
  }

  private setEnrichStatus(itemId: string, status: HubEnrichStatus): void {
    const nowMs = this.deps.clock.now();
    this.deps.db
      .query("UPDATE hub_items SET enrich_status = ?, updated_at = ? WHERE id = ?")
      .run(status, nowMs, itemId);
    this.deps.onUpdated?.(itemId);
  }

  // ── 双人参与状态与进度 ───────────────────────────────────────────────────

  getParticipant(itemId: string, actor: HubActor): HubParticipantRecord | null {
    const row = this.deps.db
      .query("SELECT * FROM hub_participants WHERE item_id = ? AND actor = ?")
      .get(itemId, actor) as HubParticipantRow | null;
    return row ? mapParticipantRow(row) : null;
  }

  upsertParticipant(
    itemId: string,
    actor: HubActor,
    patch: {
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
    },
  ): HubParticipantRecord {
    const item = this.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }
    const existing = this.getParticipant(itemId, actor);
    const status = patch.status ?? existing?.status ?? "want";
    if (!isValidParticipantStatus(status)) {
      throw new HubError("INVALID_STATUS", `无效状态：${String(status)}`, 400);
    }
    if (patch.stance !== undefined && patch.stance !== null && !isValidStance(patch.stance)) {
      throw new HubError("INVALID_STANCE", `无效态度标签：${String(patch.stance)}`, 400);
    }

    const mode: HubParticipantMode =
      patch.mode === "together" || patch.mode === "solo"
        ? patch.mode
        : existing?.mode ?? "solo";

    const progressUnit =
      item.kind === "music"
        ? existing?.progressUnit ?? "plays"
        : item.kind === "book"
          ? existing?.progressUnit ?? "chapter"
          : "episode_sec";

    let progressValue = existing?.progressValue ?? 0;
    let progressLabel = existing?.progressLabel ?? null;
    let derivedProgressMax: number | null | undefined;
    if (
      item.kind === "screen" &&
      (patch.season !== undefined ||
        patch.episode !== undefined ||
        patch.positionSec !== undefined)
    ) {
      const parsed = parseScreenProgress({
        title: item.title,
        season: patch.season,
        episode: patch.episode,
        positionSec: patch.positionSec,
      });
      progressValue = parsed.progressValue;
      progressLabel = patch.progressLabel !== undefined ? patch.progressLabel : parsed.progressLabel || null;
    } else if (
      item.kind === "book" &&
      (patch.chapter !== undefined || patch.para !== undefined)
    ) {
      const prevDecoded = decodeBookProgress(existing?.progressValue ?? 0);
      const chapter =
        typeof patch.chapter === "number" && Number.isFinite(patch.chapter)
          ? Math.max(0, Math.floor(patch.chapter))
          : prevDecoded.chapterIndex;
      const para =
        typeof patch.para === "number" && Number.isFinite(patch.para)
          ? Math.max(0, Math.floor(patch.para))
          : patch.chapter !== undefined && patch.chapter !== prevDecoded.chapterIndex
            ? 0
            : prevDecoded.paraIndex;
      progressValue = encodeBookProgress(chapter, para);
      const totalChapters =
        typeof item.meta.chapterCount === "number" && item.meta.chapterCount > 0
          ? item.meta.chapterCount
          : undefined;
      let paraCount: number | undefined;
      let charsBeforeChapter: number | undefined;
      let chapterChars: number | undefined;
      let totalChars: number | undefined;
      if (chapter > 0 && item.meta.hasContent) {
        const statsRow = this.deps.db
          .query(
            `SELECT
               SUM(CASE WHEN chapter_index < ? THEN char_count ELSE 0 END) AS chars_before,
               SUM(CASE WHEN chapter_index = ? THEN char_count ELSE 0 END) AS chapter_chars,
               SUM(CASE WHEN chapter_index = ? THEN para_count ELSE 0 END) AS para_count,
               SUM(char_count) AS total_chars
             FROM hub_book_chapters
             WHERE item_id = ?`,
          )
          .get(chapter, chapter, chapter, itemId) as {
          chars_before: number | null;
          chapter_chars: number | null;
          para_count: number | null;
          total_chars: number | null;
        } | null;
        if (statsRow) {
          paraCount = statsRow.para_count ?? undefined;
          if ((statsRow.total_chars ?? 0) > 0) {
            charsBeforeChapter = statsRow.chars_before ?? 0;
            chapterChars = statsRow.chapter_chars ?? 0;
            totalChars = statsRow.total_chars ?? 0;
          }
        }
      }
      if (totalChapters !== undefined) derivedProgressMax = totalChapters;
      progressLabel =
        patch.progressLabel !== undefined
          ? typeof patch.progressLabel === "string" && patch.progressLabel.trim()
            ? patch.progressLabel.trim().slice(0, 80)
            : null
          : chapter > 0
            ? formatBookProgressLabel(chapter, {
                totalChapters,
                paraIndex: para,
                paraCount,
                charsBeforeChapter,
                chapterChars,
                totalChars,
              })
            : null;
    } else {
      if (typeof patch.progressValue === "number" && Number.isFinite(patch.progressValue) && patch.progressValue >= 0) {
        progressValue = Math.floor(patch.progressValue);
      }
      if (patch.progressLabel !== undefined) {
        progressLabel =
          typeof patch.progressLabel === "string" && patch.progressLabel.trim()
            ? patch.progressLabel.trim().slice(0, 80)
            : null;
        // 影视与书房未显式传 progressValue 时按标签重算防剧透坐标；音乐不按影视集数解析，避免误把「听过 N 次」归零
        if (item.kind === "screen" && patch.progressValue === undefined) {
          if (!progressLabel) {
            progressValue = 0;
          } else {
            const parsed = parseScreenProgress({
              title: item.title,
              progress: progressLabel,
              episodeTitle: progressLabel,
            });
            progressValue = parsed.progressValue;
          }
        } else if (item.kind === "book" && patch.progressValue === undefined) {
          if (!progressLabel) {
            progressValue = 0;
          } else {
            const parsed = parseBookProgressLabel(progressLabel);
            progressValue = parsed.progressValue;
          }
        }
      }
    }

    const progressMax =
      patch.progressMax !== undefined
        ? typeof patch.progressMax === "number" && Number.isFinite(patch.progressMax)
          ? Math.floor(patch.progressMax)
          : null
        : derivedProgressMax !== undefined
          ? derivedProgressMax
          : existing?.progressMax ?? null;

    const stance = patch.stance !== undefined ? patch.stance : existing?.stance ?? null;
    const impression =
      patch.impression !== undefined
        ? typeof patch.impression === "string" && patch.impression.trim()
          ? redactSecrets(patch.impression.trim()).text.slice(0, 500)
          : null
        : existing?.impression ?? null;

    const recommendedBy =
      patch.recommendedBy !== undefined
        ? patch.recommendedBy
        : existing?.recommendedBy ?? null;
    const recommendationNote =
      patch.recommendationNote !== undefined
        ? typeof patch.recommendationNote === "string" && patch.recommendationNote.trim()
          ? redactSecrets(patch.recommendationNote.trim()).text.slice(0, 300)
          : null
        : existing?.recommendationNote ?? null;

    // 仅在真正显式清空进度时归零 furthestProgressValue；
    // 传入「序章/前言/在看」等无法解析出数字坐标的非空 progressLabel 不应误清空历史最远进度
    const explicitlyClearedStructuredCoord =
      (item.kind === "screen" &&
        (patch.season !== undefined ||
          patch.episode !== undefined ||
          patch.positionSec !== undefined)) ||
      (item.kind === "book" &&
        (patch.chapter !== undefined || patch.para !== undefined));
    const explicitlyClearedLabel =
      patch.progressValue === undefined &&
      patch.progressLabel !== undefined &&
      !progressLabel;
    const explicitlyClearedValue = patch.progressValue === 0;
    const explicitlyClearedProgress =
      progressValue === 0 &&
      (status === "want" ||
        explicitlyClearedStructuredCoord ||
        explicitlyClearedLabel ||
        explicitlyClearedValue);
    const furthestProgressValue = explicitlyClearedProgress
      ? 0
      : Math.max(
          existing?.furthestProgressValue ?? 0,
          existing?.progressValue ?? 0,
          progressValue,
        );
    const nowMs = this.deps.clock.now();
    const meaningfulChanged =
      !existing ||
      existing.status !== status ||
      existing.mode !== mode ||
      existing.progressUnit !== progressUnit ||
      existing.progressValue !== progressValue ||
      existing.furthestProgressValue !== furthestProgressValue ||
      existing.progressMax !== progressMax ||
      existing.progressLabel !== progressLabel ||
      existing.stance !== stance ||
      existing.impression !== impression ||
      existing.recommendedBy !== recommendedBy ||
      existing.recommendationNote !== recommendationNote;
    if (!meaningfulChanged) {
      return existing;
    }

    // 书籍同章同百分比内翻段时，仍落盘精确 progress_value 供防剧透与断点续读，但不刷新 updated_at，
    // 避免 <turn_event> 反复播报完全相同的「推到第 X 章 · Y%」
    const onlyBookSubLabelMoved =
      Boolean(existing) &&
      item.kind === "book" &&
      Boolean(progressLabel) &&
      existing!.status === status &&
      existing!.mode === mode &&
      existing!.progressUnit === progressUnit &&
      existing!.progressMax === progressMax &&
      existing!.progressLabel === progressLabel &&
      existing!.stance === stance &&
      existing!.impression === impression &&
      existing!.recommendedBy === recommendedBy &&
      existing!.recommendationNote === recommendationNote;
    const effectiveUpdatedAt = onlyBookSubLabelMoved ? existing!.updatedAt : nowMs;

    const startedAt =
      existing?.startedAt ??
      (status === "doing" || status === "done" ? nowMs : null);
    const finishedAt =
      status === "done"
        ? existing?.finishedAt ?? nowMs
        : status === "want" || status === "doing"
          ? null
          : existing?.finishedAt ?? null;

    this.deps.db
      .query(
        `INSERT INTO hub_participants
         (item_id, actor, status, mode, progress_unit, progress_value, furthest_progress_value, progress_max, progress_label, stance, impression, recommended_by, recommendation_note, started_at, finished_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id, actor) DO UPDATE SET
           status = excluded.status,
           mode = excluded.mode,
           progress_unit = excluded.progress_unit,
           progress_value = excluded.progress_value,
           furthest_progress_value = excluded.furthest_progress_value,
           progress_max = excluded.progress_max,
           progress_label = excluded.progress_label,
           stance = excluded.stance,
           impression = excluded.impression,
           recommended_by = excluded.recommended_by,
           recommendation_note = excluded.recommendation_note,
           started_at = excluded.started_at,
           finished_at = excluded.finished_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        itemId,
        actor,
        status,
        mode,
        progressUnit,
        progressValue,
        furthestProgressValue,
        progressMax,
        progressLabel,
        stance,
        impression,
        recommendedBy,
        recommendationNote,
        startedAt,
        finishedAt,
        effectiveUpdatedAt,
      );

    if (!onlyBookSubLabelMoved) {
      this.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(nowMs, itemId);
    }
    this.deps.onUpdated?.(itemId);
    const saved = this.getParticipant(itemId, actor)!;
    if (actor === "user" && item.kind === "book") {
      const progressChanged =
        !existing ||
        existing.progressLabel !== saved.progressLabel ||
        existing.status !== saved.status;
      if (progressChanged && (saved.status === "doing" || saved.status === "done")) {
        this.deps.onUserBookProgress?.({
          itemId: item.id,
          title: item.title,
          status: saved.status,
          progressLabel: saved.progressLabel,
        });
      }
    }
    return saved;
  }

  // ── 批注 / 摘录 与 双向防剧透拆阅 ────────────────────────────────────────

  /**
   * 检查 TA 是否在用户已读/已看过的进度范围内新贴了纸条，或回复了用户的纸条（供书架/影院卡片与阅读器轻提醒）。
   * 绝不泄漏剧透锁定批注的正文或未读章节细节。
   */
  private loadNoteParentsByIds(
    ids: Iterable<string>,
  ): Map<string, { itemId: string; actor: string }> {
    const unique = Array.from(new Set(ids)).filter(Boolean);
    const out = new Map<string, { itemId: string; actor: string }>();
    if (unique.length === 0) return out;
    const placeholders = unique.map(() => "?").join(", ");
    const rows = this.deps.db
      .query(`SELECT id, item_id, actor FROM hub_notes WHERE id IN (${placeholders})`)
      .all(...unique) as Array<{ id: string; item_id: string; actor: string }>;
    for (const r of rows) {
      out.set(r.id, { itemId: r.item_id, actor: r.actor });
    }
    return out;
  }

  private computeRecentNoteHintsForUser(
    item: HubItemRecord,
    userPart: HubParticipantRecord | null,
    limit = 12,
  ): HubRecentNoteHint[] {
    const rows = this.deps.db
      .query(
        `SELECT * FROM hub_notes
         WHERE item_id = ? AND actor = 'resident'
         ORDER BY created_at DESC
         LIMIT 40`,
      )
      .all(item.id) as HubNoteRow[];
    if (rows.length === 0) return [];
    const recs = rows.map(mapNoteRow);
    const parentMap = this.loadNoteParentsByIds(
      recs.map((r) => r.replyToNoteId ?? "").filter(Boolean),
    );
    const effectiveProgress = effectiveProgressValue(userPart);
    const hints: HubRecentNoteHint[] = [];

    for (const rec of recs) {
      const locked =
        rec.openedByOtherAt !== null
          ? false
          : isSpoilerLocked({
              viewer: userPart,
              anchorOrder: rec.anchorOrder,
              spoilerGuard: rec.spoilerGuard,
              isOwn: false,
            });
      if (locked) continue;

      const parent = rec.replyToNoteId ? parentMap.get(rec.replyToNoteId) : undefined;
      const isReplyToUser = parent?.itemId === item.id && parent.actor === "user";

      const inReadRange =
        Boolean(userPart) &&
        (userPart!.status === "done" ||
          (rec.anchorOrder > 0 && effectiveProgress >= rec.anchorOrder));

      if (!isReplyToUser && !inReadRange) continue;

      const bookCoords =
        item.kind === "book" && rec.anchorOrder >= BOOK_CHAPTER_STRIDE
          ? decodeBookProgress(rec.anchorOrder)
          : null;
      hints.push({
        noteId: rec.id,
        anchorOrder: rec.anchorOrder,
        anchorLabel: rec.anchorLabel,
        ...(bookCoords
          ? { chapterIndex: bookCoords.chapterIndex, paraIndex: bookCoords.paraIndex }
          : {}),
        isReplyToUser,
        inReadRange,
        updatedAt: rec.updatedAt,
      });
      if (hints.length >= limit) break;
    }
    return hints;
  }

  private computeRecentNoteHintForUser(
    item: HubItemRecord,
    userPart: HubParticipantRecord | null,
  ): HubRecentNoteHint | null {
    return this.computeRecentNoteHintsForUser(item, userPart, 1)[0] ?? null;
  }

  addNote(
    itemId: string,
    actor: HubActor,
    input: {
      noteType?: HubNoteType;
      body: string;
      quoteText?: string | null;
      anchorOrder?: number;
      anchorLabel?: string | null;
      season?: number;
      episode?: number;
      positionSec?: number;
      chapter?: number;
      para?: number;
      spoilerGuard?: boolean;
      replyToNoteId?: string | null;
    },
  ): HubNoteRecord {
    const item = this.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }
    const body = redactSecrets((input.body ?? "").trim()).text;
    if (!body) {
      throw new HubError("EMPTY_NOTE", "批注正文不能为空", 400);
    }
    const noteType: HubNoteType = input.noteType ?? "note";
    if (!isValidNoteType(noteType)) {
      throw new HubError("INVALID_NOTE_TYPE", `无效批注类型：${String(noteType)}`, 400);
    }
    const quoteText =
      typeof input.quoteText === "string" && input.quoteText.trim()
        ? redactSecrets(input.quoteText.trim()).text.slice(0, 600)
        : null;

    const actorPart = this.getParticipant(itemId, actor);

    // 两层扁平纸条接茬：校验被回复纸条存在、同属本题、未被剧透锁定，并将回复子纸条自动拍平到顶层根纸条
    let resolvedReplyToNoteId: string | null = null;
    let parentNote: HubNoteRecord | null = null;
    let repliedToActor: HubActor | null = null;
    const rawReplyId = typeof input.replyToNoteId === "string" ? input.replyToNoteId.trim() : "";
    if (rawReplyId) {
      const targetRow = this.deps.db
        .query("SELECT * FROM hub_notes WHERE id = ? AND item_id = ?")
        .get(rawReplyId, itemId) as HubNoteRow | null;
      if (!targetRow) {
        throw new HubError("NOTE_NOT_FOUND", "找不到要回复的目标批注", 404);
      }
      const targetRec = mapNoteRow(targetRow);
      repliedToActor = targetRec.actor;
      if (targetRec.actor !== actor && targetRec.openedByOtherAt === null) {
        const targetLocked = isSpoilerLocked({
          viewer: actorPart,
          anchorOrder: targetRec.anchorOrder,
          spoilerGuard: targetRec.spoilerGuard,
          isOwn: false,
        });
        if (targetLocked) {
          throw new HubError("NOTE_SPOILER_LOCKED", "对方这条批注处于防剧透折叠状态，需先拆阅后再回复", 403);
        }
      }
      if (targetRec.replyToNoteId) {
        const rootRow = this.deps.db
          .query("SELECT * FROM hub_notes WHERE id = ? AND item_id = ?")
          .get(targetRec.replyToNoteId, itemId) as HubNoteRow | null;
        parentNote = rootRow ? mapNoteRow(rootRow) : targetRec;
      } else {
        parentNote = targetRec;
      }
      resolvedReplyToNoteId = parentNote.id;
    }
    if (item.kind === "book" && !parentNote && !quoteText) {
      throw new HubError("QUOTE_REQUIRED", "书房批注需要选中正文句子（quoteText）", 400);
    }

    const hasExplicitAnchor =
      input.chapter !== undefined ||
      input.para !== undefined ||
      input.season !== undefined ||
      input.episode !== undefined ||
      input.positionSec !== undefined ||
      (typeof input.anchorOrder === "number" && Number.isFinite(input.anchorOrder) && input.anchorOrder >= 0) ||
      Boolean(input.anchorLabel && input.anchorLabel.trim());

    let anchorOrder = 0;
    let anchorLabel: string | null = null;

    if (parentNote && !hasExplicitAnchor) {
      anchorOrder = parentNote.anchorOrder;
      anchorLabel = parentNote.anchorLabel;
    } else if (item.kind === "music") {
      // 音乐批注/歌词摘录不套用影视剧集坐标，默认也不防剧透折叠
      if (typeof input.anchorOrder === "number" && Number.isFinite(input.anchorOrder) && input.anchorOrder >= 0) {
        anchorOrder = Math.floor(input.anchorOrder);
      }
      anchorLabel = input.anchorLabel?.trim() ? input.anchorLabel.trim().slice(0, 80) : null;
    } else if (
      item.kind === "book" &&
      (input.chapter !== undefined || input.para !== undefined)
    ) {
      const fallbackChapter =
        actorPart && actorPart.progressValue >= BOOK_CHAPTER_STRIDE
          ? decodeBookProgress(actorPart.progressValue).chapterIndex
          : 0;
      const chapter =
        typeof input.chapter === "number" && Number.isFinite(input.chapter)
          ? Math.max(0, Math.floor(input.chapter))
          : fallbackChapter;
      const hasPara = typeof input.para === "number" && Number.isFinite(input.para);
      const para = hasPara ? Math.max(0, Math.floor(input.para!)) : 0;
      anchorOrder = encodeBookProgress(chapter, para);
      // 书籍带结构化章/段坐标时强制使用统一标签，避免自定义 anchor_label 导致同一句批注进度显示不一致
      anchorLabel =
        chapter > 0
          ? formatBookNoteAnchorLabel(chapter, hasPara ? para : undefined)
          : input.anchorLabel?.trim().slice(0, 80) || null;
    } else if (
      item.kind === "screen" &&
      (input.season !== undefined ||
        input.episode !== undefined ||
        input.positionSec !== undefined)
    ) {
      const parsed = parseScreenProgress({
        title: item.title,
        season: input.season,
        episode: input.episode,
        positionSec: input.positionSec,
      });
      anchorOrder = parsed.progressValue;
      anchorLabel = input.anchorLabel?.trim() || parsed.progressLabel || null;
    } else if (typeof input.anchorOrder === "number" && Number.isFinite(input.anchorOrder) && input.anchorOrder >= 0) {
      anchorOrder = Math.floor(input.anchorOrder);
      if (item.kind === "book" && anchorOrder >= BOOK_CHAPTER_STRIDE) {
        const decoded = decodeBookProgress(anchorOrder);
        anchorLabel = formatBookNoteAnchorLabel(decoded.chapterIndex, decoded.paraIndex);
      } else {
        anchorLabel = input.anchorLabel?.trim().slice(0, 80) || null;
      }
    } else if (input.anchorLabel && input.anchorLabel.trim()) {
      anchorLabel = input.anchorLabel.trim().slice(0, 80);
      if (item.kind === "book") {
        const parsed = parseBookProgressLabel(anchorLabel);
        anchorOrder = parsed.progressValue;
        if (parsed.chapterIndex > 0) {
          const hasExplicitPara = /第\s*\d{1,5}\s*段|\bP\d{1,5}\b/i.test(anchorLabel);
          anchorLabel = formatBookNoteAnchorLabel(
            parsed.chapterIndex,
            hasExplicitPara ? parsed.paraIndex : undefined,
          );
        }
      } else {
        const parsed = parseScreenProgress({ title: item.title, episodeTitle: anchorLabel, progress: anchorLabel });
        anchorOrder = parsed.progressValue;
      }
    } else if (actorPart && actorPart.progressValue > 0) {
      anchorOrder = actorPart.progressValue;
      if (item.kind === "book" && actorPart.progressValue >= BOOK_CHAPTER_STRIDE) {
        const decoded = decodeBookProgress(actorPart.progressValue);
        anchorLabel = formatBookNoteAnchorLabel(decoded.chapterIndex, decoded.paraIndex);
      } else {
        anchorLabel = actorPart.progressLabel;
      }
    }

    // 书房批注以原文摘录为第一锚点：若带 quoteText 且指向具体章节，写入时自动吸附到真正包含该引文的段落
    if (item.kind === "book" && quoteText && anchorOrder >= BOOK_CHAPTER_STRIDE && !parentNote) {
      const snapped = this.snapBookNoteAnchorInChapter(itemId, anchorOrder, quoteText);
      if (snapped) {
        anchorOrder = snapped.anchorOrder;
        anchorLabel = snapped.anchorLabel;
      }
    }

    const spoilerGuard =
      typeof input.spoilerGuard === "boolean"
        ? input.spoilerGuard
        : parentNote
          ? parentNote.spoilerGuard
          : item.kind === "music"
            ? false
            : anchorOrder > 0;

    const nowMs = this.deps.clock.now();
    const id = ulid(nowMs);
    this.deps.db
      .query(
        `INSERT INTO hub_notes
         (id, item_id, actor, note_type, anchor_order, anchor_label, quote_text, body, spoiler_guard, opened_by_other_at, reply_to_note_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        itemId,
        actor,
        noteType,
        anchorOrder,
        anchorLabel,
        quoteText,
        body.slice(0, 4000),
        spoilerGuard ? 1 : 0,
        resolvedReplyToNoteId,
        nowMs,
        nowMs,
      );

    this.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(nowMs, itemId);
    const row = this.deps.db.query("SELECT * FROM hub_notes WHERE id = ?").get(id) as HubNoteRow;
    const record = mapNoteRow(row);
    const collapsedBody = body.replace(/\s+/g, " ").trim();
    const bodyChars = Array.from(collapsedBody);
    const cleanExcerpt =
      bodyChars.length > 80
        ? `${bodyChars.slice(0, 80).join("")}…`
        : collapsedBody || null;
    if (actor === "resident") {
      // 先持久化未看标记再发射 SSE，避免前端收到 hub.updated 立即拉取 unseen 时扑空
      this.markResidentUpdate(itemId, "note", { emit: false });
      const userPart = this.getParticipant(itemId, "user");
      const lockedForUser = isSpoilerLocked({
        viewer: userPart,
        anchorOrder,
        spoilerGuard,
        isOwn: false,
      });
      const isReplyToUser = repliedToActor === "user" || parentNote?.actor === "user";
      if (this.deps.onNoteAddedByResident) {
        this.deps.onNoteAddedByResident({
          itemId,
          itemTitle: item.title,
          itemKind: item.kind,
          noteId: record.id,
          noteType,
          anchorLabel,
          replyToNoteId: resolvedReplyToNoteId,
          isReplyToUser,
          lockedForUser,
          bodyExcerpt: lockedForUser ? null : cleanExcerpt,
        });
      } else {
        this.deps.onUpdated?.(itemId);
      }
    } else {
      this.deps.onUpdated?.(itemId);
      const residentPart = this.getParticipant(itemId, "resident");
      const lockedForResident = isSpoilerLocked({
        viewer: residentPart,
        anchorOrder,
        spoilerGuard,
        isOwn: false,
      });
      this.deps.onNoteAddedByUser?.({
        itemId,
        itemTitle: item.title,
        itemKind: item.kind,
        noteId: record.id,
        noteType,
        anchorLabel,
        replyToNoteId: resolvedReplyToNoteId,
        repliedToActor: repliedToActor ?? parentNote?.actor ?? null,
        lockedForResident,
        bodyExcerpt: lockedForResident ? null : cleanExcerpt,
      });
    }
    return record;
  }

  updateNote(
    itemId: string,
    noteId: string,
    actor: HubActor,
    patch: {
      body?: string;
      quoteText?: string | null;
      anchorOrder?: number;
      anchorLabel?: string | null;
      spoilerGuard?: boolean;
    },
  ): HubNoteRecord {
    const row = this.deps.db
      .query("SELECT * FROM hub_notes WHERE id = ? AND item_id = ?")
      .get(noteId, itemId) as HubNoteRow | null;
    if (!row) {
      throw new HubError("NOTE_NOT_FOUND", "找不到这条批注", 404);
    }
    if (row.actor !== actor) {
      throw new HubError("FORBIDDEN", "只能修改自己写的批注", 403);
    }
    const existing = mapNoteRow(row);
    const body =
      patch.body !== undefined ? redactSecrets(patch.body.trim()).text.slice(0, 4000) : existing.body;
    if (!body) {
      throw new HubError("EMPTY_NOTE", "批注正文不能为空", 400);
    }
    const quoteText =
      patch.quoteText !== undefined
        ? typeof patch.quoteText === "string" && patch.quoteText.trim()
          ? redactSecrets(patch.quoteText.trim()).text.slice(0, 600)
          : null
        : existing.quoteText;
    let anchorLabel =
      patch.anchorLabel !== undefined
        ? typeof patch.anchorLabel === "string" && patch.anchorLabel.trim()
          ? patch.anchorLabel.trim().slice(0, 80)
          : null
        : existing.anchorLabel;
    let anchorOrder = existing.anchorOrder;
    const item = this.getItemById(itemId);
    if (item?.kind === "book" && !existing.replyToNoteId && !quoteText) {
      throw new HubError("QUOTE_REQUIRED", "书房批注需要保留正文引文（quoteText）", 400);
    }
    if (
      typeof patch.anchorOrder === "number" &&
      Number.isFinite(patch.anchorOrder) &&
      patch.anchorOrder >= 0
    ) {
      anchorOrder = Math.floor(patch.anchorOrder);
      if (item?.kind === "book" && anchorOrder >= BOOK_CHAPTER_STRIDE) {
        const decoded = decodeBookProgress(anchorOrder);
        anchorLabel = formatBookNoteAnchorLabel(decoded.chapterIndex, decoded.paraIndex);
      }
    } else if (patch.anchorLabel !== undefined) {
      // 修改或清空位置标签时同步重算防剧透坐标，避免 S1E01 改为 S1E08 后仍沿用旧坐标漏剧透
      if (!anchorLabel) {
        anchorOrder = 0;
      } else if (item?.kind === "screen") {
        const parsed = parseScreenProgress({
          title: item.title,
          episodeTitle: anchorLabel,
          progress: anchorLabel,
        });
        anchorOrder = parsed.progressValue;
      } else if (item?.kind === "book") {
        const parsed = parseBookProgressLabel(anchorLabel);
        anchorOrder = parsed.progressValue;
        if (parsed.chapterIndex > 0) {
          const hasExplicitPara = /第\s*\d{1,5}\s*段|\bP\d{1,5}\b/i.test(anchorLabel);
          anchorLabel = formatBookNoteAnchorLabel(
            parsed.chapterIndex,
            hasExplicitPara ? parsed.paraIndex : undefined,
          );
        }
      }
    }
    const spoilerGuard =
      typeof patch.spoilerGuard === "boolean" ? patch.spoilerGuard : existing.spoilerGuard;

    const nowMs = this.deps.clock.now();
    this.deps.db
      .query(
        `UPDATE hub_notes
         SET body = ?, quote_text = ?, anchor_order = ?, anchor_label = ?, spoiler_guard = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(body, quoteText, anchorOrder, anchorLabel, spoilerGuard ? 1 : 0, nowMs, noteId);
    this.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(nowMs, itemId);
    this.deps.onUpdated?.(itemId);
    const updated = this.deps.db.query("SELECT * FROM hub_notes WHERE id = ?").get(noteId) as HubNoteRow;
    return mapNoteRow(updated);
  }

  deleteNote(itemId: string, noteId: string, actor: HubActor): boolean {
    const row = this.deps.db
      .query("SELECT * FROM hub_notes WHERE id = ? AND item_id = ?")
      .get(noteId, itemId) as HubNoteRow | null;
    if (!row) return false;
    if (row.actor !== actor) {
      throw new HubError("FORBIDDEN", "只能删除自己写的批注", 403);
    }
    // 删掉主纸条时把挂在其下的接茬纸条提升为独立纸条，绝不丢失对方回复
    this.deps.db.query("UPDATE hub_notes SET reply_to_note_id = NULL WHERE reply_to_note_id = ?").run(noteId);
    this.deps.db.query("DELETE FROM hub_notes WHERE id = ?").run(noteId);
    this.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(this.deps.clock.now(), itemId);
    this.deps.onUpdated?.(itemId);
    return true;
  }

  /** 显式拆阅对方一条剧透折叠批注：写 opened_by_other_at 回执并返回全文 */
  openNote(itemId: string, noteId: string, viewer: HubActor): HubNoteView {
    const row = this.deps.db
      .query("SELECT * FROM hub_notes WHERE id = ? AND item_id = ?")
      .get(noteId, itemId) as HubNoteRow | null;
    if (!row) {
      throw new HubError("NOTE_NOT_FOUND", "找不到这条批注", 404);
    }
    let rec = mapNoteRow(row);
    if (rec.actor !== viewer && rec.openedByOtherAt === null) {
      const nowMs = this.deps.clock.now();
      this.deps.db
        .query("UPDATE hub_notes SET opened_by_other_at = ?, updated_at = ? WHERE id = ?")
        .run(nowMs, nowMs, noteId);
      rec = { ...rec, openedByOtherAt: nowMs, updatedAt: nowMs };
      this.deps.onUpdated?.(itemId);
      if (viewer === "user" && rec.actor === "resident") {
        const itemRow = this.deps.db
          .query("SELECT title FROM hub_items WHERE id = ?")
          .get(itemId) as { title?: string } | null;
        this.deps.onNoteOpenedByUser?.({
          itemId,
          itemTitle: itemRow?.title?.trim() || "架上作品",
          noteId: rec.id,
          anchorLabel: rec.anchorLabel,
        });
      }
    }
    return {
      id: rec.id,
      itemId: rec.itemId,
      actor: rec.actor,
      noteType: rec.noteType,
      anchorOrder: rec.anchorOrder,
      anchorLabel: rec.anchorLabel,
      spoilerGuard: rec.spoilerGuard,
      locked: false,
      quoteText: rec.quoteText,
      body: rec.body,
      openedByOtherAt: rec.openedByOtherAt,
      replyToNoteId: rec.replyToNoteId,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    };
  }

  /** 单次提前展开一条剧透折叠的分集剧情（不留回执） */
  revealPlot(itemId: string, plotId: string): HubPlotEntryView {
    const row = this.deps.db
      .query("SELECT * FROM hub_plot_entries WHERE id = ? AND item_id = ?")
      .get(plotId, itemId) as HubPlotRow | null;
    if (!row) {
      throw new HubError("PLOT_NOT_FOUND", "找不到这条分集剧情", 404);
    }
    const rec = mapPlotRow(row);
    return {
      id: rec.id,
      itemId: rec.itemId,
      anchorOrder: rec.anchorOrder,
      anchorLabel: rec.anchorLabel,
      source: rec.source,
      activitySessionId: rec.activitySessionId,
      locked: false,
      body: rec.body,
      createdAt: rec.createdAt,
    };
  }

  /** 读取一场伴看会话的原始标题、起止事件边界与兜底集号/进度 */
  private readSessionPlotContext(
    sessionId: string,
    itemTitle: string,
    itemMeta?: Pick<HubScreenMeta, "mediaType" | "sourceAliases">,
  ): {
    sessionTitle: string;
    startEventId: string | null;
    endEventId: string | null;
    fallbackProgressValue: number;
    fallbackEpisodeLabel: string;
  } {
    let fallbackProgressValue = 0;
    let fallbackEpisodeLabel = "正片";
    let sessionTitle = itemTitle;
    const sessionRow = this.deps.db
      .query("SELECT start_event_id, end_event_id, title, metadata FROM activity_sessions WHERE id = ?")
      .get(sessionId) as {
      start_event_id: string | null;
      end_event_id: string | null;
      title: string;
      metadata: string | null;
    } | null;
    if (sessionRow) {
      let meta: Record<string, unknown> | null = null;
      if (sessionRow.metadata) {
        try {
          const parsedMeta = JSON.parse(sessionRow.metadata);
          if (parsedMeta && typeof parsedMeta === "object" && !Array.isArray(parsedMeta)) {
            meta = parsedMeta as Record<string, unknown>;
          }
        } catch {
          // 忽略损坏 metadata
        }
      }
      const metaDrama = typeof meta?.dramaName === "string" ? meta.dramaName.trim() : "";
      const rowTitle = sessionRow.title?.trim() ?? "";
      sessionTitle = metaDrama || rowTitle || itemTitle;
      if (meta) {
        const parsed = parseScreenProgress({
          title: sessionTitle,
          season: typeof meta.season === "number" ? meta.season : undefined,
          episode: typeof meta.episode === "number" ? meta.episode : undefined,
          episodeTitle: typeof meta.episodeTitle === "string" ? meta.episodeTitle : undefined,
          progress: typeof meta.progress === "string" ? meta.progress : undefined,
          positionSec: typeof meta.positionSec === "number" ? meta.positionSec : undefined,
          mediaType: itemMeta?.mediaType,
          sourceAliases: itemMeta?.sourceAliases,
        });
        fallbackProgressValue = parsed.progressValue;
        fallbackEpisodeLabel = parsed.episodeGroupLabel;
      }
    }
    return {
      sessionTitle,
      startEventId: sessionRow?.start_event_id ?? null,
      endEventId: sessionRow?.end_event_id ?? null,
      fallbackProgressValue,
      fallbackEpisodeLabel,
    };
  }

  /** 跨场次收集同一作品同一分集（anchorLabel）的全部原始伴看片段，按时间正序合并去重 */
  private collectItemEpisodeSnippets(
    itemId: string,
    itemTitle: string,
    anchorLabel: string,
    extraSessionId?: string,
    itemMeta?: Pick<HubScreenMeta, "mediaType" | "sourceAliases">,
  ): { anchorOrder: number; snippets: string[]; sessionIds: string[]; resolvedAnchorLabel: string } {
    const linkedRows = this.deps.db
      .query(
        "SELECT activity_session_id FROM hub_activity_links WHERE item_id = ? ORDER BY created_at ASC",
      )
      .all(itemId) as Array<{ activity_session_id: string }>;
    const sessionIds: string[] = [];
    const seenSessions = new Set<string>();
    for (const r of linkedRows) {
      if (r.activity_session_id && !seenSessions.has(r.activity_session_id)) {
        seenSessions.add(r.activity_session_id);
        sessionIds.push(r.activity_session_id);
      }
    }
    if (extraSessionId && !seenSessions.has(extraSessionId)) {
      seenSessions.add(extraSessionId);
      sessionIds.push(extraSessionId);
    }

    // 电影作品历史旧记录可能曾被标为外语原名+年份（如 Possible Love 2026），重跑时自动归正匹配「正片」
    const targetAnchorLabel =
      itemMeta?.mediaType === "movie" &&
      parseScreenProgress({
        title: itemTitle,
        episodeTitle: anchorLabel,
        mediaType: itemMeta.mediaType,
        sourceAliases: itemMeta.sourceAliases,
      }).episodeGroupLabel === "正片"
        ? "正片"
        : anchorLabel;

    let maxOrder = 1;
    const snippets: string[] = [];
    const seenSnippets = new Set<string>();
    const allowedDramaTitles = [
      itemTitle,
      ...(Array.isArray(itemMeta?.sourceAliases) ? itemMeta!.sourceAliases : []),
    ];

    for (const sid of sessionIds) {
      const sessionCtx = this.readSessionPlotContext(sid, itemTitle, itemMeta);
      let groups = collectCinemaSessionPlotGroups(this.deps.db, {
        activitySessionId: sid,
        title: itemTitle,
        sinceEventId: sessionCtx.startEventId,
        untilEventId: sessionCtx.endEventId,
        fallbackProgressValue: sessionCtx.fallbackProgressValue,
        fallbackEpisodeLabel: sessionCtx.fallbackEpisodeLabel,
        mediaType: itemMeta?.mediaType,
        sourceAliases: itemMeta?.sourceAliases,
        allowedDramaTitles,
      });
      let matched =
        groups.find((g) => g.anchorLabel === targetAnchorLabel) ??
        groups.find((g) => g.anchorLabel === anchorLabel);
      if ((!matched || matched.snippets.length === 0) && sessionCtx.sessionTitle !== itemTitle) {
        groups = collectCinemaSessionPlotGroups(this.deps.db, {
          activitySessionId: sid,
          title: sessionCtx.sessionTitle,
          sinceEventId: sessionCtx.startEventId,
          untilEventId: sessionCtx.endEventId,
          fallbackProgressValue: sessionCtx.fallbackProgressValue,
          fallbackEpisodeLabel: sessionCtx.fallbackEpisodeLabel,
          mediaType: itemMeta?.mediaType,
          sourceAliases: itemMeta?.sourceAliases,
          allowedDramaTitles,
        });
        matched =
          groups.find((g) => g.anchorLabel === targetAnchorLabel) ??
          groups.find((g) => g.anchorLabel === anchorLabel);
      }
      if (!matched) continue;
      if (matched.anchorOrder > maxOrder) maxOrder = matched.anchorOrder;
      for (const s of matched.snippets) {
        const dedupeKey = s.replace(/^\[~?\d{1,2}:\d{2}(?::\d{2})?\]\s*/, "").trim();
        if (dedupeKey && !seenSnippets.has(dedupeKey)) {
          seenSnippets.add(dedupeKey);
          snippets.push(s);
        }
      }
    }

    return { anchorOrder: maxOrder, snippets, sessionIds, resolvedAnchorLabel: targetAnchorLabel };
  }

  /**
   * 手动从原场伴看记录重新总结单条分集剧情：
   * - 跨场次收集同作品同集的完整原始片段重算（绝不拿已截断的实录正文二次压缩）
   * - 仅在 digest 模型成功返回非空摘要时覆盖 body 与 source='cinema_digest'，并合并清理同集重复条目
   */
  async resynthesizePlot(
    itemId: string,
    plotId: string,
    opts: { signal?: AbortSignal; viewer?: HubActor } = {},
  ): Promise<HubPlotEntryView> {
    const item = this.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }
    const row = this.deps.db
      .query("SELECT * FROM hub_plot_entries WHERE id = ? AND item_id = ?")
      .get(plotId, itemId) as HubPlotRow | null;
    if (!row) {
      throw new HubError("PLOT_NOT_FOUND", "找不到这条分集剧情", 404);
    }
    if (this.resynthControllers.has(plotId)) {
      throw new HubError("PLOT_RESYNTH_IN_PROGRESS", "该集剧情正在重新总结中，请稍候", 409);
    }
    if (!this.deps.synthesizePlot || (this.deps.isDigestConfigured && !this.deps.isDigestConfigured())) {
      throw new HubError("DIGEST_NOT_CONFIGURED", "尚未配置摘要模型（请先在设置中配置 digest 槽位）", 400);
    }
    const sessionId = row.activity_session_id?.trim();
    if (!sessionId) {
      throw new HubError("PLOT_SOURCE_NOT_FOUND", "这条分集剧情缺少关联伴看场次，无法重新总结", 400);
    }

    const collected = this.collectItemEpisodeSnippets(
      itemId,
      item.title,
      row.anchor_label,
      sessionId,
      item.meta,
    );
    if (collected.snippets.length === 0) {
      throw new HubError("PLOT_SOURCE_EMPTY", "找不到该集对应的原始伴看记录，无法重新总结", 400);
    }

    const localAc = new AbortController();
    this.resynthControllers.set(plotId, localAc);
    const onParentAbort = () => localAc.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) localAc.abort(opts.signal.reason);
      else opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }

    const effectiveAnchorLabel = collected.resolvedAnchorLabel || row.anchor_label;
    const isMoviePlot = item.meta.mediaType === "movie" || effectiveAnchorLabel.trim() === "正片";
    let merged: string | null = null;
    try {
      merged = await this.deps.synthesizePlot({
        title: item.title,
        anchorLabel: effectiveAnchorLabel,
        snippets: collected.snippets,
        verifiedCharacters: item.meta.verifiedCharacters,
        castNames: item.meta.cast,
        isMovie: isMoviePlot,
        runtimeMin: typeof item.meta.runtimeMin === "number" ? item.meta.runtimeMin : undefined,
        signal: localAc.signal,
      });
    } catch {
      merged = null;
    } finally {
      opts.signal?.removeEventListener("abort", onParentAbort);
      if (this.resynthControllers.get(plotId) === localAc) {
        this.resynthControllers.delete(plotId);
      }
    }

    if (this.stopped || localAc.signal.aborted) {
      throw new HubError("PLOT_RESYNTH_ABORTED", "重新总结已取消", 502);
    }
    const cleaned = merged?.trim() ?? "";
    if (!cleaned) {
      throw new HubError("PLOT_SYNTHESIS_FAILED", "重新总结失败：摘要模型超时或返回错误，已保留原内容", 502);
    }

    const nextAnchorOrder = Math.max(row.anchor_order, collected.anchorOrder);
    let updatedChanges = 0;
    this.deps.db.transaction(() => {
      // 清理同作品同分集（含归正后的「正片」）由历史跨场次产生的冗余重复行，避免触发 UNIQUE(activity_session_id, anchor_label) 冲突
      this.deps.db
        .query("DELETE FROM hub_plot_entries WHERE item_id = ? AND anchor_label IN (?, ?) AND id != ?")
        .run(itemId, row.anchor_label, effectiveAnchorLabel, plotId);
      const updateRes = this.deps.db
        .query(
          `UPDATE hub_plot_entries
           SET body = ?, source = 'cinema_digest', anchor_order = ?, anchor_label = ?
           WHERE id = ? AND item_id = ?`,
        )
        .run(cleaned, nextAnchorOrder, effectiveAnchorLabel, plotId, itemId);
      updatedChanges = updateRes.changes;
    })();
    if (updatedChanges === 0) {
      throw new HubError("PLOT_NOT_FOUND", "找不到这条分集剧情（可能已被删除）", 404);
    }

    const nowMs = this.deps.clock.now();
    this.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(nowMs, itemId);
    this.deps.onUpdated?.(itemId);

    const updatedRow = this.deps.db
      .query("SELECT * FROM hub_plot_entries WHERE id = ? AND item_id = ?")
      .get(plotId, itemId) as HubPlotRow;
    const rec = mapPlotRow(updatedRow);
    const viewer = opts.viewer ?? "user";
    const viewerPart = this.getParticipant(itemId, viewer);
    const locked = isSpoilerLocked({
      viewer: viewerPart,
      anchorOrder: rec.anchorOrder,
      spoilerGuard: true,
      isOwn: false,
    });
    return {
      id: rec.id,
      itemId: rec.itemId,
      anchorOrder: rec.anchorOrder,
      anchorLabel: rec.anchorLabel,
      source: rec.source,
      activitySessionId: rec.activitySessionId,
      locked,
      body: locked ? null : rec.body,
      createdAt: rec.createdAt,
    };
  }

  /** 删除单条分集剧情（不动原始 events 伴看记录；若该场次已无剩余剧情则同步 plot_status='empty'） */
  deletePlot(itemId: string, plotId: string): boolean {
    const existing = this.deps.db
      .query("SELECT id, anchor_label, activity_session_id FROM hub_plot_entries WHERE id = ? AND item_id = ?")
      .get(plotId, itemId) as { id: string; anchor_label: string; activity_session_id: string | null } | null;
    if (!existing) return false;
    const ac = this.resynthControllers.get(plotId);
    if (ac) {
      ac.abort(new Error("PLOT_DELETED"));
      this.resynthControllers.delete(plotId);
    }
    const nowMs = this.deps.clock.now();
    this.deps.db
      .query("DELETE FROM hub_plot_entries WHERE id = ? AND item_id = ?")
      .run(plotId, itemId);
    const remainingRows = this.deps.db
      .query("SELECT anchor_label, activity_session_id FROM hub_plot_entries WHERE item_id = ?")
      .all(itemId) as Array<{ anchor_label: string; activity_session_id: string | null }>;
    const remainingSessionIds = new Set(
      remainingRows.map((r) => r.activity_session_id).filter((id): id is string => Boolean(id)),
    );
    const remainingAnchorLabels = new Set(remainingRows.map((r) => r.anchor_label));
    const doneLinks = this.deps.db
      .query("SELECT activity_session_id FROM hub_activity_links WHERE item_id = ? AND plot_status = 'done'")
      .all(itemId) as Array<{ activity_session_id: string }>;
    if (doneLinks.length > 0) {
      const itemRecord = this.getItemById(itemId);
      const itemTitle = itemRecord?.title ?? "";
      for (const link of doneLinks) {
        if (remainingSessionIds.has(link.activity_session_id)) continue;
        let shouldReset = remainingRows.length === 0 || link.activity_session_id === existing.activity_session_id;
        if (!shouldReset && itemTitle) {
          // 跨场次合并曾把旧场次剧情合并到其他场次 ID 上，检查其曾覆盖的分集是否均已不在剩余剧情里
          const ctx = this.readSessionPlotContext(link.activity_session_id, itemTitle, itemRecord?.meta);
          let groups = collectCinemaSessionPlotGroups(this.deps.db, {
            activitySessionId: link.activity_session_id,
            title: itemTitle,
            sinceEventId: ctx.startEventId,
            untilEventId: ctx.endEventId,
            fallbackProgressValue: ctx.fallbackProgressValue,
            fallbackEpisodeLabel: ctx.fallbackEpisodeLabel,
            mediaType: itemRecord?.meta.mediaType,
            sourceAliases: itemRecord?.meta.sourceAliases,
          });
          if (groups.length === 0 && ctx.sessionTitle !== itemTitle) {
            groups = collectCinemaSessionPlotGroups(this.deps.db, {
              activitySessionId: link.activity_session_id,
              title: ctx.sessionTitle,
              sinceEventId: ctx.startEventId,
              untilEventId: ctx.endEventId,
              fallbackProgressValue: ctx.fallbackProgressValue,
              fallbackEpisodeLabel: ctx.fallbackEpisodeLabel,
              mediaType: itemRecord?.meta.mediaType,
              sourceAliases: itemRecord?.meta.sourceAliases,
            });
          }
          if (groups.length > 0 && groups.every((g) => !remainingAnchorLabels.has(g.anchorLabel))) {
            shouldReset = true;
          }
        }
        if (shouldReset) {
          this.deps.db
            .query("UPDATE hub_activity_links SET plot_status = 'empty', updated_at = ? WHERE activity_session_id = ?")
            .run(nowMs, link.activity_session_id);
        }
      }
    }
    this.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(nowMs, itemId);
    this.deps.onUpdated?.(itemId);
    return true;
  }

  // ── Cinema 伴看联动：自动建档、推进双人进度、结束后合成分集剧情 ──────────

  syncCinemaSession(session: ActivitySessionView | null): HubItemRecord | null {
    if (!session || session.slug !== "cinema" || !this.isEnabled()) return null;
    const meta = session.metadata ?? {};
    const dramaName = typeof meta.dramaName === "string" ? meta.dramaName.trim() : "";
    const rawTitle = dramaName || (session.title ?? "").trim();
    if (isPlaceholderCinemaTitle(rawTitle)) return null;
    const cleanedCandidate = cleanEpisodeTitle(rawTitle);
    const safeTitle =
      cleanedCandidate && !isPlaceholderCinemaTitle(cleanedCandidate)
        ? cleanedCandidate
        : rawTitle;

    let item = this.findItemByTitle("screen", rawTitle);
    if (!item && safeTitle !== rawTitle) {
      item = this.findItemByTitle("screen", safeTitle);
    }
    let createdNewItem = false;
    if (!item) {
      const created = this.createItem({
        kind: "screen",
        title: safeTitle,
        createdBy: "user",
        autoEnrich: false,
      });
      item = created.item;
      createdNewItem = true;
    }

    const nowMs = this.deps.clock.now();
    this.deps.db
      .query(
        `INSERT INTO hub_activity_links (activity_session_id, item_id, plot_status, created_at, updated_at)
         VALUES (?, ?, 'none', ?, ?)
         ON CONFLICT(activity_session_id) DO UPDATE SET item_id = excluded.item_id, updated_at = excluded.updated_at`,
      )
      .run(session.id, item.id, nowMs, nowMs);

    // 同步伴看权威角色快照（当会话明确携带 verifiedCharacters 或 characters 数组时覆盖同步，支持删除与改名纠偏）
    const hasVerifiedField = Array.isArray(meta.verifiedCharacters);
    const hasCharactersField = Array.isArray(meta.characters);
    if (hasVerifiedField || hasCharactersField) {
      const incomingCharEntries: string[] = [];
      if (hasVerifiedField) {
        for (const raw of meta.verifiedCharacters as unknown[]) {
          if (typeof raw !== "string") continue;
          const clean = raw.replace(/^\s*-\s*/, "").trim();
          if (clean) incomingCharEntries.push(clean);
        }
      } else if (hasCharactersField) {
        for (const c of meta.characters as Array<Record<string, unknown>>) {
          if (!c || typeof c !== "object") continue;
          if (c.verified === false) continue;
          const name = typeof c.name === "string" ? c.name.trim() : "";
          if (!name) continue;
          const aliases = typeof c.aliases === "string" ? c.aliases.trim() : "";
          const relRaw =
            (typeof c.speechRelations === "string" && c.speechRelations.trim()) ||
            (typeof c.speech_relations === "string" && c.speech_relations.trim()) ||
            (typeof c.visualTraits === "string" && c.visualTraits.trim()) ||
            (typeof c.visual_traits === "string" && c.visual_traits.trim()) ||
            "";
          const rel = relRaw ? relRaw.slice(0, 60) : "";
          const entry = `${name}${aliases ? `（又称：${aliases}）` : ""}${rel ? ` - ${rel}` : ""}`;
          incomingCharEntries.push(entry);
        }
      }
      const extractBaseName = (entry: string): string =>
        entry.replace(/^\s*-\s*/, "").split(/[（(]|\s-\s/)[0]?.trim() || entry.trim();
      const byBase = new Map<string, string>();
      for (const inc of incomingCharEntries) {
        const key = extractBaseName(inc);
        byBase.set(key, inc);
      }
      const nextList = Array.from(byBase.values()).slice(0, 24);
      const prevList = item.meta.verifiedCharacters ?? [];
      if (JSON.stringify(nextList) !== JSON.stringify(prevList)) {
        const nextMeta: HubScreenMeta = { ...item.meta };
        if (nextList.length > 0) {
          nextMeta.verifiedCharacters = nextList;
        } else {
          delete nextMeta.verifiedCharacters;
        }
        this.deps.db
          .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify(nextMeta), nowMs, item.id);
        item = { ...item, meta: nextMeta };
      }
    }

    const rawParsed = parseScreenProgress({
      title: safeTitle,
      season: typeof meta.season === "number" ? meta.season : undefined,
      episode: typeof meta.episode === "number" ? meta.episode : undefined,
      episodeTitle: typeof meta.episodeTitle === "string" ? meta.episodeTitle : undefined,
      progress: typeof meta.progress === "string" ? meta.progress : undefined,
      positionSec: typeof meta.positionSec === "number" ? meta.positionSec : undefined,
      durationSec: typeof meta.durationSec === "number" ? meta.durationSec : undefined,
      mediaType: item.meta.mediaType,
      sourceAliases: item.meta.sourceAliases,
    });

    // 仅明确为电影且本轮无分集号时，按片长 ≥ 90% 自动标看过；避免剧集缺集号快照时把整部剧误标成 done
    const isMovieLike =
      item.meta.mediaType === "movie" && rawParsed.season === 0 && rawParsed.episode === 0;
    const knownDurationSec =
      rawParsed.durationSec ??
      (typeof item.meta.runtimeMin === "number" && item.meta.runtimeMin > 0
        ? item.meta.runtimeMin * 60
        : undefined);
    // 若秒数明显超出已知电影片长（如凌晨挂钟时间或异常 OCR 误报），退回无秒数进度，绝不锁死 progress_value 或误判看过
    const secExceedsMovieRuntime =
      isMovieLike &&
      typeof knownDurationSec === "number" &&
      knownDurationSec > 0 &&
      rawParsed.sec > Math.max(knownDurationSec * 1.25, knownDurationSec + 600);
    const parsed = secExceedsMovieRuntime
      ? parseScreenProgress({
          title: safeTitle,
          season: rawParsed.season,
          episode: rawParsed.episode,
          episodeTitle: typeof meta.episodeTitle === "string" ? meta.episodeTitle : undefined,
          durationSec: rawParsed.durationSec,
        })
      : rawParsed;
    const movieCompleted =
      isMovieLike &&
      typeof knownDurationSec === "number" &&
      knownDurationSec > 0 &&
      parsed.sec > 0 &&
      parsed.sec / knownDurationSec >= 0.9 &&
      parsed.sec <= Math.max(knownDurationSec * 1.25, knownDurationSec + 600);

    // 自动采集原生视频 App 观看来源（Spec 12 §4.2）：仅记录原生视频 App 的 appName/bundleId，保留用户手填链接不覆盖
    const windowOwner = typeof meta.windowOwner === "string" ? meta.windowOwner.trim() : "";
    const windowBundleId = typeof meta.windowBundleId === "string" ? meta.windowBundleId.trim() : "";
    if (
      meta.hasWindow !== false &&
      windowOwner &&
      windowBundleId &&
      isNativeVideoApp({ window_id: 0, owner: windowOwner, bundle_id: windowBundleId }) &&
      !(item.meta.watchSource?.kind === "openlist" && item.meta.watchSource.openlistPath)
    ) {
      const prevWs = item.meta.watchSource;
      const keepUrl = prevWs?.url ?? null;
      const keepUserEdited = prevWs?.userEdited === true;
      const keepUrlEdited = prevWs?.urlEdited;
      const keepAppEdited = prevWs?.appEdited;
      // 仅当用户显式编辑/锁定了桌面端 appName/bundleId（或旧记录仅含 userEdited+bundleId）时才禁止自动更新应用锚点；仅补填链接不锁应用锚点
      const appExplicitlyLocked =
        keepAppEdited === true ||
        (keepAppEdited === undefined &&
          keepUrlEdited === undefined &&
          keepUserEdited &&
          Boolean(prevWs?.bundleId));
      const canUpdateAppAnchor = !appExplicitlyLocked;
      const nextAppName = canUpdateAppAnchor ? windowOwner.slice(0, 80) : (prevWs?.appName ?? null);
      const nextBundleId = canUpdateAppAnchor ? windowBundleId.slice(0, 160) : (prevWs?.bundleId ?? null);
      const nextKind: "app" | "url" =
        keepUserEdited && prevWs?.kind === "url" && keepUrl && !nextBundleId ? "url" : "app";
      const wsChanged =
        !prevWs ||
        prevWs.kind !== nextKind ||
        (prevWs.appName ?? null) !== nextAppName ||
        (prevWs.bundleId ?? null) !== nextBundleId;
      if (wsChanged && nextBundleId) {
        const nextWs: HubWatchSource = {
          kind: nextKind,
          appName: nextAppName,
          bundleId: nextBundleId,
          url: keepUrl,
          updatedAt: nowMs,
          ...(keepUserEdited ? { userEdited: true } : {}),
          ...(keepUrlEdited !== undefined ? { urlEdited: keepUrlEdited } : {}),
          ...(keepAppEdited !== undefined ? { appEdited: keepAppEdited } : {}),
        };
        const nextMeta: HubScreenMeta = { ...item.meta, watchSource: nextWs };
        this.deps.db
          .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify(nextMeta), nowMs, item.id);
        item = { ...item, meta: nextMeta };
      }
    }

    const watchMode: HubParticipantMode = meta.watchMode === "solo" ? "solo" : "together";
    const actorsToSync: readonly HubActor[] =
      watchMode === "solo" ? (["user"] as const) : (["user", "resident"] as const);

    for (const actor of actorsToSync) {
      const existing = this.getParticipant(item.id, actor);
      const prevValue = existing?.progressValue ?? 0;
      const nextValue = Math.max(prevValue, parsed.progressValue);
      const nextLabel =
        parsed.progressValue >= prevValue && parsed.progressLabel
          ? parsed.progressLabel
          : existing?.progressLabel ?? (parsed.progressLabel || null);
      const nextStatus: HubParticipantStatus =
        existing?.status === "done" || movieCompleted ? "done" : "doing";

      this.upsertParticipant(item.id, actor, {
        status: nextStatus,
        mode: watchMode,
        progressValue: nextValue,
        progressLabel: nextLabel,
      });
    }

    if (createdNewItem) {
      this.setEnrichStatus(item.id, "pending");
      this.scheduleEnrich(item.id, { mergeDuplicateByExternalRef: true });
    }

    return this.getItemById(item.id);
  }

  /** 伴看结束回调：安排延迟 plotDelaySec 秒后基于实录合成分集剧情 */
  onCinemaSessionEnded(summary: CinemaEndedSummary): void {
    if (!this.isEnabled() || this.stopped) return;

    let linkRow = this.deps.db
      .query("SELECT item_id FROM hub_activity_links WHERE activity_session_id = ?")
      .get(summary.sessionId) as { item_id: string } | null;

    if (!linkRow && !isPlaceholderCinemaTitle(summary.title)) {
      let item = this.findItemByTitle("screen", summary.title);
      let createdNewItem = false;
      if (!item) {
        item = this.createItem({
          kind: "screen",
          title: summary.title,
          createdBy: "user",
          autoEnrich: false,
        }).item;
        createdNewItem = true;
      }
      if (summary.watchMode === "solo" && !this.getParticipant(item.id, "user")) {
        this.upsertParticipant(item.id, "user", { status: "doing", mode: "solo" });
      }
      const nowMs = this.deps.clock.now();
      this.deps.db
        .query(
          `INSERT INTO hub_activity_links (activity_session_id, item_id, plot_status, created_at, updated_at)
           VALUES (?, ?, 'scheduled', ?, ?)
           ON CONFLICT(activity_session_id) DO UPDATE SET item_id = excluded.item_id, plot_status = 'scheduled', updated_at = excluded.updated_at`,
        )
        .run(summary.sessionId, item.id, nowMs, nowMs);
      if (createdNewItem) {
        this.setEnrichStatus(item.id, "pending");
        this.scheduleEnrich(item.id, { mergeDuplicateByExternalRef: true });
      }
      linkRow = { item_id: item.id };
    }

    if (!linkRow) return;

    const nowMs = this.deps.clock.now();
    this.deps.db
      .query("UPDATE hub_activity_links SET plot_status = 'scheduled', updated_at = ? WHERE activity_session_id = ?")
      .run(nowMs, summary.sessionId);

    // 仅清除当前作品的挂起独看重跑，保留同场换剧前刚排队的旧剧冲刷
    this.pendingSoloPlotReruns.delete(`${summary.sessionId}::${linkRow.item_id}`);
    const prev = this.pendingPlotTimers.get(summary.sessionId);
    if (prev) clearTimeout(prev.timer);

    const delayMs = this.getHubConfig().plotDelaySec * 1000;
    const run = () => {
      this.pendingPlotTimers.delete(summary.sessionId);
      const prevJob = this.inFlightPlots.get(summary.sessionId);
      const job: Promise<void> = (prevJob ? prevJob.catch(() => undefined) : Promise.resolve())
        .then(() => {
          if (this.stopped) return;
          return this.synthesizeSessionPlots(summary).then(() => undefined);
        })
        .catch(() => undefined)
        .finally(() => {
          if (this.inFlightPlots.get(summary.sessionId) === job) {
            this.inFlightPlots.delete(summary.sessionId);
          }
        });
      this.inFlightPlots.set(summary.sessionId, job);
    };

    if (delayMs <= 0) {
      const timer = setTimeout(run, 0);
      this.pendingPlotTimers.set(summary.sessionId, { timer, summary });
    } else {
      const timer = setTimeout(run, delayMs);
      this.pendingPlotTimers.set(summary.sessionId, { timer, summary });
    }
  }

  /** 独看记录切集/换剧时立即触发分集剧情合成（同步锁定目标作品 ID，避免改链后串剧；与 inFlightPlots 互斥） */
  onCinemaSoloEpisodeCompleted(summary: CinemaEndedSummary): void {
    if (!this.isEnabled() || this.stopped) return;
    const hintTitle = (summary.filterDramaName || summary.title || "").trim();
    const resolvedItem =
      hintTitle && !isPlaceholderCinemaTitle(hintTitle)
        ? this.findItemByTitle("screen", hintTitle)
        : null;
    const linkFallback = resolvedItem
      ? null
      : (this.deps.db
          .query("SELECT item_id FROM hub_activity_links WHERE activity_session_id = ?")
          .get(summary.sessionId) as { item_id: string } | null);
    const targetItemId = resolvedItem?.id ?? linkFallback?.item_id;
    const rerunKey = `${summary.sessionId}::${targetItemId ?? ""}`;
    if (this.inFlightPlots.has(summary.sessionId)) {
      this.pendingSoloPlotReruns.set(rerunKey, { summary, targetItemId });
      return;
    }
    this.dispatchSoloPlotJob(summary, targetItemId);
  }

  private dispatchSoloPlotJob(summary: CinemaEndedSummary, targetItemId?: string): void {
    if (this.stopped) return;
    const job: Promise<void> = this.synthesizeSessionPlots(summary, {
      markLinkDone: false,
      targetItemId,
      filterDramaName: summary.filterDramaName,
    })
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        if (this.inFlightPlots.get(summary.sessionId) === job) {
          this.inFlightPlots.delete(summary.sessionId);
        }
        if (!this.stopped) {
          const prefix = `${summary.sessionId}::`;
          for (const [k, pending] of this.pendingSoloPlotReruns.entries()) {
            if (!k.startsWith(prefix)) continue;
            this.pendingSoloPlotReruns.delete(k);
            this.dispatchSoloPlotJob(pending.summary, pending.targetItemId);
            break;
          }
        }
      });
    this.inFlightPlots.set(summary.sessionId, job);
  }

  /** 立即执行某场伴看的分集剧情合成（幂等：同一场同一集无新增片段时不重复调模型） */
  async synthesizeSessionPlots(
    summary: CinemaEndedSummary,
    opts: { markLinkDone?: boolean; targetItemId?: string; filterDramaName?: string } = {},
  ): Promise<number> {
    const markLinkDone = opts.markLinkDone !== false;
    const linkRow = this.deps.db
      .query("SELECT item_id, plot_status FROM hub_activity_links WHERE activity_session_id = ?")
      .get(summary.sessionId) as { item_id: string; plot_status: string } | null;
    const targetItemId = opts.targetItemId ?? linkRow?.item_id;
    if (!targetItemId) return 0;

    const item = this.getItemById(targetItemId);
    if (!item) return 0;

    // 读 activity_sessions 拿本场兜底分集与进度（防止某些 digest 快照没带 episodeTitle）
    const sessionCtx = this.readSessionPlotContext(summary.sessionId, item.title, item.meta);
    const allowedDramaTitles = [
      item.title,
      ...(Array.isArray(item.meta.sourceAliases) ? item.meta.sourceAliases : []),
      ...(opts.filterDramaName ? [opts.filterDramaName] : []),
    ];

    const groups = collectCinemaSessionPlotGroups(this.deps.db, {
      activitySessionId: summary.sessionId,
      title: item.title,
      sinceEventId: summary.sinceEventId ?? sessionCtx.startEventId,
      untilEventId: summary.untilEventId ?? sessionCtx.endEventId,
      fallbackProgressValue: sessionCtx.fallbackProgressValue,
      fallbackEpisodeLabel: sessionCtx.fallbackEpisodeLabel,
      mediaType: item.meta.mediaType,
      sourceAliases: item.meta.sourceAliases,
      allowedDramaTitles,
    });

    const nowMs = this.deps.clock.now();
    if (groups.length === 0) {
      if (markLinkDone) {
        this.deps.db
          .query("UPDATE hub_activity_links SET plot_status = 'empty', updated_at = ? WHERE activity_session_id = ?")
          .run(nowMs, summary.sessionId);
      }
      return 0;
    }

    let inserted = 0;
    try {
      for (const group of groups) {
        const existingRows = this.deps.db
          .query(
            "SELECT id, anchor_order, activity_session_id FROM hub_plot_entries WHERE item_id = ? AND anchor_label = ? ORDER BY created_at ASC",
          )
          .all(item.id, group.anchorLabel) as Array<{
          id: string;
          anchor_order: number;
          activity_session_id: string | null;
        }>;
        if (markLinkDone && existingRows.length > 0 && linkRow?.plot_status === "done") {
          continue;
        }

        // 跨场次同集自动合并：若同一作品同一分集分多次观看，合并全部场次原始片段生成唯一完整梗概
        const collected = this.collectItemEpisodeSnippets(
          item.id,
          item.title,
          group.anchorLabel,
          summary.sessionId,
          item.meta,
        );
        const effectiveSnippets = collected.snippets.length > 0 ? collected.snippets : group.snippets;
        const sigKey = `${item.id}::${group.anchorLabel}::${summary.sessionId}`;
        const currentSig = computeSnippetsSig(effectiveSnippets);
        if (
          existingRows.some((r) => r.activity_session_id === summary.sessionId) &&
          this.lastSynthesizedPlotSig.get(sigKey) === currentSig
        ) {
          continue;
        }
        const effectiveOrder = Math.max(group.anchorOrder, collected.anchorOrder);
        const isMoviePlot = item.meta.mediaType === "movie" || group.anchorLabel.trim() === "正片";

        const built = await buildEpisodePlotBody({
          title: item.title,
          anchorLabel: group.anchorLabel,
          snippets: effectiveSnippets,
          verifiedCharacters: item.meta.verifiedCharacters,
          castNames: item.meta.cast,
          isMovie: isMoviePlot,
          runtimeMin: typeof item.meta.runtimeMin === "number" ? item.meta.runtimeMin : undefined,
          synthesizer: this.deps.synthesizePlot,
        });
        if (!built) continue;
        this.lastSynthesizedPlotSig.set(sigKey, currentSig);

        const plotNow = this.deps.clock.now();
        if (existingRows.length > 0) {
          const primary = existingRows[0]!;
          const nextOrder = Math.max(primary.anchor_order, effectiveOrder);
          this.deps.db.transaction(() => {
            if (existingRows.length > 1) {
              this.deps.db
                .query("DELETE FROM hub_plot_entries WHERE item_id = ? AND anchor_label = ? AND id != ?")
                .run(item.id, group.anchorLabel, primary.id);
            }
            this.deps.db
              .query(
                `UPDATE hub_plot_entries
                 SET body = ?, source = ?, anchor_order = ?, activity_session_id = ?
                 WHERE id = ? AND item_id = ?`,
              )
              .run(built.body, built.source, nextOrder, summary.sessionId, primary.id, item.id);
          })();
          inserted += 1;
        } else {
          this.deps.db
            .query(
              `INSERT OR IGNORE INTO hub_plot_entries
               (id, item_id, anchor_order, anchor_label, body, source, activity_session_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              ulid(plotNow),
              item.id,
              effectiveOrder,
              group.anchorLabel,
              built.body,
              built.source,
              summary.sessionId,
              plotNow,
            );
          inserted += 1;
        }
      }

      const doneAt = this.deps.clock.now();
      if (markLinkDone) {
        this.deps.db
          .query("UPDATE hub_activity_links SET plot_status = 'done', updated_at = ? WHERE activity_session_id = ?")
          .run(doneAt, summary.sessionId);
      }
      if (inserted > 0) {
        this.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(doneAt, item.id);
        this.deps.onUpdated?.(item.id);
      }
      return inserted;
    } catch {
      if (markLinkDone) {
        this.deps.db
          .query("UPDATE hub_activity_links SET plot_status = 'failed', updated_at = ? WHERE activity_session_id = ?")
          .run(this.deps.clock.now(), summary.sessionId);
      }
      return inserted;
    }
  }

  // ── 音乐架子（Phase 1b · 网易云单曲/专辑/歌单 + 双人主题歌单 + 自动归档晋升） ──

  private requireMusicService(): MusicService {
    if (!this.deps.music) {
      throw new HubError("MUSIC_UNAVAILABLE", "音乐服务未挂载", 400);
    }
    return this.deps.music;
  }

  async searchMusic(
    query: string,
    musicType: HubMusicType = "track",
    limit = 15,
  ): Promise<HubMusicSearchCandidate[]> {
    const music = this.requireMusicService();
    try {
      return await searchNeteaseMusicCandidates(music, query, musicType, limit);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HubError("MUSIC_SEARCH_FAILED", `网易云搜索失败：${redactSecrets(msg).text}`, 502);
    }
  }

  async listNeteasePlaylists(): Promise<MusicPlaylistSummary[]> {
    const music = this.requireMusicService();
    try {
      return await music.netease.listPlaylists();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HubError("MUSIC_PLAYLIST_LIST_FAILED", `获取网易云歌单失败：${redactSecrets(msg).text}`, 502);
    }
  }

  private scheduleMusicEnrich(itemId: string, opts?: { fallbackCoverUrl?: string }): void {
    const job = this.enrichMusicItem(itemId, opts).catch(() => null);
    this.inFlightEnrich.set(itemId, job);
    void job.finally(() => {
      if (this.inFlightEnrich.get(itemId) === job) {
        this.inFlightEnrich.delete(itemId);
      }
    });
  }

  private scheduleMusicCoverDownload(itemId: string, coverUrl?: string): void {
    if (!coverUrl) return;
    const job = (async () => {
      const latest = this.getItemById(itemId);
      if (!latest || latest.coverMediaHash || latest.lockedFields.includes("cover_media_hash")) {
        return latest;
      }
      const hash = await downloadMusicCover(coverUrl, this.deps.media, this.deps.clock.now(), {
        fetchImpl: this.deps.fetchImpl,
      });
      if (!hash || this.stopped) return this.getItemById(itemId);
      const again = this.getItemById(itemId);
      if (!again || again.coverMediaHash || again.lockedFields.includes("cover_media_hash")) {
        return again;
      }
      const nowMs = this.deps.clock.now();
      this.deps.db
        .query("UPDATE hub_items SET cover_media_hash = ?, updated_at = ? WHERE id = ?")
        .run(hash, nowMs, itemId);
      this.deps.onUpdated?.(itemId);
      return this.getItemById(itemId);
    })().catch(() => null);
    this.inFlightEnrich.set(itemId, job);
    void job.finally(() => {
      if (this.inFlightEnrich.get(itemId) === job) {
        this.inFlightEnrich.delete(itemId);
      }
    });
  }

  async enrichMusicItem(
    itemId: string,
    opts: { fallbackCoverUrl?: string; signal?: AbortSignal } = {},
  ): Promise<HubItemRecord | null> {
    const existing = this.getItemById(itemId);
    if (!existing) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }
    if (existing.kind !== "music") return existing;
    if (existing.meta.isCustomPlaylist) return existing;

    const musicType: HubMusicType = isValidHubMusicType(existing.meta.musicType)
      ? existing.meta.musicType
      : "track";
    const neteaseId =
      existing.meta.neteaseId ||
      (existing.externalRef ? normalizeNeteaseId(existing.externalRef) : "");
    if (!neteaseId || !/^\d+$/.test(neteaseId)) {
      this.setEnrichStatus(itemId, "not_found");
      return this.getItemById(itemId);
    }

    const music = this.deps.music;
    if (!music || !(await music.netease.isAvailable())) {
      this.setEnrichStatus(itemId, "failed");
      return this.getItemById(itemId);
    }

    const mySeq = this.cancelInFlightEnrich(itemId, "ENRICH_SUPERSEDED");
    const localAc = new AbortController();
    this.enrichControllers.set(itemId, localAc);
    const onParentAbort = () => localAc.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) localAc.abort(opts.signal.reason);
      else opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }
    const isStillCurrent = () =>
      !this.stopped && !localAc.signal.aborted && this.enrichSeq.get(itemId) === mySeq;

    try {
      this.setEnrichStatus(itemId, "pending");
      const details = await fetchNeteaseHubDetails(music, musicType, neteaseId);
      if (!isStillCurrent()) return this.getItemById(itemId);

      const coverSourceUrl = details?.coverUrl ?? opts.fallbackCoverUrl;
      let downloadedCoverHash: string | null = null;
      const beforeCover = this.getItemById(itemId);
      if (!beforeCover) return null;
      if (!beforeCover.lockedFields.includes("cover_media_hash") && coverSourceUrl) {
        downloadedCoverHash = await downloadMusicCover(
          coverSourceUrl,
          this.deps.media,
          this.deps.clock.now(),
          { fetchImpl: this.deps.fetchImpl, signal: localAc.signal },
        );
      }

      if (!isStillCurrent()) return this.getItemById(itemId);
      const latest = this.getItemById(itemId);
      if (!latest) return null;

      if (!details) {
        if (downloadedCoverHash && !latest.coverMediaHash) {
          const nowMs = this.deps.clock.now();
          this.deps.db
            .query("UPDATE hub_items SET cover_media_hash = ?, enrich_status = 'done', enriched_at = ?, updated_at = ? WHERE id = ?")
            .run(downloadedCoverHash, nowMs, nowMs, itemId);
          this.deps.onUpdated?.(itemId);
        } else {
          this.setEnrichStatus(itemId, "not_found");
        }
        return this.getItemById(itemId);
      }

      const locked = new Set(latest.lockedFields);
      const nextTitle = !locked.has("title") && details.title ? details.title : latest.title;
      const nextSubtitle = !locked.has("subtitle") ? details.subtitle : latest.subtitle;
      const nextCreator = !locked.has("creator") ? details.creator : latest.creator;
      const nextYear = !locked.has("year") ? details.year : latest.year;
      const nextOverview = !locked.has("overview") ? details.overview : latest.overview;
      const nextTags = !locked.has("tags") && details.tags.length > 0 ? details.tags : latest.tags;
      const nextExternalRef = !locked.has("external_ref") ? details.externalRef : latest.externalRef;
      const nextCoverHash =
        !locked.has("cover_media_hash") && downloadedCoverHash
          ? downloadedCoverHash
          : latest.coverMediaHash;
      const mergedMeta: HubItemMeta = {
        ...latest.meta,
        ...details.meta,
      };
      const nowMs = this.deps.clock.now();

      this.deps.db
        .query(
          `UPDATE hub_items
           SET title = ?, subtitle = ?, creator = ?, year = ?, overview = ?,
               cover_media_hash = ?, tags_json = ?, external_ref = ?,
               meta_json = ?, match_key = ?, enrich_status = 'done', enriched_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextTitle,
          nextSubtitle,
          nextCreator,
          nextYear,
          nextOverview,
          nextCoverHash,
          JSON.stringify(nextTags),
          nextExternalRef,
          JSON.stringify(mergedMeta),
          normalizeMatchKey(nextTitle),
          nowMs,
          nowMs,
          itemId,
        );
      this.deps.onUpdated?.(itemId);
      return this.getItemById(itemId);
    } catch {
      if (isStillCurrent() && this.getItemById(itemId)) {
        this.setEnrichStatus(itemId, "failed");
      }
      return this.getItemById(itemId);
    } finally {
      opts.signal?.removeEventListener("abort", onParentAbort);
      if (this.enrichControllers.get(itemId) === localAc) {
        this.enrichControllers.delete(itemId);
      }
    }
  }

  /** 拉取单曲网易云同步歌词（用于详情页展阅与一键摘录） */
  async getMusicLyrics(itemId: string): Promise<HubMusicLyricsView> {
    const item = this.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }
    if (item.kind !== "music" || item.meta.musicType !== "track") {
      throw new HubError("INVALID_MUSIC_TYPE", "仅单曲支持读取歌词", 400);
    }
    const neteaseId =
      item.meta.neteaseId || (item.externalRef ? normalizeNeteaseId(item.externalRef) : "");
    if (!neteaseId) {
      return { itemId, neteaseId: "", rawLrc: null, lines: [] };
    }
    const music = this.requireMusicService();
    const res = await fetchNeteaseTrackLyrics(music, neteaseId);
    return { itemId, neteaseId, ...res };
  }

  /** 向双人主题歌单添加一支网易云单曲（按 neteaseId 去重，上限 200 首） */
  async addMusicPlaylistTrack(
    itemId: string,
    input: {
      neteaseId: string;
      title?: string;
      artist?: string;
      album?: string;
      durationSec?: number;
      coverUrl?: string;
    },
    actor: HubActor,
  ): Promise<HubItemRecord> {
    const item = this.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这个歌单", 404);
    }
    if (item.kind !== "music" || item.meta.musicType !== "playlist" || !item.meta.isCustomPlaylist) {
      throw new HubError("NOT_CUSTOM_PLAYLIST", "仅双人主题歌单支持手动增删曲目", 400);
    }
    const cleanId = normalizeNeteaseId(input.neteaseId);
    if (!cleanId || !/^\d+$/.test(cleanId)) {
      throw new HubError("INVALID_NETEASE_ID", "请提供有效的网易云单曲 ID", 400);
    }

    const existingTracks = Array.isArray(item.meta.tracks) ? [...item.meta.tracks] : [];
    if (existingTracks.some((t) => normalizeNeteaseId(t.neteaseId || t.id) === cleanId)) {
      return item;
    }
    if (existingTracks.length >= 200) {
      throw new HubError("PLAYLIST_FULL", "双人主题歌单最多收录 200 首曲目", 400);
    }

    let resolvedTitle = input.title?.trim() || "";
    let resolvedArtist = input.artist?.trim() || "";
    let resolvedAlbum = input.album?.trim() || undefined;
    let resolvedDuration = input.durationSec;
    let resolvedCoverUrl = input.coverUrl?.trim() || undefined;

    if ((!resolvedTitle || !resolvedArtist || !resolvedCoverUrl) && this.deps.music) {
      try {
        const meta = await this.deps.music.netease.getSongMetadata(cleanId);
        if (meta) {
          resolvedTitle = resolvedTitle || meta.title;
          resolvedArtist = resolvedArtist || meta.artist;
          resolvedAlbum = resolvedAlbum || meta.album;
          resolvedDuration = resolvedDuration ?? meta.durationSec;
          resolvedCoverUrl = resolvedCoverUrl || meta.coverUrl;
        }
      } catch {
        // 补全失败时沿用传入基础信息
      }
    }

    const nowMs = this.deps.clock.now();
    const entry: HubMusicTrackEntry = {
      id: `netease:${cleanId}`,
      neteaseId: cleanId,
      title: resolvedTitle || `曲目 ${cleanId}`,
      artist: resolvedArtist || "未知歌手",
      ...(resolvedAlbum ? { album: resolvedAlbum } : {}),
      ...(typeof resolvedDuration === "number" && Number.isFinite(resolvedDuration) && resolvedDuration > 0
        ? { durationSec: Math.round(resolvedDuration) }
        : {}),
      ...(resolvedCoverUrl ? { coverUrl: resolvedCoverUrl } : {}),
      addedBy: actor,
      addedAt: nowMs,
    };

    const nextTracks = [...existingTracks, entry];
    const nextMeta: HubItemMeta = {
      ...item.meta,
      trackCount: nextTracks.length,
      tracks: nextTracks,
    };

    this.deps.db
      .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextMeta), nowMs, itemId);
    this.deps.onUpdated?.(itemId);

    if (!item.coverMediaHash && resolvedCoverUrl) {
      this.scheduleMusicCoverDownload(itemId, resolvedCoverUrl);
    }

    return this.getItemById(itemId)!;
  }

  /** 从双人主题歌单移除一支曲目 */
  removeMusicPlaylistTrack(itemId: string, trackId: string): HubItemRecord {
    const item = this.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这个歌单", 404);
    }
    if (item.kind !== "music" || item.meta.musicType !== "playlist" || !item.meta.isCustomPlaylist) {
      throw new HubError("NOT_CUSTOM_PLAYLIST", "仅双人主题歌单支持手动增删曲目", 400);
    }
    const cleanId = normalizeNeteaseId(trackId);
    const existingTracks = Array.isArray(item.meta.tracks) ? item.meta.tracks : [];
    const nextTracks = existingTracks.filter(
      (t) => normalizeNeteaseId(t.neteaseId || t.id) !== cleanId,
    );
    if (nextTracks.length === existingTracks.length) {
      return item;
    }
    const nowMs = this.deps.clock.now();
    const nextMeta: HubItemMeta = {
      ...item.meta,
      trackCount: nextTracks.length,
      tracks: nextTracks,
    };
    this.deps.db
      .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextMeta), nowMs, itemId);
    this.deps.onUpdated?.(itemId);
    return this.getItemById(itemId)!;
  }

  /** 一键将架子上的单曲、专辑或歌单送入迷你唱片胶囊播放 */
  async playMusicItem(
    itemId: string,
    opts?: { trackId?: string },
  ): Promise<MusicPlaybackState> {
    const item = this.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这条音乐", 404);
    }
    if (item.kind !== "music") {
      throw new HubError("INVALID_KIND", "仅音乐品类支持送入唱片角播放", 400);
    }
    const music = this.requireMusicService();
    const musicType: HubMusicType = isValidHubMusicType(item.meta.musicType)
      ? item.meta.musicType
      : "track";

    if (musicType === "track") {
      const neteaseId =
        item.meta.neteaseId || (item.externalRef ? normalizeNeteaseId(item.externalRef) : "");
      if (!neteaseId) {
        throw new HubError("MISSING_NETEASE_ID", "该曲目缺少网易云编号，无法播放", 400);
      }
      const hint: MusicTrack = {
        id: `netease:${neteaseId}`,
        source: "netease",
        title: item.title,
        artist: item.creator || "未知歌手",
        ...(item.meta.albumName ? { album: item.meta.albumName } : {}),
        ...(item.meta.durationSec ? { durationSec: item.meta.durationSec } : {}),
      };
      music.rememberTracks([hint]);
      const resolved = await music.resolveTrack(hint.id, hint);
      const prevQueue = music.getState().queue;
      const nextQueue = prevQueue.some((q) => q.id === resolved.id)
        ? prevQueue
        : [resolved, ...prevQueue].slice(0, 100);
      return music.updateState(
        {
          soundTrackMode: "music",
          isPlaying: true,
          currentTrack: resolved,
          queue: nextQueue,
          positionSec: 0,
          durationSec: resolved.durationSec ?? 0,
          reason: null,
        },
        { emitter: "client" },
      );
    }

    const tracks = Array.isArray(item.meta.tracks) ? item.meta.tracks : [];
    if (tracks.length === 0) {
      throw new HubError("EMPTY_TRACKS", "当前专辑或歌单里还没有可播放的曲目", 400);
    }

    const queue: MusicTrack[] = tracks.slice(0, 100).map((t) => {
      const cleanId = normalizeNeteaseId(
        (typeof t.neteaseId === "string" && t.neteaseId) ||
          (typeof t.id === "string" ? t.id : ""),
      );
      return {
        id: typeof t.id === "string" && t.id.startsWith("netease:") ? t.id : `netease:${cleanId}`,
        source: "netease",
        title: t.title,
        artist: t.artist || "未知歌手",
        ...(t.album ? { album: t.album } : {}),
        ...(t.durationSec ? { durationSec: t.durationSec } : {}),
        ...(t.coverUrl ? { coverUrl: t.coverUrl } : {}),
      };
    });
    music.rememberTracks(queue);

    const requestedClean = opts?.trackId ? normalizeNeteaseId(opts.trackId) : "";
    const target =
      (requestedClean
        ? queue.find((q) => normalizeNeteaseId(q.id) === requestedClean)
        : undefined) ?? queue[0]!;

    const resolved = await music.resolveTrack(target.id, target);
    return music.updateState(
      {
        soundTrackMode: "music",
        isPlaying: true,
        currentTrack: resolved,
        queue,
        positionSec: 0,
        durationSec: resolved.durationSec ?? 0,
        reason: null,
      },
      { emitter: "client" },
    );
  }

  // ── 书房（Phase 2：纯手账建档 + EPUB/TXT/MD 电子书解析与读取） ───────────

  private createBookItemInternal(input: {
    title: string;
    subtitle?: string | null;
    creator?: string | null;
    year?: number | null;
    overview?: string | null;
    tags?: string[];
    externalRef?: string | null;
    memoryThreadPath?: string | null;
    createdBy: HubActor;
    status?: HubParticipantStatus;
    recommendationNote?: string | null;
    isbn?: string | null;
    publisher?: string | null;
  }): HubItemSummary {
    const title = (input.title ?? "").trim();
    if (!title) {
      throw new HubError("INVALID_TITLE", "书名不能为空", 400);
    }

    const nowMs = this.deps.clock.now();
    const id = ulid(nowMs);
    const matchKey = normalizeMatchKey(title);
    const locked = new Set<string>();
    const subtitle = typeof input.subtitle === "string" && input.subtitle.trim() ? input.subtitle.trim() : null;
    if (subtitle !== null) locked.add("subtitle");
    const creator = typeof input.creator === "string" && input.creator.trim() ? input.creator.trim() : null;
    if (creator !== null) locked.add("creator");
    const year =
      typeof input.year === "number" && Number.isFinite(input.year) && input.year >= 1400 && input.year <= 2100
        ? Math.floor(input.year)
        : null;
    if (year !== null) locked.add("year");
    const overview = typeof input.overview === "string" && input.overview.trim() ? input.overview.trim() : null;
    if (overview !== null) locked.add("overview");
    const tags = Array.isArray(input.tags)
      ? input.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim())
      : [];
    if (tags.length > 0) locked.add("tags");
    const externalRef =
      typeof input.externalRef === "string" && input.externalRef.trim() ? input.externalRef.trim() : null;
    if (externalRef !== null) locked.add("external_ref");
    const memoryThreadPath = normalizeMemoryThreadPath(input.memoryThreadPath);

    const isbn = typeof input.isbn === "string" && input.isbn.trim() ? input.isbn.trim().slice(0, 40) : undefined;
    const publisher =
      typeof input.publisher === "string" && input.publisher.trim() ? input.publisher.trim().slice(0, 120) : undefined;
    const meta: HubBookMeta = {
      hasContent: false,
      ...(isbn ? { isbn } : {}),
      ...(publisher ? { publisher } : {}),
    };

    this.deps.db
      .query(
        `INSERT INTO hub_items
         (id, kind, title, subtitle, creator, year, overview, cover_media_hash, tags_json, local_path, external_ref, memory_thread_path, meta_json, match_key, locked_fields_json, enrich_status, enriched_at, created_by, created_at, updated_at)
         VALUES (?, 'book', ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, 'done', ?, ?, ?, ?)`,
      )
      .run(
        id,
        title,
        subtitle,
        creator,
        year,
        overview,
        JSON.stringify(tags),
        externalRef,
        memoryThreadPath,
        JSON.stringify(meta),
        matchKey,
        JSON.stringify(Array.from(locked)),
        nowMs,
        input.createdBy,
        nowMs,
        nowMs,
      );

    if (input.status && isValidParticipantStatus(input.status)) {
      this.upsertParticipant(id, input.createdBy, {
        status: input.status,
        ...(input.recommendationNote
          ? { recommendedBy: input.createdBy, recommendationNote: input.recommendationNote }
          : {}),
      });
    }

    this.deps.onUpdated?.(id);
    return this.getItemSummary(id)!;
  }

  /** 上传或更换任意作品的封面图（写入 media/ 并锁定 cover_media_hash） */
  async uploadItemCover(
    itemId: string,
    bytes: Uint8Array,
    mimeType: string,
    filename?: string,
  ): Promise<HubItemRecord> {
    const existing = this.getItemById(itemId);
    if (!existing) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }
    if (!bytes || bytes.byteLength === 0) {
      throw new HubError("EMPTY_FILE", "封面图片不能为空", 400);
    }
    if (bytes.byteLength > 10 * 1024 * 1024) {
      throw new HubError("COVER_TOO_LARGE", "封面图片不能超过 10 MB", 400);
    }
    const lowerMime = (mimeType || "").toLowerCase().trim();
    const ext =
      lowerMime === "image/png" || filename?.toLowerCase().endsWith(".png")
        ? "png"
        : lowerMime === "image/webp" || filename?.toLowerCase().endsWith(".webp")
          ? "webp"
          : lowerMime === "image/gif" || filename?.toLowerCase().endsWith(".gif")
            ? "gif"
            : lowerMime === "image/jpeg" ||
                lowerMime === "image/jpg" ||
                filename?.toLowerCase().endsWith(".jpg") ||
                filename?.toLowerCase().endsWith(".jpeg")
              ? "jpg"
              : null;
    if (!ext) {
      throw new HubError("UNSUPPORTED_COVER_FORMAT", "封面仅支持 JPG、PNG、WebP 或 GIF 图片", 400);
    }
    const normalizedMime =
      ext === "png"
        ? "image/png"
        : ext === "webp"
          ? "image/webp"
          : ext === "gif"
            ? "image/gif"
            : "image/jpeg";

    const nowMs = this.deps.clock.now();
    const asset = await this.deps.media.save({
      bytes,
      mimeType: normalizedMime,
      origin: "hub_cover",
      pinned: true,
      nowMs,
    });
    const locked = new Set(existing.lockedFields);
    locked.add("cover_media_hash");
    if (existing.kind === "book") {
      this.spineBackfillAttempted.delete(itemId);
      const spineStyle = await extractBookSpineStyle(bytes, normalizedMime, itemId);
      const nextMeta: HubBookMeta = {
        ...(existing.meta as HubBookMeta),
        spineStyle,
      };
      this.deps.db
        .query(
          "UPDATE hub_items SET cover_media_hash = ?, meta_json = ?, locked_fields_json = ?, updated_at = ? WHERE id = ?",
        )
        .run(asset.hash, JSON.stringify(nextMeta), JSON.stringify(Array.from(locked)), nowMs, itemId);
    } else {
      this.deps.db
        .query(
          "UPDATE hub_items SET cover_media_hash = ?, locked_fields_json = ?, updated_at = ? WHERE id = ?",
        )
        .run(asset.hash, JSON.stringify(Array.from(locked)), nowMs, itemId);
    }
    this.deps.onUpdated?.(itemId);
    return this.getItemById(itemId)!;
  }

  private resolveAllowedLibraryFile(rawFilePath: string): string {
    const trimmed = rawFilePath.trim();
    if (!trimmed) {
      throw new HubError("INVALID_PATH", "本地电子书路径不能为空", 400);
    }
    const allowedDirs = this.getHubConfig().libraryDirs;
    if (allowedDirs.length === 0) {
      throw new HubError(
        "LIBRARY_DIR_NOT_CONFIGURED",
        "尚未在配置 hub.libraryDirs 中授权本机电子书目录，请改用文件上传或先配置目录白名单",
        403,
      );
    }
    const resolvedTarget = path.resolve(trimmed);
    if (!existsSync(resolvedTarget)) {
      throw new HubError("FILE_NOT_FOUND", "找不到指定的本地电子书文件", 404);
    }
    let realTarget: string;
    try {
      realTarget = realpathSync(resolvedTarget);
    } catch {
      throw new HubError("FILE_NOT_FOUND", "无法访问指定的本地电子书文件", 404);
    }
    let allowed = false;
    for (const dir of allowedDirs) {
      try {
        const realDir = realpathSync(path.resolve(dir));
        if (realTarget === realDir || realTarget.startsWith(`${realDir}${path.sep}`)) {
          allowed = true;
          break;
        }
      } catch {
        // 忽略不存在的白名单目录
      }
    }
    if (!allowed) {
      throw new HubError("PATH_NOT_ALLOWED", "该文件不在 hub.libraryDirs 授权目录内，已拒绝访问", 403);
    }
    const st = statSync(realTarget);
    if (!st.isFile()) {
      throw new HubError("INVALID_PATH", "路径指向的不是普通文件", 400);
    }
    return realTarget;
  }

  private persistParsedBookChapters(itemId: string, parsed: ParsedBookResult): void {
    const tx = this.deps.db.transaction(() => {
      this.deps.db.query("DELETE FROM hub_book_chapters WHERE item_id = ?").run(itemId);
      const stmt = this.deps.db.query(
        `INSERT INTO hub_book_chapters
         (item_id, chapter_index, title, char_count, para_count, content_json, source_hash, depth)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const ch of parsed.chapters) {
        stmt.run(
          itemId,
          ch.chapterIndex,
          ch.title,
          ch.charCount,
          ch.paraCount,
          JSON.stringify(ch.paragraphs),
          parsed.sourceHash,
          ch.depth ?? 0,
        );
      }
    });
    tx();
    this.tocDepthBackfilled.add(itemId);
  }

  private async persistParsedBookImages(images: ParsedBookImage[], nowMs: number): Promise<void> {
    for (const img of images) {
      try {
        await this.deps.media.save({
          bytes: img.bytes,
          mimeType: img.mimeType,
          origin: "hub_book_image",
          pinned: true,
          nowMs,
        });
      } catch {
        // 单张插图入库失败不阻断正文导入
      }
    }
  }

  /**
   * 导入电子书（.epub / .txt / .md）：
   * - 支持客户端上传 bytes（托管至 <dataDir>/library/books/<itemId>/source.<ext>）
   * - 或从 config.hub.libraryDirs 授权目录直接按路径导入
   * - 可新建作品，也可通过 itemId 挂载到已有纸质书档案
   */
  async importBookFile(input: {
    itemId?: string;
    bytes?: Uint8Array;
    filename?: string;
    localFilePath?: string;
    title?: string;
    creator?: string;
    status?: HubParticipantStatus;
    createdBy?: HubActor;
  }): Promise<HubItemSummary> {
    const cfg = this.getHubConfig().book;
    const maxBytes = cfg.maxFileSizeMb * 1024 * 1024;
    const createdBy: HubActor = input.createdBy === "resident" ? "resident" : "user";

    let rawBytes: Uint8Array;
    let filename: string;
    let externalReadOnlyPath: string | null = null;

    if (input.bytes) {
      rawBytes = input.bytes;
      filename = (input.filename ?? "").trim() || "book.txt";
    } else if (input.localFilePath) {
      const realPath = this.resolveAllowedLibraryFile(input.localFilePath);
      const st = statSync(realPath);
      if (st.size > maxBytes) {
        throw new HubError("BOOK_TOO_LARGE", `电子书体积超过上限（最大 ${cfg.maxFileSizeMb} MB）`, 400);
      }
      rawBytes = new Uint8Array(readFileSync(realPath));
      filename = path.basename(realPath);
      externalReadOnlyPath = realPath;
    } else {
      throw new HubError("MISSING_FILE", "请上传电子书文件或提供授权目录内的本地路径", 400);
    }

    if (rawBytes.byteLength === 0) {
      throw new HubError("EMPTY_FILE", "电子书文件为空", 400);
    }
    if (rawBytes.byteLength > maxBytes) {
      throw new HubError("BOOK_TOO_LARGE", `电子书体积超过上限（最大 ${cfg.maxFileSizeMb} MB）`, 400);
    }

    const format = inferBookFormatFromFilename(filename);
    if (!format) {
      throw new HubError("UNSUPPORTED_BOOK_FORMAT", "目前仅支持导入 .epub、.txt 或 .md 电子书", 400);
    }

    const parsed = parseBookBytes(rawBytes, filename, format);
    const nowMs = this.deps.clock.now();

    let item: HubItemRecord;
    let isNew = false;

    if (input.itemId) {
      const existing = this.getItemById(input.itemId);
      if (!existing) {
        throw new HubError("ITEM_NOT_FOUND", "找不到要挂载电子书的目标书籍", 404);
      }
      if (existing.kind !== "book") {
        throw new HubError("INVALID_KIND", "只能给书房（book）品类作品挂载电子书", 400);
      }
      item = existing;
    } else {
      const resolvedTitle = (input.title ?? "").trim() || parsed.title;
      const summary = this.createBookItemInternal({
        title: resolvedTitle,
        creator: (input.creator ?? "").trim() || parsed.creator || null,
        year: parsed.year ?? null,
        overview: parsed.overview ?? null,
        tags: parsed.tags,
        isbn: parsed.isbn ?? null,
        publisher: parsed.publisher ?? null,
        createdBy,
        status: input.status ?? "want",
      });
      item = summary.item;
      isNew = true;
    }

    // 落盘托管文件（若为上传模式）或记录外部白名单路径
    let storedLocalPath: string;
    if (externalReadOnlyPath) {
      storedLocalPath = externalReadOnlyPath;
    } else {
      const bookDir = path.join(this.deps.dataDir, "library", "books", item.id);
      mkdirSync(bookDir, { recursive: true });
      // 清理旧格式托管文件（如原为 txt 替换为 epub）
      for (const oldExt of ["epub", "txt", "md"]) {
        const oldPath = path.join(bookDir, `source.${oldExt}`);
        if (oldExt !== format && existsSync(oldPath)) {
          try {
            rmSync(oldPath, { force: true });
          } catch {
            // 忽略清理失败
          }
        }
      }
      const targetFile = path.join(bookDir, `source.${format}`);
      writeFileSync(targetFile, rawBytes);
      storedLocalPath = path.posix.join("library", "books", item.id, `source.${format}`);
    }

    // 写入章节派生索引与正文插图
    this.persistParsedBookChapters(item.id, parsed);
    if (parsed.images.length > 0) {
      await this.persistParsedBookImages(parsed.images, nowMs);
    }

    // 封面提取（未锁定封面或新书时写入 media/）并同步识别双色/色带书脊配方
    const locked = new Set(item.lockedFields);
    let coverMediaHash = item.coverMediaHash;
    let extractedSpineStyle = (item.meta as HubBookMeta).spineStyle;
    if (parsed.cover && (!coverMediaHash || !locked.has("cover_media_hash"))) {
      try {
        const asset = await this.deps.media.save({
          bytes: parsed.cover.bytes,
          mimeType: parsed.cover.mimeType,
          origin: "hub_cover",
          pinned: true,
          nowMs,
        });
        coverMediaHash = asset.hash;
        this.spineBackfillAttempted.delete(item.id);
        extractedSpineStyle = await extractBookSpineStyle(
          parsed.cover.bytes,
          parsed.cover.mimeType,
          item.id,
        );
      } catch {
        // 封面入库失败不阻断正文导入
      }
    }

    const nextTitle = isNew || !locked.has("title") ? (input.title?.trim() || item.title || parsed.title) : item.title;
    const nextCreator =
      !locked.has("creator") && !item.creator && parsed.creator ? parsed.creator : item.creator;
    const nextYear = !locked.has("year") && item.year === null && parsed.year ? parsed.year : item.year;
    const nextOverview =
      !locked.has("overview") && !item.overview && parsed.overview ? parsed.overview : item.overview;
    const nextTags =
      !locked.has("tags") && item.tags.length === 0 && parsed.tags.length > 0 ? parsed.tags : item.tags;

    const nextMeta: HubBookMeta = {
      ...(item.meta as HubBookMeta),
      format: parsed.format,
      hasContent: true,
      chapterCount: parsed.chapters.length,
      totalChars: parsed.totalChars,
      sourceHash: parsed.sourceHash,
      fileName: path.basename(filename),
      ...(parsed.isbn && !item.meta.isbn ? { isbn: parsed.isbn } : {}),
      ...(parsed.publisher && !item.meta.publisher ? { publisher: parsed.publisher } : {}),
      ...(extractedSpineStyle ? { spineStyle: extractedSpineStyle } : {}),
    };
    if (parsed.tocEntries && parsed.tocEntries.length > 0) {
      nextMeta.tocEntries = parsed.tocEntries;
    } else {
      delete nextMeta.tocEntries;
    }

    this.deps.db
      .query(
        `UPDATE hub_items
         SET title = ?, creator = ?, year = ?, overview = ?, cover_media_hash = ?,
             tags_json = ?, local_path = ?, meta_json = ?, match_key = ?,
             enrich_status = 'done', enriched_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextTitle,
        nextCreator,
        nextYear,
        nextOverview,
        coverMediaHash,
        JSON.stringify(nextTags),
        storedLocalPath,
        JSON.stringify(nextMeta),
        normalizeMatchKey(nextTitle),
        nowMs,
        nowMs,
        item.id,
      );

    // 若已有参与者进度，同步补齐 progressMax
    this.deps.db
      .query("UPDATE hub_participants SET progress_max = ? WHERE item_id = ? AND progress_unit = 'chapter'")
      .run(parsed.chapters.length, item.id);

    this.deps.onUpdated?.(item.id);
    return this.getItemSummary(item.id)!;
  }

  /** 从磁盘源文件重新解析并重建 hub_book_chapters 派生索引（同时补落正文插图） */
  async reindexBook(itemId: string): Promise<HubBookTocView> {
    const item = this.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这本书", 404);
    }
    if (item.kind !== "book") {
      throw new HubError("INVALID_KIND", "仅书房（book）品类支持章节重建", 400);
    }
    if (!item.localPath) {
      throw new HubError("NO_BOOK_CONTENT", "这本书还没有导入电子书源文件", 400);
    }

    let absPath: string;
    if (path.isAbsolute(item.localPath)) {
      absPath = this.resolveAllowedLibraryFile(item.localPath);
    } else {
      const candidate = path.resolve(this.deps.dataDir, item.localPath);
      const managedRoot = path.resolve(this.deps.dataDir, "library", "books");
      if (!candidate.startsWith(`${managedRoot}${path.sep}`)) {
        throw new HubError("PATH_NOT_ALLOWED", "电子书路径越界，已拒绝读取", 403);
      }
      if (!existsSync(candidate)) {
        throw new HubError("FILE_NOT_FOUND", "托管电子书源文件已丢失，请重新上传导入", 404);
      }
      absPath = candidate;
    }

    const bytes = new Uint8Array(readFileSync(absPath));
    const formatHint = item.meta.format as BookFormat | undefined;
    const parsed = parseBookBytes(bytes, item.meta.fileName ?? path.basename(absPath), formatHint);
    this.persistParsedBookChapters(itemId, parsed);
    this.reanchorBookNotes(itemId, parsed.chapters);

    const nowMs = this.deps.clock.now();
    if (parsed.images.length > 0) {
      await this.persistParsedBookImages(parsed.images, nowMs);
    }
    const nextMeta: HubBookMeta = {
      ...(item.meta as HubBookMeta),
      format: parsed.format,
      hasContent: true,
      chapterCount: parsed.chapters.length,
      totalChars: parsed.totalChars,
      sourceHash: parsed.sourceHash,
    };
    if (parsed.tocEntries && parsed.tocEntries.length > 0) {
      nextMeta.tocEntries = parsed.tocEntries;
    } else {
      delete nextMeta.tocEntries;
    }
    this.deps.db
      .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextMeta), nowMs, itemId);
    this.deps.db
      .query("UPDATE hub_participants SET progress_max = ? WHERE item_id = ? AND progress_unit = 'chapter'")
      .run(parsed.chapters.length, itemId);

    this.deps.onUpdated?.(itemId);
    return this.getBookToc(itemId);
  }

  private static normalizeQuoteForMatch(text: string): string {
    return text.replace(/\s+/g, "").trim();
  }

  /** 写入书房批注时，若目标段不包含 quoteText，则在同章内自动吸附到最接近的匹配段。 */
  private snapBookNoteAnchorInChapter(
    itemId: string,
    anchorOrder: number,
    quoteText: string,
  ): { anchorOrder: number; anchorLabel: string | null } | null {
    const { chapterIndex, paraIndex } = decodeBookProgress(anchorOrder);
    if (chapterIndex < 1) return null;
    const row = this.deps.db
      .query("SELECT content_json FROM hub_book_chapters WHERE item_id = ? AND chapter_index = ?")
      .get(itemId, chapterIndex) as { content_json: string } | null;
    if (!row) return null;
    let paragraphs: string[] = [];
    try {
      const parsed = JSON.parse(row.content_json);
      if (Array.isArray(parsed)) {
        paragraphs = parsed.filter((x): x is string => typeof x === "string");
      }
    } catch {
      return null;
    }
    if (paragraphs.length === 0) return null;

    const imgToken = parseBookImageToken(quoteText);
    const normQuote = HubService.normalizeQuoteForMatch(quoteText);
    const matchesPara = (p: string): boolean => {
      if (imgToken) {
        return parseBookImageToken(p)?.hash === imgToken.hash;
      }
      if (p.includes(quoteText)) return true;
      if (normQuote.length >= 4 && HubService.normalizeQuoteForMatch(p).includes(normQuote)) {
        return true;
      }
      return false;
    };

    if (paraIndex >= 0 && paraIndex < paragraphs.length && matchesPara(paragraphs[paraIndex]!)) {
      return null;
    }

    let bestPara = -1;
    let bestDist = Infinity;
    for (let i = 0; i < paragraphs.length; i++) {
      if (!matchesPara(paragraphs[i]!)) continue;
      const dist = Math.abs(i - paraIndex);
      if (dist < bestDist) {
        bestDist = dist;
        bestPara = i;
      }
    }
    if (bestPara < 0) return null;
    return {
      anchorOrder: encodeBookProgress(chapterIndex, bestPara),
      anchorLabel: formatBookNoteAnchorLabel(chapterIndex, bestPara),
    };
  }

  /**
   * 书房重索引后的批注无损重锚：
   * 以 quote_text（或插图 hash）为第一锚点，在重新解析的章节段落中找回真正位置，
   * 多处命中时取离旧坐标最近的候选，并事务更新 anchor_order / anchor_label。
   */
  private reanchorBookNotes(itemId: string, chapters: ParsedBookChapter[]): number {
    if (chapters.length === 0) return 0;
    const noteRows = this.deps.db
      .query("SELECT id, anchor_order, anchor_label, quote_text FROM hub_notes WHERE item_id = ?")
      .all(itemId) as Array<{
      id: string;
      anchor_order: number;
      anchor_label: string | null;
      quote_text: string | null;
    }>;
    if (noteRows.length === 0) return 0;

    const normalizedChapters = chapters.map((ch) => ({
      chapterIndex: ch.chapterIndex,
      paragraphs: ch.paragraphs,
      normParagraphs: ch.paragraphs.map((p) => HubService.normalizeQuoteForMatch(p)),
      imageHashes: ch.paragraphs.map((p) => parseBookImageToken(p)?.hash ?? null),
    }));

    const updates: Array<{ id: string; anchorOrder: number; anchorLabel: string | null }> = [];
    for (const note of noteRows) {
      const rawQuote = (note.quote_text ?? "").trim();
      if (!rawQuote) continue;
      const oldCoord = decodeBookProgress(note.anchor_order);
      const imgToken = parseBookImageToken(rawQuote);
      const normQuote = HubService.normalizeQuoteForMatch(rawQuote);

      const candidates: Array<{ chapterIndex: number; paraIndex: number }> = [];
      if (imgToken) {
        for (const ch of normalizedChapters) {
          for (let i = 0; i < ch.imageHashes.length; i++) {
            if (ch.imageHashes[i] === imgToken.hash) {
              candidates.push({ chapterIndex: ch.chapterIndex, paraIndex: i });
            }
          }
        }
      } else {
        for (const ch of normalizedChapters) {
          for (let i = 0; i < ch.paragraphs.length; i++) {
            if (ch.paragraphs[i]!.includes(rawQuote)) {
              candidates.push({ chapterIndex: ch.chapterIndex, paraIndex: i });
            }
          }
        }
        if (candidates.length === 0 && normQuote.length >= 4) {
          for (const ch of normalizedChapters) {
            for (let i = 0; i < ch.normParagraphs.length; i++) {
              if (ch.normParagraphs[i]!.includes(normQuote)) {
                candidates.push({ chapterIndex: ch.chapterIndex, paraIndex: i });
              }
            }
          }
        }
      }

      if (candidates.length === 0) continue;
      let best = candidates[0]!;
      let bestScore =
        Math.abs(best.chapterIndex - oldCoord.chapterIndex) * 1000 +
        Math.abs(best.paraIndex - oldCoord.paraIndex);
      for (let k = 1; k < candidates.length; k++) {
        const c = candidates[k]!;
        const score =
          Math.abs(c.chapterIndex - oldCoord.chapterIndex) * 1000 +
          Math.abs(c.paraIndex - oldCoord.paraIndex);
        if (score < bestScore) {
          bestScore = score;
          best = c;
        }
      }

      const nextAnchorOrder = encodeBookProgress(best.chapterIndex, best.paraIndex);
      const nextAnchorLabel = formatBookNoteAnchorLabel(best.chapterIndex, best.paraIndex);
      if (nextAnchorOrder !== note.anchor_order || nextAnchorLabel !== note.anchor_label) {
        updates.push({
          id: note.id,
          anchorOrder: nextAnchorOrder,
          anchorLabel: nextAnchorLabel,
        });
      }
    }

    if (updates.length > 0) {
      const tx = this.deps.db.transaction(() => {
        const stmt = this.deps.db.query(
          "UPDATE hub_notes SET anchor_order = ?, anchor_label = ? WHERE id = ?",
        );
        for (const u of updates) {
          stmt.run(u.anchorOrder, u.anchorLabel, u.id);
        }
      });
      tx();
    }
    return updates.length;
  }

  /** 已入库旧书懒回填书脊配色配方（有界并发队列，仅更新 meta_json，批量合并通知，避免冷启动并发风暴）。 */
  private scheduleBookSpineBackfill(itemId: string, coverMediaHash: string): void {
    if (this.stopped) return;
    if (
      this.spineBackfillAttempted.has(itemId) ||
      this.inFlightSpineBackfill.has(itemId) ||
      this.spineBackfillQueuedIds.has(itemId)
    ) {
      return;
    }
    this.spineBackfillQueuedIds.add(itemId);
    this.spineBackfillQueue.push({ itemId, coverMediaHash });
    this.pumpBookSpineBackfill();
  }

  private pumpBookSpineBackfill(): void {
    const MAX_CONCURRENCY = 2;
    while (
      !this.stopped &&
      this.inFlightSpineBackfill.size < MAX_CONCURRENCY &&
      this.spineBackfillQueue.length > 0
    ) {
      const task = this.spineBackfillQueue.shift()!;
      this.spineBackfillQueuedIds.delete(task.itemId);
      if (this.spineBackfillAttempted.has(task.itemId) || this.inFlightSpineBackfill.has(task.itemId)) {
        continue;
      }

      const job = (async () => {
        const media = await this.deps.media.read(task.coverMediaHash);
        if (this.stopped) return;
        if (!media || media.expired || media.bytes.byteLength === 0) {
          this.spineBackfillAttempted.add(task.itemId);
          return;
        }
        const spineStyle = await extractBookSpineStyle(media.bytes, media.mimeType, task.itemId);
        if (this.stopped) return;
        const latest = this.getItemById(task.itemId);
        if (!latest || latest.kind !== "book" || latest.coverMediaHash !== task.coverMediaHash) {
          return;
        }
        if (latest.meta.spineStyle?.version === BOOK_SPINE_STYLE_VERSION) {
          this.spineBackfillAttempted.add(task.itemId);
          return;
        }
        const nextMeta: HubBookMeta = {
          ...(latest.meta as HubBookMeta),
          spineStyle,
        };
        this.deps.db
          .query("UPDATE hub_items SET meta_json = ? WHERE id = ?")
          .run(JSON.stringify(nextMeta), task.itemId);
        this.spineBackfillAttempted.add(task.itemId);
        this.spineBackfillUpdatedSinceNotify += 1;
        this.spineBackfillLastUpdatedId = task.itemId;
      })()
        .catch(() => {
          // 临时异常不写入 spineBackfillAttempted，允许后续列表访问重试
        })
        .finally(() => {
          this.inFlightSpineBackfill.delete(task.itemId);
          if (!this.stopped) {
            this.pumpBookSpineBackfill();
            const drained =
              this.inFlightSpineBackfill.size === 0 && this.spineBackfillQueue.length === 0;
            if (
              this.spineBackfillLastUpdatedId &&
              (drained || this.spineBackfillUpdatedSinceNotify >= 6)
            ) {
              const notifyId = this.spineBackfillLastUpdatedId;
              this.spineBackfillUpdatedSinceNotify = 0;
              this.spineBackfillLastUpdatedId = null;
              this.deps.onUpdated?.(notifyId);
            }
          }
        });

      this.inFlightSpineBackfill.set(task.itemId, job);
    }
  }

  /** 旧库已入库的 EPUB 无损按需回填目录缩进层级（不改 chapter_index 与正文）。 */
  private maybeBackfillTocDepths(
    item: HubItemRecord,
    rows: Array<{ chapter_index: number; title: string; depth: number }>,
  ): void {
    if (this.tocDepthBackfilled.has(item.id)) return;
    this.tocDepthBackfilled.add(item.id);
    if (rows.length === 0 || rows.some((r) => (r.depth ?? 0) > 0)) return;
    if ((item.meta.format as BookFormat | undefined) !== "epub" || !item.localPath) return;

    try {
      let absPath: string | null = null;
      if (path.isAbsolute(item.localPath)) {
        absPath = this.resolveAllowedLibraryFile(item.localPath);
      } else {
        const candidate = path.resolve(this.deps.dataDir, item.localPath);
        const managedRoot = path.resolve(this.deps.dataDir, "library", "books");
        if (candidate.startsWith(`${managedRoot}${path.sep}`) && existsSync(candidate)) {
          absPath = candidate;
        }
      }
      if (!absPath) return;
      const entries = extractEpubTocEntries(new Uint8Array(readFileSync(absPath)));
      if (entries.length === 0 || !entries.some((e) => e.depth > 0)) return;

      // 顺序贪心按标题匹配，只更新 depth，绝不改 chapter_index 或标题
      let cursor = 0;
      const updates: Array<{ chapterIndex: number; depth: number }> = [];
      for (const row of rows) {
        const rowTitle = row.title.trim();
        let matchedIdx = -1;
        for (let j = cursor; j < entries.length; j++) {
          if (entries[j]!.title.trim() === rowTitle) {
            matchedIdx = j;
            break;
          }
        }
        if (matchedIdx >= 0) {
          const d = entries[matchedIdx]!.depth;
          if (d > 0) {
            row.depth = d;
            updates.push({ chapterIndex: row.chapter_index, depth: d });
          }
          cursor = matchedIdx + 1;
        }
      }
      if (updates.length > 0) {
        const tx = this.deps.db.transaction(() => {
          const stmt = this.deps.db.query(
            "UPDATE hub_book_chapters SET depth = ? WHERE item_id = ? AND chapter_index = ?",
          );
          for (const u of updates) {
            stmt.run(u.depth, item.id, u.chapterIndex);
          }
        });
        tx();
      }
    } catch {
      // 静默跳过，保持 depth = 0
    }
  }

  getBookToc(itemId: string): HubBookTocView {
    const summary = this.getItemSummary(itemId);
    if (!summary) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这本书", 404);
    }
    if (summary.item.kind !== "book") {
      throw new HubError("INVALID_KIND", "该作品不是书房（book）品类", 400);
    }
    const rows = this.deps.db
      .query(
        "SELECT chapter_index, title, char_count, para_count, depth FROM hub_book_chapters WHERE item_id = ? ORDER BY chapter_index ASC",
      )
      .all(itemId) as Array<{
      chapter_index: number;
      title: string;
      char_count: number;
      para_count: number;
      depth: number;
    }>;

    this.maybeBackfillTocDepths(summary.item, rows);

    const chapters: HubBookChapterSummary[] = rows.map((r) => ({
      chapterIndex: r.chapter_index,
      title: r.title,
      charCount: r.char_count,
      paraCount: r.para_count,
      depth: r.depth ?? 0,
    }));
    const totalChars = chapters.reduce((sum, c) => sum + c.charCount, 0);

    const mapPartCoord = (p: HubParticipantRecord | null) => {
      if (!p) return null;
      const decoded = decodeBookProgress(p.progressValue);
      return {
        chapterIndex: decoded.chapterIndex,
        paraIndex: decoded.paraIndex,
        status: p.status,
      };
    };

    const rawTocEntries = Array.isArray(summary.item.meta.tocEntries)
      ? summary.item.meta.tocEntries
      : [];
    const validTocEntries: HubBookTocEntry[] = [];
    for (const raw of rawTocEntries) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as unknown as Record<string, unknown>;
      const title = typeof rec.title === "string" ? rec.title.trim() : "";
      const chIdx = typeof rec.chapterIndex === "number" ? Math.floor(rec.chapterIndex) : 0;
      const pIdx = typeof rec.paraIndex === "number" && rec.paraIndex >= 0 ? Math.floor(rec.paraIndex) : 0;
      const depth = typeof rec.depth === "number" && rec.depth >= 0 ? Math.min(3, Math.floor(rec.depth)) : 0;
      if (title && chIdx >= 1 && chIdx <= chapters.length) {
        validTocEntries.push({ title, chapterIndex: chIdx, paraIndex: pIdx, depth });
      }
    }
    const tocEntries: HubBookTocEntry[] =
      validTocEntries.length > 0
        ? validTocEntries
        : chapters.map((c) => ({
            title: c.title,
            chapterIndex: c.chapterIndex,
            paraIndex: 0,
            depth: c.depth ?? 0,
          }));

    const unseenMap = this.readUnseenMap();
    const unseenEntry = unseenMap[itemId];
    const hasUnreadNote =
      unseenEntry?.reason === "note" || typeof unseenEntry?.noteUpdatedAt === "number";
    const recentNoteHints = hasUnreadNote
      ? this.computeRecentNoteHintsForUser(summary.item, summary.participants.user, 12)
      : [];
    const recentNoteHint = recentNoteHints[0] ?? null;

    return {
      itemId,
      title: summary.item.title,
      format: (summary.item.meta.format as BookFormat | undefined) ?? null,
      hasContent: chapters.length > 0,
      chapterCount: chapters.length,
      totalChars,
      memoryThreadPath: summary.item.memoryThreadPath,
      chapters,
      tocEntries,
      participants: {
        user: mapPartCoord(summary.participants.user),
        resident: mapPartCoord(summary.participants.resident),
      },
      ...(recentNoteHint ? { recentNoteHint } : {}),
      ...(recentNoteHints.length > 0 ? { recentNoteHints } : {}),
    };
  }

  /** 读取单章完整段落数组与本章（按 viewer 视角过滤防剧透后的）批注 */
  getBookChapter(itemId: string, chapterIndex: number, viewer: HubActor): HubBookChapterDetail {
    const item = this.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这本书", 404);
    }
    if (item.kind !== "book") {
      throw new HubError("INVALID_KIND", "该作品不是书房（book）品类", 400);
    }
    if (!Number.isInteger(chapterIndex) || chapterIndex < 1) {
      throw new HubError("INVALID_CHAPTER", "章号须为正整数（从 1 开始）", 400);
    }

    const row = this.deps.db
      .query("SELECT * FROM hub_book_chapters WHERE item_id = ? AND chapter_index = ?")
      .get(itemId, chapterIndex) as HubBookChapterRow | null;
    if (!row) {
      throw new HubError("CHAPTER_NOT_FOUND", `找不到第 ${chapterIndex} 章`, 404);
    }

    const totalRow = this.deps.db
      .query("SELECT COUNT(*) AS cnt FROM hub_book_chapters WHERE item_id = ?")
      .get(itemId) as { cnt: number } | null;

    let paragraphs: string[] = [];
    try {
      const parsed = JSON.parse(row.content_json);
      if (Array.isArray(parsed)) {
        paragraphs = parsed.filter((x): x is string => typeof x === "string");
      }
    } catch {
      paragraphs = [];
    }

    const minAnchor = encodeBookProgress(chapterIndex, 0);
    const maxAnchor = encodeBookProgress(chapterIndex, BOOK_CHAPTER_STRIDE - 1);
    const viewerPart = this.getParticipant(itemId, viewer);
    const noteRows = this.deps.db
      .query(
        `SELECT * FROM hub_notes
         WHERE item_id = ? AND anchor_order >= ? AND anchor_order <= ?
         ORDER BY anchor_order ASC, created_at ASC`,
      )
      .all(itemId, minAnchor, maxAnchor) as HubNoteRow[];

    const notes: HubNoteView[] = noteRows.map((nr) => {
      const rec = mapNoteRow(nr);
      const isOwn = rec.actor === viewer;
      const locked =
        !isOwn && rec.openedByOtherAt !== null
          ? false
          : isSpoilerLocked({
              viewer: viewerPart,
              anchorOrder: rec.anchorOrder,
              spoilerGuard: rec.spoilerGuard,
              isOwn,
            });
      return {
        id: rec.id,
        itemId: rec.itemId,
        actor: rec.actor,
        noteType: rec.noteType,
        anchorOrder: rec.anchorOrder,
        anchorLabel: rec.anchorLabel,
        spoilerGuard: rec.spoilerGuard,
        locked,
        // 章节阅读器内保留 quoteText 以便在正文原句上画待拆阅虚线（详情页 getItemDetail 仍对锁定批注隐藏 quoteText）
        quoteText: rec.quoteText,
        body: locked ? null : rec.body,
        openedByOtherAt: rec.openedByOtherAt,
        replyToNoteId: rec.replyToNoteId,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      };
    });

    const footnotes = this.resolveBookChapterFootnotes(itemId, chapterIndex, paragraphs);

    return {
      itemId,
      chapterIndex: row.chapter_index,
      title: row.title,
      charCount: row.char_count,
      paraCount: row.para_count,
      totalChapters: totalRow?.cnt ?? row.chapter_index,
      paragraphs,
      notes,
      ...(Object.keys(footnotes).length > 0 ? { footnotes } : {}),
    };
  }

  /** 全书关键词搜索：流式遍历章节正文段落（跳过纯插图标记），按不重叠出现次数返回带 UTF-16 安全高亮切片的命中列表 */
  searchBook(
    itemId: string,
    rawQuery: string,
    opts?: { limit?: number },
  ): HubBookSearchResult {
    const item = this.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这本书", 404);
    }
    if (item.kind !== "book") {
      throw new HubError("INVALID_KIND", "该作品不是书房（book）品类", 400);
    }
    const query = (rawQuery ?? "").trim();
    if (!query) {
      return { itemId, query: "", totalMatches: 0, truncated: false, hits: [] };
    }
    if (query.length > 200) {
      throw new HubError("INVALID_QUERY", "搜索关键词最多 200 个字符", 400);
    }
    const limit =
      typeof opts?.limit === "number" && Number.isFinite(opts.limit)
        ? Math.max(1, Math.min(100, Math.floor(opts.limit)))
        : 50;

    // 刻意简化：当前按单书流式 iterate() 逐章解析 content_json，避免一次性驻留全书 JSON；
    // 若未来普遍接入千万字级合集且高频检索导致事件循环卡顿，可升级为可重建的 SQLite FTS5 派生表。
    const stmt = this.deps.db.query(
      "SELECT chapter_index, title, content_json FROM hub_book_chapters WHERE item_id = ? ORDER BY chapter_index ASC",
    );
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // 用 Unicode 大小写不敏感正则直接匹配原串，避免 toLowerCase() 长度变化（如 İ -> i\u0307）导致下标漂移
    const matchRe = new RegExp(escaped, "giu");
    const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

    const hits: HubBookSearchHit[] = [];
    let totalMatches = 0;

    for (const row of stmt.iterate(itemId) as Iterable<{
      chapter_index: number;
      title: string;
      content_json: string;
    }>) {
      let paragraphs: string[] = [];
      try {
        const parsed = JSON.parse(row.content_json);
        if (Array.isArray(parsed)) {
          paragraphs = parsed.filter((x): x is string => typeof x === "string");
        }
      } catch {
        continue;
      }
      for (let paraIndex = 0; paraIndex < paragraphs.length; paraIndex++) {
        const rawPara = paragraphs[paraIndex]!;
        const trimmed = rawPara.trim();
        if (!trimmed || parseBookImageToken(trimmed) !== null) continue;
        const normalized = rawPara.replace(/\s*[\r\n]+\s*/g, " ").trim();
        matchRe.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = matchRe.exec(normalized)) !== null) {
          const matchText = match[0];
          if (!matchText.length) {
            matchRe.lastIndex++;
            continue;
          }
          totalMatches++;
          if (hits.length < limit) {
            const idx = match.index;
            const contextBefore = 24;
            const contextAfter = 48;
            let start = Math.max(0, idx - contextBefore);
            let end = Math.min(normalized.length, idx + matchText.length + contextAfter);
            // 防止在 emoji 等 UTF-16 代理对中间切断导致乱码占位符
            if (start > 0 && isLowSurrogate(normalized.charCodeAt(start))) {
              start -= 1;
            }
            if (end < normalized.length && isLowSurrogate(normalized.charCodeAt(end))) {
              end += 1;
            }
            const prefix = start > 0 ? "…" : "";
            const suffix = end < normalized.length ? "…" : "";
            const snippet = `${prefix}${normalized.slice(start, end)}${suffix}`;
            const matchStart = prefix.length + (idx - start);
            hits.push({
              chapterIndex: row.chapter_index,
              chapterTitle: row.title,
              paraIndex,
              snippet,
              matchStart,
              matchLength: matchText.length,
            });
          }
        }
      }
    }

    return {
      itemId,
      query,
      totalMatches,
      truncated: totalMatches > hits.length,
      hits,
    };
  }

  /**
   * 提取电子书章节内注释（[1]... / 〔1〕...），若正文含本章未定义的角标，
   * 自动回退查询同书的集中注释章（如「注释」「译注」「尾注」）。
   */
  private resolveBookChapterFootnotes(
    itemId: string,
    chapterIndex: number,
    paragraphs: string[],
  ): Record<string, string> {
    // 使用 [\s\S]+ 兼容 <br/> 产生的段内换行；仅在句末标点/空白/换行后切分同段拼接注释，避免误切正文内交叉引用（如「参见注释[2]」）
    const defStartRe = /^\s*(?:\[(\d{1,3})\]|〔(\d{1,3})〕)\s*([\s\S]+)$/;
    const defSplitRe = /(?<=[。！？；.!?）)”"」』\n\r\s])(?=\[\d{1,3}\]|〔\d{1,3}〕)/;
    const inlineRefRe = /\[(\d{1,3})\]|〔(\d{1,3})〕/g;

    const parseDefs = (paras: string[]): { defs: Record<string, string>; defParaSet: Set<number> } => {
      const defs: Record<string, string> = {};
      const defParaSet = new Set<number>();
      for (let i = 0; i < paras.length; i++) {
        const trimmed = paras[i]!.trim();
        if (!defStartRe.test(trimmed)) continue;
        defParaSet.add(i);
        for (const seg of trimmed.split(defSplitRe)) {
          const m = seg.trim().match(defStartRe);
          if (!m) continue;
          const num = m[1] ?? m[2];
          const body = m[3]?.trim();
          if (num && body) defs[num] = body;
        }
      }
      return { defs, defParaSet };
    };

    const { defs: sameChapterDefs, defParaSet } = parseDefs(paragraphs);
    const missingRefs = new Set<string>();
    for (let i = 0; i < paragraphs.length; i++) {
      if (defParaSet.has(i)) continue;
      const p = paragraphs[i]!;
      inlineRefRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = inlineRefRe.exec(p)) !== null) {
        const num = m[1] ?? m[2];
        if (num && !(num in sameChapterDefs)) {
          missingRefs.add(num);
        }
      }
    }

    if (missingRefs.size === 0) {
      return sameChapterDefs;
    }

    // 先只查轻量目录标题，命中集中注释章后再按需读取 content_json，避免把整本书正文全量读进内存
    const titleRows = this.deps.db
      .query(
        "SELECT chapter_index, title FROM hub_book_chapters WHERE item_id = ? AND chapter_index != ?",
      )
      .all(itemId, chapterIndex) as Array<{
      chapter_index: number;
      title: string;
    }>;

    const endnoteTitleRe = /^(?:注释|注解|尾注|脚注|全书注释|译注|notes?)$/i;
    const candidateChapters = titleRows
      .filter((r) => endnoteTitleRe.test(r.title.trim()))
      .map((r) => r.chapter_index);
    if (candidateChapters.length === 0) {
      return sameChapterDefs;
    }

    const merged: Record<string, string> = { ...sameChapterDefs };
    const loadChapterStmt = this.deps.db.query(
      "SELECT content_json FROM hub_book_chapters WHERE item_id = ? AND chapter_index = ?",
    );
    for (const targetCh of candidateChapters) {
      const row = loadChapterStmt.get(itemId, targetCh) as { content_json: string } | null;
      if (!row) continue;
      let otherParas: string[] = [];
      try {
        const parsed = JSON.parse(row.content_json);
        if (Array.isArray(parsed)) {
          otherParas = parsed.filter((x): x is string => typeof x === "string");
        }
      } catch {
        continue;
      }
      const { defs: otherDefs } = parseDefs(otherParas);
      for (const num of missingRefs) {
        if (otherDefs[num] && !(num in merged)) {
          merged[num] = otherDefs[num]!;
        }
      }
    }
    return merged;
  }

  /** 供 Psyber 的 hub.book_read_chapter 工具使用：带字数预算分页读取 + 防剧透批注 */
  readBookChapterForResident(
    itemId: string,
    chapterIndex: number,
    opts?: { offsetPara?: number; maxChars?: number },
  ): {
    bookTitle: string;
    chapterIndex: number;
    totalChapters: number;
    chapterTitle: string;
    startPara: number;
    endPara: number;
    totalParas: number;
    hasMoreInChapter: boolean;
    memoryThreadPath: string | null;
    paragraphs: Array<{ index: number; text: string }>;
    unlockedNotes: HubNoteView[];
    lockedNotesCount: number;
  } {
    const item = this.getItemById(itemId);
    if (!item) throw new HubError("ITEM_NOT_FOUND", "架子上找不到这本书", 404);
    const detail = this.getBookChapter(itemId, chapterIndex, "resident");
    const cfgMax = this.getHubConfig().book.maxCharsPerRead;
    const maxChars =
      typeof opts?.maxChars === "number" && Number.isFinite(opts.maxChars) && opts.maxChars > 0
        ? Math.max(500, Math.min(cfgMax, Math.floor(opts.maxChars)))
        : cfgMax;
    const startPara =
      typeof opts?.offsetPara === "number" && Number.isFinite(opts.offsetPara) && opts.offsetPara > 0
        ? Math.min(detail.paragraphs.length, Math.floor(opts.offsetPara))
        : 0;

    const sliced: Array<{ index: number; text: string }> = [];
    let usedChars = 0;
    let cursor = startPara;
    while (cursor < detail.paragraphs.length) {
      const pText = formatBookParagraphForLlm(detail.paragraphs[cursor]!);
      if (sliced.length > 0 && usedChars + pText.length > maxChars) {
        break;
      }
      // 极端单段超长时做安全截断，保证永远不会返回空切片死循环
      const safeText =
        sliced.length === 0 && pText.length > maxChars
          ? `${pText.slice(0, maxChars)}…（本段过长已截断）`
          : pText;
      sliced.push({ index: cursor, text: safeText });
      usedChars += safeText.length;
      cursor++;
    }

    const unlockedNotes = detail.notes.filter((n) => !n.locked);
    const lockedNotesCount = detail.notes.length - unlockedNotes.length;

    return {
      bookTitle: item.title,
      chapterIndex: detail.chapterIndex,
      totalChapters: detail.totalChapters,
      chapterTitle: detail.title,
      startPara,
      endPara: sliced.length > 0 ? sliced[sliced.length - 1]!.index : startPara,
      totalParas: detail.paragraphs.length,
      hasMoreInChapter: cursor < detail.paragraphs.length,
      memoryThreadPath: item.memoryThreadPath,
      paragraphs: sliced,
      unlockedNotes,
      lockedNotesCount,
    };
  }

  /** 供「一起读」伴读活动使用：截取用户当前屏幕前后可视原文窗 + 本章对 resident 已解锁批注 */
  getBookViewportContext(
    itemId: string,
    chapterIndex: number,
    paraIndex: number,
    maxCharsOverride?: number,
  ): {
    item: HubItemRecord;
    chapterIndex: number;
    chapterTitle: string;
    totalChapters: number;
    paraIndex: number;
    paraCount: number;
    excerptParagraphs: Array<{ index: number; text: string }>;
    unlockedNotes: HubNoteView[];
    lockedNotesCount: number;
    userParticipant: HubParticipantRecord | null;
    residentParticipant: HubParticipantRecord | null;
  } | null {
    const item = this.getItemById(itemId);
    if (!item || item.kind !== "book") return null;
    const maxChars = maxCharsOverride ?? this.getHubConfig().book.readingContextMaxChars;
    let detail: HubBookChapterDetail;
    try {
      detail = this.getBookChapter(itemId, Math.max(1, chapterIndex), "resident");
    } catch {
      return null;
    }

    const totalParas = detail.paragraphs.length;
    const safePara = totalParas > 0 ? Math.max(0, Math.min(totalParas - 1, Math.floor(paraIndex))) : 0;

    // 从当前段向上预留约 1/3 字符，向下展开到 maxChars，尽量还原用户屏幕前后语境
    const collected: Array<{ index: number; text: string }> = [];
    let used = 0;
    const beforeBudget = Math.floor(maxChars * 0.3);
    const beforeIndices: number[] = [];
    for (let i = safePara - 1; i >= 0 && used < beforeBudget; i--) {
      const len = formatBookParagraphForLlm(detail.paragraphs[i]!).length;
      if (used + len > beforeBudget && beforeIndices.length > 0) break;
      beforeIndices.unshift(i);
      used += len;
    }
    for (const idx of beforeIndices) {
      collected.push({ index: idx, text: formatBookParagraphForLlm(detail.paragraphs[idx]!) });
    }
    for (let i = safePara; i < totalParas; i++) {
      const pText = formatBookParagraphForLlm(detail.paragraphs[i]!);
      if (collected.length > 0 && used + pText.length > maxChars) {
        if (i === safePara) {
          collected.push({ index: i, text: `${pText.slice(0, Math.max(200, maxChars - used))}…` });
        }
        break;
      }
      collected.push({ index: i, text: pText });
      used += pText.length;
    }

    const unlockedNotes = detail.notes.filter((n) => !n.locked);
    const lockedNotesCount = detail.notes.length - unlockedNotes.length;

    return {
      item,
      chapterIndex: detail.chapterIndex,
      chapterTitle: detail.title,
      totalChapters: detail.totalChapters,
      paraIndex: safePara,
      paraCount: totalParas,
      excerptParagraphs: collected,
      unlockedNotes,
      lockedNotesCount,
      userParticipant: this.getParticipant(itemId, "user"),
      residentParticipant: this.getParticipant(itemId, "resident"),
    };
  }

  private listBookAndScreenItems(limit: number): HubItemSummary[] {
    const books = this.listItems({ kind: "book", limit });
    const screens = this.listItems({ kind: "screen", limit });
    return [...books, ...screens]
      .sort((a, b) => b.item.updatedAt - a.item.updatedAt)
      .slice(0, limit);
  }

  /**
   * Spec 07 Phase 2c：构建注入 Dynamic Tail `<activity_hub>` 的极薄客观线索（≤ 3–4 行、≤ ~280 字，严守防剧透）：
   * - 当前在读/在看（doing）的书/影双人进度与批注数
   * - 对方在 seenAtMs 之后新上架、推进进度或新写的批注（剧透折叠批注绝不泄漏正文/摘录）
   */
  buildRuntimeContext(seenAtMs: number): { block: string; maxUserUpdatedAt: number | null } {
    if (!this.isEnabled()) {
      return { block: "", maxUserUpdatedAt: null };
    }
    const items = this.listBookAndScreenItems(60);
    if (items.length === 0) {
      return { block: "", maxUserUpdatedAt: null };
    }

    const clipTitle = (title: string, maxLen = 18): string =>
      title.length > maxLen ? `${title.slice(0, maxLen - 1)}…` : title;

    const itemMap = new Map(items.map((it) => [it.item.id, it]));
    let maxUserUpdatedAt: number | null = null;
    const bumpMax = (ts: number | null | undefined) => {
      if (typeof ts === "number" && Number.isFinite(ts) && ts > seenAtMs) {
        if (maxUserUpdatedAt === null || ts > maxUserUpdatedAt) {
          maxUserUpdatedAt = ts;
        }
      }
    };

    // 1. 当前在读/在看（最多 2 部，优先有近期更新的；排除独看记录影视，避免静默独看泄露到对话上下文）
    const doingItems = items
      .filter((it) => {
        const u = it.participants.user;
        const r = it.participants.resident;
        if (it.item.kind === "screen" && u?.mode === "solo" && r?.status !== "doing") {
          return false;
        }
        return u?.status === "doing" || r?.status === "doing";
      })
      .slice(0, 2);

    const doingParts: string[] = [];
    for (const it of doingItems) {
      const u = it.participants.user;
      const r = it.participants.resident;
      const uProg = u?.progressLabel?.trim() || (u ? getHubStatusLabel(it.item.kind, u.status) : "未开");
      const rProg = r?.progressLabel?.trim() || (r ? getHubStatusLabel(it.item.kind, r.status) : "未开");
      const noteTag = it.noteCount > 0 ? `，批注${it.noteCount}条` : "";
      doingParts.push(`《${clipTitle(it.item.title)}》（对方${uProg} / 我${rProg}${noteTag}）`);
    }

    // 2. 对方在 seenAtMs 之后的新动向（新上架 / 进度推进 / 新批注，严格不泄剧透正文）
    const freshLines: string[] = [];
    const freshItemSet = new Set<string>();

    const freshUserNoteRows = this.deps.db
      .query(
        `SELECT * FROM hub_notes
         WHERE actor = 'user' AND updated_at > ?
         ORDER BY updated_at DESC
         LIMIT 10`,
      )
      .all(seenAtMs) as HubNoteRow[];
    const freshUserNoteRecs = freshUserNoteRows.map(mapNoteRow);
    const freshUserParentMap = this.loadNoteParentsByIds(
      freshUserNoteRecs.map((r) => r.replyToNoteId ?? "").filter(Boolean),
    );
    const notesByItem = new Map<
      string,
      {
        unlocked: number;
        locked: number;
        replyToResident: number;
        inReadRangeAnchor: string | null;
        replyAnchor: string | null;
        latestTs: number;
      }
    >();
    for (const rec of freshUserNoteRecs) {
      const it = itemMap.get(rec.itemId);
      if (!it) continue;
      bumpMax(rec.updatedAt);
      const locked =
        rec.openedByOtherAt !== null
          ? false
          : isSpoilerLocked({
              viewer: it.participants.resident,
              anchorOrder: rec.anchorOrder,
              spoilerGuard: rec.spoilerGuard,
              isOwn: false,
            });
      const stat = notesByItem.get(it.item.id) ?? {
        unlocked: 0,
        locked: 0,
        replyToResident: 0,
        inReadRangeAnchor: null,
        replyAnchor: null,
        latestTs: 0,
      };
      if (locked) {
        stat.locked += 1;
      } else {
        stat.unlocked += 1;
        if (rec.replyToNoteId) {
          const parent = freshUserParentMap.get(rec.replyToNoteId);
          if (parent?.itemId === it.item.id && parent.actor === "resident") {
            stat.replyToResident += 1;
            if (!stat.replyAnchor && rec.anchorLabel) stat.replyAnchor = rec.anchorLabel;
          }
        }
        const resPart = it.participants.resident;
        const inRead =
          Boolean(resPart) &&
          (resPart!.status === "done" ||
            (rec.anchorOrder > 0 && effectiveProgressValue(resPart) >= rec.anchorOrder));
        if (inRead && !stat.inReadRangeAnchor && rec.anchorLabel) {
          stat.inReadRangeAnchor = rec.anchorLabel;
        }
      }
      if (rec.updatedAt > stat.latestTs) stat.latestTs = rec.updatedAt;
      notesByItem.set(it.item.id, stat);
    }

    for (const [itemId, stat] of notesByItem.entries()) {
      const it = itemMap.get(itemId);
      if (!it) continue;
      freshItemSet.add(itemId);
      const total = stat.unlocked + stat.locked;
      const lockHint = stat.locked > 0 ? `（含${stat.locked}条剧透折叠）` : "";
      if (stat.replyToResident > 0) {
        const at = stat.replyAnchor ? `${stat.replyAnchor}` : "";
        freshLines.push(
          `《${clipTitle(it.item.title)}》${at ? `在${at}` : ""}接了你的纸条${total > stat.replyToResident ? `（共${total}条新批注）` : ""}${lockHint}`,
        );
      } else if (stat.inReadRangeAnchor) {
        const verb = it.item.kind === "screen" ? "看过" : "读过";
        freshLines.push(
          `《${clipTitle(it.item.title)}》在你${verb}的${stat.inReadRangeAnchor}新贴了${total}条纸条${lockHint}`,
        );
      } else {
        freshLines.push(`《${clipTitle(it.item.title)}》新留${total}条批注${lockHint}`);
      }
      if (freshLines.length >= 2) break;
    }

    for (const it of items) {
      const u = it.participants.user;
      const uCreated = it.item.createdBy === "user" && it.item.createdAt > seenAtMs ? it.item.createdAt : 0;
      const uPartUpdated = u && u.updatedAt > seenAtMs ? u.updatedAt : 0;
      const eff = Math.max(uCreated, uPartUpdated);
      if (eff <= seenAtMs) continue;
      bumpMax(eff);
      if (freshItemSet.has(it.item.id) || freshLines.length >= 3) continue;
      // Spec 12 §4.1：独看记录（mode === 'solo'）自动建档与进度推进安静沉淀档案，不进架上动向
      if (it.item.kind === "screen" && u?.mode === "solo") {
        freshItemSet.add(it.item.id);
        continue;
      }
      freshItemSet.add(it.item.id);
      if (uCreated > seenAtMs && (!u?.progressLabel || u.status === "want")) {
        freshLines.push(`新上架《${clipTitle(it.item.title)}》`);
      } else if (u?.progressLabel?.trim()) {
        freshLines.push(`《${clipTitle(it.item.title)}》推到${u.progressLabel.trim()}`);
      } else {
        freshLines.push(`更新了《${clipTitle(it.item.title)}》状态`);
      }
    }

    if (doingParts.length === 0 && freshLines.length === 0) {
      return { block: "", maxUserUpdatedAt };
    }

    const footer = "详情与批注可用 hub.list / hub.get 查看。";
    const contentLines: string[] = [];
    if (doingParts.length > 0) {
      contentLines.push(`在读/在看：${doingParts.join("；")}`);
    }
    if (freshLines.length > 0) {
      contentLines.push(`对方近期架上动向：${freshLines.join("；")}`);
    }

    let block = [...contentLines, footer].join("\n");
    if (block.length > 280) {
      const budget = 280 - footer.length - 1;
      if (contentLines.length === 2 && contentLines[1]!.length + 1 <= budget) {
        const firstBudget = budget - contentLines[1]!.length - 1;
        if (firstBudget >= 12) {
          const clippedFirst = `${contentLines[0]!.slice(0, firstBudget - 1)}…`;
          block = `${clippedFirst}\n${contentLines[1]!}\n${footer}`;
        } else {
          block = `${contentLines[1]!}\n${footer}`;
        }
      } else {
        const joinedContent = contentLines.join("\n");
        const clipped =
          joinedContent.length > budget
            ? `${joinedContent.slice(0, Math.max(0, budget - 1))}…`
            : joinedContent;
        block = `${clipped}\n${footer}`;
      }
    }
    return { block, maxUserUpdatedAt };
  }

  /** Layer 1：会话开头 <session_baseline> 在读/在看底账（严守防剧透） */
  buildBaseline(): string {
    if (!this.isEnabled()) return "";
    const items = this.listBookAndScreenItems(60);
    if (items.length === 0) return "";
    const clipTitle = (title: string, maxLen = 18): string => {
      const chars = Array.from(title);
      return chars.length > maxLen ? `${chars.slice(0, maxLen - 1).join("")}…` : title;
    };
    const doingItems = items
      .filter(
        (it) => it.participants.user?.status === "doing" || it.participants.resident?.status === "doing",
      )
      .slice(0, 2);
    if (doingItems.length === 0) return "";
    const doingParts: string[] = [];
    for (const it of doingItems) {
      const u = it.participants.user;
      const r = it.participants.resident;
      const uProg = u?.progressLabel?.trim() || (u ? getHubStatusLabel(it.item.kind, u.status) : "未开");
      const rProg = r?.progressLabel?.trim() || (r ? getHubStatusLabel(it.item.kind, r.status) : "未开");
      const noteTag = it.noteCount > 0 ? `，批注${it.noteCount}条` : "";
      doingParts.push(`《${clipTitle(it.item.title)}》（对方${uProg} / 我${rProg}${noteTag}）`);
    }
    return `在读/在看：${doingParts.join("；")}\n详情与批注可用 hub.list / hub.get 查看。`;
  }

  /** Layer 2：固化进 <turn_event> 的书房/影单增量动向（仅 seenAtMs 之后对方新动向，严守防剧透） */
  buildDelta(
    seenAtMs: number,
    opts?: { excludeNoteIds?: ReadonlySet<string>; excludeBookProgressItems?: ReadonlyMap<string, "doing" | "done"> },
  ): { lines: string[]; maxUserUpdatedAt: number | null } {
    if (!this.isEnabled()) return { lines: [], maxUserUpdatedAt: null };
    const items = this.listBookAndScreenItems(60);
    if (items.length === 0) return { lines: [], maxUserUpdatedAt: null };

    const clipTitle = (title: string, maxLen = 18): string => {
      const chars = Array.from(title);
      return chars.length > maxLen ? `${chars.slice(0, maxLen - 1).join("")}…` : title;
    };
    const itemMap = new Map(items.map((it) => [it.item.id, it]));
    let maxUserUpdatedAt: number | null = null;
    const bumpMax = (ts: number | null | undefined) => {
      if (typeof ts === "number" && Number.isFinite(ts) && ts > seenAtMs) {
        if (maxUserUpdatedAt === null || ts > maxUserUpdatedAt) {
          maxUserUpdatedAt = ts;
        }
      }
    };

    const lines: string[] = [];
    const freshItemSet = new Set<string>();

    const freshUserNoteRows = this.deps.db
      .query(
        `SELECT * FROM hub_notes
         WHERE actor = 'user' AND updated_at > ?
         ORDER BY updated_at DESC
         LIMIT 50`,
      )
      .all(seenAtMs) as HubNoteRow[];
    const freshUserNoteRecs = freshUserNoteRows.map(mapNoteRow);
    const freshUserParentMap = this.loadNoteParentsByIds(
      freshUserNoteRecs.map((r) => r.replyToNoteId ?? "").filter(Boolean),
    );
    const notesByItem = new Map<
      string,
      {
        unlocked: number;
        locked: number;
        replyToResident: number;
        inReadRangeAnchor: string | null;
        replyAnchor: string | null;
      }
    >();

    for (const rec of freshUserNoteRecs) {
      const it = itemMap.get(rec.itemId);
      if (!it) continue;
      bumpMax(rec.updatedAt);
      if (opts?.excludeNoteIds?.has(rec.id)) {
        continue;
      }
      const locked =
        rec.openedByOtherAt !== null
          ? false
          : isSpoilerLocked({
              viewer: it.participants.resident,
              anchorOrder: rec.anchorOrder,
              spoilerGuard: rec.spoilerGuard,
              isOwn: false,
            });
      const stat = notesByItem.get(it.item.id) ?? {
        unlocked: 0,
        locked: 0,
        replyToResident: 0,
        inReadRangeAnchor: null,
        replyAnchor: null,
      };
      if (locked) {
        stat.locked += 1;
      } else {
        stat.unlocked += 1;
        if (rec.replyToNoteId) {
          const parent = freshUserParentMap.get(rec.replyToNoteId);
          if (parent?.itemId === it.item.id && parent.actor === "resident") {
            stat.replyToResident += 1;
            if (!stat.replyAnchor && rec.anchorLabel) stat.replyAnchor = rec.anchorLabel;
          }
        }
        const resPart = it.participants.resident;
        const inRead =
          Boolean(resPart) &&
          (resPart!.status === "done" ||
            (rec.anchorOrder > 0 && effectiveProgressValue(resPart) >= rec.anchorOrder));
        if (inRead && !stat.inReadRangeAnchor && rec.anchorLabel) {
          stat.inReadRangeAnchor = rec.anchorLabel;
        }
      }
      notesByItem.set(it.item.id, stat);
    }

    let noteLinesShown = 0;
    let extraNoteItems = 0;
    for (const [itemId, stat] of notesByItem.entries()) {
      const it = itemMap.get(itemId);
      if (!it) continue;
      freshItemSet.add(itemId);
      if (noteLinesShown >= 2) {
        extraNoteItems += 1;
        continue;
      }
      const total = stat.unlocked + stat.locked;
      const lockHint = stat.locked > 0 ? `（含${stat.locked}条剧透折叠）` : "";
      if (stat.replyToResident > 0) {
        const at = stat.replyAnchor ? `${stat.replyAnchor}` : "";
        lines.push(
          `架上动向：对方在《${clipTitle(it.item.title)}》${at ? `${at}` : ""}接了你的纸条${total > stat.replyToResident ? `（共${total}条新批注）` : ""}${lockHint}`,
        );
      } else if (stat.inReadRangeAnchor) {
        const verb = it.item.kind === "screen" ? "看过" : "读过";
        lines.push(
          `架上动向：对方在《${clipTitle(it.item.title)}》你${verb}的${stat.inReadRangeAnchor}新贴了${total}条纸条${lockHint}`,
        );
      } else {
        lines.push(`架上动向：对方在《${clipTitle(it.item.title)}》新留${total}条批注${lockHint}`);
      }
      noteLinesShown += 1;
    }
    if (extraNoteItems > 0) {
      lines.push(`架上动向：另有 ${extraNoteItems} 部作品也有新批注，可用 hub.list / hub.get 查看`);
    }

    const extraItemLinesCap = 3;
    let itemUpdatesShown = 0;
    let extraUpdatedItems = 0;
    let activeTogetherItemIds: Set<string> | null = null;
    const getActiveTogetherItemIds = () => {
      if (activeTogetherItemIds === null) {
        activeTogetherItemIds = this.getActiveTogetherCinemaItemIds();
      }
      return activeTogetherItemIds;
    };
    for (const it of items) {
      const u = it.participants.user;
      const r = it.participants.resident;
      const uCreated = it.item.createdBy === "user" && it.item.createdAt > seenAtMs ? it.item.createdAt : 0;
      const uPartUpdated = u && u.updatedAt > seenAtMs ? u.updatedAt : 0;
      const eff = Math.max(uCreated, uPartUpdated);
      if (eff <= seenAtMs) continue;
      bumpMax(eff);
      if (freshItemSet.has(it.item.id)) continue;
      // Spec 12 §4.1：独看记录（mode === 'solo'）的自动建档与进度推进安静沉淀档案，绝不刷进永久历史 <turn_event>
      if (it.item.kind === "screen" && u?.mode === "solo") {
        freshItemSet.add(it.item.id);
        continue;
      }
      // 双方正在活跃伴看会话中同看（mode="together" 且都在 doing）的同步进度已由当轮 <active_activity slug="cinema"> 实时呈现，
      // 绝不把每分钟跳动的同步时间码刷进永久历史 <turn_event>（伴看结束后手动推进、新上架或状态变更仍照常播报）
      const isCowatchTogetherProgress =
        it.item.kind === "screen" &&
        uCreated <= seenAtMs &&
        u?.mode === "together" &&
        r?.mode === "together" &&
        u.status === "doing" &&
        r.status === "doing" &&
        getActiveTogetherItemIds().has(it.item.id);
      if (isCowatchTogetherProgress) {
        freshItemSet.add(it.item.id);
        continue;
      }
      // 同轮 <turn_event> 已由屋内近况按 itemId 播报过同一本书的同态翻书进度时，跳过重复的「架上动向」进度行
      // （若状态已转为 dropped/paused/want 或从 doing 变为 done，仍保留架上动向播报）
      const clippedTitle = clipTitle(it.item.title);
      const excludedBookStatus =
        it.item.kind === "book" && uCreated <= seenAtMs
          ? opts?.excludeBookProgressItems?.get(it.item.id)
          : undefined;
      if (excludedBookStatus && u?.status === excludedBookStatus) {
        freshItemSet.add(it.item.id);
        continue;
      }
      freshItemSet.add(it.item.id);
      if (itemUpdatesShown >= extraItemLinesCap) {
        extraUpdatedItems += 1;
        continue;
      }
      if (uCreated > seenAtMs && (!u?.progressLabel || u.status === "want")) {
        lines.push(`架上动向：对方新上架《${clippedTitle}》`);
      } else if (u?.progressLabel?.trim()) {
        lines.push(`架上动向：对方把《${clippedTitle}》推到${u.progressLabel.trim()}`);
      } else {
        lines.push(`架上动向：对方更新了《${clippedTitle}》状态`);
      }
      itemUpdatesShown += 1;
    }
    if (extraUpdatedItems > 0) {
      lines.push(`架上动向：另有 ${extraUpdatedItems} 部作品进度或状态有更新`);
    }

    return { lines, maxUserUpdatedAt };
  }

  /** 查询关联了活跃一起看影厅会话的影视条目 ID 集合（跳过独看记录） */
  private getActiveTogetherCinemaItemIds(): Set<string> {
    const rows = this.deps.db
      .query(
        `SELECT l.item_id, s.metadata
         FROM hub_activity_links l
         JOIN activity_sessions s ON s.id = l.activity_session_id
         WHERE s.slug = 'cinema' AND s.status IN ('active', 'stale')`,
      )
      .all() as Array<{ item_id: string; metadata: string | null }>;
    const activeTogether = new Set<string>();
    for (const row of rows) {
      let watchMode: string | undefined;
      if (row.metadata) {
        try {
          const parsed = JSON.parse(row.metadata) as { watchMode?: unknown };
          if (typeof parsed?.watchMode === "string") watchMode = parsed.watchMode;
        } catch {
          // ignore malformed metadata
        }
      }
      if (watchMode !== "solo") {
        activeTogether.add(row.item_id);
      }
    }
    return activeTogether;
  }

  /** 供 Pulse 态势板读取的书房/影单未读用户动向信号（严守防剧透） */
  getPulseSignals(seenAtMs: number): string[] {
    if (!this.isEnabled()) return [];
    const items = this.listBookAndScreenItems(40);
    if (items.length === 0) return [];
    const itemMap = new Map(items.map((it) => [it.item.id, it]));
    const signals: string[] = [];
    const seenItemIds = new Set<string>();

    const freshNoteRows = this.deps.db
      .query(
        `SELECT * FROM hub_notes
         WHERE actor = 'user' AND updated_at > ?
         ORDER BY updated_at DESC
         LIMIT 10`,
      )
      .all(seenAtMs) as HubNoteRow[];
    const pulseNoteRecs = freshNoteRows.map(mapNoteRow);
    const pulseParentMap = this.loadNoteParentsByIds(
      pulseNoteRecs.map((r) => r.replyToNoteId ?? "").filter(Boolean),
    );
    const pulseByItem = new Map<
      string,
      { cnt: number; replyToResident: boolean; inReadAnchor: string | null }
    >();
    for (const rec of pulseNoteRecs) {
      const it = itemMap.get(rec.itemId);
      if (!it) continue;
      const locked =
        rec.openedByOtherAt !== null
          ? false
          : isSpoilerLocked({
              viewer: it.participants.resident,
              anchorOrder: rec.anchorOrder,
              spoilerGuard: rec.spoilerGuard,
              isOwn: false,
            });
      const entry = pulseByItem.get(it.item.id) ?? {
        cnt: 0,
        replyToResident: false,
        inReadAnchor: null,
      };
      entry.cnt += 1;
      if (!locked) {
        if (rec.replyToNoteId) {
          const parent = pulseParentMap.get(rec.replyToNoteId);
          if (parent?.itemId === it.item.id && parent.actor === "resident") {
            entry.replyToResident = true;
          }
        }
        const resPart = it.participants.resident;
        const inRead =
          Boolean(resPart) &&
          (resPart!.status === "done" ||
            (rec.anchorOrder > 0 && effectiveProgressValue(resPart) >= rec.anchorOrder));
        if (inRead && !entry.inReadAnchor && rec.anchorLabel) {
          entry.inReadAnchor = rec.anchorLabel;
        }
      }
      pulseByItem.set(it.item.id, entry);
    }
    for (const [itemId, st] of pulseByItem.entries()) {
      if (signals.length >= 2) break;
      const it = itemMap.get(itemId);
      if (!it) continue;
      seenItemIds.add(it.item.id);
      if (st.replyToResident) {
        signals.push(`对方在《${it.item.title}》接了你的批注纸条`);
      } else if (st.inReadAnchor) {
        const verb = it.item.kind === "screen" ? "看过" : "读过";
        signals.push(`对方在《${it.item.title}》你${verb}的 ${st.inReadAnchor} 新贴了 ${st.cnt} 条纸条`);
      } else {
        signals.push(`对方在《${it.item.title}》留下了 ${st.cnt} 条新批注`);
      }
    }

    for (const it of items) {
      if (signals.length >= 2) break;
      if (seenItemIds.has(it.item.id)) continue;
      const u = it.participants.user;
      // Spec 12 §4.1 / §6.1：独看记录（mode === 'solo'）的进度推进与自动建档/剧情落盘安静沉淀档案，绝不进 Pulse pendingRelationSignals 触发唤醒
      if (it.item.kind === "screen" && u?.mode === "solo") continue;
      const uCreated = it.item.createdBy === "user" && it.item.createdAt > seenAtMs;
      const uPartUpdated = Boolean(u && u.updatedAt > seenAtMs);
      if (!uCreated && !uPartUpdated) continue;
      if (uCreated) {
        signals.push(`对方在架上新添了《${it.item.title}》`);
      } else if (u?.progressLabel?.trim()) {
        signals.push(`对方把《${it.item.title}》进度推到了 ${u.progressLabel.trim()}`);
      } else {
        signals.push(`对方更新了《${it.item.title}》的状态`);
      }
    }
    return signals;
  }

  /** 单独设置或解绑作品关联的 memory/threads 笔记路径（不动 locked_fields_json） */
  setMemoryThreadPath(itemId: string, rawPath: string | null | undefined): HubItemRecord {
    const existing = this.getItemById(itemId);
    if (!existing) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到该作品", 404);
    }
    const normalized = normalizeMemoryThreadPath(rawPath);
    const nowMs = this.deps.clock.now();
    this.deps.db
      .query("UPDATE hub_items SET memory_thread_path = ?, updated_at = ? WHERE id = ?")
      .run(normalized, nowMs, itemId);
    this.deps.onUpdated?.(itemId);
    return this.getItemById(itemId)!;
  }

  /** 检查 memory/ 下的相对路径文件当前是否存在 */
  checkMemoryThreadExists(relPath: string): boolean {
    try {
      const normalized = normalizeMemoryThreadPath(relPath);
      if (!normalized) return false;
      const fullPath = path.join(this.deps.dataDir, "memory", ...normalized.split("/"));
      return existsSync(fullPath);
    } catch {
      return false;
    }
  }

  /** 生成带存活提示的关联笔记展示文本 */
  formatMemoryThreadHint(relPath: string | null | undefined): string | null {
    if (!relPath || !relPath.trim()) return null;
    let normalized: string | null = null;
    try {
      normalized = normalizeMemoryThreadPath(relPath);
    } catch {
      return `${relPath.trim()}（路径格式异常）`;
    }
    if (!normalized) return null;
    return this.checkMemoryThreadExists(normalized)
      ? normalized
      : `${normalized}（文件当前不存在，可能已移动或归档）`;
  }

  /** 按召回的 threads/ 路径反查关联的架子作品（支持 N:1，按更新时间倒序） */
  findItemsByMemoryThreadPaths(paths: string[]): HubItemSummary[] {
    const normalizedSet = new Set<string>();
    for (const raw of paths) {
      try {
        const norm = normalizeMemoryThreadPath(raw);
        if (norm) normalizedSet.add(norm);
      } catch {
        // 非 threads/*.md 路径（如 episodes/ 或 facts/）静默忽略
      }
    }
    const normalizedPaths = Array.from(normalizedSet);
    if (normalizedPaths.length === 0) return [];
    const placeholders = normalizedPaths.map(() => "?").join(", ");
    const rows = this.deps.db
      .query(
        `SELECT id FROM hub_items WHERE memory_thread_path IN (${placeholders}) ORDER BY updated_at DESC`,
      )
      .all(...normalizedPaths) as Array<{ id: string }>;
    const results: HubItemSummary[] = [];
    for (const row of rows) {
      const summary = this.getItemSummary(row.id);
      if (summary) results.push(summary);
    }
    return results;
  }

  /** 为召回命中的 threads 笔记生成轻量反查线索块（最多 5 条） */
  buildRecallLinksContext(recalledPaths: string[]): string | null {
    if (!this.isEnabled()) return null;
    const summaries = this.findItemsByMemoryThreadPaths(recalledPaths);
    if (summaries.length === 0) return null;
    const kindLabel: Record<HubItemKind, string> = { book: "书", screen: "影", music: "乐" };
    const lines: string[] = [];
    for (const s of summaries.slice(0, 5)) {
      const parts: string[] = [kindLabel[s.item.kind]];
      const r = s.participants.resident;
      const u = s.participants.user;
      if (r) {
        parts.push(`你:${r.progressLabel?.trim() || r.status}`);
      }
      if (u) {
        parts.push(`对方:${u.progressLabel?.trim() || u.status}`);
      }
      if (s.noteCount > 0) {
        parts.push(`${s.noteCount}条批注`);
      }
      lines.push(
        `- ${s.item.memoryThreadPath} → [${s.item.id}]《${s.item.title}》（${parts.join("，")}）`,
      );
    }
    return `<hub_links note="以上召回的 threads 笔记关联了架子作品，如需原批注/进度可调 hub.get">\n${lines.join("\n")}\n</hub_links>`;
  }
}
