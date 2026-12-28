import type { Hono } from "hono";
import type { HubService } from "../extensions/hub/service.ts";
import {
  HubError,
  isValidHubMusicType,
  isValidNoteType,
  isValidParticipantStatus,
  isValidStance,
  type HubActor,
  type HubItemKind,
  type HubMusicTrackEntry,
  type HubMusicType,
  type HubParticipantMode,
} from "../extensions/hub/types.ts";
import { MusicError } from "../extensions/music/types.ts";

function hubErrorResponse(err: unknown) {
  if (err instanceof HubError) {
    return {
      status: err.status,
      body: { error: { code: err.code, message: err.message } },
    };
  }
  if (err instanceof MusicError) {
    const status: 400 | 401 | 403 | 404 | 409 | 502 =
      err.status === 401 ||
      err.status === 403 ||
      err.status === 404 ||
      err.status === 409 ||
      err.status === 502
        ? err.status
        : 400;
    return {
      status,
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
      if (rawKind && rawKind !== "screen" && rawKind !== "music" && rawKind !== "book" && rawKind !== "all") {
        return c.json(
          { error: { code: "UNSUPPORTED_KIND", message: "当前支持影视（screen）、音乐（music）、书（book）或全部（all）" } },
          400,
        );
      }
      const kind = (rawKind || "screen") as HubItemKind | "all";
      const rawStatus = (c.req.query("status") ?? "").trim();
      const status = rawStatus && isValidParticipantStatus(rawStatus) ? rawStatus : undefined;
      const rawActor = (c.req.query("actor") ?? "").trim();
      const actor: HubActor | undefined =
        rawActor === "user" || rawActor === "resident" ? rawActor : undefined;
      const query = (c.req.query("q") ?? "").trim() || undefined;
      const rawLimit = Number(c.req.query("limit") ?? 100);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 100;
      const items = hub.listItems({ kind, status, actor, query, limit });
      const unseenCount = hub.getUnseenItemIds().length;
      return c.json({ items, unseenCount });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 新建作品（支持影视 + 网易云单曲/专辑/歌单 + 双人主题歌单） ──
  app.post("/api/v1/hub/items", async (c) => {
    const body = await parseJsonObject(c);
    if (!body) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    try {
      const kind = (typeof body.kind === "string" ? body.kind.trim().toLowerCase() : "screen") as HubItemKind;
      let tmdbId: number | undefined;
      if (body.tmdbId !== undefined && body.tmdbId !== null) {
        if (typeof body.tmdbId !== "number" || !Number.isInteger(body.tmdbId) || body.tmdbId <= 0) {
          return c.json({ error: { code: "INVALID_TMDB_ID", message: "tmdbId 须为正整数" } }, 400);
        }
        tmdbId = body.tmdbId;
      }
      const musicType = isValidHubMusicType(body.musicType) ? body.musicType : undefined;
      const isCustomPlaylist = body.isCustomPlaylist === true;
      const neteaseId = typeof body.neteaseId === "string" ? body.neteaseId.trim() : undefined;
      const coverUrl = typeof body.coverUrl === "string" ? body.coverUrl.trim() : undefined;
      const albumName = typeof body.albumName === "string" ? body.albumName.trim() : undefined;
      const albumId = typeof body.albumId === "string" ? body.albumId.trim() : undefined;
      const durationSec =
        typeof body.durationSec === "number" && Number.isFinite(body.durationSec) && body.durationSec > 0
          ? Math.round(body.durationSec)
          : undefined;
      const tracks = Array.isArray(body.tracks)
        ? (body.tracks.filter(
            (t): t is HubMusicTrackEntry =>
              Boolean(t) && typeof t === "object" && typeof (t as Record<string, unknown>).title === "string",
          ) as HubMusicTrackEntry[])
        : undefined;
      const autoEnrich = typeof body.autoEnrich === "boolean" ? body.autoEnrich : true;

      // 新建网易云音乐时改为由本路由同步 await 一次轻量补全，让前端立刻拿到封面与完整曲目表
      const shouldSyncMusicEnrich = kind === "music" && !isCustomPlaylist && autoEnrich;

      const created = hub.createItem({
        kind,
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
        musicType,
        neteaseId,
        isCustomPlaylist,
        albumName,
        albumId,
        durationSec,
        coverUrl: shouldSyncMusicEnrich ? undefined : coverUrl,
        tracks,
        isbn: typeof body.isbn === "string" ? body.isbn : undefined,
        publisher: typeof body.publisher === "string" ? body.publisher : undefined,
        autoEnrich: shouldSyncMusicEnrich ? false : autoEnrich,
      });

      if (shouldSyncMusicEnrich) {
        try {
          await hub.enrichMusicItem(created.item.id, {
            fallbackCoverUrl: coverUrl,
            signal: c.req.raw.signal,
          });
        } catch {
          // 补全失败不阻断已建档结果
        }
        const refreshed = hub.getItemSummary(created.item.id);
        return c.json(refreshed ?? created, 201);
      }

      return c.json(created, 201);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 书房：导入电子书（multipart 上传或授权本地目录路径） ──
  app.post("/api/v1/hub/items/book/import", async (c) => {
    try {
      const contentType = (c.req.header("content-type") ?? "").toLowerCase();
      if (contentType.includes("multipart/form-data")) {
        const formData = await c.req.formData().catch(() => null);
        if (!formData) {
          return c.json({ error: { code: "INVALID_FORM_DATA", message: "无效的表单数据" } }, 400);
        }
        const file = formData.get("file");
        if (!file || typeof file === "string") {
          return c.json({ error: { code: "MISSING_FILE", message: "缺少 multipart file 字段" } }, 400);
        }
        if (file.size === 0) {
          return c.json({ error: { code: "EMPTY_FILE", message: "电子书文件为空" } }, 400);
        }
        const maxMb = hub.getHubConfig().book.maxFileSizeMb;
        if (file.size > maxMb * 1024 * 1024) {
          return c.json(
            { error: { code: "BOOK_TOO_LARGE", message: `电子书体积超过上限（最大 ${maxMb} MB）` } },
            400,
          );
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        const rawItemId = formData.get("itemId");
        const rawTitle = formData.get("title");
        const rawCreator = formData.get("creator");
        const rawStatus = formData.get("status");
        const summary = await hub.importBookFile({
          bytes,
          filename: file.name || "book.txt",
          itemId: typeof rawItemId === "string" && rawItemId.trim() ? rawItemId.trim() : undefined,
          title: typeof rawTitle === "string" && rawTitle.trim() ? rawTitle.trim() : undefined,
          creator: typeof rawCreator === "string" && rawCreator.trim() ? rawCreator.trim() : undefined,
          status: isValidParticipantStatus(rawStatus) ? rawStatus : undefined,
          createdBy: "user",
        });
        return c.json(summary, 201);
      }

      const body = await parseJsonObject(c);
      if (!body) {
        return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 multipart/form-data 或 JSON 对象" } }, 400);
      }
      const localFilePath = typeof body.localFilePath === "string" ? body.localFilePath.trim() : "";
      if (!localFilePath) {
        return c.json({ error: { code: "MISSING_FILE", message: "请上传电子书文件或提供 localFilePath" } }, 400);
      }
      const summary = await hub.importBookFile({
        localFilePath,
        itemId: typeof body.itemId === "string" && body.itemId.trim() ? body.itemId.trim() : undefined,
        title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : undefined,
        creator: typeof body.creator === "string" && body.creator.trim() ? body.creator.trim() : undefined,
        status: isValidParticipantStatus(body.status) ? body.status : undefined,
        createdBy: "user",
      });
      return c.json(summary, 201);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 上传或更换作品封面图 ──
  app.post("/api/v1/hub/items/:id/cover", async (c) => {
    try {
      const formData = await c.req.formData().catch(() => null);
      const file = formData?.get("file");
      if (!file || typeof file === "string") {
        return c.json({ error: { code: "MISSING_FILE", message: "缺少 multipart file 字段" } }, 400);
      }
      if (file.size === 0) {
        return c.json({ error: { code: "EMPTY_FILE", message: "封面图片不能为空" } }, 400);
      }
      if (file.size > 10 * 1024 * 1024) {
        return c.json({ error: { code: "COVER_TOO_LARGE", message: "封面图片不能超过 10 MB" } }, 400);
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const item = await hub.uploadItemCover(c.req.param("id"), bytes, file.type || "image/jpeg", file.name);
      return c.json({ item });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 书房：目录、章节正文与重建章节索引 ──
  app.get("/api/v1/hub/items/:id/book/toc", (c) => {
    try {
      const itemId = c.req.param("id");
      const toc = hub.getBookToc(itemId);
      // 用户从书架直进阅读器（跳过详情页）时同样消除该书的未看红点；后台预窥传 ?peek=1 跳过
      if (c.req.query("peek") !== "1") {
        hub.markUserSeen(itemId);
      }
      return c.json(toc);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/hub/items/:id/book/chapters/:chapterIndex", (c) => {
    try {
      const ch = Number(c.req.param("chapterIndex"));
      if (!Number.isInteger(ch) || ch < 1) {
        return c.json({ error: { code: "INVALID_CHAPTER", message: "章号须为正整数" } }, 400);
      }
      const detail = hub.getBookChapter(c.req.param("id"), ch, "user");
      return c.json(detail);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/hub/items/:id/book/search", (c) => {
    try {
      const q = (c.req.query("q") ?? "").trim();
      const rawLimit = Number(c.req.query("limit") ?? 50);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 50;
      const result = hub.searchBook(c.req.param("id"), q, { limit });
      return c.json(result);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.post("/api/v1/hub/items/:id/book/reindex", async (c) => {
    try {
      const toc = await hub.reindexBook(c.req.param("id"));
      return c.json(toc);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 作品详情（按 User 视角过滤剧透） ──
  app.get("/api/v1/hub/items/:id", (c) => {
    try {
      const itemId = c.req.param("id");
      const detail = hub.getItemDetail(itemId, "user");
      hub.markUserSeen(itemId);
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
        ...(body.watchSource === null ||
        (body.watchSource && typeof body.watchSource === "object" && !Array.isArray(body.watchSource))
          ? {
              watchSource: body.watchSource as
                | {
                    kind?: "app" | "url" | "openlist";
                    appName?: string | null;
                    bundleId?: string | null;
                    url?: string | null;
                    openlistPath?: string | null;
                    openlistIsDir?: boolean;
                    openlistLastFile?: string | null;
                  }
                | null,
            }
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
      const itemId = c.req.param("id");
      const deleted = hub.deleteItem(itemId);
      if (!deleted) {
        return c.json({ error: { code: "ITEM_NOT_FOUND", message: "架子上找不到这部作品" } }, 404);
      }
      hub.markUserSeen(itemId);
      return c.json({ ok: true });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 合并重复作品（将 sourceItemId 并入 :id 主条目）──
  app.post("/api/v1/hub/items/:id/merge", async (c) => {
    const body = await parseJsonObject(c);
    if (!body) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    const sourceItemId = typeof body.sourceItemId === "string" ? body.sourceItemId.trim() : "";
    if (!sourceItemId) {
      return c.json({ error: { code: "MISSING_SOURCE_ITEM_ID", message: "请提供 sourceItemId" } }, 400);
    }
    try {
      const targetItemId = c.req.param("id");
      const res = hub.mergeItems(targetItemId, {
        sourceItemId,
        ...(typeof body.preferSourceWatchSource === "boolean"
          ? { preferSourceWatchSource: body.preferSourceWatchSource }
          : {}),
      });
      hub.markUserSeen(targetItemId);
      return c.json(res);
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

  // ── 网易云音乐候选搜索（单曲 / 专辑 / 歌单） ──
  app.get("/api/v1/hub/music/search", async (c) => {
    const q = (c.req.query("q") ?? "").trim();
    if (!q) return c.json({ candidates: [] });
    const rawType = (c.req.query("type") ?? "track").trim().toLowerCase();
    const musicType: HubMusicType = isValidHubMusicType(rawType) ? rawType : "track";
    const rawLimit = Number(c.req.query("limit") ?? 15);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(30, Math.floor(rawLimit))) : 15;
    try {
      const candidates = await hub.searchMusic(q, musicType, limit);
      return c.json({ candidates });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 网易云账号歌单列表（用于一键导入架子） ──
  app.get("/api/v1/hub/music/netease-playlists", async (c) => {
    try {
      const playlists = await hub.listNeteasePlaylists();
      return c.json({ playlists });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 一键送进迷你唱片胶囊播放（单曲 / 专辑 / 歌单） ──
  app.post("/api/v1/hub/items/:id/play", async (c) => {
    const body = (await parseJsonObject(c)) ?? {};
    const trackId = typeof body.trackId === "string" && body.trackId.trim() ? body.trackId.trim() : undefined;
    try {
      const state = await hub.playMusicItem(c.req.param("id"), { trackId });
      return c.json({ ok: true, state });
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 读取单曲同步歌词（供详情页展阅与选句摘录） ──
  app.get("/api/v1/hub/items/:id/lyrics", async (c) => {
    try {
      const lyrics = await hub.getMusicLyrics(c.req.param("id"));
      return c.json(lyrics);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  // ── 双人主题歌单增删网易云曲目 ──
  app.post("/api/v1/hub/items/:id/tracks", async (c) => {
    const body = await parseJsonObject(c);
    if (!body) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    const neteaseId = typeof body.neteaseId === "string" ? body.neteaseId.trim() : "";
    if (!neteaseId) {
      return c.json({ error: { code: "INVALID_NETEASE_ID", message: "请提供 neteaseId" } }, 400);
    }
    try {
      const item = await hub.addMusicPlaylistTrack(
        c.req.param("id"),
        {
          neteaseId,
          title: typeof body.title === "string" ? body.title : undefined,
          artist: typeof body.artist === "string" ? body.artist : undefined,
          album: typeof body.album === "string" ? body.album : undefined,
          durationSec:
            typeof body.durationSec === "number" && Number.isFinite(body.durationSec) && body.durationSec > 0
              ? Math.round(body.durationSec)
              : undefined,
          coverUrl: typeof body.coverUrl === "string" ? body.coverUrl : undefined,
        },
        "user",
      );
      return c.json({ item }, 201);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.delete("/api/v1/hub/items/:id/tracks/:trackId", (c) => {
    try {
      const item = hub.removeMusicPlaylistTrack(c.req.param("id"), c.req.param("trackId"));
      return c.json({ item });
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

  // ── OpenList 只读影视片库接入（Spec 12 §4.2） ──
  app.get("/api/v1/hub/openlist/config", async (c) => {
    try {
      const cfg = await hub.getOpenListConfigView();
      return c.json(cfg);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.put("/api/v1/hub/openlist/config", async (c) => {
    const body = await parseJsonObject(c);
    if (!body) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    try {
      if (
        body.authMode !== undefined &&
        body.authMode !== "guest" &&
        body.authMode !== "token" &&
        body.authMode !== "password"
      ) {
        return c.json(
          { error: { code: "INVALID_AUTH_MODE", message: "authMode 须为 guest / token / password" } },
          400,
        );
      }
      const updated = await hub.updateOpenListConfig({
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
        ...(typeof body.baseUrl === "string" ? { baseUrl: body.baseUrl } : {}),
        ...(typeof body.rootPath === "string" ? { rootPath: body.rootPath } : {}),
        ...(body.authMode === "guest" || body.authMode === "token" || body.authMode === "password"
          ? { authMode: body.authMode }
          : {}),
        ...(typeof body.username === "string" ? { username: body.username } : {}),
        ...(typeof body.timeoutMs === "number" ? { timeoutMs: body.timeoutMs } : {}),
        ...(body.token === null || typeof body.token === "string"
          ? { token: body.token as string | null }
          : {}),
        ...(body.password === null || typeof body.password === "string"
          ? { password: body.password as string | null }
          : {}),
      });
      return c.json(updated);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.post("/api/v1/hub/openlist/test", async (c) => {
    const body = (await parseJsonObject(c)) ?? {};
    try {
      const result = await hub.testOpenListConnection(
        {
          ...(typeof body.baseUrl === "string" ? { baseUrl: body.baseUrl } : {}),
          ...(typeof body.rootPath === "string" ? { rootPath: body.rootPath } : {}),
          ...(body.authMode === "guest" || body.authMode === "token" || body.authMode === "password"
            ? { authMode: body.authMode }
            : {}),
          ...(typeof body.username === "string" ? { username: body.username } : {}),
          ...(typeof body.timeoutMs === "number" ? { timeoutMs: body.timeoutMs } : {}),
          ...(body.token === null || typeof body.token === "string"
            ? { token: body.token as string | null }
            : {}),
          ...(body.password === null || typeof body.password === "string"
            ? { password: body.password as string | null }
            : {}),
        },
        c.req.raw.signal,
      );
      return c.json(result);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.get("/api/v1/hub/openlist/list", async (c) => {
    try {
      const rawPath = c.req.query("path");
      const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
      const result = await hub.browseOpenList(rawPath, {
        refresh,
        signal: c.req.raw.signal,
      });
      return c.json(result);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.post("/api/v1/hub/openlist/import", async (c) => {
    const body = await parseJsonObject(c);
    if (!body) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    try {
      const status = isValidParticipantStatus(body.status) ? body.status : undefined;
      if (body.mode === "directory") {
        const dirPath = typeof body.dirPath === "string" ? body.dirPath.trim() : "";
        if (!dirPath) {
          return c.json({ error: { code: "MISSING_DIR_PATH", message: "请提供 dirPath" } }, 400);
        }
        const skipPaths = Array.isArray(body.skipPaths)
          ? body.skipPaths
              .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
              .slice(0, 500)
          : undefined;
        const res = await hub.importFromOpenList(
          {
            mode: "directory",
            dirPath,
            ...(status ? { status } : {}),
            ...(typeof body.throttleMs === "number" ? { throttleMs: body.throttleMs } : {}),
            ...(typeof body.maxItems === "number" ? { maxItems: body.maxItems } : {}),
            ...(skipPaths && skipPaths.length > 0 ? { skipPaths } : {}),
          },
          c.req.raw.signal,
        );
        const httpStatus = res.imported.length > 0 ? 201 : 200;
        return c.json(res, httpStatus);
      }
      const targetPath = typeof body.path === "string" ? body.path.trim() : "";
      if (!targetPath) {
        return c.json({ error: { code: "MISSING_PATH", message: "请提供 path" } }, 400);
      }
      let tmdbId: number | undefined;
      if (body.tmdbId !== undefined && body.tmdbId !== null) {
        if (typeof body.tmdbId !== "number" || !Number.isInteger(body.tmdbId) || body.tmdbId <= 0) {
          return c.json({ error: { code: "INVALID_TMDB_ID", message: "tmdbId 须为正整数" } }, 400);
        }
        tmdbId = body.tmdbId;
      }
      let year: number | undefined;
      if (body.year !== undefined && body.year !== null) {
        if (
          typeof body.year !== "number" ||
          !Number.isInteger(body.year) ||
          body.year < 1880 ||
          body.year > 2100
        ) {
          return c.json(
            { error: { code: "INVALID_YEAR", message: "year 须为 1880..2100 的整数" } },
            400,
          );
        }
        year = body.year;
      }
      const res = await hub.importFromOpenList(
        {
          mode: "single",
          path: targetPath,
          ...(typeof body.isDir === "boolean" ? { isDir: body.isDir } : {}),
          ...(status ? { status } : {}),
          ...(tmdbId ? { tmdbId } : {}),
          ...(body.mediaType === "tv" || body.mediaType === "movie" ? { mediaType: body.mediaType } : {}),
          ...(typeof body.title === "string" ? { title: body.title } : {}),
          ...(year !== undefined ? { year } : {}),
          ...(typeof body.replaceWatchSource === "boolean"
            ? { replaceWatchSource: body.replaceWatchSource }
            : {}),
        },
        c.req.raw.signal,
      );
      const httpStatus = res.imported.length > 0 ? 201 : 200;
      return c.json(res, httpStatus);
    } catch (err) {
      const e = hubErrorResponse(err);
      return c.json(e.body, e.status);
    }
  });

  app.post("/api/v1/hub/openlist/resolve", async (c) => {
    const body = await parseJsonObject(c);
    if (!body) {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体须为 JSON 对象" } }, 400);
    }
    try {
      let season: number | undefined;
      if (body.season !== undefined && body.season !== null) {
        if (typeof body.season !== "number" || !Number.isInteger(body.season) || body.season <= 0) {
          return c.json({ error: { code: "INVALID_SEASON", message: "season 须为正整数" } }, 400);
        }
        season = body.season;
      }
      let episode: number | undefined;
      if (body.episode !== undefined && body.episode !== null) {
        if (typeof body.episode !== "number" || !Number.isInteger(body.episode) || body.episode <= 0) {
          return c.json({ error: { code: "INVALID_EPISODE", message: "episode 须为正整数" } }, 400);
        }
        episode = body.episode;
      }
      const resolved = await hub.resolveOpenListPlayback(
        {
          ...(typeof body.itemId === "string" ? { itemId: body.itemId } : {}),
          ...(typeof body.path === "string" ? { path: body.path } : {}),
          ...(typeof body.isDir === "boolean" ? { isDir: body.isDir } : {}),
          ...(typeof body.episodePath === "string" ? { episodePath: body.episodePath } : {}),
          ...(season !== undefined ? { season } : {}),
          ...(episode !== undefined ? { episode } : {}),
          ...(typeof body.recordLastFile === "boolean"
            ? { recordLastFile: body.recordLastFile }
            : {}),
        },
        c.req.raw.signal,
      );
      return c.json(resolved);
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
        ...(typeof body.chapter === "number" ? { chapter: body.chapter } : {}),
        ...(typeof body.para === "number" ? { para: body.para } : {}),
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
        ...(typeof body.chapter === "number" ? { chapter: body.chapter } : {}),
        ...(typeof body.para === "number" ? { para: body.para } : {}),
        ...(typeof body.spoilerGuard === "boolean" ? { spoilerGuard: body.spoilerGuard } : {}),
        ...(typeof body.replyToNoteId === "string" && body.replyToNoteId.trim()
          ? { replyToNoteId: body.replyToNoteId.trim() }
          : {}),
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
