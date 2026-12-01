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
      status: err.status as 400 | 401 | 403 | 404 | 502,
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

  app.get("/api/v1/music/search", async (c) => {
    const q = (c.req.query("q") ?? "").trim();
    const rawSource = (c.req.query("source") ?? "all").trim().toLowerCase();
    const source = rawSource === "local" || rawSource === "netease" ? rawSource : "all";
    const rawLimit = Number(c.req.query("limit") ?? 15);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(30, Math.floor(rawLimit))) : 15;
    try {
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
    try {
      const playlists = await music.listPlaylists();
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
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 50;
    try {
      const tracks = await music.getPlaylistTracks(id, limit);
      return c.json({ tracks });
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
      const tracks = await music.getPersonalFM();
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
