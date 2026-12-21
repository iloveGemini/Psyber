import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BOOK_SPINE_STYLE_VERSION,
  type HubBookSpinePattern,
  type HubBookSpineStyle,
} from "./types.ts";

interface Rgb {
  r: number;
  g: number;
  b: number;
}

interface DecodedGrid {
  width: number;
  height: number;
  /** Row-major top-to-bottom RGB triplets (length = width * height * 3) */
  rgb: Uint8Array;
}

const SAMPLE_W = 30;
const SAMPLE_H = 48;
const DECODE_TIMEOUT_MS = 6_000;

/** 无封面或解码失败时的书布兜底色板 */
const SEEDED_BOOKCLOTH_PALETTES: ReadonlyArray<{
  pattern: HubBookSpinePattern;
  primary: string;
  secondary?: string;
  tertiary?: string;
  splitRatio?: number;
}> = [
  { pattern: "framed", primary: "#3A6078" }, // 静海靛
  { pattern: "linen", primary: "#9B8A5C" }, // 羊皮金
  { pattern: "obi", primary: "#2E3436", secondary: "#ECE7DC", splitRatio: 0.72 }, // 墨石配宣纸腰封
  { pattern: "framed", primary: "#9E4B3E" }, // 暖陶红
  { pattern: "linen", primary: "#436350" }, // 苔青布
  { pattern: "gradient", primary: "#3E5670", secondary: "#5B788E", tertiary: "#415468" }, // 暮蓝渐变
  { pattern: "framed", primary: "#6D5A4B" }, // 核桃褐
  { pattern: "obi", primary: "#ECE7DC", secondary: "#4E6856", splitRatio: 0.72 }, // 宣纸配苔青腰封
];

function hashSeed(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function buildSeededBookSpineStyle(seed: string): HubBookSpineStyle {
  const h = hashSeed(seed || "psyber-book");
  const preset = SEEDED_BOOKCLOTH_PALETTES[h % SEEDED_BOOKCLOTH_PALETTES.length]!;
  return {
    version: BOOK_SPINE_STYLE_VERSION,
    pattern: preset.pattern,
    primaryColor: preset.primary,
    ...(preset.secondary ? { secondaryColor: preset.secondary } : {}),
    ...(preset.tertiary ? { tertiaryColor: preset.tertiary } : {}),
    ...(preset.splitRatio !== undefined ? { splitRatio: preset.splitRatio } : {}),
    source: "seeded",
  };
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function rgbToHex(c: Rgb): string {
  const r = clamp(Math.round(c.r), 0, 255).toString(16).padStart(2, "0");
  const g = clamp(Math.round(c.g), 0, 255).toString(16).padStart(2, "0");
  const b = clamp(Math.round(c.b), 0, 255).toString(16).padStart(2, "0");
  return `#${r}${g}${b}`.toUpperCase();
}

function rgbToHsl(c: Rgb): { h: number; s: number; l: number } {
  const r = clamp(c.r, 0, 255) / 255;
  const g = clamp(c.g, 0, 255) / 255;
  const b = clamp(c.b, 0, 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return { h: (h / 6) * 360, s, l };
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  const hue = (((h % 360) + 360) % 360) / 360;
  if (s <= 0) {
    const v = Math.round(clamp(l, 0, 1) * 255);
    return { r: v, g: v, b: v };
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (tRaw: number): number => {
    let t = tRaw;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return {
    r: Math.round(clamp(hue2rgb(hue + 1 / 3), 0, 1) * 255),
    g: Math.round(clamp(hue2rgb(hue), 0, 1) * 255),
    b: Math.round(clamp(hue2rgb(hue - 1 / 3), 0, 1) * 255),
  };
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  const k = clamp(t, 0, 1);
  return {
    r: a.r + (b.r - a.r) * k,
    g: a.g + (b.g - a.g) * k,
    b: a.b + (b.b - a.b) * k,
  };
}

/** 感知加权 RGB 欧氏距离（redmean），范围约 0..765 */
function colorDist(a: Rgb, b: Rgb): number {
  const rMean = (a.r + b.r) / 2;
  const dr = a.r - b.r;
  const dg = a.g - b.g;
  const db = a.b - b.b;
  return Math.sqrt(
    (2 + rMean / 256) * dr * dr +
      4 * dg * dg +
      (2 + (255 - rMean) / 256) * db * db,
  );
}

function medianRgb(samples: readonly Rgb[]): Rgb {
  if (samples.length === 0) return { r: 120, g: 118, b: 112 };
  const rs = samples.map((s) => s.r).sort((a, b) => a - b);
  const gs = samples.map((s) => s.g).sort((a, b) => a - b);
  const bs = samples.map((s) => s.b).sort((a, b) => a - b);
  const mid = Math.floor(samples.length / 2);
  return { r: rs[mid]!, g: gs[mid]!, b: bs[mid]! };
}

function avgRgb(samples: readonly Rgb[]): Rgb {
  if (samples.length === 0) return { r: 120, g: 118, b: 112 };
  let r = 0;
  let g = 0;
  let b = 0;
  for (const s of samples) {
    r += s.r;
    g += s.g;
    b += s.b;
  }
  const n = samples.length;
  return { r: r / n, g: g / n, b: b / n };
}

/**
 * 藏书布面色彩校准（v2：保留原封面鲜活辨识度，同时去荧光刺眼感）：
 * - 不再把珊瑚红、暖明黄、朱砂红洗成灰褐色，保留 ~0.48–0.58 的温润书布饱和度；
 * - 极轻度（4%）向宣纸/炭墨纸基统一色温，兼顾真书还原与静室协调。
 */
export function calibrateBookclothColor(raw: Rgb): string {
  const hsl = rgbToHsl(raw);
  let s: number;
  let l: number;

  if (hsl.l >= 0.80) {
    // 暖白/宣纸底色：保持清爽纸面，不发灰
    s = Math.min(0.18, hsl.s * 0.48);
    l = clamp(hsl.l, 0.82, 0.93);
  } else if (hsl.l >= 0.60) {
    // 浅暖黄/浅天青/柔粉（如《外婆的道歉信》《一个叫欧维的男人》）：保住色相与明快感
    s = Math.min(0.52, hsl.s * 0.72);
    l = clamp(hsl.l, 0.58, 0.78);
  } else if (hsl.l >= 0.34) {
    // 鲜明中明度封面（如《克拉拉与太阳》珊瑚红、《人间失格》朱红、《阿勒泰》草绿）
    s = Math.min(0.58, hsl.s * 0.76);
    l = clamp(hsl.l, 0.36, 0.56);
  } else {
    // 深色精装布面（如《我与地坛》深靛、《一只特立独行的猪》墨黑）
    s = Math.min(0.50, hsl.s * 0.72);
    l = clamp(hsl.l, 0.19, 0.36);
  }

  const toned = hslToRgb(hsl.h, s, l);
  const paperBase: Rgb = l >= 0.58 ? { r: 242, g: 238, b: 229 } : { r: 36, g: 34, b: 32 };
  const unified = mixRgb(toned, paperBase, 0.04);
  return rgbToHex(unified);
}


/**
 * 零依赖解析未压缩 24-bit / 32-bit BMP（供 sips/magick 缩放输出及纯内存单测使用）。
 */
export function parseUncompressedBmp(bytes: Uint8Array): DecodedGrid | null {
  if (bytes.byteLength < 54) return null;
  if (bytes[0] !== 0x42 || bytes[1] !== 0x4d) return null; // 'BM'
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pixelOffset = view.getUint32(10, true);
  const dibSize = view.getUint32(14, true);
  if (dibSize < 40 || pixelOffset < 14 + dibSize || pixelOffset >= bytes.byteLength) return null;

  const width = view.getInt32(18, true);
  const rawHeight = view.getInt32(22, true);
  const topDown = rawHeight < 0;
  const height = Math.abs(rawHeight);
  const bpp = view.getUint16(28, true);
  const compression = view.getUint32(30, true);

  if (width <= 0 || height <= 0 || width > 2048 || height > 2048) return null;
  if (bpp !== 24 && bpp !== 32) return null;
  // 仅接受未压缩 BI_RGB（BGR/BGRA 固定字节序），避免未解析 BI_BITFIELDS 掩码导致通道错位
  if (compression !== 0) return null;

  const bytesPerPixel = bpp / 8;
  const rowStride = Math.ceil((width * bytesPerPixel) / 4) * 4;
  if (pixelOffset + rowStride * height > bytes.byteLength) return null;

  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    const srcRow = topDown ? y : height - 1 - y;
    const rowStart = pixelOffset + srcRow * rowStride;
    for (let x = 0; x < width; x++) {
      const srcIdx = rowStart + x * bytesPerPixel;
      const dstIdx = (y * width + x) * 3;
      rgb[dstIdx] = bytes[srcIdx + 2]!;
      rgb[dstIdx + 1] = bytes[srcIdx + 1]!;
      rgb[dstIdx + 2] = bytes[srcIdx]!;
    }
  }
  return { width, height, rgb };
}

async function runCommand(cmd: string[], timeoutMs = DECODE_TIMEOUT_MS): Promise<boolean> {
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    const race = await Promise.race([proc.exited, timedOut]);
    if (race === "timeout") {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      return false;
    }
    return race === 0;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function decodeImageToGrid(bytes: Uint8Array, mimeType: string): Promise<DecodedGrid | null> {
  if (bytes.byteLength >= 54 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const direct = parseUncompressedBmp(bytes);
    if (direct) return direct;
  }

  const tmpId = `psyber-spine-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
  const tmpDir = os.tmpdir();
  const ext =
    (mimeType || "image/jpeg").split(";")[0]?.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "img";
  const inPath = path.join(tmpDir, `${tmpId}-in.${ext}`);
  const outPath = path.join(tmpDir, `${tmpId}-out.bmp`);

  try {
    await fs.writeFile(inPath, bytes);
    let ok = false;
    if (process.platform === "darwin") {
      ok = await runCommand([
        "/usr/bin/sips",
        "-s",
        "format",
        "bmp",
        "-z",
        String(SAMPLE_H),
        String(SAMPLE_W),
        inPath,
        "--out",
        outPath,
      ]);
    } else {
      const imArgs = [
        inPath,
        "-auto-orient",
        "-resize",
        `${SAMPLE_W}x${SAMPLE_H}!`,
        `bmp3:${outPath}`,
      ];
      ok = await runCommand(["magick", ...imArgs]);
      if (!ok) {
        ok = await runCommand(["convert", ...imArgs]);
      }
    }
    if (!ok) return null;
    const bmpBytes = new Uint8Array(await fs.readFile(outPath));
    return parseUncompressedBmp(bmpBytes);
  } catch {
    return null;
  } finally {
    await fs.rm(inPath, { force: true }).catch(() => {});
    await fs.rm(outPath, { force: true }).catch(() => {});
  }
}

interface SplitCandidate {
  k: number;
  score: number;
  upper: Rgb;
  lower: Rgb;
  sep: number;
  intra: number;
  intraUp: number;
  intraLo: number;
  jump: number;
}

function findBestSplit(rawSlices: readonly Rgb[]): SplitCandidate {
  let best: SplitCandidate = {
    k: -1,
    score: -Infinity,
    upper: rawSlices[0]!,
    lower: rawSlices[rawSlices.length - 1]!,
    sep: 0,
    intra: 0,
    intraUp: 0,
    intraLo: 0,
    jump: 0,
  };
  for (let k = 2; k <= rawSlices.length - 2; k++) {
    const upRaw = rawSlices.slice(0, k);
    const loRaw = rawSlices.slice(k);
    const upMed = medianRgb(upRaw);
    const loMed = medianRgb(loRaw);
    const sep = colorDist(upMed, loMed);
    const intraUp = upRaw.reduce((sum, c) => sum + colorDist(c, upMed), 0) / upRaw.length;
    const intraLo = loRaw.reduce((sum, c) => sum + colorDist(c, loMed), 0) / loRaw.length;
    const intra = intraUp + intraLo;
    const jump = colorDist(rawSlices[k - 1]!, rawSlices[k]!);
    const score = sep + jump * 0.35 - 0.9 * intra;
    if (score > best.score) {
      best = { k, score, upper: upMed, lower: loMed, sep, intra, intraUp, intraLo, jump };
    }
  }
  return best;
}

/**
 * 从封面最左侧 ~10% 折痕窄条提取纯色带（先做纵向柔化去噪再抽色），
 * 并结合整行横向中位色校验真实腰封，精准区分「硬分区」与「混色插画渐变」：
 * 1. 明显硬拼色/腰封 → 映射为两段纯色，且分界线避开主书名正中（偏底 0.72 腰封 或 偏顶 0.24 顶带）；
 * 2. 无硬分界或左侧笔触杂糅的混色/插画封面（如《悉达多》《阿勒泰的角落》）→ 抽上/中/下三主色做柔和纵向渐变；
 * 3. 单主色封面 → 精装双框 / 素雅棉麻。
 */
export function analyzeCoverGridToSpineStyle(
  grid: DecodedGrid,
  fallbackSeed: string,
): HubBookSpineStyle {
  const { width, height, rgb } = grid;
  const numSlices = 12;

  // 只采样最左侧 ~10% 宽度（避开 1px 扫边黑/白线，紧贴物理书脊折痕、远离中部封面大字）
  const xStart = width >= 12 ? 1 : 0;
  const xEnd = Math.max(xStart + 1, Math.min(width, xStart + Math.max(2, Math.round(width * 0.1))));
  const fullXEnd = width >= 12 ? width - 1 : width;

  const leftRaw: Rgb[] = [];
  const fullRaw: Rgb[] = [];
  const rowHorizVar: number[] = [];
  for (let i = 0; i < numSlices; i++) {
    const yStart = Math.floor((i * height) / numSlices);
    const yEnd = Math.max(yStart + 1, Math.floor(((i + 1) * height) / numSlices));
    const leftPixels: Rgb[] = [];
    const fullPixels: Rgb[] = [];
    for (let y = yStart; y < yEnd && y < height; y++) {
      for (let x = xStart; x < xEnd; x++) {
        const idx = (y * width + x) * 3;
        leftPixels.push({ r: rgb[idx]!, g: rgb[idx + 1]!, b: rgb[idx + 2]! });
      }
      for (let x = xStart; x < fullXEnd; x++) {
        const idx = (y * width + x) * 3;
        fullPixels.push({ r: rgb[idx]!, g: rgb[idx + 1]!, b: rgb[idx + 2]! });
      }
    }
    const fm = medianRgb(fullPixels);
    leftRaw.push(medianRgb(leftPixels));
    fullRaw.push(fm);
    const hv = fullPixels.reduce((sum, p) => sum + colorDist(p, fm), 0) / Math.max(1, fullPixels.length);
    rowHorizVar.push(hv);
  }

  // 先把左侧窄条做一道轻微纵向柔化（1-2-1 核），把偶发装饰线条/小字糊成纯粹色带
  const slices: Rgb[] = leftRaw.map((cur, i) => {
    const prev = leftRaw[Math.max(0, i - 1)]!;
    const next = leftRaw[Math.min(numSlices - 1, i + 1)]!;
    return {
      r: (prev.r + cur.r * 2 + next.r) / 4,
      g: (prev.g + cur.g * 2 + next.g) / 4,
      b: (prev.b + cur.b * 2 + next.b) / 4,
    };
  });

  /** 检测主色带区间内部是否存在明显柔和渐变，若有则返回起止双色 */
  const extractBodyGradient = (zone: readonly Rgb[]): { start: string; end: string } | null => {
    if (zone.length < 4) return null;
    const mid = Math.floor(zone.length / 2);
    const startRgb = avgRgb(zone.slice(0, mid));
    const endRgb = avgRgb(zone.slice(mid));
    if (colorDist(startRgb, endRgb) >= 48) {
      return {
        start: calibrateBookclothColor(startRgb),
        end: calibrateBookclothColor(endRgb),
      };
    }
    return null;
  };

  // 1a. 检测明显硬分界（腰封 / 上下拼色）：
  // - leftCrisp：左侧折痕区两段各自纯净（intra <= 115）且跳变明确（排除《悉达多》《阿勒泰》等笔触插画）
  // - fullCrisp：当腰封左下角恰好压着作者小像/角标（如《平凡的世界》）导致左边缘局部发花时，
  //              用全宽行中位色识别跨幅硬腰封，并优先取纯净一侧的原色
  const lb = findBestSplit(leftRaw);
  const fb = findBestSplit(fullRaw);

  const leftCrisp =
    lb.k >= 2 &&
    lb.sep >= 120 &&
    lb.jump >= 95 &&
    lb.intra <= 115 &&
    lb.sep > 2.15 * (lb.intra + 12);

  const fullCrisp =
    fb.k >= 2 &&
    fb.sep >= 240 &&
    fb.jump >= 240 &&
    fb.sep > 3.0 * (fb.intra + 12);

  if (leftCrisp || fullCrisp) {
    const chosen = leftCrisp ? lb : fb;
    let upperRgb = chosen.upper;
    let lowerRgb = chosen.lower;
    if (!leftCrisp) {
      const leftUp = leftRaw.slice(0, chosen.k);
      const leftLo = leftRaw.slice(chosen.k);
      const leftUpMed = medianRgb(leftUp);
      const leftLoMed = medianRgb(leftLo);
      const leftUpIntra = leftUp.reduce((s, c) => s + colorDist(c, leftUpMed), 0) / leftUp.length;
      const leftLoIntra = leftLo.reduce((s, c) => s + colorDist(c, leftLoMed), 0) / leftLo.length;
      if (leftUpIntra <= 45 && colorDist(leftUpMed, chosen.upper) <= 120) upperRgb = leftUpMed;
      if (leftLoIntra <= 45 && colorDist(leftLoMed, chosen.lower) <= 120) lowerRgb = leftLoMed;
    }

    const primaryColor = calibrateBookclothColor(upperRgb);
    const secondaryColor = calibrateBookclothColor(lowerRgb);
    const rawRatio = chosen.k / numSlices;

    if (rawRatio <= 0.34) {
      const bodyGrad = extractBodyGradient(slices.slice(chosen.k));
      return {
        version: BOOK_SPINE_STYLE_VERSION,
        pattern: "split_h",
        primaryColor,
        secondaryColor: bodyGrad ? bodyGrad.start : secondaryColor,
        ...(bodyGrad ? { tertiaryColor: bodyGrad.end } : {}),
        splitRatio: 0.24,
        source: "cover_sampled",
      };
    }
    const bodyGrad = extractBodyGradient(slices.slice(0, chosen.k));
    return {
      version: BOOK_SPINE_STYLE_VERSION,
      pattern: "obi",
      primaryColor: bodyGrad ? bodyGrad.start : primaryColor,
      secondaryColor,
      ...(bodyGrad ? { tertiaryColor: bodyGrad.end } : {}),
      splitRatio: 0.72,
      source: "cover_sampled",
    };
  }

  // 1b. 兼容「纯色顶栏 / 底部纯色腰封 + 渐变插画主体」（如《无人生还》上深灰丛书头 + 下深蓝渐变）：
  // 顶/底窄带需同时满足纵向纯净（capIntra <= 28）、横向平整（capHv <= 65）且边界跳变明确
  let bestCapK = -1;
  let bestCapScore = -Infinity;
  let bestCapRgb: Rgb = fullRaw[0]!;
  for (const k of [2, 3]) {
    const cap = fullRaw.slice(0, k);
    const body = fullRaw.slice(k);
    const capMed = medianRgb(cap);
    const bodyMed = medianRgb(body);
    const capIntra = cap.reduce((s, c) => s + colorDist(c, capMed), 0) / cap.length;
    const capHv = rowHorizVar.slice(0, k).reduce((a, b) => a + b, 0) / k;
    const sep = colorDist(capMed, bodyMed);
    const jump = colorDist(fullRaw[k - 1]!, fullRaw[k]!);
    if (capIntra <= 28 && capHv <= 65 && sep >= 150 && jump >= 100) {
      const score = sep + jump * 0.4 - capIntra - capHv;
      if (score > bestCapScore) {
        bestCapScore = score;
        bestCapK = k;
        bestCapRgb = capMed;
      }
    }
  }
  if (bestCapK > 0) {
    const bodySlices = slices.slice(bestCapK);
    const capHex = calibrateBookclothColor(bestCapRgb);
    const bodyGrad = extractBodyGradient(bodySlices);
    const bodyHex = bodyGrad ? bodyGrad.start : calibrateBookclothColor(medianRgb(bodySlices));
    if (bodyGrad || (capHex !== bodyHex && colorDist(bestCapRgb, medianRgb(bodySlices)) >= 100)) {
      return {
        version: BOOK_SPINE_STYLE_VERSION,
        pattern: "split_h",
        primaryColor: capHex,
        secondaryColor: bodyHex,
        ...(bodyGrad ? { tertiaryColor: bodyGrad.end } : {}),
        splitRatio: 0.24,
        source: "cover_sampled",
      };
    }
  }

  let bestObiK = -1;
  let bestObiScore = -Infinity;
  let bestObiRgb: Rgb = fullRaw[numSlices - 1]!;
  for (const k of [9, 10]) {
    const body = fullRaw.slice(0, k);
    const obi = fullRaw.slice(k);
    const bodyMed = medianRgb(body);
    const obiMed = medianRgb(obi);
    const obiIntra = obi.reduce((s, c) => s + colorDist(c, obiMed), 0) / obi.length;
    const obiHv = rowHorizVar.slice(k).reduce((a, b) => a + b, 0) / obi.length;
    const sep = colorDist(bodyMed, obiMed);
    const jump = colorDist(fullRaw[k - 1]!, fullRaw[k]!);
    if (obiIntra <= 28 && obiHv <= 65 && sep >= 150 && jump >= 100) {
      const score = sep + jump * 0.4 - obiIntra - obiHv;
      if (score > bestObiScore) {
        bestObiScore = score;
        bestObiK = k;
        bestObiRgb = obiMed;
      }
    }
  }
  if (bestObiK > 0) {
    const bodySlices = slices.slice(0, bestObiK);
    const obiHex = calibrateBookclothColor(bestObiRgb);
    const bodyGrad = extractBodyGradient(bodySlices);
    const bodyHex = bodyGrad ? bodyGrad.start : calibrateBookclothColor(medianRgb(bodySlices));
    if (bodyGrad || (obiHex !== bodyHex && colorDist(bestObiRgb, medianRgb(bodySlices)) >= 100)) {
      return {
        version: BOOK_SPINE_STYLE_VERSION,
        pattern: "obi",
        primaryColor: bodyHex,
        secondaryColor: obiHex,
        ...(bodyGrad ? { tertiaryColor: bodyGrad.end } : {}),
        splitRatio: 0.72,
        source: "cover_sampled",
      };
    }
  }

  // 2. 检测柔美混色/插画过渡（如《悉达多》《阿勒泰的角落》）：抽上/中/下三个主色做柔和纵向渐变
  const topZone = avgRgb(slices.slice(0, 4));
  const midZone = avgRgb(slices.slice(4, 8));
  const botZone = avgRgb(slices.slice(8, 12));
  const maxZoneDiff = Math.max(
    colorDist(topZone, midZone),
    colorDist(midZone, botZone),
    colorDist(topZone, botZone),
  );

  if (maxZoneDiff >= 52) {
    return {
      version: BOOK_SPINE_STYLE_VERSION,
      pattern: "gradient",
      primaryColor: calibrateBookclothColor(topZone),
      secondaryColor: calibrateBookclothColor(midZone),
      tertiaryColor: calibrateBookclothColor(botZone),
      source: "cover_sampled",
    };
  }

  // 3. 纯净单主色封面：按书本种子在「精装双框」与「素雅棉麻」间自然分配
  const overall = medianRgb(slices.slice(1, 11));
  const primaryColor = calibrateBookclothColor(overall);
  const pattern: HubBookSpinePattern = hashSeed(fallbackSeed) % 2 === 0 ? "framed" : "linen";
  return {
    version: BOOK_SPINE_STYLE_VERSION,
    pattern,
    primaryColor,
    source: "cover_sampled",
  };
}

/**
 * 从封面图片字节提取并校准书脊视觉配方（导入 / 换封面 / 旧书懒回填共用）。
 */
export async function extractBookSpineStyle(
  bytes: Uint8Array | null | undefined,
  mimeType: string,
  fallbackSeed: string,
): Promise<HubBookSpineStyle> {
  if (!bytes || bytes.byteLength < 16) {
    return buildSeededBookSpineStyle(fallbackSeed);
  }
  const grid = await decodeImageToGrid(bytes, mimeType);
  if (!grid) {
    return buildSeededBookSpineStyle(fallbackSeed);
  }
  return analyzeCoverGridToSpineStyle(grid, fallbackSeed);
}
