import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { gapHint, vagueMomentWhen, vagueWhen } from "../src/core/clock.ts";
import { filterActiveStateMarkdown, splitStateMarkdown } from "../src/memory/frontmatter.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let ctx: TestContext | null = null;

afterEach(async () => {
  if (ctx) {
    await ctx.cleanup();
    ctx = null;
  }
});

describe("T04+T06: CJK 2-gram FTS5 检索、lessons/ 召回与短期状态过期生命周期", () => {
  test("episodes/ state 10 天后索引自动标 faded 退出召回但绝不改写磁盘 Markdown；core/state.md 按到期日过滤", async () => {
    ctx = await createTestContext({
      initialTimeMs: Date.UTC(2026, 10, 18, 4, 0, 0), // 2026-11-18 12:00 Asia/Shanghai
    });

    const cardMd = [
      "---",
      "title: 右脚踝扭伤",
      "kind: state",
      "status: active",
      "created: 2026-11-18",
      "updated: 2026-11-18",
      "ttl_days: 10",
      "tags: [脚踝, 扭伤]",
      'when_to_recall: "聊到走路、运动或脚伤恢复时"',
      "---",
      "今天出门把右脚踝崴了，有点肿但还能走。",
    ].join("\n");

    expect((await ctx.tools.write("episodes/2026/11/18/ep-ankle.md", cardMd)).ok).toBe(true);

    // 当天可通过 CJK 2-gram FTS5 命中
    const hitsDay1 = ctx.index.searchFts("脚踝还疼吗");
    expect(hitsDay1.length).toBe(1);
    expect(hitsDay1[0].path).toBe("episodes/2026/11/18/ep-ankle.md");

    // lessons/ 按场景触发卡同样进入 FTS5 检索，且 gists 空间不进检索池
    expect(
      (
        await ctx.tools.write(
          "lessons/late-night-no-guess.md",
          "---\ntitle: 深夜别猜时间催睡\nkind: lesson\nwhen_to_recall: 半夜聊天或看到日期跳转时\n---\n半夜不猜对方是不是在熬夜，直接问就好。\n",
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await ctx.tools.write(
          "gists/days/2026-11-18.md",
          "---\ntitle: 2026-11-18 日梗概\n---\n今天脚踝扭伤，半夜聊了天。\n",
        )
      ).ok,
    ).toBe(true);

    const lessonHits = ctx.index.searchFts("半夜聊天");
    expect(lessonHits.some((h) => h.path === "lessons/late-night-no-guess.md")).toBe(true);
    expect(lessonHits.some((h) => h.path === "gists/days/2026-11-18.md")).toBe(false);

    // 快进 10 天（2026-11-28 12:00 Asia/Shanghai）
    ctx.clock.advance(10 * 86_400_000);

    // 自动退出常规 FTS5 召回
    const hitsDay10 = ctx.index.searchFts("脚踝还疼吗");
    expect(hitsDay10.length).toBe(0);

    // 磁盘 Markdown 原文保持 status: active，未被后台代改
    const diskText = await fs.readFile(
      path.join(ctx.dataDir, "memory/episodes/2026/11/18/ep-ankle.md"),
      "utf8",
    );
    expect(diskText).toContain("status: active");

    // 显式 read 时首行附带客观 faded 提示
    const readRes = await ctx.tools.read("episodes/2026/11/18/ep-ankle.md");
    expect(readRes.ok).toBe(true);
    expect(readRes.output.startsWith("[索引状态: faded（已过短期 TTL）]")).toBe(true);

    // 显式 grep 仍能翻出 faded 卡，便于用户主动追问
    const grepRes = await ctx.tools.grep("脚踝");
    expect(grepRes.ok).toBe(true);
    expect(grepRes.output).toContain("episodes/2026/11/18/ep-ankle.md");

    // core/state.md 到期行过滤
    const stateMd = [
      "---",
      "title: 近期短期状态",
      "---",
      "# 近期短期状态",
      "- [至 2026-11-25] 右脚踝扭伤（见 [11-18](episodes/2026/11/18/ep-ankle.md)）",
      "- [至 2026-11-30] 这周在上海出差",
    ].join("\n");
    const filtered = filterActiveStateMarkdown(stateMd, "2026-11-28");
    expect(filtered).not.toBeNull();
    expect(filtered!).not.toContain("右脚踝扭伤");
    expect(filtered!).toContain("在上海出差");
    expect(filterActiveStateMarkdown(stateMd, "2026-12-01")).toBeNull();

    // splitStateMarkdown：长期主线与短期状态拆层分流，并过滤过期短期条目（含缩进子行与变体标题）
    const splitMd = [
      "## 进行中的长线",
      "- **Psyber 磨合**：日常打磨中（[[项目·Psyber]]）。",
      "",
      "## 近期短期状态",
      "- [至 2026-11-25] 已过期旧待办",
      "  - 过期条目的缩进子说明应随主条目一并过滤",
      "- [至 2026-11-30] 这周在上海出差",
      "  - 未过期条目的缩进子说明应保留",
    ].join("\n");
    const parts = splitStateMarkdown(splitMd, "2026-11-28");
    expect(parts.longTerm).toContain("进行中的长线");
    expect(parts.longTerm).not.toContain("上海出差");
    expect(parts.shortTerm).toContain("上海出差");
    expect(parts.shortTerm).toContain("未过期条目的缩进子说明应保留");
    expect(parts.shortTerm).not.toContain("已过期旧待办");
    expect(parts.shortTerm).not.toContain("过期条目的缩进子说明应随主条目一并过滤");
    expect(splitStateMarkdown(splitMd, "2026-12-01").shortTerm).toBeNull();
    const filteredWithSub = filterActiveStateMarkdown(splitMd, "2026-11-28");
    expect(filteredWithSub).not.toContain("过期条目的缩进子说明应随主条目一并过滤");
    expect(filteredWithSub).toContain("未过期条目的缩进子说明应保留");
  });

  test("历史 resolved/archived 被拒绝；warmth: cold 按冷态退出常规热召回但保留在默认 grep；obsolete 彻底退出召回与默认 grep", async () => {
    ctx = await createTestContext();

    const md = [
      "---",
      "title: 临时感冒",
      "kind: state",
      "status: active",
      "created: 2026-11-20",
      "tags: [感冒]",
      "---",
      "今天有点流鼻涕。",
    ].join("\n");
    expect((await ctx.tools.write("episodes/2026/11/20/ep-cold.md", md)).ok).toBe(true);
    expect(ctx.index.searchFts("感冒").length).toBe(1);

    // 0. 已退役的 resolved / archived 与仅限索引层维护的 faded 写入磁盘 frontmatter 均应被拒绝
    const badResolved = await ctx.tools.edit(
      "episodes/2026/11/20/ep-cold.md",
      "status: active",
      "status: resolved",
    );
    expect(badResolved.ok).toBe(false);
    expect(badResolved.output).toContain("非法 status");
    const badArchived = await ctx.tools.edit(
      "episodes/2026/11/20/ep-cold.md",
      "status: active",
      "status: archived",
    );
    expect(badArchived.ok).toBe(false);
    expect(badArchived.output).toContain("非法 status");
    const badFaded = await ctx.tools.edit(
      "episodes/2026/11/20/ep-cold.md",
      "status: active",
      "status: faded",
    );
    expect(badFaded.ok).toBe(false);
    expect(badFaded.output).toContain("非法 status");

    // 1. warmth: cold：有效冷态，退出常规热 FTS5 但仍保留在默认 grep 与点名通道中
    expect(
      (await ctx.tools.edit("episodes/2026/11/20/ep-cold.md", "status: active", "status: active\nwarmth: cold")).ok,
    ).toBe(true);
    expect(ctx.index.searchFts("感冒").length).toBe(0);
    expect(ctx.index.searchFts("感冒", 5, { includeCold: true }).length).toBe(1);

    const grepCold = await ctx.tools.grep("流鼻涕");
    expect(grepCold.output).toContain("episodes/2026/11/20/ep-cold.md");

    // 2. 改为 status: obsolete：内容本身废止，彻底退出全部 FTS5（含 includeCold）与默认 grep
    expect(
      (await ctx.tools.edit("episodes/2026/11/20/ep-cold.md", "status: active", "status: obsolete")).ok,
    ).toBe(true);
    expect(ctx.index.searchFts("感冒", 5, { includeCold: true }).length).toBe(0);

    const grepDefault = await ctx.tools.grep("流鼻涕");
    expect(grepDefault.output).toContain("未找到");

    const grepAll = await ctx.tools.grep("流鼻涕", undefined, true);
    expect(grepAll.output).toContain("episodes/2026/11/20/ep-cold.md");
  });

  test("vagueWhen 与对齐 Psyche 的 vagueMomentWhen / gapHint 按本地时区渲染自然模糊时间", () => {
    const tz = "Asia/Shanghai";
    const now = Date.UTC(2026, 10, 20, 4, 0, 0); // 2026-11-20 12:00 Asia/Shanghai
    expect(vagueWhen(now - 10 * 60_000, now, tz)).toBe("刚才");
    expect(vagueWhen(now - 2 * 3_600_000, now, tz)).toBe("今天早些时候");
    expect(vagueWhen(now - 24 * 3_600_000, now, tz)).toBe("昨天");
    expect(vagueWhen(now - 4 * 86_400_000, now, tz)).toBe("前几天");
    expect(vagueWhen(now - 35 * 86_400_000, now, tz)).toBe("上个月");

    // 对齐 Psyche：01:30 凌晨消息在早上 07:36 应标「今天凌晨」，前一天 22:00 标「昨天晚上」
    const morning = Date.UTC(2026, 11, 2, 23, 36, 0); // 2026-12-03 07:36 Asia/Shanghai
    const lateNight = Date.UTC(2026, 11, 2, 17, 30, 0); // 2026-12-03 01:30 Asia/Shanghai
    const lastEvening = Date.UTC(2026, 11, 2, 14, 0, 0); // 2026-12-02 22:00 Asia/Shanghai
    expect(vagueMomentWhen(lateNight, morning, tz)).toBe("今天凌晨");
    expect(vagueMomentWhen(lastEvening, morning, tz)).toBe("昨天晚上");
    expect(vagueMomentWhen(morning - 10 * 60_000, morning, tz, { recentAsJustNow: true })).toBe("刚才");
    // 跨午夜 1 小时内（23:55 -> 次日 00:15）recentAsJustNow 仍应返回「刚才」而非「昨天深夜」
    const afterMidnight = Date.UTC(2026, 11, 2, 16, 15, 0); // 2026-12-03 00:15 Asia/Shanghai
    const beforeMidnight = Date.UTC(2026, 11, 2, 15, 55, 0); // 2026-12-02 23:55 Asia/Shanghai
    expect(vagueMomentWhen(beforeMidnight, afterMidnight, tz, { recentAsJustNow: true })).toBe("刚才");
    expect(gapHint(5 * 60_000)).toBeNull();
    expect(gapHint(20 * 60_000)).toBe("（过了一会儿）");
    expect(gapHint(45 * 60_000)).toBe("（过了半个多小时）");
    expect(gapHint(3 * 3_600_000)).toBe("（隔了约 3 小时）");
    expect(gapHint(23 * 3_600_000 + 40 * 60_000)).toBe("（隔了约 1 天）");
  });

  test("历史 episode 卡片事后编辑重索引时不被 mtime 覆盖 updated_at，且 glob 与召回按发生日期展示", async () => {
    ctx = await createTestContext({
      initialTimeMs: Date.UTC(2026, 11, 2, 14, 0, 0), // 2026-12-02 22:00 Asia/Shanghai
    });

    const epPath = "episodes/2026/10/12/ep-commute-bugs.md";
    const epMd = [
      "---",
      "title: 10-12 工位修障与下班交接",
      "kind: episode",
      "status: active",
      "created: 2026-10-12",
      "updated: 2026-10-12",
      "---",
      "下午去工位修了三个 bug。",
    ].join("\n");

    expect((await ctx.tools.write(epPath, epMd)).ok).toBe(true);
    // 模拟次日（非 trustFrontmatterDates）对旧 episode 补双链/修字
    expect(
      (await ctx.tools.edit(epPath, "修了三个 bug。", "修了三个 bug（见 [[项目·Vesper]]）。")).ok,
    ).toBe(true);

    const row = ctx.index.getRow(epPath);
    expect(row).not.toBeNull();
    // updated_at 必须保持 2026-10-12，不得被当前 mtime 拉成今天/昨天
    expect(row!.updated_at).toBe(row!.created_at);

    const globRes = await ctx.tools.glob("episodes/2026/10/12/*.md");
    expect(globRes.ok).toBe(true);
    expect(globRes.output).toContain("几个月前");
    expect(globRes.output).not.toContain("今天");
    expect(globRes.output).not.toContain("昨天");
  });
});
