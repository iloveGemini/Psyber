import { addCalendarDays, fromWallClock, localDay } from "../core/clock.ts";
import { DEFAULT_CIRCADIAN_CONFIG, type CircadianConfig, type DoorState } from "../core/config.ts";

export type HeartbeatDecision =
  | { action: "idle" }
  | {
      action: "sleep_tidy";
      nightDate: string;
      /** 通宵持续聊天超过硬上限时置为 true，调用方应截断到 sleepEnd 之前的消息，把白天新消息留给今天 */
      cutoffBeforeSleepEnd?: boolean;
      /** cutoffBeforeSleepEnd 为 true 时对应的睡眠窗结束时间戳（Unix 毫秒） */
      sleepEndMs?: number;
    }
  | { action: "proactive"; reason: string };

export interface HeartbeatSnapshot {
  nowMs: number;
  timeZone: string;
  circadian?: CircadianConfig;
  doorState: DoorState;
  /** 上次完成 bedtime 睡前整理对应的夜晚日期（YYYY-MM-DD） */
  lastBedtimeNightDate: string | null;
  /** 当夜（睡眠窗内）是否存在尚未日结的对话/卡片；未传时默认 true 以兼容旧调用方 */
  hasUnsettledCurrentNight?: boolean;
  /** 是否存在尚未完成日结的前一夜对话/卡片（用于通宵聊穿睡眠窗后的白天补跑） */
  hasUnsettledPriorNight?: boolean;
  /** 尚未完成日结的具体历史夜晚日期（YYYY-MM-DD）；提供时优先于 yesterdayNight，避免对空日子误跑 bedtime */
  unsettledPriorNightDate?: string | null;
  /** 上次任意有效对话/唤醒时间戳（Unix 毫秒） */
  lastInteractionMs: number | null;
  /** 上次主动唤醒时间戳（Unix 毫秒） */
  lastWakeMs: number | null;
  /** 连续未回的主动唤醒次数（用户发新消息/纸条时重置为 0） */
  consecutiveUnansweredWakes: number;
  /** 未读门缝纸条数量 */
  unreadDoorNotesCount: number;
  /** 最早一条未读门缝纸条的创建时间（Unix 毫秒） */
  oldestUnreadDoorNoteMs: number | null;
  /** 用户主动开启的「勿扰」开关：开启时自动抑制非紧急主动 wake */
  userUndisturbed?: boolean;
  /** 今日剩余主动唤醒额度（未传时视为不限制以兼容旧调用方；<= 0 时抑制 proactive） */
  wakeBudgetRemaining?: number;
}

export function parseHhMm(hhmm: string, fallbackMin: number): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return fallbackMin;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallbackMin;
  return h * 60 + min;
}

function getLocalMinutesOfDay(epochMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(epochMs));
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

/** 计算某自然日（YYYY-MM-DD）指定 HH:mm 在目标时区对应的 Unix 毫秒数（夏令时安全） */
export function localWallClockMs(
  dayStr: string,
  hhmm: string,
  fallbackMin: number,
  timeZone: string,
): number {
  const mins = parseHhMm(hhmm, fallbackMin);
  const [y, mon, d] = dayStr.split("-").map(Number);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return fromWallClock(timeZone, y, mon, d, h, m, 0);
}

/**
 * 判断睡眠窗是否属于「午夜后入睡、承接前一清醒日」的晚睡作息（如 01:30–07:30、02:00–10:00）：
 * 当 startMin < endMin 且睡眠中点早于正午 12:00（startMin + endMin < 1440）时，
 * 睡眠前清醒时段的主体落在前一自然日（1440 - endMin > startMin），
 * 因此次日 00:00..sleepEnd（含入睡前熬夜段 00:00..sleepStart 与整个睡眠窗）均归属前一逻辑日；
 * 反之（如 10:00–18:00 昼睡夜出）清醒主体在当日，归属当日。
 */
export function isPostMidnightNightSleep(startMin: number, endMin: number): boolean {
  return startMin < endMin && startMin + endMin < 1440;
}

/**
 * 将任意时间戳归属到逻辑作息日（YYYY-MM-DD）：
 * 跨午夜睡眠窗（如 23:30–07:30）与午夜后入睡的晚睡窗（如 01:30–07:30）下，
 * 次日凌晨 00:00..sleepEnd（含入睡前熬夜段与睡眠窗）均归属前一日，避免熬夜对话与日结被零点错位。
 */
export function getLogicalNightDate(
  epochMs: number,
  timeZone: string,
  circadian: CircadianConfig = DEFAULT_CIRCADIAN_CONFIG,
): string {
  const startMin = parseHhMm(circadian.sleepStart, 23 * 60 + 30);
  const endMin = parseHhMm(circadian.sleepEnd, 7 * 60 + 30);
  const curMin = getLocalMinutesOfDay(epochMs, timeZone);
  const today = localDay(epochMs, timeZone);
  if ((startMin > endMin || isPostMidnightNightSleep(startMin, endMin)) && curMin < endMin) {
    return addCalendarDays(today, -1);
  }
  return today;
}

/**
 * 判断某时刻是否处于睡眠静默窗内，并返回所属逻辑作息日（夜晚日期）YYYY-MM-DD：
 * - 跨午夜窗口（如 23:30–07:30）：次日 00:00..07:30 归属前一日夜晚，杜绝同一夜跑两次 bedtime；
 * - 午夜后晚睡窗口（如 01:30–07:30）：次日 00:00..07:30（含入睡前 00:00..01:30 与睡眠窗 01:30..07:30）同样归属前一日，
 *   避免凌晨 01:38 把前一天日结误写成当天（尚未过完的日期）的 gist。
 */
export function getSleepWindowStatus(
  nowMs: number,
  timeZone: string,
  circadian: CircadianConfig = DEFAULT_CIRCADIAN_CONFIG,
): { inSleepWindow: boolean; nightDate: string } {
  const startMin = parseHhMm(circadian.sleepStart, 23 * 60 + 30);
  const endMin = parseHhMm(circadian.sleepEnd, 7 * 60 + 30);
  const curMin = getLocalMinutesOfDay(nowMs, timeZone);
  const today = localDay(nowMs, timeZone);

  if (startMin > endMin) {
    // 跨午夜窗口（如 23:30 -> 07:30）
    if (curMin >= startMin) {
      return { inSleepWindow: true, nightDate: today };
    }
    if (curMin < endMin) {
      return { inSleepWindow: true, nightDate: addCalendarDays(today, -1) };
    }
    return { inSleepWindow: false, nightDate: today };
  }

  const inWin = curMin >= startMin && curMin < endMin;
  if (isPostMidnightNightSleep(startMin, endMin) && curMin < endMin) {
    // 午夜后晚睡窗口（如 01:30 -> 07:30）：00:00..07:30 承接前一日清醒时段
    return { inSleepWindow: inWin, nightDate: addCalendarDays(today, -1) };
  }
  // 昼睡同日窗口（如 10:00 -> 18:00）或已出睡眠窗
  return { inSleepWindow: inWin, nightDate: today };
}

/** 计算当前睡眠静默窗的结束时间戳（Unix 毫秒）；若此刻不在睡眠窗内返回 null */
export function getSleepWindowEndMs(
  nowMs: number,
  timeZone: string,
  circadian: CircadianConfig = DEFAULT_CIRCADIAN_CONFIG,
): number | null {
  const startMin = parseHhMm(circadian.sleepStart, 23 * 60 + 30);
  const endMin = parseHhMm(circadian.sleepEnd, 7 * 60 + 30);
  if (startMin === endMin) return null;
  const curMin = getLocalMinutesOfDay(nowMs, timeZone);
  const today = localDay(nowMs, timeZone);

  if (startMin > endMin) {
    if (curMin >= startMin) {
      return localWallClockMs(addCalendarDays(today, 1), circadian.sleepEnd, 7 * 60 + 30, timeZone);
    }
    if (curMin < endMin) {
      return localWallClockMs(today, circadian.sleepEnd, 7 * 60 + 30, timeZone);
    }
    return null;
  }

  if (curMin >= startMin && curMin < endMin) {
    return localWallClockMs(today, circadian.sleepEnd, 7 * 60 + 30, timeZone);
  }
  return null;
}

/**
 * 按逻辑作息日（而非自然日 00:00）切分历史对话：
 * - 凌晨 00:00..sleepEnd（默认 07:30）归属前一晚 nightDate；
 * - 若通宵聊天跨过 sleepEnd 且相邻消息间隔 < bedtimeIdleMin（默认 30m），连续顺延归入前一晚，
 *   直到出现真正停顿或达到 sleepEnd + bedtimeForceAfterSleepEndMin（默认 4h）硬上限；
 * - 每晚的 bedtime 虚拟时钟对齐 max(当日 sleepStart, 该晚末条消息 + bedtimeIdleMin)。
 */
export function groupByLogicalNight<T>(
  items: readonly T[],
  getAtMs: (item: T) => number,
  timeZone: string,
  circadian: CircadianConfig = DEFAULT_CIRCADIAN_CONFIG,
): {
  days: string[];
  byDay: Map<string, T[]>;
  bedtimeByDay: Map<string, number>;
} {
  const idleMin = Math.max(
    0,
    circadian.bedtimeIdleMin ?? DEFAULT_CIRCADIAN_CONFIG.bedtimeIdleMin ?? 30,
  );
  const forceAfterMin = Math.max(
    idleMin,
    circadian.bedtimeForceAfterSleepEndMin ??
      DEFAULT_CIRCADIAN_CONFIG.bedtimeForceAfterSleepEndMin ??
      240,
  );

  const startMin = parseHhMm(circadian.sleepStart, 23 * 60 + 30);
  const endMin = parseHhMm(circadian.sleepEnd, 7 * 60 + 30);
  const postMidnightSleep = isPostMidnightNightSleep(startMin, endMin);
  const nightEndsNextCalendarDay = startMin > endMin || postMidnightSleep;

  const byDay = new Map<string, T[]>();
  let prevNight: string | null = null;
  let prevAt = 0;

  for (const item of items) {
    const at = getAtMs(item);
    const baseNight = getLogicalNightDate(at, timeZone, circadian);
    let assignedNight = baseNight;
    if (prevNight !== null && baseNight > prevNight) {
      const prevSleepEndMs = localWallClockMs(
        nightEndsNextCalendarDay ? addCalendarDays(prevNight, 1) : prevNight,
        circadian.sleepEnd,
        7 * 60 + 30,
        timeZone,
      );
      const isContinuous = at - prevAt < idleMin * 60_000;
      const withinForceCap = at <= prevSleepEndMs + forceAfterMin * 60_000;
      if (isContinuous && withinForceCap) {
        assignedNight = prevNight;
      }
    }
    const list = byDay.get(assignedNight) ?? [];
    list.push(item);
    byDay.set(assignedNight, list);
    prevNight = assignedNight;
    prevAt = at;
  }

  const days = Array.from(byDay.keys()).sort();
  const bedtimeByDay = new Map<string, number>();
  for (const day of days) {
    const list = byDay.get(day)!;
    const lastAtMs = getAtMs(list[list.length - 1]!);
    const sleepStartMs = localWallClockMs(
      postMidnightSleep ? addCalendarDays(day, 1) : day,
      circadian.sleepStart,
      23 * 60 + 30,
      timeZone,
    );
    bedtimeByDay.set(day, Math.max(sleepStartMs, lastAtMs + idleMin * 60_000));
  }
  return { days, byDay, bedtimeByDay };
}

/** 输出客观作息状态短语，严禁泄露内部情绪浮点数（NG-4） */
export function renderCircadianState(
  nowMs: number,
  timeZone: string,
  circadian: CircadianConfig = DEFAULT_CIRCADIAN_CONFIG,
): "清醒" | "临近睡前" | "夜间静默窗" {
  const status = getSleepWindowStatus(nowMs, timeZone, circadian);
  if (status.inSleepWindow) return "夜间静默窗";

  const startMin = parseHhMm(circadian.sleepStart, 23 * 60 + 30);
  const curMin = getLocalMinutesOfDay(nowMs, timeZone);
  const diffToSleep = (startMin - curMin + 1440) % 1440;
  if (diffToSleep > 0 && diffToSleep <= 60) {
    return "临近睡前";
  }
  return "清醒";
}

/**
 * Ring 1 扁平作息心跳确定性判定器（睡眠窗与 bedtime 日结解耦）：
 * 1) 落入睡眠窗且当夜未跑过 bedtime：距上次互动静默 >= bedtimeIdleMin（默认 30m）才触发 sleep_tidy，避免热聊中途腰斩；
 * 2) 仍在睡眠窗内（含已跑过 bedtime 又被用户叫醒的场景）-> idle，绝不重复跑 bedtime，也不主动 wake；
 * 3) 跨出睡眠窗（白天）若昨夜因通宵/关机漏跑 bedtime：
 *    - 静默 >= bedtimeIdleMin -> 立即补跑昨夜 sleep_tidy（完整收拢通宵对话）；
 *    - 超过 sleepEnd + bedtimeForceAfterSleepEndMin（默认 4h）仍在连聊 -> 强制按 sleepEnd 截断补跑昨夜 sleep_tidy；
 * 4) 清醒期满足总开关、额度余量 > 0、冷却、未回上限 < 2，且满足未读纸条 ≥ 30m 或开门闲置 ≥ proactiveMinGapMin -> proactive。
 */
export function evaluateHeartbeat(snap: HeartbeatSnapshot): HeartbeatDecision {
  if (snap.doorState === "departed") return { action: "idle" };
  const cfg = snap.circadian ?? DEFAULT_CIRCADIAN_CONFIG;
  const idleMin = Math.max(
    0,
    cfg.bedtimeIdleMin ?? DEFAULT_CIRCADIAN_CONFIG.bedtimeIdleMin ?? 30,
  );
  const forceAfterMin = Math.max(
    idleMin,
    cfg.bedtimeForceAfterSleepEndMin ?? DEFAULT_CIRCADIAN_CONFIG.bedtimeForceAfterSleepEndMin ?? 240,
  );
  const isQuietEnoughForBedtime =
    snap.lastInteractionMs === null || snap.nowMs - snap.lastInteractionMs >= idleMin * 60_000;

  const { inSleepWindow, nightDate } = getSleepWindowStatus(snap.nowMs, snap.timeZone, cfg);

  if (inSleepWindow) {
    if (
      snap.lastBedtimeNightDate !== nightDate &&
      snap.hasUnsettledCurrentNight !== false &&
      isQuietEnoughForBedtime
    ) {
      return { action: "sleep_tidy", nightDate };
    }
    return { action: "idle" };
  }

  // 白天补跑：此前因通宵聊天或关机错过了 bedtime（以当前逻辑日 nightDate 为界，避免 00:00..sleepStart 熬夜段误提前结算当晚）
  const logicalToday = nightDate;
  const yesterdayNight = addCalendarDays(logicalToday, -1);
  const priorTargetNight =
    snap.unsettledPriorNightDate !== undefined
      ? snap.unsettledPriorNightDate
      : snap.hasUnsettledPriorNight
        ? yesterdayNight
        : null;
  if (
    priorTargetNight !== null &&
    priorTargetNight < logicalToday &&
    (snap.lastBedtimeNightDate === null || snap.lastBedtimeNightDate < priorTargetNight)
  ) {
    if (isQuietEnoughForBedtime) {
      return { action: "sleep_tidy", nightDate: priorTargetNight };
    }
    const startMin = parseHhMm(cfg.sleepStart, 23 * 60 + 30);
    const endMin = parseHhMm(cfg.sleepEnd, 7 * 60 + 30);
    const sleepEndDay =
      startMin > endMin || isPostMidnightNightSleep(startMin, endMin)
        ? logicalToday
        : addCalendarDays(logicalToday, -1);
    const sleepEndMs = localWallClockMs(sleepEndDay, cfg.sleepEnd, 7 * 60 + 30, snap.timeZone);
    if (snap.nowMs >= sleepEndMs + forceAfterMin * 60_000) {
      return {
        action: "sleep_tidy",
        nightDate: priorTargetNight,
        cutoffBeforeSleepEnd: true,
        sleepEndMs,
      };
    }
  }

  if (!cfg.proactiveEnabled) {
    return { action: "idle" };
  }
  if (snap.userUndisturbed) {
    return { action: "idle" };
  }
  if (snap.wakeBudgetRemaining !== undefined && snap.wakeBudgetRemaining <= 0) {
    return { action: "idle" };
  }
  if (snap.consecutiveUnansweredWakes >= 2) {
    return { action: "idle" };
  }
  if (
    snap.lastWakeMs !== null &&
    snap.nowMs - snap.lastWakeMs < cfg.proactiveCooldownMin * 60_000
  ) {
    return { action: "idle" };
  }

  // 动因 1：存在未读门缝纸条且最早一条已过 30 分钟
  if (
    snap.unreadDoorNotesCount > 0 &&
    snap.oldestUnreadDoorNoteMs !== null &&
    snap.nowMs - snap.oldestUnreadDoorNoteMs >= 30 * 60_000
  ) {
    return {
      action: "proactive",
      reason: `门缝有 ${snap.unreadDoorNotesCount} 条未读纸条`,
    };
  }

  // 动因 2：门开着且距上次互动已达设定间隔
  if (
    snap.doorState === "open" &&
    snap.lastInteractionMs !== null &&
    snap.nowMs - snap.lastInteractionMs >= cfg.proactiveMinGapMin * 60_000
  ) {
    const hours = Math.max(1, Math.round((snap.nowMs - snap.lastInteractionMs) / 3_600_000));
    return {
      action: "proactive",
      reason: `距上次对话已过约 ${hours} 小时`,
    };
  }

  return { action: "idle" };
}
