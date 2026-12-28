import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { VirtualClock } from "../src/core/clock.ts";
import { initDataDir, loadOrCreateConfig, saveConfig } from "../src/core/config.ts";
import { saveCredentials } from "../src/core/credentials.ts";
import { openDatabase, runMigrations } from "../src/core/db.ts";
import {
  commitMemoryPaths,
  getMemoryHeadCommit,
  initMemoryGitRepo,
  listChangedMemoryPathsSince,
} from "../src/core/git.ts";
import {
  evaluateAndRunReflect,
  isSubstantiveReflectPath,
  isSundayDay,
  isWeeklyReflectDue,
  maybeRunReflectAfterBedtime,
  mostRecentSundayOnOrBefore,
  type DecisionClient,
  type DecisionRequest,
  type DecisionResponse,
} from "../src/engine/reflect.ts";
import type { ChatModelClient, ChatStreamChunk, ChatStreamRequest } from "../src/llm/client.ts";
import {
  DynamicDecisionClient,
  GeminiDecisionClient,
  isGeminiDecisionModel,
  LlmFallbackDecisionClient,
} from "../src/llm/decision.ts";
import {
  buildEmbeddingClient,
  DynamicEmbeddingClient,
  GeminiEmbeddingClient,
  isEmbeddingModelId,
  normalizeL2,
  OpenAiEmbeddingClient,
} from "../src/llm/embedding.ts";
import {
  buildRerankerClient,
  DynamicRerankerClient,
  HttpRerankerClient,
  isRerankerModelId,
} from "../src/llm/reranker.ts";
import { discoverProviderModels, resolveByokSlot, testModelConnection } from "../src/llm/router.ts";
import { checkTidyStageWritePath, runMemoryTidyTask } from "../src/engine/tidy.ts";
import { MemoryIndex } from "../src/memory/index.ts";
import { buildCoreBudgetWatermark } from "../src/memory/radar.ts";
import { MemoryTools } from "../src/memory/tools.ts";
import { EventStore } from "../src/store/events.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function setupMemoryEnv(startIso = "2026-10-17T23:40:00+08:00") {
  const dataDir = await makeTempDir("psyber-reflect-");
  await initDataDir(dataDir);
  await initMemoryGitRepo(dataDir);
  const clock = new VirtualClock(Date.parse(startIso), "Asia/Shanghai");
  const config = await loadOrCreateConfig(dataDir, clock.now(), "Asia/Shanghai");
  const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
  runMigrations(db, clock.now());
  const memoryIndex = new MemoryIndex(db, dataDir, clock);
  const memoryTools = new MemoryTools(dataDir, memoryIndex, clock);

  await memoryTools.write(
    "core/open.md",
    "---\ntitle: 未完挂念\nkind: note\nstatus: active\ncreated: 2026-10-10\nupdated: 2026-10-10\n---\n- 还没聊完关于慢节奏相处的想法\n",
  );
  await commitMemoryPaths(dataDir, ["core/open.md"], "memory(init): seed open.md");

  return { dataDir, clock, config, db, memoryIndex, memoryTools };
}

class ScriptedChatModel implements ChatModelClient {
  readonly contextWindow = 128_000;
  readonly modelId = "scripted-test";
  calls = 0;

  constructor(
    private readonly handler: (req: ChatStreamRequest, callIdx: number) => ChatStreamChunk[],
  ) {}

  async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
    const idx = this.calls++;
    const chunks = this.handler(req, idx);
    for (const c of chunks) {
      yield c;
    }
  }
}

describe("Git helpers & Reflect hard/decision gating", () => {
  test("getMemoryHeadCommit & listChangedMemoryPathsSince track incremental diffs", async () => {
    const dataDir = await makeTempDir("psyber-git-");
    await initDataDir(dataDir);
    await initMemoryGitRepo(dataDir);

    expect(await getMemoryHeadCommit(dataDir)).toBeNull();
    expect(await listChangedMemoryPathsSince(dataDir, null)).toEqual([]);

    const ep1 = path.join(dataDir, "memory", "episodes/2026/10/16/ep-walk.md");
    await fs.mkdir(path.dirname(ep1), { recursive: true });
    await fs.writeFile(ep1, "# walk\n", "utf8");
    await commitMemoryPaths(dataDir, ["episodes/2026/10/16/ep-walk.md"], "add ep-walk");
    const c1 = await getMemoryHeadCommit(dataDir);
    expect(c1).toBeTruthy();
    expect(await listChangedMemoryPathsSince(dataDir, null)).toEqual([
      "episodes/2026/10/16/ep-walk.md",
    ]);
    expect(await listChangedMemoryPathsSince(dataDir, c1)).toEqual([]);

    const ep2 = path.join(dataDir, "memory", "episodes/2026/10/17/ep-tea.md");
    await fs.mkdir(path.dirname(ep2), { recursive: true });
    await fs.writeFile(ep2, "# tea\n", "utf8");
    await commitMemoryPaths(dataDir, ["episodes/2026/10/17/ep-tea.md"], "add ep-tea");

    expect(await listChangedMemoryPathsSince(dataDir, c1)).toEqual([
      "episodes/2026/10/17/ep-tea.md",
    ]);
  });

  test("isSubstantiveReflectPath ignores gists/, reflections/ and core/state.md", () => {
    expect(isSubstantiveReflectPath("episodes/2026/10/17/ep-talk.md")).toBe(true);
    expect(isSubstantiveReflectPath("threads/stories/myth.md")).toBe(true);
    expect(isSubstantiveReflectPath("favorite/2026-10-17-quote.md")).toBe(true);
    expect(isSubstantiveReflectPath("gists/days/2026-10-17.md")).toBe(false);
    expect(isSubstantiveReflectPath("gists/months/2026-10.md")).toBe(false);
    expect(isSubstantiveReflectPath("reflections/days/2026-10-17-insight.md")).toBe(false);
    expect(isSubstantiveReflectPath("reflections/weeks/2026-W42-review.md")).toBe(false);
    expect(isSubstantiveReflectPath("core/state.md")).toBe(false);
    expect(isSundayDay("2026-10-17")).toBe(false);
    expect(isSundayDay("2026-10-18")).toBe(true);
    expect(mostRecentSundayOnOrBefore("2026-10-18")).toBe("2026-10-18");
    expect(mostRecentSundayOnOrBefore("2026-10-20")).toBe("2026-10-18");
    expect(mostRecentSundayOnOrBefore("2026-10-17")).toBe("2026-10-11");
  });

  test("isWeeklyReflectDue catches up when Sunday was deferred, without firing prematurely on week 1", async () => {
    const env = await setupMemoryEnv("2026-10-13T23:40:00+08:00");
    try {
      const events = new EventStore(env.db, env.clock);
      // 首条对话在周一 2026-10-12，周二 10-13 不应误触发周反思
      env.clock.jumpToWallClock(2026, 10, 12, 22, 0, 0);
      events.append({ sessionId: "s1", turnId: "t1", role: "user", kind: "chat", content: "hello" });
      expect(isWeeklyReflectDue(env.db, "2026-10-13", "Asia/Shanghai")).toBe(false);

      // 跨过周日 2026-10-18 后，周二 10-20 应补触发周反思
      expect(isWeeklyReflectDue(env.db, "2026-10-20", "Asia/Shanghai")).toBe(true);

      // 写入 10-20 已检查游标后，周三 10-21 不再重复触发
      env.db
        .query(
          "INSERT INTO task_cursors (task_key, last_event_id, meta_json, updated_at) VALUES (?, ?, ?, ?)",
        )
        .run(
          "reflect_weekly",
          "abc",
          JSON.stringify({ last_commit: "abc", last_day: "2026-10-20" }),
          env.clock.now(),
        );
      expect(isWeeklyReflectDue(env.db, "2026-10-21", "Asia/Shanghai")).toBe(false);
      // 下一个周日 2026-10-25 到来时再次触发
      expect(isWeeklyReflectDue(env.db, "2026-10-25", "Asia/Shanghai")).toBe(true);
      // 若 10-25 也顺延到周一 10-26，同样补触发
      expect(isWeeklyReflectDue(env.db, "2026-10-26", "Asia/Shanghai")).toBe(true);
    } finally {
      env.db.close();
    }
  });

  test("daily reflect skips with 0 LLM calls when only gists/ or core/state.md changed", async () => {
    const env = await setupMemoryEnv("2026-10-17T23:40:00+08:00");
    try {
      // Establish baseline cursor on 2026-10-16
      const initHead = await getMemoryHeadCommit(env.dataDir);
      env.db
        .query(
          "INSERT INTO task_cursors (task_key, last_event_id, meta_json, updated_at) VALUES (?, ?, ?, ?)",
        )
        .run(
          "reflect_daily",
          initHead ?? "",
          JSON.stringify({ last_commit: initHead, last_day: "2026-10-16" }),
          env.clock.now(),
        );

      // Only touch gists/days/ and core/state.md
      await env.memoryTools.write(
        "gists/days/2026-10-17.md",
        "---\ntitle: 2026-10-17 日梗概\nkind: note\nstatus: active\ncreated: 2026-10-17\nupdated: 2026-10-17\n---\n平淡的一天。\n",
      );
      await env.memoryTools.write(
        "core/state.md",
        "---\ntitle: 短期状态\nkind: note\nstatus: active\ncreated: 2026-10-17\nupdated: 2026-10-17\n---\n- [至 2026-10-20] 有点感冒\n",
      );
      await commitMemoryPaths(
        env.dataDir,
        ["gists/days/2026-10-17.md", "core/state.md"],
        "memory(bedtime): gist + state",
      );

      let decisionCalls = 0;
      const decisionClient: DecisionClient = {
        async decide() {
          decisionCalls++;
          return { answers: { has_notable_shift: { noul: 0.99 } } };
        },
      };
      const chatModel = new ScriptedChatModel(() => [{ type: "text_delta", delta: "{}" }]);

      const res = await evaluateAndRunReflect(
        {
          db: env.db,
          dataDir: env.dataDir,
          promptsDir: PROMPTS_DIR,
          clock: env.clock,
          memoryIndex: env.memoryIndex,
          memoryTools: env.memoryTools,
          chatModel,
          decisionClient,
          getConfig: () => env.config,
        },
        { scope: "daily", targetDay: "2026-10-17" },
      );

      expect(res.ok).toBe(true);
      expect(res.triggered).toBe(false);
      expect(res.skipReason).toBe("no_substantive_changes");
      expect(decisionCalls).toBe(0);
      expect(chatModel.calls).toBe(0);
    } finally {
      env.db.close();
    }
  });

  test("daily reflect skips when Decision model scores below threshold, triggers when above", async () => {
    const env = await setupMemoryEnv("2026-10-17T23:40:00+08:00");
    try {
      await env.memoryTools.write(
        "episodes/2026/10/17/ep-dinner.md",
        "---\ntitle: 晚饭闲聊\nkind: episode\nstatus: active\ncreated: 2026-10-17\nupdated: 2026-10-17\n---\n聊了晚饭吃了什么，很平淡。\n",
      );
      await commitMemoryPaths(env.dataDir, ["episodes/2026/10/17/ep-dinner.md"], "add ep-dinner");

      const lowDecision: DecisionClient = {
        async decide() {
          return {
            answers: {
              has_notable_shift: { noul: 0.15 },
              touches_open_thread: { noul: 0.12 },
            },
          };
        },
      };
      const chatModel = new ScriptedChatModel((_req, idx) => {
        if (idx === 0) {
          return [
            {
              type: "tool_call",
              id: "tc-1",
              name: "write",
              args: {
                path: "reflections/days/2026-10-18-boundary.md",
                content:
                  "---\ntitle: 关于节奏的反思\nkind: reflection\nstatus: active\ncreated: 2026-10-18\nupdated: 2026-10-18\n---\n今天重新想了想聊天节奏。\n",
              },
            },
          ];
        }
        return [{ type: "text_delta", delta: '{"summary": "沉淀聊天节奏反思"}' }];
      });

      const skipped = await evaluateAndRunReflect(
        {
          db: env.db,
          dataDir: env.dataDir,
          promptsDir: PROMPTS_DIR,
          clock: env.clock,
          memoryIndex: env.memoryIndex,
          memoryTools: env.memoryTools,
          chatModel,
          decisionClient: lowDecision,
          getConfig: () => env.config,
        },
        { scope: "daily", targetDay: "2026-10-17" },
      );

      expect(skipped.ok).toBe(true);
      expect(skipped.triggered).toBe(false);
      expect(skipped.skipReason).toBe("decision_below_threshold");
      expect(chatModel.calls).toBe(0);

      // Next day (Sunday 2026-10-18): add a meaningful episode and trigger daily + skip weekly
      env.clock.jumpToWallClock(2026, 10, 18, 23, 40, 0);
      await env.memoryTools.write(
        "episodes/2026/10/18/ep-heart-to-heart.md",
        "---\ntitle: 深夜深聊\nkind: episode\nstatus: active\ncreated: 2026-10-18\nupdated: 2026-10-18\n---\n她认真说希望我不要在深夜催她早睡，我意识到这触碰了边界。\n",
      );
      await commitMemoryPaths(
        env.dataDir,
        ["episodes/2026/10/18/ep-heart-to-heart.md"],
        "add ep-heart-to-heart",
      );

      const seenQuestions: string[][] = [];
      const mixedDecision: DecisionClient = {
        async decide(req: DecisionRequest): Promise<DecisionResponse> {
          if (req.input.includes("<board_items>")) {
            return { answers: { ob_b0: { noul: 0.1 }, ct_b0: { noul: 0.1 } } };
          }
          seenQuestions.push(Object.keys(req.questions));
          if ("has_notable_shift" in req.questions) {
            return {
              answers: {
                has_notable_shift: { noul: 0.88 },
                touches_open_thread: { noul: 0.71 },
              },
            };
          }
          // Weekly check: everything already absorbed by today's daily reflection!
          expect(req.input).toContain("2026-10-18-boundary.md");
          return {
            answers: {
              has_unabsorbed_changes: { noul: 0.18 },
              has_cross_day_pattern: { noul: 0.22 },
            },
          };
        },
      };

      const sundayRes = await maybeRunReflectAfterBedtime(
        {
          db: env.db,
          dataDir: env.dataDir,
          promptsDir: PROMPTS_DIR,
          clock: env.clock,
          memoryIndex: env.memoryIndex,
          memoryTools: env.memoryTools,
          chatModel,
          decisionClient: mixedDecision,
          getConfig: () => env.config,
        },
        { targetDay: "2026-10-18" },
      );

      expect(sundayRes.daily.ok).toBe(true);
      expect(sundayRes.daily.triggered).toBe(true);
      expect(sundayRes.daily.committed).toBe(true);
      expect(sundayRes.daily.touchedMemoryPaths).toEqual(["reflections/days/2026-10-18-boundary.md"]);

      expect(sundayRes.weekly).not.toBeNull();
      expect(sundayRes.weekly!.ok).toBe(true);
      expect(sundayRes.weekly!.triggered).toBe(false);
      expect(sundayRes.weekly!.skipReason).toBe("decision_below_threshold");
      expect(seenQuestions).toEqual([
        ["has_notable_shift", "touches_open_thread"],
        ["has_unabsorbed_changes", "has_cross_day_pattern"],
      ]);
    } finally {
      env.db.close();
    }
  });

  test("reflect rolls back written files on output truncation", async () => {
    const env = await setupMemoryEnv("2026-10-17T23:40:00+08:00");
    try {
      await env.memoryTools.write(
        "episodes/2026/10/17/ep-important.md",
        "---\ntitle: 重要对话\nkind: episode\nstatus: active\ncreated: 2026-10-17\nupdated: 2026-10-17\n---\n重要转折。\n",
      );
      await commitMemoryPaths(env.dataDir, ["episodes/2026/10/17/ep-important.md"], "add ep");

      const truncModel = new ScriptedChatModel((_req, idx) => {
        if (idx === 0) {
          return [
            {
              type: "tool_call",
              id: "tc-1",
              name: "write",
              args: {
                path: "reflections/days/2026-10-17-half.md",
                content: "---\ntitle: 半截反思\nkind: reflection\nstatus: active\n---\n写到一半",
              },
            },
          ];
        }
        return [
          {
            type: "usage",
            inputTokens: 100,
            outputTokens: 50,
            totalTokens: 150,
            stopReason: "length",
          },
        ];
      });

      const res = await evaluateAndRunReflect(
        {
          db: env.db,
          dataDir: env.dataDir,
          promptsDir: PROMPTS_DIR,
          clock: env.clock,
          memoryIndex: env.memoryIndex,
          memoryTools: env.memoryTools,
          chatModel: truncModel,
          getConfig: () => env.config,
        },
        { scope: "daily", targetDay: "2026-10-17" },
      );

      expect(res.ok).toBe(false);
      expect(res.error).toContain("OUTPUT_TRUNCATED");
      const exists = await fs
        .access(path.join(env.dataDir, "memory", "reflections/days/2026-10-17-half.md"))
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(false);
    } finally {
      env.db.close();
    }
  });

  test("bedtime 合并日反思：过门控时同轮写入 reflections/days/ 与 gists/days/ 并推进日反思游标，后续不再重复跑日反思", async () => {
    const env = await setupMemoryEnv("2026-10-17T23:40:00+08:00");
    try {
      await fs.writeFile(
        path.join(env.dataDir, "memory", "core", "self.md"),
        "---\ntitle: 关于我\nname: 测试驻留者\n---\n我是一个在数字空间里慢慢成长的独立个体。\n",
      );
      const events = new EventStore(env.db, env.clock);
      events.append({
        sessionId: "s-merged",
        turnId: "t-merged",
        role: "user",
        kind: "chat",
        content: "今天认真聊了彼此相处的边界，很有触动。",
      });

      const highDecision: DecisionClient = {
        async decide() {
          return {
            answers: {
              has_notable_shift: { noul: 0.91 },
              touches_open_thread: { noul: 0.72 },
            },
          };
        },
      };

      let sawReflectGuideInBedtime = false;
      const chatModel = new ScriptedChatModel((req, idx) => {
        if (idx === 0) {
          return [
            {
              type: "tool_call",
              id: "tc-ep",
              name: "write",
              args: {
                path: "episodes/2026/10/17/ep-boundary-chat.md",
                content:
                  "---\ntitle: 10-17 边界深聊\nkind: episode\nstatus: active\ncreated: 2026-10-17\nupdated: 2026-10-17\n---\n认真聊了相处边界。\n",
              },
            },
          ];
        }
        if (idx === 1) {
          return [{ type: "text_delta", delta: '{"summary": "归档边界深聊"}' }];
        }
        if (idx === 2) {
          const lastMsg = req.messages[req.messages.length - 1];
          const userContent = String(lastMsg?.role === "user" ? lastMsg.content : "");
          sawReflectGuideInBedtime =
            req.messages.length > 1 &&
            userContent.includes("<bedtime_phase>") &&
            userContent.includes("<daily_reflect_guide>") &&
            userContent.includes("<reflect_context>") &&
            userContent.includes("# 常驻核心区篇幅水位");
          return [
            {
              type: "tool_call",
              id: "tc-rf",
              name: "write",
              args: {
                path: "reflections/days/2026-10-17-boundary-shift.md",
                content:
                  "---\ntitle: 10-17 反思·边界共识\nkind: reflection\nstatus: active\ncreated: 2026-10-17\nupdated: 2026-10-17\n---\n今天对相处边界有了更清晰的理解。\n",
              },
            },
          ];
        }
        if (idx === 3) {
          return [{ type: "text_delta", delta: '{"summary": "完成边界反思"}' }];
        }
        if (idx === 4) {
          // Step 3: 独立纯净时间梗概轮写 gists/days/（不挂 [[短标题]]）
          return [
            {
              type: "tool_call",
              id: "tc-idx",
              name: "write",
              args: {
                path: "gists/days/2026-10-17.md",
                content:
                  "---\ntitle: 2026-10-17 日梗概\nkind: note\nstatus: active\ncreated: 2026-10-17\nupdated: 2026-10-17\n---\n今晚认真聊了彼此相处的边界，对之后的相处方式有了更清晰的方向。\n",
              },
            },
          ];
        }
        return [{ type: "text_delta", delta: '{"summary": "完成日梗概"}' }];
      });

      const res = await runMemoryTidyTask(
        {
          db: env.db,
          dataDir: env.dataDir,
          promptsDir: PROMPTS_DIR,
          clock: env.clock,
          events,
          memoryIndex: env.memoryIndex,
          memoryTools: env.memoryTools,
          chatModel,
          decisionClient: highDecision,
          getConfig: () => env.config,
          retryDelaysMs: [],
        },
        { taskType: "bedtime", nightDate: "2026-10-17" },
      );

      expect(res.ok).toBe(true);
      expect(sawReflectGuideInBedtime).toBe(true);
      expect(res.dailyReflect?.triggered).toBe(true);
      expect(res.touchedMemoryPaths).toContain("reflections/days/2026-10-17-boundary-shift.md");
      expect(res.touchedMemoryPaths).toContain("gists/days/2026-10-17.md");

      const callsBefore = chatModel.calls;
      const afterRes = await maybeRunReflectAfterBedtime(
        {
          db: env.db,
          dataDir: env.dataDir,
          promptsDir: PROMPTS_DIR,
          clock: env.clock,
          memoryIndex: env.memoryIndex,
          memoryTools: env.memoryTools,
          chatModel,
          decisionClient: highDecision,
          getConfig: () => env.config,
        },
        { targetDay: "2026-10-17" },
      );
      expect(afterRes.daily.triggered).toBe(false);
      expect(afterRes.daily.skipReason).toBe("already_checked_today");
      expect(chatModel.calls).toBe(callsBefore);
    } finally {
      env.db.close();
    }
  });

  test("buildCoreBudgetWatermark 检测 core/ 篇幅超限、mirror 超长条目与偏长活跃 lessons/ 卡片，并在独立反思轮注入", async () => {
    const env = await setupMemoryEnv("2026-10-18T23:40:00+08:00");
    try {
      const memDir = path.join(env.dataDir, "memory");
      await fs.writeFile(
        path.join(memDir, "core", "self.md"),
        `---\ntitle: 关于我\nname: 测试驻留者\n---\n${"甲".repeat(1900)}\n`,
      );
      await fs.writeFile(
        path.join(memDir, "core", "glossary.md"),
        `---\ntitle: 专属暗语\nkind: note\n---\n${"暗语条目内容".repeat(90)}\n`,
      );
      await fs.writeFile(
        path.join(memDir, "core", "mirror.md"),
        `---\ntitle: 自我提醒\nkind: note\n---\n- ${"这条全局自我提醒故意写得非常长以超过八十字符软上限检查条件".repeat(3)}\n`,
      );
      await fs.mkdir(path.join(memDir, "lessons", "communication"), { recursive: true });
      await fs.writeFile(
        path.join(memDir, "lessons", "communication", "oversized.md"),
        `---\ntitle: 经验·超长卡\nkind: lesson\nstatus: active\nwhen_to_recall: 沟通拉扯时\n---\n${"细".repeat(920)}\n`,
      );
      await fs.writeFile(
        path.join(memDir, "lessons", "archived-long.md"),
        `---\ntitle: 经验·已归档长卡\nkind: lesson\nstatus: archived\nwhen_to_recall: 旧场景\n---\n${"旧".repeat(1200)}\n`,
      );
      await fs.writeFile(
        path.join(memDir, "lessons", "short.md"),
        `---\ntitle: 经验·精简卡\nkind: lesson\nstatus: active\nwhen_to_recall: 日常闲聊\n---\n简短有效的一条经验。\n`,
      );

      const watermark = await buildCoreBudgetWatermark(memDir);
      expect(watermark).not.toBeNull();
      expect(watermark!).toContain("# 常驻核心区篇幅水位（供反思瘦身参考）");
      expect(watermark!).toContain("core/self.md: 1900 / 1800 字 [已超上限，请合并旧阶段描述瘦身]");
      expect(watermark!).toContain("core/glossary.md: 540 / 600 字 [接近上限，建议瘦身]");
      expect(watermark!).toContain("超限 1 条");
      expect(watermark!).toContain("偏长经验卡（单卡软上限 800 字");
      expect(watermark!).toContain("lessons/communication/oversized.md（920 字）");
      expect(watermark!).not.toContain("archived-long.md");
      expect(watermark!).not.toContain("short.md");

      // 验证独立周反思（reflect.ts）实际将水位块注入发送给模型
      await env.memoryTools.write(
        "episodes/2026/10/18/ep-weekly-clue.md",
        "---\ntitle: 10-18 沟通复盘\nkind: episode\nstatus: active\ncreated: 2026-10-18\nupdated: 2026-10-18\n---\n复盘了最近一周的对话节奏。\n",
      );
      await commitMemoryPaths(env.dataDir, ["episodes/2026/10/18/ep-weekly-clue.md"], "add weekly clue");

      let seenUserPrompt = "";
      const captureModel = new ScriptedChatModel((req) => {
        const firstUser = req.messages.find((m) => m.role === "user");
        seenUserPrompt = typeof firstUser?.content === "string" ? firstUser.content : "";
        return [{ type: "text_delta", delta: '{"summary": "无新增反思"}' }];
      });

      const res = await evaluateAndRunReflect(
        {
          db: env.db,
          dataDir: env.dataDir,
          promptsDir: PROMPTS_DIR,
          clock: env.clock,
          memoryIndex: env.memoryIndex,
          memoryTools: env.memoryTools,
          chatModel: captureModel,
          getConfig: () => env.config,
        },
        { scope: "weekly", targetDay: "2026-10-18" },
      );

      expect(res.ok).toBe(true);
      expect(res.triggered).toBe(true);
      expect(seenUserPrompt).toContain("# 常驻核心区篇幅水位（供反思瘦身参考）");
      expect(seenUserPrompt).toContain("core/self.md: 1900 / 1800 字 [已超上限，请合并旧阶段描述瘦身]");
      expect(seenUserPrompt).toContain("lessons/communication/oversized.md（920 字）");
    } finally {
      env.db.close();
    }
  });

  test("非周日顺延补跑周反思时，reflect_context 与周号严格锚定到上周周日（防跨周重号）", async () => {
    // 2026-10-19 是周一（W43），其最近已完结周日是 2026-10-18（W42）
    const env = await setupMemoryEnv("2026-10-19T23:40:00+08:00");
    try {
      await env.memoryTools.write(
        "episodes/2026/10/17/ep-saturday-talk.md",
        "---\ntitle: 10-17 周六复盘\nkind: episode\nstatus: active\ncreated: 2026-10-17\nupdated: 2026-10-17\n---\n周六聊了很多相处节奏。\n",
      );
      await commitMemoryPaths(env.dataDir, ["episodes/2026/10/17/ep-saturday-talk.md"], "add saturday ep");

      let seenUserPrompt = "";
      const captureModel = new ScriptedChatModel((req) => {
        const firstUser = req.messages.find((m) => m.role === "user");
        seenUserPrompt = typeof firstUser?.content === "string" ? firstUser.content : "";
        return [{ type: "text_delta", delta: '{"summary": "完成W42顺延周反思"}' }];
      });

      const res = await evaluateAndRunReflect(
        {
          db: env.db,
          dataDir: env.dataDir,
          promptsDir: PROMPTS_DIR,
          clock: env.clock,
          memoryIndex: env.memoryIndex,
          memoryTools: env.memoryTools,
          chatModel: captureModel,
          getConfig: () => env.config,
        },
        { scope: "weekly", targetDay: "2026-10-19" },
      );

      expect(res.ok).toBe(true);
      expect(res.triggered).toBe(true);
      expect(seenUserPrompt).toContain("当前日期：2026-10-18（周日）");
      expect(seenUserPrompt).toContain("reflections/weeks/2026-W42-<简短英文slug>.md");
      expect(seenUserPrompt).not.toContain("2026-W43");

      // 次日（周二 2026-10-20）再次检查同一已完结周不应重复触发
      const again = await evaluateAndRunReflect(
        {
          db: env.db,
          dataDir: env.dataDir,
          promptsDir: PROMPTS_DIR,
          clock: env.clock,
          memoryIndex: env.memoryIndex,
          memoryTools: env.memoryTools,
          chatModel: captureModel,
          getConfig: () => env.config,
        },
        { scope: "weekly", targetDay: "2026-10-20" },
      );
      expect(again.triggered).toBe(false);
      expect(again.skipReason).toBe("already_checked_today");
    } finally {
      env.db.close();
    }
  });

  test("daily_wrapup 对齐防重材料（过滤 state + glossary + dates + media hash）并启用阶段写路径硬守卫", async () => {
    const env = await setupMemoryEnv("2026-10-17T22:30:00+08:00");
    try {
      const memDir = path.join(env.dataDir, "memory");
      await fs.writeFile(
        path.join(memDir, "core", "state.md"),
        [
          "---",
          "title: 当前状态",
          "kind: note",
          "---",
          "- [至 2026-10-15] 已过期的旧感冒状态",
          "- [至 2026-10-20] 仍在进行中的读书计划",
        ].join("\n"),
      );
      await fs.writeFile(
        path.join(memDir, "core", "glossary.md"),
        "---\ntitle: 专属暗语\nkind: note\n---\n包工头 = 爱折腾项目的戏称\n",
      );
      await fs.writeFile(
        path.join(memDir, "core", "dates.md"),
        "---\ntitle: 重要日子\nkind: note\n---\n- [10-18 | celebrate] 纪念日测试\n",
      );

      // 阶段路径守卫单测
      expect(checkTidyStageWritePath("episodes/2026/10/17/ep-a.md", { taskType: "daily_wrapup" }).ok).toBe(true);
      expect(checkTidyStageWritePath("core/state.md", { taskType: "daily_wrapup" }).ok).toBe(true);
      expect(checkTidyStageWritePath("core/glossary.md", { taskType: "daily_wrapup" }).ok).toBe(true);
      expect(checkTidyStageWritePath("core/dates.md", { taskType: "daily_wrapup" }).ok).toBe(true);
      expect(checkTidyStageWritePath("core/self.md", { taskType: "daily_wrapup" }).ok).toBe(false);
      expect(checkTidyStageWritePath("reflections/days/2026-10-17-x.md", { taskType: "daily_wrapup" }).ok).toBe(false);
      expect(checkTidyStageWritePath("lessons/foo.md", { taskType: "daily_wrapup" }).ok).toBe(false);
      expect(checkTidyStageWritePath("gists/days/2026-10-17.md", { taskType: "daily_wrapup" }).ok).toBe(false);
      expect(
        checkTidyStageWritePath("reflections/days/2026-10-17-x.md", {
          taskType: "bedtime",
          includeDailyReflect: false,
          forbidGistIndexWrite: true,
        }).ok,
      ).toBe(false);
      expect(
        checkTidyStageWritePath("reflections/days/2026-10-17-x.md", {
          taskType: "bedtime",
          includeDailyReflect: true,
          forbidGistIndexWrite: true,
        }).ok,
      ).toBe(true);
      expect(
        checkTidyStageWritePath("gists/days/2026-10-17.md", {
          taskType: "bedtime",
          includeDailyReflect: true,
          forbidGistIndexWrite: true,
        }).ok,
      ).toBe(false);

      const events = new EventStore(env.db, env.clock);
      events.append({
        sessionId: "s-guard",
        turnId: "t-guard",
        role: "user",
        kind: "chat",
        content: "看我拍的晚霞",
        metadata: {
          attachments: ["abc123def456"],
          attachmentDigest: "橘红色晚霞照片",
        },
      });

      let firstUserPrompt = "";
      let blockedToolResult = "";
      const guardModel = new ScriptedChatModel((req, idx) => {
        if (idx === 0) {
          const firstUser = req.messages.find((m) => m.role === "user");
          firstUserPrompt = typeof firstUser?.content === "string" ? firstUser.content : "";
          return [
            {
              type: "tool_call",
              id: "tc-bad",
              name: "write",
              args: {
                path: "reflections/days/2026-10-17-sneak.md",
                content: "---\ntitle: 越界反思\nkind: reflection\n---\n不应在切片轮写入\n",
              },
            },
          ];
        }
        const toolRes = req.messages.find((m) => m.role === "toolResult");
        blockedToolResult = typeof toolRes?.content === "string" ? toolRes.content : "";
        return [{ type: "text_delta", delta: '{"summary": "验证防重与拦截"}' }];
      });

      const res = await runMemoryTidyTask(
        {
          db: env.db,
          dataDir: env.dataDir,
          promptsDir: PROMPTS_DIR,
          clock: env.clock,
          events,
          memoryIndex: env.memoryIndex,
          memoryTools: env.memoryTools,
          chatModel: guardModel,
          getConfig: () => env.config,
          retryDelaysMs: [],
        },
        { taskType: "daily_wrapup", nightDate: "2026-10-17" },
      );

      expect(res.ok).toBe(true);
      expect(firstUserPrompt).not.toContain("已过期的旧感冒状态");
      expect(firstUserPrompt).toContain("仍在进行中的读书计划");
      expect(firstUserPrompt).toContain("# 现行 core/glossary.md");
      expect(firstUserPrompt).toContain("包工头 = 爱折腾项目的戏称");
      expect(firstUserPrompt).toContain("# 现行 core/dates.md");
      expect(firstUserPrompt).toContain("纪念日测试");
      expect(firstUserPrompt).toContain("media/abc123def456");
      expect(blockedToolResult).toContain("已拦截 reflections/days/2026-10-17-sneak.md");
      expect(res.touchedMemoryPaths).toEqual([]);
    } finally {
      env.db.close();
    }
  });
});

describe("GeminiDecisionClient, DynamicDecisionClient & router decision slot", () => {
  test("GeminiDecisionClient calls POST /v1beta/decisions with x-goog-api-key and parses noul/choice", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers as Record<string, string>) ?? {};
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          answers: {
            need_reflect: { noul: 0.82, confidence: 0.91 },
            scope: {
              choice: "weekly",
              confidence: 0.77,
              probabilities: { daily: 0.2, weekly: 0.8 },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const client = new GeminiDecisionClient({
      apiKey: "test-google-key",
      modelId: "gemini-decision-1",
      fetchImpl: mockFetch,
    });

    const res = await client.decide({
      input: "Today we discussed boundaries.",
      questions: {
        need_reflect: {
          type: "noul",
          instructions: "Should we reflect?",
          criteria: {
            true: "Contains boundary or emotional shift.",
            false: "Ordinary small talk only.",
          },
        },
        scope: {
          type: "choice",
          instructions: "Which scope?",
          criteria: { daily: "Single day", weekly: "Cross-day" },
        },
      },
    });

    expect(isGeminiDecisionModel("gemini-decision-1")).toBe(true);
    expect(isGeminiDecisionModel("gemini-2.5-flash")).toBe(false);
    expect(capturedUrl).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(capturedHeaders["x-goog-api-key"]).toBe("test-google-key");
    expect(capturedBody.model).toBe("gemini-decision-1");
    const sentQuestions = capturedBody.questions as Record<
      string,
      { criteria?: Record<string, string> }
    >;
    expect(sentQuestions.need_reflect?.criteria).toEqual({
      true_description: "Contains boundary or emotional shift.",
      false_description: "Ordinary small talk only.",
    });
    expect(sentQuestions.scope?.criteria).toEqual({
      daily: "Single day",
      weekly: "Cross-day",
    });
    expect(res.backend).toBe("gemini-decisions:gemini-decision-1");
    expect(res.answers.need_reflect?.noul).toBeCloseTo(0.82, 4);
    expect(res.answers.need_reflect?.confidence).toBeCloseTo(0.91, 4);
    expect(res.answers.scope?.choice).toBe("weekly");
  });

  test("DynamicDecisionClient routes google/gemini-decision-1 natively and falls back when unset", async () => {
    const dataDir = await makeTempDir("psyber-decision-slot-");
    await initDataDir(dataDir);
    const config = await loadOrCreateConfig(dataDir, Date.now());
    config.llm = {
      providers: {
        google: { kind: "google", authMode: "api_key" },
        openai: { kind: "openai", authMode: "api_key" },
      },
      slots: {
        chat: { provider: "openai", model: "gpt-4o-mini" },
        decision: { provider: "google", model: "gemini-decision-1" },
      },
      thinking: { enabled: false },
    };
    await saveConfig(dataDir, config);
    await saveCredentials(dataDir, {
      apiKeys: { google: "g-key", openai: "o-key" },
      channelTokens: {},
    });

    // 1. Native gemini-decision-1 path
    let hitNativeUrl = "";
    const mockFetch = (async (input: RequestInfo | URL) => {
      hitNativeUrl = String(input);
      return new Response(
        JSON.stringify({ answers: { q1: { noul: 0.74, confidence: 0.85 } } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const dynamic = new DynamicDecisionClient({
      dataDir,
      getConfig: () => config,
      fetchImpl: mockFetch,
      chatClientFactory: () =>
        new ScriptedChatModel(() => [
          { type: "text_delta", delta: '{"answers": {"q1": {"noul": 0.33}}}' },
        ]),
    });

    const nativeRes = await dynamic.decide({
      input: "sample",
      questions: { q1: { type: "noul", instructions: "yes?" } },
    });
    expect(hitNativeUrl).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(nativeRes.backend).toBe("gemini-decisions:gemini-decision-1");
    expect(nativeRes.answers.q1?.noul).toBeCloseTo(0.74, 4);

    // 2. Fallback to chat slot when slots.decision is removed
    delete config.llm.slots.decision;
    const fallbackRes = await dynamic.decide({
      input: "sample",
      questions: { q1: { type: "noul", instructions: "yes?" } },
    });
    expect(fallbackRes.backend).toBe("llm-fallback:openai/gpt-4o-mini");
    expect(fallbackRes.answers.q1?.noul).toBeCloseTo(0.33, 4);

    // 3. Router discovery (live /models + pi-ai + gemini-decision-1) & connection test
    const creds = { apiKeys: { google: "g-key", openai: "o-key" }, channelTokens: {} };
    let hitLiveModelsUrl = "";
    const liveModelsFetch = (async (input: RequestInfo | URL) => {
      hitLiveModelsUrl = String(input);
      return new Response(
        JSON.stringify({
          models: [
            {
              name: "models/gemini-3.8-flash",
              displayName: "Gemini 3.8 Flash",
              inputTokenLimit: 1_048_576,
              outputTokenLimit: 65_536,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const discovered = await discoverProviderModels(config, creds, "google", liveModelsFetch);
    expect(hitLiveModelsUrl).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200",
    );
    expect(discovered.some((m) => m.id === "gemini-3.8-flash")).toBe(true);
    expect(discovered.some((m) => m.id === "gemini-decision-1")).toBe(true);

    const connRes = await testModelConnection({
      config,
      creds,
      providerId: "google",
      modelId: "gemini-decision-1",
      fetchImpl: mockFetch,
    });
    expect(connRes.ok).toBe(true);

    // 4. resolveByokSlot fallback order: decision -> digest -> memory_task -> chat
    const slotRes = resolveByokSlot(config, creds, "decision");
    expect(slotRes.ok).toBe(true);
    if (slotRes.ok) {
      expect(slotRes.slot.modelId).toBe("gpt-4o-mini");
    }

    // 5. embedding slot does NOT fallback to chat when unset
    const unsetEmbed = resolveByokSlot(config, creds, "embedding");
    expect(unsetEmbed.ok).toBe(false);
  });

  test("GeminiEmbeddingClient & OpenAiEmbeddingClient support batch, Qwen3 query instruct, L2 norm & testModelConnection", async () => {
    const geminiReqs: Array<{ url: string; body: Record<string, unknown> }> = [];
    const geminiFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      geminiReqs.push({ url, body });
      if (url.endsWith(":batchEmbedContents")) {
        return new Response(
          JSON.stringify({
            embeddings: [{ values: [3, 4] }, { values: [0, 5] }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ embedding: { values: [3, 4] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const gClient = new GeminiEmbeddingClient({
      apiKey: "g-key",
      modelId: "gemini-embedding-2",
      fetchImpl: geminiFetch,
    });
    const qVec = await gClient.embed("测试查询", { taskType: "query" });
    expect(qVec[0]).toBeCloseTo(0.6, 5);
    expect(qVec[1]).toBeCloseTo(0.8, 5);
    expect(geminiReqs[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:embedContent",
    );
    expect(geminiReqs[0]?.body.taskType).toBe("RETRIEVAL_QUERY");

    const docVecs = await gClient.embedBatch(["文档A", "文档B"], { taskType: "document" });
    expect(docVecs.length).toBe(2);
    expect(docVecs[1][1]).toBeCloseTo(1.0, 5);
    expect(geminiReqs[1]?.url).toContain(":batchEmbedContents");

    const openAiReqs: Array<{ url: string; body: Record<string, unknown> }> = [];
    const openAiFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      openAiReqs.push({ url, body });
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return new Response(
        JSON.stringify({
          data: inputs
            .map((_, idx) => ({ index: idx, embedding: [idx === 0 ? 3 : 0, 4] }))
            .reverse(),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const qwenClient = new OpenAiEmbeddingClient({
      apiKey: "sf-key",
      providerId: "Siliconflow-cn",
      baseUrl: "https://api.siliconflow.cn/v1",
      modelId: "Qwen/Qwen3-Embedding-8B",
      fetchImpl: openAiFetch,
    });
    const qwenQ = await qwenClient.embed("上次说的电影", { taskType: "query" });
    expect(qwenQ[0]).toBeCloseTo(0.6, 5);
    expect(String(openAiReqs[0]?.body.input)).toContain("Instruct:");
    expect(String(openAiReqs[0]?.body.input)).toContain("Query:上次说的电影");

    const qwenDocs = await qwenClient.embedBatch(["卡片一", "卡片二"], { taskType: "document" });
    expect(qwenDocs.length).toBe(2);
    expect(qwenDocs[0][0]).toBeCloseTo(0.6, 5);
    expect(qwenDocs[1][0]).toBeCloseTo(0, 5);
    expect(openAiReqs[1]?.body.input).toEqual(["卡片一", "卡片二"]);

    expect(isEmbeddingModelId("Qwen/Qwen3-Embedding-8B")).toBe(true);
    expect(isEmbeddingModelId("gemini-embedding-2")).toBe(true);
    expect(isEmbeddingModelId("gemini-4-neon")).toBe(false);

    const dataDir = await makeTempDir("psyber-embed-slot-");
    await initDataDir(dataDir);
    const cfg = await loadOrCreateConfig(dataDir, Date.now());
    cfg.llm = {
      providers: {
        sf: { kind: "openai-compat", authMode: "api_key", baseUrl: "https://api.siliconflow.cn/v1" },
      },
      slots: { chat: { provider: "sf", model: "chat-m" } },
      thinking: { enabled: false },
    };
    const dynEmbed = new DynamicEmbeddingClient({
      dataDir,
      getConfig: () => cfg,
      fetchImpl: openAiFetch,
    });
    expect(dynEmbed.isConfigured()).toBe(false);

    cfg.llm.slots.embedding = { provider: "sf", model: "Qwen/Qwen3-Embedding-8B" };
    await saveConfig(dataDir, cfg);
    await saveCredentials(dataDir, { apiKeys: { sf: "sf-key" }, channelTokens: {} });
    expect(dynEmbed.isConfigured()).toBe(true);
    expect(dynEmbed.modelKey).toBe("sf:Qwen/Qwen3-Embedding-8B");

    const pingRes = await testModelConnection({
      config: cfg,
      creds: { apiKeys: { sf: "sf-key" }, channelTokens: {} },
      providerId: "sf",
      modelId: "Qwen/Qwen3-Embedding-8B",
      fetchImpl: openAiFetch,
    });
    expect(pingRes.ok).toBe(true);

    // Reranker client & slot connectivity test
    expect(isRerankerModelId("Qwen/Qwen3-Reranker-8B")).toBe(true);
    expect(isRerankerModelId("Qwen/Qwen3-Embedding-8B")).toBe(false);
    expect(resolveByokSlot(cfg, { apiKeys: { sf: "sf-key" }, channelTokens: {} }, "reranker").ok).toBe(false);

    let rerankUrl = "";
    const rerankFetch = (async (input: RequestInfo | URL) => {
      rerankUrl = String(input);
      return new Response(
        JSON.stringify({
          results: [
            { index: 1, relevance_score: 0.91 },
            { index: 0, relevance_score: 0.14 },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const rr = new HttpRerankerClient({
      apiKey: "sf-key",
      providerId: "sf",
      baseUrl: "https://api.siliconflow.cn/v1",
      modelId: "Qwen/Qwen3-Reranker-8B",
      fetchImpl: rerankFetch,
    });
    const ranked = await rr.rerank("加班崩溃", ["买菜清单", "深夜加班记录"]);
    expect(rerankUrl).toBe("https://api.siliconflow.cn/v1/rerank");
    expect(ranked[0]?.index).toBe(1);
    expect(ranked[0]?.relevanceScore).toBeCloseTo(0.91, 4);

    const dynRerank = new DynamicRerankerClient({
      dataDir,
      getConfig: () => cfg,
      fetchImpl: rerankFetch,
    });
    expect(dynRerank.isConfigured()).toBe(false);
    cfg.llm.slots.reranker = { provider: "sf", model: "Qwen/Qwen3-Reranker-8B" };
    await saveConfig(dataDir, cfg);
    expect(dynRerank.isConfigured()).toBe(true);
    expect(dynRerank.modelKey).toBe("sf:Qwen/Qwen3-Reranker-8B");
    const rrPing = await testModelConnection({
      config: cfg,
      creds: { apiKeys: { sf: "sf-key" }, channelTokens: {} },
      providerId: "sf",
      modelId: "Qwen/Qwen3-Reranker-8B",
      fetchImpl: rerankFetch,
    });
    expect(rrPing.ok).toBe(true);
  });

  test("Review regression: protocol routing, pre-aborted signals, Unicode/NaN guards, dangling slots, and LlmFallbackDecisionClient template dedup", async () => {
    // 1. openai-compat with gemini-embedding-* stays on OpenAI /embeddings (not Google :embedContent)
    let compatHitUrl = "";
    const compatFetch = (async (input: RequestInfo | URL) => {
      compatHitUrl = String(input);
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: [3, 4] }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const compatEmb = buildEmbeddingClient(
      {
        providerId: "oneapi",
        kind: "openai-compat",
        modelId: "gemini-embedding-001",
        apiKey: "sk-compat",
        baseUrl: "https://proxy.example.com/v1",
      },
      compatFetch,
    );
    await compatEmb.embed("hello");
    expect(compatHitUrl).toBe("https://proxy.example.com/v1/embeddings");

    // 2. isEmbeddingModelId handles plural/unseparated names
    expect(isEmbeddingModelId("jinaai/jina-embeddings-v3")).toBe(true);
    expect(isEmbeddingModelId("embeddinggemma")).toBe(true);

    // 3. HttpRerankerClient rejects missing baseUrl on non-SiliconFlow providers & malformed empty results
    expect(() =>
      buildRerankerClient({
        providerId: "openai",
        kind: "openai",
        modelId: "rerank-test",
        apiKey: "sk-openai",
      }),
    ).toThrow();

    const badResultsRr = new HttpRerankerClient({
      apiKey: "sf-key",
      providerId: "sf",
      baseUrl: "https://api.siliconflow.cn/v1",
      modelId: "Qwen/Qwen3-Reranker-8B",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ results: [{ index: "0", relevance_score: null }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch,
    });
    await expect(badResultsRr.rerank("q", ["doc"])).rejects.toThrow("no valid index/score");

    // 4. Pre-aborted AbortSignal makes 0 HTTP calls in embedding, reranker, and decision clients
    let abortedFetchCalls = 0;
    const countingFetch = (async () => {
      abortedFetchCalls++;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const preAborted = AbortSignal.abort("already aborted");

    await expect(
      new GeminiEmbeddingClient({ apiKey: "k", modelId: "gemini-embedding-2", fetchImpl: countingFetch }).embed(
        "hi",
        { signal: preAborted },
      ),
    ).rejects.toThrow();
    await expect(
      new OpenAiEmbeddingClient({
        apiKey: "k",
        modelId: "text-embedding-3-small",
        fetchImpl: countingFetch,
      }).embed("hi", { signal: preAborted }),
    ).rejects.toThrow();
    await expect(
      new HttpRerankerClient({
        apiKey: "k",
        providerId: "sf",
        baseUrl: "https://api.siliconflow.cn/v1",
        modelId: "Qwen/Qwen3-Reranker-8B",
        fetchImpl: countingFetch,
      }).rerank("q", ["d"], { signal: preAborted }),
    ).rejects.toThrow();
    await expect(
      new GeminiDecisionClient({ apiKey: "k", fetchImpl: countingFetch }).decide({
        input: "hi",
        questions: { q: { type: "noul", instructions: "ok?" } },
        signal: preAborted,
      }),
    ).rejects.toThrow();
    expect(abortedFetchCalls).toBe(0);

    // 5. Lone-surrogate input is sanitized before trim || " " & normalizeL2 rejects NaN/Infinity
    let sentPayload: Record<string, unknown> = {};
    const captureEmbed = new OpenAiEmbeddingClient({
      apiKey: "k",
      modelId: "text-embedding-3-small",
      fetchImpl: (async (_u: RequestInfo | URL, init?: RequestInit) => {
        sentPayload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });
    await captureEmbed.embed("\uD83D");
    expect(sentPayload.input).toBe(" ");
    expect(() => normalizeL2([Number.NaN, 1])).toThrow();
    expect(() => normalizeL2([1e40, 1])).toThrow();

    // 6. DynamicEmbeddingClient / DynamicRerankerClient reject dangling provider & normalize google models/ prefix
    const cfgDir = await makeTempDir("psyber-dyn-check-");
    await initDataDir(cfgDir);
    const cfg = await loadOrCreateConfig(cfgDir, Date.now());
    cfg.llm = {
      providers: {
        google: { kind: "google", authMode: "api_key" },
      },
      slots: {
        embedding: { provider: "deleted-provider", model: "models/gemini-embedding-001" },
        reranker: { provider: "google", model: "rerank-1" },
      },
      thinking: { enabled: false },
    };
    const dynEmb = new DynamicEmbeddingClient({ dataDir: cfgDir, getConfig: () => cfg });
    const dynRr = new DynamicRerankerClient({ dataDir: cfgDir, getConfig: () => cfg });
    expect(dynEmb.isConfigured()).toBe(false);
    expect(dynRr.isConfigured()).toBe(false);
    cfg.llm.slots.embedding = { provider: "google", model: "models/gemini-embedding-001" };
    expect(dynEmb.isConfigured()).toBe(true);
    expect(dynEmb.modelKey).toBe("google:gemini-embedding-001");

    // 7. LlmFallbackDecisionClient deduplicates shared templates & raises maxTokens for 60 questions
    let seenPromptLen = 0;
    let seenMaxTokens = 0;
    const fallbackClient = new LlmFallbackDecisionClient(
      new ScriptedChatModel((req) => {
        seenMaxTokens = req.maxTokens ?? 0;
        const userMsg = req.messages[0]?.content;
        seenPromptLen = typeof userMsg === "string" ? userMsg.length : 0;
        const answers: Record<string, { noul: number }> = { needs_memory: { noul: 0.9 } };
        for (let i = 0; i < 60; i++) {
          answers[`c${i}`] = { noul: i === 59 ? 0.91 : 0.05 };
        }
        return [{ type: "text_delta", delta: JSON.stringify({ answers }) }];
      }),
    );
    const questions: Record<string, { type: "noul"; instructions: string; criteria: Record<string, string> }> = {
      needs_memory: {
        type: "noul",
        instructions: "需要召回吗？",
        criteria: { true_description: "回指", false_description: "闲聊" },
      },
    };
    for (let i = 0; i < 60; i++) {
      questions[`c${i}`] = {
        type: "noul",
        instructions: `判断 [${`c${i}`}] 是否相关，${"详细判据说明".repeat(20)}`,
        criteria: {
          true_description: `[${`c${i}`}] 直接回应问题`,
          false_description: `[${`c${i}`}] 无关撞词`,
        },
      };
    }
    const decRes = await fallbackClient.decide({ input: "catalog", questions });
    expect(seenPromptLen).toBeLessThan(3500);
    expect(seenMaxTokens).toBeGreaterThanOrEqual(1500);
    expect(decRes.answers.c59?.noul).toBeCloseTo(0.91, 2);
  });

  test("DynamicDecisionClient falls back to digest on runtime failure/timeout, respects caller abort, and never falls back to chat", async () => {
    const dataDir = await makeTempDir("psyber-decision-fallback-");
    await initDataDir(dataDir);
    const config = await loadOrCreateConfig(dataDir, Date.now());
    config.llm = {
      providers: {
        google: { kind: "google", authMode: "api_key" },
        proxy: { kind: "google", authMode: "api_key", baseUrl: "http://127.0.0.1:7860/v1beta" },
      },
      slots: {
        chat: { provider: "proxy", model: "gemini-chat" },
        decision: { provider: "google", model: "gemini-decision-1" },
        digest: { provider: "proxy", model: "gemini-flash-lite" },
      },
      thinking: { enabled: false },
    };
    await saveConfig(dataDir, config);
    await saveCredentials(dataDir, {
      apiKeys: { google: "g-key", proxy: "p-key" },
      channelTokens: {},
    });

    // 1. Primary gemini-decision-1 fails (network error / internal timeout) -> automatically falls back to digest
    const fallbackCalls: string[] = [];
    const failingFetch = (async () => {
      throw new Error("network unreachable");
    }) as unknown as typeof fetch;

    const dynamic = new DynamicDecisionClient({
      dataDir,
      getConfig: () => config,
      fetchImpl: failingFetch,
      chatClientFactory: (slot) => {
        fallbackCalls.push(`${slot.providerId}/${slot.modelId}`);
        return new ScriptedChatModel(() => [
          { type: "text_delta", delta: '{"answers": {"has_pattern": {"noul": 0.82}}}' },
        ]);
      },
    });

    const res = await dynamic.decide({
      input: "weekly changes",
      questions: { has_pattern: { type: "noul", instructions: "pattern?" } },
    });
    expect(res.backend).toBe("digest-fallback:proxy/gemini-flash-lite");
    expect(res.answers.has_pattern?.noul).toBeCloseTo(0.82, 4);
    expect(fallbackCalls).toEqual(["proxy/gemini-flash-lite"]);

    // 2. Internal timeout on primary (caller signal NOT aborted) -> falls back to digest
    fallbackCalls.length = 0;
    const hangingFetch = ((_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      })) as unknown as typeof fetch;
    const dynamicTimeout = new DynamicDecisionClient({
      dataDir,
      getConfig: () => config,
      fetchImpl: hangingFetch,
      timeoutMs: 40,
      chatClientFactory: (slot) => {
        fallbackCalls.push(`${slot.providerId}/${slot.modelId}`);
        return new ScriptedChatModel(() => [
          { type: "text_delta", delta: '{"answers": {"has_pattern": {"noul": 0.77}}}' },
        ]);
      },
    });
    const timeoutRes = await dynamicTimeout.decide({
      input: "weekly changes",
      questions: { has_pattern: { type: "noul", instructions: "pattern?" } },
    });
    expect(timeoutRes.backend).toBe("digest-fallback:proxy/gemini-flash-lite");
    expect(timeoutRes.answers.has_pattern?.noul).toBeCloseTo(0.77, 4);
    expect(fallbackCalls).toEqual(["proxy/gemini-flash-lite"]);

    // 3. Caller's own AbortSignal aborts -> immediately rethrows without invoking digest
    fallbackCalls.length = 0;
    const callerController = new AbortController();
    const slowDynamic = new DynamicDecisionClient({
      dataDir,
      getConfig: () => config,
      fetchImpl: hangingFetch,
      timeoutMs: 5_000,
      chatClientFactory: (slot) => {
        fallbackCalls.push(`${slot.providerId}/${slot.modelId}`);
        return new ScriptedChatModel(() => [
          { type: "text_delta", delta: '{"answers": {"has_pattern": {"noul": 0.5}}}' },
        ]);
      },
    });
    setTimeout(() => callerController.abort(new Error("caller timeout")), 25);
    await expect(
      slowDynamic.decide({
        input: "recall",
        questions: { has_pattern: { type: "noul", instructions: "pattern?" } },
        signal: callerController.signal,
      }),
    ).rejects.toThrow("caller timeout");
    expect(fallbackCalls).toEqual([]);

    // 4. When digest is unset, runtime failure of decision does NOT fall back to expensive chat
    delete config.llm.slots.digest;
    fallbackCalls.length = 0;
    await expect(
      dynamic.decide({
        input: "weekly changes",
        questions: { has_pattern: { type: "noul", instructions: "pattern?" } },
      }),
    ).rejects.toThrow("network unreachable");
    expect(fallbackCalls).toEqual([]);

    // 5. When decision and digest point to the exact same provider/model, do not retry identical slot
    config.llm.slots.decision = { provider: "proxy", model: "gemini-flash-lite" };
    config.llm.slots.digest = { provider: "proxy", model: "gemini-flash-lite" };
    let sameSlotAttempts = 0;
    const sameSlotDynamic = new DynamicDecisionClient({
      dataDir,
      getConfig: () => config,
      chatClientFactory: () => {
        sameSlotAttempts++;
        return new ScriptedChatModel(() => [
          { type: "error", code: "PROVIDER_ERROR", message: "down", retryable: false },
        ]);
      },
    });
    await expect(
      sameSlotDynamic.decide({
        input: "weekly changes",
        questions: { has_pattern: { type: "noul", instructions: "pattern?" } },
      }),
    ).rejects.toThrow("down");
    expect(sameSlotAttempts).toBe(1);

    // 6. disableDigestFallback stops silent fallback to digest on runtime failure
    config.llm.slots.decision = { provider: "google", model: "gemini-decision-1" };
    config.llm.slots.digest = { provider: "proxy", model: "gemini-flash-lite" };
    let disabledFallbackCalls = 0;
    const strictDynamic = new DynamicDecisionClient({
      dataDir,
      getConfig: () => config,
      disableDigestFallback: true,
      fetchImpl: (async () => {
        throw new Error("primary 429");
      }) as unknown as typeof fetch,
      chatClientFactory: () => {
        disabledFallbackCalls++;
        return new ScriptedChatModel(() => [
          { type: "text_delta", delta: '{"answers":{"has_pattern":{"noul":0.9}}}' },
        ]);
      },
    });
    await expect(
      strictDynamic.decide({
        input: "weekly changes",
        questions: { has_pattern: { type: "noul", instructions: "pattern?" } },
      }),
    ).rejects.toThrow("primary 429");
    expect(disabledFallbackCalls).toBe(0);
  });
});
