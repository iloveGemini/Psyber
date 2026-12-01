/**
 * LRC 歌词解析与三句实时歌词窗（上一句 / 当前句 / 下一句），
 * 仅占极少 Token 即可让 Psyber 在对话中感知此刻唱到哪一句。
 */

export interface LyricSnippet {
  timeSec: number;
  text: string;
}

export interface LyricWindow {
  previous?: string;
  current?: string;
  next?: string;
}

const TIME_TAG_RE = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g;

export function parseLrcLines(lrcText?: string): LyricSnippet[] {
  if (!lrcText) return [];
  const lines = lrcText.split(/\r?\n/);
  const result: LyricSnippet[] = [];

  for (const line of lines) {
    const times: number[] = [];
    TIME_TAG_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TIME_TAG_RE.exec(line)) !== null) {
      const mins = parseInt(match[1]!, 10);
      const secs = parseInt(match[2]!, 10);
      const ms = match[3] ? parseInt(match[3].padEnd(3, "0").slice(0, 3), 10) : 0;
      times.push(mins * 60 + secs + ms / 1000);
    }
    const text = line.replace(TIME_TAG_RE, "").trim();
    if (text && times.length > 0) {
      for (const t of times) {
        result.push({ timeSec: t, text });
      }
    }
  }

  return result.sort((a, b) => a.timeSec - b.timeSec);
}

export function getLyricWindow(
  lrcText: string | undefined,
  positionSec = 0,
): LyricWindow | undefined {
  const lines = parseLrcLines(lrcText);
  if (lines.length === 0) return undefined;

  let currentIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    if (positionSec >= lines[i]!.timeSec) {
      currentIndex = i;
    } else {
      break;
    }
  }

  const win: LyricWindow = {};
  if (currentIndex >= 0) {
    if (currentIndex > 0) win.previous = lines[currentIndex - 1]?.text;
    win.current = lines[currentIndex]?.text;
    if (currentIndex + 1 < lines.length) win.next = lines[currentIndex + 1]?.text;
  } else {
    win.next = lines[0]?.text;
  }
  return win;
}
