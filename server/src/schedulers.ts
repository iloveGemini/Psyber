import fs from "node:fs/promises";
import path from "node:path";
import type { Database } from "bun:sqlite";
import { toTimelineItem } from "./api/app.ts";
import {
  performCloudBackup,
  performSqliteBackup,
  type CloudBackupStatus,
} from "./core/backup.ts";
import { localDateStartMs, localDateTime, localDay, type Clock } from "./core/clock.ts";
import {
  DEFAULT_CIRCADIAN_CONFIG,
  mergeCinemaConfig,
  mergeCircadianConfig,
  mergePulseConfig,
  saveConfig,
  type PsyberConfig,
} from "./core/config.ts";
import { loadCredentials } from "./core/credentials.ts";
import { noopLogger, sanitizeLogError, type RuntimeLogger } from "./core/logger.ts";
import { runMediaCleanup, type MediaCleanupResult } from "./core/media_cleanup.ts";
import { AsyncMutex } from "./core/mutex.ts";
import { stripFrontmatter } from "./core/prompts.ts";
import type { TelemetryStore } from "./core/telemetry.ts";
import { ulid } from "./core/ulid.ts";
import type { DirectEngine, RolloverReason } from "./engine/direct.ts";
import {
  evaluateAndRunReflect,
  maybeRunReflectAfterBedtime,
  type DecisionClient,
  type ReflectScope,
  type ReflectTaskOutcome,
} from "./engine/reflect.ts";
import type { SseHub } from "./engine/sse.ts";
import {
  runMemoryTidyTask,
  type HotTidySessionContext,
  type TidyTaskOutcome,
  type TidyTaskType,
} from "./engine/tidy.ts";
import {
  isCinemaSoloSession,
  type CinemaActivityPlugin,
  type CinemaRelayHarvestResult,
} from "./extensions/cinema.ts";
import type { ReadingActivityPlugin } from "./extensions/hub/reading.ts";
import type { HubService } from "./extensions/hub/service.ts";
import type { SpaceService } from "./extensions/space/service.ts";
import type { ChatModelClient } from "./llm/client.ts";
import { LlmFallbackDecisionClient } from "./llm/decision.ts";
import type { EmbeddingClient } from "./llm/embedding.ts";
import { findUpcomingCoreDates } from "./memory/dates.ts";
import { filterActiveStateMarkdown } from "./memory/frontmatter.ts";
import { readIdentityProfile } from "./memory/genesis.ts";
import { scanEpisodeIndexes } from "./memory/gist.ts";
import type { MemoryIndex } from "./memory/index.ts";
import type { MemoryTools } from "./memory/tools.ts";
import {
  evaluateHeartbeat,
  getLogicalNightDate,
  getSleepWindowEndMs,
  getSleepWindowStatus,
  type HeartbeatDecision,
} from "./mood/circadian.ts";
import {
  appendPulseLog,
  evaluatePulseHardGate,
  evaluatePulseWakeGate,
  evaluateSolitudeHardGate,
  evaluateSolitudeWakeGate,
  type PulseHardGateInput,
  type PulseSnapshotInput,
  type PulseTodayWakeTrace,
} from "./mood/pulse.ts";
import {
  AWAKE_WINDOW_MS,
  PENDING_NOTIFICATION_MAX_RETRIES,
  PENDING_NOTIFICATION_RETRY_BACKOFF_MS,
  PENDING_TRIGGER_MAX_RETRIES,
  PENDING_TRIGGER_RETRY_BACKOFF_MS,
  computeNextScheduleDelayMs,
  evaluateDnd,
  evaluateMatchingTriggers,
  findPendingDue,
  formatCompactTime,
  type PendingTriggerItem,
  type PendingTriggerReason,
  type ResidentScheduleStore,
  type TriggerSignalInput,
} from "./mood/schedule.ts";
import type { NotificationHub, NotificationPayload } from "./notifications/hub.ts";
import { buildAmbientPulseDates, loadCalendarOverridesSync } from "./perception/ambient.ts";
import { isHabitQuietPaused } from "./perception/habit_profile.ts";
import type { HousePresenceTracker } from "./perception/house_presence.ts";
import type { PerceptionHub } from "./perception/hub.ts";
import type { PerceptionSignalEvent, PerceptionSnapshot } from "./perception/types.ts";
import type { EventStore } from "./store/events.ts";

export interface CinemaRelayTickResult {
  relay: CinemaRelayHarvestResult;
  proactiveWake: "none" | "disabled" | "blocked" | "replied" | "silent" | "error";
  blockReason?: string;
}

export type HeartbeatTickResult =
  | HeartbeatDecision
  | { action: "alarm"; by: "alarm" | "daily"; key: string; reason: string; budgeted: boolean }
  | { action: "dnd_release"; count: number; reason: string }
  | {
      action: "trigger_catchup";
      triggerId: string;
      firedKey: string;
      reason: string;
      mergedTriggerIds?: string[];
    };

export interface RuntimeSchedulersDeps {
  dataDir: string;
  promptsDir: string;
  config: PsyberConfig;
  clock: Clock;
  db: Database;
  events: EventStore;
  memoryIndex: MemoryIndex;
  memoryTools: MemoryTools;
  sse: SseHub;
  cinema: CinemaActivityPlugin;
  reading: ReadingActivityPlugin;
  hub: HubService;
  space: SpaceService;
  perception: PerceptionHub;
  housePresence: HousePresenceTracker;
  notifications: NotificationHub;
  scheduleStore: ResidentScheduleStore;
  tidyModel: ChatModelClient;
  digestModel?: ChatModelClient;
  reviewModel?: ChatModelClient;
  decisionClient: DecisionClient;
  bedtimeDecisionClient?: DecisionClient;
  embeddingClient?: EmbeddingClient;
  hasInjectedChatModel: boolean;
  hasInjectedDecisionClient: boolean;
  hasInjectedDigestModel: boolean;
  tidyRetryDelaysMs?: number[];
  startHeartbeatTimer?: boolean;
  catchUpMissedBedtime?: boolean;
  isMemoryMcpActive: () => boolean;
  isDeparted: () => boolean;
  isStopped: () => boolean;
  shutdownSignal: AbortSignal;
  getEngine: () => DirectEngine | null;
  /** 可选结构化运行日志器（缺省 No-op） */
  logger?: RuntimeLogger;
  /** 可选派生统计存储（记录后台作业与执行滚动清理） */
  telemetry?: TelemetryStore;
}

export interface RuntimeSchedulers {
  runSyncDailyWrapup: (ctx: {
    oldSessionId: string;
    reason: RolloverReason;
    cutoffSeq: number | null;
    excludeEventIds?: ReadonlySet<string>;
    hotSession?: HotTidySessionContext | null;
  }) => Promise<{ ok: boolean; error?: string }>;
  enqueueTidy: (
    taskType: TidyTaskType,
    nightDate?: string,
    maxSeq?: number | null,
  ) => Promise<TidyTaskOutcome | null>;
  triggerReflect: (scope: ReflectScope, targetDay?: string) => Promise<ReflectTaskOutcome>;
  triggerBackup: () => Promise<string | null>;
  triggerMediaCleanup: () => Promise<MediaCleanupResult | null>;
  tickHeartbeat: () => Promise<HeartbeatTickResult>;
  tickCinemaRelay: () => Promise<CinemaRelayTickResult>;
  rescheduleHeartbeatTimer: () => void;
  rescheduleAlarmTimer: () => void;
  ensureCoolingOffFresh: (nowMs?: number) => Promise<boolean>;
  onScheduleUpdated: () => void;
  onForegroundSubscribed: () => void;
  onPerceptionSignals: (signals: PerceptionSignalEvent[]) => Promise<void>;
  onPerceptionTimezoneChanged: (newTz: string) => Promise<void>;
  onCinemaSessionChanged: (session: { id: string } | null) => void;
  onDeparted: () => void;
  onUserMessagePersisted: () => void;
  onUserStatusUpdated: () => void;
  onDndMessageDeferred: (eventId: string) => void;
  syncBedtimeNightDate: () => void;
  recoverCinemaAfterMcpExit: () => void;
  startBootTasks: () => Promise<void>;
  getLastCloudBackupRun: () => CloudBackupStatus["lastRun"];
  setLastCloudBackupRun: (run: CloudBackupStatus["lastRun"]) => void;
  waitForIdle: (timeoutMs?: number) => Promise<boolean>;
  stopTimers: () => void;
}

export function createRuntimeSchedulers(deps: RuntimeSchedulersDeps): RuntimeSchedulers {
  const {
    dataDir,
    promptsDir,
    config,
    clock,
    db,
    events,
    memoryIndex,
    memoryTools,
    sse,
    cinema,
    reading,
    hub,
    space,
    perception,
    housePresence,
    notifications,
    scheduleStore,
    tidyModel,
    digestModel,
    reviewModel,
    decisionClient,
    bedtimeDecisionClient,
    embeddingClient,
    hasInjectedChatModel,
    hasInjectedDecisionClient,
    hasInjectedDigestModel,
    tidyRetryDelaysMs,
    startHeartbeatTimer,
    catchUpMissedBedtime,
    isMemoryMcpActive,
    isDeparted,
    isStopped,
    shutdownSignal,
    getEngine,
    logger: injectedLogger,
    telemetry,
  } = deps;
  const logger: RuntimeLogger = injectedLogger ?? noopLogger;

  // 运行时作息与异步队列状态
  let lastBedtimeNightDate = events.getBedtimeNightDate();
  let lastWakeMs = events.getLastWakeMs();
  let userMessageSeq = 0;
  let consecutiveUnansweredWakes = 0;
  let lastPulseEvalMs: number | null = null;
  let lastSolitudeMs: number | null = null;
  let lastSolitudeEvalMs: number | null = null;
  let lastProactiveWakeAtMs: number | null = null;
  let lastProactiveUnanswered = false;
  let todayWakesDay = "";
  let todayWakes: PulseTodayWakeTrace[] = [];

  // 启动时从 events 回填当日唤醒轨迹（含 [SILENT]）与上次主动唤醒未回状态，避免重启短暂失忆
  {
    const bootNowMs = clock.now();
    const bootToday = localDay(bootNowMs, config.timezone);
    const bootDayStartMs = localDateStartMs(bootToday, config.timezone);
    const wakeRows = db
      .query(
        `SELECT w.created_at, w.metadata, t.content AS trigger_reason
         FROM events w
         LEFT JOIN events t
           ON t.turn_id = w.turn_id AND t.kind = 'wake_trigger' AND t.status = 'active'
         WHERE w.role = 'assistant'
           AND w.kind = 'wake'
           AND w.status = 'active'
           AND w.created_at >= ?
         ORDER BY w.seq DESC
         LIMIT 5`,
      )
      .all(bootDayStartMs) as Array<{
      created_at: number;
      metadata: string | null;
      trigger_reason: string | null;
    }>;
    if (wakeRows.length > 0) {
      todayWakesDay = bootToday;
      todayWakes = wakeRows.reverse().map((row) => {
        let isSilent = false;
        if (row.metadata) {
          try {
            const parsed = JSON.parse(row.metadata) as { silent?: unknown };
            isSilent = parsed.silent === true;
          } catch {
            // 忽略损坏 JSON
          }
        }
        return {
          timeText: localDateTime(row.created_at, config.timezone).slice(11, 16),
          reasonSummary: row.trigger_reason?.trim() || "主动唤醒",
          outcome: isSilent ? "silent" : "replied",
        };
      });
    }

    const lastSpokenWake = db
      .query(
        `SELECT w.created_at, t.content AS trigger_reason
         FROM events w
         LEFT JOIN events t
           ON t.turn_id = w.turn_id AND t.kind = 'wake_trigger' AND t.status = 'active'
         WHERE w.role = 'assistant'
           AND w.kind = 'wake'
           AND w.status = 'active'
           AND COALESCE(json_extract(w.metadata, '$.silent'), 0) != 1
         ORDER BY w.seq DESC
         LIMIT 1`,
      )
      .get() as { created_at: number; trigger_reason: string | null } | null;
    if (lastSpokenWake) {
      const reason = lastSpokenWake.trigger_reason ?? "";
      const isNonProactive =
        reason.includes("勿扰时段") ||
        reason.startsWith("一次性闹钟") ||
        reason.startsWith("每日定点");
      if (!isNonProactive) {
        const priorUser = db
          .query(
            `SELECT 1 FROM events
             WHERE role = 'user'
               AND kind IN ('chat', 'door_note')
               AND status = 'active'
               AND created_at >= ?
               AND created_at <= ?
             LIMIT 1`,
          )
          .get(lastSpokenWake.created_at - AWAKE_WINDOW_MS, lastSpokenWake.created_at);
        const lastUserMs = events.getLastUserMessageMs();
        if (!priorUser && (lastUserMs === null || lastUserMs < lastSpokenWake.created_at)) {
          lastProactiveWakeAtMs = lastSpokenWake.created_at;
          lastProactiveUnanswered = true;
        }
      }
    }

    // 启动回填上次独处唤醒时间，避免重启后独处最小冷却归零；同时排除静默独处轮对主动联系冷却 lastWakeMs 的干扰
    const lastSolitudeRow = db
      .query(
        `SELECT w.created_at
         FROM events w
         JOIN events t
           ON t.turn_id = w.turn_id AND t.kind = 'wake_trigger' AND t.status = 'active'
         WHERE w.role = 'assistant'
           AND w.kind = 'wake'
           AND w.status = 'active'
           AND (t.content LIKE '独处自处轮%' OR t.content LIKE '独处自约闹钟%')
         ORDER BY w.seq DESC
         LIMIT 1`,
      )
      .get() as { created_at: number } | null;
    if (lastSolitudeRow) {
      lastSolitudeMs = lastSolitudeRow.created_at;
    }

    const lastReachableWakeRow = db
      .query(
        `SELECT w.created_at
         FROM events w
         LEFT JOIN events t
           ON t.turn_id = w.turn_id AND t.kind = 'wake_trigger' AND t.status = 'active'
         WHERE w.role = 'assistant'
           AND w.kind = 'wake'
           AND w.status = 'active'
           AND NOT (
             COALESCE(json_extract(w.metadata, '$.silent'), 0) = 1
             AND (t.content LIKE '独处自处轮%' OR t.content LIKE '独处自约闹钟%')
           )
         ORDER BY w.seq DESC
         LIMIT 1`,
      )
      .get() as { created_at: number } | null;
    lastWakeMs = lastReachableWakeRow ? lastReachableWakeRow.created_at : null;
  }

  const recordTodayWake = (
    atMs: number,
    reasonSummary: string,
    outcome: "replied" | "silent" | "error",
  ): void => {
    const day = localDay(atMs, config.timezone);
    if (todayWakesDay !== day) {
      todayWakesDay = day;
      todayWakes = [];
    }
    const timeText = localDateTime(atMs, config.timezone).slice(11, 16);
    todayWakes.push({ timeText, reasonSummary, outcome });
    if (todayWakes.length > 5) {
      todayWakes = todayWakes.slice(-5);
    }
  };
  const getTodayWakes = (today: string): PulseTodayWakeTrace[] =>
    todayWakesDay === today ? [...todayWakes] : [];

  const tidyMutex = new AsyncMutex();
  const pendingPromises = new Set<Promise<unknown>>();
  let dailyWrapupQueued = false;
  let queuedBedtimeNightDate: string | null = null;

  const trackBackground = <T>(p: Promise<T>): Promise<T> => {
    pendingPromises.add(p);
    p.finally(() => {
      pendingPromises.delete(p);
    });
    return p;
  };

  let lastCloudBackupRun: CloudBackupStatus["lastRun"];

  const triggerBackup = async (): Promise<string | null> => {
    if (isStopped()) return null;
    let localPath: string | null = null;
    const localStartMs = clock.now();
    try {
      localPath = await performSqliteBackup(db, dataDir, clock);
      telemetry?.recordRuntimeEvent({
        category: "job",
        name: "backup_local",
        status: localPath ? "ok" : "skipped",
        durationMs: Math.max(0, clock.now() - localStartMs),
        metrics: { trigger: "scheduled", writtenCount: localPath ? 1 : 0 },
      });
    } catch (err) {
      const s = sanitizeLogError(err, dataDir);
      logger.error("backup", "backup.local_failed", "SQLite 本地热备（VACUUM INTO）失败", {
        code: s.code ?? s.name,
        meta: { error: s },
      });
      telemetry?.recordRuntimeEvent({
        category: "job",
        name: "backup_local",
        status: "failed",
        durationMs: Math.max(0, clock.now() - localStartMs),
        code: s.code ?? s.name,
        summary: s.summary,
        metrics: { trigger: "scheduled" },
      });
    }
    if (!isStopped() && config.backup?.cloud?.enabled) {
      const cloudStartMs = clock.now();
      try {
        const creds = await loadCredentials(dataDir);
        const passphrase = creds.backupPassphrase ?? "";
        if (passphrase.trim().length === 0) {
          lastCloudBackupRun = {
            ok: false,
            at: clock.now(),
            error: "未配置备份加密口令，已跳过自动云端备份",
          };
          logger.warn("backup", "backup.cloud_skipped", "云端备份已跳过（未配置加密口令）", {
            code: "NO_PASSPHRASE",
          });
          telemetry?.recordRuntimeEvent({
            category: "job",
            name: "backup_cloud",
            status: "skipped",
            durationMs: Math.max(0, clock.now() - cloudStartMs),
            code: "NO_PASSPHRASE",
            metrics: { trigger: "scheduled" },
          });
        } else {
          const cloudRes = await performCloudBackup({
            db,
            dataDir,
            clock,
            config,
            passphrase,
          });
          if (cloudRes) {
            lastCloudBackupRun = {
              ok: cloudRes.ok,
              at: cloudRes.createdAt,
              snapshotFilename: cloudRes.snapshotFilename,
              snapshotBytes: cloudRes.snapshotBytes,
              copiedAssets: cloudRes.assets.copiedFiles,
            };
            telemetry?.recordRuntimeEvent({
              category: "job",
              name: "backup_cloud",
              status: cloudRes.ok ? "ok" : "failed",
              durationMs: Math.max(0, clock.now() - cloudStartMs),
              metrics: {
                trigger: "scheduled",
                writtenCount: cloudRes.assets.copiedFiles,
              },
            });
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        lastCloudBackupRun = { ok: false, at: clock.now(), error: msg };
        const s = sanitizeLogError(err, dataDir);
        logger.warn("backup", "backup.cloud_failed", "云端备份失败（不影响本地热备）", {
          code: s.code ?? s.name,
          meta: { error: s },
        });
        telemetry?.recordRuntimeEvent({
          category: "job",
          name: "backup_cloud",
          status: "failed",
          durationMs: Math.max(0, clock.now() - cloudStartMs),
          code: s.code ?? s.name,
          summary: s.summary,
          metrics: { trigger: "scheduled" },
        });
      }
    }
    return localPath;
  };

  const triggerMediaCleanup = async (): Promise<MediaCleanupResult | null> => {
    if (isStopped()) return null;
    const startMs = clock.now();
    try {
      const res = await runMediaCleanup({ db, dataDir, clock, config, logger });
      telemetry?.recordRuntimeEvent({
        category: "job",
        name: "media_cleanup",
        status: res.enabled ? "ok" : "skipped",
        durationMs: Math.max(0, clock.now() - startMs),
        metrics: {
          trigger: "scheduled",
          processedCount: res.scannedCount,
          writtenCount: res.deletedCount,
          skippedCount: res.skippedActiveSessionCount,
        },
      });
      return res;
    } catch (err) {
      const s = sanitizeLogError(err, dataDir);
      logger.warn("media", "media.cleanup_failed", "媒体仓定时清理失败，已跳过本次清理", {
        code: s.code ?? s.name,
        meta: { error: s },
      });
      telemetry?.recordRuntimeEvent({
        category: "job",
        name: "media_cleanup",
        status: "failed",
        durationMs: Math.max(0, clock.now() - startMs),
        code: s.code ?? s.name,
        summary: s.summary,
        metrics: { trigger: "scheduled" },
      });
      return null;
    }
  };

  /** 判断整理槽位是否与主对话共用同一模型（共用时才启用会话尾部热写以命中 Prompt Cache） */
  const canUseHotTidyModel = (): boolean => {
    if (hasInjectedChatModel) return true;
    const chatSlot = config.llm?.slots?.chat;
    const memSlot = config.llm?.slots?.memory_task;
    if (!memSlot) return true;
    return Boolean(chatSlot && memSlot.provider === chatSlot.provider && memSlot.model === chatSlot.model);
  };


  const runPostBedtimeReflectAndBackup = async (targetNight: string): Promise<void> => {
    if (isStopped()) return;
    await tidyMutex.runExclusive(async () => {
      if (isStopped()) return;
      // 换段之后独立异步跑日/周反思与热备，不阻塞新段聊天也不受旧段尾部干扰
      const reflectStartMs = clock.now();
      const reflectRes = await maybeRunReflectAfterBedtime(
        {
          db,
          dataDir,
          promptsDir,
          clock,
          memoryIndex,
          memoryTools,
          chatModel: tidyModel,
          decisionClient,
          embedding: embeddingClient,
          getConfig: () => config,
          ...(tidyRetryDelaysMs !== undefined ? { retryDelaysMs: tidyRetryDelaysMs } : {}),
          logger,
        },
        { targetDay: targetNight },
      );
      const reflectOutcomes = [reflectRes.daily, ...(reflectRes.weekly ? [reflectRes.weekly] : [])];
      const reflectDurationMs = Math.max(0, clock.now() - reflectStartMs);
      for (const ro of reflectOutcomes) {
        const roErr = !ro.ok ? sanitizeLogError(ro.error, dataDir) : null;
        telemetry?.recordRuntimeEvent({
          category: "job",
          name: "reflect",
          status: !ro.ok ? "failed" : ro.triggered ? "ok" : "skipped",
          durationMs: reflectDurationMs,
          code: ro.skipReason ?? (roErr ? (roErr.code ?? "REFLECT_ERROR") : undefined),
          summary: roErr ? `反思任务失败（${roErr.code ?? roErr.name}）` : undefined,
          metrics: {
            trigger: "bedtime",
            writtenCount: ro.touchedMemoryPaths.length,
            skippedCount: ro.triggered ? 0 : 1,
          },
        });
      }
      const reflectTouched = [
        ...reflectRes.daily.touchedMemoryPaths,
        ...(reflectRes.weekly?.touchedMemoryPaths ?? []),
      ];
      if (
        reflectTouched.includes("core/self.md") ||
        reflectTouched.includes("core/user.md")
      ) {
        const identity = await readIdentityProfile(dataDir, clock.now(), config.timezone);
        sse.emit("identity.updated", { ...identity });
      }
      // Spec 05 §4.1：bedtime 睡前整理与反思完成后自动触发一次 VACUUM INTO 本地日原子热备与媒体仓引用感知清理，并执行派生统计滚动清理
      await triggerBackup();
      await triggerMediaCleanup();
      telemetry?.pruneNow();
    });
  };

  const runSyncDailyWrapup = async (ctx: {
    oldSessionId: string;
    reason: RolloverReason;
    cutoffSeq: number | null;
    excludeEventIds?: ReadonlySet<string>;
    hotSession?: HotTidySessionContext | null;
  }): Promise<{ ok: boolean; error?: string }> => {
    if (isStopped()) return { ok: false, error: "服务正在停机" };
    const useHot = ctx.reason !== "overflow" && canUseHotTidyModel() && Boolean(ctx.hotSession);
    const initialMode: "hot" | "cold" = useHot ? "hot" : "cold";
    sse.emit("turn.tidy", {
      phase: "started",
      taskType: "daily_wrapup",
      mode: initialMode,
      reason: ctx.reason,
      sessionId: ctx.oldSessionId,
    });
    const wrapStartMs = clock.now();
    const outcome = await tidyMutex.runExclusive(async () => {
      if (isStopped()) return null;
      return runMemoryTidyTask(
        {
          db,
          dataDir,
          promptsDir,
          clock,
          events,
          memoryIndex,
          memoryTools,
          chatModel: tidyModel,
          ...(reviewModel ? { reviewModel } : {}),
          getConfig: () => config,
          ...(tidyRetryDelaysMs !== undefined ? { retryDelaysMs: tidyRetryDelaysMs } : {}),
          logger,
        },
        {
          taskType: "daily_wrapup",
          nightDate: getLogicalNightDate(clock.now(), config.timezone, config.circadian),
          maxSeq: ctx.cutoffSeq,
          excludeEventIds: ctx.excludeEventIds,
          hotSession: useHot ? ctx.hotSession : null,
        },
      );
    });
    if (outcome) {
      const outcomeErr = !outcome.ok ? sanitizeLogError(outcome.error, dataDir) : null;
      telemetry?.recordRuntimeEvent({
        category: "job",
        name: "tidy",
        status: !outcome.ok ? "failed" : outcome.deferred ? "skipped" : "ok",
        durationMs: Math.max(0, clock.now() - wrapStartMs),
        sessionId: ctx.oldSessionId,
        code: outcome.deferred ? "DEFERRED" : outcomeErr ? (outcomeErr.code ?? "TIDY_ERROR") : undefined,
        summary: outcomeErr ? `记忆整理失败（${outcomeErr.code ?? outcomeErr.name}）` : undefined,
        metrics: {
          trigger: ctx.reason,
          processedCount: outcome.processedEvents,
          writtenCount: outcome.touchedMemoryPaths.length,
        },
      });
      if (outcome.review) {
        telemetry?.recordRuntimeEvent({
          category: "job",
          name: "review",
          status:
            outcome.review.status === "skipped"
              ? "skipped"
              : outcome.review.status === "unparsed"
                ? "degraded"
                : "ok",
          code: outcome.review.reason ?? outcome.review.status,
          metrics: {
            trigger: "tidy",
            processedCount: outcome.review.rawIssuesCount,
            writtenCount: outcome.review.fixed,
            skippedCount: outcome.review.rejected,
          },
        });
      }
    }
    if (!outcome) {
      sse.emit("turn.tidy", {
        phase: "error",
        taskType: "daily_wrapup",
        mode: initialMode,
        reason: ctx.reason,
        sessionId: ctx.oldSessionId,
        message: "服务正在停机",
      });
      return { ok: false, error: "服务正在停机" };
    }
    if (
      outcome.ok &&
      (outcome.touchedMemoryPaths.includes("core/self.md") ||
        outcome.touchedMemoryPaths.includes("core/user.md"))
    ) {
      const identity = await readIdentityProfile(dataDir, clock.now(), config.timezone);
      sse.emit("identity.updated", { ...identity });
    }
    sse.emit("turn.tidy", {
      phase: outcome.ok ? "done" : "error",
      taskType: "daily_wrapup",
      mode: outcome.mode ?? initialMode,
      reason: ctx.reason,
      sessionId: ctx.oldSessionId,
      ...(outcome.ok
        ? { summary: outcome.summary, touchedMemoryPaths: outcome.touchedMemoryPaths }
        : { message: outcome.error || "整理记忆失败" }),
    });
    return { ok: outcome.ok, error: outcome.error };
  };

  const enqueueTidy = (
    taskType: TidyTaskType,
    nightDate?: string,
    maxSeq?: number | null,
  ): Promise<TidyTaskOutcome | null> => {
    if (isStopped() || isMemoryMcpActive() || isDeparted()) return Promise.resolve(null);
    if (taskType === "daily_wrapup") {
      if (dailyWrapupQueued) return Promise.resolve(null);
      dailyWrapupQueued = true;
    } else if (taskType === "bedtime") {
      const targetNight = nightDate ?? getLogicalNightDate(clock.now(), config.timezone, config.circadian);
      if (lastBedtimeNightDate === targetNight || queuedBedtimeNightDate === targetNight) {
        return Promise.resolve(null);
      }
      queuedBedtimeNightDate = targetNight;
    }

    const job = (async () => {
      const resolvedLogicalNight =
        nightDate ?? getLogicalNightDate(clock.now(), config.timezone, config.circadian);
      const targetNight = taskType === "bedtime" ? resolvedLogicalNight : undefined;
      const reason = taskType === "bedtime" ? "bedtime" : "background";
      let completedBedtimeNight: string | null = null;
      let coldBedtimeDigestedEventId: string | null | undefined;
      let shouldRolloverAfterCold = false;
      let finalOutcome: TidyTaskOutcome | null = null;
      const jobStartMs = clock.now();

      try {
        if (isStopped()) return null;
        const activeEngine = getEngine();
        const allowHot = canUseHotTidyModel() && Boolean(activeEngine);

        if (allowHot && activeEngine) {
          // 单向锁顺序：turnMutex（可让路）-> tidyMutex，杜绝死锁；用户发消息即刻 abort 让路
          let startedEmitted = false;
          let activeMode: "hot" | "cold" = "cold";
          let activeSessionId = activeEngine.getActiveSessionId();

          const runRes = await activeEngine.runYieldableSessionTidy(
            { maxSeq },
            async ({ sessionId, hotSession, signal }) => {
              activeSessionId = sessionId;
              activeMode = hotSession ? "hot" : "cold";
              startedEmitted = true;
              sse.emit("turn.tidy", {
                phase: "started",
                taskType,
                mode: activeMode,
                reason,
                sessionId,
                ...(targetNight ? { nightDate: targetNight } : {}),
              });
              const res = await tidyMutex.runExclusive(async () => {
                if (isStopped()) return null;
                return runMemoryTidyTask(
                  {
                    db,
                    dataDir,
                    promptsDir,
                    clock,
                    events,
                    memoryIndex,
                    memoryTools,
                    chatModel: tidyModel,
                    ...(reviewModel ? { reviewModel } : {}),
                    ...(taskType === "bedtime" && bedtimeDecisionClient ? { decisionClient: bedtimeDecisionClient } : {}),
                    ...(taskType === "bedtime" && embeddingClient ? { embedding: embeddingClient } : {}),
                    getConfig: () => config,
                    ...(tidyRetryDelaysMs !== undefined ? { retryDelaysMs: tidyRetryDelaysMs } : {}),
                    logger,
                  },
                  { taskType, nightDate: resolvedLogicalNight, maxSeq, hotSession, signal },
                );
              });
              return {
                result: res,
                shouldRollover: Boolean(res?.ok && !res.deferred && taskType === "bedtime" && !signal.aborted),
                digestedUpToEventId: res?.lastProcessedEventId ?? null,
                deferred: !res || Boolean(res.deferred),
              };
            },
          );

          if (runRes.deferred) {
            if (startedEmitted) {
              sse.emit("turn.tidy", {
                phase: "deferred",
                taskType,
                mode: activeMode,
                reason,
                sessionId: runRes.sessionId,
                ...(targetNight ? { nightDate: targetNight } : {}),
                message: "检测到新对话，已暂缓整理等待下次空闲",
              });
            }
            return null;
          }

          finalOutcome = runRes.result;
          if (finalOutcome) {
            const mode = finalOutcome.mode ?? activeMode;
            if (finalOutcome.deferred) {
              sse.emit("turn.tidy", {
                phase: "deferred",
                taskType,
                mode,
                reason,
                sessionId: activeSessionId,
                ...(targetNight ? { nightDate: targetNight } : {}),
                message: "检测到新对话，已暂缓整理等待下次空闲",
              });
              return finalOutcome;
            }
            if (
              finalOutcome.ok &&
              (finalOutcome.touchedMemoryPaths.includes("core/self.md") ||
                finalOutcome.touchedMemoryPaths.includes("core/user.md"))
            ) {
              const identity = await readIdentityProfile(dataDir, clock.now(), config.timezone);
              sse.emit("identity.updated", { ...identity });
            }
            sse.emit("turn.tidy", {
              phase: finalOutcome.ok ? "done" : "error",
              taskType,
              mode,
              reason,
              sessionId: activeSessionId,
              ...(targetNight ? { nightDate: targetNight } : {}),
              ...(finalOutcome.ok
                ? {
                    summary: finalOutcome.summary,
                    touchedMemoryPaths: finalOutcome.touchedMemoryPaths,
                  }
                : { message: finalOutcome.error || "整理记忆失败" }),
            });
            if (taskType === "bedtime" && finalOutcome.ok && targetNight) {
              lastBedtimeNightDate = targetNight;
              completedBedtimeNight = targetNight;
            }
          }
        } else {
          // 独立冷写槽位（memory_task 与 chat 使用不同模型）
          const sessionId = getEngine()?.getActiveSessionId();
          sse.emit("turn.tidy", {
            phase: "started",
            taskType,
            mode: "cold",
            reason,
            ...(sessionId ? { sessionId } : {}),
            ...(targetNight ? { nightDate: targetNight } : {}),
          });
          finalOutcome = await tidyMutex.runExclusive(async () => {
            if (isStopped()) return null;
            return runMemoryTidyTask(
              {
                db,
                dataDir,
                promptsDir,
                clock,
                events,
                memoryIndex,
                memoryTools,
                chatModel: tidyModel,
                ...(reviewModel ? { reviewModel } : {}),
                ...(taskType === "bedtime" && bedtimeDecisionClient ? { decisionClient: bedtimeDecisionClient } : {}),
                ...(taskType === "bedtime" && embeddingClient ? { embedding: embeddingClient } : {}),
                getConfig: () => config,
                ...(tidyRetryDelaysMs !== undefined ? { retryDelaysMs: tidyRetryDelaysMs } : {}),
                logger,
              },
              {
                taskType,
                nightDate: resolvedLogicalNight,
                maxSeq,
                excludeEventIds: getEngine()?.getQueuedUserEventIds(),
              },
            );
          });
          if (finalOutcome) {
            if (
              finalOutcome.ok &&
              (finalOutcome.touchedMemoryPaths.includes("core/self.md") ||
                finalOutcome.touchedMemoryPaths.includes("core/user.md"))
            ) {
              const identity = await readIdentityProfile(dataDir, clock.now(), config.timezone);
              sse.emit("identity.updated", { ...identity });
            }
            sse.emit("turn.tidy", {
              phase: finalOutcome.ok ? "done" : "error",
              taskType,
              mode: "cold",
              reason,
              ...(sessionId ? { sessionId } : {}),
              ...(targetNight ? { nightDate: targetNight } : {}),
              ...(finalOutcome.ok
                ? {
                    summary: finalOutcome.summary,
                    touchedMemoryPaths: finalOutcome.touchedMemoryPaths,
                  }
                : { message: finalOutcome.error || "整理记忆失败" }),
            });
            if (taskType === "bedtime" && finalOutcome.ok && targetNight) {
              lastBedtimeNightDate = targetNight;
              completedBedtimeNight = targetNight;
              coldBedtimeDigestedEventId = finalOutcome.lastProcessedEventId;
              shouldRolloverAfterCold = true;
            }
          }
        }
      } finally {
        if (finalOutcome) {
          const finalErr = !finalOutcome.ok ? sanitizeLogError(finalOutcome.error, dataDir) : null;
          telemetry?.recordRuntimeEvent({
            category: "job",
            name: "tidy",
            status: !finalOutcome.ok
              ? "failed"
              : finalOutcome.deferred
                ? "skipped"
                : "ok",
            durationMs: Math.max(0, clock.now() - jobStartMs),
            code: finalOutcome.deferred
              ? "DEFERRED"
              : finalErr
                ? (finalErr.code ?? "TIDY_ERROR")
                : undefined,
            summary: finalErr ? `记忆整理失败（${finalErr.code ?? finalErr.name}）` : undefined,
            metrics: {
              trigger: reason,
              processedCount: finalOutcome.processedEvents,
              writtenCount: finalOutcome.touchedMemoryPaths.length,
            },
          });
          if (finalOutcome.review) {
            telemetry?.recordRuntimeEvent({
              category: "job",
              name: "review",
              status:
                finalOutcome.review.status === "skipped"
                  ? "skipped"
                  : finalOutcome.review.status === "unparsed"
                    ? "degraded"
                    : "ok",
              code: finalOutcome.review.reason ?? finalOutcome.review.status,
              metrics: {
                trigger: reason,
                processedCount: finalOutcome.review.rawIssuesCount,
                writtenCount: finalOutcome.review.fixed,
                skippedCount: finalOutcome.review.rejected,
              },
            });
          }
        }
        if (taskType === "daily_wrapup") {
          dailyWrapupQueued = false;
        } else {
          queuedBedtimeNightDate = null;
        }
      }

      if (shouldRolloverAfterCold && !isStopped()) {
        await getEngine()?.onBedtimeCompleted(coldBedtimeDigestedEventId);
      }
      // 反思与热备在换段之后独立执行，不阻塞新段聊天
      if (completedBedtimeNight && !isStopped()) {
        await runPostBedtimeReflectAndBackup(completedBedtimeNight);
      }
      return finalOutcome;
    })();

    return trackBackground(job);
  };

  const episodeCardDay = (relPath: string, createdAt: number): string => {
    const m = /^episodes\/(\d{4})\/(\d{2})\/(\d{2})\//.exec(relPath);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : localDay(createdAt, config.timezone);
  };

  const resolveBedtimeCoverage = async (today: string) => {
    const { days, months, years } = await scanEpisodeIndexes(path.join(dataDir, "memory"), today);
    const settledDays = new Set(days.map((d) => d.key));
    let effectiveLast = lastBedtimeNightDate;
    const bump = (candidate: string | null | undefined) => {
      if (candidate && /^\d{4}-\d{2}-\d{2}$/.test(candidate)) {
        if (effectiveLast === null || candidate > effectiveLast) {
          effectiveLast = candidate;
        }
      }
    };
    for (const d of days) bump(d.key);
    for (const m of months) bump(m.coveredUntil);
    for (const y of years) {
      if (y.coveredUntil && /^\d{4}-\d{2}$/.test(y.coveredUntil)) {
        bump(`${y.coveredUntil}-31`);
      }
    }
    return {
      effectiveLast,
      isDaySettled: (day: string) =>
        settledDays.has(day) || (effectiveLast !== null && day <= effectiveLast),
    };
  };

  type BedtimeCoverage = Awaited<ReturnType<typeof resolveBedtimeCoverage>>;

  const findUnsettledNightBefore = (today: string, coverage: BedtimeCoverage): string | null => {
    let candidate: string | null = null;
    const consider = (day: string | null) => {
      if (!day || day >= today || coverage.isDaySettled(day)) return;
      if (candidate === null || day > candidate) {
        candidate = day;
      }
    };

    const oldestPendingMs = events.getOldestPendingWrapupMs();
    if (oldestPendingMs !== null) {
      consider(getLogicalNightDate(oldestPendingMs, config.timezone, config.circadian));
    }
    const latestChat = events.getLatestChatEvent();
    if (latestChat !== null) {
      consider(getLogicalNightDate(latestChat.createdAt, config.timezone, config.circadian));
    }
    for (const r of memoryIndex.listAllRows()) {
      if (r.space !== "episodes") continue;
      consider(episodeCardDay(r.path, r.created_at));
    }
    return candidate;
  };

  const hasUnsettledActivityForNight = (nightDate: string, coverage: BedtimeCoverage): boolean => {
    if (coverage.isDaySettled(nightDate)) return false;
    const oldestPendingMs = events.getOldestPendingWrapupMs();
    if (
      oldestPendingMs !== null &&
      getLogicalNightDate(oldestPendingMs, config.timezone, config.circadian) <= nightDate
    ) {
      return true;
    }
    const latestChat = events.getLatestChatEvent();
    if (
      latestChat !== null &&
      getLogicalNightDate(latestChat.createdAt, config.timezone, config.circadian) === nightDate
    ) {
      return true;
    }
    return memoryIndex
      .listAllRows()
      .some((r) => r.space === "episodes" && episodeCardDay(r.path, r.created_at) === nightDate);
  };

  const executeWakeTurn = async (
    wakeReason: string,
    wakeOpts: {
      countTowardsUnanswered: boolean;
      bypassSleepWindow?: boolean;
      updateLastWakeMs?: boolean;
    },
  ): Promise<{ ok: boolean; silent: boolean; replied: boolean }> => {
    const wakeStartMs = clock.now();
    const lastUserMsBeforeWake = events.getLastUserMessageMs();
    const userMessageSeqBeforeWake = userMessageSeq;
    if (wakeOpts.updateLastWakeMs !== false) {
      lastWakeMs = wakeStartMs;
    }

    const wakeTurnId = ulid(clock.now());
    const activeEngine = getEngine();
    if (!activeEngine) return { ok: false, silent: false, replied: false };
    const wakeRes = await activeEngine.runTurn({
      mode: "wake",
      wakeReason,
      turnId: wakeTurnId,
      callbacks: {
        onTurnStart: (info) => sse.emit("turn.start", info),
        onThinkingDelta: (delta, step) =>
          sse.emit("turn.thinking", {
            turnId: wakeTurnId,
            delta,
            ...(step !== undefined ? { step } : {}),
          }),
        onToolProgress: (info) => sse.emit("turn.tool", { ...info }),
        onTextDelta: (delta) => sse.emit("turn.text", { turnId: wakeTurnId, delta }),
        onExpression: (payload) => sse.emit("turn.expression", { turnId: wakeTurnId, ...payload }),
        onDeskCard: (card) => sse.emit("turn.desk_card", { turnId: wakeTurnId, card }),
        onMusicHandoverCard: (card) => sse.emit("turn.music_handover", { turnId: wakeTurnId, card }),
        onDrawerRequestCard: (card) => sse.emit("turn.drawer_request", { turnId: wakeTurnId, card }),
        onScheduleCard: (card) => sse.emit("turn.schedule_card", { turnId: wakeTurnId, card }),
        onCinemaProposalCard: (card) => sse.emit("turn.cinema_proposal", { turnId: wakeTurnId, card }),
        onWatchInviteCard: (card) => sse.emit("turn.watch_invite", { turnId: wakeTurnId, card }),
        onDeskUpdated: (info) => sse.emit("desk.updated", { ...info }),
        onDrawerUpdated: (info) => sse.emit("drawer.updated", { ...info }),
        onDrawerRequestUpdated: (request) => sse.emit("drawer.request.updated", { request }),
        onWakeTriggerPersisted: (ev) => sse.emit("message.created", { message: toTimelineItem(ev, events) }),
        onAssistantPersisted: (ev) => {
          // 非静默唤醒在落盘瞬间即推送 message.created（早于 turn.done 与可能耗时较长的 75% 换段整理），沉默痕仍于 turn.silence 后推送
          if (!(ev.kind === "wake" && ev.metadata?.silent === true)) {
            sse.emit("message.created", { message: toTimelineItem(ev, events) });
          }
        },
        onSystemNoticePersisted: (ev) => sse.emit("message.created", { message: toTimelineItem(ev, events) }),
        onIdentityUpdated: (identity) => sse.emit("identity.updated", { ...identity }),
        onDoorUpdated: (state, note) => {
          const dnd = evaluateDnd(scheduleStore.readRecord()?.schedule, clock.now(), config.timezone);
          sse.emit("door.updated", {
            state,
            note,
            updatedAt: config.door.updatedAt || clock.now(),
            coolingOffStartedAt: config.door.coolingOffStartedAt ?? null,
            departedAt: config.door.departedAt ?? null,
            farewell: config.door.farewell ?? null,
            residentDndActive: dnd.blocked,
          });
          void notifications.notify({
            kind: "door_updated",
            title: "门状态更新",
            body: note ? `门牌：${note}` : `当前门状态：${state}`,
          });
        },
        onResidentStatusUpdated: (status) => {
          sse.emit("resident_status.updated", { ...status });
        },
        onAvatarsUpdated: (avatars) => {
          sse.emit("avatars.updated", { ...avatars });
        },
        onDoorNotePersisted: (ev) => {
          sse.emit("message.created", { message: toTimelineItem(ev, events) });
        },
        onDoorNotesRead: (upToId) => {
          sse.emit("door_notes.read", { upToId });
        },
        onTurnSilence: (info) => {
          // 仅当前端正处于前台观看时才推轻呼吸痕，绝不唤醒后台客户端或发推送
          if (sse.foregroundSubscriberCount > 0) {
            sse.emit("turn.silence", info);
          }
        },
        onTurnDone: (info) => sse.emit("turn.done", info),
        onTurnError: (err) => sse.emit("turn.error", err),
      },
    });

    const ok = !wakeRes.error && !wakeRes.aborted;
    const replied = ok && !wakeRes.silent && Boolean(wakeRes.message);
    // 沉默唤醒落盘后同步推送时间线记录（粗粒度活动/沉默痕），但不发离线推送、不扣额度、不计入未回上限
    if (ok && wakeRes.silent && wakeRes.message) {
      sse.emit("message.created", { message: toTimelineItem(wakeRes.message, events) });
    }
    // 对齐 Spec 03 §3.1：仅在真正开口且非 [SILENT]、非报错时才发送通知；自约闹钟与出勿扰回复不计入闲置连续未回上限
    if (replied && wakeRes.message) {
      if (wakeOpts.updateLastWakeMs === false) {
        lastWakeMs = clock.now();
      }
      if (wakeOpts.countTowardsUnanswered && userMessageSeq === userMessageSeqBeforeWake) {
        consecutiveUnansweredWakes += 1;
        // 仅统计发前 30m 无对方消息的主动发出，避免正常聊完收尾被误判为“超时未回”
        if (lastUserMsBeforeWake === null || wakeStartMs - lastUserMsBeforeWake >= AWAKE_WINDOW_MS) {
          lastProactiveWakeAtMs = clock.now();
          lastProactiveUnanswered = true;
        }
      }
      const identity = await readIdentityProfile(dataDir, clock.now(), config.timezone);
      const wakeBlocks = Array.isArray(wakeRes.message.metadata?.blocks)
        ? (wakeRes.message.metadata.blocks as Array<{ type?: string; label?: string; id?: string }>)
        : [];
      const fallbackWakeBody = wakeBlocks.some((b) => b.type === "image")
        ? "[发来一张图片]"
        : (() => {
            const st = wakeBlocks.find((b) => b.type === "sticker");
            return st ? `[贴纸：${st.label || st.id || "表情"}]` : "有一条新消息";
          })();
      const notifPayload: NotificationPayload = {
        kind: "wake",
        title: identity.residentName || "Psyber",
        body: wakeRes.text.trim().slice(0, 140) || fallbackWakeBody,
        turnId: wakeRes.turnId,
      };
      const notifRes = await notifications.notify(notifPayload, {
        bypassSleepWindow: wakeOpts.bypassSleepWindow,
      });
      if (
        notifRes.suppressedReason === "user_undisturbed" ||
        notifRes.suppressedReason === "sleep_window"
      ) {
        const queuedAt = clock.now();
        scheduleStore.enqueuePendingNotification(
          {
            id: wakeRes.turnId,
            payload: {
              kind: "wake",
              title: notifPayload.title,
              body: notifPayload.body,
              turnId: notifPayload.turnId,
            },
            bypassSleepWindow: wakeOpts.bypassSleepWindow,
            reason: notifRes.suppressedReason,
            createdAt: queuedAt,
            retryCount: 0,
            nextRetryAt: queuedAt,
          },
          queuedAt,
        );
        onScheduleUpdated();
      } else if (notifRes.failedChannels.length > 0) {
        logger.warn("notify", "notify.failed", "主动唤醒通知部分通道投递失败，已排入重试队列", {
          turnId: wakeRes.turnId,
          code: "CHANNEL_ERROR",
          meta: { failedChannels: notifRes.failedChannels },
        });
        const queuedAt = clock.now();
        scheduleStore.enqueuePendingNotification(
          {
            id: wakeRes.turnId,
            payload: {
              kind: "wake",
              title: notifPayload.title,
              body: notifPayload.body,
              turnId: notifPayload.turnId,
            },
            bypassSleepWindow: wakeOpts.bypassSleepWindow,
            channels: notifRes.failedChannels,
            reason: "channel_error",
            createdAt: queuedAt,
            retryCount: 1,
            nextRetryAt: queuedAt + PENDING_NOTIFICATION_RETRY_BACKOFF_MS,
          },
          queuedAt,
        );
        onScheduleUpdated();
      }
    }
    return { ok, silent: wakeRes.silent, replied };
  };

  let heartbeatInFlight = false;
  let perceptionWakeInFlight = false;
  let alarmBackoffMinMs = 0;

  const DEFER_TRIGGER_BLOCK_REASONS = new Set<PendingTriggerReason>([
    "in_sleep_window",
    "in_resident_dnd",
    "user_undisturbed",
    "wake_in_flight",
  ]);

  const toTriggerSignalInput = (sig: PerceptionSignalEvent): TriggerSignalInput => ({
    eventType: sig.eventType,
    summary: sig.summary,
    ...(sig.value !== undefined ? { value: sig.value } : {}),
    ...(sig.minutes !== undefined ? { minutes: sig.minutes } : {}),
    ...(sig.fromBusyMin !== undefined ? { fromBusyMin: sig.fromBusyMin } : {}),
    ...(sig.category !== undefined ? { category: sig.category } : {}),
    ...(sig.dominantCategory !== undefined ? { dominantCategory: sig.dominantCategory } : {}),
    ...(sig.weatherKinds !== undefined ? { weatherKinds: [...sig.weatherKinds] } : {}),
    at: sig.at,
  });

  const isPendingTriggerStaleBySnapshot = (
    sig: TriggerSignalInput,
    snap: PerceptionSnapshot,
    nowMs: number,
    inSleepWindow: boolean,
  ): boolean => {
    switch (sig.eventType) {
      case "place.entered":
        return Boolean(
          snap.place &&
            snap.place.updatedAt > sig.at &&
            sig.value &&
            snap.place.value !== sig.value,
        );
      case "place.left":
        return Boolean(
          snap.place &&
            snap.place.updatedAt > sig.at &&
            sig.value &&
            snap.place.value === sig.value,
        );
      case "desk.locked":
        return Boolean(snap.desk && snap.desk.updatedAt > sig.at && snap.desk.state !== "locked");
      case "desk.unlocked":
        return Boolean(snap.desk && snap.desk.updatedAt > sig.at && snap.desk.state === "locked");
      case "desk.call_started":
        return Boolean(snap.desk && snap.desk.updatedAt > sig.at && snap.desk.inCall === false);
      case "desk.call_ended":
        return Boolean(snap.desk && snap.desk.updatedAt > sig.at && snap.desk.inCall === true);
      case "phone.focus_started":
        return Boolean(snap.phone && snap.phone.updatedAt > sig.at && snap.phone.focus === "off");
      case "phone.focus_ended":
        return Boolean(snap.phone && snap.phone.updatedAt > sig.at && snap.phone.focus !== "off");
      case "music.started":
        return Boolean(snap.music && snap.music.updatedAt > sig.at && snap.music.state !== "playing");
      case "music.stopped":
        return Boolean(snap.music && snap.music.updatedAt > sig.at && snap.music.state === "playing");
      case "calendar.busy_started":
        return Boolean(
          snap.calendarBusy && snap.calendarBusy.updatedAt > sig.at && !snap.calendarBusy.inBusy,
        );
      case "calendar.busy_ended":
        return Boolean(
          snap.calendarBusy && snap.calendarBusy.updatedAt > sig.at && snap.calendarBusy.inBusy,
        );
      case "routine.woke_up":
        return Boolean(snap.routine?.bedtimeReadyAt && snap.routine.bedtimeReadyAt > sig.at);
      case "routine.bedtime_ready":
        if (snap.routine?.wokeUpAt && snap.routine.wokeUpAt > sig.at) return true;
        return !inSleepWindow && nowMs - sig.at > 15 * 60_000;
      case "habit.unusually_quiet":
        return (
          Boolean(snap.desk && snap.desk.state === "active" && snap.desk.updatedAt > sig.at) ||
          isHabitQuietPaused(snap, nowMs)
        );
      default:
        return false;
    }
  };

  const formatDeferredReasonLabel = (reason: PendingTriggerReason): string => {
    switch (reason) {
      case "in_sleep_window":
        return "夜间睡眠窗";
      case "in_resident_dnd":
        return "自设勿扰时段";
      case "user_undisturbed":
        return "对方勿扰模式";
      case "wake_in_flight":
        return "当时正有唤醒进行中";
      case "wake_error":
        return "唤醒调用异常重试";
    }
  };

  const buildTriggerWakeReason = (
    sig: TriggerSignalInput,
    note: string,
    nowMs: number,
    deferredReason?: PendingTriggerReason,
  ): string => {
    const delayed = deferredReason && nowMs - sig.at >= 60_000;
    if (deferredReason && delayed) {
      const when = formatCompactTime(sig.at, nowMs, config.timezone);
      return `感知条件触发（${when} ${sig.summary}，此前因${formatDeferredReasonLabel(deferredReason)}暂缓）｜当时留给自己的提示：${note}`;
    }
    if (deferredReason === "wake_error") {
      return `感知条件触发（${sig.summary}，此前因唤醒异常重试）｜当时留给自己的提示：${note}`;
    }
    return `感知条件触发（${sig.summary}）｜当时留给自己的提示：${note}`;
  };

  const flushPendingNotifications = async (nowMs: number): Promise<void> => {
    const pending = scheduleStore.readPendingNotifications(nowMs);
    if (pending.length === 0) return;
    if (sse.foregroundSubscriberCount > 0) {
      scheduleStore.clearPendingNotifications();
      return;
    }
    const lastUserMs = events.getLastUserMessageMs();
    const inSleep = getSleepWindowStatus(
      nowMs,
      config.timezone,
      mergeCircadianConfig(config.circadian),
    ).inSleepWindow;
    let mutated = false;
    const dueFullChannelItems: typeof pending = [];
    const dueScopedItems: typeof pending = [];

    for (const item of pending) {
      if (lastUserMs !== null && lastUserMs >= item.createdAt) {
        scheduleStore.removePendingNotification(item.id);
        mutated = true;
        continue;
      }
      if (inSleep && !item.bypassSleepWindow) continue;
      if (item.nextRetryAt > nowMs) continue;
      if (!item.channels || item.channels.length === 0) {
        dueFullChannelItems.push(item);
      } else {
        dueScopedItems.push(item);
      }
    }

    const processNotifGroup = async (
      group: typeof pending,
      channels?: readonly string[],
    ): Promise<void> => {
      if (group.length === 0) return;
      const ordered = [...group].sort((a, b) => a.createdAt - b.createdAt);
      const latest = ordered[ordered.length - 1]!;
      const mergedPayload: NotificationPayload =
        ordered.length === 1
          ? latest.payload
          : {
              ...latest.payload,
              body: ordered
                .map((x) => x.payload.body)
                .filter(Boolean)
                .join(" / ")
                .slice(0, 140),
            };
      const bypassSleep = ordered.every((x) => Boolean(x.bypassSleepWindow));
      const res = await notifications.notify(mergedPayload, {
        bypassSleepWindow: bypassSleep,
        ...(channels ? { channels } : {}),
      });
      if (res.suppressedReason === "foreground_active" || res.suppressedReason === "no_channels") {
        for (const x of ordered) scheduleStore.removePendingNotification(x.id);
        mutated = true;
      } else if (
        res.suppressedReason === "user_undisturbed" ||
        res.suppressedReason === "sleep_window"
      ) {
        for (const x of ordered) {
          if (x.reason !== res.suppressedReason) {
            scheduleStore.enqueuePendingNotification(
              { ...x, reason: res.suppressedReason },
              nowMs,
            );
            mutated = true;
          }
        }
      } else if (res.failedChannels.length > 0) {
        // 多条合并后如遇通道失败，收敛为最新一条承载合并摘要，避免后续重复拆弹
        for (let i = 0; i < ordered.length - 1; i++) {
          scheduleStore.removePendingNotification(ordered[i]!.id);
        }
        const nextRetryCount = latest.retryCount + 1;
        if (nextRetryCount <= PENDING_NOTIFICATION_MAX_RETRIES) {
          scheduleStore.enqueuePendingNotification(
            {
              ...latest,
              payload: {
                kind: "wake",
                title: mergedPayload.title,
                body: mergedPayload.body,
                ...(mergedPayload.turnId ? { turnId: mergedPayload.turnId } : {}),
              },
              bypassSleepWindow: bypassSleep,
              channels: res.failedChannels,
              reason: "channel_error",
              retryCount: nextRetryCount,
              nextRetryAt: nowMs + PENDING_NOTIFICATION_RETRY_BACKOFF_MS,
            },
            nowMs,
          );
        } else {
          logger.warn("notify", "notify.failed", "主动唤醒通知通道重试次数已耗尽，已放弃", {
            code: "RETRY_EXHAUSTED",
            meta: { failedChannels: res.failedChannels },
          });
          scheduleStore.removePendingNotification(latest.id);
        }
        mutated = true;
      } else {
        for (const x of ordered) scheduleStore.removePendingNotification(x.id);
        mutated = true;
      }
    };

    await processNotifGroup(dueFullChannelItems);
    // 局部失败通道按同通道集合分组，避免串扰已成功通道
    const scopedGroups = new Map<string, typeof pending>();
    for (const item of dueScopedItems) {
      const key = [...(item.channels ?? [])].sort().join(",");
      const list = scopedGroups.get(key) ?? [];
      list.push(item);
      scopedGroups.set(key, list);
    }
    for (const group of scopedGroups.values()) {
      await processNotifGroup(group, group[0]!.channels);
    }

    if (mutated) {
      onScheduleUpdated();
    }
  };

  const EPHEMERAL_TRIGGER_BLOCK_LOG_COOLDOWN_MS = 30 * 60_000;
  const lastEphemeralTriggerBlockLogMs = new Map<string, number>();

  const onPerceptionSignals = async (signals: PerceptionSignalEvent[]): Promise<void> => {
    if (isStopped() || isMemoryMcpActive() || isDeparted() || signals.length === 0) return;
    const nowMs = clock.now();
    for (const sig of signals) {
      if (!sig.ephemeral) {
        scheduleStore.supersedePendingTriggersBySignal(toTriggerSignalInput(sig), nowMs);
      }
    }
    const record = scheduleStore.readRecord();
    if (!record || !record.schedule.triggers?.length) return;
    const firedKeys = scheduleStore.readFiredKeys(nowMs);

    const matchedMap = new Map<
      string,
      {
        signal: PerceptionSignalEvent;
        rule: ReturnType<typeof evaluateMatchingTriggers>[number]["rule"];
        firedKey: string;
      }
    >();

    for (const signal of signals) {
      const decisions = evaluateMatchingTriggers({
        record,
        firedKeys,
        signal,
        nowMs,
        timeZone: config.timezone,
      });
      for (const d of decisions) {
        if (d.matched) {
          matchedMap.set(d.rule.id, { signal, rule: d.rule, firedKey: d.firedKey });
        } else if (
          !(
            signal.ephemeral &&
            (d.skipReason === "min_minutes_not_met" ||
              d.skipReason === "cooldown" ||
              d.skipReason === "habit_once_per_logical_day" ||
              d.skipReason === "desk_away_shared_cooldown")
          )
        ) {
          await perception.appendDebugLog({
            kind: "trigger_skipped",
            triggerId: d.rule.id,
            on: d.rule.on,
            signalSummary: signal.summary,
            skipReason: d.skipReason,
          });
        }
      }
    }

    const matchedList = Array.from(matchedMap.values());
    if (matchedList.length === 0) return;

    const circadianCfg = mergeCircadianConfig(config.circadian);
    const today = localDay(nowMs, config.timezone);
    const sleepStatus = getSleepWindowStatus(nowMs, config.timezone, circadianCfg);
    const dndEval = evaluateDnd(record.schedule, nowMs, config.timezone);
    const budgetLimit = circadianCfg.dailyWakeBudget ?? 5;
    const budgetUsed = scheduleStore.getBudgetUsedToday(today);
    const lastUserMs = events.getLastUserMessageMs();

    let blockReason: string | null = null;
    if (perceptionWakeInFlight || heartbeatInFlight) {
      blockReason = "wake_in_flight";
    } else if (config.door.state !== "open") {
      blockReason = `door_${config.door.state}`;
    } else if (!circadianCfg.proactiveEnabled) {
      blockReason = "proactive_disabled";
    } else if (config.userStatus?.undisturbed) {
      blockReason = "user_undisturbed";
    } else if (sleepStatus.inSleepWindow) {
      blockReason = "in_sleep_window";
    } else if (dndEval.inDnd) {
      blockReason = "in_resident_dnd";
    } else if (cinema.getActiveCoWatchSession()) {
      blockReason = "cinema_active";
    } else if (budgetUsed >= budgetLimit) {
      blockReason = "budget_exhausted";
    } else if (consecutiveUnansweredWakes >= 2) {
      blockReason = "unanswered_cap";
    } else if (lastUserMs !== null && nowMs - lastUserMs < AWAKE_WINDOW_MS) {
      blockReason = "user_in_active_chat";
    }

    if (blockReason) {
      let anyDeferred = false;
      const canDeferReason = DEFER_TRIGGER_BLOCK_REASONS.has(blockReason as PendingTriggerReason);
      for (const entry of matchedList) {
        const deferred = !entry.signal.ephemeral && canDeferReason;
        if (deferred) {
          scheduleStore.enqueuePendingTrigger(
            {
              triggerId: entry.rule.id,
              firedKey: entry.firedKey,
              signal: toTriggerSignalInput(entry.signal),
              reason: blockReason as PendingTriggerReason,
              enqueuedAt: nowMs,
              retryCount: 0,
              nextRetryAt: nowMs,
            },
            nowMs,
          );
          anyDeferred = true;
        }
        let shouldLogBlock = true;
        if (entry.signal.ephemeral) {
          const throttleKey = `${entry.rule.id}:${blockReason}`;
          const prevLoggedAt = lastEphemeralTriggerBlockLogMs.get(throttleKey);
          if (
            prevLoggedAt !== undefined &&
            nowMs >= prevLoggedAt &&
            nowMs - prevLoggedAt < EPHEMERAL_TRIGGER_BLOCK_LOG_COOLDOWN_MS
          ) {
            shouldLogBlock = false;
          } else {
            lastEphemeralTriggerBlockLogMs.set(throttleKey, nowMs);
            if (lastEphemeralTriggerBlockLogMs.size > 128) {
              for (const [k, ts] of lastEphemeralTriggerBlockLogMs) {
                if (nowMs - ts >= EPHEMERAL_TRIGGER_BLOCK_LOG_COOLDOWN_MS) {
                  lastEphemeralTriggerBlockLogMs.delete(k);
                }
              }
            }
          }
        }
        if (shouldLogBlock) {
          await perception.appendDebugLog({
            kind: "trigger_blocked",
            triggerId: entry.rule.id,
            on: entry.rule.on,
            signalSummary: entry.signal.summary,
            note: entry.rule.note,
            blockReason,
            ...(deferred ? { deferred: true } : {}),
          });
        }
      }
      if (anyDeferred) {
        onScheduleUpdated();
      }
      return;
    }

    const chosen = matchedList[0]!;
    for (const extra of matchedList.slice(1)) {
      if (!extra.signal.ephemeral) {
        scheduleStore.enqueuePendingTrigger(
          {
            triggerId: extra.rule.id,
            firedKey: extra.firedKey,
            signal: toTriggerSignalInput(extra.signal),
            reason: "wake_in_flight",
            enqueuedAt: nowMs,
            retryCount: 0,
            nextRetryAt: nowMs,
          },
          nowMs,
        );
      }
    }

    const { signal, rule, firedKey } = chosen;
    perceptionWakeInFlight = true;
    const wakeReason = buildTriggerWakeReason(toTriggerSignalInput(signal), rule.note, nowMs);
    const job = (async () => {
      try {
        const wakeOutcome = await executeWakeTurn(wakeReason, {
          countTowardsUnanswered: true,
        });
        recordTodayWake(
          clock.now(),
          `感知触发（${signal.summary}）`,
          !wakeOutcome.ok ? "error" : wakeOutcome.silent ? "silent" : "replied",
        );
        if (wakeOutcome.ok) {
          scheduleStore.removePendingTrigger(rule.id, signal.at);
          scheduleStore.markFired(firedKey, clock.now());
          if (!wakeOutcome.silent) {
            scheduleStore.incrementBudgetUsedToday(localDay(clock.now(), config.timezone));
          }
          await perception.appendDebugLog({
            kind: "trigger_woke",
            triggerId: rule.id,
            on: rule.on,
            signalSummary: signal.summary,
            note: rule.note,
            outcome: wakeOutcome.silent ? "silent" : "replied",
            budgeted: !wakeOutcome.silent,
          });
        } else {
          const latestUserMs = events.getLastUserMessageMs();
          const userRepliedMeanwhile = latestUserMs !== null && latestUserMs >= signal.at;
          const retryQueued = !signal.ephemeral && !isStopped() && !userRepliedMeanwhile;
          if (retryQueued) {
            const failAt = clock.now();
            scheduleStore.enqueuePendingTrigger(
              {
                triggerId: rule.id,
                firedKey,
                signal: toTriggerSignalInput(signal),
                reason: "wake_error",
                enqueuedAt: nowMs,
                retryCount: 1,
                nextRetryAt: failAt + PENDING_TRIGGER_RETRY_BACKOFF_MS,
              },
              failAt,
            );
            onScheduleUpdated();
          }
          await perception.appendDebugLog({
            kind: "trigger_wake_error",
            triggerId: rule.id,
            on: rule.on,
            signalSummary: signal.summary,
            note: rule.note,
            ...(retryQueued ? { retryQueued: true } : {}),
          });
        }
      } finally {
        perceptionWakeInFlight = false;
        if (scheduleStore.readPendingTriggers(clock.now()).length > 0) {
          onScheduleUpdated();
        }
      }
    })();
    void trackBackground(job);
  };

  const extractMarkdownBullets = (raw: string, maxItems: number): string[] => {
    const body = stripFrontmatter(raw);
    const items: string[] = [];
    for (const line of body.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("<!--")) continue;
      const cleaned = trimmed.replace(/^[-*+]\s+/, "").trim();
      if (!cleaned) continue;
      items.push(cleaned);
      if (items.length >= maxItems) break;
    }
    return items;
  };

  const computeRecent7dActiveDaysInSlot = (nowMs: number, timeZone: string): number => {
    const sevenDaysAgo = nowMs - 7 * 86_400_000;
    const nowHm = localDateTime(nowMs, timeZone).slice(11, 16);
    const [nowH, nowM] = nowHm.split(":").map(Number);
    const nowMin = (nowH ?? 0) * 60 + (nowM ?? 0);
    const rows = db
      .query(
        `SELECT created_at FROM events
         WHERE role = 'user'
           AND kind IN ('chat', 'door_note')
           AND status = 'active'
           AND created_at >= ?
           AND created_at < ?`,
      )
      .all(sevenDaysAgo, nowMs) as Array<{ created_at: number }>;
    const activeDays = new Set<string>();
    for (const r of rows) {
      const dt = localDateTime(r.created_at, timeZone);
      const day = dt.slice(0, 10);
      const hm = dt.slice(11, 16);
      const [h, m] = hm.split(":").map(Number);
      const min = (h ?? 0) * 60 + (m ?? 0);
      const rawDiff = Math.abs(min - nowMin);
      const circularDiff = Math.min(rawDiff, 1440 - rawDiff);
      if (circularDiff <= 60) {
        activeDays.add(day);
      }
    }
    return Math.min(7, activeDays.size);
  };

  const readRecentConversationTail = (): string[] => {
    const rows = db
      .query(
        `SELECT role, content FROM events
         WHERE status = 'active'
           AND role IN ('user', 'assistant')
           AND kind IN ('chat', 'wake', 'door_note')
           AND COALESCE(json_extract(metadata, '$.silent'), 0) != 1
           AND TRIM(content) != ''
         ORDER BY seq DESC
         LIMIT 4`,
      )
      .all() as Array<{ role: string; content: string }>;
    return rows
      .reverse()
      .map((r) => `${r.role === "user" ? "对方" : "助手"}：${r.content.replace(/\s+/g, " ").trim()}`);
  };

  const buildPulseSnapshotInput = async (params: {
    nowMs: number;
    today: string;
    inSleepWindow: boolean;
    inResidentDnd: boolean;
    cinemaActive: boolean;
    proactiveEnabled: boolean;
    wakeBudgetRemaining: number;
    unreadDoorNotesCount: number;
  }): Promise<PulseSnapshotInput> => {
    const [stateRaw, openRaw, datesRaw] = await Promise.all([
      fs.readFile(path.join(dataDir, "memory", "core", "state.md"), "utf8").catch(() => ""),
      fs.readFile(path.join(dataDir, "memory", "core", "open.md"), "utf8").catch(() => ""),
      fs.readFile(path.join(dataDir, "memory", "core", "dates.md"), "utf8").catch(() => ""),
    ]);

    const filteredState = stateRaw ? filterActiveStateMarkdown(stateRaw, params.today) : null;
    const activeStateItems = filteredState ? extractMarkdownBullets(filteredState, 6) : [];
    const openItems = openRaw ? extractMarkdownBullets(openRaw, 5) : [];
    const upcomingDates = datesRaw
      ? findUpcomingCoreDates(datesRaw, params.today, 1).map((m) => {
          const dayLabel = m.daysUntil === 0 ? "今天" : "明天";
          const years = m.anniversaryYears ? `（第 ${m.anniversaryYears} 周年）` : "";
          return `${dayLabel}：${m.entry.text}${years}`;
        })
      : [];
    const perceptionCfg = perception.getConfig();
    if (perceptionCfg.enabled && perceptionCfg.ambient.enabled) {
      const calendarOverrides = loadCalendarOverridesSync(dataDir, logger);
      const ambientDates = buildAmbientPulseDates(
        params.today,
        perceptionCfg.ambient.region,
        calendarOverrides,
      );
      upcomingDates.push(...ambientDates);
    }

    const lastUserMessageMs = events.getLastUserMessageMs();
    const stillUnanswered =
      lastProactiveUnanswered &&
      (lastUserMessageMs === null ||
        lastProactiveWakeAtMs === null ||
        lastUserMessageMs < lastProactiveWakeAtMs);

    const pendingRelationSignals = events
      .listUnnoticedEvents(5, {
        excludeKinds: ["music.listen_together", "music.relay_queued"],
      })
      .map((ev) => {
      const meta = ev.metadata ?? {};
      const title =
        typeof meta.title === "string" && meta.title.trim() ? `「${meta.title.trim()}」` : "";
      if (ev.kind === "privacy.peeked") return `对方拆封查看了上锁抽屉条目${title}`;
      if (ev.kind === "share.opened") return `对方拆阅了之前分享的内容${title}`;
      if (ev.kind === "hub.note.opened") {
        const itemTitle =
          typeof meta.itemTitle === "string" && meta.itemTitle.trim() ? `《${meta.itemTitle.trim()}》` : "架上作品";
        const anchor =
          typeof meta.anchorLabel === "string" && meta.anchorLabel.trim() ? `（${meta.anchorLabel.trim()}）` : "";
        return `对方拆阅了你在${itemTitle}${anchor}的剧透折叠批注`;
      }
      if (ev.kind === "hub.note.added") {
        const itemTitle =
          typeof meta.itemTitle === "string" && meta.itemTitle.trim() ? `《${meta.itemTitle.trim()}》` : "架上作品";
        const anchor =
          typeof meta.anchorLabel === "string" && meta.anchorLabel.trim() ? `（${meta.anchorLabel.trim()}）` : "";
        const repliedToResident = meta.repliedToActor === "resident";
        const locked = meta.lockedForResident === true;
        if (locked) {
          return repliedToResident
            ? `对方回复了你在${itemTitle}${anchor}的批注（防剧透已折叠）`
            : `对方在${itemTitle}${anchor}留了一条防剧透批注`;
        }
        const excerpt =
          typeof meta.bodyExcerpt === "string" && meta.bodyExcerpt.trim()
            ? `：「${meta.bodyExcerpt.trim()}」`
            : "";
        return repliedToResident
          ? `对方回复了你在${itemTitle}${anchor}的批注${excerpt}`
          : `对方在${itemTitle}${anchor}留了一条新批注${excerpt}`;
      }
      if (ev.kind === "door_note.opened") {
        const excerpt =
          typeof meta.excerpt === "string" && meta.excerpt.trim()
            ? `（「${meta.excerpt.trim()}」）`
            : "";
        return `对方拆阅了你留在门缝下的纸条${excerpt}`;
      }
      return ev.content.trim() || "存在未处理的系统关系事件";
    });
    for (const req of space.listPendingRequestsForResident(3)) {
      pendingRelationSignals.push(`对方请求查看你抽屉里的「${req.targetTitle}」`);
    }
    const deskSeenAtMs = Number(events.getCursor("desk_seen_at") ?? "0") || 0;
    const deskPulseSignals = await space.getDeskPulseSignals(deskSeenAtMs).catch(() => []);
    pendingRelationSignals.push(...deskPulseSignals);
    const drawerTitlesSeenAtMs = Number(events.getCursor("user_drawer_titles_seen_at") ?? "0") || 0;
    const drawerTitlePulseSignals = await space
      .getUserDrawerTitlePulseSignals(drawerTitlesSeenAtMs)
      .catch(() => []);
    pendingRelationSignals.push(...drawerTitlePulseSignals);
    const hubSeenAtMs = Number(events.getCursor("hub_seen_at") ?? "0") || 0;
    pendingRelationSignals.push(...hub.getPulseSignals(hubSeenAtMs));

    return {
      nowMs: params.nowMs,
      timeZone: config.timezone,
      doorState: config.door.state,
      unreadDoorNotesCount: params.unreadDoorNotesCount,
      inSleepWindow: params.inSleepWindow,
      inResidentDnd: params.inResidentDnd,
      userUndisturbed: Boolean(config.userStatus?.undisturbed),
      cinemaActive: params.cinemaActive,
      proactiveEnabled: params.proactiveEnabled,
      wakeBudgetRemaining: params.wakeBudgetRemaining,
      consecutiveUnansweredWakes,
      lastUserMessageMs,
      lastInteractionMs: events.getLastInteractionMs(),
      lastWakeMs,
      lastPulseEvalMs,
      perceptionLine: (() => {
        const base = perception.renderContextLine({ activeChatRecent: false });
        const house = housePresence.renderPulseLine(config.timezone, params.nowMs);
        if (base && house) return `${base} | ${house}`;
        return base ?? house;
      })(),
      recent7dActiveDaysInSlot: computeRecent7dActiveDaysInSlot(params.nowMs, config.timezone),
      lastProactiveUnanswered: stillUnanswered,
      todayWakes: getTodayWakes(params.today),
      activeStateItems,
      openItems,
      upcomingDates,
      userMoodText: config.userStatus?.moodText ?? null,
      pendingRelationSignals: pendingRelationSignals.slice(0, 8),
      recentConversationTail: readRecentConversationTail(),
      residentMoodNote: config.residentStatus?.moodText ?? config.door.note ?? null,
    };
  };

  let lastObservedResidentDndActive: boolean | null = null;
  let coolingOffRefreshInFlight: Promise<boolean> | null = null;

  const emitResidentDndIfChanged = (nowMs = clock.now()): boolean => {
    const currentDndActive = evaluateDnd(
      scheduleStore.readRecord()?.schedule,
      nowMs,
      config.timezone,
    ).blocked;
    if (lastObservedResidentDndActive !== null && lastObservedResidentDndActive !== currentDndActive) {
      sse.emit("door.updated", {
        state: config.door.state,
        note: config.door.note,
        updatedAt: config.door.updatedAt || nowMs,
        coolingOffStartedAt: config.door.coolingOffStartedAt ?? null,
        departedAt: config.door.departedAt ?? null,
        farewell: config.door.farewell ?? null,
        residentDndActive: currentDndActive,
      });
    }
    lastObservedResidentDndActive = currentDndActive;
    return currentDndActive;
  };

  const ensureCoolingOffFresh = (nowMs = clock.now()): Promise<boolean> => {
    if (coolingOffRefreshInFlight) return coolingOffRefreshInFlight;
    if (
      config.door.state !== "cooling_off" ||
      typeof config.door.coolingOffStartedAt !== "number" ||
      nowMs - config.door.coolingOffStartedAt < 72 * 3_600_000
    ) {
      return Promise.resolve(false);
    }
    const job = (async () => {
      config.door.state = "closed";
      config.door.coolingOffStartedAt = null;
      config.door.updatedAt = nowMs;
      await saveConfig(dataDir, config);
      events.append({
        sessionId: getEngine()?.getActiveSessionId() ?? events.getActiveSessionState()?.sessionId ?? ulid(clock.now()),
        turnId: null,
        role: "system",
        kind: "door.updated",
        content: "冷静期满 72 小时自然结束，门状态回落为关门",
        metadata: { from: "cooling_off", to: "closed", reason: "cooling_off_expired" },
      });
      const dnd = evaluateDnd(scheduleStore.readRecord()?.schedule, nowMs, config.timezone);
      lastObservedResidentDndActive = dnd.blocked;
      sse.emit("door.updated", {
        state: "closed",
        note: config.door.note,
        updatedAt: nowMs,
        coolingOffStartedAt: null,
        departedAt: null,
        farewell: null,
        residentDndActive: dnd.blocked,
      });
      return true;
    })();
    coolingOffRefreshInFlight = job.finally(() => {
      coolingOffRefreshInFlight = null;
    });
    return coolingOffRefreshInFlight;
  };

  const tickHeartbeat = async (): Promise<
    | HeartbeatDecision
    | { action: "alarm"; by: "alarm" | "daily"; key: string; reason: string; budgeted: boolean }
    | { action: "dnd_release"; count: number; reason: string }
    | {
        action: "trigger_catchup";
        triggerId: string;
        firedKey: string;
        reason: string;
        mergedTriggerIds?: string[];
      }
  > => {
    if (isStopped() || heartbeatInFlight || perceptionWakeInFlight || isMemoryMcpActive() || isDeparted()) {
      return { action: "idle" };
    }
    heartbeatInFlight = true;
    alarmBackoffMinMs = 0;
    try {
      // 24h 独立兜底清理检查（不依赖 bedtime 是否开启）
      telemetry?.pruneIfNeeded();

      const nowMs = clock.now();
      await ensureCoolingOffFresh(nowMs);
      const today = localDay(nowMs, config.timezone);
      const circadianCfg = mergeCircadianConfig(config.circadian);
      const sleepStatus = getSleepWindowStatus(nowMs, config.timezone, circadianCfg);
      await cinema.checkIdleStatus(sleepStatus.inSleepWindow).catch(() => {});

      const scheduleRecord = scheduleStore.readRecord();
      emitResidentDndIfChanged(nowMs);
      const firedKeys = scheduleStore.readFiredKeys(nowMs);
      const dndPending = scheduleStore.readDndPending();
      const cinemaActive = Boolean(cinema.getActiveCoWatchSession());
      const budgetLimit = circadianCfg.dailyWakeBudget ?? 5;
      const budgetUsed = scheduleStore.getBudgetUsedToday(today);

      // 0) 补发因勿扰/睡眠窗/通道异常暂缓的离线 wake 推送（仅走通知通道，不占用唤醒流程）
      await flushPendingNotifications(nowMs);

      // 1) 走出 Psyber 自设阻塞勿扰时段：合并唤醒回复暂缓的用户消息（成功后再按 latestEventId 清理游标，失败 5 分钟后重试，不扣额度）
      if (dndPending) {
        const dndEval = evaluateDnd(scheduleRecord?.schedule, nowMs, config.timezone);
        if (!dndEval.blocked) {
          if (cinemaActive) {
            alarmBackoffMinMs = 5 * 60_000;
          } else {
            const reason = `刚才在我的勿扰时段里收到 ${dndPending.count} 条新消息，现在已走出勿扰时段。`;
            const wakeOutcome = await executeWakeTurn(reason, {
              countTowardsUnanswered: false,
              bypassSleepWindow: true,
            });
            if (wakeOutcome.ok) {
              scheduleStore.clearDndPendingIfMatch(dndPending.latestEventId);
              rescheduleAlarmTimer();
              return { action: "dnd_release", count: dndPending.count, reason };
            }
            alarmBackoffMinMs = 5 * 60_000;
            rescheduleAlarmTimer();
            return { action: "idle" };
          }
        }
      }

      // 2) Psyber 自约一次性闹钟与每日定点（受用户总开关、勿扰与每日唤醒额度护栏约束；30m 内真实对话不扣额度）
      if (scheduleRecord) {
        const dueItems = findPendingDue(
          scheduleRecord,
          firedKeys,
          nowMs,
          config.timezone,
          events.getLastUserMessageMs(),
        );
        if (dueItems.length > 0) {
          const userUndisturbedNow = Boolean(config.userStatus?.undisturbed);
          const runnableDue = cinemaActive
            ? undefined
            : userUndisturbedNow
              ? dueItems.find((d) => d.by === "alarm" && d.mode === "solitude")
              : dueItems[0];
          if (!runnableDue) {
            // 观影活跃期或用户开勿扰（且无独处自约闹钟）时退避 5 分钟，杜绝 1 秒死循环空转
            alarmBackoffMinMs = 5 * 60_000;
          } else {
            const due = runnableDue;
            const isSolitudeAlarm = due.by === "alarm" && due.mode === "solitude";
            const needsBudget = !due.awakeAtDue && !isSolitudeAlarm;
            if (!circadianCfg.proactiveEnabled || (needsBudget && budgetUsed >= budgetLimit)) {
              scheduleStore.markFired(due.key, nowMs);
              rescheduleAlarmTimer();
            } else {
              const label = isSolitudeAlarm
                ? "独处自约闹钟"
                : due.by === "alarm"
                  ? "一次性闹钟"
                  : "每日定点";
              const timeText = formatCompactTime(due.dueMs, nowMs, config.timezone);
              const reason = `${label}到点（${timeText}）${due.note ? `｜当时留给自己的提示：${due.note}` : ""}`;
              const wakeOutcome = await executeWakeTurn(reason, {
                countTowardsUnanswered: false,
                bypassSleepWindow: true,
                updateLastWakeMs: !isSolitudeAlarm,
              });
              const wakeDoneMs = clock.now();
              recordTodayWake(
                wakeDoneMs,
                `${label}（${timeText}）${due.note ? `：${due.note}` : ""}`,
                !wakeOutcome.ok ? "error" : wakeOutcome.silent ? "silent" : "replied",
              );
              if (wakeOutcome.ok) {
                scheduleStore.markFired(due.key, nowMs);
                if (isSolitudeAlarm) {
                  lastSolitudeMs = wakeDoneMs;
                }
                if (!due.awakeAtDue && !wakeOutcome.silent) {
                  scheduleStore.incrementBudgetUsedToday(today);
                }
                rescheduleAlarmTimer();
                return {
                  action: "alarm",
                  by: due.by,
                  key: due.key,
                  reason,
                  budgeted: !due.awakeAtDue && !wakeOutcome.silent,
                };
              }
              alarmBackoffMinMs = 5 * 60_000;
              rescheduleAlarmTimer();
              return { action: "idle" };
            }
          }
        }
      }

      // 3) 补发/重试因睡眠窗、勿扰或 API 异常暂缓的一次性感知条件触发器（TTL / 状态反转 / 用户已互动自动淘汰）
      const pendingTriggers = scheduleStore.readPendingTriggers(nowMs);
      if (pendingTriggers.length > 0) {
        const lastUserMsForPending = events.getLastUserMessageMs();
        const snap = perception.getSnapshot();
        const validPending = scheduleStore.prunePendingTriggers(nowMs, (item) => {
          if (lastUserMsForPending !== null && lastUserMsForPending >= item.signal.at) {
            return false;
          }
          if (isPendingTriggerStaleBySnapshot(item.signal, snap, nowMs, sleepStatus.inSleepWindow)) {
            return false;
          }
          if (!scheduleRecord) return false;
          const matches = evaluateMatchingTriggers({
            record: scheduleRecord,
            firedKeys,
            signal: item.signal,
            nowMs,
            timeZone: config.timezone,
          });
          return matches.some((d) => d.rule.id === item.triggerId && d.matched);
        });

        const dueTriggers = validPending
          .filter((item) => item.nextRetryAt <= nowMs)
          .sort((a, b) => a.signal.at - b.signal.at);
        if (dueTriggers.length > 0) {
          const dndEval = evaluateDnd(scheduleRecord?.schedule, nowMs, config.timezone);
          const duePairs = dueTriggers
            .map((item) => ({
              item,
              rule: scheduleRecord?.schedule.triggers?.find((r) => r.id === item.triggerId),
            }))
            .filter(
              (pair): pair is { item: PendingTriggerItem; rule: NonNullable<typeof pair.rule> } => {
                if (!pair.rule) {
                  scheduleStore.removePendingTrigger(pair.item.triggerId, pair.item.signal.at);
                  return false;
                }
                return true;
              },
            );

          if (duePairs.length > 0) {
            let blockReason: string | null = null;
            if (config.door.state !== "open") {
              blockReason = `door_${config.door.state}`;
            } else if (!circadianCfg.proactiveEnabled) {
              blockReason = "proactive_disabled";
            } else if (config.userStatus?.undisturbed) {
              blockReason = "user_undisturbed";
            } else if (sleepStatus.inSleepWindow) {
              blockReason = "in_sleep_window";
            } else if (dndEval.inDnd) {
              blockReason = "in_resident_dnd";
            } else if (cinemaActive) {
              blockReason = "cinema_active";
            } else if (budgetUsed >= budgetLimit) {
              blockReason = "budget_exhausted";
            } else if (consecutiveUnansweredWakes >= 2) {
              blockReason = "unanswered_cap";
            } else if (
              lastUserMsForPending !== null &&
              nowMs - lastUserMsForPending < AWAKE_WINDOW_MS
            ) {
              blockReason = "user_in_active_chat";
            }

            if (blockReason) {
              if (
                blockReason === "in_sleep_window" ||
                blockReason === "in_resident_dnd" ||
                blockReason === "user_undisturbed" ||
                blockReason === "cinema_active"
              ) {
                if (blockReason === "cinema_active") {
                  for (const { item } of duePairs) {
                    scheduleStore.enqueuePendingTrigger(
                      { ...item, nextRetryAt: nowMs + 5 * 60_000 },
                      nowMs,
                    );
                  }
                } else {
                  for (const { item } of duePairs) {
                    if (item.reason !== blockReason) {
                      scheduleStore.enqueuePendingTrigger(
                        { ...item, reason: blockReason as PendingTriggerReason },
                        nowMs,
                      );
                    }
                  }
                }
              } else {
                for (const { item, rule } of duePairs) {
                  scheduleStore.removePendingTrigger(item.triggerId, item.signal.at);
                  await perception.appendDebugLog({
                    kind: "trigger_blocked",
                    triggerId: rule.id,
                    on: rule.on,
                    signalSummary: item.signal.summary,
                    note: rule.note,
                    blockReason,
                    droppedPending: true,
                  });
                }
              }
              rescheduleAlarmTimer();
            } else {
              const wakeReason =
                duePairs.length === 1
                  ? buildTriggerWakeReason(
                      duePairs[0]!.item.signal,
                      duePairs[0]!.rule.note,
                      nowMs,
                      duePairs[0]!.item.reason,
                    )
                  : [
                      `合并感知条件触发（以下 ${duePairs.length} 条此前因暂缓或异常重试累计，合并为本次一次唤醒）：`,
                      ...duePairs.map(({ item, rule }) => {
                        const when = formatCompactTime(item.signal.at, nowMs, config.timezone);
                        return `- ${when} ${item.signal.summary}（${formatDeferredReasonLabel(item.reason)}）｜当时留给自己的提示：${rule.note}`;
                      }),
                    ].join("\n");

              const wakeOutcome = await executeWakeTurn(wakeReason, {
                countTowardsUnanswered: true,
              });
              const doneMs = clock.now();
              const summaryLabel =
                duePairs.length === 1
                  ? `感知触发（${duePairs[0]!.item.signal.summary}）`
                  : `感知触发合并（${duePairs.map((p) => p.item.signal.summary).join("；")}）`;
              recordTodayWake(
                doneMs,
                summaryLabel,
                !wakeOutcome.ok ? "error" : wakeOutcome.silent ? "silent" : "replied",
              );

              if (wakeOutcome.ok) {
                for (const { item, rule } of duePairs) {
                  scheduleStore.removePendingTrigger(item.triggerId, item.signal.at);
                  await perception.appendDebugLog({
                    kind: "trigger_woke",
                    triggerId: rule.id,
                    on: rule.on,
                    signalSummary: item.signal.summary,
                    note: rule.note,
                    outcome: wakeOutcome.silent ? "silent" : "replied",
                    budgeted: !wakeOutcome.silent,
                    deferredFromMs: item.signal.at,
                    ...(duePairs.length > 1 ? { mergedCount: duePairs.length } : {}),
                  });
                }
                scheduleStore.markFired(
                  duePairs.map((p) => p.item.firedKey),
                  doneMs,
                );
                if (!wakeOutcome.silent) {
                  scheduleStore.incrementBudgetUsedToday(localDay(doneMs, config.timezone));
                }
                rescheduleAlarmTimer();
                return {
                  action: "trigger_catchup",
                  triggerId: duePairs[0]!.item.triggerId,
                  firedKey: duePairs[0]!.item.firedKey,
                  reason: wakeReason,
                  ...(duePairs.length > 1
                    ? { mergedTriggerIds: duePairs.map((p) => p.item.triggerId) }
                    : {}),
                };
              }

              const retryAt = doneMs + PENDING_TRIGGER_RETRY_BACKOFF_MS;
              const latestUserMsAfterWake = events.getLastUserMessageMs();
              for (const { item, rule } of duePairs) {
                const userRepliedMeanwhile =
                  latestUserMsAfterWake !== null && latestUserMsAfterWake >= item.signal.at;
                const nextRetryCount = item.retryCount + 1;
                if (!userRepliedMeanwhile && nextRetryCount <= PENDING_TRIGGER_MAX_RETRIES) {
                  scheduleStore.enqueuePendingTrigger(
                    {
                      ...item,
                      reason: "wake_error",
                      retryCount: nextRetryCount,
                      nextRetryAt: retryAt,
                    },
                    doneMs,
                  );
                } else {
                  scheduleStore.removePendingTrigger(item.triggerId, item.signal.at);
                }
                await perception.appendDebugLog({
                  kind: "trigger_wake_error",
                  triggerId: rule.id,
                  on: rule.on,
                  signalSummary: item.signal.summary,
                  note: rule.note,
                  retryCount: nextRetryCount,
                });
              }
              rescheduleAlarmTimer();
              return { action: "idle" };
            }
          }
        }
      }

      const logicalToday = sleepStatus.nightDate;
      const coverage = await resolveBedtimeCoverage(logicalToday);
      const unsettledPriorNightDate = sleepStatus.inSleepWindow
        ? null
        : findUnsettledNightBefore(logicalToday, coverage);
      const hasUnsettledCurrentNight = sleepStatus.inSleepWindow
        ? hasUnsettledActivityForNight(sleepStatus.nightDate, coverage)
        : false;
      const unreadDoorNotesCount = events.countUnreadDoorNotes();
      const oldestUnreadDoorNoteMs =
        unreadDoorNotesCount > 0 ? events.getOldestUnreadDoorNoteMs() : null;
      const wakeBudgetRemaining = Math.max(0, budgetLimit - scheduleStore.getBudgetUsedToday(today));

      const decision = evaluateHeartbeat({
        nowMs,
        timeZone: config.timezone,
        circadian: circadianCfg,
        doorState: config.door.state,
        lastBedtimeNightDate: coverage.effectiveLast,
        hasUnsettledCurrentNight,
        hasUnsettledPriorNight: unsettledPriorNightDate !== null,
        unsettledPriorNightDate,
        lastInteractionMs: events.getLastInteractionMs(),
        lastWakeMs,
        consecutiveUnansweredWakes,
        unreadDoorNotesCount,
        oldestUnreadDoorNoteMs,
        userUndisturbed: Boolean(config.userStatus?.undisturbed),
        wakeBudgetRemaining,
      });

      // 若存在尚未出勿扰回复的暂缓用户消息，暂缓触发 bedtime 换段，避免把未回消息切进旧会话
      if (decision.action === "sleep_tidy" && !scheduleStore.readDndPending()) {
        let cutoffSeq: number | null | undefined;
        if (decision.cutoffBeforeSleepEnd && typeof decision.sleepEndMs === "number") {
          const row = db
            .query(
              `SELECT MAX(seq) AS max_seq FROM events
               WHERE status IN ('active', 'retracted')
                 AND role IN ('user', 'assistant', 'tool')
                 AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result', 'cinema_relay')
                 AND created_at <= ?`,
            )
            .get(decision.sleepEndMs) as { max_seq: number | null } | null;
          cutoffSeq = row?.max_seq ?? null;
        }
        void enqueueTidy("bedtime", decision.nightDate, cutoffSeq);
        return decision;
      }

      const runCircadianProactiveFallback = async (): Promise<HeartbeatDecision> => {
        if (decision.action === "proactive" && !cinemaActive) {
          const wakeOutcome = await executeWakeTurn(decision.reason, {
            countTowardsUnanswered: true,
          });
          const wakeDoneMs = clock.now();
          recordTodayWake(
            wakeDoneMs,
            decision.reason,
            !wakeOutcome.ok ? "error" : wakeOutcome.silent ? "silent" : "replied",
          );
          if (wakeOutcome.ok && !wakeOutcome.silent) {
            scheduleStore.incrementBudgetUsedToday(localDay(wakeDoneMs, config.timezone));
          }
          return decision;
        }
        return decision.action === "proactive" ? { action: "idle" } : decision;
      };

      const pulseCfg = mergePulseConfig(config.pulse);
      if (pulseCfg.mode === "off") {
        return await runCircadianProactiveFallback();
      }

      // 仅当显式配置了 decision 或 digest 轻量槽位（或测试显式注入）时才进第 2 层；严禁悄悄回落至昂贵 chat 主模型
      const hasExplicitDecision = Boolean(
        hasInjectedDecisionClient ||
          (config.llm?.slots?.decision?.provider?.trim() &&
            config.llm?.slots?.decision?.model?.trim()),
      );
      const hasExplicitDigest = Boolean(
        hasInjectedDigestModel ||
          (config.llm?.slots?.digest?.provider?.trim() &&
            config.llm?.slots?.digest?.model?.trim()),
      );
      const digestDecisionFallback: DecisionClient | undefined =
        hasExplicitDigest && digestModel
          ? new LlmFallbackDecisionClient(digestModel, "digest-fallback")
          : undefined;
      const pulsePrimaryClient: DecisionClient | undefined = hasExplicitDecision
        ? bedtimeDecisionClient
        : digestDecisionFallback;
      const pulseFallbackClient: DecisionClient | undefined =
        hasExplicitDecision && digestDecisionFallback ? digestDecisionFallback : undefined;

      // Spec 06 · 第 1 层确定性硬门禁（0 Token、零磁盘与全表扫描；睡眠窗/冷却/活跃对话等例行拦阻不刷 pulse.jsonl）
      const dndEval = evaluateDnd(scheduleRecord?.schedule, nowMs, config.timezone);
      const lastUserMessageMs = events.getLastUserMessageMs();

      const trySolitudeTrack = async (
        existingSnapshot?: PulseSnapshotInput,
      ): Promise<HeartbeatDecision | null> => {
        const solCfg = pulseCfg.solitude;
        if (!solCfg?.enabled) return null;
        const solitudeBudgetRemaining = Math.max(
          0,
          solCfg.dailyBudget - scheduleStore.getSolitudeBudgetUsedToday(today),
        );
        const solHard = evaluateSolitudeHardGate(
          {
            nowMs,
            inSleepWindow: sleepStatus.inSleepWindow,
            inResidentDnd: dndEval.inDnd,
            doorState: config.door.state,
            cinemaActive,
            proactiveEnabled: circadianCfg.proactiveEnabled,
            solitudeBudgetRemaining,
            lastUserMessageMs,
            lastSolitudeMs,
            lastSolitudeEvalMs,
            lastWakeMs,
            timeZone: config.timezone,
          },
          pulseCfg,
        );
        if (!solHard.allowed) return null;

        const snap =
          existingSnapshot ??
          (await buildPulseSnapshotInput({
            nowMs,
            today,
            inSleepWindow: sleepStatus.inSleepWindow,
            inResidentDnd: dndEval.inDnd,
            cinemaActive,
            proactiveEnabled: circadianCfg.proactiveEnabled,
            wakeBudgetRemaining,
            unreadDoorNotesCount,
          }));
        const solRes = await evaluateSolitudeWakeGate(
          {
            promptsDir,
            decisionClient: pulsePrimaryClient,
            fallbackDecisionClient: pulseFallbackClient,
            pulseConfig: pulseCfg,
          },
          {
            ...snap,
            solitudeBudgetRemaining,
            lastSolitudeMs,
            lastSolitudeEvalMs,
          },
          { signal: shutdownSignal },
        );
        if (solRes.action !== "blocked") {
          lastSolitudeEvalMs = nowMs;
        }
        if (pulseCfg.mode === "shadow") {
          if (solRes.action !== "blocked") {
            await appendPulseLog(dataDir, solRes.logEntry, pulseCfg.logEnabled, logger);
          }
          return null;
        }
        if (solRes.action === "wake") {
          const wakeOutcome = await executeWakeTurn(solRes.wakeReason, {
            countTowardsUnanswered: false,
            updateLastWakeMs: false,
          });
          const wakeDoneMs = clock.now();
          const outcome: "replied" | "silent" | "error" = !wakeOutcome.ok
            ? "error"
            : wakeOutcome.silent
              ? "silent"
              : "replied";
          if (wakeOutcome.ok) {
            lastSolitudeMs = wakeDoneMs;
            scheduleStore.incrementSolitudeBudgetUsedToday(localDay(wakeDoneMs, config.timezone));
          }
          recordTodayWake(wakeDoneMs, solRes.wakeReason, outcome);
          await appendPulseLog(
            dataDir,
            { ...solRes.logEntry, outcome },
            pulseCfg.logEnabled,
            logger,
          );
          return { action: "proactive", reason: solRes.wakeReason };
        }
        if (solRes.action !== "blocked") {
          await appendPulseLog(dataDir, solRes.logEntry, pulseCfg.logEnabled, logger);
        }
        return null;
      };

      const hardGateInput: PulseHardGateInput = {
        nowMs,
        doorState: config.door.state,
        unreadDoorNotesCount,
        inSleepWindow: sleepStatus.inSleepWindow,
        inResidentDnd: dndEval.inDnd,
        userUndisturbed: Boolean(config.userStatus?.undisturbed),
        cinemaActive,
        proactiveEnabled: circadianCfg.proactiveEnabled,
        wakeBudgetRemaining,
        consecutiveUnansweredWakes,
        lastUserMessageMs,
        lastWakeMs,
        lastPulseEvalMs,
      };
      const preHard = evaluatePulseHardGate(hardGateInput, pulseCfg);
      if (!preHard.allowed) {
        const solDecision = await trySolitudeTrack();
        if (solDecision) return solDecision;
        return pulseCfg.mode === "shadow" ? await runCircadianProactiveFallback() : { action: "idle" };
      }

      // Spec 06 · 第 2 层周期脉冲门控（shadow 仅打分落日志不接管，active 正式接管并在异常时平滑退回保底心跳）
      const snapshotInput = await buildPulseSnapshotInput({
        nowMs,
        today,
        inSleepWindow: sleepStatus.inSleepWindow,
        inResidentDnd: dndEval.inDnd,
        cinemaActive,
        proactiveEnabled: circadianCfg.proactiveEnabled,
        wakeBudgetRemaining,
        unreadDoorNotesCount,
      });
      const pulseRes = await evaluatePulseWakeGate(
        {
          promptsDir,
          decisionClient: pulsePrimaryClient,
          fallbackDecisionClient: pulseFallbackClient,
          pulseConfig: pulseCfg,
        },
        snapshotInput,
        { signal: shutdownSignal },
      );
      if (pulseRes.action !== "blocked") {
        lastPulseEvalMs = nowMs;
      }

      if (pulseCfg.mode === "shadow") {
        if (pulseRes.action === "fallback") {
          const rawReason = pulseRes.fallbackReason ?? "";
          const code = rawReason.startsWith("decision_unconfigured")
            ? "DECISION_UNCONFIGURED"
            : /timeout|abort/i.test(rawReason)
              ? "TIMEOUT"
              : rawReason.startsWith("decision_error")
                ? "DECISION_ERROR"
                : "PULSE_FALLBACK";
          logger.warn("pulse", "pulse.gate_fallback", "脉冲唤醒门控降级（shadow 模式）", {
            code,
            meta: {
              mode: "shadow",
              reasonCode: code,
              ...(rawReason ? { error: sanitizeLogError(rawReason, dataDir) } : {}),
            },
          });
        }
        if (pulseRes.action !== "blocked") {
          await appendPulseLog(dataDir, pulseRes.logEntry, pulseCfg.logEnabled, logger);
        }
        await trySolitudeTrack(snapshotInput);
        return await runCircadianProactiveFallback();
      }

      // pulseCfg.mode === "active"
      if (pulseRes.action === "wake") {
        const wakeOutcome = await executeWakeTurn(pulseRes.wakeReason, {
          countTowardsUnanswered: true,
        });
        const wakeDoneMs = clock.now();
        const outcome: "replied" | "silent" | "error" = !wakeOutcome.ok
          ? "error"
          : wakeOutcome.silent
            ? "silent"
            : "replied";
        if (wakeOutcome.ok && !wakeOutcome.silent) {
          scheduleStore.incrementBudgetUsedToday(localDay(wakeDoneMs, config.timezone));
        }
        recordTodayWake(wakeDoneMs, pulseRes.wakeReason, outcome);
        await appendPulseLog(
          dataDir,
          { ...pulseRes.logEntry, outcome },
          pulseCfg.logEnabled,
          logger,
        );
        return { action: "proactive", reason: pulseRes.wakeReason };
      }

      if (pulseRes.action === "fallback") {
        const rawReason = pulseRes.fallbackReason ?? "";
        const code = rawReason.startsWith("decision_unconfigured")
          ? "DECISION_UNCONFIGURED"
          : /timeout|abort/i.test(rawReason)
            ? "TIMEOUT"
            : rawReason.startsWith("decision_error")
              ? "DECISION_ERROR"
              : "PULSE_FALLBACK";
        logger.warn("pulse", "pulse.gate_fallback", "脉冲唤醒门控降级，回退作息主动判定", {
          code,
          meta: {
            mode: "active",
            reasonCode: code,
            ...(rawReason ? { error: sanitizeLogError(rawReason, dataDir) } : {}),
          },
        });
        await appendPulseLog(dataDir, pulseRes.logEntry, pulseCfg.logEnabled, logger);
        return await runCircadianProactiveFallback();
      }

      if (pulseRes.action !== "blocked") {
        await appendPulseLog(dataDir, pulseRes.logEntry, pulseCfg.logEnabled, logger);
      }
      const solDecision = await trySolitudeTrack(snapshotInput);
      if (solDecision) return solDecision;
      return { action: "idle" };
    } finally {
      heartbeatInFlight = false;
      if (scheduleStore.readPendingTriggers(clock.now()).length > 0) {
        rescheduleAlarmTimer();
      }
    }
  };

  let cinemaRelayInFlight = false;
  let cinemaWakeInFlight = false;
  let lastCinemaProactiveWakeMs = 0;
  let cinemaSilentDebounceUntilMs = 0;
  let consecutiveSilentCinemaWakes = 0;
  let cinemaProactiveErrorBackoffUntilMs = 0;
  let lastEvaluatedCinemaRelayWatermark = 0;
  let consecutiveUnansweredCinemaWakes = 0;
  let lastCinemaSessionIdForWake: string | null = cinema.getActiveSession()?.id ?? null;
  let lastCinemaBlockLogKey = "";

  const onCinemaSessionChanged = (session: { id: string } | null) => {
    const nextId = session?.id ?? null;
    if (nextId !== lastCinemaSessionIdForWake) {
      lastCinemaSessionIdForWake = nextId;
      consecutiveUnansweredCinemaWakes = 0;
      consecutiveSilentCinemaWakes = 0;
      lastCinemaProactiveWakeMs = 0;
      cinemaSilentDebounceUntilMs = 0;
      cinemaProactiveErrorBackoffUntilMs = 0;
      lastEvaluatedCinemaRelayWatermark = 0;
      lastCinemaBlockLogKey = "";
    }
  };

  /**
   * 观影伴看双层巡检：
   * - 第 1 层（静默防溢出接力）：探查 cowatch /health 队列水位，达阈值时静默拉取并暂存纯文字时间轴；
   * - 第 2 层（可选主动搭话）：开启 proactiveCommentEnabled 且满足冷却/门状态/勿扰/睡眠窗/未回上限时触发 wake 轮；
   *   若上次收拢因冷却或忙碌被拦下，在后续巡检中仍有未评估的积压前情（watermark > lastEvaluated）时会自动补评一次；
   *   仅在真正开口落盘后按水位线确认消费接力缓冲，若模型输出 [SILENT] 则记水位与完整冷却，若瞬时报错仅做 60s 短退避。
   */
  const tickCinemaRelay = async (): Promise<CinemaRelayTickResult> => {
    if (isStopped() || cinemaRelayInFlight || isMemoryMcpActive()) {
      return { relay: { action: "idle" }, proactiveWake: "none" };
    }
    cinemaRelayInFlight = true;
    try {
      const relayStartMs = clock.now();
      const harvested = await cinema.harvestRelayIfNeeded();
      if (harvested.action === "harvested") {
        telemetry?.recordRuntimeEvent({
          category: "job",
          name: "cinema_relay",
          status: "ok",
          durationMs: Math.max(0, clock.now() - relayStartMs),
          metrics: {
            trigger: "poll",
            processedCount: 1,
            writtenCount: 1,
          },
        });
      }
      const relayStats = cinema.getRelayStats();
      const hasPendingUnseenBacklog =
        harvested.action === "below_threshold" &&
        !harvested.isPaused &&
        relayStats.segmentsCount > 0 &&
        relayStats.watermarkSeq > lastEvaluatedCinemaRelayWatermark;

      if (harvested.action !== "harvested" && !hasPendingUnseenBacklog) {
        return { relay: harvested, proactiveWake: "none" };
      }

      const cinemaCfg = mergeCinemaConfig(config.cinema);
      if (!cinemaCfg.proactiveCommentEnabled) {
        return { relay: harvested, proactiveWake: "disabled" };
      }

      if (harvested.isPaused) {
        return { relay: harvested, proactiveWake: "blocked", blockReason: "video_paused" };
      }

      const targetWatermarkSeq = harvested.watermarkSeq ?? relayStats.watermarkSeq;
      const nowMs = clock.now();
      const active = cinema.getActiveSession();
      if (isCinemaSoloSession(active)) {
        return { relay: harvested, proactiveWake: "blocked", blockReason: "solo_mode" };
      }
      const circadianCfg = mergeCircadianConfig(config.circadian);
      const sleepStatus = getSleepWindowStatus(nowMs, config.timezone, circadianCfg);
      const dndEval = evaluateDnd(scheduleStore.readRecord()?.schedule, nowMs, config.timezone);
      const lastUserMs = events.getLastUserMessageMs();
      const cooldownMs = cinemaCfg.proactiveCooldownMin * 60_000;

      let blockReason: string | null = null;
      if (cinemaWakeInFlight || heartbeatInFlight || perceptionWakeInFlight) {
        blockReason = "wake_in_flight";
      } else if (!active || active.status !== "active") {
        blockReason = "session_not_active";
      } else if (config.door.state !== "open") {
        blockReason = `door_${config.door.state}`;
      } else if (config.userStatus?.undisturbed) {
        blockReason = "user_undisturbed";
      } else if (sleepStatus.inSleepWindow) {
        blockReason = "in_sleep_window";
      } else if (dndEval.inDnd) {
        blockReason = "in_resident_dnd";
      } else if (consecutiveUnansweredCinemaWakes >= 1) {
        blockReason = "unanswered_cap";
      } else if (lastUserMs !== null && nowMs - lastUserMs < cooldownMs) {
        blockReason = "recent_user_message";
      } else if (cinemaProactiveErrorBackoffUntilMs > nowMs) {
        blockReason = "error_backoff";
      } else if (cinemaSilentDebounceUntilMs > nowMs) {
        blockReason = "silent_debounce";
      } else if (lastCinemaProactiveWakeMs > 0 && nowMs - lastCinemaProactiveWakeMs < cooldownMs) {
        blockReason = "cooldown";
      }

      if (blockReason) {
        const blockLogKey = `${active?.id ?? "-"}:${blockReason}:${targetWatermarkSeq}`;
        if (blockLogKey !== lastCinemaBlockLogKey) {
          lastCinemaBlockLogKey = blockLogKey;
          logger.info("cinema", "cinema.proactive_wake_blocked", "观影伴看主动搭话已被拦截", {
            code: blockReason,
            meta: {
              blockReason,
              relaySegments: relayStats.segmentsCount,
              unanswered: consecutiveUnansweredCinemaWakes,
            },
          });
        }
        return { relay: harvested, proactiveWake: "blocked", blockReason };
      }
      lastCinemaBlockLogKey = "";

      cinemaWakeInFlight = true;
      try {
        const userMessageSeqBeforeWake = userMessageSeq;
        const sessionIdBeforeWake = active?.id ?? null;
        const title = harvested.title || active?.title || "一起看视频";
        const progPart = harvested.progress ? `（进度：${harvested.progress}）` : "";
        const wakeReason = `一起看《${title}》${progPart}，对方暂未发言，刚攒满一段新画面与台词`;
        const wakeOutcome = await executeWakeTurn(wakeReason, {
          countTowardsUnanswered: false,
        });
        const sameSession = lastCinemaSessionIdForWake === sessionIdBeforeWake;
        if (wakeOutcome.replied) {
          if (sameSession) {
            lastCinemaProactiveWakeMs = clock.now();
            consecutiveSilentCinemaWakes = 0;
            cinemaSilentDebounceUntilMs = 0;
            cinemaProactiveErrorBackoffUntilMs = 0;
            lastEvaluatedCinemaRelayWatermark = Math.max(
              lastEvaluatedCinemaRelayWatermark,
              targetWatermarkSeq,
            );
            if (userMessageSeq === userMessageSeqBeforeWake) {
              consecutiveUnansweredCinemaWakes += 1;
            }
            if (targetWatermarkSeq > 0) {
              await cinema.acknowledgeRelayUpTo(targetWatermarkSeq);
            }
          }
          return { relay: harvested, proactiveWake: "replied" };
        }
        if (wakeOutcome.ok && wakeOutcome.silent) {
          if (sameSession) {
            // 连续主动选择沉默时采用阶梯退避：首轮 90s 轻量防抖，连续第 2 次起退回完整 proactiveCooldownMin，避免短时间反复空唤醒
            consecutiveSilentCinemaWakes += 1;
            const silentDebounceMs =
              consecutiveSilentCinemaWakes === 1 ? Math.min(90_000, cooldownMs) : cooldownMs;
            cinemaSilentDebounceUntilMs = clock.now() + silentDebounceMs;
            cinemaProactiveErrorBackoffUntilMs = 0;
            lastEvaluatedCinemaRelayWatermark = Math.max(
              lastEvaluatedCinemaRelayWatermark,
              targetWatermarkSeq,
            );
          }
          return { relay: harvested, proactiveWake: "silent" };
        }
        // 瞬时模型/网络报错仅做 60s 短退避，不吃满完整 proactiveCooldownMin 且保留水位供退避后补评
        if (sameSession) {
          cinemaProactiveErrorBackoffUntilMs = clock.now() + Math.min(60_000, cooldownMs);
        }
        return { relay: harvested, proactiveWake: "error" };
      } finally {
        cinemaWakeInFlight = false;
      }
    } finally {
      cinemaRelayInFlight = false;
    }
  };

  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let alarmTimer: ReturnType<typeof setTimeout> | null = null;
  let cinemaRelayTimer: ReturnType<typeof setInterval> | null = null;

  const rescheduleCinemaRelayTimer = (): void => {
    if (cinemaRelayTimer !== null) {
      clearInterval(cinemaRelayTimer);
      cinemaRelayTimer = null;
    }
    if (isStopped() || startHeartbeatTimer === false || isMemoryMcpActive()) return;
    const cinemaCfg = mergeCinemaConfig(config.cinema);
    if (!cinemaCfg.relayEnabled) return;
    const intervalMs = Math.max(5_000, cinemaCfg.relayPollIntervalSec * 1000);
    cinemaRelayTimer = setInterval(() => {
      if (!cinema.getActiveSession()) return;
      void tickCinemaRelay().catch((err) => {
        const s = sanitizeLogError(err, dataDir);
        logger.error("cinema", "cinema.relay_tick_failed", "观影伴看接力巡检异常", {
          code: s.code ?? s.name,
          meta: { error: s },
        });
      });
    }, intervalMs);
    cinemaRelayTimer.unref?.();
  };

  const rescheduleAlarmTimer = (): void => {
    if (alarmTimer !== null) {
      clearTimeout(alarmTimer);
      alarmTimer = null;
    }
    if (isStopped() || startHeartbeatTimer === false || isMemoryMcpActive()) return;
    const nowMs = clock.now();
    const cCfg = mergeCircadianConfig(config.circadian);
    const sleepSt = getSleepWindowStatus(nowMs, config.timezone, cCfg);
    const sleepEndMs = sleepSt.inSleepWindow
      ? getSleepWindowEndMs(nowMs, config.timezone, cCfg)
      : null;
    const delayMs = computeNextScheduleDelayMs(
      scheduleStore.readRecord(),
      scheduleStore.readFiredKeys(nowMs),
      scheduleStore.readDndPending(),
      nowMs,
      config.timezone,
      {
        pendingTriggers: scheduleStore.readPendingTriggers(nowMs),
        pendingNotifications: scheduleStore.readPendingNotifications(nowMs),
        inSleepWindow: sleepSt.inSleepWindow,
        sleepEndsAtMs: sleepEndMs,
        userUndisturbed: Boolean(config.userStatus?.undisturbed),
        proactiveEnabled: cCfg.proactiveEnabled,
      },
    );
    if (delayMs === null) return;
    // 若当前正有唤醒或心跳在执行，兜底定时器放宽至 15s（完成后会由 finally 立即重排），杜绝 1s 空转轮询
    const minWaitMs = perceptionWakeInFlight || heartbeatInFlight ? 15_000 : 1_000;
    // 最长每小时重算一次，避开 setTimeout 溢出与夏令时偏移；+500ms 保证触发时已跨过目标时刻
    const waitMs = Math.min(Math.max(minWaitMs, alarmBackoffMinMs, delayMs + 500), 60 * 60_000);
    alarmTimer = setTimeout(() => {
      alarmTimer = null;
      void tickHeartbeat()
        .catch((err) => {
          const s = sanitizeLogError(err, dataDir);
          logger.error("mood", "mood.schedule_tick_failed", "自主日程定时器执行异常", {
            code: s.code ?? s.name,
            meta: { error: s },
          });
        })
        .finally(() => {
          rescheduleAlarmTimer();
        });
    }, waitMs);
  };
  const onScheduleUpdated = () => {
    emitResidentDndIfChanged();
    rescheduleAlarmTimer();
  };
  const onForegroundSubscribed = (): void => {
    if (scheduleStore.readPendingNotifications(clock.now()).length > 0) {
      scheduleStore.clearPendingNotifications();
      rescheduleAlarmTimer();
    }
  };
  const onPerceptionTimezoneChanged = async (newTz: string): Promise<void> => {
    if (isStopped() || config.timezone === newTz) return;
    config.timezone = newTz;
    await saveConfig(dataDir, config);
    rescheduleAlarmTimer();
  };

  const rescheduleHeartbeatTimer = (): void => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (isDeparted()) {
      if (alarmTimer !== null) {
        clearTimeout(alarmTimer);
        alarmTimer = null;
      }
      if (cinemaRelayTimer !== null) {
        clearInterval(cinemaRelayTimer);
        cinemaRelayTimer = null;
      }
      perception.reconfigureTimers({ enableTimers: false });
      return;
    }
    rescheduleAlarmTimer();
    rescheduleCinemaRelayTimer();
    perception.reconfigureTimers({
      enableTimers: startHeartbeatTimer !== false && !isMemoryMcpActive(),
    });
    if (isStopped() || startHeartbeatTimer === false || isMemoryMcpActive()) return;
    const baseIntervalMin =
      config.circadian?.heartbeatIntervalMin ?? DEFAULT_CIRCADIAN_CONFIG.heartbeatIntervalMin;
    const pulseCfg = mergePulseConfig(config.pulse);
    const intervalMin =
      pulseCfg.mode !== "off" ? Math.min(baseIntervalMin, pulseCfg.intervalMin) : baseIntervalMin;
    const intervalMs = Math.max(60_000, intervalMin * 60_000);
    heartbeatTimer = setInterval(() => {
      void tickHeartbeat().catch((err) => {
        const s = sanitizeLogError(err, dataDir);
        logger.error("mood", "mood.heartbeat_tick_failed", "作息心跳定时器执行异常", {
          code: s.code ?? s.name,
          meta: { error: s },
        });
      });
    }, intervalMs);
  };
  const onDeparted = () => {
    scheduleStore.clearPendingNotifications();
    scheduleStore.prunePendingTriggers(clock.now(), () => false);
    if (reading.getActiveSession()) {
      reading.end();
    }
    if (cinema.getActiveSession()) {
      void cinema.stopManagedBridge({ shutdown: true }).catch(() => {});
    }
    rescheduleHeartbeatTimer();
  };

  const onUserMessagePersisted = (): void => {
    userMessageSeq += 1;
    consecutiveUnansweredWakes = 0;
    consecutiveUnansweredCinemaWakes = 0;
    consecutiveSilentCinemaWakes = 0;
    cinemaSilentDebounceUntilMs = 0;
    lastProactiveUnanswered = false;
    const msgNow = clock.now();
    scheduleStore.clearPendingNotifications();
    scheduleStore.prunePendingTriggers(msgNow, (item) => item.signal.at > msgNow);
    void perception.notifyUserActive("chat").catch(() => {});
    rescheduleAlarmTimer();
  };

  const onUserStatusUpdated = (): void => {
    alarmBackoffMinMs = 0;
    rescheduleAlarmTimer();
  };

  const onDndMessageDeferred = (eventId: string): void => {
    scheduleStore.recordDndDeferredMessage(eventId, clock.now());
    rescheduleAlarmTimer();
  };

  const syncBedtimeNightDate = (): void => {
    lastBedtimeNightDate = events.getBedtimeNightDate();
  };

  const recoverCinemaAfterMcpExit = (): void => {
    if (cinema.getActiveSession()) {
      void trackBackground(
        cinema.recoverOnBoot(shutdownSignal).catch((err) => {
          const s = sanitizeLogError(err, dataDir);
          logger.error("cinema", "cinema.recovery_failed", "退出 MCP 出差模式后恢复伴看会话失败", {
            code: s.code ?? s.name,
            meta: { error: s },
          });
        }),
      );
    }
  };

  const startBootTasks = async (): Promise<void> => {
    await ensureCoolingOffFresh();
    // 启动阶段异步检查 24h 派生统计兜底清理（不阻塞主服务就绪）
    if (telemetry) {
      queueMicrotask(() => {
        if (!isStopped()) telemetry.pruneIfNeeded();
      });
    }
    rescheduleHeartbeatTimer();

    // 启动时若库里仍有未结束的活跃伴看会话，异步自动拉起/重连本地采集服务（不阻塞 HTTP 启动，出差模式与告别态跳过）
    if (!isMemoryMcpActive() && !isDeparted() && cinema.getActiveSession()) {
      void trackBackground(
        cinema.recoverOnBoot(shutdownSignal).catch((err) => {
          const s = sanitizeLogError(err, dataDir);
          logger.error("cinema", "cinema.boot_recovery_failed", "启动恢复未结束伴看会话失败", {
            code: s.code ?? s.name,
            meta: { error: s },
          });
        }),
      );
    }

    // 若此前因关机错过了睡眠窗 bedtime，白天开机时按真实未结算日期异步补跑（不阻塞前台第一轮对话，也不对空日子误跑；出差模式与告别态暂停）
    if (catchUpMissedBedtime !== false && !isMemoryMcpActive() && !isDeparted()) {
      const sleepStatus = getSleepWindowStatus(clock.now(), config.timezone, config.circadian);
      if (!sleepStatus.inSleepWindow) {
        const logicalToday = sleepStatus.nightDate;
        const coverage = await resolveBedtimeCoverage(logicalToday);
        const missedNight = findUnsettledNightBefore(logicalToday, coverage);
        if (missedNight !== null) {
          void enqueueTidy("bedtime", missedNight);
        }
      }
    }
  };

  const triggerReflect = (scope: ReflectScope, targetDay?: string): Promise<ReflectTaskOutcome> =>
    tidyMutex.runExclusive(() =>
      evaluateAndRunReflect(
        {
          db,
          dataDir,
          promptsDir,
          clock,
          memoryIndex,
          memoryTools,
          chatModel: tidyModel,
          decisionClient,
          embedding: embeddingClient,
          getConfig: () => config,
          logger,
        },
        { scope, targetDay },
      ),
    );

  const waitForIdle = async (timeoutMs?: number): Promise<boolean> => {
    const drain = (async () => {
      while (pendingPromises.size > 0) {
        await Promise.allSettled(Array.from(pendingPromises));
      }
      const activeEngine = getEngine();
      if (activeEngine) {
        await activeEngine.waitForTurnIdle();
        await activeEngine.waitForPendingDigests();
      }
      return true;
    })();
    if (timeoutMs === undefined || timeoutMs <= 0) {
      return drain;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });
    const finished = await Promise.race([drain, timedOut]);
    if (timer !== null) clearTimeout(timer);
    return finished;
  };

  const stopTimers = (): void => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (alarmTimer !== null) {
      clearTimeout(alarmTimer);
      alarmTimer = null;
    }
    if (cinemaRelayTimer !== null) {
      clearInterval(cinemaRelayTimer);
      cinemaRelayTimer = null;
    }
  };

  return {
    runSyncDailyWrapup,
    enqueueTidy,
    triggerReflect,
    triggerBackup,
    triggerMediaCleanup,
    tickHeartbeat,
    tickCinemaRelay,
    rescheduleHeartbeatTimer,
    rescheduleAlarmTimer,
    ensureCoolingOffFresh,
    onScheduleUpdated,
    onForegroundSubscribed,
    onPerceptionSignals,
    onPerceptionTimezoneChanged,
    onCinemaSessionChanged,
    onDeparted,
    onUserMessagePersisted,
    onUserStatusUpdated,
    onDndMessageDeferred,
    syncBedtimeNightDate,
    recoverCinemaAfterMcpExit,
    startBootTasks,
    getLastCloudBackupRun: () => lastCloudBackupRun,
    setLastCloudBackupRun: (run) => {
      lastCloudBackupRun = run;
    },
    waitForIdle,
    stopTimers,
  };
}
