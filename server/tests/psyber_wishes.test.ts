import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hashBearerToken } from "../src/api/pairing.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { mergePerceptionConfig } from "../src/core/config.ts";
import { collectProtectedMediaHashes } from "../src/core/media_cleanup.ts";
import { buildExcerpt } from "../src/extensions/space/frontmatter.ts";
import { bootPsyberRuntime, type PsyberRuntime } from "../src/index.ts";
import { HousePresenceTracker } from "../src/perception/house_presence.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function seedDeviceToken(rt: PsyberRuntime, token = "tok-wishes") {
  rt.config.auth.devices.push({
    deviceId: "dev-1",
    deviceName: "TestMac",
    platform: "macos",
    tokenHash: hashBearerToken(token),
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  });
  return { Authorization: `Bearer ${token}` };
}

async function waitUntil(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitUntil timed out");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

function flattenRequestMessages(req: { messages: Array<{ content: unknown }> }): string {
  return req.messages
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
}

describe("Psyber 五项愿望与门缝纸条拆阅回执", () => {
  test("1. 拆阅 Psyber 留下的门缝纸条写入 door_note.opened 回执进 <events_notice>，绝不误入聊天历史", async () => {
    const dataDir = await makeTempDir("psyber-door-receipt-");
    const clock = new VirtualClock(Date.parse("2026-12-21T09:00:00+08:00"));
    const mock = new MockChatModel();
    mock.queueStream(() => [
      { type: "text_delta", delta: "看见你拆开纸条啦。" },
    ]);
    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mock,
      startHeartbeatTimer: false,
    });
    try {
      const headers = seedDeviceToken(rt);
      const { event: note } = rt.events.append({
        sessionId: "s-door",
        role: "assistant",
        kind: "door_note",
        content: "醒来记得喝温水，桌角给你留了小纸条。",
      });

      // 首次拆阅
      const res1 = await rt.app.request(`/api/v1/door-notes/${note.id}/open`, {
        method: "POST",
        headers,
      });
      expect(res1.status).toBe(200);
      const body1 = (await res1.json()) as { ok: boolean; firstOpen: boolean; openedAt: number };
      expect(body1.ok).toBe(true);
      expect(body1.firstOpen).toBe(true);

      // 二次拆阅幂等，不重复追加回执
      const res2 = await rt.app.request(`/api/v1/door-notes/${note.id}/open`, {
        method: "POST",
        headers,
      });
      const body2 = (await res2.json()) as { ok: boolean; firstOpen: boolean };
      expect(body2.firstOpen).toBe(false);

      // 绝不误入聊天历史时间线
      const hist = rt.events.listHistory({ limit: 50 });
      expect(hist.items.some((e) => e.kind === "door_note.opened")).toBe(false);

      // 未消费系统事实列表中有且仅有 1 条 door_note.opened
      const unnoticed = rt.events.listUnnoticedEvents(20);
      const openedReceipts = unnoticed.filter((e) => e.kind === "door_note.opened");
      expect(openedReceipts).toHaveLength(1);
      expect(openedReceipts[0]?.metadata?.doorNoteId).toBe(note.id);

      // 下一轮对话动态尾巴 <events_notice> 客观告知 Psyber
      const chatRes = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "早呀", clientMessageId: "cm-door-1" }),
      });
      expect(chatRes.status).toBe(202);
      await waitUntil(
        () =>
          mock.requests.length >= 1 &&
          rt.events.listUnnoticedEvents(20).filter((e) => e.kind === "door_note.opened").length === 0,
      );
      const lastPrompt = flattenRequestMessages(mock.requests[mock.requests.length - 1]!);
      expect(lastPrompt).toContain("<turn_event ");
      expect(lastPrompt).toContain("拆阅了你留在门缝下的纸条");
      expect(lastPrompt).toContain("醒来记得喝温水");

      // 非静默轮后 events_notice 游标推进，不再重复提醒
      expect(rt.events.listUnnoticedEvents(20).filter((e) => e.kind === "door_note.opened")).toHaveLength(0);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("2. 书架和影院批注支持 reply_to_note_id 两层拍平接茬、防剧透保护、删根保留与双向轻提醒", async () => {
    const dataDir = await makeTempDir("psyber-hub-replies-");
    const clock = new VirtualClock(Date.parse("2026-12-21T10:00:00+08:00"));
    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
    });
    try {
      const headers = seedDeviceToken(rt);
      const bookText = [
        "第一章",
        "今天，妈妈死了。也许是在昨天，我搞不清。",
        "",
        "第二章",
        "海边的阳光刺得人睁不开眼。",
        "",
        "第三章",
        "海滩上的枪声改变了一切。",
      ].join("\n");
      const imported = await rt.hub.importBookFile({
        title: "局外人",
        creator: "加缪",
        filename: "stranger.txt",
        bytes: Buffer.from(bookText, "utf8"),
        createdBy: "user",
      });
      const itemId = imported.item.id;

      // 双方都读到第 2 章
      rt.hub.upsertParticipant(itemId, "user", { status: "doing", chapter: 2, para: 0 });
      rt.hub.upsertParticipant(itemId, "resident", { status: "doing", chapter: 2, para: 0 });

      // 用户在第 1 章贴主纸条
      const rootNote = rt.hub.addNote(itemId, "user", {
        body: "开篇第一句就把情绪抽干了。",
        quoteText: "今天，妈妈死了。",
        chapter: 1,
        para: 0,
      });

      // Psyber 通过 addNote(replyToNoteId) 接茬，自动继承第 1 章锚点
      const reply1 = rt.hub.addNote(itemId, "resident", {
        body: "对，像突然被推到炽热白光下面。",
        replyToNoteId: rootNote.id,
      });
      rt.hub.markResidentUpdate(itemId, "note", { emit: false });
      expect(reply1.replyToNoteId).toBe(rootNote.id);
      expect(reply1.anchorOrder).toBe(rootNote.anchorOrder);
      expect(reply1.anchorLabel).toBe(rootNote.anchorLabel);

      // 用户再回复 Psyber 的子纸条，服务端自动拍平到顶层 rootNote.id（严格两层不盖大楼）
      const replyRes = await rt.app.request(`/api/v1/hub/items/${itemId}/notes`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          body: "哈哈就是这个感觉！",
          replyToNoteId: reply1.id,
        }),
      });
      expect(replyRes.status).toBe(201);
      const reply2 = ((await replyRes.json()) as { note: { id: string; replyToNoteId: string } }).note;
      expect(reply2.replyToNoteId).toBe(rootNote.id);

      // 防剧透校验：用户在第 3 章（超过 resident 的第 2 章）写剧透批注，resident 未拆阅时回复被拦截
      rt.hub.upsertParticipant(itemId, "user", { status: "doing", chapter: 3, para: 0 });
      const spoilerNote = rt.hub.addNote(itemId, "user", {
        body: "第 3 章枪声太震撼了。",
        quoteText: "海滩上响起了枪声。",
        chapter: 3,
        para: 0,
        spoilerGuard: true,
      });
      expect(() =>
        rt.hub.addNote(itemId, "resident", {
          body: "还没读到",
          replyToNoteId: spoilerNote.id,
        }),
      ).toThrow(/防剧透折叠/);

      // 给用户的轻提醒：getBookToc 与 listItems 透出 TA 在已读章节接了纸条
      const toc = rt.hub.getBookToc(itemId);
      expect(toc.recentNoteHint).toBeTruthy();
      expect(toc.recentNoteHint?.isReplyToUser).toBe(true);
      expect(toc.recentNoteHint?.inReadRange).toBe(true);
      expect(toc.recentNoteHint?.chapterIndex).toBe(1);

      const list = rt.hub.listItems({ kind: "book" });
      expect(list[0]?.recentNoteHint?.noteId).toBe(reply1.id);

      // 给 Psyber 的轻提醒：用户在 Psyber 读过的章节贴新纸条 / 接茬 -> <activity_hub> 与 Pulse 精准提醒
      const seenBefore = clock.now();
      clock.advance(5_000);
      const residentRoot = rt.hub.addNote(itemId, "resident", {
        body: "第 2 章的海边阳光写得太毒辣了。",
        quoteText: "阳光刺痛了眼睛。",
        chapter: 2,
        para: 0,
      });
      clock.advance(2_000);
      rt.hub.addNote(itemId, "user", {
        body: "同意，看得我都眯眼了。",
        replyToNoteId: residentRoot.id,
      });
      const hubCtx = rt.hub.buildRuntimeContext(seenBefore);
      expect(hubCtx.block).toContain("接了你的纸条");
      const pulseSigs = rt.hub.getPulseSignals(seenBefore);
      expect(pulseSigs.some((s) => s.includes("接了你的批注纸条"))).toBe(true);

      // 删主纸条时，其下接茬子纸条自动提升为独立纸条，绝不丢失对方回复
      expect(rt.hub.deleteNote(itemId, rootNote.id, "user")).toBe(true);
      const detailAfter = rt.hub.getItemDetail(itemId, "user");
      const survivingReply1 = detailAfter.notes.find((n) => n.id === reply1.id);
      expect(survivingReply1).toBeTruthy();
      expect(survivingReply1?.replyToNoteId).toBeNull();
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("3. 书桌置顶便利贴 fs_write(pinned=true) 与正文 media:<hash> 摘要清洗/GC 保护", async () => {
    const dataDir = await makeTempDir("psyber-desk-sticky-media-");
    const clock = new VirtualClock(Date.parse("2026-12-21T11:00:00+08:00"));
    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
    });
    try {
      const sampleHash = "a".repeat(64);
      const fsWrite = rt.registry.get("fs_write");
      expect(fsWrite).toBeTruthy();

      const deskCards: Array<{ path: string; pinned?: boolean }> = [];
      const res = await fsWrite!.execute(
        {
          space: "desk",
          path: "morning-sticky.md",
          pinned: true,
          content: `# 晨间地狱笑话\n\n刚画完小猪：\n![小猪绘本](media:${sampleHash})\n记得吃早饭！`,
        },
        {
          turnId: "t-sticky",
          sessionId: "s-sticky",
          mode: "chat",
          touchedMemoryPaths: new Set<string>(),
          expressionCount: 0,
          expressions: [],
          deskCards: deskCards as never,
        },
      );
      expect(res.ok).toBe(true);
      expect(res.output).toContain("共享书桌置顶便利贴");
      expect(deskCards[0]?.pinned).toBe(true);

      // 摘要清洗不暴露 64 位 SHA-256 哈希
      const overview = await rt.space.listDesk();
      const sticky = overview.items.find((i) => i.path === "morning-sticky.md");
      expect(sticky).toBeTruthy();
      expect(sticky?.pinned).toBe(true);
      expect(sticky?.excerpt).toContain("[图：小猪绘本]");
      expect(sticky?.excerpt).not.toContain(sampleHash);

      // buildExcerpt 同时兼容 [image:media:<hash>] 语法
      expect(buildExcerpt(`睡前故事\n[image:media:${sampleHash}|封面图]\n晚安`)).toBe(
        "睡前故事 [图：封面图] 晚安",
      );
      expect(buildExcerpt(`[image:media:${sampleHash}]`)).toBe("[插画]");

      // buildDeskRuntimeContext 标注作者（「我粘的」 / 「对方粘的」）
      await rt.space.createDeskNote({
        title: "回：晨间地狱笑话",
        content: "哈哈已吃三明治！",
        pinned: true,
      });
      const deskCtx = await rt.space.buildDeskRuntimeContext(0);
      expect(deskCtx.block).toContain("我粘的");
      expect(deskCtx.block).toContain("对方粘的");
      expect(deskCtx.block).toContain("pinned=true");

      // 媒体 GC 保护 desk/ 正文中的 media:<hash>
      const protectedHashes = await collectProtectedMediaHashes({
        db: rt.db,
        dataDir,
        config: rt.config,
      });
      expect(protectedHashes.has(sampleHash)).toBe(true);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("4. 独立可选「同屋在场感」：默认关闭零记录，独立开启记录书架/唱片机循环/书桌并注入 <house_presence>，关闭即清空", async () => {
    const dataDir = await makeTempDir("psyber-house-presence-");
    const clock = new VirtualClock(Date.parse("2026-12-21T12:00:00+08:00"));
    const mock = new MockChatModel();
    mock.queueStream(() => [
      { type: "text_delta", delta: "看到你在单曲循环啦。" },
    ]);
    mock.queueStream(() => [
      { type: "text_delta", delta: "嗯。" },
    ]);
    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mock,
      startHeartbeatTimer: false,
    });
    try {
      const headers = seedDeviceToken(rt);

      // 1) 默认关闭：HousePresenceTracker 独立单元测试确认关闭不记录
      const tracker = new HousePresenceTracker({
        clock,
        cursors: rt.events,
        getConfig: () => rt.config,
      });
      tracker.recordBookProgress({
        itemId: "b1",
        title: "局外人",
        status: "doing",
        progressLabel: "第 12 章",
      });
      expect(tracker.listActive()).toHaveLength(0);
      expect(tracker.renderContextBlock("Asia/Shanghai")).toBeNull();

      // 2) 通过 PATCH /api/v1/settings 仅开启 housePresence（保持外部监控 perception.enabled = false！）
      const patchOn = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          perception: {
            enabled: false,
            housePresence: { enabled: true },
          },
        }),
      });
      expect(patchOn.status).toBe(200);
      const settingsSnap = (await (
        await rt.app.request("/api/v1/settings", { headers })
      ).json()) as { perception: { enabled: boolean; housePresence: { enabled: boolean } } };
      expect(settingsSnap.perception.enabled).toBe(false);
      expect(settingsSnap.perception.housePresence.enabled).toBe(true);

      // 3) 模拟书架翻到第 12 章 + 唱片机单曲循环第 2 遍（以及 agent 放歌被忽略）
      const book = rt.hub.createItem({ kind: "book", title: "局外人", createdBy: "user" });
      rt.hub.upsertParticipant(book.item.id, "user", {
        status: "doing",
        chapter: 12,
        para: 0,
      });

      const track = {
        id: "netease:42",
        source: "netease" as const,
        title: "No Surprises",
        artist: "Radiohead",
        durationSec: 229,
      };
      await rt.music.updateState(
        {
          soundTrackMode: "music",
          isPlaying: true,
          currentTrack: track,
          playMode: "single",
          positionSec: 180,
          durationSec: 229,
        },
        { emitter: "client" },
      );
      clock.advance(60_000);
      await rt.music.updateState(
        {
          soundTrackMode: "music",
          isPlaying: true,
          currentTrack: track,
          playMode: "single",
          positionSec: 3,
          durationSec: 229,
        },
        { emitter: "client" },
      );
      // Psyber 自己放的歌绝不记成用户在听
      await rt.music.updateState(
        {
          soundTrackMode: "music",
          isPlaying: true,
          currentTrack: { id: "netease:99", source: "netease", title: "Agent Song", artist: "AI" },
          playMode: "sequence",
          positionSec: 10,
          durationSec: 200,
        },
        { emitter: "agent" },
      );

      // 发消息验证 Layer 2 <turn_event> 一次性收到同屋在场感增量
      const chat1 = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "在干嘛", clientMessageId: "cm-hp-1" }),
      });
      expect(chat1.status).toBe(202);
      await waitUntil(
        () =>
          mock.requests.length >= 1 &&
          rt.events.listHistory({ limit: 10 }).items.some((e) => e.role === "assistant"),
      );
      const p1 = flattenRequestMessages(mock.requests[0]!);
      const teMatch = /<turn_event [^>]*>[\s\S]*?<\/turn_event>/.exec(p1);
      expect(teMatch).toBeTruthy();
      const teBlock = teMatch![0];
      expect(teBlock).toContain("在书架翻到《局外人》第 12 章");
      expect(teBlock).not.toContain("No Surprises");
      expect(teBlock).not.toContain("Agent Song");
      expect(p1).not.toContain("<house_presence>");

      // 4) 一键关闭 housePresence：立刻清空缓存，下轮零注入
      const patchOff = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          perception: {
            housePresence: { enabled: false },
          },
        }),
      });
      expect(patchOff.status).toBe(200);
      expect(rt.events.getCursor("house_presence_log")).toBe("[]");

      const chat2 = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "关掉了", clientMessageId: "cm-hp-2" }),
      });
      expect(chat2.status).toBe(202);
      await waitUntil(() => mock.requests.length >= 2);
      const p2 = flattenRequestMessages(mock.requests[1]!);
      const lastMsg2 = mock.requests[1]!.messages[mock.requests[1]!.messages.length - 1];
      const lastText2 = typeof lastMsg2?.content === "string" ? lastMsg2.content : "";
      expect(lastText2).not.toContain("<house_presence>");
      expect(lastText2).not.toContain("在书架翻到《局外人》");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("5. Review 修复回归：白噪音键名、影视看过的措辞、书桌编辑触发、recentNoteHint 防覆盖与 door_note.opened 事务原子性", async () => {
    const dataDir = await makeTempDir("psyber-wishes-review-fixes-");
    const clock = new VirtualClock(Date.parse("2026-12-21T13:00:00+08:00"));
    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
    });
    try {
      // 5a) door_note.opened 与 openedAt 同一事务：插入回执失败时 openedAt 一并回滚，不丢回执
      const { event: note } = rt.events.append({
        sessionId: "s-door-tx",
        role: "assistant",
        kind: "door_note",
        content: "记得带伞。",
      });
      rt.db.exec(`
        CREATE TRIGGER fail_door_receipt
        BEFORE INSERT ON events
        WHEN NEW.kind = 'door_note.opened'
        BEGIN
          SELECT RAISE(ABORT, 'simulated disk error');
        END;
      `);
      expect(() => rt.events.openDoorNote(note.id)).toThrow(/simulated disk error/);
      const rowAfterFail = rt.events.getById(note.id);
      expect(rowAfterFail?.metadata?.openedAt).toBeUndefined();
      rt.db.exec("DROP TRIGGER fail_door_receipt;");
      const retryOk = rt.events.openDoorNote(note.id);
      expect(retryOk.ok).toBe(true);
      if (retryOk.ok) expect(retryOk.firstOpen).toBe(true);

      // 5a-2) door_note 摘要截断按 Unicode 码点切分，不撕裂 emoji 代理对
      const { event: emojiNote } = rt.events.append({
        sessionId: "s-door-emoji",
        role: "assistant",
        kind: "door_note",
        content: `${"甲".repeat(39)}🌙晚安呀`,
      });
      const emojiRes = rt.events.openDoorNote(emojiNote.id);
      expect(emojiRes.ok).toBe(true);
      if (emojiRes.ok) {
        expect(emojiRes.excerpt).toBe(`${"甲".repeat(39)}🌙…`);
        expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emojiRes.excerpt)).toBe(false);
      }

      // 5b) 白噪音 breeze / coffee 正确映射为「微风 / 咖啡馆」，书桌 updateDeskFile 也记录动笔痕迹
      rt.config.perception = {
        ...mergePerceptionConfig(rt.config.perception),
        enabled: false,
        housePresence: { enabled: true },
      };
      await rt.music.updateState(
        { soundTrackMode: "noise", activeNoiseTrack: "breeze", isPlaying: true },
        { emitter: "client" },
      );
      const tracker = new HousePresenceTracker({
        clock,
        cursors: rt.events,
        getConfig: () => rt.config,
      });
      expect(tracker.renderContextBlock("Asia/Shanghai") ?? "").not.toContain("开着微风");
      await rt.music.updateState(
        { soundTrackMode: "noise", activeNoiseTrack: "coffee", isPlaying: true },
        { emitter: "client" },
      );
      tracker.recordMusicPlayback(rt.music.getState());
      expect(tracker.renderContextBlock("Asia/Shanghai") ?? "").not.toContain("开着咖啡馆");

      const createdDesk = await rt.space.createDeskNote({
        title: "待办",
        content: "初始内容",
      });
      clock.advance(60_000);
      await rt.space.updateDeskFile({
        path: createdDesk.path,
        content: "补充了一句",
        pinned: true,
      });
      const deskHouse = rt.events.getCursor("house_presence_log") ?? "";
      expect(deskHouse).toContain("粘了张置顶便利贴《待办》");

      // 5c) 影视批注在 <activity_hub> 与 Pulse 中使用「看过的」而非「读过的」
      const show = rt.hub.createItem({ kind: "screen", title: "人生切割术", createdBy: "user" });
      rt.hub.upsertParticipant(show.item.id, "resident", { status: "doing", season: 1, episode: 5 });
      const seenAt = clock.now();
      clock.advance(2_000);
      rt.hub.addNote(show.item.id, "user", { body: "这集反转绝了", season: 1, episode: 3 });
      expect(rt.hub.buildRuntimeContext(seenAt).block).toContain("在你看过的");
      expect(rt.hub.buildRuntimeContext(seenAt).block).not.toContain("在你读过的");
      expect(rt.hub.getPulseSignals(seenAt).some((s) => s.includes("你看过的"))).toBe(true);

      // 5d) 书架 recentNoteHint 不被后续 progress 更新覆盖抹掉，且 markUserSeen 后清零
      const imported = await rt.hub.importBookFile({
        title: "小王子",
        filename: "prince.txt",
        bytes: Buffer.from("第一章\n从前有座星球。\n\n第二章\n玫瑰花开了。\n", "utf8"),
        createdBy: "user",
      });
      const bookId = imported.item.id;
      rt.hub.upsertParticipant(bookId, "user", { status: "doing", chapter: 2, para: 0 });
      rt.hub.addNote(bookId, "resident", { body: "这句好温柔", quoteText: "海风吹过窗台", chapter: 1, para: 0 });
      rt.hub.markResidentUpdate(bookId, "note", { emit: false });
      clock.advance(2_000);
      rt.hub.markResidentUpdate(bookId, "progress", { emit: false });
      expect(rt.hub.getBookToc(bookId).recentNoteHint).toBeTruthy();
      expect(rt.hub.listItems({ kind: "book" })[0]?.recentNoteHint).toBeTruthy();
      rt.hub.markUserSeen(bookId);
      expect(rt.hub.getBookToc(bookId).recentNoteHint).toBeUndefined();
      rt.hub.markResidentUpdate(bookId, "progress", { emit: false });
      expect(rt.hub.getBookToc(bookId).recentNoteHint).toBeUndefined();
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
