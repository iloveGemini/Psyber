import type { TurnEnvelope } from "../core/clock.ts";
import { buildTurnEnvelope } from "../core/clock.ts";
import { commitMemoryPaths } from "../core/git.ts";
import { noopLogger, sanitizeLogError, type RuntimeLogger } from "../core/logger.ts";
import { AsyncMutex } from "../core/mutex.ts";
import { redactSecrets, redactUnknownJson } from "../core/redact.ts";
import type { PrefixCacheTraceMeta, PrefixResetReason } from "../core/telemetry.ts";
import { ulid } from "../core/ulid.ts";
import type { AudioDigestClient } from "../llm/audio_digest.ts";
import type {
  MediaModality,
  ResolvedModelCapabilities,
} from "../llm/capabilities.ts";
import {
  ThinkingBlockAccumulator,
  type ChatImageContent,
  type ChatMessage,
  type ChatStopReason,
  type ChatToolCall,
  type ChatUserContent,
  type LlmErrorCode,
} from "../llm/client.ts";
import { synthesizeLegacyCapabilities } from "../llm/modality_router.ts";
import {
  resolveConfiguredSlotCapabilities,
  resolveEffectiveThinkingLevel,
} from "../llm/router.ts";
import { readIdentityProfile } from "../memory/genesis.ts";
import { cloneTurnRecallTraces } from "../memory/recall.ts";
import type { ActiveSessionRecord, StoredEvent } from "../store/events.ts";
import type {
  ExpressionPayload,
  ToolExecutionContext,
} from "../tools/registry.ts";
import {
  AsideStreamFilter,
  compactMessageBlocks,
  MAX_INLINE_IMAGES_PER_TURN,
  MAX_STICKERS_PER_TURN,
  renderBlocksForHistory,
  renderBlocksPlainText,
  splitTrailingAside,
  StickerTagStreamParser,
  type MessageBlock,
  type StickerStreamPiece,
} from "../expression/express.ts";
import {
  DEFAULT_CINEMA_DIGEST_TIMEOUT_MS,
  digestCinemaTurnEvent,
  digestEventAttachments,
  isCinemaDigestSlotConfigured,
  isDigestSlotConfigured,
  shouldDigestCinemaSnapshot,
  type CinemaDigestSnapshotInput,
  type VideoClipDigestInput,
  type VoiceClipDigestInput,
} from "./digest.ts";
import type { HotTidySessionContext } from "./tidy.ts";
import { DirectContextAssembler } from "./context_assembler.ts";
import { initActiveSessionState, RolloverCoordinator } from "./rollover.ts";
import {
  buildOutboundMcpDetail,
  categorizeWakeTools,
  couldBeSilentWakePrefix,
  DEFAULT_RETRY_DELAYS_MS,
  formatCoarseWakePhrase,
  formatToolActionLabel,
  getEventEnvelopePrefix,
  isSilentWakeModelOutput,
  MAX_TOOL_STEPS,
  resolveTurnLlmPurpose,
  ROLLOVER_RATIO,
  sanitizeCheckpointMessage,
  sleepWithAbort,
  stripTurnEnvelopeForRecall,
  TurnTimingAccumulator,
  type ActiveTurnJournalStepSnapshot,
  type ActiveTurnSnapshot,
  type ContextUsageSnapshot,
  type DirectEngineDeps,
  type JournalStepRecord,
  type JournalStepTool,
  type PendingToolStepRecord,
  type RolloverResult,
  type RunTurnResult,
  type SessionBaselineSnapshot,
  type ToolProgressEvent,
  type TurnCheckpoint,
  type TurnStreamCallbacks,
} from "./turn_helpers.ts";

export {
  buildOutboundMcpDetail,
  categorizeWakeTools,
  formatCoarseWakePhrase,
  formatPrefixDeltaSummary,
  formatToolActionLabel,
  isSilentWakeModelOutput,
  MAX_TOOL_STEPS,
  renderPinnedLessonsBlock,
  stripTurnEnvelopeForRecall,
  type ActiveActivityProvider,
  type ActiveActivityTurnContext,
  type ActiveTurnJournalStepSnapshot,
  type ActiveTurnSnapshot,
  type ContextUsageSnapshot,
  type DirectEngineDeps,
  type JournalStepRecord,
  type JournalStepTool,
  type PendingToolStepRecord,
  type RolloverReason,
  type RolloverResult,
  type RolloverStatusEvent,
  type RunTurnResult,
  type ToolProgressEvent,
  type TurnCheckpoint,
  type TurnStreamCallbacks,
} from "./turn_helpers.ts";

/**
 * 极薄 Direct Engine（对齐 Spec 01 §2–§5）：
 * - 三明治上下文：Static Prefix（含新段首轮冻结的 <continuity>）会话级锁死 + Append-Only History（按当前 sessionId 完整回放并剥除历史 thinking）+ Dynamic Tail（原话置顶、语境置底，tool_result 绝不重复注入）
 * - 单轮多步工具循环内保留 thinking + signature，429/5xx 指数退避重试 2 次
 * - 接入 Ring 1 极简 3 步召回（recallMemories）并写入 recall_traces 与 turn.done.recallCount
 * - wake [SILENT] 前 16 字符暂缓推流
 * - 达 75% / CONTEXT_OVERFLOW / 手动换段时先同步收尾整理旧段，成功后再切新 session_id 并持久化活跃会话指针
 */
export class DirectEngine {
  private activeState: ActiveSessionRecord;
  /** 已落盘但仍在等待 turnMutex 的排队用户消息 ID（防止正在执行的早先轮次或相邻轮次提前读到未开跑的消息） */
  private readonly queuedUserEventIds = new Set<string>();
  private readonly digestInFlight = new Set<string>();
  private readonly attachmentDigestJobs = new Map<string, Promise<string | null>>();
  private readonly pendingDigests = new Set<Promise<unknown>>();
  private readonly turnMutex: AsyncMutex;
  private needsLegacyContinuity = false;
  private rolloverInProgress = false;
  private lastUsedTokens = 0;
  private lastAssistantModel: string | null = null;
  private activeChatWaiters = 0;
  private yieldableTidyAbort: AbortController | null = null;
  private activeTurn: { turnId: string; mode: "chat" | "wake" } | null = null;
  private activeTurnSnapshotProvider: (() => ActiveTurnSnapshot) | null = null;

  private readonly contextAssembler: DirectContextAssembler;
  private readonly rollover: RolloverCoordinator;

  constructor(private readonly deps: DirectEngineDeps) {
    this.turnMutex = new AsyncMutex({
      now: () => this.deps.clock.now(),
      getSlowWaitMs: () => this.deps.getConfig().diagnostics?.slowLockMs ?? 2_000,
      onSlowWait: (waitMs) => {
        (this.deps.logger ?? noopLogger).warn("engine", "lock.slow_wait", "对话互斥锁等待时间过长", {
          durationMs: waitMs,
          code: "SLOW_LOCK_WAIT",
          meta: { lock: "turnMutex" },
        });
      },
    });
    const init = initActiveSessionState(deps);
    this.activeState = init.activeState;
    this.lastUsedTokens = init.lastUsedTokens;
    this.needsLegacyContinuity = init.needsLegacyContinuity;

    this.contextAssembler = new DirectContextAssembler(deps, {
      getActiveState: () => this.activeState,
      setActiveState: (next) => {
        this.activeState = next;
      },
      getQueuedUserEventIds: () => this.queuedUserEventIds,
      getEffectiveChatCapabilities: () => this.getEffectiveChatCapabilities(),
      getExplicitDigestCapabilities: () => this.getExplicitDigestCapabilities(),
      getSyncProxyCapabilities: (modality) => this.getSyncProxyCapabilities(modality),
      summarizeImagesForSyncProxy: (req) => this.summarizeImagesForSyncProxy(req),
      summarizeAudioForSyncProxy: (req) => this.summarizeAudioForSyncProxy(req),
      isExplicitAudioDigestAvailable: () => this.isExplicitAudioDigestAvailable(),
      scheduleAttachmentDigest: (opts) => this.scheduleAttachmentDigest(opts),
      awaitJobOrAbort: (job, signal) => this.awaitJobOrAbort(job, signal),
    });

    this.rollover = new RolloverCoordinator(deps, {
      getActiveState: () => this.activeState,
      setActiveState: (next) => {
        this.activeState = next;
      },
      getNeedsLegacyContinuity: () => this.needsLegacyContinuity,
      setNeedsLegacyContinuity: (v) => {
        this.needsLegacyContinuity = v;
      },
      getRolloverInProgress: () => this.rolloverInProgress,
      setRolloverInProgress: (v) => {
        this.rolloverInProgress = v;
      },
      getLastUsedTokens: () => this.lastUsedTokens,
      setLastUsedTokens: (v) => {
        this.lastUsedTokens = v;
      },
      getActiveChatWaiters: () => this.activeChatWaiters,
      getYieldableTidyAbort: () => this.yieldableTidyAbort,
      setYieldableTidyAbort: (ac) => {
        this.yieldableTidyAbort = ac;
      },
      getQueuedUserEventIds: () => this.queuedUserEventIds,
      getContextUsage: () => this.getContextUsage(),
      turnMutex: this.turnMutex,
      contextAssembler: this.contextAssembler,
    });
  }

  /**
   * 晚间或开机补跑的 bedtime 完成后调用（调用方必须在释放 tidyMutex 后调用，保证锁单向零死锁）：
   * - 按数据库真实事件校验：若期间用户已发来晚于本次已消化游标的新对话，不中途打断；
   * - 否则切入 fresh 新段（若已在空新段则刷新过渡截止点与待拼 continuity），常驻运行也能每晚自动换段。
   */
  onBedtimeCompleted(digestedUpToEventId?: string | null): Promise<boolean> {
    return this.rollover.onBedtimeCompleted(digestedUpToEventId);
  }

  /**
   * 在 turnMutex 保护下执行可让路的会话尾部整理（如 bedtime）：
   * - 若已有用户聊天在排队或整理途中用户发来新消息，立即 abort 让路且不换段；
   * - 若整理成功且调用方请求换段，在同一把 turnMutex 内原子切入 fresh 新段，防止用户消息插队错位。
   */
  runYieldableSessionTidy<T>(
    opts: { maxSeq?: number | null },
    fn: (ctx: {
      sessionId: string;
      hotSession: HotTidySessionContext | null;
      signal: AbortSignal;
    }) => Promise<{
      result: T;
      shouldRollover: boolean;
      digestedUpToEventId?: string | null;
      /** 显式标明本次整理是否因让路未完成；省略时回落检查 signal.aborted */
      deferred?: boolean;
    }>,
  ): Promise<
    | { deferred: true; sessionId: string }
    | { deferred: false; sessionId: string; result: T; rolledOver: boolean }
  > {
    return this.rollover.runYieldableSessionTidy(opts, fn);
  }

  getActiveSessionId(): string {
    return this.activeState.sessionId;
  }

  isRolloverInProgress(): boolean {
    return this.rolloverInProgress;
  }

  /** 返回当前已进入前台可见态的在途轮次（chat 立即可见，wake 在确认非 [SILENT] 或进入工具调用后可见） */
  getActiveTurn(): { turnId: string; mode: "chat" | "wake" } | null {
    return this.activeTurn ? { ...this.activeTurn } : null;
  }

  /** 返回当前在途可见轮次的实时脱敏快照（供中途打开或重连客户端立即还原思考、工具进度与已生成正文） */
  getActiveTurnSnapshot(): ActiveTurnSnapshot | null {
    if (!this.activeTurn || !this.activeTurnSnapshotProvider) return null;
    return this.activeTurnSnapshotProvider();
  }

  /** 判断指定用户事件是否已在等待 turnMutex 队列中 */
  isUserEventQueued(userEventId: string): boolean {
    return this.queuedUserEventIds.has(userEventId);
  }

  /** 返回当前排队等待执行的用户事件 ID 快照（供后台整理轮跳过未回复消息） */
  getQueuedUserEventIds(): ReadonlySet<string> {
    return new Set(this.queuedUserEventIds);
  }

  /** 等待当前正在执行的对话轮或换段锁释放（用于开启记忆 MCP 出差模式前的安全交接） */
  waitForTurnIdle(): Promise<void> {
    return this.turnMutex.runExclusive(async () => {});
  }

  /** 主动失效当前会话静态前缀缓存（用于关闭记忆 MCP 出差模式或配置变更后重新读入最新记忆） */
  invalidateStaticPrefix(reason: PrefixResetReason = "config_change"): Promise<void> {
    return this.rollover.invalidateStaticPrefix(reason);
  }

  private computeEffectiveRolloverLimit(mode: "chat" | "wake" = "chat"): number {
    const baseLimit = Math.max(1, Math.floor(this.deps.chatModel.contextWindow * ROLLOVER_RATIO));
    const limits = this.deps.getConfig().llm?.contextLimits;
    const custom = mode === "wake" ? limits?.solo : limits?.chat;
    if (typeof custom === "number" && Number.isFinite(custom) && custom >= 1000) {
      return Math.min(baseLimit, Math.floor(custom));
    }
    return baseLimit;
  }

  getContextUsage(): ContextUsageSnapshot {
    const limitTokens = this.computeEffectiveRolloverLimit("chat");
    const ratio = Math.min(1, Math.max(0, this.lastUsedTokens / limitTokens));
    return {
      usedTokens: this.lastUsedTokens,
      limitTokens,
      ratio,
    };
  }

  /** 删消息或切换助手版本后，按当前活跃会话数据库记录重新同步 Token 水位 */
  syncContextUsageFromStore(): ContextUsageSnapshot {
    this.lastUsedTokens =
      this.activeState.fresh && !this.deps.events.hasMessagesInSession(this.activeState.sessionId)
        ? 0
        : this.deps.events.getLatestSessionUsageTokens(this.activeState.sessionId);
    return this.getContextUsage();
  }

  /** 手动「存记忆换段」：在互斥锁保护下先同步完成旧段整理，成功后再切新 session_id */
  manualRollover(): Promise<RolloverResult> {
    return this.rollover.manualRollover();
  }

  /** 盘中贴纸库变更时通过 <prefix_delta> 增量同步，不破坏当前段 Static Prefix 缓存 */
  notifyStickersUpdated(): void {
    this.contextAssembler.notifyStickersUpdated();
  }

  /** 兼容测试反射调用 buildHistoryMessages（spec14_slice3.test.ts） */
  private buildHistoryMessages(
    userLabel: string,
    excludeUserEventId?: string,
    historyBeforeSeq?: number,
  ): ChatMessage[] {
    return this.contextAssembler.buildHistoryMessages(
      userLabel,
      excludeUserEventId,
      historyBeforeSeq,
    );
  }

  private getEffectiveChatCapabilities(): ResolvedModelCapabilities {
    if (this.deps.chatModel.capabilities) {
      return this.deps.chatModel.capabilities;
    }
    const configured = resolveConfiguredSlotCapabilities(this.deps.getConfig(), "chat", {
      catalog: this.deps.modelCatalog,
      probeCache: this.deps.probeCache,
      explicitOnly: true,
    });
    if (configured) return configured;
    return synthesizeLegacyCapabilities({
      supportsImage: true,
      supportsAudio: Boolean(this.deps.chatModel.supportsAudioInput),
      supportsVideo: false,
    });
  }

  private getExplicitDigestCapabilities(): ResolvedModelCapabilities | null {
    const cfg = this.deps.getConfig();
    if (this.deps.forceDigestModel && this.deps.digestModel) {
      return (
        this.deps.digestModel.capabilities ??
        synthesizeLegacyCapabilities({
          supportsImage: true,
          supportsAudio: Boolean(this.deps.digestModel.supportsAudioInput),
          supportsVideo: false,
        })
      );
    }
    return resolveConfiguredSlotCapabilities(cfg, "digest", {
      catalog: this.deps.modelCatalog,
      probeCache: this.deps.probeCache,
      explicitOnly: true,
    });
  }

  private getSyncProxyCapabilities(modality: MediaModality): ResolvedModelCapabilities | null {
    if (this.deps.mediaDigestClient) {
      const caps = this.deps.mediaDigestClient.getCapabilities(modality, "foreground");
      if (caps) return caps;
    }
    if (modality === "image" && this.deps.forceDigestModel && this.deps.digestModel) {
      return (
        this.deps.digestModel.capabilities ??
        synthesizeLegacyCapabilities({ supportsImage: true })
      );
    }
    if (modality === "audio" && this.deps.audioDigestClient) {
      const ok = this.deps.audioDigestClient.canSummarize
        ? this.deps.audioDigestClient.canSummarize()
        : true;
      if (ok) return synthesizeLegacyCapabilities({ supportsAudio: true });
    }
    const cfg = this.deps.getConfig();
    for (const slotName of ["digest", "memory_task"] as const) {
      const caps = resolveConfiguredSlotCapabilities(cfg, slotName, {
        catalog: this.deps.modelCatalog,
        probeCache: this.deps.probeCache,
        explicitOnly: true,
      });
      if (caps && caps[modality].status === "supported") {
        return caps;
      }
    }
    return null;
  }

  private async summarizeImagesForSyncProxy(req: {
    images: ChatImageContent[];
    contextHint?: string;
    isVideoKeyframes?: boolean;
    durationSec?: number;
    signal?: AbortSignal;
  }): Promise<string | null> {
    if (this.deps.mediaDigestClient) {
      return this.deps.mediaDigestClient.summarizeImage(
        {
          images: req.images,
          contextHint: req.contextHint,
          isVideoKeyframes: req.isVideoKeyframes,
          durationSec: req.durationSec,
          timeoutMs: this.deps.digestTimeoutMs,
          signal: req.signal,
        },
        "foreground",
      );
    }
    if (!this.deps.digestModel || req.images.length === 0) return null;
    try {
      let text = "";
      for await (const chunk of this.deps.digestModel.stream({
        purpose: "digest",
        systemPrompt: "请用中文客观简洁概括图片内容（1-3句，不超过200字），不要角色扮演或使用第一人称。",
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: req.contextHint
                  ? `用户附言（仅供参考）：${req.contextHint}\n请客观概括所附图片画面内容。`
                  : "请客观概括所附图片画面内容。",
              },
              ...req.images,
            ],
            timestamp: Date.now(),
          },
        ],
        tools: [],
        maxTokens: 512,
        thinkingLevel: "off",
        signal: req.signal,
      })) {
        if (req.signal?.aborted || chunk.type === "error") return null;
        if (chunk.type === "text_delta") text += chunk.delta;
      }
      const cleaned = redactSecrets(text.replace(/\s+/g, " ").trim()).text;
      return cleaned || null;
    } catch {
      return null;
    }
  }

  private async summarizeAudioForSyncProxy(req: {
    audioBase64: string;
    mimeType: string;
    durationSec: number;
    source?: "mic" | "system_audio" | "music_track";
    mode?: "clip" | "music_full";
    trackLabel?: string;
    userText?: string;
    signal?: AbortSignal;
  }): Promise<string | null> {
    const client = this.deps.mediaDigestClient ?? this.deps.audioDigestClient;
    if (!client) return null;
    return client.summarizeAudio({
      ...req,
      timeoutMs: this.deps.digestTimeoutMs,
    });
  }

  /**
   * 后台异步音频摘要是否可用（严格对齐 Spec 11 §4.1：要求显式配置 slots.digest 或测试显式注入，绝不回落 chat）
   */
  private isExplicitAudioDigestAvailable(): boolean {
    if (this.deps.mediaDigestClient) {
      return this.deps.mediaDigestClient.canSummarizeModality("audio", "background");
    }
    const client = this.deps.audioDigestClient;
    if (!client) return false;
    return client.canSummarize ? client.canSummarize() : true;
  }

  /** 检查显式后台视频摘要能力是否可用（绝不回落至 chat） */
  private isExplicitVideoDigestAvailable(): boolean {
    return Boolean(this.deps.mediaDigestClient?.canSummarizeModality("video", "background"));
  }

  /** 在不取消后台摘要落盘的前提下，让当前轮等待响应中止/编辑信号，防止卡死 turnMutex */
  private awaitJobOrAbort<T>(job: Promise<T>, signal?: AbortSignal): Promise<T | null> {
    if (!signal) return job;
    if (signal.aborted) return Promise.resolve(null);
    return new Promise<T | null>((resolve) => {
      const onAbort = () => resolve(null);
      signal.addEventListener("abort", onAbort, { once: true });
      job.then(
        (val) => {
          signal.removeEventListener("abort", onAbort);
          resolve(val);
        },
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve(null);
        },
      );
    });
  }

  /** 当前是否具备可运行的附件摘要槽位（区分视觉/音频能力，严格遵循显式 digest 边界，绝不回落 chat） */
  canRunAttachmentDigest(opts?: { hasVisual?: boolean; hasAudio?: boolean }): boolean {
    if (!this.deps.media) return false;
    const explicitDigestCaps = this.getExplicitDigestCapabilities();
    const visualConfigured = Boolean(
      this.deps.digestModel &&
        (this.deps.forceDigestModel ||
          (isDigestSlotConfigured(this.deps.getConfig()) &&
            (!explicitDigestCaps || explicitDigestCaps.image.status !== "unsupported"))),
    );
    if (opts && (opts.hasVisual !== undefined || opts.hasAudio !== undefined)) {
      const canVisual =
        Boolean(opts.hasVisual) && (visualConfigured || this.isExplicitVideoDigestAvailable());
      const canAudio = Boolean(opts.hasAudio) && this.isExplicitAudioDigestAvailable();
      return canVisual || canAudio;
    }
    return visualConfigured || this.isExplicitVideoDigestAvailable();
  }

  /** 当前是否具备可运行的伴看剧情摘要槽位（优先 cinema_digest，缺省回落 digest；支持纯台词，不强依赖 media 仓） */
  canRunCinemaDigest(): boolean {
    const cinemaModel = this.deps.cinemaDigestModel ?? this.deps.digestModel;
    if (!cinemaModel) return false;
    return Boolean(
      this.deps.forceCinemaDigestModel ||
        this.deps.forceDigestModel ||
        isCinemaDigestSlotConfigured(this.deps.getConfig()),
    );
  }

  scheduleAttachmentDigest(opts: {
    eventId: string;
    attachments?: string[];
    videoClip?: VideoClipDigestInput;
    voiceClip?: VoiceClipDigestInput;
    userText?: string;
    force?: boolean;
  }): Promise<string | null> | null {
    const digestModel = this.deps.digestModel;
    const audioDigestClient = this.deps.mediaDigestClient
      ? {
          canSummarize: () => this.deps.mediaDigestClient!.canSummarizeModality("audio", "background"),
          summarizeAudio: (req: Parameters<AudioDigestClient["summarizeAudio"]>[0]) =>
            this.deps.mediaDigestClient!.summarizeAudio(req, "background"),
        }
      : this.deps.audioDigestClient;
    const media = this.deps.media;
    if (!media) return null;
    const explicitDigestCaps = this.getExplicitDigestCapabilities();
    const visualConfigured = Boolean(
      digestModel &&
        (this.deps.forceDigestModel ||
          (isDigestSlotConfigured(this.deps.getConfig()) &&
            (!explicitDigestCaps || explicitDigestCaps.image.status !== "unsupported"))),
    );
    const hasImages =
      (Array.isArray(opts.attachments) && opts.attachments.length > 0) ||
      Boolean(opts.videoClip && opts.videoClip.frameHashes.length > 0);
    const hasNativeVideo = Boolean(opts.videoClip?.mediaHash);
    const hasAudio = Boolean(opts.voiceClip?.mediaHash);
    const canVisual = hasImages && visualConfigured;
    const canNativeVideo = hasNativeVideo && this.isExplicitVideoDigestAvailable();
    const canAudio = hasAudio && this.isExplicitAudioDigestAvailable();
    if (!canVisual && !canNativeVideo && !canAudio) return null;
    if (this.digestInFlight.has(opts.eventId)) {
      return this.attachmentDigestJobs.get(opts.eventId) ?? null;
    }

    this.digestInFlight.add(opts.eventId);
    const job = digestEventAttachments({
      eventId: opts.eventId,
      events: this.deps.events,
      digestModel: canVisual ? digestModel : undefined,
      audioDigestClient: canAudio ? audioDigestClient : undefined,
      videoDigestClient: canNativeVideo
        ? {
            summarizeVideo: (req) => this.deps.mediaDigestClient!.summarizeVideo(req, "background"),
          }
        : undefined,
      media,
      attachments: canVisual ? opts.attachments : undefined,
      videoClip: canVisual || canNativeVideo ? opts.videoClip : undefined,
      voiceClip: canAudio ? opts.voiceClip : undefined,
      userText: opts.userText,
      timeoutMs: this.deps.digestTimeoutMs,
      force: opts.force,
      onStateChanged: (ev) => this.deps.onAttachmentDigestUpdated?.(ev),
    }).finally(() => {
      this.digestInFlight.delete(opts.eventId);
      this.attachmentDigestJobs.delete(opts.eventId);
      this.pendingDigests.delete(job);
    });
    this.attachmentDigestJobs.set(opts.eventId, job);
    this.pendingDigests.add(job);
    return job;
  }

  /**
   * 并行触发当轮伴看剧情摘要（不阻塞主对话首字；与 scheduleAttachmentDigest 共用去重与停机等待集合）：
   * - 仅当配置了 llm.slots.digest（或测试 forceDigestModel）且本轮包含新画面或新台词/接力时运行；
   * - 跳过纯复用旧图无新台词的闲聊轮次；结果回填 events.metadata.cinemaDigest 供后续历史回放与睡前整理使用。
   */
  scheduleCinemaDigest(opts: {
    eventId: string;
    snapshot: CinemaDigestSnapshotInput;
    userText?: string;
    force?: boolean;
  }): Promise<string | null> | null {
    const cinemaModel = this.deps.cinemaDigestModel ?? this.deps.digestModel;
    if (!cinemaModel) return null;
    if (
      !this.deps.forceCinemaDigestModel &&
      !this.deps.forceDigestModel &&
      !isCinemaDigestSlotConfigured(this.deps.getConfig())
    ) {
      return null;
    }
    if (!shouldDigestCinemaSnapshot(opts.snapshot)) return null;
    const dedupeKey = `cinema:${opts.eventId}`;
    if (this.digestInFlight.has(dedupeKey)) return null;

    this.digestInFlight.add(dedupeKey);
    const job = digestCinemaTurnEvent({
      eventId: opts.eventId,
      events: this.deps.events,
      db: this.deps.db,
      digestModel: cinemaModel,
      media: this.deps.media,
      snapshot: opts.snapshot,
      userText: opts.userText,
      timeoutMs: this.deps.digestTimeoutMs ?? DEFAULT_CINEMA_DIGEST_TIMEOUT_MS,
      force: opts.force,
      onStateChanged: (ev) => this.deps.onCinemaDigestUpdated?.(ev),
      onScheduleRunningSynopsis: (refreshJob) => {
        this.pendingDigests.add(refreshJob);
        void refreshJob.finally(() => {
          this.pendingDigests.delete(refreshJob);
        });
      },
    }).finally(() => {
      this.digestInFlight.delete(dedupeKey);
      this.pendingDigests.delete(job);
    });
    this.pendingDigests.add(job);
    return job;
  }

  /** 等待当前所有在途并行附件摘要完成（供优雅停机与测试使用） */
  async waitForPendingDigests(): Promise<void> {
    while (this.pendingDigests.size > 0) {
      await Promise.allSettled(Array.from(this.pendingDigests));
    }
  }

  /**
   * 串行执行一轮对话或主动唤醒（ChatTurnLock 保护）。
   */
  runTurn(opts: {
    mode: "chat" | "wake";
    userText?: string;
    userEventId?: string;
    stickerId?: string;
    attachments?: string[];
    videoClip?: VideoClipDigestInput;
    voiceClip?: VoiceClipDigestInput;
    urgent?: boolean;
    wakeReason?: string;
    activityHint?: string;
    turnId?: string;
    groupId?: string;
    version?: number;
    historyBeforeSeq?: number;
    resumeCheckpoint?: TurnCheckpoint;
    signal?: AbortSignal;
    callbacks?: TurnStreamCallbacks;
  }): Promise<RunTurnResult> {
    const queuedUserId =
      opts.mode === "chat" &&
      opts.userEventId &&
      !opts.groupId &&
      opts.historyBeforeSeq === undefined
        ? opts.userEventId
        : null;
    if (opts.mode === "chat") {
      this.activeChatWaiters += 1;
      if (queuedUserId) {
        this.queuedUserEventIds.add(queuedUserId);
      }
      if (this.yieldableTidyAbort && !this.yieldableTidyAbort.signal.aborted) {
        this.yieldableTidyAbort.abort();
      }
    }
    const enqueueAtMs = this.deps.clock.now();
    return this.turnMutex
      .runExclusive(() => this.executeTurn(opts, enqueueAtMs))
      .finally(() => {
        if (queuedUserId) {
          this.queuedUserEventIds.delete(queuedUserId);
        }
        if (opts.mode === "chat") {
          this.activeChatWaiters = Math.max(0, this.activeChatWaiters - 1);
        }
      });
  }

  private async executeTurn(
    opts: {
      mode: "chat" | "wake";
      userText?: string;
      userEventId?: string;
      stickerId?: string;
      attachments?: string[];
      videoClip?: VideoClipDigestInput;
      voiceClip?: VoiceClipDigestInput;
      urgent?: boolean;
      wakeReason?: string;
      activityHint?: string;
      turnId?: string;
      groupId?: string;
      version?: number;
      historyBeforeSeq?: number;
      resumeCheckpoint?: TurnCheckpoint;
      signal?: AbortSignal;
      callbacks?: TurnStreamCallbacks;
    },
    enqueueAtMs: number = this.deps.clock.now(),
  ): Promise<RunTurnResult> {
    const turnStartMs = this.deps.clock.now();
    const timing = new TurnTimingAccumulator();
    timing.lockWaitMs = Math.max(0, turnStartMs - enqueueAtMs);
    const turnPurpose = resolveTurnLlmPurpose(opts.mode, opts.wakeReason);
    let turnStatus: "ok" | "failed" = "ok";
    const turnId = opts.turnId ?? ulid(turnStartMs);

    // 停机或上游已取消时直接短路返回，避免在 DB 即将关闭前仍触发查库或拼接提示词
    if (opts.signal?.aborted) {
      return {
        turnId,
        sessionId: this.activeState.sessionId,
        message: null,
        text: "",
        thinking: "",
        recallCount: 0,
        aborted: true,
        silent: false,
        rolledOver: false,
        touchedMemoryPaths: [],
      };
    }

    // 已取得 turnMutex 进入本轮执行：从“等待中排队集合”移出；若排队期间对应用户消息已被软删或弃用，直接短路退出避免生成孤立回复
    let checkpointInvalidatedByNewerConversation = false;
    if (opts.userEventId) {
      this.queuedUserEventIds.delete(opts.userEventId);
      const storedUser = this.deps.events.getById(opts.userEventId);
      if (!storedUser || storedUser.status !== "active") {
        return {
          turnId,
          sessionId: this.activeState.sessionId,
          message: null,
          text: "",
          thinking: "",
          recallCount: 0,
          aborted: true,
          silent: false,
          rolledOver: false,
          touchedMemoryPaths: [],
        };
      }
      // 在顺延 seq 之前复核：若排队等待锁期间已插入新对话/唤醒轮，旧检查点不再包含最新历史，必须失效重算
      if (opts.resumeCheckpoint && this.deps.events.hasActiveConversationEventAfter(storedUser.seq)) {
        checkpointInvalidatedByNewerConversation = true;
      }
      // 若该用户消息是在上一轮同步换段或唤醒/忙碌轮期间排队落盘的，重绑到新 sessionId 并将 seq 顺延至最新尾部（绝不排在旧回复之前）
      if (!opts.groupId) {
        if (storedUser.sessionId !== this.activeState.sessionId) {
          this.deps.events.rebindEventSessionId(storedUser.id, this.activeState.sessionId);
        }
        if (opts.mode === "chat" && opts.historyBeforeSeq === undefined) {
          const reordered = this.deps.events.moveEventToTail(opts.userEventId);
          if (reordered.moved && reordered.event) {
            opts.callbacks?.onUserMessageReordered?.(reordered.event);
          }
        }
      }
    }

    // 若携带图片、短视频抽帧或系统音频/无文字语音，立即起跑轻量 digest 摘要（附言先脱敏再发往摘要模型）
    if (
      opts.userEventId &&
      ((opts.attachments && opts.attachments.length > 0) ||
        opts.videoClip ||
        (opts.voiceClip && (opts.voiceClip.source === "system_audio" || !opts.userText?.trim())))
    ) {
      void this.scheduleAttachmentDigest({
        eventId: opts.userEventId,
        attachments: opts.attachments,
        videoClip: opts.videoClip,
        voiceClip: opts.voiceClip,
        userText: opts.userText ? redactSecrets(opts.userText).text : undefined,
      });
    }

    let turnSessionId = this.activeState.sessionId;
    const cp =
      !checkpointInvalidatedByNewerConversation &&
      opts.resumeCheckpoint &&
      opts.resumeCheckpoint.sessionId === turnSessionId
        ? opts.resumeCheckpoint
        : undefined;
    const tier1Tools = this.deps.registry.getTier1Definitions();

    let systemPrompt: string;
    let messages: ChatMessage[];
    let dynamicUserContent: ChatUserContent | null = null;
    let initialHistoryCount = 0;
    let injectedDoorNoteMaxId: string | null;
    let injectedNoticeMaxId: string | null = null;
    let injectedDeskMaxUpdatedAt: number | null = null;
    let injectedHubMaxUpdatedAt: number | null = null;
    let injectedDrawerTitlesMaxUpdatedAt: number | null = null;
    let injectedHousePresenceMaxUpdatedAt: number | null = null;
    let pendingBaselineSnapshot: SessionBaselineSnapshot | null = null;
    let consumedPrefixDeltaEntries: Array<[string, string]> = [];
    let pendingAnnouncedStateLongTerm: { set: true; value: string | null } | null = null;
    let pendingTurnEnvelope: TurnEnvelope | null = null;
    let pendingLessonPins: Array<{
      path: string;
      title: string;
      body: string;
      updatedAt: number;
    }> = [];
    let deliveredDueKeys: string[] = [];
    let recallCount: number;
    let historyChars = 0;
    let runtimeChars = 0;
    let recallChars = 0;
    let wakeCinemaSnapshot: Record<string, unknown> | undefined = cp?.wakeCinemaSnapshot;
    let wakeTimeHint: string | null = cp?.wakeTimeHint ?? null;
    let wakeTurnEnvelope: TurnEnvelope | null = cp?.wakeTurnEnvelope ?? null;
    let wakeSilentEnvelope: TurnEnvelope | null = cp?.wakeSilentEnvelope ?? null;

    const identity = await readIdentityProfile(
      this.deps.dataDir,
      this.deps.clock.now(),
      this.deps.clock.timeZone,
    );
    const userLabel = identity.userName ?? identity.userPronoun ?? "TA";

    const userPromptForTurn = this.deps.getConfig().userPrompt ?? "";
    let recordedSentUserPrompt = Boolean(cp);
    const markUserPromptSentOnce = () => {
      if (recordedSentUserPrompt) return;
      recordedSentUserPrompt = true;
      this.deps.events.recordSentUserPrompt(userPromptForTurn, this.deps.clock.now());
    };

    const isReroll = Boolean(opts.groupId || opts.historyBeforeSeq !== undefined);
    if (cp) {
      systemPrompt = cp.systemPrompt;
      messages = [...cp.messages];
      initialHistoryCount = Math.max(0, messages.length - 1);
      injectedDoorNoteMaxId = cp.injectedDoorNoteMaxId;
      injectedNoticeMaxId = cp.injectedNoticeMaxId;
      injectedDeskMaxUpdatedAt = cp.injectedDeskMaxUpdatedAt ?? null;
      injectedHubMaxUpdatedAt = cp.injectedHubMaxUpdatedAt ?? null;
      injectedDrawerTitlesMaxUpdatedAt = cp.injectedDrawerTitlesMaxUpdatedAt ?? null;
      injectedHousePresenceMaxUpdatedAt = cp.injectedHousePresenceMaxUpdatedAt ?? null;
      pendingBaselineSnapshot = cp.pendingBaselineSnapshot ?? null;
      consumedPrefixDeltaEntries = cp.consumedPrefixDeltaEntries ?? [];
      pendingAnnouncedStateLongTerm = cp.pendingAnnouncedStateLongTerm ?? null;
      pendingTurnEnvelope = cp.pendingTurnEnvelope ?? null;
      pendingLessonPins = cp.pendingLessonPins ? [...cp.pendingLessonPins] : [];
      recallCount = cp.recallCount;
      if (cp.recallCount > 0 && this.deps.db && cp.turnId !== turnId) {
        cloneTurnRecallTraces(this.deps.db, cp.turnId, turnId, this.deps.clock.now());
      }
    } else {
      const assembleStartMs = this.deps.clock.now();
      await this.rollover.ensureContinuityFrozen();
      systemPrompt = await this.contextAssembler.getOrBuildStaticPrefix();
      const history = this.contextAssembler.buildHistoryMessages(
        userLabel,
        opts.userEventId,
        opts.historyBeforeSeq,
      );
      initialHistoryCount = history.length;
      historyChars = history.reduce(
        (acc, m) =>
          acc +
          (typeof m.content === "string"
            ? m.content.length
            : Array.isArray(m.content)
              ? m.content.reduce((s, p) => s + (p.type === "text" ? p.text.length : 0), 0)
              : 0),
        0,
      );
      const recentTurns = history
        .filter(
          (m): m is { role: "user" | "assistant"; content: string; timestamp: number } =>
            (m.role === "user" || m.role === "assistant") &&
            typeof m.content === "string" &&
            m.content.trim().length > 0,
        )
        .map((m) => ({
          role: m.role,
          content: m.role === "user" ? stripTurnEnvelopeForRecall(m.content) : m.content,
        }))
        .filter((m) => m.content.trim().length > 0)
        .slice(-(this.deps.getConfig().recall?.queryWindowTurns ?? 4));
      const storedUserForActivity =
        opts.mode === "chat" && opts.userEventId
          ? this.deps.events.getById(opts.userEventId)
          : null;
      const rawExistingSnapshot = storedUserForActivity?.metadata?.cinemaSnapshot;
      const existingCinemaSnapshot =
        rawExistingSnapshot &&
        typeof rawExistingSnapshot === "object" &&
        !Array.isArray(rawExistingSnapshot)
          ? (rawExistingSnapshot as object)
          : undefined;
      const rawUserShare = storedUserForActivity?.metadata?.userShare;
      const existingUserShare =
        rawUserShare &&
        typeof rawUserShare === "object" &&
        !Array.isArray(rawUserShare) &&
        typeof (rawUserShare as { content?: unknown }).content === "string"
          ? {
              title:
                typeof (rawUserShare as { title?: unknown }).title === "string"
                  ? (rawUserShare as { title: string }).title
                  : "未命名便签",
              content: (rawUserShare as { content: string }).content,
              ...(Array.isArray((rawUserShare as { images?: unknown }).images)
                ? {
                    images: ((rawUserShare as { images: unknown[] }).images).filter(
                      (x): x is string => typeof x === "string" && x.trim().length > 0,
                    ),
                  }
                : {}),
            }
          : undefined;
      const existingEnvelopePrefix = storedUserForActivity
        ? getEventEnvelopePrefix(storedUserForActivity)
        : "";
      let turnEnvelopeText: string | null = existingEnvelopePrefix || null;
      if (opts.mode === "chat") {
        if (!turnEnvelopeText && !isReroll) {
          const nowMsForTurn = storedUserForActivity?.createdAt ?? this.deps.clock.now();
          const delta = await this.contextAssembler.collectTurnDeltaItems({
            nowMs: nowMsForTurn,
            tz: this.deps.clock.timeZone,
            userLabel,
          });
          injectedNoticeMaxId = delta.injectedNoticeMaxId;
          injectedDeskMaxUpdatedAt = delta.injectedDeskMaxUpdatedAt;
          injectedHubMaxUpdatedAt = delta.injectedHubMaxUpdatedAt;
          injectedDrawerTitlesMaxUpdatedAt = delta.injectedDrawerTitlesMaxUpdatedAt;
          injectedHousePresenceMaxUpdatedAt = delta.injectedHousePresenceMaxUpdatedAt;
          pendingBaselineSnapshot = delta.pendingBaselineSnapshot;
          consumedPrefixDeltaEntries = delta.consumedPrefixDeltaEntries;
          pendingAnnouncedStateLongTerm = delta.pendingAnnouncedStateLongTerm;
          const prevInteractionMs = this.deps.events.getPreviousSessionInteractionMs(
            this.activeState.sessionId,
            {
              excludeEventId: opts.userEventId,
              excludeEventIds: this.queuedUserEventIds,
              beforeSeq: storedUserForActivity?.seq ?? opts.historyBeforeSeq,
            },
          );
          const envelope = buildTurnEnvelope({
            prevInteractionMs,
            nowMs: nowMsForTurn,
            timeZone: this.deps.clock.timeZone,
            items: delta.items,
          });
          if (envelope) {
            turnEnvelopeText = envelope.rendered;
            // 推迟到非静默轮次成功落盘后再写回 metadata.turnEnvelope，避免失败重试跳过游标推进或重复固化
            if (opts.userEventId) {
              pendingTurnEnvelope = envelope;
            }
          }
        }
      } else if (opts.mode === "wake") {
        const nowMsForTurn = this.deps.clock.now();
        const delta = await this.contextAssembler.collectTurnDeltaItems({
          nowMs: nowMsForTurn,
          tz: this.deps.clock.timeZone,
          userLabel,
        });
        injectedNoticeMaxId = delta.injectedNoticeMaxId;
        injectedDeskMaxUpdatedAt = delta.injectedDeskMaxUpdatedAt;
        injectedHubMaxUpdatedAt = delta.injectedHubMaxUpdatedAt;
        injectedDrawerTitlesMaxUpdatedAt = delta.injectedDrawerTitlesMaxUpdatedAt;
        injectedHousePresenceMaxUpdatedAt = delta.injectedHousePresenceMaxUpdatedAt;
        pendingBaselineSnapshot = delta.pendingBaselineSnapshot;
        consumedPrefixDeltaEntries = delta.consumedPrefixDeltaEntries;
        pendingAnnouncedStateLongTerm = delta.pendingAnnouncedStateLongTerm;
        const prevNonSilentMs = this.deps.events.getPreviousSessionInteractionMs(
          this.activeState.sessionId,
          {
            excludeEventIds: this.queuedUserEventIds,
            beforeSeq: opts.historyBeforeSeq,
          },
        );
        const prevAnyMs = this.deps.events.getPreviousSessionInteractionMs(
          this.activeState.sessionId,
          {
            excludeEventIds: this.queuedUserEventIds,
            beforeSeq: opts.historyBeforeSeq,
            includeSilentWake: true,
          },
        );
        const prevInteractionMs =
          prevNonSilentMs !== null && prevAnyMs !== null
            ? Math.max(prevNonSilentMs, prevAnyMs)
            : (prevNonSilentMs ?? prevAnyMs);
        const envelope = buildTurnEnvelope({
          prevInteractionMs,
          nowMs: nowMsForTurn,
          timeZone: this.deps.clock.timeZone,
          items: delta.items,
        });
        wakeTurnEnvelope = envelope;
        wakeSilentEnvelope = buildTurnEnvelope({
          prevInteractionMs,
          nowMs: nowMsForTurn,
          timeZone: this.deps.clock.timeZone,
          items: [],
        });
        turnEnvelopeText = envelope?.rendered ?? null;
      }
      const dynamic = await this.contextAssembler.buildDynamicUserMessage({
        mode: opts.mode,
        turnId,
        userEventId: opts.userEventId,
        userText: opts.userText ?? "",
        userLabel,
        ...(turnEnvelopeText ? { turnEnvelope: turnEnvelopeText } : {}),
        recentTurns,
        stickerId: opts.stickerId,
        attachments: opts.attachments,
        videoClip: opts.videoClip,
        voiceClip: opts.voiceClip,
        ...(existingUserShare ? { userShare: existingUserShare } : {}),
        urgent: opts.urgent,
        wakeReason: opts.wakeReason,
        activityHint: opts.activityHint,
        ...(existingCinemaSnapshot ? { replayActivitySnapshot: existingCinemaSnapshot } : {}),
        ...(isReroll && !existingCinemaSnapshot ? { skipLiveActivityFetch: true } : {}),
        signal: opts.signal,
      });
      if (
        opts.mode === "chat" &&
        !isReroll &&
        !existingCinemaSnapshot &&
        opts.userEventId &&
        dynamic.activitySnapshot
      ) {
        const digestSnapshot = dynamic.activitySnapshot as CinemaDigestSnapshotInput;
        const { verifiedCharacters: _omitForPersist, ...persistedSnapshot } =
          dynamic.activitySnapshot as Record<string, unknown>;
        const updatedUserEv = this.deps.events.setCinemaSnapshot(
          opts.userEventId,
          persistedSnapshot,
        );
        if (updatedUserEv) {
          this.deps.onCinemaSnapshotUpdated?.(updatedUserEv);
        }
        // 与主模型并行生成当轮伴看剧情摘要（仅含新图或新台词时触发，绝不阻塞主对话）
        void this.scheduleCinemaDigest({
          eventId: opts.userEventId,
          snapshot: digestSnapshot,
          userText: opts.userText ? redactSecrets(opts.userText).text : undefined,
        });
      } else if (
        opts.mode === "wake" &&
        dynamic.activitySnapshot &&
        formatCoarseWakePhrase(opts.wakeReason) === "一起看视频时醒的"
      ) {
        const { verifiedCharacters: _omitForPersist, ...persistedSnapshot } =
          dynamic.activitySnapshot as Record<string, unknown>;
        wakeCinemaSnapshot = persistedSnapshot;
      }
      dynamicUserContent = dynamic.content;
      injectedDoorNoteMaxId = dynamic.injectedDoorNoteMaxId;
      deliveredDueKeys = dynamic.deliveredDueKeys;
      recallCount = dynamic.recallCount;
      recallChars = dynamic.recallChars;
      runtimeChars = dynamic.runtimeChars;
      timing.recallMs = dynamic.recallMs;
      timing.mediaPrepMs = dynamic.mediaPrepMs;
      timing.assembleMs = Math.max(0, this.deps.clock.now() - assembleStartMs - timing.recallMs - timing.mediaPrepMs);
      pendingLessonPins = dynamic.lessonPins.map((p) => ({
        path: p.path,
        title: p.title,
        body: p.body,
        updatedAt: p.updatedAt,
      }));
      messages = [
        ...history,
        { role: "user", content: dynamic.content, timestamp: this.deps.clock.now() },
      ];
    }
    const assembleEndMs = this.deps.clock.now();
    if (!cp && timing.assembleMs === 0) {
      timing.assembleMs = Math.max(0, assembleEndMs - turnStartMs);
    }

    const toolCtx: ToolExecutionContext = {
      turnId,
      sessionId: turnSessionId,
      mode: opts.mode,
      touchedMemoryPaths: new Set<string>(cp?.touchedMemoryPaths ?? []),
      // 仅统计 express 工具调用次数（排除内联贴纸与图片），避免断点续跑错误扣减 express 额度
      expressionCount: cp ? cp.expressions.filter((e) => !e.sticker && !e.image).length : 0,
      expressions: cp ? [...cp.expressions] : [],
      shares: cp ? [...cp.shares] : [],
      deskCards: cp?.deskCards ? cp.deskCards.map((c) => ({ ...c })) : [],
      musicHandovers: cp?.musicHandovers ? cp.musicHandovers.map((c) => ({ ...c })) : [],
      drawerRequests: cp?.drawerRequests ? cp.drawerRequests.map((c) => ({ ...c })) : [],
      scheduleCards: cp?.scheduleCards
        ? cp.scheduleCards.map((c) => ({
            ...c,
            ...(c.summaryLines ? { summaryLines: [...c.summaryLines] } : {}),
          }))
        : [],
      cinemaProposals: cp?.cinemaProposals ? cp.cinemaProposals.map((c) => ({ ...c })) : [],
      watchInvites: cp?.watchInvites
        ? cp.watchInvites.map((c) => ({
            ...c,
            ...(c.watchSource ? { watchSource: { ...c.watchSource } } : {}),
          }))
        : [],
      pendingDoorUpdates: cp?.pendingDoorUpdates ? cp.pendingDoorUpdates.map((u) => ({ ...u })) : [],
      pendingSystemNotices: cp?.pendingSystemNotices
        ? cp.pendingSystemNotices.map((n) => ({
            ...n,
            ...(n.metadata ? { metadata: { ...n.metadata } } : {}),
          }))
        : [],
      pendingDoorNotes: cp?.pendingDoorNotes ? cp.pendingDoorNotes.map((n) => ({ ...n })) : [],
      signal: opts.signal,
      onExpression: (p) => opts.callbacks?.onExpression?.(p),
      onDeskCard: (card) => opts.callbacks?.onDeskCard?.(card),
      onMusicHandoverCard: (card) => opts.callbacks?.onMusicHandoverCard?.(card),
      onDrawerRequestCard: (card) => opts.callbacks?.onDrawerRequestCard?.(card),
      onScheduleCard: (card) => opts.callbacks?.onScheduleCard?.(card),
      onCinemaProposalCard: (card) => opts.callbacks?.onCinemaProposalCard?.(card),
      onWatchInviteCard: (card) => opts.callbacks?.onWatchInviteCard?.(card),
      onDeskUpdated: (info) => opts.callbacks?.onDeskUpdated?.(info),
      onDrawerUpdated: (info) => opts.callbacks?.onDrawerUpdated?.(info),
      onDrawerRequestUpdated: (req) => opts.callbacks?.onDrawerRequestUpdated?.(req),
      onDoorUpdated: (s, n) => opts.callbacks?.onDoorUpdated?.(s, n),
      onResidentStatusUpdated: (st) => opts.callbacks?.onResidentStatusUpdated?.(st),
      onAvatarsUpdated: (av) => opts.callbacks?.onAvatarsUpdated?.(av),
      onDoorNotePersisted: (ev) => opts.callbacks?.onDoorNotePersisted?.(ev),
      onMessageRetracted: (ev) => opts.callbacks?.onMessageRetracted?.(ev),
      requestApproval: opts.callbacks?.onRequestApproval,
      requestUserInput: opts.callbacks?.onRequestUserInput,
    };

    // 流式正文 `[sticker:id]` / `[image:media:<hash>]` 轻标签解析状态（支持跨 chunk 缓冲、跳过代码块、有序混排落盘）
    const stickerParser = new StickerTagStreamParser();
    const asideFilter = new AsideStreamFilter();
    let turnAside: string | null = cp?.aside ?? null;
    let sawAnyAsideTag = cp?.sawAnyAsideTag ?? false;
    const turnBlocks: MessageBlock[] = cp?.blocks
      ? cp.blocks.map((b) => ({ ...b }))
      : cp?.fullText
        ? [{ type: "text", text: cp.fullText }]
        : [];
    let currentStepBlocks: MessageBlock[] = [];
    let lastStepBlocks: MessageBlock[] = [];
    let inlineStickerCount = toolCtx.expressions.filter((e) => Boolean(e.sticker)).length;
    let inlineImageCount = toolCtx.expressions.filter((e) => Boolean(e.image)).length;
    let sawAnyStickerTag = cp?.sawAnyStickerTag ?? false;
    let visibleFullText = cp?.fullText ?? "";
    let rawFullText = cp?.blocks ? renderBlocksForHistory(cp.blocks) : (cp?.fullText ?? "");

    const appendTextBlockTo = (target: MessageBlock[], text: string) => {
      if (!text) return;
      const last = target[target.length - 1];
      if (last && last.type === "text") {
        last.text += text;
      } else {
        target.push({ type: "text", text });
      }
    };

    const emitParsedPieces = (pieces: StickerStreamPiece[], forwardToCallbacks: boolean) => {
      for (const piece of pieces) {
        if (piece.type === "text") {
          if (!piece.text) continue;
          visibleFullText += piece.text;
          appendTextBlockTo(turnBlocks, piece.text);
          appendTextBlockTo(currentStepBlocks, piece.text);
          if (forwardToCallbacks) {
            opts.callbacks?.onTextDelta?.(piece.text);
          }
          continue;
        }
        if (piece.type === "image_tag") {
          sawAnyStickerTag = true;
          if (inlineImageCount >= MAX_INLINE_IMAGES_PER_TURN) {
            continue;
          }
          const mediaRec = this.deps.media?.get(piece.hash);
          if (!mediaRec || mediaRec.expired || !mediaRec.mimeType.startsWith("image/")) {
            // 未命中有效图片媒体时静默剥离，绝不向用户气泡泄漏 `[image:media:...]`
            continue;
          }
          inlineImageCount += 1;
          const image = {
            hash: mediaRec.hash,
            url: `/api/v1/media/${mediaRec.hash}`,
          };
          turnBlocks.push({ type: "image", ...image });
          currentStepBlocks.push({ type: "image", ...image });
          const payload: ExpressionPayload = { image };
          toolCtx.expressions.push(payload);
          if (forwardToCallbacks) {
            opts.callbacks?.onExpression?.(payload);
          }
          continue;
        }
        sawAnyStickerTag = true;
        if (inlineStickerCount >= MAX_STICKERS_PER_TURN) {
          continue;
        }
        const stickerRec = this.deps.events.getSticker(piece.id);
        if (!stickerRec) {
          // 轻标签未命中贴纸库时静默剥离，绝不向用户气泡泄漏 `[sticker:xxx]`
          continue;
        }
        inlineStickerCount += 1;
        this.deps.events.incrementStickerUsage(stickerRec.id, "resident");
        const sticker = {
          id: stickerRec.id,
          label: stickerRec.label,
          url: `/api/v1/media/${stickerRec.mediaHash}`,
        };
        turnBlocks.push({ type: "sticker", ...sticker });
        currentStepBlocks.push({ type: "sticker", ...sticker });
        const payload: ExpressionPayload = { sticker };
        toolCtx.expressions.push(payload);
        if (forwardToCallbacks) {
          opts.callbacks?.onExpression?.(payload);
        }
      }
    };

    const pushVisibleChunk = (rawDelta: string, forwardToCallbacks: boolean) => {
      const vis = asideFilter.push(rawDelta);
      if (vis) {
        emitParsedPieces(stickerParser.push(vis), forwardToCallbacks);
      }
    };

    const flushAsideAndStickers = (forwardToCallbacks: boolean) => {
      const asideTail = asideFilter.flush();
      if (asideTail.visible) {
        emitParsedPieces(stickerParser.push(asideTail.visible), forwardToCallbacks);
      }
      if (asideTail.sawAsideTag) {
        sawAnyAsideTag = true;
        const nextPart = (asideTail.aside ?? "").trim();
        if (nextPart.length > 0) {
          turnAside =
            turnAside && turnAside.trim().length > 0 ? `${turnAside.trim()}\n${nextPart}` : nextPart;
        } else if (turnAside === null) {
          turnAside = "";
        }
      }
      emitParsedPieces(stickerParser.flush(), forwardToCallbacks);
    };

    const retryDelays = this.deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    const recordedToolCalls: Array<{
      id: string;
      name: string;
      arguments: Record<string, unknown>;
      ok: boolean;
      output: string;
    }> = cp ? [...cp.recordedToolCalls] : [];
    const toolSummary: JournalStepTool[] = cp ? [...cp.toolSummary] : [];
    const toolProgress: ToolProgressEvent[] = cp ? cp.toolProgress.map((tp) => ({ ...tp, turnId })) : [];
    const liveToolProgress: ToolProgressEvent[] = toolProgress.map((tp) => ({ ...tp }));
    const upsertLiveToolProgress = (entry: ToolProgressEvent) => {
      const idx = liveToolProgress.findIndex((t) => t.callId === entry.callId);
      if (idx >= 0) {
        liveToolProgress[idx] = { ...entry };
      } else {
        liveToolProgress.push({ ...entry });
      }
    };
    const journalSteps: JournalStepRecord[] = cp?.journalSteps
      ? cp.journalSteps.map((s) => ({
          step: s.step,
          ...(s.thinking ? { thinking: s.thinking } : {}),
          tools: [...s.tools],
        }))
      : [];
    const pendingToolSteps: PendingToolStepRecord[] = cp?.pendingToolSteps
      ? cp.pendingToolSteps.map((s) => ({
          step: s.step,
          content: s.content,
          thinking: s.thinking,
          ...(s.model ? { model: s.model } : {}),
          ...(s.provider ? { provider: s.provider } : {}),
          toolCalls: s.toolCalls.map((tc) => ({ ...tc, arguments: { ...tc.arguments } })),
          toolResults: s.toolResults.map((tr) => ({ ...tr, arguments: { ...tr.arguments } })),
        }))
      : [];
    const ensureJournalStep = (stepNum: number): JournalStepRecord => {
      let existing = journalSteps.find((s) => s.step === stepNum);
      if (!existing) {
        existing = { step: stepNum, tools: [] };
        journalSteps.push(existing);
      }
      return existing;
    };

    let fullThinking = cp?.fullThinking ?? "";
    const buildLiveActiveTurnSnapshot = (): ActiveTurnSnapshot => {
      const stepMap = new Map<number, ActiveTurnJournalStepSnapshot>();
      for (const js of journalSteps) {
        stepMap.set(js.step, {
          step: js.step,
          ...(js.thinking ? { thinking: redactSecrets(js.thinking).text } : {}),
          tools: [],
        });
      }
      for (const tp of liveToolProgress) {
        if (tp.kind === "screen" || tp.kind === "audio") continue;
        const stepNum = tp.step ?? 0;
        let entry = stepMap.get(stepNum);
        if (!entry) {
          entry = { step: stepNum, tools: [] };
          stepMap.set(stepNum, entry);
        }
        entry.tools.push({ ...tp });
      }
      const orderedSteps = Array.from(stepMap.values())
        .sort((a, b) => a.step - b.step)
        .filter((s) => (s.thinking && s.thinking.length > 0) || s.tools.length > 0);
      return {
        turnId,
        mode: opts.mode,
        thinking: redactSecrets(fullThinking).text,
        text: redactSecrets(visibleFullText).text,
        blocks: turnBlocks.map((b) =>
          b.type === "text" ? { type: "text" as const, text: redactSecrets(b.text).text } : { ...b },
        ),
        expressions: toolCtx.expressions.map((e) => ({ ...e })),
        tools: liveToolProgress.map((t) => ({ ...t })),
        journalSteps: orderedSteps,
      };
    };

    // wake 模式在前 16 字符确认非 [SILENT]（或产生实质工具调用）前暂缓广播
    let streamStarted = opts.mode !== "wake" || Boolean(cp);
    const pendingThinkingChunks: Array<{ delta: string; step: number }> = [];
    let pendingText = "";
    const flushWakeStart = (flushOpts?: { flushStepBuffers?: boolean }) => {
      if (streamStarted) return;
      streamStarted = true;
      this.activeTurn = { turnId, mode: opts.mode };
      this.activeTurnSnapshotProvider = buildLiveActiveTurnSnapshot;
      opts.callbacks?.onTurnStart?.({ turnId, mode: opts.mode });
      for (const item of pendingThinkingChunks) {
        opts.callbacks?.onThinkingDelta?.(item.delta, item.step);
      }
      pendingThinkingChunks.length = 0;
      if (pendingText) {
        const toProcess = pendingText;
        pendingText = "";
        pushVisibleChunk(toProcess, true);
      }
      if (flushOpts?.flushStepBuffers) {
        flushAsideAndStickers(true);
        asideFilter.reset();
        stickerParser.reset();
      }
    };

    if (streamStarted) {
      this.activeTurn = { turnId, mode: opts.mode };
      this.activeTurnSnapshotProvider = buildLiveActiveTurnSnapshot;
      opts.callbacks?.onTurnStart?.({ turnId, mode: opts.mode });
      if (cp) {
        // 断点续跑：先向客户端补推前序已完成步骤的思考链、工具手账进度与前缀正文
        if (cp.journalSteps && cp.journalSteps.length > 0) {
          for (const js of cp.journalSteps) {
            if (js.thinking) {
              opts.callbacks?.onThinkingDelta?.(js.thinking, js.step);
            }
          }
        } else if (cp.fullThinking) {
          opts.callbacks?.onThinkingDelta?.(cp.fullThinking, 0);
        }
        for (const tp of cp.toolProgress) {
          opts.callbacks?.onToolProgress?.({ ...tp, turnId });
        }
        // 回放前序非内联具身表达（震动/氛围/微动），再按 blocks 顺序补推文字、贴纸与图片，保证断点重试界面无丢失
        for (const expr of cp.expressions) {
          if (!expr.sticker && !expr.image) {
            opts.callbacks?.onExpression?.(expr);
          }
        }
        if (cp.blocks && cp.blocks.length > 0) {
          for (const b of cp.blocks) {
            if (b.type === "text") {
              if (b.text) opts.callbacks?.onTextDelta?.(b.text);
            } else if (b.type === "sticker") {
              opts.callbacks?.onExpression?.({
                sticker: { id: b.id, label: b.label, url: b.url },
              });
            } else if (b.type === "image") {
              opts.callbacks?.onExpression?.({
                image: { hash: b.hash, url: b.url },
              });
            }
          }
        } else if (cp.fullText) {
          opts.callbacks?.onTextDelta?.(cp.fullText);
        }
      }
    }

    const cfgForTurn = this.deps.getConfig();
    const effectiveThinkingLevel = resolveEffectiveThinkingLevel(cfgForTurn);
    const effectiveThinkingBudget = cfgForTurn.llm?.thinking?.budgetTokens;
    let activeModelId = this.deps.chatModel.modelId;
    let activeProviderId = this.deps.chatModel.providerId;
    let modelSwitchBroadcasted = false;
    const maybeBroadcastModelSwitch = (modelId: string | undefined, reason?: string) => {
      if (
        modelSwitchBroadcasted ||
        opts.mode !== "chat" ||
        !modelId ||
        !this.lastAssistantModel ||
        this.lastAssistantModel === modelId
      ) {
        return;
      }
      modelSwitchBroadcasted = true;
      opts.callbacks?.onModelSwitched?.({ turnId, model: modelId, reason });
    };
    maybeBroadcastModelSwitch(activeModelId);

    let lastStepText = "";
    let hadToolStepsInTurn = (cp?.completedToolSteps ?? 0) > 0;
    let committedText = visibleFullText;
    let committedBlocks: MessageBlock[] = turnBlocks.map((b) => ({ ...b }));
    let committedSawAnyStickerTag = sawAnyStickerTag;
    let committedAside: string | null = turnAside;
    let committedSawAnyAsideTag = sawAnyAsideTag;
    let committedThinking = fullThinking;
    let completedToolSteps = cp?.completedToolSteps ?? 0;
    let aborted = false;
    let truncated = false;
    let thresholdReached = cp?.rolledOver ?? false;
    let rolledOver = false;
    let overflowRecovered = false;
    let overflowCheckpointDisabled = false;
    let lastUsage: {
      model?: string;
      inputTokens: number;
      outputTokens: number;
      totalTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      estimatedCostUsd?: number;
    } | undefined;
    let lastError: { code: LlmErrorCode; message: string; retryable: boolean } | undefined;
    const chatSlotRef = cfgForTurn.llm?.slots?.chat;
    const chatProviderId = chatSlotRef?.provider?.trim() || this.deps.chatModel.providerId;
    const chatModelId = chatSlotRef?.model?.trim() || this.deps.chatModel.modelId;
    const chatProviderKind = chatProviderId
      ? cfgForTurn.llm?.providers?.[chatProviderId]?.kind
      : undefined;
    let step0PrefixMeta: PrefixCacheTraceMeta | undefined =
      !cp
        ? this.contextAssembler.buildTurnPrefixMeta({
            sessionId: turnSessionId,
            systemPrompt,
            continuityChars: this.activeState.continuity?.length ?? 0,
            historyChars,
            runtimeChars,
            recallChars,
            provider: chatProviderId,
            model: chatModelId,
            providerKind: chatProviderKind,
            nowMs: this.deps.clock.now(),
          })
        : undefined;
    let prefixSentCommitted = false;

    const buildCheckpoint = (): TurnCheckpoint | undefined => {
      if (completedToolSteps <= 0 || overflowCheckpointDisabled) return undefined;
      return {
        turnId,
        sessionId: turnSessionId,
        mode: opts.mode,
        userEventId: opts.userEventId,
        systemPrompt,
        messages: messages.map(sanitizeCheckpointMessage),
        fullText: redactSecrets(committedText).text,
        fullThinking: redactSecrets(committedThinking).text,
        recordedToolCalls: recordedToolCalls.map((tc) => ({
          ...tc,
          arguments: redactUnknownJson(tc.arguments).value,
          output: redactSecrets(tc.output).text,
        })),
        toolSummary: [...toolSummary],
        toolProgress: [...toolProgress],
        journalSteps: journalSteps
          .filter((s) => s.step < completedToolSteps)
          .map((s) => ({
            step: s.step,
            ...(s.thinking ? { thinking: redactSecrets(s.thinking).text } : {}),
            tools: [...s.tools],
          })),
        pendingToolSteps: pendingToolSteps.map((s) => ({
          step: s.step,
          content: redactSecrets(s.content).text,
          thinking: s.thinking ? redactSecrets(s.thinking).text : null,
          ...(s.model ? { model: s.model } : {}),
          ...(s.provider ? { provider: s.provider } : {}),
          toolCalls: s.toolCalls.map((tc) => ({
            ...tc,
            arguments: redactUnknownJson(tc.arguments).value,
          })),
          toolResults: s.toolResults.map((tr) => ({
            ...tr,
            arguments: redactUnknownJson(tr.arguments).value,
            output: redactSecrets(tr.output).text,
          })),
        })),
        blocks: committedBlocks.map((b) =>
          b.type === "text" ? { type: "text" as const, text: redactSecrets(b.text).text } : { ...b },
        ),
        sawAnyStickerTag: committedSawAnyStickerTag,
        ...(committedAside !== null ? { aside: redactSecrets(committedAside).text } : {}),
        sawAnyAsideTag: committedSawAnyAsideTag,
        expressions: [...toolCtx.expressions],
        shares: (toolCtx.shares ?? []).map((sh) => ({
          ...sh,
          title: redactSecrets(sh.title).text,
          content: redactSecrets(sh.content).text,
        })),
        ...(toolCtx.deskCards && toolCtx.deskCards.length > 0
          ? { deskCards: toolCtx.deskCards.map((c) => ({ ...c })) }
          : {}),
        ...(toolCtx.musicHandovers && toolCtx.musicHandovers.length > 0
          ? { musicHandovers: toolCtx.musicHandovers.map((c) => ({ ...c })) }
          : {}),
        ...(toolCtx.drawerRequests && toolCtx.drawerRequests.length > 0
          ? { drawerRequests: toolCtx.drawerRequests.map((c) => ({ ...c })) }
          : {}),
        ...(toolCtx.scheduleCards && toolCtx.scheduleCards.length > 0
          ? {
              scheduleCards: toolCtx.scheduleCards.map((c) => ({
                ...c,
                ...(c.summaryLines ? { summaryLines: [...c.summaryLines] } : {}),
              })),
            }
          : {}),
        ...(toolCtx.cinemaProposals && toolCtx.cinemaProposals.length > 0
          ? { cinemaProposals: toolCtx.cinemaProposals.map((c) => ({ ...c })) }
          : {}),
        ...(toolCtx.watchInvites && toolCtx.watchInvites.length > 0
          ? {
              watchInvites: toolCtx.watchInvites.map((c) => ({
                ...c,
                ...(c.watchSource ? { watchSource: { ...c.watchSource } } : {}),
              })),
            }
          : {}),
        ...(toolCtx.pendingDoorUpdates && toolCtx.pendingDoorUpdates.length > 0
          ? { pendingDoorUpdates: toolCtx.pendingDoorUpdates.map((u) => ({ ...u })) }
          : {}),
        ...(toolCtx.pendingSystemNotices && toolCtx.pendingSystemNotices.length > 0
          ? {
              pendingSystemNotices: toolCtx.pendingSystemNotices.map((n) => ({
                ...n,
                ...(n.metadata ? { metadata: { ...n.metadata } } : {}),
              })),
            }
          : {}),
        ...(toolCtx.pendingDoorNotes && toolCtx.pendingDoorNotes.length > 0
          ? {
              pendingDoorNotes: toolCtx.pendingDoorNotes.map((n) => ({
                content: redactSecrets(n.content).text,
              })),
            }
          : {}),
        touchedMemoryPaths: Array.from(toolCtx.touchedMemoryPaths),
        injectedDoorNoteMaxId,
        injectedNoticeMaxId,
        injectedDeskMaxUpdatedAt,
        injectedHubMaxUpdatedAt,
        injectedDrawerTitlesMaxUpdatedAt,
        injectedHousePresenceMaxUpdatedAt,
        ...(pendingBaselineSnapshot ? { pendingBaselineSnapshot } : {}),
        ...(consumedPrefixDeltaEntries.length > 0 ? { consumedPrefixDeltaEntries } : {}),
        ...(pendingAnnouncedStateLongTerm ? { pendingAnnouncedStateLongTerm } : {}),
        ...(pendingTurnEnvelope ? { pendingTurnEnvelope } : {}),
        ...(pendingLessonPins.length > 0
          ? {
              pendingLessonPins: pendingLessonPins.map((p) => ({
                ...p,
                title: redactSecrets(p.title).text,
                body: redactSecrets(p.body).text,
              })),
            }
          : {}),
        recallCount,
        completedToolSteps,
        rolledOver: thresholdReached,
        ...(wakeCinemaSnapshot ? { wakeCinemaSnapshot } : {}),
        ...(wakeTimeHint ? { wakeTimeHint } : {}),
        ...(wakeTurnEnvelope ? { wakeTurnEnvelope } : {}),
        ...(wakeSilentEnvelope ? { wakeSilentEnvelope } : {}),
      };
    };

    try {
      for (let step = completedToolSteps; step <= MAX_TOOL_STEPS; step++) {
        if (opts.signal?.aborted) {
          aborted = true;
          break;
        }

        // 第 MAX_TOOL_STEPS 步为无工具兜底收尾步，确保连续工具调用达上限后仍能吐出最终正文
        const isWrapUpStep = step === MAX_TOOL_STEPS;
        let stepText = "";
        let stepThinking = "";
        currentStepBlocks = [];
        const stepThinkingAcc = new ThinkingBlockAccumulator();
        let stepStopReason: ChatStopReason | undefined;
        const stepToolCalls: ChatToolCall[] = [];
        let retryStepAfterOverflow = false;

        // 对齐 Spec 01 §1.3：429 / 5xx（RATE_LIMITED / PROVIDER_ERROR）在尚未输出内容前指数退避重试 2 次
        for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
          let retryableFailure: { code: LlmErrorCode; message: string; retryable: boolean } | undefined;
          let overflowFailure: { code: LlmErrorCode; message: string; retryable: boolean } | undefined;
          let producedOutputInAttempt = false;
          let stepPendingSilentText = "";
          let stepSilentChecked = opts.mode !== "wake";
          stepThinkingAcc.reset();
          stepStopReason = undefined;

          const llmStepStartMs = this.deps.clock.now();
          const attachPrefixMeta = step === 0 && !prefixSentCommitted && step0PrefixMeta;
          for await (const chunk of this.deps.chatModel.stream({
            purpose: turnPurpose,
            systemPrompt,
            messages,
            tools: isWrapUpStep ? [] : tier1Tools,
            sessionId: turnSessionId,
            thinkingLevel: effectiveThinkingLevel,
            thinkingBudgetTokens: effectiveThinkingBudget,
            signal: opts.signal,
            trace: {
              turnId,
              sessionId: turnSessionId,
              slot: "chat",
              ...(attachPrefixMeta ? { prefixMeta: step0PrefixMeta } : {}),
            },
          })) {
            if (opts.signal?.aborted) {
              aborted = true;
              break;
            }
            if (
              timing.ttftMs === null &&
              (chunk.type === "thinking_delta" || chunk.type === "text_delta" || chunk.type === "tool_call")
            ) {
              timing.ttftMs = Math.max(0, this.deps.clock.now() - llmStepStartMs);
            }
            const latestModelId = this.deps.chatModel.modelId;
            const latestProviderId = this.deps.chatModel.providerId;
            if (latestProviderId) activeProviderId = latestProviderId;
            if (latestModelId && latestModelId !== activeModelId) {
              activeModelId = latestModelId;
              maybeBroadcastModelSwitch(activeModelId, "fallback");
            }
            if (chunk.type === "thinking_delta") {
              markUserPromptSentOnce();
              stepThinkingAcc.push(chunk);
              if (chunk.delta.length > 0) {
                producedOutputInAttempt = true;
                if (stepThinking.length === 0 && fullThinking.length > 0) {
                  fullThinking += "\n\n";
                }
                stepThinking += chunk.delta;
                fullThinking += chunk.delta;
                const js = ensureJournalStep(step);
                js.thinking = (js.thinking ?? "") + chunk.delta;
                if (streamStarted) {
                  opts.callbacks?.onThinkingDelta?.(chunk.delta, step);
                } else {
                  pendingThinkingChunks.push({ delta: chunk.delta, step });
                }
              }
            } else if (chunk.type === "text_delta") {
              markUserPromptSentOnce();
              producedOutputInAttempt = true;
              stepText += chunk.delta;
              rawFullText += chunk.delta;
              if (streamStarted) {
                if (!stepSilentChecked) {
                  stepPendingSilentText += chunk.delta;
                  const couldBeSilent = couldBeSilentWakePrefix(
                    stepPendingSilentText,
                    toolCtx.pendingDoorNotes,
                  );
                  if (!couldBeSilent) {
                    stepSilentChecked = true;
                    const toEmit = stepPendingSilentText;
                    stepPendingSilentText = "";
                    pushVisibleChunk(toEmit, true);
                  }
                } else {
                  pushVisibleChunk(chunk.delta, true);
                }
              } else {
                pendingText += chunk.delta;
                const couldBeSilent = couldBeSilentWakePrefix(
                  pendingText,
                  toolCtx.pendingDoorNotes,
                );
                if (!couldBeSilent) {
                  flushWakeStart();
                }
              }
            } else if (chunk.type === "tool_call") {
              markUserPromptSentOnce();
              producedOutputInAttempt = true;
              if (!isWrapUpStep) {
                stepToolCalls.push({
                  id: chunk.id,
                  name: chunk.name,
                  arguments: chunk.args,
                  ...(chunk.thoughtSignature ? { thoughtSignature: chunk.thoughtSignature } : {}),
                });
              }
            } else if (chunk.type === "usage") {
              markUserPromptSentOnce();
              if (chunk.stopReason) stepStopReason = chunk.stopReason;
              const fallbackSum =
                (Number.isFinite(chunk.inputTokens) ? chunk.inputTokens : 0) +
                (Number.isFinite(chunk.outputTokens) ? chunk.outputTokens : 0) +
                (typeof chunk.cacheReadTokens === "number" && Number.isFinite(chunk.cacheReadTokens)
                  ? chunk.cacheReadTokens
                  : 0) +
                (typeof chunk.cacheWriteTokens === "number" && Number.isFinite(chunk.cacheWriteTokens)
                  ? chunk.cacheWriteTokens
                  : 0);
              const resolvedTotalTokens =
                Number.isFinite(chunk.totalTokens) && chunk.totalTokens > 0
                  ? Math.floor(chunk.totalTokens)
                  : Math.max(0, Math.floor(fallbackSum));
              if (resolvedTotalTokens > 0) {
                this.lastUsedTokens = resolvedTotalTokens;
              }
              lastUsage = {
                ...(activeModelId ? { model: activeModelId } : {}),
                inputTokens: chunk.inputTokens,
                outputTokens: chunk.outputTokens,
                totalTokens: resolvedTotalTokens,
                ...(chunk.cacheReadTokens !== undefined ? { cacheReadTokens: chunk.cacheReadTokens } : {}),
                ...(chunk.cacheWriteTokens !== undefined ? { cacheWriteTokens: chunk.cacheWriteTokens } : {}),
                ...(chunk.estimatedCostUsd !== undefined ? { estimatedCostUsd: chunk.estimatedCostUsd } : {}),
              };
              // 按当前实际生效模型的窗口实时算阈值（修复 DynamicChatModel 首轮与降级后窗口偏差）
              const effectiveLimit = this.computeEffectiveRolloverLimit(opts.mode);
              if (resolvedTotalTokens >= effectiveLimit) {
                thresholdReached = true;
              }
            } else if (chunk.type === "error") {
              if (chunk.code === "CONTEXT_OVERFLOW") {
                overflowFailure = { code: chunk.code, message: chunk.message, retryable: chunk.retryable };
                break;
              }
              const canRetry =
                !producedOutputInAttempt &&
                (chunk.code === "RATE_LIMITED" || chunk.code === "PROVIDER_ERROR") &&
                attempt < retryDelays.length;
              if (canRetry) {
                retryableFailure = { code: chunk.code, message: chunk.message, retryable: chunk.retryable };
              } else {
                lastError = { code: chunk.code, message: chunk.message, retryable: chunk.retryable };
                opts.callbacks?.onTurnError?.({ turnId, ...lastError });
              }
              break;
            }
          }
          timing.llmTotalMs += Math.max(0, this.deps.clock.now() - llmStepStartMs);
          if (attachPrefixMeta && !prefixSentCommitted && !overflowFailure && !retryableFailure) {
            prefixSentCommitted = true;
            this.contextAssembler.commitTurnPrefixSent({
              sessionId: turnSessionId,
              prefixHash: step0PrefixMeta?.prefixHash,
              provider: activeProviderId ?? chatProviderId,
              model: activeModelId ?? chatModelId,
              nowMs: this.deps.clock.now(),
            });
          }

          if (streamStarted && stepPendingSilentText) {
            const shouldSuppressSilentStepText =
              stepToolCalls.length === 0 &&
              !lastError &&
              !aborted &&
              visibleFullText.trim().length === 0 &&
              isSilentWakeModelOutput(stepText, toolCtx.pendingDoorNotes);
            if (!shouldSuppressSilentStepText) {
              pushVisibleChunk(stepPendingSilentText, true);
            }
            stepPendingSilentText = "";
          }

          if (streamStarted) {
            flushAsideAndStickers(true);
          }
          asideFilter.reset();
          stickerParser.reset();

          if (opts.signal?.aborted) {
            aborted = true;
            break;
          }

          // Spec 01 §1.3 & §2.5：CONTEXT_OVERFLOW 且存在旧历史时，先同步收尾换段并在新段当轮自动重试一次
          if (overflowFailure) {
            const currentUserEv = opts.userEventId
              ? this.deps.events.getById(opts.userEventId)
              : null;
            const cutoffSeq = currentUserEv
              ? Math.max(0, currentUserEv.seq - 1)
              : (this.deps.events.getLatestChatEvent()?.seq ?? null);

            if (
              !overflowRecovered &&
              !producedOutputInAttempt &&
              completedToolSteps === 0 &&
              initialHistoryCount > 0 &&
              dynamicUserContent !== null
            ) {
              const roll = await this.rollover.performRollover({
                reason: "overflow",
                runWrapup: true,
                cutoffSeq,
              });
              if (roll.ok) {
                overflowRecovered = true;
                rolledOver = true;
                thresholdReached = false;
                turnSessionId = this.activeState.sessionId;
                toolCtx.sessionId = turnSessionId;
                if (currentUserEv) {
                  this.deps.events.rebindEventSessionId(currentUserEv.id, turnSessionId);
                }
                // 清空换段前采集的旧段基线/增量待提交状态，避免覆盖新段基线或把旧段 gap/漂移固化进新段
                injectedNoticeMaxId = null;
                injectedDeskMaxUpdatedAt = null;
                injectedHubMaxUpdatedAt = null;
                injectedDrawerTitlesMaxUpdatedAt = null;
                injectedHousePresenceMaxUpdatedAt = null;
                pendingBaselineSnapshot = null;
                consumedPrefixDeltaEntries = [];
                pendingAnnouncedStateLongTerm = null;
                pendingTurnEnvelope = null;
                wakeTurnEnvelope = null;
                wakeSilentEnvelope = null;

                await this.rollover.ensureContinuityFrozen();
                systemPrompt = await this.contextAssembler.getOrBuildStaticPrefix();

                const refreshedUserEv = opts.userEventId
                  ? this.deps.events.getById(opts.userEventId)
                  : null;
                const nowMsForRetry = refreshedUserEv?.createdAt ?? this.deps.clock.now();
                let freshTurnEnvelopeText: string | null = null;
                if (opts.mode === "chat") {
                  if (!isReroll) {
                    const freshDelta = await this.contextAssembler.collectTurnDeltaItems({
                      nowMs: nowMsForRetry,
                      tz: this.deps.clock.timeZone,
                      userLabel,
                    });
                    injectedNoticeMaxId = freshDelta.injectedNoticeMaxId;
                    injectedDeskMaxUpdatedAt = freshDelta.injectedDeskMaxUpdatedAt;
                    injectedHubMaxUpdatedAt = freshDelta.injectedHubMaxUpdatedAt;
                    injectedDrawerTitlesMaxUpdatedAt = freshDelta.injectedDrawerTitlesMaxUpdatedAt;
                    injectedHousePresenceMaxUpdatedAt = freshDelta.injectedHousePresenceMaxUpdatedAt;
                    pendingBaselineSnapshot = freshDelta.pendingBaselineSnapshot;
                    consumedPrefixDeltaEntries = freshDelta.consumedPrefixDeltaEntries;
                    pendingAnnouncedStateLongTerm = freshDelta.pendingAnnouncedStateLongTerm;
                    const freshEnvelope = buildTurnEnvelope({
                      prevInteractionMs: null,
                      nowMs: nowMsForRetry,
                      timeZone: this.deps.clock.timeZone,
                      items: freshDelta.items,
                    });
                    if (freshEnvelope) {
                      freshTurnEnvelopeText = freshEnvelope.rendered;
                      if (opts.userEventId) {
                        pendingTurnEnvelope = freshEnvelope;
                      }
                    }
                  }
                } else if (opts.mode === "wake") {
                  const freshDelta = await this.contextAssembler.collectTurnDeltaItems({
                    nowMs: nowMsForRetry,
                    tz: this.deps.clock.timeZone,
                    userLabel,
                  });
                  injectedNoticeMaxId = freshDelta.injectedNoticeMaxId;
                  injectedDeskMaxUpdatedAt = freshDelta.injectedDeskMaxUpdatedAt;
                  injectedHubMaxUpdatedAt = freshDelta.injectedHubMaxUpdatedAt;
                  injectedDrawerTitlesMaxUpdatedAt = freshDelta.injectedDrawerTitlesMaxUpdatedAt;
                  injectedHousePresenceMaxUpdatedAt = freshDelta.injectedHousePresenceMaxUpdatedAt;
                  pendingBaselineSnapshot = freshDelta.pendingBaselineSnapshot;
                  consumedPrefixDeltaEntries = freshDelta.consumedPrefixDeltaEntries;
                  pendingAnnouncedStateLongTerm = freshDelta.pendingAnnouncedStateLongTerm;
                  wakeTurnEnvelope = buildTurnEnvelope({
                    prevInteractionMs: null,
                    nowMs: nowMsForRetry,
                    timeZone: this.deps.clock.timeZone,
                    items: freshDelta.items,
                  });
                  wakeSilentEnvelope = buildTurnEnvelope({
                    prevInteractionMs: null,
                    nowMs: nowMsForRetry,
                    timeZone: this.deps.clock.timeZone,
                    items: [],
                  });
                  freshTurnEnvelopeText = wakeTurnEnvelope?.rendered ?? null;
                }
                const rawRetrySnapshot = refreshedUserEv?.metadata?.cinemaSnapshot;
                const retryCinemaSnapshot =
                  (rawRetrySnapshot &&
                  typeof rawRetrySnapshot === "object" &&
                  !Array.isArray(rawRetrySnapshot)
                    ? (rawRetrySnapshot as object)
                    : undefined) ?? wakeCinemaSnapshot;
                const rawRetryShare = refreshedUserEv?.metadata?.userShare;
                const retryUserShare =
                  rawRetryShare &&
                  typeof rawRetryShare === "object" &&
                  !Array.isArray(rawRetryShare) &&
                  typeof (rawRetryShare as { content?: unknown }).content === "string"
                    ? {
                        title:
                          typeof (rawRetryShare as { title?: unknown }).title === "string"
                            ? (rawRetryShare as { title: string }).title
                            : "未命名便签",
                        content: (rawRetryShare as { content: string }).content,
                        ...(Array.isArray((rawRetryShare as { images?: unknown }).images)
                          ? {
                              images: ((rawRetryShare as { images: unknown[] }).images).filter(
                                (x): x is string => typeof x === "string" && x.trim().length > 0,
                              ),
                            }
                          : {}),
                      }
                    : undefined;
                const freshDynamic = await this.contextAssembler.buildDynamicUserMessage({
                  mode: opts.mode,
                  turnId,
                  userEventId: opts.userEventId,
                  userText: opts.userText ?? "",
                  userLabel,
                  ...(freshTurnEnvelopeText ? { turnEnvelope: freshTurnEnvelopeText } : {}),
                  recentTurns: [],
                  stickerId: opts.stickerId,
                  attachments: opts.attachments,
                  videoClip: opts.videoClip,
                  voiceClip: opts.voiceClip,
                  ...(retryUserShare ? { userShare: retryUserShare } : {}),
                  urgent: opts.urgent,
                  wakeReason: opts.wakeReason,
                  activityHint: opts.activityHint,
                  ...(retryCinemaSnapshot ? { replayActivitySnapshot: retryCinemaSnapshot } : {}),
                  ...(!retryCinemaSnapshot ? { skipLiveActivityFetch: true } : {}),
                  signal: opts.signal,
                });
                dynamicUserContent = freshDynamic.content;
                injectedDoorNoteMaxId = freshDynamic.injectedDoorNoteMaxId;
                deliveredDueKeys = freshDynamic.deliveredDueKeys;
                recallCount = freshDynamic.recallCount;
                historyChars = 0;
                runtimeChars = freshDynamic.runtimeChars;
                recallChars = freshDynamic.recallChars;
                step0PrefixMeta = this.contextAssembler.buildTurnPrefixMeta({
                  sessionId: turnSessionId,
                  systemPrompt,
                  continuityChars: this.activeState.continuity?.length ?? 0,
                  historyChars: 0,
                  runtimeChars: freshDynamic.runtimeChars,
                  recallChars: freshDynamic.recallChars,
                  provider: chatProviderId,
                  model: chatModelId,
                  providerKind: chatProviderKind,
                  nowMs: this.deps.clock.now(),
                });
                prefixSentCommitted = false;
                messages = [
                  { role: "user", content: dynamicUserContent, timestamp: this.deps.clock.now() },
                ];
                initialHistoryCount = 0;
                retryStepAfterOverflow = true;
                break;
              }
            } else if (completedToolSteps > 0) {
              // 多步工具调用中途溢出：同步换段且禁用溢出检查点，避免重试陷入同载荷死循环
              overflowCheckpointDisabled = true;
              const roll = await this.rollover.performRollover({
                reason: "overflow",
                runWrapup: true,
                cutoffSeq,
              });
              if (roll.ok) {
                rolledOver = true;
                if (currentUserEv) {
                  this.deps.events.rebindEventSessionId(currentUserEv.id, this.activeState.sessionId);
                }
              }
            }

            lastError = overflowFailure;
            opts.callbacks?.onTurnError?.({ turnId, ...lastError });
            break;
          }

          if (retryableFailure) {
            const waitMs = retryDelays[attempt]!;
            (this.deps.logger ?? noopLogger).warn(
              "engine",
              "llm.retry",
              "对话模型遇到可重试错误，准备退避重试",
              {
                turnId,
                sessionId: this.activeState.sessionId,
                code: retryableFailure.code,
                meta: {
                  mode: opts.mode,
                  step: step + 1,
                  attempt: attempt + 1,
                  maxAttempts: retryDelays.length,
                  waitMs,
                  error: sanitizeLogError(retryableFailure.message, this.deps.dataDir),
                },
              },
            );
            await sleepWithAbort(waitMs, opts.signal);
            continue;
          }
          break;
        }

        if (retryStepAfterOverflow) {
          step -= 1;
          continue;
        }

        if (lastError || aborted) break;

        // 无论首步还是工具步后，只要模型流意外静默断开（无正文、无新工具调用、无正常 stopReason，即使此前吐出过半截 thinking），均转判可重试错误而非误落盘半成品或静默吞错
        if (
          stepToolCalls.length === 0 &&
          stepText.length === 0 &&
          !stepStopReason
        ) {
          lastError = {
            code: "PROVIDER_ERROR",
            message:
              completedToolSteps > 0
                ? "模型在工具调用后中断返回，未能完成回复，请重试"
                : "模型中断返回，未能生成回复正文，请重试",
            retryable: true,
          };
          opts.callbacks?.onTurnError?.({ turnId, ...lastError });
          break;
        }

        if (stepStopReason === "length" && stepToolCalls.length === 0) {
          const emptyWholeTurn =
            visibleFullText.trim().length === 0 &&
            toolCtx.expressions.length === 0 &&
            (toolCtx.shares?.length ?? 0) === 0;
          const emptyPostToolStep = completedToolSteps > 0 && stepText.trim().length === 0;
          (this.deps.logger ?? noopLogger).warn(
            "engine",
            "llm.truncated_max_tokens",
            "对话模型输出达到 maxTokens 上限被截断",
            {
              turnId,
              sessionId: this.activeState.sessionId,
              code: "OUTPUT_TRUNCATED",
              meta: {
                mode: opts.mode,
                step: step + 1,
                emptyOutput: emptyWholeTurn || emptyPostToolStep,
                ...(activeModelId ? { model: activeModelId } : {}),
              },
            },
          );
          if (emptyWholeTurn || emptyPostToolStep) {
            lastError = {
              code: "PROVIDER_ERROR",
              message:
                "模型输出达到上限被截断，未能生成回复正文（可在设置中调大该模型的 maxTokens 或降低思考深度）",
              retryable: true,
            };
            opts.callbacks?.onTurnError?.({ turnId, ...lastError });
            break;
          }
          truncated = true;
        }

        // 单轮多步工具循环：完整保留本步 thinking + signature（含多思考块与模型元信息）发回模型，并将工具调用与返回原样落库
        if (!isWrapUpStep && stepToolCalls.length > 0) {
          // 唤醒轮一旦进入实质工具调用即刻转入前台可见态，先补推 turn.start、冲刷并复位本步缓冲再广播 turn.tool，避免前序 <aside> 污染后续步
          flushWakeStart({ flushStepBuffers: true });
          hadToolStepsInTurn = true;
          messages.push({
            role: "assistant",
            content: stepText,
            ...stepThinkingAcc.toAssistantFields(),
            toolCalls: stepToolCalls,
            ...(activeModelId ? { model: activeModelId } : {}),
            ...(activeProviderId ? { provider: activeProviderId } : {}),
            timestamp: this.deps.clock.now(),
          });

          const stepToolResults: Array<{ tc: ChatToolCall; ok: boolean; output: string }> = [];
          for (const tc of stepToolCalls) {
            const innerName =
              tc.name === "tool_call" && typeof tc.arguments.name === "string"
                ? tc.arguments.name.trim()
                : tc.name;
            const innerArgs =
              tc.name === "tool_call" &&
              tc.arguments.arguments &&
              typeof tc.arguments.arguments === "object" &&
              !Array.isArray(tc.arguments.arguments)
                ? (tc.arguments.arguments as Record<string, unknown>)
                : tc.arguments;
            const isEmbodiedOnly = tc.name === "express";
            const isPrivateFsOp =
              ((innerName === "fs_list" ||
                innerName === "fs_read" ||
                innerName === "fs_write" ||
                innerName === "fs_edit") &&
                innerArgs.space === "private") ||
              (innerName === "fs_move" &&
                (innerArgs.from_space === "private" || innerArgs.to_space === "private"));
            const isDeskWriteOp =
              ((innerName === "fs_write" || innerName === "fs_edit") &&
                (innerArgs.space === "desk" ||
                  (!innerArgs.space &&
                    typeof innerArgs.path === "string" &&
                    !innerArgs.path.trim().startsWith("/") &&
                    !innerArgs.path.trim().startsWith("~")))) ||
              (innerName === "fs_move" && innerArgs.to_space === "desk");
            const toolKind: "general" | "screen" | "audio" =
              innerName === "look_at_screen" ? "screen" : "general";
            const summaryToolName = isPrivateFsOp ? "drawer_private" : innerName;
            let toolLabel = formatToolActionLabel(innerName, opts.mode);
            if (isDeskWriteOp && innerName === "fs_move") {
              const prefix = opts.mode === "wake" ? "趁你不在，" : "";
              toolLabel = `${prefix}在书桌上放了一份内容`;
            } else if (isPrivateFsOp) {
              const prefix = opts.mode === "wake" ? "趁你不在，" : "";
              if (innerName === "fs_write" || innerName === "fs_edit") {
                toolLabel = `${prefix}往抽屉里写了一点东西`;
              } else if (innerName === "fs_move") {
                toolLabel = `${prefix}整理了一下抽屉`;
              } else {
                toolLabel = `${prefix}翻看了自己的抽屉`;
              }
            } else if (isDeskWriteOp) {
              const prefix = opts.mode === "wake" ? "趁你不在，" : "";
              toolLabel = `${prefix}在书桌上放了一份内容`;
            } else if (innerName === "cinema.get_frame_at") {
              const prog = typeof innerArgs.progress === "string" ? innerArgs.progress.trim() : "";
              const secAgo =
                typeof innerArgs.seconds_ago === "number" && Number.isFinite(innerArgs.seconds_ago)
                  ? Math.max(0, Math.floor(innerArgs.seconds_ago))
                  : 0;
              const wantAudio = innerArgs.include_audio === true;
              const suffix = wantAudio ? "画面与剧声" : "画面";
              if (prog) {
                toolLabel = `回看 ${prog} ${suffix}`;
              } else if (secAgo > 0) {
                toolLabel = `回看 ${secAgo} 秒前${suffix}`;
              } else if (wantAudio) {
                toolLabel = "回看了刚才的画面与剧声";
              }
            }
            const outboundMcpDetail = !isPrivateFsOp
              ? buildOutboundMcpDetail(innerName, innerArgs)
              : undefined;
            if (!isEmbodiedOnly) {
              const runningProgress: ToolProgressEvent = {
                turnId,
                callId: tc.id,
                name: summaryToolName,
                label: toolLabel,
                kind: toolKind,
                status: "running",
                step,
                ...(outboundMcpDetail ? { detail: outboundMcpDetail } : {}),
              };
              upsertLiveToolProgress(runningProgress);
              opts.callbacks?.onToolProgress?.(runningProgress);
            }

            const prevDeskCardCount = toolCtx.deskCards?.length ?? 0;
            const toolStartMs = this.deps.clock.now();
            const result = await this.deps.registry.invoke(tc.name, tc.arguments, toolCtx);
            timing.toolsTotalMs += Math.max(0, this.deps.clock.now() - toolStartMs);
            timing.toolCallsCount += 1;
            stepToolResults.push({ tc, ok: result.ok, output: result.output });
            recordedToolCalls.push(
              isPrivateFsOp
                ? {
                    id: tc.id,
                    name: "drawer_private",
                    arguments: { space: "private" },
                    ok: result.ok,
                    output: result.ok ? "[私密抽屉操作已完成]" : "[私密抽屉操作未成功]",
                  }
                : {
                    id: tc.id,
                    name: tc.name,
                    arguments: tc.arguments,
                    ok: result.ok,
                    output: result.output,
                  },
            );
            const emittedDeskCard =
              result.ok &&
              isDeskWriteOp &&
              (toolCtx.deskCards?.length ?? 0) >= prevDeskCardCount &&
              (toolCtx.deskCards?.length ?? 0) > 0;
            if (!isEmbodiedOnly) {
              const finalLabel =
                !isPrivateFsOp && typeof result.previewLabel === "string" && result.previewLabel.trim()
                  ? result.previewLabel.trim()
                  : toolLabel;
              const previewImageUrl =
                !isPrivateFsOp &&
                result.ok &&
                typeof result.previewImageUrl === "string" &&
                result.previewImageUrl.trim()
                  ? result.previewImageUrl.trim()
                  : undefined;
              const previewAudioUrl =
                !isPrivateFsOp &&
                result.ok &&
                typeof result.previewAudioUrl === "string" &&
                result.previewAudioUrl.trim()
                  ? result.previewAudioUrl.trim()
                  : undefined;
              const previewDurationSec =
                previewAudioUrl &&
                typeof result.previewDurationSec === "number" &&
                Number.isFinite(result.previewDurationSec) &&
                result.previewDurationSec > 0
                  ? Math.round(result.previewDurationSec)
                  : undefined;
              // Spec 09：Psyber 写入/搬上共享书桌成功后直出可点开 DeskCard，不再藏入灰色工具手账折卡
              if (!emittedDeskCard) {
                const summaryEntry: JournalStepTool = {
                  name: summaryToolName,
                  label: finalLabel,
                  ok: result.ok,
                  kind: toolKind,
                  ...(previewImageUrl ? { previewImageUrl } : {}),
                  ...(previewAudioUrl ? { previewAudioUrl } : {}),
                  ...(previewDurationSec !== undefined ? { previewDurationSec } : {}),
                  ...(outboundMcpDetail ? { detail: outboundMcpDetail } : {}),
                };
                toolSummary.push(summaryEntry);
                ensureJournalStep(step).tools.push(summaryEntry);
              }
              const doneProgress: ToolProgressEvent = {
                turnId,
                callId: tc.id,
                name: summaryToolName,
                label: finalLabel,
                kind: toolKind,
                status: result.ok ? "done" : "error",
                step,
                ...(previewImageUrl ? { previewImageUrl } : {}),
                ...(previewAudioUrl ? { previewAudioUrl } : {}),
                ...(previewDurationSec !== undefined ? { previewDurationSec } : {}),
                ...(outboundMcpDetail ? { detail: outboundMcpDetail } : {}),
              };
              upsertLiveToolProgress(doneProgress);
              toolProgress.push(doneProgress);
              opts.callbacks?.onToolProgress?.(doneProgress);
            }
            // Spec 01 §2.2：tool_result 绝不重复追加 <runtime_context>
            messages.push({
              role: "toolResult",
              toolCallId: tc.id,
              toolName: tc.name,
              content: result.output,
              ...(result.images && result.images.length > 0 ? { images: result.images } : {}),
              ...(result.audios && result.audios.length > 0 ? { audios: result.audios } : {}),
              ...(result.videos && result.videos.length > 0 ? { videos: result.videos } : {}),
              isError: !result.ok,
              timestamp: this.deps.clock.now(),
            });
          }

          // 暂存本步 tool_step 与 tool_result，待本轮最终落盘（含 silent / aborted）前再按序写入 events，避免中途报错遗留孤儿工具行
          pendingToolSteps.push({
            step,
            content: stepText,
            thinking: stepThinking || null,
            ...(activeModelId ? { model: activeModelId } : {}),
            ...(activeProviderId ? { provider: activeProviderId } : {}),
            toolCalls: stepToolCalls,
            toolResults: stepToolResults.map((item) => ({
              toolCallId: item.tc.id,
              toolName: item.tc.name,
              arguments: item.tc.arguments,
              ok: item.ok,
              output: item.output,
            })),
          });

          committedText = visibleFullText;
          committedBlocks = turnBlocks.map((b) => ({ ...b }));
          committedSawAnyStickerTag = sawAnyStickerTag;
          committedAside = turnAside;
          committedSawAnyAsideTag = sawAnyAsideTag;
          committedThinking = fullThinking;
          completedToolSteps = step + 1;
          continue;
        }

        lastStepText = stepText;
        lastStepBlocks = compactMessageBlocks(currentStepBlocks);
        break;
      }

      const flushPendingDoorUpdates = (): number | null => {
        let maxSeq: number | null = null;
        if (toolCtx.pendingDoorUpdates && toolCtx.pendingDoorUpdates.length > 0) {
          for (const upd of toolCtx.pendingDoorUpdates) {
            const { event: doorEv } = this.deps.events.append({
              sessionId: turnSessionId,
              turnId,
              role: "system",
              kind: "door.updated",
              content: upd.content,
              metadata: { from: upd.from, to: upd.to, note: upd.note },
            });
            maxSeq = maxSeq === null ? doorEv.seq : Math.max(maxSeq, doorEv.seq);
            opts.callbacks?.onSystemNoticePersisted?.(doorEv);
          }
          toolCtx.pendingDoorUpdates.length = 0;
        }
        if (toolCtx.pendingSystemNotices && toolCtx.pendingSystemNotices.length > 0) {
          for (const notice of toolCtx.pendingSystemNotices) {
            const { event: noticeEv } = this.deps.events.append({
              sessionId: turnSessionId,
              turnId,
              role: "system",
              kind: notice.kind,
              content: notice.content,
              metadata: notice.metadata ?? null,
            });
            maxSeq = maxSeq === null ? noticeEv.seq : Math.max(maxSeq, noticeEv.seq);
            opts.callbacks?.onSystemNoticePersisted?.(noticeEv);
          }
          toolCtx.pendingSystemNotices.length = 0;
        }
        if (toolCtx.pendingDoorNotes && toolCtx.pendingDoorNotes.length > 0) {
          for (const note of toolCtx.pendingDoorNotes) {
            const { event: noteEv } = this.deps.events.append({
              sessionId: turnSessionId,
              turnId,
              role: "assistant",
              kind: "door_note",
              content: note.content,
            });
            maxSeq = maxSeq === null ? noteEv.seq : Math.max(maxSeq, noteEv.seq);
            opts.callbacks?.onDoorNotePersisted?.(noteEv);
          }
          toolCtx.pendingDoorNotes.length = 0;
        }
        return maxSeq;
      };

      const syncStaticPrefixDelta = async () => {
        if (lastError) return;
        await this.contextAssembler.syncStaticPrefixDelta(toolCtx.touchedMemoryPaths);
      };

      // 仅当本轮未报错且实际写入 memory/ 时才精准 Git 提交（报错轮保留触碰记录待断点重试一并提交）
      const touched = Array.from(toolCtx.touchedMemoryPaths);
      if (!lastError && touched.length > 0) {
        await commitMemoryPaths(this.deps.dataDir, touched, `memory(turn): ${turnId}`);
        if (touched.includes("core/self.md") || touched.includes("core/user.md")) {
          const updatedIdentity = await readIdentityProfile(
            this.deps.dataDir,
            this.deps.clock.now(),
            this.deps.clock.timeZone,
          );
          opts.callbacks?.onIdentityUpdated?.(updatedIdentity);
        }
      }

      const shareCount = toolCtx.shares?.length ?? 0;
      const deskCardCount = toolCtx.deskCards?.length ?? 0;
      const musicHandoverCount = toolCtx.musicHandovers?.length ?? 0;
      const drawerRequestCount = toolCtx.drawerRequests?.length ?? 0;
      const scheduleCardCount = toolCtx.scheduleCards?.length ?? 0;
      const cinemaProposalCount = toolCtx.cinemaProposals?.length ?? 0;
      const watchInviteCount = toolCtx.watchInvites?.length ?? 0;

      // wake 静默判定：基于真实可见输出/非文本块与最后一步文本，避免跨步拼接的前序 <aside> 误吞后续正式回复
      const hasVisibleOutput =
        visibleFullText.trim().length > 0 || turnBlocks.some((b) => b.type !== "text");
      const silenceCandidateText = hadToolStepsInTurn ? lastStepText : rawFullText;
      const isSilent =
        opts.mode === "wake" &&
        !lastError &&
        !aborted &&
        !hasVisibleOutput &&
        watchInviteCount === 0 &&
        (isSilentWakeModelOutput(silenceCandidateText, toolCtx.pendingDoorNotes) ||
          (silenceCandidateText.trim() === "" &&
            toolCtx.expressions.length === 0 &&
            shareCount === 0 &&
            deskCardCount === 0 &&
            musicHandoverCount === 0 &&
            drawerRequestCount === 0 &&
            scheduleCardCount === 0 &&
            cinemaProposalCount === 0));

      // Spec 01 §2.2：只要交互/唤醒轮正常完成（含 wake [SILENT]），推进 door_notes_read 游标
      if (!lastError && !aborted && injectedDoorNoteMaxId) {
        this.deps.events.setCursor("door_notes_read", injectedDoorNoteMaxId);
        opts.callbacks?.onDoorNotesRead?.(injectedDoorNoteMaxId);
      }

      let auditEventsFlushed = false;
      const flushTurnAuditEvents = (silentWake = false) => {
        if (auditEventsFlushed) return;
        auditEventsFlushed = true;
        if (opts.mode === "wake") {
          const wakeReasonText = opts.wakeReason ?? "定时心跳";
          const wakeMeta: Record<string, unknown> = {
            wakeReason: wakeReasonText,
            wakePhrase: formatCoarseWakePhrase(wakeReasonText),
          };
          if (wakeCinemaSnapshot) {
            wakeMeta.cinemaSnapshot = wakeCinemaSnapshot;
          }
          // 静默唤醒不推进游标，绝不能把未消费增量事件列表永久固化进 wake_trigger 历史
          const envToPersist = silentWake ? wakeSilentEnvelope : wakeTurnEnvelope;
          if (envToPersist) {
            wakeMeta.turnEnvelope = envToPersist;
          } else if (wakeTimeHint) {
            wakeMeta.timeHint = wakeTimeHint;
          }
          const { event: wakeTriggerEv } = this.deps.events.append({
            sessionId: turnSessionId,
            turnId,
            role: "user",
            kind: "wake_trigger",
            content: wakeReasonText,
            metadata: wakeMeta,
          });
          opts.callbacks?.onWakeTriggerPersisted?.(wakeTriggerEv);
        }
        for (const pin of pendingLessonPins) {
          this.deps.events.append({
            sessionId: turnSessionId,
            turnId,
            groupId: opts.groupId ?? null,
            version: opts.version ?? 1,
            role: "system",
            kind: "lesson_pin",
            content: pin.body,
            metadata: {
              cardPath: pin.path,
              path: pin.path,
              title: pin.title,
              updatedAt: pin.updatedAt,
              ...(opts.userEventId ? { userEventId: opts.userEventId } : {}),
            },
          });
        }
        pendingLessonPins.length = 0;
        for (const stepRec of pendingToolSteps) {
          this.deps.events.append({
            sessionId: turnSessionId,
            turnId,
            groupId: opts.groupId ?? null,
            version: opts.version ?? 1,
            role: "assistant",
            kind: "tool_step",
            content: stepRec.content,
            thinking: stepRec.thinking,
            metadata: {
              step: stepRec.step,
              ...(stepRec.model ? { model: stepRec.model } : {}),
              ...(stepRec.provider ? { provider: stepRec.provider } : {}),
              toolCalls: stepRec.toolCalls,
            },
          });
          for (const item of stepRec.toolResults) {
            this.deps.events.append({
              sessionId: turnSessionId,
              turnId,
              groupId: opts.groupId ?? null,
              version: opts.version ?? 1,
              role: "tool",
              kind: "tool_result",
              content: item.output,
              metadata: {
                step: stepRec.step,
                toolCallId: item.toolCallId,
                toolName: item.toolName,
                arguments: item.arguments,
                ok: item.ok,
              },
            });
          }
        }
        pendingToolSteps.length = 0;
      };

      if (isSilent) {
        await syncStaticPrefixDelta();
        flushTurnAuditEvents(true);
        const nonEmptyJournalSteps = journalSteps.filter(
          (s) => (s.thinking && s.thinking.trim().length > 0) || s.tools.length > 0,
        );
        const wakeCategories = categorizeWakeTools(toolSummary.map((t) => t.name));
        const silentMeta: Record<string, unknown> = {
          silent: true,
          ownTime: true,
          wakeReason: opts.wakeReason ?? "定时心跳",
        };
        if (wakeCategories.length > 0) silentMeta.wakeCategories = wakeCategories;
        if (recordedToolCalls.length > 0) silentMeta.toolCalls = recordedToolCalls;
        if (toolSummary.length > 0) silentMeta.toolSummary = toolSummary;
        if (nonEmptyJournalSteps.length > 0) silentMeta.journalSteps = nonEmptyJournalSteps;
        if (activeModelId) silentMeta.model = activeModelId;
        if (lastUsage) silentMeta.usage = lastUsage;
        if (recallCount > 0) silentMeta.recallCount = recallCount;
        // 静默唤醒轮仍可能触发过通知类工具并已发出实时 SSE，账本元数据需同步留痕以免前后端状态脱节
        if (drawerRequestCount > 0 && toolCtx.drawerRequests) {
          silentMeta.drawerRequests = toolCtx.drawerRequests.slice(0, 10);
        }
        if (scheduleCardCount > 0 && toolCtx.scheduleCards) {
          silentMeta.scheduleCards = toolCtx.scheduleCards.slice(0, 10);
        }
        if (cinemaProposalCount > 0 && toolCtx.cinemaProposals) {
          silentMeta.cinemaProposals = toolCtx.cinemaProposals.slice(0, 10);
        }
        const silentSplit = splitTrailingAside(silenceCandidateText);
        const silentSawAside = sawAnyAsideTag || silentSplit.sawAsideTag;
        const splitAsideTrimmed = (silentSplit.aside ?? "").trim();
        let silentAsideValue = sawAnyAsideTag && turnAside !== null ? turnAside.trim() : "";
        if (!sawAnyAsideTag && splitAsideTrimmed) {
          silentAsideValue = splitAsideTrimmed;
        } else if (
          sawAnyAsideTag &&
          splitAsideTrimmed &&
          !silentAsideValue.split("\n").includes(splitAsideTrimmed)
        ) {
          silentAsideValue = silentAsideValue
            ? `${silentAsideValue}\n${splitAsideTrimmed}`
            : splitAsideTrimmed;
        }
        if (silentSawAside) {
          silentMeta.aside = silentAsideValue.trim();
        }
        const persistStartMs = this.deps.clock.now();
        const { event: silentEvent } = this.deps.events.append({
          sessionId: turnSessionId,
          turnId,
          role: "assistant",
          kind: "wake",
          content: "[SILENT]",
          thinking: fullThinking || null,
          metadata: silentMeta,
        });
        timing.persistMs += Math.max(0, this.deps.clock.now() - persistStartMs);
        timing.silent = true;
        opts.callbacks?.onAssistantPersisted?.(silentEvent);
        this.contextAssembler.flushPendingInitialBaseline();
        const flushedMaxSeq = flushPendingDoorUpdates();
        if (thresholdReached) {
          const roll = await this.rollover.performRollover({
            reason: "threshold",
            runWrapup: true,
            cutoffSeq: flushedMaxSeq !== null ? Math.max(silentEvent.seq, flushedMaxSeq) : silentEvent.seq,
          });
          if (roll.ok) rolledOver = true;
        }
        opts.callbacks?.onTurnSilence?.({ turnId, ownTime: opts.mode === "wake" });
        return {
          turnId,
          sessionId: turnSessionId,
          message: silentEvent,
          text: "",
          thinking: fullThinking,
          recallCount,
          aborted: false,
          silent: true,
          rolledOver,
          touchedMemoryPaths: touched,
        };
      }

      if (
        !lastError &&
        !streamStarted &&
        (rawFullText.trim().length > 0 ||
          toolCtx.expressions.length > 0 ||
          shareCount > 0 ||
          musicHandoverCount > 0 ||
          drawerRequestCount > 0 ||
          scheduleCardCount > 0 ||
          cinemaProposalCount > 0 ||
          watchInviteCount > 0)
      ) {
        flushWakeStart();
        flushAsideAndStickers(true);
      }

      const compactedBlocks = compactMessageBlocks(turnBlocks);
      const hasNonTextBlocks = compactedBlocks.some((b) => b.type !== "text");
      const finalVisibleText = hasNonTextBlocks
        ? renderBlocksPlainText(compactedBlocks)
        : sawAnyStickerTag
          ? visibleFullText.trim()
          : sawAnyAsideTag
            ? visibleFullText.trimEnd()
            : visibleFullText;
      const normalizedAside = typeof turnAside === "string" ? turnAside.trim() : "";

      // Spec 02 §2.2 & Spec 09 §4.3：仅在非静默完成时推进 events_notice 与 desk_seen_at 游标
      const producedNonSilentTurn =
        !lastError &&
        !aborted &&
        (finalVisibleText.trim().length > 0 ||
          toolCtx.expressions.length > 0 ||
          shareCount > 0 ||
          deskCardCount > 0 ||
          musicHandoverCount > 0 ||
          drawerRequestCount > 0 ||
          scheduleCardCount > 0 ||
          cinemaProposalCount > 0 ||
          watchInviteCount > 0 ||
          recordedToolCalls.length > 0);
      if (producedNonSilentTurn && injectedNoticeMaxId) {
        this.deps.events.setCursor("events_notice", injectedNoticeMaxId);
      }
      if (producedNonSilentTurn && injectedDeskMaxUpdatedAt !== null) {
        this.deps.events.setCursor("desk_seen_at", String(injectedDeskMaxUpdatedAt));
      }
      if (producedNonSilentTurn && injectedHubMaxUpdatedAt !== null) {
        this.deps.events.setCursor("hub_seen_at", String(injectedHubMaxUpdatedAt));
      }
      if (producedNonSilentTurn && injectedDrawerTitlesMaxUpdatedAt !== null) {
        this.deps.events.setCursor(
          "user_drawer_titles_seen_at",
          String(injectedDrawerTitlesMaxUpdatedAt),
        );
      }
      if (producedNonSilentTurn && injectedHousePresenceMaxUpdatedAt !== null) {
        this.deps.events.setCursor(
          "house_presence_seen_at",
          String(injectedHousePresenceMaxUpdatedAt),
        );
      }
      if (producedNonSilentTurn && pendingBaselineSnapshot) {
        this.contextAssembler.setSessionBaselineSnapshot(pendingBaselineSnapshot);
      }
      if (producedNonSilentTurn) {
        if (this.contextAssembler.hasPendingInitialBaseline()) {
          this.contextAssembler.flushPendingInitialBaseline(pendingBaselineSnapshot);
        } else if (
          pendingBaselineSnapshot &&
          this.contextAssembler.shouldPersistSessionBaseline()
        ) {
          this.activeState = {
            ...this.activeState,
            sessionBaselineSnapshot: pendingBaselineSnapshot,
          };
          this.deps.events.setActiveSessionState(this.activeState);
        }
      }
      if (producedNonSilentTurn) {
        this.contextAssembler.commitConsumedPrefixDeltas(
          consumedPrefixDeltaEntries,
          pendingAnnouncedStateLongTerm,
        );
      }
      if (
        producedNonSilentTurn &&
        opts.mode === "chat" &&
        !isReroll &&
        opts.userEventId &&
        pendingTurnEnvelope
      ) {
        this.deps.events.setTurnEnvelope(opts.userEventId, pendingTurnEnvelope);
      }
      await syncStaticPrefixDelta();

      // chat 模式仅输出 <aside> 且无任何可见正文/表达/卡片/工具动作时，不向时间线落一条空消息气泡
      if (
        opts.mode === "chat" &&
        !lastError &&
        !aborted &&
        finalVisibleText.trim().length === 0 &&
        normalizedAside.length > 0 &&
        toolCtx.expressions.length === 0 &&
        shareCount === 0 &&
        deskCardCount === 0 &&
        musicHandoverCount === 0 &&
        drawerRequestCount === 0 &&
        scheduleCardCount === 0 &&
        cinemaProposalCount === 0 &&
        watchInviteCount === 0 &&
        recordedToolCalls.length === 0
      ) {
        lastError = {
          code: "PROVIDER_ERROR",
          message: "模型仅输出了心里话而未生成可见回复，请重试",
          retryable: true,
        };
        opts.callbacks?.onTurnError?.({ turnId, ...lastError });
      }

      let persisted: StoredEvent | null = null;
      if (
        !lastError &&
        (finalVisibleText.length > 0 ||
          toolCtx.expressions.length > 0 ||
          shareCount > 0 ||
          deskCardCount > 0 ||
          musicHandoverCount > 0 ||
          drawerRequestCount > 0 ||
          scheduleCardCount > 0 ||
          cinemaProposalCount > 0 ||
          watchInviteCount > 0 ||
          recordedToolCalls.length > 0 ||
          fullThinking.length > 0 ||
          aborted)
      ) {
        const nonEmptyJournalSteps = journalSteps.filter(
          (s) => (s.thinking && s.thinking.trim().length > 0) || s.tools.length > 0,
        );
        const metadata: Record<string, unknown> = {};
        if (opts.userEventId) metadata.inReplyTo = opts.userEventId;
        if (opts.mode === "wake") {
          metadata.ownTime = true;
          metadata.wakeReason = opts.wakeReason ?? "定时心跳";
          const wakeCategories = categorizeWakeTools(toolSummary.map((t) => t.name));
          if (wakeCategories.length > 0) metadata.wakeCategories = wakeCategories;
        }
        if (hadToolStepsInTurn && lastStepText !== rawFullText) {
          const sanitizedFinalStep = sawAnyStickerTag
            ? renderBlocksForHistory(lastStepBlocks)
            : splitTrailingAside(lastStepText).visible.trimEnd();
          metadata.finalStepText = sanitizedFinalStep;
        }
        if (hasNonTextBlocks) metadata.blocks = compactedBlocks;
        if (normalizedAside.length > 0) metadata.aside = normalizedAside;
        if (toolCtx.expressions.length > 0) metadata.expressions = toolCtx.expressions;
        if (shareCount > 0 && toolCtx.shares) metadata.shares = toolCtx.shares;
        if (deskCardCount > 0 && toolCtx.deskCards) metadata.deskCards = toolCtx.deskCards.slice(0, 20);
        if (musicHandoverCount > 0 && toolCtx.musicHandovers) {
          metadata.musicHandovers = toolCtx.musicHandovers.slice(0, 10);
        }
        if (drawerRequestCount > 0 && toolCtx.drawerRequests) {
          metadata.drawerRequests = toolCtx.drawerRequests.slice(0, 10);
        }
        if (scheduleCardCount > 0 && toolCtx.scheduleCards) {
          metadata.scheduleCards = toolCtx.scheduleCards.slice(0, 10);
        }
        if (cinemaProposalCount > 0 && toolCtx.cinemaProposals) {
          metadata.cinemaProposals = toolCtx.cinemaProposals.slice(0, 10);
        }
        if (watchInviteCount > 0 && toolCtx.watchInvites) {
          metadata.watchInvites = toolCtx.watchInvites.slice(0, 10);
        }
        if (recordedToolCalls.length > 0) metadata.toolCalls = recordedToolCalls;
        if (toolSummary.length > 0) metadata.toolSummary = toolSummary;
        if (nonEmptyJournalSteps.length > 0) metadata.journalSteps = nonEmptyJournalSteps;
        if (activeModelId) metadata.model = activeModelId;
        if (lastUsage) metadata.usage = lastUsage;
        if (recallCount > 0) metadata.recallCount = recallCount;
        if (aborted) metadata.aborted = true;
        if (truncated) metadata.truncated = true;
        const persistStartMs = this.deps.clock.now();
        flushTurnAuditEvents();
        const { event } = this.deps.events.append({
          sessionId: turnSessionId,
          turnId,
          groupId: opts.groupId ?? null,
          version: opts.version ?? 1,
          role: "assistant",
          kind: opts.mode === "wake" ? "wake" : "chat",
          content: finalVisibleText,
          thinking: fullThinking || null,
          metadata: Object.keys(metadata).length > 0 ? metadata : null,
        });
        timing.persistMs += Math.max(0, this.deps.clock.now() - persistStartMs);
        persisted = event;
        opts.callbacks?.onAssistantPersisted?.(event);
        if (!aborted && deliveredDueKeys.length > 0) {
          this.deps.scheduleProvider?.commitDueInline?.(deliveredDueKeys);
        }
        if (opts.mode === "chat" && !aborted) {
          this.deps.scheduleProvider?.onAssistantReplied?.();
        }
        if (activeModelId) {
          this.lastAssistantModel = activeModelId;
        }
      }

      const errorCheckpoint = lastError ? buildCheckpoint() : undefined;

      // 门状态/个签系统提示仅在本轮未报错落盘后写入，保证时间线时序为「思考/操作/回复 → 门状态变更」；
      // 报错轮若存在断点检查点，暂存待重试成功后再落盘；无检查点的首步报错也不提前写出孤立系统提示。
      let flushedMaxSeq: number | null = null;
      if (!lastError) {
        flushedMaxSeq = flushPendingDoorUpdates();
      }

      if (!lastError && thresholdReached) {
        const baseCutoffSeq =
          persisted?.seq ??
          (opts.userEventId ? this.deps.events.getById(opts.userEventId)?.seq : null) ??
          this.deps.events.getLatestChatEvent()?.seq ??
          null;
        const cutoffSeq =
          baseCutoffSeq !== null && flushedMaxSeq !== null
            ? Math.max(baseCutoffSeq, flushedMaxSeq)
            : (flushedMaxSeq ?? baseCutoffSeq);
        const roll = await this.rollover.performRollover({
          reason: "threshold",
          runWrapup: true,
          cutoffSeq,
        });
        if (roll.ok) rolledOver = true;
      }

      if (!lastError) {
        opts.callbacks?.onTurnDone?.({
          turnId,
          mode: opts.mode,
          messageId: persisted?.id ?? null,
          recallCount,
          aborted,
          silent: false,
          rolledOver,
          contextUsage: this.getContextUsage(),
        });
      }

      return {
        turnId,
        sessionId: turnSessionId,
        message: persisted,
        text: finalVisibleText,
        thinking: fullThinking,
        recallCount,
        aborted,
        silent: false,
        rolledOver,
        touchedMemoryPaths: touched,
        error: lastError,
        ...(errorCheckpoint ? { checkpoint: errorCheckpoint } : {}),
      };
    } catch (err) {
      const errorCheckpoint = buildCheckpoint();
      const message = err instanceof Error ? err.message || "生成过程中发生未预期异常" : "生成过程中发生未预期异常";
      lastError = { code: "PROVIDER_ERROR", message, retryable: true };
      opts.callbacks?.onTurnError?.({ turnId, ...lastError });
      if (lastError) {
        turnStatus = "failed";
      }
      return {
        turnId,
        sessionId: turnSessionId,
        message: null,
        text: visibleFullText,
        thinking: fullThinking,
        recallCount,
        aborted,
        silent: false,
        rolledOver,
        touchedMemoryPaths: Array.from(toolCtx.touchedMemoryPaths),
        error: lastError,
        checkpoint: errorCheckpoint,
      };
    } finally {
      const totalTurnMs = Math.max(0, this.deps.clock.now() - turnStartMs);
      const effectiveStatus = lastError ? "failed" : turnStatus;
      this.deps.telemetry?.recordRuntimeEvent({
        category: "turn_timing",
        name: turnPurpose,
        status: effectiveStatus,
        durationMs: totalTurnMs,
        turnId,
        sessionId: turnSessionId,
        code: lastError?.code ?? (aborted ? "ABORTED" : undefined),
        metrics: timing.toMetrics(),
      });
      const slowTurnMs = this.deps.getConfig().diagnostics?.slowTurnMs ?? 15_000;
      if (totalTurnMs > slowTurnMs) {
        (this.deps.logger ?? noopLogger).warn(
          "engine",
          "engine.slow_turn",
          `单轮对话耗时超过阈值（${totalTurnMs}ms > ${slowTurnMs}ms）`,
          {
            turnId,
            sessionId: turnSessionId,
            durationMs: totalTurnMs,
            code: "SLOW_TURN",
            meta: {
              purpose: turnPurpose,
              slowTurnMs,
              ...timing.toMetrics(),
            },
          },
        );
      }
      if (this.activeTurn?.turnId === turnId) {
        this.activeTurn = null;
        this.activeTurnSnapshotProvider = null;
      }
    }
  }
}
