/** Unified CoWatchEngine running in-process inside Bun, driving macOS Swift cowatch_helper directly. */

import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { DeliveryTracker, type HostAdapter, createAdapter } from "./adapters.js";
import { normalizeMatchKey } from "../../hub/types.js";
import { CharacterBook, isSceneAnchorKeyframe } from "./character_book.js";
import {
  CoWatchConfig,
  FAST_SUB_INTERVAL,
  FULL_ANALYSIS_INTERVAL,
  GRID_MAX_PANELS_PER_IMAGE,
  GRID_MAX_TOTAL_PANELS,
  MAX_KEYFRAMES_ON_DISK,
  PAUSED_POLL_INTERVAL,
  getConfig,
  resolveVisualDiffThresholds,
} from "./config.js";
import {
  appendFrameIndex,
  buildDynamicGrids,
  buildHelperDaemonRefs,
  buildKeyframeRecord,
  cleanupOldFiles,
  downscaleKeyframeInplace,
  getGridKeyframes,
  getLookbackFrames,
  persistKeyframeAndGrids,
  removeFrameFromIndex,
  reserveKeyframeCopy,
  resetFrameIndex,
  resolveFrameByProgress,
  resolveWindowRefMap,
  rotateLogIfNeeded,
} from "./frames.js";
import { HelperDaemonClient, ensureCompiled } from "./helper_client.js";
import { LocalSubtitleTrackManager } from "./subtitle_tracks.js";
import {
  DramaSwitchGuard,
  ProgressTracker,
  VALID_SUBTITLE_LANG_INPUTS,
  VarietySpeakerTracker,
  cleanEpisodeTitle,
  detectBilingualSubtitles,
  detectContentMode,
  extractDramaName,
  isPlausibleDramaName,
  normalizeSubtitleLang,
  resolveDetectedDrama,
  shortProgressTag,
} from "./text_utils.js";
import {
  type KeyframeRecord,
  type SubtitleRecord,
  evaluateCaptureStep,
  formatContextPack,
} from "./timeline.js";
import {
  AutoWindowTracker,
  type WindowInfo,
  type WindowSwitchTarget,
  applyWindowSwitch,
  getSavedWindow,
  listAvailableWindows,
  listAvailableWindowsAsync,
  sortWindows,
} from "./windows.js";

function formatLocalTimestamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatHms(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function pushBounded<T>(arr: T[], item: T, maxLen: number): void {
  arr.push(item);
  if (arr.length > maxLen) {
    arr.splice(0, arr.length - maxLen);
  }
}

export interface CoWatchEngineOptions {
  config?: CoWatchConfig | null;
  adapter?: HostAdapter | null;
  targetWin?: WindowInfo | null;
  forceCapture?: boolean;
  framePrefix?: string;
  latestShotName?: string;
  logFn?: (msg: string) => void;
  yieldWhenFn?: () => boolean;
  seedRecent?: boolean;
  helperBin?: string;
  /** 可选：将原始文件名/乱剧名解析为已绑定的规范中文片名 */
  resolveDramaAlias?: (rawDrama: string) => string | null;
}

const NO_DRAMA_ERROR = "暂未检测到视频窗口或剧名，请先打开视频窗口或手动指定剧名";

export class CoWatchEngine implements WindowSwitchTarget {
  readonly config: CoWatchConfig;
  readonly adapter: HostAdapter;
  readonly forceCapture: boolean;
  readonly framePrefix: string;
  readonly latestShotPath: string;
  private readonly logFn?: (msg: string) => void;
  private readonly yieldWhenFn?: () => boolean;
  private readonly resolveDramaAliasFn?: (rawDrama: string) => string | null;
  private readonly dramaAliases = new Map<string, string>();

  readonly helperBin: string;
  readonly charBook: CharacterBook;
  targetWin: WindowInfo | null;
  readonly windowTracker: AutoWindowTracker;

  currentDrama: string;
  tracker: ProgressTracker;
  subtitles: SubtitleRecord[] = [];
  keyframes: KeyframeRecord[] = [];
  unpulledKeyframes: KeyframeRecord[] = [];
  lastGridPanels: KeyframeRecord[] = [];
  readonly deliveryTracker: DeliveryTracker;
  private gridAlreadyDelivered = false;

  episodeTitle: string;
  contentModeOverride = "auto";
  metadataContentMode = "";
  contentMode: string;
  subtitleLangOverride: string;
  bilingualDetected = false;
  subtitleLang: string;
  readonly dramaGuard: DramaSwitchGuard;
  readonly speakerTracker: VarietySpeakerTracker;

  latestProgress = "";
  lastSubtitle = "";
  lastSceneText = "";
  lastIsPaused = false;
  lastPackTime = 0.0;
  lastKfTime = 0.0;
  lastKfFaceCtx = "";
  lastKfIsEmptyTransition = false;
  lastSubTime = 0.0;
  lastPullTs = Date.now() / 1000;
  lastSceneCutTs = 0.0;
  lastKfPath: string | null = null;
  compareRefPath: string | null = null;
  lastGridOut: string;
  lastGridOuts: string[] = [];

  contextEpoch = 0;
  publishSeq = 0;
  running = false;
  audioRewindEnabled: boolean;

  readonly helperDaemon: HelperDaemonClient;
  readonly subTrackManager: LocalSubtitleTrackManager;
  private ioQueue: Promise<void> = Promise.resolve();
  private loopPromise: Promise<void> | null = null;
  private loopAbort: AbortController | null = null;
  private lastFullCaptureTs = 0.0;
  private daemonFailStreak = 0;
  private daemonFailUntil = 0.0;
  private captureErrorStreak = 0;
  private loggedSckActive = false;

  constructor(opts: CoWatchEngineOptions = {}) {
    this.config = opts.config ?? getConfig();
    this.config.ensureDirs();
    this.adapter = opts.adapter ?? createAdapter(this.config);
    this.forceCapture = Boolean(opts.forceCapture);
    this.framePrefix = opts.framePrefix ?? "kf_";
    this.latestShotPath = join(this.config.outputDir, opts.latestShotName ?? "latest_frame.jpg");
    this.logFn = opts.logFn;
    this.yieldWhenFn = opts.yieldWhenFn;
    this.resolveDramaAliasFn = opts.resolveDramaAlias;

    this.helperBin = opts.helperBin ?? ensureCompiled(this.config);
    this.charBook = new CharacterBook({ config: this.config, helperBin: this.helperBin });

    const saved =
      opts.targetWin !== undefined
        ? opts.targetWin
        : getSavedWindow({
            verifyAlive: !Boolean(opts.yieldWhenFn && opts.yieldWhenFn()),
            config: this.config,
          });

    const initTitle = saved?.title || "";
    const extracted = initTitle ? extractDramaName(initTitle) : "";
    if (saved && isPlausibleDramaName(extracted)) {
      this.currentDrama = this.resolveCanonicalDrama(extracted);
      this.charBook.setActiveDrama(this.currentDrama);
    } else {
      // 未检测到活窗口（或窗口仅含通用标题）时绝不回退读取 characters.json 里上次的旧剧
      this.currentDrama = "";
    }

    this.targetWin = saved ?? null;
    const initMode = saved?.selection_mode || "auto";
    this.windowTracker = new AutoWindowTracker({
      initialWin: saved ?? null,
      selectionMode: initMode,
      config: this.config,
    });

    this.tracker = new ProgressTracker();
    this.deliveryTracker = new DeliveryTracker({ adapter: this.adapter });

    this.episodeTitle = initTitle ? cleanEpisodeTitle(initTitle) : "";
    this.contentMode = detectContentMode(this.episodeTitle, this.currentDrama);
    this.subtitleLangOverride = normalizeSubtitleLang(this.config.subtitleLang);
    this.subtitleLang = this.resolveSubtitleLang();
    this.dramaGuard = new DramaSwitchGuard(3);
    this.speakerTracker = new VarietySpeakerTracker();
    this.lastGridOut = "";
    this.helperDaemon = new HelperDaemonClient(this.helperBin);
    this.subTrackManager = new LocalSubtitleTrackManager({
      logFn: (m) => this.log(m),
    });

    const envAudio = (process.env.COWATCH_AUDIO_REWIND ?? "1").trim().toLowerCase();
    this.audioRewindEnabled = !["0", "false", "no", "off"].includes(envAudio);

    if (opts.seedRecent !== false) {
      this.seedRecentSubtitles();
    }
  }

  log(msg: string): void {
    if (this.logFn) {
      this.logFn(msg);
      return;
    }
    try {
      rotateLogIfNeeded(undefined, undefined, this.config);
      appendFileSync(this.config.logPath, `[${formatLocalTimestamp()}] [cowatch] ${msg}\n`, "utf-8");
    } catch {
      // ignore log errors
    }
  }

  isActive(): boolean {
    return this.forceCapture ? true : this.adapter.isActive();
  }

  resolveContentMode(epTitle: string, drama: string): string {
    const ov = (this.contentModeOverride || "auto").trim().toLowerCase();
    if (ov === "drama" || ov === "variety") return ov;
    if (this.metadataContentMode === "drama" || this.metadataContentMode === "variety") {
      return this.metadataContentMode;
    }
    return detectContentMode(epTitle, drama);
  }

  resolveSubtitleLang(): string {
    const ov = normalizeSubtitleLang(this.subtitleLangOverride);
    if (ov === "zh" || ov === "all") return ov;
    if (this.bilingualDetected) return "zh";
    return "auto";
  }

  async setActive(active: boolean): Promise<boolean> {
    const result = this.adapter.setActive(active);
    if (result) {
      this.windowTracker.forceRefreshNext();
    } else {
      await this.helperDaemon.stopStream();
    }
    return result;
  }

  async setAudioRewind(enabled: boolean): Promise<{ ok: boolean; audio_rewind_enabled: boolean }> {
    const flag = Boolean(enabled);
    this.audioRewindEnabled = flag;
    await this.helperDaemon.requestIfRunning({ cmd: "set_audio_enabled", enabled: flag }, 2.0);
    this.log(`🎧 伴看音频 60 秒缓存已${flag ? "开启" : "关闭"}`);
    return { ok: true, audio_rewind_enabled: flag };
  }

  async extractAudioClip(opts: {
    secondsAgo?: number;
    durationSec?: number;
  } = {}): Promise<
    | {
        ok: true;
        path: string;
        duration_sec: number;
        has_audio: boolean;
        buffered_sec: number;
        mime_type: string;
      }
    | {
        ok: false;
        code: string;
        out_of_range?: boolean;
        buffered_sec?: number;
        error: string;
      }
  > {
    if (!this.audioRewindEnabled) {
      return { ok: false, code: "DISABLED", error: "伴看音频回溯缓存当前已关闭" };
    }
    if (!this.isActive()) {
      return { ok: false, code: "PAUSED", error: "伴看当前处于暂停态，未缓存音频" };
    }
    const rawAgo = Number(opts.secondsAgo ?? 0);
    const ago = Number.isFinite(rawAgo) ? Math.max(0.0, rawAgo) : 0.0;
    const rawDur = Number(opts.durationSec ?? 15);
    const dur = Number.isFinite(rawDur) ? Math.max(5.0, Math.min(30.0, rawDur)) : 15.0;

    if (ago > 65.0) {
      return {
        ok: false,
        code: "OUT_OF_RANGE",
        out_of_range: true,
        error: "伴看音频缓存仅保留最近 60 秒，目标时刻已超出音频缓存范围",
      };
    }

    const outPath = join(tmpdir(), `cowatch_clip_${randomUUID().replace(/-/g, "")}.m4a`);
    const res = await this.helperDaemon.request(
      {
        cmd: "extract_audio",
        seconds_ago: ago,
        duration_sec: dur,
        out_path: outPath,
      },
      6.0,
    );
    if (!res) {
      return {
        ok: false,
        code: "DAEMON_UNAVAILABLE",
        error: "伴看原生音频缓存进程暂未就绪（请确认正在捕获视频窗口）",
      };
    }
    if (!res.ok) {
      try {
        if (existsSync(outPath)) unlinkSync(outPath);
      } catch {
        // ignore
      }
      const code = res.out_of_range ? "OUT_OF_RANGE" : res.disabled ? "DISABLED" : "EMPTY";
      return {
        ok: false,
        code,
        out_of_range: Boolean(res.out_of_range),
        buffered_sec: Number(res.buffered_sec ?? 0.0),
        error: String(res.error || "当前无可回溯的伴看音频"),
      };
    }
    const finalPath = String(res.path || outPath);
    let size = 0;
    try {
      size = existsSync(finalPath) ? statSync(finalPath).size : 0;
    } catch {
      size = 0;
    }
    if (size === 0) {
      try {
        if (existsSync(finalPath)) unlinkSync(finalPath);
      } catch {
        // ignore
      }
      return { ok: false, code: "EMPTY", error: "截取的伴看音频文件为空" };
    }
    return {
      ok: true,
      path: finalPath,
      duration_sec: Number(res.duration_sec || dur),
      has_audio: res.has_audio !== false,
      buffered_sec: Number(res.buffered_sec || 0.0),
      mime_type: String(res.mime_type || "audio/mp4"),
    };
  }

  private seedRecentSubtitles(): void {
    const packFile = this.config.packPath;
    if (!existsSync(packFile)) return;
    try {
      const mtimeSec = statSync(packFile).mtimeMs / 1000;
      if (Date.now() / 1000 - mtimeSec > 180) return;
      const pack = JSON.parse(readFileSync(packFile, "utf-8")) as {
        drama_name?: string;
        content_mode?: string;
        subtitles_timeline?: unknown[];
      };
      if (!this.currentDrama || pack.drama_name !== this.currentDrama) return;
      const isVarPack = pack.content_mode === "variety";
      const seedNow = Date.now() / 1000;
      for (const item of pack.subtitles_timeline ?? []) {
        if (typeof item !== "string") continue;
        const m = item.trim().match(/^\[([^\]]+)\]\s*(.+)$/);
        const prog = m ? m[1]! : "";
        let text = m ? m[2]! : item.trim();
        if (text) {
          if (isVarPack) {
            [text] = this.speakerTracker.normalizeSubtitle(text, { nowT: seedNow });
          }
          pushBounded(this.subtitles, { time: prog, progress: prog, subtitle: text }, 100);
          this.lastSubtitle = text;
        }
      }
    } catch {
      // ignore seed errors
    }
  }

  private publishPack(opts: {
    episodeTitle: string;
    progress: string;
    subtitles: SubtitleRecord[];
    keyframes: KeyframeRecord[];
    gridPath: string;
    gridPaths?: string[];
    isPaused?: boolean;
    dramaName?: string;
    preselected?: boolean;
    contentMode?: string;
    hasWindow?: boolean;
  }): Record<string, unknown> {
    const hasWindow = opts.hasWindow ?? Boolean(this.targetWin);
    const pack = formatContextPack({
      episodeTitle: opts.episodeTitle,
      progress: opts.progress,
      subtitles: opts.subtitles,
      keyframes: opts.keyframes,
      gridPath: opts.gridPath,
      gridPaths: opts.gridPaths,
      isPaused: opts.isPaused ?? false,
      dramaName: opts.dramaName ?? "",
      charBook: this.charBook,
      preselected: opts.preselected ?? false,
      contentMode: opts.contentMode ?? "",
      hasWindow,
      config: this.config,
      mirrorPaths: this.adapter.mirrorPackPaths(),
    });
    if (hasWindow && this.targetWin) {
      if (this.targetWin.owner) pack.window_owner = this.targetWin.owner;
      if (this.targetWin.bundle_id) pack.window_bundle_id = this.targetWin.bundle_id;
    }
    return pack;
  }

  resolveCanonicalDrama(rawDrama: string): string {
    const clean = (rawDrama || "").trim();
    if (!clean) return clean;
    const key = normalizeMatchKey(clean);
    if (key) {
      const local = this.dramaAliases.get(key);
      if (local) return local;
    }
    const ext = this.resolveDramaAliasFn?.(clean)?.trim();
    if (ext) return ext;
    return clean;
  }

  /** 将原始文件名/乱剧名绑定到规范片名，保留当前字幕与关键帧缓冲不中断观看 */
  bindDramaAlias(alias: string, canonical: string): string {
    const cleanCanonical = (canonical || "").trim();
    if (!cleanCanonical) return this.currentDrama;
    const canonKey = normalizeMatchKey(cleanCanonical);
    const prevDrama = this.currentDrama;
    const prevKey = prevDrama ? normalizeMatchKey(prevDrama) : "";
    const cleanAlias = (alias || "").trim();
    const aliasKey = cleanAlias ? normalizeMatchKey(cleanAlias) : "";

    const bindKey = (raw: string): void => {
      const k = normalizeMatchKey(raw);
      if (k && k !== canonKey) {
        this.dramaAliases.set(k, cleanCanonical);
      }
    };

    if (cleanAlias) {
      bindKey(cleanAlias);
      const extracted = extractDramaName(cleanAlias);
      if (extracted) bindKey(extracted);
    }
    if (prevDrama && prevKey !== canonKey) {
      bindKey(prevDrama);
    }
    if (this.episodeTitle) {
      const epDrama = extractDramaName(this.episodeTitle);
      const epKey = epDrama ? normalizeMatchKey(epDrama) : "";
      const epMatchesTarget =
        !cleanAlias || (epKey.length > 0 && (epKey === prevKey || epKey === aliasKey));
      if (epDrama && isPlausibleDramaName(epDrama) && epMatchesTarget) {
        bindKey(epDrama);
      }
    }
    // 传递性更新旧映射（例如此前 Tantara -> 错绑片名，现将错绑片名重绑为规范片名时，同步改写 Tantara -> 规范片名）
    const replacedTargetKeys = new Set<string>();
    if (aliasKey && aliasKey !== canonKey) replacedTargetKeys.add(aliasKey);
    if (prevKey && prevKey !== canonKey) replacedTargetKeys.add(prevKey);
    if (replacedTargetKeys.size > 0) {
      for (const [k, v] of this.dramaAliases.entries()) {
        if (k === canonKey) continue;
        const valKey = normalizeMatchKey(v);
        if (valKey && replacedTargetKeys.has(valKey)) {
          this.dramaAliases.set(k, cleanCanonical);
        }
      }
    }

    if (this.currentDrama !== cleanCanonical) {
      this.log(`🔗 [片名绑定] 《${this.currentDrama}》 -> 《${cleanCanonical}》`);
      this.currentDrama = cleanCanonical;
      this.charBook.setActiveDrama(cleanCanonical);
      this.dramaGuard.reset();
      this.publishSeq += 1;
      const epoch = this.contextEpoch;
      const pubSeq = this.publishSeq;
      const gridKfs =
        this.lastGridPanels.length > 0
          ? [...this.lastGridPanels]
          : getGridKeyframes(this.keyframes, this.unpulledKeyframes, {
              maxPanels: GRID_MAX_TOTAL_PANELS,
            });
      const existingGrids =
        this.lastGridOuts.length > 0
          ? [...this.lastGridOuts]
          : this.lastGridOut
            ? [this.lastGridOut]
            : [];
      let effectiveGrids = existingGrids;
      if (
        gridKfs.length > 0 &&
        (this.charBook.listCharacters(cleanCanonical).length > 0 ||
          (prevDrama.length > 0 && this.charBook.listCharacters(prevDrama).length > 0))
      ) {
        const rebuiltGrids = buildDynamicGrids(gridKfs, {
          dramaName: cleanCanonical,
          charBook: this.charBook,
          preselected: true,
          config: this.config,
          helperBin: this.helperBin,
        });
        if (rebuiltGrids.length > 0 && this.contextEpoch === epoch) {
          this.lastGridOuts = rebuiltGrids;
          this.lastGridOut = rebuiltGrids[0]!;
          this.gridAlreadyDelivered = false;
          effectiveGrids = rebuiltGrids;
        }
      }
      const pack = this.publishPack({
        episodeTitle: this.episodeTitle,
        progress: this.latestProgress,
        subtitles: this.subtitles,
        keyframes: gridKfs,
        gridPath: gridKfs.length > 0 ? effectiveGrids[0] || "" : "",
        gridPaths: gridKfs.length > 0 ? effectiveGrids : [],
        isPaused: this.lastIsPaused,
        dramaName: cleanCanonical,
        preselected: true,
        contentMode: this.resolveContentMode(this.episodeTitle, cleanCanonical),
        hasWindow: Boolean(this.targetWin),
      });
      if (this.contextEpoch === epoch && this.publishSeq === pubSeq && gridKfs.length > 0) {
        this.deliveryTracker.recordPublishedPack(pack, gridKfs);
      }
    }
    return this.currentDrama;
  }

  resetContext(newDrama?: string | null): string {
    this.contextEpoch += 1;
    this.publishSeq += 1;
    const epoch = this.contextEpoch;
    const pubSeq = this.publishSeq;
    const rawNew = (newDrama || "").trim();
    const cleanNew = rawNew ? this.resolveCanonicalDrama(rawNew) : "";
    if (cleanNew) {
      this.log(`🔄 [切剧复位] 《${this.currentDrama}》 -> 《${cleanNew}》`);
      this.currentDrama = cleanNew;
      this.charBook.setActiveDrama(cleanNew);
    }
    this.dramaGuard.reset();
    this.speakerTracker.reset();
    this.subTrackManager.resetCursor();
    this.subtitles.length = 0;
    this.keyframes.length = 0;
    this.unpulledKeyframes.length = 0;
    this.lastGridPanels = [];
    this.deliveryTracker.reset();
    this.gridAlreadyDelivered = false;
    resetFrameIndex(this.currentDrama, this.config);
    this.tracker = new ProgressTracker();
    this.lastSubtitle = "";
    this.lastSceneText = "";
    this.lastKfPath = null;
    this.compareRefPath = null;
    this.lastKfTime = 0.0;
    this.lastKfFaceCtx = "";
    this.lastKfIsEmptyTransition = false;
    this.lastSubTime = 0.0;
    this.lastPullTs = Date.now() / 1000;
    this.lastSceneCutTs = 0.0;
    this.lastGridOut = "";
    this.lastGridOuts = [];
    if (existsSync(this.config.secondaryGridPath)) {
      try {
        unlinkSync(this.config.secondaryGridPath);
      } catch {
        // ignore
      }
    }
    this.metadataContentMode = "";
    this.bilingualDetected = false;
    this.subtitleLang = this.resolveSubtitleLang();
    const epTitle = this.episodeTitle;
    const curDrama = this.currentDrama;
    const curMode = this.resolveContentMode(epTitle, curDrama);
    this.contentMode = curMode;
    const hasWinSnap = Boolean(this.targetWin);

    if (this.contextEpoch === epoch && this.publishSeq === pubSeq) {
      this.publishPack({
        episodeTitle: epTitle,
        progress: "",
        subtitles: [],
        keyframes: [],
        gridPath: "",
        dramaName: curDrama,
        contentMode: curMode,
        hasWindow: hasWinSnap,
      });
    }
    return curDrama;
  }

  refreshAfterCharacterChange(): void {
    const epoch = this.contextEpoch;
    this.publishSeq += 1;
    const pubSeq = this.publishSeq;
    const gridKfs =
      this.lastGridPanels.length > 0
        ? [...this.lastGridPanels]
        : getGridKeyframes(this.keyframes, this.unpulledKeyframes, { maxPanels: GRID_MAX_TOTAL_PANELS });
    const subsSnap = this.subtitles.map((s) => ({ ...s }));
    const epTitle = this.episodeTitle;
    const progress = this.latestProgress;
    const isPaused = this.lastIsPaused;
    const drama = this.currentDrama;
    const lastGrids = this.lastGridOuts.length > 0 ? [...this.lastGridOuts] : this.lastGridOut ? [this.lastGridOut] : [];
    const curMode = this.contentMode;
    const hasWinSnap = Boolean(this.targetWin);

    let gridOuts: string[] = [];
    if (gridKfs.length > 0) {
      gridOuts = buildDynamicGrids(gridKfs, {
        dramaName: drama,
        charBook: this.charBook,
        preselected: true,
        config: this.config,
        helperBin: this.helperBin,
      });
      if (gridOuts.length > 0 && this.contextEpoch === epoch) {
        this.lastGridOuts = gridOuts;
        this.lastGridOut = gridOuts[0]!;
        this.gridAlreadyDelivered = false;
      }
    }
    const effectiveGrids = gridOuts.length > 0 ? gridOuts : lastGrids;
    const pack = this.publishPack({
      episodeTitle: epTitle,
      progress,
      subtitles: subsSnap,
      keyframes: gridKfs,
      gridPath: effectiveGrids[0] || this.config.gridPath,
      gridPaths: effectiveGrids,
      isPaused,
      dramaName: drama,
      preselected: true,
      contentMode: curMode,
      hasWindow: hasWinSnap,
    });
    if (this.contextEpoch === epoch && this.publishSeq === pubSeq) {
      this.deliveryTracker.recordPublishedPack(pack, gridKfs);
    }
  }

  pull(opts: { clear?: boolean } = {}): Record<string, unknown> {
    const clear = opts.clear !== false;
    const pullTs = Date.now() / 1000;
    this.deliveryTracker.syncCursor(this.unpulledKeyframes, this.subtitles);
    const epoch = this.contextEpoch;
    this.publishSeq += 1;
    const pubSeq = this.publishSeq;
    const excludedPaths = this.deliveryTracker.deliveredPathsSet();
    const hasUnpulledKfs = this.unpulledKeyframes.length > 0;
    let gridKfs: KeyframeRecord[];
    if (hasUnpulledKfs) {
      gridKfs = getGridKeyframes(this.keyframes, this.unpulledKeyframes, {
        maxPanels: GRID_MAX_TOTAL_PANELS,
        excludePaths: excludedPaths,
      });
    } else if (this.lastGridPanels.length > 0) {
      gridKfs = [...this.lastGridPanels];
    } else {
      gridKfs = getGridKeyframes(this.keyframes, this.unpulledKeyframes, {
        maxPanels: GRID_MAX_TOTAL_PANELS,
        excludePaths: excludedPaths,
      });
    }

    const subsSnap = this.subtitles.map((s) => ({ ...s }));
    const epTitleSnap = this.episodeTitle;
    const progressSnap = this.latestProgress;
    const pausedSnap = this.lastIsPaused;
    const dramaSnap = this.currentDrama;
    const modeSnap = this.contentMode;
    const lastGridsSnap =
      this.lastGridOuts.length > 0
        ? [...this.lastGridOuts]
        : this.lastGridOut
          ? [this.lastGridOut]
          : [];
    const hasWinSnap = Boolean(this.targetWin);

    if (gridKfs.length > 0) {
      this.lastGridPanels = [...gridKfs];
    }
    if (clear) {
      this.subtitles.length = 0;
      this.unpulledKeyframes.length = 0;
      this.lastKfIsEmptyTransition = false;
      this.gridAlreadyDelivered = true;
      this.lastPullTs = pullTs;
    }

    const gridOuts =
      gridKfs.length > 0
        ? buildDynamicGrids(gridKfs, {
            dramaName: dramaSnap,
            charBook: this.charBook,
            preselected: true,
            config: this.config,
            helperBin: this.helperBin,
          })
        : [];
    // 有新帧但拼图失败时清空旧图引用防错配；仅无新帧复用已有 lastGridPanels 时允许保留现有图（兼容离线无 helper 场景）
    const reuseExistingGrids = !hasUnpulledKfs && gridKfs.length > 0;
    const effectiveGrids =
      gridOuts.length > 0
        ? gridOuts
        : reuseExistingGrids
          ? gridKfs.length <= GRID_MAX_PANELS_PER_IMAGE
            ? lastGridsSnap.slice(0, 1)
            : lastGridsSnap
          : [];
    const pack = this.publishPack({
      episodeTitle: epTitleSnap,
      progress: progressSnap,
      subtitles: subsSnap,
      keyframes: gridKfs,
      gridPath: effectiveGrids[0] || "",
      gridPaths: effectiveGrids,
      isPaused: pausedSnap,
      dramaName: dramaSnap,
      preselected: true,
      contentMode: modeSnap,
      hasWindow: hasWinSnap,
    });
    if (this.contextEpoch === epoch) {
      if (gridOuts.length > 0) {
        this.lastGridOuts = gridOuts;
        this.lastGridOut = gridOuts[0]!;
      } else if (gridKfs.length > 0 && !reuseExistingGrids) {
        this.lastGridOuts = [];
        this.lastGridOut = "";
      } else if (reuseExistingGrids && gridKfs.length <= GRID_MAX_PANELS_PER_IMAGE && this.lastGridOuts.length > 1) {
        this.lastGridOuts = this.lastGridOuts.slice(0, 1);
      }
      this.deliveryTracker.recordPull(gridKfs, {
        clear,
        gridImagePath: effectiveGrids[0] || "",
        nowTs: pullTs,
      });
      if (this.publishSeq === pubSeq) {
        this.deliveryTracker.recordPublishedPack(pack, gridKfs, pullTs);
      }
    }
    return pack;
  }

  saveCharacter(opts: {
    name: string;
    aliases?: string;
    visualTraits?: string;
    currentOutfit?: string;
    speechRelations?: string;
    fromPanel?: number;
    panelProgress?: string;
    faceStrategy?: string;
    drama?: string;
  }): Record<string, unknown> {
    this.deliveryTracker.syncCursor(this.unpulledKeyframes, this.subtitles);
    const targetDrama = (opts.drama || "").trim() || this.currentDrama;
    if (!targetDrama) {
      return { ok: false, error: NO_DRAMA_ERROR };
    }
    let [panelKfs, panelSource] = this.deliveryTracker.resolveSavePanels({
      fallbackLastGrid: this.lastGridPanels,
      allKeyframes: this.keyframes,
      unpulledKeyframes: this.unpulledKeyframes,
    });
    const allKfsSnap = [...this.keyframes];

    let sourceImg = "";
    let matchedProg = "";
    const pp = (opts.panelProgress || "").trim();
    if (pp) {
      const matched = resolveFrameByProgress(pp, {
        deliveredPanels: panelKfs,
        keyframes: allKfsSnap,
        dramaName: targetDrama,
        config: this.config,
      });
      if (matched?.path && existsSync(matched.path)) {
        sourceImg = matched.path;
        matchedProg = shortProgressTag(matched.progress || "", matched.time || "");
        panelSource = "progress_lookup";
      }
    }

    const res = this.charBook.upsertCharacter({
      name: opts.name,
      aliases: opts.aliases || "",
      visual_traits: opts.visualTraits || "",
      current_outfit: opts.currentOutfit || "",
      speech_relations: opts.speechRelations || "",
      from_panel: opts.fromPanel ?? 0,
      source_image: sourceImg,
      face_strategy: opts.faceStrategy || "largest",
      keyframes_list: panelKfs,
      drama: targetDrama,
      panel_source: panelSource,
      source_progress: matchedProg,
    });
    if (res.ok) {
      const ci = (res.crop_info as Record<string, unknown> | undefined) || {};
      this.log(
        `🎭 保存角色「${opts.name}」(from_panel=${opts.fromPanel ?? 0}, panel_progress=${pp || "-"}, ` +
          `source=${String(ci.panel_source || panelSource)}, frame=${String(ci.source_frame || "-")}, ` +
          `prog=${String(ci.source_progress || "-")}, cropped=${String(res.avatar_cropped)})`,
      );
      this.refreshAfterCharacterChange();
    }
    return res;
  }

  removeCharacter(name: string, drama = ""): Record<string, unknown> {
    const targetDrama = drama.trim() || this.currentDrama;
    if (!targetDrama) {
      return { ok: false, error: NO_DRAMA_ERROR };
    }
    const res = this.charBook.removeCharacter(name, targetDrama);
    if (res.ok) this.refreshAfterCharacterChange();
    return res;
  }

  renameCharacter(oldName: string, newName: string, drama = ""): Record<string, unknown> {
    const targetDrama = drama.trim() || this.currentDrama;
    if (!targetDrama) {
      return { ok: false, error: NO_DRAMA_ERROR };
    }
    const res = this.charBook.renameCharacter(oldName, newName, targetDrama);
    if (res.ok) this.refreshAfterCharacterChange();
    return res;
  }

  listCharacters(drama = ""): Record<string, unknown> {
    const targetDrama = drama.trim() || this.currentDrama;
    if (!targetDrama) {
      return { ok: true, drama: "", characters: [] };
    }
    const items = this.charBook.listCharacters(targetDrama).map((c) => {
      const ap = c.avatar_path || "";
      const hasAvatar = Boolean(ap && existsSync(ap));
      return {
        name: c.name || "",
        drama: c.drama || targetDrama,
        aliases: c.aliases || "",
        visual_traits: c.visual_traits || "",
        current_outfit: c.current_outfit || "",
        speech_relations: c.speech_relations || "",
        has_avatar: hasAvatar,
        avatar_source: c.avatar_source || (hasAvatar ? "still" : ""),
        verified: c.verified !== false,
        updated_at: c.updated_at || "",
      };
    });
    return { ok: true, drama: targetDrama, characters: items };
  }

  previewCharacterCrop(opts: {
    fromPanel?: number;
    panelProgress?: string;
    faceStrategy?: string;
    drama?: string;
  }): Record<string, unknown> {
    this.deliveryTracker.syncCursor(this.unpulledKeyframes, this.subtitles);
    const targetDrama = (opts.drama || "").trim() || this.currentDrama;
    if (!targetDrama) {
      return { ok: false, error: NO_DRAMA_ERROR };
    }
    let [panelKfs, panelSource] = this.deliveryTracker.resolveSavePanels({
      fallbackLastGrid: this.lastGridPanels,
      allKeyframes: this.keyframes,
      unpulledKeyframes: this.unpulledKeyframes,
    });
    const allKfsSnap = [...this.keyframes];

    let sourceImg = "";
    let matchedProg = "";
    const pp = (opts.panelProgress || "").trim();
    if (pp) {
      const matched = resolveFrameByProgress(pp, {
        deliveredPanels: panelKfs,
        keyframes: allKfsSnap,
        dramaName: targetDrama,
        config: this.config,
      });
      if (matched?.path && existsSync(matched.path)) {
        sourceImg = matched.path;
        matchedProg = shortProgressTag(matched.progress || "", matched.time || "");
        panelSource = "progress_lookup";
      }
    }

    return this.charBook.previewCrop({
      from_panel: opts.fromPanel ?? 0,
      source_image: sourceImg,
      face_strategy: opts.faceStrategy || "largest",
      keyframes_list: panelKfs,
      drama: targetDrama,
      panel_source: panelSource,
      source_progress: matchedProg,
    });
  }

  commitCharacterPreview(opts: {
    name: string;
    aliases?: string;
    visualTraits?: string;
    currentOutfit?: string;
    speechRelations?: string;
    previewId?: string;
    drama?: string;
    avatarSource?: string;
    overwriteText?: boolean;
  }): Record<string, unknown> {
    const targetDrama = (opts.drama || "").trim() || this.currentDrama;
    if (!targetDrama) {
      return { ok: false, error: NO_DRAMA_ERROR };
    }
    const res = this.charBook.commitPreviewCharacter({
      name: opts.name,
      aliases: opts.aliases || "",
      visual_traits: opts.visualTraits || "",
      current_outfit: opts.currentOutfit || "",
      speech_relations: opts.speechRelations || "",
      preview_id: opts.previewId || "",
      drama: targetDrama,
      avatar_source: opts.avatarSource || "still",
      verified: true,
      overwrite_text: Boolean(opts.overwriteText),
    });
    if (res.ok) this.refreshAfterCharacterChange();
    return res;
  }

  discardCharacterPreview(previewId: string): Record<string, unknown> {
    return this.charBook.discardPreview(previewId);
  }

  resolvePreviewFile(previewId: string): string | null {
    return this.charBook.resolvePreviewFile(previewId);
  }

  importCharacters(
    items: Array<Record<string, unknown>>,
    opts: { drama?: string; overwriteAvatar?: boolean } = {},
  ): Record<string, unknown> {
    const targetDrama = (opts.drama || "").trim() || this.currentDrama;
    if (!targetDrama) {
      return {
        ok: false,
        drama: "",
        imported: 0,
        created: 0,
        updated: 0,
        skipped: 0,
        errors: [],
        characters: [],
        error: NO_DRAMA_ERROR,
      };
    }
    const res = this.charBook.importCharacters(items, {
      drama: targetDrama,
      overwrite_avatar: Boolean(opts.overwriteAvatar),
    });
    if (res.ok && Number(res.imported || 0) > 0) {
      this.log(
        `🎭 批量导入《${targetDrama}》角色：新增 ${res.created ?? 0}，更新 ${res.updated ?? 0}，跳过 ${res.skipped ?? 0}`,
      );
      if (
        this.currentDrama &&
        normalizeMatchKey(this.currentDrama) === normalizeMatchKey(targetDrama)
      ) {
        this.refreshAfterCharacterChange();
      }
    }
    if (res.ok) {
      res.characters = this.listCharacters(targetDrama).characters;
    }
    return res;
  }

  getFrameAt(opts: {
    progress?: string;
    secondsAgo?: number;
    count?: number;
    drama?: string;
  } = {}): Record<string, unknown> {
    const targetDrama = (opts.drama || "").trim() || this.currentDrama;
    if (!targetDrama && !this.targetWin) {
      return { ok: false, error: "暂未检测到视频窗口，当前暂无可回看的历史关键帧缓存" };
    }
    return getLookbackFrames({
      progressQuery: opts.progress || "",
      secondsAgo: opts.secondsAgo ?? 0,
      count: opts.count ?? 4,
      dramaName: targetDrama,
      config: this.config,
      helperBin: this.helperBin,
    });
  }

  async selectWindow(windowId = 0, signal?: AbortSignal): Promise<Record<string, unknown>> {
    await this.helperDaemon.stopStream();
    if (signal?.aborted) {
      return { success: false, error: "已取消选择视频窗口" };
    }
    if (windowId <= 0) {
      const [win, switchEvt] = await this.windowTracker.resetToAutoAsync(signal);
      this.targetWin = win;
      if (switchEvt) {
        applyWindowSwitch({
          watcher: this,
          switchEvt,
          setActiveDrama: (d) => this.charBook.setActiveDrama(d),
          logFn: (m) => this.log(m),
        });
      }
      if (win) {
        return { success: true, selected: win, active_drama: this.currentDrama };
      }
      return { success: false, error: "暂未检测到正在打开的视频窗口" };
    }

    const wins = await listAvailableWindowsAsync(this.config, signal);
    const matched = wins.find((w) => w.window_id === windowId);
    if (!matched) {
      return { success: false, error: `未找到 ID=${windowId} 的窗口` };
    }
    const switchEvt = this.windowTracker.setManualWindow(matched);
    this.targetWin = matched;
    applyWindowSwitch({
      watcher: this,
      switchEvt,
      setActiveDrama: (d) => this.charBook.setActiveDrama(d),
      logFn: (m) => this.log(m),
    });
    return { success: true, selected: matched, active_drama: this.currentDrama };
  }

  setContentMode(mode = "auto"): Record<string, unknown> {
    const reqMode = (mode || "auto").trim().toLowerCase();
    if (reqMode !== "auto" && reqMode !== "drama" && reqMode !== "variety") {
      return { success: false, error: `不支持的模式: ${mode}，可选 auto / drama / variety` };
    }
    this.contentModeOverride = reqMode;
    this.contentMode = detectContentMode(this.episodeTitle, this.currentDrama, reqMode);
    return {
      success: true,
      content_mode_override: reqMode,
      content_mode: this.contentMode,
      active_drama: this.currentDrama,
    };
  }

  setSubtitleLang(lang = "auto"): Record<string, unknown> {
    const rawLang = (lang || "auto").trim().toLowerCase();
    if (!VALID_SUBTITLE_LANG_INPUTS.has(rawLang)) {
      return { success: false, error: `不支持的字幕语言模式: ${lang}，可选 auto / zh / all` };
    }
    const reqLang = normalizeSubtitleLang(rawLang);
    this.subtitleLangOverride = reqLang;
    this.subtitleLang = this.resolveSubtitleLang();
    this.log(`🌐 切换字幕语言过滤: override=${reqLang}, effective=${this.subtitleLang}`);
    return {
      success: true,
      subtitle_lang_override: reqLang,
      subtitle_lang: this.subtitleLang,
      bilingual_detected: this.bilingualDetected,
      active_drama: this.currentDrama,
    };
  }

  getHealth(): Record<string, unknown> {
    const hasWindow = Boolean(this.targetWin);
    const nowT = Date.now() / 1000;
    const unpulledSceneFrames = this.unpulledKeyframes.filter((kf) =>
      isSceneAnchorKeyframe(kf),
    ).length;
    const secondsSinceLastSub =
      this.lastSubTime > 0 ? Math.max(0, Math.round((nowT - this.lastSubTime) * 10) / 10) : null;
    const secondsSinceLastPull =
      this.lastPullTs > 0 ? Math.max(0, Math.round((nowT - this.lastPullTs) * 10) / 10) : null;
    const lastEventWasSceneCut = this.lastSceneCutTs > 0 && nowT - this.lastSceneCutTs <= 12.0;
    return {
      ok: true,
      adapter: this.adapter.name,
      cowatch: this.isActive(),
      active_drama: this.currentDrama,
      episode_title: this.episodeTitle,
      progress: this.latestProgress,
      is_paused: this.lastIsPaused,
      has_window: hasWindow,
      ...(hasWindow && this.targetWin?.owner ? { window_owner: this.targetWin.owner } : {}),
      ...(hasWindow && this.targetWin?.bundle_id ? { window_bundle_id: this.targetWin.bundle_id } : {}),
      content_mode: this.contentMode,
      content_mode_override: this.contentModeOverride,
      subtitle_lang: this.subtitleLang,
      subtitle_lang_override: this.subtitleLangOverride,
      bilingual_detected: this.bilingualDetected,
      subtitles_buffered: this.subtitles.length,
      keyframes_buffered: this.keyframes.length,
      unpulled_keyframes: this.unpulledKeyframes.length,
      unpulled_scene_frames: unpulledSceneFrames,
      seconds_since_last_sub: secondsSinceLastSub,
      seconds_since_last_pull: secondsSinceLastPull,
      last_event_was_scene_cut: lastEventWasSceneCut,
      grid_count:
        this.lastGridOuts.length > 0
          ? this.lastGridOuts.filter((p) => Boolean(p && existsSync(p))).length
          : this.lastGridOut && existsSync(this.lastGridOut)
            ? 1
            : 0,
      panels_count: this.lastGridPanels.length,
      audio_rewind_enabled: this.audioRewindEnabled,
      audio_rewind_supported: true,
    };
  }

  listDramas(): Record<string, unknown> {
    return {
      active_drama: this.currentDrama,
      dramas: this.charBook.listDramas(),
    };
  }

  listOpenWindows(): WindowInfo[] {
    return sortWindows(listAvailableWindows(this.config));
  }

  async listOpenWindowsAsync(signal?: AbortSignal): Promise<WindowInfo[]> {
    return sortWindows(await listAvailableWindowsAsync(this.config, signal));
  }

  resolveGridFile(index = 0): string | null {
    const idx = Number.isFinite(index) ? Math.max(0, Math.trunc(index)) : 0;
    if (idx === 0) {
      if (this.lastGridOuts.length > 0) {
        const p = this.lastGridOuts[0];
        return p && existsSync(p) ? p : null;
      }
      if (this.lastGridOut && existsSync(this.lastGridOut)) {
        return this.lastGridOut;
      }
      // 已生成过面板但拼图失败被清空时，不再回退读磁盘残留的旧 gridPath
      if (this.lastGridPanels.length > 0) {
        return null;
      }
      return existsSync(this.config.gridPath) ? this.config.gridPath : null;
    }
    // 严格校验当前面板数确实超过单图上限，防止单图轮/异步 IO 窗口/切剧后漏读旧图 2
    if (this.lastGridPanels.length <= GRID_MAX_PANELS_PER_IMAGE) {
      return null;
    }
    if (this.lastGridOuts.length > 0) {
      if (idx >= this.lastGridOuts.length) return null;
      const p = this.lastGridOuts[idx];
      return p && existsSync(p) ? p : null;
    }
    if (idx === 1 && existsSync(this.config.secondaryGridPath)) {
      return this.config.secondaryGridPath;
    }
    return null;
  }

  resolveAvatarFile(name: string, drama = ""): string | null {
    const targetDrama = drama.trim() || this.currentDrama;
    if (!targetDrama) return null;
    const rec = this.charBook.getCharacter(name, targetDrama);
    if (!rec) return null;
    const ap = rec.avatar_path || "";
    if (!ap || !existsSync(ap)) return null;
    const avatarsRoot = resolve(this.charBook.avatarsDir);
    const absAp = resolve(ap);
    if (!absAp.startsWith(avatarsRoot + sep)) return null;
    return absAp;
  }

  getUiState(drama = ""): Record<string, unknown> {
    const health = this.getHealth();
    const targetDrama = drama.trim() || this.currentDrama;
    const activeWin = this.targetWin
      ? { ...this.targetWin, selection_mode: this.windowTracker.selectionMode }
      : null;
    const subsSnap = this.subtitles.slice(-25).map((s) => ({ ...s }));
    const panelsSnap =
      this.lastGridPanels.length > 0
        ? [...this.lastGridPanels]
        : getGridKeyframes(this.keyframes, this.unpulledKeyframes, { maxPanels: GRID_MAX_TOTAL_PANELS });
    const gridFile =
      this.lastGridOut && existsSync(this.lastGridOut) ? this.lastGridOut : this.config.gridPath;

    let gridExists = Boolean(gridFile && existsSync(gridFile));
    let gridMtime = 0.0;
    if (gridExists) {
      try {
        gridMtime = statSync(gridFile).mtimeMs / 1000;
      } catch {
        gridExists = false;
      }
    }

    const timelineItems = [];
    for (const s of subsSnap) {
      const prog = shortProgressTag(s.progress || "", s.time || "");
      const kind = s.kind || "subtitle";
      const text =
        kind === "scene_text"
          ? s.scene_text || ""
          : kind === "scene_cut"
            ? s.cut_note || ""
            : kind === "visual_event"
              ? s.event || ""
              : s.subtitle || "";
      if (text) {
        timelineItems.push({
          progress: prog,
          kind,
          text,
          face_context: s.face_context || "",
        });
      }
    }

    const panels = panelsSnap.slice(0, 4).map((kf, idx) => ({
      panel: idx + 1,
      progress: shortProgressTag(kf.progress || "", kf.time || ""),
      reason: kf.reason || "",
      face_context: kf.face_context || "",
    }));

    const characters = (targetDrama ? this.charBook.listCharacters(targetDrama) : []).map((c) => {
      const ap = c.avatar_path || "";
      let hasAvatar = Boolean(ap && existsSync(ap));
      let avMtime = 0.0;
      if (hasAvatar) {
        try {
          avMtime = statSync(ap).mtimeMs / 1000;
        } catch {
          hasAvatar = false;
        }
      }
      return {
        name: c.name || "",
        drama: c.drama || targetDrama,
        aliases: c.aliases || "",
        visual_traits: c.visual_traits || "",
        current_outfit: c.current_outfit || "",
        speech_relations: c.speech_relations || "",
        has_avatar: hasAvatar,
        avatar_mtime: avMtime,
        updated_at: c.updated_at || "",
      };
    });

    let allDramas = this.charBook.listDramas();
    const activeDramaStr = String(health.active_drama || "");
    if (activeDramaStr && !allDramas.includes(activeDramaStr)) {
      allDramas = [activeDramaStr, ...allDramas];
    }

    return {
      health,
      active_window: activeWin,
      grid_exists: gridExists,
      grid_mtime: gridMtime,
      panels,
      recent_timeline: timelineItems,
      selected_drama: targetDrama,
      dramas: allDramas,
      characters,
    };
  }

  private sleepInterruptible(ms: number): Promise<void> {
    if (!this.running || ms <= 0) return Promise.resolve();
    const ac = this.loopAbort;
    if (!ac || ac.signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (timer !== null) clearTimeout(timer);
        ac.signal.removeEventListener("abort", done);
        resolve();
      };
      timer = setTimeout(done, ms);
      timer.unref?.();
      ac.signal.addEventListener("abort", done, { once: true });
    });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loopAbort = new AbortController();
    this.loopPromise = this.captureLoop().catch((err) => {
      this.log(`⚠️ 采集循环异常退出: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.loopAbort?.abort();
    this.subTrackManager.dispose();
    await this.helperDaemon.close().catch(() => {});
    if (this.loopPromise) {
      await Promise.race([this.loopPromise, Bun.sleep(600)]).catch(() => {});
      this.loopPromise = null;
    }
    this.loopAbort = null;
    await this.drainIo();
  }

  enqueueIo(fn: () => void | Promise<void>): void {
    this.ioQueue = this.ioQueue
      .then(() => fn())
      .catch((err) => {
        this.log(`⚠️ 后台磁盘任务异常: ${err instanceof Error ? err.message : String(err)}`);
      });
  }

  async drainIo(): Promise<void> {
    await this.ioQueue;
  }

  scheduleBgPersistKf(opts: {
    kfPath: string;
    kfObj: KeyframeRecord;
    gridKfs: KeyframeRecord[];
    protectedPaths: Set<string>;
    subsSnap: SubtitleRecord[];
    epTitle: string;
    progress: string;
    isPaused: boolean;
    curDrama: string;
    effMode: string;
    epoch: number;
    pubSeq: number;
    nowT: number;
    lastGrid: string;
    lastGrids: string[];
    hasWindow: boolean;
    replacedFramePath?: string;
  }): void {
    this.enqueueIo(() => {
      if (!this.running || this.contextEpoch !== opts.epoch) return;
      downscaleKeyframeInplace(opts.kfPath, this.config, this.helperBin);
      if (!this.running || this.contextEpoch !== opts.epoch) return;
      if (opts.replacedFramePath) {
        removeFrameFromIndex(opts.replacedFramePath, opts.curDrama, this.config);
        if (!opts.protectedPaths.has(opts.replacedFramePath) && existsSync(opts.replacedFramePath)) {
          try {
            unlinkSync(opts.replacedFramePath);
          } catch {
            // ignore
          }
        }
      }
      const stillLatestPub = this.publishSeq === opts.pubSeq;
      if (!stillLatestPub) {
        appendFrameIndex(opts.kfObj, opts.curDrama, this.config);
        cleanupOldFiles(
          this.config.framesDir,
          ["kf_", "mcp_kf_"],
          MAX_KEYFRAMES_ON_DISK,
          opts.protectedPaths,
        );
        return;
      }
      const gridOuts = persistKeyframeAndGrids({
        kfObj: opts.kfObj,
        gridKfs: opts.gridKfs,
        protectedPaths: opts.protectedPaths,
        dramaName: opts.curDrama,
        charBook: this.charBook,
        config: this.config,
        helperBin: this.helperBin,
      });
      const finalGrids =
        gridOuts.length > 0 ? gridOuts : opts.gridKfs.length > 0 ? [] : opts.lastGrids;
      if (this.contextEpoch === opts.epoch) {
        if (gridOuts.length > 0) {
          this.lastGridOuts = gridOuts;
          this.lastGridOut = gridOuts[0]!;
        } else if (opts.gridKfs.length > 0) {
          this.lastGridOuts = [];
          this.lastGridOut = "";
        }
      }
      if (this.contextEpoch !== opts.epoch || this.publishSeq !== opts.pubSeq) return;
      const pack = this.publishPack({
        episodeTitle: opts.epTitle,
        progress: opts.progress,
        subtitles: opts.subsSnap,
        keyframes: opts.gridKfs,
        gridPath: opts.gridKfs.length > 0 ? finalGrids[0] || "" : "",
        gridPaths: opts.gridKfs.length > 0 ? finalGrids : [],
        isPaused: opts.isPaused,
        dramaName: opts.curDrama,
        preselected: true,
        contentMode: opts.effMode,
        hasWindow: opts.hasWindow,
      });
      if (this.contextEpoch === opts.epoch && this.publishSeq === opts.pubSeq) {
        this.lastPackTime = opts.nowT;
        if (opts.gridKfs.length > 0) {
          this.deliveryTracker.recordPublishedPack(pack, opts.gridKfs, opts.nowT);
        }
      }
    });
  }

  scheduleBgPublish(opts: {
    forceGrid: boolean;
    needPack: boolean;
    gridKfs: KeyframeRecord[];
    subsSnap: SubtitleRecord[];
    epTitle: string;
    progress: string;
    isPaused: boolean;
    curDrama: string;
    effMode: string;
    epoch: number;
    pubSeq: number;
    nowT: number;
    lastGrid: string;
    lastGrids?: string[];
    hasWindow: boolean;
  }): void {
    this.enqueueIo(() => {
      if (!this.running || this.contextEpoch !== opts.epoch || this.publishSeq !== opts.pubSeq) return;
      let finalGrids =
        opts.lastGrids && opts.lastGrids.length > 0
          ? [...opts.lastGrids]
          : opts.lastGrid
            ? [opts.lastGrid]
            : [];
      if (opts.forceGrid && opts.gridKfs.length > 0) {
        const gridOuts = buildDynamicGrids(opts.gridKfs, {
          dramaName: opts.curDrama,
          charBook: this.charBook,
          preselected: true,
          config: this.config,
          helperBin: this.helperBin,
        });
        if (gridOuts.length > 0) {
          finalGrids = gridOuts;
          if (this.contextEpoch === opts.epoch) {
            this.lastGridOuts = gridOuts;
            this.lastGridOut = gridOuts[0]!;
          }
        } else if (this.contextEpoch === opts.epoch) {
          this.lastGridOuts = [];
          this.lastGridOut = "";
          finalGrids = [];
        }
      }
      if (opts.needPack) {
        if (this.contextEpoch !== opts.epoch || this.publishSeq !== opts.pubSeq) return;
        const pack = this.publishPack({
          episodeTitle: opts.epTitle,
          progress: opts.progress,
          subtitles: opts.subsSnap,
          keyframes: opts.gridKfs,
          gridPath: opts.gridKfs.length > 0 ? finalGrids[0] || "" : "",
          gridPaths: opts.gridKfs.length > 0 ? finalGrids : [],
          isPaused: opts.isPaused,
          dramaName: opts.curDrama,
          preselected: true,
          contentMode: opts.effMode,
          hasWindow: opts.hasWindow,
        });
        if (this.contextEpoch === opts.epoch && this.publishSeq === opts.pubSeq) {
          this.lastPackTime = opts.nowT;
          if (opts.gridKfs.length > 0) {
            this.deliveryTracker.recordPublishedPack(pack, opts.gridKfs, opts.nowT);
          }
        }
      }
    });
  }

  private async captureViaOneshot(opts: {
    wid: number | null | undefined;
    keyframesSnap: KeyframeRecord[];
    unpulledSnap: KeyframeRecord[];
    compareRefPath: string | null;
    dramaName: string;
    modeForHelper: string;
    subtitleLangForHelper: string;
  }): Promise<Record<string, unknown> | null> {
    const cmd: string[] = [this.helperBin];
    if (opts.wid) {
      cmd.push("--window-id", String(opts.wid));
    }
    const refs = buildHelperDaemonRefs({
      keyframesList: opts.keyframesSnap,
      lastKfPath: opts.compareRefPath,
      dramaName: opts.dramaName,
      charBook: this.charBook,
      unpulledKeyframes: opts.unpulledSnap,
      contentMode: opts.modeForHelper,
    });
    if (refs.compare_with) {
      cmd.push("--compare-with", refs.compare_with);
    }
    for (const r of refs.window_refs) {
      cmd.push("--window-ref", r.label, r.path);
    }
    for (const c of refs.cast_refs) {
      cmd.push("--cast-ref", c.name, c.path);
    }
    if (opts.modeForHelper === "variety" || opts.modeForHelper === "drama") {
      cmd.push("--mode", opts.modeForHelper);
    }
    const subLang = normalizeSubtitleLang(opts.subtitleLangForHelper);
    if (subLang === "zh" || subLang === "all") {
      cmd.push("--subtitle-lang", subLang);
    }
    cmd.push(this.latestShotPath);

    try {
      const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
      let timer: ReturnType<typeof setTimeout> | null = null;
      const outPromise = new Response(proc.stdout).text();
      const timeoutPromise = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          try {
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
          resolve(null);
        }, 5000);
      });
      const out = await Promise.race([outPromise, timeoutPromise]);
      if (timer) clearTimeout(timer);
      if (out && out.trim()) {
        return JSON.parse(out.trim()) as Record<string, unknown>;
      }
    } catch {
      // ignore oneshot failures
    }
    return null;
  }

  private async captureLoop(): Promise<void> {
    let tick = 0;
    let wasInactive = false;

    while (this.running) {
      if (!this.isActive()) {
        if (!wasInactive) {
          this.log("⏸️ 伴看处于暂停/休眠状态，暂停屏幕采集");
          await this.helperDaemon.stopStream();
          wasInactive = true;
        }
        await this.sleepInterruptible(1000);
        continue;
      }
      if (wasInactive) {
        this.log("▶️ 伴看已恢复，继续屏幕采集");
        wasInactive = false;
        this.lastFullCaptureTs = 0.0;
        this.windowTracker.forceRefreshNext();
      }

      if (this.yieldWhenFn && this.yieldWhenFn()) {
        if (!wasInactive) {
          await this.helperDaemon.stopStream();
        }
        wasInactive = true;
        await this.sleepInterruptible(2000);
        continue;
      }

      const t0 = Date.now() / 1000;
      tick += 1;
      if (tick % 120 === 1) {
        rotateLogIfNeeded(undefined, undefined, this.config);
      }

      let sleepTarget = FAST_SUB_INTERVAL;
      try {
        const [activeWin, switchEvt] = this.windowTracker.ensureWindowAsync(t0);
        this.targetWin = activeWin;
        if (switchEvt) {
          this.lastFullCaptureTs = 0.0;
          this.captureErrorStreak = 0;
          applyWindowSwitch({
            watcher: this,
            switchEvt,
            setActiveDrama: (d) => this.charBook.setActiveDrama(d),
            logFn: (m) => this.log(m),
          });
        }
        if (!activeWin) {
          await this.helperDaemon.stopStream();
          if (!this.windowTracker.waitingLogged) {
            this.log("⏳ 暂未检测到视频窗口，等待播放器或视频页面打开...");
            this.windowTracker.waitingLogged = true;
          }
          await this.sleepInterruptible(1000);
          continue;
        }

        const wid = activeWin.window_id;
        const kfsSnap = [...this.keyframes];
        const unpulledSnap = [...this.unpulledKeyframes];
        const winRefMap = resolveWindowRefMap(kfsSnap, unpulledSnap);
        const modeForHelper = this.resolveContentMode(this.episodeTitle, this.currentDrama);
        this.contentMode = modeForHelper;
        const subLangForHelper = this.resolveSubtitleLang();
        this.subtitleLang = subLangForHelper;
        const compareRefSnap = this.compareRefPath;
        const dramaForHelper = this.currentDrama;
        const isPausedPrev = this.lastIsPaused;
        const lastSubSnap = this.lastSubtitle;

        const useDaemon = Boolean(wid) && t0 >= this.daemonFailUntil;
        const needFull =
          isPausedPrev ||
          this.lastFullCaptureTs <= 0.0 ||
          t0 - this.lastFullCaptureTs >= FULL_ANALYSIS_INTERVAL;
        const fastSub = useDaemon && !needFull;

        let data: Record<string, unknown> | null = null;
        if (useDaemon) {
          const daemonRefs = buildHelperDaemonRefs({
            keyframesList: kfsSnap,
            lastKfPath: compareRefSnap,
            dramaName: dramaForHelper,
            charBook: this.charBook,
            unpulledKeyframes: unpulledSnap,
            contentMode: modeForHelper,
          });
          const payload: Record<string, unknown> = {
            cmd: "capture",
            window_id: Math.trunc(wid),
            mode: modeForHelper,
            subtitle_lang: subLangForHelper,
            fast_sub: fastSub,
            last_subtitle: lastSubSnap,
            window_refs: daemonRefs.window_refs,
            cast_refs: daemonRefs.cast_refs,
            out_path: this.latestShotPath,
            audio_enabled: this.audioRewindEnabled,
          };
          if (daemonRefs.compare_with) {
            payload.compare_with = daemonRefs.compare_with;
          }
          data = await this.helperDaemon.request(payload, 5.0);
          if (!this.running) break;
          if (data === null) {
            this.daemonFailStreak += 1;
            if (this.daemonFailStreak >= 2) {
              this.daemonFailUntil = Date.now() / 1000 + 10.0;
              this.log("⚠️ 常驻抓帧守护进程异常，暂退回单帧抓取模式（10 秒后自动恢复）");
            }
            data = await this.captureViaOneshot({
              wid,
              keyframesSnap: kfsSnap,
              unpulledSnap,
              compareRefPath: compareRefSnap,
              dramaName: dramaForHelper,
              modeForHelper,
              subtitleLangForHelper: subLangForHelper,
            });
          } else {
            this.daemonFailStreak = 0;
          }
        } else {
          data = await this.captureViaOneshot({
            wid,
            keyframesSnap: kfsSnap,
            unpulledSnap,
            compareRefPath: compareRefSnap,
            dramaName: dramaForHelper,
            modeForHelper,
            subtitleLangForHelper: subLangForHelper,
          });
        }

        if (!this.running) break;

        if (data) {
          if (Array.isArray(data.sck_notices)) {
            for (const item of data.sck_notices) {
              if (typeof item === "string" && item.trim()) {
                this.log(item.trim());
              }
            }
          }
          if (data.fast_noop) {
            this.captureErrorStreak = 0;
            if (data.on_screen === true) {
              this.windowTracker.noteCaptureAlive(wid);
            }
            if (data.ipc_playback !== undefined) {
              const fastPaused = Boolean(data.is_paused);
              const fastProgRaw =
                typeof data.playback_progress === "string" ? data.playback_progress : "";
              const fastProg = fastProgRaw
                ? this.tracker.update(fastProgRaw, fastPaused)
                : this.latestProgress;
              if (fastProg) {
                this.latestProgress = fastProg;
              }
              const authSub = this.subTrackManager.poll(data.ipc_playback, {
                isPaused: fastPaused,
              });
              if (authSub.authoritative && authSub.cues.length > 0) {
                const nowStr = formatHms();
                const nowT = Date.now() / 1000;
                let appended = false;
                for (const cue of authSub.cues) {
                  if (cue.dedupeWithLast && cue.text === this.lastSubtitle) continue;
                  this.subtitles.push({
                    time: nowStr,
                    wall_ts: nowT,
                    progress: cue.progress || fastProg,
                    kind: "subtitle",
                    subtitle: cue.text,
                    ocr_conf: 1.0,
                    authoritative: true,
                    _seen_count: 1,
                    _last_seen_ts: nowT,
                    _variant_counts: { [cue.text]: 1 },
                  });
                  this.lastSubtitle = cue.text;
                  this.lastSubTime = nowT;
                  appended = true;
                  this.log(`💬 字幕轨补录: 「${cue.text}」 (进度 ${cue.progress || fastProg || "--"})`);
                }
                if (this.subtitles.length > 100) {
                  this.subtitles.splice(0, this.subtitles.length - 100);
                }
                if (appended) {
                  this.publishSeq += 1;
                  const pubSeq = this.publishSeq;
                  const epoch = this.contextEpoch;
                  const hasWinSnap = Boolean(this.targetWin);
                  const subsSnap = this.subtitles.map((s) => ({ ...s }));
                  const gridKfsSnap = this.gridAlreadyDelivered
                    ? []
                    : this.lastGridPanels.length > 0
                      ? [...this.lastGridPanels]
                      : getGridKeyframes(this.keyframes, this.unpulledKeyframes, {
                          maxPanels: GRID_MAX_TOTAL_PANELS,
                          excludePaths: this.deliveryTracker.deliveredPathsSet(),
                        });
                  const lastGridSnap = this.gridAlreadyDelivered ? "" : this.lastGridOut;
                  const lastGridsSnap = this.gridAlreadyDelivered ? [] : [...this.lastGridOuts];
                  this.lastPackTime = nowT;
                  this.scheduleBgPublish({
                    forceGrid: false,
                    needPack: true,
                    gridKfs: [...gridKfsSnap],
                    subsSnap,
                    epTitle: this.episodeTitle,
                    progress: this.latestProgress,
                    isPaused: fastPaused,
                    curDrama: this.currentDrama,
                    effMode: this.contentMode,
                    epoch,
                    pubSeq,
                    nowT,
                    lastGrid: lastGridSnap,
                    lastGrids: lastGridsSnap,
                    hasWindow: hasWinSnap,
                  });
                }
              }
            }
            sleepTarget = data.capture_source === "sck_stream" ? FAST_SUB_INTERVAL : 0.55;
          } else if (typeof data.error === "string" && data.error) {
            const errMsg = data.error;
            this.lastFullCaptureTs = 0.0;
            const windowMissing = errMsg.includes("未找到 ID 为");
            this.captureErrorStreak += 1;
            if (windowMissing || this.captureErrorStreak >= 3) {
              this.captureErrorStreak = 0;
              this.loggedSckActive = false;
              this.windowTracker.markWindowFailed(wid);
              this.targetWin = null;
              this.log(`⚠️ ${errMsg}，将自动重探测视频窗口`);
            } else {
              if (this.captureErrorStreak === 1) {
                this.log(`⚠️ 窗口瞬时抓帧失败，重试中: ${errMsg}`);
              }
              sleepTarget = 0.45;
            }
          } else {
            this.captureErrorStreak = 0;
            const capSrc = String(data.capture_source || "oneshot");
            if (capSrc === "sck_stream" && !this.loggedSckActive) {
              this.loggedSckActive = true;
              this.log("⚡ 已启用 ScreenCaptureKit 常驻流 + 双速字幕采样（字幕 0.35s / 画面 1.0s）");
            } else if (capSrc !== "sck_stream" && this.loggedSckActive) {
              this.loggedSckActive = false;
            }
            this.lastFullCaptureTs = t0;
            if (data.on_screen !== false) {
              this.windowTracker.noteCaptureAlive(wid);
            }
            const nowStr = formatHms();
            const rawEpTitle =
              String(data.episode_title || "") ||
              String(data.window_title || "") ||
              activeWin.owner ||
              "";
            const epTitle = cleanEpisodeTitle(rawEpTitle) || rawEpTitle;
            const rawDetectedDrama = resolveDetectedDrama(
              data as { drama_name?: string | null },
              epTitle,
            );
            const detectedDrama = this.resolveCanonicalDrama(rawDetectedDrama);
            const titleFromOcr = Boolean(data.title_from_ocr);
            const isPaused = Boolean(data.is_paused);
            const diff = typeof data.visual_diff === "number" ? data.visual_diff : null;
            const staticThresh = resolveVisualDiffThresholds(data.fp_revision).staticFrame;
            const isStatic = diff !== null && diff < staticThresh;
            const nowT = Date.now() / 1000;

            const cursorSynced = this.deliveryTracker.syncCursor(
              this.unpulledKeyframes,
              this.subtitles,
            );
            let forceRebuildGrid = false;
            if (cursorSynced) {
              if (this.unpulledKeyframes.length === 0) {
                this.gridAlreadyDelivered = true;
              } else {
                forceRebuildGrid = true;
              }
            }

            if (this.dramaGuard.shouldSwitch(this.currentDrama, detectedDrama, titleFromOcr)) {
              this.resetContext(detectedDrama);
              forceRebuildGrid = false;
            }

            const metaMode = String(data.metadata_content_mode || "").trim().toLowerCase();
            if (metaMode === "drama" || metaMode === "variety") {
              this.metadataContentMode = metaMode;
            }
            const progress = this.tracker.update(
              String(data.playback_progress || ""),
              isPaused || isStatic,
            );
            this.episodeTitle = epTitle;
            this.latestProgress = progress;
            const effectiveMode = this.resolveContentMode(epTitle, this.currentDrama);
            this.contentMode = effectiveMode;
            const authSub = this.subTrackManager.poll(data.ipc_playback, { isPaused });
            let hadIntermediateAuthCue = false;
            let stepData: Record<string, unknown> = data;
            if (authSub.authoritative) {
              // 权威字幕生效时：中间跨过的短台词先按精准时间戳补录，最新一句交由 evaluateCaptureStep 正常触发关键帧
              if (authSub.cues.length > 1) {
                for (const cue of authSub.cues.slice(0, -1)) {
                  if (cue.dedupeWithLast && cue.text === this.lastSubtitle) continue;
                  this.subtitles.push({
                    time: nowStr,
                    wall_ts: nowT,
                    progress: cue.progress || progress,
                    kind: "subtitle",
                    subtitle: cue.text,
                    ocr_conf: 1.0,
                    authoritative: true,
                    _seen_count: 1,
                    _last_seen_ts: nowT,
                    _variant_counts: { [cue.text]: 1 },
                  });
                  this.lastSubtitle = cue.text;
                  this.lastSubTime = nowT;
                  hadIntermediateAuthCue = true;
                  this.log(`💬 字幕轨补录: 「${cue.text}」 (进度 ${cue.progress || progress || "--"})`);
                }
              }
              const latestCue = authSub.cues.length > 0 ? authSub.cues[authSub.cues.length - 1]! : null;
              stepData = {
                ...data,
                subtitles: latestCue ? [latestCue.text] : [],
                authoritative_subtitle: true,
                authoritative_dedupe: Boolean(latestCue?.dedupeWithLast),
                authoritative_progress: latestCue?.progress || "",
              };
            } else {
              const rawSubs = Array.isArray(data.subtitles) ? (data.subtitles as string[]) : [];
              if (Boolean(data.bilingual_detected) || detectBilingualSubtitles(rawSubs)) {
                if (!this.bilingualDetected) {
                  this.bilingualDetected = true;
                  if (normalizeSubtitleLang(this.subtitleLangOverride) === "auto") {
                    this.log("🌐 检测到双语字幕，当前剧集自动启用仅识别中文");
                  }
                }
              }
            }
            const effectiveSubLang = this.resolveSubtitleLang();
            this.subtitleLang = effectiveSubLang;

            const knownSpeakers: string[] = [];
            if (effectiveMode === "variety") {
              for (const chRec of this.charBook.listCharacters(this.currentDrama)) {
                const cname = (chRec.name || "").trim();
                if (cname) knownSpeakers.push(cname);
                for (const al of String(chRec.aliases || "").split(/[,，、/\s]+/)) {
                  if (al.trim()) knownSpeakers.push(al.trim());
                }
              }
            }

            const step = evaluateCaptureStep({
              data: stepData,
              nowStr,
              nowT,
              progress,
              epTitle,
              isPaused,
              lastSubtitle: this.lastSubtitle,
              lastSceneText: this.lastSceneText,
              lastKfTime: this.lastKfTime,
              lastKfFaceCtx: this.lastKfFaceCtx,
              lastKfIsEmptyTransition: this.lastKfIsEmptyTransition,
              subtitlesBuf: this.subtitles,
              windowRefMap: winRefMap,
              contentMode: effectiveMode,
              subtitleLang: effectiveSubLang,
              lastSubTime: this.lastSubTime,
              speakerTracker: this.speakerTracker,
              knownSpeakers,
            });
            if (this.subtitles.length > 100) {
              this.subtitles.splice(0, this.subtitles.length - 100);
            }
            this.lastSubtitle = step.last_subtitle;
            this.lastSceneText = step.last_scene_text;
            this.lastSubTime = step.last_sub_time;
            if (
              (step.is_scene_change && !step.is_window_revisit) ||
              step.trigger_kind === "scene_cut" ||
              step.trigger_kind === "sub_cut"
            ) {
              this.lastSceneCutTs = nowT;
            }
            if (step.should_update_compare_ref && step.matched_win_path) {
              this.compareRefPath = step.matched_win_path;
            }
            const triggerReason = step.trigger_reason;
            const subs = step.subs;
            const sceneTxt = step.scene_txt;
            const faceCtx = step.face_ctx;
            const epoch = this.contextEpoch;
            const curDrama = this.currentDrama;
            const pauseChanged = isPaused !== this.lastIsPaused;
            this.lastIsPaused = isPaused;
            const hasAnyEvent = Boolean(
              triggerReason ||
                forceRebuildGrid ||
                hadIntermediateAuthCue ||
                step.has_new_sub ||
                step.sub_updated ||
                step.has_new_scene_text ||
                step.has_cut_event,
            );
            const heartbeatDue = !isPaused && !isStatic && nowT - this.lastPackTime >= 5.0;
            const needPack = Boolean(hasAnyEvent || pauseChanged || heartbeatDue);

            if (triggerReason && data.frame_write_ok !== false && existsSync(this.latestShotPath)) {
              const kfPath = reserveKeyframeCopy(
                this.latestShotPath,
                this.framePrefix,
                step.trigger_kind,
                nowT,
                this.config,
              );
              const kfObj = buildKeyframeRecord({
                step,
                kfPath,
                nowStr,
                nowT,
                progress,
              });
              if (this.contextEpoch !== epoch) {
                try {
                  if (existsSync(kfPath)) unlinkSync(kfPath);
                } catch {
                  // ignore
                }
              } else {
                this.publishSeq += 1;
                const pubSeq = this.publishSeq;
                const hasWinSnap = Boolean(this.targetWin);
                this.lastKfTime = nowT;
                this.lastKfFaceCtx = faceCtx;
                this.lastKfIsEmptyTransition = Boolean(
                  step.trigger_kind === "scene_cut" && !faceCtx && !subs && !sceneTxt,
                );
                this.lastKfPath = kfPath;
                this.compareRefPath = kfPath;
                let replacedFramePath = "";
                if (step.replace_last_keyframe && this.unpulledKeyframes.length > 0) {
                  const replaced = this.unpulledKeyframes.pop();
                  replacedFramePath = replaced?.path || "";
                  if (
                    replaced?.path &&
                    this.keyframes.length > 0 &&
                    this.keyframes[this.keyframes.length - 1]?.path === replaced.path
                  ) {
                    this.keyframes.pop();
                  }
                }
                pushBounded(this.keyframes, kfObj, MAX_KEYFRAMES_ON_DISK);
                pushBounded(this.unpulledKeyframes, kfObj, MAX_KEYFRAMES_ON_DISK);
                const gridKfsSnap = getGridKeyframes(this.keyframes, this.unpulledKeyframes, {
                  maxPanels: GRID_MAX_TOTAL_PANELS,
                  excludePaths: this.deliveryTracker.deliveredPathsSet(),
                });
                this.lastGridPanels = [...gridKfsSnap];
                this.gridAlreadyDelivered = false;
                const subsSnap = this.subtitles.map((s) => ({ ...s }));
                this.lastPackTime = nowT;
                const protectedPaths = new Set<string>([
                  ...this.keyframes.map((k) => k.path || ""),
                  ...this.lastGridPanels.map((k) => k.path || ""),
                  ...this.deliveryTracker.protectedPaths(),
                ]);
                const faceLog = faceCtx ? ` [${faceCtx}]` : "";
                this.log(`📸 [${triggerReason}]${faceLog} (进度 ${progress || "--"}) -> 已更新分镜 (${gridKfsSnap.length} 格)`);
                this.scheduleBgPersistKf({
                  kfPath,
                  kfObj,
                  gridKfs: [...gridKfsSnap],
                  protectedPaths,
                  subsSnap,
                  epTitle,
                  progress,
                  isPaused,
                  curDrama,
                  effMode: effectiveMode,
                  epoch,
                  pubSeq,
                  nowT,
                  lastGrid: this.lastGridOut,
                  lastGrids: [...this.lastGridOuts],
                  hasWindow: hasWinSnap,
                  ...(replacedFramePath ? { replacedFramePath } : {}),
                });
              }
            } else {
              if (step.has_new_sub || step.has_new_scene_text) {
                const revisitInfo = step.is_window_revisit
                  ? ` (↩️ 切回 ${step.matched_win_label} 机位)`
                  : "";
                this.log(`💬 新内容: 「${subs || sceneTxt}」${revisitInfo} (进度 ${progress || "--"})`);
              }

              let gridKfsSnap: KeyframeRecord[] = [];
              if (needPack) {
                if (forceRebuildGrid) {
                  gridKfsSnap = getGridKeyframes(this.keyframes, this.unpulledKeyframes, {
                    maxPanels: GRID_MAX_TOTAL_PANELS,
                    excludePaths: this.deliveryTracker.deliveredPathsSet(),
                  });
                  this.lastGridPanels = [...gridKfsSnap];
                  this.gridAlreadyDelivered = false;
                } else if (this.gridAlreadyDelivered) {
                  gridKfsSnap = [];
                } else {
                  gridKfsSnap =
                    this.lastGridPanels.length > 0
                      ? [...this.lastGridPanels]
                      : getGridKeyframes(this.keyframes, this.unpulledKeyframes, {
                          maxPanels: GRID_MAX_TOTAL_PANELS,
                          excludePaths: this.deliveryTracker.deliveredPathsSet(),
                        });
                }
              }
              const lastGridSnap =
                !forceRebuildGrid && this.gridAlreadyDelivered ? "" : this.lastGridOut;
              const lastGridsSnap =
                !forceRebuildGrid && this.gridAlreadyDelivered ? [] : [...this.lastGridOuts];

              if ((forceRebuildGrid && gridKfsSnap.length > 0) || needPack) {
                if (this.contextEpoch === epoch) {
                  this.publishSeq += 1;
                  const pubSeq = this.publishSeq;
                  const hasWinSnap = Boolean(this.targetWin);
                  const subsSnap = this.subtitles.map((s) => ({ ...s }));
                  if (needPack) this.lastPackTime = nowT;
                  this.scheduleBgPublish({
                    forceGrid: forceRebuildGrid,
                    needPack,
                    gridKfs: [...gridKfsSnap],
                    subsSnap,
                    epTitle,
                    progress,
                    isPaused,
                    curDrama,
                    effMode: effectiveMode,
                    epoch,
                    pubSeq,
                    nowT,
                    lastGrid: lastGridSnap,
                    lastGrids: lastGridsSnap,
                    hasWindow: hasWinSnap,
                  });
                }
              }
            }

            if (isPaused) {
              sleepTarget = PAUSED_POLL_INTERVAL;
            } else if (capSrc === "sck_stream") {
              sleepTarget = FAST_SUB_INTERVAL;
            } else {
              sleepTarget = 0.55;
            }
          }
        }
      } catch (err) {
        this.log(`⚠️ 采样循环异常: ${err instanceof Error ? err.message : String(err)}`);
      }

      const elapsed = Date.now() / 1000 - t0;
      const waitMs = Math.max(30, Math.round((sleepTarget - elapsed) * 1000));
      await this.sleepInterruptible(waitMs);
    }
  }
}
