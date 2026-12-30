import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Database } from "bun:sqlite";
import YAML from "yaml";
import type { Clock } from "../core/clock.ts";
import { stripFrontmatter } from "../core/prompts.ts";
import {
  effectiveStatus,
  effectiveWarmth,
  isCardContentValid,
  isObsoleteStatus,
  parseCardMarkdown,
} from "./frontmatter.ts";
import {
  buildSafeFtsQuery,
  extractFtsTokens,
  isBaseFtsStopword,
  tokenizeForFts,
} from "../core/fts.ts";

export interface CardIndexRow {
  path: string;
  space: string;
  title: string;
  kind: string;
  status: string;
  warmth?: string;
  tags: string | null;
  when_to_recall: string | null;
  date_kind: string;
  expires_at: number | null;
  pinned?: number;
  access_count: number;
  last_accessed: number | null;
  content_hash: string;
  situation_triggers?: string | null;
  created_at: number;
  updated_at: number;
}

export interface FtsSearchHit {
  path: string;
  title: string;
  space: string;
  kind: string;
  status: string;
  warmth: string;
  rank: number;
  createdAt: number;
  updatedAt: number;
}

export interface ExtractedCardLink {
  targetRef: string;
  linkKind: "wiki" | "path";
}

export interface LinkedNeighbor {
  row: CardIndexRow;
  viaAnchorPath: string;
  viaAnchorTitle: string;
  direction: "out" | "in";
  /** 被多少个首跳锚点同时连到（多锚点共指优先级更高） */
  anchorHitCount: number;
}

/** 归一化双链短标题（NFKC + 去首尾空白 + 小写），用于与 card_index.title 精确匹配 */
export function normalizeWikiTitle(raw: string): string {
  return raw.normalize("NFKC").trim().toLowerCase();
}

/** 从 Markdown 正文中提取站内 `[[短标题]]` 双链与相对 `.md` 路径链接（忽略外链与 media/ 附件） */
export function extractMarkdownLinks(body: string, srcPath?: string): ExtractedCardLink[] {
  const seen = new Set<string>();
  const out: ExtractedCardLink[] = [];
  const add = (linkKind: "wiki" | "path", targetRef: string) => {
    if (!targetRef) return;
    if (linkKind === "path" && srcPath && targetRef === srcPath) return;
    const key = `${linkKind}:${targetRef}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ linkKind, targetRef });
  };

  // 1) [[短标题]] 或 [[短标题|展示别名]]
  const wikiRe = /\[\[([^\]\r\n|]+?)(?:\|[^\]\r\n]*)?\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = wikiRe.exec(body)) !== null) {
    const norm = normalizeWikiTitle(m[1]);
    if (norm) add("wiki", norm);
  }

  // 2) [文本](relative/path.md) 或 [文本](relative/path.md "title")
  const mdRe = /(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/g;
  while ((m = mdRe.exec(body)) !== null) {
    let raw = m[1].trim();
    if (
      !raw ||
      /^(?:https?:|mailto:|#)/i.test(raw) ||
      raw.startsWith("media/") ||
      raw.startsWith("/api/")
    ) {
      continue;
    }
    raw = raw.split("#")[0]?.split("?")[0]?.trim() ?? "";
    if (!raw.endsWith(".md")) continue;
    raw = raw.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!raw || raw.startsWith("/") || /^[a-zA-Z]:/.test(raw)) continue;
    const segs = raw.split("/").filter(Boolean);
    if (segs.length === 0 || segs.some((s) => s === "." || s === "..")) continue;
    add("path", segs.join("/"));
  }

  return out;
}

const RESERVED_SPACES = new Set([
  "core",
  "episodes",
  "gists",
  "reflections",
  "threads",
  "lessons",
  "favorite",
  "entities",
  "private",
  "self",
  "user",
]);
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ENTITY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const VALID_DECAYS = new Set(["none", "slow", "short"]);

/** 写前校验 REGISTRY.yaml（threads/entities 严格校验；lessons 宽松校验，仅防 YAML 写坏与非法 decay） */
export function validateRegistryYaml(
  relPath: "threads/REGISTRY.yaml" | "entities/REGISTRY.yaml" | "lessons/REGISTRY.yaml",
  content: string,
): { ok: true } | { ok: false; error: string } {
  let doc: unknown;
  try {
    doc = YAML.parse(content, { uniqueKeys: true });
  } catch (err) {
    return { ok: false, error: `YAML 语法错误: ${(err as Error).message}` };
  }

  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, error: `${relPath} 顶层必须是 YAML 映射对象` };
  }

  const obj = doc as Record<string, unknown>;
  if (relPath === "lessons/REGISTRY.yaml") {
    if (!obj.categories || typeof obj.categories !== "object" || Array.isArray(obj.categories)) {
      return { ok: false, error: "lessons/REGISTRY.yaml 缺少 categories 映射节点" };
    }
    for (const [key, val] of Object.entries(obj.categories as Record<string, unknown>)) {
      const segs = key.split("/");
      if (
        !key.trim() ||
        key !== key.trim() ||
        segs.length > 2 ||
        segs.some(
          (s) =>
            !s ||
            s !== s.trim() ||
            s === "." ||
            s === ".." ||
            s.startsWith(".") ||
            /[\r\n\t\\]/.test(s),
        )
      ) {
        return { ok: false, error: `非法经验分类目录名: "${key}"（支持 1~2 层非隐藏且无首尾空白的目录名）` };
      }
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        return { ok: false, error: `经验分类 "${key}" 必须为对象` };
      }
      const c = val as Record<string, unknown>;
      if (typeof c.title !== "string" || !c.title.trim()) {
        return { ok: false, error: `经验分类 "${key}" 缺少非空 title` };
      }
      if (c.decay !== undefined && (typeof c.decay !== "string" || !VALID_DECAYS.has(c.decay))) {
        return { ok: false, error: `经验分类 "${key}" 的 decay 若填写须为 none | slow | short` };
      }
      if (c.description !== undefined && typeof c.description !== "string") {
        return { ok: false, error: `经验分类 "${key}" 的 description 须为字符串` };
      }
    }
    return { ok: true };
  }

  if (relPath === "threads/REGISTRY.yaml") {
    if (!obj.spaces || typeof obj.spaces !== "object" || Array.isArray(obj.spaces)) {
      return { ok: false, error: "threads/REGISTRY.yaml 缺少 spaces 映射节点" };
    }
    for (const [slug, val] of Object.entries(obj.spaces as Record<string, unknown>)) {
      if (!SLUG_RE.test(slug) || RESERVED_SPACES.has(slug)) {
        return { ok: false, error: `非法活动空间 slug: "${slug}"` };
      }
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        return { ok: false, error: `空间 "${slug}" 必须为对象` };
      }
      const s = val as Record<string, unknown>;
      if (typeof s.title !== "string" || !s.title.trim()) {
        return { ok: false, error: `空间 "${slug}" 缺少非空 title` };
      }
      if (!Array.isArray(s.triggers) || s.triggers.length === 0 || s.triggers.some((t) => typeof t !== "string" || !t.trim())) {
        return { ok: false, error: `空间 "${slug}" 的 triggers 须为至少含 1 个非空字符串的数组` };
      }
      if (typeof s.decay !== "string" || !VALID_DECAYS.has(s.decay)) {
        return { ok: false, error: `空间 "${slug}" 的 decay 必须为 none | slow | short` };
      }
      if (typeof s.card_style !== "string" || !s.card_style.trim()) {
        return { ok: false, error: `空间 "${slug}" 缺少非空 card_style` };
      }
    }
    return { ok: true };
  }

  // entities/REGISTRY.yaml
  if (!obj.entities || typeof obj.entities !== "object" || Array.isArray(obj.entities)) {
    return { ok: false, error: "entities/REGISTRY.yaml 缺少 entities 映射节点" };
  }
  const seenNames = new Map<string, string>();
  for (const [id, val] of Object.entries(obj.entities as Record<string, unknown>)) {
    if (!ENTITY_ID_RE.test(id)) {
      return { ok: false, error: `非法实体 id: "${id}"` };
    }
    if (!val || typeof val !== "object" || Array.isArray(val)) {
      return { ok: false, error: `实体 "${id}" 必须为对象` };
    }
    const e = val as Record<string, unknown>;
    if (typeof e.name !== "string" || !e.name.trim()) {
      return { ok: false, error: `实体 "${id}" 缺少非空 name` };
    }
    if (typeof e.category !== "string" || !SLUG_RE.test(e.category)) {
      return { ok: false, error: `实体 "${id}" 的 category 不合法` };
    }
    if (typeof e.relation !== "string" || !e.relation.trim()) {
      return { ok: false, error: `实体 "${id}" 缺少非空 relation` };
    }
    if (e.first_seen !== undefined && (typeof e.first_seen !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(e.first_seen))) {
      return { ok: false, error: `实体 "${id}" 的 first_seen 须为 YYYY-MM-DD 格式` };
    }
    const candidates = [e.name.trim()];
    if (Array.isArray(e.aliases)) {
      for (const a of e.aliases) {
        if (typeof a !== "string" || !a.trim()) {
          return { ok: false, error: `实体 "${id}" 的 aliases 包含空值` };
        }
        candidates.push(a.trim());
      }
    }
    for (const c of candidates) {
      const norm = c.normalize("NFKC").toLowerCase();
      const conflict = seenNames.get(norm);
      if (conflict && conflict !== id) {
        return { ok: false, error: `实体 "${id}" 的名称/别名 "${c}" 与既有实体 "${conflict}" 冲突` };
      }
      seenNames.set(norm, id);
    }
  }
  return { ok: true };
}

/**
 * 记忆派生索引管理器：负责单文件增量同步、全量重建、到期 state 过期巡检与极简 FTS5 检索。
 */
export class MemoryIndex {
  private cachedTotalValidCards: number | null = null;
  private readonly tokenDfCache = new Map<string, number>();

  constructor(
    private readonly db: Database,
    private readonly dataDir: string,
    private readonly clock: Clock,
  ) {}

  private get memoryDir(): string {
    return path.join(this.dataDir, "memory");
  }

  private invalidateDfCache(): void {
    this.cachedTotalValidCards = null;
    this.tokenDfCache.clear();
  }

  /** 增量同步单张 Markdown 卡片到 card_index + card_fts */
  async reindexFile(relPath: string, opts?: { trustFrontmatterDates?: boolean }): Promise<void> {
    await this.reindexFileInternal(relPath, opts);
  }

  private async reindexFileInternal(
    relPath: string,
    opts?: { trustFrontmatterDates?: boolean },
  ): Promise<boolean> {
    if (!relPath.endsWith(".md")) return false;
    const absPath = path.join(this.memoryDir, relPath);
    let content: string;
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      [content, stat] = await Promise.all([fs.readFile(absPath, "utf8"), fs.stat(absPath)]);
    } catch {
      this.removeFromIndex(relPath);
      return false;
    }

    const contentHash = crypto.createHash("sha256").update(content).digest("hex");
    const existing = this.db
      .query("SELECT content_hash, access_count, last_accessed FROM card_index WHERE path = ?")
      .get(relPath) as { content_hash: string; access_count: number; last_accessed: number | null } | null;

    if (existing && existing.content_hash === contentHash) {
      return false;
    }

    const parsed = parseCardMarkdown(
      relPath,
      content,
      stat.mtimeMs,
      this.clock.timeZone,
      opts?.trustFrontmatterDates ? false : existing !== null,
    );

    const titleTokens = tokenizeForFts(parsed.title);
    const triggerTokens = tokenizeForFts([parsed.whenToRecall ?? "", ...parsed.tags].join(" "));
    const bodyTokens = tokenizeForFts(parsed.body);
    const links = extractMarkdownLinks(parsed.body, relPath);
    const situationTriggersJson = parsed.situationTriggers
      ? JSON.stringify(parsed.situationTriggers)
      : null;

    const tx = this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO card_index (
            path, space, title, kind, status, warmth, tags, when_to_recall,
            date_kind, expires_at, pinned, access_count, last_accessed,
            content_hash, situation_triggers, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(path) DO UPDATE SET
            space = excluded.space,
            title = excluded.title,
            kind = excluded.kind,
            status = excluded.status,
            warmth = excluded.warmth,
            tags = excluded.tags,
            when_to_recall = excluded.when_to_recall,
            date_kind = excluded.date_kind,
            expires_at = excluded.expires_at,
            pinned = excluded.pinned,
            content_hash = excluded.content_hash,
            situation_triggers = excluded.situation_triggers,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at`,
        )
        .run(
          relPath,
          parsed.space,
          parsed.title,
          parsed.kind,
          parsed.status,
          parsed.warmth,
          JSON.stringify(parsed.tags),
          parsed.whenToRecall,
          parsed.dateKind,
          parsed.expiresAt,
          parsed.pinned ? 1 : 0,
          existing?.access_count ?? 0,
          existing?.last_accessed ?? null,
          contentHash,
          situationTriggersJson,
          parsed.createdAt,
          parsed.updatedAt,
        );

      this.db.query("DELETE FROM card_fts WHERE path = ?").run(relPath);
      this.db
        .query(
          "INSERT INTO card_fts (path, title_tokens, trigger_tokens, body_tokens) VALUES (?, ?, ?, ?)",
        )
        .run(relPath, titleTokens, triggerTokens, bodyTokens);

      this.db.query("DELETE FROM card_links WHERE src_path = ?").run(relPath);
      if (links.length > 0) {
        const insertLink = this.db.query(
          "INSERT OR IGNORE INTO card_links (src_path, target_ref, link_kind) VALUES (?, ?, ?)",
        );
        for (const l of links) {
          insertLink.run(relPath, l.targetRef, l.linkKind);
        }
      }
    });
    tx();
    this.invalidateDfCache();
    return true;
  }

  removeFromIndex(relPath: string): void {
    const tx = this.db.transaction(() => {
      this.db.query("DELETE FROM card_index WHERE path = ?").run(relPath);
      this.db.query("DELETE FROM card_fts WHERE path = ?").run(relPath);
      this.db.query("DELETE FROM card_embeddings WHERE path = ?").run(relPath);
      this.db.query("DELETE FROM card_links WHERE src_path = ?").run(relPath);
    });
    tx();
    this.invalidateDfCache();
  }

  /** 启动对账 / 全量重建索引（跳过 .git 与非 .md 文件） */
  async reindexAll(): Promise<{ indexed: number; removed: number }> {
    const linksBackfilled = Boolean(
      this.db.query("SELECT 1 FROM task_cursors WHERE task_key = 'index:card_links_v2'").get(),
    );
    const triggersBackfilled = Boolean(
      this.db
        .query("SELECT 1 FROM task_cursors WHERE task_key = 'index:lesson_situation_triggers_v19'")
        .get(),
    );
    const found = new Set<string>();
    const updatedInWalk = new Set<string>();
    const walk = async (dir: string, prefix: string): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name === ".git") continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(abs, rel);
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          found.add(rel);
          if (await this.reindexFileInternal(rel)) {
            updatedInWalk.add(rel);
          }
        }
      }
    };
    await walk(this.memoryDir, "");

    const existingRows = this.db.query("SELECT path FROM card_index").all() as Array<{ path: string }>;
    let removed = 0;
    for (const row of existingRows) {
      if (!found.has(row.path)) {
        this.removeFromIndex(row.path);
        removed++;
      }
    }

    // 兼容从 v1 升级到 v2 的既有库：用 task_cursors 标记是否完成过回填，防止个别文件先写入导致其余旧卡漏回填或零链接库每次重启全量重扫
    if (!linksBackfilled) {
      const toBackfill = Array.from(found).filter((p) => !updatedInWalk.has(p));
      if (toBackfill.length > 0) {
        await this.backfillCardLinks(toBackfill);
      }
      this.db
        .query(
          `INSERT INTO task_cursors (task_key, last_event_id, meta_json, updated_at)
           VALUES ('index:card_links_v2', 'v2', NULL, ?)
           ON CONFLICT(task_key) DO UPDATE SET updated_at = excluded.updated_at`,
        )
        .run(this.clock.now());
    }

    // 兼容从 v18 升级到 v19 的既有库：为未改动过的存量 lessons/ 卡片一次性补算 situation_triggers
    if (!triggersBackfilled) {
      const lessonsToBackfill = Array.from(found).filter(
        (p) => p.toLowerCase().startsWith("lessons/") && !updatedInWalk.has(p),
      );
      if (lessonsToBackfill.length > 0) {
        await this.backfillLessonSituationTriggers(lessonsToBackfill);
      }
      this.db
        .query(
          `INSERT INTO task_cursors (task_key, last_event_id, meta_json, updated_at)
           VALUES ('index:lesson_situation_triggers_v19', 'v19', NULL, ?)
           ON CONFLICT(task_key) DO UPDATE SET updated_at = excluded.updated_at`,
        )
        .run(this.clock.now());
    }

    this.expireOverdueStateCards();
    return { indexed: found.size, removed };
  }

  private async backfillLessonSituationTriggers(relPaths: readonly string[]): Promise<void> {
    const items = await Promise.all(
      relPaths.map(async (rel) => {
        try {
          const absPath = path.join(this.memoryDir, rel);
          const [content, stat] = await Promise.all([
            fs.readFile(absPath, "utf8"),
            fs.stat(absPath),
          ]);
          const parsed = parseCardMarkdown(rel, content, stat.mtimeMs, this.clock.timeZone, false);
          return {
            relPath: rel,
            triggersJson: parsed.situationTriggers ? JSON.stringify(parsed.situationTriggers) : null,
          };
        } catch {
          return null;
        }
      }),
    );
    const updateStmt = this.db.query("UPDATE card_index SET situation_triggers = ? WHERE path = ?");
    const tx = this.db.transaction(() => {
      for (const item of items) {
        if (!item) continue;
        updateStmt.run(item.triggersJson, item.relPath);
      }
    });
    tx();
  }

  private async backfillCardLinks(relPaths: readonly string[]): Promise<void> {
    const extracted = await Promise.all(
      relPaths.map(async (rel) => {
        try {
          const content = await fs.readFile(path.join(this.memoryDir, rel), "utf8");
          // 与 reindexFile 保持一致：先剥除 YAML Frontmatter，仅扫描正文链接
          const links = extractMarkdownLinks(stripFrontmatter(content), rel);
          return { srcPath: rel, links };
        } catch {
          return null;
        }
      }),
    );
    const deleteLinks = this.db.query("DELETE FROM card_links WHERE src_path = ?");
    const insertLink = this.db.query(
      "INSERT OR IGNORE INTO card_links (src_path, target_ref, link_kind) VALUES (?, ?, ?)",
    );
    const tx = this.db.transaction(() => {
      for (const item of extracted) {
        if (!item) continue;
        deleteLinks.run(item.srcPath);
        for (const l of item.links) {
          insertLink.run(item.srcPath, l.targetRef, l.linkKind);
        }
      }
    });
    tx();
  }

  /**
   * 沿 `card_links` 查找一组锚点卡的 1 跳双向邻接活跃卡片（包含正向引用与反向被引用）：
   * - 自动过滤常驻区（core/self/user/episode_index）、反思卡（kind='reflection'）及失效卡；
   * - 统计 `anchorHitCount`（被多张锚点卡共同指向的邻卡优先级更高）。
   */
  findLinkedNeighbors(
    anchorPaths: readonly string[],
    opts: { excludePaths?: ReadonlySet<string>; maxResults?: number } = {},
  ): LinkedNeighbor[] {
    if (anchorPaths.length === 0) return [];
    this.expireOverdueStateCards();
    const nowMs = this.clock.now();
    const exclude = new Set<string>(opts.excludePaths ?? []);
    for (const p of anchorPaths) exclude.add(p);

    const allRows = this.db.query("SELECT * FROM card_index").all() as CardIndexRow[];
    const byPath = new Map<string, CardIndexRow>();
    const byNormTitle = new Map<string, CardIndexRow[]>();
    for (const r of allRows) {
      byPath.set(r.path, r);
      const norm = normalizeWikiTitle(r.title);
      if (norm) {
        const arr = byNormTitle.get(norm);
        if (arr) arr.push(r);
        else byNormTitle.set(norm, [r]);
      }
    }

    const isEligibleNeighbor = (row: CardIndexRow | undefined): row is CardIndexRow => {
      if (!row) return false;
      if (exclude.has(row.path)) return false;
      if (
        row.space === "self" ||
        row.space === "user" ||
        row.space === "core" ||
        row.space === "gists" ||
        row.space === "reflections" ||
        row.kind === "reflection"
      ) {
        return false;
      }
      if (!isCardContentValid(row.status)) return false;
      // 1 跳双链主动联想只带出热态卡片，避免冷记忆顺藤摸瓜刷屏
      return effectiveWarmth(row, nowMs) === "warm";
    };

    const neighborMap = new Map<
      string,
      {
        row: CardIndexRow;
        viaAnchorPath: string;
        viaAnchorTitle: string;
        direction: "out" | "in";
        anchors: Set<string>;
      }
    >();

    const record = (
      row: CardIndexRow,
      anchor: CardIndexRow,
      direction: "out" | "in",
    ) => {
      const prev = neighborMap.get(row.path);
      if (prev) {
        prev.anchors.add(anchor.path);
        // 若既有反向边又有正向边，优先保留正向语义
        if (prev.direction === "in" && direction === "out") {
          prev.direction = "out";
          prev.viaAnchorPath = anchor.path;
          prev.viaAnchorTitle = anchor.title;
        }
      } else {
        neighborMap.set(row.path, {
          row,
          viaAnchorPath: anchor.path,
          viaAnchorTitle: anchor.title,
          direction,
          anchors: new Set([anchor.path]),
        });
      }
    };

    const outStmt = this.db.query(
      "SELECT target_ref, link_kind FROM card_links WHERE src_path = ?",
    );
    const inStmt = this.db.query(
      "SELECT src_path FROM card_links WHERE (link_kind = 'path' AND target_ref = ?) OR (link_kind = 'wiki' AND target_ref = ?)",
    );

    for (const anchorPath of anchorPaths) {
      const anchor = byPath.get(anchorPath);
      if (!anchor) continue;

      // 1) 正向出边：锚点正文引用了 [[target]] 或 [x](target.md)
      const outs = outStmt.all(anchorPath) as Array<{ target_ref: string; link_kind: string }>;
      for (const edge of outs) {
        if (edge.link_kind === "path") {
          const target = byPath.get(edge.target_ref);
          if (isEligibleNeighbor(target)) record(target, anchor, "out");
        } else {
          const targets = byNormTitle.get(edge.target_ref) ?? [];
          for (const target of targets) {
            if (isEligibleNeighbor(target)) record(target, anchor, "out");
          }
        }
      }

      // 2) 反向入边：其他活跃卡片引用了当前锚点
      const normAnchorTitle = normalizeWikiTitle(anchor.title);
      const ins = inStmt.all(anchorPath, normAnchorTitle) as Array<{ src_path: string }>;
      for (const edge of ins) {
        const src = byPath.get(edge.src_path);
        if (isEligibleNeighbor(src)) record(src, anchor, "in");
      }
    }

    const list: LinkedNeighbor[] = Array.from(neighborMap.values()).map((n) => ({
      row: n.row,
      viaAnchorPath: n.viaAnchorPath,
      viaAnchorTitle: n.viaAnchorTitle,
      direction: n.direction,
      anchorHitCount: n.anchors.size,
    }));

    // 默认按：多锚点共指 > 正向引用 > 持久专卡（threads/entities/lessons/favorite）> 更新时间
    const isDurableSpace = (space: string) => space !== "episodes";
    list.sort((a, b) => {
      if (b.anchorHitCount !== a.anchorHitCount) return b.anchorHitCount - a.anchorHitCount;
      if (a.direction !== b.direction) return a.direction === "out" ? -1 : 1;
      const da = isDurableSpace(a.row.space) ? 1 : 0;
      const dbFlag = isDurableSpace(b.row.space) ? 1 : 0;
      if (dbFlag !== da) return dbFlag - da;
      return b.row.updated_at - a.row.updated_at;
    });

    const limit = opts.maxResults ?? 24;
    return list.slice(0, limit);
  }

  /**
   * 计算索引层软淡出的普通情景切片（episodes/ ep-*.md）集合（绝不改写磁盘 Markdown）：
   * - 仅作用于 space='episodes' 且 kind='episode' 且 status='active' 的切片；
   * - 满足以下任一条件则免于淡出：① frontmatter pinned: true；② max(updated_at, last_accessed) 未超过 fadeAfterDays；
   *   ③ 被 core/（含 self/user）、favorite/ 或 lessons/ 下的有效卡片通过 [[短标题]] 或相对路径引用。
   * - 软淡出仅退出自动召回与搜索；read 与 grep(include_archived=true) 仍可读，新增保护入链或访问后自动恢复。
   */
  computeSoftFadedEpisodePaths(opts: { fadeAfterDays?: number; nowMs?: number } = {}): Set<string> {
    const fadeAfterDays = opts.fadeAfterDays ?? 90;
    if (!Number.isFinite(fadeAfterDays) || fadeAfterDays <= 0) {
      return new Set<string>();
    }
    const nowMs = opts.nowMs ?? this.clock.now();
    const cutoffMs = nowMs - fadeAfterDays * 86_400_000;

    const oldEpisodes = this.db
      .query(
        `SELECT path, title, updated_at, last_accessed
         FROM card_index
         WHERE space = 'episodes'
           AND status = 'active'
           AND COALESCE(warmth, 'warm') = 'warm'
           AND COALESCE(pinned, 0) = 0`,
      )
      .all() as Array<{
      path: string;
      title: string;
      updated_at: number;
      last_accessed: number | null;
    }>;

    const candidates = oldEpisodes.filter(
      (r) => Math.max(r.updated_at, r.last_accessed ?? 0) < cutoffMs,
    );
    if (candidates.length === 0) {
      return new Set<string>();
    }

    const protectedPaths = new Set<string>();
    const protectedWikiTitles = new Set<string>();
    const inboundRows = this.db
      .query(
        `SELECT l.link_kind, l.target_ref
         FROM card_links l
         JOIN card_index s ON s.path = l.src_path
         WHERE s.space IN ('core', 'self', 'user', 'favorite', 'lessons')
           AND s.status NOT IN ('obsolete', 'resolved', 'archived', 'faded')
           AND COALESCE(s.warmth, 'warm') != 'cold'`,
      )
      .all() as Array<{ link_kind: string; target_ref: string }>;

    for (const edge of inboundRows) {
      if (edge.link_kind === "path") {
        protectedPaths.add(edge.target_ref);
      } else if (edge.link_kind === "wiki") {
        protectedWikiTitles.add(edge.target_ref);
      }
    }

    const faded = new Set<string>();
    for (const c of candidates) {
      if (protectedPaths.has(c.path)) continue;
      const normTitle = normalizeWikiTitle(c.title);
      if (normTitle && protectedWikiTitles.has(normTitle)) continue;
      faded.add(c.path);
    }
    return faded;
  }

  /**
   * 索引层过期巡检：将到期 state 卡的 card_index.status 标为 faded，绝不修改磁盘 Markdown。
   */
  expireOverdueStateCards(): number {
    const nowMs = this.clock.now();
    const res = this.db
      .query(
        `UPDATE card_index
         SET status = 'faded'
         WHERE kind = 'state'
           AND status = 'active'
           AND expires_at IS NOT NULL
           AND expires_at <= ?`,
      )
      .run(nowMs);
    return res.changes;
  }

  /**
   * 极简 FTS5 2-gram 检索（自动过滤已废止 obsolete 与常驻前缀 / 梗概 / 反思文件）：
   * - 默认仅返回热态有效卡片（excludeCold），避免常规调用意外翻出冷记忆；
   * - 具备冷热分层门槛与点名直击的召回管线传 `{ includeCold: true }` 获取含冷卡的候选命中；
   * - 支持三层查询侧停用词：第一层通用虚词（fts.ts）+ 第二层称呼停用词（extraStopTokens）
   *   + 第三层库内高 DF 词元过滤（filterHighDf，仅在有效卡片数 >= 10 时启用，且具备安全退化链）。
   */
  searchFts(
    query: string,
    limit = 5,
    opts?: {
      includeCold?: boolean;
      extraStopTokens?: ReadonlySet<string>;
      filterHighDf?: boolean;
      highDfRatio?: number;
    },
  ): FtsSearchHit[] {
    this.expireOverdueStateCards();
    let combinedExtra: Set<string> | undefined = opts?.extraStopTokens
      ? new Set(opts.extraStopTokens)
      : undefined;

    if (opts?.filterHighDf) {
      if (this.cachedTotalValidCards === null) {
        const totalRow = this.db
          .query(
            `SELECT COUNT(*) AS cnt FROM card_index
             WHERE space NOT IN ('self', 'user', 'core', 'gists', 'reflections')
               AND status != 'obsolete'`,
          )
          .get() as { cnt: number } | null;
        this.cachedTotalValidCards = totalRow?.cnt ?? 0;
      }
      const totalCards = this.cachedTotalValidCards;
      if (totalCards >= 10) {
        const ratio = opts.highDfRatio ?? 0.6;
        const dfLimit = Math.ceil(totalCards * ratio);
        const candidateTokens = extractFtsTokens(query).filter(
          (t) => !isBaseFtsStopword(t) && !combinedExtra?.has(t),
        );
        if (candidateTokens.length > 1) {
          let dfStmt: ReturnType<Database["query"]> | null = null;
          const highDfTokens: string[] = [];
          for (const tok of candidateTokens) {
            let df = this.tokenDfCache.get(tok);
            if (df === undefined) {
              if (!dfStmt) {
                dfStmt = this.db.query(
                  `SELECT COUNT(*) AS cnt
                   FROM card_fts f
                   JOIN card_index c ON c.path = f.path
                   WHERE card_fts MATCH ?
                     AND c.space NOT IN ('self', 'user', 'core', 'gists', 'reflections')
                     AND c.status != 'obsolete'`,
                );
              }
              const expr = `"${tok.replace(/"/g, '""')}"`;
              const hitRow = dfStmt.get(expr) as { cnt: number } | null;
              df = hitRow?.cnt ?? 0;
              if (this.tokenDfCache.size >= 4096) {
                this.tokenDfCache.clear();
              }
              this.tokenDfCache.set(tok, df);
            }
            if (df >= dfLimit) {
              highDfTokens.push(tok);
            }
          }
          // 仅当过滤后至少还剩 1 个有区分度词元时才剔除高 DF 词，避免把整句清空
          if (highDfTokens.length > 0 && highDfTokens.length < candidateTokens.length) {
            if (!combinedExtra) combinedExtra = new Set<string>();
            for (const tok of highDfTokens) combinedExtra.add(tok);
          }
        }
      }
    }

    const ftsExpr = buildSafeFtsQuery(
      query,
      combinedExtra && combinedExtra.size > 0 ? { extraStopTokens: combinedExtra } : undefined,
    );
    if (!ftsExpr) return [];

    const rows = this.db
      .query(
        `SELECT c.path, c.title, c.space, c.kind, c.status, COALESCE(c.warmth, 'warm') AS warmth,
                c.expires_at, c.created_at, c.updated_at,
                bm25(card_fts, 0.0, 2.0, 2.0, 1.0) AS rank
         FROM card_fts f
         JOIN card_index c ON c.path = f.path
         WHERE card_fts MATCH ?
           AND c.space NOT IN ('self', 'user', 'core', 'gists', 'reflections')
           AND c.status != 'obsolete'
         ORDER BY rank ASC
         LIMIT ?`,
      )
      .all(ftsExpr, limit) as Array<{
      path: string;
      title: string;
      space: string;
      kind: string;
      status: string;
      warmth: string;
      expires_at: number | null;
      created_at: number;
      updated_at: number;
      rank: number;
    }>;

    const nowMs = this.clock.now();
    const includeCold = opts?.includeCold === true;
    return rows
      .filter((r) => {
        if (isObsoleteStatus(r.status)) return false;
        if (!includeCold && effectiveWarmth(r, nowMs) === "cold") return false;
        return true;
      })
      .map((r) => ({
        path: r.path,
        title: r.title,
        space: r.space,
        kind: r.kind,
        status: effectiveStatus(r, nowMs),
        warmth: effectiveWarmth(r, nowMs),
        rank: r.rank,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));
  }

  getRow(relPath: string): CardIndexRow | null {
    return (
      (this.db.query("SELECT * FROM card_index WHERE path = ?").get(relPath) as CardIndexRow | null) ??
      null
    );
  }

  listAllRows(): CardIndexRow[] {
    this.expireOverdueStateCards();
    return this.db
      .query("SELECT * FROM card_index ORDER BY updated_at DESC")
      .all() as CardIndexRow[];
  }

  incrementAccess(relPath: string): void {
    this.db
      .query("UPDATE card_index SET access_count = access_count + 1, last_accessed = ? WHERE path = ?")
      .run(this.clock.now(), relPath);
  }
}
