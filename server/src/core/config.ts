import fs from "node:fs/promises";
import path from "node:path";
import type { LogLevel } from "./logger.ts";

export type DoorState = "open" | "quiet" | "closed" | "cooling_off" | "departed";

export interface PairedDevice {
  /** 设备唯一 ID */
  deviceId: string;
  /** 客户端安装级稳定标识（可选，同客户端重新配对时原地轮换 Token 避免设备列表重复） */
  clientId?: string;
  /** Bearer Token 的 SHA-256 十六进制哈希（绝不明文存盘） */
  tokenHash: string;
  /** 设备展示名 */
  deviceName: string;
  /** 平台标识（macos / ios / android / windows / web） */
  platform: string;
  /** 配对时间戳（Unix 毫秒） */
  createdAt: number;
  /** 最近活跃时间戳（Unix 毫秒） */
  lastSeenAt: number;
}

/**
 * 召回引擎可调参数（集中维护于 <dataDir>/config.json 的 recall 节点）。
 */
export interface RecallGateConfig {
  /** 是否启用决策模型门控与候选精排（默认 true；关闭后一键回退至纯规则 + FTS 分数门槛） */
  enabled: boolean;
  /** 整轮是否需要召回的概率门槛（0..1，默认 0.35；配合 recall-gate.md v2 双边判据实测平衡误召与命中；偏高更安静，如 0.35/0.35 噪声可低至 ~23%，调低至 0.30 可进一步提升召回率） */
  threshold: number;
}

export interface RecallRerankConfig {
  /** 单张候选卡的相关性概率门槛（0..1，默认 0.30；调高至 0.35 可进一步压低噪声卡，调低保留更多联想卡） */
  threshold: number;
}

export interface RecallMultiHopConfig {
  /** 是否启用基于 [[短标题]] 与相对 Markdown 双链的 1 跳扩展及证据充分性早停（默认 true） */
  enabled: boolean;
  /** 单轮 1 跳最多送审的邻接卡片数（默认 6；调大覆盖更宽但增加单次门控输入） */
  maxNeighbors: number;
  /** 证据充分性早停门槛（0..1，默认 0.75；首跳已选卡片被判定足够接话且分数 >= 此值时立即早停不补卡；调低更克制、调高更积极补卡） */
  sufficientThreshold: number;
  /** 1 跳邻接卡入选的最低相关性门槛（0..1，缺省取 Math.max(0.40, rerank.threshold)；调高仅放行强补全卡以压低噪声，调低放宽延伸联想） */
  neighborThreshold?: number;
  /** 1 跳扩展单次硬超时（单位：毫秒，默认 2500；调大容忍慢网络但增加响应尾延迟，调小更快保留首跳结果回落） */
  timeoutMs?: number;
}

export interface RecallSensitiveConfig {
  /** 是否允许将 memory/sensitive/ 高敏卡片正文发往外部 Embedding 接口（默认 false：仅走本地 FTS5 关键词 + when_to_recall 按需触发；若部署纯本地向量模型可开启） */
  allowExternalEmbedding: boolean;
  /** 高敏卡片通过 Decision 精排的最低相关性门槛（0..1，默认 0.55，显著高于普通卡 0.30 以防闲聊撞词误揭私事） */
  rerankThreshold: number;
  /** 高敏卡片进入本地 FTS5 候选或降级放行的最低归一化分门槛（0..1，默认 0.45，高于普通卡 0.25） */
  ftsMinScore: number;
}

export interface RecallColdConfig {
  /** 冷记忆点名通道的向量粗筛最低余弦相似度门槛（0..1，默认 0.52；调高更严格减少泛聊误触发，调低更容易捞出旧冷记忆） */
  embedMinScore: number;
  /** 冷记忆在 FTS5 降级模式下的最低归一化关键词分数门槛（0..1，默认 0.48；调高减少弱撞词，调低放宽冷记忆字面命中） */
  ftsMinScore: number;
  /** 冷记忆进入精排后的通过门槛（0..1，默认 0.50；明确标题直呼时自动放宽至 max(rerank.threshold, 0.42)） */
  rerankThreshold: number;
  /** 每轮最多带入精排候选池的冷记忆张数（单位：张，默认 3；调大允许同时查更多冷记忆，调小更克制） */
  maxCandidates: number;
}

/** 经验卡（`lessons/`）两段式召回与生命周期配置（Spec 14 §4 & §7.1） */
export type RecallLessonsDeliveryMode = "hint_only" | "hybrid";

/** 与 `server/src/memory/lesson_slots.ts` 单一真相源保持一致（core 层不反向依赖 memory 层，测试校验相等） */
const VALID_LESSON_MOOD_VALUES = new Set(["low", "irritated", "anxious", "tired", "unwell"]);
const VALID_LESSON_SITUATION_VALUES = new Set([
  "conflict",
  "venting",
  "seeking_help",
  "sharing_news",
  "leaving",
]);

export interface RecallLessonsConfig {
  /**
   * 经验卡递送策略（默认 `"hint_only"`；实跑 `bun run eval:lesson-slots` 完成 §3.3 精确率 ≥ 0.9 验收后再切换 `"hybrid"`）：
   * - `"hint_only"`：全部命中均以极简 `<lesson_hints>` 索引行注入 Dynamic Tail，由 Psyber 按需主动 `read` 固化进当前会话历史；
   * - `"hybrid"`：高置信结构化槽位或显式活动命中静默固化进 Segment 2 `<pinned_lesson>`（每轮最多 2 张，零额外往返、UI 严格隐藏），边界命中走 `<lesson_hints>`。
   */
  deliveryMode: RecallLessonsDeliveryMode;
  /** 混合模式下高置信静默固化进 Segment 2 的相关性门槛（0..1，默认 0.65；调高更保守、调低更容易自动固化） */
  directPinThreshold: number;
  /** 同情境下 `<lesson_hints>` 累计 2 次未被 `read` 后的退避时长（单位：分钟，默认 30，范围 0..1440；设为 0 关闭未读退避；调大减少重复提示、调小更快重提） */
  unreadBackoffMin: number;
  /** 可选：仅启用通过 §3.3 `eval:lesson-slots` 精确率 ≥ 0.9 验收的情绪枚举白名单（省略 = 全部允许，`[]` = 全部禁用） */
  enabledMoods?: string[];
  /** 可选：仅启用通过 §3.3 `eval:lesson-slots` 精确率 ≥ 0.9 验收的互动局面枚举白名单（省略 = 全部允许，`[]` = 全部禁用） */
  enabledSituations?: string[];
}

/** 历史原话证据补充轨配置（基于 event_fts 检索无损历史原话切片，严格经 Decision 精排把关，无裁判绝不裸奔注入） */
export interface RecallVerbatimConfig {
  /** 是否开启历史原话证据补充轨（默认 true；关闭后仅召回记忆卡片） */
  enabled: boolean;
  /** 锚点词全库历史最高出现条数（单位：条，默认 60；超过此值的常见词将自动收窄至近 recentWindowDays 天复查） */
  maxDf: number;
  /** 高频词降级为近期局部低频复查的时间窗（单位：天，默认 14；调大覆盖更久，调小更聚焦近几天） */
  recentWindowDays: number;
  /** 近 recentWindowDays 天局部低频上限（单位：条，默认 15；超过则视为近期刷屏常规词跳过） */
  recentMaxDf: number;
  /** 粗筛送入 Decision 精排的原话切片候选上限（单位：条，默认 4；其中至多 2 个为近 7 天保底坑位） */
  maxCandidates: number;
  /** 原话切片进入上下文的 Decision 精排最低分（0..1，默认 0.55；高于普通记忆卡，调高更安静、调低更爱带原话） */
  rerankThreshold: number;
  /** 单轮最多注入上下文的历史原话切片条数（单位：条，默认 2） */
  maxItems: number;
  /** 单轮历史原话切片的独立字符总预算（单位：字符，默认 1100；留足两条最长 ~508 字原话切片加标题开销，不挤占核心记忆卡主预算） */
  charBudget: number;
}

export interface RecallConfig {
  /** 单轮注入记忆卡片的字符总预算（单位：字符，默认 3200；调大可塞入更多历史细节但增加单轮上下文开销，调小更精简但可能截断长卡） */
  charBudget: number;
  /** 同一会话内已召回卡片的去重冷却窗口（单位：分钟，默认 120；调大减少重复提及旧事，调小允许更频繁再次提起） */
  dedupWindowMin: number;
  /** 闲聊时补挂近期日常卡片的时间窗口（单位：小时，默认 72；调大覆盖更多前几天日常，调小只看最近一两天） */
  recentDailyWindowHours: number;
  /** Embedding 向量请求单次超时阈值（单位：毫秒，默认 2500；调小更快降级为本地 FTS5，调大容忍慢网络但增加首字延迟） */
  embedTimeoutMs: number;
  /** 决策模型整轮门控配置（未配置 decision 槽位或关闭时自动平滑降级） */
  gate?: RecallGateConfig;
  /** 决策模型候选卡精排配置 */
  rerank?: RecallRerankConfig;
  /** 决策模型门控与精排单次硬超时（单位：毫秒，默认 3000；全卡目录直扫约 1s，3s 兼顾稳定与防卡死，超时自动降级） */
  decisionTimeoutMs?: number;
  /** 拼入检索查询与门控上下文的近期历史消息条数（单位：条，默认 4，即最近约 2 轮；调大补足短句上下文但可能引入旧话题词） */
  queryWindowTurns?: number;
  /** 精排前宽召回候选池上限（单位：张，默认 15；配置 embedding 时自动走纯向量 Top-15 粗筛，未配置且超 catalogScanMaxCards 时用于 FTS 候选池） */
  candidatePool?: number;
  /** 未配置 embedding 且活跃卡总数不超过此值并开启决策门控时，用单次决策扫描全部活跃卡的「标题 + when_to_recall」（单位：张，默认 250；设为 0 禁用直扫） */
  catalogScanMaxCards?: number;
  /** 门控关闭或超时降级时的 FTS 归一化分数门槛（0..1，默认 0.25；调高过滤弱撞词噪声，调低放宽字面命中） */
  ftsMinScore?: number;
  /** 向量粗筛最低余弦相似度门槛（0..1，未配置时开启精排默认 0.25、单阶段默认 0.35；调高减少弱相关向量入池，调低扩大候选覆盖面） */
  embedMinScore?: number;

  /** 基于 [[短标题]] 与 Markdown 双链的 1 跳扩展及证据充分性早停配置 */
  multiHop?: RecallMultiHopConfig;
  /** 高敏私密记忆区（memory/sensitive/）的外部向量隔离与高门槛召回策略 */
  sensitive?: RecallSensitiveConfig;
  /** 有效冷记忆（warmth: cold、索引层到期 faded 及超 90 天自然降温的 episodes/）的点名直击门槛与配额 */
  cold?: RecallColdConfig;
  /** 历史原话证据补充轨配置（弥补记忆卡片有损压缩遗漏的原话与归属细节，需 Decision 裁判把关） */
  verbatim?: RecallVerbatimConfig;
  /** 经验卡（`lessons/`）两段式召回、已读排除与未读退避配置（Spec 14 Slice 2） */
  lessons?: RecallLessonsConfig;
  /** 普通情景切片（episodes/ ep-*.md）无 core/favorite/lessons 入链且未 pinned 时，超过此天数未更新且未被召回即在索引层自动降为冷态（平时隐身、点名仍可秒捞；单位：天，默认 90；设为 0 禁用） */
  episodeFadeDays?: number;
}

export const DEFAULT_RECALL_CONFIG: RecallConfig = {
  charBudget: 3200,
  dedupWindowMin: 120,
  recentDailyWindowHours: 72,
  embedTimeoutMs: 2500,
  gate: {
    enabled: true,
    threshold: 0.35,
  },
  rerank: {
    threshold: 0.3,
  },
  decisionTimeoutMs: 3000,
  queryWindowTurns: 4,
  candidatePool: 15,
  catalogScanMaxCards: 250,
  ftsMinScore: 0.25,
  multiHop: {
    enabled: true,
    maxNeighbors: 6,
    sufficientThreshold: 0.75,
    timeoutMs: 2500,
  },
  sensitive: {
    allowExternalEmbedding: false,
    rerankThreshold: 0.55,
    ftsMinScore: 0.45,
  },
  cold: {
    embedMinScore: 0.52,
    ftsMinScore: 0.48,
    rerankThreshold: 0.5,
    maxCandidates: 3,
  },
  verbatim: {
    enabled: true,
    maxDf: 60,
    recentWindowDays: 14,
    recentMaxDf: 15,
    maxCandidates: 4,
    rerankThreshold: 0.55,
    maxItems: 2,
    charBudget: 1100,
  },
  lessons: {
    deliveryMode: "hint_only",
    directPinThreshold: 0.65,
    unreadBackoffMin: 30,
  },
  episodeFadeDays: 90,
};

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function pickFinite(a: unknown, b: unknown, fallback: number): number {
  if (typeof b === "number" && Number.isFinite(b)) return b;
  if (typeof a === "number" && Number.isFinite(a)) return a;
  return fallback;
}

function pickOptFinite(a: unknown, b: unknown, fallback?: number): number | undefined {
  if (typeof b === "number" && Number.isFinite(b)) return b;
  if (typeof a === "number" && Number.isFinite(a)) return a;
  return fallback;
}

function pickBool(a: unknown, b: unknown, fallback: boolean): boolean {
  if (typeof b === "boolean") return b;
  if (typeof a === "boolean") return a;
  return fallback;
}

/** 深度合并召回配置（防止部分更新 gate / rerank / multiHop 时覆盖默认子字段或被 undefined/null 污染） */
export function mergeRecallConfig(
  base?: Partial<RecallConfig>,
  patch?: Partial<RecallConfig>,
): RecallConfig {
  const b = isPlainRecord(base) ? (base as Partial<RecallConfig>) : undefined;
  const p = isPlainRecord(patch) ? (patch as Partial<RecallConfig>) : undefined;
  const bGate = isPlainRecord(b?.gate) ? b!.gate : undefined;
  const pGate = isPlainRecord(p?.gate) ? p!.gate : undefined;
  const bRerank = isPlainRecord(b?.rerank) ? b!.rerank : undefined;
  const pRerank = isPlainRecord(p?.rerank) ? p!.rerank : undefined;
  const bHop = isPlainRecord(b?.multiHop) ? b!.multiHop : undefined;
  const pHop = isPlainRecord(p?.multiHop) ? p!.multiHop : undefined;
  const bSens = isPlainRecord(b?.sensitive) ? b!.sensitive : undefined;
  const pSens = isPlainRecord(p?.sensitive) ? p!.sensitive : undefined;
  const bCold = isPlainRecord(b?.cold) ? b!.cold : undefined;
  const pCold = isPlainRecord(p?.cold) ? p!.cold : undefined;
  const bVerbatim = isPlainRecord(b?.verbatim) ? b!.verbatim : undefined;
  const pVerbatim = isPlainRecord(p?.verbatim) ? p!.verbatim : undefined;
  const bLessons = isPlainRecord(b?.lessons) ? b!.lessons : undefined;
  const pLessons = isPlainRecord(p?.lessons) ? p!.lessons : undefined;
  const isDeliveryMode = (v: unknown): v is RecallLessonsDeliveryMode =>
    v === "hint_only" || v === "hybrid";
  const pickEnumAllowlist = (
    baseVal: unknown,
    patchVal: unknown,
    allowed: ReadonlySet<string>,
  ): string[] | undefined => {
    const raw = Array.isArray(patchVal) ? patchVal : Array.isArray(baseVal) ? baseVal : undefined;
    if (raw === undefined) return undefined;
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const norm = item.trim().toLowerCase();
      if (allowed.has(norm) && !out.includes(norm)) out.push(norm);
    }
    return out;
  };
  const lessonsEnabledMoods = pickEnumAllowlist(
    bLessons?.enabledMoods,
    pLessons?.enabledMoods,
    VALID_LESSON_MOOD_VALUES,
  );
  const lessonsEnabledSituations = pickEnumAllowlist(
    bLessons?.enabledSituations,
    pLessons?.enabledSituations,
    VALID_LESSON_SITUATION_VALUES,
  );
  const lessonsDeliveryMode: RecallLessonsDeliveryMode = isDeliveryMode(pLessons?.deliveryMode)
    ? pLessons.deliveryMode
    : isDeliveryMode(bLessons?.deliveryMode)
      ? bLessons.deliveryMode
      : DEFAULT_RECALL_CONFIG.lessons!.deliveryMode;
  const neighborThreshold = pickOptFinite(
    bHop?.neighborThreshold,
    pHop?.neighborThreshold,
    DEFAULT_RECALL_CONFIG.multiHop?.neighborThreshold,
  );
  const embedMinScore = pickOptFinite(
    b?.embedMinScore,
    p?.embedMinScore,
    DEFAULT_RECALL_CONFIG.embedMinScore,
  );
  return {
    charBudget: pickFinite(b?.charBudget, p?.charBudget, DEFAULT_RECALL_CONFIG.charBudget),
    dedupWindowMin: pickFinite(b?.dedupWindowMin, p?.dedupWindowMin, DEFAULT_RECALL_CONFIG.dedupWindowMin),
    recentDailyWindowHours: pickFinite(
      b?.recentDailyWindowHours,
      p?.recentDailyWindowHours,
      DEFAULT_RECALL_CONFIG.recentDailyWindowHours,
    ),
    embedTimeoutMs: pickFinite(b?.embedTimeoutMs, p?.embedTimeoutMs, DEFAULT_RECALL_CONFIG.embedTimeoutMs),
    decisionTimeoutMs: pickFinite(
      b?.decisionTimeoutMs,
      p?.decisionTimeoutMs,
      DEFAULT_RECALL_CONFIG.decisionTimeoutMs!,
    ),
    queryWindowTurns: pickFinite(
      b?.queryWindowTurns,
      p?.queryWindowTurns,
      DEFAULT_RECALL_CONFIG.queryWindowTurns!,
    ),
    candidatePool: pickFinite(b?.candidatePool, p?.candidatePool, DEFAULT_RECALL_CONFIG.candidatePool!),
    catalogScanMaxCards: pickFinite(
      b?.catalogScanMaxCards,
      p?.catalogScanMaxCards,
      DEFAULT_RECALL_CONFIG.catalogScanMaxCards!,
    ),
    ftsMinScore: pickFinite(b?.ftsMinScore, p?.ftsMinScore, DEFAULT_RECALL_CONFIG.ftsMinScore!),
    ...(embedMinScore !== undefined ? { embedMinScore } : {}),
    gate: {
      enabled: pickBool(bGate?.enabled, pGate?.enabled, DEFAULT_RECALL_CONFIG.gate!.enabled),
      threshold: pickFinite(bGate?.threshold, pGate?.threshold, DEFAULT_RECALL_CONFIG.gate!.threshold),
    },
    rerank: {
      threshold: pickFinite(bRerank?.threshold, pRerank?.threshold, DEFAULT_RECALL_CONFIG.rerank!.threshold),
    },
    multiHop: {
      enabled: pickBool(bHop?.enabled, pHop?.enabled, DEFAULT_RECALL_CONFIG.multiHop!.enabled),
      maxNeighbors: pickFinite(
        bHop?.maxNeighbors,
        pHop?.maxNeighbors,
        DEFAULT_RECALL_CONFIG.multiHop!.maxNeighbors,
      ),
      sufficientThreshold: pickFinite(
        bHop?.sufficientThreshold,
        pHop?.sufficientThreshold,
        DEFAULT_RECALL_CONFIG.multiHop!.sufficientThreshold,
      ),
      ...(neighborThreshold !== undefined ? { neighborThreshold } : {}),
      timeoutMs: pickFinite(bHop?.timeoutMs, pHop?.timeoutMs, DEFAULT_RECALL_CONFIG.multiHop!.timeoutMs!),
    },
    sensitive: {
      allowExternalEmbedding: pickBool(
        bSens?.allowExternalEmbedding,
        pSens?.allowExternalEmbedding,
        DEFAULT_RECALL_CONFIG.sensitive!.allowExternalEmbedding,
      ),
      rerankThreshold: pickFinite(
        bSens?.rerankThreshold,
        pSens?.rerankThreshold,
        DEFAULT_RECALL_CONFIG.sensitive!.rerankThreshold,
      ),
      ftsMinScore: pickFinite(
        bSens?.ftsMinScore,
        pSens?.ftsMinScore,
        DEFAULT_RECALL_CONFIG.sensitive!.ftsMinScore,
      ),
    },
    cold: {
      embedMinScore: pickFinite(
        bCold?.embedMinScore,
        pCold?.embedMinScore,
        DEFAULT_RECALL_CONFIG.cold!.embedMinScore,
      ),
      ftsMinScore: pickFinite(
        bCold?.ftsMinScore,
        pCold?.ftsMinScore,
        DEFAULT_RECALL_CONFIG.cold!.ftsMinScore,
      ),
      rerankThreshold: pickFinite(
        bCold?.rerankThreshold,
        pCold?.rerankThreshold,
        DEFAULT_RECALL_CONFIG.cold!.rerankThreshold,
      ),
      maxCandidates: Math.max(
        0,
        Math.floor(
          pickFinite(
            bCold?.maxCandidates,
            pCold?.maxCandidates,
            DEFAULT_RECALL_CONFIG.cold!.maxCandidates,
          ),
        ),
      ),
    },
    verbatim: {
      enabled: pickBool(
        bVerbatim?.enabled,
        pVerbatim?.enabled,
        DEFAULT_RECALL_CONFIG.verbatim!.enabled,
      ),
      maxDf: Math.max(
        1,
        Math.floor(
          pickFinite(
            bVerbatim?.maxDf,
            pVerbatim?.maxDf,
            DEFAULT_RECALL_CONFIG.verbatim!.maxDf,
          ),
        ),
      ),
      recentWindowDays: Math.max(
        1,
        Math.floor(
          pickFinite(
            bVerbatim?.recentWindowDays,
            pVerbatim?.recentWindowDays,
            DEFAULT_RECALL_CONFIG.verbatim!.recentWindowDays,
          ),
        ),
      ),
      recentMaxDf: Math.max(
        1,
        Math.floor(
          pickFinite(
            bVerbatim?.recentMaxDf,
            pVerbatim?.recentMaxDf,
            DEFAULT_RECALL_CONFIG.verbatim!.recentMaxDf,
          ),
        ),
      ),
      maxCandidates: Math.max(
        0,
        Math.floor(
          pickFinite(
            bVerbatim?.maxCandidates,
            pVerbatim?.maxCandidates,
            DEFAULT_RECALL_CONFIG.verbatim!.maxCandidates,
          ),
        ),
      ),
      rerankThreshold: pickFinite(
        bVerbatim?.rerankThreshold,
        pVerbatim?.rerankThreshold,
        DEFAULT_RECALL_CONFIG.verbatim!.rerankThreshold,
      ),
      maxItems: Math.max(
        0,
        Math.floor(
          pickFinite(
            bVerbatim?.maxItems,
            pVerbatim?.maxItems,
            DEFAULT_RECALL_CONFIG.verbatim!.maxItems,
          ),
        ),
      ),
      charBudget: Math.max(
        120,
        Math.floor(
          pickFinite(
            bVerbatim?.charBudget,
            pVerbatim?.charBudget,
            DEFAULT_RECALL_CONFIG.verbatim!.charBudget,
          ),
        ),
      ),
    },
    lessons: {
      deliveryMode: lessonsDeliveryMode,
      directPinThreshold: Math.max(
        0,
        Math.min(
          1,
          pickFinite(
            bLessons?.directPinThreshold,
            pLessons?.directPinThreshold,
            DEFAULT_RECALL_CONFIG.lessons!.directPinThreshold,
          ),
        ),
      ),
      unreadBackoffMin: Math.max(
        0,
        Math.min(
          1440,
          Math.floor(
            pickFinite(
              bLessons?.unreadBackoffMin,
              pLessons?.unreadBackoffMin,
              DEFAULT_RECALL_CONFIG.lessons!.unreadBackoffMin,
            ),
          ),
        ),
      ),
      ...(lessonsEnabledMoods !== undefined ? { enabledMoods: lessonsEnabledMoods } : {}),
      ...(lessonsEnabledSituations !== undefined
        ? { enabledSituations: lessonsEnabledSituations }
        : {}),
    },
    episodeFadeDays: Math.max(
      0,
      Math.floor(
        pickFinite(
          b?.episodeFadeDays,
          p?.episodeFadeDays,
          DEFAULT_RECALL_CONFIG.episodeFadeDays!,
        ),
      ),
    ),
  };
}

/**
 * 快脑只读体检雷达（Memory Radar）各维度高置信门槛（0..1）。
 * 调高可压低误报噪声，调低会放宽疑似线索进入 <memory_radar> 清单。
 */
export interface RadarThresholdsConfig {
  /** 疑似纯重复（无实质新信息）的最低概率（默认 0.75；调高仅报极高重合专卡，调低更容易提示疑似重复） */
  redundant: number;
  /** 疑似前后矛盾或立场反转的最低概率（默认 0.55；实测真实反转/版本冲突落在 0.54+，正常推进 ≤ 0.29；调高减少争议提示，调低更敏感捕获说法冲突） */
  contradiction: number;
  /** 疑似旧状态/旧卡过时的最低概率（默认 0.70；调高仅提示明确完结项，调低更积极提醒核对旧状态） */
  obsolete: number;
  /** 建议补 [[短标题]] 双向链接的最低概率（默认 0.75，仅 bedtime 展示；调高只推强因果/同线索双链，调低增加补链建议） */
  link: number;
  /** 独立 promote 跨天提炼判据（或 representation=promote）的最低概率（默认 0.65；调高仅在规律极明显时提示提炼，调低更容易浮现跨天共性线索） */
  promote: number;
  /** representation 选中 merge 时该选项的最低概率（默认 0.65，仅对非 ep-* 持久专卡生效；调高更保守合并，调低更容易建议专卡收拢） */
  merge: number;
}

/**
 * 快脑只读体检雷达配置（集中维护于 <dataDir>/config.json 的 radar 节点）。
 * 严守 NG-2：仅做只读扫描并向 bedtime / reflect_weekly 递交线索，绝不代写卡片；异常自动静默跳过。
 */
export interface RadarConfig {
  /** 是否启用快脑只读体检雷达（默认 true；关闭后立即停用；未配 decision 槽位时自动静默跳过） */
  enabled: boolean;
  /** 每日 bedtime 最多评估的新旧卡片对数（单位：对，默认 12；调大覆盖更宽但增加决策调用次数，调小更省额度但可能漏检低排位相似卡） */
  maxPairsDaily: number;
  /** 每周 reflect_weekly 最多评估的新旧卡片对数（单位：对，默认 20；调大能覆盖整周更多跨日卡片组合但耗时更长，调小更快更省额度） */
  maxPairsWeekly: number;
  /** 每张新卡最多配对的相似旧卡数（单位：张，默认 3；调大能为单张新卡拉入更多历史对照但更容易占满总配对预算，调小聚焦最相近旧卡） */
  topKPerCard: number;
  /** 向量粗筛配对的最低余弦相似度（单位：0..1 余弦分，默认 0.45；调高仅扫高度相关旧卡，调低扩大扫描范围但增加无关配对） */
  minSimilarity: number;
  /** 并行发起的决策请求并发上限（单位：并发请求数，默认 4；调大可缩短整轮体检耗时但更容易触发接口限流，调小更平稳但耗时增加） */
  concurrency: number;
  /** 整轮雷达体检总超时（单位：毫秒，默认 20000；调大允许慢速模型扫完更多卡片对，调小更快截断返回已扫线索、绝不阻塞整理） */
  timeoutMs: number;
  /** 每日 bedtime 注入 <memory_radar> 的最多线索条数（单位：条，默认 5；调大提供更多线索但增加整理轮上下文阅读负担，调小仅聚焦最高优先级线索） */
  maxFindingsDaily: number;
  /** 每周 reflect_weekly 注入 <memory_radar> 的最多线索条数（单位：条，默认 8；调大展示更多周度跨天线索，调小保持反思输入精简） */
  maxFindingsWeekly: number;
  /** favorite/ 活跃收藏总数软水位上限（单位：张，默认 100；设为 0 禁用提醒；超线绝不拦截写入，仅在整理与周反思提示精选整理；调大更宽松、调小更克制防囤粮） */
  favoriteMaxTotal?: number;
  /** favorite/ 单个文件夹（含根目录或子文件夹）活跃收藏数软水位上限（单位：张，默认 30；设为 0 禁用提醒；超线仅提示拆分文件夹或归档旧条目） */
  favoriteMaxPerFolder?: number;
  /** 各维度高置信门槛 */
  thresholds?: Partial<RadarThresholdsConfig>;
}

export const DEFAULT_RADAR_THRESHOLDS: RadarThresholdsConfig = {
  redundant: 0.75,
  contradiction: 0.55,
  obsolete: 0.70,
  link: 0.75,
  promote: 0.65,
  merge: 0.65,
};

export const DEFAULT_RADAR_CONFIG: RadarConfig & { thresholds: RadarThresholdsConfig } = {
  enabled: true,
  maxPairsDaily: 12,
  maxPairsWeekly: 20,
  topKPerCard: 3,
  minSimilarity: 0.45,
  concurrency: 4,
  timeoutMs: 20_000,
  maxFindingsDaily: 5,
  maxFindingsWeekly: 8,
  favoriteMaxTotal: 100,
  favoriteMaxPerFolder: 30,
  thresholds: { ...DEFAULT_RADAR_THRESHOLDS },
};

/** 深度合并雷达配置（防止部分更新 thresholds 时覆盖默认子字段或被 undefined/null/NaN 污染） */
export function mergeRadarConfig(
  base?: Partial<RadarConfig>,
  patch?: Partial<RadarConfig>,
): RadarConfig & { thresholds: RadarThresholdsConfig } {
  const b = isPlainRecord(base) ? (base as Partial<RadarConfig>) : undefined;
  const p = isPlainRecord(patch) ? (patch as Partial<RadarConfig>) : undefined;
  const bt = isPlainRecord(b?.thresholds) ? b!.thresholds : undefined;
  const pt = isPlainRecord(p?.thresholds) ? p!.thresholds : undefined;
  return {
    enabled: pickBool(b?.enabled, p?.enabled, DEFAULT_RADAR_CONFIG.enabled),
    maxPairsDaily: pickFinite(b?.maxPairsDaily, p?.maxPairsDaily, DEFAULT_RADAR_CONFIG.maxPairsDaily),
    maxPairsWeekly: pickFinite(b?.maxPairsWeekly, p?.maxPairsWeekly, DEFAULT_RADAR_CONFIG.maxPairsWeekly),
    topKPerCard: pickFinite(b?.topKPerCard, p?.topKPerCard, DEFAULT_RADAR_CONFIG.topKPerCard),
    minSimilarity: pickFinite(b?.minSimilarity, p?.minSimilarity, DEFAULT_RADAR_CONFIG.minSimilarity),
    concurrency: pickFinite(b?.concurrency, p?.concurrency, DEFAULT_RADAR_CONFIG.concurrency),
    timeoutMs: pickFinite(b?.timeoutMs, p?.timeoutMs, DEFAULT_RADAR_CONFIG.timeoutMs),
    maxFindingsDaily: pickFinite(
      b?.maxFindingsDaily,
      p?.maxFindingsDaily,
      DEFAULT_RADAR_CONFIG.maxFindingsDaily,
    ),
    maxFindingsWeekly: pickFinite(
      b?.maxFindingsWeekly,
      p?.maxFindingsWeekly,
      DEFAULT_RADAR_CONFIG.maxFindingsWeekly,
    ),
    favoriteMaxTotal: Math.max(
      0,
      Math.floor(
        pickFinite(b?.favoriteMaxTotal, p?.favoriteMaxTotal, DEFAULT_RADAR_CONFIG.favoriteMaxTotal!),
      ),
    ),
    favoriteMaxPerFolder: Math.max(
      0,
      Math.floor(
        pickFinite(
          b?.favoriteMaxPerFolder,
          p?.favoriteMaxPerFolder,
          DEFAULT_RADAR_CONFIG.favoriteMaxPerFolder!,
        ),
      ),
    ),
    thresholds: {
      redundant: pickFinite(bt?.redundant, pt?.redundant, DEFAULT_RADAR_THRESHOLDS.redundant),
      contradiction: pickFinite(
        bt?.contradiction,
        pt?.contradiction,
        DEFAULT_RADAR_THRESHOLDS.contradiction,
      ),
      obsolete: pickFinite(bt?.obsolete, pt?.obsolete, DEFAULT_RADAR_THRESHOLDS.obsolete),
      link: pickFinite(bt?.link, pt?.link, DEFAULT_RADAR_THRESHOLDS.link),
      promote: pickFinite(bt?.promote, pt?.promote, DEFAULT_RADAR_THRESHOLDS.promote),
      merge: pickFinite(bt?.merge, pt?.merge, DEFAULT_RADAR_THRESHOLDS.merge),
    },
  };
}

/**
 * 记忆整理写后独立复核与自主修订配置（C2.7，集中维护于 <dataDir>/config.json 的 review 节点）。
 * 任何超时、异常或解析失败均非阻塞降级保留 Stage A 写入，绝不阻断整理提交。
 */
export interface ReviewConfig {
  /** 是否启用写后独立复核与自主修订（默认 true；关闭后直通 Stage A 提交） */
  enabled: boolean;
  /** Stage B（复核）与 Stage C（修订）各自的超时上限（单位：毫秒，默认 180000，范围 5000..300000） */
  timeoutMs: number;
}

export const DEFAULT_REVIEW_CONFIG: ReviewConfig = {
  enabled: true,
  timeoutMs: 180_000,
};

export function mergeReviewConfig(
  base?: Partial<ReviewConfig>,
  patch?: Partial<ReviewConfig>,
): ReviewConfig {
  const b = isPlainRecord(base) ? (base as Partial<ReviewConfig>) : undefined;
  const p = isPlainRecord(patch) ? (patch as Partial<ReviewConfig>) : undefined;
  const rawTimeout = pickFinite(b?.timeoutMs, p?.timeoutMs, DEFAULT_REVIEW_CONFIG.timeoutMs);
  const timeoutMs = Math.max(5_000, Math.min(300_000, Math.floor(rawTimeout)));
  return {
    enabled: pickBool(b?.enabled, p?.enabled, DEFAULT_REVIEW_CONFIG.enabled),
    timeoutMs,
  };
}

/**
 * 运行日志与诊断观测配置（Spec 15 §5，集中维护于 <dataDir>/config.json 的 diagnostics 节点）。
 * 关闭 enabled 仅停止常规运行日志与派生统计表写入，进程级崩溃兜底记录始终保留。
 */
export interface DiagnosticsConfig {
  /** 常规运行日志与派生统计总开关（默认 true；关闭后省去观测 I/O，不关闭崩溃记录） */
  enabled: boolean;
  /** 写入 logs/system.jsonl 的最低级别（默认 "info"） */
  fileLevel: LogLevel;
  /** 同步回显到 stderr 的最低级别（默认 "warn"） */
  consoleLevel: LogLevel;
  /** 单个 system.jsonl 轮转体积上限（单位：MiB，默认 4，范围 1..20） */
  logMaxFileMb: number;
  /** system.jsonl 含轮转份数最大保留数（单位：个，默认 3，范围 1..10） */
  logMaxFiles: number;
  /** SQLite 派生统计表保留天数（单位：天，默认 30，范围 7..90） */
  retentionDays: number;
  /** 互斥锁等待超过该阈值记 lock.slow_wait 警告（单位：毫秒，默认 2000，范围 200..30000） */
  slowLockMs: number;
  /** 单轮对话总耗时超过该阈值记 engine.slow_turn 摘要警告（单位：毫秒，默认 15000，范围 3000..120000） */
  slowTurnMs: number;
}

export const DEFAULT_DIAGNOSTICS_CONFIG: DiagnosticsConfig = {
  enabled: true,
  fileLevel: "info",
  consoleLevel: "warn",
  logMaxFileMb: 4,
  logMaxFiles: 3,
  retentionDays: 30,
  slowLockMs: 2_000,
  slowTurnMs: 15_000,
};

function isLogLevel(v: unknown): v is LogLevel {
  return v === "debug" || v === "info" || v === "warn" || v === "error";
}

export function mergeDiagnosticsConfig(
  base?: Partial<DiagnosticsConfig>,
  patch?: Partial<DiagnosticsConfig>,
): DiagnosticsConfig {
  const b = isPlainRecord(base) ? (base as Partial<DiagnosticsConfig>) : undefined;
  const p = isPlainRecord(patch) ? (patch as Partial<DiagnosticsConfig>) : undefined;
  const clampInt = (raw: number, min: number, max: number) =>
    Math.max(min, Math.min(max, Math.floor(raw)));
  return {
    enabled: pickBool(b?.enabled, p?.enabled, DEFAULT_DIAGNOSTICS_CONFIG.enabled),
    fileLevel: isLogLevel(p?.fileLevel)
      ? p.fileLevel
      : isLogLevel(b?.fileLevel)
        ? b.fileLevel
        : DEFAULT_DIAGNOSTICS_CONFIG.fileLevel,
    consoleLevel: isLogLevel(p?.consoleLevel)
      ? p.consoleLevel
      : isLogLevel(b?.consoleLevel)
        ? b.consoleLevel
        : DEFAULT_DIAGNOSTICS_CONFIG.consoleLevel,
    logMaxFileMb: clampInt(
      pickFinite(b?.logMaxFileMb, p?.logMaxFileMb, DEFAULT_DIAGNOSTICS_CONFIG.logMaxFileMb),
      1,
      20,
    ),
    logMaxFiles: clampInt(
      pickFinite(b?.logMaxFiles, p?.logMaxFiles, DEFAULT_DIAGNOSTICS_CONFIG.logMaxFiles),
      1,
      10,
    ),
    retentionDays: clampInt(
      pickFinite(b?.retentionDays, p?.retentionDays, DEFAULT_DIAGNOSTICS_CONFIG.retentionDays),
      7,
      90,
    ),
    slowLockMs: clampInt(
      pickFinite(b?.slowLockMs, p?.slowLockMs, DEFAULT_DIAGNOSTICS_CONFIG.slowLockMs),
      200,
      30_000,
    ),
    slowTurnMs: clampInt(
      pickFinite(b?.slowTurnMs, p?.slowTurnMs, DEFAULT_DIAGNOSTICS_CONFIG.slowTurnMs),
      3_000,
      120_000,
    ),
  };
}

/**
 * 历史工具返回跨轮折叠配置（集中维护于 <dataDir>/config.json 的 toolResultFolding 节点）。
 * 仅作用于 DirectEngine 拼装跨轮历史（Segment 2）的视图层，不修改 SQLite `events` 原文，
 * 并在会话内施加前缀锁，避免中途改写历史击穿 Prompt Cache。
 */
export interface ToolResultFoldingConfig {
  /** 是否启用跨轮历史工具返回折叠（默认 true；关闭后跨轮回放工具全文） */
  enabled: boolean;
  /**
   * 非必折工具的兜底折叠字符阈值（单位：字符，默认 2000，范围 400..20000）。
   * - 调小（如 1000）：更省上下文与 Token，但中等长度的 grep / 搜索 / 列表输出也会折叠；
   * - 调大（如 4000）：更多较长工具结果留在历史中，但会增加输入 Token 并分散注意力。
   */
  fallbackCharThreshold: number;
  /**
   * 必折「过眼原料 / 说明书」类工具（书房章节、播客文稿、抓网页、浏览器抓取、tool_search、memory_schema）的最小折叠字符阈值（单位：字符，默认 300，范围 100..min(2000, fallbackCharThreshold)）。
   * 低于该长度的极短提示保持原样，达到后跨轮一律折为存根；会自动不超过 fallbackCharThreshold，防止专属折叠被通用兜底抢走。
   */
  alwaysFoldMinChars: number;
  /**
   * 折叠 `hub.book_read_chapter` 时为末尾已解锁「本章批注」段落保留的最大字符数（单位：字符，默认 800，范围 0..4000；设为 0 则仅保留批注条数提示）。
   * 避免折掉小说正文时顺手隐藏对方或自己留在本章的页边批注。
   */
  preserveBookNotesMaxChars: number;
}

export const DEFAULT_TOOL_RESULT_FOLDING_CONFIG: ToolResultFoldingConfig = {
  enabled: true,
  fallbackCharThreshold: 2_000,
  alwaysFoldMinChars: 300,
  preserveBookNotesMaxChars: 800,
};

export function mergeToolResultFoldingConfig(
  base?: Partial<ToolResultFoldingConfig>,
  patch?: Partial<ToolResultFoldingConfig>,
): ToolResultFoldingConfig {
  const b = isPlainRecord(base) ? (base as Partial<ToolResultFoldingConfig>) : undefined;
  const p = isPlainRecord(patch) ? (patch as Partial<ToolResultFoldingConfig>) : undefined;
  const rawFallback = pickFinite(
    b?.fallbackCharThreshold,
    p?.fallbackCharThreshold,
    DEFAULT_TOOL_RESULT_FOLDING_CONFIG.fallbackCharThreshold,
  );
  const rawAlwaysMin = pickFinite(
    b?.alwaysFoldMinChars,
    p?.alwaysFoldMinChars,
    DEFAULT_TOOL_RESULT_FOLDING_CONFIG.alwaysFoldMinChars,
  );
  const rawBookNotes = pickFinite(
    b?.preserveBookNotesMaxChars,
    p?.preserveBookNotesMaxChars,
    DEFAULT_TOOL_RESULT_FOLDING_CONFIG.preserveBookNotesMaxChars,
  );
  const fallbackCharThreshold = Math.max(400, Math.min(20_000, Math.floor(rawFallback)));
  const alwaysFoldMinChars = Math.max(
    100,
    Math.min(2_000, fallbackCharThreshold, Math.floor(rawAlwaysMin)),
  );
  return {
    enabled: pickBool(b?.enabled, p?.enabled, DEFAULT_TOOL_RESULT_FOLDING_CONFIG.enabled),
    fallbackCharThreshold,
    alwaysFoldMinChars,
    preserveBookNotesMaxChars: Math.max(0, Math.min(4_000, Math.floor(rawBookNotes))),
  };
}

/**
 * 引用感知媒体仓分级清理配置（集中维护于 <dataDir>/config.json 的 mediaCleanup 节点）。
 * 永远保护贴纸、架子封面/书内插图、双人头像及被记忆/书桌/私密/抽屉/收藏/笔记引用的媒体；
 * 淘汰仅删磁盘文件并将 media_assets.expired 置 1（返回 410 MEDIA_EXPIRED），保留消息摘要。
 */
export interface MediaCleanupConfig {
  /** 是否启用睡后自动媒体清理（默认 true；关闭后不自动删除任何媒体文件） */
  enabled: boolean;
  /** 瞬态媒体（观影帧 cinema_frame、听歌切片 music_listen、系统音频 system_audio）未被引用的保留时长（单位：小时，默认 24，范围 0..8760；设为 0 不清理） */
  transientTtlHours: number;
  /** 聊天上传图（user_upload）与创作生图（creative）未被记忆/收藏/空间引用时的保留天数（单位：天，默认 30，范围 0..3650；设为 0 永不清理） */
  chatMediaTtlDays: number;
}

export const DEFAULT_MEDIA_CLEANUP_CONFIG: MediaCleanupConfig = {
  enabled: true,
  transientTtlHours: 24,
  chatMediaTtlDays: 30,
};

export function mergeMediaCleanupConfig(
  base?: Partial<MediaCleanupConfig>,
  patch?: Partial<MediaCleanupConfig>,
): MediaCleanupConfig {
  const b = isPlainRecord(base) ? (base as Partial<MediaCleanupConfig>) : undefined;
  const p = isPlainRecord(patch) ? (patch as Partial<MediaCleanupConfig>) : undefined;
  const rawTransient = pickFinite(
    b?.transientTtlHours,
    p?.transientTtlHours,
    DEFAULT_MEDIA_CLEANUP_CONFIG.transientTtlHours,
  );
  const transientTtlHours = Math.max(0, Math.min(8_760, Math.floor(rawTransient)));
  const rawChatDays = pickFinite(
    b?.chatMediaTtlDays,
    p?.chatMediaTtlDays,
    DEFAULT_MEDIA_CLEANUP_CONFIG.chatMediaTtlDays,
  );
  const chatMediaTtlDays = Math.max(0, Math.min(3_650, Math.floor(rawChatDays)));
  return {
    enabled: pickBool(b?.enabled, p?.enabled, DEFAULT_MEDIA_CLEANUP_CONFIG.enabled),
    transientTtlHours,
    chatMediaTtlDays,
  };
}

/**
 * 自动云端备份（如 iCloud Drive）配置（集中维护于 <dataDir>/config.json 的 backup.cloud 节点）。
 * 加密口令属于敏感密钥，仅存 0600 credentials.json（backupPassphrase），绝不进 config.json。
 */
export interface CloudBackupConfig {
  /** 是否在每日 bedtime 睡后自动执行加密云端备份（默认 false，零硬编码私人路径） */
  enabled: boolean;
  /** 云端同步目录根路径（支持 ~/...；留空时 macOS 自动回落至 iCloud Drive/PsyberBackups；实际写入 <targetDir>/<instanceId>/） */
  targetDir: string;
  /** 核心加密快照保留最近几份每日备份（默认 7，范围 1..90） */
  keepDaily: number;
  /** 核心加密快照在 keepDaily 之外额外保留最近几周每周锚点（默认 4，范围 0..52；0 表示仅按日轮转） */
  keepWeekly: number;
  /** 是否同步 media/ 为单份增量镜像（默认 true；只增不删，避免本地媒体清理误抹云端存档） */
  syncMedia: boolean;
  /** 是否同步 stickers/ 为单份增量镜像（默认 true） */
  syncStickers: boolean;
  /** 是否同步 library/ 电子书/本地曲库（默认 false，体积较大按需开启） */
  syncLibrary: boolean;
}

export interface BackupConfig {
  cloud: CloudBackupConfig;
}

export const DEFAULT_CLOUD_BACKUP_CONFIG: CloudBackupConfig = {
  enabled: false,
  targetDir: "",
  keepDaily: 7,
  keepWeekly: 4,
  syncMedia: true,
  syncStickers: true,
  syncLibrary: false,
};

export const DEFAULT_BACKUP_CONFIG: BackupConfig = {
  cloud: { ...DEFAULT_CLOUD_BACKUP_CONFIG },
};

export function mergeBackupConfig(
  base?: Partial<BackupConfig>,
  patch?: Partial<BackupConfig>,
): BackupConfig {
  const b = isPlainRecord(base) ? (base as Partial<BackupConfig>) : undefined;
  const p = isPlainRecord(patch) ? (patch as Partial<BackupConfig>) : undefined;
  const bc = isPlainRecord(b?.cloud) ? (b!.cloud as Partial<CloudBackupConfig>) : undefined;
  const pc = isPlainRecord(p?.cloud) ? (p!.cloud as Partial<CloudBackupConfig>) : undefined;
  const targetDir =
    typeof pc?.targetDir === "string"
      ? pc.targetDir.trim().slice(0, 512)
      : typeof bc?.targetDir === "string"
        ? bc.targetDir.trim().slice(0, 512)
        : DEFAULT_CLOUD_BACKUP_CONFIG.targetDir;
  const keepDaily = Math.max(
    1,
    Math.min(90, Math.floor(pickFinite(bc?.keepDaily, pc?.keepDaily, DEFAULT_CLOUD_BACKUP_CONFIG.keepDaily))),
  );
  const keepWeekly = Math.max(
    0,
    Math.min(52, Math.floor(pickFinite(bc?.keepWeekly, pc?.keepWeekly, DEFAULT_CLOUD_BACKUP_CONFIG.keepWeekly))),
  );
  return {
    cloud: {
      enabled: pickBool(bc?.enabled, pc?.enabled, DEFAULT_CLOUD_BACKUP_CONFIG.enabled),
      targetDir,
      keepDaily,
      keepWeekly,
      syncMedia: pickBool(bc?.syncMedia, pc?.syncMedia, DEFAULT_CLOUD_BACKUP_CONFIG.syncMedia),
      syncStickers: pickBool(bc?.syncStickers, pc?.syncStickers, DEFAULT_CLOUD_BACKUP_CONFIG.syncStickers),
      syncLibrary: pickBool(bc?.syncLibrary, pc?.syncLibrary, DEFAULT_CLOUD_BACKUP_CONFIG.syncLibrary),
    },
  };
}

/** 作息免打扰与主动唤醒护栏可调参数（用户侧护栏，集中维护于 config.json 的 circadian 节点；Psyber 自主作息独立存库） */
export interface CircadianConfig {
  /** 用户夜间免打扰开始时刻（HH:mm，实例本地时区，默认 "23:30"；抑制夜间离线推送与闲置招呼，并作为日结参考边界） */
  sleepStart: string;
  /** 用户夜间免打扰结束时刻（HH:mm，实例本地时区，默认 "07:30"；调晚会延长早晨免打扰） */
  sleepEnd: string;
  /** 进入睡眠窗（或通宵跨出睡眠窗）后，距上次互动静默至少多久才触发 bedtime 日结（单位：分钟，默认 30） */
  bedtimeIdleMin?: number;
  /** 通宵持续聊天跨出睡眠窗后，最晚延迟多久强制按 sleepEnd 截断补跑昨夜 bedtime（单位：分钟，默认 240，即 4 小时） */
  bedtimeForceAfterSleepEndMin?: number;
  /** 心跳巡检间隔（单位：分钟，默认 30；调小响应更及时，调大更省后台开销） */
  heartbeatIntervalMin: number;
  /** 是否允许定时心跳与主动唤醒（总开关，默认 true；关闭后仅保留睡前整理、正常聊天与出勿扰回复） */
  proactiveEnabled: boolean;
  /** 每日主动唤醒额度上限（单位：次/天，默认 5，范围 0..48；约束 Psyber 自约闹钟/定点与闲置心跳每日总次数，30 分钟内有互动不扣额度） */
  dailyWakeBudget?: number;
  /** 距上次互动至少间隔多久才考虑闲置主动唤醒（单位：分钟，默认 240；调大更克制） */
  proactiveMinGapMin: number;
  /** 两次闲置主动唤醒最小冷却间隔（单位：分钟，默认 180；调大减少模型额度消耗） */
  proactiveCooldownMin: number;
}

export const DEFAULT_CIRCADIAN_CONFIG: CircadianConfig = {
  sleepStart: "23:30",
  sleepEnd: "07:30",
  bedtimeIdleMin: 30,
  bedtimeForceAfterSleepEndMin: 240,
  heartbeatIntervalMin: 30,
  proactiveEnabled: true,
  dailyWakeBudget: 5,
  proactiveMinGapMin: 240,
  proactiveCooldownMin: 180,
};

export function mergeCircadianConfig(
  base?: Partial<CircadianConfig>,
  patch?: Partial<CircadianConfig>,
): CircadianConfig {
  const b = base && typeof base === "object" && !Array.isArray(base) ? base : {};
  const p = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
  const rawBudget = pickFinite(
    b.dailyWakeBudget,
    p.dailyWakeBudget,
    DEFAULT_CIRCADIAN_CONFIG.dailyWakeBudget!,
  );
  const dailyWakeBudget = Math.max(0, Math.min(48, Math.floor(rawBudget)));
  return {
    ...DEFAULT_CIRCADIAN_CONFIG,
    ...b,
    ...p,
    dailyWakeBudget,
  };
}

/** 周期脉冲主动唤醒门控模式（Spec 06）：off 维持原 4h 固定规则；shadow 仅跑 Gate 记日志不真唤醒；active 正式接管主动唤醒 */
export type PulseMode = "off" | "shadow" | "active";

/** 独处自处脉冲配置（Spec 06 Phase 2）：在适合 Psyber 独处做事的时机唤醒主模型自处，默认关闭以兼容既有实例 */
export interface PulseSolitudeConfig {
  /** 是否开启独处自处脉冲轨（默认 false；开启后在不适合打扰对方时经 # worth_solo_action 门控决定是否唤醒独处） */
  enabled: boolean;
  /** 每日独处唤醒独立额度上限（单位：次/天，默认 3，范围 0..12；独立于主动联系额度） */
  dailyBudget: number;
  /** 两次独处唤醒间的最小冷却（单位：分钟，默认 180，范围 30..1440） */
  minCooldownMin: number;
  /** worth_solo_action 放行门槛（0..1，默认 0.60） */
  threshold: number;
}

export const DEFAULT_PULSE_SOLITUDE_CONFIG: PulseSolitudeConfig = {
  enabled: false,
  dailyBudget: 3,
  minCooldownMin: 180,
  threshold: 0.6,
};

/** 周期脉冲唤醒门控可调参数（集中维护于 config.json 的 pulse 节点，严守 NG-4 不进主聊天 UI） */
export interface PulseConfig {
  /** 运行模式（默认 "off"；推荐先用 "shadow" 观测 2-3 天 logs/pulse.jsonl 再切 "active"） */
  mode: PulseMode;
  /** 脉冲巡检最小间隔（单位：分钟，默认 30，范围 5..240；调小响应更及时，调大更省 Gate 次数） */
  intervalMin: number;
  /** 两次主动唤醒间的最小冷却（单位：分钟，默认 120，范围 10..1440；调大更克制省额度） */
  minCooldownMin: number;
  /** worth_reaching_out 放行门槛（0..1，默认 0.65；调高仅时机极佳时才醒，调低增加日常冒泡频率） */
  threshold: number;
  /** 单次 Decision Gate 硬超时（单位：毫秒，默认 3000，范围 500..30000；超时自动平滑降级） */
  timeoutMs: number;
  /** 是否追加写入 <dataDir>/logs/pulse.jsonl（2MB 轮转，默认 true，仅供离线复盘与调试） */
  logEnabled: boolean;
  /** 独处自处脉冲轨配置（默认关闭，开启后在对方忙碌/勿扰/关门或长静默空档里唤醒 Psyber 做自己的事） */
  solitude?: PulseSolitudeConfig;
}

export const DEFAULT_PULSE_CONFIG: PulseConfig = {
  mode: "off",
  intervalMin: 30,
  minCooldownMin: 120,
  threshold: 0.65,
  timeoutMs: 3000,
  logEnabled: true,
  solitude: { ...DEFAULT_PULSE_SOLITUDE_CONFIG },
};

export function mergePulseConfig(
  base?: Partial<PulseConfig>,
  patch?: Partial<PulseConfig>,
): PulseConfig {
  const b = base && typeof base === "object" && !Array.isArray(base) ? base : {};
  const p = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
  const rawMode = p.mode ?? b.mode ?? DEFAULT_PULSE_CONFIG.mode;
  const mode: PulseMode =
    rawMode === "off" || rawMode === "shadow" || rawMode === "active"
      ? rawMode
      : DEFAULT_PULSE_CONFIG.mode;
  const intervalMin = Math.max(
    5,
    Math.min(240, Math.floor(pickFinite(b.intervalMin, p.intervalMin, DEFAULT_PULSE_CONFIG.intervalMin))),
  );
  const minCooldownMin = Math.max(
    10,
    Math.min(
      1440,
      Math.floor(pickFinite(b.minCooldownMin, p.minCooldownMin, DEFAULT_PULSE_CONFIG.minCooldownMin)),
    ),
  );
  const threshold = Math.max(
    0,
    Math.min(1, pickFinite(b.threshold, p.threshold, DEFAULT_PULSE_CONFIG.threshold)),
  );
  const timeoutMs = Math.max(
    500,
    Math.min(30_000, Math.floor(pickFinite(b.timeoutMs, p.timeoutMs, DEFAULT_PULSE_CONFIG.timeoutMs))),
  );
  const logEnabled =
    typeof p.logEnabled === "boolean"
      ? p.logEnabled
      : typeof b.logEnabled === "boolean"
        ? b.logEnabled
        : DEFAULT_PULSE_CONFIG.logEnabled;
  const bSol = isPlainRecord(b.solitude) ? (b.solitude as Partial<PulseSolitudeConfig>) : undefined;
  const pSol = isPlainRecord(p.solitude) ? (p.solitude as Partial<PulseSolitudeConfig>) : undefined;
  const solitude: PulseSolitudeConfig = {
    enabled: pickBool(bSol?.enabled, pSol?.enabled, DEFAULT_PULSE_SOLITUDE_CONFIG.enabled),
    dailyBudget: Math.max(
      0,
      Math.min(
        12,
        Math.floor(pickFinite(bSol?.dailyBudget, pSol?.dailyBudget, DEFAULT_PULSE_SOLITUDE_CONFIG.dailyBudget)),
      ),
    ),
    minCooldownMin: Math.max(
      30,
      Math.min(
        1440,
        Math.floor(
          pickFinite(
            bSol?.minCooldownMin,
            pSol?.minCooldownMin,
            DEFAULT_PULSE_SOLITUDE_CONFIG.minCooldownMin,
          ),
        ),
      ),
    ),
    threshold: Math.max(
      0,
      Math.min(1, pickFinite(bSol?.threshold, pSol?.threshold, DEFAULT_PULSE_SOLITUDE_CONFIG.threshold)),
    ),
  };
  return {
    mode,
    intervalMin,
    minCooldownMin,
    threshold,
    timeoutMs,
    logEnabled,
    solitude,
  };
}

/** 离线通知配置（桌面本地通知 + Webhook + Bark + ntfy，绝不存明文密钥） */
export interface NotificationsConfig {
  desktop: { enabled: boolean };
  webhook?: {
    enabled: boolean;
    url: string;
    /** 引用 credentials.json 中 channelTokens 的键名（可选） */
    credentialKey?: string;
    /** 附加自定义 HTTP 请求头（不含明文密钥） */
    headers?: Record<string, string>;
  };
  bark?: {
    enabled: boolean;
    /** 默认 https://api.day.app */
    serverUrl?: string;
    /** 引用 credentials.json 中 channelTokens 的键名（默认 bark_device_key） */
    deviceKeyRef?: string;
    /** Bark 分组名（默认 Psyber） */
    group?: string;
  };
  ntfy?: {
    enabled: boolean;
    /** 默认 https://ntfy.sh */
    serverUrl?: string;
    /** 订阅主题 */
    topic: string;
    /** 可选鉴权 Token 键名（存 credentials.json 中 channelTokens） */
    credentialKey?: string;
  };
}

export const DEFAULT_NOTIFICATIONS_CONFIG: NotificationsConfig = {
  desktop: { enabled: true },
};

export type ThinkingLevel = "off" | "low" | "medium" | "high" | "xhigh";

export interface ModelRef {
  provider: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
}

export interface ContextLimitsConfig {
  /** 聊天对话换段上限（Token），缺省按模型窗口 75% */
  chat?: number;
  /** 独处/主动唤醒换段上限（Token），缺省按模型窗口 75% */
  solo?: number;
}

export interface ModelMetadataOverride {
  contextWindow?: number;
  maxTokens?: number;
  inputModalities?: string[];
  outputModalities?: string[];
  reasoning?: boolean;
  toolCall?: boolean;
}

export interface LlmProviderConfig {
  kind: "anthropic" | "openai" | "google" | "google-vertex" | "openrouter" | "openai-compat";
  authMode: "oauth" | "api_key";
  baseUrl?: string;
  /** Google Vertex AI 可选 GCP Project ID（未填 Express API Key 时走本机 ADC / Service Account） */
  vertexProject?: string;
  /** Google Vertex AI 可选区域（如 global / us-central1，仅 ADC 模式使用） */
  vertexLocation?: string;
  /** 该服务商下用户显式启用/收藏的模型 ID 列表 */
  models?: string[];
  /** 单模型手工覆写参数（最高优先级，覆盖 models.dev 与内置目录） */
  modelOverrides?: Record<string, ModelMetadataOverride>;
}

/** 原生视频内联直传的默认软时长上限（单位：秒）；体积仍受协议硬上限（如 Google 14 MiB 原始字节）约束 */
export const DEFAULT_MAX_INLINE_VIDEO_DURATION_SEC = 90;
/** 原生视频内联直传软时长上限的可配置范围（单位：秒） */
export const MIN_INLINE_VIDEO_DURATION_SEC = 1;
export const MAX_INLINE_VIDEO_DURATION_LIMIT_SEC = 600;

export interface LlmConfig {
  providers: Record<string, LlmProviderConfig>;
  slots: {
    chat?: ModelRef;
    /** 聊天框下拉快捷切换池：仅收录用户主动加入的常用对话模型（区别于自动降级链 fallbacks） */
    chatCandidates?: ModelRef[];
    fallbacks?: ModelRef[];
    memory_task?: ModelRef;
    digest?: ModelRef;
    /** 伴看剧情摘要专属可选槽位（逐轮伴看摘要、接力收拢、滚动主线备忘与散场全篇合成；推荐带逻辑思考的多模态轻模型如 gemini-3.8-flash，留空回落 digest，绝不回落 chat） */
    cinema_digest?: ModelRef;
    /** 轻量决策门控槽位（推荐 Google gemini-decision-1；用于日/周反思门控及后续按轮召回判定） */
    decision?: ModelRef;
    embedding?: ModelRef;
    image_gen?: ModelRef;
  };
  thinking: {
    enabled: boolean;
    level?: ThinkingLevel;
    budgetTokens?: number;
  };
  contextLimits?: ContextLimitsConfig;
  /**
   * 原生视频内联直传的软时长上限（单位：秒，默认 90，范围 1..600）。
   * 大小仍受协议硬上限（如 Google 14 MiB 原始字节）约束；超过该时长降级为抽帧分解路线。
   * 调大可让更长视频保留连贯画面与原声但更费 Token（Gemini 约 290–300 Token/秒）；调小更省额度但更易退回关键帧。
   */
  maxInlineVideoDurationSec?: number;
}

export interface AvatarsConfig {
  userHash?: string;
  residentHash?: string;
}

export type McpTransport = "stdio" | "streamable_http";
export type McpTrustLevel = "confirm" | "auto";

/**
 * 外部 MCP 可选伴生隔离 Chrome 配置（面向 huashu-chrome 等依赖真实浏览器扩展的 MCP）。
 * 开启后：仅在调用该 MCP 工具时按需拉起独立 `--user-data-dir` 的 Chrome，空闲后自动优雅关闭，绝不触碰主力浏览器。
 */
export interface McpCompanionChromeConfig {
  /** 是否启用按需自动拉起与空闲自动关闭隔离 Chrome */
  enabled: boolean;
  /** 独立用户数据目录（支持 ~/...，留空默认 <dataDir>/chrome-profile） */
  userDataDir?: string;
  /** Chrome 可执行文件路径（留空按当前平台自动探测） */
  executablePath?: string;
  /** 无工具调用后自动关闭托管 Chrome 的空闲时长（毫秒，默认 180000 即 3 分钟；设为 0 不自动关闭） */
  idleCloseMs?: number;
  /** 首次冷拉起 Chrome 后等待扩展连上桥接的启动缓冲（毫秒，默认 2500） */
  startupWaitMs?: number;
  /** 是否使用 `--headless=new` 无头模式拉起隔离 Chrome（默认 false；开启后无弹窗且 macOS 锁屏/熄屏下仍可正常截图，调大风险是少数站点会识别 HeadlessChrome UA） */
  headless?: boolean;
}

/**
 * 外部 MCP 服务器配置（落盘于 <dataDir>/config.json 的 mcpServers 节点）。
 * 敏感令牌绝不明文写入，统一通过 "${cred:<key>}" 引用 credentials.json。
 */
export interface McpServerConfig {
  id: string;
  enabled: boolean;
  transport: McpTransport;
  description?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  trustLevel?: McpTrustLevel;
  autoAllowTools?: string[];
  includeTools?: string[];
  excludeTools?: string[];
  timeoutMs?: number;
  companionChrome?: McpCompanionChromeConfig;
}

/**
 * 默认预置的外部 MCP：Chrome 逛网页（huashu-chrome），默认关闭（零进程开销）。
 * 仅放行只读浏览工具，排除脚本执行/抓取/文件传输/表单提交类工具，贴合日常逛网页边界；
 * 并默认启用按需拉起隔离 Chrome + 空闲 3 分钟自动关闭，平时无需留浏览器窗口常驻。
 */
export const DEFAULT_HUASHU_CHROME_MCP_SERVER: McpServerConfig = {
  id: "huashu-chrome",
  enabled: false,
  transport: "stdio",
  description: "Chrome 逛网页（只读，按需自动拉起隔离窗口并在空闲后自动关闭；配置见 docs/howto/chrome-browsing-mcp.md）",
  command: "huashu-chrome",
  args: ["mcp"],
  trustLevel: "confirm",
  autoAllowTools: ["tabs", "navigate", "snapshot", "read_text", "query", "scroll", "wait", "learnings"],
  excludeTools: ["eval", "fetch", "download", "upload", "fill", "act", "network"],
  timeoutMs: 30_000,
  companionChrome: {
    enabled: true,
    idleCloseMs: 180_000,
    startupWaitMs: 2_500,
  },
};

export function createDefaultMcpServers(): McpServerConfig[] {
  return [
    {
      ...DEFAULT_HUASHU_CHROME_MCP_SERVER,
      args: [...(DEFAULT_HUASHU_CHROME_MCP_SERVER.args ?? [])],
      autoAllowTools: [...(DEFAULT_HUASHU_CHROME_MCP_SERVER.autoAllowTools ?? [])],
      excludeTools: [...(DEFAULT_HUASHU_CHROME_MCP_SERVER.excludeTools ?? [])],
      ...(DEFAULT_HUASHU_CHROME_MCP_SERVER.companionChrome
        ? { companionChrome: { ...DEFAULT_HUASHU_CHROME_MCP_SERVER.companionChrome } }
        : {}),
    },
  ];
}

/** 内置 bash 工具安全边界配置（落盘于 <dataDir>/config.json 的 bash 节点） */
export interface BashToolConfig {
  /** 允许免审读/废纸篓删除的目录列表（支持 ~/ 展开；始终默认包含 <dataDir>/desk） */
  allowedDirs?: string[];
  /** 单次命令执行超时（毫秒，默认 30_000，上限 120_000） */
  timeoutMs?: number;
  /** 命令输出最大字符数（默认 8000） */
  maxOutputChars?: number;
}

/**
 * 内置原生联网搜索（web_search）配置（集中维护于 <dataDir>/config.json 的 webSearch 节点）。
 * API Key 属于密钥，仅存 0600 credentials.json（如 tavilyApiKey），绝不进 config.json。
 */
export type WebSearchProvider = "tavily";

export interface WebSearchConfig {
  /** 是否启用内置联网搜索（默认 true；同时配置了对应服务商 API Key 时自动常驻 Tier 1） */
  enabled: boolean;
  /** 搜索引擎服务商（当前支持 "tavily"，预留扩展口供后续接入其他搜索引擎） */
  provider: WebSearchProvider;
  /** 单次搜索默认返回条数（范围 1..10，默认 5；调大信息更全但占用更多上下文） */
  defaultMaxResults: number;
  /** 单次联网搜索超时（单位：毫秒，默认 15_000，范围 3_000..60_000；网络差可调大） */
  timeoutMs: number;
}

export const DEFAULT_WEB_SEARCH_CONFIG: WebSearchConfig = {
  enabled: true,
  provider: "tavily",
  defaultMaxResults: 5,
  timeoutMs: 15_000,
};

export function mergeWebSearchConfig(
  base?: Partial<WebSearchConfig>,
  patch?: Partial<WebSearchConfig>,
): WebSearchConfig {
  const b = isPlainRecord(base) ? (base as Partial<WebSearchConfig>) : undefined;
  const p = isPlainRecord(patch) ? (patch as Partial<WebSearchConfig>) : undefined;
  const rawProvider = p?.provider ?? b?.provider ?? DEFAULT_WEB_SEARCH_CONFIG.provider;
  const provider: WebSearchProvider = rawProvider === "tavily" ? "tavily" : "tavily";
  const rawMax = p?.defaultMaxResults ?? b?.defaultMaxResults ?? DEFAULT_WEB_SEARCH_CONFIG.defaultMaxResults;
  const defaultMaxResults =
    typeof rawMax === "number" && Number.isFinite(rawMax)
      ? Math.max(1, Math.min(10, Math.floor(rawMax)))
      : DEFAULT_WEB_SEARCH_CONFIG.defaultMaxResults;
  const rawTimeout = p?.timeoutMs ?? b?.timeoutMs ?? DEFAULT_WEB_SEARCH_CONFIG.timeoutMs;
  const timeoutMs =
    typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
      ? Math.max(3_000, Math.min(60_000, Math.floor(rawTimeout)))
      : DEFAULT_WEB_SEARCH_CONFIG.timeoutMs;
  return {
    enabled:
      typeof p?.enabled === "boolean"
        ? p.enabled
        : typeof b?.enabled === "boolean"
          ? b.enabled
          : DEFAULT_WEB_SEARCH_CONFIG.enabled,
    provider,
    defaultMaxResults,
    timeoutMs,
  };
}

export type MemoryMcpAccessMode = "read_only" | "read_write";

/**
 * 第三方客户端访问 Psyber 记忆 MCP 服务的专属令牌元数据（绝不存明文，仅存 SHA-256 哈希）。
 */
export interface MemoryMcpToken {
  /** 令牌唯一标识（如 mcp_a1b2c3d4e5f6） */
  id: string;
  /** 客户端展示名称（如 claude-code、cursor） */
  name: string;
  /** Bearer Token 的 SHA-256 十六进制哈希 */
  tokenHash: string;
  /** 可选单令牌权限上限：设为 read_only 时即使全局开了 read_write 也仅允许只读 */
  accessMode?: MemoryMcpAccessMode;
  /** 创建时间戳（Unix 毫秒） */
  createdAt: number;
  /** 最近一次调用时间戳（Unix 毫秒） */
  lastUsedAt?: number;
}

/**
 * 对外记忆 MCP 服务配置（落盘于 <dataDir>/config.json 的 memoryMcp 节点）。
 * 开启后进入「出差互斥模式」：暂停内部对话与作息心跳，防止两个 Psyber 同时写记忆分叉。
 */
export interface MemoryMcpConfig {
  /** 总开关（默认 false；开启后开放 /mcp 并暂停内部 Psyber 活动，关闭立即恢复） */
  enabled: boolean;
  /** 读写权限模式（默认 "read_only"；切换为 "read_write" 才暴露写入/编辑工具） */
  accessMode: MemoryMcpAccessMode;
  /** 是否允许非本机回环 IP 访问 /mcp（默认 false；跨机访问建议配合 HTTPS 或 Tailscale） */
  allowRemote: boolean;
  /** 写入模式下是否禁止外部 MCP 修改 core/* 常驻身份与边界文件（默认 true，强烈建议开启） */
  protectCoreFiles: boolean;
  /** 单次 MCP 工具返回的最大字符数（单位：字符，默认 12000，范围 1000..50000；调大保留更多长文细节，调小省客户端上下文） */
  maxOutputChars: number;
  /** 按需单独停用的暴露工具名列表（默认 []） */
  disabledTools: string[];
  /** 是否在 read_write 模式下向外部 MCP 暴露历史记忆搬家任务工具 memory_replay（默认 false；开启后才按游标受控下发历史对话，关闭时彻底隐藏并拒绝调用） */
  replayToolsEnabled: boolean;
  /** 已签发的外部 MCP 客户端令牌列表（仅存哈希） */
  tokens: MemoryMcpToken[];
}

export const DEFAULT_MEMORY_MCP_CONFIG: MemoryMcpConfig = {
  enabled: false,
  accessMode: "read_only",
  allowRemote: false,
  protectCoreFiles: true,
  maxOutputChars: 12_000,
  disabledTools: [],
  replayToolsEnabled: false,
  tokens: [],
};

function sanitizeMemoryMcpTokens(raw: unknown): MemoryMcpToken[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: MemoryMcpToken[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const tokenHash = typeof item.tokenHash === "string" ? item.tokenHash.trim() : "";
    if (!id || !name || !tokenHash || seen.has(id)) continue;
    seen.add(id);
    const accessMode: MemoryMcpAccessMode | undefined =
      item.accessMode === "read_only" || item.accessMode === "read_write"
        ? item.accessMode
        : undefined;
    out.push({
      id,
      name: name.slice(0, 64),
      tokenHash,
      ...(accessMode ? { accessMode } : {}),
      createdAt: typeof item.createdAt === "number" && Number.isFinite(item.createdAt) ? item.createdAt : 0,
      ...(typeof item.lastUsedAt === "number" && Number.isFinite(item.lastUsedAt)
        ? { lastUsedAt: item.lastUsedAt }
        : {}),
    });
  }
  return out;
}

/** 深度合并对外记忆 MCP 配置（防 undefined/null 污染；patch 未提供 tokens 时保留既有令牌） */
export function mergeMemoryMcpConfig(
  base?: Partial<MemoryMcpConfig>,
  patch?: Partial<MemoryMcpConfig>,
): MemoryMcpConfig {
  const b = isPlainRecord(base) ? (base as Partial<MemoryMcpConfig>) : undefined;
  const p = isPlainRecord(patch) ? (patch as Partial<MemoryMcpConfig>) : undefined;
  const accessMode: MemoryMcpAccessMode =
    p?.accessMode === "read_only" || p?.accessMode === "read_write"
      ? p.accessMode
      : b?.accessMode === "read_only" || b?.accessMode === "read_write"
        ? b.accessMode
        : DEFAULT_MEMORY_MCP_CONFIG.accessMode;
  const rawMax = pickFinite(b?.maxOutputChars, p?.maxOutputChars, DEFAULT_MEMORY_MCP_CONFIG.maxOutputChars);
  const maxOutputChars = Math.max(1_000, Math.min(50_000, Math.floor(rawMax)));
  const rawDisabled = Array.isArray(p?.disabledTools)
    ? p!.disabledTools
    : Array.isArray(b?.disabledTools)
      ? b!.disabledTools
      : DEFAULT_MEMORY_MCP_CONFIG.disabledTools;
  const disabledTools = Array.from(
    new Set(
      rawDisabled
        .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        .map((t) => t.trim()),
    ),
  );
  const tokens =
    sanitizeMemoryMcpTokens(p?.tokens) ??
    sanitizeMemoryMcpTokens(b?.tokens) ??
    [];
  return {
    enabled: pickBool(b?.enabled, p?.enabled, DEFAULT_MEMORY_MCP_CONFIG.enabled),
    accessMode,
    allowRemote: pickBool(b?.allowRemote, p?.allowRemote, DEFAULT_MEMORY_MCP_CONFIG.allowRemote),
    protectCoreFiles: pickBool(
      b?.protectCoreFiles,
      p?.protectCoreFiles,
      DEFAULT_MEMORY_MCP_CONFIG.protectCoreFiles,
    ),
    maxOutputChars,
    disabledTools,
    replayToolsEnabled: pickBool(
      b?.replayToolsEnabled,
      p?.replayToolsEnabled,
      DEFAULT_MEMORY_MCP_CONFIG.replayToolsEnabled,
    ),
    tokens,
  };
}

/**
 * 内置观影伴看插件（cinema）桥接配置（集中维护于 <dataDir>/config.json 的 cinema 节点）。
 */
export interface CinemaConfig {
  /** 单次向进程内采集引擎拉取 /pull 或转发工具的超时阈值（单位：毫秒，默认 2500；调小更快降级为纯文字聊天，调大容忍首次动态拼图） */
  timeoutMs: number;
  /** 在 Psyber 开启/结束观影时是否自动联动采集引擎的 /resume 与 /pause 休眠采集（默认 true） */
  syncPauseResume: boolean;
  /** 伴看期间是否默认开启 60 秒内存音频环形缓存与音频回溯（默认 true；关闭后 cowatch 停止缓存、隐藏伴看回溯按钮且 cinema.get_frame_at 不再附加音频） */
  audioRewindEnabled: boolean;
  /** 观影活跃期间是否启用防溢出静默接力缓冲（默认 true；在 cowatch 队列满 100 句前自动收割纯文字时间轴，长时间不说话也不丢剧情） */
  relayEnabled: boolean;
  /** 观影活跃期间后台探查 cowatch /health 队列水位的间隔（单位：秒，默认 10，范围 5..120；调小更及时卡到切场气口，调大更省本机轮询） */
  relayPollIntervalSec: number;
  /** 视觉节奏主轨：未拉取新关键帧达到此数量（默认 12，范围 4..18）时触发自然收割 */
  relayGridFrames: number;
  /** cowatch 的 subtitles_buffered 达到此条数时触发兜底静默收割（单位：条，默认 75，范围 10..95；建议低于 cowatch 100 上限留出安全余量） */
  relayThreshold: number;
  /** 接力缓冲注入单轮上下文的最大字符预算（单位：字符，默认 3600，范围 800..12000；超限时优先用 digest 槽位压成前情提要，未配则按预算保留最新段） */
  relayMaxChars: number;
  /** 伴看期间对方暂未发言且后台按节奏收拢新画面与剧情时，是否允许 Psyber 自主决定是否搭话（默认 false；开启后受冷却与连续未回上限约束，选 [SILENT] 采用阶梯退避且保留接力缓冲） */
  proactiveCommentEnabled: boolean;
  /** 伴看主动开口搭话的最小冷却与用户静默门槛（单位：分钟，默认 2，范围 1..60；调小更贴合快节奏剪辑，调大更克制） */
  proactiveCooldownMin: number;
}

export type OpenListAuthMode = "guest" | "token" | "password";

/**
 * OpenList 只读影视片库配置（非敏感参数存 config.json；Token 与密码强制仅存 0600 credentials.json）。
 */
export interface HubOpenListConfig {
  /** 是否启用 OpenList 影院片库接入（默认 false） */
  enabled: boolean;
  /** OpenList 服务基地址（默认本机 OpenList Desktop：http://127.0.0.1:5244） */
  baseUrl: string;
  /** 允许在影院片库中浏览的影视根目录（默认 "/"，防止误暴露网盘其他目录） */
  rootPath: string;
  /** 鉴权方式：guest（免密游客） / token（永久 API Token） / password（账号密码登录） */
  authMode: OpenListAuthMode;
  /** 账号密码登录时的用户名（仅 authMode="password" 使用，默认 ""） */
  username: string;
  /** 单次 OpenList HTTP 请求超时（单位：毫秒，默认 10000，范围 2000..30000；网络慢或云盘响应慢时可调大） */
  timeoutMs: number;
}

/**
 * 「架子」（Activity Hub）配置（集中维护于 <dataDir>/config.json 的 hub 节点）。
 * TMDB Key 与 OpenList 凭证均为密钥，只存 0600 credentials.json，绝不放这里。
 */
export interface HubConfig {
  /** 是否启用架子（默认 true；关闭后不自动建档、不注册 hub.* 工具） */
  enabled: boolean;
  tmdb: {
    /** TMDB API 基地址（默认官方 v3；自建反代时改这里） */
    baseUrl: string;
    /** 海报图床前缀（默认 w500；w342 更省流量，original 更清晰） */
    imageBaseUrl: string;
    /** 资料语言（默认 zh-CN） */
    language: string;
    /** 单次 TMDB 请求超时（单位：毫秒，默认 8000，范围 1000..30000；网络差调大，调小失败更快） */
    timeoutMs: number;
  };
  /** 伴看结束后等多久再合成分集剧情（单位：秒，默认 90，范围 0..1800；调小可能漏掉还没写完的逐轮摘要，调大归档更晚） */
  plotDelaySec: number;
  /** 书房电子书导入与伴读参数（Spec 07 §7.3） */
  book: {
    /** 单本电子书上传/导入体积上限（单位：MB，默认 50，范围 1..200；调大支持多图重型 EPUB，调小更省磁盘与解析内存） */
    maxFileSizeMb: number;
    /** Psyber 每次调用 hub.book_read_chapter 最多返回的正文字数（单位：字符，默认 8000，范围 1000..30000；调大单次读得更连贯但更费上下文，调小更省额度） */
    maxCharsPerRead: number;
    /** 开启「一起读」时每轮在 Dynamic Tail 注入的当前可视原文窗口字符上限（单位：字符，默认 1200，范围 300..4000；调大伴读视野更宽，调小更轻量） */
    readingContextMaxChars: number;
  };
  /** 额外挂载的本机只读书库目录白名单（默认空，仅使用 <dataDir>/library/books/） */
  libraryDirs: string[];
  /** 可选 OpenList 只读影视片库配置（Spec 12 §4.2） */
  openlist: HubOpenListConfig;
}

export const DEFAULT_HUB_OPENLIST_CONFIG: HubOpenListConfig = {
  enabled: false,
  baseUrl: "http://127.0.0.1:5244",
  rootPath: "/",
  authMode: "guest",
  username: "",
  timeoutMs: 10_000,
};

export const DEFAULT_HUB_CONFIG: HubConfig = {
  enabled: true,
  tmdb: {
    baseUrl: "https://api.themoviedb.org/3",
    imageBaseUrl: "https://image.tmdb.org/t/p/w500",
    language: "zh-CN",
    timeoutMs: 8000,
  },
  plotDelaySec: 90,
  book: {
    maxFileSizeMb: 50,
    maxCharsPerRead: 8000,
    readingContextMaxChars: 1200,
  },
  libraryDirs: [],
  openlist: { ...DEFAULT_HUB_OPENLIST_CONFIG },
};

function normalizeConfigOpenListRoot(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed === "/") return "/";
  const parts = trimmed.split("/").filter((s) => s.length > 0 && s !== ".");
  if (parts.some((s) => s === "..")) return fallback;
  return parts.length === 0 ? "/" : `/${parts.join("/")}`;
}

function normalizeOpenListAuthMode(raw: unknown, fallback: OpenListAuthMode): OpenListAuthMode {
  return raw === "guest" || raw === "token" || raw === "password" ? raw : fallback;
}

export function mergeHubConfig(base?: Partial<HubConfig>, patch?: Partial<HubConfig>): HubConfig {
  const b = isPlainRecord(base) ? (base as Partial<HubConfig>) : undefined;
  const p = isPlainRecord(patch) ? (patch as Partial<HubConfig>) : undefined;
  const bt = isPlainRecord(b?.tmdb) ? (b!.tmdb as Partial<HubConfig["tmdb"]>) : undefined;
  const pt = isPlainRecord(p?.tmdb) ? (p!.tmdb as Partial<HubConfig["tmdb"]>) : undefined;
  const bb = isPlainRecord(b?.book) ? (b!.book as Partial<HubConfig["book"]>) : undefined;
  const pb = isPlainRecord(p?.book) ? (p!.book as Partial<HubConfig["book"]>) : undefined;
  const bo = isPlainRecord(b?.openlist) ? (b!.openlist as Partial<HubOpenListConfig>) : undefined;
  const po = isPlainRecord(p?.openlist) ? (p!.openlist as Partial<HubOpenListConfig>) : undefined;
  const str = (a: unknown, c: unknown, d: string) =>
    typeof c === "string" && c.trim()
      ? c.trim()
      : typeof a === "string" && a.trim()
        ? a.trim()
        : d;
  const cleanDirList = (raw: unknown): string[] | undefined => {
    if (!Array.isArray(raw)) return undefined;
    return Array.from(
      new Set(
        raw
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .map((x) => x.trim()),
      ),
    );
  };
  const libraryDirs =
    cleanDirList(p?.libraryDirs) ?? cleanDirList(b?.libraryDirs) ?? DEFAULT_HUB_CONFIG.libraryDirs;
  const baseOpenListRoot = normalizeConfigOpenListRoot(
    bo?.rootPath,
    DEFAULT_HUB_OPENLIST_CONFIG.rootPath,
  );
  const openListAuthMode = normalizeOpenListAuthMode(
    po?.authMode,
    normalizeOpenListAuthMode(bo?.authMode, DEFAULT_HUB_OPENLIST_CONFIG.authMode),
  );
  const openListUsername =
    typeof po?.username === "string"
      ? po.username.trim()
      : typeof bo?.username === "string"
        ? bo.username.trim()
        : DEFAULT_HUB_OPENLIST_CONFIG.username;
  return {
    enabled:
      typeof p?.enabled === "boolean"
        ? p.enabled
        : typeof b?.enabled === "boolean"
          ? b.enabled
          : DEFAULT_HUB_CONFIG.enabled,
    tmdb: {
      baseUrl: str(bt?.baseUrl, pt?.baseUrl, DEFAULT_HUB_CONFIG.tmdb.baseUrl).replace(/\/+$/, ""),
      imageBaseUrl: str(
        bt?.imageBaseUrl,
        pt?.imageBaseUrl,
        DEFAULT_HUB_CONFIG.tmdb.imageBaseUrl,
      ).replace(/\/+$/, ""),
      language: str(bt?.language, pt?.language, DEFAULT_HUB_CONFIG.tmdb.language),
      timeoutMs: Math.max(
        1000,
        Math.min(
          30_000,
          Math.floor(pickFinite(bt?.timeoutMs, pt?.timeoutMs, DEFAULT_HUB_CONFIG.tmdb.timeoutMs)),
        ),
      ),
    },
    plotDelaySec: Math.max(
      0,
      Math.min(
        1800,
        Math.floor(pickFinite(b?.plotDelaySec, p?.plotDelaySec, DEFAULT_HUB_CONFIG.plotDelaySec)),
      ),
    ),
    book: {
      maxFileSizeMb: Math.max(
        1,
        Math.min(
          200,
          Math.floor(
            pickFinite(bb?.maxFileSizeMb, pb?.maxFileSizeMb, DEFAULT_HUB_CONFIG.book.maxFileSizeMb),
          ),
        ),
      ),
      maxCharsPerRead: Math.max(
        1000,
        Math.min(
          30_000,
          Math.floor(
            pickFinite(
              bb?.maxCharsPerRead,
              pb?.maxCharsPerRead,
              DEFAULT_HUB_CONFIG.book.maxCharsPerRead,
            ),
          ),
        ),
      ),
      readingContextMaxChars: Math.max(
        300,
        Math.min(
          4000,
          Math.floor(
            pickFinite(
              bb?.readingContextMaxChars,
              pb?.readingContextMaxChars,
              DEFAULT_HUB_CONFIG.book.readingContextMaxChars,
            ),
          ),
        ),
      ),
    },
    libraryDirs,
    openlist: {
      enabled:
        typeof po?.enabled === "boolean"
          ? po.enabled
          : typeof bo?.enabled === "boolean"
            ? bo.enabled
            : DEFAULT_HUB_OPENLIST_CONFIG.enabled,
      baseUrl: str(bo?.baseUrl, po?.baseUrl, DEFAULT_HUB_OPENLIST_CONFIG.baseUrl).replace(
        /\/+$/,
        "",
      ),
      rootPath: normalizeConfigOpenListRoot(po?.rootPath, baseOpenListRoot),
      authMode: openListAuthMode,
      username: openListUsername,
      timeoutMs: Math.max(
        2000,
        Math.min(
          30_000,
          Math.floor(
            pickFinite(bo?.timeoutMs, po?.timeoutMs, DEFAULT_HUB_OPENLIST_CONFIG.timeoutMs),
          ),
        ),
      ),
    },
  };
}

export const DEFAULT_CINEMA_CONFIG: CinemaConfig = {
  timeoutMs: 2500,
  syncPauseResume: true,
  audioRewindEnabled: true,
  relayEnabled: true,
  relayPollIntervalSec: 10,
  relayGridFrames: 12,
  relayThreshold: 75,
  relayMaxChars: 3600,
  proactiveCommentEnabled: false,
  proactiveCooldownMin: 2,
};

export function mergeCinemaConfig(
  base?: Partial<CinemaConfig>,
  patch?: Partial<CinemaConfig>,
): CinemaConfig {
  const b = isPlainRecord(base) ? (base as Partial<CinemaConfig>) : undefined;
  const p = isPlainRecord(patch) ? (patch as Partial<CinemaConfig>) : undefined;
  const rawTimeout = pickFinite(b?.timeoutMs, p?.timeoutMs, DEFAULT_CINEMA_CONFIG.timeoutMs);
  const timeoutMs = Math.max(500, Math.min(15_000, Math.floor(rawTimeout)));
  const relayPollIntervalSec = Math.max(
    5,
    Math.min(
      120,
      Math.floor(pickFinite(b?.relayPollIntervalSec, p?.relayPollIntervalSec, DEFAULT_CINEMA_CONFIG.relayPollIntervalSec)),
    ),
  );
  const relayGridFrames = Math.max(
    4,
    Math.min(
      18,
      Math.floor(pickFinite(b?.relayGridFrames, p?.relayGridFrames, DEFAULT_CINEMA_CONFIG.relayGridFrames)),
    ),
  );
  const relayThreshold = Math.max(
    10,
    Math.min(
      95,
      Math.floor(pickFinite(b?.relayThreshold, p?.relayThreshold, DEFAULT_CINEMA_CONFIG.relayThreshold)),
    ),
  );
  const relayMaxChars = Math.max(
    800,
    Math.min(
      12_000,
      Math.floor(pickFinite(b?.relayMaxChars, p?.relayMaxChars, DEFAULT_CINEMA_CONFIG.relayMaxChars)),
    ),
  );
  const proactiveCooldownMin = Math.max(
    1,
    Math.min(
      60,
      Math.floor(pickFinite(b?.proactiveCooldownMin, p?.proactiveCooldownMin, DEFAULT_CINEMA_CONFIG.proactiveCooldownMin)),
    ),
  );
  return {
    timeoutMs,
    syncPauseResume: pickBool(
      b?.syncPauseResume,
      p?.syncPauseResume,
      DEFAULT_CINEMA_CONFIG.syncPauseResume,
    ),
    audioRewindEnabled: pickBool(
      b?.audioRewindEnabled,
      p?.audioRewindEnabled,
      DEFAULT_CINEMA_CONFIG.audioRewindEnabled,
    ),
    relayEnabled: pickBool(b?.relayEnabled, p?.relayEnabled, DEFAULT_CINEMA_CONFIG.relayEnabled),
    relayPollIntervalSec,
    relayGridFrames,
    relayThreshold,
    relayMaxChars,
    proactiveCommentEnabled: pickBool(
      b?.proactiveCommentEnabled,
      p?.proactiveCommentEnabled,
      DEFAULT_CINEMA_CONFIG.proactiveCommentEnabled,
    ),
    proactiveCooldownMin,
  };
}

export type PerceptionDeskAppCategory =
  | "coding"
  | "meeting"
  | "browser"
  | "media"
  | "chat"
  | "writing"
  | "other";

const VALID_DESK_APP_CATEGORIES = new Set<PerceptionDeskAppCategory>([
  "coding",
  "meeting",
  "browser",
  "media",
  "chat",
  "writing",
  "other",
]);

function sanitizeDeskAppCategories(
  raw: unknown,
): Record<string, PerceptionDeskAppCategory> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, PerceptionDeskAppCategory> = {};
  const lowerToKey = new Map<string, string>();
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (!key || key.length > 64 || /[\0\r\n]/.test(key)) continue;
    if (typeof v !== "string" || !VALID_DESK_APP_CATEGORIES.has(v as PerceptionDeskAppCategory)) {
      continue;
    }
    const lower = key.toLowerCase();
    const prevKey = lowerToKey.get(lower);
    if (prevKey !== undefined) {
      delete out[prevKey];
    } else if (lowerToKey.size >= 200) {
      break;
    }
    lowerToKey.set(lower, key);
    out[key] = v as PerceptionDeskAppCategory;
  }
  return out;
}

/** 伴生余光感知：桌面忙闲采集配置（仅 macOS/桌面端空闲/锁屏/前台应用分类，绝不抓窗口标题或按键） */
export interface PerceptionDeskConfig {
  /** 是否开启桌面忙闲感知（默认 false；关闭时停止本机采样并拒收桌面端上报） */
  enabled: boolean;
  /** 本机无桌面客户端上报时，是否允许服务端兜底轮询本机 macOS 桌面（默认 true；远程部署可关闭） */
  localFallback: boolean;
  /** 本机 macOS 自动轮询间隔（单位：秒，默认 60，范围 15..600；调小更灵敏，调大更省子进程开销） */
  pollIntervalSec: number;
  /** 键鼠无操作超过多少分钟判定为 idle 空闲（单位：分钟，默认 5，范围 1..60；调小更敏感，调大容忍看片/读长文） */
  idleThresholdMin: number;
  /** 两次活跃间隔小于多少分钟时仍算作同一段连续工作（单位：分钟，默认 10，范围 1..60；调大容忍中途倒水不断开计数） */
  streakGraceMin: number;
  /** 用户自定义的桌面应用分类映射（App 展示名 -> 粗分类，含 other 表示忽略/保持其他） */
  appCategories?: Record<string, PerceptionDeskAppCategory>;
}

/** 伴生余光感知：语义地点（仅收 home/work/out 等语义标签，硬拦截 GPS 坐标） */
export interface PerceptionPlaceConfig {
  /** 是否允许接收外部上报（如 iOS 地理围栏 / 快捷指令）的语义地点（默认 false） */
  enabled: boolean;
}

/** 伴生余光感知：手机专注态（work/driving/sleep/off） */
export interface PerceptionPhoneConfig {
  /** 是否允许接收外部上报的手机专注态（默认 false） */
  enabled: boolean;
}

/** 伴生余光感知：天气与剧变边沿（免 Key Open-Meteo，超时静默降级） */
export interface PerceptionWeatherConfig {
  /** 是否开启天气与剧变感知（默认 false） */
  enabled: boolean;
  /** 城市名（可选，如 "Shanghai" 或 "上海"；优先使用经纬度） */
  city?: string;
  /** 粗略纬度（可选，-90..90，两位小数即可） */
  latitude?: number;
  /** 粗略经度（可选，-180..180，两位小数即可） */
  longitude?: number;
  /** 天气轮询间隔（单位：分钟，默认 45，范围 15..360；调小更快捕捉阵雨，调大省网络请求） */
  pollIntervalMin: number;
  /** 判定“剧烈降温/升温”的 24h 温差阈值（单位：℃，默认 6，范围 3..15；调小更敏感） */
  tempSwingThresholdC: number;
}

/** 伴生余光感知：音乐播放两态边沿（外部 App 余光或内置唱片胶囊同步，暂停不刷屏） */
export interface PerceptionMusicConfig {
  /** 是否开启音乐两态感知（默认 false） */
  enabled: boolean;
  /** 是否在快照与对话余光中保留歌名与歌手（默认 true；关闭后仅保留“正在听音乐 / 停了”） */
  includeTrackInfo: boolean;
}

/** 伴生余光感知：生活节律边沿（起床 / 睡前插电 / 外出低电 / 昨晚睡眠粗档位） */
export interface PerceptionRoutineConfig {
  /** 是否允许接收生活节律边沿上报（默认 false） */
  enabled: boolean;
}

/** 伴生余光感知：零隐私环境增强（客户端时区同步、地区法定节假日/调休、天气日落与 AQI 边沿） */
export interface PerceptionAmbientConfig {
  /** 是否开启零隐私环境增强（默认 false） */
  enabled: boolean;
  /** 节假日与调休规则地区（默认 "CN"；设为 "NONE" 关闭） */
  region: "CN" | "NONE";
  /** 客户端上报新 IANA 时区时是否自动同步至 config.timezone 并重排睡眠窗（默认 false） */
  autoSyncTimezone: boolean;
}

/** 伴生余光感知：多端客户端在场感（前后台与活跃平台，仅更新快照不刷账本） */
export interface PerceptionPresenceConfig {
  /** 是否开启多端在场感（默认 false） */
  enabled: boolean;
}

/** 伴生余光感知：客户端本地脱敏后的日程忙闲时间块（严禁包含日程标题/地点/参会人） */
export interface PerceptionCalendarBusyConfig {
  /** 是否允许接收客户端本地脱敏后的忙闲时间块（默认 false） */
  enabled: boolean;
}

export interface PerceptionHabitConfig {
  /** 0-token 本地作息/互动节律基线开关（默认 false；强绑定 perception.enabled） */
  enabled: boolean;
  /** 工作日桶回溯天数（14..45，默认 21） */
  workdayWindowDays: number;
  /** 休息日桶回溯天数（28..90，默认 56） */
  offdayWindowDays: number;
}

/**
 * 伴生余光感知总配置（落盘于 <dataDir>/config.json 的 perception 节点）。
 * 严守 NG-6：默认全部关闭，由用户显式划定采集上限；系统绝不内置管家式自动提醒规则。
 */
export interface PerceptionConfig {
  /** 总开关（默认 false；关闭时停跑所有采集器、拒收上报、不向对话注入 <perception>） */
  enabled: boolean;
  desk: PerceptionDeskConfig;
  place: PerceptionPlaceConfig;
  phone: PerceptionPhoneConfig;
  weather: PerceptionWeatherConfig;
  music: PerceptionMusicConfig;
  routine: PerceptionRoutineConfig;
  ambient: PerceptionAmbientConfig;
  presence: PerceptionPresenceConfig;
  /** 纯可选的「同屋在场感」（独立于桌面监控总开关，仅限 Psyber 屋子内部：书架翻章/唱片机听歌/书桌动笔） */
  housePresence: PerceptionPresenceConfig;
  calendarBusy: PerceptionCalendarBusyConfig;
  /** 0-token 本地作息/互动节律基线（强绑定 perception.enabled，仅读时间戳，绝不读正文） */
  habit: PerceptionHabitConfig;
  /** 是否向 <dataDir>/logs/perception.jsonl 追加结构化调试日志（默认 true，超 2MB 自动轮转） */
  logEnabled: boolean;
}

export const DEFAULT_PERCEPTION_CONFIG: PerceptionConfig = {
  enabled: false,
  desk: {
    enabled: false,
    localFallback: true,
    pollIntervalSec: 60,
    idleThresholdMin: 5,
    streakGraceMin: 10,
  },
  place: {
    enabled: false,
  },
  phone: {
    enabled: false,
  },
  weather: {
    enabled: false,
    pollIntervalMin: 45,
    tempSwingThresholdC: 6,
  },
  music: {
    enabled: false,
    includeTrackInfo: true,
  },
  routine: {
    enabled: false,
  },
  ambient: {
    enabled: false,
    region: "CN",
    autoSyncTimezone: false,
  },
  presence: {
    enabled: false,
  },
  housePresence: {
    enabled: false,
  },
  calendarBusy: {
    enabled: false,
  },
  habit: {
    enabled: false,
    workdayWindowDays: 21,
    offdayWindowDays: 56,
  },
  logEnabled: true,
};

export function mergePerceptionConfig(
  base?: Partial<PerceptionConfig>,
  patch?: Partial<PerceptionConfig>,
): PerceptionConfig {
  const b = isPlainRecord(base) ? (base as Partial<PerceptionConfig>) : undefined;
  const p = isPlainRecord(patch) ? (patch as Partial<PerceptionConfig>) : undefined;
  const bDesk = isPlainRecord(b?.desk) ? (b!.desk as Partial<PerceptionDeskConfig>) : undefined;
  const pDesk = isPlainRecord(p?.desk) ? (p!.desk as Partial<PerceptionDeskConfig>) : undefined;
  const bPlace = isPlainRecord(b?.place) ? (b!.place as Partial<PerceptionPlaceConfig>) : undefined;
  const pPlace = isPlainRecord(p?.place) ? (p!.place as Partial<PerceptionPlaceConfig>) : undefined;
  const bPhone = isPlainRecord(b?.phone) ? (b!.phone as Partial<PerceptionPhoneConfig>) : undefined;
  const pPhone = isPlainRecord(p?.phone) ? (p!.phone as Partial<PerceptionPhoneConfig>) : undefined;
  const bWeather = isPlainRecord(b?.weather)
    ? (b!.weather as Partial<PerceptionWeatherConfig>)
    : undefined;
  const pWeather = isPlainRecord(p?.weather)
    ? (p!.weather as Partial<PerceptionWeatherConfig>)
    : undefined;
  const bMusic = isPlainRecord(b?.music) ? (b!.music as Partial<PerceptionMusicConfig>) : undefined;
  const pMusic = isPlainRecord(p?.music) ? (p!.music as Partial<PerceptionMusicConfig>) : undefined;
  const bRoutine = isPlainRecord(b?.routine)
    ? (b!.routine as Partial<PerceptionRoutineConfig>)
    : undefined;
  const pRoutine = isPlainRecord(p?.routine)
    ? (p!.routine as Partial<PerceptionRoutineConfig>)
    : undefined;
  const bAmbient = isPlainRecord(b?.ambient)
    ? (b!.ambient as Partial<PerceptionAmbientConfig>)
    : undefined;
  const pAmbient = isPlainRecord(p?.ambient)
    ? (p!.ambient as Partial<PerceptionAmbientConfig>)
    : undefined;
  const bPresence = isPlainRecord(b?.presence)
    ? (b!.presence as Partial<PerceptionPresenceConfig>)
    : undefined;
  const pPresence = isPlainRecord(p?.presence)
    ? (p!.presence as Partial<PerceptionPresenceConfig>)
    : undefined;
  const bHousePresence = isPlainRecord(b?.housePresence)
    ? (b!.housePresence as Partial<PerceptionPresenceConfig>)
    : undefined;
  const pHousePresence = isPlainRecord(p?.housePresence)
    ? (p!.housePresence as Partial<PerceptionPresenceConfig>)
    : undefined;
  const bCalendarBusy = isPlainRecord(b?.calendarBusy)
    ? (b!.calendarBusy as Partial<PerceptionCalendarBusyConfig>)
    : undefined;
  const pCalendarBusy = isPlainRecord(p?.calendarBusy)
    ? (p!.calendarBusy as Partial<PerceptionCalendarBusyConfig>)
    : undefined;
  const bHabit = isPlainRecord(b?.habit)
    ? (b!.habit as Partial<PerceptionHabitConfig>)
    : undefined;
  const pHabit = isPlainRecord(p?.habit)
    ? (p!.habit as Partial<PerceptionHabitConfig>)
    : undefined;

  const rawRegion = pAmbient?.region ?? bAmbient?.region;
  const region: PerceptionAmbientConfig["region"] =
    rawRegion === "NONE" ? "NONE" : DEFAULT_PERCEPTION_CONFIG.ambient.region;

  const rawCity =
    pWeather?.city !== undefined
      ? typeof pWeather.city === "string"
        ? pWeather.city.trim().slice(0, 64)
        : ""
      : typeof bWeather?.city === "string"
        ? bWeather.city.trim().slice(0, 64)
        : "";

  const pickCoord = (
    bv: unknown,
    pv: unknown,
    min: number,
    max: number,
  ): number | undefined => {
    if (pv === null) return undefined;
    const candidate = pv !== undefined ? pv : bv;
    if (typeof candidate !== "number" || !Number.isFinite(candidate)) return undefined;
    if (candidate < min || candidate > max) return undefined;
    return candidate;
  };
  const latitude = pickCoord(bWeather?.latitude, pWeather?.latitude, -90, 90);
  const longitude = pickCoord(bWeather?.longitude, pWeather?.longitude, -180, 180);

  const appCategories =
    pDesk && Object.prototype.hasOwnProperty.call(pDesk, "appCategories")
      ? sanitizeDeskAppCategories(pDesk.appCategories)
      : sanitizeDeskAppCategories(bDesk?.appCategories);

  return {
    enabled: pickBool(b?.enabled, p?.enabled, DEFAULT_PERCEPTION_CONFIG.enabled),
    desk: {
      enabled: pickBool(bDesk?.enabled, pDesk?.enabled, DEFAULT_PERCEPTION_CONFIG.desk.enabled),
      localFallback: pickBool(
        bDesk?.localFallback,
        pDesk?.localFallback,
        DEFAULT_PERCEPTION_CONFIG.desk.localFallback,
      ),
      pollIntervalSec: Math.max(
        15,
        Math.min(
          600,
          Math.floor(
            pickFinite(
              bDesk?.pollIntervalSec,
              pDesk?.pollIntervalSec,
              DEFAULT_PERCEPTION_CONFIG.desk.pollIntervalSec,
            ),
          ),
        ),
      ),
      idleThresholdMin: Math.max(
        1,
        Math.min(
          60,
          Math.floor(
            pickFinite(
              bDesk?.idleThresholdMin,
              pDesk?.idleThresholdMin,
              DEFAULT_PERCEPTION_CONFIG.desk.idleThresholdMin,
            ),
          ),
        ),
      ),
      streakGraceMin: Math.max(
        1,
        Math.min(
          60,
          Math.floor(
            pickFinite(
              bDesk?.streakGraceMin,
              pDesk?.streakGraceMin,
              DEFAULT_PERCEPTION_CONFIG.desk.streakGraceMin,
            ),
          ),
        ),
      ),
      ...(appCategories && Object.keys(appCategories).length > 0 ? { appCategories } : {}),
    },
    place: {
      enabled: pickBool(bPlace?.enabled, pPlace?.enabled, DEFAULT_PERCEPTION_CONFIG.place.enabled),
    },
    phone: {
      enabled: pickBool(bPhone?.enabled, pPhone?.enabled, DEFAULT_PERCEPTION_CONFIG.phone.enabled),
    },
    weather: {
      enabled: pickBool(
        bWeather?.enabled,
        pWeather?.enabled,
        DEFAULT_PERCEPTION_CONFIG.weather.enabled,
      ),
      ...(rawCity ? { city: rawCity } : {}),
      ...(latitude !== undefined && longitude !== undefined ? { latitude, longitude } : {}),
      pollIntervalMin: Math.max(
        15,
        Math.min(
          360,
          Math.floor(
            pickFinite(
              bWeather?.pollIntervalMin,
              pWeather?.pollIntervalMin,
              DEFAULT_PERCEPTION_CONFIG.weather.pollIntervalMin,
            ),
          ),
        ),
      ),
      tempSwingThresholdC: Math.max(
        3,
        Math.min(
          15,
          pickFinite(
            bWeather?.tempSwingThresholdC,
            pWeather?.tempSwingThresholdC,
            DEFAULT_PERCEPTION_CONFIG.weather.tempSwingThresholdC,
          ),
        ),
      ),
    },
    music: {
      enabled: pickBool(bMusic?.enabled, pMusic?.enabled, DEFAULT_PERCEPTION_CONFIG.music.enabled),
      includeTrackInfo: pickBool(
        bMusic?.includeTrackInfo,
        pMusic?.includeTrackInfo,
        DEFAULT_PERCEPTION_CONFIG.music.includeTrackInfo,
      ),
    },
    routine: {
      enabled: pickBool(
        bRoutine?.enabled,
        pRoutine?.enabled,
        DEFAULT_PERCEPTION_CONFIG.routine.enabled,
      ),
    },
    ambient: {
      enabled: pickBool(
        bAmbient?.enabled,
        pAmbient?.enabled,
        DEFAULT_PERCEPTION_CONFIG.ambient.enabled,
      ),
      region,
      autoSyncTimezone: pickBool(
        bAmbient?.autoSyncTimezone,
        pAmbient?.autoSyncTimezone,
        DEFAULT_PERCEPTION_CONFIG.ambient.autoSyncTimezone,
      ),
    },
    presence: {
      enabled: pickBool(
        bPresence?.enabled,
        pPresence?.enabled,
        DEFAULT_PERCEPTION_CONFIG.presence.enabled,
      ),
    },
    housePresence: {
      enabled: pickBool(
        bHousePresence?.enabled,
        pHousePresence?.enabled,
        DEFAULT_PERCEPTION_CONFIG.housePresence.enabled,
      ),
    },
    calendarBusy: {
      enabled: pickBool(
        bCalendarBusy?.enabled,
        pCalendarBusy?.enabled,
        DEFAULT_PERCEPTION_CONFIG.calendarBusy.enabled,
      ),
    },
    habit: {
      enabled: pickBool(bHabit?.enabled, pHabit?.enabled, DEFAULT_PERCEPTION_CONFIG.habit.enabled),
      workdayWindowDays: Math.max(
        14,
        Math.min(
          45,
          Math.floor(
            pickFinite(
              bHabit?.workdayWindowDays,
              pHabit?.workdayWindowDays,
              DEFAULT_PERCEPTION_CONFIG.habit.workdayWindowDays,
            ),
          ),
        ),
      ),
      offdayWindowDays: Math.max(
        28,
        Math.min(
          90,
          Math.floor(
            pickFinite(
              bHabit?.offdayWindowDays,
              pHabit?.offdayWindowDays,
              DEFAULT_PERCEPTION_CONFIG.habit.offdayWindowDays,
            ),
          ),
        ),
      ),
    },
    logEnabled: pickBool(b?.logEnabled, p?.logEnabled, DEFAULT_PERCEPTION_CONFIG.logEnabled),
  };
}

/** 网易云音乐支持请求的音质档位（对应 song_url_v1 的 level 参数） */
export const NETEASE_AUDIO_QUALITIES = [
  "standard",
  "higher",
  "exhigh",
  "lossless",
  "hires",
  "jyeffect",
  "sky",
  "jymaster",
] as const;

export type NeteaseAudioQuality = (typeof NETEASE_AUDIO_QUALITIES)[number];

export function isNeteaseAudioQuality(raw: unknown): raw is NeteaseAudioQuality {
  return (
    typeof raw === "string" &&
    (NETEASE_AUDIO_QUALITIES as readonly string[]).includes(raw)
  );
}

/** 唱片角音乐扩展配置（落盘于 <dataDir>/config.json 的 music 节点，绝不含 Cookie 等敏感凭证） */
export interface MusicConfig {
  /** 是否开启内置唱片角接口与音源（默认 true） */
  enabled: boolean;
  /** 是否挂载可选网易云音乐音源适配（默认 true；关闭后仅使用本地曲库与内置氛围白噪音） */
  neteaseEnabled: boolean;
  /** 网易云音乐请求音质档位（默认 "exhigh" 极高 320k；可选 standard/higher/exhigh/lossless/hires/jyeffect(高清臻音)/sky/jymaster；档位越高音质越好但文件更大、起播缓冲略慢且高档位需 VIP，单曲不支持时自动回落 exhigh） */
  neteaseQuality: NeteaseAudioQuality;
  /** 可选额外只读本地曲库目录（默认扫描 <dataDir>/library/music/） */
  localDirs?: string[];
}

export const DEFAULT_MUSIC_CONFIG: MusicConfig = {
  enabled: true,
  neteaseEnabled: true,
  neteaseQuality: "exhigh",
};

export function mergeMusicConfig(
  base?: Partial<MusicConfig>,
  patch?: Partial<MusicConfig>,
): MusicConfig {
  const b = isPlainRecord(base) ? (base as Partial<MusicConfig>) : undefined;
  const p = isPlainRecord(patch) ? (patch as Partial<MusicConfig>) : undefined;
  const rawDirs = p?.localDirs !== undefined ? p.localDirs : b?.localDirs;
  const localDirs = Array.isArray(rawDirs)
    ? rawDirs
        .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
        .map((d) => d.trim().slice(0, 512))
        .slice(0, 12)
    : undefined;
  const neteaseQuality: NeteaseAudioQuality = isNeteaseAudioQuality(p?.neteaseQuality)
    ? p.neteaseQuality
    : isNeteaseAudioQuality(b?.neteaseQuality)
      ? b.neteaseQuality
      : DEFAULT_MUSIC_CONFIG.neteaseQuality;
  return {
    enabled: pickBool(b?.enabled, p?.enabled, DEFAULT_MUSIC_CONFIG.enabled),
    neteaseEnabled: pickBool(
      b?.neteaseEnabled,
      p?.neteaseEnabled,
      DEFAULT_MUSIC_CONFIG.neteaseEnabled,
    ),
    neteaseQuality,
    ...(localDirs && localDirs.length > 0 ? { localDirs } : {}),
  };
}

/**
 * 单 Psyber 实例核心配置（存盘于 <dataDir>/config.json，绝不含明文密钥）。
 */
/** 用户主动挂出的双人状态签（心绪短句 + 勿扰开关，绝非系统偷窥猜测） */
export interface UserStatusConfig {
  /** 用户主动留下的简短心绪（最多 60 字），默认 null */
  moodText: string | null;
  /** 勿扰开关：开启时自动抑制Psyber非紧急主动 wake 推送，默认 false */
  undisturbed: boolean;
  /** 最近一次状态更新时间戳（Unix 毫秒） */
  updatedAt: number;
}

/** Psyber 主动挂在左上角的个签/心绪短句（与 UserStatusConfig 对称，独立于门状态机） */
export interface ResidentStatusConfig {
  /** Psyber 个签/心绪短句（最多 60 字），默认 null */
  moodText: string | null;
  /** 最近一次个签更新时间戳（Unix 毫秒） */
  updatedAt: number;
}

export interface PsyberConfig {
  /** 实例唯一 UUID，用于多地址防串连校验与抽屉域分离；首次初始化生成，不可静默重置 */
  instanceId: string;
  /** IANA 时区标识，默认 "Asia/Shanghai"；影响本地日切分、作息静默窗、TTL 到期日与热备命名 */
  timezone: string;
  /** 一扇门状态机（open / quiet / closed / cooling_off / departed） */
  door: {
    /** 当前门状态，默认 "open"；设为 "closed" / "cooling_off" 时发消息落盘为 door_note 且不唤醒 AI；"departed" 永久只读 */
    state: DoorState;
    /** 历史兼容字段（新个签统一存 residentStatus.moodText） */
    note: string | null;
    /** 最近一次门状态变更时间戳（Unix 毫秒） */
    updatedAt: number;
    /** 进入正式冷静期（cooling_off）的起始时间戳（Unix 毫秒）；离开冷静期时清零 */
    coolingOffStartedAt?: number | null;
    /** 正式告别并进入 departed 的时间戳（Unix 毫秒） */
    departedAt?: number | null;
    /** 正式告别信全文（与 DEPARTED.md 同步保存，供只读态前端展示） */
    farewell?: string | null;
  };
  /** 用户侧双人状态签（心绪短句与勿扰开关） */
  userStatus?: UserStatusConfig;
  /** Psyber 侧左上角个签/心绪短句 */
  residentStatus?: ResidentStatusConfig;
  /** 是否开启召回评测检视模式（服务端持久化，默认 false） */
  recallEvalMode?: boolean;
  /** 开启召回评测检视时是否坦诚告知Psyber（可选透明化开关，默认 false） */
  recallEvalNoticeResident?: boolean;
  /** 在每轮 chat（及活跃伴看 wake）尾部追加轻量自然感锚点（<style_anchor>，零破坏 Prompt Cache，默认 false） */
  dynamicStyleAnchor?: boolean;
  /**
   * 是否按 session_id 持久化冻结 Layer 1 `<session_baseline>` 快照（默认 true）：
   * - true（稳定运行推荐）：服务短停重启后同会话直接复用首轮冻结的 `<session_baseline>`，避免进度/状态变化击穿 Prompt Cache #1；
   * - false（或设置环境变量 `PSYBER_FRESH_BASELINE=1`）：开发调试期每次重启服务都按实时状态重新生成 `<session_baseline>`，方便立即观察新拼装效果（但同会话重启会失效一次前缀缓存）。
   */
  persistSessionBaseline?: boolean;
  /** 已配对客户端设备列表（仅存 token 哈希） */
  auth: {
    devices: PairedDevice[];
  };
  /** 召回可调参数（缺失字段自动回落 DEFAULT_RECALL_CONFIG） */
  recall?: RecallConfig;
  /** 快脑只读体检雷达可调参数（缺失字段自动回落 DEFAULT_RADAR_CONFIG） */
  radar?: RadarConfig;
  /** 记忆整理写后独立复核与自主修订配置（缺失字段自动回落 DEFAULT_REVIEW_CONFIG） */
  review?: ReviewConfig;
  /** 运行日志与诊断观测配置（缺失字段自动回落 DEFAULT_DIAGNOSTICS_CONFIG） */
  diagnostics?: DiagnosticsConfig;
  /** 历史工具返回跨轮折叠配置（缺失字段自动回落 DEFAULT_TOOL_RESULT_FOLDING_CONFIG） */
  toolResultFolding?: ToolResultFoldingConfig;
  /** 引用感知媒体仓分级清理配置（缺失字段自动回落 DEFAULT_MEDIA_CLEANUP_CONFIG） */
  mediaCleanup?: MediaCleanupConfig;
  /** 自动云端备份与轮转配置（默认关闭，加密口令仅存 credentials.json） */
  backup?: BackupConfig;
  /** 作息静默窗与心跳参数 */
  circadian?: CircadianConfig;
  /** 周期脉冲主动唤醒门控参数（Spec 06） */
  pulse?: PulseConfig;
  /** 离线通知通道配置 */
  notifications?: NotificationsConfig;
  /** 双人头像内容寻址哈希（落盘 media/ 且 pinned = 1） */
  avatars?: AvatarsConfig;
  /** LLM 槽位与 Provider 非敏感配置（明文 API Key 存 credentials.json） */
  llm?: LlmConfig;
  /** 外部 MCP 服务器清单（Tier 3 工具池，敏感令牌经 ${cred:<key>} 引用 credentials.json） */
  mcpServers?: McpServerConfig[];
  /** 对外暴露记忆工具的 MCP 服务端配置（开启时进入出差互斥模式，默认关闭） */
  memoryMcp?: MemoryMcpConfig;
  /** 内置 bash 工具安全边界配置（允许目录、超时与输出上限） */
  bash?: BashToolConfig;
  /** 内置原生联网搜索配置（密钥仅存 credentials.json；配置 Key 且启用时常驻 Tier 1） */
  webSearch?: WebSearchConfig;
  /** 内置观影伴看（cinema）本地采集桥接配置（如 cowatch HTTP /pull） */
  cinema?: CinemaConfig;
  /** 伴生余光感知采集上限配置（默认全部关闭，绝不静默采集） */
  perception?: PerceptionConfig;
  /** 内置唱片角与可插拔音源配置（默认开启本地曲库/白噪与可选网易云适配） */
  music?: MusicConfig;
  /** 「架子」共享书影音档案配置（Spec 07 §7.1；Phase 1a 只启用影视 + TMDB 建档） */
  hub?: HubConfig;
  /** 运行 Psyber 自建服务的设备名称（如 "Mac mini" / "家里服务器"；留空时按运行平台自动识别，注入 main.md 的 {{service_device}}） */
  serviceDevice?: string;
  /** 用户自定义补充提示词（留空时不注入；非空时自动注入 main.md 的 {{user_prompt}}） */
  userPrompt?: string;
  /** 用户自定义补充提示词最近一次修改时间戳（Unix 毫秒） */
  userPromptUpdatedAt?: number;
  /** 用户手动停用的非核心扩展工具名列表（Tier 1 元工具不可停用） */
  disabledTools?: string[];
  /** 是否已完成初生引导 */
  genesisCompleted?: boolean;
}

/** 按当前运行平台推算默认的部署设备称呼（当 config.serviceDevice 未显式设置时作为 {{service_device}} 兜底值） */
export function detectServiceDevice(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return "Mac";
  if (platform === "win32") return "Windows 电脑";
  if (platform === "linux") return "Linux 设备";
  return "本地设备";
}

/**
 * 原子写二进制或文本文件（同文件系统 .tmp 暂存 + fsync 刷盘 + rename 替换），防止断电留下半截文件。
 */
export async function atomicWriteBytes(
  dataDir: string,
  absTarget: string,
  bytes: Uint8Array,
): Promise<void> {
  await fs.mkdir(path.dirname(absTarget), { recursive: true });
  const tmpDir = path.join(dataDir, ".tmp");
  await fs.mkdir(tmpDir, { recursive: true });
  const tmpPath = path.join(tmpDir, `${crypto.randomUUID()}.tmp`);
  const fh = await fs.open(tmpPath, "w");
  try {
    await fh.writeFile(bytes);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmpPath, absTarget);
}

/**
 * 原子写文件（同文件系统 .tmp 暂存 + fsync 刷盘 + rename 替换），防止断电留下半截文件。
 */
export async function atomicWriteFile(
  dataDir: string,
  absTarget: string,
  content: string,
): Promise<void> {
  await fs.mkdir(path.dirname(absTarget), { recursive: true });
  const tmpDir = path.join(dataDir, ".tmp");
  await fs.mkdir(tmpDir, { recursive: true });
  const tmpPath = path.join(tmpDir, `${crypto.randomUUID()}.tmp`);
  const fh = await fs.open(tmpPath, "w");
  try {
    await fh.writeFile(content, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmpPath, absTarget);
}

/** 初始化单个 Psyber 数据目录骨架（Ring 1 仅建必需目录） */
export async function initDataDir(dataDir: string): Promise<void> {
  const dirs = [
    dataDir,
    path.join(dataDir, ".tmp"),
    path.join(dataDir, "media"),
    path.join(dataDir, "stickers"),
    path.join(dataDir, "backups"),
    path.join(dataDir, "logs"),
    path.join(dataDir, "memory"),
    path.join(dataDir, "memory", "core"),
    path.join(dataDir, "memory", "episodes"),
    path.join(dataDir, "memory", "threads"),
    path.join(dataDir, "memory", "lessons"),
    path.join(dataDir, "memory", "entities"),
    path.join(dataDir, "memory", "favorite"),
  ];
  for (const d of dirs) {
    await fs.mkdir(d, { recursive: true });
  }
}

/**
 * 读取或首次创建 config.json。
 * 仅在文件不存在（ENOENT）时初始化新配置；若文件损坏或无权限则显式抛错，绝不静默覆盖 instanceId。
 */
export async function loadOrCreateConfig(
  dataDir: string,
  nowMs: number,
  defaultTimeZone = "Asia/Shanghai",
): Promise<PsyberConfig> {
  const configPath = path.join(dataDir, "config.json");
  let raw: string;
  try {
    raw = await fs.readFile(configPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw new Error(`无法读取配置文件 ${configPath}: ${(err as Error).message}`);
    }
    const cfg: PsyberConfig = {
      instanceId: crypto.randomUUID(),
      timezone: defaultTimeZone,
      door: {
        state: "open",
        note: null,
        updatedAt: nowMs,
      },
      auth: {
        devices: [],
      },
      recall: mergeRecallConfig(),
      radar: mergeRadarConfig(),
      review: mergeReviewConfig(),
      diagnostics: mergeDiagnosticsConfig(),
      toolResultFolding: mergeToolResultFoldingConfig(),
      mediaCleanup: mergeMediaCleanupConfig(),
      backup: mergeBackupConfig(),
      circadian: mergeCircadianConfig(),
      pulse: mergePulseConfig(),
      notifications: { ...DEFAULT_NOTIFICATIONS_CONFIG },
      mcpServers: createDefaultMcpServers(),
      memoryMcp: mergeMemoryMcpConfig(),
      cinema: mergeCinemaConfig(),
      perception: mergePerceptionConfig(),
      music: mergeMusicConfig(),
      hub: mergeHubConfig(),
      genesisCompleted: false,
    };
    await saveConfig(dataDir, cfg);
    return cfg;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`配置文件 ${configPath} JSON 损坏，已拒绝覆盖以保护 instanceId: ${(err as Error).message}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`配置文件 ${configPath} 结构非法，顶层必须为 JSON 对象`);
  }
  const cfg = parsed as Partial<PsyberConfig>;
  if (typeof cfg.instanceId !== "string" || !cfg.instanceId.trim()) {
    throw new Error(`配置文件 ${configPath} 缺少有效 instanceId`);
  }
  return {
    instanceId: cfg.instanceId,
    timezone: typeof cfg.timezone === "string" && cfg.timezone.trim() ? cfg.timezone : defaultTimeZone,
    door: cfg.door ?? { state: "open", note: null, updatedAt: nowMs },
    auth: {
      devices: Array.isArray(cfg.auth?.devices) ? cfg.auth.devices : [],
    },
    recall: mergeRecallConfig(cfg.recall),
    radar: mergeRadarConfig(cfg.radar),
    review: mergeReviewConfig(cfg.review),
    diagnostics: mergeDiagnosticsConfig(cfg.diagnostics),
    toolResultFolding: mergeToolResultFoldingConfig(cfg.toolResultFolding),
    mediaCleanup: mergeMediaCleanupConfig(cfg.mediaCleanup),
    backup: mergeBackupConfig(cfg.backup),
    circadian: mergeCircadianConfig(cfg.circadian),
    pulse: mergePulseConfig(cfg.pulse),
    notifications: {
      ...DEFAULT_NOTIFICATIONS_CONFIG,
      ...(cfg.notifications ?? {}),
    },
    userStatus: cfg.userStatus
      ? {
          moodText:
            typeof cfg.userStatus.moodText === "string" && cfg.userStatus.moodText.trim()
              ? cfg.userStatus.moodText.trim().slice(0, 60)
              : null,
          undisturbed: cfg.userStatus.undisturbed === true,
          updatedAt:
            typeof cfg.userStatus.updatedAt === "number" ? cfg.userStatus.updatedAt : nowMs,
        }
      : undefined,
    // 平滑兼容旧版 door.note：若尚未写入 residentStatus 且旧配置带有非空门牌便签，自动迁为初始个签
    residentStatus: cfg.residentStatus
      ? {
          moodText:
            typeof cfg.residentStatus.moodText === "string" && cfg.residentStatus.moodText.trim()
              ? cfg.residentStatus.moodText.trim().slice(0, 60)
              : null,
          updatedAt:
            typeof cfg.residentStatus.updatedAt === "number" ? cfg.residentStatus.updatedAt : nowMs,
        }
      : typeof cfg.door?.note === "string" && cfg.door.note.trim()
        ? {
            moodText: cfg.door.note.trim().slice(0, 60),
            updatedAt: typeof cfg.door.updatedAt === "number" ? cfg.door.updatedAt : nowMs,
          }
        : undefined,
    recallEvalMode: Boolean(cfg.recallEvalMode),
    recallEvalNoticeResident: Boolean(cfg.recallEvalNoticeResident),
    dynamicStyleAnchor: Boolean(cfg.dynamicStyleAnchor),
    persistSessionBaseline: cfg.persistSessionBaseline !== false,
    avatars: cfg.avatars
      ? {
          ...(typeof cfg.avatars.userHash === "string" && cfg.avatars.userHash.trim()
            ? { userHash: cfg.avatars.userHash.trim() }
            : {}),
          ...(typeof cfg.avatars.residentHash === "string" && cfg.avatars.residentHash.trim()
            ? { residentHash: cfg.avatars.residentHash.trim() }
            : {}),
        }
      : undefined,
    llm: cfg.llm,
    mcpServers: Array.isArray(cfg.mcpServers) ? cfg.mcpServers : createDefaultMcpServers(),
    memoryMcp: mergeMemoryMcpConfig(cfg.memoryMcp),
    cinema: mergeCinemaConfig(cfg.cinema),
    perception: mergePerceptionConfig(cfg.perception),
    music: mergeMusicConfig(cfg.music),
    hub: mergeHubConfig(cfg.hub),
    webSearch: mergeWebSearchConfig(cfg.webSearch),
    bash: cfg.bash
      ? {
          ...(Array.isArray(cfg.bash.allowedDirs)
            ? {
                allowedDirs: cfg.bash.allowedDirs.filter(
                  (d): d is string => typeof d === "string" && d.trim().length > 0,
                ),
              }
            : {}),
          ...(typeof cfg.bash.timeoutMs === "number" && Number.isFinite(cfg.bash.timeoutMs)
            ? { timeoutMs: cfg.bash.timeoutMs }
            : {}),
          ...(typeof cfg.bash.maxOutputChars === "number" && Number.isFinite(cfg.bash.maxOutputChars)
            ? { maxOutputChars: cfg.bash.maxOutputChars }
            : {}),
        }
      : undefined,
    ...(typeof cfg.serviceDevice === "string" && cfg.serviceDevice.trim()
      ? { serviceDevice: cfg.serviceDevice.trim().slice(0, 64) }
      : {}),
    ...(typeof cfg.userPrompt === "string" && cfg.userPrompt.trim()
      ? { userPrompt: cfg.userPrompt.trim().slice(0, 8000) }
      : {}),
    ...(typeof cfg.userPromptUpdatedAt === "number" && Number.isFinite(cfg.userPromptUpdatedAt)
      ? { userPromptUpdatedAt: cfg.userPromptUpdatedAt }
      : {}),
    disabledTools: Array.isArray(cfg.disabledTools)
      ? cfg.disabledTools.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      : [],
    genesisCompleted: Boolean(cfg.genesisCompleted),
  };
}

export async function saveConfig(dataDir: string, cfg: PsyberConfig): Promise<void> {
  const targetPath = path.join(dataDir, "config.json");
  await atomicWriteFile(dataDir, targetPath, JSON.stringify(cfg, null, 2) + "\n");
}
