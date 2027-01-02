import { SystemClock, type Clock } from "../core/clock.ts";
import type { PsyberConfig } from "../core/config.ts";
import { loadCredentials } from "../core/credentials.ts";
import { sanitizeUnicode } from "../core/decision.ts";
import type { EmbeddingClient, EmbeddingOptions } from "../core/embedding.ts";
import {
  estimateTokenCostUsd,
  type LlmCallStatus,
  type TelemetryStore,
} from "../core/telemetry.ts";
import type { ModelCatalogService } from "./catalog.ts";
import { resolveByokSlot, withTimeoutSignal, type ResolvedByokSlot } from "./router.ts";

export type { EmbeddingClient, EmbeddingOptions };

const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_EMBED_TIMEOUT_MS = 15_000;
const QWEN3_DEFAULT_QUERY_INSTRUCT =
  "Given a conversational message in a long-term personal chat, retrieve relevant past memory notes";

/** 判断模型 ID 是否为向量嵌入模型（供设置页连通测试与协议路由识别） */
export function isEmbeddingModelId(modelId: string): boolean {
  const s = modelId.trim().toLowerCase();
  return (
    /(?:^|[/:_-])(?:embeddings?|embed|bge-m3|bge-large|bge-base|text-embedding|nomic-embed|mxbai-embed)(?:$|[/:_.-])/.test(
      s,
    ) || /(?:^|\/)embeddinggemma(?:$|[/:_.-])/.test(s)
  );
}

export function isGeminiEmbeddingModel(modelId: string): boolean {
  return /^(?:models\/)?(?:gemini-embedding|text-embedding-004)/i.test(modelId.trim());
}

export function isQwen3EmbeddingModel(modelId: string): boolean {
  return /qwen3-embedding/i.test(modelId.trim());
}

/** 将原始浮点数组归一化为单位 L2 向量（匹配 Spec 02 §4.1 缓存口径）；遇到 NaN/Infinity 显式报错防污染库 */
export function normalizeL2(values: readonly number[] | Float32Array): Float32Array {
  const vec = values instanceof Float32Array ? new Float32Array(values) : Float32Array.from(values);
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    if (!Number.isFinite(v)) {
      throw new Error("Embedding API returned non-finite vector element");
    }
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm)) {
    throw new Error("Embedding API returned non-finite vector norm");
  }
  if (norm > 0) {
    for (let i = 0; i < vec.length; i++) {
      vec[i] /= norm;
    }
  }
  return vec;
}

function resolveGeminiV1BetaBase(baseUrl?: string): string {
  const trimmed = (baseUrl?.trim() || DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, "");
  if (trimmed.endsWith("/v1beta")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed.slice(0, -3)}/v1beta`;
  return `${trimmed}/v1beta`;
}

function resolveOpenAiEmbeddingsUrl(baseUrl?: string): string {
  const trimmed = (baseUrl?.trim() || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, "");
  if (trimmed.endsWith("/embeddings")) return trimmed;
  return `${trimmed}/embeddings`;
}

export interface GeminiEmbeddingClientOptions {
  apiKey: string;
  modelId: string;
  providerId?: string;
  baseUrl?: string;
  outputDimensionality?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  onUsage?: (usage: { inputTokens: number; totalTokens?: number }) => void;
}

/**
 * Google 原生 Gemini Embedding API 客户端（支持 gemini-embedding-2 / gemini-embedding-001）：
 * - 单条走 `:embedContent`，批量走 `:batchEmbedContents`（每批最多 32 条）；
 * - 按 `taskType` 映射 `RETRIEVAL_QUERY` / `RETRIEVAL_DOCUMENT`。
 */
export class GeminiEmbeddingClient implements EmbeddingClient {
  readonly modelKey: string;
  private readonly apiKey: string;
  private readonly modelName: string;
  private readonly baseUrl: string;
  private readonly outputDimensionality?: number;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: GeminiEmbeddingClientOptions) {
    this.apiKey = opts.apiKey;
    const rawId = opts.modelId.trim().replace(/^models\//, "");
    this.modelName = `models/${rawId}`;
    this.modelKey = `${opts.providerId?.trim() || "google"}:${rawId}`;
    this.baseUrl = resolveGeminiV1BetaBase(opts.baseUrl);
    this.outputDimensionality = opts.outputDimensionality;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS;
  }

  private buildRequestItem(text: string, opts?: EmbeddingOptions): Record<string, unknown> {
    // 必须先清孤立代理项再 trim，防止纯损坏代理项文本变成空串 "" 触发上游 400
    const clean = sanitizeUnicode(text).trim() || " ";
    const item: Record<string, unknown> = {
      model: this.modelName,
      content: { parts: [{ text: clean }] },
    };
    if (opts?.taskType === "query") {
      item.taskType = "RETRIEVAL_QUERY";
    } else if (opts?.taskType === "document") {
      item.taskType = "RETRIEVAL_DOCUMENT";
    }
    if (this.outputDimensionality && this.outputDimensionality > 0) {
      item.outputDimensionality = this.outputDimensionality;
    }
    return item;
  }

  async embed(text: string, opts: EmbeddingOptions): Promise<Float32Array> {
    const url = `${this.baseUrl}/${this.modelName}:embedContent`;
    const { signal, cleanup } = withTimeoutSignal(opts?.signal, this.timeoutMs);
    try {
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
      }
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": this.apiKey,
        },
        body: JSON.stringify(this.buildRequestItem(text, opts)),
        signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(
          `Gemini Embedding API HTTP ${res.status}: ${errText.slice(0, 300) || res.statusText}`,
        );
      }
      const json = (await res.json()) as {
        embedding?: { values?: number[] };
      };
      const values = json.embedding?.values;
      if (!Array.isArray(values) || values.length === 0) {
        throw new Error("Gemini Embedding API returned empty embedding values");
      }
      return normalizeL2(values);
    } finally {
      cleanup();
    }
  }

  async embedBatch(texts: string[], opts: EmbeddingOptions): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    if (texts.length === 1) return [await this.embed(texts[0], opts)];

    const out: Float32Array[] = [];
    const chunkSize = 32;
    for (let i = 0; i < texts.length; i += chunkSize) {
      const slice = texts.slice(i, i + chunkSize);
      const url = `${this.baseUrl}/${this.modelName}:batchEmbedContents`;
      const { signal, cleanup } = withTimeoutSignal(opts?.signal, this.timeoutMs);
      try {
        if (signal.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
        }
        const res = await this.fetchImpl(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": this.apiKey,
          },
          body: JSON.stringify({
            requests: slice.map((t) => this.buildRequestItem(t, opts)),
          }),
          signal,
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          throw new Error(
            `Gemini Batch Embedding API HTTP ${res.status}: ${errText.slice(0, 300) || res.statusText}`,
          );
        }
        const json = (await res.json()) as {
          embeddings?: Array<{ values?: number[] }>;
        };
        const list = json.embeddings;
        if (!Array.isArray(list) || list.length !== slice.length) {
          throw new Error(
            `Gemini Batch Embedding API returned ${list?.length ?? 0} embeddings for ${slice.length} inputs`,
          );
        }
        for (const item of list) {
          if (!Array.isArray(item?.values) || item.values.length === 0) {
            throw new Error("Gemini Batch Embedding API returned empty vector element");
          }
          out.push(normalizeL2(item.values));
        }
      } finally {
        cleanup();
      }
    }
    return out;
  }
}

export interface OpenAiEmbeddingClientOptions {
  apiKey: string;
  modelId: string;
  providerId?: string;
  baseUrl?: string;
  dimensions?: number;
  /** 可选查询前缀指令（Qwen3-Embedding 默认自动附加中文陪伴记忆检索指令） */
  queryInstruction?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  onUsage?: (usage: { inputTokens: number; totalTokens?: number }) => void;
}

/**
 * OpenAI 兼容 `/embeddings` 客户端（支持 SiliconFlow `Qwen/Qwen3-Embedding-8B`、百炼、OpenAI、Ollama 等）：
 * - 原生批量 `input: string[]`（每批最多 16 条，兼顾上游限额）；
 * - 对 Qwen3-Embedding 查询端自动加 `Instruct: ...\nQuery:` 前缀，文档端传原文。
 */
export class OpenAiEmbeddingClient implements EmbeddingClient {
  readonly modelKey: string;
  private readonly apiKey: string;
  private readonly modelId: string;
  private readonly url: string;
  private readonly dimensions?: number;
  private readonly queryInstruction: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly onUsage?: (usage: { inputTokens: number; totalTokens?: number }) => void;

  constructor(opts: OpenAiEmbeddingClientOptions) {
    this.apiKey = opts.apiKey;
    this.modelId = opts.modelId.trim();
    this.modelKey = `${opts.providerId?.trim() || "openai"}:${this.modelId}`;
    this.url = resolveOpenAiEmbeddingsUrl(opts.baseUrl);
    this.dimensions = opts.dimensions;
    this.queryInstruction =
      opts.queryInstruction !== undefined
        ? opts.queryInstruction
        : isQwen3EmbeddingModel(this.modelId)
          ? QWEN3_DEFAULT_QUERY_INSTRUCT
          : null;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS;
    this.onUsage = opts.onUsage;
  }

  private formatInput(text: string, opts?: EmbeddingOptions): string {
    const clean = sanitizeUnicode(text).trim() || " ";
    if (opts?.taskType === "query" && this.queryInstruction) {
      return `Instruct: ${this.queryInstruction}\nQuery:${clean}`;
    }
    return clean;
  }

  async embed(text: string, opts: EmbeddingOptions): Promise<Float32Array> {
    const [vec] = await this.embedBatch([text], opts);
    return vec;
  }

  async embedBatch(texts: string[], opts: EmbeddingOptions): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const out: Float32Array[] = [];
    const chunkSize = 16;

    for (let i = 0; i < texts.length; i += chunkSize) {
      const slice = texts.slice(i, i + chunkSize).map((t) => this.formatInput(t, opts));
      const { signal, cleanup } = withTimeoutSignal(opts?.signal, this.timeoutMs);
      try {
        if (signal.aborted) {
          throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
        }
        const body: Record<string, unknown> = {
          model: this.modelId,
          input: slice.length === 1 ? slice[0] : slice,
          encoding_format: "float",
        };
        if (this.dimensions && this.dimensions > 0) {
          body.dimensions = this.dimensions;
        }
        const res = await this.fetchImpl(this.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(body),
          signal,
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          throw new Error(
            `OpenAI Embedding API HTTP ${res.status}: ${errText.slice(0, 300) || res.statusText}`,
          );
        }
        const json = (await res.json()) as {
          data?: Array<{ index?: number; embedding?: number[] }>;
          usage?: { prompt_tokens?: number; total_tokens?: number };
        };
        if (json.usage && typeof json.usage.prompt_tokens === "number" && Number.isFinite(json.usage.prompt_tokens)) {
          this.onUsage?.({
            inputTokens: Math.max(0, Math.round(json.usage.prompt_tokens)),
            ...(typeof json.usage.total_tokens === "number" && Number.isFinite(json.usage.total_tokens)
              ? { totalTokens: Math.max(0, Math.round(json.usage.total_tokens)) }
              : {}),
          });
        }
        const items = json.data;
        if (!Array.isArray(items) || items.length !== slice.length) {
          throw new Error(
            `OpenAI Embedding API returned ${items?.length ?? 0} embeddings for ${slice.length} inputs`,
          );
        }
        const ordered = [...items].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
        for (const item of ordered) {
          if (!Array.isArray(item?.embedding) || item.embedding.length === 0) {
            throw new Error("OpenAI Embedding API returned empty embedding vector");
          }
          out.push(normalizeL2(item.embedding));
        }
      } finally {
        cleanup();
      }
    }
    return out;
  }
}

export function buildEmbeddingClient(
  slot: ResolvedByokSlot,
  fetchImpl?: typeof fetch,
  onUsage?: (usage: { inputTokens: number; totalTokens?: number }) => void,
): EmbeddingClient {
  // 仅当 provider kind 为 google 时走原生 :embedContent；openai-compat 代理（含挂着 gemini-embedding-* 名字的网关）统一走 /embeddings
  if (slot.kind === "google") {
    return new GeminiEmbeddingClient({
      apiKey: slot.apiKey,
      modelId: slot.modelId,
      providerId: slot.providerId,
      baseUrl: slot.baseUrl,
      fetchImpl,
      onUsage,
    });
  }
  return new OpenAiEmbeddingClient({
    apiKey: slot.apiKey,
    modelId: slot.modelId,
    providerId: slot.providerId,
    baseUrl: slot.baseUrl,
    fetchImpl,
    onUsage,
  });
}

export interface DynamicEmbeddingClientDeps {
  dataDir: string;
  getConfig: () => PsyberConfig;
  fetchImpl?: typeof fetch;
  telemetry?: TelemetryStore;
  clock?: Clock;
  catalog?: ModelCatalogService;
}

function isTimeoutSignal(signal?: AbortSignal): boolean {
  return (signal?.reason as { name?: string } | undefined)?.name === "TimeoutError";
}

function classifyEmbedErr(
  err: unknown,
  aborted: boolean,
  timedOut = false,
): { status: LlmCallStatus; errorCode: string } {
  const errName = err instanceof Error ? err.name : "";
  // AbortSignal.timeout(...) 触发时 signal.aborted 也为 true，必须优先按 TimeoutError 归类为 timeout
  if (timedOut || errName === "TimeoutError") return { status: "timeout", errorCode: "TIMEOUT" };
  if (aborted) return { status: "aborted", errorCode: "ABORTED" };
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const lower = msg.toLowerCase();
  if (lower.includes("尚未配置 embedding") || lower.includes("未配置 embedding")) {
    return { status: "error", errorCode: "EMBEDDING_UNAVAILABLE" };
  }
  if (lower.includes("timeout") || lower.includes("timed out") || errName === "TimeoutError") {
    return { status: "timeout", errorCode: "TIMEOUT" };
  }
  if (lower.includes("429") || lower.includes("rate limit")) {
    return { status: "error", errorCode: "RATE_LIMITED" };
  }
  if (lower.includes("401") || lower.includes("unauthorized") || lower.includes("invalid_api_key")) {
    return { status: "error", errorCode: "AUTH_EXPIRED" };
  }
  return { status: "error", errorCode: "PROVIDER_ERROR" };
}

/**
 * 动态向量客户端：热读取 `llm.slots.embedding`（未配置或指向无效 Provider 时 `isConfigured()` 返回 false，绝不回落到 chat 槽位）。
 */
export class DynamicEmbeddingClient implements EmbeddingClient {
  constructor(private readonly deps: DynamicEmbeddingClientDeps) {}

  get modelKey(): string {
    const config = this.deps.getConfig();
    const ref = config.llm?.slots?.embedding;
    if (!ref?.provider?.trim() || !ref?.model?.trim()) return "unconfigured";
    const providerId = ref.provider.trim();
    const providerCfg = config.llm?.providers?.[providerId];
    const rawModel = ref.model.trim();
    const modelId = providerCfg?.kind === "google" ? rawModel.replace(/^models\//, "") : rawModel;
    return `${providerId}:${modelId}`;
  }

  isConfigured(): boolean {
    const config = this.deps.getConfig();
    const ref = config.llm?.slots?.embedding;
    if (!ref?.provider?.trim() || !ref?.model?.trim()) return false;
    const providerCfg = config.llm?.providers?.[ref.provider.trim()];
    if (!providerCfg) return false;
    if (providerCfg.kind === "openai-compat" && !providerCfg.baseUrl?.trim()) return false;
    return true;
  }

  private async resolveClient(
    onUsage?: (usage: { inputTokens: number; totalTokens?: number }) => void,
  ): Promise<{ client: EmbeddingClient; slot: ResolvedByokSlot }> {
    const config = this.deps.getConfig();
    const creds = await loadCredentials(this.deps.dataDir);
    const resolved = resolveByokSlot(config, creds, "embedding");
    if (!resolved.ok) {
      throw new Error(resolved.reason);
    }
    return {
      client: buildEmbeddingClient(resolved.slot, this.deps.fetchImpl, onUsage),
      slot: resolved.slot,
    };
  }

  private recordCall(params: {
    slot?: ResolvedByokSlot;
    opts: EmbeddingOptions;
    startMs: number;
    status: LlmCallStatus;
    errorCode?: string | null;
    inputTokens: number;
  }): void {
    if (!this.deps.telemetry || params.opts.trace?.skipTelemetry) return;
    const clock = this.deps.clock ?? new SystemClock();
    const provider = params.slot?.providerId ?? "unconfigured";
    const model = params.slot?.modelId ?? "unconfigured";
    const meta =
      params.slot && this.deps.catalog
        ? this.deps.catalog.lookup(params.slot.modelId, {
            providerHint:
              params.slot.kind === "openai-compat" || params.slot.kind === "openrouter"
                ? undefined
                : params.slot.kind === "google-vertex"
                  ? "google"
                  : params.slot.kind,
            override: params.slot.metadataOverride,
          })
        : undefined;
    const estimatedCostUsd =
      params.inputTokens > 0
        ? estimateTokenCostUsd(meta?.cost, { inputTokens: params.inputTokens })
        : 0;
    this.deps.telemetry.recordLlmCall({
      purpose: params.opts.purpose,
      turnId: params.opts.trace?.turnId,
      sessionId: params.opts.trace?.sessionId,
      jobId: params.opts.trace?.jobId,
      provider,
      model,
      slot: params.opts.trace?.slot ?? "embedding",
      status: params.status,
      stopReason: params.status === "ok" ? "stop" : "error",
      errorCode: params.errorCode ?? null,
      inputTokens: params.inputTokens,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estimatedCostUsd,
      ttftMs: null,
      durationMs: Math.max(0, clock.now() - params.startMs),
    });
  }

  async embed(text: string, opts: EmbeddingOptions): Promise<Float32Array> {
    const clock = this.deps.clock ?? new SystemClock();
    const startMs = clock.now();
    let inputTokens = 0;
    let slot: ResolvedByokSlot | undefined;
    try {
      const resolved = await this.resolveClient((u) => {
        inputTokens += u.inputTokens;
      });
      slot = resolved.slot;
      const vec = await resolved.client.embed(text, opts);
      this.recordCall({ slot, opts, startMs, status: "ok", inputTokens });
      return vec;
    } catch (err) {
      const cls = classifyEmbedErr(err, Boolean(opts.signal?.aborted), isTimeoutSignal(opts.signal));
      this.recordCall({
        slot,
        opts,
        startMs,
        status: cls.status,
        errorCode: cls.errorCode,
        inputTokens,
      });
      throw err;
    }
  }

  async embedBatch(texts: string[], opts: EmbeddingOptions): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const clock = this.deps.clock ?? new SystemClock();
    const startMs = clock.now();
    let inputTokens = 0;
    let slot: ResolvedByokSlot | undefined;
    try {
      const resolved = await this.resolveClient((u) => {
        inputTokens += u.inputTokens;
      });
      slot = resolved.slot;
      let vecs: Float32Array[];
      if (resolved.client.embedBatch) {
        vecs = await resolved.client.embedBatch(texts, opts);
      } else {
        vecs = [];
        const innerOpts: EmbeddingOptions = {
          ...opts,
          trace: { ...opts.trace, skipTelemetry: true },
        };
        for (const t of texts) {
          vecs.push(await resolved.client.embed(t, innerOpts));
        }
      }
      this.recordCall({ slot, opts, startMs, status: "ok", inputTokens });
      return vecs;
    } catch (err) {
      const cls = classifyEmbedErr(err, Boolean(opts.signal?.aborted), isTimeoutSignal(opts.signal));
      this.recordCall({
        slot,
        opts,
        startMs,
        status: cls.status,
        errorCode: cls.errorCode,
        inputTokens,
      });
      throw err;
    }
  }
}
