import { SystemClock, type Clock } from "../core/clock.ts";
import type { PsyberConfig } from "../core/config.ts";
import { loadCredentials } from "../core/credentials.ts";
import { noopLogger, type RuntimeLogger } from "../core/logger.ts";
import { redactSecrets } from "../core/redact.ts";
import {
  estimateTokenCostUsd,
  type LlmCallStatus,
  type TelemetryStore,
} from "../core/telemetry.ts";
import type { AudioDigestClient, AudioDigestRequest } from "./audio_digest.ts";
import {
  getCodeRouteMaxInlineBytes,
  ModelProbeCacheStore,
  type MediaModality,
  type ResolvedModelCapabilities,
} from "./capabilities.ts";
import { ModelCatalogService } from "./catalog.ts";
import type { ChatImageContent, ChatModelClient } from "./client.ts";
import { normalizeAudioMimeType, normalizeVideoMimeType } from "./media_wire.ts";
import type { ModalitySummaryHandlers } from "./modality_router.ts";
import { isOfficialOAuthKind, resolveOAuthAccessToken, type OAuthAuthResolver } from "./oauth.ts";
import {
  buildPiAiChatClient,
  resolveConfiguredSlotCapabilities,
  resolveExplicitByokSlot,
  resolveForegroundProxySlot,
  withTimeoutSignal,
  type ResolvedByokSlot,
} from "./router.ts";

export const DEFAULT_MEDIA_DIGEST_TIMEOUT_MS = 20_000;
export const FULL_SONG_MEDIA_DIGEST_TIMEOUT_MS = 60_000;
export const MAX_IMAGE_DIGEST_CHARS = 360;
export const MAX_AUDIO_DIGEST_CHARS = 360;
export const MAX_FULL_SONG_AUDIO_DIGEST_CHARS = 750;
export const MAX_VIDEO_DIGEST_CHARS = 420;

const IMAGE_DIGEST_SYSTEM_PROMPT = [
  "你是一个客观简洁的视觉内容摘要器。",
  "请用中文直接概括所附图片或短视频关键帧的核心画面内容，供主对话模型在当前轮和后续回忆中参考。",
  "要求：",
  "1. 只陈述客观可见事实：主体/场景、人物或物品特征、清晰可读的关键文字/数字/界面信息、整体氛围；",
  "2. 不要角色扮演、不要寒暄、不要以第一人称发表感想、不要猜测看不清的细节、不要加 Markdown 标题或多余前缀；",
  "3. 单张图片控制在 1–2 句（≤ 120 字）；多张图片或短视频关键帧按顺序简明串联，总长度不超过 300 字；",
  "4. 严禁抄录图片中的明文密码、API 密钥、Token、私钥、短信验证码、完整银行卡号或证件号，遇到此类信息仅客观说明其类别。",
].join("\n");

const AUDIO_DIGEST_SYSTEM_PROMPT = [
  "你是一个客观简洁的音频内容理解与摘要器。",
  "请仅根据提供的音频片段，用中文客观描述这段声音里听到的实际内容，供主对话模型在当前轮和后续回忆中参考。",
  "要求：",
  "1. 只陈述客观可听事实：声音类型（歌曲/清唱/影视对白/旁白/环境音等）、曲风与配器/节奏/氛围、人声特征与情绪语气；",
  "2. 若能清晰听出歌词、台词或说话内容，简要摘录或概括其大意（听不清的地方如实略过或说明听不清，严禁编造词句或猜歌名）；",
  "3. 不要角色扮演、不要寒暄、不要以第一人称发表感想、不要加 Markdown 标题或多余前缀，总长度不超过 300 字；",
  "4. 音频中若意外包含明文密码、API 密钥、验证码或银行卡号等敏感数字，严禁抄录原文，仅客观说明类别。",
].join("\n");

const FULL_SONG_AUDIO_DIGEST_SYSTEM_PROMPT = [
  "你是一个客观细致的整首歌曲听觉理解与摘要器。",
  "请仅根据提供的完整（或试听）歌曲音频，用中文客观描述这首歌听起来的实际听感，供主对话模型在当前轮和后续回忆中参考。",
  "要求：",
  "1. 覆盖曲风、主要乐器与编曲层次、节奏律动、人声嗓音特点与唱腔情绪；",
  "2. 交代歌曲结构起伏（前奏、主歌、副歌爆发/收束、间奏/桥段、尾奏氛围变化）；",
  "3. 仅陈述客观可听事实，听不清的地方如实说明，不要编造未听到的内容；",
  "4. 不要角色扮演、不要寒暄、不要以第一人称发表主观评价、不要加 Markdown 标题，总长度不超过 700 字。",
].join("\n");

const VIDEO_DIGEST_SYSTEM_PROMPT = [
  "你是一个客观简洁的视频内容理解与摘要器。",
  "请仅根据提供的短视频内容，按时间顺序用中文客观描述画面变化、人物动作、字幕/界面文字以及可听见的人声或背景声，供主对话模型参考。",
  "要求：",
  "1. 只陈述客观可见可听事实，看不清或听不清的地方如实略过，不要编造；",
  "2. 不要角色扮演、不要寒暄、不要以第一人称发表感想、不要加 Markdown 标题或多余前缀，总长度不超过 360 字；",
  "3. 若画面或声音中包含明文密码、API 密钥、验证码或敏感证件号，严禁抄录原文，仅说明类别。",
].join("\n");

function cleanDigestOutput(raw: string, maxChars: number): string | null {
  const cleaned = redactSecrets(raw.replace(/\s+/g, " ").trim()).text;
  if (!cleaned) return null;
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

function buildAudioInstruction(req: AudioDigestRequest): string {
  const hasSec = typeof req.durationSec === "number" && Number.isFinite(req.durationSec) && req.durationSec > 0;
  const secPart = hasSec ? `约 ${Math.max(1, Math.round(req.durationSec))} 秒的` : "";
  if (req.mode === "music_full" || req.source === "music_track") {
    const labelPart = req.trackLabel?.trim()
      ? `（曲目：${redactSecrets(req.trackLabel.trim().slice(0, 120)).text}）`
      : "";
    return `以下是一段${secPart}歌曲音频${labelPart}，请客观完整地描述它的曲风、配器层次、节奏、人声唱腔与情绪以及各段落的编曲起伏。`;
  }
  const sourceDesc =
    req.source === "system_audio"
      ? "电脑正在播放的系统音频片段"
      : "用户发送的语音音频片段";
  const contextLine = req.userText?.trim()
    ? `用户附言（仅供参考语境，不要复述附言本身）：${redactSecrets(req.userText.trim().slice(0, 160)).text}\n`
    : "";
  return `${contextLine}以下是一段${secPart}${sourceDesc}，请客观描述其中的音乐、人声、歌词/对白与听觉氛围。`;
}

export interface ImageDigestRequest {
  images: ChatImageContent[];
  contextHint?: string;
  /** 可选自定义图片摘要指令（用于非用户上传场景如实景摄像头，避免被标为「用户附言」） */
  instruction?: string;
  isVideoKeyframes?: boolean;
  durationSec?: number;
  maxChars?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface VideoDigestRequest {
  videoBase64: string;
  mimeType: string;
  durationSec?: number;
  contextHint?: string;
  maxChars?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface MediaDigestClient extends AudioDigestClient, ModalitySummaryHandlers {
  canSummarizeModality(modality: MediaModality, scope?: "background" | "foreground"): boolean;
  getCapabilities(modality: MediaModality, scope?: "background" | "foreground"): ResolvedModelCapabilities | null;
  summarizeImage(req: ImageDigestRequest, scope?: "background" | "foreground"): Promise<string | null>;
  summarizeAudio(req: AudioDigestRequest, scope?: "background" | "foreground"): Promise<string | null>;
  summarizeVideo(req: VideoDigestRequest, scope?: "background" | "foreground"): Promise<string | null>;
}

export interface DynamicMediaDigestClientDeps {
  dataDir: string;
  getConfig: () => PsyberConfig;
  catalog?: ModelCatalogService;
  probeCache?: ModelProbeCacheStore;
  oauthResolver?: OAuthAuthResolver;
  /** 可注入构造工厂，供离线单测验证路由与载荷，零外网调用 */
  clientFactory?: (resolved: ResolvedByokSlot) => ChatModelClient;
  timeoutMs?: number;
  logger?: RuntimeLogger;
  telemetry?: TelemetryStore;
  clock?: Clock;
}

const defaultMediaDigestCatalog = new ModelCatalogService();

/**
 * Spec 11 §5.1 统一多模态摘要客户端（收口图片 / 音频 / 视频摘要）：
 * - 全部经由 PiAiChatClient + media_wire 走统一协议层（自带 OAuth 续期、Vertex ADC、统一超时与错误分类），
 *   彻底消除手写 Google / OpenAI HTTP 摘要客户端的双轨维护；
 * - 严格遵守 §4.1 槽位回落边界：
 *   - scope="background"（后台异步归档）：仅允许显式配置 `slots.digest`，绝不回落 `memory_task` 或 `chat`；
 *   - scope="foreground"（前台同步代理）：优先显式 `slots.digest` → 可选显式 `slots.memory_task`，绝不回落 `chat`。
 */
export class DynamicMediaDigestClient implements MediaDigestClient {
  constructor(private readonly deps: DynamicMediaDigestClientDeps) {}

  getCapabilities(
    modality: MediaModality,
    scope: "background" | "foreground" = "foreground",
  ): ResolvedModelCapabilities | null {
    const config = this.deps.getConfig();
    const catalog = this.deps.catalog ?? defaultMediaDigestCatalog;
    const digestCaps = resolveConfiguredSlotCapabilities(config, "digest", {
      catalog,
      probeCache: this.deps.probeCache,
      explicitOnly: true,
    });
    if (digestCaps && digestCaps[modality].status === "supported") {
      return digestCaps;
    }
    if (scope === "foreground") {
      const memCaps = resolveConfiguredSlotCapabilities(config, "memory_task", {
        catalog,
        probeCache: this.deps.probeCache,
        explicitOnly: true,
      });
      if (memCaps && memCaps[modality].status === "supported") {
        return memCaps;
      }
    }
    return null;
  }

  canSummarizeModality(
    modality: MediaModality,
    scope: "background" | "foreground" = "foreground",
  ): boolean {
    return this.getCapabilities(modality, scope) !== null;
  }

  canSummarize(): boolean {
    return this.canSummarizeModality("audio", "foreground");
  }

  private async resolveClientForModality(
    modality: MediaModality,
    scope: "background" | "foreground",
    signal?: AbortSignal,
  ): Promise<{ client: ChatModelClient; slot: ResolvedByokSlot; slotName: string } | null> {
    const config = this.deps.getConfig();
    const creds = await loadCredentials(this.deps.dataDir);
    const catalog = this.deps.catalog ?? defaultMediaDigestCatalog;

    let slot: ResolvedByokSlot | null = null;
    let slotName = "digest";
    if (scope === "background") {
      const resolved = resolveExplicitByokSlot(config, creds, "digest");
      if (!resolved.ok) return null;
      const caps = resolveConfiguredSlotCapabilities(config, "digest", {
        catalog,
        probeCache: this.deps.probeCache,
        explicitOnly: true,
      });
      if (!caps || caps[modality].status !== "supported") return null;
      slot = resolved.slot;
      slotName = "digest";
    } else {
      const resolved = resolveForegroundProxySlot({
        config,
        creds,
        modality,
        catalog,
        probeCache: this.deps.probeCache,
      });
      if (!resolved.ok) return null;
      slot = resolved.slot;
      slotName = resolved.slotName;
    }

    if (slot.authMode === "oauth" && isOfficialOAuthKind(slot.kind)) {
      try {
        const freshToken = await resolveOAuthAccessToken({
          dataDir: this.deps.dataDir,
          providerId: slot.providerId,
          kind: slot.kind,
          oauthResolver: this.deps.oauthResolver,
          signal,
        });
        if (freshToken !== slot.apiKey) {
          slot = { ...slot, apiKey: freshToken };
        }
      } catch {
        return null;
      }
    }

    const client = this.deps.clientFactory
      ? this.deps.clientFactory(slot)
      : buildPiAiChatClient(slot, catalog, {
          probeCache: this.deps.probeCache,
          logger: this.deps.logger ?? noopLogger,
          telemetry: this.deps.telemetry,
          clock: this.deps.clock,
        });
    return { client, slot, slotName };
  }

  private async runTextStream(opts: {
    resolved: { client: ChatModelClient; slot: ResolvedByokSlot; slotName: string };
    systemPrompt: string;
    content: Parameters<ChatModelClient["stream"]>[0]["messages"][0]["content"];
    maxTokens: number;
    maxChars: number;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<string | null> {
    const clock = this.deps.clock ?? new SystemClock();
    const startMs = clock.now();
    const { signal, cleanup } = withTimeoutSignal(opts.signal, opts.timeoutMs);
    let status: LlmCallStatus = "ok";
    let stopReason: string | undefined;
    let errorCode: string | undefined;
    let ttftMs: number | null = null;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let estimatedCostUsd = 0;
    try {
      let text = "";
      for await (const chunk of opts.resolved.client.stream({
        purpose: "digest",
        systemPrompt: opts.systemPrompt,
        messages: [
          {
            role: "user",
            content: opts.content as never,
            timestamp: startMs,
          },
        ],
        tools: [],
        maxTokens: opts.maxTokens,
        temperature: 0.2,
        thinkingLevel: "off",
        signal,
        trace: {
          slot: opts.resolved.slotName,
          // 统一由 runTextStream 记录一次，兼容真实 PiAiChatClient 与注入 clientFactory 替身
          skipTelemetry: true,
        },
      })) {
        if (signal.aborted) {
          const isTimeout =
            (signal.reason as { name?: string } | undefined)?.name === "TimeoutError" ||
            (opts.signal?.reason as { name?: string } | undefined)?.name === "TimeoutError";
          status = isTimeout ? "timeout" : "aborted";
          errorCode = isTimeout ? "TIMEOUT" : "ABORTED";
          return null;
        }
        if (chunk.type === "error") {
          status = "error";
          errorCode = chunk.code;
          stopReason = "error";
          return null;
        }
        if (chunk.type === "text_delta") {
          if (ttftMs === null && chunk.delta.length > 0) {
            ttftMs = Math.max(0, clock.now() - startMs);
          }
          text += chunk.delta;
        } else if (chunk.type === "usage") {
          inputTokens = chunk.inputTokens;
          outputTokens = chunk.outputTokens;
          cacheReadTokens = chunk.cacheReadTokens ?? 0;
          cacheWriteTokens = chunk.cacheWriteTokens ?? 0;
          estimatedCostUsd = chunk.estimatedCostUsd ?? 0;
          if (chunk.stopReason) stopReason = chunk.stopReason;
        }
      }
      // 内层流在 abort 时可能静默 return（不 yield 也不抛错），循环结束后必须复查 signal.aborted
      if (signal.aborted) {
        const isTimeout =
          (signal.reason as { name?: string } | undefined)?.name === "TimeoutError" ||
          (opts.signal?.reason as { name?: string } | undefined)?.name === "TimeoutError";
        status = isTimeout ? "timeout" : "aborted";
        errorCode = isTimeout ? "TIMEOUT" : "ABORTED";
        return null;
      }
      return cleanDigestOutput(text, opts.maxChars);
    } catch (err) {
      const isTimeout =
        (err instanceof Error && err.name === "TimeoutError") ||
        (signal.reason as { name?: string } | undefined)?.name === "TimeoutError" ||
        (opts.signal?.reason as { name?: string } | undefined)?.name === "TimeoutError";
      status = isTimeout ? "timeout" : opts.signal?.aborted ? "aborted" : "error";
      errorCode = isTimeout ? "TIMEOUT" : opts.signal?.aborted ? "ABORTED" : "PROVIDER_ERROR";
      return null;
    } finally {
      cleanup();
      if (this.deps.telemetry) {
        if (estimatedCostUsd <= 0 && (inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0 || cacheWriteTokens > 0)) {
          const cat = this.deps.catalog ?? defaultMediaDigestCatalog;
          const slot = opts.resolved.slot;
          const meta = cat.lookup(slot.modelId, {
            providerHint:
              slot.kind === "openai-compat" || slot.kind === "openrouter"
                ? undefined
                : slot.kind === "google-vertex"
                  ? "google"
                  : slot.kind,
            override: slot.metadataOverride,
          });
          estimatedCostUsd = estimateTokenCostUsd(meta?.cost, {
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
          });
        }
        this.deps.telemetry.recordLlmCall({
          purpose: "digest",
          provider: opts.resolved.slot.providerId,
          model: opts.resolved.slot.modelId,
          slot: opts.resolved.slotName,
          status,
          stopReason: stopReason ?? (status === "ok" ? "stop" : "error"),
          errorCode: errorCode ?? null,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          estimatedCostUsd,
          ttftMs,
          durationMs: Math.max(0, clock.now() - startMs),
        });
      }
    }
  }

  async summarizeImage(
    req: ImageDigestRequest,
    scope: "background" | "foreground" = "foreground",
  ): Promise<string | null> {
    if (!req.images || req.images.length === 0) return null;
    const resolved = await this.resolveClientForModality("image", scope, req.signal);
    if (!resolved) return null;
    const contextLine = req.contextHint?.trim()
      ? `用户附言（仅供参考上下文，不要复述附言本身）：${redactSecrets(req.contextHint.trim().slice(0, 160)).text}\n`
      : "";
    const instruction = req.instruction?.trim()
      ? redactSecrets(req.instruction.trim().slice(0, 320)).text
      : req.isVideoKeyframes
        ? `${contextLine}以下是一段约 ${Math.max(1, Math.round(req.durationSec ?? 1))} 秒短视频按时间顺序提取的 ${req.images.length} 张关键帧，请概括这段视频的画面内容与动作变化。`
        : `${contextLine}请客观概括以下 ${req.images.length} 张图片的画面内容。`;
    return this.runTextStream({
      resolved,
      systemPrompt: IMAGE_DIGEST_SYSTEM_PROMPT,
      content: [{ type: "text", text: instruction }, ...req.images],
      maxTokens: 512,
      maxChars: req.maxChars ?? MAX_IMAGE_DIGEST_CHARS,
      timeoutMs: req.timeoutMs ?? this.deps.timeoutMs ?? DEFAULT_MEDIA_DIGEST_TIMEOUT_MS,
      signal: req.signal,
    });
  }

  async summarizeAudio(
    req: AudioDigestRequest,
    scope: "background" | "foreground" = "foreground",
  ): Promise<string | null> {
    if (!req.audioBase64.trim()) return null;
    const resolved = await this.resolveClientForModality("audio", scope, req.signal);
    if (!resolved) return null;
    const isFullSong = req.mode === "music_full";
    const defaultTimeout = isFullSong
      ? Math.max(this.deps.timeoutMs ?? DEFAULT_MEDIA_DIGEST_TIMEOUT_MS, FULL_SONG_MEDIA_DIGEST_TIMEOUT_MS)
      : (this.deps.timeoutMs ?? DEFAULT_MEDIA_DIGEST_TIMEOUT_MS);
    const maxChars =
      typeof req.maxChars === "number" && Number.isFinite(req.maxChars) && req.maxChars > 40
        ? Math.floor(req.maxChars)
        : isFullSong
          ? MAX_FULL_SONG_AUDIO_DIGEST_CHARS
          : MAX_AUDIO_DIGEST_CHARS;
    return this.runTextStream({
      resolved,
      systemPrompt: isFullSong ? FULL_SONG_AUDIO_DIGEST_SYSTEM_PROMPT : AUDIO_DIGEST_SYSTEM_PROMPT,
      content: [
        { type: "text", text: buildAudioInstruction(req) },
        {
          type: "audio",
          data: req.audioBase64,
          mimeType: normalizeAudioMimeType(req.mimeType),
        },
      ],
      maxTokens: isFullSong ? 1536 : 1024,
      maxChars,
      timeoutMs: req.timeoutMs ?? defaultTimeout,
      signal: req.signal,
    });
  }

  async summarizeVideo(
    req: VideoDigestRequest,
    scope: "background" | "foreground" = "foreground",
  ): Promise<string | null> {
    if (!req.videoBase64.trim()) return null;
    const caps = this.getCapabilities("video", scope);
    if (!caps) return null;
    const maxInlineBytes = getCodeRouteMaxInlineBytes(caps.api, "video");
    if (maxInlineBytes) {
      const rawBytes = Math.floor((req.videoBase64.replace(/=+$/, "").length * 3) / 4);
      if (rawBytes > maxInlineBytes) return null;
    }
    const resolved = await this.resolveClientForModality("video", scope, req.signal);
    if (!resolved) return null;
    const contextLine = req.contextHint?.trim()
      ? `用户附言（仅供参考语境，不要复述附言本身）：${redactSecrets(req.contextHint.trim().slice(0, 160)).text}\n`
      : "";
    const secPart =
      typeof req.durationSec === "number" && Number.isFinite(req.durationSec) && req.durationSec > 0
        ? `约 ${Math.max(1, Math.round(req.durationSec))} 秒的`
        : "";
    const instruction = `${contextLine}以下是一段${secPart}短视频，请按时间顺序客观概括画面动作、关键文字与声音内容。`;
    return this.runTextStream({
      resolved,
      systemPrompt: VIDEO_DIGEST_SYSTEM_PROMPT,
      content: [
        { type: "text", text: instruction },
        {
          type: "video",
          data: req.videoBase64,
          mimeType: normalizeVideoMimeType(req.mimeType),
        },
      ],
      maxTokens: 1024,
      maxChars: req.maxChars ?? MAX_VIDEO_DIGEST_CHARS,
      timeoutMs: req.timeoutMs ?? this.deps.timeoutMs ?? DEFAULT_MEDIA_DIGEST_TIMEOUT_MS,
      signal: req.signal,
    });
  }
}
