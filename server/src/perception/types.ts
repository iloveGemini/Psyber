/**
 * 伴生余光感知核心类型定义（仅依赖纯类型，零反向依赖）。
 * 严守 C5.2 与 NG-6：只表达客观状态与变化边沿，绝不包含 GPS 轨迹、窗口标题、日历明细或管家式规则。
 */

export type PerceptionDomain =
  | "desk"
  | "place"
  | "phone"
  | "weather"
  | "music"
  | "routine"
  | "ambient"
  | "presence"
  | "calendar_busy"
  | "habit";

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
  | "clear"
  | "aqi_bad";

export type PerceptionSignalKind =
  | "place.entered"
  | "place.left"
  | "desk.locked"
  | "desk.unlocked"
  | "desk.idle"
  | "desk.active_streak"
  | "desk.call_started"
  | "desk.call_ended"
  | "weather.changed"
  | "phone.focus_started"
  | "phone.focus_ended"
  | "music.started"
  | "music.stopped"
  | "routine.woke_up"
  | "routine.bedtime_ready"
  | "routine.low_battery"
  | "ambient.timezone_changed"
  | "calendar.busy_started"
  | "calendar.busy_ended"
  | "habit.stay_up_late"
  | "habit.unusually_quiet"
  | "habit.first_active";

export interface DeskSample {
  /** 系统键鼠无操作秒数（>= 0） */
  idleSec: number;
  /** 屏幕是否已锁定 */
  locked: boolean;
  /** 前台应用展示名（可选；仅应用名，绝不含窗口标题或 URL；客户端可本地脱敏留空） */
  appName?: string | null;
  /** 可选调用方显式指定的粗分类 */
  category?: DeskAppCategory;
  /** 是否检测到麦克风或摄像头正在被通话/会议占用（仅布尔值，不碰音视频流） */
  inCall?: boolean;
  /** 可选上报设备短 ID（用于多设备仲裁） */
  deviceId?: string | null;
  /** 可选上报设备平台（如 macos / windows） */
  devicePlatform?: string | null;
  /** 上报来源 */
  source?: string;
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
  /** 非影音段内短暂切到 media 的起始时刻（连续 >= 3m 才切段，防查 1 分钟视频误打断开发） */
  pendingMediaSinceAt?: number | null;
  /** 影音段内短暂切到非 media 的起始时刻（连续 >= 3m 才切段，防回 1 分钟消息误打断追剧） */
  pendingNonMediaSinceAt?: number | null;
  /** 最近一次活跃时间戳（按真实最后键鼠输入时刻估算：nowMs - idleSec * 1000） */
  lastActiveAt: number | null;
  /** 最近一段完整活跃持续了多少分钟（供 locked / idle 的 fromBusyMin 判定） */
  lastBusyMin: number;
  /** 最近一段活跃结束时间戳 */
  lastBusyEndedAt: number | null;
  /** 当前状态起始时间戳 */
  stateSinceAt: number;
  /** 当前是否处于麦克风/摄像头通话或会议占用状态 */
  inCall?: boolean;
  /** 上报来源标识（如 local_mac / client:macos） */
  source?: string;
  /** 上报设备短 ID */
  deviceId?: string | null;
  /** 上报设备平台 */
  devicePlatform?: string | null;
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
  /** 当地 US AQI 空气质量指数（可选，来自 Open-Meteo Air Quality） */
  usAqi?: number | null;
  /** 当日日出时刻（HH:mm，可选） */
  sunrise?: string | null;
  /** 当日日落时刻（HH:mm，可选） */
  sunset?: string | null;
  /** 最近一次检测到的显著变化类别 */
  lastChanges: WeatherChangeKind[];
  updatedAt: number;
}

export interface MusicSnapshot {
  state: "playing" | "stopped";
  title: string | null;
  artist: string | null;
  changedAt: number;
  updatedAt: number;
  source: string;
}

export type RoutineEventValue = "woke_up" | "bedtime_ready" | "low_battery" | "sleep_summary";

export interface RoutineSnapshot {
  /** 最近一次起床信号时间 */
  wokeUpAt: number | null;
  /** 最近一次睡前准备（如深夜插电）时间 */
  bedtimeReadyAt: number | null;
  /** 最近一次低电量边沿时间与电量 */
  lowBatteryAt: number | null;
  lowBatteryPct: number | null;
  /** 最近一次昨晚睡眠粗档位摘要 */
  sleepSummary: {
    hours: number | null;
    quality: "short" | "normal" | "long" | null;
    label: string;
    reportedAt: number;
  } | null;
  updatedAt: number;
  source: string;
}

export interface AmbientSnapshot {
  /** 客户端最近上报的 IANA 时区名 */
  clientTimezone: string | null;
  previousTimezone: string | null;
  timezoneChangedAt: number | null;
  updatedAt: number;
  source: string;
}

export type PresenceActivity = "reading" | "listening" | "writing";

export interface PresenceSnapshot {
  state: "active" | "background";
  platform: string;
  deviceId: string | null;
  /** 可选：用户在 Psyber 内部正在进行的轻量活动（看书 / 听歌 / 写东西） */
  activity?: PresenceActivity | null;
  /** 可选：活动简短补充（如书名、曲目或书桌/抽屉） */
  activityDetail?: string | null;
  updatedAt: number;
}

export interface CalendarBusyWindow {
  startMs: number;
  endMs: number;
}

export interface CalendarBusySnapshot {
  /** 客户端本地剥光详情后上报的纯忙闲区间（已排序合并） */
  windows: CalendarBusyWindow[];
  /** 上一次状态评估是否处于忙碌中 */
  inBusy: boolean;
  /** 当前或最近结束忙碌区间的截止时间 */
  currentWindowEndMs: number | null;
  /** 最近一次结束忙碌的时间戳 */
  lastBusyEndedAt: number | null;
  updatedAt: number;
  source: string;
}

export interface PerceptionSnapshot {
  desk: DeskSnapshot | null;
  place: PlaceSnapshot | null;
  phone: PhoneSnapshot | null;
  weather: WeatherSnapshot | null;
  music: MusicSnapshot | null;
  routine: RoutineSnapshot | null;
  ambient: AmbientSnapshot | null;
  presence: PresenceSnapshot | null;
  calendarBusy: CalendarBusySnapshot | null;
}

/** 归一化感知信号事件（供 schedule.triggers 判定器与调试日志消费） */
export interface PerceptionSignalEvent {
  id: string;
  domain: PerceptionDomain;
  eventType: PerceptionSignalKind;
  /** 一句客观中文事实摘要（供日志、账本与 wake 上下文） */
  summary: string;
  /** 归一化语义值（如 home / work / coding / rain / playing / woke_up） */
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

export interface UnclassifiedDeskApp {
  appName: string;
  count: number;
  lastSeenAt: number;
}

export type HabitBucketKey = "workday" | "offday";
export type HabitDataBasis = "desk_and_chat" | "chat_only";
export type HabitConfidence = "high" | "medium" | "low" | "insufficient";

export interface HabitTimeRange {
  /** 相对本地 04:00 逻辑日界的第 25 百分位分钟数（0..1439） */
  p25Min: number;
  /** 相对本地 04:00 逻辑日界的中位数分钟数（0..1439） */
  medianMin: number;
  /** 相对本地 04:00 逻辑日界的第 75 百分位分钟数（0..1439） */
  p75Min: number;
  /** 四分位距跨度（分钟）；> 180 时整项置 null */
  iqrMin: number;
  /** 人类可读区间 [p25, p75]，如 ["08:30", "09:45"] */
  rangeLabel: [string, string];
}

export interface HabitPeakWindow {
  /** 窗口起点（相对本地 04:00 逻辑分钟） */
  startLogicalMin: number;
  /** 窗口终点（相对本地 04:00 逻辑分钟） */
  endLogicalMin: number;
  /** 人类可读区间，如 "21:00–23:00" */
  label: string;
  /** 样本天命中比例（0..1） */
  hitRatio: number;
}

export interface HabitBucketStats {
  bucket: HabitBucketKey;
  windowDays: number;
  minSampleDays: number;
  sampleDays: number;
  confidence: HabitConfidence;
  /** 典型开始活跃时段（IQR > 180 或样本不足时为 null） */
  activeStartMin: HabitTimeRange | null;
  /** 典型最后活跃时段（IQR > 180 或样本不足时为 null） */
  activeEndMin: HabitTimeRange | null;
  /** 高频互动时段窗（已排除主动唤醒后 30m 首条用户回复） */
  peakChatWindows: HabitPeakWindow[];
}

export interface HabitProfileSummary {
  updatedAt: number;
  timeZone: string;
  dataBasis: HabitDataBasis;
  workday: HabitBucketStats;
  offday: HabitBucketStats;
}

export interface PerceptionLedgerView {
  enabled: boolean;
  sources: {
    desk: boolean;
    place: boolean;
    phone: boolean;
    weather: boolean;
    music: boolean;
    routine: boolean;
    ambient: boolean;
    presence: boolean;
    calendar_busy: boolean;
    habit: boolean;
  };
  snapshot: PerceptionSnapshot;
  habitProfile?: HabitProfileSummary | null;
  counts: Record<PerceptionDomain, number>;
  recentEvents: PerceptionLedgerEntry[];
  unclassifiedDeskApps?: UnclassifiedDeskApp[];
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
