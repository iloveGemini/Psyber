import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { createApp } from "../src/api/app.ts";
import { saveConfig } from "../src/core/config.ts";
import { MediaStore } from "../src/core/media.ts";
import { DirectEngine, isSilentWakeModelOutput } from "../src/engine/direct.ts";
import { formatTidyTranscriptLine } from "../src/engine/tidy.ts";
import {
  AsideStreamFilter,
  couldBeAsideStartPrefix,
  isPureAsideOutput,
  splitTrailingAside,
} from "../src/expression/express.ts";
import { registerChatHistoryTool } from "../src/extensions/chat_history.ts";
import { ToolRegistry, registerCoreTier1Tools } from "../src/tools/registry.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

let ctx: TestContext | null = null;

function buildEngine(c: TestContext, mockChat: MockChatModel) {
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
    }),
  };
}

afterEach(async () => {
  if (ctx) {
    await ctx.cleanup();
    ctx = null;
  }
});

describe("心里话 <aside> 流式解析与工具函数", () => {
  test("逐字符流式切分 <aside>，普通 <3 / <div> 即刻放行不吞字，未闭合兜底绝不漏屏", () => {
    const filter = new AsideStreamFilter();
    const input = "我也喜欢你 <3 还有 <div>\n<aside>今天他语气有点累，先不追问</aside>";
    let streamedVisible = "";
    for (const ch of input) {
      streamedVisible += filter.push(ch);
    }
    const tail = filter.flush();
    streamedVisible += tail.visible;

    expect(streamedVisible).toBe("我也喜欢你 <3 还有 <div>\n");
    expect(tail.sawAsideTag).toBe(true);
    expect(tail.aside).toBe("今天他语气有点累，先不追问");

    // 验证 <3 失配时立即释放缓冲（不等流结束）
    const immediate = new AsideStreamFilter();
    expect(immediate.push("<")).toBe("");
    expect(immediate.push("3")).toBe("<3");
    expect(immediate.push(" <d")).toBe(" <d");

    // 验证未闭合 <aside> 断流兜底：后续内容全部归入 aside，不漏到 visible
    const unclosed = new AsideStreamFilter();
    let vis2 = "";
    vis2 += unclosed.push("晚安呀。\n<asi");
    vis2 += unclosed.push("de>他好像忘记吃药了，明天再提");
    const tail2 = unclosed.flush();
    vis2 += tail2.visible;
    expect(vis2).toBe("晚安呀。\n");
    expect(tail2.sawAsideTag).toBe(true);
    expect(tail2.aside).toBe("他好像忘记吃药了，明天再提");
  });

  test("跳过行内代码与围栏代码块里的 <aside>，不误切正常技术回答", () => {
    const sample =
      "HTML 里可以用 `<aside>侧边栏</aside>`，示例：\n```html\n<aside>导航</aside>\n```\n就这样！\n<ASIDE>顺手记一下他在学前端</ASIDE>";
    const split = splitTrailingAside(sample);
    expect(split.sawAsideTag).toBe(true);
    expect(split.visible).toContain("`<aside>侧边栏</aside>`");
    expect(split.visible).toContain("```html\n<aside>导航</aside>\n```");
    expect(split.visible).toContain("就这样！");
    expect(split.aside).toBe("顺手记一下他在学前端");
  });

  test("couldBeAsideStartPrefix / isPureAsideOutput / isSilentWakeModelOutput 判定准确", () => {
    expect(couldBeAsideStartPrefix("<")).toBe(true);
    expect(couldBeAsideStartPrefix("<as")).toBe(true);
    expect(couldBeAsideStartPrefix("<aside>放空")).toBe(true);
    expect(couldBeAsideStartPrefix("<ASIDE>放空")).toBe(true);
    expect(couldBeAsideStartPrefix("<3")).toBe(false);
    expect(couldBeAsideStartPrefix("你好")).toBe(false);

    expect(isPureAsideOutput("<aside>刚看过一眼，不打扰</aside>")).toBe(true);
    expect(isPureAsideOutput("<aside></aside>")).toBe(true);
    expect(isPureAsideOutput("   <aside>未闭合也算纯心里话")).toBe(true);
    expect(isPureAsideOutput("嗨！\n<aside>顺手记一下</aside>")).toBe(false);
    expect(isPureAsideOutput("普通回复")).toBe(false);

    expect(isSilentWakeModelOutput("<aside>这段剧情太紧张，先不插嘴</aside>")).toBe(true);
    expect(isSilentWakeModelOutput("<aside></aside>")).toBe(true);
    expect(isSilentWakeModelOutput("[SILENT]")).toBe(true);
    expect(isSilentWakeModelOutput("嗨，刚忙完。\n<aside>不急着说</aside>")).toBe(false);
  });
});

describe("DirectEngine chat / wake 心里话全链路（零漏屏、同会话回灌、整理轮、换段消散）", () => {
  test("chat 模式：末尾 <aside> 不上屏、不进 content/FTS/timeline/chat_history，但落盘 metadata.aside 并在同会话回灌，换段后自然消散", async () => {
    ctx = await createTestContext();
    const mockChat = new MockChatModel(1000);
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

    const streamed: string[] = [];
    mockChat.queueStream(() => [
      { type: "text_delta", delta: "早点休息吧，明天再聊。" },
      { type: "text_delta", delta: "\n<asi" },
      { type: "text_delta", delta: "de>独门暗号XY99：他今晚提了两次加班，有点撑不住</aside>" },
    ]);

    const r1 = await engine.runTurn({
      mode: "chat",
      userText: "今天好累啊",
      callbacks: {
        onTextDelta: (d) => streamed.push(d),
      },
    });

    // 1) 流式前台与落库 content 零泄漏
    expect(streamed.join("")).toBe("早点休息吧，明天再聊。\n");
    expect(r1.text).toBe("早点休息吧，明天再聊。");
    expect(r1.message?.content).toBe("早点休息吧，明天再聊。");
    expect(r1.message?.metadata?.aside).toBe("独门暗号XY99：他今晚提了两次加班，有点撑不住");

    // 2) HTTP /api/v1/chat/history 的 timeline item 剥离 aside
    const histRes = await app.request("/api/v1/chat/history", {
      headers: { authorization: `Bearer ${ctx.authToken}` },
    });
    expect(histRes.status).toBe(200);
    const histBody = (await histRes.json()) as {
      items: Array<{ id: string; content: string; metadata?: Record<string, unknown> }>;
    };
    const item1 = histBody.items.find((it) => it.id === r1.message?.id);
    expect(item1?.content).toBe("早点休息吧，明天再聊。");
    expect(item1?.metadata?.aside).toBeUndefined();

    // 3) chat_history 与 FTS 均搜不到、也不展示心里话
    const chatHistReg = new ToolRegistry();
    registerChatHistoryTool(chatHistReg, { events: ctx.events, clock: ctx.clock });
    const searchRes = await chatHistReg.invoke(
      "chat_history",
      { query: "独门暗号XY99" },
      {
        turnId: "t-ch-1",
        sessionId: engine.getActiveSessionId(),
        mode: "chat",
        touchedMemoryPaths: new Set(),
        expressionCount: 0,
        expressions: [],
        shares: [],
      },
    );
    expect(searchRes.ok).toBe(true);
    expect(searchRes.output).toContain("未找到匹配");
    expect(searchRes.output).not.toContain("早点休息吧");

    const aroundRes = await chatHistReg.invoke(
      "chat_history",
      { around_seq: r1.message!.seq, limit: 4 },
      {
        turnId: "t-ch-2",
        sessionId: engine.getActiveSessionId(),
        mode: "chat",
        touchedMemoryPaths: new Set(),
        expressionCount: 0,
        expressions: [],
        shares: [],
      },
    );
    expect(aroundRes.ok).toBe(true);
    expect(aroundRes.output).toContain("早点休息吧，明天再聊。");
    expect(aroundRes.output).not.toContain("独门暗号XY99");

    // 4) 同会话下一轮：history messages 回灌 \n<aside>...</aside>
    mockChat.queueStream(() => [
      { type: "text_delta", delta: "嗯，我陪着你。" },
      { type: "usage", inputTokens: 600, outputTokens: 200, totalTokens: 800 },
    ]);
    const r2 = await engine.runTurn({ mode: "chat", userText: "嗯嗯" });
    expect(r2.rolledOver).toBe(true);

    const req2 = mockChat.requests[1]!;
    const prevAssistant = req2.messages.find((m) => m.role === "assistant");
    expect(prevAssistant && prevAssistant.role === "assistant" && prevAssistant.content).toBe(
      "早点休息吧，明天再聊。\n<aside>独门暗号XY99：他今晚提了两次加班，有点撑不住</aside>",
    );

    // 5) 换段后新会话的 <continuity> 不带心里话（自然散掉）
    mockChat.queueStream(() => [{ type: "text_delta", delta: "新的一天。" }]);
    await engine.runTurn({ mode: "chat", userText: "早呀" });
    const req3 = mockChat.requests[2]!;
    expect(req3.systemPrompt).toContain("<continuity>");
    expect(req3.systemPrompt).toContain("早点休息吧，明天再聊。");
    expect(req3.systemPrompt).not.toContain("独门暗号XY99");
  });

  test("chat 模式中途 abort 且 <aside> 未闭合时，已输出正文保留、未闭合心里话绝不漏屏", async () => {
    ctx = await createTestContext();
    const mockChat = new MockChatModel();
    const { engine } = buildEngine(ctx, mockChat);

    const ac = new AbortController();
    const streamed: string[] = [];
    mockChat.queueStream(async function* () {
      yield { type: "text_delta", delta: "好嘞，先这样。" };
      yield { type: "text_delta", delta: "\n<aside>中途被掐断的私密念头" };
      ac.abort();
      yield { type: "text_delta", delta: "不该出现的尾句</aside>" };
    });

    const res = await engine.runTurn({
      mode: "chat",
      userText: "测中途断流",
      signal: ac.signal,
      callbacks: { onTextDelta: (d) => streamed.push(d) },
    });

    expect(res.aborted).toBe(true);
    expect(streamed.join("")).toBe("好嘞，先这样。\n");
    expect(res.text).toBe("好嘞，先这样。");
    expect(res.message?.content).toBe("好嘞，先这样。");
    expect(res.message?.metadata?.aside).toBe("中途被掐断的私密念头");
  });

  test("wake 模式：纯 <aside> 与空 <aside></aside> 替代 [SILENT] 静默落库并按原样回灌，兼容旧 [SILENT]", async () => {
    ctx = await createTestContext();
    const mockChat = new MockChatModel();
    const { engine } = buildEngine(ctx, mockChat);

    // 1) 纯 <aside>...</aside>
    const emitted1: string[] = [];
    mockChat.queueStream(() => [
      { type: "text_delta", delta: "<asi" },
      { type: "text_delta", delta: "de>这段剧情正到高潮，不插嘴</aside>" },
    ]);
    const w1 = await engine.runTurn({
      mode: "wake",
      wakeReason: "伴看画面变化",
      callbacks: {
        onTurnStart: () => emitted1.push("start"),
        onTextDelta: () => emitted1.push("text"),
        onTurnDone: () => emitted1.push("done"),
      },
    });
    expect(w1.silent).toBe(true);
    expect(emitted1).toEqual([]);
    expect(w1.message?.content).toBe("[SILENT]");
    expect(w1.message?.metadata?.silent).toBe(true);
    expect(w1.message?.metadata?.aside).toBe("这段剧情正到高潮，不插嘴");

    // 2) 空 <aside></aside>（放空）
    const emitted2: string[] = [];
    mockChat.queueStream(() => [{ type: "text_delta", delta: "<aside></aside>" }]);
    const w2 = await engine.runTurn({
      mode: "wake",
      wakeReason: "定时心跳",
      callbacks: {
        onTurnStart: () => emitted2.push("start"),
        onTextDelta: () => emitted2.push("text"),
      },
    });
    expect(w2.silent).toBe(true);
    expect(emitted2).toEqual([]);
    expect(w2.message?.content).toBe("[SILENT]");
    expect(w2.message?.metadata?.silent).toBe(true);
    expect(w2.message?.metadata?.aside).toBe("");

    // 3) 旧格式 [SILENT] 仍向后兼容
    mockChat.queueStream(() => [{ type: "text_delta", delta: "[SILENT]" }]);
    const w3 = await engine.runTurn({ mode: "wake", wakeReason: "兼容旧格式" });
    expect(w3.silent).toBe(true);
    expect(w3.message?.content).toBe("[SILENT]");
    expect(w3.message?.metadata?.silent).toBe(true);
    expect(w3.message?.metadata?.aside).toBeUndefined();

    // 4) 同会话下一轮校验历史回灌格式
    mockChat.queueStream(() => [{ type: "text_delta", delta: "刚看完啦。" }]);
    await engine.runTurn({ mode: "chat", userText: "看完了吗" });

    const req4 = mockChat.requests[3]!;
    const assistantMsgs = req4.messages
      .filter((m) => m.role === "assistant")
      .map((m) => (m.role === "assistant" ? m.content : ""));
    expect(assistantMsgs).toEqual([
      "<aside>这段剧情正到高潮，不插嘴</aside>",
      "<aside></aside>",
      "[SILENT]",
    ]);
  });

  test("冷写整理 formatTidyTranscriptLine 正确透出心里话且脱敏", async () => {
    ctx = await createTestContext();
    const now = ctx.clock.now();

    const normalWithAside = formatTidyTranscriptLine(
      {
        id: "e1",
        seq: 1,
        turn_id: "t1",
        status: "done",
        role: "assistant",
        kind: "chat",
        content: "明天记得带伞。",
        metadata: JSON.stringify({ aside: "他每次下雨都容易忘带伞" }),
        created_at: now,
      },
      ctx.clock.timeZone,
      "小川",
    );
    expect(normalWithAside).toContain("我: 明天记得带伞。（心里话：他每次下雨都容易忘带伞）");

    const silentWithAside = formatTidyTranscriptLine(
      {
        id: "e2",
        seq: 2,
        turn_id: "t2",
        status: "done",
        role: "assistant",
        kind: "wake",
        content: "[SILENT]",
        metadata: JSON.stringify({ silent: true, aside: "刚看他还在忙，不打扰" }),
        created_at: now,
      },
      ctx.clock.timeZone,
      "小川",
    );
    expect(silentWithAside).toContain("我: [未发言｜心里话：刚看他还在忙，不打扰]");

    const silentEmptyAside = formatTidyTranscriptLine(
      {
        id: "e3",
        seq: 3,
        turn_id: "t3",
        status: "done",
        role: "assistant",
        kind: "wake",
        content: "[SILENT]",
        metadata: JSON.stringify({ silent: true, aside: "" }),
        created_at: now,
      },
      ctx.clock.timeZone,
      "小川",
    );
    expect(silentEmptyAside).toContain("我: [保持安静，未发言]");
  });

  test("回归 P1 #2 & P3：</aside> 后正文/贴纸不丢失、前瞻缓冲即时放行、支持波浪号围栏与反斜杠转义", () => {
    const afterText = splitTrailingAside("<aside>他好像误会了</aside>不是的，我的意思是……");
    expect(afterText.sawAsideTag).toBe(true);
    expect(afterText.visible).toBe("不是的，我的意思是……");
    expect(afterText.aside).toBe("他好像误会了");

    const withSticker = splitTrailingAside("晚安<aside>记一下</aside>[sticker:wave]");
    expect(withSticker.sawAsideTag).toBe(true);
    expect(withSticker.visible).toBe("晚安[sticker:wave]");
    expect(withSticker.aside).toBe("记一下");

    const multiAside = splitTrailingAside("<aside>第一句</aside>正文<aside>第二句</aside>");
    expect(multiAside.sawAsideTag).toBe(true);
    expect(multiAside.visible).toBe("正文");
    expect(multiAside.aside).toBe("第一句\n第二句");

    expect(couldBeAsideStartPrefix("<aside>算了</aside>不对，还是说一句")).toBe(false);
    expect(couldBeAsideStartPrefix("<aside>算了</aside>   ")).toBe(true);
    expect(couldBeAsideStartPrefix("<aside>第一句</aside>\n<aside>第二句")).toBe(true);

    const tildeFence = splitTrailingAside("示例：\n~~~html\n<aside>nav</aside>\n~~~\n完");
    expect(tildeFence.sawAsideTag).toBe(false);
    expect(tildeFence.visible).toContain("~~~html\n<aside>nav</aside>\n~~~");

    const escaped = splitTrailingAside("写成 \\<aside>示例\\</aside> 就不会被切掉");
    expect(escaped.sawAsideTag).toBe(false);
    expect(escaped.visible).toBe("写成 \\<aside>示例\\</aside> 就不会被切掉");
  });

  test("回归 P1 #1：wake 多步工具调用时，Step 0 的 <aside> 不吞掉 Step 1 正式回复且保留心里话", async () => {
    ctx = await createTestContext();
    const mockChat = new MockChatModel();
    const { engine } = buildEngine(ctx, mockChat);

    mockChat.queueStream(() => [
      { type: "text_delta", delta: "<aside>先去查查</aside>" },
      { type: "tool_call", id: "tc_1", name: "glob", args: { pattern: "core/*.md" } },
      { type: "usage", inputTokens: 10, outputTokens: 10, totalTokens: 20, stopReason: "toolUse" },
    ]);
    mockChat.queueStream(() => [
      { type: "text_delta", delta: "查到啦，明天有雨。" },
      { type: "usage", inputTokens: 10, outputTokens: 10, totalTokens: 20, stopReason: "stop" },
    ]);

    const streamedText: string[] = [];
    let silenceCount = 0;
    const res = await engine.runTurn({
      mode: "wake",
      wakeReason: "定时心跳",
      callbacks: {
        onTextDelta: (d) => streamedText.push(d),
        onTurnSilence: () => {
          silenceCount += 1;
        },
      },
    });

    expect(mockChat.requests.length).toBe(2);
    expect(res.silent).toBe(false);
    expect(silenceCount).toBe(0);
    expect(res.text).toBe("查到啦，明天有雨。");
    expect(streamedText.join("")).toBe("查到啦，明天有雨。");
    expect(res.message?.content).toBe("查到啦，明天有雨。");
    expect(res.message?.metadata?.aside).toBe("先去查查");
  });

  test("回归 P3：wake 多步工具调用且两步都写 <aside> 最终静默时，合并保留两步心里话", async () => {
    ctx = await createTestContext();
    const mockChat = new MockChatModel();
    const { engine } = buildEngine(ctx, mockChat);

    mockChat.queueStream(() => [
      { type: "text_delta", delta: "<aside>先记一笔</aside>" },
      { type: "tool_call", id: "tc_2", name: "glob", args: { pattern: "core/*.md" } },
      { type: "usage", inputTokens: 10, outputTokens: 10, totalTokens: 20, stopReason: "toolUse" },
    ]);
    mockChat.queueStream(() => [
      { type: "text_delta", delta: "<aside>还是不打扰</aside>" },
      { type: "usage", inputTokens: 10, outputTokens: 10, totalTokens: 20, stopReason: "stop" },
    ]);

    const res = await engine.runTurn({ mode: "wake", wakeReason: "定时心跳" });
    expect(res.silent).toBe(true);
    expect(res.message?.content).toBe("[SILENT]");
    expect(res.message?.metadata?.aside).toBe("先记一笔\n还是不打扰");
  });

  test("回归 P2 #3：chat 模式纯 <aside> 或截断在 <aside> 内时，不落空白助手气泡并返回可重试错误", async () => {
    ctx = await createTestContext();
    const mockChat = new MockChatModel();
    const { engine } = buildEngine(ctx, mockChat);

    // 1) chat 模式纯 <aside>
    mockChat.queueStream(() => [
      { type: "text_delta", delta: "<aside>他好像不想多说，先记着</aside>" },
      { type: "usage", inputTokens: 10, outputTokens: 10, totalTokens: 20, stopReason: "stop" },
    ]);
    const errors1: string[] = [];
    const res1 = await engine.runTurn({
      mode: "chat",
      userText: "算了不说了",
      callbacks: {
        onTurnError: (e) => errors1.push(e.code),
      },
    });
    expect(errors1).toEqual(["PROVIDER_ERROR"]);
    expect(res1.message).toBeNull();
    const assistants1 = ctx.events
      .listHistory({ limit: 20 })
      .items.filter((e) => e.role === "assistant");
    expect(assistants1.length).toBe(0);

    // 2) chat 模式 maxTokens 截断在 <aside> 内
    mockChat.queueStream(() => [
      { type: "text_delta", delta: "<aside>写一半被截断了" },
      { type: "usage", inputTokens: 10, outputTokens: 10, totalTokens: 20, stopReason: "length" },
    ]);
    const errors2: string[] = [];
    const res2 = await engine.runTurn({
      mode: "chat",
      userText: "还在吗",
      callbacks: {
        onTurnError: (e) => errors2.push(e.code),
      },
    });
    expect(errors2).toEqual(["PROVIDER_ERROR"]);
    expect(res2.message).toBeNull();
    const assistants2 = ctx.events
      .listHistory({ limit: 20 })
      .items.filter((e) => e.role === "assistant");
    expect(assistants2.length).toBe(0);
  });
});
