import { redactSecrets } from "../../core/redact.ts";
import { ulid } from "../../core/ulid.ts";
import type { MusicService } from "../music/service.ts";
import type { MusicPlaybackState, MusicPlaylistSummary, MusicTrack } from "../music/types.ts";
import {
  normalizeHubTrackEntries,
  normalizeMemoryThreadPath,
  type HubServiceHost,
} from "./hub_service_helpers.ts";
import {
  buildNeteaseExternalRef,
  downloadMusicCover,
  fetchNeteaseHubDetails,
  fetchNeteaseTrackLyrics,
  normalizeNeteaseId,
  searchNeteaseMusicCandidates,
} from "./music_netease.ts";
import {
  HubError,
  isValidHubMusicType,
  isValidParticipantStatus,
  normalizeMatchKey,
  type HubActor,
  type HubEnrichStatus,
  type HubItemMeta,
  type HubItemRecord,
  type HubItemSummary,
  type HubMusicLyricsView,
  type HubMusicMeta,
  type HubMusicSearchCandidate,
  type HubMusicTrackEntry,
  type HubMusicType,
  type HubParticipantStatus,
} from "./types.ts";

export class HubMusicService {
  constructor(private readonly host: HubServiceHost) {}

  createMusicItemInternal(input: {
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
      const existing = this.host.findItemByExternalRef("music", externalRef);
      if (existing) {
        if (input.memoryThreadPath !== undefined) {
          this.host.setMemoryThreadPath(existing.id, input.memoryThreadPath);
        }
        if (input.status && isValidParticipantStatus(input.status)) {
          const existingPart = this.host.getParticipant(existing.id, input.createdBy);
          if (!existingPart) {
            this.host.upsertParticipant(existing.id, input.createdBy, {
              status: input.status,
              ...(input.recommendationNote
                ? { recommendedBy: input.createdBy, recommendationNote: input.recommendationNote }
                : {}),
            });
          }
        }
        return this.host.getItemSummary(existing.id)!;
      }
    }

    const title =
      (input.title ?? "").trim() ||
      (isCustomPlaylist ? "" : `${musicType === "album" ? "专辑" : musicType === "playlist" ? "歌单" : "单曲"} ${rawNeteaseId}`);
    if (!title) {
      throw new HubError("INVALID_TITLE", isCustomPlaylist ? "主题歌单名称不能为空" : "音乐标题不能为空", 400);
    }

    const nowMs = this.host.deps.clock.now();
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

    this.host.deps.db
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
      this.host.upsertParticipant(id, input.createdBy, {
        status: input.status,
        ...(input.recommendationNote
          ? { recommendedBy: input.createdBy, recommendationNote: input.recommendationNote }
          : {}),
      });
    }

    this.host.deps.onUpdated?.(id);

    if (shouldAutoEnrich) {
      this.scheduleMusicEnrich(id, { fallbackCoverUrl: input.coverUrl });
    } else if (input.coverUrl || cleanTracks[0]?.coverUrl) {
      this.scheduleMusicCoverDownload(id, input.coverUrl ?? cleanTracks[0]?.coverUrl);
    }

    return this.host.getItemSummary(id)!;
  }


  // ── 音乐架子（Phase 1b · 网易云单曲/专辑/歌单 + 双人主题歌单 + 自动归档晋升） ──

  private requireMusicService(): MusicService {
    if (!this.host.deps.music) {
      throw new HubError("MUSIC_UNAVAILABLE", "音乐服务未挂载", 400);
    }
    return this.host.deps.music;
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
    this.host.inFlightEnrich.set(itemId, job);
    void job.finally(() => {
      if (this.host.inFlightEnrich.get(itemId) === job) {
        this.host.inFlightEnrich.delete(itemId);
      }
    });
  }

  private scheduleMusicCoverDownload(itemId: string, coverUrl?: string): void {
    if (!coverUrl) return;
    const job = (async () => {
      const latest = this.host.getItemById(itemId);
      if (!latest || latest.coverMediaHash || latest.lockedFields.includes("cover_media_hash")) {
        return latest;
      }
      const hash = await downloadMusicCover(coverUrl, this.host.deps.media, this.host.deps.clock.now(), {
        fetchImpl: this.host.deps.fetchImpl,
      });
      if (!hash || this.host.isStopped()) return this.host.getItemById(itemId);
      const again = this.host.getItemById(itemId);
      if (!again || again.coverMediaHash || again.lockedFields.includes("cover_media_hash")) {
        return again;
      }
      const nowMs = this.host.deps.clock.now();
      this.host.deps.db
        .query("UPDATE hub_items SET cover_media_hash = ?, updated_at = ? WHERE id = ?")
        .run(hash, nowMs, itemId);
      this.host.deps.onUpdated?.(itemId);
      return this.host.getItemById(itemId);
    })().catch(() => null);
    this.host.inFlightEnrich.set(itemId, job);
    void job.finally(() => {
      if (this.host.inFlightEnrich.get(itemId) === job) {
        this.host.inFlightEnrich.delete(itemId);
      }
    });
  }

  async enrichMusicItem(
    itemId: string,
    opts: { fallbackCoverUrl?: string; signal?: AbortSignal } = {},
  ): Promise<HubItemRecord | null> {
    const existing = this.host.getItemById(itemId);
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
      this.host.setEnrichStatus(itemId, "not_found");
      return this.host.getItemById(itemId);
    }

    const music = this.host.deps.music;
    if (!music || !(await music.netease.isAvailable())) {
      this.host.setEnrichStatus(itemId, "failed");
      return this.host.getItemById(itemId);
    }

    const mySeq = this.host.cancelInFlightEnrich(itemId, "ENRICH_SUPERSEDED");
    const localAc = new AbortController();
    this.host.enrichControllers.set(itemId, localAc);
    const onParentAbort = () => localAc.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) localAc.abort(opts.signal.reason);
      else opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }
    const isStillCurrent = () =>
      !this.host.isStopped() && !localAc.signal.aborted && this.host.enrichSeq.get(itemId) === mySeq;

    try {
      this.host.setEnrichStatus(itemId, "pending");
      const details = await fetchNeteaseHubDetails(music, musicType, neteaseId);
      if (!isStillCurrent()) return this.host.getItemById(itemId);

      const coverSourceUrl = details?.coverUrl ?? opts.fallbackCoverUrl;
      let downloadedCoverHash: string | null = null;
      const beforeCover = this.host.getItemById(itemId);
      if (!beforeCover) return null;
      if (!beforeCover.lockedFields.includes("cover_media_hash") && coverSourceUrl) {
        downloadedCoverHash = await downloadMusicCover(
          coverSourceUrl,
          this.host.deps.media,
          this.host.deps.clock.now(),
          { fetchImpl: this.host.deps.fetchImpl, signal: localAc.signal },
        );
      }

      if (!isStillCurrent()) return this.host.getItemById(itemId);
      const latest = this.host.getItemById(itemId);
      if (!latest) return null;

      if (!details) {
        if (downloadedCoverHash && !latest.coverMediaHash) {
          const nowMs = this.host.deps.clock.now();
          this.host.deps.db
            .query("UPDATE hub_items SET cover_media_hash = ?, enrich_status = 'done', enriched_at = ?, updated_at = ? WHERE id = ?")
            .run(downloadedCoverHash, nowMs, nowMs, itemId);
          this.host.deps.onUpdated?.(itemId);
        } else {
          this.host.setEnrichStatus(itemId, "not_found");
        }
        return this.host.getItemById(itemId);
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
      const nowMs = this.host.deps.clock.now();

      this.host.deps.db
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
      this.host.deps.onUpdated?.(itemId);
      return this.host.getItemById(itemId);
    } catch {
      if (isStillCurrent() && this.host.getItemById(itemId)) {
        this.host.setEnrichStatus(itemId, "failed");
      }
      return this.host.getItemById(itemId);
    } finally {
      opts.signal?.removeEventListener("abort", onParentAbort);
      if (this.host.enrichControllers.get(itemId) === localAc) {
        this.host.enrichControllers.delete(itemId);
      }
    }
  }

  /** 拉取单曲网易云同步歌词（用于详情页展阅与一键摘录） */
  async getMusicLyrics(itemId: string): Promise<HubMusicLyricsView> {
    const item = this.host.getItemById(itemId);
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
    const item = this.host.getItemById(itemId);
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

    if ((!resolvedTitle || !resolvedArtist || !resolvedCoverUrl) && this.host.deps.music) {
      try {
        const meta = await this.host.deps.music.netease.getSongMetadata(cleanId);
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

    const nowMs = this.host.deps.clock.now();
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

    this.host.deps.db
      .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextMeta), nowMs, itemId);
    this.host.deps.onUpdated?.(itemId);

    if (!item.coverMediaHash && resolvedCoverUrl) {
      this.scheduleMusicCoverDownload(itemId, resolvedCoverUrl);
    }

    return this.host.getItemById(itemId)!;
  }

  /** 从双人主题歌单移除一支曲目 */
  removeMusicPlaylistTrack(itemId: string, trackId: string): HubItemRecord {
    const item = this.host.getItemById(itemId);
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
    const nowMs = this.host.deps.clock.now();
    const nextMeta: HubItemMeta = {
      ...item.meta,
      trackCount: nextTracks.length,
      tracks: nextTracks,
    };
    this.host.deps.db
      .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextMeta), nowMs, itemId);
    this.host.deps.onUpdated?.(itemId);
    return this.host.getItemById(itemId)!;
  }

  /** 一键将架子上的单曲、专辑或歌单送入迷你唱片胶囊播放 */
  async playMusicItem(
    itemId: string,
    opts?: { trackId?: string },
  ): Promise<MusicPlaybackState> {
    const item = this.host.getItemById(itemId);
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

}
