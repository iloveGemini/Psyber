import type { PsyberConfig } from "../core/config.ts";
import { loadCredentials } from "../core/credentials.ts";
import { redactSecrets } from "../core/redact.ts";
import { ModelCatalogService } from "./catalog.ts";
import {
  normalizeAudioMimeType,
  toOpenAiAudioFormat,
  type ChatModelClient,
} from "./client.ts";
import { normalizeGoogleApiBaseUrl } from "./image_gen.ts";
import {
  isAudioCapableSlotModel,
  resolveByokSlot,
  resolveConfiguredSlotSupportsAudio,
  withTimeoutSignal,
} from "./router.ts";

export const DEFAULT_AUDIO_DIGEST_TIMEOUT_MS = 20_000;
export const FULL_SONG_AUDIO_DIGEST_TIMEOUT_MS = 60_000;
export const MAX_AUDIO_DIGEST_CHARS = 360;
export const MAX_FULL_SONG_AUDIO_DIGEST_CHARS = 750;
const DEFAULT_VERTEX_EXPRESS_BASE_URL = "https://aiplatform.googleapis.com/v1/publishers/google";
const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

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

export interface AudioDigestRequest {
  audioBase64: string;
  mimeType: string;
  durationSec: number;
  source?: "mic" | "system_audio" | "music_track";
  /** "clip" 为短片段默认模式，"music_full" 为整首音乐模式（更长超时与更细段落描述） */
  mode?: "clip" | "music_full";
  /** 可选曲目标签（如「歌手 - 《歌名》」）供整首听歌摘要参考 */
  trackLabel?: string;
  /** 可选覆盖输出字数上限 */
  maxChars?: number;
  /** 可选覆盖单次调用超时（毫秒） */
  timeoutMs?: number;
  userText?: string;
  signal?: AbortSignal;
}

export interface AudioDigestClient {
  /** 当前槽位配置是否具备音频理解能力（缺省视为 true，便于单测注入自定义实现） */
  canSummarize?(): boolean;
  summarizeAudio(req: AudioDigestRequest): Promise<string | null>;
}

function selectAudioDigestSystemPrompt(req: AudioDigestRequest): string {
  return req.mode === "music_full" ? FULL_SONG_AUDIO_DIGEST_SYSTEM_PROMPT : AUDIO_DIGEST_SYSTEM_PROMPT;
}

function resolveDigestTimeoutMs(req: AudioDigestRequest, fallbackMs: number): number {
  if (typeof req.timeoutMs === "number" && Number.isFinite(req.timeoutMs) && req.timeoutMs > 0) {
    return req.timeoutMs;
  }
  if (req.mode === "music_full") {
    return Math.max(fallbackMs, FULL_SONG_AUDIO_DIGEST_TIMEOUT_MS);
  }
  return fallbackMs;
}

function resolveDigestMaxChars(req: AudioDigestRequest): number {
  if (typeof req.maxChars === "number" && Number.isFinite(req.maxChars) && req.maxChars > 40) {
    return Math.floor(req.maxChars);
  }
  return req.mode === "music_full" ? MAX_FULL_SONG_AUDIO_DIGEST_CHARS : MAX_AUDIO_DIGEST_CHARS;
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

function cleanDigestOutput(raw: string, maxChars = MAX_AUDIO_DIGEST_CHARS): string | null {
  const cleaned = redactSecrets(raw.replace(/\s+/g, " ").trim()).text;
  if (!cleaned) return null;
  return cleaned.length > maxChars
    ? `${cleaned.slice(0, maxChars - 1)}…`
    : cleaned;
}

interface GeminiAudioResponsePart {
  text?: string;
  thought?: boolean;
}

interface GeminiAudioResponse {
  error?: { message?: string };
  candidates?: Array<{
    content?: {
      parts?: GeminiAudioResponsePart[];
    };
  }>;
}

export interface GoogleAudioDigestClientOptions {
  apiKey: string;
  modelId: string;
  baseUrl?: string;
  /** true 时使用 Vertex AI Express 端点（未显式指定 baseUrl 时指向 aiplatform.googleapis.com/v1/publishers/google） */
  vertexExpress?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * 原生 Google Gemini / Vertex Express `generateContent` 音频摘要客户端。
 */
export class GoogleAudioDigestClient implements AudioDigestClient {
  private readonly apiKey: string;
  private readonly modelId: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: GoogleAudioDigestClientOptions) {
    this.apiKey = opts.apiKey;
    this.modelId = opts.modelId.trim().replace(/^models\//, "");
    const rawBase = opts.baseUrl?.trim();
    if (opts.vertexExpress) {
      this.baseUrl = (rawBase || DEFAULT_VERTEX_EXPRESS_BASE_URL).replace(/\/+$/, "");
    } else {
      this.baseUrl = normalizeGoogleApiBaseUrl(rawBase);
    }
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_AUDIO_DIGEST_TIMEOUT_MS;
  }

  async summarizeAudio(req: AudioDigestRequest): Promise<string | null> {
    if (!req.audioBase64.trim() || !this.modelId) return null;
    const endpoint = `${this.baseUrl}/models/${encodeURIComponent(this.modelId)}:generateContent`;
    const body = {
      systemInstruction: {
        parts: [{ text: selectAudioDigestSystemPrompt(req) }],
      },
      contents: [
        {
          role: "user",
          parts: [
            {
              inlineData: {
                mimeType: normalizeAudioMimeType(req.mimeType),
                data: req.audioBase64,
              },
            },
            { text: buildAudioInstruction(req) },
          ],
        },
      ],
      generationConfig: {
        maxOutputTokens: 2048,
        temperature: 0.2,
      },
    };

    const { signal, cleanup } = withTimeoutSignal(
      req.signal,
      resolveDigestTimeoutMs(req, this.timeoutMs),
    );
    try {
      const res = await this.fetchImpl(endpoint, {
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
        console.warn(
          `[psyber] audio digest HTTP ${res.status} (${this.modelId}): ${redactSecrets(errText.slice(0, 240)).text}`,
        );
        return null;
      }
      const json = (await res.json().catch(() => null)) as GeminiAudioResponse | null;
      if (json?.error?.message) {
        console.warn(
          `[psyber] audio digest API error (${this.modelId}): ${redactSecrets(json.error.message.slice(0, 240)).text}`,
        );
        return null;
      }
      const parts = json?.candidates?.[0]?.content?.parts;
      if (!Array.isArray(parts)) return null;
      const text = parts
        .filter((p) => p && p.thought !== true && typeof p.text === "string")
        .map((p) => p.text!)
        .join(" ");
      return cleanDigestOutput(text, resolveDigestMaxChars(req));
    } catch (err) {
      console.warn(
        `[psyber] audio digest error (${this.modelId}): ${redactSecrets(err instanceof Error ? err.message : String(err)).text}`,
      );
      return null;
    } finally {
      cleanup();
    }
  }
}

export interface OpenAiAudioDigestClientOptions {
  apiKey: string;
  modelId: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * OpenAI / OpenAI-compat `input_audio` 音频摘要客户端。
 */
export class OpenAiAudioDigestClient implements AudioDigestClient {
  private readonly apiKey: string;
  private readonly modelId: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(opts: OpenAiAudioDigestClientOptions) {
    this.apiKey = opts.apiKey;
    this.modelId = opts.modelId.trim();
    this.baseUrl = (opts.baseUrl?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_AUDIO_DIGEST_TIMEOUT_MS;
  }

  async summarizeAudio(req: AudioDigestRequest): Promise<string | null> {
    if (!req.audioBase64.trim() || !this.modelId) return null;
    const endpoint = `${this.baseUrl}/chat/completions`;
    const body = {
      model: this.modelId,
      max_tokens: 2048,
      temperature: 0.2,
      messages: [
        { role: "system", content: selectAudioDigestSystemPrompt(req) },
        {
          role: "user",
          content: [
            { type: "text", text: buildAudioInstruction(req) },
            {
              type: "input_audio",
              input_audio: {
                data: req.audioBase64,
                format: toOpenAiAudioFormat(req.mimeType),
              },
            },
          ],
        },
      ],
    };

    const { signal, cleanup } = withTimeoutSignal(
      req.signal,
      resolveDigestTimeoutMs(req, this.timeoutMs),
    );
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (this.apiKey) {
        headers.authorization = `Bearer ${this.apiKey}`;
      }
      const res = await this.fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        console.warn(
          `[psyber] audio digest HTTP ${res.status} (${this.modelId}): ${redactSecrets(errText.slice(0, 240)).text}`,
        );
        return null;
      }
      const json = (await res.json().catch(() => null)) as {
        choices?: Array<{ message?: { content?: unknown } }>;
      } | null;
      const rawContent = json?.choices?.[0]?.message?.content;
      if (typeof rawContent === "string") {
        return cleanDigestOutput(rawContent, resolveDigestMaxChars(req));
      }
      if (Array.isArray(rawContent)) {
        const joined = rawContent
          .map((item) =>
            item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string"
              ? (item as { text: string }).text
              : "",
          )
          .join(" ");
        return cleanDigestOutput(joined, resolveDigestMaxChars(req));
      }
      return null;
    } catch (err) {
      console.warn(
        `[psyber] audio digest error (${this.modelId}): ${redactSecrets(err instanceof Error ? err.message : String(err)).text}`,
      );
      return null;
    } finally {
      cleanup();
    }
  }
}

export interface DynamicAudioDigestClientDeps {
  dataDir: string;
  getConfig: () => PsyberConfig;
  catalog?: ModelCatalogService;
  /** 可选：用于 Google Vertex ADC 等需经由 pi-ai 鉴权的协议复用 audio 注入 */
  digestModel?: ChatModelClient;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const defaultAudioCatalog = new ModelCatalogService();

/**
 * 动态音频摘要客户端：复用 `llm.slots.digest`（按既定回落链 digest -> memory_task -> chat 解析），
 * 不新增额外模型槽位；遇到不支持音频的模型/协议或异常时安全返回 null，绝不阻塞主对话。
 */
export class DynamicAudioDigestClient implements AudioDigestClient {
  constructor(private readonly deps: DynamicAudioDigestClientDeps) {}

  canSummarize(): boolean {
    return resolveConfiguredSlotSupportsAudio(
      this.deps.getConfig(),
      "digest",
      this.deps.catalog ?? defaultAudioCatalog,
    );
  }

  private async summarizeViaDigestModel(
    model: ChatModelClient,
    req: AudioDigestRequest,
  ): Promise<string | null> {
    const { signal, cleanup } = withTimeoutSignal(
      req.signal,
      resolveDigestTimeoutMs(req, this.deps.timeoutMs ?? DEFAULT_AUDIO_DIGEST_TIMEOUT_MS),
    );
    try {
      let text = "";
      for await (const chunk of model.stream({
        systemPrompt: selectAudioDigestSystemPrompt(req),
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: buildAudioInstruction(req) },
              {
                type: "audio",
                data: req.audioBase64,
                mimeType: normalizeAudioMimeType(req.mimeType),
              },
            ],
            timestamp: Date.now(),
          },
        ],
        tools: [],
        maxTokens: 1024,
        thinkingLevel: "off",
        signal,
      })) {
        if (signal.aborted) return null;
        if (chunk.type === "error") return null;
        if (chunk.type === "text_delta") {
          text += chunk.delta;
        }
      }
      return cleanDigestOutput(text, resolveDigestMaxChars(req));
    } catch {
      return null;
    } finally {
      cleanup();
    }
  }

  async summarizeAudio(req: AudioDigestRequest): Promise<string | null> {
    const config = this.deps.getConfig();
    const creds = await loadCredentials(this.deps.dataDir);
    const resolved = resolveByokSlot(config, creds, "digest");
    if (!resolved.ok) return null;
    const slot = resolved.slot;
    const catalog = this.deps.catalog ?? defaultAudioCatalog;
    if (
      !isAudioCapableSlotModel({
        kind: slot.kind,
        modelId: slot.modelId,
        override: slot.metadataOverride,
        catalog,
      })
    ) {
      return null;
    }

    if (slot.kind === "google") {
      if (!slot.apiKey) return null;
      return new GoogleAudioDigestClient({
        apiKey: slot.apiKey,
        modelId: slot.modelId,
        baseUrl: slot.baseUrl,
        fetchImpl: this.deps.fetchImpl,
        timeoutMs: this.deps.timeoutMs,
      }).summarizeAudio(req);
    }

    if (slot.kind === "google-vertex") {
      if (slot.apiKey) {
        return new GoogleAudioDigestClient({
          apiKey: slot.apiKey,
          modelId: slot.modelId,
          baseUrl: slot.baseUrl,
          vertexExpress: true,
          fetchImpl: this.deps.fetchImpl,
          timeoutMs: this.deps.timeoutMs,
        }).summarizeAudio(req);
      }
      if (this.deps.digestModel?.supportsAudioInput) {
        return this.summarizeViaDigestModel(this.deps.digestModel, req);
      }
      return null;
    }

    if (slot.kind === "openrouter") {
      if (!slot.apiKey) return null;
      return new OpenAiAudioDigestClient({
        apiKey: slot.apiKey,
        modelId: slot.modelId,
        baseUrl: slot.baseUrl || DEFAULT_OPENROUTER_BASE_URL,
        fetchImpl: this.deps.fetchImpl,
        timeoutMs: this.deps.timeoutMs,
      }).summarizeAudio(req);
    }

    if (slot.kind === "openai-compat") {
      if (!slot.baseUrl) return null;
      return new OpenAiAudioDigestClient({
        apiKey: slot.apiKey,
        modelId: slot.modelId,
        baseUrl: slot.baseUrl,
        fetchImpl: this.deps.fetchImpl,
        timeoutMs: this.deps.timeoutMs,
      }).summarizeAudio(req);
    }

    return null;
  }
}
