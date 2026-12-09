import type { Database } from "bun:sqlite";
import type { Clock } from "../../core/clock.ts";
import { mergeHubConfig, type HubConfig, type PsyberConfig } from "../../core/config.ts";
import { loadCredentials, saveCredentials } from "../../core/credentials.ts";
import type { MediaStore } from "../../core/media.ts";
import { redactSecrets } from "../../core/redact.ts";
import { ulid } from "../../core/ulid.ts";
import type { ActivitySessionView, CinemaEndedSummary } from "../cinema.ts";
import {
  buildEpisodePlotBody,
  collectCinemaSessionPlotGroups,
  type HubPlotSynthesizerFn,
} from "./plot_synthesizer.ts";
import {
  downloadTmdbPoster,
  fetchTmdbDetails,
  pickBestTmdbCandidate,
  searchTmdbMulti,
} from "./tmdb.ts";
import {
  HubError,
  isPlaceholderCinemaTitle,
  isSpoilerLocked,
  isValidNoteType,
  isValidParticipantStatus,
  isValidStance,
  normalizeMatchKey,
  parseScreenProgress,
  type HubActor,
  type HubEnrichStatus,
  type HubItemDetail,
  type HubItemKind,
  type HubItemRecord,
  type HubItemSummary,
  type HubNoteRecord,
  type HubNoteType,
  type HubNoteView,
  type HubParticipantMode,
  type HubParticipantRecord,
  type HubParticipantStatus,
  type HubPlotEntryRecord,
  type HubPlotEntryView,
  type HubScreenMeta,
  type HubStance,
  type TmdbSearchCandidate,
} from "./types.ts";

interface HubItemRow {
  id: string;
  kind: string;
  title: string;
  subtitle: string | null;
  creator: string | null;
  year: number | null;
  overview: string | null;
  cover_media_hash: string | null;
  tags_json: string;
  local_path: string | null;
  external_ref: string | null;
  memory_thread_path: string | null;
  meta_json: string;
  match_key: string;
  locked_fields_json: string;
  enrich_status: string;
  enriched_at: number | null;
  created_by: string;
  created_at: number;
  updated_at: number;
}

interface HubParticipantRow {
  item_id: string;
  actor: string;
  status: string;
  mode: string;
  progress_unit: string | null;
  progress_value: number;
  progress_max: number | null;
  progress_label: string | null;
  stance: string | null;
  impression: string | null;
  recommended_by: string | null;
  recommendation_note: string | null;
  started_at: number | null;
  finished_at: number | null;
  updated_at: number;
}

interface HubNoteRow {
  id: string;
  item_id: string;
  actor: string;
  note_type: string;
  anchor_order: number;
  anchor_label: string | null;
  quote_text: string | null;
  body: string;
  spoiler_guard: number;
  opened_by_other_at: number | null;
  created_at: number;
  updated_at: number;
}

interface HubPlotRow {
  id: string;
  item_id: string;
  anchor_order: number;
  anchor_label: string;
  body: string;
  source: string;
  activity_session_id: string | null;
  created_at: number;
}

function safeParseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  } catch {
    return [];
  }
}

function safeParseMeta(raw: string): HubScreenMeta {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as HubScreenMeta;
    }
    return {};
  } catch {
    return {};
  }
}

function mapItemRow(row: HubItemRow): HubItemRecord {
  const hash = row.cover_media_hash?.trim() || null;
  return {
    id: row.id,
    kind: row.kind as HubItemKind,
    title: row.title,
    subtitle: row.subtitle,
    creator: row.creator,
    year: row.year,
    overview: row.overview,
    coverMediaHash: hash,
    coverUrl: hash ? `/api/v1/media/${hash}` : null,
    tags: safeParseStringArray(row.tags_json),
    localPath: row.local_path,
    externalRef: row.external_ref,
    memoryThreadPath: row.memory_thread_path,
    meta: safeParseMeta(row.meta_json),
    matchKey: row.match_key,
    lockedFields: safeParseStringArray(row.locked_fields_json),
    enrichStatus: row.enrich_status as HubEnrichStatus,
    enrichedAt: row.enriched_at,
    createdBy: row.created_by as HubActor,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapParticipantRow(row: HubParticipantRow): HubParticipantRecord {
  return {
    itemId: row.item_id,
    actor: row.actor as HubActor,
    status: row.status as HubParticipantStatus,
    mode: (row.mode === "together" ? "together" : "solo") as HubParticipantMode,
    progressUnit: row.progress_unit,
    progressValue: row.progress_value,
    progressMax: row.progress_max,
    progressLabel: row.progress_label,
    stance: (row.stance as HubStance | null) ?? null,
    impression: row.impression,
    recommendedBy: (row.recommended_by as HubActor | null) ?? null,
    recommendationNote: row.recommendation_note,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
  };
}

function mapNoteRow(row: HubNoteRow): HubNoteRecord {
  return {
    id: row.id,
    itemId: row.item_id,
    actor: row.actor as HubActor,
    noteType: (row.note_type === "excerpt" ? "excerpt" : "note") as HubNoteType,
    anchorOrder: row.anchor_order,
    anchorLabel: row.anchor_label,
    quoteText: row.quote_text,
    body: row.body,
    spoilerGuard: row.spoiler_guard !== 0,
    openedByOtherAt: row.opened_by_other_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapPlotRow(row: HubPlotRow): HubPlotEntryRecord {
  return {
    id: row.id,
    itemId: row.item_id,
    anchorOrder: row.anchor_order,
    anchorLabel: row.anchor_label,
    body: row.body,
    source: row.source === "cinema_digest" ? "cinema_digest" : "cinema_concat",
    activitySessionId: row.activity_session_id,
    createdAt: row.created_at,
  };
}

export interface HubServiceDeps {
  db: Database;
  dataDir: string;
  clock: Clock;
  media: MediaStore;
  getConfig: () => PsyberConfig;
  fetchImpl?: typeof fetch;
  synthesizePlot?: HubPlotSynthesizerFn;
  isDigestConfigured?: () => boolean;
  onUpdated?: (itemId: string) => void;
}

export class HubService {
  private readonly pendingPlotTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; summary: CinemaEndedSummary }
  >();
  private readonly inFlightPlots = new Map<string, Promise<void>>();
  private readonly inFlightEnrich = new Map<string, Promise<HubItemRecord | null>>();
  private readonly enrichControllers = new Map<string, AbortController>();
  private readonly enrichSeq = new Map<string, number>();
  private readonly resynthControllers = new Map<string, AbortController>();
  private stopped = false;

  constructor(private readonly deps: HubServiceDeps) {}

  getHubConfig(): HubConfig {
    return mergeHubConfig(this.deps.getConfig().hub);
  }

  isEnabled(): boolean {
    return this.getHubConfig().enabled;
  }

  /** 优雅停机：清理尚未触发的延迟归档计时器并中止在途补全请求 */
  stop(): void {
    this.stopped = true;
    for (const entry of this.pendingPlotTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.pendingPlotTimers.clear();
    for (const ac of this.enrichControllers.values()) {
      ac.abort(new Error("HUB_STOPPED"));
    }
    this.enrichControllers.clear();
    for (const ac of this.resynthControllers.values()) {
      ac.abort(new Error("HUB_STOPPED"));
    }
    this.resynthControllers.clear();
  }

  /** 等待所有已调度的分集剧情归档与 TMDB 补全任务落地（测试与优雅收尾用） */
  async flushBackgroundTasks(): Promise<void> {
    const timers = Array.from(this.pendingPlotTimers.entries());
    this.pendingPlotTimers.clear();
    for (const [, entry] of timers) {
      clearTimeout(entry.timer);
      await this.synthesizeSessionPlots(entry.summary);
    }
    await Promise.allSettled([
      ...Array.from(this.inFlightPlots.values()),
      ...Array.from(this.inFlightEnrich.values()),
    ]);
  }

  // ── TMDB 凭证（强制 0600 存 credentials.json） ────────────────────────────

  async getTmdbKeyStatus(): Promise<{ configured: boolean }> {
    const creds = await loadCredentials(this.deps.dataDir);
    return { configured: Boolean(creds.tmdbApiKey?.trim()) };
  }

  async setTmdbApiKey(rawKey: string | null): Promise<{ configured: boolean }> {
    const creds = await loadCredentials(this.deps.dataDir);
    const trimmed = typeof rawKey === "string" ? rawKey.trim() : "";
    if (trimmed) {
      creds.tmdbApiKey = trimmed;
    } else {
      delete creds.tmdbApiKey;
    }
    await saveCredentials(this.deps.dataDir, creds);
    return { configured: Boolean(trimmed) };
  }

  private async readTmdbApiKey(): Promise<string | null> {
    const creds = await loadCredentials(this.deps.dataDir);
    return creds.tmdbApiKey?.trim() || null;
  }

  async searchTmdb(query: string, signal?: AbortSignal): Promise<TmdbSearchCandidate[]> {
    const apiKey = await this.readTmdbApiKey();
    if (!apiKey) {
      throw new HubError("TMDB_KEY_NOT_CONFIGURED", "尚未配置 TMDB API Key", 400);
    }
    const q = query.trim();
    if (!q) return [];
    try {
      return await searchTmdbMulti(q, {
        apiKey,
        config: this.getHubConfig().tmdb,
        fetchImpl: this.deps.fetchImpl,
        signal,
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = redactSecrets(
        rawMsg.replace(/([?&]api_key=)[^&\s]+/gi, "$1[REDACTED]"),
      ).text;
      throw new HubError("TMDB_SEARCH_FAILED", `TMDB 搜索失败：${safeMsg}`, 502);
    }
  }

  // ── 作品总档 CRUD ────────────────────────────────────────────────────────

  getItemById(id: string): HubItemRecord | null {
    const row = this.deps.db.query("SELECT * FROM hub_items WHERE id = ?").get(id) as HubItemRow | null;
    return row ? mapItemRow(row) : null;
  }

  findItemByTitle(kind: HubItemKind, title: string): HubItemRecord | null {
    const key = normalizeMatchKey(title);
    if (!key) return null;
    const row = this.deps.db
      .query("SELECT * FROM hub_items WHERE kind = ? AND match_key = ? ORDER BY updated_at DESC LIMIT 1")
      .get(kind, key) as HubItemRow | null;
    return row ? mapItemRow(row) : null;
  }

  listItems(opts: {
    kind?: HubItemKind;
    status?: HubParticipantStatus;
    actor?: HubActor;
    query?: string;
    limit?: number;
  } = {}): HubItemSummary[] {
    const kind = opts.kind ?? "screen";
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 100)));
    const rows = this.deps.db
      .query("SELECT * FROM hub_items WHERE kind = ? ORDER BY updated_at DESC LIMIT ?")
      .all(kind, limit) as HubItemRow[];

    const qLower = opts.query?.trim().toLowerCase() ?? "";
    const out: HubItemSummary[] = [];

    for (const row of rows) {
      const item = mapItemRow(row);
      if (qLower) {
        const haystack = `${item.title} ${item.subtitle ?? ""} ${item.creator ?? ""} ${item.tags.join(" ")}`.toLowerCase();
        if (!haystack.includes(qLower)) continue;
      }

      const partRows = this.deps.db
        .query("SELECT * FROM hub_participants WHERE item_id = ?")
        .all(item.id) as HubParticipantRow[];
      let userPart: HubParticipantRecord | null = null;
      let residentPart: HubParticipantRecord | null = null;
      for (const p of partRows) {
        const mapped = mapParticipantRow(p);
        if (mapped.actor === "user") userPart = mapped;
        else if (mapped.actor === "resident") residentPart = mapped;
      }

      if (opts.actor && opts.status) {
        const target = opts.actor === "user" ? userPart : residentPart;
        if (!target || target.status !== opts.status) continue;
      } else if (opts.actor) {
        const target = opts.actor === "user" ? userPart : residentPart;
        if (!target) continue;
      } else if (opts.status) {
        if (userPart?.status !== opts.status && residentPart?.status !== opts.status) continue;
      }

      const noteCountRow = this.deps.db
        .query("SELECT COUNT(*) AS cnt FROM hub_notes WHERE item_id = ?")
        .get(item.id) as { cnt: number } | null;
      const plotCountRow = this.deps.db
        .query("SELECT COUNT(*) AS cnt FROM hub_plot_entries WHERE item_id = ?")
        .get(item.id) as { cnt: number } | null;

      out.push({
        item,
        participants: { user: userPart, resident: residentPart },
        noteCount: noteCountRow?.cnt ?? 0,
        plotCount: plotCountRow?.cnt ?? 0,
      });
    }
    return out;
  }

  createItem(input: {
    kind?: HubItemKind;
    title: string;
    subtitle?: string | null;
    creator?: string | null;
    year?: number | null;
    overview?: string | null;
    tags?: string[];
    externalRef?: string | null;
    memoryThreadPath?: string | null;
    createdBy?: HubActor;
    status?: HubParticipantStatus;
    tmdbId?: number;
    mediaType?: "tv" | "movie";
    autoEnrich?: boolean;
  }): HubItemSummary {
    const kind = input.kind ?? "screen";
    if (kind !== "screen") {
      throw new HubError("UNSUPPORTED_KIND", "Phase 1a 当前仅支持影视（screen）", 400);
    }
    const title = (input.title ?? "").trim();
    if (!title) {
      throw new HubError("INVALID_TITLE", "作品标题不能为空", 400);
    }
    if (
      input.tmdbId !== undefined &&
      (!Number.isInteger(input.tmdbId) || input.tmdbId <= 0)
    ) {
      throw new HubError("INVALID_TMDB_ID", "tmdbId 须为正整数", 400);
    }
    const createdBy: HubActor = input.createdBy === "resident" ? "resident" : "user";
    const nowMs = this.deps.clock.now();
    const id = ulid(nowMs);
    const matchKey = normalizeMatchKey(title);

    // 显式手填的客观字段立即锁定，后续 TMDB 补全不会覆盖它们；仅传 title 时留空让 TMDB 填补
    const locked = new Set<string>();
    const subtitle = typeof input.subtitle === "string" && input.subtitle.trim() ? input.subtitle.trim() : null;
    if (subtitle !== null) locked.add("subtitle");
    const creator = typeof input.creator === "string" && input.creator.trim() ? input.creator.trim() : null;
    if (creator !== null) locked.add("creator");
    const year =
      typeof input.year === "number" && Number.isFinite(input.year) && input.year >= 1880 && input.year <= 2100
        ? Math.floor(input.year)
        : null;
    if (year !== null) locked.add("year");
    const overview = typeof input.overview === "string" && input.overview.trim() ? input.overview.trim() : null;
    if (overview !== null) locked.add("overview");
    const tags = Array.isArray(input.tags)
      ? input.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim())
      : [];
    if (tags.length > 0) locked.add("tags");
    const externalRef =
      typeof input.externalRef === "string" && input.externalRef.trim() ? input.externalRef.trim() : null;
    if (externalRef !== null) locked.add("external_ref");
    const memoryThreadPath =
      typeof input.memoryThreadPath === "string" && input.memoryThreadPath.trim()
        ? input.memoryThreadPath.trim()
        : null;

    const shouldAutoEnrich = input.autoEnrich !== false;
    const initialEnrichStatus: HubEnrichStatus = shouldAutoEnrich ? "pending" : "none";

    this.deps.db
      .query(
        `INSERT INTO hub_items
         (id, kind, title, subtitle, creator, year, overview, cover_media_hash, tags_json, local_path, external_ref, memory_thread_path, meta_json, match_key, locked_fields_json, enrich_status, enriched_at, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, '{}', ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        id,
        kind,
        title,
        subtitle,
        creator,
        year,
        overview,
        JSON.stringify(tags),
        externalRef,
        memoryThreadPath,
        matchKey,
        JSON.stringify(Array.from(locked)),
        initialEnrichStatus,
        createdBy,
        nowMs,
        nowMs,
      );

    if (input.status && isValidParticipantStatus(input.status)) {
      this.upsertParticipant(id, createdBy, { status: input.status });
    }

    this.deps.onUpdated?.(id);

    if (shouldAutoEnrich) {
      this.scheduleEnrich(id, {
        ...(input.tmdbId && input.mediaType ? { tmdbId: input.tmdbId, mediaType: input.mediaType } : {}),
      });
    }

    const summary = this.getItemSummary(id)!;
    return summary;
  }

  getItemSummary(itemId: string): HubItemSummary | null {
    const item = this.getItemById(itemId);
    if (!item) return null;
    const partRows = this.deps.db
      .query("SELECT * FROM hub_participants WHERE item_id = ?")
      .all(itemId) as HubParticipantRow[];
    let userPart: HubParticipantRecord | null = null;
    let residentPart: HubParticipantRecord | null = null;
    for (const p of partRows) {
      const mapped = mapParticipantRow(p);
      if (mapped.actor === "user") userPart = mapped;
      else if (mapped.actor === "resident") residentPart = mapped;
    }
    const noteCountRow = this.deps.db
      .query("SELECT COUNT(*) AS cnt FROM hub_notes WHERE item_id = ?")
      .get(itemId) as { cnt: number } | null;
    const plotCountRow = this.deps.db
      .query("SELECT COUNT(*) AS cnt FROM hub_plot_entries WHERE item_id = ?")
      .get(itemId) as { cnt: number } | null;
    return {
      item,
      participants: { user: userPart, resident: residentPart },
      noteCount: noteCountRow?.cnt ?? 0,
      plotCount: plotCountRow?.cnt ?? 0,
    };
  }

  /** 获取单部作品详情，并严格按 viewer 视角执行双向防剧透过滤 */
  getItemDetail(itemId: string, viewer: HubActor): HubItemDetail {
    const summary = this.getItemSummary(itemId);
    if (!summary) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }
    const viewerPart = viewer === "user" ? summary.participants.user : summary.participants.resident;

    const noteRows = this.deps.db
      .query("SELECT * FROM hub_notes WHERE item_id = ? ORDER BY anchor_order ASC, created_at ASC")
      .all(itemId) as HubNoteRow[];
    const notes: HubNoteView[] = noteRows.map((row) => {
      const rec = mapNoteRow(row);
      const isOwn = rec.actor === viewer;
      const locked =
        !isOwn && rec.openedByOtherAt !== null
          ? false
          : isSpoilerLocked({
              viewer: viewerPart,
              anchorOrder: rec.anchorOrder,
              spoilerGuard: rec.spoilerGuard,
              isOwn,
            });
      return {
        id: rec.id,
        itemId: rec.itemId,
        actor: rec.actor,
        noteType: rec.noteType,
        anchorOrder: rec.anchorOrder,
        anchorLabel: rec.anchorLabel,
        spoilerGuard: rec.spoilerGuard,
        locked,
        quoteText: locked ? null : rec.quoteText,
        body: locked ? null : rec.body,
        openedByOtherAt: rec.openedByOtherAt,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      };
    });

    const plotRows = this.deps.db
      .query("SELECT * FROM hub_plot_entries WHERE item_id = ? ORDER BY anchor_order ASC, created_at ASC")
      .all(itemId) as HubPlotRow[];
    const plots: HubPlotEntryView[] = plotRows.map((row) => {
      const rec = mapPlotRow(row);
      const locked = isSpoilerLocked({
        viewer: viewerPart,
        anchorOrder: rec.anchorOrder,
        spoilerGuard: true,
        isOwn: false,
      });
      return {
        id: rec.id,
        itemId: rec.itemId,
        anchorOrder: rec.anchorOrder,
        anchorLabel: rec.anchorLabel,
        source: rec.source,
        activitySessionId: rec.activitySessionId,
        locked,
        body: locked ? null : rec.body,
        createdAt: rec.createdAt,
      };
    });

    return {
      item: summary.item,
      participants: summary.participants,
      notes,
      plots,
    };
  }

  /** 手改作品客观资料：改动过的字段自动进入 locked_fields_json，以后 TMDB 补全永不覆盖 */
  patchItem(
    itemId: string,
    patch: {
      title?: string;
      subtitle?: string | null;
      creator?: string | null;
      year?: number | null;
      overview?: string | null;
      tags?: string[];
      externalRef?: string | null;
      memoryThreadPath?: string | null;
      meta?: Partial<HubScreenMeta>;
    },
  ): HubItemRecord {
    const existing = this.getItemById(itemId);
    if (!existing) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }
    const locked = new Set(existing.lockedFields);
    let title = existing.title;
    let subtitle = existing.subtitle;
    let creator = existing.creator;
    let year = existing.year;
    let overview = existing.overview;
    let tags = existing.tags;
    let externalRef = existing.externalRef;
    let memoryThreadPath = existing.memoryThreadPath;
    let meta = { ...existing.meta };

    if (patch.title !== undefined) {
      const t = patch.title.trim();
      if (!t) throw new HubError("INVALID_TITLE", "作品标题不能为空", 400);
      title = t;
      locked.add("title");
    }
    if (patch.subtitle !== undefined) {
      subtitle = typeof patch.subtitle === "string" && patch.subtitle.trim() ? patch.subtitle.trim() : null;
      locked.add("subtitle");
    }
    if (patch.creator !== undefined) {
      creator = typeof patch.creator === "string" && patch.creator.trim() ? patch.creator.trim() : null;
      locked.add("creator");
    }
    if (patch.year !== undefined) {
      year =
        typeof patch.year === "number" && Number.isFinite(patch.year) && patch.year >= 1880 && patch.year <= 2100
          ? Math.floor(patch.year)
          : null;
      locked.add("year");
    }
    if (patch.overview !== undefined) {
      overview = typeof patch.overview === "string" && patch.overview.trim() ? patch.overview.trim() : null;
      locked.add("overview");
    }
    if (patch.tags !== undefined && Array.isArray(patch.tags)) {
      tags = patch.tags
        .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        .map((t) => t.trim());
      locked.add("tags");
    }
    if (patch.externalRef !== undefined) {
      externalRef =
        typeof patch.externalRef === "string" && patch.externalRef.trim() ? patch.externalRef.trim() : null;
      locked.add("external_ref");
    }
    if (patch.memoryThreadPath !== undefined) {
      memoryThreadPath =
        typeof patch.memoryThreadPath === "string" && patch.memoryThreadPath.trim()
          ? patch.memoryThreadPath.trim()
          : null;
    }
    if (patch.meta && typeof patch.meta === "object" && !Array.isArray(patch.meta)) {
      meta = { ...meta, ...patch.meta };
    }

    const nowMs = this.deps.clock.now();
    this.deps.db
      .query(
        `UPDATE hub_items
         SET title = ?, subtitle = ?, creator = ?, year = ?, overview = ?,
             tags_json = ?, external_ref = ?, memory_thread_path = ?,
             meta_json = ?, match_key = ?, locked_fields_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        title,
        subtitle,
        creator,
        year,
        overview,
        JSON.stringify(tags),
        externalRef,
        memoryThreadPath,
        JSON.stringify(meta),
        normalizeMatchKey(title),
        JSON.stringify(Array.from(locked)),
        nowMs,
        itemId,
      );

    this.deps.onUpdated?.(itemId);
    return this.getItemById(itemId)!;
  }

  deleteItem(itemId: string): boolean {
    const existing = this.getItemById(itemId);
    if (!existing) return false;
    this.cancelInFlightEnrich(itemId, "ITEM_DELETED");
    const plotRows = this.deps.db
      .query("SELECT id FROM hub_plot_entries WHERE item_id = ?")
      .all(itemId) as Array<{ id: string }>;
    for (const p of plotRows) {
      const ac = this.resynthControllers.get(p.id);
      if (ac) {
        ac.abort(new Error("ITEM_DELETED"));
        this.resynthControllers.delete(p.id);
      }
    }
    this.deps.db.query("DELETE FROM hub_items WHERE id = ?").run(itemId);
    this.deps.onUpdated?.(itemId);
    return true;
  }

  // ── TMDB 异步/同步客观资料补全 ───────────────────────────────────────────

  private cancelInFlightEnrich(itemId: string, reason: string): number {
    const nextSeq = (this.enrichSeq.get(itemId) ?? 0) + 1;
    this.enrichSeq.set(itemId, nextSeq);
    const prevAc = this.enrichControllers.get(itemId);
    if (prevAc) {
      prevAc.abort(new Error(reason));
      this.enrichControllers.delete(itemId);
    }
    return nextSeq;
  }

  private scheduleEnrich(
    itemId: string,
    opts?: { tmdbId?: number; mediaType?: "tv" | "movie" },
  ): void {
    const job = this.enrichItem(itemId, opts).catch(() => null);
    this.inFlightEnrich.set(itemId, job);
    void job.finally(() => {
      if (this.inFlightEnrich.get(itemId) === job) {
        this.inFlightEnrich.delete(itemId);
      }
    });
  }

  async enrichItem(
    itemId: string,
    opts: { tmdbId?: number; mediaType?: "tv" | "movie"; signal?: AbortSignal } = {},
  ): Promise<HubItemRecord | null> {
    if (
      opts.tmdbId !== undefined &&
      (!Number.isInteger(opts.tmdbId) || opts.tmdbId <= 0)
    ) {
      throw new HubError("INVALID_TMDB_ID", "tmdbId 须为正整数", 400);
    }
    const existing = this.getItemById(itemId);
    if (!existing) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }

    // 中止同一作品更早的在途补全，用单调序号彻底防止先发后至覆盖手动匹配或留下孤儿海报
    const mySeq = this.cancelInFlightEnrich(itemId, "ENRICH_SUPERSEDED");
    const localAc = new AbortController();
    this.enrichControllers.set(itemId, localAc);
    const onParentAbort = () => localAc.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) localAc.abort(opts.signal.reason);
      else opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }

    const isStillCurrent = () =>
      !this.stopped &&
      !localAc.signal.aborted &&
      this.enrichSeq.get(itemId) === mySeq;

    try {
      const apiKey = await this.readTmdbApiKey();
      if (!isStillCurrent()) return this.getItemById(itemId);
      if (!apiKey) {
        if (this.getItemById(itemId)) this.setEnrichStatus(itemId, "no_key");
        return this.getItemById(itemId);
      }

      this.setEnrichStatus(itemId, "pending");
      const reqCtx = {
        apiKey,
        config: this.getHubConfig().tmdb,
        fetchImpl: this.deps.fetchImpl,
        signal: localAc.signal,
      };

      let mediaType = opts.mediaType;
      let tmdbId = opts.tmdbId;
      if (!mediaType || !tmdbId) {
        const candidates = await searchTmdbMulti(existing.title, reqCtx);
        if (!isStillCurrent()) return this.getItemById(itemId);
        const best = pickBestTmdbCandidate(existing.title, candidates);
        if (!best) {
          if (this.getItemById(itemId)) this.setEnrichStatus(itemId, "not_found");
          return this.getItemById(itemId);
        }
        mediaType = best.mediaType;
        tmdbId = best.tmdbId;
      }

      const details = await fetchTmdbDetails(mediaType, tmdbId, reqCtx);
      if (!isStillCurrent()) return this.getItemById(itemId);
      const beforePoster = this.getItemById(itemId);
      if (!beforePoster) return null;

      let downloadedCoverHash: string | null = null;
      if (!beforePoster.lockedFields.includes("cover_media_hash") && details.posterPath) {
        downloadedCoverHash = await downloadTmdbPoster(
          details.posterPath,
          this.deps.media,
          this.deps.clock.now(),
          reqCtx,
        );
      }

      // 海报下载完成后再次校验序号与记录存活，防止中途删除或被新匹配取代
      if (!isStillCurrent()) return this.getItemById(itemId);
      const latest = this.getItemById(itemId);
      if (!latest) return null;
      const locked = new Set(latest.lockedFields);

      const coverMediaHash =
        !locked.has("cover_media_hash") && downloadedCoverHash
          ? downloadedCoverHash
          : latest.coverMediaHash;

      const nextTitle = !locked.has("title") && details.title ? details.title : latest.title;
      const nextSubtitle = !locked.has("subtitle") ? details.subtitle : latest.subtitle;
      const nextCreator = !locked.has("creator") ? details.creator : latest.creator;
      const nextYear = !locked.has("year") ? details.year : latest.year;
      const nextOverview = !locked.has("overview") ? details.overview : latest.overview;
      const nextTags = !locked.has("tags") && details.tags.length > 0 ? details.tags : latest.tags;
      const nextExternalRef = !locked.has("external_ref") ? details.externalRef : latest.externalRef;

      // 切换影视类型（如剧集改配电影）时清除旧 TMDB 专属字段，仅保留伴看 verifiedCharacters 等非 TMDB 信息
      const cleanedPrevMeta: HubScreenMeta = { ...latest.meta };
      delete cleanedPrevMeta.mediaType;
      delete cleanedPrevMeta.tmdbId;
      delete cleanedPrevMeta.cast;
      delete cleanedPrevMeta.seasons;
      delete cleanedPrevMeta.episodes;
      delete cleanedPrevMeta.runtimeMin;
      const mergedMeta: HubScreenMeta = {
        ...cleanedPrevMeta,
        ...details.meta,
      };
      const nowMs = this.deps.clock.now();

      this.deps.db
        .query(
          `UPDATE hub_items
           SET title = ?, subtitle = ?, creator = ?, year = ?, overview = ?,
               cover_media_hash = ?, tags_json = ?, external_ref = ?,
               meta_json = ?, match_key = ?, enrich_status = 'done', enriched_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextTitle,
          nextSubtitle,
          nextCreator,
          nextYear,
          nextOverview,
          coverMediaHash,
          JSON.stringify(nextTags),
          nextExternalRef,
          JSON.stringify(mergedMeta),
          normalizeMatchKey(nextTitle),
          nowMs,
          nowMs,
          itemId,
        );

      this.deps.onUpdated?.(itemId);
      return this.getItemById(itemId);
    } catch {
      // 被新补全取代、作品已删除或主动停机时绝不覆盖状态为 failed
      if (isStillCurrent() && this.getItemById(itemId)) {
        this.setEnrichStatus(itemId, "failed");
      }
      return this.getItemById(itemId);
    } finally {
      opts.signal?.removeEventListener("abort", onParentAbort);
      if (this.enrichControllers.get(itemId) === localAc) {
        this.enrichControllers.delete(itemId);
      }
    }
  }

  private setEnrichStatus(itemId: string, status: HubEnrichStatus): void {
    const nowMs = this.deps.clock.now();
    this.deps.db
      .query("UPDATE hub_items SET enrich_status = ?, updated_at = ? WHERE id = ?")
      .run(status, nowMs, itemId);
    this.deps.onUpdated?.(itemId);
  }

  // ── 双人参与状态与进度 ───────────────────────────────────────────────────

  getParticipant(itemId: string, actor: HubActor): HubParticipantRecord | null {
    const row = this.deps.db
      .query("SELECT * FROM hub_participants WHERE item_id = ? AND actor = ?")
      .get(itemId, actor) as HubParticipantRow | null;
    return row ? mapParticipantRow(row) : null;
  }

  upsertParticipant(
    itemId: string,
    actor: HubActor,
    patch: {
      status?: HubParticipantStatus;
      mode?: HubParticipantMode;
      season?: number;
      episode?: number;
      positionSec?: number;
      progressValue?: number;
      progressMax?: number | null;
      progressLabel?: string | null;
      stance?: HubStance | null;
      impression?: string | null;
      recommendedBy?: HubActor | null;
      recommendationNote?: string | null;
    },
  ): HubParticipantRecord {
    const item = this.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }
    const existing = this.getParticipant(itemId, actor);
    const status = patch.status ?? existing?.status ?? "want";
    if (!isValidParticipantStatus(status)) {
      throw new HubError("INVALID_STATUS", `无效状态：${String(status)}`, 400);
    }
    if (patch.stance !== undefined && patch.stance !== null && !isValidStance(patch.stance)) {
      throw new HubError("INVALID_STANCE", `无效态度标签：${String(patch.stance)}`, 400);
    }

    const mode: HubParticipantMode =
      patch.mode === "together" || patch.mode === "solo"
        ? patch.mode
        : existing?.mode ?? "solo";

    let progressValue = existing?.progressValue ?? 0;
    let progressLabel = existing?.progressLabel ?? null;
    if (
      patch.season !== undefined ||
      patch.episode !== undefined ||
      patch.positionSec !== undefined
    ) {
      const parsed = parseScreenProgress({
        title: item.title,
        season: patch.season,
        episode: patch.episode,
        positionSec: patch.positionSec,
      });
      progressValue = parsed.progressValue;
      progressLabel = patch.progressLabel !== undefined ? patch.progressLabel : parsed.progressLabel || null;
    } else {
      if (typeof patch.progressValue === "number" && Number.isFinite(patch.progressValue) && patch.progressValue >= 0) {
        progressValue = Math.floor(patch.progressValue);
      }
      if (patch.progressLabel !== undefined) {
        progressLabel =
          typeof patch.progressLabel === "string" && patch.progressLabel.trim()
            ? patch.progressLabel.trim().slice(0, 80)
            : null;
        // 未显式传 progressValue 时，严格按新的进度标签重算坐标：清空或无集数/时间戳文本时归零，防止防剧透进度卡在高位
        if (patch.progressValue === undefined) {
          if (!progressLabel) {
            progressValue = 0;
          } else {
            const parsed = parseScreenProgress({
              title: item.title,
              progress: progressLabel,
              episodeTitle: progressLabel,
            });
            progressValue = parsed.progressValue;
          }
        }
      }
    }

    const progressMax =
      patch.progressMax !== undefined
        ? typeof patch.progressMax === "number" && Number.isFinite(patch.progressMax)
          ? Math.floor(patch.progressMax)
          : null
        : existing?.progressMax ?? null;

    const stance = patch.stance !== undefined ? patch.stance : existing?.stance ?? null;
    const impression =
      patch.impression !== undefined
        ? typeof patch.impression === "string" && patch.impression.trim()
          ? redactSecrets(patch.impression.trim()).text.slice(0, 500)
          : null
        : existing?.impression ?? null;

    const recommendedBy =
      patch.recommendedBy !== undefined
        ? patch.recommendedBy
        : existing?.recommendedBy ?? null;
    const recommendationNote =
      patch.recommendationNote !== undefined
        ? typeof patch.recommendationNote === "string" && patch.recommendationNote.trim()
          ? redactSecrets(patch.recommendationNote.trim()).text.slice(0, 300)
          : null
        : existing?.recommendationNote ?? null;

    const nowMs = this.deps.clock.now();
    const startedAt =
      existing?.startedAt ??
      (status === "doing" || status === "done" ? nowMs : null);
    const finishedAt =
      status === "done"
        ? existing?.finishedAt ?? nowMs
        : status === "want" || status === "doing"
          ? null
          : existing?.finishedAt ?? null;

    this.deps.db
      .query(
        `INSERT INTO hub_participants
         (item_id, actor, status, mode, progress_unit, progress_value, progress_max, progress_label, stance, impression, recommended_by, recommendation_note, started_at, finished_at, updated_at)
         VALUES (?, ?, ?, ?, 'episode_sec', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id, actor) DO UPDATE SET
           status = excluded.status,
           mode = excluded.mode,
           progress_unit = excluded.progress_unit,
           progress_value = excluded.progress_value,
           progress_max = excluded.progress_max,
           progress_label = excluded.progress_label,
           stance = excluded.stance,
           impression = excluded.impression,
           recommended_by = excluded.recommended_by,
           recommendation_note = excluded.recommendation_note,
           started_at = excluded.started_at,
           finished_at = excluded.finished_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        itemId,
        actor,
        status,
        mode,
        progressValue,
        progressMax,
        progressLabel,
        stance,
        impression,
        recommendedBy,
        recommendationNote,
        startedAt,
        finishedAt,
        nowMs,
      );

    this.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(nowMs, itemId);
    this.deps.onUpdated?.(itemId);
    return this.getParticipant(itemId, actor)!;
  }

  // ── 批注 / 摘录 与 双向防剧透拆阅 ────────────────────────────────────────

  addNote(
    itemId: string,
    actor: HubActor,
    input: {
      noteType?: HubNoteType;
      body: string;
      quoteText?: string | null;
      anchorOrder?: number;
      anchorLabel?: string | null;
      season?: number;
      episode?: number;
      positionSec?: number;
      spoilerGuard?: boolean;
    },
  ): HubNoteRecord {
    const item = this.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }
    const body = redactSecrets((input.body ?? "").trim()).text;
    if (!body) {
      throw new HubError("EMPTY_NOTE", "批注正文不能为空", 400);
    }
    const noteType: HubNoteType = input.noteType ?? "note";
    if (!isValidNoteType(noteType)) {
      throw new HubError("INVALID_NOTE_TYPE", `无效批注类型：${String(noteType)}`, 400);
    }
    const quoteText =
      typeof input.quoteText === "string" && input.quoteText.trim()
        ? redactSecrets(input.quoteText.trim()).text.slice(0, 600)
        : null;

    const actorPart = this.getParticipant(itemId, actor);
    let anchorOrder = 0;
    let anchorLabel: string | null = null;

    if (
      input.season !== undefined ||
      input.episode !== undefined ||
      input.positionSec !== undefined
    ) {
      const parsed = parseScreenProgress({
        title: item.title,
        season: input.season,
        episode: input.episode,
        positionSec: input.positionSec,
      });
      anchorOrder = parsed.progressValue;
      anchorLabel = input.anchorLabel?.trim() || parsed.progressLabel || null;
    } else if (typeof input.anchorOrder === "number" && Number.isFinite(input.anchorOrder) && input.anchorOrder >= 0) {
      anchorOrder = Math.floor(input.anchorOrder);
      anchorLabel = input.anchorLabel?.trim() || null;
    } else if (input.anchorLabel && input.anchorLabel.trim()) {
      anchorLabel = input.anchorLabel.trim().slice(0, 80);
      const parsed = parseScreenProgress({ title: item.title, episodeTitle: anchorLabel, progress: anchorLabel });
      anchorOrder = parsed.progressValue;
    } else if (actorPart && actorPart.progressValue > 0) {
      anchorOrder = actorPart.progressValue;
      anchorLabel = actorPart.progressLabel;
    }

    const spoilerGuard =
      typeof input.spoilerGuard === "boolean" ? input.spoilerGuard : anchorOrder > 0;

    const nowMs = this.deps.clock.now();
    const id = ulid(nowMs);
    this.deps.db
      .query(
        `INSERT INTO hub_notes
         (id, item_id, actor, note_type, anchor_order, anchor_label, quote_text, body, spoiler_guard, opened_by_other_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        id,
        itemId,
        actor,
        noteType,
        anchorOrder,
        anchorLabel,
        quoteText,
        body.slice(0, 4000),
        spoilerGuard ? 1 : 0,
        nowMs,
        nowMs,
      );

    this.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(nowMs, itemId);
    this.deps.onUpdated?.(itemId);
    const row = this.deps.db.query("SELECT * FROM hub_notes WHERE id = ?").get(id) as HubNoteRow;
    return mapNoteRow(row);
  }

  updateNote(
    itemId: string,
    noteId: string,
    actor: HubActor,
    patch: {
      body?: string;
      quoteText?: string | null;
      anchorOrder?: number;
      anchorLabel?: string | null;
      spoilerGuard?: boolean;
    },
  ): HubNoteRecord {
    const row = this.deps.db
      .query("SELECT * FROM hub_notes WHERE id = ? AND item_id = ?")
      .get(noteId, itemId) as HubNoteRow | null;
    if (!row) {
      throw new HubError("NOTE_NOT_FOUND", "找不到这条批注", 404);
    }
    if (row.actor !== actor) {
      throw new HubError("FORBIDDEN", "只能修改自己写的批注", 403);
    }
    const existing = mapNoteRow(row);
    const body =
      patch.body !== undefined ? redactSecrets(patch.body.trim()).text.slice(0, 4000) : existing.body;
    if (!body) {
      throw new HubError("EMPTY_NOTE", "批注正文不能为空", 400);
    }
    const quoteText =
      patch.quoteText !== undefined
        ? typeof patch.quoteText === "string" && patch.quoteText.trim()
          ? redactSecrets(patch.quoteText.trim()).text.slice(0, 600)
          : null
        : existing.quoteText;
    const anchorLabel =
      patch.anchorLabel !== undefined
        ? typeof patch.anchorLabel === "string" && patch.anchorLabel.trim()
          ? patch.anchorLabel.trim().slice(0, 80)
          : null
        : existing.anchorLabel;
    let anchorOrder = existing.anchorOrder;
    if (
      typeof patch.anchorOrder === "number" &&
      Number.isFinite(patch.anchorOrder) &&
      patch.anchorOrder >= 0
    ) {
      anchorOrder = Math.floor(patch.anchorOrder);
    } else if (patch.anchorLabel !== undefined) {
      // 修改或清空位置标签时同步重算防剧透坐标，避免 S1E01 改为 S1E08 后仍沿用旧坐标漏剧透
      if (!anchorLabel) {
        anchorOrder = 0;
      } else {
        const item = this.getItemById(itemId);
        const parsed = parseScreenProgress({
          title: item?.title,
          episodeTitle: anchorLabel,
          progress: anchorLabel,
        });
        anchorOrder = parsed.progressValue;
      }
    }
    const spoilerGuard =
      typeof patch.spoilerGuard === "boolean" ? patch.spoilerGuard : existing.spoilerGuard;

    const nowMs = this.deps.clock.now();
    this.deps.db
      .query(
        `UPDATE hub_notes
         SET body = ?, quote_text = ?, anchor_order = ?, anchor_label = ?, spoiler_guard = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(body, quoteText, anchorOrder, anchorLabel, spoilerGuard ? 1 : 0, nowMs, noteId);
    this.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(nowMs, itemId);
    this.deps.onUpdated?.(itemId);
    const updated = this.deps.db.query("SELECT * FROM hub_notes WHERE id = ?").get(noteId) as HubNoteRow;
    return mapNoteRow(updated);
  }

  deleteNote(itemId: string, noteId: string, actor: HubActor): boolean {
    const row = this.deps.db
      .query("SELECT * FROM hub_notes WHERE id = ? AND item_id = ?")
      .get(noteId, itemId) as HubNoteRow | null;
    if (!row) return false;
    if (row.actor !== actor) {
      throw new HubError("FORBIDDEN", "只能删除自己写的批注", 403);
    }
    this.deps.db.query("DELETE FROM hub_notes WHERE id = ?").run(noteId);
    this.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(this.deps.clock.now(), itemId);
    this.deps.onUpdated?.(itemId);
    return true;
  }

  /** 显式拆阅对方一条剧透折叠批注：写 opened_by_other_at 回执并返回全文 */
  openNote(itemId: string, noteId: string, viewer: HubActor): HubNoteView {
    const row = this.deps.db
      .query("SELECT * FROM hub_notes WHERE id = ? AND item_id = ?")
      .get(noteId, itemId) as HubNoteRow | null;
    if (!row) {
      throw new HubError("NOTE_NOT_FOUND", "找不到这条批注", 404);
    }
    let rec = mapNoteRow(row);
    if (rec.actor !== viewer && rec.openedByOtherAt === null) {
      const nowMs = this.deps.clock.now();
      this.deps.db
        .query("UPDATE hub_notes SET opened_by_other_at = ?, updated_at = ? WHERE id = ?")
        .run(nowMs, nowMs, noteId);
      rec = { ...rec, openedByOtherAt: nowMs, updatedAt: nowMs };
      this.deps.onUpdated?.(itemId);
    }
    return {
      id: rec.id,
      itemId: rec.itemId,
      actor: rec.actor,
      noteType: rec.noteType,
      anchorOrder: rec.anchorOrder,
      anchorLabel: rec.anchorLabel,
      spoilerGuard: rec.spoilerGuard,
      locked: false,
      quoteText: rec.quoteText,
      body: rec.body,
      openedByOtherAt: rec.openedByOtherAt,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    };
  }

  /** 单次提前展开一条剧透折叠的分集剧情（不留回执） */
  revealPlot(itemId: string, plotId: string): HubPlotEntryView {
    const row = this.deps.db
      .query("SELECT * FROM hub_plot_entries WHERE id = ? AND item_id = ?")
      .get(plotId, itemId) as HubPlotRow | null;
    if (!row) {
      throw new HubError("PLOT_NOT_FOUND", "找不到这条分集剧情", 404);
    }
    const rec = mapPlotRow(row);
    return {
      id: rec.id,
      itemId: rec.itemId,
      anchorOrder: rec.anchorOrder,
      anchorLabel: rec.anchorLabel,
      source: rec.source,
      activitySessionId: rec.activitySessionId,
      locked: false,
      body: rec.body,
      createdAt: rec.createdAt,
    };
  }

  /** 读取一场伴看会话的原始标题、起止事件边界与兜底集号/进度 */
  private readSessionPlotContext(
    sessionId: string,
    itemTitle: string,
  ): {
    sessionTitle: string;
    startEventId: string | null;
    endEventId: string | null;
    fallbackProgressValue: number;
    fallbackEpisodeLabel: string;
  } {
    let fallbackProgressValue = 0;
    let fallbackEpisodeLabel = "正片";
    let sessionTitle = itemTitle;
    const sessionRow = this.deps.db
      .query("SELECT start_event_id, end_event_id, title, metadata FROM activity_sessions WHERE id = ?")
      .get(sessionId) as {
      start_event_id: string | null;
      end_event_id: string | null;
      title: string;
      metadata: string | null;
    } | null;
    if (sessionRow) {
      let meta: Record<string, unknown> | null = null;
      if (sessionRow.metadata) {
        try {
          const parsedMeta = JSON.parse(sessionRow.metadata);
          if (parsedMeta && typeof parsedMeta === "object" && !Array.isArray(parsedMeta)) {
            meta = parsedMeta as Record<string, unknown>;
          }
        } catch {
          // 忽略损坏 metadata
        }
      }
      const metaDrama = typeof meta?.dramaName === "string" ? meta.dramaName.trim() : "";
      const rowTitle = sessionRow.title?.trim() ?? "";
      sessionTitle = metaDrama || rowTitle || itemTitle;
      if (meta) {
        const parsed = parseScreenProgress({
          title: sessionTitle,
          season: typeof meta.season === "number" ? meta.season : undefined,
          episode: typeof meta.episode === "number" ? meta.episode : undefined,
          episodeTitle: typeof meta.episodeTitle === "string" ? meta.episodeTitle : undefined,
          progress: typeof meta.progress === "string" ? meta.progress : undefined,
          positionSec: typeof meta.positionSec === "number" ? meta.positionSec : undefined,
        });
        fallbackProgressValue = parsed.progressValue;
        fallbackEpisodeLabel = parsed.episodeGroupLabel;
      }
    }
    return {
      sessionTitle,
      startEventId: sessionRow?.start_event_id ?? null,
      endEventId: sessionRow?.end_event_id ?? null,
      fallbackProgressValue,
      fallbackEpisodeLabel,
    };
  }

  /**
   * 手动从原场伴看记录重新总结单条分集剧情：
   * - 直接读取 events 里的完整原始片段重算（绝不拿已截断的实录正文二次压缩）
   * - 仅在 digest 模型成功返回非空摘要时覆盖 body 与 source='cinema_digest'，失败保留原样并返错
   */
  async resynthesizePlot(
    itemId: string,
    plotId: string,
    opts: { signal?: AbortSignal; viewer?: HubActor } = {},
  ): Promise<HubPlotEntryView> {
    const item = this.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }
    const row = this.deps.db
      .query("SELECT * FROM hub_plot_entries WHERE id = ? AND item_id = ?")
      .get(plotId, itemId) as HubPlotRow | null;
    if (!row) {
      throw new HubError("PLOT_NOT_FOUND", "找不到这条分集剧情", 404);
    }
    if (this.resynthControllers.has(plotId)) {
      throw new HubError("PLOT_RESYNTH_IN_PROGRESS", "该集剧情正在重新总结中，请稍候", 409);
    }
    if (!this.deps.synthesizePlot || (this.deps.isDigestConfigured && !this.deps.isDigestConfigured())) {
      throw new HubError("DIGEST_NOT_CONFIGURED", "尚未配置摘要模型（请先在设置中配置 digest 槽位）", 400);
    }
    const sessionId = row.activity_session_id?.trim();
    if (!sessionId) {
      throw new HubError("PLOT_SOURCE_NOT_FOUND", "这条分集剧情缺少关联伴看场次，无法重新总结", 400);
    }

    const sessionCtx = this.readSessionPlotContext(sessionId, item.title);
    let groups = collectCinemaSessionPlotGroups(this.deps.db, {
      activitySessionId: sessionId,
      title: item.title,
      sinceEventId: sessionCtx.startEventId,
      untilEventId: sessionCtx.endEventId,
      fallbackProgressValue: sessionCtx.fallbackProgressValue,
      fallbackEpisodeLabel: sessionCtx.fallbackEpisodeLabel,
    });
    let matched = groups.find((g) => g.anchorLabel === row.anchor_label);
    // 若作品后来被 TMDB 补全或手改过标题，回退按原伴看会话标题匹配一次，避免正片标签失配
    if ((!matched || matched.snippets.length === 0) && sessionCtx.sessionTitle !== item.title) {
      groups = collectCinemaSessionPlotGroups(this.deps.db, {
        activitySessionId: sessionId,
        title: sessionCtx.sessionTitle,
        sinceEventId: sessionCtx.startEventId,
        untilEventId: sessionCtx.endEventId,
        fallbackProgressValue: sessionCtx.fallbackProgressValue,
        fallbackEpisodeLabel: sessionCtx.fallbackEpisodeLabel,
      });
      matched = groups.find((g) => g.anchorLabel === row.anchor_label);
    }
    if (!matched || matched.snippets.length === 0) {
      throw new HubError("PLOT_SOURCE_EMPTY", "找不到该集对应的原始伴看记录，无法重新总结", 400);
    }

    const localAc = new AbortController();
    this.resynthControllers.set(plotId, localAc);
    const onParentAbort = () => localAc.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) localAc.abort(opts.signal.reason);
      else opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }

    let merged: string | null = null;
    try {
      merged = await this.deps.synthesizePlot({
        title: item.title,
        anchorLabel: row.anchor_label,
        snippets: matched.snippets,
        verifiedCharacters: item.meta.verifiedCharacters,
        signal: localAc.signal,
      });
    } catch {
      merged = null;
    } finally {
      opts.signal?.removeEventListener("abort", onParentAbort);
      if (this.resynthControllers.get(plotId) === localAc) {
        this.resynthControllers.delete(plotId);
      }
    }

    if (this.stopped || localAc.signal.aborted) {
      throw new HubError("PLOT_RESYNTH_ABORTED", "重新总结已取消", 502);
    }
    const cleaned = merged?.trim() ?? "";
    if (!cleaned) {
      throw new HubError("PLOT_SYNTHESIS_FAILED", "重新总结失败：摘要模型超时或返回错误，已保留原内容", 502);
    }

    const nextAnchorOrder = Math.max(row.anchor_order, matched.anchorOrder);
    const updateRes = this.deps.db
      .query(
        `UPDATE hub_plot_entries
         SET body = ?, source = 'cinema_digest', anchor_order = ?
         WHERE id = ? AND item_id = ?`,
      )
      .run(cleaned, nextAnchorOrder, plotId, itemId);
    if (updateRes.changes === 0) {
      throw new HubError("PLOT_NOT_FOUND", "找不到这条分集剧情（可能已被删除）", 404);
    }

    const nowMs = this.deps.clock.now();
    this.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(nowMs, itemId);
    this.deps.onUpdated?.(itemId);

    const updatedRow = this.deps.db
      .query("SELECT * FROM hub_plot_entries WHERE id = ? AND item_id = ?")
      .get(plotId, itemId) as HubPlotRow;
    const rec = mapPlotRow(updatedRow);
    const viewer = opts.viewer ?? "user";
    const viewerPart = this.getParticipant(itemId, viewer);
    const locked = isSpoilerLocked({
      viewer: viewerPart,
      anchorOrder: rec.anchorOrder,
      spoilerGuard: true,
      isOwn: false,
    });
    return {
      id: rec.id,
      itemId: rec.itemId,
      anchorOrder: rec.anchorOrder,
      anchorLabel: rec.anchorLabel,
      source: rec.source,
      activitySessionId: rec.activitySessionId,
      locked,
      body: locked ? null : rec.body,
      createdAt: rec.createdAt,
    };
  }

  /** 删除单条分集剧情（不动原始 events 伴看记录） */
  deletePlot(itemId: string, plotId: string): boolean {
    const existing = this.deps.db
      .query("SELECT id FROM hub_plot_entries WHERE id = ? AND item_id = ?")
      .get(plotId, itemId) as { id: string } | null;
    if (!existing) return false;
    const ac = this.resynthControllers.get(plotId);
    if (ac) {
      ac.abort(new Error("PLOT_DELETED"));
      this.resynthControllers.delete(plotId);
    }
    this.deps.db
      .query("DELETE FROM hub_plot_entries WHERE id = ? AND item_id = ?")
      .run(plotId, itemId);
    this.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(this.deps.clock.now(), itemId);
    this.deps.onUpdated?.(itemId);
    return true;
  }

  // ── Cinema 伴看联动：自动建档、推进双人进度、结束后合成分集剧情 ──────────

  syncCinemaSession(session: ActivitySessionView | null): HubItemRecord | null {
    if (!session || session.slug !== "cinema" || !this.isEnabled()) return null;
    const meta = session.metadata ?? {};
    const dramaName = typeof meta.dramaName === "string" ? meta.dramaName.trim() : "";
    const rawTitle = dramaName || (session.title ?? "").trim();
    if (isPlaceholderCinemaTitle(rawTitle)) return null;

    let item = this.findItemByTitle("screen", rawTitle);
    if (!item) {
      const created = this.createItem({
        kind: "screen",
        title: rawTitle,
        createdBy: "user",
        autoEnrich: true,
      });
      item = created.item;
    }

    const nowMs = this.deps.clock.now();
    this.deps.db
      .query(
        `INSERT INTO hub_activity_links (activity_session_id, item_id, plot_status, created_at, updated_at)
         VALUES (?, ?, 'none', ?, ?)
         ON CONFLICT(activity_session_id) DO UPDATE SET item_id = excluded.item_id, updated_at = excluded.updated_at`,
      )
      .run(session.id, item.id, nowMs, nowMs);

    // 复用伴看已核实角色名单存入 meta.verifiedCharacters（不动 locked_fields）
    if (Array.isArray(meta.characters) && meta.characters.length > 0) {
      const names = (meta.characters as Array<{ name?: unknown }>)
        .map((c) => (c && typeof c.name === "string" ? c.name.trim() : ""))
        .filter((n) => n.length > 0)
        .slice(0, 20);
      if (names.length > 0) {
        const merged = Array.from(new Set([...(item.meta.verifiedCharacters ?? []), ...names])).slice(0, 24);
        const nextMeta: HubScreenMeta = { ...item.meta, verifiedCharacters: merged };
        this.deps.db
          .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify(nextMeta), nowMs, item.id);
      }
    }

    const rawParsed = parseScreenProgress({
      title: rawTitle,
      season: typeof meta.season === "number" ? meta.season : undefined,
      episode: typeof meta.episode === "number" ? meta.episode : undefined,
      episodeTitle: typeof meta.episodeTitle === "string" ? meta.episodeTitle : undefined,
      progress: typeof meta.progress === "string" ? meta.progress : undefined,
      positionSec: typeof meta.positionSec === "number" ? meta.positionSec : undefined,
      durationSec: typeof meta.durationSec === "number" ? meta.durationSec : undefined,
    });

    // 仅明确为电影且本轮无分集号时，按片长 ≥ 90% 自动标看过；避免剧集缺集号快照时把整部剧误标成 done
    const isMovieLike =
      item.meta.mediaType === "movie" && rawParsed.season === 0 && rawParsed.episode === 0;
    const knownDurationSec =
      rawParsed.durationSec ??
      (typeof item.meta.runtimeMin === "number" && item.meta.runtimeMin > 0
        ? item.meta.runtimeMin * 60
        : undefined);
    // 若秒数明显超出已知电影片长（如凌晨挂钟时间或异常 OCR 误报），退回无秒数进度，绝不锁死 progress_value 或误判看过
    const secExceedsMovieRuntime =
      isMovieLike &&
      typeof knownDurationSec === "number" &&
      knownDurationSec > 0 &&
      rawParsed.sec > Math.max(knownDurationSec * 1.25, knownDurationSec + 600);
    const parsed = secExceedsMovieRuntime
      ? parseScreenProgress({
          title: rawTitle,
          season: rawParsed.season,
          episode: rawParsed.episode,
          episodeTitle: typeof meta.episodeTitle === "string" ? meta.episodeTitle : undefined,
          durationSec: rawParsed.durationSec,
        })
      : rawParsed;
    const movieCompleted =
      isMovieLike &&
      typeof knownDurationSec === "number" &&
      knownDurationSec > 0 &&
      parsed.sec > 0 &&
      parsed.sec / knownDurationSec >= 0.9 &&
      parsed.sec <= Math.max(knownDurationSec * 1.25, knownDurationSec + 600);

    for (const actor of ["user", "resident"] as const) {
      const existing = this.getParticipant(item.id, actor);
      const prevValue = existing?.progressValue ?? 0;
      const nextValue = Math.max(prevValue, parsed.progressValue);
      const nextLabel =
        parsed.progressValue >= prevValue && parsed.progressLabel
          ? parsed.progressLabel
          : existing?.progressLabel ?? (parsed.progressLabel || null);
      const nextStatus: HubParticipantStatus =
        existing?.status === "done" || movieCompleted ? "done" : "doing";

      this.upsertParticipant(item.id, actor, {
        status: nextStatus,
        mode: "together",
        progressValue: nextValue,
        progressLabel: nextLabel,
      });
    }

    return this.getItemById(item.id);
  }

  /** 伴看结束回调：安排延迟 plotDelaySec 秒后基于实录合成分集剧情 */
  onCinemaSessionEnded(summary: CinemaEndedSummary): void {
    if (!this.isEnabled() || this.stopped) return;

    let linkRow = this.deps.db
      .query("SELECT item_id FROM hub_activity_links WHERE activity_session_id = ?")
      .get(summary.sessionId) as { item_id: string } | null;

    if (!linkRow && !isPlaceholderCinemaTitle(summary.title)) {
      let item = this.findItemByTitle("screen", summary.title);
      if (!item) {
        item = this.createItem({
          kind: "screen",
          title: summary.title,
          createdBy: "user",
          autoEnrich: true,
        }).item;
      }
      const nowMs = this.deps.clock.now();
      this.deps.db
        .query(
          `INSERT INTO hub_activity_links (activity_session_id, item_id, plot_status, created_at, updated_at)
           VALUES (?, ?, 'scheduled', ?, ?)
           ON CONFLICT(activity_session_id) DO UPDATE SET item_id = excluded.item_id, plot_status = 'scheduled', updated_at = excluded.updated_at`,
        )
        .run(summary.sessionId, item.id, nowMs, nowMs);
      linkRow = { item_id: item.id };
    }

    if (!linkRow) return;

    const nowMs = this.deps.clock.now();
    this.deps.db
      .query("UPDATE hub_activity_links SET plot_status = 'scheduled', updated_at = ? WHERE activity_session_id = ?")
      .run(nowMs, summary.sessionId);

    const prev = this.pendingPlotTimers.get(summary.sessionId);
    if (prev) clearTimeout(prev.timer);

    const delayMs = this.getHubConfig().plotDelaySec * 1000;
    const run = () => {
      this.pendingPlotTimers.delete(summary.sessionId);
      const job: Promise<void> = this.synthesizeSessionPlots(summary)
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          this.inFlightPlots.delete(summary.sessionId);
        });
      this.inFlightPlots.set(summary.sessionId, job);
    };

    if (delayMs <= 0) {
      const timer = setTimeout(run, 0);
      this.pendingPlotTimers.set(summary.sessionId, { timer, summary });
    } else {
      const timer = setTimeout(run, delayMs);
      this.pendingPlotTimers.set(summary.sessionId, { timer, summary });
    }
  }

  /** 立即执行某场伴看的分集剧情合成（幂等：同一场同一集只落一条） */
  async synthesizeSessionPlots(summary: CinemaEndedSummary): Promise<number> {
    const linkRow = this.deps.db
      .query("SELECT item_id FROM hub_activity_links WHERE activity_session_id = ?")
      .get(summary.sessionId) as { item_id: string } | null;
    if (!linkRow) return 0;

    const item = this.getItemById(linkRow.item_id);
    if (!item) return 0;

    // 读 activity_sessions 拿本场兜底分集与进度（防止某些 digest 快照没带 episodeTitle）
    const sessionCtx = this.readSessionPlotContext(summary.sessionId, item.title);

    const groups = collectCinemaSessionPlotGroups(this.deps.db, {
      activitySessionId: summary.sessionId,
      title: item.title,
      sinceEventId: summary.sinceEventId ?? sessionCtx.startEventId,
      untilEventId: summary.untilEventId ?? sessionCtx.endEventId,
      fallbackProgressValue: sessionCtx.fallbackProgressValue,
      fallbackEpisodeLabel: sessionCtx.fallbackEpisodeLabel,
    });

    const nowMs = this.deps.clock.now();
    if (groups.length === 0) {
      this.deps.db
        .query("UPDATE hub_activity_links SET plot_status = 'empty', updated_at = ? WHERE activity_session_id = ?")
        .run(nowMs, summary.sessionId);
      return 0;
    }

    let inserted = 0;
    try {
      for (const group of groups) {
        const exists = this.deps.db
          .query(
            "SELECT id FROM hub_plot_entries WHERE activity_session_id = ? AND anchor_label = ?",
          )
          .get(summary.sessionId, group.anchorLabel);
        if (exists) continue;

        const built = await buildEpisodePlotBody({
          title: item.title,
          anchorLabel: group.anchorLabel,
          snippets: group.snippets,
          verifiedCharacters: item.meta.verifiedCharacters,
          synthesizer: this.deps.synthesizePlot,
        });
        if (!built) continue;

        const plotNow = this.deps.clock.now();
        this.deps.db
          .query(
            `INSERT OR IGNORE INTO hub_plot_entries
             (id, item_id, anchor_order, anchor_label, body, source, activity_session_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            ulid(plotNow),
            item.id,
            group.anchorOrder,
            group.anchorLabel,
            built.body,
            built.source,
            summary.sessionId,
            plotNow,
          );
        inserted += 1;
      }

      const doneAt = this.deps.clock.now();
      this.deps.db
        .query("UPDATE hub_activity_links SET plot_status = 'done', updated_at = ? WHERE activity_session_id = ?")
        .run(doneAt, summary.sessionId);
      if (inserted > 0) {
        this.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(doneAt, item.id);
        this.deps.onUpdated?.(item.id);
      }
      return inserted;
    } catch {
      this.deps.db
        .query("UPDATE hub_activity_links SET plot_status = 'failed', updated_at = ? WHERE activity_session_id = ?")
        .run(this.deps.clock.now(), summary.sessionId);
      return inserted;
    }
  }
}
