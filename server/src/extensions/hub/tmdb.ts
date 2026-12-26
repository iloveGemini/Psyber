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

/** 优先按归一化片名完全相同与年份消歧，否则回退首条候选 */
export function pickBestTmdbCandidate(
  queryTitle: string,
  candidates: TmdbSearchCandidate[],
  preferredYear?: number | null,
): TmdbSearchCandidate | null {
  if (candidates.length === 0) return null;
  const targetKey = normalizeMatchKey(queryTitle);
  const yearHint =
    typeof preferredYear === "number" && Number.isFinite(preferredYear) && preferredYear >= 1880 && preferredYear <= 2100
      ? Math.floor(preferredYear)
      : null;
  const isTitleExact = (c: TmdbSearchCandidate) =>
    Boolean(
      targetKey &&
        (normalizeMatchKey(c.title) === targetKey ||
          (c.originalTitle ? normalizeMatchKey(c.originalTitle) === targetKey : false)),
    );
  if (targetKey) {
    if (yearHint !== null) {
      const exactAndYear = candidates.find((c) => isTitleExact(c) && c.year === yearHint);
      if (exactAndYear) return exactAndYear;
      const exactAndNearYear = candidates.find(
        (c) => isTitleExact(c) && c.year !== null && Math.abs(c.year - yearHint) <= 1,
      );
      if (exactAndNearYear) return exactAndNearYear;
    }
    const exact = candidates.find(isTitleExact);
    if (exact) return exact;
  }
  if (yearHint !== null) {
    const yearMatch = candidates.find((c) => c.year === yearHint);
    if (yearMatch) return yearMatch;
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

  const rawCastMembers: TmdbCastMember[] = Array.isArray(credits?.cast)
    ? credits!.cast
        .map((c, idx): TmdbCastMember | null => {
          if (!c || typeof c !== "object" || Array.isArray(c)) return null;
          const rec = c as Record<string, unknown>;
          const rawName = String(rec.name ?? "").trim();
          const rawOrigName = String(rec.original_name ?? "").trim();
          let actorName = rawName || rawOrigName;
          if (!actorName) return null;
          if (!isChineseName(actorName) && rawOrigName && isChineseName(rawOrigName)) {
            actorName = rawOrigName;
          }
          const tmdbPersonId =
            typeof rec.id === "number" && Number.isFinite(rec.id) && rec.id > 0
              ? Math.floor(rec.id)
              : 0;
          return {
            tmdbPersonId,
            actorName,
            characterName: "",
            order: idx,
            profilePath: null,
          };
        })
        .filter((m): m is TmdbCastMember => m !== null)
        .slice(0, 8)
    : [];
  const cast = (await enrichCastWithLocalizedNames(rawCastMembers, ctx)).map((m) => m.actorName);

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

/** 严格校验 TMDB 头像路径，防止 SSRF 或路径穿越 */
const TMDB_PROFILE_PATH_RE = /^\/[A-Za-z0-9._-]{1,120}\.(?:jpg|jpeg|png|webp)$/i;

export function isValidTmdbProfilePath(raw?: string | null): boolean {
  if (!raw || typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (trimmed.includes("..")) return false;
  return TMDB_PROFILE_PATH_RE.test(trimmed);
}

export interface TmdbCastMember {
  tmdbPersonId: number;
  actorName: string;
  /** actorName 经人物中文档案本地化替换后，保留 credits 原始名便于去重与别名检索 */
  originalActorName?: string;
  characterName: string;
  order: number;
  episodeCount?: number;
  profilePath: string | null;
}

const HAN_RE = /\p{Script=Han}/u;
// 日文假名或韩文谚文即使混有汉字，也不视为可直接展示的中文演员名
const NON_CHINESE_CJK_RE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const PURE_HAN_NAME_RE = /^[\p{Script=Han}·‧・•\s]+$/u;
const MIDDLE_DOT_RE = /[·‧・•]/;
const BRACKET_OR_QUOTE_RE = /[()（）[\]【】「」『』"'“”‘’]/;
const LATIN_OR_DIGIT_RE = /[A-Za-z0-9]/;

// 严格互斥的简/繁常用人名字符对，仅在 also_known_as 消歧与繁简兜底时用于排序偏好，避免引入 OpenCC 重依赖
const SIMPLIFIED_ONLY_CHARS = new Set(
  "爱华杰凯麦贝莱纳马罗汤约尔达伦温奥维泽宁宝广联艺蓝兰苏诺劳亚乌乔毕强丽汉欧张刘陈杨黄赵吴郑孙谢叶卢龙国东乐荣韦贺邓韩冯许蒋优苍卫冈岛宫辉渊贤实丰长门云风书齐关发伟刚军剑圆坚娅庆栋桥欢润灵玛琼瑶圣莲诚迈远连骏龚",
);
const TRADITIONAL_ONLY_CHARS = new Set(
  "愛華傑凱麥貝萊納馬羅湯約爾達倫溫奧維澤寧寶廣聯藝藍蘭蘇諾勞亞烏喬畢強麗漢歐張劉陳楊黃趙吳鄭孫謝葉盧龍國東樂榮韋賀鄧韓馮許蔣優蒼衛岡島宮輝淵賢實豐長門雲風書齊關發偉剛軍劍圓堅婭慶棟橋歡潤靈瑪瓊瑤聖蓮誠邁遠連駿龔",
);

const PERSON_LOCALE_CACHE_MAX = 500;
const PERSON_LOCALE_HIT_TTL_MS = 24 * 60 * 60 * 1000;
const PERSON_LOCALE_MISS_TTL_MS = 60 * 60 * 1000;
const PERSON_LOCALE_RATE_LIMIT_COOLDOWN_MS = 30 * 1000;
const PERSON_LOCALE_CONCURRENCY = 6;
const PERSON_LOCALE_TIMEOUT_MS = 4000;

// 仅在生产默认 fetch 下启用，避免多个使用 mock fetchImpl 的测试互相串缓存与限流状态
const personNameCache = new Map<string, { value: string | null; expiresAt: number }>();
const inflightPersonNameRequests = new Map<string, Promise<{ name: string | null; rateLimited: boolean }>>();
let personRateLimitUntilMs = 0;

function parseTmdbLocale(language: string): { lang: string; region: string } {
  const cleaned = language.trim().replace("_", "-");
  const [rawLang = "", rawRegion = ""] = cleaned.split("-");
  return {
    lang: rawLang.toLowerCase(),
    region: rawRegion.toUpperCase(),
  };
}

export function isChineseLocale(language: string): boolean {
  return parseTmdbLocale(language).lang === "zh";
}

/** 含汉字且不含日文假名/韩文谚文，视为可展示的中文人名 */
export function isChineseName(name: string): boolean {
  const t = name.trim();
  return t.length > 0 && HAN_RE.test(t) && !NON_CHINESE_CJK_RE.test(t);
}

function prefersSimplifiedChinese(language: string): boolean {
  const { lang, region } = parseTmdbLocale(language);
  if (lang !== "zh") return true;
  if (region === "TW" || region === "HK" || region === "MO" || region === "HANT") return false;
  return true;
}

function analyzeScriptPreference(
  name: string,
  wantSimplified: boolean,
): { targetOnly: number; oppositeOnly: number } {
  let targetOnly = 0;
  let oppositeOnly = 0;
  for (const ch of name) {
    const isSimp = SIMPLIFIED_ONLY_CHARS.has(ch);
    const isTrad = TRADITIONAL_ONLY_CHARS.has(ch);
    if (wantSimplified) {
      if (isSimp) targetOnly += 1;
      else if (isTrad) oppositeOnly += 1;
    } else {
      if (isTrad) targetOnly += 1;
      else if (isSimp) oppositeOnly += 1;
    }
  }
  return { targetOnly, oppositeOnly };
}

function scoreAliasCandidate(
  candidate: string,
  originalName: string,
  wantSimplified: boolean,
): number {
  let score = 0;
  if (!BRACKET_OR_QUOTE_RE.test(candidate) && !LATIN_OR_DIGIT_RE.test(candidate)) {
    score += 4;
  }
  if (PURE_HAN_NAME_RE.test(candidate)) {
    score += 2;
  }
  if (/\s/.test(originalName.trim()) && MIDDLE_DOT_RE.test(candidate)) {
    // 英文全名多带空格，中文标准译名通常含间隔号（如“布拉德·皮特”），可压过“皮特/小李子”类昵称
    score += 1;
  }
  const { targetOnly, oppositeOnly } = analyzeScriptPreference(candidate, wantSimplified);
  if (targetOnly > 0 && oppositeOnly === 0) score += 4;
  else if (oppositeOnly > 0) score -= 2;
  return score;
}

/**
 * 从 TMDB /person/{id}?append_to_response=translations 响应中按目标中文区域优先提取演员中文名。
 * 优先级：精确区域 translations（zh-CN）→ 同简/繁区域 translations（如 zh-SG）→
 *   简体/繁体吻合的 also_known_as（避免被另一简繁区域译名截胡）→ 其他 zh translations →
 *   person.name → also_known_as 最佳候选。
 */
export function pickLocalizedPersonName(
  person: Record<string, unknown>,
  language: string,
  originalName = "",
): string | null {
  const { lang, region } = parseTmdbLocale(language);
  if (lang !== "zh") return null;
  const wantSimplified = prefersSimplifiedChinese(language);

  const translationsObj =
    person.translations && typeof person.translations === "object" && !Array.isArray(person.translations)
      ? (person.translations as Record<string, unknown>)
      : null;
  const rawTranslations = Array.isArray(translationsObj?.translations)
    ? translationsObj.translations
    : [];

  let exactRegionName: string | null = null;
  let sameScriptRegionName: string | null = null;
  let otherZhName: string | null = null;

  for (const raw of rawTranslations) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const isoLang = String(entry.iso_639_1 ?? "").trim().toLowerCase();
    if (isoLang !== "zh") continue;
    const isoRegion = String(entry.iso_3166_1 ?? "").trim().toUpperCase();
    const data =
      entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)
        ? (entry.data as Record<string, unknown>)
        : null;
    const candidate = String(data?.name ?? "").trim();
    if (!isChineseName(candidate)) continue;

    if (region && isoRegion === region) {
      exactRegionName = candidate;
      break;
    }
    const entryIsSimplified = isoRegion !== "TW" && isoRegion !== "HK" && isoRegion !== "MO";
    if (!sameScriptRegionName && entryIsSimplified === wantSimplified && isoRegion !== "") {
      sameScriptRegionName = candidate;
    } else if (!otherZhName) {
      otherZhName = candidate;
    }
  }

  if (exactRegionName) return exactRegionName;
  if (sameScriptRegionName) return sameScriptRegionName;

  const rawAliases = Array.isArray(person.also_known_as) ? person.also_known_as : [];
  const hasWhitespaceOriginal = /\s/.test(originalName.trim());
  let bestAlias: { name: string; score: number; prefersOverOppositeRegion: boolean } | null = null;
  for (const raw of rawAliases) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!isChineseName(trimmed)) continue;
    const len = Array.from(trimmed).length;
    if (len < 2 || len > 24) continue;
    const score = scoreAliasCandidate(trimmed, originalName, wantSimplified);
    const { targetOnly, oppositeOnly } = analyzeScriptPreference(trimmed, wantSimplified);
    const isClean = !BRACKET_OR_QUOTE_RE.test(trimmed) && !LATIN_OR_DIGIT_RE.test(trimmed);
    // 只有干净且不含对侧简繁专属字符，并具本侧专属字符或外文全名间隔号特征（如“布拉德·皮特”），
    // 才允许覆盖另一简繁区域的 translations，避免“小李子”类昵称误压正式译名
    const prefersOverOppositeRegion =
      isClean &&
      oppositeOnly === 0 &&
      (targetOnly > 0 || (hasWhitespaceOriginal && MIDDLE_DOT_RE.test(trimmed)));
    if (!bestAlias || score > bestAlias.score) {
      bestAlias = { name: trimmed, score, prefersOverOppositeRegion };
    }
  }

  const directName = String(person.name ?? "").trim();
  if (otherZhName) {
    const otherScript = analyzeScriptPreference(otherZhName, wantSimplified);
    if (otherScript.oppositeOnly > 0 && bestAlias?.prefersOverOppositeRegion) {
      return bestAlias.name;
    }
    return otherZhName;
  }

  if (isChineseName(directName)) {
    const directScript = analyzeScriptPreference(directName, wantSimplified);
    if (directScript.oppositeOnly > 0 && bestAlias?.prefersOverOppositeRegion) {
      return bestAlias.name;
    }
    return directName;
  }

  return bestAlias?.name ?? null;
}

function getCachedPersonName(cacheKey: string, nowMs: number): string | null | undefined {
  const hit = personNameCache.get(cacheKey);
  if (!hit) return undefined;
  if (hit.expiresAt <= nowMs) {
    personNameCache.delete(cacheKey);
    return undefined;
  }
  // 命中时移到 Map 末尾，维持真正的 LRU 淘汰顺序
  personNameCache.delete(cacheKey);
  personNameCache.set(cacheKey, hit);
  return hit.value;
}

function setCachedPersonName(cacheKey: string, value: string | null, nowMs: number): void {
  if (personNameCache.has(cacheKey)) {
    personNameCache.delete(cacheKey);
  } else if (personNameCache.size >= PERSON_LOCALE_CACHE_MAX) {
    const oldestKey = personNameCache.keys().next().value;
    if (oldestKey !== undefined) personNameCache.delete(oldestKey);
  }
  const ttl = value ? PERSON_LOCALE_HIT_TTL_MS : PERSON_LOCALE_MISS_TTL_MS;
  personNameCache.set(cacheKey, { value, expiresAt: nowMs + ttl });
}

function raceWithCallerSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("TMDB_ABORTED"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("TMDB_ABORTED"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function fetchPersonLocalizedName(
  member: TmdbCastMember,
  ctx: TmdbRequestContext,
  useCache: boolean,
): Promise<{ name: string | null; rateLimited: boolean }> {
  const cacheKey = `${ctx.config.baseUrl.replace(/\/+$/, "")}|${ctx.config.language.trim().toLowerCase()}|${member.tmdbPersonId}`;
  const nowMs = Date.now();
  if (useCache) {
    const cached = getCachedPersonName(cacheKey, nowMs);
    if (cached !== undefined) {
      return { name: cached, rateLimited: false };
    }
    if (nowMs < personRateLimitUntilMs) {
      return { name: null, rateLimited: true };
    }
    const existing = inflightPersonNameRequests.get(cacheKey);
    if (existing) {
      return await raceWithCallerSignal(existing, ctx.signal);
    }
  }

  const doFetch = ctx.fetchImpl ?? fetch;
  const { url, headers } = buildTmdbUrl(
    ctx.config.baseUrl,
    `/person/${member.tmdbPersonId}`,
    {
      language: ctx.config.language,
      append_to_response: "translations",
    },
    ctx.apiKey,
  );
  const timeoutMs = Math.min(ctx.config.timeoutMs, PERSON_LOCALE_TIMEOUT_MS);
  // 生产共享在途请求时不绑定单一调用方 signal，避免一个请求取消连带终止其他并发调用
  const { signal, cleanup } = createTimeoutSignal(useCache ? undefined : ctx.signal, timeoutMs);
  const task = (async (): Promise<{ name: string | null; rateLimited: boolean }> => {
    try {
      const resp = await doFetch(url, { method: "GET", headers, signal });
      if (resp.status === 429) {
        void resp.body?.cancel?.();
        if (useCache) {
          personRateLimitUntilMs = Date.now() + PERSON_LOCALE_RATE_LIMIT_COOLDOWN_MS;
        }
        return { name: null, rateLimited: true };
      }
      if (resp.status === 404) {
        void resp.body?.cancel?.();
        if (useCache) setCachedPersonName(cacheKey, null, Date.now());
        return { name: null, rateLimited: false };
      }
      if (!resp.ok) {
        void resp.body?.cancel?.();
        return { name: null, rateLimited: false };
      }
      const parsed = (await resp.json()) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { name: null, rateLimited: false };
      }
      const localized = pickLocalizedPersonName(
        parsed as Record<string, unknown>,
        ctx.config.language,
        member.actorName,
      );
      if (useCache) setCachedPersonName(cacheKey, localized, Date.now());
      return { name: localized, rateLimited: false };
    } catch (err) {
      if (!useCache && ctx.signal?.aborted) throw err;
      return { name: null, rateLimited: false };
    } finally {
      cleanup();
    }
  })();

  if (useCache) {
    inflightPersonNameRequests.set(cacheKey, task);
    void task.finally(() => {
      if (inflightPersonNameRequests.get(cacheKey) === task) {
        inflightPersonNameRequests.delete(cacheKey);
      }
    });
    return await raceWithCallerSignal(task, ctx.signal);
  }
  return await task;
}

/** 并发补查演员中文档案；单条失败或触发 429 时优雅降级保留 credits 原名 */
async function enrichCastWithLocalizedNames(
  cast: TmdbCastMember[],
  ctx: TmdbRequestContext,
): Promise<TmdbCastMember[]> {
  if (!isChineseLocale(ctx.config.language) || cast.length === 0) return cast;

  const targets = cast
    .map((member, index) => ({ member, index }))
    .filter(({ member }) => member.tmdbPersonId > 0 && !isChineseName(member.actorName));
  if (targets.length === 0) return cast;

  const useCache = !ctx.fetchImpl;
  const result = cast.map((m) => ({ ...m }));
  let cursor = 0;
  let rateLimited = false;

  const workerCount = Math.min(PERSON_LOCALE_CONCURRENCY, targets.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < targets.length && !rateLimited) {
      if (ctx.signal?.aborted) throw ctx.signal.reason ?? new Error("TMDB_ABORTED");
      const current = targets[cursor++];
      if (!current) break;
      const fetched = await fetchPersonLocalizedName(current.member, ctx, useCache);
      if (fetched.rateLimited) {
        rateLimited = true;
        break;
      }
      if (fetched.name && fetched.name !== current.member.actorName) {
        result[current.index] = {
          ...result[current.index]!,
          originalActorName: current.member.actorName,
          actorName: fetched.name,
        };
      }
    }
  });
  await Promise.all(workers);
  return result;
}

function cleanCharacterRoleName(raw: string): string {
  return raw
    .replace(/\s*\((?:voice|uncredited|archive footage|credit only|segment[^)]*)\)\s*/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isUncreditedRole(raw: string): boolean {
  return /\(\s*uncredited\s*\)/i.test(raw);
}

function parseCastListFromCredits(
  rawCast: unknown[],
  mediaType: "tv" | "movie",
  limit: number,
): TmdbCastMember[] {
  const byPerson = new Map<number, TmdbCastMember>();
  const fallbackOrderBase = 10_000;

  for (let i = 0; i < rawCast.length; i++) {
    const raw = rawCast[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const dept = typeof rec.known_for_department === "string" ? rec.known_for_department.trim() : "";
    if (dept && dept.toLowerCase() !== "acting") continue;

    const personId =
      typeof rec.id === "number" && Number.isFinite(rec.id) && rec.id > 0 ? Math.floor(rec.id) : -(i + 1);
    const rawName = String(rec.name ?? "").trim();
    const rawOrigName = String(rec.original_name ?? "").trim();
    let actorName = rawName || rawOrigName;
    let originalActorName: string | undefined;
    if (!actorName) continue;
    // 若 credits 的 name 仍为外文而 original_name 已是中文，直接复用避免多余人物请求
    if (!isChineseName(actorName) && rawOrigName && isChineseName(rawOrigName)) {
      originalActorName = actorName;
      actorName = rawOrigName;
    }

    const order =
      typeof rec.order === "number" && Number.isFinite(rec.order) && rec.order >= 0
        ? Math.floor(rec.order)
        : fallbackOrderBase + i;
    const rawProfile = typeof rec.profile_path === "string" ? rec.profile_path.trim() : "";
    const profilePath = isValidTmdbProfilePath(rawProfile) ? rawProfile : null;

    let characterName = "";
    let episodeCount: number | undefined;

    if (Array.isArray(rec.roles) && rec.roles.length > 0) {
      const roleNames: string[] = [];
      let totalEp = 0;
      for (const roleRaw of rec.roles) {
        if (!roleRaw || typeof roleRaw !== "object") continue;
        const role = roleRaw as Record<string, unknown>;
        const ep =
          typeof role.episode_count === "number" && Number.isFinite(role.episode_count) && role.episode_count > 0
            ? Math.floor(role.episode_count)
            : 0;
        totalEp += ep;
        const rawChar = String(role.character ?? "").trim();
        if (!rawChar || isUncreditedRole(rawChar)) continue;
        const cleaned = cleanCharacterRoleName(rawChar);
        if (cleaned && !roleNames.includes(cleaned)) {
          roleNames.push(cleaned);
        }
      }
      if (
        typeof rec.total_episode_count === "number" &&
        Number.isFinite(rec.total_episode_count) &&
        rec.total_episode_count > 0
      ) {
        episodeCount = Math.floor(rec.total_episode_count);
      } else if (totalEp > 0) {
        episodeCount = totalEp;
      }
      // 若 roles 全部为空或 (uncredited) 龙套，跳过该演员，与标准 credits 分支保持一致
      if (roleNames.length === 0) continue;
      characterName = roleNames.slice(0, 2).join(" / ");
    } else {
      const rawChar = String(rec.character ?? "").trim();
      if (rawChar && isUncreditedRole(rawChar)) continue;
      characterName = cleanCharacterRoleName(rawChar);
    }

    const existing = byPerson.get(personId);
    if (existing) {
      const existingNames = existing.characterName
        ? existing.characterName.split(" / ").map((s) => s.trim())
        : [];
      if (characterName && !existingNames.includes(characterName)) {
        existing.characterName = existing.characterName
          ? `${existing.characterName} / ${characterName}`
          : characterName;
      }
      if (!existing.profilePath && profilePath) existing.profilePath = profilePath;
      if (order < existing.order) existing.order = order;
      if (episodeCount !== undefined) {
        existing.episodeCount = Math.max(existing.episodeCount ?? 0, episodeCount);
      }
      continue;
    }

    byPerson.set(personId, {
      tmdbPersonId: personId > 0 ? personId : 0,
      actorName,
      ...(originalActorName ? { originalActorName } : {}),
      characterName,
      order,
      ...(episodeCount !== undefined ? { episodeCount } : {}),
      profilePath,
    });
  }

  const list = Array.from(byPerson.values());
  list.sort((a, b) => {
    if (mediaType === "tv") {
      const epA = a.episodeCount ?? 0;
      const epB = b.episodeCount ?? 0;
      if (epA !== epB) return epB - epA;
    }
    return a.order - b.order;
  });

  const capped = Math.max(1, Math.min(40, Math.floor(limit)));
  return list.slice(0, capped);
}

/** 拉取 TMDB 演职员主演列表（剧集优先 aggregate_credits 按出场集数+番位排序，电影按 order 排序） */
export async function fetchTmdbCast(
  mediaType: "tv" | "movie",
  tmdbId: number,
  ctx: TmdbRequestContext,
  limit = 20,
): Promise<TmdbCastMember[]> {
  const id = Math.floor(tmdbId);
  if (!Number.isFinite(id) || id <= 0) return [];

  if (mediaType === "tv") {
    try {
      const agg = await fetchTmdbJson(
        `/tv/${id}/aggregate_credits`,
        { language: ctx.config.language },
        ctx,
      );
      if (Array.isArray(agg.cast) && agg.cast.length > 0) {
        return await enrichCastWithLocalizedNames(
          parseCastListFromCredits(agg.cast, "tv", limit),
          ctx,
        );
      }
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      // 回退至标准 /tv/{id}/credits
    }
  }

  const data = await fetchTmdbJson(
    `/${mediaType}/${id}/credits`,
    { language: ctx.config.language },
    ctx,
  );
  const rawCast = Array.isArray(data.cast) ? data.cast : [];
  return await enrichCastWithLocalizedNames(
    parseCastListFromCredits(rawCast, mediaType, limit),
    ctx,
  );
}

function resolveTmdbImageUrl(imageBaseUrl: string, profilePath: string, size: "w185" | "w342"): string {
  const cleanBase = imageBaseUrl.replace(/\/+$/, "");
  const sizedBase = cleanBase.replace(/\/t\/p\/[^/]+$/i, `/t/p/${size}`);
  return `${sizedBase}${profilePath}`;
}

/** 下载 TMDB 演员头像字节（供服务端预览代理与导入伴看角色库，绝不让客户端直连外网图床） */
export async function fetchTmdbProfileImage(
  profilePath: string,
  size: "w185" | "w342",
  ctx: Pick<TmdbRequestContext, "config" | "fetchImpl" | "signal">,
): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  const cleanPath = profilePath.trim();
  if (!isValidTmdbProfilePath(cleanPath)) return null;
  const doFetch = ctx.fetchImpl ?? fetch;
  const url = resolveTmdbImageUrl(ctx.config.imageBaseUrl, cleanPath, size);
  const { signal, cleanup } = createTimeoutSignal(ctx.signal, ctx.config.timeoutMs);
  try {
    const resp = await doFetch(url, { method: "GET", signal });
    if (!resp.ok) return null;
    const rawMime = (resp.headers.get("content-type") ?? "image/jpeg").split(";")[0].trim().toLowerCase();
    if (!/^image\/(?:jpeg|jpg|png|webp|gif)$/.test(rawMime)) return null;
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > MAX_POSTER_BYTES) return null;
    return { bytes: buf, mimeType: rawMime };
  } catch {
    return null;
  } finally {
    cleanup();
  }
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
    if (!/^image\/(?:jpeg|jpg|png|webp|gif)$/.test(rawMime)) return null;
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
