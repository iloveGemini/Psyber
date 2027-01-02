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

import { SystemClock, type Clock } from "../core/clock.ts";
import type {
  ModelMetadataOverride,
  ModelRef,
  PsyberConfig,
  ThinkingLevel,
} from "../core/config.ts";
import { loadCredentials, type StoredCredentials } from "../core/credentials.ts";
import { noopLogger, sanitizeLogError, type RuntimeLogger } from "../core/logger.ts";
import {
  doesProviderSupportPromptCache,
  estimateTokenCostUsd,
  evaluateUnexpectedCacheMiss,
  type LlmCallStatus,
  type TelemetryStore,
} from "../core/telemetry.ts";
import {
  buildProbeCacheKey,
  capabilitiesToPiAiInput,
  isModalityDirectAllowed,
  ModelProbeCacheStore,
  resolveModelCapabilities,
  resolveProviderApi,
  type MediaModality,
  type ResolvedModelCapabilities,
} from "./capabilities.ts";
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
import { loadMultimodalRoutingTemplates } from "./modality_prompts.ts";
import {
  isOfficialOAuthKind,
  resolveOAuthAccessToken,
  type OAuthAuthResolver,
} from "./oauth.ts";
import {
  runModelCapabilitiesProbe,
  type ProbeCapabilitiesReport,
  type ProbeTargetModality,
} from "./probe.ts";

export type LlmSlotName =
  | "chat"
  | "memory_task"
  | "digest"
  | "cinema_digest"
  | "decision"
  | "embedding"
  | "image_gen";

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
  /** Spec 11 三层裁决后的多模态能力视图（只读，供设置页渲染徽章与诊断） */
  resolvedCapabilities?: ResolvedModelCapabilities;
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
  const timer = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), safeMs);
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
 * 严格解析显式配置的单个槽位（不做回落，未配置直接返回 ok: false）：
 * - 后台异步历史归档摘要仅允许使用显式 `digest`；
 * - 前台同步模态代理解析按 `digest` → 显式 `memory_task` 解析，绝不回落 `chat`。
 */
export function resolveExplicitByokSlot(
  config: PsyberConfig,
  creds: StoredCredentials,
  slot: "chat" | "memory_task" | "digest" | "cinema_digest",
): ResolveSlotResult {
  const ref = config.llm?.slots?.[slot];
  if (!ref || !ref.provider?.trim() || !ref.model?.trim()) {
    return { ok: false, reason: `尚未显式配置 ${slot} 槽位` };
  }
  return resolveModelRef(config, creds, ref);
}

/**
 * 解析前台同步模态代理解析槽位（Spec 11 §4.1）：
 * 优先显式 `digest`（要求能力视图支持目标模态）→ 可选回落显式 `memory_task`（要求支持目标模态）；
 * 绝不回落至 `chat` 本身，避免死循环或无效调用。
 */
export function resolveForegroundProxySlot(opts: {
  config: PsyberConfig;
  creds: StoredCredentials;
  modality: MediaModality;
  catalog?: ModelCatalogService;
  probeCache?: ModelProbeCacheStore;
}): { ok: true; slot: ResolvedByokSlot; slotName: "digest" | "memory_task"; capabilities: ResolvedModelCapabilities } | { ok: false; reason: string } {
  const catalog = opts.catalog ?? defaultCatalog;
  for (const slotName of ["digest", "memory_task"] as const) {
    const resolved = resolveExplicitByokSlot(opts.config, opts.creds, slotName);
    if (!resolved.ok) continue;
    const builtin =
      resolved.slot.kind === "anthropic" ||
      resolved.slot.kind === "openai" ||
      resolved.slot.kind === "google" ||
      resolved.slot.kind === "google-vertex" ||
      resolved.slot.kind === "openrouter"
        ? getBuiltinModelsRegistry().getModel(resolved.slot.kind, resolved.slot.modelId)
        : undefined;
    const caps = resolveModelCapabilities({
      providerId: resolved.slot.providerId,
      kind: resolved.slot.kind,
      modelId: resolved.slot.modelId,
      baseUrl: resolved.slot.baseUrl,
      override: resolved.slot.metadataOverride,
      catalog,
      builtinInputModalities: builtin?.input,
      builtinReasoning: builtin?.reasoning,
      probeCache: opts.probeCache,
    });
    if (caps[opts.modality].status === "supported") {
      return { ok: true, slot: resolved.slot, slotName, capabilities: caps };
    }
  }
  return {
    ok: false,
    reason: `显式 digest / memory_task 槽位均未启用 ${opts.modality} 输入能力`,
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
  if (slot === "image_gen") {
    if (!slots?.image_gen?.provider?.trim() || !slots?.image_gen?.model?.trim()) {
      return { ok: false, reason: "尚未配置生图模型槽位（image_gen），请在设置 → 模型配置中选择 Google 生图模型" };
    }
    return resolveModelRef(config, creds, slots.image_gen);
  }
  if (slot === "cinema_digest") {
    const cinemaRef =
      slots?.cinema_digest?.provider?.trim() && slots?.cinema_digest?.model?.trim()
        ? slots.cinema_digest
        : slots?.digest?.provider?.trim() && slots?.digest?.model?.trim()
          ? slots.digest
          : undefined;
    if (!cinemaRef) {
      return {
        ok: false,
        reason: "尚未配置伴看剧情摘要槽位（cinema_digest）或附件摘要槽位（digest）",
      };
    }
    return resolveModelRef(config, creds, cinemaRef);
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

function buildFallbackModel(
  resolved: ResolvedByokSlot,
  catalog: ModelCatalogService = defaultCatalog,
  resolvedInputOverride?: Array<"text" | "image">,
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
  const resolvedInput = resolvedInputOverride ?? ["text", "image"];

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

export interface BuildPiAiChatClientOptions {
  probeCache?: ModelProbeCacheStore;
  /** 仅探针实测图片能力时使用：强制放行 image 输入以测试上游真实行为 */
  forceImageInput?: boolean;
  /** 可选结构化运行日志器（传递给 prompt-debug 等警告） */
  logger?: RuntimeLogger;
  telemetry?: TelemetryStore;
  clock?: Clock;
}

/**
 * 基于 @earendil-works/pi-ai 构建可执行的流式模型客户端（支持 anthropic / openai / google / google-vertex / openrouter / openai-compat）。
 */
export function buildPiAiChatClient(
  resolved: ResolvedByokSlot,
  catalog: ModelCatalogService = defaultCatalog,
  opts?: BuildPiAiChatClientOptions,
): PiAiChatClient {
  const models = createModels();
  let model: Model<Api>;
  let builtin: Model<Api> | undefined;
  const ov = resolved.metadataOverride;

  if (resolved.kind === "anthropic") {
    models.setProvider(anthropicProvider());
    builtin = models.getModel("anthropic", resolved.modelId);
  } else if (resolved.kind === "openai") {
    models.setProvider(openaiProvider());
    builtin = models.getModel("openai", resolved.modelId);
  } else if (resolved.kind === "google") {
    models.setProvider(googleProvider());
    builtin = models.getModel("google", resolved.modelId);
  } else if (resolved.kind === "google-vertex") {
    models.setProvider(googleVertexProvider());
    builtin = models.getModel("google-vertex", resolved.modelId);
  } else if (resolved.kind === "openrouter") {
    models.setProvider(openrouterProvider());
    builtin = models.getModel("openrouter", resolved.modelId);
  }

  const capabilities = resolveModelCapabilities({
    providerId: resolved.providerId,
    kind: resolved.kind,
    modelId: resolved.modelId,
    baseUrl: resolved.baseUrl,
    override: resolved.metadataOverride,
    catalog,
    builtinInputModalities: builtin?.input,
    builtinReasoning: builtin?.reasoning,
    probeCache: opts?.probeCache,
  });

  const piAiInput: Array<"text" | "image"> = opts?.forceImageInput
    ? ["text", "image"]
    : capabilitiesToPiAiInput(capabilities);

  const applyOverrides = (base: Model<Api>): Model<Api> => ({
    ...base,
    ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
    ...(ov?.contextWindow ? { contextWindow: ov.contextWindow } : {}),
    ...(ov?.reasoning !== undefined ? { reasoning: ov.reasoning } : {}),
    input: piAiInput,
    ...(resolved.maxTokens ?? ov?.maxTokens
      ? { maxTokens: resolved.maxTokens ?? ov?.maxTokens }
      : {}),
  });

  if (builtin) {
    model = applyOverrides(builtin);
  } else if (
    resolved.kind === "anthropic" ||
    resolved.kind === "openai" ||
    resolved.kind === "google" ||
    resolved.kind === "google-vertex" ||
    resolved.kind === "openrouter"
  ) {
    model = buildFallbackModel(resolved, catalog, piAiInput);
  } else {
    model = buildFallbackModel(resolved, catalog, piAiInput);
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

  return new PiAiChatClient(
    models,
    model,
    resolved.apiKey || undefined,
    providerEnv,
    isModalityDirectAllowed("audio", capabilities.audio),
    capabilities,
    opts?.logger,
    opts?.telemetry,
    opts?.clock,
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
  opts?: { dataDir?: string; oauthResolver?: OAuthAuthResolver; probeCache?: ModelProbeCacheStore },
): Promise<DiscoveredModelInfo[]> {
  const probeCache = opts?.probeCache ?? (opts?.dataDir ? new ModelProbeCacheStore(opts.dataDir) : undefined);
  if (probeCache) {
    await probeCache.loadFromDisk();
  }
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
    const resolvedCapabilities = pCfg
      ? resolveModelCapabilities({
          providerId,
          kind: pCfg.kind,
          modelId,
          baseUrl: pCfg.baseUrl,
          override: pCfg.modelOverrides?.[modelId],
          catalog,
          builtinInputModalities: base?.source === "pi-ai" ? base.inputModalities : undefined,
          builtinReasoning: base?.reasoning,
          builtinToolCall: base?.toolCall,
          probeCache,
        })
      : undefined;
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
      ...(resolvedCapabilities ? { resolvedCapabilities } : {}),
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
    ...(slots?.cinema_digest ? [slots.cinema_digest] : []),
    ...(slots?.decision ? [slots.decision] : []),
    ...(slots?.embedding ? [slots.embedding] : []),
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
 * 一键模型连通测试与按需分级多模态能力探测（POST /api/v1/llm/test）：
 * - 不传 probe 时仅跑极短文本/专用槽位探活，100% 向下兼容；
 * - 传 probe（如 ["text", "image", "audio"]）时走 Spec 11 分级实测探针并缓存至 model_probe_cache.json。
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
  catalog?: ModelCatalogService;
  probeCache?: ModelProbeCacheStore;
  probe?: ProbeTargetModality[];
  force?: boolean;
  perModalityTimeoutMs?: number;
  nowMs?: () => number;
  logger?: RuntimeLogger;
  telemetry?: TelemetryStore;
  clock?: Clock;
}): Promise<{
  ok: boolean;
  latencyMs: number;
  error?: string;
  capabilities?: ProbeCapabilitiesReport;
}> {
  const clock = opts.clock ?? new SystemClock();
  const start = opts.nowMs ? opts.nowMs() : clock.now();
  const elapsed = () => Math.max(0, (opts.nowMs ? opts.nowMs() : clock.now()) - start);
  const isCapabilityProbe = Array.isArray(opts.probe) && opts.probe.length > 0;
  const resolved = resolveModelRef(opts.config, opts.creds, {
    provider: opts.providerId,
    model: opts.modelId,
    maxTokens: isCapabilityProbe ? 256 : 16,
  });
  if (!resolved.ok) {
    return { ok: false, latencyMs: elapsed(), error: resolved.reason };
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
      latencyMs: elapsed(),
      error: err instanceof Error ? err.message : "OAuth 令牌续期失败",
    };
  }
  if (isGeminiDecisionModel(activeSlot.modelId)) {
    const decisionClient = new GeminiDecisionClient({
      apiKey: activeSlot.apiKey,
      modelId: activeSlot.modelId,
      baseUrl: activeSlot.baseUrl,
      fetchImpl: opts.fetchImpl,
      logger: opts.logger,
    });
    try {
      await decisionClient.decide({
        purpose: "probe",
        input: "ping",
        questions: { ok: { type: "noul", instructions: "Is this a ping message?" } },
        trace: { slot: "decision", skipTelemetry: true },
      });
      opts.telemetry?.recordLlmCall({
        purpose: "probe",
        provider: activeSlot.providerId,
        model: activeSlot.modelId,
        slot: "decision",
        status: "ok",
        stopReason: "stop",
        durationMs: elapsed(),
      });
      return { ok: true, latencyMs: elapsed() };
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === "TimeoutError";
      opts.telemetry?.recordLlmCall({
        purpose: "probe",
        provider: activeSlot.providerId,
        model: activeSlot.modelId,
        slot: "decision",
        status: isTimeout ? "timeout" : "error",
        stopReason: "error",
        errorCode: isTimeout ? "TIMEOUT" : "PROVIDER_ERROR",
        durationMs: elapsed(),
      });
      return {
        ok: false,
        latencyMs: elapsed(),
        error: err instanceof Error ? err.message : "Decisions API 连通测试失败",
      };
    }
  }
  if (isEmbeddingModelId(activeSlot.modelId)) {
    let inputTokens = 0;
    const embeddingClient = buildEmbeddingClient(activeSlot, opts.fetchImpl, (u) => {
      inputTokens += u.inputTokens;
    });
    try {
      const vec = await embeddingClient.embed("ping", {
        purpose: "probe",
        taskType: "query",
        trace: { slot: "embedding", skipTelemetry: true },
      });
      if (vec.length === 0) {
        opts.telemetry?.recordLlmCall({
          purpose: "probe",
          provider: activeSlot.providerId,
          model: activeSlot.modelId,
          slot: "embedding",
          status: "error",
          stopReason: "error",
          errorCode: "EMPTY_VECTOR",
          inputTokens,
          durationMs: elapsed(),
        });
        return { ok: false, latencyMs: elapsed(), error: "Embedding 模型返回空向量" };
      }
      opts.telemetry?.recordLlmCall({
        purpose: "probe",
        provider: activeSlot.providerId,
        model: activeSlot.modelId,
        slot: "embedding",
        status: "ok",
        stopReason: "stop",
        inputTokens,
        durationMs: elapsed(),
      });
      return { ok: true, latencyMs: elapsed() };
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === "TimeoutError";
      opts.telemetry?.recordLlmCall({
        purpose: "probe",
        provider: activeSlot.providerId,
        model: activeSlot.modelId,
        slot: "embedding",
        status: isTimeout ? "timeout" : "error",
        stopReason: "error",
        errorCode: isTimeout ? "TIMEOUT" : "PROVIDER_ERROR",
        inputTokens,
        durationMs: elapsed(),
      });
      return {
        ok: false,
        latencyMs: elapsed(),
        error: err instanceof Error ? err.message : "Embedding API 连通测试失败",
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
      opts.telemetry?.recordLlmCall({
        purpose: "probe",
        provider: activeSlot.providerId,
        model: activeSlot.modelId,
        slot: "image_gen",
        status: "ok",
        stopReason: "stop",
        durationMs: elapsed(),
      });
      return { ok: true, latencyMs: elapsed() };
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === "TimeoutError";
      opts.telemetry?.recordLlmCall({
        purpose: "probe",
        provider: activeSlot.providerId,
        model: activeSlot.modelId,
        slot: "image_gen",
        status: isTimeout ? "timeout" : "error",
        stopReason: "error",
        errorCode: isTimeout ? "TIMEOUT" : "PROVIDER_ERROR",
        durationMs: elapsed(),
      });
      return {
        ok: false,
        latencyMs: elapsed(),
        error: err instanceof Error ? err.message : "生图 API 连通测试失败",
      };
    }
  }

  if (isCapabilityProbe) {
    const probeCache =
      opts.probeCache ?? (opts.dataDir ? new ModelProbeCacheStore(opts.dataDir) : undefined);
    return runModelCapabilitiesProbe({
      providerId: activeSlot.providerId,
      kind: activeSlot.kind,
      modelId: activeSlot.modelId,
      baseUrl: activeSlot.baseUrl,
      modalities: opts.probe!,
      force: opts.force,
      probeCache,
      perModalityTimeoutMs: opts.perModalityTimeoutMs,
      nowMs: opts.nowMs,
      createClient: ({ forceImageInput }) =>
        opts.clientFactory
          ? opts.clientFactory(activeSlot)
          : buildPiAiChatClient(activeSlot, opts.catalog ?? defaultCatalog, {
              probeCache,
              forceImageInput,
              logger: opts.logger,
              telemetry: opts.telemetry,
              clock,
            }),
    });
  }

  const client = opts.clientFactory
    ? opts.clientFactory(activeSlot)
    : buildPiAiChatClient(activeSlot, opts.catalog ?? defaultCatalog, {
        probeCache: opts.probeCache,
        logger: opts.logger,
        telemetry: opts.telemetry,
        clock,
      });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new DOMException("timeout", "TimeoutError")), 15_000);
  let probeStatus: LlmCallStatus = "ok";
  let probeErrorCode: string | null = null;
  let probeTtftMs: number | null = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let estimatedCostUsd = 0;
  try {
    for await (const chunk of client.stream({
      purpose: "probe",
      systemPrompt: "Reply with OK.",
      messages: [{ role: "user", content: "ping", timestamp: clock.now() }],
      tools: [],
      maxTokens: 16,
      thinkingLevel: "off",
      signal: ac.signal,
      trace: { slot: "chat", skipTelemetry: true },
    })) {
      if (chunk.type === "error") {
        probeStatus = "error";
        probeErrorCode = chunk.code;
        return {
          ok: false,
          latencyMs: elapsed(),
          error: chunk.message,
        };
      }
      if (chunk.type === "usage") {
        inputTokens = chunk.inputTokens;
        outputTokens = chunk.outputTokens;
        estimatedCostUsd = chunk.estimatedCostUsd ?? 0;
      } else if (chunk.type === "text_delta" && chunk.delta.length > 0) {
        if (probeTtftMs === null) probeTtftMs = elapsed();
        return { ok: true, latencyMs: elapsed() };
      }
    }
    return { ok: true, latencyMs: elapsed() };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "TimeoutError";
    probeStatus = isTimeout ? "timeout" : "error";
    probeErrorCode = isTimeout ? "TIMEOUT" : "PROVIDER_ERROR";
    return {
      ok: false,
      latencyMs: elapsed(),
      error: err instanceof Error ? err.message : "连通测试失败",
    };
  } finally {
    clearTimeout(timer);
    opts.telemetry?.recordLlmCall({
      purpose: "probe",
      provider: activeSlot.providerId,
      model: activeSlot.modelId,
      slot: "chat",
      status: probeStatus,
      stopReason: probeStatus === "ok" ? "stop" : "error",
      errorCode: probeErrorCode,
      inputTokens,
      outputTokens,
      estimatedCostUsd,
      ttftMs: probeTtftMs,
      durationMs: elapsed(),
    });
  }
}

export interface DynamicChatModelDeps {
  dataDir: string;
  getConfig: () => PsyberConfig;
  slot?: LlmSlotName;
  catalog?: ModelCatalogService;
  probeCache?: ModelProbeCacheStore;
  promptsDir?: string;
  oauthResolver?: OAuthAuthResolver;
  /** 可注入客户端构造工厂，供离线测试验证动态热更新与主备降级链而零外网调用 */
  clientFactory?: (resolved: ResolvedByokSlot) => ChatModelClient;
  /** 可选结构化运行日志器（缺省 No-op） */
  logger?: RuntimeLogger;
  /** 可选派生统计存储（统一在 DynamicChatModel 记录一次） */
  telemetry?: TelemetryStore;
  /** 可选时钟（供耗时与 TTFT 计算） */
  clock?: Clock;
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
    slot === "cinema_digest"
      ? (slots?.cinema_digest ?? slots?.digest)
      : slot === "digest"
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
  providerId?: string;
  kind: string;
  modelId: string;
  baseUrl?: string;
  override?: ModelMetadataOverride;
  catalog: ModelCatalogService;
  probeCache?: ModelProbeCacheStore;
}): boolean {
  const caps = resolveModelCapabilities({
    providerId: opts.providerId ?? opts.kind,
    kind: opts.kind,
    modelId: opts.modelId,
    baseUrl: opts.baseUrl,
    override: opts.override,
    catalog: opts.catalog,
    probeCache: opts.probeCache,
  });
  return isModalityDirectAllowed("audio", caps.audio);
}

/**
 * 解析指定槽位当前配置模型的完整三层能力视图（无凭证 I/O，支持热读取）。
 * - explicitOnly=true 时仅当该槽位显式配置才返回能力视图，不做回落（供后台异步 digest 与前台同步代理使用）。
 */
export function resolveConfiguredSlotCapabilities(
  config: PsyberConfig,
  slot: LlmSlotName,
  opts?: {
    catalog?: ModelCatalogService;
    probeCache?: ModelProbeCacheStore;
    explicitOnly?: boolean;
  },
): ResolvedModelCapabilities | null {
  const slots = config.llm?.slots;
  const ref = opts?.explicitOnly
    ? (slot === "cinema_digest"
        ? slots?.cinema_digest
        : slot === "digest"
          ? slots?.digest
          : slot === "memory_task"
            ? slots?.memory_task
            : slot === "chat"
              ? slots?.chat
              : undefined)
    : slot === "cinema_digest"
      ? (slots?.cinema_digest ?? slots?.digest)
      : slot === "digest"
        ? (slots?.digest ?? slots?.memory_task ?? slots?.chat)
        : slot === "memory_task"
          ? (slots?.memory_task ?? slots?.chat)
          : slots?.chat;
  if (!ref?.provider?.trim() || !ref?.model?.trim()) return null;
  const providerId = ref.provider.trim();
  const modelId = ref.model.trim();
  const providerCfg = config.llm?.providers?.[providerId];
  if (!providerCfg) return null;

  let builtin: Model<Api> | undefined;
  if (
    providerCfg.kind === "anthropic" ||
    providerCfg.kind === "openai" ||
    providerCfg.kind === "google" ||
    providerCfg.kind === "google-vertex" ||
    providerCfg.kind === "openrouter"
  ) {
    builtin = getBuiltinModelsRegistry().getModel(providerCfg.kind, modelId);
  }

  return resolveModelCapabilities({
    providerId,
    kind: providerCfg.kind,
    modelId,
    baseUrl: providerCfg.baseUrl,
    override: providerCfg.modelOverrides?.[modelId],
    catalog: opts?.catalog ?? defaultCatalog,
    builtinInputModalities: builtin?.input,
    builtinReasoning: builtin?.reasoning,
    probeCache: opts?.probeCache,
  });
}

export function resolveConfiguredSlotSupportsAudio(
  config: PsyberConfig,
  slot: LlmSlotName,
  catalog: ModelCatalogService = defaultCatalog,
  probeCache?: ModelProbeCacheStore,
): boolean {
  const caps = resolveConfiguredSlotCapabilities(config, slot, { catalog, probeCache });
  return caps ? isModalityDirectAllowed("audio", caps.audio) : false;
}

/**
 * Spec 11 §4.4 候选链对称剥离：
 * 对主模型与每个备用候选统一按其能力视图剥离不支持的音频 / 视频块（含当轮消息、历史消息与 toolResult），
 * 图片块则由 pi-ai 依据候选 Model.input (["text"]) 自动降级，避免重复造轮子。
 */
export function stripUnsupportedMediaBlocks(
  messages: ChatMessage[],
  caps: Pick<ResolvedModelCapabilities, "audio" | "video">,
  promptsDir?: string,
): ChatMessage[] {
  const allowAudio = isModalityDirectAllowed("audio", caps.audio);
  const allowVideo = isModalityDirectAllowed("video", caps.video);
  if (allowAudio && allowVideo) return messages;

  const templates = loadMultimodalRoutingTemplates(promptsDir);
  let changed = false;

  const next = messages.map((msg) => {
    if (msg.role === "toolResult") {
      const stripAud = !allowAudio && Boolean(msg.audios && msg.audios.length > 0);
      const stripVid = !allowVideo && Boolean(msg.videos && msg.videos.length > 0);
      if (!stripAud && !stripVid) return msg;
      changed = true;
      let content = msg.content;
      if (stripAud) {
        const before = content;
        content = content
          .replace(/已载入音频原声/g, templates.stripped_audio_tool)
          .replace(
            /原声已附在本轮工具返回中供亲耳聆听（下一轮自动回收以省上下文）。/g,
            `${templates.stripped_audio_tool}。`,
          )
          .replace(
            /已同步回溯对应时刻附近约\s*\d+\s*秒伴看原声（仅本轮附带供亲耳聆听，下轮自动回收）。/g,
            `${templates.stripped_audio_tool}。`,
          );
        if (content === before) {
          content = `${content}\n[${templates.stripped_audio_tool}]`;
        }
      }
      if (stripVid) {
        const before = content;
        content = content.replace(/已载入视频原片/g, templates.stripped_video_tool);
        if (content === before) {
          content = `${content}\n[${templates.stripped_video_tool}]`;
        }
      }
      const { audios: _aud, videos: _vid, ...rest } = msg;
      return {
        ...rest,
        content,
        ...(!stripAud && msg.audios ? { audios: msg.audios } : {}),
        ...(!stripVid && msg.videos ? { videos: msg.videos } : {}),
      };
    }

    if (msg.role !== "user" || typeof msg.content === "string") return msg;
    const hadAudio = !allowAudio && msg.content.some((part) => part.type === "audio");
    const hadVideo = !allowVideo && msg.content.some((part) => part.type === "video");
    if (!hadAudio && !hadVideo) return msg;
    changed = true;

    const filtered = msg.content
      .filter((part) => {
        if (!allowAudio && part.type === "audio") return false;
        if (!allowVideo && part.type === "video") return false;
        return true;
      })
      .map((part) => {
        if (part.type !== "text") return part;
        let rewritten = part.text;
        if (hadAudio) {
          rewritten = rewritten.replace(
            /\[附带了音频原声，可直接聆听：media:[a-f0-9]+\]/gi,
            templates.stripped_audio_user,
          );
        }
        if (hadVideo) {
          rewritten = rewritten.replace(
            /\[附带了视频原片，可直接观看：media:[a-f0-9]+\]/gi,
            templates.stripped_video_user,
          );
        }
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
      deps.clientFactory ??
      ((resolved) =>
        buildPiAiChatClient(resolved, deps.catalog, {
          probeCache: deps.probeCache,
          logger: deps.logger,
        }));
  }

  private currentPrimarySlotSignature(): string {
    const cfg = this.deps.getConfig();
    const slots = cfg.llm?.slots;
    const ref =
      this.slot === "cinema_digest"
        ? (slots?.cinema_digest ?? slots?.digest)
        : this.slot === "digest"
          ? (slots?.digest ?? slots?.memory_task ?? slots?.chat)
          : this.slot === "memory_task"
            ? (slots?.memory_task ?? slots?.chat)
            : slots?.chat;
    if (!ref?.provider || !ref?.model) return "";
    const p = cfg.llm?.providers?.[ref.provider];
    const ovCtx = p?.modelOverrides?.[ref.model]?.contextWindow ?? "";
    const ovMod = p?.modelOverrides?.[ref.model]?.inputModalities?.join(",") ?? "";
    const probeStamp =
      p && this.deps.probeCache
        ? this.deps.probeCache.getFreshSignature(
            buildProbeCacheKey({
              providerId: ref.provider,
              kind: p.kind,
              baseUrl: p.baseUrl,
              modelId: ref.model,
            }),
          )
        : "";
    return `${ref.provider}|${p?.kind ?? ""}|${ref.model}|${ovCtx}|${ovMod}|${probeStamp}`;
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
      this.slot === "cinema_digest"
        ? (slots?.cinema_digest ?? slots?.digest)
        : this.slot === "digest"
          ? (slots?.digest ?? slots?.memory_task ?? slots?.chat)
          : this.slot === "memory_task"
            ? (slots?.memory_task ?? slots?.chat)
            : slots?.chat;
    return this.activeModelId ?? this.activeClient?.modelId ?? slotRef?.model;
  }

  get providerId(): string | undefined {
    return this.activeClient?.providerId;
  }

  get capabilities(): ResolvedModelCapabilities | undefined {
    const currentSig = this.currentPrimarySlotSignature();
    if (this.activeClient?.capabilities && this.activeSlotSignature === currentSig) {
      return this.activeClient.capabilities;
    }
    return (
      resolveConfiguredSlotCapabilities(this.deps.getConfig(), this.slot, {
        catalog: this.deps.catalog ?? defaultCatalog,
        probeCache: this.deps.probeCache,
      }) ?? undefined
    );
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
      this.deps.probeCache,
    );
  }

  private getOrCreateClient(s: ResolvedByokSlot): ChatModelClient {
    const probeStamp = this.deps.probeCache
      ? this.deps.probeCache.getFreshSignature(
          buildProbeCacheKey({
            providerId: s.providerId,
            kind: s.kind,
            baseUrl: s.baseUrl,
            modelId: s.modelId,
          }),
        )
      : "";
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
      probeStamp,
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
    const clock = this.deps.clock ?? new SystemClock();
    const shouldRecord = Boolean(this.deps.telemetry && !request.trace?.skipTelemetry);
    const startMs = shouldRecord ? clock.now() : 0;
    let ttftMs: number | null = null;
    let retryCount = 0;
    let isFallback = false;
    let fallbackFrom: string | undefined;
    let finalProvider = "unconfigured";
    let finalModel = "unconfigured";
    let finalKind: string | undefined;
    let finalOverride: ModelMetadataOverride | undefined;
    let status: LlmCallStatus = "ok";
    let stopReason: string | undefined;
    let errorCode: string | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let estimatedCostUsd = 0;

    try {
      const creds = await loadCredentials(this.deps.dataDir);
      const resolved = resolveByokSlotChain(this.deps.getConfig(), creds, this.slot);
      if (!resolved.ok) {
        status = "error";
        errorCode = "AUTH_EXPIRED";
        stopReason = "error";
        yield {
          type: "error",
          code: "AUTH_EXPIRED",
          message: resolved.reason,
          retryable: false,
        };
        return;
      }

      const chain = resolved.chain;
      const primaryLabel = `${chain[0]!.providerId}/${chain[0]!.modelId}`;
      let lastErrorChunk: Extract<ChatStreamChunk, { type: "error" }> | null = null;

      for (let i = 0; i < chain.length; i++) {
        let candidate = chain[i]!;
        finalProvider = candidate.providerId;
        finalModel = candidate.modelId;
        finalKind = candidate.kind;
        finalOverride = candidate.metadataOverride;
        if (i > 0) {
          isFallback = true;
          fallbackFrom = primaryLabel;
          retryCount = i;
        }
        try {
          candidate = await resolveFreshSlotApiKey(candidate, {
            dataDir: this.deps.dataDir,
            oauthResolver: this.deps.oauthResolver,
            signal: request.signal,
          });
        } catch (err) {
          status = "error";
          errorCode = "AUTH_EXPIRED";
          stopReason = "error";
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

        const candidateCaps: Pick<ResolvedModelCapabilities, "audio" | "video"> =
          client.capabilities ??
          {
            audio: {
              status: client.supportsAudioInput ? "supported" : "unsupported",
              source: "heuristic",
            },
            video: {
              status:
                resolveProviderApi(candidate.kind) === "google-generative-ai" ||
                resolveProviderApi(candidate.kind) === "google-vertex"
                  ? resolveModelCapabilities({
                      providerId: candidate.providerId,
                      kind: candidate.kind,
                      modelId: candidate.modelId,
                      baseUrl: candidate.baseUrl,
                      override: candidate.metadataOverride,
                      catalog: this.deps.catalog ?? defaultCatalog,
                      probeCache: this.deps.probeCache,
                    }).video.status
                  : "unsupported",
              source: "heuristic",
            },
          };
        const effectiveMessages = stripUnsupportedMediaBlocks(
          request.messages,
          candidateCaps,
          this.deps.promptsDir,
        );
        if (effectiveMessages !== request.messages) {
          (this.deps.logger ?? noopLogger).warn(
            "llm",
            "llm.modality_stripped",
            "当前模型不支持部分媒体模态，已在发送前剥离不支持的音频或视频块",
            {
              code: "MODALITY_STRIPPED",
              meta: {
                slot: this.slot,
                provider: candidate.providerId,
                model: candidate.modelId,
                audioStatus: candidateCaps.audio.status,
                videoStatus: candidateCaps.video.status,
              },
            },
          );
        }

        for await (const chunk of client.stream({
          ...request,
          messages: effectiveMessages,
          temperature: request.temperature ?? candidate.temperature,
          maxTokens: request.maxTokens ?? candidate.maxTokens,
          trace: {
            ...request.trace,
            slot: request.trace?.slot ?? this.slot,
            // 内层 PiAiChatClient 跳过重复记账，统一由 DynamicChatModel 记账一次
            skipTelemetry: true,
          },
        })) {
          if (chunk.type === "error") {
            if (chunk.code === "RATE_LIMITED") {
              (this.deps.logger ?? noopLogger).warn(
                "llm",
                "upstream.rate_limited",
                "模型上游返回限流响应（429）",
                {
                  code: "RATE_LIMITED",
                  meta: {
                    slot: this.slot,
                    provider: candidate.providerId,
                    model: candidate.modelId,
                  },
                },
              );
            }
            const canFallback =
              !producedOutput &&
              i < chain.length - 1 &&
              (chunk.code === "RATE_LIMITED" || chunk.code === "PROVIDER_ERROR");
            if (canFallback) {
              const nextCandidate = chain[i + 1]!;
              (this.deps.logger ?? noopLogger).warn(
                "llm",
                "llm.fallback",
                "主模型在产生输出前遇到可重试错误，已切换至备用模型",
                {
                  code: chunk.code,
                  meta: {
                    slot: this.slot,
                    from: `${candidate.providerId}/${candidate.modelId}`,
                    fallbackTo: `${nextCandidate.providerId}/${nextCandidate.modelId}`,
                    error: sanitizeLogError(chunk.message, this.deps.dataDir),
                  },
                },
              );
              retryableFail = chunk;
              break;
            }
            status = "error";
            errorCode = chunk.code;
            stopReason = "error";
            yield chunk;
            return;
          }
          if (chunk.type === "usage") {
            inputTokens = chunk.inputTokens;
            outputTokens = chunk.outputTokens;
            cacheReadTokens = chunk.cacheReadTokens ?? 0;
            cacheWriteTokens = chunk.cacheWriteTokens ?? 0;
            estimatedCostUsd = chunk.estimatedCostUsd ?? 0;
            if (chunk.stopReason) stopReason = chunk.stopReason;
          } else if (
            chunk.type === "text_delta" ||
            chunk.type === "thinking_delta" ||
            chunk.type === "tool_call"
          ) {
            if (shouldRecord && ttftMs === null) {
              ttftMs = Math.max(0, clock.now() - startMs);
            }
            producedOutput = true;
          }
          yield chunk;
        }

        if (retryableFail) {
          lastErrorChunk = retryableFail;
          continue;
        }
        if (request.signal?.aborted) {
          status = "aborted";
        }
        return;
      }

      if (lastErrorChunk) {
        status = "error";
        errorCode = lastErrorChunk.code;
        stopReason = "error";
        yield lastErrorChunk;
      }
    } finally {
      if (shouldRecord && this.deps.telemetry) {
        if (estimatedCostUsd <= 0 && (inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0 || cacheWriteTokens > 0)) {
          const cat = this.deps.catalog ?? defaultCatalog;
          const meta = cat.lookup(finalModel, {
            providerHint:
              finalKind === "openai-compat" || finalKind === "openrouter"
                ? undefined
                : finalKind === "google-vertex"
                  ? "google"
                  : finalKind,
            override: finalOverride,
          });
          estimatedCostUsd = estimateTokenCostUsd(meta?.cost, {
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
          });
        }
        const finalStatus: LlmCallStatus =
          request.signal?.aborted && status === "ok" ? "aborted" : status;
        const pm = request.trace?.prefixMeta;
        const actualModelKey = `${finalProvider}:${finalModel}`;
        const modelMatchesTarget =
          !pm?.targetModelKey || pm.targetModelKey === actualModelKey;
        const missEval =
          pm && finalStatus === "ok"
            ? evaluateUnexpectedCacheMiss({
                sameSessionAndModel:
                  (pm.sameSessionAndModel ?? true) && !isFallback && modelMatchesTarget,
                prefixChanged: Boolean(pm.prefixChanged),
                resetReason: pm.resetReason ?? null,
                // 始终按实际生效的 provider/model/kind 裁决，不被陈旧入参覆盖
                providerSupportsCache: doesProviderSupportPromptCache(
                  finalProvider,
                  finalModel,
                  finalKind,
                ),
                prevTurnGapSec: pm.prevTurnGapSec ?? null,
                inputTokens,
                cacheReadTokens,
              })
            : { unexpected: false, reason: null };
        if (missEval.unexpected) {
          (this.deps.logger ?? noopLogger).warn(
            "llm",
            "llm.prefix_cache_miss_unexpected",
            "检测到同会话主模型意外破缓存",
            {
              turnId: request.trace?.turnId,
              sessionId: request.trace?.sessionId ?? request.sessionId,
              code: missEval.reason ?? "UNEXPECTED_CACHE_MISS",
              meta: {
                slot: this.slot,
                provider: finalProvider,
                model: finalModel,
                prefixChanged: Boolean(pm?.prefixChanged),
                prevTurnGapSec: pm?.prevTurnGapSec ?? null,
                inputTokens,
                cacheReadTokens,
              },
            },
          );
        }
        this.deps.telemetry.recordLlmCall({
          purpose: request.purpose,
          turnId: request.trace?.turnId,
          sessionId: request.trace?.sessionId ?? request.sessionId,
          jobId: request.trace?.jobId,
          provider: finalProvider,
          model: finalModel,
          slot: request.trace?.slot ?? this.slot,
          status: finalStatus,
          stopReason: stopReason ?? null,
          errorCode: errorCode ?? null,
          isFallback,
          fallbackFrom: fallbackFrom ?? null,
          retryCount,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          estimatedCostUsd,
          ttftMs,
          durationMs: Math.max(0, clock.now() - startMs),
          prefixHash: pm?.prefixHash ?? null,
          prefixChanged: pm?.prefixChanged ?? false,
          prefixResetReason: pm?.resetReason ?? null,
          unexpectedCacheMiss: missEval.unexpected,
          prevTurnGapSec: pm?.prevTurnGapSec ?? null,
          contextChars: pm?.contextChars ?? null,
        });
      }
    }
  }
}
