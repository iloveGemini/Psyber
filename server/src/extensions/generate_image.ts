import type { Clock } from "../core/clock.ts";
import type { MediaStore } from "../core/media.ts";
import {
  IMAGE_GEN_ASPECT_RATIOS,
  IMAGE_GEN_BACKGROUNDS,
  IMAGE_GEN_SIZES,
  type ImageGenAspectRatio,
  type ImageGenBackground,
  type ImageGenClient,
  type ImageGenReferenceImage,
  type ImageGenSize,
} from "../llm/image_gen.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import { parseMediaIdHash } from "./view_media.ts";

const MAX_REFERENCE_IMAGES = 4;
const VALID_ASPECT_RATIOS = new Set<string>(IMAGE_GEN_ASPECT_RATIOS);
const VALID_IMAGE_SIZES = new Set<string>(IMAGE_GEN_SIZES);
const VALID_BACKGROUNDS = new Set<string>(IMAGE_GEN_BACKGROUNDS);

export interface RegisterGenerateImageToolDeps {
  media: MediaStore;
  clock: Clock;
  imageGen: ImageGenClient;
}

/**
 * 注册 Tier 3 自主生图工具 `generate_image`：
 * - 生成结果持久化存入 MediaStore（origin = "creative"，按 chatMediaTtlDays 自动清理，被引用或设为头像时受 GC Roots / pinned 保护）；
 * - 始终返回 `media:<hash>` 与访问地址，由 Psyber 自主决定是否在回复中写 `[image:media:<hash>]` 发出，
 *   或留作笔记插图、绘本分镜、更换头像（customize）等创作素材；
 * - 默认（preview !== false）附带本轮临时视觉预览（ToolResult.images，跨轮自动回收，零 Prompt Cache 污染）。
 */
export function registerGenerateImageTool(
  registry: ToolRegistry,
  deps: RegisterGenerateImageToolDeps,
): void {
  const { media, clock, imageGen } = deps;

  registry.register({
    name: "generate_image",
    tier: 3,
    security: "auto",
    description:
      "调用生图模型创作或编辑图片，落盘返回 media:<hash>（回复写 [image:media:<hash>] 可直接发图，也可作素材/换头像）。支持 referenceMediaIds 传已有图做参考编辑。",
    tags: [
      "media",
      "image",
      "draw",
      "paint",
      "create",
      "banana",
      "picture",
      "art",
      "画画",
      "生图",
      "作图",
      "插画",
      "绘本",
      "修图",
    ],
    parameters: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "画面或编辑指令（主体、风格、构图与光线）",
        },
        aspectRatio: {
          type: "string",
          enum: [...IMAGE_GEN_ASPECT_RATIOS],
          description: "可选画幅比例",
        },
        imageSize: {
          type: "string",
          enum: [...IMAGE_GEN_SIZES],
          description: "分辨率：1K（默认）/2K/4K",
        },
        background: {
          type: "string",
          enum: [...IMAGE_GEN_BACKGROUNDS],
          description: "背景：AUTO/OPAQUE/TRANSPARENT",
        },
        referenceMediaIds: {
          type: "array",
          items: { type: "string" },
          maxItems: MAX_REFERENCE_IMAGES,
          description: "可选参考图 media:<hash>（最多 4 张）",
        },
        preview: {
          type: "boolean",
          description: "是否本轮附带临时预览（默认 true）",
        },
      },
      required: ["prompt"],
    },
    guard: async (args) => {
      if (typeof args.prompt !== "string" || !args.prompt.trim()) {
        return { ok: false, reason: "prompt 不能为空，请描述想要生成的画面。" };
      }
      if (args.prompt.trim().length > 4000) {
        return { ok: false, reason: "prompt 过长（上限 4000 字符），请精简描述。" };
      }
      if (args.aspectRatio !== undefined) {
        if (typeof args.aspectRatio !== "string" || !VALID_ASPECT_RATIOS.has(args.aspectRatio)) {
          return {
            ok: false,
            reason: `不支持的 aspectRatio：${String(args.aspectRatio)}`,
          };
        }
      }
      if (args.imageSize !== undefined) {
        if (typeof args.imageSize !== "string" || !VALID_IMAGE_SIZES.has(args.imageSize)) {
          return {
            ok: false,
            reason: `不支持的 imageSize：${String(args.imageSize)}（支持 1K / 2K / 4K）`,
          };
        }
      }
      if (args.background !== undefined) {
        if (typeof args.background !== "string" || !VALID_BACKGROUNDS.has(args.background)) {
          return {
            ok: false,
            reason: `不支持的 background：${String(args.background)}（支持 AUTO / OPAQUE / TRANSPARENT）`,
          };
        }
      }
      if (args.preview !== undefined && typeof args.preview !== "boolean") {
        return { ok: false, reason: "preview 必须是布尔值（true 或 false）。" };
      }
      if (args.referenceMediaIds !== undefined) {
        if (!Array.isArray(args.referenceMediaIds)) {
          return { ok: false, reason: "referenceMediaIds 必须是字符串数组。" };
        }
        if (args.referenceMediaIds.length > MAX_REFERENCE_IMAGES) {
          return {
            ok: false,
            reason: `referenceMediaIds 最多传入 ${MAX_REFERENCE_IMAGES} 张参考图。`,
          };
        }
        for (const rawId of args.referenceMediaIds) {
          const check = parseMediaIdHash(rawId);
          if (!check.ok) return check;
        }
      }
      return { ok: true };
    },
    execute: async (args, ctx) => {
      const prompt = String(args.prompt).trim();
      const aspectRatio =
        typeof args.aspectRatio === "string"
          ? (args.aspectRatio as ImageGenAspectRatio)
          : undefined;
      const imageSize =
        typeof args.imageSize === "string" ? (args.imageSize as ImageGenSize) : undefined;
      const background =
        typeof args.background === "string"
          ? (args.background as ImageGenBackground)
          : undefined;
      const wantPreview = args.preview !== false;

      const referenceImages: ImageGenReferenceImage[] = [];
      if (Array.isArray(args.referenceMediaIds) && args.referenceMediaIds.length > 0) {
        for (const rawId of args.referenceMediaIds) {
          const parsed = parseMediaIdHash(rawId);
          if (!parsed.ok) {
            return { ok: false, output: parsed.reason };
          }
          const asset = await media.readForLlm(parsed.hash);
          if (!asset) {
            return { ok: false, output: `参考图不存在：media:${parsed.hash}` };
          }
          if (asset.expired) {
            return { ok: false, output: `参考图已过期清理：media:${parsed.hash}` };
          }
          if (!asset.mimeType.startsWith("image/")) {
            return {
              ok: false,
              output: `参考媒体 media:${parsed.hash} 不是图片（类型：${asset.mimeType}）。`,
            };
          }
          referenceImages.push({
            mimeType: asset.mimeType,
            base64: asset.base64,
          });
        }
      }

      let genRes;
      try {
        genRes = await imageGen.generate({
          purpose: "image_gen",
          prompt,
          aspectRatio,
          imageSize,
          background,
          ...(referenceImages.length > 0 ? { referenceImages } : {}),
          signal: ctx.signal,
          trace: { turnId: ctx.turnId, sessionId: ctx.sessionId },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          output: `生成图片失败：${msg}`,
        };
      }

      const savedAssets = [];
      const previewImages: Array<{ type: "image"; data: string; mimeType: string }> = [];

      try {
        for (const img of genRes.images) {
          const saved = await media.save({
            bytes: img.bytes,
            mimeType: img.mimeType,
            origin: "creative",
            nowMs: clock.now(),
          });
          savedAssets.push(saved);

          if (wantPreview) {
            const llmAsset = await media.readForLlm(saved.hash);
            if (llmAsset && !llmAsset.expired && llmAsset.mimeType.startsWith("image/")) {
              previewImages.push({
                type: "image",
                data: llmAsset.base64,
                mimeType: llmAsset.mimeType,
              });
            }
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          output: `保存生成图片失败：${msg}`,
        };
      }

      const lines: string[] = [
        `已生成 ${savedAssets.length} 张图片（模型：${genRes.modelId}）：`,
      ];
      for (const item of savedAssets) {
        const sizeKb = Math.max(1, Math.round(item.sizeBytes / 1024));
        lines.push(`- media:${item.hash}（${item.mimeType}，约 ${sizeKb} KB，URL: ${item.url}）`);
      }
      if (genRes.text) {
        lines.push(`模型附言：${genRes.text.slice(0, 300)}`);
      }
      lines.push(
        "用法提示：如需在回复中直接把图发给对方看，在正文合适的位置写 [image:media:<hash>]；若仅作创作素材（笔记/绘本/换头像等），保留 media:<hash> 即可，无需强行发出。",
      );
      if (wantPreview && previewImages.length > 0) {
        lines.push("（已附带本轮临时预览图供你检查效果，下一轮将自动回收不占长期上下文。）");
      }

      return {
        ok: true,
        output: lines.join("\n"),
        ...(previewImages.length > 0 ? { images: previewImages } : {}),
        data: {
          modelId: genRes.modelId,
          images: savedAssets.map((a) => ({
            mediaId: `media:${a.hash}`,
            hash: a.hash,
            url: a.url,
            mimeType: a.mimeType,
            sizeBytes: a.sizeBytes,
          })),
        },
      };
    },
  });
}
