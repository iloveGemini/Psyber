import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { runMemoryGistPass } from "../src/engine/gist_pass.ts";
import {
  formatTidyTranscript,
  runMemoryTidyTask,
  type RawEventRow,
} from "../src/engine/tidy.ts";
import { extractCardFelt, parseCardMarkdown } from "../src/memory/frontmatter.ts";
import { buildContinuityBlock } from "../src/memory/gist.ts";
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

describe("P1: 话单去逐行时间戳、write_episodes 批量原子写卡、felt 槽位与 source_seq 血缘", () => {
  test("formatTidyTranscript 按粗时段与 >=30m 间隔分组，彻底去除逐行精确时刻标签", () => {
    const tz = "Asia/Shanghai";
    const rows: RawEventRow[] = [
      {
        id: "e1",
        seq: 10,
        turn_id: "t1",
        status: "active",
        role: "user",
        kind: "chat",
        content: "早上起来煮了杯咖啡",
        metadata: null,
        created_at: Date.UTC(2026, 10, 29, 1, 15, 0), // 09:15 上午
      },
      {
        id: "e2",
        seq: 11,
        turn_id: "t1",
        status: "active",
        role: "assistant",
        kind: "chat",
        content: "早安，今天不敲代码歇会儿？",
        metadata: null,
        created_at: Date.UTC(2026, 10, 29, 1, 16, 0), // 09:16 上午（间隔 1m，不重复插头）
      },
      {
        id: "e3",
        seq: 12,
        turn_id: "t2",
        status: "active",
        role: "user",
        kind: "chat",
        content: "嗯，刚睡了个回笼觉",
        metadata: null,
        created_at: Date.UTC(2026, 10, 29, 2, 10, 0), // 10:10 上午（同粗时段但间隔 54m -> 插间隔头）
      },
      {
        id: "e4",
        seq: 13,
        turn_id: "t3",
        status: "active",
        role: "user",
        kind: "chat",
        content: "晚上一起看剧吧",
        metadata: null,
        created_at: Date.UTC(2026, 10, 29, 13, 5, 0), // 21:05 晚间
      },
    ];

    const out = formatTidyTranscript(rows, tz, "小夏");
    expect(out).toContain("--- 2026-11-29 上午 ---");
    expect(out).toContain("--- 2026-11-29 上午（约 54 分钟后） ---");
    expect(out).toContain("--- 2026-11-29 晚间（约 11 小时后） ---");
    expect(out).toContain("小夏: 早上起来煮了杯咖啡");
    expect(out).toContain("我: 早安，今天不敲代码歇会儿？");
    expect(out).not.toMatch(/\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]/);
  });

  test("冷写 daily_wrapup 暴露 write_episodes 批量写原子切片，自动补全 felt 与 source_seq 并在 gist/continuity 中透出 felt", async () => {
    ctx = await createTestContext({
      initialTimeMs: Date.UTC(2026, 10, 29, 14, 0, 0), // 2026-11-29 22:00 Asia/Shanghai
    });

    const e1 = ctx.events.append({
      sessionId: "s-p1",
      turnId: "t-p1-1",
      role: "user",
      kind: "chat",
      content: "中午试着烤了一盘焦糖布丁，结果忘了定闹钟差点糊底",
    }).event;
    const e2 = ctx.events.append({
      sessionId: "s-p1",
      turnId: "t-p1-1",
      role: "assistant",
      kind: "chat",
      content: "哈哈下次记得先把计时器打开再进厨房！",
    }).event;

    const mockChat = new MockChatModel();
    mockChat.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-batch-1",
        name: "write_episodes",
        args: {
          entries: [
            {
              slug: "pudding-timer",
              title: "11-29 布丁忘定时",
              text: "中午小夏烤焦糖布丁忘了开计时器，差点糊底，我调侃下次一定先把闹钟挂上再动烤箱。",
              felt: "听小夏讲差点翻车又及时救回来的样子，我自己也跟着乐了一会儿。",
            },
            {
              slug: "evening-relax",
              title: "11-29 晚间闲聊",
              text: "晚饭后没继续忙活，聊了会儿接下来休整的节奏。",
              source_seq: [e1.seq, e2.seq],
            },
          ],
        },
      },
    ]);
    mockChat.queueStream(() => [{ type: "text_delta", delta: '{"summary": "批量记下烤布丁与闲聊"}' }]);

    const tidyRes = await runMemoryTidyTask(
      {
        db: ctx.db,
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        events: ctx.events,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: mockChat,
      },
      { taskType: "daily_wrapup", nightDate: "2026-11-29" },
    );

    expect(tidyRes.ok).toBe(true);
    expect(tidyRes.committed).toBe(true);
    expect(tidyRes.touchedMemoryPaths).toEqual([
      "episodes/2026/11/29/ep-pudding-timer.md",
      "episodes/2026/11/29/ep-evening-relax.md",
    ]);

    // 验证冷写工具列表包含 write_episodes，话单带 seq 范围且无逐行精确时刻
    const firstReq = mockChat.requests[0]!;
    expect(firstReq.tools.map((t) => t.name)).toContain("write_episodes");
    const userMsg = String(firstReq.messages[0]!.content);
    expect(userMsg).toContain(`seq ${e1.seq}..${e2.seq}`);
    expect(userMsg).not.toMatch(/\[2026-11-29 \d{2}:\d{2}\]/);

    // 验证磁盘 Markdown 与 frontmatter 解析结果（felt + 自动填充的 source_seq）
    const puddingRaw = await fs.readFile(
      path.join(ctx.dataDir, "memory", "episodes/2026/11/29/ep-pudding-timer.md"),
      "utf8",
    );
    const parsed = parseCardMarkdown(
      "episodes/2026/11/29/ep-pudding-timer.md",
      puddingRaw,
      ctx.clock.now(),
      ctx.clock.timeZone,
    );
    expect(parsed.title).toBe("11-29 布丁忘定时");
    expect(parsed.felt).toBe("听小夏讲差点翻车又及时救回来的样子，我自己也跟着乐了一会儿。");
    expect(parsed.sourceSeq).toEqual([e1.seq, e2.seq]);
    expect(extractCardFelt(puddingRaw)).toBe("听小夏讲差点翻车又及时救回来的样子，我自己也跟着乐了一会儿。");

    // 验证 buildContinuityBlock 在【最近的经历】中透出 felt
    const continuity = await buildContinuityBlock({
      dataDir: ctx.dataDir,
      memoryIndex: ctx.index,
      nowMs: ctx.clock.now(),
      timeZone: ctx.clock.timeZone,
    });
    expect(continuity).toContain("（当时感受：听小夏讲差点翻车又及时救回来的样子，我自己也跟着乐了一会儿。）");

    // 验证 runMemoryGistPass 在今日经历素材中也透出 felt
    const gistMock = new MockChatModel();
    gistMock.queueStream(() => [{ type: "text_delta", delta: '{"summary": "测试素材透出"}' }]);
    await runMemoryGistPass(
      {
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: gistMock,
      },
      { targetDay: "2026-11-29" },
    );
    const gistPromptInput = String(gistMock.requests[0]!.messages[0]!.content);
    expect(gistPromptInput).toContain("（当时感受：听小夏讲差点翻车又及时救回来的样子，我自己也跟着乐了一会儿。）");
  });

  test("审查回归：write_episodes 拦截非法日历日/倒挂 source_seq/同批重名 slug，并透出同名短标题提醒", async () => {
    ctx = await createTestContext({
      initialTimeMs: Date.UTC(2026, 10, 29, 14, 0, 0),
    });
    await ctx.tools.write(
      "episodes/2026/11/28/ep-old-walk.md",
      "---\ntitle: 11-29 晚间散步\nkind: episode\ncreated: 2026-11-28\nupdated: 2026-11-28\n---\n昨晚沿河走了一圈。\n",
    );
    ctx.events.append({
      sessionId: "s-p1-reg",
      turnId: "t-p1-reg",
      role: "user",
      kind: "chat",
      content: "今晚也出去散步了。",
    });

    const mockChat = new MockChatModel();
    mockChat.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-reg-1",
        name: "write_episodes",
        args: {
          entries: [
            {
              day: "2026-02-30",
              slug: "bad-day",
              title: "02-30 非法日",
              text: "不可能存在的日期。",
            },
            {
              slug: "bad-seq",
              title: "11-29 倒挂序号",
              text: "倒挂区间应被拦截。",
              source_seq: [10, 2],
            },
            {
              slug: "walk-again",
              title: "11-29 晚间散步",
              text: "今晚又沿河走了一圈，微风很舒服。",
            },
            {
              slug: "walk-again",
              title: "11-29 重复路径",
              text: "同批次重复 slug 应报错而非静默覆盖。",
            },
          ],
        },
      },
    ]);
    mockChat.queueStream(() => [{ type: "text_delta", delta: '{"summary": "记录散步"}' }]);

    const res = await runMemoryTidyTask(
      {
        db: ctx.db,
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        events: ctx.events,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: mockChat,
      },
      { taskType: "daily_wrapup", nightDate: "2026-11-29" },
    );
    expect(res.ok).toBe(true);
    expect(res.touchedMemoryPaths).toEqual(["episodes/2026/11/29/ep-walk-again.md"]);

    const secondReq = mockChat.requests[1]!;
    const toolOut = secondReq.messages
      .filter((m) => m.role === "toolResult")
      .map((m) => String(m.content))
      .join("\n");
    expect(toolOut).toContain("合法日历日期");
    expect(toolOut).toContain("source_seq");
    expect(toolOut).toContain("同批次重复路径");
    expect(toolOut).toContain("已有同名标题卡片");
  });
});
