import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApp, toTimelineItem } from "../src/api/app.ts";
import { saveConfig } from "../src/core/config.ts";
import { DirectEngine } from "../src/engine/direct.ts";
import { SseHub } from "../src/engine/sse.ts";
import { clipHeadTail, formatTidyTranscriptLine } from "../src/engine/tidy.ts";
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

describe("tool / wake_trigger / silent 全量落库、同段回放、头尾 500 字截断与同会话级联删改", () => {
  test("独处 wake 调工具后 [SILENT]：原始行为全量落库、前端粗粒度透出、同段跨轮原样回放不断链", async () => {
    ctx = await createTestContext();
    await ctx.tools.write("core/state.md", "---\ntitle: 状态\n---\n- 状态正常\n");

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

    // Wake Step 0：调用 read 读取 core/state.md
    mockChat.queueStream(() => [
      { type: "tool_call", id: "tc-wake-1", name: "read", args: { path: "core/state.md" } },
    ]);
    // Wake Step 1：读完后保持安静输出 [SILENT]
    mockChat.queueStream(() => [{ type: "text_delta", delta: "[SILENT]" }]);

    const wakeRes = await engine.runTurn({
      mode: "wake",
      wakeReason: "一次性闹钟到点（15:00）：看看状态",
    });
    expect(wakeRes.silent).toBe(true);
    expect(wakeRes.message).not.toBeNull();

    // 1. SQLite events 原始账本完整保留 wake_trigger / tool_step / tool_result / wake([SILENT])
    const allRows = ctx.db
      .query("SELECT role, kind, content, metadata FROM events ORDER BY seq ASC")
      .all() as Array<{ role: string; kind: string; content: string; metadata: string | null }>;
    expect(allRows.map((r) => `${r.role}:${r.kind}`)).toEqual([
      "user:wake_trigger",
      "assistant:tool_step",
      "tool:tool_result",
      "assistant:wake",
    ]);
    expect(allRows[2]!.content).toContain("状态正常");

    // 2. listHistory + toTimelineItem：隐藏中间 tool_step / tool_result，透出粗粒度唤醒与活动类别
    const hist = ctx.events
      .listHistory({ limit: 20 })
      .items.map((ev) => toTimelineItem(ev, ctx!.events)) as Array<{
      kind: string;
      wakePhrase?: string;
      ownTime?: boolean;
      silent?: boolean;
      wakeCategories?: string[];
    }>;
    expect(hist.map((i) => i.kind)).toEqual(["wake_trigger", "wake"]);
    expect(hist[0]!.wakePhrase).toBe("闹钟响了");
    expect(hist[0]!.ownTime).toBe(true);
    expect(hist[1]!.silent).toBe(true);
    expect(hist[1]!.ownTime).toBe(true);
    expect(hist[1]!.wakeCategories).toEqual(["memory"]);

    // 3. 同一会话下一轮对话：原样回放 wake_trigger -> assistant(toolCalls) -> toolResult -> [SILENT]
    mockChat.queueStream(() => [{ type: "text_delta", delta: "刚闹钟响了我自己看了眼状态。" }]);
    await engine.runTurn({ mode: "chat", userText: "你刚才忙啥呢？" });

    const reqAfter = mockChat.requests[mockChat.requests.length - 1]!;
    const roles = reqAfter.messages.map((m) => m.role);
    expect(roles).toEqual(["user", "assistant", "toolResult", "assistant", "user"]);
    expect(reqAfter.messages[0]!.role === "user" && reqAfter.messages[0]!.content).toContain("[系统唤醒]");
    expect(reqAfter.messages[1]!.role === "assistant" && reqAfter.messages[1]!.toolCalls?.[0]?.name).toBe("read");
    expect(reqAfter.messages[2]!.role === "toolResult" && reqAfter.messages[2]!.content).toContain("状态正常");
    expect(reqAfter.messages[3]!.role === "assistant" && reqAfter.messages[3]!.content).toBe("[SILENT]");
  });

  test("记忆整理话单对 tool 输出保留头尾最多 500 字，并正确渲染 wake_trigger 与沉默痕", () => {
    const head = "HEAD_MARKER_" + "A".repeat(400);
    const mid = "MID_NOISE_" + "M".repeat(800);
    const tail = "B".repeat(400) + "_TAIL_MARKER";
    const big = `${head}${mid}${tail}`;

    const clipped = clipHeadTail(big, 500);
    expect(clipped).toContain("HEAD_MARKER_");
    expect(clipped).toContain("_TAIL_MARKER");
    expect(clipped).not.toContain("MID_NOISE_");
    expect(clipped).toContain("省略中间");

    const toolLine = formatTidyTranscriptLine(
      {
        id: "e1",
        seq: 1,
        turn_id: "t1",
        status: "active",
        role: "tool",
        kind: "tool_result",
        content: big,
        metadata: JSON.stringify({
          toolName: "web_fetch",
          arguments: { url: "https://example.com/post" },
          ok: true,
        }),
        created_at: Date.UTC(2026, 10, 20, 7, 0, 0),
      },
      "Asia/Shanghai",
      "小夏",
      { omitTimestamp: true },
    );
    expect(toolLine).toContain("[工具 web_fetch");
    expect(toolLine).toContain("https://example.com/post");
    expect(toolLine).toContain("HEAD_MARKER_");
    expect(toolLine).toContain("_TAIL_MARKER");
    expect(toolLine).not.toContain("MID_NOISE_");

    const wakeTrigLine = formatTidyTranscriptLine(
      {
        id: "e2",
        seq: 2,
        turn_id: "t2",
        status: "active",
        role: "user",
        kind: "wake_trigger",
        content: "定时心跳",
        metadata: null,
        created_at: Date.UTC(2026, 10, 20, 8, 0, 0),
      },
      "Asia/Shanghai",
      "小夏",
      { omitTimestamp: true },
    );
    expect(wakeTrigLine).toBe("[系统唤醒] 定时心跳");

    const silentLine = formatTidyTranscriptLine(
      {
        id: "e3",
        seq: 3,
        turn_id: "t2",
        status: "active",
        role: "assistant",
        kind: "wake",
        content: "[SILENT]",
        metadata: JSON.stringify({ silent: true }),
        created_at: Date.UTC(2026, 10, 20, 8, 0, 5),
      },
      "Asia/Shanghai",
      "小夏",
      { omitTimestamp: true },
    );
    expect(silentLine).toBe("我: [保持安静，未发言]");
  });

  test("已换会话锁死删除与重摇（409）；当前会话内删除与重摇级联清理其后所有消息（含工具行）", async () => {
    ctx = await createTestContext();
    const sse = new SseHub();
    const activeSession = "sess-current";
    const app = createApp({
      version: "0.1.0",
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      events: ctx.events,
      getActiveSessionId: () => activeSession,
      db: ctx.db,
      sse,
    });
    const auth = { authorization: `Bearer ${ctx.authToken}`, "content-type": "application/json" };

    // 1. 旧会话消息禁止删除（409 SESSION_LOCKED）与重摇（409）
    const { event: oldUser } = ctx.events.append({
      sessionId: "sess-old",
      turnId: "t-old",
      role: "user",
      kind: "chat",
      content: "旧会话的话",
    });
    const { event: oldAsst } = ctx.events.append({
      sessionId: "sess-old",
      turnId: "t-old",
      role: "assistant",
      kind: "chat",
      content: "旧会话的回复",
    });
    const oldDel = await app.request(`/api/v1/chat/messages/${oldUser.id}`, {
      method: "DELETE",
      headers: auth,
    });
    expect(oldDel.status).toBe(409);
    const oldReroll = await app.request(`/api/v1/chat/messages/${oldAsst.id}/reroll`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({}),
    });
    expect(oldReroll.status).toBe(409);

    // 2. 当前会话内有两轮对话（含工具行），重摇第一轮回复会级联弃用第二轮及工具行
    const { event: u1 } = ctx.events.append({
      sessionId: activeSession,
      turnId: "t-1",
      role: "user",
      kind: "chat",
      content: "第一轮问题",
    });
    const { event: a1 } = ctx.events.append({
      sessionId: activeSession,
      turnId: "t-1",
      role: "assistant",
      kind: "chat",
      content: "第一轮回答",
      metadata: { inReplyTo: u1.id },
    });
    const { event: u2 } = ctx.events.append({
      sessionId: activeSession,
      turnId: "t-2",
      role: "user",
      kind: "chat",
      content: "第二轮问题",
    });
    const { event: tool2 } = ctx.events.append({
      sessionId: activeSession,
      turnId: "t-2",
      role: "tool",
      kind: "tool_result",
      content: "第二轮工具结果",
      metadata: { toolCallId: "tc-2", toolName: "read", ok: true },
    });
    const { event: a2 } = ctx.events.append({
      sessionId: activeSession,
      turnId: "t-2",
      role: "assistant",
      kind: "chat",
      content: "第二轮回答",
      metadata: { inReplyTo: u2.id },
    });

    const prep = ctx.events.prepareRerollAssistantMessage(a1.id, {
      doorState: "open",
      activeSessionId: activeSession,
    });
    expect(prep.ok).toBe(true);
    if (prep.ok) {
      expect(prep.discardedAfterIds).toEqual([u2.id, a2.id]);
    }
    expect(ctx.events.getById(u2.id)?.status).toBe("discarded");
    expect(ctx.events.getById(tool2.id)?.status).toBe("discarded");
    expect(ctx.events.getById(a2.id)?.status).toBe("discarded");

    // 3. 当前会话内删除第一条用户消息，级联软删该会话后续所有消息（含 candidate 版本的 a1）
    const delU1 = await app.request(`/api/v1/chat/messages/${u1.id}`, {
      method: "DELETE",
      headers: auth,
    });
    expect(delU1.status).toBe(200);
    expect(ctx.events.getById(u1.id)?.status).toBe("deleted");
    expect(ctx.events.getById(a1.id)?.status).toBe("deleted");
    // 旧会话消息完好无损
    expect(ctx.events.getById(oldUser.id)?.status).toBe("active");
    expect(ctx.events.getById(oldAsst.id)?.status).toBe("active");
  });

  test("replay.ts 标准 JSONL 导入支持 role=tool 原样落库", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-replay-tool-"));
    const dataDir = path.join(tmpDir, "data");
    const jsonlPath = path.join(tmpDir, "history.jsonl");
    const scriptPath = path.resolve(import.meta.dir, "../scripts/replay.ts");
    try {
      const lines = [
        JSON.stringify({ at: "2026-06-12T22:00:00+08:00", role: "user", text: "帮我查一下那篇文章" }),
        JSON.stringify({
          at: "2026-06-12T22:00:05+08:00",
          role: "tool",
          tool_name: "web_fetch",
          tool_args: { url: "https://example.com/article" },
          ok: true,
          text: "文章完整原始正文内容",
        }),
        JSON.stringify({ at: "2026-06-12T22:00:12+08:00", role: "assistant", text: "查完啦，主要讲的是记忆系统。" }),
      ];
      await fs.writeFile(jsonlPath, `${lines.join("\n")}\n`, "utf8");

      const proc = Bun.spawn(
        [
          process.execPath,
          "run",
          scriptPath,
          "--source",
          jsonlPath,
          "--data-dir",
          dataDir,
          "--init",
          "--import-only",
          "--all",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const exitCode = await proc.exited;
      const stderr = await new Response(proc.stderr).text();
      expect(exitCode).toBe(0);
      expect(stderr).toBe("");

      const { Database } = await import("bun:sqlite");
      const db = new Database(path.join(dataDir, "psyber.sqlite"), { readonly: true });
      const rows = db
        .query("SELECT role, kind, content, metadata FROM events ORDER BY seq ASC")
        .all() as Array<{ role: string; kind: string; content: string; metadata: string | null }>;
      db.close();

      expect(rows.map((r) => `${r.role}:${r.kind}`)).toEqual([
        "user:chat",
        "tool:tool_result",
        "assistant:chat",
      ]);
      expect(rows[1]!.content).toBe("文章完整原始正文内容");
      const meta = JSON.parse(rows[1]!.metadata || "{}") as {
        toolName?: string;
        arguments?: { url?: string };
        ok?: boolean;
      };
      expect(meta.toolName).toBe("web_fetch");
      expect(meta.arguments?.url).toBe("https://example.com/article");
      expect(meta.ok).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("审查回归：wake 禁重摇/不误当 user 重试、多版本重摇不误杀兄弟候选、失败轮不留孤儿事件、旧会话禁切版本且沉默不刷新互动时刻", async () => {
    ctx = await createTestContext();
    await ctx.tools.write("core/state.md", "---\ntitle: 状态\n---\n- 一切正常\n");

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
    const activeSession = engine.getActiveSessionId();
    const app = createApp({
      version: "0.1.0",
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      events: ctx.events,
      getActiveSessionId: () => engine.getActiveSessionId(),
      engine,
      db: ctx.db,
    });
    const auth = { authorization: `Bearer ${ctx.authToken}`, "content-type": "application/json" };

    // 1. wake 首步失败：绝不残留孤儿 wake_trigger
    const wakeTriggersPushed: string[] = [];
    mockChat.queueStream(() => [
      { type: "error", code: "PROVIDER_ERROR", message: "503 upstream", retryable: false },
    ]);
    const failedWake = await engine.runTurn({
      mode: "wake",
      wakeReason: "一次性闹钟到点（15:00）：失败演练",
      callbacks: {
        onWakeTriggerPersisted: (ev) => wakeTriggersPushed.push(ev.id),
      },
    });
    expect(failedWake.error).toBeDefined();
    expect(wakeTriggersPushed).toEqual([]);
    const rowsAfterFailedWake = ctx.db.query("SELECT kind FROM events").all() as Array<{ kind: string }>;
    expect(rowsAfterFailedWake).toEqual([]);

    // 2. chat 轮在工具步之后失败：绝不提前遗留孤儿 tool_step / tool_result
    const { event: uFail } = ctx.events.append({
      sessionId: activeSession,
      turnId: "t-tool-fail",
      role: "user",
      kind: "chat",
      content: "帮我读状态",
    });
    mockChat.queueStream(() => [
      { type: "tool_call", id: "tc-fail-1", name: "read", args: { path: "core/state.md" } },
    ]);
    mockChat.queueStream(() => [
      { type: "error", code: "PROVIDER_ERROR", message: "step 1 down", retryable: false },
    ]);
    const failedToolTurn = await engine.runTurn({
      mode: "chat",
      turnId: "t-tool-fail",
      userEventId: uFail.id,
      userText: uFail.content,
    });
    expect(failedToolTurn.error).toBeDefined();
    expect(failedToolTurn.checkpoint?.pendingToolSteps?.length).toBe(1);
    const toolRowsAfterFail = ctx.db
      .query("SELECT kind FROM events WHERE kind IN ('tool_step', 'tool_result')")
      .all();
    expect(toolRowsAfterFail).toEqual([]);

    // 3. wake 沉默落盘后：不刷新 getLastInteractionMs，且 wake 回复禁止重摇、wake_trigger 不会被 findUserEventByTurnId 误命中
    const lastInteractionBeforeSilent = ctx.events.getLastInteractionMs();
    ctx.clock.advance(60_000);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "[SILENT]" }]);
    const silentWake = await engine.runTurn({
      mode: "wake",
      turnId: "t-wake-silent",
      wakeReason: "一次性闹钟到点（15:01）：看看状态",
    });
    expect(silentWake.silent).toBe(true);
    expect(ctx.events.getLastInteractionMs()).toBe(lastInteractionBeforeSilent);
    expect(ctx.events.findUserEventByTurnId("t-wake-silent")).toBeNull();

    // 非沉默 wake 回复也禁止作为普通对话重摇（返回 409）
    mockChat.queueStream(() => [{ type: "text_delta", delta: "我醒来打个招呼。" }]);
    const spokenWake = await engine.runTurn({
      mode: "wake",
      turnId: "t-wake-spoken",
      wakeReason: "每日定点到点（15:05）",
    });
    expect(spokenWake.message).not.toBeNull();
    const wakeRerollRes = await app.request(`/api/v1/chat/messages/${spokenWake.message!.id}/reroll`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({}),
    });
    expect(wakeRerollRes.status).toBe(409);

    // 4. 多版本切换回 v1 后再次重摇：保留同 group_id 的兄弟候选版本 v2，仅级联弃用后续轮次
    const { event: uA } = ctx.events.append({
      sessionId: activeSession,
      turnId: "t-ver-1",
      role: "user",
      kind: "chat",
      content: "第一轮",
    });
    const { event: aV1 } = ctx.events.append({
      sessionId: activeSession,
      turnId: "t-ver-1",
      role: "assistant",
      kind: "chat",
      content: "回答 v1",
      metadata: { inReplyTo: uA.id },
    });
    const prep1 = ctx.events.prepareRerollAssistantMessage(aV1.id, {
      doorState: "open",
      activeSessionId: activeSession,
    });
    expect(prep1.ok).toBe(true);
    const groupId = prep1.ok ? prep1.groupId : "";
    const { event: aV2 } = ctx.events.append({
      sessionId: activeSession,
      turnId: "t-ver-2",
      groupId,
      version: 2,
      role: "assistant",
      kind: "chat",
      content: "回答 v2",
      metadata: { inReplyTo: uA.id },
    });
    const swBack = ctx.events.switchVersion(aV2.id, 1, { activeSessionId: activeSession });
    expect(swBack.ok).toBe(true);

    const { event: uFollow } = ctx.events.append({
      sessionId: activeSession,
      turnId: "t-follow",
      role: "user",
      kind: "chat",
      content: "后续问题",
    });
    const prep2 = ctx.events.prepareRerollAssistantMessage(aV1.id, {
      doorState: "open",
      activeSessionId: activeSession,
    });
    expect(prep2.ok).toBe(true);
    if (prep2.ok) {
      expect(prep2.discardedAfterIds).toEqual([uFollow.id]);
    }
    expect(ctx.events.getById(aV2.id)?.status).toBe("candidate");
    expect(ctx.events.getById(uFollow.id)?.status).toBe("discarded");

    // 5. 旧会话禁止 switchVersion（409 SESSION_LOCKED），且 /chat/history 返回 activeSessionId
    const oldSw = await app.request(`/api/v1/chat/messages/${aV1.id}/version`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ version: 2 }),
    });
    expect(oldSw.status).toBe(200);
    const lockedSw = ctx.events.switchVersion(aV2.id, 1, { activeSessionId: "sess-another" });
    expect(lockedSw.ok).toBe(false);
    if (!lockedSw.ok) {
      expect(lockedSw.code).toBe("SESSION_LOCKED");
    }

    const histRes = await app.request("/api/v1/chat/history", { headers: auth });
    expect(histRes.status).toBe(200);
    const histBody = (await histRes.json()) as { activeSessionId?: string };
    expect(histBody.activeSessionId).toBe(activeSession);
  });
});
