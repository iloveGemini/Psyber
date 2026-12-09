import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadOrCreateConfig, saveConfig } from "../src/core/config.ts";
import { MediaStore } from "../src/core/media.ts";
import { DirectEngine } from "../src/engine/direct.ts";
import { registerCustomizeTool } from "../src/extensions/customize.ts";
import { ToolRegistry, registerCoreTier1Tools } from "../src/tools/registry.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

const MINIMAL_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
  0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d,
  0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

let ctx: TestContext | null = null;

function buildEngineWithCustomize(
  c: TestContext,
  mockChat: MockChatModel,
  fetchImpl?: typeof fetch,
) {
  const registry = new ToolRegistry();
  registerCoreTier1Tools(registry, {
    memoryTools: c.tools,
    events: c.events,
    clock: c.clock,
    getConfig: () => c.config,
    saveConfig: (cfg) => saveConfig(c.dataDir, cfg),
  });
  const media = new MediaStore(c.db, c.dataDir);
  registerCustomizeTool(registry, {
    dataDir: c.dataDir,
    media,
    events: c.events,
    clock: c.clock,
    getConfig: () => c.config,
    saveConfig: (cfg) => saveConfig(c.dataDir, cfg),
    fetchImpl,
    skipDnsLookup: true,
  });
  return {
    registry,
    media,
    engine: new DirectEngine({
      dataDir: c.dataDir,
      promptsDir: PROMPTS_DIR,
      clock: c.clock,
      getConfig: () => c.config,
      events: c.events,
      memoryIndex: c.index,
      registry,
      chatModel: mockChat,
      db: c.db,
      media,
      retryDelaysMs: [0, 0],
    }),
  };
}

afterEach(async () => {
  if (ctx) {
    await ctx.cleanup();
    ctx = null;
  }
});

describe("set_mood (Tier 3) + door (Tier 3) + customize (Tier 3)", () => {
  test("set_mood 落盘 residentStatus、发 SSE、写 mood.updated 系统提示并支持清空与相对时间注入", async () => {
    ctx = await createTestContext();
    const mockChat = new MockChatModel();
    const { engine, registry } = buildEngineWithCustomize(ctx, mockChat);

    // Tier 1 工具清单不含低频 set_mood / door / customize（均归入 Tier 3 扩展工具池）
    const tier1Names = registry.getTier1Definitions().map((t) => t.name);
    expect(tier1Names).not.toContain("set_mood");
    expect(tier1Names).not.toContain("door");
    expect(tier1Names).not.toContain("customize");
    expect(registry.searchExtendedTools("个签 set_mood")).toContain("set_mood");

    // Turn 1: 通过 tool_call 调用 set_mood 设置个签
    mockChat.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-m1",
        name: "tool_call",
        args: { name: "set_mood", arguments: { text: "泡了杯热茶，慢慢看书" } },
      },
    ]);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "换了个舒服的个签。" }]);

    const statusUpdates: Array<{ moodText: string | null; updatedAt: number }> = [];
    const r1 = await engine.runTurn({
      mode: "chat",
      userText: "今天心情怎么样？",
      callbacks: {
        onResidentStatusUpdated: (s) => statusUpdates.push(s),
      },
    });

    expect(r1.text).toBe("换了个舒服的个签。");
    expect(ctx.config.residentStatus?.moodText).toBe("泡了杯热茶，慢慢看书");
    expect(statusUpdates).toHaveLength(1);
    expect(statusUpdates[0]?.moodText).toBe("泡了杯热茶，慢慢看书");

    // mood.updated 系统提示严格落在助手回复之后
    const hist = ctx.events.listHistory({ limit: 20 }).items;
    const asstIdx = hist.findIndex((e) => e.id === r1.message?.id);
    const moodIdx = hist.findIndex((e) => e.kind === "mood.updated");
    expect(asstIdx).toBeGreaterThanOrEqual(0);
    expect(moodIdx).toBeGreaterThan(asstIdx);
    expect(hist[moodIdx]?.content).toContain("泡了杯热茶，慢慢看书");

    // 2 小时后，用户也有 3 天前的心绪：验证 <user_status> 与 <resident_status> 均带相对更新时间
    ctx.config.userStatus = {
      moodText: "刚下班有点累",
      undisturbed: false,
      updatedAt: ctx.clock.now() - 3 * 24 * 60 * 60 * 1000,
    };
    ctx.clock.advance(2 * 60 * 60 * 1000);

    // Turn 2: 清空个签
    mockChat.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-m2",
        name: "tool_call",
        args: { name: "set_mood", arguments: { text: "" } },
      },
    ]);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "先把个签收起来啦。" }]);

    await engine.runTurn({
      mode: "chat",
      userText: "把个签清掉吧",
      callbacks: {
        onResidentStatusUpdated: (s) => statusUpdates.push(s),
      },
    });

    const reqTurn2 = mockChat.requests[2]!;
    const lastUserMsg = reqTurn2.messages[reqTurn2.messages.length - 1];
    const promptText = lastUserMsg && lastUserMsg.role === "user" && typeof lastUserMsg.content === "string"
      ? lastUserMsg.content
      : "";
    expect(promptText).toContain("<user_status>");
    expect(promptText).toContain("刚下班有点累");
    expect(promptText).toContain("更新");
    expect(promptText).toContain("<resident_status>");
    expect(promptText).toContain("泡了杯热茶，慢慢看书");

    expect(ctx.config.residentStatus?.moodText).toBeNull();
    expect(statusUpdates).toHaveLength(2);
    expect(statusUpdates[1]?.moodText).toBeNull();
  });

  test("loadOrCreateConfig 自动把旧版 door.note 迁移到 residentStatus", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-migrate-"));
    try {
      const initial = await loadOrCreateConfig(tmpDir, 1700000000000);
      const rawPath = path.join(tmpDir, "config.json");
      const raw = JSON.parse(await fs.readFile(rawPath, "utf8")) as Record<string, unknown>;
      raw.door = { state: "open", note: "旧版门牌短句", updatedAt: 1700000000000 };
      delete raw.residentStatus;
      await fs.writeFile(rawPath, JSON.stringify(raw, null, 2), "utf8");

      const migrated = await loadOrCreateConfig(tmpDir, 1700000005000);
      expect(migrated.instanceId).toBe(initial.instanceId);
      expect(migrated.residentStatus?.moodText).toBe("旧版门牌短句");
      expect(migrated.residentStatus?.updatedAt).toBe(1700000000000);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Tier 3 customize 支持公开图片链接、media:<hash> 与 desk 本地文件，并拦截非图片/内网/受保护路径", async () => {
    const fakeHost = ["cdn", "example", "org"].join(".");
    const remotePngUrl = `https://${fakeHost}/avatar.png`;
    const remoteHtmlUrl = `https://${fakeHost}/page.html`;
    const localLoopbackUrl = `http://${["127", "0", "0", "1"].join(".")}/secret.png`;

    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === remotePngUrl) {
        return new Response(MINIMAL_PNG, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      if (url === remoteHtmlUrl) {
        return new Response("<html>not an image</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    ctx = await createTestContext();
    const mockChat = new MockChatModel();
    const { engine, registry, media } = buildEngineWithCustomize(ctx, mockChat, mockFetch);

    // 1) 通过 tool_search + tool_call 下载公开 PNG 设为头像
    mockChat.queueStream(() => [
      { type: "tool_call", id: "tc-s1", name: "tool_search", args: { query: "头像 customize" } },
    ]);
    mockChat.queueStream(() => [
      {
        type: "tool_call",
        id: "tc-c1",
        name: "tool_call",
        args: { name: "customize", arguments: { avatar: remotePngUrl } },
      },
    ]);
    mockChat.queueStream(() => [{ type: "text_delta", delta: "换上新头像啦！" }]);

    const avatarEvents: Array<{ userUrl?: string; residentUrl?: string }> = [];
    const r1 = await engine.runTurn({
      mode: "chat",
      userText: "帮自己换个头像",
      callbacks: {
        onAvatarsUpdated: (a) => avatarEvents.push(a),
      },
    });
    expect(r1.text).toBe("换上新头像啦！");
    expect(ctx.config.avatars?.residentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(avatarEvents).toHaveLength(1);
    expect(avatarEvents[0]?.residentUrl).toContain("/api/v1/media/");

    const notices = ctx.events.listHistory({ limit: 20 }).items.filter((e) => e.kind === "avatar.updated");
    expect(notices).toHaveLength(1);

    // 2) 直接调用 customize 覆盖 media:<hash>、desk 本地文件以及安全拦截
    const saved = await media.save({
      bytes: MINIMAL_PNG,
      mimeType: "image/png",
      origin: "user_upload",
      nowMs: ctx.clock.now(),
    });
    const baseToolCtx = {
      turnId: "t-custom-direct",
      sessionId: engine.getActiveSessionId(),
      mode: "chat" as const,
      touchedMemoryPaths: new Set<string>(),
      expressionCount: 0,
      expressions: [],
      shares: [],
      pendingSystemNotices: [],
    };

    const byMedia = await registry.invoke(
      "tool_call",
      { name: "customize", arguments: { avatar: `media:${saved.hash}` } },
      baseToolCtx,
    );
    expect(byMedia.ok).toBe(true);
    expect(ctx.config.avatars?.residentHash).toBe(saved.hash);

    const deskDir = path.join(ctx.dataDir, "desk");
    await fs.mkdir(deskDir, { recursive: true });
    await fs.writeFile(path.join(deskDir, "me.png"), MINIMAL_PNG);
    const byDesk = await registry.invoke(
      "tool_call",
      { name: "customize", arguments: { avatar: "me.png" } },
      baseToolCtx,
    );
    expect(byDesk.ok).toBe(true);

    const byHtml = await registry.invoke(
      "tool_call",
      { name: "customize", arguments: { avatar: remoteHtmlUrl } },
      baseToolCtx,
    );
    expect(byHtml.ok).toBe(false);

    const byLocal = await registry.invoke(
      "tool_call",
      { name: "customize", arguments: { avatar: localLoopbackUrl } },
      baseToolCtx,
    );
    expect(byLocal.ok).toBe(false);

    const byProtected = await registry.invoke(
      "tool_call",
      { name: "customize", arguments: { avatar: path.join(ctx.dataDir, "config.json") } },
      baseToolCtx,
    );
    expect(byProtected.ok).toBe(false);
  });
});
