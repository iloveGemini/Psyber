import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Database } from "bun:sqlite";
import { atomicWriteBytes } from "./config.ts";
import {
  DEFAULT_LLM_IMAGE_HARD_BYTES,
  DEFAULT_LLM_IMAGE_MAX_EDGE,
  DEFAULT_LLM_IMAGE_QUALITY,
  DEFAULT_LLM_IMAGE_SOFT_BYTES,
  prepareImageForLlm,
  type PrepareImageForLlmOptions,
} from "./image_compress.ts";

export const MAX_MEDIA_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB
const LLM_IMAGE_CACHE_MAX_ENTRIES = 16;

/** 结构性资产：默认 pinned = 1，永远不参与过期清理 */
export const STRUCTURAL_MEDIA_ORIGINS = new Set<string>([
  "sticker",
  "hub_cover",
  "hub_book_image",
]);

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/mpeg": "mp3",
  "audio/flac": "flac",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "application/octet-stream": "bin",
};

export interface SavedMediaAsset {
  hash: string;
  ext: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
}

export interface LlmMediaAsset {
  bytes: Uint8Array;
  base64: string;
  mimeType: string;
  expired: boolean;
  compressed: boolean;
  originalBytes: number;
}

/**
 * 内容寻址媒体仓（SHA-256 去重落盘至 <dataDir>/media/<hash[0..1]>/<hash>.<ext>），
 * 保证历史消息严禁内联 base64，客户端凭不可变 ETag 缓存读取。
 */
export class MediaStore {
  private readonly llmImageCache = new Map<string, LlmMediaAsset>();
  private readonly llmImageInFlight = new Map<string, Promise<LlmMediaAsset | null>>();

  constructor(
    private readonly db: Database,
    private readonly dataDir: string,
  ) {}

  async save(opts: {
    bytes: Uint8Array;
    mimeType: string;
    origin:
      | "user_upload"
      | "creative"
      | "sticker"
      | "cinema_frame"
      | "hub_cover"
      | "hub_book_image"
      | "system_audio"
      | "music_listen";
    nowMs: number;
    activitySessionId?: string | null;
    pinned?: boolean;
  }): Promise<SavedMediaAsset> {
    if (opts.bytes.byteLength > MAX_MEDIA_UPLOAD_BYTES) {
      throw new Error("PAYLOAD_TOO_LARGE");
    }

    const hash = crypto.createHash("sha256").update(opts.bytes).digest("hex");
    const mime = (opts.mimeType || "application/octet-stream").split(";")[0].trim().toLowerCase();
    const ext = MIME_TO_EXT[mime] ?? "bin";
    const subDir = path.join(this.dataDir, "media", hash.slice(0, 2));
    const targetPath = path.join(subDir, `${hash}.${ext}`);

    await fs.mkdir(subDir, { recursive: true });
    try {
      await fs.access(targetPath);
    } catch {
      await atomicWriteBytes(this.dataDir, targetPath, opts.bytes);
    }

    const pinnedVal =
      opts.pinned !== undefined
        ? opts.pinned
          ? 1
          : 0
        : STRUCTURAL_MEDIA_ORIGINS.has(opts.origin)
          ? 1
          : 0;
    this.db
      .query(
        `INSERT INTO media_assets (hash, ext, mime_type, size_bytes, origin, activity_session_id, pinned, expired, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
         ON CONFLICT(hash) DO UPDATE SET
           ext = CASE WHEN media_assets.expired = 1 THEN excluded.ext ELSE media_assets.ext END,
           mime_type = CASE WHEN media_assets.expired = 1 THEN excluded.mime_type ELSE media_assets.mime_type END,
           origin = CASE
             WHEN media_assets.expired = 1 THEN excluded.origin
             WHEN (
               CASE excluded.origin
                 WHEN 'sticker' THEN 3 WHEN 'hub_cover' THEN 3 WHEN 'hub_book_image' THEN 3
                 WHEN 'user_upload' THEN 2 WHEN 'creative' THEN 2
                 WHEN 'cinema_frame' THEN 1 WHEN 'music_listen' THEN 1 WHEN 'system_audio' THEN 1
                 ELSE 0
               END
             ) > (
               CASE media_assets.origin
                 WHEN 'sticker' THEN 3 WHEN 'hub_cover' THEN 3 WHEN 'hub_book_image' THEN 3
                 WHEN 'user_upload' THEN 2 WHEN 'creative' THEN 2
                 WHEN 'cinema_frame' THEN 1 WHEN 'music_listen' THEN 1 WHEN 'system_audio' THEN 1
                 ELSE 0
               END
             ) THEN excluded.origin
             ELSE media_assets.origin
           END,
           activity_session_id = CASE
             WHEN media_assets.expired = 1 THEN excluded.activity_session_id
             WHEN media_assets.origin IN ('sticker', 'hub_cover', 'hub_book_image', 'user_upload', 'creative')
               OR excluded.origin IN ('sticker', 'hub_cover', 'hub_book_image', 'user_upload', 'creative') THEN NULL
             ELSE COALESCE(media_assets.activity_session_id, excluded.activity_session_id)
           END,
           pinned = CASE
             WHEN media_assets.expired = 1 THEN excluded.pinned
             ELSE MAX(media_assets.pinned, excluded.pinned)
           END,
           expired = 0,
           created_at = CASE WHEN media_assets.expired = 1 THEN excluded.created_at ELSE media_assets.created_at END`,
      )
      .run(
        hash,
        ext,
        mime,
        opts.bytes.byteLength,
        opts.origin,
        opts.activitySessionId ?? null,
        pinnedVal,
        opts.nowMs,
      );

    return {
      hash,
      ext,
      mimeType: mime,
      sizeBytes: opts.bytes.byteLength,
      url: `/api/v1/media/${hash}`,
    };
  }

  /** 同步查询媒体资产元数据（供流式 `[image:media:<hash>]` 校验与测试断言使用，无磁盘 I/O） */
  get(hash: string): {
    hash: string;
    ext: string;
    mimeType: string;
    sizeBytes: number;
    origin: string;
    pinned: boolean;
    expired: boolean;
    createdAt: number;
    url: string;
  } | null {
    if (!/^[a-f0-9]{64}$/i.test(hash)) return null;
    const lowerHash = hash.toLowerCase();
    const row = this.db
      .query(
        "SELECT hash, ext, mime_type, size_bytes, origin, pinned, expired, created_at FROM media_assets WHERE hash = ?",
      )
      .get(lowerHash) as {
      hash: string;
      ext: string;
      mime_type: string;
      size_bytes: number;
      origin: string;
      pinned: number;
      expired: number;
      created_at: number;
    } | null;
    if (!row) return null;
    return {
      hash: row.hash,
      ext: row.ext,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      origin: row.origin,
      pinned: row.pinned === 1,
      expired: row.expired === 1,
      createdAt: row.created_at,
      url: `/api/v1/media/${row.hash}`,
    };
  }

  async read(hash: string): Promise<{ bytes: Uint8Array; mimeType: string; expired: boolean } | null> {
    if (!/^[a-f0-9]{64}$/i.test(hash)) return null;
    const row = this.db
      .query("SELECT ext, mime_type, expired FROM media_assets WHERE hash = ?")
      .get(hash.toLowerCase()) as { ext: string; mime_type: string; expired: number } | null;
    if (!row) return null;
    if (row.expired === 1) {
      return { bytes: new Uint8Array(), mimeType: row.mime_type, expired: true };
    }

    const absPath = path.join(this.dataDir, "media", hash.slice(0, 2), `${hash.toLowerCase()}.${row.ext}`);
    try {
      const bytes = await fs.readFile(absPath);
      return { bytes, mimeType: row.mime_type, expired: false };
    } catch {
      return null;
    }
  }

  /**
   * 读取用于发给视觉模型（主模型 / digest / view_media）的图片版本：
   * - 原盘文件始终保持原图不改写（前端查看依然清晰）；
   * - 对超大分辨率或大体积图片按需缩放为 JPEG，并做内存 LRU 缓存 + 并发去重（主模型与并行 digest 共享同一次压缩）。
   */
  async readForLlm(
    hash: string,
    opts?: Omit<PrepareImageForLlmOptions, "sourcePath">,
  ): Promise<LlmMediaAsset | null> {
    if (!/^[a-f0-9]{64}$/i.test(hash)) return null;
    const lowerHash = hash.toLowerCase();
    const row = this.db
      .query("SELECT ext, mime_type, expired FROM media_assets WHERE hash = ?")
      .get(lowerHash) as { ext: string; mime_type: string; expired: number } | null;
    if (!row) return null;
    if (row.expired === 1) {
      return {
        bytes: new Uint8Array(),
        base64: "",
        mimeType: row.mime_type,
        expired: true,
        compressed: false,
        originalBytes: 0,
      };
    }

    const maxEdge = opts?.maxEdge ?? DEFAULT_LLM_IMAGE_MAX_EDGE;
    const softBytes = opts?.softBytes ?? DEFAULT_LLM_IMAGE_SOFT_BYTES;
    const hardBytes = opts?.hardBytes ?? DEFAULT_LLM_IMAGE_HARD_BYTES;
    const quality = opts?.quality ?? DEFAULT_LLM_IMAGE_QUALITY;
    const cacheKey = `${lowerHash}:${maxEdge}:${softBytes}:${hardBytes}:${quality}`;

    const cached = this.llmImageCache.get(cacheKey);
    if (cached) {
      // 刷新 LRU 顺序
      this.llmImageCache.delete(cacheKey);
      this.llmImageCache.set(cacheKey, cached);
      return cached;
    }

    const inFlight = this.llmImageInFlight.get(cacheKey);
    if (inFlight) return inFlight;

    const absPath = path.join(this.dataDir, "media", lowerHash.slice(0, 2), `${lowerHash}.${row.ext}`);
    const job = (async (): Promise<LlmMediaAsset | null> => {
      let rawBytes: Uint8Array;
      try {
        rawBytes = new Uint8Array(await fs.readFile(absPath));
      } catch {
        return null;
      }

      if (!row.mime_type.startsWith("image/")) {
        return {
          bytes: rawBytes,
          base64: Buffer.from(rawBytes).toString("base64"),
          mimeType: row.mime_type,
          expired: false,
          compressed: false,
          originalBytes: rawBytes.byteLength,
        };
      }

      const prepared = await prepareImageForLlm(rawBytes, row.mime_type, {
        maxEdge,
        softBytes,
        hardBytes,
        quality,
        sourcePath: absPath,
      });
      const asset: LlmMediaAsset = {
        bytes: prepared.bytes,
        base64: Buffer.from(prepared.bytes).toString("base64"),
        mimeType: prepared.mimeType,
        expired: false,
        compressed: prepared.compressed,
        originalBytes: prepared.originalBytes,
      };
      this.llmImageCache.set(cacheKey, asset);
      if (this.llmImageCache.size > LLM_IMAGE_CACHE_MAX_ENTRIES) {
        const oldestKey = this.llmImageCache.keys().next().value;
        if (oldestKey !== undefined) {
          this.llmImageCache.delete(oldestKey);
        }
      }
      return asset;
    })().finally(() => {
      this.llmImageInFlight.delete(cacheKey);
    });

    this.llmImageInFlight.set(cacheKey, job);
    return job;
  }
}
