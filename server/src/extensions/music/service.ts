import type { Database } from "bun:sqlite";
import type { Clock } from "../../core/clock.ts";
import {
  mergeMusicConfig,
  type MusicConfig,
  type NeteaseAudioQuality,
  type PsyberConfig,
} from "../../core/config.ts";
import type { MusicHandoverCardRecord, ToolRegistry } from "../../tools/registry.ts";
import { LocalMusicProvider, type LocalTrackFile } from "./local_provider.ts";
import { getLyricWindow } from "./lyrics.ts";
import {
  NeteaseMusicProvider,
  podcastProgramToTrack,
  type NcmApiClient,
} from "./netease_provider.ts";
import {
  DefaultPodcastTranscriber,
  type PodcastTranscriber,
} from "./podcast_transcriber.ts";
import {
  ResidentMusicStore,
  sanitizeCoverUrl,
  truncateCodePoints,
} from "./resident_store.ts";
import {
  MusicError,
  type MusicCommentFloorPage,
  type MusicCommentItem,
  type MusicCommentResourceType,
  type MusicCommentSort,
  type MusicCommentsPage,
  type MusicHandoverAction,
  type MusicHandoverItem,
  type MusicHandoverStatus,
  type MusicNoiseTrack,
  type MusicPlayDelivery,
  type MusicPlayMode,
  type MusicPlaybackState,
  type MusicPlaylistSummary,
  type MusicPlaylistTracksPage,
  type MusicPodcastProgressItem,
  type MusicRecentSongItem,
  type MusicResourceType,
  type MusicSoundTrackMode,
  type MusicTrack,
  type NeteaseAuthStatus,
  type PodcastProgramItem,
  type PodcastProgramsPage,
  type PodcastRadioSummary,
  type PodcastRecentItem,
  type PodcastTranscriptStatus,
  type ResidentPlaybackState,
  type SimilarTrackDiscoveryItem,
  type SimilarTrackSeedSummary,
  type SimilarTracksDiscoveryResult,
  type WildPlaylistDiscoveryItem,
  type WildPlaylistDiscoveryResult,
} from "./types.ts";
import type {
  NeteaseAlbumDetail,
  NeteaseAlbumSummary,
  NeteasePlaylistDetail,
} from "./netease_provider.ts";

const CURSOR_MUSIC_STATE = "music:state";
const CURSOR_MUSIC_RESIDENT_STATE = "music:resident_state";
/** 正在播放曲目时客户端每 5 秒上报一次进度，超过 10 分钟未刷新视作失联/已停，避免僵尸注入 */
const MUSIC_TRACK_PLAYING_STALE_MS = 10 * 60_000;
/** 白噪音无 5 秒进度上报，单次上限 2 小时防遗忘常驻 */
const MUSIC_NOISE_PLAYING_STALE_MS = 2 * 3600_000;
/** Psyber 独自在听态额外留存缓冲（单曲时长 + 5 分钟后自动回落 idle） */
const RESIDENT_PLAYBACK_TAIL_BUFFER_MS = 5 * 60_000;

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
  db?: Database;
  clock: Clock;
  cursors: MusicCursorStorage;
  getConfig: () => PsyberConfig;
  ncmClient?: NcmApiClient;
  logger?: import("../../core/logger.ts").RuntimeLogger;
  telemetry?: import("../../core/telemetry.ts").TelemetryStore;
  transcriber?: PodcastTranscriber;
  onStateBroadcast?: (
    state: MusicPlaybackState,
    prev: MusicPlaybackState,
    meta?: { queueOnly?: boolean },
  ) => void;
  onResidentStateBroadcast?: (playback: ResidentPlaybackState, reason?: string) => void;
  onHandoverEvent?: (payload: {
    handover: MusicHandoverItem;
    pendingCount: number;
    action?: "created" | MusicHandoverAction;
  }) => void;
  onPerceptionSync?: (state: MusicPlaybackState, prev: MusicPlaybackState) => Promise<void> | void;
  /** 用户在「一起听」下的轻量操作锚点回调（仅 user 操作触发，Psyber 自身工具调用不留锚点） */
  onUserListenTogetherAnchor?: (info: {
    kind: "music.listen_together" | "music.relay_queued";
    content: string;
    metadata?: Record<string, unknown>;
  }) => void;
}

function defaultResidentState(): ResidentPlaybackState {
  return {
    status: "idle",
    track: null,
    startedAt: null,
    expiresAt: null,
    note: null,
  };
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
    listenTogether: false,
    listenTogetherSince: null,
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

/**
 * 网易云单曲/播客等外链签名直链有短时效（约 20–30 分钟过期），
 * 不可在队列或 knownTracks 缓存里被跨时段复用；本地曲库 `/api/v1/music/local/` 不会过期。
 */
function isEphemeralStreamTrack(track: MusicTrack): boolean {
  if (track.source === "local" || track.id.startsWith("local:")) return false;
  if (track.streamUrl?.startsWith("/api/v1/music/local/")) return false;
  return true;
}

function stripEphemeralStreamUrl(track: MusicTrack): MusicTrack {
  if (!track.streamUrl || !isEphemeralStreamTrack(track)) return track;
  const { streamUrl: _dropped, ...rest } = track;
  return rest;
}

function escapeMusicTagText(raw: string): string {
  return raw
    .replace(/\r?\n+/g, " ")
    // 防止歌名/歌手/附言包含尖括号标签提前截断 <music> 或外层信封块
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .trim();
}

function formatClockTime(sec: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function sanitizeTrack(raw: unknown): MusicTrack | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim().slice(0, 128) : "";
  const title = typeof r.title === "string" ? truncateCodePoints(r.title.trim(), 160) : "";
  if (!id || !title) return null;
  const source = typeof r.source === "string" && r.source.trim() ? r.source.trim().slice(0, 32) : "local";
  const artist =
    typeof r.artist === "string" && r.artist.trim() ? truncateCodePoints(r.artist.trim(), 120) : "未知歌手";
  const album =
    typeof r.album === "string" && r.album.trim() ? truncateCodePoints(r.album.trim(), 120) : undefined;
  const coverUrl = sanitizeCoverUrl(r.coverUrl);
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
  const resourceType: MusicResourceType | undefined =
    r.resourceType === "program"
      ? "program"
      : r.resourceType === "song"
        ? "song"
        : id.startsWith("netease_dj:") || id.startsWith("rss_ep:")
          ? "program"
          : undefined;
  const radioId =
    typeof r.radioId === "string" && r.radioId.trim()
      ? r.radioId.trim().slice(0, 128)
      : undefined;
  const mainTrackId =
    typeof r.mainTrackId === "string" && r.mainTrackId.trim()
      ? r.mainTrackId.trim().slice(0, 128)
      : undefined;
  const description =
    typeof r.description === "string" && r.description.trim()
      ? truncateCodePoints(r.description.trim(), 4000)
      : undefined;
  const isTrial = typeof r.isTrial === "boolean" ? r.isTrial : undefined;
  const requiresVip = typeof r.requiresVip === "boolean" ? r.requiresVip : undefined;
  const addedBy = r.addedBy === "user" || r.addedBy === "resident" ? r.addedBy : undefined;
  const addedNote =
    typeof r.addedNote === "string" && r.addedNote.trim()
      ? truncateCodePoints(r.addedNote.trim(), 120)
      : undefined;
  const addedAt =
    typeof r.addedAt === "number" && Number.isFinite(r.addedAt) ? r.addedAt : undefined;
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
    ...(resourceType ? { resourceType } : {}),
    ...(radioId ? { radioId } : {}),
    ...(mainTrackId ? { mainTrackId } : {}),
    ...(description ? { description } : {}),
    ...(isTrial !== undefined ? { isTrial } : {}),
    ...(requiresVip !== undefined ? { requiresVip } : {}),
    ...(addedBy ? { addedBy } : {}),
    ...(addedNote ? { addedNote } : {}),
    ...(addedAt !== undefined ? { addedAt } : {}),
  };
}

function mergeTrackMeta(existing: MusicTrack | undefined, incoming: MusicTrack): MusicTrack {
  if (!existing || existing.id !== incoming.id) return incoming;
  return {
    ...existing,
    ...incoming,
    album: incoming.album ?? existing.album,
    durationSec: incoming.durationSec ?? existing.durationSec,
    coverUrl: incoming.coverUrl ?? existing.coverUrl,
    streamUrl: incoming.streamUrl ?? existing.streamUrl,
    lrcText: incoming.lrcText ?? existing.lrcText,
    tlyricText: incoming.tlyricText ?? existing.tlyricText,
    resourceType: incoming.resourceType ?? existing.resourceType,
    radioId: incoming.radioId ?? existing.radioId,
    mainTrackId: incoming.mainTrackId ?? existing.mainTrackId,
    description: incoming.description ?? existing.description,
    isTrial: incoming.isTrial ?? existing.isTrial,
    requiresVip: incoming.requiresVip ?? existing.requiresVip,
    addedBy: incoming.addedBy ?? existing.addedBy,
    addedNote: incoming.addedNote ?? existing.addedNote,
    addedAt: incoming.addedAt ?? existing.addedAt,
  };
}

function isMaterialStateChange(prev: MusicPlaybackState, next: MusicPlaybackState): boolean {
  if (next.emitter === "agent") return true;
  if (prev.isPlaying !== next.isPlaying) return true;
  if (prev.listenTogether !== next.listenTogether) return true;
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
  readonly resident: ResidentMusicStore | null;
  readonly transcriber: PodcastTranscriber | null;
  private state: MusicPlaybackState;
  private residentState: ResidentPlaybackState;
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
      logger: deps.logger,
      telemetry: deps.telemetry,
    });
    this.resident = deps.db ? new ResidentMusicStore(deps.db, deps.clock) : null;
    this.transcriber =
      deps.transcriber ?? (this.resident ? new DefaultPodcastTranscriber(this.resident) : null);
    this.state = this.loadState();
    this.residentState = this.loadResidentState();
    if (this.state.currentTrack) {
      this.knownTracks.set(this.state.currentTrack.id, this.state.currentTrack);
    }
    if (this.residentState.track) {
      this.knownTracks.set(this.residentState.track.id, this.residentState.track);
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
        listenTogether: Boolean(parsed.listenTogether),
        listenTogetherSince:
          typeof parsed.listenTogetherSince === "number" && Number.isFinite(parsed.listenTogetherSince)
            ? parsed.listenTogetherSince
            : null,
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

  private loadResidentState(): ResidentPlaybackState {
    const raw = this.deps.cursors.getCursor(CURSOR_MUSIC_RESIDENT_STATE);
    if (!raw) return defaultResidentState();
    try {
      const parsed = JSON.parse(raw) as Partial<ResidentPlaybackState>;
      const track = sanitizeTrack(parsed.track);
      const startedAt =
        typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt)
          ? parsed.startedAt
          : null;
      const expiresAt =
        typeof parsed.expiresAt === "number" && Number.isFinite(parsed.expiresAt)
          ? parsed.expiresAt
          : null;
      const status = parsed.status === "listening" && track ? "listening" : "idle";
      const note =
        typeof parsed.note === "string" && parsed.note.trim()
          ? truncateCodePoints(parsed.note.trim(), 200)
          : null;
      return { status, track, startedAt, expiresAt, note };
    } catch {
      return defaultResidentState();
    }
  }

  private persistResidentState(): void {
    this.deps.cursors.setCursor(CURSOR_MUSIC_RESIDENT_STATE, JSON.stringify(this.residentState));
  }

  getResidentPlaybackState(): ResidentPlaybackState {
    const cur = this.residentState;
    const nowMs = this.deps.clock.now();
    const expired =
      cur.status === "listening" && cur.expiresAt !== null && nowMs > cur.expiresAt;
    return {
      status: expired || !cur.track ? "idle" : cur.status,
      track: cur.track ? { ...cur.track } : null,
      startedAt: cur.startedAt,
      expiresAt: cur.expiresAt,
      note: cur.note,
    };
  }

  setResidentPlaybackState(track: MusicTrack, note?: string | null): ResidentPlaybackState {
    const nowMs = this.deps.clock.now();
    const safeTrack = sanitizeTrack(track) ?? track;
    const durMs = Math.max(60, safeTrack.durationSec ?? 240) * 1000;
    const cleanNote =
      typeof note === "string" && note.trim() ? truncateCodePoints(note.trim(), 200) : null;
    this.residentState = {
      status: "listening",
      track: safeTrack,
      startedAt: nowMs,
      expiresAt: nowMs + durMs + RESIDENT_PLAYBACK_TAIL_BUFFER_MS,
      note: cleanNote,
    };
    this.knownTracks.set(safeTrack.id, mergeTrackMeta(this.knownTracks.get(safeTrack.id), safeTrack));
    this.persistResidentState();
    const snapshot = this.getResidentPlaybackState();
    this.deps.onResidentStateBroadcast?.(snapshot, "playback");
    return snapshot;
  }

  notifyResidentLibraryChanged(reason: string): void {
    this.deps.onResidentStateBroadcast?.(this.getResidentPlaybackState(), reason);
  }

  recordResidentListen(
    track: MusicTrack,
    opts?: { note?: string; recordHistory?: boolean },
  ): ResidentPlaybackState {
    const snapshot = this.setResidentPlaybackState(track, opts?.note);
    if (opts?.recordHistory !== false && this.resident) {
      try {
        this.resident.recordHistory({
          trackId: track.id,
          resourceType: track.resourceType,
          title: track.title,
          artist: track.artist,
          coverUrl: track.coverUrl,
          durationSec: track.durationSec,
          note: opts?.note,
        });
      } catch {
        // 历史记账失败不阻断听歌主流程
      }
    }
    return snapshot;
  }

  getResidentOverview(): {
    playback: ResidentPlaybackState;
    stats: {
      likesCount: number;
      playlistsCount: number;
      podcastsCount: number;
      historyCount: number;
    };
  } {
    this.assertEnabled();
    return {
      playback: this.getResidentPlaybackState(),
      stats: this.resident
        ? this.resident.getStats()
        : { likesCount: 0, playlistsCount: 0, podcastsCount: 0, historyCount: 0 },
    };
  }

  requireResidentStore(): ResidentMusicStore {
    this.assertEnabled();
    if (!this.resident) {
      throw new MusicError("RESIDENT_STORE_UNAVAILABLE", "本地音乐存储未初始化", 500);
    }
    return this.resident;
  }

  handOverTrack(track: MusicTrack, note?: string): MusicHandoverItem {
    const store = this.requireResidentStore();
    const mergedTrack = stripEphemeralStreamUrl(mergeTrackMeta(this.knownTracks.get(track.id), track));
    this.knownTracks.set(mergedTrack.id, mergedTrack);
    const handover = store.createHandover({
      track: mergedTrack,
      resourceType: mergedTrack.resourceType,
      mainTrackId: mergedTrack.mainTrackId,
      note,
    });
    const pendingCount = store.countPendingHandovers();
    this.deps.onHandoverEvent?.({
      handover,
      pendingCount,
      action: "created",
    });
    return handover;
  }

  listHandovers(opts?: {
    status?: MusicHandoverStatus | "all";
    limit?: number;
  }): { handovers: MusicHandoverItem[]; pendingCount: number } {
    const store = this.requireResidentStore();
    return {
      handovers: store.listHandovers(opts),
      pendingCount: store.countPendingHandovers(),
    };
  }

  countPendingHandovers(): number {
    if (!this.getMusicConfig().enabled || !this.resident) return 0;
    return this.resident.countPendingHandovers();
  }

  actOnHandover(
    id: string,
    action: MusicHandoverAction,
  ): { handover: MusicHandoverItem; pendingCount: number } {
    const store = this.requireResidentStore();
    const updated = store.actOnHandover(id, action);
    if (!updated) {
      throw new MusicError("HANDOVER_NOT_FOUND", `找不到递歌记录 ${id}`, 404);
    }
    const pendingCount = store.countPendingHandovers();
    this.deps.onHandoverEvent?.({
      handover: updated,
      pendingCount,
      action,
    });
    return { handover: updated, pendingCount };
  }

  rememberTracks(tracks: MusicTrack[]): void {
    for (const t of tracks) {
      this.knownTracks.set(t.id, mergeTrackMeta(this.knownTracks.get(t.id), t));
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
      listenTogether?: boolean;
      reason?: string | null;
      action?: "next" | "prev";
    },
    opts: { emitter: "client" | "agent"; broadcastMeta?: { queueOnly?: boolean } },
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
    const nextListenTogether =
      patch.listenTogether !== undefined ? Boolean(patch.listenTogether) : prev.listenTogether;
    const nextListenTogetherSince = nextListenTogether
      ? prev.listenTogether
        ? (prev.listenTogetherSince ?? nowMs)
        : nowMs
      : null;
    const explicitReason =
      patch.reason !== undefined
        ? typeof patch.reason === "string" && patch.reason.trim()
          ? truncateCodePoints(patch.reason.trim(), 200)
          : null
        : undefined;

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

    if (nextMode === "silent") {
      nextPlaying = false;
      if (patch.currentTrack === undefined) {
        nextTrack = null;
        nextPosition = 0;
        nextDuration = 0;
      }
    }

    // 修复推荐语粘滞 bug：换歌、切模式或换白噪音场景时自动清掉上一首的 reason，
    // 若新播曲目自带接力附言（addedNote）则自动承接；同首歌的暂停/续播/进度同步则保留原 reason。
    const trackChanged = (nextTrack?.id ?? null) !== (prev.currentTrack?.id ?? null);
    const modeChanged = nextMode !== prev.soundTrackMode;
    const noiseChanged = nextMode === "noise" && nextNoise !== prev.activeNoiseTrack;
    let finalReason: string | null;
    if (explicitReason !== undefined) {
      finalReason = explicitReason;
    } else if (nextMode === "silent") {
      finalReason = null;
    } else if (trackChanged || modeChanged || noiseChanged) {
      finalReason = nextMode === "music" && nextTrack?.addedNote ? nextTrack.addedNote : null;
    } else {
      finalReason = prev.reason;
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
      listenTogether: nextListenTogether,
      listenTogetherSince: nextListenTogetherSince,
      reason: finalReason,
      emitter: opts.emitter,
      updatedAt: nowMs,
    };

    this.state = next;
    this.persistState();

    if (opts.emitter === "client" && prev.listenTogether !== next.listenTogether) {
      this.deps.onUserListenTogetherAnchor?.({
        kind: "music.listen_together",
        content: next.listenTogether ? "打开了唱片机「一起听」" : "关闭了唱片机「一起听」",
        metadata: {
          listenTogether: next.listenTogether,
          ...(next.currentTrack
            ? {
                trackId: next.currentTrack.id,
                trackTitle: next.currentTrack.title,
                artist: next.currentTrack.artist,
              }
            : {}),
        },
      });
    }

    if (isMaterialStateChange(prev, next)) {
      this.deps.onStateBroadcast?.(this.getState(), prev, opts.broadcastMeta);
      if (this.deps.onPerceptionSync) {
        await this.deps.onPerceptionSync(this.getState(), prev);
      }
    }

    return this.getState();
  }

  /**
   * 共享接力队列「悄悄插播到下一首」（Spec 13 Phase 4）：
   * - 当前正在播音乐时，不打断播放，将曲目插到 currentTrack 紧邻的下一位；
   * - 当前没有在播音乐时，直接解析并开始播放；
   * - 仅用户端在「一起听」开启时的插播操作写入轻量 <turn_event> 锚点，Psyber 自身调用不写锚点。
   */
  async enqueueNextTrack(
    track: MusicTrack,
    opts: { actor: "user" | "resident"; note?: string },
  ): Promise<MusicPlaybackState> {
    this.assertEnabled();
    const nowMs = this.deps.clock.now();
    const cleanNote = opts.note?.trim() ? truncateCodePoints(opts.note.trim(), 120) : undefined;
    const baseTrack = sanitizeTrack(track);
    if (!baseTrack) {
      throw new MusicError("INVALID_TRACK", "曲目信息不完整或格式无效", 400);
    }
    // 剥离过期的外链签名 streamUrl，避免把 Psyber 先前独自听歌或旧缓存里的失效直链带入接力队列/直接起播
    const mergedBase = stripEphemeralStreamUrl(
      mergeTrackMeta(this.knownTracks.get(baseTrack.id), baseTrack),
    );
    const enriched: MusicTrack = {
      ...mergedBase,
      addedBy: opts.actor,
      addedAt: nowMs,
    };
    if (cleanNote) {
      enriched.addedNote = cleanNote;
    } else {
      // 用户或 Psyber 重新排入该曲且未附备注时，绝不沿用上一轮点歌人的旧附言
      delete enriched.addedNote;
    }
    this.knownTracks.set(enriched.id, enriched);

    const cur = this.getState();
    const emitter: "client" | "agent" = opts.actor === "resident" ? "agent" : "client";

    if (!cur.currentTrack || cur.soundTrackMode !== "music") {
      const resolved = isEphemeralStreamTrack(enriched)
        ? await this.resolveTrack(enriched.id, enriched)
        : enriched.streamUrl
          ? enriched
          : await this.resolveTrack(enriched.id, enriched);
      const finalTrack: MusicTrack = {
        ...resolved,
        addedBy: opts.actor,
        addedAt: nowMs,
      };
      if (cleanNote) {
        finalTrack.addedNote = cleanNote;
      } else {
        delete finalTrack.addedNote;
      }
      const nextQueue = [finalTrack, ...cur.queue.filter((t) => t.id !== finalTrack.id)].slice(0, 100);
      const nextState = await this.updateState(
        {
          soundTrackMode: "music",
          currentTrack: finalTrack,
          queue: nextQueue,
          isPlaying: true,
          positionSec: 0,
          durationSec: finalTrack.durationSec ?? 0,
          reason: cleanNote ?? null,
        },
        { emitter },
      );
      if (opts.actor === "user" && nextState.listenTogether) {
        this.deps.onUserListenTogetherAnchor?.({
          kind: "music.relay_queued",
          content: `往一起听队列排了 ${finalTrack.artist}《${finalTrack.title}》`,
          metadata: {
            trackId: finalTrack.id,
            trackTitle: finalTrack.title,
            artist: finalTrack.artist,
            ...(cleanNote ? { note: cleanNote } : {}),
          },
        });
      }
      return nextState;
    }

    const curId = cur.currentTrack.id;
    const baseQueue = cur.queue.some((t) => t.id === curId) ? [...cur.queue] : [cur.currentTrack, ...cur.queue];
    const withoutDup = baseQueue.filter((t, idx) => t.id !== enriched.id || (t.id === curId && idx === baseQueue.findIndex((x) => x.id === curId)));
    const curIdx = withoutDup.findIndex((t) => t.id === curId);
    const insertIdx = curIdx >= 0 ? curIdx + 1 : 0;
    withoutDup.splice(insertIdx, 0, enriched);
    const nextQueue = withoutDup.slice(0, 100);

    const nextState = await this.updateState(
      { queue: nextQueue },
      {
        emitter,
        // 标记为纯队列插入，客户端仅更新 queue，避免打断缓冲、误唤醒副设备或回拽进度
        ...(opts.actor === "resident" ? { broadcastMeta: { queueOnly: true } } : {}),
      },
    );
    if (opts.actor === "user" && nextState.listenTogether) {
      this.deps.onUserListenTogetherAnchor?.({
        kind: "music.relay_queued",
        content: `往一起听队列下一首排了 ${enriched.artist}《${enriched.title}》`,
        metadata: {
          trackId: enriched.id,
          trackTitle: enriched.title,
          artist: enriched.artist,
          ...(cleanNote ? { note: cleanNote } : {}),
        },
      });
    }
    return nextState;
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

    if (clean.startsWith("netease_dj:")) {
      const program = await this.netease.resolvePodcastProgram(clean, {
        mainTrackId: hint?.mainTrackId,
      });
      if (!program) {
        throw new MusicError("TRACK_NOT_FOUND", `未找到播客单集 ${clean}`, 404);
      }
      const merged = mergeTrackMeta(hint ?? undefined, podcastProgramToTrack(program));
      this.knownTracks.set(merged.id, merged);
      return merged;
    }

    if (clean.startsWith("rss_ep:") || clean.startsWith("rss:")) {
      throw new MusicError(
        "UNSUPPORTED_SOURCE",
        "RSS 外链播客音源播放将在下一阶段接入",
        400,
      );
    }

    const normalizedNeteaseId = clean.startsWith("netease:") ? clean : `netease:${clean}`;
    const resolved = await this.netease.resolveTrack(normalizedNeteaseId, hint);
    if (!resolved) {
      throw new MusicError("TRACK_NOT_FOUND", `未找到曲目 ${clean}`, 404);
    }
    // 保留队列中的接力元数据（点歌人 / 附言 / 时间），同时确保新解析的音频直链与歌词始终优先
    const merged: MusicTrack = {
      ...(hint?.addedBy ? { addedBy: hint.addedBy } : {}),
      ...(hint?.addedNote ? { addedNote: hint.addedNote } : {}),
      ...(hint?.addedAt !== undefined ? { addedAt: hint.addedAt } : {}),
      ...resolved,
    };
    this.knownTracks.set(merged.id, merged);
    return merged;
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

  async getPersonalFM(opts?: { excludeIds?: Iterable<string> }): Promise<MusicTrack[]> {
    this.assertEnabled();
    const tracks = await this.netease.getPersonalFM(opts);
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

  // ==================== Spec 13 Phase 3：网易云播客 + 离线转写 ====================

  async getSubscribedPodcasts(limit = 50, offset = 0): Promise<PodcastRadioSummary[]> {
    this.assertEnabled();
    return this.netease.getSubscribedPodcasts(limit, offset);
  }

  async subscribePodcast(radioId: string, subscribe: boolean): Promise<boolean> {
    this.assertEnabled();
    return this.netease.subscribePodcast(radioId, subscribe);
  }

  async getRecommendPodcasts(limit = 12): Promise<PodcastRadioSummary[]> {
    this.assertEnabled();
    return this.netease.getRecommendPodcasts(limit);
  }

  async getRecentPodcasts(limit = 30): Promise<PodcastRecentItem[]> {
    this.assertEnabled();
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const remoteItems = await this.netease.getRecentPodcasts(safeLimit);
    const localProgress = this.resident ? this.resident.listPodcastProgress("user", safeLimit) : [];
    const progressByProgram = new Map<string, MusicPodcastProgressItem>();
    for (const p of localProgress) {
      progressByProgram.set(p.programId, p);
    }

    const merged: PodcastRecentItem[] = [];
    const seenPrograms = new Set<string>();

    for (const item of remoteItems) {
      if (item.programId) {
        seenPrograms.add(item.programId);
        const prog = progressByProgram.get(item.programId);
        if (prog) {
          merged.push({
            ...item,
            durationSec: item.durationSec > 0 ? item.durationSec : prog.durationSec,
            positionSec: prog.positionSec,
            completed: prog.completed,
            playedAt: Math.max(item.playedAt, prog.updatedAt),
          });
          continue;
        }
      }
      merged.push(item);
    }

    for (const prog of localProgress) {
      if (seenPrograms.has(prog.programId)) continue;
      const known = this.getKnownTrack(prog.programId);
      merged.push({
        programId: prog.programId,
        radioId: prog.radioId || known?.radioId || "",
        title: known?.title || prog.programId,
        radioTitle: known?.album || "",
        host: known?.artist || "主播",
        ...(known?.coverUrl ? { coverUrl: known.coverUrl } : {}),
        durationSec: prog.durationSec > 0 ? prog.durationSec : (known?.durationSec ?? 0),
        ...(known?.mainTrackId ? { mainTrackId: known.mainTrackId } : {}),
        playedAt: prog.updatedAt,
        positionSec: prog.positionSec,
        completed: prog.completed,
      });
    }

    merged.sort((a, b) => b.playedAt - a.playedAt);
    const sliced = merged.slice(0, safeLimit);
    this.rememberTracks(
      sliced
        .filter((i) => i.programId)
        .map((i) => ({
          id: i.programId,
          source: i.programId.startsWith("netease_dj:") ? "netease_dj" : "rss",
          title: i.title,
          artist: i.host || i.radioTitle || "播客",
          ...(i.radioTitle ? { album: i.radioTitle } : {}),
          ...(i.coverUrl ? { coverUrl: i.coverUrl } : {}),
          ...(i.durationSec > 0 ? { durationSec: i.durationSec } : {}),
          resourceType: "program" as const,
          ...(i.radioId ? { radioId: i.radioId } : {}),
          ...(i.mainTrackId ? { mainTrackId: i.mainTrackId } : {}),
        })),
    );
    return sliced;
  }

  async searchPodcasts(query: string, limit = 15): Promise<PodcastRadioSummary[]> {
    this.assertEnabled();
    return this.netease.searchPodcasts(query, limit);
  }

  async searchVoices(query: string, limit = 15): Promise<PodcastProgramItem[]> {
    this.assertEnabled();
    const items = await this.netease.searchVoices(query, limit);
    this.rememberTracks(items.map(podcastProgramToTrack));
    return items;
  }

  async getPodcastDetail(radioId: string): Promise<PodcastRadioSummary | null> {
    this.assertEnabled();
    return this.netease.getPodcastDetail(radioId);
  }

  async getPodcastPrograms(
    radioId: string,
    opts?: { limit?: number; offset?: number; asc?: boolean },
  ): Promise<PodcastProgramsPage> {
    this.assertEnabled();
    const page = await this.netease.getPodcastPrograms(radioId, opts);
    this.rememberTracks(page.programs.map(podcastProgramToTrack));
    if (!this.resident || page.programs.length === 0) {
      return page;
    }
    const programIds = page.programs.map((p) => p.id);
    const { user: userMap, resident: residentMap } =
      this.resident.listPodcastProgressForPrograms(programIds);
    const historyMap = this.resident.listHistoryByTrackIds(programIds);
    const programs = page.programs.map((p) => {
      const userProgress = userMap.get(p.id);
      let residentProgress = residentMap.get(p.id);
      if (!residentProgress) {
        const hist = historyMap.get(p.id);
        if (hist) {
          residentProgress = {
            actor: "resident",
            programId: p.id,
            radioId: p.radioId,
            positionSec: p.durationSec,
            durationSec: p.durationSec,
            completed: true,
            ...(hist.note ? { note: hist.note } : {}),
            updatedAt: hist.listenedAt,
          };
        }
      }
      if (!userProgress && !residentProgress) return p;
      return {
        ...p,
        ...(userProgress ? { userProgress } : {}),
        ...(residentProgress ? { residentProgress } : {}),
      };
    });
    return {
      ...page,
      programs,
    };
  }

  async getPodcastProgramDetail(programId: string): Promise<PodcastProgramItem | null> {
    this.assertEnabled();
    const item = await this.netease.getPodcastProgramDetail(programId);
    if (item) {
      this.rememberTracks([podcastProgramToTrack(item)]);
    }
    return item;
  }

  getPodcastProgress(actor: "user" | "resident", programId: string): MusicPodcastProgressItem | null {
    const store = this.requireResidentStore();
    return store.getPodcastProgress(actor, programId);
  }

  listPodcastProgress(actor: "user" | "resident", limit = 50): MusicPodcastProgressItem[] {
    const store = this.requireResidentStore();
    return store.listPodcastProgress(actor, limit);
  }

  savePodcastProgress(input: {
    actor?: "user" | "resident";
    programId: string;
    radioId?: string;
    positionSec?: number;
    durationSec?: number;
    completed?: boolean;
    note?: string;
  }): MusicPodcastProgressItem {
    const store = this.requireResidentStore();
    return store.upsertPodcastProgress({
      actor: input.actor === "resident" ? "resident" : "user",
      programId: input.programId,
      radioId: input.radioId,
      positionSec: input.positionSec,
      durationSec: input.durationSec,
      completed: input.completed,
      note: input.note,
    });
  }

  private shuffleItems<T>(items: T[]): T[] {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = arr[i]!;
      arr[i] = arr[j]!;
      arr[j] = tmp;
    }
    return arr;
  }

  private collectResidentHeardTrackIds(): Set<string> {
    if (!this.resident) return new Set<string>();
    return this.resident.listAllHeardTrackIds();
  }

  private async pickDiscoverySeeds(opts: {
    owner: "user" | "resident";
    seedTrackId?: string;
    count: number;
  }): Promise<{
    seeds: SimilarTrackSeedSummary[];
    excludeIds: Set<string>;
    sourceLabel: string;
  }> {
    const excludeIds = this.collectResidentHeardTrackIds();
    const rawSeedId = opts.seedTrackId?.trim() ?? "";
    if (rawSeedId) {
      const normalized = rawSeedId.startsWith("netease:")
        ? rawSeedId
        : /^\d+$/.test(rawSeedId)
          ? `netease:${rawSeedId}`
          : rawSeedId;
      const known = this.getKnownTrack(normalized);
      let title = known?.title ?? normalized;
      let artist = known?.artist ?? "";
      if (!known && normalized.startsWith("netease:")) {
        try {
          const meta = await this.netease.getSongMetadata(normalized);
          if (meta) {
            title = meta.title;
            artist = meta.artist;
            this.rememberTracks([meta]);
          }
        } catch {
          // 仅缺元信息不阻断相似捞曲
        }
      }
      excludeIds.add(normalized);
      return {
        seeds: [{ trackId: normalized, title, artist }],
        excludeIds,
        sourceLabel: "指定种子曲目",
      };
    }

    const targetCount = Math.max(1, Math.min(5, opts.count));
    if (opts.owner === "resident") {
      if (this.resident) {
        const likes = this.resident
          .listLikes(100)
          .filter((item) => item.trackId.startsWith("netease:"));
        if (likes.length > 0) {
          const picked = this.shuffleItems(likes).slice(0, targetCount);
          return {
            seeds: picked.map((l) => ({ trackId: l.trackId, title: l.title, artist: l.artist })),
            excludeIds,
            sourceLabel: "你的红心列表",
          };
        }
        const hist = this.resident
          .listHistory(100)
          .filter((item) => item.trackId.startsWith("netease:"));
        if (hist.length > 0) {
          const uniqueHist = Array.from(new Map(hist.map((h) => [h.trackId, h])).values());
          const picked = this.shuffleItems(uniqueHist).slice(0, targetCount);
          return {
            seeds: picked.map((h) => ({ trackId: h.trackId, title: h.title, artist: h.artist })),
            excludeIds,
            sourceLabel: "你的最近收听",
          };
        }
      }
      const recs = (await this.getRecommendations(15)).filter((t) => t.id.startsWith("netease:"));
      const picked = this.shuffleItems(recs).slice(0, targetCount);
      for (const t of picked) excludeIds.add(t.id);
      return {
        seeds: picked.map((t) => ({ trackId: t.id, title: t.title, artist: t.artist })),
        excludeIds,
        sourceLabel: "网易云推荐池兜底",
      };
    }

    // owner === "user"
    try {
      const pls = await this.listPlaylists("netease");
      const fav = pls.find((p) => p.isFavorite);
      if (fav) {
        const favTracks = (await this.getPlaylistTracks(fav.id, 100)).filter((t) =>
          t.id.startsWith("netease:"),
        );
        if (favTracks.length > 0) {
          for (const t of favTracks) excludeIds.add(t.id);
          const picked = this.shuffleItems(favTracks).slice(0, targetCount);
          return {
            seeds: picked.map((t) => ({ trackId: t.id, title: t.title, artist: t.artist })),
            excludeIds,
            sourceLabel: "对方的红心歌单",
          };
        }
      }
    } catch {
      // 回落最近播放
    }
    try {
      const recent = (await this.getRecentSongs(50))
        .map((r) => r.track)
        .filter((t) => t.id.startsWith("netease:"));
      if (recent.length > 0) {
        for (const t of recent) excludeIds.add(t.id);
        const picked = this.shuffleItems(recent).slice(0, targetCount);
        return {
          seeds: picked.map((t) => ({ trackId: t.id, title: t.title, artist: t.artist })),
          excludeIds,
          sourceLabel: "对方的最近播放",
        };
      }
    } catch {
      // 回落每日推荐
    }
    const recs = (await this.getRecommendations(15)).filter((t) => t.id.startsWith("netease:"));
    const picked = this.shuffleItems(recs).slice(0, targetCount);
    for (const t of picked) excludeIds.add(t.id);
    return {
      seeds: picked.map((t) => ({ trackId: t.id, title: t.title, artist: t.artist })),
      excludeIds,
      sourceLabel: "网易云推荐池兜底",
    };
  }

  /** 唱片角盲抽：按红心/指定种子曲目捞取网易云相似新曲（自动过滤已红心/已听） */
  async discoverSimilarTracks(opts?: {
    owner?: "user" | "resident";
    seedTrackId?: string;
    limit?: number;
  }): Promise<SimilarTracksDiscoveryResult> {
    this.assertEnabled();
    const owner = opts?.owner === "user" ? "user" : "resident";
    const limit = Math.max(1, Math.min(20, Math.floor(opts?.limit ?? 10)));
    const { seeds, excludeIds, sourceLabel } = await this.pickDiscoverySeeds({
      owner,
      seedTrackId: opts?.seedTrackId,
      count: opts?.seedTrackId ? 1 : 3,
    });
    if (seeds.length === 0) {
      return { seeds: [], tracks: [], sourceLabel };
    }
    const settled = await Promise.allSettled(
      seeds.map((seed) => this.netease.getSimilarSongs(seed.trackId, 10)),
    );
    const byId = new Map<string, SimilarTrackDiscoveryItem>();
    let fulfilledCount = 0;
    let firstAuthError: MusicError | null = null;
    for (let i = 0; i < seeds.length; i++) {
      const res = settled[i];
      if (!res) continue;
      if (res.status === "rejected") {
        if (res.reason instanceof MusicError && res.reason.status === 401 && !firstAuthError) {
          firstAuthError = res.reason;
        }
        continue;
      }
      fulfilledCount++;
      const seedLabel = `《${seeds[i]!.title}》`;
      for (const track of res.value) {
        if (excludeIds.has(track.id)) continue;
        const existing = byId.get(track.id);
        if (existing) {
          if (!existing.fromSeeds.includes(seedLabel)) {
            existing.fromSeeds.push(seedLabel);
          }
        } else {
          byId.set(track.id, { track, fromSeeds: [seedLabel] });
        }
      }
    }
    if (fulfilledCount === 0 && firstAuthError) {
      throw firstAuthError;
    }
    const picked = this.shuffleItems(Array.from(byId.values())).slice(0, limit);
    this.rememberTracks(picked.map((item) => item.track));
    return {
      seeds,
      tracks: picked,
      sourceLabel,
    };
  }

  /** 唱片角盲抽：按红心种子相似歌单或按风格标签翻页抽野生歌单，可选顺手拆开一张 */
  async discoverWildPlaylists(opts?: {
    owner?: "user" | "resident";
    seedTrackId?: string;
    tag?: string;
    limit?: number;
    unpack?: boolean;
  }): Promise<WildPlaylistDiscoveryResult> {
    this.assertEnabled();
    const owner = opts?.owner === "user" ? "user" : "resident";
    const limit = Math.max(1, Math.min(12, Math.floor(opts?.limit ?? 6)));
    const cleanTag = opts?.tag?.trim() || undefined;
    const excludeIds = this.collectResidentHeardTrackIds();

    const byId = new Map<string, WildPlaylistDiscoveryItem>();
    let seeds: SimilarTrackSeedSummary[] = [];
    let mode: "seed_simi" | "tag_pool" = cleanTag ? "tag_pool" : "seed_simi";

    const fetchTopPool = async (cat: string): Promise<void> => {
      const offsets = [0, 20, 40, 60, 80];
      const randomOffset = offsets[Math.floor(Math.random() * offsets.length)] ?? 0;
      let pool = await this.netease.getTopPlaylists({
        cat,
        order: "hot",
        limit: 20,
        offset: randomOffset,
      });
      if (pool.length === 0 && randomOffset > 0) {
        pool = await this.netease.getTopPlaylists({
          cat,
          order: "hot",
          limit: 20,
          offset: 0,
        });
      }
      for (const pl of pool) {
        if (!byId.has(pl.id)) {
          byId.set(pl.id, pl);
        }
      }
    };

    if (cleanTag) {
      await fetchTopPool(cleanTag);
    } else {
      const seedPick = await this.pickDiscoverySeeds({
        owner,
        seedTrackId: opts?.seedTrackId,
        count: opts?.seedTrackId ? 1 : 2,
      });
      seeds = seedPick.seeds;
      if (seeds.length > 0) {
        const settled = await Promise.allSettled(
          seeds.map((seed) => this.netease.getSimilarPlaylists(seed.trackId, 10)),
        );
        let fulfilledCount = 0;
        let firstAuthError: MusicError | null = null;
        for (let i = 0; i < seeds.length; i++) {
          const res = settled[i];
          if (!res) continue;
          if (res.status === "rejected") {
            if (res.reason instanceof MusicError && res.reason.status === 401 && !firstAuthError) {
              firstAuthError = res.reason;
            }
            continue;
          }
          fulfilledCount++;
          const seedLabel = `《${seeds[i]!.title}》`;
          for (const pl of res.value) {
            if (!byId.has(pl.id)) {
              byId.set(pl.id, { ...pl, fromSeed: seedLabel });
            }
          }
        }
        if (fulfilledCount === 0 && firstAuthError) {
          throw firstAuthError;
        }
      }
      if (byId.size === 0) {
        mode = "tag_pool";
        await fetchTopPool("全部");
      }
    }

    const playlists = this.shuffleItems(Array.from(byId.values())).slice(0, limit);
    let unpacked: { playlist: WildPlaylistDiscoveryItem; tracks: MusicTrack[] } | undefined;
    if (opts?.unpack && playlists.length > 0) {
      // 跳过 trackCount 为 0 的空歌单，最多尝试 2 张非空歌单避免多余上游请求
      const candidates = playlists.filter((p) => p.trackCount > 0).slice(0, 2);
      for (const pickedPlaylist of candidates) {
        try {
          const rawTracks = await this.getPlaylistTracks(pickedPlaylist.id, 30);
          if (rawTracks.length === 0) continue;
          const fresh = rawTracks.filter((t) => !excludeIds.has(t.id));
          const candidateTracks = fresh.length > 0 ? fresh : rawTracks;
          const sample = this.shuffleItems(candidateTracks).slice(0, 10);
          this.rememberTracks(sample);
          unpacked = {
            playlist: pickedPlaylist,
            tracks: sample,
          };
          break;
        } catch {
          // 拆单失败尝试下一张，不影响返回歌单列表
        }
      }
    }

    return {
      mode,
      ...(cleanTag ? { tag: cleanTag } : {}),
      seeds,
      playlists,
      ...(unpacked ? { unpacked } : {}),
    };
  }

  private requireTranscriber(): PodcastTranscriber {
    this.assertEnabled();
    if (!this.transcriber) {
      throw new MusicError("TRANSCRIBER_UNAVAILABLE", "离线播客转写服务未初始化", 500);
    }
    return this.transcriber;
  }

  getPodcastTranscriptStatus(programId: string): PodcastTranscriptStatus {
    const transcriber = this.requireTranscriber();
    return transcriber.getStatus(programId);
  }

  startPodcastTranscription(
    programId: string,
    opts?: { language?: string; force?: boolean },
  ): PodcastTranscriptStatus {
    const transcriber = this.requireTranscriber();
    const cleanId = programId.trim();
    const hint = this.getKnownTrack(cleanId);
    return transcriber.startTranscription({
      programId: cleanId,
      language: opts?.language,
      force: opts?.force,
      resolveProgram: () =>
        this.netease.resolvePodcastProgram(cleanId, {
          mainTrackId: hint?.mainTrackId,
          quality: "standard",
        }),
      fetchVoiceLyric: () => this.netease.getVoiceLyric(cleanId),
    });
  }

  async ensurePodcastTranscript(
    programId: string,
    opts?: { language?: string; force?: boolean },
  ): Promise<PodcastTranscriptStatus> {
    const transcriber = this.requireTranscriber();
    const cleanId = programId.trim();
    const hint = this.getKnownTrack(cleanId);
    return transcriber.ensureTranscript({
      programId: cleanId,
      language: opts?.language,
      force: opts?.force,
      resolveProgram: () =>
        this.netease.resolvePodcastProgram(cleanId, {
          mainTrackId: hint?.mainTrackId,
          quality: "standard",
        }),
      fetchVoiceLyric: () => this.netease.getVoiceLyric(cleanId),
    });
  }

  isKnownTrack(trackId: string): boolean {
    const clean = trackId.trim();
    if (clean.startsWith("local:")) return true;
    if (this.knownTracks.has(clean)) return true;
    if (!clean.startsWith("netease:") && this.knownTracks.has(`netease:${clean}`)) return true;
    if (this.resident) {
      if (this.resident.findStoredTrack(clean)) return true;
      if (!clean.startsWith("netease:") && this.resident.findStoredTrack(`netease:${clean}`)) {
        return true;
      }
    }
    return false;
  }

  getKnownTrack(trackId: string): MusicTrack | null {
    const clean = trackId.trim();
    return (
      this.knownTracks.get(clean) ??
      (!clean.startsWith("netease:") ? this.knownTracks.get(`netease:${clean}`) : undefined) ??
      this.resident?.findStoredTrack(clean) ??
      (!clean.startsWith("netease:") ? this.resident?.findStoredTrack(`netease:${clean}`) : null) ??
      null
    );
  }

  /**
   * 当前是否处于“活跃收听”情境（供 Spec 14 `lessons/` 未读退避的 `situationKey` 使用）。
   * 刻意排除“刚暂停 5 分钟残余提示”与“单人后台白噪”，避免暂停倒计时自然过期时意外翻转情境键并解除无关经验卡的退避。
   */
  isSituationListeningActive(): boolean {
    if (!this.getMusicConfig().enabled) return false;
    const s = this.state;
    const nowMs = this.deps.clock.now();
    if (s.soundTrackMode === "silent" || !s.isPlaying) return false;
    if (s.soundTrackMode === "noise") {
      return s.listenTogether && nowMs - s.updatedAt <= MUSIC_NOISE_PLAYING_STALE_MS;
    }
    return Boolean(s.currentTrack) && nowMs - s.updatedAt <= MUSIC_TRACK_PLAYING_STALE_MS;
  }

  /**
   * 渲染注入 Dynamic Tail 的极薄 <music> 单行摘要与三句实时歌词窗（仅在活跃播放中或刚暂停 5 分钟内注入；
   * 若客户端异常退出导致 isPlaying 悬空超过保活窗则自动失效，绝不僵尸常驻）。
   * Spec 13 Phase 2：若 Psyber 自己戴耳机在听且处于活跃窗内，追加一行极短提示。
   */
  getContextLine(): string | null {
    if (!this.getMusicConfig().enabled) return null;
    const s = this.state;
    const nowMs = this.deps.clock.now();
    const lines: string[] = [];

    const userActive =
      s.soundTrackMode !== "silent" &&
      (s.isPlaying || nowMs - s.updatedAt <= 5 * 60_000);

    if (userActive) {
      if (s.soundTrackMode === "noise") {
        if (s.isPlaying && nowMs - s.updatedAt <= MUSIC_NOISE_PLAYING_STALE_MS) {
          const label = NOISE_LABELS[s.activeNoiseTrack] ?? s.activeNoiseTrack;
          lines.push(s.listenTogether ? `一起听 · 氛围白噪：${label}` : `唱片角正在播放氛围白噪：${label}`);
        }
      } else if (
        s.currentTrack &&
        (!s.isPlaying || nowMs - s.updatedAt <= MUSIC_TRACK_PLAYING_STALE_MS)
      ) {
        const statusText = s.isPlaying ? "正在播放" : "刚暂停";
        const artist = escapeMusicTagText(s.currentTrack.artist);
        const title = escapeMusicTagText(s.currentTrack.title);
        const isPodcast =
          s.currentTrack.resourceType === "program" ||
          s.currentTrack.id.startsWith("netease_dj:") ||
          s.currentTrack.id.startsWith("rss_ep:");

        if (!s.listenTogether) {
          // 单人听歌模式：只留极薄一行（不展开歌词窗、进度与队列，避免日常听歌刷屏）
          const reasonSuffix = s.reason ? `（附言：${escapeMusicTagText(s.reason)}）` : "";
          lines.push(
            isPodcast
              ? `唱片角${statusText}播客：${artist}《${title}》${reasonSuffix}`
              : `唱片角${statusText}：${artist}《${title}》${reasonSuffix}`,
          );
        } else {
          // 一起听模式（递给 Psyber 的那只耳机）：歌曲元信息 + 进度 + 点歌人/附言 + 3句双语歌词窗 + 接力待播队列
          const albumSuffix = s.currentTrack.album
            ? `（专辑：${escapeMusicTagText(s.currentTrack.album)}）`
            : "";
          const totalSec = s.durationSec || s.currentTrack.durationSec || 0;
          const progressSuffix =
            totalSec > 0
              ? ` · ${formatClockTime(s.positionSec)} / ${formatClockTime(totalSec)}`
              : s.positionSec > 0
                ? ` · ${formatClockTime(s.positionSec)}`
                : "";
          const queuedBySuffix =
            s.currentTrack.addedBy === "resident"
              ? " · 你排的歌"
              : s.currentTrack.addedBy === "user"
                ? " · 对方排的歌"
                : "";
          const activeNote = s.reason ?? s.currentTrack.addedNote ?? null;
          const noteSuffix = activeNote ? `（附言：${escapeMusicTagText(activeNote)}）` : "";
          lines.push(
            `一起听 · ${statusText}${isPodcast ? "播客" : ""}：${artist}《${title}》${albumSuffix}${progressSuffix}${queuedBySuffix}${noteSuffix}`,
          );

          if (!isPodcast) {
            const win = getLyricWindow(
              s.currentTrack.lrcText,
              s.positionSec,
              s.currentTrack.tlyricText,
            );
            const lyricParts: string[] = [];
            if (win?.previous) lyricParts.push(`上句「${escapeMusicTagText(win.previous)}」`);
            if (win?.current) {
              const trans = win.currentTranslated
                ? `（译「${escapeMusicTagText(win.currentTranslated)}」）`
                : "";
              lyricParts.push(`此刻「${escapeMusicTagText(win.current)}」${trans}`);
            }
            if (win?.next) lyricParts.push(`下句「${escapeMusicTagText(win.next)}」`);
            if (lyricParts.length > 0) {
              lines.push(`歌词：${lyricParts.join(" / ")}`);
            }
          }

          if (s.queue.length > 1) {
            const curIdx = s.queue.findIndex((t) => t.id === s.currentTrack!.id);
            const upcoming =
              curIdx >= 0 ? s.queue.slice(curIdx + 1, curIdx + 4) : s.queue.slice(0, 3);
            if (upcoming.length > 0) {
              const queueDesc = upcoming
                .map((t, i) => {
                  const who =
                    t.addedBy === "resident"
                      ? "你排"
                      : t.addedBy === "user"
                        ? "对方排"
                        : "";
                  const qNote = t.addedNote ? `「${escapeMusicTagText(t.addedNote)}」` : "";
                  const tag = who || qNote ? `（${[who, qNote].filter(Boolean).join(" · ")}）` : "";
                  return `${i + 1}. ${escapeMusicTagText(t.artist)}《${escapeMusicTagText(t.title)}》${tag}`;
                })
                .join("；");
              lines.push(`接力待播：${queueDesc}`);
            }
          }
        }
      }
    }

    const resState = this.getResidentPlaybackState();
    if (resState.status === "listening" && resState.track) {
      const noteSuffix = resState.note ? `（${escapeMusicTagText(resState.note)}）` : "";
      lines.push(
        `你刚才戴耳机在听：${escapeMusicTagText(resState.track.artist)}《${escapeMusicTagText(resState.track.title)}》${noteSuffix}`,
      );
    }

    if (lines.length === 0) return null;
    return `<music>${lines.join("\n")}</music>`;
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
      "在网易云音乐中搜索单曲、歌单、专辑、播客节目或播客单集（声音），返回带 ID 的列表，供后续 music_play、music_listen、music_playlist 或 music_resident_library 使用。",
    tags: ["music", "song", "podcast", "voice", "search", "音乐", "搜歌", "歌曲", "歌单", "播客", "声音", "唱片"],
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "歌名、歌手、歌单名、播客名或关键词" },
        type: {
          type: "string",
          enum: ["song", "playlist", "album", "podcast", "voice"],
          description: "搜索类型：song（单曲，默认）/ playlist（歌单）/ album（专辑）/ podcast（播客节目）/ voice（播客单集声音）",
        },
        limit: { type: "integer", description: "返回条数（1..20，默认 10）" },
      },
      required: ["query"],
    },
    execute: async (args) => {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) return { ok: false, output: "请提供要搜索的歌名、歌手、播客名或关键词。" };
      const rawType = typeof args.type === "string" ? args.type.trim().toLowerCase() : "song";
      const limit =
        typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(20, Math.floor(args.limit)))
          : 10;

      if (rawType === "playlist") {
        const playlists = await service.searchPlaylists(query, limit);
        if (playlists.length === 0) {
          return { ok: true, output: `没有找到和「${query}」相关的歌单。` };
        }
        const lines = playlists.map(
          (p, idx) =>
            `${idx + 1}. [${p.id}] ${p.title}（${p.trackCount} 首${p.creator ? ` · ${p.creator}` : ""}）`,
        );
        return {
          ok: true,
          output: `找到以下歌单：\n${lines.join("\n")}\n\n可用 music_playlist(action="view", playlist_id="...") 查看曲目。`,
        };
      }

      if (rawType === "album") {
        const albums = await service.searchAlbums(query, limit);
        if (albums.length === 0) {
          return { ok: true, output: `没有找到和「${query}」相关的专辑。` };
        }
        const lines = albums.map(
          (a, idx) => `${idx + 1}. [${a.id}] ${a.artist} - 《${a.title}》（${a.trackCount} 首）`,
        );
        return {
          ok: true,
          output: `找到以下专辑：\n${lines.join("\n")}`,
        };
      }

      if (rawType === "podcast") {
        const radios = await service.searchPodcasts(query, limit);
        if (radios.length === 0) {
          return { ok: true, output: `没有找到和「${query}」相关的播客节目。` };
        }
        const lines = radios.map(
          (r, idx) =>
            `${idx + 1}. [${r.id}] 《${r.title}》 · ${r.host}（共 ${r.programCount} 期${r.category ? ` · ${r.category}` : ""}）`,
        );
        return {
          ok: true,
          output: `找到以下播客节目：\n${lines.join("\n")}\n\n可用 music_playlist(action="view", playlist_id="netease_dj_radio:...") 展开频道分集列表，music_resident_library(action="subscribe_podcast", radio_id="...", title="...") 订阅到自己的播客库，或用 type="voice" 搜具体单集。`,
        };
      }

      if (rawType === "voice") {
        const voices = await service.searchVoices(query, limit);
        if (voices.length === 0) {
          return { ok: true, output: `没有找到和「${query}」相关的播客单集。` };
        }
        const lines = voices.map(
          (v, idx) =>
            `${idx + 1}. [${v.id}] ${v.host} - 《${v.title}》${v.durationSec > 0 ? `（${formatClockTime(v.durationSec)}）` : ""}`,
        );
        return {
          ok: true,
          output: `找到以下播客单集：\n${lines.join("\n")}\n\n可用 music_listen(id="...") 读转写文稿或听原声片段，或 music_play(id="...", delivery="hand_over") 递给对方。`,
        };
      }

      if (
        rawType !== "song" &&
        rawType !== "playlist" &&
        rawType !== "album" &&
        rawType !== "podcast" &&
        rawType !== "voice"
      ) {
        return {
          ok: false,
          output: `暂不支持搜索类型「${rawType}」，当前仅支持 song、playlist、album、podcast 或 voice。`,
        };
      }

      const tracks = await service.search(query, "netease", limit);
      if (tracks.length === 0) {
        return { ok: true, output: `没有找到和「${query}」相关的曲目。` };
      }
      const lines = tracks.map(
        (t, idx) =>
          `${idx + 1}. [${t.id}] ${t.artist} - 《${t.title}》（网易云）`,
      );
      return {
        ok: true,
        output: `找到以下歌曲：\n${lines.join("\n")}\n\n可用 music_play(id="...", delivery="hand_over"|"direct") 递歌或放歌，music_listen(id="...") 自己戴耳机听，或 music_resident_library 收入自己的收藏/歌单。`,
      };
    },
  });

  registry.register({
    name: "music_play",
    tier: 3,
    security: "auto",
    description:
      "给对方递歌、往一起听接力队列插播下一首、直接点播或控制内置唱片角。开启「一起听」时默认 delivery=\"queue_next\"（悄悄插到下一首不打断当前歌）；未开一起听时默认 delivery=\"hand_over\"（递歌卡不打断当前播放）；仅当对方明确要求立刻切播或暂停/切歌/开白噪音时传 delivery=\"direct\" 或对应 action/noise_track。自己想听歌请用 music_listen。",
    tags: ["music", "play", "handover", "noise", "ambient", "放歌", "递歌", "点歌", "白噪音", "唱片", "切歌"],
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["play", "pause", "resume", "next", "prev"],
          description: "播控动作（默认 play）；pause/resume/next/prev 直接控制播放器",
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
          description: "要递给或播放的曲目 ID（须先从 music_search / music_playlist 获取）",
        },
        track_id: {
          type: "string",
          description: "同 id（兼容别名）",
        },
        query: {
          type: "string",
          description: "未传 id 时按关键词搜网易云首条匹配并投递",
        },
        delivery: {
          type: "string",
          enum: ["hand_over", "queue_next", "direct"],
          description:
            "投递方式：一起听开启时默认 queue_next（悄悄排到接力队列下一首，不打断当前播放）；未开一起听时默认 hand_over（持久化递歌卡）；direct 立刻切播（仅在明确要求立刻放/切歌时使用）",
        },
        note: {
          type: "string",
          description: "递歌或放歌时附带的一句短话（展示在递歌卡片上，≤80字，可选）",
        },
        reason: {
          type: "string",
          description: "同 note（兼容别名）",
        },
      },
    },
    execute: async (args, ctx) => {
      const action = typeof args.action === "string" ? args.action : "play";
      const note =
        typeof args.note === "string" && args.note.trim()
          ? args.note.trim()
          : typeof args.reason === "string" && args.reason.trim()
            ? args.reason.trim()
            : undefined;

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
            reason: note ?? null,
          },
          { emitter: "agent" },
        );
        return { ok: true, output: `已打开氛围白噪：${NOISE_LABELS[nt]}。` };
      }

      const rawId =
        typeof args.id === "string" && args.id.trim()
          ? args.id.trim()
          : typeof args.track_id === "string" && args.track_id.trim()
            ? args.track_id.trim()
            : "";
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const delivery: MusicPlayDelivery =
        args.delivery === "direct"
          ? "direct"
          : args.delivery === "queue_next"
            ? "queue_next"
            : args.delivery === "hand_over"
              ? "hand_over"
              : service.getState().listenTogether
                ? "queue_next"
                : "hand_over";

      try {
        let targetTrack: MusicTrack | null = null;
        if (rawId) {
          if (!service.isKnownTrack(rawId)) {
            return {
              ok: false,
              output: `还不认识曲目 ID「${rawId}」，请先用 music_search 或 music_playlist 查看后再点播，避免编造曲目。`,
            };
          }
          const known = service.getKnownTrack(rawId);
          if ((delivery === "hand_over" || delivery === "queue_next") && known) {
            targetTrack = known;
          } else {
            targetTrack = await service.resolveTrack(rawId, known);
          }
        } else if (query) {
          const found = await service.search(query, "netease", 5);
          if (found.length === 0) {
            return { ok: false, output: `没有搜到「${query}」，换个关键词试试？` };
          }
          targetTrack =
            delivery === "hand_over" || delivery === "queue_next"
              ? found[0]!
              : await service.resolveTrack(found[0]!.id, found[0]!);
        } else {
          const cur = service.getState();
          if (cur.currentTrack) {
            const next = await service.updateState(
              { soundTrackMode: "music", isPlaying: true, ...(note ? { reason: note } : {}) },
              { emitter: "agent" },
            );
            return {
              ok: true,
              output: `开始播放：${next.currentTrack?.artist} - 《${next.currentTrack?.title}》`,
            };
          }
          return { ok: false, output: "请传入 id、query 或 noise_track。" };
        }

        if (delivery === "hand_over") {
          if (!service.resident) {
            return {
              ok: false,
              output: "本地递歌存储未初始化，无法递歌（已阻止退回直接切播）。",
            };
          }
          const handover = service.handOverTrack(targetTrack, note);
          if (ctx) {
            ctx.musicHandovers ??= [];
            if (!ctx.musicHandovers.some((item) => item.id === handover.id)) {
              ctx.musicHandovers.push({ ...handover });
            }
            ctx.onMusicHandoverCard?.({ ...handover });
          }
          return {
            ok: true,
            output: `已把 ${handover.artist} - 《${handover.title}》 递到对话与对方唱片机（未打断当前播放，id=${handover.id}${handover.note ? `，附言：「${handover.note}」` : ""}）。`,
          };
        }

        if (delivery === "queue_next") {
          const curBefore = service.getState();
          const wasIdle = !curBefore.currentTrack || curBefore.soundTrackMode !== "music";
          const nextState = await service.enqueueNextTrack(targetTrack, {
            actor: "resident",
            note,
          });
          // 必须基于入队前是否空闲判断：若当前本就在播同一首歌，enqueueNextTrack 只会插到下一首而非"直接放上"
          const startedNow = wasIdle && nextState.currentTrack?.id === targetTrack.id;
          const queuedTrack =
            (startedNow
              ? nextState.currentTrack
              : nextState.queue.find((t) => t.id === targetTrack.id)) ?? targetTrack;
          if (ctx) {
            const card: MusicHandoverCardRecord = {
              id: `qn_${nextState.updatedAt}_${Math.random().toString(36).slice(2, 8)}`,
              trackId: queuedTrack.id,
              resourceType:
                queuedTrack.resourceType ??
                (queuedTrack.id.startsWith("netease_dj:") || queuedTrack.id.startsWith("rss_ep:")
                  ? "program"
                  : "song"),
              title: queuedTrack.title,
              artist: queuedTrack.artist,
              ...(queuedTrack.album ? { album: queuedTrack.album } : {}),
              ...(queuedTrack.coverUrl ? { coverUrl: queuedTrack.coverUrl } : {}),
              ...(queuedTrack.durationSec !== undefined
                ? { durationSec: queuedTrack.durationSec }
                : {}),
              ...(queuedTrack.mainTrackId ? { mainTrackId: queuedTrack.mainTrackId } : {}),
              note: note ?? "",
              status: "accepted",
              delivery: "queue_next",
              startedNow,
              createdAt: nextState.updatedAt,
              expiresAt: nextState.updatedAt,
              handledAt: nextState.updatedAt,
            };
            ctx.musicHandovers ??= [];
            if (!ctx.musicHandovers.some((item) => item.id === card.id)) {
              ctx.musicHandovers.push({ ...card });
            }
            ctx.onMusicHandoverCard?.({ ...card });
          }
          return {
            ok: true,
            output: startedNow
              ? `当前没有在播歌曲，已直接放上：${targetTrack.artist} - 《${targetTrack.title}》${note ? `（${note}）` : ""}`
              : `已悄悄插到接力队列下一首：${targetTrack.artist} - 《${targetTrack.title}》${note ? `（附言：「${note}」）` : ""}（未打断当前播放）`,
          };
        }

        const resolvedDirect = targetTrack.streamUrl
          ? targetTrack
          : await service.resolveTrack(targetTrack.id, targetTrack);
        const cur = service.getState();
        const nextQueue = cur.queue.some((t) => t.id === resolvedDirect.id)
          ? cur.queue
          : [resolvedDirect, ...cur.queue].slice(0, 100);
        await service.updateState(
          {
            soundTrackMode: "music",
            currentTrack: resolvedDirect,
            queue: nextQueue,
            isPlaying: true,
            positionSec: 0,
            durationSec: resolvedDirect.durationSec ?? 0,
            reason: note ?? null,
          },
          { emitter: "agent" },
        );
        return {
          ok: true,
          output: `已直接放上唱片：${resolvedDirect.artist} - 《${resolvedDirect.title}》${note ? `（${note}）` : ""}`,
        };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : "点播或递歌失败" };
      }
    },
  });

  registry.register({
    name: "music_playlist",
    tier: 3,
    security: "auto",
    description:
      "查看对方（owner=\"user\"，默认只读）或自己（owner=\"resident\"）的歌单、红心、最近听过、播客订阅，按播客频道 ID（netease_dj_radio:...）展开分集列表（自动附带已听标记与短评备忘），使用 similar（按红心/种子捞相似新曲）与 wild_playlist（抽野生歌单并可选拆单）拆音乐盲盒，以及网易云每日推荐与私人漫游 FM。管理自己的红心/自建歌单/播客订阅与播客已听备忘请用 music_resident_library；仅当对方明确要求代操作时才可对 owner=\"user\" 执行 add。",
    tags: ["music", "playlist", "likes", "recent", "recommend", "fm", "podcast", "similar", "wild", "盲抽", "盲盒", "相似曲", "野生歌单", "播客", "歌单", "红心", "推荐", "音乐"],
    parameters: {
      type: "object",
      properties: {
        owner: {
          type: "string",
          enum: ["user", "resident"],
          description: "查看归属：list/view/likes/recent/podcasts 默认 user；similar/wild_playlist 默认 resident（按你自己的红心抽盲盒，传 user 则按对方红心）",
        },
        action: {
          type: "string",
          enum: ["list", "view", "likes", "recent", "podcasts", "recommend", "fm", "similar", "wild_playlist", "add"],
          description:
            "list 列歌单；view 看歌单曲目或播客频道分集列表（传 playlist_id 或 radio_id，自动展示已听标记与备忘）；likes 看红心；recent 看最近播放；podcasts 看订阅播客；recommend 每日推荐；fm 私人漫游；similar 按红心或指定 track_id 捞相似新曲（自动去重已听）；wild_playlist 按红心相似或风格 tag 抽野生歌单（可传 unpack=true 顺手拆开一张）；add 仅对方明确要求时向对方网易云歌单加歌",
        },
        playlist_id: { type: "string", description: "歌单 ID 或播客频道 ID（如 netease_dj_radio:...；view / add 时使用）" },
        radio_id: { type: "string", description: "播客频道 ID 别名（如 netease_dj_radio:...；view 时与 playlist_id 等价）" },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "返回条数（view 播客分集默认 20；similar 默认 10；wild_playlist 默认 6）" },
        offset: { type: "integer", minimum: 0, description: "分页偏移（view 播客分集时可选，默认 0）" },
        asc: { type: "boolean", description: "是否按从旧到新排序（view 播客分集时可选，默认 false 即最新在前）" },
        track_id: { type: "string", description: "曲目 ID（add 时必填；similar / wild_playlist 时可选作为指定种子曲目）" },
        tag: { type: "string", description: "风格标签（wild_playlist 可选，如「爵士」「后摇」「器乐」「夜晚」「民谣」；省略则按红心种子捞相似歌单）" },
        unpack: { type: "boolean", description: "wild_playlist 时是否随机挑一张野生歌单直接拆出最多 10 首未听过的歌（默认 false）" },
      },
      required: ["action"],
    },
    execute: async (args) => {
      try {
      const owner = args.owner === "resident" ? "resident" : "user";
      const action = typeof args.action === "string" ? args.action : "list";

      if (action === "similar") {
        const seedOwner = args.owner === "user" ? "user" : "resident";
        const seedTrackId = typeof args.track_id === "string" ? args.track_id.trim() : undefined;
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 10;
        const res = await service.discoverSimilarTracks({
          owner: seedOwner,
          seedTrackId: seedTrackId || undefined,
          limit,
        });
        if (res.seeds.length === 0) {
          return { ok: true, output: "暂时没有可用的种子曲目，可以先红心几首歌，或传 track_id 指定一首种子曲目。" };
        }
        const seedSummary = res.seeds.map((s) => `《${s.title}》`).join("、");
        if (res.tracks.length === 0) {
          return {
            ok: true,
            output: `从${res.sourceLabel}抽了种子 ${seedSummary}，但暂时没有捞到新的相似曲目（可能都听过或接口暂无返回），换一抽试试？`,
          };
        }
        const lines = res.tracks.map((item, i) => {
          const fromText = item.fromSeeds.length > 0 ? `（源自 ${item.fromSeeds.join(" / ")}）` : "";
          return `${i + 1}. [${item.track.id}] ${item.track.artist} - 《${item.track.title}》${fromText}`;
        });
        return {
          ok: true,
          output: `从${res.sourceLabel}随机挑了种子 ${seedSummary}，捞到 ${res.tracks.length} 首没听过的相似曲：\n${lines.join("\n")}\n\n可用 music_listen(id="...") 戴耳机试听，music_resident_library(action="like", track_id="...") 收入红心，或 music_play(id="...", delivery="hand_over") 递给对方。`,
        };
      }

      if (action === "wild_playlist") {
        const seedOwner = args.owner === "user" ? "user" : "resident";
        const seedTrackId = typeof args.track_id === "string" ? args.track_id.trim() : undefined;
        const tag = typeof args.tag === "string" ? args.tag.trim() : undefined;
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 6;
        const unpack = args.unpack === true;
        const res = await service.discoverWildPlaylists({
          owner: seedOwner,
          seedTrackId: seedTrackId || undefined,
          tag: tag || undefined,
          limit,
          unpack,
        });
        if (res.playlists.length === 0) {
          return {
            ok: true,
            output: tag
              ? `按标签「${tag}」暂时没有抽到野生歌单，换个常见风格标签（如 民谣 / 爵士 / 后摇 / 轻音乐 / 夜晚）试试？`
              : "暂时没有抽到野生歌单，可以传 tag 指定一个风格标签再抽一次。",
          };
        }
        const header =
          res.mode === "seed_simi" && res.seeds.length > 0
            ? `按种子 ${res.seeds.map((s) => `《${s.title}》`).join("、")} 捞到 ${res.playlists.length} 张野生歌单：`
            : `按风格「${res.tag ?? "全部"}」盲抽到 ${res.playlists.length} 张野生歌单：`;
        const plLines = res.playlists.map((p, i) => {
          const extra = [
            `${p.trackCount} 首`,
            p.creator ? `by ${p.creator}` : "",
            p.fromSeed ? `含 ${p.fromSeed}` : "",
          ]
            .filter(Boolean)
            .join(" · ");
          return `${i + 1}. [${p.id}] 《${p.name}》（${extra}）`;
        });
        let unpackBlock = "";
        if (res.unpacked && res.unpacked.tracks.length > 0) {
          const trackLines = res.unpacked.tracks.map(
            (t, i) => `${i + 1}. [${t.id}] ${t.artist} - 《${t.title}》`,
          );
          unpackBlock = `\n\n已顺手拆开 [${res.unpacked.playlist.id}] 《${res.unpacked.playlist.name}》，挑出 ${res.unpacked.tracks.length} 首：\n${trackLines.join("\n")}`;
        }
        return {
          ok: true,
          output: `${header}\n${plLines.join("\n")}${unpackBlock}\n\n可用 music_playlist(action="view", playlist_id="...") 查看任意歌单曲目，或 music_listen(id="...") 直接戴耳机试听。`,
        };
      }

      if (action === "view") {
        const rawPlaylistId = typeof args.playlist_id === "string" ? args.playlist_id.trim() : "";
        const rawRadioId = typeof args.radio_id === "string" ? args.radio_id.trim() : "";
        let targetId = rawPlaylistId || rawRadioId;
        if (!rawPlaylistId && rawRadioId && !rawRadioId.startsWith("netease_dj_radio:") && !rawRadioId.startsWith("rss_feed:")) {
          if (/^\d+$/.test(rawRadioId)) {
            targetId = `netease_dj_radio:${rawRadioId}`;
          } else {
            return {
              ok: false,
              output: "播客频道 ID 格式无效，请传 netease_dj_radio:...（如 netease_dj_radio:77001）。",
            };
          }
        }
        if (targetId.startsWith("rss_feed:")) {
          return { ok: false, output: "暂不支持展开 RSS 外链播客频道的分集列表。" };
        }
        if (targetId.startsWith("netease_dj_radio:")) {
          const limit = Math.max(1, Math.min(50, Math.floor(Number(args.limit) || 20)));
          const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
          const asc = args.asc === true;
          const page = await service.getPodcastPrograms(targetId, { limit, offset, asc });
          if (page.programs.length === 0) {
            return {
              ok: true,
              output:
                offset > 0
                  ? `播客频道 [${targetId}] 在 offset=${offset} 之后没有更多分集了（共 ${page.total} 期）。`
                  : `播客频道 [${targetId}] 暂时没有拉取到分集。`,
            };
          }
          const radioTitle = page.programs.find((p) => p.radioTitle.trim())?.radioTitle.trim();
          const header = radioTitle
            ? `播客频道《${radioTitle}》[${targetId}]（共 ${page.total} 期，当前第 ${offset + 1}..${offset + page.programs.length} 期，${asc ? "从旧到新" : "最新在前"}）：`
            : `播客频道 [${targetId}]（共 ${page.total} 期，当前第 ${offset + 1}..${offset + page.programs.length} 期，${asc ? "从旧到新" : "最新在前"}）：`;
          const lines = page.programs.map((p, i) => {
            const metaParts: string[] = [];
            if (p.durationSec > 0) metaParts.push(formatClockTime(p.durationSec));
            if (p.createTime && Number.isFinite(p.createTime) && p.createTime > 0) {
              metaParts.push(new Date(p.createTime).toISOString().slice(0, 10));
            }
            const metaText = metaParts.length > 0 ? `（${metaParts.join(" · ")}）` : "";
            const rp = p.residentProgress;
            let statusTag = "";
            if (rp?.completed) {
              statusTag = " [已听完]";
            } else if (rp && rp.positionSec > 0) {
              statusTag = ` [听到 ${formatClockTime(rp.positionSec)}]`;
            } else if (rp?.note) {
              statusTag = " [已备注]";
            }
            const noteText = rp?.note ? ` — 备忘：${rp.note}` : "";
            return `${offset + i + 1}. [${p.id}] 《${p.title}》${metaText}${statusTag}${noteText}`;
          });
          const nextHint = page.hasMore
            ? `\n还有更多分集，可传 offset=${offset + page.programs.length} 继续翻页。`
            : "";
          return {
            ok: true,
            output: `${header}\n${lines.join("\n")}${nextHint}\n\n可用 music_listen(id="...") 读转写文稿或听原声片段，music_resident_library(action="mark_podcast_episode", program_id="...", completed=true, note="...") 标已听/写短评备忘，或 music_play(id="...", delivery="hand_over") 递给对方。`,
          };
        }
      }

      if (owner === "resident") {
        const store = service.requireResidentStore();
        if (action === "list") {
          const pls = store.listPlaylists();
          if (pls.length === 0) return { ok: true, output: "你目前还没有自建本地歌单，可用 music_resident_library(action=\"create_playlist\") 创建。" };
          return {
            ok: true,
            output: pls
              .map((p) => `- [${p.id}] ${p.name}（${p.trackCount} 首${p.description ? ` · ${p.description}` : ""}）`)
              .join("\n"),
          };
        }
        if (action === "view") {
          const pid = typeof args.playlist_id === "string" ? args.playlist_id.trim() : "";
          if (!pid) return { ok: false, output: "请提供 playlist_id。" };
          const page = store.listPlaylistTracksPage(pid, 30, 0);
          service.rememberTracks(
            page.tracks.map((t) => ({
              id: t.trackId,
              source: t.trackId.startsWith("netease_dj:") ? "netease_dj" : "netease",
              title: t.title,
              artist: t.artist || "未知歌手",
              album: t.album || undefined,
              coverUrl: t.coverUrl,
              durationSec: t.durationSec,
            })),
          );
          if (page.tracks.length === 0) return { ok: true, output: `歌单「${page.playlist.name}」里还没有歌曲。` };
          return {
            ok: true,
            output: `歌单「${page.playlist.name}」（共 ${page.total} 首）：\n${page.tracks
              .map((t, i) => `${i + 1}. [${t.trackId}] ${t.artist} - 《${t.title}》${t.note ? `（${t.note}）` : ""}`)
              .join("\n")}`,
          };
        }
        if (action === "likes") {
          const likes = store.listLikes(30);
          service.rememberTracks(
            likes.map((t) => ({
              id: t.trackId,
              source: t.trackId.startsWith("netease_dj:") ? "netease_dj" : "netease",
              title: t.title,
              artist: t.artist || "未知歌手",
              album: t.album || undefined,
              coverUrl: t.coverUrl,
              durationSec: t.durationSec,
            })),
          );
          if (likes.length === 0) return { ok: true, output: "你的红心列表目前为空。" };
          return {
            ok: true,
            output: likes
              .map((t, i) => `${i + 1}. [${t.trackId}] ${t.artist} - 《${t.title}》${t.note ? `（${t.note}）` : ""}`)
              .join("\n"),
          };
        }
        if (action === "recent") {
          const hist = store.listHistory(30);
          service.rememberTracks(
            hist.map((t) => ({
              id: t.trackId,
              source: t.trackId.startsWith("netease_dj:") ? "netease_dj" : "netease",
              title: t.title,
              artist: t.artist || "未知歌手",
              coverUrl: t.coverUrl,
              durationSec: t.durationSec,
            })),
          );
          if (hist.length === 0) return { ok: true, output: "你最近还没有本地收听历史。" };
          return {
            ok: true,
            output: hist
              .map((t, i) => `${i + 1}. [${t.trackId}] ${t.artist} - 《${t.title}》${t.note ? `（${t.note}）` : ""}`)
              .join("\n"),
          };
        }
        if (action === "podcasts") {
          const subs = store.listPodcastSubs();
          if (subs.length === 0) return { ok: true, output: "你目前还没有订阅播客频道。" };
          return {
            ok: true,
            output: `${subs
              .map((s, i) => `${i + 1}. [${s.radioId}] 《${s.title}》${s.host ? ` · ${s.host}` : ""}${s.note ? `（${s.note}）` : ""}`)
              .join("\n")}\n\n可用 music_playlist(action="view", playlist_id="netease_dj_radio:...") 展开某个频道的分集列表。`,
          };
        }
        if (action === "add") {
          return {
            ok: false,
            output: "编辑你自己的歌单请改用 music_resident_library(action=\"add_to_playlist\", playlist_id=\"...\", track_id=\"...\")。",
          };
        }
        return { ok: false, output: `owner="resident" 暂不支持动作 ${action}` };
      }

      if (action === "list") {
        const pls = await service.listPlaylists("netease");
        if (pls.length === 0) return { ok: true, output: "对方网易云账号当前还没有可用的歌单（或尚未登录）。" };
        return {
          ok: true,
          output: pls
            .map((p) => `- [${p.id}] ${p.name}（${p.trackCount} 首${p.isFavorite ? " · 红心歌单" : ""}${p.isMine ? " · 自建" : ""}）`)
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
      if (action === "likes") {
        const pls = await service.listPlaylists("netease");
        const fav = pls.find((p) => p.isFavorite);
        if (fav) {
          const tracks = await service.getPlaylistTracks(fav.id, 30);
          if (tracks.length === 0) return { ok: true, output: "对方的红心歌单目前为空。" };
          return {
            ok: true,
            output: `对方的红心歌曲（前 ${tracks.length} 首）：\n${tracks
              .map((t, i) => `${i + 1}. [${t.id}] ${t.artist} - 《${t.title}》`)
              .join("\n")}`,
          };
        }
        const ids = await service.netease.getLikedTrackIds();
        if (ids.length === 0) return { ok: true, output: "未拉取到对方的红心歌曲（可能尚未登录网易云）。" };
        return { ok: true, output: `对方共有 ${ids.length} 首红心歌曲（前 20 个 ID：${ids.slice(0, 20).join(", ")}）。` };
      }
      if (action === "recent") {
        const items = await service.getRecentSongs(20);
        if (items.length === 0) return { ok: true, output: "暂时没有拉取到对方的最近播放记录。" };
        return {
          ok: true,
          output: items
            .map((item, i) => `${i + 1}. [${item.track.id}] ${item.track.artist} - 《${item.track.title}》`)
            .join("\n"),
        };
      }
      if (action === "podcasts") {
        const subs = await service.getSubscribedPodcasts(30, 0);
        if (subs.length === 0) {
          return { ok: true, output: "对方网易云账号目前没有订阅播客（或尚未登录）。" };
        }
        return {
          ok: true,
          output: `${subs
            .map(
              (r, i) =>
                `${i + 1}. [${r.id}] 《${r.title}》 · ${r.host}（共 ${r.programCount} 期${r.lastProgramName ? ` · 最新：${r.lastProgramName}` : ""}）`,
            )
            .join("\n")}\n\n可用 music_playlist(action="view", playlist_id="netease_dj_radio:...") 展开某个频道的分集列表。`,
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
          output: ok
            ? `已按要求把 [${tid}] 加入对方网易云歌单 [${pid}]。`
            : "添加到歌单未成功，请确认歌单是否为本人创建。",
        };
      }
      return { ok: false, output: `不支持的动作 ${action}` };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : "查询歌单失败" };
      }
    },
  });

  registry.register({
    name: "music_resident_library",
    tier: 3,
    security: "auto",
    description:
      "管理你自己的本地音乐与播客收藏（红心喜欢、自建歌单与选歌备注、订阅播客频道、给播客分集打已听标记与短评备忘）。全部保存在本地，不会改动对方的网易云账号，且对方可在唱片机「TA 的」与播客分集页看到。",
    tags: [
      "music",
      "resident",
      "like",
      "playlist",
      "podcast",
      "红心",
      "收藏",
      "歌单",
      "播客",
      "已听",
      "短评",
      "备忘",
      "自建歌单",
    ],
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "like",
            "unlike",
            "create_playlist",
            "add_to_playlist",
            "remove_from_playlist",
            "delete_playlist",
            "subscribe_podcast",
            "unsubscribe_podcast",
            "mark_podcast_episode",
          ],
          description: "操作类型（mark_podcast_episode 用于给播客单集打已听/未听标记或写一句话短评备忘）",
        },
        track_id: {
          type: "string",
          description: "曲目或播客单集 ID（like / unlike / add_to_playlist / remove_from_playlist 必填，mark_podcast_episode 可与 program_id 互换）",
        },
        program_id: {
          type: "string",
          description: "播客单集 ID（mark_podcast_episode 必填，如 netease_dj:...）",
        },
        completed: {
          type: "boolean",
          description: "播客单集是否已听完（mark_podcast_episode 可选；若已有断点进度且仅传 note 写备忘时默认保留原状态，否则默认 true；传 false 可重置为未听完并归零结尾断点）",
        },
        playlist_id: {
          type: "string",
          description: "自己的歌单 ID（add_to_playlist / remove_from_playlist / delete_playlist 必填）",
        },
        name: {
          type: "string",
          description: "歌单名称（create_playlist 必填）",
        },
        description: {
          type: "string",
          description: "歌单简介或播客简介（可选）",
        },
        note: {
          type: "string",
          description: "喜欢的原因、选歌备注、订阅理由或播客单集短评备忘（可选，≤240字；mark_podcast_episode 传空串可清空备忘）",
        },
        radio_id: {
          type: "string",
          description: "播客频道 ID（subscribe_podcast / unsubscribe_podcast 必填，mark_podcast_episode 可选）",
        },
        title: {
          type: "string",
          description: "播客频道名称（subscribe_podcast 必填）",
        },
        host: {
          type: "string",
          description: "播客主播名（subscribe_podcast 可选）",
        },
        cover_url: {
          type: "string",
          description: "可选封面地址",
        },
      },
      required: ["action"],
    },
    execute: async (args) => {
      try {
      const store = service.requireResidentStore();
      const action = typeof args.action === "string" ? args.action.trim() : "";
      const rawNote = typeof args.note === "string" ? args.note : undefined;
      const note = rawNote !== undefined ? rawNote.trim() : undefined;

      if (action === "mark_podcast_episode") {
        const pid =
          (typeof args.program_id === "string" ? args.program_id.trim() : "") ||
          (typeof args.track_id === "string" ? args.track_id.trim() : "");
        if (!pid) {
          return { ok: false, output: "请提供播客单集 program_id（如 netease_dj:...）。" };
        }
        if (!pid.startsWith("netease_dj:") && !pid.startsWith("rss_ep:") && !service.isKnownTrack(pid)) {
          return {
            ok: false,
            output: `无效的播客单集 ID「${pid}」，请提供 netease_dj:... 或先展开播客分集列表。`,
          };
        }
        const known = service.getKnownTrack(pid);
        const isPodcastEpisode =
          pid.startsWith("netease_dj:") ||
          pid.startsWith("rss_ep:") ||
          known?.resourceType === "program";
        if (!isPodcastEpisode) {
          return {
            ok: false,
            output: `无效的播客单集 ID「${pid}」，请提供 netease_dj:... 或先展开播客分集列表。`,
          };
        }
        const radioId =
          (typeof args.radio_id === "string" && args.radio_id.trim() ? args.radio_id.trim() : undefined) ??
          known?.radioId;
        const existing = service.getPodcastProgress("resident", pid);
        const explicitCompleted = typeof args.completed === "boolean" ? args.completed : undefined;
        // 若已有进度且仅补短评备忘（未显式传 completed），保留原完成态与断点，避免把半听单集强行拉满
        const completed =
          explicitCompleted !== undefined
            ? explicitCompleted
            : existing && rawNote !== undefined
              ? undefined
              : true;
        const saved = service.savePodcastProgress({
          actor: "resident",
          programId: pid,
          radioId,
          durationSec: known?.durationSec,
          positionSec: completed === true ? (known?.durationSec ?? 0) : undefined,
          completed,
          note: rawNote,
        });
        service.notifyResidentLibraryChanged("mark_podcast_episode");
        const label = known ? `《${known.title}》[${pid}]` : `[${pid}]`;
        const statusText = saved.completed
          ? "已听完"
          : saved.positionSec > 0
            ? `听到 ${formatClockTime(saved.positionSec)}`
            : "未听完";
        const clearedNote = rawNote !== undefined && rawNote.trim() === "";
        const noteSummary = saved.note ? `，备忘：「${saved.note}」` : clearedNote ? "（已清空备忘）" : "";
        return {
          ok: true,
          output: `已更新播客单集 ${label}：${statusText}${noteSummary}。`,
        };
      }

      if (action === "like") {
        const tid = typeof args.track_id === "string" ? args.track_id.trim() : "";
        if (!tid) return { ok: false, output: "请提供 track_id。" };
        if (!service.isKnownTrack(tid)) {
          return {
            ok: false,
            output: `还不认识曲目 ID「${tid}」，请先用 music_search、music_playlist 或 music_listen 确认曲目后再点红心。`,
          };
        }
        const known = service.getKnownTrack(tid);
        const track = known ?? (await service.resolveTrack(tid));
        const liked = store.likeTrack({
          trackId: track.id,
          title: track.title,
          artist: track.artist,
          album: track.album,
          coverUrl: track.coverUrl,
          durationSec: track.durationSec,
          note,
        });
        service.notifyResidentLibraryChanged("like");
        return {
          ok: true,
          output: `已将 ${liked.artist} - 《${liked.title}》 加入你的红心列表${liked.note ? `（备注：「${liked.note}」）` : ""}。`,
        };
      }

      if (action === "unlike") {
        const tid = typeof args.track_id === "string" ? args.track_id.trim() : "";
        if (!tid) return { ok: false, output: "请提供 track_id。" };
        const removed = store.unlikeTrack(tid);
        if (removed) service.notifyResidentLibraryChanged("unlike");
        return {
          ok: true,
          output: removed ? `已从你的红心列表移除 [${tid}]。` : `红心列表里没有 [${tid}]。`,
        };
      }

      if (action === "create_playlist") {
        const name = typeof args.name === "string" ? args.name.trim() : "";
        if (!name) return { ok: false, output: "请提供歌单名称 name。" };
        const rawCover = typeof args.cover_url === "string" ? args.cover_url.trim() : "";
        const coverUrl = rawCover ? sanitizeCoverUrl(rawCover) : undefined;
        if (rawCover && !coverUrl) {
          return { ok: false, output: "cover_url 仅支持无凭据的 http/https 链接（≤512 字符）。" };
        }
        const pl = store.createPlaylist({
          name,
          description: typeof args.description === "string" ? args.description : undefined,
          coverUrl,
        });
        service.notifyResidentLibraryChanged("create_playlist");
        return {
          ok: true,
          output: `已创建你的本地歌单 [${pl.id}]「${pl.name}」。`,
        };
      }

      if (action === "add_to_playlist") {
        const pid = typeof args.playlist_id === "string" ? args.playlist_id.trim() : "";
        const tid = typeof args.track_id === "string" ? args.track_id.trim() : "";
        if (!pid || !tid) return { ok: false, output: "请提供 playlist_id 和 track_id。" };
        if (!service.isKnownTrack(tid)) {
          return {
            ok: false,
            output: `还不认识曲目 ID「${tid}」，请先用 music_search、music_playlist 或 music_listen 确认后再加入歌单。`,
          };
        }
        const known = service.getKnownTrack(tid);
        const track = known ?? (await service.resolveTrack(tid));
        const item = store.addTrackToPlaylist(pid, {
          trackId: track.id,
          title: track.title,
          artist: track.artist,
          album: track.album,
          coverUrl: track.coverUrl,
          durationSec: track.durationSec,
          note,
        });
        service.notifyResidentLibraryChanged("add_to_playlist");
        return {
          ok: true,
          output: `已将 ${item.artist} - 《${item.title}》 加入你的歌单 [${pid}]${item.note ? `（备注：「${item.note}」）` : ""}。`,
        };
      }

      if (action === "remove_from_playlist") {
        const pid = typeof args.playlist_id === "string" ? args.playlist_id.trim() : "";
        const tid = typeof args.track_id === "string" ? args.track_id.trim() : "";
        if (!pid || !tid) return { ok: false, output: "请提供 playlist_id 和 track_id。" };
        const removed = store.removeTrackFromPlaylist(pid, tid);
        if (removed) service.notifyResidentLibraryChanged("remove_from_playlist");
        return {
          ok: true,
          output: removed ? `已从歌单 [${pid}] 移除 [${tid}]。` : `歌单 [${pid}] 中没有 [${tid}]。`,
        };
      }

      if (action === "delete_playlist") {
        const pid = typeof args.playlist_id === "string" ? args.playlist_id.trim() : "";
        if (!pid) return { ok: false, output: "请提供 playlist_id。" };
        const deleted = store.deletePlaylist(pid);
        if (deleted) service.notifyResidentLibraryChanged("delete_playlist");
        return {
          ok: true,
          output: deleted ? `已删除你的歌单 [${pid}]。` : `未找到歌单 [${pid}]。`,
        };
      }

      if (action === "subscribe_podcast") {
        const radioId = typeof args.radio_id === "string" ? args.radio_id.trim() : "";
        const title = typeof args.title === "string" ? args.title.trim() : "";
        if (!radioId || !title) {
          return { ok: false, output: "请提供带前缀的 radio_id（如 netease_dj_radio:123）与频道名称 title。" };
        }
        const rawCover = typeof args.cover_url === "string" ? args.cover_url.trim() : "";
        const coverUrl = rawCover ? sanitizeCoverUrl(rawCover) : undefined;
        if (rawCover && !coverUrl) {
          return { ok: false, output: "cover_url 仅支持无凭据的 http/https 链接（≤512 字符）。" };
        }
        const sub = store.subscribePodcast({
          radioId,
          title,
          host: typeof args.host === "string" ? args.host : undefined,
          description: typeof args.description === "string" ? args.description : undefined,
          coverUrl,
          note,
        });
        service.notifyResidentLibraryChanged("subscribe_podcast");
        return {
          ok: true,
          output: `已订阅播客频道 [${sub.radioId}]《${sub.title}》${sub.note ? `（理由：「${sub.note}」）` : ""}。`,
        };
      }

      if (action === "unsubscribe_podcast") {
        const radioId = typeof args.radio_id === "string" ? args.radio_id.trim() : "";
        if (!radioId) return { ok: false, output: "请提供 radio_id。" };
        const removed = store.unsubscribePodcast(radioId);
        if (removed) service.notifyResidentLibraryChanged("unsubscribe_podcast");
        return {
          ok: true,
          output: removed ? `已取消订阅播客 [${radioId}]。` : `未订阅过播客 [${radioId}]。`,
        };
      }

      return { ok: false, output: `不支持的操作 ${action}` };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : "操作本地音乐库失败" };
      }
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
