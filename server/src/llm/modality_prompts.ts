import fs from "node:fs";
import path from "node:path";

import { renderPromptVariables, stripFrontmatter } from "../core/prompts.ts";

const DEFAULT_PROMPTS_DIR = path.resolve(import.meta.dir, "../../../prompts");

export interface MultimodalRoutingTemplates {
  direct_audio_ref: string;
  direct_video_ref: string;
  sync_digest_image: string;
  sync_digest_audio: string;
  sync_digest_video: string;
  fallback_image: string;
  fallback_audio: string;
  fallback_video: string;
  stripped_audio_user: string;
  stripped_audio_tool: string;
  stripped_video_user: string;
  stripped_video_tool: string;
}

const FALLBACK_TEMPLATES: MultimodalRoutingTemplates = {
  direct_audio_ref: "[附带了音频原声，可直接聆听：{{ref}}]",
  direct_video_ref: "[附带了视频原片，可直接观看：{{ref}}]",
  sync_digest_image: "[图片理解转述（当前主模型未直看原图，以下为摘要通道客观描述）：{{digest}}]",
  sync_digest_audio: "[音频理解转述（当前主模型未直听原声，以下为摘要通道客观描述）：{{digest}}]",
  sync_digest_video: "[视频理解转述（当前主模型未直看原片，以下为摘要通道客观描述）：{{digest}}]",
  fallback_image: "[附带了图片（{{refs}}），当前主模型与摘要通道均未启用图片输入，暂无法查看画面]",
  fallback_audio: "[附带了音频（{{ref}}），当前主模型与摘要通道均未启用音频输入，暂无法聆听原声]",
  fallback_video: "[附带了视频（{{ref}}），当前主模型与摘要通道均未启用视频或画面输入，暂无法查看内容]",
  stripped_audio_user: "[附带了音频原声，但当前模型暂不支持直听]",
  stripped_audio_tool: "音频原声已省略（当前模型暂不支持直听）",
  stripped_video_user: "[附带了视频原片，但当前模型暂不支持直看]",
  stripped_video_tool: "视频原片已省略（当前模型暂不支持直看）",
};

/**
 * 读时现读（不缓存）加载根目录 `prompts/_multimodal-routing.md` 中的多模态注入模板。
 * 文件缺失或节缺失时安全回落至内置同等文案。
 */
export function loadMultimodalRoutingTemplates(
  promptsDir = DEFAULT_PROMPTS_DIR,
): MultimodalRoutingTemplates {
  try {
    const filePath = path.join(promptsDir, "_multimodal-routing.md");
    const raw = fs.readFileSync(filePath, "utf8");
    const body = stripFrontmatter(raw);
    const parsed: Partial<Record<keyof MultimodalRoutingTemplates, string>> = {};
    const sections = body.split(/^##\s+/m);
    for (const sec of sections) {
      const trimmed = sec.trim();
      if (!trimmed) continue;
      const nl = trimmed.indexOf("\n");
      if (nl <= 0) continue;
      const key = trimmed.slice(0, nl).trim() as keyof MultimodalRoutingTemplates;
      const value = trimmed.slice(nl + 1).trim();
      if (key in FALLBACK_TEMPLATES && value) {
        parsed[key] = value;
      }
    }
    return {
      ...FALLBACK_TEMPLATES,
      ...parsed,
    };
  } catch {
    return { ...FALLBACK_TEMPLATES };
  }
}

export function renderMultimodalTemplate(
  key: keyof MultimodalRoutingTemplates,
  vars: Record<string, string> = {},
  promptsDir?: string,
): string {
  const templates = loadMultimodalRoutingTemplates(promptsDir);
  return renderPromptVariables(templates[key], vars);
}
