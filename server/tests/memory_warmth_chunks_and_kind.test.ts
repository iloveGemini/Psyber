import { afterEach, describe, expect, test } from "bun:test";
import { createApp } from "../src/api/app.ts";
import { mergeMemoryMcpConfig } from "../src/core/config.ts";
import { AsyncMutex } from "../src/core/mutex.ts";
import type { DecisionClient } from "../src/core/decision.ts";
import type { EmbeddingClient } from "../src/core/embedding.ts";
import {
  buildFocusedChunkExcerpt,
  pickBestChunkByKeywords,
  splitCardIntoChunks,
} from "../src/memory/chunks.ts";
import { ensureCardChunkEmbeddings } from "../src/memory/embeddings.ts";
import { extractDirectMatchTitle } from "../src/memory/frontmatter.ts";
import { runMemoryRadar } from "../src/memory/radar.ts";
import { recallMemories } from "../src/memory/recall.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let ctx: TestContext | null = null;

afterEach(async () => {
  if (ctx) {
    await ctx.cleanup();
    ctx = null;
  }
});

describe("记忆系统三项升级：kind 精简 + 冷热/时效解耦 + 端到端 Chunk 分块检索", () => {
  test("1) kind 精简与 threads/ 放开：固定目录无需填 kind 零提醒，threads/ 支持 2 层自定义子目录与自由分类", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.UTC(2026, 11, 7, 6, 0, 0) });

    // 不写 kind 写入 episodes / lessons / favorite / threads 均不应提示“缺少 kind”
    const epRes = await ctx.tools.write(
      "episodes/2026/12/07/ep-no-kind.md",
      "---\ntitle: 12-07 午后散步\nstatus: active\ncreated: 2026-12-07\n---\n去公园走了两圈。\n",
    );
    expect(epRes.ok).toBe(true);
    expect(epRes.output).not.toContain("缺少");
    expect(ctx.index.getRow("episodes/2026/12/07/ep-no-kind.md")?.kind).toBe("episode");

    const lessonRes = await ctx.tools.write(
      "lessons/no-kind-lesson.md",
      "---\ntitle: 经验·顺毛沟通\nwhen_to_recall: 对方吐槽烦心事时\n---\n先听完再给建议。\n",
    );
    expect(lessonRes.ok).toBe(true);
    expect(lessonRes.output).not.toContain("缺少");
    expect(ctx.index.getRow("lessons/no-kind-lesson.md")?.kind).toBe("lesson");

    // threads/ 支持 <space>/<自定义子目录>/<topic>.md 及自由 kind
    const threadSubRes = await ctx.tools.write(
      "threads/tv/已完结/quegu.md",
      [
        "---",
        "title: 《雀骨》",
        "kind: 古装剧手账",
        "status: active",
        "warmth: cold",
        "created: 2026-10-01",
        "updated: 2026-10-20",
        "---",
        "整部剧追完了，大结局那个反转特别带感。",
      ].join("\n"),
      { trustFrontmatterDates: true },
    );
    expect(threadSubRes.ok).toBe(true);
    const row = ctx.index.getRow("threads/tv/已完结/quegu.md");
    expect(row?.space).toBe("thread:tv");
    expect(row?.kind).toBe("古装剧手账");
    expect(row?.warmth).toBe("cold");

    // 非法 warmth 仍被写前守卫拦截
    const badWarmth = await ctx.tools.write(
      "threads/tv/bad.md",
      "---\ntitle: 非法温度\nwarmth: hot\n---\n内容。\n",
    );
    expect(badWarmth.ok).toBe(false);
    expect(badWarmth.output).toContain("非法 warmth");
  });

  test("2) 冷热 warmth 与有效性 status 解耦：冷卡/faded/90 天软淡出平时隐身但点名秒捞，obsolete 彻底屏蔽", async () => {
    // 当前时间：2026-12-07
    ctx = await createTestContext({ initialTimeMs: Date.UTC(2026, 11, 7, 6, 0, 0) });

    // 注册 tv 空间（触发词：追剧）
    await ctx.tools.write(
      "threads/REGISTRY.yaml",
      [
        "spaces:",
        "  tv:",
        "    title: 一起追剧",
        "    triggers: [追剧, 看剧]",
        "    decay: none",
        "    card_style: 每部剧一卡",
      ].join("\n"),
    );

    // 热卡：正在追的新剧
    const hotDrama = "threads/tv/current-life.md";
    await ctx.tools.write(
      hotDrama,
      "---\ntitle: 《此刻的生活》\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-06\n---\n正在追的新剧，刚看到第 5 集。\n",
      { trustFrontmatterDates: true },
    );

    // 冷卡 1：显式 warmth: cold（已看完的《雀骨》）
    const coldDrama = "threads/tv/quegu.md";
    await ctx.tools.write(
      coldDrama,
      "---\ntitle: 《雀骨》\nstatus: active\nwarmth: cold\ncreated: 2026-09-01\nupdated: 2026-09-20\n---\n看完的旧剧，大结局那个反转特别震撼。\n",
      { trustFrontmatterDates: true },
    );

    // 冷卡 2：由系统索引层 expireOverdueStateCards() 自动标为 faded 的到期短期 state 卡（磁盘保持 active）
    const legacyFaded = "entities/projects/cyber-cabin.md";
    const writeFadedState = await ctx.tools.write(
      legacyFaded,
      "---\ntitle: 项目·赛博小屋\nkind: state\nstatus: active\nttl_days: 7\ncreated: 2026-06-01\nupdated: 2026-06-20\n---\n早期一起折腾过的赛博小屋原型。\n",
      { trustFrontmatterDates: true },
    );
    expect(writeFadedState.ok).toBe(true);
    expect(ctx.index.expireOverdueStateCards()).toBeGreaterThanOrEqual(1);
    expect(ctx.index.getRow(legacyFaded)?.status).toBe("faded");

    // 冷卡 3：超过 90 天未活跃的普通 episodes/ 切片（自动降为冷态）
    const oldEpisode = "episodes/2026/07/10/ep-late-night-dumplings.md";
    await ctx.tools.write(
      oldEpisode,
      "---\ntitle: 07-10 半夜煮速冻饺子\nstatus: active\ncreated: 2026-07-10\nupdated: 2026-07-10\n---\n那天半夜饿得不行，一起煮了一锅韭菜鸡蛋速冻饺子结果煮破了皮。\n",
      { trustFrontmatterDates: true },
    );

    // 废止卡：被推翻的旧规矩（status: obsolete）
    const obsoleteRule = "lessons/old-sleep-rule.md";
    await ctx.tools.write(
      obsoleteRule,
      "---\ntitle: 经验·霸总强硬逼睡\nstatus: obsolete\nwhen_to_recall: 熬夜时\ncreated: 2026-07-15\nupdated: 2026-07-15\n---\n【旧规已废】熬夜就强硬压制命令立刻去睡。\n",
      { trustFrontmatterDates: true },
    );

    expect(extractDirectMatchTitle("《雀骨》")).toBe("雀骨");
    expect(extractDirectMatchTitle("项目·赛博小屋")).toBe("赛博小屋");
    expect(extractDirectMatchTitle("07-10 半夜煮速冻饺子")).toBe("半夜煮速冻饺子");

    // 场景 A：平时泛聊「今晚继续追剧吧」-> 只拉热态《此刻的生活》，绝不带出已完结变冷的《雀骨》
    const casualRecall = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-warmth-1",
      turnId: "t-casual",
      query: "今晚继续追剧吧",
    });
    const casualPaths = casualRecall.items.map((i) => i.path);
    expect(casualPaths).toContain(hotDrama);
    expect(casualPaths).not.toContain(coldDrama);
    expect(casualPaths).not.toContain(legacyFaded);
    expect(casualPaths).not.toContain(oldEpisode);
    expect(casualPaths).not.toContain(obsoleteRule);

    // 场景 B：点名直呼冷卡《雀骨》与 faded《赛博小屋》-> 秒捞出，且带 cold_direct 轨道和冷记忆标记
    const directCold = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-warmth-2",
      turnId: "t-direct-quegu",
      query: "对了，之前看完的雀骨大结局那个反转我一直没忘",
    });
    expect(directCold.items.some((i) => i.path === coldDrama && i.track === "cold_direct")).toBe(true);
    expect(directCold.renderedBlock).toContain("[点名回忆]");
    expect(directCold.renderedBlock).toContain("冷记忆");

    const directLegacy = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-warmth-3",
      turnId: "t-direct-cabin",
      query: "你还记得早期做过的赛博小屋吗",
    });
    expect(directLegacy.items.some((i) => i.path === legacyFaded && i.track === "cold_direct")).toBe(true);

    // 场景 C：点名直呼 90 天软淡出的 episodes/ -> 精准捞出并自动刷新 last_accessed 实现自然回温
    expect(ctx.index.computeSoftFadedEpisodePaths({ fadeAfterDays: 90 }).has(oldEpisode)).toBe(true);
    const directOldEp = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-warmth-4",
      turnId: "t-direct-dumpling",
      query: "哈哈突然想起去年那次半夜煮速冻饺子把皮煮破了",
    });
    expect(directOldEp.items.some((i) => i.path === oldEpisode && i.track === "cold_direct")).toBe(true);
    // 被点名捞出后自然回温，不再处于软降温集合中
    expect(ctx.index.computeSoftFadedEpisodePaths({ fadeAfterDays: 90 }).has(oldEpisode)).toBe(false);

    // 场景 D：哪怕直接点名废止卡「霸总强硬逼睡」-> 绝不召回，且 read 附带醒目已废止提示
    const obsoleteAttempt = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-warmth-5",
      turnId: "t-obsolete",
      query: "你还记得以前那个霸总强硬逼睡吗",
    });
    expect(obsoleteAttempt.items.some((i) => i.path === obsoleteRule)).toBe(false);
    const readObs = await ctx.tools.read(obsoleteRule);
    expect(readObs.ok).toBe(true);
    expect(readObs.output).toContain("obsolete（已废止/仅作史料，勿作为当前行动指南）");
    expect((await ctx.tools.grep("强硬压制")).output).toContain("未找到");
    expect((await ctx.tools.grep("强硬压制", undefined, true)).output).toContain(obsoleteRule);
  });

  test("3) 端到端 Markdown Chunk 分块检索：增量缓存复用、长线卡尾巴第 20 集直达粗筛→精排→聚焦注入与雷达", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.UTC(2026, 11, 7, 6, 0, 0) });

    // 构造一篇 > 2,600 字的长线追剧卡，第 20 集关键剧情位于 2,200 字之后
    const earlyEpisodes: string[] = [
      "这是一部我们从秋天开始一起追的家庭群像剧，主角一家住在海边老宅。",
    ];
    for (let ep = 1; ep <= 12; ep++) {
      earlyEpisodes.push(
        `## 第 ${ep} 集\n第 ${ep} 集讲了日常琐事与海边小镇的平静生活，大家在客厅里吃晚饭聊各自的工作烦恼，铺垫了很长的家庭细节。${"日常铺垫内容。".repeat(22)}`,
      );
    }
    earlyEpisodes.push(
      "## 第 20 集\n第 20 集突然揭晓了灯塔钥匙的真正秘密：原来外婆留下的青铜钥匙打开的不是保险柜，而是老宅阁楼里的手写乐谱箱，这一幕把我们俩都看哭了。",
    );
    const longBody = earlyEpisodes.join("\n\n");
    expect(longBody.length).toBeGreaterThan(2400);

    // 验证分块器：短卡单块、长卡多块且第 20 集位于靠后 chunk
    const chunks = splitCardIntoChunks(longBody);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    const ep20Chunk = chunks.find((c) => c.heading === "第 20 集");
    expect(ep20Chunk).toBeDefined();
    expect(ep20Chunk!.chunkIndex).toBeGreaterThan(0);

    const longCardPath = "threads/tv/life-now.md";
    await ctx.tools.write(
      longCardPath,
      `---\ntitle: 《此刻的生活》\nstatus: active\ncreated: 2026-11-01\nupdated: 2026-12-06\n---\n${longBody}\n`,
      { trustFrontmatterDates: true },
    );

    // 构造语义可控的 Mock Embedding：第 20 集（灯塔钥匙/手写乐谱箱）在向量空间指向 [0, 1]，其他铺垫指向 [1, 0]
    let embedBatchCalls = 0;
    let totalEmbeddedTexts = 0;
    const semanticEmbed: EmbeddingClient = {
      modelKey: "mock:chunk-test",
      async embed(text) {
        if (text.includes("灯塔钥匙") || text.includes("乐谱箱") || text.includes("第 20 集")) {
          return new Float32Array([0, 1]);
        }
        return new Float32Array([1, 0]);
      },
      async embedBatch(texts) {
        embedBatchCalls++;
        totalEmbeddedTexts += texts.length;
        return texts.map((t) =>
          t.includes("灯塔钥匙") || t.includes("乐谱箱") || t.includes("第 20 集")
            ? new Float32Array([0, 1])
            : new Float32Array([1, 0]),
        );
      },
    };

    // 捕获送给 Decision 精排裁判的输入，验证精排看到的不是第 1 集开头而是第 20 集命中片段
    let capturedDecisionInput = "";
    const inspectingDecision: DecisionClient = {
      async decide(req) {
        capturedDecisionInput = req.input;
        const answers: Record<string, { noul?: number }> = {};
        for (const key of Object.keys(req.questions)) {
          answers[key] = { noul: key === "evidence_sufficient" ? 0.95 : 0.92 };
        }
        return { answers };
      },
    };

    // 首次召回（故意给较紧的 520 字预算，验证注入不会从头截丢第 20 集）
    const recallRes = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-chunk-1",
      turnId: "t-ep20",
      query: "第 20 集那个灯塔钥匙打开的乐谱箱真好哭",
      embedding: semanticEmbed,
      decisionClient: inspectingDecision,
      charBudget: 520,
    });

    expect(recallRes.items.some((i) => i.path === longCardPath)).toBe(true);
    // 1) 精排裁判直接看到了第 20 集片段
    expect(capturedDecisionInput).toContain("第 20 集");
    expect(capturedDecisionInput).toContain("青铜钥匙");
    // 2) 最终注入在 520 字紧预算下也聚焦输出了开头背景 + 第 20 集剧情，而非只剩第 1 集
    expect(recallRes.renderedBlock).toContain("青铜钥匙");
    expect(recallRes.renderedBlock).toContain("手写乐谱箱");
    expect(recallRes.renderedBlock).toContain("已聚焦相关片段");

    const initialEmbeddedCount = totalEmbeddedTexts;
    expect(initialEmbeddedCount).toBe(chunks.length);

    // 增量缓存验证：在长卡末尾追加「## 第 21 集」，重算时前面所有未改动的块直接复用缓存，仅补算新增的那 1 块！
    const appendedBody = `${longBody}\n\n## 第 21 集\n第 21 集大家修好了老宅屋顶，一起在院子里弹了那份手写乐谱。\n`;
    await ctx.tools.write(
      longCardPath,
      `---\ntitle: 《此刻的生活》\nstatus: active\ncreated: 2026-11-01\nupdated: 2026-12-07\n---\n${appendedBody}`,
      { trustFrontmatterDates: true },
    );
    const updatedRow = ctx.index.getRow(longCardPath)!;
    const callsBeforeAppend = embedBatchCalls;
    const textsBeforeAppend = totalEmbeddedTexts;
    await ensureCardChunkEmbeddings({
      db: ctx.db,
      memoryDir: `${ctx.dataDir}/memory`,
      rows: [updatedRow],
      embedding: semanticEmbed,
      nowMs: ctx.clock.now(),
      embedTimeoutMs: 2000,
    });
    expect(embedBatchCalls).toBe(callsBeforeAppend + 1);
    // 仅补算了末尾新增的 1 块（若第 20/21 集合并则是 1 块，绝不会整卡全量重算）
    expect(totalEmbeddedTexts - textsBeforeAppend).toBeLessThanOrEqual(2);
    expect(totalEmbeddedTexts - textsBeforeAppend).toBeLessThan(chunks.length);

    // 纯本地关键词块定位 + 聚焦摘要（无 Embedding 路径）验证
    const kwPicked = pickBestChunkByKeywords(longBody, "灯塔钥匙 乐谱箱");
    expect(kwPicked?.heading).toBe("第 20 集");
    const focusedInject = buildFocusedChunkExcerpt({
      body: longBody,
      cardPath: longCardPath,
      matchedChunk: kwPicked,
      maxChars: 480,
      mode: "inject",
    });
    expect(focusedInject).toContain("海边老宅");
    expect(focusedInject).toContain("手写乐谱箱");

    // 体检雷达多块向量匹配验证：写一张谈及「灯塔钥匙乐谱箱」的新卡，雷达能凭长卡末尾 chunk 向量配对成功
    const relatedEp = "episodes/2026/12/07/ep-lighthouse-key.md";
    await ctx.tools.write(
      relatedEp,
      "---\ntitle: 12-07 聊起灯塔钥匙\nstatus: active\ncreated: 2026-12-07\n---\n今天又回味起灯塔钥匙和乐谱箱那一段。\n",
      { trustFrontmatterDates: true },
    );
    let radarEvaluatedPairs = 0;
    const radarDecision: DecisionClient = {
      async decide(req) {
        radarEvaluatedPairs++;
        const answers: Record<string, { noul?: number; choice?: string }> = {};
        for (const k of Object.keys(req.questions)) {
          answers[k] = k.includes("representation") ? { choice: "keep_separate" } : { noul: 0.1 };
        }
        return { answers };
      },
    };
    const radarRes = await runMemoryRadar({
      db: ctx.db,
      dataDir: ctx.dataDir,
      memoryIndex: ctx.index,
      clock: ctx.clock,
      embedding: semanticEmbed,
      decisionClient: radarDecision,
      scope: "bedtime",
      newCardPaths: [relatedEp],
      collectDebug: true,
    });
    expect(radarRes.executed).toBe(true);
    expect(radarEvaluatedPairs).toBeGreaterThanOrEqual(1);
    expect(
      radarRes.debug?.pairs.some(
        (p) => p.newCardPath === relatedEp && p.oldCardPath === longCardPath && p.similarity > 0.9,
      ),
    ).toBe(true);
  });

  test("4) 审查回归：追加新段超时后不误走快路径、MCP memory_search 同步 obsolete/分块/冷热、recall.cold 校验与 maxCandidates=0 及代码围栏保护", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.UTC(2026, 11, 7, 6, 0, 0) });

    // A. 长卡追加新段遇 Embedding 超时后，SQLite 记录 total_chunks，下轮重试必须补算新增块而非误走快路径
    const baseParts: string[] = ["这是一篇持续演进的系统设计笔记。"];
    for (let i = 1; i <= 6; i++) {
      baseParts.push(`## 章节 ${i}\n${`第 ${i} 章常规设计铺垫内容。`.repeat(20)}`);
    }
    const evolvingPath = "threads/dev/evolving-design.md";
    await ctx.tools.write(
      evolvingPath,
      `---\ntitle: 演进笔记\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-06\n---\n${baseParts.join("\n\n")}\n`,
      { trustFrontmatterDates: true },
    );

    let failNextBatch = false;
    let batchCalls = 0;
    const flakyChunkEmbed: EmbeddingClient = {
      modelKey: "mock:timeout-recovery",
      async embed(text) {
        return text.includes("量子热备秘钥")
          ? new Float32Array([0, 1])
          : new Float32Array([1, 0]);
      },
      async embedBatch(texts) {
        batchCalls++;
        if (failNextBatch) {
          throw new Error("simulated embedding timeout");
        }
        return texts.map((t) =>
          t.includes("量子热备秘钥") ? new Float32Array([0, 1]) : new Float32Array([1, 0]),
        );
      },
    };

    const rowBefore = ctx.index.getRow(evolvingPath)!;
    const initialChunks = await ensureCardChunkEmbeddings({
      db: ctx.db,
      memoryDir: `${ctx.dataDir}/memory`,
      rows: [rowBefore],
      embedding: flakyChunkEmbed,
      nowMs: ctx.clock.now(),
      embedTimeoutMs: 2000,
    });
    const prevChunkCount = initialChunks.get(evolvingPath)?.length ?? 0;
    expect(prevChunkCount).toBeGreaterThanOrEqual(2);

    // 追加第 7 节（包含新特征词「量子热备秘钥」），先模拟补算超时
    const appendedMd = `---\ntitle: 演进笔记\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-07\n---\n${baseParts.join("\n\n")}\n\n## 章节 7\n核心突破是量子热备秘钥机制。${"新阶段详细记录。".repeat(25)}\n`;
    await ctx.tools.write(evolvingPath, appendedMd, { trustFrontmatterDates: true });
    const rowAfter = ctx.index.getRow(evolvingPath)!;

    failNextBatch = true;
    let timedOutAsExpected = false;
    try {
      await ensureCardChunkEmbeddings({
        db: ctx.db,
        memoryDir: `${ctx.dataDir}/memory`,
        rows: [rowAfter],
        embedding: flakyChunkEmbed,
        nowMs: ctx.clock.now(),
        embedTimeoutMs: 2000,
      });
    } catch {
      timedOutAsExpected = true;
    }
    expect(timedOutAsExpected).toBe(true);

    // 下一轮恢复网络：因为 cachedRows.length < total_chunks，绝不会误判齐全跳过补算
    failNextBatch = false;
    const callsBeforeRetry = batchCalls;
    const recoveredChunks = await ensureCardChunkEmbeddings({
      db: ctx.db,
      memoryDir: `${ctx.dataDir}/memory`,
      rows: [rowAfter],
      embedding: flakyChunkEmbed,
      nowMs: ctx.clock.now(),
      embedTimeoutMs: 2000,
    });
    expect(batchCalls).toBe(callsBeforeRetry + 1);
    const finalList = recoveredChunks.get(evolvingPath) ?? [];
    expect(finalList.length).toBeGreaterThan(prevChunkCount);
    expect(finalList.some((c) => c.vec[1] === 1)).toBe(true);

    // B. 对外记忆 MCP memory_search 同步：屏蔽 obsolete、长卡命中后半截聚焦摘录、冷卡点名带 [冷记忆]
    await ctx.tools.write(
      "lessons/obsolete-mcp.md",
      "---\ntitle: 经验·废止测试规则\nstatus: obsolete\nwhen_to_recall: 提到量子热备秘钥时\n---\n已废止的量子热备秘钥旧方案。\n",
      { trustFrontmatterDates: true },
    );
    await ctx.tools.write(
      "threads/tv/cold-mcp.md",
      "---\ntitle: 《旧梦浮生》\nstatus: active\nwarmth: cold\ncreated: 2026-08-01\nupdated: 2026-08-10\n---\n很久以前看完的旧剧。\n",
      { trustFrontmatterDates: true },
    );
    ctx.config.memoryMcp = mergeMemoryMcpConfig(ctx.config.memoryMcp, {
      enabled: true,
      accessMode: "read_only",
      maxOutputChars: 8000,
    });

    const app = createApp({
      version: "0.1.0",
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      events: ctx.events,
      getActiveSessionId: () => "sess-mcp-reg",
      dataDir: ctx.dataDir,
      db: ctx.db,
      memoryIndex: ctx.index,
      memoryTools: ctx.tools,
      memoryGitMutex: new AsyncMutex(),
      embedding: flakyChunkEmbed,
      getClientIp: () => "127.0.0.1",
    });

    const authHeaders = {
      authorization: `Bearer ${ctx.authToken}`,
      "content-type": "application/json",
    };

    // C. PATCH /settings 校验 recall.cold 非法参数返回 400，合法参数放行
    const badColdRes = await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ recall: { cold: { embedMinScore: 1.5 } } }),
    });
    expect(badColdRes.status).toBe(400);
    const badColdMax = await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ recall: { cold: { maxCandidates: -1 } } }),
    });
    expect(badColdMax.status).toBe(400);
    const goodColdRes = await app.request("/api/v1/settings", {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ recall: { cold: { embedMinScore: 0.6, maxCandidates: 2 } } }),
    });
    expect(goodColdRes.status).toBe(200);

    // 签发 MCP token 并调 memory_search
    const tokRes = await app.request("/api/v1/memory-mcp/tokens", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "review-client" }),
    });
    const tokJson = (await tokRes.json()) as { token: string };
    const mcpHeaders = {
      authorization: `Bearer ${tokJson.token}`,
      "content-type": "application/json",
    };
    const initRes = await app.request("/mcp", {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    const sessionHeader = initRes.headers.get("mcp-session-id") ?? "";
    const callMcpSearch = async (id: number, query: string) => {
      const resp = await app.request("/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, "mcp-session-id": sessionHeader },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "memory_search", arguments: { query, limit: 5 } },
        }),
      });
      const data = (await resp.json()) as { result: { content: Array<{ text: string }> } };
      return data.result.content[0]?.text ?? "";
    };

    const searchLongText = await callMcpSearch(2, "量子热备秘钥");
    expect(searchLongText).toContain(evolvingPath);
    expect(searchLongText).toContain("量子热备秘钥");
    expect(searchLongText).not.toContain("lessons/obsolete-mcp.md");

    const searchColdDirect = await callMcpSearch(3, "旧梦浮生");
    expect(searchColdDirect).toContain("threads/tv/cold-mcp.md");
    expect(searchColdDirect).toContain("[冷记忆]");

    // D. recall.cold.maxCandidates = 0 时，高敏冷卡与普通冷卡均彻底禁止自动浮现
    const coldSensPath = "sensitive/old-allergy.md";
    await ctx.tools.write(
      coldSensPath,
      "---\ntitle: 过敏史·芒果\nstatus: active\nwarmth: cold\nwhen_to_recall: 提到芒果过敏时\n---\n以前吃芒果过敏起疹子。\n",
      { trustFrontmatterDates: true },
    );
    const disabledColdRecall = await recallMemories({
      db: ctx.db,
      dataDir: ctx.dataDir,
      index: ctx.index,
      clock: ctx.clock,
      sessionId: "sess-cold-zero",
      turnId: "t-cold-zero",
      query: "芒果过敏和旧梦浮生",
      embedding: flakyChunkEmbed,
      recallConfig: {
        cold: { embedMinScore: 0.52, ftsMinScore: 0.48, rerankThreshold: 0.5, maxCandidates: 0 },
      },
    });
    expect(disabledColdRecall.items.some((i) => i.path === coldSensPath)).toBe(false);
    expect(disabledColdRecall.items.some((i) => i.path === "threads/tv/cold-mcp.md")).toBe(false);

    // E. Markdown 代码围栏中的 # 注释不被 splitCardIntoChunks 误切成小节标题
    const codeBody = [
      "## 正经小节",
      "这里有一段脚本示例：",
      "```python",
      "# 这是一行 Python 注释，绝不是 Markdown 标题",
      "print('hello')",
      "```",
      "补充说明。".repeat(260),
    ].join("\n\n");
    const fencedChunks = splitCardIntoChunks(codeBody);
    expect(fencedChunks.length).toBeGreaterThanOrEqual(2);
    expect(fencedChunks.every((c) => !c.heading.includes("Python 注释"))).toBe(true);
  });
});
