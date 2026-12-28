import {
  mergeToolResultFoldingConfig,
  type ToolResultFoldingConfig,
} from "../core/config.ts";
import { redactSecrets } from "../core/redact.ts";
import { extractLessonPathFromReadTool } from "../memory/lesson_lifecycle.ts";

/** 已读 `lessons/` 经验卡免受通用折叠的最大原文字符数（Spec 14 §4.2） */
export const LESSON_READ_FOLD_EXEMPT_MAX_CHARS = 1_500;

export interface HistoricalToolCallHint {
  name?: string;
  arguments?: Record<string, unknown>;
}

export interface FoldHistoricalToolResultInput {
  /** events.metadata.toolName（Tier 3 工具通常为 "tool_call"） */
  rawToolName: string;
  /** events.metadata.arguments（Tier 3 工具通常为 { name, arguments }） */
  rawArgs?: unknown;
  /** 匹配到的前序 tool_step 调用信息，用于在历史记录缺失 metadata.arguments 时兜底解包 */
  fallbackCall?: HistoricalToolCallHint;
  /** 数据库中完整保存的工具返回正文 */
  content: string;
  /** 是否执行失败（events.metadata.ok === false） */
  isError: boolean;
  /** 可选折叠配置（缺省使用 DEFAULT_TOOL_RESULT_FOLDING_CONFIG） */
  config?: Partial<ToolResultFoldingConfig>;
}

interface EffectiveToolCall {
  toolName: string;
  args: Record<string, unknown>;
}

/**
 * 明确不折叠的产出与回执类工具：
 * 包括写下去的批注、门缝纸条、进度回执、分享/表达、记忆写入、书桌/抽屉编辑与日程/门状态动作。
 */
const PROTECTED_RESULT_TOOLS = new Set<string>([
  "hub.add_note",
  "hub.update_progress",
  "hub.upsert",
  "hub.open_note",
  "hub.invite_watch",
  "leave_door_note",
  "share",
  "express",
  "retract_message",
  "write",
  "edit",
  "write_episodes",
  "fs_write",
  "fs_edit",
  "fs_move",
  "set_mood",
  "door",
  "schedule",
  "customize",
  "ask_user",
  "music_play",
  "music_resident_library",
  "cinema.save_character",
  "cinema.rename_character",
  "cinema.switch_window",
  "cinema.set_mode",
  "drawer_request_access",
  "drawer_respond_request",
]);

/** 独立浏览器（如 huashu-chrome）及通用浏览器 MCP 的页面快照/正文抓取工具 */
const BROWSER_CONTENT_MCP_EXACT = new Set<string>([
  "mcp.huashu-chrome.snapshot",
  "mcp.huashu-chrome.read_text",
  "mcp.huashu-chrome.query",
]);

const BROWSER_CONTENT_MCP_RE =
  /^mcp\.[^.]*(?:chrome|browser|playwright|puppeteer|web)[^.]*\.(?:snapshot|read_text|query|get_text|extract|content|html|dom|markdown|fetch|scrape)$/i;

/** 通用兜底折叠时优先展示的关键定位参数名（按可读性排序） */
const KEY_ARG_FIELDS = [
  "path",
  "space",
  "file",
  "item_id",
  "id",
  "title",
  "url",
  "query",
  "pattern",
  "keyword",
  "command",
  "chapter",
  "page",
  "offset_para",
  "start_sec",
  "duration_sec",
  "start_date",
  "end_date",
  "from",
  "to",
  "tab",
  "selector",
  "limit",
  "offset",
];

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function truncateCodePoints(text: string, maxChars: number, suffix = "…"): string {
  const cps = Array.from(text);
  if (cps.length <= maxChars) return text;
  const suffixLen = Array.from(suffix).length;
  const keep = Math.max(0, maxChars - suffixLen);
  return cps.slice(0, keep).join("") + suffix;
}

function singleLinePreview(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  return truncateCodePoints(normalized, maxChars, "…");
}

function pickString(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key];
  if (typeof val === "string" && val.trim()) return val.trim();
  return null;
}

function pickNumber(obj: Record<string, unknown>, key: string): number | null {
  const val = obj[key];
  if (typeof val === "number" && Number.isFinite(val)) return val;
  return null;
}

/**
 * 解包 `tool_call` / `call_tool` 包装层，还原实际调用的 Tier 2/3 工具名与入参。
 */
export function resolveEffectiveToolCall(
  rawToolName: string,
  rawArgs?: unknown,
  fallbackCall?: HistoricalToolCallHint,
): EffectiveToolCall {
  const normalizedRaw = rawToolName === "call_tool" ? "tool_call" : rawToolName.trim();
  const directArgs = asRecord(rawArgs);
  const fallbackArgs = asRecord(fallbackCall?.arguments);
  const mergedWrapperArgs =
    Object.keys(directArgs).length > 0 ? directArgs : fallbackArgs;

  if (normalizedRaw === "tool_call") {
    const innerName = pickString(mergedWrapperArgs, "name");
    if (innerName) {
      return {
        toolName: innerName,
        args: asRecord(mergedWrapperArgs.arguments),
      };
    }
  }
  return {
    toolName: normalizedRaw || fallbackCall?.name || "tool",
    args: mergedWrapperArgs,
  };
}

function isBrowserContentMcpTool(toolName: string): boolean {
  return BROWSER_CONTENT_MCP_EXACT.has(toolName) || BROWSER_CONTENT_MCP_RE.test(toolName);
}

function isPodcastTranscriptOutput(
  toolName: string,
  args: Record<string, unknown>,
  content: string,
): boolean {
  if (toolName !== "music_listen") return false;
  const rawMode = pickString(args, "mode")?.toLowerCase();
  if (rawMode === "audio") return false;
  if (content.includes("带时间戳文稿：")) return true;
  if (content.startsWith("播客：") && content.includes("文稿来源：")) return true;
  return false;
}

function formatCompactArgs(args: Record<string, unknown>, maxChars = 180): string {
  const parts: string[] = [];
  const used = new Set<string>();
  const appendField = (key: string, val: unknown) => {
    if (val === undefined || val === null || val === "") return;
    let rendered: string;
    if (typeof val === "string") {
      rendered = truncateCodePoints(val.replace(/\s+/g, " ").trim(), 72, "…");
    } else if (typeof val === "number" || typeof val === "boolean") {
      rendered = String(val);
    } else {
      try {
        rendered = truncateCodePoints(JSON.stringify(val), 60, "…");
      } catch {
        return;
      }
    }
    if (!rendered) return;
    parts.push(`${key}=${rendered}`);
  };

  for (const key of KEY_ARG_FIELDS) {
    if (key in args) {
      used.add(key);
      appendField(key, args[key]);
    }
  }
  if (parts.length === 0) {
    for (const [key, val] of Object.entries(args)) {
      if (used.has(key)) continue;
      appendField(key, val);
      if (parts.length >= 4) break;
    }
  }
  if (parts.length === 0) return "";
  const safe = redactSecrets(parts.join(" · ")).text;
  return truncateCodePoints(safe, maxChars, "…");
}

function foldBookReadChapter(
  content: string,
  args: Record<string, unknown>,
  preserveBookNotesMaxChars: number,
): string {
  const charLen = content.length;
  // 与 hub.book_read_chapter 输出格式对齐，从文末匹配最后一段批注区，避免正文里偶现「本章批注：」时误切正文
  const noteSectionMatches = Array.from(content.matchAll(/\r?\n\r?\n本章批注：\r?\n/g));
  const lastNotesMatch =
    noteSectionMatches.length > 0 ? noteSectionMatches[noteSectionMatches.length - 1] : undefined;
  const bodyPart =
    lastNotesMatch && lastNotesMatch.index !== undefined
      ? content.slice(0, lastNotesMatch.index)
      : content;
  const notesBlockRaw =
    lastNotesMatch && lastNotesMatch.index !== undefined
      ? content.slice(lastNotesMatch.index + lastNotesMatch[0].length).trim()
      : "";

  const bodyLines = bodyPart
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const headerLine = bodyLines[0] ?? "";
  const threadLine = bodyLines.slice(1, 4).find((l) => l.startsWith("关联笔记：")) ?? null;

  // 尾部翻页/完章提示（仅取最后一行括号提示，不夹带正文段落）
  const lastBodyLine = bodyLines.length > 1 ? bodyLines[bodyLines.length - 1] ?? "" : "";
  const statusLine =
    lastBodyLine.startsWith("（") && lastBodyLine.endsWith("）") ? lastBodyLine : null;

  const idParts: string[] = [];
  const itemId = pickString(args, "item_id");
  const chapter = pickNumber(args, "chapter");
  const offsetPara = pickNumber(args, "offset_para");
  if (itemId) idParts.push(`item_id=${itemId}`);
  if (chapter !== null) idParts.push(`chapter=${chapter}`);
  if (offsetPara !== null && offsetPara > 0) idParts.push(`offset_para=${offsetPara}`);

  const lines: string[] = [
    `[已折叠历史工具返回 · hub.book_read_chapter | 原文约 ${charLen} 字]`,
  ];
  if (headerLine) lines.push(headerLine);
  if (idParts.length > 0) lines.push(`标识：${idParts.join(" · ")}`);
  if (threadLine) lines.push(threadLine);
  lines.push(
    statusLine
      ? `${statusLine}（正文已折叠，如需核对原文段落可按原参数重调 hub.book_read_chapter）`
      : "（章节正文已折叠，如需核对原文段落可按原参数重调 hub.book_read_chapter）",
  );

  // 保护本章已解锁批注与防剧透未解锁提示（尤其是对方留在本章的页边批注），避免随正文一并隐去或误计
  if (notesBlockRaw) {
    const lockedNoticeRe = /^- 另有\s+\d+\s+条对方在本章留下的批注因防剧透暂未解锁/;
    const unlockedLines: string[] = [];
    const lockedNoticeLines: string[] = [];
    for (const line of notesBlockRaw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (lockedNoticeRe.test(trimmed)) {
        lockedNoticeLines.push(trimmed);
      } else {
        unlockedLines.push(line);
      }
    }
    const unlockedRaw = unlockedLines.join("\n").trim();
    const unlockedCount = unlockedLines.filter((l) => /^- \[[^\]]+\]/.test(l.trim())).length;

    if (preserveBookNotesMaxChars > 0) {
      if (unlockedRaw) {
        const suffix =
          unlockedCount > 0
            ? `\n…（批注较长已截断，共 ${unlockedCount} 条，可按原参数重读查看全部）`
            : "\n…（批注较长已截断，可按原参数重读查看全部）";
        const keptNotes = truncateCodePoints(unlockedRaw, preserveBookNotesMaxChars, suffix);
        lines.push("本章批注：");
        lines.push(keptNotes);
        for (const notice of lockedNoticeLines) {
          lines.push(notice);
        }
      } else if (lockedNoticeLines.length > 0) {
        lines.push("本章批注：");
        for (const notice of lockedNoticeLines) {
          lines.push(notice);
        }
      }
    } else {
      if (unlockedCount > 0) {
        lines.push(`（本章附有 ${unlockedCount} 条已解锁批注，可按原参数重读查看）`);
      } else if (unlockedRaw) {
        lines.push("（本章附有批注记录，可按原参数重读查看）");
      }
      for (const notice of lockedNoticeLines) {
        lines.push(notice);
      }
    }
  }

  return lines.join("\n");
}

function foldPodcastTranscript(content: string, args: Record<string, unknown>): string {
  const charLen = content.length;
  const nonEmptyLines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const titleLine = nonEmptyLines.find((l) => l.startsWith("播客：")) ?? nonEmptyLines[0] ?? "";
  const durationLine = nonEmptyLines.find((l) => l.startsWith("时长：")) ?? null;

  const emptyWindowLine =
    nonEmptyLines.find((l) => l.includes("指定时间窗内无匹配文稿段落")) ?? null;

  // 仅从「带时间戳文稿：」正文行首提取时间戳，避免节目简介或口播正文中的 [mm:ss] 带偏区间
  const transcriptMarker = "带时间戳文稿：";
  const markerIdx = content.indexOf(transcriptMarker);
  const transcriptBody =
    markerIdx >= 0 ? content.slice(markerIdx + transcriptMarker.length) : "";
  const timestamps: string[] = [];
  if (transcriptBody) {
    const tsRe = /^\[(\d{1,2}:\d{2}(?::\d{2})?)\]/gm;
    let m: RegExpExecArray | null;
    while ((m = tsRe.exec(transcriptBody)) !== null) {
      if (m[1]) timestamps.push(m[1]);
    }
  }
  const timeRange =
    timestamps.length >= 2
      ? `[${timestamps[0]}]–[${timestamps[timestamps.length - 1]}]`
      : timestamps.length === 1
        ? `[${timestamps[0]}]`
        : null;

  const idParts: string[] = [];
  const id = pickString(args, "id");
  const page = pickNumber(args, "page");
  const startSec = pickNumber(args, "start_sec");
  const durationSec = pickNumber(args, "duration_sec");
  if (id) idParts.push(`id=${id}`);
  if (page !== null) idParts.push(`page=${page}`);
  if (startSec !== null) idParts.push(`start_sec=${startSec}`);
  if (durationSec !== null) idParts.push(`duration_sec=${durationSec}`);

  const lines: string[] = [
    `[已折叠历史工具返回 · music_listen(transcript) | 原文约 ${charLen} 字]`,
  ];
  if (titleLine) lines.push(titleLine);
  if (durationLine || timeRange) {
    const metaRow = [durationLine, timeRange ? `文稿时间段：${timeRange}` : null]
      .filter(Boolean)
      .join(" | ");
    if (metaRow) lines.push(metaRow);
  }
  if (idParts.length > 0) lines.push(`标识：${idParts.join(" · ")}`);
  lines.push(
    emptyWindowLine ??
      "（播客转写文稿已折叠，如需核对原话或听原声可按原参数重调 music_listen）",
  );
  return lines.join("\n");
}

function foldWebFetch(content: string, args: Record<string, unknown>): string {
  const charLen = content.length;
  const headLines = content
    .split(/\r?\n/)
    .slice(0, 6)
    .map((l) => l.trim())
    .filter(Boolean);
  const titleLine = headLines.find((l) => l.startsWith("标题：")) ?? null;
  const sourceLine = headLines.find((l) => l.startsWith("来源：")) ?? null;
  const fallbackUrlRaw = pickString(args, "url");
  const fallbackUrl = fallbackUrlRaw ? redactSecrets(fallbackUrlRaw).text : null;

  const lines: string[] = [`[已折叠历史工具返回 · web_fetch | 原文约 ${charLen} 字]`];
  if (titleLine) lines.push(titleLine);
  if (sourceLine) {
    lines.push(sourceLine);
  } else if (fallbackUrl) {
    lines.push(`来源：${fallbackUrl}`);
  }
  lines.push("（网页正文已折叠，如需核对细节可按此 URL 重调 web_fetch）");
  return lines.join("\n");
}

function foldBrowserMcpResult(
  toolName: string,
  content: string,
  args: Record<string, unknown>,
): string {
  const charLen = content.length;
  const headChunk = content.slice(0, 1200);
  const titleMatch = headChunk.match(/^(?:标题|title|page\s*title)\s*[:：]\s*(.+)$/im);
  const urlLineMatch = headChunk.match(/^(?:链接|来源|url|page\s*url)\s*[:：]\s*(https?:\/\/\S+)/im);

  const title = titleMatch?.[1]?.trim()
    ? truncateCodePoints(titleMatch[1].trim(), 100, "…")
    : null;
  // 仅采信显式 URL 字段或调用入参 url，避免误抓页头静态资源链接当作页面地址
  const rawUrl = urlLineMatch?.[1]?.trim() ?? pickString(args, "url") ?? null;
  const url = rawUrl ? redactSecrets(rawUrl).text : null;

  const argHint = formatCompactArgs(args, 140);
  const lines: string[] = [`[已折叠历史工具返回 · ${toolName} | 原文约 ${charLen} 字]`];
  if (title) lines.push(`标题：${title}`);
  if (url) lines.push(`URL：${truncateCodePoints(url, 160, "…")}`);
  if (argHint && (!url || !argHint.includes(url))) {
    lines.push(`参数：${argHint}`);
  }
  if (!title && !url) {
    const preview = singleLinePreview(content, 100);
    if (preview) lines.push(`开头预览：${preview}`);
  }
  lines.push(`（页面正文/快照已折叠，如需查看细节可重新调用 ${toolName}）`);
  return lines.join("\n");
}

function foldToolSearch(content: string, args: Record<string, unknown>): string {
  const charLen = content.length;
  const rawQuery = pickString(args, "query");
  const queryLabel = !rawQuery || rawQuery === "*" ? "全部目录" : rawQuery;

  const toolNames: string[] = [];
  const seen = new Set<string>();
  const toolLineRe = /^- ([a-zA-Z0-9_.\-:]+)\s+\([^)]+\):/gm;
  let m: RegExpExecArray | null;
  while ((m = toolLineRe.exec(content)) !== null) {
    const name = m[1];
    if (name && !seen.has(name)) {
      seen.add(name);
      toolNames.push(name);
    }
  }

  const isMiss = toolNames.length === 0 && content.includes("未找到匹配");
  const lines: string[] = [`[已折叠历史工具返回 · tool_search | 原文约 ${charLen} 字]`];
  if (toolNames.length > 0) {
    const MAX_LISTED = 64;
    const listed =
      toolNames.length > MAX_LISTED
        ? `${toolNames.slice(0, MAX_LISTED).join(", ")} 等共 ${toolNames.length} 个`
        : toolNames.join(", ");
    lines.push(`检索词：${queryLabel} | 命中工具（${toolNames.length}）：${listed}`);
  } else {
    const firstLine = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    lines.push(
      `检索词：${queryLabel}${firstLine ? ` | ${truncateCodePoints(firstLine, 120, "…")}` : ""}`,
    );
  }
  lines.push(
    isMiss
      ? "（已省略可用工具速览，可换关键词或留空 query 重调 tool_search）"
      : "（已省略工具参数规范，需要参数详情时可重新调用 tool_search）",
  );
  return lines.join("\n");
}

function foldMemorySchema(content: string): string {
  const charLen = content.length;
  const subdirsMatch = content.match(/# 当前已有自定义子目录\s*\n+([\s\S]*)$/);
  const subdirsBody = subdirsMatch?.[1]?.trim() ?? "";

  const lines: string[] = [
    `[已折叠历史工具返回 · memory_schema | 原文约 ${charLen} 字]`,
    "已查阅记忆整理与写卡规范（含命名、Frontmatter、冷热与归档规则；如需核对细则可重新调用 memory_schema）",
  ];
  if (subdirsBody) {
    lines.push(
      `当前已有自定义子目录：${singleLinePreview(subdirsBody, 240)}`,
    );
  }
  return lines.join("\n");
}

function foldGenericFallback(
  toolName: string,
  content: string,
  args: Record<string, unknown>,
  isError: boolean,
): string {
  const charLen = content.length;
  const argHint = formatCompactArgs(args, 180);
  const preview = singleLinePreview(content, isError ? 240 : 120);
  const tag = isError ? "已折叠历史工具报错" : "已折叠历史工具返回";
  const lines: string[] = [`[${tag} · ${toolName} | 原文约 ${charLen} 字]`];
  if (argHint) lines.push(`参数：${argHint}`);
  if (preview) lines.push(`${isError ? "报错开头" : "开头预览"}：${preview}`);
  lines.push(
    isError
      ? `（过长报错正文已折叠，如需排查细节可按原参数重新调用 ${toolName}）`
      : `（正文已折叠，如需核对细节可按原参数重新调用 ${toolName}）`,
  );
  return lines.join("\n");
}

/**
 * 将跨轮历史中的单条 `tool_result` 确定性折叠为紧凑存根（纯函数、零副作用）：
 * - 数据库 `events` 原文保持不变，仅作用于发往模型的 Segment 2 历史视图；
 * - 若生成的存根不比原文更短，则保留原文，绝不越折越长。
 */
export function foldHistoricalToolResult(input: FoldHistoricalToolResultInput): string {
  const { content, isError } = input;
  if (!content || !content.trim()) return content;

  const cfg = mergeToolResultFoldingConfig(input.config);
  if (!cfg.enabled) return content;

  const { toolName, args } = resolveEffectiveToolCall(
    input.rawToolName,
    input.rawArgs,
    input.fallbackCall,
  );
  const charLen = content.length;

  // 报错返回：短报错完整保留，避免忘掉失败原因；仅极端超长报错按兜底阈值折叠
  if (isError) {
    if (charLen <= cfg.fallbackCharThreshold) return content;
    const stub = foldGenericFallback(toolName, content, args, true);
    return stub.length < charLen ? stub : content;
  }

  // 明确受保护的写入/批注/纸条/进度/回执类工具，绝不折叠
  if (PROTECTED_RESULT_TOOLS.has(toolName)) {
    return content;
  }

  // Spec 14 §4.2：主动 read 的 `lessons/*` 短卡（<= 1500 字）显式豁免通用折叠，确保经验在整场会话历史中保持完整可读
  if (
    toolName === "read" &&
    charLen <= LESSON_READ_FOLD_EXEMPT_MAX_CHARS &&
    extractLessonPathFromReadTool(args, content) !== null
  ) {
    return content;
  }

  // 第一层：必折「过眼原料 / 说明书」类（达到 alwaysFoldMinChars 即折，不受 2000 字兜底限制）
  let candidate: string | null = null;
  if (charLen >= cfg.alwaysFoldMinChars) {
    if (toolName === "hub.book_read_chapter") {
      candidate = foldBookReadChapter(content, args, cfg.preserveBookNotesMaxChars);
    } else if (isPodcastTranscriptOutput(toolName, args, content)) {
      candidate = foldPodcastTranscript(content, args);
    } else if (toolName === "web_fetch") {
      candidate = foldWebFetch(content, args);
    } else if (isBrowserContentMcpTool(toolName)) {
      candidate = foldBrowserMcpResult(toolName, content, args);
    } else if (toolName === "tool_search") {
      candidate = foldToolSearch(content, args);
    } else if (toolName === "memory_schema") {
      candidate = foldMemorySchema(content);
    }
  }

  // 第二层：通用超长兜底（read / fs_read / chat_history / grep / bash / web_search / 其他 MCP 等）
  if (candidate === null && charLen > cfg.fallbackCharThreshold) {
    candidate = foldGenericFallback(toolName, content, args, false);
  }

  if (candidate !== null && candidate.length < charLen) {
    return candidate;
  }
  return content;
}
