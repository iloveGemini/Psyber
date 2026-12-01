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
