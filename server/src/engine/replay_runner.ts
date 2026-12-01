import fs from "node:fs/promises";
import path from "node:path";
import type { Database } from "bun:sqlite";
import { VirtualClock, addCalendarDays, localDay, weekdayOfDay, type Clock } from "../core/clock.ts";
import {
  DEFAULT_CIRCADIAN_CONFIG,
  atomicWriteFile,
  mergeRadarConfig,
  type PsyberConfig,
} from "../core/config.ts";
import type { EmbeddingClient } from "../core/embedding.ts";
import {
  commitMemoryPaths,
  getMemoryHeadCommit,
  listChangedMemoryPathsSince,
  rollbackMemoryTouchedPaths,
} from "../core/git.ts";
import type { AsyncMutex } from "../core/mutex.ts";
import { readPrompt, stripFrontmatter } from "../core/prompts.ts";
import { filterActiveStateMarkdown } from "../memory/frontmatter.ts";
import { readIdentityProfile } from "../memory/genesis.ts";
import {
  GIST_HARD_MAX_CHARS,
  buildHistoricalGistContinuity,
  computePendingHigherGists,
  gistPathFor,
  isoWeekOf,
  type GistEntry,
} from "../memory/gist.ts";
import type { MemoryIndex } from "../memory/index.ts";
import {
  computeFavoriteWatermarkHint,
  listMemorySubdirsSummary,
  renderMemoryRadarBlock,
  runMemoryRadar,
  type MemoryRadarResult,
} from "../memory/radar.ts";
import { groupByLogicalNight } from "../mood/circadian.ts";
import type { EventStore } from "../store/events.ts";
import { buildGistPassInput } from "./gist_pass.ts";
import {
  buildHistoricalContextLine,
  buildLiteDayRules,
  buildLiteWeeklyGistSection,
  buildPendingHigherGistsSection,
  findPendingLiteWeeklyWindow,
  formatHistoricalDistanceNote,
} from "./replay_lite.ts";

export { formatHistoricalDistanceNote };
import {
  REFLECT_SCOPE_BLOCKS,
  buildReflectContextBlock,
  evaluateReflectGate,
  isReflectionCardPath,
  isSubstantiveReflectPath,
  isWeeklyReflectDue,
  markReflectCursorCompleted,
  mostRecentSundayOnOrBefore,
  readReflectCursor,
  type DecisionClient,
} from "./reflect.ts";
import {
  BEDTIME_HOUSEKEEPING_STAGE_RULES,
  BEDTIME_HOUSEKEEPING_TASK_BLOCKS,
  STAGE_RULES_BLOCKS,
  TASK_SPECIFIC_BLOCKS,
  buildTidyContextBlock,
  clipExcerpt,
  effectiveEventChars,
  episodeDirForDay,
  formatTidyTranscript,
  tailSlice,
  type RawEventRow,
} from "./tidy.ts";

const MCP_REPLAY_CURSOR_KEY = "mcp_replay";
const DEFAULT_MAX_CHARS = 20_000;
const MIN_MAX_CHARS = 4_000;
const MAX_MAX_CHARS = 100_000;
const DEFAULT_MIN_CHARS = 5_000;
const MAX_MIN_CHARS = 40_000;
const MAX_DAYS_PER_PLAN = 365;
const REPLAY_STATE_FILENAME = "replay_state.json";
const REPLAY_STEP_TMP_REL = path.join(".tmp", "replay_step.md");
const ELIGIBLE_CHAT_WHERE =
  "status IN ('active', 'retracted') AND role IN ('user', 'assistant', 'tool') AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result')";

export type McpReplayMode = "full" | "lite" | "auto";
export type McpReplayPhase = "wrapup" | "bedtime" | "gist" | "lite_day" | "reflect_weekly";

export interface McpReplayTouchedEntry {
  path: string;
  existedBefore: boolean;
}

export interface McpReplayActiveStep {
  stepId: string;
  day: string;
  phase: McpReplayPhase;
  bedtimeAtMs: number;
  startedAtMs: number;
  baseCommit: string | null;
  touchedPaths: McpReplayTouchedEntry[];
  partIndex?: number;
  totalParts?: number;
  startEventId?: string;
  startEventSeq?: number;
  endEventId?: string;
  endEventSeq?: number;
  endEventCreatedAt?: number;
  eventCount?: number;
  charCount?: number;
  dayLastEventId?: string;
  dayLastEventCreatedAt?: number;
  /** bedtime 步骤是否合并执行深度日反思（对齐脚本版 tidy.ts） */
  includeDailyReflect?: boolean;
  /** 精简搬家周反思：免 gate 直接基于本周日梗概与新捞专卡做周反思与周梗概 */
  isLiteWeekly?: boolean;
  /** 周反思实际锚定的目标周周日（YYYY-MM-DD；跨空白周补跑时锚定到真正有记录的已完结 ISO 周） */
  weeklyAnchorDay?: string;
  /** 周反思结算后应写入 reflect_weekly.last_day 的游标日（YYYY-MM-DD） */
  weeklyCursorDay?: string;
  /** 只读记忆体检雷达渲染结果（已过滤 sensitive/） */
  radarBlock?: string | null;
  reflectChangedPaths?: string[];
  reflectDailyRefPaths?: string[];
}

export interface McpReplayPlan {
  targetDays: string[];
  completedDays: string[];
  deferredDays: string[];
  maxChars: number;
  minChars: number;
  /** full=每天写 ep-*.md；lite=免写 ep-*.md 直出日梗概与长期专卡；auto=早于 episodeFadeDays 走 lite、近期走 full */
  mode?: McpReplayMode;
  /** mode=auto 时的精简分界日 YYYY-MM-DD（严格早于该日走 lite） */
  liteCutoffDay?: string | null;
  compactRules?: boolean;
  outputToFile?: boolean;
  /** undefined=有决策模型时自动按门控触发日反思；true=显式开启；false=显式关闭 */
  dailyReflect?: boolean;
  untilDay?: string | null;
  createdAtMs: number;
}

interface McpReplayState {
  version: 1;
  plan: McpReplayPlan | null;
  activeStep: McpReplayActiveStep | null;
  currentDay: string | null;
  bedtimeHousekeepingDoneDay: string | null;
  dayPartDone: number;
  dayProcessedEvents: number;
  dayTouchedPaths: string[];
  totalStepsCompleted: number;
  nextStepSeq: number;
}

export interface McpReplayRunnerDeps {
  db: Database;
  dataDir: string;
  promptsDir: string;
  clock: Clock;
  events: EventStore;
  memoryIndex: MemoryIndex;
  /** 可选决策模型：用于 bedtime/reflect_weekly 只读体检雷达与日反思门控 */
  decisionClient?: DecisionClient;
  /** 可选向量模型：供体检雷达按余弦相似度匹配旧卡（缺失时平滑降级 FTS5） */
  embedding?: EmbeddingClient;
  gitMutex: AsyncMutex;
  getConfig: () => PsyberConfig;
}

export interface McpReplayExecResult {
  ok: boolean;
  output: string;
}

interface ReplayDayGroup {
  day: string;
  rows: RawEventRow[];
  bedtimeAtMs: number;
  totalChars: number;
  lastEventId: string;
  lastSeq: number;
  lastCreatedAt: number;
}

interface ReplayStateFile {
  version: number;
  sourcePath: string;
  importedDays: string[];
  tidiedDays: string[];
  results: Record<
    string,
    {
      day: string;
      importedAt: string;
      importedEvents: number;
      importedAttachments: number;
      tidiedAt?: string;
      deferredToNext?: boolean;
      processedEvents?: number;
      touchedMemoryPaths?: string[];
      summary?: string;
    }
  >;
}

function defaultState(): McpReplayState {
  return {
    version: 1,
    plan: null,
    activeStep: null,
    currentDay: null,
    bedtimeHousekeepingDoneDay: null,
    dayPartDone: 0,
    dayProcessedEvents: 0,
    dayTouchedPaths: [],
    totalStepsCompleted: 0,
    nextStepSeq: 1,
  };
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

function sanitizeCommitPart(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\r\n\0\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function stripPromptCompletionSection(body: string): string {
  return body
    .replace(/\n*#\s*完成输出格式[\s\S]*$/m, "")
    .replace(/\n*用\s*`read`\s*\/\s*`write`\s*\/\s*`edit`\s*完成落盘后[\s\S]*$/m, "")
    .trim();
}

async function readOptional(absPath: string): Promise<string | null> {
  try {
    const t = await fs.readFile(absPath, "utf8");
    return t.trim() ? t.trim() : null;
  } catch {
    return null;
  }
}

function isLiteModeForDay(plan: McpReplayPlan | null, day: string): boolean {
  if (!plan) return false;
  if (plan.mode === "lite") return true;
  if (plan.mode === "auto" && plan.liteCutoffDay) {
    return day < plan.liteCutoffDay;
  }
  return false;
}

/** compact_rules 模式下每步附带的精简硬约束清单（正向白名单声明改动范围，防长会话上下文衰减） */
function buildCompactChecklist(phase: McpReplayPhase, includeDailyReflect?: boolean): string {
  if (phase === "wrapup") {
    return [
      "<compact_checklist>",
      "- 允许改动范围：仅限 episodes/YYYY/MM/DD/ep-*.md、threads/、entities/、favorite/、sensitive/、core/state.md、core/dates.md、core/glossary.md。",
      "- 严格一事一卡：ep-*.md 纯正文 ≤ 400 字、标题 ≤ 12 字（MM-DD 核心事件），拆清不同主题、严禁拼盘成「A、B与C」。",
      "- 长期沉淀：反复出现的跨天长线与人物/项目对照下方 threads/REGISTRY.yaml 与 entities/REGISTRY.yaml 归档或建档；已进专卡的内容在 episodes/ 只留一句钩子 + [[短标题]]。",
      "- 分区与红线：值得逐字留存的原话进 favorite/；高敏私密内容单独立卡进 sensitive/（必填 when_to_recall），普通切片严格留白；同步更新 core/state.md、core/glossary.md 与 core/dates.md。",
      "</compact_checklist>",
    ].join("\n");
  }
  if (phase === "lite_day") {
    return [
      "<compact_checklist>",
      "- 精简搬家模式（跳过 episodes/ 情景切片，开放完整记忆工具 memory_glob/grep/read/search/write/edit）：请勿写 episodes/ep-*.md，也不要把过期的临时状态写进 core/state.md。",
      "- 任务一（按需快捞长期资产）：对照下方 REGISTRY 与 <continuity> 自主判断——有经得起时间沉淀的跨天长线（threads/）、重要人物/宠物/项目实体（entities/）、值得半年后重读的原话（favorite/）、高敏私密记录（sensitive/，必填 when_to_recall）、重要纪念日（core/dates.md）或专属暗语（core/glossary.md）就先查旧档再顺手捞出；确实平淡无干货可略过。",
      "- 任务二（必写日梗概）：根据下方原文写 gists/days/YYYY-MM-DD.md（kind: note，第一人称连贯自然段，≤ 300 字，禁 [[短标题]]/标题/列表/加粗，高敏内容严格留白）；若下方列出已过完待写的周/月梗概一并整篇提炼写出。",
      "</compact_checklist>",
    ].join("\n");
  }
  if (phase === "bedtime") {
    const scopeLine = includeDailyReflect
      ? "- 允许改动范围：reflections/days/YYYY-MM-DD-<slug>.md、core/（self/user/boundaries/mirror/open/state/dates/glossary）、lessons/，以及兜底补齐的 favorite/、threads/、entities/。"
      : "- 允许改动范围：core/state.md，以及需要核实合并或补双链的 favorite/、threads/、entities/。";
    const lines = [
      "<compact_checklist>",
      scopeLine,
      "- 时间梗概禁写约束：本步禁写或编辑 gists/（时间梗概将在下一步独立纯净 gist 轮次完成）。",
      "- 睡前兜底：对照下方 <memory_radar> 与今日卡片摘要，清理 core/state.md 已过期条目并刷新长线进度，按需补齐遗漏的 favorite/、threads/ 或 entities/ 档案与 [[短标题]]。",
    ];
    if (includeDailyReflect) {
      lines.push(
        "- 日反思：先写 reflections/days/YYYY-MM-DD-<slug>.md（末尾注明参考依据与分流去向），再以干净自然语言分流至 core/（正文不挂满屏 [[短标题]]，严控篇幅上限）与有场景限制的 lessons/（必填 when_to_recall），顺手清理 core/open.md 已闭环项。",
      );
    }
    lines.push("</compact_checklist>");
    return lines.join("\n");
  }
  if (phase === "gist") {
    return [
      "<compact_checklist>",
      "- 写入范围锁定：仅允许写或改 gists/{days,weeks,months,years}/*.md（kind: note），严禁修改其他目录。",
      "- 格式硬门禁：第一人称连贯自然段，禁止 [[短标题]]、标题、列表符号与加粗；日 ≤ 300 字（建议 150–250 字）、周 ≤ 500 字、月 ≤ 800 字、年 ≤ 1200 字；对 sensitive/ 严格留白。",
      "- 向上滚动：若 <gist_context> 提示已过完待写周/月梗概或已达 80% 软水位，按上一层职责整篇提炼重写（月/年必填 covered_until）。",
      "</compact_checklist>",
    ].join("\n");
  }
  return "";
}

/** 统计 core/ 常驻文件篇幅水位，供反思轮及时合并瘦身，避免常驻前缀无限膨胀 */
async function buildCoreBudgetWatermark(memoryDir: string): Promise<string | null> {
  const targets: Array<{ rel: string; limit: number; label: string }> = [
    { rel: "core/self.md", limit: 1800, label: "core/self.md" },
    { rel: "core/user.md", limit: 1800, label: "core/user.md" },
    { rel: "core/boundaries.md", limit: 1800, label: "core/boundaries.md" },
    { rel: "core/glossary.md", limit: 600, label: "core/glossary.md" },
  ];
  const lines: string[] = [];
  for (const t of targets) {
    const raw = await readOptional(path.join(memoryDir, t.rel));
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
  const mirrorRaw = await readOptional(path.join(memoryDir, "core/mirror.md"));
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
  if (lines.length === 0) return null;
  return `# 常驻核心区篇幅水位（供反思瘦身参考）\n${lines.join("\n")}`;
}

function splitRowsIntoTurnChunks(rows: RawEventRow[], maxChars: number): RawEventRow[][] {
  if (rows.length === 0) return [];
  const chunks: RawEventRow[][] = [];
  let cur: RawEventRow[] = [];
  let chars = 0;

  for (let i = 0; i < rows.length; i++) {
    const ev = rows[i]!;
    const evChars = effectiveEventChars(ev.role, ev.content);
    if (
      cur.length > 0 &&
      chars + evChars > maxChars &&
      ev.turn_id !== cur[cur.length - 1]!.turn_id
    ) {
      chunks.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(ev);
    chars += evChars;
  }
  if (cur.length > 0) {
    chunks.push(cur);
  }
  return chunks;
}

/**
 * MCP 历史搬家状态机（复用 replay.ts 逻辑作息日切分/低量攒批 + tidy.ts 上下文拼装 + reflect.ts 周反思）：
 * - 状态持久化于 SQLite `task_cursors['mcp_replay']`，断线或跨窗口续跑不丢不跳步；
 * - 步骤内写入按该历史日虚拟时钟校验与索引，并在 `next` 结算时统一单次 Git 提交、同步内部游标与 `replay_state.json`。
 */
export class McpReplayRunner {
  constructor(private readonly deps: McpReplayRunnerDeps) {}

  private loadState(): McpReplayState {
    const row = this.deps.db
      .query("SELECT meta_json FROM task_cursors WHERE task_key = ?")
      .get(MCP_REPLAY_CURSOR_KEY) as { meta_json: string | null } | null;
    if (!row?.meta_json) return defaultState();
    try {
      const parsed = JSON.parse(row.meta_json) as Partial<McpReplayState>;
      if (!parsed || typeof parsed !== "object") return defaultState();
      return {
        version: 1,
        plan: parsed.plan ?? null,
        activeStep: parsed.activeStep ?? null,
        currentDay: typeof parsed.currentDay === "string" ? parsed.currentDay : null,
        bedtimeHousekeepingDoneDay:
          typeof parsed.bedtimeHousekeepingDoneDay === "string"
            ? parsed.bedtimeHousekeepingDoneDay
            : null,
        dayPartDone: typeof parsed.dayPartDone === "number" ? parsed.dayPartDone : 0,
        dayProcessedEvents:
          typeof parsed.dayProcessedEvents === "number" ? parsed.dayProcessedEvents : 0,
        dayTouchedPaths: Array.isArray(parsed.dayTouchedPaths) ? parsed.dayTouchedPaths : [],
        totalStepsCompleted:
          typeof parsed.totalStepsCompleted === "number" ? parsed.totalStepsCompleted : 0,
        nextStepSeq:
          typeof parsed.nextStepSeq === "number" && parsed.nextStepSeq >= 1
            ? parsed.nextStepSeq
            : 1,
      };
    } catch {
      return defaultState();
    }
  }

  private saveState(state: McpReplayState, lastEventId = ""): void {
    const resolvedId = lastEventId || this.deps.events.getCursor("daily_wrapup") || "";
    this.deps.events.setCursor(
      MCP_REPLAY_CURSOR_KEY,
      resolvedId,
      state as unknown as Record<string, unknown>,
    );
  }

  /** 读取当前在途搬家步骤（供 MCP 写入路径决定时钟、核心保护粒度与延迟提交） */
  getActiveStep(): McpReplayActiveStep | null {
    return this.loadState().activeStep;
  }

  /** 记录本搬家步骤内写入或编辑的记忆卡片路径（去重保留初始存在性供回滚） */
  recordStepWrite(relPath: string, existedBefore: boolean): void {
    const state = this.loadState();
    if (!state.activeStep) return;
    const existing = state.activeStep.touchedPaths.find((item) => item.path === relPath);
    if (!existing) {
      state.activeStep.touchedPaths.push({ path: relPath, existedBefore });
      this.saveState(state);
    }
  }

  private queryAllChatEvents(): RawEventRow[] {
    return this.deps.db
      .query(
        `SELECT id, seq, turn_id, status, role, kind, content, metadata, created_at
         FROM events
         WHERE ${ELIGIBLE_CHAT_WHERE}
         ORDER BY seq ASC`,
      )
      .all() as RawEventRow[];
  }

  private buildLogicalDays(): {
    allEvents: RawEventRow[];
    groups: ReplayDayGroup[];
    byDay: Map<string, ReplayDayGroup>;
  } {
    const cfg = this.deps.getConfig();
    const tz = cfg.timezone || this.deps.clock.timeZone;
    const circadian = cfg.circadian ?? DEFAULT_CIRCADIAN_CONFIG;
    const allEvents = this.queryAllChatEvents();
    const { days, byDay, bedtimeByDay } = groupByLogicalNight(
      allEvents,
      (r) => r.created_at,
      tz,
      circadian,
    );
    const groups: ReplayDayGroup[] = [];
    const groupMap = new Map<string, ReplayDayGroup>();
    for (const day of days) {
      const rows = byDay.get(day)!;
      const last = rows[rows.length - 1]!;
      let totalChars = 0;
      for (const r of rows) totalChars += effectiveEventChars(r.role, r.content);
      const g: ReplayDayGroup = {
        day,
        rows,
        bedtimeAtMs: bedtimeByDay.get(day)!,
        totalChars,
        lastEventId: last.id,
        lastSeq: last.seq,
        lastCreatedAt: last.created_at,
      };
      groups.push(g);
      groupMap.set(day, g);
    }
    return { allEvents, groups, byDay: groupMap };
  }

  private computePendingDays(groups: ReplayDayGroup[]): ReplayDayGroup[] {
    const wrapupCursor = this.deps.events.getCursor("daily_wrapup") ?? "";
    const bedtimeDate = this.deps.events.getBedtimeNightDate();
    return groups.filter((g) => {
      const hasPendingEvents = g.rows.some((r) => r.id > wrapupCursor);
      return hasPendingEvents || bedtimeDate === null || g.day > bedtimeDate;
    });
  }

  private queryPendingEventsUpToSeq(maxSeq: number): RawEventRow[] {
    const wrapupCursor = this.deps.events.getCursor("daily_wrapup") ?? "";
    return this.deps.db
      .query(
        `SELECT id, seq, turn_id, status, role, kind, content, metadata, created_at
         FROM events
         WHERE ${ELIGIBLE_CHAT_WHERE}
           AND id > ?
           AND seq <= ?
         ORDER BY seq ASC`,
      )
      .all(wrapupCursor, maxSeq) as RawEventRow[];
  }

  private async hasEpisodeCardsForDay(day: string): Promise<boolean> {
    const [y, m, d] = day.split("-");
    if (!y || !m || !d) return false;
    try {
      const entries = await fs.readdir(path.join(this.deps.dataDir, "memory", "episodes", y, m, d));
      return entries.some((name) => name.startsWith("ep-") && name.endsWith(".md"));
    } catch {
      return false;
    }
  }

  private async syncReplayStateFile(
    day: string,
    patch: {
      deferredToNext?: boolean;
      processedEvents?: number;
      touchedMemoryPaths?: string[];
      summary?: string;
    },
  ): Promise<void> {
    const filePath = path.join(this.deps.dataDir, REPLAY_STATE_FILENAME);
    let parsed: ReplayStateFile;
    try {
      const raw = await fs.readFile(filePath, "utf8");
      parsed = JSON.parse(raw) as ReplayStateFile;
      if (!parsed || typeof parsed !== "object") return;
    } catch {
      // 仅当用户通过 replay.ts 初始化过 replay_state.json 时才同步回写，避免污染纯运行实例
      return;
    }
    const tidiedSet = new Set(Array.isArray(parsed.tidiedDays) ? parsed.tidiedDays : []);
    tidiedSet.add(day);
    const importedDays = Array.isArray(parsed.importedDays) ? parsed.importedDays : [];
    parsed.tidiedDays = [
      ...importedDays.filter((d) => tidiedSet.has(d)),
      ...Array.from(tidiedSet).filter((d) => !importedDays.includes(d)).sort(),
    ];
    if (!parsed.results || typeof parsed.results !== "object") {
      parsed.results = {};
    }
    const prev = parsed.results[day] ?? {
      day,
      importedAt: new Date(this.deps.clock.now()).toISOString(),
      importedEvents: 0,
      importedAttachments: 0,
    };
    parsed.results[day] = {
      ...prev,
      ...(patch.deferredToNext ? { deferredToNext: true } : { tidiedAt: new Date(this.deps.clock.now()).toISOString() }),
      ...(patch.processedEvents !== undefined ? { processedEvents: patch.processedEvents } : {}),
      ...(patch.touchedMemoryPaths !== undefined ? { touchedMemoryPaths: patch.touchedMemoryPaths } : {}),
      ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
    };
    await atomicWriteFile(this.deps.dataDir, filePath, JSON.stringify(parsed, null, 2) + "\n");
  }

  private buildProtectionNotice(
    phase: McpReplayPhase,
    protectCoreFiles: boolean,
    includeDailyReflect?: boolean,
  ): string {
    if (phase === "gist") {
      return "写入范围锁定（phase: gist）：独立纯净时间梗概轮仅允许写入或编辑 gists/{days,weeks,months,years}/*.md，其余目录均已隔离禁止写入。";
    }
    if (!protectCoreFiles) {
      return "核心保护（protectCoreFiles）：已关闭；可按需使用 memory_edit 局部修订 core/*（禁止整篇覆写 core/self.md 与 core/user.md）。";
    }
    if (phase === "reflect_weekly" || (phase === "bedtime" && includeDailyReflect)) {
      const label = phase === "reflect_weekly" ? "周反思" : "睡前日反思";
      return `核心保护（protectCoreFiles）：已开启（${label}期间允许写入/编辑 core/open.md、core/state.md、core/dates.md、core/glossary.md，禁止修改 core/self.md、core/user.md、core/boundaries.md、core/mirror.md）。`;
    }
    return "核心保护（protectCoreFiles）：已开启（搬家整理期间允许对账更新 core/state.md、core/dates.md、core/glossary.md，禁止修改 core/self.md、core/user.md、core/boundaries.md、core/mirror.md）。";
  }

  /** 在 bedtime / reflect_weekly 前运行只读记忆体检雷达（严格屏蔽 sensitive/，异常降级不阻断搬家） */
  private async runSafeReplayRadar(opts: {
    scope: "bedtime" | "weekly";
    targetDay: string;
    bedtimeAtMs: number;
    newCardPaths: string[];
    includeOpenBoardInBlock: boolean;
  }): Promise<MemoryRadarResult | null> {
    const cfg = this.deps.getConfig();
    if (cfg.radar?.enabled === false) return null;
    const safePaths = opts.newCardPaths.filter((p) => !p.startsWith("sensitive/"));
    if (opts.scope !== "weekly" && (!this.deps.decisionClient || safePaths.length === 0)) {
      return null;
    }
    const tz = cfg.timezone || this.deps.clock.timeZone;
    try {
      const res = await runMemoryRadar({
        db: this.deps.db,
        dataDir: this.deps.dataDir,
        promptsDir: this.deps.promptsDir,
        clock: new VirtualClock(opts.bedtimeAtMs, tz),
        memoryIndex: this.deps.memoryIndex,
        decisionClient: this.deps.decisionClient,
        embedding: this.deps.embedding,
        scope: opts.scope,
        targetDay: opts.targetDay,
        newCardPaths: safePaths,
        radarConfig: cfg.radar,
        episodeFadeDays: cfg.recall?.episodeFadeDays,
        includeOpenBoardInBlock: opts.includeOpenBoardInBlock,
      });
      const safeFindings = res.findings.filter(
        (f) =>
          !f.targetPath.startsWith("sensitive/") &&
          !(f.newCardPath && f.newCardPath.startsWith("sensitive/")),
      );
      const maxItems =
        opts.scope === "weekly"
          ? mergeRadarConfig(cfg.radar).maxFindingsWeekly
          : mergeRadarConfig(cfg.radar).maxFindingsDaily;
      const safeBlock =
        safeFindings.length > 0
          ? renderMemoryRadarBlock(safeFindings, {
              scope: opts.scope,
              includeOpenBoard: opts.includeOpenBoardInBlock,
              maxItems,
            })
          : null;
      return {
        ...res,
        findings: safeFindings,
        renderedBlock: safeBlock,
      };
    } catch {
      return null;
    }
  }

  private async removeStepTaskFile(): Promise<void> {
    await fs.rm(path.join(this.deps.dataDir, REPLAY_STEP_TMP_REL), { force: true }).catch(() => {});
  }

  private async renderActiveStep(
    state: McpReplayState,
    opts: {
      protectCoreFiles: boolean;
      resumed: boolean;
      compactRules?: boolean;
      outputToFile?: boolean;
    },
  ): Promise<McpReplayExecResult> {
    const step = state.activeStep!;
    const plan = state.plan;
    const cfg = this.deps.getConfig();
    const tz = cfg.timezone || this.deps.clock.timeZone;
    const memoryDir = path.join(this.deps.dataDir, "memory");
    const weekday = weekdayOfDay(step.day);
    const stepClock = new VirtualClock(step.bedtimeAtMs, tz);
    const useCompactRules =
      Boolean(opts.compactRules) && !opts.resumed && step.phase !== "reflect_weekly";

    const dayIdx = plan ? plan.targetDays.indexOf(step.day) + 1 : 1;
    const totalDays = plan ? plan.targetDays.length : 1;
    const nowDay = localDay(this.deps.clock.now(), tz);
    const distanceNote = formatHistoricalDistanceNote(step.day, nowDay);

    const headerLines = [
      `status: step`,
      `step_id: ${step.stepId}`,
      `phase: ${step.phase}`,
      `day: ${step.day}（${weekday}）`,
      `progress: 第 ${Math.max(1, dayIdx)}/${Math.max(1, totalDays)} 天（计划已完成 ${plan?.completedDays.length ?? 0} 天，低量顺延 ${plan?.deferredDays.length ?? 0} 天）`,
      this.buildProtectionNotice(step.phase, opts.protectCoreFiles, step.includeDailyReflect),
      `日期填写硬约束：本步写入或编辑的所有卡片，其 frontmatter 的 created / updated 与标题 MM-DD 必须严格使用历史日期 ${step.day}（严禁写现实今天日期）。`,
    ];
    if (plan?.mode && plan.mode !== "full") {
      headerLines.push(
        `replay_mode: ${plan.mode}${plan.mode === "auto" && plan.liteCutoffDay ? `（早于 ${plan.liteCutoffDay} 走精简搬家，之后走完整模式）` : ""}`,
      );
    }
    const histLine = buildHistoricalContextLine(step.day, distanceNote);
    if (histLine) {
      headerLines.push(histLine);
    }
    if (step.phase === "bedtime" && step.includeDailyReflect) {
      headerLines.push(
        "daily_reflect: enabled（本步执行【深度日反思与看板核实】，禁写 gists/；时间梗概将在下一步独立纯净 gist 轮次写入）",
      );
    } else if (step.phase === "bedtime") {
      headerLines.push(
        "bedtime_housekeeping: enabled（本步执行【睡前体检核实与看板对账】，禁写 gists/；时间梗概将在下一步独立纯净 gist 轮次写入）",
      );
    }
    if (step.phase === "reflect_weekly" && step.isLiteWeekly) {
      headerLines.push(
        "weekly_mode: lite（精简搬家周反思：免 gate 直接递交本周日梗概与新捞专卡，请按需写 reflections/weeks/YYYY-Www-<slug>.md 并顺手补齐 gists/weeks/YYYY-Www.md）",
      );
    }
    if (useCompactRules) {
      headerLines.push(
        "规则模式：compact_rules（省略全文 <tidy_rules>/<self>/<user>，下方附 <compact_checklist> 硬约束锚点；周反思与新窗口续接会自动下发完整规则）。",
      );
    }
    if (step.phase === "wrapup" && step.partIndex && step.totalParts) {
      const isFinalPart = step.partIndex >= step.totalParts;
      headerLines.push(
        `wrapup_part: ${step.partIndex}/${step.totalParts}（${isFinalPart ? "本日对话最后一批，下一步将进入 bedtime 写日梗概" : "本批后仍有同日后续对话，本步暂不写 gists/days/YYYY-MM-DD.md"}）`,
      );
    }
    if (step.phase === "lite_day" && step.partIndex && step.totalParts) {
      const isFinalPart = step.partIndex >= step.totalParts;
      headerLines.push(
        `lite_part: ${step.partIndex}/${step.totalParts}（${isFinalPart ? `本日最后一批：请写完当日日梗概 gists/days/${step.day}.md 并按需快捞长期资产` : "本批后仍有同日后续对话，可先捞长期专卡，最后一批再落盘当日日梗概"}）`,
      );
    }
    if (opts.resumed) {
      const touched = step.touchedPaths.map((t) => `- ${t.path}`).join("\n");
      headerLines.push(
        `[续接上次未提交步骤] 本步尚未调用 next 结算，已原样重发任务包。`,
        touched ? `本步此前已写入/编辑过的卡片：\n${touched}` : "本步此前尚未写入任何卡片。",
      );
    }

    const isPureGistPhase = step.phase === "gist";
    const [selfMd, userMd, identity] = await Promise.all([
      useCompactRules || isPureGistPhase
        ? Promise.resolve(null)
        : readOptional(path.join(memoryDir, "core", "self.md")),
      useCompactRules || isPureGistPhase
        ? Promise.resolve(null)
        : readOptional(path.join(memoryDir, "core", "user.md")),
      readIdentityProfile(this.deps.dataDir, stepClock.now(), tz),
    ]);
    const userLabel = identity.userName ?? identity.userPronoun ?? "TA";
    const radarCfgForHint = mergeRadarConfig(cfg.radar);
    const favoriteWatermarkHint = computeFavoriteWatermarkHint(
      this.deps.memoryIndex,
      stepClock.now(),
      {
        maxTotal: radarCfgForHint.favoriteMaxTotal,
        maxPerFolder: radarCfgForHint.favoriteMaxPerFolder,
      },
    );

    const sections: string[] = [headerLines.join("\n")];
    if (selfMd) sections.push(`<self>\n${selfMd}\n</self>`);
    if (userMd) sections.push(`<user>\n${userMd}\n</user>`);

    if (step.phase === "wrapup") {
      const [tidyPrompt, continuityBlock, stateRaw, glossaryRaw, datesRaw, threadReg, entReg, lessonReg, subdirsSummary] =
        await Promise.all([
          useCompactRules
            ? Promise.resolve(null)
            : readPrompt(this.deps.promptsDir, "tidy.md", {
                STAGE_RULES_BLOCK: STAGE_RULES_BLOCKS.daily_wrapup,
                TASK_SPECIFIC_BLOCK: TASK_SPECIFIC_BLOCKS.daily_wrapup,
              }),
          buildHistoricalGistContinuity(memoryDir, step.day, 2_000),
          readOptional(path.join(memoryDir, "core", "state.md")),
          readOptional(path.join(memoryDir, "core", "glossary.md")),
          readOptional(path.join(memoryDir, "core", "dates.md")),
          readOptional(path.join(memoryDir, "threads", "REGISTRY.yaml")),
          readOptional(path.join(memoryDir, "entities", "REGISTRY.yaml")),
          readOptional(path.join(memoryDir, "lessons", "REGISTRY.yaml")),
          listMemorySubdirsSummary(memoryDir, ["favorite", "lessons"]),
        ]);
      if (tidyPrompt) {
        sections.push(`<tidy_rules>\n${stripPromptCompletionSection(tidyPrompt.body)}\n</tidy_rules>`);
      } else if (useCompactRules) {
        sections.push(buildCompactChecklist("wrapup"));
      }
      sections.push(buildTidyContextBlock({ taskType: "daily_wrapup", targetDay: step.day }));
      if (continuityBlock) sections.push(continuityBlock);

      const stateFiltered = stateRaw ? filterActiveStateMarkdown(stateRaw, step.day) : null;
      if (stateFiltered) {
        sections.push(`# 现行 core/state.md（按 ${step.day} 过滤后，供对账）\n${tailSlice(stateFiltered, 1500)}`);
      }
      if (glossaryRaw) {
        const body = stripFrontmatter(glossaryRaw).trim();
        if (body) sections.push(`# 现行 core/glossary.md（防重复记暗语）\n${tailSlice(body, 800)}`);
      }
      if (datesRaw) {
        const body = stripFrontmatter(datesRaw).trim();
        if (body) sections.push(`# 现行 core/dates.md（防重复记日子）\n${tailSlice(body, 800)}`);
      }
      if (subdirsSummary) sections.push(subdirsSummary);
      if (favoriteWatermarkHint) sections.push(favoriteWatermarkHint);
      if (threadReg) sections.push(`# threads/REGISTRY.yaml\n${threadReg}`);
      if (entReg) sections.push(`# entities/REGISTRY.yaml\n${entReg}`);
      if (lessonReg) sections.push(`# lessons/REGISTRY.yaml\n${lessonReg}`);

      const rows = this.loadStepEvents(step);
      const transcriptText = formatTidyTranscript(rows, tz, userLabel, { includeMediaHashes: true });
      const seqRangeNote =
        rows.length > 0 ? `，seq ${rows[0]!.seq}..${rows[rows.length - 1]!.seq}` : "";
      sections.push(
        `# 待整理对话（共 ${rows.length} 条，约 ${step.charCount ?? 0} 字${seqRangeNote}）\n${transcriptText || "（本段无有效文本消息）"}`,
      );
    } else if (step.phase === "lite_day") {
      const [
        liteRules,
        continuityBlock,
        glossaryRaw,
        datesRaw,
        threadReg,
        entReg,
        subdirsSummary,
        pendingHigher,
      ] = await Promise.all([
        useCompactRules
          ? Promise.resolve(null)
          : buildLiteDayRules(this.deps.promptsDir, { mcpToolNames: true }),
        buildHistoricalGistContinuity(memoryDir, step.day, 2_000),
        readOptional(path.join(memoryDir, "core", "glossary.md")),
        readOptional(path.join(memoryDir, "core", "dates.md")),
        readOptional(path.join(memoryDir, "threads", "REGISTRY.yaml")),
        readOptional(path.join(memoryDir, "entities", "REGISTRY.yaml")),
        listMemorySubdirsSummary(memoryDir, ["favorite", "lessons"]),
        computePendingHigherGists(memoryDir, step.day),
      ]);
      if (liteRules) {
        sections.push(`<lite_replay_rules>\n${liteRules}\n</lite_replay_rules>`);
      } else if (useCompactRules) {
        sections.push(buildCompactChecklist("lite_day"));
      }
      const pendingWeeks = pendingHigher.filter((p) => p.span === "week");
      const pendingMonths = pendingHigher.filter((p) => p.span === "month");
      const dayGistPath = gistPathFor("day", step.day);
      const isFinalPart = !step.totalParts || (step.partIndex ?? 1) >= step.totalParts;
      const liteTaskLines = [
        `# 精简搬家日结任务（${step.day}）`,
        `- 本日为精简搬家模式：**跳过 episodes/ 情景切片（不写 ep-*.md）**，原始对话已完整入库，以后需要回溯细节随时可用 chat_history 检索。可用全部记忆工具（\`memory_glob\` / \`memory_grep\` / \`memory_read\` / \`memory_search\` / \`memory_write\` / \`memory_edit\`）查旧档与落盘。`,
        `- **任务一 · 按需快捞长期资产（免 gate 自主判断）**：对照下方 REGISTRY 与 \`<continuity>\`，先查已有档案避免重复，捞取真正经得起时间沉淀的内容——跨天长线（\`threads/\`）、重要人物/宠物/项目实体（\`entities/\`）、值得逐字留存的原话（\`favorite/\`）、高敏私密档案（\`sensitive/\`，必填 \`when_to_recall\`）、周期性纪念日（\`core/dates.md\`）与固化专属暗语（\`core/glossary.md\`）。确实平淡无干货可略过，切勿把早已过期的临时状态写进 \`core/state.md\`。`,
        isFinalPart
          ? `- **任务二 · 必写日梗概**：直接根据下方原文写 \`${dayGistPath}\`（第一人称连贯自然段，硬上限 ${GIST_HARD_MAX_CHARS.day} 字，不用标题/列表/加粗，不挂 \`[[短标题]]\`，高敏内容严格留白，\`kind: note\`）。`
          : `- **任务二 · 分批说明**：本日对话较长分批处理，本批先快捞长期干货，等本日最后一批再落盘 \`${dayGistPath}\`。`,
      ];
      if (isFinalPart && pendingWeeks.length > 0) {
        liteTaskLines.push(
          `- 已过完待写的周梗概（结合下方下层梗概顺手写出）：${pendingWeeks.map((w) => w.targetPath).join("、")}`,
        );
      }
      if (isFinalPart && pendingMonths.length > 0) {
        liteTaskLines.push(
          `- 已过完待写的月梗概（结合下方下层梗概顺手写出）：${pendingMonths.map((m) => m.targetPath).join("、")}`,
        );
      }
      sections.push(liteTaskLines.join("\n"));
      if (continuityBlock) sections.push(continuityBlock);
      if (subdirsSummary) sections.push(subdirsSummary);
      if (favoriteWatermarkHint) sections.push(favoriteWatermarkHint);
      if (threadReg) sections.push(`# threads/REGISTRY.yaml\n${threadReg}`);
      if (entReg) sections.push(`# entities/REGISTRY.yaml\n${entReg}`);
      if (glossaryRaw) {
        const body = stripFrontmatter(glossaryRaw).trim();
        if (body) sections.push(`# 现行 core/glossary.md（防重复记暗语）\n${tailSlice(body, 800)}`);
      }
      if (datesRaw) {
        const body = stripFrontmatter(datesRaw).trim();
        if (body) sections.push(`# 现行 core/dates.md（防重复记日子）\n${tailSlice(body, 800)}`);
      }
      if (isFinalPart) {
        const higherSec = buildPendingHigherGistsSection(pendingHigher, dayGistPath);
        if (higherSec) sections.push(higherSec);
      }

      const rows = this.loadStepEvents(step);
      const transcriptText = formatTidyTranscript(rows, tz, userLabel, { includeMediaHashes: true });
      const seqRangeNote =
        rows.length > 0 ? `，seq ${rows[0]!.seq}..${rows[rows.length - 1]!.seq}` : "";
      sections.push(
        `# 本日原始对话（共 ${rows.length} 条，约 ${step.charCount ?? 0} 字${seqRangeNote}）\n${transcriptText || "（本段无有效文本消息）"}`,
      );
    } else if (step.phase === "bedtime") {
      const includeDailyReflect = Boolean(step.includeDailyReflect);
      const [tidyPrompt, reflectPrompt, stateRaw, openMd, threadReg, entReg, lessonReg, subdirsSummary, coreWatermark] = await Promise.all([
        useCompactRules
          ? Promise.resolve(null)
          : readPrompt(this.deps.promptsDir, "tidy.md", {
              STAGE_RULES_BLOCK: BEDTIME_HOUSEKEEPING_STAGE_RULES,
              TASK_SPECIFIC_BLOCK: includeDailyReflect
                ? BEDTIME_HOUSEKEEPING_TASK_BLOCKS.withDailyReflect
                : BEDTIME_HOUSEKEEPING_TASK_BLOCKS.plain,
            }),
        includeDailyReflect
          ? readPrompt(this.deps.promptsDir, "reflect.md", {
              SHARED_SCHEMA_BLOCK: useCompactRules ? "{{> _memory-schema.md}}" : "",
              REFLECT_SCOPE_BLOCK: REFLECT_SCOPE_BLOCKS.daily,
            })
          : Promise.resolve(null),
        readOptional(path.join(memoryDir, "core", "state.md")),
        includeDailyReflect ? readOptional(path.join(memoryDir, "core", "open.md")) : Promise.resolve(null),
        readOptional(path.join(memoryDir, "threads", "REGISTRY.yaml")),
        readOptional(path.join(memoryDir, "entities", "REGISTRY.yaml")),
        includeDailyReflect ? readOptional(path.join(memoryDir, "lessons", "REGISTRY.yaml")) : Promise.resolve(null),
        listMemorySubdirsSummary(memoryDir, ["favorite", "lessons"]),
        includeDailyReflect ? buildCoreBudgetWatermark(memoryDir) : Promise.resolve(null),
      ]);

      if (tidyPrompt) {
        sections.push(`<tidy_rules>\n${stripPromptCompletionSection(tidyPrompt.body)}\n</tidy_rules>`);
      } else if (useCompactRules) {
        sections.push(buildCompactChecklist("bedtime", includeDailyReflect));
      }
      sections.push(
        buildTidyContextBlock({
          taskType: "bedtime",
          targetDay: step.day,
          forbidGistTarget: true,
        }),
      );

      if (includeDailyReflect && reflectPrompt) {
        sections.push(
          `<daily_reflect_guide>\n${stripPromptCompletionSection(reflectPrompt.body)}\n</daily_reflect_guide>`,
        );
        sections.push(
          buildReflectContextBlock({
            scope: "daily",
            targetDay: step.day,
            changedPaths: step.reflectChangedPaths ?? [],
            dailyRefPaths: step.reflectDailyRefPaths ?? [],
            isHistoricalReplay: true,
            historicalDistanceNote: distanceNote ?? undefined,
          }),
        );
        if (openMd) {
          const openBody = stripFrontmatter(openMd).trim();
          if (openBody) {
            sections.push(`# 现行 core/open.md（未完挂念与待观察问号）\n${tailSlice(openBody, 1500)}`);
          }
        }
        if (coreWatermark) {
          sections.push(coreWatermark);
        }
      }
      if (step.radarBlock) {
        sections.push(step.radarBlock);
      }

      // 汇总今日已整理的卡片摘要（由 dayTouchedPaths + 当日目录已有切片组成；严禁把 sensitive/ 正文摘要回流到外部 MCP）
      const dayDir = episodeDirForDay(step.day);
      const todayRows = this.deps.memoryIndex
        .listAllRows()
        .filter(
          (r) =>
            r.kind !== "reflection" &&
            r.space !== "sensitive" &&
            !r.path.startsWith("gists/") &&
            !r.path.startsWith("reflections/") &&
            (state.dayTouchedPaths.includes(r.path) || r.path.startsWith(`${dayDir}/`)),
        );
      if (todayRows.length > 0) {
        const cardLines: string[] = [];
        let excerptBudget = 2400;
        for (const c of todayRows) {
          const header = `- ${c.path}（${c.kind} · ${c.status}）：${c.title}`;
          if (excerptBudget > 60) {
            const raw = await readOptional(path.join(memoryDir, c.path));
            if (raw) {
              const excerpt = clipExcerpt(stripFrontmatter(raw), Math.min(350, excerptBudget));
              if (excerpt) {
                excerptBudget -= excerpt.length;
                cardLines.push(`${header}\n  摘要：${excerpt}`);
                continue;
              }
            }
          }
          cardLines.push(header);
        }
        sections.push(`# 今日已整理卡片摘要（共 ${todayRows.length} 张）\n${cardLines.join("\n")}`);
      }

      const stateFiltered = stateRaw ? filterActiveStateMarkdown(stateRaw, step.day) : null;
      if (stateFiltered) {
        sections.push(`# 现行 core/state.md（按 ${step.day} 过滤后，供睡前对账）\n${tailSlice(stateFiltered, 1500)}`);
      }
      if (subdirsSummary) sections.push(subdirsSummary);
      if (favoriteWatermarkHint) sections.push(favoriteWatermarkHint);
      if (threadReg) sections.push(`# threads/REGISTRY.yaml\n${threadReg}`);
      if (entReg) sections.push(`# entities/REGISTRY.yaml\n${entReg}`);
      if (lessonReg) sections.push(`# lessons/REGISTRY.yaml\n${lessonReg}`);
    } else if (step.phase === "gist") {
      // 独立纯净时间梗概轮：严格仅带 <self> + prompts/gist.md + <gist_context>/素材/待写周月/水位，彻底隔离注册表/Schema/<user>/雷达
      const dayDir = episodeDirForDay(step.day);
      const recentCards = this.deps.memoryIndex
        .listAllRows()
        .filter(
          (r) =>
            r.kind !== "reflection" &&
            r.space !== "sensitive" &&
            !r.path.startsWith("gists/") &&
            !r.path.startsWith("reflections/") &&
            (state.dayTouchedPaths.includes(r.path) || r.path.startsWith(`${dayDir}/`)),
        )
        .map((r) => ({ path: r.path, kind: r.kind, status: r.status, title: r.title }));
      const gistInput = await buildGistPassInput(
        {
          dataDir: this.deps.dataDir,
          promptsDir: this.deps.promptsDir,
          memoryIndex: this.deps.memoryIndex,
          getConfig: this.deps.getConfig,
        },
        {
          targetDay: step.day,
          recentCards,
        },
      );
      if (!useCompactRules) {
        if (gistInput.selfMd) {
          sections.push(`<self>\n${gistInput.selfMd}\n</self>`);
        }
        sections.push(`<gist_rules>\n${stripPromptCompletionSection(gistInput.gistPromptBody)}\n</gist_rules>`);
      } else {
        sections.push(buildCompactChecklist("gist"));
      }
      sections.push(gistInput.userContent);
    } else {
      const [reflectPrompt, openMd, coreWatermark, lessonReg, subdirsSummary] = await Promise.all([
        useCompactRules
          ? Promise.resolve(null)
          : readPrompt(this.deps.promptsDir, "reflect.md", {
              SHARED_SCHEMA_BLOCK: "{{> _memory-schema.md}}",
              REFLECT_SCOPE_BLOCK: REFLECT_SCOPE_BLOCKS.weekly,
            }),
        readOptional(path.join(memoryDir, "core", "open.md")),
        buildCoreBudgetWatermark(memoryDir),
        readOptional(path.join(memoryDir, "lessons", "REGISTRY.yaml")),
        listMemorySubdirsSummary(memoryDir, ["favorite", "lessons"]),
      ]);
      if (subdirsSummary) sections.push(subdirsSummary);
      if (favoriteWatermarkHint) sections.push(favoriteWatermarkHint);
      if (lessonReg) sections.push(`# lessons/REGISTRY.yaml\n${lessonReg}`);
      if (reflectPrompt) {
        sections.push(
          `<reflect_rules>\n${stripPromptCompletionSection(reflectPrompt.body)}\n</reflect_rules>`,
        );
      }
      const weeklyAnchorDay = step.weeklyAnchorDay ?? mostRecentSundayOnOrBefore(step.day) ?? step.day;
      sections.push(
        buildReflectContextBlock({
          scope: "weekly",
          targetDay: weeklyAnchorDay,
          changedPaths: step.reflectChangedPaths ?? [],
          dailyRefPaths: step.reflectDailyRefPaths ?? [],
          isHistoricalReplay: true,
          historicalDistanceNote: distanceNote ?? undefined,
        }),
      );
      if (step.isLiteWeekly) {
        const weekKey = isoWeekOf(weeklyAnchorDay);
        const weekGistPath = gistPathFor("week", weekKey);
        const dayGists: GistEntry[] = [];
        for (let offset = -6; offset <= 0; offset++) {
          const d = addCalendarDays(weeklyAnchorDay, offset);
          const rel = gistPathFor("day", d);
          const raw = await readOptional(path.join(memoryDir, rel));
          if (raw) {
            const body = stripFrontmatter(raw).trim();
            if (body) {
              dayGists.push({ span: "day", key: d, text: body });
            }
          }
        }
        let weekGistExists = false;
        try {
          await fs.access(path.join(memoryDir, weekGistPath));
          weekGistExists = true;
        } catch {
          weekGistExists = false;
        }
        if (dayGists.length > 0) {
          sections.push(
            buildLiteWeeklyGistSection({
              window: {
                weekKey,
                anchorSunday: weeklyAnchorDay,
                nextCursorDay: step.weeklyCursorDay ?? weeklyAnchorDay,
                dayGists,
                hasMoreWeeks: false,
                weekGistPath,
                weekGistExists,
              },
              stepDay: step.day,
              memoryIndex: this.deps.memoryIndex,
              changedPaths: step.reflectChangedPaths ?? [],
            }),
          );
        }
      }
      if (openMd) {
        const body = stripFrontmatter(openMd).trim();
        if (body) {
          sections.push(`# 现行 core/open.md（未完挂念与待观察问号）\n${tailSlice(body, 1500)}`);
        }
      }
      if (coreWatermark) {
        sections.push(coreWatermark);
      }
      if (step.radarBlock) {
        sections.push(step.radarBlock);
      }
    }

    sections.push(
      `# 交卷方式（必须调用工具，勿只输出纯文本 JSON）\n` +
        `完成本步卡片读写后，请调用：\n` +
        `memory_replay(action="next", step_id="${step.stepId}", summary="15字以内中文摘要")`,
    );

    const fullOutput = sections.join("\n\n");
    if (opts.outputToFile) {
      const taskFilePath = path.join(this.deps.dataDir, REPLAY_STEP_TMP_REL);
      await atomicWriteFile(this.deps.dataDir, taskFilePath, `${fullOutput}\n`);
      const pointerLines = [
        `status: step`,
        `step_id: ${step.stepId}`,
        `phase: ${step.phase}`,
        `day: ${step.day}（${weekday}）`,
        `progress: 第 ${Math.max(1, dayIdx)}/${Math.max(1, totalDays)} 天（计划已完成 ${plan?.completedDays.length ?? 0} 天，低量顺延 ${plan?.deferredDays.length ?? 0} 天）`,
        `task_file: ${taskFilePath}`,
        `task_chars: ${fullOutput.length}`,
      ];
      if ((step.phase === "wrapup" || step.phase === "lite_day") && step.partIndex && step.totalParts) {
        pointerLines.push(`${step.phase}_part: ${step.partIndex}/${step.totalParts}`);
      }
      if (opts.resumed) {
        pointerLines.push(`resumed: true`);
      }
      return {
        ok: true,
        output: pointerLines.join("\n"),
      };
    }

    return {
      ok: true,
      output: fullOutput,
    };
  }

  private loadStepEvents(step: McpReplayActiveStep): RawEventRow[] {
    if (
      typeof step.startEventSeq === "number" &&
      typeof step.endEventSeq === "number" &&
      Number.isFinite(step.startEventSeq) &&
      Number.isFinite(step.endEventSeq)
    ) {
      return this.deps.db
        .query(
          `SELECT id, seq, turn_id, status, role, kind, content, metadata, created_at
           FROM events
           WHERE ${ELIGIBLE_CHAT_WHERE}
             AND seq >= ?
             AND seq <= ?
           ORDER BY seq ASC`,
        )
        .all(step.startEventSeq, step.endEventSeq) as RawEventRow[];
    }
    if (!step.startEventId || !step.endEventId) return [];
    return this.deps.db
      .query(
        `SELECT id, seq, turn_id, status, role, kind, content, metadata, created_at
         FROM events
         WHERE ${ELIGIBLE_CHAT_WHERE}
           AND id >= ?
           AND id <= ?
         ORDER BY seq ASC`,
      )
      .all(step.startEventId, step.endEventId) as RawEventRow[];
  }

  private async advanceToNextStep(
    state: McpReplayState,
    byDay: Map<string, ReplayDayGroup>,
    allGroups: ReplayDayGroup[],
    opts: { protectCoreFiles: boolean; compactRules?: boolean; outputToFile?: boolean },
  ): Promise<McpReplayExecResult> {
    const plan = state.plan;
    if (!plan) {
      return { ok: true, output: "status: idle\n当前没有进行中的搬家计划。" };
    }

    while (true) {
      const doneSet = new Set([...plan.completedDays, ...plan.deferredDays]);
      const nextDay =
        state.currentDay && !doneSet.has(state.currentDay)
          ? state.currentDay
          : plan.targetDays.find((d) => !doneSet.has(d)) ?? null;

      if (!nextDay) {
        // 整个计划收尾：若全库已无剩余待整理日期且尚未建立周反思基准 commit，对齐到最新 HEAD 防回家首次周反思扫全库
        const remaining = this.computePendingDays(allGroups);
        if (remaining.length === 0) {
          const weeklyCursor = readReflectCursor(this.deps.db, "weekly");
          if (!weeklyCursor.last_commit) {
            const head = await getMemoryHeadCommit(this.deps.dataDir);
            const lastCompleted =
              plan.completedDays[plan.completedDays.length - 1] ??
              plan.targetDays[plan.targetDays.length - 1] ??
              localDay(this.deps.clock.now(), this.deps.clock.timeZone);
            if (head) {
              markReflectCursorCompleted(this.deps.db, "weekly", this.deps.clock.now(), {
                targetDay: lastCompleted,
                commitHash: head,
                committed: false,
              });
            }
          }
        }

        const finishedMsg = [
          `status: finished`,
          `已完成本轮搬家计划：共完成 ${plan.completedDays.length} 天（${plan.completedDays.join(", ") || "无"}），低量顺延 ${plan.deferredDays.length} 天（${plan.deferredDays.join(", ") || "无"}）。`,
          `累计完成步骤：${state.totalStepsCompleted} 步。`,
          `全库剩余待整理历史天数：${remaining.length} 天。`,
        ].join("\n");

        state.plan = null;
        state.activeStep = null;
        state.currentDay = null;
        state.bedtimeHousekeepingDoneDay = null;
        state.dayPartDone = 0;
        state.dayProcessedEvents = 0;
        state.dayTouchedPaths = [];
        this.saveState(state);
        await this.removeStepTaskFile();
        return { ok: true, output: finishedMsg };
      }

      const group = byDay.get(nextDay);
      if (!group) {
        plan.completedDays.push(nextDay);
        state.currentDay = null;
        state.dayPartDone = 0;
        state.dayProcessedEvents = 0;
        state.dayTouchedPaths = [];
        this.saveState(state);
        continue;
      }

      if (state.currentDay !== nextDay) {
        state.currentDay = nextDay;
        state.bedtimeHousekeepingDoneDay = null;
        state.dayPartDone = 0;
        state.dayProcessedEvents = 0;
        state.dayTouchedPaths = [];
      }

      const pendingRows = this.queryPendingEventsUpToSeq(group.lastSeq);
      const pendingChars = pendingRows.reduce((sum, r) => sum + effectiveEventChars(r.role, r.content), 0);
      const dayIdx = plan.targetDays.indexOf(nextDay);
      const hasMoreDaysInPlan = dayIdx >= 0 && dayIdx < plan.targetDays.length - 1;
      const allDayIdx = allGroups.findIndex((g) => g.day === nextDay);
      const nextGroupInDb =
        allDayIdx >= 0 && allDayIdx < allGroups.length - 1 ? allGroups[allDayIdx + 1]! : null;
      const canPullNextDayFromDb =
        !hasMoreDaysInPlan &&
        nextGroupInDb !== null &&
        (!plan.untilDay || nextGroupInDb.day <= plan.untilDay);
      const canDefer = hasMoreDaysInPlan || canPullNextDayFromDb;

      // 低量日攒批顺延逻辑：若批次末尾刚好是低量日且库中还有后续日（未受 until 截止限制），自动拉入下一日合并消化
      if (
        state.dayPartDone === 0 &&
        plan.minChars > 0 &&
        pendingRows.length > 0 &&
        pendingChars < plan.minChars &&
        canDefer &&
        !(await this.hasEpisodeCardsForDay(nextDay))
      ) {
        plan.deferredDays.push(nextDay);
        if (canPullNextDayFromDb && nextGroupInDb && !plan.targetDays.includes(nextGroupInDb.day)) {
          plan.targetDays.push(nextGroupInDb.day);
        }
        await this.syncReplayStateFile(nextDay, {
          deferredToNext: true,
          processedEvents: 0,
          touchedMemoryPaths: [],
          summary: `攒批顺延（累计 ${pendingChars} 字 < ${plan.minChars}）`,
        });
        state.currentDay = null;
        state.dayPartDone = 0;
        state.dayProcessedEvents = 0;
        state.dayTouchedPaths = [];
        this.saveState(state);
        continue;
      }

      const baseCommit = await getMemoryHeadCommit(this.deps.dataDir);
      const useLiteToday = isLiteModeForDay(plan, nextDay);

      if (pendingRows.length > 0) {
        const stepSeq = state.nextStepSeq++;
        const chunks = splitRowsIntoTurnChunks(pendingRows, plan.maxChars);
        const batch = chunks[0]!;
        const partIndex = state.dayPartDone + 1;
        const totalParts = state.dayPartDone + chunks.length;
        const batchChars = batch.reduce((sum, r) => sum + effectiveEventChars(r.role, r.content), 0);
        const phase: McpReplayPhase = useLiteToday ? "lite_day" : "wrapup";
        state.activeStep = {
          stepId: `${nextDay}:${phase}:${partIndex}#${stepSeq}`,
          day: nextDay,
          phase,
          bedtimeAtMs: group.bedtimeAtMs,
          startedAtMs: this.deps.clock.now(),
          baseCommit,
          touchedPaths: [],
          partIndex,
          totalParts,
          startEventId: batch[0]!.id,
          startEventSeq: batch[0]!.seq,
          endEventId: batch[batch.length - 1]!.id,
          endEventSeq: batch[batch.length - 1]!.seq,
          endEventCreatedAt: batch[batch.length - 1]!.created_at,
          eventCount: batch.length,
          charCount: batchChars,
          dayLastEventId: group.lastEventId,
          dayLastEventCreatedAt: group.lastCreatedAt,
        };
        this.saveState(state);
        return this.renderActiveStep(state, {
          protectCoreFiles: opts.protectCoreFiles,
          resumed: false,
          compactRules: opts.compactRules,
          outputToFile: opts.outputToFile ?? Boolean(plan.outputToFile),
        });
      }

      // 该日所有对话已 wrapup 完毕，完整模式下拆两步日结（按需 bedtime 反思/看板核实 -> 独立纯净 gist 轮）
      const bedtimeDate = this.deps.events.getBedtimeNightDate();
      if (!useLiteToday && (bedtimeDate === null || nextDay > bedtimeDate)) {
        if (state.bedtimeHousekeepingDoneDay !== nextDay) {
          const dayDir = episodeDirForDay(nextDay);
          const todaySafePaths = this.deps.memoryIndex
            .listAllRows()
            .filter(
              (r) =>
                r.kind !== "reflection" &&
                r.space !== "sensitive" &&
                !r.path.startsWith("gists/") &&
                !r.path.startsWith("reflections/") &&
                (state.dayTouchedPaths.includes(r.path) || r.path.startsWith(`${dayDir}/`)),
            )
            .map((r) => r.path);

          const radarRes = await this.runSafeReplayRadar({
            scope: "bedtime",
            targetDay: nextDay,
            bedtimeAtMs: group.bedtimeAtMs,
            newCardPaths: todaySafePaths,
            includeOpenBoardInBlock: false,
          });

          let includeDailyReflect = false;
          let reflectChangedPaths: string[] | undefined;
          let reflectDailyRefPaths: string[] | undefined;
          const dailyReflectSetting = plan.dailyReflect;
          if (dailyReflectSetting !== false) {
            if (this.deps.decisionClient) {
              const gate = await evaluateReflectGate(
                {
                  db: this.deps.db,
                  dataDir: this.deps.dataDir,
                  clock: new VirtualClock(
                    group.bedtimeAtMs,
                    this.deps.getConfig().timezone || this.deps.clock.timeZone,
                  ),
                  decisionClient: this.deps.decisionClient,
                },
                {
                  scope: "daily",
                  targetDay: nextDay,
                  radarHint: radarRes?.reflectGateHint ?? null,
                },
              );
              if (gate.shouldReflect) {
                const safeChanged = gate.changedPaths.filter((p) => !p.startsWith("sensitive/"));
                if (safeChanged.length > 0) {
                  includeDailyReflect = true;
                  reflectChangedPaths = safeChanged;
                  reflectDailyRefPaths = gate.dailyRefPaths;
                }
              }
            } else if (dailyReflectSetting === true) {
              // 无决策模型但显式开启 daily_reflect=true 时，按 Git 实质变更硬闸放行
              const dailyCursor = readReflectCursor(this.deps.db, "daily");
              if (dailyCursor.last_day !== nextDay) {
                const allChanged = await listChangedMemoryPathsSince(
                  this.deps.dataDir,
                  dailyCursor.last_commit ?? null,
                );
                const safeChanged = allChanged.filter(
                  (p) => isSubstantiveReflectPath(p) && !p.startsWith("sensitive/"),
                );
                if (safeChanged.length > 0) {
                  includeDailyReflect = true;
                  reflectChangedPaths = safeChanged;
                  reflectDailyRefPaths = allChanged.filter(isReflectionCardPath);
                }
              }
            }
          }

          const needsBedtimeHousekeeping =
            includeDailyReflect || (radarRes !== null && radarRes.findings.length > 0);

          if (needsBedtimeHousekeeping) {
            const radarBlock =
              radarRes && radarRes.findings.length > 0
                ? includeDailyReflect
                  ? renderMemoryRadarBlock(radarRes.findings, {
                      scope: "bedtime",
                      includeOpenBoard: true,
                      maxItems: mergeRadarConfig(this.deps.getConfig().radar).maxFindingsDaily,
                    })
                  : radarRes.renderedBlock
                : null;

            const stepSeq = state.nextStepSeq++;
            state.activeStep = {
              stepId: `${nextDay}:bedtime:1#${stepSeq}`,
              day: nextDay,
              phase: "bedtime",
              bedtimeAtMs: group.bedtimeAtMs,
              startedAtMs: this.deps.clock.now(),
              baseCommit,
              touchedPaths: [],
              dayLastEventId: group.lastEventId,
              dayLastEventCreatedAt: group.lastCreatedAt,
              ...(includeDailyReflect ? { includeDailyReflect: true } : {}),
              ...(radarBlock ? { radarBlock } : {}),
              ...(reflectChangedPaths ? { reflectChangedPaths } : {}),
              ...(reflectDailyRefPaths ? { reflectDailyRefPaths } : {}),
            };
            this.saveState(state);
            return this.renderActiveStep(state, {
              protectCoreFiles: opts.protectCoreFiles,
              resumed: false,
              compactRules: opts.compactRules,
              outputToFile: opts.outputToFile ?? Boolean(plan.outputToFile),
            });
          }

          state.bedtimeHousekeepingDoneDay = nextDay;
        }

        // 步骤 2（必跑）：独立纯净时间梗概轮（phase: gist）
        const stepSeq = state.nextStepSeq++;
        state.activeStep = {
          stepId: `${nextDay}:gist:1#${stepSeq}`,
          day: nextDay,
          phase: "gist",
          bedtimeAtMs: group.bedtimeAtMs,
          startedAtMs: this.deps.clock.now(),
          baseCommit,
          touchedPaths: [],
          dayLastEventId: group.lastEventId,
          dayLastEventCreatedAt: group.lastCreatedAt,
        };
        this.saveState(state);
        return this.renderActiveStep(state, {
          protectCoreFiles: opts.protectCoreFiles,
          resumed: false,
          compactRules: opts.compactRules,
          outputToFile: opts.outputToFile ?? Boolean(plan.outputToFile),
        });
      }

      // 当日日结已结算，检查是否应触发周反思（精简模式免 gate/雷达跨空白周精准扫描日梗概；完整模式走 Git 实质变更硬闸 + 只读雷达）
      const tz = this.deps.getConfig().timezone || this.deps.clock.timeZone;
      const weeklyCursor = readReflectCursor(this.deps.db, "weekly");
      if (weeklyCursor.last_day !== nextDay && isWeeklyReflectDue(this.deps.db, nextDay, tz)) {
        const allChanged = await listChangedMemoryPathsSince(
          this.deps.dataDir,
          weeklyCursor.last_commit ?? null,
        );
        const substantive = allChanged.filter(
          (p) => isSubstantiveReflectPath(p) && !p.startsWith("sensitive/"),
        );
        const dailyRefs = allChanged.filter(isReflectionCardPath);
        const lastSunday = mostRecentSundayOnOrBefore(nextDay) ?? nextDay;
        const liteWindow = useLiteToday
          ? await findPendingLiteWeeklyWindow(
              path.join(this.deps.dataDir, "memory"),
              nextDay,
              weeklyCursor.last_day ?? null,
            )
          : null;

        if (substantive.length > 0 || (useLiteToday && liteWindow !== null)) {
          const weeklyAnchorDay = liteWindow?.anchorSunday ?? lastSunday;
          const weeklyCursorDay = liteWindow?.nextCursorDay ?? lastSunday;
          const weeklyRadar = useLiteToday
            ? null
            : await this.runSafeReplayRadar({
                scope: "weekly",
                targetDay: nextDay,
                bedtimeAtMs: group.bedtimeAtMs,
                newCardPaths: substantive,
                includeOpenBoardInBlock: true,
              });
          const stepSeq = state.nextStepSeq++;
          state.activeStep = {
            stepId: `${nextDay}:reflect_weekly:1#${stepSeq}`,
            day: nextDay,
            phase: "reflect_weekly",
            bedtimeAtMs: group.bedtimeAtMs,
            startedAtMs: this.deps.clock.now(),
            baseCommit,
            touchedPaths: [],
            ...(useLiteToday ? { isLiteWeekly: true } : {}),
            weeklyAnchorDay,
            weeklyCursorDay,
            reflectChangedPaths: substantive,
            reflectDailyRefPaths: dailyRefs,
            ...(weeklyRadar?.renderedBlock ? { radarBlock: weeklyRadar.renderedBlock } : {}),
          };
          this.saveState(state);
          return this.renderActiveStep(state, {
            protectCoreFiles: opts.protectCoreFiles,
            resumed: false,
            compactRules: opts.compactRules,
            outputToFile: opts.outputToFile ?? Boolean(plan.outputToFile),
          });
        }
        markReflectCursorCompleted(this.deps.db, "weekly", this.deps.clock.now(), {
          targetDay: lastSunday,
          commitHash: baseCommit ?? null,
          committed: false,
        });
      }

      // 该日所有阶段已完成，切入下一天
      plan.completedDays.push(nextDay);
      state.currentDay = null;
      state.dayPartDone = 0;
      state.dayProcessedEvents = 0;
      state.dayTouchedPaths = [];
      this.saveState(state);
    }
  }

  private async settleActiveStep(
    state: McpReplayState,
    summaryInput: unknown,
  ): Promise<void> {
    const step = state.activeStep!;
    const memoryDir = path.join(this.deps.dataDir, "memory");
    const uniquePaths = Array.from(new Set(step.touchedPaths.map((t) => t.path)));
    const existingPaths: string[] = [];
    for (const rel of uniquePaths) {
      try {
        await fs.access(path.join(memoryDir, rel));
        existingPaths.push(rel);
      } catch {
        // 忽略不存在的路径
      }
    }

    const safeSummary =
      sanitizeCommitPart(summaryInput, 60) ||
      (existingPaths.length > 0 ? `update ${existingPaths.slice(0, 3).join(", ")}` : "无新增记忆");

    const commitTag =
      step.phase === "reflect_weekly"
        ? `import-reflect-${step.day}`
        : step.phase === "lite_day"
          ? `import-lite-${step.day}`
          : step.phase === "gist"
            ? `import-gist-${step.day}`
            : step.phase === "bedtime" && step.includeDailyReflect
              ? `import-bedtime+reflect-${step.day}`
              : step.phase === "bedtime"
                ? `import-bedtime-${step.day}`
                : `import-${step.day}`;
    const committed =
      existingPaths.length > 0
        ? await commitMemoryPaths(
            this.deps.dataDir,
            existingPaths,
            `memory(${commitTag}): ${safeSummary}`,
          )
        : false;

    for (const p of existingPaths) {
      if (!state.dayTouchedPaths.includes(p)) {
        state.dayTouchedPaths.push(p);
      }
    }

    if (step.phase === "wrapup") {
      if (step.endEventId) {
        this.deps.events.setCursor("daily_wrapup", step.endEventId);
      }
      state.dayPartDone += 1;
      state.dayProcessedEvents += step.eventCount ?? 0;
    } else if (step.phase === "lite_day") {
      if (step.endEventId) {
        this.deps.events.setCursor("daily_wrapup", step.endEventId);
      }
      state.dayPartDone += 1;
      state.dayProcessedEvents += step.eventCount ?? 0;
      const isFinalPart = !step.totalParts || (step.partIndex ?? 1) >= step.totalParts;
      if (isFinalPart) {
        const lastId =
          step.dayLastEventId ?? this.deps.events.getCursor("daily_wrapup") ?? "";
        const lastRunAt = Math.max(step.dayLastEventCreatedAt ?? 0, this.deps.clock.now());
        this.deps.events.setCursor("bedtime", lastId, {
          last_gist_date: step.day,
          last_run_at: lastRunAt,
        });
        const headCommit = await getMemoryHeadCommit(this.deps.dataDir);
        markReflectCursorCompleted(this.deps.db, "daily", this.deps.clock.now(), {
          targetDay: step.day,
          commitHash: headCommit,
          committed,
        });
        await this.syncReplayStateFile(step.day, {
          processedEvents: state.dayProcessedEvents,
          touchedMemoryPaths: state.dayTouchedPaths,
          summary: safeSummary,
        });
      }
    } else if (step.phase === "bedtime") {
      state.bedtimeHousekeepingDoneDay = step.day;
      if (step.includeDailyReflect) {
        const headCommit = await getMemoryHeadCommit(this.deps.dataDir);
        markReflectCursorCompleted(this.deps.db, "daily", this.deps.clock.now(), {
          targetDay: step.day,
          commitHash: headCommit,
          committed,
        });
      }
    } else if (step.phase === "gist") {
      const lastId =
        step.dayLastEventId ?? this.deps.events.getCursor("daily_wrapup") ?? "";
      // 此处刻意取 max(..., clock.now()) 而非历史虚拟时间：
      // 回家后内部 bedtime 通过 Math.min(getBedtimeLastRunAt, localDateStartMs(today)) 扫描今日新卡，
      // 若落历史时间戳会导致回家首晚把数月前的搬家卡全部误捞进今日摘要与体检雷达。
      const lastRunAt = Math.max(step.dayLastEventCreatedAt ?? 0, this.deps.clock.now());
      this.deps.events.setCursor("bedtime", lastId, {
        last_gist_date: step.day,
        last_run_at: lastRunAt,
      });
      const dailyCursor = readReflectCursor(this.deps.db, "daily");
      if (dailyCursor.last_day !== step.day) {
        const headCommit = await getMemoryHeadCommit(this.deps.dataDir);
        markReflectCursorCompleted(this.deps.db, "daily", this.deps.clock.now(), {
          targetDay: step.day,
          commitHash: headCommit,
          committed,
        });
      }
      await this.syncReplayStateFile(step.day, {
        processedEvents: state.dayProcessedEvents,
        touchedMemoryPaths: state.dayTouchedPaths,
        summary: safeSummary,
      });
    } else if (step.phase === "reflect_weekly") {
      const headCommit = await getMemoryHeadCommit(this.deps.dataDir);
      const resolvedWeeklyCursorDay =
        step.weeklyCursorDay ?? mostRecentSundayOnOrBefore(step.day) ?? step.day;
      markReflectCursorCompleted(this.deps.db, "weekly", this.deps.clock.now(), {
        targetDay: resolvedWeeklyCursorDay,
        commitHash: headCommit,
        committed,
      });
      await this.syncReplayStateFile(step.day, {
        processedEvents: state.dayProcessedEvents,
        touchedMemoryPaths: state.dayTouchedPaths,
      });
    }

    state.activeStep = null;
    state.totalStepsCompleted += 1;
    this.saveState(state);
  }

  /** 执行 memory_replay 工具调用（status / start / next / abort） */
  async execute(
    args: Record<string, unknown>,
    opts: { protectCoreFiles: boolean },
  ): Promise<McpReplayExecResult> {
    const action = typeof args.action === "string" ? args.action.trim() : "";
    if (
      action !== "status" &&
      action !== "start" &&
      action !== "next" &&
      action !== "abort"
    ) {
      return {
        ok: false,
        output: `memory_replay 缺少或无效的 action（须为 status | start | next | abort），收到: ${String(args.action ?? "")}`,
      };
    }

    if (action === "status") {
      const { allEvents, groups } = this.buildLogicalDays();
      const pendingDays = this.computePendingDays(groups);
      const state = this.loadState();
      const wrapupCursor = this.deps.events.getCursor("daily_wrapup") ?? "";
      const remainingEvents = allEvents.filter((e) => e.id > wrapupCursor);
      const remainingChars = remainingEvents.reduce((s, e) => s + effectiveEventChars(e.role, e.content), 0);
      const bedtimeDate = this.deps.events.getBedtimeNightDate();
      const firstDay = groups[0]?.day ?? "无";
      const lastDay = groups[groups.length - 1]?.day ?? "无";

      const lines = [
        `status: ${state.activeStep ? "in_step" : state.plan ? "planned" : "idle"}`,
        `已导入对话总计：${allEvents.length} 条（${groups.length} 个逻辑日，范围 ${firstDay} .. ${lastDay}）`,
        `已日结至：${bedtimeDate ?? "尚未开始"} | daily_wrapup 游标：${wrapupCursor || "空"}`,
        `剩余待整理：${pendingDays.length} 天 / ${remainingEvents.length} 条消息（约 ${remainingChars} 字）`,
      ];
      if (pendingDays.length > 0) {
        lines.push(`待整理首尾日：${pendingDays[0]!.day} .. ${pendingDays[pendingDays.length - 1]!.day}`);
      }
      if (state.plan) {
        lines.push(
          `当前计划：目标 ${state.plan.targetDays.length} 天（已完成 ${state.plan.completedDays.length} 天，低量顺延 ${state.plan.deferredDays.length} 天）`,
        );
      }
      if (state.activeStep) {
        lines.push(
          `当前在途步骤：step_id=${state.activeStep.stepId} | day=${state.activeStep.day} | phase=${state.activeStep.phase} | 已写入 ${state.activeStep.touchedPaths.length} 个文件`,
        );
      }
      return { ok: true, output: lines.join("\n") };
    }

    // 所有写状态操作（start / next / abort）整体进入单层 gitMutex，与 memory_write/edit 严格串行，杜绝并发重复结算与重入死锁
    return this.deps.gitMutex.runExclusive(async () => {
      const { groups, byDay } = this.buildLogicalDays();
      const pendingDays = this.computePendingDays(groups);
      const state = this.loadState();

      if (action === "abort") {
        const doRollback = args.rollback === true;
        const cancelPlan = args.cancel_plan !== false;
        if (!state.activeStep && !state.plan) {
          return { ok: true, output: "status: idle\n当前没有在途步骤或搬家计划可中止。" };
        }

        const abortedStep = state.activeStep;
        let rollbackNote = "";
        if (abortedStep && doRollback && abortedStep.touchedPaths.length > 0) {
          const rb = await rollbackMemoryTouchedPaths(
            this.deps.dataDir,
            abortedStep.touchedPaths,
            abortedStep.baseCommit,
          );
          await this.deps.memoryIndex.reindexAll();
          const parts: string[] = [];
          if (rb.deleted.length > 0) parts.push(`删除新建 ${rb.deleted.length} 个`);
          if (rb.restored.length > 0) parts.push(`还原旧卡 ${rb.restored.length} 个`);
          rollbackNote = `\n回滚结果：${parts.join("，") || "无文件变更"}，并已同步重建索引。`;
          if (rb.skipped.length > 0) {
            rollbackNote += `\n[警告] 以下旧文件因仓库尚无基准提交（baseCommit 为空）无法自动还原，请手动核对：${rb.skipped.join(", ")}`;
          }
        }

        state.activeStep = null;
        if (cancelPlan) {
          state.plan = null;
          state.currentDay = null;
          state.bedtimeHousekeepingDoneDay = null;
          state.dayPartDone = 0;
          state.dayProcessedEvents = 0;
          state.dayTouchedPaths = [];
        }
        this.saveState(state);
        await this.removeStepTaskFile();

        return {
          ok: true,
          output:
            `status: aborted\n` +
            `已中止当前步骤（${abortedStep ? `${abortedStep.stepId} / ${abortedStep.day}` : "无"}），所有未结算游标保持不变。` +
            rollbackNote +
            (cancelPlan
              ? "\n已清除当前计划；下次可通过 action=\"start\" 重新开启。"
              : "\n当前计划仍保留，可调用 action=\"next\" 重试本步。"),
        };
      }

      if (action === "start") {
        // 防跳步保护：若仍有未提交的在途步骤，直接原样续接，绝不重置或跳过
        if (state.activeStep) {
          const resumedOutputToFile =
            typeof args.output_to_file === "boolean"
              ? args.output_to_file
              : Boolean(state.plan?.outputToFile);
          if (typeof args.output_to_file === "boolean" && state.plan) {
            state.plan.outputToFile = args.output_to_file;
            this.saveState(state);
          }
          return this.renderActiveStep(state, {
            protectCoreFiles: opts.protectCoreFiles,
            resumed: true,
            outputToFile: resumedOutputToFile,
          });
        }

        if (pendingDays.length === 0) {
          return {
            ok: true,
            output: `status: finished\n当前没有剩余待整理的历史日期（已导入 ${groups.length} 个逻辑日均已结算）。`,
          };
        }

        const maxChars = clampInt(args.max_chars, MIN_MAX_CHARS, MAX_MAX_CHARS, DEFAULT_MAX_CHARS);
        const minChars = clampInt(args.min_chars, 0, MAX_MIN_CHARS, DEFAULT_MIN_CHARS);
        const rawMode = typeof args.mode === "string" ? args.mode.trim().toLowerCase() : "full";
        if (rawMode !== "full" && rawMode !== "lite" && rawMode !== "auto") {
          return {
            ok: false,
            output: `mode 须为 full | lite | auto，收到: ${String(args.mode ?? "")}`,
          };
        }
        const mode: McpReplayMode = rawMode;
        const cfg = this.deps.getConfig();
        const tz = cfg.timezone || this.deps.clock.timeZone;
        const fadeDays = cfg.recall?.episodeFadeDays ?? 90;
        const liteCutoffDay =
          mode === "auto" ? addCalendarDays(localDay(this.deps.clock.now(), tz), -fadeDays) : null;
        const compactRules = args.compact_rules === true;
        const outputToFile = args.output_to_file === true;
        const dailyReflect = typeof args.daily_reflect === "boolean" ? args.daily_reflect : undefined;
        const runAll = args.all === true;
        const untilRaw = typeof args.until === "string" ? args.until.trim() : "";
        if (untilRaw && !/^\d{4}-\d{2}-\d{2}$/.test(untilRaw)) {
          return { ok: false, output: `until 格式须为 YYYY-MM-DD，收到: ${untilRaw}` };
        }

        let selected = pendingDays;
        if (untilRaw) {
          selected = selected.filter((g) => g.day <= untilRaw);
        } else if (!runAll) {
          const daysCount = clampInt(args.days, 1, MAX_DAYS_PER_PLAN, 1);
          selected = selected.slice(0, daysCount);
        }

        if (selected.length === 0) {
          return {
            ok: true,
            output: `status: finished\n在指定条件（until=${untilRaw || "无"}）下没有待整理的日期。`,
          };
        }

        state.plan = {
          targetDays: selected.map((g) => g.day),
          completedDays: [],
          deferredDays: [],
          maxChars,
          minChars,
          mode,
          ...(liteCutoffDay ? { liteCutoffDay } : {}),
          compactRules,
          outputToFile,
          ...(dailyReflect !== undefined ? { dailyReflect } : {}),
          untilDay: untilRaw || null,
          createdAtMs: this.deps.clock.now(),
        };
        state.currentDay = null;
        state.dayPartDone = 0;
        state.dayProcessedEvents = 0;
        state.dayTouchedPaths = [];
        this.saveState(state);

        // start 首步始终下发完整规则，后续 next 按 compact_rules 生效
        return this.advanceToNextStep(state, byDay, groups, {
          protectCoreFiles: opts.protectCoreFiles,
          compactRules: false,
          outputToFile,
        });
      }

      // action === "next"
      const nextCompactRules =
        typeof args.compact_rules === "boolean"
          ? args.compact_rules
          : Boolean(state.plan?.compactRules);
      const nextOutputToFile =
        typeof args.output_to_file === "boolean"
          ? args.output_to_file
          : Boolean(state.plan?.outputToFile);
      if (typeof args.output_to_file === "boolean" && state.plan) {
        state.plan.outputToFile = args.output_to_file;
      }

      if (state.activeStep) {
        const providedStepId = typeof args.step_id === "string" ? args.step_id.trim() : "";
        if (!providedStepId || providedStepId !== state.activeStep.stepId) {
          // 新窗口或未携带匹配 step_id 时绝不跳过当前步，且强制下发完整规则
          return this.renderActiveStep(state, {
            protectCoreFiles: opts.protectCoreFiles,
            resumed: true,
            compactRules: false,
            outputToFile: nextOutputToFile,
          });
        }

        await this.settleActiveStep(state, args.summary);
        return this.advanceToNextStep(state, byDay, groups, {
          protectCoreFiles: opts.protectCoreFiles,
          compactRules: nextCompactRules,
          outputToFile: nextOutputToFile,
        });
      }

      if (state.plan) {
        return this.advanceToNextStep(state, byDay, groups, {
          protectCoreFiles: opts.protectCoreFiles,
          compactRules: nextCompactRules,
          outputToFile: nextOutputToFile,
        });
      }

      return {
        ok: true,
        output:
          `status: idle\n当前没有进行中的搬家步骤或计划（全库尚余 ${pendingDays.length} 天待整理）。` +
          (pendingDays.length > 0
            ? `\n请先调用 memory_replay(action="start", days=3) 开启任务。`
            : ""),
      };
    });
  }
}
