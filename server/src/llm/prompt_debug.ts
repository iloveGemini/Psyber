import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ChatMessage, ChatStreamRequest, ChatUserContent } from "./client.ts";
import { noopLogger, sanitizeLogError, type RuntimeLogger } from "../core/logger.ts";

export type PromptDebugMode = "off" | "file" | "wire" | "console";

export interface PromptDebugConfig {
  mode: PromptDebugMode;
  dir: string;
  includeFullTools: boolean;
}

export interface ChatPromptDebugMeta {
  provider: string;
  modelId: string;
  api?: string;
}

export interface DecisionPromptDebugMeta {
  modelId: string;
  url: string;
}

export interface PromptDebugResult {
  filePath?: string;
  wireHook?: (payload: unknown) => void;
}

export interface PromptDebugOptions {
  env?: Record<string, string | undefined>;
  now?: Date;
  log?: (line: string) => void;
  logger?: RuntimeLogger;
}

let requestSeq = 0;

function defaultPromptDebugDir(): string {
  return process.platform === "win32"
    ? path.join(os.tmpdir(), "psyber-prompts")
    : "/tmp/psyber-prompts";
}

function isTruthyFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

export function resolvePromptDebugConfig(
  env: Record<string, string | undefined> = process.env,
): PromptDebugConfig {
  const raw = (env.PSYBER_DEBUG_PROMPT ?? "").trim().toLowerCase();
  let mode: PromptDebugMode = "off";
  if (raw === "1" || raw === "true" || raw === "yes" || raw === "on" || raw === "file") {
    mode = "file";
  } else if (raw === "wire" || raw === "raw" || raw === "payload") {
    mode = "wire";
  } else if (raw === "console" || raw === "stdout" || raw === "stderr") {
    mode = "console";
  }

  const customDir = env.PSYBER_DEBUG_PROMPT_DIR?.trim();
  const dir = customDir
    ? customDir.startsWith("~/")
      ? path.join(os.homedir(), customDir.slice(2))
      : path.resolve(customDir)
    : defaultPromptDebugDir();

  return {
    mode,
    dir,
    includeFullTools: isTruthyFlag(env.PSYBER_DEBUG_PROMPT_TOOLS),
  };
}

function formatTimestampForFilename(date: Date): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return [
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    `${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`,
  ].join("T");
}

function formatLocalIsoTimestamp(date: Date): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  const tzOffset = `${sign}${pad(Math.floor(absMin / 60))}:${pad(absMin % 60)}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${tzOffset}`;
}

function sanitizeFilenameSegment(raw: string): string {
  return (
    raw
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 60) || "model"
  );
}

function formatUserContent(content: ChatUserContent): string {
  if (typeof content === "string") return content;
  return content
    .map((part) => {
      if (part.type === "text") return part.text;
      if (part.type === "audio") return `[audio: ${part.mimeType}, ${part.data.length} chars base64]`;
      if (part.type === "video") return `[video: ${part.mimeType}, ${part.data.length} chars base64]`;
      return `[image: ${part.mimeType}, ${part.data.length} chars base64]`;
    })
    .join("\n");
}

function formatMessageSection(msg: ChatMessage, index: number): string {
  const ts = msg.timestamp ? formatLocalIsoTimestamp(new Date(msg.timestamp)) : "n/a";
  if (msg.role === "user") {
    return `### [${index + 1}] user (${ts})\n\n${formatUserContent(msg.content)}`;
  }

  if (msg.role === "assistant") {
    const parts: string[] = [`### [${index + 1}] assistant (${ts})`];
    if (msg.thinking) {
      parts.push(`\n<thinking chars="${msg.thinking.length}">\n${msg.thinking}\n</thinking>`);
    }
    if (msg.content) {
      parts.push(`\n${msg.content}`);
    }
    if (msg.toolCalls && msg.toolCalls.length > 0) {
      const renderedCalls = msg.toolCalls
        .map(
          (tc) =>
            `- \`${tc.name}\` (id=${tc.id})\n\`\`\`json\n${JSON.stringify(tc.arguments, null, 2)}\n\`\`\``,
        )
        .join("\n");
      parts.push(`\n**Tool Calls (${msg.toolCalls.length})**\n${renderedCalls}`);
    }
    return parts.join("\n");
  }

  const imageLines =
    msg.images && msg.images.length > 0
      ? `\n\n${msg.images.map((img) => `[image: ${img.mimeType}, ${img.data.length} chars base64]`).join("\n")}`
      : "";
  const audioLines =
    msg.audios && msg.audios.length > 0
      ? `\n\n${msg.audios.map((aud) => `[audio: ${aud.mimeType}, ${aud.data.length} chars base64]`).join("\n")}`
      : "";
  const videoLines =
    msg.videos && msg.videos.length > 0
      ? `\n\n${msg.videos.map((vid) => `[video: ${vid.mimeType}, ${vid.data.length} chars base64]`).join("\n")}`
      : "";
  return [
    `### [${index + 1}] toolResult: \`${msg.toolName}\` (callId=${msg.toolCallId}, isError=${msg.isError}, ${ts})`,
    "",
    msg.content + imageLines + audioLines + videoLines,
  ].join("\n");
}

function estimateMessagesChars(messages: ChatMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        total += msg.content.length;
      } else {
        for (const part of msg.content) {
          if (part.type === "text") total += part.text.length;
        }
      }
    } else if (msg.role === "assistant") {
      total += msg.content.length;
      if (msg.thinking) total += msg.thinking.length;
      if (msg.toolCalls) {
        total += JSON.stringify(msg.toolCalls).length;
      }
    } else {
      total += msg.content.length;
    }
  }
  return total;
}

function countImages(messages: ChatMessage[]): number {
  let count = 0;
  for (const msg of messages) {
    if (msg.role === "user" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === "image") count++;
      }
    } else if (msg.role === "toolResult" && msg.images) {
      count += msg.images.length;
    }
  }
  return count;
}

function lastUserPreview(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === "user") {
      const text = formatUserContent(msg.content).replace(/\s+/g, " ").trim();
      if (!text) return "";
      return text.length > 60 ? `${text.slice(0, 60)}…` : text;
    }
  }
  return "";
}

export function formatChatPromptMarkdown(
  meta: ChatPromptDebugMeta,
  request: ChatStreamRequest,
  includeFullTools: boolean,
  now: Date = new Date(),
  seq = 0,
): string {
  const sysChars = request.systemPrompt.length;
  const msgChars = estimateMessagesChars(request.messages);
  const imageCount = countImages(request.messages);

  const lines: string[] = [
    `# LLM Prompt Debug #${String(seq).padStart(4, "0")}`,
    "",
    `- **Time**: ${formatLocalIsoTimestamp(now)}`,
    `- **Model**: \`${meta.provider}/${meta.modelId}\`${meta.api ? ` (api=\`${meta.api}\`)` : ""}`,
    `- **Session**: \`${request.sessionId ?? "none"}\``,
    `- **Params**: temperature=${request.temperature ?? "default"}, maxTokens=${request.maxTokens ?? "default"}, thinking=${request.thinkingLevel ?? "default"}`,
    `- **Stats**: systemPrompt=${sysChars} chars, messages=${request.messages.length} (${msgChars} text chars${imageCount > 0 ? `, ${imageCount} images` : ""}), tools=${request.tools.length}`,
    "",
    `## System Prompt (${sysChars} chars)`,
    "",
    request.systemPrompt || "(empty)",
    "",
    `## Messages (${request.messages.length})`,
    "",
  ];

  if (request.messages.length === 0) {
    lines.push("(empty)");
  } else {
    lines.push(request.messages.map((m, i) => formatMessageSection(m, i)).join("\n\n"));
  }

  lines.push("", `## Tools (${request.tools.length})`, "");
  if (request.tools.length === 0) {
    lines.push("(none)");
  } else if (includeFullTools) {
    lines.push("```json", JSON.stringify(request.tools, null, 2), "```");
  } else {
    lines.push(request.tools.map((t) => `- \`${t.name}\``).join("\n"));
    lines.push("", "_Set `PSYBER_DEBUG_PROMPT_TOOLS=1` to include full tool schemas._");
  }

  return `${lines.join("\n")}\n`;
}

/**
 * 递归清洗原始 HTTP 请求体中的 base64 图片长串，避免 wire dump 膨胀。
 */
export function sanitizeWirePayload(value: unknown, keyName?: string): unknown {
  if (typeof value === "string") {
    if (value.startsWith("data:") && value.includes(";base64,") && value.length > 256) {
      const header = value.slice(0, value.indexOf(";base64,"));
      return `[${header};base64, ${value.length} chars omitted]`;
    }
    if (
      (keyName === "data" || keyName === "b64_json" || keyName === "bytesBase64Encoded") &&
      value.length > 512 &&
      /^[A-Za-z0-9+/=\r\n]+$/.test(value.slice(0, 128))
    ) {
      return `[base64 data, ${value.length} chars omitted]`;
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeWirePayload(item));
  }

  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeWirePayload(v, k);
    }
    return out;
  }

  return value;
}

function sanitizeDebugUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
    }
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (/(?:key|token|auth|secret|password|sig)/i.test(key)) {
        parsed.searchParams.set(key, "[REDACTED]");
      }
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export function debugLogChatPrompt(
  meta: ChatPromptDebugMeta,
  request: ChatStreamRequest,
  opts: PromptDebugOptions = {},
): PromptDebugResult {
  const cfg = resolvePromptDebugConfig(opts.env);
  if (cfg.mode === "off") return {};

  const now = opts.now ?? new Date();
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const logger = opts.logger ?? noopLogger;
  const seq = ++requestSeq;
  const seqStr = String(seq).padStart(4, "0");

  try {
    const markdown = formatChatPromptMarkdown(meta, request, cfg.includeFullTools, now, seq);

    if (cfg.mode === "console") {
      log(markdown);
      return {};
    }

    mkdirSync(cfg.dir, { recursive: true, mode: 0o700 });
    const baseName = `${formatTimestampForFilename(now)}_${seqStr}_${sanitizeFilenameSegment(meta.modelId)}`;
    const filePath = path.join(cfg.dir, `${baseName}.md`);
    writeFileSync(filePath, markdown, { encoding: "utf8", mode: 0o600 });

    const sysChars = request.systemPrompt.length;
    const msgChars = estimateMessagesChars(request.messages);
    const preview = lastUserPreview(request.messages);
    const summaryParts = [
      `[psyber:prompt-debug] #${seqStr}`,
      `${meta.provider}/${meta.modelId}`,
      `sys=${sysChars}c`,
      `msgs=${request.messages.length}(${msgChars}c)`,
      `tools=${request.tools.length}`,
      ...(preview ? [`lastUser="${preview}"`] : []),
      `-> ${filePath}`,
    ];
    log(summaryParts.join(" | "));

    if (cfg.mode === "wire") {
      const wirePath = path.join(cfg.dir, `${baseName}.wire.json`);
      return {
        filePath,
        wireHook: (payload: unknown) => {
          try {
            const sanitized = sanitizeWirePayload(payload);
            writeFileSync(wirePath, `${JSON.stringify(sanitized, null, 2)}\n`, {
              encoding: "utf8",
              mode: 0o600,
            });
            log(`[psyber:prompt-debug] #${seqStr} wire payload -> ${wirePath}`);
          } catch (err) {
            const s = sanitizeLogError(err);
            logger.warn("llm", "llm.prompt_debug_failed", "写入 prompt-debug wire 文件失败", {
              code: s.code ?? s.name,
              meta: { error: s },
            });
          }
        },
      };
    }

    return { filePath };
  } catch (err) {
    const s = sanitizeLogError(err);
    logger.warn("llm", "llm.prompt_debug_failed", "导出对话 prompt-debug 快照失败", {
      code: s.code ?? s.name,
      meta: { error: s },
    });
    return {};
  }
}

export function debugLogDecisionPrompt(
  meta: DecisionPromptDebugMeta,
  payload: { model: string; input: string; questions: Record<string, Record<string, unknown>> },
  opts: PromptDebugOptions = {},
): PromptDebugResult {
  const cfg = resolvePromptDebugConfig(opts.env);
  if (cfg.mode === "off") return {};

  const now = opts.now ?? new Date();
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const logger = opts.logger ?? noopLogger;
  const seq = ++requestSeq;
  const seqStr = String(seq).padStart(4, "0");
  const safeUrl = sanitizeDebugUrl(meta.url);

  try {
    const qCount = Object.keys(payload.questions).length;
    const markdown = [
      `# Decision Prompt Debug #${seqStr}`,
      "",
      `- **Time**: ${formatLocalIsoTimestamp(now)}`,
      `- **Model**: \`${meta.modelId}\``,
      `- **Endpoint**: \`${safeUrl}\``,
      `- **Stats**: input=${payload.input.length} chars, questions=${qCount}`,
      "",
      `## Input (${payload.input.length} chars)`,
      "",
      payload.input || "(empty)",
      "",
      `## Questions (${qCount})`,
      "",
      "```json",
      JSON.stringify(payload.questions, null, 2),
      "```",
      "",
    ].join("\n");

    if (cfg.mode === "console") {
      log(markdown);
      return {};
    }

    mkdirSync(cfg.dir, { recursive: true, mode: 0o700 });
    const baseName = `${formatTimestampForFilename(now)}_${seqStr}_decision_${sanitizeFilenameSegment(meta.modelId)}`;
    const filePath = path.join(cfg.dir, `${baseName}.md`);
    writeFileSync(filePath, markdown, { encoding: "utf8", mode: 0o600 });

    log(
      `[psyber:prompt-debug] #${seqStr} | decision/${meta.modelId} | input=${payload.input.length}c | questions=${qCount} -> ${filePath}`,
    );

    if (cfg.mode === "wire") {
      const wirePath = path.join(cfg.dir, `${baseName}.wire.json`);
      const sanitized = sanitizeWirePayload(payload);
      writeFileSync(wirePath, `${JSON.stringify(sanitized, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      log(`[psyber:prompt-debug] #${seqStr} wire payload -> ${wirePath}`);
    }

    return { filePath };
  } catch (err) {
    const s = sanitizeLogError(err);
    logger.warn("llm", "llm.prompt_debug_failed", "导出决策 prompt-debug 快照失败", {
      code: s.code ?? s.name,
      meta: { error: s },
    });
    return {};
  }
}
