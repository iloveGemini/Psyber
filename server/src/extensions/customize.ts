import fs from "node:fs/promises";
import path from "node:path";
import type { Clock } from "../core/clock.ts";
import type { PsyberConfig } from "../core/config.ts";
import type { MediaStore } from "../core/media.ts";
import type { EventStore } from "../store/events.ts";
import type { ToolExecutionContext, ToolRegistry } from "../tools/registry.ts";
import {
  buildBashPolicy,
  expandHomePath,
  findProtectedPathHit,
  isInsideAllowedDirs,
  resolveRealPathSafe,
} from "./bash.ts";
import { MAX_WEB_FETCH_REDIRECTS, validateFetchUrl, type UrlGuardOptions } from "./web_fetch.ts";

export const MAX_CUSTOMIZE_AVATAR_BYTES = 5 * 1024 * 1024; // 5 MB（与 POST /api/v1/avatars/:who 对齐）
const AVATAR_FETCH_TIMEOUT_MS = 15_000;
const HEX64_RE = /^[a-f0-9]{64}$/i;

/**
 * 通过文件头魔数识别受支持的静态/动态图片格式，防止把 HTML 报错页或任意二进制误当头像保存。
 */
export function detectImageMimeFromBytes(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  return null;
}

function combineAbortSignals(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!external) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([timeoutSignal, external]);
  }
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (external.aborted || timeoutSignal.aborted) {
    ac.abort();
    return ac.signal;
  }
  external.addEventListener("abort", onAbort, { once: true });
  timeoutSignal.addEventListener("abort", onAbort, { once: true });
  return ac.signal;
}

async function readResponseBytesWithLimit(
  resp: Response,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: string }> {
  const contentLength = Number(resp.headers.get("content-length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return { ok: false, reason: "头像图片大小超过 5 MB 上限。" };
  }
  const body = resp.body;
  if (!body) {
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      return { ok: false, reason: "头像图片大小超过 5 MB 上限。" };
    }
    return { ok: true, bytes: buf };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "头像图片大小超过 5 MB 上限。" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return { ok: true, bytes: merged };
}

function parseMediaHashRef(raw: string): string | null {
  const trimmed = raw.trim();
  const candidate = trimmed.startsWith("media:") ? trimmed.slice("media:".length).trim() : trimmed;
  return HEX64_RE.test(candidate) ? candidate.toLowerCase() : null;
}

export interface RegisterCustomizeToolDeps {
  dataDir: string;
  media: MediaStore;
  events: EventStore;
  clock: Clock;
  getConfig: () => PsyberConfig;
  saveConfig: (cfg: PsyberConfig) => Promise<void>;
  fetchImpl?: typeof fetch;
  resolveHostIps?: (hostname: string) => Promise<string[]>;
  skipDnsLookup?: boolean;
}

/**
 * 注册 Tier 3 低频个性化定制工具 `customize`：
 * - 当前支持 `avatar`（更换 Psyber 头像），后续可扩展音色（voice）等低频自定义项；
 * - 头像自动识别三种来源：聊天媒体引用（media:<hash>）、公开 http(s):// 图片链接（含 SSRF 校验）、本地允许目录（desk/ 或 bash.allowedDirs）中的图片文件；
 * - 所有来源均经格式/魔数与 5 MB 上限校验后持久落盘 media/（pinned = 1），并广播 avatars.updated 与写入 avatar.updated 系统提示。
 */
export function registerCustomizeTool(
  registry: ToolRegistry,
  deps: RegisterCustomizeToolDeps,
): void {
  const { dataDir, media, events, clock, getConfig, saveConfig } = deps;
  const fetchFn = deps.fetchImpl ?? fetch;
  const urlGuardOpts: UrlGuardOptions = {
    resolveHostIps: deps.resolveHostIps,
    skipDnsLookup: deps.skipDnsLookup === true,
  };

  const resolveAvatarSource = async (
    rawSource: string,
    ctx: ToolExecutionContext,
  ): Promise<
    | { ok: true; bytes: Uint8Array; mimeType: string; sourceLabel: string }
    | { ok: false; reason: string }
  > => {
    const trimmed = rawSource.trim();
    if (!trimmed) {
      return { ok: false, reason: "avatar 图片来源不能为空。" };
    }

    // 1. 聊天里收发过的图片引用：media:<64位哈希> 或裸 64 位哈希
    const mediaHash = parseMediaHashRef(trimmed);
    if (mediaHash) {
      const asset = await media.read(mediaHash);
      if (!asset) {
        return { ok: false, reason: `找不到媒体图片 media:${mediaHash}。` };
      }
      if (asset.expired) {
        return { ok: false, reason: `媒体图片 media:${mediaHash} 已过期清理，无法设为头像。` };
      }
      if (asset.bytes.byteLength > MAX_CUSTOMIZE_AVATAR_BYTES) {
        return { ok: false, reason: "头像图片大小超过 5 MB 上限。" };
      }
      const detected = detectImageMimeFromBytes(asset.bytes);
      if (!detected) {
        return {
          ok: false,
          reason: `媒体文件 media:${mediaHash} 不是受支持的图片格式（仅支持 PNG / JPEG / WebP / GIF / BMP）。`,
        };
      }
      return { ok: true, bytes: asset.bytes, mimeType: detected, sourceLabel: `media:${mediaHash}` };
    }

    // 2. 公开网络图片链接：http:// 或 https://（复用 web_fetch SSRF 防护与重定向逐跳校验）
    if (/^https?:\/\//i.test(trimmed)) {
      let currentUrl = trimmed;
      const signal = combineAbortSignals(AVATAR_FETCH_TIMEOUT_MS, ctx.signal);
      let resp: Response | null = null;
      try {
        for (let hop = 0; hop <= MAX_WEB_FETCH_REDIRECTS; hop += 1) {
          const check = await validateFetchUrl(currentUrl, urlGuardOpts);
          if (!check.ok) {
            return { ok: false, reason: check.reason };
          }
          const res = await fetchFn(check.url.toString(), {
            method: "GET",
            redirect: "manual",
            headers: {
              "user-agent": "Psyber/0.1 (avatar-fetch)",
              accept: "image/png, image/jpeg, image/webp, image/gif, image/*;q=0.8",
            },
            signal,
          });
          if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get("location");
            await res.body?.cancel().catch(() => {});
            if (!loc) {
              return { ok: false, reason: `图片链接重定向 (${res.status}) 缺少 Location 头。` };
            }
            if (hop === MAX_WEB_FETCH_REDIRECTS) {
              return {
                ok: false,
                reason: `图片链接重定向次数超过上限（${MAX_WEB_FETCH_REDIRECTS} 次）。`,
              };
            }
            currentUrl = new URL(loc, check.url).toString();
            continue;
          }
          resp = res;
          break;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, reason: `下载头像图片失败：${msg}` };
      }

      if (!resp) {
        return { ok: false, reason: "未能获取图片响应。" };
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        return { ok: false, reason: `下载头像图片失败：HTTP ${resp.status} ${resp.statusText}`.trim() };
      }
      const downloaded = await readResponseBytesWithLimit(resp, MAX_CUSTOMIZE_AVATAR_BYTES);
      if (!downloaded.ok) {
        return downloaded;
      }
      const detected = detectImageMimeFromBytes(downloaded.bytes);
      if (!detected) {
        return {
          ok: false,
          reason: "下载到的内容不是受支持的图片格式（仅支持 PNG / JPEG / WebP / GIF / BMP）。",
        };
      }
      return { ok: true, bytes: downloaded.bytes, mimeType: detected, sourceLabel: currentUrl };
    }

    // 3. 本地图片路径（如 desk/ 下的生图或保存文件，以及用户配置的 bash.allowedDirs）
    if (trimmed.includes("\0")) {
      return { ok: false, reason: "本地图片路径包含非法空字符。" };
    }
    const cfg = getConfig();
    const policy = await buildBashPolicy(dataDir, cfg.bash);
    const expanded = expandHomePath(trimmed);
    const candidatePath = path.isAbsolute(expanded)
      ? expanded
      : path.resolve(policy.deskDir, expanded);
    const realPath = await resolveRealPathSafe(candidatePath);

    const protectedHit = findProtectedPathHit(realPath, policy);
    if (protectedHit) {
      return { ok: false, reason: `禁止从受保护路径读取头像图片：${trimmed}` };
    }
    if (!isInsideAllowedDirs(realPath, policy)) {
      return {
        ok: false,
        reason: `本地图片路径不在允许访问的目录（desk/ 或已授权目录）内：${trimmed}`,
      };
    }

    let stat;
    try {
      stat = await fs.stat(realPath);
    } catch {
      return { ok: false, reason: `找不到本地图片文件：${trimmed}` };
    }
    if (!stat.isFile()) {
      return { ok: false, reason: `目标路径不是普通文件：${trimmed}` };
    }
    if (stat.size > MAX_CUSTOMIZE_AVATAR_BYTES) {
      return { ok: false, reason: "头像图片大小超过 5 MB 上限。" };
    }
    const bytes = new Uint8Array(await fs.readFile(realPath));
    const detected = detectImageMimeFromBytes(bytes);
    if (!detected) {
      return {
        ok: false,
        reason: "该本地文件不是受支持的图片格式（仅支持 PNG / JPEG / WebP / GIF / BMP）。",
      };
    }
    return { ok: true, bytes, mimeType: detected, sourceLabel: trimmed };
  };

  registry.register({
    name: "customize",
    tier: 3,
    security: "guarded",
    description:
      "自定义我的个人形象设置（当前支持更换头像：支持聊天里的 media:<hash>、公开图片链接 http(s)://... 或 desk/ 等允许目录下的本地图片路径）。后续其他低频个性化项也会收纳在此。",
    tags: ["customize", "profile", "avatar", "个性化", "头像", "换头像", "形象", "外观"],
    parameters: {
      type: "object",
      properties: {
        avatar: {
          type: "string",
          description:
            "可选：新头像图片来源。支持 media:<64位哈希>（聊天里的图片）、http(s)://...（公开图片链接，将下载持久保存）或本地图片路径（相对 desk/ 或已授权目录路径）。",
        },
      },
    },
    guard: async (args) => {
      const avatar = typeof args.avatar === "string" ? args.avatar.trim() : "";
      if (!avatar) {
        return {
          ok: false,
          reason: "customize 至少需要提供一项要修改的个性化字段（目前支持 avatar）。",
        };
      }
      if (/^https?:\/\//i.test(avatar)) {
        const check = await validateFetchUrl(avatar, { skipDnsLookup: true });
        if (!check.ok) return check;
      }
      return { ok: true };
    },
    execute: async (args, ctx) => {
      const avatarArg = typeof args.avatar === "string" ? args.avatar.trim() : "";
      if (!avatarArg) {
        return { ok: false, output: "customize 至少需要提供 avatar 参数。" };
      }

      const resolved = await resolveAvatarSource(avatarArg, ctx);
      if (!resolved.ok) {
        return { ok: false, output: resolved.reason };
      }

      const nowMs = clock.now();
      const saved = await media.save({
        bytes: resolved.bytes,
        mimeType: resolved.mimeType,
        origin: "creative",
        nowMs,
        pinned: true,
      });

      const cfg = getConfig();
      cfg.avatars = {
        ...(cfg.avatars ?? {}),
        residentHash: saved.hash,
      };
      await saveConfig(cfg);

      const avatarsPayload = {
        ...(cfg.avatars.userHash ? { userUrl: `/api/v1/media/${cfg.avatars.userHash}` } : {}),
        residentUrl: saved.url,
      };

      const noticeContent = "换了一个新头像";
      if (ctx.pendingSystemNotices) {
        ctx.pendingSystemNotices.push({
          kind: "avatar.updated",
          content: noticeContent,
          metadata: { residentUrl: saved.url, hash: saved.hash },
        });
      } else {
        events.append({
          sessionId: ctx.sessionId,
          turnId: ctx.turnId,
          role: "system",
          kind: "avatar.updated",
          content: noticeContent,
          metadata: { residentUrl: saved.url, hash: saved.hash },
        });
      }
      ctx.onAvatarsUpdated?.(avatarsPayload);

      return {
        ok: true,
        output: `已换好新头像（media:${saved.hash}，来源：${resolved.sourceLabel}）。`,
      };
    },
  });
}
