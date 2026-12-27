/**
 * `lessons/` 可选枚举槽位 `when_mood` / `when_situation`（Spec 14 §3.3）的单一真相源。
 *
 * 为什么是枚举：Slice 3 门控判出「对方此刻低落」后，需要一个确定字段去对上卡片；
 * 只靠从 `when_to_recall` 原文猜标签召回宽但对不准。枚举外的模糊情境仍交给语义裁决。
 *
 * 维护规则：新增取值可以随时加；改名或删除必须同时迁移存量卡（否则旧卡静默失配）。
 * `prompts/_memory-schema.md` 中的取值列表由测试保证与此处一致。
 */

export const LESSON_MOOD_VALUES = ["low", "irritated", "anxious", "tired", "unwell"] as const;

export const LESSON_SITUATION_VALUES = [
  "conflict",
  "venting",
  "seeking_help",
  "sharing_news",
  "leaving",
] as const;

export type LessonMood = (typeof LESSON_MOOD_VALUES)[number];
export type LessonSituation = (typeof LESSON_SITUATION_VALUES)[number];

/** Spec 14 §5.2 规划中的硬事实槽位；此处只判断「有没有填」，用于撞车检测区分，不解析取值。 */
const HARD_FACT_SLOT_KEYS = ["when_activity", "when_time", "when_perception"] as const;

const MOOD_SET: ReadonlySet<string> = new Set(LESSON_MOOD_VALUES);
const SITUATION_SET: ReadonlySet<string> = new Set(LESSON_SITUATION_VALUES);

export interface LessonSlots {
  mood: LessonMood[];
  situation: LessonSituation[];
  /** 枚举外取值，形如 `when_mood: sad`；索引与匹配一律忽略，只用于软提醒。 */
  unknown: string[];
  /** 是否填了任一非空硬事实槽位（when_activity / when_time / when_perception）。 */
  hasHardFactSlots: boolean;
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
