import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { hashBearerToken } from "../src/api/pairing.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import { parseBookBytes } from "../src/extensions/hub/book_parser.ts";
import type { ChatModelClient } from "../src/llm/client.ts";

/** 用纯标准 ZIP 格式在内存中打包合成测试 EPUB（零外部依赖） */
function buildSyntheticZip(files: Array<{ name: string; data: Uint8Array; compress?: boolean }>): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  // 简易 CRC32 表
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Uint8Array): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf8");
    const rawBuf = Buffer.from(f.data);
    const useDeflate = f.compress !== false;
    const compBuf = useDeflate ? deflateRawSync(rawBuf) : rawBuf;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawBuf);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, compBuf);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return new Uint8Array(Buffer.concat([...localParts, cdBuf, eocd]));
}

// 1x1 纯红合法 PNG
const TINY_PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

function buildSyntheticEpub(): Uint8Array {
  const enc = (s: string) => new TextEncoder().encode(s);
  return buildSyntheticZip([
    { name: "mimetype", data: enc("application/epub+zip"), compress: false },
    {
      name: "META-INF/container.xml",
      data: enc(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`),
    },
    {
      name: "OEBPS/content.opf",
      data: enc(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>星海漫游手记</dc:title>
    <dc:creator>合成作者甲</dc:creator>
    <dc:publisher>暖纸出版社</dc:publisher>
    <dc:date>2024-06-01</dc:date>
    <dc:identifier>978-7-111-12345-6</dc:identifier>
    <dc:description>一部用于离线单测的合成科幻小品。</dc:description>
    <dc:subject>科幻</dc:subject>
    <dc:subject>短篇</dc:subject>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="cover-img" href="images/cover.png" media-type="image/png" properties="cover-image"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`),
    },
    {
      name: "OEBPS/nav.xhtml",
      data: enc(`<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body><nav epub:type="toc"><ol>
  <li><a href="text/ch1.xhtml">第一章 启程的雨夜</a></li>
  <li><a href="text/ch2.xhtml">第二章 轨道灯塔</a></li>
</ol></nav></body></html>`),
    },
    { name: "OEBPS/images/cover.png", data: TINY_PNG },
    {
      name: "OEBPS/text/ch1.xhtml",
      data: enc(`<!DOCTYPE html><html><body>
<h1>第一章 启程的雨夜</h1>
<p>窗外的雨敲在老旧舷窗上，像一封迟到十年的信。</p>
<p>她把保温杯搁在控制台边上，盯着绿色的航线光点发呆。</p>
<p>远方星港的汽笛拉响，&ldquo;该出发了&rdquo;，广播里传来沙哑的声音。</p>
</body></html>`),
    },
    {
      name: "OEBPS/text/ch2.xhtml",
      data: enc(`<!DOCTYPE html><html><body>
<h1>第二章 轨道灯塔</h1>
<p>跃迁结束后，整片星区安静得能听见冷却泵的低鸣。</p>
<p>灯塔守望员在日志最后一页写下了真相：信号来自未来的自己。</p>
</body></html>`),
    },
  ]);
}

async function setupRuntime(opts?: { captureChat?: (userMsg: string) => void; libraryDirs?: string[] }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-hub-book-"));
  const clock = new VirtualClock(Date.parse("2026-12-16T09:00:00+08:00"));
  const promptsDir = path.resolve(import.meta.dir, "../../prompts");
  const mockChatModel: ChatModelClient = {
    contextWindow: 128_000,
    async *stream(req) {
      if (opts?.captureChat) {
        const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
        const text =
          typeof lastUser?.content === "string"
            ? lastUser.content
            : Array.isArray(lastUser?.content)
              ? lastUser.content
                  .filter((p) => p.type === "text")
                  .map((p) => p.text)
                  .join("\n")
              : "";
        opts.captureChat(text);
      }
      yield { type: "text_delta", delta: "这段舷窗听雨的画面写得真静。" };
      yield {
        type: "usage",
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        stopReason: "stop",
      };
    },
  };

  const rt = await bootPsyberRuntime({
    dataDir: dir,
    promptsDir,
    clock,
    chatModel: mockChatModel,
    startHeartbeatTimer: false,
    catchUpMissedBedtime: false,
    cinemaAllowAutoSpawn: false,
    writeLocalPairFile: false,
    fetchImpl: (async () => new Response("offline", { status: 503 })) as unknown as typeof fetch,
  });

  if (opts?.libraryDirs && opts.libraryDirs.length > 0) {
    rt.config.hub = {
      ...rt.config.hub!,
      libraryDirs: opts.libraryDirs,
    };
  }

  const token = "hub-book-test-token";
  rt.config.auth.devices.push({
    deviceId: "dev-hub-book",
    deviceName: "BookTestDevice",
    platform: "macos",
    tokenHash: hashBearerToken(token),
    createdAt: clock.now(),
    lastSeenAt: clock.now(),
  });
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  return { dir, rt, clock, authHeaders, token };
}

describe("架子 Phase 2（2a + 2b）：书房电子书解析、统一 hub.upsert、暖纸伴读与双向防剧透", () => {
  test("确定性解析器：EPUB 元数据/封面/目录/段落 + TXT 章节切分与无标题分节 + Markdown 跳代码块", () => {
    const epubRes = parseBookBytes(buildSyntheticEpub(), "star.epub");
    expect(epubRes.format).toBe("epub");
    expect(epubRes.title).toBe("星海漫游手记");
    expect(epubRes.creator).toBe("合成作者甲");
    expect(epubRes.publisher).toBe("暖纸出版社");
    expect(epubRes.year).toBe(2024);
    expect(epubRes.isbn).toBe("978-7-111-12345-6");
    expect(epubRes.cover?.mimeType).toBe("image/png");
    expect(epubRes.chapters.length).toBe(2);
    expect(epubRes.chapters[0]?.title).toBe("第一章 启程的雨夜");
    expect(epubRes.chapters[0]?.paragraphs.some((p) => p.includes("“该出发了”"))).toBe(true);
    expect(epubRes.chapters[1]?.title).toBe("第二章 轨道灯塔");

    const txtRaw = [
      "第一章 初见",
      "春风拂过老街的青石板。",
      "茶馆门口挂着一只纸灯笼。",
      "",
      "第二章 重逢",
      "秋天的时候他又路过这里。",
    ].join("\n");
    const txtRes = parseBookBytes(new TextEncoder().encode(txtRaw), "old-street.txt");
    expect(txtRes.format).toBe("txt");
    expect(txtRes.title).toBe("old-street");
    expect(txtRes.chapters.length).toBe(2);
    expect(txtRes.chapters[0]?.title).toBe("第一章 初见");
    expect(txtRes.chapters[1]?.title).toBe("第二章 重逢");

    const mdRaw = [
      "# 手记标题",
      "",
      "## 第一节 笔记",
      "```bash",
      "# 代码注释不应切章",
      "echo hi",
      "```",
      "普通正文段落。",
      "",
      "## 第二节 续篇",
      "第二段内容。",
    ].join("\n");
    const mdRes = parseBookBytes(new TextEncoder().encode(mdRaw), "note.md");
    expect(mdRes.format).toBe("md");
    expect(mdRes.title).toBe("手记标题");
    expect(mdRes.chapters.length).toBe(2);
    expect(mdRes.chapters[0]?.title).toBe("第一节 笔记");
    expect(mdRes.chapters[0]?.paragraphs.join("\n")).toContain("# 代码注释不应切章");
  });

  test("书房全链路：multipart EPUB 导入、封面落盘、白名单本地导入护栏、双向防剧透、reindex 与删除清理", async () => {
    const allowedDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-lib-allowed-"));
    const forbiddenDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-lib-forbid-"));
    const { dir, rt, authHeaders, token } = await setupRuntime({ libraryDirs: [allowedDir] });
    try {
      // 1. multipart 上传 EPUB 建档
      const form = new FormData();
      form.append("file", new File([Buffer.from(buildSyntheticEpub())], "star-log.epub", { type: "application/epub+zip" }));
      form.append("status", "doing");
      const importRes = await rt.app.request("/api/v1/hub/items/book/import", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      expect(importRes.status).toBe(201);
      const imported = (await importRes.json()) as {
        item: { id: string; kind: string; title: string; coverMediaHash: string | null; meta: { chapterCount?: number; hasContent?: boolean } };
      };
      expect(imported.item.kind).toBe("book");
      expect(imported.item.title).toBe("星海漫游手记");
      expect(imported.item.coverMediaHash).toBeTruthy();
      expect(imported.item.meta.hasContent).toBe(true);
      expect(imported.item.meta.chapterCount).toBe(2);
      const bookId = imported.item.id;

      // 2. 查目录与章节正文
      const tocRes = await rt.app.request(`/api/v1/hub/items/${bookId}/book/toc`, { headers: authHeaders });
      expect(tocRes.status).toBe(200);
      const toc = (await tocRes.json()) as { chapterCount: number; chapters: Array<{ chapterIndex: number; title: string }> };
      expect(toc.chapterCount).toBe(2);
      expect(toc.chapters[1]?.title).toBe("第二章 轨道灯塔");

      // 3. User 在第 1 章，Psyber 在第 2 章留一条防剧透批注 -> User 读第 2 章时该批注应锁定折叠
      await rt.app.request(`/api/v1/hub/items/${bookId}/participants/user`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ status: "doing", chapter: 1, para: 0 }),
      });
      rt.hub.upsertParticipant(bookId, "resident", { status: "doing", chapter: 2, para: 1 });
      // 书籍顶层批注必填 quoteText（回复不要求）
      expect(() =>
        rt.hub.addNote(bookId, "resident", {
          body: "没选原句的批注",
          chapter: 2,
          para: 1,
        }),
      ).toThrow("书房批注需要选中正文句子");
      const lockedResNote = rt.hub.addNote(bookId, "resident", {
        body: "原来信号来自未来的自己！",
        quoteText: "灯塔发出了微弱的脉冲",
        chapter: 2,
        para: 1,
      });
      expect(() =>
        rt.hub.updateNote(bookId, lockedResNote.id, "resident", { quoteText: "" }),
      ).toThrow("书房批注需要保留正文引文");

      const ch2LockedRes = await rt.app.request(`/api/v1/hub/items/${bookId}/book/chapters/2`, {
        headers: authHeaders,
      });
      expect(ch2LockedRes.status).toBe(200);
      const ch2Locked = (await ch2LockedRes.json()) as {
        notes: Array<{ locked: boolean; body: string | null; quoteText: string | null; anchorLabel: string | null }>;
      };
      expect(ch2Locked.notes.length).toBe(1);
      expect(ch2Locked.notes[0]?.locked).toBe(true);
      expect(ch2Locked.notes[0]?.body).toBeNull();
      // 章节阅读器内保留 quoteText 用于正文虚线下划线；详情页 getItemDetail 仍隐藏 quoteText 防列表泄密
      expect(ch2Locked.notes[0]?.quoteText).toBe("灯塔发出了微弱的脉冲");
      const detailLocked = rt.hub.getItemDetail(bookId, "user");
      expect(detailLocked?.notes[0]?.locked).toBe(true);
      expect(detailLocked?.notes[0]?.quoteText).toBeNull();

      // User 追到第 2 章第 1 段后自动解锁
      await rt.app.request(`/api/v1/hub/items/${bookId}/participants/user`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ status: "doing", chapter: 2, para: 1 }),
      });
      const ch2OpenRes = await rt.app.request(`/api/v1/hub/items/${bookId}/book/chapters/2`, {
        headers: authHeaders,
      });
      const ch2Open = (await ch2OpenRes.json()) as { notes: Array<{ locked: boolean; body: string | null }> };
      expect(ch2Open.notes[0]?.locked).toBe(false);
      expect(ch2Open.notes[0]?.body).toContain("未来的自己");

      // 4. 手动更换封面 & 重建章节索引
      const coverForm = new FormData();
      coverForm.append("file", new File([Buffer.from(TINY_PNG)], "custom.png", { type: "image/png" }));
      const coverRes = await rt.app.request(`/api/v1/hub/items/${bookId}/cover`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: coverForm,
      });
      expect(coverRes.status).toBe(200);
      const reindexRes = await rt.app.request(`/api/v1/hub/items/${bookId}/book/reindex`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(reindexRes.status).toBe(200);

      // 5. 白名单本地目录导入（允许目录成功，未授权目录 403）
      const okTxt = path.join(allowedDir, "allowed-story.txt");
      const badTxt = path.join(forbiddenDir, "secret.txt");
      await fs.writeFile(okTxt, "第一章 开始\n第一段文字。\n第二章 结束\n最后一段。", "utf8");
      await fs.writeFile(badTxt, "第一章 机密\n禁止越权读取。", "utf8");

      const badImport = await rt.app.request("/api/v1/hub/items/book/import", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ localFilePath: badTxt }),
      });
      expect(badImport.status).toBe(403);

      const okImport = await rt.app.request("/api/v1/hub/items/book/import", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ localFilePath: okTxt }),
      });
      expect(okImport.status).toBe(201);

      // 6. 删除托管书籍同时清理磁盘托管目录，但不删外部白名单原文件
      const managedBookDir = path.join(dir, "library", "books", bookId);
      expect(await fs.stat(managedBookDir).then(() => true).catch(() => false)).toBe(true);
      const delRes = await rt.app.request(`/api/v1/hub/items/${bookId}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(delRes.status).toBe(200);
      expect(await fs.stat(managedBookDir).then(() => true).catch(() => false)).toBe(false);
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
      await fs.rm(allowedDir, { recursive: true, force: true });
      await fs.rm(forbiddenDir, { recursive: true, force: true });
    }
  });

  test("统一全品类 hub.upsert 与书房 Tier 3 工具（hub.book_toc / hub.book_read_chapter 分页与防剧透）", async () => {
    const { dir, rt } = await setupRuntime();
    try {
      const toolCtx = {
        turnId: "t-book-1",
        sessionId: "s-book-1",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };

      // 1. hub.upsert 支持书、影视、音乐三类统一入架并按名去重
      const upsertBook = await rt.registry.invoke(
        "hub.upsert",
        {
          kind: "book",
          title: "看不见的城市",
          creator: "卡尔维诺",
          status: "want",
          impression: "一直想和你一起翻翻看",
        },
        toolCtx,
      );
      expect(upsertBook.ok).toBe(true);
      expect(upsertBook.output).toContain("书架子");

      const upsertBookDup = await rt.registry.invoke(
        "hub.upsert",
        { kind: "book", title: "《看不见的城市》", status: "doing" },
        toolCtx,
      );
      expect(upsertBookDup.ok).toBe(true);
      expect(upsertBookDup.output).toContain("已有这本书");
      expect(rt.hub.listItems({ kind: "book" }).length).toBe(1);

      const upsertScreen = await rt.registry.invoke(
        "hub.upsert",
        { kind: "screen", title: "星际穿越", media_type: "movie", status: "want" },
        toolCtx,
      );
      expect(upsertScreen.ok).toBe(true);
      expect(rt.hub.listItems({ kind: "screen" }).length).toBe(1);

      const upsertPl = await rt.registry.invoke(
        "hub.upsert",
        { kind: "music", music_action: "create_playlist", title: "看书背景音" },
        toolCtx,
      );
      expect(upsertPl.ok).toBe(true);
      expect(rt.hub.listItems({ kind: "music" }).length).toBe(1);

      // 2. 给书挂载电子书正文并测试 hub.book_toc / hub.book_read_chapter
      const bookItem = rt.hub.listItems({ kind: "book" })[0]!.item;
      await rt.hub.importBookFile({
        itemId: bookItem.id,
        bytes: buildSyntheticEpub(),
        filename: "cities.epub",
      });
      // User 在第 2 章留批注，而 Psyber 还没读到第 2 章 -> 读取第 2 章正文时批注应折叠防剧透
      rt.hub.upsertParticipant(bookItem.id, "user", { status: "doing", chapter: 2, para: 1 });
      rt.hub.addNote(bookItem.id, "user", {
        body: "高能剧透：灯塔其实是回声！",
        quoteText: "灯塔发出了微弱的脉冲",
        chapter: 2,
        para: 1,
      });

      const tocRes = await rt.registry.invoke("hub.book_toc", { item_id: bookItem.id }, toolCtx);
      expect(tocRes.ok).toBe(true);
      expect(tocRes.output).toContain("第一章 启程的雨夜");
      expect(tocRes.output).toContain("第二章 轨道灯塔");

      const readCh2 = await rt.registry.invoke(
        "hub.book_read_chapter",
        { item_id: bookItem.id, chapter: 2 },
        toolCtx,
      );
      expect(readCh2.ok).toBe(true);
      expect(readCh2.output).toContain("跃迁结束后");
      expect(readCh2.output).not.toContain("高能剧透");
      expect(readCh2.output).toContain("防剧透暂未解锁");

      // Psyber 更新进度到第 2 章第 1 段后，批注解锁可见
      const updRes = await rt.registry.invoke(
        "hub.update_progress",
        { item_id: bookItem.id, status: "doing", chapter: 2, para: 1 },
        toolCtx,
      );
      expect(updRes.ok).toBe(true);
      const readCh2Unlocked = await rt.registry.invoke(
        "hub.book_read_chapter",
        { item_id: bookItem.id, chapter: 2 },
        toolCtx,
      );
      expect(readCh2Unlocked.output).toContain("高能剧透：灯塔其实是回声");
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("Phase 2b 一起读伴读活动：开启/视口同步/与伴看互斥/Dynamic Tail 视口注入且严守防剧透", async () => {
    const capturedPrompts: string[] = [];
    const { dir, rt, authHeaders } = await setupRuntime({
      captureChat: (msg) => capturedPrompts.push(msg),
    });
    try {
      const imported = await rt.hub.importBookFile({
        bytes: buildSyntheticEpub(),
        filename: "star.epub",
      });
      const bookId = imported.item.id;

      // User 在第 1 章写一条批注，但 Psyber 尚未开始读（progress=0）-> 该批注应受防剧透保护
      rt.hub.upsertParticipant(bookId, "user", { status: "doing", chapter: 1, para: 2 });
      rt.hub.addNote(bookId, "user", {
        body: "隐藏批注不应泄露给未解锁的 resident",
        quoteText: "雨点敲打着玻璃窗",
        chapter: 1,
        para: 2,
      });

      // 1. 开启一起读
      const startRes = await rt.app.request("/api/v1/activities/reading/start", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ itemId: bookId, chapterIndex: 1, paraIndex: 1 }),
      });
      expect(startRes.status).toBe(200);
      const startData = (await startRes.json()) as {
        session: { slug: string; title: string; metadata: { itemId: string; chapterIndex: number; paraIndex: number } };
      };
      expect(startData.session.slug).toBe("reading");
      expect(startData.session.title).toBe("星海漫游手记");
      expect(startData.session.metadata.chapterIndex).toBe(1);

      // 2. GET /api/v1/activities 返回当前共读会话
      const actRes = await rt.app.request("/api/v1/activities?probe=0", { headers: authHeaders });
      const actData = (await actRes.json()) as { activeSession: { slug: string; title: string } | null };
      expect(actData.activeSession?.slug).toBe("reading");

      // 3. 更新视口到第 1 章第 2 段
      const vpRes = await rt.app.request("/api/v1/activities/reading/viewport", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ itemId: bookId, chapterIndex: 1, paraIndex: 2 }),
      });
      expect(vpRes.status).toBe(200);

      // 4. 发一条对话验证 Dynamic Tail 注入了 <active_activity type="reading"> 和视口原文，且不泄露未解锁批注
      const chatRes = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ content: "你觉得这一段怎么样？" }),
      });
      expect(chatRes.status).toBe(202);
      await rt.waitForIdle(5000);
      expect(capturedPrompts.length).toBeGreaterThanOrEqual(1);
      const lastPrompt = capturedPrompts[capturedPrompts.length - 1]!;
      expect(lastPrompt).toContain('<active_activity type="reading">');
      expect(lastPrompt).toContain("星海漫游手记");
      expect(lastPrompt).toContain("保温杯搁在控制台边上");
      expect(lastPrompt).not.toContain("隐藏批注不应泄露");
      expect(lastPrompt).toContain("防剧透暂未解锁");

      // 5. 结束共读后再发消息，不再注入 <active_activity type="reading">
      const endRes = await rt.app.request("/api/v1/activities/reading/end", {
        method: "POST",
        headers: authHeaders,
      });
      expect(endRes.status).toBe(200);
      const actAfterEnd = (await (
        await rt.app.request("/api/v1/activities?probe=0", { headers: authHeaders })
      ).json()) as { activeSession: unknown };
      expect(actAfterEnd.activeSession).toBeNull();

      // 6. 开启 cinema 伴看时，再开一起读应返回 409 ACTIVITY_CONFLICT
      const cinemaStart = await rt.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ title: "测试电影" }),
      });
      expect(cinemaStart.status).toBe(200);
      const conflictRes = await rt.app.request("/api/v1/activities/reading/start", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ itemId: bookId }),
      });
      expect(conflictRes.status).toBe(409);
      await rt.app.request("/api/v1/activities/cinema/end", {
        method: "POST",
        headers: authHeaders,
      });
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("回归修复：删批注不误关共读、stale 互斥与状态上报、古籍年份 1400 下限", async () => {
    const { dir, rt, clock, authHeaders } = await setupRuntime();
    try {
      const imported = await rt.hub.importBookFile({
        bytes: buildSyntheticEpub(),
        filename: "don-quixote.epub",
      });
      const bookId = imported.item.id;

      // 1. 书籍 patchItem 支持 1880 之前的出版年（如 1605）
      const patchRes = await rt.app.request(`/api/v1/hub/items/${bookId}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ year: 1605 }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as { item: { year: number | null } };
      expect(patched.item.year).toBe(1605);

      // 2. 开启一起读后，添加并删除批注不应中断当前共读会话
      const startRes = await rt.app.request("/api/v1/activities/reading/start", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ itemId: bookId, chapterIndex: 1, paraIndex: 0 }),
      });
      expect(startRes.status).toBe(200);

      const note = rt.hub.addNote(bookId, "user", {
        body: "临时测试批注",
        quoteText: "窗外下着细雨",
        chapter: 1,
        para: 0,
      });
      const delNoteRes = await rt.app.request(`/api/v1/hub/items/${bookId}/notes/${note.id}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(delNoteRes.status).toBe(200);

      const actAfterNoteDel = (await (
        await rt.app.request("/api/v1/activities?probe=0", { headers: authHeaders })
      ).json()) as { activeSession: { slug: string; status: string } | null };
      expect(actAfterNoteDel.activeSession?.slug).toBe("reading");
      expect(actAfterNoteDel.activeSession?.status).toBe("active");

      // 3. 超过 45 分钟无翻页后，GET /api/v1/activities 应正确返回 reading 的 stale 状态
      clock.advance(46 * 60_000);
      const actStale = (await (
        await rt.app.request("/api/v1/activities?probe=0", { headers: authHeaders })
      ).json()) as { activeSession: { slug: string; status: string } | null };
      expect(actStale.activeSession?.slug).toBe("reading");
      expect(actStale.activeSession?.status).toBe("stale");

      // 4. 删除整本书仍会结束当前共读会话
      const delBookRes = await rt.app.request(`/api/v1/hub/items/${bookId}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(delBookRes.status).toBe(200);
      const actAfterBookDel = (await (
        await rt.app.request("/api/v1/activities?probe=0", { headers: authHeaders })
      ).json()) as { activeSession: unknown };
      expect(actAfterBookDel.activeSession).toBeNull();

      // 5. 当 cinema 会话处于 stale 状态时，启动 reading 仍应返回 409 互斥冲突
      const book2 = await rt.hub.importBookFile({
        bytes: buildSyntheticEpub(),
        filename: "second.epub",
      });
      const cinemaStart = await rt.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ title: "旧放映" }),
      });
      expect(cinemaStart.status).toBe(200);
      rt.db.query("UPDATE activity_sessions SET status = 'stale' WHERE slug = 'cinema' AND status = 'active'").run();

      const conflictRes = await rt.app.request("/api/v1/activities/reading/start", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ itemId: book2.item.id }),
      });
      expect(conflictRes.status).toBe(409);
      await rt.app.request("/api/v1/activities/cinema/end", {
        method: "POST",
        headers: authHeaders,
      });
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("EPUB 上下标保留 + 正文插图提取落盘、鉴权读取、伴读转写与 reindex 恢复", async () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    // 1x1 纯蓝合法 PNG，区分于封面图
    const INLINE_PNG = new Uint8Array(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkWPjfDwAEfQHzbpFsPDAAAAAElFTkSuQmCC",
        "base64",
      ),
    );
    const richEpub = buildSyntheticZip([
      { name: "mimetype", data: enc("application/epub+zip"), compress: false },
      {
        name: "META-INF/container.xml",
        data: enc(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`),
      },
      {
        name: "OEBPS/content.opf",
        data: enc(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>物理与插图手记</dc:title>
    <dc:creator>合成作者乙</dc:creator>
  </metadata>
  <manifest>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="fig1" href="images/fig1.png" media-type="image/png"/>
    <item id="fig2" href="images/fig2.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
  </spine>
</package>`),
      },
      { name: "OEBPS/images/fig1.png", data: INLINE_PNG },
      { name: "OEBPS/images/fig2.png", data: TINY_PNG },
      {
        name: "OEBPS/text/ch1.xhtml",
        data: enc(`<!DOCTYPE html><html><body>
<h1>第一章 公式与插图</h1>
<p>能量公式写作 E = mc<sup>2</sup>，水的化学式是 H<sub>2</sub>O，步长为 10<sup>&minus;3</sup><sup><a href="#fn1">1</a></sup>，而脚注<sup>[1]</sup>保持可读。</p>
<figure><img src="../images/fig1.png" alt="星图示意 | 局部" /></figure>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
  <image xlink:href="../images/fig2.png" title="轨道剖面" />
</svg>
<p>重复引用同一张图不应重复存盘：</p>
<img src="../images/fig1.png" alt="星图复现" />
</body></html>`),
      },
    ]);

    // 1. 解析器单测
    const parsed = parseBookBytes(richEpub, "physics.epub");
    expect(parsed.images.length).toBe(2);
    const paras = parsed.chapters[0]!.paragraphs;
    expect(paras.some((p) => p.includes("E = mc²"))).toBe(true);
    expect(paras.some((p) => p.includes("H₂O"))).toBe(true);
    expect(paras.some((p) => p.includes("10⁻³¹"))).toBe(true);
    expect(paras.some((p) => p.includes("脚注[1]保持可读"))).toBe(true);
    const img1Token = paras.find((p) => p.includes("星图示意") && p.startsWith("[image:media:"));
    const img2Token = paras.find((p) => p.includes("轨道剖面") && p.startsWith("[image:media:"));
    expect(img1Token).toBeTruthy();
    expect(img2Token).toBeTruthy();
    // alt 中的 "|" 应被清洗，不破坏 token 分隔符
    expect(img1Token?.split("|").length).toBe(2);

    // 2. 全链路：导入落盘 media/、/api/v1/media/:hash 可取、LLM 工具与伴读视口自动转写、reindex 幂等
    const capturedPrompts: string[] = [];
    const { dir, rt, authHeaders, token } = await setupRuntime({
      captureChat: (msg) => capturedPrompts.push(msg),
    });
    try {
      const form = new FormData();
      form.append("file", new File([Buffer.from(richEpub)], "physics.epub", { type: "application/epub+zip" }));
      const importRes = await rt.app.request("/api/v1/hub/items/book/import", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      expect(importRes.status).toBe(201);
      const imported = (await importRes.json()) as { item: { id: string } };
      const bookId = imported.item.id;

      // 校验两张正文插图均以 hub_book_image 落盘且可通过鉴权媒体接口读取
      for (const img of parsed.images) {
        const asset = rt.media.get(img.hash);
        expect(asset).not.toBeNull();
        expect(asset?.origin).toBe("hub_book_image");
        const mediaRes = await rt.app.request(`/api/v1/media/${img.hash}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(mediaRes.status).toBe(200);
        expect(mediaRes.headers.get("content-type")).toContain("image/png");
      }

      // hub.book_read_chapter 应将插图标记转写为 [插图：... (media:...)]
      const toolRes = await rt.registry.invoke(
        "hub.book_read_chapter",
        { item_id: bookId, chapter: 1 },
        {
          turnId: "t-img-1",
          sessionId: "s-img-1",
          mode: "chat",
          touchedMemoryPaths: new Set<string>(),
          expressionCount: 0,
          expressions: [],
        },
      );
      expect(toolRes.ok).toBe(true);
      expect(toolRes.output).toContain("E = mc²");
      expect(toolRes.output).toContain("H₂O");
      expect(toolRes.output).toContain("[插图：星图示意 局部 (media:");
      expect(toolRes.output).toContain("[插图：轨道剖面 (media:");

      // 一起读视口上下文同样转写插图描述
      await rt.app.request("/api/v1/activities/reading/start", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ itemId: bookId, chapterIndex: 1, paraIndex: 1 }),
      });
      await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ content: "看看这张插图" }),
      });
      await rt.waitForIdle(5000);
      expect(capturedPrompts[capturedPrompts.length - 1]).toContain("[插图：星图示意 局部 (media:");

      // reindexBook 异步重建索引且保留插图资产
      const reindexRes = await rt.app.request(`/api/v1/hub/items/${bookId}/book/reindex`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(reindexRes.status).toBe(200);
      expect(rt.media.get(parsed.images[0]!.hash)).not.toBeNull();
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("EPUB 清洗管线回归：alt 含尖括号实体、sup 内含不可映射尖括号或行内插图、重复引用缓存", () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const edgeEpub = buildSyntheticZip([
      { name: "mimetype", data: enc("application/epub+zip"), compress: false },
      {
        name: "META-INF/container.xml",
        data: enc(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`),
      },
      {
        name: "OEBPS/content.opf",
        data: enc(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>清洗边界回归集</dc:title>
  </metadata>
  <manifest>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="fig1" href="images/fig1.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`),
      },
      { name: "OEBPS/images/fig1.png", data: TINY_PNG },
      {
        name: "OEBPS/text/ch1.xhtml",
        data: enc(`<!DOCTYPE html><html><body>
<h1>第一章 边界验证</h1>
<p>条件写作 a &lt; b，上标注释<sup>&lt;注1&gt;</sup>应完整保留。</p>
<p>插图说明含尖括号：<img src="../images/fig1.png" alt="条件 a &lt; b &gt; c &amp; d | 局部" /></p>
<p>上标包裹插图：<sup><img src="../images/fig1.png" alt="行内小图" /></sup>后续文字。</p>
</body></html>`),
      },
      {
        name: "OEBPS/text/ch2.xhtml",
        data: enc(`<!DOCTYPE html><html><body>
<h1>第二章 跨章复用</h1>
<figure><img src="../images/fig1.png" alt="跨章复用图" /></figure>
</body></html>`),
      },
    ]);

    const parsed = parseBookBytes(edgeEpub, "edge.epub");
    // 同路径插图跨章多次引用仅去重存 1 份
    expect(parsed.images.length).toBe(1);
    const ch1Paras = parsed.chapters[0]!.paragraphs;
    expect(ch1Paras.some((p) => p.includes("上标注释<注1>应完整保留"))).toBe(true);

    // alt 含 < / > / & 时不破坏 [image:media:...] 结构且正确还原字符
    const angleImg = ch1Paras.find((p) => p.includes("条件 a < b > c & d 局部"));
    expect(angleImg).toBeTruthy();
    expect(angleImg?.startsWith("[image:media:")).toBe(true);
    expect(angleImg?.endsWith("]")).toBe(true);

    // sup 包裹的 img 仍保持独立段落标记，不黏连进前后正文
    const supImg = ch1Paras.find((p) => p.includes("行内小图"));
    expect(supImg).toBeTruthy();
    expect(supImg?.startsWith("[image:media:")).toBe(true);
    expect(supImg?.endsWith("]")).toBe(true);
    expect(ch1Paras.some((p) => p.includes("后续文字。") && !p.includes("[image:media:"))).toBe(true);

    // 第二章跨章复用同路径插图正常产出标记
    const ch2Paras = parsed.chapters[1]!.paragraphs;
    expect(ch2Paras.some((p) => p.startsWith("[image:media:") && p.includes("跨章复用图"))).toBe(true);
  });

  test("按全书字数加权算进度 + 行内脚注/生僻字/微缩图标不断段", async () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    // 构造一个带合法 PNG 头（24x24）的小图，验证按位图尺寸识别行内微缩图标
    const ICON_24_PNG = new Uint8Array(TINY_PNG);
    new DataView(ICON_24_PNG.buffer).setUint32(16, 24, false);
    new DataView(ICON_24_PNG.buffer).setUint32(20, 24, false);
    // 构造一个带合法 PNG 头（400x300）的大图，验证含 note1.png / iconic-photo 类名的独立插图不被误杀
    const BIG_FIG_PNG = new Uint8Array(TINY_PNG);
    new DataView(BIG_FIG_PNG.buffer).setUint32(16, 400, false);
    new DataView(BIG_FIG_PNG.buffer).setUint32(20, 300, false);

    const longBodyParas = Array.from(
      { length: 20 },
      (_, idx) =>
        `<p>正文第 ${idx + 1} 段：${"阳光斜斜地洒在橱窗上，把街道与行人的影子拉得很长。".repeat(5)}</p>`,
    ).join("\n");

    const epubBytes = buildSyntheticZip([
      { name: "mimetype", data: enc("application/epub+zip"), compress: false },
      {
        name: "META-INF/container.xml",
        data: enc(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`),
      },
      {
        name: "OEBPS/content.opf",
        data: enc(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>字数进度与行内小图回归集</dc:title>
  </metadata>
  <manifest>
    <item id="c1" href="text/c1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="text/c2.xhtml" media-type="application/xhtml+xml"/>
    <item id="c3" href="text/c3.xhtml" media-type="application/xhtml+xml"/>
    <item id="c4" href="text/c4.xhtml" media-type="application/xhtml+xml"/>
    <item id="c5" href="text/c5.xhtml" media-type="application/xhtml+xml"/>
    <item id="note" href="images/note.png" media-type="image/png"/>
    <item id="glyph" href="images/glyph.png" media-type="image/png"/>
    <item id="tiny" href="images/tiny.png" media-type="image/png"/>
    <item id="fig" href="images/fig.png" media-type="image/png"/>
    <item id="note1" href="images/note1.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="c1"/>
    <itemref idref="c2"/>
    <itemref idref="c3"/>
    <itemref idref="c4"/>
    <itemref idref="c5"/>
  </spine>
</package>`),
      },
      { name: "OEBPS/images/note.png", data: ICON_24_PNG },
      { name: "OEBPS/images/glyph.png", data: ICON_24_PNG },
      { name: "OEBPS/images/tiny.png", data: ICON_24_PNG },
      { name: "OEBPS/images/fig.png", data: TINY_PNG },
      { name: "OEBPS/images/note1.png", data: BIG_FIG_PNG },
      { name: "OEBPS/text/c1.xhtml", data: enc("<html><body><p>封面页</p></body></html>") },
      { name: "OEBPS/text/c2.xhtml", data: enc("<html><body><p>版权信息</p></body></html>") },
      { name: "OEBPS/text/c3.xhtml", data: enc("<html><body><p>制作说明</p></body></html>") },
      { name: "OEBPS/text/c4.xhtml", data: enc("<html><body><p>简短题记。</p></body></html>") },
      {
        name: "OEBPS/text/c5.xhtml",
        data: enc(`<!DOCTYPE html><html><body>
<h1>第一部</h1>
<p>橱窗外阳光明亮<a class="duokan-footnote" epub:type="noteref" href="#fn1"><img src="../images/note.png" alt="note" class="duokan-footnote-icon"/></a>。</p>
<p>山乡圪<img src="../images/glyph.png" alt="01" class="kindle-cn-inline-character"/>里的晚风很轻。</p>
<p>句中无类名小图标<img src="../images/tiny.png" alt="" />不断段。</p>
<figure><img src="../images/fig.png" alt="独立大图插图" /></figure>
<figure><img src="../images/note1.png" class="iconic-photo" alt="乐谱音符示意" /></figure>
${longBodyParas}
</body></html>`),
      },
    ]);

    // 1. 解析器校验：行内脚注、生僻字图、24x24 微缩图标均不拆段、不产生孤立句号、不污染 images 资产池
    const parsed = parseBookBytes(epubBytes, "weighted.epub");
    const ch5Paras = parsed.chapters[4]!.paragraphs;
    expect(ch5Paras.some((p) => p === "橱窗外阳光明亮[注]。")).toBe(true);
    expect(ch5Paras.some((p) => p === "山乡圪[字]里的晚风很轻。")).toBe(true);
    expect(ch5Paras.some((p) => p === "句中无类名小图标[图]不断段。")).toBe(true);
    expect(ch5Paras.some((p) => p === "。")).toBe(false);
    // 仅独立大图插图 fig.png 与 note1.png（含 iconic-photo 类名且 400x300）入库
    expect(parsed.images.length).toBe(2);
    expect(ch5Paras.some((p) => p.startsWith("[image:media:") && p.includes("独立大图插图"))).toBe(true);
    expect(ch5Paras.some((p) => p.startsWith("[image:media:") && p.includes("乐谱音符示意"))).toBe(true);

    // 2. 服务端进度标签校验：前 4 章合计不到 20 字，第 5 章开头不应被算成 80%
    const { dir, rt, authHeaders } = await setupRuntime();
    try {
      const imported = await rt.hub.importBookFile({
        bytes: epubBytes,
        filename: "weighted.epub",
      });
      const bookId = imported.item.id;

      const part = rt.hub.upsertParticipant(bookId, "user", {
        status: "doing",
        chapter: 5,
        para: 0,
      });
      expect(part.progressLabel).toBe("第 5 章 · 1%");

      // 一起读会话同样按字数加权汇报进度
      const startRes = await rt.app.request("/api/v1/activities/reading/start", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ itemId: bookId, chapterIndex: 5, paraIndex: 0 }),
      });
      expect(startRes.status).toBe(200);
      const startData = (await startRes.json()) as { session: { metadata: { progressLabel: string } } };
      expect(startData.session.metadata.progressLabel).toBe("第 5 章 · 1%");

      // 无正文纸质书仍优雅回退
      const paper = rt.hub.createItem({ kind: "book", title: "纸质手记", status: "doing" });
      const paperPart = rt.hub.upsertParticipant(paper.item.id, "user", {
        status: "doing",
        chapter: 2,
      });
      expect(paperPart.progressLabel).toBe("第 2 章");
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("EPUB2 嵌套 navPoint 不吞首个子标题 + alt=\"alt\" 行内字图转 [字]", () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const epubBytes = buildSyntheticZip([
      { name: "mimetype", data: enc("application/epub+zip"), compress: false },
      {
        name: "META-INF/container.xml",
        data: enc(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`),
      },
      {
        name: "OEBPS/content.opf",
        data: enc(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>嵌套目录回归样本</dc:title>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="p1" href="Text/part1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="g1" href="Images/glyph.png" media-type="image/png"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="p1"/>
    <itemref idref="c1"/>
  </spine>
</package>`),
      },
      {
        name: "OEBPS/toc.ncx",
        data: enc(`<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="np-1" playOrder="1">
      <navLabel><text>卷一</text></navLabel>
      <content src="Text/part1.xhtml"/>
      <navPoint id="np-2" playOrder="2">
        <navLabel><text>第一部</text></navLabel>
        <content src="Text/ch1.xhtml#s1"/>
        <navPoint id="np-3" playOrder="3">
          <navLabel><text>一</text></navLabel>
          <content src="Text/ch1.xhtml#s1-1"/>
        </navPoint>
        <navPoint id="np-4" playOrder="4">
          <navLabel><text>二</text></navLabel>
          <content src="Text/ch1.xhtml#s1-2"/>
        </navPoint>
      </navPoint>
    </navPoint>
  </navMap>
</ncx>`),
      },
      { name: "OEBPS/Images/glyph.png", data: TINY_PNG },
      { name: "OEBPS/Text/part1.xhtml", data: enc("<html><body><h1>卷一</h1></body></html>") },
      {
        name: "OEBPS/Text/ch1.xhtml",
        data: enc(`<html><body>
<h2 id="s1">第一部</h2>
<h3 id="s1-1">一</h3>
<p>每月所得可以<img src="../Images/glyph.png" alt="alt" class="kindle-cn-inline-character"/>口。</p>
<h3 id="s1-2">二</h3>
<p>次日微风吹过院子。</p>
</body></html>`),
      },
    ]);

    const parsed = parseBookBytes(epubBytes, "nested-ncx.epub");
    expect(parsed.chapters[0]!.title).toBe("卷一");
    expect(parsed.chapters[0]!.depth).toBe(0);
    // 嵌套 navPoint 不应吞掉 "第一部" 而误取 "二"，且正确保留层级 depth = 1
    expect(parsed.chapters[1]!.title).toBe("第一部");
    expect(parsed.chapters[1]!.depth).toBe(1);
    expect(parsed.chapters[1]!.paragraphs.some((p) => p === "每月所得可以[字]口。")).toBe(true);
    expect(parsed.images.length).toBe(0);
  });

  test("书房批注锚点标签统一：同一章/段忽略自定义 anchor_label，用户与 resident 显示完全一致", async () => {
    const { dir, rt } = await setupRuntime();
    try {
      const imported = await rt.hub.importBookFile({
        bytes: buildSyntheticEpub(),
        filename: "same-anchor.epub",
      });
      const bookId = imported.item.id;
      const toolCtx = {
        turnId: "t-anchor-1",
        sessionId: "s-anchor-1",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };

      const userNote = rt.hub.addNote(bookId, "user", {
        body: "用户批注",
        quoteText: "跃迁结束后，整片星区安静得能听见冷却泵的低鸣。",
        chapter: 2,
        para: 1,
      });
      expect(userNote.anchorLabel).toBe("第 2 章 · 第 2 段");

      const residentRes = await rt.registry.invoke(
        "hub.add_note",
        {
          item_id: bookId,
          body: "resident 批注",
          note_type: "excerpt",
          quote_text: "跃迁结束后，整片星区安静得能听见冷却泵的低鸣。",
          chapter: 2,
          para: 1,
          anchor_label: "第二章 · 自定义吐槽标题",
        },
        toolCtx,
      );
      expect(residentRes.ok).toBe(true);
      expect(residentRes.output).toContain("第 2 章 · 第 2 段");

      const para0Note = rt.hub.addNote(bookId, "user", {
        body: "首段批注",
        quoteText: "第二章首段原句",
        chapter: 2,
        para: 0,
      });
      expect(para0Note.anchorLabel).toBe("第 2 章 · 第 1 段");

      const chapterOnlyNote = rt.hub.addNote(bookId, "resident", {
        body: "整章批注",
        quoteText: "第二章关键原句",
        chapter: 2,
        anchorLabel: "自定义整章标题",
      });
      expect(chapterOnlyNote.anchorLabel).toBe("第 2 章");

      const updatedUserNote = rt.hub.updateNote(bookId, userNote.id, "user", {
        anchorLabel: "第2章 第2段 自定义尾巴",
      });
      expect(updatedUserNote.anchorLabel).toBe("第 2 章 · 第 2 段");
      expect(updatedUserNote.anchorOrder).toBe(200_001);

      const detail = rt.hub.getItemDetail(bookId, "resident");
      const sameParaNotes = detail.notes.filter((n) => n.anchorOrder === 200_001);
      expect(sameParaNotes.length).toBe(2);
      expect(sameParaNotes.map((n) => n.anchorLabel)).toEqual([
        "第 2 章 · 第 2 段",
        "第 2 章 · 第 2 段",
      ]);
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("章节注释解析（章末独立段、同段拼接、跨章《注释》回退）与 hub.add_note 默认 note", async () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const footnoteEpub = buildSyntheticZip([
      { name: "mimetype", data: enc("application/epub+zip"), compress: false },
      {
        name: "META-INF/container.xml",
        data: enc(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`),
      },
      {
        name: "OEBPS/content.opf",
        data: enc(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>带注释示例</dc:title>
  </metadata>
  <manifest>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch3" href="text/ch3.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
    <itemref idref="ch3"/>
  </spine>
</package>`),
      },
      {
        name: "OEBPS/text/ch1.xhtml",
        data: enc(`<!DOCTYPE html><html><body>
<h1>第一章 画廊</h1>
<p>他谈到了委拉斯凯兹[1]和格列柯[2]的画作，以及另一位大师[3]。</p>
<p>[1]迪埃戈·罗德里盖斯·德·西尔瓦·委拉斯凯兹（1599—1660），西班牙画家。[2]埃尔·格列柯（1541？—1614？），参见注释[3]的背景。</p>
<p>[3]第一行说明。<br/>第二行补充。</p>
</body></html>`),
      },
      {
        name: "OEBPS/text/ch2.xhtml",
        data: enc(`<!DOCTYPE html><html><body>
<h1>第二章 跨章引用</h1>
<p>这里引用了全书尾注[1]和[2]的内容。</p>
</body></html>`),
      },
      {
        name: "OEBPS/text/ch3.xhtml",
        data: enc(`<!DOCTYPE html><html><body>
<h1>注释</h1>
<p>[1]这是放在书末独立注释章中的第一条解释。<br/>[2]同一段内由换行分隔的第二条解释。</p>
</body></html>`),
      },
    ]);

    const { dir, rt, authHeaders } = await setupRuntime();
    try {
      const imported = await rt.hub.importBookFile({
        bytes: footnoteEpub,
        filename: "footnotes.epub",
      });
      const bookId = imported.item.id;

      // 1. 同章同段拼接、注释内交叉引用 [3] 不误切、以及含 <br/> 换行的注释段均正确解析
      const ch1Res = await rt.app.request(`/api/v1/hub/items/${bookId}/book/chapters/1`, {
        headers: authHeaders,
      });
      expect(ch1Res.status).toBe(200);
      const ch1 = (await ch1Res.json()) as { footnotes?: Record<string, string> };
      expect(ch1.footnotes?.["1"]).toBe(
        "迪埃戈·罗德里盖斯·德·西尔瓦·委拉斯凯兹（1599—1660），西班牙画家。",
      );
      expect(ch1.footnotes?.["2"]).toBe("埃尔·格列柯（1541？—1614？），参见注释[3]的背景。");
      expect(ch1.footnotes?.["3"]).toBe("第一行说明。\n第二行补充。");

      // 2. 正文有 [1]/[2] 但本章无定义时，自动回退到独立「注释」章解析（含 <br/> 换行拆分）
      const ch2Res = await rt.app.request(`/api/v1/hub/items/${bookId}/book/chapters/2`, {
        headers: authHeaders,
      });
      expect(ch2Res.status).toBe(200);
      const ch2 = (await ch2Res.json()) as { footnotes?: Record<string, string> };
      expect(ch2.footnotes?.["1"]).toBe("这是放在书末独立注释章中的第一条解释。");
      expect(ch2.footnotes?.["2"]).toBe("同一段内由换行分隔的第二条解释。");

      // 3. hub.add_note 带 quote_text 但不传 note_type 时默认记为批注 (note)
      const addRes = await rt.registry.invoke(
        "hub.add_note",
        {
          item_id: bookId,
          body: "这段画廊描写很有意思。",
          quote_text: "他谈到了委拉斯凯兹[1]和格列柯[2]的画作。",
          chapter: 1,
          para: 0,
        },
        {
          turnId: "t-fn-1",
          sessionId: "s-fn-1",
          mode: "chat",
          touchedMemoryPaths: new Set<string>(),
          expressionCount: 0,
          expressions: [],
        },
      );
      expect(addRes.ok).toBe(true);
      const detail = rt.hub.getItemDetail(bookId, "resident");
      expect(detail.notes[0]?.noteType).toBe("note");
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("hub.book_toc / hub.book_read_chapter 与共读上下文展示关联长线笔记", async () => {
    const { dir, rt } = await setupRuntime();
    try {
      // 1. 电子书：包含多段文本用于测试 offset_para=0 与 offset_para>0
      const txtContent = [
        "第一章 初入迷宫",
        "第一段：这是一段很长很长的开篇段落，用来测试分页读取时关联笔记只在章首出现一次。".repeat(8),
        "第二段：这是第二段正文，继续推进剧情，用来触发第二页切片。".repeat(8),
      ].join("\n\n");
      const imported = await rt.hub.importBookFile({
        bytes: Buffer.from(txtContent, "utf8"),
        filename: "labyrinth.txt",
      });
      const bookId = imported.item.id;
      rt.hub.setMemoryThreadPath(bookId, "threads/labyrinth-notes.md");

      const toolCtx = {
        turnId: "t-book-link",
        sessionId: "s-book-link",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };

      // 文件尚不存在时 hub.book_toc 展示存活提示
      const tocMissing = await rt.registry.invoke("hub.book_toc", { item_id: bookId }, toolCtx);
      expect(tocMissing.ok).toBe(true);
      expect(tocMissing.output).toContain("关联笔记：threads/labyrinth-notes.md（文件当前不存在，可能已移动或归档）");

      // 建好文件后 hub.book_toc 干净展示路径
      await fs.mkdir(path.join(dir, "memory", "threads"), { recursive: true });
      await fs.writeFile(
        path.join(dir, "memory", "threads", "labyrinth-notes.md"),
        "# 迷宫读书笔记\n",
        "utf8",
      );
      const tocAlive = await rt.registry.invoke("hub.book_toc", { item_id: bookId }, toolCtx);
      expect(tocAlive.ok).toBe(true);
      expect(tocAlive.output).toContain("关联笔记：threads/labyrinth-notes.md");
      expect(tocAlive.output).not.toContain("文件当前不存在");

      // hub.book_read_chapter offset_para=0 展示关联笔记；offset_para=1 不重复展示
      const chFirst = await rt.registry.invoke(
        "hub.book_read_chapter",
        { item_id: bookId, chapter: 1, offset_para: 0, max_chars: 500 },
        toolCtx,
      );
      expect(chFirst.ok).toBe(true);
      expect(chFirst.output).toContain("关联笔记：threads/labyrinth-notes.md");

      const chSecond = await rt.registry.invoke(
        "hub.book_read_chapter",
        { item_id: bookId, chapter: 1, offset_para: 1, max_chars: 500 },
        toolCtx,
      );
      expect(chSecond.ok).toBe(true);
      expect(chSecond.output).not.toContain("关联笔记：");

      // 2. 共读上下文：电子书分支
      rt.reading.start({ itemId: bookId, chapterIndex: 1, paraIndex: 0 });
      const ebookCtx = await rt.reading.getActiveTurnContext({ mode: "chat", consume: false });
      expect(ebookCtx).not.toBeNull();
      expect(ebookCtx!.promptBlock).toContain("关联长线笔记：threads/labyrinth-notes.md");
      rt.reading.end();

      // 3. 共读上下文：纸质书（无电子书正文）分支
      const paper = rt.hub.createItem({
        kind: "book",
        title: "纸质大部头",
        createdBy: "user",
        status: "doing",
        memoryThreadPath: "threads/paper-notes.md",
      });
      rt.reading.start({ itemId: paper.item.id, chapterIndex: 3, paraIndex: 0 });
      const paperCtx = await rt.reading.getActiveTurnContext({ mode: "chat", consume: false });
      expect(paperCtx).not.toBeNull();
      expect(paperCtx!.promptBlock).toContain("关联长线笔记：threads/paper-notes.md（文件当前不存在，可能已移动或归档）");
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("书房书内关键词搜索：跨章命中、跳过插图标记、截断上限与空查询", async () => {
    const { dir, rt, authHeaders } = await setupRuntime();
    try {
      const imported = await rt.hub.importBookFile({
        bytes: buildSyntheticEpub(),
        filename: "search-demo.epub",
      });
      const bookId = imported.item.id;

      // 1. 跨章关键词命中（第一章含「星港」，第二章含「星区」）
      const res = await rt.app.request(
        `/api/v1/hub/items/${bookId}/book/search?q=${encodeURIComponent("星")}`,
        { headers: authHeaders },
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        itemId: string;
        query: string;
        totalMatches: number;
        truncated: boolean;
        hits: Array<{
          chapterIndex: number;
          chapterTitle: string;
          paraIndex: number;
          snippet: string;
          matchStart: number;
          matchLength: number;
        }>;
      };
      expect(data.itemId).toBe(bookId);
      expect(data.query).toBe("星");
      expect(data.totalMatches).toBe(2);
      expect(data.truncated).toBe(false);
      expect(data.hits.length).toBe(2);
      expect(data.hits[0]!.chapterIndex).toBe(1);
      expect(data.hits[0]!.chapterTitle).toBe("第一章 启程的雨夜");
      expect(data.hits[0]!.snippet.slice(data.hits[0]!.matchStart, data.hits[0]!.matchStart + data.hits[0]!.matchLength)).toBe("星");
      expect(data.hits[1]!.chapterIndex).toBe(2);
      expect(data.hits[1]!.chapterTitle).toBe("第二章 轨道灯塔");

      // 2. limit 截断
      const limitedRes = await rt.app.request(
        `/api/v1/hub/items/${bookId}/book/search?q=${encodeURIComponent("星")}&limit=1`,
        { headers: authHeaders },
      );
      expect(limitedRes.status).toBe(200);
      const limitedData = (await limitedRes.json()) as { totalMatches: number; truncated: boolean; hits: unknown[] };
      expect(limitedData.totalMatches).toBe(2);
      expect(limitedData.truncated).toBe(true);
      expect(limitedData.hits.length).toBe(1);

      // 3. 空查询返回空结果
      const emptyRes = await rt.app.request(`/api/v1/hub/items/${bookId}/book/search?q=   `, {
        headers: authHeaders,
      });
      expect(emptyRes.status).toBe(200);
      const emptyData = (await emptyRes.json()) as { totalMatches: number; hits: unknown[] };
      expect(emptyData.totalMatches).toBe(0);
      expect(emptyData.hits.length).toBe(0);

      // 4. 跳过 [image:media:...] 插图占位段
      const enc = (s: string) => new TextEncoder().encode(s);
      const imgEpub = buildSyntheticZip([
        { name: "mimetype", data: enc("application/epub+zip"), compress: false },
        {
          name: "META-INF/container.xml",
          data: enc(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`),
        },
        {
          name: "OEBPS/content.opf",
          data: enc(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>带图搜索测试</dc:title></metadata>
  <manifest>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="fig1" href="images/fig1.png" media-type="image/png"/>
  </manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`),
        },
        { name: "OEBPS/images/fig1.png", data: TINY_PNG },
        {
          name: "OEBPS/text/ch1.xhtml",
          data: enc(`<html><body><h1>第一章</h1><figure><img src="../images/fig1.png" alt="插图说明"/></figure><p>纯正文不包含 media 关键字。</p></body></html>`),
        },
      ]);
      const imgBook = await rt.hub.importBookFile({ bytes: imgEpub, filename: "img-search.epub" });
      const skipRes = await rt.app.request(
        `/api/v1/hub/items/${imgBook.item.id}/book/search?q=image:media`,
        { headers: authHeaders },
      );
      expect(skipRes.status).toBe(200);
      const skipData = (await skipRes.json()) as { totalMatches: number; hits: unknown[] };
      expect(skipData.totalMatches).toBe(0);
      expect(skipData.hits.length).toBe(0);

      // 5. 同段多次命中、Unicode 大小写、emoji 代理对边界安全与超长关键词 400 校验
      const edgeEpub = buildSyntheticZip([
        { name: "mimetype", data: enc("application/epub+zip"), compress: false },
        {
          name: "META-INF/container.xml",
          data: enc(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`),
        },
        {
          name: "OEBPS/content.opf",
          data: enc(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>边界搜索测试</dc:title></metadata>
  <manifest><item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`),
        },
        {
          name: "OEBPS/text/ch1.xhtml",
          data: enc(
            `<html><body><h1>第一章</h1><p>灯塔守望者看着远方灯塔，在暴风雨里点亮第三座灯塔。</p><p>前缀填充一二三四五六七八九十一二三四五六七八九十🚀目标词在这里继续填充。</p><p>文本里包含 İ 与 I 字母，测试 Unicode 匹配。</p><p>[image:media:not-a-hash] 普通正文仍可搜索。</p></body></html>`,
          ),
        },
      ]);
      const edgeBook = await rt.hub.importBookFile({ bytes: edgeEpub, filename: "edge-search.epub" });

      const multiRes = await rt.app.request(
        `/api/v1/hub/items/${edgeBook.item.id}/book/search?q=${encodeURIComponent("灯塔")}`,
        { headers: authHeaders },
      );
      expect(multiRes.status).toBe(200);
      const multiData = (await multiRes.json()) as {
        totalMatches: number;
        hits: Array<{ snippet: string; matchStart: number; matchLength: number }>;
      };
      expect(multiData.totalMatches).toBe(3);
      expect(multiData.hits.length).toBe(3);
      for (const h of multiData.hits) {
        expect(h.snippet.slice(h.matchStart, h.matchStart + h.matchLength)).toBe("灯塔");
      }

      const emojiRes = await rt.app.request(
        `/api/v1/hub/items/${edgeBook.item.id}/book/search?q=${encodeURIComponent("目标词")}`,
        { headers: authHeaders },
      );
      expect(emojiRes.status).toBe(200);
      const emojiData = (await emojiRes.json()) as {
        hits: Array<{ snippet: string; matchStart: number; matchLength: number }>;
      };
      expect(emojiData.hits.length).toBe(1);
      const emojiHit = emojiData.hits[0]!;
      expect(emojiHit.snippet.slice(emojiHit.matchStart, emojiHit.matchStart + emojiHit.matchLength)).toBe("目标词");
      // 不能存在未配对的 UTF-16 孤立代理码元
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emojiHit.snippet)).toBe(false);

      const unicodeRes = await rt.app.request(
        `/api/v1/hub/items/${edgeBook.item.id}/book/search?q=${encodeURIComponent("İ")}`,
        { headers: authHeaders },
      );
      expect(unicodeRes.status).toBe(200);
      const unicodeData = (await unicodeRes.json()) as {
        totalMatches: number;
        hits: Array<{ snippet: string; matchStart: number; matchLength: number }>;
      };
      expect(unicodeData.totalMatches).toBeGreaterThanOrEqual(1);
      expect(
        unicodeData.hits[0]!.snippet.slice(
          unicodeData.hits[0]!.matchStart,
          unicodeData.hits[0]!.matchStart + unicodeData.hits[0]!.matchLength,
        ),
      ).toBe("İ");

      const literalRes = await rt.app.request(
        `/api/v1/hub/items/${edgeBook.item.id}/book/search?q=${encodeURIComponent("not-a-hash")}`,
        { headers: authHeaders },
      );
      expect(literalRes.status).toBe(200);
      const literalData = (await literalRes.json()) as { totalMatches: number };
      expect(literalData.totalMatches).toBe(1);

      const tooLongRes = await rt.app.request(
        `/api/v1/hub/items/${edgeBook.item.id}/book/search?q=${encodeURIComponent("长".repeat(201))}`,
        { headers: authHeaders },
      );
      expect(tooLongRes.status).toBe(400);
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("EPUB 同文件 #fragment 目录保留、短插页自动合并与重索引批注按引文无损重锚", async () => {
    const { dir, rt } = await setupRuntime();
    try {
      const enc = (s: string) => new TextEncoder().encode(s);
      const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;
      const opfXml = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>合集测试书</dc:title>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="c1" href="part1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="dedication.xhtml" media-type="application/xhtml+xml"/>
    <item id="c3" href="part2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="c1"/>
    <itemref idref="c2"/>
    <itemref idref="c3"/>
  </spine>
</package>`;
      const ncxXml = `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>
    <navPoint id="np1" playOrder="1">
      <navLabel><text>第一部</text></navLabel>
      <content src="part1.xhtml#P1"/>
      <navPoint id="np1_1" playOrder="2">
        <navLabel><text>一</text></navLabel>
        <content src="part1.xhtml#S1"/>
      </navPoint>
    </navPoint>
    <navPoint id="np2" playOrder="3">
      <navLabel><text>第二部</text></navLabel>
      <content src="part2.xhtml"/>
    </navPoint>
  </navMap>
</ncx>`;
      const part1Html = `<html><body>
        <h2 id="P1">第一部</h2>
        <p id="S1">一</p>
        <p>今天天气很好，海风吹过窗台。</p>
        <p>另一段用来测试批注自动吸附到正确段落的原句。</p>
      </body></html>`;
      const dedicationHtml = `<html><body>
        <p>献给远方的老朋友。</p>
      </body></html>`;
      const part2Html = `<html><body>
        <h2>第二部</h2>
        <p>荒诞世界里的清醒与反抗从这里开始。</p>
      </body></html>`;

      const epubBytes = buildSyntheticZip([
        { name: "META-INF/container.xml", data: enc(containerXml) },
        { name: "OEBPS/content.opf", data: enc(opfXml) },
        { name: "OEBPS/toc.ncx", data: enc(ncxXml) },
        { name: "OEBPS/part1.xhtml", data: enc(part1Html) },
        { name: "OEBPS/dedication.xhtml", data: enc(dedicationHtml) },
        { name: "OEBPS/part2.xhtml", data: enc(part2Html) },
      ]);

      const imported = await rt.hub.importBookFile({
        bytes: epubBytes,
        filename: "collection.epub",
      });

      const toc = rt.hub.getBookToc(imported.item.id);
      // dedication.xhtml 应被并入第 1 章，全书仅 2 章而非 3 章
      expect(toc.chapterCount).toBe(2);
      expect(toc.chapters.map((c) => c.title)).toEqual(["第一部", "第二部"]);
      const ch1 = rt.hub.getBookChapter(imported.item.id, 1, "user");
      expect(ch1.paragraphs.some((p) => p.includes("献给远方的老朋友"))).toBe(true);

      // tocEntries 保留同文件 #fragment 子条目「一」，且精准定位到 paraIndex = 1
      expect(toc.tocEntries).toEqual([
        { title: "第一部", chapterIndex: 1, paraIndex: 0, depth: 0 },
        { title: "一", chapterIndex: 1, paraIndex: 1, depth: 1 },
        { title: "第二部", chapterIndex: 2, paraIndex: 0, depth: 0 },
      ]);

      // 1. 写入批注时故意传偏 1 段的 para，应按 quoteText 自动吸附到真正包含该句的段落（第 1 章第 3 段 -> paraIndex 3）
      const snappedNote = rt.hub.addNote(imported.item.id, "user", {
        body: "测试写入自动吸附",
        quoteText: "测试批注自动吸附到正确段落的原句",
        chapter: 1,
        para: 2,
      });
      expect(snappedNote.anchorOrder).toBe(100_003);
      expect(snappedNote.anchorLabel).toBe("第 1 章 · 第 4 段");

      // 2. 模拟旧数据坐标漂移（把原本在 ch2 para1 的批注人为改成错位的 ch3 para9），重索引后应按 quote_text 无损重锚回 ch2 para1
      const driftingNote = rt.hub.addNote(imported.item.id, "resident", {
        body: "这段写得极好",
        quoteText: "荒诞世界里的清醒与反抗从这里开始",
        chapter: 2,
        para: 1,
      });
      rt.db
        .query("UPDATE hub_notes SET anchor_order = ?, anchor_label = ? WHERE id = ?")
        .run(300_009, "第 3 章 · 第 10 段", driftingNote.id);

      await rt.hub.reindexBook(imported.item.id);
      const afterReindex = rt.hub.getBookChapter(imported.item.id, 2, "resident");
      const reanchored = afterReindex.notes.find((n) => n.id === driftingNote.id);
      expect(reanchored).toBeDefined();
      expect(reanchored?.anchorOrder).toBe(200_001);
      expect(reanchored?.anchorLabel).toBe("第 2 章 · 第 2 段");
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("双游标最远进度：往回翻退出重进后已解锁批注不会重锁，且 TOC 返回未读提示列表", async () => {
    const { dir, rt } = await setupRuntime();
    try {
      const textContent = [
        "第一章 开始",
        "第一章第一段内容。",
        "",
        "第二章 中途",
        "第二章第一段内容，有重要伏笔。",
        "",
        "第三章 后半",
        "第三章第一段内容，已经读到这里。",
      ].join("\n");
      const imported = await rt.hub.importBookFile({
        bytes: new TextEncoder().encode(textContent),
        filename: "dual.txt",
        title: "双游标测试书",
      });

      // Resident 在第 2 章留一条带防剧透保护的批注
      const resNote = rt.hub.addNote(imported.item.id, "resident", {
        body: "第 2 章伏笔解析",
        quoteText: "第二章第一段内容",
        chapter: 2,
        para: 0,
        spoilerGuard: true,
      });

      // 用户先读到第 3 章（解锁第 2 章批注）
      const p3 = rt.hub.upsertParticipant(imported.item.id, "user", {
        status: "doing",
        chapter: 3,
        para: 0,
      });
      expect(p3.progressValue).toBe(300_000);
      expect(p3.furthestProgressValue).toBe(300_000);

      // 用户往回翻到第 1 章并退出保存
      const p1 = rt.hub.upsertParticipant(imported.item.id, "user", {
        status: "doing",
        chapter: 1,
        para: 0,
      });
      expect(p1.progressValue).toBe(100_000);
      expect(p1.furthestProgressValue).toBe(300_000);

      // 再次查看第 2 章时，先前解锁的批注不应重新被锁
      const ch2 = rt.hub.getBookChapter(imported.item.id, 2, "user");
      const found = ch2.notes.find((n) => n.id === resNote.id);
      expect(found).toBeDefined();
      expect(found?.locked).toBe(false);

      // TOC 应返回 recentNoteHints（供批注栏未读入口与目录/进度条微点渲染）
      const toc = rt.hub.getBookToc(imported.item.id);
      expect(toc.recentNoteHints?.some((h) => h.noteId === resNote.id)).toBe(true);

      // 边界 1：同时传 chapter: 3 与 progressValue: 0 不应写脏 furthestProgressValue
      const pMixed = rt.hub.upsertParticipant(imported.item.id, "user", {
        status: "doing",
        chapter: 3,
        para: 0,
        progressValue: 0,
      });
      expect(pMixed.progressValue).toBe(300_000);
      expect(pMixed.furthestProgressValue).toBe(300_000);
      const rawMixed = rt.db
        .query("SELECT furthest_progress_value FROM hub_participants WHERE item_id = ? AND actor = 'user'")
        .get(imported.item.id) as { furthest_progress_value: number };
      expect(rawMixed.furthest_progress_value).toBe(300_000);

      // 边界 2：doing 状态下显式传 { chapter: 0, para: 0 } 应清零 furthestProgressValue
      const pClearChap = rt.hub.upsertParticipant(imported.item.id, "user", {
        status: "doing",
        chapter: 0,
        para: 0,
      });
      expect(pClearChap.progressValue).toBe(0);
      expect(pClearChap.furthestProgressValue).toBe(0);

      // 边界 3：doing 状态下显式传 { progressLabel: "" } 应清零 furthestProgressValue
      rt.hub.upsertParticipant(imported.item.id, "user", { status: "doing", chapter: 3, para: 0 });
      const pClearLabel = rt.hub.upsertParticipant(imported.item.id, "user", {
        status: "doing",
        progressLabel: "",
      });
      expect(pClearLabel.progressValue).toBe(0);
      expect(pClearLabel.furthestProgressValue).toBe(0);

      // 边界 4：status="want" + progressLabel: null 应清零 furthestProgressValue
      rt.hub.upsertParticipant(imported.item.id, "user", { status: "doing", chapter: 3, para: 0 });
      const pClearWant = rt.hub.upsertParticipant(imported.item.id, "user", {
        status: "want",
        progressLabel: null,
      });
      expect(pClearWant.progressValue).toBe(0);
      expect(pClearWant.furthestProgressValue).toBe(0);

      // 边界 5：doing 状态下传入非空但无法解析出章号的 progressLabel（如「序章」）不应误清 furthestProgressValue
      rt.hub.upsertParticipant(imported.item.id, "user", { status: "doing", chapter: 3, para: 0 });
      const pUnparsedLabel = rt.hub.upsertParticipant(imported.item.id, "user", {
        status: "doing",
        progressLabel: "序章",
      });
      expect(pUnparsedLabel.progressValue).toBe(0);
      expect(pUnparsedLabel.furthestProgressValue).toBe(300_000);
      const ch2AfterUnparsed = rt.hub.getBookChapter(imported.item.id, 2, "user");
      expect(ch2AfterUnparsed.notes.find((n) => n.id === resNote.id)?.locked).toBe(false);

      // buildDelta 与 getPulseSignals：resident 读到第 3 章又翻回第 1 章时，第 2 章的用户批注仍应识别为已读区间
      rt.hub.upsertParticipant(imported.item.id, "resident", { status: "doing", chapter: 3, para: 0 });
      rt.hub.upsertParticipant(imported.item.id, "resident", { status: "doing", chapter: 1, para: 0 });
      const userNote = rt.hub.addNote(imported.item.id, "user", {
        body: "第 2 章这里前后呼应太妙了",
        quoteText: "第二章第一段内容",
        chapter: 2,
        para: 0,
        spoilerGuard: true,
      });
      const sinceMs = userNote.updatedAt - 1;
      const delta = rt.hub.buildDelta(sinceMs);
      expect(delta.lines.join("\n")).toContain("你读过的第 2 章");
      const signals = rt.hub.getPulseSignals(sinceMs);
      expect(signals.some((s) => s.includes("你读过的 第 2 章"))).toBe(true);

      // mergeItems 同单位合并（影视条目）应保留两张卡中更大的 furthestProgressValue
      const scrTarget = rt.hub.createItem({ kind: "screen", title: "双游标合并主片", createdBy: "user" });
      const scrSource = rt.hub.createItem({ kind: "screen", title: "双游标合并副片", createdBy: "user" });
      rt.hub.upsertParticipant(scrTarget.item.id, "user", { status: "doing", season: 1, episode: 2 });
      rt.hub.upsertParticipant(scrSource.item.id, "user", { status: "doing", season: 1, episode: 5 });
      rt.hub.upsertParticipant(scrSource.item.id, "user", { status: "doing", season: 1, episode: 1 });
      const merged = rt.hub.mergeItems(scrTarget.item.id, { sourceItemId: scrSource.item.id });
      expect(merged.detail.participants.user?.progressValue).toBe(1_020_000);
      expect(merged.detail.participants.user?.furthestProgressValue).toBe(1_050_000);
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
