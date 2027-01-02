/**
 * 零隐私环境感知辅助模块（Spec 08 / Spec 14 Slice 1）：
 * - IANA 时区合法性校验与全年等价偏移防抖；
 * - 零网络依赖的节假日三表分轨维护：
 *   1. 法定节假日与调休表（CN_STATUTORY_CALENDAR，2025–2027，严格对照国务院办公厅正式放假通知；未覆盖年份返回 null）；
 *   2. 民俗农历节日表（CN_FOLK_FESTIVALS，2025–2030，按农历历法与紫金山天文台节气时刻独立维护）；
 *   3. 公历非放假文化节点表（FIXED_SOLAR_OBSERVANCES，MM-DD 跨年复用，不改变工作日/休息日判定）；
 * - 本地覆盖文件 `<dataDir>/calendar_overrides.json`（支持 YYYY-MM-DD 单日与 MM-DD 周期增删、关闭或改回普通工作日，单条严格校验与容错跳过）；
 * - 明日四类高价值拐点预告（明日调休补班 / 明日收假上班 / 明日开始放假 / 明日重要民俗正日或核心文化节点）。
 */
import fs from "node:fs";
import path from "node:path";
import { noopLogger, sanitizeLogError, type RuntimeLogger } from "../core/logger.ts";

export type AmbientDayKind =
  | "holiday"
  | "workday_makeup"
  | "folk"
  | "observance";

export type CalendarOverrideKind = AmbientDayKind | "workday";

export interface AmbientDayStatus {
  kind: AmbientDayKind;
  label: string;
  /** 若当日属于法定放假或调休补班，记录对应法定类型与原始名称 */
  statutoryKind?: "holiday" | "workday_makeup";
  statutoryLabel?: string;
  /** 若当日为民俗正日（如 除夕 / 春节 / 元宵节 / 端午节 / 七夕 / 中秋节 / 重阳节 / 冬至） */
  folkLabel?: string;
  /** 若当日为公历非放假文化节点（如 情人节 / 平安夜 / 圣诞节 / 跨年夜） */
  observanceLabel?: string;
  /** 法定假期连休序号（1-based）与连休总天数，供去重渲染与假期首日识别 */
  holidayDayIndex?: number;
  holidayTotalDays?: number;
}

export interface AmbientTomorrowPreview {
  kind: "workday_makeup" | "back_to_work" | "holiday_start" | "folk" | "observance";
  /** 不含「明日：」前缀的预告正文（如 "春节调休补班（工作日）" / "收假上班" / "劳动节假期开始" / "除夕"） */
  label: string;
}

export interface CalendarOverrideEntry {
  kind?: CalendarOverrideKind;
  label?: string;
  disabled?: boolean;
}

export interface CalendarOverrideMap {
  exact: Record<string, CalendarOverrideEntry>;
  recurring: Record<string, CalendarOverrideEntry>;
}

interface StatutoryEntry {
  kind: "holiday" | "workday_makeup";
  label: string;
}

/** 校验合法 IANA 时区字符串（如 Asia/Shanghai、Asia/Tokyo、America/New_York） */
export function isValidIanaTimeZone(tz: string): boolean {
  const trimmed = tz.trim();
  if (!trimmed || trimmed.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).format(0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 计算指定 IANA 时区在给定时刻相对 UTC 的偏移分钟数（如 Asia/Shanghai 与 Asia/Taipei 均为 +480）。
 * 用于识别同偏移量等价时区，防止跨端反复触发伪时区切换。
 */
export function getTimeZoneOffsetMinutes(timeZone: string, atMs: number): number | null {
  if (!Number.isFinite(atMs)) return null;
  try {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const parts = dtf.formatToParts(new Date(atMs));
    const map: Record<string, number> = {};
    for (const p of parts) {
      if (p.type !== "literal") map[p.type] = Number(p.value);
    }
    const asUtcMs = Date.UTC(
      map.year!,
      (map.month! || 1) - 1,
      map.day! || 1,
      map.hour! || 0,
      map.minute! || 0,
      map.second! || 0,
    );
    return Math.round((asUtcMs - Math.floor(atMs / 1000) * 1000) / 60_000);
  } catch {
    return null;
  }
}

/**
 * 判断两个 IANA 时区在全年（当前时刻 + 当年冬夏两季）是否具有完全一致的 UTC 偏移。
 * 既能防抖 Asia/Shanghai ↔ Asia/Taipei 等同偏移无夏令时别名，又不会误吞跨夏令时地区（如 Phoenix ↔ Denver）。
 */
export function areTimeZonesEquivalent(tzA: string, tzB: string, atMs: number): boolean {
  if (tzA === tzB) return true;
  if (!Number.isFinite(atMs)) return false;
  const year = new Date(atMs).getUTCFullYear();
  const samplePoints = [atMs, Date.UTC(year, 0, 1, 12, 0, 0), Date.UTC(year, 6, 1, 12, 0, 0)];
  for (const ts of samplePoints) {
    const offA = getTimeZoneOffsetMinutes(tzA, ts);
    const offB = getTimeZoneOffsetMinutes(tzB, ts);
    if (offA === null || offB === null || offA !== offB) return false;
  }
  return true;
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MD_RE = /^(\d{2})-(\d{2})$/;

function parseValidYmd(dayStr: string): { year: number; month: number; day: number } | null {
  const m = YMD_RE.exec(dayStr);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function isValidMd(mdStr: string): boolean {
  const m = MD_RE.exec(mdStr);
  if (!m) return false;
  // 以闰年 2024 校验月日，允许 02-29，拦截 02-30 / 04-31 / 13-01
  return parseValidYmd(`2024-${mdStr}`) !== null;
}

function shiftCalendarDay(dayStr: string, deltaDays: number): string | null {
  const parsed = parseValidYmd(dayStr);
  if (!parsed) return null;
  const dt = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + deltaDays));
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function getWeekdayUtc(dayStr: string): number | null {
  const parsed = parseValidYmd(dayStr);
  if (!parsed) return null;
  return new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day)).getUTCDay();
}

/**
 * 表 1：中国法定节假日与调休补班日表（2025–2027，严格对照国务院办公厅正式放假通知）。
 * 未覆盖年份不收录、不猜测，返回 null。
 */
export const CN_STATUTORY_CALENDAR: Readonly<Record<string, StatutoryEntry>> = {
  // 2025 法定节假日与调休（国办发明电〔2024〕12号）
  "2025-01-01": { kind: "holiday", label: "元旦假期" },
  "2025-01-26": { kind: "workday_makeup", label: "春节调休补班" },
  "2025-01-28": { kind: "holiday", label: "春节假期" },
  "2025-01-29": { kind: "holiday", label: "春节假期" },
  "2025-01-30": { kind: "holiday", label: "春节假期" },
  "2025-01-31": { kind: "holiday", label: "春节假期" },
  "2025-02-01": { kind: "holiday", label: "春节假期" },
  "2025-02-02": { kind: "holiday", label: "春节假期" },
  "2025-02-03": { kind: "holiday", label: "春节假期" },
  "2025-02-04": { kind: "holiday", label: "春节假期" },
  "2025-02-08": { kind: "workday_makeup", label: "春节调休补班" },
  "2025-04-04": { kind: "holiday", label: "清明假期" },
  "2025-04-05": { kind: "holiday", label: "清明假期" },
  "2025-04-06": { kind: "holiday", label: "清明假期" },
  "2025-04-27": { kind: "workday_makeup", label: "劳动节调休补班" },
  "2025-05-01": { kind: "holiday", label: "劳动节假期" },
  "2025-05-02": { kind: "holiday", label: "劳动节假期" },
  "2025-05-03": { kind: "holiday", label: "劳动节假期" },
  "2025-05-04": { kind: "holiday", label: "劳动节假期" },
  "2025-05-05": { kind: "holiday", label: "劳动节假期" },
  "2025-05-31": { kind: "holiday", label: "端午假期" },
  "2025-06-01": { kind: "holiday", label: "端午假期" },
  "2025-06-02": { kind: "holiday", label: "端午假期" },
  "2025-09-28": { kind: "workday_makeup", label: "国庆调休补班" },
  "2025-10-01": { kind: "holiday", label: "国庆中秋假期" },
  "2025-10-02": { kind: "holiday", label: "国庆中秋假期" },
  "2025-10-03": { kind: "holiday", label: "国庆中秋假期" },
  "2025-10-04": { kind: "holiday", label: "国庆中秋假期" },
  "2025-10-05": { kind: "holiday", label: "国庆中秋假期" },
  "2025-10-06": { kind: "holiday", label: "国庆中秋假期" },
  "2025-10-07": { kind: "holiday", label: "国庆中秋假期" },
  "2025-10-08": { kind: "holiday", label: "国庆中秋假期" },
  "2025-10-11": { kind: "workday_makeup", label: "国庆调休补班" },

  // 2026 法定节假日与调休（国办发明电〔2025〕7号）
  "2026-01-01": { kind: "holiday", label: "元旦假期" },
  "2026-01-02": { kind: "holiday", label: "元旦假期" },
  "2026-01-03": { kind: "holiday", label: "元旦假期" },
  "2026-01-04": { kind: "workday_makeup", label: "元旦调休补班" },
  "2026-02-14": { kind: "workday_makeup", label: "春节调休补班" },
  "2026-02-15": { kind: "holiday", label: "春节假期" },
  "2026-02-16": { kind: "holiday", label: "春节假期" },
  "2026-02-17": { kind: "holiday", label: "春节假期" },
  "2026-02-18": { kind: "holiday", label: "春节假期" },
  "2026-02-19": { kind: "holiday", label: "春节假期" },
  "2026-02-20": { kind: "holiday", label: "春节假期" },
  "2026-02-21": { kind: "holiday", label: "春节假期" },
  "2026-02-22": { kind: "holiday", label: "春节假期" },
  "2026-02-23": { kind: "holiday", label: "春节假期" },
  "2026-02-28": { kind: "workday_makeup", label: "春节调休补班" },
  "2026-04-04": { kind: "holiday", label: "清明假期" },
  "2026-04-05": { kind: "holiday", label: "清明假期" },
  "2026-04-06": { kind: "holiday", label: "清明假期" },
  "2026-05-01": { kind: "holiday", label: "劳动节假期" },
  "2026-05-02": { kind: "holiday", label: "劳动节假期" },
  "2026-05-03": { kind: "holiday", label: "劳动节假期" },
  "2026-05-04": { kind: "holiday", label: "劳动节假期" },
  "2026-05-05": { kind: "holiday", label: "劳动节假期" },
  "2026-05-09": { kind: "workday_makeup", label: "劳动节调休补班" },
  "2026-06-19": { kind: "holiday", label: "端午假期" },
  "2026-06-20": { kind: "holiday", label: "端午假期" },
  "2026-06-21": { kind: "holiday", label: "端午假期" },
  "2026-09-20": { kind: "workday_makeup", label: "国庆调休补班" },
  "2026-09-25": { kind: "holiday", label: "中秋假期" },
  "2026-09-26": { kind: "holiday", label: "中秋假期" },
  "2026-09-27": { kind: "holiday", label: "中秋假期" },
  "2026-10-01": { kind: "holiday", label: "国庆假期" },
  "2026-10-02": { kind: "holiday", label: "国庆假期" },
  "2026-10-03": { kind: "holiday", label: "国庆假期" },
  "2026-10-04": { kind: "holiday", label: "国庆假期" },
  "2026-10-05": { kind: "holiday", label: "国庆假期" },
  "2026-10-06": { kind: "holiday", label: "国庆假期" },
  "2026-10-07": { kind: "holiday", label: "国庆假期" },
  "2026-10-10": { kind: "workday_makeup", label: "国庆调休补班" },

  // 2027 法定节假日与调休（国办发明电〔2026〕10号，2026-11-05 发布）
  "2027-01-01": { kind: "holiday", label: "元旦假期" },
  "2027-01-02": { kind: "holiday", label: "元旦假期" },
  "2027-01-03": { kind: "holiday", label: "元旦假期" },
  "2027-01-31": { kind: "workday_makeup", label: "春节调休补班" },
  "2027-02-05": { kind: "holiday", label: "春节假期" },
  "2027-02-06": { kind: "holiday", label: "春节假期" },
  "2027-02-07": { kind: "holiday", label: "春节假期" },
  "2027-02-08": { kind: "holiday", label: "春节假期" },
  "2027-02-09": { kind: "holiday", label: "春节假期" },
  "2027-02-10": { kind: "holiday", label: "春节假期" },
  "2027-02-11": { kind: "holiday", label: "春节假期" },
  "2027-02-12": { kind: "holiday", label: "春节假期" },
  "2027-02-13": { kind: "holiday", label: "春节假期" },
  "2027-02-14": { kind: "workday_makeup", label: "春节调休补班" },
  "2027-04-03": { kind: "holiday", label: "清明假期" },
  "2027-04-04": { kind: "holiday", label: "清明假期" },
  "2027-04-05": { kind: "holiday", label: "清明假期" },
  "2027-05-01": { kind: "holiday", label: "劳动节假期" },
  "2027-05-02": { kind: "holiday", label: "劳动节假期" },
  "2027-05-03": { kind: "holiday", label: "劳动节假期" },
  "2027-05-04": { kind: "holiday", label: "劳动节假期" },
  "2027-05-05": { kind: "holiday", label: "劳动节假期" },
  "2027-05-08": { kind: "workday_makeup", label: "劳动节调休补班" },
  "2027-06-09": { kind: "holiday", label: "端午假期" },
  "2027-09-15": { kind: "holiday", label: "中秋假期" },
  "2027-09-26": { kind: "workday_makeup", label: "国庆调休补班" },
  "2027-10-01": { kind: "holiday", label: "国庆假期" },
  "2027-10-02": { kind: "holiday", label: "国庆假期" },
  "2027-10-03": { kind: "holiday", label: "国庆假期" },
  "2027-10-04": { kind: "holiday", label: "国庆假期" },
  "2027-10-05": { kind: "holiday", label: "国庆假期" },
  "2027-10-06": { kind: "holiday", label: "国庆假期" },
  "2027-10-07": { kind: "holiday", label: "国庆假期" },
  "2027-10-09": { kind: "workday_makeup", label: "国庆调休补班" },
};

/**
 * 表 2：中国民俗农历节日与冬至正日表（2025–2030，按农历历法与北京时间冬至交节时刻独立维护）。
 * 不依赖法定放假通知，可提前跨年识别。
 */
export const CN_FOLK_FESTIVALS: Readonly<Record<string, string>> = {
  // 2025
  "2025-01-28": "除夕",
  "2025-01-29": "春节",
  "2025-02-12": "元宵节",
  "2025-05-31": "端午节",
  "2025-08-29": "七夕",
  "2025-10-06": "中秋节",
  "2025-10-29": "重阳节",
  "2025-12-21": "冬至",

  // 2026
  "2026-02-16": "除夕",
  "2026-02-17": "春节",
  "2026-03-03": "元宵节",
  "2026-06-19": "端午节",
  "2026-08-19": "七夕",
  "2026-09-25": "中秋节",
  "2026-10-18": "重阳节",
  "2026-12-22": "冬至",

  // 2027
  "2027-02-05": "除夕",
  "2027-02-06": "春节",
  "2027-02-20": "元宵节",
  "2027-06-09": "端午节",
  "2027-08-08": "七夕",
  "2027-09-15": "中秋节",
  "2027-10-08": "重阳节",
  "2027-12-22": "冬至",

  // 2028
  "2028-01-25": "除夕",
  "2028-01-26": "春节",
  "2028-02-09": "元宵节",
  "2028-05-28": "端午节",
  "2028-08-26": "七夕",
  "2028-10-03": "中秋节",
  "2028-10-26": "重阳节",
  "2028-12-21": "冬至",

  // 2029
  "2029-02-12": "除夕",
  "2029-02-13": "春节",
  "2029-02-27": "元宵节",
  "2029-06-16": "端午节",
  "2029-08-16": "七夕",
  "2029-09-22": "中秋节",
  "2029-10-16": "重阳节",
  "2029-12-21": "冬至",

  // 2030
  "2030-02-02": "除夕",
  "2030-02-03": "春节",
  "2030-02-17": "元宵节",
  "2030-06-05": "端午节",
  "2030-08-05": "七夕",
  "2030-09-12": "中秋节",
  "2030-10-05": "重阳节",
  "2030-12-22": "冬至",
};

/**
 * 表 3：公历非放假文化节点表（MM-DD 跨年复用，标注 kind: "observance"）。
 * 绝不改变工作日/休息日判定，也不影响后续作息分桶。
 */
export const FIXED_SOLAR_OBSERVANCES: Readonly<Record<string, string>> = {
  "02-14": "情人节",
  "04-01": "愚人节",
  "10-31": "万圣夜",
  "12-24": "平安夜",
  "12-25": "圣诞节",
  "12-31": "跨年夜",
};

/** 默认参与「明日预告」的核心公历文化节点（愚人节/万圣夜等仅当日提示，不提前预告） */
const CORE_TOMORROW_OBSERVANCE_KEYS = new Set(["02-14", "12-24", "12-25", "12-31"]);

const VALID_OVERRIDE_KINDS = new Set<CalendarOverrideKind>([
  "holiday",
  "workday_makeup",
  "folk",
  "observance",
  "workday",
]);

const UNSAFE_LABEL_RE = /[\x00-\x1f\x7f<>]/;
const MAX_OVERRIDE_LABEL_LEN = 40;

export function emptyCalendarOverrides(): CalendarOverrideMap {
  return { exact: {}, recurring: {} };
}

/**
 * 解析并逐条严格校验 `<dataDir>/calendar_overrides.json`：
 * - 同时接受 `YYYY-MM-DD`（单日）与 `MM-DD`（每年周期）键；
 * - 单条格式错误仅触发告警并跳过该条，绝不因一行写错导致整份文件失效。
 */
export function parseCalendarOverrides(
  raw: unknown,
  onWarning?: (msg: string) => void,
  logger: RuntimeLogger = noopLogger,
): CalendarOverrideMap {
  const emitWarn = (code: string, msg: string) => {
    if (onWarning) {
      onWarning(msg);
      return;
    }
    logger.warn(
      "perception",
      "perception.calendar_override_invalid",
      "calendar_overrides.json 校验告警，已跳过问题条目",
      { code },
    );
  };
  const result = emptyCalendarOverrides();

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    emitWarn("INVALID_ROOT", "根节点必须为 JSON 对象，已忽略整份覆盖文件");
    return result;
  }

  for (const [rawKey, value] of Object.entries(raw as Record<string, unknown>)) {
    const key = rawKey.trim();
    const isExact = parseValidYmd(key) !== null;
    const isRecurring = !isExact && isValidMd(key);
    if (!isExact && !isRecurring) {
      emitWarn("INVALID_DATE_KEY", `跳过非法日期键「${rawKey}」（仅支持有效 YYYY-MM-DD 或 MM-DD）`);
      continue;
    }

    if (!value || typeof value !== "object" || Array.isArray(value)) {
      emitWarn("INVALID_ENTRY", `跳过键「${key}」：值必须为对象`);
      continue;
    }
    const obj = value as Record<string, unknown>;

    if (obj.disabled !== undefined && typeof obj.disabled !== "boolean") {
      emitWarn("INVALID_DISABLED", `跳过键「${key}」：disabled 必须为布尔值`);
      continue;
    }

    if (obj.disabled === true) {
      const target = isExact ? result.exact : result.recurring;
      target[key] = { disabled: true };
      continue;
    }

    const rawKind = typeof obj.kind === "string" ? obj.kind.trim() : "";
    if (!VALID_OVERRIDE_KINDS.has(rawKind as CalendarOverrideKind)) {
      emitWarn(
        "INVALID_KIND",
        `跳过键「${key}」：kind 必须为 holiday / workday_makeup / folk / observance / workday`,
      );
      continue;
    }
    const kind = rawKind as CalendarOverrideKind;

    let label: string | undefined;
    if (obj.label !== undefined) {
      if (typeof obj.label !== "string") {
        emitWarn("INVALID_LABEL", `跳过键「${key}」：label 必须为字符串`);
        continue;
      }
      const trimmed = obj.label.trim();
      if (!trimmed || trimmed.length > MAX_OVERRIDE_LABEL_LEN || UNSAFE_LABEL_RE.test(trimmed)) {
        emitWarn(
          "INVALID_LABEL",
          `跳过键「${key}」：label 须为 1..${MAX_OVERRIDE_LABEL_LEN} 字且不含控制字符或尖括号`,
        );
        continue;
      }
      label = trimmed;
    } else if (kind !== "workday") {
      emitWarn("INVALID_LABEL", `跳过键「${key}」：kind=${kind} 必须提供非空短 label`);
      continue;
    } else {
      label = "普通工作日";
    }

    const target = isExact ? result.exact : result.recurring;
    target[key] = { kind, label };
  }

  return result;
}

interface OverrideCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  overrides: CalendarOverrideMap;
}

const overrideCacheByDir = new Map<string, OverrideCacheEntry>();

/** 清空本地覆盖文件缓存（测试或热更新时按需调用） */
export function clearCalendarOverridesCache(dataDir?: string): void {
  if (dataDir) {
    overrideCacheByDir.delete(path.resolve(dataDir));
  } else {
    overrideCacheByDir.clear();
  }
}

/**
 * 同步读取并按 mtime/ctime/size/ino 缓存 `<dataDir>/calendar_overrides.json`：
 * - 文件不存在时零告警返回空表；
 * - 仅在文件内容发生变更时重新解析并打印逐条校验告警，避免每轮对话重复刷日志。
 */
export function loadCalendarOverridesSync(
  dataDir: string,
  logger: RuntimeLogger = noopLogger,
): CalendarOverrideMap {
  const normalizedDir = path.resolve(dataDir);
  const filePath = path.join(normalizedDir, "calendar_overrides.json");
  let st: fs.Stats;
  try {
    st = fs.statSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    overrideCacheByDir.delete(normalizedDir);
    if (code !== "ENOENT") {
      const s = sanitizeLogError(err, dataDir);
      logger.warn("perception", "perception.calendar_override_read_failed", "读取 calendar_overrides.json 失败，已忽略", {
        code: s.code ?? s.name,
        meta: { error: s },
      });
    }
    return emptyCalendarOverrides();
  }

  const cached = overrideCacheByDir.get(normalizedDir);
  if (
    cached &&
    cached.mtimeMs === st.mtimeMs &&
    cached.ctimeMs === st.ctimeMs &&
    cached.size === st.size &&
    cached.ino === st.ino
  ) {
    return cached.overrides;
  }

  let overrides: CalendarOverrideMap;
  try {
    const text = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(text) as unknown;
    overrides = parseCalendarOverrides(parsed, undefined, logger);
  } catch (err) {
    const s = sanitizeLogError(err, dataDir);
    logger.warn("perception", "perception.calendar_override_parse_failed", "解析 calendar_overrides.json 失败，已忽略", {
      code: s.code ?? s.name,
      meta: { error: s },
    });
    overrides = emptyCalendarOverrides();
  }

  overrideCacheByDir.set(normalizedDir, {
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    size: st.size,
    ino: st.ino,
    overrides,
  });
  return overrides;
}

interface ResolvedDayLayers {
  statutory: StatutoryEntry | null;
  folk: string | null;
  observance: string | null;
  observanceIsCore: boolean;
  explicitWorkday: boolean;
}

function resolveDayLayers(
  localDayStr: string,
  region: "CN" | "NONE",
  overrides?: CalendarOverrideMap,
): ResolvedDayLayers {
  if (!parseValidYmd(localDayStr)) {
    return {
      statutory: null,
      folk: null,
      observance: null,
      observanceIsCore: false,
      explicitWorkday: false,
    };
  }

  const mmdd = localDayStr.slice(5);
  let statutory: StatutoryEntry | null =
    region === "CN" ? (CN_STATUTORY_CALENDAR[localDayStr] ?? null) : null;
  let folk: string | null = region === "CN" ? (CN_FOLK_FESTIVALS[localDayStr] ?? null) : null;
  let observance: string | null =
    region === "CN" ? (FIXED_SOLAR_OBSERVANCES[mmdd] ?? null) : null;
  let observanceIsCore = region === "CN" && CORE_TOMORROW_OBSERVANCE_KEYS.has(mmdd);
  let explicitWorkday = false;

  const recurOv = overrides?.recurring[mmdd];
  if (recurOv) {
    if (recurOv.disabled) {
      // 周期禁用仅关闭对应的周期文化节点，不误杀恰巧落在该日期的法定假期/调休
      observance = null;
      observanceIsCore = false;
    } else if (recurOv.kind === "workday") {
      statutory = null;
      explicitWorkday = true;
    } else if (recurOv.kind === "holiday" || recurOv.kind === "workday_makeup") {
      statutory = { kind: recurOv.kind, label: recurOv.label! };
    } else if (recurOv.kind === "folk") {
      folk = recurOv.label!;
    } else if (recurOv.kind === "observance") {
      observance = recurOv.label!;
      observanceIsCore = true;
    }
  }

  const exactOv = overrides?.exact[localDayStr];
  if (exactOv) {
    if (exactOv.disabled) {
      statutory = null;
      folk = null;
      observance = null;
      observanceIsCore = false;
      explicitWorkday = false;
    } else if (exactOv.kind === "workday") {
      statutory = null;
      explicitWorkday = true;
    } else if (exactOv.kind === "holiday" || exactOv.kind === "workday_makeup") {
      statutory = { kind: exactOv.kind, label: exactOv.label! };
    } else if (exactOv.kind === "folk") {
      folk = exactOv.label!;
    } else if (exactOv.kind === "observance") {
      observance = exactOv.label!;
      observanceIsCore = true;
    }
  }

  return { statutory, folk, observance, observanceIsCore, explicitWorkday };
}

function computeHolidaySpan(
  localDayStr: string,
  region: "CN" | "NONE",
  overrides?: CalendarOverrideMap,
): { dayIndex: number; totalDays: number } {
  let before = 0;
  for (let i = 1; i <= 15; i++) {
    const prev = shiftCalendarDay(localDayStr, -i);
    if (!prev) break;
    const layers = resolveDayLayers(prev, region, overrides);
    if (layers.statutory?.kind !== "holiday") break;
    before++;
  }
  let after = 0;
  for (let i = 1; i <= 15; i++) {
    const next = shiftCalendarDay(localDayStr, i);
    if (!next) break;
    const layers = resolveDayLayers(next, region, overrides);
    if (layers.statutory?.kind !== "holiday") break;
    after++;
  }
  return { dayIndex: before + 1, totalDays: before + 1 + after };
}

/**
 * 判断某天是否为工作日（供「明日收假上班」与后续作息分桶共用）：
 * - 法定假期 -> false（休息日）
 * - 法定调休补班或显式覆盖为 workday -> true（工作日）
 * - 公历文化节点（observance）与民俗正日（folk）绝不改变工作日/休息日判定
 * - 其余按周一至周五为工作日、周六日为休息日判定
 */
export function isAmbientWorkday(
  localDayStr: string,
  region: "CN" | "NONE",
  overrides?: CalendarOverrideMap,
): boolean {
  const layers = resolveDayLayers(localDayStr, region, overrides);
  if (layers.statutory?.kind === "holiday") return false;
  if (layers.statutory?.kind === "workday_makeup" || layers.explicitWorkday) return true;
  const wd = getWeekdayUtc(localDayStr);
  if (wd === null) return false;
  return wd >= 1 && wd <= 5;
}

/**
 * 查询指定本地日期（YYYY-MM-DD）的环境节日/假期状态：
 * - 融合三表（法定节假日/调休 + 民俗农历正日 + 公历文化节点）与本地覆盖；
 * - 连休自动区分第 N/M 天与最后一天，并与民俗正日/文化节点组合展示，避免连续 7 天天天刷同一句；
 * - 普通工作日/双休日返回 null，保持 `<perception>` 克制无噪音。
 */
export function resolveAmbientDayStatus(
  localDayStr: string,
  region: "CN" | "NONE",
  overrides?: CalendarOverrideMap,
): AmbientDayStatus | null {
  const layers = resolveDayLayers(localDayStr, region, overrides);
  const { statutory, folk, observance } = layers;
  if (!statutory && !folk && !observance) return null;

  let holidayDayIndex: number | undefined;
  let holidayTotalDays: number | undefined;
  let baseLabel: string;
  let primaryKind: AmbientDayKind;

  if (statutory?.kind === "holiday") {
    primaryKind = "holiday";
    const span = computeHolidaySpan(localDayStr, region, overrides);
    holidayDayIndex = span.dayIndex;
    holidayTotalDays = span.totalDays;

    if (folk) {
      if (span.totalDays > 1) {
        const spanSuffix =
          span.dayIndex === span.totalDays
            ? `${statutory.label}最后一天`
            : `${statutory.label}第 ${span.dayIndex}/${span.totalDays} 天`;
        baseLabel = `${folk}（${spanSuffix}）`;
      } else {
        baseLabel = `${folk}（法定放假）`;
      }
    } else if (span.totalDays > 1) {
      const spanSuffix =
        span.dayIndex === span.totalDays
          ? "最后一天"
          : `第 ${span.dayIndex}/${span.totalDays} 天`;
      baseLabel = `${statutory.label}（${spanSuffix}）`;
    } else {
      baseLabel = statutory.label;
    }

    if (observance && observance !== folk) {
      baseLabel = `${baseLabel} · ${observance}`;
    }
  } else if (statutory?.kind === "workday_makeup") {
    primaryKind = "workday_makeup";
    const extras = [folk, observance && observance !== folk ? observance : null].filter(
      (x): x is string => Boolean(x),
    );
    baseLabel = extras.length > 0 ? `${statutory.label} · ${extras.join(" · ")}` : statutory.label;
  } else if (folk) {
    primaryKind = "folk";
    baseLabel = observance && observance !== folk ? `${folk} · ${observance}` : folk;
  } else {
    primaryKind = "observance";
    baseLabel = observance!;
  }

  return {
    kind: primaryKind,
    label: baseLabel,
    ...(statutory ? { statutoryKind: statutory.kind, statutoryLabel: statutory.label } : {}),
    ...(folk ? { folkLabel: folk } : {}),
    ...(observance ? { observanceLabel: observance } : {}),
    ...(holidayDayIndex !== undefined ? { holidayDayIndex } : {}),
    ...(holidayTotalDays !== undefined ? { holidayTotalDays } : {}),
  };
}

/**
 * 明日拐点预告（Spec 14 §3.2）：
 * 仅在明日属于四类高价值拐点时返回预告，其余普通日返回 null：
 * 1. 明日调休补班（如 `春节调休补班（工作日）`）；
 * 2. 明日收假上班（今日为法定连休最后一天，明日恢复工作日，如 `收假上班`）；
 * 3. 明日开始放假（今日非假期，明日进入法定假期首日，如 `劳动节假期开始` / `端午节（法定放假）`）；
 * 4. 明日为重要民俗正日或核心文化节点（如 `除夕` / `中秋节` / `平安夜` / `跨年夜`）。
 */
export function resolveAmbientTomorrowPreview(
  localDayStr: string,
  region: "CN" | "NONE",
  overrides?: CalendarOverrideMap,
): AmbientTomorrowPreview | null {
  const tomorrowStr = shiftCalendarDay(localDayStr, 1);
  if (!tomorrowStr) return null;

  const today = resolveDayLayers(localDayStr, region, overrides);
  const tomorrow = resolveDayLayers(tomorrowStr, region, overrides);
  const tomorrowNotableExtras = [
    tomorrow.folk,
    tomorrow.observance && tomorrow.observanceIsCore && tomorrow.observance !== tomorrow.folk
      ? tomorrow.observance
      : null,
  ].filter((x): x is string => Boolean(x));
  const tomorrowNotableExtra =
    tomorrowNotableExtras.length > 0 ? tomorrowNotableExtras.join(" · ") : null;

  // 1. 明日调休补班
  if (tomorrow.statutory?.kind === "workday_makeup") {
    const label = tomorrowNotableExtra
      ? `${tomorrow.statutory.label}（工作日） · ${tomorrowNotableExtra}`
      : `${tomorrow.statutory.label}（工作日）`;
    return { kind: "workday_makeup", label };
  }

  // 2. 明日收假上班（今日为法定连休最后一天，且明日为正常工作日）
  if (today.statutory?.kind === "holiday" && tomorrow.statutory?.kind !== "holiday") {
    const span = computeHolidaySpan(localDayStr, region, overrides);
    if (span.totalDays >= 2 && isAmbientWorkday(tomorrowStr, region, overrides)) {
      const label = tomorrowNotableExtra ? `收假上班 · ${tomorrowNotableExtra}` : "收假上班";
      return { kind: "back_to_work", label };
    }
  }

  // 3. 明日开始放假（今日非假期，明日进入法定假期首日；单日法定假不写“假期开始”）
  if (today.statutory?.kind !== "holiday" && tomorrow.statutory?.kind === "holiday") {
    const tomorrowSpan = computeHolidaySpan(tomorrowStr, region, overrides);
    const label =
      tomorrowSpan.totalDays === 1
        ? tomorrowNotableExtra
          ? `${tomorrowNotableExtra}（法定放假）`
          : tomorrow.statutory.label
        : tomorrowNotableExtra
          ? `${tomorrow.statutory.label}开始（${tomorrowNotableExtra}）`
          : `${tomorrow.statutory.label}开始`;
    return { kind: "holiday_start", label };
  }

  // 4. 明日为重要民俗正日或核心文化节点
  if (tomorrow.folk) {
    return { kind: "folk", label: tomorrowNotableExtra ?? tomorrow.folk };
  }
  if (tomorrow.observance && tomorrow.observanceIsCore) {
    return { kind: "observance", label: tomorrow.observance };
  }

  return null;
}

/**
 * 为 Pulse Wake Gate `<pulse_snapshot>` 组装公共节日条目（以 `[公共节日]` 区分 `core/dates.md` 个人重要日子）：
 * - 今日命中民俗正日 / 文化节点 / 假期首日 / 调休补班时附入（连休第 2..N 天无正日时不重复刷屏）；
 * - 明日命中四类高价值拐点预告时附入。
 */
export function buildAmbientPulseDates(
  localDayStr: string,
  region: "CN" | "NONE",
  overrides?: CalendarOverrideMap,
): string[] {
  const out: string[] = [];
  const todayStatus = resolveAmbientDayStatus(localDayStr, region, overrides);
  if (todayStatus) {
    const todayWorthy =
      Boolean(todayStatus.folkLabel) ||
      Boolean(todayStatus.observanceLabel) ||
      todayStatus.statutoryKind === "workday_makeup" ||
      (todayStatus.statutoryKind === "holiday" && todayStatus.holidayDayIndex === 1);
    if (todayWorthy) {
      out.push(`[公共节日] 今天：${todayStatus.label}`);
    }
  }
  const tomorrowPreview = resolveAmbientTomorrowPreview(localDayStr, region, overrides);
  if (tomorrowPreview) {
    out.push(`[公共节日] 明天：${tomorrowPreview.label}`);
  }
  return out;
}
