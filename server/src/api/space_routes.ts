import type { Hono } from "hono";
import type { Clock } from "../core/clock.ts";
import type { PsyberConfig } from "../core/config.ts";
import type { SseHub } from "../engine/sse.ts";
import { isCapsuleConcealed } from "../extensions/space/frontmatter.ts";
import {
  CapsuleSealedError,
  DeskOwnershipError,
  FileTooLargeError,
  type SpaceService,
} from "../extensions/space/service.ts";
import {
  VALID_COLLECTION_KINDS,
  type CollectionKind,
  type DrawerAccessDecision,
  type SpaceNoteKind,
  type UserSharePayload,
} from "../extensions/space/types.ts";
import type { EventStore } from "../store/events.ts";

export interface SpaceRouteDeps {
  space: SpaceService;
  events: EventStore;
  clock: Clock;
  sse?: SseHub;
  getConfig: () => PsyberConfig;
  getActiveSessionId: () => string;
  /** 将用户抽屉一次性分享卡通过既有聊天/门缝通道送入当前会话 */
  sendUserShareMessage: (input: {
    userShare: UserSharePayload;
    message?: string;
    clientMessageId?: string;
  }) => Promise<{
    ok: true;
    eventId: string;
    turnId: string | null;
    kind: "chat" | "door_note";
    deferredByDnd?: boolean;
  } | {
    ok: false;
    status: 409 | 410 | 400;
    code: string;
    message: string;
  }>;
}

function parseNoteKind(raw: unknown): SpaceNoteKind | undefined {
  return raw === "note" || raw === "checklist" ? raw : undefined;
}

function parseImages(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    .map((x) => x.trim())
    .slice(0, 12);
}

/**
 * 挂载 Spec 09 共享书桌（/api/v1/desk/*）与双向对称抽屉（/api/v1/drawer/*）路由。
 */
export function registerSpaceRoutes(app: Hono, deps: SpaceRouteDeps): void {
  const { space, events, sse } = deps;

  // ==================== 1. 共享书桌（/api/v1/desk/*） ====================

  app.get("/api/v1/desk", async (c) => {
    const rawLimit = Number(c.req.query("doorLimit"));
    const doorLimit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 30;
    const overview = await space.listDesk({ doorLimit });
    return c.json(overview);
  });

  app.get("/api/v1/desk/file", async (c) => {
    const relPath = c.req.query("path") ?? "";
    if (!relPath.trim()) {
      return c.json({ error: { code: "INVALID_PATH", message: "缺少 path 参数" } }, 400);
    }
    const peekRaw = (c.req.query("peek") ?? "").trim().toLowerCase();
    const peek = peekRaw === "1" || peekRaw === "true";
    try {
      const detail = await space.readDeskFile(relPath, { maskSealed: true });
      if (!detail) {
        return c.json({ error: { code: "NOT_FOUND", message: "找不到对应的书桌文件" } }, 404);
      }
      if (!peek && c.req.method !== "HEAD" && space.markDeskUserSeen(detail.path)) {
        sse?.emit("desk.updated", { action: "seen", path: detail.path });
      }
      return c.json({ item: detail });
    } catch (err) {
      return c.json(
        { error: { code: "INVALID_PATH", message: err instanceof Error ? err.message : "非法路径" } },
        400,
      );
    }
  });

  app.get("/api/v1/desk/raw", async (c) => {
    const relPath = c.req.query("path") ?? "";
    if (!relPath.trim()) {
      return c.json({ error: { code: "INVALID_PATH", message: "缺少 path 参数" } }, 400);
    }
    const peekRaw = (c.req.query("peek") ?? "").trim().toLowerCase();
    const peek = peekRaw === "1" || peekRaw === "true";
    try {
      const meta = await space.statDeskRawFile(relPath);
      if (!meta) {
        return c.json({ error: { code: "NOT_FOUND", message: "找不到对应的书桌文件" } }, 404);
      }
      const totalLength = meta.size;
      const encodedName = encodeURIComponent(meta.name).replace(
        /['()*]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      const etag = `"${totalLength.toString(36)}-${meta.mtimeMs.toString(36)}"`;
      const contentType =
        meta.mimeType.startsWith("text/") ||
        meta.mimeType === "application/xml" ||
        meta.mimeType === "application/xhtml+xml" ||
        meta.mimeType === "image/svg+xml"
          ? `${meta.mimeType}; charset=utf-8`
          : meta.mimeType;
      const headers: Record<string, string> = {
        "Content-Type": contentType,
        "Cache-Control": "no-cache",
        "ETag": etag,
        "Accept-Ranges": "bytes",
        "Content-Disposition": `inline; filename*=UTF-8''${encodedName}`,
        "X-Content-Type-Options": "nosniff",
      };
      if (meta.mimeType === "image/svg+xml") {
        // 离线沙盒 CSP：强制不透明来源并禁用 SVG 脚本执行
        headers["Content-Security-Policy"] =
          "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none';";
      } else if (
        meta.mimeType === "text/html" ||
        meta.mimeType === "application/xml" ||
        meta.mimeType === "application/xhtml+xml" ||
        meta.mimeType === "text/xml"
      ) {
        // 离线沙盒 CSP：以 `sandbox allow-scripts` 隔离同源存储与顶层跳转，且严禁外部网络请求或表单提交
        headers["Content-Security-Policy"] =
          "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none';";
      }

      const ifRange = c.req.header("if-range")?.trim();
      const rangeAllowed = !ifRange || ifRange === etag;
      const rangeHeader = c.req.header("range")?.trim();
      const isBytesUnit = Boolean(rangeHeader && /^bytes=/i.test(rangeHeader));
      const isMultiRange = Boolean(rangeHeader && rangeHeader.includes(","));
      // 按 RFC 9110 §14.2：非 bytes 单位、多段 Range 或 If-Range 不匹配时忽略 Range 返回 200 完整内容
      if (rangeHeader && rangeAllowed && isBytesUnit && !isMultiRange) {
        if (totalLength <= 0) {
          return new Response(null, {
            status: 416,
            headers: { "Content-Range": "bytes */0" },
          });
        }
        const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
        if (!match || (!match[1] && !match[2])) {
          return new Response(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${totalLength}` },
          });
        }
        let start = match[1] ? Number.parseInt(match[1], 10) : 0;
        let end = match[2] ? Number.parseInt(match[2], 10) : totalLength - 1;
        if (!match[1] && match[2]) {
          // suffix-byte-range-spec: bytes=-500
          const suffixLen = Number.parseInt(match[2], 10);
          start = Math.max(0, totalLength - suffixLen);
          end = totalLength - 1;
        }
        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          start < 0 ||
          start >= totalLength ||
          end < start
        ) {
          return new Response(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${totalLength}` },
          });
        }
        end = Math.min(end, totalLength - 1);
        if (!peek && c.req.method !== "HEAD" && space.markDeskUserSeen(meta.path)) {
          sse?.emit("desk.updated", { action: "seen", path: meta.path });
        }
        const sliceLen = end - start + 1;
        headers["Content-Range"] = `bytes ${start}-${end}/${totalLength}`;
        headers["Content-Length"] = String(sliceLen);
        return new Response(Bun.file(meta.absPath).slice(start, end + 1), {
          status: 206,
          headers,
        });
      }

      if (!peek && c.req.method !== "HEAD" && space.markDeskUserSeen(meta.path)) {
        sse?.emit("desk.updated", { action: "seen", path: meta.path });
      }
      headers["Content-Length"] = String(totalLength);
      return new Response(Bun.file(meta.absPath), {
        status: 200,
        headers,
      });
    } catch (err) {
      if (err instanceof CapsuleSealedError) {
        return c.json({ error: { code: err.code, message: err.message } }, 409);
      }
      if (err instanceof FileTooLargeError) {
        return c.json({ error: { code: err.code, message: err.message } }, 413);
      }
      return c.json(
        { error: { code: "INVALID_PATH", message: err instanceof Error ? err.message : "读取失败" } },
        400,
      );
    }
  });

  app.post("/api/v1/desk/notes", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const content = typeof body.content === "string" ? body.content : "";
    const title = typeof body.title === "string" ? body.title : undefined;
    if (!content.trim() && !title?.trim()) {
      return c.json({ error: { code: "EMPTY_CONTENT", message: "标题和正文不能同时为空" } }, 400);
    }
    try {
      const item = await space.createDeskNote({
        title,
        kind: parseNoteKind(body.kind),
        content,
        pinned: body.pinned === true,
        images: parseImages(body.images),
        unlockAt: typeof body.unlockAt === "string" ? body.unlockAt : undefined,
        folder: typeof body.folder === "string" ? body.folder : undefined,
        author: "user",
      });
      space.markDeskUserActivity(item.path, "created");
      sse?.emit("desk.updated", { action: "created", path: item.path });
      const responseItem = isCapsuleConcealed(item.capsuleState)
        ? { ...item, content: "", raw: "" }
        : item;
      return c.json({ item: responseItem }, 201);
    } catch (err) {
      return c.json(
        { error: { code: "DESK_WRITE_FAILED", message: err instanceof Error ? err.message : "创建失败" } },
        400,
      );
    }
  });

  app.patch("/api/v1/desk/file", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const relPath = typeof body.path === "string" ? body.path.trim() : "";
    if (!relPath) {
      return c.json({ error: { code: "INVALID_PATH", message: "缺少目标文件 path" } }, 400);
    }
    try {
      const item = await space.updateDeskFile({
        path: relPath,
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(typeof body.content === "string" ? { content: body.content } : {}),
        ...(parseNoteKind(body.kind) ? { kind: parseNoteKind(body.kind) } : {}),
        ...(typeof body.pinned === "boolean" ? { pinned: body.pinned } : {}),
        ...(body.images !== undefined ? { images: parseImages(body.images) ?? [] } : {}),
        ...(body.unlockAt === null || typeof body.unlockAt === "string"
          ? { unlockAt: body.unlockAt }
          : {}),
      });
      if (!item) {
        return c.json({ error: { code: "NOT_FOUND", message: "找不到对应的书桌文件" } }, 404);
      }
      space.markDeskUserSeen(item.path);
      space.markDeskUserActivity(item.path, "updated");
      sse?.emit("desk.updated", { action: "updated", path: item.path });
      const responseItem = isCapsuleConcealed(item.capsuleState)
        ? { ...item, content: "", raw: "" }
        : item;
      return c.json({ item: responseItem });
    } catch (err) {
      if (err instanceof CapsuleSealedError) {
        return c.json({ error: { code: err.code, message: err.message } }, 409);
      }
      return c.json(
        { error: { code: "DESK_WRITE_FAILED", message: err instanceof Error ? err.message : "更新失败" } },
        400,
      );
    }
  });

  app.delete("/api/v1/desk/file", async (c) => {
    const relPath = c.req.query("path") ?? "";
    if (!relPath.trim()) {
      return c.json({ error: { code: "INVALID_PATH", message: "缺少 path 参数" } }, 400);
    }
    try {
      const deleted = await space.deleteDeskFile(relPath);
      if (!deleted) {
        return c.json({ error: { code: "NOT_FOUND", message: "找不到对应的书桌文件" } }, 404);
      }
      space.markDeskUserSeen(relPath);
      space.clearDeskUserActivity(relPath);
      sse?.emit("desk.updated", { action: "deleted", path: relPath });
      return c.json({ ok: true, path: relPath });
    } catch (err) {
      return c.json(
        { error: { code: "INVALID_PATH", message: err instanceof Error ? err.message : "删除失败" } },
        400,
      );
    }
  });

  app.post("/api/v1/desk/unseal", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const relPath = typeof body.path === "string" ? body.path.trim() : "";
    if (!relPath) {
      return c.json({ error: { code: "INVALID_PATH", message: "缺少 path" } }, 400);
    }
    try {
      const before = await space.readDeskFile(relPath, { maskSealed: true });
      const wasConcealed = Boolean(before && isCapsuleConcealed(before.capsuleState));
      const item = await space.unsealDeskNote(relPath);
      if (!item) {
        return c.json({ error: { code: "NOT_FOUND", message: "找不到对应的书桌文件" } }, 404);
      }
      space.markDeskUserSeen(item.path);
      if (wasConcealed) {
        space.markDeskUserActivity(item.path, "unsealed");
      }
      sse?.emit("desk.updated", { action: "unsealed", path: item.path });
      return c.json({ ok: true, item });
    } catch (err) {
      return c.json(
        { error: { code: "UNSEAL_FAILED", message: err instanceof Error ? err.message : "拆封失败" } },
        400,
      );
    }
  });

  app.post("/api/v1/desk/move-to-drawer", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const relPath = typeof body.path === "string" ? body.path.trim() : "";
    if (!relPath) {
      return c.json({ error: { code: "INVALID_PATH", message: "缺少 path" } }, 400);
    }
    try {
      const note = await space.moveDeskToUserDrawer(relPath);
      if (!note) {
        return c.json({ error: { code: "NOT_FOUND", message: "找不到对应的书桌文件" } }, 404);
      }
      space.markDeskUserSeen(relPath);
      space.clearDeskUserActivity(relPath);
      sse?.emit("desk.updated", { action: "moved_out", path: relPath });
      sse?.emit("drawer.updated", { scope: "mine", id: note.id });
      const responseNote = isCapsuleConcealed(note.capsuleState)
        ? { ...note, content: "", raw: "" }
        : note;
      return c.json({ ok: true, note: responseNote });
    } catch (err) {
      if (err instanceof DeskOwnershipError) {
        return c.json({ error: { code: err.code, message: err.message } }, 403);
      }
      return c.json(
        { error: { code: "MOVE_FAILED", message: err instanceof Error ? err.message : "收回抽屉失败" } },
        400,
      );
    }
  });

  app.post("/api/v1/desk/seen", async (c) => {
    let body: Record<string, unknown> = {};
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const all = body.all === true;
    const relPath = typeof body.path === "string" ? body.path.trim() : "";
    let changed = false;
    if (all) {
      changed = space.markAllDeskUserSeen();
    } else if (relPath) {
      changed = space.markDeskUserSeen(relPath);
    }
    if (changed) {
      sse?.emit("desk.updated", { action: "seen", ...(relPath ? { path: relPath } : {}) });
    }
    const unseenPaths = await space.getDeskUnseenPaths();
    return c.json({ ok: true, unseenCount: unseenPaths.length });
  });

  // ==================== 2. 我的抽屉 · 随手记/日记/私人清单 ====================

  app.get("/api/v1/drawer/mine/notes", async (c) => {
    const kind = parseNoteKind(c.req.query("kind"));
    const q = c.req.query("q") ?? undefined;
    const items = await space.listUserNotes({ kind, q });
    return c.json({ items });
  });

  app.get("/api/v1/drawer/mine/notes/:id", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    try {
      const item = await space.readUserNote(id, { maskSealed: true });
      if (!item) {
        return c.json({ error: { code: "NOT_FOUND", message: "找不到对应的抽屉笔记" } }, 404);
      }
      return c.json({ item });
    } catch (err) {
      return c.json(
        { error: { code: "INVALID_ID", message: err instanceof Error ? err.message : "非法 ID" } },
        400,
      );
    }
  });

  app.post("/api/v1/drawer/mine/notes", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const content = typeof body.content === "string" ? body.content : "";
    const title = typeof body.title === "string" ? body.title : undefined;
    if (!content.trim() && !title?.trim()) {
      return c.json({ error: { code: "EMPTY_CONTENT", message: "标题和正文不能同时为空" } }, 400);
    }
    try {
      const item = await space.createUserNote({
        title,
        kind: parseNoteKind(body.kind),
        content,
        visibleTitle: body.visibleTitle === true,
        images: parseImages(body.images),
        unlockAt: typeof body.unlockAt === "string" ? body.unlockAt : undefined,
      });
      sse?.emit("drawer.updated", { scope: "mine", id: item.id });
      const responseItem = isCapsuleConcealed(item.capsuleState)
        ? { ...item, content: "", raw: "" }
        : item;
      return c.json({ item: responseItem }, 201);
    } catch (err) {
      return c.json(
        { error: { code: "DRAWER_WRITE_FAILED", message: err instanceof Error ? err.message : "创建失败" } },
        400,
      );
    }
  });

  app.patch("/api/v1/drawer/mine/notes/:id", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    let body: Record<string, unknown>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    try {
      const pendingBeforeIds =
        body.visibleTitle === false
          ? space
              .listAccessRequests()
              .incoming.filter((r) => r.status === "pending" && r.targetId === id)
              .map((r) => r.id)
          : [];
      const item = await space.updateUserNote(id, {
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(typeof body.content === "string" ? { content: body.content } : {}),
        ...(parseNoteKind(body.kind) ? { kind: parseNoteKind(body.kind) } : {}),
        ...(typeof body.visibleTitle === "boolean" ? { visibleTitle: body.visibleTitle } : {}),
        ...(body.images !== undefined ? { images: parseImages(body.images) ?? [] } : {}),
        ...(body.unlockAt === null || typeof body.unlockAt === "string"
          ? { unlockAt: body.unlockAt }
          : {}),
      });
      if (!item) {
        return c.json({ error: { code: "NOT_FOUND", message: "找不到对应的抽屉笔记" } }, 404);
      }
      sse?.emit("drawer.updated", { scope: "mine", id: item.id });
      if (pendingBeforeIds.length > 0) {
        for (const req of space.listRequestsByIds(pendingBeforeIds)) {
          sse?.emit("drawer.request.updated", { request: req });
        }
      }
      const responseItem = isCapsuleConcealed(item.capsuleState)
        ? { ...item, content: "", raw: "" }
        : item;
      return c.json({ item: responseItem });
    } catch (err) {
      if (err instanceof CapsuleSealedError) {
        return c.json({ error: { code: err.code, message: err.message } }, 409);
      }
      return c.json(
        { error: { code: "DRAWER_WRITE_FAILED", message: err instanceof Error ? err.message : "更新失败" } },
        400,
      );
    }
  });

  app.delete("/api/v1/drawer/mine/notes/:id", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    try {
      const pendingBeforeIds = space
        .listAccessRequests()
        .incoming.filter((r) => r.status === "pending" && r.targetId === id)
        .map((r) => r.id);
      const deleted = await space.deleteUserNote(id);
      if (!deleted) {
        return c.json({ error: { code: "NOT_FOUND", message: "找不到对应的抽屉笔记" } }, 404);
      }
      sse?.emit("drawer.updated", { scope: "mine", id });
      if (pendingBeforeIds.length > 0) {
        for (const req of space.listRequestsByIds(pendingBeforeIds)) {
          sse?.emit("drawer.request.updated", { request: req });
        }
      }
      return c.json({ ok: true, id });
    } catch (err) {
      return c.json(
        { error: { code: "INVALID_ID", message: err instanceof Error ? err.message : "非法 ID" } },
        400,
      );
    }
  });

  app.post("/api/v1/drawer/mine/notes/:id/unseal", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    try {
      const item = await space.unsealUserNote(id);
      if (!item) {
        return c.json({ error: { code: "NOT_FOUND", message: "找不到对应的抽屉笔记" } }, 404);
      }
      sse?.emit("drawer.updated", { scope: "mine", id: item.id });
      return c.json({ ok: true, item });
    } catch (err) {
      return c.json(
        { error: { code: "UNSEAL_FAILED", message: err instanceof Error ? err.message : "拆封失败" } },
        400,
      );
    }
  });

  app.post("/api/v1/drawer/mine/notes/:id/move-to-desk", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    try {
      const moved = await space.moveUserNoteToDesk(id);
      if (!moved) {
        return c.json({ error: { code: "NOT_FOUND", message: "找不到对应的抽屉笔记" } }, 404);
      }
      space.markDeskUserActivity(moved.deskPath, "moved");
      for (const req of moved.resolvedRequests) {
        events.append({
          sessionId: deps.getActiveSessionId(),
          role: "system",
          kind: "request.decided",
          content: `对方把你先前请求查阅的「${req.targetTitle}」搬上了共享书桌（desk/${moved.deskPath}）`,
          metadata: {
            requestId: req.id,
            decision: "move_to_desk",
            deskPath: moved.deskPath,
            title: req.targetTitle,
          },
        });
        sse?.emit("drawer.request.updated", { request: req });
      }
      sse?.emit("desk.updated", { action: "moved", path: moved.deskPath });
      sse?.emit("drawer.updated", { scope: "mine", id });
      const responseItem = isCapsuleConcealed(moved.item.capsuleState)
        ? { ...moved.item, content: "", raw: "" }
        : moved.item;
      return c.json({ ok: true, deskPath: moved.deskPath, item: responseItem });
    } catch (err) {
      return c.json(
        { error: { code: "MOVE_FAILED", message: err instanceof Error ? err.message : "搬上书桌失败" } },
        400,
      );
    }
  });

  app.post("/api/v1/drawer/mine/notes/:id/share-once", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    let body: { message?: unknown; clientMessageId?: unknown } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) body = JSON.parse(text);
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    let note;
    try {
      note = await space.readUserNote(id);
    } catch (err) {
      return c.json(
        { error: { code: "INVALID_ID", message: err instanceof Error ? err.message : "非法 ID" } },
        400,
      );
    }
    if (!note) {
      return c.json({ error: { code: "NOT_FOUND", message: "找不到对应的抽屉笔记" } }, 404);
    }
    if (isCapsuleConcealed(note.capsuleState)) {
      return c.json(
        { error: { code: "CAPSULE_SEALED", message: "这封时间胶囊尚未拆封，请先拆开火漆后再分享" } },
        409,
      );
    }
    const sent = await deps.sendUserShareMessage({
      userShare: {
        noteId: note.id,
        title: note.title,
        content: note.content,
        ...(note.images.length > 0 ? { images: note.images } : {}),
        oneTime: true,
      },
      message: typeof body.message === "string" ? body.message : undefined,
      clientMessageId: typeof body.clientMessageId === "string" ? body.clientMessageId : undefined,
    });
    if (!sent.ok) {
      return c.json({ error: { code: sent.code, message: sent.message } }, sent.status);
    }
    return c.json(sent, 201);
  });

  // ==================== 3. 我的抽屉 · 私藏匣（Collections） ====================

  app.get("/api/v1/drawer/mine/collections", (c) => {
    const rawKind = c.req.query("kind");
    const kind =
      rawKind && VALID_COLLECTION_KINDS.has(rawKind as CollectionKind)
        ? (rawKind as CollectionKind)
        : undefined;
    const q = c.req.query("q") ?? undefined;
    const before = c.req.query("before") ?? undefined;
    const rawLimit = Number(c.req.query("limit"));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 50;
    const items = space.listCollections({ kind, q, before, limit });
    return c.json({ items });
  });

  app.post("/api/v1/drawer/mine/collections", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const kind = typeof body.kind === "string" ? body.kind.trim() : "";
    if (!VALID_COLLECTION_KINDS.has(kind as CollectionKind)) {
      return c.json({ error: { code: "INVALID_KIND", message: "不支持的收藏类型" } }, 400);
    }
    const excerpt = typeof body.excerpt === "string" ? body.excerpt : "";
    const mediaHash = typeof body.mediaHash === "string" ? body.mediaHash : null;
    if (!excerpt.trim() && !mediaHash) {
      return c.json({ error: { code: "EMPTY_COLLECTION", message: "收藏内容与媒体不能同时为空" } }, 400);
    }
    const { item, duplicate } = space.createCollection({
      kind: kind as CollectionKind,
      title: typeof body.title === "string" ? body.title : null,
      excerpt,
      note: typeof body.note === "string" ? body.note : "",
      mediaHash,
      sourceEventId: typeof body.sourceEventId === "string" ? body.sourceEventId : null,
      sourceSessionId: typeof body.sourceSessionId === "string" ? body.sourceSessionId : null,
      sourceHubItemId: typeof body.sourceHubItemId === "string" ? body.sourceHubItemId : null,
      sourceAuthor:
        body.sourceAuthor === "user" || body.sourceAuthor === "resident"
          ? body.sourceAuthor
          : null,
      sourceCreatedAt: typeof body.sourceCreatedAt === "number" ? body.sourceCreatedAt : null,
      tags: Array.isArray(body.tags)
        ? body.tags.filter((x): x is string => typeof x === "string")
        : [],
    });
    sse?.emit("drawer.updated", { scope: "collections", id: item.id });
    return c.json({ item, duplicate }, duplicate ? 200 : 201);
  });

  app.patch("/api/v1/drawer/mine/collections/:id", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    let body: Record<string, unknown>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const item = space.updateCollection(id, {
      ...(body.title === null || typeof body.title === "string" ? { title: body.title } : {}),
      ...(typeof body.note === "string" ? { note: body.note } : {}),
      ...(Array.isArray(body.tags)
        ? { tags: body.tags.filter((x): x is string => typeof x === "string") }
        : {}),
    });
    if (!item) {
      return c.json({ error: { code: "NOT_FOUND", message: "找不到对应的私藏条目" } }, 404);
    }
    sse?.emit("drawer.updated", { scope: "collections", id: item.id });
    return c.json({ item });
  });

  app.delete("/api/v1/drawer/mine/collections/:id", (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    const deleted = space.deleteCollection(id);
    if (!deleted) {
      return c.json({ error: { code: "NOT_FOUND", message: "找不到对应的私藏条目" } }, 404);
    }
    sse?.emit("drawer.updated", { scope: "collections", id });
    return c.json({ ok: true, id });
  });

  // ==================== 4. TA 的抽屉与双向查阅请求 ====================

  const handleListResidentDrawer = async () => {
    const items = await space.listResidentDrawerForUser();
    return { items };
  };

  app.get("/api/v1/drawer/resident", async (c) => c.json(await handleListResidentDrawer()));
  app.get("/api/v1/drawer", async (c) => c.json(await handleListResidentDrawer()));

  // Spec 09：正式退役 App 内单向强拆抽屉接口，改由对称查阅请求替代
  app.post("/api/v1/drawer/:id/open", (c) => {
    return c.json(
      {
        error: {
          code: "DRAWER_DIRECT_OPEN_RETIRED",
          message: "App 内已取消直接拆封对方抽屉，请改用查阅请求（POST /api/v1/drawer/requests）礼貌征求同意。",
        },
      },
      410,
    );
  });

  app.get("/api/v1/drawer/requests", (c) => {
    const rawLimit = Number(c.req.query("limit"));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 30;
    return c.json(space.listAccessRequests({ limit }));
  });

  app.post("/api/v1/drawer/requests", async (c) => {
    let body: { targetPath?: unknown; reason?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const targetPath = typeof body.targetPath === "string" ? body.targetPath.trim() : "";
    if (!targetPath) {
      return c.json({ error: { code: "INVALID_TARGET", message: "缺少 targetPath" } }, 400);
    }
    try {
      const request = await space.createRequestByUser({
        targetPath,
        reason: typeof body.reason === "string" ? body.reason : "",
      });
      sse?.emit("drawer.request.updated", { request });
      return c.json({ request }, 201);
    } catch (err) {
      return c.json(
        { error: { code: "REQUEST_FAILED", message: err instanceof Error ? err.message : "发起请求失败" } },
        400,
      );
    }
  });

  app.post("/api/v1/drawer/requests/:id/decide", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    let body: { decision?: unknown; replyNote?: unknown; clientMessageId?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const decision = typeof body.decision === "string" ? body.decision.trim() : "";
    if (decision !== "approve_once" && decision !== "move_to_desk" && decision !== "decline") {
      return c.json(
        { error: { code: "INVALID_DECISION", message: "decision 必须为 approve_once、move_to_desk 或 decline" } },
        400,
      );
    }
    const replyNote = typeof body.replyNote === "string" ? body.replyNote.trim() : "";
    try {
      const res = await space.decideRequestByUser({
        id,
        decision: decision as DrawerAccessDecision,
        replyNote,
      });

      let sharedTurn:
        | { eventId: string; turnId: string | null; kind: "chat" | "door_note"; deferredByDnd?: boolean }
        | undefined;

      if (decision === "approve_once" && res.userShare) {
        let sent;
        try {
          sent = await deps.sendUserShareMessage({
            userShare: res.userShare,
            message: replyNote || undefined,
            clientMessageId: typeof body.clientMessageId === "string" ? body.clientMessageId : undefined,
          });
        } catch (sendErr) {
          space.revertRequestToPending(res.request.id);
          throw sendErr;
        }
        if (!sent.ok) {
          const reverted = space.revertRequestToPending(res.request.id);
          if (reverted) sse?.emit("drawer.request.updated", { request: reverted });
          return c.json({ error: { code: sent.code, message: sent.message } }, sent.status);
        }
        space.attachShareEventToRequest(res.request.id, sent.eventId);
        res.request.shareEventId = sent.eventId;
        sharedTurn = {
          eventId: sent.eventId,
          turnId: sent.turnId,
          kind: sent.kind,
          ...(sent.deferredByDnd ? { deferredByDnd: true } : {}),
        };
      } else if (decision === "move_to_desk" && res.deskPath) {
        space.markDeskUserActivity(res.deskPath, "moved");
        events.append({
          sessionId: deps.getActiveSessionId(),
          role: "system",
          kind: "request.decided",
          content: `对方同意了你查阅「${res.request.targetTitle}」的请求，并把它搬上了共享书桌（desk/${res.deskPath}）${replyNote ? `，附言：「${replyNote}」` : ""}`,
          metadata: {
            requestId: res.request.id,
            decision,
            deskPath: res.deskPath,
            title: res.request.targetTitle,
          },
        });
        sse?.emit("desk.updated", { action: "moved", path: res.deskPath });
        sse?.emit("drawer.updated", { scope: "mine" });
      } else if (decision === "decline") {
        events.append({
          sessionId: deps.getActiveSessionId(),
          role: "system",
          kind: "request.decided",
          content: `对方婉拒了你查阅「${res.request.targetTitle}」的请求${replyNote ? `，附言：「${replyNote}」` : ""}`,
          metadata: {
            requestId: res.request.id,
            decision,
            title: res.request.targetTitle,
          },
        });
      }

      sse?.emit("drawer.request.updated", { request: res.request });
      const maskedDeskItem =
        res.deskItem && isCapsuleConcealed(res.deskItem.capsuleState)
          ? { ...res.deskItem, content: "", raw: "" }
          : res.deskItem;
      return c.json({
        ok: true,
        request: res.request,
        ...(res.deskPath ? { deskPath: res.deskPath, deskItem: maskedDeskItem } : {}),
        ...(sharedTurn ? { sharedTurn } : {}),
      });
    } catch (err) {
      if (err instanceof CapsuleSealedError) {
        return c.json({ error: { code: err.code, message: err.message } }, 409);
      }
      return c.json(
        { error: { code: "DECIDE_FAILED", message: err instanceof Error ? err.message : "处理请求失败" } },
        400,
      );
    }
  });

  app.post("/api/v1/drawer/requests/:id/cancel", (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    const cancelled = space.cancelRequestByUser(id);
    if (!cancelled) {
      return c.json({ error: { code: "NOT_FOUND", message: "找不到可撤回的待处理请求" } }, 404);
    }
    sse?.emit("drawer.request.updated", { request: cancelled });
    return c.json({ ok: true, request: cancelled });
  });
}
