import type { MediaStore } from "../core/media.ts";
import type { AudioDigestClient } from "../llm/audio_digest.ts";
import { normalizeAudioMimeType } from "../llm/client.ts";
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
  /** 动态判断当前主对话模型是否支持直接聆听音频原声 */
  supportsAudioInput?: () => boolean;
  /** 可选：主模型不支持直听音频时，按需走音频理解通道重听并返回客观描述 */
  audioDigestClient?: AudioDigestClient;
}

/**
 * 注册 Tier 3 只读媒体复看/重听工具 `view_media`：
 * - 配合附件摘要（digest）使用：历史对话中仅保留 media:<hash> 与文字摘要，
 *   当 Psyber 需要核对原图细节或重听历史音频时按需调用本工具；
 * - 返回的临时图片/音频块仅在当轮多步工具循环内送给模型，跨轮不落盘 base64、不污染后续 Prompt Cache。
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
      "按 media:<hash> 媒体引用重新查看历史对话中的原图细节或重听历史音频（仅在当轮临时载入，下一轮自动回收不占长期上下文）。",
    tags: [
      "media",
      "image",
      "photo",
      "picture",
      "audio",
      "voice",
      "sound",
      "music",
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
      if (asset.mimeType.startsWith("image/")) {
        return {
          ok: true,
          output: `已载入原图 media:${check.hash}（${asset.mimeType}，仅本轮可见，下轮将自动回收）。`,
          images: [
            {
              type: "image",
              data: asset.base64,
              mimeType: asset.mimeType,
            },
          ],
        };
      }
      if (asset.mimeType.startsWith("audio/")) {
        const normMime = normalizeAudioMimeType(asset.mimeType);
        if (deps.supportsAudioInput?.()) {
          return {
            ok: true,
            output: `已载入音频原声 media:${check.hash}（${normMime}，仅本轮可聆听，下轮将自动回收）。`,
            audios: [
              {
                type: "audio",
                data: asset.base64,
                mimeType: normMime,
              },
            ],
          };
        }
        const digestClient = deps.audioDigestClient;
        const canDigestAudio = Boolean(
          digestClient && (digestClient.canSummarize ? digestClient.canSummarize() : true),
        );
        if (digestClient && canDigestAudio) {
          const assetMeta = media.get(check.hash);
          const isMusicListen = assetMeta?.origin === "music_listen";
          const summary = await digestClient
            .summarizeAudio({
              audioBase64: asset.base64,
              mimeType: normMime,
              durationSec: 0,
              source: isMusicListen ? "music_track" : "system_audio",
              mode: isMusicListen ? "music_full" : "clip",
              signal: ctx.signal,
            })
            .catch(() => null);
          if (summary) {
            return {
              ok: true,
              output: `当前主对话模型暂不支持直接聆听音频原声，已通过音频理解通道重听 media:${check.hash}：${summary}`,
            };
          }
          return {
            ok: false,
            output: `当前主对话模型暂不支持直接聆听音频，且音频理解通道暂未能解析 media:${check.hash}，请参考历史摘要或稍后重试。`,
          };
        }
        return {
          ok: false,
          output: `媒体文件 media:${check.hash} 是音频（${normMime}），当前主对话模型与摘要槽位均未启用音频输入，暂无法重听原声。`,
        };
      }
      return {
        ok: false,
        output: `媒体文件 media:${check.hash} 的类型为 ${asset.mimeType}，view_media 仅支持查看图片或重听音频。`,
      };
    },
  });
}
