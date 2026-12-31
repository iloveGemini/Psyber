import type { MediaStore } from "../core/media.ts";
import type { AudioDigestClient } from "../llm/audio_digest.ts";
import type { MediaModality, ResolvedModelCapabilities } from "../llm/capabilities.ts";
import { normalizeAudioMimeType, normalizeVideoMimeType } from "../llm/client.ts";
import type { MediaDigestClient } from "../llm/media_digest.ts";
import {
  executeModalityRoute,
  synthesizeLegacyCapabilities,
} from "../llm/modality_router.ts";
import type { ToolRegistry } from "../tools/registry.ts";

const HEX64_RE = /^[a-f0-9]{64}$/i;

export function parseMediaIdHash(raw: unknown): { ok: true; hash: string } | { ok: false; reason: string } {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, reason: "mediaId 不能为空，请提供形如 media:<64位哈希> 的媒体引用。" };
  }
  const trimmed = raw.trim();
  const stripped = trimmed.startsWith("media:") ? trimmed.slice("media:".length).trim() : trimmed;
  if (!HEX64_RE.test(stripped)) {
    return {
      ok: false,
      reason: `非法的 mediaId：${trimmed}（应为 media:<64位十六进制哈希> 或 64 位哈希）。`,
    };
  }
  return { ok: true, hash: stripped.toLowerCase() };
}

export interface RegisterViewMediaToolDeps {
  media: MediaStore;
  /** 动态读取当前主对话模型的三层能力视图（Spec 11） */
  getChatCapabilities?: () => ResolvedModelCapabilities | null;
  /** 动态读取前台同步代理解析槽位的能力视图（digest -> 显式 memory_task） */
  getSyncProxyCapabilities?: (modality: MediaModality) => ResolvedModelCapabilities | null;
  /** 动态读取原生视频内联直传软时长上限（秒，默认 90） */
  getMaxInlineVideoDurationSec?: () => number | undefined;
  /** 统一多模态摘要客户端（优先使用） */
  mediaDigestClient?: MediaDigestClient;
  /** 向下兼容：动态判断当前主对话模型是否支持直接聆听音频原声 */
  supportsAudioInput?: () => boolean;
  /** 向下兼容：主模型不支持直听音频时按需走音频理解通道 */
  audioDigestClient?: AudioDigestClient;
  promptsDir?: string;
}

/**
 * 注册 Tier 3 只读媒体复看/重听工具 `view_media`：
 * - 统一经由 Spec 11 `ModalityRouter` 裁决图片 / 音频 / 视频的直传、同步代理转述或降级；
 * - 返回的临时多模态块仅在当轮多步工具循环内送给模型，跨轮不落盘 base64、不污染后续 Prompt Cache。
 */
export function registerViewMediaTool(
  registry: ToolRegistry,
  deps: RegisterViewMediaToolDeps,
): void {
  const { media } = deps;

  registry.register({
    name: "view_media",
    tier: 3,
    security: "auto",
    description:
      "按 media:<hash> 媒体引用重新查看历史对话中的原图、视频片段或重听历史音频（仅在当轮临时载入，下一轮自动回收不占长期上下文）。",
    tags: [
      "media",
      "image",
      "photo",
      "picture",
      "audio",
      "voice",
      "sound",
      "music",
      "video",
      "view",
      "listen",
      "图片",
      "照片",
      "原图",
      "重看",
      "查看",
      "音频",
      "语音",
      "重听",
      "声音",
      "视频",
    ],
    parameters: {
      type: "object",
      properties: {
        mediaId: {
          type: "string",
          description: "历史消息中标注的媒体引用，如 media:<64位哈希> 或 64 位十六进制哈希",
        },
      },
      required: ["mediaId"],
    },
    guard: async (args) => {
      const check = parseMediaIdHash(args.mediaId);
      if (!check.ok) return check;
      return { ok: true };
    },
    execute: async (args, ctx) => {
      const check = parseMediaIdHash(args.mediaId);
      if (!check.ok) return { ok: false, output: check.reason };
      const asset = await media.readForLlm(check.hash);
      if (!asset) {
        return { ok: false, output: `找不到媒体文件 media:${check.hash}。` };
      }
      if (asset.expired) {
        return { ok: false, output: `媒体文件 media:${check.hash} 已过期清理，无法再查看或重听原件。` };
      }

      const modality: MediaModality | null = asset.mimeType.startsWith("image/")
        ? "image"
        : asset.mimeType.startsWith("audio/")
          ? "audio"
          : asset.mimeType.startsWith("video/")
            ? "video"
            : null;

      if (!modality) {
        return {
          ok: false,
          output: `媒体文件 media:${check.hash} 的类型为 ${asset.mimeType}，view_media 仅支持查看图片、视频或重听音频。`,
        };
      }

      const chatCaps =
        deps.getChatCapabilities?.() ??
        synthesizeLegacyCapabilities({
          supportsImage: true,
          supportsAudio: Boolean(deps.supportsAudioInput?.()),
          supportsVideo: false,
        });

      const audioDigest = deps.mediaDigestClient ?? deps.audioDigestClient;
      const canLegacyAudioDigest = Boolean(
        audioDigest && (audioDigest.canSummarize ? audioDigest.canSummarize() : true),
      );

      const syncProxyCaps =
        deps.getSyncProxyCapabilities?.(modality) ??
        (deps.mediaDigestClient
          ? deps.mediaDigestClient.getCapabilities(modality, "foreground")
          : modality === "audio" && canLegacyAudioDigest
            ? synthesizeLegacyCapabilities({ supportsAudio: true })
            : null);

      const assetMeta = media.get(check.hash);
      const isMusicListen = assetMeta?.origin === "music_listen";
      const normMime =
        modality === "audio"
          ? normalizeAudioMimeType(asset.mimeType)
          : modality === "video"
            ? normalizeVideoMimeType(asset.mimeType)
            : asset.mimeType;

      const resolution = await executeModalityRoute(
        {
          modality,
          mediaHash: check.hash,
          mimeType: normMime,
          base64: asset.base64,
          audioSource: isMusicListen ? "music_track" : "system_audio",
          audioMode: isMusicListen ? "music_full" : "clip",
        },
        {
          chatCapabilities: chatCaps,
          syncProxyCapabilities: syncProxyCaps,
          maxInlineVideoDurationSec: deps.getMaxInlineVideoDurationSec?.(),
          summaryHandlers: {
            summarizeImage: deps.mediaDigestClient
              ? (req) => deps.mediaDigestClient!.summarizeImage(req, "foreground")
              : undefined,
            summarizeAudio: audioDigest
              ? (req) => audioDigest.summarizeAudio(req)
              : undefined,
            summarizeVideo: deps.mediaDigestClient
              ? (req) => deps.mediaDigestClient!.summarizeVideo(req, "foreground")
              : undefined,
          },
          promptsDir: deps.promptsDir,
          signal: ctx.signal,
        },
      );

      if (resolution.mode === "direct") {
        if (modality === "image") {
          return {
            ok: true,
            output: `已载入原图 media:${check.hash}（${normMime}，仅本轮可见，下轮将自动回收）。`,
            images: resolution.images,
          };
        }
        if (modality === "audio") {
          return {
            ok: true,
            output: `已载入音频原声 media:${check.hash}（${normMime}，仅本轮可聆听，下轮将自动回收）。`,
            audios: resolution.audios,
          };
        }
        return {
          ok: true,
          output: `已载入视频原片 media:${check.hash}（${normMime}，仅本轮可观看，下轮将自动回收）。`,
          videos: resolution.videos,
        };
      }

      if (resolution.mode === "sync_digest" && resolution.digestText) {
        if (modality === "audio") {
          return {
            ok: true,
            output: `当前主对话模型暂不支持直接聆听音频原声，已通过音频理解通道重听 media:${check.hash}：${resolution.digestText}`,
          };
        }
        if (modality === "image") {
          return {
            ok: true,
            output: `${resolution.injectedText ?? resolution.digestText}\n[图片引用: media:${check.hash}]`,
          };
        }
        return {
          ok: true,
          output: `${resolution.injectedText ?? resolution.digestText}\n[视频引用: media:${check.hash}]`,
        };
      }

      // 降级：主模型与摘要槽位均不支持，或同步解析失败
      if (modality === "audio") {
        const hadSyncProxy = Boolean(syncProxyCaps && syncProxyCaps.audio.status === "supported");
        return {
          ok: false,
          output: hadSyncProxy
            ? `当前主对话模型暂不支持直接聆听音频，且音频理解通道暂未能解析 media:${check.hash}，请参考历史摘要或稍后重试。`
            : `媒体文件 media:${check.hash} 是音频（${normMime}），当前主对话模型与摘要槽位均未启用音频输入，暂无法重听原声。`,
        };
      }

      return {
        ok: false,
        output:
          resolution.injectedText ??
          `媒体文件 media:${check.hash}（${normMime}）当前主对话模型与摘要槽位均未启用对应模态输入，暂无法查看。`,
      };
    },
  });
}
