import { afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hashBearerToken } from "../src/api/app.ts";
import { VirtualClock } from "../src/core/clock.ts";
import type { DecisionClient, DecisionRequest, DecisionResponse } from "../src/core/decision.ts";
import { readPrompt } from "../src/core/prompts.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import {
  LESSON_MOOD_VALUES,
  LESSON_SITUATION_VALUES,
  LESSON_TIME_VALUES,
  hasValidLessonSlots,
  lessonSlotSignature,
  parseLessonSlots,
} from "../src/memory/lesson_slots.ts";
import {
  classifyVagueLessonTrigger,
  loadLessonSlotsMap,
  renderMemoryRadarBlock,
  runMemoryRadar,
  scanInvalidLessonSlotFindings,
  scanOverlappingLessonTriggerFindings,
  scanVagueLessonTriggerFindings,
} from "../src/memory/radar.ts";
import {
  CN_FOLK_FESTIVALS,
  CN_STATUTORY_CALENDAR,
  FIXED_SOLAR_OBSERVANCES,
  buildAmbientPulseDates,
  clearCalendarOverridesCache,
  isAmbientWorkday,
  loadCalendarOverridesSync,
  parseCalendarOverrides,
  resolveAmbientDayStatus,
  resolveAmbientTomorrowPreview,
} from "../src/perception/ambient.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

let ctx: TestContext | null = null;
const tempDirs: string[] = [];

afterEach(async () => {
  if (ctx) {
    await ctx.cleanup();
    ctx = null;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    clearCalendarOverridesCache(dir);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Spec 14 Slice 1 · lessons/ 写作规范提示词", () => {
  test("reflect.md (v15) 与 _memory-schema.md (v10) 包含 Trigger + Delta + 删除测试 + 150-400 字规范及四类可选槽位", async () => {
    const reflectPrompt = await readPrompt(PROMPTS_DIR, "reflect.md", {
      SHARED_SCHEMA_BLOCK: "",
      REFLECT_SCOPE_BLOCK: "",
    });
    const schemaPrompt = await readPrompt(PROMPTS_DIR, "_memory-schema.md");

    const [reflectRaw, schemaRaw] = await Promise.all([
      fs.readFile(path.join(PROMPTS_DIR, "reflect.md"), "utf8"),
      fs.readFile(path.join(PROMPTS_DIR, "_memory-schema.md"), "utf8"),
    ]);
    expect(reflectRaw).toContain("version: 15");
    expect(reflectPrompt.body).toContain("when_to_recall");
    expect(reflectPrompt.body).toContain("when_activity");
    expect(reflectPrompt.body).toContain("when_time");
    expect(reflectPrompt.body).toContain("可观测线索");
    expect(reflectPrompt.body).toContain("动作差值");
    expect(reflectPrompt.body).toContain("删除测试");
    expect(reflectPrompt.body).toContain("150–400");
    expect(reflectPrompt.body).not.toContain("无硬伤不微调");
    expect(reflectPrompt.body).toContain("先删 → 再改 → 再移 → 最后加");
    expect(reflectPrompt.body).toContain("等价选更短");

    expect(schemaRaw).toContain("version: 10");
    expect(schemaPrompt.body).toContain("明确的情绪/互动状态");
    expect(schemaPrompt.body).toContain("when_mood");
    expect(schemaPrompt.body).toContain("when_situation");
    expect(schemaPrompt.body).toContain("when_activity");
    expect(schemaPrompt.body).toContain("when_time");
    expect(schemaPrompt.body).toContain("删除测试");
    expect(schemaPrompt.body).toContain("150–400");

    // 单一真相源校验：_memory-schema.md 中列出的 when_mood / when_situation / when_time 枚举必须与 lesson_slots.ts 完全一致
    const moodLine = schemaPrompt.body
      .split("\n")
      .find((line) => line.includes("- `when_mood`："));
    const situationLine = schemaPrompt.body
      .split("\n")
      .find((line) => line.includes("- `when_situation`："));
    const activityLine = schemaPrompt.body
      .split("\n")
      .find((line) => line.includes("- `when_activity`："));
    const timeLine = schemaPrompt.body
      .split("\n")
      .find((line) => line.includes("- `when_time`："));
    expect(moodLine).toBeDefined();
    expect(situationLine).toBeDefined();
    expect(activityLine).toBeDefined();
    expect(timeLine).toBeDefined();
    const extractEnumIds = (line: string, fieldName: string): string[] =>
      [...line.matchAll(/`([a-z_]+)`/g)]
        .map((m) => m[1]!)
        .filter((id) => id !== fieldName);
    expect(extractEnumIds(moodLine!, "when_mood")).toEqual([...LESSON_MOOD_VALUES]);
    expect(extractEnumIds(situationLine!, "when_situation")).toEqual([...LESSON_SITUATION_VALUES]);
    expect(extractEnumIds(activityLine!, "when_activity")).toEqual([
      "cowatch",
      "cinema",
      "listening",
      "reading",
      "writing",
    ]);
    expect(extractEnumIds(timeLine!, "when_time")).toEqual([...LESSON_TIME_VALUES]);
  });
});

describe("Spec 14 Slice 1 · Radar 0-token 泛化旧 lesson 巡检（vague_lesson_trigger）", () => {
  test("classifyVagueLessonTrigger 精准拦截缺失/过短/无区分度泛词，放行具体可观测线索与明确情绪分歧状态", () => {
    // 缺失 / 空白
    expect(classifyVagueLessonTrigger(null)).toMatchObject({ vague: true, category: "missing" });
    expect(classifyVagueLessonTrigger("   ")).toMatchObject({ vague: true, category: "missing" });

    // 过短（< 6 字）
    expect(classifyVagueLessonTrigger("任何时候")).toMatchObject({ vague: true, category: "too_short" });
    expect(classifyVagueLessonTrigger("聊天时")).toMatchObject({ vague: true, category: "too_short" });
    expect(classifyVagueLessonTrigger("日常闲聊时")).toMatchObject({ vague: true, category: "too_short" });

    // 长度 >= 6 但纯无区分度泛词
    expect(classifyVagueLessonTrigger("平时日常聊天的时候")).toMatchObject({ vague: true, category: "abstract" });
    expect(classifyVagueLessonTrigger("日常闲聊或日常沟通时")).toMatchObject({ vague: true, category: "abstract" });
    expect(classifyVagueLessonTrigger("任何时候或所有场景下")).toMatchObject({ vague: true, category: "abstract" });

    // 明确情绪/分歧状态（交由 Slice 3 高置信语义态承接）-> 不误报
    expect(classifyVagueLessonTrigger("对方心情不好时").vague).toBe(false);
    expect(classifyVagueLessonTrigger("沟通有分歧的时候").vague).toBe(false);
    expect(classifyVagueLessonTrigger("当对方不开心或焦虑的时候").vague).toBe(false);

    // 具体可观测线索 -> 不误报
    expect(classifyVagueLessonTrigger("一起看电影（cowatch）暂停或对方感叹画面时").vague).toBe(false);
    expect(classifyVagueLessonTrigger("对方深夜发消息吐槽工作卡壳、回复变短时").vague).toBe(false);
    expect(classifyVagueLessonTrigger("工作日早上九点半前").vague).toBe(false);
    expect(classifyVagueLessonTrigger("对方生气不回消息超过半小时时").vague).toBe(false);
    expect(classifyVagueLessonTrigger("汇报复杂问题时").vague).toBe(false);
  });

  test("scanVagueLessonTriggerFindings 仅扫活跃 warm lessons，接入 weekly 雷达且不扰动非反思 bedtime", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T12:00:00+08:00") });

    // 1. 缺失 when_to_recall -> 命中（最高严重度）
    await ctx.tools.write(
      "lessons/missing-trigger.md",
      `---\ntitle: 经验·缺触发词\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\n---\n\n具体做法。\n`,
    );
    // 2. 过短 -> 命中
    await ctx.tools.write(
      "lessons/short-trigger.md",
      `---\ntitle: 经验·太短\nstatus: active\ncreated: 2026-12-02\nupdated: 2026-12-02\nwhen_to_recall: 聊天时\n---\n\n具体做法。\n`,
    );
    // 3. 纯无区分度泛词 -> 命中
    await ctx.tools.write(
      "lessons/abstract-trigger.md",
      `---\ntitle: 经验·太泛\nstatus: active\ncreated: 2026-12-03\nupdated: 2026-12-03\nwhen_to_recall: 平时日常闲聊或日常沟通的时候\n---\n\n具体做法。\n`,
    );
    // 4. 具体可观测触发 -> 不命中
    await ctx.tools.write(
      "lessons/cowatch-pacing.md",
      `---\ntitle: 经验·伴看不剧透\nstatus: active\ncreated: 2026-12-04\nupdated: 2026-12-04\nwhen_to_recall: 一起看电影（cowatch）暂停或对方感叹画面时\n---\n\n先顺着当下镜头聊，不提前剧透后续反转。\n`,
    );
    // 5. obsolete 与 cold -> 跳过
    await ctx.tools.write(
      "lessons/obsolete-vague.md",
      `---\ntitle: 经验·已废止\nstatus: obsolete\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 任何时候\n---\n\n旧规则。\n`,
    );
    await ctx.tools.write(
      "lessons/cold-vague.md",
      `---\ntitle: 经验·冷态\nstatus: active\nwarmth: cold\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 任何时候\n---\n\n冷规则。\n`,
    );

    const findings = scanVagueLessonTriggerFindings({
      memoryIndex: ctx.index,
      nowMs: ctx.clock.now(),
    });
    expect(findings.map((f) => f.targetPath)).toEqual([
      "lessons/missing-trigger.md",
      "lessons/short-trigger.md",
      "lessons/abstract-trigger.md",
    ]);
    expect(findings.every((f) => f.kind === "vague_lesson_trigger")).toBe(true);

    // 非反思 bedtime 渲染时屏蔽 vague_lesson_trigger，反思/weekly 正常渲染
    const bedtimeBlock = renderMemoryRadarBlock(findings, {
      scope: "bedtime",
      includeOpenBoard: false,
    });
    expect(bedtimeBlock).toBeNull();

    // weekly runMemoryRadar 即使无 decisionClient、无新卡也能纯本地扫出
    const weeklyRes = await runMemoryRadar({
      db: ctx.db,
      dataDir: ctx.dataDir,
      clock: ctx.clock,
      memoryIndex: ctx.index,
      scope: "weekly",
      newCardPaths: [],
    });
    expect(weeklyRes.executed).toBe(true);
    expect(weeklyRes.reflectGateHint).toBeNull();
    expect(weeklyRes.renderedBlock).toContain("[经验触发过于泛化 / 可考虑细化]");
    expect(weeklyRes.renderedBlock).toContain("lessons/missing-trigger.md");
    expect(weeklyRes.renderedBlock).toContain("lessons/short-trigger.md");
    expect(weeklyRes.renderedBlock).toContain("lessons/abstract-trigger.md");
    expect(weeklyRes.renderedBlock).not.toContain("lessons/cowatch-pacing.md");
  });

  test("renderMemoryRadarBlock 在 weekly 模式下为 vague_lesson_trigger 预留保底名额，避免被高优线索饿死", () => {
    const mixedFindings = [
      ...Array.from({ length: 5 }, (_, i) => ({
        kind: "contradiction" as const,
        score: 0.9 - i * 0.02,
        source: "pair" as const,
        newCardPath: `episodes/2026/12/20/ep-${i}.md`,
        newCardTitle: `新卡${i}`,
        targetPath: `entities/old-${i}.md`,
        targetTitle: `旧卡${i}`,
        detail: `contradiction=0.${90 - i * 2}`,
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        kind: "stale" as const,
        score: 0.8 - i * 0.02,
        source: "stale" as const,
        targetPath: `threads/work/item-${i}.md`,
        targetTitle: `线索${i}`,
        detail: `已 ${120 + i} 天无更新`,
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        kind: "vague_lesson_trigger" as const,
        score: 0.65 - i * 0.05,
        source: "lesson_hygiene" as const,
        targetPath: `lessons/vague-${i}.md`,
        targetTitle: `泛化经验${i}`,
        detail: "when_to_recall 过于抽象泛化",
      })),
    ];

    const block = renderMemoryRadarBlock(mixedFindings, {
      scope: "weekly",
      includeOpenBoard: true,
      maxItems: 8,
    });
    expect(block).not.toBeNull();
    // 总条数仍严格为 8（6 条高优 + 2 条保底 vague_lesson_trigger）
    const bulletLines = block!.split("\n").filter((l) => l.startsWith("- "));
    expect(bulletLines.length).toBe(8);
    expect(block).toContain("[经验触发过于泛化 / 可考虑细化]");
    expect(block).toContain("lessons/vague-0.md");
    expect(block).toContain("lessons/vague-1.md");
    expect(block).not.toContain("lessons/vague-2.md");
  });

  test("scanOverlappingLessonTriggerFindings 精准发现触发撞车卡对，跳过非活跃/泛化/无关卡并屏蔽非反思 bedtime", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T12:00:00+08:00") });

    // 高度重合的一对活跃经验卡 -> 命中
    await ctx.tools.write(
      "lessons/cowatch-a.md",
      `---\ntitle: 经验·伴看暂停节奏\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 一起看电影（cowatch）暂停或对方感叹画面时\n---\n\n顺着当下镜头聊，不抢话。\n`,
    );
    await ctx.tools.write(
      "lessons/cowatch-b.md",
      `---\ntitle: 经验·伴看暂停不剧透\nstatus: active\ncreated: 2026-12-02\nupdated: 2026-12-02\nwhen_to_recall: 一起看电影（cowatch）暂停讨论画面时\n---\n\n不提前剧透后续剧情。\n`,
    );
    // 不同场景的活跃卡 -> 不误报
    await ctx.tools.write(
      "lessons/late-night-work.md",
      `---\ntitle: 经验·深夜吐槽工作\nstatus: active\ncreated: 2026-12-03\nupdated: 2026-12-03\nwhen_to_recall: 对方深夜发消息吐槽工作卡壳、回复变短时\n---\n\n先接住情绪，不直接列方案。\n`,
    );
    // obsolete 即使完全同触发词也跳过
    await ctx.tools.write(
      "lessons/cowatch-old.md",
      `---\ntitle: 经验·旧伴看规则\nstatus: obsolete\ncreated: 2026-11-01\nupdated: 2026-11-01\nwhen_to_recall: 一起看电影（cowatch）暂停或对方感叹画面时\n---\n\n旧规则。\n`,
    );

    const overlaps = scanOverlappingLessonTriggerFindings({
      memoryIndex: ctx.index,
      nowMs: ctx.clock.now(),
    });
    expect(overlaps.length).toBe(1);
    expect(overlaps[0]).toMatchObject({
      kind: "overlapping_lesson_trigger",
      source: "lesson_hygiene",
      newCardPath: "lessons/cowatch-a.md",
      targetPath: "lessons/cowatch-b.md",
    });

    // 非反思 bedtime 屏蔽 lesson_hygiene
    expect(
      renderMemoryRadarBlock(overlaps, { scope: "bedtime", includeOpenBoard: false }),
    ).toBeNull();

    // weekly 雷达自动带出触发撞车区块
    const weeklyRes = await runMemoryRadar({
      db: ctx.db,
      dataDir: ctx.dataDir,
      clock: ctx.clock,
      memoryIndex: ctx.index,
      scope: "weekly",
      newCardPaths: [],
    });
    expect(weeklyRes.renderedBlock).toContain("[经验触发高度重合 / 可考虑合并或划清边界]");
    expect(weeklyRes.renderedBlock).toContain("lessons/cowatch-a.md");
    expect(weeklyRes.renderedBlock).toContain("lessons/cowatch-b.md");
  });

  test("when_mood / when_situation 解析、合法槽位免检短触发、写卡软提醒与 Radar 槽位撞车/未知枚举体检", async () => {
    // 1. parseLessonSlots 宽容解析与签名
    const parsedSingle = parseLessonSlots({
      when_mood: "LOW",
      when_situation: ["venting", "Venting", "bogus_sit"],
      when_activity: "cowatch",
    });
    expect(parsedSingle).toEqual({
      mood: ["low"],
      situation: ["venting"],
      unknown: ["when_situation: bogus_sit"],
      hasHardFactSlots: true,
    });
    expect(hasValidLessonSlots(parsedSingle)).toBe(true);
    expect(lessonSlotSignature(parsedSingle)).toBe("mood=low;situation=venting");
    expect(
      lessonSlotSignature(parseLessonSlots({ when_mood: ["tired", "low"] })),
    ).toBe(lessonSlotSignature(parseLessonSlots({ when_mood: ["low", "tired"] })));
    expect(lessonSlotSignature(parseLessonSlots({ when_mood: ["unknown_only"] }))).toBeNull();

    // 2. classifyVagueLessonTrigger：有合法槽位时放行短句，但缺失 when_to_recall 仍拦截；仅未知槽位不豁免
    const lowSlot = parseLessonSlots({ when_mood: ["low"] });
    const conflictSlot = parseLessonSlots({ when_situation: ["conflict"] });
    const unknownOnlySlot = parseLessonSlots({ when_mood: ["sad"] });
    expect(classifyVagueLessonTrigger("心情不好时", lowSlot).vague).toBe(false);
    expect(classifyVagueLessonTrigger("吵架时", conflictSlot).vague).toBe(false);
    expect(classifyVagueLessonTrigger("   ", lowSlot)).toMatchObject({
      vague: true,
      category: "missing",
    });
    expect(classifyVagueLessonTrigger("心情不好时", unknownOnlySlot)).toMatchObject({
      vague: true,
      category: "too_short",
    });

    // 3. 写卡软提醒 + Radar 端到端
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-12-27T12:00:00+08:00") });

    // 短触发 + 合法 when_mood -> 写入无槽位提醒，Radar 不报 vague_lesson_trigger
    const okWriteA = await ctx.tools.write(
      "lessons/low-mood-a.md",
      `---\ntitle: 经验·低落先接住\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\nwhen_to_recall: 心情不好时\nwhen_mood: [low]\n---\n\n先陪着听，不急着给方案。\n`,
    );
    expect(okWriteA.ok).toBe(true);
    expect(okWriteA.output).not.toContain("不在可选值内");

    // 另一张字面完全不同但同样只填 when_mood: [low] 的卡 -> 命中槽位撞车
    const okWriteB = await ctx.tools.write(
      "lessons/low-mood-b.md",
      `---\ntitle: 经验·委屈时别讲道理\nstatus: active\ncreated: 2026-12-02\nupdated: 2026-12-02\nwhen_to_recall: 对方委屈闷闷不乐的时候\nwhen_mood: [low]\n---\n\n克制不翻旧账、不顺手讲道理。\n`,
    );
    expect(okWriteB.ok).toBe(true);

    // 同样 when_mood: [low]，但带了硬事实槽位 when_time -> 已区分，不与上面两张报槽位撞车
    await ctx.tools.write(
      "lessons/low-mood-night.md",
      `---\ntitle: 经验·深夜情绪崩盘\nstatus: active\ncreated: 2026-12-03\nupdated: 2026-12-03\nwhen_to_recall: 深夜突然emo睡不着时\nwhen_mood: [low]\nwhen_time: [late_night]\n---\n\n放慢节奏，陪到对方愿意去睡。\n`,
    );

    // 未知枚举值 -> 不拒写（NG-2），但写入返回值带软提醒，且 Radar 报 invalid_lesson_slot
    const unknownWrite = await ctx.tools.write(
      "lessons/unknown-slot.md",
      `---\ntitle: 经验·写错槽位\nstatus: active\ncreated: 2026-12-04\nupdated: 2026-12-04\nwhen_to_recall: 对方吐槽加班太累想发牢骚时\nwhen_mood: [exhausted]\nwhen_situation: [venting, complaining]\n---\n\n先顺着一起吐槽，不急着劝早睡。\n`,
    );
    expect(unknownWrite.ok).toBe(true);
    expect(unknownWrite.output).toContain("when_mood: exhausted");
    expect(unknownWrite.output).toContain("when_situation: complaining");
    expect(unknownWrite.output).toContain("不在可选值内");

    // obsolete 含未知枚举 -> Radar 跳过
    await ctx.tools.write(
      "lessons/obsolete-unknown-slot.md",
      `---\ntitle: 经验·已废止坏槽位\nstatus: obsolete\ncreated: 2026-11-01\nupdated: 2026-11-01\nwhen_to_recall: 对方吐槽加班太累想发牢骚时\nwhen_mood: [bad_value]\n---\n\n旧经验。\n`,
    );

    const slotsMap = await loadLessonSlotsMap(
      path.join(ctx.dataDir, "memory"),
      ctx.index,
      ctx.clock.now(),
    );
    expect(
      scanVagueLessonTriggerFindings({
        memoryIndex: ctx.index,
        nowMs: ctx.clock.now(),
        lessonSlots: slotsMap,
      }),
    ).toEqual([]);

    const invalidFindings = scanInvalidLessonSlotFindings({
      memoryIndex: ctx.index,
      nowMs: ctx.clock.now(),
      lessonSlots: slotsMap,
    });
    expect(invalidFindings.length).toBe(1);
    expect(invalidFindings[0]).toMatchObject({
      kind: "invalid_lesson_slot",
      source: "lesson_hygiene",
      targetPath: "lessons/unknown-slot.md",
    });
    expect(invalidFindings[0]!.detail).toContain("when_mood: exhausted");
    expect(invalidFindings[0]!.detail).toContain("when_situation: complaining");

    const overlapFindings = scanOverlappingLessonTriggerFindings({
      memoryIndex: ctx.index,
      nowMs: ctx.clock.now(),
      lessonSlots: slotsMap,
    });
    expect(overlapFindings.length).toBe(1);
    expect(overlapFindings[0]).toMatchObject({
      kind: "overlapping_lesson_trigger",
      source: "lesson_hygiene",
      newCardPath: "lessons/low-mood-a.md",
      targetPath: "lessons/low-mood-b.md",
    });
    expect(overlapFindings[0]!.detail).toContain("when_mood: low");

    // 非反思 bedtime 屏蔽 invalid_lesson_slot，weekly 雷达完整输出
    expect(
      renderMemoryRadarBlock(invalidFindings, { scope: "bedtime", includeOpenBoard: false }),
    ).toBeNull();
    const weeklyRes = await runMemoryRadar({
      db: ctx.db,
      dataDir: ctx.dataDir,
      clock: ctx.clock,
      memoryIndex: ctx.index,
      scope: "weekly",
      newCardPaths: [],
    });
    expect(weeklyRes.renderedBlock).toContain("[经验触发高度重合 / 可考虑合并或划清边界]");
    expect(weeklyRes.renderedBlock).toContain("[经验槽位取值无法识别 / 可考虑修正]");
    expect(weeklyRes.renderedBlock).toContain("lessons/unknown-slot.md");
    expect(weeklyRes.renderedBlock).not.toContain("[经验触发过于泛化 / 可考虑细化]");
  });
});

describe("Spec 14 Slice 1 · ambient.ts 节假日三表、本地覆盖校验与明日拐点", () => {
  test("三表分轨：2027 国办正式法定表、2025–2030 民俗农历表、MM-DD 公历文化节点表准确无误", () => {
    // 2027 法定节假日与调休（国办发明电〔2026〕10号）
    expect(CN_STATUTORY_CALENDAR["2027-01-01"]).toEqual({ kind: "holiday", label: "元旦假期" });
    expect(CN_STATUTORY_CALENDAR["2027-01-31"]).toEqual({ kind: "workday_makeup", label: "春节调休补班" });
    expect(CN_STATUTORY_CALENDAR["2027-02-05"]).toEqual({ kind: "holiday", label: "春节假期" });
    expect(CN_STATUTORY_CALENDAR["2027-02-13"]).toEqual({ kind: "holiday", label: "春节假期" });
    expect(CN_STATUTORY_CALENDAR["2027-02-14"]).toEqual({ kind: "workday_makeup", label: "春节调休补班" });
    expect(CN_STATUTORY_CALENDAR["2027-04-05"]).toEqual({ kind: "holiday", label: "清明假期" });
    expect(CN_STATUTORY_CALENDAR["2027-05-05"]).toEqual({ kind: "holiday", label: "劳动节假期" });
    expect(CN_STATUTORY_CALENDAR["2027-05-08"]).toEqual({ kind: "workday_makeup", label: "劳动节调休补班" });
    expect(CN_STATUTORY_CALENDAR["2027-06-09"]).toEqual({ kind: "holiday", label: "端午假期" });
    expect(CN_STATUTORY_CALENDAR["2027-09-15"]).toEqual({ kind: "holiday", label: "中秋假期" });
    expect(CN_STATUTORY_CALENDAR["2027-09-26"]).toEqual({ kind: "workday_makeup", label: "国庆调休补班" });
    expect(CN_STATUTORY_CALENDAR["2027-10-07"]).toEqual({ kind: "holiday", label: "国庆假期" });
    expect(CN_STATUTORY_CALENDAR["2027-10-09"]).toEqual({ kind: "workday_makeup", label: "国庆调休补班" });

    // 未覆盖法定年份（2028-10-01）不乱猜，返回 null
    expect(resolveAmbientDayStatus("2028-10-01", "CN")).toBeNull();

    // 民俗表覆盖 2025–2030，且 2028/2030 不依赖法定放假表
    expect(CN_FOLK_FESTIVALS["2027-02-05"]).toBe("除夕");
    expect(CN_FOLK_FESTIVALS["2027-06-09"]).toBe("端午节");
    expect(CN_FOLK_FESTIVALS["2027-09-15"]).toBe("中秋节");
    expect(CN_FOLK_FESTIVALS["2028-10-03"]).toBe("中秋节");
    expect(CN_FOLK_FESTIVALS["2030-02-02"]).toBe("除夕");
    expect(resolveAmbientDayStatus("2028-10-03", "CN")).toMatchObject({
      kind: "folk",
      label: "中秋节",
    });

    // 连休区分第 N/M 天与最后一天，单日法定假与正日融合展示
    expect(resolveAmbientDayStatus("2027-02-05", "CN")).toMatchObject({
      kind: "holiday",
      label: "除夕（春节假期第 1/9 天）",
      holidayDayIndex: 1,
      holidayTotalDays: 9,
    });
    expect(resolveAmbientDayStatus("2027-06-09", "CN")).toMatchObject({
      kind: "holiday",
      label: "端午节（法定放假）",
      holidayDayIndex: 1,
      holidayTotalDays: 1,
    });
    expect(resolveAmbientDayStatus("2027-10-04", "CN")).toMatchObject({
      kind: "holiday",
      label: "国庆假期（第 4/7 天）",
    });
    expect(resolveAmbientDayStatus("2027-10-07", "CN")).toMatchObject({
      kind: "holiday",
      label: "国庆假期（最后一天）",
    });

    // 公历非放假文化节点跨年复用，且绝不改变工作日/休息日判定
    expect(FIXED_SOLAR_OBSERVANCES["12-24"]).toBe("平安夜");
    expect(FIXED_SOLAR_OBSERVANCES["12-31"]).toBe("跨年夜");
    expect(resolveAmbientDayStatus("2026-12-24", "CN")).toMatchObject({
      kind: "observance",
      label: "平安夜",
    });
    expect(isAmbientWorkday("2026-12-24", "CN")).toBe(true); // 周四平安夜仍为工作日
    expect(isAmbientWorkday("2026-10-31", "CN")).toBe(false); // 周六万圣夜仍为休息日
    expect(isAmbientWorkday("2027-01-31", "CN")).toBe(true); // 调休周日为工作日
    expect(isAmbientWorkday("2027-02-05", "CN")).toBe(false); // 法定假周五为休息日

    // 调休补班与公历节点重合（2026-02-14）兼顾两者
    expect(resolveAmbientDayStatus("2026-02-14", "CN")?.label).toBe("春节调休补班 · 情人节");
    expect(resolveAmbientDayStatus("2026-12-24", "NONE")).toBeNull();
  });

  test("resolveAmbientTomorrowPreview 精准覆盖四类高价值拐点，普通日返回 null", () => {
    // 1. 明日调休补班
    expect(resolveAmbientTomorrowPreview("2027-01-30", "CN")).toEqual({
      kind: "workday_makeup",
      label: "春节调休补班（工作日）",
    });
    expect(resolveAmbientTomorrowPreview("2027-02-13", "CN")).toEqual({
      kind: "workday_makeup",
      label: "春节调休补班（工作日） · 情人节",
    });

    // 2. 明日收假上班（连休最后一天且明日为正常工作日）
    expect(resolveAmbientTomorrowPreview("2026-10-07", "CN")).toEqual({
      kind: "back_to_work",
      label: "收假上班",
    });
    expect(resolveAmbientTomorrowPreview("2027-10-07", "CN")).toEqual({
      kind: "back_to_work",
      label: "收假上班 · 重阳节",
    });
    // 单日周三假期次日不误报收假上班
    expect(resolveAmbientTomorrowPreview("2027-06-09", "CN")).toBeNull();

    // 3. 明日开始放假
    expect(resolveAmbientTomorrowPreview("2027-04-30", "CN")).toEqual({
      kind: "holiday_start",
      label: "劳动节假期开始",
    });
    expect(resolveAmbientTomorrowPreview("2027-02-04", "CN")).toEqual({
      kind: "holiday_start",
      label: "春节假期开始（除夕）",
    });
    expect(resolveAmbientTomorrowPreview("2026-12-31", "CN")).toEqual({
      kind: "holiday_start",
      label: "元旦假期开始",
    });
    // 单日法定假前一天不写“假期开始”，直接标正日 + 法定放假
    expect(resolveAmbientTomorrowPreview("2027-06-08", "CN")).toEqual({
      kind: "holiday_start",
      label: "端午节（法定放假）",
    });
    expect(resolveAmbientTomorrowPreview("2027-09-14", "CN")).toEqual({
      kind: "holiday_start",
      label: "中秋节（法定放假）",
    });

    // 4. 明日重要民俗正日或核心文化节点
    expect(resolveAmbientTomorrowPreview("2026-12-23", "CN")).toEqual({
      kind: "observance",
      label: "平安夜",
    });
    expect(resolveAmbientTomorrowPreview("2026-12-24", "CN")).toEqual({
      kind: "observance",
      label: "圣诞节",
    });
    expect(resolveAmbientTomorrowPreview("2026-12-30", "CN")).toEqual({
      kind: "observance",
      label: "跨年夜",
    });
    expect(resolveAmbientTomorrowPreview("2028-10-02", "CN")).toEqual({
      kind: "folk",
      label: "中秋节",
    });

    // 普通日及非核心文化节点前一日返回 null
    expect(resolveAmbientTomorrowPreview("2026-03-10", "CN")).toBeNull();
    expect(resolveAmbientTomorrowPreview("2026-03-31", "CN")).toBeNull();
    expect(resolveAmbientTomorrowPreview("2026-10-03", "CN")).toBeNull();
  });

  test("calendar_overrides.json 支持 YYYY-MM-DD / MM-DD 覆盖、disabled、workday 改回与单条容错校验", async () => {
    const warnings: string[] = [];
    const parsed = parseCalendarOverrides(
      {
        "2026-02-30": { kind: "holiday", label: "非法日期" },
        "13-01": { kind: "observance", label: "非法月份" },
        "2026-07-01": { kind: "party", label: "非法类型" },
        "2026-07-02": { kind: "observance", label: "   " },
        "2026-07-03": { kind: "observance", label: "含<tag>注入" },
        "04-01": { disabled: true },
        "02-14": { disabled: true },
        "2026-10-01": { kind: "workday", label: "普通工作日" },
        "05-20": { kind: "observance", label: "表白日" },
        "2027-03-18": { kind: "holiday", label: "公司司庆假" },
        "2027-03-19": { kind: "holiday", label: "公司司庆假" },
      },
      (msg) => warnings.push(msg),
    );

    // 5 条错误项均告警跳过，其余合法项全部保留
    expect(warnings.length).toBe(5);
    expect(resolveAmbientDayStatus("2026-04-01", "CN", parsed)).toBeNull();
    // 周期禁用 02-14 仅关闭情人节，不误杀同日法定调休补班
    expect(resolveAmbientDayStatus("2026-02-14", "CN", parsed)?.label).toBe("春节调休补班");
    // 改回普通工作日
    expect(resolveAmbientDayStatus("2026-10-01", "CN", parsed)).toBeNull();
    expect(isAmbientWorkday("2026-10-01", "CN", parsed)).toBe(true);
    // 自定义周期文化节点与单年假期
    expect(resolveAmbientDayStatus("2027-05-20", "CN", parsed)).toMatchObject({
      kind: "observance",
      label: "表白日",
    });
    expect(resolveAmbientTomorrowPreview("2027-05-19", "CN", parsed)).toEqual({
      kind: "observance",
      label: "表白日",
    });
    // 自定义 2 天假期落在周四/周五，周六不误报收假上班
    expect(resolveAmbientDayStatus("2027-03-18", "CN", parsed)?.label).toBe("公司司庆假（第 1/2 天）");
    expect(resolveAmbientTomorrowPreview("2027-03-19", "CN", parsed)).toBeNull();

    // 磁盘热读取与缓存刷新
    const dir = path.join(os.tmpdir(), `psyber-ambient-ov-${crypto.randomUUID()}`);
    tempDirs.push(dir);
    await fs.mkdir(dir, { recursive: true });
    expect(loadCalendarOverridesSync(dir)).toEqual({ exact: {}, recurring: {} });
    await fs.writeFile(
      path.join(dir, "calendar_overrides.json"),
      JSON.stringify({ "12-24": { disabled: true } }),
      "utf8",
    );
    const loaded = loadCalendarOverridesSync(dir);
    expect(resolveAmbientDayStatus("2026-12-24", "CN", loaded)).toBeNull();
    // 等价路径写法共享同一归一化缓存键，且清理生效
    const loadedViaDot = loadCalendarOverridesSync(path.join(dir, "."));
    expect(loadedViaDot).toBe(loaded);
    clearCalendarOverridesCache(path.join(dir, "."));

    // 调休补班与同日同名 folk/observance 去重；次日民俗正日与核心文化节点同日时保留两者
    const dupOverrides = parseCalendarOverrides({
      "2026-02-14": { kind: "folk", label: "情人节" },
      "2026-12-25": { kind: "folk", label: "冬日聚会" },
    });
    expect(resolveAmbientDayStatus("2026-02-14", "CN", dupOverrides)?.label).toBe(
      "春节调休补班 · 情人节",
    );
    expect(resolveAmbientTomorrowPreview("2026-12-24", "CN", dupOverrides)).toEqual({
      kind: "folk",
      label: "冬日聚会 · 圣诞节",
    });
  });

  test("buildAmbientPulseDates 仅在正日/文化节点/假期首日/调休/明日拐点附入 [公共节日]，连休中段零刷屏", () => {
    expect(buildAmbientPulseDates("2026-10-01", "CN")).toEqual([
      "[公共节日] 今天：国庆假期（第 1/7 天）",
    ]);
    expect(buildAmbientPulseDates("2026-10-03", "CN")).toEqual([]);
    expect(buildAmbientPulseDates("2026-10-07", "CN")).toEqual([
      "[公共节日] 明天：收假上班",
    ]);
    expect(buildAmbientPulseDates("2026-12-24", "CN")).toEqual([
      "[公共节日] 今天：平安夜",
      "[公共节日] 明天：圣诞节",
    ]);
  });

  test("端到端集成：PerceptionHub.renderContextLine 与 Pulse snapshot 透传公共节日及覆盖生效", async () => {
    const dataDir = path.join(os.tmpdir(), `psyber-spec14-s1-${crypto.randomUUID()}`);
    tempDirs.push(dataDir);
    const clock = new VirtualClock(Date.parse("2026-12-24T12:00:00+08:00"), "Asia/Shanghai");
    const mockModel = new MockChatModel();
    let capturedPulseInput = "";

    const fakeDecision: DecisionClient = {
      async decide(req: DecisionRequest): Promise<DecisionResponse> {
        capturedPulseInput = req.input;
        return {
          answers: { worth_reaching_out: { noul: 0.1 } },
        };
      },
    };

    const runtime = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel: mockModel,
      decisionClient: fakeDecision,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      desktopSender: async () => {},
    });

    try {
      const rawToken = "psyber-spec14-s1-token";
      runtime.config.auth.devices = [
        {
          deviceId: "dev-spec14",
          deviceName: "Test",
          platform: "macos",
          tokenHash: hashBearerToken(rawToken),
          createdAt: clock.now(),
          lastSeenAt: clock.now(),
        },
      ];
      const headers = {
        Authorization: `Bearer ${rawToken}`,
        "Content-Type": "application/json",
      };
      // 写入一条历史消息并推进 3 小时，避免硬门禁因近期活跃或空互动跳过
      runtime.events.append({
        sessionId: "sess-spec14",
        role: "user",
        kind: "chat",
        content: "早安",
      });
      clock.advance(3 * 3_600_000);
      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          perception: {
            enabled: true,
            ambient: { enabled: true, region: "CN" },
          },
          pulse: { mode: "shadow", threshold: 0.65 },
        }),
      });

      // 写入一条个人纪念日，验证个人日子与 [公共节日] 共存且清晰区分
      await fs.writeFile(
        path.join(dataDir, "memory", "core", "dates.md"),
        `---\ntitle: 重要日子\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\n---\n\n- [12-24 | celebrate] 第一次一起吃火锅\n`,
        "utf8",
      );

      const line = runtime.perception.renderContextLine({ activeChatRecent: false }) ?? "";
      expect(line).toContain("今日：平安夜");
      expect(line).toContain("明日：圣诞节");

      await runtime.tickHeartbeat();
      expect(capturedPulseInput).toContain("今天：第一次一起吃火锅");
      expect(capturedPulseInput).toContain("[公共节日] 今天：平安夜");
      expect(capturedPulseInput).toContain("[公共节日] 明天：圣诞节");

      // 覆盖关闭平安夜后，<perception> 立即反映变更
      await fs.writeFile(
        path.join(dataDir, "calendar_overrides.json"),
        JSON.stringify({ "12-24": { disabled: true } }),
        "utf8",
      );
      const lineAfterDisable = runtime.perception.renderContextLine({ activeChatRecent: false }) ?? "";
      expect(lineAfterDisable).not.toContain("今日：平安夜");
      expect(lineAfterDisable).toContain("明日：圣诞节");
    } finally {
      await runtime.stop();
    }
  });
});
