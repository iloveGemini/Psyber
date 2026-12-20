import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hashBearerToken } from "../src/api/pairing.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { readPrompt } from "../src/core/prompts.ts";
import {
  buildOutboundMcpDetail,
  categorizeWakeTools,
  formatCoarseWakePhrase,
} from "../src/engine/direct.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

describe("感知唤醒细化、工具语义兜底、共享空间未看提醒与正文链接契约", () => {
  test("formatCoarseWakePhrase 细化感知信号且绝不泄露自留提示；categorizeWakeTools 与外发 MCP 脱敏预览正确", () => {
    expect(
      formatCoarseWakePhrase("感知条件触发（到达「家」）｜当时留给自己的提示：问问到家没"),
    ).toBe("感知到 · 到达「家」");
    expect(
      formatCoarseWakePhrase(
        "感知条件触发（18:20 到达「家」，此前因夜间睡眠窗暂缓）｜当时留给自己的提示：私密念头",
      ),
    ).toBe("感知到 · 到达「家」");
    expect(
      formatCoarseWakePhrase(
        "感知条件触发（手机电量偏低（约 15%），此前因唤醒异常重试）｜当时留给自己的提示：提醒充电",
      ),
    ).toBe("感知到 · 手机电量偏低（约 15%）");
    expect(
      formatCoarseWakePhrase(
        [
          "合并感知条件触发（以下 2 条此前因暂缓或异常重试累计，合并为本次一次唤醒）：",
          "- 07:30 刚起床（早晨闹钟停/唤醒）（夜间睡眠窗）｜当时留给自己的提示：早安",
          "- 08:15 到达「公司」（夜间睡眠窗）｜当时留给自己的提示：摸鱼",
        ].join("\n"),
      ),
    ).toBe("感知到 · 刚起床（早晨闹钟停/唤醒） 等 2 项动静");
    expect(
      formatCoarseWakePhrase("周期处境巡检（距上次互动约 2 小时；未读纸条 1 条），当前余光与近期状态供参考"),
    ).toBe("门缝下有新纸条");
    expect(
      formatCoarseWakePhrase("周期处境巡检（距上次互动约 3 小时），当前余光与近期状态供参考"),
    ).toBe("自己醒来了一会儿");

    // 确认绝不泄露自留提示文本
    const out = formatCoarseWakePhrase("感知条件触发（电脑刚解锁回到桌前）｜当时留给自己的提示：秘密小抄");
    expect(out).toBe("感知到 · 电脑刚解锁回到桌前");
    expect(out).not.toContain("秘密小抄");

    expect(
      categorizeWakeTools(["hub.list", "hub.add_note", "music_play", "generate_image", "web_search"]),
    ).toEqual(["hub", "music", "image", "search"]);

    // 对外发布/写入类 MCP 生成脱敏摘要，只读 MCP 与 web_search 绝不透出
    expect(
      buildOutboundMcpDetail("mcp.github.create_issue", {
        repo: "psyber/demo",
        title: "测试反馈",
        body: "token=sk-1234567890abcdefghijklmnop",
      }),
    ).toContain("title: 测试反馈");
    expect(
      buildOutboundMcpDetail("mcp.github.create_issue", {
        body: "sk-1234567890abcdefghijklmnop",
      }),
    ).not.toContain("sk-1234567890abcdefghijklmnop");
    expect(
      buildOutboundMcpDetail("mcp.custom.send_webhook", {
        title: "状态同步",
        password: "plain-password-value",
        apiKey: "plain-custom-key",
        cookie: "sid=abc123",
      }),
    ).toBe("title: 状态同步");
    expect(
      buildOutboundMcpDetail("mcp.custom.send_webhook", {
        token: "arbitrary-token",
        secret: "arbitrary-secret",
      }),
    ).toBeUndefined();
    const emojiDetail = buildOutboundMcpDetail("mcp.notes.post_note", {
      title: "😀".repeat(30),
    });
    expect(emojiDetail).toBeDefined();
    expect(emojiDetail!.includes("\uFFFD")).toBe(false);
    expect(() => encodeURIComponent(emojiDetail!)).not.toThrow();
    expect(buildOutboundMcpDetail("mcp.github.get_issue", { id: 1 })).toBeUndefined();
    expect(buildOutboundMcpDetail("web_search", { query: "私人搜索词" })).toBeUndefined();
    expect(buildOutboundMcpDetail("web_fetch", { url: "https://example.com" })).toBeUndefined();
  });

  test("历史回放重算旧感知短语与原始 hub.* 英文名；书桌与架子未看更新计数及点开消标闭环", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-wake-unseen-"));
    const token = "test-token-unseen";
    const clock = new VirtualClock(Date.parse("2026-12-14T12:00:00.000Z"));
    const chatModel = new MockChatModel();
    const promptsDir = path.resolve(import.meta.dir, "..", "..", "prompts");

    const rt = await bootPsyberRuntime({
      dataDir: tmpDir,
      promptsDir,
      clock,
      chatModel,
      cinemaAllowAutoSpawn: false,
      writeLocalPairFile: false,
      fetchImpl: (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch,
    });
    rt.config.auth.devices.push({
      deviceId: "dev-1",
      deviceName: "Test Client",
      platform: "macos",
      tokenHash: hashBearerToken(token),
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });

    try {
      // 0) 验证主提示词已写入可点链接说明
      const mainPrompt = await readPrompt(promptsDir, "main.md");
      expect(mainPrompt.body).toContain("psyber://desk/");
      expect(mainPrompt.body).toContain("psyber://hub/");

      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };
      const sid = rt.engine.getActiveSessionId();

      // 1) 写入历史旧格式 wake_trigger（存死「感知到动静醒的」）与原始英文 hub.add_note
      rt.events.append({
        sessionId: sid,
        role: "user",
        kind: "wake_trigger",
        content: "感知条件触发（开始听歌：周杰伦 - 晴天）｜当时留给自己的提示：聊聊这首歌",
        metadata: {
          wakeReason: "感知条件触发（开始听歌：周杰伦 - 晴天）｜当时留给自己的提示：聊聊这首歌",
          wakePhrase: "感知到动静醒的",
        },
      });
      rt.events.append({
        sessionId: sid,
        role: "assistant",
        kind: "chat",
        content: "我写好了",
        metadata: {
          toolSummary: [{ name: "hub.add_note", label: "hub.add_note", ok: true, kind: "general" }],
          journalSteps: [
            {
              step: 0,
              tools: [{ name: "hub.upsert_music", label: "hub.upsert_music", ok: true, kind: "general" }],
            },
          ],
        },
      });

      const histRes = await rt.app.request("/api/v1/chat/history?limit=20", { headers });
      expect(histRes.status).toBe(200);
      const histJson = (await histRes.json()) as {
        items: Array<{
          kind: string;
          wakePhrase?: string;
          toolSummary?: Array<{ name: string; label: string }>;
          journalSteps?: Array<{ tools: Array<{ name: string; label: string }> }>;
        }>;
      };
      const wakeItem = histJson.items.find((i) => i.kind === "wake_trigger");
      expect(wakeItem?.wakePhrase).toBe("感知到 · 开始听歌：周杰伦 - 晴天");
      const chatItem = histJson.items.find((i) => i.kind === "chat");
      expect(chatItem?.toolSummary?.[0]?.label).toBe("在架子上留了一条批注");
      expect(chatItem?.journalSteps?.[0]?.tools?.[0]?.label).toBe("往音乐架子里收歌或添歌单");

      // 2) 初始未看更新均为 0
      const unseen0 = (await (await rt.app.request("/api/v1/space/unseen", { headers })).json()) as {
        deskCount: number;
        hubCount: number;
      };
      expect(unseen0.deskCount).toBe(0);
      expect(unseen0.hubCount).toBe(0);

      // 3) Psyber 通过 fs_write(space="desk") 写入书桌 -> 触发未看计数与条目红点
      const fsWriteRes = await rt.registry.invoke(
        "fs_write",
        { space: "desk", path: "weekend-plan.md", content: "# 周末计划\n\n一起去逛书店。" },
        {
          turnId: "turn-1",
          sessionId: sid,
          mode: "chat",
          touchedMemoryPaths: new Set(),
          expressionCount: 0,
          expressions: [],
        },
      );
      expect(fsWriteRes.ok).toBe(true);

      // 只读预览 ?peek=1 不应误消未看红点
      const peekRes = await rt.app.request("/api/v1/desk/file?path=weekend-plan.md&peek=1", {
        headers,
      });
      expect(peekRes.status).toBe(200);
      const unseenAfterPeek = (await (await rt.app.request("/api/v1/space/unseen", { headers })).json()) as {
        deskCount: number;
        deskPaths: string[];
      };
      expect(unseenAfterPeek.deskCount).toBe(1);
      expect(unseenAfterPeek.deskPaths).toEqual(["weekend-plan.md"]);

      const unseen1 = (await (await rt.app.request("/api/v1/space/unseen", { headers })).json()) as {
        deskCount: number;
        hubCount: number;
        deskPaths: string[];
      };
      expect(unseen1.deskCount).toBe(1);
      expect(unseen1.deskPaths).toEqual(["weekend-plan.md"]);

      const deskOverview = (await (await rt.app.request("/api/v1/desk", { headers })).json()) as {
        unseenCount: number;
        items: Array<{ path: string; hasUnreadUpdate?: boolean }>;
      };
      expect(deskOverview.unseenCount).toBe(1);
      expect(deskOverview.items.find((i) => i.path === "weekend-plan.md")?.hasUnreadUpdate).toBe(true);

      // 用户点开读取书桌文件 -> 自动消红点
      const readRes = await rt.app.request("/api/v1/desk/file?path=weekend-plan.md", { headers });
      expect(readRes.status).toBe(200);
      const unseen2 = (await (await rt.app.request("/api/v1/space/unseen", { headers })).json()) as {
        deskCount: number;
      };
      expect(unseen2.deskCount).toBe(0);

      // Psyber 写入后再通过 fs_move 移回 private/，应同步清掉旧书桌未看键
      await rt.registry.invoke(
        "fs_write",
        { space: "desk", path: "temp-draft.md", content: "临时草稿" },
        {
          turnId: "turn-move-1",
          sessionId: sid,
          mode: "chat",
          touchedMemoryPaths: new Set(),
          expressionCount: 0,
          expressions: [],
        },
      );
      expect(rt.events.getCursor("desk:user_unseen")).toContain("temp-draft.md");
      const moveBackRes = await rt.registry.invoke(
        "fs_move",
        { from_space: "desk", from_path: "temp-draft.md", to_space: "private", to_path: "temp-draft.md" },
        {
          turnId: "turn-move-2",
          sessionId: sid,
          mode: "chat",
          touchedMemoryPaths: new Set(),
          expressionCount: 0,
          expressions: [],
        },
      );
      expect(moveBackRes.ok).toBe(true);
      expect(rt.events.getCursor("desk:user_unseen") ?? "").not.toContain("temp-draft.md");

      // 再次由 Psyber 更新书桌并通过 POST /api/v1/desk/seen 清零
      await rt.registry.invoke(
        "fs_write",
        { space: "desk", path: "weekend-plan.md", content: "# 周末计划\n\n改去海边。" },
        {
          turnId: "turn-2",
          sessionId: sid,
          mode: "chat",
          touchedMemoryPaths: new Set(),
          expressionCount: 0,
          expressions: [],
        },
      );
      const seenRes = await rt.app.request("/api/v1/desk/seen", {
        method: "POST",
        headers,
        body: JSON.stringify({ all: true }),
      });
      expect(seenRes.status).toBe(200);
      expect(((await seenRes.json()) as { unseenCount: number }).unseenCount).toBe(0);

      // 4) Psyber 通过 hub.upsert 与 hub.add_note 产出新内容 -> 架子未看更新亮标，用户点开详情自动消标
      const createPlaylistRes = await rt.registry.invoke(
        "hub.upsert",
        { kind: "music", music_action: "create_playlist", title: "深夜开车歌单" },
        {
          turnId: "turn-3",
          sessionId: sid,
          mode: "chat",
          touchedMemoryPaths: new Set(),
          expressionCount: 0,
          expressions: [],
        },
      );
      expect(createPlaylistRes.ok).toBe(true);
      const playlistId = rt.hub.listItems({ kind: "music" })[0]!.item.id;

      const addNoteRes = await rt.registry.invoke(
        "hub.add_note",
        { item_id: playlistId, body: "这组歌很适合雨夜听。" },
        {
          turnId: "turn-4",
          sessionId: sid,
          mode: "chat",
          touchedMemoryPaths: new Set(),
          expressionCount: 0,
          expressions: [],
        },
      );
      expect(addNoteRes.ok).toBe(true);

      const unseen3 = (await (await rt.app.request("/api/v1/space/unseen", { headers })).json()) as {
        hubCount: number;
        bookUnseen: number;
        musicUnseen: number;
        screenUnseen: number;
        hubItemIds: string[];
      };
      expect(unseen3.hubCount).toBe(1);
      expect(unseen3.musicUnseen).toBe(1);
      expect(unseen3.bookUnseen).toBe(0);
      expect(unseen3.screenUnseen).toBe(0);
      expect(unseen3.hubItemIds).toEqual([playlistId]);

      const hubList = (await (
        await rt.app.request("/api/v1/hub/items?kind=music", { headers })
      ).json()) as {
        unseenCount: number;
        items: Array<{ item: { id: string }; hasUnreadUpdate?: boolean; unreadReason?: string }>;
      };
      expect(hubList.unseenCount).toBe(1);
      expect(hubList.items[0]?.hasUnreadUpdate).toBe(true);
      expect(hubList.items[0]?.unreadReason).toBe("note");

      // 用户点开作品详情 -> 自动消红点
      const detailRes = await rt.app.request(`/api/v1/hub/items/${playlistId}`, { headers });
      expect(detailRes.status).toBe(200);
      const unseen4 = (await (await rt.app.request("/api/v1/space/unseen", { headers })).json()) as {
        hubCount: number;
        musicUnseen: number;
      };
      expect(unseen4.hubCount).toBe(0);
      expect(unseen4.musicUnseen).toBe(0);

      // Spec 12 Phase 1：按品类拆分未看计数（book / screen），且直进阅读器读取目录自动消红点
      const bookItem = rt.hub.createItem({
        kind: "book",
        title: "百年孤独",
        createdBy: "resident",
        status: "doing",
      });
      const screenItem = rt.hub.createItem({
        kind: "screen",
        title: "漫长的季节",
        createdBy: "resident",
        status: "doing",
      });
      rt.hub.markResidentUpdate(bookItem.item.id, "note");
      rt.hub.markResidentUpdate(screenItem.item.id, "item");

      const unseenByKind = (await (
        await rt.app.request("/api/v1/space/unseen", { headers })
      ).json()) as {
        hubCount: number;
        bookUnseen: number;
        musicUnseen: number;
        screenUnseen: number;
      };
      expect(unseenByKind.hubCount).toBe(2);
      expect(unseenByKind.bookUnseen).toBe(1);
      expect(unseenByKind.musicUnseen).toBe(0);
      expect(unseenByKind.screenUnseen).toBe(1);

      // 直进阅读器调用 book/toc（非 peek）自动消掉 book 未看，不影响 screen
      const tocPeekRes = await rt.app.request(
        `/api/v1/hub/items/${bookItem.item.id}/book/toc?peek=1`,
        { headers },
      );
      expect(tocPeekRes.status).toBe(200);
      const unseenAfterTocPeek = (await (
        await rt.app.request("/api/v1/space/unseen", { headers })
      ).json()) as { bookUnseen: number };
      expect(unseenAfterTocPeek.bookUnseen).toBe(1);

      const tocRes = await rt.app.request(
        `/api/v1/hub/items/${bookItem.item.id}/book/toc`,
        { headers },
      );
      expect(tocRes.status).toBe(200);
      const unseenAfterToc = (await (
        await rt.app.request("/api/v1/space/unseen", { headers })
      ).json()) as { hubCount: number; bookUnseen: number; screenUnseen: number };
      expect(unseenAfterToc.hubCount).toBe(1);
      expect(unseenAfterToc.bookUnseen).toBe(0);
      expect(unseenAfterToc.screenUnseen).toBe(1);
    } finally {
      await rt.stop();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
