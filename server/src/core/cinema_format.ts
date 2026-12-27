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

/** 归一化角色/演员/剧名用于宽松去重与比对 */
export function normalizeCinemaNameKey(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s·‧・•\-_.()（）'"`~!@#$%^&*+=<>?,，。、;；:：/\\|[\]{}\u200b-\u200d\ufeff]+/g, "")
    .trim();
}

/**
 * 清洗喂给剧情摘要模型的角色名单：
 * - 历史导入或手填备注可能把演员真名放进 `（又称：演员名）` 便于认人，但剧情摘要绝不能把演员真名写成角色名；
 * - 若提供了已知 `castNames`，自动从 `（又称：...）` / `（别称：...）` 中剔除命中的演员真名（括号清空则移除整个括号）。
 */
export function sanitizeCharactersForPlotDigest(
  verifiedCharacters?: string[],
  castNames?: string[],
): string[] {
  if (!Array.isArray(verifiedCharacters) || verifiedCharacters.length === 0) return [];
  const castSet = new Set(
    (Array.isArray(castNames) ? castNames : [])
      .map((n) => normalizeCinemaNameKey(String(n ?? "")))
      .filter((k) => k.length > 0),
  );
  if (castSet.size === 0) return verifiedCharacters.slice(0, 20);

  return verifiedCharacters.slice(0, 20).map((entry) =>
    entry.replace(/[（(]\s*(?:又称|别称)\s*[:：]\s*([^）)]+?)\s*[）)]/g, (_full, inner: string) => {
      const kept = inner
        .split(/[、,，/]+/)
        .map((part) => part.trim())
        .filter((part) => {
          if (!part) return false;
          return !castSet.has(normalizeCinemaNameKey(part));
        });
      return kept.length > 0 ? `（又称：${kept.join("、")}）` : "";
    }),
  );
}
