import { addCalendarDays, fromWallClock, localDateTime, localDay } from "../core/clock.ts";
import { normalizeTriggerMatchValue } from "../core/perception_aliases.ts";

export class ScheduleError extends Error {}

export interface ResidentDailyItem {
  /** 24 小时制 HH:mm（实例本地时区，如 "21:30"） */
  at: string;
  /** 到点事由（可选，最多 240 字） */
  note?: string;
}

export type ResidentAlarmMode = "chat" | "solitude";

export interface ResidentAlarmItem {
  /** 唯一标识（用于去重与保留已有闹钟） */
  id: string;
  /** 触发时间戳（Unix 毫秒） */
  at: number;
  /** 到点事由（最多 240 字） */
  note: string;
  /** 闹钟模式：chat=常规唤醒（默认）；solitude=独处自约闹钟（安静忙自己的事，无视用户勿扰） */
  mode?: ResidentAlarmMode;
}

export interface ResidentDndRule {
  when: {
    /** 勿扰时间段（HH:mm，支持跨零点，如 01:00 – 08:30） */
    time: { from: string; to: string };
  };
  /**
   * 勿扰例外（由 Psyber 自己决定关系边界）：
   * - 省略：勿扰时段内用户消息不立刻叫醒，等出勿扰再醒来看；
   * - { urgent: true }：仅标急（紧急通道）消息立刻叫醒；
   * - { urgent: false }：所有用户消息均立刻叫醒。
   */
  except?: { urgent?: boolean };
  /** 可选备注（如 "睡觉" / "午后专注"） */
  note?: string;
}

export const RESIDENT_TRIGGER_EVENTS = [
  "place.entered",
  "place.left",
  "desk.locked",
  "desk.unlocked",
  "desk.idle",
  "desk.active_streak",
  "desk.call_started",
  "desk.call_ended",
  "weather.changed",
  "phone.focus_started",
  "phone.focus_ended",
  "music.started",
  "music.stopped",
  "routine.woke_up",
  "routine.bedtime_ready",
  "routine.low_battery",
  "ambient.timezone_changed",
  "calendar.busy_started",
  "calendar.busy_ended",
  "habit.stay_up_late",
  "habit.unusually_quiet",
  "habit.first_active",
] as const;

export type ResidentTriggerEventKind = (typeof RESIDENT_TRIGGER_EVENTS)[number];

export const TRIGGER_DESK_CATEGORIES = [
  "any",
  "coding",
  "meeting",
  "browser",
  "media",
  "chat",
  "writing",
  "other",
] as const;

export const TRIGGER_WEATHER_KINDS = [
  "rain",
  "snow",
  "storm",
  "temp_drop",
  "temp_rise",
  "wind",
  "extreme",
  "clear",
  "aqi_bad",
] as const;

export interface ResidentTriggerMatch {
  /** 语义值匹配（如 place.entered 的 home/work/out，或 phone.focus_ended 的 work/driving） */
  value?: string;
  /** 最低持续/空闲分钟数（用于 desk.active_streak 或 desk.idle，如 180 表示连续活跃满 3 小时） */
  minMinutes?: number;
  /** 此前连续忙碌最低分钟数（用于 desk.locked / desk.idle，如 45 表示忙满 45 分钟后锁屏才触发） */
  fromBusyMin?: number;
  /** 桌面活动粗分类（coding / meeting / browser / media / chat / writing / other / any） */
  category?: string;
  /** 天气剧变类型白名单（rain / snow / storm / temp_drop / temp_rise / wind / extreme / clear） */
  weatherKinds?: string[];
}

/**
 * Psyber 自主编写的感知条件唤醒规则（零管家预设，初始为空，由 Psyber 自行决定在意哪些时刻）：
 * 命中后统一走每日唤醒额度、睡眠窗、勿扰与活跃对话抑制护栏。
 */
export interface ResidentTriggerRule {
  /** 唯一标识（保留已有触发器时原样带回） */
  id: string;
  /** 监听的客观感知边沿或持续条件 */
  on: ResidentTriggerEventKind;
  /** 可选匹配条件 */
  match?: ResidentTriggerMatch;
  /** 可选生效时段（HH:mm，支持跨零点） */
  between?: { from: string; to: string };
  /** 两次触发间最短冷却分钟数（默认 180，范围 30..1440） */
  cooldownMin: number;
  /** 是否一次性（触发一次后自动失效，像一次性条件闹钟） */
  once?: boolean;
  /** 给自己看的唤醒事由（必填，最多 240 字） */
  note: string;
}

/** 供 evaluateMatchingTriggers 消费的只读感知信号结构（与 perception/ 零耦合） */
export interface TriggerSignalInput {
  eventType: ResidentTriggerEventKind;
  summary: string;
  value?: string;
  minutes?: number;
  fromBusyMin?: number;
  category?: string;
  dominantCategory?: string;
  weatherKinds?: string[];
  at: number;
}

export interface ResidentSchedule {
  daily: ResidentDailyItem[];
  alarms: ResidentAlarmItem[];
  dnd: ResidentDndRule[];
  triggers?: ResidentTriggerRule[];
}

export interface ResidentScheduleRecord {
  schedule: ResidentSchedule;
  why: string;
  updatedAt: number;
}

export interface DndPendingState {
  sinceMs: number;
  count: number;
  latestEventId: string;
}

export interface DueScheduleItem {
  by: "alarm" | "daily";
  key: string;
  dueMs: number;
  note?: string;
  mode?: ResidentAlarmMode;
  /** 到点时是否正处于活跃对话窗口（30 分钟内有互动），醒着时不扣每日唤醒额度 */
  awakeAtDue: boolean;
}

export interface NextWakeInfo {
  by: "alarm" | "daily";
  dueMs: number;
  note?: string;
  mode?: ResidentAlarmMode;
}

export interface DndEvaluation {
  inDnd: boolean;
  blocked: boolean;
  endsAtMs: number | null;
  /** 仅针对当前阻塞性勿扰规则计算的最晚结束时间（不含放行规则） */
  blockedEndsAtMs: number | null;
  matchedRule?: ResidentDndRule;
}

export interface ResidentScheduleView {
  schedule: {
    daily: ResidentDailyItem[];
    alarms: Array<{ id: string; at: number; atText: string; note: string; mode?: ResidentAlarmMode }>;
    dnd: ResidentDndRule[];
    triggers: Array<ResidentTriggerRule & { lastFiredAt?: number }>;
  } | null;
  why: string | null;
  updatedAt: number | null;
  nextWake: {
    by: "alarm" | "daily";
    dueMs: number;
    dueText: string;
    note?: string;
    mode?: ResidentAlarmMode;
  } | null;
  budget: { used: number; limit: number };
  inDnd: boolean;
  dndEndsAtMs: number | null;
  dndPendingCount: number;
}

export interface CursorStorage {
  getCursor(key: string): string | null;
  setCursor(key: string, value: string): void;
}

export const AWAKE_WINDOW_MS = 30 * 60_000;
export const DAILY_GRACE_MS = 60 * 60_000;
export const ONE_SHOT_GRACE_MS = 24 * 60 * 60_000;
export const MAX_DAILY_ITEMS = 20;
export const MAX_ALARM_ITEMS = 50;
export const MAX_DND_RULES = 10;
export const MAX_TRIGGER_ITEMS = 20;
export const DEFAULT_TRIGGER_COOLDOWN_MIN = 180;
export const MIN_TRIGGER_COOLDOWN_MIN = 30;
export const MAX_TRIGGER_COOLDOWN_MIN = 1440;
export const MAX_SCHEDULE_NOTE_CHARS = 240;
export const PENDING_TRIGGER_TTL_MS = 2 * 60 * 60_000;
export const PENDING_BEDTIME_TRIGGER_TTL_MS = 60 * 60_000;
export const PENDING_TRIGGER_RETRY_BACKOFF_MS = 5 * 60_000;
export const PENDING_TRIGGER_MAX_RETRIES = 3;
export const MAX_PENDING_TRIGGERS = 10;
export const PENDING_NOTIFICATION_TTL_MS = 2 * 60 * 60_000;
export const PENDING_NOTIFICATION_RETRY_BACKOFF_MS = 5 * 60_000;
export const PENDING_NOTIFICATION_MAX_RETRIES = 3;
export const MAX_PENDING_NOTIFICATIONS = 10;

export type PendingTriggerReason =
  | "in_sleep_window"
  | "in_resident_dnd"
  | "user_undisturbed"
  | "wake_in_flight"
  | "wake_error";

export interface PendingTriggerItem {
  triggerId: string;
  firedKey: string;
  signal: TriggerSignalInput;
  reason: PendingTriggerReason;
  enqueuedAt: number;
  retryCount: number;
  nextRetryAt: number;
}

export type PendingNotificationReason = "sleep_window" | "user_undisturbed" | "channel_error";

export interface PendingNotificationItem {
  id: string;
  payload: {
    kind: "wake";
    title: string;
    body: string;
    turnId?: string;
  };
  bypassSleepWindow?: boolean;
  channels?: string[];
  reason: PendingNotificationReason;
  createdAt: number;
  retryCount: number;
  nextRetryAt: number;
}

const OPPOSING_TRIGGER_EVENTS: Readonly<
  Record<ResidentTriggerEventKind, readonly ResidentTriggerEventKind[]>
> = {
  "place.entered": ["place.left"],
  "place.left": ["place.entered"],
  "desk.locked": ["desk.unlocked"],
  "desk.unlocked": ["desk.locked"],
  "desk.call_started": ["desk.call_ended"],
  "desk.call_ended": ["desk.call_started"],
  "phone.focus_started": ["phone.focus_ended"],
  "phone.focus_ended": ["phone.focus_started"],
  "music.started": ["music.stopped"],
  "music.stopped": ["music.started"],
  "calendar.busy_started": ["calendar.busy_ended"],
  "calendar.busy_ended": ["calendar.busy_started"],
  "routine.woke_up": ["routine.bedtime_ready"],
  "routine.bedtime_ready": ["routine.woke_up"],
  "desk.idle": [],
  "desk.active_streak": [],
  "weather.changed": [],
  "routine.low_battery": [],
  "ambient.timezone_changed": [],
  "habit.stay_up_late": [],
  "habit.unusually_quiet": ["habit.first_active"],
  "habit.first_active": ["habit.unusually_quiet"],
};

export function pendingTriggerTtlMs(eventType: ResidentTriggerEventKind): number {
  return eventType === "routine.bedtime_ready"
    ? PENDING_BEDTIME_TRIGGER_TTL_MS
    : PENDING_TRIGGER_TTL_MS;
}

const HH_MM_STRICT_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;
const TZ_SUFFIX_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

const CURSOR_SCHEDULE = "schedule:resident";
const CURSOR_FIRED = "schedule:fired_keys";
const CURSOR_BUDGET = "schedule:wake_budget";
const CURSOR_SOLITUDE_BUDGET = "schedule:solitude_budget";
const CURSOR_DND_PENDING = "schedule:dnd_pending";
const CURSOR_PENDING_TRIGGERS = "schedule:pending_triggers";
const CURSOR_PENDING_NOTIFICATIONS = "schedule:pending_notifications";

export const alarmFiredKey = (id: string) => `alarm:${id}`;
export const dailyFiredKey = (at: string, dayStr: string) => `daily:${at}:${dayStr}`;
export const triggerFiredKey = (id: string) => `trigger:${id}`;

function getLocalMinutes(epochMs: number, timeZone: string): number {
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

function parseStrictHhMmMinutes(hhmm: string): number {
  const m = HH_MM_STRICT_RE.exec(hhmm.trim());
  if (!m) return -1;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** 计算自然日 YYYY-MM-DD 的指定 HH:mm 在目标时区对应的精确 Unix 毫秒（夏令时安全） */
export function wallClockSlotMs(dayStr: string, hhmm: string, timeZone: string): number {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayStr.trim());
  const tm = HH_MM_STRICT_RE.exec(hhmm.trim());
  if (!dm || !tm) {
    throw new ScheduleError(`非法日期或时刻：${dayStr} ${hhmm}`);
  }
  return fromWallClock(
    timeZone,
    Number(dm[1]),
    Number(dm[2]),
    Number(dm[3]),
    Number(tm[1]),
    Number(tm[2]),
    0,
  );
}

/**
 * 解析一次性闹钟时间参数（epoch 毫秒 / 带时区 ISO 8601 / 本地壁钟 YYYY-MM-DD[T ]HH:mm[:ss]）。
 * 严禁把不带时区的字符串交给 Date.parse 按宿主时区猜。
 */
export function parseAlarmTimeMs(raw: unknown, timeZone: string): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? Math.floor(raw) : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (TZ_SUFFIX_RE.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const m = LOCAL_DATETIME_RE.exec(trimmed);
  if (!m) return null;
  const y = Number(m[1]);
  const mon = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const min = Number(m[5]);
  const sec = m[6] !== undefined ? Number(m[6]) : 0;
  if (h > 23 || min > 59 || sec > 59) return null;
  const check = new Date(Date.UTC(y, mon - 1, d));
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() + 1 !== mon ||
    check.getUTCDate() !== d
  ) {
    return null;
  }
  return fromWallClock(timeZone, y, mon, d, h, min, sec);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** 严格解析并校验 Psyber 提交的全量作息对象（参考 Psyche schedule.ts 口子校验，写错直接拒） */
export function parseResidentSchedule(
  raw: unknown,
  nowMs: number,
  timeZone: string,
): ResidentSchedule {
  if (!isPlainObject(raw)) {
    throw new ScheduleError("schedule 应为对象 { daily?, alarms?, dnd?, triggers? }");
  }
  for (const k of Object.keys(raw)) {
    if (!["daily", "alarms", "dnd", "triggers"].includes(k)) {
      throw new ScheduleError(`schedule 里没有 ${k} 这一项（仅支持 daily / alarms / dnd / triggers）`);
    }
  }

  const daily: ResidentDailyItem[] = [];
  if (raw.daily !== undefined) {
    if (!Array.isArray(raw.daily)) throw new ScheduleError("daily 应为数组");
    if (raw.daily.length > MAX_DAILY_ITEMS) {
      throw new ScheduleError(`daily 最多设 ${MAX_DAILY_ITEMS} 条`);
    }
    for (const item of raw.daily) {
      if (!isPlainObject(item)) throw new ScheduleError("daily 的每一项应为对象 { at, note? }");
      const at = typeof item.at === "string" ? item.at.trim() : "";
      if (!HH_MM_STRICT_RE.test(at)) {
        throw new ScheduleError(`daily 的时间「${String(item.at)}」不合法：请用 24 小时制 HH:mm（如 09:00、21:30）`);
      }
      if (item.note !== undefined && typeof item.note !== "string") {
        throw new ScheduleError("daily 的 note 应为字符串");
      }
      if (daily.some((x) => x.at === at)) {
        throw new ScheduleError(`daily 里 ${at} 重复写了两次`);
      }
      const note =
        typeof item.note === "string" && item.note.trim()
          ? item.note.trim().slice(0, MAX_SCHEDULE_NOTE_CHARS)
          : undefined;
      daily.push({ at, ...(note ? { note } : {}) });
    }
    daily.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  }

  const alarms: ResidentAlarmItem[] = [];
  if (raw.alarms !== undefined) {
    if (!Array.isArray(raw.alarms)) throw new ScheduleError("alarms 应为数组");
    if (raw.alarms.length > MAX_ALARM_ITEMS) {
      throw new ScheduleError(`alarms 最多设 ${MAX_ALARM_ITEMS} 条`);
    }
    raw.alarms.forEach((item, idx) => {
      if (!isPlainObject(item)) {
        throw new ScheduleError(`第 ${idx + 1} 个闹钟应为对象 { id?, at, note }`);
      }
      const ms = parseAlarmTimeMs(item.at, timeZone);
      if (ms === null) {
        throw new ScheduleError(
          `第 ${idx + 1} 个闹钟时间「${String(item.at)}」看不懂：请用本地时间 YYYY-MM-DD HH:mm 或 ISO 8601`,
        );
      }
      if (ms <= nowMs) {
        throw new ScheduleError(`第 ${idx + 1} 个闹钟（${localDateTime(ms, timeZone)}）已经过去了`);
      }
      const note =
        typeof item.note === "string" ? item.note.trim().slice(0, MAX_SCHEDULE_NOTE_CHARS) : "";
      if (!note) {
        throw new ScheduleError(`第 ${idx + 1} 个闹钟缺少 note（到点提醒自己的事由）`);
      }
      if (item.id !== undefined && (typeof item.id !== "string" || !item.id.trim())) {
        throw new ScheduleError(`第 ${idx + 1} 个闹钟的 id 应为非空字符串`);
      }
      const aid =
        typeof item.id === "string" && item.id.trim()
          ? item.id.trim().slice(0, 64)
          : `a${ms.toString(36)}${idx}`;
      if (alarms.some((x) => x.id === aid)) {
        throw new ScheduleError(`闹钟 id「${aid}」重复`);
      }
      let mode: ResidentAlarmMode | undefined;
      if (item.mode !== undefined) {
        if (item.mode !== "chat" && item.mode !== "solitude") {
          throw new ScheduleError(`第 ${idx + 1} 个闹钟的 mode 仅支持 chat 或 solitude`);
        }
        if (item.mode === "solitude") mode = "solitude";
      }
      alarms.push({ id: aid, at: ms, note, ...(mode ? { mode } : {}) });
    });
    alarms.sort((a, b) => a.at - b.at);
  }

  const dnd: ResidentDndRule[] = [];
  if (raw.dnd !== undefined) {
    if (!Array.isArray(raw.dnd)) throw new ScheduleError("dnd 应为数组");
    if (raw.dnd.length > MAX_DND_RULES) {
      throw new ScheduleError(`dnd 最多设 ${MAX_DND_RULES} 条`);
    }
    raw.dnd.forEach((item, idx) => {
      const label = `第 ${idx + 1} 条勿扰`;
      if (!isPlainObject(item)) throw new ScheduleError(`${label}应为对象`);
      if (!isPlainObject(item.when) || !isPlainObject(item.when.time)) {
        throw new ScheduleError(`${label}缺少 when.time（如 { from: "01:00", to: "08:30" }）`);
      }
      const from = typeof item.when.time.from === "string" ? item.when.time.from.trim() : "";
      const to = typeof item.when.time.to === "string" ? item.when.time.to.trim() : "";
      if (!HH_MM_STRICT_RE.test(from) || !HH_MM_STRICT_RE.test(to) || from === to) {
        throw new ScheduleError(
          `${label}的时段不合法：from / to 须为 24 小时制 HH:mm 且不能相同（可跨零点）`,
        );
      }
      let except: ResidentDndRule["except"];
      if (item.except !== undefined && item.except !== null) {
        if (!isPlainObject(item.except)) {
          throw new ScheduleError(`${label}的 except 应为对象（如 { urgent: true }）`);
        }
        for (const ek of Object.keys(item.except)) {
          if (ek !== "urgent") {
            throw new ScheduleError(`${label}的 except 仅支持 urgent 字段`);
          }
        }
        if (item.except.urgent !== undefined && typeof item.except.urgent !== "boolean") {
          throw new ScheduleError(`${label}的 except.urgent 须为布尔值`);
        }
        if (item.except.urgent !== undefined) {
          except = { urgent: item.except.urgent };
        }
      }
      if (item.note !== undefined && typeof item.note !== "string") {
        throw new ScheduleError(`${label}的 note 应为字符串`);
      }
      const note =
        typeof item.note === "string" && item.note.trim()
          ? item.note.trim().slice(0, MAX_SCHEDULE_NOTE_CHARS)
          : undefined;
      dnd.push({
        when: { time: { from, to } },
        ...(except ? { except } : {}),
        ...(note ? { note } : {}),
      });
    });
  }

  const triggers: ResidentTriggerRule[] = [];
  if (raw.triggers !== undefined) {
    if (!Array.isArray(raw.triggers)) throw new ScheduleError("triggers 应为数组");
    if (raw.triggers.length > MAX_TRIGGER_ITEMS) {
      throw new ScheduleError(`triggers 最多设 ${MAX_TRIGGER_ITEMS} 条`);
    }
    const validEvents = new Set<string>(RESIDENT_TRIGGER_EVENTS);
    const validCategories = new Set<string>(TRIGGER_DESK_CATEGORIES);
    const validWeatherKinds = new Set<string>(TRIGGER_WEATHER_KINDS);

    raw.triggers.forEach((item, idx) => {
      const label = `第 ${idx + 1} 条触发器`;
      if (!isPlainObject(item)) {
        throw new ScheduleError(`${label}应为对象 { id?, on, match?, between?, cooldownMin?, once?, note }`);
      }
      for (const tk of Object.keys(item)) {
        if (!["id", "on", "match", "between", "cooldownMin", "once", "note"].includes(tk)) {
          throw new ScheduleError(`${label}包含不支持的字段「${tk}」`);
        }
      }
      const onRaw = typeof item.on === "string" ? item.on.trim() : "";
      if (!validEvents.has(onRaw)) {
        throw new ScheduleError(
          `${label}的 on「${String(item.on)}」不合法，可选：${RESIDENT_TRIGGER_EVENTS.join(" / ")}`,
        );
      }
      const on = onRaw as ResidentTriggerEventKind;

      const note =
        typeof item.note === "string" ? item.note.trim().slice(0, MAX_SCHEDULE_NOTE_CHARS) : "";
      if (!note) {
        throw new ScheduleError(`${label}缺少 note（命中时提醒自己的事由）`);
      }

      if (item.id !== undefined && (typeof item.id !== "string" || !item.id.trim())) {
        throw new ScheduleError(`${label}的 id 应为非空字符串`);
      }
      const tid =
        typeof item.id === "string" && item.id.trim()
          ? item.id.trim().slice(0, 64)
          : `t${nowMs.toString(36)}${idx}`;
      if (triggers.some((x) => x.id === tid)) {
        throw new ScheduleError(`触发器 id「${tid}」重复`);
      }

      let match: ResidentTriggerMatch | undefined;
      if (item.match !== undefined && item.match !== null) {
        if (!isPlainObject(item.match)) {
          throw new ScheduleError(`${label}的 match 应为对象`);
        }
        const m = item.match;
        for (const mk of Object.keys(m)) {
          if (!["value", "minMinutes", "fromBusyMin", "category", "weatherKinds"].includes(mk)) {
            throw new ScheduleError(`${label}的 match 包含不支持的字段「${mk}」`);
          }
        }
        const parsedMatch: ResidentTriggerMatch = {};
        if (m.value !== undefined) {
          if (typeof m.value !== "string" || !m.value.trim()) {
            throw new ScheduleError(`${label}的 match.value 应为非空字符串`);
          }
          parsedMatch.value = normalizeTriggerMatchValue(on, m.value);
        }
        if (m.minMinutes !== undefined) {
          if (
            typeof m.minMinutes !== "number" ||
            !Number.isFinite(m.minMinutes) ||
            m.minMinutes < 5 ||
            m.minMinutes > 1440
          ) {
            throw new ScheduleError(`${label}的 match.minMinutes 须为 5..1440 之间的数字`);
          }
          parsedMatch.minMinutes = Math.floor(m.minMinutes);
        }
        if (m.fromBusyMin !== undefined) {
          if (
            typeof m.fromBusyMin !== "number" ||
            !Number.isFinite(m.fromBusyMin) ||
            m.fromBusyMin < 1 ||
            m.fromBusyMin > 1440
          ) {
            throw new ScheduleError(`${label}的 match.fromBusyMin 须为 1..1440 之间的数字`);
          }
          parsedMatch.fromBusyMin = Math.floor(m.fromBusyMin);
        }
        if (m.category !== undefined) {
          if (typeof m.category !== "string" || !validCategories.has(m.category.trim().toLowerCase())) {
            throw new ScheduleError(
              `${label}的 match.category 不合法，可选：${TRIGGER_DESK_CATEGORIES.join(" / ")}`,
            );
          }
          parsedMatch.category = m.category.trim().toLowerCase();
        }
        if (m.weatherKinds !== undefined) {
          if (!Array.isArray(m.weatherKinds) || m.weatherKinds.length === 0) {
            throw new ScheduleError(`${label}的 match.weatherKinds 须为非空数组`);
          }
          const normalizedKinds: string[] = [];
          for (const wk of m.weatherKinds) {
            if (typeof wk !== "string" || !validWeatherKinds.has(wk.trim().toLowerCase())) {
              throw new ScheduleError(
                `${label}的 weatherKinds 包含不支持的值「${String(wk)}」，可选：${TRIGGER_WEATHER_KINDS.join(" / ")}`,
              );
            }
            const k = wk.trim().toLowerCase();
            if (!normalizedKinds.includes(k)) normalizedKinds.push(k);
          }
          parsedMatch.weatherKinds = normalizedKinds;
        }
        if (Object.keys(parsedMatch).length > 0) {
          match = parsedMatch;
        }
      }

      if (on === "desk.active_streak" && !match?.minMinutes) {
        throw new ScheduleError(
          `${label}监听 desk.active_streak 时必须指定 match.minMinutes（如 120 或 180）`,
        );
      }

      let between: { from: string; to: string } | undefined;
      if (item.between !== undefined && item.between !== null) {
        if (!isPlainObject(item.between)) {
          throw new ScheduleError(`${label}的 between 应为对象 { from, to }`);
        }
        const from = typeof item.between.from === "string" ? item.between.from.trim() : "";
        const to = typeof item.between.to === "string" ? item.between.to.trim() : "";
        if (!HH_MM_STRICT_RE.test(from) || !HH_MM_STRICT_RE.test(to) || from === to) {
          throw new ScheduleError(
            `${label}的 between 时段不合法：from / to 须为 24 小时制 HH:mm 且不能相同`,
          );
        }
        between = { from, to };
      }

      let cooldownMin = DEFAULT_TRIGGER_COOLDOWN_MIN;
      if (item.cooldownMin !== undefined) {
        if (
          typeof item.cooldownMin !== "number" ||
          !Number.isFinite(item.cooldownMin) ||
          item.cooldownMin < MIN_TRIGGER_COOLDOWN_MIN ||
          item.cooldownMin > MAX_TRIGGER_COOLDOWN_MIN
        ) {
          throw new ScheduleError(
            `${label}的 cooldownMin 须在 ${MIN_TRIGGER_COOLDOWN_MIN}..${MAX_TRIGGER_COOLDOWN_MIN} 分钟之间`,
          );
        }
        cooldownMin = Math.floor(item.cooldownMin);
      }

      if (item.once !== undefined && typeof item.once !== "boolean") {
        throw new ScheduleError(`${label}的 once 须为布尔值`);
      }

      triggers.push({
        id: tid,
        on,
        ...(match ? { match } : {}),
        ...(between ? { between } : {}),
        cooldownMin,
        ...(item.once ? { once: true } : {}),
        note,
      });
    });
  }

  return { daily, alarms, dnd, ...(triggers.length > 0 ? { triggers } : {}) };
}

/** 判断此刻是否处于 Psyber 自己的 dnd 勿扰时段，以及用户消息是否被拦截暂缓唤醒 */
export function evaluateDnd(
  schedule: ResidentSchedule | null | undefined,
  nowMs: number,
  timeZone: string,
  opts?: { urgent?: boolean },
): DndEvaluation {
  if (!schedule || schedule.dnd.length === 0) {
    return { inDnd: false, blocked: false, endsAtMs: null, blockedEndsAtMs: null };
  }
  const today = localDay(nowMs, timeZone);
  const curMin = getLocalMinutes(nowMs, timeZone);
  let inDnd = false;
  let blocked = false;
  let endsAtMs: number | null = null;
  let blockedEndsAtMs: number | null = null;
  let matchedRule: ResidentDndRule | undefined;

  for (const rule of schedule.dnd) {
    const { from, to } = rule.when.time;
    const fromMin = parseStrictHhMmMinutes(from);
    const toMin = parseStrictHhMmMinutes(to);
    if (fromMin < 0 || toMin < 0 || fromMin === toMin) continue;

    let active = false;
    let ruleEndMs = 0;
    if (fromMin < toMin) {
      if (curMin >= fromMin && curMin < toMin) {
        active = true;
        ruleEndMs = wallClockSlotMs(today, to, timeZone);
      }
    } else {
      // 跨零点（如 23:30 – 07:30）
      if (curMin >= fromMin) {
        active = true;
        ruleEndMs = wallClockSlotMs(addCalendarDays(today, 1), to, timeZone);
      } else if (curMin < toMin) {
        active = true;
        ruleEndMs = wallClockSlotMs(today, to, timeZone);
      }
    }

    if (!active) continue;
    inDnd = true;
    const ruleAllows =
      rule.except?.urgent === false ||
      (rule.except?.urgent === true && opts?.urgent === true);
    if (!ruleAllows) {
      blocked = true;
      matchedRule = rule;
      if (blockedEndsAtMs === null || ruleEndMs > blockedEndsAtMs) {
        blockedEndsAtMs = ruleEndMs;
      }
    } else if (!matchedRule) {
      matchedRule = rule;
    }
    if (endsAtMs === null || ruleEndMs > endsAtMs) {
      endsAtMs = ruleEndMs;
    }
  }

  return { inDnd, blocked, endsAtMs, blockedEndsAtMs, ...(matchedRule ? { matchedRule } : {}) };
}

/** 过滤掉已触发过的一次性闹钟与一次性触发器，返回现行有效作息 */
export function filterActiveAlarms(
  schedule: ResidentSchedule,
  firedKeys: Readonly<Record<string, number>>,
): ResidentSchedule {
  const activeTriggers = (schedule.triggers ?? []).filter(
    (t) => !(t.once && firedKeys[triggerFiredKey(t.id)] !== undefined),
  );
  return {
    ...schedule,
    alarms: schedule.alarms.filter((a) => firedKeys[alarmFiredKey(a.id)] === undefined),
    ...(activeTriggers.length > 0 ? { triggers: activeTriggers } : {}),
  };
}

/** 判断某时刻是否落在 HH:mm 时段内（支持跨零点，如 22:00 – 02:00） */
function isWithinHhMmRange(nowMs: number, timeZone: string, range: { from: string; to: string }): boolean {
  const fromMin = parseStrictHhMmMinutes(range.from);
  const toMin = parseStrictHhMmMinutes(range.to);
  if (fromMin < 0 || toMin < 0 || fromMin === toMin) return false;
  const curMin = getLocalMinutes(nowMs, timeZone);
  if (fromMin < toMin) {
    return curMin >= fromMin && curMin < toMin;
  }
  return curMin >= fromMin || curMin < toMin;
}

export interface TriggerMatchDecision {
  rule: ResidentTriggerRule;
  firedKey: string;
  matched: boolean;
  skipReason?: string;
}

/**
 * 评估一条感知信号是否命中 Psyber 自己写进 schedule.triggers 的条件规则（纯确定性，绝无内置管家规则）。
 * 返回每条同类型规则的判定明细，便于直接落盘到 perception.jsonl 调试日志。
 */
const DESK_AWAY_TRIGGER_TYPES = new Set<ResidentTriggerEventKind>(["desk.idle", "desk.locked"]);
/** 离桌同类触发器（desk.idle 与 desk.locked）共享短冷却，避免“先空闲后锁屏”几分钟内背靠背双醒 */
const DESK_AWAY_SHARED_COOLDOWN_MS = 60 * 60_000;
/** 单个 habit.unusually_quiet 高频窗最长跨度 150m（3h 窗中点至窗末+60m），最小冷却 180m 防同窗双醒 */
const HABIT_QUIET_MIN_WINDOW_COOLDOWN_MS = 180 * 60_000;

function getHabitLogicalDay(epochMs: number, timeZone: string): string {
  const dtStr = localDateTime(epochMs, timeZone); // YYYY-MM-DD HH:mm
  const dayStr = dtStr.slice(0, 10);
  const hh = Number(dtStr.slice(11, 13)) || 0;
  return hh < 4 ? addCalendarDays(dayStr, -1) : dayStr;
}

export function evaluateMatchingTriggers(opts: {
  record: ResidentScheduleRecord | null;
  firedKeys: Readonly<Record<string, number>>;
  signal: TriggerSignalInput;
  nowMs: number;
  timeZone: string;
}): TriggerMatchDecision[] {
  const { record, firedKeys, signal, nowMs, timeZone } = opts;
  if (!record || !record.schedule.triggers?.length) return [];

  const decisions: TriggerMatchDecision[] = [];
  for (const rule of record.schedule.triggers) {
    if (rule.on !== signal.eventType) continue;
    const key = triggerFiredKey(rule.id);
    const lastFired = firedKeys[key];

    if (rule.once && lastFired !== undefined) {
      decisions.push({ rule, firedKey: key, matched: false, skipReason: "once_already_fired" });
      continue;
    }

    if (
      rule.on === "habit.stay_up_late" &&
      lastFired !== undefined &&
      getHabitLogicalDay(lastFired, timeZone) === getHabitLogicalDay(nowMs, timeZone)
    ) {
      decisions.push({
        rule,
        firedKey: key,
        matched: false,
        skipReason: "habit_once_per_logical_day",
      });
      continue;
    }

    const effectiveCooldownMs =
      rule.on === "habit.unusually_quiet"
        ? Math.max(rule.cooldownMin * 60_000, HABIT_QUIET_MIN_WINDOW_COOLDOWN_MS)
        : rule.cooldownMin * 60_000;
    if (lastFired !== undefined && nowMs - lastFired < effectiveCooldownMs) {
      decisions.push({ rule, firedKey: key, matched: false, skipReason: "cooldown" });
      continue;
    }

    if (DESK_AWAY_TRIGGER_TYPES.has(rule.on)) {
      const siblingRecentlyFired = record.schedule.triggers.some((other) => {
        if (other.id === rule.id || !DESK_AWAY_TRIGGER_TYPES.has(other.on)) return false;
        const otherLast = firedKeys[triggerFiredKey(other.id)];
        return otherLast !== undefined && nowMs - otherLast < DESK_AWAY_SHARED_COOLDOWN_MS;
      });
      if (siblingRecentlyFired) {
        decisions.push({ rule, firedKey: key, matched: false, skipReason: "desk_away_shared_cooldown" });
        continue;
      }
    }

    if (rule.between && !isWithinHhMmRange(nowMs, timeZone, rule.between)) {
      decisions.push({ rule, firedKey: key, matched: false, skipReason: "outside_between_window" });
      continue;
    }

    const m = rule.match;
    if (m) {
      if (m.value !== undefined) {
        // 运行时也归一化，确保修复前已落盘的中文 match.value（如 "在家"）无需重写即可命中 "home"
        const expectedVal = normalizeTriggerMatchValue(rule.on, m.value);
        const sigVal = signal.value ? normalizeTriggerMatchValue(rule.on, signal.value) : "";
        if (sigVal !== expectedVal) {
          decisions.push({ rule, firedKey: key, matched: false, skipReason: "value_mismatch" });
          continue;
        }
      }
      if (m.minMinutes !== undefined) {
        const sigMin = signal.minutes ?? 0;
        if (sigMin < m.minMinutes) {
          decisions.push({ rule, firedKey: key, matched: false, skipReason: "min_minutes_not_met" });
          continue;
        }
      }
      if (m.fromBusyMin !== undefined) {
        const sigBusy = signal.fromBusyMin ?? 0;
        if (sigBusy < m.fromBusyMin) {
          decisions.push({ rule, firedKey: key, matched: false, skipReason: "from_busy_not_met" });
          continue;
        }
      }
      if (m.category !== undefined && m.category !== "any") {
        const curCat = signal.category?.toLowerCase();
        const domCat = signal.dominantCategory?.toLowerCase();
        if (curCat !== m.category && domCat !== m.category) {
          decisions.push({ rule, firedKey: key, matched: false, skipReason: "category_mismatch" });
          continue;
        }
      }
      if (m.weatherKinds !== undefined && m.weatherKinds.length > 0) {
        const sigKinds = new Set((signal.weatherKinds ?? []).map((k) => k.toLowerCase()));
        const hit = m.weatherKinds.some((k) => sigKinds.has(k.toLowerCase()));
        if (!hit) {
          decisions.push({ rule, firedKey: key, matched: false, skipReason: "weather_kind_mismatch" });
          continue;
        }
      }
    }

    decisions.push({ rule, firedKey: key, matched: true });
  }

  return decisions;
}

/** 找出此刻已到点且未触发的闹钟与每日定点（严格校验 t >= record.updatedAt，刚写过去的点不补响） */
export function findPendingDue(
  record: ResidentScheduleRecord | null,
  firedKeys: Readonly<Record<string, number>>,
  nowMs: number,
  timeZone: string,
  lastInteractionMs: number | null,
): DueScheduleItem[] {
  if (!record) return [];
  const active = filterActiveAlarms(record.schedule, firedKeys);
  const out: DueScheduleItem[] = [];

  const isAwakeAt = (dueMs: number) =>
    lastInteractionMs !== null && lastInteractionMs >= dueMs - AWAKE_WINDOW_MS;

  for (const a of active.alarms) {
    if (a.at <= nowMs && nowMs - a.at <= ONE_SHOT_GRACE_MS) {
      out.push({
        by: "alarm",
        key: alarmFiredKey(a.id),
        dueMs: a.at,
        note: a.note,
        ...(a.mode ? { mode: a.mode } : {}),
        awakeAtDue: isAwakeAt(a.at),
      });
    }
  }

  const today = localDay(nowMs, timeZone);
  const yesterday = addCalendarDays(today, -1);
  // 同时扫描昨日与今日，避免 23:55 之类的每日定点跨零点后丢失 60 分钟宽容期
  for (const dayStr of [yesterday, today]) {
    for (const d of active.daily) {
      const slotMs = wallClockSlotMs(dayStr, d.at, timeZone);
      const key = dailyFiredKey(d.at, dayStr);
      if (
        slotMs <= nowMs &&
        slotMs >= record.updatedAt &&
        nowMs - slotMs <= DAILY_GRACE_MS &&
        firedKeys[key] === undefined
      ) {
        out.push({
          by: "daily",
          key,
          dueMs: slotMs,
          ...(d.note ? { note: d.note } : {}),
          awakeAtDue: isAwakeAt(slotMs),
        });
      }
    }
  }

  return out.sort((a, b) => a.dueMs - b.dueMs);
}

/** 计算下一次排定的闹钟或每日定点（用于展示与上下文提示） */
export function computeNextWake(
  record: ResidentScheduleRecord | null,
  firedKeys: Readonly<Record<string, number>>,
  nowMs: number,
  timeZone: string,
): NextWakeInfo | null {
  if (!record) return null;
  const active = filterActiveAlarms(record.schedule, firedKeys);
  const candidates: NextWakeInfo[] = [];

  for (const a of active.alarms) {
    if (a.at > nowMs) {
      candidates.push({
        by: "alarm",
        dueMs: a.at,
        note: a.note,
        ...(a.mode ? { mode: a.mode } : {}),
      });
    }
  }

  const today = localDay(nowMs, timeZone);
  const tomorrow = addCalendarDays(today, 1);
  for (const d of active.daily) {
    const todaySlot = wallClockSlotMs(today, d.at, timeZone);
    const alreadyFiredToday = firedKeys[dailyFiredKey(d.at, today)] !== undefined;
    if (todaySlot > nowMs && !alreadyFiredToday) {
      candidates.push({ by: "daily", dueMs: todaySlot, ...(d.note ? { note: d.note } : {}) });
    } else {
      candidates.push({
        by: "daily",
        dueMs: wallClockSlotMs(tomorrow, d.at, timeZone),
        ...(d.note ? { note: d.note } : {}),
      });
    }
  }

  candidates.sort((a, b) => a.dueMs - b.dueMs);
  return candidates[0] ?? null;
}

/** 计算距离下一个调度事件（到点闹钟/定点、暂缓触发器/通知、或 dnd/睡眠窗结束时刻）的毫秒数 */
export function computeNextScheduleDelayMs(
  record: ResidentScheduleRecord | null,
  firedKeys: Readonly<Record<string, number>>,
  dndPending: DndPendingState | null,
  nowMs: number,
  timeZone: string,
  opts?: {
    pendingTriggers?: readonly PendingTriggerItem[];
    pendingNotifications?: readonly PendingNotificationItem[];
    inSleepWindow?: boolean;
    sleepEndsAtMs?: number | null;
    userUndisturbed?: boolean;
    proactiveEnabled?: boolean;
  },
): number | null {
  let nearestMs: number | null = null;
  const consider = (ms: number) => {
    if (nearestMs === null || ms < nearestMs) nearestMs = ms;
  };

  const dndEval = evaluateDnd(record?.schedule, nowMs, timeZone);

  if (dndPending) {
    if (!dndEval.blocked) {
      return 0;
    }
    if (dndEval.blockedEndsAtMs !== null) {
      consider(dndEval.blockedEndsAtMs);
    }
  }

  if (record) {
    const due = findPendingDue(record, firedKeys, nowMs, timeZone, null);
    if (due.length > 0) return 0;
    const next = computeNextWake(record, firedKeys, nowMs, timeZone);
    if (next) consider(next.dueMs);
  }

  const inSleepWindow = Boolean(opts?.inSleepWindow);
  const sleepEndsAtMs = opts?.sleepEndsAtMs ?? null;
  const userUndisturbed = Boolean(opts?.userUndisturbed);
  const proactiveEnabled = opts?.proactiveEnabled ?? true;

  if (opts?.pendingTriggers && opts.pendingTriggers.length > 0 && proactiveEnabled) {
    if (!userUndisturbed) {
      if (inSleepWindow) {
        if (sleepEndsAtMs !== null && sleepEndsAtMs > nowMs) {
          consider(sleepEndsAtMs);
        }
      } else if (dndEval.inDnd) {
        if (dndEval.endsAtMs !== null && dndEval.endsAtMs > nowMs) {
          consider(dndEval.endsAtMs);
        }
      } else {
        for (const item of opts.pendingTriggers) {
          consider(Math.max(nowMs, item.nextRetryAt));
        }
      }
    }
  }

  if (opts?.pendingNotifications && opts.pendingNotifications.length > 0) {
    if (!userUndisturbed) {
      for (const item of opts.pendingNotifications) {
        if (inSleepWindow && !item.bypassSleepWindow) {
          if (sleepEndsAtMs !== null && sleepEndsAtMs > nowMs) {
            consider(sleepEndsAtMs);
          }
        } else {
          consider(Math.max(nowMs, item.nextRetryAt));
        }
      }
    }
  }

  if (nearestMs === null) return null;
  return Math.max(0, nearestMs - nowMs);
}

/** 格式化为紧凑时刻：今日仅 HH:mm，跨日带 MM-DD HH:mm */
export function formatCompactTime(epochMs: number, nowMs: number, timeZone: string): string {
  const full = localDateTime(epochMs, timeZone); // YYYY-MM-DD HH:mm
  if (localDay(epochMs, timeZone) === localDay(nowMs, timeZone)) {
    return full.slice(11);
  }
  return full.slice(5);
}

/** 渲染 Dynamic Tail 客观作息摘要行（没排作息且无待消费信息时返回 null） */
export function renderScheduleContextLine(opts: {
  record: ResidentScheduleRecord | null;
  firedKeys: Readonly<Record<string, number>>;
  nowMs: number;
  timeZone: string;
  budgetUsed: number;
  budgetLimit: number;
  proactiveEnabled: boolean;
}): string | null {
  const { record, firedKeys, nowMs, timeZone, budgetUsed, budgetLimit, proactiveEnabled } = opts;
  if (!record) return null;
  const parts: string[] = [];
  const next = computeNextWake(record, firedKeys, nowMs, timeZone);
  if (next) {
    const label = next.by === "alarm" ? "闹钟" : "定点";
    parts.push(
      `下次 ${formatCompactTime(next.dueMs, nowMs, timeZone)}（${label}${next.note ? `：${next.note}` : ""}）`,
    );
  } else {
    parts.push("当前无待响闹钟");
  }
  const active = filterActiveAlarms(record.schedule, firedKeys);
  const triggerCount = active.triggers?.length ?? 0;
  if (triggerCount > 0) {
    parts.push(`条件触发器 ${triggerCount} 条`);
  }
  const dndEval = evaluateDnd(record.schedule, nowMs, timeZone);
  if (dndEval.inDnd) {
    parts.push(
      `正处自设勿扰时段${dndEval.matchedRule?.note ? `（${dndEval.matchedRule.note}）` : ""}`,
    );
  }
  parts.push(`今日主动唤醒额度 ${budgetUsed}/${budgetLimit}`);
  if (!proactiveEnabled) {
    parts.push("主动唤醒总开关已暂停");
  }
  return `<schedule>${parts.join(" · ")}</schedule>`;
}

/** 当用户正在对话时恰好有自约闹钟/定点到点，渲染客观递送提示 */
export function renderDeliveredDueBlock(
  dues: readonly DueScheduleItem[],
  nowMs: number,
  timeZone: string,
): string | null {
  if (dues.length === 0) return null;
  const lines = dues.map((d) => {
    const label = d.by === "alarm" ? "一次性闹钟" : "每日定点";
    return `- ${label}（约在 ${formatCompactTime(d.dueMs, nowMs, timeZone)}）${d.note ? `：${d.note}` : ""}`;
  });
  return `<schedule_due note="以下自约时刻已到点，本次随当前对话自然递送，不扣唤醒额度">\n${lines.join("\n")}\n</schedule_due>`;
}

/**
 * 基于 CursorStorage（如 EventStore 的 task_cursors）的轻量持久化封装：
 * - 独立于 config.json，严格维持 Psyber 自主作息与用户护栏分离。
 */
export class ResidentScheduleStore {
  constructor(private readonly cursors: CursorStorage) {}

  readRecord(): ResidentScheduleRecord | null {
    const raw = this.cursors.getCursor(CURSOR_SCHEDULE);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainObject(parsed) || !isPlainObject(parsed.schedule)) return null;
      const sched = parsed.schedule as Record<string, unknown>;
      const triggers = Array.isArray(sched.triggers)
        ? (sched.triggers as ResidentTriggerRule[])
        : [];
      return {
        schedule: {
          daily: Array.isArray(sched.daily) ? (sched.daily as ResidentDailyItem[]) : [],
          alarms: Array.isArray(sched.alarms) ? (sched.alarms as ResidentAlarmItem[]) : [],
          dnd: Array.isArray(sched.dnd) ? (sched.dnd as ResidentDndRule[]) : [],
          ...(triggers.length > 0 ? { triggers } : {}),
        },
        why: typeof parsed.why === "string" ? parsed.why : "",
        updatedAt: typeof parsed.updatedAt === "number" && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
      };
    } catch {
      return null;
    }
  }

  saveRecord(record: ResidentScheduleRecord): void {
    this.cursors.setCursor(CURSOR_SCHEDULE, JSON.stringify(record));
  }

  readFiredKeys(nowMs?: number): Record<string, number> {
    const raw = this.cursors.getCursor(CURSOR_FIRED);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainObject(parsed)) return {};
      const out: Record<string, number> = {};
      const dailyCutoff = nowMs !== undefined ? nowMs - 7 * 24 * 3600_000 : 0;
      // 一次性闹钟与条件触发器（含 once）保留 90 天防重复触发
      const persistentCutoff = nowMs !== undefined ? nowMs - 90 * 24 * 3600_000 : 0;
      for (const [k, v] of Object.entries(parsed)) {
        const cutoff = k.startsWith("daily:") ? dailyCutoff : persistentCutoff;
        if (typeof v === "number" && Number.isFinite(v) && v >= cutoff) {
          out[k] = v;
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  markFired(keys: string | readonly string[], nowMs: number): void {
    const list = typeof keys === "string" ? [keys] : keys;
    if (list.length === 0) return;
    const map = this.readFiredKeys(nowMs);
    for (const k of list) {
      map[k] = nowMs;
    }
    this.cursors.setCursor(CURSOR_FIRED, JSON.stringify(map));
  }

  getBudgetUsedToday(todayStr: string): number {
    const raw = this.cursors.getCursor(CURSOR_BUDGET);
    if (!raw) return 0;
    try {
      const parsed = JSON.parse(raw) as { day?: unknown; used?: unknown };
      if (parsed.day === todayStr && typeof parsed.used === "number" && Number.isFinite(parsed.used)) {
        return Math.max(0, Math.floor(parsed.used));
      }
      return 0;
    } catch {
      return 0;
    }
  }

  incrementBudgetUsedToday(todayStr: string): number {
    const next = this.getBudgetUsedToday(todayStr) + 1;
    this.cursors.setCursor(CURSOR_BUDGET, JSON.stringify({ day: todayStr, used: next }));
    return next;
  }

  getSolitudeBudgetUsedToday(todayStr: string): number {
    const raw = this.cursors.getCursor(CURSOR_SOLITUDE_BUDGET);
    if (!raw) return 0;
    try {
      const parsed = JSON.parse(raw) as { day?: unknown; used?: unknown };
      if (parsed.day === todayStr && typeof parsed.used === "number" && Number.isFinite(parsed.used)) {
        return Math.max(0, Math.floor(parsed.used));
      }
      return 0;
    } catch {
      return 0;
    }
  }

  incrementSolitudeBudgetUsedToday(todayStr: string): number {
    const next = this.getSolitudeBudgetUsedToday(todayStr) + 1;
    this.cursors.setCursor(CURSOR_SOLITUDE_BUDGET, JSON.stringify({ day: todayStr, used: next }));
    return next;
  }

  /** 增量追加一条一次性闹钟（保留现有 daily / dnd / triggers / 其他未响闹钟，不重置 updatedAt） */
  addOneShotAlarm(opts: {
    inMinutes?: number;
    at?: string | number;
    note: string;
    mode?: ResidentAlarmMode;
    nowMs: number;
    timeZone: string;
  }): ResidentAlarmItem {
    const note = typeof opts.note === "string" ? opts.note.trim().slice(0, MAX_SCHEDULE_NOTE_CHARS) : "";
    if (!note) {
      throw new ScheduleError("addAlarm 缺少 note（到点提醒自己的事由）");
    }
    const hasInMin = opts.inMinutes !== undefined && opts.inMinutes !== null;
    const hasAt = opts.at !== undefined && opts.at !== null && String(opts.at).trim() !== "";
    if (hasInMin && hasAt) {
      throw new ScheduleError("addAlarm 的 inMinutes 与 at 只需填一个");
    }
    if (!hasInMin && !hasAt) {
      throw new ScheduleError("addAlarm 须提供 inMinutes（几分钟后）或 at（具体未来时刻）");
    }
    let atMs: number;
    if (hasInMin) {
      if (
        typeof opts.inMinutes !== "number" ||
        !Number.isFinite(opts.inMinutes) ||
        opts.inMinutes < 1 ||
        opts.inMinutes > 10_080
      ) {
        throw new ScheduleError("addAlarm.inMinutes 须为 1..10080 分钟之间的数字（最多 7 天）");
      }
      atMs = opts.nowMs + Math.round(opts.inMinutes) * 60_000;
    } else {
      const parsed = parseAlarmTimeMs(opts.at, opts.timeZone);
      if (parsed === null) {
        throw new ScheduleError(
          `addAlarm.at「${String(opts.at)}」看不懂：请用本地时间 YYYY-MM-DD HH:mm 或 ISO 8601`,
        );
      }
      if (parsed <= opts.nowMs) {
        throw new ScheduleError(`闹钟时间（${localDateTime(parsed, opts.timeZone)}）已经过去了`);
      }
      atMs = parsed;
    }
    let mode: ResidentAlarmMode | undefined;
    if (opts.mode !== undefined) {
      if (opts.mode !== "chat" && opts.mode !== "solitude") {
        throw new ScheduleError("addAlarm.mode 仅支持 chat 或 solitude");
      }
      if (opts.mode === "solitude") mode = "solitude";
    }

    const existing = this.readRecord();
    const fired = this.readFiredKeys(opts.nowMs);
    const active = existing
      ? filterActiveAlarms(existing.schedule, fired)
      : { daily: [], alarms: [], dnd: [] };
    if (active.alarms.length >= MAX_ALARM_ITEMS) {
      throw new ScheduleError(`alarms 最多设 ${MAX_ALARM_ITEMS} 条，请先清理旧闹钟`);
    }
    let aid = `a${atMs.toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    while (active.alarms.some((x) => x.id === aid)) {
      aid = `a${atMs.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    }
    const item: ResidentAlarmItem = {
      id: aid,
      at: atMs,
      note,
      ...(mode ? { mode } : {}),
    };
    const nextAlarms = [...active.alarms, item].sort((a, b) => a.at - b.at);
    this.saveRecord({
      schedule: {
        daily: active.daily,
        alarms: nextAlarms,
        dnd: active.dnd,
        ...(active.triggers && active.triggers.length > 0 ? { triggers: active.triggers } : {}),
      },
      why: existing?.why || "临时自约闹钟",
      updatedAt: existing ? existing.updatedAt : opts.nowMs,
    });
    return item;
  }

  readDndPending(): DndPendingState | null {
    const raw = this.cursors.getCursor(CURSOR_DND_PENDING);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainObject(parsed)) return null;
      if (
        typeof parsed.sinceMs === "number" &&
        typeof parsed.count === "number" &&
        parsed.count > 0 &&
        typeof parsed.latestEventId === "string"
      ) {
        return {
          sinceMs: parsed.sinceMs,
          count: parsed.count,
          latestEventId: parsed.latestEventId,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  recordDndDeferredMessage(eventId: string, nowMs: number): DndPendingState {
    const prev = this.readDndPending();
    const next: DndPendingState = prev
      ? { sinceMs: prev.sinceMs, count: prev.count + 1, latestEventId: eventId }
      : { sinceMs: nowMs, count: 1, latestEventId: eventId };
    this.cursors.setCursor(CURSOR_DND_PENDING, JSON.stringify(next));
    return next;
  }

  clearDndPending(): void {
    this.cursors.setCursor(CURSOR_DND_PENDING, "");
  }

  /** 仅当暂缓队列末条事件仍为 expectedLatestEventId 时清理，防并发新消息被误清 */
  clearDndPendingIfMatch(expectedLatestEventId: string): boolean {
    const cur = this.readDndPending();
    if (!cur || cur.latestEventId !== expectedLatestEventId) return false;
    this.clearDndPending();
    return true;
  }

  readPendingTriggers(nowMs: number): PendingTriggerItem[] {
    const raw = this.cursors.getCursor(CURSOR_PENDING_TRIGGERS);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      const valid: PendingTriggerItem[] = [];
      let changed = false;
      for (const item of parsed) {
        if (!isPlainObject(item)) {
          changed = true;
          continue;
        }
        const triggerId = typeof item.triggerId === "string" ? item.triggerId : "";
        const firedKey = typeof item.firedKey === "string" ? item.firedKey : "";
        const sig = isPlainObject(item.signal) ? (item.signal as unknown as TriggerSignalInput) : null;
        const reason = typeof item.reason === "string" ? (item.reason as PendingTriggerReason) : null;
        const enqueuedAt = typeof item.enqueuedAt === "number" ? item.enqueuedAt : NaN;
        const retryCount = typeof item.retryCount === "number" ? item.retryCount : 0;
        const nextRetryAt = typeof item.nextRetryAt === "number" ? item.nextRetryAt : enqueuedAt;
        if (
          !triggerId ||
          !firedKey ||
          !sig ||
          typeof sig.eventType !== "string" ||
          typeof sig.at !== "number" ||
          !reason ||
          !Number.isFinite(enqueuedAt)
        ) {
          changed = true;
          continue;
        }
        const ttl = pendingTriggerTtlMs(sig.eventType);
        if (nowMs - sig.at > ttl || retryCount > PENDING_TRIGGER_MAX_RETRIES) {
          changed = true;
          continue;
        }
        valid.push({
          triggerId,
          firedKey,
          signal: sig,
          reason,
          enqueuedAt,
          retryCount,
          nextRetryAt,
        });
      }
      if (changed) {
        this.writePendingTriggers(valid);
      }
      return valid;
    } catch {
      return [];
    }
  }

  private writePendingTriggers(items: readonly PendingTriggerItem[]): void {
    this.cursors.setCursor(CURSOR_PENDING_TRIGGERS, items.length > 0 ? JSON.stringify(items) : "");
  }

  enqueuePendingTrigger(item: PendingTriggerItem, nowMs: number): void {
    const cur = this.readPendingTriggers(nowMs);
    if (cur.some((x) => x.triggerId === item.triggerId && x.signal.at > item.signal.at)) {
      return;
    }
    const opposing = OPPOSING_TRIGGER_EVENTS[item.signal.eventType] ?? [];
    const next = cur.filter(
      (x) => x.triggerId !== item.triggerId && !opposing.includes(x.signal.eventType),
    );
    next.push(item);
    const trimmed = next.length > MAX_PENDING_TRIGGERS ? next.slice(-MAX_PENDING_TRIGGERS) : next;
    this.writePendingTriggers(trimmed);
  }

  /** 新边沿信号到达时，剔除队列中已被对立信号反转（或同域位置变更）的过时暂缓项 */
  supersedePendingTriggersBySignal(signal: TriggerSignalInput, nowMs: number): void {
    const cur = this.readPendingTriggers(nowMs);
    if (cur.length === 0) return;
    const opposing = OPPOSING_TRIGGER_EVENTS[signal.eventType] ?? [];
    const filtered = cur.filter((x) => {
      if (x.signal.at > signal.at) return true;
      if (opposing.includes(x.signal.eventType)) return false;
      if (
        signal.eventType === "place.entered" &&
        x.signal.eventType === "place.entered" &&
        signal.value &&
        x.signal.value &&
        signal.value !== x.signal.value
      ) {
        return false;
      }
      return true;
    });
    if (filtered.length !== cur.length) {
      this.writePendingTriggers(filtered);
    }
  }

  removePendingTrigger(triggerId: string, expectedSignalAt?: number): void {
    const raw = this.cursors.getCursor(CURSOR_PENDING_TRIGGERS);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      const filtered = parsed.filter((x) => {
        if (!isPlainObject(x)) return false;
        if (x.triggerId !== triggerId) return true;
        if (
          expectedSignalAt !== undefined &&
          isPlainObject(x.signal) &&
          x.signal.at !== expectedSignalAt
        ) {
          return true;
        }
        return false;
      });
      this.writePendingTriggers(filtered as PendingTriggerItem[]);
    } catch {
      this.writePendingTriggers([]);
    }
  }

  prunePendingTriggers(nowMs: number, keep: (item: PendingTriggerItem) => boolean): PendingTriggerItem[] {
    const cur = this.readPendingTriggers(nowMs);
    if (cur.length === 0) return [];
    const next = cur.filter(keep);
    if (next.length !== cur.length) {
      this.writePendingTriggers(next);
    }
    return next;
  }

  readPendingNotifications(nowMs: number): PendingNotificationItem[] {
    const raw = this.cursors.getCursor(CURSOR_PENDING_NOTIFICATIONS);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      const valid: PendingNotificationItem[] = [];
      let changed = false;
      for (const item of parsed) {
        if (!isPlainObject(item) || !isPlainObject(item.payload)) {
          changed = true;
          continue;
        }
        const id = typeof item.id === "string" ? item.id : "";
        const createdAt = typeof item.createdAt === "number" ? item.createdAt : NaN;
        const retryCount = typeof item.retryCount === "number" ? item.retryCount : 0;
        const nextRetryAt = typeof item.nextRetryAt === "number" ? item.nextRetryAt : createdAt;
        const reason =
          typeof item.reason === "string" ? (item.reason as PendingNotificationReason) : null;
        if (
          !id ||
          !reason ||
          !Number.isFinite(createdAt) ||
          nowMs - createdAt > PENDING_NOTIFICATION_TTL_MS ||
          retryCount > PENDING_NOTIFICATION_MAX_RETRIES
        ) {
          changed = true;
          continue;
        }
        valid.push(item as unknown as PendingNotificationItem);
      }
      if (changed) {
        this.writePendingNotifications(valid);
      }
      return valid;
    } catch {
      return [];
    }
  }

  private writePendingNotifications(items: readonly PendingNotificationItem[]): void {
    this.cursors.setCursor(
      CURSOR_PENDING_NOTIFICATIONS,
      items.length > 0 ? JSON.stringify(items) : "",
    );
  }

  enqueuePendingNotification(item: PendingNotificationItem, nowMs: number): void {
    const cur = this.readPendingNotifications(nowMs).filter((x) => x.id !== item.id);
    cur.push(item);
    const trimmed =
      cur.length > MAX_PENDING_NOTIFICATIONS ? cur.slice(-MAX_PENDING_NOTIFICATIONS) : cur;
    this.writePendingNotifications(trimmed);
  }

  removePendingNotification(id: string): void {
    const raw = this.cursors.getCursor(CURSOR_PENDING_NOTIFICATIONS);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      const filtered = parsed.filter((x) => isPlainObject(x) && x.id !== id);
      this.writePendingNotifications(filtered as PendingNotificationItem[]);
    } catch {
      this.writePendingNotifications([]);
    }
  }

  clearPendingNotifications(): void {
    this.writePendingNotifications([]);
  }

  buildReadOnlyView(opts: {
    nowMs: number;
    timeZone: string;
    dailyWakeBudget: number;
  }): ResidentScheduleView {
    const { nowMs, timeZone, dailyWakeBudget } = opts;
    const record = this.readRecord();
    const fired = this.readFiredKeys(nowMs);
    const today = localDay(nowMs, timeZone);
    const used = this.getBudgetUsedToday(today);
    const pending = this.readDndPending();

    if (!record) {
      return {
        schedule: null,
        why: null,
        updatedAt: null,
        nextWake: null,
        budget: { used, limit: dailyWakeBudget },
        inDnd: false,
        dndEndsAtMs: null,
        dndPendingCount: pending?.count ?? 0,
      };
    }

    const active = filterActiveAlarms(record.schedule, fired);
    const next = computeNextWake(record, fired, nowMs, timeZone);
    const dndEval = evaluateDnd(active, nowMs, timeZone);

    return {
      schedule: {
        daily: active.daily,
        alarms: active.alarms.map((a) => ({
          id: a.id,
          at: a.at,
          atText: localDateTime(a.at, timeZone),
          note: a.note,
          ...(a.mode ? { mode: a.mode } : {}),
        })),
        dnd: active.dnd,
        triggers: (active.triggers ?? []).map((t) => {
          const lastFiredAt = fired[triggerFiredKey(t.id)];
          return {
            ...t,
            ...(lastFiredAt !== undefined ? { lastFiredAt } : {}),
          };
        }),
      },
      why: record.why,
      updatedAt: record.updatedAt,
      nextWake: next
        ? {
            by: next.by,
            dueMs: next.dueMs,
            dueText: formatCompactTime(next.dueMs, nowMs, timeZone),
            ...(next.note ? { note: next.note } : {}),
            ...(next.mode ? { mode: next.mode } : {}),
          }
        : null,
      budget: { used, limit: dailyWakeBudget },
      inDnd: dndEval.inDnd,
      dndEndsAtMs: dndEval.endsAtMs,
      dndPendingCount: pending?.count ?? 0,
    };
  }
}
