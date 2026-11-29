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
import { ulid } from "../core/ulid.ts";
import {
  DESK_CATEGORY_LABELS,
  classifyDeskApp,
  isPsyberSelfApp,
  sampleMacDesk,
} from "./desk_mac.ts";
import {
  PerceptionError,
  type DeskAppCategory,
  type DeskSample,
  type DeskSnapshot,
  type PerceptionDomain,
  type PerceptionLedgerEntry,
  type PerceptionLedgerScope,
  type PerceptionLedgerView,
  type PerceptionSignalEvent,
  type PerceptionSnapshot,
  type PhoneSnapshot,
  type PlaceSnapshot,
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
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const DESK_STALE_MS = 15 * 60_000;
const PLACE_STALE_MS = 48 * 3600_000;
const PHONE_STALE_MS = 18 * 3600_000;
const WEATHER_STALE_MS = 6 * 3600_000;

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

const PLACE_ALIASES: Record<string, { value: string; label: string }> = {
  home: { value: "home", label: "在家" },
  家: { value: "home", label: "在家" },
  在家: { value: "home", label: "在家" },
  work: { value: "work", label: "公司" },
  office: { value: "work", label: "公司" },
  公司: { value: "work", label: "公司" },
  办公室: { value: "work", label: "公司" },
  out: { value: "out", label: "外出" },
  outside: { value: "out", label: "外出" },
  外出: { value: "out", label: "外出" },
  外面: { value: "out", label: "外出" },
  transit: { value: "transit", label: "路上" },
  commute: { value: "transit", label: "路上" },
  路上: { value: "transit", label: "路上" },
  通勤: { value: "transit", label: "路上" },
};

const PHONE_FOCUS_ALIASES: Record<string, { value: string; label: string }> = {
  off: { value: "off", label: "未开启专注" },
  none: { value: "off", label: "未开启专注" },
  关闭: { value: "off", label: "未开启专注" },
  work: { value: "work", label: "工作专注" },
  工作: { value: "work", label: "工作专注" },
  driving: { value: "driving", label: "驾驶专注" },
  驾驶: { value: "driving", label: "驾驶专注" },
  开车: { value: "driving", label: "驾驶专注" },
  sleep: { value: "sleep", label: "睡眠专注" },
  睡眠: { value: "sleep", label: "睡眠专注" },
  personal: { value: "personal", label: "个人专注" },
  个人: { value: "personal", label: "个人专注" },
  dnd: { value: "dnd", label: "勿扰" },
  勿扰: { value: "dnd", label: "勿扰" },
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
}

function normalizeSemanticPlace(raw: string, customLabel?: string): { value: string; label: string } {
  const cleaned = raw.trim().slice(0, 32);
  if (!cleaned) {
    throw new PerceptionError("INVALID_VALUE", "place 上报缺少地点 value（如 home / work / out）");
  }
  const hit = PLACE_ALIASES[cleaned.toLowerCase()] ?? PLACE_ALIASES[cleaned];
  if (hit) {
    return {
      value: hit.value,
      label: customLabel?.trim().slice(0, 24) || hit.label,
    };
  }
  const normalized = cleaned.toLowerCase().replace(/\s+/g, "_");
  return {
    value: normalized,
    label: customLabel?.trim().slice(0, 24) || cleaned,
  };
}

function normalizePhoneFocus(raw: string, customLabel?: string): { value: string; label: string } {
  const cleaned = raw.trim().slice(0, 32);
  if (!cleaned) {
    throw new PerceptionError("INVALID_VALUE", "phone 上报缺少专注态 value（如 work / driving / off）");
  }
  const hit = PHONE_FOCUS_ALIASES[cleaned.toLowerCase()] ?? PHONE_FOCUS_ALIASES[cleaned];
  if (hit) {
    return {
      value: hit.value,
      label: customLabel?.trim().slice(0, 24) || hit.label,
    };
  }
  const normalized = cleaned.toLowerCase().replace(/\s+/g, "_");
  return {
    value: normalized,
    label: customLabel?.trim().slice(0, 24) || cleaned,
  };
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

/**
 * 伴生余光感知中心（仅依赖 core/ 与 SQLite 独立表 perception_events）：
 * - 严格遵守用户 perception 采集上限开关（未开不采不存）；
 * - 只产客观状态快照与变化边沿，绝不内置管家式自动提醒规则；
 * - 全量边沿与触发器判定写入 <dataDir>/logs/perception.jsonl 供离线调试；
 * - 账本独立存 perception_events，支持按域一键彻底擦除。
 */
export class PerceptionHub {
  private snapshot: PerceptionSnapshot;
  private cachedWeatherGeo: ResolvedWeatherGeo | null = null;
  private deskTimer: ReturnType<typeof setInterval> | null = null;
  private weatherTimer: ReturnType<typeof setInterval> | null = null;
  private deskInFlight = false;
  private weatherInFlight = false;
  private stopped = false;

  constructor(private readonly deps: PerceptionHubDeps) {
    this.snapshot = this.loadSnapshotFromCursor();
    this.cachedWeatherGeo = this.loadGeoFromCursor();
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
    return out;
  }

  getSnapshot(): PerceptionSnapshot {
    return {
      desk: this.snapshot.desk ? { ...this.snapshot.desk } : null,
      place: this.snapshot.place ? { ...this.snapshot.place } : null,
      phone: this.snapshot.phone ? { ...this.snapshot.phone } : null,
      weather: this.snapshot.weather ? { ...this.snapshot.weather } : null,
    };
  }

  private loadSnapshotFromCursor(): PerceptionSnapshot {
    const raw = this.deps.cursors.getCursor(CURSOR_STATE);
    if (!raw) return { desk: null, place: null, phone: null, weather: null };
    try {
      const parsed = JSON.parse(raw) as Partial<PerceptionSnapshot>;
      return {
        desk: parsed.desk ?? null,
        place: parsed.place ?? null,
        phone: parsed.phone ?? null,
        weather: parsed.weather ?? null,
      };
    } catch {
      return { desk: null, place: null, phone: null, weather: null };
    }
  }

  private persistSnapshot(): void {
    this.deps.cursors.setCursor(CURSOR_STATE, JSON.stringify(this.snapshot));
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

    if (cfg.desk.enabled) {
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
  }

  stop(): void {
    this.stopped = true;
    this.stopTimers();
  }

  /** 轮询一次本机桌面状态并处理边沿事件 */
  async pollDesk(): Promise<PerceptionSignalEvent[]> {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.desk.enabled || this.deskInFlight) return [];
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
    const category: DeskAppCategory =
      sample.category && VALID_DESK_CATEGORIES.has(sample.category)
        ? sample.category
        : classifyDeskApp(appName);
    const source = sample.source ?? "local_mac";
    const prev = this.snapshot.desk;
    const graceMs = cfg.desk.streakGraceMin * 60_000;
    // 防合盖休眠或隔夜重启导致 active_streak 虚高：相邻两次采样断档超上限即视为新一段活跃
    const maxSampleGapMs = Math.max(graceMs, cfg.desk.pollIntervalSec * 2_000 + 30_000);

    let streakStartedAt = prev?.streakStartedAt ?? null;
    let streakCategoryCounts: Partial<Record<DeskAppCategory, number>> = {
      ...(prev?.streakCategoryCounts ?? {}),
    };
    let activeStreakMin = 0;
    let lastActiveAt = prev?.lastActiveAt ?? null;
    let lastBusyMin = prev?.lastBusyMin ?? 0;
    let lastBusyEndedAt = prev?.lastBusyEndedAt ?? null;
    let stateSinceAt = prev && prev.state === nextState ? prev.stateSinceAt : nowMs;

    if (nextState === "active") {
      if (
        prev?.state === "active" &&
        prev.streakStartedAt !== null &&
        prev.lastActiveAt !== null &&
        nowMs - prev.lastActiveAt <= maxSampleGapMs
      ) {
        streakStartedAt = prev.streakStartedAt;
      } else if (
        prev &&
        prev.state !== "active" &&
        prev.streakStartedAt !== null &&
        prev.lastActiveAt !== null &&
        nowMs - prev.lastActiveAt <= graceMs
      ) {
        // 容错窗内恢复活跃（如倒水/短暂锁屏后回来），延续同一段专注计数
        streakStartedAt = prev.streakStartedAt;
      } else {
        streakStartedAt = nowMs;
        streakCategoryCounts = {};
      }
      streakCategoryCounts[category] = (streakCategoryCounts[category] ?? 0) + 1;
      activeStreakMin = Math.max(0, Math.floor((nowMs - streakStartedAt) / 60_000));
      lastActiveAt = nowMs;
    } else {
      // 从活跃转入 idle / locked 时定格刚刚结束的那段忙碌时长（扣除已空闲时长或休眠断档）
      if (prev?.state === "active") {
        const sampleGapExceeded =
          prev.lastActiveAt !== null && nowMs - prev.lastActiveAt > maxSampleGapMs;
        const rawEndMs = sampleGapExceeded
          ? prev.lastActiveAt!
          : Math.min(nowMs - idleSec * 1000, nowMs);
        const activeEndMs =
          prev.streakStartedAt !== null ? Math.max(prev.streakStartedAt, rawEndMs) : rawEndMs;
        lastBusyMin =
          prev.streakStartedAt !== null
            ? Math.max(
                prev.activeStreakMin,
                Math.floor(Math.max(0, activeEndMs - prev.streakStartedAt) / 60_000),
              )
            : prev.activeStreakMin;
        lastBusyEndedAt = activeEndMs;
      } else if (lastBusyEndedAt !== null && nowMs - lastBusyEndedAt > graceMs * 3) {
        // 久未活跃则清掉历史连续计数
        streakStartedAt = null;
        streakCategoryCounts = {};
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
      lastActiveAt,
      lastBusyMin,
      lastBusyEndedAt,
      stateSinceAt,
      updatedAt: nowMs,
    };
    this.snapshot.desk = nextDesk;
    this.persistSnapshot();

    const signals: PerceptionSignalEvent[] = [];
    const recentBusyMin =
      lastBusyEndedAt !== null && nowMs - lastBusyEndedAt <= graceMs * 2 ? lastBusyMin : 0;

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
      const catLabel = DESK_CATEGORY_LABELS[dominantCategory] ?? dominantCategory;
      signals.push({
        id: ulid(nowMs),
        domain: "desk",
        eventType: "desk.active_streak",
        summary: `连续使用电脑已约 ${formatDurationMinutes(activeStreakMin)}（主要为${catLabel}）`,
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
      if (prev) {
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
      signals.push({
        id: ulid(nowMs + 1),
        domain: "place",
        eventType: "place.entered",
        summary: `到达「${label}」`,
        value,
        previousValue: prev?.value ?? null,
        source,
        at: nowMs,
      });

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
      const events = await this.ingestDeskSample({
        idleSec,
        locked,
        appName,
        ...(category ? { category } : {}),
        source: "client",
      });
      return { recorded: true, changed: events.some((e) => !e.ephemeral), events };
    }

    throw new PerceptionError(
      "INVALID_SENSOR",
      `不支持的感知类型「${sensor || "空"}」（仅支持 place / phone / desk）`,
      400,
    );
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
    const cfg = this.getConfig();
    if (!cfg.enabled) return null;
    const nowMs = this.deps.clock.now();
    const tz = this.deps.getConfig().timezone;
    const parts: string[] = [];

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

    if (cfg.desk.enabled && this.snapshot.desk && nowMs - this.snapshot.desk.updatedAt <= DESK_STALE_MS) {
      const d = this.snapshot.desk;
      const suppressSelfActive =
        opts.activeChatRecent && d.state === "active" && isPsyberSelfApp(d.appName);
      if (!suppressSelfActive) {
        if (d.state === "locked") {
          parts.push("桌面：已锁屏");
        } else if (d.state === "idle") {
          parts.push(`桌面：空闲约 ${Math.max(1, Math.floor(d.idleSec / 60))} 分钟`);
        } else {
          const catLabel = DESK_CATEGORY_LABELS[d.dominantCategory] ?? d.dominantCategory;
          const streakStr =
            d.activeStreakMin >= 10
              ? `连续活跃约 ${formatDurationMinutes(d.activeStreakMin)}`
              : "活跃中";
          parts.push(`桌面：${streakStr}（${catLabel}）`);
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
      parts.push(`天气：${w.locationLabel} ${w.conditionLabel} ${w.temperatureC}°C${changeSuffix}`);
    }

    if (parts.length === 0) return null;
    return `<perception>${parts.join(" · ")}</perception>`;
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

    return {
      enabled: cfg.enabled,
      sources: {
        desk: cfg.enabled && cfg.desk.enabled,
        place: cfg.enabled && cfg.place.enabled,
        phone: cfg.enabled && cfg.phone.enabled,
        weather: cfg.enabled && cfg.weather.enabled,
      },
      snapshot: this.getSnapshot(),
      counts,
      recentEvents,
      ...(opts?.triggerCount !== undefined ? { triggerCount: opts.triggerCount } : {}),
    };
  }

  /** 按域一键彻底擦除透明感知账本（擦除权永久归用户） */
  async clearLedger(scope: PerceptionLedgerScope): Promise<{ deletedCount: number }> {
    const domains: PerceptionDomain[] =
      scope === "all"
        ? ["desk", "place", "phone", "weather"]
        : scope === "mobile"
          ? ["place", "phone"]
          : [scope];

    const placeholders = domains.map(() => "?").join(", ");
    const res = this.deps.db
      .query(`DELETE FROM perception_events WHERE domain IN (${placeholders})`)
      .run(...domains);

    for (const d of domains) {
      this.snapshot[d] = null;
    }
    this.persistSnapshot();

    if (scope === "all") {
      const logPath = path.join(this.deps.dataDir, "logs", "perception.jsonl");
      await fs.rm(logPath, { force: true }).catch(() => {});
      await fs.rm(`${logPath}.1`, { force: true }).catch(() => {});
    }

    return { deletedCount: Number(res.changes ?? 0) };
  }
}
