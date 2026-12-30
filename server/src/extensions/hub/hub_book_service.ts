import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ulid } from "../../core/ulid.ts";
import {
  extractEpubTocEntries,
  formatBookParagraphForLlm,
  inferBookFormatFromFilename,
  parseBookBytes,
  parseBookImageToken,
  type BookFormat,
  type ParsedBookChapter,
  type ParsedBookImage,
  type ParsedBookResult,
} from "./book_parser.ts";
import { extractBookSpineStyle } from "./book_spine.ts";
import {
  mapNoteRow,
  normalizeMemoryThreadPath,
  type HubBookChapterRow,
  type HubNoteRow,
  type HubServiceHost,
} from "./hub_service_helpers.ts";
import {
  BOOK_CHAPTER_STRIDE,
  BOOK_SPINE_STYLE_VERSION,
  decodeBookProgress,
  encodeBookProgress,
  formatBookNoteAnchorLabel,
  HubError,
  isSpoilerLocked,
  isValidParticipantStatus,
  normalizeMatchKey,
  type HubActor,
  type HubBookChapterDetail,
  type HubBookChapterSummary,
  type HubBookMeta,
  type HubBookSearchHit,
  type HubBookSearchResult,
  type HubBookTocEntry,
  type HubBookTocView,
  type HubItemRecord,
  type HubItemSummary,
  type HubNoteView,
  type HubParticipantRecord,
  type HubParticipantStatus,
} from "./types.ts";

export class HubBookService {
  private readonly tocDepthBackfilled = new Set<string>();
  private readonly inFlightSpineBackfill = new Map<string, Promise<void>>();
  private readonly spineBackfillQueue: Array<{ itemId: string; coverMediaHash: string }> = [];
  private readonly spineBackfillQueuedIds = new Set<string>();
  private readonly spineBackfillAttempted = new Set<string>();
  private spineBackfillUpdatedSinceNotify = 0;
  private spineBackfillLastUpdatedId: string | null = null;

  constructor(private readonly host: HubServiceHost) {}

  stop(): void {
    this.spineBackfillQueue.length = 0;
    this.spineBackfillQueuedIds.clear();
  }

  clearSpineBackfillAttempted(itemId: string): void {
    this.spineBackfillAttempted.delete(itemId);
  }

  async flushSpineBackfill(): Promise<void> {
    while (this.inFlightSpineBackfill.size > 0 || this.spineBackfillQueue.length > 0) {
      if (this.host.isStopped()) break;
      this.pumpBookSpineBackfill();
      if (this.inFlightSpineBackfill.size === 0) break;
      await Promise.allSettled(Array.from(this.inFlightSpineBackfill.values()));
    }
  }

  // ── 书房（Phase 2：纯手账建档 + EPUB/TXT/MD 电子书解析与读取） ───────────

  createBookItemInternal(input: {
    title: string;
    subtitle?: string | null;
    creator?: string | null;
    year?: number | null;
    overview?: string | null;
    tags?: string[];
    externalRef?: string | null;
    memoryThreadPath?: string | null;
    createdBy: HubActor;
    status?: HubParticipantStatus;
    recommendationNote?: string | null;
    isbn?: string | null;
    publisher?: string | null;
  }): HubItemSummary {
    const title = (input.title ?? "").trim();
    if (!title) {
      throw new HubError("INVALID_TITLE", "书名不能为空", 400);
    }

    const nowMs = this.host.deps.clock.now();
    const id = ulid(nowMs);
    const matchKey = normalizeMatchKey(title);
    const locked = new Set<string>();
    const subtitle = typeof input.subtitle === "string" && input.subtitle.trim() ? input.subtitle.trim() : null;
    if (subtitle !== null) locked.add("subtitle");
    const creator = typeof input.creator === "string" && input.creator.trim() ? input.creator.trim() : null;
    if (creator !== null) locked.add("creator");
    const year =
      typeof input.year === "number" && Number.isFinite(input.year) && input.year >= 1400 && input.year <= 2100
        ? Math.floor(input.year)
        : null;
    if (year !== null) locked.add("year");
    const overview = typeof input.overview === "string" && input.overview.trim() ? input.overview.trim() : null;
    if (overview !== null) locked.add("overview");
    const tags = Array.isArray(input.tags)
      ? input.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim())
      : [];
    if (tags.length > 0) locked.add("tags");
    const externalRef =
      typeof input.externalRef === "string" && input.externalRef.trim() ? input.externalRef.trim() : null;
    if (externalRef !== null) locked.add("external_ref");
    const memoryThreadPath = normalizeMemoryThreadPath(input.memoryThreadPath);

    const isbn = typeof input.isbn === "string" && input.isbn.trim() ? input.isbn.trim().slice(0, 40) : undefined;
    const publisher =
      typeof input.publisher === "string" && input.publisher.trim() ? input.publisher.trim().slice(0, 120) : undefined;
    const meta: HubBookMeta = {
      hasContent: false,
      ...(isbn ? { isbn } : {}),
      ...(publisher ? { publisher } : {}),
    };

    this.host.deps.db
      .query(
        `INSERT INTO hub_items
         (id, kind, title, subtitle, creator, year, overview, cover_media_hash, tags_json, local_path, external_ref, memory_thread_path, meta_json, match_key, locked_fields_json, enrich_status, enriched_at, created_by, created_at, updated_at)
         VALUES (?, 'book', ?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, ?, 'done', ?, ?, ?, ?)`,
      )
      .run(
        id,
        title,
        subtitle,
        creator,
        year,
        overview,
        JSON.stringify(tags),
        externalRef,
        memoryThreadPath,
        JSON.stringify(meta),
        matchKey,
        JSON.stringify(Array.from(locked)),
        nowMs,
        input.createdBy,
        nowMs,
        nowMs,
      );

    if (input.status && isValidParticipantStatus(input.status)) {
      this.host.upsertParticipant(id, input.createdBy, {
        status: input.status,
        ...(input.recommendationNote
          ? { recommendedBy: input.createdBy, recommendationNote: input.recommendationNote }
          : {}),
      });
    }

    this.host.deps.onUpdated?.(id);
    return this.host.getItemSummary(id)!;
  }


  private resolveAllowedLibraryFile(rawFilePath: string): string {
    const trimmed = rawFilePath.trim();
    if (!trimmed) {
      throw new HubError("INVALID_PATH", "本地电子书路径不能为空", 400);
    }
    const allowedDirs = this.host.getHubConfig().libraryDirs;
    if (allowedDirs.length === 0) {
      throw new HubError(
        "LIBRARY_DIR_NOT_CONFIGURED",
        "尚未在配置 hub.libraryDirs 中授权本机电子书目录，请改用文件上传或先配置目录白名单",
        403,
      );
    }
    const resolvedTarget = path.resolve(trimmed);
    if (!existsSync(resolvedTarget)) {
      throw new HubError("FILE_NOT_FOUND", "找不到指定的本地电子书文件", 404);
    }
    let realTarget: string;
    try {
      realTarget = realpathSync(resolvedTarget);
    } catch {
      throw new HubError("FILE_NOT_FOUND", "无法访问指定的本地电子书文件", 404);
    }
    let allowed = false;
    for (const dir of allowedDirs) {
      try {
        const realDir = realpathSync(path.resolve(dir));
        if (realTarget === realDir || realTarget.startsWith(`${realDir}${path.sep}`)) {
          allowed = true;
          break;
        }
      } catch {
        // 忽略不存在的白名单目录
      }
    }
    if (!allowed) {
      throw new HubError("PATH_NOT_ALLOWED", "该文件不在 hub.libraryDirs 授权目录内，已拒绝访问", 403);
    }
    const st = statSync(realTarget);
    if (!st.isFile()) {
      throw new HubError("INVALID_PATH", "路径指向的不是普通文件", 400);
    }
    return realTarget;
  }

  private persistParsedBookChapters(itemId: string, parsed: ParsedBookResult): void {
    const tx = this.host.deps.db.transaction(() => {
      this.host.deps.db.query("DELETE FROM hub_book_chapters WHERE item_id = ?").run(itemId);
      const stmt = this.host.deps.db.query(
        `INSERT INTO hub_book_chapters
         (item_id, chapter_index, title, char_count, para_count, content_json, source_hash, depth)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const ch of parsed.chapters) {
        stmt.run(
          itemId,
          ch.chapterIndex,
          ch.title,
          ch.charCount,
          ch.paraCount,
          JSON.stringify(ch.paragraphs),
          parsed.sourceHash,
          ch.depth ?? 0,
        );
      }
    });
    tx();
    this.tocDepthBackfilled.add(itemId);
  }

  private async persistParsedBookImages(images: ParsedBookImage[], nowMs: number): Promise<void> {
    for (const img of images) {
      try {
        await this.host.deps.media.save({
          bytes: img.bytes,
          mimeType: img.mimeType,
          origin: "hub_book_image",
          pinned: true,
          nowMs,
        });
      } catch {
        // 单张插图入库失败不阻断正文导入
      }
    }
  }

  /**
   * 导入电子书（.epub / .txt / .md）：
   * - 支持客户端上传 bytes（托管至 <dataDir>/library/books/<itemId>/source.<ext>）
   * - 或从 config.hub.libraryDirs 授权目录直接按路径导入
   * - 可新建作品，也可通过 itemId 挂载到已有纸质书档案
   */
  async importBookFile(input: {
    itemId?: string;
    bytes?: Uint8Array;
    filename?: string;
    localFilePath?: string;
    title?: string;
    creator?: string;
    status?: HubParticipantStatus;
    createdBy?: HubActor;
  }): Promise<HubItemSummary> {
    const cfg = this.host.getHubConfig().book;
    const maxBytes = cfg.maxFileSizeMb * 1024 * 1024;
    const createdBy: HubActor = input.createdBy === "resident" ? "resident" : "user";

    let rawBytes: Uint8Array;
    let filename: string;
    let externalReadOnlyPath: string | null = null;

    if (input.bytes) {
      rawBytes = input.bytes;
      filename = (input.filename ?? "").trim() || "book.txt";
    } else if (input.localFilePath) {
      const realPath = this.resolveAllowedLibraryFile(input.localFilePath);
      const st = statSync(realPath);
      if (st.size > maxBytes) {
        throw new HubError("BOOK_TOO_LARGE", `电子书体积超过上限（最大 ${cfg.maxFileSizeMb} MB）`, 400);
      }
      rawBytes = new Uint8Array(readFileSync(realPath));
      filename = path.basename(realPath);
      externalReadOnlyPath = realPath;
    } else {
      throw new HubError("MISSING_FILE", "请上传电子书文件或提供授权目录内的本地路径", 400);
    }

    if (rawBytes.byteLength === 0) {
      throw new HubError("EMPTY_FILE", "电子书文件为空", 400);
    }
    if (rawBytes.byteLength > maxBytes) {
      throw new HubError("BOOK_TOO_LARGE", `电子书体积超过上限（最大 ${cfg.maxFileSizeMb} MB）`, 400);
    }

    const format = inferBookFormatFromFilename(filename);
    if (!format) {
      throw new HubError("UNSUPPORTED_BOOK_FORMAT", "目前仅支持导入 .epub、.txt 或 .md 电子书", 400);
    }

    const parsed = parseBookBytes(rawBytes, filename, format);
    const nowMs = this.host.deps.clock.now();

    let item: HubItemRecord;
    let isNew = false;

    if (input.itemId) {
      const existing = this.host.getItemById(input.itemId);
      if (!existing) {
        throw new HubError("ITEM_NOT_FOUND", "找不到要挂载电子书的目标书籍", 404);
      }
      if (existing.kind !== "book") {
        throw new HubError("INVALID_KIND", "只能给书房（book）品类作品挂载电子书", 400);
      }
      item = existing;
    } else {
      const resolvedTitle = (input.title ?? "").trim() || parsed.title;
      const summary = this.createBookItemInternal({
        title: resolvedTitle,
        creator: (input.creator ?? "").trim() || parsed.creator || null,
        year: parsed.year ?? null,
        overview: parsed.overview ?? null,
        tags: parsed.tags,
        isbn: parsed.isbn ?? null,
        publisher: parsed.publisher ?? null,
        createdBy,
        status: input.status ?? "want",
      });
      item = summary.item;
      isNew = true;
    }

    // 落盘托管文件（若为上传模式）或记录外部白名单路径
    let storedLocalPath: string;
    if (externalReadOnlyPath) {
      storedLocalPath = externalReadOnlyPath;
    } else {
      const bookDir = path.join(this.host.deps.dataDir, "library", "books", item.id);
      mkdirSync(bookDir, { recursive: true });
      // 清理旧格式托管文件（如原为 txt 替换为 epub）
      for (const oldExt of ["epub", "txt", "md"]) {
        const oldPath = path.join(bookDir, `source.${oldExt}`);
        if (oldExt !== format && existsSync(oldPath)) {
          try {
            rmSync(oldPath, { force: true });
          } catch {
            // 忽略清理失败
          }
        }
      }
      const targetFile = path.join(bookDir, `source.${format}`);
      writeFileSync(targetFile, rawBytes);
      storedLocalPath = path.posix.join("library", "books", item.id, `source.${format}`);
    }

    // 写入章节派生索引与正文插图
    this.persistParsedBookChapters(item.id, parsed);
    if (parsed.images.length > 0) {
      await this.persistParsedBookImages(parsed.images, nowMs);
    }

    // 封面提取（未锁定封面或新书时写入 media/）并同步识别双色/色带书脊配方
    const locked = new Set(item.lockedFields);
    let coverMediaHash = item.coverMediaHash;
    let extractedSpineStyle = (item.meta as HubBookMeta).spineStyle;
    if (parsed.cover && (!coverMediaHash || !locked.has("cover_media_hash"))) {
      try {
        const asset = await this.host.deps.media.save({
          bytes: parsed.cover.bytes,
          mimeType: parsed.cover.mimeType,
          origin: "hub_cover",
          pinned: true,
          nowMs,
        });
        coverMediaHash = asset.hash;
        this.spineBackfillAttempted.delete(item.id);
        extractedSpineStyle = await extractBookSpineStyle(
          parsed.cover.bytes,
          parsed.cover.mimeType,
          item.id,
        );
      } catch {
        // 封面入库失败不阻断正文导入
      }
    }

    const nextTitle = isNew || !locked.has("title") ? (input.title?.trim() || item.title || parsed.title) : item.title;
    const nextCreator =
      !locked.has("creator") && !item.creator && parsed.creator ? parsed.creator : item.creator;
    const nextYear = !locked.has("year") && item.year === null && parsed.year ? parsed.year : item.year;
    const nextOverview =
      !locked.has("overview") && !item.overview && parsed.overview ? parsed.overview : item.overview;
    const nextTags =
      !locked.has("tags") && item.tags.length === 0 && parsed.tags.length > 0 ? parsed.tags : item.tags;

    const nextMeta: HubBookMeta = {
      ...(item.meta as HubBookMeta),
      format: parsed.format,
      hasContent: true,
      chapterCount: parsed.chapters.length,
      totalChars: parsed.totalChars,
      sourceHash: parsed.sourceHash,
      fileName: path.basename(filename),
      ...(parsed.isbn && !item.meta.isbn ? { isbn: parsed.isbn } : {}),
      ...(parsed.publisher && !item.meta.publisher ? { publisher: parsed.publisher } : {}),
      ...(extractedSpineStyle ? { spineStyle: extractedSpineStyle } : {}),
    };
    if (parsed.tocEntries && parsed.tocEntries.length > 0) {
      nextMeta.tocEntries = parsed.tocEntries;
    } else {
      delete nextMeta.tocEntries;
    }

    this.host.deps.db
      .query(
        `UPDATE hub_items
         SET title = ?, creator = ?, year = ?, overview = ?, cover_media_hash = ?,
             tags_json = ?, local_path = ?, meta_json = ?, match_key = ?,
             enrich_status = 'done', enriched_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextTitle,
        nextCreator,
        nextYear,
        nextOverview,
        coverMediaHash,
        JSON.stringify(nextTags),
        storedLocalPath,
        JSON.stringify(nextMeta),
        normalizeMatchKey(nextTitle),
        nowMs,
        nowMs,
        item.id,
      );

    // 若已有参与者进度，同步补齐 progressMax
    this.host.deps.db
      .query("UPDATE hub_participants SET progress_max = ? WHERE item_id = ? AND progress_unit = 'chapter'")
      .run(parsed.chapters.length, item.id);

    this.host.deps.onUpdated?.(item.id);
    return this.host.getItemSummary(item.id)!;
  }

  /** 从磁盘源文件重新解析并重建 hub_book_chapters 派生索引（同时补落正文插图） */
  async reindexBook(itemId: string): Promise<HubBookTocView> {
    const item = this.host.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这本书", 404);
    }
    if (item.kind !== "book") {
      throw new HubError("INVALID_KIND", "仅书房（book）品类支持章节重建", 400);
    }
    if (!item.localPath) {
      throw new HubError("NO_BOOK_CONTENT", "这本书还没有导入电子书源文件", 400);
    }

    let absPath: string;
    if (path.isAbsolute(item.localPath)) {
      absPath = this.resolveAllowedLibraryFile(item.localPath);
    } else {
      const candidate = path.resolve(this.host.deps.dataDir, item.localPath);
      const managedRoot = path.resolve(this.host.deps.dataDir, "library", "books");
      if (!candidate.startsWith(`${managedRoot}${path.sep}`)) {
        throw new HubError("PATH_NOT_ALLOWED", "电子书路径越界，已拒绝读取", 403);
      }
      if (!existsSync(candidate)) {
        throw new HubError("FILE_NOT_FOUND", "托管电子书源文件已丢失，请重新上传导入", 404);
      }
      absPath = candidate;
    }

    const bytes = new Uint8Array(readFileSync(absPath));
    const formatHint = item.meta.format as BookFormat | undefined;
    const parsed = parseBookBytes(bytes, item.meta.fileName ?? path.basename(absPath), formatHint);
    this.persistParsedBookChapters(itemId, parsed);
    this.reanchorBookNotes(itemId, parsed.chapters);

    const nowMs = this.host.deps.clock.now();
    if (parsed.images.length > 0) {
      await this.persistParsedBookImages(parsed.images, nowMs);
    }
    const nextMeta: HubBookMeta = {
      ...(item.meta as HubBookMeta),
      format: parsed.format,
      hasContent: true,
      chapterCount: parsed.chapters.length,
      totalChars: parsed.totalChars,
      sourceHash: parsed.sourceHash,
    };
    if (parsed.tocEntries && parsed.tocEntries.length > 0) {
      nextMeta.tocEntries = parsed.tocEntries;
    } else {
      delete nextMeta.tocEntries;
    }
    this.host.deps.db
      .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextMeta), nowMs, itemId);
    this.host.deps.db
      .query("UPDATE hub_participants SET progress_max = ? WHERE item_id = ? AND progress_unit = 'chapter'")
      .run(parsed.chapters.length, itemId);

    this.host.deps.onUpdated?.(itemId);
    return this.getBookToc(itemId);
  }

  private static normalizeQuoteForMatch(text: string): string {
    return text.replace(/\s+/g, "").trim();
  }

  /** 写入书房批注时，若目标段不包含 quoteText，则在同章内自动吸附到最接近的匹配段。 */
  snapBookNoteAnchorInChapter(
    itemId: string,
    anchorOrder: number,
    quoteText: string,
  ): { anchorOrder: number; anchorLabel: string | null } | null {
    const { chapterIndex, paraIndex } = decodeBookProgress(anchorOrder);
    if (chapterIndex < 1) return null;
    const row = this.host.deps.db
      .query("SELECT content_json FROM hub_book_chapters WHERE item_id = ? AND chapter_index = ?")
      .get(itemId, chapterIndex) as { content_json: string } | null;
    if (!row) return null;
    let paragraphs: string[] = [];
    try {
      const parsed = JSON.parse(row.content_json);
      if (Array.isArray(parsed)) {
        paragraphs = parsed.filter((x): x is string => typeof x === "string");
      }
    } catch {
      return null;
    }
    if (paragraphs.length === 0) return null;

    const imgToken = parseBookImageToken(quoteText);
    const normQuote = HubBookService.normalizeQuoteForMatch(quoteText);
    const matchesPara = (p: string): boolean => {
      if (imgToken) {
        return parseBookImageToken(p)?.hash === imgToken.hash;
      }
      if (p.includes(quoteText)) return true;
      if (normQuote.length >= 4 && HubBookService.normalizeQuoteForMatch(p).includes(normQuote)) {
        return true;
      }
      return false;
    };

    if (paraIndex >= 0 && paraIndex < paragraphs.length && matchesPara(paragraphs[paraIndex]!)) {
      return null;
    }

    let bestPara = -1;
    let bestDist = Infinity;
    for (let i = 0; i < paragraphs.length; i++) {
      if (!matchesPara(paragraphs[i]!)) continue;
      const dist = Math.abs(i - paraIndex);
      if (dist < bestDist) {
        bestDist = dist;
        bestPara = i;
      }
    }
    if (bestPara < 0) return null;
    return {
      anchorOrder: encodeBookProgress(chapterIndex, bestPara),
      anchorLabel: formatBookNoteAnchorLabel(chapterIndex, bestPara),
    };
  }

  /**
   * 书房重索引后的批注无损重锚：
   * 以 quote_text（或插图 hash）为第一锚点，在重新解析的章节段落中找回真正位置，
   * 多处命中时取离旧坐标最近的候选，并事务更新 anchor_order / anchor_label。
   */
  private reanchorBookNotes(itemId: string, chapters: ParsedBookChapter[]): number {
    if (chapters.length === 0) return 0;
    const noteRows = this.host.deps.db
      .query("SELECT id, anchor_order, anchor_label, quote_text FROM hub_notes WHERE item_id = ?")
      .all(itemId) as Array<{
      id: string;
      anchor_order: number;
      anchor_label: string | null;
      quote_text: string | null;
    }>;
    if (noteRows.length === 0) return 0;

    const normalizedChapters = chapters.map((ch) => ({
      chapterIndex: ch.chapterIndex,
      paragraphs: ch.paragraphs,
      normParagraphs: ch.paragraphs.map((p) => HubBookService.normalizeQuoteForMatch(p)),
      imageHashes: ch.paragraphs.map((p) => parseBookImageToken(p)?.hash ?? null),
    }));

    const updates: Array<{ id: string; anchorOrder: number; anchorLabel: string | null }> = [];
    for (const note of noteRows) {
      const rawQuote = (note.quote_text ?? "").trim();
      if (!rawQuote) continue;
      const oldCoord = decodeBookProgress(note.anchor_order);
      const imgToken = parseBookImageToken(rawQuote);
      const normQuote = HubBookService.normalizeQuoteForMatch(rawQuote);

      const candidates: Array<{ chapterIndex: number; paraIndex: number }> = [];
      if (imgToken) {
        for (const ch of normalizedChapters) {
          for (let i = 0; i < ch.imageHashes.length; i++) {
            if (ch.imageHashes[i] === imgToken.hash) {
              candidates.push({ chapterIndex: ch.chapterIndex, paraIndex: i });
            }
          }
        }
      } else {
        for (const ch of normalizedChapters) {
          for (let i = 0; i < ch.paragraphs.length; i++) {
            if (ch.paragraphs[i]!.includes(rawQuote)) {
              candidates.push({ chapterIndex: ch.chapterIndex, paraIndex: i });
            }
          }
        }
        if (candidates.length === 0 && normQuote.length >= 4) {
          for (const ch of normalizedChapters) {
            for (let i = 0; i < ch.normParagraphs.length; i++) {
              if (ch.normParagraphs[i]!.includes(normQuote)) {
                candidates.push({ chapterIndex: ch.chapterIndex, paraIndex: i });
              }
            }
          }
        }
      }

      if (candidates.length === 0) continue;
      let best = candidates[0]!;
      let bestScore =
        Math.abs(best.chapterIndex - oldCoord.chapterIndex) * 1000 +
        Math.abs(best.paraIndex - oldCoord.paraIndex);
      for (let k = 1; k < candidates.length; k++) {
        const c = candidates[k]!;
        const score =
          Math.abs(c.chapterIndex - oldCoord.chapterIndex) * 1000 +
          Math.abs(c.paraIndex - oldCoord.paraIndex);
        if (score < bestScore) {
          bestScore = score;
          best = c;
        }
      }

      const nextAnchorOrder = encodeBookProgress(best.chapterIndex, best.paraIndex);
      const nextAnchorLabel = formatBookNoteAnchorLabel(best.chapterIndex, best.paraIndex);
      if (nextAnchorOrder !== note.anchor_order || nextAnchorLabel !== note.anchor_label) {
        updates.push({
          id: note.id,
          anchorOrder: nextAnchorOrder,
          anchorLabel: nextAnchorLabel,
        });
      }
    }

    if (updates.length > 0) {
      const tx = this.host.deps.db.transaction(() => {
        const stmt = this.host.deps.db.query(
          "UPDATE hub_notes SET anchor_order = ?, anchor_label = ? WHERE id = ?",
        );
        for (const u of updates) {
          stmt.run(u.anchorOrder, u.anchorLabel, u.id);
        }
      });
      tx();
    }
    return updates.length;
  }

  /** 已入库旧书懒回填书脊配色配方（有界并发队列，仅更新 meta_json，批量合并通知，避免冷启动并发风暴）。 */
  scheduleBookSpineBackfill(itemId: string, coverMediaHash: string): void {
    if (this.host.isStopped()) return;
    if (
      this.spineBackfillAttempted.has(itemId) ||
      this.inFlightSpineBackfill.has(itemId) ||
      this.spineBackfillQueuedIds.has(itemId)
    ) {
      return;
    }
    this.spineBackfillQueuedIds.add(itemId);
    this.spineBackfillQueue.push({ itemId, coverMediaHash });
    this.pumpBookSpineBackfill();
  }

  pumpBookSpineBackfill(): void {
    const MAX_CONCURRENCY = 2;
    while (
      !this.host.isStopped() &&
      this.inFlightSpineBackfill.size < MAX_CONCURRENCY &&
      this.spineBackfillQueue.length > 0
    ) {
      const task = this.spineBackfillQueue.shift()!;
      this.spineBackfillQueuedIds.delete(task.itemId);
      if (this.spineBackfillAttempted.has(task.itemId) || this.inFlightSpineBackfill.has(task.itemId)) {
        continue;
      }

      const job = (async () => {
        const media = await this.host.deps.media.read(task.coverMediaHash);
        if (this.host.isStopped()) return;
        if (!media || media.expired || media.bytes.byteLength === 0) {
          this.spineBackfillAttempted.add(task.itemId);
          return;
        }
        const spineStyle = await extractBookSpineStyle(media.bytes, media.mimeType, task.itemId);
        if (this.host.isStopped()) return;
        const latest = this.host.getItemById(task.itemId);
        if (!latest || latest.kind !== "book" || latest.coverMediaHash !== task.coverMediaHash) {
          return;
        }
        if (latest.meta.spineStyle?.version === BOOK_SPINE_STYLE_VERSION) {
          this.spineBackfillAttempted.add(task.itemId);
          return;
        }
        const nextMeta: HubBookMeta = {
          ...(latest.meta as HubBookMeta),
          spineStyle,
        };
        this.host.deps.db
          .query("UPDATE hub_items SET meta_json = ? WHERE id = ?")
          .run(JSON.stringify(nextMeta), task.itemId);
        this.spineBackfillAttempted.add(task.itemId);
        this.spineBackfillUpdatedSinceNotify += 1;
        this.spineBackfillLastUpdatedId = task.itemId;
      })()
        .catch(() => {
          // 临时异常不写入 spineBackfillAttempted，允许后续列表访问重试
        })
        .finally(() => {
          this.inFlightSpineBackfill.delete(task.itemId);
          if (!this.host.isStopped()) {
            this.pumpBookSpineBackfill();
            const drained =
              this.inFlightSpineBackfill.size === 0 && this.spineBackfillQueue.length === 0;
            if (
              this.spineBackfillLastUpdatedId &&
              (drained || this.spineBackfillUpdatedSinceNotify >= 6)
            ) {
              const notifyId = this.spineBackfillLastUpdatedId;
              this.spineBackfillUpdatedSinceNotify = 0;
              this.spineBackfillLastUpdatedId = null;
              this.host.deps.onUpdated?.(notifyId);
            }
          }
        });

      this.inFlightSpineBackfill.set(task.itemId, job);
    }
  }

  /** 旧库已入库的 EPUB 无损按需回填目录缩进层级（不改 chapter_index 与正文）。 */
  private maybeBackfillTocDepths(
    item: HubItemRecord,
    rows: Array<{ chapter_index: number; title: string; depth: number }>,
  ): void {
    if (this.tocDepthBackfilled.has(item.id)) return;
    this.tocDepthBackfilled.add(item.id);
    if (rows.length === 0 || rows.some((r) => (r.depth ?? 0) > 0)) return;
    if ((item.meta.format as BookFormat | undefined) !== "epub" || !item.localPath) return;

    try {
      let absPath: string | null = null;
      if (path.isAbsolute(item.localPath)) {
        absPath = this.resolveAllowedLibraryFile(item.localPath);
      } else {
        const candidate = path.resolve(this.host.deps.dataDir, item.localPath);
        const managedRoot = path.resolve(this.host.deps.dataDir, "library", "books");
        if (candidate.startsWith(`${managedRoot}${path.sep}`) && existsSync(candidate)) {
          absPath = candidate;
        }
      }
      if (!absPath) return;
      const entries = extractEpubTocEntries(new Uint8Array(readFileSync(absPath)));
      if (entries.length === 0 || !entries.some((e) => e.depth > 0)) return;

      // 顺序贪心按标题匹配，只更新 depth，绝不改 chapter_index 或标题
      let cursor = 0;
      const updates: Array<{ chapterIndex: number; depth: number }> = [];
      for (const row of rows) {
        const rowTitle = row.title.trim();
        let matchedIdx = -1;
        for (let j = cursor; j < entries.length; j++) {
          if (entries[j]!.title.trim() === rowTitle) {
            matchedIdx = j;
            break;
          }
        }
        if (matchedIdx >= 0) {
          const d = entries[matchedIdx]!.depth;
          if (d > 0) {
            row.depth = d;
            updates.push({ chapterIndex: row.chapter_index, depth: d });
          }
          cursor = matchedIdx + 1;
        }
      }
      if (updates.length > 0) {
        const tx = this.host.deps.db.transaction(() => {
          const stmt = this.host.deps.db.query(
            "UPDATE hub_book_chapters SET depth = ? WHERE item_id = ? AND chapter_index = ?",
          );
          for (const u of updates) {
            stmt.run(u.depth, item.id, u.chapterIndex);
          }
        });
        tx();
      }
    } catch {
      // 静默跳过，保持 depth = 0
    }
  }

  getBookToc(itemId: string): HubBookTocView {
    const summary = this.host.getItemSummary(itemId);
    if (!summary) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这本书", 404);
    }
    if (summary.item.kind !== "book") {
      throw new HubError("INVALID_KIND", "该作品不是书房（book）品类", 400);
    }
    const rows = this.host.deps.db
      .query(
        "SELECT chapter_index, title, char_count, para_count, depth FROM hub_book_chapters WHERE item_id = ? ORDER BY chapter_index ASC",
      )
      .all(itemId) as Array<{
      chapter_index: number;
      title: string;
      char_count: number;
      para_count: number;
      depth: number;
    }>;

    this.maybeBackfillTocDepths(summary.item, rows);

    const chapters: HubBookChapterSummary[] = rows.map((r) => ({
      chapterIndex: r.chapter_index,
      title: r.title,
      charCount: r.char_count,
      paraCount: r.para_count,
      depth: r.depth ?? 0,
    }));
    const totalChars = chapters.reduce((sum, c) => sum + c.charCount, 0);

    const mapPartCoord = (p: HubParticipantRecord | null) => {
      if (!p) return null;
      const decoded = decodeBookProgress(p.progressValue);
      return {
        chapterIndex: decoded.chapterIndex,
        paraIndex: decoded.paraIndex,
        status: p.status,
      };
    };

    const rawTocEntries = Array.isArray(summary.item.meta.tocEntries)
      ? summary.item.meta.tocEntries
      : [];
    const validTocEntries: HubBookTocEntry[] = [];
    for (const raw of rawTocEntries) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as unknown as Record<string, unknown>;
      const title = typeof rec.title === "string" ? rec.title.trim() : "";
      const chIdx = typeof rec.chapterIndex === "number" ? Math.floor(rec.chapterIndex) : 0;
      const pIdx = typeof rec.paraIndex === "number" && rec.paraIndex >= 0 ? Math.floor(rec.paraIndex) : 0;
      const depth = typeof rec.depth === "number" && rec.depth >= 0 ? Math.min(3, Math.floor(rec.depth)) : 0;
      if (title && chIdx >= 1 && chIdx <= chapters.length) {
        validTocEntries.push({ title, chapterIndex: chIdx, paraIndex: pIdx, depth });
      }
    }
    const tocEntries: HubBookTocEntry[] =
      validTocEntries.length > 0
        ? validTocEntries
        : chapters.map((c) => ({
            title: c.title,
            chapterIndex: c.chapterIndex,
            paraIndex: 0,
            depth: c.depth ?? 0,
          }));

    const unseenMap = this.host.readUnseenMap();
    const unseenEntry = unseenMap[itemId];
    const hasUnreadNote =
      unseenEntry?.reason === "note" || typeof unseenEntry?.noteUpdatedAt === "number";
    const recentNoteHints = hasUnreadNote
      ? this.host.computeRecentNoteHintsForUser(summary.item, summary.participants.user, 12)
      : [];
    const recentNoteHint = recentNoteHints[0] ?? null;

    return {
      itemId,
      title: summary.item.title,
      format: (summary.item.meta.format as BookFormat | undefined) ?? null,
      hasContent: chapters.length > 0,
      chapterCount: chapters.length,
      totalChars,
      memoryThreadPath: summary.item.memoryThreadPath,
      chapters,
      tocEntries,
      participants: {
        user: mapPartCoord(summary.participants.user),
        resident: mapPartCoord(summary.participants.resident),
      },
      ...(recentNoteHint ? { recentNoteHint } : {}),
      ...(recentNoteHints.length > 0 ? { recentNoteHints } : {}),
    };
  }

  /** 读取单章完整段落数组与本章（按 viewer 视角过滤防剧透后的）批注 */
  getBookChapter(itemId: string, chapterIndex: number, viewer: HubActor): HubBookChapterDetail {
    const item = this.host.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这本书", 404);
    }
    if (item.kind !== "book") {
      throw new HubError("INVALID_KIND", "该作品不是书房（book）品类", 400);
    }
    if (!Number.isInteger(chapterIndex) || chapterIndex < 1) {
      throw new HubError("INVALID_CHAPTER", "章号须为正整数（从 1 开始）", 400);
    }

    const row = this.host.deps.db
      .query("SELECT * FROM hub_book_chapters WHERE item_id = ? AND chapter_index = ?")
      .get(itemId, chapterIndex) as HubBookChapterRow | null;
    if (!row) {
      throw new HubError("CHAPTER_NOT_FOUND", `找不到第 ${chapterIndex} 章`, 404);
    }

    const totalRow = this.host.deps.db
      .query("SELECT COUNT(*) AS cnt FROM hub_book_chapters WHERE item_id = ?")
      .get(itemId) as { cnt: number } | null;

    let paragraphs: string[] = [];
    try {
      const parsed = JSON.parse(row.content_json);
      if (Array.isArray(parsed)) {
        paragraphs = parsed.filter((x): x is string => typeof x === "string");
      }
    } catch {
      paragraphs = [];
    }

    const minAnchor = encodeBookProgress(chapterIndex, 0);
    const maxAnchor = encodeBookProgress(chapterIndex, BOOK_CHAPTER_STRIDE - 1);
    const viewerPart = this.host.getParticipant(itemId, viewer);
    const noteRows = this.host.deps.db
      .query(
        `SELECT * FROM hub_notes
         WHERE item_id = ? AND anchor_order >= ? AND anchor_order <= ?
         ORDER BY anchor_order ASC, created_at ASC`,
      )
      .all(itemId, minAnchor, maxAnchor) as HubNoteRow[];

    const notes: HubNoteView[] = noteRows.map((nr) => {
      const rec = mapNoteRow(nr);
      const isOwn = rec.actor === viewer;
      const locked =
        !isOwn && rec.openedByOtherAt !== null
          ? false
          : isSpoilerLocked({
              viewer: viewerPart,
              anchorOrder: rec.anchorOrder,
              spoilerGuard: rec.spoilerGuard,
              isOwn,
            });
      return {
        id: rec.id,
        itemId: rec.itemId,
        actor: rec.actor,
        noteType: rec.noteType,
        anchorOrder: rec.anchorOrder,
        anchorLabel: rec.anchorLabel,
        spoilerGuard: rec.spoilerGuard,
        locked,
        // 章节阅读器内保留 quoteText 以便在正文原句上画待拆阅虚线（详情页 getItemDetail 仍对锁定批注隐藏 quoteText）
        quoteText: rec.quoteText,
        body: locked ? null : rec.body,
        openedByOtherAt: rec.openedByOtherAt,
        replyToNoteId: rec.replyToNoteId,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      };
    });

    const footnotes = this.resolveBookChapterFootnotes(itemId, chapterIndex, paragraphs);

    return {
      itemId,
      chapterIndex: row.chapter_index,
      title: row.title,
      charCount: row.char_count,
      paraCount: row.para_count,
      totalChapters: totalRow?.cnt ?? row.chapter_index,
      paragraphs,
      notes,
      ...(Object.keys(footnotes).length > 0 ? { footnotes } : {}),
    };
  }

  /** 全书关键词搜索：流式遍历章节正文段落（跳过纯插图标记），按不重叠出现次数返回带 UTF-16 安全高亮切片的命中列表 */
  searchBook(
    itemId: string,
    rawQuery: string,
    opts?: { limit?: number },
  ): HubBookSearchResult {
    const item = this.host.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这本书", 404);
    }
    if (item.kind !== "book") {
      throw new HubError("INVALID_KIND", "该作品不是书房（book）品类", 400);
    }
    const query = (rawQuery ?? "").trim();
    if (!query) {
      return { itemId, query: "", totalMatches: 0, truncated: false, hits: [] };
    }
    if (query.length > 200) {
      throw new HubError("INVALID_QUERY", "搜索关键词最多 200 个字符", 400);
    }
    const limit =
      typeof opts?.limit === "number" && Number.isFinite(opts.limit)
        ? Math.max(1, Math.min(100, Math.floor(opts.limit)))
        : 50;

    // 刻意简化：当前按单书流式 iterate() 逐章解析 content_json，避免一次性驻留全书 JSON；
    // 若未来普遍接入千万字级合集且高频检索导致事件循环卡顿，可升级为可重建的 SQLite FTS5 派生表。
    const stmt = this.host.deps.db.query(
      "SELECT chapter_index, title, content_json FROM hub_book_chapters WHERE item_id = ? ORDER BY chapter_index ASC",
    );
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // 用 Unicode 大小写不敏感正则直接匹配原串，避免 toLowerCase() 长度变化（如 İ -> i\u0307）导致下标漂移
    const matchRe = new RegExp(escaped, "giu");
    const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

    const hits: HubBookSearchHit[] = [];
    let totalMatches = 0;

    for (const row of stmt.iterate(itemId) as Iterable<{
      chapter_index: number;
      title: string;
      content_json: string;
    }>) {
      let paragraphs: string[] = [];
      try {
        const parsed = JSON.parse(row.content_json);
        if (Array.isArray(parsed)) {
          paragraphs = parsed.filter((x): x is string => typeof x === "string");
        }
      } catch {
        continue;
      }
      for (let paraIndex = 0; paraIndex < paragraphs.length; paraIndex++) {
        const rawPara = paragraphs[paraIndex]!;
        const trimmed = rawPara.trim();
        if (!trimmed || parseBookImageToken(trimmed) !== null) continue;
        const normalized = rawPara.replace(/\s*[\r\n]+\s*/g, " ").trim();
        matchRe.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = matchRe.exec(normalized)) !== null) {
          const matchText = match[0];
          if (!matchText.length) {
            matchRe.lastIndex++;
            continue;
          }
          totalMatches++;
          if (hits.length < limit) {
            const idx = match.index;
            const contextBefore = 24;
            const contextAfter = 48;
            let start = Math.max(0, idx - contextBefore);
            let end = Math.min(normalized.length, idx + matchText.length + contextAfter);
            // 防止在 emoji 等 UTF-16 代理对中间切断导致乱码占位符
            if (start > 0 && isLowSurrogate(normalized.charCodeAt(start))) {
              start -= 1;
            }
            if (end < normalized.length && isLowSurrogate(normalized.charCodeAt(end))) {
              end += 1;
            }
            const prefix = start > 0 ? "…" : "";
            const suffix = end < normalized.length ? "…" : "";
            const snippet = `${prefix}${normalized.slice(start, end)}${suffix}`;
            const matchStart = prefix.length + (idx - start);
            hits.push({
              chapterIndex: row.chapter_index,
              chapterTitle: row.title,
              paraIndex,
              snippet,
              matchStart,
              matchLength: matchText.length,
            });
          }
        }
      }
    }

    return {
      itemId,
      query,
      totalMatches,
      truncated: totalMatches > hits.length,
      hits,
    };
  }

  /**
   * 提取电子书章节内注释（[1]... / 〔1〕...），若正文含本章未定义的角标，
   * 自动回退查询同书的集中注释章（如「注释」「译注」「尾注」）。
   */
  private resolveBookChapterFootnotes(
    itemId: string,
    chapterIndex: number,
    paragraphs: string[],
  ): Record<string, string> {
    // 使用 [\s\S]+ 兼容 <br/> 产生的段内换行；仅在句末标点/空白/换行后切分同段拼接注释，避免误切正文内交叉引用（如「参见注释[2]」）
    const defStartRe = /^\s*(?:\[(\d{1,3})\]|〔(\d{1,3})〕)\s*([\s\S]+)$/;
    const defSplitRe = /(?<=[。！？；.!?）)”"」』\n\r\s])(?=\[\d{1,3}\]|〔\d{1,3}〕)/;
    const inlineRefRe = /\[(\d{1,3})\]|〔(\d{1,3})〕/g;

    const parseDefs = (paras: string[]): { defs: Record<string, string>; defParaSet: Set<number> } => {
      const defs: Record<string, string> = {};
      const defParaSet = new Set<number>();
      for (let i = 0; i < paras.length; i++) {
        const trimmed = paras[i]!.trim();
        if (!defStartRe.test(trimmed)) continue;
        defParaSet.add(i);
        for (const seg of trimmed.split(defSplitRe)) {
          const m = seg.trim().match(defStartRe);
          if (!m) continue;
          const num = m[1] ?? m[2];
          const body = m[3]?.trim();
          if (num && body) defs[num] = body;
        }
      }
      return { defs, defParaSet };
    };

    const { defs: sameChapterDefs, defParaSet } = parseDefs(paragraphs);
    const missingRefs = new Set<string>();
    for (let i = 0; i < paragraphs.length; i++) {
      if (defParaSet.has(i)) continue;
      const p = paragraphs[i]!;
      inlineRefRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = inlineRefRe.exec(p)) !== null) {
        const num = m[1] ?? m[2];
        if (num && !(num in sameChapterDefs)) {
          missingRefs.add(num);
        }
      }
    }

    if (missingRefs.size === 0) {
      return sameChapterDefs;
    }

    // 先只查轻量目录标题，命中集中注释章后再按需读取 content_json，避免把整本书正文全量读进内存
    const titleRows = this.host.deps.db
      .query(
        "SELECT chapter_index, title FROM hub_book_chapters WHERE item_id = ? AND chapter_index != ?",
      )
      .all(itemId, chapterIndex) as Array<{
      chapter_index: number;
      title: string;
    }>;

    const endnoteTitleRe = /^(?:注释|注解|尾注|脚注|全书注释|译注|notes?)$/i;
    const candidateChapters = titleRows
      .filter((r) => endnoteTitleRe.test(r.title.trim()))
      .map((r) => r.chapter_index);
    if (candidateChapters.length === 0) {
      return sameChapterDefs;
    }

    const merged: Record<string, string> = { ...sameChapterDefs };
    const loadChapterStmt = this.host.deps.db.query(
      "SELECT content_json FROM hub_book_chapters WHERE item_id = ? AND chapter_index = ?",
    );
    for (const targetCh of candidateChapters) {
      const row = loadChapterStmt.get(itemId, targetCh) as { content_json: string } | null;
      if (!row) continue;
      let otherParas: string[] = [];
      try {
        const parsed = JSON.parse(row.content_json);
        if (Array.isArray(parsed)) {
          otherParas = parsed.filter((x): x is string => typeof x === "string");
        }
      } catch {
        continue;
      }
      const { defs: otherDefs } = parseDefs(otherParas);
      for (const num of missingRefs) {
        if (otherDefs[num] && !(num in merged)) {
          merged[num] = otherDefs[num]!;
        }
      }
    }
    return merged;
  }

  /** 供 Psyber 的 hub.book_read_chapter 工具使用：带字数预算分页读取 + 防剧透批注 */
  readBookChapterForResident(
    itemId: string,
    chapterIndex: number,
    opts?: { offsetPara?: number; maxChars?: number },
  ): {
    bookTitle: string;
    chapterIndex: number;
    totalChapters: number;
    chapterTitle: string;
    startPara: number;
    endPara: number;
    totalParas: number;
    hasMoreInChapter: boolean;
    memoryThreadPath: string | null;
    paragraphs: Array<{ index: number; text: string }>;
    unlockedNotes: HubNoteView[];
    lockedNotesCount: number;
  } {
    const item = this.host.getItemById(itemId);
    if (!item) throw new HubError("ITEM_NOT_FOUND", "架子上找不到这本书", 404);
    const detail = this.getBookChapter(itemId, chapterIndex, "resident");
    const cfgMax = this.host.getHubConfig().book.maxCharsPerRead;
    const maxChars =
      typeof opts?.maxChars === "number" && Number.isFinite(opts.maxChars) && opts.maxChars > 0
        ? Math.max(500, Math.min(cfgMax, Math.floor(opts.maxChars)))
        : cfgMax;
    const startPara =
      typeof opts?.offsetPara === "number" && Number.isFinite(opts.offsetPara) && opts.offsetPara > 0
        ? Math.min(detail.paragraphs.length, Math.floor(opts.offsetPara))
        : 0;

    const sliced: Array<{ index: number; text: string }> = [];
    let usedChars = 0;
    let cursor = startPara;
    while (cursor < detail.paragraphs.length) {
      const pText = formatBookParagraphForLlm(detail.paragraphs[cursor]!);
      if (sliced.length > 0 && usedChars + pText.length > maxChars) {
        break;
      }
      // 极端单段超长时做安全截断，保证永远不会返回空切片死循环
      const safeText =
        sliced.length === 0 && pText.length > maxChars
          ? `${pText.slice(0, maxChars)}…（本段过长已截断）`
          : pText;
      sliced.push({ index: cursor, text: safeText });
      usedChars += safeText.length;
      cursor++;
    }

    const unlockedNotes = detail.notes.filter((n) => !n.locked);
    const lockedNotesCount = detail.notes.length - unlockedNotes.length;

    return {
      bookTitle: item.title,
      chapterIndex: detail.chapterIndex,
      totalChapters: detail.totalChapters,
      chapterTitle: detail.title,
      startPara,
      endPara: sliced.length > 0 ? sliced[sliced.length - 1]!.index : startPara,
      totalParas: detail.paragraphs.length,
      hasMoreInChapter: cursor < detail.paragraphs.length,
      memoryThreadPath: item.memoryThreadPath,
      paragraphs: sliced,
      unlockedNotes,
      lockedNotesCount,
    };
  }

  /** 供「一起读」伴读活动使用：截取用户当前屏幕前后可视原文窗 + 本章对 resident 已解锁批注 */
  getBookViewportContext(
    itemId: string,
    chapterIndex: number,
    paraIndex: number,
    maxCharsOverride?: number,
  ): {
    item: HubItemRecord;
    chapterIndex: number;
    chapterTitle: string;
    totalChapters: number;
    paraIndex: number;
    paraCount: number;
    excerptParagraphs: Array<{ index: number; text: string }>;
    unlockedNotes: HubNoteView[];
    lockedNotesCount: number;
    userParticipant: HubParticipantRecord | null;
    residentParticipant: HubParticipantRecord | null;
  } | null {
    const item = this.host.getItemById(itemId);
    if (!item || item.kind !== "book") return null;
    const maxChars = maxCharsOverride ?? this.host.getHubConfig().book.readingContextMaxChars;
    let detail: HubBookChapterDetail;
    try {
      detail = this.getBookChapter(itemId, Math.max(1, chapterIndex), "resident");
    } catch {
      return null;
    }

    const totalParas = detail.paragraphs.length;
    const safePara = totalParas > 0 ? Math.max(0, Math.min(totalParas - 1, Math.floor(paraIndex))) : 0;

    // 从当前段向上预留约 1/3 字符，向下展开到 maxChars，尽量还原用户屏幕前后语境
    const collected: Array<{ index: number; text: string }> = [];
    let used = 0;
    const beforeBudget = Math.floor(maxChars * 0.3);
    const beforeIndices: number[] = [];
    for (let i = safePara - 1; i >= 0 && used < beforeBudget; i--) {
      const len = formatBookParagraphForLlm(detail.paragraphs[i]!).length;
      if (used + len > beforeBudget && beforeIndices.length > 0) break;
      beforeIndices.unshift(i);
      used += len;
    }
    for (const idx of beforeIndices) {
      collected.push({ index: idx, text: formatBookParagraphForLlm(detail.paragraphs[idx]!) });
    }
    for (let i = safePara; i < totalParas; i++) {
      const pText = formatBookParagraphForLlm(detail.paragraphs[i]!);
      if (collected.length > 0 && used + pText.length > maxChars) {
        if (i === safePara) {
          collected.push({ index: i, text: `${pText.slice(0, Math.max(200, maxChars - used))}…` });
        }
        break;
      }
      collected.push({ index: i, text: pText });
      used += pText.length;
    }

    const unlockedNotes = detail.notes.filter((n) => !n.locked);
    const lockedNotesCount = detail.notes.length - unlockedNotes.length;

    return {
      item,
      chapterIndex: detail.chapterIndex,
      chapterTitle: detail.title,
      totalChapters: detail.totalChapters,
      paraIndex: safePara,
      paraCount: totalParas,
      excerptParagraphs: collected,
      unlockedNotes,
      lockedNotesCount,
      userParticipant: this.host.getParticipant(itemId, "user"),
      residentParticipant: this.host.getParticipant(itemId, "resident"),
    };
  }

}
