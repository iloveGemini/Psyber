import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { createApp } from "../src/api/app.ts";
import { mergeRecallConfig, saveConfig } from "../src/core/config.ts";
import type { DecisionClient } from "../src/core/decision.ts";
import type { EmbeddingClient } from "../src/core/embedding.ts";
import { DirectEngine, type ActiveTurnSnapshot } from "../src/engine/direct.ts";
import { runMemoryTidyTask } from "../src/engine/tidy.ts";
import { SseHub, type SseFrame } from "../src/engine/sse.ts";
import { PiAiChatClient } from "../src/llm/client.ts";
import { registerCoreTier1Tools } from "../src/tools/core_tools.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("waitUntil timed out");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("消息链路四项修复回归（召回复用 / 唤醒与忙碌排队顺序 / 多步唤醒实时快照 / 多步中断重试）", () => {
  let ctx: TestContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup();
      ctx = null;
    }
  });

  test("1. 未编辑消息时 API 报错重试与 reroll 复用召回结果（零重复 Embedding/Decision），编辑消息后重新召回", async () => {
    ctx = await createTestContext();
    ctx.config.recall = mergeRecallConfig(ctx.config.recall, {
      catalogScanMaxCards: 0,
      gate: {
        enabled: true,
        threshold: 0.45,
      },
    });
    await saveConfig(ctx.dataDir, ctx.config);

    await ctx.tools.write(
      "episodes/2026/11/20/ep-coffee.md",
      [
        "---",
        "title: 城南手冲咖啡馆约定",
        "kind: episode",
        "tags: [咖啡, 约定]",
        "when_to_recall: 提到城南那家手冲咖啡馆或咖啡约定",
        "---",
        "上周约好下回再去城南那家手冲咖啡馆喝耶加雪菲。",
        "",
      ].join("\n"),
    );
    await ctx.index.reindexAll();

    let embedCalls = 0;
    const countingEmbedding: EmbeddingClient = {
      modelKey: "mock-embed-v1",
      isConfigured: () => true,
      embed: async () => {
        embedCalls += 1;
        return new Float32Array([1, 0, 0, 0]);
      },
      embedBatch: async (texts) => {
        embedCalls += 1;
        return texts.map(() => new Float32Array([1, 0, 0, 0]));
      },
    };

    let decideCalls = 0;
    const countingDecision: DecisionClient = {
      decide: async (req) => {
        decideCalls += 1;
        const answers: Record<string, { noul: number; verdict: boolean }> = {};
        for (const key of Object.keys(req.questions)) {
          answers[key] = { noul: 0.92, verdict: true };
        }
        return { answers };
      },
    };

    const mockChat = new MockChatModel();
    const registry = new ToolRegistry();
    registerCoreTier1Tools(registry, {
      memoryTools: ctx.tools,
      events: ctx.events,
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      saveConfig: (cfg) => saveConfig(ctx!.dataDir, cfg),
    });

    const sse = new SseHub();
    const frames: SseFrame[] = [];
    const unsub = sse.subscribe((f) => frames.push(f));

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
      embedding: countingEmbedding,
      decisionClient: countingDecision,
      retryDelaysMs: [0, 0],
    });

    const app = createApp({
      version: "0.1.0",
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      events: ctx.events,
      getActiveSessionId: () => engine.getActiveSessionId(),
      db: ctx.db,
      sse,
      engine,
    });
    const authHeaders = {
      Authorization: `Bearer ${ctx.authToken}`,
      "Content-Type": "application/json",
    };

    // 首轮发送：Step 0 直接报错（耗尽 3 次尝试）
    mockChat.queueStream(() => [
      { type: "error", code: "PROVIDER_ERROR", message: "upstream 502", retryable: true },
    ]);
    mockChat.queueStream(() => [
      { type: "error", code: "PROVIDER_ERROR", message: "upstream 502", retryable: true },
    ]);
    mockChat.queueStream(() => [
      { type: "error", code: "PROVIDER_ERROR", message: "upstream 502", retryable: true },
    ]);

    const sendRes = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        clientMessageId: "cm-recall-reuse-1",
        content: "还记得城南那家手冲咖啡馆的约定吗？",
      }),
    });
    expect(sendRes.status).toBe(202);
    const { turnId: turn1, message: userMsg } = (await sendRes.json()) as {
      turnId: string;
      message: { id: string };
    };
    await waitUntil(() => frames.some((f) => f.event === "turn.error" && f.data.turnId === turn1));

    const embedAfterFirst = embedCalls;
    const decideAfterFirst = decideCalls;
    expect(embedAfterFirst).toBeGreaterThan(0);
    expect(decideAfterFirst).toBeGreaterThan(0);

    // API 报错原地重试：不得再次调用 Embedding 或 Decision，且仍注入原召回并克隆 recall_traces
    mockChat.queueStream(() => [{ type: "text_delta", delta: "记得呀，上次约了喝耶加雪菲。" }]);
    const retryRes = await app.request(`/api/v1/turns/${turn1}/retry`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(retryRes.status).toBe(202);
    const { turnId: turn2 } = (await retryRes.json()) as { turnId: string };
    await waitUntil(() => frames.some((f) => f.event === "turn.done" && f.data.turnId === turn2));

    expect(embedCalls).toBe(embedAfterFirst);
    expect(decideCalls).toBe(decideAfterFirst);
    const retryPromptText = String(mockChat.requests[mockChat.requests.length - 1]!.messages.at(-1)?.content ?? "");
    expect(retryPromptText).toContain("城南手冲咖啡馆约定");
    const retryRecallRes = await app.request(`/api/v1/turns/${turn2}/recall`, { headers: authHeaders });
    const retryRecallJson = (await retryRecallRes.json()) as { items: Array<{ cardPath: string }> };
    expect(retryRecallJson.items.some((i) => i.cardPath === "episodes/2026/11/20/ep-coffee.md")).toBe(true);

    // Reroll：同样未编辑用户内容，不得再次调用 Embedding 或 Decision，且保留召回与 traces
    const histAfterRetry = ctx.events.listHistory({ limit: 10 }).items;
    const assistantMsg = histAfterRetry.find((e) => e.role === "assistant" && e.turnId === turn2)!;
    mockChat.queueStream(() => [{ type: "text_delta", delta: "当然记得，耶加雪菲还等着我们呢。" }]);
    const rerollRes = await app.request(`/api/v1/chat/messages/${assistantMsg.id}/reroll`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(rerollRes.status).toBe(202);
    const { turnId: turn3 } = (await rerollRes.json()) as { turnId: string };
    await waitUntil(() => frames.some((f) => f.event === "turn.done" && f.data.turnId === turn3));

    expect(embedCalls).toBe(embedAfterFirst);
    expect(decideCalls).toBe(decideAfterFirst);
    const rerollPromptText = String(mockChat.requests[mockChat.requests.length - 1]!.messages.at(-1)?.content ?? "");
    expect(rerollPromptText).toContain("城南手冲咖啡馆约定");
    const rerollRecallRes = await app.request(`/api/v1/turns/${turn3}/recall`, { headers: authHeaders });
    const rerollRecallJson = (await rerollRecallRes.json()) as { items: Array<{ cardPath: string }> };
    expect(rerollRecallJson.items.some((i) => i.cardPath === "episodes/2026/11/20/ep-coffee.md")).toBe(true);

    // 用户重新编辑消息内容：生成新的 userEventId，必须正常重新触发 Embedding/Decision
    mockChat.queueStream(() => [{ type: "text_delta", delta: "改喝拿铁也可以。" }]);
    const editRes = await app.request(`/api/v1/chat/messages/${userMsg.id}/edit`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ content: "对了，城南那家咖啡馆有没有冰拿铁？" }),
    });
    expect(editRes.status).toBe(202);
    const { turnId: turn4 } = (await editRes.json()) as { turnId: string };
    await waitUntil(() => frames.some((f) => f.event === "turn.done" && f.data.turnId === turn4));
    expect(embedCalls > embedAfterFirst || decideCalls > decideAfterFirst).toBe(true);

    unsub();
  });

  test("2. 唤醒轮与忙碌轮进行中发来用户消息：排队用户消息顺延至尾部，时间线与后续模型历史严格保序", async () => {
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

    const sse = new SseHub();
    const frames: SseFrame[] = [];
    const unsub = sse.subscribe((f) => frames.push(f));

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

    const app = createApp({
      version: "0.1.0",
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      events: ctx.events,
      getActiveSessionId: () => engine.getActiveSessionId(),
      db: ctx.db,
      sse,
      engine,
    });
    const authHeaders = {
      Authorization: `Bearer ${ctx.authToken}`,
      "Content-Type": "application/json",
    };

    // 场景 A：唤醒轮执行中途，用户发来消息 U1
    let wakeStarted!: () => void;
    const wakeStartedP = new Promise<void>((r) => (wakeStarted = r));
    let releaseWake!: () => void;
    const wakeGate = new Promise<void>((r) => (releaseWake = r));

    mockChat.queueStream(async function* () {
      yield { type: "text_delta", delta: "刚醒来看看窗外，" };
      wakeStarted();
      await wakeGate;
      yield { type: "text_delta", delta: "今天阳光不错。" };
    });
    mockChat.queueStream(() => [{ type: "text_delta", delta: "收到你的早安啦！" }]);

    const wakePromise = engine.runTurn({
      mode: "wake",
      turnId: "turn-wake-order",
      wakeReason: "早晨自主唤醒",
      callbacks: {
        onTurnStart: (info) => sse.emit("turn.start", info),
        onTextDelta: (delta) => sse.emit("turn.text", { turnId: "turn-wake-order", delta }),
        onWakeTriggerPersisted: (ev) => sse.emit("message.created", { message: ev }),
        onAssistantPersisted: (ev) => sse.emit("message.created", { message: ev }),
        onTurnDone: (info) => sse.emit("turn.done", info),
      },
    });
    await wakeStartedP;

    const sendU1Res = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientMessageId: "cm-during-wake", content: "早安，你醒啦？" }),
    });
    expect(sendU1Res.status).toBe(202);
    const { turnId: u1TurnId, message: u1Initial } = (await sendU1Res.json()) as {
      turnId: string;
      message: { id: string; seq: number };
    };

    releaseWake();
    await wakePromise;
    await waitUntil(() => frames.some((f) => f.event === "turn.done" && f.data.turnId === u1TurnId));

    const histA = ctx.events.listHistory({ limit: 20 }).items;
    expect(histA.map((e) => `${e.role}:${e.kind}`)).toEqual([
      "user:wake_trigger",
      "assistant:wake",
      "user:chat",
      "assistant:chat",
    ]);
    expect(histA[2]!.id).toBe(u1Initial.id);
    expect(histA[2]!.seq).toBeGreaterThan(histA[1]!.seq);
    expect(
      frames.some(
        (f) =>
          f.event === "message.updated" &&
          f.data.action === "reorder" &&
          (f.data.message as { id?: string; seq?: number } | undefined)?.id === u1Initial.id &&
          ((f.data.message as { seq?: number } | undefined)?.seq ?? 0) > u1Initial.seq,
      ),
    ).toBe(true);

    // 场景 B：忙碌的普通聊天轮 T2 执行中途，连续发来 U3 与 U4
    let t2Started!: () => void;
    const t2StartedP = new Promise<void>((r) => (t2Started = r));
    let releaseT2!: () => void;
    const t2Gate = new Promise<void>((r) => (releaseT2 = r));

    mockChat.queueStream(async function* () {
      yield { type: "text_delta", delta: "先回第一句" };
      t2Started();
      await t2Gate;
      yield { type: "text_delta", delta: "。" };
    });
    mockChat.queueStream(() => [{ type: "text_delta", delta: "再回第二句。" }]);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "最后回第三句。" }]);

    const res2 = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientMessageId: "cm-busy-2", content: "消息二" }),
    });
    expect(res2.status).toBe(202);
    await t2StartedP;

    const res3 = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientMessageId: "cm-busy-3", content: "消息三" }),
    });
    const res4 = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientMessageId: "cm-busy-4", content: "消息四" }),
    });
    expect(res3.status).toBe(202);
    expect(res4.status).toBe(202);
    const { turnId: t4 } = (await res4.json()) as { turnId: string };

    releaseT2();
    await waitUntil(() => frames.some((f) => f.event === "turn.done" && f.data.turnId === t4));

    // 消息三这一轮构造历史时绝不能提前看到还在排队的「消息四」
    const reqForMsg3 = mockChat.requests[mockChat.requests.length - 2]!;
    const reqForMsg3Text = reqForMsg3.messages
      .slice(0, -1)
      .map((m) => (typeof m.content === "string" ? m.content : ""))
      .join("\n");
    expect(reqForMsg3Text).not.toContain("消息四");

    const histB = ctx.events.listHistory({ limit: 20 }).items;
    expect(histB.slice(-6).map((e) => `${e.role}:${e.content}`)).toEqual([
      "user:消息二",
      "assistant:先回第一句。",
      "user:消息三",
      "assistant:再回第二句。",
      "user:消息四",
      "assistant:最后回第三句。",
    ]);

    unsub();
  });

  test("3. 多步唤醒轮中途打开客户端：进入工具步即转前台可见，/chat/history 返回完整 activeTurn 快照且 SSE 无缝续传", async () => {
    ctx = await createTestContext();
    await ctx.tools.write("core/state.md", "---\ntitle: 状态\n---\n- 记事本正常\n");

    const mockChat = new MockChatModel();
    const registry = new ToolRegistry();
    registerCoreTier1Tools(registry, {
      memoryTools: ctx.tools,
      events: ctx.events,
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      saveConfig: (cfg) => saveConfig(ctx!.dataDir, cfg),
    });

    const sse = new SseHub();
    const frames: SseFrame[] = [];
    const unsub = sse.subscribe((f) => frames.push(f));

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

    const app = createApp({
      version: "0.1.0",
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      events: ctx.events,
      getActiveSessionId: () => engine.getActiveSessionId(),
      db: ctx.db,
      sse,
      engine,
    });
    const authHeaders = { Authorization: `Bearer ${ctx.authToken}` };

    let step1MidReached!: () => void;
    const step1MidP = new Promise<void>((r) => (step1MidReached = r));
    let releaseStep1!: () => void;
    const step1Gate = new Promise<void>((r) => (releaseStep1 = r));

    // Step 0：无正文，仅有思考 + read 工具调用
    mockChat.queueStream(() => [
      { type: "thinking_delta", delta: "先翻一下近期状态。" },
      { type: "tool_call", id: "tc-wake-multi-1", name: "read", args: { path: "core/state.md" } },
    ]);
    // Step 1：继续思考 + 流式输出一半后暂停，模拟用户此时才打开客户端
    mockChat.queueStream(async function* () {
      yield { type: "thinking_delta", delta: "看到了，可以打个招呼。" };
      yield { type: "text_delta", delta: "早安，刚翻了翻笔记" };
      step1MidReached();
      await step1Gate;
      yield { type: "text_delta", delta: "，今天也顺顺利利。" };
    });

    const wakeTurnId = "turn-wake-multistep-live";
    const wakePromise = engine.runTurn({
      mode: "wake",
      turnId: wakeTurnId,
      wakeReason: "早晨自主唤醒",
      callbacks: {
        onTurnStart: (info) => sse.emit("turn.start", info),
        onThinkingDelta: (delta, step) =>
          sse.emit("turn.thinking", {
            turnId: wakeTurnId,
            delta,
            ...(step !== undefined ? { step } : {}),
          }),
        onToolProgress: (info) => sse.emit("turn.tool", { ...info }),
        onTextDelta: (delta) => sse.emit("turn.text", { turnId: wakeTurnId, delta }),
        onWakeTriggerPersisted: (ev) => sse.emit("message.created", { message: ev }),
        onAssistantPersisted: (ev) => sse.emit("message.created", { message: ev }),
        onTurnDone: (info) => sse.emit("turn.done", info),
      },
    });

    await step1MidP;

    // 校验 Step 0 进入工具调用时已先发 turn.start 再发 turn.tool
    const startIdx = frames.findIndex((f) => f.event === "turn.start" && f.data.turnId === wakeTurnId);
    const toolIdx = frames.findIndex((f) => f.event === "turn.tool" && f.data.turnId === wakeTurnId);
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(toolIdx).toBeGreaterThan(startIdx);

    // 模拟用户在此刻才打开客户端拉取 /chat/history
    const midRes = await app.request("/api/v1/chat/history", { headers: authHeaders });
    expect(midRes.status).toBe(200);
    const midJson = (await midRes.json()) as {
      activeTurnId: string | null;
      latestStreamSeq: number;
      activeTurn?: ActiveTurnSnapshot;
    };
    expect(midJson.activeTurnId).toBe(wakeTurnId);
    expect(midJson.activeTurn).toBeDefined();
    expect(midJson.activeTurn!.mode).toBe("wake");
    expect(midJson.activeTurn!.thinking).toContain("先翻一下近期状态。");
    expect(midJson.activeTurn!.thinking).toContain("看到了，可以打个招呼。");
    expect(midJson.activeTurn!.tools.some((t) => t.callId === "tc-wake-multi-1" && t.status === "done")).toBe(true);
    expect(midJson.activeTurn!.text).toBe("早安，刚翻了翻笔记");
    expect(midJson.activeTurn!.journalSteps.length).toBeGreaterThanOrEqual(2);

    // 放行 Step 1 后，从快照的 latestStreamSeq 续传 SSE 只会拿到剩余增量与收尾事件（无重复无遗漏）
    releaseStep1();
    await wakePromise;

    const replay = sse.replaySince(midJson.latestStreamSeq);
    const replayedText = replay.frames
      .filter((f) => f.event === "turn.text")
      .map((f) => String(f.data.delta ?? ""))
      .join("");
    expect(replayedText).toBe("，今天也顺顺利利。");
    expect(replay.frames.some((f) => f.event === "turn.done" && f.data.turnId === wakeTurnId)).toBe(true);

    unsub();
  });

  test("4. 单轮多步中间步骤 API 出错：Reroll 失败可断点重试（不再 409 已完成），上游异常断流/空返不误落盘", async () => {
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

    let counterRuns = 0;
    registry.register({
      name: "step_counter",
      tier: 3,
      security: "auto",
      description: "测试多步断点仅执行一次的计数器",
      tags: ["demo"],
      parameters: { type: "object", properties: {} },
      execute: async () => {
        counterRuns += 1;
        return { ok: true, output: `run=${counterRuns}` };
      },
    });

    const sse = new SseHub();
    const frames: SseFrame[] = [];
    const unsub = sse.subscribe((f) => frames.push(f));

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

    const app = createApp({
      version: "0.1.0",
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      events: ctx.events,
      getActiveSessionId: () => engine.getActiveSessionId(),
      db: ctx.db,
      sse,
      engine,
    });
    const authHeaders = {
      Authorization: `Bearer ${ctx.authToken}`,
      "Content-Type": "application/json",
    };

    // 场景 A：Reroll 多步在 Step 1 报错 -> 点击重试应走断点续跑而非返 409「该轮对话已完成，无需重试」
    mockChat.queueStream(() => [{ type: "text_delta", delta: "旧版回复" }]);
    const res1 = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientMessageId: "cm-reroll-multi-1", content: "帮我查一查" }),
    });
    const { turnId: tInit } = (await res1.json()) as { turnId: string };
    await waitUntil(() => frames.some((f) => f.event === "turn.done" && f.data.turnId === tInit));
    const oldAssistant = ctx.events.listHistory({ limit: 10 }).items.find((e) => e.turnId === tInit && e.role === "assistant")!;

    // Reroll Step 0 执行工具，Step 1 报错（3 次尝试全失败）
    mockChat.queueStream(() => [
      { type: "tool_call", id: "tc-rr-1", name: "tool_call", args: { name: "step_counter", arguments: {} } },
    ]);
    mockChat.queueStream(() => [
      { type: "error", code: "PROVIDER_ERROR", message: "step1 502", retryable: true },
    ]);
    mockChat.queueStream(() => [
      { type: "error", code: "PROVIDER_ERROR", message: "step1 502", retryable: true },
    ]);
    mockChat.queueStream(() => [
      { type: "error", code: "PROVIDER_ERROR", message: "step1 502", retryable: true },
    ]);

    const rerollRes = await app.request(`/api/v1/chat/messages/${oldAssistant.id}/reroll`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(rerollRes.status).toBe(202);
    const { turnId: rerollTurn1, groupId } = (await rerollRes.json()) as {
      turnId: string;
      groupId: string;
    };
    await waitUntil(() => frames.some((f) => f.event === "turn.error" && f.data.turnId === rerollTurn1));
    expect(counterRuns).toBe(1);
    // 失败时旧版本已安全临时恢复为 active
    expect(ctx.events.getById(oldAssistant.id)?.status).toBe("active");

    // 收到 turn.error 后立刻点击重试：绝不能返回 409，且直接复用 Step 0 检查点不重跑 step_counter
    mockChat.queueStream(() => [{ type: "text_delta", delta: "重摇续跑成功（run=1）！" }]);
    const retryRerollRes = await app.request(`/api/v1/turns/${rerollTurn1}/retry`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(retryRerollRes.status).toBe(202);
    const { turnId: rerollTurn2 } = (await retryRerollRes.json()) as { turnId: string };
    await waitUntil(() => frames.some((f) => f.event === "turn.done" && f.data.turnId === rerollTurn2));

    expect(counterRuns).toBe(1);
    expect(ctx.events.getById(oldAssistant.id)?.status).toBe("candidate");
    const v2Assistant = ctx.events
      .listHistory({ limit: 10 })
      .items.find((e) => e.turnId === rerollTurn2 && e.role === "assistant")!;
    expect(v2Assistant.content).toBe("重摇续跑成功（run=1）！");
    expect(v2Assistant.groupId).toBe(groupId);
    expect(v2Assistant.version).toBe(2);

    // 场景 B：普通多步对话 Step 0 调用工具 + set_mood，Step 1 意外空流断开 -> 绝不误落盘 Step 0，重试直接续跑
    mockChat.queueStream(() => [
      { type: "text_delta", delta: "我先看看，" },
      { type: "tool_call", id: "tc-drop-1", name: "tool_call", args: { name: "step_counter", arguments: {} } },
      { type: "tool_call", id: "tc-drop-2", name: "set_mood", args: { text: "翻资料中" } },
    ]);
    // Step 1 模拟上游连接静默断开（零 chunk 无 stopReason）
    mockChat.queueStream(() => []);

    const resDrop = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientMessageId: "cm-drop-step1", content: "再查另一件事" }),
    });
    expect(resDrop.status).toBe(202);
    const { turnId: dropTurn1, message: dropUserMsg } = (await resDrop.json()) as {
      turnId: string;
      message: { id: string };
    };
    await waitUntil(() => frames.some((f) => f.event === "turn.error" && f.data.turnId === dropTurn1));
    expect(counterRuns).toBe(2);
    // 绝不能把未完成的 Step 0 落盘为助手回复，也不应提前落盘 mood.updated 破坏断点
    expect(ctx.events.hasAssistantReplyForTurn(dropTurn1, dropUserMsg.id)).toBe(false);
    expect(ctx.events.listHistory({ limit: 20 }).items.some((e) => e.kind === "mood.updated")).toBe(false);

    mockChat.queueStream(() => [{ type: "text_delta", delta: "查好啦！" }]);
    const retryDropRes = await app.request(`/api/v1/turns/${dropTurn1}/retry`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(retryDropRes.status).toBe(202);
    const { turnId: dropTurn2 } = (await retryDropRes.json()) as { turnId: string };
    await waitUntil(() => frames.some((f) => f.event === "turn.done" && f.data.turnId === dropTurn2));

    expect(counterRuns).toBe(2);
    const histAfterDrop = ctx.events.listHistory({ limit: 20 }).items;
    const dropReplyIdx = histAfterDrop.findIndex((e) => e.turnId === dropTurn2 && e.role === "assistant");
    const moodNoticeIdx = histAfterDrop.findIndex((e) => e.kind === "mood.updated");
    expect(dropReplyIdx).toBeGreaterThan(-1);
    expect(histAfterDrop[dropReplyIdx]!.content).toBe("我先看看，查好啦！");
    expect(moodNoticeIdx).toBeGreaterThan(dropReplyIdx);

    // 场景 C：PiAiChatClient 收到非用户中止的上游 reason="aborted" 必须透出 error 而非静默结束
    const fakeModels = {
      streamSimple: async function* () {
        yield {
          type: "error",
          reason: "aborted",
          error: { errorMessage: "upstream stream aborted unexpectedly" },
        };
      },
    } as unknown as Models;
    const fakeModel = {
      id: "test-model",
      provider: "openai",
      api: "openai-responses",
      contextWindow: 128000,
      maxTokens: 4096,
      reasoning: false,
    } as unknown as Model<Api>;
    const piClient = new PiAiChatClient(fakeModels, fakeModel, "sk-test");
    const ac = new AbortController();
    const chunks = [];
    for await (const ch of piClient.stream({
      purpose: "chat",
      systemPrompt: "sys",
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
      tools: [],
      signal: ac.signal,
    })) {
      chunks.push(ch);
    }
    expect(chunks).toEqual([
      {
        type: "error",
        code: "PROVIDER_ERROR",
        message: "upstream stream aborted unexpectedly",
        retryable: true,
      },
    ]);

    unsub();
  });

  test("5. 审查回归：Reroll 失败后时间线变更拒绝重试、工具步后仅吐思考断流不误落盘、排队用户消息被软删直接短路", async () => {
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

    let toolRuns = 0;
    registry.register({
      name: "review_probe",
      tier: 3,
      security: "auto",
      description: "验证审查回归仅执行一次的工具",
      tags: ["demo"],
      parameters: { type: "object", properties: {} },
      execute: async () => {
        toolRuns += 1;
        return { ok: true, output: `probe=${toolRuns}` };
      },
    });

    const sse = new SseHub();
    const frames: SseFrame[] = [];
    const unsub = sse.subscribe((f) => frames.push(f));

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

    const app = createApp({
      version: "0.1.0",
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      events: ctx.events,
      getActiveSessionId: () => engine.getActiveSessionId(),
      db: ctx.db,
      sse,
      engine,
    });
    const authHeaders = {
      Authorization: `Bearer ${ctx.authToken}`,
      "Content-Type": "application/json",
    };

    // 5A. 工具步后仅吐出 thinking_delta 随后静默断流（无 text / 无 tool_call / 无 stopReason）：必须报错并保留断点，不得误落盘
    mockChat.queueStream(() => [
      { type: "tool_call", id: "tc-think-drop", name: "tool_call", args: { name: "review_probe", arguments: {} } },
    ]);
    mockChat.queueStream(() => [
      { type: "thinking_delta", delta: "刚想到一半网络就断了..." },
    ]);

    const thinkDropSend = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientMessageId: "cm-think-drop", content: "测一下思考断流" }),
    });
    expect(thinkDropSend.status).toBe(202);
    const { turnId: tdTurn1, message: tdUser } = (await thinkDropSend.json()) as {
      turnId: string;
      message: { id: string };
    };
    await waitUntil(() => frames.some((f) => f.event === "turn.error" && f.data.turnId === tdTurn1));
    expect(toolRuns).toBe(1);
    expect(ctx.events.hasAssistantReplyForTurn(tdTurn1, tdUser.id)).toBe(false);

    mockChat.queueStream(() => [{ type: "text_delta", delta: "断点续跑补齐正文！" }]);
    const tdRetryRes = await app.request(`/api/v1/turns/${tdTurn1}/retry`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(tdRetryRes.status).toBe(202);
    const { turnId: tdTurn2 } = (await tdRetryRes.json()) as { turnId: string };
    await waitUntil(() => frames.some((f) => f.event === "turn.done" && f.data.turnId === tdTurn2));
    expect(toolRuns).toBe(1);
    const firstAssistant = ctx.events
      .listHistory({ limit: 10 })
      .items.find((e) => e.turnId === tdTurn2 && e.role === "assistant")!;
    expect(firstAssistant.content).toBe("断点续跑补齐正文！");

    // 5B-1. Reroll 失败恢复旧回复后，若后方已产生新对话 -> 再次 retry 该失败 reroll 必须返 409 禁止错序插入
    mockChat.queueStream(() => [{ type: "error", code: "PROVIDER_ERROR", message: "fail1", retryable: true }]);
    mockChat.queueStream(() => [{ type: "error", code: "PROVIDER_ERROR", message: "fail2", retryable: true }]);
    mockChat.queueStream(() => [{ type: "error", code: "PROVIDER_ERROR", message: "fail3", retryable: true }]);
    const rr1Res = await app.request(`/api/v1/chat/messages/${firstAssistant.id}/reroll`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(rr1Res.status).toBe(202);
    const { turnId: rr1Turn } = (await rr1Res.json()) as { turnId: string };
    await waitUntil(() => frames.some((f) => f.event === "turn.error" && f.data.turnId === rr1Turn));

    // 用户接着发了新消息并收到回复
    mockChat.queueStream(() => [{ type: "text_delta", delta: "新话题回复。" }]);
    const nextMsgRes = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientMessageId: "cm-after-rr1", content: "聊个新话题" }),
    });
    expect(nextMsgRes.status).toBe(202);
    const { turnId: nextTurn } = (await nextMsgRes.json()) as { turnId: string };
    await waitUntil(() => frames.some((f) => f.event === "turn.done" && f.data.turnId === nextTurn));

    const retryStaleReroll = await app.request(`/api/v1/turns/${rr1Turn}/retry`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(retryStaleReroll.status).toBe(409);
    expect(ctx.events.getById(firstAssistant.id)?.status).toBe("active");

    // 5B-2. Reroll 失败恢复旧回复后，若用户软删了旧回复 -> retry 该失败 reroll 必须返 409 禁止复活已删消息
    const latestAssistant = ctx.events
      .listHistory({ limit: 10 })
      .items.find((e) => e.turnId === nextTurn && e.role === "assistant")!;
    mockChat.queueStream(() => [{ type: "error", code: "PROVIDER_ERROR", message: "fail1", retryable: true }]);
    mockChat.queueStream(() => [{ type: "error", code: "PROVIDER_ERROR", message: "fail2", retryable: true }]);
    mockChat.queueStream(() => [{ type: "error", code: "PROVIDER_ERROR", message: "fail3", retryable: true }]);
    const rr2Res = await app.request(`/api/v1/chat/messages/${latestAssistant.id}/reroll`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(rr2Res.status).toBe(202);
    const { turnId: rr2Turn } = (await rr2Res.json()) as { turnId: string };
    await waitUntil(() => frames.some((f) => f.event === "turn.error" && f.data.turnId === rr2Turn));

    const delRes = await app.request(`/api/v1/chat/messages/${latestAssistant.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delRes.status).toBe(200);

    const retryDeletedReroll = await app.request(`/api/v1/turns/${rr2Turn}/retry`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(retryDeletedReroll.status).toBe(409);

    // 5C. 排队等待 turnMutex 的用户消息在等待期间被软删 -> 拿到锁后直接短路不调用 LLM 也不写孤立回复
    let busyStarted!: () => void;
    const busyStartedP = new Promise<void>((r) => (busyStarted = r));
    let releaseBusy!: () => void;
    const busyGate = new Promise<void>((r) => (releaseBusy = r));

    mockChat.queueStream(async function* () {
      yield { type: "text_delta", delta: "忙着回第一条" };
      busyStarted();
      await busyGate;
      yield { type: "text_delta", delta: "。" };
    });

    const busyRes = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientMessageId: "cm-busy-keep", content: "第一条保留" }),
    });
    expect(busyRes.status).toBe(202);
    const { turnId: busyTurn } = (await busyRes.json()) as { turnId: string };
    await busyStartedP;

    const reqCountDuringBusy = mockChat.requests.length;
    const queuedDelRes = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientMessageId: "cm-queued-delete", content: "排队后立刻删除" }),
    });
    expect(queuedDelRes.status).toBe(202);
    const { message: queuedUserMsg } = (await queuedDelRes.json()) as { message: { id: string } };

    const delQueuedRes = await app.request(`/api/v1/chat/messages/${queuedUserMsg.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delQueuedRes.status).toBe(200);

    releaseBusy();
    await waitUntil(() => frames.some((f) => f.event === "turn.done" && f.data.turnId === busyTurn));
    await engine.waitForTurnIdle();

    // 被删排队消息不得额外触发任何 LLM 调用，也不得落盘孤立回复
    expect(mockChat.requests.length).toBe(reqCountDuringBusy);
    const finalHist = ctx.events.listHistory({ limit: 20 }).items;
    expect(finalHist.some((e) => e.id === queuedUserMsg.id)).toBe(false);
    expect(finalHist.at(-1)?.turnId).toBe(busyTurn);

    unsub();
  });

  test("6. 深度审查回归：moveEventToTail 整理游标按 seq 不漏消息、非 Reroll 重试互斥防并发双发、Step 0 断流/异常不误落盘、显式 activityHint 重摇命中缓存", async () => {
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

    registry.register({
      name: "boom_tool",
      tier: 3,
      security: "auto",
      description: "测试 Step 0 抛异常的工具",
      tags: ["demo"],
      parameters: { type: "object", properties: {} },
      execute: async () => {
        throw new Error("boom in step 0");
      },
    });

    const sse = new SseHub();
    const frames: SseFrame[] = [];
    const unsub = sse.subscribe((f) => frames.push(f));

    let embedCalls = 0;
    const countingEmbedding: EmbeddingClient = {
      modelKey: "mock-embed-v2",
      isConfigured: () => true,
      embed: async () => {
        embedCalls += 1;
        return new Float32Array([1, 0, 0, 0]);
      },
      embedBatch: async (texts) => {
        embedCalls += 1;
        return texts.map(() => new Float32Array([1, 0, 0, 0]));
      },
    };
    let decideCalls = 0;
    const countingDecision: DecisionClient = {
      decide: async (req) => {
        decideCalls += 1;
        const answers: Record<string, { noul: number; verdict: boolean }> = {};
        for (const k of Object.keys(req.questions)) {
          answers[k] = { noul: 0.9, verdict: true };
        }
        return { answers };
      },
    };

    ctx.config.recall = mergeRecallConfig(ctx.config.recall, {
      catalogScanMaxCards: 0,
      gate: { enabled: true, threshold: 0.45 },
    });
    await saveConfig(ctx.dataDir, ctx.config);
    await ctx.tools.write(
      "episodes/2026/11/20/ep-book.md",
      "---\ntitle: 读书会约定\nkind: episode\ntags: [读书]\nwhen_to_recall: 提到读书会\n---\n约好周末分享书单。\n",
    );
    await ctx.index.reindexAll();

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
      embedding: countingEmbedding,
      decisionClient: countingDecision,
      retryDelaysMs: [0, 0],
    });

    const app = createApp({
      version: "0.1.0",
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      events: ctx.events,
      getActiveSessionId: () => engine.getActiveSessionId(),
      db: ctx.db,
      sse,
      engine,
    });
    const authHeaders = {
      Authorization: `Bearer ${ctx.authToken}`,
      "Content-Type": "application/json",
    };

    // 6A. moveEventToTail 后 M2.id < R1.id 但 M2.seq > R1.seq：daily_wrapup 与 onBedtimeCompleted 必须按 seq 识别 M2 不漏整理
    const sessId = engine.getActiveSessionId();
    const { event: m2 } = ctx.events.append({
      sessionId: sessId,
      role: "user",
      kind: "chat",
      content: "排队进入的消息 M2",
    });
    ctx.clock.advance(2000);
    const { event: r1 } = ctx.events.append({
      sessionId: sessId,
      role: "assistant",
      kind: "wake",
      content: "在途唤醒回复 R1",
    });
    expect(m2.id < r1.id).toBe(true);
    const moved = ctx.events.moveEventToTail(m2.id);
    expect(moved.moved).toBe(true);
    expect(moved.event!.seq).toBeGreaterThan(r1.seq);
    expect(moved.event!.id).toBe(m2.id);

    ctx.events.setCursor("daily_wrapup", r1.id);
    // onBedtimeCompleted 必须识别出 seq > r1.seq 的 M2，不能误判无新消息而直接换段
    expect(await engine.onBedtimeCompleted(r1.id)).toBe(false);
    // excludeEventIds 应跳过仍在排队中的 M2
    const skippedTidy = await runMemoryTidyTask(
      {
        db: ctx.db,
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        events: ctx.events,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: mockChat,
        getConfig: () => ctx!.config,
      },
      { taskType: "daily_wrapup", excludeEventIds: new Set([m2.id]) },
    );
    expect(skippedTidy.processedEvents).toBe(0);

    // 不排除时，daily_wrapup 必须按 seq > r1.seq 捞出 M2 并推进游标至 M2.id
    mockChat.queueStream(() => [{ type: "text_delta", delta: '{"summary": "已消化 M2"}' }]);
    const normalTidy = await runMemoryTidyTask(
      {
        db: ctx.db,
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        events: ctx.events,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: mockChat,
        getConfig: () => ctx!.config,
      },
      { taskType: "daily_wrapup" },
    );
    expect(normalTidy.ok).toBe(true);
    expect(normalTidy.processedEvents).toBe(1);
    expect(ctx.events.getCursor("daily_wrapup")).toBe(m2.id);

    // 6B. Step 0 仅吐出 thinking 随后静默断流（无正文/无工具/无 stopReason）-> 必须报 PROVIDER_ERROR 且不落盘空助手消息
    mockChat.queueStream(() => [{ type: "thinking_delta", delta: "刚起头思考就断流了" }]);
    const s0DropRes = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientMessageId: "cm-s0-think-drop", content: "首步思考断流" }),
    });
    expect(s0DropRes.status).toBe(202);
    const { turnId: s0DropTurn, message: s0DropUser } = (await s0DropRes.json()) as {
      turnId: string;
      message: { id: string };
    };
    await waitUntil(() => frames.some((f) => f.event === "turn.error" && f.data.turnId === s0DropTurn));
    expect(ctx.events.hasAssistantReplyForTurn(s0DropTurn, s0DropUser.id)).toBe(false);

    // 6C. 非 Reroll 重试在有在途 wake 时返 409 TURN_IN_PROGRESS；无在途轮时连击两次重试，第二次返 409 防并发双发
    let wakeHeld!: () => void;
    const wakeHeldP = new Promise<void>((r) => (wakeHeld = r));
    let releaseWake!: () => void;
    const wakeGate = new Promise<void>((r) => (releaseWake = r));
    mockChat.queueStream(async function* () {
      yield { type: "text_delta", delta: "正在醒来..." };
      wakeHeld();
      await wakeGate;
      yield { type: "text_delta", delta: "完了。" };
    });
    const wakeP = engine.runTurn({ mode: "wake", turnId: "turn-wake-block-retry", wakeReason: "测试互斥" });
    await wakeHeldP;

    const retryDuringWake = await app.request(`/api/v1/turns/${s0DropTurn}/retry`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(retryDuringWake.status).toBe(409);

    releaseWake();
    await wakeP;

    let retryStarted!: () => void;
    const retryStartedP = new Promise<void>((r) => (retryStarted = r));
    let releaseRetry!: () => void;
    const retryGate = new Promise<void>((r) => (releaseRetry = r));
    mockChat.queueStream(async function* () {
      yield { type: "text_delta", delta: "正常续上" };
      retryStarted();
      await retryGate;
      yield { type: "text_delta", delta: "回复。" };
    });
    const retryOnce = await app.request(`/api/v1/turns/${s0DropTurn}/retry`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(retryOnce.status).toBe(202);
    const { turnId: retryTurnOk } = (await retryOnce.json()) as { turnId: string };
    await retryStartedP;
    const retryDouble = await app.request(`/api/v1/turns/${s0DropTurn}/retry`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(retryDouble.status).toBe(409);
    releaseRetry();
    await waitUntil(() => frames.some((f) => f.event === "turn.done" && f.data.turnId === retryTurnOk));

    // 6D. Step 0 连续调工具：第一个 set_mood、第二个抛异常 -> 不得在无助手回复时提前写出 mood.updated
    mockChat.queueStream(() => [
      { type: "tool_call", id: "tc-s0-mood", name: "set_mood", args: { text: "测试个签" } },
      { type: "tool_call", id: "tc-s0-boom", name: "tool_call", args: { name: "boom_tool", arguments: {} } },
    ]);
    const boomRes = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientMessageId: "cm-s0-boom", content: "触发首步异常" }),
    });
    expect(boomRes.status).toBe(202);
    const { turnId: boomTurn } = (await boomRes.json()) as { turnId: string };
    await waitUntil(() => frames.some((f) => f.event === "turn.error" && f.data.turnId === boomTurn));
    expect(ctx.events.listHistory({ limit: 30 }).items.some((e) => e.kind === "mood.updated")).toBe(false);

    // 6E. 无活跃活动时手工传 activityHint：reroll 应延续 metadata.activityHint 并命中 turnRecallCache（零重复 Embedding/Decision）
    mockChat.queueStream(() => [{ type: "text_delta", delta: "周末读书会见！" }]);
    const hintRes = await app.request("/api/v1/chat/messages", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        clientMessageId: "cm-explicit-hint",
        content: "还记得周末读书会的约定吗？",
        activityHint: "book_club",
      }),
    });
    expect(hintRes.status).toBe(202);
    const { turnId: hintTurn1 } = (await hintRes.json()) as { turnId: string };
    await waitUntil(() => frames.some((f) => f.event === "turn.done" && f.data.turnId === hintTurn1));
    const embedAfterHint = embedCalls;
    const decideAfterHint = decideCalls;
    const hintAssistant = ctx.events
      .listHistory({ limit: 20 })
      .items.find((e) => e.turnId === hintTurn1 && e.role === "assistant")!;

    mockChat.queueStream(() => [{ type: "text_delta", delta: "重摇也记得周末读书会！" }]);
    const hintReroll = await app.request(`/api/v1/chat/messages/${hintAssistant.id}/reroll`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(hintReroll.status).toBe(202);
    const { turnId: hintTurn2 } = (await hintReroll.json()) as { turnId: string };
    await waitUntil(() => frames.some((f) => f.event === "turn.done" && f.data.turnId === hintTurn2));
    expect(embedCalls).toBe(embedAfterHint);
    expect(decideCalls).toBe(decideAfterHint);

    unsub();
  });
});
