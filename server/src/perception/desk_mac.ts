import type { DeskAppCategory, DeskSample } from "./types.ts";

const CATEGORY_PATTERNS: Array<{ category: DeskAppCategory; patterns: RegExp[] }> = [
  {
    category: "coding",
    patterns: [
      /\b(?:visual studio code|code|cursor|xcode|terminal|iterm2?|warp|ghostty|zed|intellij|webstorm|pycharm|goland|clion|android studio|antigravity|windsurf|alacritty|kitty|wezterm|sublime|neovide|datagrip|tableplus|postman|insomnia|docker)\b/i,
    ],
  },
  {
    category: "meeting",
    patterns: [/\b(?:zoom|tencent\s*meeting|facetime|webex|microsoft teams|google meet|voov)\b|腾讯会议/i],
  },
  {
    category: "chat",
    patterns: [
      /\b(?:wechat|telegram|slack|discord|messages|qq|dingtalk|lark|signal|whatsapp|psyber)\b|微信|信息|钉钉|飞书/i,
    ],
  },
  {
    category: "browser",
    patterns: [/\b(?:safari|chrome|arc|firefox|brave|edge|opera|vivaldi|orion|dia|zen browser)\b/i],
  },
  {
    category: "media",
    patterns: [
      /\b(?:music|spotify|netease|qqmusic|iina|vlc|quicktime|potplayer|infuse|tv|podcasts|bilibili|youtube)\b|音乐|网易云|qq音乐|播客/i,
    ],
  },
  {
    category: "writing",
    patterns: [
      /\b(?:obsidian|notion|bear|typora|pages|word|notes|ulysses|craft|logseq|roam|linear|figma|sketch|keynote|numbers|excel)\b|备忘录/i,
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

/** 仅按应用展示名归类粗粒度类别，绝不读取窗口标题或 URL */
export function classifyDeskApp(appName: string | null | undefined): DeskAppCategory {
  if (!appName) return "other";
  const trimmed = appName.trim();
  if (!trimmed) return "other";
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
  return /\bpsyber\b/i.test(appName.trim());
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
