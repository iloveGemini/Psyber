import fs from "node:fs/promises";
import path from "node:path";
import type { Clock } from "../core/clock.ts";
import { localDay, weekdayOfDay } from "../core/clock.ts";
import type { PsyberConfig } from "../core/config.ts";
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
  DEFAULT_GIST_CHAR_BUDGET,
  GIST_HARD_MAX_CHARS,
  GIST_SOFT_WARN_RATIO,
  computePendingHigherGists,
  gistPathFor,
  selectActiveGistLayers,
} from "../memory/gist.ts";
import { extractCardFelt } from "../memory/frontmatter.ts";
import type { MemoryIndex } from "../memory/index.ts";
import {
  GIST_PATH_RE,
  normalizeRelPath,
  type MemoryTools,
} from "../memory/tools.ts";
import { MEMORY_5_TOOL_DEFINITIONS } from "../tools/core_tools.ts";

export interface GistPassDeps {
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

export interface GistPassCardHint {
  path: string;
  kind: string;
  status: string;
  title: string;
}

export interface GistPassOutcome {
  ok: boolean;
  deferred?: boolean;
  touchedMemoryPaths: string[];
  committed: boolean;
  summary: string;
  error?: string;
}

const MAX_GIST_STEPS = 12;
const DEFAULT_GIST_RETRY_DELAYS_MS = [3_000, 10_000, 25_000];
const GIST_TRANSCRIPT_WINDOW_RATIO = 0.75;
const GIST_TRANSCRIPT_SHARE = 0.6;
const MIN_GIST_TRANSCRIPT_BUDGET_CHARS = 6_000;
const GIST_TOOL_DEFINITIONS = MEMORY_5_TOOL_DEFINITIONS.filter(
  (t) => t.name === "read" || t.name === "write" || t.name === "edit",
);

/**
 * 根据模型上下文窗口与 llm.contextLimits.chat 计算精简搬家日梗概直读原文的字符预算：
 * - 与冷写换段上限对齐：effectiveTokens = min(contextWindow * 0.75, contextLimits.chat)
 * - 预留 40% 给系统提示词、已有上层梗概与工具调用，余下 60% 分配给当日原文（默认 200k 窗口约 90k 字）
 */
export function computeGistTranscriptBudgetChars(
  chatModel: Pick<ChatModelClient, "contextWindow">,
  config?: PsyberConfig,
): number {
  const rawWindow = chatModel.contextWindow;
  const modelWindow =
    typeof rawWindow === "number" && Number.isFinite(rawWindow) && rawWindow > 0
      ? rawWindow
      : 128_000;
  const baseTokens = Math.max(1_000, Math.floor(modelWindow * GIST_TRANSCRIPT_WINDOW_RATIO));
  const customChatLimit = config?.llm?.contextLimits?.chat;
  const effectiveTokens =
    typeof customChatLimit === "number" &&
    Number.isFinite(customChatLimit) &&
    customChatLimit >= 1_000
      ? Math.min(baseTokens, Math.floor(customChatLimit))
      : baseTokens;
  return Math.max(
    MIN_GIST_TRANSCRIPT_BUDGET_CHARS,
    Math.floor(effectiveTokens * GIST_TRANSCRIPT_SHARE),
  );
}

function isTransientGistError(code: string, message: string, retryable?: boolean): boolean {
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

async function readOptional(absPath: string): Promise<string | null> {
  try {
    const text = await fs.readFile(absPath, "utf8");
    return text.trim() ? text.trim() : null;
  } catch {
    return null;
  }
}

function episodeDirForDay(dayStr: string): string {
  const [y, m, d] = dayStr.split("-");
  return `episodes/${y}/${m}/${d}`;
}

function clipText(text: string, maxChars: number): string {
  const chars = Array.from(text.trim());
  if (chars.length <= maxChars) return chars.join("");
  return `${chars.slice(0, Math.max(20, maxChars - 1)).join("")}…`;
}

function headSlice(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars).join("")}\n…（较近部分略，如需查看可按路径 read）`;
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
      // 回落正则提取
    }
  }
  const match = /\{[\s\S]*?"summary"\s*:\s*"([^"]+)"[\s\S]*?\}/.exec(text);
  if (match && match[1].trim()) {
    return match[1].trim().slice(0, 60);
  }
  return touched.length > 0 ? `gist ${touched.join(", ")}` : "无新增梗概";
}

export interface GistPassInput {
  targetDay: string;
  dayIndexPath: string;
  selfMd: string | null;
  gistPromptBody: string;
  systemPrompt: string;
  userContent: string;
  nearLimit: boolean;
}

/**
 * 组装独立纯净时间梗概轮的提示词与材料（供 gist_pass.ts 与 MCP 搬家 phase: "gist" 共用）：
 * - 严格只带 `<self>` + `prompts/gist.md` + `<gist_context>` + 今日 `ep-*.md`（含 `felt`，排除 `sensitive/`）+ 待写周/月 + 80% 水位；
 * - 彻底隔离注册表、Schema、`<user>`、看板与体检雷达污染。
 */
export async function buildGistPassInput(
  deps: {
    dataDir: string;
    promptsDir: string;
    memoryIndex: MemoryIndex;
    getConfig?: () => PsyberConfig;
    chatModel?: Pick<ChatModelClient, "contextWindow">;
  },
  opts: {
    targetDay: string;
    recentCards?: GistPassCardHint[];
    fallbackTranscript?: string;
  },
): Promise<GistPassInput> {
  const { dataDir, promptsDir, memoryIndex } = deps;
  const memoryDir = path.join(dataDir, "memory");
  const targetDay = opts.targetDay;
  const weekday = weekdayOfDay(targetDay);
  const dayDir = episodeDirForDay(targetDay);
  const dayIndexPath = gistPathFor("day", targetDay);

  const [selfMd, gistPrompt, layers, pendingHigher] = await Promise.all([
    readOptional(path.join(memoryDir, "core", "self.md")),
    readPrompt(promptsDir, "gist.md"),
    selectActiveGistLayers(memoryDir, targetDay),
    computePendingHigherGists(memoryDir, targetDay),
  ]);

  const sysSections: string[] = [];
  if (selfMd) sysSections.push(`<self>\n${selfMd}\n</self>`);
  sysSections.push(gistPrompt.body);
  const systemPrompt = sysSections.join("\n\n");

  const softWarnChars = Math.floor(DEFAULT_GIST_CHAR_BUDGET * GIST_SOFT_WARN_RATIO);
  const nearLimit = layers.totalChars >= softWarnChars;
  const pct = Math.round((layers.totalChars / DEFAULT_GIST_CHAR_BUDGET) * 100);

  const contextLines = [
    "<gist_context>",
    `当前日期：${targetDay}（${weekday}）`,
    `日梗概目标：${dayIndexPath}（硬上限 ${GIST_HARD_MAX_CHARS.day} 字，建议 150–250 字）`,
  ];
  if (pendingHigher.length > 0) {
    contextLines.push(
      `本轮已过完待写的上层梗概：${pendingHigher
        .map((p) => `${p.targetPath}（${p.span === "week" ? "周" : "月"}梗概，硬上限 ${p.maxChars} 字）`)
        .join("、")}`,
    );
  }
  if (nearLimit) {
    contextLines.push(
      `时间梗概水位：${layers.totalChars} / ${DEFAULT_GIST_CHAR_BUDGET} 字（已达 ${pct}%，超过 ${softWarnChars} 字软水位；可将较早的周/日梗概滚入 gists/months/YYYY-MM.md 或将较早的月梗概滚入 gists/years/YYYY.md，并在 frontmatter 标明 covered_until）`,
    );
  } else {
    contextLines.push(
      `时间梗概水位：${layers.totalChars} / ${DEFAULT_GIST_CHAR_BUDGET} 字（${pct}%，水位充裕）`,
    );
  }
  contextLines.push("</gist_context>");

  const materialParts: string[] = [contextLines.join("\n")];

  // 1. 收集今日情景切片正文（仅读当日 ep-*.md，绝不回流 sensitive/ 或 rf-*.md）
  const dayEpisodeRows = memoryIndex
    .listAllRows()
    .filter(
      (r) =>
        r.space === "episodes" &&
        r.kind === "episode" &&
        r.path.startsWith(`${dayDir}/ep-`),
    )
    .sort((a, b) => a.created_at - b.created_at || a.path.localeCompare(b.path));

  const fallbackCards =
    dayEpisodeRows.length > 0
      ? dayEpisodeRows.map((r) => ({ path: r.path, kind: r.kind, status: r.status, title: r.title }))
      : (opts.recentCards ?? []).filter(
          (c) =>
            !c.path.toLowerCase().startsWith("sensitive/") &&
            !c.path.endsWith("/index.md") &&
            c.kind !== "reflection",
        );

  if (fallbackCards.length > 0) {
    const cardBlocks: string[] = [];
    let bodyBudget = 6_000;
    for (const c of fallbackCards) {
      const raw = await readOptional(path.join(memoryDir, c.path));
      if (raw && bodyBudget > 80) {
        const body = stripFrontmatter(raw).trim();
        if (body) {
          const felt = extractCardFelt(raw);
          const combined = felt ? `${body}\n（当时感受：${felt}）` : body;
          const slice = clipText(combined, Math.min(1200, bodyBudget));
          bodyBudget -= Array.from(slice).length;
          cardBlocks.push(`### ${c.title}（${c.path}）\n${slice}`);
          continue;
        }
      }
      cardBlocks.push(`### ${c.title}（${c.path}）`);
    }
    materialParts.push(`# 今日经历素材（共 ${fallbackCards.length} 条）\n${cardBlocks.join("\n\n")}`);
  } else if (opts.fallbackTranscript && opts.fallbackTranscript.trim()) {
    const trimmedTranscript = opts.fallbackTranscript.trim();
    const budgetChars = computeGistTranscriptBudgetChars(
      deps.chatModel ?? { contextWindow: 128_000 },
      deps.getConfig?.(),
    );
    const chars = Array.from(trimmedTranscript);
    const isTruncated = chars.length > budgetChars;
    const transcriptBody = isTruncated
      ? `${chars.slice(0, budgetChars).join("")}\n\n[注：本日原始对话共 ${chars.length} 字，已超出当前模型窗口预算（${budgetChars} 字），尾部约 ${chars.length - budgetChars} 字已截断；请仅基于已见内容提炼，切勿编造截断部分]`
      : trimmedTranscript;
    materialParts.push(
      `# 今日对话原文（本日未生成情景切片，请直接从中提炼日梗概，对高敏私密内容严格留白）\n${transcriptBody}`,
    );
  } else {
    materialParts.push("# 今日经历素材\n（今日暂无新增情景切片，如确无值得留下的事也请写一句简短说明）");
  }

  // 2. 注入已过完待写的周梗概 / 月梗概材料（严格只喂下层梗概）
  for (const item of pendingHigher) {
    const spanLabel = item.span === "week" ? "周梗概" : "月梗概";
    const sourceLines = item.sources.map((s) => `### ${s.label}\n${s.text}`);
    const note = item.includesCurrentTargetDay
      ? `（请先写完今日日梗概 ${dayIndexPath}，再结合下方已有下层梗概一起提炼成 ${item.targetPath}）`
      : `（请将下方下层梗概提炼整篇写入 ${item.targetPath}）`;
    materialParts.push(
      `# 待写${spanLabel}：${item.key} -> ${item.targetPath}（硬上限 ${item.maxChars} 字）\n${note}\n\n${sourceLines.join("\n\n") || "（仅含今日）"}`,
    );
  }

  // 3. 若达到 80% 软水位，附上未滚动的活跃上层梗概清单供滚入月/年（保留最老部分优先供向上合并）
  if (nearLimit && (layers.activeMonths.length > 0 || layers.activeWeeks.length > 0 || layers.activeDays.length > 0)) {
    const statusLines: string[] = [];
    if (layers.activeMonths.length > 0) {
      statusLines.push(
        `- 未滚入年梗概的月梗概（${layers.activeMonths.length} 份）：${layers.activeMonths.map((m) => `${gistPathFor("month", m.key)}(至 ${m.coveredUntil ?? "未知"})`).join("、")}`,
      );
    }
    if (layers.activeWeeks.length > 0) {
      statusLines.push(
        `- 未滚入月梗概的周梗概（${layers.activeWeeks.length} 份）：${layers.activeWeeks.map((w) => gistPathFor("week", w.key)).join("、")}`,
      );
    }
    if (layers.activeDays.length > 0) {
      statusLines.push(
        `- 未滚入周/月梗概的日梗概（${layers.activeDays.length} 份）：${layers.activeDays.map((d) => gistPathFor("day", d.key)).join("、")}`,
      );
    }
    const rollupSnippets: string[] = [];
    if (layers.activeMonths.length > 0) {
      rollupSnippets.push(
        layers.activeMonths.map((m) => `### ${m.key}（${gistPathFor("month", m.key)}）\n${m.text}`).join("\n\n"),
      );
    }
    if (layers.activeWeeks.length > 0) {
      rollupSnippets.push(
        layers.activeWeeks.map((w) => `### ${w.key}（${gistPathFor("week", w.key)}）\n${w.text}`).join("\n\n"),
      );
    }
    if (layers.activeDays.length > 0) {
      rollupSnippets.push(
        layers.activeDays.map((d) => `### ${d.key}（${gistPathFor("day", d.key)}）\n${d.text}`).join("\n\n"),
      );
    }
    materialParts.push(
      `# 当前未滚动的时间梗概清单（已达软水位，优先展示较早内容供向上合并）\n${statusLines.join("\n")}\n\n${headSlice(rollupSnippets.join("\n\n"), 4000)}`,
    );
  }

  return {
    targetDay,
    dayIndexPath,
    selfMd,
    gistPromptBody: gistPrompt.body,
    systemPrompt,
    userContent: materialParts.join("\n\n"),
    nearLimit,
  };
}

/**
 * 独立纯净的时间梗概写作轮（加载 prompts/gist.md，隔离 _memory-schema.md / 注册表 / 看板 / 反思污染）：
 * - 系统提示词仅含 `<self>` + `prompts/gist.md`；
 * - 写入工具仅允许读写 `gists/{days,weeks,months,years}/*.md`（日/周/月/年），并由 MemoryTools 执行硬字数与格式门禁；
 * - 自动注入今日 `ep-*.md` 正文、已过完待写的周梗概（仅喂日梗概）与月梗概（优先喂周梗概）及 8000 字水位提示。
 */
export async function runMemoryGistPass(
  deps: GistPassDeps,
  opts: {
    targetDay?: string;
    recentCards?: GistPassCardHint[];
    /** 当日无 ep-*.md 时自动回退使用的原始对话话单 */
    fallbackTranscript?: string;
    signal?: AbortSignal;
  } = {},
): Promise<GistPassOutcome> {
  const { dataDir, promptsDir, clock, memoryIndex, memoryTools, chatModel } = deps;
  const memoryDir = path.join(dataDir, "memory");
  const targetDay = opts.targetDay ?? localDay(clock.now(), clock.timeZone);
  const { systemPrompt, userContent } = await buildGistPassInput(
    { dataDir, promptsDir, memoryIndex, getConfig: deps.getConfig, chatModel },
    {
      targetDay,
      recentCards: opts.recentCards,
      fallbackTranscript: opts.fallbackTranscript,
    },
  );

  const messages: ChatMessage[] = [
    { role: "user", content: userContent, timestamp: clock.now() },
  ];

  const backups = new Map<string, Uint8Array | null>();
  const touched = new Set<string>();

  const recordBackupIfGistPath = async (rawPath: string): Promise<string | null> => {
    const norm = normalizeRelPath(rawPath);
    if (!norm.ok || !norm.rel || !GIST_PATH_RE.test(norm.rel)) {
      return null;
    }
    const rel = norm.rel;
    if (!backups.has(rel)) {
      const abs = path.join(memoryDir, rel);
      try {
        const bytes = await fs.readFile(abs);
        backups.set(rel, bytes);
      } catch {
        backups.set(rel, null);
      }
    }
    return rel;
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

  const cfg = deps.getConfig?.();
  const effectiveThinkingLevel = cfg ? resolveEffectiveThinkingLevel(cfg) : undefined;
  const effectiveThinkingBudget = cfg?.llm?.thinking?.budgetTokens;
  const retryDelays = deps.retryDelaysMs ?? DEFAULT_GIST_RETRY_DELAYS_MS;

  let finalText = "";
  let failedReason: string | null = null;
  let deferred = false;
  let completedNaturally = false;

  try {
    for (let step = 0; step < MAX_GIST_STEPS; step++) {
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
            purpose: "gist",
            systemPrompt,
            messages,
            tools: GIST_TOOL_DEFINITIONS,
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
          isTransientGistError(attemptError.code, attemptError.message, attemptError.retryable);
        if (canRetry) {
          const waitMs = retryDelays[attempt]!;
          (deps.logger ?? noopLogger).warn(
            "gist",
            "llm.retry",
            "梗概写作轮遇到瞬时错误，准备退避重试",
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
        failedReason = "OUTPUT_TRUNCATED: 梗概写作轮输出达到上限（length）被截断，已回滚本次改动";
        break;
      }
      if (
        stepToolCalls.length === 0 &&
        stepText.trim().length === 0 &&
        stepThinkingAcc.hasAny()
      ) {
        failedReason = "EMPTY_OUTPUT: 梗概写作轮仅输出思考过程、未产出正文或工具调用，已回滚本次改动";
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
        let res = { ok: false, output: `梗概轮仅允许使用 read/write/edit 工具，已忽略 ${tc.name}` };
        const p = String(tc.arguments.path ?? "");
        if (tc.name === "read") {
          res = await memoryTools.read(p, {
            offset: typeof tc.arguments.offset === "number" ? tc.arguments.offset : undefined,
            limit: typeof tc.arguments.limit === "number" ? tc.arguments.limit : undefined,
            countAccess: false,
            excludeSpaces: new Set(["sensitive"]),
          });
        } else if (tc.name === "write") {
          const safeRel = await recordBackupIfGistPath(p);
          if (!safeRel) {
            res = {
              ok: false,
              output: `时间梗概轮仅允许写入 gists/{days,weeks,months,years}/*.md，已拦截 ${p}`,
            };
          } else {
            res = await memoryTools.write(p, String(tc.arguments.content ?? ""));
            if (res.ok) touched.add(safeRel);
          }
        } else if (tc.name === "edit") {
          const safeRel = await recordBackupIfGistPath(p);
          if (!safeRel) {
            res = {
              ok: false,
              output: `时间梗概轮仅允许编辑 gists/{days,weeks,months,years}/*.md，已拦截 ${p}`,
            };
          } else {
            res = await memoryTools.edit(
              p,
              String(tc.arguments.old_string ?? ""),
              String(tc.arguments.new_string ?? ""),
            );
            if (res.ok) touched.add(safeRel);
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
    failedReason = `MAX_STEPS_EXCEEDED: 时间梗概写作轮达到最大步数上限（${MAX_GIST_STEPS} 步）仍未收尾，已回滚本次改动`;
  }

  if (deferred || failedReason) {
    await rollback();
    return {
      ok: false,
      ...(deferred ? { deferred: true } : {}),
      touchedMemoryPaths: [],
      committed: false,
      summary: "",
      error: deferred ? "DEFERRED_BY_USER" : (failedReason ?? "梗概写作失败"),
    };
  }

  const touchedList = Array.from(touched);
  const summary = parseOptionalSummary(finalText, touchedList);
  const committed =
    touchedList.length > 0
      ? await commitMemoryPaths(dataDir, touchedList, `memory(gist): ${summary}`)
      : false;

  return {
    ok: true,
    touchedMemoryPaths: touchedList,
    committed,
    summary,
  };
}
