import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { mergeToolResultFoldingConfig, saveConfig } from "../src/core/config.ts";
import { MediaStore } from "../src/core/media.ts";
import { DirectEngine } from "../src/engine/direct.ts";
import {
  foldHistoricalToolResult,
  resolveEffectiveToolCall,
} from "../src/engine/tool_result_folding.ts";
import { ToolRegistry, registerCoreTier1Tools } from "../src/tools/registry.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

let ctx: TestContext | null = null;

afterEach(async () => {
  if (ctx) {
    await ctx.cleanup();
    ctx = null;
  }
});

describe("tool_result_folding 单元测试", () => {
  test("resolveEffectiveToolCall 正确解包 tool_call / call_tool 并支持 fallbackCall 兜底", () => {
    const direct = resolveEffectiveToolCall("tool_call", {
      name: "hub.book_read_chapter",
      arguments: { item_id: "book-1", chapter: 8 },
    });
    expect(direct.toolName).toBe("hub.book_read_chapter");
    expect(direct.args).toEqual({ item_id: "book-1", chapter: 8 });

    const fromFallback = resolveEffectiveToolCall("call_tool", undefined, {
      name: "tool_call",
      arguments: {
        name: "web_fetch",
        arguments: { url: "https://example.com/post" },
      },
    });
    expect(fromFallback.toolName).toBe("web_fetch");
    const fromEmptyRawName = resolveEffectiveToolCall("", undefined, {
      name: "web_fetch",
      arguments: { url: "https://example.com/legacy" },
    });
    expect(fromEmptyRawName.toolName).toBe("web_fetch");
    expect(fromEmptyRawName.args).toEqual({ url: "https://example.com/legacy" });
  });

  test("hub.book_read_chapter：不足 2000 字也会跨轮折叠，并保留标题/ID/完章提示与末尾本章批注", () => {
    const rawChapter = [
      "《测试小说》第 17/32 章：第六节（展示 P0–P17 / 共 18 段）",
      "关联笔记：threads/books/test-novel.md",
      "",
      "[P0] 六",
      ...Array.from({ length: 16 }, (_, i) => `[P${i + 1}] 这是第 ${i + 1} 段合成测试正文内容，用于验证跨轮折叠不会遗漏不到两千字的章节。`),
      "",
      "（本章已读完，下一章是第 18 章）",
      "",
      "本章批注：",
      "- [note-01] 对方 @第 17 章 · 第 5 段：「合成测试正文」— 这一段节奏很妙",
      "- [note-02] 自己 @第 17 章 · 第 9 段：回头再细聊这个伏笔",
    ].join("\n");

    expect(rawChapter.length).toBeLessThan(2000);
    expect(rawChapter.length).toBeGreaterThan(500);

    const folded = foldHistoricalToolResult({
      rawToolName: "tool_call",
      rawArgs: {
        name: "hub.book_read_chapter",
        arguments: { item_id: "01TESTBOOK0001", chapter: 17 },
      },
      content: rawChapter,
      isError: false,
    });

    expect(folded).toContain("[已折叠历史工具返回 · hub.book_read_chapter");
    expect(folded).toContain("《测试小说》第 17/32 章：第六节（展示 P0–P17 / 共 18 段）");
    expect(folded).toContain("item_id=01TESTBOOK0001");
    expect(folded).toContain("chapter=17");
    expect(folded).toContain("关联笔记：threads/books/test-novel.md");
    expect(folded).toContain("下一章是第 18 章");
    expect(folded).toContain("本章批注：");
    expect(folded).toContain("这一段节奏很妙");
    expect(folded).not.toContain("[P5] 这是第 5 段合成测试正文内容");
    expect(folded.length).toBeLessThan(rawChapter.length);
  });

  test("music_listen：播客文稿模式折叠并保留标题/页码/时间段/ID，纯音频模式不折叠", () => {
    const transcriptOutput = [
      "播客：测试主播 - 《人工智能与日常生活》（节目《测试播客》）",
      "时长：1:02:15 · 文稿来源：apple_speech（第 2/5 页）",
      "",
      "带时间戳文稿：",
      "[10:05] " + "这是合成播客转写文本。".repeat(80),
      "[18:42] " + "这是第二段合成转写文本。".repeat(80),
      "[23:19] 末尾一段合成转写内容。",
      "",
      "提示：还有后续内容，可传 page=3 继续阅读。",
    ].join("\n");

    const foldedTranscript = foldHistoricalToolResult({
      rawToolName: "tool_call",
      rawArgs: {
        name: "music_listen",
        arguments: { id: "netease_dj:998877", mode: "transcript", page: 2 },
      },
      content: transcriptOutput,
      isError: false,
    });

    expect(foldedTranscript).toContain("[已折叠历史工具返回 · music_listen(transcript)");
    expect(foldedTranscript).toContain("《人工智能与日常生活》");
    expect(foldedTranscript).toContain("第 2/5 页");
    expect(foldedTranscript).toContain("[10:05]–[23:19]");
    expect(foldedTranscript).toContain("id=netease_dj:998877");
    expect(foldedTranscript).toContain("page=2");
    expect(foldedTranscript).not.toContain("这是合成播客转写文本。这是合成播客转写文本。");

    const audioOutput = [
      "曲目：Test Artist - 《Morning Piano》（专辑《Quiet Tape》）",
      "音频状态：完整歌曲（约 5:12）",
      "[音频引用: media:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef]（已留存媒体仓，后续可用 view_media 重听；未改动唱片角播放状态）",
      "原声已附在本轮工具返回中供亲耳聆听（下一轮自动回收以省上下文）。",
    ].join("\n");

    const keptAudio = foldHistoricalToolResult({
      rawToolName: "tool_call",
      rawArgs: {
        name: "music_listen",
        arguments: { id: "netease:12345", mode: "audio" },
      },
      content: audioOutput,
      isError: false,
    });
    expect(keptAudio).toBe(audioOutput);
  });

  test("web_fetch 与独立浏览器 MCP（huashu-chrome）跨轮折叠并留存标题与 URL", () => {
    const webRaw = [
      "标题：合成技术观察周刊 #42",
      "来源：https://example.org/articles/weekly-42",
      "",
      "这是一段公开网页的合成测试正文内容。".repeat(60),
    ].join("\n");

    const foldedWeb = foldHistoricalToolResult({
      rawToolName: "tool_call",
      rawArgs: {
        name: "web_fetch",
        arguments: { url: "https://example.org/articles/weekly-42" },
      },
      content: webRaw,
      isError: false,
    });
    expect(foldedWeb).toContain("[已折叠历史工具返回 · web_fetch");
    expect(foldedWeb).toContain("标题：合成技术观察周刊 #42");
    expect(foldedWeb).toContain("来源：https://example.org/articles/weekly-42");
    expect(foldedWeb).not.toContain("这是一段公开网页的合成测试正文内容。这是一段公开网页");

    const browserRaw = [
      "Page Title: 社区短评广场",
      "URL: https://example.net/feed/1024",
      "Snapshot:",
      "button [1] 展开评论\n".repeat(80),
    ].join("\n");

    const foldedBrowser = foldHistoricalToolResult({
      rawToolName: "tool_call",
      rawArgs: {
        name: "mcp.huashu-chrome.snapshot",
        arguments: { tab: "main" },
      },
      content: browserRaw,
      isError: false,
    });
    expect(foldedBrowser).toContain("[已折叠历史工具返回 · mcp.huashu-chrome.snapshot");
    expect(foldedBrowser).toContain("标题：社区短评广场");
    expect(foldedBrowser).toContain("URL：https://example.net/feed/1024");
    expect(foldedBrowser).not.toContain("button [1] 展开评论\nbutton [1]");
  });

  test("tool_search 与 memory_schema 跨轮折叠：前者保留检索词与命中工具名，后者保留子目录速览", () => {
    const searchRaw = [
      '- hub.get (auto): 查看架子上某部作品的客观资料与批注。',
      '  params: {"required":["item_id"],"properties":{"item_id":{"type":"string","desc":"作品 ID"}}}'.repeat(4),
      '- hub.list (auto): 查看双方共享的架子列表。',
      '  params: {"properties":{"kind":{"type":"string","enum":["all","screen","music","book"]}}}'.repeat(4),
      '- hub.book_read_chapter (auto): 读取架子上某本电子书的指定章节正文。',
      '  params: {"required":["item_id","chapter"],"properties":{"item_id":{"type":"string"}}}'.repeat(4),
    ].join("\n");

    const foldedSearch = foldHistoricalToolResult({
      rawToolName: "tool_search",
      rawArgs: { query: "hub" },
      content: searchRaw,
      isError: false,
    });
    expect(foldedSearch).toContain("[已折叠历史工具返回 · tool_search");
    expect(foldedSearch).toContain("检索词：hub");
    expect(foldedSearch).toContain("hub.get, hub.list, hub.book_read_chapter");
    expect(foldedSearch).not.toContain('"properties"');

    const schemaRaw = [
      "# 记忆整理与写卡规范",
      "写卡规范正文段落。".repeat(90),
      "# 当前已有自定义子目录",
      "- favorite/quotes\n- lessons/daily",
    ].join("\n\n");

    const foldedSchema = foldHistoricalToolResult({
      rawToolName: "tool_call",
      rawArgs: { name: "memory_schema", arguments: {} },
      content: schemaRaw,
      isError: false,
    });
    expect(foldedSchema).toContain("[已折叠历史工具返回 · memory_schema");
    expect(foldedSchema).toContain("当前已有自定义子目录");
    expect(foldedSchema).toContain("favorite/quotes");
    expect(foldedSchema).not.toContain("写卡规范正文段落。写卡规范正文段落。");
  });

  test("兜底阈值（>2000 字）对 read/fs_read/chat_history 生效，短返回与受保护回执工具不折叠", () => {
    const shortRead = "短记忆卡片内容。".repeat(50); // ~400 字 < 2000
    expect(
      foldHistoricalToolResult({
        rawToolName: "read",
        rawArgs: { path: "core/state.md" },
        content: shortRead,
        isError: false,
      }),
    ).toBe(shortRead);

    const longRead = "# 长文档案\n" + "这是一段超过两千字的测试文本。".repeat(200);
    const foldedRead = foldHistoricalToolResult({
      rawToolName: "fs_read",
      rawArgs: { space: "desk", path: "notes/long.md" },
      content: longRead,
      isError: false,
    });
    expect(foldedRead).toContain("[已折叠历史工具返回 · fs_read");
    expect(foldedRead).toContain("path=notes/long.md");
    expect(foldedRead).toContain("space=desk");
    expect(foldedRead).toContain("开头预览：");
    expect(foldedRead.length).toBeLessThan(500);

    // 批注、门缝纸条、进度回执即使较长也不折
    const longNoteReceipt = "已记录批注 [note-99]：" + "批注回执正文。".repeat(350);
    expect(
      foldHistoricalToolResult({
        rawToolName: "tool_call",
        rawArgs: { name: "hub.add_note", arguments: { item_id: "b1", body: "..." } },
        content: longNoteReceipt,
        isError: false,
      }),
    ).toBe(longNoteReceipt);

    const doorReceipt = "已从门缝塞进纸条：" + "纸条回执。".repeat(500);
    expect(
      foldHistoricalToolResult({
        rawToolName: "tool_call",
        rawArgs: { name: "leave_door_note", arguments: { content: "..." } },
        content: doorReceipt,
        isError: false,
      }),
    ).toBe(doorReceipt);

    // 短报错完整保留，超长报错保留报错开头
    const shortErr = "网页请求失败：HTTP 502 Bad Gateway";
    expect(
      foldHistoricalToolResult({
        rawToolName: "tool_call",
        rawArgs: { name: "web_fetch", arguments: { url: "https://example.com" } },
        content: shortErr,
        isError: true,
      }),
    ).toBe(shortErr);

    const hugeErr = "HTTP 500 Internal Server Error: " + "stack line\n".repeat(300);
    const foldedErr = foldHistoricalToolResult({
      rawToolName: "bash",
      rawArgs: { command: "echo hi" },
      content: hugeErr,
      isError: true,
    });
    expect(foldedErr).toContain("[已折叠历史工具报错 · bash");
    expect(foldedErr).toContain("HTTP 500 Internal Server Error");
  });

  test("配置开关与边界裁剪：enabled=false 回放全文", () => {
    const cfg = mergeToolResultFoldingConfig({
      enabled: false,
      fallbackCharThreshold: 999_999,
      alwaysFoldMinChars: 10,
      preserveBookNotesMaxChars: -5,
    });
    expect(cfg).toEqual({
      enabled: false,
      fallbackCharThreshold: 20_000,
      alwaysFoldMinChars: 100,
      preserveBookNotesMaxChars: 0,
    });

    const raw = "标题：测试页\n来源：https://example.com\n\n" + "正文".repeat(1500);
    expect(
      foldHistoricalToolResult({
        rawToolName: "tool_call",
        rawArgs: { name: "web_fetch", arguments: { url: "https://example.com" } },
        content: raw,
        isError: false,
        config: { enabled: false },
      }),
    ).toBe(raw);
  });

  test("阈值交错钳制：alwaysFoldMinChars 不会超过 fallbackCharThreshold，专属折叠仍保留批注", () => {
    const cfg = mergeToolResultFoldingConfig({
      fallbackCharThreshold: 600,
      alwaysFoldMinChars: 1000,
    });
    expect(cfg.fallbackCharThreshold).toBe(600);
    expect(cfg.alwaysFoldMinChars).toBe(600);

    const chapter = [
      "《阈值测试》第 2/5 章：夜风（展示 P0–P23 / 共 24 段）",
      "",
      ...Array.from({ length: 24 }, (_, i) => `[P${i}] 合成章节正文段落内容_${i}_足够超过六百字。`),
      "",
      "（本章已读完，下一章是第 3 章）",
      "",
      "本章批注：",
      "- [n-1] 对方 @第 2 章 · 第 4 段：这句留白很妙",
    ].join("\n");
    expect(chapter.length).toBeGreaterThan(600);
    expect(chapter.length).toBeLessThan(1000);

    const folded = foldHistoricalToolResult({
      rawToolName: "tool_call",
      rawArgs: { name: "hub.book_read_chapter", arguments: { item_id: "b-9", chapter: 2 } },
      content: chapter,
      isError: false,
      config: { fallbackCharThreshold: 600, alwaysFoldMinChars: 1000 },
    });
    expect(folded).toContain("[已折叠历史工具返回 · hub.book_read_chapter");
    expect(folded).toContain("item_id=b-9");
    expect(folded).toContain("这句留白很妙");
  });

  test("书房章节正文偶现「本章批注：」时从文末切分，且防剧透提示行不被误计或截断", () => {
    const chapterWithDecoyAndLocked = [
      "《校注集》第 4/8 章：题跋（展示 P0–P8 / 共 9 段）",
      "",
      "[P0] 序言中提到旧版体例如下：",
      "本章批注：",
      "假批注伪造正文段落，不应该被当成文末批注块留存下来。".repeat(12),
      ...Array.from({ length: 6 }, (_, i) => `[P${i + 1}] 后续真实正文_${i}_用于拉长章节内容。`),
      "",
      "（本章已读完，下一章是第 5 章）",
      "",
      "本章批注：",
      "- [n-1] 对方 @第 4 章 · 第 2 段：第一条真实批注内容较长，带有列表细节。\n  - 补充小点不算新批注",
      "- [n-2] 自己 @第 4 章 · 第 6 段：" + "很长的第二条真实批注。".repeat(10),
      "- 另有 3 条对方在本章留下的批注因防剧透暂未解锁（更新自己的进度到此章/段后自动解锁）",
    ].join("\n");

    const truncated = foldHistoricalToolResult({
      rawToolName: "tool_call",
      rawArgs: { name: "hub.book_read_chapter", arguments: { item_id: "b-decoy", chapter: 4 } },
      content: chapterWithDecoyAndLocked,
      isError: false,
      config: { preserveBookNotesMaxChars: 120 },
    });
    expect(truncated).not.toContain("假批注伪造正文段落");
    expect(truncated).toContain("共 2 条");
    expect(truncated).toContain("另有 3 条对方在本章留下的批注因防剧透暂未解锁");

    const lockedOnlyChapter = [
      "《悬疑录》第 1/10 章：开篇（展示 P0–P10 / 共 11 段）",
      "",
      ...Array.from({ length: 11 }, (_, i) => `[P${i}] 合成章节正文段落内容_${i}_用于测试纯未解锁批注场景。`),
      "",
      "（本章已读完，下一章是第 2 章）",
      "",
      "本章批注：",
      "- 另有 2 条对方在本章留下的批注因防剧透暂未解锁（更新自己的进度到此章/段后自动解锁）",
    ].join("\n");

    const foldedZeroBudget = foldHistoricalToolResult({
      rawToolName: "tool_call",
      rawArgs: { name: "hub.book_read_chapter", arguments: { item_id: "b-lock", chapter: 1 } },
      content: lockedOnlyChapter,
      isError: false,
      config: { preserveBookNotesMaxChars: 0 },
    });
    expect(foldedZeroBudget).not.toContain("已解锁批注");
    expect(foldedZeroBudget).not.toContain("批注记录");
    expect(foldedZeroBudget).toContain("另有 2 条对方在本章留下的批注因防剧透暂未解锁");
  });

  test("播客文稿空时间窗保留空窗提示，且简介与口播正文里的 [mm:ss] 不带偏时间段", () => {
    const emptyWin = [
      "播客：测试主播 - 《空窗测试集》（节目《测试播客》）",
      "时长：55:00 · 文稿来源：apple_speech（第 1/1 页）",
      "节目简介：" + "这一段节目简介很长，用来确保达到必折字符阈值，且含 [03:15] 章节预告。".repeat(8),
      "",
      "（指定时间窗内无匹配文稿段落，可调整 start_sec 或省略时间窗查看全文。）",
    ].join("\n");

    const foldedEmpty = foldHistoricalToolResult({
      rawToolName: "tool_call",
      rawArgs: {
        name: "music_listen",
        arguments: { id: "netease_dj:1234", mode: "transcript", start_sec: 3000 },
      },
      content: emptyWin,
      isError: false,
    });
    expect(foldedEmpty).toContain("指定时间窗内无匹配文稿段落");
    expect(foldedEmpty).not.toContain("文稿时间段：");

    const withFakeTimestamps = [
      "播客：测试主播 - 《区间校验》（节目《测试播客》）",
      "时长：40:00 · 文稿来源：apple_speech（第 1/2 页）",
      "节目简介：开头提到 [01:02] 是彩蛋位置。",
      "",
      "带时间戳文稿：",
      "[10:00] 主持人提到之前 [02:30] 的片段。" + "合成转写内容。".repeat(40),
      "[15:20] 结尾讨论 [59:59] 的未来话题。",
    ].join("\n");

    const foldedRange = foldHistoricalToolResult({
      rawToolName: "tool_call",
      rawArgs: {
        name: "music_listen",
        arguments: { id: "netease_dj:5678", mode: "transcript", page: 1 },
      },
      content: withFakeTimestamps,
      isError: false,
    });
    expect(foldedRange).toContain("文稿时间段：[10:00]–[15:20]");
  });

  test("浏览器抓取不误采静态资源裸 URL，tool_search 区分搜空与大目录完整列出", () => {
    const assetUrlSnapshot = [
      "Page Title: 静态图测试页",
      "Snapshot:",
      "img src=https://cdn.example.invalid/logo.png",
      "button [1] 展开更多内容\n".repeat(40),
    ].join("\n");
    const foldedSnapshot = foldHistoricalToolResult({
      rawToolName: "tool_call",
      rawArgs: { name: "mcp.huashu-chrome.snapshot", arguments: { tab: "main" } },
      content: assetUrlSnapshot,
      isError: false,
    });
    expect(foldedSnapshot).toContain("标题：静态图测试页");
    expect(foldedSnapshot).not.toContain("cdn.example.invalid");

    const redactedArgUrl = foldHistoricalToolResult({
      rawToolName: "tool_call",
      rawArgs: {
        name: "web_fetch",
        arguments: { url: "https://example.org/doc?api_key=sk-proj-1234567890abcdefghij" },
      },
      content: "标题：鉴权测试\n\n" + "正文内容。".repeat(120),
      isError: false,
    });
    expect(redactedArgUrl).not.toContain("sk-proj-1234567890abcdefghij");

    const missOutput = [
      '未找到匹配 "nonexistent_tool" 的扩展工具。',
      "可用扩展工具速览（可传工具名查参数，或留空 query 浏览带说明的完整目录）：",
      "- 书房: hub.list, hub.get, hub.book_toc, hub.book_read_chapter, hub.add_note, hub.upsert",
      "- 音乐: music_search, music_play, music_listen, music_playlist, music_resident_library, music_comments",
      "- 系统: bash, fs_list, fs_read, fs_write, fs_edit, fs_move, web_search, web_fetch, memory_schema, schedule",
    ].join("\n");
    const foldedMiss = foldHistoricalToolResult({
      rawToolName: "tool_search",
      rawArgs: { query: "nonexistent_tool" },
      content: missOutput,
      isError: false,
    });
    expect(foldedMiss).toContain('未找到匹配 "nonexistent_tool" 的扩展工具。');
    expect(foldedMiss).toContain("已省略可用工具速览");
    expect(foldedMiss).not.toContain("已省略工具参数规范");

    const bigCatalog = [
      "当前可用扩展工具目录（共 30 个）：",
      "[测试分类]",
      ...Array.from(
        { length: 30 },
        (_, i) => `- test.tool_${String(i + 1).padStart(2, "0")} (auto): 用于校验目录超过二十四项时的完整保留说明文本`,
      ),
    ].join("\n");
    const foldedCatalog = foldHistoricalToolResult({
      rawToolName: "tool_search",
      rawArgs: { query: "*" },
      content: bigCatalog,
      isError: false,
    });
    expect(foldedCatalog).toContain("命中工具（30）");
    expect(foldedCatalog).toContain("test.tool_25");
    expect(foldedCatalog).toContain("test.tool_30");
  });
});

describe("DirectEngine 端到端跨轮折叠与前缀锁验证", () => {
  test("当轮多步工具循环内看全文，跨轮历史立刻折成存根，数据库原文不动且会话内锁死前缀", async () => {
    const c = await createTestContext();
    ctx = c;
    await c.tools.write(
      "core/self.md",
      '---\ntitle: 关于我\nname: 测试住户\npronoun: ""\n---\n# 我是谁\n\n测试住户。\n',
    );

    const mockChat = new MockChatModel();
    const registry = new ToolRegistry();
    registerCoreTier1Tools(registry, {
      memoryTools: c.tools,
      events: c.events,
      clock: c.clock,
      getConfig: () => c.config,
      saveConfig: (cfg) => saveConfig(c.dataDir, cfg),
    });

    const fullChapterText = [
      "《合成书目》第 3/10 章：雨夜（展示 P0–P19 / 共 20 段）",
      "",
      ...Array.from({ length: 20 }, (_, i) => `[P${i}] 第 ${i} 段正文：独一无二的段落标记_${i}_用于校验全文与折叠。`),
      "",
      "（本章已读完，下一章是第 4 章）",
      "",
      "本章批注：",
      "- [n-1] 对方 @第 3 章 · 第 2 段：这里很像之前聊过的桥段",
    ].join("\n");

    const addNoteReceipt = "已记录批注 [n-2]（位置：第 3 章 · 第 10 段），已开启防剧透折叠。";

    registry.register({
      name: "hub.book_read_chapter",
      tier: 3,
      security: "auto",
      description: "读取测试电子书章节（带段落编号与单次字数上限，用于测试 tool_search 折叠长度达标）",
      tags: ["hub", "book"],
      parameters: {
        type: "object",
        properties: {
          item_id: { type: "string", description: "书籍 ID（来自 hub.list 列表项）" },
          chapter: { type: "integer", description: "要读取的章节号（从 1 开始计数）" },
          offset_para: { type: "integer", description: "超长章节翻页续读时的起始段落编号" },
        },
        required: ["item_id", "chapter"],
      },
      execute: async () => ({ ok: true, output: fullChapterText }),
    });
    registry.register({
      name: "hub.add_note",
      tier: 3,
      security: "auto",
      description: "记录书籍批注或摘录并支持防剧透自动折叠（可附带引用原文与段落位置锚点）",
      tags: ["hub", "note"],
      parameters: {
        type: "object",
        properties: {
          item_id: { type: "string", description: "作品 ID" },
          body: { type: "string", description: "批注或感想正文内容" },
          quote_text: { type: "string", description: "可选引用原文句子" },
        },
        required: ["item_id", "body"],
      },
      execute: async () => ({ ok: true, output: addNoteReceipt }),
    });

    const media = new MediaStore(c.db, c.dataDir);
    const engine = new DirectEngine({
      dataDir: c.dataDir,
      promptsDir: PROMPTS_DIR,
      clock: c.clock,
      getConfig: () => c.config,
      events: c.events,
      memoryIndex: c.index,
      registry,
      chatModel: mockChat,
      db: c.db,
      media,
      retryDelaysMs: [0, 0],
    });

    // Turn 1 (wake): Step 1 调 tool_search + hub.book_read_chapter，Step 2 写批注，Step 3 输出 [SILENT]
    mockChat.queueStream(() => [
      {
        type: "tool_call",
        id: "call-search",
        name: "tool_search",
        args: { query: "hub" },
      },
      {
        type: "tool_call",
        id: "call-read",
        name: "tool_call",
        args: { name: "hub.book_read_chapter", arguments: { item_id: "book-42", chapter: 3 } },
      },
    ]);
    mockChat.queueStream(() => [
      {
        type: "tool_call",
        id: "call-note",
        name: "tool_call",
        args: { name: "hub.add_note", arguments: { item_id: "book-42", body: "第三章写得很紧凑" } },
      },
    ]);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "[SILENT]" }]);

    await engine.runTurn({ mode: "wake", wakeReason: "独处空档" });

    // 验证当轮 Step 2 里，模型看到的是完整章节原文与完整 tool_search 参数规范（当轮内绝不折叠）
    const turn1Step2Messages = mockChat.requests[1]!.messages;
    const inTurnReadRes = turn1Step2Messages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "call-read",
    );
    expect(inTurnReadRes).toBeDefined();
    expect(inTurnReadRes?.role === "toolResult" ? inTurnReadRes.content : "").toContain(
      "独一无二的段落标记_15_",
    );
    const inTurnSearchRes = turn1Step2Messages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "call-search",
    );
    expect(inTurnSearchRes?.role === "toolResult" ? inTurnSearchRes.content : "").toContain("params:");

    // 验证 SQLite events 表里保存的仍是完整原文（真相源未篡改）
    const storedToolResults = c.events
      .listSessionMessages(engine.getActiveSessionId())
      .filter((e) => e.kind === "tool_result");
    const storedReadEv = storedToolResults.find(
      (e) => e.metadata?.toolCallId === "call-read",
    );
    expect(storedReadEv?.content).toBe(fullChapterText);

    // Turn 2 (chat): 跨轮回放时，hub.book_read_chapter 与 tool_search 立即折成存根，hub.add_note 回执与 tool_step 入参完整保留
    c.clock.advance(60_000);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "刚看完第三章，节奏确实不错。" }]);
    await engine.runTurn({ mode: "chat", userText: "刚在看什么呢？" });

    const turn2Messages = mockChat.requests[3]!.messages;
    const histSearch = turn2Messages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "call-search",
    );
    const histRead = turn2Messages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "call-read",
    );
    const histNote = turn2Messages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "call-note",
    );
    const histStep = turn2Messages.find(
      (m) =>
        m.role === "assistant" &&
        Array.isArray(m.toolCalls) &&
        m.toolCalls.some((tc) => tc.id === "call-read"),
    );

    expect(histStep).toBeDefined();
    expect(histSearch?.role === "toolResult" ? histSearch.content : "").toContain(
      "[已折叠历史工具返回 · tool_search",
    );
    expect(histSearch?.role === "toolResult" ? histSearch.content : "").toContain(
      "hub.book_read_chapter",
    );
    expect(histSearch?.role === "toolResult" ? histSearch.content : "").not.toContain("params:");

    expect(histRead?.role === "toolResult" ? histRead.content : "").toContain(
      "[已折叠历史工具返回 · hub.book_read_chapter",
    );
    expect(histRead?.role === "toolResult" ? histRead.content : "").toContain("item_id=book-42");
    expect(histRead?.role === "toolResult" ? histRead.content : "").toContain("这里很像之前聊过的桥段");
    expect(histRead?.role === "toolResult" ? histRead.content : "").not.toContain(
      "独一无二的段落标记_15_",
    );
    expect(histNote?.role === "toolResult" ? histNote.content : "").toBe(addNoteReceipt);

    // Turn 3：盘中关闭 toolResultFolding 配置时，同一会话内已渲染过的历史前缀锁住不变（保护 Prompt Cache）
    c.config.toolResultFolding = mergeToolResultFoldingConfig({ enabled: false });
    c.clock.advance(60_000);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "嗯嗯，前缀保持稳定。" }]);
    await engine.runTurn({ mode: "chat", userText: "继续聊" });

    const turn3Messages = mockChat.requests[4]!.messages;
    const histReadTurn3 = turn3Messages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "call-read",
    );
    expect(histReadTurn3?.role === "toolResult" ? histReadTurn3.content : "").toBe(
      histRead?.role === "toolResult" ? histRead.content : "",
    );
  });
});
