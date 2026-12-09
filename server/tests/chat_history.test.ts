import { afterEach, describe, expect, test } from "bun:test";
import { saveConfig } from "../src/core/config.ts";
import { ulid } from "../src/core/ulid.ts";
import { registerChatHistoryTool } from "../src/extensions/chat_history.ts";
import { ToolRegistry, registerCoreTier1Tools, type ToolExecutionContext } from "../src/tools/registry.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let ctx: TestContext | null = null;

function makeToolCtx(): ToolExecutionContext {
  return {
    turnId: "turn-chat-history",
    sessionId: "sess-chat-history",
    mode: "chat",
    touchedMemoryPaths: new Set<string>(),
    expressionCount: 0,
    expressions: [],
    shares: [],
  };
}

function buildRegistry(c: TestContext): ToolRegistry {
  const registry = new ToolRegistry();
  registerCoreTier1Tools(registry, {
    memoryTools: c.tools,
    events: c.events,
    clock: c.clock,
    getConfig: () => c.config,
    saveConfig: (cfg) => saveConfig(c.dataDir, cfg),
  });
  registerChatHistoryTool(registry, {
    events: c.events,
    clock: c.clock,
  });
  return registry;
}

afterEach(async () => {
  if (ctx) {
    await ctx.cleanup();
    ctx = null;
  }
});

describe("Tier 3 只读工具 chat_history + event_fts 模糊检索", () => {
  test("精准关键词优先、中文 2-gram 模糊命中、日期/区间组合过滤与 role 筛选", async () => {
    ctx = await createTestContext();
    const registry = buildRegistry(ctx);
    const toolCtx = makeToolCtx();

    // 2026-11-18
    ctx.clock.jumpToWallClock(2026, 11, 18, 10, 0, 0);
    ctx.events.append({
      sessionId: "sess-1",
      role: "user",
      kind: "chat",
      content: "今天在巷口买了一杯埃塞俄比亚手冲咖啡，花香很明显。",
    });
    ctx.events.append({
      sessionId: "sess-1",
      role: "assistant",
      kind: "chat",
      content: "耶加雪菲的水洗豆通常就是这种清亮花香。",
      thinking: "SECRET_INTERNAL_THINKING_MUST_NOT_LEAK",
    });

    // 2026-11-20
    ctx.clock.jumpToWallClock(2026, 11, 20, 15, 30, 0);
    ctx.events.append({
      sessionId: "sess-2",
      role: "user",
      kind: "chat",
      content: "周末想去海边吹风，顺便带本小说看。",
    });
    ctx.events.append({
      sessionId: "sess-2",
      role: "assistant",
      kind: "wake",
      content: "海边风大记得带件外套，咖啡也可以装保温杯带着。",
    });

    // 1. 确认注册在 Tier 3 且可通过 tool_search 发现
    expect(registry.getTier1Definitions().map((t) => t.name)).not.toContain("chat_history");
    const searchRes = await registry.invoke("tool_search", { query: "聊天记录 原话" }, toolCtx);
    expect(searchRes.ok).toBe(true);
    expect(searchRes.output).toContain("chat_history");

    // 2. 精准搜索 + 绝不泄露 thinking
    const exactRes = await registry.invoke(
      "tool_call",
      { name: "chat_history", arguments: { query: "手冲咖啡" } },
      toolCtx,
    );
    expect(exactRes.ok).toBe(true);
    expect(exactRes.output).toContain("埃塞俄比亚手冲咖啡");
    expect(exactRes.output).not.toContain("SECRET_INTERNAL_THINKING_MUST_NOT_LEAK");

    // 3. 中文 2-gram 模糊命中（输入与原话不完全连续的子串，通过 event_fts 命中）
    const fuzzyRes = await registry.invoke(
      "tool_call",
      { name: "chat_history", arguments: { query: "手冲花香" } },
      toolCtx,
    );
    expect(fuzzyRes.ok).toBe(true);
    expect(fuzzyRes.output).toContain("模糊命中");
    expect(fuzzyRes.output).toContain("埃塞俄比亚手冲咖啡");

    // 4. 按单日查询 + role 过滤
    const dateRes = await registry.invoke(
      "tool_call",
      { name: "chat_history", arguments: { date: "2026-11-20", role: "user" } },
      toolCtx,
    );
    expect(dateRes.ok).toBe(true);
    expect(dateRes.output).toContain("周末想去海边吹风");
    expect(dateRes.output).not.toContain("保温杯");
    expect(dateRes.output).not.toContain("埃塞俄比亚");

    // 5. 日期区间 + query 组合查询
    const comboRes = await registry.invoke(
      "tool_call",
      { name: "chat_history", arguments: { query: "咖啡", from: "2026-11-19", to: "2026-11-20" } },
      toolCtx,
    );
    expect(comboRes.ok).toBe(true);
    expect(comboRes.output).toContain("保温杯");
    expect(comboRes.output).not.toContain("埃塞俄比亚");
  });

  test("around_seq 展开上下文、撤回不对称性、删除过滤与历史直插行自动补索引", async () => {
    ctx = await createTestContext();
    const registry = buildRegistry(ctx);
    const toolCtx = makeToolCtx();

    // 模拟搬家脚本直接 INSERT INTO events（未经过 EventStore.append）
    const tHist = Date.UTC(2026, 5, 10, 4, 0, 0);
    ctx.db
      .query(
        `INSERT INTO events (
          id, seq, session_id, turn_id, client_message_id,
          group_id, version, status, role, kind,
          source, fonds, activity, content, thinking, metadata, created_at
        ) VALUES (?, ?, 'import-1', 't-imp', 'imp-1', NULL, 1, 'active', 'user', 'chat', 'import', 'test', NULL, ?, NULL, NULL, ?)`,
      )
      .run(ulid(tHist), 1, "六月初去书店买了一本关于建筑声学的书。", tHist);

    ctx.clock.jumpToWallClock(2026, 11, 20, 18, 0, 0);
    const e2 = ctx.events.append({
      sessionId: "sess-a",
      role: "user",
      kind: "chat",
      content: "今晚想吃番茄牛腩。",
    }).event;
    const e3 = ctx.events.append({
      sessionId: "sess-a",
      role: "user",
      kind: "chat",
      content: "USER_RETRACTED_SECRET_WORD",
    }).event;
    const e4 = ctx.events.append({
      sessionId: "sess-a",
      role: "assistant",
      kind: "chat",
      content: "番茄牛腩配米饭很香。",
    }).event;
    const e5 = ctx.events.append({
      sessionId: "sess-a",
      role: "user",
      kind: "chat",
      content: "USER_DELETED_SECRET_WORD",
    }).event;

    // 撤回 e3，软删 e5
    expect(ctx.events.retract(e3.id, "user").ok).toBe(true);
    expect(ctx.events.softDelete(e5.id).deleted).toBe(true);

    // 1. 直接 SQL 导入的历史行即使在已有更高 seq 写入 event_fts 后，仍会在首次搜索被全量回填并支持 2-gram 模糊命中
    const importedRes = await registry.invoke(
      "tool_call",
      { name: "chat_history", arguments: { query: "建筑的书" } },
      toolCtx,
    );
    expect(importedRes.ok).toBe(true);
    expect(importedRes.output).toContain("模糊命中");
    expect(importedRes.output).toContain("关于建筑声学的书");

    // 1.5 纯语音/纯图片消息（空正文）应展示语义标记而非留空
    const eVoice = ctx.events.append({
      sessionId: "sess-a",
      role: "user",
      kind: "chat",
      content: "",
      metadata: { voiceClip: { mediaHash: "h-voice", durationSec: 9 } },
    }).event;
    const voiceAround = await registry.invoke(
      "tool_call",
      { name: "chat_history", arguments: { around_seq: eVoice.seq, limit: 4 } },
      toolCtx,
    );
    expect(voiceAround.ok).toBe(true);
    expect(voiceAround.output).toContain("[语音 9秒]");

    // 1.6 不存在或已删除的 around_seq 应明确报未找到，不泄露全库最新消息
    const missingAround = await registry.invoke(
      "tool_call",
      { name: "chat_history", arguments: { around_seq: 999999 } },
      toolCtx,
    );
    expect(missingAround.ok).toBe(true);
    expect(missingAround.output).toContain("未找到 #999999");

    const deletedAround = await registry.invoke(
      "tool_call",
      { name: "chat_history", arguments: { around_seq: e5.seq } },
      toolCtx,
    );
    expect(deletedAround.ok).toBe(true);
    expect(deletedAround.output).toContain(`未找到 #${e5.seq}`);

    // 2. 用户撤回与已删除消息绝不能被关键词搜到
    const retractedSearch = await registry.invoke(
      "tool_call",
      { name: "chat_history", arguments: { query: "RETRACTED_SECRET" } },
      toolCtx,
    );
    expect(retractedSearch.ok).toBe(true);
    expect(retractedSearch.output).toContain("未找到");
    expect(retractedSearch.output).not.toContain("USER_RETRACTED_SECRET_WORD");
    expect(retractedSearch.output).not.toContain(`#${e3.seq}`);

    const deletedSearch = await registry.invoke(
      "tool_call",
      { name: "chat_history", arguments: { query: "USER_DELETED_SECRET_WORD" } },
      toolCtx,
    );
    expect(deletedSearch.ok).toBe(true);
    expect(deletedSearch.output).toContain("未找到");

    // 3. around_seq 展开上下文：定位 e4，看到 e2、e3 仅显示撤回占位、绝不泄 e3 原文与 e5
    const aroundRes = await registry.invoke(
      "tool_call",
      { name: "chat_history", arguments: { around_seq: e4.seq, limit: 10 } },
      toolCtx,
    );
    expect(aroundRes.ok).toBe(true);
    expect(aroundRes.output).toContain(`#${e2.seq}`);
    expect(aroundRes.output).toContain("今晚想吃番茄牛腩");
    expect(aroundRes.output).toContain("（对方撤回了一条消息）");
    expect(aroundRes.output).not.toContain("USER_RETRACTED_SECRET_WORD");
    expect(aroundRes.output).not.toContain("USER_DELETED_SECRET_WORD");
    expect(aroundRes.output).toContain("定位");
  });

  test("参数校验：缺参、非法日期格式与起止倒挂均被 guard 拦截", async () => {
    ctx = await createTestContext();
    const registry = buildRegistry(ctx);
    const toolCtx = makeToolCtx();

    const emptyRes = await registry.invoke(
      "tool_call",
      { name: "chat_history", arguments: {} },
      toolCtx,
    );
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.output).toContain("请至少提供");

    const badDate = await registry.invoke(
      "tool_call",
      { name: "chat_history", arguments: { date: "2026-02-30" } },
      toolCtx,
    );
    expect(badDate.ok).toBe(false);
    expect(badDate.output).toContain("格式非法");

    const badRange = await registry.invoke(
      "tool_call",
      { name: "chat_history", arguments: { from: "2026-11-25", to: "2026-11-20" } },
      toolCtx,
    );
    expect(badRange.ok).toBe(false);
    expect(badRange.output).toContain("不能晚于");
  });
});
