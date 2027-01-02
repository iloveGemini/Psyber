import fs from "node:fs/promises";
import path from "node:path";
import { DEFAULT_LLM_IMAGE_HARD_BYTES } from "../../core/image_compress.ts";
import { noopLogger } from "../../core/logger.ts";
import { AsyncMutex } from "../../core/mutex.ts";
import type { ToolResultImage } from "../../tools/registry.ts";
import { InProcessCoWatchBridge } from "./cowatch/in_process_bridge.ts";
import {
  detectImageMimeStrict,
  expandHomePath,
  LAZY_AUTO_RECOVER_COOLDOWN_MS,
  normalizeTopicHint,
  parseProgressToSec,
  type ActivitySessionView,
  type CinemaBridgeHealth,
  type CinemaBridgeStatus,
  type CinemaBridgeWindow,
  type CinemaPluginHost,
} from "./types_and_helpers.ts";

export class CinemaBridgeProxy {
  private readonly launchMutex = new AsyncMutex();
  private inProcessBridge: InProcessCoWatchBridge | null = null;
  private readonly injectedInProcessBridge: boolean;
  private launchAbort: AbortController | null = null;
  private shuttingDown = false;
  /** 每次结束伴看或停桥接时递增，用来让并发在途的自愈/启动逻辑立刻作废，避免把刚结束的伴看重新拉起 */
  private bridgeLifecycleGen = 0;
  /** 当前正在执行的停流任务 Promise：新 start() 先等待它落定，避免新旧 inProcessBridge 交错覆盖 */
  private activeBridgeStopPromise: Promise<void> | null = null;
  private lastLazyAutoRecoverAttemptMs = 0;
  private recoveryCount = 0;

  constructor(private readonly host: CinemaPluginHost) {
    this.inProcessBridge = host.deps.inProcessBridge ?? null;
    this.injectedInProcessBridge = Boolean(host.deps.inProcessBridge);
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  getLifecycleGen(): number {
    return this.bridgeLifecycleGen;
  }

  bumpLifecycleGen(): number {
    this.bridgeLifecycleGen += 1;
    return this.bridgeLifecycleGen;
  }

  async waitForActiveStop(): Promise<void> {
    if (this.activeBridgeStopPromise) {
      await this.activeBridgeStopPromise.catch(() => {});
    }
  }

  isBridgeRunning(): boolean {
    return Boolean(this.inProcessBridge?.isRunning());
  }

  getRecoveryCount(): number {
    return this.recoveryCount;
  }

  async readBridgeImage(
    relPath: string,
  ): Promise<{ bytes: Uint8Array; mimeType: string } | null | undefined> {
    return this.inProcessBridge?.readImage(relPath);
  }

  hasBridgeConfigured(): boolean {
    return this.injectedInProcessBridge || process.platform === "darwin";
  }

  canAutoStart(): boolean {
    return this.hasBridgeConfigured() && this.host.allowAutoSpawn;
  }

  hasManagedProcess(): boolean {
    return Boolean(this.inProcessBridge?.isRunning());
  }

  /** 仅在代次未变化、无结束/（可选）无启动并发且引用匹配时清理本次自建桥接，绝不误杀新会话或抬高代次 */
  async cleanupOwnedBridgeIfUnchanged(opts: {
    expectedGen: number;
    inProcessBridge: InProcessCoWatchBridge | null;
    requireNoActiveStart?: boolean;
  }): Promise<void> {
    if (!opts.inProcessBridge) return;
    if (this.bridgeLifecycleGen !== opts.expectedGen || this.host.getActiveEndingCount() > 0) return;
    if (opts.requireNoActiveStart && this.host.getActiveStartingCount() > 0) return;
    if (this.inProcessBridge === opts.inProcessBridge) {
      const bridge = opts.inProcessBridge;
      await bridge.stop().catch(() => {});
      if (this.inProcessBridge === bridge && !this.injectedInProcessBridge) {
        this.inProcessBridge = null;
      }
    }
  }

  /** 停止进程内伴看采集引擎 */
  async stopManagedBridge(opts: { shutdown?: boolean } = {}): Promise<void> {
    this.bridgeLifecycleGen += 1;
    if (opts.shutdown) {
      this.shuttingDown = true;
    }
    this.launchAbort?.abort();
    const prevStop = this.activeBridgeStopPromise;
    const stopTask = (async () => {
      if (prevStop) {
        await prevStop.catch(() => {});
      }
      if (opts.shutdown) {
        await this.host.clearProposals().catch(() => {});
      }
      const bridge = this.inProcessBridge;
      if (bridge) {
        await bridge.stop().catch(() => {});
        if (this.inProcessBridge === bridge && !this.injectedInProcessBridge) {
          this.inProcessBridge = null;
        }
      }
    })();
    this.activeBridgeStopPromise = stopTask;
    try {
      await stopTask;
    } finally {
      if (this.activeBridgeStopPromise === stopTask) {
        this.activeBridgeStopPromise = null;
      }
    }
  }

  isBridgeStartStale(opts: {
    expectedGen?: number;
    requireActiveSession?: boolean;
  }): boolean {
    if (this.shuttingDown) return true;
    if (opts.expectedGen !== undefined && this.bridgeLifecycleGen !== opts.expectedGen) {
      return true;
    }
    if (opts.requireActiveSession && (this.host.getActiveEndingCount() > 0 || !this.host.getActiveSession())) {
      return true;
    }
    return false;
  }

  async bridgeJson<T>(
    method: "GET" | "POST",
    relPath: string,
    params?: Record<string, string>,
    signal?: AbortSignal,
    timeoutOverrideMs?: number,
    jsonBody?: Record<string, unknown>,
  ): Promise<{ ok: true; data: T } | { ok: false; error: string; status?: number }> {
    if (!this.hasBridgeConfigured()) {
      return { ok: false, error: "当前平台暂不支持内置伴看采集引擎（仅 macOS）" };
    }
    if (!this.inProcessBridge) {
      return { ok: false, error: "进程内伴看引擎未启动" };
    }
    if (signal?.aborted) {
      return { ok: false, error: "已取消伴看采集请求" };
    }
    const timeoutMs = Math.max(100, timeoutOverrideMs ?? this.host.getCinemaConfig().timeoutMs);
    const timeoutAc = new AbortController();
    const combinedAc = new AbortController();
    const forwardAbort = (reason: unknown) => {
      if (!combinedAc.signal.aborted) {
        combinedAc.abort(reason);
      }
    };
    const onCallerAbort = () => forwardAbort(signal?.reason ?? new Error("已取消伴看采集请求"));
    const onTimeoutAbort = () =>
      forwardAbort(new Error(`进程内伴看采集请求超时（${timeoutMs}ms）`));
    if (signal) {
      signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    timeoutAc.signal.addEventListener("abort", onTimeoutAbort, { once: true });
    const reqPromise = this.inProcessBridge.requestJson<T>(
      method,
      relPath,
      params,
      jsonBody,
      combinedAc.signal,
    );
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    try {
      return await Promise.race([
        reqPromise,
        new Promise<{ ok: false; error: string }>((resolve) => {
          timer = setTimeout(() => {
            timeoutAc.abort();
            resolve({ ok: false, error: `进程内伴看采集请求超时（${timeoutMs}ms）` });
          }, timeoutMs);
          timer.unref?.();
          if (signal) {
            onAbort = () => resolve({ ok: false, error: "已取消伴看采集请求" });
            signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
      timeoutAc.signal.removeEventListener("abort", onTimeoutAbort);
      if (signal) {
        signal.removeEventListener("abort", onCallerAbort);
        if (onAbort) signal.removeEventListener("abort", onAbort);
      }
    }
  }

  async fetchBridgeImage(
    relPath: string,
    localFallbackPath?: string,
    _signal?: AbortSignal,
  ): Promise<{ image: ToolResultImage; bytes: Uint8Array } | null> {
    if (!this.hasBridgeConfigured()) return null;
    const res = await this.inProcessBridge?.readImage(relPath);
    if (res && res.bytes.byteLength > 0 && res.bytes.byteLength <= DEFAULT_LLM_IMAGE_HARD_BYTES) {
      return {
        image: {
          type: "image",
          data: Buffer.from(res.bytes).toString("base64"),
          mimeType: res.mimeType,
        },
        bytes: res.bytes,
      };
    }
    if (this.host.allowLocalFileFallback && localFallbackPath && localFallbackPath.trim()) {
      try {
        const buf = new Uint8Array(await fs.readFile(localFallbackPath.trim()));
        const strictMime = detectImageMimeStrict(buf);
        if (strictMime && buf.byteLength > 0 && buf.byteLength <= DEFAULT_LLM_IMAGE_HARD_BYTES) {
          return {
            image: {
              type: "image",
              data: Buffer.from(buf).toString("base64"),
              mimeType: strictMime,
            },
            bytes: buf,
          };
        }
      } catch {
        // ignore
      }
    }
    return null;
  }

  /** 代理拉取最新动态分镜图二进制（支持 index=0/1，供 Flutter 跨端预览与快照展示） */
  async proxyLatestGridImage(
    _signal?: AbortSignal,
    index = 0,
  ): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
    if (!this.hasBridgeConfigured()) return null;
    const safeIndex = Number.isFinite(index) && index > 0 ? Math.trunc(index) : 0;
    const relPath = safeIndex > 0 ? `/api/grid.jpg?index=${safeIndex}` : "/api/grid.jpg";
    const res = await this.inProcessBridge?.readImage(relPath);
    if (!res || res.bytes.byteLength === 0 || res.bytes.byteLength > DEFAULT_LLM_IMAGE_HARD_BYTES) {
      return null;
    }
    return res;
  }

  /** 非破坏性探测进程内采集引擎健康态（用于抽屉与设置展示） */
  async probeBridgeStatus(_signal?: AbortSignal): Promise<CinemaBridgeStatus> {
    const cfg = this.host.getCinemaConfig();
    const canAutoStart = this.canAutoStart();
    const managedByServer = this.hasManagedProcess();
    const relayStats = this.host.getRelayStats();
    const common = {
      canAutoStart,
      managedByServer,
      relayEnabled: cfg.relayEnabled,
      relaySegmentsCount: relayStats.segmentsCount,
      relayChars: relayStats.totalChars,
      proactiveCommentEnabled: cfg.proactiveCommentEnabled,
    };
    if (!this.hasBridgeConfigured()) {
      return {
        configured: false,
        reachable: false,
        ...common,
        canAutoStart: false,
        error: "当前平台暂不支持内置伴看采集引擎（仅 macOS）",
      };
    }
    if (!this.inProcessBridge || !this.inProcessBridge.isRunning()) {
      return {
        configured: true,
        reachable: false,
        ...common,
      };
    }
    const res = await this.inProcessBridge.requestJson<CinemaBridgeHealth>("GET", "/health");
    if (!res.ok) {
      return {
        configured: true,
        reachable: false,
        ...common,
        error: res.error,
      };
    }
    return {
      configured: true,
      reachable: Boolean(res.data?.ok !== false),
      ...common,
      health: res.data,
    };
  }

  /**
   * 开启伴看前确保进程内采集引擎已就绪：
   * - 按需启动 InProcessCoWatchBridge；
   * - 若当前平台不支持或启动失败，返回可读 error，绝不阻断纯对话伴看。
   */
  async ensureBridgeStarted(
    signal?: AbortSignal,
    opts: { expectedGen?: number; requireActiveSession?: boolean } = {},
  ): Promise<{
    bridge: CinemaBridgeStatus;
    startedInProcessBridge: InProcessCoWatchBridge | null;
  }> {
    return this.launchMutex.runExclusive(async () => {
      const makeCancelled = (base?: CinemaBridgeStatus): CinemaBridgeStatus => {
        const cfg = this.host.getCinemaConfig();
        const relayStats = this.host.getRelayStats();
        return {
          ...(base ?? {
            configured: this.hasBridgeConfigured(),
            reachable: false,
            canAutoStart: this.canAutoStart(),
            relayEnabled: cfg.relayEnabled,
            relaySegmentsCount: relayStats.segmentsCount,
            relayChars: relayStats.totalChars,
            proactiveCommentEnabled: cfg.proactiveCommentEnabled,
            managedByServer: false,
          }),
          reachable: false,
          managedByServer: false,
          error: "已取消拉起伴看采集引擎",
        };
      };
      if (signal?.aborted || this.isBridgeStartStale(opts)) {
        return {
          bridge: makeCancelled(),
          startedInProcessBridge: null,
        };
      }

      const ac = new AbortController();
      const onExternalAbort = () => ac.abort();
      if (signal) {
        if (signal.aborted) ac.abort();
        else signal.addEventListener("abort", onExternalAbort, { once: true });
      }
      this.launchAbort = ac;

      try {
        const initial = await this.probeBridgeStatus(ac.signal);
        if (ac.signal.aborted || this.isBridgeStartStale(opts)) {
          return {
            bridge: makeCancelled(initial),
            startedInProcessBridge: null,
          };
        }
        if (initial.reachable || !initial.configured || !initial.canAutoStart) {
          return {
            bridge: initial,
            startedInProcessBridge: null,
          };
        }
        const wasRunningBefore = Boolean(this.inProcessBridge?.isRunning());
        let bridge = this.inProcessBridge;
        let createdOrStartedBridge: InProcessCoWatchBridge | null = null;
        try {
          if (!bridge) {
            const dataDir = this.host.deps.dataDir ? path.join(this.host.deps.dataDir, "cowatch") : undefined;
            bridge = new InProcessCoWatchBridge({
              dataDir,
              cowatchDir: this.host.deps.cowatchDir ? expandHomePath(this.host.deps.cowatchDir) : undefined,
              engineOpts: {
                resolveDramaAlias: (raw) => this.host.resolveCanonicalDrama(raw) || null,
              },
            });
            this.inProcessBridge = bridge;
          }
          if (!wasRunningBefore) {
            createdOrStartedBridge = bridge;
          }
          await bridge.startAsync(ac.signal);
          if (ac.signal.aborted || this.isBridgeStartStale(opts)) {
            await bridge.stop().catch(() => {});
            if (this.inProcessBridge === bridge && !this.injectedInProcessBridge) {
              this.inProcessBridge = null;
            }
            return {
              bridge: makeCancelled(initial),
              startedInProcessBridge: null,
            };
          }
          const probed = await this.probeBridgeStatus(ac.signal);
          if (ac.signal.aborted || this.isBridgeStartStale(opts)) {
            await bridge.stop().catch(() => {});
            if (this.inProcessBridge === bridge && !this.injectedInProcessBridge) {
              this.inProcessBridge = null;
            }
            return {
              bridge: makeCancelled(probed),
              startedInProcessBridge: null,
            };
          }
          return {
            bridge: probed,
            startedInProcessBridge: createdOrStartedBridge,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (bridge && !this.injectedInProcessBridge) {
            await bridge.stop().catch(() => {});
            if (this.inProcessBridge === bridge) {
              this.inProcessBridge = null;
            }
          }
          return {
            bridge: {
              ...initial,
              reachable: false,
              managedByServer: false,
              error: ac.signal.aborted || this.isBridgeStartStale(opts)
                ? "已取消拉起伴看采集引擎"
                : `进程内伴看采集引擎启动失败：${msg}`,
            },
            startedInProcessBridge: null,
          };
        }
      } finally {
        signal?.removeEventListener("abort", onExternalAbort);
        if (this.launchAbort === ac) {
          this.launchAbort = null;
        }
      }
    });
  }

  syncBridgeHealthIntoSession(
    active: ActivitySessionView,
    bridge: CinemaBridgeStatus,
    opts: {
      forceBroadcast?: boolean;
      updateLatestFrameUrl?: boolean;
      refreshHeartbeat?: boolean;
      overrideDrama?: string;
    } = {},
  ): ActivitySessionView | null {
    const nowMs = this.host.deps.clock.now();
    const health = bridge.health;
    const hasWindow = typeof health?.has_window === "boolean" ? health.has_window : undefined;
    const detectedDrama = opts.overrideDrama
      ? this.host.resolveUsableDrama(opts.overrideDrama)
      : this.host.resolveUsableDrama(health?.active_drama, hasWindow);
    const detectedEp = this.host.resolveUsableEpisodeTitle(health?.episode_title, hasWindow);
    const progress = (health?.progress || "").trim();
    const posSec = parseProgressToSec(progress);
    const contentMode = (health?.content_mode || "").trim();
    const contentModeOverride = (health?.content_mode_override || "").trim();
    const isPaused = typeof health?.is_paused === "boolean" ? health.is_paused : undefined;
    const windowOwner = hasWindow === false ? "" : (health?.window_owner || "").trim();
    const windowBundleId = hasWindow === false ? "" : (health?.window_bundle_id || "").trim();
    const nextTitle = detectedDrama || detectedEp || active.title;
    const nextTopic = detectedDrama ? normalizeTopicHint(detectedDrama) : active.topicHint;

    if (detectedDrama) {
      this.host.syncRelaySessionAndDrama(active.id, detectedDrama);
    }

    const metaPatch: Record<string, unknown> = {
      bridgeConnected: bridge.reachable,
      ...(bridge.managedByServer ? { bridgeManagedByServer: true } : {}),
      ...(detectedDrama ? { dramaName: detectedDrama } : {}),
      ...(bridge.reachable && hasWindow !== false
        ? {
            episodeTitle: detectedEp || undefined,
            progress: progress || undefined,
            positionSec: posSec,
            ...(windowOwner ? { windowOwner } : {}),
            ...(windowBundleId ? { windowBundleId } : {}),
          }
        : bridge.reachable && hasWindow === false
          ? {
              episodeTitle: undefined,
              progress: undefined,
              positionSec: undefined,
              windowOwner: undefined,
              windowBundleId: undefined,
            }
          : {
              ...(detectedEp ? { episodeTitle: detectedEp } : {}),
              ...(progress ? { progress } : {}),
              ...(posSec !== undefined ? { positionSec: posSec } : {}),
            }),
      ...(isPaused !== undefined
        ? { playbackState: isPaused ? "paused" : "playing", isPaused }
        : {}),
      ...(hasWindow !== undefined ? { hasWindow } : {}),
      ...(contentMode ? { contentMode } : {}),
      ...(contentModeOverride ? { contentModeOverride } : {}),
      audioRewindEnabled: this.host.getCinemaConfig().audioRewindEnabled,
      ...(typeof health?.audio_rewind_supported === "boolean"
        ? { audioRewindSupported: health.audio_rewind_supported }
        : {}),
      ...(bridge.reachable && opts.updateLatestFrameUrl
        ? { latestFrameUrl: `/api/v1/activities/cinema/grid?t=${nowMs}` }
        : {}),
    };

    const changedVisually =
      Boolean(opts.forceBroadcast) ||
      nextTitle !== active.title ||
      active.metadata.bridgeConnected !== bridge.reachable ||
      ((bridge.reachable || progress.length > 0) && progress !== String(active.metadata.progress ?? "")) ||
      (hasWindow !== undefined && hasWindow !== (active.metadata.hasWindow !== false)) ||
      (contentMode.length > 0 && contentMode !== String(active.metadata.contentMode ?? "")) ||
      (contentModeOverride.length > 0 &&
        contentModeOverride !== String(active.metadata.contentModeOverride ?? "")) ||
      active.metadata.audioRewindEnabled !== this.host.getCinemaConfig().audioRewindEnabled;

    return this.host.updateSessionMetadata(active.id, {
      title: nextTitle,
      topicHint: nextTopic,
      ...(opts.refreshHeartbeat ? { status: "active" as const, heartbeatAt: nowMs } : { heartbeatAt: active.lastHeartbeatAt }),
      metaPatch,
      broadcast: changedVisually,
    });
  }

  /** 启动或重连采集服务后同步 `/resume`、刷新健康快照并按需回写活跃会话元数据 */
  async recoverAndSyncBridge(
    opts: { onlyWhenReachable: boolean; requireActiveSession: boolean },
    signal?: AbortSignal,
  ): Promise<{
    recovered: boolean;
    bridge?: CinemaBridgeStatus;
    session?: ActivitySessionView | null;
  }> {
    const startGen = this.bridgeLifecycleGen;
    const guard = { expectedGen: startGen, requireActiveSession: opts.requireActiveSession };
    if (signal?.aborted || this.isBridgeStartStale(guard)) return { recovered: false };
    const cfg = this.host.getCinemaConfig();
    const {
      bridge: initialBridge,
      startedInProcessBridge,
    } = await this.ensureBridgeStarted(signal, guard);
    const cleanupOwnedIfUnchanged = async () => {
      await this.cleanupOwnedBridgeIfUnchanged({
        expectedGen: startGen,
        inProcessBridge: startedInProcessBridge,
        requireNoActiveStart: true,
      });
    };
    let bridge = initialBridge;
    if (signal?.aborted || this.isBridgeStartStale(guard)) {
      await cleanupOwnedIfUnchanged();
      return { recovered: false };
    }
    if (opts.onlyWhenReachable && !bridge.reachable) {
      return { recovered: false, bridge };
    }
    if (bridge.reachable && cfg.syncPauseResume && this.hasBridgeConfigured()) {
      await this.bridgeJson("POST", "/resume", undefined, signal).catch(() => {});
      await this.syncBridgeAudioRewind(cfg.audioRewindEnabled, signal).catch(() => {});
      if (signal?.aborted || this.isBridgeStartStale(guard)) {
        await cleanupOwnedIfUnchanged();
        return { recovered: false };
      }
      bridge = await this.probeBridgeStatus(signal);
    }
    if (signal?.aborted || this.isBridgeStartStale(guard)) {
      await cleanupOwnedIfUnchanged();
      return { recovered: false };
    }
    if (opts.onlyWhenReachable && !bridge.reachable) {
      return { recovered: false, bridge };
    }
    const latestActive = this.host.getActiveSession();
    if (!latestActive) {
      if (opts.requireActiveSession) {
        await cleanupOwnedIfUnchanged();
      }
      return {
        recovered: !opts.requireActiveSession && bridge.reachable,
        bridge,
        session: null,
      };
    }
    if (bridge.reachable) {
      this.host.setLastSentGridHash(null);
    }
    const session = this.syncBridgeHealthIntoSession(latestActive, bridge, {
      forceBroadcast: true,
      updateLatestFrameUrl: bridge.reachable,
      refreshHeartbeat: false,
    });
    return { recovered: bridge.reachable, bridge, session };
  }

  /** 服务端重启恢复：若库中仍有未结束的活跃伴看会话，自动拉起并重连本地采集服务，免用户手动关开 */
  async recoverOnBoot(signal?: AbortSignal): Promise<{
    recovered: boolean;
    bridge?: CinemaBridgeStatus;
    session?: ActivitySessionView | null;
  }> {
    if (this.shuttingDown || signal?.aborted) return { recovered: false };
    const active = this.host.getActiveSession();
    if (!active) return { recovered: false };
    return this.recoverAndSyncBridge(
      { onlyWhenReachable: false, requireActiveSession: true },
      signal,
    );
  }

  /** 运行期懒自愈：发消息或后台接力时发现采集服务离线，带冷却自动重拉一次 */
  async maybeAutoRecoverBridge(signal?: AbortSignal): Promise<boolean> {
    if (this.shuttingDown || signal?.aborted || this.host.getActiveEndingCount() > 0 || !this.host.getActiveSession()) {
      return false;
    }
    if (!this.canAutoStart()) return false;
    const nowMs = this.host.deps.clock.now();
    if (
      this.lastLazyAutoRecoverAttemptMs > 0 &&
      nowMs - this.lastLazyAutoRecoverAttemptMs < LAZY_AUTO_RECOVER_COOLDOWN_MS
    ) {
      return false;
    }
    this.lastLazyAutoRecoverAttemptMs = nowMs;
    const res = await this.recoverAndSyncBridge(
      { onlyWhenReachable: true, requireActiveSession: true },
      signal,
    );
    if (res.recovered) {
      this.recoveryCount += 1;
      (this.host.deps.logger ?? noopLogger).warn(
        "cinema",
        "cinema.bridge_recovered",
        "伴看采集桥接离线后已自动懒重连恢复",
        { code: "BRIDGE_RECOVERED" },
      );
      this.host.deps.telemetry?.recordRuntimeEvent({
        category: "upstream",
        name: "cowatch",
        status: "ok",
        code: "BRIDGE_RECOVERED",
        summary: "伴看采集桥接离线后自动恢复",
        metrics: { httpStatus: 200, retryCount: 1 },
      });
    }
    return res.recovered;
  }

  async syncBridgeAudioRewind(
    enabled?: boolean,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; enabled: boolean; error?: string }> {
    const flag = typeof enabled === "boolean" ? enabled : this.host.getCinemaConfig().audioRewindEnabled;
    if (!this.hasBridgeConfigured()) {
      return { ok: false, enabled: flag, error: "当前平台暂不支持内置伴看采集引擎（仅 macOS）" };
    }
    const res = await this.bridgeJson<{ ok?: boolean; audio_rewind_enabled?: boolean }>(
      "POST",
      "/set_audio_rewind",
      { enabled: flag ? "1" : "0" },
      signal,
    );
    const active = this.host.getActiveSession();
    if (active && active.metadata.audioRewindEnabled !== flag) {
      this.host.updateSessionMetadata(active.id, {
        heartbeatAt: active.lastHeartbeatAt,
        metaPatch: { audioRewindEnabled: flag },
        broadcast: true,
      });
    }
    if (!res.ok) {
      return { ok: false, enabled: flag, error: res.error };
    }
    return { ok: true, enabled: flag };
  }

  async fetchBridgeAudioClip(opts: {
    secondsAgo?: number;
    durationSec?: number;
    signal?: AbortSignal;
  } = {}): Promise<
    | {
        ok: true;
        bytes: Uint8Array;
        mimeType: string;
        durationSec: number;
        hasAudio: boolean;
        bufferedSec: number;
      }
    | {
        ok: false;
        code: "DISABLED" | "UNCONFIGURED" | "OUT_OF_RANGE" | "UNAVAILABLE" | "EMPTY";
        outOfRange?: boolean;
        error: string;
      }
  > {
    const cfg = this.host.getCinemaConfig();
    if (!cfg.audioRewindEnabled) {
      return { ok: false, code: "DISABLED", error: "伴看音频回溯当前已在设置中关闭" };
    }
    const secondsAgo =
      typeof opts.secondsAgo === "number" && Number.isFinite(opts.secondsAgo) && opts.secondsAgo >= 0
        ? Math.round(opts.secondsAgo * 10) / 10
        : 0;
    const durationSec =
      typeof opts.durationSec === "number" && Number.isFinite(opts.durationSec)
        ? Math.max(5, Math.min(30, Math.round(opts.durationSec)))
        : 15;
    if (secondsAgo > 65) {
      return {
        ok: false,
        code: "OUT_OF_RANGE",
        outOfRange: true,
        error: "伴看音频缓存仅保留最近 60 秒，请求时刻已超出范围",
      };
    }
    if (!this.hasBridgeConfigured()) {
      return { ok: false, code: "UNCONFIGURED", error: "当前平台暂不支持内置伴看采集引擎（仅 macOS）" };
    }
    if (!this.inProcessBridge) {
      return { ok: false, code: "UNAVAILABLE", error: "进程内伴看引擎未启动" };
    }
    return this.inProcessBridge.extractAudioClip({ secondsAgo, durationSec });
  }

  /** 供客户端伴看条与全屏悬浮窗一键捞回刚刚剧声并落盘 media/ 挂到待发区 */
  async captureAudioClipToMedia(opts: {
    secondsAgo?: number;
    durationSec?: number;
    signal?: AbortSignal;
  } = {}): Promise<
    | {
        ok: true;
        hash: string;
        url: string;
        mimeType: string;
        durationSec: number;
        hasAudio: boolean;
        bufferedSec: number;
        source: "system_audio";
      }
    | {
        ok: false;
        status: number;
        code: string;
        error: string;
      }
  > {
    const active = this.host.getActiveCoWatchSession();
    if (!active) {
      return {
        ok: false,
        status: 409,
        code: "NO_ACTIVE_CINEMA",
        error: "当前没有开启观影伴看，无法回溯伴看剧声。",
      };
    }
    if (!this.host.getCinemaConfig().audioRewindEnabled) {
      return {
        ok: false,
        status: 409,
        code: "AUDIO_REWIND_DISABLED",
        error: "伴看音频回溯已在设置中关闭。",
      };
    }
    if (!this.host.deps.media) {
      return {
        ok: false,
        status: 500,
        code: "MEDIA_UNAVAILABLE",
        error: "媒体存储未就绪。",
      };
    }
    const clip = await this.fetchBridgeAudioClip(opts);
    if (!clip.ok) {
      const status =
        clip.code === "DISABLED"
          ? 409
          : clip.code === "OUT_OF_RANGE"
            ? 410
            : clip.code === "EMPTY"
              ? 404
              : 502;
      return { ok: false, status, code: clip.code, error: clip.error };
    }
    if (!clip.hasAudio) {
      return {
        ok: false,
        status: 422,
        code: "SILENT_AUDIO",
        error: "刚才这段伴看音频没有检测到明显声音（可能处于暂停或静音）。",
      };
    }
    const saved = await this.host.deps.media.save({
      bytes: clip.bytes,
      mimeType: clip.mimeType,
      origin: "system_audio",
      nowMs: this.host.deps.clock.now(),
      activitySessionId: active.id,
    });
    return {
      ok: true,
      hash: saved.hash,
      url: saved.url,
      mimeType: clip.mimeType,
      durationSec: Math.max(1, Math.round(clip.durationSec)),
      hasAudio: true,
      bufferedSec: clip.bufferedSec,
      source: "system_audio",
    };
  }

  async listBridgeWindows(signal?: AbortSignal): Promise<CinemaBridgeWindow[]> {
    const res = await this.bridgeJson<{ windows?: unknown }>("GET", "/windows", undefined, signal);
    if (!res.ok || !Array.isArray(res.data?.windows)) return [];
    return res.data.windows
      .filter((w): w is Record<string, unknown> => Boolean(w && typeof w === "object"))
      .map((w) => ({
        window_id: Number(w.window_id ?? 0),
        owner: String(w.owner ?? ""),
        ...(typeof w.bundle_id === "string" && w.bundle_id.trim()
          ? { bundle_id: w.bundle_id.trim() }
          : {}),
        title: String(w.title ?? ""),
        ...(typeof w.width === "number" ? { width: w.width } : {}),
        ...(typeof w.height === "number" ? { height: w.height } : {}),
      }))
      .filter((w) => Number.isFinite(w.window_id) && w.window_id > 0);
  }

  async listBridgeWindowsWithState(signal?: AbortSignal): Promise<{
    windows: CinemaBridgeWindow[];
    activeWindowId: number | null;
    selectionMode: "auto" | "manual" | null;
  }> {
    const [windows, stateRes] = await Promise.all([
      this.listBridgeWindows(signal),
      this.bridgeJson<{
        active_window?: { window_id?: unknown; selection_mode?: unknown } | null;
      }>("GET", "/api/state", undefined, signal, Math.min(this.host.getCinemaConfig().timeoutMs, 1500)).catch(
        () => ({ ok: false as const, error: "state unavailable" }),
      ),
    ]);
    let activeWindowId: number | null = null;
    let selectionMode: "auto" | "manual" | null = null;
    if (stateRes.ok && stateRes.data?.active_window && typeof stateRes.data.active_window === "object") {
      const rawWid = Number(stateRes.data.active_window.window_id ?? 0);
      if (Number.isFinite(rawWid) && rawWid > 0) {
        activeWindowId = rawWid;
      }
      const rawMode = String(stateRes.data.active_window.selection_mode ?? "").trim().toLowerCase();
      if (rawMode === "auto" || rawMode === "manual") {
        selectionMode = rawMode;
      }
    }
    return { windows, activeWindowId, selectionMode };
  }

  async selectBridgeWindow(
    windowId: number,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
    const res =
      windowId <= 0
        ? await this.bridgeJson<Record<string, unknown>>("POST", "/auto_window", undefined, signal)
        : await this.bridgeJson<Record<string, unknown>>(
            "POST",
            "/select_window",
            { id: String(Math.floor(windowId)) },
            signal,
          );
    if (!res.ok) return { ok: false, error: res.error };
    const success = res.data.success !== false;
    if (success) {
      this.host.setLastSentGridHash(null);
      const drama =
        typeof res.data.active_drama === "string"
          ? this.host.resolveUsableDrama(res.data.active_drama)
          : "";
      const active = this.host.getActiveSession();
      if (active) {
        const bridge = await this.probeBridgeStatus(signal);
        if (bridge.reachable) {
          this.syncBridgeHealthIntoSession(active, bridge, {
            forceBroadcast: true,
            updateLatestFrameUrl: true,
            refreshHeartbeat: true,
            overrideDrama: drama || undefined,
          });
        } else if (drama) {
          this.host.syncRelaySessionAndDrama(active.id, drama);
          this.host.updateSessionMetadata(active.id, {
            title: drama,
            topicHint: normalizeTopicHint(drama),
            metaPatch: { dramaName: drama },
            broadcast: true,
          });
        }
      }
    }
    return { ok: success, data: res.data, ...(success ? {} : { error: String(res.data.error ?? "切换窗口失败") }) };
  }

  async setBridgeMode(
    mode: "auto" | "drama" | "variety",
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
    const res = await this.bridgeJson<Record<string, unknown>>("POST", "/set_mode", { mode }, signal);
    if (!res.ok) return { ok: false, error: res.error };
    const success = res.data.success !== false;
    const active = this.host.getActiveSession();
    if (success && active) {
      this.host.updateSessionMetadata(active.id, {
        metaPatch: {
          contentMode: res.data.content_mode ?? mode,
          contentModeOverride: res.data.content_mode_override ?? mode,
        },
        broadcast: true,
      });
    }
    return { ok: success, data: res.data, ...(success ? {} : { error: String(res.data.error ?? "切换模式失败") }) };
  }
}
