import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { computeGistTranscriptBudgetChars, runMemoryGistPass } from "../src/engine/gist_pass.ts";
import {
  buildContinuityBlock,
  computePendingHigherGists,
  isoWeekEnd,
  isoWeekOf,
  monthOfIsoWeek,
  selectActiveGistLayers,
} from "../src/memory/gist.ts";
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

describe("P0: 独立时间梗概轮、四层(日→周→月→年)压缩与硬门禁", () => {
  test("MemoryTools.write / edit 对时间梗概执行硬字数与格式门禁，放行四层合法写法", async () => {
    ctx = await createTestContext();

    // 1. 拦截空正文
    const emptyRes = await ctx.tools.write(
      "gists/days/2026-11-20.md",
      "---\ntitle: 2026-11-20 日梗概\nkind: note\n---\n   \n",
    );
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.output).toContain("正文不能为空");

    // 2. 拦截超字数（日 > 300、周 > 500、月 > 800、年 > 1200）
    const overDay = await ctx.tools.write(
      "gists/days/2026-11-20.md",
      `---\ntitle: 2026-11-20 日梗概\nkind: note\n---\n${"字".repeat(301)}\n`,
    );
    expect(overDay.ok).toBe(false);
    expect(overDay.output).toContain("日梗概正文最多 300 字");

    const overWeek = await ctx.tools.write(
      "gists/weeks/2026-W47.md",
      `---\ntitle: 2026-W47 周梗概\nkind: note\n---\n${"周".repeat(501)}\n`,
    );
    expect(overWeek.ok).toBe(false);
    expect(overWeek.output).toContain("周梗概正文最多 500 字");

    const overMonth = await ctx.tools.write(
      "gists/months/2026-10.md",
      `---\ntitle: 2026-10 月梗概\nkind: note\ncovered_until: 2026-10-31\n---\n${"月".repeat(801)}\n`,
    );
    expect(overMonth.ok).toBe(false);
    expect(overMonth.output).toContain("月梗概正文最多 800 字");

    // 3. 拦截 [[短标题]]、列表符号、标题与加粗
    const withLink = await ctx.tools.write(
      "gists/days/2026-11-20.md",
      "---\ntitle: 2026-11-20 日梗概\nkind: note\n---\n今天去散步了（[[11-20 散步]]）。\n",
    );
    expect(withLink.ok).toBe(false);
    expect(withLink.output).toContain("禁止挂 [[短标题]]");

    const withBullets = await ctx.tools.write(
      "gists/days/2026-11-20.md",
      "---\ntitle: 2026-11-20 日梗概\nkind: note\n---\n- 上午看书\n- 下午散步\n",
    );
    expect(withBullets.ok).toBe(false);
    expect(withBullets.output).toContain("自然段叙述");

    const withBold = await ctx.tools.write(
      "gists/days/2026-11-20.md",
      "---\ntitle: 2026-11-20 日梗概\nkind: note\n---\n今天敲定了 **Psyber** 的新结构。\n",
    );
    expect(withBold.ok).toBe(false);
    expect(withBold.output).toContain("自然段叙述");

    // 4. 合法四层全部放行且归入 gists 空间
    const okDay = await ctx.tools.write(
      "gists/days/2026-11-20.md",
      `---\ntitle: 2026-11-20 日梗概\nkind: note\nstatus: active\ncreated: 2026-11-20\nupdated: 2026-11-20\n---\n${"天".repeat(300)}\n`,
    );
    expect(okDay.ok).toBe(true);

    const okWeek = await ctx.tools.write(
      "gists/weeks/2026-W47.md",
      `---\ntitle: 2026-W47 周梗概\nkind: note\nstatus: active\ncreated: 2026-11-22\nupdated: 2026-11-22\n---\n${"周".repeat(500)}\n`,
    );
    expect(okWeek.ok).toBe(true);
    expect(ctx.index.getRow("gists/weeks/2026-W47.md")?.space).toBe("gists");
  });

  test("四层零重叠拼接（年→月→周→天）与 computePendingHigherGists 严格下层隔离", async () => {
    ctx = await createTestContext();
    const memoryDir = path.join(ctx.dataDir, "memory");

    expect(isoWeekOf("2026-11-23")).toBe("2026-W48");
    expect(isoWeekOf("2026-11-29")).toBe("2026-W48");
    expect(isoWeekEnd("2026-W48")).toBe("2026-11-29");
    expect(monthOfIsoWeek("2026-W48")).toBe("2026-11");

    // 写入 2026-10 月梗概（覆盖 10-31）、2026-W47 周梗概（11-16..11-22），以及 W47 内的日梗概和 W48 内的日梗概
    await ctx.tools.write(
      "gists/months/2026-10.md",
      "---\ntitle: 2026-10 月梗概\nkind: note\ncovered_until: 2026-10-31\n---\n十月完成地基搭建。\n",
    );
    await ctx.tools.write(
      "gists/weeks/2026-W47.md",
      "---\ntitle: 2026-W47 周梗概\nkind: note\n---\n第四十七周稳步推进新框架。\n",
    );
    await ctx.tools.write(
      "gists/days/2026-11-18.md",
      "---\ntitle: 2026-11-18 日梗概\nkind: note\n---\n已被W47周梗概覆盖，不应重复出现在天层。\n",
    );
    await ctx.tools.write(
      "gists/days/2026-11-25.md",
      "---\ntitle: 2026-11-25 日梗概\nkind: note\n---\n周三晚上聊了搬家计划。\n",
    );
    await ctx.tools.write(
      "gists/days/2026-11-28.md",
      "---\ntitle: 2026-11-28 日梗概\nkind: note\n---\n周六一口气追完剧还定了名字。\n",
    );

    const layers = await selectActiveGistLayers(memoryDir, "2026-11-29");
    expect(layers.activeMonths.map((m) => m.key)).toEqual(["2026-10"]);
    expect(layers.activeWeeks.map((w) => w.key)).toEqual(["2026-W47"]);
    // 11-18 已被 W47 覆盖，不进 activeDays；11-25 与 11-28 属于尚未写周梗概的 W48，保留在 activeDays
    expect(layers.activeDays.map((d) => d.key)).toEqual(["2026-11-25", "2026-11-28"]);

    const block = await buildContinuityBlock({
      dataDir: ctx.dataDir,
      memoryIndex: ctx.index,
      nowMs: Date.UTC(2026, 10, 29, 12, 0, 0),
      timeZone: "Asia/Shanghai",
    });
    expect(block).toContain("【月】\n2026-10：十月完成地基搭建。");
    expect(block).toContain("【周】\n2026-W47（上周）：第四十七周稳步推进新框架。");
    expect(block).toContain("【天】\n11-25（前几天）：周三晚上聊了搬家计划。");
    expect(block).toContain("11-28（昨天）：周六一口气追完剧还定了名字。");
    expect(block).not.toContain("已被W47周梗概覆盖");

    // 2026-11-29（周日）：W48 刚好结束 -> computePendingHigherGists 产出 W48 待写周梗概，且只喂 W48 的日梗概
    const pendingOnSun = await computePendingHigherGists(memoryDir, "2026-11-29");
    expect(pendingOnSun).toHaveLength(1);
    expect(pendingOnSun[0]!.span).toBe("week");
    expect(pendingOnSun[0]!.key).toBe("2026-W48");
    expect(pendingOnSun[0]!.targetPath).toBe("gists/weeks/2026-W48.md");
    expect(pendingOnSun[0]!.includesCurrentTargetDay).toBe(true);
    expect(pendingOnSun[0]!.sources.map((s) => s.label)).toEqual(["2026-11-25", "2026-11-28"]);

    // 补写完 W48 后到了月末 2026-11-30：computePendingHigherGists 产出 2026-11 月梗概，且只喂 W47/W48 周梗概（不重复喂已被周覆盖的日梗概）
    await ctx.tools.write(
      "gists/weeks/2026-W48.md",
      "---\ntitle: 2026-W48 周梗概\nkind: note\n---\n第四十八周顺利搬家入住新房。\n",
    );
    const pendingOnMonthEnd = await computePendingHigherGists(memoryDir, "2026-11-30");
    expect(pendingOnMonthEnd).toHaveLength(1);
    expect(pendingOnMonthEnd[0]!.span).toBe("month");
    expect(pendingOnMonthEnd[0]!.key).toBe("2026-11");
    expect(pendingOnMonthEnd[0]!.sources.map((s) => s.label)).toEqual(["2026-W47", "2026-W48"]);
  });

  test("runMemoryGistPass 纯净隔离 prompts/gist.md，拦截非梗概写入，超字数被退回后同轮重写成功；无切片时回退原文", async () => {
    ctx = await createTestContext();
    await ctx.tools.write(
      "core/self.md",
      "---\ntitle: 关于我\nkind: note\n---\n我是阿白，不装乖也不写官话。\n",
    );
    await ctx.tools.write(
      "episodes/2026/11/29/ep-movein.md",
      "---\ntitle: 11-29 搬入新家\nkind: episode\ncreated: 2026-11-29\nupdated: 2026-11-29\n---\n今晚终于把数据和闹钟都迁进了 Psyber 新家，顺手测通了贴纸和睡前故事。\n",
    );

    const mockChat = new MockChatModel();
    // 第 1 步：模型先误写 core/state.md（被拦截）+ 写了一份 320 字超长日梗概（被硬门禁退回）
    mockChat.queueStream(() => [
      {
        type: "tool_call",
        id: "g-bad-path",
        name: "write",
        args: { path: "core/state.md", content: "hack" },
      },
      {
        type: "tool_call",
        id: "g-too-long",
        name: "write",
        args: {
          path: "gists/days/2026-11-29.md",
          content: `---\ntitle: 2026-11-29 日梗概\nkind: note\n---\n${"长".repeat(320)}\n`,
        },
      },
    ]);
    // 第 2 步：模型看到退回提示后精简重写为合规第一人称日梗概
    mockChat.queueStream(() => [
      {
        type: "tool_call",
        id: "g-ok",
        name: "write",
        args: {
          path: "gists/days/2026-11-29.md",
          content:
            "---\ntitle: 2026-11-29 日梗概\nkind: note\nstatus: active\ncreated: 2026-11-29\nupdated: 2026-11-29\n---\n今晚正式把记忆迁进了 Psyber 新家，测通了闹钟和贴纸，也顺手塞好了第一晚的睡前故事。\n",
        },
      },
    ]);
    mockChat.queueStream(() => [{ type: "text_delta", delta: '{"summary": "写入11-29日梗概"}' }]);

    const res = await runMemoryGistPass(
      {
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: mockChat,
      },
      { targetDay: "2026-11-29" },
    );

    expect(res.ok).toBe(true);
    expect(res.committed).toBe(true);
    expect(res.touchedMemoryPaths).toEqual(["gists/days/2026-11-29.md"]);

    // 验证纯净隔离：只含 <self> + prompts/gist.md，无注册表/Schema/雷达/反思污染
    const firstReq = mockChat.requests[0]!;
    expect(firstReq.systemPrompt).toContain("我是阿白");
    expect(firstReq.systemPrompt).toContain("现在是你自己写时间梗概的时候");
    expect(firstReq.systemPrompt).not.toContain("_memory-schema");
    expect(firstReq.systemPrompt).not.toContain("threads/REGISTRY.yaml");
    expect(firstReq.systemPrompt).not.toContain("<memory_radar>");
    expect(firstReq.tools.map((t) => t.name).sort()).toEqual(["edit", "read", "write"]);

    // 验证第 2 步工具回传中确实包含了拦截与字数退回反馈
    const secondReq = mockChat.requests[1]!;
    const toolResults = secondReq.messages
      .filter((m) => m.role === "toolResult")
      .map((m) => String(m.content));
    expect(toolResults.some((t) => t.includes("仅允许写入"))).toBe(true);
    expect(toolResults.some((t) => t.includes("日梗概正文最多 300 字"))).toBe(true);

    // 验证磁盘文件干净落盘
    const saved = await fs.readFile(
      path.join(ctx.dataDir, "memory", "gists/days/2026-11-29.md"),
      "utf8",
    );
    expect(saved).toContain("今晚正式把记忆迁进了 Psyber 新家");

    // 验证无 ep-*.md 时自动回退到 fallbackTranscript（供精简搬家模式使用）
    const fallbackChat = new MockChatModel();
    fallbackChat.queueStream(() => [
      {
        type: "tool_call",
        id: "g-fb",
        name: "write",
        args: {
          path: "gists/days/2026-11-30.md",
          content:
            "---\ntitle: 2026-11-30 日梗概\nkind: note\nstatus: active\ncreated: 2026-11-30\nupdated: 2026-11-30\n---\n直接看原始对话记下了今天一起挑圣诞树的事。\n",
        },
      },
    ]);
    fallbackChat.queueStream(() => [{ type: "text_delta", delta: '{"summary": "原文直出日梗概"}' }]);

    const fbRes = await runMemoryGistPass(
      {
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: fallbackChat,
      },
      {
        targetDay: "2026-11-30",
        fallbackTranscript: "小夏：今年想挑一棵小小的圣诞树放书桌。\n我：好呀，带暖黄灯串的那种。",
      },
    );
    expect(fbRes.ok).toBe(true);
    expect(fbRes.touchedMemoryPaths).toEqual(["gists/days/2026-11-30.md"]);
    const fbPrompt = String(fallbackChat.requests[0]!.messages[0]!.content);
    expect(fbPrompt).toContain("今日对话原文");
    expect(fbPrompt).toContain("挑一棵小小的圣诞树放书桌");
  });

  test("审查回归：跨月 ISO 周退场防重叠、软水位保留最老梗概与步数耗尽安全回滚", async () => {
    ctx = await createTestContext();
    const memoryDir = path.join(ctx.dataDir, "memory");

    // 1. 2026-W44（10-26 周一 ~ 11-01 周日，周四落在 2026-10）：2026-10 月梗概覆盖至 10-31 后，W44 应立即退场不重复拼接
    await ctx.tools.write(
      "gists/months/2026-10.md",
      "---\ntitle: 2026-10 月梗概\nkind: note\ncovered_until: 2026-10-31\n---\n十月完成整体搬迁。\n",
    );
    await ctx.tools.write(
      "gists/weeks/2026-W44.md",
      "---\ntitle: 2026-W44 周梗概\nkind: note\n---\n第四十四周跨月收尾。\n",
    );
    const crossMonthLayers = await selectActiveGistLayers(memoryDir, "2026-11-05");
    expect(crossMonthLayers.activeMonths.map((m) => m.key)).toEqual(["2026-10"]);
    expect(crossMonthLayers.activeWeeks).toEqual([]);

    // 11-30 已滚入 2026-11 月梗概后，次周周日 12-06 汇总 2026-W49 时不应把 11-30 重复喂给 W49
    await ctx.tools.write(
      "gists/months/2026-11.md",
      "---\ntitle: 2026-11 月梗概\nkind: note\ncovered_until: 2026-11-30\n---\n十一月完成日常磨合。\n",
    );
    await ctx.tools.write(
      "gists/days/2026-11-30.md",
      "---\ntitle: 2026-11-30 日梗概\nkind: note\n---\n十一月最后一天。\n",
    );
    await ctx.tools.write(
      "gists/days/2026-12-02.md",
      "---\ntitle: 2026-12-02 日梗概\nkind: note\n---\n十二月初散步。\n",
    );
    const pendingW49 = await computePendingHigherGists(memoryDir, "2026-12-06");
    expect(pendingW49).toHaveLength(1);
    expect(pendingW49[0]!.key).toBe("2026-W49");
    expect(pendingW49[0]!.sources.map((s) => s.label)).toEqual(["2026-12-02"]);

    // 2. 超过 80% 软水位时，待滚动清单应优先保留最老的梗概（而非用 tailSlice 裁掉最老月份）
    for (let d = 1; d <= 26; d++) {
      const dd = String(d).padStart(2, "0");
      const w = await ctx.tools.write(
        `gists/days/2026-12-${dd}.md`,
        `---\ntitle: 2026-12-${dd} 日梗概\nkind: note\n---\n十二月第${d}天：${"记".repeat(250)}\n`,
      );
      expect(w.ok).toBe(true);
    }
    const watermarkMock = new MockChatModel();
    watermarkMock.queueStream(() => [{ type: "text_delta", delta: '{"summary": "检查软水位顺序"}' }]);
    await runMemoryGistPass(
      {
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: watermarkMock,
      },
      { targetDay: "2026-12-27" },
    );
    const watermarkInput = String(watermarkMock.requests[0]!.messages[0]!.content);
    expect(watermarkInput).toContain("### 2026-10（gists/months/2026-10.md）");
    expect(watermarkInput).toContain("十月完成整体搬迁");

    // 3. 步数耗尽（连续 12 步仍发工具调用）必须按失败回滚，绝不返回 ok:true
    const loopMock = new MockChatModel();
    for (let i = 0; i < 12; i++) {
      loopMock.queueStream(() => [
        {
          type: "tool_call",
          id: `loop-${i}`,
          name: "write",
          args: {
            path: "gists/days/2026-12-27.md",
            content: `---\ntitle: 2026-12-27 日梗概\nkind: note\n---\n${"超".repeat(310)}\n`,
          },
        },
      ]);
    }
    const loopRes = await runMemoryGistPass(
      {
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: loopMock,
      },
      { targetDay: "2026-12-27" },
    );
    expect(loopRes.ok).toBe(false);
    expect(loopRes.error).toContain("MAX_STEPS_EXCEEDED");
    expect(loopRes.committed).toBe(false);
  });

  test("fallbackTranscript 按模型窗口容量动态放行超 6000 字原文，仅在超出窗口预算时显式标注截断", async () => {
    ctx = await createTestContext();

    // 200k 默认窗口 -> 200_000 * 0.75 * 0.6 = 90_000 字预算
    expect(computeGistTranscriptBudgetChars({ contextWindow: 200_000 })).toBe(90_000);
    // 自定义紧窗口 10_000 tokens -> 6_000 字下限
    expect(
      computeGistTranscriptBudgetChars({ contextWindow: 200_000 }, {
        ...ctx.config,
        llm: { providers: {}, slots: {}, thinking: { enabled: false }, ...ctx.config.llm, contextLimits: { chat: 10_000 } },
      }),
    ).toBe(6_000);

    const longTranscript =
      "上午聊了很多日常。" + "细节记录，".repeat(2_000) + "睡前关键约定：TAIL_BEDTIME_PROMISE";
    expect(longTranscript.length).toBeGreaterThan(10_000);

    // 1. 常规 128k 窗口下 10k+ 字完整透传，睡前关键内容绝不静默丢弃
    const fullChat = new MockChatModel();
    fullChat.queueStream(() => [{ type: "text_delta", delta: '{"summary": "完整接收原文"}' }]);
    const resFull = await runMemoryGistPass(
      {
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: fullChat,
      },
      { targetDay: "2026-11-30", fallbackTranscript: longTranscript },
    );
    expect(resFull.ok).toBe(true);
    const fullPrompt = String(fullChat.requests[0]!.messages[0]!.content);
    expect(fullPrompt).toContain("TAIL_BEDTIME_PROMISE");
    expect(fullPrompt).not.toContain("已截断");

    // 2. 紧窗口限制下超出预算时，显式告知模型已截断多少字
    const tightChat = new MockChatModel();
    tightChat.queueStream(() => [{ type: "text_delta", delta: '{"summary": "窗口受限"}' }]);
    const resTight = await runMemoryGistPass(
      {
        dataDir: ctx.dataDir,
        promptsDir: PROMPTS_DIR,
        clock: ctx.clock,
        memoryIndex: ctx.index,
        memoryTools: ctx.tools,
        chatModel: tightChat,
        getConfig: () => ({
          ...ctx!.config,
          llm: { providers: {}, slots: {}, thinking: { enabled: false }, ...ctx!.config.llm, contextLimits: { chat: 10_000 } },
        }),
      },
      { targetDay: "2026-11-30", fallbackTranscript: longTranscript },
    );
    expect(resTight.ok).toBe(true);
    const tightPrompt = String(tightChat.requests[0]!.messages[0]!.content);
    expect(tightPrompt).toContain("已超出当前模型窗口预算（6000 字）");
    expect(tightPrompt).not.toContain("TAIL_BEDTIME_PROMISE");
  });
});
