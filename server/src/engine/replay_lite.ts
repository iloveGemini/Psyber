import fs from "node:fs/promises";
import path from "node:path";
import type { Clock } from "../core/clock.ts";
import { addCalendarDays, localDay, weekdayOfDay } from "../core/clock.ts";
import { mergeRadarConfig, type PsyberConfig } from "../core/config.ts";
import { commitMemoryPaths } from "../core/git.ts";
import { noopLogger, sanitizeLogError, type RuntimeLogger } from "../core/logger.ts";
import { readPrompt, stripFrontmatter } from "../core/prompts.ts";
import {
  ThinkingBlockAccumulator,
  type ChatMessage,
  type ChatModelClient,
  type ChatStopReason,
  type ChatToolCall,
} from "../llm/client.ts";
import { resolveEffectiveThinkingLevel } from "../llm/router.ts";
import {
  GIST_HARD_MAX_CHARS,
  buildHistoricalGistContinuity,
  computePendingHigherGists,
  gistPathFor,
  isoWeekEnd,
  isoWeekOf,
  scanGistFiles,
  type GistEntry,
  type PendingHigherGist,
} from "../memory/gist.ts";
import type { MemoryIndex } from "../memory/index.ts";
import { computeFavoriteWatermarkHint, listMemorySubdirsSummary } from "../memory/radar.ts";
import {
  GIST_PATH_RE,
  isAllowedWritePath,
  normalizeRelPath,
  type MemoryTools,
} from "../memory/tools.ts";
import { MEMORY_5_TOOL_DEFINITIONS } from "../tools/core_tools.ts";
import { computeGistTranscriptBudgetChars } from "./gist_pass.ts";
import { mostRecentSundayOnOrBefore } from "./reflect.ts";

const MAX_LITE_DAY_STEPS = 16;
const DEFAULT_LITE_RETRY_DELAYS_MS = [3_000, 10_000, 25_000];

export interface PendingLiteWeeklyWindow {
  weekKey: string;
  anchorSunday: string;
  /** 本周反思结算后应写入 reflect_weekly.last_day 的游标值（若更早还有待补周则停在本周周日，否则推进到 lastSunday） */
  nextCursorDay: string;
  dayGists: GistEntry[];
  hasMoreWeeks: boolean;
  weekGistPath: string;
  weekGistExists: boolean;
}

export interface LiteReplayDayDeps {
  dataDir: string;
  promptsDir: string;
  clock: Clock;
  memoryIndex: MemoryIndex;
  memoryTools: MemoryTools;
  chatModel: ChatModelClient;
  getConfig?: () => PsyberConfig;
  retryDelaysMs?: number[];
  logger?: RuntimeLogger;
}

export interface LiteReplayDayOutcome {
  ok: boolean;
  deferred?: boolean;
  touchedMemoryPaths: string[];
  committed: boolean;
  summary: string;
  error?: string;
}

async function readOptional(absPath: string): Promise<string | null> {
  try {
    const t = await fs.readFile(absPath, "utf8");
    return t.trim() ? t.trim() : null;
  } catch {
    return null;
  }
}

function tailSlice(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `…（前文略）\n${chars.slice(chars.length - maxChars).join("")}`;
}

function isTransientError(code: string, message: string, retryable?: boolean): boolean {
  if (code === "CONTEXT_OVERFLOW" || code === "AUTH_EXPIRED") return false;
  if (/usage limit|quota|insufficient_quota|billing|payment required|credit balance/i.test(message)) {
    return false;
  }
  if (code === "RATE_LIMITED") return true;
  return retryable !== false;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseOptionalSummary(text: string, touched: string[]): string {
  const trimmed = text.trim();
  const lastBrace = trimmed.lastIndexOf("{");
  if (lastBrace !== -1) {
    try {
      const parsed = JSON.parse(trimmed.slice(lastBrace)) as { summary?: unknown };
      if (typeof parsed.summary === "string" && parsed.summary.trim()) {
        return parsed.summary.trim().slice(0, 60);
      }
    } catch {
      // 回落正则
    }
  }
  const match = /\{[\s\S]*?"summary"\s*:\s*"([^"]+)"[\s\S]*?\}/.exec(text);
  if (match && match[1].trim()) {
    return match[1].trim().slice(0, 60);
  }
  return touched.length > 0 ? `lite ${touched.slice(0, 3).join(", ")}` : "无新增记忆";
}

/** 计算历史搬家日期与当前现实日期的相对距离文案（绝不剧透现实今天内容） */
export function formatHistoricalDistanceNote(targetDay: string, nowDay: string): string | null {
  const m1 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(targetDay);
  const m2 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(nowDay);
  if (!m1 || !m2) return null;
  const t1 = Date.UTC(Number(m1[1]), Number(m1[2]) - 1, Number(m1[3]), 12, 0, 0);
  const t2 = Date.UTC(Number(m2[1]), Number(m2[2]) - 1, Number(m2[3]), 12, 0, 0);
  const diffDays = Math.round((t2 - t1) / 86_400_000);
  if (diffDays <= 0) return null;
  if (diffDays < 14) return `距今 ${diffDays} 天前`;
  if (diffDays < 45) return `距今约 ${Math.round(diffDays / 7)} 周前（${diffDays} 天前）`;
  if (diffDays < 365) {
    const months = (diffDays / 30).toFixed(1).replace(/\.0$/, "");
    return `距今约 ${months} 个月前（${diffDays} 天前）`;
  }
  const years = (diffDays / 365).toFixed(1).replace(/\.0$/, "");
  return `距今约 ${years} 年前（${diffDays} 天前）`;
}

export function buildHistoricalContextLine(targetDay: string, distanceNote: string | null): string | null {
  if (!distanceNote) return null;
  return `historical_context: 正在搬家回溯历史记录，当前处理的这一天是 ${targetDay}（${distanceNote}）。请据此校准筛选阈值：过期的临时琐事不必写进 core/state.md，优先保留真正经得起时间沉淀的人、事、偏好与转折；严禁剧透或引用现实今天之后的任何事情。`;
}

/**
 * 精简搬家日结（lite_day）写入路径守卫：
 * - 允许写 gists/、threads/、entities/、favorite/、sensitive/、core/dates.md、core/glossary.md；
 * - 禁止写 episodes/（精简模式跳过情景切片）与 core/self|user|boundaries|mirror|open|state.md（留给周反思或实时态）。
 */
export function checkLiteReplayWritePath(
  rawPath: string,
): { ok: true; rel: string } | { ok: false; reason: string } {
  const norm = normalizeRelPath(rawPath);
  if (!norm.ok || !norm.rel) {
    return { ok: false, reason: norm.ok ? "path 不能为空" : norm.error };
  }
  const rel = norm.rel;
  const lower = rel.toLowerCase();
  if (lower.startsWith("episodes/")) {
    return {
      ok: false,
      reason:
        "精简搬家模式跳过 episodes/ 情景切片（原文已入库，日后可查 chat_history），请直接写日梗概 gists/days/ 或长期专卡 threads/、entities/、favorite/、sensitive/。",
    };
  }
  if (!isAllowedWritePath(rel)) {
    return { ok: false, reason: `路径 ${rel} 不在允许写入的记忆目录内` };
  }
  if (
    GIST_PATH_RE.test(rel) ||
    lower.startsWith("threads/") ||
    lower.startsWith("entities/") ||
    lower.startsWith("favorite/") ||
    lower.startsWith("sensitive/") ||
    lower === "core/dates.md" ||
    lower === "core/glossary.md"
  ) {
    return { ok: true, rel };
  }
  return {
    ok: false,
    reason: `精简搬家日结仅允许写入 gists/、threads/、entities/、favorite/、sensitive/、core/dates.md 与 core/glossary.md（长期反思与核心画像沉淀留给周反思），已拦截 ${rel}。`,
  };
}

/**
 * 构建精简搬家日结（lite_day）完整规则（共用 prompts/_memory-schema.md 底座 + 双任务第一人称清单）：
 * - 避免直接塞入纯净 prompts/gist.md 导致模型误以为本轮只能写 gists/ 或只能用 read/write/edit；
 * - 严格遵循 prompts/README.md 铁律：只给事实、规范与授权，不给文风与范文。
 */
export async function buildLiteDayRules(
  promptsDir: string,
  opts?: { mcpToolNames?: boolean },
): Promise<string> {
  const schemaPrompt = await readPrompt(promptsDir, "_memory-schema.md");
  const toolList = opts?.mcpToolNames
    ? "`memory_glob` / `memory_grep` / `memory_read` / `memory_search` / `memory_write` / `memory_edit`"
    : "`glob` / `grep` / `read` / `write` / `edit`";

  const liteRules = [
    "# 精简搬家日结规则（写日梗概 + 顺手快捞长期资产）",
    "",
    "现在是你独自回溯整理过往对话的时候，没有别人在场，不写任何对外回复的话。写进卡片的内容请用第一人称「我」记录。",
    `本步开放完整记忆工具（${toolList}），先按需查已有档案防重复建卡，再并行完成下面两件事：**跳过 \`episodes/\` 情景切片**（原文已完整入库，以后需要回溯细节随时可用 \`chat_history\` 检索），也**不要把早已过期的临时状态写进 \`core/state.md\`**。`,
    "",
    "## 任务一：顺手快捞适合长期（三个月以上）留存的内容（自主判断，按需落盘）",
    "- 结合下方「记忆系统怎么运行」与 `threads/REGISTRY.yaml`、`entities/REGISTRY.yaml`、现存子目录及 `<continuity>`，自主判断本段历史对话里有哪些值得长期留档的内容（同一份内容存一份、用 `[[短标题]]` 串起来，避免重复）：",
    "  - **长期线索与专题（`threads/<space>/<topic>.md`）**：跨天持续的脉络，或三个月后仍值得单独查到的独立专题/作品/项目/清单（对照并按需更新 `threads/REGISTRY.yaml` 的 `space` 与 `card_style`；零碎但长期有用的个人偏好/心愿可直接入 `threads/lists/`）。",
    "  - **实体档案（`entities/<category>/<slug>.md`）**：长期存在的人物、宠物、地点、机构或项目稳定画像与关键节点（同步维护 `entities/REGISTRY.yaml`）。",
    "  - **收藏内容（`favorite/[<子目录>/]YYYY-MM-DD-<slug>.md`）**：值得日后原样重读的高光原话、片段或定格瞬间（附件记 `[照片](media/<hash>)`）。",
    "  - **高敏私密区（`sensitive/[<子目录>/]<slug>.md`）**：亲密互动与习惯、创伤脆弱经历、身心健康病史、敏感家庭或财务隐痛单独立卡（frontmatter **必填** `when_to_recall`），日梗概里严格留白。",
    "  - **重要日子（`core/dates.md`）**：固定周期的生日、纪念日、忌日或重大里程碑，格式 `- [MM-DD | celebrate|gentle] 标题` 或 `- [YYYY-MM-DD | milestone|deadline] 标题`。",
    "  - **专属暗语（`core/glossary.md`）**：处出来的专属暗语、外号、内部梗或固定小仪式，每条一行写清 `暗语 = 意思`。",
    "- 拿不准是不是已经建过档时，先用 `glob` / `grep` / `read` 核对再写或 `edit` 追加；如果本段只是平淡过往、没有需要长期留存的内容，直接完成任务二即可。",
    "",
    "## 任务二：必写当日时间梗概（以及已过完待写的周/月梗概）",
    "- **第一人称连贯自然段**：给以后的你找方向用——不用标题、加粗小标题或列表符号，不挂 `[[短标题]]`，高敏细节严格留白，`kind` 固定 `note`（超字数或带格式噪音会被工具直接退回重写）。",
    `- **日梗概（\`gists/days/YYYY-MM-DD.md\`，硬上限 ${GIST_HARD_MAX_CHARS.day} 字，建议 150–250 字）**：留下会影响以后的事、你的心境变化和还悬着的事；过程里琐碎的排查步骤、文件名或端口号不用搬进梗概。`,
    `- **待写周/月梗概**：若下方列出已过完待写的周梗概（\`gists/weeks/YYYY-Www.md\`，硬上限 ${GIST_HARD_MAX_CHARS.week} 字）或月梗概（\`gists/months/YYYY-MM.md\`，硬上限 ${GIST_HARD_MAX_CHARS.month} 字，frontmatter 必填 \`covered_until: YYYY-MM-DD\`），仅根据下层梗概整篇提炼写出，不逐日排列。`,
  ].join("\n");

  return `${liteRules}\n\n${schemaPrompt.body.trim()}`;
}

export function buildPendingHigherGistsSection(
  pendingHigher: PendingHigherGist[],
  dayGistPath: string,
): string | null {
  if (pendingHigher.length === 0) return null;
  const parts: string[] = [];
  for (const item of pendingHigher) {
    const spanLabel = item.span === "week" ? "周梗概" : "月梗概";
    const sourceLines = item.sources.map((s) => `### ${s.label}\n${s.text}`);
    const note = item.includesCurrentTargetDay
      ? `（请先写完今日日梗概 ${dayGistPath}，再结合下方已有下层梗概一起提炼成 ${item.targetPath}）`
      : `（请将下方下层梗概整篇提炼写入 ${item.targetPath}）`;
    parts.push(
      `# 待写${spanLabel}：${item.key} -> ${item.targetPath}（硬上限 ${item.maxChars} 字）\n${note}\n\n${sourceLines.join("\n\n") || "（仅含今日）"}`,
    );
  }
  return parts.join("\n\n");
}

/**
 * 扫描精简模式下尚未反思的已完结 ISO 周：
 * - 不局限于 mostRecentSundayOnOrBefore(nextDay) 那一个周，跨过空白断聊周（如 W26 有记录 -> W27 空白 -> W28 周一）时，
 *   仍能精准捞出 W26 的全部日梗概并锚定到 W26（2026-06-28），绝不因中间断聊吞掉周反思；
 * - 使用 scanGistFiles 读取全部 gists/days/*.md（即使周梗概已提前写出也不会漏掉）。
 */
export async function findPendingLiteWeeklyWindow(
  memoryDir: string,
  nextDay: string,
  cursorLastDay: string | null,
): Promise<PendingLiteWeeklyWindow | null> {
  const lastSunday = mostRecentSundayOnOrBefore(nextDay);
  if (!lastSunday) return null;

  const { days: allDays, weeks: allWeeks } = await scanGistFiles(memoryDir, nextDay);
  const existingWeekKeys = new Set(allWeeks.map((w) => w.key));

  const pendingByWeek = new Map<string, GistEntry[]>();
  for (const d of allDays) {
    if (d.key > lastSunday) continue;
    if (cursorLastDay && d.key <= cursorLastDay) continue;
    const wk = isoWeekOf(d.key);
    const list = pendingByWeek.get(wk) ?? [];
    list.push(d);
    pendingByWeek.set(wk, list);
  }

  const weekKeys = Array.from(pendingByWeek.keys()).sort();
  if (weekKeys.length === 0) return null;

  const weekKey = weekKeys[0]!;
  const dayGists = (pendingByWeek.get(weekKey) ?? []).sort((a, b) => a.key.localeCompare(b.key));
  const anchorSunday = isoWeekEnd(weekKey);
  const hasMoreWeeks = weekKeys.length > 1;
  const nextCursorDay = hasMoreWeeks ? anchorSunday : lastSunday;
  const weekGistPath = gistPathFor("week", weekKey);

  return {
    weekKey,
    anchorSunday,
    nextCursorDay,
    dayGists,
    hasMoreWeeks,
    weekGistPath,
    weekGistExists: existingWeekKeys.has(weekKey),
  };
}

export function buildLiteWeeklyGistSection(opts: {
  window: PendingLiteWeeklyWindow;
  stepDay: string;
  memoryIndex?: MemoryIndex;
  changedPaths?: string[];
}): string {
  const { window, stepDay, memoryIndex, changedPaths } = opts;
  const weekStart = addCalendarDays(window.anchorSunday, -6);
  const deferredNote =
    window.anchorSunday !== stepDay
      ? `（顺延补跑 ${window.weekKey}，对应 ${weekStart}..${window.anchorSunday}）`
      : "";

  const snippets = window.dayGists.map(
    (d) => `### ${d.key}（${gistPathFor("day", d.key)}）\n${d.text}`,
  );
  const weekGistGuide = window.weekGistExists
    ? `\`${window.weekGistPath}\` 已落盘，可按需核对微调；重点完成周反思与长期认知沉淀。`
    : `若 \`${window.weekGistPath}\` 尚未落盘，请顺手写出本周周梗概（≤ ${GIST_HARD_MAX_CHARS.week} 字）。`;

  const blocks: string[] = [
    `# 本周日梗概汇总（精简搬家直通${deferredNote}，共 ${snippets.length} 份）\n` +
      `基于以下日梗概与本周新捞长期专卡，直接提炼本周反思（\`reflections/weeks/${window.weekKey}-<slug>.md\`）并按需沉淀到 \`core/\` 与 \`lessons/\`；${weekGistGuide}\n\n` +
      snippets.join("\n\n"),
  ];

  const substantivePaths = (changedPaths ?? []).filter((p) => !p.startsWith("sensitive/"));
  if (substantivePaths.length > 0 && memoryIndex) {
    const cardLines = substantivePaths.map((rel) => {
      const row = memoryIndex.getRow(rel);
      return row ? `- [[${row.title}]]（${rel} · ${row.kind}）` : `- ${rel}`;
    });
    blocks.push(`# 本周已捞出的长期专卡标题清单（共 ${cardLines.length} 张）\n${cardLines.join("\n")}`);
  }

  return blocks.join("\n\n");
}

/**
 * 脚本版 `bun run replay --mode auto/lite` 使用的精简搬家单日执行器：
 * - 开放全部记忆 5 工具（glob / grep / read / write / edit）；
 * - 注入 `<self>` + `<user>` + 精简双任务规则（含 `_memory-schema.md`）+ 历史距离 + 历史 `<continuity>` + 双注册表 + 原始话单；
 * - 单轮同时完成「快捞长期专卡 + 写当日日梗概（及待写周/月梗概）」，失败时原子回滚，成功时单次 Git 提交。
 */
export async function runLiteReplayDayTask(
  deps: LiteReplayDayDeps,
  opts: {
    targetDay: string;
    transcript: string;
    historicalDistanceNote?: string | null;
    signal?: AbortSignal;
  },
): Promise<LiteReplayDayOutcome> {
  const { dataDir, promptsDir, clock, memoryIndex, memoryTools, chatModel } = deps;
  const memoryDir = path.join(dataDir, "memory");
  const targetDay = opts.targetDay;
  const weekday = weekdayOfDay(targetDay);
  const dayGistPath = gistPathFor("day", targetDay);
  const cfg = deps.getConfig?.();

  const [
    selfMd,
    userMd,
    liteRules,
    continuityBlock,
    glossaryMd,
    datesMd,
    threadReg,
    entReg,
    subdirsSummary,
    pendingHigher,
  ] = await Promise.all([
    readOptional(path.join(memoryDir, "core", "self.md")),
    readOptional(path.join(memoryDir, "core", "user.md")),
    buildLiteDayRules(promptsDir, { mcpToolNames: false }),
    buildHistoricalGistContinuity(memoryDir, targetDay, 2_400),
    readOptional(path.join(memoryDir, "core", "glossary.md")),
    readOptional(path.join(memoryDir, "core", "dates.md")),
    readOptional(path.join(memoryDir, "threads", "REGISTRY.yaml")),
    readOptional(path.join(memoryDir, "entities", "REGISTRY.yaml")),
    listMemorySubdirsSummary(memoryDir),
    computePendingHigherGists(memoryDir, targetDay),
  ]);

  const radarCfg = mergeRadarConfig(cfg?.radar);
  const favoriteWatermarkHint = computeFavoriteWatermarkHint(memoryIndex, clock.now(), {
    maxTotal: radarCfg.favoriteMaxTotal,
    maxPerFolder: radarCfg.favoriteMaxPerFolder,
  });

  const sysSections: string[] = [];
  if (selfMd) sysSections.push(`<self>\n${selfMd}\n</self>`);
  if (userMd) sysSections.push(`<user>\n${userMd}\n</user>`);
  sysSections.push(liteRules);
  sysSections.push(
    '完成所有读写后，最后输出一行纯 JSON 汇总（无改动时 summary 填「无新增记忆」）：\n```json\n{"summary": "15字以内中文摘要"}\n```',
  );
  const systemPrompt = sysSections.join("\n\n");

  const contextLines = [
    "<lite_replay_context>",
    `当前日期：${targetDay}（${weekday}）`,
    `日梗概目标：${dayGistPath}（硬上限 ${GIST_HARD_MAX_CHARS.day} 字，建议 150–250 字）`,
    `日期填写硬约束：本步写入或编辑的所有卡片，其 frontmatter 的 created / updated 与标题 MM-DD 必须严格使用历史日期 ${targetDay}。`,
  ];
  const histLine = buildHistoricalContextLine(targetDay, opts.historicalDistanceNote ?? null);
  if (histLine) contextLines.push(histLine);
  contextLines.push("</lite_replay_context>");

  const materialParts: string[] = [contextLines.join("\n")];
  if (continuityBlock) materialParts.push(continuityBlock);
  if (subdirsSummary) materialParts.push(subdirsSummary);
  if (favoriteWatermarkHint) materialParts.push(favoriteWatermarkHint);
  if (threadReg) materialParts.push(`# threads/REGISTRY.yaml\n${threadReg}`);
  if (entReg) materialParts.push(`# entities/REGISTRY.yaml\n${entReg}`);
  if (glossaryMd) {
    const body = stripFrontmatter(glossaryMd).trim();
    if (body) materialParts.push(`# 现行 core/glossary.md（防重复记暗语）\n${tailSlice(body, 800)}`);
  }
  if (datesMd) {
    const body = stripFrontmatter(datesMd).trim();
    if (body) materialParts.push(`# 现行 core/dates.md（防重复记日子）\n${tailSlice(body, 800)}`);
  }
  const higherSec = buildPendingHigherGistsSection(pendingHigher, dayGistPath);
  if (higherSec) materialParts.push(higherSec);

  const trimmedTranscript = opts.transcript.trim();
  if (trimmedTranscript) {
    const budgetChars = computeGistTranscriptBudgetChars(chatModel, cfg);
    const chars = Array.from(trimmedTranscript);
    const isTruncated = chars.length > budgetChars;
    const body = isTruncated
      ? `${chars.slice(0, budgetChars).join("")}\n\n[注：本日原始对话共 ${chars.length} 字，已超出当前模型窗口预算（${budgetChars} 字），尾部约 ${chars.length - budgetChars} 字已截断；请仅基于已见内容提炼，切勿编造截断部分]`
      : trimmedTranscript;
    materialParts.push(`# 本日原始对话（请完成长期干货快捞与日梗概写作）\n${body}`);
  } else {
    materialParts.push("# 本日原始对话\n（本段无有效文本消息）");
  }

  const messages: ChatMessage[] = [
    { role: "user", content: materialParts.join("\n\n"), timestamp: clock.now() },
  ];

  const backups = new Map<string, Uint8Array | null>();
  const touched = new Set<string>();

  const recordBackupIfAllowed = async (
    rawPath: string,
  ): Promise<{ ok: true; rel: string } | { ok: false; reason: string }> => {
    const check = checkLiteReplayWritePath(rawPath);
    if (!check.ok) return check;
    if (!backups.has(check.rel)) {
      const abs = path.join(memoryDir, check.rel);
      try {
        backups.set(check.rel, await fs.readFile(abs));
      } catch {
        backups.set(check.rel, null);
      }
    }
    return check;
  };

  const rollback = async (): Promise<void> => {
    for (const [rel, before] of backups.entries()) {
      const abs = path.join(memoryDir, rel);
      if (before === null) {
        await fs.rm(abs, { force: true });
        memoryIndex.removeFromIndex(rel);
      } else {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, before);
        await memoryIndex.reindexFile(rel);
      }
    }
  };

  const effectiveThinkingLevel = cfg ? resolveEffectiveThinkingLevel(cfg) : undefined;
  const effectiveThinkingBudget = cfg?.llm?.thinking?.budgetTokens;
  const retryDelays = deps.retryDelaysMs ?? DEFAULT_LITE_RETRY_DELAYS_MS;

  let finalText = "";
  let failedReason: string | null = null;
  let deferred = false;
  let completedNaturally = false;

  try {
    for (let step = 0; step < MAX_LITE_DAY_STEPS; step++) {
      if (opts.signal?.aborted) {
        deferred = true;
        break;
      }
      let stepText = "";
      const stepThinkingAcc = new ThinkingBlockAccumulator();
      let stepStopReason: ChatStopReason | undefined;
      const stepToolCalls: ChatToolCall[] = [];

      for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
        stepText = "";
        stepThinkingAcc.reset();
        stepStopReason = undefined;
        stepToolCalls.length = 0;
        let attemptError: { code: string; message: string; retryable?: boolean } | null = null;

        try {
          for await (const chunk of chatModel.stream({
            purpose: "replay_lite",
            systemPrompt,
            messages,
            tools: MEMORY_5_TOOL_DEFINITIONS,
            ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
            ...(effectiveThinkingBudget !== undefined
              ? { thinkingBudgetTokens: effectiveThinkingBudget }
              : {}),
            signal: opts.signal,
          })) {
            if (opts.signal?.aborted) {
              deferred = true;
              break;
            }
            if (chunk.type === "error") {
              attemptError = { code: chunk.code, message: chunk.message, retryable: chunk.retryable };
              break;
            }
            if (chunk.type === "thinking_delta") {
              stepThinkingAcc.push(chunk);
            } else if (chunk.type === "text_delta") {
              stepText += chunk.delta;
            } else if (chunk.type === "tool_call") {
              stepToolCalls.push({
                id: chunk.id,
                name: chunk.name,
                arguments: chunk.args,
                ...(chunk.thoughtSignature ? { thoughtSignature: chunk.thoughtSignature } : {}),
              });
            } else if (chunk.type === "usage") {
              if (chunk.stopReason) stepStopReason = chunk.stopReason;
            }
          }
        } catch (streamErr) {
          if (opts.signal?.aborted) {
            deferred = true;
          } else {
            const msg = streamErr instanceof Error ? streamErr.message : String(streamErr);
            attemptError = { code: "PROVIDER_ERROR", message: msg, retryable: true };
          }
        }

        if (deferred) break;
        if (!attemptError) {
          finalText += stepText;
          break;
        }

        const canRetry =
          attempt < retryDelays.length &&
          isTransientError(attemptError.code, attemptError.message, attemptError.retryable);
        if (canRetry) {
          const waitMs = retryDelays[attempt]!;
          (deps.logger ?? noopLogger).warn(
            "tidy",
            "llm.retry",
            "精简搬家日结遇到瞬时错误，准备退避重试",
            {
              code: attemptError.code,
              meta: {
                step: step + 1,
                attempt: attempt + 1,
                maxAttempts: retryDelays.length,
                waitMs,
                error: sanitizeLogError(attemptError.message, deps.dataDir),
              },
            },
          );
          await sleepWithAbort(waitMs, opts.signal);
          if (opts.signal?.aborted) {
            deferred = true;
            break;
          }
          continue;
        }

        failedReason = `${attemptError.code}: ${attemptError.message}`;
        break;
      }

      if (deferred || failedReason) break;
      if (stepStopReason === "length") {
        failedReason = "OUTPUT_TRUNCATED: 精简搬家日结输出达到上限（length）被截断，已回滚本次改动";
        break;
      }
      if (
        stepToolCalls.length === 0 &&
        stepText.trim().length === 0 &&
        stepThinkingAcc.hasAny()
      ) {
        failedReason = "EMPTY_OUTPUT: 精简搬家日结仅输出思考过程、未产出正文或工具调用，已回滚本次改动";
        break;
      }
      if (stepToolCalls.length === 0) {
        completedNaturally = true;
        break;
      }

      messages.push({
        role: "assistant",
        content: stepText,
        ...stepThinkingAcc.toAssistantFields(),
        toolCalls: stepToolCalls,
        ...(chatModel.modelId ? { model: chatModel.modelId } : {}),
        ...(chatModel.providerId ? { provider: chatModel.providerId } : {}),
        timestamp: clock.now(),
      });

      for (const tc of stepToolCalls) {
        if (opts.signal?.aborted) {
          deferred = true;
          break;
        }
        let res = { ok: false, output: `精简搬家日结仅允许使用记忆 5 工具，已忽略 ${tc.name}` };
        if (tc.name === "glob") {
          res = await memoryTools.glob(String(tc.arguments.pattern ?? ""));
        } else if (tc.name === "grep") {
          res = await memoryTools.grep(
            String(tc.arguments.pattern ?? ""),
            typeof tc.arguments.path === "string" ? tc.arguments.path : undefined,
            Boolean(tc.arguments.include_archived),
          );
        } else if (tc.name === "read") {
          res = await memoryTools.read(String(tc.arguments.path ?? ""), {
            offset: typeof tc.arguments.offset === "number" ? tc.arguments.offset : undefined,
            limit: typeof tc.arguments.limit === "number" ? tc.arguments.limit : undefined,
            countAccess: false,
          });
        } else if (tc.name === "write") {
          const p = String(tc.arguments.path ?? "");
          const check = await recordBackupIfAllowed(p);
          if (!check.ok) {
            res = { ok: false, output: check.reason };
          } else {
            res = await memoryTools.write(p, String(tc.arguments.content ?? ""), {
              trustFrontmatterDates: true,
            });
            if (res.ok) touched.add(check.rel);
          }
        } else if (tc.name === "edit") {
          const p = String(tc.arguments.path ?? "");
          const check = await recordBackupIfAllowed(p);
          if (!check.ok) {
            res = { ok: false, output: check.reason };
          } else {
            res = await memoryTools.edit(
              p,
              String(tc.arguments.old_string ?? ""),
              String(tc.arguments.new_string ?? ""),
              { trustFrontmatterDates: true },
            );
            if (res.ok) touched.add(check.rel);
          }
        }

        messages.push({
          role: "toolResult",
          toolCallId: tc.id,
          toolName: tc.name,
          content: res.output,
          isError: !res.ok,
          timestamp: clock.now(),
        });
      }
      if (deferred) break;
    }
  } catch (err) {
    if (opts.signal?.aborted) {
      deferred = true;
    } else {
      failedReason = (err as Error).message;
    }
  }

  if (!deferred && !failedReason && !completedNaturally) {
    failedReason = `MAX_STEPS_EXCEEDED: 精简搬家日结达到最大步数上限（${MAX_LITE_DAY_STEPS} 步）仍未收尾，已回滚本次改动`;
  }

  if (deferred || failedReason) {
    await rollback();
    return {
      ok: false,
      ...(deferred ? { deferred: true } : {}),
      touchedMemoryPaths: [],
      committed: false,
      summary: "",
      error: deferred ? "DEFERRED_BY_USER" : (failedReason ?? "精简搬家日结失败"),
    };
  }

  const touchedList = Array.from(touched);
  const summary = parseOptionalSummary(finalText, touchedList);
  const committed =
    touchedList.length > 0
      ? await commitMemoryPaths(dataDir, touchedList, `memory(import-lite-${targetDay}): ${summary}`)
      : false;

  return {
    ok: true,
    touchedMemoryPaths: touchedList,
    committed,
    summary,
  };
}
