import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { McpCompanionChromeConfig } from "../core/config.ts";
import { noopLogger, type RuntimeLogger } from "../core/logger.ts";

export const DEFAULT_COMPANION_CHROME_IDLE_CLOSE_MS = 180_000;
export const MIN_COMPANION_CHROME_IDLE_CLOSE_MS = 10_000;
export const MAX_COMPANION_CHROME_IDLE_CLOSE_MS = 3_600_000;
export const DEFAULT_COMPANION_CHROME_STARTUP_WAIT_MS = 2_500;
export const MAX_COMPANION_CHROME_STARTUP_WAIT_MS = 15_000;
export const DEFAULT_COMPANION_CHROME_KILL_GRACE_MS = 3_000;

export interface CompanionChromeProcessHandle {
  pid?: number;
  exited: Promise<number | null>;
  kill: (signal?: NodeJS.Signals | number) => void;
}

export interface CompanionChromeController {
  /** 在 MCP 工具调用开始前确保隔离 Chrome 可用；返回本轮是否刚触发冷启动 */
  beginUse(signal?: AbortSignal): Promise<{ coldStarted: boolean; managed: boolean }>;
  /** 在 MCP 工具调用结束后归还占用；全部调用归零后按 idleCloseMs 排程自动关闭 */
  endUse(): void;
  /** 立即优雅关闭由 Psyber 拉起的隔离 Chrome（绝不触碰用户手动开启的窗口或主力 Chrome） */
  close(): Promise<void>;
  /** 是否存在当前由 Psyber 托管并存活中的隔离 Chrome 进程 */
  isManagedRunning(): boolean;
}

export interface CompanionChromeDeps {
  dataDir?: string;
  killGraceMs?: number;
  platform?: NodeJS.Platform;
  /** 可注入自定义进程拉起器，供离线单测验证按需启动与空闲关闭 */
  spawnProcess?: (
    executablePath: string,
    args: string[],
  ) => CompanionChromeProcessHandle;
  /** 可注入可执行文件探测器，供离线单测覆写 */
  resolveExecutable?: (configuredPath?: string) => Promise<string | null>;
  /** 可注入外部已有隔离实例检测器，供离线单测验证不误杀用户手动开启的窗口 */
  hasExternalRunningInstance?: (userDataDir: string) => Promise<boolean>;
  /** 可注入延时器，供离线单测加速 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 仅测试用：覆写空闲关闭毫秒数，绕过 10s 下限以加速单测 */
  idleCloseMsOverride?: number;
  /** 可选结构化运行日志器（缺省 No-op） */
  logger?: RuntimeLogger;
}

export function clampCompanionIdleCloseMs(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_COMPANION_CHROME_IDLE_CLOSE_MS;
  }
  const v = Math.floor(raw);
  if (v <= 0) return 0;
  return Math.max(
    MIN_COMPANION_CHROME_IDLE_CLOSE_MS,
    Math.min(MAX_COMPANION_CHROME_IDLE_CLOSE_MS, v),
  );
}

export function clampCompanionStartupWaitMs(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_COMPANION_CHROME_STARTUP_WAIT_MS;
  }
  return Math.max(0, Math.min(MAX_COMPANION_CHROME_STARTUP_WAIT_MS, Math.floor(raw)));
}

export function resolveCompanionUserDataDir(
  configuredDir: string | undefined,
  dataDir: string | undefined,
  serverId: string,
): string {
  const trimmed = configuredDir?.trim();
  if (trimmed) {
    if (trimmed === "~") return os.homedir();
    if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2));
    return path.resolve(trimmed);
  }
  const baseDir = dataDir?.trim()
    ? path.resolve(dataDir)
    : path.join(os.homedir(), ".psyber", "default");
  const folderName = serverId === "huashu-chrome" ? "chrome-profile" : `chrome-profile-${serverId}`;
  return path.join(baseDir, folderName);
}

async function isExecutableFile(target: string): Promise<boolean> {
  try {
    const stat = await fs.stat(target);
    return stat.isFile();
  } catch {
    return false;
  }
}

export async function detectChromeExecutable(
  configuredPath?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  if (configuredPath?.trim()) {
    const raw = configuredPath.trim();
    const expanded = raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
    if (path.isAbsolute(expanded)) {
      return (await isExecutableFile(expanded)) ? expanded : null;
    }
    const found = Bun.which(expanded);
    return found ?? null;
  }

  if (platform === "darwin") {
    // 优先使用独立 Bundle ID 的 Beta / Canary / Chromium，避免 macOS Dock 将隔离窗口与主力 Chrome 合并
    const candidates = [
      "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
      path.join(os.homedir(), "Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta"),
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      path.join(os.homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    ];
    for (const c of candidates) {
      if (await isExecutableFile(c)) return c;
    }
    return null;
  }

  if (platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? "";
    const candidates = [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      ...(localAppData
        ? [path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe")]
        : []),
    ];
    for (const c of candidates) {
      if (await isExecutableFile(c)) return c;
    }
    return null;
  }

  for (const bin of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    const found = Bun.which(bin);
    if (found) return found;
  }
  return null;
}

/**
 * 检测指定 userDataDir 是否已被外部（例如用户手动打开登录）Chrome 实例占用。
 * macOS/Linux 上 Chrome 会在 userDataDir 创建软链 `SingletonLock -> <hostname>-<pid>`。
 */
export async function detectExternalChromeSingleton(userDataDir: string): Promise<boolean> {
  const lockPath = path.join(userDataDir, "SingletonLock");
  let target: string;
  try {
    target = await fs.readlink(lockPath);
  } catch {
    return false;
  }
  const match = /-(\d+)$/.exec(target.trim());
  if (!match) return false;
  const pid = Number(match[1]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function defaultSpawnChrome(
  executablePath: string,
  args: string[],
): CompanionChromeProcessHandle {
  const proc = Bun.spawn([executablePath, ...args], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  return {
    pid: proc.pid,
    exited: proc.exited,
    kill: (sig) => {
      try {
        proc.kill(sig);
      } catch {
        // 进程已退出
      }
    },
  };
}

/**
 * 隔离伴生 Chrome 生命周期管理器：
 * - 仅在 MCP 工具实际被调用时按需拉起独立 `--user-data-dir` 的 Chrome 进程；
 * - 若用户已手动打开该隔离目录的 Chrome，则直接复用且绝不代为关闭；
 * - 若由 Psyber 拉起，在所有工具调用结束且空闲满 `idleCloseMs`（默认 3 分钟）后自动优雅关闭；
 * - 仅操作自己拉起的子进程句柄，绝不影响用户主力 Chrome 浏览器。
 */
export class IsolatedChromeCompanion implements CompanionChromeController {
  private proc: CompanionChromeProcessHandle | null = null;
  private activeCalls = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private launchInFlight: Promise<{ coldStarted: boolean; managed: boolean }> | null = null;
  private launchAbort: AbortController | null = null;
  private closeInFlight: Promise<void> | null = null;
  private epoch = 0;
  private readonly userDataDir: string;
  private readonly idleCloseMs: number;
  private readonly startupWaitMs: number;

  constructor(
    private readonly serverId: string,
    private readonly cfg: McpCompanionChromeConfig,
    private readonly deps: CompanionChromeDeps = {},
  ) {
    this.userDataDir = resolveCompanionUserDataDir(cfg.userDataDir, deps.dataDir, serverId);
    this.idleCloseMs = deps.idleCloseMsOverride ?? clampCompanionIdleCloseMs(cfg.idleCloseMs);
    this.startupWaitMs = clampCompanionStartupWaitMs(cfg.startupWaitMs);
  }

  isManagedRunning(): boolean {
    return this.proc !== null;
  }

  async beginUse(signal?: AbortSignal): Promise<{ coldStarted: boolean; managed: boolean }> {
    this.clearIdleTimer();
    while (this.closeInFlight) {
      await this.closeInFlight;
    }
    if (signal?.aborted) {
      throw new Error("Aborted before companion Chrome launch");
    }
    this.activeCalls += 1;
    try {
      if (this.proc) {
        return { coldStarted: false, managed: true };
      }
      if (!this.launchInFlight) {
        const myEpoch = this.epoch;
        const ac = new AbortController();
        this.launchAbort = ac;
        this.launchInFlight = this.ensureLaunched(myEpoch, ac.signal, signal).finally(() => {
          if (this.launchAbort === ac) {
            this.launchAbort = null;
          }
          this.launchInFlight = null;
        });
      }
      return await this.launchInFlight;
    } catch (err) {
      this.activeCalls = Math.max(0, this.activeCalls - 1);
      throw err;
    }
  }

  endUse(): void {
    this.activeCalls = Math.max(0, this.activeCalls - 1);
    if (this.activeCalls > 0) return;
    if (!this.proc || this.idleCloseMs <= 0 || this.closeInFlight) return;
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.activeCalls === 0) {
        void this.close();
      }
    }, this.idleCloseMs);
    this.idleTimer.unref?.();
  }

  async close(): Promise<void> {
    this.clearIdleTimer();
    this.epoch += 1;
    this.launchAbort?.abort();
    if (this.closeInFlight) {
      return this.closeInFlight;
    }
    const run = (async () => {
      const inFlight = this.launchInFlight;
      if (inFlight) {
        await inFlight.catch(() => {});
      }
      const proc = this.proc;
      if (!proc) return;
      this.proc = null;
      await this.terminateProcess(proc);
    })().finally(() => {
      if (this.closeInFlight === run) {
        this.closeInFlight = null;
      }
    });
    this.closeInFlight = run;
    return run;
  }

  private async terminateProcess(proc: CompanionChromeProcessHandle): Promise<void> {
    proc.kill("SIGTERM");
    const graceMs = this.deps.killGraceMs ?? DEFAULT_COMPANION_CHROME_KILL_GRACE_MS;
    const exitedEarly = await Promise.race([
      proc.exited.then(() => true),
      new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), graceMs);
        t.unref?.();
      }),
    ]);
    if (!exitedEarly) {
      proc.kill("SIGKILL");
      await proc.exited.catch(() => {});
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private async ensureLaunched(
    myEpoch: number,
    closeSignal: AbortSignal,
    callerSignal?: AbortSignal,
  ): Promise<{ coldStarted: boolean; managed: boolean }> {
    const isStale = () => myEpoch !== this.epoch || closeSignal.aborted;

    const checkExternal =
      this.deps.hasExternalRunningInstance ?? detectExternalChromeSingleton;
    if (await checkExternal(this.userDataDir)) {
      return { coldStarted: false, managed: false };
    }
    if (isStale()) return { coldStarted: false, managed: false };

    const resolveExec =
      this.deps.resolveExecutable ??
      ((p?: string) => detectChromeExecutable(p, this.deps.platform));
    const executablePath = await resolveExec(this.cfg.executablePath);
    if (isStale()) return { coldStarted: false, managed: false };
    if (!executablePath) {
      (this.deps.logger ?? noopLogger).warn(
        "mcp",
        "mcp.degraded",
        "未找到伴生隔离 Chrome 可执行文件，跳过自动拉起",
        {
          code: "COMPANION_CHROME_NOT_FOUND",
          meta: { serverId: this.serverId },
        },
      );
      return { coldStarted: false, managed: false };
    }

    await fs.mkdir(this.userDataDir, { recursive: true }).catch(() => {});
    if (isStale()) return { coldStarted: false, managed: false };

    const args = [
      `--user-data-dir=${this.userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      // 降低 macOS 窗口被遮挡、后台运行或锁屏熄屏时的定时器与渲染进程降频，避免扩展通信卡顿
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      ...(this.cfg.headless === true ? ["--headless=new"] : []),
    ];
    const spawnFn = this.deps.spawnProcess ?? defaultSpawnChrome;
    const child = spawnFn(executablePath, args);
    if (isStale()) {
      await this.terminateProcess(child);
      return { coldStarted: false, managed: false };
    }
    this.proc = child;
    void child.exited.then(() => {
      if (this.proc === child) {
        this.proc = null;
        this.clearIdleTimer();
      }
    });

    const sleepFn = this.deps.sleep ?? sleepWithSignal;
    if (this.startupWaitMs > 0) {
      const waitAc = new AbortController();
      const abortWait = () => waitAc.abort();
      if (closeSignal.aborted || callerSignal?.aborted) {
        waitAc.abort();
      } else {
        closeSignal.addEventListener("abort", abortWait, { once: true });
        callerSignal?.addEventListener("abort", abortWait, { once: true });
      }
      try {
        await sleepFn(this.startupWaitMs, waitAc.signal);
      } finally {
        closeSignal.removeEventListener("abort", abortWait);
        callerSignal?.removeEventListener("abort", abortWait);
      }
    }
    if (isStale()) return { coldStarted: false, managed: false };

    // 若 Chrome 将请求转交给已有外部实例后迅速退出，则不再视为托管进程
    return {
      coldStarted: true,
      managed: this.proc === child,
    };
  }
}

/** 判断 MCP 工具返回是否像“扩展刚启动尚未连上桥接”的瞬态错误（仅在刚冷拉起 Chrome 时触发一次短重试） */
export function looksLikeChromeExtensionNotReady(output: string): boolean {
  const lower = output.toLowerCase();
  return (
    lower.includes("extension not connected") ||
    lower.includes("extension is not connected") ||
    lower.includes("no extension") ||
    lower.includes("no browser") ||
    lower.includes("browser not connected") ||
    lower.includes("扩展未连接") ||
    lower.includes("扩展尚未连接") ||
    lower.includes("浏览器未连接")
  );
}
