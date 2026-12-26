/** Keyframe persistence, ring-buffer index, 2x2 storyboard grid builder, and time-based lookback. */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  truncateSync,
  unlinkSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { CharacterBook, selectKeyframesForGrid } from "./character_book.js";
import {
  CoWatchConfig,
  MAX_GRIDS_ON_DISK,
  MAX_KEYFRAMES_ON_DISK,
  MAX_LOG_BYTES,
  getConfig,
} from "./config.js";
import { ensureCompiled, resolveHelperBin } from "./helper_client.js";
import { parseHmsToSec, shortProgressTag } from "./text_utils.js";
import type { CaptureStepResult, KeyframeRecord } from "./timeline.js";
import { atomicWriteJson } from "./windows.js";

const gridCache: { sig: string | null; snapPath: string } = { sig: null, snapPath: "" };

function nowYmdHms(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function nowCompactYmdHms(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function nowCompactHms(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function safeInt(val: unknown, fallback = 0): number {
  if (val == null || val === "") return fallback;
  const n = Math.trunc(Number(val));
  return Number.isFinite(n) ? n : fallback;
}

export function cleanupOldFiles(
  directory: string,
  prefixes: string[],
  keepCount: number,
  protectedPaths?: Set<string> | null,
): number {
  if (!existsSync(directory)) return 0;
  const protectedAbs = new Set<string>();
  for (const p of protectedPaths || []) {
    if (p) protectedAbs.add(resolve(p));
  }
  const entries: Array<{ mtime: number; name: string; absPath: string }> = [];
  try {
    for (const name of readdirSync(directory)) {
      if (!name.endsWith(".jpg")) continue;
      if (prefixes.length > 0 && !prefixes.some((p) => name.startsWith(p))) continue;
      const absPath = resolve(join(directory, name));
      try {
        const st = statSync(absPath);
        if (!st.isFile()) continue;
        entries.push({ mtime: st.mtimeMs, name, absPath });
      } catch {
        // ignore
      }
    }
  } catch {
    return 0;
  }

  entries.sort((a, b) => (b.mtime - a.mtime) || b.name.localeCompare(a.name));
  let removed = 0;
  for (let idx = 0; idx < entries.length; idx++) {
    if (idx < keepCount || protectedAbs.has(entries[idx].absPath)) continue;
    try {
      unlinkSync(entries[idx].absPath);
      removed += 1;
    } catch {
      // ignore
    }
  }
  return removed;
}

export function rotateLogIfNeeded(
  logPath?: string | null,
  maxBytes = MAX_LOG_BYTES,
  config?: CoWatchConfig | null,
): void {
  const target = logPath || (config ?? getConfig()).logPath;
  try {
    if (!existsSync(target) || statSync(target).size < maxBytes) return;
    copyFileSync(target, `${target}.1`);
    truncateSync(target, 0);
  } catch {
    // ignore
  }
}

export function getGridKeyframes(
  allKeyframes: KeyframeRecord[] | null | undefined,
  unpulledKeyframes?: KeyframeRecord[] | null,
  opts: {
    maxPanels?: number;
    excludePaths?: Set<string> | null;
    padWindowSec?: number;
  } = {},
): KeyframeRecord[] {
  const maxPanels = opts.maxPanels ?? 4;
  const padWindowSec = opts.padWindowSec ?? 60.0;
  const allList = [...(allKeyframes || [])];
  if (unpulledKeyframes == null) {
    return selectKeyframesForGrid(allList, maxPanels);
  }

  const excluded = new Set(opts.excludePaths || []);
  const dedupUnpulled: KeyframeRecord[] = [];
  const seenPaths = new Set<string>();
  for (const kf of unpulledKeyframes) {
    const p = kf.path || "";
    if (!p || seenPaths.has(p)) continue;
    seenPaths.add(p);
    dedupUnpulled.push(kf);
  }

  if (dedupUnpulled.length === 0) {
    const unseen = allList.filter((kf) => kf.path && !excluded.has(kf.path));
    return (unseen.length > 0 ? unseen : allList).slice(-maxPanels);
  }
  if (dedupUnpulled.length >= maxPanels) {
    return selectKeyframesForGrid(dedupUnpulled, maxPanels);
  }

  const needPad = maxPanels - dedupUnpulled.length;
  const firstNewTs = Number(dedupUnpulled[0].wall_ts || 0.0);
  const padCandidates: KeyframeRecord[] = [];
  for (const kf of allList) {
    const p = kf.path || "";
    if (!p || seenPaths.has(p) || excluded.has(p)) continue;
    const kfTs = Number(kf.wall_ts || 0.0);
    if (firstNewTs > 0 && kfTs > 0 && padWindowSec > 0 && firstNewTs - kfTs > padWindowSec) {
      continue;
    }
    padCandidates.push(kf);
  }
  return [...padCandidates.slice(-needPad), ...dedupUnpulled];
}

export function resolveWindowRefMap(
  keyframesList: KeyframeRecord[],
  unpulledKeyframes?: KeyframeRecord[] | null,
): Record<string, string> {
  const selectedPanels = getGridKeyframes(keyframesList, unpulledKeyframes, { maxPanels: 4 });
  const out: Record<string, string> = {};
  selectedPanels.forEach((kf, idx) => {
    if (kf.path) out[`#${idx + 1}`] = kf.path;
  });
  return out;
}

export function buildHelperDaemonRefs(opts: {
  keyframesList: KeyframeRecord[];
  lastKfPath?: string | null;
  dramaName?: string;
  charBook?: CharacterBook | null;
  unpulledKeyframes?: KeyframeRecord[] | null;
  contentMode?: string;
}): {
  compare_with: string | null;
  window_refs: Array<{ label: string; path: string }>;
  cast_refs: Array<{ name: string; path: string }>;
} {
  const compareWith =
    opts.lastKfPath && existsSync(opts.lastKfPath) ? opts.lastKfPath : null;
  const windowRefs: Array<{ label: string; path: string }> = [];
  const selectedPanels = getGridKeyframes(opts.keyframesList, opts.unpulledKeyframes, {
    maxPanels: 4,
  });
  selectedPanels.forEach((kf, idx) => {
    if (kf.path && existsSync(kf.path)) {
      windowRefs.push({ label: `#${idx + 1}`, path: kf.path });
    }
  });

  const castRefs: Array<{ name: string; path: string }> = [];
  if (opts.dramaName && opts.contentMode !== "variety") {
    const cb = opts.charBook ?? new CharacterBook();
    for (const [name, avatarPath] of cb.getCastRefs(opts.dramaName).slice(0, 8)) {
      castRefs.push({ name, path: avatarPath });
    }
  }
  return {
    compare_with: compareWith,
    window_refs: windowRefs,
    cast_refs: castRefs,
  };
}

function loadFrameIndexState(
  dramaName = "",
  config?: CoWatchConfig | null,
): [KeyframeRecord[], boolean] {
  const cfg = config ?? getConfig();
  const idxPath = cfg.framesIndexPath;
  if (!existsSync(idxPath)) return [[], false];
  try {
    const data = JSON.parse(readFileSync(idxPath, "utf-8")) as {
      drama_name?: string;
      frames?: KeyframeRecord[];
    };
    if (!data || typeof data !== "object") return [[], false];
    const frames = Array.isArray(data.frames) ? data.frames : [];
    if (dramaName && data.drama_name && data.drama_name !== dramaName) {
      return [frames.filter((fr) => fr.drama === dramaName), true];
    }
    return [frames, true];
  } catch {
    return [[], false];
  }
}

export function loadFrameIndex(dramaName = "", config?: CoWatchConfig | null): KeyframeRecord[] {
  return loadFrameIndexState(dramaName, config)[0];
}

export function resetFrameIndex(dramaName = "", config?: CoWatchConfig | null): void {
  const cfg = config ?? getConfig();
  const payload = {
    drama_name: dramaName,
    updated_at: nowYmdHms(),
    frames: [],
  };
  try {
    atomicWriteJson(cfg.framesIndexPath, payload, ".frames_idx_");
  } catch {
    // ignore
  }
  if (existsSync(cfg.lookbackGridPath)) {
    try {
      unlinkSync(cfg.lookbackGridPath);
    } catch {
      // ignore
    }
  }
}

export function appendFrameIndex(
  entry: KeyframeRecord,
  dramaName = "",
  config?: CoWatchConfig | null,
): void {
  const cfg = config ?? getConfig();
  const idxPath = cfg.framesIndexPath;
  let frames: KeyframeRecord[] = [];
  if (existsSync(idxPath)) {
    try {
      const old = JSON.parse(readFileSync(idxPath, "utf-8")) as {
        drama_name?: string;
        frames?: KeyframeRecord[];
      };
      if (old && typeof old === "object" && (!dramaName || !old.drama_name || old.drama_name === dramaName)) {
        frames = Array.isArray(old.frames) ? old.frames : [];
      }
    } catch {
      frames = [];
    }
  }

  const progSec = parseHmsToSec(entry.progress || "");
  const rec: KeyframeRecord = {
    frame_id: basename(entry.path || ""),
    path: entry.path || "",
    time: entry.time || "",
    wall_ts: Math.round(Number(entry.wall_ts || Date.now() / 1000) * 100) / 100,
    progress: shortProgressTag(entry.progress || "", entry.time || ""),
    progress_sec: progSec,
    reason: entry.reason || "",
    event_type: entry.event_type || "",
    visual_diff: entry.diff ?? entry.visual_diff ?? null,
    face_context: entry.face_context || "",
    subtitle: entry.subtitle || "",
    scene_text: entry.scene_text || "",
    drama: dramaName,
  };
  frames = frames.filter((fr) => fr.path && existsSync(fr.path));
  frames.push(rec);
  frames = frames.slice(-MAX_KEYFRAMES_ON_DISK);

  try {
    atomicWriteJson(
      idxPath,
      {
        drama_name: dramaName,
        updated_at: nowYmdHms(),
        frames,
      },
      ".frames_idx_",
    );
  } catch {
    // ignore
  }
}

export function resolveFrameByProgress(
  progressQuery: string,
  opts: {
    deliveredPanels?: KeyframeRecord[] | null;
    keyframes?: KeyframeRecord[] | null;
    dramaName?: string;
    config?: CoWatchConfig | null;
  } = {},
): KeyframeRecord | null {
  const q = (progressQuery || "").trim();
  if (!q) return null;
  const qNorm = shortProgressTag(q);
  const targetSec = parseHmsToSec(qNorm);

  const searchPool = (pool?: KeyframeRecord[] | null): KeyframeRecord | null => {
    const items = (pool || []).filter((kf) => kf && kf.path && existsSync(kf.path));
    if (items.length === 0) return null;
    for (let i = items.length - 1; i >= 0; i--) {
      const kf = items[i];
      const pTag = shortProgressTag(kf.progress || "", kf.time || "");
      if (pTag === qNorm || qNorm === kf.progress || qNorm === kf.time) return kf;
    }
    if (targetSec !== null) {
      let bestKf: KeyframeRecord | null = null;
      let bestDist = Infinity;
      for (let i = items.length - 1; i >= 0; i--) {
        const kf = items[i];
        const sec =
          kf.progress_sec != null
            ? kf.progress_sec
            : parseHmsToSec(shortProgressTag(kf.progress || "", kf.time || ""));
        if (sec === null) continue;
        const dist = Math.abs(Math.trunc(sec) - Math.trunc(targetSec));
        if (dist < bestDist) {
          bestDist = dist;
          bestKf = kf;
        }
      }
      if (bestKf && bestDist <= 3) return bestKf;
    }
    return null;
  };

  for (const pool of [opts.deliveredPanels, opts.keyframes]) {
    const hit = searchPool(pool);
    if (hit) return hit;
  }

  const [rawFrames] = loadFrameIndexState(opts.dramaName || "", opts.config);
  return searchPool(rawFrames);
}

export function build2x2Grid(
  keyframesList: KeyframeRecord[],
  opts: {
    outGridPath?: string | null;
    dramaName?: string;
    saveSnapshot?: boolean;
    charBook?: CharacterBook | null;
    preselected?: boolean;
    config?: CoWatchConfig | null;
    helperBin?: string;
  } = {},
): string {
  const cfg = opts.config ?? getConfig();
  const outPath = opts.outGridPath || cfg.gridPath;
  const saveSnapshot = opts.saveSnapshot ?? true;
  const selected = opts.preselected
    ? keyframesList.slice(0, 4)
    : selectKeyframesForGrid(keyframesList, 4);
  if (selected.length === 0) return "";

  const targetDrama = (opts.dramaName || "").trim();
  const cb = opts.charBook ?? new CharacterBook({ config: cfg });
  const castItems = targetDrama ? cb.getCastForGrid(targetDrama) : [];

  const panelSig = selected.map((kf) => [
    kf.path || "",
    shortProgressTag(kf.progress || "", kf.time || ""),
  ]);
  const castSig = castItems.map(([avatarPath, castLabel]) => {
    let mtime = 0.0;
    try {
      mtime = statSync(avatarPath).mtimeMs;
    } catch {
      mtime = 0.0;
    }
    return [avatarPath, castLabel, mtime];
  });
  const sig = JSON.stringify([resolve(outPath), targetDrama, panelSig, castSig]);

  if (
    saveSnapshot &&
    gridCache.sig === sig &&
    existsSync(outPath) &&
    gridCache.snapPath &&
    existsSync(gridCache.snapPath)
  ) {
    return gridCache.snapPath;
  }

  if (!saveSnapshot && existsSync(outPath)) {
    try {
      unlinkSync(outPath);
    } catch {
      // ignore
    }
  }

  const helperBin = opts.helperBin || resolveHelperBin(cfg);
  const cmd = [helperBin, "--make-grid", outPath];
  selected.forEach((kf, idx) => {
    const shortProg = shortProgressTag(kf.progress || "", kf.time || "");
    cmd.push(kf.path, `#${idx + 1} ${shortProg}`);
  });
  if (castItems.length > 0) {
    cmd.push("--cast");
    for (const [avatarPath, castLabel] of castItems) {
      cmd.push(avatarPath, castLabel);
    }
  }

  try {
    const proc = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode === 0 && existsSync(outPath)) {
      if (saveSnapshot) {
        try {
          mkdirSync(cfg.gridsDir, { recursive: true });
          const snapPath = join(cfg.gridsDir, `grid_${nowCompactYmdHms()}.jpg`);
          copyFileSync(outPath, snapPath);
          cleanupOldFiles(cfg.gridsDir, ["grid_"], MAX_GRIDS_ON_DISK, new Set([snapPath]));
          gridCache.sig = sig;
          gridCache.snapPath = snapPath;
          return snapPath;
        } catch {
          // fall through
        }
      }
      return outPath;
    }
  } catch {
    // ignore spawn failures (e.g. missing helper binary) and let caller fall back
  }
  return "";
}

export function getLookbackFrames(opts: {
  progressQuery?: string;
  secondsAgo?: number;
  count?: number;
  dramaName?: string;
  config?: CoWatchConfig | null;
  helperBin?: string;
} = {}): Record<string, unknown> {
  const cfg = opts.config ?? getConfig();
  const resolvedBin = opts.helperBin || resolveHelperBin(cfg);
  if (!opts.helperBin && !existsSync(resolvedBin)) {
    ensureCompiled(cfg);
  }
  const count = Math.max(1, Math.min(4, safeInt(opts.count, 4)));
  const secAgoVal = Math.max(0, safeInt(opts.secondsAgo, 0));
  const dramaName = opts.dramaName || "";
  const [rawFrames, indexExists] = loadFrameIndexState(dramaName, cfg);
  const frames = rawFrames.filter((fr) => fr.path && existsSync(fr.path));

  if (frames.length === 0 && !indexExists && existsSync(cfg.framesDir)) {
    const diskFiles = readdirSync(cfg.framesDir)
      .filter((f) => (f.startsWith("kf_") || f.startsWith("mcp_kf_")) && f.endsWith(".jpg"))
      .map((f) => join(cfg.framesDir, f))
      .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs);
    for (const p of diskFiles) {
      const fname = basename(p);
      const m = /kf_(\d{2})(\d{2})(\d{2})/.exec(fname);
      const tStr = m ? `${m[1]}:${m[2]}:${m[3]}` : fname;
      frames.push({
        frame_id: fname,
        path: p,
        time: tStr,
        wall_ts: Math.round((statSync(p).mtimeMs / 1000) * 100) / 100,
        progress: "",
        progress_sec: null,
        reason: "历史缓存帧",
        face_context: "",
        subtitle: "",
        scene_text: "",
        drama: dramaName,
      });
    }
  }

  if (frames.length === 0) {
    return { ok: false, error: "当前暂无可回看的历史关键帧缓存" };
  }

  let centerIdx = Math.max(0, frames.length - Math.max(1, count));
  const qStr = (opts.progressQuery || "").trim();
  if (qStr) {
    const targetSec = parseHmsToSec(qStr);
    let bestIdx: number | null = null;
    let bestDist = Infinity;
    if (targetSec !== null) {
      frames.forEach((fr, idx) => {
        const fSec = fr.progress_sec != null ? fr.progress_sec : parseHmsToSec(fr.progress || "");
        if (fSec !== null) {
          const d = Math.abs(fSec - targetSec);
          if (d < bestDist) {
            bestDist = d;
            bestIdx = idx;
          }
        }
      });
    }
    if (bestIdx === null) {
      const idx = frames.findIndex(
        (fr) =>
          String(fr.progress || "").includes(qStr) ||
          String(fr.time || "").includes(qStr) ||
          String(fr.frame_id || "").includes(qStr),
      );
      if (idx !== -1) bestIdx = idx;
    }
    if (bestIdx !== null) centerIdx = bestIdx;
  } else if (secAgoVal > 0) {
    const lastFr = frames[frames.length - 1];
    const latestTs = Number(lastFr.wall_ts || statSync(lastFr.path).mtimeMs / 1000);
    const targetTs = latestTs - secAgoVal;
    let bestDist = Infinity;
    frames.forEach((fr, idx) => {
      const ts = Number(fr.wall_ts || statSync(fr.path).mtimeMs / 1000);
      const d = Math.abs(ts - targetTs);
      if (d < bestDist) {
        bestDist = d;
        centerIdx = idx;
      }
    });
  } else {
    centerIdx = Math.max(0, frames.length - Math.min(frames.length, count + 2));
  }

  const startIdx = Math.max(0, Math.min(frames.length - count, centerIdx - Math.floor(count / 2)));
  const chosen = frames.slice(startIdx, startIdx + count);

  const outImg =
    chosen.length === 1
      ? chosen[0].path
      : build2x2Grid(chosen, {
          outGridPath: cfg.lookbackGridPath,
          dramaName,
          saveSnapshot: false,
          preselected: true,
          config: cfg,
          helperBin: resolvedBin,
        }) || chosen[chosen.length - 1].path;

  const descLines = [`🔍 历史关键帧回看（共命中 ${chosen.length} 帧）：`];
  chosen.forEach((fr, i) => {
    const prog = shortProgressTag(fr.progress || "", fr.time || "");
    const parts = [`#${i + 1} [${prog}] ${fr.reason || "关键帧"}`];
    if (fr.face_context) parts.push(`画面:${fr.face_context}`);
    if (fr.scene_text) parts.push(`画面文字:「${fr.scene_text}」`);
    if (fr.subtitle) parts.push(`台词:「${fr.subtitle}」`);
    descLines.push("  - " + parts.join(" | "));
  });

  const centerFrame = frames[centerIdx];
  const centerWallTs = Number(centerFrame.wall_ts || statSync(centerFrame.path).mtimeMs / 1000);
  const matchedSecondsAgo = Math.max(0.0, Math.round((Date.now() / 1000 - centerWallTs) * 100) / 100);

  return {
    ok: true,
    drama_name: dramaName,
    image_path: outImg,
    frames: chosen,
    matched_wall_ts: centerWallTs,
    matched_seconds_ago: matchedSecondsAgo,
    summary: descLines.join("\n"),
  };
}

export function reserveKeyframeCopy(
  latestShot: string,
  prefix: string,
  triggerKind: string,
  nowT: number,
  config?: CoWatchConfig | null,
): string {
  const cfg = config ?? getConfig();
  mkdirSync(cfg.framesDir, { recursive: true });
  const ts = nowCompactHms();
  const suffixMap: Record<string, string> = {
    sub: "sub",
    sub_cut: "sub",
    scene_text: "txt",
    scene_cut: "cut",
  };
  const suffix = suffixMap[triggerKind] || "scene";
  let kfPath = join(cfg.framesDir, `${prefix}${ts}_${suffix}.jpg`);
  if (existsSync(kfPath)) {
    const ms = Math.floor((nowT % 1.0) * 1000);
    kfPath = join(cfg.framesDir, `${prefix}${ts}_${String(ms).padStart(3, "0")}_${suffix}.jpg`);
  }
  copyFileSync(latestShot, kfPath);
  return kfPath;
}

export function downscaleKeyframeInplace(
  kfPath: string,
  config?: CoWatchConfig | null,
  helperBinOverride?: string,
): string {
  const cfg = config ?? getConfig();
  if (!kfPath || !existsSync(kfPath)) return kfPath;
  const tmpPath = `${kfPath}.thumb.tmp`;
  const helperBin = helperBinOverride || resolveHelperBin(cfg);
  try {
    const res = Bun.spawnSync([helperBin, "--thumb", kfPath, tmpPath], {
      stdout: "ignore",
      stderr: "ignore",
    });
    if (res.exitCode === 0 && existsSync(tmpPath)) {
      renameSync(tmpPath, kfPath);
      return kfPath;
    }
  } catch {
    // ignore
  } finally {
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  }
  try {
    Bun.spawnSync(["sips", "-Z", "480", kfPath], { stdout: "ignore", stderr: "ignore" });
  } catch {
    // ignore
  }
  return kfPath;
}

export function buildKeyframeRecord(opts: {
  step: CaptureStepResult;
  kfPath: string;
  nowStr: string;
  nowT: number;
  progress: string;
}): KeyframeRecord {
  const { step, kfPath, nowStr, nowT, progress } = opts;
  const trigIdx = step.trigger_entry_idx;
  const pending = step.pending_entries || [];
  if (trigIdx !== null && trigIdx >= 0 && trigIdx < pending.length) {
    pending[trigIdx].frame_path = kfPath;
  }
  return {
    time: nowStr,
    wall_ts: nowT,
    progress,
    reason: step.trigger_reason || "",
    event_type: step.trigger_kind || "",
    path: kfPath,
    diff: step.diff,
    face_context: step.face_ctx || "",
    subtitle: step.subs || "",
    scene_text: step.scene_txt || "",
  };
}

export function persistKeyframeAndGrid(opts: {
  kfObj: KeyframeRecord;
  gridKfs: KeyframeRecord[];
  protectedPaths: Set<string>;
  dramaName: string;
  charBook?: CharacterBook | null;
  config?: CoWatchConfig | null;
  helperBin?: string;
}): string {
  const cfg = opts.config ?? getConfig();
  appendFrameIndex(opts.kfObj, opts.dramaName, cfg);
  cleanupOldFiles(
    cfg.framesDir,
    ["kf_", "mcp_kf_"],
    MAX_KEYFRAMES_ON_DISK,
    opts.protectedPaths,
  );
  return build2x2Grid(opts.gridKfs, {
    outGridPath: cfg.gridPath,
    dramaName: opts.dramaName,
    charBook: opts.charBook,
    preselected: true,
    config: cfg,
    helperBin: opts.helperBin,
  });
}
