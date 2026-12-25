import type { Clock } from "../../core/clock.ts";
import {
  mergeMusicConfig,
  type MusicConfig,
  type NeteaseAudioQuality,
  type PsyberConfig,
} from "../../core/config.ts";
import type { ToolRegistry } from "../../tools/registry.ts";
import { LocalMusicProvider, type LocalTrackFile } from "./local_provider.ts";
import { getLyricWindow } from "./lyrics.ts";
import { NeteaseMusicProvider, type NcmApiClient } from "./netease_provider.ts";
import {
  MusicError,
  type MusicCommentFloorPage,
  type MusicCommentItem,
  type MusicCommentResourceType,
  type MusicCommentSort,
  type MusicCommentsPage,
  type MusicNoiseTrack,
  type MusicPlayMode,
  type MusicPlaybackState,
  type MusicPlaylistSummary,
  type MusicPlaylistTracksPage,
  type MusicRecentSongItem,
  type MusicSoundTrackMode,
  type MusicTrack,
  type NeteaseAuthStatus,
} from "./types.ts";
import type {
  NeteaseAlbumDetail,
  NeteaseAlbumSummary,
  NeteasePlaylistDetail,
} from "./netease_provider.ts";

const CURSOR_MUSIC_STATE = "music:state";
/** 正在播放曲目时客户端每 5 秒上报一次进度，超过 10 分钟未刷新视作失联/已停，避免僵尸注入 */
const MUSIC_TRACK_PLAYING_STALE_MS = 10 * 60_000;
/** 白噪音无 5 秒进度上报，单次上限 2 小时防遗忘常驻 */
const MUSIC_NOISE_PLAYING_STALE_MS = 2 * 3600_000;

const NOISE_LABELS: Record<MusicNoiseTrack, string> = {
  rain: "壁炉与细雨",
  breeze: "微风与树影",
  coffee: "街角咖啡馆",
};

export interface MusicCursorStorage {
  getCursor(key: string): string | null;
  setCursor(key: string, value: string): void;
}

export interface MusicServiceDeps {
  dataDir: string;
  clock: Clock;
  cursors: MusicCursorStorage;
  getConfig: () => PsyberConfig;
  ncmClient?: NcmApiClient;
  onStateBroadcast?: (state: MusicPlaybackState, prev: MusicPlaybackState) => void;
  onPerceptionSync?: (state: MusicPlaybackState, prev: MusicPlaybackState) => Promise<void> | void;
  /** 每次播放状态更新（含进度心跳）均回调，供架子等扩展做有效收听计时与自动归档 */
  onPlaybackSync?: (state: MusicPlaybackState, prev: MusicPlaybackState) => void;
}

function defaultState(nowMs: number): MusicPlaybackState {
  return {
    soundTrackMode: "noise",
    activeNoiseTrack: "rain",
    isPlaying: false,
    currentTrack: null,
    queue: [],
    playMode: "sequence",
    positionSec: 0,
    durationSec: 0,
    reason: null,
    emitter: "client",
    updatedAt: nowMs,
  };
}

function sanitizeStreamUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().slice(0, 1024);
  if (!trimmed) return undefined;
  // 仅放行 HTTP(S) 外链与服务端本地音频流路径，避免异常 URI 经状态同步传给另一端 AVPlayer
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("/api/v1/music/local/")) {
    return trimmed;
  }
  return undefined;
}

function sanitizeTrack(raw: unknown): MusicTrack | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim().slice(0, 128) : "";
  const title = typeof r.title === "string" ? r.title.trim().slice(0, 160) : "";
  if (!id || !title) return null;
  const source = typeof r.source === "string" && r.source.trim() ? r.source.trim().slice(0, 32) : "local";
  const artist = typeof r.artist === "string" && r.artist.trim() ? r.artist.trim().slice(0, 120) : "未知歌手";
  const album = typeof r.album === "string" && r.album.trim() ? r.album.trim().slice(0, 120) : undefined;
  const coverUrl =
    typeof r.coverUrl === "string" && r.coverUrl.trim() ? r.coverUrl.trim().slice(0, 512) : undefined;
  const streamUrl = sanitizeStreamUrl(r.streamUrl);
  const lrcText =
    typeof r.lrcText === "string" && r.lrcText.trim() ? r.lrcText.slice(0, 64_000) : undefined;
  const tlyricText =
    typeof r.tlyricText === "string" && r.tlyricText.trim()
      ? r.tlyricText.slice(0, 64_000)
      : undefined;
  const durationSec =
    typeof r.durationSec === "number" && Number.isFinite(r.durationSec) && r.durationSec >= 0
      ? Math.round(r.durationSec)
      : undefined;
  return {
    id,
    source,
    title,
    artist,
    ...(album ? { album } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    ...(streamUrl ? { streamUrl } : {}),
    ...(lrcText ? { lrcText } : {}),
    ...(tlyricText ? { tlyricText } : {}),
  };
}

function isMaterialStateChange(prev: MusicPlaybackState, next: MusicPlaybackState): boolean {
  if (next.emitter === "agent") return true;
  if (prev.isPlaying !== next.isPlaying) return true;
  if (prev.soundTrackMode !== next.soundTrackMode) return true;
  if (prev.activeNoiseTrack !== next.activeNoiseTrack) return true;
  if (prev.playMode !== next.playMode) return true;
  if (prev.currentTrack?.id !== next.currentTrack?.id) return true;
  if (prev.queue.length !== next.queue.length) return true;
  for (let i = 0; i < prev.queue.length; i++) {
    if (prev.queue[i]?.id !== next.queue[i]?.id) return true;
  }
  return false;
}

/**
 * 唱片角统一服务（Spec 08 §5.2）：
 * - 组合 LocalMusicProvider（本地曲库）与可选 NeteaseMusicProvider（网易云）；
 * - 持久化播放态至 task_cursors['music:state']，变更通过 SSE music.updated 同步全端；
 * - 为 Dynamic Tail 提供 <music> 单行摘要与 3 句实时歌词窗；
 * - 注册 Tier 3 音乐工具，并校验已知曲目 ID 防止模型幻觉编造歌曲。
 */
export class MusicService {
  readonly local: LocalMusicProvider;
  readonly netease: NeteaseMusicProvider;
  private state: MusicPlaybackState;
  private readonly knownTracks = new Map<string, MusicTrack>();

  constructor(private readonly deps: MusicServiceDeps) {
    this.local = new LocalMusicProvider({
      dataDir: deps.dataDir,
      getMusicConfig: () => this.getMusicConfig(),
    });
    this.netease = new NeteaseMusicProvider({
      dataDir: deps.dataDir,
      getMusicConfig: () => this.getMusicConfig(),
      ncmClient: deps.ncmClient,
    });
    this.state = this.loadState();
    if (this.state.currentTrack) {
      this.knownTracks.set(this.state.currentTrack.id, this.state.currentTrack);
    }
    this.rememberTracks(this.state.queue);
  }

  getMusicConfig(): MusicConfig {
    return mergeMusicConfig(this.deps.getConfig().music);
  }

  private assertEnabled(): void {
    if (!this.getMusicConfig().enabled) {
      throw new MusicError("MUSIC_DISABLED", "唱片角功能未开启", 403);
    }
  }

  private loadState(): MusicPlaybackState {
    const nowMs = this.deps.clock.now();
    const raw = this.deps.cursors.getCursor(CURSOR_MUSIC_STATE);
    if (!raw) return defaultState(nowMs);
    try {
      const parsed = JSON.parse(raw) as Partial<MusicPlaybackState>;
      const soundTrackMode: MusicSoundTrackMode =
        parsed.soundTrackMode === "music" || parsed.soundTrackMode === "silent"
          ? parsed.soundTrackMode
          : "noise";
      const activeNoiseTrack: MusicNoiseTrack =
        parsed.activeNoiseTrack === "breeze" || parsed.activeNoiseTrack === "coffee"
          ? parsed.activeNoiseTrack
          : "rain";
      const playMode: MusicPlayMode =
        parsed.playMode === "loop" || parsed.playMode === "single" || parsed.playMode === "random"
          ? parsed.playMode
          : "sequence";
      const queue = Array.isArray(parsed.queue)
        ? parsed.queue.map(sanitizeTrack).filter((t): t is MusicTrack => t !== null).slice(0, 100)
        : [];
      return {
        soundTrackMode,
        activeNoiseTrack,
        isPlaying: Boolean(parsed.isPlaying),
        currentTrack: sanitizeTrack(parsed.currentTrack),
        queue,
        playMode,
        positionSec:
          typeof parsed.positionSec === "number" && Number.isFinite(parsed.positionSec)
            ? Math.max(0, parsed.positionSec)
            : 0,
        durationSec:
          typeof parsed.durationSec === "number" && Number.isFinite(parsed.durationSec)
            ? Math.max(0, parsed.durationSec)
            : 0,
        reason: typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : null,
        emitter: parsed.emitter === "agent" ? "agent" : "client",
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : nowMs,
      };
    } catch {
      return defaultState(nowMs);
    }
  }

  private persistState(): void {
    this.deps.cursors.setCursor(CURSOR_MUSIC_STATE, JSON.stringify(this.state));
  }

  rememberTracks(tracks: MusicTrack[]): void {
    for (const t of tracks) {
      this.knownTracks.set(t.id, t);
    }
    if (this.knownTracks.size > 400) {
      const overflow = this.knownTracks.size - 300;
      let removed = 0;
      for (const k of this.knownTracks.keys()) {
        if (k === this.state.currentTrack?.id) continue;
        this.knownTracks.delete(k);
        removed += 1;
        if (removed >= overflow) break;
      }
    }
  }

  getState(): MusicPlaybackState {
    return {
      ...this.state,
      currentTrack: this.state.currentTrack ? { ...this.state.currentTrack } : null,
      queue: this.state.queue.map((t) => ({ ...t })),
    };
  }

  async getOverview(): Promise<{
    enabled: boolean;
    state: MusicPlaybackState;
    sources: Array<{ slug: string; label: string; available: boolean }>;
    neteaseAuth: NeteaseAuthStatus;
    neteaseQuality: NeteaseAudioQuality;
    localTrackCount: number;
  }> {
    const cfg = this.getMusicConfig();
    const [localCount, neteaseAvail, neteaseAuth] = await Promise.all([
      cfg.enabled ? this.local.countTracks() : Promise.resolve(0),
      this.netease.isAvailable(),
      this.netease.getAuthStatus(),
    ]);
    return {
      enabled: cfg.enabled,
      state: this.getState(),
      sources: [
        { slug: "local", label: this.local.label, available: cfg.enabled && localCount > 0 },
        { slug: "netease", label: this.netease.label, available: neteaseAvail },
      ],
      neteaseAuth,
      neteaseQuality: cfg.neteaseQuality,
      localTrackCount: localCount,
    };
  }

  async updateState(
    patch: {
      soundTrackMode?: MusicSoundTrackMode;
      activeNoiseTrack?: MusicNoiseTrack;
      isPlaying?: boolean;
      currentTrack?: MusicTrack | null;
      queue?: MusicTrack[];
      playMode?: MusicPlayMode;
      positionSec?: number;
      durationSec?: number;
      reason?: string | null;
      action?: "next" | "prev";
    },
    opts: { emitter: "client" | "agent" },
  ): Promise<MusicPlaybackState> {
    this.assertEnabled();
    const prev = this.getState();
    const nowMs = this.deps.clock.now();

    let nextTrack =
      patch.currentTrack !== undefined ? sanitizeTrack(patch.currentTrack) : prev.currentTrack;
    let nextQueue =
      patch.queue !== undefined
        ? patch.queue.map(sanitizeTrack).filter((t): t is MusicTrack => t !== null).slice(0, 100)
        : prev.queue;
    const rawMode = patch.soundTrackMode as string | undefined;
    let nextMode: MusicSoundTrackMode =
      rawMode === "music" || rawMode === "noise" || rawMode === "silent"
        ? rawMode
        : rawMode === "white_noise"
          ? "noise"
          : prev.soundTrackMode;
    const nextNoise: MusicNoiseTrack =
      patch.activeNoiseTrack === "rain" ||
      patch.activeNoiseTrack === "breeze" ||
      patch.activeNoiseTrack === "coffee"
        ? patch.activeNoiseTrack
        : prev.activeNoiseTrack;
    const nextPlayMode: MusicPlayMode =
      patch.playMode === "sequence" ||
      patch.playMode === "loop" ||
      patch.playMode === "single" ||
      patch.playMode === "random"
        ? patch.playMode
        : prev.playMode;
    let nextPlaying = patch.isPlaying !== undefined ? Boolean(patch.isPlaying) : prev.isPlaying;
    let nextPosition =
      typeof patch.positionSec === "number" && Number.isFinite(patch.positionSec)
        ? Math.max(0, patch.positionSec)
        : prev.positionSec;
    let nextDuration =
      typeof patch.durationSec === "number" && Number.isFinite(patch.durationSec)
        ? Math.max(0, patch.durationSec)
        : prev.durationSec;
    const nextReason =
      patch.reason !== undefined
        ? typeof patch.reason === "string" && patch.reason.trim()
          ? patch.reason.trim().slice(0, 200)
          : null
        : prev.reason;

    if ((patch.action === "next" || patch.action === "prev") && nextQueue.length > 0) {
      const curIdx = nextTrack ? nextQueue.findIndex((t) => t.id === nextTrack!.id) : -1;
      let targetIdx = 0;
      if (nextPlayMode === "random" && nextQueue.length > 1) {
        targetIdx = Math.floor(Math.random() * nextQueue.length);
        if (targetIdx === curIdx) targetIdx = (curIdx + 1) % nextQueue.length;
      } else if (patch.action === "next") {
        targetIdx = curIdx + 1 >= nextQueue.length ? 0 : curIdx + 1;
      } else {
        targetIdx = curIdx - 1 < 0 ? nextQueue.length - 1 : curIdx - 1;
      }
      const picked = nextQueue[targetIdx]!;
      nextTrack = await this.resolveTrack(picked.id, picked);
      nextMode = "music";
      nextPlaying = true;
      nextPosition = 0;
      nextDuration = nextTrack.durationSec ?? 0;
    } else if (nextTrack && nextTrack.id !== prev.currentTrack?.id) {
      nextPosition = patch.positionSec !== undefined ? nextPosition : 0;
      nextDuration =
        patch.durationSec !== undefined ? nextDuration : (nextTrack.durationSec ?? 0);
    }

    let finalReason = nextReason;
    if (nextMode === "silent") {
      nextPlaying = false;
      if (patch.currentTrack === undefined) {
        nextTrack = null;
        nextPosition = 0;
        nextDuration = 0;
      }
      if (patch.reason === undefined) {
        finalReason = null;
      }
    }

    if (nextTrack) {
      this.knownTracks.set(nextTrack.id, nextTrack);
    }
    this.rememberTracks(nextQueue);

    const next: MusicPlaybackState = {
      soundTrackMode: nextMode,
      activeNoiseTrack: nextNoise,
      isPlaying: nextPlaying,
      currentTrack: nextTrack,
      queue: nextQueue,
      playMode: nextPlayMode,
      positionSec: nextPosition,
      durationSec: nextDuration,
      reason: finalReason,
      emitter: opts.emitter,
      updatedAt: nowMs,
    };

    this.state = next;
    this.persistState();

    if (isMaterialStateChange(prev, next)) {
      this.deps.onStateBroadcast?.(this.getState(), prev);
      if (this.deps.onPerceptionSync) {
        await this.deps.onPerceptionSync(this.getState(), prev);
      }
    }

    if (this.deps.onPlaybackSync) {
      try {
        this.deps.onPlaybackSync(this.getState(), prev);
      } catch {
        // 扩展归档回调异常绝不阻断正常播放状态更新
      }
    }

    return this.getState();
  }

  async search(query: string, source: "all" | "local" | "netease" = "all", limit = 15): Promise<MusicTrack[]> {
    this.assertEnabled();
    const out: MusicTrack[] = [];
    if (source === "all" || source === "local") {
      const localItems = await this.local.search(query, limit);
      out.push(...localItems);
    }
    if ((source === "all" || source === "netease") && (await this.netease.isAvailable())) {
      try {
        const neteaseItems = await this.netease.search(query, limit);
        out.push(...neteaseItems);
      } catch (err) {
        if (source === "netease") throw err;
      }
    }
    this.rememberTracks(out);
    return out.slice(0, limit);
  }

  async resolveTrack(trackId: string, metaHint?: MusicTrack | null): Promise<MusicTrack> {
    this.assertEnabled();
    const clean = trackId.trim();
    const hint = metaHint ?? this.getKnownTrack(clean) ?? null;

    if (clean.startsWith("local:")) {
      const resolved = await this.local.resolveTrack(clean);
      if (!resolved) throw new MusicError("TRACK_NOT_FOUND", `未找到本地曲目 ${clean}`, 404);
      this.knownTracks.set(resolved.id, resolved);
      return resolved;
    }

    const normalizedNeteaseId = clean.startsWith("netease:") ? clean : `netease:${clean}`;
    const resolved = await this.netease.resolveTrack(normalizedNeteaseId, hint);
    if (!resolved) {
      throw new MusicError("TRACK_NOT_FOUND", `未找到曲目 ${clean}`, 404);
    }
    this.knownTracks.set(resolved.id, resolved);
    return resolved;
  }

  async resolveLocalFile(trackId: string): Promise<LocalTrackFile | null> {
    this.assertEnabled();
    return this.local.resolveLocalFile(trackId);
  }

  async listPlaylists(source: "all" | "local" | "netease" = "all"): Promise<MusicPlaylistSummary[]> {
    this.assertEnabled();
    if (source === "netease") {
      return this.netease.listPlaylists();
    }
    if (source === "local") {
      return this.local.listPlaylists();
    }
    const [localPls, neteasePls] = await Promise.all([
      this.local.listPlaylists(),
      this.netease.listPlaylists(),
    ]);
    return [...localPls, ...neteasePls];
  }

  async getPlaylistTracksPage(
    playlistId: string,
    limit = 50,
    offset = 0,
  ): Promise<MusicPlaylistTracksPage> {
    this.assertEnabled();
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const safeOffset = Math.max(0, Math.floor(offset));
    if (playlistId.startsWith("local:")) {
      const all = await this.local.getPlaylistTracks(playlistId, Number.MAX_SAFE_INTEGER);
      const tracks = all.slice(safeOffset, safeOffset + safeLimit);
      this.rememberTracks(tracks);
      return {
        tracks,
        total: all.length,
        limit: safeLimit,
        offset: safeOffset,
        hasMore: safeOffset + tracks.length < all.length,
      };
    }
    const page = await this.netease.getPlaylistTracksPage(playlistId, safeLimit, safeOffset);
    this.rememberTracks(page.tracks);
    return page;
  }

  async getPlaylistTracks(
    playlistId: string,
    limit = 50,
    offset = 0,
  ): Promise<MusicTrack[]> {
    const page = await this.getPlaylistTracksPage(playlistId, limit, offset);
    return page.tracks;
  }

  async searchPlaylists(query: string, limit = 15): Promise<NeteasePlaylistDetail[]> {
    this.assertEnabled();
    return this.netease.searchPlaylists(query, limit);
  }

  async searchAlbums(query: string, limit = 15): Promise<NeteaseAlbumSummary[]> {
    this.assertEnabled();
    return this.netease.searchAlbums(query, limit);
  }

  async getAlbumDetail(albumId: string): Promise<NeteaseAlbumDetail | null> {
    this.assertEnabled();
    const detail = await this.netease.getAlbumDetail(albumId);
    if (detail?.tracks.length) {
      this.rememberTracks(detail.tracks);
    }
    return detail;
  }

  async getRecentSongs(limit = 50): Promise<MusicRecentSongItem[]> {
    this.assertEnabled();
    const items = await this.netease.getRecentSongs(limit);
    this.rememberTracks(items.map((item) => item.track));
    return items;
  }

  async getRecommendations(limit = 20): Promise<MusicTrack[]> {
    this.assertEnabled();
    const tracks = await this.netease.getRecommendations(limit);
    this.rememberTracks(tracks);
    return tracks;
  }

  async getPersonalFM(): Promise<MusicTrack[]> {
    this.assertEnabled();
    const tracks = await this.netease.getPersonalFM();
    this.rememberTracks(tracks);
    return tracks;
  }

  async getIntelligenceTracks(trackId: string, playlistId?: string): Promise<MusicTrack[]> {
    this.assertEnabled();
    const tracks = await this.netease.getIntelligenceTracks(trackId, playlistId);
    this.rememberTracks(tracks);
    return tracks;
  }

  async getComments(trackId: string, limit = 5): Promise<MusicCommentItem[]> {
    this.assertEnabled();
    if (trackId.startsWith("local:")) return [];
    return this.netease.getComments(trackId, limit);
  }

  async getCommentsV2(opts: {
    id: string;
    resourceType?: MusicCommentResourceType;
    sort?: MusicCommentSort;
    pageNo?: number;
    pageSize?: number;
    cursor?: string;
  }): Promise<MusicCommentsPage> {
    this.assertEnabled();
    if (opts.id.startsWith("local:")) {
      return { totalCount: 0, hasMore: false, cursor: "", comments: [] };
    }
    return this.netease.getCommentsV2(opts);
  }

  async getCommentFloor(opts: {
    parentCommentId: string;
    id: string;
    resourceType?: MusicCommentResourceType;
    limit?: number;
    time?: number;
  }): Promise<MusicCommentFloorPage> {
    this.assertEnabled();
    if (opts.id.startsWith("local:")) {
      return { totalCount: 0, hasMore: false, time: -1, comments: [] };
    }
    return this.netease.getCommentFloor(opts);
  }

  async likeComment(opts: {
    id: string;
    resourceType?: MusicCommentResourceType;
    commentId: string;
    like: boolean;
  }): Promise<boolean> {
    this.assertEnabled();
    if (opts.id.startsWith("local:")) return false;
    return this.netease.likeComment(opts);
  }

  isKnownTrack(trackId: string): boolean {
    const clean = trackId.trim();
    if (clean.startsWith("local:")) return true;
    if (this.knownTracks.has(clean)) return true;
    if (!clean.startsWith("netease:") && this.knownTracks.has(`netease:${clean}`)) return true;
    return false;
  }

  getKnownTrack(trackId: string): MusicTrack | null {
    const clean = trackId.trim();
    return (
      this.knownTracks.get(clean) ??
      (!clean.startsWith("netease:") ? this.knownTracks.get(`netease:${clean}`) : undefined) ??
      null
    );
  }

  /**
   * 渲染注入 Dynamic Tail 的极薄 <music> 单行摘要与三句实时歌词窗（仅在活跃播放中或刚暂停 5 分钟内注入；
   * 若客户端异常退出导致 isPlaying 悬空超过保活窗则自动失效，绝不僵尸常驻）。
   */
  getContextLine(): string | null {
    if (!this.getMusicConfig().enabled) return null;
    const s = this.state;
    const nowMs = this.deps.clock.now();
    if (s.soundTrackMode === "silent") return null;
    if (!s.isPlaying && nowMs - s.updatedAt > 5 * 60_000) return null;

    if (s.soundTrackMode === "noise") {
      if (!s.isPlaying || nowMs - s.updatedAt > MUSIC_NOISE_PLAYING_STALE_MS) return null;
      const label = NOISE_LABELS[s.activeNoiseTrack] ?? s.activeNoiseTrack;
      return `<music>唱片角正在播放氛围白噪：${label}</music>`;
    }

    if (!s.currentTrack) return null;
    if (s.isPlaying && nowMs - s.updatedAt > MUSIC_TRACK_PLAYING_STALE_MS) return null;
    const statusText = s.isPlaying ? "正在播放" : "刚暂停";
    const win = getLyricWindow(s.currentTrack.lrcText, s.positionSec);
    const lyricParts: string[] = [];
    if (win?.previous) lyricParts.push(`上句「${win.previous}」`);
    if (win?.current) lyricParts.push(`此刻「${win.current}」`);
    if (win?.next) lyricParts.push(`下句「${win.next}」`);
    const lyricSuffix = lyricParts.length > 0 ? ` · 歌词：${lyricParts.join(" / ")}` : "";
    const reasonSuffix = s.reason ? `（推荐语：${s.reason}）` : "";
    return `<music>唱片角${statusText}：${s.currentTrack.artist}《${s.currentTrack.title}》${reasonSuffix}${lyricSuffix}</music>`;
  }
}

/**
 * 注册唱片角 Tier 3 工具池（仅通过 tool_search / tool_call 按需激活，零破坏 Prompt Cache）。
 */
export function registerMusicTools(registry: ToolRegistry, service: MusicService): void {
  registry.register({
    name: "music_search",
    tier: 3,
    security: "auto",
    description:
      "在本地曲库或网易云音乐中搜索歌曲，返回带曲目 ID 的列表，用于后续 music_play 或 music_playlist。",
    tags: ["music", "song", "search", "音乐", "搜歌", "歌曲", "唱片"],
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "歌名、歌手或关键词" },
        source: {
          type: "string",
          enum: ["all", "local", "netease"],
          description: "指定音源（默认 all）",
        },
        limit: { type: "integer", description: "返回条数（1..20，默认 10）" },
      },
      required: ["query"],
    },
    execute: async (args) => {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) return { ok: false, output: "请提供要搜索的歌名或歌手关键词。" };
      const source =
        args.source === "local" || args.source === "netease" ? args.source : "all";
      const limit =
        typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(20, Math.floor(args.limit)))
          : 10;
      const tracks = await service.search(query, source, limit);
      if (tracks.length === 0) {
        return { ok: true, output: `没有找到和「${query}」相关的曲目。` };
      }
      const lines = tracks.map(
        (t, idx) =>
          `${idx + 1}. [${t.id}] ${t.artist} - 《${t.title}》（${t.source === "local" ? "本地" : "网易云"}）`,
      );
      return {
        ok: true,
        output: `找到以下歌曲：\n${lines.join("\n")}\n\n可用 music_play(id="...") 播放，或 music_playlist(action="add", playlist_id="...", track_id="...") 加入歌单。`,
      };
    },
  });

  registry.register({
    name: "music_play",
    tier: 3,
    security: "auto",
    description:
      "控制内置唱片角播放：可点播指定曲目 id 或关键词、切换氛围白噪音（rain/breeze/coffee），或执行 pause/resume/next/prev。",
    tags: ["music", "play", "noise", "ambient", "放歌", "点歌", "白噪音", "唱片", "切歌"],
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["play", "pause", "resume", "next", "prev"],
          description: "播放动作（默认 play）",
        },
        mode: {
          type: "string",
          enum: ["music", "noise"],
          description: "切到音乐模式或氛围白噪音模式",
        },
        noise_track: {
          type: "string",
          enum: ["rain", "breeze", "coffee"],
          description: "白噪音场景：rain（壁炉细雨）/ breeze（微风）/ coffee（咖啡馆）",
        },
        id: {
          type: "string",
          description: "要播放的曲目 ID（须先从 music_search / music_playlist 获取）",
        },
        query: {
          type: "string",
          description: "未传 id 时按关键词搜索并播放首条匹配结果",
        },
        reason: {
          type: "string",
          description: "给对方看的选曲理由或随口附言（可选）",
        },
      },
    },
    execute: async (args) => {
      const action = typeof args.action === "string" ? args.action : "play";
      const reason = typeof args.reason === "string" ? args.reason.trim() : undefined;

      if (action === "pause") {
        const next = await service.updateState({ isPlaying: false }, { emitter: "agent" });
        return {
          ok: true,
          output: `已暂停唱片角（当前模式：${next.soundTrackMode === "noise" ? "氛围白噪" : next.currentTrack?.title ?? "音乐"}）。`,
        };
      }
      if (action === "resume") {
        const next = await service.updateState({ isPlaying: true }, { emitter: "agent" });
        return {
          ok: true,
          output: `已继续播放：${next.soundTrackMode === "noise" ? NOISE_LABELS[next.activeNoiseTrack] : next.currentTrack?.title ?? "音乐"}。`,
        };
      }
      if (action === "next" || action === "prev") {
        const cur = service.getState();
        if (cur.queue.length === 0) {
          return { ok: false, output: "当前播放队列为空，可以先用 music_search 或 music_playlist 挑几首歌。" };
        }
        const next = await service.updateState({ action }, { emitter: "agent" });
        return {
          ok: true,
          output: `已切到：${next.currentTrack?.artist ?? ""} - 《${next.currentTrack?.title ?? ""}》`,
        };
      }

      if (args.mode === "noise" || typeof args.noise_track === "string") {
        const nt: MusicNoiseTrack =
          args.noise_track === "breeze" || args.noise_track === "coffee"
            ? args.noise_track
            : "rain";
        await service.updateState(
          {
            soundTrackMode: "noise",
            activeNoiseTrack: nt,
            isPlaying: true,
            reason: reason ?? null,
          },
          { emitter: "agent" },
        );
        return { ok: true, output: `已打开氛围白噪：${NOISE_LABELS[nt]}。` };
      }

      const rawId = typeof args.id === "string" ? args.id.trim() : "";
      const query = typeof args.query === "string" ? args.query.trim() : "";

      let targetTrack: MusicTrack | null = null;
      if (rawId) {
        if (!service.isKnownTrack(rawId)) {
          return {
            ok: false,
            output: `还不认识曲目 ID「${rawId}」，请先用 music_search 或 music_playlist 查看后再点播，避免编造曲目。`,
          };
        }
        targetTrack = await service.resolveTrack(rawId, service.getKnownTrack(rawId));
      } else if (query) {
        const found = await service.search(query, "all", 5);
        if (found.length === 0) {
          return { ok: false, output: `没有搜到「${query}」，换个关键词试试？` };
        }
        targetTrack = await service.resolveTrack(found[0]!.id, found[0]!);
      } else {
        const cur = service.getState();
        if (cur.currentTrack) {
          const next = await service.updateState(
            { soundTrackMode: "music", isPlaying: true, ...(reason ? { reason } : {}) },
            { emitter: "agent" },
          );
          return {
            ok: true,
            output: `开始播放：${next.currentTrack?.artist} - 《${next.currentTrack?.title}》`,
          };
        }
        return { ok: false, output: "请传入 id、query 或 noise_track。" };
      }

      const cur = service.getState();
      const nextQueue = cur.queue.some((t) => t.id === targetTrack!.id)
        ? cur.queue
        : [targetTrack, ...cur.queue].slice(0, 100);
      await service.updateState(
        {
          soundTrackMode: "music",
          currentTrack: targetTrack,
          queue: nextQueue,
          isPlaying: true,
          positionSec: 0,
          durationSec: targetTrack.durationSec ?? 0,
          reason: reason ?? null,
        },
        { emitter: "agent" },
      );
      return {
        ok: true,
        output: `已放上唱片：${targetTrack.artist} - 《${targetTrack.title}》${reason ? `（${reason}）` : ""}`,
      };
    },
  });

  registry.register({
    name: "music_playlist",
    tier: 3,
    security: "auto",
    description:
      "查看歌单列表、翻看歌单曲目、向我的歌单加歌，或查看每日推荐与私人漫游 FM。",
    tags: ["music", "playlist", "recommend", "fm", "歌单", "推荐", "音乐"],
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "view", "add", "recommend", "fm"],
          description: "list 列出歌单；view 看曲目；add 加进网易云歌单；recommend 每日推荐；fm 私人漫游",
        },
        playlist_id: { type: "string", description: "歌单 ID（view / add 时必填）" },
        track_id: { type: "string", description: "要添加的曲目 ID（add 时必填）" },
      },
      required: ["action"],
    },
    execute: async (args) => {
      const action = typeof args.action === "string" ? args.action : "list";
      if (action === "list") {
        const pls = await service.listPlaylists();
        if (pls.length === 0) return { ok: true, output: "当前还没有可用的本地或在线歌单。" };
        return {
          ok: true,
          output: pls
            .map((p) => `- [${p.id}] ${p.name}（${p.trackCount} 首${p.isMine ? " · 可编辑" : ""}）`)
            .join("\n"),
        };
      }
      if (action === "view") {
        const pid = typeof args.playlist_id === "string" ? args.playlist_id.trim() : "";
        if (!pid) return { ok: false, output: "请提供 playlist_id。" };
        const tracks = await service.getPlaylistTracks(pid, 30);
        if (tracks.length === 0) return { ok: true, output: "这个歌单里还没有歌曲。" };
        return {
          ok: true,
          output: tracks
            .map((t, i) => `${i + 1}. [${t.id}] ${t.artist} - 《${t.title}》`)
            .join("\n"),
        };
      }
      if (action === "recommend" || action === "fm") {
        const tracks =
          action === "fm" ? await service.getPersonalFM() : await service.getRecommendations(15);
        if (tracks.length === 0) return { ok: true, output: "暂时没有拉取到推荐歌曲。" };
        return {
          ok: true,
          output: tracks
            .map((t, i) => `${i + 1}. [${t.id}] ${t.artist} - 《${t.title}》`)
            .join("\n"),
        };
      }
      if (action === "add") {
        const pid = typeof args.playlist_id === "string" ? args.playlist_id.trim() : "";
        const tid = typeof args.track_id === "string" ? args.track_id.trim() : "";
        if (!pid || !tid) return { ok: false, output: "请提供 playlist_id 和 track_id。" };
        if (!service.isKnownTrack(tid)) {
          return {
            ok: false,
            output: `还不认识曲目 ID「${tid}」，请先用 music_search 搜到后再加进歌单。`,
          };
        }
        const ok = await service.netease.modifyPlaylistTrack(pid, tid, "add");
        return {
          ok,
          output: ok ? `已把 [${tid}] 加入歌单 [${pid}]。` : "添加到歌单未成功，请确认歌单是否为本人创建。",
        };
      }
      return { ok: false, output: `不支持的动作 ${action}` };
    },
  });

  registry.register({
    name: "music_comments",
    tier: 3,
    security: "auto",
    description: "查看当前播放或指定网易云歌曲/播客节目的乐评（支持最热/推荐/最新排序）。",
    tags: ["music", "comments", "乐评", "热评", "评论", "音乐"],
    parameters: {
      type: "object",
      properties: {
        track_id: { type: "string", description: "曲目或播客单集 ID（省略则默认查看当前播放歌曲）" },
        resource_type: {
          type: "string",
          enum: ["song", "program"],
          description: "资源类型：song（歌曲，默认）或 program（播客单集）",
        },
        sort: {
          type: "string",
          enum: ["hot", "recommend", "latest"],
          description: "排序方式：hot（最热，默认）/ recommend（推荐）/ latest（最新）",
        },
        limit: { type: "integer", description: "条数（1..15，默认 5）" },
      },
    },
    execute: async (args) => {
      const tid =
        typeof args.track_id === "string" && args.track_id.trim()
          ? args.track_id.trim()
          : service.getState().currentTrack?.id ?? "";
      if (!tid) return { ok: false, output: "当前没有正在播放的歌曲，请传入 track_id。" };
      if (tid.startsWith("local:")) {
        return { ok: true, output: "本地曲库音频没有在线乐评。" };
      }
      const resourceType: MusicCommentResourceType =
        args.resource_type === "program" || tid.startsWith("netease_dj:") ? "program" : "song";
      const sort: MusicCommentSort =
        args.sort === "recommend" || args.sort === "latest" ? args.sort : "hot";
      const limit =
        typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(15, Math.floor(args.limit)))
          : 5;
      const page = await service.getCommentsV2({
        id: tid,
        resourceType,
        sort,
        pageNo: 1,
        pageSize: limit,
      });
      if (page.comments.length === 0) {
        return {
          ok: true,
          output:
            resourceType === "program"
              ? "这期播客暂时没有拉取到评论。"
              : "这首歌暂时没有拉取到评论。",
        };
      }
      const lines = page.comments.map(
        (c, idx) =>
          `${idx + 1}. ${c.userName}（👍${c.likedCount}${c.timeStr ? ` · ${c.timeStr}` : ""}）：${c.content}`,
      );
      return {
        ok: true,
        output: `共 ${page.totalCount} 条评论（当前展示 ${lines.length} 条）：\n${lines.join("\n")}`,
      };
    },
  });
}
