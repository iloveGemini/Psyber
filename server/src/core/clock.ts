/**
 * 统一时钟接口：全库禁止在业务逻辑中裸调 Date.now()，确保虚拟时钟与本地日计算确定性。
 */
export interface Clock {
  now(): number;
  readonly timeZone: string;
}

export class SystemClock implements Clock {
  private readonly tzSource: string | (() => string);

  constructor(timeZone: string | (() => string) = "Asia/Shanghai") {
    this.tzSource = timeZone;
  }

  get timeZone(): string {
    return typeof this.tzSource === "function" ? this.tzSource() : this.tzSource;
  }

  now(): number {
    return Date.now();
  }
}

export class VirtualClock implements Clock {
  private currentMs: number;

  constructor(initialMs: number, public readonly timeZone: string = "Asia/Shanghai") {
    this.currentMs = initialMs;
  }

  now(): number {
    return this.currentMs;
  }

  setTime(ms: number): void {
    this.currentMs = ms;
  }

  advance(ms: number): void {
    this.currentMs += ms;
  }

  /** 跳转至指定墙上时间（对齐 Spec 05 §1.1） */
  jumpToWallClock(
    year: number,
    month: number,
    day: number,
    hour = 0,
    minute = 0,
    second = 0,
  ): void {
    const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
    const offset1 = getTimeZoneOffsetMs(utcGuess, this.timeZone);
    const candidate = utcGuess - offset1;
    const offset2 = getTimeZoneOffsetMs(candidate, this.timeZone);
    this.currentMs = utcGuess - offset2;
  }
}

/** 按指定 IANA 时区格式化为 YYYY-MM-DD 本地日历日 */
export function localDay(epochMs: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(epochMs));

  const y = parts.find((p) => p.type === "year")?.value ?? "1970";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${m}-${d}`;
}

/**
 * 将目标时区的墙上时间（year, month 1-12, day, hour, minute, second）转为精确 Unix 毫秒时间戳。
 * 两次校准时区偏移，避免夏令时切换日直接加减毫秒产生 ±1 小时漂移。
 */
export function fromWallClock(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): number {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
  const offset1 = getTimeZoneOffsetMs(utcGuess, timeZone);
  const candidate = utcGuess - offset1;
  const offset2 = getTimeZoneOffsetMs(candidate, timeZone);
  return utcGuess - offset2;
}

/**
 * 将 YYYY-MM-DD 解析为目标时区当天 00:00:00 的 Unix 毫秒时间戳。
 * 通过 Intl 校准时区偏移，避免直接加减 86_400_000 在夏令时切换日产生 1 小时漂移。
 */
export function localDateStartMs(dateStr: string, timeZone: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) {
    throw new Error(`Invalid date format (expected YYYY-MM-DD): ${dateStr}`);
  }
  return fromWallClock(timeZone, Number(match[1]), Number(match[2]), Number(match[3]), 0, 0, 0);
}

function getTimeZoneOffsetMs(epochMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(epochMs));

  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return asUtc - epochMs;
}

/** 按日历日加减天数并返回目标日 YYYY-MM-DD */
export function addCalendarDays(dateStr: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) {
    throw new Error(`Invalid date format (expected YYYY-MM-DD): ${dateStr}`);
  }
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** 计算两个 YYYY-MM-DD 之间的日历日差（toDate - fromDate） */
export function calendarDayDiff(fromDateStr: string, toDateStr: string): number {
  const toUtcDay = (s: string) => {
    const [y, m, d] = s.split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((toUtcDay(toDateStr) - toUtcDay(fromDateStr)) / 86_400_000);
}

/** 渲染自然模糊时间感（对齐 Spec 02 §8.2） */
export function vagueWhen(targetMs: number, nowMs: number, timeZone: string): string {
  if (targetMs >= nowMs) return "刚才";
  const targetDay = localDay(targetMs, timeZone);
  const nowDay = localDay(nowMs, timeZone);
  const deltaDays = calendarDayDiff(targetDay, nowDay);

  if (deltaDays <= 0) {
    return nowMs - targetMs < 3_600_000 ? "刚才" : "今天早些时候";
  }
  if (deltaDays === 1) return "昨天";
  if (deltaDays === 2) return "前天";
  if (deltaDays <= 6) return "前几天";
  if (deltaDays <= 13) return "上周";
  if (deltaDays <= 25) return "半个月前";
  if (deltaDays <= 45) return "上个月";
  if (deltaDays <= 180) return "几个月前";
  if (deltaDays <= 400) {
    return targetDay.slice(0, 4) !== nowDay.slice(0, 4) ? "去年" : "大半年以前";
  }
  return "很久以前";
}

const WEEKDAY_ZH: Record<string, string> = {
  Sun: "周日",
  Mon: "周一",
  Tue: "周二",
  Wed: "周三",
  Thu: "周四",
  Fri: "周五",
  Sat: "周六",
};

/** 按 Psyche 口径切分自然日内时段（按自然日零点切，不跨零点回拨） */
const TIME_SLOTS: ReadonlyArray<[number, string]> = [
  [5, "凌晨"],
  [8, "早上"],
  [11, "上午"],
  [13, "中午"],
  [17, "下午"],
  [19, "傍晚"],
  [23, "晚上"],
  [24, "深夜"],
];

function localHour(epochMs: number, timeZone: string): number {
  const hourStr = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    hourCycle: "h23",
  }).format(new Date(epochMs));
  return Number(hourStr) % 24;
}

export function timeSlotOfDay(epochMs: number, timeZone: string): string {
  const hour = localHour(epochMs, timeZone);
  return (TIME_SLOTS.find(([end]) => hour < end) ?? TIME_SLOTS[TIME_SLOTS.length - 1]!)[1];
}

/**
 * 带时段的模糊时间（对齐 Psyche core/time.ts，仅用于有精确时分秒的事件，如消息原话、状态更新时间、门缝纸条等）：
 * - 今天凌晨 / 今天早上 / 昨天晚上 / 前天下午 / 10-21（周三）晚上 / 10-13 / 2025-10-13
 * - 传 recentAsJustNow=true 时，1 小时内返回「刚才」（适合状态栏/分享回执等短时提示）
 */
export function vagueMomentWhen(
  targetMs: number,
  nowMs: number,
  timeZone: string,
  opts?: { recentAsJustNow?: boolean },
): string {
  if (targetMs >= nowMs) return "刚才";
  const targetDay = localDay(targetMs, timeZone);
  const nowDay = localDay(nowMs, timeZone);
  const deltaDays = Math.max(0, calendarDayDiff(targetDay, nowDay));

  if (opts?.recentAsJustNow && nowMs - targetMs < 3_600_000) {
    return "刚才";
  }

  const slot = timeSlotOfDay(targetMs, timeZone);
  if (deltaDays === 0) return `今天${slot}`;
  if (deltaDays === 1) return `昨天${slot}`;
  if (deltaDays === 2) return `前天${slot}`;
  if (deltaDays <= 6) {
    return `${targetDay.slice(5)}（${weekdayOfDay(targetDay)}）${slot}`;
  }
  return targetDay.slice(0, 4) === nowDay.slice(0, 4) ? targetDay.slice(5) : targetDay;
}

/** 相邻两条消息之间的体感停顿提示（对齐 Psyche core/time.ts；不到 10 分钟不插行） */
export function gapHint(deltaMs: number): string | null {
  const MIN = 60_000;
  if (deltaMs < 10 * MIN) return null;
  if (deltaMs < 30 * MIN) return "（过了一会儿）";
  if (deltaMs < 60 * MIN) return "（过了半个多小时）";
  if (deltaMs < 23.5 * 60 * MIN) return `（隔了约 ${Math.max(1, Math.round(deltaMs / (60 * MIN)))} 小时）`;
  return `（隔了约 ${Math.max(1, Math.round(deltaMs / (24 * 60 * MIN)))} 天）`;
}

export const TURN_TIME_HINT_THRESHOLD_MS = 30 * 60_000;

/**
 * 与同会话上轮有效互动间隔超过阈值（默认 30 分钟）时，生成固化进历史的时间提示：
 * - 如 `[2026-12-22 14:30 · 过了半个多小时]`、`[2026-12-22 16:40 · 隔了约 2 小时]`、`[2026-12-23 09:10 · 隔了约 1 天]`
 * - 不足或等于阈值返回 null。
 */
export function formatTurnTimeHint(
  prevInteractionMs: number | null | undefined,
  nowMs: number,
  timeZone: string,
  thresholdMs = TURN_TIME_HINT_THRESHOLD_MS,
): string | null {
  if (typeof prevInteractionMs !== "number" || !Number.isFinite(prevInteractionMs)) return null;
  const deltaMs = nowMs - prevInteractionMs;
  if (!Number.isFinite(deltaMs) || deltaMs <= thresholdMs) return null;
  const rawGap = gapHint(deltaMs);
  if (!rawGap) return null;
  const gapLabel = rawGap.replace(/^（/, "").replace(/）$/, "");
  return `[${localDateTime(nowMs, timeZone)} · ${gapLabel}]`;
}

export interface TurnEnvelope {
  time: string;
  gap?: string | null;
  items: string[];
  rendered: string;
}

/**
 * 统一的系统时间与一次性变动信封（<turn_event>）：
 * - 当距上轮有效互动超过 thresholdMs（默认 30 分钟），或存在至少一条一次性变动事件（items）时触发；
 * - 只要触发，必带 `time="YYYY-MM-DD HH:mm"`；
 * - 距上轮 > thresholdMs 必带 `gap="..."`；若仅有事件且间隔在 10~30 分钟内，也顺带标 `gap="过了一会儿"`；
 * - 无 items 时输出自闭合 `<turn_event time="..." gap="..." />`，有 items 时每条一行 `- ...`。
 */
export function buildTurnEnvelope(opts: {
  prevInteractionMs: number | null | undefined;
  nowMs: number;
  timeZone: string;
  items?: string[];
  thresholdMs?: number;
}): TurnEnvelope | null {
  const thresholdMs = opts.thresholdMs ?? TURN_TIME_HINT_THRESHOLD_MS;
  const cleanItems = (opts.items ?? [])
    .map((s) =>
      s
        .replace(/\r?\n+/g, " ")
        // 避免书名/批注/书桌标题中含闭合标签时提前截断 <turn_event> 信封
        .replace(/<(\/?turn_event)\b/gi, "&lt;$1")
        .trim(),
    )
    .filter(Boolean);
  const deltaMs =
    typeof opts.prevInteractionMs === "number" && Number.isFinite(opts.prevInteractionMs)
      ? opts.nowMs - opts.prevInteractionMs
      : null;
  const hasLongGap =
    deltaMs !== null && Number.isFinite(deltaMs) && deltaMs > thresholdMs;

  if (!hasLongGap && cleanItems.length === 0) return null;

  let gapLabel: string | null = null;
  if (deltaMs !== null && Number.isFinite(deltaMs)) {
    const rawGap = gapHint(deltaMs);
    if (rawGap) {
      gapLabel = rawGap.replace(/^（/, "").replace(/）$/, "");
    }
  }

  const time = localDateTime(opts.nowMs, opts.timeZone);
  const gapAttr = gapLabel ? ` gap="${gapLabel}"` : "";
  const rendered =
    cleanItems.length === 0
      ? `<turn_event time="${time}"${gapAttr} />`
      : `<turn_event time="${time}"${gapAttr}>\n${cleanItems.map((it) => `- ${it}`).join("\n")}\n</turn_event>`;

  return {
    time,
    ...(gapLabel ? { gap: gapLabel } : {}),
    items: cleanItems,
    rendered,
  };
}

/** 按实例时区返回中文星期短语（供 <runtime weekday="..." /> 注入） */
export function localWeekday(epochMs: number, timeZone: string): string {
  const short = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
  }).format(new Date(epochMs));
  return WEEKDAY_ZH[short] ?? "未知";
}

const UTC_WEEKDAY_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

/** 按 YYYY-MM-DD 日历日直接返回中文星期（不受跨午夜时钟影响） */
export function weekdayOfDay(dateStr: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!match) return "未知";
  const dow = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay();
  return UTC_WEEKDAY_ZH[dow] ?? "未知";
}

/** 按指定 IANA 时区格式化为 YYYY-MM-DD HH:mm 本地时间 */
export function localDateTime(epochMs: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(epochMs));

  const get = (type: string, fallback: string) => parts.find((p) => p.type === type)?.value ?? fallback;
  return `${get("year", "1970")}-${get("month", "01")}-${get("day", "01")} ${get("hour", "00")}:${get("minute", "00")}`;
}
