import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import {
  mergeHubConfig,
  type HubConfig,
  type HubOpenListConfig,
  type OpenListAuthMode,
} from "../../core/config.ts";
import { redactSecrets } from "../../core/redact.ts";
import { ulid } from "../../core/ulid.ts";
import type { ActivitySessionView, CinemaEndedSummary } from "../cinema.ts";
import type { MusicPlaybackState, MusicPlaylistSummary } from "../music/types.ts";
import { extractBookSpineStyle } from "./book_spine.ts";
import { extractTitleAndYearHint } from "../cinema/cowatch/text_utils.ts";
import { HubBookService } from "./hub_book_service.ts";
import { HubMusicService } from "./hub_music_service.ts";
import { HubScreenService } from "./hub_screen_service.ts";
import {
  mapItemRow,
  mapNoteRow,
  mapParticipantRow,
  mapPlotRow,
  normalizeMemoryThreadPath,
  normalizeWatchSourceUrl,
  sanitizeWatchSourceField,
  type HubItemRow,
  type HubNoteRow,
  type HubParticipantRow,
  type HubPlotRow,
  type HubServiceDeps,
  type HubServiceHost,
} from "./hub_service_helpers.ts";
import {
  basenameOpenListPath,
  isWeakParsedTitle,
  normalizeOpenListPath,
  type OpenListBrowseEntry,
  type OpenListResolvedPlayback,
} from "./openlist.ts";
import {
  BOOK_CHAPTER_STRIDE,
  BOOK_SPINE_STYLE_VERSION,
  decodeBookProgress,
  effectiveProgressValue,
  encodeBookProgress,
  formatBookNoteAnchorLabel,
  formatBookProgressLabel,
  getHubStatusLabel,
  HubError,
  isPlaceholderCinemaTitle,
  isSpoilerLocked,
  isValidNoteType,
  isValidParticipantStatus,
  isValidStance,
  normalizeMatchKey,
  parseBookProgressLabel,
  parseScreenProgress,
  type HubActor,
  type HubBookChapterDetail,
  type HubBookMeta,
  type HubBookSearchResult,
  type HubBookTocView,
  type HubEnrichStatus,
  type HubItemDetail,
  type HubItemKind,
  type HubItemRecord,
  type HubItemSummary,
  type HubMusicLyricsView,
  type HubMusicSearchCandidate,
  type HubMusicTrackEntry,
  type HubMusicType,
  type HubNoteRecord,
  type HubNoteType,
  type HubNoteView,
  type HubParticipantMode,
  type HubParticipantRecord,
  type HubParticipantStatus,
  type HubPlotEntryView,
  type HubRecentNoteHint,
  type HubScreenMeta,
  type HubStance,
  type HubUnreadReason,
  type HubWatchSource,
  type TmdbSearchCandidate,
} from "./types.ts";

export { normalizeMemoryThreadPath, type HubServiceDeps } from "./hub_service_helpers.ts";

export class HubService {
  private readonly inFlightEnrich = new Map<string, Promise<HubItemRecord | null>>();
  private readonly enrichControllers = new Map<string, AbortController>();
  private readonly enrichSeq = new Map<string, number>();
  private stopped = false;
  private readonly screenService: HubScreenService;
  private readonly musicService: HubMusicService;
  private readonly bookService: HubBookService;

  constructor(private readonly deps: HubServiceDeps) {
    const host: HubServiceHost = {
      deps: this.deps,
      inFlightEnrich: this.inFlightEnrich,
      enrichControllers: this.enrichControllers,
      enrichSeq: this.enrichSeq,
      isStopped: () => this.stopped,
      getHubConfig: () => this.getHubConfig(),
      isEnabled: () => this.isEnabled(),
      getItemById: (id) => this.getItemById(id),
      getItemSummary: (itemId) => this.getItemSummary(itemId),
      getItemDetail: (itemId, viewer) => this.getItemDetail(itemId, viewer),
      findItemByTitle: (kind, title) => this.findItemByTitle(kind, title),
      findItemByExternalRef: (kind, externalRef) => this.findItemByExternalRef(kind, externalRef),
      createItem: (input) => this.createItem(input),
      deleteItem: (itemId) => this.deleteItem(itemId),
      getParticipant: (itemId, actor) => this.getParticipant(itemId, actor),
      upsertParticipant: (itemId, actor, patch) => this.upsertParticipant(itemId, actor, patch),
      readUnseenMap: () => this.readUnseenMap(),
      writeUnseenMap: (map) => this.writeUnseenMap(map),
      computeRecentNoteHintsForUser: (item, userPart, limit) =>
        this.computeRecentNoteHintsForUser(item, userPart, limit),
      setMemoryThreadPath: (itemId, rawPath) => this.setMemoryThreadPath(itemId, rawPath),
      cancelInFlightEnrich: (itemId, reason) => this.cancelInFlightEnrich(itemId, reason),
      scheduleEnrich: (itemId, opts) => this.scheduleEnrich(itemId, opts),
      setEnrichStatus: (itemId, status) => this.setEnrichStatus(itemId, status),
      enrichMusicItem: (itemId, opts) => this.musicService.enrichMusicItem(itemId, opts),
    };
    this.screenService = new HubScreenService(host);
    this.musicService = new HubMusicService(host);
    this.bookService = new HubBookService(host);
  }

  getHubConfig(): HubConfig {
    return mergeHubConfig(this.deps.getConfig().hub);
  }

  isEnabled(): boolean {
    return this.getHubConfig().enabled;
  }

  /** 优雅停机：清理尚未触发的延迟归档计时器并中止在途补全请求 */
  stop(): void {
    this.stopped = true;
    this.screenService.stop();
    for (const ac of this.enrichControllers.values()) {
      ac.abort(new Error("HUB_STOPPED"));
    }
    this.enrichControllers.clear();
    this.bookService.stop();
  }

  /** 等待所有已调度的分集剧情归档与 TMDB 补全任务落地（测试与优雅收尾用） */
  async flushBackgroundTasks(): Promise<void> {
    while (this.screenService.hasPendingPlotTasks() || this.inFlightEnrich.size > 0) {
      if (this.stopped) break;
      await this.screenService.flushPendingPlotTimers();
      const inFlightPlots = this.screenService.getInFlightPlotValues();
      if (inFlightPlots.length === 0 && this.inFlightEnrich.size === 0) {
        if (!this.screenService.hasPendingPlotTasks()) break;
      }
      await Promise.allSettled([
        ...inFlightPlots,
        ...Array.from(this.inFlightEnrich.values()),
      ]);
    }
    await this.bookService.flushSpineBackfill();
  }

  // ── Screen 领域委托（TMDB / OpenList / 合并 / 补全 / 伴看与分集剧情） ──────

  getTmdbKeyStatus(): Promise<{ configured: boolean }> {
    return this.screenService.getTmdbKeyStatus();
  }

  setTmdbApiKey(rawKey: string | null): Promise<{ configured: boolean }> {
    return this.screenService.setTmdbApiKey(rawKey);
  }

  getOpenListConfigView(): Promise<
    HubOpenListConfig & { tokenConfigured: boolean; passwordConfigured: boolean }
  > {
    return this.screenService.getOpenListConfigView();
  }

  updateOpenListConfig(patch: {
    enabled?: boolean;
    baseUrl?: string;
    rootPath?: string;
    authMode?: OpenListAuthMode;
    username?: string;
    timeoutMs?: number;
    token?: string | null;
    password?: string | null;
  }): Promise<HubOpenListConfig & { tokenConfigured: boolean; passwordConfigured: boolean }> {
    return this.screenService.updateOpenListConfig(patch);
  }

  testOpenListConnection(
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
    return this.screenService.testOpenListConnection(draft, signal);
  }

  browseOpenList(
    rawPath?: string | null,
    opts?: { refresh?: boolean; signal?: AbortSignal },
  ): Promise<{
    path: string;
    rootPath: string;
    entries: OpenListBrowseEntry[];
  }> {
    return this.screenService.browseOpenList(rawPath, opts);
  }

  importFromOpenList(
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
  ) {
    return this.screenService.importFromOpenList(input, signal);
  }

  /** 兼容测试反射调用 importSingleOpenListEntry（hub_openlist.test.ts） */
  private importSingleOpenListEntry(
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
  ) {
    return this.screenService.importSingleOpenListEntry(opts, signal);
  }

  resolveOpenListPlayback(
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
    return this.screenService.resolveOpenListPlayback(input, signal);
  }

  searchTmdb(query: string, signal?: AbortSignal): Promise<TmdbSearchCandidate[]> {
    return this.screenService.searchTmdb(query, signal);
  }

  mergeItems(
    targetItemId: string,
    opts: {
      sourceItemId: string;
      preferSourceWatchSource?: boolean;
    },
  ) {
    return this.screenService.mergeItems(targetItemId, opts);
  }

  enrichItem(
    itemId: string,
    opts: {
      tmdbId?: number;
      mediaType?: "tv" | "movie";
      searchMediaType?: "tv" | "movie";
      yearHint?: number | null;
      altTitles?: string[];
      mergeDuplicateByExternalRef?: boolean;
      signal?: AbortSignal;
      onError?: (err: unknown) => void;
    } = {},
  ): Promise<HubItemRecord | null> {
    return this.screenService.enrichItem(itemId, opts);
  }

  bindCinemaTitleToTmdb(opts: {
    sourceAlias?: string;
    tmdbId: number;
    mediaType: "tv" | "movie";
    titleHint?: string;
    sessionId?: string;
    signal?: AbortSignal;
  }): Promise<HubItemRecord> {
    return this.screenService.bindCinemaTitleToTmdb(opts);
  }

  revealPlot(itemId: string, plotId: string): HubPlotEntryView {
    return this.screenService.revealPlot(itemId, plotId);
  }

  resynthesizePlot(
    itemId: string,
    plotId: string,
    opts: { signal?: AbortSignal; viewer?: HubActor } = {},
  ): Promise<HubPlotEntryView> {
    return this.screenService.resynthesizePlot(itemId, plotId, opts);
  }

  deletePlot(itemId: string, plotId: string): boolean {
    return this.screenService.deletePlot(itemId, plotId);
  }

  syncCinemaSession(session: ActivitySessionView | null): HubItemRecord | null {
    return this.screenService.syncCinemaSession(session);
  }

  onCinemaSessionEnded(summary: CinemaEndedSummary): void {
    this.screenService.onCinemaSessionEnded(summary);
  }

  onCinemaSoloEpisodeCompleted(summary: CinemaEndedSummary): void {
    this.screenService.onCinemaSoloEpisodeCompleted(summary);
  }

  synthesizeSessionPlots(
    summary: CinemaEndedSummary,
    opts: { markLinkDone?: boolean; targetItemId?: string; filterDramaName?: string } = {},
  ): Promise<number> {
    return this.screenService.synthesizeSessionPlots(summary, opts);
  }

  // ── Music 领域委托 ───────────────────────────────────────────────────────

  searchMusic(
    query: string,
    musicType: HubMusicType = "track",
    limit = 15,
  ): Promise<HubMusicSearchCandidate[]> {
    return this.musicService.searchMusic(query, musicType, limit);
  }

  listNeteasePlaylists(): Promise<MusicPlaylistSummary[]> {
    return this.musicService.listNeteasePlaylists();
  }

  enrichMusicItem(
    itemId: string,
    opts: { fallbackCoverUrl?: string; signal?: AbortSignal } = {},
  ): Promise<HubItemRecord | null> {
    return this.musicService.enrichMusicItem(itemId, opts);
  }

  getMusicLyrics(itemId: string): Promise<HubMusicLyricsView> {
    return this.musicService.getMusicLyrics(itemId);
  }

  addMusicPlaylistTrack(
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
    return this.musicService.addMusicPlaylistTrack(itemId, input, actor);
  }

  removeMusicPlaylistTrack(itemId: string, trackId: string): HubItemRecord {
    return this.musicService.removeMusicPlaylistTrack(itemId, trackId);
  }

  playMusicItem(
    itemId: string,
    opts?: { trackId?: string },
  ): Promise<MusicPlaybackState> {
    return this.musicService.playMusicItem(itemId, opts);
  }

  // ── Book 领域委托 ────────────────────────────────────────────────────────

  importBookFile(input: {
    itemId?: string;
    bytes?: Uint8Array;
    filename?: string;
    localFilePath?: string;
    title?: string;
    creator?: string;
    status?: HubParticipantStatus;
    createdBy?: HubActor;
  }): Promise<HubItemSummary> {
    return this.bookService.importBookFile(input);
  }

  reindexBook(itemId: string): Promise<HubBookTocView> {
    return this.bookService.reindexBook(itemId);
  }

  getBookToc(itemId: string): HubBookTocView {
    return this.bookService.getBookToc(itemId);
  }

  getBookChapter(itemId: string, chapterIndex: number, viewer: HubActor): HubBookChapterDetail {
    return this.bookService.getBookChapter(itemId, chapterIndex, viewer);
  }

  searchBook(
    itemId: string,
    rawQuery: string,
    opts?: { limit?: number },
  ): HubBookSearchResult {
    return this.bookService.searchBook(itemId, rawQuery, opts);
  }

  readBookChapterForResident(
    itemId: string,
    chapterIndex: number,
    opts?: { offsetPara?: number; maxChars?: number },
  ) {
    return this.bookService.readBookChapterForResident(itemId, chapterIndex, opts);
  }

  getBookViewportContext(
    itemId: string,
    chapterIndex: number,
    paraIndex: number,
    maxCharsOverride?: number,
  ) {
    return this.bookService.getBookViewportContext(itemId, chapterIndex, paraIndex, maxCharsOverride);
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
        this.bookService.scheduleBookSpineBackfill(item.id, item.coverMediaHash);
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
      return this.musicService.createMusicItemInternal({ ...input, createdBy });
    }
    if (kind === "book") {
      return this.bookService.createBookItemInternal({ ...input, createdBy });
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
    this.screenService.abortItemPlots(itemId, "ITEM_DELETED");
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
      const snapped = this.bookService.snapBookNoteAnchorInChapter(itemId, anchorOrder, quoteText);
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
      this.bookService.clearSpineBackfillAttempted(itemId);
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
