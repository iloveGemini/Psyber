/** macOS window discovery, video player prioritization, and auto-tracking. */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CoWatchConfig, getConfig } from "./config.js";
import { ensureCompiled, ensureCompiledAsync } from "./helper_client.js";
import { GENERIC_WINDOW_TITLES, cleanEpisodeTitle, extractDramaName } from "./text_utils.js";

export interface WindowInfo {
  window_id: number;
  owner: string;
  bundle_id?: string;
  title?: string;
  width?: number;
  height?: number;
  on_screen?: boolean;
  minimized?: boolean;
  is_video?: boolean;
  owner_match?: boolean;
  z_index?: number;
  selection_mode?: string;
  selected_at?: number;
  [key: string]: unknown;
}

export interface WindowSwitchEvent {
  old_win: WindowInfo | null;
  new_win: WindowInfo | null;
  reason: string;
}

export const SUPPORTED_VIDEO_APPS = [
  "优酷", "youku",
  "哔哩哔哩", "bilibili", "bilibilipc",
  "爱奇艺", "iqiyi", "qiyimac",
  "芒果", "mgtv", "mango", "hunantv",
  "腾讯视频", "tencentvideo",
  "飞牛播放器",
  "iina", "vlc", "quicktime", "infuse", "mpv",
  "netflix", "youtube", "disney+", "plex",
];

export const DEV_APPS = new Set([
  "Code", "Visual Studio Code", "Terminal", "终端", "iTerm2", "Xcode", "Ghostty",
  "Alacritty", "Finder", "访达", "Warp", "Psyber", "Gemini", "Cursor",
  "Claude", "ChatGPT", "OpenCode", "WorkBuddy", "CodeBuddy CN", "Antigravity",
  "Muse", "Muse Desktop", "WeChat", "微信", "ToDesk", "LibreOffice",
]);

export function atomicWriteJson(targetPath: string, payload: unknown, prefix = ".tmp_"): void {
  const absTarget = resolve(targetPath);
  const targetDir = dirname(absTarget);
  mkdirSync(targetDir, { recursive: true });
  const tmpPath = join(
    targetDir,
    `${prefix}${process.pid}_${Date.now()}_${Math.random().toString(16).slice(2, 8)}.tmp`,
  );
  try {
    writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf-8");
    renameSync(tmpPath, absTarget);
  } catch (err) {
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
    throw err;
  }
}

export function listAvailableWindows(config?: CoWatchConfig | null): WindowInfo[] {
  try {
    const helperBin = ensureCompiled(config);
    const res = Bun.spawnSync([helperBin, "--list-windows"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) return [];
    const text = new TextDecoder().decode(res.stdout).trim();
    if (!text) return [];
    const data = JSON.parse(text) as { windows?: WindowInfo[] };
    return Array.isArray(data.windows) ? data.windows : [];
  } catch {
    return [];
  }
}

export async function listAvailableWindowsAsync(
  config?: CoWatchConfig | null,
  signal?: AbortSignal,
): Promise<WindowInfo[]> {
  if (signal?.aborted) return [];
  try {
    const helperBin = await ensureCompiledAsync(config, signal);
    if (signal?.aborted) return [];
    const proc = Bun.spawn([helperBin, "--list-windows"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const onAbort = () => {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const out = await new Response(proc.stdout).text();
      const exitCode = await proc.exited;
      if (signal?.aborted || exitCode !== 0) return [];
      const text = out.trim();
      if (!text) return [];
      const data = JSON.parse(text) as { windows?: WindowInfo[] };
      return Array.isArray(data.windows) ? data.windows : [];
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  } catch {
    return [];
  }
}

export function isNativeVideoApp(w: WindowInfo): boolean {
  const owner = w.owner || "";
  if (!owner || DEV_APPS.has(owner)) return false;
  if (w.owner_match) return true;
  const ownerL = owner.toLowerCase();
  return SUPPORTED_VIDEO_APPS.some((s) => ownerL.includes(s));
}

export function isVideoWindow(w: WindowInfo): boolean {
  const owner = w.owner || "";
  if (DEV_APPS.has(owner)) return false;
  if (w.is_video || w.owner_match) return true;
  const ownerL = owner.toLowerCase();
  const titleL = (w.title || "").toLowerCase();
  return SUPPORTED_VIDEO_APPS.some((s) => ownerL.includes(s) || titleL.includes(s));
}

export function sameVideoAppFamily(ownerA: string, ownerB: string): boolean {
  const a = (ownerA || "").trim().toLowerCase();
  const b = (ownerB || "").trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  const families = [
    ["优酷", "youku"],
    ["哔哩哔哩", "bilibili", "bilibilipc"],
    ["爱奇艺", "iqiyi", "qiyimac"],
    ["芒果", "mgtv", "mango", "hunantv"],
    ["腾讯视频", "tencentvideo"],
  ];
  return families.some((fam) => fam.some((k) => a.includes(k)) && fam.some((k) => b.includes(k)));
}

export function windowPlayerTier(w: WindowInfo): number {
  if (w.minimized) return 9;
  const owner = w.owner || "";
  if (DEV_APPS.has(owner)) return 5;
  if (!isVideoWindow(w)) return 4;

  const ownerL = owner.toLowerCase();
  const title = (w.title || "").trim();
  const titleL = title.toLowerCase();
  const native = isNativeVideoApp(w);

  if (!native) return 2;
  if (titleL === "小窗") return 3;
  if ((ownerL.includes("芒果") || ownerL.includes("mgtv")) && titleL === "window") return 0;
  if (
    (ownerL.includes("爱奇艺") || ownerL.includes("iqiyi") || ownerL.includes("qiyi")) &&
    title === "播放器"
  ) {
    return 0;
  }
  if (
    title.includes("热门独播") ||
    titleL === ownerL ||
    GENERIC_WINDOW_TITLES.has(titleL) ||
    titleL.startsWith("window — ") ||
    titleL.startsWith("window - ")
  ) {
    return 1;
  }
  return 0;
}

export function sortWindows(windows: WindowInfo[]): WindowInfo[] {
  const rank = (w: WindowInfo) => {
    const tier = windowPlayerTier(w);
    const onScreen = w.on_screen ? 0 : 1;
    const area = Math.trunc(Number(w.width || 0)) * Math.trunc(Number(w.height || 0));
    const normalSizeRank = area >= 450 * 260 ? 0 : 1;
    const zRank = typeof w.z_index === "number" ? Math.trunc(w.z_index) : 9999;
    return [tier, onScreen, normalSizeRank, zRank, -area] as const;
  };
  return [...windows].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) {
      if (ra[i] !== rb[i]) return ra[i] - rb[i];
    }
    return 0;
  });
}

export function pickBestVideoWindow(windows: WindowInfo[]): WindowInfo | null {
  if (!windows || windows.length === 0) return null;
  const cands = sortWindows(windows).filter((w) => isVideoWindow(w) && !w.minimized);
  return cands[0] ?? null;
}

export function upgradeAppPlayerWindow(
  currentWin: WindowInfo | null | undefined,
  windows: WindowInfo[],
): WindowInfo | null {
  if (!currentWin || !windows || windows.length === 0) return null;
  if (windowPlayerTier(currentWin) === 0) return null;
  const curWid = currentWin.window_id;
  const curOwner = currentWin.owner || "";
  const curOnScreen = Boolean(currentWin.on_screen);
  for (const w of sortWindows(windows)) {
    if (w.minimized || w.window_id === curWid) continue;
    if (!sameVideoAppFamily(curOwner, w.owner || "")) continue;
    if (windowPlayerTier(w) === 0 && (w.on_screen || !curOnScreen)) {
      return w;
    }
  }
  return null;
}

export function getSavedWindow(opts: {
  validWindows?: WindowInfo[] | null;
  verifyAlive?: boolean;
  config?: CoWatchConfig | null;
} = {}): WindowInfo | null {
  const cfg = opts.config ?? getConfig();
  const winPath = cfg.selectedWindowPath;
  if (!existsSync(winPath)) return null;
  try {
    const saved = JSON.parse(readFileSync(winPath, "utf-8")) as WindowInfo;
    const savedId = saved.window_id;
    if (!savedId || DEV_APPS.has(saved.owner || "")) return null;
    let validWindows = opts.validWindows ?? null;
    if (validWindows === null && opts.verifyAlive) {
      validWindows = listAvailableWindows(cfg);
    }
    if (validWindows !== null) {
      for (const w of validWindows) {
        if (w.window_id === savedId && !DEV_APPS.has(w.owner || "")) {
          const merged: WindowInfo = { ...w };
          if (saved.selection_mode) merged.selection_mode = saved.selection_mode;
          return merged;
        }
      }
      return null;
    }
    return saved;
  } catch {
    return null;
  }
}

export function saveSelectedWindow(
  win: WindowInfo,
  selectionMode = "auto",
  config?: CoWatchConfig | null,
): void {
  const cfg = config ?? getConfig();
  try {
    const payload: WindowInfo = {
      ...win,
      selection_mode: selectionMode || win.selection_mode || "auto",
      selected_at: Math.round((Date.now() / 1000) * 100) / 100,
    };
    atomicWriteJson(cfg.selectedWindowPath, payload, ".selected_win_");
  } catch {
    // ignore write failures
  }
}

export function clearSavedWindow(config?: CoWatchConfig | null): void {
  const cfg = config ?? getConfig();
  try {
    if (existsSync(cfg.selectedWindowPath)) {
      unlinkSync(cfg.selectedWindowPath);
    }
  } catch {
    // ignore
  }
}

export function resolveTargetWindow(opts: {
  windowId?: number | null;
  appQuery?: string | null;
  config?: CoWatchConfig | null;
  listWindowsFn?: (cfg: CoWatchConfig) => WindowInfo[];
} = {}): WindowInfo | null {
  const cfg = opts.config ?? getConfig();
  const listFn = opts.listWindowsFn ?? listAvailableWindows;
  const windows = listFn(cfg);
  if (windows.length === 0) {
    clearSavedWindow(cfg);
    return null;
  }

  if (opts.windowId) {
    const targetId = Math.trunc(opts.windowId);
    const found = windows.find((w) => w.window_id === targetId);
    if (found) {
      saveSelectedWindow(found, "manual", cfg);
      return { ...found, selection_mode: "manual" };
    }
  }

  if (opts.appQuery) {
    const q = opts.appQuery.toLowerCase();
    const matched = windows.filter(
      (w) => (w.owner || "").toLowerCase().includes(q) || (w.title || "").toLowerCase().includes(q),
    );
    if (matched.length > 0) {
      const selected = sortWindows(matched)[0];
      saveSelectedWindow(selected, "manual", cfg);
      return { ...selected, selection_mode: "manual" };
    }
  }

  const saved = getSavedWindow({ validWindows: windows, config: cfg });
  if (saved && !saved.minimized) {
    const upgraded = upgradeAppPlayerWindow(saved, windows);
    if (upgraded) {
      const mode = saved.selection_mode || "auto";
      saveSelectedWindow(upgraded, mode, cfg);
      return { ...upgraded, selection_mode: mode };
    }
    const mode = saved.selection_mode || "auto";
    const bestAuto = pickBestVideoWindow(windows);
    if (mode !== "manual" && bestAuto && bestAuto.window_id !== saved.window_id) {
      if (
        windowPlayerTier(bestAuto) < windowPlayerTier(saved) ||
        (!saved.on_screen && bestAuto.on_screen)
      ) {
        saveSelectedWindow(bestAuto, "auto", cfg);
        return { ...bestAuto, selection_mode: "auto" };
      }
    }
    saveSelectedWindow(saved, mode, cfg);
    return { ...saved, selection_mode: mode };
  }

  if (existsSync(cfg.selectedWindowPath)) {
    clearSavedWindow(cfg);
  }

  const best = pickBestVideoWindow(windows);
  if (best) {
    saveSelectedWindow(best, "auto", cfg);
    return { ...best, selection_mode: "auto" };
  }
  return null;
}

export class AutoWindowTracker {
  readonly config: CoWatchConfig;
  currentWin: WindowInfo | null;
  selectionMode: string;
  lastSelectedMtime: number;
  lastProbeTime: number;
  deadWids = new Map<number, number>();
  waitingLogged = false;
  private curMissCount = 0;
  private probeInflight = false;
  private pendingProbeResult: { windows: WindowInfo[]; probeNow: number; probeWid: number | null } | null =
    null;
  private readonly listWindowsFn: (cfg: CoWatchConfig) => WindowInfo[];
  private readonly listWindowsAsyncFn: (cfg: CoWatchConfig, signal?: AbortSignal) => Promise<WindowInfo[]>;

  constructor(opts: {
    initialWin?: WindowInfo | null;
    selectionMode?: string;
    config?: CoWatchConfig | null;
    listWindowsFn?: (cfg: CoWatchConfig) => WindowInfo[];
    listWindowsAsyncFn?: (cfg: CoWatchConfig, signal?: AbortSignal) => Promise<WindowInfo[]>;
  } = {}) {
    this.config = opts.config ?? getConfig();
    this.currentWin = opts.initialWin ? { ...opts.initialWin } : null;
    this.selectionMode = opts.initialWin ? (opts.selectionMode || "auto") : "auto";
    this.lastSelectedMtime =
      opts.initialWin && existsSync(this.config.selectedWindowPath)
        ? statSync(this.config.selectedWindowPath).mtimeMs / 1000
        : 0.0;
    this.lastProbeTime = opts.initialWin ? Date.now() / 1000 : 0.0;
    this.listWindowsFn = opts.listWindowsFn ?? listAvailableWindows;
    this.listWindowsAsyncFn =
      opts.listWindowsAsyncFn ??
      (opts.listWindowsFn ? async (cfg) => opts.listWindowsFn!(cfg) : listAvailableWindowsAsync);
  }

  private syncMtime(): void {
    try {
      const p = this.config.selectedWindowPath;
      this.lastSelectedMtime = existsSync(p) ? statSync(p).mtimeMs / 1000 : 0.0;
    } catch {
      this.lastSelectedMtime = 0.0;
    }
  }

  forceRefreshNext(): void {
    this.lastProbeTime = 0.0;
    this.waitingLogged = false;
  }

  setManualWindow(win: WindowInfo): WindowSwitchEvent | null {
    const oldWin = this.currentWin;
    this.currentWin = { ...win };
    this.selectionMode = "manual";
    this.waitingLogged = false;
    this.curMissCount = 0;
    this.pendingProbeResult = null;
    if (win.window_id != null) {
      this.deadWids.delete(Math.trunc(win.window_id));
    }
    saveSelectedWindow(win, "manual", this.config);
    this.syncMtime();
    this.lastProbeTime = Date.now() / 1000;
    if (!oldWin || oldWin.window_id !== win.window_id) {
      return { old_win: oldWin, new_win: this.currentWin, reason: "manual_select" };
    }
    return null;
  }

  resetToAuto(): [WindowInfo | null, WindowSwitchEvent | null] {
    const oldWin = this.currentWin;
    this.selectionMode = "auto";
    this.currentWin = null;
    this.waitingLogged = false;
    this.lastProbeTime = 0.0;
    this.curMissCount = 0;
    this.pendingProbeResult = null;
    clearSavedWindow(this.config);
    this.syncMtime();
    const [win, evt] = this.ensureWindow();
    if (win && oldWin && oldWin.window_id === win.window_id) {
      return [win, null];
    }
    if (win) {
      return [win, { old_win: oldWin, new_win: win, reason: "auto_reset" }];
    }
    if (oldWin) {
      return [null, { old_win: oldWin, new_win: null, reason: "window_closed" }];
    }
    return [null, evt];
  }

  async resetToAutoAsync(signal?: AbortSignal): Promise<[WindowInfo | null, WindowSwitchEvent | null]> {
    const oldWin = this.currentWin;
    this.selectionMode = "auto";
    this.currentWin = null;
    this.waitingLogged = false;
    this.lastProbeTime = 0.0;
    this.curMissCount = 0;
    this.pendingProbeResult = null;
    clearSavedWindow(this.config);
    this.syncMtime();

    const now = Date.now() / 1000;
    this.lastProbeTime = now;
    const windows = await this.listWindowsAsyncFn(this.config, signal);
    const best = pickBestVideoWindow(windows);
    if (best) {
      this.currentWin = best;
      this.selectionMode = "auto";
      this.waitingLogged = false;
      saveSelectedWindow(best, "auto", this.config);
      this.syncMtime();
      if (oldWin && oldWin.window_id === best.window_id) {
        return [best, null];
      }
      return [best, { old_win: oldWin, new_win: best, reason: "auto_reset" }];
    }
    if (oldWin) {
      return [null, { old_win: oldWin, new_win: null, reason: "window_closed" }];
    }
    return [null, null];
  }

  noteCaptureAlive(wid: number | null | undefined): void {
    if (wid != null && this.currentWin && this.currentWin.window_id === wid) {
      this.curMissCount = 0;
    }
  }

  markWindowFailed(wid: number | null | undefined): void {
    if (wid != null) {
      this.deadWids.set(Math.trunc(wid), Date.now() / 1000);
    }
    this.currentWin = null;
    this.selectionMode = "auto";
    this.lastProbeTime = 0.0;
    this.curMissCount = 0;
    this.pendingProbeResult = null;
    const saved = getSavedWindow({ config: this.config });
    if (saved && (wid == null || saved.window_id === wid)) {
      clearSavedWindow(this.config);
      this.syncMtime();
    }
  }

  private shouldAutoSwitch(liveCur: WindowInfo, best: WindowInfo): boolean {
    if (!best || best.window_id === liveCur.window_id) return false;
    if (liveCur.minimized && !best.minimized) return true;
    const curTier = windowPlayerTier(liveCur);
    const bestTier = windowPlayerTier(best);
    if (bestTier < curTier) return true;
    if (!liveCur.on_screen && best.on_screen && bestTier <= curTier) return true;
    if (
      !sameVideoAppFamily(liveCur.owner || "", best.owner || "") &&
      bestTier === 0 &&
      best.on_screen
    ) {
      if (
        typeof best.z_index === "number" &&
        typeof liveCur.z_index === "number" &&
        best.z_index < liveCur.z_index
      ) {
        return true;
      }
    }
    return false;
  }

  private applyProbeWindows(windows: WindowInfo[], now: number): WindowSwitchEvent | null {
    if (!this.currentWin) return null;
    const curWid = this.currentWin.window_id;
    const liveCur = windows.find((w) => w.window_id === curWid) ?? null;

    if (!liveCur) {
      this.curMissCount += 1;
      const best = pickBestVideoWindow(windows);
      if (best && best.window_id !== curWid) {
        const oldWin = this.currentWin;
        if (curWid != null) this.deadWids.set(Math.trunc(curWid), now);
        this.curMissCount = 0;
        this.currentWin = best;
        this.selectionMode = "auto";
        this.waitingLogged = false;
        saveSelectedWindow(best, "auto", this.config);
        this.syncMtime();
        return { old_win: oldWin, new_win: this.currentWin, reason: "old_closed_auto_switch" };
      }
      if (this.curMissCount < 2) {
        return null;
      }
      const oldWin = this.currentWin;
      if (curWid != null) this.deadWids.set(Math.trunc(curWid), now);
      this.curMissCount = 0;
      this.currentWin = null;
      this.selectionMode = "auto";
      clearSavedWindow(this.config);
      this.syncMtime();
      return { old_win: oldWin, new_win: null, reason: "window_closed" };
    }

    this.curMissCount = 0;

    const upgraded = upgradeAppPlayerWindow(liveCur, windows);
    if (upgraded) {
      const oldWin = this.currentWin;
      this.currentWin = upgraded;
      saveSelectedWindow(upgraded, this.selectionMode, this.config);
      this.syncMtime();
      return { old_win: oldWin, new_win: this.currentWin, reason: "lobby_to_player" };
    }

    if (this.selectionMode === "auto") {
      const best = pickBestVideoWindow(windows);
      if (best && this.shouldAutoSwitch(liveCur, best)) {
        const oldWin = this.currentWin;
        this.currentWin = best;
        saveSelectedWindow(best, "auto", this.config);
        this.syncMtime();
        return { old_win: oldWin, new_win: this.currentWin, reason: "auto_switch_better" };
      }
    }

    this.currentWin = liveCur;
    return null;
  }

  ensureWindow(nowT?: number): [WindowInfo | null, WindowSwitchEvent | null] {
    const now = nowT ?? Date.now() / 1000;
    const winPath = this.config.selectedWindowPath;
    let mtime = 0.0;
    try {
      mtime = existsSync(winPath) ? statSync(winPath).mtimeMs / 1000 : 0.0;
    } catch {
      mtime = 0.0;
    }

    if (mtime !== this.lastSelectedMtime) {
      this.lastSelectedMtime = mtime;
      const saved = getSavedWindow({ config: this.config });
      if (saved) {
        const savedWid = saved.window_id;
        const deadTs = savedWid != null ? this.deadWids.get(savedWid) : undefined;
        if (deadTs === undefined || mtime > deadTs) {
          const oldWin = this.currentWin;
          this.currentWin = saved;
          this.selectionMode = saved.selection_mode || "manual";
          this.waitingLogged = false;
          this.curMissCount = 0;
          this.pendingProbeResult = null;
          this.lastProbeTime = now;
          if (!oldWin || oldWin.window_id !== savedWid) {
            return [this.currentWin, { old_win: oldWin, new_win: this.currentWin, reason: "external_select" }];
          }
          return [this.currentWin, null];
        }
      }
    }

    if (!this.currentWin) {
      if (now - this.lastProbeTime < 2.0) return [null, null];
      this.lastProbeTime = now;
      const windows = this.listWindowsFn(this.config);
      const best = pickBestVideoWindow(windows);
      if (best) {
        this.currentWin = best;
        this.selectionMode = "auto";
        this.waitingLogged = false;
        saveSelectedWindow(best, "auto", this.config);
        this.syncMtime();
        return [this.currentWin, { old_win: null, new_win: this.currentWin, reason: "auto_detected" }];
      }
      return [null, null];
    }

    const refreshInterval = windowPlayerTier(this.currentWin) >= 1 ? 1.8 : 4.0;
    if (now - this.lastProbeTime < refreshInterval) {
      return [this.currentWin, null];
    }

    this.lastProbeTime = now;
    const windows = this.listWindowsFn(this.config);
    const evt = this.applyProbeWindows(windows, now);
    return [this.currentWin, evt];
  }

  ensureWindowAsync(nowT?: number): [WindowInfo | null, WindowSwitchEvent | null] {
    const now = nowT ?? Date.now() / 1000;
    const winPath = this.config.selectedWindowPath;
    let mtime = 0.0;
    try {
      mtime = existsSync(winPath) ? statSync(winPath).mtimeMs / 1000 : 0.0;
    } catch {
      mtime = 0.0;
    }

    if (mtime !== this.lastSelectedMtime) {
      this.pendingProbeResult = null;
      return this.ensureWindow(now);
    }

    if (this.pendingProbeResult !== null) {
      const { windows, probeNow, probeWid } = this.pendingProbeResult;
      this.pendingProbeResult = null;
      if (probeWid === null) {
        if (!this.currentWin) {
          const best = pickBestVideoWindow(windows);
          if (best) {
            this.currentWin = best;
            this.selectionMode = "auto";
            this.waitingLogged = false;
            saveSelectedWindow(best, "auto", this.config);
            this.syncMtime();
            return [this.currentWin, { old_win: null, new_win: this.currentWin, reason: "auto_detected" }];
          }
        }
      } else if (this.currentWin && this.currentWin.window_id === probeWid) {
        const evt = this.applyProbeWindows(windows, probeNow);
        if (evt) return [this.currentWin, evt];
      }
    }

    if (!this.currentWin) {
      if (now - this.lastProbeTime < 2.0 || this.probeInflight) {
        return [null, null];
      }
      this.lastProbeTime = now;
      this.probeInflight = true;
      void this.listWindowsAsyncFn(this.config)
        .then((windows) => {
          const probeNow = Date.now() / 1000;
          if (!this.currentWin) {
            this.pendingProbeResult = { windows, probeNow, probeWid: null };
          }
        })
        .catch(() => {})
        .finally(() => {
          this.probeInflight = false;
        });
      return [null, null];
    }

    const refreshInterval = windowPlayerTier(this.currentWin) >= 1 ? 1.8 : 4.0;
    if (now - this.lastProbeTime < refreshInterval || this.probeInflight) {
      return [this.currentWin, null];
    }

    this.lastProbeTime = now;
    this.probeInflight = true;
    const curSnapshot = { ...this.currentWin };
    const probeWidSnapshot = curSnapshot.window_id;

    void this.listWindowsAsyncFn(this.config)
      .then((windows) => {
        const probeNow = Date.now() / 1000;
        if (this.currentWin && this.currentWin.window_id === probeWidSnapshot) {
          this.pendingProbeResult = { windows, probeNow, probeWid: probeWidSnapshot };
        }
      })
      .catch(() => {})
      .finally(() => {
        this.probeInflight = false;
      });

    return [curSnapshot, null];
  }
}

export interface WindowSwitchTarget {
  compareRefPath: string | null;
  lastKfPath: string | null;
  episodeTitle: string;
  currentDrama: string | null;
  dramaGuard: {
    shouldSwitch(currentDrama: string | null, detectedDrama: string, titleFromOcr?: boolean): boolean;
  };
  resetContext(newDrama?: string | null): void;
}

export function applyWindowSwitch(opts: {
  watcher: WindowSwitchTarget;
  switchEvt: WindowSwitchEvent | null;
  setActiveDrama: (drama: string) => void;
  logFn: (msg: string) => void;
}): void {
  const { watcher, switchEvt, setActiveDrama, logFn } = opts;
  if (!switchEvt) return;
  const { new_win: newWin, old_win: oldWin, reason } = switchEvt;
  if (!newWin) {
    if (oldWin) {
      // 刻意保留 engine.currentDrama 与字幕/帧缓冲，便于用户短暂切桌或最小化后无缝续看；
      // 对外接口（health.has_window=false 及 cinema.ts listCharacters/syncBridgeHealthIntoSession）严格屏蔽旧剧暴露。
      logFn(
        `📭 原视频窗口 [${oldWin.owner || ""}] (ID: ${oldWin.window_id}) 已关闭，等待新的视频窗口打开...`,
      );
    }
    return;
  }

  const newEpTitle = newWin.title || newWin.owner || "视频";
  const cleanEp = cleanEpisodeTitle(newEpTitle);
  const newDrama = extractDramaName(newEpTitle);
  const oldOwner = oldWin?.owner || "";
  const newOwner = newWin.owner || "";

  const reasonLabels: Record<string, string> = {
    auto_detected: "🎯 自动识别到视频窗口",
    lobby_to_player: "🎯 自动升级锁定独立播放窗口",
    old_closed_auto_switch: "🎯 原窗口已关闭，自动切换至新视频窗口",
    auto_switch_better: "🎯 自动切换至当前活跃视频窗口",
    external_select: "🎯 已切换锁定视频窗口",
    manual_select: "🎯 已手动锁定视频窗口",
    auto_reset: "🎯 已自动识别到视频窗口",
  };
  const label = reasonLabels[reason] || "🎯 已锁定视频窗口";
  logFn(`${label}: [${newOwner}] ${newEpTitle} (ID: ${newWin.window_id})`);

  watcher.compareRefPath = null;
  watcher.lastKfPath = null;
  watcher.episodeTitle = cleanEp;
  if (watcher.dramaGuard.shouldSwitch(watcher.currentDrama, newDrama, false)) {
    watcher.resetContext(newDrama);
  } else if (
    oldWin !== null &&
    (!sameVideoAppFamily(oldOwner, newOwner) ||
      reason === "lobby_to_player" ||
      reason === "old_closed_auto_switch")
  ) {
    watcher.resetContext();
  } else if (watcher.currentDrama) {
    setActiveDrama(watcher.currentDrama);
  }
}
