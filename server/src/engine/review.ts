import fs from "node:fs/promises";
import path from "node:path";
import type { Clock } from "../core/clock.ts";
import type { PsyberConfig } from "../core/config.ts";
import { noopLogger, type RuntimeLogger } from "../core/logger.ts";
import { readPrompt } from "../core/prompts.ts";
import {
  ThinkingBlockAccumulator,
  type ChatMessage,
  type ChatModelClient,
  type ChatStopReason,
  type ChatToolCall,
  type ChatToolDefinition,
} from "../llm/client.ts";
import { resolveEffectiveThinkingLevel } from "../llm/router.ts";
import type { MemoryIndex } from "../memory/index.ts";
import {
  isAllowedWritePath,
  normalizeRelPath,
  type MemoryTools,
} from "../memory/tools.ts";

export type ReviewIssueCategory = "attribution" | "no_bleed" | "omission";

export type ReviewDropReason =
  | "INVALID_CATEGORY"
  | "INVALID_PATH"
  | "QUOTE_TOO_SHORT"
  | "QUOTE_NOT_IN_DIFF"
  | "QUOTE_NOT_IN_TRANSCRIPT";

export interface RawReviewIssue {
  cardPath?: unknown;
  category?: unknown;
  cardQuote?: unknown;
  transcriptQuote?: unknown;
  detail?: unknown;
}

export interface ReviewIssue {
  cardPath: string | null;
  category: ReviewIssueCategory;
  cardQuote?: string;
  transcriptQuote?: string;
  detail: string;
}

export interface DroppedReviewIssue {
  raw: RawReviewIssue;
  reason: ReviewDropReason;
}

export interface RevisionSummary {
  fixed: number;
  rejected: number;
  summary: string;
}

export interface TidyReviewSummary {
  status: "passed" | "revised" | "skipped" | "unparsed";
  rawIssuesCount: number;
  filteredIssuesCount: number;
  droppedIssuesCount: number;
  fixed: number;
  rejected: number;
  summary?: string;
  reason?: string;
}

export interface ReviewLogEntry {
  ts: string;
  taskType: "daily_wrapup" | "bedtime";
  mode: "hot" | "cold";
  status: TidyReviewSummary["status"];
  stage: "stage_b" | "stage_c";
  model?: string;
  timeoutMs: number;
  stageBMs: number;
  stageCMs?: number;
  totalMs: number;
  batchEvents: number;
  stageATouchedCount: number;
  stageCTouchedCount?: number;
  rawIssuesCount: number;
  filteredIssuesCount: number;
  droppedIssuesCount: number;
  droppedReasons?: ReviewDropReason[];
  fixed: number;
  rejected: number;
  summary?: string;
  error?: string;
}

const REVIEW_LOG_MAX_BYTES = 2 * 1024 * 1024;
export const REVIEW_LOG_REL = path.join("logs", "review.jsonl");

/** 追加写入 <dataDir>/logs/review.jsonl（单文件超过 2MB 自动轮转至 review.jsonl.1，异常绝不阻断整理） */
export async function appendReviewLog(
  dataDir: string,
  entry: ReviewLogEntry,
  logger: RuntimeLogger = noopLogger,
): Promise<void> {
  const logPath = path.join(dataDir, REVIEW_LOG_REL);
  try {
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    try {
      const stat = await fs.stat(logPath);
      if (stat.size >= REVIEW_LOG_MAX_BYTES) {
        const rotated = `${logPath}.1`;
        await fs.rm(rotated, { force: true }).catch(() => {});
        await fs.rename(logPath, rotated);
      }
    } catch {
      // 首次写入文件尚不存在
    }
    await fs.appendFile(logPath, `${JSON.stringify(entry)}\n`, "utf8");
  } catch (err) {
    logger.warn("review", "review.log_write_failed", "写入 review.jsonl 失败，已忽略", {
      code: (err as NodeJS.ErrnoException)?.code ?? "WRITE_ERROR",
    });
  }
}

export const MIN_QUOTE_LEN = 4;
const MAX_REVISION_STEPS = 12;
const MAX_LCS_CELLS = 250_000;
const EMPTY_TOUCHED_DIFF_PLACEHOLDER = "（本轮未新建或修改任何常规记忆卡片，仅核查漏记）";

/**
 * 归一化引用比对函数（对齐 Spec 02 §6.2）：
 * NFKC 归一化、转小写、剥离所有 Unicode 标点/符号/空白字符。
 */
export function normalizeForQuoteMatch(input: string): string {
  return input.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
}

function splitLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n/g, "\n").split("\n");
}

function findFrontmatterEndLine(lines: string[]): number {
  if (lines.length < 3 || lines[0]?.trim() !== "---") return -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === "---") return i;
  }
  return -1;
}

function isPureFrontmatterUpdatedLine(
  line: string,
  lineIdx: number,
  frontmatterEndLine: number,
): boolean {
  if (frontmatterEndLine < 0 || lineIdx <= 0 || lineIdx >= frontmatterEndLine) {
    return false;
  }
  return /^\s*updated\s*:\s*['"]?\d{4}-\d{2}-\d{2}['"]?\s*$/i.test(line);
}

type DiffOp =
  | { type: "equal"; oldIdx: number; newIdx: number; line: string }
  | { type: "delete"; oldIdx: number; line: string }
  | { type: "insert"; newIdx: number; line: string };

function computeLineDiffOps(oldLines: string[], newLines: string[]): DiffOp[] {
  let start = 0;
  while (
    start < oldLines.length &&
    start < newLines.length &&
    oldLines[start] === newLines[start]
  ) {
    start++;
  }

  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    oldLines[oldEnd - 1] === newLines[newEnd - 1]
  ) {
    oldEnd--;
    newEnd--;
  }

  const prefix: DiffOp[] = [];
  for (let i = 0; i < start; i++) {
    prefix.push({ type: "equal", oldIdx: i, newIdx: i, line: oldLines[i]! });
  }

  const midOld = oldLines.slice(start, oldEnd);
  const midNew = newLines.slice(start, newEnd);
  const midOps: DiffOp[] = [];

  if (midOld.length === 0) {
    for (let j = 0; j < midNew.length; j++) {
      midOps.push({ type: "insert", newIdx: start + j, line: midNew[j]! });
    }
  } else if (midNew.length === 0) {
    for (let i = 0; i < midOld.length; i++) {
      midOps.push({ type: "delete", oldIdx: start + i, line: midOld[i]! });
    }
  } else if (midOld.length * midNew.length > MAX_LCS_CELLS) {
    // 极端超大文件兜底，避免 O(m*n) 内存膨胀
    for (let i = 0; i < midOld.length; i++) {
      midOps.push({ type: "delete", oldIdx: start + i, line: midOld[i]! });
    }
    for (let j = 0; j < midNew.length; j++) {
      midOps.push({ type: "insert", newIdx: start + j, line: midNew[j]! });
    }
  } else {
    const m = midOld.length;
    const n = midNew.length;
    const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      const row = dp[i]!;
      const nextRow = dp[i + 1]!;
      const a = midOld[i]!;
      for (let j = n - 1; j >= 0; j--) {
        if (a === midNew[j]!) {
          row[j] = nextRow[j + 1]! + 1;
        } else {
          const down = nextRow[j]!;
          const right = row[j + 1]!;
          row[j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        midOps.push({
          type: "equal",
          oldIdx: start + i,
          newIdx: start + j,
          line: midOld[i]!,
        });
        i++;
        j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        midOps.push({ type: "delete", oldIdx: start + i, line: midOld[i]! });
        i++;
      } else {
        midOps.push({ type: "insert", newIdx: start + j, line: midNew[j]! });
        j++;
      }
    }
    while (i < m) {
      midOps.push({ type: "delete", oldIdx: start + i, line: midOld[i]! });
      i++;
    }
    while (j < n) {
      midOps.push({ type: "insert", newIdx: start + j, line: midNew[j]! });
      j++;
    }
  }

  const suffix: DiffOp[] = [];
  for (let k = 0; k < oldLines.length - oldEnd; k++) {
    suffix.push({
      type: "equal",
      oldIdx: oldEnd + k,
      newIdx: newEnd + k,
      line: oldLines[oldEnd + k]!,
    });
  }

  return [...prefix, ...midOps, ...suffix];
}

export interface UnifiedDiffResult {
  unifiedDiff: string;
  addedLines: string[];
  checkableAddedText: string;
  hasChanges: boolean;
}

/**
 * 基于行级 LCS 生成带 ±contextLines 上下文的标准 unified diff，
 * 并提取可核查的 `+` 行集合（自动忽略纯 frontmatter `updated: YYYY-MM-DD` 行）。
 */
export function buildUnifiedDiff(
  beforeText: string,
  afterText: string,
  contextLines = 3,
): UnifiedDiffResult {
  const oldLines = splitLines(beforeText);
  const newLines = splitLines(afterText);
  const afterFmEnd = findFrontmatterEndLine(newLines);
  const ops = computeLineDiffOps(oldLines, newLines);

  const changeIndices: number[] = [];
  const addedLines: string[] = [];
  const checkableLines: string[] = [];

  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx]!;
    if (op.type !== "equal") {
      changeIndices.push(idx);
    }
    if (op.type === "insert") {
      addedLines.push(op.line);
      if (!isPureFrontmatterUpdatedLine(op.line, op.newIdx, afterFmEnd)) {
        checkableLines.push(op.line);
      }
    }
  }

  if (changeIndices.length === 0) {
    return {
      unifiedDiff: "",
      addedLines: [],
      checkableAddedText: "",
      hasChanges: false,
    };
  }

  // 合并相邻或上下文重叠的变更块
  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const s = Math.max(0, idx - contextLines);
    const e = Math.min(ops.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && s <= prev.end + 1) {
      prev.end = Math.max(prev.end, e);
    } else {
      ranges.push({ start: s, end: e });
    }
  }

  const hunkTexts: string[] = [];
  for (const r of ranges) {
    let oldStart = 0;
    let newStart = 0;
    let oldCount = 0;
    let newCount = 0;
    const bodyLines: string[] = [];

    for (let idx = r.start; idx <= r.end; idx++) {
      const op = ops[idx]!;
      if (op.type === "equal") {
        if (oldStart === 0) oldStart = op.oldIdx + 1;
        if (newStart === 0) newStart = op.newIdx + 1;
        oldCount++;
        newCount++;
        bodyLines.push(` ${op.line}`);
      } else if (op.type === "delete") {
        if (oldStart === 0) oldStart = op.oldIdx + 1;
        oldCount++;
        bodyLines.push(`-${op.line}`);
      } else {
        if (newStart === 0) newStart = op.newIdx + 1;
        newCount++;
        bodyLines.push(`+${op.line}`);
      }
    }
    if (oldStart === 0) oldStart = 1;
    if (newStart === 0) newStart = 1;
    hunkTexts.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n${bodyLines.join("\n")}`);
  }

  return {
    unifiedDiff: hunkTexts.join("\n"),
    addedLines,
    checkableAddedText: checkableLines.join("\n"),
    hasChanges: true,
  };
}

export interface ReviewDiffInput {
  diffText: string;
  checkableText: Map<string, string>;
}

/**
 * 为 Stage B（写后独立复核）构造变更输入与每张卡的可核查文本集合：
 * - 新建卡（beforeBytes === null）：标记 [NEW]，送整张卡正文；
 * - 修改既有卡（beforeBytes !== null）：标记 [MODIFIED]，送行级 LCS unified diff（±3 行上下文），
 *   checkableText 仅包含 `+` 行并自动排除纯 `updated: YYYY-MM-DD` frontmatter 行；
 * - 未写/改任何卡：返回占位提示，仅核查 omission。
 */
export async function buildReviewDiffInput(
  memoryDir: string,
  touchedMemoryPaths: readonly string[],
  backups: ReadonlyMap<string, Uint8Array | null>,
): Promise<ReviewDiffInput> {
  const checkableText = new Map<string, string>();
  const sections: string[] = [];
  const decoder = new TextDecoder();

  for (const relPath of touchedMemoryPaths) {
    const abs = path.join(memoryDir, relPath);
    let afterText: string;
    try {
      afterText = await fs.readFile(abs, "utf8");
    } catch {
      continue;
    }

    const beforeBytes = backups.get(relPath) ?? null;
    if (beforeBytes === null) {
      sections.push(`=== [NEW] ${relPath} ===\n${afterText}`);
      checkableText.set(relPath, afterText);
    } else {
      const beforeText = decoder.decode(beforeBytes);
      const diff = buildUnifiedDiff(beforeText, afterText, 3);
      sections.push(
        `=== [MODIFIED] ${relPath} ===\n${diff.hasChanges ? diff.unifiedDiff : "（内容无实质变更）"}`,
      );
      checkableText.set(relPath, diff.checkableAddedText);
    }
  }

  return {
    diffText: sections.length > 0 ? sections.join("\n\n") : EMPTY_TOUCHED_DIFF_PLACEHOLDER,
    checkableText,
  };
}

function extractJsonCandidates(rawText: string): string[] {
  const candidates: string[] = [];
  const trimmed = rawText.trim();
  if (!trimmed) return candidates;

  // 1) 提取 markdown fenced code blocks
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(trimmed)) !== null) {
    if (m[1] && m[1].trim()) candidates.push(m[1].trim());
  }

  // 2) 原文直接尝试
  candidates.push(trimmed);

  // 3) 提取首尾大括号包裹区段
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  return candidates;
}

export function parseReviewIssuesJson(
  rawText: string,
): { ok: true; issues: RawReviewIssue[] } | { ok: false; error: string } {
  for (const candidate of extractJsonCandidates(rawText)) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        Array.isArray((parsed as { issues?: unknown }).issues)
      ) {
        return {
          ok: true,
          issues: (parsed as { issues: RawReviewIssue[] }).issues,
        };
      }
    } catch {
      // 尝试下一个候选块
    }
  }
  return { ok: false, error: "复核模型输出无法解析为合法的 { issues: [...] } JSON" };
}

export function parseRevisionSummaryJson(rawText: string): RevisionSummary | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const tryParseObj = (str: string): RevisionSummary | null => {
    try {
      const parsed = JSON.parse(str) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const obj = parsed as Record<string, unknown>;
      if (
        typeof obj.fixed === "number" &&
        Number.isFinite(obj.fixed) &&
        obj.fixed >= 0 &&
        typeof obj.rejected === "number" &&
        Number.isFinite(obj.rejected) &&
        obj.rejected >= 0
      ) {
        const summary =
          typeof obj.summary === "string" && obj.summary.trim()
            ? obj.summary.trim().slice(0, 60)
            : "";
        return {
          fixed: Math.floor(obj.fixed),
          rejected: Math.floor(obj.rejected),
          summary,
        };
      }
    } catch {
      return null;
    }
    return null;
  };

  // 优先从后往前检查 fenced code blocks
  const fenced: string[] = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(trimmed)) !== null) {
    if (m[1]?.trim()) fenced.push(m[1].trim());
  }
  for (let i = fenced.length - 1; i >= 0; i--) {
    const res = tryParseObj(fenced[i]!);
    if (res) return res;
  }

  // 尝试末尾逐个 '{' 起点向最后一个 '}' 解析
  const lastClose = trimmed.lastIndexOf("}");
  if (lastClose >= 0) {
    for (let pos = lastClose; pos >= 0; pos--) {
      if (trimmed[pos] === "{") {
        const res = tryParseObj(trimmed.slice(pos, lastClose + 1));
        if (res) return res;
      }
    }
  }

  return tryParseObj(trimmed);
}

/**
 * 确定性出处校验过滤（对齐 Spec 02 §6.2）：
 * - attribution / no_bleed：校验 cardPath ∈ touchedMemoryPaths、cardQuote 归一化长度 >= 4 且存在于 checkableText[cardPath]；
 *   可选 transcriptQuote 若未命中原文则剔除该字段但保留问题。
 * - omission：允许 cardPath 为 null 或建议路径；校验 transcriptQuote 归一化长度 >= 4 且存在于原始对话。
 */
export function filterReviewIssues(opts: {
  rawIssues: readonly RawReviewIssue[];
  touchedMemoryPaths: readonly string[];
  checkableText: ReadonlyMap<string, string>;
  transcriptText: string;
}): {
  validIssues: ReviewIssue[];
  droppedIssues: DroppedReviewIssue[];
} {
  const touchedSet = new Set(opts.touchedMemoryPaths);
  const normalizedTranscript = normalizeForQuoteMatch(opts.transcriptText);
  const normalizedCheckable = new Map<string, string>();
  for (const [k, v] of opts.checkableText.entries()) {
    normalizedCheckable.set(k, normalizeForQuoteMatch(v));
  }

  const validIssues: ReviewIssue[] = [];
  const droppedIssues: DroppedReviewIssue[] = [];

  for (const raw of opts.rawIssues) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      droppedIssues.push({ raw, reason: "INVALID_CATEGORY" });
      continue;
    }

    const cat = raw.category;
    if (cat !== "attribution" && cat !== "no_bleed" && cat !== "omission") {
      droppedIssues.push({ raw, reason: "INVALID_CATEGORY" });
      continue;
    }

    const detail =
      typeof raw.detail === "string" && raw.detail.trim()
        ? raw.detail.trim()
        : "复核发现潜在偏差";

    if (cat === "attribution" || cat === "no_bleed") {
      const rawCardPath = typeof raw.cardPath === "string" ? raw.cardPath.trim() : "";
      const normRes = rawCardPath ? normalizeRelPath(rawCardPath) : null;
      const resolvedPath =
        rawCardPath && touchedSet.has(rawCardPath)
          ? rawCardPath
          : normRes?.ok && normRes.rel && touchedSet.has(normRes.rel)
            ? normRes.rel
            : null;

      if (!resolvedPath) {
        droppedIssues.push({ raw, reason: "INVALID_PATH" });
        continue;
      }

      const rawCardQuote = typeof raw.cardQuote === "string" ? raw.cardQuote.trim() : "";
      const normCardQuote = normalizeForQuoteMatch(rawCardQuote);
      if (normCardQuote.length < MIN_QUOTE_LEN) {
        droppedIssues.push({ raw, reason: "QUOTE_TOO_SHORT" });
        continue;
      }

      const cardTarget = normalizedCheckable.get(resolvedPath) ?? "";
      if (!cardTarget.includes(normCardQuote)) {
        droppedIssues.push({ raw, reason: "QUOTE_NOT_IN_DIFF" });
        continue;
      }

      let validTranscriptQuote: string | undefined;
      if (typeof raw.transcriptQuote === "string" && raw.transcriptQuote.trim()) {
        const trimmedTq = raw.transcriptQuote.trim();
        const normTq = normalizeForQuoteMatch(trimmedTq);
        if (normTq.length >= MIN_QUOTE_LEN && normalizedTranscript.includes(normTq)) {
          validTranscriptQuote = trimmedTq;
        }
      }

      validIssues.push({
        cardPath: resolvedPath,
        category: cat,
        cardQuote: rawCardQuote,
        ...(validTranscriptQuote ? { transcriptQuote: validTranscriptQuote } : {}),
        detail,
      });
    } else {
      // omission
      const rawTq = typeof raw.transcriptQuote === "string" ? raw.transcriptQuote.trim() : "";
      const normTq = normalizeForQuoteMatch(rawTq);
      if (normTq.length < MIN_QUOTE_LEN) {
        droppedIssues.push({ raw, reason: "QUOTE_TOO_SHORT" });
        continue;
      }
      if (!normalizedTranscript.includes(normTq)) {
        droppedIssues.push({ raw, reason: "QUOTE_NOT_IN_TRANSCRIPT" });
        continue;
      }

      const suggestedPath =
        typeof raw.cardPath === "string" && raw.cardPath.trim() ? raw.cardPath.trim() : null;

      validIssues.push({
        cardPath: suggestedPath,
        category: "omission",
        transcriptQuote: rawTq,
        detail,
      });
    }
  }

  return { validIssues, droppedIssues };
}

function createScopedTimeoutSignal(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): {
  signal: AbortSignal;
  isTimedOut: () => boolean;
  cleanup: () => void;
} {
  const ac = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    ac.abort(parentSignal?.reason);
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      ac.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          ac.abort(new Error("REVIEW_TIMEOUT"));
        }, timeoutMs)
      : null;

  return {
    signal: ac.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      if (timer !== null) clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

export interface RunTidyReviewPassResult {
  ok: boolean;
  rawIssuesCount: number;
  validIssues: ReviewIssue[];
  droppedIssues: DroppedReviewIssue[];
  error?: string;
  timedOut?: boolean;
  aborted?: boolean;
}

/**
 * C2.7 Stage B：写后独立只读复核轮（tools: []）。
 * 任何超时、模型报错或 JSON 解析失败均返回 ok: false，由调用方非阻塞降级保留 Stage A。
 */
export async function runTidyReviewPass(opts: {
  promptsDir: string;
  memoryDir: string;
  clock: Clock;
  reviewModel: ChatModelClient;
  transcriptText: string;
  touchedMemoryPaths: readonly string[];
  backups: ReadonlyMap<string, Uint8Array | null>;
  timeoutMs: number;
  config?: PsyberConfig;
  signal?: AbortSignal;
  logger?: RuntimeLogger;
}): Promise<RunTidyReviewPassResult> {
  const { signal, isTimedOut, cleanup } = createScopedTimeoutSignal(opts.timeoutMs, opts.signal);
  try {
    if (signal.aborted) {
      return {
        ok: false,
        rawIssuesCount: 0,
        validIssues: [],
        droppedIssues: [],
        error: isTimedOut() ? "REVIEW_TIMEOUT" : "REVIEW_ABORTED",
        timedOut: isTimedOut(),
        aborted: !isTimedOut(),
      };
    }

    const [reviewPrompt, diffInput] = await Promise.all([
      readPrompt(opts.promptsDir, "review.md"),
      buildReviewDiffInput(opts.memoryDir, opts.touchedMemoryPaths, opts.backups),
    ]);

    const userContent = [
      "# 原始对话段",
      opts.transcriptText || "（本轮无原始对话）",
      "",
      "# 本轮新建或修改的记忆卡片",
      diffInput.diffText,
    ].join("\n");

    const effectiveThinkingLevel = opts.config
      ? resolveEffectiveThinkingLevel(opts.config)
      : undefined;
    const effectiveThinkingBudget = opts.config?.llm?.thinking?.budgetTokens;

    let rawText = "";
    let streamError: string | null = null;
    let stopReason: ChatStopReason | undefined;

    for await (const chunk of opts.reviewModel.stream({
      purpose: "review",
      systemPrompt: reviewPrompt.body,
      messages: [{ role: "user", content: userContent, timestamp: opts.clock.now() }],
      tools: [],
      ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
      ...(effectiveThinkingBudget !== undefined
        ? { thinkingBudgetTokens: effectiveThinkingBudget }
        : {}),
      signal,
    })) {
      if (signal.aborted) break;
      if (chunk.type === "error") {
        streamError = `${chunk.code}: ${chunk.message}`;
        break;
      }
      if (chunk.type === "text_delta") {
        rawText += chunk.delta;
      } else if (chunk.type === "usage" && chunk.stopReason) {
        stopReason = chunk.stopReason;
      }
    }

    if (signal.aborted) {
      return {
        ok: false,
        rawIssuesCount: 0,
        validIssues: [],
        droppedIssues: [],
        error: isTimedOut() ? "REVIEW_TIMEOUT" : "REVIEW_ABORTED",
        timedOut: isTimedOut(),
        aborted: !isTimedOut(),
      };
    }
    if (streamError) {
      return {
        ok: false,
        rawIssuesCount: 0,
        validIssues: [],
        droppedIssues: [],
        error: streamError,
      };
    }
    if (stopReason === "length") {
      return {
        ok: false,
        rawIssuesCount: 0,
        validIssues: [],
        droppedIssues: [],
        error: "REVIEW_OUTPUT_TRUNCATED",
      };
    }

    const parsed = parseReviewIssuesJson(rawText);
    if (!parsed.ok) {
      return {
        ok: false,
        rawIssuesCount: 0,
        validIssues: [],
        droppedIssues: [],
        error: parsed.error,
      };
    }

    const filtered = filterReviewIssues({
      rawIssues: parsed.issues,
      touchedMemoryPaths: opts.touchedMemoryPaths,
      checkableText: diffInput.checkableText,
      transcriptText: opts.transcriptText,
    });

    if (filtered.droppedIssues.length > 0) {
      const reasons = filtered.droppedIssues.map((d) => d.reason);
      (opts.logger ?? noopLogger).warn(
        "review",
        "review.issues_filtered",
        "复核问题中存在未通过出处校验的条目，已过滤",
        {
          code: "QUOTE_FILTERED",
          meta: {
            droppedCount: filtered.droppedIssues.length,
            totalCount: parsed.issues.length,
            reasons: reasons.slice(0, 12),
          },
        },
      );
    }

    return {
      ok: true,
      rawIssuesCount: parsed.issues.length,
      validIssues: filtered.validIssues,
      droppedIssues: filtered.droppedIssues,
    };
  } catch (err) {
    if (signal.aborted) {
      return {
        ok: false,
        rawIssuesCount: 0,
        validIssues: [],
        droppedIssues: [],
        error: isTimedOut() ? "REVIEW_TIMEOUT" : "REVIEW_ABORTED",
        timedOut: isTimedOut(),
        aborted: !isTimedOut(),
      };
    }
    return {
      ok: false,
      rawIssuesCount: 0,
      validIssues: [],
      droppedIssues: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    cleanup();
  }
}

export interface RunTidyRevisionPassResult {
  ok: boolean;
  touchedPaths: string[];
  parsedSummary: RevisionSummary | null;
  unparsed: boolean;
  messages: ChatMessage[];
  error?: string;
  timedOut?: boolean;
  aborted?: boolean;
}

/**
 * C2.7 Stage C：Psyber 自主修订轮（续接 Stage A 对话，拥有独立增量回滚备份）。
 * 若本轮发生超时或异常，仅回滚 Stage C 自身增量改动，完整保留 Stage A 写入。
 */
export async function runTidyRevisionPass(opts: {
  promptsDir: string;
  memoryDir: string;
  clock: Clock;
  activeModel: ChatModelClient;
  activeTools: ChatToolDefinition[];
  sessionId?: string;
  systemPrompt: string;
  stageAMessages: readonly ChatMessage[];
  validIssues: readonly ReviewIssue[];
  memoryTools: MemoryTools;
  memoryIndex: MemoryIndex;
  checkWritePath: (rawPath: string) => { ok: true; rel: string } | { ok: false; reason: string };
  executeWriteEpisodes?: (
    rawEntries: unknown,
    recordBackup: (rawPath: string) => Promise<string | null>,
    onWritten: (relPath: string) => void,
  ) => Promise<{ ok: boolean; output: string }>;
  timeoutMs: number;
  config?: PsyberConfig;
  signal?: AbortSignal;
}): Promise<RunTidyRevisionPassResult> {
  const { signal, isTimedOut, cleanup } = createScopedTimeoutSignal(opts.timeoutMs, opts.signal);
  const stageCBackups = new Map<string, Uint8Array | null>();
  const stageCTouched = new Set<string>();
  const messages: ChatMessage[] = [...opts.stageAMessages];

  const recordStageCBackupIfSafe = async (rawPath: string): Promise<string | null> => {
    const norm = normalizeRelPath(rawPath);
    if (!norm.ok || !norm.rel || !isAllowedWritePath(norm.rel)) {
      return null;
    }
    const rel = norm.rel;
    if (!stageCBackups.has(rel)) {
      const abs = path.join(opts.memoryDir, rel);
      try {
        const bytes = await fs.readFile(abs);
        stageCBackups.set(rel, bytes);
      } catch {
        stageCBackups.set(rel, null);
      }
    }
    return rel;
  };

  const rollbackStageC = async (): Promise<void> => {
    for (const [rel, before] of stageCBackups.entries()) {
      const abs = path.join(opts.memoryDir, rel);
      if (before === null) {
        await fs.rm(abs, { force: true });
        opts.memoryIndex.removeFromIndex(rel);
      } else {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, before);
        await opts.memoryIndex.reindexFile(rel);
      }
    }
  };

  try {
    if (signal.aborted) {
      return {
        ok: false,
        touchedPaths: [],
        parsedSummary: null,
        unparsed: false,
        messages: [...opts.stageAMessages],
        error: isTimedOut() ? "REVISION_TIMEOUT" : "REVISION_ABORTED",
        timedOut: isTimedOut(),
        aborted: !isTimedOut(),
      };
    }

    const revisionPrompt = await readPrompt(opts.promptsDir, "revision.md", {
      FILTERED_ISSUES_JSON: JSON.stringify(opts.validIssues, null, 2),
    });

    messages.push({
      role: "user",
      content: revisionPrompt.body,
      timestamp: opts.clock.now(),
    });

    const effectiveThinkingLevel = opts.config
      ? resolveEffectiveThinkingLevel(opts.config)
      : undefined;
    const effectiveThinkingBudget = opts.config?.llm?.thinking?.budgetTokens;

    let finalText = "";
    let failedReason: string | null = null;
    let finishedNormally = false;

    for (let step = 0; step < MAX_REVISION_STEPS; step++) {
      if (signal.aborted) break;

      let stepText = "";
      const stepThinkingAcc = new ThinkingBlockAccumulator();
      let stepStopReason: ChatStopReason | undefined;
      const stepToolCalls: ChatToolCall[] = [];

      for await (const chunk of opts.activeModel.stream({
        purpose: "revision",
        systemPrompt: opts.systemPrompt,
        messages,
        tools: opts.activeTools,
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
        ...(effectiveThinkingBudget !== undefined
          ? { thinkingBudgetTokens: effectiveThinkingBudget }
          : {}),
        signal,
      })) {
        if (signal.aborted) break;
        if (chunk.type === "error") {
          failedReason = `${chunk.code}: ${chunk.message}`;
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
        } else if (chunk.type === "usage" && chunk.stopReason) {
          stepStopReason = chunk.stopReason;
        }
      }

      if (signal.aborted || failedReason) break;
      if (stepStopReason === "length") {
        failedReason = "REVISION_OUTPUT_TRUNCATED";
        break;
      }
      if (stepToolCalls.length === 0 && stepText.trim().length === 0 && stepThinkingAcc.hasAny()) {
        failedReason = "REVISION_EMPTY_OUTPUT";
        break;
      }

      finalText += stepText;

      if (stepToolCalls.length === 0) {
        messages.push({
          role: "assistant",
          content: stepText || '{"fixed": 0, "rejected": 0, "summary": "完成复核修订"}',
          ...stepThinkingAcc.toAssistantFields(),
          ...(opts.activeModel.modelId ? { model: opts.activeModel.modelId } : {}),
          ...(opts.activeModel.providerId ? { provider: opts.activeModel.providerId } : {}),
          timestamp: opts.clock.now(),
        });
        finishedNormally = true;
        break;
      }

      messages.push({
        role: "assistant",
        content: stepText,
        ...stepThinkingAcc.toAssistantFields(),
        toolCalls: stepToolCalls,
        ...(opts.activeModel.modelId ? { model: opts.activeModel.modelId } : {}),
        ...(opts.activeModel.providerId ? { provider: opts.activeModel.providerId } : {}),
        timestamp: opts.clock.now(),
      });

      for (const tc of stepToolCalls) {
        if (signal.aborted) break;
        let res = { ok: false, output: `复核修订轮不支持工具 ${tc.name}` };
        const p = String(tc.arguments.path ?? "");
        if (tc.name === "glob") {
          res = await opts.memoryTools.glob(String(tc.arguments.pattern ?? ""));
        } else if (tc.name === "grep") {
          res = await opts.memoryTools.grep(
            String(tc.arguments.pattern ?? ""),
            typeof tc.arguments.path === "string" ? tc.arguments.path : undefined,
            Boolean(tc.arguments.include_archived),
          );
        } else if (tc.name === "read") {
          res = await opts.memoryTools.read(p, {
            offset: typeof tc.arguments.offset === "number" ? tc.arguments.offset : undefined,
            limit: typeof tc.arguments.limit === "number" ? tc.arguments.limit : undefined,
            countAccess: false,
          });
        } else if (tc.name === "write") {
          const check = opts.checkWritePath(p);
          if (!check.ok) {
            res = { ok: false, output: check.reason };
          } else {
            const safeRel = await recordStageCBackupIfSafe(p);
            res = await opts.memoryTools.write(p, String(tc.arguments.content ?? ""));
            if (res.ok && safeRel) stageCTouched.add(safeRel);
          }
        } else if (tc.name === "edit") {
          const check = opts.checkWritePath(p);
          if (!check.ok) {
            res = { ok: false, output: check.reason };
          } else {
            const safeRel = await recordStageCBackupIfSafe(p);
            res = await opts.memoryTools.edit(
              p,
              String(tc.arguments.old_string ?? ""),
              String(tc.arguments.new_string ?? ""),
            );
            if (res.ok && safeRel) stageCTouched.add(safeRel);
          }
        } else if (tc.name === "write_episodes" && opts.executeWriteEpisodes) {
          res = await opts.executeWriteEpisodes(
            tc.arguments.entries,
            recordStageCBackupIfSafe,
            (relPath) => stageCTouched.add(relPath),
          );
        }

        messages.push({
          role: "toolResult",
          toolCallId: tc.id,
          toolName: tc.name,
          content: res.output,
          isError: !res.ok,
          timestamp: opts.clock.now(),
        });
      }
    }

    if (!signal.aborted && !failedReason && !finishedNormally) {
      failedReason = "REVISION_MAX_STEPS_EXCEEDED";
    }

    if (signal.aborted || failedReason) {
      await rollbackStageC();
      return {
        ok: false,
        touchedPaths: [],
        parsedSummary: null,
        unparsed: false,
        messages: [...opts.stageAMessages],
        error: signal.aborted
          ? isTimedOut()
            ? "REVISION_TIMEOUT"
            : "REVISION_ABORTED"
          : (failedReason ?? "REVISION_FAILED"),
        timedOut: signal.aborted && isTimedOut(),
        aborted: signal.aborted && !isTimedOut(),
      };
    }

    const parsedSummary = parseRevisionSummaryJson(finalText);
    return {
      ok: true,
      touchedPaths: Array.from(stageCTouched),
      parsedSummary,
      unparsed: parsedSummary === null,
      messages,
    };
  } catch (err) {
    await rollbackStageC();
    return {
      ok: false,
      touchedPaths: [],
      parsedSummary: null,
      unparsed: false,
      messages: [...opts.stageAMessages],
      error: signal.aborted
        ? isTimedOut()
          ? "REVISION_TIMEOUT"
          : "REVISION_ABORTED"
        : err instanceof Error
          ? err.message
          : String(err),
      timedOut: signal.aborted && isTimedOut(),
      aborted: signal.aborted && !isTimedOut(),
    };
  } finally {
    cleanup();
  }
}
