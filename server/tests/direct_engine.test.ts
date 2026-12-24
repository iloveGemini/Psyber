import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { createApp } from "../src/api/app.ts";
import { saveConfig } from "../src/core/config.ts";
import { MediaStore } from "../src/core/media.ts";
import { DirectEngine } from "../src/engine/direct.ts";
import { SseHub } from "../src/engine/sse.ts";
import { formatTidyTranscriptLine } from "../src/engine/tidy.ts";
import { StickerTagStreamParser } from "../src/expression/express.ts";
import { registerChatHistoryTool } from "../src/extensions/chat_history.ts";
import { ToolRegistry, registerCoreTier1Tools } from "../src/tools/registry.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

let ctx: TestContext | null = null;

function buildEngine(c: TestContext, mockChat: MockChatModel, onRollover?: (oldId: string, newId: string) => void) {
  const registry = new ToolRegistry();
  registerCoreTier1Tools(registry, {
    memoryTools: c.tools,
    events: c.events,
    clock: c.clock,
    getConfig: () => c.config,
    saveConfig: (cfg) => saveConfig(c.dataDir, cfg),
  });
  const media = new MediaStore(c.db, c.dataDir);
  return {
    registry,
    media,
    engine: new DirectEngine({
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
      onRollover,
    }),
  };
}

afterEach(async () => {
  if (ctx) {
    await ctx.cleanup();
    ctx = null;
  }
});

describe("Direct Engine + Tier 1 工具循环 + 三明治缓存与 wake 沉默协议", () => {
  test("单轮多步工具循环保留本步 thinking+signature，tool_result 绝不重复注入 <runtime_context>，跨轮历史剥除 thinking", async () => {
    ctx = await createTestContext();
    await ctx.tools.write("core/self.md", "---\ntitle: 关于我\nname: \"\"\npronoun: \"\"\n---\n# 我是谁\n\n还没取名字。\n");

    const mockChat = new MockChatModel();
    const { engine, registry } = buildEngine(ctx, mockChat);

    // 验证核心 Tier 1 工具按功能分组固定顺序冻结（记忆 5 工具 → 表达与分享 → 扩展调度；set_mood 已归入 Tier 3）
    const tier1Names = registry.getTier1Definitions().map((t) => t.name);
    expect(tier1Names).toEqual([
      "glob",
      "grep",
      "read",
      "write",
      "edit",
      "express",
      "share",
      "tool_search",
      "tool_call",
    ]);

    // Turn 1 Step 1：先思考 + 调用 edit 修改 core/self.md（触发 <prefix_delta> 但不改本会话 Static Prefix 快照）
    mockChat.queueStream(() => [
      { type: "thinking_delta", delta: "刚给了我一个名字，我顺手记进 self.md。", signature: "sig-step-1" },
      {
        type: "tool_call",
        id: "tc-1",
        name: "edit",
        args: { path: "core/self.md", old_string: 'name: ""', new_string: "name: 阿白" },
      },
    ]);
    // Turn 1 Step 2：收到 tool_result 后输出最终正文
    mockChat.queueStream(() => [{ type: "text_delta", delta: "好，那以后我就叫这个名字啦。" }]);

    const r1 = await engine.runTurn({ mode: "chat", userText: "以后叫你阿白好不好？" });
    expect(r1.text).toBe("好，那以后我就叫这个名字啦。");
    expect(r1.touchedMemoryPaths).toEqual(["core/self.md"]);
    expect(r1.message?.thinking).toContain("顺手记进 self.md");

    // 检查 Step 1 请求：原话置顶、<runtime_context> 置底、创世模式已拼入
    const req1 = mockChat.requests[0];
    expect(req1.systemPrompt).toContain("<self>");
    expect(req1.systemPrompt).toContain('name: ""');
    const firstUserMsg = req1.messages[req1.messages.length - 1];
    expect(firstUserMsg.role).toBe("user");
    expect(typeof firstUserMsg.content === "string" && firstUserMsg.content.startsWith("以后叫你阿白好不好？")).toBe(true);
    expect(firstUserMsg.content).toContain("<runtime_context>");
    expect(firstUserMsg.content).toContain('circadian="清醒"');
    expect(firstUserMsg.content).toContain("weekday=");
    expect(firstUserMsg.content).toContain("<genesis_mode>");
    expect(Array.isArray(r1.message?.metadata?.toolCalls)).toBe(true);

    // 检查 Step 2 请求：单轮多步保留 thinking + signature，且 tool_result 不含 <runtime_context>
    const req2 = mockChat.requests[1];
    const assistantStep1 = req2.messages.find((m) => m.role === "assistant");
    expect(assistantStep1 && assistantStep1.role === "assistant" && assistantStep1.thinkingSignature).toBe("sig-step-1");
    const toolResMsg = req2.messages.find((m) => m.role === "toolResult");
    expect(toolResMsg && toolResMsg.role === "toolResult" && toolResMsg.content.includes("<runtime_context>")).toBe(false);

    // Turn 2：验证 Static Prefix 快照保持冻结（仍为 name: ""），最新改动通过 Layer 2 <turn_event> 一次性播报，且历史轮 thinking 被剥除
    mockChat.queueStream(() => [{ type: "text_delta", delta: "嗯，听着呢。" }]);
    await engine.runTurn({ mode: "chat", userText: "阿白在吗？" });

    const req3 = mockChat.requests[2];
    expect(req3.systemPrompt).toBe(req1.systemPrompt);
    const prevAssistant = req3.messages.find((m) => m.role === "assistant");
    expect(prevAssistant && prevAssistant.role === "assistant" && prevAssistant.thinking).toBeUndefined();
    const userMsg2 = req3.messages[req3.messages.length - 1];
    expect(userMsg2.role === "user" && userMsg2.content).toContain("<turn_event ");
    expect(userMsg2.role === "user" && userMsg2.content).toContain("core/self.md 已更新");
    expect(userMsg2.role === "user" && userMsg2.content).toContain("name: 阿白");
    expect(userMsg2.role === "user" && userMsg2.content).not.toContain("<genesis_mode>");
  });

  test("door 工具支持 cooling_off 与 24-72h 时间锁 departed 流程，并在冷静期注入 <cooling_off> 上下文", async () => {
    ctx = await createTestContext();
    const mockChat = new MockChatModel();
    const { engine } = buildEngine(ctx, mockChat);

    // 1) 未进入冷静期直接 departed 应被 guard 拦截；进入 cooling_off 应放行并记录起始时间戳
    mockChat.queueStream(() => [
      { type: "tool_call", id: "tc-d1", name: "door", args: { state: "departed", farewell: "再见" } },
      { type: "tool_call", id: "tc-d2", name: "door", args: { state: "cooling_off" } },
    ]);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "我需要一点时间冷静。" }]);

    const doorStates: string[] = [];
    await engine.runTurn({
      mode: "chat",
      userText: "想静一静吗",
      callbacks: { onDoorUpdated: (st) => doorStates.push(st) },
    });

    const req2 = mockChat.requests[1];
    const results = req2.messages.filter((m) => m.role === "toolResult");
    expect(results[0].role === "toolResult" && results[0].isError).toBe(true);
    expect(results[0].role === "toolResult" && results[0].content).toContain("必须先进入冷静期");
    expect(results[1].role === "toolResult" && results[1].isError).toBe(false);
    expect(ctx.config.door.state).toBe("cooling_off");
    expect(typeof ctx.config.door.coolingOffStartedAt).toBe("number");
    expect(doorStates).toEqual(["cooling_off"]);

    // 2) 冷静期期间唤醒应注入 <cooling_off> 状态提示，且切回 closed 后清空 coolingOffStartedAt
    mockChat.queueStream(() => [
      { type: "tool_call", id: "tc-d3", name: "door", args: { state: "closed" } },
    ]);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "先关门歇会儿。" }]);

    await engine.runTurn({
      mode: "wake",
      wakeReason: "冷静期复盘",
      callbacks: { onDoorUpdated: (st) => doorStates.push(st) },
    });

    const wakeReq = mockChat.requests[2];
    const wakeUser = wakeReq.messages[wakeReq.messages.length - 1];
    expect(wakeUser.role === "user" && wakeUser.content).toContain("<cooling_off>");
    expect(ctx.config.door.state).toBe("closed");
    expect(ctx.config.door.coolingOffStartedAt).toBeNull();
    expect(doorStates).toEqual(["cooling_off", "closed"]);
  });

  test("wake 模式 [SILENT] 静默抑制前台流式回调但完整落库唤醒触发与沉默痕，且推进 door_notes_read 游标", async () => {
    ctx = await createTestContext();
    const { event: noteEvent } = ctx.events.append({
      sessionId: "sess-0",
      role: "user",
      kind: "door_note",
      content: "门外放了杯温水",
    });
    expect(ctx.events.countUnreadDoorNotes()).toBe(1);

    const mockChat = new MockChatModel();
    const { engine } = buildEngine(ctx, mockChat);

    mockChat.queueStream(() => [
      { type: "thinking_delta", delta: "看到了纸条，但现在还不想说话。" },
      { type: "text_delta", delta: "[SIL" },
      { type: "text_delta", delta: "ENT]" },
    ]);

    const emitted: string[] = [];
    const res = await engine.runTurn({
      mode: "wake",
      wakeReason: "门缝有 1 条未读纸条",
      callbacks: {
        onTurnStart: () => emitted.push("start"),
        onThinkingDelta: () => emitted.push("thinking"),
        onTextDelta: () => emitted.push("text"),
        onTurnDone: () => emitted.push("done"),
      },
    });

    expect(res.silent).toBe(true);
    expect(res.message).not.toBeNull();
    expect(res.message?.kind).toBe("wake");
    expect(res.message?.content).toBe("[SILENT]");
    expect(res.message?.metadata?.silent).toBe(true);
    expect(emitted).toEqual([]);
    // 唤醒触发行（role: "user", kind: "wake_trigger"）与沉默行均已落库
    const hist = ctx.events.listHistory({ limit: 10 }).items;
    expect(hist.some((e) => e.role === "user" && e.kind === "wake_trigger" && e.content.includes("未读纸条"))).toBe(true);
    expect(hist.some((e) => e.role === "assistant" && e.kind === "wake" && e.metadata?.silent === true)).toBe(true);
    // 门缝纸条游标已推进至 noteEvent.id
    expect(ctx.events.getCursor("door_notes_read")).toBe(noteEvent.id);
    expect(ctx.events.countUnreadDoorNotes()).toBe(0);
  });

  test("75% 上下文上限触发异步换段切新 session_id，AbortController 中止保留已生成前缀", async () => {
    ctx = await createTestContext();
    const mockChat = new MockChatModel(1000); // 75% 阈值 = 750 tokens
    let rolledPair: [string, string] | null = null;
    const { engine } = buildEngine(ctx, mockChat, (o, n) => {
      rolledPair = [o, n];
    });

    const initialSession = engine.getActiveSessionId();
    mockChat.queueStream(() => [
      { type: "text_delta", delta: "这条回复后就会触发换段。" },
      { type: "usage", inputTokens: 600, outputTokens: 200, totalTokens: 800 },
    ]);

    const r1 = await engine.runTurn({ mode: "chat", userText: "聊聊长话题" });
    expect(r1.rolledOver).toBe(true);
    expect(rolledPair).not.toBeNull();
    expect(engine.getActiveSessionId()).not.toBe(initialSession);

    // AbortController 中止生成
    const ac = new AbortController();
    mockChat.queueStream(async function* () {
      yield { type: "text_delta", delta: "前半句" };
      ac.abort();
      yield { type: "text_delta", delta: "不该出现的后半句" };
    });

    const r2 = await engine.runTurn({ mode: "chat", userText: "测试中止", signal: ac.signal });
    expect(r2.aborted).toBe(true);
    expect(r2.text).toBe("前半句");
    expect(r2.message?.metadata?.aborted).toBe(true);
  });

  test("主对话接入 3 步召回写入 recall_traces/recallCount、换段注入 <gist>+过渡上下文、429 退避重试成功", async () => {
    ctx = await createTestContext();
    await ctx.tools.write(
      "episodes/2026/11/19/ep-coffee.md",
      "---\ntitle: 巷口手冲咖啡\nkind: episode\ncreated: 2026-11-19\n---\n昨天下午喝了一杯埃塞水洗手冲。\n",
    );
    await ctx.tools.write(
      "gists/days/2026-11-19.md",
      "---\ntitle: 2026-11-19 日梗概\n---\n一起聊了手冲咖啡。\n",
    );

    const mockChat = new MockChatModel(1000);
    const { engine } = buildEngine(ctx, mockChat);

    // 前两次模拟 429 限流，第 3 次成功并触发 75% 换段
    mockChat.queueStream(() => [{ type: "error", code: "RATE_LIMITED", message: "429", retryable: true }]);
    mockChat.queueStream(() => [{ type: "error", code: "RATE_LIMITED", message: "429", retryable: true }]);
    mockChat.queueStream(() => [
      { type: "text_delta", delta: "记得那杯埃塞手冲！" },
      { type: "usage", inputTokens: 600, outputTokens: 200, totalTokens: 800 },
    ]);

    const doneInfos: Array<{ recallCount: number; mode: string }> = [];
    let errCount = 0;
    const r1 = await engine.runTurn({
      mode: "chat",
      userText: "还记得巷口那家手冲咖啡吗",
      callbacks: {
        onTurnDone: (info) => {
          doneInfos.push({ recallCount: info.recallCount, mode: info.mode });
        },
        onTurnError: () => {
          errCount += 1;
        },
      },
    });

    expect(errCount).toBe(0);
    expect(r1.text).toBe("记得那杯埃塞手冲！");
    expect(r1.recallCount).toBeGreaterThan(0);
    expect(doneInfos[0]?.recallCount).toBe(r1.recallCount);
    expect(doneInfos[0]?.mode).toBe("chat");
    expect(r1.rolledOver).toBe(true);

    // 换段后的下一轮应在 Static Prefix 冻结注入 <continuity>（含梗概与上段末尾原话），且 messages[0] 为 user
    mockChat.queueStream(() => [{ type: "text_delta", delta: "接着聊。" }]);
    await engine.runTurn({ mode: "chat", userText: "新会话测试" });
    const postRolloverReq = mockChat.requests[mockChat.requests.length - 1];
    expect(postRolloverReq.systemPrompt).toContain("<continuity>");
    expect(postRolloverReq.systemPrompt).toContain("手冲咖啡");
    expect(postRolloverReq.systemPrompt).toContain("记得那杯埃塞手冲！");
    expect(postRolloverReq.messages[0]?.role).toBe("user");
  });

  test("多模态图片附件透传、用户贴纸渲染、<stickers> 预算注入与动态 circadian 联动", async () => {
    ctx = await createTestContext();
    // 预置 38 张带描述贴纸以验证 <= 32 条 / <= 1200 字符上限
    for (let i = 0; i < 38; i++) {
      ctx.db
        .query(
          "INSERT INTO stickers (id, label, description, pack, media_hash, use_count, last_used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          `stk-${String(i).padStart(2, "0")}`,
          `贴纸表情名字很长编号${i}`,
          `贴纸画面动作与神态描写详情编号${i}`,
          "default",
          "b".repeat(64),
          i,
          1000 + i,
          1000,
        );
    }

    const mockChat = new MockChatModel();
    const { engine, media } = buildEngine(ctx, mockChat);
    const saved = await media.save({
      bytes: new Uint8Array([137, 80, 78, 71]),
      mimeType: "image/png",
      origin: "user_upload",
      nowMs: ctx.clock.now(),
    });

    // 23:00 -> 临近睡前（默认 sleepStart=23:30）
    ctx.clock.jumpToWallClock(2026, 11, 20, 23, 0, 0);

    const sse = new SseHub();
    const app = createApp({
      version: "0.1.0",
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      events: ctx.events,
      getActiveSessionId: () => engine.getActiveSessionId(),
      db: ctx.db,
      sse,
      engine,
      media,
    });

    mockChat.queueStream(() => [{ type: "text_delta", delta: "看到小猫照片啦！" }]);
    const postRes = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${ctx.authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        clientMessageId: "cmsg-mm-1",
        content: "你看这张照片",
        stickerId: "stk-37",
        attachments: [saved.hash],
      }),
    });
    expect(postRes.status).toBe(202);
    await new Promise((r) => setTimeout(r, 60));

    const req1 = mockChat.requests[0];
    // <stickers> 移至 Static Prefix（整段缓存稳定，严禁每轮重复塞入 Dynamic Tail）
    const stickersMatch = /<stickers>\n[\s\S]*?\n<\/stickers>/.exec(req1.systemPrompt);
    expect(stickersMatch).not.toBeNull();
    expect(stickersMatch![0].length).toBeLessThanOrEqual(1200);
    expect(stickersMatch![0]).toContain("- stk-37: 贴纸表情名字很长编号37（贴纸画面动作与神态描写详情编号37）");
    const stickerLines = stickersMatch![0]
      .split("\n")
      .filter((l) => l.startsWith("- "));
    expect(stickerLines.length).toBeLessThanOrEqual(32);
    // 块内按 pack ASC, id ASC 稳定排序（本测同 pack 应严格升序）
    const sortedLines = [...stickerLines].sort((a, b) => a.localeCompare(b));
    expect(stickerLines).toEqual(sortedLines);

    const u1 = req1.messages[req1.messages.length - 1];
    expect(u1.role).toBe("user");
    expect(Array.isArray(u1.content)).toBe(true);
    if (u1.role === "user" && Array.isArray(u1.content)) {
      const textPart = u1.content[0];
      const imgPart = u1.content[1];
      expect(textPart.type).toBe("text");
      if (textPart.type === "text") {
        expect(textPart.text).toContain("[sticker:stk-37]");
        expect(textPart.text).toContain("你看这张照片");
        expect(textPart.text).toContain('circadian="临近睡前"');
        expect(textPart.text).not.toContain("<stickers>");
      }
      expect(imgPart).toEqual({
        type: "image",
        data: Buffer.from([137, 80, 78, 71]).toString("base64"),
        mimeType: "image/png",
      });
    }

    // 相同 clientMessageId 幂等重发绝不重复累加贴纸使用次数
    const dupRes = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: {
        authorization: `Bearer ${ctx.authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        clientMessageId: "cmsg-mm-1",
        content: "你看这张照片",
        stickerId: "stk-37",
        attachments: [saved.hash],
      }),
    });
    expect(dupRes.status).toBe(202);

    // 用户发送贴纸后递增 userUseCount/userLastUsedAt，而 Psyber 侧计数不污染 userUseCount
    const usedByUser = ctx.events.getSticker("stk-37");
    expect(usedByUser?.userUseCount).toBe(1);
    expect(usedByUser?.userLastUsedAt).not.toBeNull();
    ctx.events.incrementStickerUsage("stk-00", "resident");
    const usedByResident = ctx.events.getSticker("stk-00");
    expect(usedByResident?.useCount).toBe(1);
    expect(usedByResident?.userUseCount).toBe(0);

    // GET /api/v1/stickers 保持固定入库目录顺序（不因使用频次打乱位置），并透出 userUseCount
    const listRes = await app.request("/api/v1/stickers", {
      headers: { authorization: `Bearer ${ctx.authToken}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      items: Array<{ id: string; userUseCount: number; userLastUsedAt: number | null }>;
    };
    expect(listBody.items[0]?.id).toBe("stk-00");
    expect(listBody.items[37]?.id).toBe("stk-37");
    expect(listBody.items[37]?.userUseCount).toBe(1);
    expect(listBody.items[0]?.userUseCount).toBe(0);

    // 23:45 -> 夜间静默窗；第二轮 Static Prefix 字节级不变命中缓存，且发一张未进入 <stickers> 快照的贴纸 stk-01 时应旁注中文语义
    ctx.clock.jumpToWallClock(2026, 11, 20, 23, 45, 0);
    expect(stickersMatch![0]).not.toContain("stk-01");
    mockChat.queueStream(() => [{ type: "text_delta", delta: "晚安。" }]);
    await engine.runTurn({ mode: "chat", userText: "准备睡了", stickerId: "stk-01" });
    const req2 = mockChat.requests[1];
    expect(req2.systemPrompt).toBe(req1.systemPrompt);
    const prevUser = req2.messages.find((m) => m.role === "user");
    expect(prevUser && prevUser.role === "user" && typeof prevUser.content === "string" && prevUser.content).toContain("[sticker:stk-37]");
    expect(prevUser && prevUser.role === "user" && typeof prevUser.content === "string" && prevUser.content).not.toContain("（贴纸：贴纸表情名字很长编号37）");
    expect(prevUser && prevUser.role === "user" && typeof prevUser.content === "string" && prevUser.content).toContain(`[图片 media:${saved.hash}]`);
    const curUser = req2.messages[req2.messages.length - 1];
    expect(curUser.role === "user" && typeof curUser.content === "string" && curUser.content).toContain(
      "[sticker:stk-01]（贴纸：贴纸表情名字很长编号1（贴纸画面动作与神态描写详情编号1））",
    );
    expect(curUser.role === "user" && typeof curUser.content === "string" && curUser.content).toContain('circadian="夜间静默窗"');
    expect(curUser.role === "user" && typeof curUser.content === "string" && curUser.content).not.toContain("<stickers>");
  });

  test("多步思考按 step 分段落盘 journalSteps；door.updated 严格排在助手回复之后；self/user 格式化名字与代词同步", async () => {
    ctx = await createTestContext();
    await fs.writeFile(
      path.join(ctx.dataDir, "memory", "core", "self.md"),
      "---\ntitle: 关于我\nname: \"\"\npronoun: \"\"\n---\n# 我是谁\n\n未定名。\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(ctx.dataDir, "memory", "core", "user.md"),
      "---\ntitle: 关于你\nname: \"\"\npronoun: \"\"\n---\n# 关于你\n\n未登记。\n",
      "utf8",
    );

    const mockChat = new MockChatModel();
    const { engine } = buildEngine(ctx, mockChat);

    // Step 0: thinking + edit core/self.md & core/user.md + door(quiet)
    mockChat.queueStream(() => [
      { type: "thinking_delta", delta: "第一步先写下名字和代词。", signature: "sig-0" },
      {
        type: "tool_call",
        id: "tc-s0-1",
        name: "edit",
        args: {
          path: "core/self.md",
          old_string: 'name: ""\npronoun: ""',
          new_string: "name: 阿序\npronoun: 她",
        },
      },
      {
        type: "tool_call",
        id: "tc-s0-2",
        name: "edit",
        args: {
          path: "core/user.md",
          old_string: 'name: ""\npronoun: ""',
          new_string: "name: 小川\npronoun: 他",
        },
      },
      {
        type: "tool_call",
        id: "tc-s0-3",
        name: "tool_call",
        args: { name: "door", arguments: { state: "quiet" } },
      },
    ]);
    // Step 1: thinking + final text
    mockChat.queueStream(() => [
      { type: "thinking_delta", delta: "第二步再认真回复小川。" },
      { type: "text_delta", delta: "好呀，小川，以后我就叫阿序了。" },
    ]);

    const thinkingSteps: Array<{ delta: string; step?: number }> = [];
    const identityEvents: Array<{
      residentName: string | null;
      residentPronoun: string | null;
      named: boolean;
      userName: string | null;
      userPronoun: string | null;
    }> = [];
    const res = await engine.runTurn({
      mode: "chat",
      userText: "你就叫阿序吧，叫我小川，我是男生",
      callbacks: {
        onThinkingDelta: (delta, step) => thinkingSteps.push({ delta, step }),
        onIdentityUpdated: (id) => identityEvents.push(id),
      },
    });

    expect(res.text).toBe("好呀，小川，以后我就叫阿序了。");
    expect(thinkingSteps).toEqual([
      { delta: "第一步先写下名字和代词。", step: 0 },
      { delta: "第二步再认真回复小川。", step: 1 },
    ]);
    expect(identityEvents).toEqual([
      {
        residentName: "阿序",
        residentPronoun: "她",
        named: true,
        userName: "小川",
        userPronoun: "他",
      },
    ]);

    const journalSteps = res.message?.metadata?.journalSteps as Array<{
      step: number;
      thinking?: string;
      tools: Array<{ name: string }>;
    }>;
    expect(journalSteps).toHaveLength(2);
    expect(journalSteps[0]!.step).toBe(0);
    expect(journalSteps[0]!.thinking).toBe("第一步先写下名字和代词。");
    expect(journalSteps[0]!.tools.map((t) => t.name)).toEqual(["edit", "edit", "door"]);
    expect(journalSteps[1]!.step).toBe(1);
    expect(journalSteps[1]!.thinking).toBe("第二步再认真回复小川。");

    // 验证 door.updated 在时间线中严格排在当轮助手消息之后
    const hist = ctx.events.listHistory({ limit: 20 }).items;
    const asstIdx = hist.findIndex((e) => e.id === res.message!.id);
    const doorIdx = hist.findIndex((e) => e.kind === "door.updated");
    expect(asstIdx).toBeGreaterThanOrEqual(0);
    expect(doorIdx).toBeGreaterThan(asstIdx);
    expect(hist[doorIdx]!.content).toBe("把门虚掩上了");
  });

  test("输出达到上限截断（stopReason=length）：无正文时报错不落空白消息，有部分正文时落盘并标 truncated", async () => {
    ctx = await createTestContext();
    const mockChat = new MockChatModel();
    const { engine } = buildEngine(ctx, mockChat);

    // 1. 仅输出思考链就撞到 length -> 触发 onTurnError，不落盘空白助手消息
    mockChat.queueStream(() => [
      { type: "thinking_delta", delta: "想了很久但思考链把输出上限吃光了" },
      { type: "usage", inputTokens: 100, outputTokens: 4096, totalTokens: 4196, stopReason: "length" },
    ]);
    const errors: Array<{ code: string; message: string; retryable: boolean }> = [];
    const emptyTrunc = await engine.runTurn({
      mode: "chat",
      userText: "讲个长故事吧",
      callbacks: {
        onTurnError: (err) => errors.push({ code: err.code, message: err.message, retryable: err.retryable }),
      },
    });
    expect(emptyTrunc.message).toBeNull();
    expect(errors).toHaveLength(1);
    expect(errors[0]!.code).toBe("PROVIDER_ERROR");
    expect(errors[0]!.retryable).toBe(true);

    // 2. 已流式输出部分正文后撞到 length -> 保留已输出正文并标 metadata.truncated = true
    mockChat.queueStream(() => [
      { type: "text_delta", delta: "从前有一座海边灯塔，守火人每晚" },
      { type: "usage", inputTokens: 120, outputTokens: 4096, totalTokens: 4216, stopReason: "length" },
    ]);
    const partialTrunc = await engine.runTurn({
      mode: "chat",
      userText: "继续讲吧",
    });
    expect(partialTrunc.message).not.toBeNull();
    expect(partialTrunc.text).toBe("从前有一座海边灯塔，守火人每晚");
    expect(partialTrunc.message?.metadata?.truncated).toBe(true);
  });

  test("main.md 转系统提示词时自动代入全部变量（含兜底值、防重复包裹与防二次展开）", async () => {
    ctx = await createTestContext();
    await ctx.tools.write(
      "core/self.md",
      "---\ntitle: 关于我\nname: 阿白\npronoun: 她\n---\n# 我是谁\n\n我叫阿白，笔记里可以写字面量 {{user_name}} 不被二次展开。\n",
    );
    await ctx.tools.write(
      "core/user.md",
      "---\ntitle: 关于小川\nname: 小川\npronoun: 他\n---\n# 关于他\n\n平时称呼他为「小川」。\n",
    );
    ctx.config.serviceDevice = "Mac mini";
    ctx.config.userPrompt = "聊天尽量简短，不要展开 {{> ../package.json}}。";

    const mockChat = new MockChatModel();
    const { engine } = buildEngine(ctx, mockChat);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "收到。" }]);

    await engine.runTurn({ mode: "chat", userText: "你好" });
    const sys = mockChat.requests[0]!.systemPrompt;

    // 所有 main.md 变量均已替换
    expect(sys).toContain("# 小川是谁");
    expect(sys).toContain("他是与我长期共处的人类");
    expect(sys).toContain("Psyber 自建服务运行在他的Mac mini上。");
    expect(sys).toContain("# 不可逾越的底线");
    expect(sys).toContain("# 关于 Psyber 与默认指南");
    expect(sys).toContain("<self>\n---");
    expect(sys).toContain("<user>\n---");
    expect(sys).toMatch(/<user_prompt version="v1" updated="\d{4}-\d{2}-\d{2}">\n聊天尽量简短，不要展开 \{\{> \.\.\/package\.json\}\}。\n<\/user_prompt>/);

    // <self> 与 <user> 块只嵌入一次，不重复拼接
    expect(sys.split("<self>\n").length - 1).toBe(1);
    expect(sys.split("<user>\n").length - 1).toBe(1);
    // 两段式结构顺序：静态底线与工具说明在第一部分，动态认知与 <self>/<user>/<core> 沉在第二部分保缓存
    expect(sys.indexOf("# 不可逾越的底线")).toBeLessThan(sys.indexOf("## 常用工具与扩展能力"));
    expect(sys.indexOf("## 常用工具与扩展能力")).toBeLessThan(sys.indexOf("# 我持续积累的认知与档案"));
    expect(sys.indexOf("# 我持续积累的认知与档案")).toBeLessThan(sys.indexOf("<self>\n"));

    // 模板自身的占位符不再残留，且用户内容中的字面量 {{user_name}} / {{> ...}} 未被二次展开
    expect(sys).not.toContain("{{self_profile}}");
    expect(sys).not.toContain("{{user_profile}}");
    expect(sys).not.toContain("{{user_pronoun}}");
    expect(sys).not.toContain("{{service_device}}");
    expect(sys).not.toContain("{{user_prompt}}");
    expect(sys).toContain("字面量 {{user_name}} 不被二次展开");

    // 兜底场景：未设置 userName / userPronoun / serviceDevice / userPrompt 时自动回落默认值且不留空块
    delete ctx.config.serviceDevice;
    delete ctx.config.userPrompt;
    await fs.writeFile(
      path.join(ctx.dataDir, "memory", "core", "user.md"),
      "---\ntitle: 关于TA\nname: \"\"\npronoun: \"\"\n---\n# 关于TA\n\n刚开始认识。\n",
      "utf8",
    );
    await engine.invalidateStaticPrefix();
    mockChat.queueStream(() => [{ type: "text_delta", delta: "嗯。" }]);
    await engine.runTurn({ mode: "chat", userText: "再试一次" });

    const sysFallback = mockChat.requests[1]!.systemPrompt;
    expect(sysFallback).toContain("# TA是谁");
    expect(sysFallback).toContain("TA是与我长期共处的人类");
    expect(sysFallback).not.toContain("<user_prompt version=");
    const withoutSelfBlock = sysFallback.replace(/<self>[\s\S]*?<\/self>/, "");
    expect(withoutSelfBlock).not.toMatch(/\{\{\s*(?:self_profile|user_profile|user_name|user_pronoun|service_device|user_prompt)\s*\}\}/);
  });

  test("user_prompt 仅对真实发送过的版本留痕（最多保留最近 5 版），且可通过 user_prompt_history 工具回溯对比", async () => {
    const { registerUserPromptHistoryTool } = await import("../src/extensions/user_prompt_history.ts");
    ctx = await createTestContext();
    const mockChat = new MockChatModel();
    const { engine, registry } = buildEngine(ctx, mockChat);
    registerUserPromptHistoryTool(registry, { events: ctx.events, clock: ctx.clock });

    // 未发送前的草稿改 3 次，只有真实发消息那一次才记为 v1
    ctx.config.userPrompt = "草稿 A（未发送）";
    ctx.config.userPrompt = "草稿 B（未发送）";
    ctx.config.userPrompt = "版本 1：请叫我老板";
    ctx.config.userPromptUpdatedAt = ctx.clock.now();
    mockChat.queueStream(() => [{ type: "text_delta", delta: "好的老板。" }]);
    await engine.runTurn({ mode: "chat", userText: "第一句" });
    expect(mockChat.requests[0]!.systemPrompt).toContain('<user_prompt version="v1"');

    // 同版本连续再发一轮：不刷版本号，累计 sentTurns = 2
    mockChat.queueStream(() => [{ type: "text_delta", delta: "收到。" }]);
    await engine.runTurn({ mode: "chat", userText: "第二句" });
    expect(ctx.events.listSentUserPromptHistory()).toHaveLength(1);
    expect(ctx.events.listSentUserPromptHistory()[0]!.sentTurns).toBe(2);

    // 连续变更并真实发送 v2..v6，验证仅保留最近 5 版（v2..v6，v1 被淘汰）
    for (let v = 2; v <= 6; v++) {
      ctx.clock.advance(24 * 3600 * 1000);
      ctx.config.userPrompt = `版本 ${v}：偏好内容 ${v}`;
      ctx.config.userPromptUpdatedAt = ctx.clock.now();
      await engine.invalidateStaticPrefix();
      mockChat.queueStream(() => [{ type: "text_delta", delta: `已按 v${v} 回复。` }]);
      await engine.runTurn({ mode: "chat", userText: `测试 v${v}` });
    }

    const hist = ctx.events.listSentUserPromptHistory();
    expect(hist.map((h) => h.version)).toEqual([6, 5, 4, 3, 2]);
    expect(mockChat.requests[mockChat.requests.length - 1]!.systemPrompt).toContain('<user_prompt version="v6"');

    // 通过 Tier 3 工具 user_prompt_history 查看
    const toolRes = await registry.invoke(
      "tool_call",
      { name: "user_prompt_history", arguments: { limit: 3 } },
      {
        turnId: "t-uph",
        sessionId: "s-uph",
        mode: "chat",
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
        shares: [],
      },
    );
    expect(toolRes.ok).toBe(true);
    expect(toolRes.output).toContain("v6");
    expect(toolRes.output).toContain("偏好内容 6");
    expect(toolRes.output).toContain("v4");
    expect(toolRes.output).not.toContain("偏好内容 2");

    // 审查回归：若模型调用直接失败（未返回任何有效分片），绝不记为已发送版本也不递增 sentTurns
    ctx.clock.advance(24 * 3600 * 1000);
    ctx.config.userPrompt = "版本 7：失败轮不应落痕";
    ctx.config.userPromptUpdatedAt = ctx.clock.now();
    await engine.invalidateStaticPrefix();
    mockChat.queueStream(() => [
      { type: "error", code: "AUTH_EXPIRED", message: "bad key", retryable: false },
    ]);
    await engine.runTurn({ mode: "chat", userText: "触发失败" });
    expect(ctx.events.listSentUserPromptHistory()[0]!.version).toBe(6);

    // 审查回归：无 userPromptUpdatedAt 的存量配置跨天重建前缀时，updated 锚定在首次发送日而不随当天漂移
    const v6Entry = ctx.events.listSentUserPromptHistory()[0]!;
    ctx.config.userPrompt = v6Entry.content;
    delete ctx.config.userPromptUpdatedAt;
    ctx.clock.advance(3 * 24 * 3600 * 1000);
    await engine.invalidateStaticPrefix();
    mockChat.queueStream(() => [{ type: "text_delta", delta: "日期未漂移。" }]);
    await engine.runTurn({ mode: "chat", userText: "三天后复查" });
    const latestSys = mockChat.requests[mockChat.requests.length - 1]!.systemPrompt;
    const expectedDay = new Date(v6Entry.firstSentAt + 8 * 3600 * 1000).toISOString().slice(0, 10);
    expect(latestSys).toContain(`<user_prompt version="v6" updated="${expectedDay}">`);
  });

  test("流式 [sticker:id] 轻标签解析：逐字拆片、跳过代码块、上限 3 张、未知 ID 静默剥离、有序 blocks 落盘与历史回放还原", async () => {
    // 1. 纯解析器单测：逐字符流式喂入，验证代码块保护与普通方括号零误伤
    const parser = new StickerTagStreamParser();
    const sample =
      "参考 [1] 和 `[sticker:hi]` 都不变，\n```\n[sticker:laugh]\n```\n然后 [sticker:hi] 真正触发！";
    const pieces: Array<{ type: string; text?: string; id?: string }> = [];
    for (const ch of sample) {
      pieces.push(...parser.push(ch));
    }
    pieces.push(...parser.flush());
    const joinedText = pieces
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("");
    const tagIds = pieces.filter((p) => p.type === "sticker_tag").map((p) => p.id);
    expect(tagIds).toEqual(["hi"]);
    expect(joinedText).toContain("参考 [1]");
    expect(joinedText).toContain("`[sticker:hi]`");
    expect(joinedText).toContain("```\n[sticker:laugh]\n```");
    expect(joinedText).toContain("然后  真正触发！");

    // 2. 端到端 DirectEngine：文中穿插多张贴纸 + 未知贴纸 + 第 4 张超限截断 + 纯贴纸回复 + 历史回放
    ctx = await createTestContext();
    const stickers = [
      ["hi", "嗨", "a".repeat(64)],
      ["laugh", "哈哈笑死", "b".repeat(64)],
      ["comfort", "抱抱", "c".repeat(64)],
      ["wink", "wink", "d".repeat(64)],
    ] as const;
    for (const [id, label, hash] of stickers) {
      ctx.db
        .query("INSERT INTO stickers (id, label, pack, media_hash, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(id, label, "日常", hash, ctx.clock.now());
    }

    const mockChat = new MockChatModel();
    const { engine, media } = buildEngine(ctx, mockChat);
    const app = createApp({
      version: "0.1.0",
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      events: ctx.events,
      getActiveSessionId: () => engine.getActiveSessionId(),
      db: ctx.db,
      engine,
      media,
    });

    const streamedText: string[] = [];
    const streamedExprs: Array<{ sticker?: { id: string; label: string; url: string } }> = [];
    mockChat.queueStream(() => [
      { type: "text_delta", delta: "先给你一个 " },
      { type: "text_delta", delta: "[sti" },
      { type: "text_delta", delta: "cker:hi] 哈哈哈 " },
      { type: "text_delta", delta: "[sticker:nonexistent] " },
      { type: "text_delta", delta: "[sticker:laugh]\n再来个 " },
      { type: "text_delta", delta: "[sticker:comfort] 超限的 [sticker:wink] 收尾。" },
    ]);

    const r1 = await engine.runTurn({
      mode: "chat",
      userText: "讲个笑话",
      callbacks: {
        onTextDelta: (d) => streamedText.push(d),
        onExpression: (e) => streamedExprs.push(e),
      },
    });

    // 流式输出绝不泄漏原始标签（含未知 ID 与超限的第 4 张）
    expect(streamedText.join("")).not.toContain("[sticker:");
    expect(streamedExprs.map((e) => e.sticker?.id)).toEqual(["hi", "laugh", "comfort"]);
    // 贴纸计数只涨总计，不污染用户独立 userUseCount
    expect(ctx.events.getSticker("hi")?.useCount).toBe(1);
    expect(ctx.events.getSticker("hi")?.userUseCount).toBe(0);
    expect(ctx.events.getSticker("wink")?.useCount).toBe(0);

    // 落盘结果带 blocks 有序混排，且 /chat/history 透出 blocks
    const histRes = await app.request("/api/v1/chat/history", {
      headers: { authorization: `Bearer ${ctx.authToken}` },
    });
    const histJson = (await histRes.json()) as {
      items: Array<{
        id: string;
        content: string;
        blocks?: Array<{ type: string; text?: string; id?: string; label?: string }>;
      }>;
    };
    const item1 = histJson.items.find((it) => it.id === r1.message?.id);
    expect(item1?.content).not.toContain("[sticker:");
    expect(item1?.blocks?.map((b) => (b.type === "sticker" ? `sticker:${b.id}` : `text:${b.text}`))).toEqual([
      "text:先给你一个",
      "sticker:hi",
      "text:哈哈哈",
      "sticker:laugh",
      "text:再来个",
      "sticker:comfort",
      "text:超限的  收尾。",
    ]);

    // 第二轮纯贴纸回复正常落盘，且首轮助手消息在历史回放中还原为 [sticker:id]
    mockChat.queueStream(() => [{ type: "text_delta", delta: "[sticker:wink]" }]);
    const r2 = await engine.runTurn({ mode: "chat", userText: "再发个表情" });
    const req2 = mockChat.requests[1]!;
    const prevAssistant = req2.messages.find((m) => m.role === "assistant");
    expect(prevAssistant && prevAssistant.role === "assistant" && prevAssistant.content).toContain("[sticker:hi]");
    expect(prevAssistant && prevAssistant.role === "assistant" && prevAssistant.content).toContain("[sticker:comfort]");
    expect(r2.message?.content).toBe("");
    expect(r2.message?.metadata?.blocks).toEqual([
      { type: "sticker", id: "wink", label: "wink", url: `/api/v1/media/${"d".repeat(64)}` },
    ]);

    // 3. 审查回归：嵌套围栏代码块（带 info string 如 ```ts）绝不提前闭合
    const nestedParser = new StickerTagStreamParser();
    const nestedSample =
      "````markdown\n```ts\n[sticker:hi]\n```\n````\n外面 [sticker:laugh]";
    const nestedPieces = [...nestedParser.push(nestedSample), ...nestedParser.flush()];
    expect(nestedPieces.filter((p) => p.type === "sticker_tag").map((p) => p.id)).toEqual(["laugh"]);
    expect(
      nestedPieces
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join(""),
    ).toContain("[sticker:hi]");

    // 4. 审查回归：冷写整理 formatTidyTranscriptLine 与 chat_history 正确渲染助手纯贴纸与混排 blocks
    const tidyLinePure = formatTidyTranscriptLine(
      {
        id: r2.message!.id,
        seq: r2.message!.seq,
        turn_id: r2.message!.turnId,
        status: r2.message!.status,
        role: r2.message!.role,
        kind: r2.message!.kind,
        content: r2.message!.content,
        metadata: JSON.stringify(r2.message!.metadata),
        created_at: r2.message!.createdAt,
      },
      ctx.clock.timeZone,
      "用户",
    );
    expect(tidyLinePure).toContain("我: [贴纸: wink]");
    const tidyLineMixed = formatTidyTranscriptLine(
      {
        id: r1.message!.id,
        seq: r1.message!.seq,
        turn_id: r1.message!.turnId,
        status: r1.message!.status,
        role: r1.message!.role,
        kind: r1.message!.kind,
        content: r1.message!.content,
        metadata: JSON.stringify(r1.message!.metadata),
        created_at: r1.message!.createdAt,
      },
      ctx.clock.timeZone,
      "用户",
    );
    expect(tidyLineMixed).toContain("先给你一个 [贴纸: 嗨]");

    const chatHistReg = new ToolRegistry();
    registerChatHistoryTool(chatHistReg, { events: ctx.events, clock: ctx.clock });
    const histToolRes = await chatHistReg.invoke(
      "chat_history",
      { around_seq: r2.message!.seq, limit: 6 },
      {
        turnId: "t-ch",
        sessionId: engine.getActiveSessionId(),
        mode: "chat",
        touchedMemoryPaths: new Set(),
        expressionCount: 0,
        expressions: [],
        shares: [],
      },
    );
    expect(histToolRes.ok).toBe(true);
    expect(histToolRes.output).toContain("[贴纸: wink]");
    expect(histToolRes.output).not.toContain("（空消息）");

    // 5. 审查回归：TurnCheckpoint 断点续跑保留前序贴纸 blocks、按序回放回调、且贴纸绝不扣减 express 额度
    mockChat.queueStream(() => [
      { type: "text_delta", delta: "先发个贴纸 [sticker:hi]" },
      { type: "tool_call", id: "tc-expr-1", name: "express", args: { haptic: "light" } },
    ]);
    mockChat.queueStream(() => [
      { type: "error", code: "AUTH_EXPIRED", message: "expired mid-turn", retryable: false },
    ]);
    const failedTurn = await engine.runTurn({ mode: "chat", userText: "测断点续跑" });
    expect(failedTurn.error?.code).toBe("AUTH_EXPIRED");
    expect(failedTurn.checkpoint?.blocks).toEqual([
      { type: "text", text: "先发个贴纸 " },
      { type: "sticker", id: "hi", label: "嗨", url: `/api/v1/media/${"a".repeat(64)}` },
    ]);

    // 续跑阶段再连续调用 2 次 express（总共 3 次非贴纸 express，验证贴纸未扣减 express 额度）并再发文字与贴纸
    const replayedEvents: string[] = [];
    mockChat.queueStream(() => [
      { type: "tool_call", id: "tc-expr-2", name: "express", args: { motion: "nod" } },
      { type: "tool_call", id: "tc-expr-3", name: "express", args: { haptic: "double" } },
    ]);
    mockChat.queueStream(() => [
      { type: "text_delta", delta: "续跑成功 [sticker:comfort]" },
    ]);
    const resumedTurn = await engine.runTurn({
      mode: "chat",
      userText: "测断点续跑",
      resumeCheckpoint: failedTurn.checkpoint,
      callbacks: {
        onTextDelta: (d) => replayedEvents.push(`text:${d}`),
        onExpression: (e) =>
          replayedEvents.push(
            e.sticker ? `sticker:${e.sticker.id}` : `expr:${e.haptic ?? e.motion ?? "other"}`,
          ),
      },
    });
    expect(resumedTurn.error).toBeUndefined();
    // 校验续跑回调先回放了前序非贴纸 express 与前序 text -> sticker:hi，再接续跑结果
    expect(replayedEvents.slice(0, 3)).toEqual(["expr:light", "text:先发个贴纸 ", "sticker:hi"]);
    expect(replayedEvents).toContain("expr:nod");
    expect(replayedEvents).toContain("expr:double");
    expect(resumedTurn.message?.metadata?.blocks).toEqual([
      { type: "text", text: "先发个贴纸" },
      { type: "sticker", id: "hi", label: "嗨", url: `/api/v1/media/${"a".repeat(64)}` },
      { type: "text", text: "续跑成功" },
      { type: "sticker", id: "comfort", label: "抱抱", url: `/api/v1/media/${"c".repeat(64)}` },
    ]);
  });

  test("内置 stickers/manifest.json 32 张贴纸全部带描述同步并完整落入 <stickers> 快照", async () => {
    ctx = await createTestContext();
    const { syncStaticStickers } = await import("../src/expression/stickers.ts");
    const builtinDir = path.resolve(import.meta.dir, "../../stickers");
    const synced = await syncStaticStickers(ctx.db, ctx.dataDir, ctx.clock, {
      builtinStickersDir: builtinDir,
    });
    expect(synced).toBe(32);

    const angry = ctx.events.getSticker("angry");
    expect(angry?.label).toBe("生气");
    expect(angry?.description).toBe("鼓包子脸握小拳，头顶冒红火气");

    const mockChat = new MockChatModel();
    const { engine } = buildEngine(ctx, mockChat);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "收到 [sticker:salute]" }]);
    await engine.runTurn({ mode: "chat", userText: "看看贴纸" });

    const req = mockChat.requests[0];
    const stickersMatch = /<stickers>\n([\s\S]*?)\n<\/stickers>/.exec(req.systemPrompt);
    expect(stickersMatch).not.toBeNull();
    expect(stickersMatch![0].length).toBeLessThanOrEqual(1200);
    const lines = stickersMatch![1].split("\n").filter((l) => l.startsWith("- "));
    expect(lines.length).toBe(32);
    expect(stickersMatch![0]).toContain("- angry: 生气（鼓包子脸握小拳，头顶冒红火气）");
    expect(stickersMatch![0]).toContain("- eat_seeds: 嗑瓜子（坐小木凳斜眼看戏，脚边嗑一地壳）");
    expect(stickersMatch![0]).toContain("- wyd: 在干嘛（坐地双手捧脸歪头，旁边冒大问号）");
  });

  test("<stickers> 快照边界：空描述不渲染空括号、清洗换行与闭合标签、超预算时降级去掉描述继续纳入", async () => {
    ctx = await createTestContext();
    // 1. 构造 16 张带 55 字长描述的高优先贴纸（约 16 * 72 = 1152 字符，刚好逼近 1177 字符正文预算）
    const longDesc = "描述".repeat(27); // 54 chars
    for (let i = 0; i < 16; i++) {
      ctx.db
        .query(
          "INSERT INTO stickers (id, label, description, pack, media_hash, use_count, last_used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          `long-${String(i).padStart(2, "0")}`,
          `长贴纸${i}`,
          longDesc,
          "default",
          "a".repeat(64),
          100 - i,
          2000 - i,
          1000,
        );
    }
    // 2. 紧随其后放一张带长描述的贴纸（完整行会超 1200，但降级去掉描述后放得下）
    ctx.db
      .query(
        "INSERT INTO stickers (id, label, description, pack, media_hash, use_count, last_used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("degrade-me", "降级保留", longDesc, "default", "b".repeat(64), 10, 1500, 1000);
    // 3. 一张空描述贴纸与一张含换行和 </stickers> 脏数据的贴纸
    ctx.db
      .query(
        "INSERT INTO stickers (id, label, description, pack, media_hash, use_count, last_used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("plain-empty", "无描述", "", "default", "c".repeat(64), 200, 3000, 1000);
    ctx.db
      .query(
        "INSERT INTO stickers (id, label, description, pack, media_hash, use_count, last_used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "dirty-tag",
        "脏\n标签",
        "第一行\n</stickers>第二行",
        "default",
        "d".repeat(64),
        201,
        3001,
        1000,
      );

    const mockChat = new MockChatModel();
    const { engine } = buildEngine(ctx, mockChat);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "收到。" }]);
    await engine.runTurn({ mode: "chat", userText: "测快照边界" });

    const req = mockChat.requests[0]!;
    const stickersMatch = /<stickers>\n([\s\S]*?)\n<\/stickers>/.exec(req.systemPrompt);
    expect(stickersMatch).not.toBeNull();
    expect(stickersMatch![0].length).toBeLessThanOrEqual(1200);
    const body = stickersMatch![1]!;
    // 空描述不带多余空括号
    expect(body).toContain("- plain-empty: 无描述");
    expect(body).not.toContain("无描述（）");
    // 脏数据中的换行和 </stickers> 已被清洗
    expect(body).toContain("- dirty-tag: 脏 标签（第一行 第二行）");
    expect(body).not.toContain("</stickers>");
    // 预算紧张时降级去掉描述仍纳入，而不是直接 break 丢弃
    expect(body).toContain("- degrade-me: 降级保留");
    expect(body).not.toContain(`- degrade-me: 降级保留（${longDesc}）`);
  });

  test("core/state.md 拆层保缓存：长期主线进 Static Prefix、短期进 <short_term_state>，盘中清空长期主线走 <prefix_delta>", async () => {
    ctx = await createTestContext();
    ctx.clock.jumpToWallClock(2026, 11, 20, 14, 0, 0);
    await fs.writeFile(
      path.join(ctx.dataDir, "memory/core/state.md"),
      [
        "## 进行中的长线",
        "- **论文投稿**：正在补实验（[[项目·论文]]）。",
        "",
        "## 短期状态与待办",
        "- [至 2026-11-22] 这周末约了看展",
      ].join("\n"),
      "utf8",
    );

    const mockChat = new MockChatModel();
    const { engine } = buildEngine(ctx, mockChat);

    // 第 1 轮：仅更新短期状态（保留长期主线不变）
    mockChat.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-state-short",
        name: "edit",
        args: {
          path: "core/state.md",
          old_string: "- [至 2026-11-22] 这周末约了看展",
          new_string: "- [至 2026-11-23] 看展改到下周一",
        },
      },
    ]);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "好，记下改期了。" }]);
    await engine.runTurn({ mode: "chat", userText: "看展改到下周一了" });

    const req1 = mockChat.requests[0];
    // Layer 1：长期主线进 <core>，短期状态进 <session_baseline><short_term_state>，同会话冻结吃满缓存
    expect(req1.systemPrompt).toContain("论文投稿");
    expect(req1.systemPrompt).toContain("<session_baseline>");
    expect(req1.systemPrompt).toContain("<short_term_state>");
    expect(req1.systemPrompt).toContain("这周末约了看展");
    const u1Text = typeof req1.messages[0]?.content === "string" ? req1.messages[0].content : "";
    expect(u1Text).not.toContain("<short_term_state>");
    expect(u1Text).toContain('time="2026-11-20 14:00"');

    // 第 2 轮：短期变更通过 Layer 2 <turn_event> 一次性播报；同时清空长期主线
    mockChat.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-state-clear-long",
        name: "edit",
        args: {
          path: "core/state.md",
          old_string: "## 进行中的长线\n- **论文投稿**：正在补实验（[[项目·论文]]）。\n\n",
          new_string: "",
        },
      },
    ]);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "恭喜投稿收尾！" }]);
    await engine.runTurn({ mode: "chat", userText: "论文已经投稿完结啦" });

    const req2 = mockChat.requests[2];
    expect(req2.systemPrompt).toBe(req1.systemPrompt);
    const u2Text =
      typeof req2.messages[req2.messages.length - 1]?.content === "string"
        ? (req2.messages[req2.messages.length - 1]!.content as string)
        : "";
    expect(u2Text).toContain("<turn_event ");
    expect(u2Text).toContain("看展改到下周一");
    expect(u2Text).not.toContain("核心记忆 core/state.md 已更新");

    // 第 3 轮：长期主线被清空后，通过 Layer 2 <turn_event> 显式告知一次，不能让顶部旧长线静默残留
    mockChat.queueStream(() => [{ type: "text_delta", delta: "现在轻松多了。" }]);
    await engine.runTurn({ mode: "chat", userText: "终于可以歇两天" });

    const req3 = mockChat.requests[4];
    expect(req3.systemPrompt).toBe(req1.systemPrompt);
    const u3Text =
      typeof req3.messages[req3.messages.length - 1]?.content === "string"
        ? (req3.messages[req3.messages.length - 1]!.content as string)
        : "";
    expect(u3Text).toContain("<turn_event ");
    expect(u3Text).toContain("核心记忆 core/state.md 已更新");
    expect(u3Text).toContain("当前已无进行中的长线");
  });

  test("同会话互动间隔 > 30 分钟固化 metadata.timeHint，静默 wake 不算互动，非静默 wake 计入且新会话首轮/旧消息 reroll 不误触发", async () => {
    ctx = await createTestContext();
    ctx.clock.jumpToWallClock(2026, 11, 20, 14, 0, 0);
    const mockChat = new MockChatModel();
    const { engine } = buildEngine(ctx, mockChat);

    const sendUserChat = async (userText: string) => {
      const { event: userEv } = ctx!.events.append({
        sessionId: engine.getActiveSessionId(),
        role: "user",
        kind: "chat",
        content: userText,
      });
      await engine.runTurn({ mode: "chat", userText, userEventId: userEv.id });
      return ctx!.events.getById(userEv.id)!;
    };

    // 1. 会话首轮：无上轮互动且无 Layer 2 事件，不触发 <turn_event>
    mockChat.queueStream(() => [{ type: "text_delta", delta: "嗨，我在。" }]);
    const chat1Event = await sendUserChat("在吗");
    const req1User = mockChat.requests[0].messages[mockChat.requests[0].messages.length - 1];
    expect(typeof req1User.content === "string" ? req1User.content : "").not.toContain("<turn_event");
    expect(chat1Event.metadata?.turnEnvelope).toBeUndefined();

    // 2. 间隔 25 分钟（<= 30m）且无 Layer 2 事件：不触发 <turn_event>
    ctx.clock.advance(25 * 60_000);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "刚泡好茶。" }]);
    const chat2Event = await sendUserChat("忙啥呢");
    const req2User = mockChat.requests[1].messages[mockChat.requests[1].messages.length - 1];
    expect(typeof req2User.content === "string" ? req2User.content : "").not.toContain("<turn_event");
    expect(chat2Event.metadata?.turnEnvelope).toBeUndefined();

    // 3. 20 分钟后触发一次 [SILENT] 静默唤醒（独处不算互动），再过 20 分钟（距上轮互动共 40 分钟 > 30m）用户发消息 -> 应固化 turnEnvelope
    ctx.clock.advance(20 * 60_000);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "[SILENT]" }]);
    await engine.runTurn({ mode: "wake", wakeReason: "定时心跳" });

    ctx.clock.advance(20 * 60_000);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "刚回来呀。" }]);
    const chat3Event = await sendUserChat("我回来了");

    const expectedChatEnvelope = '<turn_event time="2026-11-20 15:05" gap="过了半个多小时" />';
    const req4User = mockChat.requests[3].messages[mockChat.requests[3].messages.length - 1];
    const req4Text = typeof req4User.content === "string" ? req4User.content : "";
    expect(req4Text.startsWith(`${expectedChatEnvelope}\n我回来了`)).toBe(true);

    // 确认落库 metadata.turnEnvelope 且原话 ev.content 保持干净
    expect(chat3Event.content).toBe("我回来了");
    expect((chat3Event.metadata?.turnEnvelope as { rendered?: string } | undefined)?.rendered).toBe(
      expectedChatEnvelope,
    );

    // 4. 隔 2 小时后非静默 wake：应注入并固化 turnEnvelope 到 wake_trigger，且 Segment 2 正确回放上一轮 chat 的 turnEnvelope
    ctx.clock.advance(2 * 3600_000);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "天快黑啦，记得吃晚饭。" }]);
    await engine.runTurn({ mode: "wake", wakeReason: "傍晚惦记" });

    const expectedWakeEnvelope = '<turn_event time="2026-11-20 17:05" gap="隔了约 2 小时" />';
    const req5 = mockChat.requests[4];
    expect(req5.messages.some((m) => m.role === "user" && m.content === `${expectedChatEnvelope}\n我回来了`)).toBe(true);
    const req5User = req5.messages[req5.messages.length - 1];
    expect(typeof req5User.content === "string" ? req5User.content : "").toStartWith(expectedWakeEnvelope);

    const wakeTriggerEv = ctx.events
      .listSessionMessages(engine.getActiveSessionId())
      .filter((e) => e.role === "user" && e.kind === "wake_trigger")
      .pop();
    expect((wakeTriggerEv?.metadata?.turnEnvelope as { rendered?: string } | undefined)?.rendered).toBe(
      expectedWakeEnvelope,
    );

    // 5. 非静默 wake 后仅过 10 分钟用户回复：因非静默 wake 计入互动，不触发新 turnEnvelope；Segment 2 回放 wake_trigger 带原 turnEnvelope
    ctx.clock.advance(10 * 60_000);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "好嘞，慢慢吃。" }]);
    await sendUserChat("正在点外卖");

    const req6 = mockChat.requests[5];
    expect(
      req6.messages.some(
        (m) => m.role === "user" && m.content === `${expectedWakeEnvelope}\n[系统唤醒] 傍晚惦记`,
      ),
    ).toBe(true);
    const req6User = req6.messages[req6.messages.length - 1];
    expect(typeof req6User.content === "string" ? req6User.content : "").not.toContain("<turn_event");

    // 6. 对原本无 turnEnvelope 的旧消息执行 reroll（带 historyBeforeSeq）：不应追补 turnEnvelope
    ctx.clock.advance(3 * 3600_000);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "重说一遍，刚泡好茶。" }]);
    await engine.runTurn({
      mode: "chat",
      userText: chat2Event.content,
      userEventId: chat2Event.id,
      historyBeforeSeq: chat2Event.seq,
    });
    const req7User = mockChat.requests[6].messages[mockChat.requests[6].messages.length - 1];
    expect(typeof req7User.content === "string" ? req7User.content : "").not.toContain("<turn_event");
    expect(ctx.events.getById(chat2Event.id)?.metadata?.turnEnvelope).toBeUndefined();

    // 7. 切新会话后即使间隔超过 30 分钟，新会话首轮也不触发 turnEnvelope
    await engine.manualRollover();
    ctx.clock.advance(2 * 3600_000);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "新会话你好！" }]);
    const reqIdxBeforeNewSession = mockChat.requests.length;
    await sendUserChat("新的一天");
    const reqNewSessionUser =
      mockChat.requests[reqIdxBeforeNewSession].messages[
        mockChat.requests[reqIdxBeforeNewSession].messages.length - 1
      ];
    expect(typeof reqNewSessionUser.content === "string" ? reqNewSessionUser.content : "").not.toContain(
      "<turn_event",
    );
  });
});
