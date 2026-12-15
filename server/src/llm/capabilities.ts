import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { atomicWriteFile, type ModelMetadataOverride } from "../core/config.ts";
import { AsyncMutex } from "../core/mutex.ts";
import { ModelCatalogService } from "./catalog.ts";

export type MediaModality = "image" | "audio" | "video";

export type PiAiApiName =
  | "anthropic-messages"
  | "openai-responses"
  | "google-generative-ai"
  | "google-vertex"
  | "openai-completions";

export type AudioWireFormat = "mp3" | "wav" | "m4a" | "ogg" | "flac" | "webm";
export type VideoWireTransport = "inline" | "file_api" | "keyframes_fallback";

export interface CodeModalitySpec {
  supported: boolean;
  /** 代码层当前能正确编码的格式白名单（空表示通用） */
  formats?: readonly string[];
  /**
   * 内联 base64 的原始字节硬上限（编码前字节数），超出自动降级或转后续 File API。
   * base64 会膨胀约 4/3，因此上限已扣除协议总请求体与文本上下文余量。
   */
  maxInlineBytes?: number;
  /** 视频专属传输模式（仅 video 有效） */
  videoTransport?: readonly VideoWireTransport[];
  /** 不支持时展示给设置页的简短原因 */
  unsupportedReason?: string;
}

export type CodeRouteMatrix = Record<PiAiApiName, Record<MediaModality, CodeModalitySpec>>;

/**
 * 协议实现版本：代码新增或改动某协议对某模态的 wire 编码能力时递增，
 * 自动令旧的 model_probe_cache.json 缓存键失效。
 */
export const CODE_ROUTE_VERSION = 1;

/**
 * 各协议层内联原始字节上限（核对日期：2026-12-15）：
 * - Google Gemini API / Vertex AI：官方单次 inlineData 整请求体上限 20 MB，按 3/4 反推并留文本余量取 14 MiB 原始字节；
 * - Anthropic Messages API：官方单图 API 上限 5 MB（按 base64 计约 3.75 MB 原始字节），留余量取 3.6 MiB 原始字节（超限由 core/image_compress.ts 压缩）；
 * - OpenAI Chat Completions / OpenRouter / Responses：单图 20 MB、input_audio 约 20–25 MB，留余量取 14 MiB 原始字节。
 */
export const GOOGLE_MAX_INLINE_RAW_BYTES = 14 * 1024 * 1024;
export const ANTHROPIC_MAX_INLINE_IMAGE_RAW_BYTES = Math.floor(3.6 * 1024 * 1024);
export const OPENAI_MAX_INLINE_RAW_BYTES = 14 * 1024 * 1024;

export const CODE_ROUTE_MATRIX: CodeRouteMatrix = {
  "google-generative-ai": {
    image: {
      supported: true,
      formats: ["jpeg", "jpg", "png", "webp", "gif"],
      maxInlineBytes: GOOGLE_MAX_INLINE_RAW_BYTES,
    },
    audio: {
      supported: true,
      formats: ["mp3", "wav", "m4a", "ogg", "flac", "webm"],
      maxInlineBytes: GOOGLE_MAX_INLINE_RAW_BYTES,
    },
    video: {
      supported: true,
      formats: ["mp4", "webm"],
      maxInlineBytes: GOOGLE_MAX_INLINE_RAW_BYTES,
      videoTransport: ["inline", "keyframes_fallback"],
    },
  },
  "google-vertex": {
    image: {
      supported: true,
      formats: ["jpeg", "jpg", "png", "webp", "gif"],
      maxInlineBytes: GOOGLE_MAX_INLINE_RAW_BYTES,
    },
    audio: {
      supported: true,
      formats: ["mp3", "wav", "m4a", "ogg", "flac", "webm"],
      maxInlineBytes: GOOGLE_MAX_INLINE_RAW_BYTES,
    },
    video: {
      supported: true,
      formats: ["mp4", "webm"],
      maxInlineBytes: GOOGLE_MAX_INLINE_RAW_BYTES,
      videoTransport: ["inline", "keyframes_fallback"],
    },
  },
  "openai-completions": {
    image: {
      supported: true,
      formats: ["jpeg", "jpg", "png", "webp", "gif"],
      maxInlineBytes: OPENAI_MAX_INLINE_RAW_BYTES,
    },
    audio: {
      supported: true,
      formats: ["wav", "mp3", "m4a", "ogg"],
      maxInlineBytes: OPENAI_MAX_INLINE_RAW_BYTES,
    },
    video: {
      supported: false,
      videoTransport: ["keyframes_fallback"],
      unsupportedReason: "openai-completions 路线暂走抽帧+音轨降级",
    },
  },
  "anthropic-messages": {
    image: {
      supported: true,
      formats: ["jpeg", "jpg", "png", "webp", "gif"],
      maxInlineBytes: ANTHROPIC_MAX_INLINE_IMAGE_RAW_BYTES,
    },
    audio: {
      supported: false,
      unsupportedReason: "anthropic-messages 协议暂不支持音频输入",
    },
    video: {
      supported: false,
      videoTransport: ["keyframes_fallback"],
      unsupportedReason: "anthropic-messages 协议暂不支持原生视频输入，自动走抽帧降级",
    },
  },
  "openai-responses": {
    image: {
      supported: true,
      formats: ["jpeg", "jpg", "png", "webp", "gif"],
      maxInlineBytes: OPENAI_MAX_INLINE_RAW_BYTES,
    },
    audio: {
      supported: false,
      unsupportedReason: "openai-responses 路线暂未实现音频输入封装",
    },
    video: {
      supported: false,
      videoTransport: ["keyframes_fallback"],
      unsupportedReason: "openai-responses 路线暂不支持原生视频输入，自动走抽帧降级",
    },
  },
};

export type CapabilityStatus = "supported" | "unsupported" | "unknown";
export type CapabilitySource =
  | "code_limit"
  | "override"
  | "probe"
  | "catalog"
  | "heuristic";

export type ProbeVerdict =
  | "pass"
  | "protocol_rejected"
  | "silently_dropped"
  | "transient_error"
  | "inconclusive";

export interface ModalityCapabilityState {
  status: CapabilityStatus;
  source: CapabilitySource;
  /** 音频/视频已实测通过的格式集合（例如 ["wav", "mp3"]，用于决定是否需要转码） */
  verifiedFormats?: string[];
  /** 实测判定细分类（仅 source === "probe" 时出现） */
  verdict?: ProbeVerdict;
  /** 实测失败或代码受限时的诊断文案（供设置页 tooltip / 调试日志） */
  reason?: string;
  /** 最近一次实测时间戳（Unix 毫秒） */
  probedAt?: number;
}

export interface ResolvedModelCapabilities {
  providerId: string;
  modelId: string;
  api: PiAiApiName;
  text: { status: CapabilityStatus; latencyMs?: number; probedAt?: number };
  image: ModalityCapabilityState;
  audio: ModalityCapabilityState;
  video: ModalityCapabilityState;
  toolCall: CapabilityStatus;
  reasoning: boolean;
}

export interface ProbeModalityRecord {
  status: "supported" | "unsupported";
  verdict: ProbeVerdict;
  verifiedFormats?: string[];
  latencyMs: number;
  detail?: string;
  probedAt: number;
}

export interface ModelProbeCacheEntry {
  /** 缓存键：sha256(`${providerId}|${kind}|${api}|${normalizedBaseUrl}|${modelId}|v${CODE_ROUTE_VERSION}`) */
  key: string;
  providerId: string;
  modelId: string;
  api: PiAiApiName;
  baseUrl?: string;
  routeVersion: number;
  updatedAt: number;
  results: {
    text?: ProbeModalityRecord;
    image?: ProbeModalityRecord;
    audio?: ProbeModalityRecord;
    video?: ProbeModalityRecord;
  };
}

interface ProbeCacheFile {
  version: 1;
  entries: Record<string, ModelProbeCacheEntry>;
}

/** 正结果缓存 TTL：30 天 */
export const PROBE_POSITIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** 负结果缓存 TTL：7 天 */
export const PROBE_NEGATIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function resolveProviderApi(kind: string): PiAiApiName {
  if (kind === "anthropic") return "anthropic-messages";
  if (kind === "openai") return "openai-responses";
  if (kind === "google") return "google-generative-ai";
  if (kind === "google-vertex") return "google-vertex";
  return "openai-completions";
}

export function normalizeProbeBaseUrl(baseUrl?: string): string {
  return (baseUrl ?? "").trim().replace(/\/+$/, "").toLowerCase();
}

export function buildProbeCacheKey(opts: {
  providerId: string;
  kind: string;
  api?: PiAiApiName;
  baseUrl?: string;
  modelId: string;
  routeVersion?: number;
}): string {
  const api = opts.api ?? resolveProviderApi(opts.kind);
  const raw = [
    opts.providerId.trim(),
    opts.kind.trim(),
    api,
    normalizeProbeBaseUrl(opts.baseUrl),
    opts.modelId.trim(),
    `v${opts.routeVersion ?? CODE_ROUTE_VERSION}`,
  ].join("|");
  return crypto.createHash("sha256").update(raw).digest("hex");
}

export function isProbeRecordCacheable(record: ProbeModalityRecord): boolean {
  // 关键防误杀规则：transient_error（超时/429/5xx）与 inconclusive（空回复/截断）绝不写入负缓存
  if (record.verdict === "transient_error" || record.verdict === "inconclusive") {
    return false;
  }
  return record.status === "supported" || record.status === "unsupported";
}

export function isProbeRecordFresh(record: ProbeModalityRecord, nowMs = Date.now()): boolean {
  if (!isProbeRecordCacheable(record)) return false;
  if (!Number.isFinite(record.probedAt) || record.probedAt <= 0) return false;
  const ttl = record.status === "supported" ? PROBE_POSITIVE_TTL_MS : PROBE_NEGATIVE_TTL_MS;
  return nowMs - record.probedAt < ttl;
}

/**
 * 探针结果独立持久化仓库（<dataDir>/model_probe_cache.json）：
 * 不污染 config.json，支持原子落盘与内存热读。
 */
export class ModelProbeCacheStore {
  private readonly cachePath: string | null;
  private readonly writeMutex = new AsyncMutex();
  private entries = new Map<string, ModelProbeCacheEntry>();
  private loaded = false;

  constructor(private readonly dataDir?: string) {
    this.cachePath = dataDir ? path.join(dataDir, "model_probe_cache.json") : null;
  }

  async loadFromDisk(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.cachePath) return;
    try {
      const raw = await fs.readFile(this.cachePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<ProbeCacheFile>;
      if (parsed.version === 1 && parsed.entries && typeof parsed.entries === "object") {
        this.entries.clear();
        for (const [key, entry] of Object.entries(parsed.entries)) {
          if (entry && typeof entry === "object" && entry.key === key) {
            this.entries.set(key, entry);
          }
        }
      }
    } catch {
      // 首次启动无缓存或损坏时静默以空表运行
    }
  }

  getEntry(key: string): ModelProbeCacheEntry | undefined {
    return this.entries.get(key);
  }

  getFreshRecord(
    key: string,
    modality: "text" | MediaModality,
    nowMs = Date.now(),
  ): ProbeModalityRecord | undefined {
    const entry = this.entries.get(key);
    if (!entry || entry.routeVersion !== CODE_ROUTE_VERSION) return undefined;
    const rec = entry.results[modality];
    if (!rec) return undefined;
    return isProbeRecordFresh(rec, nowMs) ? rec : undefined;
  }

  /** 返回指定缓存键在 nowMs 时刻仍处于有效期内的探针签名，供客户端缓存感知 TTL 过期 */
  getFreshSignature(key: string, nowMs = Date.now()): string {
    const entry = this.entries.get(key);
    if (!entry || entry.routeVersion !== CODE_ROUTE_VERSION) return "";
    const parts: string[] = [];
    for (const mod of ["text", "image", "audio", "video"] as const) {
      const rec = entry.results[mod];
      if (!rec || !isProbeRecordFresh(rec, nowMs)) continue;
      parts.push(`${mod}:${rec.status}:${rec.probedAt}:${rec.verifiedFormats?.join("+") ?? ""}`);
    }
    return parts.length > 0 ? `${entry.updatedAt}|${parts.join(",")}` : "";
  }

  async saveResults(opts: {
    key: string;
    providerId: string;
    modelId: string;
    api: PiAiApiName;
    baseUrl?: string;
    results: Partial<Record<"text" | MediaModality, ProbeModalityRecord>>;
    nowMs?: number;
  }): Promise<void> {
    return this.writeMutex.runExclusive(async () => {
      await this.loadFromDisk();
      const nowMs = opts.nowMs ?? Date.now();
      const existing = this.entries.get(opts.key);
      const mergedResults: ModelProbeCacheEntry["results"] = {
        ...(existing && existing.routeVersion === CODE_ROUTE_VERSION ? existing.results : {}),
      };

      let changed = false;
      for (const mod of ["text", "image", "audio", "video"] as const) {
        const rec = opts.results[mod];
        if (!rec) continue;
        if (!isProbeRecordCacheable(rec)) {
          // 不写负缓存，也不覆盖旧的有效正/负缓存
          continue;
        }
        mergedResults[mod] = rec;
        changed = true;
      }

      if (!changed) return;

      const entry: ModelProbeCacheEntry = {
        key: opts.key,
        providerId: opts.providerId,
        modelId: opts.modelId,
        api: opts.api,
        ...(opts.baseUrl ? { baseUrl: normalizeProbeBaseUrl(opts.baseUrl) } : {}),
        routeVersion: CODE_ROUTE_VERSION,
        updatedAt: nowMs,
        results: mergedResults,
      };
      this.entries.set(opts.key, entry);
      await this.flushToDisk();
    });
  }

  async clearEntry(key: string): Promise<void> {
    return this.writeMutex.runExclusive(async () => {
      await this.loadFromDisk();
      if (!this.entries.delete(key)) return;
      await this.flushToDisk();
    });
  }

  async clearAll(): Promise<void> {
    return this.writeMutex.runExclusive(async () => {
      this.loaded = true;
      this.entries.clear();
      await this.flushToDisk();
    });
  }

  private async flushToDisk(): Promise<void> {
    if (!this.dataDir || !this.cachePath) return;
    const payload: ProbeCacheFile = {
      version: 1,
      entries: Object.fromEntries(this.entries.entries()),
    };
    await atomicWriteFile(this.dataDir, this.cachePath, JSON.stringify(payload, null, 2));
  }
}

export interface ResolveModelCapabilitiesOptions {
  providerId: string;
  kind: string;
  modelId: string;
  baseUrl?: string;
  override?: ModelMetadataOverride;
  catalog?: ModelCatalogService;
  /** 来自 pi-ai 内置目录的已知输入模态（pi-ai 仅追踪 text/image，绝不用于否定 audio/video） */
  builtinInputModalities?: readonly string[];
  builtinReasoning?: boolean;
  builtinToolCall?: boolean;
  probeCache?: ModelProbeCacheStore;
  nowMs?: number;
}

const defaultCapabilityCatalog = new ModelCatalogService();

function heuristicModalityStatus(
  modelId: string,
  modality: MediaModality,
): CapabilityStatus {
  const rawLower = modelId.trim().toLowerCase();
  const cleanId = rawLower.includes("/") ? rawLower.split("/").pop()! : rawLower;
  const noModelsPrefix = cleanId.replace(/^models\//, "");

  const isGeminiMultimodal =
    noModelsPrefix.startsWith("gemini-") &&
    !noModelsPrefix.includes("embedding") &&
    !noModelsPrefix.includes("decision") &&
    !noModelsPrefix.includes("-image") &&
    !noModelsPrefix.includes("nano-banana");

  if (isGeminiMultimodal) {
    return "supported";
  }
  if (
    modality === "audio" &&
    (noModelsPrefix.startsWith("gpt-4o-audio") || noModelsPrefix.startsWith("gpt-audio"))
  ) {
    return "supported";
  }
  return "unknown";
}

/**
 * Spec 11 §2.2 三层能力严格单调裁决：
 * 1. CodeRouteMatrix[api][modality].supported === false → code_limit（硬拦截）
 * 2. provider.modelOverrides[modelId].inputModalities 显式声明 → override（三项全覆盖）
 * 3. model_probe_cache.json 命中有效缓存 → probe
 * 4. ModelCatalogService / pi-ai 内置目录先验 → catalog
 * 5. 模型名启发式兜底 → heuristic（未命中则 unknown）
 */
export function resolveModelCapabilities(
  opts: ResolveModelCapabilitiesOptions,
): ResolvedModelCapabilities {
  const api = resolveProviderApi(opts.kind);
  const nowMs = opts.nowMs ?? Date.now();
  const catalog = opts.catalog ?? defaultCapabilityCatalog;
  const providerHint =
    opts.kind === "openai-compat" || opts.kind === "openrouter"
      ? undefined
      : opts.kind === "google-vertex"
        ? "google"
        : opts.kind;

  // 注意：lookup 不传 override，防止仅覆写 contextWindow 的未知模型被 catalog 兜底填入 ["text", "image"]
  const catalogMeta = catalog.lookup(opts.modelId, { providerHint });
  const hasCatalogPrior = Boolean(
    catalogMeta && (catalogMeta.source === "catalog" || catalogMeta.source === "snapshot"),
  );
  const overrideModalities = Array.isArray(opts.override?.inputModalities)
    ? opts.override!.inputModalities.map((m) => m.trim().toLowerCase())
    : null;

  const cacheKey = buildProbeCacheKey({
    providerId: opts.providerId,
    kind: opts.kind,
    api,
    baseUrl: opts.baseUrl,
    modelId: opts.modelId,
  });

  const textProbe = opts.probeCache?.getFreshRecord(cacheKey, "text", nowMs);

  const resolveOne = (modality: MediaModality): ModalityCapabilityState => {
    const codeSpec = CODE_ROUTE_MATRIX[api][modality];
    if (!codeSpec.supported) {
      return {
        status: "unsupported",
        source: "code_limit",
        ...(codeSpec.unsupportedReason ? { reason: codeSpec.unsupportedReason } : {}),
      };
    }

    if (overrideModalities !== null) {
      return {
        status: overrideModalities.includes(modality) ? "supported" : "unsupported",
        source: "override",
      };
    }

    const probeRec = opts.probeCache?.getFreshRecord(cacheKey, modality, nowMs);
    if (probeRec) {
      return {
        status: probeRec.status,
        source: "probe",
        verdict: probeRec.verdict,
        ...(probeRec.verifiedFormats && probeRec.verifiedFormats.length > 0
          ? { verifiedFormats: probeRec.verifiedFormats }
          : {}),
        ...(probeRec.detail ? { reason: probeRec.detail } : {}),
        probedAt: probeRec.probedAt,
      };
    }

    if (hasCatalogPrior && catalogMeta) {
      const mods = catalogMeta.inputModalities.map((m) => m.trim().toLowerCase());
      if (mods.includes(modality)) {
        return {
          status: "supported",
          source: "catalog",
        };
      }
      // models.dev 偶发漏标新预览版 Gemini / gpt-audio 的 audio/video 字段；仅在未受 override/probe 否定时放行启发式补全
      if (modality !== "image" && heuristicModalityStatus(opts.modelId, modality) === "supported") {
        return {
          status: "supported",
          source: "heuristic",
        };
      }
      return {
        status: "unsupported",
        source: "catalog",
      };
    }

    // pi-ai 内置目录仅包含 text / image，仅对 image 作为先验，绝不借此否定 audio/video
    if (modality === "image" && Array.isArray(opts.builtinInputModalities) && opts.builtinInputModalities.length > 0) {
      const mods = opts.builtinInputModalities.map((m) => m.trim().toLowerCase());
      return {
        status: mods.includes("image") ? "supported" : "unsupported",
        source: "catalog",
      };
    }

    const hStatus = heuristicModalityStatus(opts.modelId, modality);
    return {
      status: hStatus,
      source: "heuristic",
    };
  };

  const toolCallVal =
    opts.override?.toolCall ?? catalogMeta?.toolCall ?? opts.builtinToolCall;
  const toolCall: CapabilityStatus =
    toolCallVal === true ? "supported" : toolCallVal === false ? "unsupported" : "unknown";
  const reasoning = Boolean(
    opts.override?.reasoning ?? catalogMeta?.reasoning ?? opts.builtinReasoning ?? false,
  );

  return {
    providerId: opts.providerId,
    modelId: opts.modelId,
    api,
    text: textProbe
      ? {
          status: textProbe.status,
          latencyMs: textProbe.latencyMs,
          probedAt: textProbe.probedAt,
        }
      : { status: "unknown" },
    image: resolveOne("image"),
    audio: resolveOne("audio"),
    video: resolveOne("video"),
    toolCall,
    reasoning,
  };
}

/**
 * Spec 11 §2.2 写死的 `unknown` 默认路由行为：
 * - image：unknown 按 supported 直传（主流模型多支持看图，零回退）
 * - audio：unknown 按 unsupported 处理（走同步摘要或文本降级）
 * - video：unknown 按 unsupported 处理（走 decompose 抽帧+音轨）
 */
export function isModalityDirectAllowed(
  modality: MediaModality,
  state: ModalityCapabilityState,
): boolean {
  if (state.status === "supported") return true;
  if (state.status === "unsupported") return false;
  return modality === "image";
}

/**
 * 计算某个模型能力视图对应的 pi-ai `Model.input` 声明：
 * 仅当 `image.status === "unsupported"` 时返回 `["text"]`（交由 pi-ai 自动降级），
 * `supported` 或 `unknown` 时返回 `["text", "image"]`（对齐 §2.2 与 §4.4）。
 */
export function capabilitiesToPiAiInput(
  caps: Pick<ResolvedModelCapabilities, "image">,
): Array<"text" | "image"> {
  return caps.image.status === "unsupported" ? ["text"] : ["text", "image"];
}

export function getCodeRouteMaxInlineBytes(
  api: PiAiApiName,
  modality: MediaModality,
): number | undefined {
  return CODE_ROUTE_MATRIX[api][modality].maxInlineBytes;
}
