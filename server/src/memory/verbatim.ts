import type { Database } from "bun:sqlite";
import { vagueWhen } from "../core/clock.ts";
import { DEFAULT_RECALL_CONFIG, type RecallVerbatimConfig } from "../core/config.ts";
import { sanitizeUnicode } from "../core/decision.ts";
import { extractFtsTokens, isBaseFtsStopword } from "../core/fts.ts";
import { redactSecrets } from "../core/redact.ts";
import type { StructuredTimeFilter } from "./recall_query.ts";

const DAY_MS = 86_400_000;
const PAIR_WINDOW_MS = 30 * 60_000;
const CLUSTER_WINDOW_MS = 5 * 60_000;
const RECENT_7D_MS = 7 * DAY_MS;
const MAX_PRIMARY_TOKENS = 18;
const MAX_BORROWED_PROBE_TOKENS = 24;
const MAX_QUALIFIED_BORROWED = 10;
const MAX_HITS_PER_TOKEN = 12;
const MAX_SESSION_USER_HISTORY = 12;

export const VERBATIM_PATH_PREFIX = "verbatim:#";

export interface VerbatimTurnContext {
  role: "user" | "assistant";
  content: string;
}

export interface VerbatimAnchorToken {
  token: string;
  tier: 1 | 2 | 3;
  weight: number;
  source: "current_user" | "cooccur_bridge" | "recent_user" | "last_assistant_fallback";
}

export interface VerbatimCandidate {
  /** 命中原话锚点消息 seq（用于 2h 去重与 recall_traces 留痕） */
  anchorSeq: number;
  /** 打包后的起止 seq（单条时 startSeq === endSeq） */
  startSeq: number;
  endSeq: number;
  sessionId: string;
  createdAt: number;
  /** 命中的锚点词元（供调试与高亮居中裁剪） */
  matchedTerms: string[];
  /** 是否落入近 7 天保底区 */
  isRecent7d: boolean;
  /** 粗筛综合分（多词共现 + IDF + 近因） */
  score: number;
  /** 归一化字面分（0..1，用于留痕） */
  kwScore: number;
  /** 脱敏、去标签且按发言方打包好的对话微切片 */
  snippet: string;
  /** 模糊时间标签（如“昨天”“前几天”） */
  whenLabel: string;
}

export interface RecalledVerbatim extends VerbatimCandidate {
  /** Decision 裁判输出的 event_relevance 概率 */
  rerankScore: number;
}

interface RawEventRow {
  seq: number;
  session_id: string;
  role: "user" | "assistant";
  kind: string;
  status: string;
  content: string;
  created_at: number;
}

interface QualifiedAnchor {
  anchor: VerbatimAnchorToken;
  scope: "time_filter" | "global" | "recent_14d";
  df: number;
}

const TURN_EVENT_PREFIX_RE =
  /^\s*(?:<turn_event\b[^>]*\/>|<turn_event\b[^>]*>[\s\S]*?<\/turn_event>)\s*/i;
const PURE_SMALL_DIGITS_RE = /^\d{1,2}$/;

/**
 * 中文语法虚字切分表：仅切开高频代词/助词/语气词/介词，避免跨词边界拼出
 * 如“吧我”“个澡”“儿再”这类在全库 DF 极低的伪稀有 2-gram，同时保留具体名词与菜名/作品名。
 */
const CJK_GLUE_SPLIT_RE =
  /[我你他她它咱您谁啥咋哪的了吗呢吧呀啊哦噢嗯哈啦嘛呐呗咯哇唉哎喂是在有就都也还把被给跟从不没很太挺这那个些着过才刚又别让么]+/g;

/** 原话补充轨专用高频口语停用 2-gram（不放进通用 card_fts，只约束原话粗筛防闲聊误触发） */
const VERBATIM_STOPWORDS = new Set([
  "好吧", "行吧", "算了", "随便", "确实", "反正", "不过", "虽然", "以后", "之后",
  "问题", "地方", "一次", "一起", "一直", "一样", "一般", "肯定", "需要", "以为",
  "发现", "开始", "结束", "继续", "准备", "打算", "干嘛", "干啥", "为啥", "这么",
  "那么", "多少", "几个", "非常", "特别", "比较", "完全", "直接", "顺便", "顺手",
  "刚好", "正好", "居然", "竟然", "果然", "简直", "到底", "终于", "只是", "都是",
  "也是", "要是", "比如", "来着", "的话", "而已", "罢了", "左右", "附近", "里面",
  "外面", "上面", "下面", "前面", "后面", "旁边", "待会", "会儿", "一会", "刚才",
  "刚刚", "下次", "下回", "回头", "晚上", "上午", "下午", "中午", "早上", "半夜",
  "深夜", "凌晨", "今天", "昨天", "明天", "前天", "后天", "周末", "礼拜", "星期",
  "好像", "应该", "可能", "大概", "估计", "反正", "其实", "真的", "真是", "超级",
  "有点", "有些", "一点", "一下", "一顿", "一下子", "差不多", "怎么", "什么", "为什么",
]);

function stripEnvelopeAndClean(raw: string): string {
  const withoutEnv = raw.replace(TURN_EVENT_PREFIX_RE, "");
  return sanitizeUnicode(redactSecrets(withoutEnv).text)
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 提取适合做历史原话检索的高信噪比词元：
 * - 先按中文语法虚字切开短语，杜绝跨词边界伪稀有 2-gram；
 * - 再复用核心 CJK 2-gram + ASCII 词元切分；
 * - 剔除单字、1-2 位纯数字、通用虚词、口语高频词与双方称呼，避免日常闲聊刷屏。
 */
export function extractVerbatimCleanTokens(
  text: string,
  extraStopTokens?: ReadonlySet<string>,
): string[] {
  const cleaned = stripEnvelopeAndClean(text);
  if (!cleaned) return [];
  const segmented = cleaned.replace(CJK_GLUE_SPLIT_RE, " ");
  const rawTokens = extractFtsTokens(segmented);
  const out: string[] = [];
  for (const tok of rawTokens) {
    if (Array.from(tok).length < 2) continue;
    if (PURE_SMALL_DIGITS_RE.test(tok)) continue;
    if (isBaseFtsStopword(tok) || VERBATIM_STOPWORDS.has(tok)) continue;
    if (extraStopTokens?.has(tok)) continue;
    out.push(tok);
  }
  return out;
}

/**
 * 居中裁剪文本，尽量保证命中的关键词短语落在可见窗口内而不被尾部截断。
 */
function clipAroundMatchedTerms(
  text: string,
  matchedTerms: readonly string[],
  maxChars: number,
): string {
  if (text.length <= maxChars) return text;
  const lower = text.toLowerCase();
  let matchIdx = -1;
  for (const term of matchedTerms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx !== -1 && (matchIdx === -1 || idx < matchIdx)) {
      matchIdx = idx;
    }
  }
  if (matchIdx === -1 || matchIdx < Math.floor(maxChars * 0.65)) {
    return `${text.slice(0, Math.max(12, maxChars - 1))}…`;
  }
  const half = Math.floor((maxChars - 2) / 2);
  let start = Math.max(0, matchIdx - half);
  let end = start + maxChars - 2;
  if (end > text.length) {
    end = text.length;
    start = Math.max(0, end - (maxChars - 2));
  }
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end)}${suffix}`;
}

function formatFtsExactToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

function hasEventFtsTable(db: Database): boolean {
  try {
    const row = db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'event_fts' LIMIT 1")
      .get();
    return Boolean(row);
  } catch {
    return false;
  }
}

/**
 * 构造三层借词锚点池：
 * - Tier 1：当前 user 消息词元（最高优）；
 * - Tier 2a（共现话题桥）：紧邻上一条 assistant 消息与本会话近期 user 消息共同出现过的词元
 *   （可精准捞回“用户前面提过、上一轮助手重提、当前句省略主语”的词，同时天然拦截助手顺嘴蹦出的低频比喻词）；
 * - Tier 2b：最近 2 条 user 消息的词元；
 * - Tier 3（严格兜底）：仅在 Tier 1 + 2 全无 DF 合格词且命中回指/归责线索时，才尝试紧邻单条 assistant 词元。
 */
export function buildVerbatimAnchorTiers(opts: {
  db: Database;
  sessionId: string;
  nowMs?: number;
  searchQuery: string;
  rawQuery: string;
  recentTurns: readonly VerbatimTurnContext[];
  aliasStopTokens?: ReadonlySet<string>;
  pastCallbackCue: boolean;
}): {
  primary: VerbatimAnchorToken[];
  borrowed: VerbatimAnchorToken[];
  fallbackAssistant: VerbatimAnchorToken[];
} {
  const seen = new Set<string>();
  const primary: VerbatimAnchorToken[] = [];
  const borrowed: VerbatimAnchorToken[] = [];
  const fallbackAssistant: VerbatimAnchorToken[] = [];

  for (const tok of extractVerbatimCleanTokens(opts.searchQuery, opts.aliasStopTokens)) {
    if (seen.has(tok)) continue;
    seen.add(tok);
    primary.push({ token: tok, tier: 1, weight: 1.0, source: "current_user" });
  }

  // 收集本会话近期 user 词集合（recentTurns + 当前 session 最近 12 条活跃 user 消息），用于识别共现话题桥
  const sessionUserTokens = new Set<string>();
  const recentUserTurns: string[] = [];
  for (const turn of opts.recentTurns) {
    if (turn.role !== "user") continue;
    recentUserTurns.push(turn.content);
    for (const tok of extractVerbatimCleanTokens(turn.content, opts.aliasStopTokens)) {
      sessionUserTokens.add(tok);
    }
  }
  try {
    const dbUserRows = (
      typeof opts.nowMs === "number"
        ? opts.db
            .query(
              `SELECT content FROM events
               WHERE session_id = ? AND status = 'active'
                 AND role = 'user' AND kind IN ('chat', 'door_note')
                 AND created_at < ?
               ORDER BY seq DESC LIMIT ?`,
            )
            .all(opts.sessionId, opts.nowMs, MAX_SESSION_USER_HISTORY)
        : opts.db
            .query(
              `SELECT content FROM events
               WHERE session_id = ? AND status = 'active'
                 AND role = 'user' AND kind IN ('chat', 'door_note')
               ORDER BY seq DESC LIMIT ?`,
            )
            .all(opts.sessionId, MAX_SESSION_USER_HISTORY)
    ) as Array<{ content: string }>;
    const normalizedCurrent = opts.rawQuery.trim();
    let skippedSelf = false;
    for (const row of dbUserRows) {
      const stripped = stripEnvelopeAndClean(row.content);
      if (!skippedSelf && normalizedCurrent && stripped === stripEnvelopeAndClean(normalizedCurrent)) {
        skippedSelf = true;
        continue;
      }
      for (const tok of extractVerbatimCleanTokens(stripped, opts.aliasStopTokens)) {
        sessionUserTokens.add(tok);
      }
    }
  } catch {
    // 非标准表结构时仅依赖 recentTurns
  }

  const lastTurn = opts.recentTurns.length > 0 ? opts.recentTurns[opts.recentTurns.length - 1] : null;
  const lastAssistantTokens =
    lastTurn?.role === "assistant"
      ? extractVerbatimCleanTokens(lastTurn.content, opts.aliasStopTokens)
      : [];

  // Tier 2a：紧邻上轮 assistant 与本会话 user 共现词（高信噪比话题桥）
  for (const tok of lastAssistantTokens) {
    if (seen.has(tok) || !sessionUserTokens.has(tok)) continue;
    seen.add(tok);
    borrowed.push({ token: tok, tier: 2, weight: 0.95, source: "cooccur_bridge" });
  }

  // Tier 2b：最近 2 条 user 消息实词（优先于 assistant 独有词）
  for (const userText of recentUserTurns.slice(-2).reverse()) {
    for (const tok of extractVerbatimCleanTokens(userText, opts.aliasStopTokens)) {
      if (seen.has(tok)) continue;
      seen.add(tok);
      borrowed.push({ token: tok, tier: 2, weight: 0.85, source: "recent_user" });
    }
  }

  // Tier 3：仅在明确回指/归责且前两层完全失手时，极克制兜底紧邻单条 assistant 词元（绝不向前翻更早 assistant 废话）
  if (opts.pastCallbackCue && lastAssistantTokens.length > 0) {
    for (const tok of lastAssistantTokens) {
      if (seen.has(tok)) continue;
      seen.add(tok);
      fallbackAssistant.push({ token: tok, tier: 3, weight: 0.55, source: "last_assistant_fallback" });
    }
  }

  return { primary, borrowed, fallbackAssistant };
}

function samplePrimaryTokens(tokens: readonly VerbatimAnchorToken[]): VerbatimAnchorToken[] {
  if (tokens.length <= MAX_PRIMARY_TOKENS) return [...tokens];
  // 长句同时保留句首背景词与句尾关键名词，避免句尾“……下次不许点桂花乌龙了”被截丢
  const headCount = Math.floor(MAX_PRIMARY_TOKENS / 2);
  const tailCount = MAX_PRIMARY_TOKENS - headCount;
  return [...tokens.slice(0, headCount), ...tokens.slice(-tailCount)];
}

/**
 * 基于 `event_fts` 检索历史原话微切片候选（供 Decision 并行精排把关，绝不绕过裁判直接注入）：
 * 1) 排除当前会话且仅检索 active 非静默对话，严格守住删除与用户撤回不对称性并脱敏；
 * 2) 全库低 DF（<= maxDf）优先；超过 maxDf 的高频词自动收窄至近 recentWindowDays 天做局部低 DF（<= recentMaxDf）复查；
 * 3) 近 7 天命中保留至多 2 个保底坑位，防止陈年冷门偶遇挤掉刚发生的事；
 * 4) 按命中发言方动态打包同会话 30 分钟内的「一问一答」微切片（命中 assistant 拼前 1 条 user，命中 user 拼后 1 条 assistant）。
 */
export function collectVerbatimCandidates(opts: {
  db: Database;
  sessionId: string;
  nowMs: number;
  timeZone: string;
  searchQuery: string;
  rawQuery: string;
  recentTurns: readonly VerbatimTurnContext[];
  aliasStopTokens?: ReadonlySet<string>;
  pastCallbackCue: boolean;
  timeFilter?: StructuredTimeFilter | null;
  /** 带时间过滤时是否允许原话轨内部静默回落全库（默认 true；外层 scoped pass 传 false 以防阻断卡片回落） */
  allowTimeFilterFallback?: boolean;
  recentRecalledPaths?: ReadonlySet<string>;
  config?: Partial<RecallVerbatimConfig>;
}): VerbatimCandidate[] {
  const cfg: RecallVerbatimConfig = {
    ...DEFAULT_RECALL_CONFIG.verbatim!,
    ...(opts.config ?? {}),
  };
  if (!cfg.enabled || cfg.maxCandidates <= 0 || cfg.maxItems <= 0) return [];
  if (!hasEventFtsTable(opts.db)) return [];

  const { primary, borrowed, fallbackAssistant } = buildVerbatimAnchorTiers({
    db: opts.db,
    sessionId: opts.sessionId,
    nowMs: opts.nowMs,
    searchQuery: opts.searchQuery,
    rawQuery: opts.rawQuery,
    recentTurns: opts.recentTurns,
    aliasStopTokens: opts.aliasStopTokens,
    pastCallbackCue: opts.pastCallbackCue,
  });
  if (primary.length === 0 && borrowed.length === 0 && fallbackAssistant.length === 0) {
    return [];
  }

  const recentWindowStartMs = opts.nowMs - cfg.recentWindowDays * DAY_MS;

  // 严守 CROSS JOIN（强制从 event_fts 倒排索引驱动，避免 SQLite 在 LIMIT 下改扫 events 全表）
  // 且限制 e.created_at <= ? 防止离线时间切片回放时穿越未来事件。
  const baseWhere =
    "event_fts MATCH ? AND e.status = 'active' AND e.role IN ('user', 'assistant') AND e.kind IN ('chat', 'wake', 'door_note') AND e.content != '[SILENT]' AND e.session_id != ? AND e.created_at <= ?";

  const countDfGlobalStmt = opts.db.query(
    `SELECT COUNT(*) AS cnt FROM (
       SELECT 1 FROM event_fts f
       CROSS JOIN events e ON e.seq = f.rowid
       WHERE ${baseWhere}
       LIMIT ?
     )`,
  );
  const countDfSinceStmt = opts.db.query(
    `SELECT COUNT(*) AS cnt FROM (
       SELECT 1 FROM event_fts f
       CROSS JOIN events e ON e.seq = f.rowid
       WHERE ${baseWhere} AND e.created_at >= ?
       LIMIT ?
     )`,
  );
  const countDfRangeStmt = opts.db.query(
    `SELECT COUNT(*) AS cnt FROM (
       SELECT 1 FROM event_fts f
       CROSS JOIN events e ON e.seq = f.rowid
       WHERE ${baseWhere} AND e.created_at >= ? AND e.created_at <= ?
       LIMIT ?
     )`,
  );

  const qualifyBatch = (
    anchors: readonly VerbatimAnchorToken[],
    useTimeFilter: boolean,
    maxQualified?: number,
  ): QualifiedAnchor[] => {
    const out: QualifiedAnchor[] = [];
    for (const anchor of anchors) {
      if (maxQualified !== undefined && out.length >= maxQualified) break;
      const ftsExpr = formatFtsExactToken(anchor.token);
      try {
        if (useTimeFilter && opts.timeFilter) {
          const row = countDfRangeStmt.get(
            ftsExpr,
            opts.sessionId,
            opts.nowMs,
            opts.timeFilter.startMs,
            opts.timeFilter.endMs,
            cfg.maxDf + 1,
          ) as { cnt: number } | null;
          const df = row?.cnt ?? 0;
          if (df >= 1 && df <= cfg.maxDf) {
            out.push({ anchor, scope: "time_filter", df });
          }
          continue;
        }
        const globalRow = countDfGlobalStmt.get(
          ftsExpr,
          opts.sessionId,
          opts.nowMs,
          cfg.maxDf + 1,
        ) as { cnt: number } | null;
        const dfAll = globalRow?.cnt ?? 0;
        if (dfAll === 0) continue;
        if (dfAll <= cfg.maxDf) {
          out.push({ anchor, scope: "global", df: dfAll });
          continue;
        }
        // 高 DF 词不一刀切淘汰：收窄到近 recentWindowDays 天复查局部低频
        const recentRow = countDfSinceStmt.get(
          ftsExpr,
          opts.sessionId,
          opts.nowMs,
          recentWindowStartMs,
          cfg.recentMaxDf + 1,
        ) as { cnt: number } | null;
        const dfRecent = recentRow?.cnt ?? 0;
        if (dfRecent >= 1 && dfRecent <= cfg.recentMaxDf) {
          out.push({ anchor, scope: "recent_14d", df: dfRecent });
        }
      } catch {
        // 单条异常词元静默跳过
      }
    }
    return out;
  };

  const runQualification = (useTimeFilter: boolean): QualifiedAnchor[] => {
    const primarySlice = samplePrimaryTokens(primary);
    const qualifiedPrimary = qualifyBatch(primarySlice, useTimeFilter);

    const shouldBorrow =
      opts.pastCallbackCue ||
      Boolean(opts.timeFilter) ||
      (primarySlice.length <= 3 && qualifiedPrimary.length === 0);

    // 给 borrowed 保留独立保底探查与合格上限，避免长句把借词预算饿死或被高频日常词占满
    const qualifiedBorrowed =
      shouldBorrow && borrowed.length > 0
        ? qualifyBatch(
            borrowed.slice(0, MAX_BORROWED_PROBE_TOKENS),
            useTimeFilter,
            MAX_QUALIFIED_BORROWED,
          )
        : [];

    const combined = [...qualifiedPrimary, ...qualifiedBorrowed];
    if (combined.length > 0) return combined;

    // 仅在前两层完全无合格锚点且命中回指/归责线索时，才兜底紧邻单条 assistant 词元
    if (fallbackAssistant.length > 0) {
      return qualifyBatch(fallbackAssistant.slice(0, 10), useTimeFilter);
    }
    return [];
  };

  const allowTimeFilterFallback = opts.allowTimeFilterFallback ?? true;
  let qualified = opts.timeFilter ? runQualification(true) : runQualification(false);
  if (qualified.length === 0 && opts.timeFilter && allowTimeFilterFallback) {
    qualified = runQualification(false);
  }
  if (qualified.length === 0) return [];

  const fetchGlobalStmt = opts.db.query(
    `SELECT e.seq, e.session_id, e.role, e.kind, e.status, e.content, e.created_at
     FROM event_fts f
     CROSS JOIN events e ON e.seq = f.rowid
     WHERE ${baseWhere}
     ORDER BY e.created_at DESC
     LIMIT ?`,
  );
  const fetchSinceStmt = opts.db.query(
    `SELECT e.seq, e.session_id, e.role, e.kind, e.status, e.content, e.created_at
     FROM event_fts f
     CROSS JOIN events e ON e.seq = f.rowid
     WHERE ${baseWhere} AND e.created_at >= ?
     ORDER BY e.created_at DESC
     LIMIT ?`,
  );
  const fetchRangeStmt = opts.db.query(
    `SELECT e.seq, e.session_id, e.role, e.kind, e.status, e.content, e.created_at
     FROM event_fts f
     CROSS JOIN events e ON e.seq = f.rowid
     WHERE ${baseWhere} AND e.created_at >= ? AND e.created_at <= ?
     ORDER BY e.created_at DESC
     LIMIT ?`,
  );

  // 汇总每条历史事件命中的所有锚点词并计算多词共现 + IDF + 近因得分
  const hitsBySeq = new Map<
    number,
    {
      row: RawEventRow;
      matchedTokens: Map<string, QualifiedAnchor>;
    }
  >();

  for (const qa of qualified) {
    const ftsExpr = formatFtsExactToken(qa.anchor.token);
    let rows: RawEventRow[] = [];
    try {
      if (qa.scope === "time_filter" && opts.timeFilter) {
        rows = fetchRangeStmt.all(
          ftsExpr,
          opts.sessionId,
          opts.nowMs,
          opts.timeFilter.startMs,
          opts.timeFilter.endMs,
          MAX_HITS_PER_TOKEN,
        ) as RawEventRow[];
      } else if (qa.scope === "recent_14d") {
        rows = fetchSinceStmt.all(
          ftsExpr,
          opts.sessionId,
          opts.nowMs,
          recentWindowStartMs,
          MAX_HITS_PER_TOKEN,
        ) as RawEventRow[];
      } else {
        rows = fetchGlobalStmt.all(
          ftsExpr,
          opts.sessionId,
          opts.nowMs,
          MAX_HITS_PER_TOKEN,
        ) as RawEventRow[];
      }
    } catch {
      continue;
    }

    for (const row of rows) {
      let entry = hitsBySeq.get(row.seq);
      if (!entry) {
        entry = { row, matchedTokens: new Map() };
        hitsBySeq.set(row.seq, entry);
      }
      const prev = entry.matchedTokens.get(qa.anchor.token);
      if (!prev || qa.anchor.weight > prev.anchor.weight) {
        entry.matchedTokens.set(qa.anchor.token, qa);
      }
    }
  }

  if (hitsBySeq.size === 0) return [];

  // 解析本会话 2h 去重已召回的 verbatim:#<seq>
  const recentVerbatimSeqs = new Set<number>();
  if (opts.recentRecalledPaths) {
    for (const p of opts.recentRecalledPaths) {
      if (!p.startsWith(VERBATIM_PATH_PREFIX)) continue;
      const n = Number(p.slice(VERBATIM_PATH_PREFIX.length));
      if (Number.isInteger(n) && n > 0) recentVerbatimSeqs.add(n);
    }
  }

  const scored = Array.from(hitsBySeq.values())
    .filter((entry) => !recentVerbatimSeqs.has(entry.row.seq))
    .map((entry) => {
      let rawSum = 0;
      const matchedTerms: string[] = [];
      for (const qa of entry.matchedTokens.values()) {
        matchedTerms.push(qa.anchor.token);
        const cap = qa.scope === "recent_14d" ? cfg.recentMaxDf : cfg.maxDf;
        const idf = Math.log(1 + (cap + 2) / (qa.df + 0.5));
        rawSum += qa.anchor.weight * idf;
      }
      const distinctCount = matchedTerms.length;
      const multiTokenBonus = 1 + 0.45 * Math.min(Math.max(0, distinctCount - 1), 4);
      const ageDays = Math.max(0, (opts.nowMs - entry.row.created_at) / DAY_MS);
      const recencyBonus = 1 + 0.25 * Math.exp(-ageDays / 14);
      const score = rawSum * multiTokenBonus * recencyBonus;
      const isRecent7d = opts.nowMs - entry.row.created_at <= RECENT_7D_MS;
      return {
        row: entry.row,
        matchedTerms,
        score,
        isRecent7d,
      };
    })
    .sort((a, b) => b.score - a.score || b.row.created_at - a.row.created_at);

  if (scored.length === 0) return [];

  // 同会话 5 分钟内（或间隔 <= 2 seq）的连发消息合并去重；先保证跨会话多样性（每会话最多 2 坑），不足再按簇补齐
  const clusterDeduped: typeof scored = [];
  for (const item of scored) {
    const tooClose = clusterDeduped.some(
      (kept) =>
        kept.row.session_id === item.row.session_id &&
        (Math.abs(kept.row.created_at - item.row.created_at) <= CLUSTER_WINDOW_MS ||
          Math.abs(kept.row.seq - item.row.seq) <= 2),
    );
    if (tooClose) continue;
    clusterDeduped.push(item);
  }

  const diverseFirst: typeof scored = [];
  const overflowSameSession: typeof scored = [];
  const countBySession = new Map<string, number>();
  for (const item of clusterDeduped) {
    const sessCount = countBySession.get(item.row.session_id) ?? 0;
    if (sessCount < 2) {
      diverseFirst.push(item);
      countBySession.set(item.row.session_id, sessCount + 1);
    } else {
      overflowSameSession.push(item);
    }
  }
  const deduped = [...diverseFirst, ...overflowSameSession];

  // 近 7 天命中保留至多 2 个保底坑位，剩余坑位按综合分补齐
  const recent7dPool = deduped.filter((x) => x.isRecent7d);
  const guaranteedLimit = Math.min(2, cfg.maxCandidates);
  const picked: typeof deduped = [];
  const pickedSeqs = new Set<number>();
  for (const item of recent7dPool.slice(0, guaranteedLimit)) {
    picked.push(item);
    pickedSeqs.add(item.row.seq);
  }
  for (const item of deduped) {
    if (picked.length >= cfg.maxCandidates) break;
    if (pickedSeqs.has(item.row.seq)) continue;
    picked.push(item);
    pickedSeqs.add(item.row.seq);
  }

  // 按命中发言方动态打包同会话 <= 30m 紧邻「一问一答」微切片（retracted 与 deleted 均作边界屏障，严禁越过拼接）
  const prevNeighborStmt = opts.db.query(
    `SELECT seq, session_id, role, kind, status, content, created_at
     FROM events
     WHERE session_id = ? AND seq < ?
       AND status IN ('active', 'retracted', 'deleted')
       AND role IN ('user', 'assistant')
       AND kind IN ('chat', 'wake', 'door_note')
       AND content != '[SILENT]'
     ORDER BY seq DESC
     LIMIT 1`,
  );
  const nextNeighborStmt = opts.db.query(
    `SELECT seq, session_id, role, kind, status, content, created_at
     FROM events
     WHERE session_id = ? AND seq > ?
       AND created_at <= ?
       AND status IN ('active', 'retracted', 'deleted')
       AND role IN ('user', 'assistant')
       AND kind IN ('chat', 'wake', 'door_note')
       AND content != '[SILENT]'
     ORDER BY seq ASC
     LIMIT 1`,
  );

  const maxScore = picked.reduce((m, x) => Math.max(m, x.score), 0.001);
  const results: VerbatimCandidate[] = [];

  for (const item of picked) {
    const hit = item.row;
    const hitClean = stripEnvelopeAndClean(hit.content);
    if (!hitClean) continue;

    let userPart: { seq: number; text: string } | null = null;
    let assistantPart: { seq: number; text: string } | null = null;

    if (hit.role === "assistant") {
      assistantPart = {
        seq: hit.seq,
        text: clipAroundMatchedTerms(hitClean, item.matchedTerms, 350),
      };
      const prev = prevNeighborStmt.get(hit.session_id, hit.seq) as RawEventRow | null;
      if (
        prev &&
        prev.role === "user" &&
        prev.status === "active" &&
        hit.created_at - prev.created_at <= PAIR_WINDOW_MS
      ) {
        const prevClean = stripEnvelopeAndClean(prev.content);
        if (prevClean) {
          userPart = {
            seq: prev.seq,
            text: clipAroundMatchedTerms(prevClean, item.matchedTerms, 150),
          };
        }
      }
    } else {
      userPart = {
        seq: hit.seq,
        text: clipAroundMatchedTerms(hitClean, item.matchedTerms, 180),
      };
      const next = nextNeighborStmt.get(hit.session_id, hit.seq, opts.nowMs) as RawEventRow | null;
      if (
        next &&
        next.role === "assistant" &&
        next.status === "active" &&
        next.created_at - hit.created_at <= PAIR_WINDOW_MS
      ) {
        const nextClean = stripEnvelopeAndClean(next.content);
        if (nextClean) {
          assistantPart = {
            seq: next.seq,
            text: clipAroundMatchedTerms(nextClean, item.matchedTerms, 320),
          };
        }
      }
    }

    const startSeq = userPart && assistantPart ? Math.min(userPart.seq, assistantPart.seq) : hit.seq;
    const endSeq = userPart && assistantPart ? Math.max(userPart.seq, assistantPart.seq) : hit.seq;
    const snippet =
      userPart && assistantPart
        ? `对方：${userPart.text} ｜ 我：${assistantPart.text}`
        : userPart
          ? `对方：${userPart.text}`
          : `我：${assistantPart!.text}`;

    results.push({
      anchorSeq: hit.seq,
      startSeq,
      endSeq,
      sessionId: hit.session_id,
      createdAt: hit.created_at,
      matchedTerms: item.matchedTerms,
      isRecent7d: item.isRecent7d,
      score: item.score,
      kwScore: Math.min(1, Math.max(0.1, item.score / maxScore)),
      snippet,
      whenLabel: vagueWhen(hit.created_at, opts.nowMs, opts.timeZone),
    });
  }

  return results;
}
