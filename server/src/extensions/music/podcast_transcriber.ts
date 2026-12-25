import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { open as fsOpen } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ResidentMusicStore } from "./resident_store.ts";
import type {
  MusicPodcastTranscriptItem,
  MusicPodcastTranscriptSegment,
  PodcastProgramItem,
  PodcastTranscriptStatus,
} from "./types.ts";

/** 单集离线转写硬防护上限（Spec 13 §7.4）：最长 3 小时、最大 200 MB */
export const PODCAST_TRANSCRIBE_MAX_DURATION_SEC = 3 * 60 * 60;
export const PODCAST_TRANSCRIBE_MAX_BYTES = 200 * 1024 * 1024;
/** 离线转写音频下载超时上限（3 分钟） */
export const PODCAST_TRANSCRIBE_DOWNLOAD_TIMEOUT_MS = 180_000;

export interface PodcastTranscriptEngineResult {
  engine: string;
  language: string;
  segments: MusicPodcastTranscriptSegment[];
  fullText?: string;
}

export interface PodcastTranscribeRequest {
  programId: string;
  language?: string;
  force?: boolean;
  resolveProgram: () => Promise<PodcastProgramItem | null>;
  fetchVoiceLyric?: () => Promise<MusicPodcastTranscriptSegment[] | null>;
}

export interface PodcastTranscriber {
  getStatus(programId: string): PodcastTranscriptStatus;
  startTranscription(req: PodcastTranscribeRequest): PodcastTranscriptStatus;
  ensureTranscript(req: PodcastTranscribeRequest): Promise<PodcastTranscriptStatus>;
}

export interface PodcastTranscriberDeps {
  platform?: NodeJS.Platform;
  darwinRelease?: string;
  swiftSourcePath?: string;
  cacheDir?: string;
  maxDurationSec?: number;
  maxBytes?: number;
  downloadTimeoutMs?: number;
  fetchFn?: typeof fetch;
  runAppleSpeech?: (audioPath: string, language: string) => Promise<PodcastTranscriptEngineResult>;
  externalStt?: (audioPath: string, language: string) => Promise<PodcastTranscriptEngineResult | null>;
}

/**
 * 解析 macOS Darwin 内核主版本号：
 * Darwin 25.x 对应 macOS 26 (Tahoe) 及以上，原生提供 SpeechAnalyzer + SpeechTranscriber。
 */
export function isAppleSpeechAnalyzerSupported(
  platform: NodeJS.Platform = process.platform,
  darwinRelease: string = os.release(),
): boolean {
  if (platform !== "darwin") return false;
  const major = Number.parseInt(darwinRelease.split(".")[0] ?? "", 10);
  return Number.isFinite(major) && major >= 25;
}

function normalizeSegments(
  raw: MusicPodcastTranscriptSegment[],
): MusicPodcastTranscriptSegment[] {
  const out: MusicPodcastTranscriptSegment[] = [];
  for (const seg of raw) {
    const text = String(seg.text ?? "").trim();
    if (!text) continue;
    const start = Number.isFinite(seg.startSec) && seg.startSec >= 0 ? Math.round(seg.startSec * 100) / 100 : 0;
    const endRaw = Number.isFinite(seg.endSec) && seg.endSec >= start ? seg.endSec : start;
    const end = Math.round(endRaw * 100) / 100;
    out.push({ startSec: start, endSec: end, text });
  }
  out.sort((a, b) => a.startSec - b.startSec);
  return out;
}

function inferAudioExt(url: string, contentType: string | null): string {
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("mp4") || ct.includes("m4a") || ct.includes("aac")) return ".m4a";
  if (ct.includes("wav")) return ".wav";
  if (ct.includes("flac")) return ".flac";
  if (ct.includes("ogg")) return ".ogg";
  if (ct.includes("mpeg") || ct.includes("mp3")) return ".mp3";
  const cleanUrl = url.split("?")[0]?.toLowerCase() ?? "";
  for (const ext of [".m4a", ".mp3", ".wav", ".flac", ".aac", ".ogg"]) {
    if (cleanUrl.endsWith(ext)) return ext;
  }
  return ".mp3";
}

const compileHelperInFlight = new Map<string, Promise<string>>();

async function compileAppleSpeechHelperIfNeeded(
  swiftSourcePath: string,
  cacheDir: string,
): Promise<string> {
  if (!existsSync(swiftSourcePath)) {
    throw new Error(`未找到 Apple Speech 转写脚本：${swiftSourcePath}`);
  }
  const sourceHash = createHash("sha256")
    .update(readFileSync(swiftSourcePath))
    .digest("hex")
    .slice(0, 12);
  mkdirSync(cacheDir, { recursive: true });
  const binPath = path.join(cacheDir, `apple_speech_helper_${sourceHash}`);
  if (existsSync(binPath)) {
    return binPath;
  }
  const existing = compileHelperInFlight.get(binPath);
  if (existing) {
    return existing;
  }
  const compileTask = (async () => {
    if (existsSync(binPath)) return binPath;
    const tmpBinPath = `${binPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    try {
      const proc = Bun.spawn(
        ["swiftc", "-parse-as-library", "-O", swiftSourcePath, "-o", tmpBinPath],
        { stdout: "pipe", stderr: "pipe" },
      );
      const exitCode = await proc.exited;
      if (exitCode !== 0) {
        const stderrText = await new Response(proc.stderr).text();
        throw new Error(`编译 Apple 原生转写器失败：${stderrText.trim().slice(0, 300)}`);
      }
      renameSync(tmpBinPath, binPath);
      return binPath;
    } catch (err) {
      try {
        if (existsSync(tmpBinPath)) unlinkSync(tmpBinPath);
      } catch {
        // 忽略临时文件清理异常
      }
      throw err;
    }
  })().finally(() => {
    compileHelperInFlight.delete(binPath);
  });
  compileHelperInFlight.set(binPath, compileTask);
  return compileTask;
}

async function defaultRunAppleSpeech(
  audioPath: string,
  language: string,
  swiftSourcePath: string,
  cacheDir: string,
): Promise<PodcastTranscriptEngineResult> {
  const binPath = await compileAppleSpeechHelperIfNeeded(swiftSourcePath, cacheDir);
  const proc = Bun.spawn([binPath, audioPath, language], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdoutText, stderrText, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  let parsed: Record<string, unknown> | null = null;
  const trimmedOut = stdoutText.trim();
  if (trimmedOut) {
    try {
      parsed = JSON.parse(trimmedOut) as Record<string, unknown>;
    } catch {
      const lastLine = trimmedOut.split(/\r?\n/).pop() ?? "";
      try {
        parsed = JSON.parse(lastLine) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }
  }
  if (exitCode !== 0 || !parsed || parsed.ok !== true) {
    const errMsg =
      (parsed && typeof parsed.error === "string" && parsed.error) ||
      stderrText.trim() ||
      `Apple Speech 转写器退出码 ${exitCode}`;
    throw new Error(errMsg);
  }
  const rawSegs = Array.isArray(parsed.segments) ? parsed.segments : [];
  const segments: MusicPodcastTranscriptSegment[] = [];
  for (const item of rawSegs) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    segments.push({
      startSec: Number(rec.startSec ?? 0),
      endSec: Number(rec.endSec ?? 0),
      text: String(rec.text ?? ""),
    });
  }
  return {
    engine: typeof parsed.engine === "string" ? parsed.engine : "apple_speech",
    language: typeof parsed.language === "string" ? parsed.language : language,
    segments: normalizeSegments(segments),
    fullText: typeof parsed.fullText === "string" ? parsed.fullText : undefined,
  };
}

/**
 * 播客离线转写管理器（Spec 13 §7.4）：
 * - 三层转写策略：Tier 1 缓存 / 网易云 voice_lyric -> Tier 2 Apple SpeechAnalyzer (macOS 26+) -> Tier 3 可选外部 STT / 优雅降级；
 * - 单飞锁（Single-Flight）：同一 programId 并发触发只跑一次；
 * - 异步状态机（pending / running / ready / failed）+ 时长（<= 3h）与体积（<= 200MB）硬防护。
 */
export class DefaultPodcastTranscriber implements PodcastTranscriber {
  private readonly store: ResidentMusicStore;
  private readonly platform: NodeJS.Platform;
  private readonly darwinRelease: string;
  private readonly swiftSourcePath: string;
  private readonly cacheDir: string;
  private readonly maxDurationSec: number;
  private readonly maxBytes: number;
  private readonly downloadTimeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly runAppleSpeechFn: (audioPath: string, language: string) => Promise<PodcastTranscriptEngineResult>;
  private readonly externalStt?: (audioPath: string, language: string) => Promise<PodcastTranscriptEngineResult | null>;

  private readonly jobs = new Map<string, PodcastTranscriptStatus>();
  private readonly inFlight = new Map<string, Promise<PodcastTranscriptStatus>>();

  constructor(store: ResidentMusicStore, deps: PodcastTranscriberDeps = {}) {
    this.store = store;
    this.platform = deps.platform ?? process.platform;
    this.darwinRelease = deps.darwinRelease ?? os.release();
    this.swiftSourcePath =
      deps.swiftSourcePath ?? path.join(import.meta.dir, "apple_speech_helper.swift");
    this.cacheDir =
      deps.cacheDir ?? path.join(os.tmpdir(), "psyber-apple-speech-cache");
    this.maxDurationSec = deps.maxDurationSec ?? PODCAST_TRANSCRIBE_MAX_DURATION_SEC;
    this.maxBytes = deps.maxBytes ?? PODCAST_TRANSCRIBE_MAX_BYTES;
    this.downloadTimeoutMs = deps.downloadTimeoutMs ?? PODCAST_TRANSCRIBE_DOWNLOAD_TIMEOUT_MS;
    this.fetchFn = deps.fetchFn ?? fetch;
    this.runAppleSpeechFn =
      deps.runAppleSpeech ??
      ((audioPath, language) =>
        defaultRunAppleSpeech(audioPath, language, this.swiftSourcePath, this.cacheDir));
    this.externalStt = deps.externalStt;
  }

  getStatus(programId: string): PodcastTranscriptStatus {
    const cleanId = programId.trim();
    if (this.inFlight.has(cleanId)) {
      const active = this.jobs.get(cleanId);
      if (active) {
        return { ...active };
      }
      return { programId: cleanId, status: "running" };
    }
    const cached = this.store.getTranscript(cleanId);
    if (cached) {
      return {
        programId: cleanId,
        status: "ready",
        engine: cached.engine,
        language: cached.language,
        progress: 1,
        transcript: cached,
      };
    }
    const existing = this.jobs.get(cleanId);
    if (existing) {
      return { ...existing };
    }
    return {
      programId: cleanId,
      status: "pending",
    };
  }

  startTranscription(req: PodcastTranscribeRequest): PodcastTranscriptStatus {
    const cleanId = req.programId.trim();
    if (!req.force) {
      const cached = this.store.getTranscript(cleanId);
      if (cached) {
        const ready: PodcastTranscriptStatus = {
          programId: cleanId,
          status: "ready",
          engine: cached.engine,
          language: cached.language,
          progress: 1,
          transcript: cached,
        };
        this.jobs.set(cleanId, ready);
        return ready;
      }
    }
    const active = this.inFlight.get(cleanId);
    if (active) {
      return this.jobs.get(cleanId) ?? { programId: cleanId, status: "running" };
    }
    const initial: PodcastTranscriptStatus = {
      programId: cleanId,
      status: "running",
      language: req.language?.trim() || "zh-CN",
      progress: 0.05,
    };
    this.jobs.set(cleanId, initial);
    const task = this.executePipeline(req).finally(() => {
      this.inFlight.delete(cleanId);
    });
    this.inFlight.set(cleanId, task);
    return initial;
  }

  async ensureTranscript(req: PodcastTranscribeRequest): Promise<PodcastTranscriptStatus> {
    const cleanId = req.programId.trim();
    if (!req.force) {
      const cached = this.store.getTranscript(cleanId);
      if (cached) {
        const ready: PodcastTranscriptStatus = {
          programId: cleanId,
          status: "ready",
          engine: cached.engine,
          language: cached.language,
          progress: 1,
          transcript: cached,
        };
        this.jobs.set(cleanId, ready);
        return ready;
      }
    }
    const existing = this.inFlight.get(cleanId);
    if (existing) {
      return existing;
    }
    this.startTranscription(req);
    const running = this.inFlight.get(cleanId);
    if (running) {
      return running;
    }
    return this.getStatus(cleanId);
  }

  private async executePipeline(
    req: PodcastTranscribeRequest,
  ): Promise<PodcastTranscriptStatus> {
    const cleanId = req.programId.trim();
    const language = req.language?.trim() || "zh-CN";
    const source = cleanId.includes(":") ? cleanId.split(":")[0] || "netease_dj" : "netease_dj";

    try {
      // Tier 1：检查缓存 & 网易云自带 voice_lyric
      if (!req.force) {
        const cached = this.store.getTranscript(cleanId);
        if (cached) {
          return this.markReady(cleanId, cached);
        }
      }
      if (req.fetchVoiceLyric) {
        try {
          const voiceLyric = await req.fetchVoiceLyric();
          if (voiceLyric && voiceLyric.length > 0) {
            const segments = normalizeSegments(voiceLyric);
            if (segments.length > 0) {
              const saved = this.store.saveTranscript({
                programId: cleanId,
                source,
                engine: "netease_voice_lyric",
                language,
                segments,
              });
              return this.markReady(cleanId, saved);
            }
          }
        } catch {
          // 网易云未提供歌词时无声落到 Tier 2
        }
      }

      const canAppleSpeech = isAppleSpeechAnalyzerSupported(this.platform, this.darwinRelease);
      if (!canAppleSpeech && !this.externalStt) {
        return this.markFailed(
          cleanId,
          "当前运行环境不支持 macOS 26+ Apple 原生离线转写且未配置外部 STT，已降级为节目简介与音频片段收听模式",
        );
      }

      const program = await req.resolveProgram();
      if (!program) {
        return this.markFailed(cleanId, "未能解析到该播客单集信息");
      }
      if (program.requiresVip || !program.streamUrl) {
        return this.markFailed(
          cleanId,
          program.requiresVip
            ? "该播客单集为 VIP/付费受限音频，无法下载完整音频进行离线转写"
            : "未能获取到该播客单集的可用音频流",
        );
      }
      if (program.durationSec > this.maxDurationSec) {
        const hours = (program.durationSec / 3600).toFixed(1);
        return this.markFailed(
          cleanId,
          `单集时长 ${hours} 小时超出离线转写上限（3 小时），请改用音频片段收听`,
        );
      }

      this.jobs.set(cleanId, {
        programId: cleanId,
        status: "running",
        engine: canAppleSpeech ? "apple_speech" : "external_stt",
        language,
        progress: 0.25,
      });

      const tempFile = await this.downloadAudioWithGuardrail(program.streamUrl);
      try {
        this.jobs.set(cleanId, {
          programId: cleanId,
          status: "running",
          engine: canAppleSpeech ? "apple_speech" : "external_stt",
          language,
          progress: 0.55,
        });

        let engineResult: PodcastTranscriptEngineResult | null = null;
        if (canAppleSpeech) {
          engineResult = await this.runAppleSpeechFn(tempFile, language);
        } else if (this.externalStt) {
          engineResult = await this.externalStt(tempFile, language);
        }

        if (!engineResult || engineResult.segments.length === 0) {
          return this.markFailed(cleanId, "离线转写未识别出有效文本内容");
        }
        const saved = this.store.saveTranscript({
          programId: cleanId,
          source,
          engine: engineResult.engine,
          language: engineResult.language || language,
          segments: normalizeSegments(engineResult.segments),
          fullText: engineResult.fullText,
        });
        return this.markReady(cleanId, saved);
      } finally {
        try {
          if (existsSync(tempFile)) unlinkSync(tempFile);
        } catch {
          // 忽略临时文件清理异常
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.markFailed(cleanId, msg);
    }
  }

  private async downloadAudioWithGuardrail(streamUrl: string): Promise<string> {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(streamUrl);
    } catch {
      throw new Error("无效的播客音频地址");
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`不支持的播客音频协议：${parsedUrl.protocol}`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.downloadTimeoutMs);
    let tempPath: string | null = null;
    let fh: Awaited<ReturnType<typeof fsOpen>> | null = null;
    try {
      const res = await this.fetchFn(streamUrl, { signal: controller.signal });
      if (!res.ok) {
        throw new Error(`下载播客音频失败（HTTP ${res.status}）`);
      }
      const contentLengthHeader = res.headers.get("content-length");
      if (contentLengthHeader) {
        const expected = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(expected) && expected > this.maxBytes) {
          const mb = (expected / (1024 * 1024)).toFixed(1);
          throw new Error(`音频文件 ${mb} MB 超出离线转写上限（200 MB）`);
        }
      }
      mkdirSync(this.cacheDir, { recursive: true });
      const ext = inferAudioExt(streamUrl, res.headers.get("content-type"));
      tempPath = path.join(
        this.cacheDir,
        `podcast_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`,
      );
      fh = await fsOpen(tempPath, "w");
      let totalBytes = 0;
      if (res.body) {
        const reader = res.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            totalBytes += value.byteLength;
            if (totalBytes > this.maxBytes) {
              await reader.cancel().catch(() => {});
              throw new Error("音频文件体积超出离线转写上限（200 MB）");
            }
            await fh.write(value);
          }
        } finally {
          reader.releaseLock();
        }
      } else {
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.byteLength > this.maxBytes) {
          throw new Error("音频文件体积超出离线转写上限（200 MB）");
        }
        if (buf.byteLength > 0) {
          await fh.write(buf);
          totalBytes = buf.byteLength;
        }
      }
      await fh.close();
      fh = null;
      if (totalBytes === 0) {
        throw new Error("下载到的播客音频内容为空");
      }
      return tempPath;
    } catch (err) {
      if (fh) {
        await fh.close().catch(() => {});
      }
      if (tempPath) {
        try {
          if (existsSync(tempPath)) unlinkSync(tempPath);
        } catch {
          // 忽略临时文件清理异常
        }
      }
      if (controller.signal.aborted) {
        throw new Error("下载播客音频超时，请稍后重试");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private markReady(
    programId: string,
    transcript: MusicPodcastTranscriptItem,
  ): PodcastTranscriptStatus {
    const status: PodcastTranscriptStatus = {
      programId,
      status: "ready",
      engine: transcript.engine,
      language: transcript.language,
      progress: 1,
      transcript,
    };
    this.jobs.set(programId, status);
    return status;
  }

  private markFailed(programId: string, error: string): PodcastTranscriptStatus {
    const status: PodcastTranscriptStatus = {
      programId,
      status: "failed",
      error,
    };
    this.jobs.set(programId, status);
    return status;
  }
}
