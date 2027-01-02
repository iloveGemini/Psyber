import fs from "node:fs/promises";
import path from "node:path";
import type { Clock } from "../core/clock.ts";
import type { StoredCredentials } from "../core/credentials.ts";
import { prepareImageForLlm } from "../core/image_compress.ts";
import { noopLogger, type RuntimeLogger } from "../core/logger.ts";
import type { MediaStore } from "../core/media.ts";
import { redactSecrets } from "../core/redact.ts";
import type { TelemetryStore } from "../core/telemetry.ts";
import type { MediaModality, ResolvedModelCapabilities } from "../llm/capabilities.ts";
import type { MediaDigestClient } from "../llm/media_digest.ts";
import { executeModalityRoute, synthesizeLegacyCapabilities } from "../llm/modality_router.ts";
import type { ToolRegistry, ToolResult } from "../tools/registry.ts";
import { validateFetchUrl, type UrlGuardOptions } from "./web_fetch.ts";

const WINDY_API_BASE = "https://api.windy.com/webcams/api/v3/webcams";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 分钟（低于 Windy 免费层 10–15 分钟图片 token 有效期）
const DEFAULT_IMAGE_CACHE_TTL_MS = 90 * 1000; // 90 秒图片字节缓存，避免客户端短时间重复拉图
const MAX_CACHE_ENTRIES = 64;
const MAX_WEBCAM_BY_ID_CACHE_ENTRIES = 256;
const MAX_IMAGE_CACHE_ENTRIES = 16;
const MAX_RAW_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_IMAGE_REDIRECTS = 3;
const MAX_FAVORITES = 30;
const MAX_FAVORITE_TEXT_CHARS = 160;
const MAX_DETAIL_URL_LENGTH = 2048;
const WINDOW_STATE_FILENAME = "webcam_window.json";

const WEBCAM_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const COUNTRY_CODE_RE = /^[A-Z]{2}$/;
const CATEGORY_SLUG_RE = /^[A-Za-z0-9_-]{1,32}$/;
// 对齐 Windy Webcams API v3 OpenAPI 官方 categories 枚举（注意港口是 port，无 harbor/sunset/snow）
const WINDY_VALID_CATEGORIES = [
  "airport",
  "beach",
  "building",
  "city",
  "coast",
  "forest",
  "indoor",
  "lake",
  "landscape",
  "meteo",
  "mountain",
  "observatory",
  "port",
  "river",
  "sportArea",
  "square",
  "traffic",
  "village",
] as const;
const WINDY_CATEGORY_BY_LOWER = new Map<string, string>(
  WINDY_VALID_CATEGORIES.map((c) => [c.toLowerCase(), c]),
);
const WINDY_CATEGORY_ALIASES = new Map<string, string>([
  ["harbor", "port"],
  ["harbour", "port"],
  ["sportsarea", "sportArea"],
  ["sport_area", "sportArea"],
  ["sports_area", "sportArea"],
]);

function normalizeWindyCategory(raw: string): string | null {
  const lower = raw.trim().toLowerCase();
  if (!lower) return "";
  return WINDY_CATEGORY_BY_LOWER.get(lower) ?? WINDY_CATEGORY_ALIASES.get(lower) ?? null;
}

async function readWindyErrorDetail(res: Response, maxBytes = 4096): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const readAll = (async () => {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const remain = maxBytes - total;
        const slice = value.byteLength > remain ? value.subarray(0, remain) : value;
        chunks.push(slice);
        total += slice.byteLength;
        if (value.byteLength >= remain) break;
      }
    })();
    // 若 timeout 先于 readAll 结束，避免上游流后续中断抛出未捕获 rejection
    readAll.catch(() => {});
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 1_500);
    });
    await Promise.race([readAll, timeout]);
  } catch {
    return "";
  } finally {
    if (timer) clearTimeout(timer);
    await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // 流中断或锁已释放时忽略收尾异常
    }
  }
  if (total === 0) return "";
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(out);
  if (!text.trim()) return "";
  try {
    const parsed = JSON.parse(text) as { message?: unknown };
    const msg =
      typeof parsed.message === "string"
        ? parsed.message.trim()
        : Array.isArray(parsed.message)
          ? parsed.message.map(String).join("; ").trim()
          : "";
    if (msg) return clampCodePoints(redactSecrets(msg).text, 200);
  } catch {
    // 非 JSON 错误体时截取纯文本片段
  }
  return clampCodePoints(redactSecrets(text.replace(/\s+/g, " ")).text, 160);
}
const ALLOWED_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
]);

class ImageFetchError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "ImageFetchError";
  }
}

function normalizeAllowedImageMime(rawHeader: string): string | null {
  const mime = rawHeader.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!ALLOWED_IMAGE_MIMES.has(mime)) return null;
  return mime === "image/jpg" ? "image/jpeg" : mime;
}

function parseSafeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_DETAIL_URL_LENGTH) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username &&
      !parsed.password
    ) {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

function sanitizeDetailUrl(raw: unknown, webcamId: string): string {
  const fallback = `https://www.windy.com/webcams/${encodeURIComponent(webcamId)}`;
  if (typeof raw !== "string") return fallback;
  return parseSafeHttpUrl(raw) ?? fallback;
}

function clampCodePoints(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  const cps = Array.from(trimmed);
  if (cps.length <= maxChars) return trimmed;
  return cps.slice(0, maxChars).join("");
}

export interface WebcamWindowSnapshot {
  webcamId: string;
  title: string;
  city?: string;
  region?: string;
  country?: string;
  countryCode?: string;
  latitude?: number;
  longitude?: number;
  categories: string[];
  lastUpdatedOn?: string;
  detailUrl: string;
  openedBy: "user" | "resident";
  openedAtMs: number;
}

export interface WebcamFavoriteItem {
  webcamId: string;
  title: string;
  location: string;
  detailUrl: string;
  savedAtMs: number;
}

interface PersistedWindowState {
  window: WebcamWindowSnapshot | null;
  favorites: WebcamFavoriteItem[];
}

export interface WorldWebcamDeps {
  loadCredentials: () => Promise<StoredCredentials>;
  dataDir?: string;
  media?: MediaStore;
  clock?: Clock;
  getChatCapabilities?: () => ResolvedModelCapabilities | null;
  getSyncProxyCapabilities?: (modality: MediaModality) => ResolvedModelCapabilities | null;
  mediaDigestClient?: MediaDigestClient;
  promptsDir?: string;
  fetchImpl?: typeof fetch;
  /** 仅离线单测可注入自定义 DNS 解析或跳过 DNS 校验 */
  urlGuard?: UrlGuardOptions;
  timeoutMs?: number;
  cacheTtlMs?: number;
  imageCacheTtlMs?: number;
  /** 可注入随机源（0..1），便于离线测试确定性验证 */
  randomImpl?: () => number;
  /** 共享窗台状态更新回调（用于推送 SSE webcam_window.updated） */
  onWindowUpdated?: (window: WebcamWindowSnapshot) => void;
  /** 可选复用已创建的 WorldWebcamService，使工具调用与客户端窗台共享缓存和状态 */
  service?: WorldWebcamService;
  logger?: RuntimeLogger;
  telemetry?: TelemetryStore;
}

export interface ParsedWebcam {
  webcamId: string;
  title: string;
  status: string;
  lastUpdatedOn?: string;
  city?: string;
  region?: string;
  country?: string;
  countryCode?: string;
  latitude?: number;
  longitude?: number;
  categories: string[];
  previewUrl?: string;
  detailUrl: string;
}

interface CacheEntry {
  expiresAt: number;
  items: ParsedWebcam[];
}

interface ImageCacheEntry {
  expiresAt: number;
  bytes: Uint8Array;
  mimeType: string;
  webcam: ParsedWebcam;
}

export function isWorldWebcamReady(creds: StoredCredentials): boolean {
  return Boolean(creds.windyApiKey?.trim());
}

function parseSingleWebcam(raw: unknown): ParsedWebcam | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawId = obj.webcamId ?? obj.id;
  const webcamId =
    typeof rawId === "number" || typeof rawId === "string" ? String(rawId).trim() : "";
  if (!webcamId) return null;

  const title =
    typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : `Webcam #${webcamId}`;
  const status = typeof obj.status === "string" ? obj.status.trim().toLowerCase() : "unknown";
  const lastUpdatedOn =
    typeof obj.lastUpdatedOn === "string" && obj.lastUpdatedOn.trim()
      ? obj.lastUpdatedOn.trim()
      : undefined;

  const loc =
    obj.location && typeof obj.location === "object" && !Array.isArray(obj.location)
      ? (obj.location as Record<string, unknown>)
      : {};
  const city = typeof loc.city === "string" && loc.city.trim() ? loc.city.trim() : undefined;
  const region = typeof loc.region === "string" && loc.region.trim() ? loc.region.trim() : undefined;
  const country = typeof loc.country === "string" && loc.country.trim() ? loc.country.trim() : undefined;
  const rawCountryCode = loc.country_code ?? loc.countryCode;
  const countryCode =
    typeof rawCountryCode === "string" && rawCountryCode.trim()
      ? rawCountryCode.trim().toUpperCase()
      : undefined;
  const latitude = typeof loc.latitude === "number" && Number.isFinite(loc.latitude) ? loc.latitude : undefined;
  const longitude =
    typeof loc.longitude === "number" && Number.isFinite(loc.longitude) ? loc.longitude : undefined;

  const categories: string[] = [];
  if (Array.isArray(obj.categories)) {
    for (const c of obj.categories) {
      if (typeof c === "string" && c.trim()) {
        categories.push(c.trim());
      } else if (c && typeof c === "object" && !Array.isArray(c)) {
        const rec = c as Record<string, unknown>;
        const label =
          typeof rec.name === "string" && rec.name.trim()
            ? rec.name.trim()
            : typeof rec.id === "string" && rec.id.trim()
              ? rec.id.trim()
              : "";
        if (label) categories.push(label);
      }
    }
  }

  let previewUrl: string | undefined;
  const images =
    obj.images && typeof obj.images === "object" && !Array.isArray(obj.images)
      ? (obj.images as Record<string, unknown>)
      : null;
  const current =
    images?.current && typeof images.current === "object" && !Array.isArray(images.current)
      ? (images.current as Record<string, unknown>)
      : null;
  if (typeof current?.preview === "string" && current.preview.trim()) {
    previewUrl = current.preview.trim();
  }

  const urls =
    obj.urls && typeof obj.urls === "object" && !Array.isArray(obj.urls)
      ? (obj.urls as Record<string, unknown>)
      : null;
  const detailUrl = sanitizeDetailUrl(urls?.detail, webcamId);

  return {
    webcamId,
    title,
    status,
    ...(lastUpdatedOn ? { lastUpdatedOn } : {}),
    ...(city ? { city } : {}),
    ...(region ? { region } : {}),
    ...(country ? { country } : {}),
    ...(countryCode ? { countryCode } : {}),
    ...(latitude !== undefined ? { latitude } : {}),
    ...(longitude !== undefined ? { longitude } : {}),
    categories,
    ...(previewUrl ? { previewUrl } : {}),
    detailUrl,
  };
}

export function formatLocationLine(
  cam: Pick<ParsedWebcam, "city" | "region" | "country" | "countryCode">,
): string {
  const parts = [cam.city, cam.region, cam.country].filter((x): x is string => Boolean(x));
  const unique: string[] = [];
  for (const p of parts) {
    if (!unique.includes(p)) unique.push(p);
  }
  const base = unique.length > 0 ? unique.join(", ") : cam.countryCode || "未知地点";
  return cam.countryCode && !base.includes(cam.countryCode) ? `${base} (${cam.countryCode})` : base;
}

function formatWebcamMetaLines(
  cam: ParsedWebcam,
  opts?: { index?: number; mediaHash?: string },
): string {
  const prefix = opts?.index !== undefined ? `[${opts.index + 1}] ` : "";
  const lines = [
    `${prefix}${cam.title}（webcamId: ${cam.webcamId}）`,
    `  地点：${formatLocationLine(cam)}`,
  ];
  if (cam.categories.length > 0) {
    lines.push(`  分类：${cam.categories.slice(0, 5).join(" / ")}`);
  }
  if (cam.lastUpdatedOn) {
    lines.push(`  画面更新：${cam.lastUpdatedOn}`);
  }
  lines.push(`  Windy 来源：${cam.detailUrl}`);
  if (opts?.mediaHash) {
    lines.push(`  已存媒体库：media:${opts.mediaHash}（若想在回复中展示，可写入 [image:media:${opts.mediaHash}]）`);
  }
  return lines.join("\n");
}

function toWindowSnapshot(
  cam: ParsedWebcam,
  openedBy: "user" | "resident",
  openedAtMs: number,
): WebcamWindowSnapshot {
  return {
    webcamId: cam.webcamId,
    title: cam.title,
    ...(cam.city ? { city: cam.city } : {}),
    ...(cam.region ? { region: cam.region } : {}),
    ...(cam.country ? { country: cam.country } : {}),
    ...(cam.countryCode ? { countryCode: cam.countryCode } : {}),
    ...(cam.latitude !== undefined ? { latitude: cam.latitude } : {}),
    ...(cam.longitude !== undefined ? { longitude: cam.longitude } : {}),
    categories: cam.categories.slice(0, 6),
    ...(cam.lastUpdatedOn ? { lastUpdatedOn: cam.lastUpdatedOn } : {}),
    detailUrl: cam.detailUrl,
    openedBy,
    openedAtMs,
  };
}

async function readResponseBytesWithLimit(res: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLength = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`图片体积超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限`);
  }
  if (!res.body) {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(`图片体积超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限`);
    }
    return new Uint8Array(ab);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`图片体积超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function fetchSafePreviewImage(
  previewUrl: string,
  opts: {
    fetchImpl: typeof fetch;
    urlGuard?: UrlGuardOptions;
    signal: AbortSignal;
  },
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  let currentUrl = previewUrl;
  for (let hop = 0; hop <= MAX_IMAGE_REDIRECTS; hop++) {
    const guard = await validateFetchUrl(currentUrl, opts.urlGuard);
    if (!guard.ok) {
      throw new Error(`已拦截不安全的图片地址：${guard.reason}`);
    }
    const res = await opts.fetchImpl(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        accept: "image/*,*/*;q=0.8",
      },
      signal: opts.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location")?.trim();
      await res.body?.cancel().catch(() => {});
      if (!location) {
        throw new ImageFetchError(`图片重定向缺少 Location 头（HTTP ${res.status}）`, res.status);
      }
      if (hop >= MAX_IMAGE_REDIRECTS) {
        throw new ImageFetchError("图片重定向次数过多");
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new ImageFetchError(`拉取实景图失败（HTTP ${res.status}）`, res.status);
    }
    const rawHeader = res.headers.get("content-type") ?? "";
    const rawContentType = normalizeAllowedImageMime(rawHeader);
    if (!rawContentType) {
      await res.body?.cancel().catch(() => {});
      const displayType = rawHeader.split(";")[0]?.trim().toLowerCase() || "unknown";
      throw new ImageFetchError(`远端返回不支持的图片 MIME（${displayType}），已拒绝读取`);
    }
    const bytes = await readResponseBytesWithLimit(res, MAX_RAW_IMAGE_BYTES);
    if (bytes.byteLength === 0) {
      throw new ImageFetchError("远端返回了空图片内容");
    }
    return { bytes, mimeType: rawContentType };
  }
  throw new Error("图片重定向次数过多");
}

function createTimedSignal(parentSignal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`请求超时（>${timeoutMs}ms）`));
  }, timeoutMs);
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

export interface WebcamFilterParams {
  webcamId?: string;
  country?: string;
  category?: string;
  near?: { lat: number; lng: number; radiusKm?: number } | null;
}

/**
 * 共享看风景服务（同时供 Psyber 的 `world_webcam` 工具与 Flutter「双人窗台」HTTP 路由复用）：
 * - 统一管理 Windy Webcams API v3 查询、5 分钟元数据 TTL 缓存、90 秒图片代理缓存；
 * - 持久化当前共享窗台（记录最后是谁推开的）与用户收藏的常看点位列表。
 */
export class WorldWebcamService {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly imageCacheTtlMs: number;
  private readonly randomImpl: () => number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly webcamByIdCache = new Map<string, { expiresAt: number; cam: ParsedWebcam }>();
  private readonly imageCache = new Map<string, ImageCacheEntry>();
  private cacheEpoch = 0;
  private stateLoadPromise: Promise<void> | null = null;
  private saveQueue: Promise<void> = Promise.resolve();
  private tmpSeq = 0;
  private persisted: PersistedWindowState = { window: null, favorites: [] };

  constructor(private readonly deps: WorldWebcamDeps) {
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.imageCacheTtlMs = deps.imageCacheTtlMs ?? DEFAULT_IMAGE_CACHE_TTL_MS;
    this.randomImpl = deps.randomImpl ?? Math.random;
  }

  nowMs(): number {
    return this.deps.clock?.now() ?? Date.now();
  }

  clearCache(): void {
    // 递增代际，防止清/换 Key 前发出的在途请求返回后把旧结果回写进缓存
    this.cacheEpoch += 1;
    this.cache.clear();
    this.webcamByIdCache.clear();
    this.imageCache.clear();
  }

  private getStateFilePath(): string | null {
    return this.deps.dataDir ? path.join(this.deps.dataDir, WINDOW_STATE_FILENAME) : null;
  }

  private ensureStateLoaded(): Promise<void> {
    if (this.stateLoadPromise) return this.stateLoadPromise;
    this.stateLoadPromise = (async () => {
      const filePath = this.getStateFilePath();
      if (!filePath) return;
      try {
        const raw = await fs.readFile(filePath, "utf-8");
        const parsed = JSON.parse(raw) as Partial<PersistedWindowState>;
        if (parsed && typeof parsed === "object") {
          if (
            parsed.window &&
            typeof parsed.window === "object" &&
            typeof parsed.window.webcamId === "string" &&
            parsed.window.webcamId.trim()
          ) {
            this.persisted.window = parsed.window;
          }
          if (Array.isArray(parsed.favorites)) {
            this.persisted.favorites = parsed.favorites
              .filter(
                (f): f is WebcamFavoriteItem =>
                  Boolean(f && typeof f === "object" && typeof f.webcamId === "string" && f.webcamId.trim()),
              )
              .map((f) => ({
                ...f,
                title: clampCodePoints(String(f.title ?? `Webcam #${f.webcamId}`), MAX_FAVORITE_TEXT_CHARS),
                location: clampCodePoints(String(f.location ?? "未知地点"), MAX_FAVORITE_TEXT_CHARS),
                detailUrl: sanitizeDetailUrl(f.detailUrl, f.webcamId),
              }))
              .slice(0, MAX_FAVORITES);
          }
        }
      } catch {
        // 首次启动文件尚不存在或损坏时保持空态
      }
    })();
    return this.stateLoadPromise;
  }

  private saveState(): Promise<void> {
    const filePath = this.getStateFilePath();
    if (!filePath) return Promise.resolve();
    const payload = JSON.stringify(this.persisted, null, 2);
    const run = this.saveQueue.then(async () => {
      const tmp = `${filePath}.${++this.tmpSeq}.tmp`;
      try {
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(tmp, payload, "utf-8");
        await fs.rename(tmp, filePath);
      } catch {
        await fs.unlink(tmp).catch(() => {});
        // 磁盘写入失败不阻断看风景主流程
      }
    });
    this.saveQueue = run;
    return run;
  }

  private getCachedList(url: string): ParsedWebcam[] | null {
    const entry = this.cache.get(url);
    if (!entry) return null;
    if (entry.expiresAt <= this.nowMs()) {
      this.cache.delete(url);
      return null;
    }
    return entry.items;
  }

  private setCachedWebcamById(cam: ParsedWebcam, expiresAt: number): void {
    this.webcamByIdCache.delete(cam.webcamId);
    if (this.webcamByIdCache.size >= MAX_WEBCAM_BY_ID_CACHE_ENTRIES) {
      const now = this.nowMs();
      for (const [k, entry] of this.webcamByIdCache.entries()) {
        if (entry.expiresAt <= now) this.webcamByIdCache.delete(k);
      }
      while (this.webcamByIdCache.size >= MAX_WEBCAM_BY_ID_CACHE_ENTRIES) {
        const oldestKey = this.webcamByIdCache.keys().next().value;
        if (oldestKey === undefined) break;
        this.webcamByIdCache.delete(oldestKey);
      }
    }
    this.webcamByIdCache.set(cam.webcamId, { expiresAt, cam });
  }

  private setCachedList(url: string, items: ParsedWebcam[]): void {
    if (this.cacheTtlMs <= 0) return;
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    const expiresAt = this.nowMs() + this.cacheTtlMs;
    this.cache.set(url, { expiresAt, items });
    for (const cam of items) {
      this.setCachedWebcamById(cam, expiresAt);
    }
  }

  private getCachedWebcamById(webcamId: string): ParsedWebcam | null {
    const entry = this.webcamByIdCache.get(webcamId);
    if (!entry) return null;
    if (entry.expiresAt <= this.nowMs()) {
      this.webcamByIdCache.delete(webcamId);
      return null;
    }
    return entry.cam;
  }

  invalidateCacheForWebcam(webcamId: string, queryUrl?: string): void {
    if (queryUrl) {
      this.cache.delete(queryUrl);
    } else {
      for (const [k, entry] of this.cache.entries()) {
        if (entry.items.some((it) => it.webcamId === webcamId)) {
          this.cache.delete(k);
        }
      }
    }
    this.webcamByIdCache.delete(webcamId);
    this.imageCache.delete(webcamId);
  }

  async queryWindy(
    url: string,
    apiKey: string,
    signal: AbortSignal,
    opts?: { bypassCache?: boolean },
  ): Promise<
    | { ok: true; items: ParsedWebcam[]; cached: boolean }
    | { ok: false; code: string; status: number; error: string }
  > {
    if (!opts?.bypassCache) {
      const hit = this.getCachedList(url);
      if (hit) {
        return { ok: true, items: hit, cached: true };
      }
    }

    const epoch = this.cacheEpoch;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          "x-windy-api-key": apiKey,
          accept: "application/json",
        },
        signal,
      });
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      (this.deps.logger ?? noopLogger).warn("tools", "upstream.error", "Windy Webcams API 网络请求失败", {
        code: "WINDY_NETWORK_ERROR",
        meta: { upstream: "windy" },
      });
      this.deps.telemetry?.recordRuntimeEvent({
        category: "upstream",
        name: "windy",
        status: "failed",
        code: "WINDY_NETWORK_ERROR",
        metrics: { retryCount: 0 },
      });
      return {
        ok: false,
        code: "WINDY_NETWORK_ERROR",
        status: 502,
        error: `连接 Windy Webcams API 失败：${redactSecrets(raw).text}`,
      };
    }

    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      (this.deps.logger ?? noopLogger).warn("tools", "upstream.error", `Windy Webcams API 鉴权失败（HTTP ${res.status}）`, {
        code: "WINDY_AUTH_ERROR",
        meta: { upstream: "windy", httpStatus: res.status },
      });
      this.deps.telemetry?.recordRuntimeEvent({
        category: "upstream",
        name: "windy",
        status: "failed",
        code: "WINDY_AUTH_ERROR",
        metrics: { httpStatus: res.status, retryCount: 0 },
      });
      return {
        ok: false,
        code: "WINDY_AUTH_ERROR",
        status: 401,
        error: "Windy API Key 无效或权限不足（HTTP 401/403），请在设置中检查并更新 Windy API Key。",
      };
    }
    if (res.status === 429) {
      await res.body?.cancel().catch(() => {});
      (this.deps.logger ?? noopLogger).warn("tools", "upstream.rate_limited", "Windy Webcams API 触发限流（HTTP 429）", {
        code: "WINDY_RATE_LIMIT",
        meta: { upstream: "windy", httpStatus: 429 },
      });
      this.deps.telemetry?.recordRuntimeEvent({
        category: "upstream",
        name: "windy",
        status: "rate_limited",
        code: "WINDY_RATE_LIMIT",
        metrics: { httpStatus: 429, retryCount: 0 },
      });
      return {
        ok: false,
        code: "WINDY_RATE_LIMIT",
        status: 429,
        error: "Windy Webcams API 请求频率已达上限（HTTP 429），请稍后再试。",
      };
    }
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      return { ok: true, items: [], cached: false };
    }
    if (!res.ok) {
      const detail = await readWindyErrorDetail(res);
      if (res.status === 400) {
        return {
          ok: false,
          code: "WINDY_BAD_REQUEST",
          status: 400,
          error: detail
            ? `Windy Webcams API 参数被拒绝（HTTP 400）：${detail}`
            : "Windy Webcams API 参数无效（HTTP 400），请检查分类或国家码。",
        };
      }
      return {
        ok: false,
        code: "WINDY_UPSTREAM_ERROR",
        status: 502,
        error: detail
          ? `Windy Webcams API 返回错误（HTTP ${res.status}）：${detail}`
          : `Windy Webcams API 返回错误（HTTP ${res.status}）`,
      };
    }

    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      return {
        ok: false,
        code: "WINDY_INVALID_JSON",
        status: 502,
        error: "Windy Webcams API 返回了无法解析的 JSON 响应",
      };
    }

    const items: ParsedWebcam[] = [];
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      const obj = payload as Record<string, unknown>;
      if (Array.isArray(obj.webcams)) {
        for (const item of obj.webcams) {
          const parsed = parseSingleWebcam(item);
          if (parsed) items.push(parsed);
        }
      } else {
        const single = parseSingleWebcam(obj);
        if (single) items.push(single);
      }
    }

    if (epoch === this.cacheEpoch) {
      this.setCachedList(url, items);
    }
    return { ok: true, items, cached: false };
  }

  validateFilters(raw: WebcamFilterParams):
    | {
        ok: true;
        webcamId: string;
        country: string;
        category: string;
        near: { lat: number; lng: number; radiusKm: number } | null;
      }
    | { ok: false; error: string } {
    const webcamId = typeof raw.webcamId === "string" ? raw.webcamId.trim() : "";
    const country = typeof raw.country === "string" ? raw.country.trim().toUpperCase() : "";
    const rawCategory = typeof raw.category === "string" ? raw.category.trim() : "";

    if (webcamId && !WEBCAM_ID_RE.test(webcamId)) {
      return { ok: false, error: "webcamId 格式非法，仅支持字母、数字、下划线与连字符。" };
    }
    if (country && !COUNTRY_CODE_RE.test(country)) {
      return { ok: false, error: "country 须为两位 ISO 国家/地区代码（例如 JP、IS、CH）。" };
    }
    let category = "";
    if (rawCategory) {
      if (!CATEGORY_SLUG_RE.test(rawCategory)) {
        return { ok: false, error: "category 格式非法，请使用 Windy 官方英文分类名（如 beach、mountain、city、port）。" };
      }
      const normalized = normalizeWindyCategory(rawCategory);
      if (normalized === null) {
        return {
          ok: false,
          error: `不支持的分类 "${rawCategory}"，Windy 官方仅支持：${WINDY_VALID_CATEGORIES.join(" / ")}。`,
        };
      }
      category = normalized;
    }

    let near: { lat: number; lng: number; radiusKm: number } | null = null;
    if (raw.near !== undefined && raw.near !== null) {
      if (typeof raw.near !== "object" || Array.isArray(raw.near)) {
        return { ok: false, error: "near 必须为包含 lat 与 lng 的对象。" };
      }
      const n = raw.near as Record<string, unknown>;
      if (
        typeof n.lat !== "number" ||
        !Number.isFinite(n.lat) ||
        n.lat < -90 ||
        n.lat > 90 ||
        typeof n.lng !== "number" ||
        !Number.isFinite(n.lng) ||
        n.lng < -180 ||
        n.lng > 180
      ) {
        return { ok: false, error: "near.lat 须在 -90..90 之间，near.lng 须在 -180..180 之间。" };
      }
      const rawRadius = typeof n.radiusKm === "number" && Number.isFinite(n.radiusKm) ? n.radiusKm : 50;
      near = { lat: n.lat, lng: n.lng, radiusKm: Math.max(1, Math.min(250, Math.round(rawRadius))) };
    }

    return { ok: true, webcamId, country, category, near };
  }

  async discoverWebcams(
    filters: {
      webcamId: string;
      country: string;
      category: string;
      near: { lat: number; lng: number; radiusKm: number } | null;
    },
    opts: { limit: number; requirePreview: boolean; signal: AbortSignal; apiKey: string },
  ): Promise<
    | { ok: true; items: ParsedWebcam[]; sourceUrl: string }
    | { ok: false; code: string; status: number; error: string }
  > {
    const filterActive = (list: ParsedWebcam[]) =>
      list.filter((cam) => cam.status === "active" && (!opts.requirePreview || Boolean(cam.previewUrl)));

    if (filters.webcamId) {
      const url = `${WINDY_API_BASE}/${encodeURIComponent(filters.webcamId)}?include=images,location,categories,urls&lang=en`;
      const res = await this.queryWindy(url, opts.apiKey, opts.signal);
      if (!res.ok) return res;
      return { ok: true, items: filterActive(res.items), sourceUrl: url };
    }

    const buildListUrl = (offset: number): string => {
      const sp = new URLSearchParams({
        include: "images,location,categories,urls",
        lang: "en",
        limit: String(opts.limit),
      });
      if (offset > 0) sp.set("offset", String(offset));
      if (filters.country) sp.set("countries", filters.country);
      if (filters.category) sp.set("categories", filters.category);
      if (filters.near) {
        sp.set("nearby", `${filters.near.lat},${filters.near.lng},${filters.near.radiusKm}`);
      }
      return `${WINDY_API_BASE}?${sp.toString()}`;
    };

    const isUnfilteredRandom = !filters.country && !filters.category && !filters.near;
    const initialOffset = isUnfilteredRandom ? Math.floor(this.randomImpl() * 500) : 0;
    const firstUrl = buildListUrl(initialOffset);
    const firstRes = await this.queryWindy(firstUrl, opts.apiKey, opts.signal);
    if (!firstRes.ok) return firstRes;
    const firstActive = filterActive(firstRes.items);
    if (firstActive.length > 0 || initialOffset === 0) {
      return { ok: true, items: firstActive, sourceUrl: firstUrl };
    }

    const fallbackUrl = buildListUrl(0);
    const fallbackRes = await this.queryWindy(fallbackUrl, opts.apiKey, opts.signal);
    if (!fallbackRes.ok) return fallbackRes;
    return { ok: true, items: filterActive(fallbackRes.items), sourceUrl: fallbackUrl };
  }

  async fetchPreviewBytes(
    previewUrl: string,
    signal: AbortSignal,
  ): Promise<{ bytes: Uint8Array; mimeType: string }> {
    return fetchSafePreviewImage(previewUrl, {
      fetchImpl: this.fetchImpl,
      urlGuard: this.deps.urlGuard,
      signal,
    });
  }

  async getState(): Promise<{
    keyConfigured: boolean;
    window: WebcamWindowSnapshot | null;
    favorites: WebcamFavoriteItem[];
  }> {
    await this.ensureStateLoaded();
    const creds = await this.deps.loadCredentials();
    return {
      keyConfigured: isWorldWebcamReady(creds),
      window: this.persisted.window,
      favorites: [...this.persisted.favorites],
    };
  }

  async recordWindowView(cam: ParsedWebcam, openedBy: "user" | "resident"): Promise<WebcamWindowSnapshot> {
    await this.ensureStateLoaded();
    const snap = toWindowSnapshot(cam, openedBy, this.nowMs());
    this.persisted.window = snap;
    await this.saveState();
    this.deps.onWindowUpdated?.(snap);
    return snap;
  }

  async openWindow(
    params: WebcamFilterParams & { openedBy: "user" | "resident"; signal?: AbortSignal },
  ): Promise<
    | { ok: true; window: WebcamWindowSnapshot; favorites: WebcamFavoriteItem[] }
    | { ok: false; code: string; status: number; error: string }
  > {
    await this.ensureStateLoaded();
    const creds = await this.deps.loadCredentials();
    const apiKey = creds.windyApiKey?.trim();
    if (!apiKey) {
      return {
        ok: false,
        code: "WINDY_KEY_NOT_CONFIGURED",
        status: 409,
        error: "尚未配置 Windy API Key，请先在「设置 → 工具与设备」填写 Windy Webcams API Key。",
      };
    }

    const valid = this.validateFilters(params);
    if (!valid.ok) {
      return { ok: false, code: "INVALID_ARGUMENT", status: 400, error: valid.error };
    }

    const timed = createTimedSignal(params.signal, this.timeoutMs);
    try {
      const discovered = await this.discoverWebcams(valid, {
        limit: 12,
        requirePreview: true,
        signal: timed.signal,
        apiKey,
      });
      if (!discovered.ok) return discovered;
      if (discovered.items.length === 0) {
        return {
          ok: false,
          code: "NO_WEBCAM_FOUND",
          status: 404,
          error: "这次没有找到符合条件的活跃实景摄像头，可以换个分类或直接随机漫游试试。",
        };
      }

      // 若是随机/筛选换窗且有多个候选，尽量避开当前正在看的同一扇窗
      const currentId = this.persisted.window?.webcamId;
      const pool =
        !valid.webcamId && currentId && discovered.items.length > 1
          ? discovered.items.filter((c) => c.webcamId !== currentId)
          : discovered.items;
      const effectivePool = pool.length > 0 ? pool : discovered.items;
      const idx =
        effectivePool.length === 1 ? 0 : Math.floor(this.randomImpl() * effectivePool.length);
      const picked = effectivePool[idx] ?? effectivePool[0]!;
      const snap = await this.recordWindowView(picked, params.openedBy);
      return { ok: true, window: snap, favorites: [...this.persisted.favorites] };
    } finally {
      timed.cleanup();
    }
  }

  async fetchWebcamImage(
    webcamId: string,
    opts?: { refresh?: boolean; signal?: AbortSignal },
  ): Promise<
    | { ok: true; bytes: Uint8Array; mimeType: string; webcam: ParsedWebcam }
    | { ok: false; code: string; status: number; error: string }
  > {
    const cleanId = webcamId.trim();
    if (!WEBCAM_ID_RE.test(cleanId)) {
      return { ok: false, code: "INVALID_ARGUMENT", status: 400, error: "webcamId 格式非法" };
    }

    const creds = await this.deps.loadCredentials();
    const apiKey = creds.windyApiKey?.trim();
    if (!apiKey) {
      return {
        ok: false,
        code: "WINDY_KEY_NOT_CONFIGURED",
        status: 409,
        error: "尚未配置 Windy API Key",
      };
    }

    if (!opts?.refresh) {
      const imgHit = this.imageCache.get(cleanId);
      if (imgHit && imgHit.expiresAt > this.nowMs()) {
        return { ok: true, bytes: imgHit.bytes, mimeType: imgHit.mimeType, webcam: imgHit.webcam };
      }
    }

    const epoch = this.cacheEpoch;
    const timed = createTimedSignal(opts?.signal, this.timeoutMs);
    try {
      let cam = opts?.refresh ? null : this.getCachedWebcamById(cleanId);
      if (cam && cam.status !== "active") {
        cam = null;
      }
      if (!cam || !cam.previewUrl) {
        const url = `${WINDY_API_BASE}/${encodeURIComponent(cleanId)}?include=images,location,categories,urls&lang=en`;
        const queried = await this.queryWindy(url, apiKey, timed.signal, {
          bypassCache: opts?.refresh,
        });
        if (!queried.ok) return queried;
        cam = queried.items.find((it) => it.status === "active") ?? null;
      }
      if (!cam || !cam.previewUrl) {
        return {
          ok: false,
          code: "WEBCAM_IMAGE_UNAVAILABLE",
          status: 404,
          error: "该摄像头当前没有可用的实景预览图",
        };
      }

      let rawImg: { bytes: Uint8Array; mimeType: string };
      try {
        rawImg = await this.fetchPreviewBytes(cam.previewUrl, timed.signal);
      } catch (err) {
        if (err instanceof ImageFetchError && (err.status === 401 || err.status === 403)) {
          this.invalidateCacheForWebcam(cleanId);
        }
        const msg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          code: "WEBCAM_IMAGE_FETCH_FAILED",
          status: 502,
          error: redactSecrets(msg).text,
        };
      }

      if (this.imageCacheTtlMs > 0 && epoch === this.cacheEpoch) {
        this.imageCache.delete(cleanId);
        if (this.imageCache.size >= MAX_IMAGE_CACHE_ENTRIES) {
          const now = this.nowMs();
          for (const [k, entry] of this.imageCache.entries()) {
            if (entry.expiresAt <= now) this.imageCache.delete(k);
          }
          while (this.imageCache.size >= MAX_IMAGE_CACHE_ENTRIES) {
            const oldest = this.imageCache.keys().next().value;
            if (oldest === undefined) break;
            this.imageCache.delete(oldest);
          }
        }
        this.imageCache.set(cleanId, {
          expiresAt: this.nowMs() + this.imageCacheTtlMs,
          bytes: rawImg.bytes,
          mimeType: rawImg.mimeType,
          webcam: cam,
        });
      }

      return { ok: true, bytes: rawImg.bytes, mimeType: rawImg.mimeType, webcam: cam };
    } finally {
      timed.cleanup();
    }
  }

  async snapshotToMedia(
    webcamId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<
    | { ok: true; mediaHash: string; mimeType: string; window: WebcamWindowSnapshot }
    | { ok: false; code: string; status: number; error: string }
  > {
    if (!this.deps.media) {
      return {
        ok: false,
        code: "MEDIA_STORE_UNAVAILABLE",
        status: 503,
        error: "媒体库未就绪，暂时无法保存实景抓拍",
      };
    }
    const fetched = await this.fetchWebcamImage(webcamId, {
      refresh: false,
      signal: opts?.signal,
    });
    if (!fetched.ok) return fetched;

    const prepared = await prepareImageForLlm(fetched.bytes, fetched.mimeType);
    const saved = await this.deps.media.save({
      bytes: prepared.bytes,
      mimeType: prepared.mimeType,
      origin: "creative",
      nowMs: this.nowMs(),
    });
    const snap = toWindowSnapshot(fetched.webcam, "user", this.nowMs());
    return {
      ok: true,
      mediaHash: saved.hash,
      mimeType: prepared.mimeType,
      window: snap,
    };
  }

  async addFavorite(input: {
    webcamId: string;
    title?: string;
    location?: string;
    detailUrl?: string;
  }): Promise<{ ok: true; favorites: WebcamFavoriteItem[] } | { ok: false; error: string }> {
    await this.ensureStateLoaded();
    const cleanId = input.webcamId.trim();
    if (!WEBCAM_ID_RE.test(cleanId)) {
      return { ok: false, error: "webcamId 格式非法" };
    }
    const existing = this.persisted.favorites.find((f) => f.webcamId === cleanId);
    if (existing) {
      return { ok: true, favorites: [...this.persisted.favorites] };
    }
    const fromCurrent =
      this.persisted.window?.webcamId === cleanId ? this.persisted.window : null;
    const fromCache = this.getCachedWebcamById(cleanId);
    let detailUrl: string;
    if (input.detailUrl !== undefined && input.detailUrl.trim().length > 0) {
      const safe = parseSafeHttpUrl(input.detailUrl);
      if (!safe) {
        return { ok: false, error: "detailUrl 仅允许无凭据的 http/https 链接" };
      }
      detailUrl = safe;
    } else {
      detailUrl = sanitizeDetailUrl(
        fromCurrent?.detailUrl ?? fromCache?.detailUrl,
        cleanId,
      );
    }

    const title = clampCodePoints(
      input.title?.trim() || fromCurrent?.title || fromCache?.title || `Webcam #${cleanId}`,
      MAX_FAVORITE_TEXT_CHARS,
    );
    const location = clampCodePoints(
      input.location?.trim() ||
        (fromCurrent ? formatLocationLine(fromCurrent) : fromCache ? formatLocationLine(fromCache) : "未知地点"),
      MAX_FAVORITE_TEXT_CHARS,
    );

    this.persisted.favorites = [
      { webcamId: cleanId, title, location, detailUrl, savedAtMs: this.nowMs() },
      ...this.persisted.favorites,
    ].slice(0, MAX_FAVORITES);
    await this.saveState();
    return { ok: true, favorites: [...this.persisted.favorites] };
  }

  async removeFavorite(webcamId: string): Promise<WebcamFavoriteItem[]> {
    await this.ensureStateLoaded();
    const cleanId = webcamId.trim();
    const next = this.persisted.favorites.filter((f) => f.webcamId !== cleanId);
    if (next.length !== this.persisted.favorites.length) {
      this.persisted.favorites = next;
      await this.saveState();
    }
    return [...this.persisted.favorites];
  }
}

/**
 * 注册内置 Tier 3 看风景工具 `world_webcam`：
 * - 基于 Windy Webcams API v3 拉取全球公开实景定时抓拍（非直播视频）；
 * - 零外部依赖，受 SSRF URL 校验、图片 MIME 白名单、5 MB 字节上限与 prepareImageForLlm 压缩保护；
 * - 按主模型视觉能力自动走直看或 digest 视觉转述路由，支持 shareable 落盘 MediaStore；
 * - 每次 `view` 成功看风景时自动同步共享窗台状态，让用户推开窗也能看到 Psyber 刚才望向的远方。
 */
export function registerWorldWebcamTool(registry: ToolRegistry, deps: WorldWebcamDeps): void {
  const service = deps.service ?? new WorldWebcamService(deps);
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const randomImpl = deps.randomImpl ?? Math.random;

  registry.register({
    name: "world_webcam",
    description:
      "透过 Windy 全球公开实景摄像头（定时抓拍）看风景。参数全可选（空参随机，或按 country/category/near/webcamId）；mode='view'(默认)看1-2张图，mode='list'列候选；shareable=true 可落盘返回 media:<hash> 供分享。",
    tier: 3,
    security: "auto",
    tags: [
      "web",
      "network",
      "webcam",
      "world",
      "scenery",
      "weather",
      "travel",
      "风景",
      "世界",
      "实景",
      "摄像头",
      "看风景",
    ],
    parameters: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["view", "list"],
          description: "view（默认）：拉取 1–2 张实景图查看；list：仅列出候选摄像头清单不下载图片",
        },
        webcamId: {
          type: "string",
          description: "指定 Windy 摄像头 ID，用于重访同一处风景点",
        },
        country: {
          type: "string",
          description: "两位 ISO 国家/地区代码，例如 JP、IS、CH、US、NO、NZ",
        },
        category: {
          type: "string",
          description: "Windy 官方场景分类，如 beach、coast、mountain、forest、port、city、lake、river、village、landscape、square、observatory、meteo、airport、building、traffic、sportArea、indoor",
        },
        near: {
          type: "object",
          description: "按经纬度查询附近摄像头",
          properties: {
            lat: { type: "number", description: "纬度（-90 到 90）" },
            lng: { type: "number", description: "经度（-180 到 180）" },
            radiusKm: { type: "number", description: "半径公里数（1–250，默认 50）" },
          },
          required: ["lat", "lng"],
        },
        count: {
          type: "number",
          description: "返回数量：view 模式 1–2（默认 1），list 模式 1–10（默认 5）",
        },
        shareable: {
          type: "boolean",
          description: "true 时存入媒体库并返回 media:<hash>（默认 false）",
        },
      },
    },
    async execute(args, ctx): Promise<ToolResult> {
      const creds = await deps.loadCredentials();
      const apiKey = creds.windyApiKey?.trim();
      if (!apiKey) {
        return {
          ok: false,
          output: "尚未配置 Windy API Key，请先在设置中填写 Windy Webcams API Key。",
        };
      }

      const mode: "view" | "list" = args.mode === "list" ? "list" : "view";
      const shareable = args.shareable === true;

      const valid = service.validateFilters({
        webcamId: typeof args.webcamId === "string" ? args.webcamId : undefined,
        country: typeof args.country === "string" ? args.country : undefined,
        category: typeof args.category === "string" ? args.category : undefined,
        near: args.near as WebcamFilterParams["near"],
      });
      if (!valid.ok) {
        return { ok: false, output: valid.error };
      }

      const rawCount =
        typeof args.count === "number" && Number.isFinite(args.count) ? Math.floor(args.count) : undefined;
      const targetCount =
        mode === "list"
          ? Math.max(1, Math.min(10, rawCount ?? 5))
          : Math.max(1, Math.min(2, rawCount ?? 1));

      const timed = createTimedSignal(ctx.signal, timeoutMs);
      let loaded: Array<{
        cam: ParsedWebcam;
        mimeType: string;
        base64: string;
        mediaHash?: string;
      }> = [];
      const fetchErrors: string[] = [];

      try {
        const discovered = await service.discoverWebcams(valid, {
          limit: mode === "list" ? Math.max(targetCount, 10) : 12,
          requirePreview: mode !== "list",
          signal: timed.signal,
          apiKey,
        });
        if (!discovered.ok) return { ok: false, output: discovered.error };

        const activeItems = discovered.items;
        if (activeItems.length === 0) {
          return {
            ok: true,
            output:
              "这次没有找到符合条件的活跃实景摄像头（可能是筛选条件较窄或当前点位暂时离线），可以放宽国家/分类条件或换个坐标再看看。",
          };
        }

        if (mode === "list") {
          const picked = activeItems.slice(0, targetCount);
          const blocks = picked.map((cam, i) => formatWebcamMetaLines(cam, { index: i }));
          return {
            ok: true,
            output: `找到 ${picked.length} 处活跃的 Windy 实景摄像头（可传 webcamId 查看实景画面）：\n\n${blocks.join("\n\n")}`,
          };
        }

        // view 模式：从活跃且有预览图的候选中挑选 targetCount 个
        const pool = [...activeItems];
        const chosen: ParsedWebcam[] = [];
        while (chosen.length < targetCount && pool.length > 0) {
          const idx = pool.length === 1 ? 0 : Math.floor(randomImpl() * pool.length);
          const [picked] = pool.splice(idx, 1);
          if (picked) chosen.push(picked);
        }

        for (const cam of chosen) {
          if (!cam.previewUrl) continue;
          try {
            const rawImg = await service.fetchPreviewBytes(cam.previewUrl, timed.signal);
            const prepared = await prepareImageForLlm(rawImg.bytes, rawImg.mimeType);
            let mediaHash: string | undefined;
            if (shareable && deps.media) {
              const saved = await deps.media.save({
                bytes: prepared.bytes,
                mimeType: prepared.mimeType,
                origin: "creative",
                nowMs: service.nowMs(),
              });
              mediaHash = saved.hash;
            }
            loaded.push({
              cam,
              mimeType: prepared.mimeType,
              base64: Buffer.from(prepared.bytes).toString("base64"),
              mediaHash,
            });
          } catch (err) {
            if (err instanceof ImageFetchError && (err.status === 401 || err.status === 403)) {
              service.invalidateCacheForWebcam(cam.webcamId, discovered.sourceUrl);
            }
            const msg = err instanceof Error ? err.message : String(err);
            fetchErrors.push(`${cam.title}（${cam.webcamId}）：${redactSecrets(msg).text}`);
          }
        }
      } finally {
        timed.cleanup();
      }

      if (loaded.length === 0) {
        return {
          ok: false,
          output: `拉取实景抓拍图失败：${fetchErrors.join("；") || "无可用预览图"}`,
        };
      }

      // 同步到双人共享窗台，让用户推开窗也能看到 Psyber 刚才望向的远方
      await service.recordWindowView(loaded[0]!.cam, "resident");

      const chatCaps =
        deps.getChatCapabilities?.() ?? synthesizeLegacyCapabilities({ supportsImage: true });
      const syncProxyCaps = deps.getSyncProxyCapabilities?.("image") ?? null;

      const directImages: NonNullable<ToolResult["images"]> = [];
      const itemSections: string[] = [];
      let digestCount = 0;

      for (let i = 0; i < loaded.length; i++) {
        const item = loaded[i]!;
        const webcamPrompt = `请简洁客观描述这张来自 ${formatLocationLine(item.cam)}（${item.cam.title}）的实景摄像头画面：天气光线、云层天空、地形建筑与画面氛围。`;
        const resolution = await executeModalityRoute(
          {
            modality: "image",
            mediaHash: item.mediaHash,
            mimeType: item.mimeType,
            base64: item.base64,
          },
          {
            chatCapabilities: chatCaps,
            syncProxyCapabilities: syncProxyCaps,
            summaryHandlers: {
              summarizeImage: deps.mediaDigestClient
                ? (req) =>
                    deps.mediaDigestClient!.summarizeImage(
                      { ...req, instruction: webcamPrompt },
                      "foreground",
                    )
                : undefined,
            },
            promptsDir: deps.promptsDir,
            signal: ctx.signal,
          },
        );

        const meta = formatWebcamMetaLines(item.cam, {
          index: loaded.length > 1 ? i : undefined,
          mediaHash: item.mediaHash,
        });

        if (resolution.mode === "direct" && resolution.images && resolution.images.length > 0) {
          directImages.push(...resolution.images);
          itemSections.push(`${meta}\n  画面状态：已附第 ${directImages.length} 张实景原图`);
        } else if (resolution.mode === "sync_digest" && resolution.digestText) {
          digestCount += 1;
          itemSections.push(`${meta}\n  画面描述：${resolution.digestText.trim()}`);
        } else {
          const note =
            resolution.injectedText?.trim() ||
            "当前对话模型暂不支持直接看图，且未配置可用的视觉摘要代理模型，仅返回点位信息与 Windy 链接。";
          itemSections.push(`${meta}\n  画面状态：${note}`);
        }
      }

      const footerNote =
        fetchErrors.length > 0 ? `\n\n（另有 ${fetchErrors.length} 处抓拍拉取失败：${fetchErrors.join("；")}）` : "";
      const header =
        directImages.length > 0
          ? "已透过 Windy 实景摄像头看到以下画面（定时抓拍）："
          : digestCount > 0
            ? "已透过 Windy 实景摄像头抓取画面并由视觉摘要转述："
            : "已获取 Windy 实景摄像头点位信息：";

      return {
        ok: true,
        output: `${header}\n\n${itemSections.join("\n\n")}${footerNote}`,
        ...(directImages.length > 0 ? { images: directImages } : {}),
      };
    },
  });
}

/**
 * 按当前 credentials.json 热同步 `world_webcam` 工具注册状态：
 * - 配置了 windyApiKey 时注册为 Tier 3 工具；
 * - 未配置或已清除时注销，不占任何提示词空间。
 */
export function syncWorldWebcamToolRegistration(
  registry: ToolRegistry,
  creds: StoredCredentials,
  deps: WorldWebcamDeps,
): boolean {
  if (isWorldWebcamReady(creds)) {
    registerWorldWebcamTool(registry, deps);
    return true;
  }
  registry.unregister("world_webcam");
  return false;
}
