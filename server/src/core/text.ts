/**
 * 通用 1-indexed 按行切片辅助函数（供 memory read 与 fs_read 共用）：
 * - offset 为 1-indexed 起始行号（<= 0 自动宽容归一为 1）；
 * - limit 为最多读取行数，叠加单次最大字符上限防止极端超长单行撑爆上下文；
 * - 若从第 1 行完整读到末尾且未触发截断，原样返回原文（保留末尾换行）。
 */
export function sliceTextByLines(
  content: string,
  opts: {
    offset?: number;
    limit?: number;
    defaultLimitLines: number;
    maxLimitLines: number;
    maxChars: number;
  },
): { text: string; startLine: number; endLine: number; totalLines: number } {
  const startLine =
    typeof opts.offset === "number" && Number.isFinite(opts.offset)
      ? Math.max(1, Math.floor(opts.offset))
      : 1;
  const lineLimit =
    typeof opts.limit === "number" && Number.isFinite(opts.limit)
      ? Math.max(1, Math.min(opts.maxLimitLines, Math.floor(opts.limit)))
      : opts.defaultLimitLines;

  if (content.length === 0) {
    return { text: "", startLine: 1, endLine: 0, totalLines: 0 };
  }

  const rawLines = content.split("\n");
  if (content.endsWith("\n")) {
    rawLines.pop();
  }
  const totalLines = rawLines.length;
  if (startLine > totalLines) {
    return {
      text: `[文件共 ${totalLines} 行，请求起始行 offset=${startLine} 已超出末尾]`,
      startLine,
      endLine: totalLines,
      totalLines,
    };
  }

  const windowEnd = Math.min(totalLines, startLine - 1 + lineLimit);
  const kept: string[] = [];
  let usedChars = 0;
  let endLine = startLine - 1;
  let truncatedByChars = false;
  let singleLineTruncated = false;

  for (let i = startLine - 1; i < windowEnd; i += 1) {
    const line = rawLines[i]!;
    const extra = kept.length === 0 ? line.length : line.length + 1;
    if (usedChars + extra > opts.maxChars) {
      if (kept.length === 0) {
        kept.push(line.slice(0, opts.maxChars));
        endLine = i + 1;
        singleLineTruncated = true;
      }
      truncatedByChars = true;
      break;
    }
    kept.push(line);
    usedChars += extra;
    endLine = i + 1;
  }

  if (startLine === 1 && endLine === totalLines && !truncatedByChars) {
    return { text: content, startLine, endLine, totalLines };
  }

  const body = kept.join("\n");
  if (endLine < totalLines) {
    const charNote = singleLineTruncated ? `，本行超出单次 ${opts.maxChars} 字符上限已截断` : "";
    return {
      text: `${body}\n[当前显示第 ${startLine}–${endLine} 行（共 ${totalLines} 行${charNote}），可传 offset=${endLine + 1} 继续读取]`,
      startLine,
      endLine,
      totalLines,
    };
  }
  if (truncatedByChars) {
    return {
      text: `${body}\n[当前显示第 ${startLine}–${endLine} 行（共 ${totalLines} 行，超出单次 ${opts.maxChars} 字符上限已截断）]`,
      startLine,
      endLine,
      totalLines,
    };
  }
  return { text: body, startLine, endLine, totalLines };
}
