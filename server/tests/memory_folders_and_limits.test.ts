import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { VirtualClock } from "../src/core/clock.ts";
import { mergeRadarConfig } from "../src/core/config.ts";
import { AsyncMutex } from "../src/core/mutex.ts";
import { McpReplayRunner } from "../src/engine/replay_runner.ts";
import { inferSpace } from "../src/memory/frontmatter.ts";
import { validateRegistryYaml } from "../src/memory/index.ts";
import {
  computeFavoriteWatermarkHint,
  listMemorySubdirsSummary,
  runMemoryRadar,
  scanStaleLessonFindings,
} from "../src/memory/radar.ts";
import { isAllowedWritePath } from "../src/memory/tools.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let ctx: TestContext | null = null;

afterEach(async () => {
  if (ctx) {
    await ctx.cleanup();
    ctx = null;
  }
});

describe("favorite / lessons / sensitive 自定义子目录与路径校验", () => {
  test("支持根目录平铺及最多 2 层中英文自定义子目录，拦截 3 层、隐藏目录与非 .md", () => {
    // 合法：平铺 / 1 层 / 2 层（含中文）
    expect(isAllowedWritePath("favorite/2026-11-30-quote.md")).toBe(true);
    expect(isAllowedWritePath("favorite/quotes/2026-11-30-quote.md")).toBe(true);
    expect(isAllowedWritePath("favorite/2025导入/心动原话/01.md")).toBe(true);
    expect(isAllowedWritePath("lessons/late-night.md")).toBe(true);
    expect(isAllowedWritePath("lessons/work-env/meeting-pace.md")).toBe(true);
    expect(isAllowedWritePath("lessons/沟通/冲突/先听后说.md")).toBe(true);
    expect(isAllowedWritePath("sensitive/health/allergies.md")).toBe(true);
    expect(isAllowedWritePath("sensitive/健康/体检/2026.md")).toBe(true);
    expect(isAllowedWritePath("lessons/REGISTRY.yaml")).toBe(true);

    // 非法：超过 2 层子目录（>=5 段）、隐藏目录、空白/控制字符、空文件名、非 .md
    expect(isAllowedWritePath("favorite/a/b/c/too-deep.md")).toBe(false);
    expect(isAllowedWritePath("lessons/a/b/c/too-deep.md")).toBe(false);
    expect(isAllowedWritePath("sensitive/a/b/c/too-deep.md")).toBe(false);
    expect(isAllowedWritePath("favorite/.obsidian/note.md")).toBe(false);
    expect(isAllowedWritePath("favorite/quotes/.hidden.md")).toBe(false);
    expect(isAllowedWritePath("favorite/quotes/.md")).toBe(false);
    expect(isAllowedWritePath("favorite/ .md")).toBe(false);
    expect(isAllowedWritePath("favorite/   /note.md")).toBe(false);
    expect(isAllowedWritePath("favorite/quotes /note.md")).toBe(false);
    expect(isAllowedWritePath("favorite/a\nb/note.md")).toBe(false);
    expect(isAllowedWritePath("favorite/quotes/note.txt")).toBe(false);
    expect(isAllowedWritePath("favorite/REGISTRY.yaml")).toBe(false);
    expect(isAllowedWritePath("sensitive/REGISTRY.yaml")).toBe(false);
  });

  test("子目录写入、索引与 sensitive 顶层空间隔离完全保持一致", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-11-30T12:00:00+08:00") });

    const wFav = await ctx.tools.write(
      "favorite/2025导入/深夜长谈/01.md",
      `---\ntitle: 11-30 原话·留白\nkind: note\nstatus: active\ncreated: 2026-11-30\nupdated: 2026-11-30\n---\n\n原话内容。\n`,
    );
    expect(wFav.ok).toBe(true);

    const wSens = await ctx.tools.write(
      "sensitive/health/allergies.md",
      `---\ntitle: 健康·过敏史\nkind: note\nstatus: active\ncreated: 2026-11-30\nupdated: 2026-11-30\nwhen_to_recall: 提到海鲜或用药时\n---\n\n对虾蟹轻微过敏。\n`,
    );
    expect(wSens.ok).toBe(true);

    expect(inferSpace("favorite/2025导入/深夜长谈/01.md")).toBe("favorite");
    expect(inferSpace("sensitive/health/allergies.md")).toBe("sensitive");
    expect(inferSpace("lessons/work-env/q4/pace.md")).toBe("lessons");

    // 对外 MCP excludeSpaces=['sensitive'] 仍硬拦截 sensitive 子目录
    const blockedRead = await ctx.tools.read("sensitive/health/allergies.md", {
      excludeSpaces: new Set(["sensitive"]),
    });
    expect(blockedRead.ok).toBe(false);

    const blockedGlob = await ctx.tools.glob("sensitive/**/*.md", {
      excludeSpaces: new Set(["sensitive"]),
    });
    expect(blockedGlob.output).toContain("未找到");

    // 现存子目录扫描忽略隐藏目录且按 1~2 层输出
    await fs.mkdir(path.join(ctx.dataDir, "memory", "favorite", ".hidden"), { recursive: true });
    const summary = await listMemorySubdirsSummary(path.join(ctx.dataDir, "memory"));
    expect(summary).not.toBeNull();
    expect(summary!).toContain("favorite/[2025导入, 2025导入/深夜长谈]");
    expect(summary!).toContain("sensitive/[health]");
    expect(summary!).not.toContain(".hidden");

    const row = ctx.index.getRow("favorite/2025导入/深夜长谈/01.md");
    expect(row?.space).toBe("favorite");
  });
});

describe("lessons/REGISTRY.yaml 宽松校验与周反思阶段性复核", () => {
  test("宽松校验允许省略 decay/description 并支持中英文分类名，拦截非法 decay 与损坏 YAML", () => {
    const okMinimal = validateRegistryYaml(
      "lessons/REGISTRY.yaml",
      `categories:\n  沟通:\n    title: 沟通与节奏\n  work-env/q4:\n    title: 四季度冲刺期\n    decay: short\n    description: 仅本季度适用\n`,
    );
    expect(okMinimal.ok).toBe(true);

    const badDecay = validateRegistryYaml(
      "lessons/REGISTRY.yaml",
      `categories:\n  work-env:\n    title: 工作阶段\n    decay: weekly\n`,
    );
    expect(badDecay.ok).toBe(false);

    const badDepth = validateRegistryYaml(
      "lessons/REGISTRY.yaml",
      `categories:\n  a/b/c:\n    title: 太深\n`,
    );
    expect(badDepth.ok).toBe(false);

    const missingTitle = validateRegistryYaml(
      "lessons/REGISTRY.yaml",
      `categories:\n  work-env:\n    decay: short\n`,
    );
    expect(missingTitle.ok).toBe(false);

    const paddedHidden = validateRegistryYaml(
      "lessons/REGISTRY.yaml",
      `categories:\n  " .hidden":\n    title: 伪装隐藏\n`,
    );
    expect(paddedHidden.ok).toBe(false);

    const paddedSegment = validateRegistryYaml(
      "lessons/REGISTRY.yaml",
      `categories:\n  "work-env / q4":\n    title: 带空格分段\n`,
    );
    expect(paddedSegment.ok).toBe(false);
  });

  test("scanStaleLessonFindings 仅对显式标注 short/slow 的超期分类提示复核，none/未登记不打扰", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-11-30T12:00:00+08:00") });

    const regRes = await ctx.tools.write(
      "lessons/REGISTRY.yaml",
      [
        "categories:",
        "  communication:",
        "    title: 长期沟通",
        "    decay: none",
        "  work-env:",
        "    title: 阶段性工作环境",
        "    decay: short",
        "  work-env/permanent:",
        "    title: 通用工作原则",
        "    decay: none",
      ].join("\n") + "\n",
    );
    expect(regRes.ok).toBe(true);

    const oldClock = new VirtualClock(Date.parse("2026-10-01T12:00:00+08:00"), "Asia/Shanghai");
    // 1. decay: short 且超 30 天 -> 应命中
    await ctx.tools.write(
      "lessons/work-env/late-standup.md",
      `---\ntitle: 经验·早会前不打扰\nkind: lesson\nstatus: active\ncreated: 2026-10-01\nupdated: 2026-10-01\nwhen_to_recall: 工作日早上九点半前\n---\n\n早会前别发长消息。\n`,
      { clockOverride: oldClock, trustFrontmatterDates: true },
    );
    // 2. 二级覆盖 decay: none -> 应豁免
    await ctx.tools.write(
      "lessons/work-env/permanent/ask-first.md",
      `---\ntitle: 经验·先问结论\nkind: lesson\nstatus: active\ncreated: 2026-10-01\nupdated: 2026-10-01\nwhen_to_recall: 汇报复杂问题时\n---\n\n先给结论再展开。\n`,
      { clockOverride: oldClock, trustFrontmatterDates: true },
    );
    // 3. decay: none -> 应豁免
    await ctx.tools.write(
      "lessons/communication/listen-first.md",
      `---\ntitle: 经验·先听再劝\nkind: lesson\nstatus: active\ncreated: 2026-10-01\nupdated: 2026-10-01\nwhen_to_recall: 对方倾诉烦恼时\n---\n\n先共情不急着给方案。\n`,
      { clockOverride: oldClock, trustFrontmatterDates: true },
    );
    // 4. 根目录未登记平铺经验 -> 缺省 none，应豁免
    await ctx.tools.write(
      "lessons/root-rule.md",
      `---\ntitle: 经验·根规则\nkind: lesson\nstatus: active\ncreated: 2026-10-01\nupdated: 2026-10-01\nwhen_to_recall: 任何时候\n---\n\n长期有效。\n`,
      { clockOverride: oldClock, trustFrontmatterDates: true },
    );

    const findings = await scanStaleLessonFindings({
      db: ctx.db,
      dataDir: ctx.dataDir,
      memoryIndex: ctx.index,
      nowMs: ctx.clock.now(),
    });
    expect(findings.length).toBe(1);
    expect(findings[0]!.targetPath).toBe("lessons/work-env/late-standup.md");
    expect(findings[0]!.kind).toBe("stale");

    // 无 decisionClient 时周反思雷达也应透出该条阶段性经验
    const radarRes = await runMemoryRadar({
      db: ctx.db,
      dataDir: ctx.dataDir,
      clock: ctx.clock,
      memoryIndex: ctx.index,
      scope: "weekly",
      newCardPaths: [],
    });
    expect(radarRes.executed).toBe(true);
    expect(radarRes.renderedBlock).toContain("阶段性经验 `lessons/work-env/late-standup.md`");
  });
});

describe("favorite/ 软水位提醒与配置默认值", () => {
  test("默认软水位为总数 100 / 单夹 30，超线仅返回客观提醒且绝不拦截写入，cold 不计入", async () => {
    const defaults = mergeRadarConfig();
    expect(defaults.favoriteMaxTotal).toBe(100);
    expect(defaults.favoriteMaxPerFolder).toBe(30);

    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-11-30T12:00:00+08:00") });

    for (let i = 1; i <= 4; i++) {
      const res = await ctx.tools.write(
        `favorite/quotes/q-${i}.md`,
        `---\ntitle: 11-30 原话·${i}\nkind: note\nstatus: active\ncreated: 2026-11-30\nupdated: 2026-11-30\n---\n\n第 ${i} 句。\n`,
      );
      expect(res.ok).toBe(true);
    }
    // 1 张冷态的不计入活跃水位
    await ctx.tools.write(
      "favorite/quotes/q-cold.md",
      `---\ntitle: 11-30 原话·旧\nkind: note\nstatus: active\nwarmth: cold\ncreated: 2026-11-30\nupdated: 2026-11-30\n---\n\n已转冷。\n`,
    );

    // 未超线 -> null
    expect(
      computeFavoriteWatermarkHint(ctx.index, ctx.clock.now(), { maxTotal: 5, maxPerFolder: 4 }),
    ).toBeNull();

    // 单夹超线（4 > 3）
    const folderHint = computeFavoriteWatermarkHint(ctx.index, ctx.clock.now(), {
      maxTotal: 10,
      maxPerFolder: 3,
    });
    expect(folderHint).not.toBeNull();
    expect(folderHint!).toContain("favorite/quotes/ 4 张");
    expect(folderHint!).not.toContain("活跃收藏总数");

    // 总数超线（4 > 3）且单夹超线（4 > 3）
    const bothHint = computeFavoriteWatermarkHint(ctx.index, ctx.clock.now(), {
      maxTotal: 3,
      maxPerFolder: 3,
    });
    expect(bothHint!).toContain("活跃收藏总数 4 张（软水位 3 张）");
    expect(bothHint!).toContain("favorite/quotes/ 4 张");

    // 根目录平铺收藏超单夹软水位时，正确归入 favorite/ 统计
    for (let i = 1; i <= 2; i++) {
      await ctx.tools.write(
        `favorite/root-${i}.md`,
        `---\ntitle: 11-30 根原话·${i}\nkind: note\nstatus: active\ncreated: 2026-11-30\nupdated: 2026-11-30\n---\n\n根原话 ${i}。\n`,
      );
    }
    const rootHint = computeFavoriteWatermarkHint(ctx.index, ctx.clock.now(), {
      maxTotal: 100,
      maxPerFolder: 1,
    });
    expect(rootHint!).toContain("favorite/ 2 张");

    // 设为 0 关闭提醒
    expect(
      computeFavoriteWatermarkHint(ctx.index, ctx.clock.now(), { maxTotal: 0, maxPerFolder: 0 }),
    ).toBeNull();
  });

  test("memory_replay 的 lite_day 阶段透出收藏软水位与现存子目录（排除 sensitive/）", async () => {
    ctx = await createTestContext({ initialTimeMs: Date.parse("2026-11-30T12:00:00+08:00") });
    ctx.config.radar = mergeRadarConfig(ctx.config.radar, {
      favoriteMaxTotal: 2,
      favoriteMaxPerFolder: 2,
    });
    for (let i = 1; i <= 3; i++) {
      await ctx.tools.write(
        `favorite/心动原话/q-${i}.md`,
        `---\ntitle: 11-29 原话·${i}\nkind: note\nstatus: active\ncreated: 2026-11-29\nupdated: 2026-11-29\n---\n\n第 ${i} 句。\n`,
      );
    }
    await ctx.tools.write(
      "sensitive/health/secret.md",
      `---\ntitle: 健康·私密\nkind: note\nstatus: active\ncreated: 2026-11-29\nupdated: 2026-11-29\nwhen_to_recall: 体检时\n---\n\n保密内容。\n`,
    );
    ctx.clock.setTime(Date.parse("2026-11-29T20:00:00+08:00"));
    ctx.events.append({
      sessionId: "s1",
      role: "user",
      kind: "chat",
      content: "今天聊了很多值得留存的事情，顺便回顾一下这一周的节奏。",
    });
    ctx.clock.setTime(Date.parse("2026-11-30T12:00:00+08:00"));

    const runner = new McpReplayRunner({
      db: ctx.db,
      dataDir: ctx.dataDir,
      promptsDir: path.resolve(import.meta.dir, "../../prompts"),
      clock: ctx.clock,
      events: ctx.events,
      memoryIndex: ctx.index,
      gitMutex: new AsyncMutex(),
      getConfig: () => ctx!.config,
    });
    const stepRes = await runner.execute(
      { action: "start", days: 1, mode: "lite", min_chars: 0 },
      { protectCoreFiles: true },
    );
    expect(stepRes.ok).toBe(true);
    expect(stepRes.output).toContain("favorite/[心动原话]");
    expect(stepRes.output).toContain("收藏软水位提醒");
    expect(stepRes.output).not.toContain("sensitive/[health]");
  });
});
