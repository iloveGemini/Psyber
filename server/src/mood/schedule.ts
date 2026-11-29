import { addCalendarDays, fromWallClock, localDateTime, localDay } from "../core/clock.ts";

export class ScheduleError extends Error {}

export interface ResidentDailyItem {
  /** 24 小时制 HH:mm（实例本地时区，如 "21:30"） */
  at: string;
  /** 到点事由（可选，最多 240 字） */
  note?: string;
}

export interface ResidentAlarmItem {
  /** 唯一标识（用于去重与保留已有闹钟） */
  id: string;
  /** 触发时间戳（Unix 毫秒） */
  at: number;
  /** 到点事由（最多 240 字） */
  note: string;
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

export interface ResidentSchedule {
  daily: ResidentDailyItem[];
  alarms: ResidentAlarmItem[];
  dnd: ResidentDndRule[];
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
  /** 到点时是否正处于活跃对话窗口（30 分钟内有互动），醒着时不扣每日唤醒额度 */
  awakeAtDue: boolean;
}

export interface NextWakeInfo {
  by: "alarm" | "daily";
  dueMs: number;
  note?: string;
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
    alarms: Array<{ id: string; at: number; atText: string; note: string }>;
    dnd: ResidentDndRule[];
  } | null;
  why: string | null;
  updatedAt: number | null;
  nextWake: { by: "alarm" | "daily"; dueMs: number; dueText: string; note?: string } | null;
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
export const MAX_SCHEDULE_NOTE_CHARS = 240;

const HH_MM_STRICT_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;
const TZ_SUFFIX_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

const CURSOR_SCHEDULE = "schedule:resident";
const CURSOR_FIRED = "schedule:fired_keys";
const CURSOR_BUDGET = "schedule:wake_budget";
const CURSOR_DND_PENDING = "schedule:dnd_pending";

export const alarmFiredKey = (id: string) => `alarm:${id}`;
export const dailyFiredKey = (at: string, dayStr: string) => `daily:${at}:${dayStr}`;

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
    throw new ScheduleError("schedule 应为对象 { daily?, alarms?, dnd? }");
  }
  for (const k of Object.keys(raw)) {
    if (!["daily", "alarms", "dnd"].includes(k)) {
      throw new ScheduleError(`schedule 里没有 ${k} 这一项（仅支持 daily / alarms / dnd）`);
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
      alarms.push({ id: aid, at: ms, note });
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

  return { daily, alarms, dnd };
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

/** 过滤掉已触发过的一次性闹钟，返回现行有效作息 */
export function filterActiveAlarms(
  schedule: ResidentSchedule,
  firedKeys: Readonly<Record<string, number>>,
): ResidentSchedule {
  return {
    ...schedule,
    alarms: schedule.alarms.filter((a) => firedKeys[alarmFiredKey(a.id)] === undefined),
  };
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
      candidates.push({ by: "alarm", dueMs: a.at, note: a.note });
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

/** 计算距离下一个调度事件（到点闹钟/定点，或有暂缓消息时的 dnd 结束时刻）的毫秒数 */
export function computeNextScheduleDelayMs(
  record: ResidentScheduleRecord | null,
  firedKeys: Readonly<Record<string, number>>,
  dndPending: DndPendingState | null,
  nowMs: number,
  timeZone: string,
): number | null {
  let nearestMs: number | null = null;
  const consider = (ms: number) => {
    if (nearestMs === null || ms < nearestMs) nearestMs = ms;
  };

  if (dndPending) {
    const dndEval = evaluateDnd(record?.schedule, nowMs, timeZone);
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
      return {
        schedule: {
          daily: Array.isArray(sched.daily) ? (sched.daily as ResidentDailyItem[]) : [],
          alarms: Array.isArray(sched.alarms) ? (sched.alarms as ResidentAlarmItem[]) : [],
          dnd: Array.isArray(sched.dnd) ? (sched.dnd as ResidentDndRule[]) : [],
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
      const cutoff = nowMs !== undefined ? nowMs - 7 * 24 * 3600_000 : 0;
      for (const [k, v] of Object.entries(parsed)) {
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
        })),
        dnd: active.dnd,
      },
      why: record.why,
      updatedAt: record.updatedAt,
      nextWake: next
        ? {
            by: next.by,
            dueMs: next.dueMs,
            dueText: formatCompactTime(next.dueMs, nowMs, timeZone),
            ...(next.note ? { note: next.note } : {}),
          }
        : null,
      budget: { used, limit: dailyWakeBudget },
      inDnd: dndEval.inDnd,
      dndEndsAtMs: dndEval.endsAtMs,
      dndPendingCount: pending?.count ?? 0,
    };
  }
}
