import fsSync from "node:fs";
import path from "node:path";
import type { Database } from "bun:sqlite";
import { normalizeLessonActivity } from "./lesson_slots.ts";

/**
 * `lessons/` 路径归一化、会话级已读/已固化追踪、同情境未读退避与行为统计的单一真相源（Spec 14 §4.2）。
 *
 * 为什么单独抽离：
 * - `recall.ts`（检索排除与退避）、`tool_result_folding.ts`（短卡免折叠）与 `radar.ts`（E1/E2 线上行为体检）
 *   必须采用完全一致的路径归一化与同情境退避口径，否则会出现 `./lessons/a.md` 被当成两张卡、
 *   或退避次数与召回行为错位的问题。
 */

export type SituationTimeSlot = "late_night" | "morning" | "afternoon" | "evening";

/**
 * 归一化任意指向 `lessons/` 下 Markdown 卡片的路径字符串（去掉 `./`、折叠重复 `/`、剥离 `<dataDir>/memory/` 绝对前缀）。
 * 含 `\0`、`..` 或不落在 `lessons/` 下的 `.md` 路径统一返回 `null`。
 */
export function normalizeLessonPath(rawPath: string | null | undefined, dataDir?: string): string | null {
  if (typeof rawPath !== "string") return null;
  let cleaned = rawPath.trim().replace(/\\/g, "/");
  if (!cleaned || cleaned.includes("\0")) return null;

  // 若提供 dataDir，优先剥离 <dataDir>/memory/ 及其 realpath（兼容 macOS /var -> /private/var）
  if (dataDir && (cleaned.startsWith("/") || /^[a-zA-Z]:\//.test(cleaned))) {
    const rawMemRoot = path.resolve(dataDir, "memory").replace(/\\/g, "/").replace(/\/+$/, "");
    const prefixes = [rawMemRoot];
    try {
      const realMemRoot = fsSync.realpathSync(rawMemRoot).replace(/\\/g, "/").replace(/\/+$/, "");
      if (realMemRoot && realMemRoot !== rawMemRoot) {
        prefixes.push(realMemRoot);
      }
    } catch {
      // 目录尚不存在时仅用逻辑路径
    }
    const collapsedAbs = cleaned.replace(/\/+/g, "/");
    for (const prefix of prefixes) {
      if (collapsedAbs.startsWith(`${prefix}/`)) {
        cleaned = collapsedAbs.slice(prefix.length + 1);
        break;
      }
    }
  }

  // 无 dataDir 时（如纯函数工具折叠）兼容绝对路径中的 .../memory/lessons/*.md
  if (cleaned.startsWith("/") || /^[a-zA-Z]:\//.test(cleaned)) {
    const collapsedAbs = cleaned.replace(/\/+/g, "/");
    const memMatch = /(?:^|\/)memory\/(lessons\/.+\.md)$/.exec(collapsedAbs);
    if (!memMatch) return null;
    cleaned = memMatch[1]!;
  }

  const collapsed = cleaned.replace(/\/+/g, "/").replace(/\/+$/, "");
  const segments = collapsed.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.length < 2) return null;
  for (const seg of segments) {
    if (seg === ".." || seg === ".git" || seg === ".tmp") return null;
  }

  // 兼容误带 memory/ 前缀的相对路径（如 memory/lessons/a.md）
  const normalizedSegments =
    segments[0] === "memory" && segments[1] === "lessons" ? segments.slice(1) : segments;
  if (normalizedSegments[0] !== "lessons") return null;
  const last = normalizedSegments[normalizedSegments.length - 1] ?? "";
  if (!last.endsWith(".md") || last.length <= 3) return null;

  return normalizedSegments.join("/");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 从 `read` 工具调用参数与返回正文中提取归一化 `lessons/*.md` 路径：
 * 1) 优先解析 `args.path`（自动解包 `tool_call` 包装层）；
 * 2) 仅当 `argPath` 为空或为纯标题 / `[[短标题]]`（不含路径分隔符）时，才回退解析返回首行 `[路径: lessons/...]`，
 *    避免非 `lessons/` 卡片正文首行伪造 `[路径: ...]` 导致误判或误豁免折叠。
 */
export function extractLessonPathFromReadTool(
  rawArgs: unknown,
  content?: string | null,
  dataDir?: string,
): string | null {
  let args = asRecord(rawArgs);
  if (args && typeof args.name === "string" && args.name === "read") {
    const inner = asRecord(args.arguments);
    if (inner) args = inner;
  }
  const argPath = args && typeof args.path === "string" ? args.path : null;
  const fromArg = normalizeLessonPath(argPath, dataDir);
  if (fromArg) return fromArg;

  const trimmedArg = argPath?.trim() ?? "";
  const allowContentFallback =
    !trimmedArg ||
    trimmedArg.startsWith("[[") ||
    (!trimmedArg.includes("/") && !trimmedArg.includes("\\"));

  if (allowContentFallback && typeof content === "string" && content.startsWith("[路径:")) {
    const m = /^\[路径:\s*([^\r\n\]]+)\]/.exec(content);
    if (m?.[1]) {
      return normalizeLessonPath(m[1], dataDir);
    }
  }
  return null;
}

/**
 * 解析单条 `tool_result` 事件的 `metadata` 与内容，若为从头成功读取的 `lessons/*.md` 则返回归一化路径。
 * 统一供 `collectSessionSeenLessons` 与 Radar E1 体检共用，避免两处解析口径漂移。
 * 传入 `offset > 1` 的分段读（未读到开头与核心条款）不视为整卡已读，与 `MemoryTools.read` 计次规则一致。
 */
export function extractLessonReadFromToolResultEvent(
  rawMetadata: string | null | undefined,
  content: string | null | undefined,
  dataDir?: string,
): string | null {
  if (!rawMetadata) return null;
  let meta: Record<string, unknown> | null = null;
  try {
    meta = asRecord(JSON.parse(rawMetadata));
  } catch {
    return null;
  }
  if (!meta || meta.ok === false) return null;
  const rawToolName = typeof meta.toolName === "string" ? meta.toolName.trim() : "";
  let isReadTool = rawToolName === "read";
  let readArgs: unknown = meta.arguments;
  if (!isReadTool && (rawToolName === "tool_call" || rawToolName === "call_tool")) {
    const wrapper = asRecord(meta.arguments);
    if (wrapper && wrapper.name === "read") {
      isReadTool = true;
      readArgs = wrapper.arguments;
    }
  }
  if (!isReadTool) return null;

  const argObj = asRecord(readArgs);
  if (argObj && typeof argObj.offset === "number" && Number.isFinite(argObj.offset) && argObj.offset > 1) {
    return null;
  }

  return extractLessonPathFromReadTool(readArgs, content, dataDir);
}

/** 将时间戳按实例时区归入 4 档粗时段（与 Spec 14 §5.1 一致） */
export function computeSituationTimeSlot(epochMs: number, timeZone: string): SituationTimeSlot {
  let hour = 0;
  try {
    const hourStr = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "2-digit",
      hourCycle: "h23",
    }).format(new Date(epochMs));
    hour = Number(hourStr) % 24;
  } catch {
    hour = new Date(epochMs).getUTCHours();
  }
  if (hour >= 23 || hour < 5) return "late_night";
  if (hour < 12) return "morning";
  if (hour < 18) return "afternoon";
  return "evening";
}

/** 归一化当前活跃活动列表（去空白、小写、活动别名如 cinema -> cowatch 归一化、去重并字典序排列） */
export function normalizeSituationActivities(
  activities?: readonly string[] | null,
  activityHint?: string | null,
): string[] {
  const set = new Set<string>();
  if (activities) {
    for (const item of activities) {
      const cleaned = normalizeLessonActivity(item);
      if (cleaned) set.add(cleaned);
    }
  }
  if (activityHint) {
    for (const part of activityHint.split(",")) {
      const cleaned = normalizeLessonActivity(part);
      if (cleaned) set.add(cleaned);
    }
  }
  return Array.from(set).sort();
}

/**
 * 计算同情境未读退避键（Spec 14 §4.2：`timeSlot + activities.sort().join(',')`）。
 * 时段切换或活动进出都会产生不同的 key，从而立即解除退避。
 */
export function computeLessonSituationKey(
  epochMs: number,
  timeZone: string,
  activities?: readonly string[] | null,
  activityHint?: string | null,
): string {
  const slot = computeSituationTimeSlot(epochMs, timeZone);
  const actStr = normalizeSituationActivities(activities, activityHint).join(",");
  return `${slot}|${actStr}`;
}

/**
 * 从当前 `sessionId` 的活跃 `events` 中收集所有已成功 `read` 或已 `lesson_pin` 的 `lessons/` 路径及其最新时间戳 `seenAt`。
 * 换 `sessionId` 后自然归零；已作废/软删的轮次（`status != 'active'`）不会计入。
 */
export function collectSessionSeenLessons(
  db: Database,
  sessionId: string,
  dataDir?: string,
): Map<string, number> {
  const seen = new Map<string, number>();
  if (!sessionId) return seen;

  const rows = db
    .query(
      `SELECT kind, content, metadata, created_at
       FROM events
       WHERE session_id = ?
         AND status = 'active'
         AND ((role = 'tool' AND kind = 'tool_result') OR kind = 'lesson_pin')
       ORDER BY seq ASC`,
    )
    .all(sessionId) as Array<{
    kind: string;
    content: string;
    metadata: string | null;
    created_at: number;
  }>;

  const record = (normPath: string | null, ts: number) => {
    if (!normPath) return;
    const prev = seen.get(normPath);
    if (prev === undefined || ts > prev) {
      seen.set(normPath, ts);
    }
  };

  for (const row of rows) {
    if (row.kind === "lesson_pin") {
      let meta: Record<string, unknown> | null = null;
      if (row.metadata) {
        try {
          meta = asRecord(JSON.parse(row.metadata));
        } catch {
          meta = null;
        }
      }
      const rawPinPath =
        (typeof meta?.cardPath === "string" && meta.cardPath) ||
        (typeof meta?.path === "string" && meta.path) ||
        null;
      record(normalizeLessonPath(rawPinPath, dataDir), row.created_at);
      continue;
    }

    record(extractLessonReadFromToolResultEvent(row.metadata, row.content, dataDir), row.created_at);
  }

  return seen;
}

export interface LessonHintTracePoint {
  createdAt: number;
  situationKey: string;
}

/**
 * 模拟单张经验卡在同一会话内的未读 `<lesson_hints>` 序列（按 createdAt ASC 排序）：
 * - 同一 `situationKey` 下累计 2 次未读即进入 `backoffMs` 退避；
 * - 切换到不同 `situationKey` 时立即解除退避并重新计数；
 * - 上一段退避自然到期（`pt.createdAt >= backoffUntil`）后重置计数。
 */
export function evaluateLessonUnreadStreak(
  unreadTraces: readonly LessonHintTracePoint[],
  opts: {
    currentSituationKey: string;
    nowMs: number;
    backoffMs: number;
  },
): { backedOff: boolean; backoffUntil: number; triggerCount: number } {
  if (opts.backoffMs <= 0 || unreadTraces.length === 0) {
    return { backedOff: false, backoffUntil: 0, triggerCount: 0 };
  }
  let activeKey: string | null = null;
  let streak = 0;
  let backoffUntil = 0;
  let triggerCount = 0;

  for (const pt of unreadTraces) {
    if (pt.situationKey !== activeKey) {
      activeKey = pt.situationKey;
      streak = 1;
      backoffUntil = 0;
      continue;
    }
    if (backoffUntil > 0 && pt.createdAt >= backoffUntil) {
      streak = 1;
      backoffUntil = 0;
      continue;
    }
    streak += 1;
    // 同一退避窗内不再顺延 backoffUntil，避免并发或重复记录把冷却窗口无限推迟
    if (streak >= 2 && backoffUntil === 0) {
      triggerCount += 1;
      backoffUntil = pt.createdAt + opts.backoffMs;
    }
  }

  const backedOff =
    activeKey === opts.currentSituationKey && backoffUntil > 0 && opts.nowMs < backoffUntil;
  return { backedOff, backoffUntil: backedOff ? backoffUntil : 0, triggerCount };
}

/**
 * 计算当前会话中因「同情境连续 2 次 `<lesson_hints>` 未读」处于退避窗口内的 `lessons/` 路径集合。
 * 退避记录直接复用 `recall_traces`（`track = 'lesson_hint'`），零额外表；
 * 若卡片在最近未读提示后被改写（`card.updated_at > trace.created_at`），旧提示自动作废不阻塞新版本。
 */
export function computeLessonUnreadBackoffSet(opts: {
  db: Database;
  sessionId: string;
  nowMs: number;
  timeZone: string;
  currentSituationKey: string;
  unreadBackoffMin: number;
  seenLessons: ReadonlyMap<string, number>;
  updatedAtByPath: ReadonlyMap<string, number>;
  dataDir?: string;
}): Set<string> {
  const backedOff = new Set<string>();
  const backoffMs = Math.max(0, opts.unreadBackoffMin) * 60_000;
  if (!opts.sessionId || backoffMs <= 0) return backedOff;

  const rows = opts.db
    .query(
      `SELECT r.card_path, r.activity_hint, r.created_at
       FROM recall_traces r
       WHERE r.session_id = ?
         AND r.track = 'lesson_hint'
         AND EXISTS (
           SELECT 1 FROM events e
           WHERE e.turn_id = r.turn_id
             AND e.role = 'assistant'
             AND e.status = 'active'
         )
       ORDER BY r.created_at ASC, r.id ASC`,
    )
    .all(opts.sessionId) as Array<{
    card_path: string;
    activity_hint: string | null;
    created_at: number;
  }>;

  if (rows.length === 0) return backedOff;

  const unreadByPath = new Map<string, LessonHintTracePoint[]>();
  for (const r of rows) {
    const normPath = normalizeLessonPath(r.card_path, opts.dataDir);
    if (!normPath) continue;
    // 若已读且该提示早于或等于读取时刻，说明该提示已被消化或属于历史轮次
    const seenAt = opts.seenLessons.get(normPath);
    if (seenAt !== undefined && r.created_at <= seenAt) continue;
    // 若卡片后来被改写，旧版本未读提示不阻塞新版本重提（按整数毫秒对齐防浮点 mtimeMs 抖动）
    const cardUpdatedAt = opts.updatedAtByPath.get(normPath);
    if (cardUpdatedAt !== undefined && Math.floor(r.created_at) < Math.floor(cardUpdatedAt)) continue;

    const sitKey = computeLessonSituationKey(r.created_at, opts.timeZone, null, r.activity_hint);
    let list = unreadByPath.get(normPath);
    if (!list) {
      list = [];
      unreadByPath.set(normPath, list);
    }
    list.push({ createdAt: r.created_at, situationKey: sitKey });
  }

  for (const [normPath, points] of unreadByPath.entries()) {
    const res = evaluateLessonUnreadStreak(points, {
      currentSituationKey: opts.currentSituationKey,
      nowMs: opts.nowMs,
      backoffMs,
    });
    if (res.backedOff) {
      backedOff.add(normPath);
    }
  }

  return backedOff;
}
