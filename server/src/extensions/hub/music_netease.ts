import type { MediaStore } from "../../core/media.ts";
import { parseLrcLines } from "../music/lyrics.ts";
import type { MusicService } from "../music/service.ts";
import type { MusicTrack } from "../music/types.ts";
import {
  HubError,
  type HubMusicMeta,
  type HubMusicSearchCandidate,
  type HubMusicTrackEntry,
  type HubMusicType,
} from "./types.ts";

const ALLOWED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const MAX_COVER_BYTES = 5 * 1024 * 1024;
const COVER_FETCH_TIMEOUT_MS = 8000;

export function normalizeNeteaseId(raw: string): string {
  return raw
    .trim()
    .replace(/^netease:/i, "")
    .replace(/^(song|album|playlist)\//i, "")
    .trim();
}

export function buildNeteaseExternalRef(musicType: HubMusicType, neteaseId: string): string {
  const clean = normalizeNeteaseId(neteaseId);
  const seg = musicType === "track" ? "song" : musicType;
  return `netease:${seg}/${clean}`;
}

export function toHubMusicTrackEntry(
  track: MusicTrack,
  extra?: { addedBy?: "user" | "resident"; addedAt?: number },
): HubMusicTrackEntry {
  const neteaseId = normalizeNeteaseId(track.id);
  return {
    id: `netease:${neteaseId}`,
    neteaseId,
    title: track.title || `曲目 ${neteaseId}`,
    artist: track.artist || "未知歌手",
    ...(track.album ? { album: track.album } : {}),
    ...(typeof track.durationSec === "number" && track.durationSec > 0
      ? { durationSec: Math.round(track.durationSec) }
      : {}),
    ...(track.coverUrl ? { coverUrl: track.coverUrl } : {}),
    ...(extra?.addedBy ? { addedBy: extra.addedBy } : {}),
    ...(typeof extra?.addedAt === "number" ? { addedAt: extra.addedAt } : {}),
  };
}

/**
 * 下载网易云封面图并安全落盘到 media/（origin='hub_cover', pinned=true）。
 * 失败静默返回 null，绝不阻塞音乐建档。
 */
export async function downloadMusicCover(
  coverUrl: string | undefined,
  media: MediaStore,
  nowMs: number,
  opts?: { fetchImpl?: typeof fetch; signal?: AbortSignal },
): Promise<string | null> {
  if (!coverUrl || !/^https?:\/\//i.test(coverUrl.trim())) return null;
  const secureUrl = coverUrl.trim().replace(/^http:\/\//i, "https://");
  const fetchFn = opts?.fetchImpl ?? fetch;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("COVER_TIMEOUT")), COVER_FETCH_TIMEOUT_MS);
  const onParentAbort = () => ac.abort(opts?.signal?.reason);
  if (opts?.signal) {
    if (opts.signal.aborted) ac.abort(opts.signal.reason);
    else opts.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  try {
    const res = await fetchFn(secureUrl, { signal: ac.signal });
    if (!res.ok) return null;
    const rawMime = (res.headers.get("content-type") ?? "image/jpeg").split(";")[0]!.trim().toLowerCase();
    const mimeType = ALLOWED_IMAGE_MIMES.has(rawMime) ? rawMime : "image/jpeg";
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > MAX_COVER_BYTES) return null;
    const saved = await media.save({
      bytes: buf,
      mimeType,
      origin: "hub_cover",
      pinned: true,
      nowMs,
    });
    return saved.hash;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    opts?.signal?.removeEventListener("abort", onParentAbort);
  }
}

export async function searchNeteaseMusicCandidates(
  music: MusicService,
  query: string,
  musicType: HubMusicType,
  limit = 15,
): Promise<HubMusicSearchCandidate[]> {
  const q = query.trim();
  if (!q) return [];
  const cap = Math.max(1, Math.min(30, limit));

  if (musicType === "track") {
    const tracks = await music.netease.search(q, cap);
    return tracks.map((t) => ({
      musicType: "track",
      neteaseId: normalizeNeteaseId(t.id),
      title: t.title,
      artist: t.artist,
      ...(t.album ? { album: t.album } : {}),
      ...(t.durationSec ? { durationSec: t.durationSec } : {}),
      ...(t.coverUrl ? { coverUrl: t.coverUrl } : {}),
    }));
  }

  if (musicType === "album") {
    const albums = await music.netease.searchAlbums(q, cap);
    return albums.map((a) => ({
      musicType: "album",
      neteaseId: normalizeNeteaseId(a.id),
      title: a.title,
      artist: a.artist,
      ...(a.year ? { year: a.year } : {}),
      ...(a.trackCount > 0 ? { trackCount: a.trackCount } : {}),
      ...(a.coverUrl ? { coverUrl: a.coverUrl } : {}),
      ...(a.description ? { overview: a.description } : {}),
    }));
  }

  const playlists = await music.netease.searchPlaylists(q, cap);
  return playlists.map((pl) => ({
    musicType: "playlist",
    neteaseId: normalizeNeteaseId(pl.id),
    title: pl.title,
    artist: pl.creator,
    ...(pl.trackCount > 0 ? { trackCount: pl.trackCount } : {}),
    ...(pl.coverUrl ? { coverUrl: pl.coverUrl } : {}),
    ...(pl.description ? { overview: pl.description } : {}),
    ...(pl.tags.length > 0 ? { tags: pl.tags } : {}),
  }));
}

export interface NeteaseResolvedHubDetails {
  title: string;
  subtitle: string | null;
  creator: string | null;
  year: number | null;
  overview: string | null;
  tags: string[];
  coverUrl?: string;
  externalRef: string;
  meta: HubMusicMeta;
}

export async function fetchNeteaseHubDetails(
  music: MusicService,
  musicType: HubMusicType,
  neteaseId: string,
): Promise<NeteaseResolvedHubDetails | null> {
  const cleanId = normalizeNeteaseId(neteaseId);
  if (!cleanId || !/^\d+$/.test(cleanId)) {
    throw new HubError("INVALID_NETEASE_ID", "网易云 ID 须为纯数字", 400);
  }

  if (musicType === "track") {
    const song = await music.netease.getSongMetadata(cleanId);
    if (!song) return null;
    return {
      title: song.title,
      subtitle: song.album ? `收录于《${song.album}》` : null,
      creator: song.artist,
      year: song.year ?? null,
      overview: null,
      tags: ["单曲"],
      ...(song.coverUrl ? { coverUrl: song.coverUrl } : {}),
      externalRef: buildNeteaseExternalRef("track", cleanId),
      meta: {
        musicType: "track",
        source: "netease",
        neteaseId: cleanId,
        ...(song.album ? { albumName: song.album } : {}),
        ...(song.albumId ? { albumId: song.albumId } : {}),
        ...(song.durationSec ? { durationSec: song.durationSec } : {}),
      },
    };
  }

  if (musicType === "album") {
    const album = await music.netease.getAlbumDetail(cleanId);
    if (!album) return null;
    const tracks = album.tracks.map((t) => toHubMusicTrackEntry(t));
    return {
      title: album.title,
      subtitle: album.subType || null,
      creator: album.artist,
      year: album.year ?? null,
      overview: album.description ? album.description.slice(0, 1500) : null,
      tags: ["专辑"],
      ...(album.coverUrl ? { coverUrl: album.coverUrl } : {}),
      externalRef: buildNeteaseExternalRef("album", cleanId),
      meta: {
        musicType: "album",
        source: "netease",
        neteaseId: cleanId,
        trackCount: album.trackCount || tracks.length,
        tracks,
      },
    };
  }

  const pl = await music.netease.getPlaylistDetail(cleanId, 100);
  if (!pl) return null;
  const tracks = pl.tracks.map((t) => toHubMusicTrackEntry(t));
  return {
    title: pl.title,
    subtitle: null,
    creator: pl.creator,
    year: null,
    overview: pl.description ? pl.description.slice(0, 1500) : null,
    tags: pl.tags.length > 0 ? pl.tags.slice(0, 6) : ["歌单"],
    ...(pl.coverUrl ? { coverUrl: pl.coverUrl } : {}),
    externalRef: buildNeteaseExternalRef("playlist", cleanId),
    meta: {
      musicType: "playlist",
      source: "netease",
      neteaseId: cleanId,
      isCustomPlaylist: false,
      trackCount: pl.trackCount || tracks.length,
      tracks,
    },
  };
}

export async function fetchNeteaseTrackLyrics(
  music: MusicService,
  neteaseId: string,
): Promise<{ rawLrc: string | null; lines: Array<{ timeSec: number; text: string }> }> {
  const cleanId = normalizeNeteaseId(neteaseId);
  if (!cleanId) return { rawLrc: null, lines: [] };
  const rawLrc = await music.netease.getLyrics(cleanId);
  if (!rawLrc) return { rawLrc: null, lines: [] };
  const parsed = parseLrcLines(rawLrc);
  if (parsed.length > 0) {
    return { rawLrc, lines: parsed };
  }
  // 无时间戳的纯文本歌词按行拆开，依然方便用户点击摘录
  const plainLines = rawLrc
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((text) => ({ timeSec: 0, text }));
  return { rawLrc, lines: plainLines };
}
