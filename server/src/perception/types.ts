/**
 * 伴生余光感知核心类型定义（仅依赖纯类型，零反向依赖）。
 * 严守 C5.2 与 NG-6：只表达客观状态与变化边沿，绝不包含 GPS 轨迹、窗口标题或管家式规则。
 */

export type PerceptionDomain = "desk" | "place" | "phone" | "weather";

export type PerceptionLedgerScope = PerceptionDomain | "mobile" | "all";

export type DeskState = "active" | "idle" | "locked";

export type DeskAppCategory =
  | "coding"
  | "meeting"
  | "browser"
  | "media"
  | "chat"
  | "writing"
  | "other";

export type WeatherConditionGroup = "clear" | "cloudy" | "fog" | "rain" | "snow" | "storm";

export type WeatherChangeKind =
  | "rain"
  | "snow"
  | "storm"
  | "temp_drop"
  | "temp_rise"
  | "wind"
  | "extreme"
  | "clear";

export type PerceptionSignalKind =
  | "place.entered"
  | "place.left"
  | "desk.locked"
  | "desk.unlocked"
  | "desk.idle"
  | "desk.active_streak"
  | "weather.changed"
  | "phone.focus_started"
  | "phone.focus_ended";

export interface DeskSample {
  /** 系统键鼠无操作秒数（>= 0） */
  idleSec: number;
  /** 屏幕是否已锁定 */
  locked: boolean;
  /** 前台应用展示名（仅应用名，绝不含窗口标题或 URL） */
  appName?: string | null;
  /** 可选调用方显式指定的粗分类 */
  category?: DeskAppCategory;
  /** 上报来源 */
  source?: "local_mac" | "client";
}

export interface DeskSnapshot {
  state: DeskState;
  idleSec: number;
  appName: string | null;
  category: DeskAppCategory;
  /** 本段连续活跃起始时间（Unix ms） */
  streakStartedAt: number | null;
  /** 当前连续活跃分钟数（非 active 时为 0） */
  activeStreakMin: number;
  /** 本段连续活跃内各类别命中采样次数（用于计算主活动类别，防止查 1 分钟文档打断写代码统计） */
  streakCategoryCounts: Partial<Record<DeskAppCategory, number>>;
  /** 本段连续活跃的主活动类别 */
  dominantCategory: DeskAppCategory;
  /** 最近一次活跃时间戳 */
  lastActiveAt: number | null;
  /** 最近一段完整活跃持续了多少分钟（供 locked / idle 的 fromBusyMin 判定） */
  lastBusyMin: number;
  /** 最近一段活跃结束时间戳 */
  lastBusyEndedAt: number | null;
  /** 当前状态起始时间戳 */
  stateSinceAt: number;
  /** 最近采样时间戳 */
  updatedAt: number;
}

export interface PlaceSnapshot {
  /** 归一化语义地点标识（如 home / work / out / transit 或自定义短标签） */
  value: string;
  /** 展示用可读标签（如 在家 / 公司 / 外出） */
  label: string;
  previousValue: string | null;
  enteredAt: number;
  updatedAt: number;
  source: string;
}

export interface PhoneSnapshot {
  /** 归一化手机专注态（off / work / driving / sleep / personal / dnd 等） */
  focus: string;
  label: string;
  previousFocus: string | null;
  changedAt: number;
  updatedAt: number;
  source: string;
}

export interface WeatherSnapshot {
  locationLabel: string;
  temperatureC: number;
  apparentTempC: number;
  weatherCode: number;
  conditionLabel: string;
  conditionGroup: WeatherConditionGroup;
  windSpeedKmh: number;
  precipitationMm: number;
  /** 相比约 24 小时前的温度变化（正=升温，负=降温） */
  tempDelta24hC: number | null;
  /** 最近一次检测到的显著变化类别 */
  lastChanges: WeatherChangeKind[];
  updatedAt: number;
}

export interface PerceptionSnapshot {
  desk: DeskSnapshot | null;
  place: PlaceSnapshot | null;
  phone: PhoneSnapshot | null;
  weather: WeatherSnapshot | null;
}

/** 归一化感知信号事件（供 schedule.triggers 判定器与调试日志消费） */
export interface PerceptionSignalEvent {
  id: string;
  domain: PerceptionDomain;
  eventType: PerceptionSignalKind;
  /** 一句客观中文事实摘要（供日志、账本与 wake 上下文） */
  summary: string;
  /** 归一化语义值（如 home / work / coding / rain） */
  value?: string;
  previousValue?: string | null;
  /** 连续时长或空闲时长（分钟） */
  minutes?: number;
  /** 锁屏/空闲之前刚结束的那段连续忙碌时长（分钟） */
  fromBusyMin?: number;
  /** 当前前台应用类别 */
  category?: DeskAppCategory;
  /** 本段连续活跃的主活动类别 */
  dominantCategory?: DeskAppCategory;
  /** 天气剧变类型列表 */
  weatherKinds?: WeatherChangeKind[];
  /** 是否属于连续状态心跳评估（如 desk.active_streak），不重复刷进账本历史 */
  ephemeral?: boolean;
  source: string;
  at: number;
}

export interface PerceptionLedgerEntry {
  id: string;
  domain: PerceptionDomain;
  eventType: string;
  summary: string;
  payload: Record<string, unknown>;
  source: string;
  createdAt: number;
}

export interface PerceptionLedgerView {
  enabled: boolean;
  sources: {
    desk: boolean;
    place: boolean;
    phone: boolean;
    weather: boolean;
  };
  snapshot: PerceptionSnapshot;
  counts: Record<PerceptionDomain, number>;
  recentEvents: PerceptionLedgerEntry[];
  triggerCount?: number;
}

export class PerceptionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number = 400,
  ) {
    super(message);
  }
}
