import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { VirtualClock } from "../src/core/clock.ts";
import { bootPsyberRuntime, type PsyberRuntime } from "../src/index.ts";
import type { ChatModelClient, ChatStreamChunk, ChatStreamRequest } from "../src/llm/client.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

async function createTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function pairClient(rt: PsyberRuntime): Promise<string> {
  const { code } = rt.pairing.issueCode();
  const res = await rt.app.request("/api/v1/auth/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, deviceName: "TestMac", platform: "macos" }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string };
  return body.token;
}

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitUntil timed out");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("Ring 1.5 Edit / Reroll / Version 多版本状态机与上锁抽屉闭环", () => {
  test("Edit 仅允许改末条活跃用户消息，弃用旧回复并触发新轮；关门态仅允许改 door_note", async () => {
    const dataDir = await createTempDir("psyber-edit-");
    const clock = new VirtualClock(Date.UTC(2026, 10, 21, 11, 0, 0), "Asia/Shanghai");
    const seenPrompts: string[] = [];
    let callIndex = 0;

    const chatModel: ChatModelClient = {
      contextWindow: 100_000,
      modelId: "mock-chat",
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        callIndex += 1;
        const last = req.messages[req.messages.length - 1];
        const text = typeof last?.content === "string" ? last.content : "";
        seenPrompts.push(text);
        yield { type: "text_delta", delta: `回复#${callIndex}` };
        yield { type: "usage", inputTokens: 100, outputTokens: 20, totalTokens: 120 };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel,
      startHeartbeatTimer: false,
    });

    try {
      const token = await pairClient(rt);
      const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

      // 发出第 1 条与第 2 条消息
      const r1 = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ clientMessageId: "cm-e1", content: "第一句话" }),
      });
      const b1 = (await r1.json()) as { message: { id: string } };
      await waitUntil(() => callIndex === 1);

      clock.advance(2000);
      const r2 = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ clientMessageId: "cm-e2", content: "第二句话（打错了）" }),
      });
      const b2 = (await r2.json()) as { message: { id: string; turnId: string } };
      await waitUntil(() => callIndex === 2);

      // 编辑非末条消息 -> 409 NOT_LATEST_USER_MESSAGE
      const badEdit = await rt.app.request(`/api/v1/chat/messages/${b1.message.id}/edit`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ content: "想改第一句" }),
      });
      expect(badEdit.status).toBe(409);
      const badBody = (await badEdit.json()) as { error: { code: string } };
      expect(badBody.error.code).toBe("NOT_LATEST_USER_MESSAGE");

      // 编辑末条消息 -> 202，生成新 turnId，弃用旧用户行和旧回复#2，触发回复#3
      clock.advance(2000);
      const okEdit = await rt.app.request(`/api/v1/chat/messages/${b2.message.id}/edit`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ content: "第二句话（改好了）" }),
      });
      expect(okEdit.status).toBe(202);
      const okBody = (await okEdit.json()) as { message: { id: string; version: number; groupId: string }; turnId: string };
      expect(okBody.message.version).toBe(2);
      expect(okBody.turnId).toBeTruthy();
      expect(okBody.turnId).not.toBe(b2.message.turnId);
      await waitUntil(() => callIndex === 3);

      // 历史中不再出现被弃用的原用户消息与旧回复#2
      const histRes = await rt.app.request("/api/v1/chat/history", {
        headers: { authorization: `Bearer ${token}` },
      });
      const hist = (await histRes.json()) as { items: Array<{ content: string; role: string }> };
      const contents = hist.items.map((x) => x.content);
      expect(contents).toContain("第一句话");
      expect(contents).toContain("回复#1");
      expect(contents).not.toContain("第二句话（打错了）");
      expect(contents).not.toContain("回复#2");
      expect(contents).toContain("第二句话（改好了）");
      expect(contents).toContain("回复#3");

      // 关门态：禁止编辑 chat（409 DOOR_CLOSED），但允许编辑最新 door_note 且不唤醒 AI
      rt.config.door.state = "closed";
      const closedChatEdit = await rt.app.request(`/api/v1/chat/messages/${okBody.message.id}/edit`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ content: "关门后想偷改 chat" }),
      });
      expect(closedChatEdit.status).toBe(409);

      const noteRes = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ clientMessageId: "cm-note1", content: "门缝纸条原稿" }),
      });
      const noteBody = (await noteRes.json()) as { message: { id: string }; deliveredAs: string };
      expect(noteBody.deliveredAs).toBe("door_note");

      const noteEdit = await rt.app.request(`/api/v1/chat/messages/${noteBody.message.id}/edit`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ content: "门缝纸条修改稿" }),
      });
      expect(noteEdit.status).toBe(202);
      const noteEditBody = (await noteEdit.json()) as { turnId: string | null };
      expect(noteEditBody.turnId).toBeNull();
      expect(callIndex).toBe(3); // 关门改纸条绝不唤醒 AI
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Reroll 生成独立 turnId 的版本组并支持 /version 双向切换，拒绝切换 discarded", async () => {
    const dataDir = await createTempDir("psyber-reroll-");
    const clock = new VirtualClock(Date.UTC(2026, 10, 21, 12, 0, 0), "Asia/Shanghai");
    let replySeq = 0;

    const chatModel: ChatModelClient = {
      contextWindow: 100_000,
      modelId: "mock-chat",
      async *stream(): AsyncIterable<ChatStreamChunk> {
        replySeq += 1;
        yield { type: "text_delta", delta: `第${replySeq}版回答` };
        yield { type: "usage", inputTokens: 80, outputTokens: 20, totalTokens: 100 };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel,
      startHeartbeatTimer: false,
    });

    try {
      const token = await pairClient(rt);
      const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

      await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ clientMessageId: "cm-r1", content: "今天天气怎么样？" }),
      });
      await waitUntil(() => replySeq === 1);

      const h1 = (await (
        await rt.app.request("/api/v1/chat/history", {
          headers: { authorization: `Bearer ${token}` },
        })
      ).json()) as { items: Array<{ id: string; role: string; turnId: string; content: string }> };
      const asstV1 = h1.items.find((x) => x.role === "assistant")!;
      expect(asstV1.content).toBe("第1版回答");

      // Reroll -> 202，生成第 2 版回答与全新 turnId
      clock.advance(1000);
      const rerollRes = await rt.app.request(`/api/v1/chat/messages/${asstV1.id}/reroll`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({}),
      });
      expect(rerollRes.status).toBe(202);
      const rerollBody = (await rerollRes.json()) as {
        turnId: string;
        groupId: string;
        nextVersion: number;
      };
      expect(rerollBody.nextVersion).toBe(2);
      expect(rerollBody.turnId).not.toBe(asstV1.turnId);
      await waitUntil(() => replySeq === 2);

      const h2 = (await (
        await rt.app.request("/api/v1/chat/history", {
          headers: { authorization: `Bearer ${token}` },
        })
      ).json()) as {
        items: Array<{
          id: string;
          role: string;
          content: string;
          version: number;
          versionCount: number;
          groupId: string | null;
        }>;
      };
      const asstV2 = h2.items.find((x) => x.role === "assistant")!;
      expect(asstV2.content).toBe("第2版回答");
      expect(asstV2.version).toBe(2);
      expect(asstV2.versionCount).toBe(2);
      expect(asstV2.groupId).toBe(rerollBody.groupId);

      // 切换回第 1 版
      const sw1 = await rt.app.request(`/api/v1/chat/messages/${asstV2.id}/version`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ version: 1 }),
      });
      expect(sw1.status).toBe(200);
      const sw1Body = (await sw1.json()) as {
        activated: { id: string; content: string; version: number; versionCount: number };
      };
      expect(sw1Body.activated.id).toBe(asstV1.id);
      expect(sw1Body.activated.content).toBe("第1版回答");
      expect(sw1Body.activated.version).toBe(1);
      expect(sw1Body.activated.versionCount).toBe(2);

      // 切换不存在的版本 -> 409 INVALID_VERSION_TARGET
      const swBad = await rt.app.request(`/api/v1/chat/messages/${asstV1.id}/version`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ version: 9 }),
      });
      expect(swBad.status).toBe(409);

      // 关门态禁止 Reroll -> 409 DOOR_CLOSED
      rt.config.door.state = "closed";
      const closedReroll = await rt.app.request(`/api/v1/chat/messages/${asstV1.id}/reroll`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({}),
      });
      expect(closedReroll.status).toBe(409);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Spec 09 双向对称抽屉：fs_write(space=private) 隔离与脱敏 + 强拆退役 410 + 查阅请求经 events_notice 交由 Psyber 自主回应", async () => {
    const dataDir = await createTempDir("psyber-drawer-");
    const clock = new VirtualClock(Date.UTC(2026, 10, 21, 13, 0, 0), "Asia/Shanghai");
    const seenUserBlocks: string[] = [];
    let turnNo = 0;

    const chatModel: ChatModelClient = {
      contextWindow: 100_000,
      modelId: "mock-chat",
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        turnNo += 1;
        const last = req.messages[req.messages.length - 1];
        const text = typeof last?.content === "string" ? last.content : "";
        seenUserBlocks.push(text);
        if (turnNo === 1) {
          yield {
            type: "tool_call",
            id: "tc-dw-1",
            name: "tool_call",
            args: {
              name: "fs_write",
              arguments: {
                space: "private",
                path: "2026-11-21-late-night.md",
                content: "---\ntitle: 深夜随笔\n---\n今天心里有点乱，想把这份脆弱先收进抽屉里。",
              },
            },
          };
          return;
        }
        if (turnNo === 2) {
          yield { type: "text_delta", delta: "写好收起来了。" };
          return;
        }
        if (turnNo === 3) {
          const reqIdMatch = /request_id=([A-Za-z0-9_-]+)/.exec(text);
          const requestId = reqIdMatch?.[1] ?? "";
          yield {
            type: "tool_call",
            id: "tc-resp-1",
            name: "tool_call",
            args: {
              name: "drawer_respond_request",
              arguments: {
                request_id: requestId,
                decision: "approve_once",
                reply_note: "给你看这一次哦",
              },
            },
          };
          return;
        }
        if (turnNo === 4) {
          yield { type: "text_delta", delta: "好呀，折成一张分享卡递给你了。" };
          return;
        }
        yield { type: "text_delta", delta: `收到第${turnNo}轮` };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel,
      startHeartbeatTimer: false,
    });

    try {
      const token = await pairClient(rt);
      const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

      await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ clientMessageId: "cm-d1", content: "晚安，你自己写点日记吧" }),
      });
      await waitUntil(() => turnNo === 2);

      const privateMdPath = path.join(dataDir, "private", "2026-11-21-late-night.md");
      const rawDisk = await fs.readFile(privateMdPath, "utf8");
      expect(rawDisk).toContain("今天心里有点乱");

      const indexCount = rt.db
        .query("SELECT COUNT(*) AS cnt FROM card_index WHERE path LIKE '%private%' OR path LIKE '%late-night%'")
        .get() as { cnt: number };
      expect(indexCount.cnt).toBe(0);

      const histRes = await rt.app.request("/api/v1/chat/history?limit=20", {
        headers: { authorization: `Bearer ${token}` },
      });
      const histJson = (await histRes.json()) as {
        items: Array<{ role: string; journalSteps?: Array<{ tools: Array<{ name: string; label: string }> }> }>;
      };
      const assistantMsg = histJson.items.find((i) => i.role === "assistant");
      const toolEntries = assistantMsg?.journalSteps?.flatMap((s) => s.tools) ?? [];
      expect(toolEntries.some((t) => t.name === "drawer_private")).toBe(true);
      expect(JSON.stringify(toolEntries)).not.toContain("late-night");
      expect(JSON.stringify(toolEntries)).not.toContain("脆弱");

      const listRes = await rt.app.request("/api/v1/drawer", {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        items: Array<Record<string, unknown>>;
      };
      expect(listBody.items).toHaveLength(1);
      expect(listBody.items[0]!.path).toBe("2026-11-21-late-night.md");
      expect(listBody.items[0]!.title).toBe("深夜随笔");
      expect(listBody.items[0]!.content).toBeUndefined();

      const openRes = await rt.app.request("/api/v1/drawer/2026-11-21-late-night/open", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ confirmed: true }),
      });
      expect(openRes.status).toBe(410);

      clock.advance(5000);
      const reqRes = await rt.app.request("/api/v1/drawer/requests", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ targetPath: "2026-11-21-late-night.md", reason: "有点好奇" }),
      });
      expect(reqRes.status).toBe(201);

      clock.advance(60_000);
      await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ clientMessageId: "cm-d2", content: "早安" }),
      });
      await waitUntil(() => turnNo === 4);
      expect(seenUserBlocks[2]).toContain("<events_notice>");
      expect(seenUserBlocks[2]).toContain("请求查看你抽屉里的「深夜随笔」");

      expect(await fs.readFile(privateMdPath, "utf8")).toContain("今天心里有点乱");

      clock.advance(60_000);
      await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ clientMessageId: "cm-d3", content: "今天吃什么" }),
      });
      await waitUntil(() => turnNo === 5);
      expect(seenUserBlocks[4]).not.toContain("请求查看你抽屉里的「深夜随笔」");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
