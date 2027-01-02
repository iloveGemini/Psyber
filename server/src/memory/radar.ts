import fs from "node:fs/promises";
import path from "node:path";
import type { Database } from "bun:sqlite";
import YAML from "yaml";
import type { Clock } from "../core/clock.ts";
import { localDay } from "../core/clock.ts";
import {
  DEFAULT_RECALL_CONFIG,
  mergeRadarConfig,
  type RadarConfig,
  type RadarThresholdsConfig,
} from "../core/config.ts";
import {
  sanitizeUnicode,
  type DecisionClient,
  type DecisionQuestion,
} from "../core/decision.ts";
import type { EmbeddingClient } from "../core/embedding.ts";
import { noopLogger, sanitizeLogError, type RuntimeLogger } from "../core/logger.ts";
import { readPrompt, stripFrontmatter } from "../core/prompts.ts";
import {
  combineTimeoutSignal,
  ensureCardChunkEmbeddings,
  maxChunkPairSimilarity,
  type EmbeddedCardChunk,
} from "./embeddings.ts";
import {
  effectiveStatus,
  effectiveWarmth,
  isCardContentValid,
  splitFrontmatter,
} from "./frontmatter.ts";
import { normalizeWikiTitle, type CardIndexRow, type MemoryIndex } from "./index.ts";
import {
  hasValidLessonSlots,
  lessonSlotSignature,
  parseLessonSlots,
  type LessonSlots,
} from "./lesson_slots.ts";
import {
  computeLessonSituationKey,
  evaluateLessonUnreadStreak,
  extractLessonReadFromToolResultEvent,
  normalizeLessonPath,
  type LessonHintTracePoint,
} from "./lesson_lifecycle.ts";

export type RadarScope = "bedtime" | "weekly";

export type RadarFindingKind =
  | "contradiction"
  | "obsolete"
  | "promote"
  | "merge"
  | "redundant"
  | "link"
  | "stale"
  | "noisy_lesson_feedback"
  | "unadopted_lesson_hint"
  | "vague_lesson_trigger"
  | "overlapping_lesson_trigger"
  | "invalid_lesson_slot";

export interface RadarFinding {
  kind: RadarFindingKind;
  score: number;
  source: "board" | "pair" | "stale" | "lesson_hygiene";
  /** 涉及的新卡路径与短标题（看板巡检时省略或指向最近变动批次） */
  newCardPath?: string;
  newCardTitle?: string;
  /** 涉及的旧卡或看板文件路径（如 core/state.md、core/open.md、entities/...） */
  targetPath: string;
  /** 旧卡短标题或看板条目原文摘要 */
  targetTitle: string;
  /** 客观系统信号与核实建议（严守「判断禁用我」，绝不替 Psyber 下心理定性） */
  detail: string;
}

export interface RadarBoardDebugItem {
  id: string;
  filePath: "core/state.md" | "core/open.md";
  text: string;
  obsoleteScore: number;
  contradictionScore: number;
}

export interface RadarPairDebugItem {
  newCardPath: string;
  newCardTitle: string;
  oldCardPath: string;
  oldCardTitle: string;
  similarity: number;
  matchMethod: "embedding" | "fts";
  alreadyLinked: boolean;
  redundant?: number;
  contradiction?: number;
  obsolete?: number;
  link?: number;
  promote?: number;
  representation?: string;
  representationProb?: number;
  selectedFindingKind?: RadarFindingKind;
}

export interface MemoryRadarResult {
  executed: boolean;
  skipReason?: string;
  scope: RadarScope;
  boardItemsChecked: number;
  pairsEvaluated: number;
  findings: RadarFinding[];
  /** 可直接注入上下文的 <memory_radar> 文本块（无命中时为 null） */
  renderedBlock: string | null;
  /** 供日/周反思门控综合参考的高置信 contradiction/promote/open-obsolete 简短摘要（无命中时为 null） */
  reflectGateHint: string | null;
  timedOut?: boolean;
  error?: string;
  /** 仅当 collectDebug=true 时填充，供离线干跑脚本观察各题原始分数与调参 */
  debug?: {
    matchMethod: "embedding" | "fts";
    boardItems: RadarBoardDebugItem[];
    pairs: RadarPairDebugItem[];
  };
}

export interface RadarQuestionSpec {
  type: "noul" | "choice";
  instructions: string;
  criteria?: Record<string, string>;
}

export interface RadarPromptSpec {
  redundant: RadarQuestionSpec;
  contradiction: RadarQuestionSpec;
  obsolete: RadarQuestionSpec;
  link: RadarQuestionSpec;
  promote: RadarQuestionSpec;
  representation: RadarQuestionSpec;
  boardObsolete: RadarQuestionSpec;
  boardContradiction: RadarQuestionSpec;
}

const DEFAULT_RADAR_PROMPT_SPEC: RadarPromptSpec = {
  redundant: {
    type: "noul",
    instructions:
      "比较 `<new_card>` 与 `<old_card>`，判断两张持久专卡是否几乎只记录了同一件事/同一条信息，且新卡没有补充实质新事实、新进展或新情绪。",
    criteria: {
      true_description:
        "两张卡记录的是同一事件、同一条经验或同一份实体/线索信息，新卡只是换种说法复述旧卡内容，几乎没有新增细节、新进展或新态度（常见于同一主题的长期专卡写重了）。",
      false_description:
        "两张卡虽然主题相近，但各自承担不同维度、或补充了新的阶段进展、新感受、新原话与新背景。",
    },
  },
  contradiction: {
    type: "noul",
    instructions:
      "比较 `<new_card>` 与 `<old_card>`，判断两者在同一时间语境或长期稳定认知上是否存在明显的前后矛盾或立场反转。",
    criteria: {
      true_description:
        "两张卡对同一人、同一事、同一长期偏好、同一立场或同一约定的描述互相打架，或新卡明确推翻/收回了旧卡里的说法与判断，值得核对澄清或修订旧认识。",
      false_description:
        "只是随时间自然演进的状态更新或阶段推进（例如生病后康复、计划执行完成，这属于过时替代而非矛盾）；或人在不同情境下的正常两面性；或两张卡谈的本就不是同一件事。",
    },
  },
  obsolete: {
    type: "noul",
    instructions:
      "比较 `<new_card>` 与 `<old_card>`，判断 `<new_card>` 中的新事实或新进度是否明确取代、终结或使 `<old_card>` 的当前状态失效。",
    criteria: {
      true_description:
        "`<old_card>` 记录的短期状态、待办、暂定计划或旧阶段进度，已被 `<new_card>` 明确宣告完成、取消、恢复或进入新阶段，旧状态继续挂着会误导后续对话。",
      false_description:
        "`<old_card>` 是过去发生过的历史情景经历、逐字原话收藏或依然有效的长期背景/教训，不会因为新事情发生而失效；或者 `<new_card>` 只是顺带提及，并未推翻旧卡状态。",
    },
  },
  link: {
    type: "noul",
    instructions:
      "比较 `<new_card>` 与 `<old_card>`，判断在两张卡之间补充一条 `[[短标题]]` 双向链接，是否对未来对话中顺藤摸瓜的 1 跳联想召回有明显帮助。",
    criteria: {
      true_description:
        "两张卡之间存在明确的前因后果、同一条长期线索/作品/实体的续篇、或相互印证对照的关系，未来想起其中一张时顺手翻到另一张能明显补全背景。",
      false_description:
        "两张卡只是泛泛话题沾边、偶尔出现相同词，或连起来对未来接话几乎没有补全价值，硬连反而会让 1 跳召回扯远。",
    },
  },
  promote: {
    type: "noul",
    instructions:
      "比较 `<new_card>` 与 `<old_card>`，判断这两张记录是否共同反映出一个跨天反复出现的规律、模式、方法论，或仍散落在切片里的跨天独立连续线索，值得在保留原卡的同时，额外提炼上升为长期经验（`lessons/`）、稳定认知（`core/`）或独立长期档案（`threads/`/`entities/`）。",
    criteria: {
      true_description:
        "两张卡跨越不同日期，共同印证了反复出现的行为习惯、情绪模式、沟通雷区、稳定偏好或重要相处规律，值得抽象沉淀进 `lessons/` 或 `core/`；或者共同反映出同一条每次攒一点、跨天拎出来是一条独立连续脉络的线索（不限领域或生活场景）仍散落在 `episodes/` 或 `favorite/` 中、尚未建档，值得在 `threads/` 注册空间并归拢记录。",
      false_description:
        "只是单次偶发事件、同一项已在 `threads/` 建档长线的常规进度推进，或其中一方本就是已提炼好的经验卡/核心档案对单次例证的常规印证；或者两张卡只是话题沾边，没有值得抽象提炼的新规律或独立连续线索。",
    },
  },
  representation: {
    type: "choice",
    instructions:
      "综合 `<new_card>` 与 `<old_card>` 两张持久专卡的目录性质与内容关系，选择最合理的整理收纳建议。",
    criteria: {
      keep_separate: "两张卡各有独立语境、职责清晰，分开保留即可（最多按需补一条 `[[短标题]]` 双链）。",
      merge: "两张卡属于同一长期档案、同一经验或同一线索的重复/碎片，适合合并整理进同一张持久专卡以防膨胀或分散。",
      promote:
        "两张卡共同反映出更高层级的长期规律，适合进一步抽象沉淀进 `lessons/` 或 `core/`。",
      uncertain: "目前信息不足以判断需要合并或提炼，暂时保留原样、留待后续观察即可。",
    },
  },
  boardObsolete: {
    type: "noul",
    instructions:
      "结合 `<new_cards>` 中近期新整理的事实，判断 `<board_items>` 中的条目 `{{item_id}}` 是否已经被新进展明确终结、恢复、完成、取消或过时。",
    criteria: {
      true_description:
        "`<new_cards>` 中出现了明确事实表明条目 `{{item_id}}` 对应的短期状态已恢复/结束、待办已完成/取消、挂念已闭环或长线进度已被新进展取代。",
      false_description:
        "`<new_cards>` 未涉及条目 `{{item_id}}`，或仅略有提及但该状态/待办/挂念依然有效、尚未结束。",
    },
  },
  boardContradiction: {
    type: "noul",
    instructions:
      "结合 `<new_cards>` 中近期新整理的事实，判断 `<board_items>` 中的条目 `{{item_id}}` 与新近记录是否存在需要核实的前后说法冲突或版本不一致。",
    criteria: {
      true_description:
        "`<new_cards>` 中的新事实与条目 `{{item_id}}` 的描述、立场或版本号直接打架，且不是自然的状态恢复/完成，值得核对澄清。",
      false_description: "两者无关、一致，或属于自然的时间演进与状态恢复（自然恢复归为过时而非矛盾）。",
    },
  },
};

const DEFAULT_PROMPTS_DIR = path.resolve(import.meta.dir, "../../../prompts");
const EPISODE_SLICE_RE = /^episodes\/(\d{4})\/(\d{2})\/(\d{2})\/ep-[^/]+\.md$/;
const EXPIRY_TAG_RE = /\[(?:至|until:?)\s*(\d{4}-\d{2}-\d{2})\]/i;
// 仅匹配整条被括号包裹的占位说明（如「（暂无）」「(empty)」）或纯占位短词本身，绝不误伤以“无/空”开头的真实事项（如“空调漏水”“无糖饮食”）
const PLACEHOLDER_ITEM_RE =
  /^(?:[（(]\s*(?:暂无|无|空|待补充|none|empty)[^）)]*[）)]|(?:暂无|无|空|待补充|none|empty)[。.!！~～—\-]*)$/i;

const FINDING_PRIORITY: Record<RadarFindingKind, number> = {
  contradiction: 1,
  obsolete: 2,
  promote: 3,
  merge: 4,
  redundant: 5,
  link: 6,
  // lessons/ 卫生体检按证据强度分层（Spec 14 §4.2）：E2 实聊实锤 > E1 召回异常 > E0 静态硬伤
  noisy_lesson_feedback: 7,
  stale: 8,
  unadopted_lesson_hint: 9,
  vague_lesson_trigger: 10,
  overlapping_lesson_trigger: 11,
  invalid_lesson_slot: 12,
};

/** 判断路径是否为情景切片（episodes/YYYY/MM/DD/ep-*.md） */
export function isEpisodeSlicePath(relPath: string): boolean {
  return EPISODE_SLICE_RE.test(relPath);
}

/** 提取情景切片的日期（YYYY-MM-DD），非情景切片返回 null */
export function episodeDateFromPath(relPath: string): string | null {
  const m = EPISODE_SLICE_RE.exec(relPath);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/** 判断卡片索引行是否满足只读体检雷达的候选条件（排除常驻 core/self/user、日/月/年梗概、私密抽屉、高敏隔离区 sensitive/、反思卡及已失效状态） */
export function isEligibleRadarRow(row: CardIndexRow, nowMs: number): boolean {
  if (
    row.space === "self" ||
    row.space === "user" ||
    row.space === "core" ||
    row.space === "gists" ||
    row.space === "reflections" ||
    row.space === "private" ||
    row.space === "sensitive" ||
    row.kind === "reflection"
  ) {
    return false;
  }
  if (!isCardContentValid(row.status)) return false;
  return effectiveWarmth(row, nowMs) === "warm";
}

function parseSubSectionQuestion(
  rawSection: string | undefined,
  fallback: RadarQuestionSpec,
  allowedKeys: readonly string[],
): RadarQuestionSpec {
  const section = rawSection?.trim();
  if (!section) return fallback;

  const keyPattern = allowedKeys.join("|");
  const subHeadingRe = new RegExp(`^##\\s+(${keyPattern})[ \\t]*\\r?$`, "gim");
  const matches: Array<{ key: string; start: number; contentStart: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = subHeadingRe.exec(section)) !== null) {
    matches.push({
      key: m[1]!.toLowerCase(),
      start: m.index,
      contentStart: m.index + m[0].length,
    });
  }

  if (matches.length === 0) {
    return { type: fallback.type, instructions: section, ...(fallback.criteria ? { criteria: fallback.criteria } : {}) };
  }

  const instructions = section.slice(0, matches[0]!.start).trim() || fallback.instructions;
  const criteria: Record<string, string> = {};
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i]!;
    const nextStart = i + 1 < matches.length ? matches[i + 1]!.start : section.length;
    const text = section.slice(cur.contentStart, nextStart).trim();
    if (!text) continue;
    if (fallback.type === "noul") {
      criteria[cur.key === "true" ? "true_description" : "false_description"] = text;
    } else {
      criteria[cur.key] = text;
    }
  }

  const finalCriteria = Object.keys(criteria).length > 0 ? criteria : fallback.criteria;
  return finalCriteria
    ? { type: fallback.type, instructions, criteria: finalCriteria }
    : { type: fallback.type, instructions };
}

/** 解析 `prompts/memory-radar.md`（向后兼容缺省节，自动回落默认判据） */
export function parseMemoryRadarPrompt(body: string): RadarPromptSpec {
  const topHeadingRe =
    /^#\s+(redundant|contradiction|obsolete|link|promote|representation|board_obsolete|board_contradiction)[ \t]*\r?$/gm;
  const sections = new Map<string, string>();
  const matches: Array<{ name: string; start: number; contentStart: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = topHeadingRe.exec(body)) !== null) {
    matches.push({ name: m[1]!, start: m.index, contentStart: m.index + m[0].length });
  }
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i]!;
    const nextStart = i + 1 < matches.length ? matches[i + 1]!.start : body.length;
    sections.set(cur.name, body.slice(cur.contentStart, nextStart));
  }

  return {
    redundant: parseSubSectionQuestion(sections.get("redundant"), DEFAULT_RADAR_PROMPT_SPEC.redundant, [
      "true",
      "false",
    ]),
    contradiction: parseSubSectionQuestion(
      sections.get("contradiction"),
      DEFAULT_RADAR_PROMPT_SPEC.contradiction,
      ["true", "false"],
    ),
    obsolete: parseSubSectionQuestion(sections.get("obsolete"), DEFAULT_RADAR_PROMPT_SPEC.obsolete, [
      "true",
      "false",
    ]),
    link: parseSubSectionQuestion(sections.get("link"), DEFAULT_RADAR_PROMPT_SPEC.link, ["true", "false"]),
    promote: parseSubSectionQuestion(sections.get("promote"), DEFAULT_RADAR_PROMPT_SPEC.promote, [
      "true",
      "false",
    ]),
    representation: parseSubSectionQuestion(
      sections.get("representation"),
      DEFAULT_RADAR_PROMPT_SPEC.representation,
      ["keep_separate", "merge", "promote", "uncertain"],
    ),
    boardObsolete: parseSubSectionQuestion(
      sections.get("board_obsolete"),
      DEFAULT_RADAR_PROMPT_SPEC.boardObsolete,
      ["true", "false"],
    ),
    boardContradiction: parseSubSectionQuestion(
      sections.get("board_contradiction"),
      DEFAULT_RADAR_PROMPT_SPEC.boardContradiction,
      ["true", "false"],
    ),
  };
}

async function loadRadarPromptSpec(promptsDir?: string): Promise<RadarPromptSpec> {
  const dir = promptsDir ?? DEFAULT_PROMPTS_DIR;
  try {
    const loaded = await readPrompt(dir, "memory-radar.md");
    return parseMemoryRadarPrompt(loaded.body);
  } catch {
    return DEFAULT_RADAR_PROMPT_SPEC;
  }
}

function buildRadarQuestion(spec: RadarQuestionSpec, itemId?: string): DecisionQuestion {
  const render = (s: string) => (itemId ? s.replaceAll("{{item_id}}", itemId) : s);
  const q: DecisionQuestion = {
    type: spec.type,
    instructions: render(spec.instructions),
  };
  if (spec.criteria) {
    const renderedCriteria: Record<string, string> = {};
    for (const [k, v] of Object.entries(spec.criteria)) {
      if (v.trim()) renderedCriteria[k] = render(v);
    }
    if (Object.keys(renderedCriteria).length > 0) {
      q.criteria = renderedCriteria;
    }
  }
  return q;
}

function clipText(text: string, maxChars: number): string {
  const cleaned = sanitizeUnicode(text.replace(/\s+/g, " ").trim());
  if (cleaned.length <= maxChars) return cleaned;
  return sanitizeUnicode(`${cleaned.slice(0, Math.max(20, maxChars - 1))}…`);
}

function finiteOrZero(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function finiteOpt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export interface BoardItem {
  id: string;
  filePath: "core/state.md" | "core/open.md";
  section?: string;
  text: string;
}

/** 提取 `core/state.md` 或 `core/open.md` 中的有效列表条目（跳过空行、占位文案与已严格过期的 state 条目） */
export function extractBoardItems(
  filePath: "core/state.md" | "core/open.md",
  rawMarkdown: string,
  targetDay: string,
): BoardItem[] {
  const body = stripFrontmatter(rawMarkdown);
  const lines = body.split(/\r?\n/);
  const items: BoardItem[] = [];
  let currentSection: string | undefined;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const hMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      currentSection = hMatch[1]!.trim();
      continue;
    }
    const bulletMatch = /^(?:[-*+]|\d+\.)\s+(.+)$/.exec(trimmed);
    if (!bulletMatch) continue;
    const content = bulletMatch[1]!.trim();
    if (!content || content.length < 4 || PLACEHOLDER_ITEM_RE.test(content)) continue;

    // core/state.md 中 [至 YYYY-MM-DD] 已早于今日的条目由 tidy.md 按确定性规则清理，不浪费快脑调用
    if (filePath === "core/state.md") {
      const exp = EXPIRY_TAG_RE.exec(content);
      if (exp && exp[1]! < targetDay) continue;
    }

    items.push({
      id: "",
      filePath,
      ...(currentSection ? { section: currentSection } : {}),
      text: clipText(content, 240),
    });
  }
  return items;
}

/** 检查两张卡片在 `card_links` 派生表中是否已经存在任意方向的站内链接（用于 `link` 提问短路） */
export function hasExistingCardLink(db: Database, a: CardIndexRow, b: CardIndexRow): boolean {
  const normA = normalizeWikiTitle(a.title);
  const normB = normalizeWikiTitle(b.title);
  const row = db
    .query(
      `SELECT 1 FROM card_links
       WHERE (src_path = ? AND ((link_kind = 'path' AND target_ref = ?) OR (link_kind = 'wiki' AND target_ref = ?)))
          OR (src_path = ? AND ((link_kind = 'path' AND target_ref = ?) OR (link_kind = 'wiki' AND target_ref = ?)))
       LIMIT 1`,
    )
    .get(a.path, b.path, normB, b.path, a.path, normA);
  return Boolean(row);
}

/**
 * 预加载当前活跃卡片的 `card_links` 双向关联索引：
 * - 单次 SQLite 查询构建内存邻接表，将 O(newCards × oldCards) 次同步查询降为 1 次查询 + O(1) 查表。
 */
function buildCardLinkChecker(
  db: Database,
  rows: readonly CardIndexRow[],
): (a: CardIndexRow, b: CardIndexRow) => boolean {
  const normTitleByPath = new Map<string, string>();
  for (const r of rows) {
    normTitleByPath.set(r.path, normalizeWikiTitle(r.title));
  }
  const pathLinks = new Set<string>();
  const wikiLinks = new Set<string>();
  try {
    const linkRows = db
      .query(`SELECT src_path, link_kind, target_ref FROM card_links`)
      .all() as Array<{ src_path: string; link_kind: string; target_ref: string }>;
    for (const lr of linkRows) {
      if (lr.link_kind === "path") {
        pathLinks.add(`${lr.src_path}\0${lr.target_ref}`);
      } else if (lr.link_kind === "wiki") {
        wikiLinks.add(`${lr.src_path}\0${lr.target_ref}`);
      }
    }
  } catch {
    return (a, b) => hasExistingCardLink(db, a, b);
  }

  return (a: CardIndexRow, b: CardIndexRow): boolean => {
    const normA = normTitleByPath.get(a.path) ?? normalizeWikiTitle(a.title);
    const normB = normTitleByPath.get(b.path) ?? normalizeWikiTitle(b.title);
    return (
      pathLinks.has(`${a.path}\0${b.path}`) ||
      pathLinks.has(`${b.path}\0${a.path}`) ||
      (Boolean(normB) && wikiLinks.has(`${a.path}\0${normB}`)) ||
      (Boolean(normA) && wikiLinks.has(`${b.path}\0${normA}`))
    );
  };
}

interface CandidatePair {
  newCard: CardIndexRow;
  oldCard: CardIndexRow;
  similarity: number;
  alreadyLinked: boolean;
}

function formatCardBlock(tag: string, row: CardIndexRow, body: string, timeZone: string): string {
  const createdDay = localDay(row.created_at, timeZone);
  const updatedDay = localDay(row.updated_at, timeZone);
  const headerParts = [
    `path: ${row.path}`,
    `title: ${row.title}`,
    `space: ${row.space}`,
    `kind: ${row.kind}`,
    `status: ${row.status}`,
    `created: ${createdDay}`,
    `updated: ${updatedDay}`,
  ];
  if (row.when_to_recall) {
    headerParts.push(`when_to_recall: ${row.when_to_recall}`);
  }
  return `<${tag}>\n${headerParts.join(" | ")}\n---\n${clipText(body, 750)}\n</${tag}>`;
}

function compareFindings(a: RadarFinding, b: RadarFinding): number {
  const pa = FINDING_PRIORITY[a.kind];
  const pb = FINDING_PRIORITY[b.kind];
  if (pa !== pb) return pa - pb;
  return b.score - a.score;
}

function selectPairFindings(opts: {
  scope: RadarScope;
  newCard: CardIndexRow;
  oldCard: CardIndexRow;
  alreadyLinked: boolean;
  answers: Record<string, { noul?: number; choice?: string; confidence?: number; probabilities?: Record<string, number> }>;
  thresholds: RadarThresholdsConfig;
}): RadarFinding | null {
  const { scope, newCard, oldCard, alreadyLinked, answers, thresholds } = opts;
  const newIsEp = isEpisodeSlicePath(newCard.path);
  const oldIsEp = isEpisodeSlicePath(oldCard.path);

  const candidates: RadarFinding[] = [];

  const contradictionScore = finiteOrZero(answers.contradiction?.noul);
  if (contradictionScore >= thresholds.contradiction) {
    candidates.push({
      kind: "contradiction",
      score: contradictionScore,
      source: "pair",
      newCardPath: newCard.path,
      newCardTitle: newCard.title,
      targetPath: oldCard.path,
      targetTitle: oldCard.title,
      detail: `contradiction=${contradictionScore.toFixed(2)}（建议 read 两张原文确认是偏好/情况演进还是前后说法冲突）`,
    });
  }

  // 空间硬护栏：历史情景切片 ep-*.md 不标记过时（不回改历史日记）
  const obsoleteScore = finiteOrZero(answers.obsolete?.noul);
  if (!oldIsEp && obsoleteScore >= thresholds.obsolete) {
    candidates.push({
      kind: "obsolete",
      score: obsoleteScore,
      source: "pair",
      newCardPath: newCard.path,
      newCardTitle: newCard.title,
      targetPath: oldCard.path,
      targetTitle: oldCard.title,
      detail: `obsolete=${obsoleteScore.toFixed(2)}（建议核对旧卡状态或进度是否已被新进展取代）`,
    });
  }

  const directPromoteScore = finiteOrZero(answers.promote?.noul);
  const redundantScore = finiteOrZero(answers.redundant?.noul);

  const repAns = answers.representation;
  const repChoice = repAns?.choice;
  const rawChoiceProb =
    repChoice && repAns?.probabilities
      ? finiteOpt(repAns.probabilities[repChoice])
      : undefined;
  const rawConfidence = finiteOpt(repAns?.confidence);
  // 若原生 Decisions API 提供概率分布或降级模型返回 confidence 则直接采用；若两者均缺省，则对齐同轮校准的 noul 分（绝不以硬编码 0.80 绕过阈值，也杜绝 NaN 污染）
  const repProb =
    rawChoiceProb ??
    rawConfidence ??
    (repChoice === "promote"
      ? directPromoteScore
      : repChoice === "merge"
        ? redundantScore
        : 0);

  // 独立 noul promote（与保留原卡不互斥）优先；同时兼容 representation=promote
  const choicePromoteScore = repChoice === "promote" ? repProb : 0;
  const promoteScore = Math.max(directPromoteScore, choicePromoteScore);
  if (promoteScore >= thresholds.promote) {
    const label =
      directPromoteScore >= choicePromoteScore
        ? `promote=${directPromoteScore.toFixed(2)}`
        : `representation=promote(${choicePromoteScore.toFixed(2)})`;
    candidates.push({
      kind: "promote",
      score: promoteScore,
      source: "pair",
      newCardPath: newCard.path,
      newCardTitle: newCard.title,
      targetPath: oldCard.path,
      targetTitle: oldCard.title,
      detail: `${label}（跨天反复出现相似主题或规律，可结合相关记录看是否值得提炼进 lessons/、core/ 或建专卡）`,
    });
  }

  // 空间硬护栏：仅非情景切片的持久专卡才放出 merge / redundant 建议（专卡提炼自情景切片属正常分工，不判重复）
  if (!newIsEp && !oldIsEp && repChoice === "merge" && repProb >= thresholds.merge) {
    const extra = redundantScore >= thresholds.redundant ? `、redundant=${redundantScore.toFixed(2)}` : "";
    candidates.push({
      kind: "merge",
      score: Math.max(repProb, redundantScore),
      source: "pair",
      newCardPath: newCard.path,
      newCardTitle: newCard.title,
      targetPath: oldCard.path,
      targetTitle: oldCard.title,
      detail: `representation=merge(${repProb.toFixed(2)})${extra}（两张持久专卡疑似重复或碎片化，可自行确认是否适合合并整理）`,
    });
  } else if (!newIsEp && !oldIsEp && redundantScore >= thresholds.redundant) {
    candidates.push({
      kind: "redundant",
      score: redundantScore,
      source: "pair",
      newCardPath: newCard.path,
      newCardTitle: newCard.title,
      targetPath: oldCard.path,
      targetTitle: oldCard.title,
      detail: `redundant=${redundantScore.toFixed(2)}（内容高度重叠，可核对是否与既有专卡重复记录）`,
    });
  }

  // 分工约定：link 仅在 bedtime 展示，且仅当两卡尚未建立双向链接
  const linkScore = finiteOrZero(answers.link?.noul);
  if (scope === "bedtime" && !alreadyLinked && linkScore >= thresholds.link) {
    candidates.push({
      kind: "link",
      score: linkScore,
      source: "pair",
      newCardPath: newCard.path,
      newCardTitle: newCard.title,
      targetPath: oldCard.path,
      targetTitle: oldCard.title,
      detail: `link=${linkScore.toFixed(2)}（两卡当前尚无 [[短标题]] 互链，可按需补链以增强未来 1 跳联想）`,
    });
  }

  if (candidates.length === 0) return null;
  candidates.sort(compareFindings);
  return candidates[0]!;
}

/**
 * 将雷达命中的线索渲染为客观中立的 `<memory_radar>` 上下文块：
 * - 严守 `prompts/README.md`「判断禁用我」：用系统客观口吻说明可能误报且未改任何文件，处置权完全归 Psyber；
 * - 无命中时返回 `null`（零注入、零打扰）。
 */
/**
 * 纯本地 SQLite + threads/REGISTRY.yaml 扫描久未更新的 threads/ 活跃卡片（0 LLM 调用，绝不改盘）：
 * - 豁免：decay: none、space === 'thread:lists'、warmth === 'cold'（含索引层 faded）及 status === 'obsolete'；
 * - 阈值：decay: short >= 30 天，decay: slow（或未登记）>= 90 天；
 * - 活跃度时间取 max(updated_at, last_accessed ?? 0, latestInboundLinkUpdatedAt)，兼顾历史导入卡与实时对话卡；
 * - 每次周反思最多返回 5 条最久未活跃线索，避免刷屏。
 */
export async function scanStaleThreadFindings(opts: {
  db: Database;
  dataDir: string;
  memoryIndex: MemoryIndex;
  nowMs: number;
  maxItems?: number;
}): Promise<RadarFinding[]> {
  const { db, dataDir, memoryIndex, nowMs } = opts;
  const maxItems = Math.max(0, Math.floor(opts.maxItems ?? 5));
  if (maxItems <= 0) return [];

  const decayBySlug = new Map<string, "none" | "slow" | "short">();
  try {
    const regPath = path.join(dataDir, "memory", "threads", "REGISTRY.yaml");
    const rawYaml = await fs.readFile(regPath, "utf8");
    const parsed = YAML.parse(rawYaml) as { spaces?: Record<string, { decay?: string }> } | null;
    if (parsed?.spaces && typeof parsed.spaces === "object") {
      for (const [slug, cfg] of Object.entries(parsed.spaces)) {
        const d = cfg?.decay;
        if (d === "none" || d === "slow" || d === "short") {
          decayBySlug.set(slug, d);
        }
      }
    }
  } catch {
    // 无 REGISTRY.yaml 或解析失败时按默认 slow(90 天) 处理
  }

  const threadRows = memoryIndex.listAllRows().filter((r) => {
    if (!r.space.startsWith("thread:")) return false;
    if (r.space === "thread:lists") return false;
    const slug = r.space.slice("thread:".length);
    if (decayBySlug.get(slug) === "none") return false;
    if (!isCardContentValid(r.status)) return false;
    return effectiveWarmth(r, nowMs) === "warm";
  });
  if (threadRows.length === 0) return [];

  const maxInboundByPath = new Map<string, number>();
  const maxInboundByWiki = new Map<string, number>();
  try {
    const edges = db
      .query(
        `SELECT l.src_path, l.link_kind, l.target_ref, s.updated_at
         FROM card_links l
         JOIN card_index s ON s.path = l.src_path
         WHERE s.status NOT IN ('obsolete', 'faded')
           AND COALESCE(s.warmth, 'warm') != 'cold'`,
      )
      .all() as Array<{ src_path: string; link_kind: string; target_ref: string; updated_at: number }>;
    for (const e of edges) {
      if (e.link_kind === "path") {
        if (e.src_path === e.target_ref) continue;
        const prev = maxInboundByPath.get(e.target_ref) ?? 0;
        if (e.updated_at > prev) maxInboundByPath.set(e.target_ref, e.updated_at);
      } else if (e.link_kind === "wiki") {
        const prev = maxInboundByWiki.get(e.target_ref) ?? 0;
        if (e.updated_at > prev) maxInboundByWiki.set(e.target_ref, e.updated_at);
      }
    }
  } catch {
    // 忽略链接查询异常
  }

  const staleEntries: Array<{ row: CardIndexRow; idleDays: number; decay: "slow" | "short"; thresholdDays: number }> = [];
  for (const row of threadRows) {
    const slug = row.space.slice("thread:".length);
    const decay = decayBySlug.get(slug) === "short" ? "short" : "slow";
    const thresholdDays = decay === "short" ? 30 : 90;
    const normTitle = normalizeWikiTitle(row.title);
    const inboundPathAt = maxInboundByPath.get(row.path) ?? 0;
    const inboundWikiAt = normTitle ? (maxInboundByWiki.get(normTitle) ?? 0) : 0;
    const lastActivityAt = Math.max(row.updated_at, row.last_accessed ?? 0, inboundPathAt, inboundWikiAt);
    const idleDays = Math.floor((nowMs - lastActivityAt) / 86_400_000);
    if (idleDays >= thresholdDays) {
      staleEntries.push({ row, idleDays, decay, thresholdDays });
    }
  }

  staleEntries.sort((a, b) => b.idleDays - a.idleDays || a.row.path.localeCompare(b.row.path));
  return staleEntries.slice(0, maxItems).map((item) => {
    const recallNote =
      item.row.access_count === 0
        ? "（尚未被召回，历史导入属正常）"
        : `（累计召回 ${item.row.access_count} 次）`;
    const score = Math.min(0.99, 0.5 + (item.idleDays - item.thresholdDays) / (item.thresholdDays * 4));
    return {
      kind: "stale" as const,
      score,
      source: "stale" as const,
      targetPath: item.row.path,
      targetTitle: item.row.title,
      detail: `已 ${item.idleDays} 天无更新、无入链提及且未被召回（decay=${item.decay}，阈值 ${item.thresholdDays} 天）${recallNote}；若话题已完结/自然变冷可考虑改为 warmth: cold（仍有效、点名可捞），若仍活跃可保持默认或调整对应空间 decay: none`,
    };
  });
}

/**
 * 纯本地 SQLite + lessons/REGISTRY.yaml 扫描显式标注了 decay(short/slow) 的阶段性经验卡片（0 LLM 调用，绝不改盘）：
 * - 缺省/未登记/decay: none 的经验默认长期有效、不打扰；
 * - 仅对在 lessons/REGISTRY.yaml 中显式标注 short(>=30d) 或 slow(>=90d) 的分类子目录卡片提示复核；
 * - 优先匹配二级目录键（a/b），再匹配一级目录键（a）。
 */
export async function scanStaleLessonFindings(opts: {
  db: Database;
  dataDir: string;
  memoryIndex: MemoryIndex;
  nowMs: number;
  maxItems?: number;
}): Promise<RadarFinding[]> {
  const { db, dataDir, memoryIndex, nowMs } = opts;
  const maxItems = Math.max(0, Math.floor(opts.maxItems ?? 5));
  if (maxItems <= 0) return [];

  const decayByCategory = new Map<string, "none" | "slow" | "short">();
  try {
    const regPath = path.join(dataDir, "memory", "lessons", "REGISTRY.yaml");
    const rawYaml = await fs.readFile(regPath, "utf8");
    const parsed = YAML.parse(rawYaml) as {
      categories?: Record<string, { decay?: string }>;
    } | null;
    if (parsed?.categories && typeof parsed.categories === "object") {
      for (const [key, cfg] of Object.entries(parsed.categories)) {
        const d = cfg?.decay;
        if (d === "none" || d === "slow" || d === "short") {
          decayByCategory.set(key.trim(), d);
        }
      }
    }
  } catch {
    return [];
  }
  if (decayByCategory.size === 0) return [];

  const resolveLessonDecay = (relPath: string): "short" | "slow" | null => {
    const parts = relPath.split("/");
    // lessons/<cat>/<file>.md -> parts.length === 3；lessons/<cat1>/<cat2>/<file>.md -> parts.length === 4
    if (parts.length === 4) {
      const twoLevel = decayByCategory.get(`${parts[1]}/${parts[2]}`);
      if (twoLevel === "none") return null;
      if (twoLevel === "short" || twoLevel === "slow") return twoLevel;
    }
    if (parts.length >= 3) {
      const oneLevel = decayByCategory.get(parts[1]!);
      if (oneLevel === "short" || oneLevel === "slow") return oneLevel;
    }
    return null;
  };

  const candidates: Array<{ row: CardIndexRow; decay: "short" | "slow" }> = [];
  for (const r of memoryIndex.listAllRows()) {
    if (r.space !== "lessons") continue;
    if (!isCardContentValid(r.status) || effectiveWarmth(r, nowMs) !== "warm") continue;
    const decay = resolveLessonDecay(r.path);
    if (decay) candidates.push({ row: r, decay });
  }
  if (candidates.length === 0) return [];

  const maxInboundByPath = new Map<string, number>();
  const maxInboundByWiki = new Map<string, number>();
  try {
    const edges = db
      .query(
        `SELECT l.src_path, l.link_kind, l.target_ref, s.updated_at
         FROM card_links l
         JOIN card_index s ON s.path = l.src_path
         WHERE s.status NOT IN ('obsolete', 'faded')
           AND COALESCE(s.warmth, 'warm') != 'cold'`,
      )
      .all() as Array<{ src_path: string; link_kind: string; target_ref: string; updated_at: number }>;
    for (const e of edges) {
      if (e.link_kind === "path") {
        if (e.src_path === e.target_ref) continue;
        const prev = maxInboundByPath.get(e.target_ref) ?? 0;
        if (e.updated_at > prev) maxInboundByPath.set(e.target_ref, e.updated_at);
      } else if (e.link_kind === "wiki") {
        const prev = maxInboundByWiki.get(e.target_ref) ?? 0;
        if (e.updated_at > prev) maxInboundByWiki.set(e.target_ref, e.updated_at);
      }
    }
  } catch {
    // 忽略链接查询异常
  }

  const staleEntries: Array<{ row: CardIndexRow; idleDays: number; decay: "slow" | "short"; thresholdDays: number }> = [];
  for (const { row, decay } of candidates) {
    const thresholdDays = decay === "short" ? 30 : 90;
    const normTitle = normalizeWikiTitle(row.title);
    const inboundPathAt = maxInboundByPath.get(row.path) ?? 0;
    const inboundWikiAt = normTitle ? (maxInboundByWiki.get(normTitle) ?? 0) : 0;
    const lastActivityAt = Math.max(row.updated_at, row.last_accessed ?? 0, inboundPathAt, inboundWikiAt);
    const idleDays = Math.floor((nowMs - lastActivityAt) / 86_400_000);
    if (idleDays >= thresholdDays) {
      staleEntries.push({ row, idleDays, decay, thresholdDays });
    }
  }

  staleEntries.sort((a, b) => b.idleDays - a.idleDays || a.row.path.localeCompare(b.row.path));
  return staleEntries.slice(0, maxItems).map((item) => {
    const recallNote =
      item.row.access_count === 0
        ? "（尚未被召回）"
        : `（累计召回 ${item.row.access_count} 次）`;
    const score = Math.min(0.99, 0.5 + (item.idleDays - item.thresholdDays) / (item.thresholdDays * 4));
    return {
      kind: "stale" as const,
      score,
      source: "stale" as const,
      targetPath: item.row.path,
      targetTitle: item.row.title,
      detail: `已 ${item.idleDays} 天无更新、无入链提及且未被召回（lessons 阶段性分类 decay=${item.decay}，阈值 ${item.thresholdDays} 天）${recallNote}；可核对当前环境或相处阶段是否已变化，不再适用可改为 status: obsolete，暂不常用可标 warmth: cold，仍有效可保持默认`,
    };
  });
}

const VAGUE_LESSON_ABSTRACT_PHRASES = new Set([
  // 泛时间 / 无条件
  "任何时候",
  "随时",
  "一直",
  "总是",
  "每天",
  "平时",
  "日常",
  "一般",
  "所有时候",
  "所有场景",
  "通用",
  "全局",
  "长期",
  "默认",
  "always",
  "anytime",
  "everyday",
  // 泛聊天 / 泛沟通（无具体情境或互动状态区分度；明确情绪/分歧由 Slice 3 高置信语义态承接，不再当泛词拦截）
  "聊天",
  "日常聊天",
  "闲聊",
  "日常闲聊",
  "平时聊天",
  "平时闲聊",
  "对话",
  "日常对话",
  "说话",
  "交流",
  "沟通",
  "日常沟通",
  "日常交流",
  "互动",
  "相处",
  "日常相处",
  "chat",
  "dailychat",
]);

const TRIGGER_PUNCT_RE = /[\s，,。\.、；;：:！!？?（）()【】\[\]「」『』“”"'~～\-—·]+/g;
const TRIGGER_CLAUSE_SPLIT_RE = /[、，,；;/|｜]|或者|以及|或/g;
const TRIGGER_PREFIX_WRAP_RE =
  /^(?:每当|每逢|只要|如果|要是|当|在)?(?:平时|日常|一般|通常)?(?:对方|用户|ta|他|她|我们|彼此|两人|双方)?(?:遇到|出现|感到|觉得|处于)?/i;
const TRIGGER_SUFFIX_WRAP_RE =
  /(?:的时候|之时|时|期间|场景下|场景|场合|情况下|情况|阶段)$/i;

export interface VagueLessonTriggerCheck {
  vague: boolean;
  category?: "missing" | "too_short" | "abstract";
  coreLength: number;
  reason?: string;
}

/**
 * 纯本地 0-token 规则判定 `lessons/` 卡片的 `when_to_recall` 是否缺失、过短（<6 字）或仅由纯抽象泛词组成。
 * 宁缺毋滥：只要任意分句包含具体可观测线索（活动、时段、感知或行为特征），即放行不误报。
 * 填了合法 `when_mood` / `when_situation` 的卡只检查缺失：“心情不好时”这类短句已由枚举槽位精确声明情境（Spec 14 §3.3），
 * 再按字数/泛词报“太泛”就是误报。
 */
export function classifyVagueLessonTrigger(
  whenToRecall: string | null | undefined,
  slots?: LessonSlots | null,
): VagueLessonTriggerCheck {
  const trimmed = (whenToRecall ?? "").trim();
  if (!trimmed) {
    return {
      vague: true,
      category: "missing",
      coreLength: 0,
      reason: "缺少 when_to_recall 触发条件",
    };
  }
  const core = trimmed.replace(TRIGGER_PUNCT_RE, "");
  if (hasValidLessonSlots(slots)) {
    return { vague: false, coreLength: core.length };
  }
  if (core.length < 6) {
    return {
      vague: true,
      category: "too_short",
      coreLength: core.length,
      reason: `when_to_recall 过短（仅 ${core.length} 字：「${clipText(trimmed, 40)}」）`,
    };
  }
  const clauses = trimmed
    .split(TRIGGER_CLAUSE_SPLIT_RE)
    .map((part) => {
      let cleaned = part.replace(TRIGGER_PUNCT_RE, "").toLowerCase();
      // 最多剥离两层泛前缀/后缀，避免“平时日常闲聊的时候”残留外层修饰；
      // 剥离前先直查词典（含仅去尾字“下”的“所有场景下”），避免“场景下”把“所有场景”裁成“所有”
      for (let i = 0; i < 2; i++) {
        if (VAGUE_LESSON_ABSTRACT_PHRASES.has(cleaned)) break;
        const withoutXia = cleaned.replace(/下$/, "");
        if (withoutXia !== cleaned && VAGUE_LESSON_ABSTRACT_PHRASES.has(withoutXia)) {
          cleaned = withoutXia;
          break;
        }
        const next = cleaned
          .replace(TRIGGER_PREFIX_WRAP_RE, "")
          .replace(TRIGGER_SUFFIX_WRAP_RE, "");
        if (next === cleaned) break;
        cleaned = next;
      }
      return cleaned;
    })
    .filter((c) => c.length > 0);

  if (clauses.length === 0 || clauses.every((c) => VAGUE_LESSON_ABSTRACT_PHRASES.has(c))) {
    return {
      vague: true,
      category: "abstract",
      coreLength: core.length,
      reason: `when_to_recall 过于抽象泛化（「${clipText(trimmed, 50)}」）`,
    };
  }
  return { vague: false, coreLength: core.length };
}

/**
 * 纯本地 0-token 扫描活跃 `lessons/` 中 `when_to_recall` 缺失、过短（<6 字）或纯抽象泛化的存量旧卡（Spec 14 Slice 1）：
 * - 仅扫描有效且处于 warm 态的 `lessons/`（跳过 obsolete / cold / 索引层 faded）；
 * - 仅产出只读线索供反思轮自主决定细化或归档，绝不改盘、不拦截写入。
 */
export function scanVagueLessonTriggerFindings(opts: {
  memoryIndex: MemoryIndex;
  nowMs: number;
  maxItems?: number;
  /** 由 `loadLessonSlotsMap` 预读；缺省时按无槽位处理（兼容纯索引调用） */
  lessonSlots?: ReadonlyMap<string, LessonSlots>;
}): RadarFinding[] {
  const { memoryIndex, nowMs } = opts;
  const maxItems = Math.max(0, Math.floor(opts.maxItems ?? 5));
  if (maxItems <= 0) return [];

  const matches: Array<{
    row: CardIndexRow;
    check: VagueLessonTriggerCheck;
    severityRank: number;
  }> = [];

  for (const row of memoryIndex.listAllRows()) {
    if (row.space !== "lessons") continue;
    if (!isCardContentValid(row.status) || effectiveWarmth(row, nowMs) !== "warm") continue;
    const check = classifyVagueLessonTrigger(row.when_to_recall, opts.lessonSlots?.get(row.path));
    if (!check.vague) continue;
    const severityRank =
      check.category === "missing" ? 0 : check.category === "too_short" ? 1 : 2;
    matches.push({ row, check, severityRank });
  }

  matches.sort(
    (a, b) =>
      a.severityRank - b.severityRank ||
      a.check.coreLength - b.check.coreLength ||
      a.row.updated_at - b.row.updated_at ||
      a.row.path.localeCompare(b.row.path),
  );

  return matches.slice(0, maxItems).map(({ row, check }) => {
    const score =
      check.category === "missing" ? 0.65 : check.category === "too_short" ? 0.6 : 0.55;
    return {
      kind: "vague_lesson_trigger" as const,
      score,
      source: "lesson_hygiene" as const,
      targetPath: row.path,
      targetTitle: row.title,
      detail: `${check.reason}；建议读原文核实，改写为具体的可观测线索（活动、时段、感知或对话特征）与动作差值，或将已无实际区分度的旧经验标为 status: obsolete`,
    };
  });
}

const OVERLAP_TRIGGER_STRIP_RE =
  /的时候|之时|情况下|场景下|每当|每逢|只要|如果|要是|或者|以及|对方|用户|我们|彼此|两人|双方|一起|开始|正在|突然|出现|遇到|感到|觉得|处于|时候|场景|场合|情况|阶段/g;

/**
 * 提取 `when_to_recall` 的归一化特征词元（英文/数字词 + 连续中文 2-gram），用于 0-token 触发撞车比对。
 */
export function extractLessonTriggerTokens(whenToRecall: string | null | undefined): Set<string> {
  const raw = (whenToRecall ?? "").trim().toLowerCase();
  if (!raw) return new Set();
  const stripped = raw
    .replace(OVERLAP_TRIGGER_STRIP_RE, " ")
    .replace(/[时地的了在或和与把被让给向对]/g, " ");
  const tokens = new Set<string>();

  for (const m of stripped.matchAll(/[a-z0-9_.-]{2,}/g)) {
    tokens.add(m[0]);
  }
  for (const m of stripped.matchAll(/\p{Script=Han}+/gu)) {
    const seg = m[0];
    if (seg.length === 1) {
      tokens.add(seg);
    } else {
      for (let i = 0; i < seg.length - 1; i++) {
        tokens.add(seg.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

/**
 * 纯本地 0-token 扫描活跃 `lessons/` 之间 `when_to_recall` 高度重合的触发撞车对（Spec 14 Slice 1）：
 * - 跳过非活跃/冷态卡以及已被 `classifyVagueLessonTrigger` 判为泛化的卡（避免与 vague_lesson_trigger 重复报）；
 * - 需满足交集词元 >= 3 且 (Jaccard >= 0.50 或 Containment >= 0.72)，宁缺毋滥；
 * - 仅产出只读线索供反思轮自主决定合并为小卡或划清边界，绝不改盘。
 */
export function scanOverlappingLessonTriggerFindings(opts: {
  memoryIndex: MemoryIndex;
  nowMs: number;
  maxItems?: number;
  lessonSlots?: ReadonlyMap<string, LessonSlots>;
}): RadarFinding[] {
  const { memoryIndex, nowMs } = opts;
  const maxItems = Math.max(0, Math.floor(opts.maxItems ?? 3));
  if (maxItems <= 0) return [];

  const entries: Array<{ row: CardIndexRow; tokens: Set<string> }> = [];
  // 情绪/局面槽位完全相同、且都没有硬事实槽位区分的卡：字面可能完全不同（“低落” vs “心情不好”），
  // 词元比对查不出来，但 Slice 3 匹配时它们会被同一个门控结果同时触发。
  const slotGroups = new Map<string, CardIndexRow[]>();
  for (const row of memoryIndex.listAllRows()) {
    if (row.space !== "lessons") continue;
    if (!isCardContentValid(row.status) || effectiveWarmth(row, nowMs) !== "warm") continue;
    const slots = opts.lessonSlots?.get(row.path);
    const signature = slots && !slots.hasHardFactSlots ? lessonSlotSignature(slots) : null;
    if (signature && row.when_to_recall?.trim()) {
      const group = slotGroups.get(signature) ?? [];
      group.push(row);
      slotGroups.set(signature, group);
    }
    if (classifyVagueLessonTrigger(row.when_to_recall, slots).vague) continue;
    const tokens = extractLessonTriggerTokens(row.when_to_recall);
    if (tokens.size < 3) continue;
    entries.push({ row, tokens });
  }
  entries.sort((a, b) => a.row.path.localeCompare(b.row.path));
  const pairs: Array<{
    a: CardIndexRow;
    b: CardIndexRow;
    score: number;
    detail: string;
  }> = [];
  const pairKeys = new Set<string>();

  for (let i = 0; i < entries.length; i++) {
    const ei = entries[i]!;
    for (let j = i + 1; j < entries.length; j++) {
      const ej = entries[j]!;
      let intersection = 0;
      const [small, large] =
        ei.tokens.size <= ej.tokens.size ? [ei.tokens, ej.tokens] : [ej.tokens, ei.tokens];
      for (const t of small) {
        if (large.has(t)) intersection++;
      }
      if (intersection < 3) continue;
      const union = ei.tokens.size + ej.tokens.size - intersection;
      const jaccard = union > 0 ? intersection / union : 0;
      const containment = small.size > 0 ? intersection / small.size : 0;
      if (jaccard >= 0.5 || containment >= 0.72) {
        const score = Math.min(0.95, Math.max(jaccard, containment * 0.85));
        pairKeys.add(`${ei.row.path}\u0000${ej.row.path}`);
        pairs.push({
          a: ei.row,
          b: ej.row,
          score,
          detail: `两张经验卡的 when_to_recall 高度重合（重叠度 ${Math.round(Math.max(jaccard, containment) * 100)}%：「${clipText(ei.row.when_to_recall ?? "", 36)}」 vs 「${clipText(ej.row.when_to_recall ?? "", 36)}」）；建议读原文核实，能合并为一张 ≤ 300 字小卡优先合并，否则划清各自触发边界`,
        });
      }
    }
  }

  for (const group of slotGroups.values()) {
    if (group.length < 2) continue;
    group.sort((x, y) => x.path.localeCompare(y.path));
    const label = formatLessonSlotsLabel(opts.lessonSlots?.get(group[0]!.path));
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i]!;
        const b = group[j]!;
        if (pairKeys.has(`${a.path}\u0000${b.path}`)) continue;
        pairs.push({
          a,
          b,
          // 低于文字高度重合（≥0.5 起），槽位相同只说明“会被同一门控结果一起触发”，正文未必重复
          score: 0.5,
          detail: `两张经验卡的情绪/局面槽位完全相同（${label}），且都没有活动/时段/感知槽位区分，会被同一门控结果同时触发（「${clipText(a.when_to_recall ?? "", 36)}」 vs 「${clipText(b.when_to_recall ?? "", 36)}」）；建议读原文核实，能合并为一张 ≤ 300 字小卡优先合并，否则补一个区分线索或调整槽位`,
        });
      }
    }
  }

  if (pairs.length === 0) return [];
  pairs.sort(
    (x, y) =>
      y.score - x.score ||
      x.a.path.localeCompare(y.a.path) ||
      x.b.path.localeCompare(y.b.path),
  );

  return pairs.slice(0, maxItems).map(({ a, b, score, detail }) => ({
    kind: "overlapping_lesson_trigger" as const,
    score,
    source: "lesson_hygiene" as const,
    newCardPath: a.path,
    newCardTitle: a.title,
    targetPath: b.path,
    targetTitle: b.title,
    detail,
  }));
}

function formatLessonSlotsLabel(slots: LessonSlots | null | undefined): string {
  if (!slots) return "";
  const parts: string[] = [];
  if (slots.mood.length > 0) parts.push(`when_mood: ${[...slots.mood].sort().join(", ")}`);
  if (slots.situation.length > 0) {
    parts.push(`when_situation: ${[...slots.situation].sort().join(", ")}`);
  }
  return parts.join("；");
}

/**
 * 纯本地 0-token 扫描活跃 `lessons/` 中 `when_mood` / `when_situation` 的枚举外取值（Spec 14 §3.3）：
 * 索引与匹配会直接忽略这些值，卡片因此可能静默失配，所以只读提示修正，绝不拒写或回滚（NG-2）。
 */
export function scanInvalidLessonSlotFindings(opts: {
  memoryIndex: MemoryIndex;
  nowMs: number;
  lessonSlots: ReadonlyMap<string, LessonSlots>;
  maxItems?: number;
}): RadarFinding[] {
  const maxItems = Math.max(0, Math.floor(opts.maxItems ?? 3));
  if (maxItems <= 0) return [];
  const out: RadarFinding[] = [];
  const rows = opts.memoryIndex
    .listAllRows()
    .filter(
      (row) =>
        row.space === "lessons" &&
        isCardContentValid(row.status) &&
        effectiveWarmth(row, opts.nowMs) === "warm",
    )
    .sort((a, b) => a.path.localeCompare(b.path));
  for (const row of rows) {
    const slots = opts.lessonSlots.get(row.path);
    if (!slots || slots.unknown.length === 0) continue;
    out.push({
      kind: "invalid_lesson_slot",
      score: 0.6,
      source: "lesson_hygiene",
      targetPath: row.path,
      targetTitle: row.title,
      detail: `槽位取值无法识别（${slots.unknown.join("、")}），系统匹配时会忽略这些值；可选值见 memory_schema 的 when_mood / when_situation，判不准的情境可删掉槽位只留 when_to_recall`,
    });
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * 纯本地 0-LLM 线上行为信号体检（Spec 14 §4.2 · E1 / E2 级线索）：
 * - E2（实聊反馈实锤）：近 `windowDays`（默认 30）天 `recall_feedback` 累计被标为 `noisy >= 2` 次的活跃 `lessons/`，优先置顶提示周反思重写边界或废止；
 * - E1（召回行为异常）：近 30 天通过 `<lesson_hints>` 累计推送 `>= 3` 次但主动 `read` 采纳率为 `0`，或累计触发同情境未读退避 `>= 2` 次，提示触发写偏或内容冗余；
 * - 同一张卡同时触发 E2 与 E1 时合并为 E2（并附带推送/采纳统计），避免占用两个周反思名额。
 */
export function scanLessonBehaviorFindings(opts: {
  db: Database;
  dataDir?: string;
  memoryIndex: MemoryIndex;
  nowMs: number;
  timeZone?: string;
  unreadBackoffMin?: number;
  windowDays?: number;
  maxItems?: number;
}): RadarFinding[] {
  const maxItems = Math.max(0, Math.floor(opts.maxItems ?? 5));
  if (maxItems <= 0) return [];
  const windowDays = Math.max(1, Math.floor(opts.windowDays ?? 30));
  const windowStartMs = opts.nowMs - windowDays * 86_400_000;
  const timeZone = opts.timeZone ?? "UTC";
  const backoffMs =
    Math.max(0, opts.unreadBackoffMin ?? DEFAULT_RECALL_CONFIG.lessons!.unreadBackoffMin) * 60_000;

  const activeLessonsByPath = new Map<string, CardIndexRow>();
  for (const row of opts.memoryIndex.listAllRows()) {
    if (row.space !== "lessons") continue;
    if (!isCardContentValid(row.status) || effectiveWarmth(row, opts.nowMs) !== "warm") continue;
    const norm = normalizeLessonPath(row.path, opts.dataDir) ?? row.path;
    activeLessonsByPath.set(norm, row);
  }
  if (activeLessonsByPath.size === 0) return [];

  // 1) E2：近 windowDays 天 recall_feedback 标 noisy 次数（按 turn_id 去重且仅计仍处于 active 状态的轮次，防同轮误点或已删轮次误报）
  const noisyTurnsByPath = new Map<string, Set<string>>();
  try {
    const fbRows = opts.db
      .query(
        `SELECT f.turn_id, f.card_path
         FROM recall_feedback f
         WHERE f.verdict = 'noisy'
           AND f.card_path IS NOT NULL
           AND f.created_at >= ?
           AND EXISTS (
             SELECT 1 FROM events e
             WHERE e.turn_id = f.turn_id
               AND e.role = 'assistant'
               AND e.status = 'active'
           )`,
      )
      .all(windowStartMs) as Array<{ turn_id: string; card_path: string }>;
    for (const r of fbRows) {
      const norm = normalizeLessonPath(r.card_path, opts.dataDir);
      if (!norm || !activeLessonsByPath.has(norm)) continue;
      let turnSet = noisyTurnsByPath.get(norm);
      if (!turnSet) {
        turnSet = new Set<string>();
        noisyTurnsByPath.set(norm, turnSet);
      }
      turnSet.add(r.turn_id);
    }
  } catch {
    // 忽略表缺失或查询异常
  }

  // 2) E1：近 windowDays 天 <lesson_hints> 推送轨迹与主动 read 采纳统计
  const hintTracesByPath = new Map<
    string,
    Array<{ sessionId: string; turnId: string; activityHint: string | null; createdAt: number }>
  >();
  try {
    const traceRows = opts.db
      .query(
        `SELECT r.session_id, r.turn_id, r.card_path, r.activity_hint, r.created_at
         FROM recall_traces r
         WHERE r.track = 'lesson_hint'
           AND r.created_at >= ?
           AND EXISTS (
             SELECT 1 FROM events e
             WHERE e.turn_id = r.turn_id
               AND e.role = 'assistant'
               AND e.status = 'active'
           )
         ORDER BY r.created_at ASC, r.id ASC`,
      )
      .all(windowStartMs) as Array<{
      session_id: string;
      turn_id: string;
      card_path: string;
      activity_hint: string | null;
      created_at: number;
    }>;
    for (const r of traceRows) {
      const norm = normalizeLessonPath(r.card_path, opts.dataDir);
      if (!norm) continue;
      const activeRow = activeLessonsByPath.get(norm);
      if (!activeRow) continue;
      // 对齐 lesson_lifecycle.ts：卡片修订前的旧推送不计入新版本统计（按整数毫秒对齐防浮点 mtimeMs 抖动）
      if (Math.floor(r.created_at) < Math.floor(activeRow.updated_at)) continue;
      let list = hintTracesByPath.get(norm);
      if (!list) {
        list = [];
        hintTracesByPath.set(norm, list);
      }
      list.push({
        sessionId: r.session_id,
        turnId: r.turn_id,
        activityHint: r.activity_hint,
        createdAt: r.created_at,
      });
    }
  } catch {
    // 忽略查询异常
  }

  // 读取同期活跃 read(lessons/*) 事件，用于判定哪些推送被 Psyber 真正采纳；
  // SQL 先粗筛 metadata 含 "read" 并只截取前 240 字（仅 [[短标题]] 需要首行 [路径: ...]），避免把近 30 天大返回全量读入内存
  const readTurnsByPath = new Map<string, Set<string>>();
  const readTimesByPathSession = new Map<string, number[]>();
  if (hintTracesByPath.size > 0) {
    try {
      const readRows = opts.db
        .query(
          `SELECT session_id, turn_id, substr(content, 1, 240) AS content, metadata, created_at
           FROM events
           WHERE status = 'active'
             AND role = 'tool'
             AND kind = 'tool_result'
             AND created_at >= ?
             AND metadata LIKE '%"read"%'
           ORDER BY seq ASC`,
        )
        .all(windowStartMs) as Array<{
        session_id: string;
        turn_id: string | null;
        content: string;
        metadata: string | null;
        created_at: number;
      }>;
      for (const ev of readRows) {
        const norm = extractLessonReadFromToolResultEvent(ev.metadata, ev.content, opts.dataDir);
        if (!norm || !activeLessonsByPath.has(norm)) continue;

        if (ev.turn_id) {
          let turnSet = readTurnsByPath.get(norm);
          if (!turnSet) {
            turnSet = new Set<string>();
            readTurnsByPath.set(norm, turnSet);
          }
          turnSet.add(ev.turn_id);
        }
        const psKey = `${norm}\u0000${ev.session_id}`;
        let tsList = readTimesByPathSession.get(psKey);
        if (!tsList) {
          tsList = [];
          readTimesByPathSession.set(psKey, tsList);
        }
        tsList.push(ev.created_at);
      }
    } catch {
      // 忽略查询异常
    }
  }

  const findings: RadarFinding[] = [];
  for (const [normPath, row] of activeLessonsByPath.entries()) {
    const noisyCount = noisyTurnsByPath.get(normPath)?.size ?? 0;
    const traces = hintTracesByPath.get(normPath) ?? [];
    let adoptedCount = 0;
    const unreadBySession = new Map<string, LessonHintTracePoint[]>();

    if (traces.length > 0) {
      const readTurns = readTurnsByPath.get(normPath);
      const pendingBySession = new Map<
        string,
        Array<{ activityHint: string | null; createdAt: number; consumed: boolean }>
      >();
      for (const tr of traces) {
        if (readTurns && readTurns.has(tr.turnId)) {
          adoptedCount += 1;
          continue;
        }
        let pendingList = pendingBySession.get(tr.sessionId);
        if (!pendingList) {
          pendingList = [];
          pendingBySession.set(tr.sessionId, pendingList);
        }
        pendingList.push({
          activityHint: tr.activityHint,
          createdAt: tr.createdAt,
          consumed: false,
        });
      }

      // 每条跨轮 read 最多消费它之前最近 1 条未读提示，绝不回溯洗白同会话更早发生的未读与退避
      for (const [sessId, pendingList] of pendingBySession.entries()) {
        const psKey = `${normPath}\u0000${sessId}`;
        const sessionReads = readTimesByPathSession.get(psKey);
        if (sessionReads && sessionReads.length > 0) {
          for (const readTs of sessionReads) {
            for (let i = pendingList.length - 1; i >= 0; i--) {
              const cand = pendingList[i]!;
              if (!cand.consumed && cand.createdAt <= readTs) {
                cand.consumed = true;
                adoptedCount += 1;
                break;
              }
            }
          }
        }
        const remainingUnread = pendingList
          .filter((p) => !p.consumed)
          .map((p) => ({
            createdAt: p.createdAt,
            situationKey: computeLessonSituationKey(p.createdAt, timeZone, null, p.activityHint),
          }));
        if (remainingUnread.length > 0) {
          unreadBySession.set(sessId, remainingUnread);
        }
      }
    }

    let backoffTriggers = 0;
    if (backoffMs > 0) {
      for (const points of unreadBySession.values()) {
        const res = evaluateLessonUnreadStreak(points, {
          currentSituationKey: "",
          nowMs: opts.nowMs,
          backoffMs,
        });
        backoffTriggers += res.triggerCount;
      }
    }

    const totalHints = traces.length;
    const isE2 = noisyCount >= 2;
    const isE1 = (totalHints >= 3 && adoptedCount === 0) || backoffTriggers >= 2;

    if (isE2) {
      const hintSummary =
        totalHints > 0
          ? `；同期 <lesson_hints> 推送 ${totalHints} 次、主动 read 采纳 ${adoptedCount} 次`
          : "";
      findings.push({
        kind: "noisy_lesson_feedback",
        score: Math.min(0.98, 0.8 + 0.05 * (noisyCount - 2)),
        source: "lesson_hygiene",
        targetPath: row.path,
        targetTitle: row.title,
        detail: `[E2 实聊反馈实锤] 近 ${windowDays} 天在召回评测中累计被标为 noisy ${noisyCount} 次${hintSummary}；建议优先读原文核实，重写触发边界或将不再适用的旧经验标为 status: obsolete`,
      });
    } else if (isE1) {
      const reasonParts: string[] = [];
      if (totalHints >= 3 && adoptedCount === 0) {
        reasonParts.push(`<lesson_hints> 累计推送 ${totalHints} 次但主动 read 采纳为 0`);
      } else {
        reasonParts.push(`<lesson_hints> 推送 ${totalHints} 次、主动 read 采纳 ${adoptedCount} 次`);
      }
      if (backoffTriggers >= 2) {
        reasonParts.push(`累计触发同情境未读退避 ${backoffTriggers} 次`);
      }
      findings.push({
        kind: "unadopted_lesson_hint",
        score: Math.min(0.85, 0.7 + 0.03 * Math.max(0, totalHints - 3) + 0.04 * backoffTriggers),
        source: "lesson_hygiene",
        targetPath: row.path,
        targetTitle: row.title,
        detail: `[E1 召回行为异常] 近 ${windowDays} 天${reasonParts.join("，")}；可能触发条件写偏、过泛或内容冗余，建议读原文核实后收窄触发条件、精简正文或标为 status: obsolete`,
      });
    }
  }

  findings.sort((a, b) => compareFindings(a, b) || a.targetPath.localeCompare(b.targetPath));
  return findings.slice(0, maxItems);
}

/**
 * 预读活跃 warm 态 `lessons/` 的 Frontmatter 槽位（Spec 14 §3.3）。
 * 当前阶段槽位尚未进 `card_index`（随 Slice 3 迁移 v19 入库），周反思前直接读盘；
 * lessons 卡量小且一周一次，读盘成本可忽略。单卡读取/解析失败直接跳过，不影响其余体检。
 */
export async function loadLessonSlotsMap(
  memoryDir: string,
  memoryIndex: MemoryIndex,
  nowMs: number,
): Promise<Map<string, LessonSlots>> {
  const map = new Map<string, LessonSlots>();
  const rows = memoryIndex
    .listAllRows()
    .filter(
      (row) =>
        row.space === "lessons" &&
        isCardContentValid(row.status) &&
        effectiveWarmth(row, nowMs) === "warm",
    );
  await Promise.all(
    rows.map(async (row) => {
      try {
        const raw = await fs.readFile(path.join(memoryDir, row.path), "utf8");
        const { yamlText } = splitFrontmatter(raw);
        if (yamlText === null) return;
        const parsed = YAML.parse(yamlText);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        map.set(row.path, parseLessonSlots(parsed as Record<string, unknown>));
      } catch {
        // 宽容跳过：坏 YAML 或文件刚被移走都不该拖垮整轮雷达
      }
    }),
  );
  return map;
}

/**
 * 扫描指定记忆分区下现存的 1~2 层自定义子目录（忽略隐藏目录），拼成一行极短客观提示供整理/反思轮参考复用。
 */
export async function listMemorySubdirsSummary(
  memoryDir: string,
  topDirs: readonly string[] = ["favorite", "lessons", "sensitive"],
): Promise<string | null> {
  const parts: string[] = [];
  for (const top of topDirs) {
    const found: string[] = [];
    const rootAbs = path.join(memoryDir, top);
    let l1Entries: Array<{ name: string; isDirectory: () => boolean }>;
    try {
      l1Entries = await fs.readdir(rootAbs, { withFileTypes: true });
    } catch {
      continue;
    }
    const l1Dirs = l1Entries
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
    for (const d1 of l1Dirs) {
      let l2Names: string[] = [];
      try {
        const l2Entries = await fs.readdir(path.join(rootAbs, d1), { withFileTypes: true });
        l2Names = l2Entries
          .filter((e) => e.isDirectory() && !e.name.startsWith("."))
          .map((e) => e.name)
          .sort((a, b) => a.localeCompare(b));
      } catch {
        l2Names = [];
      }
      found.push(d1);
      for (const d2 of l2Names) {
        found.push(`${d1}/${d2}`);
      }
    }
    if (found.length > 0) {
      const capped = found.slice(0, 24);
      const more = found.length > 24 ? ` 等 ${found.length} 个` : "";
      parts.push(`${top}/[${capped.join(", ")}${more}]`);
    }
  }
  return parts.length > 0 ? `现存自定义子目录（新建前优先复用语义相近目录，最多 2 层）：${parts.join(" · ")}` : null;
}

/**
 * 纯本地统计 favorite/ 活跃收藏卡片水位（绝不拦截写入）：
 * - 仅在超过总软水位（默认 100）或任一文件夹软水位（默认 30）时返回客观提示，未超线返回 null。
 */
export function computeFavoriteWatermarkHint(
  memoryIndex: MemoryIndex,
  nowMs: number,
  opts: { maxTotal?: number; maxPerFolder?: number } = {},
): string | null {
  const maxTotal = opts.maxTotal ?? 100;
  const maxPerFolder = opts.maxPerFolder ?? 30;
  if (maxTotal <= 0 && maxPerFolder <= 0) return null;

  const folderCounts = new Map<string, number>();
  let totalActive = 0;
  for (const row of memoryIndex.listAllRows()) {
    if (row.space !== "favorite") continue;
    if (!isCardContentValid(row.status) || effectiveWarmth(row, nowMs) !== "warm") continue;
    totalActive++;
    const dir = path.posix.dirname(row.path);
    folderCounts.set(dir, (folderCounts.get(dir) ?? 0) + 1);
  }

  const totalExceeded = maxTotal > 0 && totalActive > maxTotal;
  const hotFolders = maxPerFolder > 0
    ? Array.from(folderCounts.entries())
        .filter(([, cnt]) => cnt > maxPerFolder)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    : [];

  if (!totalExceeded && hotFolders.length === 0) return null;

  const segments: string[] = [];
  if (totalExceeded) {
    segments.push(`活跃收藏总数 ${totalActive} 张（软水位 ${maxTotal} 张）`);
  }
  if (hotFolders.length > 0) {
    const topFolders = hotFolders
      .slice(0, 4)
      .map(([dir, cnt]) => `${dir}/ ${cnt} 张`)
      .join("、");
    segments.push(`单夹超软水位（${maxPerFolder} 张）：${topFolders}`);
  }
  return `收藏软水位提醒（绝不拦截写入）：当前 favorite/ ${segments.join("；")}。新增收藏请更克制（仅留半年后仍值得原样重读的高光原话/瞬间），可按需拆分子文件夹或将暂不需常浮现的旧条目标为 warmth: cold。`;
}

const DEFAULT_LESSON_SOFT_MAX_CHARS = 800;

async function readOptionalText(absPath: string): Promise<string | null> {
  try {
    const raw = await fs.readFile(absPath, "utf8");
    return raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function isInactiveFrontmatterStatus(rawMarkdown: string): boolean {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(rawMarkdown);
  if (!match) return false;
  try {
    const parsed = YAML.parse(match[1]);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const status = String((parsed as Record<string, unknown>).status ?? "")
        .trim()
        .toLowerCase();
      const warmth = String((parsed as Record<string, unknown>).warmth ?? "")
        .trim()
        .toLowerCase();
      return status === "obsolete" || status === "faded" || warmth === "cold";
    }
  } catch {
    // frontmatter 损坏时按活跃处理，不静默漏检
  }
  return false;
}

async function listOversizedLessonCards(
  memoryDir: string,
  softMaxChars: number,
): Promise<Array<{ rel: string; chars: number }>> {
  if (softMaxChars <= 0) return [];
  const lessonsRoot = path.join(memoryDir, "lessons");
  const found: Array<{ rel: string; chars: number }> = [];

  const scanDir = async (absDir: string, relPrefix: string, depth: number): Promise<void> => {
    let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const childAbs = path.join(absDir, entry.name);
      const childRel = `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        // lessons/ 最多允许 2 层子目录
        if (depth < 2) {
          await scanDir(childAbs, childRel, depth + 1);
        }
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const raw = await readOptionalText(childAbs);
      if (!raw || isInactiveFrontmatterStatus(raw)) continue;
      const bodyLen = stripFrontmatter(raw).trim().length;
      if (bodyLen > softMaxChars) {
        found.push({ rel: childRel, chars: bodyLen });
      }
    }
  };

  await scanDir(lessonsRoot, "lessons", 0);
  found.sort((a, b) => b.chars - a.chars || a.rel.localeCompare(b.rel));
  return found;
}

/**
 * 统计 core/ 常驻文件篇幅水位（及超长活跃 lessons/ 经验卡提示），供反思轮及时合并瘦身与拆卡：
 * - 由 reflect.ts（独立日/周反思）、tidy.ts（bedtime 合并日反思）与 replay_runner.ts（MCP 搬家反思）共用；
 * - 仅报客观字数与状态，绝不拦截写入。
 */
export async function buildCoreBudgetWatermark(
  memoryDir: string,
  opts: { lessonSoftMaxChars?: number } = {},
): Promise<string | null> {
  const targets: Array<{ rel: string; limit: number; label: string }> = [
    { rel: "core/self.md", limit: 1800, label: "core/self.md" },
    { rel: "core/user.md", limit: 1800, label: "core/user.md" },
    { rel: "core/boundaries.md", limit: 1800, label: "core/boundaries.md" },
    { rel: "core/glossary.md", limit: 600, label: "core/glossary.md" },
  ];
  const lines: string[] = [];
  for (const t of targets) {
    const raw = await readOptionalText(path.join(memoryDir, t.rel));
    if (!raw) continue;
    const len = stripFrontmatter(raw).trim().length;
    const tag =
      len > t.limit
        ? " [已超上限，请合并旧阶段描述瘦身]"
        : len >= Math.floor(t.limit * 0.85)
          ? " [接近上限，建议瘦身]"
          : "";
    lines.push(`- ${t.label}: ${len} / ${t.limit} 字${tag}`);
  }
  const mirrorRaw = await readOptionalText(path.join(memoryDir, "core/mirror.md"));
  if (mirrorRaw) {
    const mBody = stripFrontmatter(mirrorRaw).trim();
    const bullets = mBody.split(/\r?\n/).filter((l) => l.trim().startsWith("- "));
    const over80 = bullets.filter(
      (l) => l.trim().slice(2).replace(/（\[\[.*?\]\].*?）$/, "").length > 80,
    ).length;
    const mTag =
      bullets.length > 10 || over80 > 0
        ? " [条数偏多或单条超 80 字，请合并同类提醒并将场景化规则下沉至 lessons/]"
        : "";
    lines.push(
      `- core/mirror.md: ${mBody.length} 字 / ${bullets.length} 条（单条须 ≤ 80 字，超限 ${over80} 条）${mTag}`,
    );
  }
  const lessonLimit = opts.lessonSoftMaxChars ?? DEFAULT_LESSON_SOFT_MAX_CHARS;
  const oversizedLessons = await listOversizedLessonCards(memoryDir, lessonLimit);
  if (oversizedLessons.length > 0) {
    const top = oversizedLessons
      .slice(0, 5)
      .map((item) => `${item.rel}（${item.chars} 字）`)
      .join("、");
    const more = oversizedLessons.length > 5 ? ` 等 ${oversizedLessons.length} 张` : "";
    lines.push(
      `- 偏长经验卡（单卡软上限 ${lessonLimit} 字，建议按具体触发场景拆分为 150–400 字小卡以提升召回精度）：${top}${more}`,
    );
  }
  if (lines.length === 0) return null;
  return `# 常驻核心区篇幅水位（供反思瘦身参考）\n${lines.join("\n")}`;
}

export function renderMemoryRadarBlock(
  findings: readonly RadarFinding[],
  opts: {
    scope: RadarScope;
    includeOpenBoard?: boolean;
    maxItems?: number;
  },
): string | null {
  const filtered = findings.filter((f) => {
    if (opts.scope === "weekly" && f.kind === "link") return false;
    if (opts.scope === "bedtime" && f.kind === "stale") return false;
    if (opts.scope === "bedtime" && !opts.includeOpenBoard && f.source === "lesson_hygiene") {
      return false;
    }
    if (!opts.includeOpenBoard && f.source === "board" && f.targetPath === "core/open.md") {
      return false;
    }
    return true;
  });
  if (filtered.length === 0) return null;

  const rawLimit = opts.maxItems ?? (opts.scope === "bedtime" ? 5 : 8);
  const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : 0;
  if (limit <= 0) return null;
  const sorted = [...filtered].sort(compareFindings);
  let top: RadarFinding[];
  if (opts.scope === "weekly" && limit >= 2) {
    // 周度反思为 lesson_hygiene（泛化/撞车旧经验）预留 1–2 个保底名额，避免高优先级线索多时存量旧经验永远被截断饿死
    const hygieneItems = sorted.filter((f) => f.source === "lesson_hygiene");
    const otherItems = sorted.filter((f) => f.source !== "lesson_hygiene");
    const reservedHygiene = Math.min(hygieneItems.length, limit >= 6 ? 2 : 1);
    const primaryOthers = otherItems.slice(0, Math.max(0, limit - reservedHygiene));
    const chosenHygiene = hygieneItems.slice(0, limit - primaryOthers.length);
    top = [...primaryOthers, ...chosenHygiene].sort(compareFindings);
  } else {
    top = sorted.slice(0, limit);
  }
  if (top.length === 0) return null;

  const allowReflectTargets = opts.scope === "weekly" || Boolean(opts.includeOpenBoard);
  const sectionMeta: Array<{ kinds: RadarFindingKind[]; header: string }> = [
    { kinds: ["contradiction"], header: "[疑似前后矛盾 / 待核实]" },
    { kinds: ["obsolete"], header: "[疑似过时 / 可核对闭环]" },
    { kinds: ["promote"], header: "[跨天反复出现 / 可考虑提炼]" },
    { kinds: ["merge", "redundant"], header: "[疑似重复专卡 / 可考虑整理]" },
    { kinds: ["link"], header: "[可考虑补双链]" },
    { kinds: ["stale"], header: "[久未更新 / 可考虑淡出]" },
    { kinds: ["noisy_lesson_feedback"], header: "[经验多次被标为噪声（E2 实聊实锤）/ 优先重写边界或废止]" },
    { kinds: ["unadopted_lesson_hint"], header: "[经验反复推送零采纳或触发退避（E1 召回异常）/ 可核实触发条件]" },
    { kinds: ["vague_lesson_trigger"], header: "[经验触发过于泛化 / 可考虑细化]" },
    { kinds: ["overlapping_lesson_trigger"], header: "[经验触发高度重合 / 可考虑合并或划清边界]" },
    { kinds: ["invalid_lesson_slot"], header: "[经验槽位取值无法识别 / 可考虑修正]" },
  ];

  const lines: string[] = [
    "<memory_radar>",
    "说明：以下为系统只读比对扫出的疑似记忆线索（基于相似度、活跃度与轻量分类器初筛，可能存在误报），系统未修改任何文件；是否需要查阅原文、修改卡片、调整状态、补链或忽略，完全由你自己决定。",
  ];

  for (const sec of sectionMeta) {
    const group = top.filter((f) => sec.kinds.includes(f.kind));
    if (group.length === 0) continue;
    lines.push("", sec.header);
    for (const f of group) {
      const detailText =
        !allowReflectTargets && f.kind === "promote"
          ? f.detail.replace(
              "提炼进 lessons/、core/ 或建专卡",
              "归档或更新进 threads/、entities/ 持久专卡（本轮非反思轮，不改 lessons/ 与 core/）",
            )
          : f.detail;
      if (f.source === "board") {
        lines.push(`- 看板 \`${f.targetPath}\` 条目：「${f.targetTitle}」`);
        lines.push(`  信号：${detailText}`);
      } else if (f.source === "stale") {
        const staleLabel = f.targetPath.startsWith("lessons/") ? "阶段性经验" : "长期线索";
        lines.push(`- ${staleLabel} \`${f.targetPath}\`（[[${f.targetTitle}]]）`);
        lines.push(`  信号：${detailText}`);
      } else if (f.source === "lesson_hygiene") {
        if (f.kind === "overlapping_lesson_trigger" && f.newCardPath) {
          lines.push(
            `- 经验卡 \`${f.newCardPath}\`（[[${f.newCardTitle ?? f.newCardPath}]]） ↔ \`${f.targetPath}\`（[[${f.targetTitle}]]）`,
          );
        } else {
          lines.push(`- 经验卡 \`${f.targetPath}\`（[[${f.targetTitle}]]）`);
        }
        lines.push(`  信号：${detailText}`);
      } else {
        const newLabel = f.newCardPath
          ? `\`${f.newCardPath}\`（[[${f.newCardTitle ?? f.newCardPath}]]）`
          : "近期新卡";
        const oldLabel = `\`${f.targetPath}\`（[[${f.targetTitle}]]）`;
        lines.push(`- 新卡 ${newLabel} ↔ 旧卡 ${oldLabel}`);
        lines.push(`  信号：${detailText}`);
      }
    }
  }

  lines.push("</memory_radar>");
  return lines.join("\n");
}

/**
 * 提取供日/周反思门控综合参考的高置信雷达线索摘要：
 * - 仅提炼 `contradiction`、`promote` 以及 `core/open.md` 的 `obsolete` 线索；
 * - 作为参考上下文交由反思门控的 DecisionClient 综合裁决，绝不硬触发主模型反思。
 */
export function buildReflectGateRadarHint(findings: readonly RadarFinding[]): string | null {
  const notable = findings
    .filter(
      (f) =>
        f.kind === "contradiction" ||
        f.kind === "promote" ||
        (f.source === "board" && f.targetPath === "core/open.md" && f.kind === "obsolete"),
    )
    .sort(compareFindings)
    .slice(0, 4);

  if (notable.length === 0) return null;

  const lines = notable.map((f) => {
    if (f.source === "board") {
      return `- [${f.kind} ${f.score.toFixed(2)}] ${f.targetPath} 条目「${clipText(f.targetTitle, 80)}」`;
    }
    return `- [${f.kind} ${f.score.toFixed(2)}] [[${f.newCardTitle ?? f.newCardPath}]] ↔ [[${f.targetTitle}]]`;
  });
  return `只读体检雷达扫出的高置信线索（供门控综合参考，可能误报）：\n${lines.join("\n")}`;
}

export interface RunMemoryRadarOptions {
  db: Database;
  dataDir: string;
  promptsDir?: string;
  clock: Clock;
  memoryIndex: MemoryIndex;
  decisionClient?: DecisionClient;
  embedding?: EmbeddingClient;
  scope: RadarScope;
  targetDay?: string;
  /** 本周期新增或修改的记忆相对路径（如今日新卡或本周 Git diff 实质路径） */
  newCardPaths: readonly string[];
  radarConfig?: Partial<RadarConfig>;
  /** 普通情景切片软淡出天数（默认 90，0 禁用） */
  episodeFadeDays?: number;
  /** lessons/ 同情境未读退避时长（分钟，默认 30，用于 E1 行为信号复算退避触发次数） */
  lessonUnreadBackoffMin?: number;
  /** bedtime 未合并日反思时不把 core/open.md 渲染进 <memory_radar>（默认 weekly=true, bedtime=false） */
  includeOpenBoardInBlock?: boolean;
  /** 是否收集各看板条目与卡片对的原始打分明细（仅离线干跑与调参使用） */
  collectDebug?: boolean;
  signal?: AbortSignal;
  /** 可选结构化运行日志器（缺省 No-op） */
  logger?: RuntimeLogger;
}

/**
 * 执行一次快脑只读体检雷达扫描（绝不修改任何文件，任何超时或异常均静默降级）。
 */
export async function runMemoryRadar(opts: RunMemoryRadarOptions): Promise<MemoryRadarResult> {
  const cfg = mergeRadarConfig(opts.radarConfig);
  const scope = opts.scope;
  const empty = (skipReason: string): MemoryRadarResult => ({
    executed: false,
    skipReason,
    scope,
    boardItemsChecked: 0,
    pairsEvaluated: 0,
    findings: [],
    renderedBlock: null,
    reflectGateHint: null,
  });

  if (!cfg.enabled) {
    return empty("disabled");
  }

  const nowMs = opts.clock.now();
  const targetDay = opts.targetDay ?? localDay(nowMs, opts.clock.timeZone);
  const memoryDir = path.join(opts.dataDir, "memory");

  const collectWeeklyLocalFindings = async (): Promise<RadarFinding[]> => {
    const [staleThreads, staleLessons] = await Promise.all([
      scanStaleThreadFindings({
        db: opts.db,
        dataDir: opts.dataDir,
        memoryIndex: opts.memoryIndex,
        nowMs,
      }).catch(() => []),
      scanStaleLessonFindings({
        db: opts.db,
        dataDir: opts.dataDir,
        memoryIndex: opts.memoryIndex,
        nowMs,
      }).catch(() => []),
    ]);
    const lessonSlots = await loadLessonSlotsMap(memoryDir, opts.memoryIndex, nowMs).catch(
      () => new Map<string, LessonSlots>(),
    );
    const vagueLessons = scanVagueLessonTriggerFindings({
      memoryIndex: opts.memoryIndex,
      nowMs,
      lessonSlots,
    });
    const overlappingLessons = scanOverlappingLessonTriggerFindings({
      memoryIndex: opts.memoryIndex,
      nowMs,
      lessonSlots,
    });
    const invalidLessonSlots = scanInvalidLessonSlotFindings({
      memoryIndex: opts.memoryIndex,
      nowMs,
      lessonSlots,
    });
    const lessonBehaviors = scanLessonBehaviorFindings({
      db: opts.db,
      dataDir: opts.dataDir,
      memoryIndex: opts.memoryIndex,
      nowMs,
      timeZone: opts.clock.timeZone,
      unreadBackoffMin: opts.lessonUnreadBackoffMin,
    });
    return [
      ...staleThreads,
      ...staleLessons,
      ...lessonBehaviors,
      ...vagueLessons,
      ...overlappingLessons,
      ...invalidLessonSlots,
    ].sort(compareFindings);
  };

  if (!opts.decisionClient) {
    if (scope === "weekly") {
      const localFindings = await collectWeeklyLocalFindings();
      if (localFindings.length > 0) {
        const renderedBlock = renderMemoryRadarBlock(localFindings, {
          scope: "weekly",
          includeOpenBoard: opts.includeOpenBoardInBlock ?? true,
          maxItems: cfg.maxFindingsWeekly,
        });
        return {
          executed: true,
          scope,
          boardItemsChecked: 0,
          pairsEvaluated: 0,
          findings: localFindings,
          renderedBlock,
          reflectGateHint: null,
        };
      }
    }
    return empty("no_decision_client");
  }

  try {
    const softFadedEpisodes = opts.memoryIndex.computeSoftFadedEpisodePaths({
      fadeAfterDays: opts.episodeFadeDays ?? 90,
      nowMs,
    });
    const allRows = opts.memoryIndex.listAllRows();
    const eligibleRows = allRows.filter(
      (r) => isEligibleRadarRow(r, nowMs) && !softFadedEpisodes.has(r.path),
    );
    const eligibleByPath = new Map<string, CardIndexRow>();
    for (const r of eligibleRows) eligibleByPath.set(r.path, r);

    const uniqueNewPaths = Array.from(new Set(opts.newCardPaths));
    const maxNewCards = scope === "bedtime" ? 8 : 15;
    const allNewEligible = uniqueNewPaths
      .map((p) => eligibleByPath.get(p))
      .filter((r): r is CardIndexRow => Boolean(r))
      .sort((a, b) => b.updated_at - a.updated_at);
    // 防止同批更新的多张持久专卡挤光预算：先按情景切片与持久专卡交替保底，再按时间补齐
    const newEpisodes = allNewEligible.filter((r) => isEpisodeSlicePath(r.path));
    const newDurables = allNewEligible.filter((r) => !isEpisodeSlicePath(r.path));
    const maxEpQuota = Math.ceil(maxNewCards * 0.65);
    const newCards = [
      ...newEpisodes.slice(0, maxEpQuota),
      ...newDurables,
      ...newEpisodes.slice(maxEpQuota),
    ].slice(0, maxNewCards);

    if (newCards.length === 0) {
      if (scope === "weekly") {
        const localFindings = await collectWeeklyLocalFindings();
        if (localFindings.length > 0) {
          const renderedBlock = renderMemoryRadarBlock(localFindings, {
            scope: "weekly",
            includeOpenBoard: opts.includeOpenBoardInBlock ?? true,
            maxItems: cfg.maxFindingsWeekly,
          });
          return {
            executed: true,
            scope,
            boardItemsChecked: 0,
            pairsEvaluated: 0,
            findings: localFindings,
            renderedBlock,
            reflectGateHint: null,
          };
        }
      }
      return empty("no_eligible_new_cards");
    }

    const newPathSet = new Set(newCards.map((c) => c.path));
    const oldCards = eligibleRows.filter((r) => !newPathSet.has(r.path));
    // weekly 模式下 newCardPaths 跨越整周多天，允许不同日的新卡之间以及与旧卡之间互相比对（亦兼容首次周反思无历史旧卡）
    const comparePool = scope === "weekly" ? eligibleRows : oldCards;

    const promptSpec = await loadRadarPromptSpec(opts.promptsDir);
    const deadline = Date.now() + Math.max(500, cfg.timeoutMs);
    let timedOut = false;

    const bodyCache = new Map<string, Promise<string | null>>();
    const readCardBody = (relPath: string): Promise<string | null> => {
      const existing = bodyCache.get(relPath);
      if (existing) return existing;
      const p = (async () => {
        try {
          const raw = await fs.readFile(path.join(memoryDir, relPath), "utf8");
          return stripFrontmatter(raw).trim();
        } catch {
          return null;
        }
      })();
      bodyCache.set(relPath, p);
      return p;
    };

    const findings: RadarFinding[] = [];
    const debugBoardItems: RadarBoardDebugItem[] = [];
    const debugPairs: RadarPairDebugItem[] = [];
    let matchMethod: "embedding" | "fts" = "fts";
    let boardItemsChecked = 0;
    let pairsEvaluated = 0;

    // 路 1：看板条目巡检（core/state.md + core/open.md，每份文件保底 6 条配额、总上限 12 条，防止单一看板占满预算饿死另一份）
    const maxBoardItems = 12;
    const perBoardQuota = 6;
    const boardFiles: Array<"core/state.md" | "core/open.md"> =
      scope === "bedtime" ? ["core/state.md", "core/open.md"] : ["core/open.md", "core/state.md"];
    const extractedByBoard: BoardItem[][] = [];
    for (const rel of boardFiles) {
      try {
        const raw = await fs.readFile(path.join(memoryDir, rel), "utf8");
        extractedByBoard.push(extractBoardItems(rel, raw, targetDay));
      } catch {
        extractedByBoard.push([]);
      }
    }
    const boardItems: BoardItem[] = [];
    for (const list of extractedByBoard) {
      for (const item of list.slice(0, perBoardQuota)) {
        if (boardItems.length < maxBoardItems) boardItems.push(item);
      }
    }
    for (const list of extractedByBoard) {
      for (const item of list.slice(perBoardQuota)) {
        if (boardItems.length >= maxBoardItems) break;
        boardItems.push(item);
      }
    }

    if (boardItems.length > 0) {
      if (deadline - Date.now() <= 300) {
        timedOut = true;
      } else {
        const newCardBodies = await Promise.all(newCards.map((c) => readCardBody(c.path)));
        const newCardSummaries: string[] = newCards.map((c, idx) => {
          const body = newCardBodies[idx] ?? "";
          return `- [${c.path}] [[${c.title}]] (${localDay(c.updated_at, opts.clock.timeZone)}): ${clipText(body, 220)}`;
        });
        const boardLines: string[] = [];
        const boardQuestions: Record<string, DecisionQuestion> = {};
        for (let i = 0; i < boardItems.length; i++) {
          const item = boardItems[i]!;
          const id = `b${i}`;
          item.id = id;
          const secTag = item.section ? ` / ${item.section}` : "";
          boardLines.push(`[${id}] (${item.filePath}${secTag}) ${item.text}`);
          boardQuestions[`ob_${id}`] = buildRadarQuestion(promptSpec.boardObsolete, `[${id}]`);
          boardQuestions[`ct_${id}`] = buildRadarQuestion(promptSpec.boardContradiction, `[${id}]`);
        }

        const boardInput = sanitizeUnicode(
          [
            `当前日期：${targetDay}`,
            `<new_cards>\n${newCardSummaries.join("\n")}\n</new_cards>`,
            `<board_items>\n${boardLines.join("\n")}\n</board_items>`,
          ].join("\n\n"),
        );

        try {
          const rem = deadline - Date.now();
          const res = await opts.decisionClient.decide({
            purpose: "tidy",
            input: boardInput,
            questions: boardQuestions,
            signal: combineTimeoutSignal(opts.signal, Math.min(10_000, rem)),
            trace: { slot: "decision" },
          });
          boardItemsChecked = boardItems.length;

          for (const item of boardItems) {
            const obScore = finiteOrZero(res.answers[`ob_${item.id}`]?.noul);
            const ctScore = finiteOrZero(res.answers[`ct_${item.id}`]?.noul);
            if (opts.collectDebug) {
              debugBoardItems.push({
                id: item.id,
                filePath: item.filePath,
                text: item.text,
                obsoleteScore: obScore,
                contradictionScore: ctScore,
              });
            }
            if (ctScore >= cfg.thresholds.contradiction && ctScore >= obScore) {
              findings.push({
                kind: "contradiction",
                score: ctScore,
                source: "board",
                targetPath: item.filePath,
                targetTitle: item.text,
                detail: `board_contradiction=${ctScore.toFixed(2)}（与近期新卡疑似存在说法冲突，建议核实）`,
              });
            } else if (obScore >= cfg.thresholds.obsolete) {
              findings.push({
                kind: "obsolete",
                score: obScore,
                source: "board",
                targetPath: item.filePath,
                targetTitle: item.text,
                detail: `board_obsolete=${obScore.toFixed(2)}（建议核对是否已恢复/完成/闭环可清理）`,
              });
            }
          }
        } catch (err) {
          if (opts.signal?.aborted) {
            return {
              executed: true,
              scope,
              boardItemsChecked,
              pairsEvaluated,
              findings,
              renderedBlock: null,
              reflectGateHint: null,
              timedOut: true,
              error: "Aborted",
            };
          }
          const msg = err instanceof Error ? err.message : String(err);
          if (deadline - Date.now() <= 0 || /timeout|abort/i.test(msg)) {
            timedOut = true;
          }
          const s = sanitizeLogError(err, opts.dataDir);
          (opts.logger ?? noopLogger).warn(
            "memory",
            "radar.board_check_failed",
            "记忆体检雷达看板检查失败，已跳过该项",
            {
              code: s.code ?? s.name,
              meta: { scope, error: s },
            },
          );
        }
      }
    }

    if (opts.signal?.aborted) {
      return {
        executed: true,
        scope,
        boardItemsChecked,
        pairsEvaluated,
        findings,
        renderedBlock: null,
        reflectGateHint: null,
        timedOut: true,
        error: "Aborted",
      };
    }

    // 路 2：新卡 vs 相似旧卡 5 问并行扫描
    const maxPairs = scope === "bedtime" ? cfg.maxPairsDaily : cfg.maxPairsWeekly;
    const candidatePairs: CandidatePair[] = [];
    const checkLinked = buildCardLinkChecker(opts.db, eligibleRows);

    if (comparePool.length > 0) {
      if (deadline - Date.now() <= 400) {
        timedOut = true;
      } else {
        const seenPairKeys = new Set<string>();
        const canPairWith = (
          newCard: CardIndexRow,
          oldCard: CardIndexRow,
        ): { ok: boolean; alreadyLinked: boolean } => {
          if (newCard.path === oldCard.path) return { ok: false, alreadyLinked: false };
          // 同日兄弟情景切片是有意按「一事一卡」拆开的，不互相送审
          const newDay = episodeDateFromPath(newCard.path);
          const oldDay = episodeDateFromPath(oldCard.path);
          if (newDay && oldDay && newDay === oldDay) return { ok: false, alreadyLinked: false };
          const alreadyLinked = checkLinked(newCard, oldCard);
          // 持久专卡 ↔ 已被其双链引用的历史情景切片属于正常溯源关系，跳过以免高相似度挤占配对预算
          if (!isEpisodeSlicePath(newCard.path) && isEpisodeSlicePath(oldCard.path) && alreadyLinked) {
            return { ok: false, alreadyLinked: true };
          }
          return { ok: true, alreadyLinked };
        };

        const addPair = (
          newCard: CardIndexRow,
          oldCard: CardIndexRow,
          similarity: number,
          precheckedLink?: boolean,
        ): boolean => {
          let alreadyLinked: boolean;
          if (precheckedLink !== undefined) {
            alreadyLinked = precheckedLink;
          } else {
            const check = canPairWith(newCard, oldCard);
            if (!check.ok) return false;
            alreadyLinked = check.alreadyLinked;
          }
          const key =
            newCard.path < oldCard.path
              ? `${newCard.path}\0${oldCard.path}`
              : `${oldCard.path}\0${newCard.path}`;
          if (seenPairKeys.has(key)) return false;
          seenPairKeys.add(key);
          candidatePairs.push({ newCard, oldCard, similarity, alreadyLinked });
          return true;
        };

        let usedEmbedding = false;
        const embeddingActive = Boolean(opts.embedding && opts.embedding.isConfigured?.() !== false);
        if (embeddingActive && opts.embedding) {
          const chunksByPath = new Map<string, EmbeddedCardChunk[]>();
          const remBeforeEmbed = deadline - Date.now();
          const maxEmbedWindow = Math.max(200, remBeforeEmbed - 250);
          const embedBudget = Math.min(
            maxEmbedWindow,
            Math.max(Math.min(2_000, maxEmbedWindow), Math.floor(remBeforeEmbed * 0.55)),
          );
          try {
            const rowsToEmbed =
              scope === "weekly" ? eligibleRows : [...newCards, ...oldCards];
            await ensureCardChunkEmbeddings({
              db: opts.db,
              memoryDir,
              rows: rowsToEmbed,
              embedding: opts.embedding,
              nowMs,
              embedTimeoutMs: Math.min(8_000, embedBudget),
              maxTotalTimeoutMs: embedBudget,
              readCardBody,
              outMap: chunksByPath,
              signal: opts.signal,
            });
            usedEmbedding = true;
            matchMethod = "embedding";
          } catch (err) {
            if (opts.signal?.aborted) {
              return {
                executed: true,
                scope,
                boardItemsChecked,
                pairsEvaluated,
                findings,
                renderedBlock: null,
                reflectGateHint: null,
                timedOut: true,
                error: "Aborted",
              };
            }
            const msg = err instanceof Error ? err.message : String(err);
            if (deadline - Date.now() <= 0 || /deadline|timeout|abort/i.test(msg)) {
              timedOut = true;
            }
            // 若新卡与部分旧卡已在超时前命中缓存或完成分批，直接复用已有分块向量配对，避免白丢已算向量
            const hasNewVec = newCards.some((nc) => (chunksByPath.get(nc.path)?.length ?? 0) > 0);
            const hasPoolVec = comparePool.some(
              (oc) => !newPathSet.has(oc.path) && (chunksByPath.get(oc.path)?.length ?? 0) > 0,
            );
            if (hasNewVec && hasPoolVec) {
              usedEmbedding = true;
              matchMethod = "embedding";
              const s = sanitizeLogError(err, opts.dataDir);
              (opts.logger ?? noopLogger).warn(
                "memory",
                "recall.embedding_degraded",
                "记忆体检雷达向量计算部分超时，改用已有向量完成配对",
                {
                  code: s.code ?? "PARTIAL_TIMEOUT",
                  meta: { scope, availableCards: chunksByPath.size, error: s },
                },
              );
            } else {
              const s = sanitizeLogError(err, opts.dataDir);
              (opts.logger ?? noopLogger).warn(
                "memory",
                "recall.embedding_degraded",
                "记忆体检雷达向量计算失败，已降级为 FTS5 配对",
                {
                  code: s.code ?? "EMBEDDING_UNAVAILABLE",
                  meta: { scope, error: s },
                },
              );
            }
          }

          if (usedEmbedding) {
            for (const nc of newCards) {
              const nChunks = chunksByPath.get(nc.path);
              if (!nChunks || nChunks.length === 0) continue;
              const scored: Array<{ row: CardIndexRow; sim: number; alreadyLinked: boolean }> = [];
              for (const oc of comparePool) {
                if (nc.path === oc.path) continue;
                const oChunks = chunksByPath.get(oc.path);
                if (!oChunks || oChunks.length === 0) continue;
                const sim = maxChunkPairSimilarity(nChunks, oChunks);
                if (sim < cfg.minSimilarity) continue;
                // 先过余弦门槛再做同日/双链过滤，既保证同日兄弟卡不占 Top-K 槽位，又省去 99% 无关卡的链接检查
                const check = canPairWith(nc, oc);
                if (!check.ok) continue;
                scored.push({ row: oc, sim, alreadyLinked: check.alreadyLinked });
              }
              scored.sort((a, b) => b.sim - a.sim);
              for (const top of scored.slice(0, cfg.topKPerCard)) {
                addPair(nc, top.row, top.sim, top.alreadyLinked);
              }
            }
          }
        }

        if (!usedEmbedding) {
          const poolByPath = new Map<string, CardIndexRow>();
          for (const oc of comparePool) poolByPath.set(oc.path, oc);
          const ftsLimit = Math.max(24, cfg.topKPerCard * 3 + newCards.length + 8);

          for (const nc of newCards) {
            if (opts.signal?.aborted) break;
            const body = (await readCardBody(nc.path)) ?? "";
            const ftsQuery = `${nc.title} ${nc.when_to_recall ?? ""} ${body.slice(0, 100)}`.trim();
            const hits = opts.memoryIndex.searchFts(ftsQuery, ftsLimit);
            let added = 0;
            for (const h of hits) {
              if (added >= cfg.topKPerCard) break;
              const oc = poolByPath.get(h.path);
              if (!oc) continue;
              const kwScore = Math.min(1, Math.max(0.1, -h.rank / (-h.rank + 1.2)));
              if (addPair(nc, oc, kwScore)) {
                added++;
              }
            }
          }
        }
      }
    }

    candidatePairs.sort((a, b) => b.similarity - a.similarity);
    const pairsToEval = candidatePairs.slice(0, maxPairs);

    if (pairsToEval.length > 0) {
      if (deadline - Date.now() <= 300) {
        timedOut = true;
      } else {
        let nextIdx = 0;
        const workerCount = Math.min(Math.max(1, cfg.concurrency), pairsToEval.length);

        const worker = async (): Promise<void> => {
          while (true) {
            if (opts.signal?.aborted) {
              timedOut = true;
              return;
            }
            const rem = deadline - Date.now();
            if (rem <= 300) {
              timedOut = true;
              return;
            }
            const idx = nextIdx++;
            if (idx >= pairsToEval.length) return;

            const pair = pairsToEval[idx]!;
            const [newBody, oldBody] = await Promise.all([
              readCardBody(pair.newCard.path),
              readCardBody(pair.oldCard.path),
            ]);
            if (newBody === null || oldBody === null) continue;

            const newIsEp = isEpisodeSlicePath(pair.newCard.path);
            const oldIsEp = isEpisodeSlicePath(pair.oldCard.path);
            const alreadyLinked = pair.alreadyLinked;

            const questions: Record<string, DecisionQuestion> = {
              contradiction: buildRadarQuestion(promptSpec.contradiction),
              promote: buildRadarQuestion(promptSpec.promote),
            };
            // 仅两张持久专卡互相比对时才问 redundant 与 representation（merge 仅对持久专卡合法，专卡↔情景切片不误问）
            if (!newIsEp && !oldIsEp) {
              questions.redundant = buildRadarQuestion(promptSpec.redundant);
              questions.representation = buildRadarQuestion(promptSpec.representation);
            }
            if (!oldIsEp) {
              questions.obsolete = buildRadarQuestion(promptSpec.obsolete);
            }
            if (scope === "bedtime" && !alreadyLinked) {
              questions.link = buildRadarQuestion(promptSpec.link);
            }

            const input = sanitizeUnicode(
              [
                `当前日期：${targetDay}`,
                formatCardBlock("new_card", pair.newCard, newBody, opts.clock.timeZone),
                formatCardBlock("old_card", pair.oldCard, oldBody, opts.clock.timeZone),
              ].join("\n\n"),
            );

            try {
              const callRem = deadline - Date.now();
              if (callRem <= 250) {
                timedOut = true;
                return;
              }
              const res = await opts.decisionClient!.decide({
                purpose: "tidy",
                input,
                questions,
                signal: combineTimeoutSignal(opts.signal, Math.min(12_000, callRem)),
                trace: { slot: "decision" },
              });
              pairsEvaluated++;

              const finding = selectPairFindings({
                scope,
                newCard: pair.newCard,
                oldCard: pair.oldCard,
                alreadyLinked,
                answers: res.answers,
                thresholds: cfg.thresholds,
              });
              if (opts.collectDebug) {
                const repAns = res.answers.representation;
                const repChoice = repAns?.choice;
                const repProb =
                  repChoice && repAns?.probabilities
                    ? finiteOpt(repAns.probabilities[repChoice]) ?? finiteOpt(repAns?.confidence)
                    : finiteOpt(repAns?.confidence);
                debugPairs.push({
                  newCardPath: pair.newCard.path,
                  newCardTitle: pair.newCard.title,
                  oldCardPath: pair.oldCard.path,
                  oldCardTitle: pair.oldCard.title,
                  similarity: pair.similarity,
                  matchMethod,
                  alreadyLinked,
                  ...(res.answers.redundant?.noul !== undefined ? { redundant: res.answers.redundant.noul } : {}),
                  ...(res.answers.contradiction?.noul !== undefined
                    ? { contradiction: res.answers.contradiction.noul }
                    : {}),
                  ...(res.answers.obsolete?.noul !== undefined ? { obsolete: res.answers.obsolete.noul } : {}),
                  ...(res.answers.link?.noul !== undefined ? { link: res.answers.link.noul } : {}),
                  ...(res.answers.promote?.noul !== undefined ? { promote: res.answers.promote.noul } : {}),
                  ...(repChoice ? { representation: repChoice } : {}),
                  ...(repProb !== undefined ? { representationProb: repProb } : {}),
                  ...(finding ? { selectedFindingKind: finding.kind } : {}),
                });
              }
              if (finding) {
                findings.push(finding);
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (opts.signal?.aborted || deadline - Date.now() <= 0 || /timeout|abort/i.test(msg)) {
                timedOut = true;
              }
              const s = sanitizeLogError(err, opts.dataDir);
              (opts.logger ?? noopLogger).warn(
                "memory",
                "radar.pair_failed",
                "记忆体检雷达单对卡片评估失败，已跳过该对",
                {
                  code: s.code ?? s.name,
                  meta: { scope, error: s },
                },
              );
            }
          }
        };

        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      }
    }

    if (opts.signal?.aborted) {
      return {
        executed: true,
        scope,
        boardItemsChecked,
        pairsEvaluated,
        findings,
        renderedBlock: null,
        reflectGateHint: null,
        timedOut: true,
        error: "Aborted",
      };
    }

    if (scope === "weekly") {
      const localFindings = await collectWeeklyLocalFindings();
      findings.push(...localFindings);
    }

    findings.sort(compareFindings);
    const maxFindings = scope === "bedtime" ? cfg.maxFindingsDaily : cfg.maxFindingsWeekly;
    const includeOpen = opts.includeOpenBoardInBlock ?? scope === "weekly";
    const renderedBlock = renderMemoryRadarBlock(findings, {
      scope,
      includeOpenBoard: includeOpen,
      maxItems: maxFindings,
    });
    const reflectGateHint = buildReflectGateRadarHint(findings);

    return {
      executed: true,
      scope,
      boardItemsChecked,
      pairsEvaluated,
      findings,
      renderedBlock,
      reflectGateHint,
      ...(timedOut ? { timedOut: true } : {}),
      ...(opts.collectDebug
        ? {
            debug: {
              matchMethod,
              boardItems: debugBoardItems,
              pairs: debugPairs,
            },
          }
        : {}),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const s = sanitizeLogError(err, opts.dataDir);
    (opts.logger ?? noopLogger).warn(
      "memory",
      "radar.failed_skipped",
      "记忆体检雷达执行失败，已安全跳过",
      {
        code: s.code ?? s.name,
        meta: { scope, error: s },
      },
    );
    return {
      executed: false,
      skipReason: `error: ${msg}`,
      scope,
      boardItemsChecked: 0,
      pairsEvaluated: 0,
      findings: [],
      renderedBlock: null,
      reflectGateHint: null,
      error: msg,
    };
  }
}
