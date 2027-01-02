import { ulid } from "../core/ulid.ts";
import type { AsyncMutex } from "../core/mutex.ts";
import type { PrefixResetReason } from "../core/telemetry.ts";
import { readIdentityProfile } from "../memory/genesis.ts";
import { buildContinuityBlock } from "../memory/gist.ts";
import type { ActiveSessionRecord, EventStore } from "../store/events.ts";
import type { HotTidySessionContext } from "./tidy.ts";
import type { DirectContextAssembler } from "./context_assembler.ts";
import {
  formatContinuityAssistantContent,
  type ContextUsageSnapshot,
  type DirectEngineDeps,
  type RolloverReason,
  type RolloverResult,
} from "./turn_helpers.ts";

export interface RolloverHost {
  getActiveState: () => ActiveSessionRecord;
  setActiveState: (next: ActiveSessionRecord) => void;
  getNeedsLegacyContinuity: () => boolean;
  setNeedsLegacyContinuity: (v: boolean) => void;
  getRolloverInProgress: () => boolean;
  setRolloverInProgress: (v: boolean) => void;
  getLastUsedTokens: () => number;
  setLastUsedTokens: (v: number) => void;
  getActiveChatWaiters: () => number;
  getYieldableTidyAbort: () => AbortController | null;
  setYieldableTidyAbort: (ac: AbortController | null) => void;
  getQueuedUserEventIds: () => ReadonlySet<string>;
  getContextUsage: () => ContextUsageSnapshot;
  turnMutex: AsyncMutex;
  contextAssembler: DirectContextAssembler;
}

/** 启动时初始化或恢复活跃会话指针与上下文水位 */
export function initActiveSessionState(deps: DirectEngineDeps): {
  activeState: ActiveSessionRecord;
  lastUsedTokens: number;
  needsLegacyContinuity: boolean;
} {
  const nowMs = deps.clock.now();
  const persisted = deps.events.getActiveSessionState();
  const latest = deps.events.getLatestChatEvent();
  const bedtimeRunAt = deps.events.getBedtimeLastRunAt();

  if (persisted) {
    const bedtimeRanAfterLatest =
      latest !== null && bedtimeRunAt !== null && bedtimeRunAt > latest.createdAt;
    if (bedtimeRanAfterLatest && !persisted.fresh) {
      // 停机前刚跑完 bedtime 但尚未切段：启动时补切 fresh 新段
      const activeState: ActiveSessionRecord = {
        sessionId: ulid(nowMs),
        fresh: true,
        carryOverUntilSeq: latest.seq,
        continuity: null,
      };
      deps.events.setActiveSessionState(activeState);
      return { activeState, lastUsedTokens: 0, needsLegacyContinuity: false };
    }
    // 严格信任持久化状态：哪怕 fresh===true（刚换段尚未发言就重启），也绝不复活已收尾旧段；
    // 但若异常停机导致 fresh 未翻回 false 而该段已有消息，仍从数据库恢复真实 Token 水位。
    const lastUsedTokens =
      !persisted.fresh || deps.events.hasMessagesInSession(persisted.sessionId)
        ? deps.events.getLatestSessionUsageTokens(persisted.sessionId)
        : 0;
    return { activeState: persisted, lastUsedTokens, needsLegacyContinuity: false };
  }

  if (!latest) {
    const activeState: ActiveSessionRecord = {
      sessionId: ulid(nowMs),
      fresh: false,
      carryOverUntilSeq: null,
      continuity: null,
    };
    deps.events.setActiveSessionState(activeState);
    return { activeState, lastUsedTokens: 0, needsLegacyContinuity: false };
  }

  const bedtimeRanAfterLastMsg = bedtimeRunAt !== null && bedtimeRunAt > latest.createdAt;
  if (!bedtimeRanAfterLastMsg) {
    // 尚未经过 bedtime 整理消化：续接原 sessionId，保留完整历史并恢复上下文水位
    const activeState: ActiveSessionRecord = {
      sessionId: latest.sessionId,
      fresh: false,
      carryOverUntilSeq: null,
      continuity: null,
    };
    const lastUsedTokens = deps.events.getLatestSessionUsageTokens(latest.sessionId);
    const needsLegacyContinuity = deps.events.hasMessagesBeforeSession(latest.sessionId);
    deps.events.setActiveSessionState(activeState);
    return { activeState, lastUsedTokens, needsLegacyContinuity };
  }

  // 昨夜已完成 bedtime：启 fresh 新段，首轮开口前惰性定格 <continuity>
  const activeState: ActiveSessionRecord = {
    sessionId: ulid(nowMs),
    fresh: true,
    carryOverUntilSeq: latest.seq,
    continuity: null,
  };
  deps.events.setActiveSessionState(activeState);
  return { activeState, lastUsedTokens: 0, needsLegacyContinuity: false };
}

export function isEventAfterCursor(
  events: EventStore,
  latest: { id: string; seq: number },
  cutoffId?: string | null,
): boolean {
  if (!cutoffId) return false;
  const cutoffSeq = events.resolveEventSeq(cutoffId);
  if (cutoffSeq !== null) {
    return latest.seq > cutoffSeq;
  }
  return latest.id > cutoffId;
}

/**
 * 换段协调与 `<continuity>` 冻结器：
 * - 管理换段（threshold / overflow / manual / bedtime）与旧段同步收尾；
 * - 构造命中 Prompt Cache 的会话尾部热写上下文（HotTidySessionContext）；
 * - 在首轮开口前惰性冻结 `<continuity>` 过渡块。
 */
export class RolloverCoordinator {
  constructor(
    private readonly deps: DirectEngineDeps,
    private readonly host: RolloverHost,
  ) {}

  /**
   * 晚间或开机补跑的 bedtime 完成后调用（调用方必须在释放 tidyMutex 后调用，保证锁单向零死锁）：
   * - 按数据库真实事件校验：若期间用户已发来晚于本次已消化游标的新对话，不中途打断；
   * - 否则切入 fresh 新段（若已在空新段则刷新过渡截止点与待拼 continuity），常驻运行也能每晚自动换段。
   */
  onBedtimeCompleted(digestedUpToEventId?: string | null): Promise<boolean> {
    return this.host.turnMutex.runExclusive(async () => {
      const latest = this.deps.events.getLatestChatEvent();
      if (!latest) return false;

      const cutoffId =
        digestedUpToEventId ??
        this.deps.events.getCursor("bedtime") ??
        this.deps.events.getCursor("daily_wrapup");
      if (isEventAfterCursor(this.deps.events, latest, cutoffId)) {
        return false;
      }

      const activeState = this.host.getActiveState();
      if (
        activeState.fresh &&
        !this.deps.events.hasMessagesInSession(activeState.sessionId)
      ) {
        const nextState: ActiveSessionRecord = {
          ...activeState,
          carryOverUntilSeq: latest.seq,
          continuity: null,
          sessionBaseline: null,
          sessionBaselineSnapshot: null,
        };
        this.host.setActiveState(nextState);
        this.host.contextAssembler.resetStaticPrefixCache("bedtime");
        this.deps.events.setActiveSessionState(nextState);
        return true;
      }

      const res = await this.performRollover({
        reason: "bedtime",
        runWrapup: false,
        cutoffSeq: latest.seq,
      });
      return res.ok;
    });
  }

  /**
   * 构造当前活跃会话的热写上下文（必须在 turnMutex 内调用）：
   * - 复用完全一致的 Static Prefix、工具定义与当前 sessionId 历史消息，命中 KV Prompt Cache；
   * - 仅当当前段非空、剩余窗口充足、且全部未整理事件均归属本会话时才启用，否则返回 null 自动走冷写。
   */
  async buildHotTidySessionContext(opts?: {
    maxSeq?: number | null;
  }): Promise<HotTidySessionContext | null> {
    const activeState = this.host.getActiveState();
    if (activeState.fresh) return null;
    const sessionId = activeState.sessionId;
    if (!this.deps.events.hasMessagesInSession(sessionId)) return null;

    const minHeadroom = Math.min(16_000, Math.floor(this.deps.chatModel.contextWindow * 0.2));
    if (this.deps.chatModel.contextWindow - this.host.getLastUsedTokens() < minHeadroom) {
      return null;
    }

    // 若游标之后存在早于本会话的未整理旧事件，必须走冷写分批避免漏整理（按游标反查 seq，兼容 moveEventToTail）
    if (this.deps.db) {
      const cursorId = this.deps.events.getCursor("daily_wrapup") ?? "";
      const cursorSeq = this.deps.events.resolveEventSeq(cursorId);
      const maxSeq = opts?.maxSeq;
      const hasMaxSeq = typeof maxSeq === "number" && Number.isFinite(maxSeq);
      const foreignRow = (
        cursorSeq !== null
          ? hasMaxSeq
            ? this.deps.db
                .query(
                  `SELECT 1 AS hit FROM events
                   WHERE status IN ('active', 'retracted')
                     AND role IN ('user', 'assistant', 'tool')
                     AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result', 'cinema_relay')
                     AND seq > ?
                     AND seq <= ?
                     AND session_id != ?
                   LIMIT 1`,
                )
                .get(cursorSeq, maxSeq, sessionId)
            : this.deps.db
                .query(
                  `SELECT 1 AS hit FROM events
                   WHERE status IN ('active', 'retracted')
                     AND role IN ('user', 'assistant', 'tool')
                     AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result', 'cinema_relay')
                     AND seq > ?
                     AND session_id != ?
                   LIMIT 1`,
                )
                .get(cursorSeq, sessionId)
          : hasMaxSeq
            ? this.deps.db
                .query(
                  `SELECT 1 AS hit FROM events
                   WHERE status IN ('active', 'retracted')
                     AND role IN ('user', 'assistant', 'tool')
                     AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result', 'cinema_relay')
                     AND id > ?
                     AND seq <= ?
                     AND session_id != ?
                   LIMIT 1`,
                )
                .get(cursorId, maxSeq, sessionId)
            : this.deps.db
                .query(
                  `SELECT 1 AS hit FROM events
                   WHERE status IN ('active', 'retracted')
                     AND role IN ('user', 'assistant', 'tool')
                     AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result', 'cinema_relay')
                     AND id > ?
                     AND session_id != ?
                   LIMIT 1`,
                )
                .get(cursorId, sessionId)
      ) as { hit: number } | null;
      if (foreignRow?.hit) return null;
    }

    const identity = await readIdentityProfile(
      this.deps.dataDir,
      this.deps.clock.now(),
      this.deps.clock.timeZone,
    );
    const userLabel = identity.userName ?? identity.userPronoun ?? "TA";
    const beforeSeq =
      typeof opts?.maxSeq === "number" && Number.isFinite(opts.maxSeq)
        ? opts.maxSeq + 1
        : undefined;
    const historyMessages = this.host.contextAssembler.buildHistoryMessages(
      userLabel,
      undefined,
      beforeSeq,
    );
    if (historyMessages.length === 0) return null;

    await this.ensureContinuityFrozen();
    const systemPrompt = await this.host.contextAssembler.getOrBuildStaticPrefix();
    const tools = this.deps.registry.getTier1Definitions();
    return {
      sessionId,
      systemPrompt,
      historyMessages,
      tools,
      chatModel: this.deps.chatModel,
    };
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
    if (this.host.getActiveChatWaiters() > 0) {
      return Promise.resolve({ deferred: true, sessionId: this.host.getActiveState().sessionId });
    }
    return this.host.turnMutex.runExclusive(async () => {
      const sessionId = this.host.getActiveState().sessionId;
      if (this.host.getActiveChatWaiters() > 0) {
        return { deferred: true as const, sessionId };
      }
      const ac = new AbortController();
      this.host.setYieldableTidyAbort(ac);
      try {
        const hotSession = await this.buildHotTidySessionContext({ maxSeq: opts.maxSeq });
        if (ac.signal.aborted || this.host.getActiveChatWaiters() > 0) {
          return { deferred: true as const, sessionId };
        }
        const out = await fn({ sessionId, hotSession, signal: ac.signal });
        const isDeferred = out.deferred ?? ac.signal.aborted;
        if (isDeferred) {
          return { deferred: true as const, sessionId };
        }
        let rolledOver = false;
        if (out.shouldRollover && !ac.signal.aborted) {
          const latest = this.deps.events.getLatestChatEvent();
          const cutoffId =
            out.digestedUpToEventId ??
            this.deps.events.getCursor("bedtime") ??
            this.deps.events.getCursor("daily_wrapup");
          if (latest && !isEventAfterCursor(this.deps.events, latest, cutoffId)) {
            const curState = this.host.getActiveState();
            if (
              curState.fresh &&
              !this.deps.events.hasMessagesInSession(curState.sessionId)
            ) {
              const nextState: ActiveSessionRecord = {
                ...curState,
                carryOverUntilSeq: latest.seq,
                continuity: null,
                sessionBaseline: null,
                sessionBaselineSnapshot: null,
              };
              this.host.setActiveState(nextState);
              this.host.contextAssembler.resetStaticPrefixCache("bedtime");
              this.deps.events.setActiveSessionState(nextState);
              rolledOver = true;
            } else {
              const roll = await this.performRollover({
                reason: "bedtime",
                runWrapup: false,
                cutoffSeq: latest.seq,
              });
              rolledOver = roll.ok;
            }
          }
        }
        return { deferred: false as const, sessionId, result: out.result, rolledOver };
      } finally {
        if (this.host.getYieldableTidyAbort() === ac) {
          this.host.setYieldableTidyAbort(null);
        }
      }
    });
  }

  async ensureContinuityFrozen(): Promise<void> {
    const activeState = this.host.getActiveState();
    if (!activeState.fresh && !this.host.getNeedsLegacyContinuity()) return;

    const tailEvents =
      typeof activeState.carryOverUntilSeq === "number"
        ? this.deps.events.listRecentMessages(40, activeState.carryOverUntilSeq)
        : [];
    const knownStickerIds = this.host.contextAssembler.getKnownStickerIds();
    const continuity = await buildContinuityBlock({
      dataDir: this.deps.dataDir,
      memoryIndex: this.deps.memoryIndex,
      nowMs: this.deps.clock.now(),
      timeZone: this.deps.clock.timeZone,
      lastBedtimeNightDate: this.deps.events.getBedtimeNightDate(),
      tailEvents,
      formatUserEvent: (ev) =>
        this.host.contextAssembler.formatHistoryUserContent(ev, knownStickerIds),
      formatAssistantEvent: (ev) => formatContinuityAssistantContent(ev),
    });

    const nextState: ActiveSessionRecord = {
      ...activeState,
      fresh: false,
      continuity,
    };
    this.host.setActiveState(nextState);
    this.host.setNeedsLegacyContinuity(false);
    // 保留上游 rollover/bedtime/session_start 已登记的预期重置原因，避免覆盖为无因变化
    this.host.contextAssembler.resetStaticPrefixCache();
    this.deps.events.setActiveSessionState(nextState);
  }

  /** 主动失效当前会话静态前缀缓存（用于配置变更、模型切换或关闭记忆 MCP 出差模式后重新读入最新记忆） */
  invalidateStaticPrefix(reason: PrefixResetReason = "config_change"): Promise<void> {
    return this.host.turnMutex.runExclusive(async () => {
      this.host.contextAssembler.resetStaticPrefixCache(reason);
      let activeState = this.host.getActiveState();
      let dirty = false;
      if (
        activeState.sessionBaseline !== null &&
        activeState.sessionBaseline !== undefined
      ) {
        activeState = {
          ...activeState,
          sessionBaseline: null,
          sessionBaselineSnapshot: null,
        };
        dirty = true;
      }
      if (activeState.fresh && !this.deps.events.hasMessagesInSession(activeState.sessionId)) {
        activeState = {
          ...activeState,
          continuity: null,
        };
        dirty = true;
      }
      if (dirty) {
        this.host.setActiveState(activeState);
        this.deps.events.setActiveSessionState(activeState);
      }
    });
  }

  /** 手动「存记忆换段」：在互斥锁保护下先同步完成旧段整理，成功后再切新 session_id */
  manualRollover(): Promise<RolloverResult> {
    return this.host.turnMutex.runExclusive(async () => {
      const activeState = this.host.getActiveState();
      const latest = this.deps.events.getLatestChatEvent();
      const hasSessionMsgs = this.deps.events.hasMessagesInSession(activeState.sessionId);
      const hasPendingWrapup = this.deps.events.getOldestPendingWrapupMs() !== null;
      if (activeState.fresh && !hasSessionMsgs && !hasPendingWrapup) {
        return {
          ok: true,
          oldSessionId: activeState.sessionId,
          newSessionId: activeState.sessionId,
          wrapped: false,
        };
      }
      return this.performRollover({
        reason: "manual",
        runWrapup: true,
        cutoffSeq: latest?.seq ?? null,
      });
    });
  }

  /**
   * 同步收尾并切新 sessionId（必须在 turnMutex 内调用）：
   * - runWrapup=true 时先同步排空旧段 daily_wrapup（广播 wrapping 状态供前端提示「正在收拢这段记忆…」）；
   * - 整理失败时不硬切 sessionId 防失忆；整理成功后持久化 fresh 新段并清空 Static Prefix / 用量水位。
   */
  async performRollover(opts: {
    reason: RolloverReason;
    runWrapup: boolean;
    cutoffSeq?: number | null;
  }): Promise<RolloverResult> {
    const oldSessionId = this.host.getActiveState().sessionId;
    const cutoffSeq =
      opts.cutoffSeq !== undefined
        ? opts.cutoffSeq
        : (this.deps.events.getLatestChatEvent()?.seq ?? null);

    if (opts.runWrapup && this.deps.onBeforeRollover) {
      this.host.setRolloverInProgress(true);
      this.deps.onRolloverStatus?.({
        phase: "wrapping",
        reason: opts.reason,
        oldSessionId,
      });
      try {
        const hotSession =
          opts.reason === "overflow"
            ? null
            : await this.buildHotTidySessionContext({ maxSeq: cutoffSeq });
        const queued = this.host.getQueuedUserEventIds();
        const wrapRes = await this.deps.onBeforeRollover({
          oldSessionId,
          reason: opts.reason,
          cutoffSeq,
          ...(queued.size > 0 ? { excludeEventIds: new Set(queued) } : {}),
          hotSession,
        });
        if (!wrapRes.ok) {
          this.host.setRolloverInProgress(false);
          const message = wrapRes.error || "整理记忆失败，暂保留当前对话段";
          this.deps.onRolloverStatus?.({
            phase: "error",
            reason: opts.reason,
            oldSessionId,
            message,
          });
          return {
            ok: false,
            oldSessionId,
            newSessionId: oldSessionId,
            wrapped: false,
            error: message,
          };
        }
      } catch (err) {
        this.host.setRolloverInProgress(false);
        const message = err instanceof Error ? err.message || "整理记忆失败" : "整理记忆失败";
        this.deps.onRolloverStatus?.({
          phase: "error",
          reason: opts.reason,
          oldSessionId,
          message,
        });
        return {
          ok: false,
          oldSessionId,
          newSessionId: oldSessionId,
          wrapped: false,
          error: message,
        };
      }
    }

    const newSessionId = ulid(this.deps.clock.now());
    const nextState: ActiveSessionRecord = {
      sessionId: newSessionId,
      fresh: true,
      carryOverUntilSeq: cutoffSeq,
      continuity: null,
      sessionBaseline: null,
      sessionBaselineSnapshot: null,
    };
    this.host.setActiveState(nextState);
    this.deps.events.setActiveSessionState(nextState);
    this.host.contextAssembler.resetStaticPrefixCache(
      opts.reason === "bedtime" ? "bedtime" : "rollover",
    );
    this.host.contextAssembler.clearSessionCaches();
    this.host.setLastUsedTokens(0);
    this.host.setNeedsLegacyContinuity(false);
    this.host.setRolloverInProgress(false);

    this.deps.onRollover?.(oldSessionId, newSessionId);
    this.deps.telemetry?.recordRuntimeEvent({
      category: "job",
      name: "rollover",
      status: "ok",
      sessionId: newSessionId,
      code: opts.reason,
      metrics: {
        trigger: opts.reason,
        writtenCount: 1,
      },
    });
    this.deps.onRolloverStatus?.({
      phase: "done",
      reason: opts.reason,
      oldSessionId,
      newSessionId,
      contextUsage: this.host.getContextUsage(),
    });
    return {
      ok: true,
      oldSessionId,
      newSessionId,
      wrapped: opts.runWrapup,
    };
  }
}
