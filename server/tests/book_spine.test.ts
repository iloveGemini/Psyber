import { describe, expect, test } from "bun:test";
import {
  calibrateBookclothColor,
  extractBookSpineStyle,
  parseUncompressedBmp,
} from "../src/extensions/hub/book_spine.ts";
import { BOOK_SPINE_STYLE_VERSION } from "../src/extensions/hub/types.ts";

/** 生成未压缩 24/32-bit BMP（默认 top-down BI_RGB，像素按行回调填充）用于纯内存封面色带测试 */
function buildTestBmp(
  width: number,
  height: number,
  colorAt: (x: number, y: number) => [number, number, number],
  opts?: { bpp?: 24 | 32; topDown?: boolean; compression?: number },
): Uint8Array {
  const bpp = opts?.bpp ?? 24;
  const topDown = opts?.topDown ?? true;
  const compression = opts?.compression ?? 0;
  const bytesPerPixel = bpp / 8;
  const rowStride = Math.ceil((width * bytesPerPixel) / 4) * 4;
  const pixelBytes = rowStride * height;
  const fileSize = 54 + pixelBytes;
  const buf = new Uint8Array(fileSize);
  const view = new DataView(buf.buffer);

  // BITMAPFILEHEADER
  buf[0] = 0x42; // 'B'
  buf[1] = 0x4d; // 'M'
  view.setUint32(2, fileSize, true);
  view.setUint32(10, 54, true);

  // BITMAPINFOHEADER (40 bytes)
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, topDown ? -height : height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, bpp, true);
  view.setUint32(30, compression, true);
  view.setUint32(34, pixelBytes, true);

  for (let y = 0; y < height; y++) {
    const dstRow = topDown ? y : height - 1 - y;
    const rowStart = 54 + dstRow * rowStride;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = colorAt(x, y);
      const off = rowStart + x * bytesPerPixel;
      buf[off] = b;
      buf[off + 1] = g;
      buf[off + 2] = r;
      if (bytesPerPixel === 4) buf[off + 3] = 255;
    }
  }
  return buf;
}

function hexSaturation(hex: string): number {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return 0;
  const d = max - min;
  return l > 0.5 ? d / (2 - max - min) : d / (max + min);
}

function lerp(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t);
}

describe("book_spine v2 left-edge ribbon, clamped split & soft gradient", () => {
  test("上下双色封面（如《局外人》上青绿下暖白）映射为偏底腰封 obi，分界线不卡在书名正中", async () => {
    const bmp = buildTestBmp(30, 48, (_x, y) =>
      y < 24 ? [27, 107, 130] : [244, 243, 238],
    );
    const style = await extractBookSpineStyle(bmp, "image/bmp", "camus-stranger");
    expect(style.version).toBe(BOOK_SPINE_STYLE_VERSION);
    expect(style.source).toBe("cover_sampled");
    expect(style.pattern).toBe("obi");
    expect(style.splitRatio).toBe(0.72);
    expect(style.secondaryColor).toBeDefined();
    expect(hexSaturation(style.primaryColor)).toBeGreaterThanOrEqual(0.32);
    expect(hexSaturation(style.primaryColor)).toBeLessThanOrEqual(0.62);
  });

  test("顶部色带封面（如《无人生还》上深灰下靛蓝）映射为偏顶 split_h，主书名区留出整块纯色", async () => {
    const bmp = buildTestBmp(30, 48, (_x, y) =>
      y < 12 ? [36, 36, 44] : [36, 98, 148],
    );
    const style = await extractBookSpineStyle(bmp, "image/bmp", "and-then-there-were-none");
    expect(style.pattern).toBe("split_h");
    expect(style.splitRatio).toBe(0.24);
    expect(style.secondaryColor).toBeDefined();
  });

  test("无硬分界的混色插画封面（如《悉达多》《阿勒泰的角落》）提取上中下三色做柔和纵向渐变", async () => {
    const bmp = buildTestBmp(30, 48, (_x, y) => {
      const t = y / 47;
      if (t <= 0.5) {
        const k = t * 2;
        return [lerp(185, 132, k), lerp(206, 178, k), lerp(196, 126, k)];
      }
      const k = (t - 0.5) * 2;
      return [lerp(132, 46, k), lerp(178, 112, k), lerp(126, 52, k)];
    });
    const style = await extractBookSpineStyle(bmp, "image/bmp", "altay-corner");
    expect(style.pattern).toBe("gradient");
    expect(style.primaryColor).toMatch(/^#[0-9A-F]{6}$/);
    expect(style.secondaryColor).toMatch(/^#[0-9A-F]{6}$/);
    expect(style.tertiaryColor).toMatch(/^#[0-9A-F]{6}$/);
  });

  test("仅采样封面最左侧约一成折痕区，忽略封面中部杂乱文字与色块", async () => {
    const bmp = buildTestBmp(30, 48, (x, _y) =>
      x < 5 ? [34, 68, 108] : [255, 220, 20],
    );
    const style = await extractBookSpineStyle(bmp, "image/bmp", "left-edge-only");
    expect(["framed", "linen"]).toContain(style.pattern);
    // 应保持左侧深靛蓝（B 通道明显大于 R 通道），而非中部亮黄
    const r = parseInt(style.primaryColor.slice(1, 3), 16);
    const b = parseInt(style.primaryColor.slice(5, 7), 16);
    expect(b).toBeGreaterThan(r + 25);
  });

  test("高饱和单色封面（如《克拉拉与太阳》珊瑚红）保留鲜活书布饱和度而不洗灰", async () => {
    const bmp = buildTestBmp(30, 48, () => [236, 72, 48]);
    const style = await extractBookSpineStyle(bmp, "image/bmp", "klara-and-the-sun");
    expect(["framed", "linen"]).toContain(style.pattern);
    expect(style.secondaryColor).toBeUndefined();
    const sat = hexSaturation(style.primaryColor);
    expect(sat).toBeGreaterThanOrEqual(0.38);
    expect(sat).toBeLessThanOrEqual(0.62);

    // 校验校准函数对极鲜艳暖黄与正红同样保持温润高辨识度而非灰褐
    const yellowSat = hexSaturation(calibrateBookclothColor({ r: 245, g: 196, b: 28 }));
    expect(yellowSat).toBeGreaterThanOrEqual(0.38);
    expect(yellowSat).toBeLessThanOrEqual(0.60);
  });

  test("腰封左下角压着作者小像（如《平凡的世界》）仍识别为 obi 并保留干净暖白底与红腰封", async () => {
    const bmp = buildTestBmp(30, 48, (x, y) => {
      if (y < 32) return [242, 236, 235]; // 暖白纸面
      if (x < 6) return [210, 210, 210]; // 左下角黑白作者像干扰左侧采样
      return [196, 42, 42]; // 跨幅深红腰封
    });
    const style = await extractBookSpineStyle(bmp, "image/bmp", "ordinary-world");
    expect(style.pattern).toBe("obi");
    expect(style.splitRatio).toBe(0.72);
    expect(style.secondaryColor).toBeDefined();
    const topR = parseInt(style.primaryColor.slice(1, 3), 16);
    const botR = parseInt(style.secondaryColor!.slice(1, 3), 16);
    const botB = parseInt(style.secondaryColor!.slice(5, 7), 16);
    expect(topR).toBeGreaterThan(215);
    expect(botR).toBeGreaterThan(botB + 50);
  });

  test("左边缘笔触杂糅的混色插画（如《悉达多》）走 gradient 而非硬分区", async () => {
    const bmp = buildTestBmp(30, 48, (x, y) => {
      // 横向笔触起伏（模拟油画/水彩混色插画，而非平整的横幅色带）
      if (x >= 12 && x <= 20) return [32, 168, 210];
      if (y < 8) return [24, 48, 96]; // 左上深蓝笔触
      if (y < 16) return [190, 92, 148]; // 中上紫红笔触
      if (y < 28) return [126, 152, 204]; // 中段浅蓝紫
      if (y < 38) return [188, 204, 214]; // 中下浅青白
      return [54, 128, 186]; // 底部湖蓝
    });
    const style = await extractBookSpineStyle(bmp, "image/bmp", "siddhartha");
    expect(style.pattern).toBe("gradient");
    expect(style.tertiaryColor).toBeDefined();
  });

  test("纯色顶栏叠加渐变插画主体（如《无人生还》）识别为 split_h + tertiaryColor 分区加渐变", async () => {
    const bmp = buildTestBmp(30, 48, (_x, y) => {
      if (y < 8) return [36, 36, 42]; // 顶部平整深灰丛书横幅
      const t = (y - 8) / 39;
      return [lerp(66, 26, t), lerp(52, 132, t), lerp(128, 214, t)]; // 下部深紫蓝到亮海蓝渐变
    });
    const style = await extractBookSpineStyle(bmp, "image/bmp", "and-then-there-were-none-grad");
    expect(style.pattern).toBe("split_h");
    expect(style.splitRatio).toBe(0.24);
    expect(style.secondaryColor).toMatch(/^#[0-9A-F]{6}$/);
    expect(style.tertiaryColor).toMatch(/^#[0-9A-F]{6}$/);
    expect(style.tertiaryColor).not.toBe(style.secondaryColor);
  });

  test("空字节或非法封面数据静默回退至 seeded 配方", async () => {
    const style = await extractBookSpineStyle(new Uint8Array([1, 2, 3]), "image/jpeg", "fallback-book");
    expect(style.version).toBe(BOOK_SPINE_STYLE_VERSION);
    expect(style.source).toBe("seeded");
    expect(style.primaryColor).toMatch(/^#[0-9A-F]{6}$/);
  });

  test("parseUncompressedBmp 正确解析 32-bit 与 bottom-up BMP，并拒绝 BI_BITFIELDS", () => {
    const bmp32BottomUp = buildTestBmp(
      2,
      2,
      (x, y) => (y === 0 ? [10 + x, 20, 30] : [200 + x, 150, 100]),
      { bpp: 32, topDown: false, compression: 0 },
    );
    const grid = parseUncompressedBmp(bmp32BottomUp);
    expect(grid).not.toBeNull();
    expect(grid!.width).toBe(2);
    expect(grid!.height).toBe(2);
    // 行 0（顶部）与行 1（底部）应保持正确顺序和 RGB 通道
    expect(Array.from(grid!.rgb.slice(0, 6))).toEqual([10, 20, 30, 11, 20, 30]);
    expect(Array.from(grid!.rgb.slice(6, 12))).toEqual([200, 150, 100, 201, 150, 100]);

    const bitfieldsBmp = buildTestBmp(4, 4, () => [120, 80, 40], { bpp: 32, compression: 3 });
    expect(parseUncompressedBmp(bitfieldsBmp)).toBeNull();

    // pixelOffset 指向 header 内部（< 14 + dibSize）应被拒绝
    const badOffsetBmp = bmp32BottomUp.slice();
    new DataView(badOffsetBmp.buffer).setUint32(10, 12, true);
    expect(parseUncompressedBmp(badOffsetBmp)).toBeNull();
  });
});
