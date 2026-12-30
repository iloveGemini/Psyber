import path from "node:path";
import YAML from "yaml";
import { addCalendarDays, localDateStartMs, localDay } from "../core/clock.ts";
import {
  buildLessonSituationTriggers,
  type LessonSituationTriggers,
} from "./lesson_slots.ts";

export type CardKind = string;
/**
 * 内容有效性状态（回答「里面写的东西现在还作不作数」）：
 * - 新标准值：active（有效）| disputed（有分歧/待确认）| obsolete（已废止/被推翻，仅作史料，彻底退出自动召回）
 * - 索引层运行态：faded（到期短期 state 卡在索引层自动视为「内容仍有效 + 冷态 warmth=cold」，磁盘保持 active）
 */
export type CardStatus = "active" | "disputed" | "obsolete" | "faded";
/** 记忆冷热（回答「平时泛聊该不该抢注意力预算」）：warm=常规活跃，cold=平时隐身、点名秒捞 */
export type CardWarmth = "warm" | "cold";
export type DateKind = "ordinary" | "celebrate" | "gentle" | "deadline";

export const VALID_CARD_KINDS = new Set<string>([
  "episode",
  "reflection",
  "lesson",
  "state",
  "work",
  "serial",
  "note",
  "entity",
  "favorite",
  "sensitive",
]);
/** Psyber 写入磁盘 Markdown frontmatter 允许的 status 值（不含仅由系统在索引层维护的 faded） */
export const VALID_FRONTMATTER_STATUSES = new Set<CardStatus>([
  "active",
  "disputed",
  "obsolete",
]);
/** 解析与索引层兼容的完整状态集合（保留 faded 供索引层过期态与历史磁盘文件兼容读取） */
export const VALID_CARD_STATUSES = new Set<CardStatus>([
  "active",
  "disputed",
  "obsolete",
  "faded",
]);
export const VALID_CARD_WARMTHS = new Set<CardWarmth>(["warm", "cold"]);
export const VALID_DATE_KINDS = new Set<DateKind>(["ordinary", "celebrate", "gentle", "deadline"]);

export interface ParsedCard {
  relPath: string;
  space: string;
  title: string;
  kind: CardKind;
  status: CardStatus;
  warmth: CardWarmth;
  tags: string[];
  whenToRecall: string | null;
  dateKind: DateKind;
  ttlDays: number | null;
  expiresAt: number | null;
  pinned: boolean;
  felt: string | null;
  sourceSeq: [number, number] | null;
  createdAt: number;
  updatedAt: number;
  body: string;
  rawFrontmatter: Record<string, unknown>;
  /** 仅 `lessons/` 卡片生成：手写严格槽位 + `when_to_recall` 0-token 自动提取宽松标签（Spec 14 §5.2） */
  situationTriggers: LessonSituationTriggers | null;
}

/** 从情景卡片 Markdown 的 YAML frontmatter 提取可选 felt 字段（单行感受） */
export function extractCardFelt(markdown: string): string | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return null;
  try {
    const parsed = YAML.parse(match[1]);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rawFelt = (parsed as Record<string, unknown>).felt;
      if (typeof rawFelt === "string" && rawFelt.trim()) {
        return rawFelt.trim();
      }
    }
  } catch {
    // 忽略损坏 frontmatter
  }
  return null;
}

/** 根据相对路径推导卡片所属空间标识（对顶层目录统一做大小写归一化，防止 macOS 大小写不敏感磁盘绕过分区判定） */
export function inferSpace(relPath: string): string {
  const lowerRel = relPath.toLowerCase();
  if (lowerRel === "core/self.md") return "self";
  if (lowerRel === "core/user.md") return "user";
  const parts = relPath.split("/");
  const top = (parts[0] ?? "").toLowerCase();
  if (
    top === "core" ||
    top === "episodes" ||
    top === "gists" ||
    top === "reflections" ||
    top === "lessons" ||
    top === "favorite" ||
    top === "sensitive" ||
    top === "private"
  ) {
    return top;
  }
  if (top === "threads" && parts.length >= 3) {
    return `thread:${parts[1]}`;
  }
  if (top === "entities" && parts.length >= 3) {
    return `entity:${parts[1]}`;
  }
  return top;
}

function defaultKindForSpace(space: string, _relPath: string): CardKind {
  if (space === "episodes") return "episode";
  if (space === "reflections") return "reflection";
  if (space === "gists") return "note";
  if (space === "lessons") return "lesson";
  if (space.startsWith("entity:")) return "entity";
  if (space === "favorite") return "favorite";
  if (space === "sensitive") return "sensitive";
  if (space.startsWith("thread:")) return "note";
  return "note";
}

function resolveCardKind(space: string, relPath: string, rawKindInput: unknown): CardKind {
  const rawKind = typeof rawKindInput === "string" ? rawKindInput.trim() : "";
  // 历史短期 state 卡兼容保留（含旧版 episodes/ 下显式标 kind: state 的卡片）
  if (rawKind === "state" && space !== "reflections" && space !== "gists") {
    return "state";
  }
  // threads/ 放开让写记忆的人自由定义简短分类词（不限枚举），不写则缺省为 note
  if (space.startsWith("thread:")) {
    if (rawKind && !/[\r\n\t]/.test(rawKind)) {
      return rawKind.slice(0, 32);
    }
    return "note";
  }
  // 其余固定目录一律由目录决定语义，不再强依赖 frontmatter 重复声明 kind
  return defaultKindForSpace(space, relPath);
}

export function splitFrontmatter(markdown: string): { yamlText: string | null; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) {
    return { yamlText: null, body: markdown };
  }
  return {
    yamlText: match[1],
    body: markdown.slice(match[0].length),
  };
}

function extractFirstHeading(body: string): string | null {
  const match = /^#\s+(.+)$/m.exec(body);
  return match ? match[1].trim() : null;
}

function fallbackTitleFromPath(relPath: string): string {
  const base = path.basename(relPath, ".md");
  return (
    base
      .replace(/^\d{4}-(?:\d{2}-\d{2}|W\d{2}|\d{2})-/, "")
      .replace(/^\d{4}-/, "")
      .replace(/^(?:ep|rf|st)-/, "") || base
  );
}

function datePrefixFromPath(relPath: string): string | null {
  const epMatch = /^episodes\/(\d{4})\/(\d{2})\/(\d{2})\//.exec(relPath);
  if (epMatch) {
    return `${epMatch[1]}-${epMatch[2]}-${epMatch[3]}`;
  }
  const base = path.basename(relPath, ".md");
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(base);
  return match ? match[1] : null;
}

function normalizeTag(tag: string): string {
  return tag.normalize("NFKC").trim();
}

export interface SplitStateMarkdown {
  /** 稳定的长期主线（## 进行中的长线 等非短期区块），适合放顶部 Static Prefix */
  longTerm: string | null;
  /** 易变的短期状态与待办（## 短期状态与待办，已按 today 过滤过期项），适合放尾部 <runtime_context> */
  shortTerm: string | null;
}

const SHORT_TERM_HEADING_RE = /^##\s*(?:近期)?(?:短期|临时|待办)/;
const EXPIRES_MARKER_RE = /\[(?:至|until:?)\s*(\d{4}-\d{2}-\d{2})\]/i;

function leadingIndentWidth(line: string): number {
  const m = /^[ \t]*/.exec(line);
  if (!m) return 0;
  let width = 0;
  for (const ch of m[0]) {
    width += ch === "\t" ? 2 : 1;
  }
  return width;
}

/**
 * 将 core/state.md 拆分为「长期主线」与「短期状态与待办」两部分，并过滤已过期的 `[至 YYYY-MM-DD]` 条目（含其缩进子行）：
 * - 长期部分放顶部 Static Prefix，保跨轮/跨段缓存稳定；
 * - 短期部分每轮实时注入尾部 <runtime_context>，盘中更新或跨午夜过期立刻生效且不破坏前缀缓存。
 */
export function splitStateMarkdown(markdown: string, today: string): SplitStateMarkdown {
  const { body } = splitFrontmatter(markdown);
  const lines = body.split(/\r?\n/);

  const longLines: string[] = [];
  const shortLines: string[] = [];
  let currentBucket: "preamble" | "long" | "short" = "preamble";
  let skippingExpiredIndent: number | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s+/.test(trimmed)) {
      skippingExpiredIndent = null;
      if (SHORT_TERM_HEADING_RE.test(trimmed)) {
        currentBucket = "short";
        shortLines.push(line);
      } else {
        currentBucket = "long";
        longLines.push(line);
      }
      continue;
    }

    if (skippingExpiredIndent !== null) {
      if (trimmed.length === 0) {
        skippingExpiredIndent = null;
      } else if (leadingIndentWidth(line) > skippingExpiredIndent) {
        continue;
      } else {
        skippingExpiredIndent = null;
      }
    }

    const expMatch = EXPIRES_MARKER_RE.exec(line);
    if (expMatch && expMatch[1]! < today) {
      skippingExpiredIndent = leadingIndentWidth(line);
      continue;
    }

    if (currentBucket === "short") {
      shortLines.push(line);
    } else if (currentBucket === "long") {
      longLines.push(line);
    } else {
      // 兼容无 ## 二级标题的旧版平铺 state.md：带 [至 YYYY-MM-DD] 的归短期，其余归长期
      if (expMatch) {
        shortLines.push(line);
      } else if (trimmed && !trimmed.startsWith("#")) {
        longLines.push(line);
      }
    }
  }

  const finalize = (bucketLines: string[]): string | null => {
    const hasContent = bucketLines.some((l) => {
      const t = l.trim();
      return t.length > 0 && !t.startsWith("#");
    });
    return hasContent ? bucketLines.join("\n").trim() : null;
  };

  return {
    longTerm: finalize(longLines),
    shortTerm: finalize(shortLines),
  };
}

/**
 * 过滤 core/state.md 中已过期的 `[至 YYYY-MM-DD]` 条目（含其缩进子行，硬护栏，防止过时短期状态继续注入）。
 * 若过滤后已无有效正文行，返回 null。
 */
export function filterActiveStateMarkdown(markdown: string, today: string): string | null {
  const { body } = splitFrontmatter(markdown);
  const lines = body.split(/\r?\n/);
  const kept: string[] = [];
  let hasContentLine = false;
  let skippingExpiredIndent: number | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^#{1,6}\s+/.test(trimmed)) {
      skippingExpiredIndent = null;
    } else if (skippingExpiredIndent !== null) {
      if (trimmed.length === 0) {
        skippingExpiredIndent = null;
      } else if (leadingIndentWidth(line) > skippingExpiredIndent) {
        continue;
      } else {
        skippingExpiredIndent = null;
      }
    }

    const expMatch = EXPIRES_MARKER_RE.exec(line);
    if (expMatch && expMatch[1]! < today) {
      skippingExpiredIndent = leadingIndentWidth(line);
      continue;
    }
    kept.push(line);
    if (trimmed && !trimmed.startsWith("#")) {
      hasContentLine = true;
    }
  }

  if (!hasContentLine) return null;
  return kept.join("\n").trim();
}

/**
 * 宽容解析 Markdown 卡片 Frontmatter（落实 NG-2：不因轻微格式偏差崩溃或回滚）。
 */
export function parseCardMarkdown(
  relPath: string,
  markdown: string,
  fileMtimeMs: number,
  timeZone: string,
  contentChanged = false,
): ParsedCard {
  const space = inferSpace(relPath);
  const { yamlText, body } = splitFrontmatter(markdown);

  let raw: Record<string, unknown> = {};
  if (yamlText !== null) {
    try {
      const parsed = YAML.parse(yamlText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        raw = parsed as Record<string, unknown>;
      }
    } catch {
      raw = {};
    }
  }

  const title =
    (typeof raw.title === "string" && raw.title.trim()) ||
    extractFirstHeading(body) ||
    fallbackTitleFromPath(relPath);

  const kind: CardKind = resolveCardKind(space, relPath, raw.kind);

  const rawStatus = typeof raw.status === "string" ? (raw.status.trim() as CardStatus) : null;
  const status: CardStatus =
    rawStatus && VALID_CARD_STATUSES.has(rawStatus) ? rawStatus : "active";

  const rawWarmth = typeof raw.warmth === "string" ? (raw.warmth.trim() as CardWarmth) : null;
  const warmth: CardWarmth =
    rawWarmth && VALID_CARD_WARMTHS.has(rawWarmth)
      ? rawWarmth
      : isLegacyColdStatus(status)
        ? "cold"
        : "warm";

  const rawDateKind =
    typeof raw.date_kind === "string" ? (raw.date_kind.trim() as DateKind) : null;
  const dateKind: DateKind =
    rawDateKind && VALID_DATE_KINDS.has(rawDateKind) ? rawDateKind : "ordinary";

  const tags: string[] = [];
  if (Array.isArray(raw.tags)) {
    for (const item of raw.tags) {
      const norm = normalizeTag(String(item));
      if (norm && !tags.includes(norm)) tags.push(norm);
    }
  } else if (typeof raw.tags === "string" && raw.tags.trim()) {
    tags.push(normalizeTag(raw.tags));
  }

  const whenToRecall =
    typeof raw.when_to_recall === "string" && raw.when_to_recall.trim()
      ? raw.when_to_recall.trim()
      : null;

  const mtimeDateStr = localDay(fileMtimeMs, timeZone);

  // created_at：优先 frontmatter created -> 路径/文件名日期 -> fileMtime 本地日期
  const createdDateStr =
    (typeof raw.created === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.created.trim())
      ? raw.created.trim()
      : null) ??
    datePrefixFromPath(relPath) ??
    mtimeDateStr;
  const createdAt = localDateStartMs(createdDateStr, timeZone);

  // updated_at：同日保留精确 mtime；episode 历史切片不因事后补链/修字被 mtime 拉成今天；
  // 非 import 且非 episode 的活卡内容变化时取 max 防改旧卡忘改日期
  let updatedAt =
    kind === "episode"
      ? createdDateStr === mtimeDateStr
        ? fileMtimeMs
        : createdAt
      : fileMtimeMs;
  if (typeof raw.updated === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.updated.trim())) {
    const updStr = raw.updated.trim();
    const parsedUpd = updStr === mtimeDateStr ? fileMtimeMs : localDateStartMs(updStr, timeZone);
    updatedAt =
      contentChanged && raw.source !== "import" && kind !== "episode"
        ? Math.max(parsedUpd, fileMtimeMs)
        : parsedUpd;
  }

  // 兼容短期 state 卡 TTL 与 expires_at（按日历日加减，免疫夏令时偏移）
  let ttlDays: number | null = null;
  let expiresAt: number | null = null;
  if (kind === "state" && status === "active") {
    const rawTtl = Number(raw.ttl_days);
    ttlDays = Number.isInteger(rawTtl) && rawTtl >= 1 && rawTtl <= 365 ? rawTtl : 10;

    if (typeof raw.expires_at === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.expires_at.trim())) {
      expiresAt = localDateStartMs(raw.expires_at.trim(), timeZone);
    } else if (typeof raw.expires_at === "number" && Number.isFinite(raw.expires_at)) {
      expiresAt = raw.expires_at;
    } else {
      const expireDateStr = addCalendarDays(createdDateStr, ttlDays);
      expiresAt = localDateStartMs(expireDateStr, timeZone);
    }
  }

  const pinned = raw.pinned === true;
  const felt = typeof raw.felt === "string" && raw.felt.trim() ? raw.felt.trim() : null;
  let sourceSeq: [number, number] | null = null;
  if (
    Array.isArray(raw.source_seq) &&
    raw.source_seq.length === 2 &&
    typeof raw.source_seq[0] === "number" &&
    typeof raw.source_seq[1] === "number" &&
    Number.isInteger(raw.source_seq[0]) &&
    Number.isInteger(raw.source_seq[1])
  ) {
    sourceSeq = [raw.source_seq[0], raw.source_seq[1]];
  }

  const situationTriggers =
    space === "lessons" ? buildLessonSituationTriggers(raw, whenToRecall) : null;

  return {
    relPath,
    space,
    title,
    kind,
    status,
    warmth,
    tags,
    whenToRecall,
    dateKind,
    ttlDays,
    expiresAt,
    pinned,
    felt,
    sourceSeq,
    createdAt,
    updatedAt,
    body,
    rawFrontmatter: raw,
    situationTriggers,
  };
}

/** 仅显式标为 obsolete 的卡片属于内容已废止（仅作史料，彻底退出所有自动召回） */
export function isObsoleteStatus(status: string): boolean {
  return status === "obsolete";
}

/** 索引层短期 TTL 到期态 faded 按「内容仍有效 + 冷态」处理 */
export function isLegacyColdStatus(status: string): boolean {
  return status === "faded";
}

/** 判断卡片内容本身是否仍然有效（active / disputed 以及兼容的旧冷态均为有效，仅 obsolete 废止） */
export function isCardContentValid(status: string): boolean {
  return !isObsoleteStatus(status);
}

/**
 * 计算卡片在给定时刻的有效状态：到期短期 state 卡在索引层自动视为 faded，绝不后台篡改磁盘 Markdown。
 */
export function effectiveStatus(
  row: { space: string; kind: string; status: string; expires_at: number | null },
  nowMs: number,
): CardStatus {
  if (
    row.kind === "state" &&
    row.status === "active" &&
    row.expires_at !== null &&
    row.expires_at <= nowMs
  ) {
    return "faded";
  }
  return row.status as CardStatus;
}

/**
 * 计算卡片的运行时记忆冷热（warm | cold）：
 * - 显式 warmth: cold、索引层到期 faded / state 卡、以及超 90 天未活跃无保护入链的 episodes/ 统一归入 cold；
 * - 冷卡平时泛聊/同空间顺带/1 跳自动跳过，但点名或高匹配追问时仍可精准捞出。
 */
export function effectiveWarmth(
  row: { space: string; kind: string; status: string; warmth?: string | null; expires_at: number | null },
  nowMs: number,
  isSoftColdEpisode = false,
): CardWarmth {
  if (isSoftColdEpisode) return "cold";
  if (row.warmth === "cold") return "cold";
  const st = effectiveStatus(row, nowMs);
  if (isLegacyColdStatus(st)) return "cold";
  return "warm";
}

/**
 * 提取适合「点名直呼」匹配的核心标题词：
 * - 去除常见日期前缀（如 2026-07-01 / 07-01 ）与分类前缀（如 线索· / 作品· / 经验· / 剧集· / 实体· / 原话·）
 * - 去除书名号/引号，规范化小写；过短（<2 字符）返回 null 防止泛词误撞
 */
export function extractDirectMatchTitle(rawTitle: string): string | null {
  let s = rawTitle.normalize("NFKC").trim();
  if (!s) return null;
  s = s.replace(/^(?:\d{4}-)?\d{2}-\d{2}\s+/, "");
  s = s.replace(/^(?:线索|作品|经验|剧集|电影|动画|综艺|书单|项目|实体|人物|原话|收藏|反思|记录)[·:：\-]\s*/, "");
  s = s.replace(/^[《「『"“'‘【\[]+|[》」』"”'’】\]]+$/g, "").trim();
  const lowered = s.toLowerCase();
  if (Array.from(lowered).length < 2) return null;
  return lowered;
}
