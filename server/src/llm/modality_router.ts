import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import {
  DEFAULT_MAX_INLINE_VIDEO_DURATION_SEC,
  MAX_INLINE_VIDEO_DURATION_LIMIT_SEC,
  MIN_INLINE_VIDEO_DURATION_SEC,
} from "../core/config.ts";
import { prepareImageForLlm } from "../core/image_compress.ts";
import {
  getCodeRouteMaxInlineBytes,
  isModalityDirectAllowed,
  type MediaModality,
  type ModalityCapabilityState,
  type ResolvedModelCapabilities,
} from "./capabilities.ts";
import type {
  ChatAudioContent,
  ChatImageContent,
  ChatVideoContent,
} from "./client.ts";
import {
  audioMimeToShortFormat,
  normalizeAudioMimeType,
  normalizeVideoMimeType,
} from "./media_wire.ts";
import { renderMultimodalTemplate } from "./modality_prompts.ts";

const execFileAsync = promisify(execFile);

export type ModalityRouteMode =
  | "direct"
  | "sync_digest"
  | "decompose"
  | "text_fallback";

export interface MediaAudioTrackInput {
  mediaHash?: string;
  mimeType: string;
  bytes?: Uint8Array;
  base64?: string;
  durationSec?: number;
}

export interface MediaInputItem {
  modality: MediaModality;
  mediaHash?: string;
  /** 批量图片场景下的全部 media:<hash> 引用列表 */
  mediaRefs?: string[];
  mimeType: string;
  bytes?: Uint8Array;
  base64?: string;
  /** 批量图片场景可直接透传多张图 */
  images?: ChatImageContent[];
  durationSec?: number;
  /** 视频预抽关键帧（现有 videoClip / cinema 拼图可直接透传） */
  keyframes?: Array<{ mimeType: string; bytes?: Uint8Array; base64?: string }>;
  /** 视频分离音轨（可选，供 decompose 模式递归走 audio 分支） */
  audioTrack?: MediaAudioTrackInput;
  /** 已有文本线索（如本地 STT 转写、歌词、字幕），用于降级兜底 */
  existingTranscript?: string;
  contextHint?: string;
  /** 音频来源语义（用于同步摘要提示区分） */
  audioSource?: "mic" | "system_audio" | "music_track";
  audioMode?: "clip" | "music_full";
  trackLabel?: string;
}

export interface ModalityResolution {
  mode: ModalityRouteMode;
  images: ChatImageContent[];
  audios: ChatAudioContent[];
  videos: ChatVideoContent[];
  /** 需要追加到当轮文本提示里的同步解析结果或降级说明（遵守 prompts/_multimodal-routing.md） */
  injectedText?: string;
  /** 同步摘要原始正文（未套外层括号标签，便于调用方持久化或嵌入既有文案） */
  digestText?: string;
  /** 是否需要后台异步回填历史摘要（与当轮直传正交） */
  shouldScheduleAsyncDigest: boolean;
}

export interface PlanModalityRouteInput {
  modality: MediaModality;
  mimeType: string;
  byteLength?: number;
  durationSec?: number;
  /** 可选覆盖原生内联视频软时长上限（秒，默认取 config.llm.maxInlineVideoDurationSec / 90） */
  maxInlineVideoDurationSec?: number;
  hasPayload?: boolean;
  hasKeyframes?: boolean;
  hasAudioTrack?: boolean;
  chatCapabilities?: ResolvedModelCapabilities | null;
  syncProxyCapabilities?: ResolvedModelCapabilities | null;
  explicitDigestCapabilities?: ResolvedModelCapabilities | null;
  canTranscodeAudio?: boolean;
}

export interface ModalityRoutePlan {
  mode: ModalityRouteMode;
  transcodeAudioTo?: "wav" | "mp3";
  shouldScheduleAsyncDigest: boolean;
  reason: string;
}

/** 原生内联视频（Route A）默认软时长上限（秒），可通过 config.json `llm.maxInlineVideoDurationSec` 调整 */
export const MAX_INLINE_VIDEO_DURATION_SEC = DEFAULT_MAX_INLINE_VIDEO_DURATION_SEC;

export function resolveMaxInlineVideoDurationSec(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return MAX_INLINE_VIDEO_DURATION_SEC;
  }
  return Math.max(
    MIN_INLINE_VIDEO_DURATION_SEC,
    Math.min(MAX_INLINE_VIDEO_DURATION_LIMIT_SEC, Math.floor(raw)),
  );
}

const DEFAULT_UNKNOWN_IMAGE_STATE: ModalityCapabilityState = {
  status: "unknown",
  source: "heuristic",
};
const DEFAULT_UNSUPPORTED_STATE: ModalityCapabilityState = {
  status: "unsupported",
  source: "heuristic",
};

function getChatModalityState(
  caps: ResolvedModelCapabilities | null | undefined,
  modality: MediaModality,
): ModalityCapabilityState {
  if (!caps) {
    return modality === "image" ? DEFAULT_UNKNOWN_IMAGE_STATE : DEFAULT_UNSUPPORTED_STATE;
  }
  return caps[modality];
}

function estimateBase64RawBytes(b64?: string): number | undefined {
  if (!b64) return undefined;
  const trimmed = b64.trim();
  if (!trimmed) return 0;
  let padding = 0;
  if (trimmed.endsWith("==")) padding = 2;
  else if (trimmed.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

export function synthesizeLegacyCapabilities(opts: {
  supportsImage?: boolean;
  supportsAudio?: boolean;
  supportsVideo?: boolean;
}): ResolvedModelCapabilities {
  return {
    providerId: "legacy",
    modelId: "legacy",
    api: "google-generative-ai",
    text: { status: "supported" },
    image: { status: opts.supportsImage === false ? "unsupported" : "supported", source: "heuristic" },
    audio: { status: opts.supportsAudio ? "supported" : "unsupported", source: "heuristic" },
    video: { status: opts.supportsVideo ? "supported" : "unsupported", source: "heuristic" },
    toolCall: "supported",
    reasoning: false,
  };
}

/**
 * 纯函数多模态分流规划器（零 I/O，便于矩阵单测）：
 * 1. 检查主对话模型能力、内联体积/时长与音频已验证格式（必要时规划 ffmpeg 转码，无 ffmpeg 时绝不硬发）；
 * 2. 视频若无法直传且具备关键帧或音轨，返回 `decompose`；
 * 3. 检查前台同步代理槽位（digest -> 显式 memory_task，绝不回落 chat）；
 * 4. 兜底返回 `text_fallback`（绝不静默吞掉）。
 */
export function planModalityRoute(input: PlanModalityRouteInput): ModalityRoutePlan {
  const { modality } = input;
  const expDigest = input.explicitDigestCapabilities;
  const shouldScheduleAsyncDigest = Boolean(
    expDigest &&
      (expDigest[modality].status === "supported" ||
        (modality === "video" && input.hasKeyframes && expDigest.image.status === "supported")),
  );

  const chatState = getChatModalityState(input.chatCapabilities, modality);
  let directEligible = input.hasPayload !== false && isModalityDirectAllowed(modality, chatState);

  if (directEligible && input.chatCapabilities) {
    const maxInline = getCodeRouteMaxInlineBytes(input.chatCapabilities.api, modality);
    if (
      typeof input.byteLength === "number" &&
      typeof maxInline === "number" &&
      input.byteLength > maxInline
    ) {
      directEligible = false;
    }
  }

  const effectiveMaxVideoSec = resolveMaxInlineVideoDurationSec(input.maxInlineVideoDurationSec);
  if (
    directEligible &&
    modality === "video" &&
    typeof input.durationSec === "number" &&
    input.durationSec > effectiveMaxVideoSec
  ) {
    directEligible = false;
  }

  let transcodeAudioTo: "wav" | "mp3" | undefined;
  if (directEligible && modality === "audio" && chatState.verifiedFormats && chatState.verifiedFormats.length > 0) {
    const shortFmt = audioMimeToShortFormat(input.mimeType);
    if (!chatState.verifiedFormats.includes(shortFmt)) {
      const target = chatState.verifiedFormats.includes("wav")
        ? "wav"
        : chatState.verifiedFormats.includes("mp3")
          ? "mp3"
          : undefined;
      if (target && input.canTranscodeAudio) {
        transcodeAudioTo = target;
      } else {
        // 本机无 ffmpeg 或目标格式无法转码时绝不硬发，视为不支持继续降级
        directEligible = false;
      }
    }
  }

  if (directEligible) {
    return {
      mode: "direct",
      ...(transcodeAudioTo ? { transcodeAudioTo } : {}),
      shouldScheduleAsyncDigest,
      reason: transcodeAudioTo ? `chat_direct_transcode_${transcodeAudioTo}` : "chat_direct",
    };
  }

  if (modality === "video" && (input.hasKeyframes || input.hasAudioTrack)) {
    return {
      mode: "decompose",
      shouldScheduleAsyncDigest,
      reason: "video_decompose",
    };
  }

  if (
    input.hasPayload !== false &&
    input.syncProxyCapabilities &&
    input.syncProxyCapabilities[modality].status === "supported"
  ) {
    return {
      mode: "sync_digest",
      shouldScheduleAsyncDigest: false,
      reason: "sync_proxy_digest",
    };
  }

  return {
    mode: "text_fallback",
    shouldScheduleAsyncDigest,
    reason: "text_fallback",
  };
}

let cachedFfmpegBin: string | null | undefined;

export async function findFfmpegBinary(): Promise<string | null> {
  if (cachedFfmpegBin !== undefined) return cachedFfmpegBin;
  const candidates = ["ffmpeg", "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"];
  for (const bin of candidates) {
    try {
      await execFileAsync(bin, ["-version"], { timeout: 3000 });
      cachedFfmpegBin = bin;
      return bin;
    } catch {
      // 尝试下一个路径
    }
  }
  cachedFfmpegBin = null;
  return null;
}

export function resetFfmpegCacheForTest(): void {
  cachedFfmpegBin = undefined;
}

export type AudioTranscodeFn = (opts: {
  bytes: Uint8Array;
  fromMimeType: string;
  targetFormat: "wav" | "mp3";
  signal?: AbortSignal;
}) => Promise<{ bytes: Uint8Array; mimeType: string } | null>;

/**
 * 使用本机 ffmpeg 将不被网关透传的音频格式（如 m4a）转码为 wav/mp3；
 * 无 ffmpeg 或转码失败返回 null，由上层安全降级而不硬发。
 */
export async function defaultTranscodeAudio(opts: {
  bytes: Uint8Array;
  fromMimeType: string;
  targetFormat: "wav" | "mp3";
  signal?: AbortSignal;
}): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  const ffmpeg = await findFfmpegBinary();
  if (!ffmpeg) return null;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-transcode-"));
  const inExt = audioMimeToShortFormat(opts.fromMimeType) || "bin";
  const inPath = path.join(tmpDir, `in.${inExt}`);
  const outPath = path.join(tmpDir, `out.${opts.targetFormat}`);
  try {
    await fs.writeFile(inPath, opts.bytes);
    const args =
      opts.targetFormat === "wav"
        ? ["-y", "-i", inPath, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", outPath]
        : ["-y", "-i", inPath, "-ac", "1", "-ar", "24000", "-b:a", "64k", outPath];
    await execFileAsync(ffmpeg, args, {
      timeout: 15_000,
      signal: opts.signal,
    });
    const outBytes = new Uint8Array(await fs.readFile(outPath));
    if (outBytes.byteLength === 0) return null;
    return {
      bytes: outBytes,
      mimeType: opts.targetFormat === "wav" ? "audio/wav" : "audio/mpeg",
    };
  } catch {
    return null;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export interface ModalitySummaryHandlers {
  summarizeImage?: (opts: {
    images: ChatImageContent[];
    contextHint?: string;
    isVideoKeyframes?: boolean;
    durationSec?: number;
    signal?: AbortSignal;
  }) => Promise<string | null>;
  summarizeAudio?: (opts: {
    audioBase64: string;
    mimeType: string;
    durationSec: number;
    source?: "mic" | "system_audio" | "music_track";
    mode?: "clip" | "music_full";
    trackLabel?: string;
    userText?: string;
    signal?: AbortSignal;
  }) => Promise<string | null>;
  summarizeVideo?: (opts: {
    videoBase64: string;
    mimeType: string;
    durationSec?: number;
    contextHint?: string;
    signal?: AbortSignal;
  }) => Promise<string | null>;
}

export type ImageCompressFn = (opts: {
  bytes: Uint8Array;
  mimeType: string;
  maxBytes: number;
}) => Promise<{ bytes: Uint8Array; mimeType: string } | null>;

async function defaultCompressImage(opts: {
  bytes: Uint8Array;
  mimeType: string;
  maxBytes: number;
}): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  const prepared = await prepareImageForLlm(opts.bytes, opts.mimeType, {
    softBytes: Math.min(opts.maxBytes, 1_500_000),
    hardBytes: opts.maxBytes,
  });
  return { bytes: prepared.bytes, mimeType: prepared.mimeType };
}

export type VideoCompressFn = (opts: {
  bytes: Uint8Array;
  mimeType: string;
  maxBytes: number;
  durationSec?: number;
  maxDurationSec?: number;
  totalTimeoutMs?: number;
  signal?: AbortSignal;
}) => Promise<{ bytes: Uint8Array; mimeType: string } | null>;

export type VideoDurationProbeFn = (opts: {
  bytes: Uint8Array;
  mimeType: string;
  signal?: AbortSignal;
}) => Promise<number | undefined>;

export interface VideoCompressPassSpec {
  name: string;
  vf: string;
  videoArgs: string[];
  audioSampleRate: string;
  audioBitrate: string;
  videoBps?: number;
  audioBps: number;
}

const DEFAULT_VIDEO_COMPRESS_TOTAL_TIMEOUT_MS = 30_000;
const MIN_VIDEO_COMPRESS_REMAINING_MS = 1_500;
const DURATION_RE = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/;

/** 从 `ffmpeg -i` stderr 中解析容器时长（秒）。 */
export function parseFfmpegDurationSec(stderr: string): number | undefined {
  const m = DURATION_RE.exec(stderr);
  if (!m) return undefined;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  const seconds = Number(m[3]);
  const total = hours * 3600 + minutes * 60 + seconds;
  if (!Number.isFinite(total) || total <= 0) return undefined;
  return total;
}

function isExecTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { killed?: unknown; code?: unknown; signal?: unknown };
  return (
    rec.killed === true ||
    rec.code === "ETIMEDOUT" ||
    rec.signal === "SIGTERM" ||
    rec.signal === "SIGKILL"
  );
}

/** 按目标字节上限与视频时长动态计算两档压缩参数，保证长视频（如 600s）也满足预算。 */
export function computeVideoCompressPasses(opts: {
  maxBytes: number;
  durationSec?: number;
}): VideoCompressPassSpec[] {
  const hasDuration =
    typeof opts.durationSec === "number" &&
    Number.isFinite(opts.durationSec) &&
    opts.durationSec > 0;
  // 留 10% 容器封装与 VBR 波动余量，降低二次重压概率
  const targetBytes = Math.floor(opts.maxBytes * 0.9);
  const totalBps = hasDuration ? (targetBytes * 8) / Math.max(1, opts.durationSec!) : undefined;

  const pass1AudioBps = totalBps
    ? Math.min(48_000, Math.max(16_000, Math.floor(totalBps * 0.25)))
    : 48_000;
  const pass1VideoBps = totalBps
    ? Math.max(24_000, Math.min(1_500_000, Math.floor(totalBps * 0.8) - pass1AudioBps))
    : undefined;

  const pass2AudioBps = totalBps
    ? Math.min(32_000, Math.max(16_000, Math.floor(totalBps * 0.25)))
    : 32_000;
  const pass2VideoBps =
    totalBps && pass1VideoBps
      ? Math.max(
          16_000,
          Math.min(
            700_000,
            Math.floor(Math.min(pass1VideoBps * 0.55, totalBps * 0.7 - pass2AudioBps)),
          ),
        )
      : undefined;

  return [
    {
      name: "pass1.mp4",
      vf: "scale='min(854,iw)':-2,fps=10",
      videoArgs: pass1VideoBps
        ? [
            "-b:v",
            `${Math.round(pass1VideoBps / 1000)}k`,
            "-maxrate",
            `${Math.round((pass1VideoBps * 1.2) / 1000)}k`,
            "-bufsize",
            `${Math.round((pass1VideoBps * 2) / 1000)}k`,
          ]
        : ["-crf", "32"],
      audioSampleRate: "24000",
      audioBitrate: `${Math.round(pass1AudioBps / 1000)}k`,
      videoBps: pass1VideoBps,
      audioBps: pass1AudioBps,
    },
    {
      name: "pass2.mp4",
      vf: "scale='min(640,iw)':-2,fps=4",
      videoArgs: pass2VideoBps
        ? [
            "-b:v",
            `${Math.round(pass2VideoBps / 1000)}k`,
            "-maxrate",
            `${Math.round((pass2VideoBps * 1.2) / 1000)}k`,
            "-bufsize",
            `${Math.round((pass2VideoBps * 2) / 1000)}k`,
          ]
        : ["-crf", "38"],
      audioSampleRate: "16000",
      audioBitrate: `${Math.round(pass2AudioBps / 1000)}k`,
      videoBps: pass2VideoBps,
      audioBps: pass2AudioBps,
    },
  ];
}

async function probeVideoDurationFromFile(
  ffmpeg: string,
  filePath: string,
  signal?: AbortSignal,
): Promise<number | undefined> {
  try {
    await execFileAsync(ffmpeg, ["-hide_banner", "-i", filePath], {
      timeout: 5_000,
      signal,
    });
  } catch (err) {
    // `ffmpeg -i <file>` 未指定输出时会以非零码退出，但 stderr 中仍含完整容器时长
    if (signal?.aborted) return undefined;
    const stderr =
      err && typeof err === "object" && "stderr" in err
        ? String((err as { stderr?: unknown }).stderr ?? "")
        : "";
    return parseFfmpegDurationSec(stderr);
  }
  return undefined;
}

export async function defaultProbeVideoDuration(opts: {
  bytes: Uint8Array;
  mimeType: string;
  signal?: AbortSignal;
}): Promise<number | undefined> {
  if (opts.bytes.byteLength === 0) return undefined;
  const ffmpeg = await findFfmpegBinary();
  if (!ffmpeg) return undefined;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-video-probe-"));
  const inPath = path.join(tmpDir, `in.${videoMimeToExt(opts.mimeType)}`);
  try {
    await fs.writeFile(inPath, opts.bytes);
    return await probeVideoDurationFromFile(ffmpeg, inPath, opts.signal);
  } catch {
    return undefined;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function videoMimeToExt(mimeType: string): string {
  const norm = normalizeVideoMimeType(mimeType);
  if (norm === "video/quicktime") return "mov";
  if (norm === "video/webm") return "webm";
  if (norm === "video/x-matroska") return "mkv";
  return "mp4";
}

/**
 * 仅在原生视频超过协议内联硬上限（如 Google 14 MiB）且时长未超软上限时，
 * 使用本机 ffmpeg 生成临时低体积 H.264 MP4 副本（保音轨、绝不覆盖磁盘原片）。
 * 无 ffmpeg、超时或压缩后仍超 maxBytes 时返回 null，由上层平滑降级到抽帧分解路线。
 */
export async function defaultCompressVideo(opts: {
  bytes: Uint8Array;
  mimeType: string;
  maxBytes: number;
  durationSec?: number;
  maxDurationSec?: number;
  totalTimeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  if (opts.bytes.byteLength === 0 || opts.maxBytes <= 0) return null;
  const ffmpeg = await findFfmpegBinary();
  if (!ffmpeg) return null;

  const deadlineMs = Date.now() + (opts.totalTimeoutMs ?? DEFAULT_VIDEO_COMPRESS_TOTAL_TIMEOUT_MS);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-video-cmp-"));
  const inPath = path.join(tmpDir, `in.${videoMimeToExt(opts.mimeType)}`);

  try {
    await fs.writeFile(inPath, opts.bytes);
    let effectiveDurationSec =
      typeof opts.durationSec === "number" &&
      Number.isFinite(opts.durationSec) &&
      opts.durationSec > 0
        ? opts.durationSec
        : undefined;
    if (effectiveDurationSec === undefined) {
      effectiveDurationSec = await probeVideoDurationFromFile(ffmpeg, inPath, opts.signal);
    }
    if (
      typeof opts.maxDurationSec === "number" &&
      Number.isFinite(opts.maxDurationSec) &&
      typeof effectiveDurationSec === "number" &&
      effectiveDurationSec > opts.maxDurationSec
    ) {
      return null;
    }

    const passes = computeVideoCompressPasses({
      maxBytes: opts.maxBytes,
      durationSec: effectiveDurationSec,
    });
    for (const pass of passes) {
      const remainingMs = deadlineMs - Date.now();
      if (opts.signal?.aborted || remainingMs < MIN_VIDEO_COMPRESS_REMAINING_MS) return null;
      const outPath = path.join(tmpDir, pass.name);
      const args = [
        "-y",
        "-loglevel",
        "error",
        "-i",
        inPath,
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-vf",
        pass.vf,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        ...pass.videoArgs,
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-ac",
        "1",
        "-ar",
        pass.audioSampleRate,
        "-b:a",
        pass.audioBitrate,
        "-movflags",
        "+faststart",
        outPath,
      ];
      try {
        await execFileAsync(ffmpeg, args, {
          timeout: remainingMs,
          signal: opts.signal,
        });
        const outBytes = new Uint8Array(await fs.readFile(outPath));
        if (outBytes.byteLength > 0 && outBytes.byteLength <= opts.maxBytes) {
          return { bytes: outBytes, mimeType: "video/mp4" };
        }
      } catch (err) {
        // 取消或超时直接放弃，绝不让 pass1 + pass2 叠加双倍等待
        if (
          opts.signal?.aborted ||
          isExecTimeoutError(err) ||
          deadlineMs - Date.now() < MIN_VIDEO_COMPRESS_REMAINING_MS
        ) {
          return null;
        }
      }
    }
    return null;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export interface ExecuteModalityRouteOptions {
  chatCapabilities?: ResolvedModelCapabilities | null;
  syncProxyCapabilities?: ResolvedModelCapabilities | null;
  explicitDigestCapabilities?: ResolvedModelCapabilities | null;
  summaryHandlers?: ModalitySummaryHandlers;
  transcodeAudio?: AudioTranscodeFn;
  compressImage?: ImageCompressFn;
  compressVideo?: VideoCompressFn;
  probeVideoDuration?: VideoDurationProbeFn;
  /** 可显式覆盖原生内联视频软时长上限（秒，默认取 config.llm.maxInlineVideoDurationSec / 90） */
  maxInlineVideoDurationSec?: number;
  /** 可显式覆盖 ffmpeg 可用性探测结果（便于单测） */
  canTranscodeAudio?: boolean;
  promptsDir?: string;
  signal?: AbortSignal;
}

function resolveBase64(item: { base64?: string; bytes?: Uint8Array }): string {
  if (item.base64) return item.base64;
  if (item.bytes) return Buffer.from(item.bytes).toString("base64");
  return "";
}

function resolveBytes(item: { base64?: string; bytes?: Uint8Array }): Uint8Array {
  if (item.bytes) return item.bytes;
  if (item.base64) return new Uint8Array(Buffer.from(item.base64, "base64"));
  return new Uint8Array(0);
}

function formatMediaRef(hash?: string): string {
  if (!hash?.trim()) return "媒体文件";
  const clean = hash.trim().toLowerCase();
  return clean.startsWith("media:") ? clean : `media:${clean}`;
}

/**
 * 执行统一多模态分流：
 * 按 `planModalityRoute` 决策执行直传（含必要时音频转码）、视频拆解（关键帧+音轨递归分流）、
 * 前台同步摘要代理或客观文本降级占位。
 */
export async function executeModalityRoute(
  item: MediaInputItem,
  opts: ExecuteModalityRouteOptions,
): Promise<ModalityResolution> {
  const canTranscode =
    opts.canTranscodeAudio !== undefined
      ? opts.canTranscodeAudio
      : Boolean(opts.transcodeAudio || (await findFfmpegBinary()) !== null);

  let effectiveImages: ChatImageContent[] =
    item.modality === "image"
      ? item.images && item.images.length > 0
        ? item.images.filter((img) => Boolean(img.data?.trim()))
        : resolveBase64(item).trim()
          ? [{ type: "image", data: resolveBase64(item), mimeType: item.mimeType }]
          : []
      : [];

  // 图片超限时先尝试压缩；若多图批次中仅部分图片仍超限，仅对超限子集降级而保留合规图片直传
  if (item.modality === "image" && effectiveImages.length > 0 && opts.chatCapabilities) {
    const maxInline = getCodeRouteMaxInlineBytes(opts.chatCapabilities.api, "image");
    if (typeof maxInline === "number") {
      const compressFn = opts.compressImage ?? defaultCompressImage;
      const processed: ChatImageContent[] = [];
      for (const img of effectiveImages) {
        const rawSize = estimateBase64RawBytes(img.data) ?? 0;
        if (rawSize > maxInline) {
          const compressed = await compressFn({
            bytes: new Uint8Array(Buffer.from(img.data, "base64")),
            mimeType: img.mimeType,
            maxBytes: maxInline,
          }).catch(() => null);
          if (compressed && compressed.bytes.byteLength > 0 && compressed.bytes.byteLength <= maxInline) {
            processed.push({
              type: "image",
              data: Buffer.from(compressed.bytes).toString("base64"),
              mimeType: compressed.mimeType,
            });
            continue;
          }
        }
        processed.push(img);
      }
      effectiveImages = processed;

      const fittingImages: ChatImageContent[] = [];
      const oversizedImages: ChatImageContent[] = [];
      const oversizedRefList: string[] = [];
      effectiveImages.forEach((img, idx) => {
        if ((estimateBase64RawBytes(img.data) ?? 0) > maxInline) {
          oversizedImages.push(img);
          if (item.mediaRefs && item.mediaRefs[idx]) {
            oversizedRefList.push(item.mediaRefs[idx]!);
          }
        } else {
          fittingImages.push(img);
        }
      });

      if (
        fittingImages.length > 0 &&
        oversizedImages.length > 0 &&
        isModalityDirectAllowed("image", getChatModalityState(opts.chatCapabilities, "image"))
      ) {
        let digestText: string | undefined;
        let injectedText: string | undefined;
        if (
          opts.syncProxyCapabilities?.image.status === "supported" &&
          opts.summaryHandlers?.summarizeImage
        ) {
          const summary = await opts.summaryHandlers
            .summarizeImage({
              images: oversizedImages,
              contextHint: item.contextHint,
              durationSec: item.durationSec,
              signal: opts.signal,
            })
            .catch(() => null);
          if (summary && summary.trim()) {
            digestText = summary.trim();
            injectedText = renderMultimodalTemplate(
              "sync_digest_image",
              { digest: digestText },
              opts.promptsDir,
            );
          }
        }
        if (!injectedText) {
          const refs =
            oversizedRefList.length > 0
              ? oversizedRefList.join(", ")
              : "部分附带图片";
          injectedText = renderMultimodalTemplate("fallback_image", { refs }, opts.promptsDir);
        }
        return {
          mode: "direct",
          images: fittingImages,
          audios: [],
          videos: [],
          ...(injectedText ? { injectedText } : {}),
          ...(digestText ? { digestText } : {}),
          shouldScheduleAsyncDigest: Boolean(
            opts.explicitDigestCapabilities && opts.explicitDigestCapabilities.image.status === "supported",
          ),
        };
      }
    }
  }

  const hasPayload =
    item.modality === "image"
      ? effectiveImages.length > 0
      : Boolean(item.base64?.trim() || (item.bytes && item.bytes.byteLength > 0));

  let effectiveVideoBase64 = item.modality === "video" ? resolveBase64(item) : "";
  let effectiveVideoMimeType =
    item.modality === "video" ? normalizeVideoMimeType(item.mimeType) : item.mimeType;

  let byteLength =
    item.modality === "image"
      ? effectiveImages.length > 0
        ? Math.max(...effectiveImages.map((img) => estimateBase64RawBytes(img.data) ?? 0))
        : undefined
      : (item.bytes?.byteLength ?? estimateBase64RawBytes(item.base64));

  const effectiveMaxVideoSec = resolveMaxInlineVideoDurationSec(opts.maxInlineVideoDurationSec);
  let effectiveDurationSec = item.durationSec;

  // 视频超内联体积硬上限但时长未超时：仅临时压缩一份推理副本给模型看，绝不改写磁盘原片；
  // 若调用方（如 view_media）未提供 durationSec，先轻量探测容器时长以免盲压超长视频绕过软上限。
  if (
    item.modality === "video" &&
    hasPayload &&
    opts.chatCapabilities &&
    isModalityDirectAllowed("video", getChatModalityState(opts.chatCapabilities, "video")) &&
    !(typeof effectiveDurationSec === "number" && effectiveDurationSec > effectiveMaxVideoSec)
  ) {
    const maxInline = getCodeRouteMaxInlineBytes(opts.chatCapabilities.api, "video");
    if (typeof maxInline === "number" && typeof byteLength === "number" && byteLength > maxInline) {
      const rawVideoBytes = resolveBytes(item);
      if (
        effectiveDurationSec === undefined &&
        (opts.probeVideoDuration !== undefined || opts.compressVideo === undefined)
      ) {
        const probeFn = opts.probeVideoDuration ?? defaultProbeVideoDuration;
        effectiveDurationSec = await probeFn({
          bytes: rawVideoBytes,
          mimeType: effectiveVideoMimeType,
          signal: opts.signal,
        }).catch(() => undefined);
      }
      if (
        !(typeof effectiveDurationSec === "number" && effectiveDurationSec > effectiveMaxVideoSec)
      ) {
        const compressVideoFn = opts.compressVideo ?? defaultCompressVideo;
        const compressed = await compressVideoFn({
          bytes: rawVideoBytes,
          mimeType: effectiveVideoMimeType,
          maxBytes: maxInline,
          durationSec: effectiveDurationSec,
          maxDurationSec: effectiveMaxVideoSec,
          signal: opts.signal,
        }).catch(() => null);
        if (
          compressed &&
          compressed.bytes.byteLength > 0 &&
          compressed.bytes.byteLength <= maxInline
        ) {
          effectiveVideoBase64 = Buffer.from(compressed.bytes).toString("base64");
          effectiveVideoMimeType = normalizeVideoMimeType(compressed.mimeType);
          byteLength = compressed.bytes.byteLength;
        }
      }
    }
  }

  const hasKeyframes = Boolean(item.keyframes && item.keyframes.length > 0);
  const hasAudioTrack = Boolean(item.audioTrack && (item.audioTrack.base64 || item.audioTrack.bytes));

  const plan = planModalityRoute({
    modality: item.modality,
    mimeType: item.modality === "video" ? effectiveVideoMimeType : item.mimeType,
    byteLength,
    durationSec: effectiveDurationSec,
    maxInlineVideoDurationSec: effectiveMaxVideoSec,
    hasPayload,
    hasKeyframes,
    hasAudioTrack,
    chatCapabilities: opts.chatCapabilities,
    syncProxyCapabilities: opts.syncProxyCapabilities,
    explicitDigestCapabilities: opts.explicitDigestCapabilities,
    canTranscodeAudio: canTranscode,
  });

  // --- Branch 1: direct ---
  if (plan.mode === "direct") {
    if (item.modality === "image") {
      return {
        mode: "direct",
        images: effectiveImages,
        audios: [],
        videos: [],
        shouldScheduleAsyncDigest: plan.shouldScheduleAsyncDigest,
      };
    }

    if (item.modality === "audio") {
      let data = resolveBase64(item);
      let mimeType = normalizeAudioMimeType(item.mimeType);
      if (plan.transcodeAudioTo) {
        const transcodeFn = opts.transcodeAudio ?? defaultTranscodeAudio;
        const transcoded = await transcodeFn({
          bytes: resolveBytes(item),
          fromMimeType: mimeType,
          targetFormat: plan.transcodeAudioTo,
          signal: opts.signal,
        }).catch(() => null);
        if (!transcoded) {
          // 转码失败绝不硬发，降级重走（显式把 chatCapabilities.audio 标记为不支持以进入 sync_digest / text_fallback）
          return executeModalityRoute(item, {
            ...opts,
            chatCapabilities: opts.chatCapabilities
              ? {
                  ...opts.chatCapabilities,
                  audio: { status: "unsupported", source: "probe", reason: "音频转码失败" },
                }
              : null,
          });
        }
        data = Buffer.from(transcoded.bytes).toString("base64");
        mimeType = normalizeAudioMimeType(transcoded.mimeType);
      }
      const ref = item.mediaHash ? formatMediaRef(item.mediaHash) : "";
      return {
        mode: "direct",
        images: [],
        audios: data ? [{ type: "audio", data, mimeType }] : [],
        videos: [],
        ...(ref
          ? { injectedText: renderMultimodalTemplate("direct_audio_ref", { ref }, opts.promptsDir) }
          : {}),
        shouldScheduleAsyncDigest: plan.shouldScheduleAsyncDigest,
      };
    }

    // video direct (Route A)
    const data = effectiveVideoBase64 || resolveBase64(item);
    const mimeType = effectiveVideoMimeType;
    const ref = item.mediaHash ? formatMediaRef(item.mediaHash) : "";
    return {
      mode: "direct",
      images: [],
      audios: [],
      videos: data ? [{ type: "video", data, mimeType }] : [],
      ...(ref
        ? { injectedText: renderMultimodalTemplate("direct_video_ref", { ref }, opts.promptsDir) }
        : {}),
      shouldScheduleAsyncDigest: plan.shouldScheduleAsyncDigest,
    };
  }

  // --- Branch 2: decompose (video -> keyframes image branch + optional audioTrack branch) ---
  if (plan.mode === "decompose" && item.modality === "video") {
    const outImages: ChatImageContent[] = [];
    const outAudios: ChatAudioContent[] = [];
    const notes: string[] = [];
    const digests: string[] = [];

    if (item.keyframes && item.keyframes.length > 0) {
      const frameImages: ChatImageContent[] = item.keyframes
        .map((f) => ({
          type: "image" as const,
          data: resolveBase64(f),
          mimeType: f.mimeType,
        }))
        .filter((f) => f.data.length > 0);
      if (frameImages.length > 0) {
        const imgRes = await executeModalityRoute(
          {
            modality: "image",
            mimeType: frameImages[0]!.mimeType,
            images: frameImages,
            mediaRefs: item.mediaRefs,
            mediaHash: item.mediaHash,
            durationSec: item.durationSec,
            contextHint: item.contextHint,
          },
          opts,
        );
        outImages.push(...imgRes.images);
        if (imgRes.injectedText) notes.push(imgRes.injectedText);
        if (imgRes.digestText) digests.push(imgRes.digestText);
      }
    }

    if (item.audioTrack && (item.audioTrack.base64 || item.audioTrack.bytes)) {
      const audRes = await executeModalityRoute(
        {
          modality: "audio",
          mediaHash: item.audioTrack.mediaHash,
          mimeType: item.audioTrack.mimeType,
          bytes: item.audioTrack.bytes,
          base64: item.audioTrack.base64,
          durationSec: item.audioTrack.durationSec ?? item.durationSec,
          audioSource: "system_audio",
          contextHint: item.contextHint,
        },
        opts,
      );
      outAudios.push(...audRes.audios);
      if (audRes.injectedText) notes.push(audRes.injectedText);
      if (audRes.digestText) digests.push(audRes.digestText);
    }

    return {
      mode: "decompose",
      images: outImages,
      audios: outAudios,
      videos: [],
      ...(notes.length > 0 ? { injectedText: notes.join("\n") } : {}),
      ...(digests.length > 0 ? { digestText: digests.join("；") } : {}),
      shouldScheduleAsyncDigest: plan.shouldScheduleAsyncDigest,
    };
  }

  // --- Branch 3: sync_digest ---
  if (plan.mode === "sync_digest") {
    let summary: string | null = null;
    if (item.modality === "image" && opts.summaryHandlers?.summarizeImage) {
      if (effectiveImages.length > 0) {
        summary = await opts.summaryHandlers
          .summarizeImage({
            images: effectiveImages,
            contextHint: item.contextHint,
            durationSec: item.durationSec,
            signal: opts.signal,
          })
          .catch(() => null);
      }
    } else if (item.modality === "audio" && opts.summaryHandlers?.summarizeAudio) {
      const data = resolveBase64(item);
      if (data) {
        summary = await opts.summaryHandlers
          .summarizeAudio({
            audioBase64: data,
            mimeType: normalizeAudioMimeType(item.mimeType),
            durationSec: item.durationSec ?? 0,
            source: item.audioSource,
            mode: item.audioMode,
            trackLabel: item.trackLabel,
            userText: item.contextHint,
            signal: opts.signal,
          })
          .catch(() => null);
      }
    } else if (item.modality === "video" && opts.summaryHandlers?.summarizeVideo) {
      const data = resolveBase64(item);
      if (data) {
        summary = await opts.summaryHandlers
          .summarizeVideo({
            videoBase64: data,
            mimeType: normalizeVideoMimeType(item.mimeType),
            durationSec: item.durationSec,
            contextHint: item.contextHint,
            signal: opts.signal,
          })
          .catch(() => null);
      }
    }

    if (summary && summary.trim()) {
      const cleanSummary = summary.trim();
      const tplKey =
        item.modality === "image"
          ? "sync_digest_image"
          : item.modality === "audio"
            ? "sync_digest_audio"
            : "sync_digest_video";
      return {
        mode: "sync_digest",
        images: [],
        audios: [],
        videos: [],
        digestText: cleanSummary,
        injectedText: renderMultimodalTemplate(tplKey, { digest: cleanSummary }, opts.promptsDir),
        shouldScheduleAsyncDigest: false,
      };
    }
  }

  // --- Branch 4: text_fallback ---
  if (item.existingTranscript?.trim()) {
    return {
      mode: "text_fallback",
      images: [],
      audios: [],
      videos: [],
      injectedText: item.existingTranscript.trim(),
      shouldScheduleAsyncDigest: plan.shouldScheduleAsyncDigest,
    };
  }

  if (item.modality === "image") {
    const refs =
      item.mediaRefs && item.mediaRefs.length > 0
        ? item.mediaRefs.join(", ")
        : formatMediaRef(item.mediaHash);
    return {
      mode: "text_fallback",
      images: [],
      audios: [],
      videos: [],
      injectedText: renderMultimodalTemplate("fallback_image", { refs }, opts.promptsDir),
      shouldScheduleAsyncDigest: plan.shouldScheduleAsyncDigest,
    };
  }

  if (item.modality === "audio") {
    const ref = formatMediaRef(item.mediaHash);
    return {
      mode: "text_fallback",
      images: [],
      audios: [],
      videos: [],
      injectedText: renderMultimodalTemplate("fallback_audio", { ref }, opts.promptsDir),
      shouldScheduleAsyncDigest: plan.shouldScheduleAsyncDigest,
    };
  }

  const ref = formatMediaRef(item.mediaHash);
  return {
    mode: "text_fallback",
    images: [],
    audios: [],
    videos: [],
    injectedText: renderMultimodalTemplate("fallback_video", { ref }, opts.promptsDir),
    shouldScheduleAsyncDigest: plan.shouldScheduleAsyncDigest,
  };
}
