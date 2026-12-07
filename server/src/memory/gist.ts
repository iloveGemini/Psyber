import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { calendarDayDiff, gapHint, localDay, vagueMomentWhen } from "../core/clock.ts";
import { stripFrontmatter } from "../core/prompts.ts";
import type { StoredEvent } from "../store/events.ts";
import { extractCardFelt } from "./frontmatter.ts";
import { readIdentityProfile } from "./genesis.ts";
import type { MemoryIndex } from "./index.ts";

export const DEFAULT_GIST_CHAR_BUDGET = 8_000;
export const GIST_SOFT_WARN_RATIO = 0.8;
export const DEFAULT_DAILY_BODY_CHAR_BUDGET = 1800;
export const DEFAULT_TAIL_CHAR_BUDGET = 2000;

export type GistSpan = "day" | "week" | "month" | "year";

/** 写时硬上限（超出则工具直接拒写，逼模型自己做减法） */
export const GIST_HARD_MAX_CHARS: Record<GistSpan, number> = {
  day: 300,
  week: 500,
  month: 800,
  year: 1200,
};

export const GIST_SPAN_LABEL: Record<GistSpan, string> = {
  day: "日",
  week: "周",
  month: "月",
  year: "年",
};

/** 单条读时防跑偏上限（兼容既有历史旧文件，仅拦单篇异常超长） */
const GIST_ENTRY_MAX_CHARS: Record<GistSpan, number> = {
  day: 400,
  week: 600,
  month: 900,
  year: 1300,
};

export interface GistEntry {
  span: GistSpan;
  key: string;
  text: string;
  /** 仅 month (YYYY-MM-DD) 与 year (YYYY-MM) 有效，表示已滚动覆盖到的截止位置 */
  coveredUntil?: string;
}

export interface ActiveGistLayers {
  years: GistEntry[];
  activeMonths: GistEntry[];
  activeWeeks: GistEntry[];
  activeDays: GistEntry[];
  allMonths: GistEntry[];
  allWeeks: GistEntry[];
  allDays: GistEntry[];
  totalChars: number;
}

export interface PendingHigherGist {
  span: "week" | "month";
  key: string;
  targetPath: string;
  maxChars: number;
  /** 仅提供下层梗概作为输入源（周只看日梗概，月优先看周梗概） */
  sources: Array<{ label: string; text: string }>;
  /** 若 targetDay 恰好是本周最后一天/本月最后一天，且今日日梗概在本轮同步写入 */
  includesCurrentTargetDay: boolean;
}

const FULL_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const FULL_MONTH_RE = /^\d{4}-\d{2}$/;
const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.md$/;
const WEEK_FILE_RE = /^(\d{4}-W\d{2})\.md$/;
const MONTH_FILE_RE = /^(\d{4}-\d{2})\.md$/;
const YEAR_FILE_RE = /^(\d{4})\.md$/;

const GIST_DAY_PATH_RE = /^gists\/days\/\d{4}-\d{2}-\d{2}\.md$/;
const GIST_WEEK_PATH_RE = /^gists\/weeks\/\d{4}-W\d{2}\.md$/;
const GIST_MONTH_PATH_RE = /^gists\/months\/\d{4}-\d{2}\.md$/;
const GIST_YEAR_PATH_RE = /^gists\/years\/\d{4}\.md$/;
export const GIST_PATH_RE =
  /^gists\/(?:days\/\d{4}-\d{2}-\d{2}|weeks\/\d{4}-W\d{2}|months\/\d{4}-\d{2}|years\/\d{4})\.md$/;

export function gistSpanFromPath(relPath: string): GistSpan | null {
  if (GIST_DAY_PATH_RE.test(relPath)) return "day";
  if (GIST_WEEK_PATH_RE.test(relPath)) return "week";
  if (GIST_MONTH_PATH_RE.test(relPath)) return "month";
  if (GIST_YEAR_PATH_RE.test(relPath)) return "year";
  return null;
}

export function gistPathFor(span: GistSpan, key: string): string {
  if (span === "day") return `gists/days/${key}.md`;
  if (span === "week") return `gists/weeks/${key}.md`;
  if (span === "month") return `gists/months/${key}.md`;
  return `gists/years/${key}.md`;
}

// ── ISO 8601 日历辅助（按纯日历字符串算，不依赖运行机时区） ──

function parseYmd(day: string): [number, number, number] {
  const [y, m, d] = day.split("-").map(Number);
  return [y!, m!, d!];
}

function utcMsOfDay(day: string): number {
  const [y, m, d] = parseYmd(day);
  return Date.UTC(y, m - 1, d);
}

function dayOfUtcMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** ISO 周：YYYY-Www（周一为每周第一天） */
export function isoWeekOf(day: string): string {
  const t = utcMsOfDay(day);
  const dow = (new Date(t).getUTCDay() + 6) % 7; // 周一 = 0
  const thursday = t + (3 - dow) * 86_400_000;
  const year = new Date(thursday).getUTCFullYear();
  const jan4 = Date.UTC(year, 0, 4);
  const week1Monday = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * 86_400_000;
  const w = Math.floor((thursday - week1Monday) / (7 * 86_400_000)) + 1;
  return `${year}-W${String(w).padStart(2, "0")}`;
}

function mondayUtcMsOfWeek(weekKey: string): number {
  const [yStr, wStr] = weekKey.split("-W");
  const y = Number(yStr);
  const w = Number(wStr);
  const jan4 = Date.UTC(y, 0, 4);
  const week1Monday = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * 86_400_000;
  return week1Monday + (w - 1) * 7 * 86_400_000;
}

/** ISO 周的周一日期 YYYY-MM-DD */
export function isoWeekStart(weekKey: string): string {
  return dayOfUtcMs(mondayUtcMsOfWeek(weekKey));
}

/** ISO 周的周日日期 YYYY-MM-DD */
export function isoWeekEnd(weekKey: string): string {
  return dayOfUtcMs(mondayUtcMsOfWeek(weekKey) + 6 * 86_400_000);
}

/** ISO 周归属的月份 YYYY-MM（按周四所在月） */
export function monthOfIsoWeek(weekKey: string): string {
  return dayOfUtcMs(mondayUtcMsOfWeek(weekKey) + 3 * 86_400_000).slice(0, 7);
}

/** 自然月最后一天 YYYY-MM-DD */
export function lastDayOfMonth(monthKey: string): string {
  const [yStr, mStr] = monthKey.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  return dayOfUtcMs(Date.UTC(y, m, 0));
}

/** 为 <continuity> 的【天】/【最近的经历】标注自然模糊时间（昨天 / 前天 / 前几天 / 上周 / ...） */
export function vagueDayLabel(dayStr: string, todayStr: string): string {
  const deltaDays = calendarDayDiff(dayStr, todayStr);
  if (deltaDays <= 0) return "今天";
  if (deltaDays === 1) return "昨天";
  if (deltaDays === 2) return "前天";
  if (deltaDays <= 6) return "前几天";
  if (deltaDays <= 13) return "上周";
  if (deltaDays <= 25) return "半个月前";
  if (deltaDays <= 45) return "上个月";
  if (deltaDays <= 180) return "几个月前";
  if (deltaDays <= 400) {
    return dayStr.slice(0, 4) !== todayStr.slice(0, 4) ? "去年" : "大半年以前";
  }
  return "很久以前";
}

/** 为 <continuity> 的【周】标注自然模糊时间（本周 / 上周 / 上上周 / 几周前） */
export function vagueWeekLabel(weekKey: string, todayStr: string): string | null {
  const curWeek = isoWeekOf(todayStr);
  const weekDiff = Math.round((mondayUtcMsOfWeek(curWeek) - mondayUtcMsOfWeek(weekKey)) / (7 * 86_400_000));
  if (weekDiff <= 0) return "本周";
  if (weekDiff === 1) return "上周";
  if (weekDiff === 2) return "上上周";
  if (weekDiff <= 4) return "几周前";
  if (weekDiff <= 8) return "一两个月前";
  return null;
}

function clipText(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  if (maxChars <= 1) return "…";
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function charLen(text: string): number {
  return Array.from(text).length;
}

function parseIndexFrontmatter(raw: string): Record<string, unknown> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!match) return {};
  try {
    const parsed = YAML.parse(match[1]);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function resolveCoveredUntil(
  fm: Record<string, unknown>,
  span: "month" | "year",
  key: string,
  today: string,
): string {
  const rawCovered = typeof fm.covered_until === "string" ? fm.covered_until.trim() : "";
  const rawUpdated = typeof fm.updated === "string" ? fm.updated.trim() : "";

  if (span === "month") {
    if (FULL_DAY_RE.test(rawCovered)) return rawCovered;
    if (key < today.slice(0, 7)) return lastDayOfMonth(key);
    if (FULL_DAY_RE.test(rawUpdated) && rawUpdated.startsWith(key)) return rawUpdated;
    return lastDayOfMonth(key);
  }

  // span === "year"
  if (FULL_MONTH_RE.test(rawCovered)) return rawCovered;
  if (FULL_DAY_RE.test(rawCovered)) return rawCovered.slice(0, 7);
  if (key < today.slice(0, 4)) return `${key}-12`;
  if (FULL_DAY_RE.test(rawUpdated) && rawUpdated.startsWith(key)) return rawUpdated.slice(0, 7);
  if (FULL_MONTH_RE.test(rawUpdated) && rawUpdated.startsWith(key)) return rawUpdated;
  return `${key}-12`;
}

async function readIndexFile(
  absPath: string,
  span: GistSpan,
  key: string,
  today: string,
): Promise<GistEntry | null> {
  try {
    const raw = await fs.readFile(absPath, "utf8");
    const body = stripFrontmatter(raw).trim();
    if (!body) return null;
    if (span === "day" || span === "week") {
      return { span, key, text: body };
    }
    const fm = parseIndexFrontmatter(raw);
    return {
      span,
      key,
      text: body,
      coveredUntil: resolveCoveredUntil(fm, span, key, today),
    };
  } catch {
    return null;
  }
}

/**
 * 扫描按粒度分目录的时间梗概 `memory/gists/`：
 * - `gists/years/YYYY.md` -> year（含 covered_until: YYYY-MM）
 * - `gists/months/YYYY-MM.md` -> month（含 covered_until: YYYY-MM-DD）
 * - `gists/weeks/YYYY-Www.md` -> week（ISO 周 YYYY-Www）
 * - `gists/days/YYYY-MM-DD.md` -> day
 */
export async function scanGistFiles(
  memoryDir: string,
  today = new Date().toISOString().slice(0, 10),
): Promise<{
  days: GistEntry[];
  weeks: GistEntry[];
  months: GistEntry[];
  years: GistEntry[];
}> {
  const gistsDir = path.join(memoryDir, "gists");
  const scanDir = async (subDir: string, re: RegExp, span: GistSpan): Promise<GistEntry[]> => {
    const targetDir = path.join(gistsDir, subDir);
    let entries;
    try {
      entries = await fs.readdir(targetDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: GistEntry[] = [];
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const m = re.exec(ent.name);
      if (!m) continue;
      const key = m[1]!;
      const entry = await readIndexFile(path.join(targetDir, ent.name), span, key, today);
      if (entry) out.push(entry);
    }
    out.sort((a, b) => a.key.localeCompare(b.key));
    return out;
  };

  const [days, weeks, months, years] = await Promise.all([
    scanDir("days", DAY_FILE_RE, "day"),
    scanDir("weeks", WEEK_FILE_RE, "week"),
    scanDir("months", MONTH_FILE_RE, "month"),
    scanDir("years", YEAR_FILE_RE, "year"),
  ]);
  return { days, weeks, months, years };
}

/** 兼容导出别名 */
export const scanEpisodeIndexes = scanGistFiles;

/**
 * 计算严格零重叠、零断层的激活态四层梗概集合：
 * - 年：全部 `YYYY/index.md`
 * - 没滚进年的月：`YYYY-MM > 该年 covered_until`
 * - 没滚进月的周：所属月未滚进年，且周日日期 `> 该月 covered_until`
 * - 没滚进周且没滚进月的天：所属月未滚进年、`YYYY-MM-DD > 该月 covered_until`，且所属 ISO 周尚未写成周梗概
 */
export async function selectActiveGistLayers(
  memoryDir: string,
  today: string,
): Promise<ActiveGistLayers> {
  const {
    days: allDays,
    weeks: allWeeks,
    months: allMonths,
    years,
  } = await scanEpisodeIndexes(memoryDir, today);

  const yearCoverage = new Map<string, string>();
  for (const y of years) {
    if (y.coveredUntil) yearCoverage.set(y.key, y.coveredUntil);
  }

  const monthCoverage = new Map<string, string>();
  for (const m of allMonths) {
    if (m.coveredUntil) monthCoverage.set(m.key, m.coveredUntil);
  }

  const weekKeySet = new Set(allWeeks.map((w) => w.key));

  const activeMonths = allMonths.filter((m) => {
    const yCov = yearCoverage.get(m.key.slice(0, 4));
    return !yCov || m.key > yCov;
  });

  const activeWeeks = allWeeks.filter((w) => {
    const wMonth = monthOfIsoWeek(w.key);
    const yCov = yearCoverage.get(wMonth.slice(0, 4));
    if (yCov && wMonth <= yCov) return false;
    const mCov = monthCoverage.get(wMonth);
    // 跨月 ISO 周（周四落在前月、周日落在次月）在所属整月结清后即视作已被该月吸收，避免永远滞留 activeWeeks
    if (mCov && (isoWeekEnd(w.key) <= mCov || mCov >= lastDayOfMonth(wMonth))) return false;
    return true;
  });

  const activeDays = allDays.filter((d) => {
    const yKey = d.key.slice(0, 4);
    const mKey = d.key.slice(0, 7);
    const yCov = yearCoverage.get(yKey);
    if (yCov && mKey <= yCov) return false;
    const mCov = monthCoverage.get(mKey);
    if (mCov && d.key <= mCov) return false;
    if (weekKeySet.has(isoWeekOf(d.key))) return false;
    return true;
  });

  const entrySize = (e: GistEntry) =>
    e.key.length + 2 + Math.min(GIST_ENTRY_MAX_CHARS[e.span], charLen(e.text)) + 1;
  const totalChars =
    years.reduce((sum, e) => sum + entrySize(e), 0) +
    activeMonths.reduce((sum, e) => sum + entrySize(e), 0) +
    activeWeeks.reduce((sum, e) => sum + entrySize(e), 0) +
    activeDays.reduce((sum, e) => sum + entrySize(e), 0);

  return {
    years,
    activeMonths,
    activeWeeks,
    activeDays,
    allMonths,
    allWeeks,
    allDays,
    totalChars,
  };
}

/**
 * 确定性计算已过完、尚未写入的周梗概与月梗概清单（借鉴 Psyche catalog/gist.ts）：
 * - 周梗概：只看该周已有的日梗概（周日当天 bedtime 会连带今日日梗概一起触发本周周梗概）
 * - 月梗概：优先看该月已有的周梗概，仅对未被周梗概覆盖的零散日补充日梗概
 */
export async function computePendingHigherGists(
  memoryDir: string,
  targetDay: string,
): Promise<PendingHigherGist[]> {
  const layers = await selectActiveGistLayers(memoryDir, targetDay);
  const yearCoverage = new Map<string, string>();
  for (const y of layers.years) {
    if (y.coveredUntil) yearCoverage.set(y.key, y.coveredUntil);
  }
  const monthCoverage = new Map<string, string>();
  for (const m of layers.allMonths) {
    if (m.coveredUntil) monthCoverage.set(m.key, m.coveredUntil);
  }
  const existingWeeks = new Set(layers.allWeeks.map((w) => w.key));
  const existingDayKeys = new Set(layers.allDays.map((d) => d.key));
  const isDayCoveredByMonthOrYear = (dayKey: string): boolean => {
    const yCov = yearCoverage.get(dayKey.slice(0, 4));
    const mKey = dayKey.slice(0, 7);
    if (yCov && mKey <= yCov) return true;
    const mCov = monthCoverage.get(mKey);
    if (mCov && dayKey <= mCov) return true;
    return false;
  };
  const out: PendingHigherGist[] = [];

  // 1. 收集所有已结束的待写周（按 ISO 周聚合尚未被月/年覆盖的日梗概，若 targetDay 本身是周日也纳入本周）
  const daysByWeek = new Map<string, GistEntry[]>();
  for (const d of layers.allDays) {
    if (isDayCoveredByMonthOrYear(d.key)) continue;
    const w = isoWeekOf(d.key);
    const list = daysByWeek.get(w) ?? [];
    list.push(d);
    daysByWeek.set(w, list);
  }
  const targetWeek = isoWeekOf(targetDay);
  if (
    isoWeekEnd(targetWeek) === targetDay &&
    !daysByWeek.has(targetWeek) &&
    !isDayCoveredByMonthOrYear(targetDay)
  ) {
    daysByWeek.set(targetWeek, []);
  }

  const pendingWeekKeys = new Set<string>();
  for (const weekKey of Array.from(daysByWeek.keys()).sort()) {
    if (existingWeeks.has(weekKey)) continue;
    const wEnd = isoWeekEnd(weekKey);
    if (wEnd > targetDay) continue;
    const wMonth = monthOfIsoWeek(weekKey);
    const yCov = yearCoverage.get(wMonth.slice(0, 4));
    if (yCov && wMonth <= yCov) continue;
    const mCov = monthCoverage.get(wMonth);
    if (mCov && (wEnd <= mCov || mCov >= lastDayOfMonth(wMonth))) continue;

    const weekDays = (daysByWeek.get(weekKey) ?? []).sort((a, b) => a.key.localeCompare(b.key));
    const includesTargetDay = weekKey === targetWeek && !existingDayKeys.has(targetDay);
    if (weekDays.length === 0 && !includesTargetDay) continue;

    pendingWeekKeys.add(weekKey);
    out.push({
      span: "week",
      key: weekKey,
      targetPath: gistPathFor("week", weekKey),
      maxChars: GIST_HARD_MAX_CHARS.week,
      sources: weekDays.map((d) => ({ label: d.key, text: d.text })),
      includesCurrentTargetDay: includesTargetDay,
    });
  }

  // 2. 收集已过完的待写月（等该月内的周梗概先写完；若该月只剩本轮即将写的周或全为既有周则一并给出）
  const monthsSet = new Set<string>();
  for (const w of layers.allWeeks) monthsSet.add(monthOfIsoWeek(w.key));
  for (const d of layers.allDays) monthsSet.add(d.key.slice(0, 7));
  const targetMonth = targetDay.slice(0, 7);
  if (lastDayOfMonth(targetMonth) === targetDay) {
    monthsSet.add(targetMonth);
  }

  for (const monthKey of Array.from(monthsSet).sort()) {
    const mEnd = lastDayOfMonth(monthKey);
    if (mEnd > targetDay) continue;
    const yCov = yearCoverage.get(monthKey.slice(0, 4));
    if (yCov && monthKey <= yCov) continue;
    const mCov = monthCoverage.get(monthKey);
    if (mCov && mCov >= mEnd) continue;

    // 该月下尚有未写完的周梗概时，先等周梗概落盘，下一轮再汇总月（避免把日梗概直接灌给月）
    const hasPendingWeekInMonth = Array.from(pendingWeekKeys).some(
      (w) => monthOfIsoWeek(w) === monthKey,
    );
    if (hasPendingWeekInMonth) continue;

    const monthWeeks = layers.allWeeks
      .filter((w) => monthOfIsoWeek(w.key) === monthKey)
      .sort((a, b) => a.key.localeCompare(b.key));
    const coveredByWeek = new Set(monthWeeks.map((w) => w.key));
    const uncoveredDays = layers.allDays
      .filter((d) => d.key.slice(0, 7) === monthKey && !coveredByWeek.has(isoWeekOf(d.key)))
      .sort((a, b) => a.key.localeCompare(b.key));

    const sources: Array<{ label: string; text: string }> = [
      ...monthWeeks.map((w) => ({ label: w.key, text: w.text })),
      ...uncoveredDays.map((d) => ({ label: d.key, text: d.text })),
    ];
    const includesTargetDay = monthKey === targetMonth && !existingDayKeys.has(targetDay);
    if (sources.length === 0 && !includesTargetDay) continue;

    out.push({
      span: "month",
      key: monthKey,
      targetPath: gistPathFor("month", monthKey),
      maxChars: GIST_HARD_MAX_CHARS.month,
      sources,
      includesCurrentTargetDay: includesTargetDay,
    });
  }

  return out;
}

function selectWithinBudget(
  entries: GistEntry[],
  remaining: { chars: number },
): GistEntry[] {
  const picked: GistEntry[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (remaining.chars < 60) break;
    const labelLen = e.key.length + 2;
    const maxBody = Math.min(GIST_ENTRY_MAX_CHARS[e.span], remaining.chars - labelLen - 2);
    if (maxBody < 24) break;
    const text = clipText(e.text, maxBody);
    picked.unshift({ ...e, text });
    remaining.chars -= labelLen + charLen(text) + 1;
  }
  return picked;
}

export interface BuildContinuityOptions {
  dataDir: string;
  memoryIndex: MemoryIndex;
  nowMs: number;
  timeZone: string;
  /** 上次完成 bedtime 的夜晚日期 YYYY-MM-DD（用于兜底 lastGistDay） */
  lastBedtimeNightDate?: string | null;
  /** 上一段末尾的原始对话事件（应已按 seq <= carryOverUntilSeq 截取） */
  tailEvents?: StoredEvent[];
  /** 将用户事件格式化为自然文本（贴纸/图片标记） */
  formatUserEvent?: (ev: StoredEvent) => string;
  /** 将助手事件格式化为自然文本（含内联贴纸 blocks 还原，由外圈 engine 注入以守单向依赖） */
  formatAssistantEvent?: (ev: StoredEvent) => string;
  /** 自传梗概总字符硬上限（默认 8000 字） */
  gistCharBudget?: number;
  /** 未入日梗概的近期 episodes/ 正文总字符上限（默认 1800） */
  dailyBodyCharBudget?: number;
  /** 上一段末尾原话总字符上限（默认 2000） */
  tailCharBudget?: number;
}

/**
 * 组装新会话 <continuity> 连续性块：
 * 1. 基于四层分形的零重叠自传骨架：年 + 未滚进年的月 + 未滚进月的周 + 未滚进周/月的天（共享 8000 字硬预算，从近往远保底）；
 * 2. 【最近的经历】：仅收录晚于 lastGistDay 的活跃 episodes/ 切片正文（填平盘中换段空白；旧卡交给召回）；
 * 3. 【上一段末尾的原话】：按字符预算（默认 2000 字）从旧段末尾向前截取真实对话，按模糊时间分组。
 */
export async function buildContinuityBlock(opts: BuildContinuityOptions): Promise<string | null> {
  const memoryDir = path.join(opts.dataDir, "memory");
  const today = localDay(opts.nowMs, opts.timeZone);
  const shortDay = (day: string) => (day.startsWith(today.slice(0, 5)) ? day.slice(5) : day);

  const [layers, identity] = await Promise.all([
    selectActiveGistLayers(memoryDir, today),
    readIdentityProfile(opts.dataDir, opts.nowMs, opts.timeZone),
  ]);
  const userLabel = identity.userName ?? identity.userPronoun ?? "TA";

  // 预算从近往远保底分配（天 > 周 > 月 > 年），渲染时按时间从远往近（年 -> 月 -> 周 -> 天）
  const gistRemaining = { chars: opts.gistCharBudget ?? DEFAULT_GIST_CHAR_BUDGET };
  const days = selectWithinBudget(layers.activeDays, gistRemaining);
  const weeks = selectWithinBudget(layers.activeWeeks, gistRemaining);
  const months = selectWithinBudget(layers.activeMonths, gistRemaining);
  const years = selectWithinBudget(layers.years, gistRemaining);

  // 计算最后一条日梗概覆盖到的日期：用于决定哪些 episodes/ 切片尚未写进日梗概
  let lastGistDay: string | null = null;
  for (let i = layers.allDays.length - 1; i >= 0; i--) {
    if (FULL_DAY_RE.test(layers.allDays[i]!.key)) {
      lastGistDay = layers.allDays[i]!.key;
      break;
    }
  }
  if (
    opts.lastBedtimeNightDate &&
    FULL_DAY_RE.test(opts.lastBedtimeNightDate) &&
    (!lastGistDay || opts.lastBedtimeNightDate > lastGistDay)
  ) {
    lastGistDay = opts.lastBedtimeNightDate;
  }

  // 【最近的经历】：仅取晚于 lastGistDay 的活跃 episodes/ 切片正文（不含 episode_index）
  const dailyBudget = opts.dailyBodyCharBudget ?? DEFAULT_DAILY_BODY_CHAR_BUDGET;
  const episodeCandidates = opts.memoryIndex
    .listAllRows()
    .filter((r) => {
      if (r.space !== "episodes") return false;
      if (r.status !== "active" && r.status !== "disputed") return false;
      if (r.warmth === "cold") return false;
      const cardDay = localDay(Math.max(r.created_at, r.updated_at), opts.timeZone);
      return !lastGistDay || cardDay > lastGistDay;
    });

  const dailyKept: Array<{ day: string; body: string }> = [];
  let dailyUsed = 0;
  let dailyLoadedCount = 0;

  for (const row of episodeCandidates) {
    let raw: string;
    try {
      raw = await fs.readFile(path.join(memoryDir, row.path), "utf8");
    } catch {
      continue;
    }
    const rawBody = stripFrontmatter(raw).trim();
    if (!rawBody) continue;
    const felt = extractCardFelt(raw);
    const body = felt ? `${rawBody}\n（当时感受：${felt}）` : rawBody;
    dailyLoadedCount += 1;

    const cardDay = localDay(Math.max(row.created_at, row.updated_at), opts.timeZone);
    const len = charLen(body);
    if (dailyKept.length > 0 && dailyUsed + len > dailyBudget) {
      continue;
    }
    const finalBody = dailyKept.length === 0 && len > dailyBudget ? clipText(body, dailyBudget) : body;
    dailyKept.unshift({ day: cardDay, body: finalBody });
    dailyUsed += charLen(finalBody) + 2;
  }
  const dailyDropped = Math.max(0, dailyLoadedCount - dailyKept.length);

  // 【上一段末尾的原话】：从旧段末尾向前按字符预算截（默认 2000 字），按模糊时间分组
  const tailBudget = opts.tailCharBudget ?? DEFAULT_TAIL_CHAR_BUDGET;
  const tailEvents = opts.tailEvents ?? [];
  const rawTailItems: Array<{ at: number; line: string }> = [];
  for (const ev of tailEvents) {
    if (ev.role === "user") {
      const content =
        ev.status === "retracted"
          ? `（${userLabel}撤回了一条消息）`
          : opts.formatUserEvent
            ? opts.formatUserEvent(ev)
            : ev.content;
      const trimmed = content.trim();
      if (!trimmed) continue;
      const prefix = ev.kind === "door_note" ? `${userLabel}（门缝纸条）：` : `${userLabel}：`;
      rawTailItems.push({ at: ev.createdAt, line: `${prefix}${trimmed}` });
    } else if (ev.role === "assistant") {
      const rendered = opts.formatAssistantEvent ? opts.formatAssistantEvent(ev) : ev.content;
      const base = rendered.trim();
      if (!base && ev.status !== "retracted") continue;
      const text =
        ev.status === "retracted"
          ? `${base}（我后来撤回了这条消息，${userLabel}看不到内容）`
          : base;
      rawTailItems.push({ at: ev.createdAt, line: `我：${text}` });
    }
  }

  const keptTail: Array<{ at: number; line: string }> = [];
  let tailUsed = 0;
  for (let i = rawTailItems.length - 1; i >= 0; i--) {
    const item = rawTailItems[i]!;
    const len = charLen(item.line);
    if (keptTail.length > 0 && tailUsed + len > tailBudget) break;
    const line = keptTail.length === 0 && len > tailBudget ? clipText(item.line, tailBudget) : item.line;
    keptTail.unshift({ at: item.at, line });
    tailUsed += charLen(line) + 1;
  }

  const tailLines: string[] = [];
  let lastWhenLabel = "";
  let prevAt: number | null = null;
  for (const item of keptTail) {
    if (prevAt !== null) {
      const gap = gapHint(item.at - prevAt);
      if (gap) tailLines.push(gap);
    }
    const label = vagueMomentWhen(item.at, opts.nowMs, opts.timeZone);
    if (label && label !== lastWhenLabel) {
      tailLines.push(`── ${label} ──`);
      lastWhenLabel = label;
    }
    tailLines.push(item.line);
    prevAt = item.at;
  }

  const sections: string[] = [];
  if (years.length > 0) {
    sections.push(`【年】\n${years.map((g) => `${g.key}：${g.text}`).join("\n")}`);
  }
  if (months.length > 0) {
    sections.push(`【月】\n${months.map((g) => `${g.key}：${g.text}`).join("\n")}`);
  }
  if (weeks.length > 0) {
    sections.push(
      `【周】\n${weeks
        .map((g) => {
          const rel = vagueWeekLabel(g.key, today);
          return `${g.key}${rel ? `（${rel}）` : ""}：${g.text}`;
        })
        .join("\n")}`,
    );
  }
  if (days.length > 0) {
    sections.push(
      `【天】\n${days.map((g) => `${shortDay(g.key)}（${vagueDayLabel(g.key, today)}）：${g.text}`).join("\n")}`,
    );
  }
  if (dailyKept.length > 0) {
    const dailyLines: string[] = [];
    if (dailyDropped > 0) {
      dailyLines.push(`（更早的 ${dailyDropped} 篇近期情景笔记未展开，需要时用 grep / read 查找）`);
    }
    let lastCardDay = "";
    for (const item of dailyKept) {
      if (item.day !== lastCardDay) {
        dailyLines.push(`${shortDay(item.day)}（${vagueDayLabel(item.day, today)}）`);
        lastCardDay = item.day;
      }
      dailyLines.push(item.body);
    }
    sections.push(`【最近的经历】\n${dailyLines.join("\n")}`);
  }
  if (tailLines.length > 0) {
    sections.push(`【上一段末尾的原话】\n${tailLines.join("\n")}`);
  }

  if (sections.length === 0) return null;

  return [
    "<continuity>",
    "接着之前的日子往下过：上一段会话已整理收尾并切入新段。以下是之前留下的梗概、近期情景笔记与上一段末尾的原话，更早的细节在记忆库里，需要时用 grep / read 查找。",
    "",
    ...sections.flatMap((s, idx) => (idx === 0 ? [s] : ["", s])),
    "</continuity>",
  ].join("\n");
}

/**
 * 拼装截至某历史日（严格早于 upToDay）的时间梗概连续性块，供历史搬家（lite_day / wrapup）与冷写整理衔接前文脉络：
 * - 严格截断至 upToDay 之前，绝不剧透未来日期；
 * - 复用四层激活态零重叠视图，按从近往远保底分配预算（默认 2400 字）。
 */
export async function buildHistoricalGistContinuity(
  memoryDir: string,
  upToDay: string,
  charBudget = 2_400,
): Promise<string | null> {
  if (!FULL_DAY_RE.test(upToDay) || charBudget < 120) return null;
  const layers = await selectActiveGistLayers(memoryDir, upToDay);
  const shortDay = (day: string) => (day.startsWith(upToDay.slice(0, 5)) ? day.slice(5) : day);

  const pastDays = layers.activeDays.filter((d) => d.key < upToDay);
  const pastWeeks = layers.activeWeeks.filter((w) => isoWeekEnd(w.key) < upToDay);
  const pastMonths = layers.activeMonths.filter((m) => lastDayOfMonth(m.key) < upToDay);
  const pastYears = layers.years.filter((y) => y.key < upToDay.slice(0, 4));

  const remaining = { chars: charBudget };
  const days = selectWithinBudget(pastDays, remaining);
  const weeks = selectWithinBudget(pastWeeks, remaining);
  const months = selectWithinBudget(pastMonths, remaining);
  const years = selectWithinBudget(pastYears, remaining);

  const sections: string[] = [];
  if (years.length > 0) {
    sections.push(`【年】\n${years.map((g) => `${g.key}：${g.text}`).join("\n")}`);
  }
  if (months.length > 0) {
    sections.push(`【月】\n${months.map((g) => `${g.key}：${g.text}`).join("\n")}`);
  }
  if (weeks.length > 0) {
    sections.push(
      `【周】\n${weeks
        .map((g) => {
          const rel = vagueWeekLabel(g.key, upToDay);
          return `${g.key}${rel ? `（${rel}）` : ""}：${g.text}`;
        })
        .join("\n")}`,
    );
  }
  if (days.length > 0) {
    sections.push(
      `【天】\n${days.map((g) => `${shortDay(g.key)}（${vagueDayLabel(g.key, upToDay)}）：${g.text}`).join("\n")}`,
    );
  }
  if (sections.length === 0) return null;

  return [
    "<continuity>",
    `以下是截至 ${upToDay} 之前已留下的时间梗概（供衔接前后脉络与判断跨天长线，需要核对具体专卡时用 glob / grep / read 查阅）：`,
    "",
    ...sections.flatMap((s, idx) => (idx === 0 ? [s] : ["", s])),
    "</continuity>",
  ].join("\n");
}

/** 兼容入口：仅拼装梗概 + 未入日梗概的近期情景笔记 */
export async function buildGistBlock(
  dataDir: string,
  memoryIndex: MemoryIndex,
  charBudget = DEFAULT_GIST_CHAR_BUDGET,
): Promise<string | null> {
  return buildContinuityBlock({
    dataDir,
    memoryIndex,
    nowMs: Date.now(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    gistCharBudget: charBudget,
  });
}
