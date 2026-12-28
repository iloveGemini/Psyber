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
import { readPrompt } from "../src/core/prompts.ts";
import {
  DirectEngine,
  renderPinnedLessonsBlock,
  stripTurnEnvelopeForRecall,
} from "../src/engine/direct.ts";
import {
  collectSessionSeenLessons,
  computeLessonSituationKey,
  computeLessonUnreadBackoffSet,
  normalizeSituationActivities,
} from "../src/memory/lesson_lifecycle.ts";
import {
  LESSON_MOOD_VALUES,
  LESSON_SITUATION_VALUES,
  buildLessonSituationTriggers,
  extractAutoLessonTriggers,
  matchLessonSituationTriggers,
  parseStoredSituationTriggers,
  type RecallSituationContext,
} from "../src/memory/lesson_slots.ts";
import {
  LESSON_SLOT_SYNTHETIC_FIXTURES,
  evaluateLessonSlotGate,
  formatLessonSlotEvalReport,
} from "../src/memory/lesson_slots_eval.ts";
import {
  getTurnRecallLog,
  getTurnRecallTraces,
  parseRecallGatePrompt,
  recallMemories,
} from "../src/memory/recall.ts";
import { collectVerbatimCandidates } from "../src/memory/verbatim.ts";
import { PerceptionHub } from "../src/perception/hub.ts";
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

describe("Spec 14 Slice 3 · recall-gate.md 单一真相源与 DB v19 触发器索引", () => {
  test("recall-gate.md (v6) 同步包含全部 mood/situation 枚举双边判据与 lesson_relevance", async () => {
    const rawText = fsSync.readFileSync(path.join(PROMPTS_DIR, "recall-gate.md"), "utf8");
    expect(rawText).toContain("version: 6");
    const loaded = await readPrompt(PROMPTS_DIR, "recall-gate.md");
    expect(loaded.body).toContain("<lesson_situation>");
    expect(loaded.body).toContain("# lesson_relevance");

    const parsed = parseRecallGatePrompt(loaded.body);
    expect(parsed.needsMemory.criteria?.false_description).toContain("<lesson_situation>");
    expect(parsed.lessonRelevance.criteria?.true_description).toBeTruthy();
    expect(parsed.lessonRelevance.criteria?.false_description).toBeTruthy();

    for (const mood of LESSON_MOOD_VALUES) {
      expect(loaded.body).toContain(`# mood_${mood}`);
      expect(parsed.moods[mood].instructions).toBeTruthy();
      expect(parsed.moods[mood].criteria?.true_description).toBeTruthy();
      expect(parsed.moods[mood].criteria?.false_description).toBeTruthy();
    }
    for (const sit of LESSON_SITUATION_VALUES) {
      expect(loaded.body).toContain(`# situation_${sit}`);
      expect(parsed.situations[sit].instructions).toBeTruthy();
      expect(parsed.situations[sit].criteria?.true_description).toBeTruthy();
      expect(parsed.situations[sit].criteria?.false_description).toBeTruthy();
    }
  });

  test("DB 迁移 v19、card_index.situation_triggers 写入与旧库升级回填", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T23:30:00+08:00") });

    // 验证迁移版本 v19 与新增列已就位
    const v19Row = ctx.db.query("SELECT version FROM _migrations WHERE version = 19").get() as {
      version: number;
    } | null;
    expect(v19Row?.version).toBe(19);
    const cardCols = (
      ctx.db.query("SELECT name FROM pragma_table_info('card_index')").all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(cardCols).toContain("situation_triggers");
    const traceCols = (
      ctx.db.query("SELECT name FROM pragma_table_info('recall_traces')").all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(traceCols).toContain("situation_states");
    const logCols = (
      ctx.db.query("SELECT name FROM pragma_table_info('recall_logs')").all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(logCols).toContain("situation_states_json");

    await ctx.tools.write(
      "lessons/late-cowatch.md",
      `---\ntitle: 经验·深夜一起看电影别剧透\nstatus: active\ncreated: 2026-12-27\nupdated: 2026-12-27\nwhen_to_recall: 深夜一起看电影暂停或对方感叹画面时\nwhen_activity: [cinema]\nwhen_time: [late_night, evening]\n---\n先顺着镜头反应聊，不提前剧透后面反转。\n`,
    );
    await ctx.tools.write(
      "episodes/2026/12/27/ep-plain.md",
      `---\ntitle: 普通日记\ncreated: 2026-12-27\n---\n今天去散步了。\n`,
    );

    const lessonRow = ctx.index.getRow("lessons/late-cowatch.md");
    const epRow = ctx.index.getRow("episodes/2026/12/27/ep-plain.md");
    expect(epRow?.situation_triggers ?? null).toBeNull();
    const parsedTriggers = parseStoredSituationTriggers(lessonRow?.situation_triggers);
    expect(parsedTriggers?.manual?.activities).toEqual(["cowatch"]); // cinema 别名归一化为 cowatch
    expect(parsedTriggers?.manual?.times).toEqual(["late_night", "evening"]);
    expect(parsedTriggers?.auto?.activities).toContain("cowatch");
    expect(parsedTriggers?.auto?.times).toContain("late_night");

    // 模拟从 v18 升级到 v19：清空 situation_triggers 与游标后执行 reindexAll 应一次性补算
    ctx.db.query("UPDATE card_index SET situation_triggers = NULL WHERE path = ?").run("lessons/late-cowatch.md");
    ctx.db.query("DELETE FROM task_cursors WHERE task_key = 'index:lesson_situation_triggers_v19'").run();
    await ctx.index.reindexAll();
    const afterBackfill = parseStoredSituationTriggers(
      ctx.index.getRow("lessons/late-cowatch.md")?.situation_triggers,
    );
    expect(afterBackfill?.manual?.activities).toEqual(["cowatch"]);
    expect(afterBackfill?.manual?.times).toEqual(["late_night", "evening"]);
  });

  test("严格手写槽位（同字段 OR / 跨字段 AND）与 0-token 自动标签（仅宽松拉入、绝不跨字段 AND 拦截）", () => {
    const manualCard = buildLessonSituationTriggers(
      {
        when_activity: ["cowatch"],
        when_time: ["late_night", "evening"],
      },
      "深夜一起看电影暂停时",
    );
    const sitCowatchLate: RecallSituationContext = {
      timeSlot: "late_night",
      dayType: "offday",
      timeLabel: "周六 01:20（深夜 · 休息日）",
      activities: ["cinema"],
    };
    const sitCowatchMorning: RecallSituationContext = {
      timeSlot: "morning",
      dayType: "offday",
      timeLabel: "周六 09:30（上午 · 休息日）",
      activities: ["cowatch"],
    };
    const sitListeningLate: RecallSituationContext = {
      timeSlot: "late_night",
      dayType: "offday",
      timeLabel: "周六 01:20（深夜 · 休息日）",
      activities: ["listening"],
    };

    const m1 = matchLessonSituationTriggers(manualCard, sitCowatchLate, {
      explicitActivities: ["cinema"],
    });
    expect(m1.manualMatched).toBe(true);
    expect(m1.manualBlocked).toBe(false);
    expect(m1.explicitActivityMatched).toBe(true);

    // 活动满足但时段不满足 -> 跨字段 AND 阻塞
    const m2 = matchLessonSituationTriggers(manualCard, sitCowatchMorning);
    expect(m2.manualMatched).toBe(false);
    expect(m2.manualBlocked).toBe(true);

    // 时段满足但活动不满足 -> 跨字段 AND 阻塞
    const m3 = matchLessonSituationTriggers(manualCard, sitListeningLate);
    expect(m3.manualMatched).toBe(false);
    expect(m3.manualBlocked).toBe(true);

    // 无手写槽位，仅自动提取：句子同时提到“深夜”和“一起看电影”，上午伴看仍应宽松命中（绝不跨字段 AND 拦死）
    const autoOnly = buildLessonSituationTriggers({}, "深夜一起看电影暂停或吐槽画面时");
    expect(autoOnly?.manual).toBeUndefined();
    expect(autoOnly?.auto?.activities).toContain("cowatch");
    expect(autoOnly?.auto?.times).toContain("late_night");
    expect(autoOnly?.auto?.situations).toContain("venting");

    const a1 = matchLessonSituationTriggers(autoOnly, sitCowatchMorning, {
      explicitActivities: ["cowatch"],
    });
    expect(a1.manualBlocked).toBe(false);
    expect(a1.autoMatched).toBe(true);
    expect(a1.explicitActivityMatched).toBe(true);

    // 自动提取感知/情绪关键词验证
    const autoCodingMood = extractAutoLessonTriggers("在公司加班写代码很焦虑或下雨心情不好时");
    expect(autoCodingMood?.perceptions).toEqual(
      expect.arrayContaining(["desk.coding", "place.work", "weather.rain"]),
    );
    expect(autoCodingMood?.moods).toEqual(expect.arrayContaining(["anxious", "low"]));
  });
});

describe("Spec 14 Slice 3 · <situation> 严格隔离、零额外往返与 hybrid 自动 pin", () => {
  test("needs_memory=false 时严格拦截普通记忆与原话，但同一次 Decision 仍放行命中 <situation> 的经验卡并写入 situation_states", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T21:10:00+08:00") });

    await ctx.tools.write(
      "episodes/2026/12/20/ep-old-work.md",
      `---\ntitle: 上周吐槽甲方改稿\ncreated: 2026-12-20\n---\n上周也遇到一次甲方临时改稿。\n`,
    );
    await ctx.tools.write(
      "lessons/venting-empathy.md",
      `---\ntitle: 经验·吐槽倾诉先共情不抢给方案\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 对方具体吐槽倾诉时\nwhen_situation: [venting]\n---\n先顺着情绪站队共情，克制住不要一上来就列一二三解决方案。\n`,
    );
    await ctx.tools.write(
      "lessons/boundary-hint.md",
      `---\ntitle: 经验·烦躁时少说教\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 对方烦躁窝火吐槽工作破事时\nwhen_mood: [irritated]\n---\n语气温和简短，不要急着复盘对错。\n`,
    );
    await ctx.tools.write(
      "lessons/cowatch-only.md",
      `---\ntitle: 经验·伴看暂停不剧透\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 一起看电影暂停时\nwhen_activity: [cowatch]\n---\n不要剧透后面情节。\n`,
    );

    let decisionCalls = 0;
    let capturedInput = "";
    let capturedQuestionKeys: string[] = [];
    const mockDecision: DecisionClient = {
      async decide(req: DecisionRequest): Promise<DecisionResponse> {
        decisionCalls += 1;
        capturedInput = req.input;
        capturedQuestionKeys = Object.keys(req.questions);
        const answers: Record<string, { noul: number }> = {};
        for (const k of capturedQuestionKeys) {
          if (k === "needs_memory") answers[k] = { noul: 0.08 }; // 普通记忆明确不需要！
          else if (k === "mood_irritated") answers[k] = { noul: 0.88 };
          else if (k === "situation_venting") answers[k] = { noul: 0.91 };
          else if (k.startsWith("mood_") || k.startsWith("situation_")) answers[k] = { noul: 0.05 };
          else if (k.startsWith("c")) answers[k] = { noul: 0.92 }; // 就算普通卡高分也必须被 needs_memory=false 挡住
          else if (k.startsWith("l")) {
            // 区分两张经验卡：venting 高置信(>=0.65)应 pin，irritated 中置信(0.50)应走 hint
            const lineMatch = new RegExp(`\\[${k}\\][^\\n]*`).exec(req.input)?.[0] ?? "";
            answers[k] = { noul: lineMatch.includes("吐槽倾诉") ? 0.86 : 0.52 };
          }
        }
        return { answers, backend: "mock-slice3" };
      },
    };

    const res = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-iso",
      turnId: "t-iso-1",
      query: "今天又被甲方临时改需求气死我了，纯粹想吐个槽",
      situation: {
        timeSlot: "evening",
        dayType: "offday",
        timeLabel: "周日 21:10（晚间 · 休息日）",
        activities: [],
        perceptionTags: ["place.home"],
      },
      decisionClient: mockDecision,
      promptsDir: PROMPTS_DIR,
      recallConfig: {
        lessons: { deliveryMode: "hybrid", directPinThreshold: 0.65, unreadBackoffMin: 30 },
      },
    });

    // 1) 零额外往返：只调用了 1 次 Decision
    expect(decisionCalls).toBe(1);
    expect(capturedInput).toContain("<lesson_situation");
    expect(capturedInput).toContain("<lesson_candidates>");
    // 未在 cowatch 中，硬事实阻塞的 cowatch-only 不应混入 lesson_candidates
    expect(capturedInput).not.toContain("伴看暂停不剧透");
    expect(capturedQuestionKeys).toContain("mood_irritated");
    expect(capturedQuestionKeys).toContain("situation_venting");

    // 2) 严格隔离：普通记忆 0 命中，不含 <recalled_memories>
    expect(res.skipped).toBe(false);
    expect(res.items.filter((i) => i.space !== "lessons")).toEqual([]);
    expect(res.renderedBlock ?? "").not.toContain("<recalled_memories");

    // 3) hybrid 分流：高置信(0.86 >= 0.65) + 手写槽位命中 -> lesson_pin；中置信(0.52) -> <lesson_hints>
    expect(res.lessonPins?.map((p) => p.path)).toEqual(["lessons/venting-empathy.md"]);
    expect(res.lessonPins?.[0]?.body).toContain("克制住不要一上来就列一二三解决方案");
    expect(res.lessonHints?.map((h) => h.path)).toEqual(["lessons/boundary-hint.md"]);
    expect(res.renderedBlock).toContain("<lesson_hints");
    expect(res.renderedBlock).toContain("lessons/boundary-hint.md");
    expect(res.renderedBlock).not.toContain("lessons/venting-empathy.md");

    // 4) access_count：lesson_pin 累加 1，lesson_hint 不提前累加
    expect(ctx.index.getRow("lessons/venting-empathy.md")?.access_count).toBe(1);
    expect(ctx.index.getRow("lessons/boundary-hint.md")?.access_count).toBe(0);

    // 5) 留痕：detectedSituationStates 写入 recall_traces 与 recall_logs
    expect(res.detectedSituationStates).toEqual({
      mood: ["irritated"],
      situation: ["venting"],
    });
    const traces = getTurnRecallTraces(ctx.db, "t-iso-1", { dataDir: ctx.dataDir });
    const pinTrace = traces.find((t) => t.cardPath === "lessons/venting-empathy.md");
    expect(pinTrace?.track).toBe("lesson_pin");
    expect(pinTrace?.situationStates).toEqual({ mood: ["irritated"], situation: ["venting"] });
    const log = getTurnRecallLog(ctx.db, "t-iso-1");
    expect(log?.situationStates).toEqual({ mood: ["irritated"], situation: ["venting"] });

    // 6) 若 enabledLessonSituations 排除 venting，则不再通过手写槽位匹配或 pin
    const gatedOut = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-iso-disabled",
      turnId: "t-iso-2",
      query: "今天又被甲方临时改需求气死我了",
      enabledLessonSituations: new Set(["conflict"]), // 禁用 venting
      decisionClient: mockDecision,
      promptsDir: PROMPTS_DIR,
      recallConfig: {
        lessons: { deliveryMode: "hybrid", directPinThreshold: 0.65, unreadBackoffMin: 30 },
      },
    });
    expect(gatedOut.lessonPins).toBeUndefined();
  });

  test("hybrid 每轮最多静默固化 2 张（超出进 <lesson_hints>），且 hint_only 模式下绝不自动 pin", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T23:45:00+08:00") });
    for (let i = 1; i <= 3; i++) {
      await ctx.tools.write(
        `lessons/late-rule-${i}.md`,
        `---\ntitle: 经验·深夜规则${i}\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 深夜聊天时规则${i}\nwhen_time: [late_night]\n---\n深夜规则正文${i}：语气温柔简短。\n`,
      );
    }

    const highDecision: DecisionClient = {
      async decide(req: DecisionRequest): Promise<DecisionResponse> {
        const answers: Record<string, { noul: number }> = { needs_memory: { noul: 0.1 } };
        for (const k of Object.keys(req.questions)) {
          if (k.startsWith("l")) answers[k] = { noul: 0.9 };
        }
        return { answers, backend: "mock-high" };
      },
    };

    const hybridRes = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-cap",
      turnId: "t-cap-1",
      query: "还没睡呢，随便聊聊",
      decisionClient: highDecision,
      promptsDir: PROMPTS_DIR,
      recallConfig: {
        lessons: { deliveryMode: "hybrid", directPinThreshold: 0.65, unreadBackoffMin: 30 },
      },
    });
    expect(hybridRes.lessonPins?.length).toBe(2);
    expect(hybridRes.lessonHints?.length).toBe(1);
    const capLog = getTurnRecallLog(ctx.db, "t-cap-1");
    expect(capLog?.topCandidates.filter((c) => c.track === "lesson_pin").length).toBe(2);
    expect(capLog?.topCandidates.filter((c) => c.track === "lesson_hint").length).toBe(1);

    const hintOnlyRes = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-hint-only",
      turnId: "t-cap-2",
      query: "还没睡呢，随便聊聊",
      decisionClient: highDecision,
      promptsDir: PROMPTS_DIR,
      recallConfig: {
        lessons: { deliveryMode: "hint_only", directPinThreshold: 0.65, unreadBackoffMin: 30 },
      },
    });
    expect(hintOnlyRes.lessonPins).toBeUndefined();
    expect(hintOnlyRes.lessonHints?.length).toBe(3);
  });
});

describe("Spec 14 Slice 3 · DirectEngine Segment 2 内部 lesson_pin 合并渲染、字节稳态与 NG-4 严格隐藏", () => {
  test("Turn 1 静默固化进 user 前缀；Turn 2 Segment 2 字节级一致复现、角色严格交替、不重复 pin 且 UI/原话检索零泄露", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T21:30:00+08:00") });
    await ctx.tools.write(
      "lessons/venting-empathy.md",
      `---\ntitle: 经验·吐槽先共情\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 对方吐槽倾诉工作或生活糟心事时\nwhen_situation: [venting]\n---\n先顺着对方的情绪站队共情，绝对不要一上来就列解决方案清单。\n`,
    );

    const cfg = ctx.config;
    cfg.recall = mergeRecallConfig(cfg.recall, {
      lessons: { deliveryMode: "hybrid", directPinThreshold: 0.65, unreadBackoffMin: 30 },
    });
    await saveConfig(ctx.dataDir, cfg);

    const mockDecision: DecisionClient = {
      async decide(req: DecisionRequest): Promise<DecisionResponse> {
        const answers: Record<string, { noul: number }> = { needs_memory: { noul: 0.05 } };
        for (const k of Object.keys(req.questions)) {
          if (k === "situation_venting") answers[k] = { noul: 0.94 };
          else if (k.startsWith("l")) answers[k] = { noul: 0.9 };
          else if (k.startsWith("mood_") || k.startsWith("situation_")) answers[k] = { noul: 0.05 };
        }
        return { answers, backend: "mock-vent" };
      },
    };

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
      decisionClient: mockDecision,
      getConfig: () => cfg,
    });

    model.queueStream(() => [{ type: "text_delta", delta: "这也太离谱了吧，换谁都要气炸！" }]);
    model.queueStream(() => [{ type: "text_delta", delta: "先别想那些糟心事了，喝口热茶缓一缓。" }]);

    // Turn 1：按线上路径先落盘用户消息再 runTurn，触发 hybrid lesson_pin
    const u1Text = "今天甲方又临时推翻方案，我只想好好吐槽一下";
    const { event: u1Ev } = ctx.events.append({
      sessionId: engine.getActiveSessionId(),
      role: "user",
      kind: "chat",
      content: u1Text,
    });
    const r1 = await engine.runTurn({
      mode: "chat",
      userEventId: u1Ev.id,
      userText: u1Text,
    });
    expect(r1.recallCount).toBe(1);

    const turn1Messages = model.requests[0]!.messages;
    const turn1UserText = String(turn1Messages[turn1Messages.length - 1]!.content);
    const turn1PrefixBeforeRuntime = turn1UserText.split("\n\n<runtime_context>")[0]!;
    expect(turn1PrefixBeforeRuntime).toContain('<pinned_lesson path="lessons/venting-empathy.md"');
    expect(turn1PrefixBeforeRuntime).toContain("绝对不要一上来就列解决方案清单");
    expect(turn1UserText).not.toContain("<lesson_hints");
    expect(turn1UserText).not.toContain("<recalled_memories");

    // 校验 events 已写入内部 lesson_pin，但在聊天列表、HTTP /history、event_fts 与 verbatim 中严格隐藏
    const pinRow = ctx.db
      .query("SELECT role, kind, status, metadata FROM events WHERE kind = 'lesson_pin'")
      .get() as { role: string; kind: string; status: string; metadata: string | null } | null;
    expect(pinRow?.role).toBe("system");
    expect(pinRow?.status).toBe("active");

    const hist = ctx.events.listHistory({ limit: 20 });
    expect(hist.items.some((e) => e.kind === "lesson_pin")).toBe(false);

    const ftsHit = ctx.db
      .query("SELECT rowid FROM event_fts WHERE event_fts MATCH '解决方案'")
      .all();
    expect(ftsHit.length).toBe(0);

    const verbatimHits = collectVerbatimCandidates({
      db: ctx.db,
      sessionId: "other-session",
      nowMs: ctx.clock.now(),
      timeZone: ctx.clock.timeZone,
      searchQuery: "站队共情",
      rawQuery: "站队共情",
      recentTurns: [],
      aliasStopTokens: new Set(),
      pastCallbackCue: true,
      timeFilter: null,
      recentRecalledPaths: new Set(),
      config: DEFAULT_RECALL_CONFIG.verbatim!,
    });
    expect(verbatimHits.length).toBe(0);

    const app = createApp({
      version: "0.1.0",
      dataDir,
      getConfig: () => cfg,
      events: ctx.events,
      getActiveSessionId: () => engine.getActiveSessionId(),
      db: ctx.db,
      clock: ctx.clock,
    });
    const historyRes = await app.request("/api/v1/chat/history?limit=20", {
      headers: { Authorization: `Bearer ${ctx.authToken}` },
    });
    expect(historyRes.status).toBe(200);
    const historyJson = (await historyRes.json()) as { items: Array<{ kind: string }> };
    expect(historyJson.items.some((i) => i.kind === "lesson_pin")).toBe(false);

    // Turn 2：验证 Segment 2 字节一致复现、严格角色交替（无独立 system/连续 user）、不重复 pin
    ctx.clock.advance(2 * 60_000);
    const u2Text = "越想越无语，真是倒霉透了";
    const { event: u2Ev } = ctx.events.append({
      sessionId: engine.getActiveSessionId(),
      role: "user",
      kind: "chat",
      content: u2Text,
    });
    const r2 = await engine.runTurn({
      mode: "chat",
      userEventId: u2Ev.id,
      userText: u2Text,
    });
    expect(r2.recallCount).toBe(0);

    const turn2Messages = model.requests[1]!.messages;
    expect(turn2Messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    // Turn 1 在 Segment 2 的渲染与 Turn 1 首轮前缀严格字节一致（保 Prompt Cache Breakpoint #2）
    expect(turn2Messages[0]!.content).toBe(turn1PrefixBeforeRuntime);
    expect(String(turn2Messages[2]!.content)).not.toContain("<pinned_lesson");
    expect(String(turn2Messages[2]!.content)).not.toContain("<lesson_hints");

    // stripTurnEnvelopeForRecall 剥离 <pinned_lesson> 与 <turn_event>，不污染 recentTurns 召回窗
    expect(
      stripTurnEnvelopeForRecall(
        `<turn_event time="2026-12-27 21:30" gap="2分钟" />\n${renderPinnedLessonsBlock([
          { path: "lessons/a.md", title: "经验", body: "规则内容" },
        ])}\n真正用户原话`,
      ),
    ).toBe("真正用户原话");

    // reroll 与 softDelete 联动：lesson_pin 跟随候选降级/恢复且不泄露到可见删除列表
    const rerollPrep = ctx.events.prepareRerollAssistantMessage(r1.message!.id, {
      doorState: "open",
      activeSessionId: r1.sessionId,
    });
    expect(rerollPrep.ok).toBe(true);
    if (rerollPrep.ok) {
      const pinStatusAfterReroll = ctx.db
        .query("SELECT status FROM events WHERE kind = 'lesson_pin'")
        .get() as { status: string } | null;
      expect(pinStatusAfterReroll?.status).toBe("candidate");
      ctx.events.restoreAssistantCandidate(r1.message!.id);
      const pinStatusRestored = ctx.db
        .query("SELECT status FROM events WHERE kind = 'lesson_pin'")
        .get() as { status: string } | null;
      expect(pinStatusRestored?.status).toBe("active");
    }
  });
});

describe("Spec 14 Slice 3 · §3.3 门控枚举评测夹具、PerceptionHub 隐私边界与 100 轮离线回放对照", () => {
  test("§3.3 合成夹具覆盖全 10 个枚举（每值 >= 10 正例 + 4 组易混负例）且门控指标计算准确", async () => {
    for (const mood of LESSON_MOOD_VALUES) {
      const posCount = LESSON_SLOT_SYNTHETIC_FIXTURES.filter((f) =>
        f.expectedMoods.includes(mood),
      ).length;
      expect(posCount).toBeGreaterThanOrEqual(10);
    }
    for (const sit of LESSON_SITUATION_VALUES) {
      const posCount = LESSON_SLOT_SYNTHETIC_FIXTURES.filter((f) =>
        f.expectedSituations.includes(sit),
      ).length;
      expect(posCount).toBeGreaterThanOrEqual(10);
    }

    // 用完美 Mock 校验精确率/召回率与报告格式化
    const fixtureByText = new Map(LESSON_SLOT_SYNTHETIC_FIXTURES.map((f) => [f.userText, f]));
    const oracleDecision: DecisionClient = {
      async decide(req: DecisionRequest): Promise<DecisionResponse> {
        const userLine = /user:\s*(.+)$/m.exec(req.input)?.[1]?.trim() ?? "";
        const sample = fixtureByText.get(userLine);
        const answers: Record<string, { noul: number }> = {};
        for (const k of Object.keys(req.questions)) {
          if (k.startsWith("mood_")) {
            const val = k.slice("mood_".length);
            answers[k] = {
              noul: sample?.expectedMoods.includes(val as never) ? 0.92 : 0.05,
            };
          } else if (k.startsWith("situation_")) {
            const val = k.slice("situation_".length);
            answers[k] = {
              noul: sample?.expectedSituations.includes(val as never) ? 0.92 : 0.05,
            };
          }
        }
        return { answers, backend: "mock-oracle" };
      },
    };

    const report = await evaluateLessonSlotGate({
      decisionClient: oracleDecision,
      promptsDir: PROMPTS_DIR,
    });
    expect(report.enabledMoods).toEqual([...LESSON_MOOD_VALUES]);
    expect(report.enabledSituations).toEqual([...LESSON_SITUATION_VALUES]);
    expect(report.disabledValues).toEqual([]);
    const formatted = formatLessonSlotEvalReport(report);
    expect(formatted).toContain("PASS");
    expect(formatted).toContain("90.0%");
  });

  test("PerceptionHub.getSituationSignals 严守 perception.enabled 开关边界并输出结构化标签", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T20:00:00+08:00") });
    const cursors = {
      getCursor: (k: string) => ctx!.events.getCursor(k),
      setCursor: (k: string, v: string) => ctx!.events.setCursor(k, v),
    };
    const cfg = ctx.config;
    cfg.perception = {
      ...cfg.perception!,
      enabled: false,
    };
    const hub = new PerceptionHub({
      db: ctx.db,
      dataDir: ctx.dataDir,
      clock: ctx.clock,
      cursors,
      getConfig: () => cfg,
    });
    expect(hub.getSituationSignals({ activeChatRecent: true })).toEqual({
      activities: [],
      perceptionTags: [],
      perceptionSummary: null,
    });

    cfg.perception = {
      ...cfg.perception!,
      enabled: true,
      desk: { ...cfg.perception!.desk, enabled: true },
      place: { enabled: true },
      presence: { enabled: true },
    };
    await hub.ingestDeskSample({
      locked: false,
      idleSec: 5,
      appName: "VS Code",
      category: "coding",
      source: "client_mac",
    });
    await hub.ingestReport({ sensor: "place", value: "work" });
    await hub.ingestReport({
      sensor: "presence",
      value: "active",
      platform: "macos",
      activity: "reading",
      activityDetail: "三体",
    });
    const sig = hub.getSituationSignals({ activeChatRecent: true });
    expect(sig.activities).toContain("reading");
    expect(sig.perceptionTags).toEqual(expect.arrayContaining(["desk.coding", "place.work"]));
    expect(sig.perceptionSummary).toContain("位置：公司");
  });

  test("100 轮离线回放验收：开启 <situation> 后安静轮普通记忆误召回率不升高（0%），并对比 hybrid vs hint_only", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T22:00:00+08:00") });

    // 构造 3 张普通记忆卡 + 2 张带结构化槽位的经验卡
    await ctx.tools.write(
      "episodes/2026/12/15/ep-trip.md",
      `---\ntitle: 京都旅行计划\ncreated: 2026-12-15\n---\n约定明年春天去京都看樱花。\n`,
    );
    await ctx.tools.write(
      "episodes/2026/12/18/ep-cat.md",
      `---\ntitle: 小区橘猫\ncreated: 2026-12-18\n---\n车库门口常有一只很胖的橘猫。\n`,
    );
    await ctx.tools.write(
      "lessons/vent-rule.md",
      `---\ntitle: 经验·吐槽先共情\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 对方吐槽倾诉工作糟心事时\nwhen_situation: [venting]\n---\n先顺着情绪共情，不要急着列行动清单。\n`,
    );
    await ctx.tools.write(
      "lessons/cowatch-rule.md",
      `---\ntitle: 经验·伴看别剧透\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 一起看电影暂停讨论画面时\nwhen_activity: [cowatch]\n---\n先聊当下镜头反应，绝不剧透后面剧情。\n`,
    );

    // 100 轮合成回放集：60 轮安静闲聊 + 20 轮明确回忆触发 + 20 轮情境经验触发（10 吐槽 + 10 伴看）
    type ReplayTurn = {
      id: string;
      kind: "quiet" | "callback" | "lesson_vent" | "lesson_cowatch";
      query: string;
      activities: string[];
      explicitActivities: string[];
    };
    const turns: ReplayTurn[] = [];
    for (let i = 0; i < 60; i++) {
      turns.push({
        id: `q-${i}`,
        kind: "quiet",
        query: `今天天气还不错，刚喝了杯茶顺便发呆第${i}次`,
        activities: [],
        explicitActivities: [],
      });
    }
    for (let i = 0; i < 20; i++) {
      turns.push({
        id: `cb-${i}`,
        kind: "callback",
        query: `还记得之前说过的京都旅行计划吗？第${i}次聊`,
        activities: [],
        explicitActivities: [],
      });
    }
    for (let i = 0; i < 10; i++) {
      turns.push({
        id: `lv-${i}`,
        kind: "lesson_vent",
        query: `今天开会又被临时塞了一堆杂活，真想吐槽一下第${i}次`,
        activities: [],
        explicitActivities: [],
      });
    }
    for (let i = 0; i < 10; i++) {
      turns.push({
        id: `lc-${i}`,
        kind: "lesson_cowatch",
        query: `暂停一下，这个构图镜头也太好看了吧第${i}次`,
        activities: ["cowatch"],
        explicitActivities: ["cowatch"],
      });
    }

    const replayDecision: DecisionClient = {
      async decide(req: DecisionRequest): Promise<DecisionResponse> {
        const convBlock = /<conversation>[\s\S]*?<\/conversation>/.exec(req.input)?.[0] ?? "";
        const isCallback = convBlock.includes("京都旅行计划");
        const isVent = convBlock.includes("吐槽一下");
        const isCowatch = req.input.includes("当前活动：cowatch");
        const answers: Record<string, { noul: number }> = {
          needs_memory: { noul: isCallback ? 0.92 : 0.06 },
        };
        for (const k of Object.keys(req.questions)) {
          if (k === "needs_memory") continue;
          if (k === "situation_venting") {
            answers[k] = { noul: isVent ? 0.91 : 0.04 };
          } else if (k.startsWith("mood_") || k.startsWith("situation_")) {
            answers[k] = { noul: 0.04 };
          } else if (k.startsWith("c")) {
            const line = new RegExp(`\\[${k}\\][^\\n]*`).exec(req.input)?.[0] ?? "";
            answers[k] = { noul: isCallback && line.includes("京都旅行计划") ? 0.9 : 0.08 };
          } else if (k.startsWith("l")) {
            const line = new RegExp(`\\[${k}\\][^\\n]*`).exec(req.input)?.[0] ?? "";
            if (isVent && line.includes("吐槽先共情")) answers[k] = { noul: 0.88 };
            else if (isCowatch && line.includes("伴看别剧透")) answers[k] = { noul: 0.85 };
            else answers[k] = { noul: 0.06 };
          }
        }
        return { answers, backend: "mock-replay-100" };
      },
    };

    const runMode = async (mode: "hint_only" | "hybrid") => {
      let quietRegularFalsePositives = 0;
      let callbackHits = 0;
      let lessonPinHits = 0;
      let lessonHintHits = 0;

      for (const t of turns) {
        // 每轮用独立 sessionId 模拟离线单轮路由评测
        const res = await recallMemories({
          db: ctx!.db,
          dataDir: ctx!.dataDir,
          index: ctx!.index,
          clock: ctx!.clock,
          sessionId: `eval-${mode}-${t.id}`,
          turnId: `${mode}-${t.id}`,
          query: t.query,
          activities: t.activities,
          explicitActivities: t.explicitActivities,
          situation: {
            timeSlot: "evening",
            dayType: "offday",
            timeLabel: "周日 22:00（晚间 · 休息日）",
            activities: t.activities,
          },
          decisionClient: replayDecision,
          promptsDir: PROMPTS_DIR,
          recallConfig: {
            lessons: { deliveryMode: mode, directPinThreshold: 0.65, unreadBackoffMin: 30 },
          },
        });

        const regularItems = res.items.filter((i) => i.space !== "lessons");
        if (t.kind === "quiet" && regularItems.length > 0) {
          quietRegularFalsePositives += 1;
        }
        if (t.kind === "callback" && regularItems.some((i) => i.path === "episodes/2026/12/15/ep-trip.md")) {
          callbackHits += 1;
        }
        lessonPinHits += res.lessonPins?.length ?? 0;
        lessonHintHits += res.lessonHints?.length ?? 0;
      }

      return { quietRegularFalsePositives, callbackHits, lessonPinHits, lessonHintHits };
    };

    const hintOnlyStats = await runMode("hint_only");
    const hybridStats = await runMode("hybrid");

    // 1) 安静轮普通记忆误召回率严格为 0（绝不被 <situation> 抬升）
    expect(hintOnlyStats.quietRegularFalsePositives).toBe(0);
    expect(hybridStats.quietRegularFalsePositives).toBe(0);
    // 2) 回忆轮普通记忆命中率保持 100%
    expect(hintOnlyStats.callbackHits).toBe(20);
    expect(hybridStats.callbackHits).toBe(20);
    // 3) 对比 hybrid vs hint_only：20 轮高置信情境经验在 hybrid 全部零往返自动 pin，hint_only 全部走索引提示
    expect(hybridStats.lessonPinHits).toBe(20);
    expect(hybridStats.lessonHintHits).toBe(0);
    expect(hintOnlyStats.lessonPinHits).toBe(0);
    expect(hintOnlyStats.lessonHintHits).toBe(20);
  });
});

describe("Spec 14 Slice 3 · Review P1–P3 回归修复", () => {
  test("P1.1 无门控仅开独立精排时不把未判 mood/situation 的经验卡误判 manualMatched 或自动 pin，精排失败也过滤硬事实阻塞", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T20:30:00+08:00") });
    await ctx.tools.write(
      "lessons/evening-low.md",
      `---\ntitle: 经验·晚上低落别催复盘\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 晚上对方心情低落时\nwhen_time: [evening]\nwhen_mood: [low]\n---\n先安静陪着，别催对方复盘。\n`,
    );
    await ctx.tools.write(
      "lessons/cowatch-hard.md",
      `---\ntitle: 经验·伴看暂停不剧透\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 晚上一起看电影暂停讨论画面时\nwhen_activity: [cowatch]\n---\n先顺着镜头聊，不提前剧透。\n`,
    );

    const parsed = buildLessonSituationTriggers(
      { when_time: ["evening"], when_mood: ["low"] },
      "晚上低落时",
    );
    const eveSit: RecallSituationContext = {
      timeSlot: "evening",
      dayType: "offday",
      timeLabel: "周日 20:30（晚间 · 休息日）",
      activities: [],
    };
    const mEve = matchLessonSituationTriggers(parsed, eveSit, { enforceMoodSituation: false });
    expect(mEve.manualMatched).toBe(false);
    expect(mEve.manualBlocked).toBe(false);
    const mMorn = matchLessonSituationTriggers(
      parsed,
      { ...eveSit, timeSlot: "morning" },
      { enforceMoodSituation: false },
    );
    expect(mMorn.manualBlocked).toBe(true);

    // 1) reranker 可用但 gate.enabled = false：绝不放行未判 mood 的卡，也不自动 lesson_pin
    const resRerankOnly = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-p1-rerank",
      turnId: "t-p1-rerank-1",
      query: "晚上心情和聊天随便说说",
      situation: eveSit,
      reranker: {
        modelKey: "mock-rerank",
        async rerank(_q, docs) {
          return docs.map((_, index) => ({ index, relevanceScore: 0.92 }));
        },
      },
      recallConfig: {
        gate: { enabled: false, threshold: 0.35 },
        rerank: { threshold: 0.3 },
        lessons: { deliveryMode: "hybrid", directPinThreshold: 0.65, unreadBackoffMin: 30 },
      },
    });
    expect(resRerankOnly.lessonPins).toBeUndefined();
    expect(resRerankOnly.lessonHints).toBeUndefined();

    // 2) reranker 报错且无 gate：同样过滤掉硬事实阻塞的 cowatch 卡与未判 mood 卡
    const resRerankFail = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-p1-fail",
      turnId: "t-p1-fail-1",
      query: "晚上一起看电影还是心情低落",
      situation: eveSit,
      reranker: {
        modelKey: "mock-rerank-fail",
        async rerank() {
          throw new Error("rerank timeout");
        },
      },
      recallConfig: {
        gate: { enabled: false, threshold: 0.35 },
        rerank: { threshold: 0.3 },
        lessons: { deliveryMode: "hybrid", directPinThreshold: 0.65, unreadBackoffMin: 30 },
      },
    });
    expect(resRerankFail.lessonPins).toBeUndefined();
    expect(resRerankFail.lessonHints).toBeUndefined();
  });

  test("P1.2 默认保持 hint_only；config 白名单枚举集合与单一真相源一致且禁用全部枚举时不发情绪/局面题", async () => {
    expect(DEFAULT_RECALL_CONFIG.lessons?.deliveryMode).toBe("hint_only");
    // 校验 config.ts 过滤结果完整保留 LESSON_MOOD_VALUES / LESSON_SITUATION_VALUES 全部取值
    const mergedAll = mergeRecallConfig(undefined, {
      lessons: {
        ...DEFAULT_RECALL_CONFIG.lessons!,
        enabledMoods: [...LESSON_MOOD_VALUES],
        enabledSituations: [...LESSON_SITUATION_VALUES],
      },
    });
    expect(mergedAll.lessons?.enabledMoods).toEqual([...LESSON_MOOD_VALUES]);
    expect(mergedAll.lessons?.enabledSituations).toEqual([...LESSON_SITUATION_VALUES]);

    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T21:00:00+08:00") });
    await ctx.tools.write(
      "lessons/mood-card.md",
      `---\ntitle: 经验·低落安抚\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 对方低落难过时\nwhen_mood: [low]\n---\n安静倾听。\n`,
    );
    await ctx.tools.write(
      "lessons/cowatch-blocked.md",
      `---\ntitle: 经验·伴看规则\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 伴看时对方低落\nwhen_activity: [cowatch]\nwhen_mood: [low]\n---\n别剧透。\n`,
    );

    const askedKeys: string[][] = [];
    const spyDecision: DecisionClient = {
      async decide(req: DecisionRequest): Promise<DecisionResponse> {
        askedKeys.push(Object.keys(req.questions));
        return { answers: { needs_memory: { noul: 0.05 } }, backend: "mock-spy" };
      },
    };
    await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-empty-allow",
      turnId: "t-empty-allow",
      query: "随便聊聊",
      enabledLessonMoods: new Set(),
      enabledLessonSituations: new Set(),
      decisionClient: spyDecision,
      promptsDir: PROMPTS_DIR,
    });
    expect(askedKeys.length).toBe(1);
    expect(askedKeys[0]!.some((k) => k.startsWith("mood_") || k.startsWith("situation_"))).toBe(false);

    // P2.6：若所有经验卡都被硬事实阻塞，runCatalogScan 也不应白发 mood_*/situation_* 问题
    const onlyBlockedCtx = await createTestContext({
      initialTimeMs: Date.parse("2026-12-27T21:00:00+08:00"),
    });
    try {
      await onlyBlockedCtx.tools.write(
        "episodes/2026/12/20/ep-plain.md",
        `---\ntitle: 普通散步记录\ncreated: 2026-12-20\n---\n去公园散步了。\n`,
      );
      await onlyBlockedCtx.tools.write(
        "lessons/only-cowatch.md",
        `---\ntitle: 经验·仅伴看\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 伴看时对方低落\nwhen_activity: [cowatch]\nwhen_mood: [low]\n---\n别剧透。\n`,
      );
      const blockedAsked: string[][] = [];
      await recallMemories({
        db: onlyBlockedCtx.db,
        dataDir: onlyBlockedCtx.dataDir,
        index: onlyBlockedCtx.index,
        clock: onlyBlockedCtx.clock,
        sessionId: "sess-all-blocked",
        turnId: "t-all-blocked",
        query: "随便聊聊",
        decisionClient: {
          async decide(req: DecisionRequest): Promise<DecisionResponse> {
            blockedAsked.push(Object.keys(req.questions));
            return { answers: { needs_memory: { noul: 0.05 } }, backend: "mock-blocked" };
          },
        },
        promptsDir: PROMPTS_DIR,
      });
      expect(blockedAsked.length).toBe(1);
      expect(blockedAsked[0]!.some((k) => k.startsWith("mood_") || k.startsWith("situation_"))).toBe(
        false,
      );
    } finally {
      await onlyBlockedCtx.cleanup();
    }
  });

  test("P2.3 cinema/cowatch 退避键归一化保持历史连续性；P2.4 任意顺序前导标签剥离与孤立 pin 位置", async () => {
    const tMs = Date.parse("2026-12-27T20:00:00+08:00");
    expect(normalizeSituationActivities(["cinema", "cowatch"], "co-watch")).toEqual(["cowatch"]);
    expect(computeLessonSituationKey(tMs, "Asia/Shanghai", ["cinema"], "cowatch")).toBe(
      computeLessonSituationKey(tMs, "Asia/Shanghai", ["cowatch"]),
    );

    ctx = await createTestContext({ initialTimeMs: tMs });
    await ctx.tools.write(
      "lessons/cw-backoff.md",
      `---\ntitle: 经验·伴看退避\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 伴看时\nwhen_activity: [cowatch]\n---\n别剧透。\n`,
    );
    for (let i = 0; i < 2; i++) {
      ctx.db
        .query(
          `INSERT INTO recall_traces (turn_id, session_id, query, activity_hint, card_path, track, sem_score, kw_score, final_score, created_at)
           VALUES (?, 'sess-cw', 'q', 'cinema', 'lessons/cw-backoff.md', 'lesson_hint', 0, 0.8, 0.8, ?)`,
        )
        .run(`t-old-${i}`, tMs - (2 - i) * 60_000);
      ctx.events.append({
        sessionId: "sess-cw",
        turnId: `t-old-${i}`,
        role: "assistant",
        kind: "chat",
        content: `r${i}`,
      });
    }
    const backedOff = computeLessonUnreadBackoffSet({
      db: ctx.db,
      sessionId: "sess-cw",
      nowMs: tMs,
      timeZone: "Asia/Shanghai",
      currentSituationKey: computeLessonSituationKey(tMs, "Asia/Shanghai", ["cinema", "cowatch"]),
      unreadBackoffMin: 30,
      seenLessons: collectSessionSeenLessons(ctx.db, "sess-cw", ctx.dataDir),
      updatedAtByPath: new Map([["lessons/cw-backoff.md", ctx.index.getRow("lessons/cw-backoff.md")!.updated_at]]),
      dataDir: ctx.dataDir,
    });
    expect(backedOff.has("lessons/cw-backoff.md")).toBe(true);

    // P2.4：先 <pinned_lesson> 再 <turn_event> 也能完整剥离；孤立 pin 应插入在 <turn_event> 之后
    expect(
      stripTurnEnvelopeForRecall(
        `${renderPinnedLessonsBlock([{ path: "lessons/a.md", title: "A", body: "规则" }])}\n<turn_event time="2026-12-27 20:00" />\n用户原话`,
      ),
    ).toBe("用户原话");

    const cfg = ctx.config;
    const registry = new ToolRegistry();
    const engine = new DirectEngine({
      dataDir: ctx.dataDir,
      promptsDir: PROMPTS_DIR,
      events: ctx.events,
      memoryIndex: ctx.index,
      registry,
      clock: ctx.clock,
      chatModel: new MockChatModel(),
      db: ctx.db,
      getConfig: () => cfg,
    });
    const orphanSessionId = engine.getActiveSessionId();
    const { event: uEv } = ctx.events.append({
      sessionId: orphanSessionId,
      role: "user",
      kind: "chat",
      content: "你好",
      metadata: {
        turnEnvelope: {
          version: 1,
          rendered: '<turn_event time="2026-12-27 20:00" gap="2分钟" />',
        },
      },
    });
    ctx.events.append({
      sessionId: orphanSessionId,
      turnId: "t-orphan",
      role: "system",
      kind: "lesson_pin",
      content: "孤立规则正文",
      metadata: { cardPath: "lessons/orphan.md", title: "孤立经验", userEventId: "missing-user-id" },
    });
    expect(uEv.id).toBeTruthy();
    const built = (
      engine as unknown as {
        buildHistoryMessages: (userLabel: string) => Array<{ role: string; content: string }>;
      }
    ).buildHistoryMessages("对方");
    const lastBuilt = built[built.length - 1]!;
    expect(lastBuilt.role).toBe("user");
    expect(lastBuilt.content.startsWith("<turn_event")).toBe(true);
    expect(lastBuilt.content.indexOf("<turn_event")).toBeLessThan(
      lastBuilt.content.indexOf("<pinned_lesson"),
    );
    expect(stripTurnEnvelopeForRecall(lastBuilt.content)).toBe("你好");
  });

  test("P2.5 1 跳双链邻卡过滤硬事实阻塞的 lessons；P3.7 评测超时与单条容错；P3.9 自动活动否定语境", async () => {
    // P3.9：否定语境不误提活动
    expect(extractAutoLessonTriggers("不是一起看电影时，也不听歌")?.activities).toBeUndefined();
    expect(extractAutoLessonTriggers("非伴看场景下聊电影")?.activities).toBeUndefined();
    expect(extractAutoLessonTriggers("深夜一起看电影别剧透")?.activities).toEqual(["cowatch"]);

    // P3.7：传 AbortSignal、转义 XML、单条失败不中断整批
    let sawSignal = false;
    let sawEscaped = false;
    const flakyReport = await evaluateLessonSlotGate({
      promptsDir: PROMPTS_DIR,
      fixtures: [
        {
          id: "ok-1",
          userText: "今天特别委屈难过 <tag>",
          expectedMoods: ["low"],
          expectedSituations: [],
          group: "test",
        },
        {
          id: "fail-1",
          userText: "这条触发网络报错",
          expectedMoods: [],
          expectedSituations: [],
          group: "test",
        },
      ],
      concurrency: 1,
      timeoutMs: 2_000,
      decisionClient: {
        async decide(req: DecisionRequest): Promise<DecisionResponse> {
          if (req.signal) sawSignal = true;
          if (req.input.includes("&lt;tag&gt;")) sawEscaped = true;
          if (req.input.includes("网络报错")) throw new Error("network boom");
          return {
            answers: { mood_low: { noul: 0.9 } },
            backend: "mock-flaky",
          };
        },
      },
    });
    expect(sawSignal).toBe(true);
    expect(sawEscaped).toBe(true);
    expect(flakyReport.failedSamples.length).toBe(1);
    expect(flakyReport.failedSamples[0]!.id).toBe("fail-1");
    expect(flakyReport.backends["mock-flaky"]).toBe(1);
    const flakyFormatted = formatLessonSlotEvalReport(flakyReport);
    expect(flakyFormatted).toContain("失败样本");
    expect(flakyFormatted).toContain("backend=mock-flaky=1");

    // 验证超时错误自动重试并记录最终 backend
    let retryCalls = 0;
    const retryReport = await evaluateLessonSlotGate({
      promptsDir: PROMPTS_DIR,
      fixtures: [
        {
          id: "retry-1",
          userText: "今天特别委屈难过",
          expectedMoods: ["low"],
          expectedSituations: [],
          group: "test",
        },
      ],
      concurrency: 1,
      timeoutMs: 2_000,
      maxRetries: 1,
      decisionClient: {
        async decide(): Promise<DecisionResponse> {
          retryCalls += 1;
          if (retryCalls === 1) throw new Error("The operation timed out.");
          return {
            answers: { mood_low: { noul: 0.9 } },
            backend: "mock-retry",
          };
        },
      },
    });
    expect(retryCalls).toBe(2);
    expect(retryReport.failedSamples.length).toBe(0);
    expect(retryReport.backends["mock-retry"]).toBe(1);

    // P2.5：1 跳双链邻卡若是被硬事实阻塞的 lessons，不得进入 <lesson_hints>
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T21:00:00+08:00") });
    await ctx.tools.write(
      "episodes/2026/12/20/ep-movie.md",
      `---\ntitle: 上周聊过的老电影\ncreated: 2026-12-20\n---\n聊到黑胶配乐时想起 [[经验·伴看双链规则]]。\n`,
    );
    await ctx.tools.write(
      "lessons/hop-blocked.md",
      `---\ntitle: 经验·伴看双链规则\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 一起看电影暂停时\nwhen_activity: [cowatch]\n---\n伴看才启用。\n`,
    );
    const hopRes = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-hop-block",
      turnId: "t-hop-block",
      query: "还记得上周聊过的老电影吗",
      promptsDir: PROMPTS_DIR,
      recallConfig: {
        multiHop: { enabled: true, maxNeighbors: 6, sufficientThreshold: 0.99, timeoutMs: 2_000 },
        lessons: { deliveryMode: "hint_only", directPinThreshold: 0.65, unreadBackoffMin: 30 },
      },
      decisionClient: {
        async decide(req: DecisionRequest): Promise<DecisionResponse> {
          const answers: Record<string, { noul: number }> = {
            needs_memory: { noul: 0.95 },
            evidence_sufficient: { noul: 0.1 },
          };
          for (const k of Object.keys(req.questions)) {
            if (k.startsWith("c")) answers[k] = { noul: 0.9 };
            else if (k.startsWith("n")) answers[k] = { noul: 0.95 };
            else if (k.startsWith("l")) answers[k] = { noul: 0.9 };
          }
          return { answers, backend: "mock-hop" };
        },
      },
    });
    expect(hopRes.lessonHints).toBeUndefined();
    expect(hopRes.renderedBlock ?? "").not.toContain("lessons/hop-blocked.md");
  });

  test("Review 跟进：白名单排除的枚举不再触发 situation_* 出题，且 runCatalogScan 经验卡上限为 12 张", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T21:00:00+08:00") });
    await ctx.tools.write(
      "lessons/venting-only.md",
      `---\ntitle: 经验·仅吐槽槽位\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 对方吐槽时先共情\nwhen_situation: [venting]\n---\n先听。\n`,
    );
    for (let i = 1; i <= 14; i++) {
      await ctx.tools.write(
        `lessons/night-${String(i).padStart(2, "0")}.md`,
        `---\ntitle: 经验·晚间卡 ${i}\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-${String(Math.min(27, i)).padStart(2, "0")}\nwhen_to_recall: 晚上聊天时注意节奏 ${i}\nwhen_time: [evening]\n---\n晚间动作 ${i}。\n`,
      );
    }

    let capturedQuestions: string[] = [];
    await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-cap-allowlist",
      turnId: "t-cap-allowlist",
      query: "随便聊聊今晚的事",
      promptsDir: PROMPTS_DIR,
      enabledLessonSituations: new Set(["conflict", "seeking_help", "sharing_news", "leaving"]),
      recallConfig: {
        catalogScanMaxCards: 100,
        lessons: {
          deliveryMode: "hybrid",
          directPinThreshold: 0.65,
          unreadBackoffMin: 30,
          enabledSituations: ["conflict", "seeking_help", "sharing_news", "leaving"],
        },
      },
      decisionClient: {
        async decide(req: DecisionRequest): Promise<DecisionResponse> {
          capturedQuestions = Object.keys(req.questions);
          return { answers: { needs_memory: { noul: 0.1 } }, backend: "mock-cap" };
        },
      },
    });
    expect(capturedQuestions.filter((k) => k.startsWith("situation_"))).toEqual([]);
    expect(capturedQuestions.filter((k) => k.startsWith("l")).length).toBeLessThanOrEqual(12);
  });
});
