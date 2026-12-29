/** Subtitle, scene-text, episode title cleaning, drama detection, and playback progress tracking. */

export const LOCAL_PLAYER_UTILITY_TITLES = new Set([
  "更新亮点", "release notes", "welcome to iina", "欢迎使用 iina",
  "preferences", "settings", "偏好设置", "设置", "inspector", "检查器",
  "about iina", "关于 iina", "open url", "打开 url", "log viewer", "日志查看器",
  "playlist", "播放列表", "history", "播放历史", "user scripts — user scripts",
  "window — opensubtitles", "opensubtitles", "user scripts",
]);

export const GENERIC_WINDOW_TITLES = new Set([
  "", "window", "无标题", "视频伴看", "播放器", "播放窗口", "小窗",
  "热门独播", "优酷", "youku", "哔哩哔哩", "bilibili", "b站", "哔哩哔哩 (macos)",
  "爱奇艺", "iqiyi", "芒果tv", "芒果", "mgtv", "腾讯视频", "tencentvideo",
  "飞牛播放器",
  "iina", "vlc", "quicktime", "quicktime player", "infuse", "mpv",
  ...LOCAL_PLAYER_UTILITY_TITLES,
]);

const MEDIA_FILE_EXT_RE =
  /\.(?:mp4|mkv|avi|mov|rmvb|rm|flv|wmv|webm|m4v|m2ts|mts|ts|mpg|mpeg|vob|3gp|ogv|f4v|asf|divx|iso|flac|mp3|m4a|aac|wav|opus|ogg)$/i;
const LOCAL_PATH_SUFFIX_RE = /\s+[—\-]\s+(?:~?\/|([A-Za-z]:[\\/])).+$/;
const LOCAL_PLAYER_SUFFIX_RE =
  /\s*[-_—|]\s*(?:IINA|VLC(?:\s+media\s+player)?|QuickTime(?:\s+Player)?|Infuse|mpv)\s*$/i;
const TECH_TAG_CORE =
  "(?:HD|BD)?(?:2160|1080|720|480)[pi]|4K|8K|Blu-?Ray|BDRip|BDMV|WEB-?DL|WEBRip|HDTV|HDRip|DVDRip|REMUX|" +
  "x264|x265|H\\.?264|H\\.?265|HEVC|AVC|AAC|AC3|DTS|DDP\\d(?:\\.\\d)?|FLAC|10bit|8bit|HDR10?\\+?|DoVi|" +
  "60fps|24fps|国语中字|中英双字|中英双字幕|国英双语|双语字幕|简繁中字|简繁字幕|内封字幕|特效字幕";
const TRAILING_TECH_BRACKET_RE = new RegExp(
  `(?:\\s*[\\[【(（]\\s*(?:[^\\]】)）]*\\b(?:${TECH_TAG_CORE})\\b[^\\]】)）]*|${TECH_TAG_CORE})\\s*[\\]】)）]\\s*)+$`,
  "i",
);
const TECH_TAIL_SPLIT_RE = new RegExp(
  `[.\\s_\\-]+(?:${TECH_TAG_CORE})(?:[.\\s_\\-].*)?$`,
  "i",
);
const TECH_HINT_RE = new RegExp(
  `[.\\s_\\-]+(?:${TECH_TAG_CORE})(?:[.\\s_\\-]|$)`,
  "i",
);
const EDITION_SUFFIX_RE =
  /(?:\s*[（(【\[]\s*(?:原声版?|国语版?|粤语版?|英语版?|日语版?|韩语版?|法语版?|中字|中英双字|双语版?|配音版?|未删减版?|导演剪辑版?|加长版?|重映版?|4K修复版?|修复版?|蓝光版?|高帧率版?|杜比版?|IMAX版?|普通话版?|高清版?|完整版?|纯享版?)\s*[）)】\]])+$/i;
const LEADING_TAG_CORE =
  "(?:中字|中英双字|中英双字幕|双语字幕|简繁中字|简繁字幕|内封字幕|特效字幕|内嵌字幕|外挂字幕|国英双语|国粤双语|" +
  "国语版?|粤语版?|英语版?|日语版?|韩语版?|原声版?|生肉|熟肉|未删减版?|导演剪辑版?|加长版?|4K修复版?|修复版?|蓝光版?|杜比版?|" +
  "压制|高码率|HDR10?\\+?|DoVi|4K|8K|(?:HD|BD)?(?:2160|1080|720|480)[pi]|Blu-?Ray|BDRip|WEB-?DL|WEBRip|HDTV|HDRip|" +
  "x264|x265|H\\.?264|H\\.?265|HEVC|AVC|AAC|AC3|DTS|FLAC|10bit|8bit|60fps|24fps)";
const LEADING_RELEASE_TAG_RE = new RegExp(
  `^(?:\\s*[【\\[（(]\\s*${LEADING_TAG_CORE}(?:[\\s/、·,，+\\-|]+${LEADING_TAG_CORE})*\\s*[】\\]）)]\\s*)+`,
  "i",
);
const TRAILING_RELEASE_YEAR_RE = /^(.*?)(?:\s*[（(](19\d{2}|20\d{2})[）)]|\s+(19\d{2}|20\d{2}))\s*$/;
const CREDITS_OR_TRAILER_LINE_RE = new RegExp(
  "^(?:" +
    "(?:总?(?:导演|编剧|制片人?|出品人?|监制|策划|统筹|摄影|剪辑|美术|配乐|作曲|作词|演唱|造型|服装|化妆|道具|灯光|录音|配音|特效|视效|字幕|宣传|发行)" +
    "|领衔主演|特别主演|友情出演|特别出演|特邀出演|联合主演|联合出品|出品方|承制方|演职员表|片尾曲|片头曲|主题曲|插曲|特别鸣谢|鸣谢)\\s*[：:·\\s]" +
    "|(?:演职员表|演职人员|工作人员|特别鸣谢|鸣谢|联合出品|本剧完|本集完|全剧终|剧终)$" +
    "|(?:下集预告|精彩预告|下期预告|下回预告|预告片|抢先看|片花|未完待续|敬请期待|精彩继续|下集看点|下期看点)(?:[：:·\\s].*)?$" +
    ")",
  "i",
);
const TRAILING_INLINE_LATIN_RE = /\s+([A-Za-z][A-Za-z0-9'’\",.!?;:\-\s]{6,})$/;

export const NOISE_SUBTITLE_KEYWORDS = [
  "继续观看", "继续观肴", "继续播放", "母源", "喂养出众", "乳源蛋白", "HMOs", "HMOS", "益生菌", "DHA",
  "飞鹤", "启萃", "标清", "高清", "超清", "蓝光", "480P", "720P", "1080P", "4K", "帧享", "杜比音效", "杜比视界",
  "跳过片头", "跳过片尾", "跳过广告", "来发弹幕", "发弹幕", "弹幕", "倍速", "选集",
  "升级白金会员", "升级会员", "开通会员", "解锁多端观影权益", "多端观影权益",
  "全屏观看", "退出全屏", "网页全屏", "全屏", "画中画", "自动连播", "更爽快", "了解详情",
  "999", "感冒灵", "三九", "独家冠名", "特约赞助", "合作伙伴", "联合呈现", "会员抢先看", "抢先看",
  "单片付费", "AAINC", "JPAEN", "JFAENS", "VANN",
  "KAILAS", "KAILA", "KAILAE", "OBSBOT", "BSBOT", "寻影Tail", "我不感冒", "感浪北",
  "贴山", "固浪贴", "含很贴", "暖暖的很贴心", "暖暖的 很贴心", "暖心时刻",
  "相逢有暖意", "后会皆友期", "后会皆友", "嗯厂首",
  "硬核低价藏不住", "硬核低价藏", "同程旅行", "同程超级省", "超级省",
  "腾讯视频TV版", "极光TV", "腾讯视频SVIP", "微信公众号",
  "只看Ta", "只看TA", "只看ta", "臻彩1080P", "臻彩", "升级SVIP", "升级VIP",
];

const AD_CLEAN_REGEXES: RegExp[] = [
  /(?:999|299|怒)?(?:感)?冒灵[A-Za-z0-9\s]*/gi,
  /独家冠名[：:]?/gi,
  /特约(?:赞助)?[：:]?/gi,
  /合作伙伴[：:]?/gi,
  /联合(?:呈现|赞助)[：:]?/gi,
  /首席(?:AI)?助手[：:]?/gi,
  /阿里\s*AI\s*助手[：:]?/gi,
  /(?:通义)?千问[：:]?/gi,
  /之千问/gi,
  /旅途安全官[：:]?/gi,
  /影像技术支持[：:]?/gi,
  /AAINC/gi,
  /VANN['’\s]*J[PF]AEN[S!！]?/gi,
  /[◎O0]?BSBOT|OBSBOT|寻影\s*Tail\d*/gi,
  /KAILA[SE]?/gi,
  /我不感冒|感浪北[^\s]*/gi,
  /相逢有暖意(?:\s*后会皆友期)?|后会皆友[期!！]?/gi,
  /暖暖的\s*很贴心|暖心时刻|(?:固浪|含很|很)贴山|嗯厂首/gi,
  /母源|喂养出众|乳源蛋白|HMOs?|益生菌|DHA/gi,
  /飞鹤|启萃|金领冠|安慕希|特仑苏|金典|纯甄|念慈菴/gi,
  /跳过(?:片头|片尾|广告)/gi,
  /来发弹幕|全屏观看|更爽快|了解详情/gi,
  /1080P(?:\s*SDR)?|720P|4K|蓝光|超清|高清|标清|帧享|倍速/gi,
  /芒果t?(?:v|V)?\s*独播/gi,
  /会员抢先看/gi,
  /(?:D[MIANU][AEI]{1,2}S|UAS)\s+[HFE]I?T+/gi,
  /(?:T?H?I?E)\s+R?O[AN]D|TE\s+HOAD/gi,
  /(?:同程(?:旅行)?|超级省)[：:\s]*(?:硬核低价藏(?:不住)?)?/gi,
  /硬核低价藏(?:不住)?/gi,
  /腾讯视频\s*(?:TV版|SVIP)[^\n]*/gi,
  /极光\s*TV[^\n]*/gi,
  /(?<![A-Za-z\u4e00-\u9fff])只看\s*Ta(?![A-Za-z])/gi,
  /臻彩(?:\s*(?:1080P|4K|HDR))?/gi,
  /升级\s*S?VIP/gi,
  /(?:[FfWw][oO0]?r[eE]?r?[eE]?r?|[rR]erer)[A-Za-z0-9\-\s]{2,20}(?:Side|Siae|Sie|Sute|Saae|Sh)\b/gi,
];

export const DISCLAIMER_KEYWORDS = [
  "资料来源于网络", "素材来源于网络", "画面来源于网络", "网络素材", "免责声明",
  "本故事纯属虚构", "如有雷同纯属巧合", "纯属虚构", "温馨提示", "特别提醒", "友情提示",
  "采访", "片段", "花絮",
];

const VLOG_CAPTION_PATTERNS: RegExp[] = [
  /[！!？?；;、\"“”/:@#\\|]/i,
  /活久见|爆笑|打脸|真相|震惊|实锤|名场面|高能|前方高能|片段|花絮/i,
  /^(?:MIS\s*S|VIP|4K|SDR|HDR|1080P|720P|480P|NG|HO)$/i,
  /\b(?:editor|edltor|director|producer|music|muslo|sound|photography|colourist|colorist|mixer|mlxor|performed|composed|titles|tltles|orchestra)\b/i,
  /^\d+(?:\.\d+)?\s*(?:分钟|秒|集全|%|P|K|X)?$/i,
  /^\d+\s*(?:小时\s*\d+\s*分(?:钟)?|分\s*\d+\s*秒)$/i,
  /^(?:还剩|剩余|共\d+|更新至|正在播放|即将播放|跳过|点击|查看全部|继续观看)/i,
  /^(?:小窗|弹幕|倍速|选集|清晰度|标清|高清|超清|蓝光|帧享|杜比|速看|详情|加追|下载|分享|猜你喜欢|精彩短视频|全部内容)$/i,
];

const EXTRA_COMMON_CJK = new Set(
  Array.from(
    "嗯噢哦哇嘛啥咯咧哟喽噜咱嗑嘎哒嚓噼啪呃喔嘿嗨呦咳呸哼咦呜哎呐啫啰哒嘟噔咚咔砰嘭蹭蹲揣兜嘞" +
      "婢妾朕陛诏嬷眸鬓钗瑾珏妃宸珺琰鬟榻匾衙驿丞匣簪翎戟弩禀侍膳婉莹岚汐瑾瑜皓轩睿昊曦",
  ),
);

const PROGRESS_LINE_RE =
  /^\s*\d{1,2}[:：]\d{2}(?:[:：]\d{2})?\s*(?:[/|｜\\Il]\s*|\s+1?)\d{1,2}[:：]\d{2}(?:[:：]\d{2})?\s*$/;
const VARIETY_TITLE_RE =
  /第\s*\d+\s*期|第[一二三四五六七八九十百]+期|(?:^|\s|\(|（)(?:上|下)(?:篇|\)|）)|先导[片篇]|首映[片篇]|超前营业|超前企划|加更|纯享|沉浸版|观察室|真人秀|好友团|团建|盛典|晚会|发布会|舞台|演唱会|脱口秀|访谈|vlog/i;

// ---------------------------------------------------------------------------
// Ratcliff/Obershelp SequenceMatcher (compatible with Python difflib)
// ---------------------------------------------------------------------------

export interface MatchingBlock {
  a: number;
  b: number;
  size: number;
}

function findLongestMatch(
  a: string,
  b: string,
  alo: number,
  ahi: number,
  blo: number,
  bhi: number,
): MatchingBlock {
  let bestI = alo;
  let bestJ = blo;
  let bestSize = 0;

  let j2len = new Map<number, number>();
  for (let i = alo; i < ahi; i++) {
    const ch = a[i];
    const newJ2len = new Map<number, number>();
    for (let j = blo; j < bhi; j++) {
      if (b[j] === ch) {
        const k = (j2len.get(j - 1) || 0) + 1;
        newJ2len.set(j, k);
        if (k > bestSize) {
          bestI = i - k + 1;
          bestJ = j - k + 1;
          bestSize = k;
        }
      }
    }
    j2len = newJ2len;
  }
  return { a: bestI, b: bestJ, size: bestSize };
}

export function getMatchingBlocks(a: string, b: string): MatchingBlock[] {
  const queue: Array<[number, number, number, number]> = [[0, a.length, 0, b.length]];
  const blocks: MatchingBlock[] = [];
  while (queue.length > 0) {
    const [alo, ahi, blo, bhi] = queue.pop()!;
    const x = findLongestMatch(a, b, alo, ahi, blo, bhi);
    if (x.size > 0) {
      blocks.push(x);
      if (alo < x.a && blo < x.b) {
        queue.push([alo, x.a, blo, x.b]);
      }
      if (x.a + x.size < ahi && x.b + x.size < bhi) {
        queue.push([x.a + x.size, ahi, x.b + x.size, bhi]);
      }
    }
  }
  blocks.sort((u, v) => (u.a - v.a) || (u.b - v.b));
  // Merge adjacent blocks
  const merged: MatchingBlock[] = [];
  for (const blk of blocks) {
    const prev = merged[merged.length - 1];
    if (prev && prev.a + prev.size === blk.a && prev.b + prev.size === blk.b) {
      prev.size += blk.size;
    } else {
      merged.push({ ...blk });
    }
  }
  return merged;
}

export function sequenceMatcherRatio(a: string, b: string): number {
  const total = a.length + b.length;
  if (total === 0) return 1.0;
  const blocks = getMatchingBlocks(a, b);
  let matches = 0;
  for (const blk of blocks) matches += blk.size;
  return (2.0 * matches) / total;
}

// ---------------------------------------------------------------------------
// Lazy GB2312 L1 / L2 and Big5 B1 character sets via Bun TextDecoder
// ---------------------------------------------------------------------------

let cjkSetsCache: { gbL1: Set<string>; gbL2: Set<string>; big5B1: Set<string> } | null = null;

function getCjkSets(): { gbL1: Set<string>; gbL2: Set<string>; big5B1: Set<string> } {
  if (cjkSetsCache) return cjkSetsCache;
  const gbL1 = new Set<string>();
  const gbL2 = new Set<string>();
  const big5B1 = new Set<string>();
  try {
    const decGb = new TextDecoder("gbk");
    const pair = new Uint8Array(2);
    for (let b1 = 0xb0; b1 <= 0xd7; b1++) {
      pair[0] = b1;
      for (let b2 = 0xa1; b2 <= 0xfe; b2++) {
        if (b1 === 0xd7 && b2 >= 0xfa) continue;
        pair[1] = b2;
        const s = decGb.decode(pair);
        if (s.length === 1 && s !== "\uFFFD") gbL1.add(s);
      }
    }
    for (let b1 = 0xd8; b1 <= 0xf7; b1++) {
      pair[0] = b1;
      for (let b2 = 0xa1; b2 <= 0xfe; b2++) {
        pair[1] = b2;
        const s = decGb.decode(pair);
        if (s.length === 1 && s !== "\uFFFD") gbL2.add(s);
      }
    }
  } catch {
    // Fallback if runtime lacks gbk decoder
  }
  try {
    const decB5 = new TextDecoder("big5");
    const pair = new Uint8Array(2);
    for (let b1 = 0xa4; b1 <= 0xc6; b1++) {
      pair[0] = b1;
      for (let b2 = 0x40; b2 <= 0xfe; b2++) {
        if (b2 > 0x7e && b2 < 0xa1) continue;
        pair[1] = b2;
        const s = decB5.decode(pair);
        if (s.length === 1 && s !== "\uFFFD") big5B1.add(s);
      }
    }
  } catch {
    // Fallback if runtime lacks big5 decoder
  }
  cjkSetsCache = { gbL1, gbL2, big5B1 };
  return cjkSetsCache;
}

function cjkFrequencyFlags(ch: string): [boolean, boolean] {
  const { gbL1, big5B1 } = getCjkSets();
  return [gbL1.has(ch), big5B1.has(ch)];
}

function isGb2312L2(ch: string): boolean {
  return getCjkSets().gbL2.has(ch);
}

// ---------------------------------------------------------------------------
// Core text utilities
// ---------------------------------------------------------------------------

export function isSimilar(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const minLen = Math.min(a.length, b.length);
  const maxLen = Math.max(a.length, b.length);
  if (minLen >= 4 && (b.includes(a) || a.includes(b)) && minLen / maxLen >= 0.7) {
    return true;
  }
  if (sequenceMatcherRatio(a, b) > 0.75) return true;
  const na = a.replace(/[\s：:，,。.！!？?、\"“”'‘’·]+/g, "");
  const nb = b.replace(/[\s：:，,。.！!？?、\"“”'‘’·]+/g, "");
  if (Math.min(na.length, nb.length) >= 6 && (na === nb || sequenceMatcherRatio(na, nb) > 0.78)) {
    return true;
  }
  return false;
}

export function detectContentMode(epTitle = "", dramaName = "", override = "auto"): "drama" | "variety" {
  const ov = (override || "auto").trim().toLowerCase();
  if (ov === "drama" || ov === "variety") return ov;
  const combined = `${dramaName || ""} ${epTitle || ""}`.trim();
  if (combined && VARIETY_TITLE_RE.test(combined)) return "variety";
  return "drama";
}

export function cleanSubtitleText(text: string): string {
  if (!text) return "";
  let t = text.trim();
  if (PROGRESS_LINE_RE.test(t)) return "";
  for (const pat of AD_CLEAN_REGEXES) {
    t = t.replace(pat, "");
  }
  t = t.replace(/^[［\[【]+([\u4e00-\u9fff]{1,4})[］\]】]*\s*/, "$1 ");
  t = t.replace(/^([\u4e00-\u9fff]{1,4})[【\[]+\s*/, "$1 ");
  t = t.replace(/^\d([\u4e00-\u9fff]{2,4})\s+\1(?:\s+|[：:])/, "$1：");
  t = t.replace(/^([\u4e00-\u9fff]{2,4})[：:]\s*\1(?:[：:、，,\s]+|(?=[你我他她它这那要看别真没嗯哦啊]))/, "$1：");
  t = t.replace(/^([\u4e00-\u9fff]{2,4})[①-⑳]\s*/, "$1：");
  t = t.replace(/([：:]\s*|\s+)(?:[0Oo∞×⑥①-⑳*•·▪◆▶►▷の\d]{2,}\s*)+/g, "$1");
  t = t.replace(/^[•·▪◆▶►▷∞*!！?？:：,，.\\/|~_\s]+|[•·▪◆▶►▷∞*!！?？:：,，.\\/|~_\s]+$/g, "").trim();
  if (/[\u4e00-\u9fff]/.test(t)) {
    // 仅在中文语境下剥离孤立的 OCR 首尾残字（如 "0你好"、"N 你好"、"你好。n"），防止破坏纯英文字幕单词
    t = t
      .replace(
        /^(?:0+(?=\s|[\u4e00-\u9fff•·▪◆▶►▷∞*:：,，.\\/|~_])|[NnOo](?=\s|[•·▪◆▶►▷∞*:：,，.\\/|~_]))+[•·▪◆▶►▷∞*:：,，.\\/|~_\s]*/,
        "",
      )
      .trim();
    t = t.replace(/(?:\s+|(?<=[。，、；：”’」）\]]))[Nn]+$/, "").trim();
    t = t.replace(/^[•·▪◆▶►▷∞*!！?？:：,，.\\/|~_\s]+|[•·▪◆▶►▷∞*!！?？:：,，.\\/|~_\s]+$/g, "").trim();
    t = t.replace(/\s*[=+|~\\]+[\d十]*$/, "").trim();
    t = t.replace(/[\.\s_~|—\-]+[a-zA-Z0-9\.\s_~|—\-]*$/, "").trim();
    t = t.replace(/\s+(?:罗的|财)$/, "").trim();
  }
  t = t.replace(/\s+/g, " ").trim();
  return t;
}

export function subtitleCjkRarity(text: string): [number, number] {
  if (!text) return [0, 0];
  const body = text.trim().replace(/^[\u4e00-\u9fff]{2,4}[：:]\s*/, "") || text.trim();
  let rareBoth = 0;
  let nonL1 = 0;
  for (const ch of body) {
    if (ch < "\u4e00" || ch > "\u9fff") continue;
    if (EXTRA_COMMON_CJK.has(ch)) continue;
    const [isL1, isB1] = cjkFrequencyFlags(ch);
    if (!isL1) {
      nonL1 += 1;
      if (!isB1) rareBoth += 1;
    }
  }
  return [rareBoth, nonL1];
}

export function isGarbledSubtitle(text: string): boolean {
  if (!text) return false;
  const body = text.trim().replace(/^[\u4e00-\u9fff]{2,4}[：:]\s*/, "") || text.trim();
  const hans = Array.from(body).filter((ch) => ch >= "\u4e00" && ch <= "\u9fff");
  if (hans.length < 3) return false;

  const colons = body.match(/[：:]/g);
  if (colons && colons.length >= 2 && (/\d/.test(body) || body.length >= 12)) {
    return true;
  }
  if (/\d+(?:\.\d+)?%\s*[。\-]/.test(body)) {
    return true;
  }

  const [rareBoth, nonL1] = subtitleCjkRarity(body);
  if (rareBoth >= 2) return true;
  if (nonL1 >= 3 && nonL1 / hans.length >= 0.35 && rareBoth >= 1) return true;
  return false;
}

export function extractSubtitleOcrConfidence(data: Record<string, unknown> | null | undefined): number | null {
  if (!data || typeof data !== "object") return null;
  const allOcr = data.all_ocr;
  if (!Array.isArray(allOcr) || allOcr.length === 0) return null;
  let weightedSum = 0.0;
  let totalWeight = 0;
  for (const item of allOcr) {
    if (!item || typeof item !== "object" || (item as Record<string, unknown>).role !== "subtitle") {
      continue;
    }
    const rawConf = (item as Record<string, unknown>).confidence;
    if (rawConf == null) continue;
    const conf = Number(rawConf);
    if (!Number.isFinite(conf)) continue;
    const weight = Math.max(1, String((item as Record<string, unknown>).text || "").trim().length);
    weightedSum += conf * weight;
    totalWeight += weight;
  }
  if (totalWeight <= 0) return null;
  return weightedSum / totalWeight;
}

const COMMON_SHORT_EN = new Set([
  "a", "i", "ah", "am", "an", "as", "at", "be", "by", "do", "dr", "eh",
  "er", "ex", "go", "ha", "he", "hi", "hm", "if", "in", "is", "it", "ma",
  "me", "mm", "mr", "ms", "my", "no", "of", "oh", "ok", "on", "or", "pa",
  "pm", "so", "to", "uh", "um", "up", "us", "vs", "we", "ya", "ye", "yo",
]);

const COMMON_LATIN_ACRONYMS = new Set([
  "OK", "OKAY", "VIP", "SVIP", "TV", "KTV", "DNA", "RNA", "PPT", "PDF", "USB", "URL", "APP",
  "CPU", "GPU", "RAM", "CEO", "CFO", "CTO", "COO", "HR", "PR", "IP", "IT", "AI", "AR", "VR",
  "UI", "UX", "ID", "IQ", "EQ", "PM", "AM", "DJ", "MC", "MV", "PV", "OP", "ED", "CV", "NP",
  "CP", "BG", "BL", "GL", "OS", "QA", "PK", "KO", "VS", "NO", "YES", "SOS", "ATM", "GPS",
  "ICU", "MRI", "PCR", "HIV", "GDP", "CPI", "NBA", "CBA", "MLB", "UFC", "FBI", "CIA", "USA",
  "UK", "CN", "JP", "KR", "NYC", "LA", "SMS", "BMW", "SUV", "MPV", "DIY", "FAQ", "BGM", "OST",
  "CG", "NG", "DVD", "CD", "PC", "MAC", "IOS", "SIM", "PIN", "OTP", "LED", "LCD", "POS", "ETC",
  "CBD", "KFC", "BBQ", "SPA", "WIFI", "HTTP", "HTML", "JSON", "SQL", "API", "SDK", "IDE", "CSS",
]);

const COMMON_ALLCAPS_EN_SUFFIX_RE =
  /(?:ING|TION|NESS|MENT|ABLE|ERRY|ORRY|ELLO|EASE|IGHT|OOD|INE|OVE|OME|ERE|ARE|OUR|OUT|EAR|ACK|EED|OOK|ALL|ILL|ESS)$/;

/** 拦截「OEOT且」「XQK工」这类把倒置外文标线/图案强行识成大写字母串+孤立单汉字的混杂乱码 */
function isGarbledMixedScriptSubtitle(text: string): boolean {
  const compact = text.trim().replace(/\s+/g, "");
  const m = /^([A-Z0-9]{3,})([\u4e00-\u9fff])$/.exec(compact) ?? /^([\u4e00-\u9fff])([A-Z0-9]{3,})$/.exec(compact);
  if (!m) return false;
  const asciiPart = /^[A-Z0-9]+$/.test(m[1]) ? m[1] : m[2];
  if (COMMON_LATIN_ACRONYMS.has(asciiPart)) return false;
  if (/^\d+$/.test(asciiPart)) return true;
  if (/[0-9]/.test(asciiPart)) return true;
  if (!/[AEIOU]/.test(asciiPart)) return true;
  if (asciiPart.length >= 4 && !COMMON_ALLCAPS_EN_SUFFIX_RE.test(asciiPart)) return true;
  return false;
}

function isValidShortLatinToken(tok: string): boolean {
  if (/^\d+$/.test(tok) || COMMON_SHORT_EN.has(tok.toLowerCase())) return true;
  if (
    tok.length === 2 &&
    /^[A-Za-z]{2}$/.test(tok) &&
    (tok === tok.toUpperCase() || (tok[0] === tok[0].toUpperCase() && tok[1] === tok[1].toLowerCase()))
  ) {
    return true;
  }
  return false;
}

function isGarbledLatinSubtitle(text: string): boolean {
  if (!text || /[\u4e00-\u9fff]/.test(text)) return false;
  const tokens = text.match(/[A-Za-z0-9']+/g) || [];
  if (tokens.length < 4) return false;
  const shortTokens = tokens.filter((tok) => tok.length <= 2);
  const nonWordShort = shortTokens.filter((tok) => !isValidShortLatinToken(tok));
  if (tokens.length >= 5 && shortTokens.length / tokens.length >= 0.5 && nonWordShort.length >= 1) {
    return true;
  }
  if (nonWordShort.length >= 2 && shortTokens.length / tokens.length >= 0.4) {
    return true;
  }
  const straySingles = tokens.filter(
    (tok) => tok.length === 1 && !["a", "i"].includes(tok.toLowerCase()) && !/^\d+$/.test(tok),
  );
  if (straySingles.length >= 3) return true;
  return false;
}

const NOISE_EXACT_SUBS = new Set([
  "弹", "強弹", "張弹", "張", "张", "強", "强", "关", "开", "弹关", "弹开", "全屏", "倍速", "选集",
  "标清", "高清", "超清", "重播", "连播", "设置", "音量", "画中画", "退出全屏", "网页全屏",
  "罗的", "财", "贴心", "暖暖的", "很贴心",
]);

export function isNoiseSubtitle(text: string): boolean {
  if (!text) return true;
  const t = text.trim();
  if (PROGRESS_LINE_RE.test(t)) return true;
  if (NOISE_EXACT_SUBS.has(t)) return true;
  if (!/\p{L}/u.test(t)) return true;
  if (!/[\u4e00-\u9fff]/.test(t) && /^[A-Za-z0-9@◎._\-]{1,12}$/.test(t)) return true;
  if (
    !/[\u4e00-\u9fff]/.test(t) &&
    /^[\dA-Za-z@◎©®™#§._\-()（）\[\]【】\s]{1,16}$/.test(t) &&
    !/[A-Za-z]{3,}/.test(t)
  ) {
    return true;
  }
  if (/[©®™§¶†‡]/.test(t) || /[（(]\s*[#@$%^*+~=\\/|]\s*[）)]/.test(t)) {
    return true;
  }
  if (t.length <= 1 && !/[\u4e00-\u9fff]/.test(t)) return true;
  const hans = t.match(/[\u4e00-\u9fff]/g) || [];
  const puncts = t.match(/[:：\-—/\\()（）\[\]【】「」『』<>›‹•·_=+|~]/g) || [];
  if (hans.length === 1 && !/[A-Za-z]{2,}/.test(t) && /\d/.test(t) && puncts.length >= 2) {
    return true;
  }
  if (CREDITS_OR_TRAILER_LINE_RE.test(t)) return true;
  if (NOISE_SUBTITLE_KEYWORDS.some((kw) => t.includes(kw))) return true;
  if (isGarbledMixedScriptSubtitle(t)) return true;
  if (isGarbledLatinSubtitle(t)) return true;
  return isGarbledSubtitle(t);
}

export const VALID_SUBTITLE_LANG_INPUTS = new Set([
  "auto", "zh", "zh-only", "cn", "chinese", "all", "bilingual", "raw",
]);

export function normalizeSubtitleLang(lang?: string | null): "auto" | "zh" | "all" {
  const raw = (lang || "auto").trim().toLowerCase();
  if (raw === "zh" || raw === "zh-only" || raw === "cn" || raw === "chinese") return "zh";
  if (raw === "all" || raw === "bilingual" || raw === "raw") return "all";
  return "auto";
}

export function hasCjk(text: string): boolean {
  return Boolean(text && /[\u4e00-\u9fff]/.test(text));
}

export function isSubstantialLatinLine(text: string): boolean {
  if (!text || hasCjk(text)) return false;
  const words: string[] = [];
  let cur = "";
  let alphaCount = 0;
  for (const ch of text) {
    if (/\p{L}/u.test(ch) && !(ch >= "\u4e00" && ch <= "\u9fff")) {
      alphaCount += 1;
      cur += ch;
    } else {
      if (cur.length >= 2) words.push(cur);
      cur = "";
    }
  }
  if (cur.length >= 2) words.push(cur);
  if (words.length >= 2) return true;
  return alphaCount >= 5;
}

export function detectBilingualSubtitles(rawSubs: unknown[]): boolean {
  if (!Array.isArray(rawSubs) || rawSubs.length === 0) return false;
  const cleaned: string[] = [];
  for (const s of rawSubs) {
    if (!s || typeof s !== "string") continue;
    const item = cleanSubtitleText(s);
    if (item && !isNoiseSubtitle(item)) cleaned.push(item);
  }
  return cleaned.some((i) => hasCjk(i)) && cleaned.some((i) => isSubstantialLatinLine(i));
}

function stripInlineTrailingLatin(text: string): string {
  if (!text) return text;
  const hans = text.match(/[\u4e00-\u9fff]/g) || [];
  if (hans.length < 2) return text;
  const m = TRAILING_INLINE_LATIN_RE.exec(text);
  if (!m) return text;
  const tail = m[1].trim();
  const words = tail.match(/[A-Za-z]{2,}/g) || [];
  const totalLen = words.reduce((acc, w) => acc + w.length, 0);
  if (words.length >= 2 && totalLen >= 8) {
    const head = text.slice(0, m.index).trim();
    if (head && hasCjk(head)) return head;
  }
  return text;
}

export function cleanSubtitlesList(
  rawSubs: unknown[],
  opts: { subtitleLang?: string } = {},
): string {
  let cleaned: string[] = [];
  for (const s of rawSubs || []) {
    if (!s || typeof s !== "string") continue;
    const item = cleanSubtitleText(s);
    if (item && !isNoiseSubtitle(item)) cleaned.push(item);
  }
  if (cleaned.length === 0) return "";
  const mode = normalizeSubtitleLang(opts.subtitleLang);
  if (mode === "zh") {
    cleaned = cleaned.filter((i) => hasCjk(i)).map(stripInlineTrailingLatin);
  } else if (mode === "auto" && cleaned.some((i) => hasCjk(i))) {
    cleaned = cleaned.filter((i) => hasCjk(i)).map(stripInlineTrailingLatin);
  }
  return cleaned.filter(Boolean).join(" ").trim();
}

function isGenericOrUtilityTitle(normalized: string): boolean {
  const low = (normalized || "").trim().toLowerCase();
  if (GENERIC_WINDOW_TITLES.has(low)) return true;
  if (low.startsWith("window — ") || low.startsWith("window - ")) return true;
  return false;
}

const URL_EXT_QUERY_RE =
  /(\.(?:mp4|mkv|avi|mov|rmvb|rm|flv|wmv|webm|m4v|m2ts|mts|ts|mpg|mpeg|vob|3gp|ogv|f4v|asf|divx|iso|flac|mp3|m4a|aac|wav|opus|ogg))[?#].*$/i;
const SIGNED_QUERY_TAIL_RE =
  /[?&](?:sign|signature|token|access_token|auth|expires|ossaccesskeyid|x-amz-[a-z0-9-]+)=.*$/i;

function safeDecodePercent(raw: string): string {
  if (!/%[0-9A-Fa-f]{2}/.test(raw)) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** 剥离 HTTP(S) 直链前缀、查询参数（如 OpenList `?sign=...`）、锚点与 URL 编码，防临时签名落库或破坏片名匹配 */
function stripUrlNoiseFromTitle(raw: string): { text: string; stripped: boolean } {
  let t = raw.trim();
  let stripped = false;
  if (/^https?:\/\//i.test(t)) {
    try {
      const parsed = new URL(t);
      const lastSeg = parsed.pathname.split("/").filter(Boolean).pop() ?? "";
      if (lastSeg) {
        t = lastSeg;
        stripped = true;
      }
    } catch {
      const noQuery = t.replace(/[?#].*$/, "");
      const lastSeg = noQuery.split("/").filter(Boolean).pop() ?? "";
      if (lastSeg) {
        t = lastSeg;
        stripped = true;
      }
    }
  }
  const afterExtQuery = t.replace(URL_EXT_QUERY_RE, "$1");
  if (afterExtQuery !== t) {
    t = afterExtQuery;
    stripped = true;
  }
  const afterSignedQuery = t.replace(SIGNED_QUERY_TAIL_RE, "").trim();
  if (afterSignedQuery && afterSignedQuery !== t) {
    t = afterSignedQuery;
    stripped = true;
  }
  const decoded = safeDecodePercent(t);
  if (decoded !== t) {
    t = decoded;
    stripped = true;
  }
  return { text: t.trim() || raw.trim(), stripped };
}

function cleanLocalFilenameTitle(text: string): string {
  const urlCleaned = stripUrlNoiseFromTitle(text);
  let t = urlCleaned.text;
  let hadLocalHint = urlCleaned.stripped;

  const strippedPath = t.replace(LOCAL_PATH_SUFFIX_RE, "").trim();
  if (strippedPath !== t) {
    t = strippedPath;
    hadLocalHint = true;
  }

  const strippedApp = t.replace(LOCAL_PLAYER_SUFFIX_RE, "").trim();
  if (strippedApp !== t) {
    t = strippedApp;
    hadLocalHint = true;
  }

  const strippedExt = t.replace(MEDIA_FILE_EXT_RE, "").trim();
  if (strippedExt !== t) {
    t = strippedExt;
    hadLocalHint = true;
  }

  const strippedBracket = t.replace(TRAILING_TECH_BRACKET_RE, "").trim();
  if (strippedBracket) {
    if (strippedBracket !== t) hadLocalHint = true;
    t = strippedBracket;
  }

  if (hadLocalHint || TECH_HINT_RE.test(t)) {
    const mTech = TECH_TAIL_SPLIT_RE.exec(t);
    if (mTech) {
      const head = t.slice(0, mTech.index).trim();
      if (head && (/[\u4e00-\u9fff]/.test(head) || head.length >= 2)) {
        t = head;
        hadLocalHint = true;
      }
    }
  }

  if (
    hadLocalHint ||
    (!t.includes(" ") && /\.(?:S\d+E\d+|EP?\d+|第\s*\d+\s*[集期话回章部])/i.test(t))
  ) {
    if (!t.includes(" ")) {
      t = t.replace(/(?<=[^\s.]{2})\.(?=[^\s.])|(?<=[^\s.])\.(?=[^\s.]{2})/g, " ");
      t = t.replace(/\s+/g, " ").trim();
    }
  }

  t = t.replace(/^[-_—.]+|[-_—.]+$/g, "").trim();
  return t || text.trim();
}

export function cleanEpisodeTitle(title: string): string {
  if (!title) return "视频伴看";
  const normalized = title
    .replace(/[\u00a0\u200b\u200c\u200d\ufeff]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (isGenericOrUtilityTitle(normalized)) return "视频伴看";
  let t = cleanLocalFilenameTitle(normalized);
  if (isGenericOrUtilityTitle(t)) return "视频伴看";
  t = t.replace(
    /[-_—|]\s*(电视剧|电影|动漫|综艺|纪录片)?[-_—|]?(高清|正版|完整|在线观看|视频|优酷|爱奇艺|腾讯视频|哔哩哔哩|bilibili|芒果TV|芒果|MGTV).*$/i,
    "",
  );
  t = t.replace(
    /\s*[-_—|]\s*(优酷|Youku|bilibili|哔哩哔哩|iQIYI|爱奇艺|腾讯视频|芒果TV|芒果|MGTV).*$/i,
    "",
  );
  t = t.replace(EDITION_SUFFIX_RE, "").trim();
  const strippedLeading = t.replace(LEADING_RELEASE_TAG_RE, "").trim();
  if (strippedLeading) t = strippedLeading;
  return t.trim() || normalized;
}

/**
 * 提取适合 TMDB `/search/multi` 检索的纯片名与可选发布年份。
 * 保留纯年份片名（如 `2046`、`1917`），仅当年份前存在实质片名时拆分出 `year`。
 */
export function extractTitleAndYearHint(rawTitle: string): { title: string; year: number | null } {
  const cleaned = cleanEpisodeTitle(rawTitle);
  if (!cleaned || isGenericOrUtilityTitle(cleaned)) {
    return { title: "", year: null };
  }
  const strippedLeading = cleaned.replace(LEADING_RELEASE_TAG_RE, "").trim() || cleaned;
  const mYear = TRAILING_RELEASE_YEAR_RE.exec(strippedLeading);
  if (mYear) {
    const head = (mYear[1] ?? "").replace(/^[-_—|.：:]+|[-_—|.：:]+$/g, "").trim();
    const yr = Number(mYear[2] || mYear[3]);
    const maxYear = mYear[2] ? 2099 : new Date().getFullYear() + 2;
    if (head && (/[\u4e00-\u9fff]/.test(head) || head.length >= 2) && Number.isFinite(yr) && yr >= 1900 && yr <= maxYear) {
      return { title: head, year: yr };
    }
  }
  return { title: strippedLeading, year: null };
}

export function cleanSceneTextsList(rawSceneTexts: unknown[], currentSub = "", epTitle = ""): string {
  if (!Array.isArray(rawSceneTexts) || rawSceneTexts.length === 0) return "";
  const cleaned: string[] = [];
  const cleanEp = epTitle ? cleanEpisodeTitle(epTitle) : "";
  for (const s of rawSceneTexts) {
    if (!s || typeof s !== "string") continue;
    let item = cleanSubtitleText(s);
    item = item.replace(/\s+[a-zA-Z0-9]$/, "").trim();
    if (!item || item.length < 2 || isNoiseSubtitle(item)) continue;
    if (DISCLAIMER_KEYWORDS.some((kw) => item.includes(kw))) continue;
    if (/^[\d:：/.\-\s~%]+$/.test(item)) continue;
    if (currentSub && (currentSub.includes(item) || isSimilar(item, currentSub))) continue;
    if (cleanEp && (item === cleanEp || isSimilar(item, cleanEp))) continue;
    if (!cleaned.some((prev) => isSimilar(item, prev))) {
      cleaned.push(item);
    }
  }
  return cleaned.slice(0, 3).join(" / ").trim();
}

export function formatFaceContext(faceSummary: string, onScreenChars?: unknown[] | null): string {
  const summary = (faceSummary || "").trim();
  const chars = (onScreenChars || [])
    .map((c) => String(c ?? "").trim())
    .filter(Boolean);
  if (summary && chars.length > 0) return `${summary}·疑似:${chars.join("、")}`;
  if (chars.length > 0) return `疑似:${chars.join("、")}`;
  return summary;
}

export function extractDramaName(title: string): string {
  if (!title) return "默认剧集";
  const normTitle = title
    .replace(/[\u00a0\u200b\u200c\u200d\ufeff]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (DISCLAIMER_KEYWORDS.some((kw) => normTitle.includes(kw)) || /^\d{4}年/.test(normTitle)) {
    return "默认剧集";
  }
  if (isGenericOrUtilityTitle(normTitle)) return "默认剧集";
  const cleaned = cleanEpisodeTitle(normTitle);
  if (!cleaned || isGenericOrUtilityTitle(cleaned)) return cleaned || "默认剧集";
  if (DISCLAIMER_KEYWORDS.some((kw) => cleaned.includes(kw)) || /^\d{4}年/.test(cleaned)) {
    return "默认剧集";
  }

  // 仅当括号后仍有实质片名时才剥离前导发布组/标签括号，避免误删《【我推的孩子】 第1集》类片名本身
  let s = cleaned;
  for (let i = 0; i < 5; i += 1) {
    const leadingBracketMatch = /^[\[【(（]([^\]】)）]+)[\]】)）]\s*(.+)$/.exec(s);
    if (!leadingBracketMatch) break;
    const inside = (leadingBracketMatch[1] ?? "").trim();
    const after = (leadingBracketMatch[2] ?? "").trim();
    const afterIsOnlyEp =
      /^(?:第\s*\d+\s*[集期话回章部]|S\d+E\d+|EP\s*\d+|E\s*\d+|第[一二三四五六七八九十百]+[集期话回章部])(?:\s|$)/i.test(
        after,
      );
    if (afterIsOnlyEp) {
      s = inside;
      break;
    }
    s = after;
  }
  s = s.replace(/^[Oo0•·▪◆▶►▷\s]+/, "").trim();

  const patterns = [
    // (?<![A-Za-z]) 防止把英文单词末尾的 e/ep + 年份（如 "Love 2025"）误切为剧名 "Lov" + 第 2025 集
    /^(.*?)(?:\s+|[-_—|：:])*(?<![A-Za-z])(?:第\s*\d+\s*[集期话回章部]|S\d+E\d+|EP\s*\d+|E\s*\d+|第[一二三四五六七八九十百]+[集期话回章部])/i,
    /^(.*?)(?:\s+|[-_—|])+\d{4}[-./]\d{1,2}[-./]\d{1,2}(?:期)?(?:\s|$|[：:（(])/i,
    /^(.*?)(?:\s+|[-_—|])+(?:加更版|抢鲜版|抢先版|沉浸版|纯享版|会员(?:尊享)?版|SVIP版|VIP版|超前点播|超前营业|先导[片篇]|花絮|特辑|彩蛋|番外[篇]?|预告[片]?|幕后|精华版)(?:[上下中全]|\d+)?(?:\s*[：:.\-—]|$)/i,
  ];
  let drama = "";
  for (const pat of patterns) {
    const m = pat.exec(s);
    if (m && m[1].trim()) {
      drama = m[1].trim();
      break;
    }
  }
  if (!drama) {
    const mYear = TRAILING_RELEASE_YEAR_RE.exec(s);
    if (mYear) {
      const head = (mYear[1] ?? "").trim();
      const yr = Number(mYear[2] || mYear[3]);
      const maxYear = mYear[2] ? 2099 : new Date().getFullYear() + 2;
      if (head && (/[\u4e00-\u9fff]/.test(head) || head.length >= 2) && Number.isFinite(yr) && yr >= 1900 && yr <= maxYear) {
        drama = head;
      }
    }
  }
  if (!drama) {
    const mRange = /^(.*?)(?:\s+|[-_—|])+\d{1,4}\s*[-~～]\s*\d{1,4}\s*$/.exec(s);
    if (mRange && mRange[1].trim()) drama = mRange[1].trim();
  }
  if (!drama) {
    const m2 = /^(.*?)(?:\s+|[-_—|])+(\d{1,4})(?:\s+\d{1,4})*$/.exec(s);
    if (m2 && m2[1].trim()) {
      const trailingNum = Number(m2[2]);
      const isPreservedYear =
        m2[2].length === 4 &&
        Number.isFinite(trailingNum) &&
        trailingNum >= 1900 &&
        trailingNum <= 2099;
      drama = isPreservedYear ? s : m2[1].trim();
    } else {
      drama = s;
    }
  }

  drama = drama.replace(/^《(.*)》$/, "$1").trim();
  drama = drama.replace(/^[-_—|.：:]+|[-_—|.：:]+$/g, "").trim();
  return drama || cleaned;
}

const IMPLAUSIBLE_DRAMA_NAMES = new Set([
  "默认剧集", "视频伴看", "未知", "播放器", "播放窗口", "小窗", "Window", "无标题", "解说", "自嘲",
]);

export function isPlausibleDramaName(name: string): boolean {
  if (!name || IMPLAUSIBLE_DRAMA_NAMES.has(name)) return false;
  if (name.length < 2 || name.length > 30) return false;
  if (!/[\u4e00-\u9fff]/.test(name) && name.length < 4) return false;
  if (VLOG_CAPTION_PATTERNS.some((pat) => pat.test(name))) return false;
  return true;
}

export function resolveDetectedDrama(data: Record<string, unknown> | null | undefined, epTitle: string): string {
  const rawDrama =
    data && typeof data === "object" && typeof data.drama_name === "string"
      ? data.drama_name.trim()
      : "";
  if (rawDrama) {
    const cleaned = extractDramaName(rawDrama);
    if (isPlausibleDramaName(cleaned)) return cleaned;
    if (isPlausibleDramaName(rawDrama)) return rawDrama;
  }
  return extractDramaName(epTitle);
}

export class DramaSwitchGuard {
  private pendingDrama = "";
  private pendingCount = 0;

  constructor(private readonly ocrConfirmFrames = 3) {}

  reset(): void {
    this.pendingDrama = "";
    this.pendingCount = 0;
  }

  shouldSwitch(
    currentDrama: string | null | undefined,
    detectedDrama: string,
    titleFromOcr = false,
  ): boolean {
    if (
      !detectedDrama ||
      !isPlausibleDramaName(detectedDrama) ||
      detectedDrama === currentDrama ||
      (currentDrama && isSimilar(detectedDrama, currentDrama))
    ) {
      this.reset();
      return false;
    }

    if (!titleFromOcr || !currentDrama) {
      this.reset();
      return true;
    }

    if (detectedDrama === this.pendingDrama) {
      this.pendingCount += 1;
    } else {
      this.pendingDrama = detectedDrama;
      this.pendingCount = 1;
    }

    if (this.pendingCount >= this.ocrConfirmFrames) {
      this.reset();
      return true;
    }
    return false;
  }
}

export function shortProgressTag(progress: string, fallback = ""): string {
  const raw =
    (progress || "").split("/")[0].replace("(已暂停)", "").trim() || fallback.trim();
  if (!raw) return "";
  const prefix = raw.startsWith("~") ? "~" : "";
  let core = raw.replace(/^~+/, "").trim();
  if (core.startsWith("00:") && core.split(":").length === 3) {
    core = core.slice(3);
  }
  return `${prefix}${core}`;
}

export function parseHmsToSec(hms: string): number | null {
  const cleaned = (hms || "")
    .split("/")[0]
    .replace("（已暂停）", "")
    .replace("(已暂停)", "")
    .trim()
    .replace(/^~/, "");
  const parts = cleaned
    .split(":")
    .filter((p) => /^\d+$/.test(p.trim()))
    .map((p) => Number.parseInt(p.trim(), 10));
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return null;
}

export function formatSecToHms(sec: number): string {
  const secI = Math.max(0, Math.round(sec));
  const h = Math.floor(secI / 3600);
  const m = Math.floor((secI % 3600) / 60);
  const s = secI % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export class ProgressTracker {
  static readonly MAX_SINGLE_PLAYBACK_SEC = 6 * 3600;

  anchorSec: number | null = null;
  anchorWallTime: number | null = null;
  totalDurationStr = "";
  totalDurationSec: number | null = null;
  paused = false;

  update(rawProgress: string, isPaused = false): string {
    const now = Date.now() / 1000;
    if (isPaused && !this.paused) {
      if (this.anchorSec !== null && this.anchorWallTime !== null) {
        this.anchorSec = this.anchorSec + (now - this.anchorWallTime);
      }
      this.anchorWallTime = now;
      this.paused = true;
    } else if (!isPaused && this.paused) {
      this.anchorWallTime = now;
      this.paused = false;
    }

    if (rawProgress) {
      const m = /(\d{1,2}:\d{2}(?::\d{2})?)\s*\/\s*(\d{1,2}:\d{2}(?::\d{2})?)/.exec(rawProgress);
      if (m) {
        const [, curStr, totStr] = m;
        const sec = parseHmsToSec(curStr);
        const totSec = parseHmsToSec(totStr);
        if (sec !== null && (totSec === null || totSec <= 0 || sec <= totSec + 30)) {
          this.anchorSec = sec;
          this.anchorWallTime = now;
          this.totalDurationStr = totStr;
          this.totalDurationSec = totSec !== null && totSec > 0 ? totSec : null;
          return `${formatSecToHms(sec)} / ${totStr}`;
        }
      }
      const mSingle = /^\s*~?(\d{1,2}:\d{2}(?::\d{2})?)\s*$/.exec(rawProgress);
      if (mSingle) {
        const sec = parseHmsToSec(mSingle[1]);
        if (sec !== null) {
          const plausible =
            this.totalDurationSec !== null
              ? sec <= this.totalDurationSec + 30
              : sec < ProgressTracker.MAX_SINGLE_PLAYBACK_SEC;
          if (plausible) {
            this.anchorSec = sec;
            this.anchorWallTime = now;
            if (this.totalDurationStr) {
              return `${formatSecToHms(sec)} / ${this.totalDurationStr}`;
            }
            return formatSecToHms(sec);
          }
        }
      }
    }

    if (this.anchorSec !== null && this.anchorWallTime !== null) {
      let estSec = this.paused ? this.anchorSec : this.anchorSec + (now - this.anchorWallTime);
      if (this.paused) this.anchorWallTime = now;
      if (this.totalDurationSec !== null && estSec > this.totalDurationSec) {
        estSec = this.totalDurationSec;
      }
      if (this.totalDurationStr) {
        return `~${formatSecToHms(estSec)} / ${this.totalDurationStr}`;
      }
      return `~${formatSecToHms(estSec)}`;
    }

    return "";
  }
}

const TRAD_NAME_MAP: Record<string, string> = {
  "吳": "吴", "陳": "陈", "張": "张", "劉": "刘", "趙": "赵", "楊": "杨", "黃": "黄",
  "葉": "叶", "蘇": "苏", "鄭": "郑", "許": "许", "謝": "谢", "馬": "马", "羅": "罗",
  "鍾": "钟", "譚": "谭", "鄧": "邓", "韓": "韩", "馮": "冯", "蕭": "萧", "盧": "卢",
  "蔣": "蒋", "賈": "贾", "薛": "薛", "閻": "阎", "龔": "龚", "萬": "万", "華": "华",
  "喬": "乔", "賴": "赖", "湯": "汤", "龐": "庞", "蘭": "兰", "嚴": "严", "齊": "齐",
  "魯": "鲁", "韋": "韦", "溫": "温", "莊": "庄", "歐": "欧", "陽": "阳", "孫": "孙",
  "陸": "陆", "顧": "顾", "錢": "钱", "麗": "丽", "傑": "杰", "偉": "伟", "凱": "凯",
  "軒": "轩", "澤": "泽", "銘": "铭", "韻": "韵", "瑩": "莹", "靜": "静", "潔": "洁",
  "寧": "宁", "瑤": "瑶", "夢": "梦", "歡": "欢", "樂": "乐", "嵐": "岚", "龍": "龙",
  "鳳": "凤", "飛": "飞", "雲": "云", "書": "书", "藝": "艺", "東": "东", "國": "国",
  "慶": "庆", "輝": "辉", "濤": "涛", "軍": "军", "亞": "亚", "寶": "宝", "達": "达",
  "遠": "远", "開": "开", "愛": "爱", "曉": "晓", "紅": "红", "藍": "蓝", "綠": "绿",
  "銀": "银", "鐵": "铁", "長": "长", "風": "风", "電": "电", "鳥": "鸟", "魚": "鱼",
  "鶴": "鹤", "鵬": "鹏", "鴻": "鸿", "齡": "龄", "麥": "麦",
};

function translateTradName(s: string): string {
  let out = "";
  for (const ch of s) {
    out += TRAD_NAME_MAP[ch] ?? ch;
  }
  return out;
}

const EXPLICIT_SPEAKER_RE =
  /^\s*([*•·▪◆▶►▷∞]?[\u3400-\u4dbf\u4e00-\u9fff\u{20000}-\u{2ebef}]{1,4}|[*•·▪◆▶►▷∞\u4e00-\u9fff]?[A-Za-z][A-Za-z0-9'\-]{2,15})\s*[：:]\s*(.+)$/u;
const SPACED_TWO_HAN_SPEAKER_RE = /^([\u4e00-\u9fff])\s+([\u4e00-\u9fff])\s+([\u4e00-\u9fff].+)$/;
const SPACED_SPEAKER_RE =
  /^([*•·▪◆▶►▷∞]?[\u4e00-\u9fff]{1,4}|[*•·▪◆▶►▷∞\u4e00-\u9fff]?[A-Za-z][A-Za-z0-9'\-]{2,15})\s+([\u4e00-\u9fff].+)$/;
const CLEAN_CJK_NAME_RE = /^[\u4e00-\u9fff]{2,3}$/;
const CLEAN_LATIN_NAME_RE = /^[A-Z][a-z]{2,14}$/;
const NON_SPEAKER_WORDS = new Set([
  "同程", "请不要", "解锁", "日图", "超级", "广告", "订阅", "关注", "点击", "立即", "下载", "扫码",
  "腾讯", "优酷", "芒果", "爱奇艺", "哔哩哔哩", "极光", "旅行", "正常", "工作", "人员", "还有", "已经",
  "就是", "是有", "我不", "我真的", "好的", "是的", "对呀", "不是", "没有", "可以", "因为", "所以",
  "但是", "如果", "这个", "那个", "怎么", "什么", "为什么", "真的", "觉得", "我们", "你们", "他们",
  "她们", "大家", "其实", "然后", "而且", "或者", "不过", "虽然", "可能", "应该", "肯定", "一定",
  "非常", "特别", "有点", "一下", "一点", "一般", "一起", "你好", "再见", "谢谢", "抱歉", "不好意思",
]);

export function splitVarietySpeaker(text: string): [string, string] {
  if (!text) return ["", ""];
  const m = EXPLICIT_SPEAKER_RE.exec(text.trim());
  if (!m) return ["", text.trim()];
  return [m[1].trim(), m[2].trim()];
}

export function isSimilarSubtitle(a: string, b: string, opts: { isVariety?: boolean } = {}): boolean {
  if (isSimilar(a, b)) return true;
  if (!opts.isVariety || !a || !b) return false;
  const [, bodyA] = splitVarietySpeaker(a);
  const [, bodyB] = splitVarietySpeaker(b);
  if (!bodyA || !bodyB) return false;
  if (bodyA === bodyB) return true;
  return isSimilar(bodyA, bodyB);
}

const SUB_PUNCT_RE = /[\s：:，,。.！!？?、\"“”'‘’·•▪◆▶►▷\-_~|/\\()（）\[\]【】]+/g;

function subtitleBodyForJitter(text: string, isVariety: boolean): string {
  if (!text) return "";
  if (isVariety) {
    const [, body] = splitVarietySpeaker(text);
    return body || text.trim();
  }
  return text.trim();
}

export function isOcrJitterVariant(
  a: string,
  b: string,
  opts: {
    isVariety?: boolean;
    relaxed?: boolean;
    minConf?: number | null;
    isSceneChange?: boolean;
  } = {},
): boolean {
  const isVariety = Boolean(opts.isVariety);
  const relaxed = Boolean(opts.relaxed);
  const minConf = opts.minConf ?? null;
  const isSceneChange = Boolean(opts.isSceneChange);

  if (!a || !b) return false;
  if (isSimilarSubtitle(a, b, { isVariety })) return true;

  const bodyA = subtitleBodyForJitter(a, isVariety);
  const bodyB = subtitleBodyForJitter(b, isVariety);
  const na = bodyA.replace(SUB_PUNCT_RE, "");
  const nb = bodyB.replace(SUB_PUNCT_RE, "");
  if (!na || !nb) return false;
  if (na === nb) return true;

  const minLen = Math.min(na.length, nb.length);
  const maxLen = Math.max(na.length, nb.length);
  const lenDiff = maxLen - minLen;

  if (na.length === nb.length && minLen >= 3) {
    const sa = Array.from(na).sort().join("");
    const sb = Array.from(nb).sort().join("");
    if (sa === sb) return true;
  }

  const blocks = getMatchingBlocks(na, nb);
  if (blocks.length === 0) return false;
  const matches = blocks.reduce((acc, blk) => acc + blk.size, 0);
  const ratio = (2.0 * matches) / (na.length + nb.length);

  const lastBlk = blocks[blocks.length - 1];
  const spanA = (lastBlk.a + lastBlk.size - blocks[0].a) / na.length;
  const spanB = (lastBlk.b + lastBlk.size - blocks[0].b) / nb.length;
  const minSpan = Math.min(spanA, spanB);

  const [rareA, nonL1A] = subtitleCjkRarity(bodyA);
  const [rareB, nonL1B] = subtitleCjkRarity(bodyB);
  const hasRarityGap = rareA !== rareB || Math.abs(nonL1A - nonL1B) >= 2;

  if (relaxed) {
    if (minLen >= 3 && lenDiff <= Math.max(2, Math.floor(maxLen * 0.3))) {
      if (ratio >= 0.45) return true;
      if (hasRarityGap && ratio >= 0.35) return true;
    }
    if (minLen === 2 && lenDiff <= 1 && hasRarityGap && ratio >= 0.5) {
      return true;
    }
    return false;
  }

  if (lenDiff > 1) return false;

  if (hasRarityGap) {
    if (minLen >= 5 && ratio >= 0.55) return true;
    if (minLen >= 3 && ratio >= 0.65) return true;
  }

  if (minLen >= 8 && ratio >= 0.68 && blocks.length >= 2 && minSpan >= 0.75) {
    return true;
  }

  if (
    !isSceneChange &&
    na.length === nb.length &&
    minLen >= 6 &&
    ratio >= 0.55 &&
    blocks.length >= 3 &&
    minSpan >= 0.8
  ) {
    return true;
  }

  if (
    minConf !== null &&
    minConf <= 0.42 &&
    minLen >= 4 &&
    ratio >= 0.55 &&
    blocks.length >= 2 &&
    minSpan >= 0.7
  ) {
    return true;
  }

  return false;
}

const STRAY_OCR_PAIRS: Array<[string, string]> = [
  ["「", "」"], ["『", "』"], ["〈", "〉"], ["（", "）"], ["(", ")"], ["【", "】"], ["[", "]"],
];
const STRAY_OCR_SINGLE_RE = /[<>|\\/_~^•·▪◆▶►▷∞]/g;

function countChar(s: string, ch: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === ch) n++;
  }
  return n;
}

function subtitleArtifactScore(text: string): [number, number] {
  if (!text) return [0, 0];
  let stray = (text.match(STRAY_OCR_SINGLE_RE) || []).length;
  for (const [left, right] of STRAY_OCR_PAIRS) {
    stray += Math.abs(countChar(text, left) - countChar(text, right));
  }
  const spaces = (text.trim().match(/\s+/g) || []).length;
  return [stray, spaces];
}

function compareTuples(a: [number, number], b: [number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  return a[1] - b[1];
}

const COMMON_EDGE_INTERJECTION_HAN = new Set(
  Array.from("嗯啊哦诶哎喂嘿呵哇嘛呢吧呀哟哼嘘好行对是不来去"),
);

/** 判断 candidate 是否仅在 base 首尾多出一个非叹词、空格隔开的孤立单汉字（典型校徽/贴片误识前缀） */
function hasExtraIsolatedEdgeHan(base: string, candidate: string): boolean {
  const b = base.trim();
  const c = candidate.trim();
  const bNorm = b.replace(SUB_PUNCT_RE, "");
  const cNorm = c.replace(SUB_PUNCT_RE, "");
  if (!bNorm || cNorm.length !== bNorm.length + 1) return false;

  const leadMatch = /^([\u4e00-\u9fff])\s+/.exec(c);
  if (leadMatch && !/^[\u4e00-\u9fff]\s+/.test(b)) {
    const ch = leadMatch[1];
    if (!COMMON_EDGE_INTERJECTION_HAN.has(ch) && cNorm.startsWith(ch) && cNorm.slice(1) === bNorm) {
      return true;
    }
  }
  const trailMatch = /\s+([\u4e00-\u9fff])$/.exec(c);
  if (trailMatch && !/\s+[\u4e00-\u9fff]$/.test(b)) {
    const ch = trailMatch[1];
    if (!COMMON_EDGE_INTERJECTION_HAN.has(ch) && cNorm.endsWith(ch) && cNorm.slice(0, -1) === bNorm) {
      return true;
    }
  }
  return false;
}

export function preferCleanerSubtitle(
  oldText: string,
  newText: string,
  opts: {
    oldConf?: number | null;
    newConf?: number | null;
    oldVotes?: number;
    newVotes?: number;
    isVariety?: boolean;
  } = {},
): boolean {
  const oldConf = opts.oldConf ?? null;
  const newConf = opts.newConf ?? null;
  const oldVotes = opts.oldVotes ?? 1;
  const newVotes = opts.newVotes ?? 1;
  const isVariety = Boolean(opts.isVariety);

  if (!newText || newText === oldText) return false;
  if (!oldText) return true;

  if (isVariety) {
    const [oldSpk] = splitVarietySpeaker(oldText);
    const [newSpk] = splitVarietySpeaker(newText);
    if (newSpk && !oldSpk) return true;
    if (oldSpk && !newSpk) return false;
  }

  const bodyOld = subtitleBodyForJitter(oldText, isVariety);
  const bodyNew = subtitleBodyForJitter(newText, isVariety);
  const oldNorm = bodyOld.replace(SUB_PUNCT_RE, "");
  const newNorm = bodyNew.replace(SUB_PUNCT_RE, "");

  const rarityCmp = compareTuples(subtitleCjkRarity(bodyNew), subtitleCjkRarity(bodyOld));
  if (rarityCmp < 0) {
    if (newNorm.length + 1 >= oldNorm.length) return true;
  } else if (rarityCmp > 0) {
    return false;
  }

  if (oldConf !== null && newConf !== null) {
    if (newConf - oldConf >= 0.08 && newNorm.length + 1 >= oldNorm.length) return true;
    if (oldConf - newConf >= 0.08) return false;
  }

  const [oldStray, oldSpaces] = subtitleArtifactScore(bodyOld);
  const [newStray, newSpaces] = subtitleArtifactScore(bodyNew);
  if (newStray < oldStray && newNorm.length + 1 >= oldNorm.length) return true;
  if (newStray > oldStray) return false;

  if (newVotes > oldVotes && newNorm.length + 1 >= oldNorm.length) return true;
  if (oldVotes > newVotes) return false;

  if (
    newSpaces < oldSpaces &&
    (newNorm.length >= oldNorm.length ||
      (newNorm.length + 1 === oldNorm.length && /\s+[\u4e00-\u9fff]$/.test(bodyOld)) ||
      hasExtraIsolatedEdgeHan(bodyNew, bodyOld))
  ) {
    return true;
  }

  if (hasExtraIsolatedEdgeHan(bodyOld, bodyNew)) {
    return false;
  }

  if (newNorm.length > oldNorm.length && oldNorm && newNorm.includes(oldNorm)) {
    return true;
  }

  return false;
}

export class VarietySpeakerTracker {
  speakerCounts = new Map<string, number>();
  private pendingSpeakers = new Map<string, number>();
  lastSpeaker = "";
  lastSpeakerTs = 0.0;
  lastObservedSpeakerTs = 0.0;

  reset(): void {
    this.speakerCounts.clear();
    this.pendingSpeakers.clear();
    this.lastSpeaker = "";
    this.lastSpeakerTs = 0.0;
    this.lastObservedSpeakerTs = 0.0;
  }

  private static normRaw(raw: string): string {
    const s = (raw || "")
      .trim()
      .replace(/^[•·▪◆▶►▷∞*\"'“‘\[\(（【［]+|[•·▪◆▶►▷∞*\"'”’\]\)）】］]+$/g, "")
      .replace(/\s+/g, "");
    return translateTradName(s);
  }

  private static isValidNameChar(ch: string, allowGbL2: boolean): boolean {
    if (EXTRA_COMMON_CJK.has(ch)) return true;
    const [isL1, isB1] = cjkFrequencyFlags(ch);
    if (isL1 || isB1) return true;
    return allowGbL2 && isGb2312L2(ch);
  }

  private static isCleanNewSpeaker(name: string): boolean {
    if (!name || NON_SPEAKER_WORDS.has(name)) return false;
    if (CLEAN_LATIN_NAME_RE.test(name)) return true;
    if (CLEAN_CJK_NAME_RE.test(name)) {
      const chars = Array.from(name);
      if (!VarietySpeakerTracker.isValidNameChar(chars[0], false)) return false;
      return chars.slice(1).every((ch) => VarietySpeakerTracker.isValidNameChar(ch, true));
    }
    return false;
  }

  private static isPlausiblePendingSpeaker(name: string): boolean {
    if (!name || NON_SPEAKER_WORDS.has(name)) return false;
    if (CLEAN_CJK_NAME_RE.test(name)) {
      return Array.from(name).every((ch) => VarietySpeakerTracker.isValidNameChar(ch, true));
    }
    return false;
  }

  private lexicon(knownNames?: string[] | null): Map<string, number> {
    const lex = new Map(this.speakerCounts);
    for (const kn of knownNames || []) {
      const cleanKn = VarietySpeakerTracker.normRaw(kn);
      if (cleanKn && cleanKn.length >= 2) {
        lex.set(cleanKn, Math.max(lex.get(cleanKn) || 0, 5));
      }
    }
    return lex;
  }

  private recordObserved(name: string, nowT: number): void {
    this.speakerCounts.set(name, (this.speakerCounts.get(name) || 0) + 1);
    this.lastSpeaker = name;
    this.lastSpeakerTs = nowT;
    this.lastObservedSpeakerTs = nowT;
  }

  private static isAllHan(s: string): boolean {
    return s.length > 0 && /^[\u4e00-\u9fff]+$/.test(s);
  }

  private resolveCandidate(
    rawSpk: string,
    opts: {
      nowT: number;
      lex: Map<string, number>;
      explicitColon: boolean;
      isSpacedBadge?: boolean;
    },
  ): string {
    const { nowT, lex, explicitColon, isSpacedBadge = false } = opts;
    const cand = VarietySpeakerTracker.normRaw(rawSpk);
    if (!cand) return "";

    if (lex.has(cand)) return cand;

    if (cand.length >= 3 && lex.has(cand.slice(1))) {
      return cand.slice(1);
    }

    if (cand.length === 3 && VarietySpeakerTracker.isAllHan(cand)) {
      const collapsed = cand[0] + cand[2];
      if (lex.has(collapsed)) return collapsed;
    }

    if (cand.length === 2 && VarietySpeakerTracker.isAllHan(cand)) {
      const matches: string[] = [];
      for (const k of lex.keys()) {
        if (k.length === 3 && (k.startsWith(cand) || k.endsWith(cand))) {
          matches.push(k);
        }
      }
      if (matches.length === 1) return matches[0];
      if (
        matches.length > 0 &&
        matches.includes(this.lastSpeaker) &&
        nowT - this.lastObservedSpeakerTs <= 20.0
      ) {
        return this.lastSpeaker;
      }
    }

    if (cand.length === 3 && VarietySpeakerTracker.isAllHan(cand)) {
      const cands3: Array<[number, number, string]> = [];
      for (const [k, cnt] of lex.entries()) {
        if (k.length === 3 && VarietySpeakerTracker.isAllHan(k)) {
          let overlap = 0;
          for (let i = 0; i < 3; i++) {
            if (cand[i] === k[i]) overlap++;
          }
          if (overlap >= 2) cands3.push([overlap, cnt, k]);
        }
      }
      if (cands3.length > 0) {
        cands3.sort((a, b) => {
          if (b[0] !== a[0]) return b[0] - a[0];
          const aLast = a[2] === this.lastSpeaker ? 1 : 0;
          const bLast = b[2] === this.lastSpeaker ? 1 : 0;
          if (bLast !== aLast) return bLast - aLast;
          return b[1] - a[1];
        });
        return cands3[0][2];
      }
      if (
        explicitColon &&
        this.lastSpeaker &&
        this.lastSpeaker.length === 3 &&
        nowT - this.lastObservedSpeakerTs <= 15.0
      ) {
        let overlap = 0;
        for (let i = 0; i < 3; i++) {
          if (cand[i] === this.lastSpeaker[i]) overlap++;
        }
        if (overlap >= 1) return this.lastSpeaker;
      }
    }

    if ((explicitColon || isSpacedBadge) && cand.length === 2 && VarietySpeakerTracker.isAllHan(cand)) {
      const cands2: Array<[number, boolean, string]> = [];
      for (const [k, cnt] of lex.entries()) {
        if (
          k.length === 2 &&
          VarietySpeakerTracker.isAllHan(k) &&
          (cand[0] === k[0] || cand[1] === k[1]) &&
          (cnt >= 2 || (k === this.lastSpeaker && nowT - this.lastObservedSpeakerTs <= 20.0))
        ) {
          cands2.push([cnt, k === this.lastSpeaker, k]);
        }
      }
      if (cands2.length === 1) return cands2[0][2];
      if (cands2.some((x) => x[1]) && nowT - this.lastObservedSpeakerTs <= 20.0) {
        return this.lastSpeaker;
      }
    }

    const latinCore = cand.replace(/^[^A-Za-z]+/, "");
    if (latinCore.length >= 4 && /[A-Za-z]{2,}/.test(latinCore)) {
      const latinLex = Array.from(lex.keys()).filter((k) =>
        /^[A-Za-z][A-Za-z0-9'\-]{2,15}$/.test(k),
      );
      if (latinLex.length > 0) {
        const normLatin = (s: string) =>
          s.toLowerCase().replace(/0/g, "o").replace(/1/g, "i").replace(/5/g, "s");
        const normCore = normLatin(latinCore);
        const scored: Array<[number, number, number, string]> = [];
        for (const k of latinLex) {
          const normK = normLatin(k);
          let ratio = sequenceMatcherRatio(normCore, normK);
          if (normCore.length > normK.length) {
            ratio = Math.max(ratio, sequenceMatcherRatio(normCore.slice(1), normK));
          }
          if (ratio >= 0.58) {
            scored.push([ratio, k === this.lastSpeaker ? 1 : 0, lex.get(k) || 0, k]);
          }
        }
        if (scored.length > 0) {
          scored.sort((a, b) => (b[0] - a[0]) || (b[1] - a[1]) || (b[2] - a[2]));
          return scored[0][3];
        }
      }
      if (CLEAN_LATIN_NAME_RE.test(latinCore)) return latinCore;
    }

    if (cand.length === 1 && VarietySpeakerTracker.isAllHan(cand)) {
      if (
        this.lastSpeaker &&
        this.lastSpeaker.includes(cand) &&
        nowT - this.lastObservedSpeakerTs <= 20.0
      ) {
        return this.lastSpeaker;
      }
      const strongMatches: string[] = [];
      for (const [k, cnt] of lex.entries()) {
        if (
          cnt >= 2 &&
          VarietySpeakerTracker.isAllHan(k) &&
          (k.startsWith(cand) || k.endsWith(cand))
        ) {
          strongMatches.push(k);
        }
      }
      if (strongMatches.length === 1) return strongMatches[0];
      return "";
    }

    if (explicitColon && VarietySpeakerTracker.isCleanNewSpeaker(cand)) {
      return cand;
    }
    return "";
  }

  normalizeSubtitle(
    text: string,
    opts: {
      nowT: number;
      isSceneChange?: boolean;
      visualDiff?: number | null;
      sameShotThreshold?: number;
      knownNames?: string[] | null;
    },
  ): [string, string] {
    const t = (text || "").trim();
    if (!t) return ["", ""];
    const {
      nowT,
      isSceneChange = false,
      visualDiff = null,
      sameShotThreshold = 0.62,
      knownNames = null,
    } = opts;
    const lex = this.lexicon(knownNames);

    // Case A: Explicit `Speaker：body`
    const [rawSpk, body] = splitVarietySpeaker(t);
    if (rawSpk && body) {
      const resolved = this.resolveCandidate(rawSpk, { nowT, lex, explicitColon: true });
      if (resolved) {
        this.recordObserved(resolved, nowT);
        return [`${resolved}：${body}`, resolved];
      }
      const cleanRaw = VarietySpeakerTracker.normRaw(rawSpk);
      if (cleanRaw.length >= 2 && VarietySpeakerTracker.isCleanNewSpeaker(cleanRaw)) {
        this.recordObserved(cleanRaw, nowT);
        return [`${cleanRaw}：${body}`, cleanRaw];
      }
      if (cleanRaw.length >= 2 && VarietySpeakerTracker.isPlausiblePendingSpeaker(cleanRaw)) {
        const cnt = (this.pendingSpeakers.get(cleanRaw) || 0) + 1;
        this.pendingSpeakers.set(cleanRaw, cnt);
        if (cnt >= 2) {
          this.pendingSpeakers.delete(cleanRaw);
          this.recordObserved(cleanRaw, nowT);
          return [`${cleanRaw}：${body}`, cleanRaw];
        }
      }
      return [body, ""];
    }

    // Case B: Space-separated split 2-char CJK speaker
    const m2 = SPACED_TWO_HAN_SPEAKER_RE.exec(t);
    if (m2) {
      const joined = m2[1] + m2[2];
      const rest = m2[3].trim();
      const resolved = this.resolveCandidate(joined, {
        nowT,
        lex,
        explicitColon: false,
        isSpacedBadge: true,
      });
      if (resolved && rest) {
        this.recordObserved(resolved, nowT);
        return [`${resolved}：${rest}`, resolved];
      }
      const cleanJoined = VarietySpeakerTracker.normRaw(joined);
      if (rest && rest.length >= 2 && VarietySpeakerTracker.isCleanNewSpeaker(cleanJoined)) {
        this.recordObserved(cleanJoined, nowT);
        return [`${cleanJoined}：${rest}`, cleanJoined];
      }
    }

    // Case C: Space-separated speaker prefix without colon
    const ms = SPACED_SPEAKER_RE.exec(t);
    if (ms) {
      const rawPrefix = ms[1].trim();
      const rest = ms[2].trim();
      const resolved = this.resolveCandidate(rawPrefix, { nowT, lex, explicitColon: false });
      if (resolved && rest) {
        this.recordObserved(resolved, nowT);
        return [`${resolved}：${rest}`, resolved];
      }
    }

    // Case D: Missing speaker badge -> inherit previous speaker on same shot within short window
    // 随 fp_revision 动态切换阈值（macOS 14+ Rev2 默认 0.62，macOS 13 Rev1 回落 0.42）
    const sameShot = !isSceneChange && (visualDiff === null || Number(visualDiff) < sameShotThreshold);
    if (
      this.lastSpeaker &&
      sameShot &&
      nowT - this.lastSpeakerTs <= 4.5 &&
      nowT - this.lastObservedSpeakerTs <= 10.0
    ) {
      this.lastSpeakerTs = nowT;
      return [`${this.lastSpeaker}：${t}`, this.lastSpeaker];
    }

    return [t, ""];
  }
}
