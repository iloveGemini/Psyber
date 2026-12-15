import { redactSecrets } from "./redact.ts";

/**
 * 统一渲染落库的 `cinema_relay` 事件（供 DirectEngine 历史回放、tidy 话单与 chat_history 共用）：
 * - 已走 digest 摘要时输出紧凑单行 `[伴看前情 · 《剧名》 15:00 · 剧情摘要：...]`；
 * - 未配置 digest 或摘要失败降级存原台词时输出 `[伴看前情 · 《剧名》 15:00]\n...`。
 */
export function formatCinemaRelayContent(
  content: string,
  metadata?: Record<string, unknown> | null,
): string {
  const safeContent = redactSecrets(content).text.trim();
  const meta = metadata && typeof metadata === "object" ? metadata : null;
  const dramaName =
    meta && typeof meta.dramaName === "string" && meta.dramaName.trim()
      ? meta.dramaName.trim()
      : meta && typeof meta.title === "string" && meta.title.trim()
        ? meta.title.trim()
        : "";
  const episodeTitle =
    meta && typeof meta.episodeTitle === "string" && meta.episodeTitle.trim()
      ? meta.episodeTitle.trim()
      : "";
  const rawProgress =
    meta && typeof meta.progress === "string" && meta.progress.trim()
      ? meta.progress.split("/")[0]?.trim() ?? ""
      : "";
  const digest =
    meta && typeof meta.cinemaDigest === "string" && meta.cinemaDigest.trim()
      ? redactSecrets(meta.cinemaDigest.trim()).text
      : meta?.summarized === true
        ? safeContent
        : "";

  const labelBits: string[] = [];
  if (dramaName) {
    labelBits.push(`《${dramaName}》`);
  } else if (episodeTitle) {
    labelBits.push(episodeTitle);
  }
  if (rawProgress) {
    labelBits.push(rawProgress);
  }
  const head = labelBits.length > 0 ? `伴看前情 · ${labelBits.join(" ")}` : "伴看前情";

  if (digest) {
    return `[${head} · 剧情摘要：${digest}]`;
  }
  if (!safeContent) return "";
  return `[${head}]\n${safeContent}`;
}
