import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { createApp } from "../src/api/app.ts";
import { PairingManager } from "../src/api/pairing.ts";
import { DEFAULT_REVIEW_CONFIG, mergeReviewConfig } from "../src/core/config.ts";
import {
  REVIEW_LOG_REL,
  buildReviewDiffInput,
  buildUnifiedDiff,
  filterReviewIssues,
  normalizeForQuoteMatch,
  parseReviewIssuesJson,
  parseRevisionSummaryJson,
  type ReviewLogEntry,
} from "../src/engine/review.ts";
import { runMemoryTidyTask } from "../src/engine/tidy.ts";
import type { DecisionClient } from "../src/engine/reflect.ts";
import { effectiveStatus, parseCardMarkdown } from "../src/memory/frontmatter.ts";
import { runMemoryRadar } from "../src/memory/radar.ts";
import type { ChatModelClient, ChatStreamChunk, ChatStreamRequest } from "../src/llm/client.ts";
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

function getLastMemoryCommitSubject(dataDir: string): string {
  const proc = Bun.spawnSync(["git", "log", "-1", "--pretty=%s"], {
    cwd: path.join(dataDir, "memory"),
    stdout: "pipe",
    stderr: "pipe",
  });
  return new TextDecoder().decode(proc.stdout).trim();
}

describe("C2.7 写后独立复核（Stage B）、自主修订（Stage C）与冲突对账", () => {
  test("buildUnifiedDiff & buildReviewDiffInput: NEW 全文 / MODIFIED ±3 上下文 / 排除纯 updated 行 / 空改动占位", async () => {
    ctx = await createTestContext();
    const memoryDir = path.join(ctx.dataDir, "memory");

    // 1. 纯 frontmatter updated 行不进入 checkableAddedText，正文新增行进入
    const before = [
      "---",
      "title: 喝茶习惯",
      "kind: note",
      "status: active",
      "updated: 2026-11-18",
      "---",
      "第一行：平时喜欢喝乌龙茶。",
      "第二行：下午三点常泡一杯。",
      "第三行：晚上不喝浓茶。",
      "第四行：周末偶尔去茶馆。",
      "第五行：偏好清香型。",
    ].join("\n");
    const after = [
      "---",
      "title: 喝茶习惯",
      "kind: note",
      "status: active",
      "updated: 2026-11-20",
      "---",
      "第一行：平时喜欢喝乌龙茶。",
      "第二行：下午三点常泡一杯。",
      "第三行：晚上不喝浓茶。",
      "第四行：周末偶尔去茶馆。",
      "第五行：偏好清香型。",
      "第六行：最近开始尝试白茶。",
    ].join("\n");

    const diff = buildUnifiedDiff(before, after, 3);
    expect(diff.hasChanges).toBe(true);
    expect(diff.unifiedDiff).toContain("+updated: 2026-11-20");
    expect(diff.unifiedDiff).toContain("+第六行：最近开始尝试白茶。");
    expect(diff.checkableAddedText).not.toContain("updated: 2026-11-20");
    expect(diff.checkableAddedText).toContain("第六行：最近开始尝试白茶。");

    // 2. buildReviewDiffInput 区分 [NEW] 与 [MODIFIED]
    await ctx.tools.write(
      "episodes/2026/11/20/ep-new.md",
      "---\ntitle: 新建卡\nkind: episode\n---\n今天去公园散步了。\n",
    );
    const writeTeaRes = await ctx.tools.write("entities/life/tea.md", after);
    expect(writeTeaRes.ok).toBe(true);
    const backups = new Map<string, Uint8Array | null>([
      ["episodes/2026/11/20/ep-new.md", null],
      ["entities/life/tea.md", new TextEncoder().encode(before)],
    ]);

    const diffInput = await buildReviewDiffInput(
      memoryDir,
      ["episodes/2026/11/20/ep-new.md", "entities/life/tea.md"],
      backups,
    );
    expect(diffInput.diffText).toContain("=== [NEW] episodes/2026/11/20/ep-new.md ===");
    expect(diffInput.diffText).toContain("=== [MODIFIED] entities/life/tea.md ===");
    expect(diffInput.checkableText.get("episodes/2026/11/20/ep-new.md")).toContain("今天去公园散步了");
    expect(diffInput.checkableText.get("entities/life/tea.md")).not.toContain("updated: 2026-11-20");
    expect(diffInput.checkableText.get("entities/life/tea.md")).toContain("最近开始尝试白茶");

    // 3. 未改动任何卡时返回占位文案
    const emptyDiff = await buildReviewDiffInput(memoryDir, [], new Map());
    expect(emptyDiff.diffText).toBe("（本轮未新建或修改任何常规记忆卡片，仅核查漏记）");
    expect(emptyDiff.checkableText.size).toBe(0);
  });

  test("normalizeForQuoteMatch & filterReviewIssues: 精确过滤幻觉路径/过短引用/不存在引用，保留合规项并剥离无效可选 transcriptQuote", () => {
    expect(normalizeForQuoteMatch("  Hello，世界！\n  ")).toBe("hello世界");

    const transcriptText = [
      "--- 2026-11-20 下午 ---",
      "对方: 我其实对海鲜过敏，上次吃虾起了疹子。",
      "我: 记住了，以后点菜避开海鲜。",
      "对方: 另外我下周三要去体检。",
    ].join("\n");

    const checkableText = new Map<string, string>([
      [
        "episodes/2026/11/20/ep-lunch.md",
        "---\ntitle: 午餐\nkind: episode\n---\n我对海鲜过敏，点菜时要注意避开。顺便写了旧想法。",
      ],
    ]);

    const filtered = filterReviewIssues({
      touchedMemoryPaths: ["episodes/2026/11/20/ep-lunch.md"],
      checkableText,
      transcriptText,
      rawIssues: [
        // 合法 attribution（带合法 transcriptQuote，标点差异仍能通过归一化匹配）
        {
          cardPath: "episodes/2026/11/20/ep-lunch.md",
          category: "attribution",
          cardQuote: "我对海鲜过敏",
          transcriptQuote: "我其实对海鲜过敏 上次吃虾起了疹子",
          detail: "把对方的海鲜过敏错写成了「我」的。",
        },
        // 合法 no_bleed，但带了幻觉 transcriptQuote -> 应剥离 transcriptQuote 但保留该条
        {
          cardPath: "episodes/2026/11/20/ep-lunch.md",
          category: "no_bleed",
          cardQuote: "顺便写了旧想法",
          transcriptQuote: "原文里根本没有说过这句话",
          detail: "本段对话未提及此想法。",
        },
        // 合法 omission（cardPath 允许 null）
        {
          cardPath: null,
          category: "omission",
          transcriptQuote: "下周三要去体检",
          detail: "漏记了即将到来的体检安排。",
        },
        // 非法 category -> INVALID_CATEGORY
        {
          cardPath: "episodes/2026/11/20/ep-lunch.md",
          category: "style",
          cardQuote: "我对海鲜过敏",
          detail: "风格不够优雅",
        },
        // 不在 touchedMemoryPaths -> INVALID_PATH
        {
          cardPath: "episodes/2026/11/20/ep-other.md",
          category: "attribution",
          cardQuote: "我对海鲜过敏",
          detail: "乱指路径",
        },
        // cardQuote 归一化后 < 4 字 -> QUOTE_TOO_SHORT
        {
          cardPath: "episodes/2026/11/20/ep-lunch.md",
          category: "attribution",
          cardQuote: "海鲜！",
          detail: "太短",
        },
        // cardQuote 不在 diff 中 -> QUOTE_NOT_IN_DIFF
        {
          cardPath: "episodes/2026/11/20/ep-lunch.md",
          category: "no_bleed",
          cardQuote: "卡片里根本没有的句子",
          detail: "幻觉引用",
        },
        // omission 的 transcriptQuote 不在原文 -> QUOTE_NOT_IN_TRANSCRIPT
        {
          cardPath: null,
          category: "omission",
          transcriptQuote: "原文里完全没提过的约定",
          detail: "幻觉漏记",
        },
      ],
    });

    expect(filtered.validIssues.length).toBe(3);
    expect(filtered.validIssues[0]).toMatchObject({
      cardPath: "episodes/2026/11/20/ep-lunch.md",
      category: "attribution",
      cardQuote: "我对海鲜过敏",
      transcriptQuote: "我其实对海鲜过敏 上次吃虾起了疹子",
    });
    expect(filtered.validIssues[1]).toEqual({
      cardPath: "episodes/2026/11/20/ep-lunch.md",
      category: "no_bleed",
      cardQuote: "顺便写了旧想法",
      detail: "本段对话未提及此想法。",
    });
    expect(filtered.validIssues[2]).toEqual({
      cardPath: null,
      category: "omission",
      transcriptQuote: "下周三要去体检",
      detail: "漏记了即将到来的体检安排。",
    });

    expect(filtered.droppedIssues.map((d) => d.reason)).toEqual([
      "INVALID_CATEGORY",
      "INVALID_PATH",
      "QUOTE_TOO_SHORT",
      "QUOTE_NOT_IN_DIFF",
      "QUOTE_NOT_IN_TRANSCRIPT",
    ]);

    // JSON 解析器边界测试
    expect(parseReviewIssuesJson('```json\n{"issues": []}\n```')).toEqual({ ok: true, issues: [] });
    expect(parseReviewIssuesJson("not json at all").ok).toBe(false);
    expect(parseRevisionSummaryJson('已完成修正。\n{"fixed": 1, "rejected": 2, "summary": "修正归属"}')).toEqual({
      fixed: 1,
      rejected: 2,
      summary: "修正归属",
    });
  });

  test("Stage A -> Stage B -> Stage C 完整闭环：过滤幻觉项、修订归属偏差、驳回漏记并写入规范 Git commit 尾注", async () => {
    ctx = await createTestContext();
    ctx.events.append({
      sessionId: "s-rev-1",
      turnId: "t-rev-1",
      role: "user",
      kind: "chat",
      content: "我对芒果过敏，每次吃都会嘴唇发麻。对了，下周三记得要去体检。",
    });

    const mockTidy = new MockChatModel();
    const mockReview = new MockChatModel();

    // Stage A Step 1: 写一张存在主客归属偏差的卡片
    mockTidy.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-a1",
        name: "write",
        args: {
          path: "episodes/2026/11/20/ep-allergy.md",
          content:
            "---\ntitle: 饮食禁忌\nkind: episode\nstatus: active\ncreated: 2026-11-20\nupdated: 2026-11-20\n---\n我对芒果过敏，吃了会嘴唇发麻。\n",
        },
      },
    ]);
    // Stage A Step 2: 完成整理
    mockTidy.queueStream(() => [{ type: "text_delta", delta: '{"summary": "记录饮食禁忌"}' }]);

    // Stage B: 独立只读复核返回 1 条有效归属偏差 + 1 条有效漏记 + 1 条幻觉路径（应被过滤）
    mockReview.queueStream(() => [
      {
        type: "text_delta",
        delta: JSON.stringify({
          issues: [
            {
              cardPath: "episodes/2026/11/20/ep-allergy.md",
              category: "attribution",
              cardQuote: "我对芒果过敏",
              transcriptQuote: "我对芒果过敏，每次吃都会嘴唇发麻",
              detail: "是用户对芒果过敏，不是助手自己。",
            },
            {
              cardPath: null,
              category: "omission",
              transcriptQuote: "下周三记得要去体检",
              detail: "遗漏了下周三的体检事项。",
            },
            {
              cardPath: "episodes/2026/11/20/ep-nonexistent.md",
              category: "no_bleed",
              cardQuote: "根本不存在的卡片",
              detail: "幻觉问题，应被代码拦截。",
            },
          ],
        }),
      },
    ]);

    // Stage C Step 1: 续接 Stage A，采纳第 1 条 edit 修正归属，驳回第 2 条
    mockTidy.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-c1",
        name: "edit",
        args: {
          path: "episodes/2026/11/20/ep-allergy.md",
          old_string: "我对芒果过敏，吃了会嘴唇发麻。",
          new_string: "对方对芒果过敏，吃了会嘴唇发麻。",
        },
      },
    ]);
    // Stage C Step 2: 输出修订汇总 JSON
    mockTidy.queueStream(() => [
      { type: "text_delta", delta: '{"fixed": 1, "rejected": 1, "summary": "修正芒果过敏归属"}' },
    ]);

    const res = await runMemoryTidyTask(
      {
        db: ctx.db,
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        events: ctx.events,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: mockTidy,
        reviewModel: mockReview,
        getConfig: () => ctx!.config,
        retryDelaysMs: [],
      },
      { taskType: "daily_wrapup", nightDate: "2026-11-20" },
    );

    expect(res.ok).toBe(true);
    expect(res.committed).toBe(true);
    expect(res.review).toEqual({
      status: "revised",
      rawIssuesCount: 3,
      filteredIssuesCount: 2,
      droppedIssuesCount: 1,
      fixed: 1,
      rejected: 1,
      summary: "修正芒果过敏归属",
    });

    // Stage B 必须 tools: [] 且看到原始对话与 [NEW] 卡片
    expect(mockReview.requests.length).toBe(1);
    expect(mockReview.requests[0]!.tools).toEqual([]);
    const reviewUserPrompt = String(mockReview.requests[0]!.messages[0]?.content ?? "");
    expect(reviewUserPrompt).toContain("=== [NEW] episodes/2026/11/20/ep-allergy.md ===");

    // Stage C 必须续接 Stage A 对话，且只收到过滤后的 2 条问题（不含 ep-nonexistent.md）
    expect(mockTidy.requests.length).toBe(4);
    const stageCFirstReq = mockTidy.requests[2]!;
    const stageCInjected = String(stageCFirstReq.messages[stageCFirstReq.messages.length - 1]?.content ?? "");
    expect(stageCInjected).toContain("我对芒果过敏");
    expect(stageCInjected).toContain("下周三记得要去体检");
    expect(stageCInjected).not.toContain("ep-nonexistent.md");

    // 磁盘与索引均已更新为修正后版本
    const finalCard = await fs.readFile(
      path.join(ctx.dataDir, "memory/episodes/2026/11/20/ep-allergy.md"),
      "utf8",
    );
    expect(finalCard).toContain("对方对芒果过敏");
    expect(finalCard).not.toContain("我对芒果过敏");

    // Git 提交信息严格符合 Spec 02 §6.2 格式
    const commitMsg = getLastMemoryCommitSubject(ctx.dataDir);
    expect(commitMsg).toBe("memory(daily_wrapup): 修正芒果过敏归属 [review: fixed=1, rejected=1]");
    expect(ctx.events.getCursor("daily_wrapup")).toBeTruthy();
  });

  test("Stage B 无有效问题时直通跳过 Stage C，Git commit 带 [review: fixed=0, rejected=0]", async () => {
    ctx = await createTestContext();
    ctx.events.append({
      sessionId: "s-clean",
      turnId: "t-clean",
      role: "user",
      kind: "chat",
      content: "今天中午吃了牛肉面，汤很鲜。",
    });

    const mockTidy = new MockChatModel();
    const mockReview = new MockChatModel();

    mockTidy.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-clean-1",
        name: "write",
        args: {
          path: "episodes/2026/11/20/ep-noodles.md",
          content:
            "---\ntitle: 牛肉面\nkind: episode\nstatus: active\ncreated: 2026-11-20\nupdated: 2026-11-20\n---\n对方今天中午吃了牛肉面，觉得汤很鲜。\n",
        },
      },
    ]);
    mockTidy.queueStream(() => [{ type: "text_delta", delta: '{"summary": "记录牛肉面"}' }]);
    mockReview.queueStream(() => [{ type: "text_delta", delta: '{"issues": []}' }]);

    const res = await runMemoryTidyTask(
      {
        db: ctx.db,
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        events: ctx.events,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: mockTidy,
        reviewModel: mockReview,
        getConfig: () => ctx!.config,
        retryDelaysMs: [],
      },
      { taskType: "daily_wrapup", nightDate: "2026-11-20" },
    );

    expect(res.ok).toBe(true);
    expect(mockTidy.requests.length).toBe(2); // 未触发 Stage C
    expect(mockReview.requests.length).toBe(1);
    expect(res.review).toEqual({
      status: "passed",
      rawIssuesCount: 0,
      filteredIssuesCount: 0,
      droppedIssuesCount: 0,
      fixed: 0,
      rejected: 0,
    });
    expect(getLastMemoryCommitSubject(ctx.dataDir)).toBe(
      "memory(daily_wrapup): 记录牛肉面 [review: fixed=0, rejected=0]",
    );
  });

  test("非阻塞降级矩阵：Stage B 报错/非法 JSON/超时均保留提交 Stage A 并推进游标，尾注 [review: skipped]", async () => {
    ctx = await createTestContext();

    // Case 1: Stage B 返回 PROVIDER_ERROR
    ctx.events.append({
      sessionId: "s-deg-1",
      turnId: "t-deg-1",
      role: "user",
      kind: "chat",
      content: "买了一盆绿萝放窗台。",
    });
    const mockTidy1 = new MockChatModel();
    const mockReviewErr = new MockChatModel();
    mockTidy1.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-d1",
        name: "write",
        args: {
          path: "episodes/2026/11/20/ep-plant.md",
          content: "---\ntitle: 绿萝\nkind: episode\n---\n对方买了一盆绿萝放窗台。\n",
        },
      },
    ]);
    mockTidy1.queueStream(() => [{ type: "text_delta", delta: '{"summary": "记录窗台绿萝"}' }]);
    mockReviewErr.queueStream(() => [
      { type: "error", code: "PROVIDER_ERROR", message: "503 overloaded", retryable: true },
    ]);

    const r1 = await runMemoryTidyTask(
      {
        db: ctx.db,
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        events: ctx.events,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: mockTidy1,
        reviewModel: mockReviewErr,
        getConfig: () => ctx!.config,
        retryDelaysMs: [],
      },
      { taskType: "daily_wrapup", nightDate: "2026-11-20" },
    );
    expect(r1.ok).toBe(true);
    expect(r1.committed).toBe(true);
    expect(r1.review?.status).toBe("skipped");
    expect(ctx.index.getRow("episodes/2026/11/20/ep-plant.md")).not.toBeNull();
    expect(getLastMemoryCommitSubject(ctx.dataDir)).toBe("memory(daily_wrapup): 记录窗台绿萝 [review: skipped]");

    // Case 2: Stage B 输出非法 JSON
    ctx.events.append({
      sessionId: "s-deg-2",
      turnId: "t-deg-2",
      role: "user",
      kind: "chat",
      content: "晚上在阳台看到了流星。",
    });
    const mockTidy2 = new MockChatModel();
    const mockReviewBadJson = new MockChatModel();
    mockTidy2.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-d2",
        name: "write",
        args: {
          path: "episodes/2026/11/20/ep-meteor.md",
          content: "---\ntitle: 流星\nkind: episode\n---\n对方在阳台看到了流星。\n",
        },
      },
    ]);
    mockTidy2.queueStream(() => [{ type: "text_delta", delta: '{"summary": "记录流星"}' }]);
    mockReviewBadJson.queueStream(() => [{ type: "text_delta", delta: "我觉得写得还不错，没有大问题！" }]);

    const r2 = await runMemoryTidyTask(
      {
        db: ctx.db,
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        events: ctx.events,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: mockTidy2,
        reviewModel: mockReviewBadJson,
        getConfig: () => ctx!.config,
        retryDelaysMs: [],
      },
      { taskType: "daily_wrapup", nightDate: "2026-11-20" },
    );
    expect(r2.ok).toBe(true);
    expect(r2.committed).toBe(true);
    expect(r2.review?.status).toBe("skipped");
    expect(getLastMemoryCommitSubject(ctx.dataDir)).toBe("memory(daily_wrapup): 记录流星 [review: skipped]");

    // Case 3: Stage B 超时（mergeReviewConfig 会将 timeoutMs clamp 到 [5000, 300000]，因此直接测试 runTidyReviewPass 的 30ms 超时）
    const slowReviewModel: ChatModelClient = {
      contextWindow: 128_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 10_000);
          req.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true },
          );
        });
      },
    };
    const { runTidyReviewPass } = await import("../src/engine/review.ts");
    const timedOutRes = await runTidyReviewPass({
      promptsDir: PROMPTS_DIR,
      memoryDir: path.join(ctx.dataDir, "memory"),
      clock: ctx.clock,
      reviewModel: slowReviewModel,
      transcriptText: "对方: 明天早上八点要去机场。",
      touchedMemoryPaths: [],
      backups: new Map(),
      timeoutMs: 30,
    });
    expect(timedOutRes.ok).toBe(false);
    expect(timedOutRes.timedOut).toBe(true);
    expect(timedOutRes.error).toBe("REVIEW_TIMEOUT");
  });

  test("Stage C 异常时仅回滚 Stage C 增量改动、完整保留 Stage A；Stage C 尾行 JSON 缺失时保留 Stage A+C 并标 [review: unparsed]", async () => {
    ctx = await createTestContext();

    // 1. Stage C 改了一半后报错 -> 仅回滚 Stage C，Stage A 完好提交并带 [review: skipped]
    ctx.events.append({
      sessionId: "s-c-fail",
      turnId: "t-c-fail",
      role: "user",
      kind: "chat",
      content: "我最喜欢看科幻片，尤其是星际穿越。",
    });

    const mockTidy1 = new MockChatModel();
    const mockReview1 = new MockChatModel();
    mockTidy1.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-a-keep",
        name: "write",
        args: {
          path: "episodes/2026/11/20/ep-scifi.md",
          content: "---\ntitle: 科幻片\nkind: episode\n---\n我最喜欢看科幻片。\n",
        },
      },
    ]);
    mockTidy1.queueStream(() => [{ type: "text_delta", delta: '{"summary": "记录科幻片偏好"}' }]);
    mockReview1.queueStream(() => [
      {
        type: "text_delta",
        delta: JSON.stringify({
          issues: [
            {
              cardPath: "episodes/2026/11/20/ep-scifi.md",
              category: "attribution",
              cardQuote: "我最喜欢看科幻片",
              transcriptQuote: "我最喜欢看科幻片，尤其是星际穿越",
              detail: "应归属给对方。",
            },
          ],
        }),
      },
    ]);
    // Stage C 第 1 步先修改旧卡并新建额外卡，第 2 步报错 -> 两处 Stage C 改动都必须回滚，Stage A 原文必须完好
    mockTidy1.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-c-edit",
        name: "edit",
        args: {
          path: "episodes/2026/11/20/ep-scifi.md",
          old_string: "我最喜欢看科幻片。",
          new_string: "StageC半截改动",
        },
      },
      {
        type: "tool_call",
        id: "tc-c-extra",
        name: "write",
        args: {
          path: "episodes/2026/11/20/ep-scifi-extra.md",
          content: "---\ntitle: 额外草稿\nkind: episode\n---\n半截草稿。\n",
        },
      },
    ]);
    mockTidy1.queueStream(() => [
      { type: "error", code: "PROVIDER_ERROR", message: "connection reset", retryable: true },
    ]);

    const rFail = await runMemoryTidyTask(
      {
        db: ctx.db,
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        events: ctx.events,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: mockTidy1,
        reviewModel: mockReview1,
        getConfig: () => ctx!.config,
        retryDelaysMs: [],
      },
      { taskType: "daily_wrapup", nightDate: "2026-11-20" },
    );

    expect(rFail.ok).toBe(true);
    expect(rFail.committed).toBe(true);
    expect(rFail.review?.status).toBe("skipped");
    // Stage A 原文保留，Stage C 修改与新建卡全部回滚
    const scifiContent = await fs.readFile(
      path.join(ctx.dataDir, "memory/episodes/2026/11/20/ep-scifi.md"),
      "utf8",
    );
    expect(scifiContent).toContain("我最喜欢看科幻片。");
    expect(scifiContent).not.toContain("StageC半截改动");
    await expect(
      fs.access(path.join(ctx.dataDir, "memory/episodes/2026/11/20/ep-scifi-extra.md")),
    ).rejects.toThrow();
    expect(getLastMemoryCommitSubject(ctx.dataDir)).toBe(
      "memory(daily_wrapup): 记录科幻片偏好 [review: skipped]",
    );

    // 2. Stage C 成功改卡但忘记输出尾行 JSON -> 保留 Stage A+C 改动，尾注 [review: unparsed]
    ctx.events.append({
      sessionId: "s-c-unp",
      turnId: "t-c-unp",
      role: "user",
      kind: "chat",
      content: "对方养了一只橘猫叫团子。",
    });
    const mockTidy2 = new MockChatModel();
    const mockReview2 = new MockChatModel();
    mockTidy2.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-a-cat",
        name: "write",
        args: {
          path: "episodes/2026/11/20/ep-cat.md",
          content: "---\ntitle: 橘猫\nkind: episode\n---\n我养了一只橘猫叫团子。\n",
        },
      },
    ]);
    mockTidy2.queueStream(() => [{ type: "text_delta", delta: '{"summary": "记录橘猫"}' }]);
    mockReview2.queueStream(() => [
      {
        type: "text_delta",
        delta: JSON.stringify({
          issues: [
            {
              cardPath: "episodes/2026/11/20/ep-cat.md",
              category: "attribution",
              cardQuote: "我养了一只橘猫叫团子",
              transcriptQuote: "对方养了一只橘猫叫团子",
              detail: "橘猫是对方养的。",
            },
          ],
        }),
      },
    ]);
    mockTidy2.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-c-cat",
        name: "edit",
        args: {
          path: "episodes/2026/11/20/ep-cat.md",
          old_string: "我养了一只橘猫叫团子。",
          new_string: "对方养了一只橘猫叫团子。",
        },
      },
    ]);
    mockTidy2.queueStream(() => [{ type: "text_delta", delta: "已经把橘猫归属改对了！" }]);

    const rUnparsed = await runMemoryTidyTask(
      {
        db: ctx.db,
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        events: ctx.events,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: mockTidy2,
        reviewModel: mockReview2,
        getConfig: () => ctx!.config,
        retryDelaysMs: [],
      },
      { taskType: "daily_wrapup", nightDate: "2026-11-20" },
    );

    expect(rUnparsed.ok).toBe(true);
    expect(rUnparsed.review?.status).toBe("unparsed");
    const catContent = await fs.readFile(
      path.join(ctx.dataDir, "memory/episodes/2026/11/20/ep-cat.md"),
      "utf8",
    );
    expect(catContent).toContain("对方养了一只橘猫叫团子。");
    expect(getLastMemoryCommitSubject(ctx.dataDir)).toBe(
      "memory(daily_wrapup): 记录橘猫 [review: unparsed]",
    );
  });

  test("review.enabled = false 跳过复核，且 /api/v1/settings 校验与持久化 review 配置", async () => {
    ctx = await createTestContext();
    ctx.config.review = mergeReviewConfig(ctx.config.review, { enabled: false });

    ctx.events.append({
      sessionId: "s-off",
      turnId: "t-off",
      role: "user",
      kind: "chat",
      content: "关掉复核后直接提交。",
    });
    const mockTidy = new MockChatModel();
    const mockReview = new MockChatModel();
    mockTidy.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-off-1",
        name: "write",
        args: {
          path: "episodes/2026/11/20/ep-off.md",
          content: "---\ntitle: 关闭复核\nkind: episode\n---\n直接提交。\n",
        },
      },
    ]);
    mockTidy.queueStream(() => [{ type: "text_delta", delta: '{"summary": "关闭复核直通"}' }]);

    const rOff = await runMemoryTidyTask(
      {
        db: ctx.db,
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        events: ctx.events,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: mockTidy,
        reviewModel: mockReview,
        getConfig: () => ctx!.config,
        retryDelaysMs: [],
      },
      { taskType: "daily_wrapup", nightDate: "2026-11-20" },
    );
    expect(rOff.ok).toBe(true);
    expect(rOff.review).toBeUndefined();
    expect(mockReview.requests.length).toBe(0);
    expect(getLastMemoryCommitSubject(ctx.dataDir)).toBe("memory(daily_wrapup): 关闭复核直通");

    // 测试 /api/v1/settings 读写与校验
    const pairing = new PairingManager(ctx.clock);
    const issued = pairing.issueCode();
    const app = createApp({
      version: "0.1.0",
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      events: ctx.events,
      getActiveSessionId: () => "sess-rev-settings",
      dataDir: ctx.dataDir,
      db: ctx.db,
      memoryIndex: ctx.index,
      pairing,
    });
    const pairRes = await app.request("/api/v1/auth/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: issued.code, deviceName: "TestMac", platform: "macos" }),
    });
    const { token } = (await pairRes.json()) as { token: string };
    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    const badTimeout = await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ review: { timeoutMs: 100 } }),
    });
    expect(badTimeout.status).toBe(400);

    const patchOk = await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ review: { enabled: true, timeoutMs: 30_000 } }),
    });
    expect(patchOk.status).toBe(200);
    const patchJson = (await patchOk.json()) as {
      settings: { review: { enabled: boolean; timeoutMs: number } };
    };
    expect(patchJson.settings.review).toEqual({ enabled: true, timeoutMs: 30_000 });
  });

  test("C2.7 冲突对账回归：disputed 态 state 卡清除 expires_at 不自动过期；Memory Radar 捕获新旧卡 contradiction 线索", async () => {
    ctx = await createTestContext();

    // 1. status: disputed 的 state 卡片绝不自动设置 expires_at（等待人工/下次整理对账）
    const disputedCard = parseCardMarkdown(
      "episodes/2026/11/20/ep-disputed-state.md",
      [
        "---",
        "title: 喝咖啡偏好冲突",
        "kind: state",
        "status: disputed",
        "created: 2026-11-20",
        "updated: 2026-11-20",
        "---",
        "此前记成只喝美式，近期又说只喝拿铁，待下次自然核实。",
      ].join("\n"),
      ctx.clock.now(),
      ctx.clock.timeZone,
    );
    expect(disputedCard.status).toBe("disputed");
    expect(disputedCard.expiresAt).toBeNull();
    expect(
      effectiveStatus(
        {
          space: disputedCard.space,
          kind: disputedCard.kind,
          status: disputedCard.status,
          expires_at: disputedCard.expiresAt,
        },
        ctx.clock.now() + 30 * 86_400_000,
      ),
    ).toBe("disputed");

    // 2. Memory Radar 新旧卡配对检测 contradiction 并渲染 <memory_radar>
    const writeCoffeeRes = await ctx.tools.write(
      "entities/life/coffee-pref.md",
      [
        "---",
        "title: 咖啡口味偏好",
        "kind: profile",
        "status: active",
        "created: 2026-11-01",
        "updated: 2026-11-01",
        "---",
        "平时喝咖啡只喝纯美式，从来不加奶。",
      ].join("\n"),
    );
    await ctx.tools.write(
      "episodes/2026/11/20/ep-coffee-today.md",
      [
        "---",
        "title: 今天买咖啡",
        "kind: episode",
        "status: active",
        "created: 2026-11-20",
        "updated: 2026-11-20",
        "---",
        "今天聊到咖啡口味偏好时，对方说其实一直更喜欢加奶的拿铁，几乎不喝纯美式。",
      ].join("\n"),
    );

    const mockDecision: DecisionClient = {
      async decide(req) {
        const answers: Record<string, { noul?: number; choice?: string; confidence?: number }> = {};
        for (const [qId, q] of Object.entries(req.questions)) {
          if (q.type === "noul") {
            answers[qId] = { noul: qId === "contradiction" ? 0.86 : 0.1 };
          } else {
            answers[qId] = { choice: "keep_separate", confidence: 0.9 };
          }
        }
        return { answers, backend: "mock-decision" };
      },
    };

    const radarRes = await runMemoryRadar({
      db: ctx.db,
      dataDir: ctx.dataDir,
      promptsDir: PROMPTS_DIR,
      clock: ctx.clock,
      memoryIndex: ctx.index,
      decisionClient: mockDecision,
      scope: "bedtime",
      targetDay: "2026-11-20",
      newCardPaths: ["episodes/2026/11/20/ep-coffee-today.md"],
    });

    expect(radarRes.executed).toBe(true);
    expect(radarRes.pairsEvaluated).toBeGreaterThanOrEqual(1);
    const contradictionFinding = radarRes.findings.find((f) => f.kind === "contradiction");
    expect(contradictionFinding).toBeDefined();
    expect(radarRes.renderedBlock).toContain("<memory_radar>");
    expect(writeCoffeeRes.ok).toBe(true);
    expect(radarRes.renderedBlock).toContain("entities/life/coffee-pref.md");
  });

  test("Stage C 耗尽步数上限时回滚 Stage C 增量并保留 Stage A", async () => {
    ctx = await createTestContext();
    ctx.events.append({
      sessionId: "s-max-steps",
      turnId: "t-max-steps",
      role: "user",
      kind: "chat",
      content: "我周五要去杭州出差两天。",
    });

    const mockTidy = new MockChatModel();
    const mockReview = new MockChatModel();

    // Stage A: 写入事件卡片
    mockTidy.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-ms-a",
        name: "write",
        args: {
          path: "episodes/2026/11/20/ep-hangzhou.md",
          content: "---\ntitle: 杭州出差\nkind: episode\n---\n周五去杭州出差。\n",
        },
      },
    ]);
    mockTidy.queueStream(() => [{ type: "text_delta", delta: '{"summary": "记录杭州出差"}' }]);

    // Stage B: 提出 1 条合法问题
    mockReview.queueStream(() => [
      {
        type: "text_delta",
        delta: JSON.stringify({
          issues: [
            {
              cardPath: null,
              category: "omission",
              transcriptQuote: "我周五要去杭州出差两天",
              detail: "漏记了出差时长为两天。",
            },
          ],
        }),
      },
    ]);

    // Stage C: 第 1 步先写入一个新文件，随后连续 11 步继续发出工具调用直至耗尽 MAX_REVISION_STEPS(12)
    mockTidy.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-ms-c0",
        name: "write",
        args: {
          path: "episodes/2026/11/20/ep-hangzhou-temp.md",
          content: "---\ntitle: 临时修订\nkind: episode\n---\n半成品\n",
        },
      },
    ]);
    for (let i = 1; i < 12; i++) {
      mockTidy.queueStream(() => [
        {
          type: "tool_call",
          id: `tc-ms-c${i}`,
          name: "read",
          args: { path: "episodes/2026/11/20/ep-hangzhou.md" },
        },
      ]);
    }

    const res = await runMemoryTidyTask(
      {
        db: ctx.db,
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        events: ctx.events,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: mockTidy,
        reviewModel: mockReview,
        getConfig: () => ctx!.config,
        retryDelaysMs: [],
      },
      { taskType: "daily_wrapup", nightDate: "2026-11-20" },
    );

    expect(res.ok).toBe(true);
    expect(res.committed).toBe(true);
    expect(res.review?.status).toBe("skipped");
    expect(res.review?.reason).toBe("REVISION_MAX_STEPS_EXCEEDED");
    // Stage A 保留，Stage C 半成品文件已回滚删除
    const stageAContent = await fs.readFile(
      path.join(ctx.dataDir, "memory/episodes/2026/11/20/ep-hangzhou.md"),
      "utf8",
    );
    expect(stageAContent).toContain("周五去杭州出差");
    await expect(
      fs.access(path.join(ctx.dataDir, "memory/episodes/2026/11/20/ep-hangzhou-temp.md")),
    ).rejects.toThrow();
  });

  test("Stage C 全部驳回（fixed=0）时保留 Stage A 的 commit summary", async () => {
    ctx = await createTestContext();
    ctx.events.append({
      sessionId: "s-reject-all",
      turnId: "t-reject-all",
      role: "user",
      kind: "chat",
      content: "我平时只喝冰美式，不太喜欢甜的。",
    });

    const mockTidy = new MockChatModel();
    const mockReview = new MockChatModel();

    mockTidy.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-rej-a",
        name: "write",
        args: {
          path: "entities/life/americano.md",
          content: "---\ntitle: 冰美式偏好\nkind: profile\n---\n平时只喝冰美式，不喜欢甜饮。\n",
        },
      },
    ]);
    mockTidy.queueStream(() => [{ type: "text_delta", delta: '{"summary": "记录冰美式偏好"}' }]);

    mockReview.queueStream(() => [
      {
        type: "text_delta",
        delta: JSON.stringify({
          issues: [
            {
              cardPath: "entities/life/americano.md",
              category: "attribution",
              cardQuote: "平时只喝冰美式",
              transcriptQuote: "我平时只喝冰美式，不太喜欢甜的",
              detail: "建议核对主语是否需要显式写明对方。",
            },
          ],
        }),
      },
    ]);

    mockTidy.queueStream(() => [
      {
        type: "text_delta",
        delta: '{"fixed": 0, "rejected": 1, "summary": "经核查原卡片忠实于原话，驳回全部建议"}',
      },
    ]);

    const res = await runMemoryTidyTask(
      {
        db: ctx.db,
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        events: ctx.events,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: mockTidy,
        reviewModel: mockReview,
        getConfig: () => ctx!.config,
        retryDelaysMs: [],
      },
      { taskType: "daily_wrapup", nightDate: "2026-11-20" },
    );

    expect(res.ok).toBe(true);
    expect(res.committed).toBe(true);
    expect(res.review?.status).toBe("revised");
    expect(res.review?.fixed).toBe(0);
    expect(res.review?.rejected).toBe(1);
    expect(res.summary).toBe("记录冰美式偏好");
    expect(getLastMemoryCommitSubject(ctx.dataDir)).toBe(
      "memory(daily_wrapup): 记录冰美式偏好 [review: fixed=0, rejected=1]",
    );
  });

  test("默认 review.timeoutMs 为 180000，且每次复核追加结构化日志到 logs/review.jsonl", async () => {
    expect(DEFAULT_REVIEW_CONFIG.timeoutMs).toBe(180_000);
    ctx = await createTestContext();

    // 1. passed 记录
    ctx.events.append({
      sessionId: "s-log-1",
      turnId: "t-log-1",
      role: "user",
      kind: "chat",
      content: "今天下雨没带伞。",
    });
    const mockTidy1 = new MockChatModel();
    const mockReview1 = new MockChatModel();
    mockTidy1.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-log-1",
        name: "write",
        args: {
          path: "episodes/2026/11/20/ep-rain.md",
          content: "---\ntitle: 下雨\nkind: episode\n---\n对方今天下雨没带伞。\n",
        },
      },
    ]);
    mockTidy1.queueStream(() => [{ type: "text_delta", delta: '{"summary": "记录下雨"}' }]);
    mockReview1.queueStream(() => [{ type: "text_delta", delta: '{"issues": []}' }]);

    await runMemoryTidyTask(
      {
        db: ctx.db,
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        events: ctx.events,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: mockTidy1,
        reviewModel: mockReview1,
        getConfig: () => ctx!.config,
        retryDelaysMs: [],
      },
      { taskType: "daily_wrapup", nightDate: "2026-11-20" },
    );

    // 2. skipped（Stage B 报错）记录
    ctx.events.append({
      sessionId: "s-log-2",
      turnId: "t-log-2",
      role: "user",
      kind: "chat",
      content: "晚上吃了热汤面。",
    });
    const mockTidy2 = new MockChatModel();
    const mockReview2 = new MockChatModel();
    mockTidy2.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-log-2",
        name: "write",
        args: {
          path: "episodes/2026/11/20/ep-soup.md",
          content: "---\ntitle: 热汤面\nkind: episode\n---\n对方晚上吃了热汤面。\n",
        },
      },
    ]);
    mockTidy2.queueStream(() => [{ type: "text_delta", delta: '{"summary": "记录热汤面"}' }]);
    mockReview2.queueStream(() => [
      { type: "error", code: "PROVIDER_ERROR", message: "timeout upstream", retryable: true },
    ]);

    await runMemoryTidyTask(
      {
        db: ctx.db,
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        events: ctx.events,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: mockTidy2,
        reviewModel: mockReview2,
        getConfig: () => ctx!.config,
        retryDelaysMs: [],
      },
      { taskType: "daily_wrapup", nightDate: "2026-11-20" },
    );

    const rawLog = await fs.readFile(path.join(ctx.dataDir, REVIEW_LOG_REL), "utf8");
    const entries = rawLog
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as ReviewLogEntry);
    expect(entries.length).toBe(2);

    expect(entries[0]).toMatchObject({
      taskType: "daily_wrapup",
      mode: "cold",
      status: "passed",
      stage: "stage_b",
      timeoutMs: 180_000,
      batchEvents: 1,
      stageATouchedCount: 1,
      rawIssuesCount: 0,
      filteredIssuesCount: 0,
      droppedIssuesCount: 0,
      fixed: 0,
      rejected: 0,
    });
    expect(typeof entries[0]!.stageBMs).toBe("number");
    expect(entries[0]!.stageCMs).toBeUndefined();

    expect(entries[1]).toMatchObject({
      taskType: "daily_wrapup",
      mode: "cold",
      status: "skipped",
      stage: "stage_b",
      timeoutMs: 180_000,
      batchEvents: 1,
      stageATouchedCount: 1,
      error: "PROVIDER_ERROR: timeout upstream",
    });
  });
});
