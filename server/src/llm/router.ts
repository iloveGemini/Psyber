import {
  createModels,
  createProvider,
  envApiKeyAuth,
  type Api,
  type Model,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { googleVertexProvider } from "@earendil-works/pi-ai/providers/google-vertex";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";

import type {
  ModelMetadataOverride,
  ModelRef,
  PsyberConfig,
  ThinkingLevel,
} from "../core/config.ts";
import { loadCredentials, type StoredCredentials } from "../core/credentials.ts";
import { ModelCatalogService, type ModelCostSpec } from "./catalog.ts";
import {
  PiAiChatClient,
  type ChatMessage,
  type ChatModelClient,
  type ChatStreamChunk,
  type ChatStreamRequest,
} from "./client.ts";
import { GeminiDecisionClient, isGeminiDecisionModel } from "./decision.ts";
import { buildEmbeddingClient, isEmbeddingModelId } from "./embedding.ts";
import { GoogleImageGenClient, isGoogleImageGenModel } from "./image_gen.ts";
import {
  isOfficialOAuthKind,
  resolveOAuthAccessToken,
  type OAuthAuthResolver,
} from "./oauth.ts";
import { buildRerankerClient, isRerankerModelId } from "./reranker.ts";

export type LlmSlotName = "chat" | "memory_task" | "digest" | "decision" | "embedding" | "reranker" | "image_gen";

export type ProviderKind = "anthropic" | "openai" | "google" | "google-vertex" | "openrouter" | "openai-compat";

export interface ResolvedByokSlot {
  providerId: string;
  kind: ProviderKind;
  authMode?: "oauth" | "api_key";
  modelId: string;
  apiKey: string;
  baseUrl?: string;
  vertexProject?: string;
  vertexLocation?: string;
  temperature?: number;
  maxTokens?: number;
  metadataOverride?: ModelMetadataOverride;
}

export type ResolveSlotResult =
  | { ok: true; slot: ResolvedByokSlot }
  | { ok: false; reason: string };

export interface DiscoveredModelInfo {
  id: string;
  name: string;
  provider: string;
  contextWindow?: number;
  maxTokens?: number;
  inputModalities?: string[];
  outputModalities?: string[];
  reasoning?: boolean;
  toolCall?: boolean;
  cost?: ModelCostSpec;
  source?: "override" | "catalog" | "snapshot" | "pi-ai" | "fallback";
  thinkingLevels?: ThinkingLevel[];
}

const ZERO_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

/** 组合外部 AbortSignal 与单次超时，若外部信号已处于 aborted 状态则立刻中止，绝不触发后续请求 */
export function withTimeoutSignal(
  externalSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  if (externalSignal?.aborted) {
    controller.abort(externalSignal.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  const safeMs = Math.max(1, Math.min(600_000, Number.isFinite(timeoutMs) ? timeoutMs : 10_000));
  const timer = setTimeout(() => controller.abort(), safeMs);
  const onAbort = () => controller.abort(externalSignal?.reason);
  externalSignal?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onAbort);
    },
  };
}

/** 归一化思考深度档位（兼容旧版 thinking.enabled 布尔字段） */
export function resolveEffectiveThinkingLevel(config: PsyberConfig): ThinkingLevel {
  const level = config.llm?.thinking?.level as string | undefined;
  if (
    level === "off" ||
    level === "low" ||
    level === "medium" ||
    level === "high" ||
    level === "xhigh"
  ) {
    return level;
  }
  if (level === "auto") return "medium";
  return config.llm?.thinking?.enabled === false ? "off" : "medium";
}

function resolveModelRef(
  config: PsyberConfig,
  creds: StoredCredentials,
  ref: ModelRef | undefined,
): ResolveSlotResult {
  if (!ref || !ref.provider?.trim() || !ref.model?.trim()) {
    return {
      ok: false,
      reason: "尚未配置主对话模型槽位，请先完成 Genesis 或在设置中填入模型与 API Key",
    };
  }

  const providerId = ref.provider.trim();
  const providerCfg = config.llm?.providers?.[providerId];
  if (!providerCfg) {
    return {
      ok: false,
      reason: `模型槽位引用了未注册的 Provider: ${providerId}`,
    };
  }

  const authMode: "oauth" | "api_key" = providerCfg.authMode === "oauth" ? "oauth" : "api_key";
  const apiKey =
    authMode === "oauth"
      ? (creds.oauth?.[providerId]?.access?.trim() ?? "")
      : (creds.apiKeys[providerId]?.trim() ?? "");
  const vertexProject = providerCfg.vertexProject?.trim() || undefined;
  const vertexLocation = providerCfg.vertexLocation?.trim() || undefined;
  const hasVertexAdc = providerCfg.kind === "google-vertex" && Boolean(vertexProject && vertexLocation);
  if (!apiKey && !hasVertexAdc) {
    return {
      ok: false,
      reason:
        authMode === "oauth"
          ? `尚未完成 ${providerId} 的官方账号授权，请先在设置中登录`
          : providerCfg.kind === "google-vertex"
            ? `尚未配置 ${providerId} 的 Vertex Express API Key（或 GCP Project / Location），请先在设置中填入凭证`
            : `尚未配置 ${providerId} 的 API Key，请先在 Genesis 或设置中填入凭证`,
    };
  }

  const baseUrl = providerCfg.baseUrl?.trim() || undefined;
  if (providerCfg.kind === "openai-compat" && !baseUrl) {
    return {
      ok: false,
      reason: `openai-compat 类型的 Provider (${providerId}) 必须配置 baseUrl`,
    };
  }

  const trimmedModelId = ref.model.trim();
  return {
    ok: true,
    slot: {
      providerId,
      kind: providerCfg.kind,
      authMode,
      modelId: trimmedModelId,
      apiKey,
      baseUrl,
      ...(vertexProject ? { vertexProject } : {}),
      ...(vertexLocation ? { vertexLocation } : {}),
      temperature: ref.temperature,
      maxTokens: ref.maxTokens,
      metadataOverride: providerCfg.modelOverrides?.[trimmedModelId],
    },
  };
}

/**
 * 按当前配置与 0600 凭证解析目标槽位：
 * - memory_task 缺省共用 chat
 * - digest 缺省回落 memory_task -> chat
 * - decision 缺省回落 digest -> memory_task -> chat
 * - embedding 严格不回落至 chat（未配置即返回 ok: false）
 */
export function resolveByokSlot(
  config: PsyberConfig,
  creds: StoredCredentials,
  slot: LlmSlotName = "chat",
): ResolveSlotResult {
  const slots = config.llm?.slots;
  if (slot === "embedding") {
    if (!slots?.embedding?.provider?.trim() || !slots?.embedding?.model?.trim()) {
      return { ok: false, reason: "尚未配置 embedding 向量模型槽位" };
    }
    return resolveModelRef(config, creds, slots.embedding);
  }
  if (slot === "reranker") {
    if (!slots?.reranker?.provider?.trim() || !slots?.reranker?.model?.trim()) {
      return { ok: false, reason: "尚未配置 reranker 精排模型槽位" };
    }
    return resolveModelRef(config, creds, slots.reranker);
  }
  if (slot === "image_gen") {
    if (!slots?.image_gen?.provider?.trim() || !slots?.image_gen?.model?.trim()) {
      return { ok: false, reason: "尚未配置生图模型槽位（image_gen），请在设置 → 模型配置中选择 Google 生图模型" };
    }
    return resolveModelRef(config, creds, slots.image_gen);
  }
  const ref =
    slot === "decision"
      ? (slots?.decision ?? slots?.digest ?? slots?.memory_task ?? slots?.chat)
      : slot === "digest"
        ? (slots?.digest ?? slots?.memory_task ?? slots?.chat)
        : slot === "memory_task"
          ? (slots?.memory_task ?? slots?.chat)
          : slots?.chat;
  return resolveModelRef(config, creds, ref);
}

/**
 * 解析主模型 + 有效备用降级链（仅对 chat 槽位启用 fallbacks，跳过未配凭证或重复项）。
 */
export function resolveByokSlotChain(
  config: PsyberConfig,
  creds: StoredCredentials,
  slot: LlmSlotName = "chat",
): { ok: true; chain: ResolvedByokSlot[] } | { ok: false; reason: string } {
  const primary = resolveByokSlot(config, creds, slot);
  if (!primary.ok) return primary;

  const chain: ResolvedByokSlot[] = [primary.slot];
  if (slot === "chat" && Array.isArray(config.llm?.slots?.fallbacks)) {
    const seen = new Set<string>([`${primary.slot.providerId}:${primary.slot.modelId}`]);
    for (const fb of config.llm.slots.fallbacks) {
      const resolved = resolveModelRef(config, creds, fb);
      if (!resolved.ok) continue;
      const key = `${resolved.slot.providerId}:${resolved.slot.modelId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      chain.push(resolved.slot);
    }
  }
  return { ok: true, chain };
}

/**
 * 兜底 / 自定义模型（尤其 openai-compat）的默认单步输出上限（单位：Token）。
 * 带思考链的推理模型会把 thinking tokens 计入 max_completion_tokens / max_tokens；
 * 若给太小（如 4096），模型极易把额度耗尽在思考链里导致 finish_reason=length 无正文/无工具调用。
 * 16384 在主流模型与中转站上限内留足思考与多步写卡空间，且可由 config.json 中槽位的 maxTokens 显式覆盖。
 */
export const DEFAULT_FALLBACK_MAX_TOKENS = 16_384;

const defaultCatalog = new ModelCatalogService();

function toPiAiInputModalities(modalities?: string[]): Array<"text" | "image"> {
  if (!modalities || modalities.length === 0) return ["text", "image"];
  const out: Array<"text" | "image"> = ["text"];
  if (modalities.includes("image")) out.push("image");
  return out;
}

function buildFallbackModel(
  resolved: ResolvedByokSlot,
  catalog: ModelCatalogService = defaultCatalog,
): Model<Api> {
  const meta = catalog.lookup(resolved.modelId, {
    providerHint:
      resolved.kind === "openai-compat" || resolved.kind === "openrouter"
        ? undefined
        : resolved.kind === "google-vertex"
          ? "google"
          : resolved.kind,
    override: resolved.metadataOverride,
  });
  const defaultMaxTokens =
    resolved.maxTokens ?? meta?.maxTokens ?? DEFAULT_FALLBACK_MAX_TOKENS;
  const resolvedCost = meta?.cost
    ? {
        input: meta.cost.input,
        output: meta.cost.output,
        cacheRead: meta.cost.cacheRead ?? 0,
        cacheWrite: meta.cost.cacheWrite ?? 0,
      }
    : ZERO_COST;
  const resolvedInput = toPiAiInputModalities(meta?.inputModalities);

  if (resolved.kind === "anthropic") {
    return {
      id: resolved.modelId,
      name: meta?.name ?? resolved.modelId,
      api: "anthropic-messages",
      provider: "anthropic",
      baseUrl: resolved.baseUrl ?? "https://api.anthropic.com",
      reasoning: meta?.reasoning ?? true,
      input: resolvedInput,
      cost: resolvedCost,
      contextWindow: meta?.contextWindow ?? 200_000,
      maxTokens: defaultMaxTokens,
    };
  }
  if (resolved.kind === "openai") {
    return {
      id: resolved.modelId,
      name: meta?.name ?? resolved.modelId,
      api: "openai-responses",
      provider: "openai",
      baseUrl: resolved.baseUrl ?? "https://api.openai.com/v1",
      reasoning: meta?.reasoning ?? true,
      input: resolvedInput,
      cost: resolvedCost,
      contextWindow: meta?.contextWindow ?? 128_000,
      maxTokens: defaultMaxTokens,
    };
  }
  if (resolved.kind === "google") {
    return {
      id: resolved.modelId,
      name: meta?.name ?? resolved.modelId,
      api: "google-generative-ai",
      provider: "google",
      baseUrl: resolved.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta",
      reasoning: meta?.reasoning ?? true,
      input: resolvedInput,
      cost: resolvedCost,
      contextWindow: meta?.contextWindow ?? 1_000_000,
      maxTokens: defaultMaxTokens,
    };
  }
  if (resolved.kind === "google-vertex") {
    return {
      id: resolved.modelId,
      name: meta?.name ?? resolved.modelId,
      api: "google-vertex",
      provider: "google-vertex",
      baseUrl: resolved.baseUrl ?? "",
      reasoning: meta?.reasoning ?? true,
      input: resolvedInput,
      cost: resolvedCost,
      contextWindow: meta?.contextWindow ?? 1_000_000,
      maxTokens: defaultMaxTokens,
    };
  }
  if (resolved.kind === "openrouter") {
    return {
      id: resolved.modelId,
      name: meta?.name ?? resolved.modelId,
      api: "openai-completions",
      provider: "openrouter",
      baseUrl: resolved.baseUrl ?? "https://openrouter.ai/api/v1",
      reasoning: meta?.reasoning ?? false,
      input: resolvedInput,
      cost: resolvedCost,
      contextWindow: meta?.contextWindow ?? 128_000,
      maxTokens: defaultMaxTokens,
    };
  }
  return {
    id: resolved.modelId,
    name: meta?.name ?? resolved.modelId,
    api: "openai-completions",
    provider: resolved.providerId,
    baseUrl: resolved.baseUrl ?? "",
    reasoning: meta?.reasoning ?? false,
    input: resolvedInput,
    cost: resolvedCost,
    contextWindow: meta?.contextWindow ?? 128_000,
    maxTokens: defaultMaxTokens,
  };
}

/**
 * 基于 @earendil-works/pi-ai 构建可执行的流式模型客户端（支持 anthropic / openai / google / google-vertex / openrouter / openai-compat）。
 */
export function buildPiAiChatClient(
  resolved: ResolvedByokSlot,
  catalog: ModelCatalogService = defaultCatalog,
): PiAiChatClient {
  const models = createModels();
  let model: Model<Api>;
  const ov = resolved.metadataOverride;

  const applyOverrides = (base: Model<Api>): Model<Api> => ({
    ...base,
    ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
    ...(ov?.contextWindow ? { contextWindow: ov.contextWindow } : {}),
    ...(ov?.reasoning !== undefined ? { reasoning: ov.reasoning } : {}),
    ...(ov?.inputModalities ? { input: toPiAiInputModalities(ov.inputModalities) } : {}),
    ...(resolved.maxTokens ?? ov?.maxTokens
      ? { maxTokens: resolved.maxTokens ?? ov?.maxTokens }
      : {}),
  });

  if (resolved.kind === "anthropic") {
    models.setProvider(anthropicProvider());
    const builtin = models.getModel("anthropic", resolved.modelId);
    model = builtin ? applyOverrides(builtin) : buildFallbackModel(resolved, catalog);
  } else if (resolved.kind === "openai") {
    models.setProvider(openaiProvider());
    const builtin = models.getModel("openai", resolved.modelId);
    model = builtin ? applyOverrides(builtin) : buildFallbackModel(resolved, catalog);
  } else if (resolved.kind === "google") {
    models.setProvider(googleProvider());
    const builtin = models.getModel("google", resolved.modelId);
    model = builtin ? applyOverrides(builtin) : buildFallbackModel(resolved, catalog);
  } else if (resolved.kind === "google-vertex") {
    models.setProvider(googleVertexProvider());
    const builtin = models.getModel("google-vertex", resolved.modelId);
    model = builtin ? applyOverrides(builtin) : buildFallbackModel(resolved, catalog);
  } else if (resolved.kind === "openrouter") {
    models.setProvider(openrouterProvider());
    const builtin = models.getModel("openrouter", resolved.modelId);
    model = builtin ? applyOverrides(builtin) : buildFallbackModel(resolved, catalog);
  } else {
    model = buildFallbackModel(resolved, catalog);
    models.setProvider(
      createProvider({
        id: resolved.providerId,
        name: resolved.providerId,
        baseUrl: resolved.baseUrl,
        auth: {
          apiKey: envApiKeyAuth(`${resolved.providerId} API Key`, []),
        },
        models: [model],
        api: openAICompletionsApi(),
      }),
    );
  }

  const providerEnv =
    resolved.kind === "google-vertex" && (resolved.vertexProject || resolved.vertexLocation)
      ? {
          ...(resolved.vertexProject ? { GOOGLE_CLOUD_PROJECT: resolved.vertexProject } : {}),
          ...(resolved.vertexLocation ? { GOOGLE_CLOUD_LOCATION: resolved.vertexLocation } : {}),
        }
      : undefined;

  const supportsAudioInput = isAudioCapableSlotModel({
    kind: resolved.kind,
    modelId: resolved.modelId,
    override: resolved.metadataOverride,
    catalog,
  });

  return new PiAiChatClient(
    models,
    model,
    resolved.apiKey || undefined,
    providerEnv,
    supportsAudioInput,
  );
}

async function resolveFreshSlotApiKey(
  slot: ResolvedByokSlot,
  opts: { dataDir?: string; oauthResolver?: OAuthAuthResolver; signal?: AbortSignal },
): Promise<ResolvedByokSlot> {
  if (slot.authMode !== "oauth" || !opts.dataDir || !isOfficialOAuthKind(slot.kind)) {
    return slot;
  }
  const accessToken = await resolveOAuthAccessToken({
    dataDir: opts.dataDir,
    providerId: slot.providerId,
    kind: slot.kind,
    oauthResolver: opts.oauthResolver,
    signal: opts.signal,
  });
  return accessToken === slot.apiKey ? slot : { ...slot, apiKey: accessToken };
}

/**
 * 模型自动发现（GET /api/v1/llm/models）：
 * - 官方提供商直接读取 @earendil-works/pi-ai 内置目录并优先拉取实时 /models；
 * - openrouter 优先拉取 /models/user（按当前账号/Key 过滤）并合并 pi-ai 内置目录；
 * - openai-compat 在有 baseUrl + apiKey 时尝试请求 GET <baseUrl>/models（5s 超时），失败温和回退已配置模型。
 */
export async function discoverProviderModels(
  config: PsyberConfig,
  creds: StoredCredentials,
  providerFilter?: string,
  fetchImpl: typeof fetch = fetch,
  catalog: ModelCatalogService = defaultCatalog,
  opts?: { dataDir?: string; oauthResolver?: OAuthAuthResolver },
): Promise<DiscoveredModelInfo[]> {
  const providers = config.llm?.providers ?? {};
  const entries = providerFilter
    ? Object.entries(providers).filter(([id]) => id === providerFilter)
    : Object.entries(providers);

  const results: DiscoveredModelInfo[] = [];
  const seen = new Set<string>();
  const enrich = (
    providerId: string,
    modelId: string,
    base?: Partial<DiscoveredModelInfo>,
  ): DiscoveredModelInfo => {
    const pCfg = providers[providerId];
    const meta = catalog.lookup(modelId, {
      providerHint:
        pCfg && pCfg.kind !== "openai-compat" && pCfg.kind !== "openrouter"
          ? pCfg.kind === "google-vertex"
            ? "google"
            : pCfg.kind
          : undefined,
      override: pCfg?.modelOverrides?.[modelId],
    });
    const reasoning = meta?.reasoning ?? base?.reasoning ?? false;
    return {
      id: modelId,
      name: base?.name ?? meta?.name ?? modelId,
      provider: providerId,
      contextWindow: meta?.contextWindow ?? base?.contextWindow,
      maxTokens: meta?.maxTokens ?? base?.maxTokens,
      inputModalities: meta?.inputModalities ?? base?.inputModalities ?? ["text"],
      outputModalities: meta?.outputModalities ?? base?.outputModalities ?? ["text"],
      reasoning,
      toolCall: meta?.toolCall ?? base?.toolCall ?? true,
      ...(meta?.cost ? { cost: meta.cost } : {}),
      source: meta?.source ?? base?.source ?? "fallback",
      thinkingLevels: reasoning ? ["off", "low", "medium", "high", "xhigh"] : ["off"],
    };
  };

  const addUnique = (item: DiscoveredModelInfo) => {
    const key = `${item.provider}:${item.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push(item);
  };

  const resolveProviderToken = async (providerId: string, kind: ProviderKind, authMode: string) => {
    if (authMode === "oauth") {
      if (opts?.dataDir && isOfficialOAuthKind(kind)) {
        try {
          return await resolveOAuthAccessToken({
            dataDir: opts.dataDir,
            providerId,
            kind,
            oauthResolver: opts.oauthResolver,
            signal: AbortSignal.timeout(5000),
          });
        } catch {
          return creds.oauth?.[providerId]?.access?.trim() ?? "";
        }
      }
      return creds.oauth?.[providerId]?.access?.trim() ?? "";
    }
    return creds.apiKeys[providerId]?.trim() ?? "";
  };

  for (const [providerId, p] of entries) {
    for (const mId of p.models ?? []) {
      if (typeof mId === "string" && mId.trim()) {
        addUnique(enrich(providerId, mId.trim()));
      }
    }
    if (
      p.kind === "anthropic" ||
      p.kind === "openai" ||
      p.kind === "google" ||
      p.kind === "google-vertex" ||
      p.kind === "openrouter"
    ) {
      const apiKey = await resolveProviderToken(providerId, p.kind, p.authMode);
      // 若已配置凭证，优先拉取官网实时 /models 列表（5s 超时，失败静默回落内置目录）
      if (apiKey) {
        try {
          if (p.kind === "google") {
            const base = (p.baseUrl?.trim() || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
            const url = `${base}/models?pageSize=200`;
            const res = await fetchImpl(url, {
              headers: { "x-goog-api-key": apiKey },
              signal: AbortSignal.timeout(5000),
            });
            if (res.ok) {
              const json = (await res.json()) as {
                models?: Array<{
                  name?: string;
                  displayName?: string;
                  inputTokenLimit?: number;
                  outputTokenLimit?: number;
                  supportedGenerationMethods?: string[];
                }>;
              };
              if (Array.isArray(json.models)) {
                for (const m of json.models) {
                  const rawName = typeof m?.name === "string" ? m.name.trim() : "";
                  if (!rawName) continue;
                  const id = rawName.replace(/^models\//, "");
                  if (!id) continue;
                  addUnique(
                    enrich(providerId, id, {
                      name: m.displayName?.trim() || id,
                      contextWindow: m.inputTokenLimit,
                      maxTokens: m.outputTokenLimit,
                      source: "catalog",
                    }),
                  );
                }
              }
            }
          } else if (p.kind === "openai") {
            const base = (p.baseUrl?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
            const res = await fetchImpl(`${base}/models`, {
              headers: { authorization: `Bearer ${apiKey}` },
              signal: AbortSignal.timeout(5000),
            });
            if (res.ok) {
              const json = (await res.json()) as { data?: Array<{ id?: string }> };
              if (Array.isArray(json.data)) {
                for (const item of json.data.slice(0, 150)) {
                  if (typeof item?.id === "string" && item.id.trim()) {
                    addUnique(enrich(providerId, item.id.trim()));
                  }
                }
              }
            }
          } else if (p.kind === "anthropic") {
            const base = (p.baseUrl?.trim() || "https://api.anthropic.com").replace(/\/+$/, "");
            const url = base.endsWith("/v1") ? `${base}/models?limit=100` : `${base}/v1/models?limit=100`;
            const res = await fetchImpl(url, {
              headers: {
                "x-api-key": apiKey,
                "anthropic-version": "2023-06-01",
              },
              signal: AbortSignal.timeout(5000),
            });
            if (res.ok) {
              const json = (await res.json()) as { data?: Array<{ id?: string; display_name?: string }> };
              if (Array.isArray(json.data)) {
                for (const item of json.data) {
                  if (typeof item?.id === "string" && item.id.trim()) {
                    addUnique(
                      enrich(providerId, item.id.trim(), {
                        name: item.display_name?.trim() || item.id.trim(),
                      }),
                    );
                  }
                }
              }
            }
          } else if (p.kind === "openrouter") {
            const base = (p.baseUrl?.trim() || "https://openrouter.ai/api/v1").replace(/\/+$/, "");
            let res = await fetchImpl(`${base}/models/user`, {
              headers: { accept: "application/json", authorization: `Bearer ${apiKey}` },
              signal: AbortSignal.timeout(5000),
            });
            if (!res.ok) {
              res = await fetchImpl(`${base}/models`, {
                headers: { accept: "application/json", authorization: `Bearer ${apiKey}` },
                signal: AbortSignal.timeout(5000),
              });
            }
            if (res.ok) {
              const json = (await res.json()) as {
                data?: Array<{
                  id?: string;
                  name?: string;
                  context_length?: number;
                  top_provider?: { context_length?: number; max_completion_tokens?: number };
                }>;
              };
              if (Array.isArray(json.data)) {
                for (const item of json.data.slice(0, 200)) {
                  if (typeof item?.id === "string" && item.id.trim()) {
                    addUnique(
                      enrich(providerId, item.id.trim(), {
                        ...(typeof item.name === "string" && item.name.trim()
                          ? { name: item.name.trim() }
                          : {}),
                        contextWindow: item.top_provider?.context_length || item.context_length,
                        maxTokens: item.top_provider?.max_completion_tokens,
                        source: "catalog",
                      }),
                    );
                  }
                }
              }
            }
          }
        } catch {
          // 网络受限或网关不支持 /models 时静默回落 pi-ai 内置目录
        }
      }

      const models = createModels();
      if (p.kind === "anthropic") models.setProvider(anthropicProvider());
      else if (p.kind === "openai") models.setProvider(openaiProvider());
      else if (p.kind === "openrouter") models.setProvider(openrouterProvider());
      else if (p.kind === "google-vertex") models.setProvider(googleVertexProvider());
      else models.setProvider(googleProvider());

      const list = models.getModels(p.kind);
      for (const m of list) {
        addUnique(
          enrich(providerId, m.id, {
            name: m.name || m.id,
            contextWindow: m.contextWindow,
            maxTokens: m.maxTokens,
            inputModalities: m.input,
            outputModalities: ["text"],
            reasoning: m.reasoning,
            source: "pi-ai",
          }),
        );
      }
      if (p.kind === "google") {
        addUnique({
          id: "gemini-decision-1",
          name: "Gemini Decision 1 (Decisions API)",
          provider: providerId,
          contextWindow: 262_144,
          maxTokens: 0,
          inputModalities: ["text", "image", "audio", "video"],
          outputModalities: ["decision"],
          reasoning: false,
          toolCall: false,
          cost: { input: 0.1, output: 0 },
          source: "fallback",
          thinkingLevels: ["off"],
        });
        addUnique({
          id: "gemini-nano-banana-3",
          name: "Nano Banana 3 (Gemini Image Gen)",
          provider: providerId,
          contextWindow: 131_072,
          maxTokens: 65_536,
          inputModalities: ["text", "image", "video"],
          outputModalities: ["image", "text"],
          reasoning: false,
          toolCall: false,
          cost: { input: 1.5, output: 30 },
          source: "fallback",
          thinkingLevels: ["off"],
        });
      }
    } else if (p.baseUrl) {
      const apiKey = creds.apiKeys[providerId]?.trim() ?? "";
      try {
        const url = `${p.baseUrl.replace(/\/+$/, "")}/models`;
        const headers: Record<string, string> = {};
        if (apiKey) {
          headers.authorization = `Bearer ${apiKey}`;
        }
        const res = await fetchImpl(url, {
          headers,
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          const json = (await res.json()) as {
            data?: Array<{ id?: string; name?: string }>;
            models?: Array<{ id?: string; name?: string; displayName?: string }>;
          };
          if (Array.isArray(json.data)) {
            for (const item of json.data.slice(0, 200)) {
              if (typeof item?.id === "string" && item.id.trim()) {
                addUnique(
                  enrich(providerId, item.id.trim(), {
                    ...(typeof item.name === "string" && item.name.trim()
                      ? { name: item.name.trim() }
                      : {}),
                  }),
                );
              }
            }
          } else if (Array.isArray(json.models)) {
            for (const item of json.models.slice(0, 200)) {
              const rawId =
                (typeof item?.id === "string" && item.id.trim()) ||
                (typeof item?.name === "string" && item.name.trim().replace(/^models\//, "")) ||
                "";
              if (rawId) {
                addUnique(
                  enrich(providerId, rawId, {
                    ...(typeof item.displayName === "string" && item.displayName.trim()
                      ? { name: item.displayName.trim() }
                      : {}),
                  }),
                );
              }
            }
          }
        }
      } catch {
        // 兼容网关不支持 /models 时静默降级至已配置模型
      }
    }
  }

  const slots = config.llm?.slots;
  const configuredRefs: ModelRef[] = [
    ...(slots?.chat ? [slots.chat] : []),
    ...(slots?.chatCandidates ?? []),
    ...(slots?.fallbacks ?? []),
    ...(slots?.memory_task ? [slots.memory_task] : []),
    ...(slots?.digest ? [slots.digest] : []),
    ...(slots?.decision ? [slots.decision] : []),
    ...(slots?.vision ? [slots.vision] : []),
    ...(slots?.embedding ? [slots.embedding] : []),
    ...(slots?.reranker ? [slots.reranker] : []),
    ...(slots?.image_gen ? [slots.image_gen] : []),
  ];
  for (const ref of configuredRefs) {
    if (providerFilter && ref.provider !== providerFilter) continue;
    if (ref.provider && ref.model) {
      addUnique(enrich(ref.provider, ref.model));
    }
  }

  return results;
}

/**
 * 一键模型连通测试（POST /api/v1/llm/test）：发极短探测请求并记录耗时。
 */
export async function testModelConnection(opts: {
  config: PsyberConfig;
  creds: StoredCredentials;
  providerId: string;
  modelId: string;
  dataDir?: string;
  oauthResolver?: OAuthAuthResolver;
  clientFactory?: (resolved: ResolvedByokSlot) => ChatModelClient;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const start = Date.now();
  const resolved = resolveModelRef(opts.config, opts.creds, {
    provider: opts.providerId,
    model: opts.modelId,
    maxTokens: 16,
  });
  if (!resolved.ok) {
    return { ok: false, latencyMs: Date.now() - start, error: resolved.reason };
  }
  let activeSlot = resolved.slot;
  try {
    activeSlot = await resolveFreshSlotApiKey(activeSlot, {
      dataDir: opts.dataDir,
      oauthResolver: opts.oauthResolver,
    });
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : "OAuth 令牌续期失败",
    };
  }
  if (isGeminiDecisionModel(activeSlot.modelId)) {
    const decisionClient = new GeminiDecisionClient({
      apiKey: activeSlot.apiKey,
      modelId: activeSlot.modelId,
      baseUrl: activeSlot.baseUrl,
      fetchImpl: opts.fetchImpl,
    });
    try {
      await decisionClient.decide({
        input: "ping",
        questions: { ok: { type: "noul", instructions: "Is this a ping message?" } },
      });
      return { ok: true, latencyMs: Date.now() - start };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : "Decisions API 连通测试失败",
      };
    }
  }
  if (isEmbeddingModelId(activeSlot.modelId)) {
    const embeddingClient = buildEmbeddingClient(activeSlot, opts.fetchImpl);
    try {
      const vec = await embeddingClient.embed("ping", { taskType: "query" });
      if (vec.length === 0) {
        return { ok: false, latencyMs: Date.now() - start, error: "Embedding 模型返回空向量" };
      }
      return { ok: true, latencyMs: Date.now() - start };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : "Embedding API 连通测试失败",
      };
    }
  }
  if (isRerankerModelId(activeSlot.modelId)) {
    const rerankerClient = buildRerankerClient(activeSlot, opts.fetchImpl);
    try {
      const items = await rerankerClient.rerank("ping", ["pong"]);
      if (items.length === 0) {
        return { ok: false, latencyMs: Date.now() - start, error: "Reranker 模型返回空结果" };
      }
      return { ok: true, latencyMs: Date.now() - start };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : "Rerank API 连通测试失败",
      };
    }
  }
  if (activeSlot.kind === "google" && isGoogleImageGenModel(activeSlot.modelId)) {
    const imgClient = new GoogleImageGenClient({
      apiKey: activeSlot.apiKey,
      modelId: activeSlot.modelId,
      providerId: activeSlot.providerId,
      baseUrl: activeSlot.baseUrl,
      fetchImpl: opts.fetchImpl,
    });
    try {
      await imgClient.probe();
      return { ok: true, latencyMs: Date.now() - start };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : "生图 API 连通测试失败",
      };
    }
  }
  const client = (opts.clientFactory ?? buildPiAiChatClient)(activeSlot);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15_000);
  try {
    for await (const chunk of client.stream({
      systemPrompt: "Reply with OK.",
      messages: [{ role: "user", content: "ping", timestamp: Date.now() }],
      tools: [],
      maxTokens: 16,
      thinkingLevel: "off",
      signal: ac.signal,
    })) {
      if (chunk.type === "error") {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          error: chunk.message,
        };
      }
      if (chunk.type === "text_delta" && chunk.delta.length > 0) {
        return { ok: true, latencyMs: Date.now() - start };
      }
    }
    return { ok: true, latencyMs: Date.now() - start };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: err instanceof Error ? err.message : "连通测试失败",
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface DynamicChatModelDeps {
  dataDir: string;
  getConfig: () => PsyberConfig;
  slot?: LlmSlotName;
  catalog?: ModelCatalogService;
  oauthResolver?: OAuthAuthResolver;
  /** 可注入客户端构造工厂，供离线测试验证动态热更新与主备降级链而零外网调用 */
  clientFactory?: (resolved: ResolvedByokSlot) => ChatModelClient;
}

/**
 * 动态 BYOK / OAuth 模型路由器（Ring 1.5 支持主备模型降级链）：
 * - 每次发轮前热读取 config.json + credentials.json，OAuth 凭证临期时自动加锁续期；
 * - 主模型在尚未产生输出前遇到 429 / 5xx 可重试错误时，按 slots.fallbacks 顺序自动无缝降级到备用模型；
 * - 按配置签名缓存底层 PiAiChatClient，配置不变时零重复构建开销。
 */
let cachedBuiltinModelsRegistry: ReturnType<typeof createModels> | null = null;

function getBuiltinModelsRegistry(): ReturnType<typeof createModels> {
  if (!cachedBuiltinModelsRegistry) {
    const m = createModels();
    m.setProvider(anthropicProvider());
    m.setProvider(openaiProvider());
    m.setProvider(googleProvider());
    m.setProvider(googleVertexProvider());
    m.setProvider(openrouterProvider());
    cachedBuiltinModelsRegistry = m;
  }
  return cachedBuiltinModelsRegistry;
}

/**
 * 同步解析指定槽位当前主模型的上下文窗口大小（不依赖凭证加载或首轮请求）：
 * - 优先使用 provider.modelOverrides[model].contextWindow；
 * - 其次查 @earendil-works/pi-ai 内置目录与 ModelCatalogService；
 * - 兜底按协议默认窗口返回，避免冷启动首轮前或设置切模型后容量条分母错位。
 */
export function resolveConfiguredSlotContextWindow(
  config: PsyberConfig,
  slot: LlmSlotName,
  catalog: ModelCatalogService = defaultCatalog,
): number {
  const slots = config.llm?.slots;
  const ref =
    slot === "digest"
      ? (slots?.digest ?? slots?.memory_task ?? slots?.chat)
      : slot === "memory_task"
        ? (slots?.memory_task ?? slots?.chat)
        : slots?.chat;
  if (!ref?.provider || !ref?.model) return 200_000;
  const providerCfg = config.llm?.providers?.[ref.provider];
  if (!providerCfg) return 200_000;

  const override = providerCfg.modelOverrides?.[ref.model];
  if (typeof override?.contextWindow === "number" && Number.isFinite(override.contextWindow) && override.contextWindow > 0) {
    return Math.floor(override.contextWindow);
  }

  if (
    providerCfg.kind === "anthropic" ||
    providerCfg.kind === "openai" ||
    providerCfg.kind === "google" ||
    providerCfg.kind === "google-vertex" ||
    providerCfg.kind === "openrouter"
  ) {
    const builtin = getBuiltinModelsRegistry().getModel(providerCfg.kind, ref.model);
    if (builtin?.contextWindow && builtin.contextWindow > 0) {
      return builtin.contextWindow;
    }
  }

  const meta = catalog.lookup(ref.model, {
    providerHint:
      providerCfg.kind === "openai-compat" || providerCfg.kind === "openrouter"
        ? undefined
        : providerCfg.kind === "google-vertex"
          ? "google"
          : providerCfg.kind,
    override,
  });
  if (meta?.contextWindow && meta.contextWindow > 0) {
    return meta.contextWindow;
  }

  if (providerCfg.kind === "anthropic") return 200_000;
  if (providerCfg.kind === "google" || providerCfg.kind === "google-vertex") return 1_000_000;
  return 128_000;
}

export function isAudioCapableSlotModel(opts: {
  kind: string;
  modelId: string;
  override?: ModelMetadataOverride;
  catalog: ModelCatalogService;
}): boolean {
  if (
    opts.kind !== "google" &&
    opts.kind !== "google-vertex" &&
    opts.kind !== "openai-compat" &&
    opts.kind !== "openrouter"
  ) {
    return false;
  }
  if (Array.isArray(opts.override?.inputModalities)) {
    return opts.override.inputModalities.includes("audio");
  }
  const meta = opts.catalog.lookup(opts.modelId, {
    providerHint:
      opts.kind === "openai-compat" || opts.kind === "openrouter"
        ? undefined
        : opts.kind === "google-vertex"
          ? "google"
          : opts.kind,
    override: opts.override,
  });
  if (meta?.inputModalities?.includes("audio")) {
    return true;
  }
  const rawLower = opts.modelId.trim().toLowerCase();
  const cleanId = rawLower.includes("/") ? rawLower.split("/").pop()! : rawLower;
  const noModelsPrefix = cleanId.replace(/^models\//, "");
  if (
    noModelsPrefix.startsWith("gemini-") &&
    !noModelsPrefix.includes("embedding") &&
    !noModelsPrefix.includes("decision") &&
    !noModelsPrefix.includes("-image") &&
    !noModelsPrefix.includes("nano-banana")
  ) {
    return true;
  }
  if (noModelsPrefix.startsWith("gpt-4o-audio") || noModelsPrefix.startsWith("gpt-audio")) {
    return true;
  }
  return false;
}

export function resolveConfiguredSlotSupportsAudio(
  config: PsyberConfig,
  slot: LlmSlotName,
  catalog: ModelCatalogService = defaultCatalog,
): boolean {
  const slots = config.llm?.slots;
  const ref =
    slot === "digest"
      ? (slots?.digest ?? slots?.memory_task ?? slots?.chat)
      : slot === "memory_task"
        ? (slots?.memory_task ?? slots?.chat)
        : slots?.chat;
  if (!ref?.provider || !ref?.model) return false;
  const providerCfg = config.llm?.providers?.[ref.provider];
  if (!providerCfg) return false;
  return isAudioCapableSlotModel({
    kind: providerCfg.kind,
    modelId: ref.model,
    override: providerCfg.modelOverrides?.[ref.model],
    catalog,
  });
}

function stripAudioBlocksForNonAudioModel(messages: ChatMessage[]): ChatMessage[] {
  let changed = false;
  const next = messages.map((msg) => {
    if (msg.role === "toolResult" && msg.audios && msg.audios.length > 0) {
      changed = true;
      const { audios: _removed, ...rest } = msg;
      return {
        ...rest,
        content: rest.content.replace(
          /已载入音频原声/g,
          "音频原声已省略（当前备用模型暂不支持直听）",
        ),
      };
    }
    if (msg.role !== "user" || typeof msg.content === "string") return msg;
    const hadAudio = msg.content.some((part) => part.type === "audio");
    if (!hadAudio) return msg;
    changed = true;
    const filtered = msg.content
      .filter((part) => part.type !== "audio")
      .map((part) => {
        if (part.type !== "text") return part;
        const rewritten = part.text.replace(
          /\[附带了音频原声，可直接聆听：media:[a-f0-9]+\]/gi,
          "[附带了音频原声，但当前备用模型暂不支持直听]",
        );
        return rewritten === part.text ? part : { ...part, text: rewritten };
      });
    return {
      ...msg,
      content: filtered.length > 0 ? filtered : [{ type: "text" as const, text: " " }],
    };
  });
  return changed ? next : messages;
}

export class DynamicChatModel implements ChatModelClient {
  private readonly slot: LlmSlotName;
  private readonly clientFactory: (resolved: ResolvedByokSlot) => ChatModelClient;
  private readonly clientCache = new Map<string, ChatModelClient>();
  private activeClient: ChatModelClient | null = null;
  private activeModelId: string | undefined;
  private activeSlotSignature: string | null = null;

  constructor(private readonly deps: DynamicChatModelDeps) {
    this.slot = deps.slot ?? "chat";
    this.clientFactory =
      deps.clientFactory ?? ((resolved) => buildPiAiChatClient(resolved, deps.catalog));
  }

  private currentPrimarySlotSignature(): string {
    const cfg = this.deps.getConfig();
    const slots = cfg.llm?.slots;
    const ref =
      this.slot === "digest"
        ? (slots?.digest ?? slots?.memory_task ?? slots?.chat)
        : this.slot === "memory_task"
          ? (slots?.memory_task ?? slots?.chat)
          : slots?.chat;
    if (!ref?.provider || !ref?.model) return "";
    const p = cfg.llm?.providers?.[ref.provider];
    const ovCtx = p?.modelOverrides?.[ref.model]?.contextWindow ?? "";
    const ovMod = p?.modelOverrides?.[ref.model]?.inputModalities?.join(",") ?? "";
    return `${ref.provider}|${p?.kind ?? ""}|${ref.model}|${ovCtx}|${ovMod}`;
  }

  get contextWindow(): number {
    // 仅当 activeClient 与当前主槽位配置一致（或刚发生同配置降级）时优先取 activeClient.contextWindow；
    // 冷启动首轮前或用户在设置里改了模型/窗口覆盖后，直接按最新配置实时计算，避免回落成硬编码 200k。
    const currentSig = this.currentPrimarySlotSignature();
    if (this.activeClient && this.activeSlotSignature === currentSig) {
      return this.activeClient.contextWindow;
    }
    return resolveConfiguredSlotContextWindow(
      this.deps.getConfig(),
      this.slot,
      this.deps.catalog ?? defaultCatalog,
    );
  }

  get modelId(): string | undefined {
    const slots = this.deps.getConfig().llm?.slots;
    const slotRef =
      this.slot === "digest"
        ? (slots?.digest ?? slots?.memory_task ?? slots?.chat)
        : this.slot === "memory_task"
          ? (slots?.memory_task ?? slots?.chat)
          : slots?.chat;
    return this.activeModelId ?? this.activeClient?.modelId ?? slotRef?.model;
  }

  get providerId(): string | undefined {
    return this.activeClient?.providerId;
  }

  get supportsAudioInput(): boolean {
    const currentSig = this.currentPrimarySlotSignature();
    if (this.activeClient && this.activeSlotSignature === currentSig) {
      return Boolean(this.activeClient.supportsAudioInput);
    }
    return resolveConfiguredSlotSupportsAudio(
      this.deps.getConfig(),
      this.slot,
      this.deps.catalog ?? defaultCatalog,
    );
  }

  private getOrCreateClient(s: ResolvedByokSlot): ChatModelClient {
    const signature = [
      s.providerId,
      s.kind,
      s.authMode ?? "api_key",
      s.baseUrl ?? "",
      s.vertexProject ?? "",
      s.vertexLocation ?? "",
      s.modelId,
      s.apiKey,
      String(s.maxTokens ?? ""),
      String(s.metadataOverride?.contextWindow ?? ""),
      String(s.metadataOverride?.maxTokens ?? ""),
      s.metadataOverride?.inputModalities?.join(",") ?? "",
    ].join("|");
    let client = this.clientCache.get(signature);
    if (!client) {
      client = this.clientFactory(s);
      if (this.clientCache.size > 16) {
        this.clientCache.clear();
      }
      this.clientCache.set(signature, client);
    }
    return client;
  }

  async *stream(request: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
    const creds = await loadCredentials(this.deps.dataDir);
    const resolved = resolveByokSlotChain(this.deps.getConfig(), creds, this.slot);
    if (!resolved.ok) {
      yield {
        type: "error",
        code: "AUTH_EXPIRED",
        message: resolved.reason,
        retryable: false,
      };
      return;
    }

    const chain = resolved.chain;
    let lastErrorChunk: Extract<ChatStreamChunk, { type: "error" }> | null = null;

    for (let i = 0; i < chain.length; i++) {
      let candidate = chain[i]!;
      try {
        candidate = await resolveFreshSlotApiKey(candidate, {
          dataDir: this.deps.dataDir,
          oauthResolver: this.deps.oauthResolver,
          signal: request.signal,
        });
      } catch (err) {
        yield {
          type: "error",
          code: "AUTH_EXPIRED",
          message: err instanceof Error ? err.message : "OAuth 授权已过期，请在设置中重新登录",
          retryable: false,
        };
        return;
      }
      const client = this.getOrCreateClient(candidate);
      this.activeClient = client;
      this.activeModelId = candidate.modelId;
      this.activeSlotSignature = this.currentPrimarySlotSignature();

      let producedOutput = false;
      let retryableFail: Extract<ChatStreamChunk, { type: "error" }> | null = null;

      const effectiveMessages = client.supportsAudioInput
        ? request.messages
        : stripAudioBlocksForNonAudioModel(request.messages);

      for await (const chunk of client.stream({
        ...request,
        messages: effectiveMessages,
        temperature: request.temperature ?? candidate.temperature,
        maxTokens: request.maxTokens ?? candidate.maxTokens,
      })) {
        if (chunk.type === "error") {
          const canFallback =
            !producedOutput &&
            i < chain.length - 1 &&
            (chunk.code === "RATE_LIMITED" || chunk.code === "PROVIDER_ERROR");
          if (canFallback) {
            retryableFail = chunk;
            break;
          }
          yield chunk;
          return;
        }
        if (
          chunk.type === "text_delta" ||
          chunk.type === "thinking_delta" ||
          chunk.type === "tool_call"
        ) {
          producedOutput = true;
        }
        yield chunk;
      }

      if (retryableFail) {
        lastErrorChunk = retryableFail;
        continue;
      }
      return;
    }

    if (lastErrorChunk) {
      yield lastErrorChunk;
    }
  }
}
