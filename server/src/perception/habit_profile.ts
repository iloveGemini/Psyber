/**
 * Spec 14 §6：0-Token 本地作息与互动节律基线（User Habit Profile）。
 *
 * 严格隐私与设计边界（NG-6）：
 * - 强绑定 `perception.enabled && perception.habit.enabled`（默认关闭）；关闭时不计算、不落盘、不注入；
 * - 仅读取 `events` 与 `perception_events` 的时间戳/类型，绝不读取消息正文、窗口标题或载荷详情；
 * - 双窗口分桶：`workday` 默认回溯 21 天（样本 >= 7 天）、`offday` 默认回溯 56 天（样本 >= 5 天）；
 * - 防自我强化偏差：统计 `peakChatWindows` 与 `activeStartMin` 时，排除 Psyber 主动唤醒（`kind IN ('wake', 'wake_trigger')`）后 30 分钟内的用户首条回复；
 * - 稳健统计与拒拟合闸门：本地 04:00 逻辑日界 + 中位数/IQR，跨度 > 180 分钟置 null；
 * - 纯客观中性措辞，绝不默认用户在上班。
 */
import type { Database } from "bun:sqlite";
import { localDateTime } from "../core/clock.ts";
import { ulid } from "../core/ulid.ts";
import { isAmbientWorkday, type CalendarOverrideMap } from "./ambient.ts";
import type {
  DeskAppCategory,
  HabitBucketKey,
  HabitBucketStats,
  HabitConfidence,
  HabitDataBasis,
  HabitPeakWindow,
  HabitProfileSummary,
  HabitTimeRange,
  PerceptionSignalEvent,
  PerceptionSnapshot,
} from "./types.ts";

export const CURSOR_HABIT_PROFILE = "perception:habit_profile";
export const CURSOR_HABIT_STATE = "perception:habit_state";
export const CURSOR_HABIT_CLEARED_AT = "perception:habit_cleared_at";

/** 本地 04:00 作为跨零点活跃的逻辑日界 */
export const HABIT_LOGICAL_DAY_BOUNDARY_MIN = 4 * 60;
export const HABIT_WORKDAY_MIN_SAMPLES = 7;
export const HABIT_OFFDAY_MIN_SAMPLES = 5;
/** 主动唤醒后 30 分钟内的首条用户回复排除在 peakChatWindows 与 activeStartMin 之外 */
export const HABIT_WAKE_BIAS_WINDOW_MS = 30 * 60_000;
/** IQR 跨度超过 180 分钟则拒拟合置 null */
export const HABIT_MAX_IQR_MIN = 180;
/** 默认晚于 activeEndMin[1] 至少 60 分钟判定为 late_up */
export const HABIT_DEFAULT_LATE_UP_MIN = 60;
/** 晚睡触发与观察要求近 15 分钟内存在真实活跃 */
export const HABIT_LATE_UP_ACTIVE_RECENT_MS = 15 * 60_000;
/** 默认静默满 180 分钟判定为 unusually_quiet */
export const HABIT_DEFAULT_UNUSUALLY_QUIET_MIN = 180;
/** 跨时区变化后 48 小时内暂停 unusually_quiet 评估 */
export const HABIT_TZ_CHANGE_PAUSE_MS = 48 * 3600_000;
/** 长时间处于 out/transit（>= 4 小时且快照新鲜）暂停 unusually_quiet 评估 */
export const HABIT_EXTENDED_OUT_PAUSE_MS = 4 * 3600_000;
const HABIT_PLACE_STALE_MS = 48 * 3600_000;
const HABIT_DESK_ACTIVE_TYPES = new Set(["desk.unlocked", "desk.active_streak", "desk.call_started"]);

export interface HabitTriggerState {
  lastLateUpLogicalDay: string | null;
  lastLateUpMinutesEmitted: number | null;
  lastFirstActiveLogicalDay: string | null;
  lastUnusuallyQuietLogicalDay: string | null;
  lastUnusuallyQuietWindowKey: string | null;
  lastUnusuallyQuietMinutesEmitted: number | null;
}

export const EMPTY_HABIT_TRIGGER_STATE: HabitTriggerState = {
  lastLateUpLogicalDay: null,
  lastLateUpMinutesEmitted: null,
  lastFirstActiveLogicalDay: null,
  lastUnusuallyQuietLogicalDay: null,
  lastUnusuallyQuietWindowKey: null,
  lastUnusuallyQuietMinutesEmitted: null,
};

function addCalendarDays(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

/** 将 Unix 毫秒时间戳转换为相对本地 04:00 逻辑日界的 (logicalDay, logicalMin[0..1439]) */
export function toLogicalDayAndMin(
  tsMs: number,
  timeZone: string,
): { logicalDay: string; logicalMin: number } {
  const dtStr = localDateTime(tsMs, timeZone); // YYYY-MM-DD HH:mm
  const dayStr = dtStr.slice(0, 10);
  const hh = Number(dtStr.slice(11, 13)) || 0;
  const mm = Number(dtStr.slice(14, 16)) || 0;
  const clockMin = hh * 60 + mm;
  if (clockMin < HABIT_LOGICAL_DAY_BOUNDARY_MIN) {
    return {
      logicalDay: addCalendarDays(dayStr, -1),
      logicalMin: clockMin + 1440 - HABIT_LOGICAL_DAY_BOUNDARY_MIN,
    };
  }
  return {
    logicalDay: dayStr,
    logicalMin: clockMin - HABIT_LOGICAL_DAY_BOUNDARY_MIN,
  };
}

/** 将逻辑分钟（0 = 04:00, 1200 = 次日 00:00）格式化为 HH:mm */
export function formatLogicalMin(logicalMin: number): string {
  const normalized = ((Math.round(logicalMin) % 1440) + 1440) % 1440;
  const clockMin = (normalized + HABIT_LOGICAL_DAY_BOUNDARY_MIN) % 1440;
  const hh = Math.floor(clockMin / 60);
  const mm = clockMin % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  const frac = idx - lo;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * frac;
}

function computeTimeRange(values: number[]): HabitTimeRange | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const p25 = Math.round(percentile(sorted, 0.25));
  const med = Math.round(percentile(sorted, 0.5));
  const p75 = Math.round(percentile(sorted, 0.75));
  const iqr = p75 - p25;
  if (iqr > HABIT_MAX_IQR_MIN) return null;
  return {
    p25Min: p25,
    medianMin: med,
    p75Min: p75,
    iqrMin: iqr,
    rangeLabel: [formatLogicalMin(p25), formatLogicalMin(p75)],
  };
}

function computePeakChatWindows(
  dayChatHours: Map<string, Set<number>>,
  sampleDays: number,
): HabitPeakWindow[] {
  if (sampleDays <= 0) return [];
  const minHits = Math.max(3, Math.ceil(sampleDays * 0.4));
  const hourHits = new Array<number>(24).fill(0);
  for (const hours of dayChatHours.values()) {
    for (const h of hours) {
      if (h >= 0 && h < 24) hourHits[h] = (hourHits[h] ?? 0) + 1;
    }
  }

  const windows: HabitPeakWindow[] = [];
  let runStart = -1;
  const flush = (endHourExclusive: number) => {
    if (runStart < 0) return;
    // 过长连续段按 3 小时切分，保持窗口有辨识度
    let cur = runStart;
    while (cur < endHourExclusive) {
      const segEnd = Math.min(endHourExclusive, cur + 3);
      let segHits = 0;
      for (let h = cur; h < segEnd; h++) segHits += hourHits[h] ?? 0;
      const avgRatio = Math.min(1, Number((segHits / ((segEnd - cur) * sampleDays)).toFixed(2)));
      const startLogicalMin = cur * 60;
      const endLogicalMin = segEnd * 60;
      windows.push({
        startLogicalMin,
        endLogicalMin,
        label: `${formatLogicalMin(startLogicalMin)}–${formatLogicalMin(endLogicalMin)}`,
        hitRatio: avgRatio,
      });
      cur = segEnd;
    }
    runStart = -1;
  };

  for (let h = 0; h < 24; h++) {
    if ((hourHits[h] ?? 0) >= minHits) {
      if (runStart < 0) runStart = h;
    } else {
      flush(h);
    }
  }
  flush(24);

  // 优先保留命中率最高的最多 3 个窗口，再按时间顺序排列
  return windows
    .sort((a, b) => b.hitRatio - a.hitRatio || a.startLogicalMin - b.startLogicalMin)
    .slice(0, 3)
    .sort((a, b) => a.startLogicalMin - b.startLogicalMin);
}

export interface ComputeHabitProfileParams {
  db: Database;
  nowMs: number;
  timeZone: string;
  region: "CN" | "NONE";
  calendarOverrides?: CalendarOverrideMap;
  workdayWindowDays: number;
  offdayWindowDays: number;
  /** 可选清除水位线（Unix ms）：仅统计严格晚于该时刻的新时间戳，防止一键清除后旧数据立即重生 */
  minEventCreatedAtMs?: number | null;
}

interface DayAccumulator {
  /** 允许计入 activeStartMin 的活跃逻辑分钟（桌面活跃 + 排除主动唤醒 30m 首回后的用户消息） */
  startEligibleMins: number[];
  /** 所有活跃逻辑分钟（用于 activeEndMin） */
  allActiveMins: number[];
  /** 排除主动唤醒 30m 首回后的用户聊天逻辑小时（0..23，用于 peakChatWindows） */
  chatLogicalHours: Set<number>;
}

/**
 * 纯本地 0-token 计算工作日/休息日双窗口作息与互动节律基线。
 * 绝不读取 `events.content` / `perception_events.payload` 正文。
 */
export function computeHabitProfile(params: ComputeHabitProfileParams): HabitProfileSummary {
  const workdayWindowDays = Math.max(14, Math.min(45, Math.floor(params.workdayWindowDays)));
  const offdayWindowDays = Math.max(28, Math.min(90, Math.floor(params.offdayWindowDays)));
  const maxLookbackDays = Math.max(workdayWindowDays, offdayWindowDays) + 2;
  const sinceMs = params.nowMs - maxLookbackDays * 86_400_000;
  const effectiveSinceMs =
    typeof params.minEventCreatedAtMs === "number" && Number.isFinite(params.minEventCreatedAtMs)
      ? Math.max(sinceMs, Math.floor(params.minEventCreatedAtMs) + 1)
      : sinceMs;

  const { logicalDay: todayLogicalDay } = toLogicalDayAndMin(params.nowMs, params.timeZone);
  const workdayCutoffDay = addCalendarDays(todayLogicalDay, -workdayWindowDays);
  const offdayCutoffDay = addCalendarDays(todayLogicalDay, -offdayWindowDays);

  // 1) 仅读取 events 的 role / kind / created_at（SQL 内仅比对 '[SILENT]' 哨兵以排除静默唤醒，绝不向 JS 返回正文）
  const eventRows = params.db
    .query(
      `SELECT role, kind, created_at
       FROM events
       WHERE status = 'active'
         AND created_at >= ?
         AND created_at <= ?
         AND (
           (role = 'user' AND kind IN ('chat', 'door_note'))
           OR (role = 'assistant' AND kind = 'wake' AND content != '[SILENT]')
         )
       ORDER BY created_at ASC`,
    )
    .all(effectiveSinceMs, params.nowMs) as Array<{ role: string; kind: string; created_at: number }>;

  // 2) 仅读取 perception_events(domain='desk') 的 event_type / created_at（绝不读 summary/payload）
  const deskRows = params.db
    .query(
      `SELECT event_type, created_at
       FROM perception_events
       WHERE domain = 'desk'
         AND created_at >= ?
         AND created_at <= ?
       ORDER BY created_at ASC`,
    )
    .all(effectiveSinceMs, params.nowMs) as Array<{ event_type: string; created_at: number }>;

  const dayMap = new Map<string, DayAccumulator>();
  const ensureDay = (day: string): DayAccumulator => {
    let acc = dayMap.get(day);
    if (!acc) {
      acc = { startEligibleMins: [], allActiveMins: [], chatLogicalHours: new Set() };
      dayMap.set(day, acc);
    }
    return acc;
  };

  // 防自我强化偏差：仅将用户真实可见的主动唤醒（非 [SILENT]）计作起点，排除其后 30 分钟内的用户首条回复
  let lastWakeMs: number | null = null;
  let excludedFirstReplyForWake = false;

  for (const row of eventRows) {
    if (row.role === "assistant" && row.kind === "wake") {
      lastWakeMs = row.created_at;
      excludedFirstReplyForWake = false;
      continue;
    }
    if (row.role === "user" && (row.kind === "chat" || row.kind === "door_note")) {
      const { logicalDay, logicalMin } = toLogicalDayAndMin(row.created_at, params.timeZone);
      // 排除尚未结束的当前逻辑日，避免当天残缺数据拉偏历史基线
      if (logicalDay >= todayLogicalDay) continue;

      const isWakeInducedFirstReply =
        lastWakeMs !== null &&
        !excludedFirstReplyForWake &&
        row.created_at >= lastWakeMs &&
        row.created_at - lastWakeMs <= HABIT_WAKE_BIAS_WINDOW_MS;
      if (isWakeInducedFirstReply) {
        excludedFirstReplyForWake = true;
      }

      const acc = ensureDay(logicalDay);
      acc.allActiveMins.push(logicalMin);
      if (!isWakeInducedFirstReply) {
        acc.startEligibleMins.push(logicalMin);
        acc.chatLogicalHours.add(Math.floor(logicalMin / 60));
      }
    }
  }

  let hasDeskSignal = false;
  for (const row of deskRows) {
    if (!HABIT_DESK_ACTIVE_TYPES.has(row.event_type)) continue;
    const { logicalDay, logicalMin } = toLogicalDayAndMin(row.created_at, params.timeZone);
    if (logicalDay >= todayLogicalDay) continue;
    hasDeskSignal = true;
    const acc = ensureDay(logicalDay);
    acc.startEligibleMins.push(logicalMin);
    acc.allActiveMins.push(logicalMin);
  }

  const dataBasis: HabitDataBasis = hasDeskSignal ? "desk_and_chat" : "chat_only";

  const buildBucket = (
    bucket: HabitBucketKey,
    windowDays: number,
    minSampleDays: number,
    cutoffDay: string,
  ): HabitBucketStats => {
    const startMins: number[] = [];
    const endMins: number[] = [];
    const chatHoursByDay = new Map<string, Set<number>>();
    let sampleDays = 0;

    for (const [day, acc] of dayMap.entries()) {
      if (day < cutoffDay || day >= todayLogicalDay) continue;
      const isWork = isAmbientWorkday(day, params.region, params.calendarOverrides);
      const belongs = bucket === "workday" ? isWork : !isWork;
      if (!belongs) continue;
      if (acc.allActiveMins.length === 0) continue;

      sampleDays += 1;
      if (acc.startEligibleMins.length > 0) {
        startMins.push(Math.min(...acc.startEligibleMins));
      }
      endMins.push(Math.max(...acc.allActiveMins));
      if (acc.chatLogicalHours.size > 0) {
        chatHoursByDay.set(day, acc.chatLogicalHours);
      }
    }

    if (sampleDays < minSampleDays) {
      return {
        bucket,
        windowDays,
        minSampleDays,
        sampleDays,
        confidence: "insufficient",
        activeStartMin: null,
        activeEndMin: null,
        peakChatWindows: [],
      };
    }

    const activeStartMin = startMins.length >= minSampleDays ? computeTimeRange(startMins) : null;
    const activeEndMin = endMins.length >= minSampleDays ? computeTimeRange(endMins) : null;
    const peakChatWindows = computePeakChatWindows(chatHoursByDay, sampleDays);

    const validMetrics =
      (activeStartMin ? 1 : 0) + (activeEndMin ? 1 : 0) + (peakChatWindows.length > 0 ? 1 : 0);
    let confidence: HabitConfidence;
    if (validMetrics === 0) {
      confidence = "low";
    } else if (sampleDays >= minSampleDays * 2 && validMetrics >= 2) {
      confidence = "high";
    } else {
      confidence = "medium";
    }

    return {
      bucket,
      windowDays,
      minSampleDays,
      sampleDays,
      confidence,
      activeStartMin,
      activeEndMin,
      peakChatWindows,
    };
  };

  return {
    updatedAt: params.nowMs,
    timeZone: params.timeZone,
    dataBasis,
    workday: buildBucket("workday", workdayWindowDays, HABIT_WORKDAY_MIN_SAMPLES, workdayCutoffDay),
    offday: buildBucket("offday", offdayWindowDays, HABIT_OFFDAY_MIN_SAMPLES, offdayCutoffDay),
  };
}

/** 查询当前逻辑日（自 04:00 起）最近一次用户消息或桌面活跃时间戳 */
export function getLatestActivityInLogicalDay(params: {
  db: Database;
  snapshot: PerceptionSnapshot;
  nowMs: number;
  timeZone: string;
}): { lastActivityMs: number | null; lastActivityAnytimeMs: number | null; hasActivityToday: boolean } {
  const { logicalDay: todayLogicalDay } = toLogicalDayAndMin(params.nowMs, params.timeZone);
  const lookbackMs = params.nowMs - 36 * 3600_000;

  const userRow = params.db
    .query(
      `SELECT MAX(created_at) AS ts
       FROM events
       WHERE status = 'active' AND role = 'user' AND kind IN ('chat', 'door_note')
         AND created_at <= ?`,
    )
    .get(params.nowMs) as { ts: number | null } | null;

  const deskRow = params.db
    .query(
      `SELECT MAX(created_at) AS ts
       FROM perception_events
       WHERE domain = 'desk'
         AND event_type IN ('desk.unlocked', 'desk.active_streak', 'desk.call_started')
         AND created_at >= ?
         AND created_at <= ?`,
    )
    .get(lookbackMs, params.nowMs) as { ts: number | null } | null;

  const candidates: number[] = [];
  if (typeof userRow?.ts === "number") candidates.push(userRow.ts);
  if (typeof deskRow?.ts === "number") candidates.push(deskRow.ts);
  if (params.snapshot.desk?.state === "active" && params.snapshot.desk.updatedAt <= params.nowMs) {
    candidates.push(params.snapshot.desk.updatedAt);
  } else if (
    params.snapshot.desk?.lastActiveAt &&
    params.snapshot.desk.lastActiveAt <= params.nowMs
  ) {
    candidates.push(params.snapshot.desk.lastActiveAt);
  }

  if (candidates.length === 0) {
    return { lastActivityMs: null, lastActivityAnytimeMs: null, hasActivityToday: false };
  }
  const latestAny = Math.max(...candidates);
  const { logicalDay: latestDay } = toLogicalDayAndMin(latestAny, params.timeZone);
  const hasActivityToday = latestDay === todayLogicalDay;
  return {
    lastActivityMs: hasActivityToday ? latestAny : null,
    lastActivityAnytimeMs: latestAny,
    hasActivityToday,
  };
}

/** 跨时区 48h 内或长时间处于 out/transit（>= 4h）时自动暂停 unusually_quiet 评估 */
export function isHabitQuietPaused(snapshot: PerceptionSnapshot, nowMs: number): boolean {
  const tzChangedAt = snapshot.ambient?.timezoneChangedAt ?? null;
  if (tzChangedAt !== null && nowMs >= tzChangedAt && nowMs - tzChangedAt <= HABIT_TZ_CHANGE_PAUSE_MS) {
    return true;
  }
  const place = snapshot.place;
  if (
    place &&
    nowMs - place.updatedAt <= HABIT_PLACE_STALE_MS &&
    (place.value === "out" || place.value === "transit") &&
    nowMs - place.enteredAt >= HABIT_EXTENDED_OUT_PAUSE_MS
  ) {
    return true;
  }
  return false;
}

export interface HabitDeviationEvaluation {
  logicalDay: string;
  logicalMin: number;
  bucket: HabitBucketKey;
  /** 纯客观中性观察句（无明显偏离时为 null） */
  observationLine: string | null;
  /** 若晚于平时最后活跃时段 >= 60 分钟且近 15m 活跃，返回超出分钟数 */
  lateUpMin: number | null;
  /** 若处于高频互动窗后半段且当日尚无互动/活跃，返回命中的高频窗 */
  unusuallyQuietWindow: HabitPeakWindow | null;
  /** 持续静默分钟数（仅当 unusuallyQuietWindow 命中时有效） */
  quietMin: number | null;
}

export function evaluateHabitDeviation(params: {
  profile: HabitProfileSummary;
  db: Database;
  snapshot: PerceptionSnapshot;
  nowMs: number;
  timeZone: string;
  region: "CN" | "NONE";
  calendarOverrides?: CalendarOverrideMap;
}): HabitDeviationEvaluation {
  const { logicalDay, logicalMin } = toLogicalDayAndMin(params.nowMs, params.timeZone);
  const bucket: HabitBucketKey = isAmbientWorkday(logicalDay, params.region, params.calendarOverrides)
    ? "workday"
    : "offday";
  const stats = params.profile[bucket];

  if (stats.confidence === "insufficient") {
    return {
      logicalDay,
      logicalMin,
      bucket,
      observationLine: null,
      lateUpMin: null,
      unusuallyQuietWindow: null,
      quietMin: null,
    };
  }

  const activity = getLatestActivityInLogicalDay({
    db: params.db,
    snapshot: params.snapshot,
    nowMs: params.nowMs,
    timeZone: params.timeZone,
  });

  // 1) 晚于平时最后活跃时段 >= 60 分钟且近 15m 内有活跃
  let lateUpMin: number | null = null;
  if (stats.activeEndMin !== null && activity.lastActivityMs !== null) {
    const recentActive = params.nowMs - activity.lastActivityMs <= HABIT_LATE_UP_ACTIVE_RECENT_MS;
    const delta = logicalMin - stats.activeEndMin.p75Min;
    if (recentActive && delta >= HABIT_DEFAULT_LATE_UP_MIN) {
      lateUpMin = Math.round(delta);
    }
  }

  // 2) 处于高频互动窗后半段、当日尚无互动/活跃且持续静默满 180 分钟（与触发器门槛保持一致；跨时区 48h / 长时间出远门自动暂停）
  let unusuallyQuietWindow: HabitPeakWindow | null = null;
  let quietMin: number | null = null;
  if (
    stats.peakChatWindows.length > 0 &&
    !activity.hasActivityToday &&
    !isHabitQuietPaused(params.snapshot, params.nowMs)
  ) {
    const matchedWindow = stats.peakChatWindows.find((w) => {
      const mid = (w.startLogicalMin + w.endLogicalMin) / 2;
      return logicalMin >= mid && logicalMin <= w.endLogicalMin + 60;
    });
    if (matchedWindow) {
      const candidateQuietMin =
        activity.lastActivityAnytimeMs !== null && params.nowMs >= activity.lastActivityAnytimeMs
          ? Math.round((params.nowMs - activity.lastActivityAnytimeMs) / 60_000)
          : logicalMin;
      if (candidateQuietMin >= HABIT_DEFAULT_UNUSUALLY_QUIET_MIN) {
        unusuallyQuietWindow = matchedWindow;
        quietMin = candidateQuietMin;
      }
    }
  }

  let observationLine: string | null = null;
  if (lateUpMin !== null) {
    observationLine = `节律观察：已晚于平时最后活跃时段约 ${lateUpMin} 分钟`;
  } else if (unusuallyQuietWindow !== null) {
    observationLine = "节律观察：平时此时段常有互动，今日暂未见动静";
  }

  return {
    logicalDay,
    logicalMin,
    bucket,
    observationLine,
    lateUpMin,
    unusuallyQuietWindow,
    quietMin,
  };
}

export function loadHabitClearedAt(raw: string | null): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

export function loadHabitTriggerState(raw: string | null): HabitTriggerState {
  if (!raw) return { ...EMPTY_HABIT_TRIGGER_STATE };
  try {
    const parsed = JSON.parse(raw) as Partial<HabitTriggerState>;
    return {
      lastLateUpLogicalDay:
        typeof parsed.lastLateUpLogicalDay === "string" ? parsed.lastLateUpLogicalDay : null,
      lastLateUpMinutesEmitted:
        typeof parsed.lastLateUpMinutesEmitted === "number" &&
        Number.isFinite(parsed.lastLateUpMinutesEmitted)
          ? parsed.lastLateUpMinutesEmitted
          : null,
      lastFirstActiveLogicalDay:
        typeof parsed.lastFirstActiveLogicalDay === "string"
          ? parsed.lastFirstActiveLogicalDay
          : null,
      lastUnusuallyQuietLogicalDay:
        typeof parsed.lastUnusuallyQuietLogicalDay === "string"
          ? parsed.lastUnusuallyQuietLogicalDay
          : null,
      lastUnusuallyQuietWindowKey:
        typeof parsed.lastUnusuallyQuietWindowKey === "string"
          ? parsed.lastUnusuallyQuietWindowKey
          : null,
      lastUnusuallyQuietMinutesEmitted:
        typeof parsed.lastUnusuallyQuietMinutesEmitted === "number" &&
        Number.isFinite(parsed.lastUnusuallyQuietMinutesEmitted)
          ? parsed.lastUnusuallyQuietMinutesEmitted
          : null,
    };
  } catch {
    return { ...EMPTY_HABIT_TRIGGER_STATE };
  }
}

export function loadCachedHabitProfile(raw: string | null): HabitProfileSummary | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<HabitProfileSummary>;
    if (
      typeof parsed.updatedAt === "number" &&
      typeof parsed.timeZone === "string" &&
      (parsed.dataBasis === "desk_and_chat" || parsed.dataBasis === "chat_only") &&
      parsed.workday &&
      parsed.offday
    ) {
      return parsed as HabitProfileSummary;
    }
    return null;
  } catch {
    return null;
  }
}

export function evaluateHabitRelativeSignals(params: {
  profile: HabitProfileSummary;
  state: HabitTriggerState;
  db: Database;
  snapshot: PerceptionSnapshot;
  nowMs: number;
  timeZone: string;
  region: "CN" | "NONE";
  calendarOverrides?: CalendarOverrideMap;
}): { signals: PerceptionSignalEvent[]; nextState: HabitTriggerState; stateChanged: boolean } {
  const dev = evaluateHabitDeviation({
    profile: params.profile,
    db: params.db,
    snapshot: params.snapshot,
    nowMs: params.nowMs,
    timeZone: params.timeZone,
    region: params.region,
    calendarOverrides: params.calendarOverrides,
  });

  const nextState: HabitTriggerState = { ...params.state };
  const signals: PerceptionSignalEvent[] = [];
  let stateChanged = false;

  // 1) habit.late_up：首跨 60 分钟写 1 条账本事件；同逻辑日内分钟数增长时仅发 ephemeral 候选，
  //    确保 Psyber 配置更高 match.minMinutes（如 120）仍可在达标时命中，而 schedule.ts 保证每规则每逻辑日最多响 1 次。
  if (dev.lateUpMin !== null) {
    const isFirstToday = nextState.lastLateUpLogicalDay !== dev.logicalDay;
    const progressed =
      isFirstToday ||
      nextState.lastLateUpMinutesEmitted === null ||
      dev.lateUpMin > nextState.lastLateUpMinutesEmitted;
    if (progressed) {
      const freshDesk =
        params.snapshot.desk &&
        params.nowMs - params.snapshot.desk.updatedAt <= HABIT_LATE_UP_ACTIVE_RECENT_MS
          ? params.snapshot.desk
          : null;
      const category: DeskAppCategory | undefined = freshDesk
        ? freshDesk.dominantCategory ?? freshDesk.category
        : undefined;
      signals.push({
        id: ulid(params.nowMs),
        domain: "habit",
        eventType: "habit.late_up",
        summary: `已晚于平时最后活跃时段约 ${dev.lateUpMin} 分钟`,
        value: dev.bucket,
        minutes: dev.lateUpMin,
        ...(category ? { category, dominantCategory: category } : {}),
        ...(!isFirstToday ? { ephemeral: true } : {}),
        source: "habit_baseline",
        at: params.nowMs,
      });
      nextState.lastLateUpLogicalDay = dev.logicalDay;
      nextState.lastLateUpMinutesEmitted = dev.lateUpMin;
      stateChanged = true;
    }
  }

  // 2) habit.unusually_quiet：高频窗后半段且持续静默满 180 分钟；同窗首次写 1 条账本事件，
  //    静默分钟数继续增长时仅发 ephemeral 候选以支持自定义更高 match.minMinutes（如 240）。
  if (
    dev.unusuallyQuietWindow !== null &&
    dev.quietMin !== null &&
    dev.quietMin >= HABIT_DEFAULT_UNUSUALLY_QUIET_MIN
  ) {
    const winKey = dev.unusuallyQuietWindow.label;
    const sameWindow =
      nextState.lastUnusuallyQuietLogicalDay === dev.logicalDay &&
      nextState.lastUnusuallyQuietWindowKey === winKey;
    const progressed =
      !sameWindow ||
      nextState.lastUnusuallyQuietMinutesEmitted === null ||
      dev.quietMin > nextState.lastUnusuallyQuietMinutesEmitted;
    if (progressed) {
      signals.push({
        id: ulid(params.nowMs),
        domain: "habit",
        eventType: "habit.unusually_quiet",
        summary: `平时 ${winKey} 常有互动，今日已持续静默约 ${dev.quietMin} 分钟`,
        value: winKey,
        minutes: dev.quietMin,
        ...(sameWindow ? { ephemeral: true } : {}),
        source: "habit_baseline",
        at: params.nowMs,
      });
      nextState.lastUnusuallyQuietLogicalDay = dev.logicalDay;
      nextState.lastUnusuallyQuietWindowKey = winKey;
      nextState.lastUnusuallyQuietMinutesEmitted = dev.quietMin;
      stateChanged = true;
    }
  }

  return { signals, nextState, stateChanged };
}
