import type { CoWatchEngine } from "../../src/extensions/cinema/cowatch/engine.ts";
import type { InProcessCoWatchBridge } from "../../src/extensions/cinema/cowatch/in_process_bridge.ts";

type InProcessBridgeContract = Pick<
  InProcessCoWatchBridge,
  | "getEngine"
  | "isRunning"
  | "start"
  | "startAsync"
  | "stop"
  | "requestJson"
  | "readImage"
  | "extractAudioClip"
>;

function detectTestImageMime(bytes: Uint8Array, contentType: string | null): string {
  const clean = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    clean === "image/jpeg" ||
    clean === "image/png" ||
    clean === "image/webp" ||
    clean === "image/gif"
  ) {
    return clean;
  }
  if (clean === "image/jpg") return "image/jpeg";
  if (bytes.byteLength >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes.byteLength >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49) return "image/gif";
  if (bytes.byteLength >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49) return "image/webp";
  return "image/jpeg";
}

/**
 * 严格对齐 `InProcessCoWatchBridge` 公共契约（含 `requestJson` 5 参数签名与 `readImage` / `extractAudioClip`）
 * 的测试替身，便于复用既有场景化 mock handler 并让 TypeScript 校验参数签名。
 */
export function createFakeInProcessBridge(opts: {
  fetchImpl: typeof fetch;
  baseUrl?: string;
  initiallyRunning?: boolean;
  isRunning?: () => boolean;
  startAsync?: (signal?: AbortSignal) => Promise<void> | void;
  stop?: () => Promise<void> | void;
}): InProcessCoWatchBridge {
  const base = (opts.baseUrl ?? "http://in-process.test").replace(/\/+$/, "");
  let running = opts.initiallyRunning ?? true;
  const checkRunning = () => (opts.isRunning ? opts.isRunning() : running);

  const impl: InProcessBridgeContract = {
    getEngine(): CoWatchEngine | null {
      return null;
    },
    isRunning(): boolean {
      return checkRunning();
    },
    start(): CoWatchEngine {
      running = true;
      return {} as CoWatchEngine;
    },
    async startAsync(signal?: AbortSignal): Promise<CoWatchEngine> {
      if (opts.startAsync) {
        await opts.startAsync(signal);
      } else {
        running = true;
      }
      return {} as CoWatchEngine;
    },
    async stop(): Promise<void> {
      if (opts.stop) {
        await opts.stop();
      } else {
        running = false;
      }
    },
    async requestJson<T>(
      method: "GET" | "POST",
      relPath: string,
      params?: Record<string, string>,
      jsonBody?: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<{ ok: true; data: T } | { ok: false; error: string; status?: number }> {
      if (!checkRunning()) {
        return { ok: false, error: "进程内伴看引擎未启动", status: 503 };
      }
      try {
        const u = new URL(`${base}${relPath}`);
        if (params) {
          for (const [k, v] of Object.entries(params)) {
            if (v !== undefined && v !== "") u.searchParams.set(k, v);
          }
        }
        const init: RequestInit = {
          method,
          ...(signal ? { signal } : {}),
          ...(jsonBody !== undefined
            ? {
                headers: { "content-type": "application/json" },
                body: JSON.stringify(jsonBody),
              }
            : {}),
        };
        const res = await opts.fetchImpl(u.toString(), init);
        if (!res.ok) {
          return { ok: false, error: `HTTP ${res.status}`, status: res.status };
        }
        const data = (await res.json()) as T;
        return { ok: true, data };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async readImage(relPath: string): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
      if (!checkRunning()) return null;
      try {
        const res = await opts.fetchImpl(`${base}${relPath}`, { method: "GET" });
        if (!res.ok) return null;
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.byteLength === 0) return null;
        return {
          bytes,
          mimeType: detectTestImageMime(bytes, res.headers.get("content-type")),
        };
      } catch {
        return null;
      }
    },
    async extractAudioClip(clipOpts: {
      secondsAgo?: number;
      durationSec?: number;
    }) {
      if (!checkRunning()) {
        return { ok: false as const, code: "UNAVAILABLE" as const, error: "进程内伴看引擎未启动" };
      }
      try {
        const u = new URL(`${base}/api/audio_clip`);
        u.searchParams.set("seconds_ago", String(clipOpts.secondsAgo ?? 0));
        u.searchParams.set("duration_sec", String(clipOpts.durationSec ?? 15));
        const res = await opts.fetchImpl(u.toString(), { method: "GET" });
        if (!res.ok) {
          let error = `HTTP ${res.status}`;
          let outOfRange = res.status === 410;
          let code: "DISABLED" | "OUT_OF_RANGE" | "UNAVAILABLE" | "EMPTY" =
            res.status === 410 ? "OUT_OF_RANGE" : res.status === 409 ? "DISABLED" : "EMPTY";
          try {
            const data = (await res.json()) as {
              error?: string;
              out_of_range?: boolean;
              code?: string;
            };
            if (typeof data.error === "string" && data.error.trim()) error = data.error.trim();
            if (data.out_of_range || data.code === "OUT_OF_RANGE") {
              outOfRange = true;
              code = "OUT_OF_RANGE";
            } else if (data.code === "DISABLED" || data.code === "PAUSED") {
              code = "DISABLED";
            }
          } catch {
            // ignore non-JSON body
          }
          return {
            ok: false as const,
            code,
            ...(outOfRange ? { outOfRange: true } : {}),
            error,
          };
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.byteLength === 0) {
          return { ok: false as const, code: "EMPTY" as const, error: "伴看音频片段为空" };
        }
        const hdrDur = Number(res.headers.get("x-audio-duration") ?? "");
        const hdrBuffered = Number(res.headers.get("x-audio-buffered-sec") ?? "");
        const hdrHasSound = res.headers.get("x-audio-has-sound");
        return {
          ok: true as const,
          bytes,
          mimeType: res.headers.get("content-type") || "audio/mp4",
          durationSec: Number.isFinite(hdrDur) && hdrDur > 0 ? hdrDur : (clipOpts.durationSec ?? 15),
          hasAudio: hdrHasSound === null ? true : hdrHasSound !== "0" && hdrHasSound !== "false",
          bufferedSec: Number.isFinite(hdrBuffered) && hdrBuffered >= 0 ? hdrBuffered : 0,
        };
      } catch (err) {
        return {
          ok: false as const,
          code: "UNAVAILABLE" as const,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };

  return impl as unknown as InProcessCoWatchBridge;
}
