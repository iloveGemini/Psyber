import crypto from "node:crypto";
import type { Api, AssistantMessage, Message, Model } from "@earendil-works/pi-ai";
import type { JsonObject } from "@earendil-works/pi-ai";

import type {
  ChatAudioContent,
  ChatImageContent,
  ChatMessage,
  ChatTextContent,
  ChatVideoContent,
} from "./client.ts";

export type MediaWireItem =
  | { kind: "audio"; item: ChatAudioContent }
  | { kind: "video"; item: ChatVideoContent };

export function normalizeAudioMimeType(mimeType: string): string {
  const clean = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!clean) return "audio/mp4";
  if (clean === "audio/m4a" || clean === "audio/x-m4a") return "audio/mp4";
  if (clean === "audio/x-wav") return "audio/wav";
  if (clean === "audio/mp3") return "audio/mpeg";
  return clean;
}

export function normalizeVideoMimeType(mimeType: string): string {
  const clean = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!clean) return "video/mp4";
  if (clean === "video/x-m4v") return "video/mp4";
  return clean;
}

export function toOpenAiAudioFormat(mimeType: string): string {
  const norm = normalizeAudioMimeType(mimeType);
  if (norm === "audio/wav") return "wav";
  if (norm === "audio/mpeg") return "mp3";
  if (norm === "audio/ogg") return "ogg";
  if (norm === "audio/flac") return "flac";
  if (norm === "audio/aac") return "aac";
  // OpenRouter 与多数 OpenAI-compat 音频端点对 AAC/M4A 音频使用 "m4a"
  return "m4a";
}

export function audioMimeToShortFormat(mimeType: string): string {
  const norm = normalizeAudioMimeType(mimeType);
  if (norm === "audio/wav") return "wav";
  if (norm === "audio/mpeg") return "mp3";
  if (norm === "audio/mp4" || norm === "audio/aac") return "m4a";
  if (norm === "audio/ogg") return "ogg";
  if (norm === "audio/flac") return "flac";
  if (norm === "audio/webm") return "webm";
  const slash = norm.indexOf("/");
  return slash >= 0 ? norm.slice(slash + 1) : norm;
}

export interface PreparedMediaWireMessages {
  messages: Message[];
  mediaByToken: Map<string, MediaWireItem>;
  /** 向下兼容旧测试：仅含音频占位符映射 */
  audioByToken: Map<string, ChatAudioContent>;
}

/**
 * 将 Psyber 内部 ChatMessage[] 转换为 @earendil-works/pi-ai 的 Message[]：
 * - 图片直接交给 pi-ai 原生处理（pi-ai 会根据 model.input 自动对纯文本模型降级）；
 * - 音频与视频块通过单轮随机 nonce 占位符暂存至 mediaByToken，在 onPayload 钩子中按底层协议原位替换，
 *   避免历史消息或工具结果含多模态块时错位或与正文碰撞。
 */
export function prepareMediaWireMessages(
  messages: ChatMessage[],
  model: Model<Api>,
): PreparedMediaWireMessages {
  const out: Message[] = [];
  const mediaByToken = new Map<string, MediaWireItem>();
  const audioByToken = new Map<string, ChatAudioContent>();
  const nonce = crypto.randomBytes(6).toString("hex");
  let mediaSeq = 0;

  const allocAudioToken = (audio: ChatAudioContent): string => {
    const token = `__PSYBER_AUDIO_${nonce}_${mediaSeq++}__`;
    mediaByToken.set(token, { kind: "audio", item: audio });
    audioByToken.set(token, audio);
    return token;
  };

  const allocVideoToken = (video: ChatVideoContent): string => {
    const token = `__PSYBER_VIDEO_${nonce}_${mediaSeq++}__`;
    mediaByToken.set(token, { kind: "video", item: video });
    return token;
  };

  for (let idx = 0; idx < messages.length; idx++) {
    const msg = messages[idx]!;
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        out.push({ role: "user", content: msg.content, timestamp: msg.timestamp });
      } else {
        const piAiBlocks: Array<ChatTextContent | ChatImageContent> = [];
        for (const part of msg.content) {
          if (part.type === "audio") {
            piAiBlocks.push({ type: "text", text: allocAudioToken(part) });
          } else if (part.type === "video") {
            piAiBlocks.push({ type: "text", text: allocVideoToken(part) });
          } else {
            piAiBlocks.push(part);
          }
        }
        if (piAiBlocks.length === 0) {
          piAiBlocks.push({ type: "text", text: " " });
        }
        out.push({ role: "user", content: piAiBlocks, timestamp: msg.timestamp });
      }
    } else if (msg.role === "assistant") {
      const blocks: AssistantMessage["content"] = [];
      if (msg.thinkingBlocks && msg.thinkingBlocks.length > 0) {
        for (const tb of msg.thinkingBlocks) {
          if (tb.thinking || tb.signature || tb.redacted) {
            blocks.push({
              type: "thinking",
              thinking: tb.thinking ?? "",
              ...(tb.signature ? { thinkingSignature: tb.signature } : {}),
              ...(tb.redacted ? { redacted: true } : {}),
            });
          }
        }
      } else if (msg.thinking || msg.thinkingSignature) {
        blocks.push({
          type: "thinking",
          thinking: msg.thinking ?? "",
          ...(msg.thinkingSignature ? { thinkingSignature: msg.thinkingSignature } : {}),
          ...(msg.thinkingRedacted ? { redacted: true } : {}),
        });
      }
      if (msg.content) {
        blocks.push({ type: "text", text: msg.content });
      }
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          blocks.push({
            type: "toolCall",
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments as JsonObject,
            ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
          });
        }
      }
      const msgProvider = msg.provider?.trim() || model.provider;
      const msgModelId = msg.model?.trim() || model.id;
      out.push({
        role: "assistant",
        content: blocks,
        api: model.api,
        provider: msgProvider,
        model: msgModelId,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: msg.toolCalls && msg.toolCalls.length > 0 ? "toolUse" : "stop",
        timestamp: msg.timestamp,
      });
    } else if (msg.role === "toolResult") {
      // 连续多个并行 toolResult 必须紧挨在 assistant toolCalls 之后，整批输出完后再追加一条临时 user 媒体消息
      const pendingToolAudios: ChatAudioContent[] = [];
      const pendingToolVideos: ChatVideoContent[] = [];
      let lastToolTs = msg.timestamp;
      let j = idx;
      for (; j < messages.length; j++) {
        const cur = messages[j]!;
        if (cur.role !== "toolResult") break;
        const blocks: Array<ChatTextContent | ChatImageContent> = [
          { type: "text", text: cur.content },
          ...(cur.images ?? []),
        ];
        out.push({
          role: "toolResult",
          toolCallId: cur.toolCallId,
          toolName: cur.toolName,
          content: blocks,
          isError: cur.isError,
          timestamp: cur.timestamp,
        });
        if (cur.audios && cur.audios.length > 0) {
          pendingToolAudios.push(...cur.audios);
        }
        if (cur.videos && cur.videos.length > 0) {
          pendingToolVideos.push(...cur.videos);
        }
        lastToolTs = cur.timestamp;
      }
      idx = j - 1;
      if (pendingToolAudios.length > 0 || pendingToolVideos.length > 0) {
        const mediaParts: ChatTextContent[] = [
          {
            type: "text",
            text:
              pendingToolVideos.length > 0 && pendingToolAudios.length === 0
                ? "Attached video(s) from tool result:"
                : pendingToolVideos.length > 0
                  ? "Attached media(s) from tool result:"
                  : "Attached audio(s) from tool result:",
          },
        ];
        for (const audio of pendingToolAudios) {
          mediaParts.push({ type: "text", text: allocAudioToken(audio) });
        }
        for (const video of pendingToolVideos) {
          mediaParts.push({ type: "text", text: allocVideoToken(video) });
        }
        out.push({
          role: "user",
          content: mediaParts,
          timestamp: lastToolTs,
        });
      }
    }
  }
  return { messages: out, mediaByToken, audioByToken };
}

function encodeGoogleWirePart(media: MediaWireItem): Record<string, unknown> {
  if (media.kind === "audio") {
    return {
      inlineData: {
        mimeType: normalizeAudioMimeType(media.item.mimeType),
        data: media.item.data,
      },
    };
  }
  return {
    inlineData: {
      mimeType: normalizeVideoMimeType(media.item.mimeType),
      data: media.item.data,
    },
  };
}

function encodeOpenAiWirePart(media: MediaWireItem): Record<string, unknown> | null {
  if (media.kind === "audio") {
    return {
      type: "input_audio",
      input_audio: {
        data: media.item.data,
        format: toOpenAiAudioFormat(media.item.mimeType),
      },
    };
  }
  // OpenAI-compat 网关若后续开放 video_url 兼容块
  const mime = normalizeVideoMimeType(media.item.mimeType);
  return {
    type: "video_url",
    video_url: {
      url: `data:${mime};base64,${media.item.data}`,
    },
  };
}

/**
 * 统一多模态协议编码层（供 PiAiChatClient 与 MediaDigestClient 共用）：
 * 在 pi-ai onPayload 回调中将音频/视频占位符替换为对应协议的原生二进制块。
 */
export function injectMediaPartsIntoPayload(
  payload: unknown,
  api: string,
  mediaByToken: Map<string, MediaWireItem>,
): void {
  if (!payload || typeof payload !== "object" || mediaByToken.size === 0) return;
  const obj = payload as Record<string, unknown>;

  if (api === "google-generative-ai" || api === "google-vertex") {
    const contents = obj.contents;
    if (!Array.isArray(contents)) return;
    for (const entry of contents) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as { role?: unknown; parts?: unknown };
      if (rec.role !== "user" || !Array.isArray(rec.parts)) continue;
      for (let i = 0; i < rec.parts.length; i++) {
        const part = rec.parts[i];
        if (!part || typeof part !== "object") continue;
        const text = (part as { text?: unknown }).text;
        if (typeof text !== "string") continue;
        const media = mediaByToken.get(text);
        if (!media) continue;
        rec.parts[i] = encodeGoogleWirePart(media);
      }
    }
    return;
  }

  if (api === "openai-completions") {
    const messages = obj.messages;
    if (!Array.isArray(messages)) return;
    for (const entry of messages) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as { role?: unknown; content?: unknown };
      if (rec.role !== "user") continue;
      if (typeof rec.content === "string") {
        const media = mediaByToken.get(rec.content);
        if (media) {
          const encoded = encodeOpenAiWirePart(media);
          if (encoded) rec.content = [encoded];
        }
        continue;
      }
      if (!Array.isArray(rec.content)) continue;
      for (let i = 0; i < rec.content.length; i++) {
        const part = rec.content[i];
        if (!part || typeof part !== "object") continue;
        const p = part as { type?: unknown; text?: unknown };
        if (p.type !== "text" || typeof p.text !== "string") continue;
        const media = mediaByToken.get(p.text);
        if (!media) continue;
        const encoded = encodeOpenAiWirePart(media);
        if (encoded) rec.content[i] = encoded;
      }
    }
  }
}
