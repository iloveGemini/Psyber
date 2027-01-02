import fs from "node:fs/promises";
import path from "node:path";
import type { Database } from "bun:sqlite";
import type { EmbeddingClient } from "../core/embedding.ts";
import { stripFrontmatter } from "../core/prompts.ts";
import { buildChunkEmbedPayload, splitCardIntoChunks, type CardChunk } from "./chunks.ts";
import type { CardIndexRow } from "./index.ts";

export interface EmbeddedCardChunk {
  chunk: CardChunk;
  vec: Float32Array;
}

/** 计算两个同维浮点向量的余弦相似度（裁至 [0, 1] 供记忆相关性排序使用） */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  if (na === 0 || nb === 0) return 0;
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  if (!Number.isFinite(denom) || denom <= 0) return 0;
  const sim = dot / denom;
  return Number.isFinite(sim) ? Math.max(0, sim) : 0;
}

/** 从一张卡的所有 chunk 向量中挑出与查询向量余弦相似度最高的一块 */
export function bestChunkMatch(
  queryVec: Float32Array,
  chunks: readonly EmbeddedCardChunk[],
): { score: number; chunk: CardChunk } | null {
  let bestScore = -1;
  let bestChunk: CardChunk | null = null;
  for (const item of chunks) {
    const sim = cosineSimilarity(queryVec, item.vec);
    if (sim > bestScore) {
      bestScore = sim;
      bestChunk = item.chunk;
    }
  }
  if (!bestChunk || bestScore < 0) return null;
  return { score: bestScore, chunk: bestChunk };
}

/** 计算两张多块卡片之间的最大块对块余弦相似度（供体检雷达识别长线卡后半段新增内容的相似旧卡） */
export function maxChunkPairSimilarity(
  chunksA: readonly EmbeddedCardChunk[],
  chunksB: readonly EmbeddedCardChunk[],
): number {
  let best = 0;
  for (const a of chunksA) {
    for (const b of chunksB) {
      const sim = cosineSimilarity(a.vec, b.vec);
      if (sim > best) best = sim;
    }
  }
  return best;
}

export function combineTimeoutSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  if (parent?.aborted) return parent;
  const safeMs = Number.isFinite(timeoutMs) ? Math.max(1, Math.floor(timeoutMs)) : 1_000;
  const timeoutSig = AbortSignal.timeout(safeMs);
  return parent ? AbortSignal.any([parent, timeoutSig]) : timeoutSig;
}

function decodeCachedFloat32(vec: Uint8Array, dim: number): Float32Array | null {
  if (!vec || vec.byteLength <= 0 || vec.byteLength % 4 !== 0) return null;
  if (dim > 0 && vec.byteLength !== dim * 4) return null;
  if (vec.byteOffset % 4 === 0) {
    return new Float32Array(vec.buffer, vec.byteOffset, vec.byteLength / 4);
  }
  const copy = vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength);
  return new Float32Array(copy);
}

export interface EnsureCardChunkEmbeddingsOptions {
  db: Database;
  memoryDir: string;
  rows: readonly CardIndexRow[];
  embedding: EmbeddingClient;
  nowMs: number;
  /** 单批次/单次请求基础超时（毫秒） */
  embedTimeoutMs: number;
  /** 可选整轮总超时上限（毫秒）；未指定时按缺失块数动态估算 */
  maxTotalTimeoutMs?: number;
  /** 可选自定义正文读取缓存函数（如召回单轮复用已读正文） */
  readCardBody?: (relPath: string) => Promise<string | null>;
  /** 可选外部输出 Map：即使后续分批中途超时抛错，已命中的缓存与已完成分批的块向量仍保留在其中 */
  outMap?: Map<string, EmbeddedCardChunk[]>;
  signal?: AbortSignal;
}

export interface EnsureCardEmbeddingsOptions {
  db: Database;
  memoryDir: string;
  rows: readonly CardIndexRow[];
  embedding: EmbeddingClient;
  nowMs: number;
  embedTimeoutMs: number;
  maxTotalTimeoutMs?: number;
  readCardBody?: (relPath: string) => Promise<string | null>;
  outMap?: Map<string, Float32Array>;
  signal?: AbortSignal;
}

interface CachedChunkRow {
  path: string;
  chunk_index: number;
  total_chunks: number;
  content_hash: string;
  chunk_hash: string;
  heading: string;
  char_start: number;
  char_end: number;
  dim: number;
  vec: Uint8Array;
}

interface MissingChunkTask {
  row: CardIndexRow;
  chunk: CardChunk;
  text: string;
  chunkHash: string;
}

/**
 * 批量读取并按需增量补算卡片分块向量缓存（`card_embeddings`）：
 * - 整卡 `content_hash` 命中时直接复用 SQLite 全部分块缓存（0 读盘、0 外部请求）；
 * - 卡片内容更新（如长线卡末尾追加新小节）时，逐块比对 `chunk_hash`，未变动的旧块直接复用缓存，只补算新增/变更块；
 * - 缺失块按 16 块分批补算并逐批落库检查点，即使中途超时或限流，已算出的块向量也不白费；
 * - 由 `memory/recall.ts` 与 `memory/radar.ts` 共同复用，保证单卡与长卡分块向量拼接口径 100% 一致。
 */
export async function ensureCardChunkEmbeddings(
  opts: EnsureCardChunkEmbeddingsOptions,
): Promise<Map<string, EmbeddedCardChunk[]>> {
  const { db, memoryDir, rows, embedding, nowMs, embedTimeoutMs, signal } = opts;
  const chunksByPath = opts.outMap ?? new Map<string, EmbeddedCardChunk[]>();
  if (rows.length === 0) return chunksByPath;

  const modelKey = embedding.modelKey;
  const readBody =
    opts.readCardBody ??
    (async (relPath: string): Promise<string | null> => {
      try {
        const raw = await fs.readFile(path.join(memoryDir, relPath), "utf8");
        return stripFrontmatter(raw).trim();
      } catch {
        return null;
      }
    });

  const cachedList = db
    .query(
      `SELECT path, chunk_index, total_chunks, content_hash, chunk_hash, heading, char_start, char_end, dim, vec
       FROM card_embeddings
       WHERE model_key = ?
       ORDER BY path ASC, chunk_index ASC`,
    )
    .all(modelKey) as CachedChunkRow[];

  const cachedByPath = new Map<string, CachedChunkRow[]>();
  for (const c of cachedList) {
    const arr = cachedByPath.get(c.path);
    if (arr) arr.push(c);
    else cachedByPath.set(c.path, [c]);
  }

  const missingTasks: MissingChunkTask[] = [];
  const trimTailStmt = db.query(
    "DELETE FROM card_embeddings WHERE path = ? AND model_key = ? AND chunk_index >= ?",
  );
  const upsertStmt = db.query(
    `INSERT INTO card_embeddings (
       path, model_key, chunk_index, total_chunks, content_hash, chunk_hash, heading, char_start, char_end, dim, vec, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(path, model_key, chunk_index) DO UPDATE SET
       total_chunks = excluded.total_chunks,
       content_hash = excluded.content_hash,
       chunk_hash = excluded.chunk_hash,
       heading = excluded.heading,
       char_start = excluded.char_start,
       char_end = excluded.char_end,
       dim = excluded.dim,
       vec = excluded.vec,
       updated_at = excluded.updated_at`,
  );

  // 需要同步更新 content_hash / 偏移或删除多余尾块的缓存命中记录
  const reuseUpdates: Array<{
    row: CardIndexRow;
    chunk: CardChunk;
    chunkHash: string;
    vec: Float32Array;
  }> = [];
  const tailTrims: Array<{ path: string; chunkCount: number }> = [];

  for (const row of rows) {
    const cachedRows = cachedByPath.get(row.path);
    const expectedTotal = cachedRows?.[0]?.total_chunks ?? 0;
    // 快路径：整卡 content_hash 一致、块数与 total_chunks 精确相等且块索引连续，直接 0 读盘复用
    if (
      cachedRows &&
      cachedRows.length > 0 &&
      expectedTotal > 0 &&
      cachedRows.length === expectedTotal &&
      cachedRows.every(
        (c, idx) =>
          c.content_hash === row.content_hash &&
          c.chunk_index === idx &&
          c.total_chunks === expectedTotal,
      )
    ) {
      const decodedList: EmbeddedCardChunk[] = [];
      let allValid = true;
      for (const c of cachedRows) {
        const decoded = decodeCachedFloat32(c.vec, c.dim);
        if (!decoded) {
          allValid = false;
          break;
        }
        decodedList.push({
          chunk: {
            chunkIndex: c.chunk_index,
            heading: c.heading,
            // 快路径暂不读正文；需要正文文本时调用方通过 readCardBody + charStart/charEnd 切片即可
            text: "",
            charStart: c.char_start,
            charEnd: c.char_end,
            totalChunks: cachedRows.length,
          },
          vec: decoded,
        });
      }
      if (allValid) {
        chunksByPath.set(row.path, decodedList);
        continue;
      }
    }

    // 慢路径：读取正文并分块，逐块按 chunk_hash 复用未改动块的向量
    const rawBody = await readBody(row.path);
    if (rawBody === null) continue;
    const chunks = splitCardIntoChunks(rawBody);
    const cachedByChunkHash = new Map<string, Float32Array>();
    if (cachedRows) {
      for (const c of cachedRows) {
        const decoded = decodeCachedFloat32(c.vec, c.dim);
        if (decoded && c.chunk_hash) {
          cachedByChunkHash.set(c.chunk_hash, decoded);
        }
      }
    }

    const assembled: EmbeddedCardChunk[] = [];
    for (const chunk of chunks) {
      const { text, chunkHash } = buildChunkEmbedPayload(row, chunk);
      const reusedVec = cachedByChunkHash.get(chunkHash);
      if (reusedVec) {
        assembled.push({ chunk, vec: reusedVec });
        reuseUpdates.push({ row, chunk, chunkHash, vec: reusedVec });
      } else {
        missingTasks.push({ row, chunk, text, chunkHash });
      }
    }
    if (assembled.length > 0) {
      chunksByPath.set(row.path, assembled);
    }
    if (cachedRows && cachedRows.length > chunks.length) {
      tailTrims.push({ path: row.path, chunkCount: chunks.length });
    }
  }

  // 把 chunk_hash 复用的记录与截断尾块先落库对齐 content_hash，确保下次走快路径
  if (reuseUpdates.length > 0 || tailTrims.length > 0) {
    const syncTx = db.transaction(() => {
      for (const item of reuseUpdates) {
        const blob = new Uint8Array(item.vec.buffer, item.vec.byteOffset, item.vec.byteLength);
        upsertStmt.run(
          item.row.path,
          modelKey,
          item.chunk.chunkIndex,
          item.chunk.totalChunks,
          item.row.content_hash,
          item.chunkHash,
          item.chunk.heading,
          item.chunk.charStart,
          item.chunk.charEnd,
          item.vec.length,
          blob,
          nowMs,
        );
      }
      for (const trim of tailTrims) {
        trimTailStmt.run(trim.path, modelKey, trim.chunkCount);
      }
    });
    syncTx();
  }

  if (missingTasks.length === 0) {
    return chunksByPath;
  }

  const dynamicTimeout = Math.max(
    embedTimeoutMs,
    Math.min(60_000, embedTimeoutMs * Math.ceil(missingTasks.length / 8)),
  );
  const batchTimeout =
    opts.maxTotalTimeoutMs !== undefined
      ? Math.max(200, Math.min(dynamicTimeout, opts.maxTotalTimeoutMs))
      : dynamicTimeout;
  const deadline = Date.now() + batchTimeout;
  const batchSize = 16;

  for (let offset = 0; offset < missingTasks.length; offset += batchSize) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
    }
    const batch = missingTasks.slice(offset, offset + batchSize);
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`Embedding batch deadline exceeded after ${offset}/${missingTasks.length} chunks`);
    }
    const chunkTimeout = Math.max(200, Math.min(embedTimeoutMs * 2, remainingMs));

    let batchVecs: Float32Array[];
    if (embedding.embedBatch) {
      batchVecs = await embedding.embedBatch(
        batch.map((m) => m.text),
        {
          purpose: "embedding",
          signal: combineTimeoutSignal(signal, chunkTimeout),
          taskType: "document",
        },
      );
    } else {
      batchVecs = [];
      for (const m of batch) {
        const itemRemaining = deadline - Date.now();
        if (itemRemaining <= 0) {
          throw new Error("Embedding batch deadline exceeded");
        }
        batchVecs.push(
          await embedding.embed(m.text, {
            purpose: "embedding",
            signal: combineTimeoutSignal(signal, Math.min(embedTimeoutMs, itemRemaining)),
            taskType: "document",
          }),
        );
      }
    }

    if (batchVecs.length !== batch.length) {
      throw new Error(
        `Embedding client returned ${batchVecs.length} vectors for ${batch.length} chunks`,
      );
    }

    const tx = db.transaction(() => {
      for (let j = 0; j < batch.length; j++) {
        const vec = batchVecs[j]!;
        const task = batch[j]!;
        const blob = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
        upsertStmt.run(
          task.row.path,
          modelKey,
          task.chunk.chunkIndex,
          task.chunk.totalChunks,
          task.row.content_hash,
          task.chunkHash,
          task.chunk.heading,
          task.chunk.charStart,
          task.chunk.charEnd,
          vec.length,
          blob,
          nowMs,
        );
        const list = chunksByPath.get(task.row.path) ?? [];
        const existingIdx = list.findIndex((x) => x.chunk.chunkIndex === task.chunk.chunkIndex);
        if (existingIdx >= 0) {
          list[existingIdx] = { chunk: task.chunk, vec };
        } else {
          list.push({ chunk: task.chunk, vec });
          list.sort((a, b) => a.chunk.chunkIndex - b.chunk.chunkIndex);
        }
        chunksByPath.set(task.row.path, list);
      }
    });
    tx();
  }

  return chunksByPath;
}

/**
 * 向后兼容封装：按卡返回首块向量（底层复用 `ensureCardChunkEmbeddings`）。
 */
export async function ensureCardEmbeddings(
  opts: EnsureCardEmbeddingsOptions,
): Promise<Map<string, Float32Array>> {
  const vecByPath = opts.outMap ?? new Map<string, Float32Array>();
  const chunkMap = new Map<string, EmbeddedCardChunk[]>();
  try {
    await ensureCardChunkEmbeddings({
      ...opts,
      outMap: chunkMap,
    });
  } finally {
    for (const [p, list] of chunkMap.entries()) {
      if (list.length > 0) {
        vecByPath.set(p, list[0]!.vec);
      }
    }
  }
  return vecByPath;
}
