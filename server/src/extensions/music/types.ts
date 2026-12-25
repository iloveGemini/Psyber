/**
 * 唱片角与可插拔音源核心类型定义（Spec 08 §5.2）：
 * 严守单向依赖，不直接依赖 perception/ 或 engine/。
 */

export type MusicNoiseTrack = "rain" | "breeze" | "coffee";

export type MusicPlayMode = "sequence" | "loop" | "single" | "random";

export type MusicSoundTrackMode = "noise" | "music" | "silent";

export interface MusicTrack {
  id: string;
  source: string; // "local" | "netease" | ...
  title: string;
  artist: string;
  album?: string;
  durationSec?: number;
  coverUrl?: string;
  streamUrl?: string;
  lrcText?: string;
  /** 翻译歌词（网易云 tlyric，可选） */
  tlyricText?: string;
}

export interface MusicPlaylistSummary {
  id: string;
  name: string;
  source: string;
  trackCount: number;
  coverUrl?: string;
  isFavorite?: boolean;
  isMine?: boolean;
  copywriter?: string;
}

export interface MusicPlaybackState {
  soundTrackMode: MusicSoundTrackMode;
  activeNoiseTrack: MusicNoiseTrack;
  isPlaying: boolean;
  currentTrack: MusicTrack | null;
  queue: MusicTrack[];
  playMode: MusicPlayMode;
  positionSec: number;
  durationSec: number;
  /** Psyber 选歌或换歌时附带的简短理由 */
  reason: string | null;
  /** 防回环字段：client 表示客户端本地操作同步，agent 表示 Psyber 主动点歌/控播 */
  emitter: "client" | "agent";
  updatedAt: number;
}

export interface NeteaseAuthStatus {
  enabled: boolean;
  isLoggedIn: boolean;
  nickname?: string;
  avatarUrl?: string;
  userId?: number;
}

export interface MusicCommentItem {
  user: string;
  content: string;
  time: number;
  likedCount: number;
}

export type MusicCommentSort = "hot" | "recommend" | "latest";

export type MusicCommentResourceType = "song" | "program";

export interface MusicCommentReplied {
  commentId: string;
  userName: string;
  content: string;
}

export interface MusicCommentV2 {
  commentId: string;
  userName: string;
  userAvatar?: string;
  content: string;
  likedCount: number;
  liked: boolean;
  time: number;
  timeStr: string;
  ipLocation?: string;
  replyCount: number;
  beReplied?: MusicCommentReplied[];
}

export interface MusicCommentsPage {
  totalCount: number;
  hasMore: boolean;
  cursor: string;
  comments: MusicCommentV2[];
}

export interface MusicCommentFloorPage {
  totalCount: number;
  hasMore: boolean;
  time: number;
  ownerComment?: MusicCommentV2;
  comments: MusicCommentV2[];
}

export interface MusicRecentSongItem {
  track: MusicTrack;
  playTime: number;
}

export interface MusicPlaylistTracksPage {
  tracks: MusicTrack[];
  total?: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface MusicSourceProvider {
  readonly slug: string;
  readonly label: string;
  isAvailable(): Promise<boolean>;
  search(query: string, limit?: number): Promise<MusicTrack[]>;
  listPlaylists?(): Promise<MusicPlaylistSummary[]>;
  getPlaylistTracks?(playlistId: string, limit?: number): Promise<MusicTrack[]>;
  resolveTrack(trackId: string): Promise<MusicTrack | null>;
}

export class MusicError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number = 400,
  ) {
    super(message);
  }
}
