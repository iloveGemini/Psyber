import { createHash } from "node:crypto";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { HubError } from "./types.ts";

export type BookFormat = "epub" | "txt" | "md";

export interface ParsedBookChapter {
  /** 1-based 章节序号，与书房 progress_value = chapterIndex * 100000 + paraIndex 对齐 */
  chapterIndex: number;
  title: string;
  paragraphs: string[];
  charCount: number;
  paraCount: number;
  /** 目录层级深度（0=顶级，1=二级，2+=子级） */
  depth?: number;
}

export interface ParsedBookCover {
  bytes: Uint8Array;
  mimeType: string;
  ext: string;
}

export interface ParsedBookImage {
  hash: string;
  bytes: Uint8Array;
  mimeType: string;
  ext: string;
}

export interface ParsedBookTocEntry {
  title: string;
  chapterIndex: number;
  paraIndex: number;
  depth: number;
}

export interface ParsedBookResult {
  format: BookFormat;
  sourceHash: string;
  title: string;
  subtitle?: string;
  creator?: string;
  year?: number;
  overview?: string;
  isbn?: string;
  publisher?: string;
  tags: string[];
  cover?: ParsedBookCover;
  /** 从 EPUB 章节正文提取并去重后的插图资源（与段落中的 [image:media:<hash>(|<alt>)?] 一一对应） */
  images: ParsedBookImage[];
  chapters: ParsedBookChapter[];
  /** 与正文 spine 解耦的完整目录树（含同文件 #fragment 锚点条目） */
  tocEntries?: ParsedBookTocEntry[];
  totalChars: number;
}

const BOOK_IMAGE_TOKEN_RE = /^\[image:media:([a-f0-9]{64})(?:\|([^\]]+))?\]$/i;

export function parseBookImageToken(paragraph: string): { hash: string; alt?: string } | null {
  const m = paragraph.trim().match(BOOK_IMAGE_TOKEN_RE);
  if (!m) return null;
  const hash = m[1]!.toLowerCase();
  const alt = m[2]?.trim() || undefined;
  return { hash, ...(alt ? { alt } : {}) };
}

/** 将书籍段落中的插图标记转写为更易理解的文本描述，供 LLM 阅读或伴读上下文使用 */
export function formatBookParagraphForLlm(paragraph: string): string {
  const img = parseBookImageToken(paragraph);
  if (!img) return paragraph;
  return img.alt ? `[插图：${img.alt} (media:${img.hash})]` : `[插图 (media:${img.hash})]`;
}

// ── ZIP 解包防线（零第三方 npm 依赖，纯 Bun node:zlib 实现） ──────────────────

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LFH_SIG = 0x04034b50;
const MAX_ZIP_ENTRIES = 5000;
const MAX_SINGLE_ENTRY_UNCOMPRESSED = 25 * 1024 * 1024; // 25 MiB
const MAX_TOTAL_UNCOMPRESSED = 150 * 1024 * 1024; // 150 MiB

interface ZipEntryMeta {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function normalizeZipPath(rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts: string[] = [];
  for (const seg of cleaned.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join("/");
}

function resolveZipRelativePath(baseFilePath: string, href: string): string {
  const noHash = href.split("#")[0]?.split("?")[0] ?? "";
  let decoded = noHash;
  try {
    decoded = decodeURIComponent(noHash);
  } catch {
    // 保留原始路径
  }
  const baseDir = baseFilePath.includes("/")
    ? baseFilePath.slice(0, baseFilePath.lastIndexOf("/"))
    : "";
  return normalizeZipPath(baseDir ? `${baseDir}/${decoded}` : decoded);
}

/**
 * 轻量确定性 ZIP 读取器：支持标准 EPUB（STORE=0 / DEFLATE=8），带 zip-bomb 与路径穿越护栏。
 */
export class SimpleZipArchive {
  private readonly buf: Buffer;
  private readonly entries = new Map<string, ZipEntryMeta>();
  private readonly lowerMap = new Map<string, string>();
  private totalExtractedBytes = 0;

  constructor(bytes: Uint8Array) {
    this.buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.parseCentralDirectory();
  }

  private parseCentralDirectory(): void {
    const len = this.buf.length;
    if (len < 22) {
      throw new HubError("INVALID_EPUB", "电子书文件不是有效的 ZIP/EPUB 归档", 400);
    }

    // End of Central Directory 最多在末尾 65557 字节内
    const minOffset = Math.max(0, len - 65557);
    let eocdOffset = -1;
    for (let i = len - 22; i >= minOffset; i--) {
      if (this.buf.readUInt32LE(i) === ZIP_EOCD_SIG) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset < 0) {
      throw new HubError("INVALID_EPUB", "找不到 EPUB 中央目录，文件可能已损坏", 400);
    }

    const totalEntries = this.buf.readUInt16LE(eocdOffset + 10);
    const cdSize = this.buf.readUInt32LE(eocdOffset + 12);
    const cdOffset = this.buf.readUInt32LE(eocdOffset + 16);

    if (totalEntries > MAX_ZIP_ENTRIES) {
      throw new HubError("INVALID_EPUB", "EPUB 内部条目过多，超出安全上限", 400);
    }
    if (cdOffset + cdSize > len) {
      throw new HubError("INVALID_EPUB", "EPUB 中央目录越界，文件可能已损坏", 400);
    }

    let cursor = cdOffset;
    const end = cdOffset + cdSize;
    for (let idx = 0; idx < totalEntries && cursor + 46 <= end; idx++) {
      if (this.buf.readUInt32LE(cursor) !== ZIP_CD_SIG) break;
      const method = this.buf.readUInt16LE(cursor + 10);
      const compressedSize = this.buf.readUInt32LE(cursor + 20);
      const uncompressedSize = this.buf.readUInt32LE(cursor + 24);
      const nameLen = this.buf.readUInt16LE(cursor + 28);
      const extraLen = this.buf.readUInt16LE(cursor + 30);
      const commentLen = this.buf.readUInt16LE(cursor + 32);
      const localHeaderOffset = this.buf.readUInt32LE(cursor + 42);

      const nameStart = cursor + 46;
      const nameEnd = nameStart + nameLen;
      if (nameEnd > end) break;
      const rawName = this.buf.subarray(nameStart, nameEnd).toString("utf8");
      const normName = normalizeZipPath(rawName);
      if (normName && !rawName.endsWith("/")) {
        this.entries.set(normName, {
          name: normName,
          method,
          compressedSize,
          uncompressedSize,
          localHeaderOffset,
        });
        this.lowerMap.set(normName.toLowerCase(), normName);
      }
      cursor = nameEnd + extraLen + commentLen;
    }
  }

  listNames(): string[] {
    return Array.from(this.entries.keys());
  }

  getEntryUncompressedSize(name: string): number | null {
    const norm = normalizeZipPath(name);
    const actualKey = this.entries.has(norm) ? norm : this.lowerMap.get(norm.toLowerCase());
    if (!actualKey) return null;
    return this.entries.get(actualKey)!.uncompressedSize;
  }

  readEntry(name: string): Uint8Array | null {
    const norm = normalizeZipPath(name);
    const actualKey = this.entries.has(norm) ? norm : this.lowerMap.get(norm.toLowerCase());
    if (!actualKey) return null;
    const meta = this.entries.get(actualKey)!;

    if (meta.uncompressedSize > MAX_SINGLE_ENTRY_UNCOMPRESSED) {
      throw new HubError("INVALID_EPUB", `EPUB 条目过大（${meta.name}）`, 400);
    }

    const offset = meta.localHeaderOffset;
    if (offset + 30 > this.buf.length || this.buf.readUInt32LE(offset) !== ZIP_LFH_SIG) {
      throw new HubError("INVALID_EPUB", `EPUB 局部文件头损坏（${meta.name}）`, 400);
    }
    const nameLen = this.buf.readUInt16LE(offset + 26);
    const extraLen = this.buf.readUInt16LE(offset + 28);
    const dataStart = offset + 30 + nameLen + extraLen;
    const dataEnd = dataStart + meta.compressedSize;
    if (dataEnd > this.buf.length) {
      throw new HubError("INVALID_EPUB", `EPUB 数据越界（${meta.name}）`, 400);
    }

    const compressed = this.buf.subarray(dataStart, dataEnd);
    let out: Uint8Array;
    if (meta.method === 0) {
      out = new Uint8Array(compressed);
    } else if (meta.method === 8) {
      const inflated = inflateRawSync(compressed, { maxOutputLength: MAX_SINGLE_ENTRY_UNCOMPRESSED });
      out = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
    } else {
      throw new HubError("INVALID_EPUB", `不支持的 EPUB 压缩方式（method=${meta.method}）`, 400);
    }

    this.totalExtractedBytes += out.byteLength;
    if (this.totalExtractedBytes > MAX_TOTAL_UNCOMPRESSED) {
      throw new HubError("INVALID_EPUB", "EPUB 解压总大小超出安全限制", 400);
    }
    return out;
  }

  readText(name: string): string | null {
    const raw = this.readEntry(name);
    if (!raw) return null;
    return decodeTextBuffer(raw);
  }
}

// ── 文本编码探测（优先严格 UTF-8，回退 GB18030/GBK，兼容 UTF-16 BOM） ──────────

export function decodeTextBuffer(bytes: Uint8Array): string {
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    // Node/Bun TextDecoder 可能不支持 utf-16be，手动高低字节交换转 utf-16le
    const body = bytes.subarray(2);
    const swapped = new Uint8Array(body.byteLength - (body.byteLength % 2));
    for (let i = 0; i + 1 < swapped.byteLength; i += 2) {
      swapped[i] = body[i + 1]!;
      swapped[i + 1] = body[i]!;
    }
    return new TextDecoder("utf-16le").decode(swapped);
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder("gb18030").decode(bytes);
    } catch {
      return new TextDecoder("utf-8").decode(bytes);
    }
  }
}

// ── XML / HTML 轻量确定性清洗 ─────────────────────────────────────────────────

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: "　",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  middot: "·",
  copy: "©",
  minus: "−",
  times: "×",
  divide: "÷",
  plusmn: "±",
  deg: "°",
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    return NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

function parseXmlAttrs(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrSource)) !== null) {
    const key = m[1]!.toLowerCase();
    const val = decodeHtmlEntities(m[2] ?? m[3] ?? "").trim();
    attrs[key] = val;
  }
  return attrs;
}

function stripTagsToLine(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/\u00a0/g, " ")
    .replace(/[ \t\r]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

const SUPERSCRIPT_CHAR_MAP: Record<string, string> = {
  "0": "⁰",
  "1": "¹",
  "2": "²",
  "3": "³",
  "4": "⁴",
  "5": "⁵",
  "6": "⁶",
  "7": "⁷",
  "8": "⁸",
  "9": "⁹",
  "+": "⁺",
  "-": "⁻",
  "−": "⁻",
  "=": "⁼",
  "(": "⁽",
  ")": "⁾",
  n: "ⁿ",
  i: "ⁱ",
};

const SUBSCRIPT_CHAR_MAP: Record<string, string> = {
  "0": "₀",
  "1": "₁",
  "2": "₂",
  "3": "₃",
  "4": "₄",
  "5": "₅",
  "6": "₆",
  "7": "₇",
  "8": "₈",
  "9": "₉",
  "+": "₊",
  "-": "₋",
  "−": "₋",
  "=": "₌",
  "(": "₍",
  ")": "₎",
  a: "ₐ",
  e: "ₑ",
  h: "ₕ",
  i: "ᵢ",
  j: "ⱼ",
  k: "ₖ",
  l: "ₗ",
  m: "ₘ",
  n: "ₙ",
  o: "ₒ",
  p: "ₚ",
  r: "ᵣ",
  s: "ₛ",
  t: "ₜ",
  u: "ᵤ",
  v: "ᵥ",
  x: "ₓ",
};

function escapeHtmlForPipeline(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function mapUnicodeScript(rawInnerHtml: string, table: Record<string, string>): string {
  // 若上下标标签内已替换出正文插图占位符，保留其独立段落边界，避免黏连进普通句子
  if (/\[image:media:[a-f0-9]{64}/i.test(rawInnerHtml)) {
    return rawInnerHtml;
  }
  const plain = stripTagsToLine(rawInnerHtml).replace(/\s+/g, " ").trim();
  if (!plain) return "";
  let converted = "";
  for (const ch of plain) {
    if (ch === " ") {
      converted += " ";
      continue;
    }
    const mapped = table[ch];
    if (!mapped) {
      // 含不可映射字符（如 [1]、注1、<1>）时保留干净纯文本，并转义以避免后续标签剥离误删
      return escapeHtmlForPipeline(plain);
    }
    converted += mapped;
  }
  return converted;
}

function convertSupSubTags(html: string): string {
  return html
    .replace(/<sup\b[^>]*>([\s\S]*?)<\/sup>/gi, (_, inner: string) =>
      mapUnicodeScript(inner, SUPERSCRIPT_CHAR_MAP),
    )
    .replace(/<sub\b[^>]*>([\s\S]*?)<\/sub>/gi, (_, inner: string) =>
      mapUnicodeScript(inner, SUBSCRIPT_CHAR_MAP),
    );
}

const MAX_BOOK_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_BOOK_INLINE_IMAGES = 200;
const INLINE_ICON_MAX_DIMENSION_PX = 64;

const FOOTNOTE_ANCHOR_RE =
  /(?:epub:type\s*=\s*["'][^"']*noteref[^"']*["']|role\s*=\s*["'][^"']*doc-noteref[^"']*["']|class\s*=\s*["'][^"']*(?:duokan-footnote|footnote|noteref|endnote)[^"']*["'])/i;
const FOOTNOTE_IMG_CLASS_RE =
  /(?:duokan-footnote-icon|footnote[-_]?icon|noteref|endnote|note[-_]?icon|comment[-_]?icon|zy-note)/i;
const FOOTNOTE_IMG_SRC_RE =
  /(?:^|\/)(?:note|footnote|noteref|endnote|zhushi|icon[_-]?note)\d*\.(?:png|gif|jpe?g|webp|svg)$/i;
const FOOTNOTE_ALT_RE = /^(?:note|注|注释|脚注|footnote)$/i;
const INLINE_CHAR_CLASS_RE =
  /(?:kindle-cn-inline-character|inline[-_](?:char|character|glyph|hanzi|zi)|zy-inline-char)/i;
const INLINE_IMG_CLASS_RE =
  /(?:^|[\s_-])(?:inline(?:[-_](?:icon|img|image|symbol|pic))?|duokan-inline|icon|emoji|smiley|bullet|ornament|decor|design-icon)(?:$|[\s_-])/i;
const GENERIC_ALT_RE = /^(?:alt|image|img|pic|picture|icon|note|photo|figure|fig|cover|\d{1,4}|image\d+|img\d+)$/i;

/** 从常见位图头快速读取像素宽高（PNG / GIF / JPEG / WebP），零外部依赖 */
function readImageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 10) return null;
  if (
    bytes.byteLength >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
  }
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < bytes.byteLength) {
      if (bytes[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset < bytes.byteLength && bytes[offset] === 0xff) offset++;
      if (offset >= bytes.byteLength) break;
      const marker = bytes[offset]!;
      offset++;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > bytes.byteLength) break;
      const segLen = (bytes[offset]! << 8) | bytes[offset + 1]!;
      if (segLen < 2 || offset + segLen > bytes.byteLength) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 7 <= bytes.byteLength) {
          const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
          const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
          return { width, height };
        }
        break;
      }
      offset += segLen;
    }
    return null;
  }
  if (
    bytes.byteLength >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (chunk === "VP8 " && bytes.byteLength >= 30) {
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      };
    }
    if (chunk === "VP8L" && bytes.byteLength >= 25) {
      const b0 = bytes[21]!;
      const b1 = bytes[22]!;
      const b2 = bytes[23]!;
      const b3 = bytes[24]!;
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return { width, height };
    }
    if (chunk === "VP8X" && bytes.byteLength >= 30) {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return { width, height };
    }
  }
  return null;
}

interface InlineImageContext {
  chapterZipPath: string;
  zip: SimpleZipArchive;
  manifestMediaTypes: Map<string, string>;
  imagesByHash: Map<string, ParsedBookImage>;
  pathHashCache: Map<string, string | null>;
  pathDimCache: Map<string, { width: number; height: number } | null>;
}

function probeZipImageDimensions(
  rawSrc: string | undefined,
  ctx: InlineImageContext,
): { dims: { width: number; height: number } | null; bytes?: Uint8Array } {
  const src = (rawSrc ?? "").trim();
  if (!src || /^(?:data:|https?:|mailto:|#)/i.test(src)) return { dims: null };
  const targetPath = resolveZipRelativePath(ctx.chapterZipPath, src);
  if (!targetPath) return { dims: null };
  if (ctx.pathDimCache.has(targetPath)) {
    return { dims: ctx.pathDimCache.get(targetPath)! };
  }
  const declaredSize = ctx.zip.getEntryUncompressedSize(targetPath);
  if (declaredSize === null || declaredSize === 0 || declaredSize > MAX_BOOK_IMAGE_BYTES) {
    ctx.pathDimCache.set(targetPath, null);
    return { dims: null };
  }
  const bytes = ctx.zip.readEntry(targetPath) ?? undefined;
  const dims = bytes ? readImageDimensions(bytes) : null;
  ctx.pathDimCache.set(targetPath, dims);
  return { dims, bytes };
}

function isTinyBitmap(dims: { width: number; height: number } | null): boolean {
  return (
    dims !== null &&
    (dims.width > 1 || dims.height > 1) &&
    dims.width <= INLINE_ICON_MAX_DIMENSION_PX &&
    dims.height <= INLINE_ICON_MAX_DIMENSION_PX
  );
}

function formatFootnoteReplacement(alt?: string): string {
  const trimmed = (alt ?? "").trim();
  if (/^\d{1,3}$/.test(trimmed)) {
    return `<sup>${trimmed}</sup>`;
  }
  if (/^[\[(（]\d{1,3}[\])）]$/.test(trimmed)) {
    return escapeHtmlForPipeline(trimmed);
  }
  return "[注]";
}

function formatInlineGlyphReplacement(alt: string | undefined, isRareChar: boolean): string {
  const trimmed = (alt ?? "").trim();
  if (trimmed && !GENERIC_ALT_RE.test(trimmed)) {
    if (trimmed.length <= 2) {
      return escapeHtmlForPipeline(trimmed);
    }
    return `[${escapeHtmlForPipeline(trimmed.slice(0, 12))}]`;
  }
  return isRareChar ? "[字]" : "[图]";
}

/**
 * 判定 <img> 是否为行内小图标/生僻字图（不应拆断段落）：
 * 1) 显式脚注类（duokan-footnote-icon / noteref 等）或文本段内 note.png / alt="note" → 行内 [注]；
 * 2) 显式行内生僻字（kindle-cn-inline-character 等）或文本段内小图标类名 → 行内 [字]/[图]；
 * 3) 嵌入在有文字的 <p> 中且真实位图尺寸 <= 64x64（排除 1x1 占位/单测图）→ 行内不拆段；
 * 4) 独立插图（<figure>/<div>）避免仅凭宽泛文件名/类名误杀大图，且透传已读字节避免二次解压。
 */
function classifyInlineImg(
  attrs: Record<string, string>,
  inTextParagraph: boolean,
  ctx?: InlineImageContext,
): { kind: "footnote" | "inline-char" | "inline-icon" | "block"; preloadedBytes?: Uint8Array } {
  const cls = attrs.class ?? "";
  const src = attrs.src ?? "";
  const alt = attrs.alt ?? "";

  if (FOOTNOTE_IMG_CLASS_RE.test(cls)) {
    return { kind: "footnote" };
  }
  if (INLINE_CHAR_CLASS_RE.test(cls)) {
    return { kind: "inline-char" };
  }
  if (inTextParagraph) {
    if (FOOTNOTE_IMG_SRC_RE.test(src) || FOOTNOTE_ALT_RE.test(alt)) {
      return { kind: "footnote" };
    }
    if (INLINE_IMG_CLASS_RE.test(cls)) {
      return { kind: "inline-icon" };
    }
    if (ctx) {
      const { dims, bytes } = probeZipImageDimensions(src, ctx);
      if (isTinyBitmap(dims)) {
        return { kind: "inline-icon" };
      }
      return { kind: "block", preloadedBytes: bytes };
    }
    return { kind: "block" };
  }

  // 独立 <img>（<figure>/<div>）：仅当命中脚注文件名且无描述性 alt、或命中行内小图标类名且实测 <= 64px 时降级
  if (ctx && (FOOTNOTE_IMG_SRC_RE.test(src) || INLINE_IMG_CLASS_RE.test(cls))) {
    const { dims, bytes } = probeZipImageDimensions(src, ctx);
    if (isTinyBitmap(dims)) {
      if (FOOTNOTE_IMG_SRC_RE.test(src) && (!alt.trim() || FOOTNOTE_ALT_RE.test(alt.trim()))) {
        return { kind: "footnote" };
      }
      if (INLINE_IMG_CLASS_RE.test(cls)) {
        return { kind: "inline-icon" };
      }
    }
    return { kind: "block", preloadedBytes: bytes };
  }
  return { kind: "block" };
}

function extractInlineImageToken(
  rawSrc: string | undefined,
  rawAlt: string | undefined,
  ctx: InlineImageContext,
  preloadedBytes?: Uint8Array,
): string | null {
  const src = (rawSrc ?? "").trim();
  if (!src || /^(?:data:|https?:|mailto:|#)/i.test(src)) return null;
  const targetPath = resolveZipRelativePath(ctx.chapterZipPath, src);
  if (!targetPath) return null;

  let hash: string | null;
  if (ctx.pathHashCache.has(targetPath)) {
    hash = ctx.pathHashCache.get(targetPath)!;
  } else {
    const mediaType =
      ctx.manifestMediaTypes.get(targetPath) ?? ctx.manifestMediaTypes.get(targetPath.toLowerCase());
    const imgInfo = inferImageExtAndMime(targetPath, mediaType);
    if (!imgInfo) {
      ctx.pathHashCache.set(targetPath, null);
      return null;
    }
    // 提前校验单图未压缩体积，避免单张超大插图触发 ZIP 读取异常中断整书导入
    const declaredSize = ctx.zip.getEntryUncompressedSize(targetPath);
    if (declaredSize === null || declaredSize === 0 || declaredSize > MAX_BOOK_IMAGE_BYTES) {
      ctx.pathHashCache.set(targetPath, null);
      return null;
    }
    const bytes = preloadedBytes ?? ctx.zip.readEntry(targetPath);
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_BOOK_IMAGE_BYTES) {
      ctx.pathHashCache.set(targetPath, null);
      return null;
    }
    const computedHash = createHash("sha256").update(bytes).digest("hex");
    if (!ctx.imagesByHash.has(computedHash)) {
      if (ctx.imagesByHash.size >= MAX_BOOK_INLINE_IMAGES) {
        ctx.pathHashCache.set(targetPath, null);
        return null;
      }
      ctx.imagesByHash.set(computedHash, {
        hash: computedHash,
        bytes,
        mimeType: imgInfo.mimeType,
        ext: imgInfo.ext,
      });
    }
    hash = computedHash;
    ctx.pathHashCache.set(targetPath, hash);
  }

  if (!hash) return null;

  const cleanAlt = (rawAlt ?? "")
    .replace(/[\r\n|\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  // 转义 &/< /> 以防后续 XHTML 标签剥离与实体解码破坏 [image:media:...] 标记
  const safeAlt = cleanAlt ? escapeHtmlForPipeline(cleanAlt) : "";
  return safeAlt ? `[image:media:${hash}|${safeAlt}]` : `[image:media:${hash}]`;
}

/**
 * 将章节 XHTML 正文清洗为段落数组（保留上下标 Unicode 与正文插图标记），并尽可能顺带提取标题。
 */
const ANCHOR_MARKER_RE = /\uE000ID:([^\uE001]+)\uE001/g;

function extractParagraphsFromXhtml(
  xhtml: string,
  imageCtx?: InlineImageContext,
): { heading?: string; paragraphs: string[]; anchors: Map<string, number> } {
  const bodyMatch = xhtml.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  let body = bodyMatch ? bodyMatch[1]! : xhtml;
  body = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");

  // 提取 <svg> 中包裹的插图（常见于 EPUB 插图页/扉页），再移除其余矢量标签
  body = body.replace(/<svg\b[^>]*>([\s\S]*?)<\/svg>/gi, (_, inner: string) => {
    if (!imageCtx) return "";
    const tokens: string[] = [];
    const imgRe = /<image\b([^>]+?)\/?>/gi;
    let m: RegExpExecArray | null;
    while ((m = imgRe.exec(inner)) !== null) {
      const attrs = parseXmlAttrs(m[1]!);
      const href = attrs["xlink:href"] || attrs.href;
      const token = extractInlineImageToken(href, attrs.alt || attrs.title, imageCtx);
      if (token) tokens.push(token);
    }
    return tokens.length > 0 ? `\n\n${tokens.join("\n\n")}\n\n` : "";
  });

  // 1. 先处理显式脚注链接包裹的小图标：<a epub:type="noteref" ...><img .../></a> → 行内角标，不拆段
  body = body.replace(
    /<a\b([^>]*)>\s*<img\b([^>]+?)\/?>\s*<\/a>/gi,
    (fullMatch, aAttrStr: string, imgAttrStr: string) => {
      if (!FOOTNOTE_ANCHOR_RE.test(aAttrStr)) return fullMatch;
      const imgAttrs = parseXmlAttrs(imgAttrStr);
      return formatFootnoteReplacement(imgAttrs.alt || imgAttrs.title);
    },
  );

  // 2. 在 <p> 内按上下文区分行内小图标/生僻字图 vs 独立大图插图，避免把句尾标点劈成孤立段落
  body = body.replace(/<p\b([^>]*)>([\s\S]*?)<\/p>/gi, (fullP, pAttrStr: string, inner: string) => {
    if (!/<img\b/i.test(inner)) return fullP;
    const textWithoutImgs = stripTagsToLine(inner.replace(/<img\b[^>]*\/?>/gi, ""));
    const inTextParagraph = textWithoutImgs.length > 0;
    const replacedInner = inner.replace(/<img\b([^>]+?)\/?>/gi, (_, attrStr: string) => {
      const attrs = parseXmlAttrs(attrStr);
      const cls = classifyInlineImg(attrs, inTextParagraph, imageCtx);
      if (cls.kind === "footnote") {
        return formatFootnoteReplacement(attrs.alt || attrs.title);
      }
      if (cls.kind === "inline-char") {
        return formatInlineGlyphReplacement(attrs.alt || attrs.title, true);
      }
      if (cls.kind === "inline-icon") {
        return formatInlineGlyphReplacement(attrs.alt || attrs.title, false);
      }
      if (!imageCtx) return "";
      const token = extractInlineImageToken(
        attrs.src,
        attrs.alt || attrs.title,
        imageCtx,
        cls.preloadedBytes,
      );
      return token ? `\n\n${token}\n\n` : "";
    });
    return `<p${pAttrStr}>${replacedInner}</p>`;
  });

  // 3. 提取剩余独立 <img>（如 <figure>/<div> 中的正文大图插图）为独立段落标记
  if (imageCtx) {
    body = body.replace(/<img\b([^>]+?)\/?>/gi, (_, attrStr: string) => {
      const attrs = parseXmlAttrs(attrStr);
      const cls = classifyInlineImg(attrs, false, imageCtx);
      if (cls.kind === "footnote") {
        return formatFootnoteReplacement(attrs.alt || attrs.title);
      }
      if (cls.kind === "inline-char") {
        return formatInlineGlyphReplacement(attrs.alt || attrs.title, true);
      }
      if (cls.kind === "inline-icon") {
        return formatInlineGlyphReplacement(attrs.alt || attrs.title, false);
      }
      const token = extractInlineImageToken(
        attrs.src,
        attrs.alt || attrs.title,
        imageCtx,
        cls.preloadedBytes,
      );
      return token ? `\n\n${token}\n\n` : "";
    });
  }

  // 保留 <sup> / <sub> 上下标语义（先于通用标签剥离执行）
  body = convertSupSubTags(body);

  let heading: string | undefined;
  const headingMatch = body.match(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i);
  if (headingMatch) {
    const h = stripTagsToLine(headingMatch[1]!).replace(/\s+/g, " ").trim();
    if (h && h.length <= 100 && !parseBookImageToken(h)) heading = h;
  }

  // 在剥离 HTML 标签前记录各元素 id 对应的段落位置，供同文件 #fragment 目录精准跳转
  const withAnchors = body.replace(
    /<[a-zA-Z][a-zA-Z0-9:-]*\b[^>]*\bid\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>/gi,
    (full, id1?: string, id2?: string) => {
      const rawId = decodeHtmlEntities(id1 ?? id2 ?? "").trim();
      if (!rawId) return full;
      return `${full}\uE000ID:${rawId}\uE001`;
    },
  );

  // 把块级标签边界转成统一段落分隔符，兼容嵌套 <div>/<section>/<p>/<blockquote>/<li>/<h1..h6>
  const withBreaks = withAnchors
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|h[1-6]|li|blockquote|pre|section|article|tr|dt|dd|figcaption|header|footer|figure)>/gi, "\n\n")
    .replace(/<(?:p|div|h[1-6]|li|blockquote|pre|hr|figure)\b[^>]*>/gi, "\n\n")
    .replace(/<[^>]+>/g, "");

  const decoded = decodeHtmlEntities(withBreaks).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const paragraphs: string[] = [];
  const anchors = new Map<string, number>();
  let pendingIds: string[] = [];
  for (const rawBlock of decoded.split(/\n{2,}/)) {
    const blockIds: string[] = [];
    const strippedBlock = rawBlock.replace(ANCHOR_MARKER_RE, (_m, id: string) => {
      if (id) blockIds.push(id);
      return "";
    });
    const lines = strippedBlock
      .split("\n")
      .map((l) => l.replace(/\u00a0/g, " ").replace(/[ \t]+/g, " ").trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) {
      if (blockIds.length > 0) pendingIds.push(...blockIds);
      continue;
    }
    const joined = lines.join("\n").trim();
    if (!joined) {
      if (blockIds.length > 0) pendingIds.push(...blockIds);
      continue;
    }
    const paraIdx = paragraphs.length;
    for (const id of pendingIds) {
      if (!anchors.has(id)) anchors.set(id, paraIdx);
    }
    pendingIds = [];
    for (const id of blockIds) {
      if (!anchors.has(id)) anchors.set(id, paraIdx);
    }
    paragraphs.push(joined);
  }
  if (pendingIds.length > 0 && paragraphs.length > 0) {
    const lastIdx = paragraphs.length - 1;
    for (const id of pendingIds) {
      if (!anchors.has(id)) anchors.set(id, lastIdx);
    }
  }

  return { heading, paragraphs, anchors };
}

function inferImageExtAndMime(href: string, mediaType?: string): { mimeType: string; ext: string } | null {
  const lowerMime = (mediaType ?? "").toLowerCase().trim();
  if (lowerMime === "image/jpeg" || lowerMime === "image/jpg") {
    return { mimeType: "image/jpeg", ext: "jpg" };
  }
  if (lowerMime === "image/png") return { mimeType: "image/png", ext: "png" };
  if (lowerMime === "image/webp") return { mimeType: "image/webp", ext: "webp" };
  if (lowerMime === "image/gif") return { mimeType: "image/gif", ext: "gif" };

  const ext = path.extname(href).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return { mimeType: "image/jpeg", ext: "jpg" };
  if (ext === ".png") return { mimeType: "image/png", ext: "png" };
  if (ext === ".webp") return { mimeType: "image/webp", ext: "webp" };
  if (ext === ".gif") return { mimeType: "image/gif", ext: "gif" };
  return null;
}

function parseYearFromDate(raw?: string): number | undefined {
  if (!raw) return undefined;
  const m = raw.match(/\b(1[5-9]\d{2}|20\d{2}|2100)\b/);
  if (!m) return undefined;
  const y = Number(m[1]);
  return Number.isFinite(y) ? y : undefined;
}

function buildChapter(
  chapterIndex: number,
  title: string,
  paragraphs: string[],
  depth = 0,
): ParsedBookChapter {
  const cleanTitle = title.trim().slice(0, 120) || `第 ${chapterIndex} 章`;
  const charCount = paragraphs.reduce((sum, p) => sum + p.length, 0);
  return {
    chapterIndex,
    title: cleanTitle,
    paragraphs,
    charCount,
    paraCount: paragraphs.length,
    depth: Math.max(0, Math.min(3, Math.floor(depth))),
  };
}

interface EpubTocEntry {
  title: string;
  depth: number;
  targetPath: string;
  fragment?: string;
}

function parseHrefFragment(rawHref: string): string | undefined {
  const hashIdx = rawHref.indexOf("#");
  if (hashIdx < 0) return undefined;
  const rawFrag = rawHref.slice(hashIdx + 1).trim();
  if (!rawFrag) return undefined;
  try {
    return decodeURIComponent(rawFrag);
  } catch {
    return rawFrag;
  }
}

function extractEpubTocMap(
  zip: SimpleZipArchive,
  manifestById: Map<string, { id: string; href: string; fullPath: string; mediaType: string; properties: string }>,
): { byPath: Map<string, { title: string; depth: number }>; entries: EpubTocEntry[] } {
  const byPath = new Map<string, { title: string; depth: number }>();
  const entries: EpubTocEntry[] = [];
  const seenTargets = new Set<string>();

  const pushEntry = (label: string, depth: number, targetPath: string, fragment?: string) => {
    const key = `${targetPath}#${fragment ?? ""}`;
    if (!byPath.has(targetPath)) {
      byPath.set(targetPath, { title: label, depth });
    }
    if (!seenTargets.has(key)) {
      seenTargets.add(key);
      entries.push({ title: label, depth, targetPath, ...(fragment ? { fragment } : {}) });
    }
  };

  const navItem = Array.from(manifestById.values()).find((m) =>
    m.properties.split(/\s+/).includes("nav"),
  );
  if (navItem) {
    const navHtml = zip.readText(navItem.fullPath);
    if (navHtml) {
      const tocNavMatch = navHtml.match(
        /<nav\b[^>]*epub:type\s*=\s*["'][^"']*toc[^"']*["'][^>]*>([\s\S]*?)<\/nav>/i,
      );
      const scope = tocNavMatch ? tocNavMatch[1]! : navHtml;
      const tokenRe = /<ol\b[^>]*>|<\/ol\s*>|<a\b([^>]+)>([\s\S]*?)<\/a>/gi;
      let olDepth = 0;
      let tm: RegExpExecArray | null;
      while ((tm = tokenRe.exec(scope)) !== null) {
        const raw = tm[0]!;
        if (/^<ol\b/i.test(raw)) {
          olDepth += 1;
          continue;
        }
        if (/^<\/ol/i.test(raw)) {
          olDepth = Math.max(0, olDepth - 1);
          continue;
        }
        const attrs = parseXmlAttrs(tm[1]!);
        const label = stripTagsToLine(tm[2]!).replace(/\s+/g, " ").trim();
        if (attrs.href && label) {
          const targetPath = resolveZipRelativePath(navItem.fullPath, attrs.href);
          const fragment = parseHrefFragment(attrs.href);
          const depth = Math.max(0, Math.min(3, olDepth > 0 ? olDepth - 1 : 0));
          pushEntry(label, depth, targetPath, fragment);
        }
      }
    }
  }

  const ncxItem = Array.from(manifestById.values()).find(
    (m) => m.mediaType === "application/x-dtbncx+xml" || m.href.toLowerCase().endsWith(".ncx"),
  );
  if (entries.length === 0 && ncxItem) {
    const ncxXml = zip.readText(ncxItem.fullPath);
    if (ncxXml) {
      const navMapMatch = ncxXml.match(/<navMap\b[^>]*>([\s\S]*?)<\/navMap>/i);
      const scope = navMapMatch ? navMapMatch[1]! : ncxXml;
      const tokenRe = /<navPoint\b[^>]*>|<\/navPoint\s*>/gi;
      const openPositions: Array<{ depth: number; start: number; endOfOpen: number }> = [];
      let ncxDepth = 0;
      let tm: RegExpExecArray | null;
      while ((tm = tokenRe.exec(scope)) !== null) {
        const raw = tm[0]!;
        if (/^<\/navPoint/i.test(raw)) {
          ncxDepth = Math.max(0, ncxDepth - 1);
        } else {
          openPositions.push({
            depth: Math.max(0, Math.min(3, ncxDepth)),
            start: tm.index,
            endOfOpen: tm.index + raw.length,
          });
          ncxDepth += 1;
        }
      }
      for (let i = 0; i < openPositions.length; i++) {
        const cur = openPositions[i]!;
        const nextOpenStart = i + 1 < openPositions.length ? openPositions[i + 1]!.start : scope.length;
        const closeIdx = scope.indexOf("</navPoint", cur.endOfOpen);
        const headerEnd = closeIdx >= 0 ? Math.min(nextOpenStart, closeIdx) : nextOpenStart;
        const block = scope.slice(cur.endOfOpen, headerEnd);
        const textM = block.match(/<text>([\s\S]*?)<\/text>/i);
        const srcM = block.match(/<content\b([^>]+?)\/?>/i);
        if (!textM || !srcM) continue;
        const label = stripTagsToLine(textM[1]!).replace(/\s+/g, " ").trim();
        const attrs = parseXmlAttrs(srcM[1]!);
        if (attrs.src && label) {
          const targetPath = resolveZipRelativePath(ncxItem.fullPath, attrs.src);
          const fragment = parseHrefFragment(attrs.src);
          pushEntry(label, cur.depth, targetPath, fragment);
        }
      }
    }
  }

  // 归一化：确保顶层条目从 depth = 0 开始
  if (entries.length > 0) {
    let minDepth = Infinity;
    for (const e of entries) {
      if (e.depth < minDepth) minDepth = e.depth;
    }
    if (minDepth > 0 && Number.isFinite(minDepth)) {
      for (const e of entries) e.depth = Math.max(0, e.depth - minDepth);
      for (const [k, v] of byPath.entries()) {
        byPath.set(k, { title: v.title, depth: Math.max(0, v.depth - minDepth) });
      }
    }
  }

  return { byPath, entries };
}

/** 轻量级从 EPUB 源文件提取带层级的目录条目（仅读 OPF + NAV/NCX，用于旧书无损回填缩进）。 */
export function extractEpubTocEntries(bytes: Uint8Array): Array<{ title: string; depth: number }> {
  try {
    const zip = new SimpleZipArchive(bytes);
    const containerXml = zip.readText("META-INF/container.xml");
    let opfPath: string | null = null;
    if (containerXml) {
      const m = containerXml.match(/full-path\s*=\s*["']([^"']+)["']/i);
      if (m) opfPath = m[1]!;
    }
    if (!opfPath) {
      opfPath = zip.listNames().find((n) => n.toLowerCase().endsWith(".opf")) ?? null;
    }
    if (!opfPath) return [];
    const opfXml = zip.readText(opfPath);
    if (!opfXml) return [];

    const manifestById = new Map<
      string,
      { id: string; href: string; fullPath: string; mediaType: string; properties: string }
    >();
    const manifestMatch = opfXml.match(/<manifest\b[^>]*>([\s\S]*?)<\/manifest>/i);
    if (manifestMatch) {
      const itemRe = /<item\b([^>]+?)\/?>/gi;
      let im: RegExpExecArray | null;
      while ((im = itemRe.exec(manifestMatch[1]!)) !== null) {
        const attrs = parseXmlAttrs(im[1]!);
        if (!attrs.id || !attrs.href) continue;
        manifestById.set(attrs.id, {
          id: attrs.id,
          href: attrs.href,
          fullPath: resolveZipRelativePath(opfPath, attrs.href),
          mediaType: attrs.mediaType ?? attrs["media-type"] ?? "",
          properties: attrs.properties ?? "",
        });
      }
    }
    const toc = extractEpubTocMap(zip, manifestById);
    return toc.entries.map((e) => ({ title: e.title, depth: e.depth }));
  } catch {
    return [];
  }
}

// ── EPUB 解析 ─────────────────────────────────────────────────────────────────

export function parseEpubBook(bytes: Uint8Array, fallbackFilename: string): ParsedBookResult {
  const sourceHash = createHash("sha256").update(bytes).digest("hex");
  const zip = new SimpleZipArchive(bytes);

  // 1. 定位 OPF 文件
  let opfPath = "";
  const containerXml = zip.readText("META-INF/container.xml");
  if (containerXml) {
    const rfMatch = containerXml.match(/<rootfile\b([^>]+)>/i);
    if (rfMatch) {
      const attrs = parseXmlAttrs(rfMatch[1]!);
      if (attrs["full-path"]) {
        opfPath = normalizeZipPath(attrs["full-path"]);
      }
    }
  }
  if (!opfPath) {
    opfPath = zip.listNames().find((n) => n.toLowerCase().endsWith(".opf")) ?? "";
  }
  if (!opfPath) {
    throw new HubError("INVALID_EPUB", "找不到 EPUB 内容清单（.opf）", 400);
  }
  const opfXml = zip.readText(opfPath);
  if (!opfXml) {
    throw new HubError("INVALID_EPUB", `无法读取 EPUB 清单：${opfPath}`, 400);
  }

  // 2. 元数据提取
  const metaFirst = (tag: string): string | undefined => {
    const re = new RegExp(`<(?:[a-z0-9_-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:[a-z0-9_-]+:)?${tag}>`, "i");
    const m = opfXml.match(re);
    if (!m) return undefined;
    const text = stripTagsToLine(m[1]!).replace(/\s+/g, " ").trim();
    return text || undefined;
  };
  const metaAll = (tag: string): string[] => {
    const re = new RegExp(`<(?:[a-z0-9_-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:[a-z0-9_-]+:)?${tag}>`, "gi");
    const out: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(opfXml)) !== null) {
      const text = stripTagsToLine(m[1]!).replace(/\s+/g, " ").trim();
      if (text) out.push(text);
    }
    return out;
  };

  const rawTitle = metaFirst("title") ?? stripFileExt(fallbackFilename) ?? "未命名书籍";
  const creators = metaAll("creator");
  const creator = creators.length > 0 ? creators.slice(0, 3).join(" / ") : undefined;
  const overview = metaFirst("description")?.slice(0, 1500);
  const publisher = metaFirst("publisher")?.slice(0, 120);
  const year = parseYearFromDate(metaFirst("date"));
  const subjects = metaAll("subject").slice(0, 8);
  const identifiers = metaAll("identifier");
  const isbn = identifiers.find((id) => /(?:97[89][\d-]{10,15}|\b[\dX-]{10,13}\b)/i.test(id));

  // 3. Manifest + Spine
  interface ManifestItem {
    id: string;
    href: string;
    fullPath: string;
    mediaType: string;
    properties: string;
  }
  const manifestById = new Map<string, ManifestItem>();
  const itemRe = /<item\b([^>]+?)\/?>/gi;
  let im: RegExpExecArray | null;
  while ((im = itemRe.exec(opfXml)) !== null) {
    const attrs = parseXmlAttrs(im[1]!);
    if (!attrs.id || !attrs.href) continue;
    const fullPath = resolveZipRelativePath(opfPath, attrs.href);
    manifestById.set(attrs.id, {
      id: attrs.id,
      href: attrs.href,
      fullPath,
      mediaType: attrs["media-type"] ?? "",
      properties: attrs.properties ?? "",
    });
  }

  // 4. 封面提取
  let coverManifest: ManifestItem | undefined;
  for (const item of manifestById.values()) {
    if (item.properties.split(/\s+/).includes("cover-image")) {
      coverManifest = item;
      break;
    }
  }
  if (!coverManifest) {
    const metaRe = /<meta\b([^>]+?)\/?>/gi;
    let mm: RegExpExecArray | null;
    while ((mm = metaRe.exec(opfXml)) !== null) {
      const attrs = parseXmlAttrs(mm[1]!);
      if (attrs.name?.toLowerCase() === "cover" && attrs.content) {
        coverManifest = manifestById.get(attrs.content);
        if (coverManifest) break;
      }
    }
  }
  if (!coverManifest) {
    for (const item of manifestById.values()) {
      if (
        item.mediaType.startsWith("image/") &&
        /cover/i.test(`${item.id} ${item.href}`)
      ) {
        coverManifest = item;
        break;
      }
    }
  }
  let cover: ParsedBookCover | undefined;
  if (coverManifest) {
    const imgInfo = inferImageExtAndMime(coverManifest.href, coverManifest.mediaType);
    if (imgInfo) {
      const imgBytes = zip.readEntry(coverManifest.fullPath);
      if (imgBytes && imgBytes.byteLength > 0 && imgBytes.byteLength <= 10 * 1024 * 1024) {
        cover = { bytes: imgBytes, mimeType: imgInfo.mimeType, ext: imgInfo.ext };
      }
    }
  }

  // 5. 目录标题与层级映射（优先 EPUB3 nav，再回退 EPUB2 ncx）
  const tocMeta = extractEpubTocMap(zip, manifestById);
  const navItem = Array.from(manifestById.values()).find((m) =>
    m.properties.split(/\s+/).includes("nav"),
  );

  // 6. 按 spine 顺序读取章节
  const spineItems: ManifestItem[] = [];
  const spineMatch = opfXml.match(/<spine\b[^>]*>([\s\S]*?)<\/spine>/i);
  if (spineMatch) {
    const refRe = /<itemref\b([^>]+?)\/?>/gi;
    let rm: RegExpExecArray | null;
    while ((rm = refRe.exec(spineMatch[1]!)) !== null) {
      const attrs = parseXmlAttrs(rm[1]!);
      if (attrs.linear === "no") continue;
      const item = attrs.idref ? manifestById.get(attrs.idref) : undefined;
      if (item) spineItems.push(item);
    }
  }
  if (spineItems.length === 0) {
    for (const item of manifestById.values()) {
      if (/(?:xhtml|html)/i.test(item.mediaType) || /\.(?:xhtml|html|htm)$/i.test(item.href)) {
        spineItems.push(item);
      }
    }
  }

  const manifestMediaTypes = new Map<string, string>();
  for (const m of manifestById.values()) {
    manifestMediaTypes.set(m.fullPath, m.mediaType);
    manifestMediaTypes.set(m.fullPath.toLowerCase(), m.mediaType);
  }
  const imagesByHash = new Map<string, ParsedBookImage>();
  const pathHashCache = new Map<string, string | null>();
  const pathDimCache = new Map<string, { width: number; height: number } | null>();

  const SHORT_UNINDEXED_SPINE_MAX_CHARS = 350;
  const chapters: ParsedBookChapter[] = [];
  const chapterBySpinePath = new Map<
    string,
    { chapterIndex: number; paraOffset: number; anchors: Map<string, number> }
  >();

  for (const item of spineItems) {
    // 跳过纯导航目录页（如果目录里没把它当作正文章节）
    if (navItem && item.fullPath === navItem.fullPath && !tocMeta.byPath.has(item.fullPath)) {
      continue;
    }
    const html = zip.readText(item.fullPath);
    if (!html) continue;
    const extracted = extractParagraphsFromXhtml(html, {
      chapterZipPath: item.fullPath,
      zip,
      manifestMediaTypes,
      imagesByHash,
      pathHashCache,
      pathDimCache,
    });
    if (extracted.paragraphs.length === 0) continue;

    const meta = tocMeta.byPath.get(item.fullPath);
    const charCount = extracted.paragraphs.reduce((sum, p) => sum + p.length, 0);

    // 未收录进目录、无 <h1>-<h3> 标题且极短的插页（如献词页、题词页）并入前一章，避免凭空多出「第 N 章」
    if (
      tocMeta.byPath.size > 0 &&
      !meta &&
      !extracted.heading &&
      charCount < SHORT_UNINDEXED_SPINE_MAX_CHARS &&
      chapters.length > 0
    ) {
      const prev = chapters[chapters.length - 1]!;
      const paraOffset = prev.paragraphs.length;
      prev.paragraphs.push(...extracted.paragraphs);
      prev.charCount += charCount;
      prev.paraCount = prev.paragraphs.length;
      const shiftedAnchors = new Map<string, number>();
      for (const [k, v] of extracted.anchors.entries()) {
        shiftedAnchors.set(k, v + paraOffset);
      }
      chapterBySpinePath.set(item.fullPath, {
        chapterIndex: prev.chapterIndex,
        paraOffset,
        anchors: shiftedAnchors,
      });
      continue;
    }

    const chapterIndex = chapters.length + 1;
    const title = meta?.title ?? extracted.heading ?? `第 ${chapterIndex} 章`;
    chapters.push(buildChapter(chapterIndex, title, extracted.paragraphs, meta?.depth ?? 0));
    chapterBySpinePath.set(item.fullPath, {
      chapterIndex,
      paraOffset: 0,
      anchors: extracted.anchors,
    });
  }

  if (chapters.length === 0) {
    throw new HubError("EMPTY_BOOK", "未能从该 EPUB 中提取出可读正文（可能是纯图片扫描版）", 400);
  }

  // 构建与 spine 文件解耦的完整目录树（保留同文件 #fragment 子条目，如「第一部」下的「一」）
  let tocEntries: ParsedBookTocEntry[] | undefined;
  if (tocMeta.entries.length > 0) {
    const built: ParsedBookTocEntry[] = [];
    const coveredChapters = new Set<number>();
    for (const e of tocMeta.entries) {
      const target = chapterBySpinePath.get(e.targetPath);
      if (!target) continue;
      let paraIndex = target.paraOffset;
      if (e.fragment && target.anchors.has(e.fragment)) {
        paraIndex = target.anchors.get(e.fragment)!;
      }
      coveredChapters.add(target.chapterIndex);
      built.push({
        title: e.title.slice(0, 120),
        chapterIndex: target.chapterIndex,
        paraIndex,
        depth: e.depth,
      });
    }
    if (built.length > 0 && coveredChapters.size >= Math.ceil(chapters.length * 0.5)) {
      tocEntries = built;
    }
  }

  const totalChars = chapters.reduce((sum, c) => sum + c.charCount, 0);
  return {
    format: "epub",
    sourceHash,
    title: rawTitle,
    creator,
    year,
    overview,
    isbn,
    publisher,
    tags: subjects,
    cover,
    images: Array.from(imagesByHash.values()),
    chapters,
    ...(tocEntries ? { tocEntries } : {}),
    totalChars,
  };
}

// ── TXT / Markdown 确定性切章 ─────────────────────────────────────────────────

const TXT_CHAPTER_HEADING_RE =
  /^\s*(第[零一二三四五六七八九十百千万两〇0-9]{1,8}[章节回卷节部篇](?:[\s:：·\-—、.].{0,40})?|(?:Chapter|CHAPTER|Part|PART|Prologue|Epilogue)\s+[0-9IVXLCDM]+(?:[\s:：·\-—.].{0,50})?|序[章言幕曲]?|楔子|引子|尾声|后记|番外(?:[\s:：·\-—].{0,30})?)\s*$/;

const VIRTUAL_CHAPTER_TARGET_CHARS = 4000;

function splitParagraphsIntoVirtualChapters(paragraphs: string[]): ParsedBookChapter[] {
  const chapters: ParsedBookChapter[] = [];
  let current: string[] = [];
  let currentChars = 0;

  for (const para of paragraphs) {
    current.push(para);
    currentChars += para.length;
    if (currentChars >= VIRTUAL_CHAPTER_TARGET_CHARS && current.length >= 2) {
      const idx = chapters.length + 1;
      chapters.push(buildChapter(idx, `第 ${idx} 节`, current));
      current = [];
      currentChars = 0;
    }
  }
  if (current.length > 0) {
    const idx = chapters.length + 1;
    chapters.push(buildChapter(idx, chapters.length === 0 ? "正文" : `第 ${idx} 节`, current));
  }
  return chapters;
}

function linesToParagraphs(lines: string[]): string[] {
  const out: string[] = [];
  for (const raw of lines) {
    const line = raw.replace(/\u00a0/g, " ").trim();
    if (!line) continue;
    out.push(line);
  }
  return out;
}

export function parseTxtBook(bytes: Uint8Array, fallbackFilename: string): ParsedBookResult {
  const sourceHash = createHash("sha256").update(bytes).digest("hex");
  const text = decodeTextBuffer(bytes).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rawLines = text.split("\n");

  const headingIndices: Array<{ lineIdx: number; title: string }> = [];
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i]!.trim();
    if (!trimmed || trimmed.length > 60) continue;
    if (TXT_CHAPTER_HEADING_RE.test(trimmed)) {
      headingIndices.push({ lineIdx: i, title: trimmed });
    }
  }

  const chapters: ParsedBookChapter[] = [];
  if (headingIndices.length >= 2) {
    // 首个章节标题之前如有较长前置内容，保留为卷首/引言
    const prefaceParas = linesToParagraphs(rawLines.slice(0, headingIndices[0]!.lineIdx));
    if (prefaceParas.length > 0 && prefaceParas.reduce((s, p) => s + p.length, 0) >= 40) {
      chapters.push(buildChapter(chapters.length + 1, "卷首", prefaceParas));
    }

    for (let h = 0; h < headingIndices.length; h++) {
      const cur = headingIndices[h]!;
      const nextLineIdx = h + 1 < headingIndices.length ? headingIndices[h + 1]!.lineIdx : rawLines.length;
      const bodyParas = linesToParagraphs(rawLines.slice(cur.lineIdx + 1, nextLineIdx));
      if (bodyParas.length === 0) continue;
      chapters.push(buildChapter(chapters.length + 1, cur.title, bodyParas));
    }
  }

  if (chapters.length === 0) {
    const allParas = linesToParagraphs(rawLines);
    if (allParas.length === 0) {
      throw new HubError("EMPTY_BOOK", "文本文件为空，没有可读正文", 400);
    }
    chapters.push(...splitParagraphsIntoVirtualChapters(allParas));
  }

  const totalChars = chapters.reduce((sum, c) => sum + c.charCount, 0);
  return {
    format: "txt",
    sourceHash,
    title: stripFileExt(fallbackFilename) || "未命名文本",
    tags: [],
    images: [],
    chapters,
    totalChars,
  };
}

export function parseMarkdownBook(bytes: Uint8Array, fallbackFilename: string): ParsedBookResult {
  const sourceHash = createHash("sha256").update(bytes).digest("hex");
  const text = decodeTextBuffer(bytes).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rawLines = text.split("\n");

  let detectedTitle: string | undefined;
  const sections: Array<{ title: string; lines: string[] }> = [];
  let current: { title: string; lines: string[] } | null = null;
  let inFence = false;

  for (const line of rawLines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      if (!current) current = { title: "卷首", lines: [] };
      current.lines.push(line);
      continue;
    }
    if (!inFence) {
      const h1 = line.match(/^#\s+(.+)$/);
      const h2 = line.match(/^##\s+(.+)$/);
      if (h1 && !detectedTitle && sections.length === 0 && (!current || current.lines.every((l) => !l.trim()))) {
        detectedTitle = h1[1]!.trim();
        current = { title: detectedTitle, lines: [] };
        continue;
      }
      if (h1 || h2) {
        const headingTitle = (h1 ? h1[1]! : h2![1]!).trim();
        if (current && current.lines.some((l) => l.trim().length > 0)) {
          sections.push(current);
        }
        current = { title: headingTitle, lines: [] };
        continue;
      }
    }
    if (!current) current = { title: "卷首", lines: [] };
    current.lines.push(line);
  }
  if (current && current.lines.some((l) => l.trim().length > 0)) {
    sections.push(current);
  }

  const collapseMdBlocks = (lines: string[]): string[] => {
    const joined = lines.join("\n");
    return joined
      .split(/\n{2,}/)
      .map((blk) => blk.trim())
      .filter((blk) => blk.length > 0);
  };

  const chapters: ParsedBookChapter[] = [];
  if (sections.length >= 2) {
    for (const sec of sections) {
      const paras = collapseMdBlocks(sec.lines);
      if (paras.length === 0) continue;
      chapters.push(buildChapter(chapters.length + 1, sec.title, paras));
    }
  } else if (sections.length === 1) {
    const paras = collapseMdBlocks(sections[0]!.lines);
    if (paras.length > 0) {
      const total = paras.reduce((s, p) => s + p.length, 0);
      if (total > VIRTUAL_CHAPTER_TARGET_CHARS * 1.5) {
        chapters.push(...splitParagraphsIntoVirtualChapters(paras));
      } else {
        chapters.push(buildChapter(1, sections[0]!.title || "正文", paras));
      }
    }
  }

  if (chapters.length === 0) {
    throw new HubError("EMPTY_BOOK", "Markdown 文件为空，没有可读正文", 400);
  }

  const totalChars = chapters.reduce((sum, c) => sum + c.charCount, 0);
  return {
    format: "md",
    sourceHash,
    title: detectedTitle || stripFileExt(fallbackFilename) || "未命名文档",
    tags: [],
    images: [],
    chapters,
    totalChars,
  };
}

function stripFileExt(filename: string): string {
  const base = path.basename(filename).trim();
  const ext = path.extname(base);
  return (ext ? base.slice(0, -ext.length) : base).trim();
}

export function inferBookFormatFromFilename(filename: string): BookFormat | null {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".epub") return "epub";
  if (ext === ".txt") return "txt";
  if (ext === ".md" || ext === ".markdown") return "md";
  return null;
}

export function parseBookBytes(bytes: Uint8Array, filename: string, formatHint?: BookFormat): ParsedBookResult {
  const format = formatHint ?? inferBookFormatFromFilename(filename);
  if (!format) {
    throw new HubError("UNSUPPORTED_BOOK_FORMAT", "目前仅支持导入 .epub、.txt 或 .md 电子书", 400);
  }
  if (format === "epub") return parseEpubBook(bytes, filename);
  if (format === "txt") return parseTxtBook(bytes, filename);
  return parseMarkdownBook(bytes, filename);
}
