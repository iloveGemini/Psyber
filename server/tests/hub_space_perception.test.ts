import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { VirtualClock } from "../src/core/clock.ts";
import { bootPsyberRuntime, type PsyberRuntime } from "../src/index.ts";
import type { ChatModelClient, ChatStreamChunk, ChatStreamRequest } from "../src/llm/client.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function pairClient(rt: PsyberRuntime): Promise<string> {
  const code = rt.pairing.issueCode().code;
  const res = await rt.app.request("/api/v1/auth/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, deviceName: "perception-test", platform: "test" }),
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { token: string };
  return json.token;
}

function extractLastUserText(req: ChatStreamRequest): string {
  const last = req.messages[req.messages.length - 1];
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  if (Array.isArray(last.content)) {
    return last.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

async function sendChatAndWait(
  rt: PsyberRuntime,
  token: string,
  text: string,
  seenPrompts: string[],
): Promise<string> {
  const before = seenPrompts.length;
  const res = await rt.app.request("/api/v1/chat/messages", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ content: text }),
  });
  expect(res.status).toBe(202);
  const deadline = Date.now() + 4000;
  while (seenPrompts.length <= before) {
    if (Date.now() > deadline) throw new Error("timeout waiting for chat turn");
    await new Promise((r) => setTimeout(r, 15));
  }
  // 等游标提交完成
  await new Promise((r) => setTimeout(r, 40));
  return seenPrompts[seenPrompts.length - 1] ?? "";
}

describe("Spec 07 Phase 2c + Spec 09 书桌/抽屉感知闭环", () => {
  test("<activity_hub> 极薄注入、防剧透隔离、hub_seen_at 推进 + hub.note.opened 单次回执", async () => {
    const dataDir = await makeTempDir("psyber-hub-perception-");
    const clock = new VirtualClock(Date.UTC(2026, 11, 18, 12, 0, 0), "Asia/Shanghai");
    const seenPrompts: string[] = [];
    const seenSystemPrompts: string[] = [];

    const chatModel: ChatModelClient = {
      contextWindow: 100_000,
      modelId: "mock-chat",
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        seenPrompts.push(extractLastUserText(req));
        seenSystemPrompts.push(req.systemPrompt);
        yield { type: "text_delta", delta: "收到啦" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel,
      startHeartbeatTimer: false,
      fetchImpl: (async () => {
        throw new Error("offline test fetch blocked");
      }) as unknown as typeof fetch,
    });

    try {
      const token = await pairClient(rt);

      // 1. 用户新上架一部书，推进到第 5 章，并写一条剧透折叠批注（Resident 还在第 1 章）
      clock.advance(1000);
      const created = rt.hub.createItem({
        kind: "book",
        title: "三体",
        creator: "刘慈欣",
        createdBy: "user",
        status: "doing",
      });
      rt.hub.upsertParticipant(created.item.id, "user", {
        status: "doing",
        progressValue: 5,
        progressLabel: "第 5 章",
      });
      rt.hub.upsertParticipant(created.item.id, "resident", {
        status: "doing",
        progressValue: 1,
        progressLabel: "第 1 章",
      });
      clock.advance(1000);
      const secretBody = "剧透绝密正文：罗辑最后威慑了三体世界";
      rt.hub.addNote(created.item.id, "user", {
        anchorOrder: 5,
        anchorLabel: "第 5 章",
        spoilerGuard: true,
        quoteText: "剧透绝密摘录片段",
        body: secretBody,
      });

      // Resident 也写一条剧透折叠批注在第 8 章，供稍后用户显式拆阅
      const residentNote = rt.hub.addNote(created.item.id, "resident", {
        anchorOrder: 8,
        anchorLabel: "第 8 章",
        spoilerGuard: true,
        quoteText: "第 8 章原句",
        body: "这是 Roy 留在第 8 章的感想",
      });

      // 2. 第一轮对话：Layer 1 <session_baseline><activity_hub> 包含双人进度，Layer 2 <turn_event> 包含批注提示，绝不泄漏剧透正文/摘录
      const prompt1 = await sendChatAndWait(rt, token, "在干嘛", seenPrompts);
      const sys1 = seenSystemPrompts[0] ?? "";
      expect(sys1).toContain("<session_baseline>");
      expect(sys1).toContain("<activity_hub>");
      expect(sys1).toContain("《三体》");
      expect(sys1).toContain("对方第 5 章");
      expect(sys1).toContain("我第 1 章");
      expect(prompt1).toContain("<turn_event ");
      expect(prompt1).toContain("防剧透已折叠");
      expect(prompt1).not.toContain("新留1条批注");
      expect(prompt1).not.toContain(secretBody);
      expect(prompt1).not.toContain("剧透绝密摘录片段");

      // hub_seen_at 游标应在非静默轮后推进
      const hubSeenAfterTurn1 = Number(rt.events.getCursor("hub_seen_at") ?? "0");
      expect(hubSeenAfterTurn1).toBeGreaterThan(0);

      // Pulse 信号在游标推进后不应再重复报告旧动向
      expect(rt.hub.getPulseSignals(hubSeenAfterTurn1)).toEqual([]);

      // 3. 用户显式拆阅 Resident 的剧透批注两次：仅首次写入 hub.note.opened 系统事实
      clock.advance(2000);
      rt.hub.openNote(created.item.id, residentNote.id, "user");
      rt.hub.openNote(created.item.id, residentNote.id, "user");

      const unnoticed = rt.events.listUnnoticedEvents(20);
      const openedEvents = unnoticed.filter((e) => e.kind === "hub.note.opened");
      expect(openedEvents.length).toBe(1);
      // 仅作为 <turn_event> 与 Pulse 的内部回执，绝不混入前台对话时间线
      const historyItems = rt.events.listHistory({ limit: 50 }).items;
      expect(historyItems.some((e) => e.kind === "hub.note.opened")).toBe(false);

      // 4. 第二轮对话：<turn_event> 应包含拆阅回执，且不再重复架上旧动向
      const prompt2 = await sendChatAndWait(rt, token, "刚刚看了你的批注", seenPrompts);
      expect(prompt2).toContain("<turn_event ");
      expect(prompt2).toContain("拆阅了你在《三体》（第 8 章）的剧透折叠批注");
      expect(prompt2).not.toContain("架上动向");

      // 5. 第三轮对话：events_notice 游标已消费，不再重复注入 hub.note.opened
      const prompt3 = await sendChatAndWait(rt, token, "继续聊", seenPrompts);
      expect(prompt3).not.toContain("拆阅了你在《三体》（第 8 章）的剧透折叠批注");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("书桌共写（编辑 resident 条目）与非 .md 文件 + 抽屉新露出标题（严禁漏正文）感知闭环", async () => {
    const dataDir = await makeTempDir("psyber-space-perception-");
    const clock = new VirtualClock(Date.UTC(2026, 11, 18, 14, 0, 0), "Asia/Shanghai");
    const seenPrompts: string[] = [];

    const chatModel: ChatModelClient = {
      contextWindow: 100_000,
      modelId: "mock-chat",
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        seenPrompts.push(extractLastUserText(req));
        yield { type: "text_delta", delta: "看到了" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel,
      startHeartbeatTimer: false,
      fetchImpl: (async () => {
        throw new Error("offline test fetch blocked");
      }) as unknown as typeof fetch,
    });

    try {
      const token = await pairClient(rt);

      // 1. Resident 先在书桌上放一张清单（author: "resident"）
      const residentItem = await rt.space.createDeskNote({
        title: "周末采购清单",
        kind: "checklist",
        content: "- [ ] 咖啡豆\n- [ ] 燕麦奶",
        author: "resident",
      });

      // 推进时间，用户通过 HTTP PATCH 编辑这张 resident 起的书桌清单
      clock.advance(5000);
      const patchRes = await rt.app.request("/api/v1/desk/file", {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          path: residentItem.path,
          content: "- [x] 咖啡豆\n- [ ] 燕麦奶\n- [ ] 抹茶粉",
        }),
      });
      expect(patchRes.status).toBe(200);

      // 2. 同时在 desk/ 放入一个非 .md 文件并标记用户触达
      clock.advance(1000);
      const nonMdPath = path.join(dataDir, "desk", "旅行预算.csv");
      await fs.writeFile(nonMdPath, "item,cost\nflight,1200\n", "utf8");
      rt.space.markDeskUserActivity("旅行预算.csv", "created");

      // 3. 在用户抽屉创建 2 篇笔记：1 篇隐藏标题，1 篇开放标题（visibleTitle: true）
      clock.advance(1000);
      const hiddenSecretTitle = "绝对不可见的隐藏日记标题";
      const hiddenSecretBody = "隐藏日记正文绝不能泄漏";
      await rt.space.createUserNote({
        title: hiddenSecretTitle,
        content: hiddenSecretBody,
        visibleTitle: false,
      });

      const visibleTitle = "给明年夏天的一封信";
      const visibleSecretBody = "抽屉里的私密正文绝不能出现在动态上下文里";
      await rt.space.createUserNote({
        title: visibleTitle,
        content: visibleSecretBody,
        visibleTitle: true,
      });

      // 验证 Pulse 信号都能捕获到（书桌共写 + 非 .md 文件 + 抽屉开放标题，且绝不漏正文/隐藏标题）
      const deskSignals = await rt.space.getDeskPulseSignals(0);
      expect(deskSignals.join("\n")).toContain("《周末采购清单》");
      expect(deskSignals.join("\n")).toContain("旅行预算.csv");

      const drawerSignals = await rt.space.getUserDrawerTitlePulseSignals(0);
      expect(drawerSignals.join("\n")).toContain(visibleTitle);
      expect(drawerSignals.join("\n")).not.toContain(hiddenSecretTitle);
      expect(drawerSignals.join("\n")).not.toContain(visibleSecretBody);

      // 4. 第一轮对话：应通过 Layer 2 <turn_event> 一次性注入书桌变动（含共写清单 + 非 .md 文件）与抽屉新露出开放标题
      const prompt1 = await sendChatAndWait(rt, token, "我改了下桌上的清单", seenPrompts);
      expect(prompt1).toContain("<turn_event ");
      expect(prompt1).toContain("《周末采购清单》");
      expect(prompt1).toContain("旅行预算.csv");
      expect(prompt1).toContain("对方抽屉新露出或更新了开放标题的笔记");
      expect(prompt1).toContain(`「${visibleTitle}」`);
      expect(prompt1).not.toContain(hiddenSecretTitle);
      expect(prompt1).not.toContain(hiddenSecretBody);
      expect(prompt1).not.toContain(visibleSecretBody);

      // 游标应已推进
      const deskSeen = Number(rt.events.getCursor("desk_seen_at") ?? "0");
      const drawerTitlesSeen = Number(rt.events.getCursor("user_drawer_titles_seen_at") ?? "0");
      expect(deskSeen).toBeGreaterThan(0);
      expect(drawerTitlesSeen).toBeGreaterThan(0);

      // 5. 第二轮对话：无新改动时，不再重复提示书桌变动和抽屉开放标题更新
      const prompt2 = await sendChatAndWait(rt, token, "嗯嗯", seenPrompts);
      expect(prompt2).not.toContain("书桌变动");
      expect(prompt2).not.toContain("对方抽屉新露出或更新了开放标题的笔记");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("审查回归：hub.enabled 开关、大量音乐不挤占书影、状态标签、280字保尾与幂等拆封", async () => {
    const dataDir = await makeTempDir("psyber-perception-reg-");
    const clock = new VirtualClock(Math.max(Date.now(), Date.UTC(2026, 11, 18, 16, 0, 0)), "Asia/Shanghai");

    const chatModel: ChatModelClient = {
      contextWindow: 100_000,
      modelId: "mock-chat",
      async *stream(): AsyncIterable<ChatStreamChunk> {
        yield { type: "text_delta", delta: "ok" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel,
      startHeartbeatTimer: false,
      fetchImpl: (async () => {
        throw new Error("offline test fetch blocked");
      }) as unknown as typeof fetch,
    });

    try {
      const token = await pairClient(rt);

      // 1. 先创建一本书（用户 done 无 progressLabel，resident doing）
      clock.advance(1000);
      const book = rt.hub.createItem({
        kind: "book",
        title: "银河帝国基地三部曲精装典藏纪念完整合集特别版",
        createdBy: "user",
        status: "done",
      });
      rt.hub.upsertParticipant(book.item.id, "resident", {
        status: "doing",
        progressValue: 1,
        progressLabel: "第 1 章",
      });
      rt.hub.addNote(book.item.id, "user", {
        anchorOrder: 10,
        anchorLabel: "第 10 章",
        spoilerGuard: true,
        quoteText: "第 10 章原句",
        body: "剧透内容不准出现",
      });

      // 再灌入 65 条更新时间更新的 music 记录，验证不会挤占 book/screen
      for (let i = 0; i < 65; i++) {
        clock.advance(100);
        rt.hub.createItem({
          kind: "music",
          title: `曲目 ${i + 1}`,
          musicType: "track",
          neteaseId: String(100000 + i),
          createdBy: "user",
          status: "done",
          autoEnrich: false,
        });
      }

      // 2. 验证未被 65 条音乐挤占，且 done 状态渲染为「读过」而非「未开」
      const ctx = rt.hub.buildRuntimeContext(0);
      expect(ctx.block).toContain("对方读过");
      expect(ctx.block).not.toContain("对方未开");
      expect(ctx.block).toContain("含1条剧透折叠");
      expect(ctx.block).toContain("详情与批注可用 hub.list / hub.get 查看。");
      expect(ctx.block.length).toBeLessThanOrEqual(280);
      expect(ctx.block).not.toContain("剧透内容不准出现");

      const pulseSignals = rt.hub.getPulseSignals(0);
      expect(pulseSignals.length).toBeGreaterThan(0);
      expect(pulseSignals.join("\n")).toContain("银河帝国");

      // 2b. 验证 buildDelta 超 2 部作品有新批注与超 3 部作品有变动时输出汇总提示且 emoji 标题不截断代理对
      const extraEmojiBooks = ["一二三四五六七八九十一二三四五六七🌟二", "甲乙丙丁戊己庚辛壬癸甲乙丙丁戊", "子丑寅卯辰巳午未申酉子丑寅卯辰"];
      for (let i = 0; i < extraEmojiBooks.length; i++) {
        clock.advance(100);
        const bk = rt.hub.createItem({
          kind: "book",
          title: extraEmojiBooks[i]!,
          createdBy: "user",
          status: "want",
          autoEnrich: false,
        });
        clock.advance(100);
        rt.hub.addNote(bk.item.id, "user", { anchorOrder: 1, anchorLabel: "第 1 章", quoteText: `原句 ${i}`, body: `批注 ${i}` });
      }
      const deltaRes = rt.hub.buildDelta(0);
      expect(deltaRes.lines.some((l) => l.includes("另有 2 部作品也有新批注"))).toBe(true);
      expect(deltaRes.lines.join("\n")).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
      expect(deltaRes.lines.join("\n")).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);

      // 3. 关闭 hub.enabled 后，buildRuntimeContext 与 getPulseSignals 均应静默返回空
      rt.config.hub = { ...rt.config.hub!, enabled: false };
      expect(rt.hub.buildRuntimeContext(0)).toEqual({ block: "", maxUserUpdatedAt: null });
      expect(rt.hub.getPulseSignals(0)).toEqual([]);
      rt.config.hub = { ...rt.config.hub!, enabled: true };

      // 4. 重复对非胶囊/已拆封书桌便签调用 /api/v1/desk/unseal，不应误标 desk:user_touched 触发 Pulse 信号
      const deskItem = await rt.space.createDeskNote({
        title: "普通公开便签",
        kind: "note",
        content: "不需要拆封的内容",
        author: "resident",
      });
      clock.advance(5000);
      const beforeUnsealSignals = await rt.space.getDeskPulseSignals(0);
      expect(beforeUnsealSignals).toEqual([]);

      const unsealRes = await rt.app.request("/api/v1/desk/unseal", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ path: deskItem.path }),
      });
      expect(unsealRes.status).toBe(200);
      const afterUnsealSignals = await rt.space.getDeskPulseSignals(0);
      expect(afterUnsealSignals).toEqual([]);

      // 5. Psyber 自己通过 fs_edit 编辑用户创建的共写笔记后，下一轮不应误判为“用户新改动”
      clock.advance(5000);
      const userNote = await rt.space.createDeskNote({
        title: "双人周末计划",
        kind: "note",
        content: "周六去爬山",
        author: "user",
      });
      const firstCtx = await rt.space.buildDeskRuntimeContext(0);
      expect(firstCtx.block).toContain("《双人周末计划》");
      const seenAfterCreate = firstCtx.maxUserUpdatedAt ?? clock.now();

      clock.advance(5000);
      const editRes = await rt.registry.invoke(
        "fs_edit",
        {
          space: "desk",
          path: userNote.path,
          old_string: "周六去爬山",
          new_string: "周六去爬山，顺便看日落",
        },
        {
          turnId: "t-desk-self-edit",
          sessionId: "s-desk-self-edit",
          mode: "chat",
          touchedMemoryPaths: new Set<string>(),
          expressionCount: 0,
          expressions: [],
        },
      );
      expect(editRes.ok).toBe(true);

      const afterResidentEditCtx = await rt.space.buildDeskRuntimeContext(seenAfterCreate);
      expect(afterResidentEditCtx.block).not.toContain("《双人周末计划》");
      expect(await rt.space.getDeskPulseSignals(seenAfterCreate)).toEqual([]);

      // 用户之后通过 HTTP PATCH 再编辑该共写笔记，应重新正常触发感知
      clock.advance(5000);
      const userPatchRes = await rt.app.request("/api/v1/desk/file", {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          path: userNote.path,
          content: "周六去爬山，顺便看日落，再带保温杯",
        }),
      });
      expect(userPatchRes.status).toBe(200);
      const afterUserEditCtx = await rt.space.buildDeskRuntimeContext(seenAfterCreate);
      expect(afterUserEditCtx.block).toContain("《双人周末计划》");
      expect((await rt.space.getDeskPulseSignals(seenAfterCreate)).join("\n")).toContain("《双人周末计划》");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
