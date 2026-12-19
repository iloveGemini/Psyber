import type { DeskAppCategory, DeskSample } from "./types.ts";

const CATEGORY_PATTERNS: Array<{ category: DeskAppCategory; patterns: RegExp[] }> = [
  {
    category: "coding",
    patterns: [
      /\b(?:visual studio code|code|cursor|xcode|xcodes|terminal|iterm2?|warp|ghostty|zed|intellij|webstorm|pycharm|goland|clion|rider|phpstorm|rubymine|fleet|android studio|antigravity|windsurf|trae|kiro|claude|codex|gemini|chatgpt|cc\s*switch|cherry\s*studio|ollama|lm\s*studio|opencode|cline|aider|alacritty|kitty|wezterm|sublime|neovide|neovim|vim|tmux|datagrip|tableplus|dbeaver|sequel ace|mongodb compass|redis insight|postman|insomnia|proxyman|charles|wireshark|docker|orbstack|colima|fork|sourcetree|tower|github desktop|gitkraken|simulator|unity|unreal|godot|blender|dash|devtoys)\b|终端/i,
    ],
  },
  {
    category: "meeting",
    patterns: [
      /\b(?:zoom|tencent\s*meeting|facetime|webex|microsoft teams|google meet|voov|skype|whereby|loom|around|gather)\b|腾讯会议|飞书会议|钉钉会议/i,
    ],
  },
  {
    category: "chat",
    patterns: [
      /\b(?:wechat|wecom|telegram|slack|discord|messages|imessage|qq|dingtalk|lark|feishu|signal|whatsapp|messenger|line|kakaotalk|viber|element|zulip|mattermost|psyber(?:_app)?|mail|spark|airmail|mimestream|thunderbird|outlook|foxmail|twitter|threads|mastodon|bluesky|xiaohongshu|weibo|douban)\b|微信|企业微信|信息|钉钉|飞书|邮件|小红书|微博|豆瓣/i,
    ],
  },
  {
    category: "browser",
    patterns: [
      /\b(?:safari|chrome|chromium|arc|firefox|brave|edge|opera|vivaldi|orion|dia|zen browser|tor browser|duckduckgo|comet|sigmaos|sidekick|floorp|librewolf|waterfox)\b|浏览器|夸克/i,
    ],
  },
  {
    category: "media",
    patterns: [
      /\b(?:music|spotify|netease|qqmusic|iina|vlc|mpv|quicktime|potplayer|infuse|plex|jellyfin|elmedia|movist|tv|podcasts|bilibili|youtube|photos|preview|audacity|garageband|logic pro|ableton|final cut|davinci resolve|premiere|after effects|capcut|steam|epic games|minecraft|twitch|douyin|tiktok)\b|音乐|网易云|qq音乐|汽水音乐|酷狗|酷我|播客|小宇宙|喜马拉雅|照片|预览|剪映|抖音|原神|哔哩哔哩|腾讯视频|爱奇艺|优酷|芒果tv/i,
    ],
  },
  {
    category: "writing",
    patterns: [
      /\b(?:obsidian|notion|bear|typora|pages|word|notes|ulysses|craft|logseq|roam|linear|figma|sketch|canva|photoshop|illustrator|indesign|lightroom|affinity|pixelmator|miro|whimsical|freeform|keynote|numbers|excel|powerpoint|wps|libreoffice|calibre|kindle|books|ibooks|readwise|reeder|netnewswire|zotero|mendeley|marginnote|goodnotes|notability|xmind|mindnode|heptabase|flomo|cubox|anytype|capacities|remnote|anki|ia writer|scrivener|byword|mweb|yuque|wolai|flowus|reminders|calendar|things|omnifocus|todoist|ticktick|fantastical|pdf expert|adobe acrobat|skim)\b|备忘录|无边记|图书|语雀|提醒事项|日历|滴答清单/i,
    ],
  },
];

export const DESK_CATEGORY_LABELS: Record<DeskAppCategory, string> = {
  coding: "开发",
  meeting: "会议",
  browser: "浏览",
  media: "影音",
  chat: "聊天",
  writing: "写作文档",
  other: "其他",
};

const SYSTEM_IGNORED_DESK_APPS = new Set([
  "loginwindow",
  "screensaverengine",
  "usernotificationcenter",
  "windowserver",
  "dock",
  "controlcenter",
  "notificationcenter",
  "spotlight",
  "coreservicesuiagent",
  "securityagent",
  "universalcontrol",
  "airplayuiagent",
  "finder",
  "访达",
  "system settings",
  "系统设置",
  "system preferences",
  "系统偏好设置",
  "activity monitor",
  "活动监视器",
  "osascript",
  "explorer",
  "searchhost",
  "shellexperiencehost",
  "lockapp",
]);

/** 按大小写不敏感查找用户自定义的桌面应用分类映射 */
export function lookupCustomDeskCategory(
  appName: string | null | undefined,
  customCategories?: Record<string, DeskAppCategory>,
): DeskAppCategory | null {
  if (!appName || !customCategories) return null;
  const trimmed = appName.trim();
  if (!trimmed) return null;
  if (Object.prototype.hasOwnProperty.call(customCategories, trimmed)) {
    return customCategories[trimmed] ?? null;
  }
  const lower = trimmed.toLowerCase();
  for (const [k, v] of Object.entries(customCategories)) {
    if (k.trim().toLowerCase() === lower) {
      return v;
    }
  }
  return null;
}

/** 仅按应用展示名归类粗粒度类别（优先命中用户自定义映射），绝不读取窗口标题或 URL */
export function classifyDeskApp(
  appName: string | null | undefined,
  customCategories?: Record<string, DeskAppCategory>,
): DeskAppCategory {
  if (!appName) return "other";
  const trimmed = appName.trim();
  if (!trimmed) return "other";
  const custom = lookupCustomDeskCategory(trimmed, customCategories);
  if (custom) return custom;
  for (const entry of CATEGORY_PATTERNS) {
    if (entry.patterns.some((re) => re.test(trimmed))) {
      return entry.category;
    }
  }
  return "other";
}

/** 判断前台应用是否为 Psyber 本身（用于活跃聊天时抑制自引用刷屏） */
export function isPsyberSelfApp(appName: string | null | undefined): boolean {
  if (!appName) return false;
  return /\bpsyber(?:_app)?\b/i.test(appName.trim());
}

/** 判断是否为系统壳进程或 Psyber 自身（不进入“未分类待认领应用”列表） */
export function isSystemIgnoredDeskApp(appName: string | null | undefined): boolean {
  if (!appName) return true;
  const trimmed = appName.trim();
  if (!trimmed) return true;
  if (isPsyberSelfApp(trimmed)) return true;
  return SYSTEM_IGNORED_DESK_APPS.has(trimmed.toLowerCase());
}

/** 从 `ioreg -c IOHIDSystem -d 4` 输出中解析 HIDIdleTime（纳秒 → 秒） */
export function parseMacIdleSeconds(stdout: string): number {
  const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(stdout);
  if (!m) return 0;
  const ns = Number(m[1]);
  if (!Number.isFinite(ns) || ns < 0) return 0;
  return Math.floor(ns / 1_000_000_000);
}

/** 从 `ioreg -n Root -d1` 输出中解析屏幕锁屏状态 */
export function parseMacScreenLocked(stdout: string, frontApp?: string | null): boolean {
  if (/"CGSSessionScreenIsLocked"\s*=\s*(?:Yes|true|1)/i.test(stdout)) {
    return true;
  }
  if (frontApp && frontApp.trim().toLowerCase() === "loginwindow") {
    return true;
  }
  return false;
}

/** 从 `lsappinfo info -only name <ASN>` 输出中提取应用名（不弹辅助功能权限框） */
export function parseMacFrontAppName(stdout: string): string | null {
  const m = /"LSDisplayName"\s*=\s*"([^"\r\n]+)"/.exec(stdout);
  if (!m) return null;
  const name = m[1]!.trim();
  return name || null;
}

async function runCmd(args: string[], timeoutMs = 2500): Promise<string> {
  const proc = Bun.spawn(args, {
    stdout: "pipe",
    stderr: "ignore",
    stdin: "ignore",
  });
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      reject(new Error(`command timeout: ${args[0]}`));
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    const out = await Promise.race([new Response(proc.stdout).text(), timedOut]);
    await proc.exited.catch(() => {});
    return out;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * macOS 本机零依赖桌面状态采样器：
 * - 仅调用系统自带 `ioreg` 与 `lsappinfo`，不弹辅助功能/自动化授权框，绝不读取窗口标题或键盘输入；
 * - 非 macOS 平台或子进程异常时返回 null，静默降级绝不阻塞主服务。
 */
export async function sampleMacDesk(): Promise<DeskSample | null> {
  if (process.platform !== "darwin") return null;
  try {
    const [hidOut, rootOut, frontAsnOut] = await Promise.all([
      runCmd(["ioreg", "-c", "IOHIDSystem", "-d", "4"]).catch(() => ""),
      runCmd(["ioreg", "-n", "Root", "-d1"]).catch(() => ""),
      runCmd(["lsappinfo", "front"]).catch(() => ""),
    ]);

    const asn = frontAsnOut.trim().split(/\s+/)[0] ?? "";
    let appName: string | null = null;
    if (asn) {
      const infoOut = await runCmd(["lsappinfo", "info", "-only", "name", asn]).catch(() => "");
      appName = parseMacFrontAppName(infoOut);
    }

    const idleSec = parseMacIdleSeconds(hidOut);
    const locked = parseMacScreenLocked(rootOut, appName);
    const effectiveApp = locked ? null : appName;
    return {
      idleSec,
      locked,
      appName: effectiveApp,
      category: classifyDeskApp(effectiveApp),
      source: "local_mac",
    };
  } catch {
    return null;
  }
}
