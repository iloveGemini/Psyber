export interface LyricLine {
  timeSec: number;
  text: string;
}

export interface LyricWindow {
  previous?: string;
  current?: string;
  currentTranslated?: string;
  next?: string;
}

const TIMESTAMP_RE = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;

export function parseLrcLines(lrcText: string): LyricLine[] {
  const result: LyricLine[] = [];
  for (const rawLine of lrcText.split(/\r?\n/)) {
    const timestamps: number[] = [];
    TIMESTAMP_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TIMESTAMP_RE.exec(rawLine)) !== null) {
      const min = Number(match[1]);
      const sec = Number(match[2]);
      const fracRaw = match[3] ?? "0";
      const frac = Number(fracRaw) / Math.pow(10, fracRaw.length);
      timestamps.push(min * 60 + sec + frac);
    }
    if (timestamps.length === 0) continue;
    const text = rawLine.replace(TIMESTAMP_RE, "").trim();
    if (!text) continue;
    for (const timeSec of timestamps) {
      result.push({ timeSec, text });
    }
  }
  result.sort((a, b) => a.timeSec - b.timeSec);
  return result;
}

export function getLyricWindow(
  lrcText: string | undefined,
  positionSec = 0,
  tlyricText?: string,
): LyricWindow | undefined {
  if (!lrcText || !lrcText.trim()) return undefined;
  const lines = parseLrcLines(lrcText);
  if (lines.length === 0) return undefined;

  const pos = Math.max(0, positionSec);
  let currentIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.timeSec <= pos + 0.35) {
      currentIndex = i;
    } else {
      break;
    }
  }

  if (currentIndex === -1) {
    return { next: lines[0]!.text };
  }

  const win: LyricWindow = {
    current: lines[currentIndex]!.text,
  };
  if (currentIndex > 0) win.previous = lines[currentIndex - 1]!.text;
  if (currentIndex + 1 < lines.length) win.next = lines[currentIndex + 1]!.text;

  if (tlyricText && tlyricText.trim()) {
    const tLines = parseLrcLines(tlyricText).filter((t) => !/^\/+$/.test(t.text.trim()));
    if (tLines.length > 0) {
      const targetTime = lines[currentIndex]!.timeSec;
      let bestLine: LyricLine | undefined;
      let bestDiff = Infinity;
      for (const t of tLines) {
        const diff = Math.abs(t.timeSec - targetTime);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestLine = t;
        }
      }
      if (bestLine && bestDiff <= 1.0 && bestLine.text !== win.current) {
        // 确保译文行不是更贴近原文的上一句或下一句，避免紧凑行缺译文时错配
        const prevCloser =
          currentIndex > 0 &&
          Math.abs(lines[currentIndex - 1]!.timeSec - bestLine.timeSec) < bestDiff;
        const nextCloser =
          currentIndex + 1 < lines.length &&
          Math.abs(lines[currentIndex + 1]!.timeSec - bestLine.timeSec) < bestDiff;
        if (!prevCloser && !nextCloser) {
          win.currentTranslated = bestLine.text;
        }
      }
    }
  }

  return win;
}
