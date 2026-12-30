import type { Hono } from "hono";
import type { Clock } from "../core/clock.ts";
import { mergeHubConfig, type PsyberConfig } from "../core/config.ts";
import { loadCredentials } from "../core/credentials.ts";
import type { MediaStore } from "../core/media.ts";
import { redactSecrets } from "../core/redact.ts";
import type { CinemaActivityPlugin, CinemaCharacterImportItem } from "../extensions/cinema.ts";
import { extractTitleAndYearHint } from "../extensions/cinema/cowatch/text_utils.ts";
import type { HubService } from "../extensions/hub/service.ts";
import {
  fetchTmdbCast,
  fetchTmdbProfileImage,
  isValidTmdbProfilePath,
  pickBestTmdbCandidate,
  searchTmdbMulti,
} from "../extensions/hub/tmdb.ts";
import {
  HubError,
  isPlaceholderCinemaTitle,
  normalizeMatchKey,
  type TmdbSearchCandidate,
} from "../extensions/hub/types.ts";

export interface CinemaRoutesDeps {
  cinema: CinemaActivityPlugin;
  clock: Clock;
  getConfig: () => PsyberConfig;
  dataDir?: string;
  media?: MediaStore;
  hub?: HubService;
  fetchImpl?: typeof fetch;
}

/**
 * 注册观影伴看（/api/v1/activities/cinema/*）全部 19 条路由，
 * 包含启停、画面帧/分镜/窗口/模式控制、伴看剧声回溯、角色库/提案审核与 TMDB 演职员绑定导入。
 */
export function registerCinemaRoutes(app: Hono, deps: CinemaRoutesDeps): void {
  const { cinema } = deps;

  app.post("/api/v1/activities/cinema/start", async (c) => {
    if (deps.getConfig().door.state === "departed") {
      return c.json(
        { error: { code: "RELATIONSHIP_DEPARTED", message: "Psyber 已正式告别，本档案已转为只读纪念态。" } },
        410,
      );
    }
    let body: {
      title?: string;
      source?: string;
      season?: number;
      episode?: number;
      durationSec?: number;
      topicHint?: string;
      mode?: string;
    } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) {
        body = JSON.parse(text) as typeof body;
      }
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    if (body.mode !== undefined && body.mode !== "together" && body.mode !== "solo") {
      return c.json(
        { error: { code: "INVALID_MODE", message: "mode 须为 together 或 solo" } },
        400,
      );
    }

    const started = await cinema.start({
      title: typeof body.title === "string" ? body.title : undefined,
      source: typeof body.source === "string" ? body.source : undefined,
      season: typeof body.season === "number" && Number.isFinite(body.season) ? body.season : undefined,
      episode: typeof body.episode === "number" && Number.isFinite(body.episode) ? body.episode : undefined,
      durationSec:
        typeof body.durationSec === "number" && Number.isFinite(body.durationSec)
          ? body.durationSec
          : undefined,
      topicHint: typeof body.topicHint === "string" ? body.topicHint : undefined,
      mode: body.mode === "solo" ? "solo" : "together",
      signal: c.req.raw.signal,
    });
    if (!started.ok) {
      if (started.code === "START_ABORTED") {
        return c.json(
          {
            error: {
              code: started.code,
              message: started.message,
            },
          },
          503,
        );
      }
      return c.json(
        {
          error: {
            code: started.code,
            message: `已有进行中的活动「${started.activeSession.title}」，请先结束当前活动`,
          },
          activeSession: started.activeSession,
        },
        409,
      );
    }
    return c.json({ session: started.session, bridge: started.bridge });
  });

  app.post("/api/v1/activities/cinema/frame", async (c) => {
    let body: {
      sessionId?: string;
      positionSec?: number;
      playbackState?: string;
      frameBase64?: string;
      mediaHash?: string;
      subtitle?: string;
      characters?: Array<{ name: string; aliases?: string; outfit?: string; relation?: string }>;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const positionSec =
      typeof body.positionSec === "number" && Number.isFinite(body.positionSec)
        ? Math.max(0, body.positionSec)
        : 0;
    const playbackState = body.playbackState === "paused" ? "paused" : "playing";

    let mediaHash =
      typeof body.mediaHash === "string" && body.mediaHash.trim() ? body.mediaHash.trim() : undefined;
    let frameSaved = false;
    if (typeof body.frameBase64 === "string" && body.frameBase64.trim() && deps.media) {
      const cleanB64 = body.frameBase64.replace(/^data:[^;,]+;base64,/i, "").replace(/\s+/g, "");
      const bytes = Buffer.from(cleanB64, "base64");
      if (bytes.byteLength > 512 * 1024) {
        return c.json(
          { error: { code: "PAYLOAD_TOO_LARGE", message: "单帧/四宫格解码体积超过 512 KB 上限" } },
          413,
        );
      }
      const saved = await deps.media.save({
        bytes,
        mimeType: "image/jpeg",
        origin: "cinema_frame",
        nowMs: deps.clock.now(),
        activitySessionId: typeof body.sessionId === "string" ? body.sessionId : cinema.getActiveSession()?.id ?? null,
        pinned: false,
      });
      mediaHash = saved.hash;
      frameSaved = true;
    }

    const rec = cinema.recordFrame({
      sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
      positionSec,
      playbackState,
      subtitle: typeof body.subtitle === "string" ? body.subtitle : undefined,
      mediaHash,
      characters: Array.isArray(body.characters) ? body.characters : undefined,
    });
    if (!rec.ok) {
      return c.json({ error: { code: "NO_ACTIVE_SESSION", message: rec.error } }, 404);
    }
    return c.json({
      accepted: true,
      frameSaved,
      ...(mediaHash ? { mediaHash } : {}),
      sessionStatus: rec.session.status,
      session: rec.session,
    });
  });

  app.post("/api/v1/activities/cinema/end", async (c) => {
    let body: { sessionId?: string; reason?: string } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) {
        body = JSON.parse(text) as typeof body;
      }
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const reason =
      body.reason === "finished" || body.reason === "timeout" ? body.reason : "user_ended";
    const res = await cinema.end({
      sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
      reason,
    });
    if (!res.ok) {
      return c.json({ error: { code: "NO_ACTIVE_SESSION", message: res.error } }, 404);
    }
    return c.json({ ok: true, sessionId: res.sessionId, endedAt: res.endedAt });
  });

  app.get("/api/v1/activities/cinema/grid", async (c) => {
    const rawIdx = c.req.query("index");
    const parsedIdx = rawIdx !== undefined ? Number.parseInt(rawIdx, 10) : 0;
    const index = Number.isFinite(parsedIdx) && parsedIdx >= 0 ? parsedIdx : 0;
    const img = await cinema.proxyLatestGridImage(undefined, index);
    if (!img) {
      return c.json({ error: { code: "GRID_UNAVAILABLE", message: "尚未生成分镜画面" } }, 404);
    }
    return new Response(new Uint8Array(img.bytes), {
      status: 200,
      headers: {
        "content-type": img.mimeType,
        "cache-control": "no-store",
      },
    });
  });

  app.get("/api/v1/activities/cinema/windows", async (c) => {
    const result = await cinema.listBridgeWindowsWithState(c.req.raw.signal);
    return c.json(result);
  });

  app.post("/api/v1/activities/cinema/window", async (c) => {
    let body: { windowId?: number };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    if (typeof body.windowId !== "number" || !Number.isFinite(body.windowId)) {
      return c.json({ error: { code: "INVALID_WINDOW_ID", message: "windowId 须为整数（0 表示自动识别）" } }, 400);
    }
    const res = await cinema.selectBridgeWindow(body.windowId);
    if (!res.ok) {
      return c.json({ error: { code: "BRIDGE_ERROR", message: res.error || "切换窗口失败" } }, 502);
    }
    return c.json({ ok: true, ...(res.data ?? {}) });
  });

  app.post("/api/v1/activities/cinema/mode", async (c) => {
    let body: { mode?: string; watchMode?: string; sessionId?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const requestedWatchMode = body.watchMode ?? (body.mode === "solo" || body.mode === "together" ? body.mode : undefined);
    if (requestedWatchMode !== undefined) {
      if (requestedWatchMode !== "solo" && requestedWatchMode !== "together") {
        return c.json({ error: { code: "INVALID_MODE", message: "watchMode 须为 solo / together" } }, 400);
      }
      const res = await cinema.setWatchMode(requestedWatchMode, {
        sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
      });
      if (!res.ok) {
        return c.json({ error: { code: res.code, message: res.error } }, 404);
      }
      return c.json({ ok: true, watchMode: res.watchMode, changed: res.changed, session: res.session });
    }
    if (body.mode !== "auto" && body.mode !== "drama" && body.mode !== "variety") {
      return c.json(
        { error: { code: "INVALID_MODE", message: "mode 须为 auto / drama / variety（或 solo / together）" } },
        400,
      );
    }
    const res = await cinema.setBridgeMode(body.mode);
    if (!res.ok) {
      return c.json({ error: { code: "BRIDGE_ERROR", message: res.error || "切换模式失败" } }, 502);
    }
    return c.json({ ok: true, ...(res.data ?? {}) });
  });

  app.post("/api/v1/activities/cinema/watch-mode", async (c) => {
    let body: { mode?: string; watchMode?: string; sessionId?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const raw = body.mode ?? body.watchMode;
    if (raw !== "solo" && raw !== "together") {
      return c.json({ error: { code: "INVALID_MODE", message: "mode 须为 solo 或 together" } }, 400);
    }
    const res = await cinema.setWatchMode(raw, {
      sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
    });
    if (!res.ok) {
      return c.json({ error: { code: res.code, message: res.error } }, 404);
    }
    return c.json({ ok: true, watchMode: res.watchMode, changed: res.changed, session: res.session });
  });

  app.post("/api/v1/activities/cinema/overlay", async (c) => {
    let body: { enabled?: unknown; sessionId?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    if (typeof body.enabled !== "boolean") {
      return c.json({ error: { code: "INVALID_OVERLAY", message: "enabled 须为布尔值" } }, 400);
    }
    const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : undefined;
    const updated = cinema.setOverlayMode(body.enabled, sessionId);
    if (!updated) {
      return c.json({ ok: true, active: false, overlayMode: false });
    }
    return c.json({
      ok: true,
      active: true,
      overlayMode: updated.metadata.overlayMode === true,
      session: updated,
    });
  });

  app.post("/api/v1/activities/cinema/audio-clip", async (c) => {
    let body: { durationSec?: unknown; secondsAgo?: unknown } = {};
    try {
      const raw = await c.req.text();
      if (raw.trim()) {
        body = JSON.parse(raw) as { durationSec?: unknown; secondsAgo?: unknown };
      }
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const durationSec =
      typeof body.durationSec === "number" && Number.isFinite(body.durationSec)
        ? Math.max(5, Math.min(30, Math.round(body.durationSec)))
        : 15;
    const secondsAgo =
      typeof body.secondsAgo === "number" && Number.isFinite(body.secondsAgo) && body.secondsAgo >= 0
        ? body.secondsAgo
        : 0;
    const res = await cinema.captureAudioClipToMedia({
      durationSec,
      secondsAgo,
      signal: c.req.raw.signal,
    });
    if (!res.ok) {
      return c.json(
        { error: { code: res.code, message: res.error } },
        res.status as 400 | 404 | 409 | 410 | 422 | 500 | 502,
      );
    }
    return c.json(res);
  });

  app.get("/api/v1/activities/cinema/characters", async (c) => {
    const drama = c.req.query("drama") ?? undefined;
    const result = await cinema.listCharacters(drama, c.req.raw.signal);
    return c.json({
      drama: result.drama,
      characters: result.characters,
      proposals: result.proposals,
    });
  });

  app.delete("/api/v1/activities/cinema/characters/:name", async (c) => {
    const name = (c.req.param("name") ?? "").trim();
    const drama = c.req.query("drama") ?? undefined;
    if (!name) {
      return c.json({ error: { code: "INVALID_ARGUMENT", message: "角色名不能为空" } }, 400);
    }
    const res = await cinema.removeCharacter(name, drama, c.req.raw.signal);
    if (!res.ok) {
      return c.json({ error: { code: "BRIDGE_ERROR", message: res.error || "删除角色失败" } }, 502);
    }
    return c.json({ ok: true });
  });

  app.get("/api/v1/activities/cinema/avatar", async (c) => {
    const name = (c.req.query("name") ?? "").trim();
    const drama = c.req.query("drama") ?? undefined;
    if (!name) {
      return c.json({ error: { code: "INVALID_ARGUMENT", message: "缺少参数 name" } }, 400);
    }
    const img = await cinema.proxyCharacterAvatar(name, drama, c.req.raw.signal);
    if (!img) {
      return c.json({ error: { code: "AVATAR_UNAVAILABLE", message: "未找到该角色定妆照" } }, 404);
    }
    return new Response(new Uint8Array(img.bytes), {
      status: 200,
      headers: {
        "content-type": img.mimeType,
        "cache-control": "no-store",
      },
    });
  });

  app.get("/api/v1/activities/cinema/proposals/:id/preview", async (c) => {
    const id = (c.req.param("id") ?? "").trim();
    const img = await cinema.getProposalPreviewImage(id, c.req.raw.signal);
    if (!img) {
      return c.json({ error: { code: "PREVIEW_UNAVAILABLE", message: "未找到提案预览头像" } }, 404);
    }
    return new Response(new Uint8Array(img.bytes), {
      status: 200,
      headers: {
        "content-type": img.mimeType,
        "cache-control": "no-store",
      },
    });
  });

  app.post("/api/v1/activities/cinema/proposals/:id/decide", async (c) => {
    const id = (c.req.param("id") ?? "").trim();
    let body: {
      action?: string;
      name?: string;
      aliases?: string;
      visual_traits?: string;
      current_outfit?: string;
      speech_relations?: string;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    if (
      body.action !== "approve" &&
      body.action !== "edit_and_approve" &&
      body.action !== "reject"
    ) {
      return c.json(
        { error: { code: "INVALID_ACTION", message: "action 须为 approve / edit_and_approve / reject" } },
        400,
      );
    }
    const res = await cinema.decideProposal(
      id,
      {
        action: body.action,
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.aliases === "string" ? { aliases: body.aliases } : {}),
        ...(typeof body.visual_traits === "string" ? { visual_traits: body.visual_traits } : {}),
        ...(typeof body.current_outfit === "string" ? { current_outfit: body.current_outfit } : {}),
        ...(typeof body.speech_relations === "string" ? { speech_relations: body.speech_relations } : {}),
      },
      c.req.raw.signal,
    );
    if (!res.ok) {
      const status = res.code === "NOT_FOUND" ? 404 : res.code === "INVALID_ARGUMENT" ? 400 : 502;
      return c.json({ error: { code: res.code, message: res.error } }, status);
    }
    return c.json({
      ok: true,
      proposal: res.proposal,
      ...(res.character ? { character: res.character } : {}),
      proposals: res.proposals,
    });
  });

  const resolveTmdbApiKey = async (): Promise<string | null> => {
    if (!deps.dataDir) return null;
    try {
      const creds = await loadCredentials(deps.dataDir);
      return creds.tmdbApiKey?.trim() || null;
    } catch {
      return null;
    }
  };

  const formatTmdbErrorMessage = (err: unknown): string => {
    const raw = err instanceof Error ? err.message : String(err);
    return redactSecrets(raw.replace(/([?&]api_key=)[^&\s]+/gi, "$1[REDACTED]")).text;
  };

  app.get("/api/v1/activities/cinema/cast/candidates", async (c) => {
    const rawDrama = (c.req.query("drama") ?? "").trim();
    const activeSession = cinema.getActiveSession();
    const sessionDrama =
      typeof activeSession?.metadata?.dramaName === "string"
        ? activeSession.metadata.dramaName.trim()
        : "";
    const targetDrama = rawDrama || sessionDrama || activeSession?.title || "";
    const cleanTargetDrama = isPlaceholderCinemaTitle(targetDrama) ? "" : targetDrama;
    const queryText = (c.req.query("q") ?? "").trim();
    const rawTmdbId = Number(c.req.query("tmdbId") ?? "");
    const rawMediaType = (c.req.query("mediaType") ?? "").trim();
    const rawLimit = Number(c.req.query("limit") ?? "20");
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(40, Math.floor(rawLimit))) : 20;

    const apiKey = await resolveTmdbApiKey();
    if (!apiKey) {
      return c.json({
        ok: true,
        keyConfigured: false,
        drama: cleanTargetDrama,
        sourceDrama: cleanTargetDrama,
        matchedFrom: null,
        tmdb: null,
        searchCandidates: [],
        cast: [],
      });
    }

    const tmdbCfg = mergeHubConfig(deps.getConfig().hub).tmdb;
    const tmdbCtx = {
      apiKey,
      config: tmdbCfg,
      fetchImpl: deps.fetchImpl,
      signal: c.req.raw.signal,
    };

    let resolvedMediaType: "tv" | "movie" | null =
      rawMediaType === "tv" || rawMediaType === "movie" ? rawMediaType : null;
    let resolvedTmdbId: number | null =
      Number.isFinite(rawTmdbId) && rawTmdbId > 0 ? Math.floor(rawTmdbId) : null;
    let matchedFrom: "explicit" | "hub" | "search" | null =
      resolvedMediaType && resolvedTmdbId ? "explicit" : null;
    let resolvedTitle = cleanTargetDrama;
    let resolvedYear: number | null = null;
    let boundItem: { id: string; title: string; tmdbId: number; mediaType: "tv" | "movie" } | null = null;
    let searchCandidates: TmdbSearchCandidate[] = [];

    // 查询「架子」hub_items（含 sourceAliases）已绑定的 TMDB 条目；
    // 未显式指定 tmdbId 且未手动改搜词时优先复用，手动改搜或切换候选时仍透出 boundItem 供前端判断绑定状态
    if (cleanTargetDrama && deps.hub?.isEnabled()) {
      const hubItem = deps.hub.findItemByTitle("screen", cleanTargetDrama);
      if (
        hubItem &&
        typeof hubItem.meta.tmdbId === "number" &&
        Number.isFinite(hubItem.meta.tmdbId) &&
        hubItem.meta.tmdbId > 0 &&
        (hubItem.meta.mediaType === "tv" || hubItem.meta.mediaType === "movie")
      ) {
        const hubTmdbId = Math.floor(hubItem.meta.tmdbId);
        const hubMediaType = hubItem.meta.mediaType;
        const hubTitle = hubItem.title || cleanTargetDrama;
        boundItem = {
          id: hubItem.id,
          title: hubTitle,
          tmdbId: hubTmdbId,
          mediaType: hubMediaType,
        };
        if (!resolvedTmdbId && !queryText) {
          resolvedTmdbId = hubTmdbId;
          resolvedMediaType = hubMediaType;
          resolvedTitle = hubTitle;
          resolvedYear = hubItem.year ?? null;
          matchedFrom = "hub";
        }
      }
    }

    const rawEffectiveQuery = queryText || cleanTargetDrama;
    const titleHint = extractTitleAndYearHint(rawEffectiveQuery);
    const effectiveQuery = titleHint.title || rawEffectiveQuery;
    if (!resolvedTmdbId && effectiveQuery) {
      try {
        searchCandidates = await searchTmdbMulti(effectiveQuery, tmdbCtx);
        const best = pickBestTmdbCandidate(effectiveQuery, searchCandidates, titleHint.year);
        if (best) {
          resolvedTmdbId = best.tmdbId;
          resolvedMediaType = best.mediaType;
          resolvedTitle = best.title;
          resolvedYear = best.year;
          matchedFrom = "search";
        }
      } catch (err) {
        return c.json(
          {
            error: {
              code: "TMDB_ERROR",
              message: `检索 TMDB 演职员失败：${formatTmdbErrorMessage(err)}`,
            },
          },
          502,
        );
      }
    }

    if (!resolvedTmdbId || !resolvedMediaType) {
      return c.json({
        ok: true,
        keyConfigured: true,
        drama: cleanTargetDrama,
        sourceDrama: cleanTargetDrama,
        matchedFrom: null,
        ...(boundItem ? { boundItem } : {}),
        tmdb: null,
        searchCandidates,
        cast: [],
      });
    }

    const lookupDrama = cleanTargetDrama || resolvedTitle;
    let castRaw: Awaited<ReturnType<typeof fetchTmdbCast>>;
    let existingSnap: Awaited<ReturnType<typeof cinema.listCharacters>>;
    try {
      [castRaw, existingSnap] = await Promise.all([
        fetchTmdbCast(resolvedMediaType, resolvedTmdbId, tmdbCtx, limit),
        cinema.listCharacters(lookupDrama || undefined, c.req.raw.signal).catch(() => ({
          bridgeOk: false,
          drama: lookupDrama,
          characters: [],
          proposals: [],
        })),
      ]);
    } catch (err) {
      return c.json(
        {
          error: {
            code: "TMDB_ERROR",
            message: `拉取 TMDB 演职员失败：${formatTmdbErrorMessage(err)}`,
          },
        },
        502,
      );
    }

    const existingByKey = new Map<string, { name: string; avatarSource: string }>();
    for (const ch of existingSnap.characters) {
      const nk = normalizeMatchKey(ch.name);
      if (nk) existingByKey.set(nk, { name: ch.name, avatarSource: ch.avatarSource });
      for (const al of ch.aliases.split(/[、,，/]+/)) {
        const ak = normalizeMatchKey(al);
        if (ak && !existingByKey.has(ak)) {
          existingByKey.set(ak, { name: ch.name, avatarSource: ch.avatarSource });
        }
      }
    }

    const cast = castRaw.map((member) => {
      const charParts = (member.characterName ?? "")
        .split(/\s*\/\s*|\s*、\s*/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      const suggestedName = charParts[0] || member.actorName;
      const suggestedKey = normalizeMatchKey(suggestedName);
      // 仅收录角色自身的多个剧中称呼（如 "角色A / 别称B"），绝不把演员真名混入“又称/别名”
      const aliasParts: string[] = [];
      for (const part of charParts.slice(1)) {
        const k = normalizeMatchKey(part);
        if (!k || k === suggestedKey) continue;
        if (!aliasParts.some((p) => normalizeMatchKey(p) === k)) {
          aliasParts.push(part);
        }
      }
      const suggestedAliases = aliasParts.join("、");
      const hit =
        existingByKey.get(suggestedKey) ??
        aliasParts.map((p) => existingByKey.get(normalizeMatchKey(p))).find(Boolean) ??
        (member.characterName ? existingByKey.get(normalizeMatchKey(member.characterName)) : undefined) ??
        (member.actorName ? existingByKey.get(normalizeMatchKey(member.actorName)) : undefined) ??
        (member.originalActorName
          ? existingByKey.get(normalizeMatchKey(member.originalActorName))
          : undefined);
      return {
        tmdbPersonId: member.tmdbPersonId,
        actorName: member.actorName,
        ...(member.originalActorName ? { originalActorName: member.originalActorName } : {}),
        characterName: member.characterName,
        suggestedName,
        suggestedAliases,
        order: member.order,
        ...(member.episodeCount !== undefined ? { episodeCount: member.episodeCount } : {}),
        profilePath: member.profilePath,
        ...(member.profilePath
          ? {
              photoProxyUrl: `/api/v1/activities/cinema/cast/photo?path=${encodeURIComponent(member.profilePath)}`,
            }
          : {}),
        alreadyExists: Boolean(hit),
        ...(hit ? { existingName: hit.name, existingAvatarSource: hit.avatarSource } : {}),
      };
    });

    const cleanExistingDrama = isPlaceholderCinemaTitle(existingSnap.drama) ? "" : existingSnap.drama;
    return c.json({
      ok: true,
      keyConfigured: true,
      drama: boundItem?.title || cleanExistingDrama || cleanTargetDrama || resolvedTitle,
      sourceDrama: cleanTargetDrama,
      matchedFrom,
      ...(boundItem ? { boundItem } : {}),
      tmdb: {
        tmdbId: resolvedTmdbId,
        mediaType: resolvedMediaType,
        title: resolvedTitle,
        year: resolvedYear,
      },
      searchCandidates,
      cast,
    });
  });

  app.post("/api/v1/activities/cinema/bind", async (c) => {
    if (!deps.hub?.isEnabled()) {
      return c.json({ error: { code: "HUB_DISABLED", message: "影院架子未启用，暂无法持久化绑定" } }, 400);
    }
    let body: { tmdbId?: unknown; mediaType?: unknown; sourceAlias?: unknown; titleHint?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const tmdbId =
      typeof body.tmdbId === "number" && Number.isInteger(body.tmdbId) && body.tmdbId > 0
        ? body.tmdbId
        : 0;
    const mediaType = body.mediaType === "tv" || body.mediaType === "movie" ? body.mediaType : null;
    if (!tmdbId || !mediaType) {
      return c.json({ error: { code: "INVALID_ARGUMENT", message: "请提供有效的 tmdbId 与 mediaType（tv/movie）" } }, 400);
    }
    const activeSession = cinema.getActiveSession();
    const activeDrama =
      (typeof activeSession?.metadata?.dramaName === "string" && activeSession.metadata.dramaName.trim()) ||
      activeSession?.title ||
      "";
    const rawAlias =
      (typeof body.sourceAlias === "string" && body.sourceAlias.trim()) ||
      (isPlaceholderCinemaTitle(activeDrama) ? "" : activeDrama);
    const titleHint = typeof body.titleHint === "string" ? body.titleHint.trim() : undefined;
    try {
      const bound = await deps.hub.bindCinemaTitleToTmdb({
        sourceAlias: rawAlias || undefined,
        tmdbId,
        mediaType,
        titleHint,
        sessionId: activeSession?.id,
        signal: c.req.raw.signal,
      });
      await cinema.bindDramaAlias(rawAlias || undefined, bound.title, c.req.raw.signal);
      return c.json({
        ok: true,
        bound: true,
        drama: bound.title,
        item: {
          id: bound.id,
          title: bound.title,
          year: bound.year,
          tmdbId,
          mediaType,
          sourceAliases: Array.isArray(bound.meta.sourceAliases) ? bound.meta.sourceAliases : [],
        },
      });
    } catch (err) {
      if (err instanceof HubError) {
        return c.json({ error: { code: err.code, message: err.message } }, err.status as 400 | 404 | 502);
      }
      return c.json(
        { error: { code: "TMDB_ERROR", message: `绑定 TMDB 作品失败：${formatTmdbErrorMessage(err)}` } },
        502,
      );
    }
  });

  app.get("/api/v1/activities/cinema/cast/photo", async (c) => {
    const rawPath = (c.req.query("path") ?? "").trim();
    if (!isValidTmdbProfilePath(rawPath)) {
      return c.json({ error: { code: "INVALID_PATH", message: "非法的 TMDB 头像路径" } }, 400);
    }
    const rawSize = (c.req.query("size") ?? "w185").trim();
    const size: "w185" | "w342" = rawSize === "w342" ? "w342" : "w185";
    const tmdbCfg = mergeHubConfig(deps.getConfig().hub).tmdb;
    const fetched = await fetchTmdbProfileImage(rawPath, size, {
      config: tmdbCfg,
      fetchImpl: deps.fetchImpl,
      signal: c.req.raw.signal,
    });
    if (!fetched) {
      return c.json({ error: { code: "PHOTO_UNAVAILABLE", message: "拉取演员头像失败" } }, 404);
    }
    return new Response(new Uint8Array(fetched.bytes), {
      status: 200,
      headers: {
        "content-type": fetched.mimeType,
        "cache-control": "private, max-age=86400",
      },
    });
  });

  app.post("/api/v1/activities/cinema/cast/import", async (c) => {
    let body: {
      drama?: unknown;
      overwriteAvatar?: unknown;
      items?: unknown;
      bindTmdb?: {
        tmdbId?: unknown;
        mediaType?: unknown;
        sourceAlias?: unknown;
        titleHint?: unknown;
      };
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    if (!Array.isArray(body.items) || body.items.length === 0) {
      return c.json({ error: { code: "INVALID_ARGUMENT", message: "items 必须为非空角色数组" } }, 400);
    }
    if (body.items.length > 30) {
      return c.json({ error: { code: "TOO_MANY_ITEMS", message: "单次最多导入 30 位角色" } }, 400);
    }
    let drama = typeof body.drama === "string" ? body.drama.trim() : undefined;
    const photoDownloadErrors: Array<{ index: number; name: string; error: string }> = [];
    let boundItem:
      | { id: string; title: string; year: number | null; tmdbId: number; mediaType: "tv" | "movie" }
      | undefined;
    const bindRaw = body.bindTmdb;
    if (bindRaw && typeof bindRaw === "object" && deps.hub?.isEnabled()) {
      const bTmdbId =
        typeof bindRaw.tmdbId === "number" && Number.isInteger(bindRaw.tmdbId) && bindRaw.tmdbId > 0
          ? bindRaw.tmdbId
          : 0;
      const bMediaType =
        bindRaw.mediaType === "tv" || bindRaw.mediaType === "movie" ? bindRaw.mediaType : null;
      if (bTmdbId && bMediaType) {
        const activeSession = cinema.getActiveSession();
        const activeDrama =
          (typeof activeSession?.metadata?.dramaName === "string" &&
            activeSession.metadata.dramaName.trim()) ||
          activeSession?.title ||
          "";
        const sourceAlias =
          (typeof bindRaw.sourceAlias === "string" && bindRaw.sourceAlias.trim()) ||
          (drama && !isPlaceholderCinemaTitle(drama) ? drama : "") ||
          (isPlaceholderCinemaTitle(activeDrama) ? "" : activeDrama);
        const titleHint =
          typeof bindRaw.titleHint === "string" && bindRaw.titleHint.trim()
            ? bindRaw.titleHint.trim()
            : undefined;
        try {
          const bound = await deps.hub.bindCinemaTitleToTmdb({
            sourceAlias: sourceAlias || undefined,
            tmdbId: bTmdbId,
            mediaType: bMediaType,
            titleHint,
            sessionId: activeSession?.id,
            signal: c.req.raw.signal,
          });
          await cinema.bindDramaAlias(sourceAlias || undefined, bound.title, c.req.raw.signal);
          drama = bound.title;
          boundItem = {
            id: bound.id,
            title: bound.title,
            year: bound.year,
            tmdbId: bTmdbId,
            mediaType: bMediaType,
          };
        } catch (err) {
          photoDownloadErrors.push({
            index: -1,
            name: titleHint || sourceAlias || `TMDB ${bTmdbId}`,
            error: `绑定 TMDB 作品失败：${formatTmdbErrorMessage(err)}（已继续按原剧名导入角色）`,
          });
        }
      }
    }
    if (!boundItem && drama && !isPlaceholderCinemaTitle(drama) && deps.hub?.isEnabled()) {
      const activeSession = cinema.getActiveSession();
      const activeDrama =
        (typeof activeSession?.metadata?.dramaName === "string" &&
          activeSession.metadata.dramaName.trim()) ||
        activeSession?.title ||
        "";
      // 仅当当前活跃片名确实已登记为目标作品的 sourceAliases 时才顺带同步别名与活剧名，避免导入其他剧角色时劫持正在观看的会话
      if (activeSession && !isPlaceholderCinemaTitle(activeDrama)) {
        const activeKey = normalizeMatchKey(activeDrama);
        const dramaKey = normalizeMatchKey(drama);
        if (activeKey && dramaKey && activeKey !== dramaKey) {
          const hubItem = deps.hub.findItemByTitle("screen", drama);
          const hubAliases = Array.isArray(hubItem?.meta?.sourceAliases)
            ? (hubItem.meta.sourceAliases as unknown[])
                .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
                .map((x) => x.trim())
            : [];
          const activeIsKnownAlias = hubAliases.some(
            (a) => normalizeMatchKey(a) === activeKey,
          );
          if (activeIsKnownAlias) {
            await cinema.bindDramaAlias(activeDrama, drama, c.req.raw.signal);
          }
        }
      }
    }
    const overwriteAvatar = body.overwriteAvatar === true;
    const tmdbCfg = mergeHubConfig(deps.getConfig().hub).tmdb;

    const rawItems = body.items.filter(
      (x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && !Array.isArray(x)),
    );
    const resolvedItems: CinemaCharacterImportItem[] = new Array(rawItems.length);

    // 限制 4 并发拉取 TMDB 头像，避免瞬间并发打满网络
    let cursor = 0;
    const workerCount = Math.min(4, Math.max(1, rawItems.length));
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < rawItems.length) {
          const idx = cursor++;
          const rec = rawItems[idx]!;
          const name = typeof rec.name === "string" ? rec.name.trim() : "";
          const aliases = typeof rec.aliases === "string" ? rec.aliases.trim() : "";
          const visualTraits = typeof rec.visualTraits === "string" ? rec.visualTraits.trim() : "";
          const currentOutfit = typeof rec.currentOutfit === "string" ? rec.currentOutfit.trim() : "";
          const speechRelations =
            typeof rec.speechRelations === "string" ? rec.speechRelations.trim() : "";
          let avatarBase64 =
            typeof rec.avatarBase64 === "string" && rec.avatarBase64.trim()
              ? rec.avatarBase64.trim()
              : undefined;
          let avatarMime =
            typeof rec.avatarMime === "string" && rec.avatarMime.trim()
              ? rec.avatarMime.trim()
              : undefined;
          const profilePath =
            typeof rec.profilePath === "string" ? rec.profilePath.trim() : "";

          if (!avatarBase64 && profilePath) {
            if (isValidTmdbProfilePath(profilePath)) {
              const img = await fetchTmdbProfileImage(profilePath, "w342", {
                config: tmdbCfg,
                fetchImpl: deps.fetchImpl,
                signal: c.req.raw.signal,
              });
              if (img) {
                avatarBase64 = Buffer.from(img.bytes).toString("base64");
                avatarMime = img.mimeType;
              } else {
                photoDownloadErrors.push({ index: idx, name, error: "头像下载失败，已仅导入文字档案" });
              }
            } else {
              photoDownloadErrors.push({ index: idx, name, error: "头像路径非法，已跳过下载" });
            }
          }

          resolvedItems[idx] = {
            name,
            ...(aliases ? { aliases } : {}),
            ...(visualTraits ? { visualTraits } : {}),
            ...(currentOutfit ? { currentOutfit } : {}),
            ...(speechRelations ? { speechRelations } : {}),
            ...(avatarBase64 ? { avatarBase64 } : {}),
            ...(avatarMime ? { avatarMime } : {}),
            avatarSource: "manual",
          };
        }
      }),
    );

    const validItems = resolvedItems.filter((it) => Boolean(it && it.name.length > 0));
    if (validItems.length === 0) {
      return c.json({ error: { code: "INVALID_ARGUMENT", message: "缺少有效的角色名" } }, 400);
    }

    const imported = await cinema.importCharacters(
      {
        drama,
        overwriteAvatar,
        items: validItems,
      },
      c.req.raw.signal,
    );
    if (!imported.ok) {
      return c.json(
        { error: { code: "BRIDGE_ERROR", message: imported.error || "批量导入角色失败" } },
        502,
      );
    }
    return c.json({
      ok: true,
      drama: imported.drama,
      ...(boundItem ? { boundItem } : {}),
      imported: imported.imported,
      created: imported.created,
      updated: imported.updated,
      skipped: imported.skipped,
      errors: [...photoDownloadErrors, ...imported.errors],
      characters: imported.characters,
    });
  });
}
