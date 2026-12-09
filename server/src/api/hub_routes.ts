import type { Hono } from "hono";
import type { HubService } from "../extensions/hub/service.ts";
import {
  HubError,
  isValidNoteType,
  isValidParticipantStatus,
  isValidStance,
  type HubActor,
  type HubItemKind,
  type HubParticipantMode,
} from "../extensions/hub/types.ts";

function hubErrorResponse(err: unknown) {
  if (err instanceof HubError) {
    return {
      status: err.status,
      body: { error: { code: err.code, message: err.message } },
    };
  }
  return {
    status: 500 as const,
    body: {
      error: {
        code: "HUB_ERROR",
        message: err instanceof Error ? err.message : "架子服务异常",
      },
    },
  };
}

async function parseJsonObject(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await c.req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function registerHubRoutes(app: Hono, hub: HubService): void {
  // hub.enabled = false 时统一拦截所有 /api/v1/hub/* 请求（契约 Spec 07 §7.1）
  app.use("/api/v1/hub/*", async (c, next) => {
    if (!hub.isEnabled()) {
      return c.json(
        { error: { code: "HUB_DISABLED", message: "架子功能已在设置中关闭" } },
        403,
      );
    }
    return next();
  });

  // ── 列表 ──
  app.get("/api/v1/hub/items", (c) => {
    try {
      const rawKind = (c.req.query("kind") ?? "screen").trim().toLowerCase();
      if (rawKind && rawKind !== "screen") {
        return c.json({ error: { code: "UNSUPPORTED_KIND", message: "当前仅支持影视（screen）" } }, 400);
      }
      const rawStatus = (c.req.query("status") ?? "").trim();
      const status = rawStatus && isValidParticipantStatus(rawStatus) ? rawStatus : undefined;
      const rawActor = (c.req.query("actor") ?? "").trim();
      const actor: HubActor | undefined =
        rawActor === "user" || rawActor === "resident" ? rawActor : undefined;
      const query = (c.req.query("q") ?? "").trim() || undefined;
      const rawLimit = Number(c.req.query("limit") ?? 100);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 100;
      const items = hub.listItems({ kind: "screen" as HubItemKind, status, actor, query, limit });
      return c.json({ items });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 新建作品 ──
  app.post("/api/v1/hub/items", async (c) => {
    const body = await parseJsonObject(c);
    if (!body) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    try {
      let tmdbId: number | undefined;
      if (body.tmdbId !== undefined && body.tmdbId !== null) {
        if (typeof body.tmdbId !== "number" || !Number.isInteger(body.tmdbId) || body.tmdbId <= 0) {
          return c.json({ error: { code: "INVALID_TMDB_ID", message: "tmdbId 须为正整数" } }, 400);
        }
        tmdbId = body.tmdbId;
      }
      const created = hub.createItem({
        kind: (typeof body.kind === "string" ? body.kind : "screen") as HubItemKind,
        title: typeof body.title === "string" ? body.title : "",
        subtitle: typeof body.subtitle === "string" ? body.subtitle : undefined,
        creator: typeof body.creator === "string" ? body.creator : undefined,
        year: typeof body.year === "number" ? body.year : undefined,
        overview: typeof body.overview === "string" ? body.overview : undefined,
        tags: Array.isArray(body.tags) ? (body.tags as string[]) : undefined,
        externalRef: typeof body.externalRef === "string" ? body.externalRef : undefined,
        memoryThreadPath: typeof body.memoryThreadPath === "string" ? body.memoryThreadPath : undefined,
        createdBy: "user",
        status: isValidParticipantStatus(body.status) ? body.status : undefined,
        tmdbId,
        mediaType: body.mediaType === "tv" || body.mediaType === "movie" ? body.mediaType : undefined,
        autoEnrich: typeof body.autoEnrich === "boolean" ? body.autoEnrich : true,
      });
      return c.json(created, 201);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 作品详情（按 User 视角过滤剧透） ──
  app.get("/api/v1/hub/items/:id", (c) => {
    try {
      const detail = hub.getItemDetail(c.req.param("id"), "user");
      return c.json(detail);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 手改客观资料（自动锁定改动字段） ──
  app.patch("/api/v1/hub/items/:id", async (c) => {
    const body = await parseJsonObject(c);
    if (!body) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    try {
      const updated = hub.patchItem(c.req.param("id"), {
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(body.subtitle === null || typeof body.subtitle === "string" ? { subtitle: body.subtitle as string | null } : {}),
        ...(body.creator === null || typeof body.creator === "string" ? { creator: body.creator as string | null } : {}),
        ...(body.year === null || typeof body.year === "number" ? { year: body.year as number | null } : {}),
        ...(body.overview === null || typeof body.overview === "string" ? { overview: body.overview as string | null } : {}),
        ...(Array.isArray(body.tags) ? { tags: body.tags as string[] } : {}),
        ...(body.externalRef === null || typeof body.externalRef === "string"
          ? { externalRef: body.externalRef as string | null }
          : {}),
        ...(body.memoryThreadPath === null || typeof body.memoryThreadPath === "string"
          ? { memoryThreadPath: body.memoryThreadPath as string | null }
          : {}),
      });
      return c.json({ item: updated });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 删除作品 ──
  app.delete("/api/v1/hub/items/:id", (c) => {
    try {
      const deleted = hub.deleteItem(c.req.param("id"));
      if (!deleted) {
        return c.json({ error: { code: "ITEM_NOT_FOUND", message: "架子上找不到这部作品" } }, 404);
      }
      return c.json({ ok: true });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 手动触发/重跑 TMDB 补全（可指定 tmdbId + mediaType） ──
  app.post("/api/v1/hub/items/:id/enrich", async (c) => {
    const body = (await parseJsonObject(c)) ?? {};
    try {
      let tmdbId: number | undefined;
      if (body.tmdbId !== undefined && body.tmdbId !== null) {
        if (typeof body.tmdbId !== "number" || !Number.isInteger(body.tmdbId) || body.tmdbId <= 0) {
          return c.json({ error: { code: "INVALID_TMDB_ID", message: "tmdbId 须为正整数" } }, 400);
        }
        tmdbId = body.tmdbId;
      }
      const mediaType = body.mediaType === "tv" || body.mediaType === "movie" ? body.mediaType : undefined;
      const item = await hub.enrichItem(c.req.param("id"), {
        tmdbId,
        mediaType,
        signal: c.req.raw.signal,
      });
      return c.json({ item });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── TMDB 候选搜索 ──
  app.get("/api/v1/hub/tmdb/search", async (c) => {
    const q = (c.req.query("q") ?? "").trim();
    if (!q) return c.json({ candidates: [] });
    try {
      const candidates = await hub.searchTmdb(q, c.req.raw.signal);
      return c.json({ candidates });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── TMDB Key 状态查询与写入/清除（仅存 0600 credentials.json） ──
  app.get("/api/v1/hub/tmdb-key", async (c) => {
    try {
      const status = await hub.getTmdbKeyStatus();
      return c.json(status);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.put("/api/v1/hub/tmdb-key", async (c) => {
    const body = await parseJsonObject(c);
    if (!body || !("key" in body)) {
      return c.json({ error: { code: "INVALID_JSON", message: "请提供 { key: string | null }" } }, 400);
    }
    const rawKey = body.key === null ? null : typeof body.key === "string" ? body.key : null;
    if (body.key !== null && typeof body.key !== "string") {
      return c.json({ error: { code: "INVALID_KEY", message: "key 须为字符串或 null" } }, 400);
    }
    try {
      const status = await hub.setTmdbApiKey(rawKey);
      return c.json(status);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── User 更新自己的观看状态、进度、态度与一句话 ──
  app.put("/api/v1/hub/items/:id/participants/user", async (c) => {
    const body = await parseJsonObject(c);
    if (!body) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    try {
      if (body.status !== undefined && !isValidParticipantStatus(body.status)) {
        return c.json({ error: { code: "INVALID_STATUS", message: "无效观看状态" } }, 400);
      }
      if (body.stance !== undefined && body.stance !== null && !isValidStance(body.stance)) {
        return c.json({ error: { code: "INVALID_STANCE", message: "无效态度标签" } }, 400);
      }
      const participant = hub.upsertParticipant(c.req.param("id"), "user", {
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.mode === "solo" || body.mode === "together" ? { mode: body.mode as HubParticipantMode } : {}),
        ...(typeof body.season === "number" ? { season: body.season } : {}),
        ...(typeof body.episode === "number" ? { episode: body.episode } : {}),
        ...(typeof body.positionSec === "number" ? { positionSec: body.positionSec } : {}),
        ...(typeof body.progressValue === "number" ? { progressValue: body.progressValue } : {}),
        ...(body.progressMax === null || typeof body.progressMax === "number"
          ? { progressMax: body.progressMax as number | null }
          : {}),
        ...(body.progressLabel === null || typeof body.progressLabel === "string"
          ? { progressLabel: body.progressLabel as string | null }
          : {}),
        ...(body.stance !== undefined ? { stance: body.stance } : {}),
        ...(body.impression === null || typeof body.impression === "string"
          ? { impression: body.impression as string | null }
          : {}),
      });
      return c.json({ participant });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── User 批注 CRUD ──
  app.post("/api/v1/hub/items/:id/notes", async (c) => {
    const body = await parseJsonObject(c);
    if (!body) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    try {
      if (body.noteType !== undefined && !isValidNoteType(body.noteType)) {
        return c.json({ error: { code: "INVALID_NOTE_TYPE", message: "无效批注类型" } }, 400);
      }
      const note = hub.addNote(c.req.param("id"), "user", {
        noteType: body.noteType,
        body: typeof body.body === "string" ? body.body : "",
        ...(typeof body.quoteText === "string" ? { quoteText: body.quoteText } : {}),
        ...(typeof body.anchorOrder === "number" ? { anchorOrder: body.anchorOrder } : {}),
        ...(typeof body.anchorLabel === "string" ? { anchorLabel: body.anchorLabel } : {}),
        ...(typeof body.season === "number" ? { season: body.season } : {}),
        ...(typeof body.episode === "number" ? { episode: body.episode } : {}),
        ...(typeof body.positionSec === "number" ? { positionSec: body.positionSec } : {}),
        ...(typeof body.spoilerGuard === "boolean" ? { spoilerGuard: body.spoilerGuard } : {}),
      });
      return c.json({ note }, 201);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.patch("/api/v1/hub/items/:id/notes/:noteId", async (c) => {
    const body = await parseJsonObject(c);
    if (!body) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    try {
      const note = hub.updateNote(c.req.param("id"), c.req.param("noteId"), "user", {
        ...(typeof body.body === "string" ? { body: body.body } : {}),
        ...(body.quoteText === null || typeof body.quoteText === "string"
          ? { quoteText: body.quoteText as string | null }
          : {}),
        ...(typeof body.anchorOrder === "number" ? { anchorOrder: body.anchorOrder } : {}),
        ...(body.anchorLabel === null || typeof body.anchorLabel === "string"
          ? { anchorLabel: body.anchorLabel as string | null }
          : {}),
        ...(typeof body.spoilerGuard === "boolean" ? { spoilerGuard: body.spoilerGuard } : {}),
      });
      return c.json({ note });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.delete("/api/v1/hub/items/:id/notes/:noteId", (c) => {
    try {
      const deleted = hub.deleteNote(c.req.param("id"), c.req.param("noteId"), "user");
      if (!deleted) {
        return c.json({ error: { code: "NOTE_NOT_FOUND", message: "找不到这条批注" } }, 404);
      }
      return c.json({ ok: true });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 双向防剧透拆阅 ──
  app.post("/api/v1/hub/items/:id/notes/:noteId/open", (c) => {
    try {
      const note = hub.openNote(c.req.param("id"), c.req.param("noteId"), "user");
      return c.json({ note });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.post("/api/v1/hub/items/:id/plots/:plotId/reveal", (c) => {
    try {
      const plot = hub.revealPlot(c.req.param("id"), c.req.param("plotId"));
      return c.json({ plot });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 分集剧情手动重跑总结与删除 ──
  app.post("/api/v1/hub/items/:id/plots/:plotId/resynthesize", async (c) => {
    try {
      const plot = await hub.resynthesizePlot(c.req.param("id"), c.req.param("plotId"), {
        signal: c.req.raw.signal,
        viewer: "user",
      });
      return c.json({ plot });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.delete("/api/v1/hub/items/:id/plots/:plotId", (c) => {
    try {
      const deleted = hub.deletePlot(c.req.param("id"), c.req.param("plotId"));
      if (!deleted) {
        return c.json({ error: { code: "PLOT_NOT_FOUND", message: "找不到这条分集剧情" } }, 404);
      }
      return c.json({ ok: true });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });
}
