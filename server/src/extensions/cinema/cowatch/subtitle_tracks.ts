/**
 * Lightweight authoritative subtitle track reader & time-range matcher for local players.
 *
 * Design:
 * - Paired strictly with exact millisecond `time_pos` from mpv/IINA IPC (no fragile OCR alignment).
 * - Extracts the active embedded text subtitle track once asynchronously via `ffmpeg` (or reads
 *   external `.srt`/`.ass`/`.vtt` directly), caching cues in memory.
 * - Sweeps `(lastMediaTimeSec, currentMediaTimeSec]` on each tick so sub-second short cues are
 *   never dropped, while strictly forbidding `startSec > currentMediaTimeSec` (zero spoilers).
 * - Falls back cleanly to IPC `sub_text` while extracting (~0.8s) and to OCR for hardsubs/PGS.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { fileURLToPath } from "node:url";

export interface IpcSubTrackInfo {
  id: number;
  ff_index?: number | null;
  codec?: string;
  lang?: string;
  title?: string;
  external?: boolean;
  external_filename?: string;
}

export interface IpcPlaybackInfo {
  time_pos: number;
  duration?: number;
  is_paused?: boolean;
  path?: string;
  sub_delay?: number;
  sub_text?: string;
  secondary_sub_text?: string;
  active_sub_track?: IpcSubTrackInfo | null;
  track_list_incomplete?: boolean;
}

export interface SubtitleCue {
  index: number;
  startSec: number;
  endSec: number;
  text: string;
}

export interface EmittedSubtitleCue {
  text: string;
  startSec: number;
  progress: string;
  dedupeWithLast?: boolean;
}

export interface AuthoritativeSubtitlePollResult {
  authoritative: boolean;
  mode: "srt_cache" | "ipc_live" | "ocr_fallback";
  cues: EmittedSubtitleCue[];
}

export type SubtitleTrackExtractorFn = (opts: {
  filePath: string;
  track: IpcSubTrackInfo;
  signal: AbortSignal;
}) => Promise<SubtitleCue[] | null>;

const BITMAP_SUB_CODECS = new Set([
  "hdmv_pgs_subtitle",
  "pgssub",
  "dvd_subtitle",
  "dvdsub",
  "dvb_subtitle",
  "dvbsub",
  "xsub",
  "vobsub",
]);

const BITMAP_SUB_EXTS = new Set([".sup", ".idx"]);
const MAX_EXTERNAL_SUB_BYTES = 10 * 1024 * 1024;
const MAX_CACHED_TRACKS = 4;
const FAILED_RETRY_COOLDOWN_MS = 60_000;
const DEFAULT_SEEK_JUMP_THRESHOLD_SEC = 15.0;
const DEFAULT_EXTRACT_TIMEOUT_MS = 15_000;

export function formatSecondsToHms(sec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function formatCueProgress(cueVideoSec: number, durationSec?: number): string {
  const cur = formatSecondsToHms(cueVideoSec);
  if (durationSec && Number.isFinite(durationSec) && durationSec > 0) {
    return `${cur} / ${formatSecondsToHms(durationSec)}`;
  }
  return cur;
}

export function normalizeLocalFilePath(raw: string | undefined): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return "";
    }
  }
  // 排除网络流 / 协议 URI（如 http://, https://, smb://, rtsp://）
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return "";
  }
  return trimmed;
}

export function isTextSubtitleTrack(track: IpcSubTrackInfo | null | undefined): boolean {
  if (!track) return false;
  const codec = (track.codec || "").trim().toLowerCase();
  if (codec && BITMAP_SUB_CODECS.has(codec)) {
    return false;
  }
  if (track.external) {
    const ext = extname((track.external_filename || "").trim()).toLowerCase();
    if (ext && BITMAP_SUB_EXTS.has(ext)) {
      return false;
    }
    return true;
  }
  return true;
}

export function canExtractTrackTimeline(
  filePath: string,
  track: IpcSubTrackInfo | null | undefined,
): boolean {
  if (!track || !isTextSubtitleTrack(track)) return false;
  if (track.external) {
    return Boolean(normalizeLocalFilePath(track.external_filename));
  }
  return Boolean(
    filePath &&
      typeof track.ff_index === "number" &&
      Number.isInteger(track.ff_index) &&
      track.ff_index >= 0,
  );
}

export function parseIpcPlaybackInfo(raw: unknown): IpcPlaybackInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const timePos = Number(obj.time_pos);
  if (!Number.isFinite(timePos) || timePos < 0) return null;
  const durationRaw = Number(obj.duration);
  const subDelayRaw = Number(obj.sub_delay);
  let activeSubTrack: IpcSubTrackInfo | null = null;
  if (obj.active_sub_track && typeof obj.active_sub_track === "object") {
    const tr = obj.active_sub_track as Record<string, unknown>;
    const id = Number(tr.id);
    if (Number.isInteger(id) && id > 0) {
      const ffRaw = tr.ff_index !== undefined && tr.ff_index !== null ? Number(tr.ff_index) : null;
      activeSubTrack = {
        id,
        ff_index: ffRaw !== null && Number.isInteger(ffRaw) && ffRaw >= 0 ? ffRaw : null,
        codec: typeof tr.codec === "string" ? tr.codec : "",
        lang: typeof tr.lang === "string" ? tr.lang : "",
        title: typeof tr.title === "string" ? tr.title : "",
        external: Boolean(tr.external),
        external_filename: typeof tr.external_filename === "string" ? tr.external_filename : "",
      };
    }
  }
  return {
    time_pos: timePos,
    duration: Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : 0,
    is_paused: Boolean(obj.is_paused),
    path: typeof obj.path === "string" ? obj.path : "",
    sub_delay: Number.isFinite(subDelayRaw) ? subDelayRaw : 0,
    sub_text: typeof obj.sub_text === "string" ? obj.sub_text : "",
    secondary_sub_text: typeof obj.secondary_sub_text === "string" ? obj.secondary_sub_text : "",
    active_sub_track: activeSubTrack,
    ...(obj.track_list_incomplete === true ? { track_list_incomplete: true } : {}),
  };
}

function parseSrtTimestamp(raw: string): number | null {
  const m = raw
    .trim()
    .match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/);
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0;
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const msStr = (m[4] || "0").padEnd(3, "0").slice(0, 3);
  const ms = Number(msStr);
  if (!Number.isFinite(h) || !Number.isFinite(min) || !Number.isFinite(sec) || !Number.isFinite(ms)) {
    return null;
  }
  return h * 3600 + min * 60 + sec + ms / 1000;
}

function parseAssTimestamp(raw: string): number | null {
  const m = raw.trim().match(/^(\d{1,2}):(\d{2}):(\d{2})[.:](\d{1,3})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const fracRaw = m[4]!;
  // ASS 标准为百分秒（2位），兼容 3 位毫秒
  const fracSec = fracRaw.length === 3 ? Number(fracRaw) / 1000 : Number(fracRaw.padEnd(2, "0")) / 100;
  return h * 3600 + min * 60 + sec + fracSec;
}

export function cleanAuthoritativeCueText(raw: string): string {
  if (!raw) return "";
  let s = raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\{\\[^}]*\}/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\\[Nnh]/g, " ")
    .replace(/\n+/g, " ")
    .replace(/[ \t\u00a0]+/g, " ")
    .trim();
  // 去掉 WebVTT / Netflix 偶发的空括号占位符
  if (s === "-" || s === "—") s = "";
  return s;
}

export function parseSrtOrVtt(raw: string): SubtitleCue[] {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const blocks = normalized.split(/\n{2,}/);
  const cues: SubtitleCue[] = [];
  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) continue;
    if (/^(?:WEBVTT|NOTE\b|STYLE\b|REGION\b)/i.test(lines[0]!)) continue;

    let tsLineIdx = -1;
    for (let i = 0; i < Math.min(2, lines.length); i++) {
      if (lines[i]!.includes("-->")) {
        tsLineIdx = i;
        break;
      }
    }
    if (tsLineIdx === -1) continue;

    const tsParts = lines[tsLineIdx]!.split("-->");
    if (tsParts.length < 2) continue;
    const startSec = parseSrtTimestamp(tsParts[0]!.trim());
    const endToken = tsParts[1]!.trim().split(/\s+/)[0] || "";
    const endSec = parseSrtTimestamp(endToken);
    if (startSec === null || endSec === null) continue;

    const body = cleanAuthoritativeCueText(lines.slice(tsLineIdx + 1).join("\n"));
    if (!body) continue;

    cues.push({
      index: cues.length,
      startSec,
      endSec: Math.max(startSec, endSec),
      text: body,
    });
  }
  cues.sort((a, b) => a.startSec - b.startSec || a.index - b.index);
  return cues.map((c, i) => ({ ...c, index: i }));
}

export function parseAss(raw: string): SubtitleCue[] {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  let startCol = 1;
  let endCol = 2;
  let textCol = 9;
  let colCount = 10;
  let inEvents = false;
  const cues: SubtitleCue[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("[")) {
      inEvents = line.toLowerCase() === "[events]";
      continue;
    }
    if (inEvents && /^format\s*:/i.test(line)) {
      const cols = line
        .replace(/^format\s*:/i, "")
        .split(",")
        .map((c) => c.trim().toLowerCase());
      const sIdx = cols.indexOf("start");
      const eIdx = cols.indexOf("end");
      const tIdx = cols.indexOf("text");
      if (sIdx !== -1 && eIdx !== -1 && tIdx !== -1) {
        startCol = sIdx;
        endCol = eIdx;
        textCol = tIdx;
        colCount = cols.length;
      }
      continue;
    }
    if (!/^dialogue\s*:/i.test(line)) continue;
    const payload = line.replace(/^dialogue\s*:/i, "").trimStart();
    const parts: string[] = [];
    let cursor = 0;
    for (let i = 0; i < colCount - 1; i++) {
      const comma = payload.indexOf(",", cursor);
      if (comma === -1) break;
      parts.push(payload.slice(cursor, comma));
      cursor = comma + 1;
    }
    parts.push(payload.slice(cursor));
    if (parts.length <= Math.max(startCol, endCol, textCol)) continue;

    const rawText = parts[textCol] || "";
    // 跳过 ASS 矢量绘图命令（{\p1}...），避免把图形坐标当成台词
    if (/\{\\[^}]*\\p[1-9]\b|\{\\p[1-9]\b/.test(rawText)) continue;

    const startSec = parseAssTimestamp(parts[startCol] || "");
    const endSec = parseAssTimestamp(parts[endCol] || "");
    if (startSec === null || endSec === null) continue;

    const text = cleanAuthoritativeCueText(rawText);
    if (!text) continue;

    cues.push({
      index: cues.length,
      startSec,
      endSec: Math.max(startSec, endSec),
      text,
    });
  }
  cues.sort((a, b) => a.startSec - b.startSec || a.index - b.index);
  return cues.map((c, i) => ({ ...c, index: i }));
}

export function parseSubtitleText(raw: string, hintExtOrCodec?: string): SubtitleCue[] {
  const hint = (hintExtOrCodec || "").trim().toLowerCase().replace(/^\./, "");
  if (
    hint === "ass" ||
    hint === "ssa" ||
    /^\uFEFF?\[Script Info\]/im.test(raw) ||
    (/^\[Events\]/im.test(raw) && /^Dialogue\s*:/im.test(raw))
  ) {
    return parseAss(raw);
  }
  return parseSrtOrVtt(raw);
}

function decodeTextBuffer(buf: Buffer): string {
  // 兼容 Windows 常见 UTF-16LE / UTF-16BE 外挂字幕
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(buf);
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buf.length - (buf.length % 2));
    for (let i = 0; i + 1 < swapped.length; i += 2) {
      swapped[i] = buf[i + 1]!;
      swapped[i + 1] = buf[i]!;
    }
    return new TextDecoder("utf-16le").decode(swapped);
  }
  return new TextDecoder("utf-8").decode(buf);
}

async function defaultExtractTrackCues(opts: {
  filePath: string;
  track: IpcSubTrackInfo;
  signal: AbortSignal;
}): Promise<SubtitleCue[] | null> {
  const { filePath, track, signal } = opts;
  if (signal.aborted) return null;

  if (track.external) {
    const extPath = normalizeLocalFilePath(track.external_filename);
    if (!extPath || !existsSync(extPath)) return null;
    try {
      const st = statSync(extPath);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_EXTERNAL_SUB_BYTES) return null;
      const raw = decodeTextBuffer(readFileSync(extPath));
      return parseSubtitleText(raw, extname(extPath));
    } catch {
      return null;
    }
  }

  if (
    !filePath ||
    !existsSync(filePath) ||
    typeof track.ff_index !== "number" ||
    !Number.isInteger(track.ff_index) ||
    track.ff_index < 0
  ) {
    return null;
  }

  const ffmpegBin = Bun.which("ffmpeg");
  if (!ffmpegBin) return null;

  const codecLow = (track.codec || "").trim().toLowerCase();
  const outFmt = codecLow === "ass" || codecLow === "ssa" ? "ass" : "srt";

  const proc = Bun.spawn(
    [
      ffmpegBin,
      "-nostdin",
      "-v",
      "error",
      "-i",
      filePath,
      "-map",
      `0:${track.ff_index}`,
      "-f",
      outFmt,
      "-",
    ],
    {
      stdout: "pipe",
      stderr: "ignore",
    },
  );

  let killTimer: ReturnType<typeof setTimeout> | null = null;
  const onAbort = () => {
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    if (killTimer === null) {
      killTimer = setTimeout(() => {
        try {
          if (proc.exitCode === null) proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 1500);
      killTimer.unref?.();
    }
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const [exitCode, stdoutText] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
    ]);
    if (signal.aborted || exitCode !== 0 || !stdoutText.trim()) {
      return null;
    }
    return parseSubtitleText(stdoutText, outFmt);
  } catch {
    return null;
  } finally {
    if (killTimer !== null) clearTimeout(killTimer);
    signal.removeEventListener("abort", onAbort);
  }
}

type CachedTrackEntry =
  | { status: "ready"; cues: SubtitleCue[]; label: string }
  | { status: "failed"; failedAt: number };

function buildTrackCacheKey(filePath: string, track: IpcSubTrackInfo): string {
  if (track.external) {
    const extPath = normalizeLocalFilePath(track.external_filename);
    if (!extPath) return `ext::${track.id}`;
    try {
      const st = statSync(extPath);
      if (st.isFile()) {
        return `ext::${extPath}::${st.size}:${Math.trunc(st.mtimeMs)}`;
      }
    } catch {
      // ignore stat failure and fall back to path key
    }
    return `ext::${extPath}`;
  }
  const ffPart =
    typeof track.ff_index === "number" && Number.isInteger(track.ff_index)
      ? `ff:${track.ff_index}`
      : `id:${track.id}`;
  return `emb::${filePath}::${ffPart}`;
}

function describeTrack(track: IpcSubTrackInfo): string {
  if (track.external) {
    const extName = basename(normalizeLocalFilePath(track.external_filename) || "external");
    return `外挂字幕 [${extName}]`;
  }
  const idx = track.ff_index !== undefined && track.ff_index !== null ? `#${track.ff_index}` : `id:${track.id}`;
  const label = [track.title, track.lang, track.codec].filter(Boolean).join(" / ");
  return `内嵌字幕轨 [${idx}${label ? ` ${label}` : ""}]`;
}

export class LocalSubtitleTrackManager {
  private readonly logFn?: (msg: string) => void;
  private readonly extractorFn: SubtitleTrackExtractorFn;
  private readonly seekJumpThresholdSec: number;
  private readonly extractTimeoutMs: number;

  private readonly cache = new Map<string, CachedTrackEntry>();
  private readonly inflight = new Map<string, AbortController>();

  private activeTrackKey = "";
  private lastMediaTimeSec: number | null = null;
  private readonly emittedCueIndices = new Set<number>();
  private lastLiveSubText = "";
  private liveSweepAnchorSec: number | null = null;
  private liveEmittedEntries: Array<{ text: string; posSec: number }> = [];
  private lastMode: "srt_cache" | "ipc_live" | "ocr_fallback" = "ocr_fallback";
  private loggedLiveModeKey = "";

  constructor(opts?: {
    logFn?: (msg: string) => void;
    extractorFn?: SubtitleTrackExtractorFn;
    seekJumpThresholdSec?: number;
    extractTimeoutMs?: number;
  }) {
    this.logFn = opts?.logFn;
    this.extractorFn = opts?.extractorFn ?? defaultExtractTrackCues;
    this.seekJumpThresholdSec = opts?.seekJumpThresholdSec ?? DEFAULT_SEEK_JUMP_THRESHOLD_SEC;
    this.extractTimeoutMs = opts?.extractTimeoutMs ?? DEFAULT_EXTRACT_TIMEOUT_MS;
  }

  resetCursor(): void {
    this.activeTrackKey = "";
    this.lastMediaTimeSec = null;
    this.emittedCueIndices.clear();
    this.lastLiveSubText = "";
    this.liveSweepAnchorSec = null;
    this.liveEmittedEntries = [];
    this.lastMode = "ocr_fallback";
    this.loggedLiveModeKey = "";
  }

  dispose(): void {
    for (const ac of this.inflight.values()) {
      ac.abort();
    }
    this.inflight.clear();
    this.resetCursor();
  }

  private setCacheLru(key: string, entry: CachedTrackEntry): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }
    this.cache.set(key, entry);
    while (this.cache.size > MAX_CACHED_TRACKS) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this.cache.delete(oldest);
      } else {
        break;
      }
    }
  }

  private ensureTrackLoaded(key: string, filePath: string, track: IpcSubTrackInfo): void {
    const existing = this.cache.get(key);
    if (existing) {
      if (existing.status === "ready") {
        // Touch LRU
        this.setCacheLru(key, existing);
        return;
      }
      if (Date.now() - existing.failedAt < FAILED_RETRY_COOLDOWN_MS) {
        return;
      }
    }
    if (this.inflight.has(key)) return;
    if (!canExtractTrackTimeline(filePath, track)) return;

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.extractTimeoutMs);
    timer.unref?.();
    this.inflight.set(key, ac);
    const t0 = Date.now();
    const label = describeTrack(track);

    void this.extractorFn({ filePath, track, signal: ac.signal })
      .then((cues) => {
        if (ac.signal.aborted) return;
        if (cues && cues.length > 0) {
          this.setCacheLru(key, { status: "ready", cues, label });
          const elapsedSec = ((Date.now() - t0) / 1000).toFixed(2);
          this.logFn?.(`📝 已加载${label}（${cues.length} 条，耗时 ${elapsedSec}s），将按精准进度无漏读词`);
        } else {
          this.setCacheLru(key, { status: "failed", failedAt: Date.now() });
        }
      })
      .catch(() => {
        if (!ac.signal.aborted) {
          this.setCacheLru(key, { status: "failed", failedAt: Date.now() });
        }
      })
      .finally(() => {
        clearTimeout(timer);
        if (this.inflight.get(key) === ac) {
          this.inflight.delete(key);
        }
      });
  }

  poll(
    rawIpc: unknown,
    opts?: { isPaused?: boolean; durationSec?: number },
  ): AuthoritativeSubtitlePollResult {
    const ipc = parseIpcPlaybackInfo(rawIpc);
    if (!ipc) {
      if (this.lastMode !== "ocr_fallback") {
        this.resetCursor();
      }
      return { authoritative: false, mode: "ocr_fallback", cues: [] };
    }

    // 若本拍 IPC track-list 因半包/瞬时超时不完整，保留上一拍模式与游标，避免在 emb:: 与 live:: 间震荡
    if (ipc.track_list_incomplete) {
      return {
        authoritative: this.lastMode !== "ocr_fallback",
        mode: this.lastMode,
        cues: [],
      };
    }

    const isPaused = Boolean(opts?.isPaused ?? ipc.is_paused);
    const durationSec = (opts?.durationSec && opts.durationSec > 0 ? opts.durationSec : ipc.duration) || 0;
    const subDelay = ipc.sub_delay ?? 0;
    const effectivePos = ipc.time_pos - subDelay;
    const filePath = normalizeLocalFilePath(ipc.path);
    const track = ipc.active_sub_track ?? null;

    // 1. 无激活字幕轨，或激活的是图形字幕（PGS/DVDSub）：若连 sub-text 也没有，则无缝回退 OCR
    const liveClean = cleanAuthoritativeCueText(ipc.sub_text || "");
    if (!track) {
      if (!liveClean) {
        if (this.lastMode !== "ocr_fallback") {
          this.resetCursor();
        }
        return { authoritative: false, mode: "ocr_fallback", cues: [] };
      }
      // 极少数旧版 libmpv 未解析出 track 但仍有 sub-text
      return this.pollLiveFallback({
        trackKey: `live::${filePath}`,
        effectivePos,
        videoPos: ipc.time_pos,
        durationSec,
        isPaused,
        liveClean,
      });
    }

    if (!isTextSubtitleTrack(track)) {
      if (this.lastMode !== "ocr_fallback") {
        this.resetCursor();
      }
      return { authoritative: false, mode: "ocr_fallback", cues: [] };
    }

    const trackKey = buildTrackCacheKey(filePath, track);
    if (trackKey !== this.activeTrackKey) {
      this.activeTrackKey = trackKey;
      this.lastMediaTimeSec = null;
      this.emittedCueIndices.clear();
      this.lastLiveSubText = "";
      this.liveSweepAnchorSec = null;
      this.liveEmittedEntries = [];
      this.lastMode = "ocr_fallback";
    }

    this.ensureTrackLoaded(trackKey, filePath, track);
    const cached = this.cache.get(trackKey);

    if (cached && cached.status === "ready") {
      return this.pollCachedTimeline({
        cues: cached.cues,
        effectivePos,
        subDelay,
        durationSec,
        isPaused,
      });
    }

    // 抽轨进行中（~0.8s）或网络流/不可抽轨时，用 IPC sub-text 权威兜底
    if (this.loggedLiveModeKey !== trackKey) {
      this.loggedLiveModeKey = trackKey;
      if (!canExtractTrackTimeline(filePath, track)) {
        this.logFn?.(`📝 已启用播放器 IPC 实时字幕直读（${describeTrack(track)}）`);
      }
    }
    return this.pollLiveFallback({
      trackKey,
      effectivePos,
      videoPos: ipc.time_pos,
      durationSec,
      isPaused,
      liveClean,
    });
  }

  private consumeLiveEmittedMatch(cue: SubtitleCue): boolean {
    const idx = this.liveEmittedEntries.findIndex(
      (e) => e.text === cue.text && e.posSec >= cue.startSec - 0.5 && e.posSec <= cue.endSec + 1.5,
    );
    if (idx === -1) return false;
    this.liveEmittedEntries.splice(idx, 1);
    return true;
  }

  private pollLiveFallback(opts: {
    trackKey: string;
    effectivePos: number;
    videoPos: number;
    durationSec: number;
    isPaused: boolean;
    liveClean: string;
  }): AuthoritativeSubtitlePollResult {
    this.activeTrackKey = opts.trackKey;
    const prevPos = this.lastMediaTimeSec;
    this.lastMode = "ipc_live";

    if (opts.isPaused) {
      if (prevPos === null || Math.abs(opts.effectivePos - prevPos) > 0.5) {
        this.lastMediaTimeSec = opts.effectivePos;
        this.liveSweepAnchorSec = opts.effectivePos;
        this.liveEmittedEntries = [];
        this.lastLiveSubText = "";
      }
      return { authoritative: true, mode: "ipc_live", cues: [] };
    }

    if (
      this.liveSweepAnchorSec === null ||
      (prevPos !== null &&
        (opts.effectivePos < prevPos - 0.5 ||
          opts.effectivePos - prevPos > this.seekJumpThresholdSec))
    ) {
      this.liveSweepAnchorSec = opts.effectivePos;
      this.liveEmittedEntries = [];
    }
    this.lastMediaTimeSec = opts.effectivePos;

    if (!opts.liveClean) {
      this.lastLiveSubText = "";
      return { authoritative: true, mode: "ipc_live", cues: [] };
    }
    if (opts.liveClean === this.lastLiveSubText) {
      return { authoritative: true, mode: "ipc_live", cues: [] };
    }
    this.lastLiveSubText = opts.liveClean;
    this.liveEmittedEntries.push({ text: opts.liveClean, posSec: opts.effectivePos });
    if (this.liveEmittedEntries.length > 64) {
      this.liveEmittedEntries.splice(0, this.liveEmittedEntries.length - 64);
    }
    return {
      authoritative: true,
      mode: "ipc_live",
      cues: [
        {
          text: opts.liveClean,
          startSec: opts.effectivePos,
          progress: formatCueProgress(opts.videoPos, opts.durationSec),
          dedupeWithLast: true,
        },
      ],
    };
  }

  private pollCachedTimeline(opts: {
    cues: SubtitleCue[];
    effectivePos: number;
    subDelay: number;
    durationSec: number;
    isPaused: boolean;
  }): AuthoritativeSubtitlePollResult {
    const { cues, effectivePos, subDelay, durationSec, isPaused } = opts;
    const cameFromLive = this.lastMode === "ipc_live";
    this.lastMode = "srt_cache";

    if (isPaused) {
      // 暂停期间如果用户拖动了进度条，及时重置游标，防止恢复播放时倾倒跳过区间的台词
      if (this.lastMediaTimeSec === null || Math.abs(effectivePos - this.lastMediaTimeSec) > 0.5) {
        this.lastMediaTimeSec = effectivePos;
        this.emittedCueIndices.clear();
        this.lastLiveSubText = "";
        this.liveSweepAnchorSec = null;
        this.liveEmittedEntries = [];
      }
      return { authoritative: true, mode: "srt_cache", cues: [] };
    }

    const prevPos =
      cameFromLive && this.liveSweepAnchorSec !== null
        ? this.liveSweepAnchorSec
        : this.lastMediaTimeSec;
    const isInitOrSeek =
      prevPos === null ||
      effectivePos < prevPos - 0.5 ||
      effectivePos - prevPos > this.seekJumpThresholdSec;

    const matched: EmittedSubtitleCue[] = [];
    if (isInitOrSeek) {
      this.emittedCueIndices.clear();
      this.lastLiveSubText = "";
      for (const cue of cues) {
        if (cue.startSec > effectivePos + 0.05) break;
        if (cue.endSec >= effectivePos - 0.15) {
          this.emittedCueIndices.add(cue.index);
          if (cameFromLive && this.consumeLiveEmittedMatch(cue)) {
            continue;
          }
          matched.push({
            text: cue.text,
            startSec: cue.startSec,
            progress: formatCueProgress(cue.startSec + subDelay, durationSec),
            dedupeWithLast: false,
          });
        }
      }
      if (cameFromLive) {
        this.liveSweepAnchorSec = null;
        this.liveEmittedEntries = [];
      }
      this.lastMediaTimeSec = effectivePos;
      return { authoritative: true, mode: "srt_cache", cues: matched };
    }

    // 正常单调推进：清扫 (prevPos, effectivePos] 之间所有已开始的台词，严格不超前剧透
    for (const cue of cues) {
      if (cue.startSec > effectivePos + 0.05) break;
      if (this.emittedCueIndices.has(cue.index)) continue;
      if (cue.startSec >= prevPos - 0.25 || cue.endSec >= effectivePos - 0.15) {
        this.emittedCueIndices.add(cue.index);
        if (cameFromLive && this.consumeLiveEmittedMatch(cue)) {
          // 刚由 ipc_live 切换过来且该时间窗内的同文台词已发出，精确消费该条记录，不影响后续同文连台词
          continue;
        }
        matched.push({
          text: cue.text,
          startSec: cue.startSec,
          progress: formatCueProgress(cue.startSec + subDelay, durationSec),
          dedupeWithLast: false,
        });
      }
    }

    if (cameFromLive) {
      this.lastLiveSubText = "";
      this.liveSweepAnchorSec = null;
      this.liveEmittedEntries = [];
    }
    this.lastMediaTimeSec = Math.max(prevPos, effectivePos);
    return { authoritative: true, mode: "srt_cache", cues: matched };
  }
}
