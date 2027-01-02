import fs from "node:fs/promises";
import path from "node:path";
import type { Database } from "bun:sqlite";
import type { Clock } from "../core/clock.ts";
import { localDateTime, localDay } from "../core/clock.ts";
import {
  mergePerceptionConfig,
  type PerceptionConfig,
  type PsyberConfig,
} from "../core/config.ts";
import {
  TRANSIENT_PLACE_VALUES,
  normalizePhoneFocus as normalizePhoneFocusAlias,
  normalizeSemanticPlace as normalizeSemanticPlaceAlias,
} from "../core/perception_aliases.ts";
import { ulid } from "../core/ulid.ts";
import {
  areTimeZonesEquivalent,
  isValidIanaTimeZone,
  loadCalendarOverridesSync,
  resolveAmbientDayStatus,
  resolveAmbientTomorrowPreview,
} from "./ambient.ts";
import {
  DESK_CATEGORY_LABELS,
  classifyDeskApp,
  isPsyberSelfApp,
  isSystemIgnoredDeskApp,
  lookupCustomDeskCategory,
  sampleMacDesk,
} from "./desk_mac.ts";
import {
  CURSOR_HABIT_CLEARED_AT,
  CURSOR_HABIT_PROFILE,
  CURSOR_HABIT_STATE,
  EMPTY_HABIT_TRIGGER_STATE,
  computeHabitProfile,
  evaluateHabitDeviation,
  evaluateHabitRelativeSignals,
  loadCachedHabitProfile,
  loadHabitClearedAt,
  loadHabitTriggerState,
  toLogicalDayAndMin,
  type HabitTriggerState,
} from "./habit_profile.ts";
import {
  PerceptionError,
  type AmbientSnapshot,
  type CalendarBusySnapshot,
  type CalendarBusyWindow,
  type DeskAppCategory,
  type DeskSample,
  type DeskSnapshot,
  type HabitProfileSummary,
  type MusicSnapshot,
  type PerceptionDomain,
  type PerceptionLedgerEntry,
  type PerceptionLedgerScope,
  type PerceptionLedgerView,
  type PerceptionSignalEvent,
  type PerceptionSnapshot,
  type PhoneSnapshot,
  type PlaceSnapshot,
  type PresenceActivity,
  type PresenceSnapshot,
  type RoutineSnapshot,
  type UnclassifiedDeskApp,
  type WeatherSnapshot,
} from "./types.ts";
import {
  WEATHER_CHANGE_LABELS,
  detectWeatherChanges,
  fetchOpenMeteoWeather,
  type ResolvedWeatherGeo,
} from "./weather.ts";

const CURSOR_STATE = "perception:state";
const CURSOR_WEATHER_GEO = "perception:weather_geo";
const CURSOR_UNCLASSIFIED_DESK_APPS = "perception:unclassified_desk_apps";
const UNCLASSIFIED_MIN_HITS = 2;
const UNCLASSIFIED_MAX_ITEMS = 20;
const UNCLASSIFIED_TRACK_CAP = 40;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const DESK_STALE_MS = 15 * 60_000;
const PLACE_STALE_MS = 48 * 3600_000;
const PHONE_STALE_MS = 10 * 3600_000;
const PHONE_WOKE_UP_CLEAR_MIN_AGE_MS = 2 * 3600_000;
const WEATHER_STALE_MS = 6 * 3600_000;
const MUSIC_PLAYING_STALE_MS = 2 * 3600_000;
const MUSIC_STOPPED_AFTERGLOW_MS = 15 * 60_000;
const ROUTINE_WOKE_STALE_MS = 6 * 3600_000;
const ROUTINE_BEDTIME_STALE_MS = 3 * 3600_000;
const ROUTINE_BATTERY_STALE_MS = 2 * 3600_000;
const ROUTINE_SLEEP_STALE_MS = 14 * 3600_000;
const ROUTINE_DEDUP_MS = 10 * 60_000;
const PRESENCE_STALE_MS = 30 * 60_000;
const CALENDAR_STALE_MS = 24 * 3600_000;
const CALENDAR_MAX_SINGLE_BUSY_MS = 24 * 3600_000;
const CALENDAR_AFTERGLOW_MS = 30 * 60_000;
const CALENDAR_UPCOMING_MS = 30 * 60_000;
const TIMEZONE_NOTICE_STALE_MS = 48 * 3600_000;

const FORBIDDEN_GPS_KEYS = new Set([
  "lat",
  "lon",
  "lng",
  "latitude",
  "longitude",
  "coords",
  "coordinates",
  "gps",
]);

const FORBIDDEN_CALENDAR_KEYS = new Set([
  "title",
  "summary",
  "description",
  "location",
  "attendees",
  "notes",
  "organizer",
  "subject",
  "body",
  "content",
]);

const PLATFORM_LABELS: Record<string, string> = {
  ios: "手机",
  android: "手机",
  macos: "Mac",
  windows: "电脑",
  web: "网页",
};

const VALID_DESK_CATEGORIES = new Set<DeskAppCategory>([
  "coding",
  "meeting",
  "browser",
  "media",
  "chat",
  "writing",
  "other",
]);

const VALID_PRESENCE_ACTIVITIES = new Set<PresenceActivity>([
  "reading",
  "listening",
  "writing",
]);

export interface PerceptionCursorStorage {
  getCursor(key: string): string | null;
  setCursor(key: string, value: string): void;
}

export interface PerceptionHubDeps {
  db: Database;
  dataDir: string;
  clock: Clock;
  cursors: PerceptionCursorStorage;
  getConfig: () => PsyberConfig;
  deskSampler?: () => Promise<DeskSample | null>;
  fetchImpl?: typeof fetch;
  onSignals?: (signals: PerceptionSignalEvent[]) => Promise<void> | void;
  /** 当开启 perception.ambient.autoSyncTimezone 且客户端上报新 IANA 时区时触发 */
  onTimezoneChanged?: (newTimeZone: string) => Promise<void> | void;
  /** 可选结构化运行日志器（缺省 No-op） */
  logger?: import("../core/logger.ts").RuntimeLogger;
  /** 可选派生统计存储（记录 weather 等上游异常与限流） */
  telemetry?: import("../core/telemetry.ts").TelemetryStore;
}

function normalizeSemanticPlace(raw: string, customLabel?: string): { value: string; label: string } {
  const res = normalizeSemanticPlaceAlias(raw, customLabel);
  if (!res) {
    throw new PerceptionError("INVALID_VALUE", "place 上报缺少地点 value（如 home / work / out）");
  }
  return res;
}

function normalizePhoneFocus(raw: string, customLabel?: string): { value: string; label: string } {
  const res = normalizePhoneFocusAlias(raw, customLabel);
  if (!res) {
    throw new PerceptionError("INVALID_VALUE", "phone 上报缺少专注态 value（如 work / driving / off）");
  }
  return res;
}

function pickDominantCategory(
  counts: Partial<Record<DeskAppCategory, number>>,
  fallback: DeskAppCategory,
): DeskAppCategory {
  let best: DeskAppCategory = fallback;
  let bestCount = -1;
  for (const [k, v] of Object.entries(counts)) {
    if (typeof v === "number" && v > bestCount) {
      bestCount = v;
      best = k as DeskAppCategory;
    }
  }
  return best;
}

function formatDurationMinutes(min: number): string {
  const rounded = Math.max(0, Math.round(min));
  if (rounded < 60) return `${rounded} 分钟`;
  const h = Math.floor(rounded / 60);
  const rem = rounded % 60;
  return rem >= 10 ? `${h} 小时 ${rem} 分钟` : `${h} 小时`;
}

function emptySnapshot(): PerceptionSnapshot {
  return {
    desk: null,
    place: null,
    phone: null,
    weather: null,
    music: null,
    routine: null,
    ambient: null,
    presence: null,
    calendarBusy: null,
  };
}

function normalizeCalendarWindows(
  rawWindows: unknown[],
  nowMs: number,
): CalendarBusyWindow[] {
  const valid: CalendarBusyWindow[] = [];
  for (const item of rawWindows.slice(0, 80)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new PerceptionError("INVALID_WINDOWS", "calendar_busy.windows 元素必须为对象 { startMs, endMs }");
    }
    const obj = item as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      if (FORBIDDEN_CALENDAR_KEYS.has(k.toLowerCase())) {
        throw new PerceptionError(
          "CALENDAR_DETAIL_NOT_ALLOWED",
          "日程感知仅接受脱敏后的起止时间戳（startMs/endMs），严禁上报标题、地点或参会人等明细字段",
          400,
        );
      }
    }
    const startMs = typeof obj.startMs === "number" ? obj.startMs : Number.NaN;
    const endMs = typeof obj.endMs === "number" ? obj.endMs : Number.NaN;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      throw new PerceptionError("INVALID_WINDOWS", "calendar_busy.windows 须包含合法的 startMs < endMs");
    }
    // 丢弃已过去超过 2 小时的旧段，保留近期与未来 48 小时内区间
    if (endMs < nowMs - 2 * 3600_000 || startMs > nowMs + 48 * 3600_000) continue;
    valid.push({ startMs: Math.floor(startMs), endMs: Math.floor(endMs) });
  }
  valid.sort((a, b) => a.startMs - b.startMs);
  const merged: CalendarBusyWindow[] = [];
  for (const w of valid) {
    const last = merged[merged.length - 1];
    if (last && w.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, w.endMs);
    } else if (merged.length < 50) {
      merged.push({ ...w });
    }
  }
  return merged;
}

/**
 * 伴生余光感知中心（仅依赖 core/ 与 SQLite 独立表 perception_events）：
 * - 严格遵守用户 perception 采集上限开关（未开不采不存）；
 * - 桌面端支持客户端优先上报 + 同机自动抑制本机双采；
 * - 只产客观状态快照与变化边沿，绝不内置管家式自动提醒规则；
 * - 全量边沿与触发器判定写入 <dataDir>/logs/perception.jsonl 供离线调试；
 * - 账本独立存 perception_events，支持按域一键彻底擦除。
 */
const HABIT_PROFILE_CACHE_TTL_MS = 6 * 3600_000;
/** 工作/其他段与影音段（media）互相连续切换超过该时长后才切分连续活跃计数 */
const DESK_MEDIA_SPLIT_MS = 3 * 60_000;

export class PerceptionHub {
  private snapshot: PerceptionSnapshot;
  private cachedWeatherGeo: ResolvedWeatherGeo | null = null;
  private unclassifiedDeskApps: Map<string, UnclassifiedDeskApp>;
  private cachedHabitProfile: HabitProfileSummary | null = null;
  private habitState: HabitTriggerState;
  private habitClearedAtMs: number | null;
  private deskTimer: ReturnType<typeof setInterval> | null = null;
  private weatherTimer: ReturnType<typeof setInterval> | null = null;
  private calendarTimer: ReturnType<typeof setInterval> | null = null;
  private habitTimer: ReturnType<typeof setInterval> | null = null;
  private deskInFlight = false;
  private weatherInFlight = false;
  private stopped = false;

  constructor(private readonly deps: PerceptionHubDeps) {
    this.snapshot = this.loadSnapshotFromCursor();
    this.cachedWeatherGeo = this.loadGeoFromCursor();
    this.unclassifiedDeskApps = this.loadUnclassifiedFromCursor();
    this.cachedHabitProfile = loadCachedHabitProfile(this.deps.cursors.getCursor(CURSOR_HABIT_PROFILE));
    this.habitState = loadHabitTriggerState(this.deps.cursors.getCursor(CURSOR_HABIT_STATE));
    this.habitClearedAtMs = loadHabitClearedAt(this.deps.cursors.getCursor(CURSOR_HABIT_CLEARED_AT));
  }

  getConfig(): PerceptionConfig {
    return mergePerceptionConfig(this.deps.getConfig().perception);
  }

  getEnabledSources(): PerceptionDomain[] {
    const cfg = this.getConfig();
    if (!cfg.enabled) return [];
    const out: PerceptionDomain[] = [];
    if (cfg.desk.enabled) out.push("desk");
    if (cfg.place.enabled) out.push("place");
    if (cfg.phone.enabled) out.push("phone");
    if (cfg.weather.enabled) out.push("weather");
    if (cfg.music.enabled) out.push("music");
    if (cfg.routine.enabled) out.push("routine");
    if (cfg.ambient.enabled) out.push("ambient");
    if (cfg.presence.enabled) out.push("presence");
    if (cfg.calendarBusy.enabled) out.push("calendar_busy");
    if (cfg.habit.enabled) out.push("habit");
    return out;
  }

  getSnapshot(): PerceptionSnapshot {
    return {
      desk: this.snapshot.desk ? { ...this.snapshot.desk } : null,
      place: this.snapshot.place ? { ...this.snapshot.place } : null,
      phone: this.snapshot.phone ? { ...this.snapshot.phone } : null,
      weather: this.snapshot.weather ? { ...this.snapshot.weather } : null,
      music: this.snapshot.music ? { ...this.snapshot.music } : null,
      routine: this.snapshot.routine
        ? {
            ...this.snapshot.routine,
            sleepSummary: this.snapshot.routine.sleepSummary
              ? { ...this.snapshot.routine.sleepSummary }
              : null,
          }
        : null,
      ambient: this.snapshot.ambient ? { ...this.snapshot.ambient } : null,
      presence: this.snapshot.presence ? { ...this.snapshot.presence } : null,
      calendarBusy: this.snapshot.calendarBusy
        ? {
            ...this.snapshot.calendarBusy,
            windows: this.snapshot.calendarBusy.windows.map((w) => ({ ...w })),
          }
        : null,
    };
  }

  private loadSnapshotFromCursor(): PerceptionSnapshot {
    const raw = this.deps.cursors.getCursor(CURSOR_STATE);
    if (!raw) return emptySnapshot();
    try {
      const parsed = JSON.parse(raw) as Partial<PerceptionSnapshot>;
      return {
        desk: parsed.desk ?? null,
        place: parsed.place ?? null,
        phone: parsed.phone ?? null,
        weather: parsed.weather ?? null,
        music: parsed.music ?? null,
        routine: parsed.routine ?? null,
        ambient: parsed.ambient ?? null,
        presence: parsed.presence ?? null,
        calendarBusy: parsed.calendarBusy ?? null,
      };
    } catch {
      return emptySnapshot();
    }
  }

  private persistSnapshot(): void {
    this.deps.cursors.setCursor(CURSOR_STATE, JSON.stringify(this.snapshot));
  }

  private loadUnclassifiedFromCursor(): Map<string, UnclassifiedDeskApp> {
    const map = new Map<string, UnclassifiedDeskApp>();
    const raw = this.deps.cursors.getCursor(CURSOR_UNCLASSIFIED_DESK_APPS);
    if (!raw) return map;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return map;
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Partial<UnclassifiedDeskApp>;
        const appName = typeof rec.appName === "string" ? rec.appName.trim().slice(0, 64) : "";
        const count = typeof rec.count === "number" && Number.isFinite(rec.count) ? Math.max(1, Math.floor(rec.count)) : 0;
        const lastSeenAt = typeof rec.lastSeenAt === "number" && Number.isFinite(rec.lastSeenAt) ? rec.lastSeenAt : 0;
        if (!appName || count <= 0) continue;
        map.set(appName.toLowerCase(), { appName, count, lastSeenAt });
      }
    } catch {
      return map;
    }
    return map;
  }

  private persistUnclassified(): void {
    const list = Array.from(this.unclassifiedDeskApps.values());
    this.deps.cursors.setCursor(CURSOR_UNCLASSIFIED_DESK_APPS, JSON.stringify(list));
  }

  private recordUnclassifiedDeskApp(appName: string, nowMs: number): void {
    const key = appName.trim().toLowerCase();
    if (!key) return;
    const existing = this.unclassifiedDeskApps.get(key);
    if (existing) {
      existing.appName = appName.trim().slice(0, 64);
      existing.count += 1;
      existing.lastSeenAt = nowMs;
    } else {
      this.unclassifiedDeskApps.set(key, {
        appName: appName.trim().slice(0, 64),
        count: 1,
        lastSeenAt: nowMs,
      });
      if (this.unclassifiedDeskApps.size > UNCLASSIFIED_TRACK_CAP) {
        let oldestKey: string | null = null;
        let oldestTs = Infinity;
        for (const [k, v] of this.unclassifiedDeskApps.entries()) {
          if (v.lastSeenAt < oldestTs) {
            oldestTs = v.lastSeenAt;
            oldestKey = k;
          }
        }
        if (oldestKey) this.unclassifiedDeskApps.delete(oldestKey);
      }
    }
    this.persistUnclassified();
  }

  private loadGeoFromCursor(): ResolvedWeatherGeo | null {
    const raw = this.deps.cursors.getCursor(CURSOR_WEATHER_GEO);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as ResolvedWeatherGeo;
      if (
        typeof parsed.cityKey === "string" &&
        typeof parsed.latitude === "number" &&
        typeof parsed.longitude === "number"
      ) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  private persistGeo(geo: ResolvedWeatherGeo): void {
    this.cachedWeatherGeo = geo;
    this.deps.cursors.setCursor(CURSOR_WEATHER_GEO, JSON.stringify(geo));
  }

  private recordLedgerEvent(sig: PerceptionSignalEvent): void {
    if (sig.ephemeral) return;
    const payload: Record<string, unknown> = {
      ...(sig.value !== undefined ? { value: sig.value } : {}),
      ...(sig.previousValue !== undefined ? { previousValue: sig.previousValue } : {}),
      ...(sig.minutes !== undefined ? { minutes: sig.minutes } : {}),
      ...(sig.fromBusyMin !== undefined ? { fromBusyMin: sig.fromBusyMin } : {}),
      ...(sig.category !== undefined ? { category: sig.category } : {}),
      ...(sig.dominantCategory !== undefined ? { dominantCategory: sig.dominantCategory } : {}),
      ...(sig.weatherKinds !== undefined ? { weatherKinds: sig.weatherKinds } : {}),
    };
    this.deps.db
      .query(
        `INSERT INTO perception_events (id, domain, event_type, summary, payload, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(sig.id, sig.domain, sig.eventType, sig.summary, JSON.stringify(payload), sig.source, sig.at);
  }

  async appendDebugLog(entry: Record<string, unknown>): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.logEnabled) return;
    try {
      const logsDir = path.join(this.deps.dataDir, "logs");
      await fs.mkdir(logsDir, { recursive: true });
      const logPath = path.join(logsDir, "perception.jsonl");
      try {
        const st = await fs.stat(logPath);
        if (st.size >= MAX_LOG_BYTES) {
          await fs.rename(logPath, `${logPath}.1`).catch(() => {});
        }
      } catch {
        // 文件尚未创建
      }
      const nowMs = this.deps.clock.now();
      const tz = this.deps.getConfig().timezone;
      const line = JSON.stringify({
        ts: nowMs,
        localTime: localDateTime(nowMs, tz),
        ...entry,
      });
      await fs.appendFile(logPath, line + "\n", "utf8");
    } catch {
      // 日志写失败绝不阻塞主逻辑
    }
  }

  /** 启动或按最新 config.json 热重载轮询定时器 */
  reconfigureTimers(opts?: { enableTimers?: boolean }): void {
    this.stopTimers();
    if (this.stopped || opts?.enableTimers === false) return;
    const cfg = this.getConfig();
    if (!cfg.enabled) return;

    if (cfg.desk.enabled && cfg.desk.localFallback) {
      const intervalMs = Math.max(15_000, cfg.desk.pollIntervalSec * 1000);
      this.deskTimer = setInterval(() => {
        void this.pollDesk().catch(() => {});
      }, intervalMs);
      this.deskTimer.unref?.();
    }

    if (cfg.weather.enabled && (cfg.weather.city || (cfg.weather.latitude !== undefined && cfg.weather.longitude !== undefined))) {
      const intervalMs = Math.max(15 * 60_000, cfg.weather.pollIntervalMin * 60_000);
      this.weatherTimer = setInterval(() => {
        void this.pollWeather().catch(() => {});
      }, intervalMs);
      this.weatherTimer.unref?.();
      // 启动时若无近期天气快照则异步拉一次（不阻塞启动）
      if (!this.snapshot.weather || this.deps.clock.now() - this.snapshot.weather.updatedAt >= intervalMs) {
        void this.pollWeather().catch(() => {});
      }
    }

    if (cfg.calendarBusy.enabled) {
      this.calendarTimer = setInterval(() => {
        void this.tickCalendarBusy().catch(() => {});
      }, 60_000);
      this.calendarTimer.unref?.();
    }

    if (cfg.habit.enabled) {
      this.habitTimer = setInterval(() => {
        void this.tickHabit().catch(() => {});
      }, 5 * 60_000);
      this.habitTimer.unref?.();
    }
  }

  stopTimers(): void {
    if (this.deskTimer !== null) {
      clearInterval(this.deskTimer);
      this.deskTimer = null;
    }
    if (this.weatherTimer !== null) {
      clearInterval(this.weatherTimer);
      this.weatherTimer = null;
    }
    if (this.calendarTimer !== null) {
      clearInterval(this.calendarTimer);
      this.calendarTimer = null;
    }
    if (this.habitTimer !== null) {
      clearInterval(this.habitTimer);
      this.habitTimer = null;
    }
  }

  stop(): void {
    this.stopped = true;
    this.stopTimers();
  }

  /**
   * 轮询一次本机桌面状态并处理边沿事件：
   * - 若关闭 desk.localFallback 则跳过；
   * - 同机防重仲裁：若最近收到来自桌面客户端的上报，则自动跳过服务端本机采样，避免双采打架。
   */
  async pollDesk(): Promise<PerceptionSignalEvent[]> {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.desk.enabled || !cfg.desk.localFallback || this.deskInFlight) return [];
    const nowMs = this.deps.clock.now();
    const curDesk = this.snapshot.desk;
    const clientGraceMs = Math.max(180_000, cfg.desk.pollIntervalSec * 3_000);
    if (
      curDesk?.source &&
      curDesk.source.startsWith("client") &&
      nowMs - curDesk.updatedAt <= clientGraceMs
    ) {
      return [];
    }
    this.deskInFlight = true;
    try {
      const sampler = this.deps.deskSampler ?? sampleMacDesk;
      const sample = await sampler();
      if (!sample) return [];
      return await this.ingestDeskSample(sample);
    } finally {
      this.deskInFlight = false;
    }
  }

  /** 处理一次桌面采样（来自本机采集器或客户端上报） */
  async ingestDeskSample(sample: DeskSample): Promise<PerceptionSignalEvent[]> {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.desk.enabled) {
      throw new PerceptionError("SOURCE_DISABLED", "桌面感知（desk）未开启", 403);
    }
    const nowMs = this.deps.clock.now();
    const idleSec = Math.max(0, Math.floor(Number.isFinite(sample.idleSec) ? sample.idleSec : 0));
    const idleMin = Math.floor(idleSec / 60);
    const nextState: DeskSnapshot["state"] = sample.locked
      ? "locked"
      : idleSec >= cfg.desk.idleThresholdMin * 60
        ? "idle"
        : "active";
    const appName = sample.locked ? null : sample.appName?.trim() || null;
    const customCategories = cfg.desk.appCategories;
    const customHit = appName ? lookupCustomDeskCategory(appName, customCategories) : null;
    // 优先命中用户自定义分类；否则当客户端未分类或落入 other 时，用服务端最新内置规则重算
    const serverClassified = appName ? classifyDeskApp(appName, customCategories) : "other";
    const category: DeskAppCategory = customHit
      ? customHit
      : sample.category && VALID_DESK_CATEGORIES.has(sample.category) && sample.category !== "other"
        ? sample.category
        : serverClassified;
    if (
      nextState === "active" &&
      appName &&
      category === "other" &&
      !customHit &&
      !isSystemIgnoredDeskApp(appName)
    ) {
      this.recordUnclassifiedDeskApp(appName, nowMs);
    }
    const inCall = sample.inCall === true;
    const source = sample.source ?? "local_mac";
    const deviceId = sample.deviceId?.trim().slice(0, 48) || null;
    const devicePlatform = sample.devicePlatform?.trim().toLowerCase().slice(0, 16) || null;
    const prev = this.snapshot.desk;
    const graceMs = cfg.desk.streakGraceMin * 60_000;
    // 防合盖休眠或隔夜重启导致 active_streak 虚高：相邻两次采样断档超上限即视为新一段活跃
    const maxSampleGapMs = Math.max(graceMs, cfg.desk.pollIntervalSec * 2_000 + 30_000);

    let streakStartedAt = prev?.streakStartedAt ?? null;
    let streakCategoryCounts: Partial<Record<DeskAppCategory, number>> = {
      ...(prev?.streakCategoryCounts ?? {}),
    };
    let pendingMediaSinceAt = prev?.pendingMediaSinceAt ?? null;
    let pendingNonMediaSinceAt = prev?.pendingNonMediaSinceAt ?? null;
    let activeStreakMin = 0;
    let lastActiveAt = prev?.lastActiveAt ?? null;
    let lastBusyMin = prev?.lastBusyMin ?? 0;
    let lastBusyEndedAt = prev?.lastBusyEndedAt ?? null;
    let stateSinceAt = prev && prev.state === nextState ? prev.stateSinceAt : nowMs;
    const inputMs = Math.min(nowMs, nowMs - idleSec * 1000);

    if (nextState === "active") {
      const continued =
        (prev?.state === "active" &&
          prev.streakStartedAt !== null &&
          prev.lastActiveAt !== null &&
          nowMs - prev.lastActiveAt <= maxSampleGapMs) ||
        (prev &&
          prev.state !== "active" &&
          prev.streakStartedAt !== null &&
          prev.lastActiveAt !== null &&
          nowMs - prev.lastActiveAt <= graceMs);

      if (continued && prev?.streakStartedAt !== null) {
        streakStartedAt = prev!.streakStartedAt;
        const prevIsMedia = prev!.dominantCategory === "media";
        const curIsMedia = category === "media";

        if (prev!.state !== "active" && prevIsMedia !== curIsMedia) {
          // 从 idle / locked 恢复且跨越影音边界：直接开启新段，保留已定格的 lastBusyMin/lastBusyEndedAt，
          // 防止短暂休息后切到影音仍续接旧开发计时并在 3 分钟后虚抬 lastBusyMin
          streakStartedAt = inputMs;
          streakCategoryCounts = { [category]: 1 };
          pendingMediaSinceAt = null;
          pendingNonMediaSinceAt = null;
        } else {
          if (prev!.state !== "active") {
            pendingMediaSinceAt = null;
            pendingNonMediaSinceAt = null;
          }

          if (!prevIsMedia && curIsMedia) {
            // 工作/其他段中切到影音：满 3 分钟才切段，并把之前的非影音段定格到 lastBusyMin
            const switchStart = pendingMediaSinceAt ?? inputMs;
            if (nowMs - switchStart >= DESK_MEDIA_SPLIT_MS) {
              const endedAt = Math.max(prev!.streakStartedAt!, switchStart);
              lastBusyMin = Math.floor(Math.max(0, endedAt - prev!.streakStartedAt!) / 60_000);
              lastBusyEndedAt = endedAt;
              streakStartedAt = switchStart;
              streakCategoryCounts = { media: 1 };
              pendingMediaSinceAt = null;
              pendingNonMediaSinceAt = null;
            } else {
              pendingMediaSinceAt = switchStart;
              pendingNonMediaSinceAt = null;
            }
          } else if (prevIsMedia && !curIsMedia) {
            // 影音段中切回工作/其他：满 3 分钟才切段（影音段本身不写入 lastBusyMin）
            const switchStart = pendingNonMediaSinceAt ?? inputMs;
            if (nowMs - switchStart >= DESK_MEDIA_SPLIT_MS) {
              streakStartedAt = switchStart;
              streakCategoryCounts = { [category]: 1 };
              pendingMediaSinceAt = null;
              pendingNonMediaSinceAt = null;
            } else {
              pendingNonMediaSinceAt = switchStart;
              pendingMediaSinceAt = null;
            }
          } else {
            pendingMediaSinceAt = null;
            pendingNonMediaSinceAt = null;
            streakCategoryCounts[category] = (streakCategoryCounts[category] ?? 0) + 1;
          }
        }
      } else {
        streakStartedAt = inputMs;
        streakCategoryCounts = { [category]: 1 };
        pendingMediaSinceAt = null;
        pendingNonMediaSinceAt = null;
      }

      activeStreakMin = Math.max(0, Math.floor((nowMs - streakStartedAt!) / 60_000));
      // 按真实最后键鼠输入时间记录活跃戳，避免“空闲 4m50s + 离桌 9m40s = 14.5m”被误拼成不断链
      const effectiveInput = Math.max(streakStartedAt!, inputMs);
      lastActiveAt =
        continued && prev?.lastActiveAt !== null
          ? Math.max(prev!.lastActiveAt!, effectiveInput)
          : effectiveInput;
    } else {
      pendingMediaSinceAt = null;
      pendingNonMediaSinceAt = null;
      // 从活跃转入 idle / locked 时定格刚刚结束的非影音忙碌时长（扣除已空闲时长或休眠断档，不复用含空闲等待的 prev.activeStreakMin）
      if (prev?.state === "active" && prev.dominantCategory !== "media") {
        const sampleGapExceeded =
          prev.lastActiveAt !== null && nowMs - prev.lastActiveAt > maxSampleGapMs;
        const rawEndMs = sampleGapExceeded ? prev.lastActiveAt! : inputMs;
        const activeEndMs =
          prev.streakStartedAt !== null ? Math.max(prev.streakStartedAt, rawEndMs) : rawEndMs;
        lastBusyMin =
          prev.streakStartedAt !== null
            ? Math.floor(Math.max(0, activeEndMs - prev.streakStartedAt) / 60_000)
            : prev.activeStreakMin;
        lastBusyEndedAt = activeEndMs;
      } else {
        // 统一按真实最后活跃时间 lastActiveAt 清理，避免混合段（先工作后影音）被旧 lastBusyEndedAt 提前抹掉
        const staleRefAt = lastActiveAt ?? lastBusyEndedAt;
        if (staleRefAt !== null && nowMs - staleRefAt > graceMs * 3) {
          streakStartedAt = null;
          streakCategoryCounts = {};
        }
      }
      activeStreakMin = 0;
    }

    const dominantCategory = pickDominantCategory(streakCategoryCounts, category);

    const nextDesk: DeskSnapshot = {
      state: nextState,
      idleSec,
      appName,
      category,
      streakStartedAt,
      activeStreakMin,
      streakCategoryCounts,
      dominantCategory,
      pendingMediaSinceAt,
      pendingNonMediaSinceAt,
      lastActiveAt,
      lastBusyMin,
      lastBusyEndedAt,
      stateSinceAt,
      inCall,
      source,
      ...(deviceId ? { deviceId } : {}),
      ...(devicePlatform ? { devicePlatform } : {}),
      updatedAt: nowMs,
    };
    this.snapshot.desk = nextDesk;
    this.persistSnapshot();

    const signals: PerceptionSignalEvent[] = [];
    // 仅在非影音段离桌/锁屏时附带上一段非影音忙碌时长，避免切到影音后锁屏把旧开发时长错配给 media
    const recentBusyMin =
      prev?.dominantCategory !== "media" &&
      lastBusyEndedAt !== null &&
      nowMs - lastBusyEndedAt <= graceMs * 2
        ? lastBusyMin
        : 0;

    const prevCallFresh = prev !== null && nowMs - prev.updatedAt <= maxSampleGapMs;
    const prevInCall = prevCallFresh && Boolean(prev?.inCall);
    if (prevInCall !== inCall) {
      signals.push({
        id: ulid(nowMs),
        domain: "desk",
        eventType: inCall ? "desk.call_started" : "desk.call_ended",
        summary: inCall ? "电脑进入通话或会议状态（麦克风/摄像头占用）" : "电脑通话或会议刚结束",
        value: inCall ? "in_call" : "ended",
        previousValue: prev ? (prevInCall ? "in_call" : "ended") : null,
        category,
        dominantCategory,
        source,
        at: nowMs,
      });
    }

    if (prev && prev.state !== nextState) {
      if (nextState === "locked") {
        signals.push({
          id: ulid(nowMs),
          domain: "desk",
          eventType: "desk.locked",
          summary:
            recentBusyMin >= 5
              ? `电脑刚锁屏（此前连续活跃约 ${formatDurationMinutes(recentBusyMin)}）`
              : "电脑刚锁屏",
          value: "locked",
          previousValue: prev.state,
          fromBusyMin: recentBusyMin,
          category: prev.category,
          dominantCategory: prev.dominantCategory,
          source,
          at: nowMs,
        });
      } else if (prev.state === "locked" && nextState === "active") {
        signals.push({
          id: ulid(nowMs),
          domain: "desk",
          eventType: "desk.unlocked",
          summary: "电脑刚解锁回到桌前",
          value: "active",
          previousValue: "locked",
          category,
          dominantCategory,
          source,
          at: nowMs,
        });
      } else if (nextState === "idle" && prev.state === "active") {
        signals.push({
          id: ulid(nowMs),
          domain: "desk",
          eventType: "desk.idle",
          summary:
            recentBusyMin >= 5
              ? `桌面转为空闲（此前连续活跃约 ${formatDurationMinutes(recentBusyMin)}）`
              : `桌面转为空闲（已无操作约 ${idleMin} 分钟）`,
          value: "idle",
          previousValue: "active",
          minutes: idleMin,
          fromBusyMin: recentBusyMin,
          category: prev.category,
          dominantCategory: prev.dominantCategory,
          source,
          at: nowMs,
        });
      }
    }

    // 持续空闲心跳信号（ephemeral：不重复写账本，使 desk.idle 的 minMinutes > idleThresholdMin 规则可正常命中）
    if (nextState === "idle" && prev?.state === "idle" && idleMin >= cfg.desk.idleThresholdMin) {
      signals.push({
        id: ulid(nowMs),
        domain: "desk",
        eventType: "desk.idle",
        summary:
          recentBusyMin >= 5
            ? `桌面已空闲约 ${formatDurationMinutes(idleMin)}（此前连续活跃约 ${formatDurationMinutes(recentBusyMin)}）`
            : `桌面已空闲约 ${formatDurationMinutes(idleMin)}`,
        value: "idle",
        minutes: idleMin,
        fromBusyMin: recentBusyMin,
        category: prev.category,
        dominantCategory: prev.dominantCategory,
        ephemeral: true,
        source,
        at: nowMs,
      });
    }

    // 持续活跃心跳信号（ephemeral：不刷屏写 ledger，与 schedule.ts 的 minMinutes>=5 门槛对齐）
    if (nextState === "active" && activeStreakMin >= 5) {
      const catLabel =
        dominantCategory === "other" &&
        category === "other" &&
        appName &&
        !isSystemIgnoredDeskApp(appName)
          ? appName
          : (DESK_CATEGORY_LABELS[dominantCategory] ?? dominantCategory);
      const summary =
        dominantCategory === "media"
          ? `影音娱乐已持续约 ${formatDurationMinutes(activeStreakMin)}`
          : `连续使用电脑已约 ${formatDurationMinutes(activeStreakMin)}（主要为${catLabel}）`;
      signals.push({
        id: ulid(nowMs),
        domain: "desk",
        eventType: "desk.active_streak",
        summary,
        value: dominantCategory,
        minutes: activeStreakMin,
        category,
        dominantCategory,
        ephemeral: true,
        source,
        at: nowMs,
      });
    }

    for (const sig of signals) {
      this.recordLedgerEvent(sig);
      if (!sig.ephemeral) {
        await this.appendDebugLog({
          kind: "signal",
          domain: sig.domain,
          eventType: sig.eventType,
          summary: sig.summary,
          value: sig.value,
          fromBusyMin: sig.fromBusyMin,
          category: sig.category,
          dominantCategory: sig.dominantCategory,
          source: sig.source,
        });
      }
    }

    if (signals.length > 0 && this.deps.onSignals) {
      await this.deps.onSignals(signals);
    }
    if (nextState === "active" && cfg.habit.enabled) {
      const habitSignals = await this.notifyUserActive("desk");
      if (habitSignals.length > 0) signals.push(...habitSignals);
    }
    return signals;
  }

  /** 处理外部上报（POST /api/v1/perception/report：iPhone 快捷指令 / 桌面端） */
  async ingestReport(rawBody: Record<string, unknown>): Promise<{
    recorded: boolean;
    changed: boolean;
    events: PerceptionSignalEvent[];
  }> {
    const cfg = this.getConfig();
    if (!cfg.enabled) {
      throw new PerceptionError("PERCEPTION_DISABLED", "伴生感知总开关未开启", 403);
    }

    const sensor = typeof rawBody.sensor === "string" ? rawBody.sensor.trim().toLowerCase() : "";
    const source =
      typeof rawBody.source === "string" && rawBody.source.trim()
        ? rawBody.source.trim().slice(0, 32)
        : "shortcut";

    if (sensor === "place") {
      if (!cfg.place.enabled) {
        throw new PerceptionError("SOURCE_DISABLED", "位置感知（place）未开启", 403);
      }
      for (const k of Object.keys(rawBody)) {
        if (FORBIDDEN_GPS_KEYS.has(k.toLowerCase())) {
          throw new PerceptionError(
            "GPS_NOT_ALLOWED",
            "位置感知仅接受语义地点标签（如 home / work / out），严禁上报经纬度 GPS 坐标",
            400,
          );
        }
      }
      const rawVal = typeof rawBody.value === "string" ? rawBody.value : "";
      const rawLabel = typeof rawBody.label === "string" ? rawBody.label : undefined;
      const { value, label } = normalizeSemanticPlace(rawVal, rawLabel);
      const nowMs = this.deps.clock.now();
      const prev = this.snapshot.place;

      if (prev && prev.value === value) {
        this.snapshot.place = { ...prev, label, updatedAt: nowMs, source };
        this.persistSnapshot();
        return { recorded: true, changed: false, events: [] };
      }

      const nextPlace: PlaceSnapshot = {
        value,
        label,
        previousValue: prev?.value ?? null,
        enteredAt: nowMs,
        updatedAt: nowMs,
        source,
      };
      this.snapshot.place = nextPlace;
      this.persistSnapshot();

      const signals: PerceptionSignalEvent[] = [];
      const emittedLeftConcrete = Boolean(prev && !TRANSIENT_PLACE_VALUES.has(prev.value));
      if (emittedLeftConcrete && prev) {
        signals.push({
          id: ulid(nowMs),
          domain: "place",
          eventType: "place.left",
          summary: `离开了「${prev.label}」`,
          value: prev.value,
          previousValue: prev.value,
          source,
          at: nowMs,
        });
      }
      // 离开具体地点进入 "out"（外出）时，place.left 已完整表达出门，不再重复发一条 "到达「外出」"
      if (!(value === "out" && emittedLeftConcrete)) {
        const enteredSummary =
          value === "out" ? "外出了" : value === "transit" ? "在路上了" : `到达「${label}」`;
        signals.push({
          id: ulid(nowMs + 1),
          domain: "place",
          eventType: "place.entered",
          summary: enteredSummary,
          value,
          previousValue: prev?.value ?? null,
          source,
          at: nowMs,
        });
      }

      for (const sig of signals) {
        this.recordLedgerEvent(sig);
        await this.appendDebugLog({
          kind: "signal",
          domain: sig.domain,
          eventType: sig.eventType,
          summary: sig.summary,
          value: sig.value,
          previousValue: sig.previousValue,
          source: sig.source,
        });
      }
      if (this.deps.onSignals) {
        await this.deps.onSignals(signals);
      }
      return { recorded: true, changed: true, events: signals };
    }

    if (sensor === "phone") {
      if (!cfg.phone.enabled) {
        throw new PerceptionError("SOURCE_DISABLED", "手机专注态感知（phone）未开启", 403);
      }
      const rawVal = typeof rawBody.value === "string" ? rawBody.value : "";
      const rawLabel = typeof rawBody.label === "string" ? rawBody.label : undefined;
      const { value, label } = normalizePhoneFocus(rawVal, rawLabel);
      const nowMs = this.deps.clock.now();
      const prev = this.snapshot.phone;

      if (prev && prev.focus === value) {
        this.snapshot.phone = { ...prev, label, updatedAt: nowMs, source };
        this.persistSnapshot();
        return { recorded: true, changed: false, events: [] };
      }

      const nextPhone: PhoneSnapshot = {
        focus: value,
        label,
        previousFocus: prev?.focus ?? null,
        changedAt: nowMs,
        updatedAt: nowMs,
        source,
      };
      this.snapshot.phone = nextPhone;
      this.persistSnapshot();

      const signals: PerceptionSignalEvent[] = [];
      if (value === "off" && prev && prev.focus !== "off") {
        signals.push({
          id: ulid(nowMs),
          domain: "phone",
          eventType: "phone.focus_ended",
          summary: `手机「${prev.label}」刚结束`,
          value: prev.focus,
          previousValue: prev.focus,
          source,
          at: nowMs,
        });
      } else if (value !== "off") {
        signals.push({
          id: ulid(nowMs),
          domain: "phone",
          eventType: "phone.focus_started",
          summary: `手机开启了「${label}」`,
          value,
          previousValue: prev?.focus ?? null,
          source,
          at: nowMs,
        });
      }

      for (const sig of signals) {
        this.recordLedgerEvent(sig);
        await this.appendDebugLog({
          kind: "signal",
          domain: sig.domain,
          eventType: sig.eventType,
          summary: sig.summary,
          value: sig.value,
          previousValue: sig.previousValue,
          source: sig.source,
        });
      }
      if (signals.length > 0 && this.deps.onSignals) {
        await this.deps.onSignals(signals);
      }
      return { recorded: true, changed: true, events: signals };
    }

    if (sensor === "desk") {
      const locked = rawBody.locked === true || rawBody.value === "locked";
      const idleSec =
        typeof rawBody.idleSec === "number" && Number.isFinite(rawBody.idleSec)
          ? rawBody.idleSec
          : rawBody.value === "idle"
            ? cfg.desk.idleThresholdMin * 60
            : 0;
      const appName = typeof rawBody.appName === "string" ? rawBody.appName.slice(0, 64) : null;
      const category =
        typeof rawBody.category === "string" &&
        VALID_DESK_CATEGORIES.has(rawBody.category as DeskAppCategory)
          ? (rawBody.category as DeskAppCategory)
          : undefined;
      const inCall = rawBody.inCall === true;
      const deviceId =
        typeof rawBody.deviceId === "string" && rawBody.deviceId.trim()
          ? rawBody.deviceId.trim().slice(0, 48)
          : undefined;
      const devicePlatform =
        typeof rawBody.devicePlatform === "string" && rawBody.devicePlatform.trim()
          ? rawBody.devicePlatform.trim().toLowerCase().slice(0, 16)
          : undefined;
      const deskSource = devicePlatform ? `client:${devicePlatform}` : "client";
      const events = await this.ingestDeskSample({
        idleSec,
        locked,
        appName,
        ...(category ? { category } : {}),
        inCall,
        ...(deviceId ? { deviceId } : {}),
        ...(devicePlatform ? { devicePlatform } : {}),
        source: deskSource,
      });
      return { recorded: true, changed: events.some((e) => !e.ephemeral), events };
    }

    if (sensor === "music") {
      if (!cfg.music.enabled) {
        throw new PerceptionError("SOURCE_DISABLED", "音乐两态感知（music）未开启", 403);
      }
      const rawVal = typeof rawBody.value === "string" ? rawBody.value.trim().toLowerCase() : "";
      const state: MusicSnapshot["state"] =
        rawVal === "playing" || rawVal === "play"
          ? "playing"
          : rawVal === "stopped" || rawVal === "stop" || rawVal === "off"
            ? "stopped"
            : (() => {
                throw new PerceptionError(
                  "INVALID_VALUE",
                  "music 上报 value 须为 playing 或 stopped（暂停不刷屏）",
                );
              })();
      const includeInfo = cfg.music.includeTrackInfo;
      const title =
        includeInfo && state === "playing" && typeof rawBody.title === "string" && rawBody.title.trim()
          ? rawBody.title.trim().slice(0, 80)
          : null;
      const artist =
        includeInfo && state === "playing" && typeof rawBody.artist === "string" && rawBody.artist.trim()
          ? rawBody.artist.trim().slice(0, 64)
          : null;
      const nowMs = this.deps.clock.now();
      const prev = this.snapshot.music;
      // 长时间未收到 stopped（如直接退 App 或合盖），过期后自动视作已停止，避免新一次放歌不发 music.started
      const prevPlayingStale =
        prev?.state === "playing" && nowMs - prev.updatedAt > MUSIC_PLAYING_STALE_MS;
      const prevState: MusicSnapshot["state"] = prevPlayingStale ? "stopped" : (prev?.state ?? "stopped");
      const trackLabel =
        title && artist ? `《${title}》- ${artist}` : title ? `《${title}》` : null;

      const nextMusic: MusicSnapshot = {
        state,
        title,
        artist,
        changedAt: prevState !== state ? nowMs : (prev?.changedAt ?? nowMs),
        updatedAt: nowMs,
        source,
      };
      this.snapshot.music = nextMusic;
      this.persistSnapshot();

      const signals: PerceptionSignalEvent[] = [];
      if (state === "playing" && prevState !== "playing") {
        signals.push({
          id: ulid(nowMs),
          domain: "music",
          eventType: "music.started",
          summary: trackLabel ? `开始听歌：${trackLabel}` : "开始听音乐",
          value: "playing",
          previousValue: prevState,
          source,
          at: nowMs,
        });
      } else if (state === "stopped" && prevState === "playing") {
        signals.push({
          id: ulid(nowMs),
          domain: "music",
          eventType: "music.stopped",
          summary: "音乐刚停下来",
          value: "stopped",
          previousValue: "playing",
          source,
          at: nowMs,
        });
      }

      for (const sig of signals) {
        this.recordLedgerEvent(sig);
        await this.appendDebugLog({
          kind: "signal",
          domain: sig.domain,
          eventType: sig.eventType,
          summary: sig.summary,
          value: sig.value,
          source: sig.source,
        });
      }
      if (signals.length > 0 && this.deps.onSignals) {
        await this.deps.onSignals(signals);
      }
      const trackChanged = prev?.title !== title || prev?.artist !== artist;
      return { recorded: true, changed: signals.length > 0 || trackChanged, events: signals };
    }

    if (sensor === "routine") {
      if (!cfg.routine.enabled) {
        throw new PerceptionError("SOURCE_DISABLED", "生活节律感知（routine）未开启", 403);
      }
      const rawVal = typeof rawBody.value === "string" ? rawBody.value.trim().toLowerCase() : "";
      const nowMs = this.deps.clock.now();
      const prev: RoutineSnapshot = this.snapshot.routine ?? {
        wokeUpAt: null,
        bedtimeReadyAt: null,
        lowBatteryAt: null,
        lowBatteryPct: null,
        sleepSummary: null,
        updatedAt: nowMs,
        source,
      };
      const nextRoutine: RoutineSnapshot = { ...prev, updatedAt: nowMs, source };
      const signals: PerceptionSignalEvent[] = [];

      if (rawVal === "woke_up" || rawVal === "wake_up" || rawVal === "起床") {
        if (prev.wokeUpAt !== null && nowMs - prev.wokeUpAt < ROUTINE_DEDUP_MS) {
          this.snapshot.routine = nextRoutine;
          this.persistSnapshot();
          return { recorded: true, changed: false, events: [] };
        }
        nextRoutine.wokeUpAt = nowMs;
        // 若昨晚开启的手机专注态/勿扰漏报结束，次日早晨起床时自动静默归位，避免全天误判打扰状态
        if (
          this.snapshot.phone &&
          this.snapshot.phone.focus !== "off" &&
          nowMs - this.snapshot.phone.updatedAt >= PHONE_WOKE_UP_CLEAR_MIN_AGE_MS
        ) {
          this.snapshot.phone = {
            focus: "off",
            label: "正常",
            previousFocus: this.snapshot.phone.focus,
            changedAt: nowMs,
            updatedAt: nowMs,
            source: "routine:woke_up",
          };
        }
        signals.push({
          id: ulid(nowMs),
          domain: "routine",
          eventType: "routine.woke_up",
          summary: "刚起床（早晨闹钟停/唤醒）",
          value: "woke_up",
          source,
          at: nowMs,
        });
      } else if (rawVal === "bedtime_ready" || rawVal === "bedtime" || rawVal === "准备休息") {
        if (prev.bedtimeReadyAt !== null && nowMs - prev.bedtimeReadyAt < ROUTINE_DEDUP_MS) {
          this.snapshot.routine = nextRoutine;
          this.persistSnapshot();
          return { recorded: true, changed: false, events: [] };
        }
        nextRoutine.bedtimeReadyAt = nowMs;
        signals.push({
          id: ulid(nowMs),
          domain: "routine",
          eventType: "routine.bedtime_ready",
          summary: "设备已插电准备休息",
          value: "bedtime_ready",
          source,
          at: nowMs,
        });
      } else if (rawVal === "low_battery" || rawVal === "低电量") {
        const pct =
          typeof rawBody.batteryPct === "number" &&
          Number.isFinite(rawBody.batteryPct) &&
          rawBody.batteryPct >= 0 &&
          rawBody.batteryPct <= 100
            ? Math.round(rawBody.batteryPct)
            : null;
        if (prev.lowBatteryAt !== null && nowMs - prev.lowBatteryAt < ROUTINE_DEDUP_MS) {
          nextRoutine.lowBatteryPct = pct ?? prev.lowBatteryPct;
          this.snapshot.routine = nextRoutine;
          this.persistSnapshot();
          return { recorded: true, changed: false, events: [] };
        }
        nextRoutine.lowBatteryAt = nowMs;
        nextRoutine.lowBatteryPct = pct;
        signals.push({
          id: ulid(nowMs),
          domain: "routine",
          eventType: "routine.low_battery",
          summary: pct !== null ? `手机电量偏低（约 ${pct}%）` : "手机电量偏低",
          value: "low_battery",
          source,
          at: nowMs,
        });
      } else if (rawVal === "sleep_summary" || rawVal === "睡眠摘要") {
        const hours =
          typeof rawBody.hours === "number" &&
          Number.isFinite(rawBody.hours) &&
          rawBody.hours >= 0 &&
          rawBody.hours <= 24
            ? Math.round(rawBody.hours * 10) / 10
            : null;
        const rawQ = typeof rawBody.quality === "string" ? rawBody.quality.trim().toLowerCase() : "";
        const quality: "short" | "normal" | "long" | null =
          rawQ === "short" || rawQ === "normal" || rawQ === "long"
            ? rawQ
            : hours !== null
              ? hours < 6
                ? "short"
                : hours >= 8.5
                  ? "long"
                  : "normal"
              : null;
        const qualityLabel =
          quality === "short" ? "偏少" : quality === "long" ? "很充足" : quality === "normal" ? "正常" : "";
        const customLabel =
          typeof rawBody.label === "string" && rawBody.label.trim()
            ? rawBody.label.trim().slice(0, 32)
            : hours !== null
              ? `昨晚约睡 ${hours} 小时${qualityLabel ? `（${qualityLabel}）` : ""}`
              : qualityLabel
                ? `昨晚睡眠${qualityLabel}`
                : "已记录昨晚睡眠";
        nextRoutine.sleepSummary = {
          hours,
          quality,
          label: customLabel,
          reportedAt: nowMs,
        };
      } else {
        throw new PerceptionError(
          "INVALID_VALUE",
          "routine 上报 value 须为 woke_up / bedtime_ready / low_battery / sleep_summary",
        );
      }

      this.snapshot.routine = nextRoutine;
      this.persistSnapshot();

      for (const sig of signals) {
        this.recordLedgerEvent(sig);
        await this.appendDebugLog({
          kind: "signal",
          domain: sig.domain,
          eventType: sig.eventType,
          summary: sig.summary,
          value: sig.value,
          source: sig.source,
        });
      }
      if (signals.length > 0 && this.deps.onSignals) {
        await this.deps.onSignals(signals);
      }
      return { recorded: true, changed: true, events: signals };
    }

    if (sensor === "timezone") {
      if (!cfg.ambient.enabled) {
        throw new PerceptionError("SOURCE_DISABLED", "环境感知（ambient）未开启", 403);
      }
      const tzVal = typeof rawBody.value === "string" ? rawBody.value.trim() : "";
      if (!isValidIanaTimeZone(tzVal)) {
        throw new PerceptionError(
          "INVALID_TIMEZONE",
          `时区「${tzVal || "空"}」不是合法的 IANA 时区名（如 Asia/Shanghai、Asia/Tokyo）`,
          400,
        );
      }
      const nowMs = this.deps.clock.now();
      const prev = this.snapshot.ambient;
      const serverTz = this.deps.getConfig().timezone;
      const prevTz = prev?.clientTimezone ?? serverTz;

      if (prev && prev.clientTimezone === tzVal) {
        this.snapshot.ambient = { ...prev, updatedAt: nowMs, source };
        this.persistSnapshot();
        if (cfg.ambient.autoSyncTimezone && serverTz !== tzVal && this.deps.onTimezoneChanged) {
          await this.deps.onTimezoneChanged(tzVal);
          return { recorded: true, changed: true, events: [] };
        }
        return { recorded: true, changed: false, events: [] };
      }

      // 全年同 UTC 偏移的等价 IANA 时区（如 Asia/Shanghai 与 Asia/Taipei 均为全年 UTC+8）不触发时区切换信号，防多端/定位来回抖动
      if (prevTz !== tzVal && areTimeZonesEquivalent(prevTz, tzVal, nowMs)) {
        this.snapshot.ambient = prev
          ? { ...prev, updatedAt: nowMs, source }
          : {
              clientTimezone: prevTz,
              previousTimezone: null,
              timezoneChangedAt: null,
              updatedAt: nowMs,
              source,
            };
        this.persistSnapshot();
        if (cfg.ambient.autoSyncTimezone && !areTimeZonesEquivalent(serverTz, prevTz, nowMs) && this.deps.onTimezoneChanged) {
          await this.deps.onTimezoneChanged(prevTz);
          return { recorded: true, changed: true, events: [] };
        }
        return { recorded: true, changed: false, events: [] };
      }

      const nextAmbient: AmbientSnapshot = {
        clientTimezone: tzVal,
        previousTimezone: prevTz !== tzVal ? prevTz : (prev?.previousTimezone ?? null),
        timezoneChangedAt: prevTz !== tzVal ? nowMs : (prev?.timezoneChangedAt ?? null),
        updatedAt: nowMs,
        source,
      };
      this.snapshot.ambient = nextAmbient;
      this.persistSnapshot();

      const signals: PerceptionSignalEvent[] = [];
      if (prevTz !== tzVal) {
        signals.push({
          id: ulid(nowMs),
          domain: "ambient",
          eventType: "ambient.timezone_changed",
          summary: `客户端时区切换为 ${tzVal}（原 ${prevTz}）`,
          value: tzVal,
          previousValue: prevTz,
          source,
          at: nowMs,
        });
      }

      for (const sig of signals) {
        this.recordLedgerEvent(sig);
        await this.appendDebugLog({
          kind: "signal",
          domain: sig.domain,
          eventType: sig.eventType,
          summary: sig.summary,
          value: sig.value,
          previousValue: sig.previousValue,
          source: sig.source,
        });
      }
      if (prevTz !== tzVal && cfg.ambient.autoSyncTimezone && this.deps.onTimezoneChanged) {
        await this.deps.onTimezoneChanged(tzVal);
      }
      if (signals.length > 0 && this.deps.onSignals) {
        await this.deps.onSignals(signals);
      }
      return { recorded: true, changed: prevTz !== tzVal, events: signals };
    }

    if (sensor === "presence") {
      if (!cfg.presence.enabled) {
        throw new PerceptionError("SOURCE_DISABLED", "多端在场感（presence）未开启", 403);
      }
      const rawVal = typeof rawBody.value === "string" ? rawBody.value.trim().toLowerCase() : "";
      const state: PresenceSnapshot["state"] =
        rawVal === "active" || rawVal === "foreground"
          ? "active"
          : rawVal === "background" || rawVal === "inactive"
            ? "background"
            : (() => {
                throw new PerceptionError("INVALID_VALUE", "presence 上报 value 须为 active 或 background");
              })();
      const platform =
        typeof rawBody.platform === "string" && rawBody.platform.trim()
          ? rawBody.platform.trim().toLowerCase().slice(0, 16)
          : "unknown";
      const deviceId =
        typeof rawBody.deviceId === "string" && rawBody.deviceId.trim()
          ? rawBody.deviceId.trim().slice(0, 48)
          : null;
      const nowMs = this.deps.clock.now();
      const prev = this.snapshot.presence;
      const hasActivityField = Object.prototype.hasOwnProperty.call(rawBody, "activity");
      let activity: PresenceActivity | null = null;
      let activityDetail: string | null = null;
      if (state === "active") {
        if (hasActivityField) {
          if (rawBody.activity === null || rawBody.activity === "") {
            activity = null;
            activityDetail = null;
          } else if (
            typeof rawBody.activity === "string" &&
            VALID_PRESENCE_ACTIVITIES.has(rawBody.activity.trim().toLowerCase() as PresenceActivity)
          ) {
            activity = rawBody.activity.trim().toLowerCase() as PresenceActivity;
            const rawDetail =
              typeof rawBody.activityDetail === "string"
                ? rawBody.activityDetail.replace(/\s+/g, " ").trim().slice(0, 48)
                : "";
            activityDetail = rawDetail || null;
          } else {
            throw new PerceptionError(
              "INVALID_VALUE",
              "presence.activity 须为 reading / listening / writing 或 null",
            );
          }
        } else if (prev && prev.state === "active" && nowMs - prev.updatedAt <= PRESENCE_STALE_MS) {
          activity = prev.activity ?? null;
          activityDetail = prev.activityDetail ?? null;
        }
      }
      const changed =
        !prev ||
        prev.state !== state ||
        prev.platform !== platform ||
        (prev.activity ?? null) !== activity ||
        (prev.activityDetail ?? null) !== activityDetail;
      this.snapshot.presence = {
        state,
        platform,
        deviceId,
        activity,
        activityDetail,
        updatedAt: nowMs,
      };
      this.persistSnapshot();
      // presence 仅更新内存/游标快照，不刷账本历史、不触发唤醒
      return { recorded: true, changed, events: [] };
    }

    if (sensor === "calendar_busy") {
      if (!cfg.calendarBusy.enabled) {
        throw new PerceptionError("SOURCE_DISABLED", "日程忙闲感知（calendar_busy）未开启", 403);
      }
      for (const k of Object.keys(rawBody)) {
        if (FORBIDDEN_CALENDAR_KEYS.has(k.toLowerCase())) {
          throw new PerceptionError(
            "CALENDAR_DETAIL_NOT_ALLOWED",
            "日程感知仅接受脱敏后的忙闲时间块，严禁上报标题、地点或参会人等明细字段",
            400,
          );
        }
      }
      const nowMs = this.deps.clock.now();
      const prev = this.snapshot.calendarBusy;
      let windows: CalendarBusyWindow[];
      if (Array.isArray(rawBody.windows)) {
        windows = normalizeCalendarWindows(rawBody.windows, nowMs);
      } else {
        const rawVal = typeof rawBody.value === "string" ? rawBody.value.trim().toLowerCase() : "";
        if (rawVal === "busy") {
          const untilMs =
            typeof rawBody.untilMs === "number" &&
            Number.isFinite(rawBody.untilMs) &&
            rawBody.untilMs > nowMs
              ? Math.min(Math.floor(rawBody.untilMs), nowMs + CALENDAR_MAX_SINGLE_BUSY_MS)
              : nowMs + 60 * 60_000;
          windows = [{ startMs: nowMs, endMs: untilMs }];
        } else if (rawVal === "free") {
          windows = [];
        } else {
          throw new PerceptionError(
            "INVALID_VALUE",
            "calendar_busy 须传 windows 数组 [{ startMs, endMs }] 或 value: busy / free",
          );
        }
      }

      // 旧快照超期或上次忙碌结束已久时，重置 inBusy 避免次日上报空日程误报 calendar.busy_ended
      const prevBusyExpired =
        !prev ||
        nowMs - prev.updatedAt > CALENDAR_STALE_MS ||
        (prev.currentWindowEndMs !== null && nowMs - prev.currentWindowEndMs > CALENDAR_AFTERGLOW_MS);

      this.snapshot.calendarBusy = {
        windows,
        inBusy: prevBusyExpired ? false : prev.inBusy,
        currentWindowEndMs: prevBusyExpired ? null : prev.currentWindowEndMs,
        lastBusyEndedAt: prev?.lastBusyEndedAt ?? null,
        updatedAt: nowMs,
        source,
      };
      this.persistSnapshot();
      const events = await this.tickCalendarBusy();
      return { recorded: true, changed: true, events };
    }

    throw new PerceptionError(
      "INVALID_SENSOR",
      `不支持的感知类型「${sensor || "空"}」（可选：place / phone / desk / music / routine / timezone / presence / calendar_busy）`,
      400,
    );
  }

  /** 按当前时钟评估客户端上报的脱敏日程忙闲区间起止边沿（零网络开销） */
  async tickCalendarBusy(): Promise<PerceptionSignalEvent[]> {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.calendarBusy.enabled) return [];
    const snap = this.snapshot.calendarBusy;
    if (!snap) return [];
    const nowMs = this.deps.clock.now();
    if (nowMs - snap.updatedAt > CALENDAR_STALE_MS) return [];

    const activeWin = snap.windows.find((w) => w.startMs <= nowMs && nowMs < w.endMs) ?? null;
    const nowInBusy = activeWin !== null;
    const prevInBusy = snap.inBusy;
    const tz = this.deps.getConfig().timezone;
    const signals: PerceptionSignalEvent[] = [];

    if (nowInBusy && !prevInBusy) {
      const endHhMm = localDateTime(activeWin!.endMs, tz).slice(11);
      signals.push({
        id: ulid(nowMs),
        domain: "calendar_busy",
        eventType: "calendar.busy_started",
        summary: `进入日程忙碌时段（至 ${endHhMm}）`,
        value: "busy",
        previousValue: "free",
        source: snap.source,
        at: nowMs,
      });
    } else if (!nowInBusy && prevInBusy) {
      signals.push({
        id: ulid(nowMs),
        domain: "calendar_busy",
        eventType: "calendar.busy_ended",
        summary: "刚结束一段日程忙碌",
        value: "free",
        previousValue: "busy",
        source: snap.source,
        at: nowMs,
      });
    }

    this.snapshot.calendarBusy = {
      ...snap,
      inBusy: nowInBusy,
      currentWindowEndMs: activeWin ? activeWin.endMs : null,
      lastBusyEndedAt: !nowInBusy && prevInBusy ? nowMs : snap.lastBusyEndedAt,
    };
    this.persistSnapshot();

    for (const sig of signals) {
      this.recordLedgerEvent(sig);
      await this.appendDebugLog({
        kind: "signal",
        domain: sig.domain,
        eventType: sig.eventType,
        summary: sig.summary,
        value: sig.value,
        source: sig.source,
      });
    }
    if (signals.length > 0 && this.deps.onSignals) {
      await this.deps.onSignals(signals);
    }
    return signals;
  }

  /** 读取或按需重算 0-token 本地作息与互动节律基线（关闭总开关或 habit 开关时绝不计算、不落盘） */
  getHabitProfile(opts?: { forceRefresh?: boolean }): HabitProfileSummary | null {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.habit.enabled) return null;
    const nowMs = this.deps.clock.now();
    const tz = this.deps.getConfig().timezone;
    const cached = this.cachedHabitProfile;
    const todayLogicalDay = toLogicalDayAndMin(nowMs, tz).logicalDay;
    const cacheFresh =
      !opts?.forceRefresh &&
      cached !== null &&
      nowMs >= cached.updatedAt &&
      nowMs - cached.updatedAt < HABIT_PROFILE_CACHE_TTL_MS &&
      cached.timeZone === tz &&
      cached.workday.windowDays === cfg.habit.workdayWindowDays &&
      cached.offday.windowDays === cfg.habit.offdayWindowDays &&
      toLogicalDayAndMin(cached.updatedAt, tz).logicalDay === todayLogicalDay;
    if (cacheFresh) return cached;

    const calendarOverrides = loadCalendarOverridesSync(this.deps.dataDir, this.deps.logger);
    const next = computeHabitProfile({
      db: this.deps.db,
      nowMs,
      timeZone: tz,
      region: cfg.ambient.region,
      calendarOverrides,
      workdayWindowDays: cfg.habit.workdayWindowDays,
      offdayWindowDays: cfg.habit.offdayWindowDays,
      minEventCreatedAtMs: this.habitClearedAtMs,
    });
    this.cachedHabitProfile = next;
    const isEmptyAfterClear =
      this.habitClearedAtMs !== null &&
      next.workday.sampleDays === 0 &&
      next.offday.sampleDays === 0;
    if (!isEmptyAfterClear) {
      this.deps.cursors.setCursor(CURSOR_HABIT_PROFILE, JSON.stringify(next));
    }
    return next;
  }

  /**
   * 清除 `perception:habit_cleared_at` 水位并按当前算法从历史纯时间戳立即重算画像（保留当日触发冷却，避免重复唤醒）。
   * 先完成重算再清理水位与写入缓存，避免计算异常时提前抹掉用户的清除水位。
   * 未开启 `perception.enabled && perception.habit.enabled` 时抛出 403 SOURCE_DISABLED。
   */
  recomputeHabitProfile(): HabitProfileSummary {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.habit.enabled) {
      throw new PerceptionError("SOURCE_DISABLED", "作息与互动节律基线（habit）未开启", 403);
    }
    const nowMs = this.deps.clock.now();
    const tz = this.deps.getConfig().timezone;
    const calendarOverrides = loadCalendarOverridesSync(this.deps.dataDir, this.deps.logger);
    const next = computeHabitProfile({
      db: this.deps.db,
      nowMs,
      timeZone: tz,
      region: cfg.ambient.region,
      calendarOverrides,
      workdayWindowDays: cfg.habit.workdayWindowDays,
      offdayWindowDays: cfg.habit.offdayWindowDays,
      minEventCreatedAtMs: null,
    });
    this.habitClearedAtMs = null;
    this.cachedHabitProfile = next;
    this.deps.cursors.setCursor(CURSOR_HABIT_CLEARED_AT, "");
    this.deps.cursors.setCursor(CURSOR_HABIT_PROFILE, JSON.stringify(next));
    return next;
  }

  /** 记录当日（04:00 逻辑日界后）首次观测到的活跃信号，触发 habit.first_active（每日最多 1 次） */
  async notifyUserActive(source: "chat" | "desk" = "chat"): Promise<PerceptionSignalEvent[]> {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.habit.enabled) return [];
    const nowMs = this.deps.clock.now();
    const tz = this.deps.getConfig().timezone;
    const { logicalDay } = toLogicalDayAndMin(nowMs, tz);
    if (this.habitState.lastFirstActiveLogicalDay === logicalDay) return [];

    this.habitState = { ...this.habitState, lastFirstActiveLogicalDay: logicalDay };
    this.deps.cursors.setCursor(CURSOR_HABIT_STATE, JSON.stringify(this.habitState));

    const sig: PerceptionSignalEvent = {
      id: ulid(nowMs),
      domain: "habit",
      eventType: "habit.first_active",
      summary: source === "desk" ? "今日首次观测到桌面活跃信号" : "今日首次观测到对话活跃信号",
      value: source,
      source: source === "desk" ? "habit_desk" : "habit_chat",
      at: nowMs,
    };
    this.recordLedgerEvent(sig);
    await this.appendDebugLog({
      kind: "signal",
      domain: sig.domain,
      eventType: sig.eventType,
      summary: sig.summary,
      value: sig.value,
      source: sig.source,
    });
    if (this.deps.onSignals) {
      await this.deps.onSignals([sig]);
    }
    return [sig];
  }

  /** 周期评估 habit.stay_up_late / habit.unusually_quiet 相对触发器 */
  async tickHabit(): Promise<PerceptionSignalEvent[]> {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.habit.enabled) return [];
    const profile = this.getHabitProfile();
    if (!profile) return [];
    const nowMs = this.deps.clock.now();
    const tz = this.deps.getConfig().timezone;
    const calendarOverrides = loadCalendarOverridesSync(this.deps.dataDir, this.deps.logger);
    const { signals, nextState, stateChanged } = evaluateHabitRelativeSignals({
      profile,
      state: this.habitState,
      db: this.deps.db,
      snapshot: this.snapshot,
      nowMs,
      timeZone: tz,
      region: cfg.ambient.region,
      calendarOverrides,
    });
    if (stateChanged) {
      this.habitState = nextState;
      this.deps.cursors.setCursor(CURSOR_HABIT_STATE, JSON.stringify(this.habitState));
    }
    for (const sig of signals) {
      this.recordLedgerEvent(sig);
      if (!sig.ephemeral) {
        await this.appendDebugLog({
          kind: "signal",
          domain: sig.domain,
          eventType: sig.eventType,
          summary: sig.summary,
          value: sig.value,
          minutes: sig.minutes,
          category: sig.category,
          source: sig.source,
        });
      }
    }
    if (signals.length > 0 && this.deps.onSignals) {
      await this.deps.onSignals(signals);
    }
    return signals;
  }

  /** 拉取一次天气并在出现显著剧变时发出 weather.changed 边沿事件 */
  async pollWeather(): Promise<PerceptionSignalEvent[]> {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.weather.enabled || this.weatherInFlight) return [];
    this.weatherInFlight = true;
    try {
      const nowMs = this.deps.clock.now();
      const next = await fetchOpenMeteoWeather({
        cfg: cfg.weather,
        cachedGeo: this.cachedWeatherGeo,
        onGeoResolved: (geo) => this.persistGeo(geo),
        nowMs,
        fetchImpl: this.deps.fetchImpl,
        fetchAqi: cfg.ambient.enabled,
        logger: this.deps.logger,
        telemetry: this.deps.telemetry,
      });
      if (!next) return [];
      const prev = this.snapshot.weather;
      // 切换配置城市后，首次拉取仅建新城市基线，不拿旧城市与新城市误报剧变
      const comparablePrev = prev && prev.locationLabel === next.locationLabel ? prev : null;
      const changes = detectWeatherChanges(comparablePrev, next, cfg.weather.tempSwingThresholdC);
      next.lastChanges = changes;
      this.snapshot.weather = next;
      this.persistSnapshot();

      if (changes.length === 0) {
        await this.appendDebugLog({
          kind: "weather_poll",
          changed: false,
          location: next.locationLabel,
          tempC: next.temperatureC,
          condition: next.conditionLabel,
        });
        return [];
      }

      const changeLabels = changes.map((c) => WEATHER_CHANGE_LABELS[c]).join("、");
      const deltaPart =
        next.tempDelta24hC !== null && Math.abs(next.tempDelta24hC) >= cfg.weather.tempSwingThresholdC
          ? `（24h ${next.tempDelta24hC > 0 ? "+" : ""}${next.tempDelta24hC}°C）`
          : "";
      const sig: PerceptionSignalEvent = {
        id: ulid(nowMs),
        domain: "weather",
        eventType: "weather.changed",
        summary: `${next.locationLabel}天气变化：${changeLabels}，当前${next.conditionLabel} ${next.temperatureC}°C${deltaPart}`,
        value: changes[0],
        weatherKinds: changes,
        source: "open_meteo",
        at: nowMs,
      };
      this.recordLedgerEvent(sig);
      await this.appendDebugLog({
        kind: "signal",
        domain: "weather",
        eventType: sig.eventType,
        summary: sig.summary,
        weatherKinds: changes,
        tempC: next.temperatureC,
        tempDelta24hC: next.tempDelta24hC,
      });
      if (this.deps.onSignals) {
        await this.deps.onSignals([sig]);
      }
      return [sig];
    } catch (err) {
      await this.appendDebugLog({
        kind: "weather_error",
        message: err instanceof Error ? err.message : String(err),
      });
      return [];
    } finally {
      this.weatherInFlight = false;
    }
  }

  /**
   * 渲染 Dynamic Tail 单行防抖余光摘要（严守第一人称主权与 NG-4：只报客观事实，不带心理判断）：
   * - 总开关关闭或无新鲜数据时返回 null；
   * - 正在活跃对话且前台是 Psyber 自己时，不插播“正在用电脑”自引用废话。
   */
  renderContextLine(opts: { activeChatRecent: boolean }): string | null {
    return this.buildContextLine(opts);
  }

  private buildContextLine(
    opts: { activeChatRecent: boolean },
    precomputedHabitObs?: string | null,
  ): string | null {
    const cfg = this.getConfig();
    if (!cfg.enabled) return null;
    const nowMs = this.deps.clock.now();
    const tz = this.deps.getConfig().timezone;
    const parts: string[] = [];

    if (cfg.ambient.enabled) {
      const todayStr = localDay(nowMs, tz);
      const calendarOverrides = loadCalendarOverridesSync(this.deps.dataDir, this.deps.logger);
      const dayStatus = resolveAmbientDayStatus(todayStr, cfg.ambient.region, calendarOverrides);
      if (dayStatus) {
        parts.push(`今日：${dayStatus.label}`);
      }
      const tomorrowPreview = resolveAmbientTomorrowPreview(
        todayStr,
        cfg.ambient.region,
        calendarOverrides,
      );
      if (tomorrowPreview) {
        parts.push(`明日：${tomorrowPreview.label}`);
      }
      const amb = this.snapshot.ambient;
      if (
        amb?.clientTimezone &&
        amb.clientTimezone !== tz &&
        amb.timezoneChangedAt !== null &&
        nowMs - amb.timezoneChangedAt <= TIMEZONE_NOTICE_STALE_MS
      ) {
        parts.push(`客户端时区：${amb.clientTimezone}`);
      }
    }

    if (
      cfg.place.enabled &&
      this.snapshot.place &&
      nowMs - this.snapshot.place.updatedAt <= PLACE_STALE_MS
    ) {
      const p = this.snapshot.place;
      const fullEntered = localDateTime(p.enteredAt, tz);
      const since =
        localDay(p.enteredAt, tz) === localDay(nowMs, tz)
          ? fullEntered.slice(11)
          : fullEntered.slice(5);
      parts.push(`位置：${p.label}（${since}起）`);
    }

    let renderedDeskActive = false;
    if (cfg.desk.enabled && this.snapshot.desk && nowMs - this.snapshot.desk.updatedAt <= DESK_STALE_MS) {
      const d = this.snapshot.desk;
      const suppressSelfActive =
        opts.activeChatRecent && d.state === "active" && !d.inCall && isPsyberSelfApp(d.appName);
      if (!suppressSelfActive) {
        if (d.inCall) {
          renderedDeskActive = true;
          parts.push("桌面：正在通话/会议中");
        } else if (d.state === "locked") {
          parts.push("桌面：已锁屏");
        } else if (d.state === "idle") {
          parts.push(`桌面：空闲约 ${Math.max(1, Math.floor(d.idleSec / 60))} 分钟`);
        } else {
          renderedDeskActive = true;
          const catLabel = DESK_CATEGORY_LABELS[d.dominantCategory] ?? d.dominantCategory;
          const appTag = d.appName && !isPsyberSelfApp(d.appName) ? d.appName : null;
          if (d.dominantCategory === "media") {
            const curCatLabel = DESK_CATEGORY_LABELS[d.category] ?? d.category;
            const mediaStr =
              d.activeStreakMin >= 10
                ? `影音约 ${formatDurationMinutes(d.activeStreakMin)}`
                : "影音中";
            const mediaDetail =
              appTag && d.category === "media"
                ? appTag
                : appTag
                  ? d.category === "other"
                    ? `当前 ${appTag}`
                    : `当前${curCatLabel} ${appTag}`
                  : null;
            parts.push(mediaDetail ? `桌面：${mediaStr}（${mediaDetail}）` : `桌面：${mediaStr}`);
          } else {
            const curCatLabel = DESK_CATEGORY_LABELS[d.category] ?? d.category;
            const detail = !appTag
              ? catLabel
              : d.dominantCategory === "other"
                ? appTag
                : d.category !== d.dominantCategory
                  ? d.category === "other"
                    ? `主要为${catLabel} · 当前 ${appTag}`
                    : `主要为${catLabel} · 当前${curCatLabel} ${appTag}`
                  : `${catLabel} · ${appTag}`;
            const streakStr =
              d.activeStreakMin >= 10
                ? `连续活跃约 ${formatDurationMinutes(d.activeStreakMin)}`
                : "活跃中";
            parts.push(`桌面：${streakStr}（${detail}）`);
          }
        }
      }
    }

    if (
      cfg.calendarBusy.enabled &&
      this.snapshot.calendarBusy &&
      nowMs - this.snapshot.calendarBusy.updatedAt <= CALENDAR_STALE_MS
    ) {
      const cb = this.snapshot.calendarBusy;
      const activeWin = cb.windows.find((w) => w.startMs <= nowMs && nowMs < w.endMs);
      if (activeWin) {
        const endHhMm = localDateTime(activeWin.endMs, tz).slice(11);
        parts.push(`日程：忙碌中（至 ${endHhMm}）`);
      } else if (cb.lastBusyEndedAt !== null && nowMs - cb.lastBusyEndedAt <= CALENDAR_AFTERGLOW_MS) {
        parts.push("日程：刚结束忙碌");
      } else {
        const nextWin = cb.windows.find((w) => w.startMs > nowMs && w.startMs - nowMs <= CALENDAR_UPCOMING_MS);
        if (nextWin) {
          const startHhMm = localDateTime(nextWin.startMs, tz).slice(11);
          parts.push(`日程：${startHhMm} 起有安排`);
        }
      }
    }

    if (
      cfg.phone.enabled &&
      this.snapshot.phone &&
      this.snapshot.phone.focus !== "off" &&
      nowMs - this.snapshot.phone.updatedAt <= PHONE_STALE_MS
    ) {
      parts.push(`手机：${this.snapshot.phone.label}`);
    }

    let renderedMusicPlaying = false;
    if (cfg.music.enabled && this.snapshot.music) {
      const m = this.snapshot.music;
      if (m.state === "playing" && nowMs - m.updatedAt <= MUSIC_PLAYING_STALE_MS) {
        renderedMusicPlaying = true;
        if (cfg.music.includeTrackInfo && m.title) {
          parts.push(`听歌：${m.artist ? `《${m.title}》- ${m.artist}` : `《${m.title}》`}`);
        } else {
          parts.push("听歌：正在听音乐");
        }
      } else if (m.state === "stopped" && nowMs - m.changedAt <= MUSIC_STOPPED_AFTERGLOW_MS) {
        parts.push("听歌：刚停下来");
      }
    }

    if (cfg.routine.enabled && this.snapshot.routine) {
      const r = this.snapshot.routine;
      if (r.bedtimeReadyAt !== null && nowMs - r.bedtimeReadyAt <= ROUTINE_BEDTIME_STALE_MS) {
        parts.push("节律：已插电准备休息");
      } else if (r.wokeUpAt !== null && nowMs - r.wokeUpAt <= ROUTINE_WOKE_STALE_MS) {
        const wokeHhMm = localDateTime(r.wokeUpAt, tz).slice(11);
        parts.push(`节律：${wokeHhMm} 起床`);
      }
      if (r.sleepSummary && nowMs - r.sleepSummary.reportedAt <= ROUTINE_SLEEP_STALE_MS) {
        parts.push(r.sleepSummary.label);
      }
      if (r.lowBatteryAt !== null && nowMs - r.lowBatteryAt <= ROUTINE_BATTERY_STALE_MS) {
        parts.push(
          r.lowBatteryPct !== null ? `电量：偏低（约 ${r.lowBatteryPct}%）` : "电量：偏低",
        );
      }
    }

    if (
      cfg.presence.enabled &&
      this.snapshot.presence &&
      this.snapshot.presence.state === "active" &&
      nowMs - this.snapshot.presence.updatedAt <= PRESENCE_STALE_MS
    ) {
      const pr = this.snapshot.presence;
      const detail = pr.activityDetail?.trim() || null;
      let renderedActivity = false;
      if (pr.activity === "reading") {
        const cleanTitle = detail?.replace(/^[《]+|[》]+$/g, "").trim() || null;
        parts.push(cleanTitle ? `在 Psyber 内：正在看书《${cleanTitle}》` : "在 Psyber 内：正在看书");
        renderedActivity = true;
      } else if (pr.activity === "writing") {
        parts.push(detail ? `在 Psyber 内：正在${detail}写东西` : "在 Psyber 内：正在写东西");
        renderedActivity = true;
      } else if (pr.activity === "listening" && !renderedMusicPlaying) {
        parts.push(detail ? `在 Psyber 内：正在听歌（${detail}）` : "在 Psyber 内：正在听歌");
        renderedActivity = true;
      }
      if (!renderedActivity && !renderedDeskActive) {
        const pLabel = PLATFORM_LABELS[pr.platform] ?? pr.platform;
        parts.push(`当前端：${pLabel}`);
      }
    }

    if (
      cfg.weather.enabled &&
      this.snapshot.weather &&
      nowMs - this.snapshot.weather.updatedAt <= WEATHER_STALE_MS
    ) {
      const w = this.snapshot.weather;
      const changeSuffix =
        w.lastChanges.length > 0
          ? `（刚${w.lastChanges.map((c) => WEATHER_CHANGE_LABELS[c]).join("、")}）`
          : "";
      const extras: string[] = [];
      if (cfg.ambient.enabled && typeof w.usAqi === "number" && w.usAqi >= 150) {
        extras.push(`AQI ${w.usAqi}`);
      }
      if (cfg.ambient.enabled && w.sunset) {
        extras.push(`日落 ${w.sunset}`);
      }
      const extraSuffix = extras.length > 0 ? ` [${extras.join(" · ")}]` : "";
      parts.push(
        `天气：${w.locationLabel} ${w.conditionLabel} ${w.temperatureC}°C${changeSuffix}${extraSuffix}`,
      );
    }

    if (precomputedHabitObs !== undefined) {
      if (precomputedHabitObs) parts.push(precomputedHabitObs);
    } else if (cfg.habit.enabled) {
      const profile = this.getHabitProfile();
      if (profile) {
        const calendarOverrides = loadCalendarOverridesSync(this.deps.dataDir, this.deps.logger);
        const dev = evaluateHabitDeviation({
          profile,
          db: this.deps.db,
          snapshot: this.snapshot,
          nowMs,
          timeZone: tz,
          region: cfg.ambient.region,
          calendarOverrides,
        });
        if (dev.observationLine) {
          parts.push(dev.observationLine);
        }
      }
    }

    if (parts.length === 0) return null;
    return `<perception>${parts.join(" · ")}</perception>`;
  }

  /**
   * 导出供 `recallMemories()` `<situation>` 消费的 0-token 客观感知标签与活动集合（Spec 14 §5.1）：
   * - 严格遵守 `perception.enabled` 与各子域开关及过期窗，未开启时不透出任何状态；
   * - 仅用于 `lessons/` 经验卡情境触发，绝不抬升普通记忆召回。
   */
  getSituationSignals(opts: { activeChatRecent: boolean }): {
    activities: string[];
    perceptionTags: string[];
    perceptionSummary: string | null;
  } {
    const cfg = this.getConfig();
    if (!cfg.enabled) {
      return { activities: [], perceptionTags: [], perceptionSummary: null };
    }
    const nowMs = this.deps.clock.now();
    const activities = new Set<string>();
    const tags = new Set<string>();

    if (
      cfg.place.enabled &&
      this.snapshot.place &&
      nowMs - this.snapshot.place.updatedAt <= PLACE_STALE_MS
    ) {
      const val = this.snapshot.place.value.trim().toLowerCase();
      if (val) tags.add(`place.${val}`);
    }

    if (
      cfg.desk.enabled &&
      this.snapshot.desk &&
      nowMs - this.snapshot.desk.updatedAt <= DESK_STALE_MS
    ) {
      const d = this.snapshot.desk;
      const suppressSelfActive =
        opts.activeChatRecent && d.state === "active" && !d.inCall && isPsyberSelfApp(d.appName);
      if (!suppressSelfActive) {
        if (d.inCall) {
          tags.add("desk.in_call");
          tags.add("desk.meeting");
        } else if (d.state === "locked") {
          tags.add("desk.locked");
        } else if (d.state === "idle") {
          tags.add("desk.idle");
        } else if (d.dominantCategory && d.dominantCategory !== "other") {
          tags.add(`desk.${d.dominantCategory}`);
        }
      }
    }

    if (
      cfg.calendarBusy.enabled &&
      this.snapshot.calendarBusy &&
      nowMs - this.snapshot.calendarBusy.updatedAt <= CALENDAR_STALE_MS
    ) {
      const activeWin = this.snapshot.calendarBusy.windows.find(
        (w) => w.startMs <= nowMs && nowMs < w.endMs,
      );
      if (activeWin) tags.add("calendar.busy");
    }

    if (
      cfg.phone.enabled &&
      this.snapshot.phone &&
      this.snapshot.phone.focus !== "off" &&
      nowMs - this.snapshot.phone.updatedAt <= PHONE_STALE_MS
    ) {
      const focus = this.snapshot.phone.focus.trim().toLowerCase();
      if (focus) tags.add(`phone.${focus}`);
    }

    if (
      cfg.music.enabled &&
      this.snapshot.music &&
      this.snapshot.music.state === "playing" &&
      nowMs - this.snapshot.music.updatedAt <= MUSIC_PLAYING_STALE_MS
    ) {
      activities.add("listening");
    }

    if (cfg.routine.enabled && this.snapshot.routine) {
      const r = this.snapshot.routine;
      if (r.bedtimeReadyAt !== null && nowMs - r.bedtimeReadyAt <= ROUTINE_BEDTIME_STALE_MS) {
        tags.add("routine.bedtime");
      }
      if (r.lowBatteryAt !== null && nowMs - r.lowBatteryAt <= ROUTINE_BATTERY_STALE_MS) {
        tags.add("routine.low_battery");
      }
    }

    if (
      cfg.presence.enabled &&
      this.snapshot.presence &&
      this.snapshot.presence.state === "active" &&
      nowMs - this.snapshot.presence.updatedAt <= PRESENCE_STALE_MS
    ) {
      const act = this.snapshot.presence.activity;
      if (act === "reading" || act === "listening" || act === "writing") {
        activities.add(act);
      }
    }

    if (
      cfg.weather.enabled &&
      this.snapshot.weather &&
      nowMs - this.snapshot.weather.updatedAt <= WEATHER_STALE_MS
    ) {
      const w = this.snapshot.weather;
      const cond = `${w.conditionLabel} ${w.lastChanges.join(" ")}`.toLowerCase();
      if (/雨|rain|storm|shower/.test(cond)) tags.add("weather.rain");
      if (/雪|snow/.test(cond)) tags.add("weather.snow");
      if (w.temperatureC <= 5 || /寒|冷|降温|cold_drop/.test(cond)) tags.add("weather.cold");
      if (w.temperatureC >= 33 || /热|高温|酷暑|heat/.test(cond)) tags.add("weather.hot");
    }

    let habitObservationLine: string | null = null;
    if (cfg.habit.enabled) {
      const profile = this.getHabitProfile();
      if (profile) {
        const tz = this.deps.getConfig().timezone;
        const calendarOverrides = loadCalendarOverridesSync(this.deps.dataDir, this.deps.logger);
        const dev = evaluateHabitDeviation({
          profile,
          db: this.deps.db,
          snapshot: this.snapshot,
          nowMs,
          timeZone: tz,
          region: cfg.ambient.region,
          calendarOverrides,
        });
        if (dev.lateUpMin !== null) tags.add("habit.stay_up_late");
        if (dev.unusuallyQuietWindow !== null) tags.add("habit.unusually_quiet");
        habitObservationLine = dev.observationLine;
      }
    }

    const line = this.buildContextLine(opts, habitObservationLine);
    const summary = line
      ? line.replace(/^<perception>|<\/perception>$/g, "").trim() || null
      : null;

    return {
      activities: Array.from(activities).sort(),
      perceptionTags: Array.from(tags).sort(),
      perceptionSummary: summary,
    };
  }

  /** 读取透明感知账本（供 GET /api/v1/perception/ledger 展示） */
  getLedger(opts?: { limit?: number; triggerCount?: number }): PerceptionLedgerView {
    const cfg = this.getConfig();
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
    const rows = this.deps.db
      .query(
        `SELECT id, domain, event_type, summary, payload, source, created_at
         FROM perception_events
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{
      id: string;
      domain: PerceptionDomain;
      event_type: string;
      summary: string;
      payload: string;
      source: string;
      created_at: number;
    }>;

    const countRows = this.deps.db
      .query(`SELECT domain, COUNT(*) AS n FROM perception_events GROUP BY domain`)
      .all() as Array<{ domain: PerceptionDomain; n: number }>;
    const counts: Record<PerceptionDomain, number> = {
      desk: 0,
      place: 0,
      phone: 0,
      weather: 0,
      music: 0,
      routine: 0,
      ambient: 0,
      presence: 0,
      calendar_busy: 0,
      habit: 0,
    };
    for (const r of countRows) {
      if (r.domain in counts) counts[r.domain] = r.n;
    }

    const recentEvents: PerceptionLedgerEntry[] = rows.map((r) => {
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(r.payload) as Record<string, unknown>;
      } catch {
        payload = {};
      }
      return {
        id: r.id,
        domain: r.domain,
        eventType: r.event_type,
        summary: r.summary,
        payload,
        source: r.source,
        createdAt: r.created_at,
      };
    });

    const customCategories = cfg.desk.appCategories;
    const unclassifiedDeskApps: UnclassifiedDeskApp[] = Array.from(
      this.unclassifiedDeskApps.values(),
    )
      .filter(
        (item) =>
          item.count >= UNCLASSIFIED_MIN_HITS &&
          !isSystemIgnoredDeskApp(item.appName) &&
          !lookupCustomDeskCategory(item.appName, customCategories) &&
          classifyDeskApp(item.appName, customCategories) === "other",
      )
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
      .slice(0, UNCLASSIFIED_MAX_ITEMS);

    return {
      enabled: cfg.enabled,
      sources: {
        desk: cfg.enabled && cfg.desk.enabled,
        place: cfg.enabled && cfg.place.enabled,
        phone: cfg.enabled && cfg.phone.enabled,
        weather: cfg.enabled && cfg.weather.enabled,
        music: cfg.enabled && cfg.music.enabled,
        routine: cfg.enabled && cfg.routine.enabled,
        ambient: cfg.enabled && cfg.ambient.enabled,
        presence: cfg.enabled && cfg.presence.enabled,
        calendar_busy: cfg.enabled && cfg.calendarBusy.enabled,
        habit: cfg.enabled && cfg.habit.enabled,
      },
      snapshot: this.getSnapshot(),
      habitProfile: cfg.enabled && cfg.habit.enabled ? this.getHabitProfile() : null,
      counts,
      recentEvents,
      unclassifiedDeskApps,
      ...(opts?.triggerCount !== undefined ? { triggerCount: opts.triggerCount } : {}),
    };
  }

  /** 按域一键彻底擦除透明感知账本（擦除权永久归用户） */
  async clearLedger(scope: PerceptionLedgerScope): Promise<{ deletedCount: number }> {
    const domains: PerceptionDomain[] =
      scope === "all"
        ? [
            "desk",
            "place",
            "phone",
            "weather",
            "music",
            "routine",
            "ambient",
            "presence",
            "calendar_busy",
            "habit",
          ]
        : scope === "mobile"
          ? ["place", "phone", "routine"]
          : [scope];

    const placeholders = domains.map(() => "?").join(", ");
    const res = this.deps.db
      .query(`DELETE FROM perception_events WHERE domain IN (${placeholders})`)
      .run(...domains);

    for (const d of domains) {
      if (d === "habit") continue;
      if (d === "calendar_busy") {
        this.snapshot.calendarBusy = null;
      } else {
        this.snapshot[d] = null;
      }
    }
    this.persistSnapshot();
    if (scope === "desk" || scope === "all") {
      this.unclassifiedDeskApps.clear();
      this.persistUnclassified();
    }
    if (scope === "habit" || scope === "all") {
      const clearedAt = this.deps.clock.now();
      this.habitClearedAtMs = clearedAt;
      this.cachedHabitProfile = null;
      this.habitState = { ...EMPTY_HABIT_TRIGGER_STATE };
      this.deps.cursors.setCursor(CURSOR_HABIT_PROFILE, "");
      this.deps.cursors.setCursor(CURSOR_HABIT_STATE, "");
      this.deps.cursors.setCursor(CURSOR_HABIT_CLEARED_AT, String(clearedAt));
    }

    if (scope === "all") {
      const logPath = path.join(this.deps.dataDir, "logs", "perception.jsonl");
      await fs.rm(logPath, { force: true }).catch(() => {});
      await fs.rm(`${logPath}.1`, { force: true }).catch(() => {});
    }

    return { deletedCount: Number(res.changes ?? 0) };
  }
}
