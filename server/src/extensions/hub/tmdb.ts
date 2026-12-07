import type { HubConfig } from "../../core/config.ts";
import type { MediaStore } from "../../core/media.ts";
import { normalizeMatchKey, type HubScreenMeta, type TmdbSearchCandidate } from "./types.ts";

export interface TmdbRequestContext {
  apiKey: string;
  config: HubConfig["tmdb"];
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface TmdbEnrichedDetails {
  tmdbId: number;
  mediaType: "tv" | "movie";
  externalRef: string;
  title: string;
  subtitle: string | null;
  creator: string | null;
  year: number | null;
  overview: string | null;
  tags: string[];
  posterPath: string | null;
  meta: HubScreenMeta;
}

const MAX_POSTER_BYTES = 5 * 1024 * 1024;

function isBearerToken(key: string): boolean {
  // TMDB v4 Read Access Token 为 JWT，固定以 eyJ 开头
  return key.trim().startsWith("eyJ");
}

function buildTmdbUrl(
  baseUrl: string,
  endpointPath: string,
  params: Record<string, string>,
  apiKey: string,
): { url: string; headers: Record<string, string> } {
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}${endpointPath}`);
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, v);
  }
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (isBearerToken(apiKey)) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  } else {
    url.searchParams.set("api_key", apiKey.trim());
  }
  return { url: url.toString(), headers };
}

function createTimeoutSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("TMDB_TIMEOUT")), timeoutMs);
  const onAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) {
      controller.abort(parent.reason);
    } else {
      parent.addEventListener("abort", onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onAbort);
    },
  };
}

function extractYear(dateStr: unknown): number | null {
  if (typeof dateStr !== "string") return null;
  const m = dateStr.trim().match(/^(\d{4})/);
  if (!m) return null;
  const yr = Number(m[1]);
  return Number.isFinite(yr) && yr >= 1880 && yr <= 2100 ? yr : null;
}

async function fetchTmdbJson(
  endpointPath: string,
  params: Record<string, string>,
  ctx: TmdbRequestContext,
): Promise<Record<string, unknown>> {
  const doFetch = ctx.fetchImpl ?? fetch;
  const { url, headers } = buildTmdbUrl(ctx.config.baseUrl, endpointPath, params, ctx.apiKey);
  const { signal, cleanup } = createTimeoutSignal(ctx.signal, ctx.config.timeoutMs);
  try {
    const resp = await doFetch(url, { method: "GET", headers, signal });
    if (!resp.ok) {
      throw new Error(`TMDB HTTP ${resp.status}`);
    }
    const parsed = (await resp.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("TMDB 返回非 JSON 对象");
    }
    return parsed as Record<string, unknown>;
  } finally {
    cleanup();
  }
}

export async function searchTmdbMulti(
  query: string,
  ctx: TmdbRequestContext,
): Promise<TmdbSearchCandidate[]> {
  const q = query.trim();
  if (!q) return [];
  const data = await fetchTmdbJson(
    "/search/multi",
    {
      query: q,
      language: ctx.config.language,
      include_adult: "false",
    },
    ctx,
  );
  const rawResults = Array.isArray(data.results) ? data.results : [];
  const candidates: TmdbSearchCandidate[] = [];
  for (const raw of rawResults) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    const mediaType = r.media_type === "tv" || r.media_type === "movie" ? r.media_type : null;
    if (!mediaType) continue;
    const tmdbId = typeof r.id === "number" && Number.isFinite(r.id) ? Math.floor(r.id) : null;
    if (!tmdbId || tmdbId <= 0) continue;
    const title = String(mediaType === "tv" ? r.name ?? r.title ?? "" : r.title ?? r.name ?? "").trim();
    if (!title) continue;
    const origRaw = String(
      mediaType === "tv" ? r.original_name ?? r.original_title ?? "" : r.original_title ?? r.original_name ?? "",
    ).trim();
    const originalTitle = origRaw && origRaw !== title ? origRaw : null;
    const year = extractYear(mediaType === "tv" ? r.first_air_date : r.release_date);
    const overview = typeof r.overview === "string" && r.overview.trim() ? r.overview.trim() : null;
    const posterPath = typeof r.poster_path === "string" && r.poster_path.startsWith("/") ? r.poster_path : null;
    candidates.push({
      tmdbId,
      mediaType,
      title,
      originalTitle,
      year,
      overview,
      posterUrl: posterPath ? `${ctx.config.imageBaseUrl}${posterPath}` : null,
    });
    if (candidates.length >= 10) break;
  }
  return candidates;
}

/** 优先匹配归一化片名完全相同的候选，否则取排序第一条 */
export function pickBestTmdbCandidate(
  queryTitle: string,
  candidates: TmdbSearchCandidate[],
): TmdbSearchCandidate | null {
  if (candidates.length === 0) return null;
  const targetKey = normalizeMatchKey(queryTitle);
  if (targetKey) {
    const exact = candidates.find(
      (c) =>
        normalizeMatchKey(c.title) === targetKey ||
        (c.originalTitle ? normalizeMatchKey(c.originalTitle) === targetKey : false),
    );
    if (exact) return exact;
  }
  return candidates[0] ?? null;
}

export async function fetchTmdbDetails(
  mediaType: "tv" | "movie",
  tmdbId: number,
  ctx: TmdbRequestContext,
): Promise<TmdbEnrichedDetails> {
  const data = await fetchTmdbJson(
    `/${mediaType}/${Math.floor(tmdbId)}`,
    {
      language: ctx.config.language,
      append_to_response: "credits",
    },
    ctx,
  );
  const title = String(
    mediaType === "tv" ? data.name ?? data.title ?? "" : data.title ?? data.name ?? "",
  ).trim();
  const origRaw = String(
    mediaType === "tv"
      ? data.original_name ?? data.original_title ?? ""
      : data.original_title ?? data.original_name ?? "",
  ).trim();
  const subtitle = origRaw && origRaw !== title ? origRaw : null;
  const year = extractYear(mediaType === "tv" ? data.first_air_date : data.release_date);
  const overview =
    typeof data.overview === "string" && data.overview.trim() ? data.overview.trim() : null;

  const genres = Array.isArray(data.genres)
    ? data.genres
        .map((g) => (g && typeof g === "object" ? String((g as { name?: unknown }).name ?? "").trim() : ""))
        .filter((n) => n.length > 0)
        .slice(0, 6)
    : [];

  const credits =
    data.credits && typeof data.credits === "object" && !Array.isArray(data.credits)
      ? (data.credits as { cast?: unknown[]; crew?: unknown[] })
      : undefined;

  const cast = Array.isArray(credits?.cast)
    ? credits!.cast
        .map((c) => (c && typeof c === "object" ? String((c as { name?: unknown }).name ?? "").trim() : ""))
        .filter((n) => n.length > 0)
        .slice(0, 8)
    : [];

  let creatorNames: string[] = [];
  if (mediaType === "tv" && Array.isArray(data.created_by)) {
    creatorNames = data.created_by
      .map((c) => (c && typeof c === "object" ? String((c as { name?: unknown }).name ?? "").trim() : ""))
      .filter((n) => n.length > 0)
      .slice(0, 4);
  }
  if (creatorNames.length === 0 && Array.isArray(credits?.crew)) {
    creatorNames = credits!.crew
      .filter(
        (c) =>
          c &&
          typeof c === "object" &&
          String((c as { job?: unknown }).job ?? "").toLowerCase() === "director",
      )
      .map((c) => String((c as { name?: unknown }).name ?? "").trim())
      .filter((n) => n.length > 0)
      .slice(0, 4);
  }
  const creator = creatorNames.length > 0 ? Array.from(new Set(creatorNames)).join(" / ") : null;

  const seasons =
    mediaType === "tv" &&
    typeof data.number_of_seasons === "number" &&
    Number.isFinite(data.number_of_seasons) &&
    data.number_of_seasons > 0
      ? Math.floor(data.number_of_seasons)
      : undefined;
  const episodes =
    mediaType === "tv" &&
    typeof data.number_of_episodes === "number" &&
    Number.isFinite(data.number_of_episodes) &&
    data.number_of_episodes > 0
      ? Math.floor(data.number_of_episodes)
      : undefined;
  let runtimeMin: number | undefined;
  if (mediaType === "movie" && typeof data.runtime === "number" && data.runtime > 0) {
    runtimeMin = Math.floor(data.runtime);
  } else if (
    mediaType === "tv" &&
    Array.isArray(data.episode_run_time) &&
    typeof data.episode_run_time[0] === "number" &&
    data.episode_run_time[0] > 0
  ) {
    runtimeMin = Math.floor(data.episode_run_time[0]);
  }

  const posterPath =
    typeof data.poster_path === "string" && data.poster_path.startsWith("/")
      ? data.poster_path
      : null;

  const meta: HubScreenMeta = {
    mediaType,
    tmdbId: Math.floor(tmdbId),
    ...(cast.length > 0 ? { cast } : {}),
    ...(seasons !== undefined ? { seasons } : {}),
    ...(episodes !== undefined ? { episodes } : {}),
    ...(runtimeMin !== undefined ? { runtimeMin } : {}),
  };

  return {
    tmdbId: Math.floor(tmdbId),
    mediaType,
    externalRef: `tmdb:${mediaType}/${Math.floor(tmdbId)}`,
    title,
    subtitle,
    creator,
    year,
    overview,
    tags: genres,
    posterPath,
    meta,
  };
}

/** 下载 TMDB 海报到本地 media/ 仓（客户端只读本机代理，不直连外网图床）；失败静默返回 null */
export async function downloadTmdbPoster(
  posterPath: string,
  media: MediaStore,
  nowMs: number,
  ctx: Pick<TmdbRequestContext, "config" | "fetchImpl" | "signal">,
): Promise<string | null> {
  if (!posterPath.startsWith("/")) return null;
  const doFetch = ctx.fetchImpl ?? fetch;
  const url = `${ctx.config.imageBaseUrl.replace(/\/+$/, "")}${posterPath}`;
  const { signal, cleanup } = createTimeoutSignal(ctx.signal, ctx.config.timeoutMs);
  try {
    const resp = await doFetch(url, { method: "GET", signal });
    if (!resp.ok) return null;
    const rawMime = (resp.headers.get("content-type") ?? "image/jpeg").split(";")[0].trim().toLowerCase();
    if (!rawMime.startsWith("image/")) return null;
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > MAX_POSTER_BYTES) return null;
    const saved = await media.save({
      bytes: buf,
      mimeType: rawMime,
      origin: "hub_cover",
      pinned: true,
      nowMs,
    });
    return saved.hash;
  } catch {
    return null;
  } finally {
    cleanup();
  }
}
