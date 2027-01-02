/**
 * OpenList 只读片库客户端、文件名清洗解析与 IINA 唤起链接构造（Spec 12 §4.2）。
 *
 * 设计考量：
 * - 仅对接用户自部署的 OpenList 标准只读 REST API（/api/me, /api/auth/login, /api/fs/list, /api/fs/get），
 *   绝不内置第三方网盘逆向协议，也不执行任何写/删操作；
 * - 播放链接优先使用 OpenList 实时签发的 `/d/<encodedPath>?sign=<sign>` 入口，天然沿用用户在 OpenList
 *   后台配置的 302 直链或本机代理策略，且不把会过期的直链持久化到数据库；
 * - 严守 rootPath 目录约束与 URL 协议白名单（仅 http/https），防止路径穿越或 SSRF 误配。
 */

import type { HubOpenListConfig } from "../../core/config.ts";
import { noopLogger, type RuntimeLogger } from "../../core/logger.ts";
import type { TelemetryStore } from "../../core/telemetry.ts";
import { HubError } from "./types.ts";

export interface OpenListCredentials {
  token?: string | null;
  password?: string | null;
}

export interface OpenListRequestContext {
  config: HubOpenListConfig;
  credentials?: OpenListCredentials;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  logger?: RuntimeLogger;
  telemetry?: TelemetryStore;
}

export interface OpenListRawEntry {
  name: string;
  size: number;
  is_dir: boolean;
  modified?: string;
  sign?: string;
  thumb?: string;
  type?: number;
}

export interface OpenListParsedMedia {
  title: string;
  year: number | null;
  season: number | null;
  episode: number | null;
  mediaType: "movie" | "tv";
  /** 可选：文件名/父目录里显式标注的 TMDB ID（如 `{tmdb-637}` / `[tmdbid=637]`），直通零误刮 */
  tmdbId?: number | null;
  /** 可选：中英双标题拆分或父目录补充的备选片名（主标题低置信时复查） */
  altTitle?: string | null;
}

export interface OpenListBrowseEntry {
  name: string;
  path: string;
  isDir: boolean;
  isVideo: boolean;
  size: number;
  modified: string | null;
  hasSubtitle: boolean;
  parsed: OpenListParsedMedia;
  linkedItemId?: string | null;
  linkedItemTitle?: string | null;
}

export interface OpenListEpisodeEntry {
  name: string;
  path: string;
  size: number;
  season: number | null;
  episode: number | null;
  label: string;
  hasSubtitle: boolean;
}

export interface OpenListResolvedPlayback {
  filePath: string;
  fileName: string;
  playUrl: string;
  iinaUrl: string;
  subtitleUrl: string | null;
  subtitleName: string | null;
  size: number;
  isDirSource: boolean;
  season: number | null;
  episode: number | null;
  episodes?: OpenListEpisodeEntry[];
}

export const VIDEO_EXTENSIONS = new Set([
  ".mkv",
  ".mp4",
  ".mov",
  ".avi",
  ".ts",
  ".m2ts",
  ".wmv",
  ".flv",
  ".webm",
  ".m4v",
  ".rmvb",
  ".mpg",
  ".mpeg",
  ".iso",
]);

export const SUBTITLE_EXTENSIONS = new Set([".srt", ".ass", ".ssa", ".vtt", ".sub"]);

export function getLowerExt(name: string): string {
  const clean = name.trim();
  const idx = clean.lastIndexOf(".");
  if (idx <= 0 || idx === clean.length - 1) return "";
  return clean.slice(idx).toLowerCase();
}

export function stripExt(name: string): string {
  const clean = name.trim();
  const idx = clean.lastIndexOf(".");
  if (idx <= 0) return clean;
  return clean.slice(0, idx);
}

export function isVideoFileName(name: string, openListType?: number): boolean {
  if (VIDEO_EXTENSIONS.has(getLowerExt(name))) return true;
  // OpenList 内部枚举 2 表示 VIDEO；仍排除已知字幕后缀防止误判
  if (openListType === 2 && !SUBTITLE_EXTENSIONS.has(getLowerExt(name))) return true;
  return false;
}

export function isSubtitleFileName(name: string): boolean {
  return SUBTITLE_EXTENSIONS.has(getLowerExt(name));
}

export function validateOpenListBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new HubError("OPENLIST_INVALID_URL", "请填写 OpenList 服务地址（例如 http://127.0.0.1:5244）", 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HubError("OPENLIST_INVALID_URL", "OpenList 服务地址格式无效", 400);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new HubError("OPENLIST_INVALID_URL", "OpenList 服务地址仅支持 http:// 或 https://", 400);
  }
  if (parsed.username || parsed.password) {
    throw new HubError(
      "OPENLIST_INVALID_URL",
      "OpenList 服务地址请勿包含用户名或密码，凭证请填写在鉴权栏（加密隔离存储）",
      400,
    );
  }
  if (parsed.search || parsed.hash) {
    throw new HubError(
      "OPENLIST_INVALID_URL",
      "OpenList 服务地址请勿包含查询参数（?）或锚点（#）",
      400,
    );
  }
  return trimmed;
}

export function normalizeOpenListPath(raw: string | null | undefined, fallback = "/"): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed === "/") return "/";
  const parts = trimmed.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  if (parts.some((seg) => seg === "..")) {
    throw new HubError("OPENLIST_INVALID_PATH", "OpenList 路径不能包含上级目录跳转（..）", 400);
  }
  return parts.length === 0 ? "/" : `/${parts.join("/")}`;
}

export function joinOpenListPath(parentDir: string, name: string): string {
  const parent = normalizeOpenListPath(parentDir, "/");
  const cleanName = name.trim().replace(/^\/+|\/+$/g, "");
  if (
    !cleanName ||
    cleanName === "." ||
    cleanName === ".." ||
    cleanName.includes("/") ||
    cleanName.includes("\\")
  ) {
    throw new HubError("OPENLIST_INVALID_PATH", "无效的 OpenList 文件名", 400);
  }
  return parent === "/" ? `/${cleanName}` : `${parent}/${cleanName}`;
}

export function dirnameOpenListPath(filePath: string): string {
  const norm = normalizeOpenListPath(filePath, "/");
  if (norm === "/") return "/";
  const idx = norm.lastIndexOf("/");
  if (idx <= 0) return "/";
  return norm.slice(0, idx);
}

export function basenameOpenListPath(filePath: string): string {
  const norm = normalizeOpenListPath(filePath, "/");
  if (norm === "/") return "";
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export function ensurePathWithinRoot(targetPath: string, rootPath: string): string {
  const normTarget = normalizeOpenListPath(targetPath, "/");
  const normRoot = normalizeOpenListPath(rootPath, "/");
  if (normRoot === "/") return normTarget;
  if (normTarget === normRoot || normTarget.startsWith(`${normRoot}/`)) {
    return normTarget;
  }
  throw new HubError(
    "OPENLIST_PATH_OUT_OF_ROOT",
    `请求路径超出配置的影视根目录（${normRoot}）`,
    403,
  );
}

/**
 * 构造 OpenList `/d/<path>?sign=<sign>` 实时播放/下载链接。
 * 当 OpenList 账号配置了非 `/` 的 `base_path` 时，自动拼接为全局路径供 `/d/` 路由定位。
 */
export function buildOpenListDownloadUrl(
  baseUrl: string,
  userRelativePath: string,
  opts?: { sign?: string | null; userBasePath?: string | null },
): string {
  const cleanBase = validateOpenListBaseUrl(baseUrl);
  const rel = normalizeOpenListPath(userRelativePath, "/");
  const userBase = opts?.userBasePath ? normalizeOpenListPath(opts.userBasePath, "/") : "/";
  const fullPath =
    userBase !== "/" && rel !== userBase && !rel.startsWith(`${userBase}/`)
      ? rel === "/"
        ? userBase
        : `${userBase}${rel}`
      : rel;
  const encodedPath = fullPath
    .split("/")
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const sign = typeof opts?.sign === "string" ? opts.sign.trim() : "";
  const qs = sign ? `?sign=${encodeURIComponent(sign)}` : "";
  return `${cleanBase}/d/${encodedPath}${qs}`;
}

/** 构造 macOS IINA 的 `iina://weblink` 唤起链接（可选挂载同目录外挂字幕）。 */
export function buildIinaWeblinkUrl(playUrl: string, subtitleUrl?: string | null): string {
  const parts = [`url=${encodeURIComponent(playUrl)}`];
  const cleanSub = typeof subtitleUrl === "string" ? subtitleUrl.trim() : "";
  if (cleanSub) {
    parts.push(`mpv_sub-file=${encodeURIComponent(cleanSub)}`);
  }
  return `iina://weblink?${parts.join("&")}`;
}

const TMDB_INLINE_ID_RE =
  /(?:\{\s*tmdb(?:[-_]?id)?\s*[:=\-]\s*(\d{1,10})\s*\}|\[\s*tmdb(?:[-_]?id)?\s*[:=\-]\s*(\d{1,10})\s*\]|\(\s*tmdb(?:[-_]?id)?\s*[:=\-]\s*(\d{1,10})\s*\)|(?:^|[\s._\-])tmdb(?:[-_]?id)?\s*[:=]\s*(\d{1,10})(?=$|[\s._\-]))/i;

const CATEGORY_ROOT_DIR_RE =
  /^(?:电影|电视剧|剧集|电视|连续剧|动漫|动画|番剧|纪录片|综艺|影视|片库|网盘|下载|合集|收藏|正片|movies?|films?|tv|tv[\s._-]*shows?|shows?|series|anime|documentar(?:y|ies)|variety|media|videos?|downloads?|collections?)$/i;

const QUALITY_TAG_DIR_RE =
  /^(?:4k|2160p|1080p|720p|uhd|hdr|remux|bd|bluray|blu-ray)$/i;

const SEASON_ONLY_DIR_RE =
  /^(?:season[\s._-]*\d{1,2}|s\d{1,2}|第\s*\d{1,2}\s*季|specials?|sp|ova|extras?)$/i;

const WEAK_FILE_TITLE_RE =
  /^(?:\d{1,4}|ep?\d{1,4}|s\d{1,2}e\d{1,4}|1080p|2160p|720p|4k|uhd|hdr|remux|bd|bluray|web-?dl|movie|video|film|feature|disc[\s._-]*\d+|cd[\s._-]*\d+|part[\s._-]*\d+|正片|全集|花絮)$/i;

const LEADING_BRACKET_TAGS_RE = /^(?:\s*(?:\[[^\]]{1,36}\]|【[^】]{1,36}】))+\s*/;
// 匹配片单排名号前缀（如 Top101. / Top.10. / Top 10 - / TOP_05_ / Top101 ）；不误伤《Top Gun》《Top 5》
const LEADING_TOP_RANK_RE =
  /^(?:top[\s._-]*\d{1,4}(?:[._\-–—、:：]|\s+[-–—]\s*)|top[._-]?\d{1,4}\s+)/i;
// 单部电影版发布目录特征（如蓝光原盘/REMUX/剧场版/导演剪辑版/修复版/cc典藏版）；含季集或“全N集/全集/全季”时不生效
const MOVIE_DIR_EDITION_RE =
  /(?:蓝光[\s._-]*原盘|原盘[\s._-]*remux|blu[\s._-]*ray[\s._-]*remux|(?:^|[\s._\-\[\(（])remux(?=$|[\s._\-\]\)）版])|剧场版|导演剪辑版|加长版|修复版|cc[\s._-]*典藏版|criterion)/i;
const FULL_SERIES_TAG_RE = /全\s*(?:\d+\s*)?[集话話期季]/;

/** 剥离片名前导的 Top 排行榜序号（例如 `Top101.狩猎`、`Top 10 - 教父`、`Top101 狩猎`）。 */
export function stripLeadingTopRankPrefix(raw: string): string {
  const trimmed = raw.trim();
  const m = LEADING_TOP_RANK_RE.exec(trimmed);
  if (!m) return trimmed;
  const rest = trimmed.slice(m[0].length).trim();
  return rest.length > 0 ? rest : trimmed;
}

/** 安全剥离开头方括号标签与片单排名号；若整串都是方括号则保留原文，避免把片名清空。 */
export function stripLeadingReleaseNoise(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let s = trimmed;
  const afterLeadingBrackets = s.replace(LEADING_BRACKET_TAGS_RE, "").trim();
  if (afterLeadingBrackets.length > 0) {
    s = afterLeadingBrackets;
  }
  const withoutRank = stripLeadingTopRankPrefix(s);
  if (withoutRank !== s) {
    const afterRank = withoutRank.replace(LEADING_BRACKET_TAGS_RE, "").trim();
    s = afterRank.length > 0 ? afterRank : withoutRank;
  }
  return s;
}

export function isWeakParsedTitle(title: string): boolean {
  const trimmed = title.trim();
  if (SEASON_ONLY_DIR_RE.test(trimmed)) return true;
  const compact = trimmed.replace(/[\s._\-]/g, "");
  if (compact.length <= 1) return true;
  return WEAK_FILE_TITLE_RE.test(compact);
}

/** 从发布文件名或剧集目录名清洗出适合 TMDB 搜索的片名、年份、季集与可选内嵌 TMDB ID。 */
export function parseMediaNameFromPath(nameOrPath: string, isDir = false): OpenListParsedMedia {
  const base = basenameOpenListPath(nameOrPath) || nameOrPath.trim();
  let rawStem = isDir ? base : stripExt(base);

  // 0. 提取并剥离内嵌 TMDB ID（例如 {tmdb-637} / [tmdbid=637]）
  let tmdbId: number | null = null;
  const tmdbMatch = TMDB_INLINE_ID_RE.exec(rawStem);
  const tmdbDigits = tmdbMatch ? (tmdbMatch[1] || tmdbMatch[2] || tmdbMatch[3] || tmdbMatch[4]) : "";
  if (tmdbMatch && tmdbDigits) {
    const parsedId = Number.parseInt(tmdbDigits, 10);
    if (Number.isInteger(parsedId) && parsedId > 0) {
      tmdbId = parsedId;
      rawStem = `${rawStem.slice(0, tmdbMatch.index)} ${rawStem.slice(tmdbMatch.index + tmdbMatch[0].length)}`.trim();
    }
  }

  // 保留剥离前缀标签前的原始 stem，供电影版标记检测与最终片名兜底（避免 `Top10.【蓝光原盘】...` 丢失标记或 `[你的名字].mkv` 带回扩展名）
  const stemBeforeNoise = rawStem;
  // 0.5 剥离开头字幕组方括号标签与片单排名号（如 [DBD-Raws] / Top101.），避免污染年份定位与 TMDB 搜索词
  rawStem = stripLeadingReleaseNoise(rawStem);

  let season: number | null = null;
  let episode: number | null = null;
  let mediaType: "movie" | "tv" = isDir ? "tv" : "movie";

  // 1. 提取季集标记（S01E02 / E05 / EP05 / 第05集；使用非字母数字边界以兼容下划线分隔如 Show_S01E05_1080p）
  const seMatch = /(?:^|[^A-Za-z0-9])S(\d{1,2})\s*[.\-_ ]?\s*E(?:P)?(\d{1,4})(?=$|[^A-Za-z0-9])/i.exec(rawStem);
  if (seMatch) {
    season = Number.parseInt(seMatch[1]!, 10);
    episode = Number.parseInt(seMatch[2]!, 10);
    mediaType = "tv";
  } else {
    const cnEpMatch = /第\s*(\d{1,4})\s*[集话話期]/.exec(rawStem);
    if (cnEpMatch) {
      episode = Number.parseInt(cnEpMatch[1]!, 10);
      mediaType = "tv";
    } else {
      const epOnly = /(?:^|[\s._\-\[\(])E(?:P)?(\d{1,4})(?:$|[\s._\-\]\)])/i.exec(rawStem);
      if (epOnly) {
        episode = Number.parseInt(epOnly[1]!, 10);
        mediaType = "tv";
      }
    }
    const cnSeason = /第\s*(\d{1,2})\s*季/.exec(rawStem);
    if (cnSeason) {
      season = Number.parseInt(cnSeason[1]!, 10);
      mediaType = "tv";
    } else {
      const seasonWord = /(?:^|[^A-Za-z0-9])(?:season|s)[\s._-]*(\d{1,2})(?=$|[^A-Za-z0-9])/i.exec(rawStem);
      if (seasonWord) {
        season = Number.parseInt(seasonWord[1]!, 10);
        mediaType = "tv";
      }
    }
  }

  // 目录本身带明显单部电影版特征且无季集/全N集/全集标记时，按 movie 检索避免撞上同名电视剧
  if (
    isDir &&
    season === null &&
    episode === null &&
    !FULL_SERIES_TAG_RE.test(stemBeforeNoise) &&
    MOVIE_DIR_EDITION_RE.test(stemBeforeNoise)
  ) {
    mediaType = "movie";
  }

  // 2. 提取年份（1900..2099，避开 1080/2160 分辨率；取最后一个匹配以免误伤《Blade Runner 2049》类片名）
  let year: number | null = null;
  let yearIndex = -1;
  const yearMatches = Array.from(
    rawStem.matchAll(/(?:^|[\s._\-\[\(（])((?:19|20)\d{2})(?=$|[\s._\-\]\)）])/g),
  );
  for (let i = yearMatches.length - 1; i >= 0; i -= 1) {
    const m = yearMatches[i]!;
    const y = Number.parseInt(m[1]!, 10);
    if (y >= 1900 && y <= 2099) {
      year = y;
      yearIndex = m.index ?? -1;
      break;
    }
  }

  // 3. 截断常见画质/编码/压制组噪音后缀
  let cleaned = rawStem
    // 剥离开头常见字幕组方括号标签，例如 [DBD-Raws] / 【4K蓝光】
    .replace(/^(?:\s*(?:\[[^\]]{1,36}\]|【[^】]{1,36}】))+\s*/g, "")
    .trim();

  if (yearIndex > 0) {
    const beforeYear = rawStem
      .slice(0, yearIndex)
      .replace(/^(?:\s*(?:\[[^\]]{1,36}\]|【[^】]{1,36}】))+\s*/g, "")
      .trim();
    if (beforeYear.length >= 2) {
      cleaned = beforeYear;
    }
  }

  // 截掉 S01E02 / 第01集 / 独立季标识（S01、第1季）及其后的内容
  cleaned = cleaned
    .replace(/(?:^|[\s._\-])S\d{1,2}\s*[.\-_ ]?\s*E(?:P)?\d{1,4}.*$/i, "")
    .replace(/(?:^|[\s._\-])E(?:P)?\d{1,4}(?:$|[\s._\-].*)$/i, "")
    .replace(/第\s*\d{1,4}\s*[集话話期].*$/, "")
    .replace(
      /(?:^|[\s._\-\[\(（])(?:season[\s._-]*\d{1,2}|s\d{1,2}|第\s*\d{1,2}\s*季)(?:$|[\s._\-\]\)）].*)$/i,
      "",
    )
    .replace(
      /(?:^|[\s._\-\[\(（])(?:2160p|1080p|720p|4K|UHD|HDR10\+?|HDR|DV|DoVi|Dolby[\s._-]?Vision|REMUX|BluRay|Blu-Ray|BDRip|WEB-?DL|WEBRip|HDTV|NF|AMZN|H\.?265|H\.?264|x265|x264|HEVC|AVC|10bit|DDP|DTS(?:-HD)?|TrueHD|Atmos|AAC|FLAC|高码|国粤双语|中英双字|中字|简繁|双语|原盘|全\d+集).*$/i,
      "",
    )
    .replace(/[\(\[（【]\s*(?:19|20)\d{2}\s*[\)\]）】]\s*$/, "")
    .replace(/[._]+/g, " ")
    .replace(/\s*[-–—]\s*$/, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  // 如果中英双标题拼接（如 "沙丘2 Dune Part Two"），优先保留中文主标题并将英文保留为 altTitle 备查
  let altTitle: string | null = null;
  const cjkPrefix = /^([\u4e00-\u9fff][\u4e00-\u9fff0-9：:·!！?？\s\-]{0,30}?)\s+([A-Za-z][A-Za-z0-9\s:'\-]{2,})$/.exec(
    cleaned,
  );
  if (cjkPrefix && cjkPrefix[1] && cjkPrefix[1].trim().length >= 2) {
    cleaned = cjkPrefix[1].trim();
    const eng = cjkPrefix[2]?.trim() ?? "";
    if (eng.length >= 2) {
      altTitle = eng;
    }
  }

  const finalTitle = cleaned || rawStem.replace(/[._]+/g, " ").trim() || stemBeforeNoise.trim() || base;
  return {
    title: finalTitle,
    year,
    season,
    episode,
    mediaType,
    ...(tmdbId ? { tmdbId } : {}),
    ...(altTitle ? { altTitle } : {}),
  };
}

/**
 * 结合完整路径与父目录上下文解析片源（借鉴 MoviePilot / Jellyfin 层级策略）：
 * - 单文件位于 `/影视/美丽人生 (1997)/Life.Is.Beautiful.mkv` 或 `/影视/三体 (2023)/Season 1/01.mkv` 时，
 *   自动跳过泛分类目录和纯季目录，继承父/祖父目录的片名（弱文件名时）、年份、内嵌 TMDB ID 与中英文备选标题。
 */
export function parseMediaFromFullPath(
  fullPath: string,
  isDir = false,
  rootPath = "/",
): OpenListParsedMedia {
  const normFull = normalizeOpenListPath(fullPath, "/");
  const normRoot = normalizeOpenListPath(rootPath, "/");
  const selfName = basenameOpenListPath(normFull);
  const self = parseMediaNameFromPath(selfName, isDir);
  if (isDir && !SEASON_ONLY_DIR_RE.test(selfName.trim())) return self;

  let curDir = dirnameOpenListPath(normFull);
  let steps = 0;
  let parentInfo: OpenListParsedMedia | null = null;
  while (curDir !== "/" && curDir !== normRoot && steps < 3) {
    const dirName = basenameOpenListPath(curDir);
    if (!dirName) break;
    const trimmedDir = dirName.trim();
    if (CATEGORY_ROOT_DIR_RE.test(trimmedDir)) break;
    if (QUALITY_TAG_DIR_RE.test(trimmedDir)) {
      curDir = dirnameOpenListPath(curDir);
      steps += 1;
      continue;
    }
    if (SEASON_ONLY_DIR_RE.test(trimmedDir)) {
      const seasonParsed = parseMediaNameFromPath(dirName, true);
      if (self.season === null && seasonParsed.season !== null) {
        self.season = seasonParsed.season;
        self.mediaType = "tv";
      }
      curDir = dirnameOpenListPath(curDir);
      steps += 1;
      continue;
    }
    parentInfo = parseMediaNameFromPath(dirName, true);
    break;
  }

  if (!parentInfo) return self;

  const merged: OpenListParsedMedia = { ...self };
  if (merged.tmdbId == null && parentInfo.tmdbId != null) {
    merged.tmdbId = parentInfo.tmdbId;
  }
  if (merged.year == null && parentInfo.year != null) {
    merged.year = parentInfo.year;
  }
  if (isWeakParsedTitle(merged.title) && !isWeakParsedTitle(parentInfo.title)) {
    merged.title = parentInfo.title;
    if (!merged.altTitle && parentInfo.altTitle) {
      merged.altTitle = parentInfo.altTitle;
    }
  } else if (!merged.altTitle) {
    const pTitle = parentInfo.title.trim();
    if (
      pTitle &&
      !isWeakParsedTitle(pTitle) &&
      pTitle.toLowerCase() !== merged.title.trim().toLowerCase()
    ) {
      merged.altTitle = pTitle;
    }
  }
  return merged;
}

/** 在同目录文件列表中为指定视频寻找最佳外挂字幕（优先同前缀中文软字幕）。 */
export function findMatchingSubtitle(
  videoName: string,
  siblingEntries: OpenListRawEntry[],
): OpenListRawEntry | null {
  const videoStem = stripExt(videoName).toLowerCase();
  if (!videoStem) return null;

  const subs = siblingEntries.filter((e) => !e.is_dir && isSubtitleFileName(e.name));
  if (subs.length === 0) return null;

  const scoreSub = (subName: string): number => {
    const subStem = stripExt(subName).toLowerCase();
    let score = 0;
    if (subStem === videoStem) {
      score += 100;
    } else if (subStem.startsWith(`${videoStem}.`) || subStem.startsWith(`${videoStem}_`) || subStem.startsWith(`${videoStem}-`) || subStem.startsWith(`${videoStem} `)) {
      score += 90;
    } else {
      return -1;
    }
    const suffix = subStem.slice(videoStem.length);
    if (/(?:zh|chs|sc|cn|chinese|中文|简|雙語|双语|中英)/i.test(suffix)) score += 25;
    else if (/(?:cht|tc|繁)/i.test(suffix)) score += 15;
    const ext = getLowerExt(subName);
    if (ext === ".ass" || ext === ".ssa") score += 6;
    else if (ext === ".srt") score += 5;
    else if (ext === ".vtt") score += 3;
    return score;
  };

  let best: { entry: OpenListRawEntry; score: number } | null = null;
  for (const sub of subs) {
    const score = scoreSub(sub.name);
    if (score >= 0 && (!best || score > best.score)) {
      best = { entry: sub, score };
    }
  }
  return best?.entry ?? null;
}

/** 对剧集目录里的视频文件按（季、集、自然文件名）稳定排序。 */
export function buildSortedEpisodeList(
  dirPath: string,
  entries: OpenListRawEntry[],
): OpenListEpisodeEntry[] {
  const videos = entries.filter((e) => !e.is_dir && isVideoFileName(e.name, e.type));
  const list: OpenListEpisodeEntry[] = videos.map((v) => {
    const parsed = parseMediaNameFromPath(v.name, false);
    const label =
      parsed.season && parsed.episode
        ? `S${String(parsed.season).padStart(2, "0")}E${String(parsed.episode).padStart(2, "0")}`
        : parsed.episode
          ? `第 ${parsed.episode} 集`
          : stripExt(v.name);
    return {
      name: v.name,
      path: joinOpenListPath(dirPath, v.name),
      size: typeof v.size === "number" && Number.isFinite(v.size) ? v.size : 0,
      season: parsed.season,
      episode: parsed.episode,
      label,
      hasSubtitle: findMatchingSubtitle(v.name, entries) !== null,
    };
  });

  list.sort((a, b) => {
    const sa = a.season ?? 0;
    const sb = b.season ?? 0;
    if (sa !== sb) return sa - sb;
    const ea = a.episode ?? Number.MAX_SAFE_INTEGER;
    const eb = b.episode ?? Number.MAX_SAFE_INTEGER;
    if (ea !== eb) return ea - eb;
    return a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true, sensitivity: "base" });
  });
  return list;
}

interface CachedJwt {
  token: string;
  expiresAt: number;
}

/**
 * 轻量 OpenList 只读 API 客户端：
 * - 缓存 password 模式下换取的 JWT，并在 401 时自动刷新重试一次；
 * - 缓存 `/api/me` 的 `base_path` 以便为非根目录只读账号正确拼出 `/d/` 播放入口。
 */
export class OpenListClient {
  private readonly jwtCache = new Map<string, CachedJwt>();
  private readonly basePathCache = new Map<string, { basePath: string; expiresAt: number }>();
  // 递增代际号，防止清缓存/改配置后仍在途的旧请求把旧 JWT 或旧 base_path 回填进缓存
  private cacheEpoch = 0;

  clearCache(): void {
    this.cacheEpoch += 1;
    this.jwtCache.clear();
    this.basePathCache.clear();
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    fetchImpl: typeof fetch,
    parentSignal?: AbortSignal,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("OPENLIST_TIMEOUT")), timeoutMs);
    const onAbort = () => controller.abort(parentSignal?.reason);
    if (parentSignal) {
      if (parentSignal.aborted) {
        controller.abort(parentSignal.reason);
      } else {
        parentSignal.addEventListener("abort", onAbort, { once: true });
      }
    }
    try {
      return await fetchImpl(url, { ...init, signal: controller.signal });
    } catch (err) {
      if (controller.signal.aborted && !parentSignal?.aborted) {
        throw new HubError(
          "OPENLIST_TIMEOUT",
          `连接 OpenList 超时（${Math.round(timeoutMs / 1000)}s），请确认本机 OpenList Desktop 正在运行`,
          502,
        );
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new HubError("OPENLIST_UNREACHABLE", `无法连接 OpenList：${msg}`, 502);
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onAbort);
    }
  }

  private async resolveAuthToken(
    ctx: OpenListRequestContext,
    forceRelogin = false,
  ): Promise<string | null> {
    const mode = ctx.config.authMode;
    if (mode === "guest") return null;
    if (mode === "token") {
      const tok = ctx.credentials?.token?.trim() ?? "";
      if (!tok) {
        throw new HubError("OPENLIST_AUTH_MISSING", "已选择 Token 鉴权但尚未填入 OpenList Token", 400);
      }
      return tok;
    }
    // mode === "password"
    const baseUrl = validateOpenListBaseUrl(ctx.config.baseUrl);
    const username = ctx.config.username.trim();
    const password = ctx.credentials?.password ?? "";
    if (!username || !password) {
      throw new HubError(
        "OPENLIST_AUTH_MISSING",
        "已选择账号密码鉴权，请填写 OpenList 用户名与密码",
        400,
      );
    }
    const cacheKey = `${baseUrl}|${username}`;
    const cached = !forceRelogin ? this.jwtCache.get(cacheKey) : undefined;
    if (cached && cached.expiresAt > Date.now()) {
      return cached.token;
    }
    const reqEpoch = this.cacheEpoch;
    const fetchImpl = ctx.fetchImpl ?? fetch;
    const resp = await this.fetchWithTimeout(
      `${baseUrl}/api/auth/login`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      },
      ctx.config.timeoutMs,
      fetchImpl,
      ctx.signal,
    );
    const json = (await resp.json().catch(() => null)) as
      | { code?: number; message?: string; data?: { token?: string } }
      | null;
    if (!resp.ok || !json || json.code !== 200 || !json.data?.token) {
      const reason = json?.message?.trim() || `HTTP ${resp.status}`;
      throw new HubError("OPENLIST_AUTH_FAILED", `OpenList 账号登录失败：${reason}`, 400);
    }
    // OpenList JWT 默认 48h 有效，本地保守缓存 6h；仅在代际未变更时回填
    if (reqEpoch === this.cacheEpoch) {
      this.jwtCache.set(cacheKey, {
        token: json.data.token,
        expiresAt: Date.now() + 6 * 60 * 60 * 1000,
      });
    }
    return json.data.token;
  }

  private async requestJson<T>(
    ctx: OpenListRequestContext,
    method: "GET" | "POST",
    endpoint: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const baseUrl = validateOpenListBaseUrl(ctx.config.baseUrl);
    const fetchImpl = ctx.fetchImpl ?? fetch;

    const attempt = async (forceRelogin: boolean): Promise<{ retry: boolean; data?: T }> => {
      const token = await this.resolveAuthToken(ctx, forceRelogin);
      const headers: Record<string, string> = { Accept: "application/json" };
      if (body) headers["Content-Type"] = "application/json";
      if (token) headers.Authorization = token;

      const resp = await this.fetchWithTimeout(
        `${baseUrl}${endpoint}`,
        {
          method,
          headers,
          ...(body ? { body: JSON.stringify(body) } : {}),
        },
        ctx.config.timeoutMs,
        fetchImpl,
        ctx.signal,
      );
      const parsed = (await resp.json().catch(() => null)) as
        | { code?: number; message?: string; data?: T }
        | null;

      const isUnauthorized = resp.status === 401 || parsed?.code === 401;
      if (isUnauthorized && ctx.config.authMode === "password" && !forceRelogin) {
        return { retry: true };
      }
      if (isUnauthorized) {
        const msg = parsed?.message?.trim() || "鉴权未通过（请检查游客开关、账号密码或 Token）";
        throw new HubError("OPENLIST_UNAUTHORIZED", `OpenList 鉴权失败：${msg}`, 400);
      }
      if (!resp.ok || !parsed || parsed.code !== 200) {
        const msg = parsed?.message?.trim() || `HTTP ${resp.status}`;
        const isRateLimited =
          resp.status === 429 ||
          parsed?.code === 429 ||
          /rate[\s_-]*limit|too\s+many\s+requests|频繁|限流|退避|backoff/i.test(msg);
        if (isRateLimited) {
          (ctx.logger ?? noopLogger).warn("hub", "upstream.rate_limited", "OpenList 上游触发限流（429）", {
            code: "OPENLIST_RATE_LIMITED",
            meta: { upstream: "openlist", httpStatus: 429 },
          });
          ctx.telemetry?.recordRuntimeEvent({
            category: "upstream",
            name: "openlist",
            status: "rate_limited",
            code: "OPENLIST_RATE_LIMITED",
            metrics: { httpStatus: 429, retryCount: 0 },
          });
          const retryRaw = resp.headers.get("retry-after")?.trim() ?? "";
          const retrySec = /^\d+$/.test(retryRaw) ? Number.parseInt(retryRaw, 10) : null;
          const hint =
            retrySec && retrySec > 0 ? `，建议 ${retrySec}s 后重试` : "，请稍后再试";
          throw new HubError(
            "OPENLIST_RATE_LIMITED",
            `OpenList 或上游网盘触发限流/退避（${msg}）${hint}`,
            429,
          );
        }
        const status: 400 | 403 | 404 | 502 =
          parsed?.code === 403 || resp.status === 403
            ? 403
            : parsed?.code === 404 || resp.status === 404
              ? 404
              : 502;
        if (status >= 500 || resp.status >= 500) {
          (ctx.logger ?? noopLogger).warn("hub", "upstream.error", `OpenList 上游返回错误（HTTP ${resp.status}）`, {
            code: "OPENLIST_API_ERROR",
            meta: { upstream: "openlist", httpStatus: resp.status },
          });
          ctx.telemetry?.recordRuntimeEvent({
            category: "upstream",
            name: "openlist",
            status: "failed",
            code: "OPENLIST_API_ERROR",
            metrics: { httpStatus: resp.status, retryCount: 0 },
          });
        }
        throw new HubError("OPENLIST_API_ERROR", `OpenList 返回错误：${msg}`, status);
      }
      return { retry: false, data: parsed.data as T };
    };

    const first = await attempt(false);
    if (first.retry) {
      const second = await attempt(true);
      return second.data as T;
    }
    return first.data as T;
  }

  async getUserBasePath(ctx: OpenListRequestContext): Promise<string> {
    const baseUrl = validateOpenListBaseUrl(ctx.config.baseUrl);
    const cacheKey = `${baseUrl}|${ctx.config.authMode}|${ctx.config.username.trim()}`;
    const cached = this.basePathCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.basePath;
    }
    const reqEpoch = this.cacheEpoch;
    try {
      const me = await this.requestJson<{ base_path?: string }>(ctx, "GET", "/api/me");
      const basePath = normalizeOpenListPath(me?.base_path, "/");
      if (reqEpoch === this.cacheEpoch) {
        this.basePathCache.set(cacheKey, {
          basePath,
          expiresAt: Date.now() + 10 * 60 * 1000,
        });
      }
      return basePath;
    } catch {
      // 受限 Token 无 /api/me 权限时短缓存 "/" 60s，避免每次浏览/点播都多打一次失败请求
      if (reqEpoch === this.cacheEpoch) {
        this.basePathCache.set(cacheKey, {
          basePath: "/",
          expiresAt: Date.now() + 60 * 1000,
        });
      }
      return "/";
    }
  }

  async listDir(
    ctx: OpenListRequestContext,
    rawPath: string,
    opts?: { refresh?: boolean },
  ): Promise<{ path: string; entries: OpenListRawEntry[]; total: number }> {
    const safePath = ensurePathWithinRoot(rawPath, ctx.config.rootPath);
    const data = await this.requestJson<{
      content?: OpenListRawEntry[] | null;
      total?: number;
    }>(ctx, "POST", "/api/fs/list", {
      path: safePath,
      password: "",
      page: 1,
      per_page: 0,
      refresh: opts?.refresh === true,
    });
    const entries = Array.isArray(data?.content)
      ? data.content.filter((e): e is OpenListRawEntry => Boolean(e && typeof e.name === "string"))
      : [];
    return {
      path: safePath,
      entries,
      total: typeof data?.total === "number" ? data.total : entries.length,
    };
  }

  async getFile(
    ctx: OpenListRequestContext,
    rawPath: string,
  ): Promise<OpenListRawEntry & { raw_url?: string; provider?: string }> {
    const safePath = ensurePathWithinRoot(rawPath, ctx.config.rootPath);
    const data = await this.requestJson<OpenListRawEntry & { raw_url?: string; provider?: string }>(
      ctx,
      "POST",
      "/api/fs/get",
      {
        path: safePath,
        password: "",
      },
    );
    if (!data || typeof data.name !== "string") {
      throw new HubError("OPENLIST_NOT_FOUND", `OpenList 中找不到条目：${safePath}`, 404);
    }
    return data;
  }

  async testConnection(ctx: OpenListRequestContext): Promise<{
    ok: true;
    rootPath: string;
    userBasePath: string;
    itemCount: number;
  }> {
    const rootPath = normalizeOpenListPath(ctx.config.rootPath, "/");
    const userBasePath = await this.getUserBasePath(ctx);
    const listed = await this.listDir(ctx, rootPath, { refresh: false });
    return {
      ok: true,
      rootPath: listed.path,
      userBasePath,
      itemCount: listed.entries.length,
    };
  }

  /**
   * 实时解析 OpenList 单个视频文件或剧集目录，返回最新签名直链与 `iina://weblink` 唤起链接。
   */
  async resolvePlayback(
    ctx: OpenListRequestContext,
    opts: {
      sourcePath: string;
      isDir?: boolean;
      episodePath?: string | null;
      preferredSeason?: number | null;
      preferredEpisode?: number | null;
      lastPlayedFile?: string | null;
      preferLastPlayed?: boolean;
    },
  ): Promise<OpenListResolvedPlayback> {
    const safeSource = ensurePathWithinRoot(opts.sourcePath, ctx.config.rootPath);
    const userBasePath = await this.getUserBasePath(ctx);

    let isDirSource = opts.isDir === true;
    let targetFilePath = safeSource;
    let episodes: OpenListEpisodeEntry[] | undefined;
    let siblingEntries: OpenListRawEntry[] | null = null;

    if (!isDirSource && !opts.episodePath) {
      const info = await this.getFile(ctx, safeSource);
      if (info.is_dir) {
        isDirSource = true;
      }
    }

    if (isDirSource) {
      const listed = await this.listDir(ctx, safeSource, { refresh: false });
      siblingEntries = listed.entries;
      episodes = buildSortedEpisodeList(safeSource, listed.entries);
      if (episodes.length === 0) {
        throw new HubError("OPENLIST_EMPTY_DIR", "该 OpenList 目录下没有可播放的视频文件", 404);
      }

      if (opts.episodePath?.trim()) {
        const requested = ensurePathWithinRoot(opts.episodePath, safeSource);
        const found = episodes.find((e) => e.path === requested);
        if (!found) {
          throw new HubError("OPENLIST_EPISODE_NOT_FOUND", "所选分集文件不在当前剧集目录中", 404);
        }
        targetFilePath = found.path;
      } else {
        // 默认续播顺序：显式指定季/集 > 上次 IINA 实播文件（preferLastPlayed） > 架子进度集数 > 第 1 集
        let chosen: OpenListEpisodeEntry | undefined;
        const matchByLast = () =>
          opts.lastPlayedFile?.trim()
            ? episodes!.find((e) => e.path === opts.lastPlayedFile)
            : undefined;
        const matchByPreferred = () =>
          opts.preferredEpisode && opts.preferredEpisode > 0
            ? episodes!.find(
                (e) =>
                  e.episode === opts.preferredEpisode &&
                  (!opts.preferredSeason || !e.season || e.season === opts.preferredSeason),
              )
            : undefined;
        if (opts.preferLastPlayed) {
          chosen = matchByLast() ?? matchByPreferred();
        } else {
          chosen = matchByPreferred() ?? matchByLast();
        }
        targetFilePath = (chosen ?? episodes[0]!).path;
      }
    }

    const fileInfo = await this.getFile(ctx, targetFilePath);
    if (fileInfo.is_dir) {
      throw new HubError("OPENLIST_TARGET_IS_DIR", "目标路径是文件夹而非视频文件", 400);
    }

    const playUrl = buildOpenListDownloadUrl(ctx.config.baseUrl, targetFilePath, {
      sign: fileInfo.sign,
      userBasePath,
    });

    // 同目录自动匹配外挂字幕（失败不影响主视频播放）
    let subtitleUrl: string | null = null;
    let subtitleName: string | null = null;
    try {
      const parentDir = dirnameOpenListPath(targetFilePath);
      const siblings =
        siblingEntries ??
        (await this.listDir(ctx, parentDir, { refresh: false })).entries;
      const matchedSub = findMatchingSubtitle(fileInfo.name, siblings);
      if (matchedSub) {
        const subPath = joinOpenListPath(parentDir, matchedSub.name);
        subtitleName = matchedSub.name;
        let subSign = typeof matchedSub.sign === "string" ? matchedSub.sign.trim() : "";
        if (!subSign) {
          try {
            const subInfo = await this.getFile(ctx, subPath);
            if (typeof subInfo.sign === "string" && subInfo.sign.trim()) {
              subSign = subInfo.sign.trim();
            }
          } catch {
            // 字幕刷新签名失败时回退无 sign 尝试，不阻断主视频播放
          }
        }
        subtitleUrl = buildOpenListDownloadUrl(ctx.config.baseUrl, subPath, {
          sign: subSign || undefined,
          userBasePath,
        });
      }
    } catch {
      // 字幕查询失败静默降级，保证主片秒开
    }

    const parsed = parseMediaNameFromPath(fileInfo.name, false);
    return {
      filePath: targetFilePath,
      fileName: fileInfo.name,
      playUrl,
      iinaUrl: buildIinaWeblinkUrl(playUrl, subtitleUrl),
      subtitleUrl,
      subtitleName,
      size: typeof fileInfo.size === "number" && Number.isFinite(fileInfo.size) ? fileInfo.size : 0,
      isDirSource,
      season: parsed.season,
      episode: parsed.episode,
      ...(episodes ? { episodes } : {}),
    };
  }
}
