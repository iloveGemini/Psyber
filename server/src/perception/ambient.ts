/**
 * 零隐私环境感知辅助模块（Spec 08）：
 * - IANA 时区合法性校验；
 * - 极简零网络依赖的地区法定节假日与调休补班识别（避免调休周六误判成周末）。
 *
 * 注：年份法定节假日表以公开历年放假安排为准；未覆盖年份返回 null（不乱猜、绝不误报）。
 */

export interface AmbientDayStatus {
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

/**
 * 中国法定节假日与调休补班日简表（按 YYYY-MM-DD 索引）。
 * 仅用于环境上下文标注“调休工作日 / 元旦假期”等，不承担严格政务合规逻辑。
 */
const CN_CALENDAR_OVERRIDES: Record<string, AmbientDayStatus> = {
  // 2025 法定节假日与调休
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

  // 2026 法定节假日与调休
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
};

/**
 * 查询指定本地日期（YYYY-MM-DD）是否属于法定节假日或调休补班日。
 * 普通工作日/双休日返回 null，保持 <perception> 克制无噪音。
 */
export function resolveAmbientDayStatus(
  localDayStr: string,
  region: "CN" | "NONE",
): AmbientDayStatus | null {
  if (region !== "CN") return null;
  return CN_CALENDAR_OVERRIDES[localDayStr] ?? null;
}
