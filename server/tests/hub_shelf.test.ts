import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { hashBearerToken } from "../src/api/pairing.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { saveConfig } from "../src/core/config.ts";
import { loadCredentials } from "../src/core/credentials.ts";
import {
  encodeScreenProgress,
  isSpoilerLocked,
  normalizeMatchKey,
  parseScreenProgress,
} from "../src/extensions/hub/types.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import { registerHubTools } from "../src/extensions/hub/tools.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

// 极简合法 1x1 PNG，用于验证 TMDB 海报本地落盘 media/
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function setupRuntime(opts: {
  fetchImpl?: typeof fetch;
  digestModel?: MockChatModel;
  plotDelaySec?: number;
} = {}) {
  const dataDir = path.join(os.tmpdir(), `psyber-hub-${crypto.randomUUID()}`);
  const tz = "Asia/Shanghai";
  const clock = new VirtualClock(Date.UTC(2026, 11, 7, 15, 0, 0), tz);
  const chatModel = new MockChatModel();
  const token = "hub-test-token-123";

  const rt = await bootPsyberRuntime({
    dataDir,
    clock,
    chatModel,
    digestModel: opts.digestModel,
    fetchImpl: opts.fetchImpl,
    cinemaAllowAutoSpawn: false,
    writeLocalPairFile: false,
  });

  rt.config.auth.devices.push({
    deviceId: "dev-hub",
    deviceName: "Test Device",
    platform: "macos",
    tokenHash: hashBearerToken(token),
    createdAt: clock.now(),
    lastSeenAt: clock.now(),
  });
  rt.config.hub = {
    ...rt.config.hub!,
    enabled: true,
    plotDelaySec: opts.plotDelaySec ?? 0,
  };
  await saveConfig(dataDir, rt.config);

  const authHeaders = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };

  const cleanup = async () => {
    await rt.stop();
    await fs.rm(dataDir, { recursive: true, force: true });
  };

  return { rt, dataDir, clock, token, authHeaders, cleanup };
}

describe("架子 Phase 1a：影视共享架子、TMDB 客观建档与 cinema 自动归档（Spec 07 §7.1）", () => {
  test("进度坐标编码、片名归一化与对称防剧透规则", () => {
    expect(normalizeMatchKey("《权力的游戏》")).toBe(normalizeMatchKey("权力的游戏"));
    expect(normalizeMatchKey("Breaking Bad")).toBe("breakingbad");

    const p1 = parseScreenProgress({
      title: "三体",
      episodeTitle: "S1E03",
      progress: "23:40 / 45:00",
    });
    expect(p1.season).toBe(1);
    expect(p1.episode).toBe(3);
    expect(p1.sec).toBe(23 * 60 + 40);
    expect(p1.durationSec).toBe(45 * 60);
    expect(p1.progressValue).toBe(encodeScreenProgress(1, 3, 23 * 60 + 40));
    expect(p1.progressLabel).toBe("S1E03 23:40");
    expect(p1.episodeGroupLabel).toBe("S1E03");

    const pCn = parseScreenProgress({
      title: "漫长的季节",
      episodeTitle: "第 5 集 往事",
      progress: "10:05",
    });
    expect(pCn.episode).toBe(5);
    expect(pCn.episodeGroupLabel).toBe("第 5 集");
    expect(pCn.progressLabel).toBe("第 5 集 10:05");

    // 对称防剧透
    expect(
      isSpoilerLocked({
        viewer: { status: "doing", progressValue: encodeScreenProgress(1, 2, 0) },
        anchorOrder: encodeScreenProgress(1, 3, 0),
        spoilerGuard: true,
        isOwn: false,
      }),
    ).toBe(true);
    expect(
      isSpoilerLocked({
        viewer: { status: "done", progressValue: 0 },
        anchorOrder: encodeScreenProgress(1, 3, 0),
        spoilerGuard: true,
        isOwn: false,
      }),
    ).toBe(false);
    expect(
      isSpoilerLocked({
        viewer: { status: "doing", progressValue: 0 },
        anchorOrder: encodeScreenProgress(1, 3, 0),
        spoilerGuard: true,
        isOwn: true,
      }),
    ).toBe(false);
  });

  test("TMDB 凭证 0600 存储、v4 Bearer / v3 api_key 建档、海报落盘与手改字段锁定不覆盖", async () => {
    const seenAuthHeaders: Array<string | null> = [];
    const seenUrls: string[] = [];

    const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push(headers.get("Authorization"));

      if (url.includes("/search/multi")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 999,
                media_type: "movie",
                title: "三体外传",
                release_date: "2020-01-01",
              },
              {
                id: 12345,
                media_type: "tv",
                name: "三体",
                original_name: "Three-Body",
                first_air_date: "2023-01-15",
                overview: "纳米科学家汪淼进入神秘游戏。",
                poster_path: "/threebody.png",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/tv/12345")) {
        return new Response(
          JSON.stringify({
            id: 12345,
            name: "三体",
            original_name: "Three-Body",
            first_air_date: "2023-01-15",
            overview: "TMDB 官方简介：地球基础科学遭遇异常扰动。",
            poster_path: "/threebody.png",
            genres: [{ name: "科幻" }, { name: "悬疑" }],
            created_by: [{ name: "杨磊" }],
            number_of_seasons: 1,
            number_of_episodes: 30,
            episode_run_time: [45],
            credits: {
              cast: [{ name: "张鲁一" }, { name: "于和伟" }],
              crew: [],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/threebody.png")) {
        return new Response(TINY_PNG, { status: 200, headers: { "Content-Type": "image/png" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const { rt, dataDir, authHeaders, cleanup } = await setupRuntime({ fetchImpl: mockFetch });
    try {
      // 1. 无 Key 时建档标记 no_key，不报错也不编造
      const keyBefore = await rt.app.request("/api/v1/hub/tmdb-key", { headers: authHeaders });
      expect(keyBefore.status).toBe(200);
      expect(await keyBefore.json()).toEqual({ configured: false });

      const createRes = await rt.app.request("/api/v1/hub/items", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ title: "三体", status: "want" }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { item: { id: string } };
      await rt.hub.flushBackgroundTasks();

      const afterNoKey = rt.hub.getItemById(created.item.id)!;
      expect(afterNoKey.enrichStatus).toBe("no_key");
      expect(afterNoKey.overview).toBeNull();

      // 2. 配置 v4 Read Access Token（eyJ 开头 -> Authorization: Bearer）
      const putKeyRes = await rt.app.request("/api/v1/hub/tmdb-key", {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ key: "eyJhbGciOiJIUzI1NiJ9.mock-v4-token" }),
      });
      expect(putKeyRes.status).toBe(200);
      expect(await putKeyRes.json()).toEqual({ configured: true });

      const creds = await loadCredentials(dataDir);
      expect(creds.tmdbApiKey).toBe("eyJhbGciOiJIUzI1NiJ9.mock-v4-token");
      const stat = await fs.stat(path.join(dataDir, "credentials.json"));
      expect(stat.mode & 0o777).toBe(0o600);

      // 3. 手改 overview 使其锁定，再跑 enrich，手改字段绝不被覆盖，其余字段由 TMDB 补齐
      const patchRes = await rt.app.request(`/api/v1/hub/items/${created.item.id}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ overview: "我自己写的一句无剧透简介" }),
      });
      expect(patchRes.status).toBe(200);

      const enrichRes = await rt.app.request(`/api/v1/hub/items/${created.item.id}/enrich`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      expect(enrichRes.status).toBe(200);
      const enriched = ((await enrichRes.json()) as { item: ReturnType<typeof rt.hub.getItemById> }).item!;
      expect(enriched.enrichStatus).toBe("done");
      expect(enriched.externalRef).toBe("tmdb:tv/12345");
      expect(enriched.subtitle).toBe("Three-Body");
      expect(enriched.creator).toBe("杨磊");
      expect(enriched.year).toBe(2023);
      expect(enriched.tags).toEqual(["科幻", "悬疑"]);
      expect(enriched.meta.cast).toEqual(["张鲁一", "于和伟"]);
      expect(enriched.meta.episodes).toBe(30);
      expect(enriched.coverMediaHash).toBeTruthy();
      expect(enriched.coverUrl).toBe(`/api/v1/media/${enriched.coverMediaHash}`);
      // 锁定的 overview 保持用户手写内容！
      expect(enriched.overview).toBe("我自己写的一句无剧透简介");
      expect(enriched.lockedFields).toContain("overview");
      // 确认走了 v4 Bearer 认证而非 URL api_key
      expect(seenAuthHeaders.some((h) => h === "Bearer eyJhbGciOiJIUzI1NiJ9.mock-v4-token")).toBe(true);
      expect(seenUrls.some((u) => u.includes("api_key="))).toBe(false);

      // 4. 清除 Key 后 GET 返回 configured: false
      const clearRes = await rt.app.request("/api/v1/hub/tmdb-key", {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ key: null }),
      });
      expect(await clearRes.json()).toEqual({ configured: false });
    } finally {
      await cleanup();
    }
  });

  test("双向防剧透过滤、拆阅回执与 Tier 3 hub.* 工具隔离（resident 只能改自己）", async () => {
    const { rt, authHeaders, cleanup } = await setupRuntime();
    try {
      const created = rt.hub.createItem({ title: "漫长的季节", autoEnrich: false });
      const itemId = created.item.id;

      // User 看到第 2 集，Psyber 看到第 5 集
      rt.hub.upsertParticipant(itemId, "user", { status: "doing", episode: 2, positionSec: 600 });
      rt.hub.upsertParticipant(itemId, "resident", { status: "doing", episode: 5, positionSec: 900 });

      // 验证运行时已将 5 个 hub.* 工具注册为 Tier 3（类别「架子」，零侵入 Tier 1）
      const settingsRes = await rt.app.request("/api/v1/settings", { headers: authHeaders });
      const settingsData = (await settingsRes.json()) as {
        tools: Array<{ name: string; tier: number; category: string }>;
      };
      const hubTools = settingsData.tools.filter((t) => t.name.startsWith("hub."));
      expect(hubTools.map((t) => t.name).sort()).toEqual([
        "hub.add_note",
        "hub.get",
        "hub.list",
        "hub.open_note",
        "hub.update_progress",
      ]);
      expect(hubTools.every((t) => t.tier === 3 && t.category === "架子")).toBe(true);

      const testRegistry = new ToolRegistry();
      registerHubTools(testRegistry, rt.hub);

      // Psyber 在第 5 集写一条带防剧透批注（通过 hub.add_note 工具）
      const addNoteTool = testRegistry.get("hub.add_note")!;
      expect(addNoteTool.tier).toBe(3);
      const toolCtx = {
        turnId: "t1",
        sessionId: "s1",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };
      const addRes = await addNoteTool.execute(
        { item_id: itemId, body: "第 5 集结尾反转太狠了", episode: 5 },
        toolCtx,
      );
      expect(addRes.ok).toBe(true);

      // User 视角拉详情：Psyber 第 5 集的批注应被折叠隐藏正文
      const userDetailRes = await rt.app.request(`/api/v1/hub/items/${itemId}`, {
        headers: authHeaders,
      });
      expect(userDetailRes.status).toBe(200);
      const userDetail = (await userDetailRes.json()) as {
        notes: Array<{ id: string; actor: string; locked: boolean; body: string | null; openedByOtherAt: number | null }>;
      };
      expect(userDetail.notes.length).toBe(1);
      expect(userDetail.notes[0]!.locked).toBe(true);
      expect(userDetail.notes[0]!.body).toBeNull();

      // User 显式拆阅 -> 返回全文并写 opened_by_other_at 回执
      const openRes = await rt.app.request(
        `/api/v1/hub/items/${itemId}/notes/${userDetail.notes[0]!.id}/open`,
        { method: "POST", headers: authHeaders },
      );
      expect(openRes.status).toBe(200);
      const opened = (await openRes.json()) as {
        note: { locked: boolean; body: string; openedByOtherAt: number | null };
      };
      expect(opened.note.locked).toBe(false);
      expect(opened.note.body).toBe("第 5 集结尾反转太狠了");
      expect(typeof opened.note.openedByOtherAt).toBe("number");

      // 对称方向：User 提前跳到第 8 集并留一条批注，Psyber 仍在第 5 集 -> hub.get 隐藏正文
      await rt.app.request(`/api/v1/hub/items/${itemId}/participants/user`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ status: "doing", episode: 8 }),
      });
      const userNoteRes = await rt.app.request(`/api/v1/hub/items/${itemId}/notes`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ body: "第 8 集的凶手居然是他", episode: 8 }),
      });
      const userNote = ((await userNoteRes.json()) as { note: { id: string } }).note;

      const getTool = testRegistry.get("hub.get")!;
      const residentGet = await getTool.execute({ item_id: itemId }, toolCtx);
      expect(residentGet.ok).toBe(true);
      expect(residentGet.output).toContain("防剧透折叠中");
      expect(residentGet.output).not.toContain("第 8 集的凶手居然是他");

      // Psyber 调 hub.open_note 拆阅 User 的批注
      const openTool = testRegistry.get("hub.open_note")!;
      const residentOpen = await openTool.execute(
        { item_id: itemId, note_id: userNote.id },
        toolCtx,
      );
      expect(residentOpen.ok).toBe(true);
      expect(residentOpen.output).toContain("第 8 集的凶手居然是他");

      // hub.update_progress 只能改 resident，绝不篡改 user 的状态与感想
      const updTool = testRegistry.get("hub.update_progress")!;
      await updTool.execute(
        { item_id: itemId, status: "done", stance: "loved", impression: "秋天的悲剧收束得太稳了" },
        toolCtx,
      );
      const finalDetail = rt.hub.getItemDetail(itemId, "user");
      expect(finalDetail.participants.resident?.status).toBe("done");
      expect(finalDetail.participants.resident?.stance).toBe("loved");
      expect(finalDetail.participants.user?.status).toBe("doing");
      expect(finalDetail.participants.user?.impression).toBeNull();
    } finally {
      await cleanup();
    }
  });

  test("cinema 伴看端到端：占位标题不建档、真实剧名自动建档并推进进度、结束自动合成幂等分集剧情", async () => {
    const mockDigest = new MockChatModel();
    mockDigest.queueStream(() => [
      { type: "text_delta", delta: "主角在雨夜发现关键证物，随后与搭档对质并揭开旧案线索。" },
    ]);

    // mock cowatch 采集桥，供 cinema.start() 探测
    const mockFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/health")) {
        return new Response(
          JSON.stringify({
            ok: true,
            active_drama: "白夜追凶",
            episode_title: "S1E03",
            progress: "15:20 / 45:00",
            is_paused: false,
            has_window: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/resume") || url.includes("/pause")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const { rt, authHeaders, cleanup } = await setupRuntime({
      fetchImpl: mockFetch,
      digestModel: mockDigest,
      plotDelaySec: 0,
    });
    try {
      // 占位标题不建档
      rt.hub.syncCinemaSession({
        id: "fake-placeholder",
        slug: "cinema",
        title: "一起看视频",
        topicHint: "一起看视频",
        status: "active",
        startEventId: "e0",
        startedAt: rt.clock.now(),
        lastHeartbeatAt: rt.clock.now(),
        metadata: {},
      });
      expect(rt.hub.listItems().length).toBe(0);

      // 开启真实伴看 -> 自动建档并同步双方进度
      const started = await rt.cinema.start({});
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      const list = rt.hub.listItems();
      expect(list.length).toBe(1);
      const itemId = list[0]!.item.id;
      expect(list[0]!.item.title).toBe("白夜追凶");
      expect(list[0]!.participants.user?.status).toBe("doing");
      expect(list[0]!.participants.user?.mode).toBe("together");
      expect(list[0]!.participants.user?.progressLabel).toBe("S1E03 15:20");
      expect(list[0]!.participants.resident?.progressLabel).toBe("S1E03 15:20");

      // 在伴看区间内落盘两条带 cinemaDigest 的用户消息 + 一条 summarized cinema_relay
      const sid = rt.engine.getActiveSessionId();
      const { event: u1 } = rt.events.append({
        sessionId: sid,
        role: "user",
        kind: "chat",
        activity: "cinema",
        content: "这雨夜镜头好紧张",
      });
      rt.events.setCinemaSnapshot(u1.id, {
        title: "白夜追凶",
        episodeTitle: "S1E03",
        progress: "18:00 / 45:00",
      });
      rt.events.setCinemaDigestState(u1.id, {
        status: "done",
        digest: "雨夜现场出现一只沾泥的旧手表，关队怀疑与灭门案有关。",
      });
      rt.events.append({
        sessionId: sid,
        role: "user",
        kind: "cinema_relay",
        activity: "cinema",
        content: "周巡在审讯室与证人对质，发现案发当晚监控缺失了十分钟。",
        metadata: {
          activitySessionId: started.session.id,
          title: "白夜追凶",
          episodeTitle: "S1E03",
          progress: "32:10 / 45:00",
          summarized: true,
        },
      });

      // 结束伴看 -> 触发延迟归档合成整集剧情
      const ended = await rt.cinema.end({ reason: "user_ended" });
      expect(ended.ok).toBe(true);
      await rt.hub.flushBackgroundTasks();

      // 此时 User 停在 S1E03 15:20，剧情锚点在 S1E03 32:10 -> 默认折叠防剧透！
      const detailLockedRes = await rt.app.request(`/api/v1/hub/items/${itemId}`, {
        headers: authHeaders,
      });
      const detailLocked = (await detailLockedRes.json()) as {
        plots: Array<{ id: string; anchorLabel: string; locked: boolean; body: string | null; source: string }>;
      };
      expect(detailLocked.plots.length).toBe(1);
      expect(detailLocked.plots[0]!.anchorLabel).toBe("S1E03");
      expect(detailLocked.plots[0]!.source).toBe("cinema_digest");
      expect(detailLocked.plots[0]!.locked).toBe(true);
      expect(detailLocked.plots[0]!.body).toBeNull();

      // 单次提前展开剧情（POST .../plots/:id/reveal）
      const revealRes = await rt.app.request(
        `/api/v1/hub/items/${itemId}/plots/${detailLocked.plots[0]!.id}/reveal`,
        { method: "POST", headers: authHeaders },
      );
      expect(revealRes.status).toBe(200);
      const revealed = (await revealRes.json()) as { plot: { locked: boolean; body: string } };
      expect(revealed.plot.locked).toBe(false);
      expect(revealed.plot.body).toContain("雨夜发现关键证物");

      // 把 User 标为已看到 S1E04 后，S1E03 剧情自动解锁
      rt.hub.upsertParticipant(itemId, "user", { status: "doing", season: 1, episode: 4 });
      const unlockedDetail = rt.hub.getItemDetail(itemId, "user");
      expect(unlockedDetail.plots[0]!.locked).toBe(false);
      expect(unlockedDetail.plots[0]!.body).toContain("雨夜发现关键证物");

      // 幂等性：再次合成同一场不会产生重复分集剧情
      const dupCount = await rt.hub.synthesizeSessionPlots({
        sessionId: started.session.id,
        slug: "cinema",
        title: "白夜追凶",
        topicHint: "白夜追凶",
        sinceEventId: started.session.startEventId,
        untilEventId: started.session.startEventId,
        reason: "user_ended",
      });
      expect(dupCount).toBe(0);
      expect(rt.hub.getItemDetail(itemId, "user").plots.length).toBe(1);
    } finally {
      await cleanup();
    }
  });
});
