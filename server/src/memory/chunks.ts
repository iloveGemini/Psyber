import crypto from "node:crypto";
import { sanitizeUnicode } from "../core/decision.ts";

/** 短卡阈值：正文不超过此长度时保持单块，零额外向量开销 */
export const SINGLE_CHUNK_MAX_CHARS = 1000;
/** 长卡分块目标字数 */
export const CHUNK_TARGET_CHARS = 700;
/** 长卡单块软上限字数 */
export const CHUNK_MAX_CHARS = 900;
/** 同小节跨块切分时的尾部重叠字数，保留衔接上下文 */
export const CHUNK_OVERLAP_CHARS = 100;
/** 单张极端超长卡的最大分块数保护上限（约覆盖 ~22,000 字，防止单文件打爆 Embedding 额度） */
export const MAX_CHUNKS_PER_CARD = 32;

export interface CardChunk {
  chunkIndex: number;
  /** 所属 Markdown 小节标题（空字符串表示正文开头导语区） */
  heading: string;
  /** 本块纯净文本（包含本块内的小节标题行，不含 frontmatter） */
  text: string;
  /** 在规范化（trim 后）正文中的起始字符偏移 */
  charStart: number;
  /** 在规范化（trim 后）正文中的结束字符偏移 */
  charEnd: number;
  /** 所属卡片的总块数 */
  totalChunks: number;
}

interface RawSection {
  heading: string;
  text: string;
  charStart: number;
  charEnd: number;
}

const HEADING_LINE_RE = /^(#{1,3})\s+(.+?)\s*$/;
const FENCE_LINE_RE = /^(`{3,}|~{3,})/;

function splitByHeadings(body: string): RawSection[] {
  const lines = body.split("\n");
  const sections: RawSection[] = [];
  let curHeading = "";
  let curLines: string[] = [];
  let curStart = 0;
  let offset = 0;
  let activeFenceChar: string | null = null;
  let activeFenceLen = 0;

  const flush = (endOffset: number) => {
    const joined = curLines.join("\n").trim();
    if (!joined) return;
    // 尽量精确还原 trim 后的起止偏移
    const relIdx = body.indexOf(joined, Math.max(0, curStart - 2));
    const charStart = relIdx >= 0 ? relIdx : curStart;
    const charEnd = relIdx >= 0 ? relIdx + joined.length : Math.min(body.length, endOffset);
    sections.push({
      heading: curHeading,
      text: joined,
      charStart,
      charEnd,
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmedLine = line.trim();
    const lineEnd = offset + line.length;

    // 追踪 Markdown 代码围栏，避免把代码块里的 `# 注释` 误切成小节标题
    const fenceMatch = FENCE_LINE_RE.exec(trimmedLine);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const ch = marker[0]!;
      if (activeFenceChar === null) {
        activeFenceChar = ch;
        activeFenceLen = marker.length;
      } else if (
        activeFenceChar === ch &&
        marker.length >= activeFenceLen &&
        trimmedLine.slice(marker.length).trim() === ""
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      if (curLines.length === 0) curStart = offset;
      curLines.push(line);
      offset = lineEnd + 1;
      continue;
    }

    const m = activeFenceChar === null ? HEADING_LINE_RE.exec(trimmedLine) : null;
    if (m && curLines.length > 0) {
      flush(offset);
      curHeading = m[2]!.trim();
      curLines = [line];
      curStart = offset;
    } else {
      if (m && curLines.length === 0) {
        curHeading = m[2]!.trim();
      }
      if (curLines.length === 0) {
        curStart = offset;
      }
      curLines.push(line);
    }
    offset = lineEnd + 1;
  }
  flush(body.length);
  return sections;
}

interface TextWindow {
  text: string;
  relStart: number;
  relEnd: number;
}

function splitLongText(
  text: string,
  targetChars: number,
  maxChars: number,
  overlapChars: number,
): TextWindow[] {
  if (text.length <= maxChars) {
    return [{ text, relStart: 0, relEnd: text.length }];
  }

  // 先按段落（双换行）切，若某段仍超长再按单换行/句子标点细切
  const atoms: Array<{ text: string; start: number; end: number }> = [];
  const paraRe = /\n{2,}/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = paraRe.exec(text)) !== null) {
    const slice = text.slice(last, m.index).trim();
    if (slice) {
      const idx = text.indexOf(slice, last);
      atoms.push({ text: slice, start: idx, end: idx + slice.length });
    }
    last = m.index + m[0].length;
  }
  const tail = text.slice(last).trim();
  if (tail) {
    const idx = text.indexOf(tail, last);
    atoms.push({ text: tail, start: idx, end: idx + tail.length });
  }

  const expanded: Array<{ text: string; start: number; end: number }> = [];
  for (const atom of atoms) {
    if (atom.text.length <= maxChars) {
      expanded.push(atom);
      continue;
    }
    // 尝试在句末标点或换行处切分超长单段
    let pos = 0;
    while (pos < atom.text.length) {
      const remaining = atom.text.length - pos;
      if (remaining <= maxChars) {
        const rawPiece = atom.text.slice(pos);
        const piece = rawPiece.trim();
        if (piece) {
          const leadingWs = rawPiece.length - rawPiece.trimStart().length;
          const pieceStart = atom.start + pos + leadingWs;
          expanded.push({ text: piece, start: pieceStart, end: pieceStart + piece.length });
        }
        break;
      }
      let cut = pos + targetChars;
      const searchEnd = Math.min(atom.text.length, pos + maxChars);
      const searchStart = Math.max(pos + Math.floor(targetChars * 0.55), pos + 100);
      let foundBreak = -1;
      for (let k = searchEnd - 1; k >= searchStart; k--) {
        const ch = atom.text[k]!;
        if (ch === "\n" || ch === "。" || ch === "！" || ch === "？" || ch === "." || ch === "!" || ch === "?") {
          foundBreak = k + 1;
          break;
        }
      }
      if (foundBreak > pos) {
        cut = foundBreak;
      }
      const rawPiece = atom.text.slice(pos, cut);
      const piece = rawPiece.trim();
      if (piece) {
        const leadingWs = rawPiece.length - rawPiece.trimStart().length;
        const pieceStart = atom.start + pos + leadingWs;
        expanded.push({ text: piece, start: pieceStart, end: pieceStart + piece.length });
      }
      const nextPos = Math.max(pos + 1, cut - overlapChars);
      if (nextPos >= atom.text.length) break;
      pos = nextPos;
    }
  }

  const windows: TextWindow[] = [];
  let buf: Array<{ text: string; start: number; end: number }> = [];
  let bufLen = 0;

  const flushBuf = () => {
    if (buf.length === 0) return;
    const joined = buf.map((b) => b.text).join("\n\n");
    windows.push({
      text: joined,
      relStart: buf[0]!.start,
      relEnd: buf[buf.length - 1]!.end,
    });
  };

  for (const item of expanded) {
    const sep = buf.length > 0 ? 2 : 0;
    if (buf.length > 0 && bufLen + sep + item.text.length > maxChars) {
      flushBuf();
      // 同小节跨块时带入前块尾部一小段重叠
      const prev = buf[buf.length - 1]!;
      if (overlapChars > 0 && prev.text.length > 0) {
        const tailLen = Math.min(overlapChars, prev.text.length);
        const tailStart = prev.end - tailLen;
        const tailSlice = text.slice(tailStart, prev.end).trim();
        if (tailSlice && tailSlice.length + 2 + item.text.length <= maxChars) {
          buf = [{ text: tailSlice, start: tailStart, end: prev.end }, item];
          bufLen = tailSlice.length + 2 + item.text.length;
          continue;
        }
      }
      buf = [item];
      bufLen = item.text.length;
    } else {
      buf.push(item);
      bufLen += sep + item.text.length;
    }
  }
  flushBuf();
  return windows;
}

/**
 * 将记忆卡片正文切分为适合语义向量检索、精排与聚焦注入的结构化块（Chunk）：
 * - 正文 ≤ 1,000 字：保持单块，零额外开销；
 * - 正文 > 1,000 字：优先按 Markdown `##`/`###` 小节切分，超长小节再按段落/句子切分并保留上下文重叠。
 */
export function splitCardIntoChunks(
  rawBody: string,
  opts?: {
    singleChunkMaxChars?: number;
    targetChars?: number;
    maxChars?: number;
    overlapChars?: number;
    maxChunks?: number;
  },
): CardChunk[] {
  const body = rawBody.trim();
  const singleMax = opts?.singleChunkMaxChars ?? SINGLE_CHUNK_MAX_CHARS;
  const targetChars = opts?.targetChars ?? CHUNK_TARGET_CHARS;
  const maxChars = opts?.maxChars ?? CHUNK_MAX_CHARS;
  const overlapChars = opts?.overlapChars ?? CHUNK_OVERLAP_CHARS;
  const maxChunks = opts?.maxChunks ?? MAX_CHUNKS_PER_CARD;

  if (!body || body.length <= singleMax) {
    return [
      {
        chunkIndex: 0,
        heading: "",
        text: body,
        charStart: 0,
        charEnd: body.length,
        totalChunks: 1,
      },
    ];
  }

  const sections = splitByHeadings(body);
  const draft: Array<{ heading: string; text: string; charStart: number; charEnd: number }> = [];

  for (const sec of sections) {
    if (sec.text.length <= maxChars) {
      // 如果前一块非常短（<160 字）且合并后不超目标字数，合并避免碎片块
      const prev = draft[draft.length - 1];
      if (
        prev &&
        prev.text.length < 160 &&
        prev.text.length + 2 + sec.text.length <= targetChars
      ) {
        prev.text = `${prev.text}\n\n${sec.text}`;
        prev.charEnd = sec.charEnd;
        if (!prev.heading && sec.heading) prev.heading = sec.heading;
      } else {
        draft.push({
          heading: sec.heading,
          text: sec.text,
          charStart: sec.charStart,
          charEnd: sec.charEnd,
        });
      }
      continue;
    }

    const windows = splitLongText(sec.text, targetChars, maxChars, overlapChars);
    for (const w of windows) {
      draft.push({
        heading: sec.heading,
        text: w.text,
        charStart: sec.charStart + w.relStart,
        charEnd: sec.charStart + w.relEnd,
      });
    }
  }

  // 若极端超长文件超过块数上限：保留开头若干块 + 末尾最新块，确保最新追加内容始终在线！
  let finalDraft = draft;
  if (draft.length > maxChunks) {
    const keepHead = Math.max(2, Math.floor(maxChunks * 0.25));
    const keepTail = maxChunks - keepHead;
    finalDraft = [...draft.slice(0, keepHead), ...draft.slice(draft.length - keepTail)];
  }

  const totalChunks = finalDraft.length;
  return finalDraft.map((item, idx) => ({
    chunkIndex: idx,
    heading: item.heading,
    text: item.text,
    charStart: item.charStart,
    charEnd: item.charEnd,
    totalChunks,
  }));
}

/** 构造单个 chunk 的标准向量化输入文本与内容哈希（带标题/触发提示/小节标题，确保后半截块脱离开头也有语义归属） */
export function buildChunkEmbedPayload(
  card: { title: string; when_to_recall: string | null },
  chunk: CardChunk,
): { text: string; chunkHash: string } {
  const parts: string[] = [card.title];
  if (card.when_to_recall && card.when_to_recall.trim()) {
    parts.push(card.when_to_recall.trim());
  }
  if (chunk.heading) {
    parts.push(`小节：${chunk.heading}`);
  }
  parts.push(chunk.text);
  const text = sanitizeUnicode(parts.join("\n"));
  const chunkHash = crypto.createHash("sha256").update(text).digest("hex");
  return { text, chunkHash };
}

function extractQueryTerms(query: string): string[] {
  const cleaned = query.normalize("NFKC").toLowerCase();
  const terms = new Set<string>();
  // 英文/数字词元（>=2 字符）
  const asciiMatches = cleaned.match(/[a-z0-9_]{2,}/g) ?? [];
  for (const w of asciiMatches) terms.add(w);
  // 中文 2-gram 与连续词片段
  const cjkRuns = cleaned.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length <= 4) terms.add(run);
    for (let i = 0; i < run.length - 1; i++) {
      terms.add(run.slice(i, i + 2));
    }
  }
  return Array.from(terms);
}

/**
 * 纯本地零开销的关键词块定位（供未配置 Embedding 的 FTS5 / 目录直扫 / 同活动命中长卡时使用）：
 * - 短卡直接返回 null；
 * - 长卡按查询词在各块小节标题（2x 权重）与正文中的命中密度挑出最贴合的一块；若完全无命中返回 null。
 */
export function pickBestChunkByKeywords(
  rawBody: string,
  query: string,
  precomputedChunks?: readonly CardChunk[],
): CardChunk | null {
  const chunks = precomputedChunks ?? splitCardIntoChunks(rawBody);
  if (chunks.length <= 1) return null;

  const terms = extractQueryTerms(query);
  if (terms.length === 0) return null;

  let best: CardChunk | null = null;
  let bestScore = 0;

  for (const chunk of chunks) {
    const headingLower = chunk.heading.normalize("NFKC").toLowerCase();
    const textLower = chunk.text.normalize("NFKC").toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (headingLower && headingLower.includes(term)) {
        score += term.length >= 3 ? 3 : 2;
      } else if (textLower.includes(term)) {
        score += term.length >= 3 ? 1.5 : 1;
      }
    }
    // 同分时微微偏向靠后（更新）的片段，契合长线追加卡的使用习惯
    if (score > 0 && (score > bestScore || (score === bestScore && best && chunk.chunkIndex > best.chunkIndex))) {
      bestScore = score;
      best = chunk;
    }
  }

  return best;
}

function clipClean(s: string, maxChars: number): string {
  const cleaned = s.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return sanitizeUnicode(cleaned);
  return sanitizeUnicode(cleaned.slice(0, Math.max(16, maxChars - 1)) + "…");
}

function clipPreservingLines(s: string, maxChars: number): string {
  if (s.length <= maxChars) return sanitizeUnicode(s);
  const keep = Math.max(20, maxChars - 2);
  return sanitizeUnicode(s.slice(0, keep).trimEnd() + "…");
}

/**
 * 端到端聚焦摘要构造器（同时服务于精排裁判 `gate` 与主对话注入 `inject`）：
 * - 短卡或整卡放得下预算时完整返回；
 * - 长卡命中后半截 chunk 时，保留极简开头导语 + 命中片段，避免最新剧情被从头截断吃掉；
 * - 长卡超预算但无特定后半截命中块（如目录直扫/同活动拉出）时，采用「开头导语 + 末尾最新段」头尾视图。
 */
export function buildFocusedChunkExcerpt(opts: {
  body: string;
  cardPath: string;
  matchedChunk?: CardChunk | null;
  maxChars: number;
  mode: "gate" | "inject";
}): string {
  const body = opts.body.trim();
  const { maxChars, mode, matchedChunk, cardPath } = opts;

  if (mode === "gate") {
    if (!matchedChunk || matchedChunk.totalChunks <= 1 || matchedChunk.chunkIndex === 0) {
      return clipClean(body, maxChars);
    }
    // 精排裁判视角：开头简短导语定位主题 + 命中片段呈现具体剧情/细节
    const introMax = Math.min(85, Math.floor(maxChars * 0.28));
    const intro = clipClean(body, introMax);
    const label = matchedChunk.heading ? `[命中片段·${matchedChunk.heading}] ` : "[命中片段] ";
    const remain = maxChars - intro.length - label.length - 5;
    if (remain < 60) {
      return clipClean(`${label}${matchedChunk.text}`, maxChars);
    }
    const chunkSnippet = clipClean(matchedChunk.text, remain);
    return sanitizeUnicode(`${intro} … ${label}${chunkSnippet}`);
  }

  // inject 模式：整卡放得下就给整卡
  if (body.length <= maxChars) {
    return sanitizeUnicode(body);
  }

  // 长卡超预算且命中了非开头片段：聚焦「简短导语 + 命中片段」
  if (matchedChunk && matchedChunk.charStart > 0) {
    const marker = `\n…（已聚焦相关片段，完整全文可用 read("${cardPath}") 翻阅）…\n`;
    if (maxChars >= 360) {
      const introBudget = Math.min(130, Math.floor(maxChars * 0.22));
      const intro = clipPreservingLines(body, introBudget);
      const focusBudget = maxChars - intro.length - marker.length;
      if (focusBudget >= 140) {
        // 如果命中片段比 focusBudget 短，允许从 charStart 往后自然多带一点后续上下文
        const sliceFromFocus = body.slice(matchedChunk.charStart).trim();
        const focusText =
          sliceFromFocus.length <= focusBudget
            ? sliceFromFocus
            : clipPreservingLines(matchedChunk.text.length >= focusBudget ? matchedChunk.text : sliceFromFocus, focusBudget);
        return sanitizeUnicode(`${intro}${marker}${focusText}`);
      }
    }
    return clipPreservingLines(matchedChunk.text, maxChars);
  }

  // 长卡超预算但未锁定特定后半截块：给「开头导语 + 末尾最新段」防止长线卡只看到最老开头
  if (maxChars >= 420) {
    const marker = `\n…（中间省略，完整全文可用 read("${cardPath}") 翻阅）…\n`;
    const usable = maxChars - marker.length;
    if (usable >= 240) {
      const headBudget = Math.floor(usable * 0.4);
      const tailBudget = usable - headBudget;
      const head = body.slice(0, headBudget).trimEnd();
      const tail = body.slice(body.length - tailBudget).trimStart();
      return sanitizeUnicode(`${head}${marker}${tail}`);
    }
  }

  return clipPreservingLines(body, maxChars);
}
