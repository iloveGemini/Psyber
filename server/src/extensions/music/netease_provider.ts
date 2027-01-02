import { createRequire } from "node:module";
import { loadCredentials, saveCredentials } from "../../core/credentials.ts";
import type { MusicConfig } from "../../core/config.ts";
import { noopLogger, type RuntimeLogger } from "../../core/logger.ts";
import type { TelemetryStore } from "../../core/telemetry.ts";
import {
  MusicError,
  type MusicCommentFloorPage,
  type MusicCommentItem,
  type MusicCommentResourceType,
  type MusicCommentSort,
  type MusicCommentsPage,
  type MusicCommentV2,
  type MusicPlaylistSummary,
  type MusicPlaylistTracksPage,
  type MusicPodcastTranscriptSegment,
  type MusicRecentSongItem,
  type MusicSourceProvider,
  type MusicTrack,
  type NeteaseAuthStatus,
  type PodcastProgramItem,
  type PodcastProgramsPage,
  type PodcastRadioSummary,
  type PodcastRecentItem,
  type PodcastSourceProvider,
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
  trackIds?: Array<{ id: number | string }>;
  creator?: { userId?: number; nickname?: string };
}

export interface NcmDjRadioItem {
  id: number | string;
  name?: string;
  desc?: string;
  rcmdText?: string;
  picUrl?: string;
  category?: string;
  programCount?: number;
  subCount?: number;
  subed?: boolean;
  lastProgramName?: string;
  lastProgramCreateTime?: number;
  dj?: { userId?: number; nickname?: string; avatarUrl?: string };
}

export interface NcmDjProgramItem {
  id: number | string;
  name?: string;
  description?: string;
  coverUrl?: string;
  blurCoverUrl?: string;
  duration?: number;
  mainTrackId?: number | string;
  mainSong?: { id?: number | string; duration?: number; name?: string };
  createTime?: number;
  listenerCount?: number;
  serialNum?: number;
  dj?: { userId?: number; nickname?: string };
  radio?: {
    id?: number | string;
    name?: string;
    picUrl?: string;
    dj?: { nickname?: string };
  };
}

export interface NcmCommentRaw {
  commentId?: number | string;
  user?: { nickname?: string; avatarUrl?: string };
  content?: string;
  time?: number;
  timeStr?: string;
  likedCount?: number;
  liked?: boolean;
  ipLocation?: { location?: string };
  showFloorComment?: { replyCount?: number };
  replyCount?: number;
  beReplied?: Array<{
    beRepliedCommentId?: number | string;
    commentId?: number | string;
    user?: { nickname?: string };
    content?: string;
  }>;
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
        djRadios?: NcmDjRadioItem[];
      };
      data?: {
        resources?: Array<{
          resourceId?: number | string;
          baseInfo?: NcmDjProgramItem;
        }>;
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
  lyric_new: (q: Record<string, unknown>) => Promise<{
    body?: { code?: number; lrc?: { lyric?: string }; tlyric?: { lyric?: string } };
  }>;
  top_song: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; data?: NcmSongItem[] } }>;
  recommend_songs: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; data?: { dailySongs?: NcmSongItem[] } } }>;
  recommend_resource: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; recommend?: NcmPlaylistItem[] } }>;
  personalized: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; result?: NcmPlaylistItem[] } }>;
  personal_fm: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; data?: NcmSongItem[] } }>;
  personal_fm_mode?: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; data?: NcmSongItem[] } }>;
  fm_trash: (q: Record<string, unknown>) => Promise<{ body?: { code?: number } }>;
  playmode_intelligence_list: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; data?: Array<{ id?: number; songInfo?: NcmSongItem }> } }>;
  user_playlist: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; playlist?: NcmPlaylistItem[] } }>;
  playlist_detail: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; playlist?: NcmPlaylistItem } }>;
  playlist_tracks: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; message?: string } }>;
  like: (q: Record<string, unknown>) => Promise<{ body?: { code?: number } }>;
  likelist: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; ids?: number[] } }>;
  comment_music: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; hotComments?: NcmCommentRaw[]; comments?: NcmCommentRaw[] } }>;
  comment_new?: (q: Record<string, unknown>) => Promise<{
    body?: {
      code?: number;
      data?: {
        totalCount?: number;
        hasMore?: boolean;
        cursor?: string | number;
        comments?: NcmCommentRaw[];
      };
    };
  }>;
  comment_floor?: (q: Record<string, unknown>) => Promise<{
    body?: {
      code?: number;
      data?: {
        totalCount?: number;
        hasMore?: boolean;
        time?: number;
        ownerComment?: NcmCommentRaw;
        comments?: NcmCommentRaw[];
      };
    };
  }>;
  comment_like?: (q: Record<string, unknown>) => Promise<{ body?: { code?: number } }>;
  record_recent_song?: (q: Record<string, unknown>) => Promise<{
    body?: {
      code?: number;
      data?: {
        total?: number;
        list?: Array<{ resourceId?: string; playTime?: number; data?: NcmSongItem }>;
      };
    };
  }>;
  // 播客 / 声音（Spec 13 Phase 3）
  dj_sublist?: (q: Record<string, unknown>) => Promise<{
    body?: { code?: number; count?: number; hasMore?: boolean; djRadios?: NcmDjRadioItem[] };
  }>;
  dj_sub?: (q: Record<string, unknown>) => Promise<{ body?: { code?: number; message?: string } }>;
  dj_recommend?: (q: Record<string, unknown>) => Promise<{
    body?: { code?: number; djRadios?: NcmDjRadioItem[] };
  }>;
  dj_personalize_recommend?: (q: Record<string, unknown>) => Promise<{
    body?: { code?: number; data?: NcmDjRadioItem[] };
  }>;
  dj_detail?: (q: Record<string, unknown>) => Promise<{
    body?: { code?: number; data?: NcmDjRadioItem; djRadio?: NcmDjRadioItem };
  }>;
  dj_program?: (q: Record<string, unknown>) => Promise<{
    body?: { code?: number; count?: number; more?: boolean; programs?: NcmDjProgramItem[] };
  }>;
  dj_program_detail?: (q: Record<string, unknown>) => Promise<{
    body?: { code?: number; program?: NcmDjProgramItem };
  }>;
  record_recent_dj?: (q: Record<string, unknown>) => Promise<{
    body?: {
      code?: number;
      data?: {
        list?: Array<{ resourceId?: string; playTime?: number; data?: NcmDjRadioItem }>;
      };
    };
  }>;
  record_recent_voice?: (q: Record<string, unknown>) => Promise<{
    body?: {
      code?: number;
      data?: {
        list?: Array<{
          resourceId?: string;
          playTime?: number;
          data?: { pubDJProgramData?: NcmDjProgramItem } & Partial<NcmDjProgramItem>;
        }>;
      };
    };
  }>;
  voicelist_search?: (q: Record<string, unknown>) => Promise<{
    body?: {
      code?: number;
      data?: {
        list?: Array<{
          voiceListId?: number | string;
          voiceListName?: string;
          description?: string;
          coverUrl?: string;
          creatorName?: string;
          voiceCount?: number;
          subCount?: number;
        }>;
      };
    };
  }>;
  voice_lyric?: (q: Record<string, unknown>) => Promise<{
    body?: { code?: number; data?: { lyric?: string }; lrc?: { lyric?: string } };
  }>;
  // 盲抽 / 相似发现（simi_song / simi_playlist / top_playlist）
  simi_song?: (q: Record<string, unknown>) => Promise<{
    body?: { code?: number; songs?: NcmSongItem[] };
  }>;
  simi_playlist?: (q: Record<string, unknown>) => Promise<{
    body?: { code?: number; playlists?: NcmPlaylistItem[] };
  }>;
  top_playlist?: (q: Record<string, unknown>) => Promise<{
    body?: { code?: number; playlists?: NcmPlaylistItem[]; total?: number; more?: boolean };
  }>;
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

export function normalizeNeteaseCommentTargetId(
  rawId: string,
  resourceType: MusicCommentResourceType,
): string | null {
  const trimmed = rawId.trim();
  if (!trimmed) return null;
  // 播客频道 ID 不能用于单曲或播客单集评论，显式拦截防止误查同号资源
  if (trimmed.startsWith("netease_dj_radio:")) return null;
  if (resourceType === "program") {
    if (trimmed.startsWith("netease:")) return null;
    const stripped = trimmed.startsWith("netease_dj:")
      ? trimmed.slice("netease_dj:".length)
      : trimmed;
    return /^\d+$/.test(stripped) ? stripped : null;
  }
  if (trimmed.startsWith("netease_dj:")) return null;
  const stripped = trimmed.startsWith("netease:")
    ? trimmed.slice("netease:".length)
    : trimmed;
  return /^\d+$/.test(stripped) ? stripped : null;
}

function assertNcmApiCode(
  code: number | undefined,
  errorCode: string,
  fallbackMessage: string,
  sink?: { logger?: RuntimeLogger; telemetry?: TelemetryStore },
): void {
  if (code === undefined || code === 200) return;
  if (code === 301) {
    sink?.logger?.warn("music", "upstream.error", "网易云上游鉴权失效（301 未登录）", {
      code: "NETEASE_LOGIN_REQUIRED",
      meta: { upstream: "netease", httpStatus: 401 },
    });
    sink?.telemetry?.recordRuntimeEvent({
      category: "upstream",
      name: "netease",
      status: "failed",
      code: "NETEASE_LOGIN_REQUIRED",
      metrics: { httpStatus: 401, retryCount: 0 },
    });
    throw new MusicError("NETEASE_LOGIN_REQUIRED", "请先扫码登录网易云账号", 401);
  }
  const isRateLimited = code === 405 || code === 429 || code === -462 || code === -447;
  (sink?.logger ?? noopLogger).warn(
    "music",
    isRateLimited ? "upstream.rate_limited" : "upstream.error",
    isRateLimited ? `网易云上游触发限流/风控（code ${code}）` : `网易云上游返回异常码（code ${code}）`,
    {
      code: errorCode,
      meta: { upstream: "netease", httpStatus: isRateLimited ? 429 : 502 },
    },
  );
  sink?.telemetry?.recordRuntimeEvent({
    category: "upstream",
    name: "netease",
    status: isRateLimited ? "rate_limited" : "failed",
    code: errorCode,
    metrics: { httpStatus: isRateLimited ? 429 : 502, retryCount: 0 },
  });
  throw new MusicError(errorCode, `${fallbackMessage}（网易云返回码 ${code}）`, 502);
}

function mapCommentResourceType(resourceType: MusicCommentResourceType): number {
  return resourceType === "program" ? 4 : 0;
}

function formatCommentTimeStr(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function normalizeCommentV2(raw: NcmCommentRaw): MusicCommentV2 {
  const time = typeof raw.time === "number" && Number.isFinite(raw.time) ? raw.time : 0;
  const timeStr =
    typeof raw.timeStr === "string" && raw.timeStr.trim()
      ? raw.timeStr.trim()
      : formatCommentTimeStr(time);
  const ipLocation =
    typeof raw.ipLocation?.location === "string" && raw.ipLocation.location.trim()
      ? raw.ipLocation.location.trim()
      : undefined;
  const replyCount = Math.max(
    0,
    Number(raw.showFloorComment?.replyCount ?? raw.replyCount ?? 0) || 0,
  );
  const beReplied = Array.isArray(raw.beReplied)
    ? raw.beReplied
        .filter((r) => typeof r?.content === "string" && r.content.trim().length > 0)
        .map((r) => ({
          commentId: String(r.beRepliedCommentId ?? r.commentId ?? ""),
          userName: r.user?.nickname?.trim() || "听众",
          content: r.content!.trim(),
        }))
    : undefined;
  const avatar = forceHttps(raw.user?.avatarUrl);
  return {
    commentId: String(raw.commentId ?? ""),
    userName: raw.user?.nickname?.trim() || "听众",
    ...(avatar ? { userAvatar: avatar } : {}),
    content: (raw.content ?? "").trim(),
    likedCount: Math.max(0, Number(raw.likedCount ?? 0) || 0),
    liked: Boolean(raw.liked),
    time,
    timeStr,
    ...(ipLocation ? { ipLocation } : {}),
    replyCount,
    ...(beReplied && beReplied.length > 0 ? { beReplied } : {}),
  };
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
export function normalizeNeteaseRadioId(radioId: string): string | null {
  const trimmed = radioId.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("netease:") || trimmed.startsWith("netease_dj:")) return null;
  const stripped = trimmed.startsWith("netease_dj_radio:")
    ? trimmed.slice("netease_dj_radio:".length)
    : trimmed;
  return /^\d+$/.test(stripped) ? stripped : null;
}

export function normalizeNeteaseProgramId(programId: string): string | null {
  const trimmed = programId.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("netease:") || trimmed.startsWith("netease_dj_radio:")) return null;
  const stripped = trimmed.startsWith("netease_dj:")
    ? trimmed.slice("netease_dj:".length)
    : trimmed;
  return /^\d+$/.test(stripped) ? stripped : null;
}

export function parseLrcToTranscriptSegments(rawLrc: string): MusicPodcastTranscriptSegment[] {
  const tagRegex = /\[(\d{1,3}):(\d{1,2})(?:\.(\d{1,3}))?\]/g;
  const rows: Array<{ startSec: number; text: string }> = [];
  for (const line of rawLrc.split(/\r?\n/)) {
    const matches = [...line.matchAll(tagRegex)];
    if (matches.length === 0) continue;
    const text = line.replace(tagRegex, "").trim();
    if (!text) continue;
    for (const m of matches) {
      const mins = Number.parseInt(m[1] ?? "0", 10) || 0;
      const secs = Number.parseInt(m[2] ?? "0", 10) || 0;
      const fracStr = m[3] ?? "";
      const denom =
        fracStr.length === 3 ? 1000 : fracStr.length === 2 ? 100 : fracStr.length === 1 ? 10 : 1;
      const frac = fracStr ? (Number.parseInt(fracStr, 10) || 0) / denom : 0;
      rows.push({ startSec: Math.round((mins * 60 + secs + frac) * 100) / 100, text });
    }
  }
  rows.sort((a, b) => a.startSec - b.startSec);
  return rows.map((row, idx) => {
    const nextStart = rows[idx + 1]?.startSec;
    const endSec =
      nextStart !== undefined && nextStart >= row.startSec ? nextStart : row.startSec + 4;
    return { startSec: row.startSec, endSec, text: row.text };
  });
}

export function podcastProgramToTrack(program: PodcastProgramItem): MusicTrack {
  return {
    id: program.id,
    source: program.source,
    title: program.title,
    artist: program.host || program.radioTitle || "播客",
    ...(program.radioTitle ? { album: program.radioTitle } : {}),
    ...(program.coverUrl ? { coverUrl: program.coverUrl } : {}),
    ...(program.durationSec > 0 ? { durationSec: program.durationSec } : {}),
    ...(program.streamUrl ? { streamUrl: program.streamUrl } : {}),
    resourceType: "program",
    radioId: program.radioId,
    ...(program.mainTrackId ? { mainTrackId: program.mainTrackId } : {}),
    ...(program.description ? { description: program.description } : {}),
    ...(program.isTrial !== undefined ? { isTrial: program.isTrial } : {}),
    ...(program.requiresVip !== undefined ? { requiresVip: program.requiresVip } : {}),
  };
}

function normalizeDjRadio(raw: NcmDjRadioItem): PodcastRadioSummary {
  const rid = String(raw.id);
  const cover = forceHttps(raw.picUrl);
  return {
    id: `netease_dj_radio:${rid}`,
    source: "netease_dj",
    title: raw.name?.trim() || `播客 ${rid}`,
    host: raw.dj?.nickname?.trim() || "主播",
    description: (raw.desc || raw.rcmdText || "").trim(),
    ...(cover ? { coverUrl: cover } : {}),
    ...(raw.category?.trim() ? { category: raw.category.trim() } : {}),
    programCount: Math.max(0, Number(raw.programCount ?? 0) || 0),
    subCount: Math.max(0, Number(raw.subCount ?? 0) || 0),
    ...(typeof raw.subed === "boolean" ? { subscribed: raw.subed } : {}),
    ...(raw.lastProgramName?.trim() ? { lastProgramName: raw.lastProgramName.trim() } : {}),
    ...(typeof raw.lastProgramCreateTime === "number" && raw.lastProgramCreateTime > 0
      ? { lastProgramCreateTime: raw.lastProgramCreateTime }
      : {}),
  };
}

function normalizeDjProgram(
  raw: NcmDjProgramItem,
  fallbackRadio?: { id?: string; title?: string; host?: string; coverUrl?: string },
): PodcastProgramItem {
  const pid = String(raw.id);
  const rawRid =
    raw.radio?.id !== undefined && raw.radio?.id !== null
      ? String(raw.radio.id)
      : fallbackRadio?.id?.replace(/^netease_dj_radio:/, "") ?? "";
  const radioId = rawRid ? `netease_dj_radio:${rawRid}` : fallbackRadio?.id ?? "";
  const radioTitle = raw.radio?.name?.trim() || fallbackRadio?.title || "";
  const host =
    raw.dj?.nickname?.trim() ||
    raw.radio?.dj?.nickname?.trim() ||
    fallbackRadio?.host ||
    radioTitle ||
    "主播";
  const cover = forceHttps(
    raw.coverUrl || raw.blurCoverUrl || raw.radio?.picUrl || fallbackRadio?.coverUrl,
  );
  const durationMs = Number(raw.duration ?? raw.mainSong?.duration ?? 0) || 0;
  const mainTrackRaw = raw.mainTrackId ?? raw.mainSong?.id;
  const mainTrackId =
    mainTrackRaw !== undefined && mainTrackRaw !== null && String(mainTrackRaw).trim()
      ? String(mainTrackRaw).trim()
      : undefined;
  return {
    id: `netease_dj:${pid}`,
    source: "netease_dj",
    radioId,
    radioTitle,
    title: raw.name?.trim() || raw.mainSong?.name?.trim() || `单集 ${pid}`,
    host,
    description: (raw.description ?? "").trim(),
    ...(cover ? { coverUrl: cover } : {}),
    durationSec: durationMs > 0 ? Math.round(durationMs / 1000) : 0,
    ...(mainTrackId ? { mainTrackId } : {}),
    ...(typeof raw.createTime === "number" && raw.createTime > 0
      ? { createTime: raw.createTime }
      : {}),
    ...(typeof raw.listenerCount === "number" && raw.listenerCount >= 0
      ? { listenerCount: raw.listenerCount }
      : {}),
    ...(typeof raw.serialNum === "number" && raw.serialNum > 0
      ? { serialNum: raw.serialNum }
      : {}),
  };
}

export class NeteaseMusicProvider implements MusicSourceProvider, PodcastSourceProvider {
  readonly slug = "netease";
  readonly label = "网易云音乐";

  private lazyClient: NcmApiClient | null = null;
  private cachedUid: { cookie: string; uid: number } | null = null;
  private readonly programCache = new Map<string, PodcastProgramItem>();

  constructor(
    private readonly deps: {
      dataDir: string;
      getMusicConfig: () => MusicConfig;
      ncmClient?: NcmApiClient;
      logger?: RuntimeLogger;
      telemetry?: TelemetryStore;
    },
  ) {}

  private assertCode(code: number | undefined, errorCode: string, fallbackMessage: string): void {
    assertNcmApiCode(code, errorCode, fallbackMessage, {
      logger: this.deps.logger,
      telemetry: this.deps.telemetry,
    });
  }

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

    const fetchLyrics = async (): Promise<{ lrcText?: string; tlyricText?: string }> => {
      try {
        const lyricRes = await ncm.lyric_new({ id: rawId, cookie });
        const lrcText = lyricRes.body?.lrc?.lyric?.trim() || undefined;
        const tlyricText = lyricRes.body?.tlyric?.lyric?.trim() || undefined;
        return { lrcText, tlyricText };
      } catch {
        // 歌词失败不阻塞播放
        return {};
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
    const [streamUrl, lyricData, resolvedMeta] = await Promise.all([
      fetchStreamUrl(),
      fetchLyrics(),
      fetchMeta(),
    ]);

    if (!streamUrl) {
      throw new MusicError(
        "TRACK_UNAVAILABLE",
        "未获取到有效音频播放地址（可能为 VIP 曲目，请在唱片机扫码登录网易云账号）",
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
      ...(lyricData.lrcText ? { lrcText: lyricData.lrcText } : {}),
      ...(lyricData.tlyricText ? { tlyricText: lyricData.tlyricText } : {}),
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
        "未获取到有效音频播放地址（可能为 VIP 曲目，请在唱片机扫码登录网易云账号）",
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

  /** 按单曲捞取网易云相似歌曲（simi_song，支持未登录场景） */
  async getSimilarSongs(trackId: string, limit = 10): Promise<MusicTrack[]> {
    this.assertEnabled();
    const rawId = normalizeNeteaseSongId(trackId);
    if (!rawId || !/^\d+$/.test(rawId)) return [];
    const ncm = this.getClient();
    if (!ncm.simi_song) return [];
    const cookie = await this.readCookie();
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const res = await ncm.simi_song({ id: rawId, limit: safeLimit, offset: 0, cookie });
    this.assertCode(res.body?.code, "SIMI_SONG_ERROR", "拉取相似歌曲失败");
    const songs = res.body?.songs;
    if (!Array.isArray(songs)) return [];
    return songs.slice(0, safeLimit).map(normalizeTrack);
  }

  /** 按单曲捞取包含该曲目的相似野生歌单（simi_playlist） */
  async getSimilarPlaylists(
    trackId: string,
    limit = 10,
  ): Promise<Array<MusicPlaylistSummary & { creator?: string; playCount?: number; description?: string; tags?: string[] }>> {
    this.assertEnabled();
    const rawId = normalizeNeteaseSongId(trackId);
    if (!rawId || !/^\d+$/.test(rawId)) return [];
    const ncm = this.getClient();
    if (!ncm.simi_playlist) return [];
    const cookie = await this.readCookie();
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const res = await ncm.simi_playlist({ id: rawId, limit: safeLimit, offset: 0, cookie });
    this.assertCode(res.body?.code, "SIMI_PLAYLIST_ERROR", "拉取相似歌单失败");
    const playlists = res.body?.playlists;
    if (!Array.isArray(playlists)) return [];
    return playlists.slice(0, safeLimit).map((r) => ({
      id: `netease:${String(r.id)}`,
      name: r.name || "未命名歌单",
      source: "netease",
      trackCount: Number(r.trackCount || 0),
      ...(forceHttps(r.coverImgUrl || r.picUrl) ? { coverUrl: forceHttps(r.coverImgUrl || r.picUrl) } : {}),
      ...(r.creator?.nickname?.trim() ? { creator: r.creator.nickname.trim() } : {}),
      ...(typeof r.playCount === "number" && Number.isFinite(r.playCount) ? { playCount: r.playCount } : {}),
      ...(r.copywriter?.trim() ? { copywriter: r.copywriter.trim() } : {}),
      ...(r.description?.trim() ? { description: r.description.trim() } : {}),
      ...(Array.isArray(r.tags) && r.tags.length > 0 ? { tags: r.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0) } : {}),
    }));
  }

  /** 按风格标签随机翻页抽野生歌单池（top_playlist） */
  async getTopPlaylists(opts?: {
    cat?: string;
    order?: "hot" | "new";
    limit?: number;
    offset?: number;
  }): Promise<Array<MusicPlaylistSummary & { creator?: string; playCount?: number; description?: string; tags?: string[] }>> {
    this.assertEnabled();
    const ncm = this.getClient();
    if (!ncm.top_playlist) return [];
    const cookie = await this.readCookie();
    const cat = opts?.cat?.trim() || "全部";
    const order = opts?.order === "new" ? "new" : "hot";
    const safeLimit = Math.max(1, Math.min(50, Math.floor(opts?.limit ?? 20)));
    const safeOffset = Math.max(0, Math.floor(opts?.offset ?? 0));
    const res = await ncm.top_playlist({
      cat,
      order,
      limit: safeLimit,
      offset: safeOffset,
      cookie,
    });
    this.assertCode(res.body?.code, "TOP_PLAYLIST_ERROR", "拉取野生歌单失败");
    const playlists = res.body?.playlists;
    if (!Array.isArray(playlists)) return [];
    return playlists.slice(0, safeLimit).map((r) => ({
      id: `netease:${String(r.id)}`,
      name: r.name || "未命名歌单",
      source: "netease",
      trackCount: Number(r.trackCount || 0),
      ...(forceHttps(r.coverImgUrl || r.picUrl) ? { coverUrl: forceHttps(r.coverImgUrl || r.picUrl) } : {}),
      ...(r.creator?.nickname?.trim() ? { creator: r.creator.nickname.trim() } : {}),
      ...(typeof r.playCount === "number" && Number.isFinite(r.playCount) ? { playCount: r.playCount } : {}),
      ...(r.copywriter?.trim() ? { copywriter: r.copywriter.trim() } : {}),
      ...(r.description?.trim() ? { description: r.description.trim() } : {}),
      ...(Array.isArray(r.tags) && r.tags.length > 0 ? { tags: r.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0) } : {}),
    }));
  }

  async getPlaylistTracksPage(
    playlistId: string,
    limit = 50,
    offset = 0,
  ): Promise<MusicPlaylistTracksPage> {
    this.assertEnabled();
    const rawPid = normalizeNeteasePlaylistId(playlistId);
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const safeOffset = Math.max(0, Math.floor(offset));
    if (!rawPid) {
      return { tracks: [], total: 0, limit: safeLimit, offset: safeOffset, hasMore: false };
    }
    const cookie = await this.readCookie();
    const ncm = this.getClient();

    const readKnownTotal = async (): Promise<number | undefined> => {
      try {
        const detail = await ncm.playlist_detail({ id: rawPid, cookie });
        const pl = detail.body?.playlist;
        if (!pl) return undefined;
        if (Array.isArray(pl.trackIds)) return pl.trackIds.length;
        if (typeof pl.trackCount === "number" && Number.isFinite(pl.trackCount) && pl.trackCount > 0) {
          return Math.floor(pl.trackCount);
        }
        if (Array.isArray(pl.tracks) && pl.tracks.length > 0) {
          return pl.tracks.length;
        }
        return undefined;
      } catch {
        return undefined;
      }
    };

    // 优先使用 playlist_track_all 支持大歌单全量分页；无此方法或首页失败时回退 playlist_detail。
    // 当返回满页或越界失败时补查一次歌单总数，避免曲目数恰好是 limit 整数倍时多请求触发 502。
    if (ncm.playlist_track_all) {
      try {
        const allRes = await ncm.playlist_track_all({
          id: rawPid,
          limit: safeLimit,
          offset: safeOffset,
          cookie,
        });
        this.assertCode(allRes.body?.code, "PLAYLIST_PAGE_ERROR", "拉取歌单曲目失败");
        const songs = allRes.body?.songs;
        if (Array.isArray(songs)) {
          const tracks = songs.map(normalizeTrack);
          if (tracks.length < safeLimit) {
            return {
              tracks,
              total: safeOffset + tracks.length,
              limit: safeLimit,
              offset: safeOffset,
              hasMore: false,
            };
          }
          const knownTotal = await readKnownTotal();
          const hasMore =
            knownTotal !== undefined
              ? safeOffset + tracks.length < knownTotal
              : tracks.length >= safeLimit;
          return {
            tracks,
            ...(knownTotal !== undefined ? { total: knownTotal } : {}),
            limit: safeLimit,
            offset: safeOffset,
            hasMore,
          };
        }
      } catch (err) {
        if (err instanceof MusicError && err.status === 401) {
          throw err;
        }
        if (safeOffset > 0) {
          const knownTotal = await readKnownTotal();
          if (knownTotal !== undefined && safeOffset >= knownTotal) {
            return {
              tracks: [],
              total: knownTotal,
              limit: safeLimit,
              offset: safeOffset,
              hasMore: false,
            };
          }
          throw err instanceof MusicError
            ? err
            : new MusicError("PLAYLIST_PAGE_ERROR", "拉取歌单更多曲目失败", 502);
        }
      }
    }

    const res = await ncm.playlist_detail({ id: rawPid, cookie });
    this.assertCode(res.body?.code, "PLAYLIST_PAGE_ERROR", "拉取歌单曲目失败");
    const tracks = res.body?.playlist?.tracks;
    if (!Array.isArray(tracks)) {
      return { tracks: [], total: 0, limit: safeLimit, offset: safeOffset, hasMore: false };
    }
    const page = tracks.slice(safeOffset, safeOffset + safeLimit).map(normalizeTrack);
    return {
      tracks: page,
      total: tracks.length,
      limit: safeLimit,
      offset: safeOffset,
      hasMore: safeOffset + page.length < tracks.length,
    };
  }

  async getPlaylistTracks(
    playlistId: string,
    limit = 50,
    offset = 0,
  ): Promise<MusicTrack[]> {
    const page = await this.getPlaylistTracksPage(playlistId, limit, offset);
    return page.tracks;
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

  async getPersonalFM(opts?: { excludeIds?: Iterable<string> }): Promise<MusicTrack[]> {
    this.assertEnabled();
    const cookie = await this.readCookie();
    const client = this.getClient();
    const exclude = new Set<string>();
    if (opts?.excludeIds) {
      for (const raw of opts.excludeIds) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        exclude.add(trimmed);
        const songId = normalizeNeteaseSongId(trimmed);
        if (songId) {
          exclude.add(songId);
          exclude.add(`netease:${songId}`);
        }
      }
    }

    const collected: MusicTrack[] = [];
    const seen = new Set<string>(exclude);
    let firstRawBatch: MusicTrack[] = [];

    const appendBatch = (items: NcmSongItem[] | undefined): void => {
      if (!Array.isArray(items) || items.length === 0) return;
      const normalized = items.map(normalizeTrack);
      if (firstRawBatch.length === 0) firstRawBatch = normalized;
      for (const track of normalized) {
        if (seen.has(track.id)) continue;
        seen.add(track.id);
        collected.push(track);
      }
    };

    const baseTs = Date.now();
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await client.personal_fm({ cookie, timestamp: baseTs + attempt * 1000 });
      appendBatch(res.body?.data);
      if (collected.length >= 3) break;
    }

    if (collected.length === 0 && typeof client.personal_fm_mode === "function") {
      try {
        const modeRes = await client.personal_fm_mode({
          mode: "DEFAULT",
          cookie,
          timestamp: baseTs + 5000,
        });
        appendBatch(modeRes.body?.data);
      } catch {
        // ignore optional personal_fm_mode failure and continue to fallback
      }
    }

    if (collected.length === 0 && exclude.size > 0) {
      try {
        const recs = await this.getRecommendations(20);
        for (const track of recs) {
          if (seen.has(track.id)) continue;
          seen.add(track.id);
          collected.push(track);
          if (collected.length >= 6) break;
        }
      } catch {
        // ignore recommendation fallback failure
      }
    }

    return collected.length > 0 ? collected : exclude.size > 0 ? [] : firstRawBatch;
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

  /**
   * 新版分页评论（comment_new）：支持歌曲(type=0)与播客单集(type=4)，以及最热/推荐/最新排序。
   */
  async getCommentsV2(opts: {
    id: string;
    resourceType?: MusicCommentResourceType;
    sort?: MusicCommentSort;
    pageNo?: number;
    pageSize?: number;
    cursor?: string;
  }): Promise<MusicCommentsPage> {
    this.assertEnabled();
    const resourceType: MusicCommentResourceType =
      opts.resourceType === "program" ? "program" : "song";
    const rawId = normalizeNeteaseCommentTargetId(opts.id, resourceType);
    if (!rawId) {
      throw new MusicError("INVALID_COMMENT_ID", "无效的评论目标 ID", 400);
    }
    const sort: MusicCommentSort =
      opts.sort === "recommend" || opts.sort === "latest" ? opts.sort : "hot";
    const pageNo = Math.max(1, Math.floor(opts.pageNo ?? 1));
    const pageSize = Math.max(1, Math.min(50, Math.floor(opts.pageSize ?? 20)));
    const cookie = await this.readCookie();
    const ncm = this.getClient();

    if (!ncm.comment_new) {
      if (resourceType === "song") {
        const legacy = await this.getComments(rawId, Math.min(20, pageSize));
        return {
          totalCount: legacy.length,
          hasMore: false,
          cursor: "",
          comments: legacy.map((c, idx) => ({
            commentId: `legacy_${rawId}_${idx}`,
            userName: c.user,
            content: c.content,
            likedCount: c.likedCount,
            liked: false,
            time: c.time,
            timeStr: formatCommentTimeStr(c.time),
            replyCount: 0,
          })),
        };
      }
      return { totalCount: 0, hasMore: false, cursor: "", comments: [] };
    }

    const sortType = sort === "hot" ? 2 : sort === "latest" ? 3 : 99;
    const query: Record<string, unknown> = {
      id: rawId,
      type: mapCommentResourceType(resourceType),
      sortType,
      pageNo,
      pageSize,
      cookie,
    };
    if (sort === "latest" && opts.cursor && opts.cursor.trim()) {
      query.cursor = opts.cursor.trim();
    }
    const res = await ncm.comment_new(query);
    this.assertCode(res.body?.code, "COMMENT_UPSTREAM_ERROR", "拉取评论失败");
    const data = res.body?.data;
    const comments = Array.isArray(data?.comments)
      ? data!.comments!.map(normalizeCommentV2)
      : [];
    const totalCount = Math.max(
      comments.length,
      Number(data?.totalCount ?? comments.length) || 0,
    );
    const cursor = data?.cursor !== undefined && data?.cursor !== null ? String(data.cursor) : "";
    return {
      totalCount,
      hasMore: Boolean(data?.hasMore),
      cursor,
      comments,
    };
  }

  /**
   * 展开单条评论的楼层回复（comment_floor）。
   */
  async getCommentFloor(opts: {
    parentCommentId: string;
    id: string;
    resourceType?: MusicCommentResourceType;
    limit?: number;
    time?: number;
  }): Promise<MusicCommentFloorPage> {
    this.assertEnabled();
    const resourceType: MusicCommentResourceType =
      opts.resourceType === "program" ? "program" : "song";
    const rawId = normalizeNeteaseCommentTargetId(opts.id, resourceType);
    const parentId = opts.parentCommentId.trim();
    if (!rawId || !parentId || !/^\d+$/.test(parentId)) {
      throw new MusicError("INVALID_COMMENT_ID", "无效的评论楼层参数", 400);
    }
    const ncm = this.getClient();
    if (!ncm.comment_floor) {
      return { totalCount: 0, hasMore: false, time: -1, comments: [] };
    }
    const cookie = await this.readCookie();
    const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 20)));
    const time = typeof opts.time === "number" && Number.isFinite(opts.time) ? opts.time : -1;
    const res = await ncm.comment_floor({
      parentCommentId: parentId,
      id: rawId,
      type: mapCommentResourceType(resourceType),
      limit,
      time,
      cookie,
    });
    this.assertCode(res.body?.code, "COMMENT_FLOOR_ERROR", "拉取评论回复失败");
    const data = res.body?.data;
    const comments = Array.isArray(data?.comments)
      ? data!.comments!.map(normalizeCommentV2)
      : [];
    const ownerComment = data?.ownerComment ? normalizeCommentV2(data.ownerComment) : undefined;
    const nextTime =
      typeof data?.time === "number" && Number.isFinite(data.time)
        ? data.time
        : comments.length > 0
          ? comments[comments.length - 1]!.time
          : -1;
    return {
      totalCount: Math.max(comments.length, Number(data?.totalCount ?? comments.length) || 0),
      hasMore: Boolean(data?.hasMore),
      time: nextTime,
      ...(ownerComment ? { ownerComment } : {}),
      comments,
    };
  }

  /**
   * 给歌曲或播客评论点赞/取消点赞（需登录网易云）。
   */
  async likeComment(opts: {
    id: string;
    resourceType?: MusicCommentResourceType;
    commentId: string;
    like: boolean;
  }): Promise<boolean> {
    this.assertEnabled();
    const cookie = await this.readCookie();
    if (!cookie) {
      throw new MusicError("NETEASE_LOGIN_REQUIRED", "请先扫码登录网易云账号再点赞评论", 401);
    }
    const resourceType: MusicCommentResourceType =
      opts.resourceType === "program" ? "program" : "song";
    const rawId = normalizeNeteaseCommentTargetId(opts.id, resourceType);
    const cid = opts.commentId.trim();
    if (!rawId || !cid || !/^\d+$/.test(cid)) {
      throw new MusicError("INVALID_COMMENT_ID", "无效的评论点赞参数", 400);
    }
    const ncm = this.getClient();
    if (!ncm.comment_like) return false;
    const res = await ncm.comment_like({
      id: rawId,
      cid,
      t: opts.like ? 1 : 0,
      type: mapCommentResourceType(resourceType),
      cookie,
    });
    this.assertCode(res.body?.code, "COMMENT_LIKE_ERROR", opts.like ? "点赞评论失败" : "取消点赞失败");
    return true;
  }

  /**
   * 拉取用户网易云最近播放歌曲（record_recent_song，未登录时返回空数组，上游错误向上透传供前端重试）。
   */
  async getRecentSongs(limit = 50): Promise<MusicRecentSongItem[]> {
    if (!(await this.isAvailable())) return [];
    const cookie = await this.readCookie();
    if (!cookie) return [];
    const ncm = this.getClient();
    if (!ncm.record_recent_song) return [];
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const res = await ncm.record_recent_song({ limit: safeLimit, cookie });
    this.assertCode(res.body?.code, "RECENT_SONGS_ERROR", "拉取最近播放失败");
    const list = res.body?.data?.list;
    if (!Array.isArray(list)) return [];
    const out: MusicRecentSongItem[] = [];
    for (const item of list) {
      if (!item?.data?.id) continue;
      out.push({
        track: normalizeTrack(item.data),
        playTime:
          typeof item.playTime === "number" && Number.isFinite(item.playTime) ? item.playTime : 0,
      });
    }
    return out;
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

  // ---------------------------------------------------------------------------
  // 网易云播客 / 声音（Spec 13 Phase 3，PodcastSourceProvider）
  // ---------------------------------------------------------------------------

  private rememberProgram(item: PodcastProgramItem): void {
    if (this.programCache.size > 500) {
      const firstKey = this.programCache.keys().next().value;
      if (firstKey) this.programCache.delete(firstKey);
    }
    this.programCache.set(item.id, item);
  }

  async getSubscribedPodcasts(limit = 50, offset = 0): Promise<PodcastRadioSummary[]> {
    if (!(await this.isAvailable())) return [];
    const cookie = await this.readCookie();
    if (!cookie) return [];
    const ncm = this.getClient();
    if (!ncm.dj_sublist) return [];
    const res = await ncm.dj_sublist({
      limit: Math.max(1, Math.min(100, Math.floor(limit))),
      offset: Math.max(0, Math.floor(offset)),
      cookie,
    });
    this.assertCode(res.body?.code, "PODCAST_SUBLIST_ERROR", "拉取已订阅播客失败");
    const radios = res.body?.djRadios;
    if (!Array.isArray(radios)) return [];
    return radios.map((r) => ({ ...normalizeDjRadio(r), subscribed: true }));
  }

  async subscribePodcast(radioId: string, subscribe: boolean): Promise<boolean> {
    this.assertEnabled();
    const cookie = await this.readCookie();
    if (!cookie) {
      throw new MusicError("NETEASE_LOGIN_REQUIRED", "请先扫码登录网易云账号再订阅播客", 401);
    }
    const rawRid = normalizeNeteaseRadioId(radioId);
    if (!rawRid) {
      throw new MusicError("INVALID_RADIO_ID", "无效的播客节目 ID", 400);
    }
    const ncm = this.getClient();
    if (!ncm.dj_sub) return false;
    const res = await ncm.dj_sub({
      rid: rawRid,
      t: subscribe ? 1 : 0,
      cookie,
    });
    this.assertCode(
      res.body?.code,
      "PODCAST_SUB_ERROR",
      subscribe ? "订阅播客失败" : "取消订阅失败",
    );
    return true;
  }

  async getRecommendPodcasts(limit = 12): Promise<PodcastRadioSummary[]> {
    this.assertEnabled();
    const cookie = await this.readCookie();
    const ncm = this.getClient();
    const safeLimit = Math.max(1, Math.min(30, Math.floor(limit)));
    if (ncm.dj_personalize_recommend) {
      try {
        const res = await ncm.dj_personalize_recommend({ limit: safeLimit, cookie });
        const list = res.body?.data;
        if (Array.isArray(list) && list.length > 0) {
          return list.slice(0, safeLimit).map(normalizeDjRadio);
        }
      } catch {
        // fallback dj_recommend
      }
    }
    if (ncm.dj_recommend) {
      const res = await ncm.dj_recommend({ cookie });
      this.assertCode(res.body?.code, "PODCAST_RECOMMEND_ERROR", "拉取推荐播客失败");
      const list = res.body?.djRadios;
      if (Array.isArray(list)) {
        return list.slice(0, safeLimit).map(normalizeDjRadio);
      }
    }
    return [];
  }

  async getRecentPodcasts(limit = 30): Promise<PodcastRecentItem[]> {
    if (!(await this.isAvailable())) return [];
    const cookie = await this.readCookie();
    if (!cookie) return [];
    const ncm = this.getClient();
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const out: PodcastRecentItem[] = [];

    if (ncm.record_recent_voice) {
      try {
        const res = await ncm.record_recent_voice({ limit: safeLimit, cookie });
        const list = res.body?.data?.list;
        if (Array.isArray(list)) {
          for (const entry of list) {
            const rawProg = entry?.data?.pubDJProgramData ?? entry?.data;
            if (!rawProg?.id) continue;
            const prog = normalizeDjProgram(rawProg as NcmDjProgramItem);
            this.rememberProgram(prog);
            out.push({
              programId: prog.id,
              radioId: prog.radioId,
              title: prog.title,
              radioTitle: prog.radioTitle,
              host: prog.host,
              ...(prog.coverUrl ? { coverUrl: prog.coverUrl } : {}),
              durationSec: prog.durationSec,
              ...(prog.mainTrackId ? { mainTrackId: prog.mainTrackId } : {}),
              playedAt:
                typeof entry.playTime === "number" && Number.isFinite(entry.playTime)
                  ? entry.playTime
                  : 0,
              positionSec: 0,
              completed: false,
            });
          }
        }
      } catch {
        // 回退尝试 record_recent_dj
      }
    }

    if (out.length === 0 && ncm.record_recent_dj) {
      try {
        const res = await ncm.record_recent_dj({ limit: safeLimit, cookie });
        const list = res.body?.data?.list;
        if (Array.isArray(list)) {
          for (const entry of list) {
            const radio = entry?.data;
            if (!radio?.id) continue;
            const normRadio = normalizeDjRadio(radio);
            out.push({
              programId: "",
              radioId: normRadio.id,
              title: normRadio.lastProgramName || normRadio.title,
              radioTitle: normRadio.title,
              host: normRadio.host,
              ...(normRadio.coverUrl ? { coverUrl: normRadio.coverUrl } : {}),
              durationSec: 0,
              playedAt:
                typeof entry.playTime === "number" && Number.isFinite(entry.playTime)
                  ? entry.playTime
                  : 0,
              positionSec: 0,
              completed: false,
            });
          }
        }
      } catch {
        // ignore
      }
    }
    return out.slice(0, safeLimit);
  }

  async searchPodcasts(query: string, limit = 15): Promise<PodcastRadioSummary[]> {
    this.assertEnabled();
    const clean = query.trim();
    if (!clean) return [];
    const safeLimit = Math.max(1, Math.min(30, Math.floor(limit)));
    const cookie = await this.readCookie();
    const ncm = this.getClient();
    const res = await ncm.cloudsearch({
      keywords: clean,
      type: 1009,
      limit: safeLimit,
      cookie,
    });
    const radios = res.body?.result?.djRadios;
    if (Array.isArray(radios) && radios.length > 0) {
      return radios.slice(0, safeLimit).map(normalizeDjRadio);
    }
    if (ncm.voicelist_search) {
      try {
        const vlRes = await ncm.voicelist_search({ keyword: clean, limit: safeLimit, cookie });
        const list = vlRes.body?.data?.list;
        if (Array.isArray(list)) {
          return list.slice(0, safeLimit).map((item) => ({
            id: `netease_dj_radio:${String(item.voiceListId ?? "")}`,
            source: "netease_dj",
            title: item.voiceListName?.trim() || "未命名播客",
            host: item.creatorName?.trim() || "主播",
            description: (item.description ?? "").trim(),
            ...(forceHttps(item.coverUrl) ? { coverUrl: forceHttps(item.coverUrl) } : {}),
            programCount: Math.max(0, Number(item.voiceCount ?? 0) || 0),
            subCount: Math.max(0, Number(item.subCount ?? 0) || 0),
          }));
        }
      } catch {
        // ignore
      }
    }
    return [];
  }

  async searchVoices(query: string, limit = 15): Promise<PodcastProgramItem[]> {
    this.assertEnabled();
    const clean = query.trim();
    if (!clean) return [];
    const safeLimit = Math.max(1, Math.min(30, Math.floor(limit)));
    const cookie = await this.readCookie();
    const res = await this.getClient().cloudsearch({
      keywords: clean,
      type: 2000,
      limit: safeLimit,
      cookie,
    });
    const resources = res.body?.data?.resources;
    if (!Array.isArray(resources)) return [];
    const out: PodcastProgramItem[] = [];
    for (const entry of resources) {
      const base = entry?.baseInfo;
      if (!base?.id) continue;
      const item = normalizeDjProgram(base);
      this.rememberProgram(item);
      out.push(item);
    }
    return out.slice(0, safeLimit);
  }

  async getPodcastDetail(radioId: string): Promise<PodcastRadioSummary | null> {
    this.assertEnabled();
    const rawRid = normalizeNeteaseRadioId(radioId);
    if (!rawRid) {
      throw new MusicError("INVALID_RADIO_ID", "无效的播客节目 ID", 400);
    }
    const ncm = this.getClient();
    if (!ncm.dj_detail) return null;
    const cookie = await this.readCookie();
    const res = await ncm.dj_detail({ rid: rawRid, cookie });
    this.assertCode(res.body?.code, "PODCAST_DETAIL_ERROR", "拉取播客详情失败");
    const raw = res.body?.data ?? res.body?.djRadio;
    if (!raw) return null;
    return normalizeDjRadio(raw);
  }

  async getPodcastPrograms(
    radioId: string,
    opts?: { limit?: number; offset?: number; asc?: boolean },
  ): Promise<PodcastProgramsPage> {
    this.assertEnabled();
    const rawRid = normalizeNeteaseRadioId(radioId);
    if (!rawRid) {
      throw new MusicError("INVALID_RADIO_ID", "无效的播客节目 ID", 400);
    }
    const safeLimit = Math.max(1, Math.min(100, Math.floor(opts?.limit ?? 30)));
    const safeOffset = Math.max(0, Math.floor(opts?.offset ?? 0));
    const asc = Boolean(opts?.asc);
    const ncm = this.getClient();
    if (!ncm.dj_program) {
      return {
        radioId: `netease_dj_radio:${rawRid}`,
        total: 0,
        limit: safeLimit,
        offset: safeOffset,
        asc,
        hasMore: false,
        programs: [],
      };
    }
    const cookie = await this.readCookie();
    const res = await ncm.dj_program({
      rid: rawRid,
      limit: safeLimit,
      offset: safeOffset,
      asc,
      cookie,
    });
    this.assertCode(res.body?.code, "PODCAST_PROGRAMS_ERROR", "拉取播客剧集列表失败");
    const rawPrograms = Array.isArray(res.body?.programs) ? res.body!.programs! : [];
    const programs = rawPrograms.map((p) => {
      const item = normalizeDjProgram(p, { id: `netease_dj_radio:${rawRid}` });
      this.rememberProgram(item);
      return item;
    });
    const total = Math.max(
      safeOffset + programs.length,
      Number(res.body?.count ?? programs.length) || 0,
    );
    const hasMore =
      typeof res.body?.more === "boolean"
        ? res.body.more
        : safeOffset + programs.length < total;
    return {
      radioId: `netease_dj_radio:${rawRid}`,
      total,
      limit: safeLimit,
      offset: safeOffset,
      asc,
      hasMore,
      programs,
    };
  }

  async getPodcastProgramDetail(programId: string): Promise<PodcastProgramItem | null> {
    this.assertEnabled();
    const rawPid = normalizeNeteaseProgramId(programId);
    if (!rawPid) return null;
    const ncm = this.getClient();
    if (!ncm.dj_program_detail) {
      return this.programCache.get(`netease_dj:${rawPid}`) ?? null;
    }
    const cookie = await this.readCookie();
    const res = await ncm.dj_program_detail({ id: rawPid, cookie });
    this.assertCode(res.body?.code, "PODCAST_PROGRAM_DETAIL_ERROR", "拉取播客单集详情失败");
    const raw = res.body?.program;
    if (!raw) return this.programCache.get(`netease_dj:${rawPid}`) ?? null;
    const item = normalizeDjProgram(raw);
    this.rememberProgram(item);
    return item;
  }

  async getVoiceLyric(programId: string): Promise<MusicPodcastTranscriptSegment[] | null> {
    this.assertEnabled();
    const rawPid = normalizeNeteaseProgramId(programId);
    if (!rawPid) return null;
    const ncm = this.getClient();
    if (!ncm.voice_lyric) return null;
    const cookie = await this.readCookie();
    try {
      const res = await ncm.voice_lyric({ id: rawPid, cookie });
      const rawLrc = (res.body?.data?.lyric || res.body?.lrc?.lyric || "").trim();
      if (!rawLrc) return null;
      const segs = parseLrcToTranscriptSegments(rawLrc);
      return segs.length > 0 ? segs : null;
    } catch {
      return null;
    }
  }

  /**
   * 解析播客单集音频直链（Spec 13 §7.1）：
   * - 优先用调用方传入或内存缓存的 mainTrackId；
   * - 冷启动或递歌场景缓存未命中时，回退调用 dj_program_detail(programId) 补全 mainTrackId 与元数据；
   * - 通过 song_url_v1 / song_url 拉取音频流，并明确识别 VIP 付费/试听片段。
   */
  async resolvePodcastProgram(
    programId: string,
    opts?: { mainTrackId?: string; quality?: string },
  ): Promise<PodcastProgramItem | null> {
    this.assertEnabled();
    const rawPid = normalizeNeteaseProgramId(programId);
    if (!rawPid) return null;
    const prefixedId = `netease_dj:${rawPid}`;
    const cookie = await this.readCookie();
    const ncm = this.getClient();

    let meta = this.programCache.get(prefixedId) ?? null;
    let mainTrackId = opts?.mainTrackId?.trim() || meta?.mainTrackId;
    if (!mainTrackId || !meta) {
      const fetched = await this.getPodcastProgramDetail(prefixedId);
      if (fetched) {
        meta = fetched;
        mainTrackId = mainTrackId || fetched.mainTrackId;
      }
    }
    if (!mainTrackId || !/^\d+$/.test(mainTrackId)) {
      throw new MusicError(
        "PODCAST_MAIN_TRACK_MISSING",
        "未能获取该播客单集的音频映射 ID（请稍后重试）",
        404,
      );
    }

    const preferredQuality =
      opts?.quality || this.deps.getMusicConfig().neteaseQuality || "standard";
    let streamUrl: string | undefined;
    let isTrial = false;
    let entryDurationSec: number | undefined;

    const tryLevels = Array.from(new Set([preferredQuality, "standard", "higher", "exhigh"]));
    for (const level of tryLevels) {
      try {
        const res = await ncm.song_url_v1({ id: mainTrackId, level, cookie });
        const item = res.body?.data?.[0];
        if (item?.url) {
          streamUrl = forceHttps(item.url);
          const trial = item.freeTrialInfo;
          isTrial = Boolean(
            trial &&
              typeof trial.end === "number" &&
              Number.isFinite(trial.end) &&
              trial.end > (typeof trial.start === "number" ? trial.start : 0),
          );
          if (typeof item.time === "number" && item.time > 0) {
            entryDurationSec = Math.round(item.time / 1000);
          }
          break;
        }
      } catch {
        // 尝试下一档位
      }
    }
    if (!streamUrl) {
      try {
        const fb = await ncm.song_url({ id: mainTrackId, br: 128000, cookie });
        const item = fb.body?.data?.[0];
        if (item?.url) {
          streamUrl = forceHttps(item.url);
          const trial = item.freeTrialInfo;
          isTrial = Boolean(
            trial &&
              typeof trial.end === "number" &&
              Number.isFinite(trial.end) &&
              trial.end > (typeof trial.start === "number" ? trial.start : 0),
          );
          if (typeof item.time === "number" && item.time > 0) {
            entryDurationSec = Math.round(item.time / 1000);
          }
        }
      } catch {
        // 下方统一处理 VIP 降级
      }
    }

    const requiresVip = !streamUrl || isTrial;
    if (!streamUrl) {
      throw new MusicError(
        "PODCAST_VIP_REQUIRED",
        "该播客单集为付费/VIP 专享内容或暂无可用音源（请在唱片机登录网易云会员账号后重试）",
        403,
      );
    }

    const resolved: PodcastProgramItem = {
      id: prefixedId,
      source: "netease_dj",
      radioId: meta?.radioId || "",
      radioTitle: meta?.radioTitle || "",
      title: meta?.title || `播客单集 ${rawPid}`,
      host: meta?.host || "主播",
      description: meta?.description || "",
      ...(meta?.coverUrl ? { coverUrl: meta.coverUrl } : {}),
      durationSec: meta?.durationSec || entryDurationSec || 0,
      mainTrackId,
      ...(meta?.createTime ? { createTime: meta.createTime } : {}),
      ...(meta?.listenerCount !== undefined ? { listenerCount: meta.listenerCount } : {}),
      ...(meta?.serialNum !== undefined ? { serialNum: meta.serialNum } : {}),
      streamUrl,
      isTrial,
      requiresVip,
    };
    this.rememberProgram(resolved);
    return resolved;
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
