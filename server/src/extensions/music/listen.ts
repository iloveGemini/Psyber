import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Clock } from "../../core/clock.ts";
import type { MediaStore } from "../../core/media.ts";
import type { AudioDigestClient } from "../../llm/audio_digest.ts";
import type { MediaModality, ResolvedModelCapabilities } from "../../llm/capabilities.ts";
import { normalizeAudioMimeType } from "../../llm/client.ts";
import type { MediaDigestClient } from "../../llm/media_digest.ts";
import {
  executeModalityRoute,
  synthesizeLegacyCapabilities,
} from "../../llm/modality_router.ts";
import { withTimeoutSignal } from "../../llm/router.ts";
import type { ToolRegistry } from "../../tools/registry.ts";
import { parseLrcLines } from "./lyrics.ts";
import type { MusicService } from "./service.ts";
import { MusicError, type MusicTrack } from "./types.ts";

/** 单次整首聆听送往模型与落盘媒体仓的音频字节上限（15 MB，兼顾 Gemini 20 MB inlineData 上限与 base64 膨胀） */
export const MAX_MUSIC_LISTEN_BYTES = 15 * 1024 * 1024;
/** 本地无损/超大音频触发自动轻量压缩的阈值（12 MB） */
const LOCAL_TRANSCODE_THRESHOLD_BYTES = 12 * 1024 * 1024;
/** 允许参与本地转码的原始音频文件上限（120 MB，防止恶意超大文件拖垮磁盘/进程） */
const MAX_LOCAL_RAW_FILE_BYTES = 120 * 1024 * 1024;
/** 播客片段回落下载的原始音频体积上限（100 MB，仅在远程直接切片不可用时用于下载后裁剪） */
const MAX_PODCAST_CLIP_RAW_BYTES = 100 * 1024 * 1024;
/** 单首曲目时长硬护栏（12 分钟；屏蔽 1 小时播客/合集，覆盖常规与偏长曲目） */
export const MAX_MUSIC_LISTEN_DURATION_SEC = 12 * 60;
/** 远程音频拉取超时（毫秒） */
const AUDIO_DOWNLOAD_TIMEOUT_MS = 30_000;
/** 附带给模型的最大歌词字数 */
const MAX_LYRICS_CHARS = 4_000;

export interface MusicListenToolDeps {
  media: MediaStore;
  clock: Clock;
  /** 动态读取当前主对话模型的三层能力视图（Spec 11） */
  getChatCapabilities?: () => ResolvedModelCapabilities | null;
  /** 动态读取前台同步代理解析槽位的能力视图（digest -> 显式 memory_task） */
  getSyncProxyCapabilities?: (modality: MediaModality) => ResolvedModelCapabilities | null;
  /** 统一多模态摘要客户端（优先使用） */
  mediaDigestClient?: MediaDigestClient;
  /** 向下兼容：动态判断当前主对话模型是否支持直接聆听音频原声 */
  supportsAudioInput?: () => boolean;
  /** 向下兼容：主模型不支持直听音频时，按整首音乐模式走音频理解摘要通道 */
  audioDigestClient?: AudioDigestClient;
  promptsDir?: string;
  /** 可选自定义 fetch，供单测离线拦截外部音频下载 */
  fetchImpl?: typeof fetch;
  /** 可选自定义轻量转码器（默认在 macOS 尝试 afconvert，其次 ffmpeg） */
  transcodeImpl?: (
    inputPath: string,
    signal?: AbortSignal,
  ) => Promise<{ bytes: Uint8Array; mimeType: string } | null>;
  /** 可选自定义时间段切片器（默认走 ffmpeg 按 startSec/durationSec 切出 96k AAC .m4a） */
  clipImpl?: (
    input: { filePath?: string; remoteUrl?: string; bytes?: Uint8Array; mimeType?: string },
    startSec: number,
    durationSec: number,
    signal?: AbortSignal,
  ) => Promise<{ bytes: Uint8Array; mimeType: string } | null>;
}

function inferAudioMimeType(
  contentType: string | null | undefined,
  urlOrPath: string,
  audioTypeHint?: string,
): string {
  const ct = (contentType || "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (ct.startsWith("audio/")) {
    return normalizeAudioMimeType(ct);
  }
  const hint = (audioTypeHint || "").trim().toLowerCase();
  if (hint === "mp3") return "audio/mpeg";
  if (hint === "m4a" || hint === "mp4") return "audio/mp4";
  if (hint === "aac") return "audio/aac";
  if (hint === "ogg") return "audio/ogg";
  if (hint === "wav") return "audio/wav";
  if (hint === "flac") return "audio/flac";

  const cleanPath = urlOrPath.split("?")[0]?.toLowerCase() ?? "";
  if (cleanPath.endsWith(".mp3")) return "audio/mpeg";
  if (cleanPath.endsWith(".m4a") || cleanPath.endsWith(".mp4")) return "audio/mp4";
  if (cleanPath.endsWith(".aac")) return "audio/aac";
  if (cleanPath.endsWith(".ogg")) return "audio/ogg";
  if (cleanPath.endsWith(".wav")) return "audio/wav";
  if (cleanPath.endsWith(".flac")) return "audio/flac";
  return "audio/mpeg";
}

function formatDurationLabel(sec?: number): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return "未知时长";
  const rounded = Math.round(sec);
  const h = Math.floor(rounded / 3600);
  const m = Math.floor((rounded % 3600) / 60);
  const s = rounded % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}

const PODCAST_TRANSCRIPT_PAGE_CHARS = 4_000;

function formatPodcastTranscriptSlice(
  segments: Array<{ startSec: number; endSec: number; text: string }>,
  opts: { startSec: number | null; durationSec: number | null; page: number },
): {
  text: string;
  page: number;
  totalPages: number;
  lastEndSec: number;
  prevPageEndSec: number;
  matchedCount: number;
} {
  let filtered = segments;
  if (opts.startSec !== null) {
    const winEnd = opts.startSec + (opts.durationSec ?? 600);
    filtered = segments.filter((seg) => seg.endSec >= opts.startSec! && seg.startSec <= winEnd);
  }
  if (filtered.length === 0) {
    return {
      text: "",
      page: 1,
      totalPages: 1,
      lastEndSec: opts.startSec ?? 0,
      prevPageEndSec: 0,
      matchedCount: 0,
    };
  }
  const formattedLines = filtered.map(
    (seg) => `[${formatDurationLabel(seg.startSec)}] ${seg.text}`,
  );
  const pages: Array<{ lines: string[]; lastEndSec: number }> = [];
  let curLines: string[] = [];
  let curChars = 0;
  let curLastEnd = 0;
  for (let i = 0; i < formattedLines.length; i++) {
    const line = formattedLines[i]!;
    const endSec = filtered[i]!.endSec;
    if (curLines.length > 0 && curChars + line.length + 1 > PODCAST_TRANSCRIPT_PAGE_CHARS) {
      pages.push({ lines: curLines, lastEndSec: curLastEnd });
      curLines = [];
      curChars = 0;
    }
    curLines.push(line);
    curChars += line.length + 1;
    curLastEnd = Math.max(curLastEnd, Math.round(endSec));
  }
  if (curLines.length > 0) {
    pages.push({ lines: curLines, lastEndSec: curLastEnd });
  }
  const totalPages = Math.max(1, pages.length);
  const safePage = Math.max(1, Math.min(totalPages, opts.page));
  const picked = pages[safePage - 1]!;
  const prevPageEndSec = safePage > 1 ? pages[safePage - 2]!.lastEndSec : 0;
  return {
    text: picked.lines.join("\n"),
    page: safePage,
    totalPages,
    lastEndSec: picked.lastEndSec,
    prevPageEndSec,
    matchedCount: filtered.length,
  };
}

export function formatCleanLyrics(lrcText?: string, maxChars = MAX_LYRICS_CHARS): string | null {
  if (!lrcText || !lrcText.trim()) return null;
  const parsed = parseLrcLines(lrcText);
  let text =
    parsed.length > 0
      ? parsed.map((line) => line.text).join("\n")
      : lrcText
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .join("\n");
  text = text.trim();
  if (!text) return null;
  if (text.length > maxChars) {
    return `${text.slice(0, maxChars - 1)}…`;
  }
  return text;
}

export function formatWindowedLyrics(
  lrcText: string | undefined,
  startSec: number,
  endSec: number,
): string | null {
  if (!lrcText || !lrcText.trim()) return null;
  const parsed = parseLrcLines(lrcText);
  if (parsed.length === 0) return formatCleanLyrics(lrcText, 800);
  const winStart = Math.max(0, startSec - 5);
  const winEnd = endSec + 5;
  const matched = parsed.filter((line) => line.timeSec >= winStart && line.timeSec <= winEnd);
  if (matched.length === 0) return null;
  return matched
    .map((line) => `[${formatDurationLabel(line.timeSec)}] ${line.text}`)
    .join("\n");
}

async function fetchAudioBytesWithLimit(
  url: string,
  opts: {
    fetchImpl: typeof fetch;
    signal?: AbortSignal;
    maxBytes: number;
    timeoutMs?: number;
    audioTypeHint?: string;
  },
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const { signal, cleanup } = withTimeoutSignal(opts.signal, opts.timeoutMs ?? AUDIO_DOWNLOAD_TIMEOUT_MS);
  try {
    const res = await opts.fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      signal,
    });
    if (!res.ok) {
      throw new Error(`AUDIO_HTTP_${res.status}`);
    }
    const contentLength = Number(res.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > opts.maxBytes) {
      throw new Error("AUDIO_TOO_LARGE");
    }

    const mimeType = inferAudioMimeType(res.headers.get("content-type"), url, opts.audioTypeHint);
    if (!res.body) {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength === 0) throw new Error("AUDIO_EMPTY");
      if (buf.byteLength > opts.maxBytes) throw new Error("AUDIO_TOO_LARGE");
      return { bytes: buf, mimeType };
    }

    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > opts.maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("AUDIO_TOO_LARGE");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    if (total === 0) throw new Error("AUDIO_EMPTY");
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return { bytes: merged, mimeType };
  } finally {
    cleanup();
  }
}

async function defaultTranscodeLocalAudioToAac(
  inputPath: string,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  const tmpOut = path.join(
    os.tmpdir(),
    `psyber-music-${crypto.randomBytes(6).toString("hex")}.m4a`,
  );
  const runCmd = async (cmd: string[]): Promise<boolean> => {
    try {
      const proc = Bun.spawn(cmd, {
        stdout: "ignore",
        stderr: "ignore",
      });
      const onAbort = () => {
        try {
          proc.kill();
        } catch {
          // 忽略已退出
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const code = await proc.exited;
        return code === 0 && !signal?.aborted;
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    } catch {
      return false;
    }
  };

  try {
    let ok = false;
    if (process.platform === "darwin") {
      ok = await runCmd([
        "afconvert",
        "-f",
        "m4af",
        "-d",
        "aac",
        "-b",
        "96000",
        inputPath,
        tmpOut,
      ]);
    }
    if (!ok && !signal?.aborted) {
      ok = await runCmd([
        "ffmpeg",
        "-y",
        "-i",
        inputPath,
        "-vn",
        "-c:a",
        "aac",
        "-b:a",
        "96k",
        tmpOut,
      ]);
    }
    if (!ok) return null;
    const bytes = new Uint8Array(await fs.readFile(tmpOut));
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_MUSIC_LISTEN_BYTES) {
      return null;
    }
    return { bytes, mimeType: "audio/mp4" };
  } catch {
    return null;
  } finally {
    await fs.unlink(tmpOut).catch(() => {});
  }
}

async function defaultClipAudioSegment(
  input: { filePath?: string; remoteUrl?: string; bytes?: Uint8Array; mimeType?: string },
  startSec: number,
  durationSec: number,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
  if (signal?.aborted) return null;
  const uid = crypto.randomBytes(6).toString("hex");
  const tmpOut = path.join(os.tmpdir(), `psyber-music-clip-${uid}.m4a`);
  let tmpIn: string | null = null;
  try {
    let sourcePath = input.filePath;
    if (!sourcePath && input.remoteUrl) {
      try {
        const u = new URL(input.remoteUrl);
        if (u.protocol === "http:" || u.protocol === "https:") {
          sourcePath = input.remoteUrl;
        }
      } catch {
        // 无效 URL 时跳过远程切片
      }
    }
    if (!sourcePath && input.bytes) {
      const ext =
        input.mimeType === "audio/mp4"
          ? ".m4a"
          : input.mimeType === "audio/flac"
            ? ".flac"
            : input.mimeType === "audio/wav"
              ? ".wav"
              : ".mp3";
      tmpIn = path.join(os.tmpdir(), `psyber-music-src-${uid}${ext}`);
      await fs.writeFile(tmpIn, input.bytes);
      sourcePath = tmpIn;
    }
    if (!sourcePath) return null;

    const proc = Bun.spawn(
      [
        "ffmpeg",
        "-y",
        "-ss",
        String(Math.max(0, Number(startSec.toFixed(2)))),
        "-t",
        String(Math.max(5, Math.min(60, Number(durationSec.toFixed(2))))),
        "-i",
        sourcePath,
        "-vn",
        "-c:a",
        "aac",
        "-b:a",
        "96k",
        tmpOut,
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    const onAbort = () => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const code = await Promise.race([
        proc.exited,
        new Promise<number>((resolve) => {
          timer = setTimeout(() => {
            onAbort();
            resolve(-1);
          }, 25_000);
        }),
      ]);
      if (code !== 0) return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }

    const bytes = new Uint8Array(await fs.readFile(tmpOut));
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_MUSIC_LISTEN_BYTES) {
      return null;
    }
    return { bytes, mimeType: "audio/mp4" };
  } catch {
    return null;
  } finally {
    await fs.unlink(tmpOut).catch(() => {});
    if (tmpIn) {
      await fs.unlink(tmpIn).catch(() => {});
    }
  }
}

/**
 * 注册 Tier 3 音乐聆听与回溯工具 `music_listen`：
 * - 默认在服务端拉取整首歌曲（网易云优先 standard 128k MP3，本地曲库按需轻量转码），绝不抢占或吵响用户播放器；
 * - 支持传入 `recent_sec`（5..60）按唱片角当前实时播放进度回溯刚刚播过的那一段，或传入 `start_sec` + `duration_sec` 精准听某段副歌/间奏；
 * - 音频落盘 MediaStore 保留 `media:<hash>`，支持前端回放与后续 `view_media` 重听；
 * - 整首听完网易云曲目后自动在音乐架子为 `resident` 记一条听过（短片段回溯不重复刷计次）。
 */
export function registerMusicListenTool(
  registry: ToolRegistry,
  service: MusicService,
  deps: MusicListenToolDeps,
): void {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const transcodeImpl = deps.transcodeImpl ?? defaultTranscodeLocalAudioToAac;
  const clipImpl = deps.clipImpl ?? defaultClipAudioSegment;

  registry.register({
    name: "music_listen",
    tier: 3,
    security: "auto",
    description:
      "自己戴耳机静静听完一整首歌或播客单集（无需对方开启播放器，也不会改动唱片角正在播的音乐），或回溯正在播的刚刚那一段/指定段落。播客（netease_dj:*）默认 mode='transcript' 通过离线转写返回带时间戳的文字稿（可翻页或按 start_sec/duration_sec 定位），传入 mode='audio' 可直接听指定片段的原声。",
    tags: [
      "music",
      "song",
      "podcast",
      "transcript",
      "listen",
      "audio",
      "hear",
      "track",
      "clip",
      "rewind",
      "听歌",
      "听播客",
      "播客文稿",
      "听一整首",
      "回溯",
      "刚刚那段",
      "副歌",
      "聆听",
      "原声",
      "旋律",
      "音乐",
      "唱片",
    ],
    parameters: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "要听的曲目或播客单集 ID（如 netease:12345、netease_dj:67890 或 local:xxx）",
        },
        query: {
          type: "string",
          description: "未传 id 时按歌名或歌手关键词搜索并听首条匹配曲目",
        },
        mode: {
          type: "string",
          enum: ["transcript", "audio"],
          description: "播客聆听模式：transcript（默认，读离线转写带时间戳文稿）或 audio（亲耳听原声片段）",
        },
        page: {
          type: "integer",
          description: "可选：播客文稿翻页页码（≥1，默认 1）",
        },
        recent_sec: {
          type: "integer",
          description: "可选：仅回溯唱片角当前正在播内容「刚刚播过的最近 N 秒」（5~60 秒），省略则听整首",
        },
        start_sec: {
          type: "integer",
          description: "可选：指定从第几秒开始切片聆听或定位播客文稿（≥0，配合 duration_sec 使用）",
        },
        duration_sec: {
          type: "integer",
          description: "可选：配合 start_sec 使用的时长（音频切片 5~60 秒，默认 20 秒；文稿模式为时间窗秒数）",
        },
      },
    },
    execute: async (args, ctx) => {
      if (!service.getMusicConfig().enabled) {
        return { ok: false, output: "唱片角功能未开启，暂时无法拉取歌曲音频。" };
      }

      const rawId = typeof args.id === "string" ? args.id.trim() : "";
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const rawMode = typeof args.mode === "string" ? args.mode.trim().toLowerCase() : "";
      const rawPage =
        typeof args.page === "number" && Number.isFinite(args.page)
          ? Math.max(1, Math.floor(args.page))
          : 1;
      const rawRecentSec =
        typeof args.recent_sec === "number" && Number.isFinite(args.recent_sec)
          ? Math.max(5, Math.min(60, Math.round(args.recent_sec)))
          : null;
      const rawStartSec =
        typeof args.start_sec === "number" && Number.isFinite(args.start_sec)
          ? Math.max(0, Math.floor(args.start_sec))
          : null;
      const rawClipDurationSec =
        typeof args.duration_sec === "number" && Number.isFinite(args.duration_sec)
          ? Math.max(5, Math.min(60, Math.round(args.duration_sec)))
          : 20;
      const rawTranscriptWindowSec =
        typeof args.duration_sec === "number" && Number.isFinite(args.duration_sec)
          ? Math.max(30, Math.min(3600, Math.round(args.duration_sec)))
          : null;

      const playbackState = service.getState();
      let targetId = "";
      let metaHint: MusicTrack | null = null;

      if (rawId) {
        if (service.isKnownTrack(rawId)) {
          targetId = rawId;
          metaHint = service.getKnownTrack(rawId);
        } else if (/^(netease|netease_dj):\d+$/.test(rawId)) {
          targetId = rawId;
        } else {
          return {
            ok: false,
            output: `还不认识曲目 ID「${rawId}」，请先用 music_search 或 music_playlist 搜索确认，或直接传 query 关键词。`,
          };
        }
      } else if (query) {
        let found: MusicTrack[];
        try {
          found = await service.search(query, "all", 5);
        } catch (err) {
          const msg = err instanceof MusicError ? err.message : "搜歌失败";
          return { ok: false, output: `搜索「${query}」时遇到问题：${msg}` };
        }
        if (found.length === 0) {
          return { ok: false, output: `没有搜到和「${query}」相关的歌曲，换个关键词试试？` };
        }
        targetId = found[0]!.id;
        metaHint = found[0]!;
      } else {
        const cur = playbackState.currentTrack;
        if (!cur) {
          return {
            ok: false,
            output: "唱片角当前没有正在播放的歌曲，请传入 id 或 query 指定想听的歌。",
          };
        }
        targetId = cur.id;
        metaHint = cur;
      }

      let track: MusicTrack | null = null;
      let audioBytes: Uint8Array | null = null;
      let audioMimeType = "audio/mpeg";
      let localSourcePath: string | undefined;
      let localFileSize = 0;
      let localRawMimeType = "";
      let isTrial = false;
      let trialDurationSec: number | undefined;

      const loadFullLocalAudio = async (): Promise<
        { ok: true; bytes: Uint8Array; mimeType: string } | { ok: false; error: string }
      > => {
        if (!localSourcePath) {
          return { ok: false, error: "本地音频路径缺失，无法读取。" };
        }
        const needsTranscode =
          localFileSize > LOCAL_TRANSCODE_THRESHOLD_BYTES ||
          localRawMimeType === "audio/flac" ||
          localRawMimeType === "audio/wav";
        if (needsTranscode) {
          const transcoded = await transcodeImpl(localSourcePath, ctx.signal);
          if (transcoded) {
            return { ok: true, bytes: transcoded.bytes, mimeType: transcoded.mimeType };
          }
        }
        if (localFileSize > MAX_MUSIC_LISTEN_BYTES) {
          const title = track?.title ?? targetId;
          return {
            ok: false,
            error: `本地歌曲《${title}》体积较大（${(localFileSize / (1024 * 1024)).toFixed(1)} MB）且未能自动压成轻量格式，暂无法直接送入模型聆听。`,
          };
        }
        return {
          ok: true,
          bytes: new Uint8Array(await fs.readFile(localSourcePath)),
          mimeType: normalizeAudioMimeType(localRawMimeType),
        };
      };

      const isPodcast = targetId.startsWith("netease_dj:");
      // 播客双层听感：默认 transcript（离线转写文稿），显式传 mode='audio' 时走原声片段聆听
      if (isPodcast && rawMode !== "audio") {
        let podcastMeta = metaHint;
        if (!podcastMeta || !podcastMeta.description) {
          try {
            const detail = await service.getPodcastProgramDetail(targetId);
            if (detail) {
              podcastMeta = {
                id: detail.id,
                source: detail.source,
                title: detail.title,
                artist: detail.host || detail.radioTitle || "播客",
                ...(detail.radioTitle ? { album: detail.radioTitle } : {}),
                ...(detail.coverUrl ? { coverUrl: detail.coverUrl } : {}),
                ...(detail.durationSec > 0 ? { durationSec: detail.durationSec } : {}),
                resourceType: "program",
                radioId: detail.radioId,
                ...(detail.mainTrackId ? { mainTrackId: detail.mainTrackId } : {}),
                ...(detail.description ? { description: detail.description } : {}),
              };
            }
          } catch {
            // 详情拉取失败不阻断转写流程
          }
        }

        const transcriptStatus = await service.ensurePodcastTranscript(targetId);
        const podcastTrack: MusicTrack = podcastMeta ?? {
          id: targetId,
          source: "netease_dj",
          title: targetId,
          artist: "播客",
          resourceType: "program",
        };
        service.rememberTracks([podcastTrack]);

        if (transcriptStatus.status === "ready" && transcriptStatus.transcript) {
          const slice = formatPodcastTranscriptSlice(transcriptStatus.transcript.segments, {
            startSec: rawStartSec,
            durationSec: rawTranscriptWindowSec,
            page: rawPage,
          });
          let reachedTranscriptEnd = false;
          let progressSaved = false;
          if (service.resident) {
            try {
              const existingProg = service.getPodcastProgress("resident", targetId);
              // 空文稿或跳读末页不误标已听完；多页文稿须已读到上一页末尾才算顺序读完
              reachedTranscriptEnd =
                rawStartSec === null &&
                slice.matchedCount > 0 &&
                slice.page === slice.totalPages &&
                (slice.totalPages === 1 ||
                  (existingProg !== null && existingProg.positionSec >= slice.prevPageEndSec));
              service.savePodcastProgress({
                actor: "resident",
                programId: targetId,
                radioId: podcastTrack.radioId,
                positionSec: slice.lastEndSec,
                durationSec: podcastTrack.durationSec,
                ...(reachedTranscriptEnd ? { completed: true } : {}),
              });
              progressSaved = true;
            } catch {
              // 进度写入失败不阻断返回，且不向 history 写入兜底记录以免被误标已听完
            }
          }
          // 仅在读完或进度行已落盘（或无 resident store）时记收听历史，防历史兜底误标已听完
          service.recordResidentListen(podcastTrack, {
            recordHistory: reachedTranscriptEnd || progressSaved || !service.resident,
          });
          const header = [
            `播客：${podcastTrack.artist} - 《${podcastTrack.title}》${podcastTrack.album ? `（节目《${podcastTrack.album}》）` : ""}`,
            `时长：${formatDurationLabel(podcastTrack.durationSec)} · 文稿来源：${transcriptStatus.transcript.engine}（第 ${slice.page}/${slice.totalPages} 页）`,
          ];
          if (podcastTrack.description && slice.page === 1) {
            header.push(`节目简介：${podcastTrack.description.slice(0, 400)}`);
          }
          header.push(
            slice.text
              ? `\n带时间戳文稿：\n${slice.text}`
              : "\n（指定时间窗内无匹配文稿段落，可调整 start_sec 或省略时间窗查看全文。）",
          );
          if (slice.page < slice.totalPages) {
            header.push(`\n提示：还有后续内容，可传 page=${slice.page + 1} 继续阅读，或传 mode="audio" + start_sec/duration_sec 亲耳听某段原声。`);
          } else {
            header.push("\n提示：如需感受语气与笑声，可传 mode=\"audio\" + start_sec/duration_sec 亲耳听指定片段原声。");
          }
          return {
            ok: true,
            output: header.join("\n"),
            previewLabel: `读了播客《${podcastTrack.title}》文稿`,
          };
        }

        const fallbackLines = [
          `播客：${podcastTrack.artist} - 《${podcastTrack.title}》${podcastTrack.album ? `（节目《${podcastTrack.album}》）` : ""}`,
          `离线文稿暂不可用：${transcriptStatus.error ?? "转写未完成"}`,
        ];
        if (podcastTrack.description) {
          fallbackLines.push(`节目简介：${podcastTrack.description}`);
        }
        fallbackLines.push(
          `可改用 music_listen(id="${targetId}", mode="audio", start_sec=0, duration_sec=60) 亲耳听指定片段原声。`,
        );
        return { ok: true, output: fallbackLines.join("\n") };
      }

      // 是否属于片段回溯/指定段落模式
      const wantRecent = rawRecentSec !== null;
      const wantExplicitSlice = !wantRecent && rawStartSec !== null;
      const wantClip = wantRecent || wantExplicitSlice;

      try {
        if (targetId.startsWith("local:")) {
          const [localFile, resolved] = await Promise.all([
            service.local.resolveLocalFile(targetId),
            service.local.resolveTrack(targetId),
          ]);
          if (!localFile || !resolved) {
            return { ok: false, output: `在本地曲库里找不到曲目 ${targetId}。` };
          }
          if (localFile.size > MAX_LOCAL_RAW_FILE_BYTES) {
            return {
              ok: false,
              output: `本地歌曲《${resolved.title}》文件过大（${(localFile.size / (1024 * 1024)).toFixed(1)} MB），超出单次聆听上限。`,
            };
          }
          track = resolved;
          localSourcePath = localFile.filePath;
          localFileSize = localFile.size;
          localRawMimeType = localFile.mimeType;
          audioMimeType = normalizeAudioMimeType(localFile.mimeType);
          if (!wantClip) {
            const fullLocal = await loadFullLocalAudio();
            if (!fullLocal.ok) {
              return { ok: false, output: fullLocal.error };
            }
            audioBytes = fullLocal.bytes;
            audioMimeType = fullLocal.mimeType;
          }
        } else if (isPodcast) {
          const resolved = await service.resolveTrack(targetId, metaHint);
          if (!resolved.streamUrl) {
            return { ok: false, output: `暂时拿不到播客 ${targetId} 的音频播放地址。` };
          }
          track = resolved;
          isTrial = Boolean(resolved.isTrial);
          if (!isTrial && !wantClip && track.durationSec && track.durationSec > MAX_MUSIC_LISTEN_DURATION_SEC) {
            return {
              ok: false,
              output: `播客《${track.title}》时长约 ${formatDurationLabel(track.durationSec)}，超过单次全集原声直听上限（${Math.floor(MAX_MUSIC_LISTEN_DURATION_SEC / 60)} 分钟）。请改用 mode="transcript" 阅读完整转写文稿，或传入 start_sec 与 duration_sec 听指定原声片段。`,
            };
          }
          // 播客片段模式下，优先在下方通过 ffmpeg 远程 Range seek 直接切片；仅在无远程切片或注入测试 fetch 时才先拉流
          if (!wantClip || deps.fetchImpl) {
            const downloaded = await fetchAudioBytesWithLimit(resolved.streamUrl, {
              fetchImpl,
              signal: ctx.signal,
              maxBytes: wantClip ? MAX_PODCAST_CLIP_RAW_BYTES : MAX_MUSIC_LISTEN_BYTES,
            });
            audioBytes = downloaded.bytes;
            audioMimeType = downloaded.mimeType;
          }
        } else {
          const listenResolved = await service.netease.resolveTrackForListen(targetId, metaHint);
          if (!listenResolved || !listenResolved.track.streamUrl) {
            return { ok: false, output: `暂时拿不到曲目 ${targetId} 的音频播放地址。` };
          }
          track = listenResolved.track;
          isTrial = listenResolved.isTrial;
          trialDurationSec = listenResolved.trialDurationSec;

          if (!isTrial && !wantClip && track.durationSec && track.durationSec > MAX_MUSIC_LISTEN_DURATION_SEC) {
            return {
              ok: false,
              output: `《${track.title}》时长约 ${formatDurationLabel(track.durationSec)}，超过单次全曲直听上限（${Math.floor(MAX_MUSIC_LISTEN_DURATION_SEC / 60)} 分钟），暂不整首下载。`,
            };
          }

          const streamUrl = listenResolved.track.streamUrl;
          const downloaded = await fetchAudioBytesWithLimit(streamUrl, {
            fetchImpl,
            signal: ctx.signal,
            maxBytes: MAX_MUSIC_LISTEN_BYTES,
            audioTypeHint: listenResolved.audioType,
          });
          audioBytes = downloaded.bytes;
          audioMimeType = downloaded.mimeType;
        }
      } catch (err) {
        if (ctx.signal?.aborted) {
          return { ok: false, output: "本次听歌已取消。" };
        }
        if (err instanceof MusicError) {
          return { ok: false, output: err.message };
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === "AUDIO_TOO_LARGE") {
          return {
            ok: false,
            output: `这首歌的音频文件超过 ${Math.round(MAX_MUSIC_LISTEN_BYTES / (1024 * 1024))} MB 上限，暂无法整首送入模型聆听。`,
          };
        }
        return { ok: false, output: `拉取歌曲音频失败（${msg}），稍后再试。` };
      }

      if (!track) {
        return { ok: false, output: "未能读取到曲目信息。" };
      }

      let isClipped = false;
      let clipStartSec = 0;
      let clipEndSec = 0;
      let clipFallbackNote = "";

      if (wantClip) {
        const isCurrentTrack = playbackState.currentTrack?.id === track.id;
        const basePosSec = isCurrentTrack ? Math.max(0, Number(playbackState.positionSec ?? 0)) : 0;
        const elapsedSinceUpdateSec =
          isCurrentTrack && playbackState.isPlaying && playbackState.updatedAt > 0
            ? Math.max(0, Math.min(300, (deps.clock.now() - playbackState.updatedAt) / 1000))
            : 0;
        const estimatedPosSec = basePosSec + elapsedSinceUpdateSec;
        const maxTrackSec = isTrial
          ? (trialDurationSec ?? 30)
          : (track.durationSec && track.durationSec > 0 ? track.durationSec : undefined);
        const clampedCurrentPos =
          maxTrackSec !== undefined ? Math.min(maxTrackSec, estimatedPosSec) : estimatedPosSec;

        let reqDur = wantRecent ? rawRecentSec! : rawClipDurationSec;
        let reqStart = wantRecent
          ? Math.max(0, clampedCurrentPos - reqDur)
          : rawStartSec!;
        if (maxTrackSec !== undefined && reqStart >= maxTrackSec) {
          reqStart = Math.max(0, maxTrackSec - reqDur);
        }
        if (maxTrackSec !== undefined && reqStart + reqDur > maxTrackSec) {
          reqDur = Math.max(5, Math.round(maxTrackSec - reqStart));
        }

        let clipped: { bytes: Uint8Array; mimeType: string } | null = null;
        if (isPodcast && !audioBytes && track.streamUrl) {
          clipped = await clipImpl(
            { remoteUrl: track.streamUrl, mimeType: audioMimeType },
            reqStart,
            reqDur,
            ctx.signal,
          );
          if (!clipped) {
            try {
              const downloaded = await fetchAudioBytesWithLimit(track.streamUrl, {
                fetchImpl,
                signal: ctx.signal,
                maxBytes: MAX_PODCAST_CLIP_RAW_BYTES,
              });
              audioBytes = downloaded.bytes;
              audioMimeType = downloaded.mimeType;
              clipped = await clipImpl(
                { bytes: audioBytes, mimeType: audioMimeType },
                reqStart,
                reqDur,
                ctx.signal,
              );
            } catch {
              // 远程拉流也失败时交由下方兜底处理
            }
          }
        } else {
          clipped = await clipImpl(
            localSourcePath
              ? { filePath: localSourcePath, mimeType: audioMimeType }
              : { bytes: audioBytes ?? undefined, mimeType: audioMimeType },
            reqStart,
            reqDur,
            ctx.signal,
          );
        }
        if (clipped && clipped.bytes.byteLength > 0) {
          audioBytes = clipped.bytes;
          audioMimeType = clipped.mimeType;
          isClipped = true;
          clipStartSec = Math.floor(reqStart);
          clipEndSec = Math.round(reqStart + reqDur);
        } else {
          // 切片器不可用（如环境无 ffmpeg）时回退整首，保证不硬失败
          if (!audioBytes && localSourcePath) {
            const fullLocal = await loadFullLocalAudio();
            if (!fullLocal.ok) {
              return { ok: false, output: fullLocal.error };
            }
            audioBytes = fullLocal.bytes;
            audioMimeType = fullLocal.mimeType;
          }
          if (audioBytes && audioBytes.byteLength > MAX_MUSIC_LISTEN_BYTES) {
            return {
              ok: false,
              output: `播客《${track.title}》完整音频超过 ${Math.round(MAX_MUSIC_LISTEN_BYTES / (1024 * 1024))} MB 且当前环境未能完成片段裁剪（需可用 ffmpeg），请改用 mode="transcript" 阅读转写文稿。`,
            };
          }
          clipFallbackNote = "（注：当前环境未能按时间段切片，已自动改为提供整首音频。）";
        }
      }

      if (!audioBytes || audioBytes.byteLength === 0) {
        return { ok: false, output: "未能读取到有效音频数据。" };
      }

      const saved = await deps.media.save({
        bytes: audioBytes,
        mimeType: audioMimeType,
        origin: "music_listen",
        nowMs: deps.clock.now(),
      });

      // 记住该曲目以便后续顺手调用 music_play / music_comments / music_resident_library
      service.rememberTracks([track]);

      if (!isClipped) {
        // Spec 13 Phase 2：独自听完后更新 Psyber 自己的 resident_playback 并写入本地收听历史（不打断用户播放器，也不自动塞进音乐架子）
        service.recordResidentListen(track, { recordHistory: true });
      }
      if (isPodcast && service.resident) {
        try {
          service.savePodcastProgress({
            actor: "resident",
            programId: track.id,
            radioId: track.radioId,
            positionSec: isClipped ? clipEndSec : (track.durationSec ?? 0),
            durationSec: track.durationSec,
            ...(!isClipped && !isTrial ? { completed: true } : {}),
          });
        } catch {
          // 进度写入失败不阻断听歌主流程
        }
      }

      const effectiveDurationSec = isClipped
        ? Math.max(1, clipEndSec - clipStartSec)
        : isTrial
          ? (trialDurationSec ?? 30)
          : (track.durationSec ?? Math.max(1, Math.round(audioBytes.byteLength / 16_000)));
      const trackLabel = `${track.artist} - 《${track.title}》`;
      const cleanedLyrics = isClipped
        ? (formatWindowedLyrics(track.lrcText, clipStartSec, clipEndSec) ?? formatCleanLyrics(track.lrcText, 1200))
        : formatCleanLyrics(track.lrcText);
      const headerLines: string[] = [
        `曲目：${trackLabel}${track.album ? `（专辑《${track.album}》）` : ""}`,
        `音频状态：${
          isClipped
            ? `回溯片段 ${formatDurationLabel(clipStartSec)}–${formatDurationLabel(clipEndSec)}（约 ${effectiveDurationSec} 秒）`
            : isTrial
              ? `仅获取到约 ${effectiveDurationSec} 秒试听片段（可能受版权或 VIP 限制，并非整首全曲）`
              : `完整歌曲（约 ${formatDurationLabel(track.durationSec ?? effectiveDurationSec)}）`
        }${clipFallbackNote ? ` ${clipFallbackNote}` : ""}`,
        `[音频引用: media:${saved.hash}]（已留存媒体仓，后续可用 view_media 重听；未改动唱片角播放状态）`,
      ];

      const base64 = Buffer.from(audioBytes).toString("base64");
      const previewLabel = isClipped
        ? `回溯《${track.title}》${formatDurationLabel(clipStartSec)}–${formatDurationLabel(clipEndSec)}`
        : `听了《${track.title}》`;

      const chatCaps =
        deps.getChatCapabilities?.() ??
        synthesizeLegacyCapabilities({
          supportsImage: true,
          supportsAudio: Boolean(deps.supportsAudioInput?.()),
          supportsVideo: false,
        });
      const digestClient = deps.mediaDigestClient ?? deps.audioDigestClient;
      const canLegacyAudioDigest = Boolean(
        digestClient && (digestClient.canSummarize ? digestClient.canSummarize() : true),
      );
      const syncProxyCaps =
        deps.getSyncProxyCapabilities?.("audio") ??
        (deps.mediaDigestClient
          ? deps.mediaDigestClient.getCapabilities("audio", "foreground")
          : canLegacyAudioDigest
            ? synthesizeLegacyCapabilities({ supportsAudio: true })
            : null);

      const resolution = await executeModalityRoute(
        {
          modality: "audio",
          mediaHash: saved.hash,
          mimeType: audioMimeType,
          bytes: audioBytes,
          base64,
          durationSec: effectiveDurationSec,
          audioSource: "music_track",
          audioMode: isClipped ? "clip" : "music_full",
          trackLabel,
        },
        {
          chatCapabilities: chatCaps,
          syncProxyCapabilities: syncProxyCaps,
          summaryHandlers: digestClient
            ? {
                summarizeAudio: (req) => digestClient.summarizeAudio(req),
              }
            : undefined,
          promptsDir: deps.promptsDir,
          signal: ctx.signal,
        },
      );

      if (resolution.mode === "direct" && resolution.audios.length > 0) {
        const bodyParts = [
          ...headerLines,
          "原声已附在本轮工具返回中供亲耳聆听（下一轮自动回收以省上下文）。",
        ];
        if (cleanedLyrics) {
          bodyParts.push(`\n${isClipped ? "该段歌词参考" : "完整歌词参考"}：\n${cleanedLyrics}`);
        }
        return {
          ok: true,
          output: bodyParts.join("\n"),
          audios: resolution.audios,
          previewLabel,
          previewAudioUrl: saved.url,
          previewDurationSec: effectiveDurationSec,
        };
      }

      if (resolution.mode === "sync_digest" && resolution.digestText) {
        const bodyParts = [
          ...headerLines,
          `听觉印象（由音频理解通道${isClipped ? "片段" : "完整"}聆听整理）：${resolution.digestText}`,
        ];
        if (cleanedLyrics) {
          bodyParts.push(`\n${isClipped ? "该段歌词参考" : "完整歌词参考"}：\n${cleanedLyrics}`);
        }
        return {
          ok: true,
          output: bodyParts.join("\n"),
          previewLabel,
          previewAudioUrl: saved.url,
          previewDurationSec: effectiveDurationSec,
        };
      }

      const fallbackParts = [
        ...headerLines,
        "提示：当前主对话模型与摘要槽位均未启用音频输入，暂未能亲耳听到旋律与编曲，以下提供歌词供参考。",
      ];
      if (cleanedLyrics) {
        fallbackParts.push(`\n${isClipped ? "该段歌词" : "完整歌词"}：\n${cleanedLyrics}`);
      } else {
        fallbackParts.push("（该曲目暂无歌词文本。）");
      }
      return {
        ok: true,
        output: fallbackParts.join("\n"),
        previewLabel,
        previewAudioUrl: saved.url,
        previewDurationSec: effectiveDurationSec,
      };
    },
  });
}
