import type { Hono } from "hono";
import type { MusicService } from "../extensions/music/service.ts";
import { MusicError } from "../extensions/music/types.ts";

function safeDecodeParam(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function errorResponse(err: unknown) {
  if (err instanceof MusicError) {
    return {
      status: err.status as 400 | 401 | 403 | 404 | 409 | 500 | 502,
      body: { error: { code: err.code, message: err.message } },
    };
  }
  return {
    status: 500 as const,
    body: {
      error: {
        code: "MUSIC_ERROR",
        message: err instanceof Error ? err.message : "音乐服务异常",
      },
    },
  };
}

export function registerMusicRoutes(app: Hono, music: MusicService): void {
  app.get("/api/v1/music/state", async (c) => {
    try {
      const overview = await music.getOverview();
      return c.json(overview);
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.post("/api/v1/music/state", async (c) => {
    let body: Record<string, unknown>;
    try {
      const parsed = await c.req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    try {
      const next = await music.updateState(
        body as Parameters<MusicService["updateState"]>[0],
        { emitter: "client" },
      );
      return c.json({ ok: true, state: next });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  /**
   * POST /api/v1/music/relay/next
   * 用户侧往「下一首」共享接力队列插播一首歌（可附简短备注）
   */
  app.post("/api/v1/music/relay/next", async (c) => {
    let body: Record<string, unknown>;
    try {
      const parsed = await c.req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    try {
      let targetTrack: Parameters<MusicService["enqueueNextTrack"]>[0] | null = null;
      if (body.track !== undefined && body.track !== null) {
        if (typeof body.track !== "object" || Array.isArray(body.track)) {
          return c.json(
            { error: { code: "INVALID_TRACK", message: "track 须为合法曲目对象" } },
            400,
          );
        }
        targetTrack = body.track as Parameters<MusicService["enqueueNextTrack"]>[0];
      } else if (typeof body.trackId === "string" && body.trackId.trim()) {
        targetTrack = await music.resolveTrack(body.trackId.trim());
      }
      if (!targetTrack) {
        return c.json(
          { error: { code: "INVALID_TRACK", message: "请提供有效的 track 或 trackId" } },
          400,
        );
      }
      const next = await music.enqueueNextTrack(targetTrack, {
        actor: "user",
        note: typeof body.note === "string" ? body.note : undefined,
      });
      return c.json({ ok: true, state: next });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/search", async (c) => {
    const q = (c.req.query("q") ?? "").trim();
    const rawType = (c.req.query("type") ?? "song").trim().toLowerCase();
    const rawSource = (c.req.query("source") ?? "all").trim().toLowerCase();
    const source = rawSource === "local" || rawSource === "netease" ? rawSource : "all";
    const rawLimit = Number(c.req.query("limit") ?? 15);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(30, Math.floor(rawLimit))) : 15;
    try {
      if (rawType === "playlist") {
        const playlists = await music.searchPlaylists(q, limit);
        return c.json({ playlists });
      }
      if (rawType === "album") {
        const albums = await music.searchAlbums(q, limit);
        return c.json({ albums });
      }
      if (rawType === "podcast") {
        const podcasts = await music.searchPodcasts(q, limit);
        return c.json({ podcasts });
      }
      if (rawType === "voice") {
        const voices = await music.searchVoices(q, limit);
        return c.json({ voices });
      }
      const tracks = await music.search(q, source, limit);
      return c.json({ tracks });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/parse", async (c) => {
    const id = (c.req.query("id") ?? c.req.query("rid") ?? "").trim();
    if (!id) {
      return c.json({ error: { code: "MISSING_ID", message: "缺少曲目 id" } }, 400);
    }
    try {
      const track = await music.resolveTrack(id);
      return c.json({ track });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/local/:id/stream", async (c) => {
    const rawId = safeDecodeParam(c.req.param("id"));
    if (rawId === null) {
      return c.json({ error: { code: "INVALID_ID", message: "曲目 ID 编码无效" } }, 400);
    }
    try {
      const localFile = await music.resolveLocalFile(rawId);
      if (!localFile) {
        return c.json({ error: { code: "NOT_FOUND", message: "本地音频不存在" } }, 404);
      }
      const total = localFile.size;
      const bunFile = Bun.file(localFile.filePath);
      const rangeHeader = c.req.header("range");
      if (rangeHeader && rangeHeader.startsWith("bytes=")) {
        const spec = rangeHeader.slice(6).split(",")[0]?.trim() ?? "";
        const dashIdx = spec.indexOf("-");
        if (dashIdx < 0) {
          return new Response(null, {
            status: 416,
            headers: { "content-range": `bytes */${total}` },
          });
        }
        const startStr = spec.slice(0, dashIdx).trim();
        const endStr = spec.slice(dashIdx + 1).trim();
        let start: number;
        let end: number;
        if (!startStr && endStr) {
          const suffix = Number.parseInt(endStr, 10);
          if (!Number.isFinite(suffix) || suffix <= 0) {
            return new Response(null, {
              status: 416,
              headers: { "content-range": `bytes */${total}` },
            });
          }
          start = Math.max(0, total - suffix);
          end = total - 1;
        } else if (startStr) {
          start = Number.parseInt(startStr, 10);
          end = endStr ? Number.parseInt(endStr, 10) : total - 1;
        } else {
          return new Response(null, {
            status: 416,
            headers: { "content-range": `bytes */${total}` },
          });
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
          return new Response(null, {
            status: 416,
            headers: { "content-range": `bytes */${total}` },
          });
        }
        if (end >= total) end = total - 1;
        const length = end - start + 1;
        return new Response(bunFile.slice(start, end + 1), {
          status: 206,
          headers: {
            "content-type": localFile.mimeType,
            "accept-ranges": "bytes",
            "content-range": `bytes ${start}-${end}/${total}`,
            "content-length": String(length),
            "cache-control": "no-store",
          },
        });
      }

      return new Response(bunFile, {
        status: 200,
        headers: {
          "content-type": localFile.mimeType,
          "accept-ranges": "bytes",
          "content-length": String(total),
          "cache-control": "no-store",
        },
      });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/playlists", async (c) => {
    const rawSource = (c.req.query("source") ?? "all").trim().toLowerCase();
    const source = rawSource === "local" || rawSource === "netease" ? rawSource : "all";
    try {
      const playlists = await music.listPlaylists(source);
      return c.json({ playlists });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/playlists/:id/tracks", async (c) => {
    const id = safeDecodeParam(c.req.param("id"));
    if (id === null) {
      return c.json({ error: { code: "INVALID_ID", message: "歌单 ID 编码无效" } }, 400);
    }
    const rawLimit = Number(c.req.query("limit") ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 50;
    const rawOffset = Number(c.req.query("offset") ?? 0);
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
    try {
      const page = await music.getPlaylistTracksPage(id, limit, offset);
      return c.json(page);
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/albums/:id", async (c) => {
    const id = safeDecodeParam(c.req.param("id"));
    if (id === null || !id.trim()) {
      return c.json({ error: { code: "INVALID_ID", message: "专辑 ID 编码无效" } }, 400);
    }
    try {
      const album = await music.getAlbumDetail(id);
      if (!album) {
        return c.json({ error: { code: "NOT_FOUND", message: "未找到该专辑" } }, 404);
      }
      return c.json({ album });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/recent", async (c) => {
    const rawLimit = Number(c.req.query("limit") ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 50;
    try {
      const items = await music.getRecentSongs(limit);
      return c.json({ items });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/comments", async (c) => {
    const id = (c.req.query("id") ?? "").trim();
    if (!id) {
      return c.json({ error: { code: "MISSING_ID", message: "缺少评论目标 id" } }, 400);
    }
    const rawResType = (c.req.query("resourceType") ?? "song").trim().toLowerCase();
    if (rawResType !== "song" && rawResType !== "program") {
      return c.json(
        { error: { code: "INVALID_RESOURCE_TYPE", message: "resourceType 仅支持 song 或 program" } },
        400,
      );
    }
    const rawSort = (c.req.query("sort") ?? "hot").trim().toLowerCase();
    if (rawSort !== "hot" && rawSort !== "recommend" && rawSort !== "latest") {
      return c.json(
        { error: { code: "INVALID_SORT", message: "sort 仅支持 hot、recommend 或 latest" } },
        400,
      );
    }
    const rawPageNo = Number(c.req.query("pageNo") ?? 1);
    const pageNo = Number.isFinite(rawPageNo) ? Math.max(1, Math.floor(rawPageNo)) : 1;
    const rawPageSize = Number(c.req.query("pageSize") ?? 20);
    const pageSize = Number.isFinite(rawPageSize)
      ? Math.max(1, Math.min(50, Math.floor(rawPageSize)))
      : 20;
    const cursor = (c.req.query("cursor") ?? "").trim() || undefined;
    try {
      const page = await music.getCommentsV2({
        id,
        resourceType: rawResType,
        sort: rawSort,
        pageNo,
        pageSize,
        cursor,
      });
      return c.json(page);
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/comments/floor", async (c) => {
    const parentCommentId = (c.req.query("parentCommentId") ?? "").trim();
    const id = (c.req.query("id") ?? "").trim();
    if (!parentCommentId || !id) {
      return c.json(
        { error: { code: "MISSING_PARAMS", message: "缺少 parentCommentId 或 id" } },
        400,
      );
    }
    const rawResType = (c.req.query("resourceType") ?? "song").trim().toLowerCase();
    if (rawResType !== "song" && rawResType !== "program") {
      return c.json(
        { error: { code: "INVALID_RESOURCE_TYPE", message: "resourceType 仅支持 song 或 program" } },
        400,
      );
    }
    const rawLimit = Number(c.req.query("limit") ?? 20);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : 20;
    const rawTime = Number(c.req.query("time") ?? -1);
    const time = Number.isFinite(rawTime) ? rawTime : -1;
    try {
      const floor = await music.getCommentFloor({
        parentCommentId,
        id,
        resourceType: rawResType,
        limit,
        time,
      });
      return c.json(floor);
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.post("/api/v1/music/comments/like", async (c) => {
    let parsed: unknown;
    try {
      parsed = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    const body = parsed as {
      id?: unknown;
      resourceType?: unknown;
      commentId?: unknown;
      like?: unknown;
    };
    const id = typeof body.id === "string" ? body.id.trim() : "";
    const commentId = typeof body.commentId === "string" ? body.commentId.trim() : "";
    if (!id || !commentId) {
      return c.json({ error: { code: "MISSING_PARAMS", message: "缺少 id 或 commentId" } }, 400);
    }
    if (typeof body.like !== "boolean") {
      return c.json({ error: { code: "INVALID_LIKE", message: "like 须为布尔值 true 或 false" } }, 400);
    }
    const rawResType = body.resourceType === undefined ? "song" : body.resourceType;
    if (rawResType !== "song" && rawResType !== "program") {
      return c.json(
        { error: { code: "INVALID_RESOURCE_TYPE", message: "resourceType 仅支持 song 或 program" } },
        400,
      );
    }
    try {
      const ok = await music.likeComment({
        id,
        resourceType: rawResType,
        commentId,
        like: body.like,
      });
      return c.json({ ok });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.post("/api/v1/music/playlists/:id/tracks", async (c) => {
    const id = safeDecodeParam(c.req.param("id"));
    if (id === null) {
      return c.json({ error: { code: "INVALID_ID", message: "歌单 ID 编码无效" } }, 400);
    }
    let parsed: unknown;
    try {
      parsed = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    const body = parsed as { op?: string; trackId?: string };
    const op = body.op === "del" ? "del" : "add";
    const trackId = typeof body.trackId === "string" ? body.trackId.trim() : "";
    if (!trackId) {
      return c.json({ error: { code: "MISSING_TRACK_ID", message: "缺少 trackId" } }, 400);
    }
    try {
      const ok = await music.netease.modifyPlaylistTrack(id, trackId, op);
      return c.json({ ok });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/recommend", async (c) => {
    try {
      const tracks = await music.getRecommendations(20);
      return c.json({ tracks });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/fm", async (c) => {
    try {
      const rawExclude = (c.req.query("exclude") ?? "").trim();
      const excludeIds = rawExclude
        ? rawExclude
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 100)
        : undefined;
      const tracks = await music.getPersonalFM(
        excludeIds && excludeIds.length > 0 ? { excludeIds } : undefined,
      );
      return c.json({ tracks });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.post("/api/v1/music/fm/trash", async (c) => {
    let parsed: unknown;
    try {
      parsed = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    const body = parsed as { id?: string };
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id) return c.json({ error: { code: "MISSING_ID", message: "缺少歌曲 id" } }, 400);
    try {
      const ok = await music.netease.trashPersonalFM(id);
      return c.json({ ok });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/intelligence", async (c) => {
    const id = (c.req.query("id") ?? "").trim();
    const pid = (c.req.query("pid") ?? "").trim() || undefined;
    if (!id) return c.json({ error: { code: "MISSING_ID", message: "缺少歌曲 id" } }, 400);
    try {
      const tracks = await music.getIntelligenceTracks(id, pid);
      return c.json({ tracks });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/like", async (c) => {
    try {
      const ids = await music.netease.getLikedTrackIds();
      return c.json({ ids });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.post("/api/v1/music/like", async (c) => {
    let parsed: unknown;
    try {
      parsed = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    const body = parsed as { id?: string; like?: boolean };
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id) return c.json({ error: { code: "MISSING_ID", message: "缺少歌曲 id" } }, 400);
    try {
      const ok = await music.netease.setTrackLiked(id, body.like !== false);
      return c.json({ ok });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ==================== Spec 13 Phase 2：持久化递歌队列 ====================

  app.get("/api/v1/music/handovers", (c) => {
    const rawStatus = (c.req.query("status") ?? "pending").trim().toLowerCase();
    if (
      rawStatus !== "pending" &&
      rawStatus !== "accepted" &&
      rawStatus !== "dismissed" &&
      rawStatus !== "all"
    ) {
      return c.json(
        { error: { code: "INVALID_STATUS", message: "status 仅支持 pending、accepted、dismissed 或 all" } },
        400,
      );
    }
    const rawLimit = Number(c.req.query("limit") ?? 20);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 20;
    try {
      const result = music.listHandovers({ status: rawStatus, limit });
      return c.json(result);
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.post("/api/v1/music/handovers/:id/action", async (c) => {
    const id = safeDecodeParam(c.req.param("id"));
    if (id === null || !id.trim()) {
      return c.json({ error: { code: "INVALID_ID", message: "递歌 ID 编码无效" } }, 400);
    }
    let parsed: unknown;
    try {
      parsed = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    const body = parsed as { action?: unknown };
    if (body.action !== "accept" && body.action !== "dismiss") {
      return c.json(
        { error: { code: "INVALID_ACTION", message: "action 仅支持 accept 或 dismiss" } },
        400,
      );
    }
    try {
      const res = music.actOnHandover(id, body.action);
      return c.json({ ok: true, handover: res.handover, pendingCount: res.pendingCount });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ==================== Spec 13 Phase 2：Psyber 本地音乐/播客库只读浏览 ====================

  app.get("/api/v1/music/resident/state", (c) => {
    try {
      const overview = music.getResidentOverview();
      return c.json(overview);
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/resident/likes", (c) => {
    const rawLimit = Number(c.req.query("limit") ?? 100);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.floor(rawLimit))) : 100;
    try {
      const store = music.requireResidentStore();
      return c.json({ items: store.listLikes(limit) });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/resident/playlists", (c) => {
    try {
      const store = music.requireResidentStore();
      return c.json({ playlists: store.listPlaylists() });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/resident/playlists/:id/tracks", (c) => {
    const id = safeDecodeParam(c.req.param("id"));
    if (id === null || !id.trim()) {
      return c.json({ error: { code: "INVALID_ID", message: "歌单 ID 编码无效" } }, 400);
    }
    const rawLimit = Number(c.req.query("limit") ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 50;
    const rawOffset = Number(c.req.query("offset") ?? 0);
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
    try {
      const store = music.requireResidentStore();
      return c.json(store.listPlaylistTracksPage(id, limit, offset));
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/resident/podcasts", (c) => {
    try {
      const store = music.requireResidentStore();
      return c.json({ items: store.listPodcastSubs() });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/resident/history", (c) => {
    const rawLimit = Number(c.req.query("limit") ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 50;
    try {
      const store = music.requireResidentStore();
      return c.json({ items: store.listHistory(limit) });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ==================== Spec 13 Phase 3：网易云播客 + 离线转写 ====================

  app.get("/api/v1/music/podcasts/subscribed", async (c) => {
    const rawLimit = Number(c.req.query("limit") ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 50;
    const rawOffset = Number(c.req.query("offset") ?? 0);
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
    try {
      const podcasts = await music.getSubscribedPodcasts(limit, offset);
      return c.json({ podcasts });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/podcasts/recommend", async (c) => {
    const rawLimit = Number(c.req.query("limit") ?? 12);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(30, Math.floor(rawLimit))) : 12;
    try {
      const podcasts = await music.getRecommendPodcasts(limit);
      return c.json({ podcasts });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/podcasts/recent", async (c) => {
    const rawLimit = Number(c.req.query("limit") ?? 30);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : 30;
    try {
      const items = await music.getRecentPodcasts(limit);
      return c.json({ items });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/podcasts/progress", (c) => {
    const rawActor = (c.req.query("actor") ?? "user").trim().toLowerCase();
    const actor = rawActor === "resident" ? "resident" : "user";
    const programId = (c.req.query("programId") ?? "").trim();
    const rawLimit = Number(c.req.query("limit") ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 50;
    try {
      if (programId) {
        const progress = music.getPodcastProgress(actor, programId);
        return c.json({ progress });
      }
      const items = music.listPodcastProgress(actor, limit);
      return c.json({ items });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.post("/api/v1/music/podcasts/progress", async (c) => {
    let parsed: unknown;
    try {
      parsed = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    const body = parsed as {
      actor?: unknown;
      programId?: unknown;
      radioId?: unknown;
      positionSec?: unknown;
      durationSec?: unknown;
      completed?: unknown;
      note?: unknown;
    };
    const programId = typeof body.programId === "string" ? body.programId.trim() : "";
    if (!programId) {
      return c.json({ error: { code: "MISSING_PROGRAM_ID", message: "缺少 programId" } }, 400);
    }
    const positionSec =
      typeof body.positionSec === "number" && Number.isFinite(body.positionSec)
        ? Math.max(0, Math.floor(body.positionSec))
        : undefined;
    const durationSec =
      typeof body.durationSec === "number" && Number.isFinite(body.durationSec)
        ? Math.max(0, Math.floor(body.durationSec))
        : undefined;
    try {
      const progress = music.savePodcastProgress({
        actor: body.actor === "resident" ? "resident" : "user",
        programId,
        radioId: typeof body.radioId === "string" ? body.radioId.trim() : undefined,
        positionSec,
        durationSec,
        completed: typeof body.completed === "boolean" ? body.completed : undefined,
        note: typeof body.note === "string" ? body.note : undefined,
      });
      return c.json({ ok: true, progress });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.post("/api/v1/music/podcasts/:rid/subscribe", async (c) => {
    const rid = safeDecodeParam(c.req.param("rid"));
    if (rid === null || !rid.trim()) {
      return c.json({ error: { code: "INVALID_RADIO_ID", message: "播客节目 ID 编码无效" } }, 400);
    }
    let subscribe = true;
    try {
      const parsed = await c.req.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const body = parsed as { subscribe?: unknown };
        if (typeof body.subscribe === "boolean") subscribe = body.subscribe;
      }
    } catch {
      // 空 body 默认 subscribe = true
    }
    try {
      const ok = await music.subscribePodcast(rid, subscribe);
      return c.json({ ok, subscribed: subscribe });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/podcasts/:rid/programs", async (c) => {
    const rid = safeDecodeParam(c.req.param("rid"));
    if (rid === null || !rid.trim()) {
      return c.json({ error: { code: "INVALID_RADIO_ID", message: "播客节目 ID 编码无效" } }, 400);
    }
    const rawLimit = Number(c.req.query("limit") ?? 30);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 30;
    const rawOffset = Number(c.req.query("offset") ?? 0);
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
    const rawAsc = (c.req.query("asc") ?? "false").trim().toLowerCase();
    const asc = rawAsc === "true" || rawAsc === "1";
    try {
      const page = await music.getPodcastPrograms(rid, { limit, offset, asc });
      return c.json(page);
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/podcasts/:programId/transcript", (c) => {
    const programId = safeDecodeParam(c.req.param("programId"));
    if (programId === null || !programId.trim()) {
      return c.json({ error: { code: "INVALID_PROGRAM_ID", message: "播客单集 ID 编码无效" } }, 400);
    }
    try {
      const status = music.getPodcastTranscriptStatus(programId);
      return c.json(status);
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.post("/api/v1/music/podcasts/:programId/transcript", async (c) => {
    const programId = safeDecodeParam(c.req.param("programId"));
    if (programId === null || !programId.trim()) {
      return c.json({ error: { code: "INVALID_PROGRAM_ID", message: "播客单集 ID 编码无效" } }, 400);
    }
    let language: string | undefined;
    let force = false;
    try {
      const parsed = await c.req.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const body = parsed as { language?: unknown; force?: unknown };
        if (typeof body.language === "string" && body.language.trim()) {
          language = body.language.trim();
        }
        if (body.force === true) force = true;
      }
    } catch {
      // 空 body 允许直接触发默认语言转写
    }
    try {
      const status = music.startPodcastTranscription(programId, { language, force });
      return c.json(status);
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/podcasts/:rid", async (c) => {
    const rid = safeDecodeParam(c.req.param("rid"));
    if (rid === null || !rid.trim()) {
      return c.json({ error: { code: "INVALID_RADIO_ID", message: "播客节目 ID 编码无效" } }, 400);
    }
    try {
      const podcast = await music.getPodcastDetail(rid);
      if (!podcast) {
        return c.json({ error: { code: "NOT_FOUND", message: "未找到该播客节目" } }, 404);
      }
      return c.json({ podcast });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/auth/status", async (c) => {
    try {
      const auth = await music.netease.getAuthStatus();
      return c.json(auth);
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.post("/api/v1/music/auth/qr", async (c) => {
    try {
      const qr = await music.netease.createQrKey();
      return c.json(qr);
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/music/auth/qr/check", async (c) => {
    const key = (c.req.query("key") ?? "").trim();
    try {
      const res = await music.netease.checkQrStatus(key);
      return c.json(res);
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.post("/api/v1/music/auth/logout", async (c) => {
    try {
      await music.netease.clearCookie();
      return c.json({ ok: true, auth: await music.netease.getAuthStatus() });
    } catch (err) {
      const e = errorResponse(err);
      return c.json(e.body, e.status);
    }
  });
}
