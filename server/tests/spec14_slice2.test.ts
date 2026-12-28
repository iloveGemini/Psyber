import fsSync from "node:fs";
import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { createApp } from "../src/api/app.ts";
import {
  DEFAULT_RECALL_CONFIG,
  mergeRecallConfig,
  saveConfig,
} from "../src/core/config.ts";
import type { DecisionClient, DecisionRequest, DecisionResponse } from "../src/core/decision.ts";
import { DirectEngine } from "../src/engine/direct.ts";
import {
  LESSON_READ_FOLD_EXEMPT_MAX_CHARS,
  foldHistoricalToolResult,
} from "../src/engine/tool_result_folding.ts";
import {
  collectSessionSeenLessons,
  computeLessonSituationKey,
  evaluateLessonUnreadStreak,
  extractLessonPathFromReadTool,
  extractLessonReadFromToolResultEvent,
  normalizeLessonPath,
} from "../src/memory/lesson_lifecycle.ts";
import {
  renderMemoryRadarBlock,
  runMemoryRadar,
  scanLessonBehaviorFindings,
  type RadarFinding,
} from "../src/memory/radar.ts";
import {
  getTurnRecallTraces,
  listRecallMistakes,
  recallMemories,
  saveRecallFeedback,
} from "../src/memory/recall.ts";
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

function appendActiveAssistantTurn(
  c: TestContext,
  sessionId: string,
  turnId: string,
  content = "好的",
): void {
  c.events.append({
    sessionId,
    turnId,
    role: "assistant",
    kind: "chat",
    content,
  });
}

function appendReadToolResult(
  c: TestContext,
  opts: {
    sessionId: string;
    turnId: string;
    argPath: string;
    output?: string;
    ok?: boolean;
    status?: "active" | "discarded" | "deleted";
    wrapToolCall?: boolean;
  },
): void {
  const { event } = c.events.append({
    sessionId: opts.sessionId,
    turnId: opts.turnId,
    role: "tool",
    kind: "tool_result",
    content: opts.output ?? "经验卡正文内容",
    metadata: opts.wrapToolCall
      ? {
          toolName: "tool_call",
          arguments: { name: "read", arguments: { path: opts.argPath } },
          ok: opts.ok ?? true,
        }
      : {
          toolName: "read",
          arguments: { path: opts.argPath },
          ok: opts.ok ?? true,
        },
  });
  if (opts.status && opts.status !== "active") {
    c.db.query("UPDATE events SET status = ? WHERE id = ?").run(opts.status, event.id);
  }
}

describe("Spec 14 Slice 2 · 配置合并、校验与路径归一化", () => {
  test("recall.lessons 默认值、mergeRecallConfig 深度合并与 PATCH /api/v1/settings 校验", async () => {
    expect(DEFAULT_RECALL_CONFIG.lessons).toEqual({
      deliveryMode: "hint_only",
      directPinThreshold: 0.65,
      unreadBackoffMin: 30,
    });

    const merged = mergeRecallConfig(undefined, {
      lessons: {
        deliveryMode: "legacy_dynamic",
        directPinThreshold: 0.72,
        unreadBackoffMin: 45,
        enabledMoods: ["LOW", "tired", "bogus"],
        enabledSituations: [],
      },
    });
    expect(merged.lessons).toEqual({
      deliveryMode: "legacy_dynamic",
      directPinThreshold: 0.72,
      unreadBackoffMin: 45,
      enabledMoods: ["low", "tired"],
      enabledSituations: [],
    });

    // 非法 deliveryMode 回退默认值
    const fallbackMerged = mergeRecallConfig(undefined, {
      lessons: { deliveryMode: "invalid_mode" as never, directPinThreshold: 1.5, unreadBackoffMin: -10 },
    });
    expect(fallbackMerged.lessons).toEqual({
      deliveryMode: "hint_only",
      directPinThreshold: 1,
      unreadBackoffMin: 0,
    });

    ctx = await createTestContext();
    const currentCfg = ctx.config;
    const dataDir = ctx.dataDir;
    const app = createApp({
      version: "0.1.0",
      dataDir,
      clock: ctx.clock,
      events: ctx.events,
      getActiveSessionId: () => "sess-cfg",
      db: ctx.db,
      getConfig: () => currentCfg,
    });

    const badMode = await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${ctx.authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ recall: { lessons: { deliveryMode: "auto_all" } } }),
    });
    expect(badMode.status).toBe(400);

    const badBackoff = await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${ctx.authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ recall: { lessons: { unreadBackoffMin: 2000 } } }),
    });
    expect(badBackoff.status).toBe(400);

    const floatBackoff = await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${ctx.authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ recall: { lessons: { unreadBackoffMin: 12.5 } } }),
    });
    expect(floatBackoff.status).toBe(400);

    const badMoodAllowlist = await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${ctx.authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ recall: { lessons: { enabledMoods: ["unknown_mood"] } } }),
    });
    expect(badMoodAllowlist.status).toBe(400);

    const badSituationAllowlist = await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${ctx.authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ recall: { lessons: { enabledSituations: "venting" } } }),
    });
    expect(badSituationAllowlist.status).toBe(400);

    const goodPatch = await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${ctx.authToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        recall: {
          lessons: {
            deliveryMode: "hybrid",
            directPinThreshold: 0.7,
            unreadBackoffMin: 20,
            enabledMoods: ["low"],
            enabledSituations: ["venting"],
          },
        },
      }),
    });
    expect(goodPatch.status).toBe(200);
    expect(currentCfg.recall?.lessons).toEqual({
      deliveryMode: "hybrid",
      directPinThreshold: 0.7,
      unreadBackoffMin: 20,
      enabledMoods: ["low"],
      enabledSituations: ["venting"],
    });
  });

  test("normalizeLessonPath 与 extractLessonPathFromReadTool 统一各类相对/绝对/标题读取路径", () => {
    const fakeDataDir = "/Users/tester/.psyber/demo";
    expect(normalizeLessonPath("lessons/cowatch-pacing.md", fakeDataDir)).toBe(
      "lessons/cowatch-pacing.md",
    );
    expect(normalizeLessonPath("./lessons/cowatch-pacing.md", fakeDataDir)).toBe(
      "lessons/cowatch-pacing.md",
    );
    expect(normalizeLessonPath("./lessons//sub/./pacing.md", fakeDataDir)).toBe(
      "lessons/sub/pacing.md",
    );
    expect(normalizeLessonPath("memory/lessons/sub/pacing.md", fakeDataDir)).toBe(
      "lessons/sub/pacing.md",
    );
    expect(
      normalizeLessonPath("/Users/tester/.psyber/demo/memory/lessons/cowatch-pacing.md", fakeDataDir),
    ).toBe("lessons/cowatch-pacing.md");
    expect(
      normalizeLessonPath("/any/dir/memory/lessons/sub/a.md"),
    ).toBe("lessons/sub/a.md");
    expect(normalizeLessonPath("lessons\\sub\\a.md")).toBe("lessons/sub/a.md");

    // 越界 / 非 lessons / 非 .md 一律返回 null
    expect(normalizeLessonPath("lessons/../core/self.md", fakeDataDir)).toBeNull();
    expect(normalizeLessonPath("episodes/2026/12/27/ep-a.md", fakeDataDir)).toBeNull();
    expect(normalizeLessonPath("lessons/REGISTRY.yaml", fakeDataDir)).toBeNull();
    expect(normalizeLessonPath("lessons/a.md\0", fakeDataDir)).toBeNull();

    // [[短标题]] 读取回退解析返回首行 [路径: ...]
    expect(
      extractLessonPathFromReadTool(
        { path: "[[经验·共看电影不抢话剧透]]" },
        "[路径: lessons/cowatch-pacing.md]\n---\ntitle: 经验·共看电影不抢话剧透\n---",
      ),
    ).toBe("lessons/cowatch-pacing.md");
    expect(
      extractLessonPathFromReadTool({ name: "read", arguments: { path: "./lessons/a.md" } }),
    ).toBe("lessons/a.md");

    // 显式非 lessons/ 路径即使正文首行伪造 [路径: lessons/...] 也不误判
    expect(
      extractLessonPathFromReadTool(
        { path: "episodes/2026/12/27/ep-spoof.md" },
        "[路径: lessons/cowatch-pacing.md]\n假装自己是经验卡",
      ),
    ).toBeNull();

    // 分段读取（offset > 1）不算整卡已读；offset <= 1 正常计入
    expect(
      extractLessonReadFromToolResultEvent(
        JSON.stringify({
          toolName: "read",
          arguments: { path: "lessons/cowatch-pacing.md", offset: 40 },
          ok: true,
        }),
        "后半截内容",
      ),
    ).toBeNull();
    expect(
      extractLessonReadFromToolResultEvent(
        JSON.stringify({
          toolName: "tool_call",
          arguments: { name: "read", arguments: { path: "lessons/cowatch-pacing.md", offset: 1 } },
          ok: true,
        }),
        "完整内容",
      ),
    ).toBe("lessons/cowatch-pacing.md");
  });
});

describe("Spec 14 Slice 2 · <lesson_hints> 两段式召回、已读排除、改写重提与未读退避", () => {
  test("hint_only 默认将 lessons/ 独立渲染为 <lesson_hints>（最多 4 条），不混入 <recalled_memories> 且不提前累加 access_count", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T20:00:00+08:00") });

    await ctx.tools.write(
      "episodes/2026/12/26/ep-movie.md",
      `---\ntitle: 昨晚一起看悬疑片\nkind: episode\ncreated: 2026-12-26\n---\n昨晚一起看悬疑片暂停时聊得很开心。\n`,
    );
    for (let i = 1; i <= 5; i++) {
      await ctx.tools.write(
        `lessons/cowatch-rule-${i}.md`,
        `---\ntitle: 经验·伴看节奏规则${i}\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 一起看悬疑片暂停或对方感叹画面时（规则${i}）\n---\n正文详情${i}：先顺着镜头反应接话，绝不提前剧透后面反转。\n`,
      );
    }

    const alwaysPassDecision: DecisionClient = {
      async decide(req: DecisionRequest): Promise<DecisionResponse> {
        const answers: Record<string, { noul: number }> = {};
        for (const k of Object.keys(req.questions)) {
          answers[k] = { noul: 0.9 };
        }
        return { answers, backend: "mock-pass" };
      },
    };

    const res = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-hint",
      turnId: "t-hint-1",
      query: "今晚继续一起看悬疑片暂停聊画面吧",
      decisionClient: alwaysPassDecision,
      promptsDir: PROMPTS_DIR,
    });

    expect(res.skipped).toBe(false);
    expect(res.lessonHints?.length).toBe(4);
    expect(res.items.filter((i) => i.track === "lesson_hint").length).toBe(4);
    expect(res.items.some((i) => i.path === "episodes/2026/12/26/ep-movie.md")).toBe(true);

    // 渲染隔离：<recalled_memories> 仅含普通卡，<lesson_hints> 仅含极简索引行（不含正文详情）
    expect(res.renderedBlock).toContain("<recalled_memories");
    expect(res.renderedBlock).toContain("episodes/2026/12/26/ep-movie.md");
    expect(res.renderedBlock).toContain("<lesson_hints");
    expect(res.renderedBlock).toContain("何时想起：一起看悬疑片暂停或对方感叹画面时");
    expect(res.renderedBlock).not.toContain("正文详情1");

    const recalledMemSection = res.renderedBlock!.split("<lesson_hints")[0]!;
    expect(recalledMemSection).not.toContain("lessons/cowatch-rule-");

    // 仅递送索引提示不应提前累加 card_index.access_count，而普通记忆卡应正常累加
    expect(ctx.index.getRow("episodes/2026/12/26/ep-movie.md")?.access_count).toBe(1);
    expect(ctx.index.getRow("lessons/cowatch-rule-1.md")?.access_count).toBe(0);

    // recall_traces 准确写入 lesson_hint，getTurnRecallTraces 透出 excerpt 与 fullContent
    const traces = getTurnRecallTraces(ctx.db, "t-hint-1", { dataDir: ctx.dataDir });
    const lessonTrace = traces.find((t) => t.cardPath === "lessons/cowatch-rule-1.md");
    expect(lessonTrace).toBeDefined();
    expect(lessonTrace!.track).toBe("lesson_hint");
    expect(lessonTrace!.excerpt).toContain("何时想起：一起看悬疑片暂停或对方感叹画面时");
    expect(lessonTrace!.fullContent).toContain("正文详情1");

    // legacy_dynamic 回退为旧版整篇混入 <recalled_memories>
    const legacyRes = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-legacy",
      turnId: "t-legacy-1",
      query: "今晚继续一起看悬疑片暂停聊画面吧",
      decisionClient: alwaysPassDecision,
      promptsDir: PROMPTS_DIR,
      recallConfig: {
        lessons: { deliveryMode: "legacy_dynamic", directPinThreshold: 0.65, unreadBackoffMin: 30 },
      },
    });
    expect(legacyRes.lessonHints).toBeUndefined();
    expect(legacyRes.renderedBlock).not.toContain("<lesson_hints");
    expect(legacyRes.renderedBlock).toContain("lessons/cowatch-rule-1.md");
    expect(legacyRes.renderedBlock).toContain("正文详情1");
  });

  test("会话级已读排除（含路径归一化与 [[短标题]]）、updated_at > seenAt 改写重提与换 sessionId 清零", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T20:00:00+08:00") });
    await ctx.tools.write(
      "lessons/cowatch-pacing.md",
      `---\ntitle: 经验·伴看不剧透\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 一起看电影暂停或感叹画面时\n---\n先顺着画面反应聊，绝不剧透。\n`,
    );
    await ctx.tools.write(
      "lessons/pinned-rule.md",
      `---\ntitle: 经验·深夜收尾节奏\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 一起看电影深夜收尾时\n---\n深夜结束观影时简短收尾不抛新坑。\n`,
    );

    const ruleOnlyConfig = {
      gate: { enabled: false, threshold: 0.5 },
      catalogScanMaxCards: 0,
    };

    // 1) 首次命中两张经验卡
    const t1 = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-A",
      turnId: "t-1",
      query: "一起看电影暂停深夜收尾",
      recallConfig: ruleOnlyConfig,
    });
    expect(t1.lessonHints?.map((h) => h.path).sort()).toEqual([
      "lessons/cowatch-pacing.md",
      "lessons/pinned-rule.md",
    ]);

    // 模拟失败 read 与 discarded 轮 read -> 均不应排除
    appendReadToolResult(ctx, {
      sessionId: "sess-A",
      turnId: "t-1",
      argPath: "./lessons/cowatch-pacing.md",
      ok: false,
    });
    appendReadToolResult(ctx, {
      sessionId: "sess-A",
      turnId: "t-1-old",
      argPath: "lessons/cowatch-pacing.md",
      ok: true,
      status: "discarded",
    });
    expect(collectSessionSeenLessons(ctx.db, "sess-A", ctx.dataDir).size).toBe(0);

    // 2) 模拟主动 read（带 ./ 与重复 // 路径）以及 lesson_pin 事件 -> 本会话排除
    ctx.clock.advance(60_000);
    appendReadToolResult(ctx, {
      sessionId: "sess-A",
      turnId: "t-1",
      argPath: "./lessons//cowatch-pacing.md",
      ok: true,
    });
    ctx.events.append({
      sessionId: "sess-A",
      turnId: "t-1",
      role: "system",
      kind: "lesson_pin",
      content: "pinned",
      metadata: { cardPath: `${ctx.dataDir}/memory/lessons/pinned-rule.md` },
    });
    appendActiveAssistantTurn(ctx, "sess-A", "t-1");

    const seenMap = collectSessionSeenLessons(ctx.db, "sess-A", ctx.dataDir);
    expect(seenMap.has("lessons/cowatch-pacing.md")).toBe(true);
    expect(seenMap.has("lessons/pinned-rule.md")).toBe(true);

    // 同会话下一轮 -> 两张均被排除
    ctx.clock.advance(60_000);
    const t2 = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-A",
      turnId: "t-2",
      query: "一起看电影暂停深夜收尾",
      recallConfig: ruleOnlyConfig,
    });
    expect(t2.lessonHints).toBeUndefined();

    // 3) 卡片在同会话中被改写（card_index.updated_at > seenAt）-> 立即重提
    const revisedAt = ctx.clock.now() + 10_000;
    ctx.db
      .query("UPDATE card_index SET updated_at = ? WHERE path = ?")
      .run(revisedAt, "lessons/cowatch-pacing.md");

    const t3 = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-A",
      turnId: "t-3",
      query: "一起看电影暂停深夜收尾",
      recallConfig: ruleOnlyConfig,
    });
    expect(t3.lessonHints?.map((h) => h.path)).toEqual(["lessons/cowatch-pacing.md"]);

    // 再次通过 [[短标题]] 读取新版后（seenAt >= revisedAt）-> 再次排除
    ctx.clock.setTime(revisedAt + 5_000);
    appendReadToolResult(ctx, {
      sessionId: "sess-A",
      turnId: "t-3",
      argPath: "[[经验·伴看不剧透]]",
      output: "[路径: lessons/cowatch-pacing.md]\n新版正文。",
      ok: true,
    });
    appendActiveAssistantTurn(ctx, "sess-A", "t-3");

    const t4 = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-A",
      turnId: "t-4",
      query: "一起看电影暂停深夜收尾",
      recallConfig: ruleOnlyConfig,
    });
    expect(t4.lessonHints).toBeUndefined();

    // 4) 切换新 sessionId -> 已读集合自然清零，两张重新出现
    const tNewSess = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-B",
      turnId: "t-b1",
      query: "一起看电影暂停深夜收尾",
      recallConfig: ruleOnlyConfig,
    });
    expect(tNewSess.lessonHints?.map((h) => h.path).sort()).toEqual([
      "lessons/cowatch-pacing.md",
      "lessons/pinned-rule.md",
    ]);
  });

  test("同情境累计 2 次未读进入 30m 退避；切活动/跨时段/超 30m 立即解除", async () => {
    // 22:35 处于 evening 时段
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T22:35:00+08:00") });
    await ctx.tools.write(
      "lessons/cowatch-pacing.md",
      `---\ntitle: 经验·伴看不剧透\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 一起看电影暂停或感叹画面时\n---\n先顺着画面反应聊，绝不剧透。\n`,
    );

    const ruleOnlyConfig = {
      gate: { enabled: false, threshold: 0.5 },
      catalogScanMaxCards: 0,
    };

    // 第 1 次未读提示（evening|）
    const r1 = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-bo",
      turnId: "bo-1",
      query: "一起看电影暂停感叹画面",
      recallConfig: ruleOnlyConfig,
    });
    expect(r1.lessonHints?.map((h) => h.path)).toEqual(["lessons/cowatch-pacing.md"]);
    appendActiveAssistantTurn(ctx, "sess-bo", "bo-1");

    // 2 分钟后（22:37）第 2 次提示 -> 累计仅 1 次未读，尚未退避，允许再次提示
    ctx.clock.advance(2 * 60_000);
    const r2 = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-bo",
      turnId: "bo-2",
      query: "一起看电影暂停感叹画面",
      recallConfig: ruleOnlyConfig,
    });
    expect(r2.lessonHints?.map((h) => h.path)).toEqual(["lessons/cowatch-pacing.md"]);
    appendActiveAssistantTurn(ctx, "sess-bo", "bo-2");

    // 3 分钟后（22:40）同情境（evening|）第 3 轮 -> 已满 2 次未读，进入 30m 退避！
    ctx.clock.advance(3 * 60_000);
    const r3 = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-bo",
      turnId: "bo-3",
      query: "一起看电影暂停感叹画面",
      recallConfig: ruleOnlyConfig,
    });
    expect(r3.lessonHints).toBeUndefined();

    // 仍在 30m 内（22:41），但进入 cowatch 活动（situationKey: evening|cowatch）-> 立即解除退避！
    ctx.clock.advance(60_000);
    const rSwitchAct = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-bo",
      turnId: "bo-4",
      query: "一起看电影暂停感叹画面",
      activities: ["cowatch"],
      recallConfig: ruleOnlyConfig,
    });
    expect(rSwitchAct.lessonHints?.map((h) => h.path)).toEqual(["lessons/cowatch-pacing.md"]);
    // 不落盘 bo-4，继续测跨时段解除（此时最新未读仍在 22:37 evening|，退避窗口至 23:07）

    // 跳至 23:02（仍在 22:37 + 30m = 23:07 内，但跨入 late_night 时段）-> 立即解除退避！
    ctx.clock.setTime(Date.parse("2026-12-27T23:02:00+08:00"));
    expect(computeLessonSituationKey(ctx.clock.now(), ctx.clock.timeZone)).toBe("late_night|");
    const rCrossSlot = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-bo",
      turnId: "bo-5",
      query: "一起看电影暂停感叹画面",
      recallConfig: ruleOnlyConfig,
    });
    expect(rCrossSlot.lessonHints?.map((h) => h.path)).toEqual(["lessons/cowatch-pacing.md"]);

    // 纯函数验证 30m 到期自动解除与重新计数
    const streakRes = evaluateLessonUnreadStreak(
      [
        { createdAt: 0, situationKey: "evening|" },
        { createdAt: 2 * 60_000, situationKey: "evening|" },
      ],
      { currentSituationKey: "evening|", nowMs: 33 * 60_000, backoffMs: 30 * 60_000 },
    );
    expect(streakRes.backedOff).toBe(false);
    expect(streakRes.triggerCount).toBe(1);

    // 退避窗口内再次出现同情境未读记录，不会顺延原 backoffUntil
    const noExtendRes = evaluateLessonUnreadStreak(
      [
        { createdAt: 0, situationKey: "evening|" },
        { createdAt: 2 * 60_000, situationKey: "evening|" },
        { createdAt: 10 * 60_000, situationKey: "evening|" },
      ],
      { currentSituationKey: "evening|", nowMs: 33 * 60_000, backoffMs: 30 * 60_000 },
    );
    expect(noExtendRes.backedOff).toBe(false);
    expect(noExtendRes.triggerCount).toBe(1);
  });
});

describe("Spec 14 Slice 2 · tool_result_folding read(lessons/*) 短卡免折叠保护", () => {
  test("read 成功读取 <= 1500 字 lessons/ 卡片豁免折叠（含路径归一化与标题读取），超 1500 字与普通目录正常折叠", () => {
    const shortLesson = "经验正文：".repeat(200); // 1000 chars <= 1500
    expect(shortLesson.length).toBeLessThanOrEqual(LESSON_READ_FOLD_EXEMPT_MAX_CHARS);

    // 即使 fallbackCharThreshold 调低至 500，<= 1500 字的 lessons/ 仍豁免折叠
    const folded1 = foldHistoricalToolResult({
      rawToolName: "read",
      rawArgs: { path: "lessons/cowatch-pacing.md" },
      content: shortLesson,
      isError: false,
      config: { fallbackCharThreshold: 500 },
    });
    expect(folded1).toBe(shortLesson);

    // ./lessons//sub/a.md 与绝对路径与 [[短标题]] 均豁免
    expect(
      foldHistoricalToolResult({
        rawToolName: "read",
        rawArgs: { path: "./lessons//sub/./a.md" },
        content: shortLesson,
        isError: false,
        config: { fallbackCharThreshold: 500 },
      }),
    ).toBe(shortLesson);

    expect(
      foldHistoricalToolResult({
        rawToolName: "read",
        rawArgs: { path: "/Users/demo/.psyber/memory/lessons/a.md" },
        content: shortLesson,
        isError: false,
        config: { fallbackCharThreshold: 500 },
      }),
    ).toBe(shortLesson);

    const titleReadContent = `[路径: lessons/cowatch-pacing.md]\n${shortLesson}`;
    expect(
      foldHistoricalToolResult({
        rawToolName: "read",
        rawArgs: { path: "[[经验·伴看不剧透]]" },
        content: titleReadContent,
        isError: false,
        config: { fallbackCharThreshold: 500 },
      }),
    ).toBe(titleReadContent);

    // 恰好 1500 字豁免；超 1500 字（且 > fallbackCharThreshold）正常折叠
    const exact1500 = "甲".repeat(1500);
    expect(
      foldHistoricalToolResult({
        rawToolName: "read",
        rawArgs: { path: "lessons/exact.md" },
        content: exact1500,
        isError: false,
        config: { fallbackCharThreshold: 500 },
      }),
    ).toBe(exact1500);

    const hugeLesson = "长".repeat(2200);
    const foldedHuge = foldHistoricalToolResult({
      rawToolName: "read",
      rawArgs: { path: "lessons/huge.md" },
      content: hugeLesson,
      isError: false,
      config: { fallbackCharThreshold: 2000 },
    });
    expect(foldedHuge).toContain("[已折叠历史工具返回 · read");

    // 非 lessons/ 目录（如 episodes/）不受豁免，按 fallbackCharThreshold 正常折叠
    const episodeBody = "剧".repeat(900);
    const foldedEp = foldHistoricalToolResult({
      rawToolName: "read",
      rawArgs: { path: "episodes/2026/12/27/ep-a.md" },
      content: episodeBody,
      isError: false,
      config: { fallbackCharThreshold: 500 },
    });
    expect(foldedEp).toContain("[已折叠历史工具返回 · read");
  });
});

describe("Spec 14 Slice 2 · Radar 0-LLM 线上行为信号体检（E1 / E2）与分级排序", () => {
  test("E2 多次 noisy > E1 高推送零采纳/反复退避 > E0 静态硬伤；仅周反思展示、非反思 bedtime 过滤", async () => {
    const baseMs = Date.parse("2026-12-27T12:00:00+08:00");
    ctx = await createTestContext({ initialTimeMs: baseMs });

    await ctx.tools.write(
      "lessons/noisy-card.md",
      `---\ntitle: 经验·误触频繁\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 对方提到周末出门散步或买咖啡时\n---\n给出三条备选路线。\n`,
    );
    await ctx.tools.write(
      "lessons/unadopted-zero.md",
      `---\ntitle: 经验·推三次零采纳\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 一起听歌换曲或讨论专辑封面时\n---\n只聊旋律不评唱功。\n`,
    );
    await ctx.tools.write(
      "lessons/repeated-backoff.md",
      `---\ntitle: 经验·反复触发退避\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 深夜写代码排查报错卡壳时\n---\n先问想自己找还是需要帮看日志。\n`,
    );
    await ctx.tools.write(
      "lessons/healthy-adopted.md",
      `---\ntitle: 经验·健康被采纳\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 一起看电影暂停讨论反转时\n---\n顺着当下镜头聊不剧透。\n`,
    );
    await ctx.tools.write(
      "lessons/e0-vague.md",
      `---\ntitle: 经验·E0泛化旧卡\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 平时日常聊天的时候\n---\n具体动作。\n`,
    );
    await ctx.tools.write(
      "lessons/obsolete-noisy.md",
      `---\ntitle: 经验·已废止不该再报\nstatus: obsolete\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 一起看电影暂停时\n---\n已废止。\n`,
    );

    const insertHintTrace = (
      sessionId: string,
      turnId: string,
      cardPath: string,
      ts: number,
      activityHint: string | null = null,
    ) => {
      ctx!.db
        .query(
          `INSERT INTO recall_traces (
            turn_id, session_id, query, activity_hint, card_path,
            track, sem_score, kw_score, rerank_score, final_score, excerpt, created_at
          ) VALUES (?, ?, 'q', ?, ?, 'lesson_hint', 0.8, 0, 0.8, 0.8, 'hint', ?)`,
        )
        .run(turnId, sessionId, activityHint, cardPath, ts);
      ctx!.clock.setTime(ts + 1000);
      appendActiveAssistantTurn(ctx!, sessionId, turnId);
    };

    // 1) E2：noisy-card 近 30 天在 2 个活跃轮次被标 noisy（含路径归一化 ./lessons/...）+ 同时满足 E1 -> 应合并为 E2
    appendActiveAssistantTurn(ctx, "s-fb", "fb-t1");
    saveRecallFeedback(ctx.db, {
      turnId: "fb-t1",
      cardPath: "./lessons/noisy-card.md",
      verdict: "noisy",
      nowMs: baseMs - 5 * 86_400_000,
      dataDir: ctx.dataDir,
    });
    appendActiveAssistantTurn(ctx, "s-fb", "fb-t2");
    saveRecallFeedback(ctx.db, {
      turnId: "fb-t2",
      cardPath: "lessons/noisy-card.md",
      verdict: "noisy",
      nowMs: baseMs - 2 * 86_400_000,
      dataDir: ctx.dataDir,
    });
    // 超过 30 天的旧 noisy 与已废止卡的 noisy 不应触发
    appendActiveAssistantTurn(ctx, "s-fb", "fb-old");
    saveRecallFeedback(ctx.db, {
      turnId: "fb-old",
      cardPath: "lessons/healthy-adopted.md",
      verdict: "noisy",
      nowMs: baseMs - 40 * 86_400_000,
      dataDir: ctx.dataDir,
    });
    appendActiveAssistantTurn(ctx, "s-fb", "fb-obs-1");
    saveRecallFeedback(ctx.db, {
      turnId: "fb-obs-1",
      cardPath: "lessons/obsolete-noisy.md",
      verdict: "noisy",
      nowMs: baseMs - 3 * 86_400_000,
      dataDir: ctx.dataDir,
    });
    appendActiveAssistantTurn(ctx, "s-fb", "fb-obs-2");
    saveRecallFeedback(ctx.db, {
      turnId: "fb-obs-2",
      cardPath: "lessons/obsolete-noisy.md",
      verdict: "noisy",
      nowMs: baseMs - 1 * 86_400_000,
      dataDir: ctx.dataDir,
    });

    // 同轮重复点 2 次 noisy 仅计 1 次，且软删轮次的 noisy 不计入 E2
    appendActiveAssistantTurn(ctx, "s-fb", "fb-dup-turn");
    saveRecallFeedback(ctx.db, {
      turnId: "fb-dup-turn",
      cardPath: "lessons/healthy-adopted.md",
      verdict: "noisy",
      nowMs: baseMs - 1 * 86_400_000,
      dataDir: ctx.dataDir,
    });
    saveRecallFeedback(ctx.db, {
      turnId: "fb-dup-turn",
      cardPath: "lessons/healthy-adopted.md",
      verdict: "noisy",
      nowMs: baseMs - 1 * 86_400_000 + 500,
      dataDir: ctx.dataDir,
    });
    const { event: deletedAssistant } = ctx.events.append({
      sessionId: "s-fb",
      turnId: "fb-deleted-turn",
      role: "assistant",
      kind: "chat",
      content: "已删轮",
    });
    ctx.db.query("UPDATE events SET status = 'deleted' WHERE id = ?").run(deletedAssistant.id);
    saveRecallFeedback(ctx.db, {
      turnId: "fb-deleted-turn",
      cardPath: "lessons/healthy-adopted.md",
      verdict: "noisy",
      nowMs: baseMs - 1 * 86_400_000,
      dataDir: ctx.dataDir,
    });

    // verify mistakes snapshot normalized cardPath
    const mistakes = listRecallMistakes(ctx.db, 20);
    expect(mistakes.some((m) => m.cardPath === "lessons/noisy-card.md")).toBe(true);

    // noisy-card 同期也有 3 次推送零采纳 -> 应合并为一条 E2 而不是拆成 E2+E1
    for (let i = 0; i < 3; i++) {
      insertHintTrace(
        `s-noisy-${i}`,
        `t-noisy-${i}`,
        "lessons/noisy-card.md",
        baseMs - (10 - i) * 86_400_000,
      );
    }

    // 2) E1 分支 A：unadopted-zero 跨 3 个会话推送 3 次、主动 read 采纳 0 次
    for (let i = 0; i < 3; i++) {
      insertHintTrace(
        `s-zero-${i}`,
        `t-zero-${i}`,
        "lessons/unadopted-zero.md",
        baseMs - (8 - i) * 86_400_000,
      );
    }

    // 3) E1 分支 B：repeated-backoff 在 s-rep-0 采纳过 1 次，但在 s-rep-1 和 s-rep-2 均触发未读退避（共 2 次退避）
    const adoptTs = baseMs - 12 * 86_400_000;
    insertHintTrace("s-rep-0", "t-rep-adopt", "lessons/repeated-backoff.md", adoptTs);
    ctx.clock.setTime(adoptTs + 500);
    appendReadToolResult(ctx, {
      sessionId: "s-rep-0",
      turnId: "t-rep-adopt",
      argPath: "lessons/repeated-backoff.md",
      ok: true,
    });
    const boDay1 = Date.parse("2026-12-20T20:00:00+08:00");
    insertHintTrace("s-rep-1", "t-rep-1a", "lessons/repeated-backoff.md", boDay1);
    insertHintTrace("s-rep-1", "t-rep-1b", "lessons/repeated-backoff.md", boDay1 + 2 * 60_000);
    const boDay2 = Date.parse("2026-12-22T20:00:00+08:00");
    insertHintTrace("s-rep-2", "t-rep-2a", "lessons/repeated-backoff.md", boDay2);
    insertHintTrace("s-rep-2", "t-rep-2b", "lessons/repeated-backoff.md", boDay2 + 2 * 60_000);

    // 4) 健康卡：推送 3 次但采纳 1 次、退避 0 次 -> 不应报警
    for (let i = 0; i < 3; i++) {
      const ts = baseMs - (6 - i) * 86_400_000;
      insertHintTrace(`s-ok-${i}`, `t-ok-${i}`, "lessons/healthy-adopted.md", ts);
      if (i === 1) {
        ctx.clock.setTime(ts + 500);
        appendReadToolResult(ctx, {
          sessionId: `s-ok-${i}`,
          turnId: `t-ok-${i}`,
          argPath: "lessons/healthy-adopted.md",
          ok: true,
        });
      }
    }

    ctx.clock.setTime(baseMs);
    const behaviorFindings = scanLessonBehaviorFindings({
      db: ctx.db,
      dataDir: ctx.dataDir,
      memoryIndex: ctx.index,
      nowMs: baseMs,
      timeZone: ctx.clock.timeZone,
    });

    expect(behaviorFindings.map((f) => `${f.kind}:${f.targetPath}`)).toEqual([
      "noisy_lesson_feedback:lessons/noisy-card.md",
      "unadopted_lesson_hint:lessons/repeated-backoff.md",
      "unadopted_lesson_hint:lessons/unadopted-zero.md",
    ]);
    // E2 合并了同期推送统计
    expect(behaviorFindings[0]!.detail).toContain("noisy 2 次");
    expect(behaviorFindings[0]!.detail).toContain("推送 3 次");
    // repeated-backoff 说明退避次数
    expect(behaviorFindings[1]!.detail).toContain("未读退避 2 次");

    // 非反思 bedtime 严格过滤 E1/E2
    const nonReflectBedtime = renderMemoryRadarBlock(behaviorFindings, {
      scope: "bedtime",
      includeOpenBoard: false,
    });
    expect(nonReflectBedtime).toBeNull();

    // 周反思雷达（无 decisionClient 也纯本地输出）中，E2 排在 E1 前、E1 排在 E0 前
    const weeklyRes = await runMemoryRadar({
      db: ctx.db,
      dataDir: ctx.dataDir,
      clock: ctx.clock,
      memoryIndex: ctx.index,
      scope: "weekly",
      newCardPaths: [],
    });
    expect(weeklyRes.executed).toBe(true);
    expect(weeklyRes.renderedBlock).toContain("E2 实聊实锤");
    expect(weeklyRes.renderedBlock).toContain("E1 召回异常");
    expect(weeklyRes.renderedBlock).toContain("lessons/noisy-card.md");
    expect(weeklyRes.renderedBlock).toContain("lessons/unadopted-zero.md");
    expect(weeklyRes.renderedBlock).toContain("lessons/repeated-backoff.md");
    expect(weeklyRes.renderedBlock).toContain("lessons/e0-vague.md");
    expect(weeklyRes.renderedBlock).not.toContain("lessons/healthy-adopted.md");
    expect(weeklyRes.renderedBlock).not.toContain("lessons/obsolete-noisy.md");

    const idxE2 = weeklyRes.renderedBlock!.indexOf("lessons/noisy-card.md");
    const idxE1 = weeklyRes.renderedBlock!.indexOf("lessons/unadopted-zero.md");
    const idxE0 = weeklyRes.renderedBlock!.indexOf("lessons/e0-vague.md");
    expect(idxE2).toBeGreaterThan(-1);
    expect(idxE1).toBeGreaterThan(idxE2);
    expect(idxE0).toBeGreaterThan(idxE1);

    // 当周反思名额极紧（limit=4，其它高优线索 4 条 + E2/E1/E0 各 1 条）时，保底名额优先留给 E2
    const crowded: RadarFinding[] = [
      ...Array.from({ length: 4 }, (_, i) => ({
        kind: "contradiction" as const,
        score: 0.9,
        source: "pair" as const,
        newCardPath: `episodes/2026/12/27/ep-${i}.md`,
        newCardTitle: `新卡${i}`,
        targetPath: `threads/a/t-${i}.md`,
        targetTitle: `旧卡${i}`,
        detail: "contradiction=0.90",
      })),
      behaviorFindings[0]!, // E2
      behaviorFindings[2]!, // E1
      {
        kind: "vague_lesson_trigger",
        score: 0.65,
        source: "lesson_hygiene",
        targetPath: "lessons/e0-vague.md",
        targetTitle: "经验·E0泛化旧卡",
        detail: "vague",
      },
    ];
    const tightBlock = renderMemoryRadarBlock(crowded, { scope: "weekly", maxItems: 4 });
    expect(tightBlock).toContain("lessons/noisy-card.md");
    expect(tightBlock).not.toContain("lessons/e0-vague.md");
  });
});

describe("Spec 14 Slice 2 · DirectEngine 端到端闭环（<lesson_hints> -> 主动 read 固化 -> 跨轮免折叠 & 免重提）", () => {
  test("Turn 1 注入 <lesson_hints> 并主动 read 固化；Turn 2 排除该卡且保留已读正文不折叠", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T20:00:00+08:00") });
    const lessonBody = `先顺着当下镜头聊，绝不提前剧透后面反转。${"细则补充：等对方先说完感受再接话。".repeat(32)}`;
    expect(lessonBody.length).toBeGreaterThan(550);
    expect(lessonBody.length).toBeLessThan(LESSON_READ_FOLD_EXEMPT_MAX_CHARS);

    await ctx.tools.write(
      "lessons/cowatch-pacing.md",
      `---\ntitle: 经验·共看电影不剧透\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 一起看电影暂停或感叹画面时\n---\n${lessonBody}\n`,
    );

    const cfg = ctx.config;
    cfg.recall = mergeRecallConfig(cfg.recall, {
      gate: { enabled: false, threshold: 0.5 },
      catalogScanMaxCards: 0,
      lessons: { deliveryMode: "hint_only", directPinThreshold: 0.65, unreadBackoffMin: 30 },
    });
    cfg.toolResultFolding = {
      enabled: true,
      fallbackCharThreshold: 500,
      alwaysFoldMinChars: 300,
      preserveBookNotesMaxChars: 800,
    };
    await saveConfig(ctx.dataDir, cfg);

    const dataDir = ctx.dataDir;
    const registry = new ToolRegistry();
    registerCoreTier1Tools(registry, {
      memoryTools: ctx.tools,
      events: ctx.events,
      clock: ctx.clock,
      getConfig: () => cfg,
      saveConfig: (next) => saveConfig(dataDir, next),
    });
    const model = new MockChatModel();
    const engine = new DirectEngine({
      dataDir,
      promptsDir: PROMPTS_DIR,
      events: ctx.events,
      memoryIndex: ctx.index,
      registry,
      clock: ctx.clock,
      chatModel: model,
      db: ctx.db,
      getConfig: () => cfg,
    });

    // Turn 1 Step 1: 看到 <lesson_hints>，主动调用 read("lessons/cowatch-pacing.md")
    model.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-read-lesson",
        name: "read",
        args: { path: "lessons/cowatch-pacing.md" },
      },
    ]);
    // Turn 1 Step 2: 读完后自然回复
    model.queueStream(() => [
      { type: "text_delta", delta: "这个镜头确实绝，刚才那个眼神停顿太有味道了。" },
    ]);
    // Turn 2: 直接回复
    model.queueStream(() => [{ type: "text_delta", delta: "嗯嗯，接着往下看！" }]);

    const r1 = await engine.runTurn({
      mode: "chat",
      userText: "一起看电影暂停一下，这帧画面太震撼了",
    });
    expect(r1.recallCount).toBe(1);

    // 校验 Turn 1 首步请求收到 <lesson_hints> 而非完整正文
    const turn1UserMsg = model.requests[0]!.messages[model.requests[0]!.messages.length - 1]!;
    expect(turn1UserMsg.content).toContain("<lesson_hints");
    expect(turn1UserMsg.content).toContain("lessons/cowatch-pacing.md");
    expect(turn1UserMsg.content).not.toContain("细则补充：等对方先说完感受再接话。");

    // 校验 Turn 1 的 recall_traces 记为 lesson_hint，且主动 read 后 access_count === 1
    const t1Traces = getTurnRecallTraces(ctx.db, r1.turnId, { dataDir: ctx.dataDir });
    expect(t1Traces.length).toBe(1);
    expect(t1Traces[0]!.track).toBe("lesson_hint");
    expect(ctx.index.getRow("lessons/cowatch-pacing.md")?.access_count).toBe(1);

    // Turn 2：同会话再次提到同一话题
    ctx.clock.advance(2 * 60_000);
    const r2 = await engine.runTurn({
      mode: "chat",
      userText: "一起看电影暂停感叹画面，这幕也太好看了",
    });
    expect(r2.recallCount).toBe(0);

    const turn2Call = model.requests[2]!;
    const turn2LastUser = turn2Call.messages[turn2Call.messages.length - 1]!;
    // 已读经验卡不再重复注入 <lesson_hints>
    expect(turn2LastUser.content).not.toContain("<lesson_hints");

    // 跨轮历史（Segment 2）中，Turn 1 的 read(lessons/cowatch-pacing.md) 短卡（<=1500字）完整保留未折叠
    const readHistoryMsg = turn2Call.messages.find(
      (m) => m.role === "toolResult" && m.toolName === "read",
    );
    expect(readHistoryMsg).toBeDefined();
    expect(readHistoryMsg!.content).toContain("细则补充：等对方先说完感受再接话。");
    expect(readHistoryMsg!.content).not.toContain("[已折叠历史工具返回");
  });

  test("Review 回归：晚读不抹平退避、修订前旧推送不计入 E1、真实 edit 触发重提、脱敏/转义、二跳分流及音乐暂停残余不翻转退避键", async () => {
    const baseMs = Date.parse("2026-12-27T20:00:00+08:00");
    ctx = await createTestContext({ initialTimeMs: baseMs });

    // 1) 晚读不抹平更早未读退避 + 修订前旧推送不计入新版 E1
    await ctx.tools.write(
      "lessons/late-read.md",
      `---\ntitle: 经验·晚读不洗白\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 讨论周末计划时\n---\n先问偏好再给选项。\n`,
    );
    await ctx.tools.write(
      "lessons/revised-old-trace.md",
      `---\ntitle: 经验·改写后旧轨迹清零\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-26\nwhen_to_recall: 讨论旅行清单时\n---\n精简新版。\n`,
    );
    ctx.db
      .query("UPDATE card_index SET updated_at = ? WHERE path = ?")
      .run(baseMs - 2 * 86_400_000, "lessons/revised-old-trace.md");

    const addHint = (sid: string, tid: string, p: string, ts: number) => {
      ctx!.db
        .query(
          `INSERT INTO recall_traces (
            turn_id, session_id, query, activity_hint, card_path,
            track, sem_score, kw_score, rerank_score, final_score, excerpt, created_at
          ) VALUES (?, ?, 'q', NULL, ?, 'lesson_hint', 0.8, 0, 0.8, 0.8, 'hint', ?)`,
        )
        .run(tid, sid, p, ts);
      ctx!.clock.setTime(ts + 100);
      appendActiveAssistantTurn(ctx!, sid, tid);
    };

    // s-late-1: 20:00 未读 + 20:02 未读（触发 1 次退避）+ 20:40 未读 + 20:42 跨轮读一次（仅消费 20:40）
    const d1 = Date.parse("2026-12-20T20:00:00+08:00");
    addHint("s-late-1", "tl-1", "lessons/late-read.md", d1);
    addHint("s-late-1", "tl-2", "lessons/late-read.md", d1 + 2 * 60_000);
    addHint("s-late-1", "tl-3", "lessons/late-read.md", d1 + 40 * 60_000);
    ctx.clock.setTime(d1 + 42 * 60_000);
    appendReadToolResult(ctx, {
      sessionId: "s-late-1",
      turnId: "tl-4",
      argPath: "lessons/late-read.md",
      ok: true,
    });
    // s-late-2: 再次 2 次未读触发第 2 次退避 -> 合计 backoffTriggers = 2，应报 E1
    const d2 = Date.parse("2026-12-22T20:00:00+08:00");
    addHint("s-late-2", "tl-5", "lessons/late-read.md", d2);
    addHint("s-late-2", "tl-6", "lessons/late-read.md", d2 + 2 * 60_000);

    // revised-old-trace 在修订前（5 天前）被推送 3 次零采纳 -> 不应计入新版 E1
    for (let i = 0; i < 3; i++) {
      addHint(
        `s-rev-${i}`,
        `tr-${i}`,
        "lessons/revised-old-trace.md",
        baseMs - (5 + i) * 86_400_000,
      );
    }

    ctx.clock.setTime(baseMs);
    const revFindings = scanLessonBehaviorFindings({
      db: ctx.db,
      dataDir: ctx.dataDir,
      memoryIndex: ctx.index,
      nowMs: baseMs,
      timeZone: ctx.clock.timeZone,
    });
    expect(revFindings.map((f) => `${f.kind}:${f.targetPath}`)).toEqual([
      "unadopted_lesson_hint:lessons/late-read.md",
    ]);
    expect(revFindings[0]!.detail).toContain("采纳 1 次");
    expect(revFindings[0]!.detail).toContain("未读退避 2 次");

    // 2) <lesson_hints> 二次脱敏（模拟手工导入含密钥旧卡）、标题限长与路径 XML 转义（< / > -> &lt; / &gt;）
    const secretCardRel = "lessons/secret<tag>.md";
    const secretCardAbs = path.join(ctx.dataDir, "memory", secretCardRel);
    fsSync.mkdirSync(path.dirname(secretCardAbs), { recursive: true });
    fsSync.writeFileSync(
      secretCardAbs,
      `---\ntitle: ${"超长经验标题".repeat(16)} sk-1234567890abcdefghijklmnop\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 提到小橘猫和猫薄荷时避免泄密 sk-abcdefghijklmnop12345678\n---\n规则正文：不要把令牌说出去。\n`,
      "utf8",
    );
    await ctx.index.reindexFile(secretCardRel);

    const ruleCfg = { gate: { enabled: false, threshold: 0.5 }, catalogScanMaxCards: 0 };
    const entRes = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-ent",
      turnId: "t-ent-1",
      query: "提到小橘猫和猫薄荷时避免泄密",
      recallConfig: ruleCfg,
    });
    expect(entRes.renderedBlock).toBeTruthy();
    expect(entRes.renderedBlock!).not.toContain("<recalled_memories");
    expect(entRes.renderedBlock!).toContain("<lesson_hints");
    expect(entRes.renderedBlock!).toContain("lessons/secret&lt;tag&gt;.md");
    expect(entRes.renderedBlock!).not.toContain("sk-1234567890abcdefghijklmnop");
    expect(entRes.renderedBlock!).not.toContain("sk-abcdefghijklmnop12345678");
    expect(entRes.renderedBlock!).not.toContain("规则正文：不要把令牌说出去。");
    expect(entRes.lessonHints?.[0]?.title.length).toBeLessThanOrEqual(61);

    // 3) linked_hop 扩展出 lessons/ 自动分流至 <lesson_hints>
    await ctx.tools.write(
      "episodes/2026/12/26/ep-anchor.md",
      `---\ntitle: 昨晚看悬疑片\nkind: episode\ncreated: 2026-12-26\n---\n昨晚聊起片中反转时顺便想起 [[经验·晚读不洗白]]。\n`,
    );
    await ctx.tools.write(
      "lessons/hop-target.md",
      `---\ntitle: 经验·二跳防剧透\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 电影反转还没揭晓时\n---\n二跳正文：千万别提前说凶手。\n`,
    );
    await ctx.tools.edit(
      "episodes/2026/12/26/ep-anchor.md",
      "[[经验·晚读不洗白]]",
      "[[经验·二跳防剧透]]",
    );
    const hopDecision: DecisionClient = {
      async decide(req: DecisionRequest): Promise<DecisionResponse> {
        const answers: Record<string, { noul: number }> = {};
        for (const k of Object.keys(req.questions)) {
          if (k === "needs_memory") answers[k] = { noul: 0.9 };
          else if (k === "evidence_sufficient") answers[k] = { noul: 0.2 };
          else if (k.startsWith("c")) {
            // 仅让锚点 episode 过首跳，确保 lesson 经 1 跳双链带出
            const idx = Number(k.slice(1));
            const isAnchor = req.input.includes(`[c${idx}] 昨晚看悬疑片`) || req.input.includes(`[c${idx}] episodes/2026/12/26/ep-anchor.md`);
            answers[k] = { noul: isAnchor ? 0.95 : 0.1 };
          } else {
            answers[k] = { noul: 0.9 };
          }
        }
        return { answers, backend: "mock-hop" };
      },
    };
    const hopRes = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-hop",
      turnId: "t-hop-1",
      query: "昨晚悬疑片反转真刺激",
      decisionClient: hopDecision,
      promptsDir: PROMPTS_DIR,
      recallConfig: {
        multiHop: { enabled: true, maxNeighbors: 4, sufficientThreshold: 0.75, neighborThreshold: 0.4, timeoutMs: 2500 },
      },
    });
    expect(hopRes.lessonHints?.some((h) => h.path === "lessons/hop-target.md")).toBe(true);
    expect(hopRes.renderedBlock?.split("<lesson_hints")[0]).not.toContain("lessons/hop-target.md");
    expect(hopRes.renderedBlock).not.toContain("二跳正文：千万别提前说凶手。");

    // 4) 真实 edit 工具写盘重索引触发 updated_at > seenAt 重提 + tool_call 包装 read + 音乐暂停残余不翻转退避键
    const editLessonPath = "lessons/real-edit.md";
    const initialBody = `先听完再说。${"细则说明。".repeat(120)}`; // > 500 && <= 1500
    await ctx.tools.write(
      editLessonPath,
      `---\ntitle: 经验·真实编辑重提\nstatus: active\ncreated: 2026-12-27\nupdated: 2026-12-27\nwhen_to_recall: 排查线上故障报错时\n---\n${initialBody}\n`,
    );
    // 在首次落盘后再对齐虚拟时钟，确保 Turn 1 seenAt >= 初始文件 mtimeMs（防 1–2ms 磁盘 I/O 抖动导致同轮假重提）
    ctx.clock.setTime(Date.now());
    const dataDir = ctx.dataDir;
    const cfg = ctx.config;
    cfg.recall = mergeRecallConfig(cfg.recall, ruleCfg);
    cfg.toolResultFolding = {
      enabled: true,
      fallbackCharThreshold: 500,
      alwaysFoldMinChars: 300,
      preserveBookNotesMaxChars: 800,
    };
    await saveConfig(dataDir, cfg);
    const registry = new ToolRegistry();
    registerCoreTier1Tools(registry, {
      memoryTools: ctx.tools,
      events: ctx.events,
      clock: ctx.clock,
      getConfig: () => cfg,
      saveConfig: (next) => saveConfig(dataDir, next),
    });
    const model = new MockChatModel();
    let musicPausedResidual = true;
    const engine = new DirectEngine({
      dataDir,
      promptsDir: PROMPTS_DIR,
      events: ctx.events,
      memoryIndex: ctx.index,
      registry,
      clock: ctx.clock,
      chatModel: model,
      db: ctx.db,
      getConfig: () => cfg,
      musicProvider: {
        getContextLine: () => (musicPausedResidual ? "唱片角刚暂停：某歌手《某曲》" : null),
        isSituationListeningActive: () => false,
      },
    });

    // Turn 1: 主动调用常驻 read（tool_call 间接调用 Tier 1 已被 core_tools 拦截，其解包兼容性由上方单测覆盖）
    model.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-real-read",
        name: "read",
        args: { path: editLessonPath },
      },
    ]);
    model.queueStream(() => [{ type: "text_delta", delta: "好，我先陪你看日志。" }]);
    // Turn 2: 已读免重提，且历史 toolResult 免折叠
    model.queueStream(() => [{ type: "text_delta", delta: "继续查。" }]);
    // Turn 3: 真实 edit 后重提
    model.queueStream(() => [{ type: "text_delta", delta: "收到新版经验。" }]);

    // Turn 1 seenAt 是 Date.now()，Turn 2 advance 了 2 分钟；给 edit 后卡片的 updated_at 需要大于 seenAt（真实 mtimeMs 确实大于 Turn 1 seenAt）
    // 上方 advance(2*60_000) 仅影响 Turn 2，不影响 Turn 1 已落盘的 seenAt。
    const rEdit1 = await engine.runTurn({ mode: "chat", userText: "排查线上故障报错怎么办" });
    const editTurnSession = ctx.db
      .query("SELECT session_id FROM events WHERE turn_id = ? LIMIT 1")
      .get(rEdit1.turnId) as { session_id: string } | null;
    const seenAtTurn1 = collectSessionSeenLessons(
      ctx.db,
      editTurnSession?.session_id ?? "",
      ctx.dataDir,
    ).get(editLessonPath);
    expect(seenAtTurn1).toBeDefined();
    ctx.clock.advance(2 * 60_000);
    await engine.runTurn({ mode: "chat", userText: "还是排查线上故障报错" });
    const reqTurn2 = model.requests[2]!;
    expect(reqTurn2.messages[reqTurn2.messages.length - 1]!.content).not.toContain(editLessonPath);
    const wrappedReadHist = reqTurn2.messages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "tc-real-read",
    );
    expect(wrappedReadHist?.content).toContain("细则说明。");
    expect(wrappedReadHist?.content).not.toContain("[已折叠历史工具返回");

    // 真实等待 >=20ms 并用 tools.edit 写盘，确保文件 mtimeMs 严格大于 Turn 1 seenAt（将时钟设为 edit 后 1s 以保证 Turn 3 正常）
    await Bun.sleep(20);
    const editRes = await ctx.tools.edit(editLessonPath, "先听完再说。", "先复述关键现象再问需求。");
    expect(editRes.ok).toBe(true);
    expect(ctx.index.getRow(editLessonPath)!.updated_at).toBeGreaterThan(seenAtTurn1!);
    ctx.clock.setTime(Date.now() + 1000);
    await engine.runTurn({ mode: "chat", userText: "再看一次线上故障报错" });
    const reqTurn3 = model.requests[3]!;
    expect(reqTurn3.messages[reqTurn3.messages.length - 1]!.content).toContain("<lesson_hints");
    expect(reqTurn3.messages[reqTurn3.messages.length - 1]!.content).toContain(editLessonPath);

    // 验证暂停残余 5m 消失不改变未读退避（另起一张新卡，锚定到次日 20:00 防止真实墙钟临近 23:00 整点跨时段）
    await ctx.tools.write(
      "lessons/pause-backoff.md",
      `---\ntitle: 经验·暂停残余稳定\nstatus: active\ncreated: 2026-12-27\nupdated: 2026-12-27\nwhen_to_recall: 聊咖啡豆研磨度时\n---\n手冲偏细。\n`,
    );
    ctx.clock.setTime(Math.max(Date.now() + 60_000, Date.parse("2026-12-28T20:00:00+08:00")));
    const pauseDayClock = new Date(ctx.clock.now());
    // 若真实墙钟恰巧晚于 2026-12-28 20:00，再顺移到下一个 20:00 保证 3 分钟内绝不跨时段边界
    if (pauseDayClock.getHours() === 22 || pauseDayClock.getHours() === 4 || pauseDayClock.getHours() === 11 || pauseDayClock.getHours() === 17) {
      ctx.clock.advance(2 * 3_600_000);
    }
    model.queueStream(() => [{ type: "text_delta", delta: "a" }]);
    model.queueStream(() => [{ type: "text_delta", delta: "b" }]);
    model.queueStream(() => [{ type: "text_delta", delta: "c" }]);
    await engine.runTurn({ mode: "chat", userText: "聊咖啡豆研磨度" });
    ctx.clock.advance(60_000);
    await engine.runTurn({ mode: "chat", userText: "再聊咖啡豆研磨度" });
    musicPausedResidual = false;
    ctx.clock.advance(60_000);
    await engine.runTurn({ mode: "chat", userText: "第三次聊咖啡豆研磨度" });
    const lastReq = model.requests[model.requests.length - 1]!;
    expect(lastReq.messages[lastReq.messages.length - 1]!.content).not.toContain(
      "lessons/pause-backoff.md",
    );
  });
});
