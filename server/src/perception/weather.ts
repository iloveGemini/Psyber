import type { PerceptionWeatherConfig } from "../core/config.ts";
import { noopLogger, type RuntimeLogger } from "../core/logger.ts";
import type { TelemetryStore } from "../core/telemetry.ts";
import type {
  WeatherChangeKind,
  WeatherConditionGroup,
  WeatherSnapshot,
} from "./types.ts";

export interface ResolvedWeatherGeo {
  cityKey: string;
  label: string;
  latitude: number;
  longitude: number;
}

export function classifyWmoCode(code: number): {
  label: string;
  group: WeatherConditionGroup;
} {
  if (code === 0) return { label: "晴", group: "clear" };
  if (code === 1) return { label: "晴间多云", group: "clear" };
  if (code === 2) return { label: "多云", group: "cloudy" };
  if (code === 3) return { label: "阴", group: "cloudy" };
  if (code === 45 || code === 48) return { label: "雾", group: "fog" };
  if (code >= 51 && code <= 57) return { label: "毛毛雨", group: "rain" };
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) {
    return { label: code >= 65 || code === 82 ? "大雨" : "雨", group: "rain" };
  }
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) {
    return { label: "雪", group: "snow" };
  }
  if (code >= 95 && code <= 99) return { label: "雷暴", group: "storm" };
  return { label: "多云", group: "cloudy" };
}

export const WEATHER_CHANGE_LABELS: Record<WeatherChangeKind, string> = {
  rain: "开始下雨",
  snow: "开始下雪",
  storm: "出现雷暴",
  temp_drop: "明显降温",
  temp_rise: "明显升温",
  wind: "大风",
  extreme: "极端气温",
  clear: "雨雪转晴",
  aqi_bad: "空气质量明显转差",
};

/**
 * 对比前后两次天气快照，只提取有生活意义的显著变化边沿（平静天气返回空数组，绝不刷屏）。
 */
export function detectWeatherChanges(
  prev: WeatherSnapshot | null,
  next: WeatherSnapshot,
  tempSwingThresholdC = 6,
): WeatherChangeKind[] {
  const changes: WeatherChangeKind[] = [];
  const add = (k: WeatherChangeKind) => {
    if (!changes.includes(k)) changes.push(k);
  };

  if (prev) {
    const prevWet = prev.conditionGroup === "rain" || prev.conditionGroup === "snow" || prev.conditionGroup === "storm";
    if (next.conditionGroup === "storm" && prev.conditionGroup !== "storm") {
      add("storm");
    } else if (next.conditionGroup === "rain" && prev.conditionGroup !== "rain" && prev.conditionGroup !== "storm") {
      add("rain");
    } else if (next.conditionGroup === "snow" && prev.conditionGroup !== "snow") {
      add("snow");
    } else if (prevWet && (next.conditionGroup === "clear" || next.conditionGroup === "cloudy")) {
      add("clear");
    }

    if (next.windSpeedKmh >= 40 && prev.windSpeedKmh < 35) {
      add("wind");
    }
    const prevExtreme = prev.temperatureC >= 37 || prev.temperatureC <= -5;
    const nextExtreme = next.temperatureC >= 37 || next.temperatureC <= -5;
    if (nextExtreme && !prevExtreme) {
      add("extreme");
    }

    const prevDelta = prev.tempDelta24hC ?? 0;
    const nextDelta = next.tempDelta24hC ?? 0;
    if (nextDelta <= -tempSwingThresholdC && prevDelta > -tempSwingThresholdC) {
      add("temp_drop");
    } else if (nextDelta >= tempSwingThresholdC && prevDelta < tempSwingThresholdC) {
      add("temp_rise");
    }

    // 空气质量显著恶化边沿（如雾霾/沙尘暴），带迟滞防反复抖动
    if (
      typeof next.usAqi === "number" &&
      next.usAqi >= 150 &&
      (typeof prev.usAqi !== "number" || prev.usAqi < 130)
    ) {
      add("aqi_bad");
    }
  }

  return changes;
}

function buildGeocodeCandidates(rawCity: string): string[] {
  const q = rawCity.trim();
  if (!q) return [];
  const out: string[] = [];
  const push = (s: string) => {
    const t = s.trim();
    if (t && !out.includes(t) && out.length < 4) out.push(t);
  };
  // 双语/别名分隔（如 "Chongqing / 重庆"）优先拆词；逗号层级写法（如 "Portland, OR"）先查完整串再回退拆词，避免丢失限定词
  if (/[\/|｜]/.test(q)) {
    for (const part of q.split(/[\/|｜]/)) {
      push(part);
    }
    push(q);
  } else if (/[,，]/.test(q)) {
    push(q);
    for (const part of q.split(/[,，]/)) {
      push(part);
    }
  } else {
    push(q);
  }
  return out;
}

export async function geocodeWeatherCity(
  city: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ResolvedWeatherGeo | null> {
  const q = city.trim();
  if (!q) return null;
  const candidates = buildGeocodeCandidates(q);
  for (const cand of candidates) {
    const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(cand)}&count=1&language=zh&format=json`;
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) continue;
    const data = (await res.json()) as {
      results?: Array<{ name?: string; latitude?: number; longitude?: number }>;
    };
    const first = data.results?.[0];
    if (
      !first ||
      typeof first.latitude !== "number" ||
      typeof first.longitude !== "number"
    ) {
      continue;
    }
    return {
      cityKey: q.toLowerCase(),
      label: first.name?.trim() || cand,
      latitude: Math.round(first.latitude * 100) / 100,
      longitude: Math.round(first.longitude * 100) / 100,
    };
  }
  return null;
}

function extractHhMm(isoLike: unknown): string | null {
  if (typeof isoLike !== "string") return null;
  const m = /T(\d{2}:\d{2})/.exec(isoLike);
  return m ? m[1]! : null;
}

async function fetchOpenMeteoUsAqi(
  lat: number,
  lon: number,
  fetchFn: typeof fetch,
): Promise<number | null> {
  try {
    const aqiUrl =
      `https://air-quality-api.open-meteo.com/v1/air-quality` +
      `?latitude=${encodeURIComponent(String(lat))}` +
      `&longitude=${encodeURIComponent(String(lon))}` +
      `&current=us_aqi`;
    const res = await fetchFn(aqiUrl, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return null;
    const data = (await res.json()) as { current?: { us_aqi?: number } };
    const aqi = data.current?.us_aqi;
    return typeof aqi === "number" && Number.isFinite(aqi) && aqi >= 0 ? Math.round(aqi) : null;
  } catch {
    return null;
  }
}

export async function fetchOpenMeteoWeather(opts: {
  cfg: PerceptionWeatherConfig;
  cachedGeo: ResolvedWeatherGeo | null;
  onGeoResolved?: (geo: ResolvedWeatherGeo) => void;
  nowMs: number;
  fetchImpl?: typeof fetch;
  /** 是否顺带拉取空气质量 US AQI（默认 true，失败静默降级） */
  fetchAqi?: boolean;
  logger?: RuntimeLogger;
  telemetry?: TelemetryStore;
}): Promise<WeatherSnapshot | null> {
  const fetchFn = opts.fetchImpl ?? fetch;
  let lat = opts.cfg.latitude;
  let lon = opts.cfg.longitude;
  let label = opts.cfg.city?.trim() || "当地";

  if (lat === undefined || lon === undefined) {
    const city = opts.cfg.city?.trim();
    if (!city) return null;
    if (opts.cachedGeo && opts.cachedGeo.cityKey === city.toLowerCase()) {
      lat = opts.cachedGeo.latitude;
      lon = opts.cachedGeo.longitude;
      label = opts.cachedGeo.label;
    } else {
      const resolved = await geocodeWeatherCity(city, fetchFn);
      if (!resolved) return null;
      lat = resolved.latitude;
      lon = resolved.longitude;
      label = resolved.label;
      opts.onGeoResolved?.(resolved);
    }
  }

  const url =
    `https://api.open-meteo.com/v1/forecast` +
    `?latitude=${encodeURIComponent(String(lat))}` +
    `&longitude=${encodeURIComponent(String(lon))}` +
    `&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,precipitation` +
    `&hourly=temperature_2m&daily=sunrise,sunset&past_days=1&forecast_days=1&timezone=auto`;

  const fetchForecastWithRetry = async (): Promise<Response> => {
    const logger = opts.logger ?? noopLogger;
    let retryDelayMs = 150;
    try {
      const r = await fetchFn(url, { signal: AbortSignal.timeout(8_000) });
      if (r.ok || (r.status < 500 && r.status !== 429)) return r;
      if (r.status === 429) {
        retryDelayMs = 300;
        logger.warn("perception", "upstream.rate_limited", "天气上游 Open-Meteo 触发限流（429），即将重试", {
          code: "HTTP_429",
          meta: { upstream: "weather", httpStatus: 429 },
        });
        opts.telemetry?.recordRuntimeEvent({
          category: "upstream",
          name: "weather",
          status: "rate_limited",
          code: "HTTP_429",
          metrics: { httpStatus: 429, retryCount: 1 },
        });
      }
      await r.body?.cancel().catch(() => {});
    } catch {
      // 偶发 socket 关闭/超时时短暂退避重试一次
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    try {
      const r2 = await fetchFn(url, { signal: AbortSignal.timeout(8_000) });
      if (!r2.ok) {
        const is429 = r2.status === 429;
        logger.warn(
          "perception",
          is429 ? "upstream.rate_limited" : "upstream.error",
          is429 ? "天气上游 Open-Meteo 重试后仍限流" : `天气上游 Open-Meteo 返回 HTTP ${r2.status}`,
          { code: `HTTP_${r2.status}`, meta: { upstream: "weather", httpStatus: r2.status } },
        );
        opts.telemetry?.recordRuntimeEvent({
          category: "upstream",
          name: "weather",
          status: is429 ? "rate_limited" : "failed",
          code: `HTTP_${r2.status}`,
          metrics: { httpStatus: r2.status, retryCount: 1 },
        });
      }
      return r2;
    } catch (err) {
      logger.warn("perception", "upstream.error", "天气上游 Open-Meteo 请求失败", {
        code: err instanceof Error ? err.name : "NETWORK_ERROR",
        meta: { upstream: "weather" },
      });
      opts.telemetry?.recordRuntimeEvent({
        category: "upstream",
        name: "weather",
        status: "failed",
        code: err instanceof Error ? err.name : "NETWORK_ERROR",
        metrics: { retryCount: 1 },
      });
      throw err;
    }
  };

  const [res, usAqi] = await Promise.all([
    fetchForecastWithRetry(),
    opts.fetchAqi === false ? Promise.resolve(null) : fetchOpenMeteoUsAqi(lat, lon, fetchFn),
  ]);
  if (!res.ok) return null;
  const data = (await res.json()) as {
    current?: {
      time?: string;
      temperature_2m?: number;
      apparent_temperature?: number;
      weather_code?: number;
      wind_speed_10m?: number;
      precipitation?: number;
    };
    hourly?: {
      time?: string[];
      temperature_2m?: number[];
    };
    daily?: {
      time?: string[];
      sunrise?: string[];
      sunset?: string[];
    };
  };
  const cur = data.current;
  if (!cur || typeof cur.temperature_2m !== "number") return null;

  const weatherCode = typeof cur.weather_code === "number" ? cur.weather_code : 0;
  const { label: conditionLabel, group: conditionGroup } = classifyWmoCode(weatherCode);

  // 计算约 24 小时前的同小时温差（用于剧烈降温/升温检测）
  let tempDelta24hC: number | null = null;
  const times = data.hourly?.time;
  const temps = data.hourly?.temperature_2m;
  if (Array.isArray(times) && Array.isArray(temps) && times.length === temps.length && cur.time) {
    const curHourPrefix = cur.time.slice(0, 13); // YYYY-MM-DDTHH
    const idx = times.findIndex((t) => typeof t === "string" && t.startsWith(curHourPrefix));
    if (idx >= 24 && typeof temps[idx - 24] === "number" && Number.isFinite(temps[idx - 24])) {
      tempDelta24hC = Math.round((cur.temperature_2m - temps[idx - 24]!) * 10) / 10;
    }
  }

  // 当日日出/日落（past_days=1 时 daily 通常包含昨天与今天，优先匹配 cur.time 日期前缀）
  let sunrise: string | null = null;
  let sunset: string | null = null;
  if (Array.isArray(data.daily?.sunrise) || Array.isArray(data.daily?.sunset)) {
    const curDayPrefix = cur.time?.slice(0, 10) ?? "";
    const dTimes = data.daily?.time;
    const dayIdx =
      curDayPrefix && Array.isArray(dTimes)
        ? dTimes.findIndex((t) => typeof t === "string" && t.startsWith(curDayPrefix))
        : -1;
    const pickIdx = dayIdx >= 0 ? dayIdx : Math.max(0, (data.daily?.sunset?.length ?? 1) - 1);
    sunrise = extractHhMm(data.daily?.sunrise?.[pickIdx]);
    sunset = extractHhMm(data.daily?.sunset?.[pickIdx]);
  }

  return {
    locationLabel: label,
    temperatureC: Math.round(cur.temperature_2m * 10) / 10,
    apparentTempC:
      typeof cur.apparent_temperature === "number"
        ? Math.round(cur.apparent_temperature * 10) / 10
        : Math.round(cur.temperature_2m * 10) / 10,
    weatherCode,
    conditionLabel,
    conditionGroup,
    windSpeedKmh: typeof cur.wind_speed_10m === "number" ? Math.round(cur.wind_speed_10m) : 0,
    precipitationMm:
      typeof cur.precipitation === "number" ? Math.round(cur.precipitation * 10) / 10 : 0,
    tempDelta24hC,
    ...(usAqi !== null ? { usAqi } : {}),
    ...(sunrise ? { sunrise } : {}),
    ...(sunset ? { sunset } : {}),
    lastChanges: [],
    updatedAt: opts.nowMs,
  };
}
