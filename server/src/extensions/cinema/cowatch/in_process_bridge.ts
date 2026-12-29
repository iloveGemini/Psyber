/** In-process CoWatch bridge directly wired into CinemaActivityPlugin (zero HTTP hop, zero Python). */

import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { extname } from "node:path";
import { CoWatchConfig } from "./config.js";
import { CoWatchEngine, type CoWatchEngineOptions } from "./engine.js";
import { ensureCompiledAsync } from "./helper_client.js";

function parseBoolParam(raw: unknown, defaultVal = false): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if (!clean) return defaultVal;
    return !["0", "false", "no", "off"].includes(clean);
  }
  return defaultVal;
}

function parseIntParam(raw: unknown, defaultVal = 0): number {
  const n = Number(raw);
  return Number.isFinite(n) ? Math.trunc(n) : defaultVal;
}

function parseFloatParam(raw: unknown, defaultVal = 0): number {
  const n = Number(raw);
  return Number.isFinite(n) ? n : defaultVal;
}

function mimeFromExt(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "image/jpeg";
}

export class InProcessCoWatchBridge {
  private engine: CoWatchEngine | null = null;
  private readonly engineOpts: CoWatchEngineOptions;

  constructor(
    opts: {
      dataDir?: string;
      cowatchDir?: string;
      stateFile?: string;
      cursorFile?: string;
      packFilename?: string;
      helperBinOverride?: string;
      subtitleLang?: string;
      engine?: CoWatchEngine;
      engineOpts?: CoWatchEngineOptions;
    } = {},
  ) {
    if (opts.engine) {
      this.engine = opts.engine;
      this.engineOpts = {};
    } else {
      const config = CoWatchConfig.fromEnv({
        ...(opts.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
        ...(opts.cowatchDir !== undefined ? { cowatchDir: opts.cowatchDir } : {}),
        ...(opts.stateFile !== undefined ? { stateFile: opts.stateFile } : {}),
        ...(opts.cursorFile !== undefined ? { cursorFile: opts.cursorFile } : {}),
        ...(opts.packFilename !== undefined ? { packFilename: opts.packFilename } : {}),
        ...(opts.helperBinOverride !== undefined ? { helperBinOverride: opts.helperBinOverride } : {}),
        ...(opts.subtitleLang !== undefined ? { subtitleLang: opts.subtitleLang } : {}),
      });
      this.engineOpts = {
        config,
        ...opts.engineOpts,
      };
    }
  }

  getEngine(): CoWatchEngine | null {
    return this.engine;
  }

  isRunning(): boolean {
    return Boolean(this.engine?.running);
  }

  start(): CoWatchEngine {
    if (!this.engine) {
      this.engine = new CoWatchEngine(this.engineOpts);
    }
    if (!this.engine.running) {
      this.engine.start();
    }
    return this.engine;
  }

  async startAsync(signal?: AbortSignal): Promise<CoWatchEngine> {
    if (!this.engine) {
      const helperBin =
        this.engineOpts.helperBin ??
        (await ensureCompiledAsync(this.engineOpts.config, signal));
      if (signal?.aborted) {
        throw new Error("已取消启动进程内伴看采集引擎");
      }
      this.engine = new CoWatchEngine({
        ...this.engineOpts,
        helperBin,
      });
    }
    if (!this.engine.running) {
      this.engine.start();
    }
    return this.engine;
  }

  async stop(): Promise<void> {
    if (!this.engine) return;
    const eng = this.engine;
    this.engine = null;
    await eng.stop();
  }

  private ensureEngine(): CoWatchEngine | null {
    return this.engine;
  }

  async requestJson<T>(
    _method: "GET" | "POST",
    relPath: string,
    params?: Record<string, string>,
    jsonBody?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ ok: true; data: T } | { ok: false; error: string; status?: number }> {
    const engine = this.ensureEngine();
    if (!engine) {
      return { ok: false, error: "进程内伴看引擎未启动", status: 503 };
    }

    const parsedUrl = new URL(relPath, "http://in-process.local");
    const pathname = parsedUrl.pathname;
    const mergedParams: Record<string, string> = {};
    for (const [k, v] of parsedUrl.searchParams.entries()) {
      mergedParams[k] = v;
    }
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined) mergedParams[k] = v;
      }
    }
    const body = jsonBody ?? {};
    const getStr = (key: string, fallback = ""): string => {
      if (typeof body[key] === "string") return body[key] as string;
      if (typeof mergedParams[key] === "string") return mergedParams[key]!;
      return fallback;
    };

    try {
      switch (pathname) {
        case "/":
        case "/health":
          return { ok: true, data: engine.getHealth() as T };

        case "/pause": {
          const active = await engine.setActive(false);
          return { ok: true, data: { ok: true, cowatch: active } as T };
        }

        case "/resume": {
          const active = await engine.setActive(true);
          return { ok: true, data: { ok: true, cowatch: active } as T };
        }

        case "/set_mode": {
          const res = engine.setContentMode(getStr("mode", "auto"));
          if (res.success === false) {
            return { ok: false, error: String(res.error || "切换模式失败"), status: 400 };
          }
          return { ok: true, data: res as T };
        }

        case "/set_subtitle_lang": {
          const res = engine.setSubtitleLang(getStr("lang", "auto"));
          if (res.success === false) {
            return { ok: false, error: String(res.error || "切换字幕语言失败"), status: 400 };
          }
          return { ok: true, data: res as T };
        }

        case "/set_audio_rewind": {
          const rawEnabled = body.enabled !== undefined ? body.enabled : mergedParams.enabled;
          const enabled = parseBoolParam(rawEnabled, true);
          const res = await engine.setAudioRewind(enabled);
          return { ok: true, data: res as T };
        }

        case "/dramas":
          return { ok: true, data: engine.listDramas() as T };

        case "/reset": {
          const drama = engine.resetContext(getStr("drama", ""));
          return { ok: true, data: { ok: true, active_drama: drama } as T };
        }

        case "/switch_drama": {
          const target = getStr("drama", "").trim();
          if (!target) {
            return { ok: false, error: "缺少 drama 参数", status: 400 };
          }
          const alias = getStr("alias", "").trim();
          const drama = alias
            ? engine.bindDramaAlias(alias, target)
            : engine.resetContext(target);
          return { ok: true, data: { ok: true, active_drama: drama } as T };
        }

        case "/windows":
          return { ok: true, data: { windows: await engine.listOpenWindowsAsync(signal) } as T };

        case "/auto_window": {
          const res = await engine.selectWindow(0, signal);
          return { ok: true, data: res as T };
        }

        case "/select_window": {
          const wid = parseIntParam(body.window_id ?? body.id ?? mergedParams.id ?? mergedParams.window_id, 0);
          const res = await engine.selectWindow(wid, signal);
          return { ok: true, data: res as T };
        }

        case "/pull": {
          const clear = parseBoolParam(body.clear ?? mergedParams.clear, true);
          const pack = engine.pull({ clear });
          return { ok: true, data: pack as T };
        }

        case "/save_character": {
          const res = engine.saveCharacter({
            name: getStr("name"),
            aliases: getStr("aliases"),
            visualTraits: getStr("visual_traits"),
            currentOutfit: getStr("current_outfit"),
            speechRelations: getStr("speech_relations"),
            fromPanel: parseIntParam(body.from_panel ?? mergedParams.from_panel, 0),
            panelProgress: getStr("panel_progress"),
            faceStrategy: getStr("face_strategy", "largest"),
            drama: getStr("drama"),
          });
          return { ok: true, data: res as T };
        }

        case "/remove_character": {
          const res = engine.removeCharacter(getStr("name"), getStr("drama"));
          return { ok: true, data: res as T };
        }

        case "/rename_character": {
          const res = engine.renameCharacter(
            getStr("old_name"),
            getStr("new_name"),
            getStr("drama"),
          );
          return { ok: true, data: res as T };
        }

        case "/frame_at": {
          if (engine.helperBin && !existsSync(engine.helperBin)) {
            await ensureCompiledAsync(engine.config, signal).catch(() => {});
          }
          const res = engine.getFrameAt({
            progress: getStr("progress"),
            secondsAgo: parseIntParam(body.seconds_ago ?? mergedParams.seconds_ago, 0),
            count: parseIntParam(body.count ?? mergedParams.count, 4),
            drama: getStr("drama"),
          });
          return { ok: true, data: res as T };
        }

        case "/api/state":
          return { ok: true, data: engine.getUiState(getStr("drama")) as T };

        case "/api/characters":
          return { ok: true, data: engine.listCharacters(getStr("drama")) as T };

        case "/api/characters/preview_crop": {
          const res = engine.previewCharacterCrop({
            fromPanel: parseIntParam(body.from_panel ?? mergedParams.from_panel, 0),
            panelProgress: getStr("panel_progress"),
            faceStrategy: getStr("face_strategy", "largest"),
            drama: getStr("drama"),
          });
          return { ok: true, data: res as T };
        }

        case "/api/characters/commit_crop": {
          const res = engine.commitCharacterPreview({
            name: getStr("name"),
            aliases: getStr("aliases"),
            visualTraits: getStr("visual_traits"),
            currentOutfit: getStr("current_outfit"),
            speechRelations: getStr("speech_relations"),
            previewId: getStr("preview_id"),
            drama: getStr("drama"),
            avatarSource: getStr("avatar_source", "still"),
            overwriteText: parseBoolParam(body.overwrite_text, false),
          });
          return { ok: true, data: res as T };
        }

        case "/api/characters/discard_preview": {
          const res = engine.discardCharacterPreview(getStr("preview_id"));
          return { ok: true, data: res as T };
        }

        case "/api/characters/import": {
          const items = Array.isArray(body.items) ? (body.items as Array<Record<string, unknown>>) : [];
          const res = engine.importCharacters(items, {
            drama: getStr("drama"),
            overwriteAvatar: parseBoolParam(body.overwrite_avatar, false),
          });
          return { ok: true, data: res as T };
        }

        default:
          return { ok: false, error: `未知进程内伴看路由: ${pathname}`, status: 404 };
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        status: 500,
      };
    }
  }

  async readImage(relPath: string): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
    const engine = this.ensureEngine();
    if (!engine) return null;
    const parsedUrl = new URL(relPath, "http://in-process.local");
    const pathname = parsedUrl.pathname;
    let filePath: string | null = null;
    if (pathname === "/api/grid.jpg") {
      const rawIndex = parsedUrl.searchParams.get("index");
      const idx = rawIndex != null ? parseIntParam(rawIndex, 0) : 0;
      filePath = engine.resolveGridFile(idx);
    } else if (pathname === "/api/avatar") {
      const name = parsedUrl.searchParams.get("name") || "";
      const drama = parsedUrl.searchParams.get("drama") || "";
      filePath = name ? engine.resolveAvatarFile(name, drama) : null;
    } else if (pathname === "/api/preview_avatar") {
      const id = parsedUrl.searchParams.get("id") || "";
      filePath = id ? engine.resolvePreviewFile(id) : null;
    }
    if (!filePath) return null;
    try {
      const bytes = new Uint8Array(await fs.readFile(filePath));
      if (bytes.byteLength === 0) return null;
      return { bytes, mimeType: mimeFromExt(filePath) };
    } catch {
      return null;
    }
  }

  async extractAudioClip(opts: {
    secondsAgo?: number;
    durationSec?: number;
  }): Promise<
    | {
        ok: true;
        bytes: Uint8Array;
        mimeType: string;
        durationSec: number;
        hasAudio: boolean;
        bufferedSec: number;
      }
    | {
        ok: false;
        code: "DISABLED" | "UNCONFIGURED" | "OUT_OF_RANGE" | "UNAVAILABLE" | "EMPTY";
        outOfRange?: boolean;
        error: string;
      }
  > {
    const engine = this.ensureEngine();
    if (!engine) {
      return { ok: false, code: "UNAVAILABLE", error: "进程内伴看引擎未启动" };
    }
    const res = await engine.extractAudioClip({
      secondsAgo: parseFloatParam(opts.secondsAgo, 0),
      durationSec: parseFloatParam(opts.durationSec, 15),
    });
    if (!res.ok) {
      const code =
        res.code === "OUT_OF_RANGE"
          ? "OUT_OF_RANGE"
          : res.code === "DISABLED" || res.code === "PAUSED"
            ? "DISABLED"
            : res.code === "DAEMON_UNAVAILABLE"
              ? "UNAVAILABLE"
              : "EMPTY";
      return {
        ok: false,
        code,
        ...(res.out_of_range ? { outOfRange: true } : {}),
        error: res.error,
      };
    }

    try {
      const bytes = new Uint8Array(await fs.readFile(res.path));
      if (bytes.byteLength === 0) {
        return { ok: false, code: "EMPTY", error: "截取的伴看音频文件为空" };
      }
      return {
        ok: true,
        bytes,
        mimeType: res.mime_type || "audio/mp4",
        durationSec: res.duration_sec,
        hasAudio: res.has_audio,
        bufferedSec: res.buffered_sec,
      };
    } catch (err) {
      return {
        ok: false,
        code: "UNAVAILABLE",
        error: `读取伴看音频片段失败：${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      await fs.unlink(res.path).catch(() => {});
    }
  }
}
