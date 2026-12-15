import { createRequire } from "node:module";
import { loadCredentials, saveCredentials } from "../../core/credentials.ts";
import type { MusicConfig } from "../../core/config.ts";
import {
  MusicError,
  type MusicCommentItem,
  type MusicPlaylistSummary,
  type MusicSourceProvider,
  type MusicTrack,
  type NeteaseAuthStatus,
} from "./types.ts";

const require = createRequire(import.meta.url);

export interface NcmSongArtist {
  id?: number;
  name: string;
}

export interface NcmSongAlbum {
  id?: number;
  name?: string;
  picUrl?: string;
  publishTime?: number;
}

export interface NcmSongItem {
  id: number | string;
  name: string;
  ar?: NcmSongArtist[];
  artists?: NcmSongArtist[];
  al?: NcmSongAlbum;
  album?: NcmSongAlbum;
  dt?: number;
  duration?: number;
  publishTime?: number;
}

export interface NcmAlbumItem {
  id: number | string;
  name: string;
  artist?: NcmSongArtist;
  artists?: NcmSongArtist[];
  picUrl?: string;
  blurPicUrl?: string;
  publishTime?: number;
  size?: number;
  description?: string;
  subType?: string;
  company?: string;
}

export interface NcmPlaylistItem {
  id: number | string;
  name: string;
  trackCount?: number;
  coverImgUrl?: string;
  picUrl?: string;
  playCount?: number;
  copywriter?: string;
  description?: string;
  tags?: string[];
  tracks?: NcmSongItem[];
  creator?: { userId?: number; nickname?: string };
}

export interface NcmCommentRaw {
  user?: { nickname?: string };
  content?: string;
  time?: number;
  likedCount?: number;
}

export interface NcmApiClient {
  login_qr_key: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; message?: string; msg?: string; data?: { unikey?: string } } }>;
  login_qr_create: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; message?: string; msg?: string; data?: { qrurl?: string; qrimg?: string } } }>;
  login_qr_check: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; message?: string; cookie?: string } }>;
  user_account: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; profile?: { userId: number; nickname?: string; avatarUrl?: string } | null } }>;
  cloudsearch: (q: Record<string, unknown>) => Promise<{
    body?: {
      code?: number;
      result?: {
        songs?: NcmSongItem[];
        albums?: NcmAlbumItem[];
        playlists?: NcmPlaylistItem[];
      };
    };
  }>;
  song_detail?: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; songs?: NcmSongItem[] } }>;
  album?: (q: Record<string, unknown>) => Promise<{
    body?: { code?: number; album?: NcmAlbumItem; songs?: NcmSongItem[] };
  }>;
  playlist_track_all?: (q: Record<string, unknown>) => Promise<{
    body?: { code?: number; songs?: NcmSongItem[] };
  }>;
  song_url_v1: (q: Record<string, unknown>) => Promise<{
    body?: {
      code?: number;
      data?: Array<{
        id?: number;
        url?: string;
        level?: string;
        br?: number;
        size?: number;
        time?: number;
        type?: string;
        freeTrialInfo?: { start?: number; end?: number } | null;
      }>;
    };
  }>;
  song_url: (q: Record<string, unknown>) => Promise<{
    body?: {
      code?: number;
      data?: Array<{
        id?: number;
        url?: string;
        level?: string;
        br?: number;
        size?: number;
        time?: number;
        type?: string;
        freeTrialInfo?: { start?: number; end?: number } | null;
      }>;
    };
  }>;
  lyric_new: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; lrc?: { lyric?: string } } }>;
  top_song: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; data?: NcmSongItem[] } }>;
  recommend_songs: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; data?: { dailySongs?: NcmSongItem[] } } }>;
  recommend_resource: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; recommend?: NcmPlaylistItem[] } }>;
  personalized: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; result?: NcmPlaylistItem[] } }>;
  personal_fm: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; data?: NcmSongItem[] } }>;
  fm_trash: (q: Record<string, unknown>) => Promise<{ body?: { code?: number } }>;
  playmode_intelligence_list: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; data?: Array<{ id?: number; songInfo?: NcmSongItem }> } }>;
  user_playlist: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; playlist?: NcmPlaylistItem[] } }>;
  playlist_detail: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; playlist?: NcmPlaylistItem } }>;
  playlist_tracks: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; message?: string } }>;
  like: (q: Record<string, unknown>) => Promise<{ body?: { code?: number } }>;
  likelist: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; ids?: number[] } }>;
  comment_music: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; hotComments?: NcmCommentRaw[]; comments?: NcmCommentRaw[] } }>;
}

function forceHttps(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/^http:\/\//i, "https://");
}

export function normalizeNeteaseSongId(trackId: string): string {
  const trimmed = trackId.trim();
  return trimmed.startsWith("netease:") ? trimmed.slice("netease:".length) : trimmed;
}

export function normalizeNeteasePlaylistId(playlistId: string): string {
  const trimmed = playlistId.trim();
  return trimmed.startsWith("netease:") ? trimmed.slice("netease:".length) : trimmed;
}

function normalizeTrack(song: NcmSongItem): MusicTrack {
  const artists = song.ar || song.artists || [];
  const artistName = artists.map((a) => a.name).filter(Boolean).join("/") || "未知歌手";
  const albumName = song.al?.name || song.album?.name || undefined;
  const cover = forceHttps(song.al?.picUrl || song.album?.picUrl);
  const durationMs = song.dt || song.duration || 0;
  return {
    id: `netease:${String(song.id)}`,
    source: "netease",
    title: song.name || "未命名曲目",
    artist: artistName,
    ...(albumName ? { album: albumName } : {}),
    ...(cover ? { coverUrl: cover } : {}),
    ...(durationMs > 0 ? { durationSec: Math.round(durationMs / 1000) } : {}),
  };
}

/**
 * 可选网易云音乐数据源（吸收自 AiraMusic / Roxy）：
 * - 凭证强制落盘于 0600 credentials.json（neteaseCookie），绝不写入 config.json；
 * - 全部外部调用懒加载 @neteasecloudmusicapienhanced/api，支持离线单测注入 mock client；
 * - 未开启 music.neteaseEnabled 时安全静默不可用，不影响本地曲库与白噪音。
 */
export class NeteaseMusicProvider implements MusicSourceProvider {
  readonly slug = "netease";
  readonly label = "网易云音乐";

  private lazyClient: NcmApiClient | null = null;
  private cachedUid: { cookie: string; uid: number } | null = null;

  constructor(
    private readonly deps: {
      dataDir: string;
      getMusicConfig: () => MusicConfig;
      ncmClient?: NcmApiClient;
    },
  ) {}

  private getClient(): NcmApiClient {
    if (this.deps.ncmClient) return this.deps.ncmClient;
    if (!this.lazyClient) {
      this.lazyClient = require("@neteasecloudmusicapienhanced/api") as NcmApiClient;
    }
    return this.lazyClient;
  }

  private assertEnabled(): void {
    const cfg = this.deps.getMusicConfig();
    if (!cfg.enabled || !cfg.neteaseEnabled) {
      throw new MusicError("NETEASE_DISABLED", "当前未启用网易云音乐音源", 403);
    }
  }

  async isAvailable(): Promise<boolean> {
    const cfg = this.deps.getMusicConfig();
    return cfg.enabled && cfg.neteaseEnabled;
  }

  async readCookie(): Promise<string> {
    const creds = await loadCredentials(this.deps.dataDir);
    return creds.neteaseCookie?.trim() ?? "";
  }

  async writeCookie(cookie: string): Promise<void> {
    const creds = await loadCredentials(this.deps.dataDir);
    const trimmed = cookie.trim();
    if (trimmed) {
      creds.neteaseCookie = trimmed;
    } else {
      delete creds.neteaseCookie;
    }
    this.cachedUid = null;
    await saveCredentials(this.deps.dataDir, creds);
  }

  private async resolveUserId(cookie: string): Promise<number | null> {
    if (!cookie) return null;
    if (this.cachedUid && this.cachedUid.cookie === cookie) {
      return this.cachedUid.uid;
    }
    const acc = await this.getClient().user_account({ cookie });
    const uid = acc.body?.profile?.userId;
    if (typeof uid === "number" && Number.isFinite(uid)) {
      this.cachedUid = { cookie, uid };
      return uid;
    }
    return null;
  }

  async clearCookie(): Promise<void> {
    await this.writeCookie("");
  }

  async getAuthStatus(): Promise<NeteaseAuthStatus> {
    const cfg = this.deps.getMusicConfig();
    if (!cfg.enabled || !cfg.neteaseEnabled) {
      return { enabled: false, isLoggedIn: false };
    }
    const cookie = await this.readCookie();
    if (!cookie) {
      return { enabled: true, isLoggedIn: false };
    }
    try {
      const res = await this.getClient().user_account({ cookie });
      const profile = res.body?.profile;
      if (res.body?.code === 200 && profile?.userId) {
        return {
          enabled: true,
          isLoggedIn: true,
          userId: profile.userId,
          nickname: profile.nickname,
          avatarUrl: forceHttps(profile.avatarUrl),
        };
      }
      return { enabled: true, isLoggedIn: false };
    } catch {
      return { enabled: true, isLoggedIn: false };
    }
  }

  async createQrKey(): Promise<{ unikey: string; qrUrl: string; qrImg: string }> {
    this.assertEnabled();
    const ncm = this.getClient();
    const keyRes = await ncm.login_qr_key({});
    if (keyRes.body?.code && keyRes.body.code !== 200) {
      throw new MusicError(
        "NETEASE_QR_ERROR",
        keyRes.body.message || keyRes.body.msg || `网易云接口错误 (${keyRes.body.code})`,
        502,
      );
    }
    const unikey = keyRes.body?.data?.unikey;
    if (!unikey) {
      throw new MusicError("NETEASE_QR_ERROR", "未能获取网易云二维码密钥", 502);
    }
    const createRes = await ncm.login_qr_create({ key: unikey, qrimg: true });
    return {
      unikey,
      qrUrl: createRes.body?.data?.qrurl || "",
      qrImg: createRes.body?.data?.qrimg || "",
    };
  }

  async checkQrStatus(unikey: string): Promise<{
    code: number;
    message: string;
    auth?: NeteaseAuthStatus;
  }> {
    this.assertEnabled();
    const cleanKey = unikey.trim();
    if (!cleanKey) {
      throw new MusicError("INVALID_QR_KEY", "缺少二维码 unikey", 400);
    }
    const res = await this.getClient().login_qr_check({ key: cleanKey });
    const code = res.body?.code ?? 500;
    const message = res.body?.message ?? "";
    const cookie = res.body?.cookie;
    if (code === 803 && cookie) {
      await this.writeCookie(cookie);
      const auth = await this.getAuthStatus();
      return { code, message: message || "授权登录成功", auth };
    }
    return { code, message };
  }

  async search(query: string, limit = 15): Promise<MusicTrack[]> {
    this.assertEnabled();
    const clean = query.trim();
    if (!clean) return [];
    const cookie = await this.readCookie();
    const res = await this.getClient().cloudsearch({
      keywords: clean,
      type: 1,
      limit: Math.max(1, Math.min(30, limit)),
      cookie,
    });
    const songs = res.body?.result?.songs;
    if (!Array.isArray(songs)) return [];
    return songs.map(normalizeTrack);
  }

  async resolveTrack(trackId: string, metaHint?: MusicTrack | null): Promise<MusicTrack | null> {
    this.assertEnabled();
    const rawId = normalizeNeteaseSongId(trackId);
    if (!rawId || !/^\d+$/.test(rawId)) return null;
    const cookie = await this.readCookie();
    const ncm = this.getClient();
    const preferredQuality = this.deps.getMusicConfig().neteaseQuality || "exhigh";

    const fetchStreamUrl = async (): Promise<string | undefined> => {
      let rawUrl = "";
      try {
        const urlRes = await ncm.song_url_v1({ id: rawId, level: preferredQuality, cookie });
        rawUrl = urlRes.body?.data?.[0]?.url || "";
      } catch {
        // 请求失败时尝试下方回落
      }
      if (!rawUrl && preferredQuality !== "exhigh") {
        try {
          const exhighRes = await ncm.song_url_v1({ id: rawId, level: "exhigh", cookie });
          rawUrl = exhighRes.body?.data?.[0]?.url || "";
        } catch {
          // 继续回落旧版 song_url
        }
      }
      if (!rawUrl) {
        try {
          const fb = await ncm.song_url({ id: rawId, br: 320000, cookie });
          rawUrl = fb.body?.data?.[0]?.url || "";
        } catch {
          // 下方统一抛错
        }
      }
      return forceHttps(rawUrl);
    };

    const fetchLyrics = async (): Promise<string | undefined> => {
      try {
        const lyricRes = await ncm.lyric_new({ id: rawId, cookie });
        return lyricRes.body?.lrc?.lyric || undefined;
      } catch {
        // 歌词失败不阻塞播放
        return undefined;
      }
    };

    const fetchMeta = async (): Promise<MusicTrack | null | undefined> => {
      if (metaHint) return metaHint;
      if (!ncm.song_detail) return null;
      try {
        const detail = await ncm.song_detail({ ids: rawId, cookie });
        const first = detail.body?.songs?.[0];
        return first ? normalizeTrack(first) : null;
      } catch {
        return null;
      }
    };

    // 音频直链、歌词与曲目详情并发拉取，显著缩短切歌/起播等待耗时
    const [streamUrl, lrcText, resolvedMeta] = await Promise.all([
      fetchStreamUrl(),
      fetchLyrics(),
      fetchMeta(),
    ]);

    if (!streamUrl) {
      throw new MusicError(
        "TRACK_UNAVAILABLE",
        "未获取到有效音频播放地址（可能为 VIP 曲目，请在唱片抽屉扫码登录网易云账号）",
        404,
      );
    }

    return {
      id: `netease:${rawId}`,
      source: "netease",
      title: resolvedMeta?.title || `曲目 ${rawId}`,
      artist: resolvedMeta?.artist || "网易云音乐",
      ...(resolvedMeta?.album ? { album: resolvedMeta.album } : {}),
      ...(resolvedMeta?.coverUrl ? { coverUrl: resolvedMeta.coverUrl } : {}),
      ...(resolvedMeta?.durationSec ? { durationSec: resolvedMeta.durationSec } : {}),
      streamUrl,
      ...(lrcText ? { lrcText } : {}),
    };
  }

  /**
   * 面向 AI 聆听整首歌的轻量音频解析：
   * - 优先请求 standard（128kbps MP3），避免用户播放器配置了 lossless/hires 时把几十 MB FLAC 喂给模型；
   * - 同时识别网易云 freeTrialInfo（VIP 试听片段），如实告知模型避免误以为听完了全曲。
   */
  async resolveTrackForListen(
    trackId: string,
    metaHint?: MusicTrack | null,
  ): Promise<{
    track: MusicTrack;
    isTrial: boolean;
    trialDurationSec?: number;
    audioType?: string;
  } | null> {
    this.assertEnabled();
    const rawId = normalizeNeteaseSongId(trackId);
    if (!rawId || !/^\d+$/.test(rawId)) return null;
    const cookie = await this.readCookie();
    const ncm = this.getClient();

    interface UrlEntry {
      url?: string;
      time?: number;
      type?: string;
      freeTrialInfo?: { start?: number; end?: number } | null;
    }

    const fetchLightStream = async (): Promise<UrlEntry | null> => {
      const levels = ["standard", "higher", "exhigh"];
      for (const level of levels) {
        try {
          const res = await ncm.song_url_v1({ id: rawId, level, cookie });
          const item = res.body?.data?.[0];
          if (item?.url) return item;
        } catch {
          // 继续回落下一档位
        }
      }
      try {
        const fb = await ncm.song_url({ id: rawId, br: 128000, cookie });
        const item = fb.body?.data?.[0];
        if (item?.url) return item;
      } catch {
        // 兜底失败
      }
      return null;
    };

    const fetchLyrics = async (): Promise<string | undefined> => {
      try {
        const lyricRes = await ncm.lyric_new({ id: rawId, cookie });
        return lyricRes.body?.lrc?.lyric || undefined;
      } catch {
        return undefined;
      }
    };

    const fetchMeta = async (): Promise<MusicTrack | null | undefined> => {
      if (metaHint && metaHint.title && metaHint.artist && metaHint.durationSec) return metaHint;
      if (!ncm.song_detail) return metaHint ?? null;
      try {
        const detail = await ncm.song_detail({ ids: rawId, cookie });
        const first = detail.body?.songs?.[0];
        if (!first) return metaHint ?? null;
        const normalized = normalizeTrack(first);
        return metaHint ? { ...metaHint, ...normalized } : normalized;
      } catch {
        return metaHint ?? null;
      }
    };

    const [entry, lrcText, resolvedMeta] = await Promise.all([
      fetchLightStream(),
      fetchLyrics(),
      fetchMeta(),
    ]);

    const streamUrl = forceHttps(entry?.url || "");
    if (!streamUrl) {
      throw new MusicError(
        "TRACK_UNAVAILABLE",
        "未获取到有效音频播放地址（可能为 VIP 曲目，请在唱片抽屉扫码登录网易云账号）",
        404,
      );
    }

    const trial = entry?.freeTrialInfo;
    const isTrial = Boolean(
      trial &&
        typeof trial.end === "number" &&
        Number.isFinite(trial.end) &&
        trial.end > (typeof trial.start === "number" && Number.isFinite(trial.start) ? trial.start : 0),
    );
    const trialDurationSec = isTrial
      ? Math.max(
          1,
          Math.round(
            (trial!.end ?? 30) -
              (typeof trial!.start === "number" && Number.isFinite(trial!.start) ? trial!.start : 0),
          ),
        )
      : undefined;
    const entryDurationSec =
      typeof entry?.time === "number" && Number.isFinite(entry.time) && entry.time > 0
        ? Math.round(entry.time / 1000)
        : undefined;

    return {
      track: {
        id: `netease:${rawId}`,
        source: "netease",
        title: resolvedMeta?.title || `曲目 ${rawId}`,
        artist: resolvedMeta?.artist || "网易云音乐",
        ...(resolvedMeta?.album ? { album: resolvedMeta.album } : {}),
        ...(resolvedMeta?.coverUrl ? { coverUrl: resolvedMeta.coverUrl } : {}),
        ...(resolvedMeta?.durationSec ?? entryDurationSec
          ? { durationSec: resolvedMeta?.durationSec ?? entryDurationSec }
          : {}),
        streamUrl,
        ...(lrcText ? { lrcText } : {}),
      },
      isTrial,
      ...(trialDurationSec !== undefined ? { trialDurationSec } : {}),
      ...(entry?.type ? { audioType: entry.type } : {}),
    };
  }

  async listPlaylists(): Promise<MusicPlaylistSummary[]> {
    if (!(await this.isAvailable())) return [];
    const cookie = await this.readCookie();
    const ncm = this.getClient();
    const out: MusicPlaylistSummary[] = [];

    if (cookie) {
      try {
        const uid = await this.resolveUserId(cookie);
        if (uid) {
          const plRes = await ncm.user_playlist({ uid, limit: 30, cookie });
          const pls = plRes.body?.playlist ?? [];
          pls.forEach((pl, idx) => {
            out.push({
              id: `netease:${String(pl.id)}`,
              name: pl.name,
              source: "netease",
              trackCount: Number(pl.trackCount || 0),
              coverUrl: forceHttps(pl.coverImgUrl || pl.picUrl),
              isFavorite: idx === 0,
              isMine: pl.creator?.userId === uid,
            });
          });
        }
      } catch {
        // 个人歌单拉取失败不影响下面推荐歌单
      }
    }

    if (out.length === 0) {
      try {
        const recs = await this.getRecommendedPlaylists();
        out.push(...recs);
      } catch {
        // ignore
      }
    }
    return out;
  }

  async getRecommendedPlaylists(): Promise<MusicPlaylistSummary[]> {
    this.assertEnabled();
    const cookie = await this.readCookie();
    const ncm = this.getClient();
    if (cookie) {
      try {
        const res = await ncm.recommend_resource({ cookie });
        const recs = res.body?.recommend;
        if (Array.isArray(recs) && recs.length > 0) {
          return recs.slice(0, 20).map((r) => ({
            id: `netease:${String(r.id)}`,
            name: r.name,
            source: "netease",
            trackCount: Number(r.trackCount || 0),
            coverUrl: forceHttps(r.picUrl || r.coverImgUrl),
            copywriter: r.copywriter,
          }));
        }
      } catch {
        // fallback personalized
      }
    }
    const res = await ncm.personalized({ limit: 20, cookie });
    const list = res.body?.result ?? [];
    return list.map((r) => ({
      id: `netease:${String(r.id)}`,
      name: r.name,
      source: "netease",
      trackCount: Number(r.trackCount || 0),
      coverUrl: forceHttps(r.picUrl || r.coverImgUrl),
      copywriter: r.copywriter,
    }));
  }

  async getPlaylistTracks(playlistId: string, limit = 50): Promise<MusicTrack[]> {
    this.assertEnabled();
    const rawPid = normalizeNeteasePlaylistId(playlistId);
    if (!rawPid) return [];
    const cookie = await this.readCookie();
    const res = await this.getClient().playlist_detail({ id: rawPid, cookie });
    const tracks = res.body?.playlist?.tracks;
    if (!Array.isArray(tracks)) return [];
    return tracks.slice(0, limit).map(normalizeTrack);
  }

  async modifyPlaylistTrack(
    playlistId: string,
    trackId: string,
    op: "add" | "del",
  ): Promise<boolean> {
    this.assertEnabled();
    const cookie = await this.readCookie();
    if (!cookie) {
      throw new MusicError("NETEASE_LOGIN_REQUIRED", "请先扫码登录网易云账号以编辑歌单", 401);
    }
    const rawPid = normalizeNeteasePlaylistId(playlistId);
    const rawTid = normalizeNeteaseSongId(trackId);
    const res = await this.getClient().playlist_tracks({
      op,
      pid: rawPid,
      tracks: rawTid,
      cookie,
    });
    return res.body?.code === 200;
  }

  async getRecommendations(limit = 20): Promise<MusicTrack[]> {
    this.assertEnabled();
    const cookie = await this.readCookie();
    const ncm = this.getClient();
    if (cookie) {
      try {
        const res = await ncm.recommend_songs({ cookie });
        const daily = res.body?.data?.dailySongs;
        if (Array.isArray(daily) && daily.length > 0) {
          return daily.slice(0, limit).map(normalizeTrack);
        }
      } catch {
        // fallback top songs
      }
    }
    const res = await ncm.top_song({ type: 0, cookie });
    const songs = res.body?.data;
    if (!Array.isArray(songs)) return [];
    return songs.slice(0, limit).map(normalizeTrack);
  }

  async getPersonalFM(): Promise<MusicTrack[]> {
    this.assertEnabled();
    const cookie = await this.readCookie();
    const res = await this.getClient().personal_fm({ cookie });
    const list = res.body?.data;
    return Array.isArray(list) ? list.map(normalizeTrack) : [];
  }

  async trashPersonalFM(trackId: string): Promise<boolean> {
    this.assertEnabled();
    const rawId = normalizeNeteaseSongId(trackId);
    if (!rawId) return false;
    const cookie = await this.readCookie();
    const res = await this.getClient().fm_trash({ id: rawId, cookie });
    return res.body?.code === 200;
  }

  async getIntelligenceTracks(trackId: string, playlistId?: string): Promise<MusicTrack[]> {
    this.assertEnabled();
    const rawId = normalizeNeteaseSongId(trackId);
    const rawPid = playlistId ? normalizeNeteasePlaylistId(playlistId) : rawId;
    if (!rawId) return [];
    const cookie = await this.readCookie();
    const res = await this.getClient().playmode_intelligence_list({
      id: rawId,
      pid: rawPid || rawId,
      cookie,
    });
    const items = res.body?.data ?? [];
    const out: MusicTrack[] = [];
    for (const item of items) {
      if (item.songInfo) {
        out.push(normalizeTrack(item.songInfo));
      } else if (item.id) {
        out.push({
          id: `netease:${String(item.id)}`,
          source: "netease",
          title: "心动推荐",
          artist: "网易云音乐",
        });
      }
    }
    return out;
  }

  async getLikedTrackIds(): Promise<string[]> {
    if (!(await this.isAvailable())) return [];
    const cookie = await this.readCookie();
    if (!cookie) return [];
    const ncm = this.getClient();
    const uid = await this.resolveUserId(cookie);
    if (!uid) return [];
    const res = await ncm.likelist({ uid, cookie, timestamp: Date.now() });
    return (res.body?.ids ?? []).map((id) => `netease:${String(id)}`);
  }

  async setTrackLiked(trackId: string, like: boolean): Promise<boolean> {
    this.assertEnabled();
    const cookie = await this.readCookie();
    if (!cookie) {
      throw new MusicError("NETEASE_LOGIN_REQUIRED", "请先扫码登录网易云账号再加红心", 401);
    }
    const rawId = normalizeNeteaseSongId(trackId);
    const res = await this.getClient().like({
      id: rawId,
      like: String(like),
      cookie,
      timestamp: Date.now(),
    });
    return res.body?.code === 200;
  }

  async getComments(trackId: string, limit = 5): Promise<MusicCommentItem[]> {
    this.assertEnabled();
    const rawId = normalizeNeteaseSongId(trackId);
    if (!rawId) return [];
    const cookie = await this.readCookie();
    const res = await this.getClient().comment_music({
      id: rawId,
      limit: Math.max(1, Math.min(20, limit)),
      cookie,
    });
    const comments =
      (res.body?.hotComments?.length ? res.body.hotComments : res.body?.comments) ?? [];
    return comments.slice(0, limit).map((c) => ({
      user: c.user?.nickname || "听众",
      content: c.content || "",
      time: c.time || 0,
      likedCount: c.likedCount || 0,
    }));
  }

  /** 网易云搜专辑（cloudsearch type=10，供架子音乐建档使用） */
  async searchAlbums(query: string, limit = 12): Promise<NeteaseAlbumSummary[]> {
    this.assertEnabled();
    const clean = query.trim();
    if (!clean) return [];
    const cookie = await this.readCookie();
    const res = await this.getClient().cloudsearch({
      keywords: clean,
      type: 10,
      limit: Math.max(1, Math.min(30, limit)),
      cookie,
    });
    const albums = res.body?.result?.albums;
    if (!Array.isArray(albums)) return [];
    return albums.map(normalizeAlbumSummary);
  }

  /** 网易云搜歌单（cloudsearch type=1000，供架子音乐建档使用） */
  async searchPlaylists(query: string, limit = 12): Promise<NeteasePlaylistDetail[]> {
    this.assertEnabled();
    const clean = query.trim();
    if (!clean) return [];
    const cookie = await this.readCookie();
    const res = await this.getClient().cloudsearch({
      keywords: clean,
      type: 1000,
      limit: Math.max(1, Math.min(30, limit)),
      cookie,
    });
    const playlists = res.body?.result?.playlists;
    if (!Array.isArray(playlists)) return [];
    return playlists.map((pl) => ({
      id: String(pl.id),
      title: pl.name || "未命名歌单",
      creator: pl.creator?.nickname || "网易云用户",
      ...(pl.description?.trim() ? { description: pl.description.trim() } : {}),
      ...(forceHttps(pl.coverImgUrl || pl.picUrl)
        ? { coverUrl: forceHttps(pl.coverImgUrl || pl.picUrl) }
        : {}),
      trackCount: Number(pl.trackCount || 0),
      tags: Array.isArray(pl.tags) ? pl.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0) : [],
      tracks: [],
    }));
  }

  /** 拉取单曲客观元信息（含发行年份、所属专辑 ID 与封面，不解析音频流） */
  async getSongMetadata(songId: string): Promise<NeteaseSongDetail | null> {
    this.assertEnabled();
    const rawId = normalizeNeteaseSongId(songId);
    if (!rawId || !/^\d+$/.test(rawId)) return null;
    const ncm = this.getClient();
    if (!ncm.song_detail) return null;
    const cookie = await this.readCookie();
    const res = await ncm.song_detail({ ids: rawId, cookie });
    const song = res.body?.songs?.[0];
    if (!song) return null;
    const base = normalizeTrack(song);
    const publishMs =
      typeof song.publishTime === "number" && song.publishTime > 0
        ? song.publishTime
        : typeof song.al?.publishTime === "number" && song.al.publishTime > 0
          ? song.al.publishTime
          : typeof song.album?.publishTime === "number" && song.album.publishTime > 0
            ? song.album.publishTime
            : 0;
    const year = publishMs > 0 ? new Date(publishMs).getUTCFullYear() : undefined;
    const albumIdRaw = song.al?.id ?? song.album?.id;
    return {
      ...base,
      neteaseId: rawId,
      ...(albumIdRaw ? { albumId: String(albumIdRaw) } : {}),
      ...(year && year >= 1900 && year <= 2100 ? { year } : {}),
    };
  }

  /** 拉取专辑完整信息与曲目表 */
  async getAlbumDetail(albumId: string): Promise<NeteaseAlbumDetail | null> {
    this.assertEnabled();
    const rawId = normalizeNeteaseSongId(albumId).replace(/^album\//, "");
    if (!rawId || !/^\d+$/.test(rawId)) return null;
    const ncm = this.getClient();
    if (!ncm.album) return null;
    const cookie = await this.readCookie();
    const res = await ncm.album({ id: rawId, cookie });
    const album = res.body?.album;
    if (!album) return null;
    const summary = normalizeAlbumSummary(album);
    const rawSongs = Array.isArray(res.body?.songs) ? res.body!.songs! : [];
    const tracks = rawSongs.slice(0, 100).map((s) => {
      const normalized = normalizeTrack(s);
      return {
        ...normalized,
        ...(normalized.album ? {} : { album: summary.title }),
        ...(normalized.coverUrl ? {} : summary.coverUrl ? { coverUrl: summary.coverUrl } : {}),
      };
    });
    return {
      ...summary,
      trackCount: tracks.length || summary.trackCount,
      tracks,
    };
  }

  /** 拉取网易云歌单完整信息与曲目表（最多 100 首） */
  async getPlaylistDetail(playlistId: string, limit = 100): Promise<NeteasePlaylistDetail | null> {
    this.assertEnabled();
    const rawPid = normalizeNeteasePlaylistId(playlistId).replace(/^playlist\//, "");
    if (!rawPid || !/^\d+$/.test(rawPid)) return null;
    const ncm = this.getClient();
    const cookie = await this.readCookie();
    const res = await ncm.playlist_detail({ id: rawPid, cookie });
    const pl = res.body?.playlist;
    if (!pl) return null;
    const maxTracks = Math.max(1, Math.min(100, limit));
    let rawSongs = Array.isArray(pl.tracks) ? pl.tracks : [];
    // 网易云部分未登录场景 playlist_detail.tracks 只返回少量曲目，尝试 playlist_track_all 补齐
    if (
      ncm.playlist_track_all &&
      typeof pl.trackCount === "number" &&
      pl.trackCount > rawSongs.length &&
      rawSongs.length < maxTracks
    ) {
      try {
        const allRes = await ncm.playlist_track_all({
          id: rawPid,
          limit: maxTracks,
          offset: 0,
          cookie,
        });
        if (Array.isArray(allRes.body?.songs) && allRes.body!.songs!.length > rawSongs.length) {
          rawSongs = allRes.body!.songs!;
        }
      } catch {
        // 补齐失败时回退 playlist_detail 已有曲目
      }
    }
    const tracks = rawSongs.slice(0, maxTracks).map(normalizeTrack);
    return {
      id: rawPid,
      title: pl.name || "未命名歌单",
      creator: pl.creator?.nickname || "网易云用户",
      ...(pl.description?.trim() ? { description: pl.description.trim() } : {}),
      ...(forceHttps(pl.coverImgUrl || pl.picUrl)
        ? { coverUrl: forceHttps(pl.coverImgUrl || pl.picUrl) }
        : {}),
      trackCount: Number(pl.trackCount || tracks.length),
      tags: Array.isArray(pl.tags)
        ? pl.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        : [],
      tracks,
    };
  }

  /** 仅拉取单曲 LRC 歌词文本（供架子单曲详情页展阅与选句摘录，不请求音频直链） */
  async getLyrics(songId: string): Promise<string | null> {
    this.assertEnabled();
    const rawId = normalizeNeteaseSongId(songId);
    if (!rawId || !/^\d+$/.test(rawId)) return null;
    const cookie = await this.readCookie();
    try {
      const lyricRes = await this.getClient().lyric_new({ id: rawId, cookie });
      const text = lyricRes.body?.lrc?.lyric?.trim();
      return text || null;
    } catch {
      return null;
    }
  }
}

export interface NeteaseSongDetail extends MusicTrack {
  neteaseId: string;
  albumId?: string;
  year?: number;
}

export interface NeteaseAlbumSummary {
  id: string;
  title: string;
  artist: string;
  year?: number;
  coverUrl?: string;
  trackCount: number;
  description?: string;
  subType?: string;
}

export interface NeteaseAlbumDetail extends NeteaseAlbumSummary {
  tracks: MusicTrack[];
}

export interface NeteasePlaylistDetail {
  id: string;
  title: string;
  creator: string;
  description?: string;
  coverUrl?: string;
  trackCount: number;
  tags: string[];
  tracks: MusicTrack[];
}

function normalizeAlbumSummary(album: NcmAlbumItem): NeteaseAlbumSummary {
  const artistList =
    album.artists && album.artists.length > 0
      ? album.artists
      : album.artist
        ? [album.artist]
        : [];
  const artist = artistList.map((a) => a.name).filter(Boolean).join("/") || "未知歌手";
  const publishMs = typeof album.publishTime === "number" && album.publishTime > 0 ? album.publishTime : 0;
  const year = publishMs > 0 ? new Date(publishMs).getUTCFullYear() : undefined;
  const coverUrl = forceHttps(album.picUrl || album.blurPicUrl);
  return {
    id: String(album.id),
    title: album.name || "未命名专辑",
    artist,
    ...(year && year >= 1900 && year <= 2100 ? { year } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    trackCount: Number(album.size || 0),
    ...(album.description?.trim() ? { description: album.description.trim() } : {}),
    ...(album.subType?.trim() ? { subType: album.subType.trim() } : {}),
  };
}
