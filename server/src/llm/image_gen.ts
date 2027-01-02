import { SystemClock, type Clock } from "../core/clock.ts";
import type { PsyberConfig } from "../core/config.ts";
import { loadCredentials } from "../core/credentials.ts";
import { redactSecrets } from "../core/redact.ts";
import type {
  LlmCallPurpose,
  LlmCallStatus,
  LlmCallTrace,
  TelemetryStore,
} from "../core/telemetry.ts";
import { resolveByokSlot, withTimeoutSignal } from "./router.ts";

const DEFAULT_GOOGLE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_IMAGE_GEN_TIMEOUT_MS = 90_000;

export const IMAGE_GEN_ASPECT_RATIOS = [
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "9:16",
  "16:9",
  "21:9",
  "1:4",
  "4:1",
  "1:8",
  "8:1",
] as const;

export type ImageGenAspectRatio = (typeof IMAGE_GEN_ASPECT_RATIOS)[number];

export const IMAGE_GEN_SIZES = ["1K", "2K", "4K"] as const;
export type ImageGenSize = (typeof IMAGE_GEN_SIZES)[number];

export const IMAGE_GEN_BACKGROUNDS = ["AUTO", "OPAQUE", "TRANSPARENT"] as const;
export type ImageGenBackground = (typeof IMAGE_GEN_BACKGROUNDS)[number];

export interface ImageGenReferenceImage {
  mimeType: string;
  base64: string;
}

export interface ImageGenRequest {
  purpose: LlmCallPurpose;
  prompt: string;
  aspectRatio?: ImageGenAspectRatio;
  imageSize?: ImageGenSize;
  background?: ImageGenBackground;
  referenceImages?: ImageGenReferenceImage[];
  signal?: AbortSignal;
  trace?: LlmCallTrace;
}

export interface GeneratedImage {
  bytes: Uint8Array;
  mimeType: string;
}

export interface ImageGenResponse {
  images: GeneratedImage[];
  text?: string;
  modelId: string;
  providerId?: string;
}

export interface ImageGenClient {
  generate(req: ImageGenRequest): Promise<ImageGenResponse>;
}

/**
 * 判断模型 ID 是否为 Google 原生生图模型（Nano Banana 系列或 Gemini Image 系列）：
 * - 例如 `gemini-nano-banana-3`、`gemini-2.5-flash-image`、`gemini-3-pro-image-preview`、`gemini-3.1-flash-image-preview`
 */
export function isGoogleImageGenModel(modelId: string): boolean {
  const id = modelId.trim().replace(/^models\//, "");
  return /^gemini-(?:nano-banana|.*-image)(?:[-@.]|$)/i.test(id);
}

/**
 * 归一化 Google 原生接口 baseUrl：
 * - 兼容官方默认地址、带 `/v1beta`、或中转站常见的 `/v1` / 根域名写法。
 */
export function normalizeGoogleApiBaseUrl(baseUrl?: string): string {
  const trimmed = (baseUrl?.trim() || DEFAULT_GOOGLE_BASE_URL).replace(/\/+$/, "");
  if (trimmed.endsWith("/v1beta")) {
    return trimmed;
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed.slice(0, -3)}/v1beta`;
  }
  return `${trimmed}/v1beta`;
}

export interface GoogleImageGenClientOptions {
  apiKey: string;
  modelId: string;
  providerId?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface GeminiInlineData {
  mimeType?: string;
  mime_type?: string;
  data?: string;
}

interface GeminiResponsePart {
  text?: string;
  thought?: boolean;
  inlineData?: GeminiInlineData;
  inline_data?: GeminiInlineData;
}

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: {
      parts?: GeminiResponsePart[];
    };
    finishReason?: string;
  }>;
  promptFeedback?: {
    blockReason?: string;
  };
  error?: {
    message?: string;
  };
}

/**
 * 原生 Google Gemini `generateContent` 生图客户端：
 * - 支持官方 Google API Key 与任意兼容 Google 原生协议的中转站（通过 `baseUrl` 配置）；
 * - 支持文生图、多图参考编辑（inlineData）、宽高比/分辨率/透明背景配置。
 */
export class GoogleImageGenClient implements ImageGenClient {
  readonly modelId: string;
  readonly providerId?: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: GoogleImageGenClientOptions) {
    this.apiKey = opts.apiKey;
    this.modelId = opts.modelId.trim() || "gemini-nano-banana-3";
    this.providerId = opts.providerId;
    this.baseUrl = normalizeGoogleApiBaseUrl(opts.baseUrl);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_IMAGE_GEN_TIMEOUT_MS;
  }

  private buildEndpoint(): string {
    const cleanModel = this.modelId.replace(/^models\//, "");
    return `${this.baseUrl}/models/${encodeURIComponent(cleanModel)}:generateContent`;
  }

  async generate(req: ImageGenRequest): Promise<ImageGenResponse> {
    const prompt = req.prompt.trim();
    if (!prompt) {
      throw new Error("生图提示词 prompt 不能为空");
    }

    const parts: Array<Record<string, unknown>> = [];
    for (const ref of req.referenceImages ?? []) {
      parts.push({
        inlineData: {
          mimeType: ref.mimeType,
          data: ref.base64,
        },
      });
    }
    parts.push({ text: prompt });

    const imageConfig: Record<string, string> = {};
    if (req.aspectRatio) imageConfig.aspectRatio = req.aspectRatio;
    if (req.imageSize) imageConfig.imageSize = req.imageSize;
    if (req.background) imageConfig.background = req.background;

    const generationConfig: Record<string, unknown> = {
      responseModalities: ["TEXT", "IMAGE"],
    };
    if (Object.keys(imageConfig).length > 0) {
      generationConfig.imageConfig = imageConfig;
    }

    const body = {
      contents: [{ role: "user", parts }],
      generationConfig,
    };

    const { signal, cleanup } = withTimeoutSignal(req.signal, this.timeoutMs);
    try {
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("生图请求已中止");
      }

      const res = await this.fetchImpl(this.buildEndpoint(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": this.apiKey,
        },
        body: JSON.stringify(body),
        signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        const safeErr = redactSecrets(errText.slice(0, 400)).text.trim();
        throw new Error(
          `Google 生图接口 HTTP ${res.status}: ${safeErr || res.statusText}`,
        );
      }

      let json: GeminiGenerateContentResponse;
      try {
        json = (await res.json()) as GeminiGenerateContentResponse;
      } catch {
        throw new Error("Google 生图接口返回了非 JSON 响应");
      }
      if (!json || typeof json !== "object") {
        throw new Error("Google 生图接口响应格式异常");
      }
      const candidate = json.candidates?.[0];
      const respParts = candidate?.content?.parts ?? [];

      const images: GeneratedImage[] = [];
      const textParts: string[] = [];

      for (const part of respParts) {
        if (!part || part.thought === true) continue;
        const inline = part.inlineData ?? part.inline_data;
        if (inline && typeof inline.data === "string" && inline.data.length > 0) {
          const buf = Buffer.from(inline.data, "base64");
          if (buf.byteLength > 0) {
            images.push({
              bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
              mimeType: (inline.mimeType ?? inline.mime_type ?? "image/png").trim() || "image/png",
            });
          }
          continue;
        }
        if (typeof part.text === "string" && part.text.trim()) {
          textParts.push(part.text.trim());
        }
      }

      if (images.length === 0) {
        const apiErr = json.error?.message?.trim();
        const blockReason = json.promptFeedback?.blockReason;
        const finishReason = candidate?.finishReason;
        const note = textParts.join(" ").slice(0, 200);
        const detail = [
          apiErr ? `error=${redactSecrets(apiErr.slice(0, 300)).text}` : "",
          blockReason ? `blockReason=${blockReason}` : "",
          finishReason ? `finishReason=${finishReason}` : "",
          note ? `模型返回：${redactSecrets(note).text}` : "",
        ]
          .filter(Boolean)
          .join("；");
        throw new Error(
          `生图模型未返回图片数据${detail ? `（${detail}）` : ""}`,
        );
      }

      return {
        images,
        ...(textParts.length > 0 ? { text: textParts.join("\n") } : {}),
        modelId: this.modelId,
        ...(this.providerId ? { providerId: this.providerId } : {}),
      };
    } finally {
      cleanup();
    }
  }

  /**
   * 轻量连通性探测（供设置页「检测连接」使用）：
   * - 优先发仅文本响应的极短探测，零生图费用且毫秒级返回；
   * - 若部分严格中转站拒绝纯 TEXT 模态（HTTP 400），自动降级为 1K 极简图探测。
   */
  async probe(signal?: AbortSignal): Promise<void> {
    const { signal: probeSignal, cleanup } = withTimeoutSignal(signal, 25_000);
    try {
      const res = await this.fetchImpl(this.buildEndpoint(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": this.apiKey,
        },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Reply OK." }] }],
          generationConfig: {
            responseModalities: ["TEXT"],
            maxOutputTokens: 8,
          },
        }),
        signal: probeSignal,
      });

      if (res.ok) {
        const rawText = await res.text().catch(() => "");
        if (rawText.trim()) {
          try {
            const parsed = JSON.parse(rawText) as GeminiGenerateContentResponse;
            const apiErr = parsed?.error?.message?.trim();
            if (apiErr) {
              throw new Error(`Google 生图接口返回错误: ${redactSecrets(apiErr.slice(0, 300)).text}`);
            }
          } catch (err) {
            if (err instanceof Error && err.message.startsWith("Google 生图接口返回错误:")) {
              throw err;
            }
          }
        }
        return;
      }

      if (res.status === 400) {
        await res.body?.cancel().catch(() => {});
        // 部分仅支持 IMAGE 模态的中转或端点会返回 400，回落做一次最小生图探测
        await this.generate({
          purpose: "probe",
          prompt: "a single minimal white dot on a plain gray background",
          imageSize: "1K",
          signal: probeSignal,
          trace: { skipTelemetry: true },
        });
        return;
      }

      const errText = await res.text().catch(() => "");
      const safeErr = redactSecrets(errText.slice(0, 300)).text.trim();
      throw new Error(`Google 生图连通测试 HTTP ${res.status}: ${safeErr || res.statusText}`);
    } finally {
      cleanup();
    }
  }
}

export interface DynamicImageGenClientDeps {
  dataDir: string;
  getConfig: () => PsyberConfig;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  telemetry?: TelemetryStore;
  clock?: Clock;
}

function isTimeoutSignal(signal?: AbortSignal): boolean {
  return (signal?.reason as { name?: string } | undefined)?.name === "TimeoutError";
}

function classifyImageGenErr(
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
 * 动态生图客户端：每次调用热读取 `llm.slots.image_gen` 与 0600 凭证，
 * 在设置中切换模型、API Key 或中转站地址后无需重启服务端即可生效。
 */
export class DynamicImageGenClient implements ImageGenClient {
  constructor(private readonly deps: DynamicImageGenClientDeps) {}

  async generate(req: ImageGenRequest): Promise<ImageGenResponse> {
    const clock = this.deps.clock ?? new SystemClock();
    const shouldRecord = Boolean(this.deps.telemetry && !req.trace?.skipTelemetry);
    const startMs = shouldRecord ? clock.now() : 0;
    const config = this.deps.getConfig();
    const creds = await loadCredentials(this.deps.dataDir);
    const resolved = resolveByokSlot(config, creds, "image_gen");
    if (!resolved.ok) {
      if (shouldRecord && this.deps.telemetry) {
        this.deps.telemetry.recordLlmCall({
          purpose: req.purpose,
          turnId: req.trace?.turnId,
          sessionId: req.trace?.sessionId,
          jobId: req.trace?.jobId,
          provider: "unconfigured",
          model: "unconfigured",
          slot: req.trace?.slot ?? "image_gen",
          status: "error",
          stopReason: "error",
          errorCode: "IMAGE_GEN_UNAVAILABLE",
          durationMs: Math.max(0, clock.now() - startMs),
        });
      }
      throw new Error(resolved.reason);
    }
    const slot = resolved.slot;
    if (slot.kind !== "google") {
      if (shouldRecord && this.deps.telemetry) {
        this.deps.telemetry.recordLlmCall({
          purpose: req.purpose,
          turnId: req.trace?.turnId,
          sessionId: req.trace?.sessionId,
          jobId: req.trace?.jobId,
          provider: slot.providerId,
          model: slot.modelId,
          slot: req.trace?.slot ?? "image_gen",
          status: "error",
          stopReason: "error",
          errorCode: "UNSUPPORTED_PROVIDER",
          durationMs: Math.max(0, clock.now() - startMs),
        });
      }
      throw new Error(
        `生图槽位当前仅支持 Google 原生协议（provider kind = google，当前为 ${slot.kind}）。如需使用中转站，请添加 Google 类型 Provider 并填入中转 baseUrl。`,
      );
    }
    const client = new GoogleImageGenClient({
      apiKey: slot.apiKey,
      modelId: slot.modelId,
      providerId: slot.providerId,
      baseUrl: slot.baseUrl,
      fetchImpl: this.deps.fetchImpl,
      timeoutMs: this.deps.timeoutMs,
    });
    try {
      const res = await client.generate(req);
      if (shouldRecord && this.deps.telemetry) {
        this.deps.telemetry.recordLlmCall({
          purpose: req.purpose,
          turnId: req.trace?.turnId,
          sessionId: req.trace?.sessionId,
          jobId: req.trace?.jobId,
          provider: slot.providerId,
          model: slot.modelId,
          slot: req.trace?.slot ?? "image_gen",
          status: "ok",
          stopReason: "stop",
          durationMs: Math.max(0, clock.now() - startMs),
        });
      }
      return res;
    } catch (err) {
      if (shouldRecord && this.deps.telemetry) {
        const cls = classifyImageGenErr(
          err,
          Boolean(req.signal?.aborted),
          isTimeoutSignal(req.signal),
        );
        this.deps.telemetry.recordLlmCall({
          purpose: req.purpose,
          turnId: req.trace?.turnId,
          sessionId: req.trace?.sessionId,
          jobId: req.trace?.jobId,
          provider: slot.providerId,
          model: slot.modelId,
          slot: req.trace?.slot ?? "image_gen",
          status: cls.status,
          stopReason: "error",
          errorCode: cls.errorCode,
          durationMs: Math.max(0, clock.now() - startMs),
        });
      }
      throw err;
    }
  }
}
