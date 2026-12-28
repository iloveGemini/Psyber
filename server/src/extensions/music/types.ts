/**
 * 唱片角与可插拔音源核心类型定义（Spec 08 §5.2）：
 * 严守单向依赖，不直接依赖 perception/ 或 engine/。
 */

export type MusicNoiseTrack = "rain" | "breeze" | "coffee";

export type MusicPlayMode = "sequence" | "loop" | "single" | "random";

export type MusicSoundTrackMode = "noise" | "music" | "silent";

export interface MusicTrack {
  id: string;
  source: string; // "local" | "netease" | "netease_dj" | ...
  title: string;
  artist: string;
  album?: string;
  durationSec?: number;
  coverUrl?: string;
  streamUrl?: string;
  lrcText?: string;
  /** 翻译歌词（网易云 tlyric，可选） */
  tlyricText?: string;
  /** 资源类型：默认 song，播客单集为 program */
  resourceType?: MusicResourceType;
  /** 播客节目源前缀 ID（如 netease_dj_radio:<rid>） */
  radioId?: string;
  /** 网易云播客单集对应的底层音频 ID（用于 song_url_v1 拉流，绝不用于评论） */
  mainTrackId?: string;
  /** 单集简介 / shownotes */
  description?: string;
  /** 音频是否为受限试听片段或需 VIP 付费 */
  isTrial?: boolean;
  requiresVip?: boolean;
  /** 共享接力队列元数据（Spec 13 Phase 4） */
  addedBy?: "user" | "resident";
  addedNote?: string;
  addedAt?: number;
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
  /** 是否处于「一起听」模式（共享接力队列 + 完整耳机上下文） */
  listenTogether: boolean;
  /** 本次开启「一起听」的时间戳（毫秒），未开启时为 null */
  listenTogetherSince: number | null;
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

export type MusicResourceType = "song" | "program";

export type MusicHandoverStatus = "pending" | "accepted" | "dismissed";

export type MusicHandoverAction = "accept" | "dismiss";

export type MusicPlayDelivery = "hand_over" | "queue_next" | "direct";

export interface ResidentPlaybackState {
  status: "listening" | "idle";
  track: MusicTrack | null;
  startedAt: number | null;
  expiresAt: number | null;
  note: string | null;
}

export interface ResidentMusicLikeItem {
  trackId: string;
  resourceType: MusicResourceType;
  title: string;
  artist: string;
  album: string;
  coverUrl?: string;
  durationSec?: number;
  mainTrackId?: string;
  note?: string;
  createdAt: number;
}

export interface ResidentMusicPlaylistSummary {
  id: string;
  name: string;
  description: string;
  coverUrl?: string;
  trackCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface ResidentMusicPlaylistTrackItem {
  playlistId: string;
  trackId: string;
  resourceType: MusicResourceType;
  title: string;
  artist: string;
  album: string;
  coverUrl?: string;
  durationSec?: number;
  mainTrackId?: string;
  note?: string;
  position: number;
  addedAt: number;
}

export interface ResidentPodcastSubItem {
  radioId: string;
  source: string;
  title: string;
  host: string;
  description: string;
  coverUrl?: string;
  note?: string;
  subscribedAt: number;
}

export interface ResidentMusicHistoryItem {
  id: number;
  trackId: string;
  resourceType: MusicResourceType;
  title: string;
  artist: string;
  coverUrl?: string;
  durationSec?: number;
  listenedAt: number;
  note?: string;
}

export interface MusicPodcastProgressItem {
  actor: "user" | "resident";
  programId: string;
  radioId: string;
  positionSec: number;
  durationSec: number;
  completed: boolean;
  note?: string;
  updatedAt: number;
}

export interface MusicPodcastTranscriptSegment {
  startSec: number;
  endSec: number;
  text: string;
}

export interface MusicPodcastTranscriptItem {
  programId: string;
  source: string;
  engine: string;
  language: string;
  segments: MusicPodcastTranscriptSegment[];
  fullText: string;
  createdAt: number;
}

export interface MusicHandoverItem {
  id: string;
  trackId: string;
  resourceType: MusicResourceType;
  title: string;
  artist: string;
  album: string;
  coverUrl?: string;
  durationSec?: number;
  mainTrackId?: string;
  note: string;
  status: MusicHandoverStatus;
  createdAt: number;
  expiresAt: number;
  handledAt: number | null;
}

export interface PodcastRadioSummary {
  /** 带源前缀的节目 ID，如 netease_dj_radio:<rid> */
  id: string;
  source: string; // "netease_dj" | "rss" | ...
  title: string;
  host: string;
  description: string;
  coverUrl?: string;
  category?: string;
  programCount: number;
  subCount: number;
  subscribed?: boolean;
  lastProgramName?: string;
  lastProgramCreateTime?: number;
}

export interface PodcastProgramItem {
  /** 带源前缀的单集 ID，如 netease_dj:<programId> */
  id: string;
  source: string; // "netease_dj" | "rss" | ...
  radioId: string;
  radioTitle: string;
  title: string;
  host: string;
  description: string;
  coverUrl?: string;
  durationSec: number;
  /** 网易云播客音频播放用 mainTrackId；评论严禁使用此字段 */
  mainTrackId?: string;
  createTime?: number;
  listenerCount?: number;
  serialNum?: number;
  streamUrl?: string;
  isTrial?: boolean;
  requiresVip?: boolean;
  /** 本地双人播客收听进度与短评备忘（可选附带） */
  userProgress?: MusicPodcastProgressItem;
  residentProgress?: MusicPodcastProgressItem;
}

export interface SimilarTrackSeedSummary {
  trackId: string;
  title: string;
  artist: string;
}

export interface SimilarTrackDiscoveryItem {
  track: MusicTrack;
  fromSeeds: string[];
}

export interface SimilarTracksDiscoveryResult {
  seeds: SimilarTrackSeedSummary[];
  tracks: SimilarTrackDiscoveryItem[];
  sourceLabel: string;
}

export interface WildPlaylistDiscoveryItem {
  id: string;
  name: string;
  source: string;
  trackCount: number;
  coverUrl?: string;
  creator?: string;
  playCount?: number;
  copywriter?: string;
  description?: string;
  tags?: string[];
  fromSeed?: string;
}

export interface WildPlaylistDiscoveryResult {
  mode: "seed_simi" | "tag_pool";
  tag?: string;
  seeds: SimilarTrackSeedSummary[];
  playlists: WildPlaylistDiscoveryItem[];
  unpacked?: {
    playlist: WildPlaylistDiscoveryItem;
    tracks: MusicTrack[];
  };
}

export interface PodcastProgramsPage {
  radioId: string;
  total: number;
  limit: number;
  offset: number;
  asc: boolean;
  hasMore: boolean;
  programs: PodcastProgramItem[];
}

export interface PodcastRecentItem {
  programId: string;
  radioId: string;
  title: string;
  radioTitle: string;
  host: string;
  coverUrl?: string;
  durationSec: number;
  mainTrackId?: string;
  playedAt: number;
  positionSec: number;
  completed: boolean;
}

export type PodcastTranscriptJobState = "pending" | "running" | "ready" | "failed";

export interface PodcastTranscriptStatus {
  programId: string;
  status: PodcastTranscriptJobState;
  engine?: string;
  language?: string;
  progress?: number;
  error?: string;
  transcript?: MusicPodcastTranscriptItem;
}

export interface PodcastSourceProvider {
  readonly slug: string;
  readonly label: string;
  getSubscribedPodcasts(limit?: number, offset?: number): Promise<PodcastRadioSummary[]>;
  subscribePodcast(radioId: string, subscribe: boolean): Promise<boolean>;
  getRecommendPodcasts(limit?: number): Promise<PodcastRadioSummary[]>;
  getRecentPodcasts(limit?: number): Promise<PodcastRecentItem[]>;
  searchPodcasts(query: string, limit?: number): Promise<PodcastRadioSummary[]>;
  searchVoices(query: string, limit?: number): Promise<PodcastProgramItem[]>;
  getPodcastDetail(radioId: string): Promise<PodcastRadioSummary | null>;
  getPodcastPrograms(
    radioId: string,
    opts?: { limit?: number; offset?: number; asc?: boolean },
  ): Promise<PodcastProgramsPage>;
  resolvePodcastProgram(
    programId: string,
    opts?: { mainTrackId?: string; quality?: string },
  ): Promise<PodcastProgramItem | null>;
  getVoiceLyric?(programId: string): Promise<MusicPodcastTranscriptSegment[] | null>;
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
