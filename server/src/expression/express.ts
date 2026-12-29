export interface StickerPayload {
  id: string;
  label: string;
  url: string;
}

export interface InlineImagePayload {
  hash: string;
  url: string;
}

export interface ExpressionPayload {
  haptic?: "light" | "medium" | "double" | "heartbeat";
  atmosphere?: {
    tone: "warm" | "cool" | "dim" | "bright" | "neutral";
    intensity: "subtle" | "noticeable";
    durationSec?: number;
  };
  motion?: "shake" | "breathe" | "hesitate" | "nod";
  /** 仅由正文流式 `[sticker:id]` 标签解析透出，供 SSE `turn.expression` 与历史兼容使用 */
  sticker?: StickerPayload;
  /** 仅由正文流式 `[image:media:<hash>]` 标签解析透出，供 SSE `turn.expression` 与实时气泡渲染使用 */
  image?: InlineImagePayload;
}

/** 助手消息的有序分段块（支持文前/文中/文末自然穿插贴纸与生成图片，也为后续语音条穿插预留底座） */
export type MessageBlock =
  | { type: "text"; text: string }
  | { type: "sticker"; id: string; label: string; url: string }
  | { type: "image"; hash: string; url: string };

export type StickerStreamPiece =
  | { type: "text"; text: string }
  | { type: "sticker_tag"; id: string }
  | { type: "image_tag"; hash: string };

const VALID_HAPTICS = new Set(["light", "medium", "double", "heartbeat"]);
const VALID_TONES = new Set(["warm", "cool", "dim", "bright", "neutral"]);
const VALID_INTENSITIES = new Set(["subtle", "noticeable"]);
const VALID_MOTIONS = new Set(["shake", "breathe", "hesitate", "nod"]);

export const MAX_EXPRESSIONS_PER_TURN = 3;
export const MAX_STICKERS_PER_TURN = 3;
export const MAX_INLINE_IMAGES_PER_TURN = 4;
export const STICKER_TAG_PREFIX = "[sticker:";
export const IMAGE_TAG_PREFIX = "[image:";
export const STICKER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const IMAGE_HASH_PATTERN = /^(?:media:)?([a-f0-9]{64})$/i;

/**
 * 校验并归一化 express 工具载荷（专注较重的触觉/氛围/微动表达；贴纸统一走正文 `[sticker:id]` 标签）。
 */
export function normalizeExpressionPayload(
  raw: Record<string, unknown>,
): { ok: true; payload: ExpressionPayload } | { ok: false; error: string } {
  const out: ExpressionPayload = {};

  if (raw.stickerId !== undefined) {
    return {
      ok: false,
      error: "贴纸无需调用 express 工具，请直接在回复正文合适的位置写 [sticker:id]",
    };
  }

  if (raw.haptic !== undefined) {
    if (typeof raw.haptic !== "string" || !VALID_HAPTICS.has(raw.haptic)) {
      return { ok: false, error: `非法 haptic 值: ${String(raw.haptic)}` };
    }
    out.haptic = raw.haptic as ExpressionPayload["haptic"];
  }

  if (raw.atmosphere !== undefined) {
    if (!raw.atmosphere || typeof raw.atmosphere !== "object" || Array.isArray(raw.atmosphere)) {
      return { ok: false, error: "atmosphere 必须是对象" };
    }
    const atm = raw.atmosphere as Record<string, unknown>;
    if (typeof atm.tone !== "string" || !VALID_TONES.has(atm.tone)) {
      return { ok: false, error: `非法 atmosphere.tone: ${String(atm.tone)}` };
    }
    if (typeof atm.intensity !== "string" || !VALID_INTENSITIES.has(atm.intensity)) {
      return { ok: false, error: `非法 atmosphere.intensity: ${String(atm.intensity)}` };
    }
    const rawSec = typeof atm.durationSec === "number" && Number.isFinite(atm.durationSec) ? atm.durationSec : 15;
    const durationSec = Math.min(120, Math.max(3, Math.round(rawSec)));
    out.atmosphere = {
      tone: atm.tone as NonNullable<ExpressionPayload["atmosphere"]>["tone"],
      intensity: atm.intensity as NonNullable<ExpressionPayload["atmosphere"]>["intensity"],
      durationSec,
    };
  }

  if (raw.motion !== undefined) {
    if (typeof raw.motion !== "string" || !VALID_MOTIONS.has(raw.motion)) {
      return { ok: false, error: `非法 motion 值: ${String(raw.motion)}` };
    }
    out.motion = raw.motion as ExpressionPayload["motion"];
  }

  if (!out.haptic && !out.atmosphere && !out.motion) {
    return { ok: false, error: "express 至少需要提供 haptic、atmosphere、motion 之一" };
  }

  return { ok: true, payload: out };
}

/**
 * 流式 `[sticker:id]` 轻标签解析器：
 * - 遇到 `[` 仅在持续匹配 `[sticker:` 前缀时暂存，普通方括号（如 `[1]`、`[参考]`、`[SILENT]`）在下一字符立即放行；
 * - 自动跳过 Markdown 围栏代码块（```）与行内反引号（`），避免技术讨论贴代码时误伤；
 * - 合法 ID 发出 `{ type: "sticker_tag", id }`，不合法或未闭合内容原样作为文本透出。
 */
export class StickerTagStreamParser {
  private atLineStart = true;
  private fenceTicks = 0;
  private closingFenceCandidate = false;
  private inlineTicks = 0;
  private pendingTicks = "";
  private tagBuf = "";

  reset(): void {
    this.atLineStart = true;
    this.fenceTicks = 0;
    this.closingFenceCandidate = false;
    this.inlineTicks = 0;
    this.pendingTicks = "";
    this.tagBuf = "";
  }

  push(chunk: string): StickerStreamPiece[] {
    if (!chunk) return [];
    const out: StickerStreamPiece[] = [];
    let textAcc = "";

    const emitText = (s: string) => {
      if (!s) return;
      textAcc += s;
    };

    const flushAcc = () => {
      if (textAcc) {
        out.push({ type: "text", text: textAcc });
        textAcc = "";
      }
    };

    const resolvePendingTicks = () => {
      if (!this.pendingTicks) return;
      const count = this.pendingTicks.length;
      emitText(this.pendingTicks);
      this.pendingTicks = "";
      if (this.fenceTicks > 0) {
        if (this.atLineStart && count >= this.fenceTicks) {
          // CommonMark：闭合围栏行除可选空白外不得带 info string（如 ```ts），延至换行确认闭合
          this.closingFenceCandidate = true;
        } else {
          this.closingFenceCandidate = false;
        }
      } else if (this.inlineTicks > 0) {
        if (count === this.inlineTicks) {
          this.inlineTicks = 0;
        }
      } else if (this.atLineStart && count >= 3) {
        this.fenceTicks = count;
      } else {
        this.inlineTicks = count;
      }
      this.atLineStart = false;
    };

    const processCharOutsideTicks = (ch: string) => {
      if (ch === "\n") {
        if (this.closingFenceCandidate) {
          this.fenceTicks = 0;
          this.closingFenceCandidate = false;
        }
        if (this.tagBuf) {
          emitText(this.tagBuf);
          this.tagBuf = "";
        }
        emitText("\n");
        this.atLineStart = true;
        // 单行未闭合的反引号在换行后自动复位，防止孤立反引号导致后续整篇消息失灵
        if (this.inlineTicks > 0) this.inlineTicks = 0;
        return;
      }

      if (this.closingFenceCandidate) {
        emitText(ch);
        if (ch !== " " && ch !== "\t" && ch !== "\r") {
          // 同行出现了 info string 或其他非空字符，不是合法闭合围栏
          this.closingFenceCandidate = false;
        }
        return;
      }

      if (this.fenceTicks > 0 || this.inlineTicks > 0) {
        emitText(ch);
        if (ch !== " " && ch !== "\t") {
          this.atLineStart = false;
        }
        return;
      }

      if (this.tagBuf.length > 0) {
        const lowerBuf = this.tagBuf.toLowerCase();
        const inStickerBody = lowerBuf.startsWith(STICKER_TAG_PREFIX);
        const inImageBody = lowerBuf.startsWith(IMAGE_TAG_PREFIX);

        if (!inStickerBody && !inImageBody) {
          const next = this.tagBuf + ch;
          const nextLower = next.toLowerCase();
          if (STICKER_TAG_PREFIX.startsWith(nextLower) || IMAGE_TAG_PREFIX.startsWith(nextLower)) {
            this.tagBuf = next;
            this.atLineStart = false;
            return;
          }
          emitText(this.tagBuf);
          this.tagBuf = "";
          if (ch === "[") {
            this.tagBuf = "[";
            this.atLineStart = false;
            return;
          }
          emitText(ch);
          if (ch !== " " && ch !== "\t") this.atLineStart = false;
          return;
        }

        // 已完整匹配 `[sticker:` 或 `[image:` 前缀，进入载荷收集阶段
        if (ch === "]") {
          if (inStickerBody) {
            const rawId = this.tagBuf.slice(STICKER_TAG_PREFIX.length).trim().toLowerCase();
            if (STICKER_ID_PATTERN.test(rawId)) {
              flushAcc();
              out.push({ type: "sticker_tag", id: rawId });
              this.tagBuf = "";
              this.atLineStart = false;
              return;
            }
          } else if (inImageBody) {
            const rawBody = this.tagBuf.slice(IMAGE_TAG_PREFIX.length).trim();
            const m = IMAGE_HASH_PATTERN.exec(rawBody);
            if (m && m[1]) {
              flushAcc();
              out.push({ type: "image_tag", hash: m[1].toLowerCase() });
              this.tagBuf = "";
              this.atLineStart = false;
              return;
            }
          }
          emitText(this.tagBuf + "]");
          this.tagBuf = "";
          this.atLineStart = false;
          return;
        }

        const maxBufLen = inImageBody ? 84 : 52;
        if (ch === "\r" || ch === "[" || this.tagBuf.length >= maxBufLen) {
          emitText(this.tagBuf);
          this.tagBuf = "";
          if (ch === "[") {
            this.tagBuf = "[";
            this.atLineStart = false;
            return;
          }
          emitText(ch);
          this.atLineStart = false;
          return;
        }

        this.tagBuf += ch;
        this.atLineStart = false;
        return;
      }

      if (ch === "[") {
        this.tagBuf = "[";
        this.atLineStart = false;
        return;
      }

      emitText(ch);
      if (ch !== " " && ch !== "\t") {
        this.atLineStart = false;
      }
    };

    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]!;
      if (ch === "`") {
        if (this.tagBuf) {
          emitText(this.tagBuf);
          this.tagBuf = "";
        }
        this.pendingTicks += "`";
        continue;
      }
      if (this.pendingTicks.length > 0) {
        resolvePendingTicks();
      }
      processCharOutsideTicks(ch);
    }

    flushAcc();
    return out;
  }

  flush(): StickerStreamPiece[] {
    let rest = "";
    if (this.pendingTicks) {
      if (this.fenceTicks > 0 && this.atLineStart && this.pendingTicks.length >= this.fenceTicks) {
        this.fenceTicks = 0;
      }
      rest += this.pendingTicks;
      this.pendingTicks = "";
    }
    if (this.closingFenceCandidate) {
      this.fenceTicks = 0;
      this.closingFenceCandidate = false;
    }
    if (this.tagBuf) {
      rest += this.tagBuf;
      this.tagBuf = "";
    }
    return rest ? [{ type: "text", text: rest }] : [];
  }
}

/** 合并相邻文本段并清理贴纸两侧多余空白，保留段内自然换行 */
export function compactMessageBlocks(blocks: MessageBlock[]): MessageBlock[] {
  const merged: MessageBlock[] = [];
  for (const b of blocks) {
    if (b.type === "text") {
      const prev = merged[merged.length - 1];
      if (prev && prev.type === "text") {
        prev.text += b.text;
      } else {
        merged.push({ type: "text", text: b.text });
      }
    } else {
      merged.push({ ...b });
    }
  }
  const out: MessageBlock[] = [];
  for (const b of merged) {
    if (b.type === "text") {
      const cleaned = b.text.replace(/[ \t]+\n/g, "\n").trim();
      if (cleaned.length > 0) {
        out.push({ type: "text", text: cleaned });
      }
    } else {
      out.push(b);
    }
  }
  return out;
}

export function renderBlocksPlainText(blocks: MessageBlock[]): string {
  return blocks
    .filter((b): b is { type: "text"; text: string } => b.type === "text" && b.text.trim().length > 0)
    .map((b) => b.text)
    .join("\n\n");
}

/** 同会话历史回放时将有序分段还原为含 `[sticker:id]` / `[image:media:<hash>]` 的自然助手正文 */
export function renderBlocksForHistory(blocks: MessageBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type === "text") {
      const t = b.text.trim();
      if (t) parts.push(t);
    } else if (b.type === "sticker") {
      parts.push(`[sticker:${b.id}]`);
    } else if (b.type === "image") {
      parts.push(`[image:media:${b.hash}]`);
    }
  }
  return parts.join("\n");
}

/** 冷写整理与 chat_history 回查时将有序分段渲染为自然可读文本（含 `[贴纸: label]` 与 `[图片 media:<hash>]`） */
export function renderBlocksReadable(blocks: MessageBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type === "text") {
      const t = b.text.trim();
      if (t) parts.push(t);
    } else if (b.type === "sticker") {
      parts.push(`[贴纸: ${b.label || b.id}]`);
    } else if (b.type === "image") {
      parts.push(`[图片 media:${b.hash}]`);
    }
  }
  return parts.join(" ");
}

export function parseMessageBlocks(raw: unknown): MessageBlock[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: MessageBlock[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (obj.type === "text" && typeof obj.text === "string" && obj.text.length > 0) {
      out.push({ type: "text", text: obj.text });
    } else if (
      obj.type === "sticker" &&
      typeof obj.id === "string" &&
      obj.id.trim().length > 0 &&
      typeof obj.label === "string" &&
      typeof obj.url === "string"
    ) {
      out.push({
        type: "sticker",
        id: obj.id.trim(),
        label: obj.label,
        url: obj.url,
      });
    } else if (
      obj.type === "image" &&
      typeof obj.hash === "string" &&
      /^[a-f0-9]{64}$/i.test(obj.hash.trim()) &&
      typeof obj.url === "string" &&
      obj.url.trim().length > 0
    ) {
      out.push({
        type: "image",
        hash: obj.hash.trim().toLowerCase(),
        url: obj.url.trim(),
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

export const ASIDE_OPEN_TAG = "<aside>";
export const ASIDE_CLOSE_TAG = "</aside>";

export interface AsideFlushResult {
  visible: string;
  aside: string | null;
  sawAsideTag: boolean;
}

/**
 * 流式 `<aside>...</aside>` 隐身心里话过滤器（挂在 `StickerTagStreamParser` 上游）：
 * - 自动跳过 Markdown 围栏代码块（```` ``` ```` / `~~~`）、行内反引号（`` ` ``）与反斜杠转义（`\<aside>`），避免讨论 HTML/标签时误伤；
 * - 遇到 `<` 仅在持续匹配 `<aside>` 前缀（最多 7 字符）时短暂缓冲，一旦失配（如 `<3`、`<div>`）立即放行；
 * - 命中 `<aside>` 后切断对可见流的输出，后续字符进入心里话缓冲直到 `</aside>`；
 * - `</aside>` 闭合后切回 `normal` 态，允许其后继续流出的正文/贴纸（如 `[sticker:...]`）正常上屏；若同一段内出现多个 `<aside>` 块则按顺序合并；
 * - 若流中途断开或模型漏写闭合标签，`flush()` 时将未闭合内容全数兜底归入 `aside`，绝不漏进可见正文。
 */
export class AsideStreamFilter {
  private atLineStart = true;
  private fenceChar: "`" | "~" | "" = "";
  private fenceLen = 0;
  private closingFenceCandidate = false;
  private inlineTicks = 0;
  private pendingFenceChar: "`" | "~" | "" = "";
  private pendingFenceRun = "";
  private escaped = false;
  private openBuf = "";
  private closeBuf = "";
  private asideBuf = "";
  private asideParts: string[] = [];
  private sawAsideTag = false;
  private postAsideWs = "";
  private hasEmittedVisible = false;
  private state: "normal" | "in_aside" = "normal";

  reset(): void {
    this.atLineStart = true;
    this.fenceChar = "";
    this.fenceLen = 0;
    this.closingFenceCandidate = false;
    this.inlineTicks = 0;
    this.pendingFenceChar = "";
    this.pendingFenceRun = "";
    this.escaped = false;
    this.openBuf = "";
    this.closeBuf = "";
    this.asideBuf = "";
    this.asideParts = [];
    this.sawAsideTag = false;
    this.postAsideWs = "";
    this.hasEmittedVisible = false;
    this.state = "normal";
  }

  private mergeAsideParts(extra?: string): string {
    const parts = extra !== undefined ? [...this.asideParts, extra] : this.asideParts;
    if (parts.length === 0) return "";
    if (parts.length === 1) return parts[0]!;
    return parts
      .map((p) => p.trim())
      .filter((p) => p.length > 0)
      .join("\n");
  }

  push(chunk: string): string {
    if (!chunk) return "";
    let visibleOut = "";

    const emitVisible = (s: string) => {
      if (!s) return;
      if (this.postAsideWs) {
        if (this.hasEmittedVisible) {
          visibleOut += this.postAsideWs;
        }
        this.postAsideWs = "";
      }
      visibleOut += s;
      if (s.trim().length > 0) {
        this.hasEmittedVisible = true;
      }
    };

    const resolvePendingFenceRun = () => {
      if (!this.pendingFenceRun || !this.pendingFenceChar) return;
      const runChar = this.pendingFenceChar;
      const count = this.pendingFenceRun.length;
      emitVisible(this.pendingFenceRun);
      this.pendingFenceChar = "";
      this.pendingFenceRun = "";
      if (this.fenceLen > 0) {
        if (runChar === this.fenceChar && this.atLineStart && count >= this.fenceLen) {
          this.closingFenceCandidate = true;
        } else {
          this.closingFenceCandidate = false;
        }
      } else if (this.inlineTicks > 0) {
        if (runChar === "`" && count === this.inlineTicks) {
          this.inlineTicks = 0;
        }
      } else if (this.atLineStart && count >= 3) {
        this.fenceChar = runChar;
        this.fenceLen = count;
      } else if (runChar === "`") {
        this.inlineTicks = count;
      }
      this.atLineStart = false;
    };

    const processNormalChar = (ch: string) => {
      if (this.escaped) {
        this.escaped = false;
        emitVisible(ch);
        if (ch === "\n") {
          this.atLineStart = true;
          if (this.inlineTicks > 0) this.inlineTicks = 0;
        } else if (ch !== " " && ch !== "\t") {
          this.atLineStart = false;
        }
        return;
      }

      if (ch === "\n") {
        if (this.closingFenceCandidate) {
          this.fenceChar = "";
          this.fenceLen = 0;
          this.closingFenceCandidate = false;
        }
        if (this.openBuf) {
          emitVisible(this.openBuf);
          this.openBuf = "";
        }
        if (this.sawAsideTag && this.fenceLen === 0 && this.inlineTicks === 0 && this.postAsideWs !== "") {
          this.postAsideWs += "\n";
        } else {
          emitVisible("\n");
        }
        this.atLineStart = true;
        if (this.inlineTicks > 0) this.inlineTicks = 0;
        return;
      }

      if (this.closingFenceCandidate) {
        emitVisible(ch);
        if (ch !== " " && ch !== "\t" && ch !== "\r") {
          this.closingFenceCandidate = false;
        }
        return;
      }

      if (this.fenceLen > 0 || this.inlineTicks > 0) {
        emitVisible(ch);
        if (ch !== " " && ch !== "\t") {
          this.atLineStart = false;
        }
        return;
      }

      if (this.openBuf.length > 0) {
        const next = this.openBuf + ch;
        const nextLower = next.toLowerCase();
        if (nextLower === ASIDE_OPEN_TAG) {
          this.openBuf = "";
          this.sawAsideTag = true;
          this.asideBuf = "";
          this.closeBuf = "";
          this.postAsideWs = "";
          this.state = "in_aside";
          this.atLineStart = false;
          return;
        }
        if (ASIDE_OPEN_TAG.startsWith(nextLower)) {
          this.openBuf = next;
          this.atLineStart = false;
          return;
        }
        emitVisible(this.openBuf);
        this.openBuf = "";
        if (ch === "\\") {
          this.escaped = true;
          emitVisible("\\");
          this.atLineStart = false;
          return;
        }
        if (ch === "<") {
          this.openBuf = "<";
          this.atLineStart = false;
          return;
        }
        emitVisible(ch);
        if (ch !== " " && ch !== "\t") this.atLineStart = false;
        return;
      }

      if (this.sawAsideTag && (ch === " " || ch === "\t" || ch === "\r") && this.postAsideWs !== "") {
        this.postAsideWs += ch;
        return;
      }

      if (ch === "\\") {
        this.escaped = true;
        emitVisible("\\");
        this.atLineStart = false;
        return;
      }

      if (ch === "<") {
        this.openBuf = "<";
        this.atLineStart = false;
        return;
      }

      emitVisible(ch);
      if (ch !== " " && ch !== "\t") {
        this.atLineStart = false;
      }
    };

    const processInAsideChar = (ch: string) => {
      if (this.closeBuf.length > 0) {
        const next = this.closeBuf + ch;
        const nextLower = next.toLowerCase();
        if (nextLower === ASIDE_CLOSE_TAG) {
          this.closeBuf = "";
          this.asideParts.push(this.asideBuf);
          this.asideBuf = "";
          this.state = "normal";
          // 紧随 </aside> 的纯空白先暂存；若流就此结束则丢弃，若后续还有可见正文/贴纸再按需补回
          this.postAsideWs = " ";
          return;
        }
        if (ASIDE_CLOSE_TAG.startsWith(nextLower)) {
          this.closeBuf = next;
          return;
        }
        this.asideBuf += this.closeBuf;
        this.closeBuf = "";
        if (ch === "<") {
          this.closeBuf = "<";
        } else {
          this.asideBuf += ch;
        }
        return;
      }

      if (ch === "<") {
        this.closeBuf = "<";
      } else {
        this.asideBuf += ch;
      }
    };

    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]!;
      if (this.state === "in_aside") {
        processInAsideChar(ch);
        continue;
      }
      if (this.postAsideWs === " " && (ch === " " || ch === "\t" || ch === "\r" || ch === "\n")) {
        // 用真实空白覆盖哨兵占位，避免无空格时多塞空格
        this.postAsideWs = ch;
        if (ch === "\n") this.atLineStart = true;
        continue;
      }
      if (this.postAsideWs === " ") {
        // 紧跟 </aside> 立即出现非空白字符（如 `</aside>不是的` 或 `</aside>[sticker:wave]`），清掉哨兵直接放行
        this.postAsideWs = "";
      }
      if (!this.escaped && (ch === "`" || ch === "~")) {
        if (this.openBuf) {
          emitVisible(this.openBuf);
          this.openBuf = "";
        }
        if (this.pendingFenceChar && this.pendingFenceChar !== ch) {
          resolvePendingFenceRun();
        }
        this.pendingFenceChar = ch;
        this.pendingFenceRun += ch;
        continue;
      }
      if (this.pendingFenceRun.length > 0) {
        resolvePendingFenceRun();
      }
      processNormalChar(ch);
    }

    return visibleOut;
  }

  flush(): AsideFlushResult {
    if (this.state === "normal") {
      let rest = "";
      const appendRest = (s: string) => {
        if (!s) return;
        if (this.postAsideWs && this.postAsideWs !== " ") {
          if (this.hasEmittedVisible) rest += this.postAsideWs;
        }
        this.postAsideWs = "";
        rest += s;
      };
      if (this.pendingFenceRun) {
        if (
          this.fenceLen > 0 &&
          this.pendingFenceChar === this.fenceChar &&
          this.atLineStart &&
          this.pendingFenceRun.length >= this.fenceLen
        ) {
          this.fenceChar = "";
          this.fenceLen = 0;
        }
        appendRest(this.pendingFenceRun);
        this.pendingFenceChar = "";
        this.pendingFenceRun = "";
      }
      if (this.closingFenceCandidate) {
        this.fenceChar = "";
        this.fenceLen = 0;
        this.closingFenceCandidate = false;
      }
      if (this.openBuf) {
        appendRest(this.openBuf);
        this.openBuf = "";
      }
      this.escaped = false;
      this.postAsideWs = "";
      return {
        visible: rest,
        aside: this.sawAsideTag ? this.mergeAsideParts() : null,
        sawAsideTag: this.sawAsideTag,
      };
    }

    if (this.closeBuf) {
      this.asideBuf += this.closeBuf;
      this.closeBuf = "";
    }
    const merged = this.mergeAsideParts(this.asideBuf);
    this.asideBuf = "";
    return { visible: "", aside: merged, sawAsideTag: true };
  }
}

/** 一次性拆分正文末尾（或整段）`<aside>...</aside>`（复用流式过滤器，确保与流式行为严格一致） */
export function splitTrailingAside(rawText: string): AsideFlushResult {
  const filter = new AsideStreamFilter();
  const v1 = filter.push(rawText);
  const tail = filter.flush();
  return {
    visible: v1 + tail.visible,
    aside: tail.aside,
    sawAsideTag: tail.sawAsideTag,
  };
}

/** 判断一段刚流出的文本是否仍可能是纯 `<aside>...</aside>` 前缀（供 wake 沉默前瞻缓冲使用；`</aside>` 后一旦出现非空白字符即立即返回 false 放行） */
export function couldBeAsideStartPrefix(rawText: string): boolean {
  let rest = rawText.trimStart().toLowerCase();
  if (!rest) return true;
  while (rest.length > 0) {
    if (ASIDE_OPEN_TAG.startsWith(rest)) return true;
    if (!rest.startsWith(ASIDE_OPEN_TAG)) return false;
    const closeIdx = rest.indexOf(ASIDE_CLOSE_TAG, ASIDE_OPEN_TAG.length);
    if (closeIdx < 0) return true;
    rest = rest.slice(closeIdx + ASIDE_CLOSE_TAG.length).trimStart();
  }
  return true;
}

/** 判断整段文本是否只有 `<aside>...</aside>`（含空标签 `<aside></aside>`）且无任何可见正文 */
export function isPureAsideOutput(rawText: string): boolean {
  const res = splitTrailingAside(rawText);
  return res.sawAsideTag && res.visible.trim().length === 0;
}
