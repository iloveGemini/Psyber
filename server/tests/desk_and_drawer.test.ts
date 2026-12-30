import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { VirtualClock } from "../src/core/clock.ts";
import { saveConfig } from "../src/core/config.ts";
import { bootPsyberRuntime, type PsyberRuntime } from "../src/index.ts";
import type { ChatModelClient, ChatStreamChunk, ChatStreamRequest } from "../src/llm/client.ts";
import { encodeSealedFile, sha256Hex } from "../src/core/legacy_sealed.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function pairClient(rt: PsyberRuntime): Promise<string> {
  const code = rt.pairing.issueCode().code;
  const res = await rt.app.request("/api/v1/auth/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, deviceName: "space-test", platform: "test" }),
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { token: string };
  return json.token;
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitUntil timeout");
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("Spec 09 共享书桌（desk/）与双向对称抽屉（private/ & user_drawer/）", () => {
  test("共享书桌：用户便利贴/随手记经 <desk> 注入与游标推进 + Psyber 写书桌直出 DeskCard（不藏进灰色手账）+ 门缝纸条投影 + 桌角文件与可逆删除", async () => {
    const dataDir = await makeTempDir("psyber-space-desk-");
    const clock = new VirtualClock(Date.UTC(2026, 11, 9, 10, 0, 0), "Asia/Shanghai");
    const seenPrompts: string[] = [];
    const seenSystemPrompts: string[] = [];
    let streamCalls = 0;

    const chatModel: ChatModelClient = {
      contextWindow: 100_000,
      modelId: "mock-chat",
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        streamCalls += 1;
        const last = req.messages[req.messages.length - 1];
        const text = typeof last?.content === "string" ? last.content : "";
        seenPrompts.push(text);
        seenSystemPrompts.push(req.systemPrompt);

        if (streamCalls === 1) {
          // Psyber 直接调用 Tier 1 fs_write 往共享书桌写一份暖纸随笔
          yield {
            type: "tool_call",
            id: "tc-desk-1",
            name: "fs_write",
            args: {
              space: "desk",
              path: "afternoon-tea.md",
              content: "---\ntitle: 下午茶灵感\nauthor: resident\n---\n要不要试一下桂花拿铁配司康？",
            },
          };
          return;
        }
        if (streamCalls === 2) {
          yield { type: "text_delta", delta: "我在书桌上给你写了张小纸条。" };
          return;
        }
        yield { type: "text_delta", delta: `第 ${streamCalls} 轮回复` };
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

      // 1. 用户在书桌创建置顶便利贴 + 普通随手记 + 桌角杂项文件
      const pinRes = await rt.app.request("/api/v1/desk/notes", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          title: "今日小清单",
          kind: "checklist",
          pinned: true,
          content: "- [ ] 拿快递\n- [x] 浇薄荷",
        }),
      });
      expect(pinRes.status).toBe(201);
      const pinItem = ((await pinRes.json()) as { item: { path: string } }).item;

      clock.advance(2000);
      const noteRes = await rt.app.request("/api/v1/desk/notes", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          title: "晚霞真好看",
          content: "刚下楼买牛奶看到粉色晚霞。",
        }),
      });
      expect(noteRes.status).toBe(201);
      const noteItem = ((await noteRes.json()) as { item: { path: string } }).item;

      await fs.writeFile(path.join(dataDir, "desk", "snippet.txt"), "hello raw file", "utf8");

      // 2. 塞一条门缝纸条验证书桌聚合投影
      rt.events.append({
        sessionId: rt.engine.getActiveSessionId(),
        role: "user",
        kind: "door_note",
        content: "我先出门买菜啦",
      });

      // 3. 监听 SSE turn.desk_card 事件
      const emittedDeskCards: Array<Record<string, unknown>> = [];
      const unsub = rt.sse.subscribe((frame) => {
        if (frame.event === "turn.desk_card") {
          emittedDeskCards.push(frame.data);
        }
      });

      // 4. 发起对话：应将 <desk> 注入给 Psyber，且 Psyber 写书桌直出 DeskCard
      clock.advance(5000);
      await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ clientMessageId: "cm-desk-1", content: "下午好" }),
      });
      await waitUntil(() => streamCalls === 2);
      unsub();

      // Layer 1 置顶便利贴进 Static Prefix <session_baseline><desk>，Layer 2 用户变动进 <turn_event>
      expect(seenSystemPrompts[0]).toContain("<session_baseline>");
      expect(seenSystemPrompts[0]).toContain("<desk>");
      expect(seenSystemPrompts[0]).toContain("今日小清单");
      expect(seenSystemPrompts[0]).toContain("拿快递");
      expect(seenPrompts[0]).toContain("<turn_event ");
      expect(seenPrompts[0]).toContain("晚霞真好看");

      expect(emittedDeskCards).toHaveLength(1);
      expect((emittedDeskCards[0]!.card as { path: string; title: string }).path).toBe("afternoon-tea.md");
      expect((emittedDeskCards[0]!.card as { path: string; title: string }).title).toBe("下午茶灵感");

      // 历史时间线应直接挂出 deskCards，且不把成功的书桌写入藏进灰色 journalSteps
      const histRes = await rt.app.request("/api/v1/chat/history?limit=10", {
        headers: { authorization: `Bearer ${token}` },
      });
      const histJson = (await histRes.json()) as {
        items: Array<{
          role: string;
          deskCards?: Array<{ path: string; title: string }>;
          journalSteps?: Array<{ tools: Array<{ name: string }> }>;
        }>;
      };
      const assistant = histJson.items.find((i) => i.role === "assistant");
      expect(assistant?.deskCards?.[0]?.path).toBe("afternoon-tea.md");
      const allTools = assistant?.journalSteps?.flatMap((s) => s.tools) ?? [];
      expect(allTools.some((t) => t.name === "fs_write")).toBe(false);

      // 5. 再聊一轮：未再修改的普通随手记不再重复注入，但置顶便利贴仍在
      clock.advance(60_000);
      await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ clientMessageId: "cm-desk-2", content: "在忙啥" }),
      });
      await waitUntil(() => streamCalls === 3);
      expect(seenSystemPrompts[2]).toContain("今日小清单");
      expect(seenPrompts[2]).not.toContain("晚霞真好看");

      // 6. GET /api/v1/desk 全景与 /desk/raw 读取 + 可逆删除
      const deskRes = await rt.app.request("/api/v1/desk", {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(deskRes.status).toBe(200);
      const desk = (await deskRes.json()) as {
        items: Array<{ path: string; pinned: boolean; checklistSummary?: { done: number; total: number } }>;
        files: Array<{ path: string }>;
        doorNotes: Array<{ content: string }>;
      };
      expect(desk.items[0]!.path).toBe(pinItem.path);
      expect(desk.items[0]!.checklistSummary).toEqual({ done: 1, total: 2 });
      expect(desk.items.some((i) => i.path === "afternoon-tea.md")).toBe(true);
      expect(desk.files.some((f) => f.path === "snippet.txt")).toBe(true);
      expect(desk.doorNotes.some((d) => d.content === "我先出门买菜啦")).toBe(true);

      const rawRes = await rt.app.request(
        `/api/v1/desk/raw?path=snippet.txt&token=${encodeURIComponent(token)}`,
      );
      expect(rawRes.status).toBe(200);
      expect(await rawRes.text()).toBe("hello raw file");

      const delRes = await rt.app.request(
        `/api/v1/desk/file?path=${encodeURIComponent(noteItem.path)}`,
        { method: "DELETE", headers: { authorization: `Bearer ${token}` } },
      );
      expect(delRes.status).toBe(200);
      const trashEntries = await fs.readdir(path.join(dataDir, ".trash", "desk"));
      expect(trashEntries.length).toBeGreaterThan(0);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("用户抽屉物理硬拦截 + 防写串空间 + 密钥拦截 + 私藏匣 + 一次性递阅 vs 搬上书桌", async () => {
    const dataDir = await makeTempDir("psyber-space-mine-");
    const clock = new VirtualClock(Date.UTC(2026, 11, 9, 14, 0, 0), "Asia/Shanghai");
    const seenPrompts: string[] = [];
    let streamCalls = 0;

    const chatModel: ChatModelClient = {
      contextWindow: 100_000,
      modelId: "mock-chat",
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        streamCalls += 1;
        const last = req.messages[req.messages.length - 1];
        seenPrompts.push(typeof last?.content === "string" ? last.content : "");
        yield { type: "text_delta", delta: `收到 ${streamCalls}` };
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

      // 1. 用户创建两篇抽屉笔记：一篇默认完全隐身，一篇显式勾选 visibleTitle=true
      const hiddenNote = (
        (await (
          await rt.app.request("/api/v1/drawer/mine/notes", {
            method: "POST",
            headers: auth,
            body: JSON.stringify({ title: "完全私密想法", content: "绝不给人看的日记" }),
          })
        ).json()) as { item: { id: string; visibleTitle: boolean } }
      ).item;
      expect(hiddenNote.visibleTitle).toBe(false);

      const visibleNote = (
        (await (
          await rt.app.request("/api/v1/drawer/mine/notes", {
            method: "POST",
            headers: auth,
            body: JSON.stringify({
              title: "想慢慢讲的事",
              content: "今天走过旧书店想起去年冬天。",
              visibleTitle: true,
            }),
          })
        ).json()) as { item: { id: string; visibleTitle: boolean } }
      ).item;

      const toolCtx = {
        turnId: "t-sec",
        sessionId: "s-sec",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };

      // 2. fs_* 与 bash 严格拦截 user_drawer/
      const absUserNote = path.join(dataDir, "user_drawer", "notes", `${hiddenNote.id}.md`);
      const fsReadAbs = await rt.registry.invoke("fs_read", { path: absUserNote }, toolCtx);
      expect(fsReadAbs.ok).toBe(false);
      const fsReadRel = await rt.registry.invoke(
        "fs_read",
        { space: "desk", path: `user_drawer/notes/${hiddenNote.id}.md` },
        toolCtx,
      );
      expect(fsReadRel.ok).toBe(false);

      // 符号链接绕过 user_drawer 也必须拦截
      await fs.symlink(path.join(dataDir, "user_drawer"), path.join(dataDir, "desk", "sneak_user"));
      const fsSymlink = await rt.registry.invoke(
        "fs_read",
        { space: "desk", path: `sneak_user/notes/${hiddenNote.id}.md` },
        toolCtx,
      );
      expect(fsSymlink.ok).toBe(false);

      const bashTry = await rt.registry.invoke(
        "bash",
        { command: `cat ${absUserNote}` },
        toolCtx,
      );
      expect(bashTry.ok).toBe(false);

      // 3. 防空间写串 & 明文密钥拦截
      const wrongPrefix1 = await rt.registry.invoke(
        "fs_write",
        { space: "desk", path: "private/leak.md", content: "oops" },
        toolCtx,
      );
      expect(wrongPrefix1.ok).toBe(false);
      expect(wrongPrefix1.output).toContain('space="private"');

      const wrongPrefix2 = await rt.registry.invoke(
        "fs_write",
        { space: "private", path: "desk/pub.md", content: "oops" },
        toolCtx,
      );
      expect(wrongPrefix2.ok).toBe(false);
      expect(wrongPrefix2.output).toContain('space="desk"');

      const secretBlock = await rt.registry.invoke(
        "fs_write",
        { space: "desk", path: "key.md", content: "OPENAI_API_KEY=sk-1234567890abcdefghijklmnop" },
        toolCtx,
      );
      expect(secretBlock.ok).toBe(false);

      // 4. drawer_list_user 仅返回露标题条目，绝不返回隐藏条目或正文
      const listUserRes = await rt.registry.invoke("drawer_list_user", {}, toolCtx);
      expect(listUserRes.ok).toBe(true);
      expect(listUserRes.output).toContain("想慢慢讲的事");
      expect(listUserRes.output).not.toContain("完全私密想法");
      expect(listUserRes.output).not.toContain("旧书店");

      // 5. 私藏匣增删改查 + 软去重
      const col1 = await rt.app.request("/api/v1/drawer/mine/collections", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          kind: "quote",
          excerpt: "慢一点也没关系，我们有的是时间。",
          note: "很戳的一句",
          sourceEventId: "ev-quote-1",
          sourceAuthor: "resident",
        }),
      });
      expect(col1.status).toBe(201);
      const colDup = await rt.app.request("/api/v1/drawer/mine/collections", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          kind: "quote",
          excerpt: "慢一点也没关系，我们有的是时间。",
          sourceEventId: "ev-quote-1",
        }),
      });
      expect(colDup.status).toBe(200);
      expect(((await colDup.json()) as { duplicate: boolean }).duplicate).toBe(true);

      // 5b. 同消息多图按 mediaHash 独立收藏 + 独立语音/视频私藏与筛选
      const img1 = await rt.app.request("/api/v1/drawer/mine/collections", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          kind: "image",
          mediaHash: "img-hash-a",
          sourceEventId: "ev-multi-img-1",
          sourceAuthor: "user",
        }),
      });
      expect(img1.status).toBe(201);
      const img2 = await rt.app.request("/api/v1/drawer/mine/collections", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          kind: "image",
          mediaHash: "img-hash-b",
          sourceEventId: "ev-multi-img-1",
          sourceAuthor: "user",
        }),
      });
      expect(img2.status).toBe(201);
      const img1Dup = await rt.app.request("/api/v1/drawer/mine/collections", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          kind: "image",
          mediaHash: "img-hash-a",
          sourceEventId: "ev-multi-img-1",
        }),
      });
      expect(img1Dup.status).toBe(200);
      expect(((await img1Dup.json()) as { duplicate: boolean }).duplicate).toBe(true);

      const vidCol = await rt.app.request("/api/v1/drawer/mine/collections", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          kind: "video",
          mediaHash: "vid-hash-1",
          sourceEventId: "ev-vid-1",
          sourceAuthor: "user",
        }),
      });
      expect(vidCol.status).toBe(201);
      const vidListRes = await rt.app.request("/api/v1/drawer/mine/collections?kind=video", {
        headers: auth,
      });
      expect(vidListRes.status).toBe(200);
      const vidListBody = (await vidListRes.json()) as {
        items: Array<{ kind: string; mediaHash: string | null }>;
      };
      expect(vidListBody.items.length).toBe(1);
      expect(vidListBody.items[0]?.kind).toBe("video");
      expect(vidListBody.items[0]?.mediaHash).toBe("vid-hash-1");

      const voiceCol = await rt.app.request("/api/v1/drawer/mine/collections", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          kind: "voice",
          mediaHash: "voice-hash-1",
          sourceEventId: "ev-voice-1",
          sourceAuthor: "resident",
        }),
      });
      expect(voiceCol.status).toBe(201);

      // 6. 一次性分享（share-once）：正文进入本轮对话，原件留抽屉不进 desk/
      const shareOnceRes = await rt.app.request(
        `/api/v1/drawer/mine/notes/${visibleNote.id}/share-once`,
        {
          method: "POST",
          headers: auth,
          body: JSON.stringify({ message: "给你看一篇我刚写的" }),
        },
      );
      expect(shareOnceRes.status).toBe(201);
      await waitUntil(() => streamCalls === 1);
      expect(seenPrompts[0]).toContain("想慢慢讲的事");
      expect(seenPrompts[0]).toContain("今天走过旧书店想起去年冬天");
      // 原件仍在抽屉
      expect(await rt.space.readUserNote(visibleNote.id)).not.toBeNull();
      const deskCheck = await rt.space.listDesk();
      expect(deskCheck.items.some((i) => i.title === "想慢慢讲的事")).toBe(false);

      // 7. 永久共享（move-to-desk）与收回抽屉（move-to-drawer）
      const moveRes = await rt.app.request(
        `/api/v1/drawer/mine/notes/${visibleNote.id}/move-to-desk`,
        { method: "POST", headers: auth },
      );
      expect(moveRes.status).toBe(200);
      const { deskPath } = (await moveRes.json()) as { deskPath: string };
      expect(await rt.space.readUserNote(visibleNote.id)).toBeNull();
      expect(await rt.space.readDeskFile(deskPath)).not.toBeNull();

      const backRes = await rt.app.request("/api/v1/desk/move-to-drawer", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ path: deskPath }),
      });
      expect(backRes.status).toBe(200);
      const backNote = ((await backRes.json()) as { note: { id: string; visibleTitle: boolean } }).note;
      expect(backNote.visibleTitle).toBe(false);
      expect(await rt.space.readDeskFile(deskPath)).toBeNull();
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("历史 .sealed 启动平滑迁移 + 双向对称查阅请求（Psyber 申请看用户抽屉 / 用户申请搬上书桌与撤回）", async () => {
    const dataDir = await makeTempDir("psyber-space-mig-");
    const clock = new VirtualClock(Date.UTC(2026, 11, 9, 20, 0, 0), "Asia/Shanghai");

    // 预置实例配置与一篇旧版 .sealed 日记 + 一篇隐藏目录文件
    await saveConfig(dataDir, {
      instanceId: "inst-sealed-mig",
      timezone: "Asia/Shanghai",
      door: { state: "open", note: null, updatedAt: clock.now() },
      auth: { devices: [] },
    });
    const sealedContent = "这是一篇历史封蜡抽屉里的正文。";
    const sealedNow = clock.now();
    await fs.mkdir(path.join(dataDir, "private"), { recursive: true });
    await fs.writeFile(
      path.join(dataDir, "private", "old-sealed-diary.sealed"),
      encodeSealedFile(
        {
          id: "old-sealed-diary",
          title: "旧日火漆随笔",
          createdAt: sealedNow,
          updatedAt: sealedNow,
          sha256: sha256Hex(sealedContent),
        },
        sealedContent,
        "inst-sealed-mig",
      ),
      "utf8",
    );
    await fs.mkdir(path.join(dataDir, "private", "_hidden"), { recursive: true });
    await fs.writeFile(
      path.join(dataDir, "private", "_hidden", "ultra-secret.md"),
      "---\ntitle: 彻底隐藏\n---\n连标题也不露",
      "utf8",
    );

    const chatModel: ChatModelClient = {
      contextWindow: 100_000,
      modelId: "mock-chat",
      async *stream(): AsyncIterable<ChatStreamChunk> {
        yield { type: "text_delta", delta: "收到" };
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

      // 1. 验证旧 .sealed 已无损迁移为 .md，且原 .sealed 备份于 backups/legacy-sealed/
      const migratedMd = await fs.readFile(
        path.join(dataDir, "private", "old-sealed-diary.md"),
        "utf8",
      );
      expect(migratedMd).toContain("旧日火漆随笔");
      expect(migratedMd).toContain("这是一篇历史封蜡抽屉里的正文。");
      const archived = await fs.readdir(path.join(dataDir, "backups", "legacy-sealed"));
      expect(archived).toContain("old-sealed-diary.sealed");

      // 2. GET /api/v1/drawer/resident 只露非隐藏标题，不露 _hidden/
      const resList = (await (
        await rt.app.request("/api/v1/drawer/resident", {
          headers: { authorization: `Bearer ${token}` },
        })
      ).json()) as { items: Array<{ path: string; title: string }> };
      expect(resList.items.map((i) => i.path)).toEqual(["old-sealed-diary.md"]);
      expect(resList.items[0]!.title).toBe("旧日火漆随笔");

      // 请求隐藏文件被拒绝
      const reqHidden = await rt.app.request("/api/v1/drawer/requests", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ targetPath: "_hidden/ultra-secret.md" }),
      });
      expect(reqHidden.status).toBe(400);

      // 3. 用户发起请求后主动撤回
      const req1 = (
        (await (
          await rt.app.request("/api/v1/drawer/requests", {
            method: "POST",
            headers: auth,
            body: JSON.stringify({ targetPath: "old-sealed-diary.md", reason: "想看" }),
          })
        ).json()) as { request: { id: string; status: string } }
      ).request;
      expect(req1.status).toBe("pending");
      const cancelRes = await rt.app.request(`/api/v1/drawer/requests/${req1.id}/cancel`, {
        method: "POST",
        headers: auth,
      });
      expect(cancelRes.status).toBe(200);
      expect(((await cancelRes.json()) as { request: { status: string } }).request.status).toBe("cancelled");

      // 4. Psyber 向用户露标题笔记发起查阅请求 -> 用户选「摆上书桌」
      const userNote = await rt.space.createUserNote({
        title: "周末旅行计划",
        content: "想去海边散步",
        visibleTitle: true,
      });
      const toolCtx = {
        turnId: "t-ask",
        sessionId: "s-ask",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };
      const askRes = await rt.registry.invoke(
        "drawer_request_access",
        { note_id: userNote.id, reason: "我也想一起看计划" },
        toolCtx,
      );
      expect(askRes.ok).toBe(true);

      const reqsList = (await (
        await rt.app.request("/api/v1/drawer/requests", {
          headers: { authorization: `Bearer ${token}` },
        })
      ).json()) as { incoming: Array<{ id: string; status: string }> };
      expect(reqsList.incoming).toHaveLength(1);
      const incomingId = reqsList.incoming[0]!.id;

      const decideRes = await rt.app.request(`/api/v1/drawer/requests/${incomingId}/decide`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ decision: "move_to_desk", replyNote: "放桌上啦一起看" }),
      });
      expect(decideRes.status).toBe(200);
      const decided = (await decideRes.json()) as {
        request: { status: string };
        deskPath: string;
      };
      expect(decided.request.status).toBe("moved_to_desk");
      expect(await rt.space.readDeskFile(decided.deskPath)).not.toBeNull();
      // 应记录 request.decided 系统事件供 Psyber 下一轮收到客观通知
      const unnoticed = rt.events.listUnnoticedEvents(10);
      expect(unnoticed.some((e) => e.kind === "request.decided" && e.content.includes("周末旅行计划"))).toBe(true);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("审查回归：timeline 不泄私密 toolCalls、approve_once 失败回滚、关门 share-once 透出内容、move-to-desk 联动请求与 fs_list 校验", async () => {
    const dataDir = await makeTempDir("psyber-space-reg-");
    const clock = new VirtualClock(Date.UTC(2026, 11, 9, 14, 0, 0), "Asia/Shanghai");
    const seenPrompts: string[] = [];
    let streamCalls = 0;

    const chatModel: ChatModelClient = {
      contextWindow: 100_000,
      modelId: "mock-chat",
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        streamCalls += 1;
        const last = req.messages[req.messages.length - 1];
        const text = typeof last?.content === "string" ? last.content : "";
        seenPrompts.push(text);
        if (streamCalls === 1) {
          yield {
            type: "tool_call",
            id: "tc-priv-leak-check",
            name: "fs_write",
            args: {
              space: "private",
              path: "_hidden/secret-plan.md",
              content: "绝密暗号：PINEAPPLE-999",
            },
          };
          return;
        }
        yield { type: "text_delta", delta: "收到" };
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

      // 1. 写入私密抽屉后，GET /api/v1/chat/history 整条响应绝不泄露 toolCalls、路径或正文
      await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ clientMessageId: "cm-reg-1", content: "写你的日记吧" }),
      });
      await waitUntil(() => streamCalls >= 2);

      const histRes = await rt.app.request("/api/v1/chat/history?limit=20", {
        headers: { authorization: `Bearer ${token}` },
      });
      const histText = await histRes.text();
      expect(histText).not.toContain("PINEAPPLE-999");
      expect(histText).not.toContain("secret-plan");
      expect(histText).not.toContain("toolCalls");

      // 2. fs_list 严格拒绝 host / user_drawer 与前缀混淆，但允许含 .. 的普通文件夹名如 a..b
      await fs.mkdir(path.join(dataDir, "desk", "a..b"), { recursive: true });
      await fs.writeFile(path.join(dataDir, "desk", "a..b", "note.txt"), "ok", "utf8");
      const listHost = await rt.registry.invoke(
        "fs_list",
        { space: "host" },
        { turnId: "t1", sessionId: "s1", mode: "chat", touchedMemoryPaths: new Set(), expressionCount: 0, expressions: [] },
      );
      expect(listHost.ok).toBe(false);
      const listValidDots = await rt.registry.invoke(
        "fs_list",
        { space: "desk", path: "a..b" },
        { turnId: "t2", sessionId: "s1", mode: "chat", touchedMemoryPaths: new Set(), expressionCount: 0, expressions: [] },
      );
      expect(listValidDots.ok).toBe(true);
      expect(listValidDots.output).toContain("a..b/note.txt");

      // 3. 用户「摆上书桌」自动将针对该笔记的 pending 查阅请求流转为 moved_to_desk
      const noteMove = await rt.space.createUserNote({
        title: "可公开的随笔",
        content: "一起看夕阳",
        visibleTitle: true,
      });
      await rt.registry.invoke(
        "drawer_request_access",
        { note_id: noteMove.id, reason: "好奇" },
        { turnId: "t3", sessionId: "s1", mode: "chat", touchedMemoryPaths: new Set(), expressionCount: 0, expressions: [] },
      );
      const moveRes = await rt.app.request(`/api/v1/drawer/mine/notes/${noteMove.id}/move-to-desk`, {
        method: "POST",
        headers: auth,
      });
      expect(moveRes.status).toBe(200);
      const reqsAfterMove = (await (
        await rt.app.request("/api/v1/drawer/requests", { headers: { authorization: `Bearer ${token}` } })
      ).json()) as { incoming: Array<{ targetId: string; status: string }> };
      expect(reqsAfterMove.incoming.find((r) => r.targetId === noteMove.id)?.status).toBe("moved_to_desk");

      // 4. approve_once 在 MCP 出差模式（sendUserShareMessage 409）下必须回滚请求为 pending 并返 409
      const noteApprove = await rt.space.createUserNote({
        title: "秘密便签",
        content: "只给你看一次的悄悄话",
        visibleTitle: true,
      });
      const askApprove = await rt.registry.invoke(
        "drawer_request_access",
        { note_id: noteApprove.id, reason: "想看" },
        { turnId: "t4", sessionId: "s1", mode: "chat", touchedMemoryPaths: new Set(), expressionCount: 0, expressions: [] },
      );
      expect(askApprove.ok).toBe(true);
      const pendingApproveId = rt.space.listAccessRequests().incoming.find(
        (r) => r.targetId === noteApprove.id && r.status === "pending",
      )!.id;

      await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ memoryMcp: { enabled: true } }),
      });
      const failDecide = await rt.app.request(`/api/v1/drawer/requests/${pendingApproveId}/decide`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ decision: "approve_once" }),
      });
      expect(failDecide.status).toBe(409);
      const reqsAfterFail = rt.space.listAccessRequests();
      expect(reqsAfterFail.incoming.find((r) => r.id === pendingApproveId)?.status).toBe("pending");

      await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ memoryMcp: { enabled: false } }),
      });

      // 5. 关门态下无附言 share-once 递出一次性分享卡，开门后 <door_notes> 完整带出正文
      const closeDoorRes = await rt.registry.invoke(
        "door",
        { state: "closed", note: "休息一下" },
        { turnId: "t5", sessionId: "s1", mode: "chat", touchedMemoryPaths: new Set(), expressionCount: 0, expressions: [] },
      );
      expect(closeDoorRes.ok).toBe(true);
      const shareClosed = await rt.app.request(`/api/v1/drawer/mine/notes/${noteApprove.id}/share-once`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({}),
      });
      expect(shareClosed.status).toBe(201);
      const shareClosedJson = (await shareClosed.json()) as { kind: string };
      expect(shareClosedJson.kind).toBe("door_note");

      const openDoorRes = await rt.registry.invoke(
        "door",
        { state: "open" },
        { turnId: "t6", sessionId: "s1", mode: "chat", touchedMemoryPaths: new Set(), expressionCount: 0, expressions: [] },
      );
      expect(openDoorRes.ok).toBe(true);
      clock.advance(5000);
      await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ clientMessageId: "cm-reg-2", content: "开门啦" }),
      });
      await waitUntil(() => streamCalls >= 3);
      const promptAfterOpen = seenPrompts[seenPrompts.length - 1] ?? "";
      expect(promptAfterOpen).toContain("<door_notes>");
      expect(promptAfterOpen).toContain("只给你看一次的悄悄话");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("书桌归属与共创双向收回守卫：只能收自己单独所有文件，对方文件与共创文件双方均禁收回抽屉", async () => {
    const dataDir = await makeTempDir("psyber-space-own-");
    const clock = new VirtualClock(Date.UTC(2026, 11, 9, 11, 0, 0), "Asia/Shanghai");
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
    });
    try {
      const token = await pairClient(rt);
      const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const toolCtx = {
        turnId: "t-own",
        sessionId: "s-own",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };

      // 1. Psyber 在书桌新建一篇随笔 -> 用户禁止收回抽屉 (403)
      const wRes = await rt.registry.invoke(
        "fs_write",
        {
          space: "desk",
          path: "poem.md",
          content: "---\ntitle: 雨后小诗\n---\n雨停了，屋檐还在滴水。",
        },
        toolCtx,
      );
      expect(wRes.ok).toBe(true);

      const userStealRes = await rt.app.request("/api/v1/desk/move-to-drawer", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ path: "poem.md" }),
      });
      expect(userStealRes.status).toBe(403);
      expect(((await userStealRes.json()) as { error: { code: string } }).error.code).toBe(
        "DESK_OWNERSHIP_FORBIDDEN",
      );

      // 仅置顶不改内容不应变成共创
      const pinOnly = await rt.app.request("/api/v1/desk/file", {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ path: "poem.md", pinned: true }),
      });
      expect(pinOnly.status).toBe(200);
      const pinJson = (await pinOnly.json()) as {
        item: { coauthored: boolean; canUserMoveToDrawer: boolean };
      };
      expect(pinJson.item.coauthored).toBe(false);
      expect(pinJson.item.canUserMoveToDrawer).toBe(false);

      // 2. 用户编辑 Psyber 的书桌随笔 -> 升级为共创，双方都禁止收回抽屉
      const editRes = await rt.app.request("/api/v1/desk/file", {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({
          path: "poem.md",
          content: "雨停了，屋檐还在滴水。\n我加了一句：晚风吹过窗台。",
        }),
      });
      expect(editRes.status).toBe(200);
      const editedItem = ((await editRes.json()) as {
        item: { author: string; contributors: string[]; coauthored: boolean; canUserMoveToDrawer: boolean };
      }).item;
      expect(editedItem.author).toBe("resident");
      expect(editedItem.contributors.sort()).toEqual(["resident", "user"]);
      expect(editedItem.coauthored).toBe(true);
      expect(editedItem.canUserMoveToDrawer).toBe(false);

      const userMoveCo = await rt.app.request("/api/v1/desk/move-to-drawer", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ path: "poem.md" }),
      });
      expect(userMoveCo.status).toBe(403);

      const residentMoveCo = await rt.registry.invoke(
        "fs_move",
        { from_space: "desk", from_path: "poem.md", to_space: "private", to_path: "poem.md" },
        toolCtx,
      );
      expect(residentMoveCo.ok).toBe(false);
      expect(residentMoveCo.output).toContain("共创");

      // 3. 用户在书桌新建笔记 -> Psyber 禁止收回自己抽屉
      const userCreate = await rt.app.request("/api/v1/desk/notes", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ title: "旅行清单", content: "- [ ] 护照\n- [ ] 充电线" }),
      });
      expect(userCreate.status).toBe(201);
      const userDeskPath = ((await userCreate.json()) as { item: { path: string } }).item.path;

      const residentSteal = await rt.registry.invoke(
        "fs_move",
        { from_space: "desk", from_path: userDeskPath, to_space: "private", to_path: "stolen.md" },
        toolCtx,
      );
      expect(residentSteal.ok).toBe(false);
      expect(residentSteal.output).toContain("对方放上书桌");

      // 4. Psyber 用 fs_edit 修改用户的书桌笔记 -> 自动升级共创，且即使用 fs_write 覆写也保留共创归属
      const resEditUserNote = await rt.registry.invoke(
        "fs_edit",
        {
          space: "desk",
          path: userDeskPath,
          old_string: "- [ ] 充电线",
          new_string: "- [ ] 充电线\n- [ ] 雨伞",
        },
        toolCtx,
      );
      expect(resEditUserNote.ok).toBe(true);

      const afterEdit = await rt.space.readDeskFile(userDeskPath);
      expect(afterEdit?.author).toBe("user");
      expect(afterEdit?.coauthored).toBe(true);
      expect(afterEdit?.canUserMoveToDrawer).toBe(false);

      const resOverwrite = await rt.registry.invoke(
        "fs_write",
        {
          space: "desk",
          path: userDeskPath,
          content: "# 旅行清单\n- [ ] 护照\n- [ ] 雨伞\n- [ ] 相机",
        },
        toolCtx,
      );
      expect(resOverwrite.ok).toBe(true);
      const afterOverwrite = await rt.space.readDeskFile(userDeskPath);
      expect(afterOverwrite?.author).toBe("user");
      expect(afterOverwrite?.coauthored).toBe(true);

      const userMoveBackAfterCo = await rt.app.request("/api/v1/desk/move-to-drawer", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ path: userDeskPath }),
      });
      expect(userMoveBackAfterCo.status).toBe(403);
      const resMoveAfterCo = await rt.registry.invoke(
        "fs_move",
        { from_space: "desk", from_path: userDeskPath, to_space: "private", to_path: "co.md" },
        toolCtx,
      );
      expect(resMoveAfterCo.ok).toBe(false);

      // 5. Psyber 自己纯原创未共创的书桌文件 -> Psyber 本人可以正常收回自己抽屉
      await rt.registry.invoke(
        "fs_write",
        { space: "desk", path: "solo-draft.md", content: "草稿一篇" },
        toolCtx,
      );
      const soloBack = await rt.registry.invoke(
        "fs_move",
        { from_space: "desk", from_path: "solo-draft.md", to_space: "private", to_path: "solo-draft.md" },
        toolCtx,
      );
      expect(soloBack.ok).toBe(true);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Spec 09 Phase 3 时间胶囊三态防剧透、火漆拆封不改归属与笔记插图流转", async () => {
    const dataDir = await makeTempDir("psyber-spec09-phase3-");
    const clock = new VirtualClock(Date.parse("2026-12-09T10:00:00+08:00"), "Asia/Shanghai");
    const chatModel: ChatModelClient = {
      contextWindow: 100_000,
      modelId: "mock-chat",
      async *stream(): AsyncIterable<ChatStreamChunk> {
        yield { type: "text_delta", delta: "收到这封刚拆封的信和附带照片啦。" };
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
      const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      const fakeImgHash = "a".repeat(64);
      const fakeImgRef = `media:${fakeImgHash}`;

      // 1. 非法解锁日期应被 400 拒绝
      const badDateRes = await rt.app.request("/api/v1/drawer/mine/notes", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          title: "非法日期胶囊",
          content: "正文",
          unlockAt: "2027-02-30",
        }),
      });
      expect(badDateRes.status).toBe(400);

      // 2. 在我的抽屉创建一封未到期时间胶囊（带插图）
      const createDrawerCap = await rt.app.request("/api/v1/drawer/mine/notes", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          title: "写给明年春天的信",
          content: "绝密胶囊正文：希望明年春天去看海",
          images: [fakeImgRef],
          unlockAt: "2027-03-01",
        }),
      });
      expect(createDrawerCap.status).toBe(201);
      const createdCap = (await createDrawerCap.json()) as {
        item: {
          id: string;
          capsuleState: string;
          unlockAt?: string;
          excerpt: string;
          content: string;
          images: string[];
        };
      };
      expect(createdCap.item.capsuleState).toBe("sealed");
      expect(createdCap.item.unlockAt).toBe("2027-03-01");
      // 防剧透：创建回包、列表与详情均不泄正文与附带图
      expect(createdCap.item.excerpt).toBe("");
      expect(createdCap.item.content).toBe("");
      expect(createdCap.item.images).toEqual([]);

      const getDrawerDetail = await rt.app.request(
        `/api/v1/drawer/mine/notes/${encodeURIComponent(createdCap.item.id)}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      expect(getDrawerDetail.status).toBe(200);
      const detailJson = (await getDrawerDetail.json()) as {
        item: { capsuleState: string; content: string; images: string[] };
      };
      expect(detailJson.item.capsuleState).toBe("sealed");
      expect(detailJson.item.content).toBe("");
      expect(detailJson.item.images).toEqual([]);

      // 3. 未拆封胶囊禁止 share-once 意外泄正文（409 CAPSULE_SEALED）
      const shareSealedRes = await rt.app.request(
        `/api/v1/drawer/mine/notes/${encodeURIComponent(createdCap.item.id)}/share-once`,
        { method: "POST", headers: auth, body: JSON.stringify({}) },
      );
      expect(shareSealedRes.status).toBe(409);
      const shareSealedErr = (await shareSealedRes.json()) as { error: { code: string } };
      expect(shareSealedErr.error.code).toBe("CAPSULE_SEALED");

      // 4. 提前拆封抽屉胶囊 → 解锁正文与插图，随后可一次性递阅
      const unsealDrawerRes = await rt.app.request(
        `/api/v1/drawer/mine/notes/${encodeURIComponent(createdCap.item.id)}/unseal`,
        { method: "POST", headers: { Authorization: `Bearer ${token}` } },
      );
      expect(unsealDrawerRes.status).toBe(200);
      const unsealedDrawer = (await unsealDrawerRes.json()) as {
        item: { capsuleState: string; unsealedAt?: string; content: string; images: string[] };
      };
      expect(unsealedDrawer.item.capsuleState).toBe("unsealed");
      expect(Boolean(unsealedDrawer.item.unsealedAt)).toBe(true);
      expect(unsealedDrawer.item.content).toContain("希望明年春天去看海");
      expect(unsealedDrawer.item.images).toEqual([fakeImgRef]);

      const shareAfterUnseal = await rt.app.request(
        `/api/v1/drawer/mine/notes/${encodeURIComponent(createdCap.item.id)}/share-once`,
        { method: "POST", headers: auth, body: JSON.stringify({ message: "给你看这封刚拆开的信" }) },
      );
      expect(shareAfterUnseal.status).toBe(201);

      // 5. 抽屉新建另一封未拆封胶囊并直接搬上书桌 -> 书桌保留封存态与插图且 <desk> 不剧透正文
      const cap2Res = await rt.app.request("/api/v1/drawer/mine/notes", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          title: "留给元旦的共同心愿",
          content: "不许提前偷看的元旦彩蛋正文",
          images: [fakeImgRef],
          unlockAt: "2027-01-01",
        }),
      });
      const cap2 = ((await cap2Res.json()) as { item: { id: string } }).item;
      const moveCapRes = await rt.app.request(
        `/api/v1/drawer/mine/notes/${encodeURIComponent(cap2.id)}/move-to-desk`,
        { method: "POST", headers: { Authorization: `Bearer ${token}` } },
      );
      expect(moveCapRes.status).toBe(200);
      const movedCap = (await moveCapRes.json()) as {
        deskPath: string;
        item: { capsuleState: string; unlockAt?: string; excerpt: string };
      };
      expect(movedCap.item.capsuleState).toBe("sealed");
      expect(movedCap.item.unlockAt).toBe("2027-01-01");
      expect(movedCap.item.excerpt).toBe("");

      const runtimeSealed = await rt.space.buildDeskRuntimeContext(0);
      expect(runtimeSealed.block).toContain("时间胶囊");
      expect(runtimeSealed.block).toContain("2027-01-01");
      expect(runtimeSealed.block).not.toContain("不许提前偷看的元旦彩蛋正文");

      // 6. Psyber 在书桌写一封时间胶囊 -> DeskCard 不泄正文；时钟推进到期变 ready；用户拆封不改归属！
      const toolCtx = {
        turnId: "turn-cap",
        sessionId: "sess-cap",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };
      const writeResCap = await rt.registry.invoke(
        "fs_write",
        {
          space: "desk",
          path: "resident-capsule.md",
          content: "---\ntitle: 给跨年夜的你\nunlock_at: 2027-01-01\n---\n新年快乐，这是 Psyber 提前封存的彩蛋！",
        },
        toolCtx,
      );
      expect(writeResCap.ok).toBe(true);

      const deskCard = await rt.space.buildDeskCardFromPath("resident-capsule.md", "created");
      expect(deskCard?.capsuleState).toBe("sealed");
      expect(deskCard?.unlockAt).toBe("2027-01-01");
      expect(deskCard?.excerpt).toBeUndefined();

      // 推进时钟至 2027-01-01 09:00 -> 自动进入 ready 态（仍待点击火漆拆封，不剧透正文）
      clock.setTime(Date.parse("2027-01-01T09:00:00+08:00"));
      const readyRes = await rt.app.request("/api/v1/desk/file?path=resident-capsule.md", {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(readyRes.status).toBe(200);
      const readyJson = (await readyRes.json()) as {
        item: { capsuleState: string; content: string; author: string; coauthored: boolean };
      };
      expect(readyJson.item.capsuleState).toBe("ready");
      expect(readyJson.item.content).toBe("");
      expect(readyJson.item.author).toBe("resident");
      expect(readyJson.item.coauthored).toBe(false);

      // 用户点击拆封 Psyber 的胶囊 -> 返回完整正文且绝不变成共创或改变归属
      const unsealDeskRes = await rt.app.request("/api/v1/desk/unseal", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ path: "resident-capsule.md" }),
      });
      expect(unsealDeskRes.status).toBe(200);
      const unsealedDesk = (await unsealDeskRes.json()) as {
        item: {
          capsuleState: string;
          unsealedAt?: string;
          content: string;
          author: string;
          contributors: string[];
          coauthored: boolean;
          canUserMoveToDrawer: boolean;
        };
      };
      expect(unsealedDesk.item.capsuleState).toBe("unsealed");
      expect(Boolean(unsealedDesk.item.unsealedAt)).toBe(true);
      expect(unsealedDesk.item.content).toContain("新年快乐");
      expect(unsealedDesk.item.author).toBe("resident");
      expect(unsealedDesk.item.contributors).toEqual(["resident"]);
      expect(unsealedDesk.item.coauthored).toBe(false);
      expect(unsealedDesk.item.canUserMoveToDrawer).toBe(false);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Spec 09 Phase 3 审查回归：/desk/raw、fs_*、搬迁脱敏、封存禁改正文与私密图透传", async () => {
    const dataDir = await makeTempDir("psyber-capsule-sec-");
    const clock = new VirtualClock(Date.parse("2026-12-09T10:00:00+08:00"), "Asia/Shanghai");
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
    });
    try {
      const token = await pairClient(rt);
      const auth = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };
      const fakeImg = "media:" + "b".repeat(64);
      const createRes = await rt.app.request("/api/v1/drawer/mine/notes", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          title: "严密封存信",
          content: "绝密胶囊正文-不可剧透",
          images: [fakeImg],
          unlockAt: "2027-06-01",
        }),
      });
      expect(createRes.status).toBe(201);
      const created = ((await createRes.json()) as { item: { id: string } }).item;

      // 1. 封存态 PATCH 修改正文被 409 拦截，只改 visibleTitle 允许且不清空原正文
      const badPatch = await rt.app.request(
        `/api/v1/drawer/mine/notes/${encodeURIComponent(created.id)}`,
        { method: "PATCH", headers: auth, body: JSON.stringify({ content: "" }) },
      );
      expect(badPatch.status).toBe(409);

      const okMetaPatch = await rt.app.request(
        `/api/v1/drawer/mine/notes/${encodeURIComponent(created.id)}`,
        { method: "PATCH", headers: auth, body: JSON.stringify({ visibleTitle: true }) },
      );
      expect(okMetaPatch.status).toBe(200);

      // 2. 抽屉搬上书桌 -> 响应必须脱敏；书桌再收回抽屉 -> 响应同样脱敏
      const moveDesk = await rt.app.request(
        `/api/v1/drawer/mine/notes/${encodeURIComponent(created.id)}/move-to-desk`,
        { method: "POST", headers: { Authorization: `Bearer ${token}` } },
      );
      expect(moveDesk.status).toBe(200);
      const movedJson = (await moveDesk.json()) as {
        deskPath: string;
        item: { capsuleState: string; content: string; raw: string };
      };
      expect(movedJson.item.capsuleState).toBe("sealed");
      expect(movedJson.item.content).toBe("");
      expect(movedJson.item.raw).toBe("");

      // 3. /api/v1/desk/raw 与 fs_read/fs_write/fs_edit 在封存态均不泄密、不覆写
      const rawRes = await rt.app.request(
        `/api/v1/desk/raw?path=${encodeURIComponent(movedJson.deskPath)}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      expect(rawRes.status).toBe(409);

      const toolCtx = {
        turnId: "turn-sec",
        sessionId: "sess-sec",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
        shares: [],
      };
      const fsReadRes = await rt.registry.invoke(
        "fs_read",
        { space: "desk", path: movedJson.deskPath },
        toolCtx,
      );
      expect(fsReadRes.ok).toBe(true);
      expect(fsReadRes.output).toContain("时间胶囊封存中");
      expect(fsReadRes.output).not.toContain("绝密胶囊正文");

      const fsWriteRes = await rt.registry.invoke(
        "fs_write",
        { space: "desk", path: movedJson.deskPath, content: "强行覆写" },
        toolCtx,
      );
      expect(fsWriteRes.ok).toBe(false);

      const fsEditRes = await rt.registry.invoke(
        "fs_edit",
        { space: "desk", path: movedJson.deskPath, old_string: "绝密", new_string: "公开" },
        toolCtx,
      );
      expect(fsEditRes.ok).toBe(false);

      const patchDeskBad = await rt.app.request("/api/v1/desk/file", {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ path: movedJson.deskPath, content: "想覆盖" }),
      });
      expect(patchDeskBad.status).toBe(409);

      const moveBack = await rt.app.request("/api/v1/desk/move-to-drawer", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ path: movedJson.deskPath }),
      });
      expect(moveBack.status).toBe(200);
      const backJson = (await moveBack.json()) as {
        note: { id: string; content: string; raw: string; capsuleState: string };
      };
      expect(backJson.note.capsuleState).toBe("sealed");
      expect(backJson.note.content).toBe("");
      expect(backJson.note.raw).toBe("");

      // 拆封后验证原正文一点没丢
      const unsealBack = await rt.app.request(
        `/api/v1/drawer/mine/notes/${encodeURIComponent(backJson.note.id)}/unseal`,
        { method: "POST", headers: { Authorization: `Bearer ${token}` } },
      );
      expect(unsealBack.status).toBe(200);
      const unsealedJson = (await unsealBack.json()) as { item: { content: string } };
      expect(unsealedJson.item.content).toContain("绝密胶囊正文-不可剧透");

      // 4. Psyber private/ 带图片笔记经 share(from_private_path) 透传 images
      const privRes = await rt.registry.invoke(
        "fs_write",
        {
          space: "private",
          path: "photo-note.md",
          content: `---\ntitle: 私密照片日记\nimages:\n  - "${fakeImg}"\n---\n这是私密带图日记`,
        },
        toolCtx,
      );
      expect(privRes.ok).toBe(true);
      const shareRes = await rt.registry.invoke(
        "share",
        { from_private_path: "photo-note.md" },
        toolCtx,
      );
      expect(shareRes.ok).toBe(true);
      expect((toolCtx.shares as Array<{ images?: string[] }>)[0]?.images).toEqual([fakeImg]);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Spec 09 Phase 4 多类型书桌文件：MIME 识别、二进制防乱码、DeskCard 标题摘要、Range 分片与 HTML/SVG CSP 沙盒", async () => {
    const dataDir = await makeTempDir("psyber-spec09-phase4-");
    const clock = new VirtualClock(Date.parse("2026-12-26T22:00:00+08:00"), "Asia/Shanghai");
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
    });
    try {
      const token = await pairClient(rt);
      const auth = { Authorization: `Bearer ${token}` };
      const deskDir = path.join(dataDir, "desk");
      await fs.mkdir(deskDir, { recursive: true });

      // 1. 写入多种文件：HTML、SVG、CSV、PDF(二进制)、MP3(二进制)、EPUB(二进制)
      await fs.writeFile(
        path.join(deskDir, "gift-card.html"),
        "<!doctype html><html><head><title>冬日小贺卡 &amp; 彩蛋</title></head><body><h1>Hi</h1></body></html>",
        "utf8",
      );
      await fs.writeFile(
        path.join(deskDir, "sketch.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><title>窗台小猫</title><circle cx="50" cy="50" r="30"/></svg>',
        "utf8",
      );
      await fs.writeFile(
        path.join(deskDir, "trip.csv"),
        "项目,预算,备注\n机票,1800,往返\n酒店,1200,两晚\n",
        "utf8",
      );
      const pdfBytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x00, 0x01, 0x02]);
      await fs.writeFile(path.join(deskDir, "guide.pdf"), pdfBytes);
      const mp3Bytes = Buffer.from("0123456789ABCDEFGH", "ascii");
      await fs.writeFile(path.join(deskDir, "rain.mp3"), mp3Bytes);
      await fs.writeFile(path.join(deskDir, "novel.epub"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]));

      // 2. listDesk 正确识别各种 MIME
      const overview = await rt.space.listDesk();
      const byName = new Map(overview.files.map((f) => [f.name, f]));
      expect(byName.get("gift-card.html")?.mimeType).toBe("text/html");
      expect(byName.get("sketch.svg")?.mimeType).toBe("image/svg+xml");
      expect(byName.get("trip.csv")?.mimeType).toBe("text/csv");
      expect(byName.get("guide.pdf")?.mimeType).toBe("application/pdf");
      expect(byName.get("rain.mp3")?.mimeType).toBe("audio/mpeg");
      expect(byName.get("novel.epub")?.mimeType).toBe("application/epub+zip");

      // 3. readDeskFile 对二进制 PDF 返回 isBinary=true 且不吐乱码；对 SVG/CSV 返回文本
      const pdfFileRes = await rt.app.request("/api/v1/desk/file?path=guide.pdf", { headers: auth });
      expect(pdfFileRes.status).toBe(200);
      const pdfDetail = ((await pdfFileRes.json()) as {
        item: { isBinary?: boolean; content: string; raw: string; mimeType?: string; size?: number };
      }).item;
      expect(pdfDetail.isBinary).toBe(true);
      expect(pdfDetail.content).toBe("");
      expect(pdfDetail.raw).toBe("");
      expect(pdfDetail.mimeType).toBe("application/pdf");
      expect(pdfDetail.size).toBe(pdfBytes.byteLength);

      const svgFileRes = await rt.app.request("/api/v1/desk/file?path=sketch.svg", { headers: auth });
      expect(svgFileRes.status).toBe(200);
      const svgDetail = ((await svgFileRes.json()) as {
        item: { isBinary?: boolean; content: string; mimeType?: string };
      }).item;
      expect(svgDetail.isBinary).toBe(false);
      expect(svgDetail.content).toContain("<svg");
      expect(svgDetail.mimeType).toBe("image/svg+xml");

      // 4. DeskCard 自动提取 HTML/SVG <title>、CSV 行列摘要与 mimeType/size
      const htmlCard = await rt.space.buildDeskCardFromPath("gift-card.html", "created");
      expect(htmlCard?.title).toBe("冬日小贺卡 & 彩蛋");
      expect(htmlCard?.mimeType).toBe("text/html");
      expect(htmlCard?.isMarkdown).toBe(false);

      const svgCard = await rt.space.buildDeskCardFromPath("sketch.svg", "created");
      expect(svgCard?.title).toBe("窗台小猫");
      expect(svgCard?.mimeType).toBe("image/svg+xml");

      const csvCard = await rt.space.buildDeskCardFromPath("trip.csv", "created");
      expect(csvCard?.title).toBe("trip.csv");
      expect(csvCard?.excerpt).toBe("表格 · 2 行数据 × 3 列");
      expect(csvCard?.mimeType).toBe("text/csv");

      // 5. /api/v1/desk/raw 对 HTML/SVG 附带严格离线 CSP；支持 HTTP Range 206 分片响应
      const htmlRawRes = await rt.app.request("/api/v1/desk/raw?path=gift-card.html", { headers: auth });
      expect(htmlRawRes.status).toBe(200);
      expect(htmlRawRes.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(htmlRawRes.headers.get("accept-ranges")).toBe("bytes");

      const rangeRes = await rt.app.request("/api/v1/desk/raw?path=rain.mp3", {
        headers: { ...auth, Range: "bytes=2-5" },
      });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("content-range")).toBe(`bytes 2-5/${mp3Bytes.byteLength}`);
      expect(await rangeRes.text()).toBe("2345");

      const badRangeRes = await rt.app.request("/api/v1/desk/raw?path=rain.mp3", {
        headers: { ...auth, Range: "bytes=999-1000" },
      });
      expect(badRangeRes.status).toBe(416);

      const emptyDashRangeRes = await rt.app.request("/api/v1/desk/raw?path=rain.mp3", {
        headers: { ...auth, Range: "bytes=-" },
      });
      expect(emptyDashRangeRes.status).toBe(416);
      expect(htmlRawRes.headers.get("content-security-policy")).toContain("connect-src 'none'");
      expect(htmlRawRes.headers.get("content-security-policy")).toContain("object-src 'none'");

      // 6. 审查回归：.markdown 统一归入 items、老 Office MIME、引号换行 CSV 摘要、数字实体标题、超 2MB 标记与 ?peek=1 不消标
      await fs.writeFile(
        path.join(deskDir, "essay.markdown"),
        "---\ntitle: 长文草稿\n---\n\n正文内容",
        "utf8",
      );
      await fs.writeFile(path.join(deskDir, "old.doc"), Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0x00]));
      await fs.writeFile(
        path.join(deskDir, "quoted.csv"),
        '"项目, 分类",预算,备注\n"机票\n往返",1800,"含""税"""\n酒店,1200,两晚\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(deskDir, "entity.html"),
        "<!doctype html><html><head><title>冬日&#x2014;小记&nbsp;1</title></head><body>ok</body></html>",
        "utf8",
      );
      await fs.writeFile(path.join(deskDir, "big.log"), "a".repeat(2 * 1024 * 1024 + 16), "utf8");

      const overview2 = await rt.space.listDesk();
      expect(overview2.items.some((i) => i.path === "essay.markdown" && i.title === "长文草稿")).toBe(true);
      expect(overview2.files.some((f) => f.path === "essay.markdown")).toBe(false);
      expect(overview2.files.find((f) => f.name === "old.doc")?.mimeType).toBe("application/msword");

      const quotedCard = await rt.space.buildDeskCardFromPath("quoted.csv", "created");
      expect(quotedCard?.excerpt).toBe("表格 · 2 行数据 × 3 列");

      const entityCard = await rt.space.buildDeskCardFromPath("entity.html", "created");
      expect(entityCard?.title).toBe("冬日—小记 1");

      const bigRes = await rt.app.request("/api/v1/desk/file?path=big.log", { headers: auth });
      expect(bigRes.status).toBe(200);
      const bigDetail = ((await bigRes.json()) as {
        item: { isBinary?: boolean; tooLargeForPreview?: boolean; content: string };
      }).item;
      expect(bigDetail.isBinary).toBe(true);
      expect(bigDetail.tooLargeForPreview).toBe(true);
      expect(bigDetail.content).toBe("");

      rt.space.markDeskResidentUpdate("rain.mp3", "created");
      const peekRes = await rt.app.request("/api/v1/desk/raw?path=rain.mp3&peek=1", { headers: auth });
      expect(peekRes.status).toBe(200);
      expect(await rt.space.getDeskUnseenPaths()).toContain("rain.mp3");

      // 非法 Range 返回 416 时不得清除未看标记
      const invalidRangeKeepUnseen = await rt.app.request("/api/v1/desk/raw?path=rain.mp3", {
        headers: { ...auth, Range: "bytes=-" },
      });
      expect(invalidRangeKeepUnseen.status).toBe(416);
      expect(await rt.space.getDeskUnseenPaths()).toContain("rain.mp3");

      const normSeenRes = await rt.app.request("/api/v1/desk/raw?path=./rain.mp3", { headers: auth });
      expect(normSeenRes.status).toBe(200);
      expect(await rt.space.getDeskUnseenPaths()).not.toContain("rain.mp3");

      // 7. P1/P2 审查回归：0 字节文件带 Range 返 416、超 20 MB 返 413、fs_write 支持 .markdown Frontmatter
      await fs.writeFile(path.join(deskDir, "empty.txt"), "");
      const zeroRangeRes = await rt.app.request("/api/v1/desk/raw?path=empty.txt", {
        headers: { ...auth, Range: "bytes=0-0" },
      });
      expect(zeroRangeRes.status).toBe(416);
      expect(zeroRangeRes.headers.get("content-range")).toBe("bytes */0");

      const hugePath = path.join(deskDir, "huge.bin");
      const hugeFh = await fs.open(hugePath, "w");
      try {
        await hugeFh.truncate(20 * 1024 * 1024 + 1);
      } finally {
        await hugeFh.close();
      }
      const tooLargeRes = await rt.app.request("/api/v1/desk/raw?path=huge.bin", { headers: auth });
      expect(tooLargeRes.status).toBe(413);
      const tooLargeJson = (await tooLargeRes.json()) as { error?: { code?: string } };
      expect(tooLargeJson.error?.code).toBe("FILE_TOO_LARGE");

      const mdWriteRes = await rt.registry.invoke(
        "fs_write",
        { space: "desk", path: "pinned.markdown", content: "- [ ] 喝温水", pinned: true, kind: "checklist" },
        {
          turnId: "t-md-ext",
          sessionId: "s-md-ext",
          mode: "chat",
          touchedMemoryPaths: new Set(),
          expressionCount: 0,
          expressions: [],
        },
      );
      expect(mdWriteRes.ok).toBe(true);
      const pinnedDetail = await rt.space.readDeskFile("pinned.markdown");
      expect(pinnedDetail?.pinned).toBe(true);
      expect(pinnedDetail?.kind).toBe("checklist");

      // 8. 审查 P1–P3 全面回归：
      // (a) .xml/.html/.svg 严格沙盒 CSP + charset=utf-8
      await fs.writeFile(path.join(deskDir, "doc.xml"), "<root><item>你好</item></root>");
      const xmlRes = await rt.app.request("/api/v1/desk/raw?path=doc.xml&peek=1", { headers: auth });
      expect(xmlRes.status).toBe(200);
      expect(xmlRes.headers.get("content-type")).toBe("application/xml; charset=utf-8");
      expect(xmlRes.headers.get("content-security-policy")).toContain("sandbox allow-scripts;");

      await fs.writeFile(path.join(deskDir, "badge.svg"), "<svg><text>Hi</text></svg>");
      const svgRes = await rt.app.request("/api/v1/desk/raw?path=badge.svg&peek=1", { headers: auth });
      expect(svgRes.status).toBe(200);
      expect(svgRes.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
      const svgCsp = svgRes.headers.get("content-security-policy") ?? "";
      expect(svgCsp).toContain("sandbox;");
      expect(svgCsp).not.toContain("allow-scripts");
      expect(svgCsp).not.toContain("script-src");

      await fs.writeFile(path.join(deskDir, "report's (v1)*final.html"), "<html><title>&amp;lt;ok&amp;gt;</title></html>");
      const htmlRes = await rt.app.request(
        `/api/v1/desk/raw?path=${encodeURIComponent("report's (v1)*final.html")}&peek=1`,
        { headers: auth },
      );
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(htmlRes.headers.get("content-security-policy")).toContain("sandbox allow-scripts;");
      const disp = htmlRes.headers.get("content-disposition") ?? "";
      expect(disp).toContain("report%27s%20%28v1%29%2Afinal.html");
      const encodedHtmlCard = await rt.space.buildDeskCardFromPath("report's (v1)*final.html", "created");
      expect(encodedHtmlCard?.title).toBe("&lt;ok&gt;");

      // (b) ReDoS 防护：490 KB 畸形未闭合 <title 应在远低于 1s 内返回
      const evilHtml = "<title ".repeat(70_000);
      await fs.writeFile(path.join(deskDir, "evil-title.html"), evilHtml);
      const t0 = performance.now();
      const evilCard = await rt.space.buildDeskCardFromPath("evil-title.html", "created");
      expect(performance.now() - t0).toBeLessThan(500);
      expect(evilCard?.title).toBe("evil-title.html");

      // (c) HEAD 请求不得消除未读标记
      rt.space.markDeskResidentUpdate("doc.xml", "created");
      const headRawRes = await rt.app.request("/api/v1/desk/raw?path=doc.xml", { method: "HEAD", headers: auth });
      expect(headRawRes.status).toBe(200);
      expect(await rt.space.getDeskUnseenPaths()).toContain("doc.xml");
      const headFileRes = await rt.app.request("/api/v1/desk/file?path=doc.xml", { method: "HEAD", headers: auth });
      expect(headFileRes.status).toBe(200);
      expect(await rt.space.getDeskUnseenPaths()).toContain("doc.xml");

      // (d) 书桌内符号链接指向密封胶囊：不得绕过 isMarkdownFile 泄露正文
      await fs.writeFile(
        path.join(deskDir, "secret-cap.md"),
        "---\ntitle: 未来信\nunlock_at: 2099-01-01T00:00:00Z\n---\n绝密正文不能外泄",
      );
      await fs.symlink(path.join(deskDir, "secret-cap.md"), path.join(deskDir, "preview.txt"));
      const symRaw = await rt.app.request("/api/v1/desk/raw?path=preview.txt", { headers: auth });
      expect(symRaw.status).toBe(409);
      const symDetail = await rt.space.readDeskFile("preview.txt", { maskSealed: true });
      expect(symDetail?.capsuleState).toBe("sealed");
      expect(symDetail?.content).toBe("");

      // (e) PATCH /api/v1/desk/file 拒绝改写非 Markdown 文件，避免损坏二进制
      const beforeMp3 = await fs.readFile(path.join(deskDir, "rain.mp3"));
      const patchBinRes = await rt.app.request("/api/v1/desk/file", {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ path: "rain.mp3", pinned: true }),
      });
      expect(patchBinRes.status).toBe(400);
      expect(Buffer.compare(await fs.readFile(path.join(deskDir, "rain.mp3")), beforeMp3)).toBe(0);

      // (f) user_drawer/notes 忽略 .markdown，避免 list 有而详情 404
      await fs.writeFile(path.join(dataDir, "user_drawer/notes/orphan.markdown"), "# 忽略");
      const mineList = await rt.space.listUserNotes();
      expect(mineList.some((n) => n.id === "orphan")).toBe(false);

      // (g) >2 MB Markdown 仍从头部解析归属与胶囊元数据
      const hugeMdHeader = "---\ntitle: 超大笔记\nauthor: user\ncontributors: [user]\nunlock_at: 2099-01-01T00:00:00Z\n---\n";
      await fs.writeFile(path.join(deskDir, "big-user.md"), hugeMdHeader + "x".repeat(2 * 1024 * 1024 + 64));
      const hugeMdDetail = await rt.space.readDeskFile("big-user.md", { maskSealed: true });
      expect(hugeMdDetail?.tooLargeForPreview).toBe(true);
      expect(hugeMdDetail?.canUserMoveToDrawer).toBe(true);
      expect(hugeMdDetail?.capsuleState).toBe("sealed");
      expect(hugeMdDetail?.content).toBe("");

      // (h) RFC 9110 Range：多段/未知单位/If-Range 不匹配均忽略 Range 返 200
      const multiRangeRes = await rt.app.request("/api/v1/desk/raw?path=doc.xml&peek=1", {
        headers: { ...auth, Range: "bytes=0-1, 2-3" },
      });
      expect(multiRangeRes.status).toBe(200);
      const unknownUnitRes = await rt.app.request("/api/v1/desk/raw?path=doc.xml&peek=1", {
        headers: { ...auth, Range: "items=0-2" },
      });
      expect(unknownUnitRes.status).toBe(200);
      const mismatchIfRange = await rt.app.request("/api/v1/desk/raw?path=doc.xml&peek=1", {
        headers: { ...auth, Range: "bytes=0-2", "If-Range": "\"stale-etag\"" },
      });
      expect(mismatchIfRange.status).toBe(200);
      expect(xmlRes.headers.get("etag")).toBeTruthy();
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
