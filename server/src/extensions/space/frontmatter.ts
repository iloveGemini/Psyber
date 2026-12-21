import path from "node:path";
import type {
  CapsuleState,
  ChecklistSummary,
  SpaceActor,
  SpaceFrontmatter,
  SpaceNoteKind,
} from "./types.ts";

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const CHECKBOX_LINE_RE = /^\s*[-*]\s+\[([ xX])\]\s+/;

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    if (trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function quoteYamlScalar(value: string): string {
  const clean = value.replace(/\r?\n/g, " ").trim();
  if (/^[a-zA-Z0-9._:/+-]+$/.test(clean) && !/^(true|false|null|~)$/i.test(clean)) {
    return clean;
  }
  return JSON.stringify(clean);
}

/**
 * 宽容解析书桌/抽屉 Markdown 的极薄 YAML Frontmatter：
 * 绝不因外部手改或无 Frontmatter 的普通 .md 报错。
 */
export function parseSpaceMarkdown(raw: string): {
  frontmatter: SpaceFrontmatter;
  body: string;
} {
  const match = FRONTMATTER_RE.exec(raw);
  if (!match) {
    return { frontmatter: {}, body: raw };
  }
  const yamlText = match[1] ?? "";
  const body = raw.slice(match[0].length);
  const fm: SpaceFrontmatter = {};
  const lines = yamlText.split(/\r?\n/);

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i += 1;
      continue;
    }
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) {
      i += 1;
      continue;
    }
    const key = line.slice(0, colonIdx).trim();
    const rest = line.slice(colonIdx + 1).trim();

    if (key === "images" || key === "contributors") {
      const list: string[] = [];
      if (rest.startsWith("[") && rest.endsWith("]")) {
        const inner = rest.slice(1, -1).trim();
        if (inner) {
          for (const part of inner.split(",")) {
            const val = unquoteYamlScalar(part);
            if (val) list.push(val);
          }
        }
        i += 1;
      } else {
        i += 1;
        while (i < lines.length) {
          const itemLine = lines[i] ?? "";
          const itemMatch = /^\s*-\s+(.+)$/.exec(itemLine);
          if (!itemMatch) break;
          const val = unquoteYamlScalar(itemMatch[1] ?? "");
          if (val) list.push(val);
          i += 1;
        }
      }
      if (key === "images" && list.length > 0) {
        fm.images = list;
      } else if (key === "contributors") {
        const actors = Array.from(
          new Set(list.filter((x): x is SpaceActor => x === "user" || x === "resident")),
        );
        if (actors.length > 0) fm.contributors = actors;
      }
      continue;
    }

    const val = unquoteYamlScalar(rest);
    switch (key) {
      case "title":
        if (val) fm.title = val;
        break;
      case "kind":
        if (val === "note" || val === "checklist") fm.kind = val;
        break;
      case "author":
        if (val === "user" || val === "resident") fm.author = val;
        break;
      case "pinned":
        fm.pinned = val.toLowerCase() === "true";
        break;
      case "visible_title":
        fm.visible_title = val.toLowerCase() === "true";
        break;
      case "hidden":
        fm.hidden = val.toLowerCase() === "true";
        break;
      case "unlock_at":
        if (val) fm.unlock_at = val;
        break;
      case "unsealed_at":
        if (val) fm.unsealed_at = val;
        break;
      case "created":
        if (val) fm.created = val;
        break;
      case "updated":
        if (val) fm.updated = val;
        break;
      default:
        break;
    }
    i += 1;
  }

  return { frontmatter: fm, body };
}

export function serializeSpaceMarkdown(
  frontmatter: SpaceFrontmatter,
  body: string,
): string {
  const lines: string[] = ["---"];
  if (frontmatter.title !== undefined && frontmatter.title.trim()) {
    lines.push(`title: ${quoteYamlScalar(frontmatter.title)}`);
  }
  if (frontmatter.kind) {
    lines.push(`kind: ${frontmatter.kind}`);
  }
  if (frontmatter.author) {
    lines.push(`author: ${frontmatter.author}`);
  }
  if (frontmatter.contributors && frontmatter.contributors.length > 0) {
    const uniq = Array.from(
      new Set(
        frontmatter.contributors.filter(
          (x): x is SpaceActor => x === "user" || x === "resident",
        ),
      ),
    );
    if (uniq.length > 0) {
      lines.push("contributors:");
      for (const actor of uniq) {
        lines.push(`  - ${actor}`);
      }
    }
  }
  if (frontmatter.pinned !== undefined) {
    lines.push(`pinned: ${frontmatter.pinned ? "true" : "false"}`);
  }
  if (frontmatter.visible_title !== undefined) {
    lines.push(`visible_title: ${frontmatter.visible_title ? "true" : "false"}`);
  }
  if (frontmatter.hidden !== undefined) {
    lines.push(`hidden: ${frontmatter.hidden ? "true" : "false"}`);
  }
  if (frontmatter.images && frontmatter.images.length > 0) {
    lines.push("images:");
    for (const img of frontmatter.images) {
      if (img.trim()) lines.push(`  - ${quoteYamlScalar(img)}`);
    }
  }
  if (frontmatter.unlock_at && frontmatter.unlock_at.trim()) {
    lines.push(`unlock_at: ${quoteYamlScalar(frontmatter.unlock_at)}`);
  }
  if (frontmatter.unsealed_at && frontmatter.unsealed_at.trim()) {
    lines.push(`unsealed_at: ${quoteYamlScalar(frontmatter.unsealed_at)}`);
  }
  if (frontmatter.created && frontmatter.created.trim()) {
    lines.push(`created: ${quoteYamlScalar(frontmatter.created)}`);
  }
  if (frontmatter.updated && frontmatter.updated.trim()) {
    lines.push(`updated: ${quoteYamlScalar(frontmatter.updated)}`);
  }
  lines.push("---");
  const normalizedBody = body.replace(/^\r?\n/, "");
  return `${lines.join("\n")}\n${normalizedBody}${normalizedBody.endsWith("\n") || !normalizedBody ? "" : "\n"}`;
}

export function deriveMarkdownTitle(
  fm: SpaceFrontmatter,
  body: string,
  fallbackFilename: string,
): string {
  if (fm.title && fm.title.trim()) {
    return fm.title.trim().slice(0, 100);
  }
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const h1 = /^#\s+(.+)$/.exec(trimmed);
    if (h1 && h1[1]?.trim()) {
      return h1[1].trim().slice(0, 100);
    }
    break;
  }
  const base = path.basename(fallbackFilename, path.extname(fallbackFilename));
  const stripped = base.replace(/^\d{4}-\d{2}-\d{2}[-_]?/, "").trim();
  return (stripped || base || "未命名便签").slice(0, 100);
}

export function parseChecklistSummary(body: string): ChecklistSummary | undefined {
  let done = 0;
  let total = 0;
  for (const line of body.split(/\r?\n/)) {
    const m = CHECKBOX_LINE_RE.exec(line);
    if (!m) continue;
    total += 1;
    if (m[1] === "x" || m[1] === "X") {
      done += 1;
    }
  }
  return total > 0 ? { done, total } : undefined;
}

export function inferNoteKind(
  fm: SpaceFrontmatter,
  checklistSummary?: ChecklistSummary,
): SpaceNoteKind {
  if (fm.kind === "checklist" || fm.kind === "note") return fm.kind;
  return checklistSummary && checklistSummary.total > 0 ? "checklist" : "note";
}

export function inferAuthor(
  fm: SpaceFrontmatter,
  defaultAuthor: SpaceActor,
): SpaceActor {
  if (fm.author === "user" || fm.author === "resident") return fm.author;
  return defaultAuthor;
}

export function inferContributors(
  fm: SpaceFrontmatter,
  author: SpaceActor,
): SpaceActor[] {
  const out = new Set<SpaceActor>([author]);
  if (Array.isArray(fm.contributors)) {
    for (const c of fm.contributors) {
      if (c === "user" || c === "resident") out.add(c);
    }
  }
  return Array.from(out);
}

export function mergeContributor(
  existing: readonly SpaceActor[],
  actor: SpaceActor,
): SpaceActor[] {
  const out = new Set<SpaceActor>(existing);
  out.add(actor);
  return Array.from(out);
}

/** 仅允许“自己单独所有且对方未参与编辑”的书桌文件收回各自私密抽屉 */
export function canActorMoveToDrawer(
  author: SpaceActor,
  contributors: readonly SpaceActor[],
  actor: SpaceActor,
): boolean {
  if (author !== actor) return false;
  return contributors.every((c) => c === actor);
}

/**
 * 当 Psyber 通过 fs_write / fs_edit 改动共享书桌 Markdown 文件时：
 * - 保留已有用户/共创文件的 author 与 contributors 归属；
 * - 若调用方显式传入 pinned / kind（如粘一张书桌置顶便利贴），自动补全或合并极薄 YAML Frontmatter。
 */
export function prepareResidentDeskMarkdownWrite(
  previousRaw: string | null,
  nextRaw: string,
  opts?: {
    pinned?: boolean;
    kind?: SpaceNoteKind;
    nowIso?: string;
  },
): { content: string; pinned: boolean } {
  const { frontmatter: nextFm, body: nextBody } = parseSpaceMarkdown(nextRaw);
  const hasExplicitOverrides = opts?.pinned !== undefined || opts?.kind !== undefined;

  if (!previousRaw && !hasExplicitOverrides) {
    return { content: nextRaw, pinned: nextFm.pinned === true };
  }

  let prevFm: SpaceFrontmatter | null = null;
  let touchesUserOwnership = false;
  let prevAuthor: SpaceActor = "resident";
  let prevContributors: SpaceActor[] = ["resident"];
  if (previousRaw) {
    prevFm = parseSpaceMarkdown(previousRaw).frontmatter;
    prevAuthor = inferAuthor(prevFm, "resident");
    prevContributors = inferContributors(prevFm, prevAuthor);
    touchesUserOwnership = prevAuthor === "user" || prevContributors.includes("user");
  }

  if (!touchesUserOwnership && !hasExplicitOverrides) {
    return { content: nextRaw, pinned: nextFm.pinned === true };
  }

  const mergedContributors = touchesUserOwnership
    ? mergeContributor(
        mergeContributor(prevContributors, nextFm.author ?? prevAuthor),
        "resident",
      )
    : inferContributors(nextFm, "resident");
  const effectivePinned =
    opts?.pinned !== undefined
      ? opts.pinned
      : nextFm.pinned !== undefined
        ? nextFm.pinned
        : prevFm?.pinned;
  const effectiveKind =
    opts?.kind !== undefined
      ? opts.kind
      : nextFm.kind ?? prevFm?.kind;

  const mergedFm: SpaceFrontmatter = {
    ...(prevFm ?? {}),
    ...nextFm,
    author: touchesUserOwnership ? prevAuthor : (nextFm.author ?? "resident"),
    contributors: mergedContributors,
    ...(effectiveKind ? { kind: effectiveKind } : {}),
    ...(effectivePinned !== undefined ? { pinned: effectivePinned } : {}),
    ...(opts?.nowIso && !prevFm?.created && !nextFm.created ? { created: opts.nowIso } : {}),
    ...(opts?.nowIso ? { updated: opts.nowIso } : {}),
  };
  return {
    content: serializeSpaceMarkdown(mergedFm, nextBody),
    pinned: mergedFm.pinned === true,
  };
}

/**
 * 保留向后兼容导出：仅保留既有用户/共创归属。
 */
export function preserveDeskCoauthorshipForResidentWrite(
  previousRaw: string | null,
  nextRaw: string,
): string {
  return prepareResidentDeskMarkdownWrite(previousRaw, nextRaw).content;
}

const INLINE_MD_MEDIA_RE = /!\[([^\]]*)\]\((?:media:|\/api\/v1\/media\/)[a-f0-9]{64}\)/gi;
const INLINE_TAG_MEDIA_RE = /\[image:media:[a-f0-9]{64}(?:\|([^\]]+))?\]/gi;

export function buildExcerpt(body: string, maxChars = 140): string {
  const cleaned = body
    .replace(INLINE_MD_MEDIA_RE, (_m, alt?: string) => {
      const label = (alt ?? "").trim();
      return label ? `[图：${label}]` : "[插画]";
    })
    .replace(INLINE_TAG_MEDIA_RE, (_m, alt?: string) => {
      const label = (alt ?? "").trim();
      return label ? `[图：${label}]` : "[插画]";
    })
    .replace(/^#+\s+/gm, "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars)}…`;
}

export function parseTimestampMs(raw: string | undefined, fallbackMs: number): number {
  if (!raw) return fallbackMs;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * 解析时间胶囊 unlock_at：
 * - 纯日期 `YYYY-MM-DD` 按本机当日 00:00:00 解析（符合用户直觉，不因 UTC 偏移拖到早上 8 点）；
 * - 带时间的完整 ISO 字符串按标准时间戳解析；非法格式返回 null。
 */
export function parseUnlockAtMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const dateOnly = DATE_ONLY_RE.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const d = new Date(year, month - 1, day, 0, 0, 0, 0);
    if (
      d.getFullYear() !== year ||
      d.getMonth() !== month - 1 ||
      d.getDate() !== day
    ) {
      return null;
    }
    return d.getTime();
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function normalizeUnlockAtInput(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (parseUnlockAtMs(trimmed) === null) {
    throw new Error("时间胶囊解锁日期格式无效，请使用 YYYY-MM-DD 或合法 ISO 时间");
  }
  return trimmed;
}

export function computeCapsuleState(
  unlockAt: string | undefined,
  unsealedAt: string | undefined,
  nowMs: number,
): CapsuleState {
  const unlockMs = parseUnlockAtMs(unlockAt);
  if (unlockMs === null) return "none";
  if (unsealedAt && unsealedAt.trim()) return "unsealed";
  return nowMs < unlockMs ? "sealed" : "ready";
}

export function isCapsuleConcealed(state: CapsuleState): boolean {
  return state === "sealed" || state === "ready";
}
