import { mergeCinemaConfig, type CinemaConfig } from "../core/config.ts";
import { AsyncMutex } from "../core/mutex.ts";
import { ulid } from "../core/ulid.ts";
import type { ToolRegistry, ToolResultImage } from "../tools/registry.ts";
import { CinemaBridgeProxy } from "./cinema/bridge_proxy.ts";
import { CinemaCharactersManager } from "./cinema/characters.ts";
import { GRID_MAX_PANELS_PER_IMAGE } from "./cinema/cowatch/config.ts";
import { CinemaRelayController } from "./cinema/relay.ts";
import { registerCinemaTools } from "./cinema/tools.ts";
import {
  AUTO_END_AFTER_MS,
  buildCinemaBaseConstraintLines,
  buildRecentRelayTimeline,
  extractRelayTimelineText,
  extractStructuredCharacters,
  extractVerifiedCharacters,
  formatCinemaAttachedGridNote,
  getCinemaWatchMode,
  isCinemaProactiveWakeReason,
  isCinemaSoloSession,
  normalizeTopicHint,
  parseProgressToSec,
  rowToView,
  SLEEP_AUTO_END_AFTER_MS,
  STALE_AFTER_MS,
  trimRelayFallbackText,
  type ActiveActivityProvider,
  type ActiveActivityTurnContext,
  type ActivitySessionRow,
  type ActivitySessionStatus,
  type ActivitySessionView,
  type CinemaActivityPluginDeps,
  type CinemaBridgeStatus,
  type CinemaBridgeWindow,
  type CinemaCharacterImportItem,
  type CinemaCharacterImportResult,
  type CinemaCharacterItem,
  type CinemaCharacterProposal,
  type CinemaPendingRelaySegment,
  type CinemaPluginHost,
  type CinemaProposalDecision,
  type CinemaPullPack,
  type CinemaRelayHarvestResult,
  type CinemaSoloRelaySegment,
  type CinemaTurnSnapshot,
  type CinemaWatchMode,
} from "./cinema/types_and_helpers.ts";
import { isPlaceholderCinemaTitle, normalizeMatchKey } from "./hub/types.ts";

export {
  getCinemaWatchMode,
  isCinemaSoloSession,
  normalizeTopicHint,
  type ActiveActivityProvider,
  type ActiveActivityTurnContext,
  type ActivitySessionStatus,
  type ActivitySessionView,
  type CinemaActivityPluginDeps,
  type CinemaBridgeHealth,
  type CinemaBridgeStatus,
  type CinemaBridgeWindow,
  type CinemaCharacterImportItem,
  type CinemaCharacterImportResult,
  type CinemaCharacterItem,
  type CinemaCharacterProposal,
  type CinemaCharacterProposalKind,
  type CinemaEndedSummary,
  type CinemaProposalDecision,
  type CinemaRelayDigester,
  type CinemaRelayHarvestResult,
  type CinemaRelaySynopsisRefresher,
  type CinemaSoloRelaySegment,
  type CinemaTurnSnapshot,
  type CinemaWatchMode,
} from "./cinema/types_and_helpers.ts";

/**
 * 内置观影伴看插件（Spec 03 §4.3）：
 * - 持久化观影会话到 SQLite `activity_sessions`（支持单活跃活动互斥、重启恢复与防误结束巡检）；
 * - 进程内直连 `InProcessCoWatchBridge`（纯 TS 引擎 + macOS Swift 守护进程），在用户每轮发消息时零延迟前置注入动态分镜图与时间轴；
 * - 注册 Tier 2 观影专属工具（不改 Tier 1 Static Prefix `tools[]`，零破坏 Prompt Cache）。
 */
export class CinemaActivityPlugin implements ActiveActivityProvider {
  readonly slug = "cinema";
  readonly name = "观影伴看";

  private readonly allowLocalFileFallback: boolean;
  private readonly allowAutoSpawn: boolean;
  private readonly startMutex = new AsyncMutex();
  /** 正在执行 end() 的并发计数：阻止期间的定时接力或对话上下文把已停掉的采集桥接“复活” */
  private activeEndingCount = 0;
  /** 正在执行 start()（含拉起桥接至落库前）的并发计数：避免过期自愈误杀尚未落库的新会话进程 */
  private activeStartingCount = 0;
  /** 按 sessionId 追踪在途 end()：并发连点/跨端/巡检重复结束直接复用同一收尾结果，不报假错、不重复 /pull */
  private readonly endingSessions = new Map<
    string,
    Promise<{ ok: true; sessionId: string; endedAt: number } | { ok: false; error: string }>
  >();
  private lastSentGridHash: string | null = null;
  private readonly dramaAliasMap = new Map<string, string>();
  private readonly host: CinemaPluginHost;
  private readonly bridgeProxy: CinemaBridgeProxy;
  private readonly characters: CinemaCharactersManager;
  private readonly relay: CinemaRelayController;

  constructor(private readonly deps: CinemaActivityPluginDeps) {
    this.allowLocalFileFallback = deps.allowLocalFileFallback !== false;
    this.allowAutoSpawn = deps.allowAutoSpawn !== false;
    this.host = {
      slug: this.slug,
      deps: this.deps,
      allowLocalFileFallback: this.allowLocalFileFallback,
      allowAutoSpawn: this.allowAutoSpawn,
      getCinemaConfig: () => this.getCinemaConfig(),
      getActiveSession: () => this.getActiveSession(),
      getActiveCoWatchSession: () => this.getActiveCoWatchSession(),
      getSessionById: (id) => this.getSessionById(id),
      updateSessionMetadata: (sessionId, opts) => this.updateSessionMetadata(sessionId, opts),
      resolveCanonicalDrama: (rawDrama) => this.resolveCanonicalDrama(rawDrama),
      resolveUsableDrama: (rawDrama, hasWindow) => this.resolveUsableDrama(rawDrama, hasWindow),
      resolveUsableEpisodeTitle: (rawEp, hasWindow) =>
        this.resolveUsableEpisodeTitle(rawEp, hasWindow),
      resolveCurrentDramaName: (overrideDrama) => this.resolveCurrentDramaName(overrideDrama),
      setLastSentGridHash: (hash) => {
        this.lastSentGridHash = hash;
      },
      getActiveEndingCount: () => this.activeEndingCount,
      getActiveStartingCount: () => this.activeStartingCount,
      getRelayStats: () => this.relay.getRelayStats(),
      syncRelaySessionAndDrama: (sessionId, dramaName) =>
        this.relay.syncRelaySessionAndDrama(sessionId, dramaName),
      clearProposals: () => this.characters.clearProposals(),
      clearProposalsForOtherDrama: (nextDrama) =>
        this.characters.clearProposalsForOtherDrama(nextDrama),
      syncCharactersIntoActiveSession: (rawCharacters, dramaHint) =>
        this.characters.syncCharactersIntoActiveSession(rawCharacters, dramaHint),
      hasBridgeConfigured: () => this.bridgeProxy.hasBridgeConfigured(),
      isBridgeRunning: () => this.bridgeProxy.isBridgeRunning(),
      bridgeJson: (method, relPath, params, signal, timeoutOverrideMs, jsonBody) =>
        this.bridgeProxy.bridgeJson(method, relPath, params, signal, timeoutOverrideMs, jsonBody),
      fetchBridgeImage: (relPath, localFallbackPath, signal) =>
        this.bridgeProxy.fetchBridgeImage(relPath, localFallbackPath, signal),
      readBridgeImage: (relPath) => this.bridgeProxy.readBridgeImage(relPath),
      probeBridgeStatus: (signal) => this.bridgeProxy.probeBridgeStatus(signal),
      maybeAutoRecoverBridge: (signal) => this.bridgeProxy.maybeAutoRecoverBridge(signal),
      fetchBridgeAudioClip: (opts) => this.bridgeProxy.fetchBridgeAudioClip(opts),
      listBridgeWindows: (signal) => this.bridgeProxy.listBridgeWindows(signal),
      selectBridgeWindow: (windowId, signal) =>
        this.bridgeProxy.selectBridgeWindow(windowId, signal),
      setBridgeMode: (mode, signal) => this.bridgeProxy.setBridgeMode(mode, signal),
      listCharacters: (drama, signal) => this.characters.listCharacters(drama, signal),
      enqueueCharacterProposal: (proposal, dedupePredicate) =>
        this.characters.enqueueProposal(proposal, dedupePredicate),
    };
    this.bridgeProxy = new CinemaBridgeProxy(this.host);
    this.characters = new CinemaCharactersManager(this.host);
    this.relay = new CinemaRelayController(this.host);
  }

  /** 兼容测试反射读取 pendingRelaySegments */
  private get pendingRelaySegments(): CinemaPendingRelaySegment[] {
    return this.relay.pendingRelaySegments;
  }

  /** 兼容测试反射调用 syncBridgeHealthIntoSession */
  private syncBridgeHealthIntoSession(
    active: ActivitySessionView,
    bridge: CinemaBridgeStatus,
    opts?: {
      forceBroadcast?: boolean;
      updateLatestFrameUrl?: boolean;
      refreshHeartbeat?: boolean;
      overrideDrama?: string;
    },
  ): ActivitySessionView | null {
    return this.bridgeProxy.syncBridgeHealthIntoSession(active, bridge, opts);
  }

  /** 兼容测试反射调用 bridgeJson */
  private bridgeJson<T>(
    method: "GET" | "POST",
    relPath: string,
    params?: Record<string, string>,
    signal?: AbortSignal,
    timeoutOverrideMs?: number,
    jsonBody?: Record<string, unknown>,
  ) {
    return this.bridgeProxy.bridgeJson<T>(method, relPath, params, signal, timeoutOverrideMs, jsonBody);
  }

  private getCinemaConfig(): CinemaConfig {
    return mergeCinemaConfig(this.deps.getConfig().cinema);
  }

  // ── 桥接代理委托 ─────────────────────────────────────────────────────────

  hasManagedProcess(): boolean {
    return this.bridgeProxy.hasManagedProcess();
  }

  getDiagnosticsSnapshot(): { active: boolean; bridgeRunning: boolean; recoveryCount: number } {
    return {
      active: Boolean(this.getActiveSession()),
      bridgeRunning: this.bridgeProxy.isBridgeRunning(),
      recoveryCount: this.bridgeProxy.getRecoveryCount(),
    };
  }

  stopManagedBridge(opts: { shutdown?: boolean } = {}): Promise<void> {
    return this.bridgeProxy.stopManagedBridge(opts);
  }

  proxyLatestGridImage(
    signal?: AbortSignal,
    index = 0,
  ): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
    return this.bridgeProxy.proxyLatestGridImage(signal, index);
  }

  probeBridgeStatus(signal?: AbortSignal): Promise<CinemaBridgeStatus> {
    return this.bridgeProxy.probeBridgeStatus(signal);
  }

  recoverOnBoot(signal?: AbortSignal): Promise<{
    recovered: boolean;
    bridge?: CinemaBridgeStatus;
    session?: ActivitySessionView | null;
  }> {
    return this.bridgeProxy.recoverOnBoot(signal);
  }

  syncBridgeAudioRewind(
    enabled?: boolean,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; enabled: boolean; error?: string }> {
    return this.bridgeProxy.syncBridgeAudioRewind(enabled, signal);
  }

  fetchBridgeAudioClip(
    opts: {
      secondsAgo?: number;
      durationSec?: number;
      signal?: AbortSignal;
    } = {},
  ) {
    return this.bridgeProxy.fetchBridgeAudioClip(opts);
  }

  captureAudioClipToMedia(
    opts: {
      secondsAgo?: number;
      durationSec?: number;
      signal?: AbortSignal;
    } = {},
  ) {
    return this.bridgeProxy.captureAudioClipToMedia(opts);
  }

  listBridgeWindows(signal?: AbortSignal): Promise<CinemaBridgeWindow[]> {
    return this.bridgeProxy.listBridgeWindows(signal);
  }

  listBridgeWindowsWithState(signal?: AbortSignal): Promise<{
    windows: CinemaBridgeWindow[];
    activeWindowId: number | null;
    selectionMode: "auto" | "manual" | null;
  }> {
    return this.bridgeProxy.listBridgeWindowsWithState(signal);
  }

  selectBridgeWindow(
    windowId: number,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
    return this.bridgeProxy.selectBridgeWindow(windowId, signal);
  }

  setBridgeMode(
    mode: "auto" | "drama" | "variety",
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
    return this.bridgeProxy.setBridgeMode(mode, signal);
  }

  // ── 角色档案与定妆照提案委托 ─────────────────────────────────────────────

  listProposals(): CinemaCharacterProposal[] {
    return this.characters.listProposals();
  }

  listCharacters(
    drama?: string,
    signal?: AbortSignal,
  ): Promise<{
    bridgeOk: boolean;
    error?: string;
    status?: number;
    drama: string;
    characters: CinemaCharacterItem[];
    proposals: CinemaCharacterProposal[];
  }> {
    return this.characters.listCharacters(drama, signal);
  }

  removeCharacter(
    name: string,
    drama?: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; error?: string }> {
    return this.characters.removeCharacter(name, drama, signal);
  }

  importCharacters(
    opts: {
      drama?: string;
      overwriteAvatar?: boolean;
      items: CinemaCharacterImportItem[];
    },
    signal?: AbortSignal,
  ): Promise<CinemaCharacterImportResult> {
    return this.characters.importCharacters(opts, signal);
  }

  proxyCharacterAvatar(
    name: string,
    drama?: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
    return this.characters.proxyCharacterAvatar(name, drama, signal);
  }

  getProposalPreviewImage(
    proposalId: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
    return this.characters.getProposalPreviewImage(proposalId, signal);
  }

  decideProposal(
    proposalId: string,
    decision: CinemaProposalDecision,
    signal?: AbortSignal,
  ) {
    return this.characters.decideProposal(proposalId, decision, signal);
  }

  // ── 接力收割状态机委托 ───────────────────────────────────────────────────

  getRelayStats(): { segmentsCount: number; totalChars: number; watermarkSeq: number } {
    return this.relay.getRelayStats();
  }

  harvestRelayIfNeeded(signal?: AbortSignal): Promise<CinemaRelayHarvestResult> {
    return this.relay.harvestRelayIfNeeded(signal);
  }

  acknowledgeRelayUpTo(watermarkSeq: number): Promise<void> {
    return this.relay.acknowledgeRelayUpTo(watermarkSeq);
  }

  // ── 剧名规范化与别名绑定 ─────────────────────────────────────────────────

  private resolveCanonicalDrama(rawDrama?: string): string {
    const clean = (rawDrama ?? "").trim();
    if (!clean) return "";
    const key = normalizeMatchKey(clean);
    if (key) {
      const local = this.dramaAliasMap.get(key);
      if (local) return local;
    }
    const ext = this.deps.resolveCanonicalDrama?.(clean)?.trim();
    if (ext) return ext;
    return clean;
  }

  /** 将原始文件名/乱剧名永久映射到规范片名，并同步活跃会话与底层 cowatch 引擎 */
  async bindDramaAlias(
    sourceAlias: string | undefined,
    canonicalDrama: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; drama: string }> {
    const cleanCanonical = canonicalDrama.trim();
    if (!cleanCanonical || isPlaceholderCinemaTitle(cleanCanonical)) {
      return { ok: false, drama: "" };
    }
    const rawAlias = (sourceAlias ?? "").trim();
    const cleanAlias = rawAlias && !isPlaceholderCinemaTitle(rawAlias) ? rawAlias : "";
    const canonicalKey = normalizeMatchKey(cleanCanonical);
    const aliasKey = cleanAlias ? normalizeMatchKey(cleanAlias) : "";
    if (aliasKey && aliasKey !== canonicalKey) {
      this.dramaAliasMap.set(aliasKey, cleanCanonical);
    }

    const active = this.getActiveSession();
    const rawPrevDrama =
      (typeof active?.metadata?.dramaName === "string" && active.metadata.dramaName.trim()) ||
      active?.title ||
      this.relay.getRelayDramaName();
    const prevDrama = rawPrevDrama && !isPlaceholderCinemaTitle(rawPrevDrama) ? rawPrevDrama : "";
    const prevKey = prevDrama ? normalizeMatchKey(prevDrama) : "";
    if (prevKey && prevKey !== canonicalKey) {
      this.dramaAliasMap.set(prevKey, cleanCanonical);
    }
    // 传递性更新旧映射（例如此前 A -> 错绑名，现重绑 错绑名 -> 规范名 时，同步改写 A -> 规范名），避免上下层别名表分叉
    const replacedTargetKeys = new Set<string>();
    if (aliasKey && aliasKey !== canonicalKey) replacedTargetKeys.add(aliasKey);
    if (prevKey && prevKey !== canonicalKey) replacedTargetKeys.add(prevKey);
    if (replacedTargetKeys.size > 0) {
      for (const [k, v] of this.dramaAliasMap.entries()) {
        if (k === canonicalKey) continue;
        const valKey = normalizeMatchKey(v);
        if (valKey && replacedTargetKeys.has(valKey)) {
          this.dramaAliasMap.set(k, cleanCanonical);
        }
      }
    }

    const effectiveAlias = cleanAlias || prevDrama;
    if (this.bridgeProxy.hasBridgeConfigured()) {
      await this.bridgeProxy.bridgeJson(
        "POST",
        "/switch_drama",
        undefined,
        signal,
        undefined,
        {
          drama: cleanCanonical,
          ...(effectiveAlias ? { alias: effectiveAlias } : {}),
        },
      ).catch(() => {});
    }

    if (active) {
      this.relay.setRelayDramaName(cleanCanonical);
      this.updateSessionMetadata(active.id, {
        title: cleanCanonical,
        topicHint: normalizeTopicHint(cleanCanonical),
        heartbeatAt: active.lastHeartbeatAt,
        metaPatch: {
          dramaName: cleanCanonical,
        },
        broadcast: true,
      });
    } else {
      this.relay.setRelayDramaName(cleanCanonical);
    }

    return { ok: true, drama: cleanCanonical };
  }

  private resolveUsableDrama(rawDrama?: string, hasWindow?: boolean): string {
    if (hasWindow === false) return "";
    const clean = this.resolveCanonicalDrama(rawDrama);
    return clean && !isPlaceholderCinemaTitle(clean) ? clean : "";
  }

  private resolveUsableEpisodeTitle(rawEp?: string, hasWindow?: boolean): string {
    if (hasWindow === false) return "";
    const clean = (rawEp ?? "").trim();
    return clean && !isPlaceholderCinemaTitle(clean) ? clean : "";
  }

  private resolveCurrentDramaName(overrideDrama?: string): string {
    const clean = (overrideDrama ?? "").trim();
    if (clean) return this.resolveUsableDrama(clean);
    const active = this.getActiveSession();
    const metaDrama = typeof active?.metadata?.dramaName === "string" ? active.metadata.dramaName.trim() : "";
    const resolved = metaDrama || active?.title || this.relay.getRelayDramaName() || "";
    return this.resolveUsableDrama(resolved);
  }

  // ── 会话持久化与每轮观影上下文 ───────────────────────────────────────────

  /** 返回当前任意活跃（active/stale）活动会话 */
  getAnyActiveSession(): ActivitySessionView | null {
    const row = this.deps.db
      .query(
        `SELECT * FROM activity_sessions
         WHERE status IN ('active', 'stale')
         ORDER BY started_at DESC
         LIMIT 1`,
      )
      .get() as ActivitySessionRow | null;
    return row ? rowToView(row) : null;
  }

  /** 返回当前活跃的 cinema 观影会话（含一起看与独看记录，供控制面与进度/剧情管道读取） */
  getActiveSession(): ActivitySessionView | null {
    const row = this.deps.db
      .query(
        `SELECT * FROM activity_sessions
         WHERE slug = 'cinema' AND status IN ('active', 'stale')
         ORDER BY started_at DESC
         LIMIT 1`,
      )
      .get() as ActivitySessionRow | null;
    return row ? rowToView(row) : null;
  }

  /** 返回当前活跃的「一起看」伴看会话（独看记录 solo 返回 null，用于对话注入与聊天隔离） */
  getActiveCoWatchSession(): ActivitySessionView | null {
    const active = this.getActiveSession();
    return active && !isCinemaSoloSession(active) ? active : null;
  }

  /** 运行中热切换观影模式（solo ↔ together），不断前情、不重选窗口 */
  async setWatchMode(
    nextMode: CinemaWatchMode,
    opts: { sessionId?: string } = {},
  ): Promise<
    | { ok: true; watchMode: CinemaWatchMode; session: ActivitySessionView; changed: boolean }
    | { ok: false; code: "NO_ACTIVE_SESSION"; error: string }
  > {
    const target = opts.sessionId ? this.getSessionById(opts.sessionId) : this.getActiveSession();
    if (!target || target.status === "ended" || target.slug !== "cinema") {
      return { ok: false, code: "NO_ACTIVE_SESSION", error: "当前没有进行中的观影会话" };
    }
    if (this.endingSessions.has(target.id)) {
      return { ok: false, code: "NO_ACTIVE_SESSION", error: "当前观影会话正在结束中" };
    }
    const prevMode = getCinemaWatchMode(target);
    if (prevMode === nextMode) {
      return { ok: true, watchMode: nextMode, session: target, changed: false };
    }
    const metaPatch: Record<string, unknown> = {
      watchMode: nextMode,
      ...(nextMode === "solo" ? { overlayMode: false } : {}),
    };
    const nextTitle =
      target.title === "独看记录" && nextMode === "together"
        ? "一起看视频"
        : target.title === "一起看视频" && nextMode === "solo"
          ? "独看记录"
          : target.title;
    const updated = this.updateSessionMetadata(target.id, {
      title: nextTitle,
      status: "active",
      heartbeatAt: this.deps.clock.now(),
      metaPatch,
      broadcast: true,
    });
    if (nextMode === "solo") {
      await this.characters.clearProposals();
    }
    return {
      ok: true,
      watchMode: nextMode,
      session: updated ?? target,
      changed: true,
    };
  }

  /**
   * 同步桌面端全屏影院悬浮伴看态（overlayMode）：
   * 仅更新活跃会话 metadata 并广播，不刷新 last_heartbeat_at 以防干扰防误结束巡检。
   * 独看记录模式强制关闭悬浮窗。
   */
  setOverlayMode(enabled: boolean, sessionId?: string): ActivitySessionView | null {
    const active = this.getActiveSession();
    if (!active) return null;
    if (sessionId && sessionId.trim() && active.id !== sessionId.trim()) {
      return null;
    }
    const prev = active.metadata.overlayMode === true;
    const next = isCinemaSoloSession(active) ? false : Boolean(enabled);
    if (prev === next) return active;
    return (
      this.updateSessionMetadata(active.id, {
        metaPatch: { overlayMode: next },
        broadcast: true,
      }) ?? active
    );
  }

  private getSessionById(id: string): ActivitySessionView | null {
    const row = this.deps.db
      .query("SELECT * FROM activity_sessions WHERE id = ?")
      .get(id) as ActivitySessionRow | null;
    return row ? rowToView(row) : null;
  }

  private updateSessionMetadata(
    sessionId: string,
    opts: {
      title?: string;
      topicHint?: string;
      status?: ActivitySessionStatus;
      heartbeatAt?: number;
      metaPatch?: Record<string, unknown>;
      broadcast?: boolean;
    },
  ): ActivitySessionView | null {
    const existing = this.getSessionById(sessionId);
    if (!existing) return null;
    const nextTitle = opts.title && opts.title.trim() ? opts.title.trim() : existing.title;
    const nextTopic = opts.topicHint && opts.topicHint.trim() ? opts.topicHint.trim() : existing.topicHint;
    const nextStatus = opts.status ?? existing.status;
    const nextHb = opts.heartbeatAt ?? existing.lastHeartbeatAt;
    const nextMeta = opts.metaPatch ? { ...existing.metadata, ...opts.metaPatch } : existing.metadata;

    this.deps.db
      .query(
        `UPDATE activity_sessions
         SET title = ?, topic_hint = ?, status = ?, last_heartbeat_at = ?, metadata = ?
         WHERE id = ?`,
      )
      .run(nextTitle, nextTopic, nextStatus, nextHb, JSON.stringify(nextMeta), sessionId);

    const updated = this.getSessionById(sessionId);
    if (opts.broadcast && updated) {
      this.deps.onSessionUpdated?.(updated);
    }
    return updated;
  }

  /** 开启一场观影会话（支持 together 一起看 / solo 独看记录；按需自动拉起本地采集服务） */
  async start(opts: {
    title?: string;
    source?: string;
    season?: number;
    episode?: number;
    durationSec?: number;
    topicHint?: string;
    mode?: CinemaWatchMode;
    signal?: AbortSignal;
  } = {}): Promise<
    | { ok: true; session: ActivitySessionView; bridge: CinemaBridgeStatus }
    | { ok: false; code: "ACTIVITY_ALREADY_ACTIVE"; activeSession: ActivitySessionView }
    | { ok: false; code: "START_ABORTED"; message: string }
  > {
    if (opts.signal?.aborted || this.bridgeProxy.isShuttingDown()) {
      return { ok: false, code: "START_ABORTED", message: "已取消开启观影伴看" };
    }
    const watchMode: CinemaWatchMode = opts.mode === "solo" ? "solo" : "together";
    return this.startMutex.runExclusive(async () => {
      if (opts.signal?.aborted || this.bridgeProxy.isShuttingDown()) {
        return { ok: false, code: "START_ABORTED", message: "已取消开启观影伴看" };
      }
      await this.bridgeProxy.waitForActiveStop();
      if (opts.signal?.aborted || this.bridgeProxy.isShuttingDown()) {
        return { ok: false, code: "START_ABORTED", message: "已取消开启观影伴看" };
      }
      const existing = this.getAnyActiveSession();
      if (existing) {
        return { ok: false, code: "ACTIVITY_ALREADY_ACTIVE", activeSession: existing };
      }

      this.activeStartingCount += 1;
      try {
        const startGen = this.bridgeProxy.getLifecycleGen();
        const cfg = this.getCinemaConfig();
        const {
          bridge: initialBridge,
          startedInProcessBridge,
        } = await this.bridgeProxy.ensureBridgeStarted(opts.signal, { expectedGen: startGen });
        let bridge = initialBridge;
        const cleanupNewlyStartedBridge = async () => {
          await this.bridgeProxy.cleanupOwnedBridgeIfUnchanged({
            expectedGen: startGen,
            inProcessBridge: startedInProcessBridge,
          });
        };
        if (opts.signal?.aborted || this.bridgeProxy.isShuttingDown() || this.bridgeProxy.getLifecycleGen() !== startGen) {
          await cleanupNewlyStartedBridge();
          return { ok: false, code: "START_ABORTED", message: "已取消开启观影伴看" };
        }
        if (bridge.reachable && cfg.syncPauseResume && this.bridgeProxy.hasBridgeConfigured()) {
          await this.bridgeProxy.bridgeJson("POST", "/resume", undefined, opts.signal).catch(() => {});
          await this.bridgeProxy.syncBridgeAudioRewind(cfg.audioRewindEnabled, opts.signal).catch(() => {});
          if (opts.signal?.aborted || this.bridgeProxy.isShuttingDown() || this.bridgeProxy.getLifecycleGen() !== startGen) {
            await cleanupNewlyStartedBridge();
            return { ok: false, code: "START_ABORTED", message: "已取消开启观影伴看" };
          }
          bridge = await this.bridgeProxy.probeBridgeStatus(opts.signal);
        }
        if (opts.signal?.aborted || this.bridgeProxy.isShuttingDown() || this.bridgeProxy.getLifecycleGen() !== startGen) {
          await cleanupNewlyStartedBridge();
          return { ok: false, code: "START_ABORTED", message: "已取消开启观影伴看" };
        }

        if (bridge.reachable && this.bridgeProxy.hasBridgeConfigured() && bridge.health?.has_window === false) {
          await this.bridgeProxy.bridgeJson(
            "POST",
            "/auto_window",
            undefined,
            opts.signal,
            Math.min(cfg.timeoutMs, 2500),
          ).catch(() => {});
          if (opts.signal?.aborted || this.bridgeProxy.isShuttingDown() || this.bridgeProxy.getLifecycleGen() !== startGen) {
            await cleanupNewlyStartedBridge();
            return { ok: false, code: "START_ABORTED", message: "已取消开启观影伴看" };
          }
          bridge = await this.bridgeProxy.probeBridgeStatus(opts.signal);
        }
        if (opts.signal?.aborted || this.bridgeProxy.isShuttingDown() || this.bridgeProxy.getLifecycleGen() !== startGen) {
          await cleanupNewlyStartedBridge();
          return { ok: false, code: "START_ABORTED", message: "已取消开启观影伴看" };
        }

        const existingAfterBridge = this.getAnyActiveSession();
        if (existingAfterBridge) {
          await cleanupNewlyStartedBridge();
          return { ok: false, code: "ACTIVITY_ALREADY_ACTIVE", activeSession: existingAfterBridge };
        }

        const hasWindow =
          typeof bridge.health?.has_window === "boolean" ? bridge.health.has_window : undefined;
        const detectedDrama = this.resolveUsableDrama(bridge.health?.active_drama, hasWindow);
        const detectedEp = this.resolveUsableEpisodeTitle(bridge.health?.episode_title, hasWindow);
        const windowOwner = hasWindow === false ? "" : (bridge.health?.window_owner || "").trim();
        const windowBundleId = hasWindow === false ? "" : (bridge.health?.window_bundle_id || "").trim();
        const resolvedTitle =
          (opts.title && opts.title.trim()) ||
          detectedDrama ||
          detectedEp ||
          (watchMode === "solo" ? "独看记录" : "一起看视频");
        const topicHint =
          (opts.topicHint && opts.topicHint.trim()) ||
          normalizeTopicHint(resolvedTitle, opts.season);

        const nowMs = this.deps.clock.now();
        const sessionId = ulid(nowMs);
        // Spec 12 §4.1：独看记录模式绝不往主聊天时间线 events 写入开始系统事件
        let startEventId = "";
        if (watchMode === "together") {
          const { event: startEvent } = this.deps.events.append({
            sessionId: this.deps.getActiveSessionId(),
            role: "system",
            kind: "activity_event",
            activity: this.slug,
            content: `开启观影伴看：《${resolvedTitle}》`,
            metadata: {
              action: "start",
              activitySessionId: sessionId,
              slug: this.slug,
              title: resolvedTitle,
              topicHint,
            },
          });
          startEventId = startEvent.id;
        }

        const posSec = parseProgressToSec(bridge.health?.progress);
        const metadata: Record<string, unknown> = {
          watchMode,
          ...(opts.source ? { source: opts.source } : {}),
          ...(opts.season !== undefined ? { season: opts.season } : {}),
          ...(opts.episode !== undefined ? { episode: opts.episode } : {}),
          ...(opts.durationSec !== undefined ? { durationSec: opts.durationSec } : {}),
          ...(detectedDrama ? { dramaName: detectedDrama } : {}),
          ...(detectedEp ? { episodeTitle: detectedEp } : {}),
          ...(hasWindow !== undefined ? { hasWindow } : {}),
          ...(windowOwner ? { windowOwner } : {}),
          ...(windowBundleId ? { windowBundleId } : {}),
          ...(bridge.health?.progress ? { progress: bridge.health.progress } : {}),
          ...(posSec !== undefined ? { positionSec: posSec } : {}),
          ...(bridge.health?.content_mode ? { contentMode: bridge.health.content_mode } : {}),
          ...(bridge.health?.content_mode_override
            ? { contentModeOverride: bridge.health.content_mode_override }
            : {}),
          audioRewindEnabled: cfg.audioRewindEnabled,
          ...(typeof bridge.health?.audio_rewind_supported === "boolean"
            ? { audioRewindSupported: bridge.health.audio_rewind_supported }
            : {}),
          bridgeConnected: bridge.reachable,
          ...(bridge.managedByServer ? { bridgeManagedByServer: true } : {}),
          ...(bridge.reachable ? { latestFrameUrl: `/api/v1/activities/cinema/grid?t=${nowMs}` } : {}),
        };

        this.deps.db
          .query(
            `INSERT INTO activity_sessions
             (id, slug, title, topic_hint, status, start_event_id, started_at, last_heartbeat_at, metadata)
             VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
          )
          .run(
            sessionId,
            this.slug,
            resolvedTitle,
            topicHint,
            startEventId,
            nowMs,
            nowMs,
            JSON.stringify(metadata),
          );

        this.lastSentGridHash = null;
        this.relay.resetRelayState(sessionId, detectedDrama);
        const session = this.getSessionById(sessionId)!;
        this.deps.onSessionUpdated?.(session);
        return { ok: true, session, bridge };
      } finally {
        this.activeStartingCount = Math.max(0, this.activeStartingCount - 1);
      }
    });
  }

  /** 手动上报进度/帧元数据（兼容 Spec 03 §4.3 推模式接口） */
  recordFrame(opts: {
    sessionId?: string;
    positionSec: number;
    playbackState: "playing" | "paused";
    subtitle?: string;
    mediaHash?: string;
    characters?: Array<{ name: string; aliases?: string; outfit?: string; relation?: string }>;
  }): { ok: true; session: ActivitySessionView } | { ok: false; error: string } {
    const active = opts.sessionId ? this.getSessionById(opts.sessionId) : this.getActiveSession();
    if (!active || active.status === "ended") {
      return { ok: false, error: "当前没有进行中的观影会话" };
    }
    if (this.endingSessions.has(active.id)) {
      return { ok: false, error: "当前观影会话正在结束中" };
    }
    const nowMs = this.deps.clock.now();
    const updated = this.updateSessionMetadata(active.id, {
      status: "active",
      heartbeatAt: nowMs,
      metaPatch: {
        positionSec: opts.positionSec,
        playbackState: opts.playbackState,
        isPaused: opts.playbackState === "paused",
        ...(opts.subtitle !== undefined ? { latestSubtitle: opts.subtitle.slice(0, 300) } : {}),
        ...(opts.mediaHash
          ? { latestFrameHash: opts.mediaHash, latestFrameUrl: `/api/v1/media/${opts.mediaHash}` }
          : {}),
        ...(opts.characters ? { characters: opts.characters } : {}),
      },
      broadcast: true,
    });
    return updated ? { ok: true, session: updated } : { ok: false, error: "更新观影会话失败" };
  }

  /** 结束当前观影会话（独看模式先收尾拉取残留台词进 soloRelaySegments 且不写 events；按配置优雅停进程或联动 /pause） */
  async end(opts: {
    sessionId?: string;
    reason?: "user_ended" | "finished" | "timeout";
  } = {}): Promise<
    | { ok: true; sessionId: string; endedAt: number }
    | { ok: false; error: string }
  > {
    if (opts.sessionId) {
      const inFlightById = this.endingSessions.get(opts.sessionId);
      if (inFlightById) return inFlightById;
    }
    const target = opts.sessionId ? this.getSessionById(opts.sessionId) : this.getActiveSession();
    if (!target || target.status === "ended") {
      return { ok: false, error: "当前没有进行中的观影会话" };
    }
    const existingEnd = this.endingSessions.get(target.id);
    if (existingEnd) return existingEnd;

    const cfg = this.getCinemaConfig();
    const watchMode = getCinemaWatchMode(target);
    let bridgeStoppedOrPaused = false;
    const stopOrPauseBridgeNow = async () => {
      if (bridgeStoppedOrPaused) return;
      bridgeStoppedOrPaused = true;
      if (this.bridgeProxy.hasManagedProcess()) {
        await this.bridgeProxy.stopManagedBridge().catch(() => {});
      } else if (cfg.syncPauseResume && this.bridgeProxy.hasBridgeConfigured()) {
        await this.bridgeProxy.bridgeJson("POST", "/pause").catch(() => {});
      }
    };

    // 先抬高生命周期代次并置结束态标记，阻断并行的定时接力/自愈逻辑在停流瞬间把采集桥接重新拉起
    this.bridgeProxy.bumpLifecycleGen();
    this.activeEndingCount += 1;
    const endTask = (async (): Promise<
      { ok: true; sessionId: string; endedAt: number } | { ok: false; error: string }
    > => {
      try {
        // 独看记录收尾前先做一次短超时最终拉取（≤2s），拿到尾段台词后立即停流释放屏幕共享，再慢慢调摘要模型
        if (watchMode === "solo" && this.bridgeProxy.hasBridgeConfigured()) {
          await this.relay.relayMutex
            .runExclusive(async () => {
              const pullRes = await this.bridgeProxy.bridgeJson<CinemaPullPack>(
                "GET",
                "/pull",
                { clear: "1" },
                undefined,
                Math.min(cfg.timeoutMs, 2000),
              ).catch(() => ({ ok: false as const, error: "pull failed" }));
              await stopOrPauseBridgeNow();
              if (!pullRes.ok || !pullRes.data) return;
              const pack = pullRes.data;
              const { text, entryCount } = extractRelayTimelineText(pack);
              if (!text) return;
              const packHasWindow = typeof pack.has_window === "boolean" ? pack.has_window : undefined;
              const dramaName = this.resolveUsableDrama(pack.drama_name, packHasWindow);
              const episodeTitle = this.resolveUsableEpisodeTitle(pack.episode_title, packHasWindow);
              const progress = (pack.latest_playback_progress || "").trim();
              const nextTitle = dramaName || episodeTitle || target.title;
              const verifiedCharacters = extractVerifiedCharacters(pack.characters);
              let summarized = false;
              let persistedContent = "";
              if (this.deps.digestRelaySegment) {
                try {
                  const digested = await this.deps.digestRelaySegment({
                    activitySessionId: target.id,
                    title: nextTitle,
                    ...(episodeTitle && episodeTitle !== nextTitle ? { episodeTitle } : {}),
                    ...(progress ? { progress } : {}),
                    timelineText: text,
                    ...(verifiedCharacters.length > 0 ? { verifiedCharacters } : {}),
                  });
                  if (digested && digested.trim()) {
                    persistedContent = digested.trim();
                    summarized = true;
                  }
                } catch {
                  // 退回裁剪原文
                }
              }
              if (!summarized) {
                persistedContent = trimRelayFallbackText(text, cfg.relayMaxChars).text;
              }
              this.relay.appendSoloRelaySegment(target.id, {
                ...(dramaName ? { dramaName } : {}),
                title: nextTitle,
                ...(episodeTitle && episodeTitle !== nextTitle ? { episodeTitle } : {}),
                ...(progress ? { progress } : {}),
                content: persistedContent,
                summarized,
                entryCount,
                capturedAt: this.deps.clock.now(),
              });
              if (dramaName || episodeTitle || progress) {
                const packWindowOwner = packHasWindow === false ? "" : (pack.window_owner || "").trim();
                const packWindowBundleId = packHasWindow === false ? "" : (pack.window_bundle_id || "").trim();
                this.relay.syncRelayBridgeMetadata(target, {
                  dramaName,
                  episodeTitle,
                  progress,
                  isPaused: Boolean(pack.is_paused),
                  hasWindow: packHasWindow,
                  windowOwner: packWindowOwner,
                  windowBundleId: packWindowBundleId,
                  bridgeConnected: !bridgeStoppedOrPaused,
                  onlyUpdateIfChanged: false,
                });
              }
            })
            .catch(() => {});
        }

        const latestTarget = this.getSessionById(target.id) ?? target;
        if (latestTarget.status === "ended") {
          await stopOrPauseBridgeNow();
          return { ok: false, error: "当前没有进行中的观影会话" };
        }
        const nowMs = this.deps.clock.now();
        const reason = opts.reason ?? "user_ended";
        let endEventId: string | null = null;
        if (watchMode === "together") {
          const { event: endEvent } = this.deps.events.append({
            sessionId: this.deps.getActiveSessionId(),
            role: "system",
            kind: "activity_event",
            activity: this.slug,
            content: `结束观影伴看：《${latestTarget.title}》`,
            metadata: {
              action: "end",
              reason,
              activitySessionId: latestTarget.id,
              slug: this.slug,
              title: latestTarget.title,
              topicHint: latestTarget.topicHint,
            },
          });
          endEventId = endEvent.id;
        }

        // 先落库将活动标为 ended，再等待停流；这样即便有并发探针绕过计数器也看不到活跃会话
        const updateRes = this.deps.db
          .query(
            `UPDATE activity_sessions
             SET status = 'ended', end_event_id = ?, ended_at = ?, last_heartbeat_at = ?
             WHERE id = ? AND status != 'ended'`,
          )
          .run(endEventId, nowMs, nowMs, latestTarget.id);
        if (updateRes.changes === 0) {
          await stopOrPauseBridgeNow();
          return { ok: false, error: "当前没有进行中的观影会话" };
        }

        await stopOrPauseBridgeNow();

        this.lastSentGridHash = null;
        this.relay.resetRelayState(null, "");
        await this.characters.clearProposals();
        this.deps.onSessionUpdated?.(null);
        this.deps.onActivityEnded?.({
          sessionId: latestTarget.id,
          slug: "cinema",
          title: latestTarget.title,
          topicHint: latestTarget.topicHint,
          sinceEventId: latestTarget.startEventId,
          untilEventId: endEventId ?? "",
          reason,
          watchMode,
        });

        return { ok: true, sessionId: latestTarget.id, endedAt: nowMs };
      } finally {
        this.endingSessions.delete(target.id);
        this.activeEndingCount = Math.max(0, this.activeEndingCount - 1);
      }
    })();
    this.endingSessions.set(target.id, endTask);
    return endTask;
  }

  /** 心跳防误结束巡检：30m 停更转 stale 提醒，4h（睡眠窗内 1h）自动软结束 */
  async checkIdleStatus(inSleepWindow = false): Promise<"none" | "marked_stale" | "auto_ended"> {
    const active = this.getActiveSession();
    if (!active) return "none";
    const nowMs = this.deps.clock.now();
    const idleMs = Math.max(0, nowMs - active.lastHeartbeatAt);
    const autoEndLimit = inSleepWindow ? SLEEP_AUTO_END_AFTER_MS : AUTO_END_AFTER_MS;
    if (idleMs >= autoEndLimit) {
      await this.end({ sessionId: active.id, reason: "timeout" });
      return "auto_ended";
    }
    if (active.status === "active" && idleMs >= STALE_AFTER_MS) {
      this.updateSessionMetadata(active.id, { status: "stale", broadcast: true });
      return "marked_stale";
    }
    return "none";
  }

  /**
   * 供 DirectEngine 在每轮对话构建 Dynamic Tail 时零延迟拉取最新四宫格与时间轴：
   * - 仅当存在活跃 cinema 会话时生效；
   * - `consume=true` 请求 `/pull?clear=1` 清空已读台词队列，避免重复发旧台词；
   * - 采集服务离线或超时时安全降级为文字状态块，绝不阻塞主对话。
   */
  async getActiveTurnContext(opts: {
    mode: "chat" | "wake";
    consume: boolean;
    wakeReason?: string;
    replaySnapshot?: object;
    signal?: AbortSignal;
  }): Promise<ActiveActivityTurnContext | null> {
    if (opts.replaySnapshot && typeof opts.replaySnapshot === "object") {
      const snap = opts.replaySnapshot as Partial<CinemaTurnSnapshot>;
      const title =
        (typeof snap.title === "string" && snap.title.trim()) ||
        (typeof snap.episodeTitle === "string" && snap.episodeTitle.trim()) ||
        "伴看视频";
      const progress = typeof snap.progress === "string" ? snap.progress.trim() : "";
      const sessionId =
        (typeof snap.sessionId === "string" && snap.sessionId.trim()) ||
        this.getActiveSession()?.id ||
        "cinema";
      const topicHint = normalizeTopicHint(title);
      const images: ToolResultImage[] = [];
      if (this.deps.media) {
        const rawReplayHashes =
          Array.isArray(snap.gridMediaHashes) && snap.gridMediaHashes.length > 0
            ? snap.gridMediaHashes.filter((h): h is string => typeof h === "string" && h.trim().length > 0)
            : typeof snap.gridMediaHash === "string" && snap.gridMediaHash.trim()
              ? [snap.gridMediaHash]
              : [];
        const seenReplayHashes = new Set<string>();
        for (const rawHash of rawReplayHashes) {
          const cleanHash = rawHash.trim();
          if (!cleanHash || seenReplayHashes.has(cleanHash)) continue;
          seenReplayHashes.add(cleanHash);
          try {
            const asset = await this.deps.media.readForLlm(cleanHash);
            if (asset && !asset.expired && asset.mimeType.startsWith("image/")) {
              images.push({
                type: "image",
                data: asset.base64,
                mimeType: asset.mimeType,
              });
            }
          } catch {
            // 历史分镜图过期或不可读时降级为纯文本快照或保留其余分镜图
          }
          if (images.length >= 2) break;
        }
      }
      const replayPanelsCount =
        typeof snap.panelsCount === "number" && Number.isFinite(snap.panelsCount) && snap.panelsCount > 0
          ? Math.trunc(snap.panelsCount)
          : undefined;
      const replayOverlayActive = this.getActiveSession()?.metadata.overlayMode === true;
      const headerAttrs = [
        `slug="cinema"`,
        `title="${title.replace(/"/g, "'")}"`,
        `topic="${topicHint.replace(/"/g, "'")}"`,
        ...(progress ? [`progress="${progress.replace(/"/g, "'")}"`] : []),
        ...(replayOverlayActive ? [`view="fullscreen_overlay"`] : []),
      ].join(" ");
      const lines: string[] = [
        `<active_activity ${headerAttrs}>`,
        ...buildCinemaBaseConstraintLines(replayOverlayActive),
      ];
      if (typeof snap.bridgeNote === "string" && snap.bridgeNote.trim()) {
        lines.push(`- 采集状态：${snap.bridgeNote.trim()}`);
      }
      if (images.length > 0) {
        lines.push(formatCinemaAttachedGridNote(images.length, replayPanelsCount));
      }
      const rawPrompt = typeof snap.rawPromptBlock === "string" ? snap.rawPromptBlock.trim() : "";
      if (rawPrompt) {
        lines.push("", rawPrompt);
      } else if (Array.isArray(snap.weavedTimeline) && snap.weavedTimeline.length > 0) {
        lines.push("", snap.weavedTimeline.join("\n"));
      }
      lines.push("</active_activity>");
      return {
        sessionId,
        slug: this.slug,
        title,
        activityHint: this.slug,
        topicHint,
        promptBlock: lines.join("\n"),
        ...(images.length > 0 ? { images } : {}),
      };
    }

    return this.relay.relayMutex.runExclusive(async () => {
      const active = this.getActiveSession();
      // Spec 12 §4.1：独看记录模式绝不注入 <active_activity type="cinema">，也绝不拉取画面/台词进主对话
      if (!active || isCinemaSoloSession(active)) return null;

      this.relay.syncRelaySessionAndDrama(active.id);
      const nowMs = this.deps.clock.now();
      const images: ToolResultImage[] = [];
      let cowatchPromptBlock = "";
      let bridgeNote = "";
      let effectiveSession = active;
      let snapshot: CinemaTurnSnapshot | undefined;
      let promptPanelsCount: number | undefined;
      let relaySegmentsCount = 0;

      const bridgeConfigured = this.bridgeProxy.hasBridgeConfigured();
      if (bridgeConfigured && opts.mode === "chat") {
        let pullRes = await this.bridgeProxy.bridgeJson<CinemaPullPack>(
          "GET",
          "/pull",
          { clear: opts.consume ? "1" : "0" },
          opts.signal,
        );
        if (!pullRes.ok || !pullRes.data) {
          const recovered = await this.bridgeProxy.maybeAutoRecoverBridge(opts.signal);
          if (recovered) {
            pullRes = await this.bridgeProxy.bridgeJson<CinemaPullPack>(
              "GET",
              "/pull",
              { clear: opts.consume ? "1" : "0" },
              opts.signal,
            );
          }
        }
        if (pullRes.ok && pullRes.data) {
          const pack = pullRes.data;
          cowatchPromptBlock = (pack.prompt_block || pack.roxy_prompt_block || "").trim();
          const hasWindow = typeof pack.has_window === "boolean" ? pack.has_window : undefined;
          const packWindowOwner = hasWindow === false ? "" : (pack.window_owner || "").trim();
          const packWindowBundleId = hasWindow === false ? "" : (pack.window_bundle_id || "").trim();
          const dramaName = this.resolveUsableDrama(pack.drama_name, hasWindow);
          const episodeTitle = this.resolveUsableEpisodeTitle(pack.episode_title, hasWindow);
          const progress = (pack.latest_playback_progress || "").trim();
          const isPaused = Boolean(pack.is_paused);
          const contentMode = (pack.content_mode || "").trim();
          if (hasWindow === false) {
            bridgeNote =
              "伴看采集暂未检测到视频窗口（可能窗口已最小化、被切至其他桌面或已关闭），本轮画面与台词未更新。";
          }
          const gridPathsFromPack = Array.isArray(pack.grid_image_paths)
            ? pack.grid_image_paths
                .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
                .map((p) => p.trim())
                .slice(0, 2)
            : [];
          const gridPath = (gridPathsFromPack[0] || pack.grid_image_path || "").trim();
          const effectiveGridPaths = gridPathsFromPack.length > 0 ? gridPathsFromPack : gridPath ? [gridPath] : [];
          const panelsCount = Array.isArray(pack.grid_panels) ? pack.grid_panels.length : undefined;
          promptPanelsCount = panelsCount && panelsCount > 0 ? panelsCount : undefined;
          const posSec = parseProgressToSec(progress);
          this.relay.syncRelaySessionAndDrama(active.id, dramaName);

          relaySegmentsCount = this.relay.pendingRelaySegments.length;
          if (opts.consume && relaySegmentsCount > 0) {
            this.relay.resetRelayState(active.id, dramaName || this.relay.getRelayDramaName());
          }

          const subtitlesTimeline = Array.isArray(pack.subtitles_timeline)
            ? pack.subtitles_timeline.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
            : [];
          const sceneTextsTimeline = Array.isArray(pack.scene_texts_timeline)
            ? pack.scene_texts_timeline.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
            : [];
          const weavedTimeline = Array.isArray(pack.weaved_timeline)
            ? pack.weaved_timeline
                .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
                .slice(0, 80)
            : [];

          let gridMediaHash: string | undefined;
          let gridMediaUrl: string | undefined;
          const gridMediaHashes: string[] = [];
          const gridMediaUrls: string[] = [];
          let reusedGrid = false;
          for (let gIdx = 0; gIdx < effectiveGridPaths.length; gIdx++) {
            const gPath = effectiveGridPaths[gIdx]!;
            const relGridUrl = gIdx === 0 ? "/api/grid.jpg" : `/api/grid.jpg?index=${gIdx}`;
            const fetched = await this.bridgeProxy.fetchBridgeImage(relGridUrl, gPath, opts.signal);
            if (!fetched) break;
            if (gIdx > 0 && images.some((im) => im.data === fetched.image.data)) break;
            images.push(fetched.image);
            if (this.deps.media) {
              try {
                const saved = await this.deps.media.save({
                  bytes: fetched.bytes,
                  mimeType: fetched.image.mimeType,
                  origin: "cinema_frame",
                  nowMs,
                  activitySessionId: active.id,
                  pinned: false,
                });
                gridMediaHashes.push(saved.hash);
                gridMediaUrls.push(saved.url);
              } catch {
                // 媒体仓存图失败不阻断伴看主链路
              }
            }
          }
          if (gridMediaHashes.length > 0) {
            gridMediaHash = gridMediaHashes[0];
            gridMediaUrl = gridMediaUrls[0];
            const combinedSig = gridMediaHashes.join(",");
            const hasSubstantiveWeaved = weavedTimeline.some((raw) => {
              const line = raw.trim();
              return line.length > 0 && !line.startsWith("📍") && line !== "[更早台词]";
            });
            if (
              this.lastSentGridHash === combinedSig &&
              subtitlesTimeline.length === 0 &&
              sceneTextsTimeline.length === 0 &&
              !hasSubstantiveWeaved
            ) {
              reusedGrid = true;
            }
            this.lastSentGridHash = combinedSig;
          }

          const nextTitle = dramaName || episodeTitle || active.title;
          const nextTopic = dramaName ? normalizeTopicHint(dramaName) : active.topicHint;
          const postRelayStats = this.relay.getRelayStats();
          const hasPackChars = Array.isArray(pack.characters);
          const structuredCharacters = hasPackChars ? extractStructuredCharacters(pack.characters) : [];
          const verifiedCharacters = hasPackChars ? extractVerifiedCharacters(structuredCharacters) : [];
          const prevVerifiedChars = Array.isArray(active.metadata.verifiedCharacters)
            ? (active.metadata.verifiedCharacters as unknown[]).map((x) => String(x))
            : [];
          const charactersChanged =
            hasPackChars &&
            (JSON.stringify(verifiedCharacters) !== JSON.stringify(prevVerifiedChars) ||
              structuredCharacters.length !== Number(active.metadata.charactersCount ?? -1));
          const changedVisually =
            nextTitle !== active.title ||
            active.status === "stale" ||
            progress !== String(active.metadata.progress ?? "") ||
            isPaused !== Boolean(active.metadata.isPaused) ||
            (hasWindow !== undefined && hasWindow !== (active.metadata.hasWindow !== false)) ||
            active.metadata.bridgeConnected !== true ||
            charactersChanged ||
            postRelayStats.segmentsCount !== Number(active.metadata.relaySegmentsCount ?? 0);

          const updated = this.updateSessionMetadata(active.id, {
            title: nextTitle,
            topicHint: nextTopic,
            status: "active",
            heartbeatAt: nowMs,
            metaPatch: {
              bridgeConnected: true,
              ...(dramaName ? { dramaName } : {}),
              ...(episodeTitle ? { episodeTitle } : {}),
              ...(progress ? { progress } : {}),
              ...(posSec !== undefined ? { positionSec: posSec } : {}),
              playbackState: isPaused ? "paused" : "playing",
              isPaused,
              ...(hasWindow !== undefined ? { hasWindow } : {}),
              ...(packWindowOwner ? { windowOwner: packWindowOwner } : {}),
              ...(packWindowBundleId ? { windowBundleId: packWindowBundleId } : {}),
              ...(contentMode ? { contentMode } : {}),
              ...(hasPackChars
                ? {
                    characters: structuredCharacters,
                    verifiedCharacters,
                    charactersCount: structuredCharacters.length,
                  }
                : {}),
              ...(gridPath ? { latestFrameUrl: `/api/v1/activities/cinema/grid?t=${nowMs}` } : {}),
              ...(panelsCount !== undefined && panelsCount > 0 ? { panelsCount } : {}),
              relaySegmentsCount: postRelayStats.segmentsCount,
              relayChars: postRelayStats.totalChars,
            },
            broadcast: changedVisually,
          });
          if (updated) effectiveSession = updated;

          snapshot = {
            sessionId: effectiveSession.id,
            title: nextTitle,
            ...(episodeTitle && episodeTitle !== nextTitle ? { episodeTitle } : {}),
            ...(progress ? { progress } : {}),
            ...(isPaused ? { isPaused: true } : {}),
            ...(hasWindow === false ? { hasWindow: false } : {}),
            ...(contentMode ? { contentMode } : {}),
            bridgeConnected: true,
            ...(bridgeNote ? { bridgeNote } : {}),
            ...(gridMediaHash ? { gridMediaHash } : {}),
            ...(gridMediaUrl ? { gridMediaUrl } : {}),
            ...(gridMediaHashes.length > 0 ? { gridMediaHashes } : {}),
            ...(gridMediaUrls.length > 0 ? { gridMediaUrls } : {}),
            ...(panelsCount !== undefined && panelsCount > 0 ? { panelsCount } : {}),
            ...(reusedGrid ? { reusedGrid: true } : {}),
            ...(Array.isArray(pack.characters) ? { charactersCount: pack.characters.length } : {}),
            ...(verifiedCharacters.length > 0 ? { verifiedCharacters } : {}),
            subtitlesCount: subtitlesTimeline.length,
            sceneTextsCount: sceneTextsTimeline.length,
            ...(relaySegmentsCount > 0 ? { relaySegmentsCount } : {}),
            ...(weavedTimeline.length > 0 ? { weavedTimeline } : {}),
            ...(cowatchPromptBlock ? { rawPromptBlock: cowatchPromptBlock.slice(0, 12000) } : {}),
            capturedAt: nowMs,
          };
        } else {
          relaySegmentsCount = this.relay.pendingRelaySegments.length;
          if (opts.consume && relaySegmentsCount > 0) {
            this.relay.resetRelayState(active.id, this.relay.getRelayDramaName());
          }
          const postRelayStats = this.relay.getRelayStats();
          const errMsg = !pullRes.ok ? pullRes.error : "返回数据为空";
          bridgeNote = `本地伴看采集服务当前不可达（${errMsg}），仅按已有进度继续交流。`;
          const updated = this.updateSessionMetadata(active.id, {
            status: "active",
            heartbeatAt: nowMs,
            metaPatch: {
              bridgeConnected: false,
              relaySegmentsCount: postRelayStats.segmentsCount,
              relayChars: postRelayStats.totalChars,
            },
            broadcast:
              active.metadata.bridgeConnected !== false ||
              postRelayStats.segmentsCount !== Number(active.metadata.relaySegmentsCount ?? 0),
          });
          if (updated) effectiveSession = updated;
          const fallbackProgress = typeof effectiveSession.metadata.progress === "string"
            ? effectiveSession.metadata.progress
            : undefined;
          snapshot = {
            sessionId: effectiveSession.id,
            title: effectiveSession.title,
            ...(fallbackProgress ? { progress: fallbackProgress } : {}),
            bridgeConnected: false,
            bridgeNote,
            ...(relaySegmentsCount > 0 ? { relaySegmentsCount } : {}),
            capturedAt: nowMs,
          };
        }
      } else if (opts.mode === "chat") {
        relaySegmentsCount = this.relay.pendingRelaySegments.length;
        if (opts.consume && relaySegmentsCount > 0) {
          this.relay.resetRelayState(active.id, this.relay.getRelayDramaName());
        }
        const postRelayStats = this.relay.getRelayStats();
        // 无外部采集桥时仍刷新心跳活跃时间，避免聊着天被判 stale
        const updated = this.updateSessionMetadata(active.id, {
          status: "active",
          heartbeatAt: nowMs,
          metaPatch: {
            relaySegmentsCount: postRelayStats.segmentsCount,
            relayChars: postRelayStats.totalChars,
          },
          broadcast:
            active.status === "stale" ||
            postRelayStats.segmentsCount !== Number(active.metadata.relaySegmentsCount ?? 0),
        });
        if (updated) effectiveSession = updated;
        const fallbackProgress = typeof effectiveSession.metadata.progress === "string"
          ? effectiveSession.metadata.progress
          : undefined;
        const latestSub = typeof effectiveSession.metadata.latestSubtitle === "string"
          ? effectiveSession.metadata.latestSubtitle.trim()
          : "";
        const latestHash = typeof effectiveSession.metadata.latestFrameHash === "string"
          ? effectiveSession.metadata.latestFrameHash.trim()
          : "";
        snapshot = {
          sessionId: effectiveSession.id,
          title: effectiveSession.title,
          ...(fallbackProgress ? { progress: fallbackProgress } : {}),
          bridgeConnected: Boolean(latestHash || latestSub),
          ...(latestHash ? { gridMediaHash: latestHash, gridMediaUrl: `/api/v1/media/${latestHash}` } : {}),
          ...(latestSub ? { subtitlesCount: 1, weavedTimeline: [latestSub] } : {}),
          ...(relaySegmentsCount > 0 ? { relaySegmentsCount } : {}),
          capturedAt: nowMs,
        };
      } else if (opts.mode === "wake") {
        // 第 2 层伴看按节奏主动搭话（wake 模式）：前情接力已作为 cinema_relay 持久化进入历史消息，此处附当轮动态分镜图（1~2 张）；
        // 仅由伴看主动搭话触发的唤醒才落盘分镜媒体并生成伴看快照，避免闹钟/纸条/脉冲唤醒被错认成伴看卡
        const isCinemaWake = isCinemaProactiveWakeReason(opts.wakeReason);
        relaySegmentsCount = this.relay.pendingRelaySegments.length;
        const wakeHasWindow = effectiveSession.metadata.hasWindow !== false;
        let gridMediaHash: string | undefined;
        let gridMediaUrl: string | undefined;
        const gridMediaHashes: string[] = [];
        const gridMediaUrls: string[] = [];
        if (bridgeConfigured && active.metadata.bridgeConnected !== false && wakeHasWindow) {
          for (let gIdx = 0; gIdx < 2; gIdx++) {
            const relGridUrl = gIdx === 0 ? "/api/grid.jpg" : `/api/grid.jpg?index=${gIdx}`;
            const fetched = await this.bridgeProxy.fetchBridgeImage(relGridUrl, undefined, opts.signal);
            if (!fetched) break;
            if (gIdx > 0 && images.some((im) => im.data === fetched.image.data)) break;
            images.push(fetched.image);
            if (isCinemaWake && this.deps.media) {
              try {
                const saved = await this.deps.media.save({
                  bytes: fetched.bytes,
                  mimeType: fetched.image.mimeType,
                  origin: "cinema_frame",
                  nowMs,
                  activitySessionId: active.id,
                  pinned: false,
                });
                gridMediaHashes.push(saved.hash);
                gridMediaUrls.push(saved.url);
              } catch {
                // 媒体仓存图失败不阻断伴看主链路
              }
            }
          }
          if (gridMediaHashes.length > 0) {
            gridMediaHash = gridMediaHashes[0];
            gridMediaUrl = gridMediaUrls[0];
          }
        }
        if (isCinemaWake) {
          const episodeTitle =
            typeof effectiveSession.metadata.episodeTitle === "string"
              ? effectiveSession.metadata.episodeTitle.trim()
              : "";
          const progress =
            typeof effectiveSession.metadata.progress === "string"
              ? effectiveSession.metadata.progress.trim()
              : "";
          const contentMode =
            typeof effectiveSession.metadata.contentMode === "string"
              ? effectiveSession.metadata.contentMode.trim()
              : "";
          const charactersCount =
            typeof effectiveSession.metadata.charactersCount === "number" &&
            Number.isFinite(effectiveSession.metadata.charactersCount)
              ? effectiveSession.metadata.charactersCount
              : undefined;
          const rawWakePanelsCount =
            typeof effectiveSession.metadata.panelsCount === "number" &&
            Number.isFinite(effectiveSession.metadata.panelsCount) &&
            effectiveSession.metadata.panelsCount > 0
              ? Math.trunc(effectiveSession.metadata.panelsCount)
              : undefined;
          promptPanelsCount = rawWakePanelsCount;
          const wakePanelsCount =
            images.length === 0 || rawWakePanelsCount === undefined
              ? undefined
              : images.length === 1 && rawWakePanelsCount > GRID_MAX_PANELS_PER_IMAGE
                ? GRID_MAX_PANELS_PER_IMAGE
                : rawWakePanelsCount;
          const weavedTimeline = buildRecentRelayTimeline(this.relay.pendingRelaySegments, 80);
          snapshot = {
            sessionId: effectiveSession.id,
            title: effectiveSession.title,
            ...(episodeTitle && episodeTitle !== effectiveSession.title ? { episodeTitle } : {}),
            ...(progress ? { progress } : {}),
            ...(contentMode ? { contentMode } : {}),
            ...(!wakeHasWindow ? { hasWindow: false } : {}),
            bridgeConnected: effectiveSession.metadata.bridgeConnected !== false,
            ...(gridMediaHash ? { gridMediaHash } : {}),
            ...(gridMediaUrl ? { gridMediaUrl } : {}),
            ...(gridMediaHashes.length > 0 ? { gridMediaHashes } : {}),
            ...(gridMediaUrls.length > 0 ? { gridMediaUrls } : {}),
            ...(wakePanelsCount !== undefined ? { panelsCount: wakePanelsCount } : {}),
            ...(charactersCount !== undefined ? { charactersCount } : {}),
            ...(relaySegmentsCount > 0 ? { relaySegmentsCount } : {}),
            ...(weavedTimeline.length > 0 ? { weavedTimeline } : {}),
            capturedAt: nowMs,
          };
        }
      }

      const overlayActive = effectiveSession.metadata.overlayMode === true;
      const headerAttrs = [
        `slug="cinema"`,
        `title="${effectiveSession.title.replace(/"/g, "'")}"`,
        `topic="${effectiveSession.topicHint.replace(/"/g, "'")}"`,
        ...(effectiveSession.metadata.progress
          ? [`progress="${String(effectiveSession.metadata.progress).replace(/"/g, "'")}"`]
          : []),
        ...(overlayActive ? [`view="fullscreen_overlay"`] : []),
      ].join(" ");

      const lines: string[] = [
        `<active_activity ${headerAttrs}>`,
        ...buildCinemaBaseConstraintLines(overlayActive),
        ...(opts.mode === "wake" && isCinemaProactiveWakeReason(opts.wakeReason)
          ? [
              "- 此为伴看节奏自动推送，无须硬接话；觉得有话想聊再开口，没必要说就仅输出 `<aside>...</aside>` 顺手记一句念头（真没念头也可留空 `<aside></aside>`）接着看。",
            ]
          : []),
        "- 本轮可用观影专属工具（经 tool_call 调用）：",
        "  - cinema.save_character：更新已有角色文字备注会立即生效；新建角色或传 panel_progress/from_panel=1..18 抠剧照时，会生成人脸预览卡交由对方确认或编辑后再正式入表",
        "  - cinema.rename_character：将暂代称呼归并为真实姓名（提交给对方确认或编辑后生效并迁移头像）",
        this.getCinemaConfig().audioRewindEnabled
          ? "  - cinema.get_frame_at：按进度时间（如 \"12:03\"）或 seconds_ago 回看漏掉的纯画面/字卡关键帧；若想顺带亲耳听回溯最近 60 秒内的伴看原声（台词/BGM/声效），可传 include_audio=true（可选 audio_duration_sec=5..30，默认 15）"
          : "  - cinema.get_frame_at：按进度时间（如 \"12:03\"）或 seconds_ago 回看漏掉的纯画面/字卡关键帧",
        "  - cinema.status / cinema.switch_window / cinema.set_mode：查看状态、切换锁定窗口或影视/综艺模式",
      ];
      if (bridgeNote) {
        lines.push(`- 采集状态：${bridgeNote}`);
      }
      // 若本场由「独看记录」中途热切换为「一起看」，首轮一次性补上独看阶段收拢的客观前情，保证不断前情
      const rawSoloSegs = Array.isArray(effectiveSession.metadata.soloRelaySegments)
        ? (effectiveSession.metadata.soloRelaySegments as CinemaSoloRelaySegment[])
        : [];
      const injectedSeq =
        typeof effectiveSession.metadata.soloHandoverInjectedSeq === "number" &&
        Number.isFinite(effectiveSession.metadata.soloHandoverInjectedSeq)
          ? Math.max(0, Math.floor(effectiveSession.metadata.soloHandoverInjectedSeq))
          : typeof effectiveSession.metadata.soloHandoverInjectedCount === "number"
            ? Math.max(0, Math.floor(effectiveSession.metadata.soloHandoverInjectedCount))
            : 0;
      const freshSolo = rawSoloSegs.filter((seg, idx) => {
        const segSeq = typeof seg.seq === "number" && Number.isFinite(seg.seq) ? seg.seq : idx + 1;
        return segSeq > injectedSeq;
      });
      if (freshSolo.length > 0) {
        const priorLines = freshSolo
          .slice(-6)
          .map((seg) => {
            const p = seg.progress ? `[${seg.progress}] ` : "";
            return `- ${p}${seg.content.slice(0, 320)}`;
          })
          .filter(Boolean);
        if (priorLines.length > 0) {
          lines.push("", "【对方刚从独看切到一起看 · 前段客观前情】", ...priorLines);
        }
        if (opts.consume) {
          const maxSegSeq = rawSoloSegs.reduce(
            (max, seg, idx) =>
              Math.max(max, typeof seg.seq === "number" && Number.isFinite(seg.seq) ? seg.seq : idx + 1),
            injectedSeq,
          );
          this.updateSessionMetadata(effectiveSession.id, {
            heartbeatAt: effectiveSession.lastHeartbeatAt,
            metaPatch: {
              soloHandoverInjectedSeq: maxSegSeq,
              soloHandoverInjectedCount: rawSoloSegs.length,
            },
            broadcast: false,
          });
        }
      }
      if (images.length > 0) {
        lines.push(
          formatCinemaAttachedGridNote(images.length, promptPanelsCount ?? snapshot?.panelsCount),
        );
      }
      if (cowatchPromptBlock) {
        lines.push("", cowatchPromptBlock);
      } else if (typeof effectiveSession.metadata.latestSubtitle === "string" && effectiveSession.metadata.latestSubtitle) {
        lines.push("", `近期字幕：${effectiveSession.metadata.latestSubtitle}`);
      }
      lines.push("</active_activity>");

      return {
        sessionId: effectiveSession.id,
        slug: this.slug,
        title: effectiveSession.title,
        activityHint: this.slug,
        topicHint: effectiveSession.topicHint,
        promptBlock: lines.join("\n"),
        ...(images.length > 0 ? { images } : {}),
        ...(snapshot ? { snapshot } : {}),
      };
    });
  }

  /** 注册观影专属 Tier 2 工具（绝不进入 Tier 1 tools[]，零破坏 Prompt Cache） */
  registerTools(registry: ToolRegistry): void {
    registerCinemaTools(this.host, registry);
  }
}
