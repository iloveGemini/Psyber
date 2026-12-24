import type { Clock } from "../core/clock.ts";
import type { StoredCredentials } from "../core/credentials.ts";
import { prepareImageForLlm } from "../core/image_compress.ts";
import type { MediaStore } from "../core/media.ts";
import { redactSecrets } from "../core/redact.ts";
import type { MediaModality, ResolvedModelCapabilities } from "../llm/capabilities.ts";
import type { MediaDigestClient } from "../llm/media_digest.ts";
import { executeModalityRoute, synthesizeLegacyCapabilities } from "../llm/modality_router.ts";
import type { ToolRegistry, ToolResult } from "../tools/registry.ts";
import { validateFetchUrl, type UrlGuardOptions } from "./web_fetch.ts";

const WINDY_API_BASE = "https://api.windy.com/webcams/api/v3/webcams";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 分钟（低于 Windy 免费层 10–15 分钟图片 token 有效期）
const MAX_CACHE_ENTRIES = 64;
const MAX_RAW_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_IMAGE_REDIRECTS = 3;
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

function sanitizeDetailUrl(raw: unknown, webcamId: string): string {
  const fallback = `https://www.windy.com/webcams/${encodeURIComponent(webcamId)}`;
  if (typeof raw !== "string" || !raw.trim()) return fallback;
  try {
    const parsed = new URL(raw.trim());
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username &&
      !parsed.password
    ) {
      return parsed.toString();
    }
  } catch {
    // 非法 URL 一律回退官方详情地址
  }
  return fallback;
}

function normalizeAllowedImageMime(rawHeader: string): string | null {
  const mime = rawHeader.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!ALLOWED_IMAGE_MIMES.has(mime)) return null;
  return mime === "image/jpg" ? "image/jpeg" : mime;
}

const WEBCAM_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const COUNTRY_CODE_RE = /^[A-Z]{2}$/;
const CATEGORY_SLUG_RE = /^[a-z0-9_-]{1,32}$/;

export interface WorldWebcamDeps {
  loadCredentials: () => Promise<StoredCredentials>;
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
  /** 可注入随机源（0..1），便于离线测试确定性验证 */
  randomImpl?: () => number;
}

interface ParsedWebcam {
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

function formatLocationLine(cam: ParsedWebcam): string {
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

async function readResponseBytesWithLimit(res: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLength = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    void res.body?.cancel().catch(() => {});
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
      void res.body?.cancel().catch(() => {});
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
      void res.body?.cancel().catch(() => {});
      throw new ImageFetchError(`拉取实景图失败（HTTP ${res.status}）`, res.status);
    }
    const rawHeader = res.headers.get("content-type") ?? "";
    const rawContentType = normalizeAllowedImageMime(rawHeader);
    if (!rawContentType) {
      void res.body?.cancel().catch(() => {});
      const displayType = rawHeader.split(";")[0]?.trim().toLowerCase() || "unknown";
      throw new ImageFetchError(`远端返回非图片或不支持的图片 MIME（${displayType}），已拒绝读取`);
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

/**
 * 注册内置 Tier 3 看风景工具 `world_webcam`：
 * - 基于 Windy Webcams API v3 拉取全球公开实景定时抓拍（非直播视频）；
 * - 零外部依赖，受 SSRF URL 校验、image/* MIME 校验、5 MB 字节上限与 prepareImageForLlm 压缩保护；
 * - 按主模型视觉能力自动走直看或 digest 视觉转述路由，支持 shareable 落盘 MediaStore。
 */
export function registerWorldWebcamTool(registry: ToolRegistry, deps: WorldWebcamDeps): void {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const randomImpl = deps.randomImpl ?? Math.random;
  const nowMs = () => deps.clock?.now() ?? Date.now();
  const cache = new Map<string, CacheEntry>();

  const getCached = (url: string): ParsedWebcam[] | null => {
    const entry = cache.get(url);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs()) {
      cache.delete(url);
      return null;
    }
    return entry.items;
  };

  const setCached = (url: string, items: ParsedWebcam[]): void => {
    if (cacheTtlMs <= 0) return;
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(url, { expiresAt: nowMs() + cacheTtlMs, items });
  };

  const queryWindy = async (
    url: string,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<{ ok: true; items: ParsedWebcam[]; cached: boolean } | { ok: false; error: string }> => {
    const hit = getCached(url);
    if (hit) {
      return { ok: true, items: hit, cached: true };
    }

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: "GET",
        headers: {
          "x-windy-api-key": apiKey,
          accept: "application/json",
        },
        signal,
      });
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `连接 Windy Webcams API 失败：${redactSecrets(raw).text}` };
    }

    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        error: "Windy API Key 无效或权限不足（HTTP 401/403），请在设置中检查并更新 Windy API Key。",
      };
    }
    if (res.status === 429) {
      return {
        ok: false,
        error: "Windy Webcams API 请求频率已达上限（HTTP 429），请稍后再试。",
      };
    }
    if (res.status === 404) {
      return { ok: true, items: [], cached: false };
    }
    if (!res.ok) {
      return { ok: false, error: `Windy Webcams API 返回错误（HTTP ${res.status}）` };
    }

    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      return { ok: false, error: "Windy Webcams API 返回了无法解析的 JSON 响应" };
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

    setCached(url, items);
    return { ok: true, items, cached: false };
  };

  registry.register({
    name: "world_webcam",
    description:
      "查看全球 Windy 公开实景抓拍（非视频）。参数全可选：支持 country/category/near/webcamId；mode=view（默认，1–2 张）或 list（仅清单）；shareable=true 返回 media:<hash>。",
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
          description: "Windy 场景分类，例如 beach、mountain、city、harbor、forest、lake、landscape",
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
          description: "true 时存入媒体库并返回 [image:media:<hash>]（默认 false）",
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
      const rawWebcamId = typeof args.webcamId === "string" ? args.webcamId.trim() : "";
      const rawCountry = typeof args.country === "string" ? args.country.trim().toUpperCase() : "";
      const rawCategory = typeof args.category === "string" ? args.category.trim().toLowerCase() : "";

      if (rawWebcamId && !WEBCAM_ID_RE.test(rawWebcamId)) {
        return { ok: false, output: "webcamId 格式非法，仅支持字母、数字、下划线与连字符。" };
      }
      if (rawCountry && !COUNTRY_CODE_RE.test(rawCountry)) {
        return { ok: false, output: "country 须为两位 ISO 国家/地区代码（例如 JP、IS、CH）。" };
      }
      if (rawCategory && !CATEGORY_SLUG_RE.test(rawCategory)) {
        return { ok: false, output: "category 格式非法，请使用英文分类名（如 beach、mountain、city）。" };
      }

      let nearParam: { lat: number; lng: number; radiusKm: number } | null = null;
      if (args.near !== undefined && args.near !== null) {
        if (typeof args.near !== "object" || Array.isArray(args.near)) {
          return { ok: false, output: "near 必须为包含 lat 与 lng 的对象。" };
        }
        const n = args.near as Record<string, unknown>;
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
          return { ok: false, output: "near.lat 须在 -90..90 之间，near.lng 须在 -180..180 之间。" };
        }
        const rawRadius = typeof n.radiusKm === "number" && Number.isFinite(n.radiusKm) ? n.radiusKm : 50;
        const radiusKm = Math.max(1, Math.min(250, Math.round(rawRadius)));
        nearParam = { lat: n.lat, lng: n.lng, radiusKm };
      }

      const rawCount = typeof args.count === "number" && Number.isFinite(args.count) ? Math.floor(args.count) : undefined;
      const targetCount =
        mode === "list"
          ? Math.max(1, Math.min(10, rawCount ?? 5))
          : Math.max(1, Math.min(2, rawCount ?? 1));

      const loaded: Array<{
        cam: ParsedWebcam;
        mimeType: string;
        base64: string;
        mediaHash?: string;
      }> = [];
      const fetchErrors: string[] = [];

      const filterActive = (items: ParsedWebcam[]) =>
        items.filter(
          (cam) => cam.status === "active" && (mode === "list" || Boolean(cam.previewUrl)),
        );

      // 网络阶段（Windy 查询 + 预览图拉取）独立计时，避免挤压后续视觉摘要代理的超时预算
      const networkTimed = createTimedSignal(ctx.signal, timeoutMs);
      try {
        let sourceApiUrl = "";
        let activeItems: ParsedWebcam[] = [];

        if (rawWebcamId) {
          sourceApiUrl = `${WINDY_API_BASE}/${encodeURIComponent(rawWebcamId)}?include=images,location,categories,urls&lang=en`;
          const res = await queryWindy(sourceApiUrl, apiKey, networkTimed.signal);
          if (!res.ok) return { ok: false, output: res.error };
          activeItems = filterActive(res.items);
        } else {
          const buildListUrl = (offset: number): string => {
            const sp = new URLSearchParams({
              include: "images,location,categories,urls",
              lang: "en",
              limit: String(mode === "list" ? Math.max(targetCount, 10) : 12),
            });
            if (offset > 0) sp.set("offset", String(offset));
            if (rawCountry) sp.set("countries", rawCountry);
            if (rawCategory) sp.set("categories", rawCategory);
            if (nearParam) sp.set("nearby", `${nearParam.lat},${nearParam.lng},${nearParam.radiusKm}`);
            return `${WINDY_API_BASE}?${sp.toString()}`;
          };

          const isUnfilteredRandom = !rawCountry && !rawCategory && !nearParam;
          const initialOffset = isUnfilteredRandom ? Math.floor(randomImpl() * 500) : 0;
          sourceApiUrl = buildListUrl(initialOffset);
          const firstRes = await queryWindy(sourceApiUrl, apiKey, networkTimed.signal);
          if (!firstRes.ok) return { ok: false, output: firstRes.error };
          activeItems = filterActive(firstRes.items);
          // 随机偏移页可能全为离线或无预览图摄像头，此时回退 offset=0 避免误报空结果
          if (activeItems.length === 0 && initialOffset > 0) {
            sourceApiUrl = buildListUrl(0);
            const fallbackRes = await queryWindy(sourceApiUrl, apiKey, networkTimed.signal);
            if (!fallbackRes.ok) return { ok: false, output: fallbackRes.error };
            activeItems = filterActive(fallbackRes.items);
          }
        }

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
            const rawImg = await fetchSafePreviewImage(cam.previewUrl, {
              fetchImpl,
              urlGuard: deps.urlGuard,
              signal: networkTimed.signal,
            });
            const prepared = await prepareImageForLlm(rawImg.bytes, rawImg.mimeType);
            let mediaHash: string | undefined;
            if (shareable && deps.media) {
              const saved = await deps.media.save({
                bytes: prepared.bytes,
                mimeType: prepared.mimeType,
                origin: "creative",
                nowMs: nowMs(),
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
              // 预览图 token 可能已提前过期，立即清掉对应 API 缓存以便下次重试换取新链接
              if (sourceApiUrl) cache.delete(sourceApiUrl);
            }
            const msg = err instanceof Error ? err.message : String(err);
            fetchErrors.push(`${cam.title}（${cam.webcamId}）：${redactSecrets(msg).text}`);
          }
        }
      } finally {
        networkTimed.cleanup();
      }

      if (loaded.length === 0) {
        return {
          ok: false,
          output: `拉取实景抓拍图失败：${fetchErrors.join("；") || "无可用预览图"}`,
        };
      }

      const chatCaps =
        deps.getChatCapabilities?.() ?? synthesizeLegacyCapabilities({ supportsImage: true });
      const syncProxyCaps = deps.getSyncProxyCapabilities?.("image") ?? null;

      const directImages: NonNullable<ToolResult["images"]> = [];
      const itemBlocks: string[] = [];
      let directCount = 0;
      let digestCount = 0;
      let fallbackCount = 0;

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
                      {
                        images: req.images,
                        instruction: webcamPrompt,
                        maxChars: undefined,
                        signal: req.signal,
                      },
                      "foreground",
                    )
                : undefined,
            },
            promptsDir: deps.promptsDir,
            signal: ctx.signal,
          },
        );

        const metaLines = formatWebcamMetaLines(item.cam, {
          index: loaded.length > 1 ? i : undefined,
          mediaHash: item.mediaHash,
        });

        if (resolution.mode === "direct" && resolution.images && resolution.images.length > 0) {
          directCount += 1;
          const startIdx = directImages.length + 1;
          directImages.push(...resolution.images);
          const endIdx = directImages.length;
          const attachNote =
            loaded.length > 1
              ? startIdx === endIdx
                ? `  画面状态：已附第 ${startIdx} 张实景原图`
                : `  画面状态：已附第 ${startIdx}–${endIdx} 张实景原图`
              : "";
          itemBlocks.push(attachNote ? `${metaLines}\n${attachNote}` : metaLines);
        } else if (resolution.mode === "sync_digest" && resolution.digestText) {
          digestCount += 1;
          itemBlocks.push(
            `${metaLines}\n  画面描述（视觉摘要转述）：${resolution.digestText.trim()}`,
          );
        } else {
          fallbackCount += 1;
          const note =
            resolution.injectedText?.trim() ||
            "当前对话模型暂不支持直接看图，且未配置可用的视觉摘要代理模型，仅返回实景摄像头点位信息与 Windy 链接。";
          itemBlocks.push(`${metaLines}\n  画面状态：${note}`);
        }
      }

      const footerNote =
        fetchErrors.length > 0
          ? `\n\n（另有 ${fetchErrors.length} 处抓拍拉取失败：${fetchErrors.join("；")}）`
          : "";

      let header = "已透过 Windy 实景摄像头查看以下点位（定时抓拍）：";
      if (directCount === loaded.length) {
        header = "已透过 Windy 实景摄像头看到以下画面（定时抓拍）：";
      } else if (digestCount === loaded.length) {
        header = "已透过 Windy 实景摄像头抓取画面并由视觉摘要转述：";
      } else if (fallbackCount === loaded.length) {
        header = "已获取 Windy 实景摄像头点位信息（暂未能解析画面）：";
      }

      const output = `${header}\n\n${itemBlocks.join("\n\n")}${footerNote}`;
      return directImages.length > 0
        ? { ok: true, output, images: directImages }
        : { ok: true, output };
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
