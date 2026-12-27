import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import {
  addCalendarDays,
  localDateStartMs,
  localDay,
} from "../core/clock.ts";
import { extractFtsTokens } from "../core/fts.ts";
import type { CardIndexRow } from "./index.ts";

/**
 * 明确过去回指与隐性归责线索正则：
 * 当用户话语里出现清晰的过去回指或归责表达（如“上次”“还记得”“你点的”“下次不许”）时，
 * 兜底放行 `needs_memory` 门控并豁免 `isBlankTurn`，同时触发原话补充轨向上借词，
 * 防止决策模型偶发低分误杀导致明显的“忘了上次那件事”或“记岔是谁提的”。
 */
export const PAST_CALLBACK_TRIGGERS =
  /(上次|上回|那次|那回|之前说过|之前提过|之前聊过|之前讲过|以前说过|以前提过|以前聊过|以前讲过|还记得|你记得|我记得你|前几天说|前阵子说|记得那|忘了.*那|说过.*吗|提过.*吗|你点[的过]|你选[的过]|你挑[的过]|你买[的过]|你推荐[的过]|你答应[的过]|你承诺[的过]|你之前说的|你上次说的|不是你说的|明明是你|谁让你|都怪你|怪你[点选挑买]|你背锅|我背锅|甩锅给|下次不许[点选挑买吃喝]|不许再[点选挑买吃喝])/;

export function hasPastCallbackCue(query: string): boolean {
  return PAST_CALLBACK_TRIGGERS.test(query);
}

export interface StructuredTimeFilter {
  /** 前后各放宽 1 天后的窗口起点（含，Unix ms） */
  startMs: number;
  /** 前后各放宽 1 天后的窗口终点（含，Unix ms） */
  endMs: number;
  /** 解析出的原始起止日（YYYY-MM-DD，未放宽前，便于调试与测试断言） */
  startDay: string;
  endDay: string;
  /** 命中的时间表达原文 */
  matchedText: string;
  /** 剥离纯时间词后的语义检索串（不把时间词混进向量/FTS；若剥离后过短则回退原句） */
  semanticQuery: string;
}

const WEEKDAY_CHAR_TO_ISO: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7,
};

const ZH_NUM_MAP: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function parseSmallZhOrDigitInt(raw: string): number | null {
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 && n <= 365 ? n : null;
  }
  if (raw in ZH_NUM_MAP) return ZH_NUM_MAP[raw]!;
  if (raw.startsWith("十") && raw.length === 2 && raw[1]! in ZH_NUM_MAP) {
    const ones = ZH_NUM_MAP[raw[1]!]!;
    return ones < 10 ? 10 + ones : null;
  }
  if (raw.length === 2 && raw[1] === "十" && raw[0]! in ZH_NUM_MAP) {
    const tens = ZH_NUM_MAP[raw[0]!]!;
    return tens >= 2 && tens <= 9 ? tens * 10 : null;
  }
  if (raw.length === 3 && raw[1] === "十" && raw[0]! in ZH_NUM_MAP && raw[2]! in ZH_NUM_MAP) {
    const tens = ZH_NUM_MAP[raw[0]!]!;
    const ones = ZH_NUM_MAP[raw[2]!]!;
    return tens >= 2 && tens <= 9 && ones >= 1 && ones <= 9 ? tens * 10 + ones : null;
  }
  return null;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isoDayOfWeek(dayStr: string): number {
  const [y, m, d] = dayStr.split("-").map(Number);
  const dow = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
  return dow === 0 ? 7 : dow;
}

function buildSemanticQuery(original: string, matchedText: string): string {
  // 连带剥离紧贴时间词后的纯时段修饰（如“昨天晚上”“上周三下午”）
  const escaped = matchedText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const stripped = original
    .replace(new RegExp(`${escaped}(?:凌晨|早上|上午|中午|下午|傍晚|晚上|深夜|夜里|那天|那时候|左右)?`, "g"), " ")
    .replace(/[，。！？、,.!?；;：\s]+/g, " ")
    .trim();
  // 剥离后至少剩 2 个非空白字符才采用，避免“昨天呢？”这类短句变成空查询
  const meaningfulLen = stripped.replace(/[\p{P}\p{S}\s]+/gu, "").length;
  return meaningfulLen >= 2 ? stripped : original;
}

function finalizeRange(
  startDay: string,
  endDay: string,
  matchedText: string,
  originalQuery: string,
  timeZone: string,
): StructuredTimeFilter {
  // 前后各放宽 1 天，容忍跨午夜熬夜对话与用户记错一天的偏差
  const paddedStart = addCalendarDays(startDay, -1);
  const paddedEndExclusive = addCalendarDays(endDay, 2);
  const startMs = localDateStartMs(paddedStart, timeZone);
  const endMs = localDateStartMs(paddedEndExclusive, timeZone) - 1;
  return {
    startMs,
    endMs,
    startDay,
    endDay,
    matchedText,
    semanticQuery: buildSemanticQuery(originalQuery, matchedText),
  };
}

/**
 * 从当前用户消息中解析结构化时间范围（前后各放宽 1 天），并输出剥离纯时间词后的语义查询串。
 * 设计考量：向量模型和 2-gram FTS 对“上周三”“前几天”几乎是盲的，混进语义只会稀释主题词权重；
 * 时间只用于结构化收窄候选池，窗口内无命中时由调用方回落全集。
 */
export function parseStructuredTimeFilter(
  query: string,
  nowMs: number,
  timeZone: string,
): StructuredTimeFilter | null {
  const today = localDay(nowMs, timeZone);
  const [nowY, nowM, nowD] = today.split("-").map(Number) as [number, number, number];
  const todayDow = isoDayOfWeek(today);

  // 1) 完整日期：YYYY年M月D日/号 或 YYYY-MM-DD / YYYY/M/D
  const fullDateRe = /(?:(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?|(20\d{2})[-/](\d{1,2})[-/](\d{1,2}))/;
  const fullM = fullDateRe.exec(query);
  if (fullM) {
    const y = Number(fullM[1] ?? fullM[4]);
    const m = Number(fullM[2] ?? fullM[5]);
    const d = Number(fullM[3] ?? fullM[6]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m)) {
      const day = `${y}-${pad2(m)}-${pad2(d)}`;
      return finalizeRange(day, day, fullM[0], query, timeZone);
    }
  }

  const monthPartBounds = (y: number, m: number, part?: string): [number, number] => {
    const lastD = daysInMonth(y, m);
    const s = part === "中旬" ? 10 : part === "下旬" || part === "底" || part === "末" ? 20 : 1;
    const e = part === "初" || part === "上旬" ? 10 : part === "中旬" ? 20 : lastD;
    return [s, e];
  };

  // 2) 年+月：YYYY年M月（可选 初/上旬/中旬/下旬/底/末）
  const yearMonthRe = /(20\d{2})\s*年\s*(\d{1,2})\s*月(初|上旬|中旬|下旬|底|末)?/;
  const ymM = yearMonthRe.exec(query);
  if (ymM) {
    const y = Number(ymM[1]);
    const m = Number(ymM[2]);
    if (m >= 1 && m <= 12) {
      const [s, e] = monthPartBounds(y, m, ymM[3]);
      return finalizeRange(`${y}-${pad2(m)}-${pad2(s)}`, `${y}-${pad2(m)}-${pad2(e)}`, ymM[0], query, timeZone);
    }
  }

  // 3) 去年 / 前年（前置到无年份月日/月份之前，避免“去年3月5日”“去年3月初”被误判成今年）
  const relYearRe =
    /(去年|前年)(?:\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]|\s*(\d{1,2})\s*月(初|上旬|中旬|下旬|底|末|份)?|\s*(春天|春季|夏天|夏季|秋天|秋季|冬天|冬季))?/;
  const ryM = relYearRe.exec(query);
  if (ryM) {
    const y = ryM[1] === "去年" ? nowY - 1 : nowY - 2;
    if (ryM[2] && ryM[3]) {
      const m = Number(ryM[2]);
      const d = Number(ryM[3]);
      if (m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m)) {
        const day = `${y}-${pad2(m)}-${pad2(d)}`;
        return finalizeRange(day, day, ryM[0], query, timeZone);
      }
    }
    if (ryM[4]) {
      const m = Number(ryM[4]);
      if (m >= 1 && m <= 12) {
        const [s, e] = monthPartBounds(y, m, ryM[5]);
        return finalizeRange(`${y}-${pad2(m)}-${pad2(s)}`, `${y}-${pad2(m)}-${pad2(e)}`, ryM[0], query, timeZone);
      }
    }
    if (ryM[6]) {
      const season = ryM[6];
      if (season.startsWith("春")) return finalizeRange(`${y}-03-01`, `${y}-05-31`, ryM[0], query, timeZone);
      if (season.startsWith("夏")) return finalizeRange(`${y}-06-01`, `${y}-08-31`, ryM[0], query, timeZone);
      if (season.startsWith("秋")) return finalizeRange(`${y}-09-01`, `${y}-11-30`, ryM[0], query, timeZone);
      return finalizeRange(`${y}-12-01`, `${y + 1}-02-${pad2(daysInMonth(y + 1, 2))}`, ryM[0], query, timeZone);
    }
    return finalizeRange(`${y}-01-01`, `${y}-12-31`, ryM[0], query, timeZone);
  }

  // 4) 月+日：M月D日/号（若今年该日期晚于今天，自动回推去年）
  const monthDayRe = /(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/;
  const mdM = monthDayRe.exec(query);
  if (mdM) {
    const m = Number(mdM[1]);
    const d = Number(mdM[2]);
    if (m >= 1 && m <= 12) {
      let y = nowY;
      if (m > nowM || (m === nowM && d > nowD)) y -= 1;
      if (d >= 1 && d <= daysInMonth(y, m)) {
        const day = `${y}-${pad2(m)}-${pad2(d)}`;
        return finalizeRange(day, day, mdM[0], query, timeZone);
      }
    }
  }

  // 5) 相对周 + 具体星期：上周三 / 上星期五 / 这周一 / 本周二
  const relWeekdayRe = /(上个?(?:周|星期|礼拜)|(?:这|本)(?:个)?(?:周|星期|礼拜))([一二三四五六日天])/;
  const rwM = relWeekdayRe.exec(query);
  if (rwM) {
    const targetDow = WEEKDAY_CHAR_TO_ISO[rwM[2]!];
    if (targetDow) {
      const isLastWeek = rwM[1]!.startsWith("上");
      const mondayOffset = -(todayDow - 1);
      const delta = isLastWeek
        ? mondayOffset - 7 + (targetDow - 1)
        : mondayOffset + (targetDow - 1);
      // “这周X”若落在未来，不作为历史回溯过滤
      if (delta <= 0) {
        const day = addCalendarDays(today, delta);
        return finalizeRange(day, day, rwM[0], query, timeZone);
      }
    }
  }

  // 6) 相对天数：大前天 / 前天 / 昨天 / N天前 / 前几天
  const relDayExactRe = /(大前天|前天|前日|昨天|昨日)/;
  const rdM = relDayExactRe.exec(query);
  if (rdM) {
    const offset =
      rdM[1] === "大前天" ? -3 : rdM[1] === "前天" || rdM[1] === "前日" ? -2 : -1;
    const day = addCalendarDays(today, offset);
    return finalizeRange(day, day, rdM[0], query, timeZone);
  }

  const nDaysAgoRe = /(\d{1,3}|[一二两三四五六七八九十]{1,3})\s*天前/;
  const ndM = nDaysAgoRe.exec(query);
  if (ndM) {
    const n = parseSmallZhOrDigitInt(ndM[1]!);
    if (n !== null) {
      const day = addCalendarDays(today, -n);
      return finalizeRange(day, day, ndM[0], query, timeZone);
    }
  }

  const fewDaysRe = /(前几天|这几天|近几天|前阵子)/;
  const fdM = fewDaysRe.exec(query);
  if (fdM) {
    const span = fdM[1] === "前阵子" ? 14 : 7;
    return finalizeRange(addCalendarDays(today, -span), addCalendarDays(today, -1), fdM[0], query, timeZone);
  }

  // 7) 整周范围：上周 / 上星期 / 上礼拜 / 两周前 / 半个月前
  const lastWeekRe = /(上个?(?:周|星期|礼拜))/;
  const lwM = lastWeekRe.exec(query);
  if (lwM) {
    const lastMonday = addCalendarDays(today, -(todayDow - 1) - 7);
    const lastSunday = addCalendarDays(lastMonday, 6);
    return finalizeRange(lastMonday, lastSunday, lwM[0], query, timeZone);
  }

  const twoWeeksRe = /(两周前|前两周|半个月前)/;
  const twM = twoWeeksRe.exec(query);
  if (twM) {
    return finalizeRange(addCalendarDays(today, -18), addCalendarDays(today, -10), twM[0], query, timeZone);
  }

  // 8) 相对月 / 单独月份：上个月 / 这个月 / M月初·上旬·中旬·下旬·月底
  const relMonthRe = /(上个?月|这个月|本月)/;
  const rmM = relMonthRe.exec(query);
  if (rmM) {
    if (rmM[1]!.startsWith("上")) {
      const y = nowM === 1 ? nowY - 1 : nowY;
      const m = nowM === 1 ? 12 : nowM - 1;
      return finalizeRange(`${y}-${pad2(m)}-01`, `${y}-${pad2(m)}-${pad2(daysInMonth(y, m))}`, rmM[0], query, timeZone);
    }
    return finalizeRange(`${nowY}-${pad2(nowM)}-01`, today, rmM[0], query, timeZone);
  }

  const bareMonthRe = /(?<!\d)(\d{1,2})\s*月(初|上旬|中旬|下旬|底|末|份)/;
  const bmM = bareMonthRe.exec(query);
  if (bmM) {
    const m = Number(bmM[1]);
    if (m >= 1 && m <= 12) {
      const y = m > nowM ? nowY - 1 : nowY;
      const [s, e] = monthPartBounds(y, m, bmM[2]);
      return finalizeRange(`${y}-${pad2(m)}-${pad2(s)}`, `${y}-${pad2(m)}-${pad2(e)}`, bmM[0], query, timeZone);
    }
  }

  return null;
}

const EPISODE_PATH_DATE_RE = /^episodes\/(\d{4})\/(\d{2})\/(\d{2})\//;

/**
 * 判断卡片是否落入结构化时间窗口：
 * - `episodes/YYYY/MM/DD/...` 优先取路径日期（避免后续微调 updated_at 漂移），兼顾 created_at；
 * - 其他空间（threads/entities/favorite/lessons/sensitive）取 created_at 或 updated_at 任一落入窗口。
 */
export function matchesTimeFilter(
  row: CardIndexRow,
  filter: StructuredTimeFilter,
  timeZone: string,
): boolean {
  if (row.space === "episodes") {
    const m = EPISODE_PATH_DATE_RE.exec(row.path);
    if (m) {
      const dayStr = `${m[1]}-${m[2]}-${m[3]}`;
      const dayStart = localDateStartMs(dayStr, timeZone);
      const dayEnd = localDateStartMs(addCalendarDays(dayStr, 1), timeZone) - 1;
      return dayEnd >= filter.startMs && dayStart <= filter.endMs;
    }
    return row.created_at >= filter.startMs && row.created_at <= filter.endMs;
  }
  return (
    (row.created_at >= filter.startMs && row.created_at <= filter.endMs) ||
    (row.updated_at >= filter.startMs && row.updated_at <= filter.endMs)
  );
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/;

/**
 * 第二层称呼停用词：从 `core/self.md` 与 `core/user.md` 的 frontmatter（`name`/`nickname`/`aliases`）
 * 提取双方固定称呼并切分为 FTS 2-gram 词元。
 * 刻意不把 `core/glossary.md` 的暗语/内部梗加入停用词，避免误杀高区分度专属检索词。
 */
export async function loadAliasStopTokens(memoryDir: string): Promise<Set<string>> {
  const stopTokens = new Set<string>();
  const coreFiles = ["core/self.md", "core/user.md"];

  for (const rel of coreFiles) {
    let raw: string;
    try {
      raw = await fs.readFile(path.join(memoryDir, rel), "utf8");
    } catch {
      continue;
    }
    const fmMatch = FRONTMATTER_RE.exec(raw);
    if (!fmMatch) continue;
    let parsed: unknown;
    try {
      parsed = YAML.parse(fmMatch[1]!);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    const names: string[] = [];
    for (const key of ["name", "nickname"]) {
      if (typeof obj[key] === "string" && obj[key].trim()) {
        names.push(obj[key].trim());
      }
    }
    if (Array.isArray(obj.aliases)) {
      for (const a of obj.aliases) {
        if (typeof a === "string" && a.trim()) names.push(a.trim());
      }
    }
    for (const name of names) {
      for (const tok of extractFtsTokens(name)) {
        stopTokens.add(tok);
      }
    }
  }

  return stopTokens;
}

// ---------------------------------------------------------------------------
// 专名直通（Entity Direct-Match Lane）
// ---------------------------------------------------------------------------

export interface EntityDirectMatch {
  row: CardIndexRow;
  entityId: string;
  matchedTerm: string;
}

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const ASCII_WORD_TERM_RE = /^[a-z0-9][a-z0-9 _-]*[a-z0-9]$|^[a-z0-9]$/;
const ASCII_ALNUM_CHAR_RE = /[a-z0-9]/;

/**
 * 判断专名或别名是否满足直通触发门槛：
 * - 含 emoji 的词条允许单字符触发（如专属表情外号）；
 * - 其余词条至少包含 2 个有效字符，避免单字（如“他”“猫”“A”）高频误触发。
 */
export function isEligibleEntityTrigger(rawTerm: string): boolean {
  const term = rawTerm.normalize("NFKC").trim();
  if (!term) return false;
  if (EMOJI_RE.test(term)) return true;
  const meaningful = term.replace(/[\p{P}\p{S}\s]+/gu, "");
  return Array.from(meaningful).length >= 2;
}

function queryMatchesEntityTerm(normalizedQuery: string, rawTerm: string): boolean {
  if (!isEligibleEntityTrigger(rawTerm)) return false;
  const term = rawTerm.normalize("NFKC").trim().toLowerCase();
  if (!term) return false;
  if (!EMOJI_RE.test(term) && ASCII_WORD_TERM_RE.test(term)) {
    let idx = normalizedQuery.indexOf(term);
    while (idx !== -1) {
      const before = idx > 0 ? normalizedQuery[idx - 1]! : "";
      const after = idx + term.length < normalizedQuery.length ? normalizedQuery[idx + term.length]! : "";
      const leftOk = !before || !ASCII_ALNUM_CHAR_RE.test(before);
      const rightOk = !after || !ASCII_ALNUM_CHAR_RE.test(after);
      if (leftOk && rightOk) return true;
      idx = normalizedQuery.indexOf(term, idx + 1);
    }
    return false;
  }
  return normalizedQuery.includes(term);
}

function resolveEntityCardRow(
  entityId: string,
  category: string | undefined,
  name: string | undefined,
  entityRows: readonly CardIndexRow[],
): CardIndexRow | null {
  if (category) {
    const exactCatPath = `entities/${category}/${entityId}.md`;
    const hit = entityRows.find((r) => r.path === exactCatPath);
    if (hit) return hit;
  }
  const exactRootPath = `entities/${entityId}.md`;
  const rootHit = entityRows.find((r) => r.path === exactRootPath);
  if (rootHit) return rootHit;

  const baseSuffix = `/${entityId}.md`;
  const byBasename = entityRows.find((r) => r.path.endsWith(baseSuffix));
  if (byBasename) return byBasename;

  if (name) {
    const normName = name.normalize("NFKC").trim().toLowerCase();
    if (normName) {
      const byTitle = entityRows.find((r) => {
        const t = r.title.normalize("NFKC").trim().toLowerCase();
        return (
          t === normName ||
          t.startsWith(`${normName}（`) ||
          t.startsWith(`${normName}(`) ||
          t.startsWith(`${normName} ·`) ||
          t.startsWith(`${normName}·`) ||
          t.startsWith(`${normName} `)
        );
      });
      if (byTitle) return byTitle;
    }
  }
  return null;
}

const ENTITY_URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;
const ENTITY_PRODUCT_PHRASE_RE =
  /\bclaude\s+(?:chat|code|ai|api|sonnet|opus|haiku|pro|max|desktop|app|console)\b/gi;

function sanitizeQueryForEntityMatch(query: string): string {
  return query
    .normalize("NFKC")
    .replace(ENTITY_URL_RE, " ")
    .replace(ENTITY_PRODUCT_PHRASE_RE, " ")
    .toLowerCase();
}

/**
 * 专名直通匹配：扫描 `entities/REGISTRY.yaml` 中的本名（`name`）与别名（`aliases`），
 * 单字不算、emoji 算；匹配前剥离 URL 与常见产品名短语，避免链接或外部产品名误击中本地实体。
 */
export async function loadEntityDirectMatches(
  memoryDir: string,
  query: string,
  allValidNonCore: readonly CardIndexRow[],
  opts: { maxMatches?: number } = {},
): Promise<EntityDirectMatch[]> {
  const normalizedQuery = sanitizeQueryForEntityMatch(query);
  if (!normalizedQuery.trim()) return [];

  let rawYaml: string;
  try {
    rawYaml = await fs.readFile(path.join(memoryDir, "entities/REGISTRY.yaml"), "utf8");
  } catch {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = YAML.parse(rawYaml);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const entitiesObj = (parsed as { entities?: unknown }).entities;
  if (!entitiesObj || typeof entitiesObj !== "object" || Array.isArray(entitiesObj)) return [];

  const entityRows = allValidNonCore.filter(
    (r) => r.space === "entities" || r.path.startsWith("entities/"),
  );
  if (entityRows.length === 0) return [];

  const bestByPath = new Map<string, EntityDirectMatch>();
  for (const [entityId, rawEntry] of Object.entries(entitiesObj as Record<string, unknown>)) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as { name?: unknown; category?: unknown; aliases?: unknown };
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    const category = typeof entry.category === "string" ? entry.category.trim() : undefined;
    const terms: string[] = [];
    if (name) terms.push(name);
    if (Array.isArray(entry.aliases)) {
      for (const al of entry.aliases) {
        if (typeof al === "string" && al.trim()) terms.push(al.trim());
      }
    }

    let matchedTerm: string | null = null;
    for (const term of terms) {
      if (queryMatchesEntityTerm(normalizedQuery, term)) {
        if (!matchedTerm || term.length > matchedTerm.length) {
          matchedTerm = term;
        }
      }
    }
    if (!matchedTerm) continue;

    const row = resolveEntityCardRow(entityId, category, name || undefined, entityRows);
    if (!row) continue;

    const prev = bestByPath.get(row.path);
    if (!prev || matchedTerm.length > prev.matchedTerm.length) {
      bestByPath.set(row.path, { row, entityId, matchedTerm });
    }
  }

  const maxMatches = Math.max(1, opts.maxMatches ?? 3);
  return Array.from(bestByPath.values())
    .sort(
      (a, b) =>
        b.matchedTerm.length - a.matchedTerm.length || b.row.updated_at - a.row.updated_at,
    )
    .slice(0, maxMatches);
}

// ---------------------------------------------------------------------------
// 纯函数倒排秩融合（RRF）：生产召回与离线调参共用同一套零依赖融合逻辑
// ---------------------------------------------------------------------------

export interface RrfRankList<T> {
  items: readonly T[];
  weight?: number;
}

export interface RrfFusedItem<T> {
  id: string;
  item: T;
  rrfScore: number;
  /** 各输入榜单中的 1-based 排名（未出现在对应榜单则为 null） */
  ranks: Array<number | null>;
}

export function fuseRankListsRrf<T>(
  lists: readonly RrfRankList<T>[],
  getId: (item: T) => string,
  opts: { k?: number; limit?: number } = {},
): RrfFusedItem<T>[] {
  const k = typeof opts.k === "number" && opts.k > 0 ? opts.k : 60;
  const fused = new Map<string, RrfFusedItem<T>>();

  for (let listIdx = 0; listIdx < lists.length; listIdx++) {
    const list = lists[listIdx]!;
    const weight = typeof list.weight === "number" && Number.isFinite(list.weight) ? list.weight : 1.0;
    const seenInList = new Set<string>();
    for (let rank = 0; rank < list.items.length; rank++) {
      const item = list.items[rank]!;
      const id = getId(item);
      if (seenInList.has(id)) continue;
      seenInList.add(id);

      const contribution = weight / (k + rank + 1);
      const prev = fused.get(id);
      if (prev) {
        prev.rrfScore += contribution;
        prev.ranks[listIdx] = rank + 1;
      } else {
        const ranks = new Array<number | null>(lists.length).fill(null);
        ranks[listIdx] = rank + 1;
        fused.set(id, {
          id,
          item,
          rrfScore: contribution,
          ranks,
        });
      }
    }
  }

  const sorted = Array.from(fused.values()).sort((a, b) => b.rrfScore - a.rrfScore);
  return typeof opts.limit === "number" && opts.limit >= 0 ? sorted.slice(0, opts.limit) : sorted;
}
