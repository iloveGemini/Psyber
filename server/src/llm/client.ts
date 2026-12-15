import type {
  Api,
  Context,
  Message,
  Model,
  Models,
  Tool,
  ToolCall,
} from "@earendil-works/pi-ai";

import type { ThinkingLevel } from "../core/config.ts";
import type { ToolDefinition } from "../tools/registry.ts";
import {
  isModalityDirectAllowed,
  type ResolvedModelCapabilities,
} from "./capabilities.ts";
import {
  injectMediaPartsIntoPayload,
  normalizeAudioMimeType,
  normalizeVideoMimeType,
  prepareMediaWireMessages,
  toOpenAiAudioFormat,
  type MediaWireItem,
} from "./media_wire.ts";
import { debugLogChatPrompt } from "./prompt_debug.ts";

export { normalizeAudioMimeType, normalizeVideoMimeType, toOpenAiAudioFormat };

export type LlmErrorCode =
  | "AUTH_EXPIRED"
  | "RATE_LIMITED"
  | "CONTEXT_OVERFLOW"
  | "PROVIDER_ERROR";

export type ChatToolDefinition = ToolDefinition;

export interface ChatToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  thoughtSignature?: string;
}

export interface ChatTextContent {
  type: "text";
  text: string;
}

export interface ChatImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export interface ChatAudioContent {
  type: "audio";
  data: string;
  mimeType: string;
}

export interface ChatVideoContent {
  type: "video";
  data: string;
  mimeType: string;
}

export type ChatUserContent =
  | string
  | Array<ChatTextContent | ChatImageContent | ChatAudioContent | ChatVideoContent>;

export interface ChatThinkingBlock {
  thinking: string;
  signature?: string;
  redacted?: boolean;
}

export type ChatMessage =
  | { role: "user"; content: ChatUserContent; timestamp: number }
  | {
      role: "assistant";
      content: string;
      thinking?: string;
      thinkingSignature?: string;
      thinkingRedacted?: boolean;
      thinkingBlocks?: ChatThinkingBlock[];
      toolCalls?: ChatToolCall[];
      model?: string;
      provider?: string;
      timestamp: number;
    }
  | {
      role: "toolResult";
      toolCallId: string;
      toolName: string;
      content: string;
      images?: ChatImageContent[];
      audios?: ChatAudioContent[];
      videos?: ChatVideoContent[];
      isError: boolean;
      timestamp: number;
    };

export type ChatStopReason =
  | "stop"
  | "length"
  | "toolUse"
  | "deferred"
  | "error"
  | "aborted";

export type ChatStreamChunk =
  | {
      type: "thinking_delta";
      delta: string;
      blockIndex?: number;
      signature?: string;
      redacted?: boolean;
    }
  | { type: "text_delta"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown>; thoughtSignature?: string }
  | {
      type: "usage";
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      estimatedCostUsd?: number;
      stopReason?: ChatStopReason;
    }
  | { type: "error"; code: LlmErrorCode; message: string; retryable: boolean };

export interface ChatStreamRequest {
  systemPrompt: string;
  messages: ChatMessage[];
  tools: ChatToolDefinition[];
  sessionId?: string;
  temperature?: number;
  maxTokens?: number;
  thinkingLevel?: ThinkingLevel;
  thinkingBudgetTokens?: number;
  signal?: AbortSignal;
}

/**
 * 极薄对话模型抽象：生产环境由 PiAiChatClient 实现，离线测试由 MockChatModel 实现。
 */
export interface ChatModelClient {
  readonly contextWindow: number;
  readonly modelId?: string;
  readonly providerId?: string;
  readonly capabilities?: ResolvedModelCapabilities;
  readonly supportsAudioInput?: boolean;
  stream(request: ChatStreamRequest): AsyncIterable<ChatStreamChunk>;
}

/**
 * 按 blockIndex 隔离累加单步内的多个思考块（如 Claude thinking + redacted_thinking 混排或 OpenAI 多 reasoning 项），
 * 避免多块被压扁为单字段导致签名错位或 redacted 标记串染。
 */
export class ThinkingBlockAccumulator {
  private readonly blocks = new Map<number, ChatThinkingBlock>();
  private readonly order: number[] = [];
  private nextSyntheticIndex = -1;
  private activeSyntheticIndex: number | null = null;

  reset(): void {
    this.blocks.clear();
    this.order.length = 0;
    this.nextSyntheticIndex = -1;
    this.activeSyntheticIndex = null;
  }

  push(chunk: Extract<ChatStreamChunk, { type: "thinking_delta" }>): void {
    let key: number;
    if (typeof chunk.blockIndex === "number") {
      key = chunk.blockIndex;
      this.activeSyntheticIndex = null;
    } else {
      const current =
        this.activeSyntheticIndex !== null ? this.blocks.get(this.activeSyntheticIndex) : undefined;
      const redactedChanged =
        current !== undefined &&
        chunk.redacted !== undefined &&
        Boolean(current.redacted) !== Boolean(chunk.redacted);
      const distinctSignature =
        current !== undefined &&
        Boolean(chunk.signature) &&
        Boolean(current.signature) &&
        current.signature !== chunk.signature;
      if (!current || redactedChanged || distinctSignature) {
        key = this.nextSyntheticIndex--;
        this.activeSyntheticIndex = key;
      } else {
        key = this.activeSyntheticIndex!;
      }
    }

    let block = this.blocks.get(key);
    if (!block) {
      block = { thinking: "" };
      this.blocks.set(key, block);
      this.order.push(key);
    }
    if (chunk.delta.length > 0) block.thinking += chunk.delta;
    if (chunk.signature) block.signature = chunk.signature;
    if (chunk.redacted) block.redacted = true;
  }

  hasAny(): boolean {
    for (const key of this.order) {
      const b = this.blocks.get(key);
      if (b && (b.thinking.trim().length > 0 || Boolean(b.signature) || Boolean(b.redacted))) {
        return true;
      }
    }
    return false;
  }

  getPlainText(): string {
    const parts: string[] = [];
    for (const key of this.order) {
      const b = this.blocks.get(key);
      if (b && b.thinking.length > 0) parts.push(b.thinking);
    }
    return parts.join("\n\n");
  }

  toAssistantFields(): {
    thinking?: string;
    thinkingSignature?: string;
    thinkingRedacted?: boolean;
    thinkingBlocks?: ChatThinkingBlock[];
  } {
    const list: ChatThinkingBlock[] = [];
    for (const key of this.order) {
      const b = this.blocks.get(key);
      if (!b) continue;
      if (b.thinking.length > 0 || b.signature || b.redacted) {
        list.push({
          thinking: b.thinking,
          ...(b.signature ? { signature: b.signature } : {}),
          ...(b.redacted ? { redacted: true } : {}),
        });
      }
    }
    if (list.length === 0) return {};
    if (list.length === 1) {
      const only = list[0]!;
      return {
        ...(only.thinking ? { thinking: only.thinking } : {}),
        ...(only.signature ? { thinkingSignature: only.signature } : {}),
        ...(only.redacted ? { thinkingRedacted: true } : {}),
      };
    }
    const plain = list
      .map((b) => b.thinking)
      .filter((t) => t.length > 0)
      .join("\n\n");
    return {
      ...(plain ? { thinking: plain } : {}),
      thinkingBlocks: list,
    };
  }
}

export function classifyLlmError(message: string): { code: LlmErrorCode; retryable: boolean } {
  const lower = message.toLowerCase();
  if (
    lower.includes("401") ||
    lower.includes("unauthorized") ||
    lower.includes("invalid_api_key") ||
    lower.includes("invalid_grant") ||
    lower.includes("authentication")
  ) {
    return { code: "AUTH_EXPIRED", retryable: false };
  }
  if (lower.includes("429") || lower.includes("rate limit") || lower.includes("too many requests")) {
    return { code: "RATE_LIMITED", retryable: true };
  }
  if (
    lower.includes("context length") ||
    lower.includes("context_length") ||
    lower.includes("maximum context") ||
    lower.includes("too many tokens") ||
    lower.includes("prompt is too long")
  ) {
    return { code: "CONTEXT_OVERFLOW", retryable: true };
  }
  return { code: "PROVIDER_ERROR", retryable: true };
}

export function preparePiAiMessages(
  messages: ChatMessage[],
  model: Model<Api>,
): { messages: Message[]; audioByToken: Map<string, ChatAudioContent>; mediaByToken: Map<string, MediaWireItem> } {
  return prepareMediaWireMessages(messages, model);
}

export function toPiAiMessages(messages: ChatMessage[], model: Model<Api>): Message[] {
  return prepareMediaWireMessages(messages, model).messages;
}

export function injectAudioIntoProviderPayload(
  payload: unknown,
  api: string,
  audioByToken: Map<string, ChatAudioContent>,
): void {
  if (audioByToken.size === 0) return;
  const mediaByToken = new Map<string, MediaWireItem>();
  for (const [token, audio] of audioByToken.entries()) {
    mediaByToken.set(token, { kind: "audio", item: audio });
  }
  injectMediaPartsIntoPayload(payload, api, mediaByToken);
}

/**
 * 基于 @earendil-works/pi-ai 的多厂商流式协议适配器（对齐 Spec 01 §1 与 Spec 11 §5）。
 */
export class PiAiChatClient implements ChatModelClient {
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly modelId: string;
  readonly providerId: string;
  readonly capabilities?: ResolvedModelCapabilities;
  private readonly audioInputSupported: boolean;

  constructor(
    private readonly models: Models,
    private readonly model: Model<Api>,
    private readonly apiKey?: string,
    private readonly providerEnv?: Record<string, string>,
    supportsAudioInput?: boolean,
    capabilities?: ResolvedModelCapabilities,
  ) {
    this.contextWindow = model.contextWindow || 200_000;
    this.maxTokens = model.maxTokens || 16_384;
    this.modelId = model.id;
    this.providerId = String(model.provider);
    this.capabilities = capabilities;
    const inputs = Array.isArray(this.model.input) ? (this.model.input as readonly string[]) : [];
    const apiOk =
      this.model.api === "google-generative-ai" ||
      this.model.api === "google-vertex" ||
      this.model.api === "openai-completions";
    if (capabilities) {
      this.audioInputSupported = Boolean(apiOk && isModalityDirectAllowed("audio", capabilities.audio));
    } else {
      this.audioInputSupported = Boolean(apiOk && (supportsAudioInput ?? inputs.includes("audio")));
    }
  }

  get supportsAudioInput(): boolean {
    return this.audioInputSupported;
  }

  async *stream(request: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
    const tools: Tool[] = request.tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));

    const prepared = prepareMediaWireMessages(request.messages, this.model);
    const context: Context = {
      systemPrompt: request.systemPrompt,
      messages: prepared.messages,
      tools,
    };

    const reasoning =
      request.thinkingLevel &&
      request.thinkingLevel !== "off" &&
      this.model.reasoning
        ? request.thinkingLevel
        : undefined;

    const lastSigByIndex = new Map<number, string>();

    const promptDebug = debugLogChatPrompt(
      {
        provider: String(this.model.provider),
        modelId: this.model.id,
        api: String(this.model.api),
      },
      request,
    );

    const onPayload =
      prepared.mediaByToken.size > 0 || promptDebug.wireHook
        ? (payload: unknown) => {
            if (prepared.mediaByToken.size > 0) {
              injectMediaPartsIntoPayload(
                payload,
                String(this.model.api),
                prepared.mediaByToken,
              );
            }
            promptDebug.wireHook?.(payload);
          }
        : undefined;

    try {
      const eventStream = this.models.streamSimple(this.model, context, {
        ...(this.apiKey ? { apiKey: this.apiKey } : {}),
        ...(this.providerEnv ? { env: this.providerEnv } : {}),
        sessionId: request.sessionId,
        temperature: request.temperature,
        maxTokens: request.maxTokens,
        ...(reasoning ? { reasoning } : {}),
        ...(onPayload ? { onPayload } : {}),
        cacheRetention: "short",
        signal: request.signal,
      });

      for await (const ev of eventStream) {
        if (request.signal?.aborted) return;

        if (ev.type === "thinking_delta") {
          const block = ev.partial.content[ev.contentIndex];
          const sig = block && block.type === "thinking" ? block.thinkingSignature : undefined;
          const redacted = block && block.type === "thinking" ? block.redacted : undefined;
          if (sig) lastSigByIndex.set(ev.contentIndex, sig);
          const effectiveSig = sig ?? lastSigByIndex.get(ev.contentIndex);
          yield {
            type: "thinking_delta",
            delta: ev.delta,
            blockIndex: ev.contentIndex,
            ...(effectiveSig ? { signature: effectiveSig } : {}),
            ...(redacted ? { redacted: true } : {}),
          };
        } else if (ev.type === "thinking_end") {
          // Anthropic signature_delta / redacted_thinking 与 OpenAI reasoning_details 仅在 thinking_end 时定稿，按 contentIndex 隔离补发纯签名
          const block = ev.partial.content[ev.contentIndex];
          const sig = block && block.type === "thinking" ? block.thinkingSignature : undefined;
          const redacted = block && block.type === "thinking" ? block.redacted : undefined;
          const prevSig = lastSigByIndex.get(ev.contentIndex);
          if ((sig && sig !== prevSig) || redacted) {
            if (sig) lastSigByIndex.set(ev.contentIndex, sig);
            yield {
              type: "thinking_delta",
              delta: "",
              blockIndex: ev.contentIndex,
              ...(sig ? { signature: sig } : {}),
              ...(redacted ? { redacted: true } : {}),
            };
          }
        } else if (ev.type === "text_delta") {
          yield { type: "text_delta", delta: ev.delta };
        } else if (ev.type === "toolcall_end") {
          const tc: ToolCall = ev.toolCall;
          yield {
            type: "tool_call",
            id: tc.id,
            name: tc.name,
            args: (tc.arguments ?? {}) as Record<string, unknown>,
            ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
          };
        } else if (ev.type === "done") {
          const u = ev.message.usage;
          const stopReason: ChatStopReason = ev.reason;
          yield {
            type: "usage",
            inputTokens: u.input,
            outputTokens: u.output,
            totalTokens: u.totalTokens,
            cacheReadTokens: u.cacheRead,
            cacheWriteTokens: u.cacheWrite,
            estimatedCostUsd: u.cost?.total,
            stopReason,
          };
        } else if (ev.type === "error") {
          // 仅当确实由调用方 AbortSignal 触发中止时才静默退出；上游/网络异常引发的 aborted 必须透出错误避免误落盘未完成步骤
          if (ev.reason === "aborted" && request.signal?.aborted) return;
          const errMsg = ev.error?.errorMessage || "模型调用失败";
          const { code, retryable } = classifyLlmError(errMsg);
          yield { type: "error", code, message: errMsg, retryable };
        }
      }
    } catch (err) {
      if (request.signal?.aborted) return;
      const errMsg = err instanceof Error ? err.message || "模型调用失败" : "模型调用失败";
      const { code, retryable } = classifyLlmError(errMsg);
      yield { type: "error", code, message: errMsg, retryable };
    }
  }
}
