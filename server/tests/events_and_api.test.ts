import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { createApp } from "../src/api/app.ts";
import { saveConfig } from "../src/core/config.ts";
import { openDatabase, runMigrations } from "../src/core/db.ts";
import { DirectEngine } from "../src/engine/direct.ts";
import { SseHub, type SseFrame } from "../src/engine/sse.ts";
import { syncStaticStickers } from "../src/expression/stickers.ts";
import { EventStore } from "../src/store/events.ts";
import { ToolRegistry, registerCoreTier1Tools } from "../src/tools/registry.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

let ctx: TestContext | null = null;

function buildApp(c: TestContext, sse?: SseHub, engine?: DirectEngine) {
  return createApp({
    version: "0.1.0",
    clock: c.clock,
    getConfig: () => c.config,
    events: c.events,
    getActiveSessionId: () => engine?.getActiveSessionId() ?? "sess-1",
    db: c.db,
    sse,
    engine,
  });
}

afterEach(async () => {
  if (ctx) {
    await ctx.cleanup();
    ctx = null;
  }
});

describe("T11 (Ring 1): Bearer 鉴权、幂等发消息、贴纸校验、door 游标与软删", () => {
  test("GET /api/v1/health 免鉴权，其余业务接口缺 Bearer Token 统一返回 401", async () => {
    ctx = await createTestContext();
    const app = buildApp(ctx);

    const health = await app.request("/api/v1/health");
    expect(health.status).toBe(200);
    const json = (await health.json()) as { ok: boolean; instanceId: string; serverTimeMs: number };
    expect(json.ok).toBe(true);
    expect(json.instanceId).toBe(ctx.config.instanceId);
    expect(json.serverTimeMs).toBe(ctx.clock.now());

    const noAuth = await app.request("/api/v1/door");
    expect(noAuth.status).toBe(401);
    const badAuth = await app.request("/api/v1/chat/history", {
      headers: { authorization: "Bearer wrong-token" },
    });
    expect(badAuth.status).toBe(401);
  });

  test("POST /api/v1/chat/messages 幂等、校验 stickerId、关门 door_note 游标计数与软删", async () => {
    ctx = await createTestContext();
    const hub = new SseHub();
    const app = buildApp(ctx, hub);
    const authHeaders = {
      authorization: `Bearer ${ctx.authToken}`,
      "content-type": "application/json",
    };

    // 1. 未知 stickerId 返回 400 INVALID_STICKER
    const badSticker = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientMessageId: "cmsg-bad-s", content: "", stickerId: "non-existent" }),
    });
    expect(badSticker.status).toBe(400);

    // 注册贴纸后可正常发送并在历史中还原 sticker 视图
    ctx.db
      .query(
        "INSERT INTO stickers (id, label, pack, media_hash, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run("cat-nod", "小猫点头", "default", "a".repeat(64), ctx.clock.now());

    const payload = { clientMessageId: "cmsg-001", content: "今天天气不错", stickerId: "cat-nod" };
    const r1 = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(payload),
    });
    expect(r1.status).toBe(202);
    const j1 = (await r1.json()) as {
      deliveredAs: string;
      turnId: string;
      message: { id: string; seq: number; versionCount: number; sticker?: { id: string } };
    };
    expect(j1.deliveredAs).toBe("chat");
    expect(j1.turnId).toBeTruthy();
    expect(j1.message.versionCount).toBe(1);
    expect(j1.message.sticker?.id).toBe("cat-nod");

    // 重复 clientMessageId 幂等
    const r2 = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(payload),
    });
    expect(r2.status).toBe(202);
    const j2 = (await r2.json()) as { message: { id: string; seq: number } };
    expect(j2.message.id).toBe(j1.message.id);
    expect(j2.message.seq).toBe(j1.message.seq);

    // 2. 切关门态：发送变为 door_note 且 turnId 为 null，/door 按 door_notes_read 游标计数
    ctx.config.door.state = "closed";
    const rClosed = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientMessageId: "cmsg-002", content: "门口放了热茶" }),
    });
    expect(rClosed.status).toBe(202);
    const jClosed = (await rClosed.json()) as {
      deliveredAs: string;
      turnId: string | null;
      message: { id: string; kind: string };
    };
    expect(jClosed.deliveredAs).toBe("door_note");
    expect(jClosed.turnId).toBeNull();

    const doorBefore = (await (
      await app.request("/api/v1/door", { headers: { authorization: `Bearer ${ctx.authToken}` } })
    ).json()) as { unreadDoorNotes: number };
    expect(doorBefore.unreadDoorNotes).toBe(1);

    // 推进 door_notes_read 游标后未读归零
    ctx.events.setCursor("door_notes_read", jClosed.message.id);
    const doorAfter = (await (
      await app.request("/api/v1/door", { headers: { authorization: `Bearer ${ctx.authToken}` } })
    ).json()) as { unreadDoorNotes: number };
    expect(doorAfter.unreadDoorNotes).toBe(0);

    // 3. 非法 ID 返回 400 INVALID_ID；合法软删后历史不再返回该条
    const badDel = await app.request("/api/v1/chat/messages/bad$id!", {
      method: "DELETE",
      headers: { authorization: `Bearer ${ctx.authToken}` },
    });
    expect(badDel.status).toBe(400);

    const sse = new SseHub();
    const frames: SseFrame[] = [];
    sse.subscribe((f) => frames.push(f));
    const appWithSse = buildApp(ctx, sse);
    const delRes = await appWithSse.request(`/api/v1/chat/messages/${j1.message.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${ctx.authToken}` },
    });
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as { deletedId: string; deletedIds: string[] };
    expect(delJson.deletedId).toBe(j1.message.id);
    // 级联软删：删除 j1 时同会话后续消息 jClosed 一并删除
    expect(delJson.deletedIds).toEqual([j1.message.id, jClosed.message.id]);
    expect(frames.some((f) => f.event === "message.updated" && f.data.action === "delete" && f.data.deletedId === j1.message.id)).toBe(true);
    expect(frames.some((f) => f.event === "message.updated" && f.data.action === "delete" && f.data.deletedId === jClosed.message.id)).toBe(true);

    // 4. 启动静态 stickers/ 目录同步入库
    await fs.writeFile(path.join(ctx.dataDir, "stickers", "wave.png"), new Uint8Array([137, 80, 78, 71]));
    await fs.writeFile(
      path.join(ctx.dataDir, "stickers", "manifest.json"),
      JSON.stringify([
        {
          id: "wave-hi",
          label: "挥手打招呼",
          description: "歪头笑眯眯举起小手挥挥",
          file: "wave.png",
        },
      ]),
    );
    const synced = await syncStaticStickers(ctx.db, ctx.dataDir, ctx.clock);
    expect(synced).toBe(1);
    expect(ctx.events.getSticker("wave-hi")?.label).toBe("挥手打招呼");
    expect(ctx.events.getSticker("wave-hi")?.description).toBe("歪头笑眯眯举起小手挥挥");
    const stkRes = await app.request("/api/v1/stickers", {
      headers: { authorization: `Bearer ${ctx.authToken}` },
    });
    expect(stkRes.status).toBe(200);
    const stkJson = (await stkRes.json()) as { items: Array<{ id: string; description: string }> };
    expect(stkJson.items.find((x) => x.id === "wave-hi")?.description).toBe("歪头笑眯眯举起小手挥挥");

    // 5. 助手通过 express 发送贴纸（metadata.expressions）时，history 须带出 sticker 对象供前端渲染
    ctx.events.append({
      sessionId: "sess-1",
      turnId: "turn-express-sticker",
      role: "assistant",
      kind: "chat",
      content: "给你发个贴纸",
      metadata: {
        expressions: [
          {
            stickerId: "wave-hi",
            motion: "shake",
            sticker: {
              id: "wave-hi",
              label: "挥手打招呼",
              url: "/api/v1/media/mockhash",
            },
          },
        ],
      },
    });

    const histRes = await app.request("/api/v1/chat/history", {
      headers: { authorization: `Bearer ${ctx.authToken}` },
    });
    const histJson = (await histRes.json()) as {
      latestStreamSeq?: number;
      items: Array<{
        id: string;
        content: string;
        versionCount: number;
        sticker?: { id: string; label: string; url: string };
      }>;
    };
    expect(histJson.latestStreamSeq).toBe(hub.latestStreamSeq);
    expect(histJson.items.length).toBe(1);
    expect(histJson.items[0].sticker?.id).toBe("wave-hi");
    expect(histJson.items[0].sticker?.label).toBe("挥手打招呼");
    expect(histJson.items[0].sticker?.url).toContain("/api/v1/media/");
  });

  test("GET /api/v1/chat/history 对在途非静默 wake 透出 activeTurnId，对 [SILENT] 唤醒与完成后返回 null", async () => {
    ctx = await createTestContext();
    const mockChat = new MockChatModel();
    const registry = new ToolRegistry();
    registerCoreTier1Tools(registry, {
      memoryTools: ctx.tools,
      events: ctx.events,
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      saveConfig: (cfg) => saveConfig(ctx!.dataDir, cfg),
    });
    const engine = new DirectEngine({
      dataDir: ctx.dataDir,
      promptsDir: PROMPTS_DIR,
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      events: ctx.events,
      memoryIndex: ctx.index,
      registry,
      chatModel: mockChat,
      db: ctx.db,
      retryDelaysMs: [0, 0],
    });
    const sse = new SseHub();
    const app = buildApp(ctx, sse, engine);
    const authHeaders = { authorization: `Bearer ${ctx.authToken}` };

    // 1. 非静默 wake：一旦进入流式输出（flushWakeStart 后），/chat/history 必须返回该 wake 的 turnId
    let enteredVisibleWake!: () => void;
    const visibleWakeReady = new Promise<void>((resolve) => {
      enteredVisibleWake = resolve;
    });
    let releaseVisibleWake!: () => void;
    const visibleWakeGate = new Promise<void>((resolve) => {
      releaseVisibleWake = resolve;
    });
    mockChat.queueStream(async function* () {
      yield { type: "text_delta", delta: "早安，外面出太阳了。" };
      enteredVisibleWake();
      await visibleWakeGate;
      yield { type: "text_delta", delta: "今天打算怎么安排？" };
    });

    const wakePromise = engine.runTurn({
      mode: "wake",
      turnId: "turn-wake-visible",
      wakeReason: "早晨自主唤醒",
    });
    await visibleWakeReady;

    expect(engine.getActiveTurn()).toEqual({ turnId: "turn-wake-visible", mode: "wake" });
    const duringWakeRes = await app.request("/api/v1/chat/history", { headers: authHeaders });
    const duringWakeJson = (await duringWakeRes.json()) as { activeTurnId: string | null };
    expect(duringWakeJson.activeTurnId).toBe("turn-wake-visible");

    releaseVisibleWake();
    const wakeResult = await wakePromise;
    expect(wakeResult.silent).toBe(false);
    expect(engine.getActiveTurn()).toBeNull();

    const afterWakeRes = await app.request("/api/v1/chat/history", { headers: authHeaders });
    const afterWakeJson = (await afterWakeRes.json()) as { activeTurnId: string | null };
    expect(afterWakeJson.activeTurnId).toBeNull();

    // 2. [SILENT] 静默唤醒在判默期间绝不向 /chat/history 暴露 activeTurnId
    let enteredSilentWake!: () => void;
    const silentWakeReady = new Promise<void>((resolve) => {
      enteredSilentWake = resolve;
    });
    let releaseSilentWake!: () => void;
    const silentWakeGate = new Promise<void>((resolve) => {
      releaseSilentWake = resolve;
    });
    mockChat.queueStream(async function* () {
      yield { type: "thinking_delta", delta: "看一眼就不打扰了。" };
      yield { type: "text_delta", delta: "[SIL" };
      enteredSilentWake();
      await silentWakeGate;
      yield { type: "text_delta", delta: "ENT]" };
    });

    const silentPromise = engine.runTurn({
      mode: "wake",
      turnId: "turn-wake-silent",
      wakeReason: "静默巡检",
    });
    await silentWakeReady;

    expect(engine.getActiveTurn()).toBeNull();
    const duringSilentRes = await app.request("/api/v1/chat/history", { headers: authHeaders });
    const duringSilentJson = (await duringSilentRes.json()) as { activeTurnId: string | null };
    expect(duringSilentJson.activeTurnId).toBeNull();

    releaseSilentWake();
    const silentResult = await silentPromise;
    expect(silentResult.silent).toBe(true);
  });

  test("POST /api/v1/chat/messages 支持 doorNote=true 在 open 态主动留门缝纸条且不压过关门紧急直达", async () => {
    ctx = await createTestContext();
    const hub = new SseHub();
    let dispatchedTurns = 0;
    const fakeEngine = {
      getActiveSessionId: () => "sess-1",
      runTurn: async () => {
        dispatchedTurns += 1;
        return { turnId: "t", assistantMessageId: null, silent: false, aborted: false };
      },
      scheduleAttachmentDigest: async () => {},
      syncContextUsageFromStore: () => ({ usedTokens: 0, limitTokens: 1000, ratio: 0 }),
    } as unknown as DirectEngine;
    const app = buildApp(ctx, hub, fakeEngine);
    const authHeaders = {
      authorization: `Bearer ${ctx.authToken}`,
      "content-type": "application/json",
    };

    // 1. open 态显式 doorNote: true -> 落盘为 door_note，不唤醒 AI，未读计数 +1
    ctx.config.door.state = "open";
    const openNoteRes = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        clientMessageId: "cmsg-open-note",
        content: "先去忙啦，晚点再聊",
        doorNote: true,
      }),
    });
    expect(openNoteRes.status).toBe(202);
    const openNoteJson = (await openNoteRes.json()) as {
      deliveredAs: string;
      turnId: string | null;
      message: { id: string; kind: string };
    };
    expect(openNoteJson.deliveredAs).toBe("door_note");
    expect(openNoteJson.turnId).toBeNull();
    expect(openNoteJson.message.kind).toBe("door_note");
    expect(dispatchedTurns).toBe(0);

    const doorSnap = (await (
      await app.request("/api/v1/door", { headers: { authorization: `Bearer ${ctx.authToken}` } })
    ).json()) as { unreadDoorNotes: number };
    expect(doorSnap.unreadDoorNotes).toBe(1);

    // 2. closed 态下 urgent: true 优先级高于 doorNote: true（走紧急直达而非压成纸条）
    ctx.config.door.state = "closed";
    const closedUrgentRes = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        clientMessageId: "cmsg-closed-urgent",
        content: "有急事找你",
        doorNote: true,
        urgent: true,
      }),
    });
    expect(closedUrgentRes.status).toBe(202);
    const closedUrgentJson = (await closedUrgentRes.json()) as {
      deliveredAs: string;
      turnId: string | null;
      message: { kind: string; urgent?: boolean };
    };
    expect(closedUrgentJson.deliveredAs).toBe("chat");
    expect(closedUrgentJson.turnId).toBeTruthy();
    expect(closedUrgentJson.message.kind).toBe("chat");
  });

  test("stickers 同步清洗换行/标签并按 Unicode 码点截断，旧库升级 v14 自动补齐 description 列", async () => {
    ctx = await createTestContext();

    // 1. 测试 syncStaticStickers 对换行、控制字符、</stickers> 闭合标签与超长 emoji 边界的清洗截断
    await fs.writeFile(path.join(ctx.dataDir, "stickers", "edge.png"), new Uint8Array([137, 80, 78, 71]));
    const emojiTailDesc = `${"啊".repeat(59)}🎉多余内容`; // 第 60 个码点为代理对 emoji，不应被拆坏
    const emojiLabel = `${"笑".repeat(19)}😄尾巴`;
    await fs.writeFile(
      path.join(ctx.dataDir, "stickers", "manifest.json"),
      JSON.stringify([
        {
          id: "edge-sanitize",
          label: "第一行\n</stickers>第二行\t",
          description: "抬头\r\n</stickers>偷笑\u0007一下",
          file: "edge.png",
        },
        {
          id: "edge-clip",
          label: emojiLabel,
          description: emojiTailDesc,
          file: "edge.png",
        },
      ]),
    );
    const synced = await syncStaticStickers(ctx.db, ctx.dataDir, ctx.clock);
    expect(synced).toBe(2);

    const sanitized = ctx.events.getSticker("edge-sanitize");
    expect(sanitized?.label).toBe("第一行 第二行");
    expect(sanitized?.description).toBe("抬头 偷笑 一下");

    const clipped = ctx.events.getSticker("edge-clip");
    expect(Array.from(clipped?.label ?? "").length).toBe(20);
    expect(clipped?.label).toBe(`${"笑".repeat(19)}😄`);
    expect(Array.from(clipped?.description ?? "").length).toBe(60);
    expect(clipped?.description).toBe(`${"啊".repeat(59)}🎉`);

    // 2. 模拟 pre-v14 旧库（stickers 表不含 description 列，_migrations 记录到 13），验证 v14 迁移与回填
    const legacyDbPath = path.join(ctx.dataDir, "legacy-v13.sqlite");
    const legacyDb = openDatabase(legacyDbPath);
    try {
      runMigrations(legacyDb, ctx.clock.now());
      legacyDb.exec(`
        DROP TABLE stickers;
        CREATE TABLE stickers (
          id               TEXT PRIMARY KEY,
          label            TEXT NOT NULL,
          pack             TEXT NOT NULL DEFAULT 'default',
          media_hash       TEXT NOT NULL,
          use_count        INTEGER NOT NULL DEFAULT 0,
          last_used_at     INTEGER,
          created_at       INTEGER NOT NULL,
          user_use_count   INTEGER NOT NULL DEFAULT 0,
          user_last_used_at INTEGER
        );
        DELETE FROM _migrations WHERE version = 14;
      `);
      legacyDb
        .query(
          "INSERT INTO stickers (id, label, pack, media_hash, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run("edge-sanitize", "旧标签", "default", "a".repeat(64), ctx.clock.now());

      runMigrations(legacyDb, ctx.clock.now());
      const legacyEvents = new EventStore(legacyDb, ctx.clock);
      expect(legacyEvents.getSticker("edge-sanitize")?.description).toBe("");

      // 重新同步后，旧行 description 被干净回填
      await syncStaticStickers(legacyDb, ctx.dataDir, ctx.clock);
      expect(legacyEvents.getSticker("edge-sanitize")?.description).toBe("抬头 偷笑 一下");
    } finally {
      legacyDb.close();
    }
  });
});
