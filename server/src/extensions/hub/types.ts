/** 架子作品大类：影视、音乐与书房 */
export type HubItemKind = "screen" | "music" | "book";
/** 正式开放给 API 与界面的品类 */
export const HUB_ACTIVE_KINDS: readonly HubItemKind[] = ["screen", "music", "book"] as const;
export const HUB_ALL_KINDS: readonly HubItemKind[] = ["screen", "music", "book"] as const;
export type HubMusicType = "track" | "album" | "playlist";
export const HUB_MUSIC_TYPES: readonly HubMusicType[] = ["track", "album", "playlist"] as const;

export type HubActor = "user" | "resident";
export type HubParticipantStatus = "want" | "doing" | "done" | "paused" | "dropped";
export type HubParticipantMode = "solo" | "together";
export type HubStance = "loved" | "liked" | "mixed" | "meh";
export type HubNoteType = "excerpt" | "note";
export type HubEnrichStatus = "none" | "pending" | "done" | "not_found" | "failed" | "no_key";
export type HubPlotSource = "cinema_digest" | "cinema_concat";
export type HubActivityPlotStatus = "none" | "scheduled" | "done" | "empty" | "failed";

/** 按品类区分的状态文案字典（book 已预留，下一轮直接复用） */
export const HUB_STATUS_LABELS_BY_KIND: Record<HubItemKind, Record<HubParticipantStatus, string>> = {
  screen: {
    want: "想看",
    doing: "在看",
    done: "看过",
    paused: "搁置",
    dropped: "弃坑",
  },
  music: {
    want: "想听",
    doing: "常听",
    done: "听过",
    paused: "搁置",
    dropped: "暂放",
  },
  book: {
    want: "想读",
    doing: "在读",
    done: "读过",
    paused: "搁置",
    dropped: "弃坑",
  },
};

export function getHubStatusLabel(kind: HubItemKind, status: HubParticipantStatus): string {
  return HUB_STATUS_LABELS_BY_KIND[kind]?.[status] ?? status;
}

export function isValidHubKind(v: unknown): v is HubItemKind {
  return typeof v === "string" && (HUB_ALL_KINDS as readonly string[]).includes(v);
}

export function isActiveHubKind(v: unknown): v is HubItemKind {
  return v === "screen" || v === "music" || v === "book";
}

export function isValidHubMusicType(v: unknown): v is HubMusicType {
  return v === "track" || v === "album" || v === "playlist";
}

/** 客观字段名（User 手改后会进入 locked_fields_json，TMDB 补全永不覆盖） */
export type HubEditableObjectiveField =
  | "title"
  | "subtitle"
  | "creator"
  | "year"
  | "overview"
  | "tags"
  | "cover_media_hash"
  | "external_ref";

export const HUB_PARTICIPANT_STATUSES: readonly HubParticipantStatus[] = [
  "want",
  "doing",
  "done",
  "paused",
  "dropped",
] as const;

export const HUB_STANCES: readonly HubStance[] = ["loved", "liked", "mixed", "meh"] as const;

export const HUB_NOTE_TYPES: readonly HubNoteType[] = ["excerpt", "note"] as const;

/** 影视观看来源（Spec 12 §4.2）：记录原生视频 App、用户手填链接或 OpenList 稳定片源路径，供客户端原生拉起 */
export interface HubWatchSource {
  kind: "app" | "url" | "openlist";
  appName?: string | null;
  bundleId?: string | null;
  url?: string | null;
  /** OpenList 稳定网盘路径（电影文件或剧集目录，不落盘时效签名直链） */
  openlistPath?: string | null;
  /** openlistPath 是否指向剧集目录 */
  openlistIsDir?: boolean;
  /** 剧集目录最近一次播放的具体集路径，便于一键续播 */
  openlistLastFile?: string | null;
  updatedAt: number;
  /** 兼容旧字段：只要用户编辑过 url / app 锚点 / openlist 片源即为 true */
  userEdited?: boolean;
  /** 用户手动编辑/补充过网页链接时置 true，自动采集绝不覆盖 */
  urlEdited?: boolean;
  /** 用户手动编辑/锁定过桌面端 appName/bundleId 时置 true，自动采集绝不覆盖 */
  appEdited?: boolean;
}

export interface HubScreenMeta {
  mediaType?: "tv" | "movie";
  tmdbId?: number;
  cast?: string[];
  seasons?: number;
  episodes?: number;
  runtimeMin?: number;
  verifiedCharacters?: string[];
  /** 绑定到此作品的原始剧名/本地文件名别名列表，供伴看与架子长期自动命中 */
  sourceAliases?: string[];
  /** 观看来源（原生视频 App 的 bundleId 与/或用户手填的跨端链接） */
  watchSource?: HubWatchSource;
  [key: string]: unknown;
}

/** 专辑或歌单内单支曲目快照（音频直链不落库，播时经 MusicService 按 id 实时解析） */
export interface HubMusicTrackEntry {
  /** 统一音乐曲目 ID，形如 netease:186016 */
  id: string;
  neteaseId: string;
  title: string;
  artist: string;
  album?: string;
  durationSec?: number;
  coverUrl?: string;
  addedBy?: HubActor;
  addedAt?: number;
}

export interface HubMusicMeta {
  musicType?: HubMusicType;
  source?: "netease";
  neteaseId?: string;
  albumName?: string;
  albumId?: string;
  durationSec?: number;
  trackCount?: number;
  isCustomPlaylist?: boolean;
  tracks?: HubMusicTrackEntry[];
  [key: string]: unknown;
}

export interface HubBookTocEntry {
  title: string;
  chapterIndex: number;
  paraIndex: number;
  depth: number;
}

/** 书脊装帧版式（导入封面时按最左装订边色带识别并持久化） */
export type HubBookSpinePattern =
  | "split_h"
  | "obi"
  | "gradient"
  | "tri_band"
  | "framed"
  | "linen";

export const BOOK_SPINE_STYLE_VERSION = 4;

export interface HubBookSpineStyle {
  /** 算法版本号，升级后旧书自动懒重算 */
  version: number;
  /** 书脊装帧工艺：上下拼色 / 腰封 / 柔美纵向渐变 / 三段 / 精装双框 / 素雅棉麻 */
  pattern: HubBookSpinePattern;
  /** 主色调（或渐变顶部色，#RRGGBB） */
  primaryColor: string;
  /** 次色调（split_h/obi 的另一色段，或 gradient 的中段色） */
  secondaryColor?: string;
  /** 第三色调（gradient 的底部色） */
  tertiaryColor?: string;
  /** 上下分界比例（已避开主书名正中：偏顶 ~0.24 或偏底 ~0.72） */
  splitRatio?: number;
  /** 来源：封面采样或无封面确定性派生 */
  source: "cover_sampled" | "seeded";
}

/** 书房电子书元数据结构（Spec 07 §7.3） */
export interface HubBookMeta {
  format?: "epub" | "txt" | "md";
  hasContent?: boolean;
  chapterCount?: number;
  totalChars?: number;
  sourceHash?: string;
  fileName?: string;
  isbn?: string;
  publisher?: string;
  /** 与正文 spine 解耦的完整目录树（支持同文件 #fragment 子条目定位到具体段落） */
  tocEntries?: HubBookTocEntry[];
  /** 导入或换封面时识别并持久化的书脊配色与装帧配方 */
  spineStyle?: HubBookSpineStyle;
  [key: string]: unknown;
}

export interface HubBookChapterSummary {
  chapterIndex: number;
  title: string;
  charCount: number;
  paraCount: number;
  /** 目录层级深度（0=顶级/卷/篇，1=部/章，2+=节，缺省为 0） */
  depth?: number;
}

export interface HubRecentNoteHint {
  noteId: string;
  anchorOrder: number;
  anchorLabel: string | null;
  chapterIndex?: number;
  paraIndex?: number;
  isReplyToUser: boolean;
  inReadRange: boolean;
  updatedAt: number;
}

export interface HubBookTocView {
  itemId: string;
  title: string;
  format: "epub" | "txt" | "md" | null;
  hasContent: boolean;
  chapterCount: number;
  totalChars: number;
  memoryThreadPath: string | null;
  chapters: HubBookChapterSummary[];
  /** 完整层级目录树（含同文件 #fragment 锚点条目；若未单独存储则由 chapters 映射生成） */
  tocEntries?: HubBookTocEntry[];
  participants: {
    user: { chapterIndex: number; paraIndex: number; status: HubParticipantStatus } | null;
    resident: { chapterIndex: number; paraIndex: number; status: HubParticipantStatus } | null;
  };
  /** 若 TA 在用户已读章节新贴了纸条或接了用户的纸条，透出轻量跳转提醒 */
  recentNoteHint?: HubRecentNoteHint | null;
  /** TA 在用户已读区间内的新批注/接茬列表（供批注栏未读入口与目录/进度条微点使用） */
  recentNoteHints?: HubRecentNoteHint[];
}

export interface HubBookChapterDetail {
  itemId: string;
  chapterIndex: number;
  title: string;
  charCount: number;
  paraCount: number;
  totalChapters: number;
  paragraphs: string[];
  notes: HubNoteView[];
  footnotes?: Record<string, string>;
}

export interface HubBookSearchHit {
  chapterIndex: number;
  chapterTitle: string;
  paraIndex: number;
  snippet: string;
  matchStart: number;
  matchLength: number;
}

export interface HubBookSearchResult {
  itemId: string;
  query: string;
  totalMatches: number;
  truncated: boolean;
  hits: HubBookSearchHit[];
}

export type HubItemMeta = HubScreenMeta & HubMusicMeta & HubBookMeta;

export interface HubMusicSearchCandidate {
  musicType: HubMusicType;
  neteaseId: string;
  title: string;
  artist: string;
  album?: string;
  year?: number;
  durationSec?: number;
  trackCount?: number;
  coverUrl?: string;
  overview?: string;
  tags?: string[];
}

export interface HubMusicLyricsView {
  itemId: string;
  neteaseId: string;
  rawLrc: string | null;
  lines: Array<{ timeSec: number; text: string }>;
}

export interface HubItemRecord {
  id: string;
  kind: HubItemKind;
  title: string;
  subtitle: string | null;
  creator: string | null;
  year: number | null;
  overview: string | null;
  coverMediaHash: string | null;
  coverUrl: string | null;
  tags: string[];
  localPath: string | null;
  externalRef: string | null;
  memoryThreadPath: string | null;
  meta: HubItemMeta;
  matchKey: string;
  lockedFields: string[];
  enrichStatus: HubEnrichStatus;
  enrichedAt: number | null;
  createdBy: HubActor;
  createdAt: number;
  updatedAt: number;
}

export interface HubParticipantRecord {
  itemId: string;
  actor: HubActor;
  status: HubParticipantStatus;
  mode: HubParticipantMode;
  progressUnit: string | null;
  progressValue: number;
  furthestProgressValue: number;
  progressMax: number | null;
  progressLabel: string | null;
  stance: HubStance | null;
  impression: string | null;
  recommendedBy: HubActor | null;
  recommendationNote: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  updatedAt: number;
}

export interface HubNoteRecord {
  id: string;
  itemId: string;
  actor: HubActor;
  noteType: HubNoteType;
  anchorOrder: number;
  anchorLabel: string | null;
  quoteText: string | null;
  body: string;
  spoilerGuard: boolean;
  openedByOtherAt: number | null;
  replyToNoteId: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 经服务端按查看者视角过滤防剧透后的批注视图 */
export interface HubNoteView {
  id: string;
  itemId: string;
  actor: HubActor;
  noteType: HubNoteType;
  anchorOrder: number;
  anchorLabel: string | null;
  spoilerGuard: boolean;
  locked: boolean;
  quoteText: string | null;
  body: string | null;
  openedByOtherAt: number | null;
  replyToNoteId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface HubPlotEntryRecord {
  id: string;
  itemId: string;
  anchorOrder: number;
  anchorLabel: string;
  body: string;
  source: HubPlotSource;
  activitySessionId: string | null;
  createdAt: number;
}

/** 经服务端按查看者视角过滤防剧透后的分集剧情视图 */
export interface HubPlotEntryView {
  id: string;
  itemId: string;
  anchorOrder: number;
  anchorLabel: string;
  source: HubPlotSource;
  activitySessionId: string | null;
  locked: boolean;
  body: string | null;
  createdAt: number;
}

export type HubUnreadReason = "note" | "progress" | "item" | "track";

export interface HubItemSummary {
  item: HubItemRecord;
  participants: {
    user: HubParticipantRecord | null;
    resident: HubParticipantRecord | null;
  };
  noteCount: number;
  plotCount: number;
  hasUnreadUpdate?: boolean;
  unreadReason?: HubUnreadReason;
  recentNoteHint?: HubRecentNoteHint | null;
}

export interface HubItemDetail {
  item: HubItemRecord;
  participants: {
    user: HubParticipantRecord | null;
    resident: HubParticipantRecord | null;
  };
  notes: HubNoteView[];
  plots: HubPlotEntryView[];
}

export interface TmdbSearchCandidate {
  tmdbId: number;
  mediaType: "tv" | "movie";
  title: string;
  originalTitle: string | null;
  year: number | null;
  overview: string | null;
  posterUrl: string | null;
  /** TMDB 搜索接口返回的热度分（可选，供同名/外文别名消歧） */
  popularity?: number;
  /** TMDB 搜索接口返回的评价人数（可选，供同名/外文别名消歧） */
  voteCount?: number;
}

export class HubError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: 400 | 403 | 404 | 409 | 429 | 502 = 400,
  ) {
    super(message);
    this.name = "HubError";
  }
}

export function isValidParticipantStatus(v: unknown): v is HubParticipantStatus {
  return typeof v === "string" && (HUB_PARTICIPANT_STATUSES as readonly string[]).includes(v);
}

export function isValidStance(v: unknown): v is HubStance {
  return typeof v === "string" && (HUB_STANCES as readonly string[]).includes(v);
}

export function isValidNoteType(v: unknown): v is HubNoteType {
  return typeof v === "string" && (HUB_NOTE_TYPES as readonly string[]).includes(v);
}

/** 占位伴看标题（未识别出具体剧名时绝不据此建档） */
const PLACEHOLDER_TITLES = new Set([
  "一起看视频",
  "一起看",
  "独看记录",
  "视频",
  "未命名",
  "默认剧集",
  "视频伴看",
]);

export function isPlaceholderCinemaTitle(raw?: string | null): boolean {
  const t = (raw ?? "").trim();
  if (!t) return true;
  return PLACEHOLDER_TITLES.has(t);
}

/**
 * 归一化作品匹配键：去书名号/引号、转小写、剥除标点与空格，仅保留字母数字与 CJK。
 * 保证《权力的游戏》与「权力的游戏」稳定命中同一作品。
 */
export function normalizeMatchKey(title: string): string {
  return (title ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[《》「」『』【】[\]()（）"'“”‘’`·‧・•.,:;!?！？，。：；\-—_/\\|\s]+/g, "")
    .trim();
}

/**
 * 影视单调进度坐标：
 * progress_value = season * 1_000_000 + episode * 10_000 + clamp(sec, 0..9999)
 * 电影 season=0, episode=0。
 */
export function encodeScreenProgress(season: number, episode: number, sec: number): number {
  const s = Number.isFinite(season) ? Math.max(0, Math.floor(season)) : 0;
  const e = Number.isFinite(episode) ? Math.max(0, Math.floor(episode)) : 0;
  const t = Number.isFinite(sec) ? Math.max(0, Math.min(9999, Math.floor(sec))) : 0;
  return s * 1_000_000 + e * 10_000 + t;
}

export function formatSecToClock(sec?: number | null): string {
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec < 0) return "";
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${String(h).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** 无总时长上下文时的合理单集/单片播放秒数上限（6 小时），防止把现实挂钟时间（如 20:15:33）当成片内进度 */
export const MAX_UNBOUNDED_PLAYBACK_SEC = 6 * 3600;

function parseClockToSec(raw?: string | null): number | undefined {
  if (!raw) return undefined;
  const m = raw.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return undefined;
  if (m[3] !== undefined) {
    const h = Number(m[1]);
    const min = Number(m[2]);
    const sec = Number(m[3]);
    if (min >= 60 || sec >= 60) return undefined;
    return h * 3600 + min * 60 + sec;
  }
  const min = Number(m[1]);
  const sec = Number(m[2]);
  if (sec >= 60) return undefined;
  return min * 60 + sec;
}

function isPlausiblePlaybackSec(sec: number, durationSec?: number): boolean {
  if (!Number.isFinite(sec) || sec < 0) return false;
  if (typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0) {
    return sec <= Math.max(durationSec * 1.15, durationSec + 60);
  }
  return sec < MAX_UNBOUNDED_PLAYBACK_SEC;
}

export interface ParsedScreenProgress {
  season: number;
  episode: number;
  sec: number;
  durationSec?: number;
  progressValue: number;
  progressLabel: string;
  episodeGroupLabel: string;
}

/**
 * 从 cinema 会话/快照的 season、episode、episodeTitle、progress（如 "23:40 / 45:00"）提取标准化影视进度。
 */
export function parseScreenProgress(input: {
  title?: string;
  season?: number;
  episode?: number;
  episodeTitle?: string;
  progress?: string;
  positionSec?: number;
  durationSec?: number;
  /** 可选作品类型：明确为 movie 且无季集号时，归正为「正片」，避免外语文件名/年份拆出伪分集 */
  mediaType?: HubScreenMeta["mediaType"];
  /** 可选别名列表（如 TMDB 原名绑定 sourceAliases），用于等价归一化为「正片」 */
  sourceAliases?: string[];
}): ParsedScreenProgress {
  const combinedHint = `${input.episodeTitle ?? ""} ${input.progress ?? ""}`.trim();
  let season =
    typeof input.season === "number" && Number.isFinite(input.season) && input.season >= 0
      ? Math.floor(input.season)
      : 0;
  let episode =
    typeof input.episode === "number" && Number.isFinite(input.episode) && input.episode >= 0
      ? Math.floor(input.episode)
      : 0;

  const seMatch = combinedHint.match(/\bS(\d{1,2})\s*E(\d{1,4})\b/i);
  if (seMatch) {
    if (season === 0) season = Number(seMatch[1]);
    if (episode === 0) episode = Number(seMatch[2]);
  } else {
    if (season === 0) {
      const sCn = combinedHint.match(/第\s*(\d{1,2})\s*季/);
      if (sCn) season = Number(sCn[1]);
    }
    if (episode === 0) {
      const eCn = combinedHint.match(/第\s*(\d{1,4})\s*[集话期]/);
      const eEn = combinedHint.match(/\b(?:EP?|Episode)\s*\.?\s*(\d{1,4})\b/i);
      if (eCn) episode = Number(eCn[1]);
      else if (eEn) episode = Number(eEn[1]);
    }
  }

  let durationSec =
    typeof input.durationSec === "number" && Number.isFinite(input.durationSec) && input.durationSec > 0
      ? Math.floor(input.durationSec)
      : undefined;

  let progressCurSec: number | undefined;
  if (input.progress) {
    const parts = input.progress.split("/").map((p) => p.trim());
    if (parts[1] && durationSec === undefined) {
      const durMatch = parts[1].match(/(\d{1,2}:\d{2}(?::\d{2})?)/);
      if (durMatch) {
        const parsed = parseClockToSec(durMatch[1]);
        if (parsed !== undefined && parsed > 0) durationSec = parsed;
      }
    }
    const curMatch = parts[0]?.match(/(\d{1,2}:\d{2}(?::\d{2})?)/);
    if (curMatch) {
      const parsed = parseClockToSec(curMatch[1]);
      if (parsed !== undefined && isPlausiblePlaybackSec(parsed, durationSec)) {
        progressCurSec = parsed;
      }
    }
  }

  let sec =
    typeof input.positionSec === "number" &&
    Number.isFinite(input.positionSec) &&
    input.positionSec >= 0 &&
    isPlausiblePlaybackSec(Math.floor(input.positionSec), durationSec)
      ? Math.floor(input.positionSec)
      : 0;
  if (sec === 0 && progressCurSec !== undefined) {
    sec = progressCurSec;
  }

  const progressValue = encodeScreenProgress(season, episode, sec);
  const timeStr = sec > 0 ? formatSecToClock(sec) : "";

  const stripEditionAndMediaSuffix = (raw: string): string =>
    raw
      .replace(/\s+[—–-]\s+(?:~?\/|[a-zA-Z]:\\).*$/, "")
      .replace(/^(?:~?\/|[a-zA-Z]:\\).*[/\\]/, "")
      .replace(/\.(?:mp4|mkv|avi|mov|m4v|webm|flv|ts)$/i, "")
      .replace(
        /(?:\s*[（(\[【]\s*(?:原声|国语|粤语|英语|日语|韩语|中字|双语|双语字幕|高清|超清|蓝光|修复|4K修复|4K|1080P|720P|HDR|IMAX|Dolby|杜比|杜比视界|未删减|完整|导演剪辑|加长|重制|典藏|纪念|剧场|院线|公映|纯享|抢先|正片)(?:版|字幕)?\s*[）)\]】]\s*)+$/gi,
        "",
      )
      .trim();

  const stripTrailingYear = (raw: string): string =>
    raw.replace(/(?:[\s._-]+(?:19|20)\d{2}|\s*[（(\[【]\s*(?:19|20)\d{2}\s*[）)\]】])\s*$/, "").trim();

  let episodeGroupLabel = "正片";
  if (season > 0 && episode > 0) {
    episodeGroupLabel = `S${season}E${String(episode).padStart(2, "0")}`;
  } else if (episode > 0) {
    episodeGroupLabel = `第 ${episode} 集`;
  } else if (input.mediaType === "movie") {
    episodeGroupLabel = "正片";
  } else if (input.episodeTitle && input.episodeTitle.trim()) {
    const cleanedEp = stripEditionAndMediaSuffix(input.episodeTitle.trim());
    const cleanedEpNoYear = stripTrailingYear(cleanedEp);
    const cleanedTitle = stripEditionAndMediaSuffix((input.title ?? "").trim());
    const cleanedTitleNoYear = stripTrailingYear(cleanedTitle);
    const epKeys = new Set([normalizeMatchKey(cleanedEp), normalizeMatchKey(cleanedEpNoYear)].filter(Boolean));
    const aliasKeys = new Set<string>(
      [
        normalizeMatchKey(cleanedTitle),
        normalizeMatchKey(cleanedTitleNoYear),
        ...(Array.isArray(input.sourceAliases)
          ? input.sourceAliases.flatMap((alias) => {
              const c = stripEditionAndMediaSuffix(String(alias ?? "").trim());
              return [normalizeMatchKey(c), normalizeMatchKey(stripTrailingYear(c))];
            })
          : []),
      ].filter(Boolean),
    );
    const matchesKnownTitle = Array.from(epKeys).some((k) => aliasKeys.has(k));
    if (cleanedEp && epKeys.size > 0 && !matchesKnownTitle) {
      episodeGroupLabel = cleanedEp.slice(0, 40);
    }
  }

  let progressLabel = "";
  if (season > 0 && episode > 0) {
    progressLabel = timeStr
      ? `S${season}E${String(episode).padStart(2, "0")} ${timeStr}`
      : `S${season}E${String(episode).padStart(2, "0")}`;
  } else if (episode > 0) {
    progressLabel = timeStr ? `第 ${episode} 集 ${timeStr}` : `第 ${episode} 集`;
  } else if (timeStr) {
    progressLabel = timeStr;
  } else if (episodeGroupLabel !== "正片") {
    progressLabel = episodeGroupLabel;
  }

  return {
    season,
    episode,
    sec,
    ...(durationSec !== undefined ? { durationSec } : {}),
    progressValue,
    progressLabel,
    episodeGroupLabel,
  };
}

/**
 * 书房单调进度坐标（Spec 07 §7.3）：
 * progress_value = chapterIndex * 100_000 + clamp(paraIndex, 0..99_999)
 * chapterIndex 为 1-based（第 1 章起）；0 表示尚未开始阅读。
 */
export const BOOK_CHAPTER_STRIDE = 100_000;

export function encodeBookProgress(chapterIndex: number, paraIndex = 0): number {
  const c = Number.isFinite(chapterIndex) ? Math.max(0, Math.floor(chapterIndex)) : 0;
  if (c <= 0) return 0;
  const p = Number.isFinite(paraIndex) ? Math.max(0, Math.min(BOOK_CHAPTER_STRIDE - 1, Math.floor(paraIndex))) : 0;
  return c * BOOK_CHAPTER_STRIDE + p;
}

export function decodeBookProgress(progressValue: number): { chapterIndex: number; paraIndex: number } {
  if (!Number.isFinite(progressValue) || progressValue < BOOK_CHAPTER_STRIDE) {
    return { chapterIndex: 0, paraIndex: 0 };
  }
  const v = Math.floor(progressValue);
  return {
    chapterIndex: Math.floor(v / BOOK_CHAPTER_STRIDE),
    paraIndex: v % BOOK_CHAPTER_STRIDE,
  };
}

/** 统一书房批注锚点标签，保证用户与 Psyber 对同一章/段的批注显示完全一致 */
export function formatBookNoteAnchorLabel(
  chapterIndex: number,
  paraIndex?: number,
): string | null {
  if (!Number.isFinite(chapterIndex) || chapterIndex <= 0) return null;
  const c = Math.floor(chapterIndex);
  if (typeof paraIndex === "number" && Number.isFinite(paraIndex) && paraIndex >= 0) {
    return `第 ${c} 章 · 第 ${Math.floor(paraIndex) + 1} 段`;
  }
  return `第 ${c} 章`;
}

export function formatBookProgressLabel(
  chapterIndex: number,
  opts?: {
    totalChapters?: number;
    paraIndex?: number;
    paraCount?: number;
    charsBeforeChapter?: number;
    chapterChars?: number;
    totalChars?: number;
  },
): string {
  if (!Number.isFinite(chapterIndex) || chapterIndex <= 0) return "";
  const c = Math.floor(chapterIndex);
  const paraFrac =
    typeof opts?.paraIndex === "number" &&
    typeof opts?.paraCount === "number" &&
    opts.paraCount > 0
      ? Math.min(1, Math.max(0, opts.paraIndex / opts.paraCount))
      : 0;

  // 优先按全书字数加权算进度，避免封面/版权/序言等短章把进度拉偏
  const totalChars =
    typeof opts?.totalChars === "number" && Number.isFinite(opts.totalChars) && opts.totalChars > 0
      ? opts.totalChars
      : undefined;
  if (
    totalChars !== undefined &&
    typeof opts?.charsBeforeChapter === "number" &&
    Number.isFinite(opts.charsBeforeChapter)
  ) {
    const charsBefore = Math.max(0, opts.charsBeforeChapter);
    const chapterChars =
      typeof opts?.chapterChars === "number" &&
      Number.isFinite(opts.chapterChars) &&
      opts.chapterChars >= 0
        ? opts.chapterChars
        : 0;
    const pct = Math.min(
      100,
      Math.max(0, Math.round(((charsBefore + chapterChars * paraFrac) / totalChars) * 100)),
    );
    return `第 ${c} 章 · ${pct}%`;
  }

  const total =
    typeof opts?.totalChapters === "number" && Number.isFinite(opts.totalChapters) && opts.totalChapters > 0
      ? Math.floor(opts.totalChapters)
      : undefined;
  if (total) {
    const pct = Math.min(100, Math.max(0, Math.round(((c - 1 + paraFrac) / total) * 100)));
    return `第 ${c} 章 · ${pct}%`;
  }
  return `第 ${c} 章`;
}

export function parseBookProgressLabel(raw?: string | null): {
  chapterIndex: number;
  paraIndex: number;
  progressValue: number;
} {
  const text = (raw ?? "").trim();
  if (!text) return { chapterIndex: 0, paraIndex: 0, progressValue: 0 };
  let chapterIndex = 0;
  const cnCh = text.match(/第\s*(\d{1,5})\s*[章节回卷部篇]/);
  const enCh = text.match(/\b(?:ch(?:apter)?|part)\s*\.?\s*(\d{1,5})\b/i);
  if (cnCh) chapterIndex = Number(cnCh[1]);
  else if (enCh) chapterIndex = Number(enCh[1]);

  let paraIndex = 0;
  const cnPara = text.match(/第\s*(\d{1,5})\s*段/);
  const enPara = text.match(/\bP(\d{1,5})\b/i);
  if (cnPara) paraIndex = Math.max(0, Number(cnPara[1]) - 1);
  else if (enPara) paraIndex = Math.max(0, Number(enPara[1]));

  return {
    chapterIndex,
    paraIndex,
    progressValue: encodeBookProgress(chapterIndex, paraIndex),
  };
}

/**
 * 计算参与者用于防剧透与已读区间判定的有效进度：
 * 取当前游标 `progressValue` 与历史最远游标 `furthestProgressValue` 的较大值。
 */
export function effectiveProgressValue(
  part: { progressValue?: number | null; furthestProgressValue?: number | null } | null | undefined,
): number {
  return Math.max(part?.progressValue ?? 0, part?.furthestProgressValue ?? 0);
}

/**
 * 双向防剧透判定（User 与 Psyber 完全对称）：
 * - 自己写的批注永不锁定；
 * - 未开启 spoilerGuard 时不锁定；
 * - 查看者已是 done 状态时不锁定；
 * - 其余情况：当 anchorOrder > effectiveProgressValue(viewer) 时锁定。
 */
export function isSpoilerLocked(opts: {
  viewer:
    | (Pick<HubParticipantRecord, "status" | "progressValue"> & {
        furthestProgressValue?: number;
      })
    | null;
  anchorOrder: number;
  spoilerGuard: boolean;
  isOwn: boolean;
}): boolean {
  if (opts.isOwn) return false;
  if (!opts.spoilerGuard) return false;
  if (opts.viewer?.status === "done") return false;
  const viewerProgress = effectiveProgressValue(opts.viewer);
  return opts.anchorOrder > viewerProgress;
}
