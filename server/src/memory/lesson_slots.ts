/**
 * `lessons/` 情境槽位（`when_mood` / `when_situation` / `when_activity` / `when_time` / `when_perception`）、
 * 0-token 自动触发标签提取与匹配语义（Spec 14 §3.3 & §5.1–§5.2）的单一真相源。
 *
 * 为什么是枚举 + 宽松自动提取双层设计：
 * - 门控判出「对方此刻低落」后，需要确定字段去精确对上卡片（严格同字段 OR / 跨字段 AND）；
 * - 未手写槽位的普通经验卡由索引层从 `when_to_recall` 原文 0-token 自动提取宽松标签，
 *   只用于把卡片拉入 `situation_lesson` 候选池，绝不参与跨字段 AND 拦截（守住 NG-2）。
 *
 * 维护规则：新增取值可以随时加；改名或删除必须同时迁移存量卡（否则旧卡静默失配）。
 * `prompts/_memory-schema.md` 与 `prompts/recall-gate.md` 中的取值列表由测试保证与此处一致。
 */

export const LESSON_MOOD_VALUES = ["low", "irritated", "anxious", "tired", "unwell"] as const;

export const LESSON_SITUATION_VALUES = [
  "conflict",
  "venting",
  "seeking_help",
  "sharing_news",
  "leaving",
] as const;

export const LESSON_TIME_VALUES = [
  "late_night",
  "morning",
  "afternoon",
  "evening",
  "workday",
  "offday",
] as const;

export type LessonMood = (typeof LESSON_MOOD_VALUES)[number];
export type LessonSituation = (typeof LESSON_SITUATION_VALUES)[number];
export type LessonTimeSlot = (typeof LESSON_TIME_VALUES)[number];

/** Spec 14 §5.2 硬事实槽位键名 */
const HARD_FACT_SLOT_KEYS = ["when_activity", "when_time", "when_perception"] as const;

const MOOD_SET: ReadonlySet<string> = new Set(LESSON_MOOD_VALUES);
const SITUATION_SET: ReadonlySet<string> = new Set(LESSON_SITUATION_VALUES);
const TIME_SET: ReadonlySet<string> = new Set(LESSON_TIME_VALUES);

export interface LessonSlots {
  mood: LessonMood[];
  situation: LessonSituation[];
  /** 枚举外取值，形如 `when_mood: sad`；索引与匹配一律忽略，只用于软提醒。 */
  unknown: string[];
  /** 是否填了任一非空硬事实槽位（when_activity / when_time / when_perception）。 */
  hasHardFactSlots: boolean;
}

export interface LessonTriggerTags {
  activities?: string[];
  times?: LessonTimeSlot[];
  perceptions?: string[];
  moods?: LessonMood[];
  situations?: LessonSituation[];
}

export interface LessonSituationTriggers {
  /** 手写结构化槽位（严格同字段 OR / 跨字段 AND） */
  manual?: LessonTriggerTags;
  /** 从 `when_to_recall` 0-token 自动提取的宽松候选标签（仅用于候选拉入，绝不参与跨字段 AND 拦截） */
  auto?: LessonTriggerTags;
}

/** 传给 `recallMemories()` 的情境上下文（Spec 14 §5.1，严格隔离仅用于 `lessons/` 召回） */
export interface RecallSituationContext {
  timeSlot: "late_night" | "morning" | "afternoon" | "evening";
  dayType: "workday" | "offday";
  timeLabel: string;
  activities: string[];
  perceptionSummary?: string | null;
  perceptionTags?: string[];
  /** 由当轮 Decision 门控高置信判出的情绪枚举（0 额外往返；降级时为空） */
  mood?: LessonMood[];
  /** 由当轮 Decision 门控高置信判出的互动局面枚举（0 额外往返；降级时为空） */
  situation?: LessonSituation[];
}

export interface DetectedSituationStates {
  mood: LessonMood[];
  situation: LessonSituation[];
}

export interface LessonTriggerMatchResult {
  hasManualSlots: boolean;
  /** 所有已填写的手写槽位均满足（同字段 OR、跨字段 AND） */
  manualMatched: boolean;
  /** 手写槽位存在至少一项当前未满足（用于阻止严格手写条件未成立时误拉入或误 pin） */
  manualBlocked: boolean;
  /** 自动提取标签中至少命中 1 项（宽松候选拉入；手写阻塞时为 false） */
  autoMatched: boolean;
  /** 自动标签是否仅命中了宽泛时段（times），不含活动/感知/情绪/局面 */
  autoTimeOnly: boolean;
  /** 命中的标签明细（用于排序优先级与调试） */
  matchedTags: string[];
  /** 是否命中了当前显式活跃活动（供 hybrid `lesson_pin` 判定） */
  explicitActivityMatched: boolean;
}

function toStringList(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  const items = Array.isArray(value) ? value : [value];
  const out: string[] = [];
  for (const item of items) {
    if (item === null || item === undefined) continue;
    const norm = String(item).trim().toLowerCase();
    if (norm && !out.includes(norm)) out.push(norm);
  }
  return out;
}

/**
 * 归一化活动别名：运行时伴看插件 slug 为 `cinema`，Spec 14 约定与手写槽位常用 `cowatch`，
 * 统一折算为 `cowatch` 确保两侧无感对齐。
 */
export function normalizeLessonActivity(raw: string): string {
  const norm = raw.trim().toLowerCase();
  if (norm === "cinema" || norm === "co-watch" || norm === "cowatching") return "cowatch";
  return norm;
}

function normalizeTimeSlotValue(raw: string): LessonTimeSlot | null {
  const norm = raw.trim().toLowerCase();
  if (TIME_SET.has(norm)) return norm as LessonTimeSlot;
  if (norm === "weekend" || norm === "holiday") return "offday";
  return null;
}

function compactTriggerTags(tags: LessonTriggerTags): LessonTriggerTags | undefined {
  const out: LessonTriggerTags = {};
  if (tags.activities && tags.activities.length > 0) out.activities = tags.activities;
  if (tags.times && tags.times.length > 0) out.times = tags.times;
  if (tags.perceptions && tags.perceptions.length > 0) out.perceptions = tags.perceptions;
  if (tags.moods && tags.moods.length > 0) out.moods = tags.moods;
  if (tags.situations && tags.situations.length > 0) out.situations = tags.situations;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * 宽容解析（NG-2：不因格式微瑕拒写或回滚）：单个字符串自动包为数组、大小写归一、去重；
 * 未知取值收进 `unknown` 交给软提醒，不抛错。
 */
export function parseLessonSlots(raw: Record<string, unknown>): LessonSlots {
  const mood: LessonMood[] = [];
  const situation: LessonSituation[] = [];
  const unknown: string[] = [];
  for (const v of toStringList(raw.when_mood)) {
    if (MOOD_SET.has(v)) mood.push(v as LessonMood);
    else unknown.push(`when_mood: ${v}`);
  }
  for (const v of toStringList(raw.when_situation)) {
    if (SITUATION_SET.has(v)) situation.push(v as LessonSituation);
    else unknown.push(`when_situation: ${v}`);
  }
  const hasHardFactSlots = HARD_FACT_SLOT_KEYS.some((k) => toStringList(raw[k]).length > 0);
  return { mood, situation, unknown, hasHardFactSlots };
}

export function hasValidLessonSlots(slots: LessonSlots | null | undefined): boolean {
  return Boolean(slots && (slots.mood.length > 0 || slots.situation.length > 0));
}

/** 情绪/局面槽位的规范化签名（排序后拼接），用于判断两张卡槽位是否完全相同；无合法槽位返回 null。 */
export function lessonSlotSignature(slots: LessonSlots | null | undefined): string | null {
  if (!slots || !hasValidLessonSlots(slots)) return null;
  return `mood=${[...slots.mood].sort().join(",")};situation=${[...slots.situation].sort().join(",")}`;
}

/** 解析 `lessons/` Frontmatter 中所有手写结构化槽位（when_activity / when_time / when_perception / when_mood / when_situation） */
export function parseManualLessonTriggers(raw: Record<string, unknown>): LessonTriggerTags | undefined {
  const slots = parseLessonSlots(raw);
  const activities: string[] = [];
  for (const v of toStringList(raw.when_activity)) {
    const norm = normalizeLessonActivity(v);
    if (norm && !activities.includes(norm)) activities.push(norm);
  }
  const times: LessonTimeSlot[] = [];
  for (const v of toStringList(raw.when_time)) {
    const norm = normalizeTimeSlotValue(v);
    if (norm && !times.includes(norm)) times.push(norm);
  }
  const perceptions: string[] = [];
  for (const v of toStringList(raw.when_perception)) {
    if (v && !perceptions.includes(v)) perceptions.push(v);
  }
  return compactTriggerTags({
    activities,
    times,
    perceptions,
    moods: slots.mood,
    situations: slots.situation,
  });
}

const AUTO_ACTIVITY_RULES: ReadonlyArray<{ tag: string; re: RegExp }> = [
  { tag: "cowatch", re: /(?:一起看|伴看|看电影|看剧|追剧|观影|cowatch|cinema)/i },
  { tag: "listening", re: /(?:听歌|放歌|听音乐|听播客|播客|唱片|一起听|listening)/i },
  { tag: "reading", re: /(?:看书|读书|阅读|书房|读小说|翻书|reading)/i },
  { tag: "writing", re: /(?:写东西|写作|写日记|写笔记|writing)/i },
];

const AUTO_TIME_RULES: ReadonlyArray<{ tag: LessonTimeSlot; re: RegExp }> = [
  { tag: "late_night", re: /(?:深夜|半夜|凌晨|熬夜|太晚|夜深|通宵|late_night)/i },
  { tag: "morning", re: /(?:早上|早晨|清晨|刚醒|起床|上午|morning)/i },
  { tag: "afternoon", re: /(?:下午|午后|午休|afternoon)/i },
  { tag: "evening", re: /(?:晚上|傍晚|晚间|夜里|下班后|evening)/i },
  { tag: "workday", re: /(?:工作日|上班日|周内|调休|补班|workday)/i },
  { tag: "offday", re: /(?:周末|休息日|放假|节假日|假期|休假|offday)/i },
];

const AUTO_PERCEPTION_RULES: ReadonlyArray<{ tag: string; re: RegExp }> = [
  { tag: "desk.coding", re: /(?:写代码|敲代码|改\s*bug|调试|编程|写程序|coding)/i },
  { tag: "desk.meeting", re: /(?:开会|会议|视频会|通话中|meeting|in_call)/i },
  { tag: "desk.writing", re: /(?:写文档|写方案|写稿|写报告)/i },
  { tag: "place.work", re: /(?:在公司|上班|办公室|工位|加班)/i },
  { tag: "place.home", re: /(?:在家|回到家|家里)/i },
  { tag: "place.transit", re: /(?:通勤|地铁|公交|在路上|开车|在车上|transit)/i },
  { tag: "place.out", re: /(?:出门|外出|在外面|旅行|出差)/i },
  { tag: "weather.rain", re: /(?:下雨|大雨|暴雨|阴雨|梅雨|雷雨|rain)/i },
  { tag: "weather.snow", re: /(?:下雪|暴雪|降雪|snow)/i },
  { tag: "weather.cold", re: /(?:降温|冷空气|很冷|寒潮|天冷)/i },
  { tag: "weather.hot", re: /(?:高温|酷暑|太热|闷热)/i },
  { tag: "phone.driving", re: /(?:开车|驾驶|driving)/i },
  { tag: "routine.bedtime", re: /(?:准备睡|睡前|插电休息|快睡了)/i },
  { tag: "routine.low_battery", re: /(?:没电|低电量|电量低)/i },
];

const AUTO_MOOD_RULES: ReadonlyArray<{ tag: LessonMood; re: RegExp }> = [
  { tag: "low", re: /(?:心情不好|低落|难过|委屈|失落|伤心|沮丧|emo|郁闷|不开心)/i },
  { tag: "irritated", re: /(?:烦躁|生气|气死|火大|窝火|暴躁|恼火|抓狂)/i },
  { tag: "anxious", re: /(?:焦虑|紧张|担心|心慌|忐忑|压力大|害怕)/i },
  { tag: "tired", re: /(?:很累|太累|好累|疲惫|犯困|很困|精力耗尽|累瘫|撑不住)/i },
  { tag: "unwell", re: /(?:生病|发烧|感冒|头疼|头痛|肚子疼|胃疼|不舒服|身体不适|疼痛)/i },
];

const AUTO_SITUATION_RULES: ReadonlyArray<{ tag: LessonSituation; re: RegExp }> = [
  { tag: "conflict", re: /(?:分歧|争论|吵架|矛盾|拌嘴|对我.*不满|不愉快|误会|冲突)/i },
  { tag: "venting", re: /(?:吐槽|倾诉|发牢骚|抱怨|倒苦水|求安慰|求共情)/i },
  { tag: "seeking_help", re: /(?:求建议|怎么办|给方案|拿主意|求助|帮我选|帮我想想)/i },
  { tag: "sharing_news", re: /(?:好消息|分享.*喜悦|炫耀|成就|新鲜事|开心事|中奖)/i },
  { tag: "leaving", re: /(?:要忙|要走|先去忙|先睡|去睡了|晚安|下线|回聊)/i },
];

const NEGATION_PREFIX_RE = /(?:不是|并非|不要在?|别在?|除了|排除|非|(?<!无)不(?:在)?)\s*$/;

/** 避免「不是一起看电影时」「不听歌」等否定语境把活动误提取进 `auto.activities` */
function hasPositiveMatch(text: string, re: RegExp): boolean {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  const globalRe = new RegExp(re.source, flags);
  let m: RegExpExecArray | null;
  while ((m = globalRe.exec(text)) !== null) {
    const before = text.slice(Math.max(0, m.index - 8), m.index);
    if (!NEGATION_PREFIX_RE.test(before)) return true;
    if (m[0].length === 0) globalRe.lastIndex += 1;
  }
  return false;
}

/**
 * 从 `lessons/` 卡片的 `when_to_recall` 原文 0-token 提取宽松候选标签（Spec 14 §5.2）。
 * 仅用于宽松拉入 `situation_lesson` 候选池，绝不参与严格的跨字段 AND 过滤。
 */
export function extractAutoLessonTriggers(whenToRecall: string | null | undefined): LessonTriggerTags | undefined {
  const text = (whenToRecall ?? "").trim();
  if (!text) return undefined;

  const activities = AUTO_ACTIVITY_RULES.filter((r) => hasPositiveMatch(text, r.re)).map((r) => r.tag);
  const times = AUTO_TIME_RULES.filter((r) => r.re.test(text)).map((r) => r.tag);
  const perceptions = AUTO_PERCEPTION_RULES.filter((r) => r.re.test(text)).map((r) => r.tag);
  const moods = AUTO_MOOD_RULES.filter((r) => r.re.test(text)).map((r) => r.tag);
  const situations = AUTO_SITUATION_RULES.filter((r) => r.re.test(text)).map((r) => r.tag);

  return compactTriggerTags({ activities, times, perceptions, moods, situations });
}

/** 构造存入 `card_index.situation_triggers` 的完整触发器对象（无任何标签时返回 null） */
export function buildLessonSituationTriggers(
  rawFrontmatter: Record<string, unknown>,
  whenToRecall: string | null | undefined,
): LessonSituationTriggers | null {
  const manual = parseManualLessonTriggers(rawFrontmatter);
  const auto = extractAutoLessonTriggers(whenToRecall);
  if (!manual && !auto) return null;
  return {
    ...(manual ? { manual } : {}),
    ...(auto ? { auto } : {}),
  };
}

/** 安全反序列化 `card_index.situation_triggers` JSON 字符串 */
export function parseStoredSituationTriggers(
  rawJson: string | null | undefined,
): LessonSituationTriggers | null {
  if (!rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const normalizeTagGroup = (rawGroup: unknown): LessonTriggerTags | undefined => {
      if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) return undefined;
      const g = rawGroup as Record<string, unknown>;
      const activities = toStringList(g.activities).map(normalizeLessonActivity);
      const times = toStringList(g.times)
        .map(normalizeTimeSlotValue)
        .filter((x): x is LessonTimeSlot => x !== null);
      const perceptions = toStringList(g.perceptions);
      const moods = toStringList(g.moods).filter((x): x is LessonMood => MOOD_SET.has(x));
      const situations = toStringList(g.situations).filter((x): x is LessonSituation =>
        SITUATION_SET.has(x),
      );
      return compactTriggerTags({
        activities: Array.from(new Set(activities)),
        times: Array.from(new Set(times)),
        perceptions: Array.from(new Set(perceptions)),
        moods: Array.from(new Set(moods)),
        situations: Array.from(new Set(situations)),
      });
    };
    const manual = normalizeTagGroup(obj.manual);
    const auto = normalizeTagGroup(obj.auto);
    if (!manual && !auto) return null;
    return {
      ...(manual ? { manual } : {}),
      ...(auto ? { auto } : {}),
    };
  } catch {
    return null;
  }
}

export function triggersUseMood(
  triggers: LessonSituationTriggers | null | undefined,
  enabledMoods?: ReadonlySet<LessonMood>,
): boolean {
  const isAllowed = (m: LessonMood) => !enabledMoods || enabledMoods.has(m);
  return Boolean(
    triggers?.manual?.moods?.some(isAllowed) || triggers?.auto?.moods?.some(isAllowed),
  );
}

export function triggersUseSituation(
  triggers: LessonSituationTriggers | null | undefined,
  enabledSituations?: ReadonlySet<LessonSituation>,
): boolean {
  const isAllowed = (s: LessonSituation) => !enabledSituations || enabledSituations.has(s);
  return Boolean(
    triggers?.manual?.situations?.some(isAllowed) ||
      triggers?.auto?.situations?.some(isAllowed),
  );
}

function hasAnyTags(tags: LessonTriggerTags | undefined): boolean {
  if (!tags) return false;
  return Boolean(
    (tags.activities && tags.activities.length > 0) ||
      (tags.times && tags.times.length > 0) ||
      (tags.perceptions && tags.perceptions.length > 0) ||
      (tags.moods && tags.moods.length > 0) ||
      (tags.situations && tags.situations.length > 0),
  );
}

/**
 * 门控尚未判定 `mood`/`situation` 前的前置硬事实剪枝：
 * 若某张卡手写了硬事实槽位（`when_activity` / `when_time` / `when_perception`）且当前硬事实已明确不满足，
 * 提前返回 true，避免把不可能成立的经验卡送入 Decision 挤占名额。
 */
export function isBlockedByHardFactManualSlots(
  triggers: LessonSituationTriggers | null | undefined,
  situation: RecallSituationContext | null | undefined,
): boolean {
  const manual = triggers?.manual;
  if (!manual || !situation) return false;

  const activeActivities = new Set(situation.activities.map(normalizeLessonActivity));
  const activeTimes = new Set<string>([situation.timeSlot, situation.dayType]);
  const activePerceptions = new Set(
    (situation.perceptionTags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
  );

  if (manual.activities && manual.activities.length > 0) {
    if (!manual.activities.some((a) => activeActivities.has(normalizeLessonActivity(a)))) {
      return true;
    }
  }
  if (manual.times && manual.times.length > 0) {
    if (!manual.times.some((t) => activeTimes.has(t))) {
      return true;
    }
  }
  if (manual.perceptions && manual.perceptions.length > 0) {
    if (!manual.perceptions.some((p) => activePerceptions.has(p.trim().toLowerCase()))) {
      return true;
    }
  }
  return false;
}

/**
 * 按 Spec 14 §5.2 规则比对单张 `lessons/` 卡与当前 `<situation>`：
 * - 手写槽位（`manual`）：严格「同字段内 OR / 已填字段间 AND」；
 *   当 `enforceMoodSituation === false`（例如 Decision 不可用降级）时，不因未判定的 mood/situation 误拦。
 * - 自动标签（`auto`）：仅用于宽松候选拉入，绝不参与跨字段 AND 过滤；若 `manual` 已阻塞则不拉入。
 */
export function matchLessonSituationTriggers(
  triggers: LessonSituationTriggers | null | undefined,
  situation: RecallSituationContext | null | undefined,
  opts?: {
    explicitActivities?: readonly string[];
    enforceMoodSituation?: boolean;
    enabledMoods?: ReadonlySet<LessonMood>;
    enabledSituations?: ReadonlySet<LessonSituation>;
  },
): LessonTriggerMatchResult {
  const manual = triggers?.manual;
  const auto = triggers?.auto;
  const hasManualSlots = hasAnyTags(manual);

  if (!situation) {
    return {
      hasManualSlots,
      manualMatched: false,
      manualBlocked: false,
      autoMatched: false,
      autoTimeOnly: false,
      matchedTags: [],
      explicitActivityMatched: false,
    };
  }

  const enforceMoodSituation = opts?.enforceMoodSituation ?? true;
  const activeActivities = new Set(situation.activities.map(normalizeLessonActivity));
  const explicitActivitySet = new Set(
    (opts?.explicitActivities ?? []).map(normalizeLessonActivity).filter(Boolean),
  );
  const activeTimes = new Set<string>([situation.timeSlot, situation.dayType]);
  const activePerceptions = new Set(
    (situation.perceptionTags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
  );
  const activeMoods = new Set<LessonMood>(
    (situation.mood ?? []).filter((m) => !opts?.enabledMoods || opts.enabledMoods.has(m)),
  );
  const activeSituations = new Set<LessonSituation>(
    (situation.situation ?? []).filter(
      (s) => !opts?.enabledSituations || opts.enabledSituations.has(s),
    ),
  );

  const matchedTags: string[] = [];
  let manualMatched = false;
  let manualBlocked = false;

  if (hasManualSlots && manual) {
    let checkedFields = 0;
    let allPassed = true;

    const checkField = (
      values: readonly string[] | undefined,
      activeSet: ReadonlySet<string>,
      prefix: string,
      normalizeFn?: (v: string) => string,
    ) => {
      if (!values || values.length === 0) return;
      checkedFields += 1;
      const hits = values.filter((v) => activeSet.has(normalizeFn ? normalizeFn(v) : v));
      if (hits.length === 0) {
        allPassed = false;
      } else {
        for (const h of hits) matchedTags.push(`${prefix}:${h}`);
      }
    };

    checkField(manual.activities, activeActivities, "activity", normalizeLessonActivity);
    checkField(manual.times, activeTimes, "time");
    checkField(manual.perceptions, activePerceptions, "perception", (v) => v.trim().toLowerCase());
    if (enforceMoodSituation) {
      checkField(manual.moods, activeMoods, "mood");
      checkField(manual.situations, activeSituations, "situation");
    }

    const hasUnevaluatedManualState =
      !enforceMoodSituation &&
      Boolean((manual.moods && manual.moods.length > 0) || (manual.situations && manual.situations.length > 0));
    if (checkedFields > 0) {
      // 当未判定 mood/situation（例如无门控降级或仅开独立精排）时，硬事实仍可做阻塞剪枝，
      // 但绝不能将含未判定情绪/局面槽位的卡标为 manualMatched=true（防误触发静默 lesson_pin）
      manualMatched = allPassed && !hasUnevaluatedManualState;
      manualBlocked = !allPassed;
    }
  }

  let autoMatched = false;
  let autoNonTimeMatched = false;
  if (!manualBlocked && auto) {
    const collectAuto = (
      values: readonly string[] | undefined,
      activeSet: ReadonlySet<string>,
      prefix: string,
      isTime = false,
      normalizeFn?: (v: string) => string,
    ) => {
      if (!values || values.length === 0) return;
      for (const v of values) {
        const key = normalizeFn ? normalizeFn(v) : v;
        if (activeSet.has(key)) {
          autoMatched = true;
          if (!isTime) autoNonTimeMatched = true;
          const tag = `${prefix}:${key}`;
          if (!matchedTags.includes(tag)) matchedTags.push(tag);
        }
      }
    };

    collectAuto(auto.activities, activeActivities, "activity", false, normalizeLessonActivity);
    collectAuto(auto.perceptions, activePerceptions, "perception", false, (v) =>
      v.trim().toLowerCase(),
    );
    collectAuto(auto.moods, activeMoods, "mood", false);
    collectAuto(auto.situations, activeSituations, "situation", false);
    collectAuto(auto.times, activeTimes, "time", true);
  }

  const explicitActivityMatched =
    !manualBlocked &&
    explicitActivitySet.size > 0 &&
    Boolean(
      manual?.activities?.some((a) => explicitActivitySet.has(normalizeLessonActivity(a))) ||
        auto?.activities?.some((a) => explicitActivitySet.has(normalizeLessonActivity(a))),
    );

  return {
    hasManualSlots,
    manualMatched,
    manualBlocked,
    autoMatched,
    autoTimeOnly: autoMatched && !autoNonTimeMatched,
    matchedTags,
    explicitActivityMatched,
  };
}
