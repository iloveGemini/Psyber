import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import type { DecisionQuestion } from "../src/core/decision.ts";
import { buildSafeFtsQuery } from "../src/core/fts.ts";
import {
  fuseRankListsRrf,
  getTurnRecallLog,
  hasPastCallbackCue,
  isBlankTurn,
  listRecallMistakes,
  parseStructuredTimeFilter,
  recallMemories,
  saveRecallFeedback,
  type EmbeddingClient,
} from "../src/memory/recall.ts";
import { runMistakesRegression } from "../src/memory/recall_eval.ts";
import { isEligibleEntityTrigger } from "../src/memory/recall_query.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

let ctx: TestContext | null = null;

afterEach(async () => {
  if (ctx) {
    await ctx.cleanup();
    ctx = null;
  }
});

describe("召回查询增强：时间结构化过滤、三层停用词与回指正则兜底", () => {
  test("parseStructuredTimeFilter：解析相对/绝对日期、前后各放宽 1 天并剥离纯时间词", () => {
    // 2026-11-19 为周四
    const nowMs = Date.parse("2026-11-19T15:00:00+08:00");
    const tz = "Asia/Shanghai";

    const lastWed = parseStructuredTimeFilter("上周三晚上聊的那家拉面店叫什么", nowMs, tz);
    expect(lastWed).not.toBeNull();
    expect(lastWed?.startDay).toBe("2026-11-11");
    expect(lastWed?.endDay).toBe("2026-11-11");
    expect(lastWed?.semanticQuery).not.toContain("上周三");
    expect(lastWed?.semanticQuery).toContain("拉面店");

    const yesterday = parseStructuredTimeFilter("昨天呢？", nowMs, tz);
    expect(yesterday).not.toBeNull();
    expect(yesterday?.startDay).toBe("2026-11-18");
    // 剥离后不足 2 字时安全保留原句，避免空查询
    expect(yesterday?.semanticQuery).toBe("昨天呢？");

    const threeDaysAgo = parseStructuredTimeFilter("三天前说的那本书", nowMs, tz);
    expect(threeDaysAgo?.startDay).toBe("2026-11-16");
    expect(threeDaysAgo?.endDay).toBe("2026-11-16");
    expect(threeDaysAgo?.semanticQuery).not.toContain("三天前");

    const crossYearMd = parseStructuredTimeFilter("12月25日去滑雪的事", nowMs, tz);
    expect(crossYearMd?.startDay).toBe("2025-12-25");
    expect(crossYearMd?.endDay).toBe("2025-12-25");

    const lastMonth = parseStructuredTimeFilter("上个月买的手冲壶", nowMs, tz);
    expect(lastMonth?.startDay).toBe("2026-10-01");
    expect(lastMonth?.endDay).toBe("2026-10-31");

    const lastWinter = parseStructuredTimeFilter("去年冬天去泡温泉", nowMs, tz);
    expect(lastWinter?.startDay).toBe("2025-12-01");
    expect(lastWinter?.endDay).toBe("2026-02-28");
  });

  test("时间词走结构化过滤：精准收窄窗口、不混进向量语义，且空窗自动回落全集", async () => {
    ctx = await createTestContext();
    // 2026-11-19 周四
    ctx.clock.setTime(Date.parse("2026-11-19T18:00:00+08:00"));

    await ctx.tools.write(
      "episodes/2026/11/11/ep-ramen-old.md",
      "---\ntitle: 巷口豚骨拉面\nkind: episode\ncreated: 2026-11-11\n---\n上周三去巷口吃了招牌豚骨拉面，溏心蛋超好吃。\n",
    );
    await ctx.tools.write(
      "episodes/2026/11/18/ep-ramen-new.md",
      "---\ntitle: 商场味噌拉面\nkind: episode\ncreated: 2026-11-18\n---\n去商场吃了味噌拉面，汤头偏咸。\n",
    );

    const capturedEmbedQueries: string[] = [];
    const spyEmbed: EmbeddingClient = {
      modelKey: "mock:time-spy",
      async embed(text, opts) {
        if (opts?.taskType === "query") capturedEmbedQueries.push(text);
        return text.includes("拉面") ? new Float32Array([1, 0]) : new Float32Array([0, 1]);
      },
      async embedBatch(texts) {
        return texts.map((t) => (t.includes("拉面") ? new Float32Array([1, 0]) : new Float32Array([0, 1])));
      },
    };

    // 1) 问“上周三”：候选池精准收窄至 11-11（±1天），排除 11-18 的同名拉面卡，且向量查询词已剥离“上周三”
    const scopedRes = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-time-1",
      turnId: "t-time-1",
      query: "上周三吃的那家拉面怎么样来着",
      embedding: spyEmbed,
      recallConfig: {
        gate: { enabled: false, threshold: 0.5 },
        catalogScanMaxCards: 0,
      },
    });
    expect(scopedRes.items.map((i) => i.path)).toEqual(["episodes/2026/11/11/ep-ramen-old.md"]);
    expect(scopedRes.timeFilterApplied).toEqual({
      startDay: "2026-11-11",
      endDay: "2026-11-11",
      fallbackToFull: false,
    });
    expect(capturedEmbedQueries[0]).not.toContain("上周三");
    expect(capturedEmbedQueries[0]).toContain("拉面");

    // 2) 问“10月5日”：该时间窗内无任何卡片，自动回落全集召出拉面卡
    const fallbackRes = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-time-2",
      turnId: "t-time-2",
      query: "10月5日吃的那家拉面叫啥",
      embedding: spyEmbed,
      recallConfig: {
        gate: { enabled: false, threshold: 0.5 },
        catalogScanMaxCards: 0,
      },
    });
    expect(fallbackRes.items.length).toBeGreaterThan(0);
    expect(fallbackRes.timeFilterApplied).toEqual({
      startDay: "2026-10-05",
      endDay: "2026-10-05",
      fallbackToFull: true,
    });
  });

  test("三层停用词：剔除双方称呼与高 DF 词元，保住稀有主题词且具备安全退化链", async () => {
    ctx = await createTestContext();
    ctx.clock.setTime(Date.parse("2026-11-19T18:00:00+08:00"));

    // 写入双方称呼（第二层停用词来源）
    await ctx.tools.write(
      "core/user.md",
      "---\nname: 阿林\nnickname: 小林子\naliases: [林林]\npronoun: 她\n---\n关于她。\n",
    );
    await ctx.tools.write(
      "core/self.md",
      "---\nname: 小星\npronoun: 我\n---\n我是谁。\n",
    );

    // 构造 10 张都带称呼“小林子”和高频词“日常打卡”的干扰卡
    for (let i = 0; i < 10; i++) {
      await ctx.tools.write(
        `episodes/2026/11/0${(i % 9) + 1}/ep-noise-${i}.md`,
        `---\ntitle: 日常打卡记录${i}\nkind: episode\ncreated: 2026-11-0${(i % 9) + 1}\n---\n小林子今天做了日常打卡，和小星随便聊了几句。\n`,
      );
    }

    // 1 张带稀有主题词“木星环”的目标卡
    await ctx.tools.write(
      "episodes/2026/11/12/ep-saturn.md",
      "---\ntitle: 天文台观星\nkind: episode\ncreated: 2026-11-12\n---\n在望远镜里看到了清晰的木星环和猎户座星云。\n",
    );

    // 无向量、无门控 -> 纯 FTS5 召回：过滤“小林子”(称呼) 与“日常打卡”(DF=10/11 >= 60%) 后，仅“木星环”生效
    const res = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-stop-1",
      turnId: "t-stop-1",
      query: "小林子日常打卡提到木星环",
      recallConfig: {
        gate: { enabled: false, threshold: 0.5 },
        catalogScanMaxCards: 0,
      },
    });
    expect(res.items[0]?.path).toBe("episodes/2026/11/12/ep-saturn.md");

    // 退化链验证：当整句只剩称呼时，buildSafeFtsQuery 安全退化为原始词元而非返回 null
    const aliasOnly = buildSafeFtsQuery("小林子", {
      extraStopTokens: new Set(["小林", "林子"]),
    });
    expect(aliasOnly).not.toBeNull();
  });

  test("过去线索正则兜底：豁免 isBlankTurn 并在 needs_memory 偶发低分时强制放行精排", async () => {
    ctx = await createTestContext();
    ctx.clock.setTime(Date.parse("2026-11-19T18:00:00+08:00"));

    expect(hasPastCallbackCue("还记得吗")).toBe(true);
    expect(isBlankTurn("还记得吗")).toBe(false);
    expect(isBlankTurn("好的")).toBe(true);

    await ctx.tools.write(
      "threads/stories/lighthouse.md",
      "---\ntitle: 雾里的守灯人\nkind: serial\nwhen_to_recall: 提到灯塔或守灯人故事时\n---\n连载停在第 4 章：主角在灯塔回廊听见昨天的录音。\n",
    );

    // 模拟 decisionClient 对 needs_memory 偶发给出 0.12（低于 0.35 阈值），但卡片相关性高
    const lowGateDecision = {
      async decide(req: { input: string; questions: Record<string, DecisionQuestion> }) {
        const answers: Record<string, { noul: number }> = {};
        if ("needs_memory" in req.questions) {
          answers.needs_memory = { noul: 0.12 };
        }
        for (const k of Object.keys(req.questions)) {
          if (k === "needs_memory") continue;
          const line = req.input.split("\n").find((l) => l.includes(`[${k}]`));
          answers[k] = { noul: line?.includes("守灯人") ? 0.92 : 0.05 };
        }
        return { answers, backend: "mock-low-gate" };
      },
    };

    // 1) 普通闲聊无过去回指 -> 正常拦截 skipped=true
    const casual = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-cb-1",
      turnId: "t-cb-casual",
      query: "今天天气真不错呀",
      decisionClient: lowGateDecision,
      promptsDir: PROMPTS_DIR,
    });
    expect(casual.skipped).toBe(true);
    expect(casual.callbackBypassedGate).toBeUndefined();

    // 2) 命中过去线索“还记得上次” -> 兜底放行目录直扫，成功召出守灯人卡
    const callbackRes = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-cb-2",
      turnId: "t-cb-hit",
      query: "还记得上次那个守灯人故事吗",
      decisionClient: lowGateDecision,
      promptsDir: PROMPTS_DIR,
    });
    expect(callbackRes.skipped).toBe(false);
    expect(callbackRes.callbackBypassedGate).toBe(true);
    expect(callbackRes.gateScore).toBeCloseTo(0.12, 2);
    expect(callbackRes.items.map((i) => i.path)).toEqual(["threads/stories/lighthouse.md"]);

    // 3) 独立 Reranker + runGateOnly 路径同样受回指兜底保护
    const mockReranker = {
      modelKey: "mock:rr-cb",
      async rerank(_q: string, docs: string[]) {
        return docs.map((d, index) => ({
          index,
          relevanceScore: d.includes("守灯人") ? 0.91 : 0.04,
        }));
      },
    };
    const rerankCallbackRes = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-cb-3",
      turnId: "t-cb-rerank",
      query: "之前说过那个灯塔回廊怎么回事来着",
      reranker: mockReranker,
      decisionClient: lowGateDecision,
      promptsDir: PROMPTS_DIR,
      recallConfig: { catalogScanMaxCards: 0 },
    });
    expect(rerankCallbackRes.skipped).toBe(false);
    expect(rerankCallbackRes.callbackBypassedGate).toBe(true);
    expect(rerankCallbackRes.items.map((i) => i.path)).toEqual(["threads/stories/lighthouse.md"]);
  });

  test("专名直通（Item 4）：本名/别名/emoji 绕过空档与低分门控、单字忽略，且专名排在记忆前", async () => {
    expect(isEligibleEntityTrigger("猫")).toBe(false);
    expect(isEligibleEntityTrigger("A")).toBe(false);
    expect(isEligibleEntityTrigger("🐱")).toBe(true);
    expect(isEligibleEntityTrigger("阿橘")).toBe(true);
    expect(isEligibleEntityTrigger("Mochi")).toBe(true);

    ctx = await createTestContext();
    ctx.clock.setTime(Date.parse("2026-11-19T18:00:00+08:00"));

    await ctx.tools.write(
      "entities/REGISTRY.yaml",
      [
        "entities:",
        "  orange_cat:",
        "    name: 阿橘",
        "    category: pets",
        "    relation: 家里养的橘猫",
        '    aliases: ["大橘子", "🐱", "橘"]',
      ].join("\n") + "\n",
    );
    await ctx.tools.write(
      "entities/pets/orange_cat.md",
      "---\ntitle: 阿橘（橘猫）\nkind: entity\n---\n爱吃冻干的橘猫，晚上总在书桌旁打呼噜。\n",
    );
    await ctx.tools.write(
      "episodes/2026/11/18/ep-cat-food.md",
      "---\ntitle: 给猫买冻干\nkind: episode\ncreated: 2026-11-18\n---\n网购了一罐鸡肉冻干，大橘子拆箱时一直在旁边转圈。\n",
    );

    const rejectAllGate = {
      async decide(req: { questions: Record<string, DecisionQuestion> }) {
        const answers: Record<string, { noul: number }> = {};
        for (const k of Object.keys(req.questions)) {
          answers[k] = { noul: 0.05 };
        }
        return { answers, backend: "mock-reject" };
      },
    };

    // 1) 单字“橘”不触发专名直通，正常被门控拦截
    const singleCharRes = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-ent-1",
      turnId: "t-ent-single",
      query: "今天买了橘子吃",
      decisionClient: rejectAllGate,
      promptsDir: PROMPTS_DIR,
    });
    expect(singleCharRes.skipped).toBe(true);
    expect(singleCharRes.items).toEqual([]);

    // 2) 单 emoji “🐱” 绕过 isBlankTurn 与低分门控，直通浮出专名卡
    const emojiRes = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-ent-2",
      turnId: "t-ent-emoji",
      query: "🐱",
      decisionClient: rejectAllGate,
      promptsDir: PROMPTS_DIR,
    });
    expect(emojiRes.skipped).toBe(false);
    expect(emojiRes.items.map((i) => i.path)).toEqual(["entities/pets/orange_cat.md"]);
    expect(emojiRes.items[0]?.track).toBe("entity_direct");
    expect(emojiRes.renderedBlock).toContain("[专名直通]");

    // 3) 别名“大橘子”与普通记忆同轮命中时，专名卡排在第一位（专名在前，记忆在后）
    const bothRes = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-ent-3",
      turnId: "t-ent-order",
      query: "大橘子拆箱冻干那次太可爱了",
      recallConfig: {
        gate: { enabled: false, threshold: 0.5 },
        catalogScanMaxCards: 0,
      },
    });
    expect(bothRes.items.length).toBeGreaterThanOrEqual(2);
    expect(bothRes.items[0]?.path).toBe("entities/pets/orange_cat.md");
    expect(bothRes.items[0]?.track).toBe("entity_direct");
    expect(bothRes.items.slice(1).some((i) => i.path === "episodes/2026/11/18/ep-cat-food.md")).toBe(true);
  });

  test("纯函数 RRF 融合（Item 5C）：双榜共现优先、权重生效且榜内去重", () => {
    const sem = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "a" }];
    const kw = [{ id: "c" }, { id: "d" }, { id: "b" }];
    const fused = fuseRankListsRrf(
      [
        { items: sem, weight: 1.15 },
        { items: kw, weight: 1.0 },
      ],
      (x) => x.id,
      { k: 60 },
    );
    expect(fused.map((x) => x.id)).toEqual(["c", "b", "a", "d"]);
    expect(fused[0]?.ranks).toEqual([3, 1]);
    expect(fused[2]?.ranks).toEqual([1, null]);
    expect(fused[3]?.ranks).toEqual([null, 2]);
  });

  test("全量路由日志与错题快照闭环（Item 5A+5B）：记录跳过原因、冻结不可变错题快照并可回归重跑", async () => {
    ctx = await createTestContext();
    ctx.clock.setTime(Date.parse("2026-11-19T18:00:00+08:00"));

    await ctx.tools.write(
      "episodes/2026/11/18/ep-coffee.md",
      "---\ntitle: 瑰夏手冲咖啡\nkind: episode\ncreated: 2026-11-18\n---\n在街角咖啡馆试了日晒瑰夏，柑橘尾韵很清透。\n",
    );

    // 1) 空档跳过日志
    await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-obs",
      turnId: "t-blank",
      query: "嗯嗯",
    });
    const blankLog = getTurnRecallLog(ctx.db, "t-blank");
    expect(blankLog?.outcome).toBe("skipped_blank");
    expect(blankLog?.recalledCount).toBe(0);

    // 2) 门控拦截日志
    const rejectGate = {
      async decide(req: { questions: Record<string, DecisionQuestion> }) {
        const answers: Record<string, { noul: number }> = {};
        for (const k of Object.keys(req.questions)) answers[k] = { noul: 0.08 };
        return { answers, backend: "mock-reject" };
      },
    };
    await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-obs",
      turnId: "t-gate-skip",
      query: "今天中午想吃点清淡的",
      decisionClient: rejectGate,
      promptsDir: PROMPTS_DIR,
    });
    const gateSkipLog = getTurnRecallLog(ctx.db, "t-gate-skip");
    expect(gateSkipLog?.outcome).toBe("skipped_gate");
    expect(gateSkipLog?.gateScore).toBeCloseTo(0.08, 2);
    expect(gateSkipLog?.usedDecisionGate).toBe(true);

    // 3) 正常召回日志 + 写入事件上下文 + 标记 noisy 冻结错题快照
    ctx.events.append({
      sessionId: "sess-obs",
      turnId: "t-prev",
      role: "user",
      kind: "chat",
      content: "刚才聊到下午去哪喝一杯",
    });
    ctx.events.append({
      sessionId: "sess-obs",
      turnId: "t-prev",
      role: "assistant",
      kind: "chat",
      content: "你想喝茶还是咖啡呀？",
    });
    ctx.events.append({
      sessionId: "sess-obs",
      turnId: "t-hit",
      role: "user",
      kind: "chat",
      content: "瑰夏手冲咖啡真的挺顺口",
    });

    const hitRes = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-obs",
      turnId: "t-hit",
      query: "瑰夏手冲咖啡真的挺顺口",
      recallConfig: {
        gate: { enabled: false, threshold: 0.5 },
        catalogScanMaxCards: 0,
      },
    });
    expect(hitRes.items.map((i) => i.path)).toEqual(["episodes/2026/11/18/ep-coffee.md"]);
    const hitLog = getTurnRecallLog(ctx.db, "t-hit");
    expect(hitLog?.outcome).toBe("recalled");
    expect(hitLog?.recalledCount).toBe(1);

    // 标记 noisy（连点两次应去重为 1 条错题快照）
    saveRecallFeedback(ctx.db, {
      turnId: "t-hit",
      cardPath: "episodes/2026/11/18/ep-coffee.md",
      verdict: "noisy",
      note: "只是随口一提",
      nowMs: ctx.clock.now(),
      dataDir: ctx.dataDir,
    });
    saveRecallFeedback(ctx.db, {
      turnId: "t-hit",
      cardPath: "episodes/2026/11/18/ep-coffee.md",
      verdict: "noisy",
      note: "重复点击",
      nowMs: ctx.clock.now() + 1000,
      dataDir: ctx.dataDir,
    });

    // 后续即使卡片正文被修改，错题快照里的摘录仍保持当时冻结内容
    await ctx.tools.write(
      "episodes/2026/11/18/ep-coffee.md",
      "---\ntitle: 瑰夏手冲咖啡\nkind: episode\ncreated: 2026-11-18\n---\n改写后的全新正文，不再包含柑橘尾韵。\n",
    );

    const mistakes = listRecallMistakes(ctx.db, 20);
    expect(mistakes.length).toBe(1);
    expect(mistakes[0]?.verdict).toBe("noisy");
    expect(mistakes[0]?.cardTitle).toBe("瑰夏手冲咖啡");
    expect(mistakes[0]?.cardExcerptSnapshot).toContain("柑橘尾韵");
    expect(mistakes[0]?.recentTurns.length).toBe(2);

    // 4) 错题回归验证：用拦截门控重跑该 noisy 错题 -> 不再召出即为 passed
    const regReport = await runMistakesRegression({
      dataDir: ctx.dataDir,
      timeZone: "Asia/Shanghai",
      db: ctx.db,
      decisionClient: rejectGate,
      promptsDir: PROMPTS_DIR,
    });
    expect(regReport.total).toBe(1);
    expect(regReport.passed).toBe(1);
    expect(regReport.passRate).toBe(1);
  });

  test("回归验证：时间跨年/旬/二十天前解析、纯停用词不退化、路径穿越防护、纯 emoji 零门控开销与错题原时钟回放", async () => {
    // 1) 时间解析边界：去年/前年+月日、旬/初/底、20~99 中文天数
    const nowMs = Date.parse("2026-11-19T15:00:00+08:00");
    const tz = "Asia/Shanghai";

    const lastYearMd = parseStructuredTimeFilter("去年3月5日去看了展", nowMs, tz);
    expect(lastYearMd?.startDay).toBe("2025-03-05");
    expect(lastYearMd?.endDay).toBe("2025-03-05");
    expect(lastYearMd?.semanticQuery).not.toContain("去年3月5日");

    const twoYearsAgoMd = parseStructuredTimeFilter("前年6月1号买的游戏机", nowMs, tz);
    expect(twoYearsAgoMd?.startDay).toBe("2024-06-01");
    expect(twoYearsAgoMd?.endDay).toBe("2024-06-01");

    const lastYearEarlyMar = parseStructuredTimeFilter("去年3月初聊的那件事", nowMs, tz);
    expect(lastYearEarlyMar?.startDay).toBe("2025-03-01");
    expect(lastYearEarlyMar?.endDay).toBe("2025-03-10");

    const lastYearMay = parseStructuredTimeFilter("去年5月份去的公园", nowMs, tz);
    expect(lastYearMay?.startDay).toBe("2025-05-01");
    expect(lastYearMay?.endDay).toBe("2025-05-31");

    const twentyDaysAgo = parseStructuredTimeFilter("二十天前提到的书", nowMs, tz);
    expect(twentyDaysAgo?.startDay).toBe("2026-10-30");
    expect(twentyDaysAgo?.endDay).toBe("2026-10-30");

    const twentyFiveDaysAgo = parseStructuredTimeFilter("二十五天前看的电影", nowMs, tz);
    expect(twentyFiveDaysAgo?.startDay).toBe("2026-10-25");
    expect(twentyFiveDaysAgo?.endDay).toBe("2026-10-25");

    const earlyOct = parseStructuredTimeFilter("10月上旬买的外套", nowMs, tz);
    expect(earlyOct?.startDay).toBe("2026-10-01");
    expect(earlyOct?.endDay).toBe("2026-10-10");

    const lateOct = parseStructuredTimeFilter("10月下旬去的书店", nowMs, tz);
    expect(lateOct?.startDay).toBe("2026-10-20");
    expect(lateOct?.endDay).toBe("2026-10-31");

    // 2) buildSafeFtsQuery：带 extraStopTokens 时，纯基础停用词仍返回 null，不退化为无过滤 OR
    expect(
      buildSafeFtsQuery("今天？什么？", { extraStopTokens: new Set(["小林", "林子"]) }),
    ).toBeNull();
    expect(
      buildSafeFtsQuery("小林子", { extraStopTokens: new Set(["小林", "林子"]) }),
    ).not.toBeNull();

    ctx = await createTestContext();
    ctx.clock.setTime(nowMs);

    // 3) 路径穿越防护：向 saveRecallFeedback 传入 ../config.json 不得读取 dataDir 下的敏感文件
    const fs = await import("node:fs/promises");
    await fs.writeFile(path.join(ctx.dataDir, "config.json"), JSON.stringify({ secret: "TOP_SECRET_KEY" }), "utf8");
    saveRecallFeedback(ctx.db, {
      turnId: "t-traversal",
      cardPath: "../config.json",
      verdict: "noisy",
      nowMs: ctx.clock.now(),
      dataDir: ctx.dataDir,
    });
    const traversalMistake = listRecallMistakes(ctx.db, 10).find((m) => m.turnId === "t-traversal");
    expect(traversalMistake).toBeDefined();
    expect(traversalMistake?.cardExcerptSnapshot).toBe("");

    // 4) 纯 emoji 专名直通免调用决策门控（0 次 LLM 调用）
    await ctx.tools.write(
      "entities/REGISTRY.yaml",
      'entities:\n  orange_cat:\n    name: 阿橘\n    category: pets\n    relation: 家里养的橘猫\n    aliases: ["🐱"]\n',
    );
    await ctx.tools.write(
      "entities/pets/orange_cat.md",
      "---\ntitle: 阿橘（橘猫）\nkind: entity\n---\n爱吃冻干的橘猫。\n",
    );
    let gateCalls = 0;
    const countingGate = {
      async decide(req: { questions: Record<string, DecisionQuestion> }) {
        gateCalls++;
        const answers: Record<string, { noul: number }> = {};
        for (const k of Object.keys(req.questions)) answers[k] = { noul: 0.05 };
        return { answers, backend: "mock-count" };
      },
    };
    const emojiFast = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-reg",
      turnId: "t-emoji-fast",
      query: "🐱",
      decisionClient: countingGate,
      promptsDir: PROMPTS_DIR,
    });
    expect(emojiFast.items.map((i) => i.path)).toEqual(["entities/pets/orange_cat.md"]);
    expect(gateCalls).toBe(0);

    // 5) recall_logs 观测完整性：scoped 时间窗被门控拦截时保留 timeFilterApplied；reranker 路径记录 rerankScore
    await ctx.tools.write(
      "episodes/2026/11/18/ep-tea.md",
      "---\ntitle: 乌龙冷泡茶\nkind: episode\ncreated: 2026-11-18\n---\n昨天下午泡了蜜兰香单丛冷泡茶，回甘很甜。\n",
    );
    const scopedSkipped = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-reg",
      turnId: "t-scoped-skip",
      query: "昨天喝的乌龙冷泡茶挺不错",
      decisionClient: countingGate,
      promptsDir: PROMPTS_DIR,
    });
    expect(scopedSkipped.skipped).toBe(true);
    expect(scopedSkipped.timeFilterApplied).toEqual({
      startDay: "2026-11-18",
      endDay: "2026-11-18",
      fallbackToFull: false,
    });
    const scopedSkipLog = getTurnRecallLog(ctx.db, "t-scoped-skip");
    expect(scopedSkipLog?.outcome).toBe("skipped_gate");
    expect(scopedSkipLog?.timeFilter).toEqual({
      startDay: "2026-11-18",
      endDay: "2026-11-18",
      fallbackToFull: false,
    });

    const mockReranker = {
      modelKey: "mock:rr-obs",
      async rerank(_q: string, docs: string[]) {
        return docs.map((d, index) => ({
          index,
          relevanceScore: d.includes("乌龙冷泡茶") ? 0.88 : 0.05,
        }));
      },
    };
    await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-reg",
      turnId: "t-rerank-log",
      query: "乌龙冷泡茶好喝吗",
      reranker: mockReranker,
      recallConfig: {
        gate: { enabled: false, threshold: 0.5 },
        catalogScanMaxCards: 0,
      },
    });
    const rerankLog = getTurnRecallLog(ctx.db, "t-rerank-log");
    expect(rerankLog?.topCandidates[0]?.path).toBe("episodes/2026/11/18/ep-tea.md");
    expect(rerankLog?.topCandidates[0]?.rerankScore).toBeCloseTo(0.88, 2);

    // 6) 错题回归按原轮次 turn_created_at 回放：5 天后才点错题标记，“昨天”仍按原对话当天解析
    const turnMs = Date.parse("2026-11-19T18:00:00+08:00");
    const feedbackMs = Date.parse("2026-11-24T18:00:00+08:00");
    ctx.clock.setTime(turnMs);
    await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-reg",
      turnId: "t-old-yesterday",
      query: "昨天泡的乌龙冷泡茶怎么样",
      recallConfig: {
        gate: { enabled: false, threshold: 0.5 },
        catalogScanMaxCards: 0,
      },
    });
    // 清除前面测试的 t-traversal 错题，仅测本条 missed 错题
    ctx.db.query("DELETE FROM recall_mistakes WHERE turn_id = 't-traversal'").run();
    saveRecallFeedback(ctx.db, {
      turnId: "t-old-yesterday",
      cardPath: "episodes/2026/11/18/ep-tea.md",
      verdict: "missed",
      nowMs: feedbackMs,
      dataDir: ctx.dataDir,
    });
    const storedMistake = listRecallMistakes(ctx.db, 5)[0];
    expect(storedMistake?.turnCreatedAt).toBe(turnMs);
    expect(storedMistake?.createdAt).toBe(feedbackMs);

    const replayReport = await runMistakesRegression({
      dataDir: ctx.dataDir,
      timeZone: tz,
      db: ctx.db,
      recallConfig: {
        gate: { enabled: false, threshold: 0.5 },
        catalogScanMaxCards: 0,
      },
    });
    expect(replayReport.total).toBe(1);
    expect(replayReport.passed).toBe(1);
    expect(replayReport.items[0]?.recalledPaths).toContain("episodes/2026/11/18/ep-tea.md");

    // 7) 审查修复回归：补录旧日期 episodes/ 严格按路径日期判定窗口（不被补录当天的 created_at 误捞），
    //    且 runMistakesRegression 按时间升序回放同一快照（不因先跑晚轮次导致 state 卡提前过期）
    const backfilledRow = {
      path: "episodes/2026/10/01/ep-backfill.md",
      title: "国庆补录手冲",
      space: "episodes",
      kind: "episode",
      status: "active",
      warmth: "warm" as const,
      pinned: 0,
      date_kind: "neutral",
      when_to_recall: null,
      tags: null,
      expires_at: null,
      access_count: 0,
      last_accessed: null,
      created_at: Date.parse("2026-11-18T12:00:00+08:00"),
      updated_at: Date.parse("2026-11-18T12:00:00+08:00"),
      content_hash: "h-backfill",
    };
    const yesterdayFilter = parseStructuredTimeFilter("昨天手冲咖啡", turnMs, tz)!;
    const { matchesTimeFilter } = await import("../src/memory/recall_query.ts");
    expect(matchesTimeFilter(backfilledRow, yesterdayFilter, tz)).toBe(false);

    // 同一 commit 上：先传入晚于 expiresAt 的错题，再传入早于 expiresAt 的错题，均应准确判定
    await ctx.tools.write(
      "threads/travel/state-packing.md",
      "---\ntitle: 打包清单状态\nkind: state\nstatus: active\nexpires_at: 2026-11-22\n---\n正在准备去京都的打包清单。\n",
    );
    const tBeforeExpire = Date.parse("2026-11-20T10:00:00+08:00");
    const tAfterExpire = Date.parse("2026-11-25T10:00:00+08:00");
    const mixedOrderReport = await runMistakesRegression({
      dataDir: ctx.dataDir,
      timeZone: tz,
      mistakes: [
        {
          id: 101,
          turnId: "t-after-exp",
          sessionId: "s-exp",
          query: "京都出行准备",
          recentTurns: [],
          cardPath: "threads/travel/state-packing.md",
          cardTitle: "打包清单状态",
          cardExcerptSnapshot: "",
          snapshotCommit: null,
          verdict: "noisy",
          note: null,
          turnCreatedAt: tAfterExpire,
          createdAt: tAfterExpire,
        },
        {
          id: 102,
          turnId: "t-before-exp",
          sessionId: "s-exp",
          query: "京都出行准备",
          recentTurns: [],
          cardPath: "threads/travel/state-packing.md",
          cardTitle: "打包清单状态",
          cardExcerptSnapshot: "",
          snapshotCommit: null,
          verdict: "missed",
          note: null,
          turnCreatedAt: tBeforeExpire,
          createdAt: tBeforeExpire,
        },
      ],
      recallConfig: {
        gate: { enabled: false, threshold: 0.5 },
        catalogScanMaxCards: 0,
      },
    });
    expect(mixedOrderReport.total).toBe(2);
    expect(mixedOrderReport.passed).toBe(2);
    // 返回顺序仍与输入 mistakes 一致
    expect(mixedOrderReport.items.map((x) => x.mistakeId)).toEqual([101, 102]);
  });

  test("门控克制与常青保底回归：专名过滤 URL/产品名且尊重门控拦截，时间过滤不误杀 lessons/ 常青卡", async () => {
    ctx = await createTestContext();
    ctx.clock.setTime(Date.parse("2026-11-19T18:00:00+08:00"));

    await ctx.tools.write(
      "entities/REGISTRY.yaml",
      [
        "entities:",
        "  claude:",
        "    name: Claude",
        "    category: agents",
        "    relation: 同事",
        '    aliases: ["大哥Claude"]',
      ].join("\n") + "\n",
    );
    await ctx.tools.write(
      "entities/agents/claude.md",
      "---\ntitle: Claude\nkind: entity\n---\n一起看电影的朋友。\n",
    );
    await ctx.tools.write(
      "lessons/talking-about-style.md",
      "---\ntitle: 不重复声明原则\nkind: lesson\ncreated: 2026-10-01\nupdated: 2026-10-01\n---\n聊敏感话题时不要反复声明立场，直接给客观拆解。\n",
    );
    await ctx.tools.write(
      "episodes/2026/11/18/ep-yesterday-chat.md",
      "---\ntitle: 昨天的复盘\nkind: episode\ncreated: 2026-11-18\n---\n昨天聊了立场与客观拆解的问题。\n",
    );

    const { loadEntityDirectMatches } = await import("../src/memory/recall_query.ts");
    const allRows = ctx.index.listAllRows();
    // 1) URL 与常见产品名短语不误触发本地实体
    const urlHits = await loadEntityDirectMatches(
      path.join(ctx.dataDir, "memory"),
      "你看下 https://platform.claude.com/docs 和 Claude chat 的说明",
      allRows,
    );
    expect(urlHits).toEqual([]);

    // 2) 非空档闲聊即便字面提到实体名，门控判低分时也应拦截（不再强塞专名卡）
    const rejectGate = {
      async decide(req: { questions: Record<string, DecisionQuestion> }) {
        const answers: Record<string, { noul: number }> = {};
        for (const k of Object.keys(req.questions)) answers[k] = { noul: 0.05 };
        return { answers, backend: "mock-reject" };
      },
    };
    const casualMention = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-guard",
      turnId: "t-guard-ent",
      query: "随便聊聊 Claude 今天好像挺忙的",
      decisionClient: rejectGate,
      promptsDir: PROMPTS_DIR,
    });
    expect(casualMention.skipped).toBe(true);
    expect(casualMention.items).toEqual([]);

    // 3) 问“昨天”时，时间窗收窄 episodes/ 但保留老日期的 lessons/ 常青卡共同参与召回
    const yesterdayRes = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-guard",
      turnId: "t-guard-time",
      query: "昨天谁说不重复声明原则的",
      recallConfig: {
        gate: { enabled: false, threshold: 0.5 },
        catalogScanMaxCards: 0,
      },
    });
    expect(yesterdayRes.timeFilterApplied).toEqual({
      startDay: "2026-11-18",
      endDay: "2026-11-18",
      fallbackToFull: false,
    });
    expect(yesterdayRes.items.map((i) => i.path)).toContain("lessons/talking-about-style.md");
  });
});
