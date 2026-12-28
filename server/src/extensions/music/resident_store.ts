import crypto from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Clock } from "../../core/clock.ts";
import {
  MusicError,
  type MusicHandoverAction,
  type MusicHandoverItem,
  type MusicHandoverStatus,
  type MusicPodcastProgressItem,
  type MusicPodcastTranscriptItem,
  type MusicPodcastTranscriptSegment,
  type MusicResourceType,
  type MusicTrack,
  type ResidentMusicHistoryItem,
  type ResidentMusicLikeItem,
  type ResidentMusicPlaylistSummary,
  type ResidentMusicPlaylistTrackItem,
  type ResidentPodcastSubItem,
} from "./types.ts";

/** 持久化递歌默认 7 天有效，过期后不再作为待收卡片弹出 */
export const HANDOVER_TTL_MS = 7 * 24 * 3600 * 1000;

export function truncateCodePoints(raw: string, maxLen: number): string {
  const chars = Array.from(raw);
  if (chars.length <= maxLen) return raw;
  return chars.slice(0, maxLen).join("");
}

/** 仅放行无凭据、无控制字符的 http/https 封面地址（≤512 字符），防止非预期协议入库。 */
export function sanitizeCoverUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username || parsed.password) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

function cleanCoverUrl(raw: string | null | undefined): string | null {
  return sanitizeCoverUrl(raw) ?? null;
}

function cleanOptionalText(raw: string | null | undefined, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return truncateCodePoints(trimmed, maxLen);
}

function cleanRequiredText(raw: string | null | undefined, maxLen: number, fallback = ""): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  return truncateCodePoints(trimmed, maxLen);
}

function normalizeResourceType(raw?: string | null, trackId?: string): MusicResourceType {
  if (raw === "program") return "program";
  if (raw === "song") return "song";
  if (trackId && (trackId.startsWith("netease_dj:") || trackId.startsWith("rss_ep:"))) {
    return "program";
  }
  return "song";
}

function inferTrackSource(trackId: string): string {
  if (trackId.startsWith("netease_dj:")) return "netease_dj";
  if (trackId.startsWith("netease:")) return "netease";
  if (trackId.startsWith("rss_ep:") || trackId.startsWith("rss:")) return "rss";
  if (trackId.startsWith("local:")) return "local";
  return "netease";
}

function inferPodcastSource(radioId: string): string {
  if (radioId.startsWith("netease_dj_radio:")) return "netease_dj";
  if (radioId.startsWith("rss_feed:")) return "rss";
  const idx = radioId.indexOf(":");
  return idx > 0 ? radioId.slice(0, idx) : "netease_dj";
}

function isValidPrefixedRadioId(radioId: string): boolean {
  return /^(netease_dj_radio|rss_feed):[^\s:]{1,120}$/.test(radioId);
}

function isValidPrefixedTrackId(trackId: string): boolean {
  return /^(netease|netease_dj|rss_ep|rss|local):[^\s]{1,160}$/.test(trackId);
}

function genId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

export interface ResidentTrackRecordInput {
  trackId: string;
  resourceType?: MusicResourceType;
  title: string;
  artist?: string;
  album?: string;
  coverUrl?: string;
  durationSec?: number;
  mainTrackId?: string;
  note?: string;
}

/**
 * Spec 13 Phase 2 · Psyber 本地音乐/播客库、双人播客断点、文字稿缓存与持久化递歌存储。
 * 全部写本地 SQLite 独立表，与 User 侧网易云账号彻底解耦，互不覆写。
 */
export class ResidentMusicStore {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  // ==================== 1. Psyber 红心喜欢 ====================

  likeTrack(input: ResidentTrackRecordInput): ResidentMusicLikeItem {
    const trackId = input.trackId.trim();
    if (!isValidPrefixedTrackId(trackId)) {
      throw new MusicError("INVALID_TRACK_ID", "曲目 ID 须带有效音源前缀（如 netease:123）", 400);
    }
    const title = cleanRequiredText(input.title, 160);
    if (!title) {
      throw new MusicError("MISSING_TITLE", "缺少曲目标题", 400);
    }
    const resourceType = normalizeResourceType(input.resourceType, trackId);
    const artist = cleanRequiredText(input.artist, 120);
    const album = cleanRequiredText(input.album, 120);
    const coverUrl = cleanCoverUrl(input.coverUrl);
    const durationSec =
      typeof input.durationSec === "number" && Number.isFinite(input.durationSec) && input.durationSec >= 0
        ? Math.round(input.durationSec)
        : null;
    const mainTrackId = cleanOptionalText(input.mainTrackId, 120) ?? null;
    const note = cleanOptionalText(input.note, 240) ?? null;
    const nowMs = this.clock.now();

    this.db
      .query(
        `INSERT INTO resident_music_likes
          (track_id, resource_type, title, artist, album, cover_url, duration_sec, main_track_id, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(track_id) DO UPDATE SET
          resource_type = excluded.resource_type,
          title = excluded.title,
          artist = excluded.artist,
          album = excluded.album,
          cover_url = COALESCE(excluded.cover_url, resident_music_likes.cover_url),
          duration_sec = COALESCE(excluded.duration_sec, resident_music_likes.duration_sec),
          main_track_id = COALESCE(excluded.main_track_id, resident_music_likes.main_track_id),
          note = COALESCE(excluded.note, resident_music_likes.note),
          created_at = excluded.created_at`,
      )
      .run(
        trackId,
        resourceType,
        title,
        artist,
        album,
        coverUrl,
        durationSec,
        mainTrackId,
        note,
        nowMs,
      );

    return this.getLike(trackId)!;
  }

  unlikeTrack(trackId: string): boolean {
    const clean = trackId.trim();
    if (!clean) return false;
    const res = this.db.query("DELETE FROM resident_music_likes WHERE track_id = ?").run(clean);
    return res.changes > 0;
  }

  getLike(trackId: string): ResidentMusicLikeItem | null {
    const row = this.db
      .query(
        `SELECT track_id, resource_type, title, artist, album, cover_url, duration_sec, main_track_id, note, created_at
         FROM resident_music_likes WHERE track_id = ?`,
      )
      .get(trackId.trim()) as Record<string, unknown> | null;
    return row ? this.mapLikeRow(row) : null;
  }

  listLikes(limit = 100): ResidentMusicLikeItem[] {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db
      .query(
        `SELECT track_id, resource_type, title, artist, album, cover_url, duration_sec, main_track_id, note, created_at
         FROM resident_music_likes ORDER BY created_at DESC LIMIT ?`,
      )
      .all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapLikeRow(r));
  }

  listAllHeardTrackIds(): Set<string> {
    const ids = new Set<string>();
    const likes = this.db
      .query("SELECT DISTINCT track_id FROM resident_music_likes")
      .all() as Array<{ track_id: string }>;
    for (const r of likes) ids.add(r.track_id);
    const hist = this.db
      .query("SELECT DISTINCT track_id FROM resident_music_history")
      .all() as Array<{ track_id: string }>;
    for (const r of hist) ids.add(r.track_id);
    return ids;
  }

  countLikes(): number {
    const row = this.db.query("SELECT COUNT(*) AS cnt FROM resident_music_likes").get() as {
      cnt: number;
    } | null;
    return row?.cnt ?? 0;
  }

  // ==================== 2. Psyber 自建歌单 ====================

  createPlaylist(input: {
    name: string;
    description?: string;
    coverUrl?: string;
  }): ResidentMusicPlaylistSummary {
    const name = cleanRequiredText(input.name, 80);
    if (!name) {
      throw new MusicError("MISSING_NAME", "歌单名称不能为空", 400);
    }
    const description = cleanRequiredText(input.description, 300);
    const coverUrl = cleanCoverUrl(input.coverUrl);
    const nowMs = this.clock.now();
    const id = genId("rpl");

    this.db
      .query(
        `INSERT INTO resident_music_playlists (id, name, description, cover_url, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, name, description, coverUrl, nowMs, nowMs);

    return this.getPlaylist(id)!;
  }

  getPlaylist(playlistId: string): ResidentMusicPlaylistSummary | null {
    const row = this.db
      .query(
        `SELECT p.id, p.name, p.description, p.cover_url, p.created_at, p.updated_at,
                (SELECT COUNT(*) FROM resident_music_playlist_tracks t WHERE t.playlist_id = p.id) AS track_count,
                (SELECT t.cover_url FROM resident_music_playlist_tracks t
                  WHERE t.playlist_id = p.id AND t.cover_url IS NOT NULL AND t.cover_url != ''
                  ORDER BY t.position ASC, t.added_at ASC LIMIT 1) AS first_track_cover
         FROM resident_music_playlists p WHERE p.id = ?`,
      )
      .get(playlistId.trim()) as Record<string, unknown> | null;
    return row ? this.mapPlaylistRow(row) : null;
  }

  listPlaylists(): ResidentMusicPlaylistSummary[] {
    const rows = this.db
      .query(
        `SELECT p.id, p.name, p.description, p.cover_url, p.created_at, p.updated_at,
                (SELECT COUNT(*) FROM resident_music_playlist_tracks t WHERE t.playlist_id = p.id) AS track_count,
                (SELECT t.cover_url FROM resident_music_playlist_tracks t
                  WHERE t.playlist_id = p.id AND t.cover_url IS NOT NULL AND t.cover_url != ''
                  ORDER BY t.position ASC, t.added_at ASC LIMIT 1) AS first_track_cover
         FROM resident_music_playlists p ORDER BY p.updated_at DESC, p.created_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPlaylistRow(r));
  }

  deletePlaylist(playlistId: string): boolean {
    const res = this.db
      .query("DELETE FROM resident_music_playlists WHERE id = ?")
      .run(playlistId.trim());
    return res.changes > 0;
  }

  addTrackToPlaylist(
    playlistId: string,
    input: ResidentTrackRecordInput,
  ): ResidentMusicPlaylistTrackItem {
    const pid = playlistId.trim();
    const playlist = this.getPlaylist(pid);
    if (!playlist) {
      throw new MusicError("PLAYLIST_NOT_FOUND", `找不到 TA 的歌单 ${pid}`, 404);
    }
    const trackId = input.trackId.trim();
    if (!isValidPrefixedTrackId(trackId)) {
      throw new MusicError("INVALID_TRACK_ID", "曲目 ID 须带有效音源前缀", 400);
    }
    const title = cleanRequiredText(input.title, 160);
    if (!title) {
      throw new MusicError("MISSING_TITLE", "缺少曲目标题", 400);
    }
    const resourceType = normalizeResourceType(input.resourceType, trackId);
    const artist = cleanRequiredText(input.artist, 120);
    const album = cleanRequiredText(input.album, 120);
    const coverUrl = cleanCoverUrl(input.coverUrl);
    const durationSec =
      typeof input.durationSec === "number" && Number.isFinite(input.durationSec) && input.durationSec >= 0
        ? Math.round(input.durationSec)
        : null;
    const mainTrackId = cleanOptionalText(input.mainTrackId, 120) ?? null;
    const note = cleanOptionalText(input.note, 240) ?? null;
    const nowMs = this.clock.now();

    const maxPosRow = this.db
      .query(
        "SELECT COALESCE(MAX(position), -1) AS max_pos FROM resident_music_playlist_tracks WHERE playlist_id = ?",
      )
      .get(pid) as { max_pos: number } | null;
    const nextPos = (maxPosRow?.max_pos ?? -1) + 1;

    this.db
      .query(
        `INSERT INTO resident_music_playlist_tracks
          (playlist_id, track_id, resource_type, title, artist, album, cover_url, duration_sec, main_track_id, note, position, added_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(playlist_id, track_id) DO UPDATE SET
          title = excluded.title,
          artist = excluded.artist,
          album = excluded.album,
          cover_url = COALESCE(excluded.cover_url, resident_music_playlist_tracks.cover_url),
          duration_sec = COALESCE(excluded.duration_sec, resident_music_playlist_tracks.duration_sec),
          main_track_id = COALESCE(excluded.main_track_id, resident_music_playlist_tracks.main_track_id),
          note = COALESCE(excluded.note, resident_music_playlist_tracks.note),
          added_at = excluded.added_at`,
      )
      .run(
        pid,
        trackId,
        resourceType,
        title,
        artist,
        album,
        coverUrl,
        durationSec,
        mainTrackId,
        note,
        nextPos,
        nowMs,
      );

    this.db
      .query("UPDATE resident_music_playlists SET updated_at = ? WHERE id = ?")
      .run(nowMs, pid);

    const row = this.db
      .query(
        `SELECT playlist_id, track_id, resource_type, title, artist, album, cover_url, duration_sec, main_track_id, note, position, added_at
         FROM resident_music_playlist_tracks WHERE playlist_id = ? AND track_id = ?`,
      )
      .get(pid, trackId) as Record<string, unknown>;
    return this.mapPlaylistTrackRow(row);
  }

  removeTrackFromPlaylist(playlistId: string, trackId: string): boolean {
    const pid = playlistId.trim();
    const tid = trackId.trim();
    const res = this.db
      .query("DELETE FROM resident_music_playlist_tracks WHERE playlist_id = ? AND track_id = ?")
      .run(pid, tid);
    if (res.changes > 0) {
      this.db
        .query("UPDATE resident_music_playlists SET updated_at = ? WHERE id = ?")
        .run(this.clock.now(), pid);
      return true;
    }
    return false;
  }

  listPlaylistTracksPage(
    playlistId: string,
    limit = 50,
    offset = 0,
  ): {
    playlist: ResidentMusicPlaylistSummary;
    tracks: ResidentMusicPlaylistTrackItem[];
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  } {
    const pid = playlistId.trim();
    const playlist = this.getPlaylist(pid);
    if (!playlist) {
      throw new MusicError("PLAYLIST_NOT_FOUND", `找不到 TA 的歌单 ${pid}`, 404);
    }
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const safeOffset = Math.max(0, Math.floor(offset));
    const rows = this.db
      .query(
        `SELECT playlist_id, track_id, resource_type, title, artist, album, cover_url, duration_sec, main_track_id, note, position, added_at
         FROM resident_music_playlist_tracks
         WHERE playlist_id = ?
         ORDER BY position ASC, added_at ASC
         LIMIT ? OFFSET ?`,
      )
      .all(pid, safeLimit, safeOffset) as Array<Record<string, unknown>>;
    const tracks = rows.map((r) => this.mapPlaylistTrackRow(r));
    return {
      playlist,
      tracks,
      total: playlist.trackCount,
      limit: safeLimit,
      offset: safeOffset,
      hasMore: safeOffset + tracks.length < playlist.trackCount,
    };
  }

  // ==================== 3. Psyber 播客频道订阅 ====================

  subscribePodcast(input: {
    radioId: string;
    source?: string;
    title: string;
    host?: string;
    description?: string;
    coverUrl?: string;
    note?: string;
  }): ResidentPodcastSubItem {
    const radioId = input.radioId.trim();
    if (!isValidPrefixedRadioId(radioId)) {
      throw new MusicError(
        "INVALID_RADIO_ID",
        "播客频道 ID 须带源前缀（如 netease_dj_radio:<rid> 或 rss_feed:<hash>）",
        400,
      );
    }
    const title = cleanRequiredText(input.title, 160);
    if (!title) {
      throw new MusicError("MISSING_TITLE", "播客频道名称不能为空", 400);
    }
    const source = cleanRequiredText(input.source, 32, inferPodcastSource(radioId));
    const host = cleanRequiredText(input.host, 120);
    const description = cleanRequiredText(input.description, 500);
    const coverUrl = cleanCoverUrl(input.coverUrl);
    const note = cleanOptionalText(input.note, 240) ?? null;
    const nowMs = this.clock.now();

    this.db
      .query(
        `INSERT INTO resident_podcast_subs
          (radio_id, source, title, host, description, cover_url, note, subscribed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(radio_id) DO UPDATE SET
          title = excluded.title,
          host = excluded.host,
          description = CASE WHEN excluded.description != '' THEN excluded.description ELSE resident_podcast_subs.description END,
          cover_url = COALESCE(excluded.cover_url, resident_podcast_subs.cover_url),
          note = COALESCE(excluded.note, resident_podcast_subs.note),
          subscribed_at = excluded.subscribed_at`,
      )
      .run(radioId, source, title, host, description, coverUrl, note, nowMs);

    return this.getPodcastSub(radioId)!;
  }

  unsubscribePodcast(radioId: string): boolean {
    const res = this.db
      .query("DELETE FROM resident_podcast_subs WHERE radio_id = ?")
      .run(radioId.trim());
    return res.changes > 0;
  }

  getPodcastSub(radioId: string): ResidentPodcastSubItem | null {
    const row = this.db
      .query(
        `SELECT radio_id, source, title, host, description, cover_url, note, subscribed_at
         FROM resident_podcast_subs WHERE radio_id = ?`,
      )
      .get(radioId.trim()) as Record<string, unknown> | null;
    return row ? this.mapPodcastSubRow(row) : null;
  }

  listPodcastSubs(): ResidentPodcastSubItem[] {
    const rows = this.db
      .query(
        `SELECT radio_id, source, title, host, description, cover_url, note, subscribed_at
         FROM resident_podcast_subs ORDER BY subscribed_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPodcastSubRow(r));
  }

  countPodcastSubs(): number {
    const row = this.db.query("SELECT COUNT(*) AS cnt FROM resident_podcast_subs").get() as {
      cnt: number;
    } | null;
    return row?.cnt ?? 0;
  }

  // ==================== 4. Psyber 收听历史 ====================

  recordHistory(input: {
    trackId: string;
    resourceType?: MusicResourceType;
    title: string;
    artist?: string;
    coverUrl?: string;
    durationSec?: number;
    note?: string;
  }): ResidentMusicHistoryItem {
    const trackId = input.trackId.trim();
    const title = cleanRequiredText(input.title, 160);
    if (!trackId || !title) {
      throw new MusicError("INVALID_HISTORY", "缺少曲目 ID 或标题", 400);
    }
    const resourceType = normalizeResourceType(input.resourceType, trackId);
    const artist = cleanRequiredText(input.artist, 120);
    const coverUrl = cleanCoverUrl(input.coverUrl);
    const durationSec =
      typeof input.durationSec === "number" && Number.isFinite(input.durationSec) && input.durationSec >= 0
        ? Math.round(input.durationSec)
        : null;
    const note = cleanOptionalText(input.note, 240) ?? null;
    const nowMs = this.clock.now();

    const info = this.db
      .query(
        `INSERT INTO resident_music_history
          (track_id, resource_type, title, artist, cover_url, duration_sec, listened_at, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(trackId, resourceType, title, artist, coverUrl, durationSec, nowMs, note);

    const row = this.db
      .query(
        `SELECT id, track_id, resource_type, title, artist, cover_url, duration_sec, listened_at, note
         FROM resident_music_history WHERE id = ?`,
      )
      .get(Number(info.lastInsertRowid)) as Record<string, unknown>;
    return this.mapHistoryRow(row);
  }

  listHistory(limit = 50): ResidentMusicHistoryItem[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .query(
        `SELECT id, track_id, resource_type, title, artist, cover_url, duration_sec, listened_at, note
         FROM resident_music_history ORDER BY listened_at DESC, id DESC LIMIT ?`,
      )
      .all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapHistoryRow(r));
  }

  countHistory(): number {
    const row = this.db.query("SELECT COUNT(*) AS cnt FROM resident_music_history").get() as {
      cnt: number;
    } | null;
    return row?.cnt ?? 0;
  }

  // ==================== 5. 双人播客断点进度（按 actor 隔离） ====================

  upsertPodcastProgress(input: {
    actor: "user" | "resident";
    programId: string;
    radioId?: string;
    positionSec?: number;
    durationSec?: number;
    completed?: boolean;
    note?: string;
  }): MusicPodcastProgressItem {
    const actor = input.actor === "resident" ? "resident" : "user";
    const programId = input.programId.trim();
    if (!programId) {
      throw new MusicError("MISSING_PROGRAM_ID", "缺少播客单集 ID", 400);
    }
    const existing = this.getPodcastProgress(actor, programId);
    const radioId = cleanRequiredText(input.radioId, 160) || existing?.radioId || "";
    const hasPosition =
      typeof input.positionSec === "number" && Number.isFinite(input.positionSec) && input.positionSec >= 0;
    const hasDuration =
      typeof input.durationSec === "number" && Number.isFinite(input.durationSec) && input.durationSec > 0;
    const durationSec = hasDuration ? Math.floor(input.durationSec!) : (existing?.durationSec ?? 0);
    // 显式重置为未听完且未传新断点时，若旧断点位于结尾区间，自动归零防下次无 completed 上报因 nearEnd 翻回已听完
    const existingNearEnd = Boolean(
      existing &&
        (durationSec > 15
          ? durationSec - existing.positionSec <= 15
          : existing.completed && existing.durationSec > 0 && existing.positionSec >= existing.durationSec),
    );
    const positionSec = hasPosition
      ? Math.floor(input.positionSec!)
      : input.completed === false && existingNearEnd
        ? 0
        : (existing?.positionSec ?? 0);
    const nearEnd = durationSec > 15 && durationSec - positionSec <= 15;
    let completed: number;
    if (input.completed === true) {
      completed = 1;
    } else if (input.completed === false) {
      completed = 0;
    } else if (nearEnd) {
      completed = 1;
    } else {
      completed = existing?.completed ? 1 : 0;
    }
    let noteValue: string | null;
    if (input.note !== undefined) {
      noteValue = cleanOptionalText(input.note, 240) ?? null;
    } else {
      noteValue = existing?.note ?? null;
    }
    const nowMs = this.clock.now();

    this.db
      .query(
        `INSERT INTO music_podcast_progress
          (actor, program_id, radio_id, position_sec, duration_sec, completed, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(actor, program_id) DO UPDATE SET
          radio_id = excluded.radio_id,
          position_sec = excluded.position_sec,
          duration_sec = excluded.duration_sec,
          completed = excluded.completed,
          note = excluded.note,
          updated_at = excluded.updated_at`,
      )
      .run(actor, programId, radioId, positionSec, durationSec, completed, noteValue, nowMs);

    return this.getPodcastProgress(actor, programId)!;
  }

  getPodcastProgress(actor: "user" | "resident", programId: string): MusicPodcastProgressItem | null {
    const row = this.db
      .query(
        `SELECT actor, program_id, radio_id, position_sec, duration_sec, completed, note, updated_at
         FROM music_podcast_progress WHERE actor = ? AND program_id = ?`,
      )
      .get(actor, programId.trim()) as Record<string, unknown> | null;
    return row ? this.mapPodcastProgressRow(row) : null;
  }

  listPodcastProgress(actor: "user" | "resident", limit = 50): MusicPodcastProgressItem[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .query(
        `SELECT actor, program_id, radio_id, position_sec, duration_sec, completed, note, updated_at
         FROM music_podcast_progress WHERE actor = ? ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(actor, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPodcastProgressRow(r));
  }

  listPodcastProgressForPrograms(programIds: string[]): {
    user: Map<string, MusicPodcastProgressItem>;
    resident: Map<string, MusicPodcastProgressItem>;
  } {
    const user = new Map<string, MusicPodcastProgressItem>();
    const resident = new Map<string, MusicPodcastProgressItem>();
    const cleanIds = Array.from(
      new Set(programIds.map((id) => id.trim()).filter((id) => id.length > 0)),
    );
    if (cleanIds.length === 0) return { user, resident };
    const placeholders = cleanIds.map(() => "?").join(", ");
    const rows = this.db
      .query(
        `SELECT actor, program_id, radio_id, position_sec, duration_sec, completed, note, updated_at
         FROM music_podcast_progress
         WHERE program_id IN (${placeholders})`,
      )
      .all(...cleanIds) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const item = this.mapPodcastProgressRow(row);
      if (item.actor === "resident") {
        resident.set(item.programId, item);
      } else {
        user.set(item.programId, item);
      }
    }
    return { user, resident };
  }

  listHistoryByTrackIds(trackIds: string[]): Map<string, ResidentMusicHistoryItem> {
    const map = new Map<string, ResidentMusicHistoryItem>();
    const cleanIds = Array.from(
      new Set(trackIds.map((id) => id.trim()).filter((id) => id.length > 0)),
    );
    if (cleanIds.length === 0) return map;
    const placeholders = cleanIds.map(() => "?").join(", ");
    const rows = this.db
      .query(
        `SELECT id, track_id, resource_type, title, artist, cover_url, duration_sec, listened_at, note
         FROM resident_music_history
         WHERE track_id IN (${placeholders})
         ORDER BY listened_at DESC, id DESC`,
      )
      .all(...cleanIds) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const item = this.mapHistoryRow(row);
      if (!map.has(item.trackId)) {
        map.set(item.trackId, item);
      }
    }
    return map;
  }

  // ==================== 6. 播客文字稿共享缓存（Phase 3 复用） ====================

  saveTranscript(input: {
    programId: string;
    source?: string;
    engine: string;
    language?: string;
    segments: MusicPodcastTranscriptSegment[];
    fullText?: string;
  }): MusicPodcastTranscriptItem {
    const programId = input.programId.trim();
    if (!programId) {
      throw new MusicError("MISSING_PROGRAM_ID", "缺少播客单集 ID", 400);
    }
    const source = cleanRequiredText(input.source, 32, inferTrackSource(programId));
    const engine = cleanRequiredText(input.engine, 48, "apple_speech");
    const language = cleanRequiredText(input.language, 32, "zh-CN");
    const segmentsJson = JSON.stringify(input.segments ?? []);
    const fullText =
      input.fullText !== undefined
        ? input.fullText
        : (input.segments ?? []).map((s) => s.text).join("\n");
    const nowMs = this.clock.now();

    this.db
      .query(
        `INSERT INTO music_podcast_transcripts
          (program_id, source, engine, language, segments_json, full_text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(program_id) DO UPDATE SET
          source = excluded.source,
          engine = excluded.engine,
          language = excluded.language,
          segments_json = excluded.segments_json,
          full_text = excluded.full_text,
          created_at = excluded.created_at`,
      )
      .run(programId, source, engine, language, segmentsJson, fullText, nowMs);

    return this.getTranscript(programId)!;
  }

  getTranscript(programId: string): MusicPodcastTranscriptItem | null {
    const row = this.db
      .query(
        `SELECT program_id, source, engine, language, segments_json, full_text, created_at
         FROM music_podcast_transcripts WHERE program_id = ?`,
      )
      .get(programId.trim()) as Record<string, unknown> | null;
    if (!row) return null;
    let segments: MusicPodcastTranscriptSegment[] = [];
    try {
      const parsed = JSON.parse(String(row.segments_json ?? "[]"));
      if (Array.isArray(parsed)) {
        segments = parsed
          .filter((x) => x && typeof x === "object")
          .map((x) => ({
            startSec: Number((x as Record<string, unknown>).startSec ?? 0),
            endSec: Number((x as Record<string, unknown>).endSec ?? 0),
            text: String((x as Record<string, unknown>).text ?? ""),
          }));
      }
    } catch {
      segments = [];
    }
    return {
      programId: String(row.program_id),
      source: String(row.source ?? "netease_dj"),
      engine: String(row.engine ?? ""),
      language: String(row.language ?? "zh-CN"),
      segments,
      fullText: String(row.full_text ?? ""),
      createdAt: Number(row.created_at ?? 0),
    };
  }

  // ==================== 7. 持久化递歌队列（music_handovers） ====================

  createHandover(input: {
    track: MusicTrack;
    resourceType?: MusicResourceType;
    mainTrackId?: string;
    note?: string;
    ttlMs?: number;
  }): MusicHandoverItem {
    const trackId = input.track.id.trim();
    const title = cleanRequiredText(input.track.title, 160);
    if (!trackId || !title) {
      throw new MusicError("INVALID_HANDOVER", "递歌缺少有效曲目信息", 400);
    }
    const nowMs = this.clock.now();
    const ttlMs =
      typeof input.ttlMs === "number" && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? Math.floor(input.ttlMs)
        : HANDOVER_TTL_MS;
    const id = genId("ho");
    const resourceType = normalizeResourceType(input.resourceType, trackId);
    const artist = cleanRequiredText(input.track.artist, 120);
    const album = cleanRequiredText(input.track.album, 120);
    const coverUrl = cleanCoverUrl(input.track.coverUrl);
    const durationSec =
      typeof input.track.durationSec === "number" &&
      Number.isFinite(input.track.durationSec) &&
      input.track.durationSec >= 0
        ? Math.round(input.track.durationSec)
        : null;
    const mainTrackId = cleanOptionalText(input.mainTrackId, 120) ?? null;
    const note = cleanRequiredText(input.note, 80);

    this.db
      .query(
        `INSERT INTO music_handovers
          (id, track_id, resource_type, title, artist, album, cover_url, duration_sec, main_track_id, note, status, created_at, expires_at, handled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)`,
      )
      .run(
        id,
        trackId,
        resourceType,
        title,
        artist,
        album,
        coverUrl,
        durationSec,
        mainTrackId,
        note,
        nowMs,
        nowMs + ttlMs,
      );

    return this.getHandover(id)!;
  }

  getHandover(id: string): MusicHandoverItem | null {
    const row = this.db
      .query(
        `SELECT id, track_id, resource_type, title, artist, album, cover_url, duration_sec, main_track_id, note, status, created_at, expires_at, handled_at
         FROM music_handovers WHERE id = ?`,
      )
      .get(id.trim()) as Record<string, unknown> | null;
    return row ? this.mapHandoverRow(row) : null;
  }

  listHandovers(opts?: {
    status?: MusicHandoverStatus | "all";
    limit?: number;
  }): MusicHandoverItem[] {
    const status = opts?.status ?? "pending";
    const safeLimit = Math.max(1, Math.min(100, Math.floor(opts?.limit ?? 20)));
    const nowMs = this.clock.now();
    let rows: Array<Record<string, unknown>>;
    if (status === "all") {
      rows = this.db
        .query(
          `SELECT id, track_id, resource_type, title, artist, album, cover_url, duration_sec, main_track_id, note, status, created_at, expires_at, handled_at
           FROM music_handovers ORDER BY created_at DESC LIMIT ?`,
        )
        .all(safeLimit) as Array<Record<string, unknown>>;
    } else if (status === "pending") {
      rows = this.db
        .query(
          `SELECT id, track_id, resource_type, title, artist, album, cover_url, duration_sec, main_track_id, note, status, created_at, expires_at, handled_at
           FROM music_handovers
           WHERE status = 'pending' AND expires_at > ?
           ORDER BY created_at DESC LIMIT ?`,
        )
        .all(nowMs, safeLimit) as Array<Record<string, unknown>>;
    } else {
      rows = this.db
        .query(
          `SELECT id, track_id, resource_type, title, artist, album, cover_url, duration_sec, main_track_id, note, status, created_at, expires_at, handled_at
           FROM music_handovers
           WHERE status = ?
           ORDER BY created_at DESC LIMIT ?`,
        )
        .all(status, safeLimit) as Array<Record<string, unknown>>;
    }
    return rows.map((r) => this.mapHandoverRow(r));
  }

  countPendingHandovers(): number {
    const nowMs = this.clock.now();
    const row = this.db
      .query(
        "SELECT COUNT(*) AS cnt FROM music_handovers WHERE status = 'pending' AND expires_at > ?",
      )
      .get(nowMs) as { cnt: number } | null;
    return row?.cnt ?? 0;
  }

  actOnHandover(id: string, action: MusicHandoverAction): MusicHandoverItem | null {
    const cleanId = id.trim();
    const existing = this.getHandover(cleanId);
    if (!existing) return null;
    const nowMs = this.clock.now();
    const nextStatus: MusicHandoverStatus = action === "accept" ? "accepted" : "dismissed";
    const res = this.db
      .query(
        "UPDATE music_handovers SET status = ?, handled_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ?",
      )
      .run(nextStatus, nowMs, cleanId, nowMs);
    if (res.changes === 0) {
      const latest = this.getHandover(cleanId);
      if (!latest) return null;
      if (latest.status !== "pending") {
        throw new MusicError(
          "HANDOVER_ALREADY_HANDLED",
          `这条递歌已被处理（当前状态：${latest.status}）`,
          409,
        );
      }
      throw new MusicError("HANDOVER_EXPIRED", "这条递歌已过期", 409);
    }
    return this.getHandover(cleanId);
  }

  // ==================== 8. 辅助查询（白名单与统计） ====================

  /** 从 Psyber 本地红心、歌单曲目、收听历史或递歌中反查已知曲目元数据（用于防幻觉白名单兜底） */
  findStoredTrack(trackId: string): MusicTrack | null {
    const clean = trackId.trim();
    if (!clean) return null;

    const like = this.getLike(clean);
    if (like) {
      return {
        id: like.trackId,
        source: inferTrackSource(like.trackId),
        title: like.title,
        artist: like.artist || "未知歌手",
        ...(like.album ? { album: like.album } : {}),
        ...(like.coverUrl ? { coverUrl: like.coverUrl } : {}),
        ...(like.durationSec !== undefined ? { durationSec: like.durationSec } : {}),
      };
    }

    const ptRow = this.db
      .query(
        `SELECT track_id, title, artist, album, cover_url, duration_sec
         FROM resident_music_playlist_tracks WHERE track_id = ? LIMIT 1`,
      )
      .get(clean) as Record<string, unknown> | null;
    if (ptRow) {
      return {
        id: String(ptRow.track_id),
        source: inferTrackSource(String(ptRow.track_id)),
        title: String(ptRow.title),
        artist: String(ptRow.artist || "未知歌手"),
        ...(ptRow.album ? { album: String(ptRow.album) } : {}),
        ...(ptRow.cover_url ? { coverUrl: String(ptRow.cover_url) } : {}),
        ...(typeof ptRow.duration_sec === "number" ? { durationSec: ptRow.duration_sec } : {}),
      };
    }

    const histRow = this.db
      .query(
        `SELECT track_id, title, artist, cover_url, duration_sec
         FROM resident_music_history WHERE track_id = ? ORDER BY listened_at DESC LIMIT 1`,
      )
      .get(clean) as Record<string, unknown> | null;
    if (histRow) {
      return {
        id: String(histRow.track_id),
        source: inferTrackSource(String(histRow.track_id)),
        title: String(histRow.title),
        artist: String(histRow.artist || "未知歌手"),
        ...(histRow.cover_url ? { coverUrl: String(histRow.cover_url) } : {}),
        ...(typeof histRow.duration_sec === "number" ? { durationSec: histRow.duration_sec } : {}),
      };
    }

    const handoverRow = this.db
      .query(
        `SELECT track_id, title, artist, album, cover_url, duration_sec
         FROM music_handovers WHERE track_id = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .get(clean) as Record<string, unknown> | null;
    if (handoverRow) {
      return {
        id: String(handoverRow.track_id),
        source: inferTrackSource(String(handoverRow.track_id)),
        title: String(handoverRow.title),
        artist: String(handoverRow.artist || "未知歌手"),
        ...(handoverRow.album ? { album: String(handoverRow.album) } : {}),
        ...(handoverRow.cover_url ? { coverUrl: String(handoverRow.cover_url) } : {}),
        ...(typeof handoverRow.duration_sec === "number" ? { durationSec: handoverRow.duration_sec } : {}),
      };
    }

    return null;
  }

  getStats(): {
    likesCount: number;
    playlistsCount: number;
    podcastsCount: number;
    historyCount: number;
  } {
    const playlistsRow = this.db
      .query("SELECT COUNT(*) AS cnt FROM resident_music_playlists")
      .get() as { cnt: number } | null;
    return {
      likesCount: this.countLikes(),
      playlistsCount: playlistsRow?.cnt ?? 0,
      podcastsCount: this.countPodcastSubs(),
      historyCount: this.countHistory(),
    };
  }

  // ==================== 行映射 ====================

  private mapLikeRow(row: Record<string, unknown>): ResidentMusicLikeItem {
    return {
      trackId: String(row.track_id),
      resourceType: normalizeResourceType(String(row.resource_type ?? "song"), String(row.track_id)),
      title: String(row.title),
      artist: String(row.artist ?? ""),
      album: String(row.album ?? ""),
      ...(row.cover_url ? { coverUrl: String(row.cover_url) } : {}),
      ...(typeof row.duration_sec === "number" ? { durationSec: row.duration_sec } : {}),
      ...(row.main_track_id ? { mainTrackId: String(row.main_track_id) } : {}),
      ...(row.note ? { note: String(row.note) } : {}),
      createdAt: Number(row.created_at ?? 0),
    };
  }

  private mapPlaylistRow(row: Record<string, unknown>): ResidentMusicPlaylistSummary {
    const explicitCover = row.cover_url ? String(row.cover_url) : "";
    const firstTrackCover = row.first_track_cover ? String(row.first_track_cover) : "";
    const coverUrl = explicitCover || firstTrackCover || undefined;
    return {
      id: String(row.id),
      name: String(row.name),
      description: String(row.description ?? ""),
      ...(coverUrl ? { coverUrl } : {}),
      trackCount: Number(row.track_count ?? 0),
      createdAt: Number(row.created_at ?? 0),
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  private mapPlaylistTrackRow(row: Record<string, unknown>): ResidentMusicPlaylistTrackItem {
    return {
      playlistId: String(row.playlist_id),
      trackId: String(row.track_id),
      resourceType: normalizeResourceType(String(row.resource_type ?? "song"), String(row.track_id)),
      title: String(row.title),
      artist: String(row.artist ?? ""),
      album: String(row.album ?? ""),
      ...(row.cover_url ? { coverUrl: String(row.cover_url) } : {}),
      ...(typeof row.duration_sec === "number" ? { durationSec: row.duration_sec } : {}),
      ...(row.main_track_id ? { mainTrackId: String(row.main_track_id) } : {}),
      ...(row.note ? { note: String(row.note) } : {}),
      position: Number(row.position ?? 0),
      addedAt: Number(row.added_at ?? 0),
    };
  }

  private mapPodcastSubRow(row: Record<string, unknown>): ResidentPodcastSubItem {
    return {
      radioId: String(row.radio_id),
      source: String(row.source ?? "netease_dj"),
      title: String(row.title),
      host: String(row.host ?? ""),
      description: String(row.description ?? ""),
      ...(row.cover_url ? { coverUrl: String(row.cover_url) } : {}),
      ...(row.note ? { note: String(row.note) } : {}),
      subscribedAt: Number(row.subscribed_at ?? 0),
    };
  }

  private mapHistoryRow(row: Record<string, unknown>): ResidentMusicHistoryItem {
    return {
      id: Number(row.id),
      trackId: String(row.track_id),
      resourceType: normalizeResourceType(String(row.resource_type ?? "song"), String(row.track_id)),
      title: String(row.title),
      artist: String(row.artist ?? ""),
      ...(row.cover_url ? { coverUrl: String(row.cover_url) } : {}),
      ...(typeof row.duration_sec === "number" ? { durationSec: row.duration_sec } : {}),
      listenedAt: Number(row.listened_at ?? 0),
      ...(row.note ? { note: String(row.note) } : {}),
    };
  }

  private mapPodcastProgressRow(row: Record<string, unknown>): MusicPodcastProgressItem {
    return {
      actor: row.actor === "resident" ? "resident" : "user",
      programId: String(row.program_id),
      radioId: String(row.radio_id ?? ""),
      positionSec: Number(row.position_sec ?? 0),
      durationSec: Number(row.duration_sec ?? 0),
      completed: Boolean(row.completed),
      ...(row.note ? { note: String(row.note) } : {}),
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  private mapHandoverRow(row: Record<string, unknown>): MusicHandoverItem {
    const rawStatus = String(row.status ?? "pending");
    const status: MusicHandoverStatus =
      rawStatus === "accepted" || rawStatus === "dismissed" ? rawStatus : "pending";
    return {
      id: String(row.id),
      trackId: String(row.track_id),
      resourceType: normalizeResourceType(String(row.resource_type ?? "song"), String(row.track_id)),
      title: String(row.title),
      artist: String(row.artist ?? ""),
      album: String(row.album ?? ""),
      ...(row.cover_url ? { coverUrl: String(row.cover_url) } : {}),
      ...(typeof row.duration_sec === "number" ? { durationSec: row.duration_sec } : {}),
      ...(row.main_track_id ? { mainTrackId: String(row.main_track_id) } : {}),
      note: String(row.note ?? ""),
      status,
      createdAt: Number(row.created_at ?? 0),
      expiresAt: Number(row.expires_at ?? 0),
      handledAt: typeof row.handled_at === "number" ? row.handled_at : null,
    };
  }
}
