import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Database } from "bun:sqlite";
import YAML from "yaml";
import type { Clock } from "../core/clock.ts";
import { vagueWhen } from "../core/clock.ts";
import { DEFAULT_RECALL_CONFIG, mergeRecallConfig, type RecallConfig } from "../core/config.ts";
import { sanitizeUnicode, type DecisionClient, type DecisionQuestion } from "../core/decision.ts";
import type { EmbeddingClient } from "../core/embedding.ts";
import type { RerankerClient } from "../core/reranker.ts";
import { readPrompt, stripFrontmatter } from "../core/prompts.ts";
import { redactSecrets } from "../core/redact.ts";
import {
  SINGLE_CHUNK_MAX_CHARS,
  buildFocusedChunkExcerpt,
  pickBestChunkByKeywords,
  type CardChunk,
} from "./chunks.ts";
import {
  bestChunkMatch,
  ensureCardChunkEmbeddings,
  type EmbeddedCardChunk,
} from "./embeddings.ts";
import {
  effectiveWarmth,
  extractDirectMatchTitle,
  isCardContentValid,
} from "./frontmatter.ts";
import type { CardIndexRow, MemoryIndex } from "./index.ts";
import {
  fuseRankListsRrf,
  hasPastCallbackCue,
  loadAliasStopTokens,
  loadEntityDirectMatches,
  matchesTimeFilter,
  parseStructuredTimeFilter,
  type EntityDirectMatch,
  type RrfFusedItem,
  type RrfRankList,
  type StructuredTimeFilter,
} from "./recall_query.ts";
import {
  collectVerbatimCandidates,
  VERBATIM_PATH_PREFIX,
  type RecalledVerbatim,
  type VerbatimCandidate,
} from "./verbatim.ts";
import {
  collectSessionSeenLessons,
  computeLessonSituationKey,
  computeLessonUnreadBackoffSet,
  computeSituationTimeSlot,
  normalizeLessonPath,
  normalizeSituationActivities,
} from "./lesson_lifecycle.ts";
import {
  LESSON_MOOD_VALUES,
  LESSON_SITUATION_VALUES,
  isBlockedByHardFactManualSlots,
  matchLessonSituationTriggers,
  normalizeLessonActivity,
  parseStoredSituationTriggers,
  triggersUseMood,
  triggersUseSituation,
  type DetectedSituationStates,
  type LessonMood,
  type LessonSituation,
  type LessonSituationTriggers,
  type RecallSituationContext,
} from "./lesson_slots.ts";

export type {
  DetectedSituationStates,
  EmbeddingClient,
  EntityDirectMatch,
  LessonMood,
  LessonSituation,
  RecallSituationContext,
  RecalledVerbatim,
  RerankerClient,
  RrfFusedItem,
  RrfRankList,
  StructuredTimeFilter,
  VerbatimCandidate,
};
export { fuseRankListsRrf, hasPastCallbackCue, loadEntityDirectMatches, parseStructuredTimeFilter };

export type RecallTrack =
  | "entity_direct"
  | "same_activity"
  | "cross_vector"
  | "daily_recent"
  | "linked_hop"
  | "cold_direct"
  | "verbatim_event"
  | "lesson_hint"
  | "lesson_pin";

export interface RecallTurnContext {
  role: "user" | "assistant";
  content: string;
}

export interface RecalledCard {
  path: string;
  title: string;
  space: string;
  kind: string;
  track: RecallTrack;
  semScore: number;
  kwScore: number;
  rerankScore?: number | null;
  finalScore: number;
  updatedAt: number;
  excerpt: string;
}

export interface RecalledLessonPin extends RecalledCard {
  track: "lesson_pin";
  /** 已脱敏与上限裁剪的经验卡正文，供 DirectEngine 合并渲染至 Segment 2 `<pinned_lesson>` 并落盘 `kind="lesson_pin"` */
  body: string;
}

export interface RecallResult {
  skipped: boolean;
  items: RecalledCard[];
  /** 两段式 `hint_only` / `hybrid` 模式下以 `<lesson_hints>` 递送的经验索引（同存于 items 中且 track = "lesson_hint"） */
  lessonHints?: RecalledCard[];
  /** `hybrid` 模式下高置信静默固化进 Segment 2 的经验卡（同存于 items 中且 track = "lesson_pin"） */
  lessonPins?: RecalledLessonPin[];
  /** 当轮 Decision 门控高置信判出的情绪/互动局面枚举（供评测与留痕，绝不进前台对话上下文与习惯画像） */
  detectedSituationStates?: DetectedSituationStates;
  /** 经 Decision 精排通过的历史原话证据切片（无裁判或超时时恒为空） */
  verbatimItems?: RecalledVerbatim[];
  renderedBlock: string | null;
  /** 决策门控输出的 needs_memory 概率（未使用门控时为 null） */
  gateScore?: number | null;
  /** 是否因决策/精排模型超时或异常触发降级（decision 超时不退回 FTS5/规则塞卡，改为轻提醒） */
  timedOut?: boolean;
  /** 本轮是否实际执行了决策门控与精排 */
  usedDecisionGate?: boolean;
  /** 本轮双链 1 跳扩展的跳数（0 或 1） */
  hopCount?: number;
  /** 本轮双链扩展的终止原因（供评测与观测） */
  hopStoppedReason?: string;
  /** 证据充分性早停得分（0..1，未触发早停检查时为 null） */
  sufficiencyScore?: number | null;
  /** 是否因命中明确过去回指线索而兜底放行低分 needs_memory 门控 */
  callbackBypassedGate?: boolean;
  /** 本轮是否命中结构化时间过滤及是否发生空窗回落全集 */
  timeFilterApplied?: { startDay: string; endDay: string; fallbackToFull: boolean } | null;
}

const CONTINUE_TRIGGERS = /(接着讲|继续讲|接着说|继续|后来呢|然后呢|再讲一遍|刚才说的)/;
const FILLER_EXACT = new Set([
  "嗯",
  "嗯嗯",
  "哦",
  "噢",
  "好",
  "好的",
  "好呀",
  "好哒",
  "哈哈",
  "哈哈哈",
  "哈哈哈哈",
  "行",
  "行吧",
  "收到",
  "知道了",
  "晚安",
  "早安",
  "ok",
  "okay",
  "k",
]);

/** 决策门控超时/异常时注入主模型的轻提醒（不回退 FTS5/规则硬塞卡片，由主模型按需自行翻查记忆） */
export const DECISION_TIMEOUT_RECALL_NOTICE =
  "<recall_notice>本轮自动记忆联想暂未就绪；仅当话题明确涉及过往约定、原话或旧事细节时，按需用 grep/read 翻看，日常闲聊直接自然接话即可。</recall_notice>";

export interface RecallGateQuestionSpec {
  instructions: string;
  criteria?: Record<string, string>;
}

export interface RecallGatePromptSpec {
  needsMemory: RecallGateQuestionSpec;
  cardRelevance: RecallGateQuestionSpec;
  lessonRelevance: RecallGateQuestionSpec;
  eventRelevance: RecallGateQuestionSpec;
  evidenceSufficient: RecallGateQuestionSpec;
  hopNeighborRelevance: RecallGateQuestionSpec;
  moods: Record<LessonMood, RecallGateQuestionSpec>;
  situations: Record<LessonSituation, RecallGateQuestionSpec>;
}

/** 门控枚举态判定高置信门槛（宁漏勿误，守住 §3.3 精确率 ≥ 0.9 目标） */
export const LESSON_SLOT_CONFIDENCE_THRESHOLD = 0.7;

const DEFAULT_GATE_NEEDS_MEMORY: RecallGateQuestionSpec = {
  instructions:
    "根据 `<conversation>` 中的对话窗口与 `<resident_context>` 常驻记忆，判断最后一条 `user` 消息是否需要额外翻查历史记忆卡片才能自然接好。",
  criteria: {
    true_description:
      "最后一条 `user` 消息明确回指过去的具体事件、原话、约定、人或故事细节；或正在续接需要历史细节支撑的长期线索/共同活动；或当下话题明显需要常驻记忆之外的背景故事支撑，单靠 `<conversation>` 与 `<resident_context>` 无法补全关键细节。",
    false_description:
      "仅凭当前 `<conversation>` 与 `<resident_context>`（称呼、近期状态、未完挂念）就足以自然接话；或只是当下闲聊、情绪宣泄、客套寒暄、简短回应、纯即时操作或全新话题，此时硬翻旧账反而出戏。绝对不要因为 `<lesson_situation>` 中出现的时段、活动、感知状态或情绪状态而抬升 `needs_memory`（经验卡由独立通道处理）。",
  },
};

const DEFAULT_GATE_CARD_RELEVANCE: RecallGateQuestionSpec = {
  instructions:
    "结合 `<resident_context>` 与 `<conversation>`（忽略 `<lesson_situation>`），判断普通历史记忆候选卡片 `{{card_id}}`（来自 `<memory_catalog>` 或 `<candidates>`）是否能提供常驻记忆之外的实质历史细节、原话或故事进度支撑，值得在此刻自然想起。",
  criteria: {
    true_description:
      "卡片 `{{card_id}}` 的主题、经历、原话或触发条件（`when_to_recall`）直接回应最后一条 `user` 消息的回指、续接当前讨论的线索，或为当下话题补充常驻记忆里没有的关键背景（若卡片标有 `[冷记忆]`，仅当对话明确点名或直接追问此事时才判为 true）。",
    false_description:
      "卡片 `{{card_id}}` 的信息已被 `<resident_context>` 充分覆盖；或只是与对话出现偶然的字面撞词、泛泛话题沾边；或属于无关旧事（尤其是标有 `[冷记忆]` 但对话并未点名或追问此事），强行带入会让回复显得刻意翻旧账。",
  },
};

const DEFAULT_GATE_LESSON_RELEVANCE: RecallGateQuestionSpec = {
  instructions:
    "结合 `<lesson_situation>`（当前客观时段、活动与感知情境）、`<conversation>` 与 `<resident_context>`，判断经验卡片 `{{card_id}}`（来自 `<lesson_candidates>` 或 `<memory_catalog>`）的触发条件（`when_to_recall` 与槽位）是否在此时此刻明确成立，且对本轮回应方式有直接修正价值。",
  criteria: {
    true_description:
      "`<lesson_situation>` 中的活动/时段/感知，或 `<conversation>` 中最后一条 `user` 消息表现出的话题、情绪与互动状态，清晰命中卡片 `{{card_id}}` 的 `when_to_recall`（及已填槽位），带上这条经验会让本轮回应分寸有明显改善。",
    false_description:
      "当前情境与对话并未清晰命中卡片 `{{card_id}}` 的触发条件；或仅靠宽泛时段/字面偶现词擦边；或卡片标注的特定活动/前提此刻并不成立，带入只会分散注意力或显得刻意。",
  },
};

const DEFAULT_GATE_MOODS: Record<LessonMood, RecallGateQuestionSpec> = {
  low: {
    instructions:
      "只根据 `<conversation>` 中最后一条 `user` 消息（结合紧邻上文），判断对方此刻是否明确处于低落、难过、委屈或失落情绪中（宁漏勿误）。",
    criteria: {
      true_description:
        "最后一条 `user` 消息清晰流露出低落、难过、委屈、伤心、失落、提不起劲、自我怀疑或沮丧感。",
      false_description:
        "只是平淡陈述日常、开玩笑自嘲、表达困倦/身体不适（属于 tired/unwell），或指向外部生气/烦躁（irritated）或未来担忧（anxious），没有明确低落证据时一律判 false。",
    },
  },
  irritated: {
    instructions:
      "只根据 `<conversation>` 中最后一条 `user` 消息（结合紧邻上文），判断对方此刻是否明确处于针对外部人/事的烦躁、生气或窝火情绪中（宁漏勿误）。",
    criteria: {
      true_description:
        "最后一条 `user` 消息清晰表现出对第三方（同事、甲方、路人、突发破事、卡顿软件等）的不耐烦、烦躁、生气、抓狂或气愤。",
      false_description:
        "不满直接冲着 Psyber 来的（属于 conflict 而非 irritated）；或只是平静吐槽、客观描述麻烦、悲伤低落或玩笑式抱怨，一律判 false。",
    },
  },
  anxious: {
    instructions:
      "只根据 `<conversation>` 中最后一条 `user` 消息（结合紧邻上文），判断对方此刻是否明确处于对某件事的焦虑、紧张、担心或忐忑状态中（宁漏勿误）。",
    criteria: {
      true_description:
        "最后一条 `user` 消息明确表达对即将发生或尚未落定之事的焦虑、紧张、害怕搞砸、心慌或睡不着的担心。",
      false_description:
        "只是冷静规划任务、普通询问方案、事后抱怨/难过，或轻描淡写说有点忙，没有明确紧张/担心情绪时一律判 false。",
    },
  },
  tired: {
    instructions:
      "只根据 `<conversation>` 中最后一条 `user` 消息（结合紧邻上文），判断对方此刻是否明确说自己累、困、疲惫或精力耗尽（宁漏勿误）。",
    criteria: {
      true_description:
        "最后一条 `user` 消息明确表达身体或精神很累、困得睁不开眼、精力掏空、加班/连轴转后累瘫等疲惫状态。",
      false_description:
        "只是礼貌道别说“我去睡了/晚安/先忙了”（未诉说疲惫，属于 leaving）；或是在说生病发烧疼痛（属于 unwell）；或未表达累/困，一律判 false。",
    },
  },
  unwell: {
    instructions:
      "只根据 `<conversation>` 中最后一条 `user` 消息（结合紧邻上文），判断对方此刻是否明确处于生病、疼痛或身体不适状态中（宁漏勿误）。",
    criteria: {
      true_description:
        "最后一条 `user` 消息明确提到自己此刻发烧、感冒、咳嗽、头疼、胃疼、肚子疼、经痛、受伤、过敏、头晕恶心等具体身体不适或病痛。",
      false_description:
        "只是说困、累、没精神（无具体病痛，属于 tired）；或聊别人病情、回忆旧病、比喻性说“头大/心累”，一律判 false。",
    },
  },
};

const DEFAULT_GATE_SITUATIONS: Record<LessonSituation, RecallGateQuestionSpec> = {
  conflict: {
    instructions:
      "只根据 `<conversation>` 中最后一条 `user` 消息与紧邻上文，判断双方此刻是否明确处于针对 Psyber 本人的分歧、争论或不满冲突局面中（宁漏勿误）。",
    criteria: {
      true_description:
        "最后一条 `user` 消息明确表达对 Psyber 刚才的回复、态度、做法或观点的不满、反驳、质疑、受伤或争论。",
      false_description:
        "对方是在骂第三方/吐槽生活（生气对象不是 Psyber，属于 irritated/venting）；或是轻松打趣、友好讨论并无摩擦或不满，一律判 false。",
    },
  },
  venting: {
    instructions:
      "只根据 `<conversation>` 中最后一条 `user` 消息与紧邻上文，判断对方此刻是否明确在具体吐槽倾诉、发泄情绪（希望被听见和共情，而非求行动方案，宁漏勿误）。",
    criteria: {
      true_description:
        "最后一条 `user` 消息在倾诉具体的糟心事、发牢骚、倒苦水或吐槽某人某事，重点是宣泄感受与求理解，并未开口询问“怎么办/给个建议”。",
      false_description:
        "明确在问办法、求建议、让帮忙选方案或排查问题（属于 seeking_help 而非 venting）；或只是简短报备近况、闲聊或冲着 Psyber 吵架（conflict），一律判 false。",
    },
  },
  seeking_help: {
    instructions:
      "只根据 `<conversation>` 中最后一条 `user` 消息与紧邻上文，判断对方此刻是否明确在向 Psyber 求建议、求方案、求帮忙拿主意或解决具体问题（宁漏勿误）。",
    criteria: {
      true_description:
        "最后一条 `user` 消息明确提出求助、咨询意见、请求出主意、比选方案或帮忙分析解决某个问题。",
      false_description:
        "只是发泄吐槽、反问修辞（如“怎么会有这种人啊？”并非真的求方案，属于 venting）；或纯聊看法、闲聊、随口分享进展未要求建议，一律判 false。",
    },
  },
  sharing_news: {
    instructions:
      "只根据 `<conversation>` 中最后一条 `user` 消息与紧邻上文，判断对方此刻是否明确在主动分享好消息、个人成就、开心事或刚遇到的新鲜趣事（宁漏勿误）。",
    criteria: {
      true_description:
        "最后一条 `user` 消息明显带着分享欲、兴奋或喜悦，主动告知一个好消息、小成就、意外惊喜或有趣的新发现。",
      false_description:
        "只是平淡日常流水账（如“刚吃完饭”、“到家了”）、吐槽坏消息、求建议或附和回应，一律判 false。",
    },
  },
  leaving: {
    instructions:
      "只根据 `<conversation>` 中最后一条 `user` 消息与紧邻上文，判断对方此刻是否明确表示马上要结束这段对话、去忙别的事、出门或去睡觉了（宁漏勿误）。",
    criteria: {
      true_description:
        "最后一条 `user` 消息明确发出告别或暂离信号（如“我先去忙了”、“晚安，睡啦”、“开会去了回头聊”、“先下了”）。",
      false_description:
        "只是说自己累、困、忙了一天但还在继续聊（无要走的意思，属于 tired）；或提到等会儿可能要忙但此刻仍在展开话题，一律判 false。",
    },
  },
};

const DEFAULT_GATE_EVENT_RELEVANCE: RecallGateQuestionSpec = {
  instructions:
    "结合 `<resident_context>` 与 `<conversation>`，判断历史原话切片 `{{event_id}}`（来自 `<verbatim_candidates>`）是否补充了常驻记忆或记忆卡片摘要（若本轮同时提供）里可能遗漏的原话归属（谁提议、谁说的、谁做的）或具体细节，值得在此刻自然参考。",
  criteria: {
    true_description:
      "历史原话切片 `{{event_id}}` 直接回应最后一条 `user` 消息的回指、追问或归责，补充了 `<resident_context>` 与当前已提供候选记忆卡（若有）里没有写清的关键原话、归属（谁说的、谁挑的、谁答应的）或具体事实细节，能明显帮上当下回应或避免记岔。",
    false_description:
      "历史原话切片 `{{event_id}}` 与当前话题只是偶然字面撞词；或所含事实已被 `<conversation>` 或 `<resident_context>` 充分覆盖；或涉及个人伤痛、健康、财务、亲密关系等高敏隐私且最后一条 `user` 消息并未主动提及或追问此事（一律判 false，严禁在轻松闲聊中突兀翻出旧伤痛或私密原话）。",
  },
};

function escapePromptXml(text: string): string {
  return text.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const DEFAULT_GATE_EVIDENCE_SUFFICIENT: RecallGateQuestionSpec = {
  instructions:
    "结合 `<resident_context>`、`<conversation>` 与首跳已选中的 `<selected_evidence>`，判断现有记忆信息是否已经足以自然且准确地接住最后一条 `user` 消息，无需再顺着双链展开更多关联卡片。",
  criteria: {
    true_description:
      "`<selected_evidence>` 与 `<resident_context>` 已完整覆盖最后一条 `user` 消息回指的事件、人物、原话或线索进度，没有明显缺漏的关键背景，继续补充关联卡片只会增加冗余或喧宾夺主。",
    false_description:
      "`<selected_evidence>` 只给出了线索入口、概述或片段（例如提到了某张专卡、原话、故事或前因但缺少具体内容），或者还缺少回应最后一条 `user` 消息所需的关键细节，顺着双链再翻 1 跳有明显补全价值。",
  },
};

const DEFAULT_GATE_HOP_NEIGHBOR_RELEVANCE: RecallGateQuestionSpec = {
  instructions:
    "结合 `<resident_context>`、`<conversation>` 与首跳已选中的 `<selected_evidence>`，判断经由双链找到的邻接卡片 `{{card_id}}`（来自 `<linked_neighbors>`）是否能补上 `<selected_evidence>` 中缺失的关键细节、原话、前因后果或长期线索，值得追加进本轮参考。",
  criteria: {
    true_description:
      "邻接卡片 `{{card_id}}` 提供了 `<selected_evidence>` 与 `<resident_context>` 里没有的具体细节、逐字原话、故事/项目进展或直接相关的前因教训，能明显帮上最后一条 `user` 消息的回应。",
    false_description:
      "邻接卡片 `{{card_id}}` 的内容与 `<selected_evidence>` 重复、已被 `<resident_context>` 覆盖，或只是因为人物/主题泛泛相连而与当下这句对话无关，强行追加会显得扯远或翻旧账。",
  },
};

/**
 * 读取常驻核心记忆的精简摘要（供 decision 门控理解双方称呼/外号/未完挂念/近期状态，
 * 并避免对已常驻内容重复翻卡）。总预算约 1500 字，缺文件静默跳过。
 */
async function loadResidentContextForGate(memoryDir: string): Promise<string | null> {
  const specs: Array<{ rel: string; label: string; maxChars: number }> = [
    { rel: "core/open.md", label: "未完挂念与想做的事", maxChars: 800 },
    { rel: "core/state.md", label: "近期状态", maxChars: 400 },
    { rel: "core/user.md", label: "对方档案", maxChars: 350 },
    { rel: "core/self.md", label: "自我档案", maxChars: 220 },
    { rel: "core/glossary.md", label: "专属暗语", maxChars: 220 },
  ];
  const parts: string[] = [];
  for (const sp of specs) {
    try {
      const raw = await fs.readFile(path.join(memoryDir, sp.rel), "utf8");
      const body = stripFrontmatter(raw).trim();
      if (body) {
        parts.push(`[${sp.label}]\n${clipForGate(body, sp.maxChars)}`);
      }
    } catch {
      // 文件不存在时跳过
    }
  }
  return parts.length > 0 ? `<resident_context>\n${parts.join("\n\n")}\n</resident_context>` : null;
}

export function isBlankTurn(query: string): boolean {
  if (CONTINUE_TRIGGERS.test(query) || hasPastCallbackCue(query)) return false;
  const cleaned = query
    .replace(/[\p{P}\p{S}\s]+/gu, "")
    .trim()
    .toLowerCase();
  if (!cleaned) return true;
  return cleaned.length <= 4 && FILLER_EXACT.has(cleaned);
}

function loadActivityTriggers(
  yamlText: string,
): Array<{ slug: string; triggers: string[] }> {
  try {
    const parsed = YAML.parse(yamlText) as { spaces?: Record<string, { triggers?: string[] }> };
    if (!parsed?.spaces || typeof parsed.spaces !== "object") return [];
    const list: Array<{ slug: string; triggers: string[] }> = [];
    for (const [slug, cfg] of Object.entries(parsed.spaces)) {
      if (Array.isArray(cfg?.triggers) && cfg.triggers.length > 0) {
        list.push({ slug, triggers: cfg.triggers.map(String) });
      }
    }
    return list;
  } catch {
    return [];
  }
}

function truncateToBudget(body: string, maxChars: number): string {
  if (body.length <= maxChars) return body;
  const ellipsis = "…（正文略，如需细节可 read 全文）";
  const keep = Math.max(40, maxChars - ellipsis.length);
  return body.slice(0, keep) + ellipsis;
}

function clipForGate(text: string, maxChars: number): string {
  const s = text.trim();
  if (s.length <= maxChars) return sanitizeUnicode(s);
  return sanitizeUnicode(s.slice(0, Math.max(20, maxChars - 1)) + "…");
}

function parseQuestionSection(
  rawSection: string | undefined,
  fallback: RecallGateQuestionSpec,
): RecallGateQuestionSpec {
  const section = rawSection?.trim();
  if (!section) return fallback;

  // 支持可选的 `## true` / `## false` 双边判据子节（向后兼容不含子节的旧版单段指令）
  // 使用 /m 行锚定而不吞掉后续换行，避免连续空标题或文末空标题漏匹配
  const subHeadingRe = /^##\s+(true|false)[ \t]*\r?$/gim;
  const matches: Array<{ key: "true" | "false"; start: number; contentStart: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = subHeadingRe.exec(section)) !== null) {
    matches.push({
      key: m[1].toLowerCase() as "true" | "false",
      start: m.index,
      contentStart: m.index + m[0].length,
    });
  }

  if (matches.length === 0) {
    return { instructions: section };
  }

  const instructions = section.slice(0, matches[0].start).trim() || fallback.instructions;
  const criteria: Record<string, string> = {};
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].start : section.length;
    const text = section.slice(cur.contentStart, nextStart).trim();
    if (!text) continue;
    criteria[cur.key === "true" ? "true_description" : "false_description"] = text;
  }

  return Object.keys(criteria).length > 0 ? { instructions, criteria } : { instructions };
}

export function parseRecallGatePrompt(body: string): RecallGatePromptSpec {
  const topHeadingRe =
    /^#\s+(needs_memory|card_relevance|lesson_relevance|event_relevance|evidence_sufficient|hop_neighbor_relevance|mood_[a-z_]+|situation_[a-z_]+)[ \t]*\r?$/gm;
  const sections = new Map<string, string>();
  const matches: Array<{ name: string; start: number; contentStart: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = topHeadingRe.exec(body)) !== null) {
    matches.push({ name: m[1], start: m.index, contentStart: m.index + m[0].length });
  }
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].start : body.length;
    sections.set(cur.name, body.slice(cur.contentStart, nextStart));
  }

  const moods = {} as Record<LessonMood, RecallGateQuestionSpec>;
  for (const id of LESSON_MOOD_VALUES) {
    moods[id] = parseQuestionSection(sections.get(`mood_${id}`), DEFAULT_GATE_MOODS[id]);
  }
  const situations = {} as Record<LessonSituation, RecallGateQuestionSpec>;
  for (const id of LESSON_SITUATION_VALUES) {
    situations[id] = parseQuestionSection(
      sections.get(`situation_${id}`),
      DEFAULT_GATE_SITUATIONS[id],
    );
  }

  return {
    needsMemory: parseQuestionSection(sections.get("needs_memory"), DEFAULT_GATE_NEEDS_MEMORY),
    cardRelevance: parseQuestionSection(sections.get("card_relevance"), DEFAULT_GATE_CARD_RELEVANCE),
    lessonRelevance: parseQuestionSection(
      sections.get("lesson_relevance"),
      DEFAULT_GATE_LESSON_RELEVANCE,
    ),
    eventRelevance: parseQuestionSection(sections.get("event_relevance"), DEFAULT_GATE_EVENT_RELEVANCE),
    evidenceSufficient: parseQuestionSection(
      sections.get("evidence_sufficient"),
      DEFAULT_GATE_EVIDENCE_SUFFICIENT,
    ),
    hopNeighborRelevance: parseQuestionSection(
      sections.get("hop_neighbor_relevance"),
      DEFAULT_GATE_HOP_NEIGHBOR_RELEVANCE,
    ),
    moods,
    situations,
  };
}

function buildNoulQuestion(spec: RecallGateQuestionSpec, itemId?: string): DecisionQuestion {
  const render = (s: string) =>
    itemId ? s.replaceAll("{{card_id}}", itemId).replaceAll("{{event_id}}", itemId) : s;
  const q: DecisionQuestion = {
    type: "noul",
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

/** 为当轮 Decision 并行追加情绪与互动局面枚举判定题（零额外往返；评测与线上共用单一实现） */
export function buildMoodSituationQuestions(
  promptInst: RecallGatePromptSpec,
  opts: {
    includeMoods?: boolean;
    includeSituations?: boolean;
    enabledMoods?: ReadonlySet<LessonMood>;
    enabledSituations?: ReadonlySet<LessonSituation>;
  } = {},
): Record<string, DecisionQuestion> {
  const questions: Record<string, DecisionQuestion> = {};
  if (opts.includeMoods !== false) {
    for (const id of LESSON_MOOD_VALUES) {
      if (opts.enabledMoods && !opts.enabledMoods.has(id)) continue;
      questions[`mood_${id}`] = buildNoulQuestion(promptInst.moods[id]);
    }
  }
  if (opts.includeSituations !== false) {
    for (const id of LESSON_SITUATION_VALUES) {
      if (opts.enabledSituations && !opts.enabledSituations.has(id)) continue;
      questions[`situation_${id}`] = buildNoulQuestion(promptInst.situations[id]);
    }
  }
  return questions;
}

/** 从 Decision 响应中按高置信门槛提取当轮枚举态（宁漏勿误，评测与线上共用） */
export function extractDetectedSituationStates(
  answers: Record<string, { noul?: number } | undefined>,
  opts?: {
    threshold?: number;
    enabledMoods?: ReadonlySet<LessonMood>;
    enabledSituations?: ReadonlySet<LessonSituation>;
  },
): DetectedSituationStates {
  const th = opts?.threshold ?? LESSON_SLOT_CONFIDENCE_THRESHOLD;
  const mood: LessonMood[] = [];
  for (const id of LESSON_MOOD_VALUES) {
    if (opts?.enabledMoods && !opts.enabledMoods.has(id)) continue;
    const score = answers[`mood_${id}`]?.noul ?? 0;
    if (score >= th) mood.push(id);
  }
  const situation: LessonSituation[] = [];
  for (const id of LESSON_SITUATION_VALUES) {
    if (opts?.enabledSituations && !opts.enabledSituations.has(id)) continue;
    const score = answers[`situation_${id}`]?.noul ?? 0;
    if (score >= th) situation.push(id);
  }
  return { mood, situation };
}

export async function loadRecallGateInstructions(promptsDir?: string): Promise<RecallGatePromptSpec> {
  const defaults: RecallGatePromptSpec = {
    needsMemory: DEFAULT_GATE_NEEDS_MEMORY,
    cardRelevance: DEFAULT_GATE_CARD_RELEVANCE,
    lessonRelevance: DEFAULT_GATE_LESSON_RELEVANCE,
    eventRelevance: DEFAULT_GATE_EVENT_RELEVANCE,
    evidenceSufficient: DEFAULT_GATE_EVIDENCE_SUFFICIENT,
    hopNeighborRelevance: DEFAULT_GATE_HOP_NEIGHBOR_RELEVANCE,
    moods: DEFAULT_GATE_MOODS,
    situations: DEFAULT_GATE_SITUATIONS,
  };
  if (!promptsDir) return defaults;
  try {
    const loaded = await readPrompt(promptsDir, "recall-gate.md");
    return parseRecallGatePrompt(loaded.body);
  } catch {
    return defaults;
  }
}

interface CandidateEntry {
  row: CardIndexRow;
  track: RecallTrack;
  semScore: number;
  kwScore: number;
  rerankScore: number | null;
  finalScore: number;
  /** 是否属于冷记忆（warmth: cold / 历史 faded,resolved,archived / 超 90 天软降温 episodes） */
  isCold?: boolean;
  /** 本轮用户发言是否直接点名了卡片核心标题 */
  directTitleHit?: boolean;
  /** 长卡命中的最相关片段（供精排与聚焦注入复用） */
  matchedChunk?: CardChunk | null;
  /** `lessons/` 严格手写槽位命中（Spec 14 §5.2，满足同字段 OR / 跨字段 AND） */
  manualSlotMatched?: boolean;
  /** `lessons/` 显式活跃活动命中（供 hybrid `lesson_pin` 资格判定） */
  explicitActivityMatched?: boolean;
  /** `lessons/` 是否由当前 `<situation>`（手写槽位 / 自动标签 / 显式活动）触发 */
  situationTriggered?: boolean;
}

const LESSON_PIN_MAX_CHARS = 1500;
const MAX_LESSON_PINS = 2;
const MAX_LESSON_DECISION_POOL = 12;

function renderLessonSituationBlock(sit: RecallSituationContext): string {
  const lines: string[] = [`时间：${escapePromptXml(sit.timeLabel)}`];
  if (sit.activities.length > 0) {
    lines.push(`当前活动：${escapePromptXml(sit.activities.join("、"))}`);
  }
  if (sit.perceptionSummary) {
    lines.push(`感知快照：${escapePromptXml(clipForGate(sit.perceptionSummary, 160))}`);
  } else if (sit.perceptionTags && sit.perceptionTags.length > 0) {
    lines.push(`感知标签：${escapePromptXml(sit.perceptionTags.join(", "))}`);
  }
  return `<lesson_situation note="仅用于评估 <lesson_candidates> 经验卡，不影响 needs_memory 与普通历史记忆判断">\n${lines.join("\n")}\n</lesson_situation>`;
}

function defaultSituationTimeLabel(
  timeSlot: RecallSituationContext["timeSlot"],
  dayType: RecallSituationContext["dayType"],
): string {
  const slotZh =
    timeSlot === "late_night"
      ? "深夜"
      : timeSlot === "morning"
        ? "上午"
        : timeSlot === "afternoon"
          ? "下午"
          : "晚间";
  return `${slotZh} · ${dayType === "workday" ? "工作日" : "休息日"}`;
}

function inferFallbackDayType(epochMs: number, timeZone: string): "workday" | "offday" {
  try {
    const wd = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" }).format(
      new Date(epochMs),
    );
    return wd === "Sat" || wd === "Sun" ? "offday" : "workday";
  } catch {
    const d = new Date(epochMs).getUTCDay();
    return d === 0 || d === 6 ? "offday" : "workday";
  }
}

function sanitizePinnedLessonBody(rawBody: string): string {
  const redacted = redactSecrets(rawBody).text.trim();
  const capped =
    redacted.length <= LESSON_PIN_MAX_CHARS
      ? redacted
      : `${redacted.slice(0, LESSON_PIN_MAX_CHARS - 20)}…（全文略，如需细则可 read）`;
  // 防止卡片正文内偶现 </pinned_lesson> 破坏包裹结构
  return capped.replace(/<\/?pinned_lesson\b[^>]*>/gi, (m) => escapePromptXml(m));
}

function parseSituationStatesJson(raw: string | null | undefined): DetectedSituationStates | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const moodSet = new Set<string>(LESSON_MOOD_VALUES);
    const sitSet = new Set<string>(LESSON_SITUATION_VALUES);
    const mood = Array.isArray(obj.mood)
      ? obj.mood.filter((v): v is LessonMood => typeof v === "string" && moodSet.has(v))
      : [];
    const situation = Array.isArray(obj.situation)
      ? obj.situation.filter((v): v is LessonSituation => typeof v === "string" && sitSet.has(v))
      : [];
    if (mood.length === 0 && situation.length === 0) return null;
    return { mood, situation };
  } catch {
    return null;
  }
}

/**
 * 召回管线（查询窗口 + 宽召回候选池 + 可选单次 Decision 门控精排）：
 * 1) 空档短路检测（纯语气词/空白直接跳过）；
 * 2) 拼装查询窗口（当前一句 + 最近 N 条上下文），宽召回线索触发词 + Embedding/FTS5 + 近 72h episodes 候选池；
 * 3) 若开启 recall.gate.enabled 且配置了 decisionClient，以单次并行决策判定整轮 needs_memory 与各候选卡相关性；
 *    未开启/未配置时走现行规则 + FTS 分数门槛；已启用门控但决策超时/报错时不回退 FTS5 胡塞（显式 activityHint 活动卡除外），改注入一句轻提醒交由主模型自决；
 * 4) 按字符预算截断并写入 recall_traces（含 rerank_score）。
 */
export async function recallMemories(opts: {
  db: Database;
  dataDir: string;
  index: MemoryIndex;
  clock: Clock;
  sessionId: string;
  turnId: string;
  query: string;
  recentTurns?: RecallTurnContext[];
  activityHint?: string;
  /** 当前活跃活动列表（用于计算 lessons/ 未读退避的 situationKey，不覆盖 activityHint 路由优先级） */
  activities?: string[];
  /** 当前客观情境上下文（Spec 14 §5.1：严格隔离仅用于 lessons/ 召回，绝不抬升普通记忆 needs_memory） */
  situation?: RecallSituationContext;
  /** 显式活跃活动列表（如伴看 cinema/cowatch，用于 hybrid lesson_pin 判定；缺省自动取 activityHint） */
  explicitActivities?: string[];
  /** 强制触发当轮 mood/situation 门控判定（离线评测用；线上按是否存在相关经验卡按需开启） */
  detectSituationStates?: boolean;
  /** 可选：仅启用通过 §3.3 门控准确率验收的情绪枚举取值（缺省全部启用） */
  enabledLessonMoods?: ReadonlySet<LessonMood>;
  /** 可选：仅启用通过 §3.3 门控准确率验收的互动局面枚举取值（缺省全部启用） */
  enabledLessonSituations?: ReadonlySet<LessonSituation>;
  embedding?: EmbeddingClient;
  reranker?: RerankerClient;
  decisionClient?: DecisionClient;
  promptsDir?: string;
  charBudget?: number;
  recallConfig?: Partial<RecallConfig>;
}): Promise<RecallResult> {
  const { db, dataDir, index, clock, sessionId, turnId, query } = opts;
  const nowMs = clock.now();
  const cfg = mergeRecallConfig(opts.recallConfig);
  const clampTimeout = (raw: number | undefined, fallback: number): number =>
    Math.max(100, Math.min(60_000, typeof raw === "number" && Number.isFinite(raw) ? raw : fallback));
  const budget = opts.charBudget ?? cfg.charBudget;
  const dedupWindowMs = cfg.dedupWindowMin * 60_000;
  const recentDailyWindowMs = cfg.recentDailyWindowHours * 3_600_000;
  const embedTimeoutMs = clampTimeout(cfg.embedTimeoutMs, 2500);
  const gateEnabled = Boolean(cfg.gate?.enabled && opts.decisionClient);
  const embeddingActive = Boolean(opts.embedding && opts.embedding.isConfigured?.() !== false);
  const rerankerActive = Boolean(opts.reranker && opts.reranker.isConfigured?.() !== false);
  const gateThreshold = cfg.gate?.threshold ?? 0.35;
  const rerankThreshold = cfg.rerank?.threshold ?? 0.3;
  const decisionTimeoutMs = clampTimeout(cfg.decisionTimeoutMs, 3000);
  const rerankTimeoutMs = clampTimeout(cfg.rerankTimeoutMs, decisionTimeoutMs);
  const queryWindowTurns = cfg.queryWindowTurns ?? 4;
  const candidatePoolLimit = cfg.candidatePool ?? 15;
  const catalogScanMaxCards = cfg.catalogScanMaxCards ?? 250;
  const ftsMinScore = cfg.ftsMinScore ?? 0.25;
  const fallbackMinSemScore = cfg.embedMinScore ?? 0.35;
  const sensitiveCfg = cfg.sensitive ?? DEFAULT_RECALL_CONFIG.sensitive!;
  const sensitiveAllowExternalEmbedding = sensitiveCfg.allowExternalEmbedding === true;
  const sensitiveRerankThreshold = Math.max(rerankThreshold, sensitiveCfg.rerankThreshold ?? 0.55);
  const sensitiveFtsMinScore = Math.max(ftsMinScore, sensitiveCfg.ftsMinScore ?? 0.45);
  const coldCfg = cfg.cold ?? DEFAULT_RECALL_CONFIG.cold!;
  const coldEmbedMinScore = Math.max(fallbackMinSemScore, coldCfg.embedMinScore ?? 0.52);
  const coldFtsMinScore = Math.max(ftsMinScore, coldCfg.ftsMinScore ?? 0.48);
  const coldRerankThreshold = Math.max(rerankThreshold, coldCfg.rerankThreshold ?? 0.5);
  const coldDirectTitleRerankThreshold = Math.max(rerankThreshold, 0.42);
  const coldMaxCandidates = Math.max(0, coldCfg.maxCandidates ?? 3);
  const verbatimCfg = cfg.verbatim ?? DEFAULT_RECALL_CONFIG.verbatim!;
  const verbatimRerankThreshold = Math.max(rerankThreshold, verbatimCfg.rerankThreshold ?? 0.55);
  const lessonsCfg = cfg.lessons ?? DEFAULT_RECALL_CONFIG.lessons!;
  const lessonDeliveryMode = lessonsCfg.deliveryMode;
  const useLessonHints = lessonDeliveryMode !== "legacy_dynamic";
  const allowLessonPin = lessonDeliveryMode === "hybrid";
  const directPinThreshold = Math.max(rerankThreshold, lessonsCfg.directPinThreshold ?? 0.65);
  const MAX_LESSON_HINTS = 4;
  const currentSituationActivities = normalizeSituationActivities(
    [...(opts.activities ?? []), ...(opts.situation?.activities ?? [])],
    opts.activityHint,
  );
  const currentSituationActivityTag =
    currentSituationActivities.length > 0 ? currentSituationActivities.join(",") : null;
  const currentSituationKey = computeLessonSituationKey(
    nowMs,
    clock.timeZone,
    currentSituationActivities,
  );
  const explicitActivities = Array.from(
    new Set(
      [
        ...(opts.explicitActivities ?? []),
        ...(opts.activityHint ? [opts.activityHint] : []),
      ]
        .map(normalizeLessonActivity)
        .filter(Boolean),
    ),
  );
  const fallbackTimeSlot = computeSituationTimeSlot(nowMs, clock.timeZone);
  const fallbackDayType = inferFallbackDayType(nowMs, clock.timeZone);
  const baseSituation: RecallSituationContext = opts.situation
    ? {
        ...opts.situation,
        activities: Array.from(
          new Set(
            [...opts.situation.activities, ...currentSituationActivities]
              .map(normalizeLessonActivity)
              .filter(Boolean),
          ),
        ),
      }
    : {
        timeSlot: fallbackTimeSlot,
        dayType: fallbackDayType,
        timeLabel: defaultSituationTimeLabel(fallbackTimeSlot, fallbackDayType),
        activities: Array.from(
          new Set(currentSituationActivities.map(normalizeLessonActivity).filter(Boolean)),
        ),
      };

  const effectiveRerankThresholdFor = (cand: {
    row: CardIndexRow;
    isCold?: boolean;
    directTitleHit?: boolean;
  }): number => {
    let th = rerankThreshold;
    if (cand.isCold) {
      th = Math.max(
        th,
        cand.directTitleHit ? coldDirectTitleRerankThreshold : coldRerankThreshold,
      );
    }
    if (cand.row.space === "sensitive") {
      th = Math.max(th, sensitiveRerankThreshold);
    }
    return th;
  };

  type RecallLogCandidate = {
    path: string;
    title: string;
    track: string;
    semScore: number;
    kwScore: number;
    rerankScore: number | null;
  };
  let lastTopCandidates: RecallLogCandidate[] = [];
  let detectedSituationStates: DetectedSituationStates = { mood: [], situation: [] };

  const formatSituationStatesJson = (): string | null => {
    if (
      detectedSituationStates.mood.length === 0 &&
      detectedSituationStates.situation.length === 0
    ) {
      return null;
    }
    return JSON.stringify(detectedSituationStates);
  };

  const persistRecallLog = (logInput: {
    outcome: RecallOutcome;
    gateScore: number | null;
    usedDecisionGate: boolean;
    callbackBypassedGate: boolean;
    timedOut: boolean;
    timeFilterApplied: RecallResult["timeFilterApplied"];
    recalledCount: number;
  }) => {
    try {
      db.query(
        `INSERT OR REPLACE INTO recall_logs (
          turn_id, session_id, query, outcome, gate_score,
          used_decision_gate, callback_bypassed_gate, timed_out,
          time_filter_json, top_candidates_json, recalled_count, situation_states_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        turnId,
        sessionId,
        query,
        logInput.outcome,
        logInput.gateScore,
        logInput.usedDecisionGate ? 1 : 0,
        logInput.callbackBypassedGate ? 1 : 0,
        logInput.timedOut ? 1 : 0,
        logInput.timeFilterApplied ? JSON.stringify(logInput.timeFilterApplied) : null,
        lastTopCandidates.length > 0 ? JSON.stringify(lastTopCandidates.slice(0, 8)) : null,
        logInput.recalledCount,
        formatSituationStatesJson(),
        nowMs,
      );
    } catch (err) {
      // 路由日志落盘失败只警告，绝不阻断主召回
      console.warn("[psyber] recall_logs write failed:", (err as Error).message);
    }
  };

  if (!opts.activityHint && !query.trim()) {
    persistRecallLog({
      outcome: "skipped_blank",
      gateScore: null,
      usedDecisionGate: false,
      callbackBypassedGate: false,
      timedOut: false,
      timeFilterApplied: null,
      recalledCount: 0,
    });
    return { skipped: true, items: [], renderedBlock: null, gateScore: null, usedDecisionGate: false };
  }

  index.expireOverdueStateCards();
  const memoryDir = path.join(dataDir, "memory");
  const exemptDedup = CONTINUE_TRIGGERS.test(query);
  const recentPaths = new Set<string>();
  if (!exemptDedup) {
    // 对齐 Spec 02 §7.5：仅统计关联助手回复仍处于 active 状态的近期召回，排除已作废/软删轮次；
    // lesson_hint / lesson_pin 走独立的会话已读与同情境未读退避生命周期，不混入普通 2h 去重。
    const rows = db
      .query(
        `SELECT DISTINCT r.card_path FROM recall_traces r
         WHERE r.session_id = ? AND r.created_at >= ?
           AND r.track NOT IN ('lesson_hint', 'lesson_pin')
           AND EXISTS (
             SELECT 1 FROM events e
             WHERE e.turn_id = r.turn_id
               AND e.role = 'assistant'
               AND e.status = 'active'
           )`,
      )
      .all(sessionId, nowMs - dedupWindowMs) as Array<{ card_path: string }>;
    for (const r of rows) recentPaths.add(r.card_path);
  }

  const softFadedEpisodes = index.computeSoftFadedEpisodePaths({
    fadeAfterDays: cfg.episodeFadeDays ?? 90,
    nowMs,
  });
  const rawValidNonCore = index.listAllRows().filter((r) => {
    if (
      r.space === "self" ||
      r.space === "user" ||
      r.space === "core" ||
      r.space === "gists" ||
      r.space === "reflections" ||
      r.kind === "reflection"
    ) {
      return false;
    }
    // 仅 status: obsolete 彻底退出所有自动召回；历史 faded/resolved/archived 仍属有效内容，归入冷态按需点名捞出
    return isCardContentValid(r.status);
  });

  // Spec 14 §4.2：hint_only/hybrid 下对 lessons/ 执行路径归一化、会话级已读排除（updated_at > seenAt 重提）与同情境 2 次未读 30m 退避
  const excludedLessonPaths = new Set<string>();
  if (useLessonHints) {
    const lessonUpdatedAtByNorm = new Map<string, number>();
    for (const r of rawValidNonCore) {
      if (r.space !== "lessons") continue;
      const norm = normalizeLessonPath(r.path, dataDir) ?? r.path;
      lessonUpdatedAtByNorm.set(norm, r.updated_at);
    }
    if (lessonUpdatedAtByNorm.size > 0) {
      const seenLessons = collectSessionSeenLessons(db, sessionId, dataDir);
      const backedOffLessons = computeLessonUnreadBackoffSet({
        db,
        sessionId,
        nowMs,
        timeZone: clock.timeZone,
        currentSituationKey,
        unreadBackoffMin: lessonsCfg.unreadBackoffMin,
        seenLessons,
        updatedAtByPath: lessonUpdatedAtByNorm,
        dataDir,
      });
      for (const r of rawValidNonCore) {
        if (r.space !== "lessons") continue;
        const norm = normalizeLessonPath(r.path, dataDir) ?? r.path;
        const seenAt = seenLessons.get(norm);
        // 已在本会话主动 read / lesson_pin 且卡片未被修订（按整数毫秒比较，防 APFS 浮点 mtimeMs 在同毫秒内触发假重提）-> 整会话排除
        if (seenAt !== undefined && Math.floor(r.updated_at) <= Math.floor(seenAt)) {
          excludedLessonPaths.add(r.path);
          continue;
        }
        // 同情境下连续 2 次 <lesson_hints> 未读 -> 退避窗口内排除
        if (backedOffLessons.has(norm)) {
          excludedLessonPaths.add(r.path);
        }
      }
    }
    // 防御切换模式残留：hint_only 模式下 lessons/ 完全由上述生命周期接管，不被 legacy 2h 去重误拦
    for (const p of Array.from(recentPaths)) {
      if (normalizeLessonPath(p, dataDir) !== null) {
        recentPaths.delete(p);
      }
    }
  }

  const allValidNonCore =
    excludedLessonPaths.size > 0
      ? rawValidNonCore.filter((r) => !excludedLessonPaths.has(r.path))
      : rawValidNonCore;

  // 专名直通（Entity Direct-Match Lane）：先于空档短路检测，支持 emoji 别名直达，且遵守会话近期去重
  const entityDirectHits = (await loadEntityDirectMatches(memoryDir, query, allValidNonCore)).filter(
    (m) => !recentPaths.has(m.row.path),
  );
  const entityDirectCandidates: CandidateEntry[] = entityDirectHits.map((m) => ({
    row: m.row,
    track: "entity_direct",
    semScore: 0,
    kwScore: 1,
    rerankScore: null,
    finalScore: 1.0,
    directTitleHit: true,
  }));

  if (!opts.activityHint && isBlankTurn(query) && entityDirectCandidates.length === 0) {
    persistRecallLog({
      outcome: "skipped_blank",
      gateScore: null,
      usedDecisionGate: false,
      callbackBypassedGate: false,
      timedOut: false,
      timeFilterApplied: null,
      recalledCount: 0,
    });
    return { skipped: true, items: [], renderedBlock: null, gateScore: null, usedDecisionGate: false };
  }

  const pastCallbackCue = hasPastCallbackCue(query);
  const timeFilter = parseStructuredTimeFilter(query, nowMs, clock.timeZone);
  // 时间词走结构化过滤，不混进语义/FTS 检索词；裁判模型看到的 <conversation> 仍保留原话
  const searchQuery = timeFilter ? timeFilter.semanticQuery : query;
  const aliasStopTokens = await loadAliasStopTokens(memoryDir);
  const ftsBaseOpts = {
    extraStopTokens: aliasStopTokens,
    filterHighDf: true,
  };

  const recentSlice =
    queryWindowTurns > 0 && opts.recentTurns && opts.recentTurns.length > 0
      ? opts.recentTurns.slice(-queryWindowTurns)
      : [];
  const retrievalQuery =
    recentSlice.length > 0
      ? `${recentSlice
          .slice(-2)
          .map((m) => clipForGate(m.content, 120))
          .join(" ")} ${searchQuery}`.trim()
      : searchQuery;

  const allActive: CardIndexRow[] = [];
  const coldRows: CardIndexRow[] = [];
  const coldPathSet = new Set<string>();
  for (const r of allValidNonCore) {
    const wm = effectiveWarmth(r, nowMs, softFadedEpisodes.has(r.path));
    if (wm === "cold") {
      coldRows.push(r);
      coldPathSet.add(r.path);
    } else {
      allActive.push(r);
    }
  }

  const normalizedQueryLower = query.normalize("NFKC").toLowerCase();
  const isDirectTitleHit = (row: CardIndexRow): boolean => {
    const coreTitle = extractDirectMatchTitle(row.title);
    return coreTitle !== null && normalizedQueryLower.includes(coreTitle);
  };

  // Step 1.5: 全卡目录直扫模式（活跃卡数 <= catalogScanMaxCards 且决策门控可用时，直接全量扫描「标题 + when_to_recall」，彻底绕开 FTS5 字面漏召）
  let matchedActivitySlug = opts.activityHint ?? null;
  if (!matchedActivitySlug) {
    try {
      const regText = await fs.readFile(path.join(memoryDir, "threads/REGISTRY.yaml"), "utf8");
      const spaces = loadActivityTriggers(regText);
      for (const sp of spaces) {
        if (sp.triggers.some((t) => t && (retrievalQuery.includes(t) || query.includes(t)))) {
          matchedActivitySlug = sp.slug;
          break;
        }
      }
    } catch {
      // 无 REGISTRY.yaml 时跳过
    }
  }

  let selected: CandidateEntry[] = [];
  let selectedLessons: CandidateEntry[] = [];
  let selectedVerbatim: RecalledVerbatim[] = [];
  let gateScore: number | null = null;
  let timedOut = false;
  let decisionTimedOut = false;
  let usedDecisionGate = false;
  let callbackBypassedGate = false;
  let hopCount = 0;
  let hopStoppedReason: string | undefined;
  let addedHopLesson = false;
  let sufficiencyScore: number | null = null;
  let hopQueryVec: Float32Array | null = null;
  let hopCardChunks: Map<string, EmbeddedCardChunk[]> | null = null;
  let hop0PoolAnchors: string[] = [];

  const MAX_LESSON_POOL_PASSED = allowLessonPin
    ? MAX_LESSON_PINS + MAX_LESSON_HINTS
    : MAX_LESSON_HINTS;

  const candidateLogTrack = (row: CardIndexRow, fallbackTrack: string): string =>
    useLessonHints && row.space === "lessons" ? "lesson_hint" : fallbackTrack;

  const assignPassedCandidates = (passed: CandidateEntry[]) => {
    if (!useLessonHints) {
      selected = passed.slice(0, 5);
      selectedLessons = [];
      return;
    }
    selected = passed.filter((c) => c.row.space !== "lessons").slice(0, 5);
    selectedLessons = passed
      .filter((c) => c.row.space === "lessons")
      .slice(0, MAX_LESSON_POOL_PASSED);
  };

  const cardBodyCache = new Map<string, string | null>();
  const readCardBody = async (relPath: string): Promise<string | null> => {
    if (cardBodyCache.has(relPath)) return cardBodyCache.get(relPath)!;
    try {
      const rawMd = await fs.readFile(path.join(memoryDir, relPath), "utf8");
      const stripped = stripFrontmatter(rawMd);
      cardBodyCache.set(relPath, stripped);
      return stripped;
    } catch {
      cardBodyCache.set(relPath, null);
      return null;
    }
  };

  /** 为候选卡补全长卡命中片段（向量快路径还原 slice，非向量路径按关键词本地定位最相关块） */
  const resolveMatchedChunk = (cand: CandidateEntry, rawBody: string | null): CardChunk | null => {
    if (!rawBody) return null;
    const trimmed = rawBody.trim();
    if (cand.matchedChunk) {
      if (!cand.matchedChunk.text && trimmed.length > 0) {
        const hydratedText = trimmed.slice(cand.matchedChunk.charStart, cand.matchedChunk.charEnd);
        cand.matchedChunk = { ...cand.matchedChunk, text: hydratedText };
      }
      return cand.matchedChunk;
    }
    if (trimmed.length > SINGLE_CHUNK_MAX_CHARS) {
      const picked = pickBestChunkByKeywords(trimmed, retrievalQuery);
      cand.matchedChunk = picked;
      return picked;
    }
    return null;
  };

  let cachedGateContextPromise: Promise<{
    promptInst: RecallGatePromptSpec;
    residentBlock: string | null;
  }> | null = null;
  const getGateBaseContext = () => {
    if (!cachedGateContextPromise) {
      cachedGateContextPromise = Promise.all([
        loadRecallGateInstructions(opts.promptsDir),
        loadResidentContextForGate(memoryDir),
      ]).then(([promptInst, residentBlock]) => ({ promptInst, residentBlock }));
    }
    return cachedGateContextPromise;
  };

  const rowByPath = new Map<string, CardIndexRow>(allValidNonCore.map((r) => [r.path, r]));
  const lessonTriggersByPath = new Map<string, LessonSituationTriggers | null>();
  for (const r of allValidNonCore) {
    if (r.space === "lessons") {
      lessonTriggersByPath.set(r.path, parseStoredSituationTriggers(r.situation_triggers));
    }
  }

  /**
   * 执行单次检索流程（可作用于时间窗收窄子集，或全量记忆池）：
   * 返回非 null 表示被门控主动拦截（skipped），否则结果写入外层 selected/gateScore 等状态。
   */
  const runRetrievalPass = async (
    activePool: CardIndexRow[],
    coldPool: CardIndexRow[],
    passTimeFilter: StructuredTimeFilter | null = null,
    allowVerbatimTimeFallback = true,
  ): Promise<RecallResult | null> => {
    selected = [];
    selectedLessons = [];
    selectedVerbatim = [];
    gateScore = null;
    timedOut = false;
    decisionTimedOut = false;
    usedDecisionGate = false;
    callbackBypassedGate = false;
    lastTopCandidates = [];
    hop0PoolAnchors = [];
    hopQueryVec = null;
    hopCardChunks = null;
    detectedSituationStates = { mood: [], situation: [] };

    const activeLessonRows = activePool.filter((r) => r.space === "lessons");
    const isMoodAllowed = (m: LessonMood) =>
      !opts.enabledLessonMoods || opts.enabledLessonMoods.has(m);
    const isSituationAllowed = (s: LessonSituation) =>
      !opts.enabledLessonSituations || opts.enabledLessonSituations.has(s);
    const moodAllowEmpty = opts.enabledLessonMoods !== undefined && opts.enabledLessonMoods.size === 0;
    const sitAllowEmpty =
      opts.enabledLessonSituations !== undefined && opts.enabledLessonSituations.size === 0;
    const needMoodQuestions =
      !moodAllowEmpty &&
      (Boolean(opts.detectSituationStates) ||
        (useLessonHints &&
          activeLessonRows.some((r) =>
            triggersUseMood(lessonTriggersByPath.get(r.path), opts.enabledLessonMoods),
          )));
    const needSituationQuestions =
      !sitAllowEmpty &&
      (Boolean(opts.detectSituationStates) ||
        (useLessonHints &&
          activeLessonRows.some((r) =>
            triggersUseSituation(lessonTriggersByPath.get(r.path), opts.enabledLessonSituations),
          )));

    const appendSituationStateQuestions = (
      questions: Record<string, DecisionQuestion>,
      promptInst: RecallGatePromptSpec,
    ): void => {
      if (!needMoodQuestions && !needSituationQuestions) return;
      const stateQs = buildMoodSituationQuestions(promptInst, {
        includeMoods: needMoodQuestions,
        includeSituations: needSituationQuestions,
        enabledMoods: opts.enabledLessonMoods,
        enabledSituations: opts.enabledLessonSituations,
      });
      for (const [k, q] of Object.entries(stateQs)) {
        questions[k] = q;
      }
    };

    const resolveEffectiveSituationFromAnswers = (
      answers: Record<string, { noul?: number } | undefined>,
    ): RecallSituationContext => {
      if (!needMoodQuestions && !needSituationQuestions) {
        return baseSituation;
      }
      const detected = extractDetectedSituationStates(answers, {
        enabledMoods: opts.enabledLessonMoods,
        enabledSituations: opts.enabledLessonSituations,
      });
      const mergedMood = Array.from(new Set([...(baseSituation.mood ?? []), ...detected.mood]));
      const mergedSituation = Array.from(
        new Set([...(baseSituation.situation ?? []), ...detected.situation]),
      );
      detectedSituationStates = { mood: mergedMood, situation: mergedSituation };
      return {
        ...baseSituation,
        mood: mergedMood,
        situation: mergedSituation,
      };
    };

    const formatLessonGateCardLine = async (
      idx: number,
      cand: CandidateEntry,
      includeBody: boolean,
    ): Promise<string> => {
      const row = cand.row;
      const hint = row.when_to_recall ? ` | 何时想起：${clipForGate(row.when_to_recall, 80)}` : "";
      const triggers = lessonTriggersByPath.get(row.path);
      const slotHints: string[] = [];
      if (triggers?.manual?.activities?.length) {
        slotHints.push(`活动=${triggers.manual.activities.join("/")}`);
      }
      if (triggers?.manual?.times?.length) {
        slotHints.push(`时段=${triggers.manual.times.join("/")}`);
      }
      if (triggers?.manual?.perceptions?.length) {
        slotHints.push(`感知=${triggers.manual.perceptions.join("/")}`);
      }
      if (triggers?.manual?.moods?.length) {
        slotHints.push(`情绪=${triggers.manual.moods.join("/")}`);
      }
      if (triggers?.manual?.situations?.length) {
        slotHints.push(`局面=${triggers.manual.situations.join("/")}`);
      }
      const slotTag = slotHints.length > 0 ? ` | 槽位[${slotHints.join(";")}]` : "";
      if (!includeBody) {
        return `[l${idx}] ${clipForGate(row.title, 40)}${slotTag}${hint}`;
      }
      const rawBody = await readCardBody(row.path);
      const body = rawBody ? clipForGate(rawBody.replace(/\s+/g, " "), 220) : "";
      return `[l${idx}] ${row.path} | 标题：${clipForGate(row.title, 40)}${slotTag}${hint}\n要点：${body}`;
    };

    const scoreLessonsWithEffectiveSituation = (
      lessonCandidates: CandidateEntry[],
      answers: Record<string, { noul?: number } | undefined>,
      effectiveSituation: RecallSituationContext,
      allowRegularByGate: boolean,
    ): { passed: CandidateEntry[]; logEntries: RecallLogCandidate[] } => {
      const passed: CandidateEntry[] = [];
      const logEntries: RecallLogCandidate[] = [];
      for (let i = 0; i < lessonCandidates.length; i++) {
        const c = lessonCandidates[i]!;
        const score = answers[`l${i}`]?.noul ?? 0;
        const triggers = lessonTriggersByPath.get(c.row.path);
        const match = matchLessonSituationTriggers(triggers, effectiveSituation, {
          explicitActivities,
          enforceMoodSituation: true,
          enabledMoods: opts.enabledLessonMoods,
          enabledSituations: opts.enabledLessonSituations,
        });
        logEntries.push({
          path: c.row.path,
          title: c.row.title,
          track: allowLessonPin && (match.manualMatched || match.explicitActivityMatched) && score >= directPinThreshold
            ? "lesson_pin"
            : "lesson_hint",
          semScore: c.semScore,
          kwScore: c.kwScore,
          rerankScore: score,
        });
        // 严格手写槽位不满足时禁止触发（除非用户直接点名了卡片标题）
        if (match.manualBlocked && !c.directTitleHit) {
          continue;
        }
        const situationTriggered =
          match.manualMatched || match.autoMatched || match.explicitActivityMatched;
        // 严格隔离：needs_memory 未通过时，仅放行命中当前 <situation> 的经验卡
        if (!allowRegularByGate && !situationTriggered) {
          continue;
        }
        if (score >= effectiveRerankThresholdFor(c)) {
          passed.push({
            ...c,
            rerankScore: score,
            finalScore: score,
            manualSlotMatched: match.manualMatched,
            explicitActivityMatched: match.explicitActivityMatched,
            situationTriggered,
          });
        }
      }
      passed.sort(
        (a, b) =>
          b.finalScore - a.finalScore ||
          Number(Boolean(b.manualSlotMatched)) - Number(Boolean(a.manualSlotMatched)) ||
          Number(Boolean(b.explicitActivityMatched)) - Number(Boolean(a.explicitActivityMatched)) ||
          b.row.updated_at - a.row.updated_at,
      );
      return { passed, logEntries };
    };

    /** 构建送入当轮单次 Decision 合并评估的 `lessons/` 候选池（优先已入池、硬事实匹配、含 mood/situation 槽位卡，零额外往返） */
    const buildLessonDecisionPool = (existingCandidates: CandidateEntry[]): CandidateEntry[] => {
      if (!useLessonHints || activeLessonRows.length === 0) return [];
      const existingMap = new Map<string, CandidateEntry>();
      for (const c of existingCandidates) {
        if (c.row.space === "lessons") existingMap.set(c.row.path, c);
      }

      const scored: Array<{ entry: CandidateEntry; priority: number }> = [];
      for (const row of activeLessonRows) {
        const directHit = isDirectTitleHit(row);
        const triggers = lessonTriggersByPath.get(row.path);
        if (isBlockedByHardFactManualSlots(triggers, baseSituation) && !directHit) {
          continue;
        }
        const existing = existingMap.get(row.path);
        const hardMatch = matchLessonSituationTriggers(triggers, baseSituation, {
          explicitActivities,
          enforceMoodSituation: false,
          enabledMoods: opts.enabledLessonMoods,
          enabledSituations: opts.enabledLessonSituations,
        });
        const hasMoodOrSitManual = Boolean(
          triggers?.manual?.moods?.some(isMoodAllowed) ||
            triggers?.manual?.situations?.some(isSituationAllowed),
        );
        const hasMoodOrSitAuto = Boolean(
          triggers?.auto?.moods?.some(isMoodAllowed) ||
            triggers?.auto?.situations?.some(isSituationAllowed),
        );

        let priority = 0;
        if (existing) priority += 100 + existing.finalScore * 10;
        if (hardMatch.manualMatched) priority += 80;
        if (hardMatch.explicitActivityMatched) priority += 70;
        if (hasMoodOrSitManual) priority += 60;
        if (hardMatch.autoMatched && !hardMatch.autoTimeOnly) priority += 40;
        if (hasMoodOrSitAuto) priority += 30;
        if (hardMatch.autoMatched && hardMatch.autoTimeOnly) priority += 15;
        if (directHit) priority += 90;

        if (priority <= 0) continue;
        scored.push({
          entry: existing ?? {
            row,
            track: "lesson_hint",
            semScore: 0,
            kwScore: 0,
            rerankScore: null,
            finalScore: 0,
            directTitleHit: directHit,
          },
          priority,
        });
      }

      scored.sort((a, b) => b.priority - a.priority || b.entry.row.updated_at - a.entry.row.updated_at);
      return scored.slice(0, MAX_LESSON_DECISION_POOL).map((x) => x.entry);
    };

    /** 若库中超过 MAX_LESSON_DECISION_POOL 张经验卡，且当轮判出的 mood/situation 命中了溢出卡，补跑一次轻量 lessonRelevance 裁决（最多 5 张） */
    const scoreOverflowSituationLessons = async (
      alreadyScoredPaths: ReadonlySet<string>,
      effectiveSituation: RecallSituationContext,
      promptInst: RecallGatePromptSpec,
      residentBlock: string | null,
      convLines: string[],
    ): Promise<{ passed: CandidateEntry[]; logEntries: RecallLogCandidate[] }> => {
      if (!useLessonHints || !opts.decisionClient) return { passed: [], logEntries: [] };
      if (
        (effectiveSituation.mood?.length ?? 0) === 0 &&
        (effectiveSituation.situation?.length ?? 0) === 0
      ) {
        return { passed: [], logEntries: [] };
      }
      const overflow: CandidateEntry[] = [];
      for (const row of activeLessonRows) {
        if (alreadyScoredPaths.has(row.path)) continue;
        const triggers = lessonTriggersByPath.get(row.path);
        const match = matchLessonSituationTriggers(triggers, effectiveSituation, {
          explicitActivities,
          enforceMoodSituation: true,
          enabledMoods: opts.enabledLessonMoods,
          enabledSituations: opts.enabledLessonSituations,
        });
        if (match.manualBlocked) continue;
        if (match.manualMatched || match.autoMatched || match.explicitActivityMatched) {
          overflow.push({
            row,
            track: "lesson_hint",
            semScore: 0,
            kwScore: 0,
            rerankScore: null,
            finalScore: 0,
            manualSlotMatched: match.manualMatched,
            explicitActivityMatched: match.explicitActivityMatched,
            situationTriggered: true,
          });
        }
        if (overflow.length >= 5) break;
      }
      if (overflow.length === 0) return { passed: [], logEntries: [] };
      try {
        const lessonLines: string[] = [];
        const qMap: Record<string, DecisionQuestion> = {};
        for (let i = 0; i < overflow.length; i++) {
          lessonLines.push(await formatLessonGateCardLine(i, overflow[i]!, true));
          qMap[`l${i}`] = buildNoulQuestion(promptInst.lessonRelevance, `[l${i}]`);
        }
        const ovInput = [
          ...(residentBlock ? [residentBlock] : []),
          "<conversation>",
          convLines.join("\n"),
          "</conversation>",
          renderLessonSituationBlock(effectiveSituation),
          "<lesson_candidates>",
          lessonLines.join("\n\n"),
          "</lesson_candidates>",
        ].join("\n");
        const ovRes = await opts.decisionClient.decide({
          input: ovInput,
          questions: qMap,
          signal: AbortSignal.timeout(decisionTimeoutMs),
        });
        return scoreLessonsWithEffectiveSituation(
          overflow,
          ovRes.answers,
          effectiveSituation,
          false,
        );
      } catch {
        return { passed: [], logEntries: [] };
      }
    };

    // 历史原话证据补充轨：严格仅在 Decision 裁判可用时粗筛并随同轮并行精排；无裁判绝不裸奔注入
    const sensitiveTitleTerms = !sensitiveAllowExternalEmbedding
      ? allValidNonCore
          .filter((r) => r.space === "sensitive")
          .map((r) => extractDirectMatchTitle(r.title))
          .filter((t): t is string => Boolean(t && t.length >= 2))
      : [];
    const rawVerbatimCandidates: VerbatimCandidate[] =
      verbatimCfg.enabled && gateEnabled && opts.decisionClient
        ? collectVerbatimCandidates({
            db,
            sessionId,
            nowMs,
            timeZone: clock.timeZone,
            searchQuery,
            rawQuery: query,
            recentTurns: recentSlice,
            aliasStopTokens,
            pastCallbackCue,
            timeFilter: passTimeFilter,
            allowTimeFilterFallback: allowVerbatimTimeFallback,
            recentRecalledPaths: recentPaths,
            config: verbatimCfg,
          })
        : [];
    // 代码层隐私硬边界：拦截引用私密抽屉 `.sealed` 路径的碎片；默认隔离外部接口时，
    // 若切片命中已知 `sensitive/` 卡片标题且当前用户句未主动提及该词，则在送往云端 Decision 前直接拦下
    const verbatimCandidates = rawVerbatimCandidates.filter((v) => {
      if (/(?:private\/[^\s]*\.sealed|\.sealed\b)/i.test(v.snippet)) return false;
      if (sensitiveTitleTerms.length > 0) {
        const lowerSnippet = v.snippet.normalize("NFKC").toLowerCase();
        if (
          sensitiveTitleTerms.some(
            (term) => lowerSnippet.includes(term) && !normalizedQueryLower.includes(term),
          )
        ) {
          return false;
        }
      }
      return true;
    });

    const appendVerbatimToDecision = (
      inputParts: string[],
      questions: Record<string, DecisionQuestion>,
      promptInst: RecallGatePromptSpec,
    ): void => {
      if (verbatimCandidates.length === 0) return;
      const lines: string[] = [];
      for (let i = 0; i < verbatimCandidates.length; i++) {
        const v = verbatimCandidates[i]!;
        const seqLabel = v.startSeq === v.endSeq ? `#${v.startSeq}` : `#${v.startSeq}–#${v.endSeq}`;
        lines.push(`[e${i}] ${v.whenLabel} | ${seqLabel} | ${escapePromptXml(clipForGate(v.snippet, 220))}`);
        questions[`e${i}`] = buildNoulQuestion(promptInst.eventRelevance, `[e${i}]`);
      }
      inputParts.push("<verbatim_candidates>", lines.join("\n"), "</verbatim_candidates>");
    };

    const scoreVerbatimFromAnswers = (
      answers: Record<string, { noul?: number } | undefined>,
    ): RecallLogCandidate[] => {
      if (verbatimCandidates.length === 0) return [];
      const scoredVerbatims: RecalledVerbatim[] = [];
      const logEntries: RecallLogCandidate[] = [];
      for (let i = 0; i < verbatimCandidates.length; i++) {
        const v = verbatimCandidates[i]!;
        const score = answers[`e${i}`]?.noul ?? 0;
        const seqLabel = v.startSeq === v.endSeq ? `#${v.startSeq}` : `#${v.startSeq}–#${v.endSeq}`;
        logEntries.push({
          path: `${VERBATIM_PATH_PREFIX}${v.anchorSeq}`,
          title: `[原话 ${v.whenLabel} ${seqLabel}] ${clipForGate(v.snippet, 48)}`,
          track: "verbatim_event",
          semScore: 0,
          kwScore: v.kwScore,
          rerankScore: score,
        });
        if (score >= verbatimRerankThreshold) {
          scoredVerbatims.push({ ...v, rerankScore: score });
        }
      }
      scoredVerbatims.sort((a, b) => b.rerankScore - a.rerankScore || b.createdAt - a.createdAt);
      selectedVerbatim = scoredVerbatims.slice(0, verbatimCfg.maxItems);
      return logEntries.sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0));
    };

    const allowedPaths = new Set<string>();
    for (const r of activePool) allowedPaths.add(r.path);
    for (const r of coldPool) allowedPaths.add(r.path);

    const eligibleForCatalog = activePool.filter((r) => !recentPaths.has(r.path));
    const eligibleColdRows = coldPool.filter((r) => !recentPaths.has(r.path));

    /** 显式 activityHint 场景不受决策模型抖动影响：仅保留该活动下未在近期去重窗内的最多 3 张卡片 */
    const selectExplicitActivityFallback = (): CandidateEntry[] => {
      const explicitHint = opts.activityHint?.trim();
      if (!explicitHint) return [];
      const spaceKey = `thread:${explicitHint}`;
      return activePool
        .filter((r) => r.space === spaceKey && !recentPaths.has(r.path))
        .slice(0, 3)
        .map((row) => ({
          row,
          track: "same_activity" as const,
          semScore: 0,
          kwScore: 1,
          rerankScore: null,
          finalScore: 1.0,
        }));
    };

  /**
   * 收集目录直扫 / 非向量模式下的冷记忆点名候选：
   * - 标题直呼（query 包含核心标题）优先；
   * - 本地 FTS5 强命中补充（高敏冷卡仍遵守 sensitiveFtsMinScore 与隔离规则）。
   */
  const collectColdCatalogHits = (): Array<{
    row: CardIndexRow;
    kwScore: number;
    directTitleHit: boolean;
  }> => {
    if (coldMaxCandidates <= 0 || eligibleColdRows.length === 0) return [];
    const byPath = new Map<
      string,
      { row: CardIndexRow; kwScore: number; directTitleHit: boolean }
    >();
    for (const row of eligibleColdRows) {
      if (row.space === "sensitive" && !sensitiveAllowExternalEmbedding) continue;
      if (isDirectTitleHit(row)) {
        byPath.set(row.path, { row, kwScore: 1, directTitleHit: true });
      }
    }
    const rawHits = [
      ...index.searchFts(searchQuery, 12, { ...ftsBaseOpts, includeCold: true }),
      ...(retrievalQuery !== searchQuery
        ? index.searchFts(retrievalQuery, 12, { ...ftsBaseOpts, includeCold: true })
        : []),
    ];
    for (const hit of rawHits) {
      if (!allowedPaths.has(hit.path) || !coldPathSet.has(hit.path) || recentPaths.has(hit.path)) continue;
      const row = rowByPath.get(hit.path);
      if (!row) continue;
      const kwScore = Math.min(1, Math.max(0.1, -hit.rank / (-hit.rank + 1.2)));
      const directHit = isDirectTitleHit(row);
      const minFts =
        row.space === "sensitive" ? Math.max(coldFtsMinScore, sensitiveFtsMinScore) : coldFtsMinScore;
      if (!directHit && allValidNonCore.length >= 10 && kwScore < minFts) continue;
      const prev = byPath.get(row.path);
      if (!prev || kwScore > prev.kwScore) {
        byPath.set(row.path, {
          row,
          kwScore: prev ? Math.max(prev.kwScore, kwScore) : kwScore,
          directTitleHit: prev?.directTitleHit || directHit,
        });
      }
    }
    return Array.from(byPath.values())
      .sort(
        (a, b) =>
          Number(b.directTitleHit) - Number(a.directTitleHit) ||
          b.kwScore - a.kwScore ||
          b.row.updated_at - a.row.updated_at,
      )
      .slice(0, coldMaxCandidates);
  };

  // 默认隔离外部模型时，全卡直扫也不把未命中的 sensitive/ 标题与触发提示发给云端 decisionClient：
  // 仅当本地 FTS5 先命中高敏卡，才把该卡纳入本次目录直扫参与高门槛精排。
  const getCatalogRowsForScan = (): Array<{
    row: CardIndexRow;
    isCold: boolean;
    directTitleHit: boolean;
  }> => {
    let warmList = eligibleForCatalog;
    if (!sensitiveAllowExternalEmbedding && eligibleForCatalog.some((r) => r.space === "sensitive")) {
      const localSensHitPaths = new Set<string>();
      const rawHits = [
        ...index.searchFts(searchQuery, 12, ftsBaseOpts),
        ...(retrievalQuery !== searchQuery ? index.searchFts(retrievalQuery, 12, ftsBaseOpts) : []),
      ];
      for (const hit of rawHits) {
        if (!allowedPaths.has(hit.path)) continue;
        const row = rowByPath.get(hit.path);
        if (!row || row.space !== "sensitive" || coldPathSet.has(row.path)) continue;
        const kwScore = Math.min(1, Math.max(0.1, -hit.rank / (-hit.rank + 1.2)));
        if (allActive.length < 10 || kwScore >= sensitiveFtsMinScore) {
          localSensHitPaths.add(hit.path);
        }
      }
      warmList = eligibleForCatalog.filter(
        (r) => r.space !== "sensitive" || localSensHitPaths.has(r.path),
      );
    }
    const entries: Array<{ row: CardIndexRow; isCold: boolean; directTitleHit: boolean }> =
      warmList.map((row) => ({ row, isCold: false, directTitleHit: false }));
    const coldHits = collectColdCatalogHits();
    for (const ch of coldHits) {
      entries.push({ row: ch.row, isCold: true, directTitleHit: ch.directTitleHit });
    }
    return entries;
  };

  const runCatalogScan = async (): Promise<RecallResult | null> => {
    const catalogEntries = getCatalogRowsForScan();
    const regularCatalogEntries = useLessonHints
      ? catalogEntries.filter((e) => e.row.space !== "lessons")
      : catalogEntries;
    const isMoodAllowed = (m: LessonMood) =>
      !opts.enabledLessonMoods || opts.enabledLessonMoods.has(m);
    const isSituationAllowed = (s: LessonSituation) =>
      !opts.enabledLessonSituations || opts.enabledLessonSituations.has(s);
    const lessonCatalogEntries: CandidateEntry[] = useLessonHints
      ? catalogEntries
          .filter((e) => {
            if (e.row.space !== "lessons") return false;
            const triggers = lessonTriggersByPath.get(e.row.path);
            return (
              !isBlockedByHardFactManualSlots(triggers, baseSituation) ||
              e.directTitleHit ||
              isDirectTitleHit(e.row)
            );
          })
          .map((e) => {
            const directHit = e.directTitleHit || isDirectTitleHit(e.row);
            const triggers = lessonTriggersByPath.get(e.row.path);
            const hardMatch = matchLessonSituationTriggers(triggers, baseSituation, {
              explicitActivities,
              enforceMoodSituation: false,
              enabledMoods: opts.enabledLessonMoods,
              enabledSituations: opts.enabledLessonSituations,
            });
            const hasMoodOrSitManual = Boolean(
              triggers?.manual?.moods?.some(isMoodAllowed) ||
                triggers?.manual?.situations?.some(isSituationAllowed),
            );
            const hasMoodOrSitAuto = Boolean(
              triggers?.auto?.moods?.some(isMoodAllowed) ||
                triggers?.auto?.situations?.some(isSituationAllowed),
            );
            let priority = 0;
            if (hardMatch.manualMatched) priority += 80;
            if (hardMatch.explicitActivityMatched) priority += 70;
            if (hasMoodOrSitManual) priority += 60;
            if (hardMatch.autoMatched && !hardMatch.autoTimeOnly) priority += 40;
            if (hasMoodOrSitAuto) priority += 30;
            if (hardMatch.autoMatched && hardMatch.autoTimeOnly) priority += 15;
            if (directHit) priority += 90;
            return {
              priority,
              entry: {
                row: e.row,
                track: "lesson_hint" as const,
                semScore: 0,
                kwScore: 0,
                rerankScore: null,
                finalScore: 0,
                isCold: e.isCold,
                directTitleHit: directHit,
              },
            };
          })
          .sort(
            (a, b) =>
              b.priority - a.priority || b.entry.row.updated_at - a.entry.row.updated_at,
          )
          .slice(0, MAX_LESSON_DECISION_POOL)
          .map((x) => x.entry)
      : [];

    if (
      !opts.decisionClient ||
      (regularCatalogEntries.length === 0 &&
        lessonCatalogEntries.length === 0 &&
        verbatimCandidates.length === 0)
    ) {
      return null;
    }
    try {
      const { promptInst, residentBlock } = await getGateBaseContext();
      const convLines = [
        ...recentSlice.map((m) => `${m.role}: ${clipForGate(m.content, 160)}`),
        `user: ${clipForGate(query, 320)}`,
      ];
      const catalogLines: string[] = [];
      const lessonLines: string[] = [];
      const questions: Record<string, DecisionQuestion> = {
        needs_memory: buildNoulQuestion(promptInst.needsMemory),
      };
      for (let i = 0; i < regularCatalogEntries.length; i++) {
        const entry = regularCatalogEntries[i]!;
        const row = entry.row;
        const hint = row.when_to_recall ? `|${clipForGate(row.when_to_recall, 50)}` : "";
        const coldTag = entry.isCold ? "[冷记忆] " : "";
        catalogLines.push(`[c${i}] ${coldTag}${clipForGate(row.title, 36)}${hint}`);
        questions[`c${i}`] = buildNoulQuestion(promptInst.cardRelevance, `[c${i}]`);
      }
      for (let i = 0; i < lessonCatalogEntries.length; i++) {
        lessonLines.push(await formatLessonGateCardLine(i, lessonCatalogEntries[i]!, false));
        questions[`l${i}`] = buildNoulQuestion(promptInst.lessonRelevance, `[l${i}]`);
      }
      if (lessonLines.length > 0 || opts.detectSituationStates) {
        appendSituationStateQuestions(questions, promptInst);
      }

      const inputParts: string[] = [
        ...(residentBlock ? [residentBlock] : []),
        "<conversation>",
        convLines.join("\n"),
        "</conversation>",
      ];
      if (catalogLines.length > 0) {
        inputParts.push("<memory_catalog>", catalogLines.join("\n"), "</memory_catalog>");
      }
      if (lessonLines.length > 0) {
        inputParts.push(
          renderLessonSituationBlock(baseSituation),
          "<lesson_candidates>",
          lessonLines.join("\n"),
          "</lesson_candidates>",
        );
      }
      appendVerbatimToDecision(inputParts, questions, promptInst);

      const res = await opts.decisionClient.decide({
        input: inputParts.join("\n"),
        questions,
        signal: AbortSignal.timeout(decisionTimeoutMs),
      });

      usedDecisionGate = true;
      const effectiveSituation = resolveEffectiveSituationFromAnswers(res.answers);
      gateScore = res.answers.needs_memory?.noul ?? 0.5;
      const allowRegular = gateScore >= gateThreshold || pastCallbackCue;
      if (gateScore < gateThreshold && pastCallbackCue) {
        callbackBypassedGate = true;
      }

      const lessonScored = scoreLessonsWithEffectiveSituation(
        lessonCatalogEntries,
        res.answers,
        effectiveSituation,
        allowRegular,
      );

      if (!allowRegular) {
        selectedVerbatim = [];
        if (lessonScored.passed.length === 0) {
          return {
            skipped: true,
            items: [],
            verbatimItems: [],
            ...(detectedSituationStates.mood.length > 0 || detectedSituationStates.situation.length > 0
              ? { detectedSituationStates }
              : {}),
            renderedBlock: null,
            gateScore,
            timedOut: false,
            usedDecisionGate: true,
          };
        }
        // 严格隔离：needs_memory 未通过时，仅放行命中 <situation> 的 lessons/，普通记忆与原话恒为空
        selected = [];
        selectedLessons = lessonScored.passed.slice(0, MAX_LESSON_POOL_PASSED);
        lastTopCandidates = lessonScored.logEntries
          .sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0))
          .slice(0, 8);
        return null;
      }

      const spaceKey = matchedActivitySlug ? `thread:${matchedActivitySlug}` : null;
      const scoredCatalog: Array<{ row: CardIndexRow; score: number; isCold: boolean }> = [];
      const passedRegular: CandidateEntry[] = [];
      for (let i = 0; i < regularCatalogEntries.length; i++) {
        const entry = regularCatalogEntries[i]!;
        const row = entry.row;
        const score = res.answers[`c${i}`]?.noul ?? 0;
        scoredCatalog.push({ row, score, isCold: entry.isCold });
        if (score >= effectiveRerankThresholdFor(entry)) {
          passedRegular.push({
            row,
            track: entry.isCold
              ? "cold_direct"
              : spaceKey && row.space === spaceKey
                ? "same_activity"
                : "cross_vector",
            semScore: 0,
            kwScore: 0,
            rerankScore: score,
            finalScore: score,
            isCold: entry.isCold,
            directTitleHit: entry.directTitleHit,
          });
        }
      }
      passedRegular.sort((a, b) => b.finalScore - a.finalScore);
      if (useLessonHints) {
        selected = passedRegular.slice(0, 5);
        selectedLessons = lessonScored.passed.slice(0, MAX_LESSON_POOL_PASSED);
      } else {
        assignPassedCandidates(passedRegular);
      }
      const verbatimLogEntries = scoreVerbatimFromAnswers(res.answers);
      scoredCatalog.sort((a, b) => b.score - a.score);
      lastTopCandidates = [
        ...scoredCatalog.slice(0, 6).map((x) => ({
          path: x.row.path,
          title: x.row.title,
          track: candidateLogTrack(x.row, x.isCold ? "cold_direct" : "cross_vector"),
          semScore: 0,
          kwScore: 0,
          rerankScore: x.score,
        })),
        ...lessonScored.logEntries.slice(0, 4),
        ...verbatimLogEntries.slice(0, 4),
      ]
        .sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0))
        .slice(0, 8);
      hop0PoolAnchors = scoredCatalog
        .filter((x) => !x.isCold)
        .slice(0, 2)
        .map((x) => x.row.path);
      return null;
    } catch (err) {
      timedOut = true;
      decisionTimedOut = true;
      usedDecisionGate = false;
      selectedVerbatim = [];
      console.warn(
        `[psyber] recall catalog scan failed/timed out, skipping fallback injection:`,
        (err as Error).message,
      );
      selected = selectExplicitActivityFallback();
      return null;
    }
  };

  // 配置了向量或独立精排模型时，跳过全卡目录直扫（避免截胡向量/精排路线）；
  // 未配置二者且活跃热卡 <= catalogScanMaxCards 时启用全卡目录直扫（并叠加点名命中的冷卡与原话切片）绕开 FTS5 字面漏召。
  const canCatalogScan =
    !rerankerActive &&
    gateEnabled &&
    Boolean(opts.decisionClient) &&
    catalogScanMaxCards > 0 &&
    (eligibleForCatalog.length > 0 || eligibleColdRows.length > 0 || verbatimCandidates.length > 0) &&
    eligibleForCatalog.length <= catalogScanMaxCards;
  const shouldCatalogScan = !embeddingActive && canCatalogScan;

  if (shouldCatalogScan) {
    const skippedRes = await runCatalogScan();
    if (skippedRes) return skippedRes;
  }

  if (!usedDecisionGate && !decisionTimedOut) {
    const candidates: CandidateEntry[] = [];
    const selectedPaths = new Set<string>();

    // 有二阶段门控/精排时，将专名命中作为置顶候选送入精排评分，不再绕过门控强行注入
    if (entityDirectCandidates.length > 0 && (gateEnabled || rerankerActive)) {
      for (const ec of entityDirectCandidates) {
        if (!allowedPaths.has(ec.row.path) || selectedPaths.has(ec.row.path)) continue;
        candidates.push(ec);
        selectedPaths.add(ec.row.path);
      }
    }

    if (matchedActivitySlug) {
      const spaceKey = `thread:${matchedActivitySlug}`;
      const activityCards = activePool
        .filter((r) => r.space === spaceKey && !recentPaths.has(r.path))
        .slice(0, gateEnabled && !timedOut ? 4 : 3);
      for (const row of activityCards) {
        candidates.push({
          row,
          track: "same_activity",
          semScore: 0,
          kwScore: 1,
          rerankScore: null,
          finalScore: 1.0,
        });
        selectedPaths.add(row.path);
      }
    }

    // Step 2: 全局相关性召回（优先 Embedding 余弦 + 可选 FTS5 RRF 混合；超时/报错/未配置自动降级纯 FTS5 2-gram）
    const remaining = activePool.filter((r) => !selectedPaths.has(r.path) && !recentPaths.has(r.path));
    let usedEmbedding = false;
    const hasSecondStage = (gateEnabled && !timedOut) || rerankerActive;
    const globalLimit = hasSecondStage ? Math.max(6, candidatePoolLimit) : 5;
    const embedMinScore =
      cfg.embedMinScore !== undefined ? cfg.embedMinScore : hasSecondStage ? 0.25 : 0.35;
    const hybridFtsWithEmbedding = cfg.hybridFtsWithEmbedding === true;

    const collectFtsHits = () => {
      const ftsHits = index.searchFts(searchQuery, globalLimit + 6, { ...ftsBaseOpts, includeCold: true });
      if (retrievalQuery !== searchQuery) {
        const seenFts = new Set(ftsHits.map((h) => h.path));
        for (const hit of index.searchFts(retrievalQuery, globalLimit + 6, { ...ftsBaseOpts, includeCold: true })) {
          if (!seenFts.has(hit.path)) {
            ftsHits.push(hit);
            seenFts.add(hit.path);
          }
        }
      }
      const list: Array<{ row: CardIndexRow; kwScore: number; isCold: boolean }> = [];
      for (const hit of ftsHits) {
        if (!allowedPaths.has(hit.path) || selectedPaths.has(hit.path) || recentPaths.has(hit.path)) {
          continue;
        }
        const row = rowByPath.get(hit.path);
        if (!row) continue;
        const isCold = coldPathSet.has(row.path);
        const kwScore = Math.min(1, Math.max(0.1, -hit.rank / (-hit.rank + 1.2)));
        if (row.space === "sensitive" && allActive.length >= 10 && kwScore < sensitiveFtsMinScore) {
          continue;
        }
        list.push({ row, kwScore, isCold });
      }
      return list;
    };

    const embeddableWarm = sensitiveAllowExternalEmbedding
      ? remaining
      : remaining.filter((r) => r.space !== "sensitive");
    const embeddableCold =
      coldMaxCandidates > 0
        ? sensitiveAllowExternalEmbedding
          ? eligibleColdRows
          : eligibleColdRows.filter((r) => r.space !== "sensitive")
        : [];
    const embeddableAll = [...embeddableWarm, ...embeddableCold];
    const coldCandidatesAdded: CandidateEntry[] = [];

    if (embeddingActive && opts.embedding && embeddableAll.length > 0) {
      try {
        const qVec = await opts.embedding.embed(retrievalQuery, {
          signal: AbortSignal.timeout(embedTimeoutMs),
          taskType: "query",
        });

        const chunksByPath = new Map<string, EmbeddedCardChunk[]>();
        hopQueryVec = qVec;
        hopCardChunks = chunksByPath;

        await ensureCardChunkEmbeddings({
          db,
          memoryDir,
          rows: embeddableAll,
          embedding: opts.embedding,
          nowMs,
          embedTimeoutMs,
          readCardBody,
          outMap: chunksByPath,
        });

        const semScored: Array<{ row: CardIndexRow; score: number; matchedChunk: CardChunk }> = [];
        for (const row of embeddableWarm) {
          const cardChunks = chunksByPath.get(row.path);
          if (!cardChunks || cardChunks.length === 0) continue;
          const hit = bestChunkMatch(qVec, cardChunks);
          if (hit && hit.score >= embedMinScore) {
            semScored.push({ row, score: hit.score, matchedChunk: hit.chunk });
          }
        }
        semScored.sort((a, b) => b.score - a.score);

        // 冷记忆点名直击通道：标题直呼优先，或跨过冷记忆高余弦门槛（不挤占热卡槽位）
        if (coldMaxCandidates > 0 && eligibleColdRows.length > 0) {
          const coldScored: Array<{
            row: CardIndexRow;
            score: number;
            directTitleHit: boolean;
            matchedChunk?: CardChunk;
          }> = [];
          for (const row of eligibleColdRows) {
            if (selectedPaths.has(row.path)) continue;
            const directHit = isDirectTitleHit(row);
            const cardChunks = chunksByPath.get(row.path);
            const hit = cardChunks && cardChunks.length > 0 ? bestChunkMatch(qVec, cardChunks) : null;
            const sim = hit?.score ?? 0;
            if (row.space === "sensitive" && !sensitiveAllowExternalEmbedding) {
              continue;
            }
            if (directHit || sim >= coldEmbedMinScore) {
              coldScored.push({
                row,
                score: sim,
                directTitleHit: directHit,
                matchedChunk: hit?.chunk,
              });
            }
          }
          coldScored.sort(
            (a, b) => Number(b.directTitleHit) - Number(a.directTitleHit) || b.score - a.score,
          );
          for (const item of coldScored.slice(0, coldMaxCandidates)) {
            coldCandidatesAdded.push({
              row: item.row,
              track: "cold_direct",
              semScore: item.score,
              kwScore: item.directTitleHit ? 1 : 0,
              rerankScore: null,
              finalScore: item.directTitleHit ? Math.max(item.score, 0.9) : item.score,
              isCold: true,
              directTitleHit: item.directTitleHit,
              matchedChunk: item.matchedChunk ?? null,
            });
            selectedPaths.add(item.row.path);
          }
        }

        if (hybridFtsWithEmbedding) {
          // 倒排秩融合（RRF）：偏语义权重 + FTS 最低分/相对分门槛，防止弱字面撞词挤出高相关语义卡
          const semTop = semScored.slice(0, globalLimit * 2);
          const ftsWarm = collectFtsHits().filter(
            (x) =>
              !x.isCold &&
              !(x.row.space === "sensitive" && allActive.length >= 10 && x.kwScore < sensitiveFtsMinScore),
          );
          const bestFtsKw = ftsWarm.reduce((m, x) => Math.max(m, x.kwScore), 0);
          const ftsTop = ftsWarm
            .filter(
              (x) =>
                allActive.length < 10 ||
                (x.kwScore >= ftsMinScore && x.kwScore >= bestFtsKw * 0.6),
            )
            .slice(0, globalLimit);
          const semByPath = new Map(semTop.map((x) => [x.row.path, x]));
          const ftsByPath = new Map(ftsTop.map((x) => [x.row.path, x]));
          const rankedFused = fuseRankListsRrf<CardIndexRow>(
            [
              { items: semTop.map((x) => x.row), weight: 1.5 },
              { items: ftsTop.map((x) => x.row), weight: 0.6 },
            ],
            (row) => row.path,
            { k: 60, limit: globalLimit },
          );
          for (const fusedItem of rankedFused) {
            const semHit = semByPath.get(fusedItem.id);
            const ftsHit = ftsByPath.get(fusedItem.id);
            const semScore = semHit?.score ?? 0;
            const kwScore = ftsHit?.kwScore ?? 0;
            candidates.push({
              row: fusedItem.item,
              track: "cross_vector",
              semScore,
              kwScore,
              rerankScore: null,
              finalScore: semScore > 0 ? semScore : kwScore,
              matchedChunk: semHit?.matchedChunk ?? null,
            });
            selectedPaths.add(fusedItem.id);
          }
        } else {
          for (const item of semScored.slice(0, globalLimit)) {
            candidates.push({
              row: item.row,
              track: "cross_vector",
              semScore: item.score,
              kwScore: 0,
              rerankScore: null,
              finalScore: item.score,
              matchedChunk: item.matchedChunk,
            });
            selectedPaths.add(item.row.path);
          }
          // 高敏区默认不外发外部 Embedding：仅当本地 FTS5 命中补充最多 2 条进入高门槛精排
          if (!sensitiveAllowExternalEmbedding) {
            const localSensitiveHits = collectFtsHits()
              .filter(
                (item) =>
                  item.row.space === "sensitive" &&
                  (!item.isCold || coldMaxCandidates > 0) &&
                  (allActive.length < 10 || item.kwScore >= sensitiveFtsMinScore) &&
                  !selectedPaths.has(item.row.path),
              )
              .slice(0, 2);
            for (const item of localSensitiveHits) {
              candidates.push({
                row: item.row,
                track: item.isCold ? "cold_direct" : "cross_vector",
                semScore: 0,
                kwScore: item.kwScore,
                rerankScore: null,
                finalScore: item.kwScore,
                isCold: item.isCold,
                directTitleHit: item.isCold ? isDirectTitleHit(item.row) : false,
              });
              selectedPaths.add(item.row.path);
            }
          }
        }
        for (const cc of coldCandidatesAdded) {
          candidates.push(cc);
        }
        usedEmbedding = true;
      } catch (err) {
        console.warn(
          `[psyber] recall embedding failed/timed out, falling back to FTS5:`,
          (err as Error).message,
        );
        usedEmbedding = false;
      }
    }

    // 若配置了向量但运行期超时/故障，小库（<=250张）且门控健康时优先回落到全卡目录直扫，否则再退纯 FTS5
    if (!usedEmbedding && embeddingActive && canCatalogScan && !timedOut) {
      const skippedRes = await runCatalogScan();
      if (skippedRes) return skippedRes;
    }

    if (!usedDecisionGate && !usedEmbedding && !decisionTimedOut) {
      const ftsAll = collectFtsHits();
      const warmFts = ftsAll.filter((x) => !x.isCold);
      for (const item of warmFts.slice(0, globalLimit)) {
        candidates.push({
          row: item.row,
          track: "cross_vector",
          semScore: 0,
          kwScore: item.kwScore,
          rerankScore: null,
          finalScore: item.kwScore,
        });
        selectedPaths.add(item.row.path);
      }

      // 非向量模式同样挂载冷记忆点名通道（标题直呼优先 + FTS 高分补充）
      if (coldMaxCandidates > 0 && eligibleColdRows.length > 0) {
        const coldPool = new Map<
          string,
          { row: CardIndexRow; kwScore: number; directTitleHit: boolean }
        >();
        for (const row of eligibleColdRows) {
          if (selectedPaths.has(row.path)) continue;
          if (row.space === "sensitive" && !sensitiveAllowExternalEmbedding) continue;
          if (isDirectTitleHit(row)) {
            coldPool.set(row.path, { row, kwScore: 1, directTitleHit: true });
          }
        }
        for (const item of ftsAll) {
          if (!item.isCold || selectedPaths.has(item.row.path)) continue;
          const directHit = isDirectTitleHit(item.row);
          const minFts =
            item.row.space === "sensitive"
              ? Math.max(coldFtsMinScore, sensitiveFtsMinScore)
              : coldFtsMinScore;
          if (!directHit && item.kwScore < minFts) continue;
          const prev = coldPool.get(item.row.path);
          if (!prev || item.kwScore > prev.kwScore) {
            coldPool.set(item.row.path, {
              row: item.row,
              kwScore: prev ? Math.max(prev.kwScore, item.kwScore) : item.kwScore,
              directTitleHit: prev?.directTitleHit || directHit,
            });
          }
        }
        const rankedCold = Array.from(coldPool.values())
          .sort(
            (a, b) =>
              Number(b.directTitleHit) - Number(a.directTitleHit) ||
              b.kwScore - a.kwScore ||
              b.row.updated_at - a.row.updated_at,
          )
          .slice(0, coldMaxCandidates);
        for (const item of rankedCold) {
          candidates.push({
            row: item.row,
            track: "cold_direct",
            semScore: 0,
            kwScore: item.kwScore,
            rerankScore: null,
            finalScore: item.directTitleHit ? 0.9 : item.kwScore,
            isCold: true,
            directTitleHit: item.directTitleHit,
          });
          selectedPaths.add(item.row.path);
        }
      }
    }

    // 非特定线索闲聊时，补近 72h 活跃 episodes/ 最多 2 条
    if (!usedDecisionGate && !decisionTimedOut && !matchedActivitySlug) {
      const recentDaily = activePool
        .filter(
          (r) =>
            r.space === "episodes" &&
            r.created_at >= nowMs - recentDailyWindowMs &&
            !selectedPaths.has(r.path) &&
            !recentPaths.has(r.path),
        )
        .slice(0, 2);
      for (const row of recentDaily) {
        candidates.push({
          row,
          track: "daily_recent",
          semScore: 0,
          kwScore: 0.5,
          rerankScore: null,
          finalScore: 0.5,
        });
        selectedPaths.add(row.path);
      }
    }

    const applyRuleFallback = (pool: CandidateEntry[]): {
      regular: CandidateEntry[];
      lessons: CandidateEntry[];
    } => {
      const out: CandidateEntry[] = [];
      const lessonOut: CandidateEntry[] = [];
      let actCount = 0;
      let vecCount = 0;
      let dailyCount = 0;
      let coldCount = 0;
      const hasWarmVectorHit = pool.some(
        (c) =>
          c.track === "cross_vector" &&
          !c.isCold &&
          (c.semScore >= fallbackMinSemScore ||
            (c.semScore === 0 && (allActive.length < 10 || c.kwScore >= ftsMinScore))),
      );

      for (const c of pool) {
        const routeAsLessonHint = useLessonHints && c.row.space === "lessons";
        if (c.track === "entity_direct") {
          if (routeAsLessonHint) {
            if (lessonOut.length < MAX_LESSON_HINTS) lessonOut.push(c);
          } else {
            out.push(c);
          }
        } else if (c.track === "same_activity") {
          if (actCount < 3) {
            out.push(c);
            actCount++;
          }
        } else if (c.track === "cold_direct" || c.isCold) {
          // 规则降级模式下的冷记忆严守点名克制：标题直呼直接放行；语义须跨冷卡高门槛；纯 FTS 仅在无热卡命中且高分时兜底
          if (c.row.space === "sensitive") {
            if (c.semScore > 0) {
              if (c.semScore < Math.max(coldEmbedMinScore, sensitiveRerankThreshold)) continue;
            } else if (!c.directTitleHit && (allValidNonCore.length >= 10 && c.kwScore < sensitiveFtsMinScore)) {
              continue;
            }
          } else {
            const passedColdRule =
              c.directTitleHit === true ||
              (c.semScore > 0 && c.semScore >= coldEmbedMinScore) ||
              (c.semScore === 0 && !hasWarmVectorHit && c.kwScore >= Math.max(coldFtsMinScore, 0.62));
            if (!passedColdRule) continue;
          }
          if (routeAsLessonHint) {
            if (lessonOut.length < MAX_LESSON_HINTS) lessonOut.push(c);
          } else if (coldCount < coldMaxCandidates) {
            out.push(c);
            coldCount++;
          }
        } else if (c.track === "cross_vector") {
          // 高敏区在降级模式仍执行严格独立门槛（>=10 张卡时过滤低分 FTS 撞词；小语料库防 BM25 IDF 塌缩）
          if (c.row.space === "sensitive") {
            if (c.semScore > 0) {
              if (c.semScore < Math.max(fallbackMinSemScore, sensitiveRerankThreshold)) continue;
            } else if (allActive.length >= 10 && c.kwScore < sensitiveFtsMinScore) {
              continue;
            }
          } else {
            // 降级模式对放宽进候选池的向量命中恢复 0.35 门槛，并过滤弱字面撞词（<10 张卡小语料豁免 BM25 IDF 塌缩）
            if (c.semScore > 0 && c.semScore < fallbackMinSemScore) {
              continue;
            }
            if (c.semScore === 0 && ftsMinScore > 0 && allActive.length >= 10 && c.kwScore < ftsMinScore) {
              continue;
            }
          }
          if (routeAsLessonHint) {
            if (lessonOut.length < MAX_LESSON_HINTS) lessonOut.push(c);
          } else if (vecCount < 5) {
            out.push(c);
            vecCount++;
          }
        } else {
          if (dailyCount < 2) {
            out.push(c);
            dailyCount++;
          }
        }
      }
      return { regular: out, lessons: lessonOut };
    };

    const buildPoolSlice = (pool: CandidateEntry[], limit: number): CandidateEntry[] => {
      // 冷记忆点名通道独立附带（上限 coldMaxCandidates），绝不挤占热卡的 limit 配额，也不被热卡挤掉
      const coldPinned = pool.filter((c) => c.track === "cold_direct" || c.isCold).slice(0, coldMaxCandidates);
      const warmPool = pool.filter((c) => !(c.track === "cold_direct" || c.isCold));
      if (warmPool.length <= limit) return [...warmPool, ...coldPinned];
      const pinned = warmPool.filter(
        (c) => c.track === "entity_direct" || c.track === "same_activity" || c.track === "daily_recent",
      );
      const rest = warmPool.filter((c) => c.track === "cross_vector");
      const warmSlice =
        pinned.length >= limit ? pinned.slice(0, limit) : [...pinned, ...rest.slice(0, limit - pinned.length)];
      return [...warmSlice, ...coldPinned];
    };

    const runDecisionPoolScoring = async (
      poolSlice: CandidateEntry[],
      includeNeedsMemory: boolean,
      includeVerbatim = true,
      preservedVerbatimLogs: RecallLogCandidate[] = [],
      lessonPoolSlice: CandidateEntry[] = [],
      preservedLessonLogs: RecallLogCandidate[] = [],
    ): Promise<RecallResult | null> => {
      const { promptInst, residentBlock } = await getGateBaseContext();
      const convLines = [
        ...recentSlice.map((m) => `${m.role}: ${clipForGate(m.content, 200)}`),
        `user: ${clipForGate(query, 400)}`,
      ];

      const regularSlice = useLessonHints
        ? poolSlice.filter((c) => c.row.space !== "lessons")
        : poolSlice;
      const cardSummaries: string[] = [];
      const lessonSummaries: string[] = [];
      const questions: Record<string, DecisionQuestion> = includeNeedsMemory
        ? { needs_memory: buildNoulQuestion(promptInst.needsMemory) }
        : {};

      for (let i = 0; i < regularSlice.length; i++) {
        const c = regularSlice[i]!;
        const rawBody = await readCardBody(c.row.path);
        const chunk = resolveMatchedChunk(c, rawBody);
        const body = rawBody
          ? buildFocusedChunkExcerpt({
              body: rawBody,
              cardPath: c.row.path,
              matchedChunk: chunk,
              maxChars: 360,
              mode: "gate",
            })
          : "";
        const hint = c.row.when_to_recall ? ` | 何时想起：${clipForGate(c.row.when_to_recall, 80)}` : "";
        const coldBadge = c.isCold
          ? " | [冷记忆·仅当对话明确点名或直接追问此事时召回]"
          : "";
        cardSummaries.push(`[c${i}] ${c.row.path} | 标题：${c.row.title}${coldBadge}${hint}\n摘要：${body}`);
        questions[`c${i}`] = buildNoulQuestion(promptInst.cardRelevance, `[c${i}]`);
      }

      if (useLessonHints && lessonPoolSlice.length > 0) {
        for (let i = 0; i < lessonPoolSlice.length; i++) {
          lessonSummaries.push(await formatLessonGateCardLine(i, lessonPoolSlice[i]!, true));
          questions[`l${i}`] = buildNoulQuestion(promptInst.lessonRelevance, `[l${i}]`);
        }
      }
      if (includeNeedsMemory && (lessonSummaries.length > 0 || opts.detectSituationStates)) {
        appendSituationStateQuestions(questions, promptInst);
      }

      const inputParts: string[] = [
        ...(residentBlock ? [residentBlock] : []),
        "<conversation>",
        convLines.join("\n"),
        "</conversation>",
      ];
      if (cardSummaries.length > 0) {
        inputParts.push("<candidates>", cardSummaries.join("\n\n"), "</candidates>");
      }
      if (lessonSummaries.length > 0) {
        inputParts.push(
          renderLessonSituationBlock(baseSituation),
          "<lesson_candidates>",
          lessonSummaries.join("\n\n"),
          "</lesson_candidates>",
        );
      }
      if (includeVerbatim) {
        appendVerbatimToDecision(inputParts, questions, promptInst);
      }

      const res = await opts.decisionClient!.decide({
        input: inputParts.join("\n"),
        questions,
        signal: AbortSignal.timeout(decisionTimeoutMs),
      });

      usedDecisionGate = true;
      const effectiveSituation = includeNeedsMemory
        ? resolveEffectiveSituationFromAnswers(res.answers)
        : {
            ...baseSituation,
            mood: detectedSituationStates.mood,
            situation: detectedSituationStates.situation,
          };

      let allowRegular = true;
      if (includeNeedsMemory) {
        gateScore = res.answers.needs_memory?.noul ?? 0.5;
        allowRegular = gateScore >= gateThreshold || pastCallbackCue;
        if (gateScore < gateThreshold && pastCallbackCue) {
          callbackBypassedGate = true;
        }
      }

      let passedLessons: CandidateEntry[] = [];
      let lessonLogEntries: RecallLogCandidate[] = [...preservedLessonLogs];
      if (useLessonHints && lessonPoolSlice.length > 0) {
        const scored = scoreLessonsWithEffectiveSituation(
          lessonPoolSlice,
          res.answers,
          effectiveSituation,
          allowRegular,
        );
        passedLessons = scored.passed;
        lessonLogEntries = [...lessonLogEntries, ...scored.logEntries];
        if (activeLessonRows.length > lessonPoolSlice.length) {
          const overflowRes = await scoreOverflowSituationLessons(
            new Set(lessonPoolSlice.map((c) => c.row.path)),
            effectiveSituation,
            promptInst,
            residentBlock,
            convLines,
          );
          if (overflowRes.logEntries.length > 0) {
            lessonLogEntries = [...lessonLogEntries, ...overflowRes.logEntries];
          }
          if (overflowRes.passed.length > 0) {
            passedLessons = [...passedLessons, ...overflowRes.passed].sort(
              (a, b) => b.finalScore - a.finalScore,
            );
          }
        }
      }

      if (includeNeedsMemory && !allowRegular) {
        selectedVerbatim = [];
        if (passedLessons.length === 0) {
          return {
            skipped: true,
            items: [],
            verbatimItems: [],
            ...(detectedSituationStates.mood.length > 0 || detectedSituationStates.situation.length > 0
              ? { detectedSituationStates }
              : {}),
            renderedBlock: null,
            gateScore,
            timedOut: false,
            usedDecisionGate: true,
          };
        }
        selected = [];
        selectedLessons = passedLessons.slice(0, MAX_LESSON_POOL_PASSED);
        lastTopCandidates = lessonLogEntries
          .sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0))
          .slice(0, 8);
        return null;
      }

      const scoredPool: Array<{ entry: CandidateEntry; score: number }> = [];
      const passedRegular: CandidateEntry[] = [];
      for (let i = 0; i < regularSlice.length; i++) {
        const c = regularSlice[i]!;
        const score = res.answers[`c${i}`]?.noul ?? 0;
        scoredPool.push({ entry: c, score });
        if (score >= effectiveRerankThresholdFor(c)) {
          passedRegular.push({
            ...c,
            rerankScore: score,
            finalScore: score,
          });
        }
      }
      passedRegular.sort((a, b) => b.finalScore - a.finalScore);
      if (useLessonHints) {
        selected = passedRegular.slice(0, 5);
        if (lessonPoolSlice.length > 0) {
          selectedLessons = passedLessons.slice(0, MAX_LESSON_POOL_PASSED);
        }
      } else {
        assignPassedCandidates(passedRegular);
      }
      const verbatimLogEntries = includeVerbatim
        ? scoreVerbatimFromAnswers(res.answers)
        : preservedVerbatimLogs;
      scoredPool.sort((a, b) => b.score - a.score);
      lastTopCandidates = [
        ...scoredPool.slice(0, 6).map((x) => ({
          path: x.entry.row.path,
          title: x.entry.row.title,
          track: candidateLogTrack(x.entry.row, x.entry.track),
          semScore: x.entry.semScore,
          kwScore: x.entry.kwScore,
          rerankScore: x.score,
        })),
        ...lessonLogEntries.slice(0, 4),
        ...verbatimLogEntries.slice(0, 4),
      ]
        .sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0))
        .slice(0, 8);
      hop0PoolAnchors = scoredPool
        .filter((x) => !x.entry.isCold)
        .slice(0, 2)
        .map((x) => x.entry.row.path);
      return null;
    };

    if (candidates.length > 0) {
      lastTopCandidates = candidates.slice(0, 8).map((c) => ({
        path: c.row.path,
        title: c.row.title,
        track: candidateLogTrack(c.row, c.track),
        semScore: c.semScore,
        kwScore: c.kwScore,
        rerankScore: c.rerankScore,
      }));
    }

    const lessonDecisionPool = buildLessonDecisionPool(candidates);

    // Step 2.5: 候选池二阶段门控与精排
    if (
      !usedDecisionGate &&
      rerankerActive &&
      opts.reranker &&
      (candidates.length > 0 || (gateEnabled && lessonDecisionPool.length > 0))
    ) {
      const regularForRerank =
        useLessonHints && gateEnabled
          ? candidates.filter((c) => c.row.space !== "lessons")
          : candidates;
      const poolSlice = buildPoolSlice(regularForRerank, candidatePoolLimit);
      const docTexts: string[] = [];
      for (const c of poolSlice) {
        const rawBody = await readCardBody(c.row.path);
        const chunk = resolveMatchedChunk(c, rawBody);
        const body = rawBody
          ? buildFocusedChunkExcerpt({
              body: rawBody,
              cardPath: c.row.path,
              matchedChunk: chunk,
              maxChars: 650,
              mode: "gate",
            })
          : "";
        const hint = c.row.when_to_recall ? `\n何时想起：${clipForGate(c.row.when_to_recall, 100)}` : "";
        docTexts.push(`标题：${c.row.title}${hint}\n正文：${body}`);
      }
      const rerankQuery =
        recentSlice.length > 0
          ? [
              ...recentSlice.slice(-2).map((m) => `${m.role}: ${clipForGate(m.content, 160)}`),
              `user: ${clipForGate(query, 320)}`,
            ].join("\n")
          : clipForGate(query, 400);

      const runGateOnly = async () => {
        if (!(gateEnabled && !timedOut && opts.decisionClient)) return null;
        const { promptInst, residentBlock } = await getGateBaseContext();
        const convLines = [
          ...recentSlice.map((m) => `${m.role}: ${clipForGate(m.content, 200)}`),
          `user: ${clipForGate(query, 400)}`,
        ];
        const gateInputParts = [
          ...(residentBlock ? [residentBlock] : []),
          "<conversation>",
          convLines.join("\n"),
          "</conversation>",
        ];
        const questions: Record<string, DecisionQuestion> = {
          needs_memory: buildNoulQuestion(promptInst.needsMemory),
        };
        if (useLessonHints && lessonDecisionPool.length > 0) {
          const lessonLines: string[] = [];
          for (let i = 0; i < lessonDecisionPool.length; i++) {
            lessonLines.push(await formatLessonGateCardLine(i, lessonDecisionPool[i]!, true));
            questions[`l${i}`] = buildNoulQuestion(promptInst.lessonRelevance, `[l${i}]`);
          }
          gateInputParts.push(
            renderLessonSituationBlock(baseSituation),
            "<lesson_candidates>",
            lessonLines.join("\n\n"),
            "</lesson_candidates>",
          );
        }
        if ((useLessonHints && lessonDecisionPool.length > 0) || opts.detectSituationStates) {
          appendSituationStateQuestions(questions, promptInst);
        }
        appendVerbatimToDecision(gateInputParts, questions, promptInst);
        const res = await opts.decisionClient.decide({
          input: gateInputParts.join("\n"),
          questions,
          signal: AbortSignal.timeout(decisionTimeoutMs),
        });
        return { res, promptInst, residentBlock, convLines };
      };

      const [gateOutcome, rerankOutcome] = await Promise.allSettled([
        runGateOnly(),
        docTexts.length > 0
          ? opts.reranker.rerank(rerankQuery, docTexts, {
              signal: AbortSignal.timeout(rerankTimeoutMs),
            })
          : Promise.resolve([]),
      ]);

      let gateFailed = false;
      let verbatimLogEntries: RecallLogCandidate[] = [];
      let gateLessonLogEntries: RecallLogCandidate[] = [];
      let gateHandledLessons = false;
      if (gateOutcome.status === "fulfilled" && gateOutcome.value) {
        const { res: gateRes, promptInst, residentBlock, convLines } = gateOutcome.value;
        usedDecisionGate = true;
        const effectiveSituation = resolveEffectiveSituationFromAnswers(gateRes.answers);
        gateScore = gateRes.answers.needs_memory?.noul ?? 0.5;
        const allowRegular = gateScore >= gateThreshold || pastCallbackCue;
        if (gateScore < gateThreshold && pastCallbackCue) {
          callbackBypassedGate = true;
        }
        if (useLessonHints && lessonDecisionPool.length > 0) {
          gateHandledLessons = true;
          const scored = scoreLessonsWithEffectiveSituation(
            lessonDecisionPool,
            gateRes.answers,
            effectiveSituation,
            allowRegular,
          );
          let passedLessons = scored.passed;
          gateLessonLogEntries = scored.logEntries;
          if (activeLessonRows.length > lessonDecisionPool.length) {
            const overflowRes = await scoreOverflowSituationLessons(
              new Set(lessonDecisionPool.map((c) => c.row.path)),
              effectiveSituation,
              promptInst,
              residentBlock,
              convLines,
            );
            if (overflowRes.logEntries.length > 0) {
              gateLessonLogEntries = [...gateLessonLogEntries, ...overflowRes.logEntries];
            }
            if (overflowRes.passed.length > 0) {
              passedLessons = [...passedLessons, ...overflowRes.passed].sort(
                (a, b) => b.finalScore - a.finalScore,
              );
            }
          }
          selectedLessons = passedLessons.slice(0, MAX_LESSON_POOL_PASSED);
        }
        if (!allowRegular) {
          selectedVerbatim = [];
          if (selectedLessons.length === 0) {
            return {
              skipped: true,
              items: [],
              verbatimItems: [],
              ...(detectedSituationStates.mood.length > 0 || detectedSituationStates.situation.length > 0
                ? { detectedSituationStates }
                : {}),
              renderedBlock: null,
              gateScore,
              timedOut: false,
              usedDecisionGate: true,
            };
          }
          selected = [];
          lastTopCandidates = gateLessonLogEntries
            .sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0))
            .slice(0, 8);
          return null;
        }
        verbatimLogEntries = scoreVerbatimFromAnswers(gateRes.answers);
      } else if (gateOutcome.status === "rejected") {
        // 门控超时/异常时不绕过门控、也不回落规则/FTS5 胡塞，留空卡片（显式 activityHint 除外）与原话，由轻提醒交主模型自决
        gateFailed = true;
        timedOut = true;
        decisionTimedOut = true;
        usedDecisionGate = false;
        selectedVerbatim = [];
        console.warn(
          `[psyber] recall needs_memory gate failed/timed out, skipping fallback injection:`,
          (gateOutcome.reason as Error)?.message ?? String(gateOutcome.reason),
        );
        selected = selectExplicitActivityFallback();
      }

      if (!gateFailed) {
        if (rerankOutcome.status === "fulfilled") {
          const orderedItems = [...rerankOutcome.value].sort(
            (a, b) => b.relevanceScore - a.relevanceScore,
          );
          const passed: CandidateEntry[] = [];
          for (const item of orderedItems) {
            const c = poolSlice[item.index];
            if (!c) continue;
            if (item.relevanceScore >= effectiveRerankThresholdFor(c)) {
              if (c.row.space === "lessons" && useLessonHints) {
                const triggers = lessonTriggersByPath.get(c.row.path);
                // 未开启门控时无法判定 mood/situation，带手写情绪/局面槽位的经验卡不放行（除非用户直接点名标题）
                const hasUnevaluatedManualState = Boolean(
                  triggers?.manual?.moods?.length || triggers?.manual?.situations?.length,
                );
                if (!usedDecisionGate && hasUnevaluatedManualState && !c.directTitleHit) continue;
                const match = matchLessonSituationTriggers(triggers, baseSituation, {
                  explicitActivities,
                  enforceMoodSituation: false,
                });
                if (match.manualBlocked && !c.directTitleHit) continue;
                passed.push({
                  ...c,
                  rerankScore: item.relevanceScore,
                  finalScore: item.relevanceScore,
                  manualSlotMatched: match.manualMatched,
                  explicitActivityMatched: match.explicitActivityMatched,
                  situationTriggered:
                    match.manualMatched || match.autoMatched || match.explicitActivityMatched,
                });
              } else {
                passed.push({
                  ...c,
                  rerankScore: item.relevanceScore,
                  finalScore: item.relevanceScore,
                });
              }
            }
          }
          if (gateHandledLessons) {
            selected = passed.filter((c) => c.row.space !== "lessons").slice(0, 5);
          } else {
            assignPassedCandidates(passed);
          }
          const cardLogEntries = orderedItems
            .map((item): RecallLogCandidate | null => {
              const c = poolSlice[item.index];
              if (!c) return null;
              return {
                path: c.row.path,
                title: c.row.title,
                track: candidateLogTrack(c.row, c.track),
                semScore: c.semScore,
                kwScore: c.kwScore,
                rerankScore: item.relevanceScore,
              };
            })
            .filter((x): x is RecallLogCandidate => x !== null);
          lastTopCandidates = [
            ...cardLogEntries.slice(0, 6),
            ...gateLessonLogEntries.slice(0, 4),
            ...verbatimLogEntries.slice(0, 4),
          ]
            .sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0))
            .slice(0, 8);
          hop0PoolAnchors = orderedItems
            .map((item) => poolSlice[item.index])
            .filter((c): c is CandidateEntry => Boolean(c) && !c.isCold)
            .map((c) => c.row.path)
            .slice(0, 2);
        } else {
          console.warn(
            `[psyber] recall reranker failed/timed out:`,
            (rerankOutcome.reason as Error)?.message ?? String(rerankOutcome.reason),
          );
          if (gateEnabled && opts.decisionClient) {
            try {
              // 若 runGateOnly 已完成原话与经验卡打分则不再重复覆盖，同时独立保留各自候选日志避免互相截断
              await runDecisionPoolScoring(
                poolSlice,
                false,
                !usedDecisionGate,
                verbatimLogEntries,
                gateHandledLessons ? [] : lessonDecisionPool,
                gateLessonLogEntries,
              );
            } catch (decErr) {
              timedOut = true;
              decisionTimedOut = true;
              usedDecisionGate = false;
              selectedVerbatim = [];
              console.warn(
                `[psyber] recall decision fallback after reranker failure also failed, skipping fallback injection:`,
                (decErr as Error).message,
              );
              selected = selectExplicitActivityFallback();
            }
          } else {
            timedOut = true;
            selectedVerbatim = [];
            const fallbackRes = applyRuleFallback(candidates);
            selected = fallbackRes.regular;
            const filteredRuleLessons: CandidateEntry[] = [];
            for (const l of fallbackRes.lessons) {
              const triggers = lessonTriggersByPath.get(l.row.path);
              const hasUnevaluatedManualState = Boolean(
                triggers?.manual?.moods?.length || triggers?.manual?.situations?.length,
              );
              if (hasUnevaluatedManualState && !l.directTitleHit) continue;
              const match = matchLessonSituationTriggers(triggers, baseSituation, {
                explicitActivities,
                enforceMoodSituation: false,
              });
              if (match.manualBlocked && !l.directTitleHit) continue;
              filteredRuleLessons.push({
                ...l,
                manualSlotMatched: match.manualMatched,
                explicitActivityMatched: match.explicitActivityMatched,
                situationTriggered:
                  match.manualMatched || match.autoMatched || match.explicitActivityMatched,
              });
            }
            selectedLessons = filteredRuleLessons.slice(0, MAX_LESSON_HINTS);
          }
        }
      }
    } else if (
      !usedDecisionGate &&
      gateEnabled &&
      !timedOut &&
      opts.decisionClient &&
      (candidates.length > 0 || verbatimCandidates.length > 0 || lessonDecisionPool.length > 0)
    ) {
      const regularForDecision = useLessonHints
        ? candidates.filter((c) => c.row.space !== "lessons")
        : candidates;
      const poolSlice = buildPoolSlice(regularForDecision, candidatePoolLimit);
      try {
        const skippedRes = await runDecisionPoolScoring(
          poolSlice,
          true,
          true,
          [],
          lessonDecisionPool,
        );
        if (skippedRes) return skippedRes;
      } catch (err) {
        timedOut = true;
        decisionTimedOut = true;
        usedDecisionGate = false;
        selectedVerbatim = [];
        console.warn(
          `[psyber] recall decision gate failed/timed out, skipping fallback injection:`,
          (err as Error).message,
        );
        selected = selectExplicitActivityFallback();
      }
    } else if (!usedDecisionGate && !decisionTimedOut) {
      // 无 Decision 裁判时严格不降级注入历史原话，仅对记忆卡片执行规则回退；
      // 同步按硬事实手写槽位过滤阻塞的经验卡，并补充硬事实手写命中的经验卡进入 <lesson_hints>（规则降级绝不自动 lesson_pin）
      selectedVerbatim = [];
      const fallbackRes = applyRuleFallback(candidates);
      selected = fallbackRes.regular;
      const filteredRuleLessons: CandidateEntry[] = [];
      const seenRuleLessonPaths = new Set<string>();
      for (const l of fallbackRes.lessons) {
        const triggers = lessonTriggersByPath.get(l.row.path);
        const match = matchLessonSituationTriggers(triggers, baseSituation, {
          explicitActivities,
          enforceMoodSituation: false,
        });
        if (match.manualBlocked && !l.directTitleHit) continue;
        filteredRuleLessons.push({
          ...l,
          manualSlotMatched: match.manualMatched,
          explicitActivityMatched: match.explicitActivityMatched,
          situationTriggered: match.manualMatched || match.autoMatched || match.explicitActivityMatched,
        });
        seenRuleLessonPaths.add(l.row.path);
      }
      if (useLessonHints && activeLessonRows.length > 0) {
        for (const row of activeLessonRows) {
          if (seenRuleLessonPaths.has(row.path)) continue;
          const triggers = lessonTriggersByPath.get(row.path);
          if (!triggers?.manual) continue;
          // 仅含硬事实槽位（无未判定 mood/situation 槽位）且全部满足时在规则降级模式下自然浮出索引提示
          if (triggers.manual.moods?.length || triggers.manual.situations?.length) continue;
          const match = matchLessonSituationTriggers(triggers, baseSituation, {
            explicitActivities,
            enforceMoodSituation: false,
          });
          if (match.manualMatched) {
            filteredRuleLessons.push({
              row,
              track: "lesson_hint",
              semScore: 0,
              kwScore: 0.6,
              rerankScore: null,
              finalScore: 0.6,
              manualSlotMatched: true,
              explicitActivityMatched: match.explicitActivityMatched,
              situationTriggered: true,
            });
            seenRuleLessonPaths.add(row.path);
          }
        }
      }
      selectedLessons = filteredRuleLessons.slice(0, MAX_LESSON_HINTS);
    }
  }
  return null;
  };

  // 结构化时间过滤：优先在时间窗（前后各放宽 1 天）内收窄检索，窗口内无记忆或无过线命中时自动回落全集
  let timeFilterApplied: RecallResult["timeFilterApplied"] = null;
  let skippedByGateRes: RecallResult | null = null;
  const blankEntityOnly = !opts.activityHint && isBlankTurn(query) && entityDirectCandidates.length > 0;
  if (blankEntityOnly) {
    // 纯 emoji 等空档句命中专名直通时，直接注入专名卡，免去无效的向量/门控模型开销
    selected = [...entityDirectCandidates];
  } else if (timeFilter) {
    // 时间过滤只收窄时序 episodes/，常青记忆卡（lessons/threads/entities/favorite 等）始终保留在候选池中
    const hasScopedEpisode =
      allActive.some((r) => r.space === "episodes" && matchesTimeFilter(r, timeFilter, clock.timeZone)) ||
      coldRows.some((r) => r.space === "episodes" && matchesTimeFilter(r, timeFilter, clock.timeZone));
    const scopedWarm = allActive.filter(
      (r) => r.space !== "episodes" || matchesTimeFilter(r, timeFilter, clock.timeZone),
    );
    const scopedCold = coldRows.filter(
      (r) => r.space !== "episodes" || matchesTimeFilter(r, timeFilter, clock.timeZone),
    );
    if (hasScopedEpisode && (scopedWarm.length > 0 || scopedCold.length > 0)) {
      // scoped pass 禁止原话轨内部越窗偷跑回落，避免跨天原话错误阻断卡片全集回落
      const skippedScoped = await runRetrievalPass(scopedWarm, scopedCold, timeFilter, false);
      if (skippedScoped) {
        skippedByGateRes = skippedScoped;
        timeFilterApplied = {
          startDay: timeFilter.startDay,
          endDay: timeFilter.endDay,
          fallbackToFull: false,
        };
      } else if (
        selected.length > 0 ||
        selectedLessons.length > 0 ||
        selectedVerbatim.length > 0 ||
        decisionTimedOut
      ) {
        timeFilterApplied = {
          startDay: timeFilter.startDay,
          endDay: timeFilter.endDay,
          fallbackToFull: false,
        };
      } else {
        const skippedFull = await runRetrievalPass(allActive, coldRows, null, true);
        if (skippedFull) skippedByGateRes = skippedFull;
        timeFilterApplied = {
          startDay: timeFilter.startDay,
          endDay: timeFilter.endDay,
          fallbackToFull: true,
        };
      }
    } else {
      // 即使该日尚未整理出 episode 卡，仍把 timeFilter 透传给原话轨（其内部空窗会自动回落全库）
      const skippedFull = await runRetrievalPass(allActive, coldRows, timeFilter, true);
      if (skippedFull) skippedByGateRes = skippedFull;
      timeFilterApplied = {
        startDay: timeFilter.startDay,
        endDay: timeFilter.endDay,
        fallbackToFull: true,
      };
    }
  } else {
    const skippedFull = await runRetrievalPass(allActive, coldRows, null);
    if (skippedFull) skippedByGateRes = skippedFull;
  }

  if (skippedByGateRes) {
    // 尊重 needs_memory 门控拦截（仅纯 emoji 等 blankEntityOnly 走前置直通，普通闲聊不再绕过门控强塞专名卡）
    persistRecallLog({
      outcome: "skipped_gate",
      gateScore: skippedByGateRes.gateScore ?? gateScore,
      usedDecisionGate: Boolean(skippedByGateRes.usedDecisionGate),
      callbackBypassedGate: false,
      timedOut: Boolean(skippedByGateRes.timedOut),
      timeFilterApplied,
      recalledCount: 0,
    });
    return {
      ...skippedByGateRes,
      ...(timeFilterApplied ? { timeFilterApplied } : {}),
    };
  } else if (
    !blankEntityOnly &&
    entityDirectCandidates.length > 0 &&
    !usedDecisionGate &&
    !rerankerActive &&
    !decisionTimedOut
  ) {
    // 无门控/精排的纯规则模式：专名在前，记忆在后（按 path 去重，总上限保持 5 张）；
    // hint_only/hybrid 下若 REGISTRY.yaml 误将别名指向 lessons/，仍分流进 selectedLessons 而非混入 <recalled_memories>
    const entityRegular = useLessonHints
      ? entityDirectCandidates.filter((c) => c.row.space !== "lessons")
      : entityDirectCandidates;
    const entityLessons = useLessonHints
      ? entityDirectCandidates.filter((c) => c.row.space === "lessons")
      : [];
    const entityRegPaths = new Set(entityRegular.map((c) => c.row.path));
    const restRegular = selected.filter((c) => !entityRegPaths.has(c.row.path));
    selected = [...entityRegular, ...restRegular].slice(0, 5);
    if (entityLessons.length > 0) {
      const entityLessonPaths = new Set(entityLessons.map((c) => c.row.path));
      const restLessons = selectedLessons.filter((c) => !entityLessonPaths.has(c.row.path));
      selectedLessons = [...entityLessons, ...restLessons].slice(0, MAX_LESSON_HINTS);
    }
  }

  if (lastTopCandidates.length === 0 && (selected.length > 0 || selectedLessons.length > 0)) {
    lastTopCandidates = [...selected, ...selectedLessons].slice(0, 8).map((c) => ({
      path: c.row.path,
      title: c.row.title,
      track: candidateLogTrack(c.row, c.track),
      semScore: c.semScore,
      kwScore: c.kwScore,
      rerankScore: c.rerankScore,
    }));
  }

  const renderEntryForCandidate = async (
    cand: CandidateEntry,
    remainingBudget: number,
  ): Promise<{ entry: string; excerpt: string } | null> => {
    if (remainingBudget < 160) return null;
    const body = await readCardBody(cand.row.path);
    if (body === null) return null;
    const matchedChunk = resolveMatchedChunk(cand, body);
    const whenMs = cand.row.space === "episodes" ? cand.row.created_at : cand.row.updated_at;
    const whenLabel = vagueWhen(whenMs, nowMs, clock.timeZone);
    const trackLabel =
      cand.track === "entity_direct"
        ? "专名直通"
        : cand.track === "same_activity"
          ? "同活动"
          : cand.track === "daily_recent"
            ? "近期日常"
            : cand.track === "linked_hop"
              ? "关联延伸"
              : cand.track === "cold_direct"
                ? "点名回忆"
                : "相关记忆";
    const customKindTag =
      cand.row.space.startsWith("thread:") && cand.row.kind && cand.row.kind !== "note"
        ? ` · ${cand.row.kind}`
        : "";
    const coldFlag = cand.isCold ? " · 冷记忆" : "";
    const statusFlag = cand.row.status === "disputed" ? " · [待确认/有分歧]" : "";
    const dateFlag = cand.row.date_kind === "gentle" ? " · [敏感忌日·轻声对待]" : "";
    const sensitiveFlag = cand.row.space === "sensitive" ? " · [敏感记录·按需轻声对待]" : "";
    const header = `- [${trackLabel}] ${cand.row.path}（${whenLabel}${customKindTag}${coldFlag}${statusFlag}${dateFlag}${sensitiveFlag}）\n  标题：${cand.row.title}\n  `;
    const bodyBudget = remainingBudget - header.length - 2;
    if (bodyBudget < 40) return null;
    const excerpt = buildFocusedChunkExcerpt({
      body,
      cardPath: cand.row.path,
      matchedChunk,
      maxChars: bodyBudget,
      mode: "inject",
    });
    return { entry: `${header}${excerpt}`, excerpt };
  };

  let hop0EstimatedChars = 0;
  for (const s of selected) {
    const rendered = await renderEntryForCandidate(s, budget - hop0EstimatedChars);
    if (!rendered) {
      hop0EstimatedChars = budget;
      break;
    }
    hop0EstimatedChars += rendered.entry.length + 1;
  }

  // Step 2.8: 轻量 1 跳双链扩展 + 证据充分性早停（基于 card_links 双向 [[短标题]]/路径邻卡，严格受预算与早停约束，绝不丢弃首跳结果）
  const multiHopCfg = cfg.multiHop ?? DEFAULT_RECALL_CONFIG.multiHop!;
  if (
    multiHopCfg.enabled &&
    usedDecisionGate &&
    !timedOut &&
    opts.decisionClient &&
    gateScore !== null &&
    (gateScore >= gateThreshold || callbackBypassedGate) &&
    selected.length < 5 &&
    budget - hop0EstimatedChars >= 160
  ) {
    const nonEntitySelected = selected.filter((s) => s.track !== "entity_direct");
    const anchorPaths =
      nonEntitySelected.length > 0 ? nonEntitySelected.slice(0, 3).map((s) => s.row.path) : hop0PoolAnchors;
    if (anchorPaths.length === 0) {
      hopStoppedReason = "no_anchors";
    } else {
      const excludePaths = new Set<string>(recentPaths);
      for (const s of selected) excludePaths.add(s.row.path);
      for (const s of selectedLessons) excludePaths.add(s.row.path);
      for (const p of excludedLessonPaths) excludePaths.add(p);
      for (const p of softFadedEpisodes) excludePaths.add(p);
      for (const p of coldPathSet) excludePaths.add(p);
      const maxNeighbors = Math.max(1, multiHopCfg.maxNeighbors ?? 6);
      const rawNeighbors = index
        .findLinkedNeighbors(anchorPaths, {
          excludePaths,
          maxResults: maxNeighbors * 4,
        })
        // 高敏区严禁通过 1 跳双链顺藤摸瓜自动带出
        .filter((nb) => nb.row.space !== "sensitive");

      if (rawNeighbors.length === 0) {
        hopStoppedReason = "no_neighbors";
      } else {
        // 若已有查询向量与卡片分块向量缓存，优先按语义相似度 + 多锚点共指 + 正向边排序挑出最相关邻卡
        const rankedNeighbors = rawNeighbors
          .map((nb) => {
            let sem = 0;
            let matchedChunk: CardChunk | null = null;
            if (hopQueryVec && hopCardChunks) {
              const nChunks = hopCardChunks.get(nb.row.path);
              if (nChunks && nChunks.length > 0) {
                const hit = bestChunkMatch(hopQueryVec, nChunks);
                if (hit) {
                  sem = hit.score;
                  matchedChunk = hit.chunk;
                }
              }
            }
            const priority =
              sem +
              0.12 * Math.max(0, nb.anchorHitCount - 1) +
              (nb.direction === "out" ? 0.05 : 0) +
              (nb.row.space !== "episodes" ? 0.03 : 0);
            return { nb, sem, matchedChunk, priority };
          })
          .sort((a, b) => b.priority - a.priority || b.nb.row.updated_at - a.nb.row.updated_at)
          .slice(0, maxNeighbors);

        try {
          const { promptInst, residentBlock } = await getGateBaseContext();
          const convLines = [
            ...recentSlice.map((m) => `${m.role}: ${clipForGate(m.content, 200)}`),
            `user: ${clipForGate(query, 400)}`,
          ];

          const selectedSummaries: string[] = [];
          for (let i = 0; i < selected.length; i++) {
            const s = selected[i];
            const rawBody = await readCardBody(s.row.path);
            const body = rawBody ? clipForGate(rawBody, 260) : "";
            selectedSummaries.push(`[s${i}] ${s.row.path} | 标题：${s.row.title}\n摘要：${body}`);
          }
          if (selectedSummaries.length === 0) {
            // 当首跳无直接命中但从候选锚点扩展时，注入锚点摘要作为 <selected_evidence>，避免 hop_neighbor_relevance 失去参照物
            for (let i = 0; i < anchorPaths.length; i++) {
              const row = rowByPath.get(anchorPaths[i]);
              if (!row) continue;
              const rawBody = await readCardBody(row.path);
              const body = rawBody ? clipForGate(rawBody, 220) : "";
              selectedSummaries.push(
                `[a${i}] ${row.path} | 标题：${row.title}（首跳候选锚点，未达直选门槛）\n摘要：${body}`,
              );
            }
          }

          const neighborSummaries: string[] = [];
          const questions: Record<string, DecisionQuestion> = {};
          const checkSufficiency = selected.length > 0;
          if (checkSufficiency) {
            questions.evidence_sufficient = buildNoulQuestion(promptInst.evidenceSufficient);
          }

          for (let i = 0; i < rankedNeighbors.length; i++) {
            const { nb } = rankedNeighbors[i];
            const rawBody = await readCardBody(nb.row.path);
            const body = rawBody ? clipForGate(rawBody, 260) : "";
            const dirLabel = nb.direction === "out" ? "正文引用自" : "反向关联到";
            const hint = nb.row.when_to_recall
              ? ` | 何时想起：${clipForGate(nb.row.when_to_recall, 80)}`
              : "";
            neighborSummaries.push(
              `[n${i}] ${nb.row.path} | 标题：${nb.row.title}（${dirLabel} [[${nb.viaAnchorTitle}]]）${hint}\n摘要：${body}`,
            );
            questions[`n${i}`] = buildNoulQuestion(promptInst.hopNeighborRelevance, `[n${i}]`);
          }

          const hopInput = [
            ...(residentBlock ? [residentBlock] : []),
            "<conversation>",
            convLines.join("\n"),
            "</conversation>",
            ...(selectedSummaries.length > 0
              ? ["<selected_evidence>", selectedSummaries.join("\n\n"), "</selected_evidence>"]
              : []),
            "<linked_neighbors>",
            neighborSummaries.join("\n\n"),
            "</linked_neighbors>",
          ].join("\n");

          const hopTimeoutMs = clampTimeout(multiHopCfg.timeoutMs, 2500);
          const hopRes = await opts.decisionClient.decide({
            input: hopInput,
            questions,
            signal: AbortSignal.timeout(hopTimeoutMs),
          });
          hopCount = 1;

          const sufficientThreshold = multiHopCfg.sufficientThreshold ?? 0.75;
          if (checkSufficiency) {
            sufficiencyScore = hopRes.answers.evidence_sufficient?.noul ?? 0.5;
          }

          if (checkSufficiency && sufficiencyScore !== null && sufficiencyScore >= sufficientThreshold) {
            hopStoppedReason = "evidence_sufficient";
          } else {
            const neighborThreshold = multiHopCfg.neighborThreshold ?? Math.max(0.4, rerankThreshold);
            const addedNeighbors: CandidateEntry[] = [];
            for (let i = 0; i < rankedNeighbors.length; i++) {
              const { nb, sem, matchedChunk } = rankedNeighbors[i]!;
              const score = hopRes.answers[`n${i}`]?.noul ?? 0;
              if (score >= neighborThreshold) {
                addedNeighbors.push({
                  row: nb.row,
                  track: "linked_hop",
                  semScore: sem,
                  kwScore: 0,
                  rerankScore: score,
                  finalScore: score,
                  matchedChunk,
                });
              }
            }
            addedNeighbors.sort((a, b) => b.finalScore - a.finalScore);
            const regularNeighbors = useLessonHints
              ? addedNeighbors.filter((n) => n.row.space !== "lessons")
              : addedNeighbors;
            const lessonNeighbors = useLessonHints
              ? addedNeighbors.filter((n) => {
                  if (n.row.space !== "lessons") return false;
                  const triggers = lessonTriggersByPath.get(n.row.path);
                  return !isBlockedByHardFactManualSlots(triggers, baseSituation);
                })
              : [];
            const slotsLeft = Math.max(0, 5 - selected.length);
            const lessonSlotsLeft = Math.max(0, MAX_LESSON_HINTS - selectedLessons.length);
            let expandedAny = false;
            if (regularNeighbors.length > 0 && slotsLeft > 0) {
              selected = [...selected, ...regularNeighbors.slice(0, slotsLeft)];
              expandedAny = true;
            }
            if (lessonNeighbors.length > 0 && lessonSlotsLeft > 0) {
              selectedLessons = [...selectedLessons, ...lessonNeighbors.slice(0, lessonSlotsLeft)];
              addedHopLesson = true;
              expandedAny = true;
            }
            hopStoppedReason = expandedAny ? "expanded" : "no_new_hits";
          }
        } catch (err) {
          hopStoppedReason = "timeout_or_error";
          console.warn(
            `[psyber] recall 1-hop link expansion failed/timed out, keeping hop-0 results:`,
            (err as Error).message,
          );
        }
      }
    }
  } else if (!multiHopCfg.enabled) {
    hopStoppedReason = "disabled";
  } else if (selected.length >= 5) {
    hopStoppedReason = "full";
  } else if (
    usedDecisionGate &&
    !timedOut &&
    gateScore !== null &&
    (gateScore >= gateThreshold || callbackBypassedGate) &&
    budget - hop0EstimatedChars < 160
  ) {
    hopStoppedReason = "budget_full";
  }

  // Step 3: 字符预算裁剪与留痕落库（原话切片使用独立紧凑预算；lessons/ 在 hybrid 模式下高置信结构化/显式活动命中走 Segment 2 lesson_pin，其余走 <lesson_hints>）
  const recalled: RecalledCard[] = [];
  const recalledLessonPins: RecalledLessonPin[] = [];
  const recalledLessonHints: RecalledCard[] = [];
  const recalledVerbatim: RecalledVerbatim[] = [];
  const lines: string[] = [];
  const lessonHintLines: string[] = [];
  let usedChars = 0;

  for (const cand of selected) {
    const rendered = await renderEntryForCandidate(cand, budget - usedChars);
    if (!rendered) break;

    lines.push(rendered.entry);
    usedChars += rendered.entry.length + 1;

    recalled.push({
      path: cand.row.path,
      title: cand.row.title,
      space: cand.row.space,
      kind: cand.row.kind,
      track: cand.track,
      semScore: cand.semScore,
      kwScore: cand.kwScore,
      rerankScore: cand.rerankScore,
      finalScore: cand.finalScore,
      updatedAt: cand.row.updated_at,
      excerpt: rendered.excerpt,
    });
  }

  if (useLessonHints && selectedLessons.length > 0) {
    for (const cand of selectedLessons) {
      const normPath = normalizeLessonPath(cand.row.path, dataDir) ?? cand.row.path;
      const rawTitle = redactSecrets(cand.row.title.replace(/\s+/g, " ").trim()).text;
      const clippedTitle = clipForGate(rawTitle, 60);

      const qualifiesForPin =
        allowLessonPin &&
        recalledLessonPins.length < MAX_LESSON_PINS &&
        (cand.manualSlotMatched === true || cand.explicitActivityMatched === true) &&
        cand.rerankScore !== null &&
        cand.rerankScore >= directPinThreshold;

      if (qualifiesForPin) {
        const rawBody = await readCardBody(cand.row.path);
        const safeBody = rawBody ? sanitizePinnedLessonBody(rawBody) : "";
        if (safeBody.length > 0) {
          recalledLessonPins.push({
            path: normPath,
            title: clippedTitle,
            space: cand.row.space,
            kind: cand.row.kind,
            track: "lesson_pin",
            semScore: cand.semScore,
            kwScore: cand.kwScore,
            rerankScore: cand.rerankScore,
            finalScore: cand.finalScore,
            updatedAt: cand.row.updated_at,
            excerpt: clipForGate(safeBody.replace(/\s+/g, " "), 180),
            body: safeBody,
          });
          continue;
        }
      }

      if (recalledLessonHints.length >= MAX_LESSON_HINTS) continue;
      const safePath = escapePromptXml(redactSecrets(normPath).text);
      const safeTitle = escapePromptXml(clippedTitle);
      const rawWhen = redactSecrets((cand.row.when_to_recall ?? "").replace(/\s+/g, " ").trim()).text;
      const clippedWhen = rawWhen ? clipForGate(rawWhen, 80) : "";
      const hintLine = clippedWhen
        ? `- ${safePath} | ${safeTitle} | 何时想起：${escapePromptXml(clippedWhen)}`
        : `- ${safePath} | ${safeTitle}`;
      lessonHintLines.push(hintLine);
      recalledLessonHints.push({
        path: normPath,
        title: clippedTitle,
        space: cand.row.space,
        kind: cand.row.kind,
        track: "lesson_hint",
        semScore: cand.semScore,
        kwScore: cand.kwScore,
        rerankScore: cand.rerankScore,
        finalScore: cand.finalScore,
        updatedAt: cand.row.updated_at,
        excerpt: clippedWhen ? `何时想起：${clippedWhen}` : "",
      });
    }
  }

  if (selectedVerbatim.length > 0 && verbatimCfg.charBudget > 0 && verbatimCfg.maxItems > 0) {
    let usedVerbatimChars = 0;
    for (const v of selectedVerbatim.slice(0, verbatimCfg.maxItems)) {
      const remaining = verbatimCfg.charBudget - usedVerbatimChars;
      if (remaining < 60) break;
      const seqTag = v.startSeq === v.endSeq ? `#${v.startSeq}` : `#${v.startSeq}–#${v.endSeq}`;
      const header = `- [历史原话 · ${v.whenLabel}] (${seqTag})\n  `;
      const bodyBudget = remaining - header.length - 1;
      if (bodyBudget < 24) break;
      const body =
        v.snippet.length <= bodyBudget
          ? v.snippet
          : `${v.snippet.slice(0, Math.max(16, bodyBudget - 1))}…`;
      const entry = `${header}${escapePromptXml(body)}`;
      lines.push(entry);
      usedVerbatimChars += entry.length + 1;
      recalledVerbatim.push({ ...v, snippet: body });
    }
  }

  if (
    hopStoppedReason === "expanded" &&
    !recalled.some((r) => r.track === "linked_hop") &&
    !addedHopLesson
  ) {
    hopStoppedReason = "budget_full";
  }

  const situationStatesJson = formatSituationStatesJson();
  if (
    recalled.length > 0 ||
    recalledLessonPins.length > 0 ||
    recalledLessonHints.length > 0 ||
    recalledVerbatim.length > 0
  ) {
    const insert = db.query(
      `INSERT INTO recall_traces (
        turn_id, session_id, query, activity_hint, card_path,
        track, sem_score, kw_score, rerank_score, final_score, excerpt, situation_states, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const touchAccess = db.query(
      `UPDATE card_index
       SET access_count = access_count + 1,
           last_accessed = CASE WHEN last_accessed IS NULL OR last_accessed < ? THEN ? ELSE last_accessed END
       WHERE path = ?`,
    );
    const tx = db.transaction(() => {
      for (const item of recalled) {
        insert.run(
          turnId,
          sessionId,
          query,
          matchedActivitySlug,
          item.path,
          item.track,
          item.semScore,
          item.kwScore,
          item.rerankScore ?? null,
          item.finalScore,
          item.excerpt || null,
          situationStatesJson,
          nowMs,
        );
        touchAccess.run(nowMs, nowMs, item.path);
      }
      for (const item of recalledLessonPins) {
        // hybrid lesson_pin 随全文静默固化进 Segment 2，同步累加 access_count 与 last_accessed
        insert.run(
          turnId,
          sessionId,
          query,
          currentSituationActivityTag,
          item.path,
          "lesson_pin",
          item.semScore,
          item.kwScore,
          item.rerankScore ?? null,
          item.finalScore,
          item.excerpt || null,
          situationStatesJson,
          nowMs,
        );
        touchAccess.run(nowMs, nowMs, item.path);
      }
      for (const item of recalledLessonHints) {
        // <lesson_hints> 仅递送索引提示，不提前累加 card_index.access_count（仅在主动 read 时由 MemoryTools.read 计数）；
        // activity_hint 在 lesson_hint 轨记录归一化多活动键（如 "cinema,listening"）以支持同情境退避重放，普通卡维持 matchedActivitySlug
        insert.run(
          turnId,
          sessionId,
          query,
          currentSituationActivityTag,
          item.path,
          "lesson_hint",
          item.semScore,
          item.kwScore,
          item.rerankScore ?? null,
          item.finalScore,
          item.excerpt || null,
          situationStatesJson,
          nowMs,
        );
      }
      for (const v of recalledVerbatim) {
        insert.run(
          turnId,
          sessionId,
          query,
          matchedActivitySlug,
          `${VERBATIM_PATH_PREFIX}${v.anchorSeq}`,
          "verbatim_event",
          0,
          v.kwScore,
          v.rerankScore,
          v.rerankScore,
          v.snippet || null,
          situationStatesJson,
          nowMs,
        );
      }
    });
    tx();
  }

  const allRecalledItems = [...recalled, ...recalledLessonPins, ...recalledLessonHints];
  const totalRecalledCount = allRecalledItems.length + recalledVerbatim.length;
  // 按 Step 3 真实递送结果修正候选日志轨道（防超过 MAX_LESSON_PINS 上限或空正文回退时错标为 lesson_pin）
  if (lastTopCandidates.length > 0 && useLessonHints) {
    const actualPinnedPaths = new Set(recalledLessonPins.map((p) => p.path));
    lastTopCandidates = lastTopCandidates.map((entry) => {
      if (entry.track === "lesson_pin" && !actualPinnedPaths.has(entry.path)) {
        return { ...entry, track: "lesson_hint" };
      }
      if (entry.track === "lesson_hint" && actualPinnedPaths.has(entry.path)) {
        return { ...entry, track: "lesson_pin" };
      }
      return entry;
    });
  }
  const renderedParts: string[] = [];
  if (lines.length > 0) {
    renderedParts.push(
      `<recalled_memories note="系统按当前话题检索到的历史笔记片段与原话记录，仅供自然参考，并非必须提及的清单">\n${lines.join("\n")}\n</recalled_memories>`,
    );
  }
  if (lessonHintLines.length > 0) {
    renderedParts.push(
      `<lesson_hints note="以下是与当前情境或话题可能相关的经验索引；仅当此刻确实用得上时主动 read 查看全文（读过一次即留在当前会话中），用不上直接忽略">\n${lessonHintLines.join("\n")}\n</lesson_hints>`,
    );
  }
  if (decisionTimedOut) {
    renderedParts.push(DECISION_TIMEOUT_RECALL_NOTICE);
  }
  const renderedBlock = renderedParts.length > 0 ? renderedParts.join("\n") : null;

  const outcome: RecallOutcome =
    totalRecalledCount > 0
      ? "recalled"
      : decisionTimedOut
        ? "decision_timeout"
        : (allValidNonCore.length === 0 && lastTopCandidates.length === 0) ||
            lastTopCandidates.length === 0
          ? "empty_pool"
          : "filtered_out";
  persistRecallLog({
    outcome,
    gateScore,
    usedDecisionGate,
    callbackBypassedGate,
    timedOut,
    timeFilterApplied,
    recalledCount: totalRecalledCount,
  });

  const hasDetectedStates =
    detectedSituationStates.mood.length > 0 || detectedSituationStates.situation.length > 0;
  return {
    skipped: false,
    items: allRecalledItems,
    ...(recalledLessonPins.length > 0 ? { lessonPins: recalledLessonPins } : {}),
    ...(recalledLessonHints.length > 0 ? { lessonHints: recalledLessonHints } : {}),
    ...(hasDetectedStates ? { detectedSituationStates } : {}),
    ...(recalledVerbatim.length > 0 ? { verbatimItems: recalledVerbatim } : {}),
    renderedBlock,
    gateScore,
    timedOut,
    usedDecisionGate,
    hopCount,
    hopStoppedReason,
    sufficiencyScore,
    ...(callbackBypassedGate ? { callbackBypassedGate: true } : {}),
    ...(timeFilterApplied ? { timeFilterApplied } : {}),
  };
}

export function cloneTurnRecallTraces(
  db: Database,
  sourceTurnId: string,
  targetTurnId: string,
  nowMs: number,
): number {
  if (!sourceTurnId || !targetTurnId || sourceTurnId === targetTurnId) return 0;
  const rows = db
    .query(
      `SELECT session_id, query, activity_hint, card_path, track,
              sem_score, kw_score, rerank_score, final_score, excerpt, situation_states
       FROM recall_traces
       WHERE turn_id = ?
       ORDER BY id ASC`,
    )
    .all(sourceTurnId) as Array<{
    session_id: string;
    query: string;
    activity_hint: string | null;
    card_path: string;
    track: string;
    sem_score: number;
    kw_score: number;
    rerank_score: number | null;
    final_score: number;
    excerpt: string | null;
    situation_states: string | null;
  }>;
  if (rows.length === 0) return 0;
  const existing = db
    .query("SELECT 1 FROM recall_traces WHERE turn_id = ? LIMIT 1")
    .get(targetTurnId);
  if (existing) return rows.length;
  const insert = db.query(
    `INSERT INTO recall_traces (
      turn_id, session_id, query, activity_hint, card_path,
      track, sem_score, kw_score, rerank_score, final_score, excerpt, situation_states, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const tx = db.transaction(() => {
    for (const r of rows) {
      insert.run(
        targetTurnId,
        r.session_id,
        r.query,
        r.activity_hint,
        r.card_path,
        r.track,
        r.sem_score,
        r.kw_score,
        r.rerank_score,
        r.final_score,
        r.excerpt,
        r.situation_states,
        nowMs,
      );
    }
  });
  tx();
  return rows.length;
}

function formatLocalMonthDay(tsMs: number, timeZone?: string): string {
  const formatWith = (tz?: string) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      ...(tz ? { timeZone: tz } : {}),
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(tsMs));
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    return m && d ? `${m}-${d}` : "";
  };
  try {
    return formatWith(timeZone || "UTC");
  } catch {
    return formatWith("UTC");
  }
}

export function getTurnRecallTraces(
  db: Database,
  turnId: string,
  opts?: { dataDir?: string; timeZone?: string },
): Array<{
  cardPath: string;
  title: string;
  track: string;
  semScore: number;
  kwScore: number;
  rerankScore: number | null;
  finalScore: number;
  excerpt: string;
  fullContent?: string;
  feedback?: string;
  situationStates?: DetectedSituationStates;
}> {
  const rows = db
    .query(
      `SELECT r.card_path, COALESCE(c.title, r.card_path) AS title,
              r.track, r.sem_score, r.kw_score, r.rerank_score, r.final_score,
              r.excerpt, r.situation_states,
              (SELECT f.verdict FROM recall_feedback f
               WHERE f.turn_id = r.turn_id AND f.card_path = r.card_path
               ORDER BY f.id DESC LIMIT 1) AS feedback
       FROM recall_traces r
       LEFT JOIN card_index c ON c.path = r.card_path
       WHERE r.turn_id = ?
       ORDER BY r.id ASC`,
    )
    .all(turnId) as Array<{
    card_path: string;
    title: string;
    track: string;
    sem_score: number;
    kw_score: number;
    rerank_score: number | null;
    final_score: number;
    excerpt: string | null;
    situation_states: string | null;
    feedback: string | null;
  }>;

  return rows.map((r) => {
    let title = r.title;
    let excerpt = (r.excerpt ?? "").trim();
    let fullContent: string | undefined;

    if (r.card_path.startsWith(VERBATIM_PATH_PREFIX)) {
      const anchorSeq = Number(r.card_path.slice(VERBATIM_PATH_PREFIX.length));
      const validSeq = Number.isInteger(anchorSeq) && anchorSeq > 0;
      title = validSeq ? `历史原话 #${anchorSeq}` : "历史原话";
      if (validSeq) {
        const anchor = db
          .query(
            `SELECT session_id, seq, role, content, created_at
             FROM events
             WHERE seq = ? AND status = 'active'
               AND role IN ('user', 'assistant')
               AND kind IN ('chat', 'wake', 'door_note')
               AND content != '[SILENT]'
             LIMIT 1`,
          )
          .get(anchorSeq) as {
          session_id: string;
          seq: number;
          role: string;
          content: string;
          created_at: number;
        } | null;
        if (anchor) {
          const md = formatLocalMonthDay(anchor.created_at, opts?.timeZone);
          if (md) title = `历史原话 · ${md} #${anchorSeq}`;
          const around = db
            .query(
              `SELECT seq, role, content
               FROM events
               WHERE session_id = ? AND status = 'active'
                 AND role IN ('user', 'assistant')
                 AND kind IN ('chat', 'wake', 'door_note')
                 AND content != '[SILENT]'
                 AND seq BETWEEN ? AND ?
               ORDER BY seq ASC`,
            )
            .all(anchor.session_id, Math.max(1, anchorSeq - 2), anchorSeq + 2) as Array<{
            seq: number;
            role: string;
            content: string;
          }>;
          const formatEventLine = (ev: { seq: number; role: string; content: string }, mark: boolean) => {
            const speaker = ev.role === "assistant" ? "Psyber" : "对方";
            const safeText = clipForGate(redactSecrets(ev.content).text.replace(/\s+/g, " ").trim(), 600);
            const prefix = mark ? "▶ " : "";
            return `${prefix}[#${ev.seq}] ${speaker}：${safeText}`;
          };
          if (around.length > 0) {
            fullContent = around.map((ev) => formatEventLine(ev, ev.seq === anchorSeq)).join("\n");
          }
          if (!excerpt) {
            const near = around.filter((ev) => Math.abs(ev.seq - anchorSeq) <= 1);
            const joined = (near.length > 0 ? near : [anchor])
              .map((ev) => {
                const speaker = ev.role === "assistant" ? "Psyber" : "对方";
                const safeText = clipForGate(redactSecrets(ev.content).text.replace(/\s+/g, " ").trim(), 200);
                return `${speaker}：${safeText}`;
              })
              .join(" / ");
            excerpt = clipForGate(joined, 360);
          }
        }
      }
      if (!fullContent && excerpt) {
        fullContent = excerpt;
      }
    } else if (opts?.dataDir) {
      const safeFile = resolveSafeMemoryCardFile(opts.dataDir, r.card_path);
      if (safeFile) {
        try {
          const raw = fsSync.readFileSync(safeFile, "utf8");
          const body = redactSecrets(stripFrontmatter(raw)).text.trim();
          if (body) {
            if (!excerpt) {
              excerpt = clipForGate(body.replace(/\s+/g, " "), 360);
            }
            fullContent = body.length > 4000 ? `${body.slice(0, 3999)}…` : body;
          }
        } catch {
          // 忽略卡片已被删除或不可读的情况
        }
      }
    }

    const situationStates = parseSituationStatesJson(r.situation_states);
    return {
      cardPath: r.card_path,
      title,
      track: r.track,
      semScore: r.sem_score,
      kwScore: r.kw_score,
      rerankScore: r.rerank_score,
      finalScore: r.final_score,
      excerpt,
      ...(fullContent ? { fullContent } : {}),
      ...(r.feedback ? { feedback: r.feedback } : {}),
      ...(situationStates ? { situationStates } : {}),
    };
  });
}

export type RecallOutcome =
  | "recalled"
  | "skipped_blank"
  | "skipped_gate"
  | "decision_timeout"
  | "empty_pool"
  | "filtered_out";

export interface TurnRecallLog {
  turnId: string;
  sessionId: string;
  query: string;
  outcome: RecallOutcome;
  gateScore: number | null;
  usedDecisionGate: boolean;
  callbackBypassedGate: boolean;
  timedOut: boolean;
  timeFilter: { startDay: string; endDay: string; fallbackToFull: boolean } | null;
  topCandidates: Array<{
    path: string;
    title: string;
    track: string;
    semScore: number;
    kwScore: number;
    rerankScore: number | null;
  }>;
  recalledCount: number;
  situationStates?: DetectedSituationStates | null;
  createdAt: number;
}

export function getTurnRecallLog(db: Database, turnId: string): TurnRecallLog | null {
  type RecallLogRow = {
    turn_id: string;
    session_id: string;
    query: string;
    outcome: string;
    gate_score: number | null;
    used_decision_gate: number;
    callback_bypassed_gate: number;
    timed_out: number;
    time_filter_json: string | null;
    top_candidates_json: string | null;
    recalled_count: number;
    situation_states_json: string | null;
    created_at: number;
  };
  let row: RecallLogRow | null = null;
  try {
    row = db
      .query(
        `SELECT turn_id, session_id, query, outcome, gate_score,
                used_decision_gate, callback_bypassed_gate, timed_out,
                time_filter_json, top_candidates_json, recalled_count, situation_states_json, created_at
         FROM recall_logs
         WHERE turn_id = ?`,
      )
      .get(turnId) as RecallLogRow | null;
  } catch {
    return null;
  }
  if (!row) return null;
  let timeFilter: TurnRecallLog["timeFilter"] = null;
  if (row.time_filter_json) {
    try {
      timeFilter = JSON.parse(row.time_filter_json) as TurnRecallLog["timeFilter"];
    } catch {
      timeFilter = null;
    }
  }
  let topCandidates: TurnRecallLog["topCandidates"] = [];
  if (row.top_candidates_json) {
    try {
      const parsed = JSON.parse(row.top_candidates_json);
      if (Array.isArray(parsed)) topCandidates = parsed;
    } catch {
      topCandidates = [];
    }
  }
  const situationStates = parseSituationStatesJson(row.situation_states_json);
  return {
    turnId: row.turn_id,
    sessionId: row.session_id,
    query: row.query,
    outcome: row.outcome as RecallOutcome,
    gateScore: row.gate_score,
    usedDecisionGate: row.used_decision_gate === 1,
    callbackBypassedGate: row.callback_bypassed_gate === 1,
    timedOut: row.timed_out === 1,
    timeFilter,
    topCandidates,
    recalledCount: row.recalled_count,
    ...(situationStates ? { situationStates } : {}),
    createdAt: row.created_at,
  };
}

export interface RecallMistakeRecord {
  id: number;
  turnId: string;
  sessionId: string | null;
  query: string;
  recentTurns: RecallTurnContext[];
  cardPath: string;
  cardTitle: string;
  cardExcerptSnapshot: string;
  snapshotCommit: string | null;
  verdict: "noisy" | "missed";
  note: string | null;
  /** 原对话轮次时间戳（回放时钟基准；旧记录缺省回落至 createdAt） */
  turnCreatedAt: number;
  createdAt: number;
}

function resolveMemoryGitHead(dataDir?: string): string | null {
  if (!dataDir) return null;
  try {
    const proc = Bun.spawnSync(["git", "-C", path.join(dataDir, "memory"), "rev-parse", "HEAD"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) return null;
    const head = new TextDecoder().decode(proc.stdout).trim();
    return /^[0-9a-f]{7,40}$/i.test(head) ? head : null;
  } catch {
    return null;
  }
}

function resolveSafeMemoryCardFile(dataDir: string, cardPath: string): string | null {
  if (
    !cardPath ||
    cardPath.includes("\0") ||
    cardPath.includes("\\") ||
    path.isAbsolute(cardPath) ||
    cardPath.split("/").some((seg) => seg === "..") ||
    !cardPath.endsWith(".md")
  ) {
    return null;
  }
  const memoryRoot = path.resolve(dataDir, "memory");
  const candidate = path.resolve(memoryRoot, cardPath);
  if (!candidate.startsWith(memoryRoot + path.sep)) return null;
  try {
    const realRoot = fsSync.realpathSync(memoryRoot);
    const realTarget = fsSync.realpathSync(candidate);
    if (!realTarget.startsWith(realRoot + path.sep)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

function captureRecallMistakeSnapshot(
  db: Database,
  input: {
    turnId: string;
    cardPath?: string;
    verdict: "noisy" | "missed";
    note?: string;
    nowMs: number;
    dataDir?: string;
  },
): void {
  try {
    const logRow = db
      .query("SELECT session_id, query, created_at FROM recall_logs WHERE turn_id = ? LIMIT 1")
      .get(input.turnId) as { session_id: string; query: string; created_at: number } | null;
    const traceRow = !logRow
      ? (db
          .query("SELECT session_id, query, created_at FROM recall_traces WHERE turn_id = ? LIMIT 1")
          .get(input.turnId) as { session_id: string; query: string; created_at: number } | null)
      : null;
    const userEv = db
      .query(
        `SELECT seq, session_id, content, created_at FROM events
         WHERE turn_id = ? AND role = 'user' AND status = 'active'
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(input.turnId) as { seq: number; session_id: string; content: string; created_at: number } | null;

    const sessionId = logRow?.session_id ?? traceRow?.session_id ?? userEv?.session_id ?? null;
    const queryText = logRow?.query ?? traceRow?.query ?? userEv?.content ?? "";
    const turnCreatedAt = logRow?.created_at ?? traceRow?.created_at ?? userEv?.created_at ?? input.nowMs;

    const recentTurns: RecallTurnContext[] = [];
    if (userEv && sessionId) {
      const prevRows = db
        .query(
          `SELECT role, content FROM events
           WHERE session_id = ? AND seq < ? AND status = 'active'
             AND kind = 'chat' AND role IN ('user', 'assistant')
           ORDER BY seq DESC LIMIT 4`,
        )
        .all(sessionId, userEv.seq) as Array<{ role: "user" | "assistant"; content: string }>;
      for (const r of prevRows.reverse()) {
        recentTurns.push({ role: r.role, content: clipForGate(r.content, 240) });
      }
    }

    const cardPath = (input.cardPath ?? "").trim();
    let cardTitle = cardPath;
    let cardExcerptSnapshot = "";
    if (cardPath.startsWith(VERBATIM_PATH_PREFIX)) {
      const anchorSeq = Number(cardPath.slice(VERBATIM_PATH_PREFIX.length));
      cardTitle = `历史原话 #${Number.isInteger(anchorSeq) && anchorSeq > 0 ? anchorSeq : "?"}`;
      if (Number.isInteger(anchorSeq) && anchorSeq > 0) {
        const ev = db
          .query(
            `SELECT role, content, status FROM events
             WHERE seq = ? AND status = 'active' LIMIT 1`,
          )
          .get(anchorSeq) as { role: string; content: string; status: string } | null;
        if (ev) {
          const speaker = ev.role === "assistant" ? "我" : "对方";
          const safeText = clipForGate(redactSecrets(ev.content).text.replace(/\s+/g, " "), 360);
          cardExcerptSnapshot = `${speaker}：${safeText}`;
        }
      }
    } else if (cardPath) {
      const cardRow = db
        .query("SELECT title FROM card_index WHERE path = ? LIMIT 1")
        .get(cardPath) as { title: string } | null;
      if (cardRow?.title) cardTitle = cardRow.title;
      if (input.dataDir) {
        const safeFile = resolveSafeMemoryCardFile(input.dataDir, cardPath);
        if (safeFile) {
          try {
            const raw = fsSync.readFileSync(safeFile, "utf8");
            cardExcerptSnapshot = clipForGate(stripFrontmatter(raw).replace(/\s+/g, " "), 400);
          } catch {
            cardExcerptSnapshot = "";
          }
        }
      }
    }

    const snapshotCommit = resolveMemoryGitHead(input.dataDir);
    db.query(
      `INSERT OR IGNORE INTO recall_mistakes (
        turn_id, session_id, query, recent_turns_json,
        card_path, card_title, card_excerpt_snapshot, snapshot_commit,
        verdict, note, turn_created_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.turnId,
      sessionId,
      queryText,
      JSON.stringify(recentTurns),
      cardPath,
      cardTitle,
      cardExcerptSnapshot,
      snapshotCommit,
      input.verdict,
      input.note ?? null,
      turnCreatedAt,
      input.nowMs,
    );
  } catch (err) {
    console.warn("[psyber] recall_mistakes snapshot failed:", (err as Error).message);
  }
}

export function listRecallMistakes(db: Database, limit = 100): RecallMistakeRecord[] {
  const capped = Math.max(1, Math.min(500, Math.floor(limit)));
  let rows: Array<{
    id: number;
    turn_id: string;
    session_id: string | null;
    query: string;
    recent_turns_json: string;
    card_path: string;
    card_title: string;
    card_excerpt_snapshot: string;
    snapshot_commit: string | null;
    verdict: string;
    note: string | null;
    turn_created_at: number | null;
    created_at: number;
  }> = [];
  try {
    rows = db
      .query(
        `SELECT id, turn_id, session_id, query, recent_turns_json,
                card_path, card_title, card_excerpt_snapshot, snapshot_commit,
                verdict, note, turn_created_at, created_at
         FROM recall_mistakes
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(capped) as typeof rows;
  } catch {
    return [];
  }
  return rows.map((r) => {
    let recentTurns: RecallTurnContext[] = [];
    try {
      const parsed = JSON.parse(r.recent_turns_json);
      if (Array.isArray(parsed)) recentTurns = parsed;
    } catch {
      recentTurns = [];
    }
    return {
      id: r.id,
      turnId: r.turn_id,
      sessionId: r.session_id,
      query: r.query,
      recentTurns,
      cardPath: r.card_path,
      cardTitle: r.card_title,
      cardExcerptSnapshot: r.card_excerpt_snapshot,
      snapshotCommit: r.snapshot_commit,
      verdict: r.verdict === "missed" ? "missed" : "noisy",
      note: r.note,
      turnCreatedAt: r.turn_created_at ?? r.created_at,
      createdAt: r.created_at,
    };
  });
}

export function saveRecallFeedback(
  db: Database,
  input: {
    turnId: string;
    cardPath?: string;
    verdict: "useful" | "noisy" | "missed";
    note?: string;
    nowMs: number;
    dataDir?: string;
  },
): number {
  const normalizedCardPath = input.cardPath
    ? (normalizeLessonPath(input.cardPath, input.dataDir) ?? input.cardPath)
    : undefined;
  const res = db
    .query(
      `INSERT INTO recall_feedback (turn_id, card_path, verdict, note, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(input.turnId, normalizedCardPath ?? null, input.verdict, input.note ?? null, input.nowMs);
  if (input.verdict === "noisy" || input.verdict === "missed") {
    captureRecallMistakeSnapshot(db, {
      turnId: input.turnId,
      cardPath: normalizedCardPath,
      verdict: input.verdict,
      note: input.note,
      nowMs: input.nowMs,
      dataDir: input.dataDir,
    });
  }
  return Number(res.lastInsertRowid);
}
