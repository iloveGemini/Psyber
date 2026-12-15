import { addCalendarDays, localDateStartMs, localDateTime, type Clock } from "../core/clock.ts";
import { redactSecrets } from "../core/redact.ts";
import { formatCinemaRelayContent } from "../core/cinema_format.ts";
import { parseMessageBlocks, renderBlocksReadable } from "../expression/express.ts";
import type { EventStore, StoredEvent } from "../store/events.ts";
import type { ToolRegistry } from "../tools/registry.ts";

export const DEFAULT_CHAT_HISTORY_LIMIT = 15;
export const MAX_CHAT_HISTORY_LIMIT = 40;
export const DEFAULT_CHAT_HISTORY_MAX_CHARS = 6_000;
export const MIN_CHAT_HISTORY_MAX_CHARS = 500;
export const MAX_CHAT_HISTORY_MAX_CHARS = 12_000;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidCalendarDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m! - 1 &&
    dt.getUTCDate() === d
  );
}

function clampLimit(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_CHAT_HISTORY_LIMIT;
  return Math.max(1, Math.min(MAX_CHAT_HISTORY_LIMIT, Math.floor(raw)));
}

function clampMaxChars(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_CHAT_HISTORY_MAX_CHARS;
  return Math.max(
    MIN_CHAT_HISTORY_MAX_CHARS,
    Math.min(MAX_CHAT_HISTORY_MAX_CHARS, Math.floor(raw)),
  );
}

function formatMediaMarkers(metadata: Record<string, unknown> | null): string {
  if (!metadata) return "";
  const tags: string[] = [];
  const voice = metadata.voiceClip as
    | { mediaHash?: unknown; durationSec?: unknown; source?: unknown }
    | undefined;
  if (voice && typeof voice === "object") {
    const sec =
      typeof voice.durationSec === "number" && Number.isFinite(voice.durationSec)
        ? Math.max(1, Math.round(voice.durationSec))
        : null;
    const kindLabel = voice.source === "system_audio" ? "电脑音频" : "语音";
    const hash =
      typeof voice.mediaHash === "string" && /^[a-f0-9]{64}$/i.test(voice.mediaHash.trim())
        ? voice.mediaHash.trim().toLowerCase()
        : null;
    tags.push(sec !== null ? `[${kindLabel} ${sec}秒]` : `[${kindLabel}]`);
    if (hash) {
      tags.push(`(media:${hash})`);
    }
  }
  const video = metadata.videoClip as { durationSec?: unknown } | undefined;
  if (video && typeof video === "object") {
    const sec =
      typeof video.durationSec === "number" && Number.isFinite(video.durationSec)
        ? Math.max(1, Math.round(video.durationSec))
        : null;
    tags.push(sec !== null ? `[短视频 ${sec}秒]` : "[短视频]");
  }
  const attachments = Array.isArray(metadata.attachments)
    ? metadata.attachments.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];
  if (attachments.length > 0 && !video) {
    tags.push(attachments.length === 1 ? "[图片]" : `[图片 ×${attachments.length}]`);
  }
  const stickerId = typeof metadata.stickerId === "string" ? metadata.stickerId.trim() : "";
  if (stickerId) {
    tags.push(`[贴纸: ${stickerId}]`);
  }
  const digest = typeof metadata.attachmentDigest === "string" ? metadata.attachmentDigest.trim() : "";
  if (digest && tags.length > 0) {
    tags.push(`摘要：${redactSecrets(digest).text}`);
  }
  const cinemaDigest = typeof metadata.cinemaDigest === "string" ? metadata.cinemaDigest.trim() : "";
  if (cinemaDigest) {
    const snap = metadata.cinemaSnapshot as { progress?: unknown } | undefined;
    const prog =
      snap && typeof snap.progress === "string" ? snap.progress.split("/")[0]?.trim() ?? "" : "";
    tags.push(
      prog
        ? `[伴看 ${prog} · 剧情摘要：${redactSecrets(cinemaDigest).text}]`
        : `[伴看剧情摘要：${redactSecrets(cinemaDigest).text}]`,
    );
  }
  return tags.join(" ");
}

function formatEventLine(
  ev: StoredEvent,
  timeZone: string,
  tag?: string,
): string {
  const time = localDateTime(ev.createdAt, timeZone);
  if (ev.kind === "cinema_relay") {
    const badge = tag ? ` · ${tag}` : "";
    const relayText = formatCinemaRelayContent(ev.content, ev.metadata) || "（空伴看前情）";
    return `[#${ev.seq} · ${time} · 伴看前情${badge}] ${relayText}`;
  }
  const who = ev.role === "user" ? "对方" : "我";
  const kindSuffix =
    ev.kind === "door_note"
      ? " · 门缝纸条"
      : ev.kind === "wake"
        ? " · 主动招呼"
        : "";
  const badge = tag ? ` · ${tag}` : "";

  // 严格守住双向撤回不对称性：用户撤回绝不暴露原文；自身撤回保留原文并标注；绝不输出 thinking
  const blocks = parseMessageBlocks(ev.metadata?.blocks);
  const hasRichBlocks = Boolean(blocks && blocks.some((b) => b.type !== "text"));
  const resolvedText = hasRichBlocks
    ? redactSecrets(renderBlocksReadable(blocks!)).text.trim()
    : redactSecrets(ev.content).text.trim();

  let body: string;
  if (ev.status === "retracted") {
    if (ev.role === "user") {
      body = "（对方撤回了一条消息）";
    } else {
      body = `${resolvedText}（我后来撤回了这条消息）`;
    }
  } else {
    let mediaPart = formatMediaMarkers(ev.metadata);
    // 兼容旧版未带 blocks 但含 expressions[].sticker 的助手贴纸消息
    if (!hasRichBlocks && ev.role === "assistant" && Array.isArray(ev.metadata?.expressions)) {
      const exprStickers = (
        ev.metadata.expressions as Array<{ sticker?: { id?: unknown; label?: unknown } }>
      )
        .map((ex) => {
          const label =
            typeof ex?.sticker?.label === "string" && ex.sticker.label.trim()
              ? ex.sticker.label.trim()
              : typeof ex?.sticker?.id === "string" && ex.sticker.id.trim()
                ? ex.sticker.id.trim()
                : "";
          return label ? `[贴纸: ${label}]` : "";
        })
        .filter(Boolean);
      if (exprStickers.length > 0) {
        mediaPart = mediaPart ? `${mediaPart} ${exprStickers.join(" ")}` : exprStickers.join(" ");
      }
    }
    body =
      resolvedText && mediaPart
        ? `${resolvedText} ${mediaPart}`
        : resolvedText || mediaPart || "（空消息）";
  }

  return `[#${ev.seq} · ${time} · ${who}${kindSuffix}${badge}] ${body}`;
}

function truncateOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[对话历史输出已截断，原始长度 ${text.length} 字符，可缩小日期范围或降低 limit]`;
}

export interface RegisterChatHistoryToolDeps {
  events: EventStore;
  clock: Clock;
}

/**
 * 注册 Tier 3 只读原始对话回查工具 `chat_history`：
 * - 不直接暴露 psyber.sqlite，经由 EventStore + event_fts 安全检索；
 * - 支持按内容搜索（精准优先 + CJK 2-gram 模糊匹配）、按日期/区间查看、以及按 #seq 展开前后上下文；
 * - 严格过滤 deleted，守住用户撤回不对称性，剥除历史 thinking 并脱敏输出。
 */
export function registerChatHistoryTool(
  registry: ToolRegistry,
  deps: RegisterChatHistoryToolDeps,
): void {
  const { events, clock } = deps;

  registry.register({
    name: "chat_history",
    tier: 3,
    security: "auto",
    description:
      "只读翻查过去的原始对话记录：支持按关键词/模糊内容搜索（query）、按本地日期或区间查看（date 或 from/to，可与 query 组合），以及按消息编号展开前后对话上下文（around_seq）。",
    tags: ["chat", "history", "search", "events", "对话", "原话", "历史", "聊天记录", "回查"],
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "可选：按内容搜索（支持空格多词与中文模糊匹配）",
        },
        date: {
          type: "string",
          description: "可选：查指定单日的对话（YYYY-MM-DD，按本地时区）",
        },
        from: {
          type: "string",
          description: "可选：起始日期（YYYY-MM-DD，含当天）",
        },
        to: {
          type: "string",
          description: "可选：结束日期（YYYY-MM-DD，含当天）",
        },
        around_seq: {
          type: "integer",
          description: "可选：展开某条消息（结果里的 #seq 编号）前后若干条对话上下文",
        },
        role: {
          type: "string",
          enum: ["all", "user", "assistant"],
          description: "可选：过滤发言方（all 全部，user 对方，assistant 我；默认 all）",
        },
        limit: {
          type: "integer",
          description: "可选：最多返回条数（1–40，默认 15；around_seq 模式下表示前后各展开条数的一半上限）",
        },
        maxChars: {
          type: "integer",
          description: "可选：输出最大字符数（500–12000，默认 6000）",
        },
      },
    },
    guard: async (args) => {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const date = typeof args.date === "string" ? args.date.trim() : "";
      const from = typeof args.from === "string" ? args.from.trim() : "";
      const to = typeof args.to === "string" ? args.to.trim() : "";
      const aroundSeq = args.around_seq;

      if (aroundSeq !== undefined) {
        if (typeof aroundSeq !== "number" || !Number.isInteger(aroundSeq) || aroundSeq < 1) {
          return { ok: false, reason: "around_seq 必须为正整数（消息的 #seq 编号）。" };
        }
        return { ok: true };
      }

      if (!query && !date && !from && !to) {
        return {
          ok: false,
          reason: "请至少提供 query、date、from/to 或 around_seq 之一。",
        };
      }
      if (date && !isValidCalendarDate(date)) {
        return { ok: false, reason: `date 格式非法（须为 YYYY-MM-DD）：${date}` };
      }
      if (from && !isValidCalendarDate(from)) {
        return { ok: false, reason: `from 格式非法（须为 YYYY-MM-DD）：${from}` };
      }
      if (to && !isValidCalendarDate(to)) {
        return { ok: false, reason: `to 格式非法（须为 YYYY-MM-DD）：${to}` };
      }
      if (from && to && from > to) {
        return { ok: false, reason: `起始日期 ${from} 不能晚于结束日期 ${to}。` };
      }
      if (args.role !== undefined && args.role !== "all" && args.role !== "user" && args.role !== "assistant") {
        return { ok: false, reason: `不支持的 role：${String(args.role)}（仅支持 all / user / assistant）。` };
      }
      return { ok: true };
    },
    execute: async (args) => {
      const tz = clock.timeZone;
      const maxChars = clampMaxChars(args.maxChars);
      const limit = clampLimit(args.limit);

      if (typeof args.around_seq === "number" && Number.isInteger(args.around_seq)) {
        const targetSeq = args.around_seq;
        const half = Math.max(1, Math.min(20, Math.floor(limit / 2)));
        const items = events.listChatHistoryAroundSeq(targetSeq, { before: half, after: half });
        if (items.length === 0) {
          return { ok: true, output: `未找到 #${targetSeq} 附近的对话记录。` };
        }
        const lines = items.map((ev) =>
          formatEventLine(ev, tz, ev.seq === targetSeq ? "定位" : undefined),
        );
        const header = `已展开 #${targetSeq} 前后共 ${items.length} 条对话：`;
        return {
          ok: true,
          output: truncateOutput(`${header}\n${lines.join("\n")}`, maxChars),
        };
      }

      const query = typeof args.query === "string" ? args.query.trim() : "";
      const date = typeof args.date === "string" ? args.date.trim() : "";
      const from = typeof args.from === "string" ? args.from.trim() : "";
      const to = typeof args.to === "string" ? args.to.trim() : "";
      const role =
        args.role === "user" || args.role === "assistant" ? args.role : "all";

      let fromMs: number | undefined;
      let toMs: number | undefined;
      if (date) {
        fromMs = localDateStartMs(date, tz);
        toMs = localDateStartMs(addCalendarDays(date, 1), tz);
      } else {
        if (from) fromMs = localDateStartMs(from, tz);
        if (to) toMs = localDateStartMs(addCalendarDays(to, 1), tz);
      }

      const { hits, totalCount } = events.searchChatHistory({
        ...(query ? { query } : {}),
        ...(fromMs !== undefined ? { fromMs } : {}),
        ...(toMs !== undefined ? { toMs } : {}),
        role,
        limit,
      });

      if (hits.length === 0) {
        const descParts: string[] = [];
        if (query) descParts.push(`关键词「${query}」`);
        if (date) descParts.push(`日期 ${date}`);
        else if (from || to) descParts.push(`日期区间 ${from || "..."} ~ ${to || "..."}`);
        return {
          ok: true,
          output: `未找到匹配 ${descParts.join("、")} 的历史对话。`,
        };
      }

      const lines = hits.map((h) =>
        formatEventLine(
          h.event,
          tz,
          h.matchType === "fuzzy" ? "模糊命中" : undefined,
        ),
      );
      const moreHint =
        !query && totalCount > hits.length
          ? `（该时段共 ${totalCount} 条，仅展示前 ${hits.length} 条；可缩小日期或传入 query 精查）`
          : "";
      const header = `找到 ${hits.length} 条历史对话${moreHint}（可用 around_seq 展开任一条前后上下文）：`;
      return {
        ok: true,
        output: truncateOutput(`${header}\n${lines.join("\n")}`, maxChars),
      };
    },
  });
}
