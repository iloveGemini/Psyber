import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { hashBearerToken } from "../src/api/pairing.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { mergeHubConfig, saveConfig } from "../src/core/config.ts";
import { loadCredentials } from "../src/core/credentials.ts";
import { createDigestPlotSynthesizer } from "../src/extensions/hub/plot_synthesizer.ts";
import { normalizeMemoryThreadPath } from "../src/extensions/hub/service.ts";
import {
  isChineseName,
  isValidTmdbProfilePath,
  pickBestTmdbCandidate,
  pickLocalizedPersonName,
} from "../src/extensions/hub/tmdb.ts";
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
import { createFakeInProcessBridge } from "./helpers/fake_cowatch_bridge.ts";

// 极简合法 1x1 PNG，用于验证 TMDB 海报本地落盘 media/
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

async function setupRuntime(opts: {
  fetchImpl?: typeof fetch;
  cinemaFetchImpl?: typeof fetch;
  digestModel?: MockChatModel;
  plotDelaySec?: number;
} = {}) {
  const dataDir = path.join(os.tmpdir(), `psyber-hub-${crypto.randomUUID()}`);
  const tz = "Asia/Shanghai";
  const clock = new VirtualClock(Date.UTC(2026, 11, 7, 15, 0, 0), tz);
  const chatModel = new MockChatModel();
  const token = "hub-test-token-123";
  // 默认阻断真实局域网/外网请求（如本机运行中的 cowatch :3847），避免测试受宿主机环境污染
  const offlineFetch: typeof fetch = (async () => {
    throw new Error("offline test fetch blocked");
  }) as unknown as typeof fetch;

  const rt = await bootPsyberRuntime({
    dataDir,
    clock,
    chatModel,
    digestModel: opts.digestModel,
    fetchImpl: opts.fetchImpl ?? offlineFetch,
    ...(opts.cinemaFetchImpl
      ? { cinemaInProcessBridge: createFakeInProcessBridge({ fetchImpl: opts.cinemaFetchImpl }) }
      : {}),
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

  return { rt, dataDir, clock, chatModel, token, authHeaders, cleanup };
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
        "hub.book_read_chapter",
        "hub.book_toc",
        "hub.get",
        "hub.invite_watch",
        "hub.list",
        "hub.open_note",
        "hub.update_progress",
        "hub.upsert",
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
      cinemaFetchImpl: mockFetch,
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

  test("审查回归：编辑批注锚点与清空进度重算防剧透、剧集90%不误标done、TMDB并发与切类清理、hub.enabled联动与脱敏校验", async () => {
    let releaseSlowAuto!: () => void;
    const slowAutoGate = new Promise<void>((resolve) => {
      releaseSlowAuto = resolve;
    });

    const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("query=trigger-error")) {
        throw new Error(`connect failed for ${url}`);
      }
      if (url.includes("/search/multi")) {
        // 模拟很慢的自动建档请求，验证会被手动换匹配中止/取代
        await new Promise<void>((resolve, reject) => {
          if (init?.signal?.aborted) return reject(new Error("aborted"));
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          void slowAutoGate.then(resolve);
        });
        return new Response(
          JSON.stringify({
            results: [{ id: 101, media_type: "tv", name: "旧剧集" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/tv/101")) {
        return new Response(
          JSON.stringify({
            id: 101,
            name: "测试剧集",
            number_of_seasons: 2,
            number_of_episodes: 24,
            episode_run_time: [45],
            genres: [{ name: "剧情" }],
            credits: { cast: [{ name: "甲" }], crew: [] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/movie/202")) {
        return new Response(
          JSON.stringify({
            id: 202,
            title: "测试电影",
            runtime: 120,
            genres: [{ name: "科幻" }],
            credits: { cast: [{ name: "乙" }], crew: [] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const { rt, authHeaders, cleanup } = await setupRuntime({ fetchImpl: mockFetch });
    try {
      await rt.hub.setTmdbApiKey("v3-secret-key-xyz");

      // 1. 编辑批注 anchorLabel 时同步重算 anchor_order（S1E01 -> S1E08 -> null）
      const item1 = rt.hub.createItem({ title: "测试剧集", autoEnrich: false }).item;
      rt.hub.upsertParticipant(item1.id, "resident", { status: "doing", season: 1, episode: 2 });
      const n1 = rt.hub.addNote(item1.id, "user", { body: "先占个位", anchorLabel: "S1E01" });
      expect(rt.hub.getItemDetail(item1.id, "resident").notes[0]!.locked).toBe(false);

      rt.hub.updateNote(item1.id, n1.id, "user", { anchorLabel: "S1E08" });
      const afterMoveForward = rt.hub.getItemDetail(item1.id, "resident").notes[0]!;
      expect(afterMoveForward.anchorOrder).toBe(encodeScreenProgress(1, 8, 0));
      expect(afterMoveForward.locked).toBe(true);
      expect(afterMoveForward.body).toBeNull();

      rt.hub.updateNote(item1.id, n1.id, "user", { anchorLabel: null });
      const afterClearAnchor = rt.hub.getItemDetail(item1.id, "resident").notes[0]!;
      expect(afterClearAnchor.anchorOrder).toBe(0);
      expect(afterClearAnchor.locked).toBe(false);

      // 2. 清空或改小个人进度文本时，progress_value 同步归零/回退并重新触发防剧透
      rt.hub.upsertParticipant(item1.id, "user", { status: "doing", season: 1, episode: 5 });
      rt.hub.addNote(item1.id, "resident", { body: "第 4 集大反转", season: 1, episode: 4 });
      expect(rt.hub.getItemDetail(item1.id, "user").notes[1]!.locked).toBe(false);

      // 清空进度标签回退为想看
      await rt.app.request(`/api/v1/hub/items/${item1.id}/participants/user`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ status: "want", progressLabel: null }),
      });
      const afterReset = rt.hub.getItemDetail(item1.id, "user");
      expect(afterReset.participants.user?.progressValue).toBe(0);
      expect(afterReset.notes[1]!.locked).toBe(true);

      // 3. 剧集伴看缺集号快照播到 95% 绝不误标整部剧为 done；明确为 movie 时 95% 才标 done
      await rt.hub.enrichItem(item1.id, { tmdbId: 101, mediaType: "tv" });
      expect(rt.hub.getItemById(item1.id)!.meta.mediaType).toBe("tv");
      expect(rt.hub.getItemById(item1.id)!.meta.seasons).toBe(2);
      rt.hub.syncCinemaSession({
        id: "sess-tv-no-ep",
        slug: "cinema",
        title: "测试剧集",
        topicHint: "测试剧集",
        status: "active",
        startEventId: "e1",
        startedAt: rt.clock.now(),
        lastHeartbeatAt: rt.clock.now(),
        metadata: { dramaName: "测试剧集", progress: "43:00 / 45:00" },
      });
      expect(rt.hub.getParticipant(item1.id, "user")?.status).toBe("doing");

      // 4. 剧集改配电影时清理旧 seasons/episodes，且电影播到 95% 自动标 done
      await rt.hub.enrichItem(item1.id, { tmdbId: 202, mediaType: "movie" });
      const switched = rt.hub.getItemById(item1.id)!;
      expect(switched.meta.mediaType).toBe("movie");
      expect(switched.meta.seasons).toBeUndefined();
      expect(switched.meta.episodes).toBeUndefined();
      expect(switched.meta.runtimeMin).toBe(120);

      rt.hub.syncCinemaSession({
        id: "sess-movie-done",
        slug: "cinema",
        title: "测试电影",
        topicHint: "测试电影",
        status: "active",
        startEventId: "e2",
        startedAt: rt.clock.now(),
        lastHeartbeatAt: rt.clock.now(),
        metadata: { dramaName: "测试电影", progress: "01:55:00 / 02:00:00" },
      });
      expect(rt.hub.getParticipant(item1.id, "user")?.status).toBe("done");

      // 5. 并发竞态：慢 autoEnrich 启动后立即手动指定电影匹配，释放慢请求后绝不倒挂覆盖
      const raceItem = rt.hub.createItem({ title: "并发片", autoEnrich: true }).item;
      const manual = await rt.hub.enrichItem(raceItem.id, { tmdbId: 202, mediaType: "movie" });
      expect(manual?.externalRef).toBe("tmdb:movie/202");
      releaseSlowAuto?.();
      await rt.hub.flushBackgroundTasks();
      expect(rt.hub.getItemById(raceItem.id)?.externalRef).toBe("tmdb:movie/202");

      // 6. tmdbId <= 0 拦截 + TMDB 搜索异常绝不泄露 v3 api_key
      const badIdRes = await rt.app.request(`/api/v1/hub/items/${item1.id}/enrich`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ tmdbId: -5, mediaType: "movie" }),
      });
      expect(badIdRes.status).toBe(400);

      const errSearchRes = await rt.app.request("/api/v1/hub/tmdb/search?q=trigger-error", {
        headers: authHeaders,
      });
      expect(errSearchRes.status).toBe(502);
      const errBody = JSON.stringify(await errSearchRes.json());
      expect(errBody).not.toContain("v3-secret-key-xyz");
      expect(errBody).toContain("[REDACTED]");

      // 7. 分集剧情兜底查询严格要求 activitySessionId，绝不串入历史其他场次无 ID 事件
      const orphanSid = rt.engine.getActiveSessionId();
      const { event: orphanEv } = rt.events.append({
        sessionId: orphanSid,
        role: "user",
        kind: "chat",
        activity: "cinema",
        content: "另一场次的聊天",
      });
      rt.events.setCinemaDigestState(orphanEv.id, {
        status: "done",
        digest: "不应混入的旧场次剧情",
      });
      rt.hub.syncCinemaSession({
        id: "sess-isolated",
        slug: "cinema",
        title: "测试电影",
        topicHint: "测试电影",
        status: "active",
        startEventId: "non-existent-start",
        startedAt: rt.clock.now(),
        lastHeartbeatAt: rt.clock.now(),
        metadata: { dramaName: "测试电影" },
      });
      const synthCount = await rt.hub.synthesizeSessionPlots({
        sessionId: "sess-isolated",
        slug: "cinema",
        title: "测试电影",
        topicHint: "测试电影",
        sinceEventId: "non-existent-start",
        untilEventId: "non-existent-end",
        reason: "user_ended",
      });
      expect(synthCount).toBe(0);

      // 8. hub.enabled = false 经 PATCH /settings 实时注销 hub.* 工具并拦截 REST 路由
      const disableRes = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ hub: { enabled: false } }),
      });
      expect(disableRes.status).toBe(200);
      const settingsOff = (await (
        await rt.app.request("/api/v1/settings", { headers: authHeaders })
      ).json()) as { tools: Array<{ name: string }>; hub: { enabled: boolean } };
      expect(settingsOff.hub.enabled).toBe(false);
      expect(settingsOff.tools.some((t) => t.name.startsWith("hub."))).toBe(false);

      const blockedRes = await rt.app.request("/api/v1/hub/items", { headers: authHeaders });
      expect(blockedRes.status).toBe(403);

      // 恢复开启 -> 工具重新注册，接口恢复可用
      await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ hub: { enabled: true } }),
      });
      const settingsOn = (await (
        await rt.app.request("/api/v1/settings", { headers: authHeaders })
      ).json()) as { tools: Array<{ name: string }> };
      expect(settingsOn.tools.filter((t) => t.name.startsWith("hub.")).length).toBe(9);
      const okAgainRes = await rt.app.request("/api/v1/hub/items", { headers: authHeaders });
      expect(okAgainRes.status).toBe(200);
    } finally {
      await cleanup();
    }
  });

  test("伴看主演表导入：profilePath 校验、复用架子 TMDB、过滤龙套、头像代理与批量导入", async () => {
    expect(isValidTmdbProfilePath("/abc_123.jpg")).toBe(true);
    expect(isValidTmdbProfilePath("/sub/nested.jpg")).toBe(false);
    expect(isValidTmdbProfilePath("/..png")).toBe(false);

    const importedPayloads: Array<Record<string, unknown>> = [];
    const seenImageUrls: string[] = [];

    const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes("/tv/95396/aggregate_credits")) {
        return new Response(
          JSON.stringify({
            cast: [
              {
                id: 101,
                name: "演员甲",
                known_for_department: "Acting",
                order: 0,
                total_episode_count: 19,
                profile_path: "/actor_a.jpg",
                roles: [{ character: "角色甲", episode_count: 19 }],
              },
              {
                id: 102,
                name: "演员乙",
                known_for_department: "Acting",
                order: 1,
                total_episode_count: 19,
                profile_path: "/actor_b.jpg",
                roles: [{ character: "角色乙 (voice)", episode_count: 19 }],
              },
              {
                id: 103,
                name: "音效师",
                known_for_department: "Sound",
                order: 2,
                total_episode_count: 19,
                profile_path: "/sound.jpg",
                roles: [{ character: "Crew", episode_count: 19 }],
              },
              {
                id: 104,
                name: "龙套演员",
                known_for_department: "Acting",
                order: 3,
                total_episode_count: 1,
                profile_path: "/extra.jpg",
                roles: [{ character: "路人 (uncredited)", episode_count: 1 }],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/t/p/")) {
        seenImageUrls.push(url);
        return new Response(TINY_PNG, { status: 200, headers: { "Content-Type": "image/png" } });
      }
      if (url.includes("/api/characters/import") && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        importedPayloads.push(parsed);
        const items = (parsed.items as Array<Record<string, unknown>>) ?? [];
        return new Response(
          JSON.stringify({
            ok: true,
            drama: "示例科幻剧",
            imported: items.length,
            created: items.length,
            updated: 0,
            skipped: 0,
            errors: [],
            characters: items.map((it) => ({
              name: it.name,
              drama: "示例科幻剧",
              aliases: it.aliases ?? "",
              visual_traits: it.visual_traits ?? "",
              current_outfit: "",
              speech_relations: "",
              has_avatar: Boolean(it.avatar_base64),
              avatar_source: it.avatar_source ?? "manual",
              verified: true,
            })),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/characters") && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            ok: true,
            drama: "示例科幻剧",
            characters: [
              {
                name: "角色甲",
                drama: "示例科幻剧",
                aliases: "小甲",
                visual_traits: "深色头发",
                current_outfit: "",
                speech_relations: "",
                has_avatar: true,
                avatar_source: "still",
                verified: true,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const { rt, authHeaders, cleanup } = await setupRuntime({
      fetchImpl: mockFetch,
      cinemaFetchImpl: mockFetch,
    });
    try {
      const noKeyRes = await rt.app.request("/api/v1/activities/cinema/cast/candidates?drama=示例科幻剧", {
        headers: authHeaders,
      });
      expect(noKeyRes.status).toBe(200);
      expect(((await noKeyRes.json()) as { keyConfigured: boolean }).keyConfigured).toBe(false);

      await rt.hub.setTmdbApiKey("test-key-001");
      const created = rt.hub.createItem({ title: "示例科幻剧", autoEnrich: false });
      rt.db
        .query("UPDATE hub_items SET meta_json = ? WHERE id = ?")
        .run(JSON.stringify({ mediaType: "tv", tmdbId: 95396 }), created.item.id);

      const candRes = await rt.app.request("/api/v1/activities/cinema/cast/candidates?drama=示例科幻剧", {
        headers: authHeaders,
      });
      expect(candRes.status).toBe(200);
      const candJson = (await candRes.json()) as {
        matchedFrom: string;
        cast: Array<{
          suggestedName: string;
          suggestedAliases: string;
          alreadyExists: boolean;
          existingAvatarSource?: string;
        }>;
      };
      expect(candJson.matchedFrom).toBe("hub");
      expect(candJson.cast.length).toBe(2);
      expect(candJson.cast[0]!.suggestedName).toBe("角色甲");
      expect(candJson.cast[0]!.alreadyExists).toBe(true);
      expect(candJson.cast[0]!.existingAvatarSource).toBe("still");
      expect(candJson.cast[1]!.suggestedName).toBe("角色乙");
      // 演员真名不混入角色别名（由 actorName 单独透出给前端展示）
      expect(candJson.cast[1]!.suggestedAliases).toBe("");

      const photoOk = await rt.app.request(
        `/api/v1/activities/cinema/cast/photo?path=${encodeURIComponent("/actor_b.jpg")}`,
        { headers: authHeaders },
      );
      expect(photoOk.status).toBe(200);
      expect(seenImageUrls.some((u) => u.includes("/t/p/w185/actor_b.jpg"))).toBe(true);
      const photoBad = await rt.app.request(
        `/api/v1/activities/cinema/cast/photo?path=${encodeURIComponent("/sub/nested.jpg")}`,
        { headers: authHeaders },
      );
      expect(photoBad.status).toBe(400);

      const impRes = await rt.app.request("/api/v1/activities/cinema/cast/import", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          drama: "示例科幻剧",
          items: [
            { name: "角色乙简称", aliases: "演员乙", profilePath: "/actor_b.jpg" },
            { name: "手填角色", avatarBase64: TINY_PNG.toString("base64"), avatarMime: "image/png" },
          ],
        }),
      });
      expect(impRes.status).toBe(200);
      const impJson = (await impRes.json()) as { ok: boolean; imported: number };
      expect(impJson.ok).toBe(true);
      expect(impJson.imported).toBe(2);
      expect(seenImageUrls.some((u) => u.includes("/t/p/w342/actor_b.jpg"))).toBe(true);
      expect(importedPayloads.length).toBe(1);
    } finally {
      await cleanup();
    }
  });

  test("伴看主演表导入回归：占位剧名搜索、头像下载降级、错误脱敏与上限拦截", async () => {
    let throwLeakOnSearch = false;
    const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes("/search/multi")) {
        if (throwLeakOnSearch) {
          throw new Error(`network fail at ${url}`);
        }
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 555,
                media_type: "tv",
                name: "另一部剧",
                original_name: "Another Show",
                first_air_date: "2024-05-01",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/tv/555/aggregate_credits")) {
        return new Response(
          JSON.stringify({
            cast: [
              {
                id: 201,
                name: "演员丙",
                known_for_department: "Acting",
                order: 0,
                total_episode_count: 10,
                profile_path: "/missing_actor.jpg",
                roles: [{ character: "主角丙", episode_count: 10 }],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/t/p/")) {
        return new Response("not found", { status: 404 });
      }
      if (url.includes("/api/characters/import") && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        const items = (parsed.items as Array<Record<string, unknown>>) ?? [];
        return new Response(
          JSON.stringify({
            ok: true,
            drama: String(parsed.drama ?? ""),
            imported: items.length,
            created: items.length,
            updated: 0,
            skipped: 0,
            errors: [],
            characters: items.map((it) => ({
              name: it.name,
              drama: String(parsed.drama ?? ""),
              aliases: it.aliases ?? "",
              visual_traits: "",
              current_outfit: "",
              speech_relations: "",
              has_avatar: Boolean(it.avatar_base64),
              avatar_source: "manual",
              verified: true,
            })),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/characters")) {
        return new Response(
          JSON.stringify({ ok: true, drama: "一起看视频", characters: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const { rt, authHeaders, cleanup } = await setupRuntime({
      fetchImpl: mockFetch,
      cinemaFetchImpl: mockFetch,
    });
    try {
      await rt.hub.setTmdbApiKey("secret-tmdb-key-xyz");

      const searchRes = await rt.app.request(
        `/api/v1/activities/cinema/cast/candidates?drama=${encodeURIComponent("一起看视频")}&q=${encodeURIComponent("另一部剧")}`,
        { headers: authHeaders },
      );
      expect(searchRes.status).toBe(200);
      const searchJson = (await searchRes.json()) as {
        drama: string;
        matchedFrom: string;
        tmdb: { title: string } | null;
      };
      expect(searchJson.matchedFrom).toBe("search");
      expect(searchJson.drama).toBe("另一部剧");
      expect(searchJson.tmdb?.title).toBe("另一部剧");

      const impFallbackRes = await rt.app.request("/api/v1/activities/cinema/cast/import", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          drama: "另一部剧",
          items: [{ name: "主角丙", aliases: "演员丙", profilePath: "/missing_actor.jpg" }],
        }),
      });
      expect(impFallbackRes.status).toBe(200);
      const impFallbackJson = (await impFallbackRes.json()) as {
        ok: boolean;
        imported: number;
        errors: Array<{ error: string }>;
      };
      expect(impFallbackJson.ok).toBe(true);
      expect(impFallbackJson.imported).toBe(1);
      expect(impFallbackJson.errors.length).toBe(1);
      expect(impFallbackJson.errors[0]!.error).toContain("头像下载失败");

      const tooManyRes = await rt.app.request("/api/v1/activities/cinema/cast/import", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          drama: "另一部剧",
          items: Array.from({ length: 31 }, (_, idx) => ({ name: `角色${idx}` })),
        }),
      });
      expect(tooManyRes.status).toBe(400);

      throwLeakOnSearch = true;
      const errRes = await rt.app.request(
        `/api/v1/activities/cinema/cast/candidates?q=${encodeURIComponent("触发异常")}`,
        { headers: authHeaders },
      );
      expect(errRes.status).toBe(502);
      const errJson = (await errRes.json()) as { error: { message: string } };
      expect(errJson.error.message).not.toContain("secret-tmdb-key-xyz");
    } finally {
      await cleanup();
    }
  });

  test("分集剧情自动重试、手动重新总结（失败保留原样/成功覆盖）与删除单条剧情", async () => {
    // 1. 验证 createDigestPlotSynthesizer 瞬时失败后自动重试成功，且外部中止时立即退出不发起下一次尝试
    let streamCalls = 0;
    const flakyModel = {
      id: "flaky-digest",
      contextWindow: 128_000,
      async *stream() {
        streamCalls += 1;
        if (streamCalls === 1) {
          yield {
            type: "error" as const,
            code: "PROVIDER_ERROR" as const,
            message: "transient_503",
            retryable: true,
          };
          return;
        }
        yield { type: "text_delta" as const, delta: "重试后成功合并的客观分集剧情梗概。" };
      },
    };
    const synthWithRetry = createDigestPlotSynthesizer(flakyModel, {
      maxAttempts: 2,
      retryDelayMs: 5,
      timeoutMs: 2000,
    });
    const retriedBody = await synthWithRetry({
      title: "测试剧",
      anchorLabel: "S1E01",
      snippets: ["第一段客观剧情。"],
    });
    expect(streamCalls).toBe(2);
    expect(retriedBody).toBe("重试后成功合并的客观分集剧情梗概。");

    let abortCalls = 0;
    const abortAc = new AbortController();
    const abortCheckModel = {
      id: "abort-digest",
      contextWindow: 128_000,
      async *stream() {
        abortCalls += 1;
        abortAc.abort(new Error("caller_aborted"));
        yield {
          type: "error" as const,
          code: "PROVIDER_ERROR" as const,
          message: "timeout",
          retryable: true,
        };
      },
    };
    const synthAbort = createDigestPlotSynthesizer(abortCheckModel, {
      maxAttempts: 2,
      retryDelayMs: 5000,
      timeoutMs: 2000,
    });
    const abortedBody = await synthAbort({
      title: "测试剧",
      anchorLabel: "S1E01",
      snippets: ["第一段客观剧情。"],
      signal: abortAc.signal,
    });
    expect(abortedBody).toBeNull();
    expect(abortCalls).toBe(1);

    // 2. 端到端：伴看结束时 digest 失败降级为 cinema_concat -> 手动重跑失败保留原样 -> 恢复后重跑覆盖为 cinema_digest -> 手动删除
    let failDigest = true;
    const switchableDigestModel = new MockChatModel();
    const origStream = switchableDigestModel.stream.bind(switchableDigestModel);
    switchableDigestModel.stream = async function* (req) {
      if (failDigest) {
        yield {
          type: "error" as const,
          code: "PROVIDER_ERROR" as const,
          message: "upstream_timeout",
          retryable: true,
        };
        return;
      }
      yield* origStream(req);
    };
    switchableDigestModel.queueStream(() => [
      {
        type: "text_delta",
        delta: "重新总结后的 S1E02 简洁客观剧情：主角追踪线索至旧码头并揭开关键伪装。",
      },
    ]);

    const { rt, authHeaders, cleanup } = await setupRuntime({
      digestModel: switchableDigestModel,
      plotDelaySec: 0,
    });
    try {
      const started = await rt.cinema.start({ title: "悬疑夜" });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      rt.cinema.recordFrame({
        positionSec: 1080,
        playbackState: "playing",
      });
      const item = rt.hub.findItemByTitle("screen", "悬疑夜");
      expect(item).not.toBeNull();
      const itemId = item!.id;

      // 推进进度确保本条剧情解锁可见
      rt.hub.upsertParticipant(itemId, "user", { status: "doing", season: 1, episode: 3 });

      const sid = rt.engine.getActiveSessionId();
      const { event: u1 } = rt.events.append({
        sessionId: sid,
        role: "user",
        kind: "chat",
        activity: "cinema",
        content: "这段节奏好快",
      });
      rt.events.setCinemaSnapshot(u1.id, {
        title: "悬疑夜",
        episodeTitle: "S1E02",
        progress: "18:00 / 45:00",
      });
      rt.events.setCinemaDigestState(u1.id, {
        status: "done",
        digest: "主角在档案馆翻出三年前的旧笔录，发现目击者证词存在时间差。",
      });
      rt.events.append({
        sessionId: sid,
        role: "user",
        kind: "cinema_relay",
        activity: "cinema",
        content: "主角循着线索赶往旧码头，与幕后接应人正面交锋并识破伪装。",
        metadata: {
          activitySessionId: started.session.id,
          title: "悬疑夜",
          episodeTitle: "S1E02",
          progress: "36:00 / 45:00",
          summarized: true,
        },
      });

      const ended = await rt.cinema.end({ reason: "user_ended" });
      expect(ended.ok).toBe(true);
      await rt.hub.flushBackgroundTasks();

      // 伴看结束时 digest 不可用 -> 降级落盘为 cinema_concat
      const afterEnd = rt.hub.getItemDetail(itemId, "user");
      expect(afterEnd.plots.length).toBe(1);
      const plotId = afterEnd.plots[0]!.id;
      expect(afterEnd.plots[0]!.source).toBe("cinema_concat");
      const originalBody = afterEnd.plots[0]!.body!;
      expect(originalBody).toContain("档案馆");

      // digest 仍报错时手动重跑：返回 502 且原实录正文完好保留
      const failedRes = await rt.app.request(
        `/api/v1/hub/items/${itemId}/plots/${plotId}/resynthesize`,
        { method: "POST", headers: authHeaders },
      );
      expect(failedRes.status).toBe(502);
      const stillConcat = rt.hub.getItemDetail(itemId, "user").plots[0]!;
      expect(stillConcat.source).toBe("cinema_concat");
      expect(stillConcat.body).toBe(originalBody);

      // digest 恢复后手动重跑：覆盖为 cinema_digest 新梗概
      failDigest = false;
      const okRes = await rt.app.request(
        `/api/v1/hub/items/${itemId}/plots/${plotId}/resynthesize`,
        { method: "POST", headers: authHeaders },
      );
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as { plot: { source: string; body: string } };
      expect(okJson.plot.source).toBe("cinema_digest");
      expect(okJson.plot.body).toContain("重新总结后的 S1E02");

      // 删除单条分集剧情：条目移除，再删返 404，但不影响原始 events 记录
      const delRes = await rt.app.request(`/api/v1/hub/items/${itemId}/plots/${plotId}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(delRes.status).toBe(200);
      expect(rt.hub.getItemDetail(itemId, "user").plots.length).toBe(0);

      const delAgain = await rt.app.request(`/api/v1/hub/items/${itemId}/plots/${plotId}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(delAgain.status).toBe(404);
    } finally {
      await cleanup();
    }

    // 3. 未配置 digest 槽位时手动重跑返回 400 DIGEST_NOT_CONFIGURED
    const noDigest = await setupRuntime({ plotDelaySec: 0 });
    try {
      const started = await noDigest.rt.cinema.start({ title: "无摘要模型剧" });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      noDigest.rt.cinema.recordFrame({
        positionSec: 600,
        playbackState: "playing",
      });
      const itemId = noDigest.rt.hub.findItemByTitle("screen", "无摘要模型剧")!.id;
      const sid = noDigest.rt.engine.getActiveSessionId();
      const { event: u2 } = noDigest.rt.events.append({
        sessionId: sid,
        role: "user",
        kind: "chat",
        activity: "cinema",
        content: "好看",
      });
      noDigest.rt.events.setCinemaSnapshot(u2.id, {
        title: "无摘要模型剧",
        episodeTitle: "S1E01",
        progress: "10:00 / 40:00",
      });
      noDigest.rt.events.setCinemaDigestState(u2.id, {
        status: "done",
        digest: "开场人物登场并交代背景。",
      });
      await noDigest.rt.cinema.end({ reason: "user_ended" });
      await noDigest.rt.hub.flushBackgroundTasks();
      const plotId = noDigest.rt.hub.getItemDetail(itemId, "user").plots[0]!.id;

      const res = await noDigest.rt.app.request(
        `/api/v1/hub/items/${itemId}/plots/${plotId}/resynthesize`,
        { method: "POST", headers: noDigest.authHeaders },
      );
      expect(res.status).toBe(400);
      const err = (await res.json()) as { error: { code: string } };
      expect(err.error.code).toBe("DIGEST_NOT_CONFIGURED");
    } finally {
      await noDigest.cleanup();
    }
  });

  test("审查回归：retryable=false 快速失败、改名后重跑正片不失配、并发 409、删卡中止与锁剧透不泄密", async () => {
    // 1. retryable=false（如 401/400）立即失败不白等重试
    let nonRetryCalls = 0;
    const nonRetryModel = {
      id: "non-retry-digest",
      contextWindow: 128_000,
      async *stream() {
        nonRetryCalls += 1;
        yield {
          type: "error" as const,
          code: "AUTH_EXPIRED" as const,
          message: "invalid_key",
          retryable: false,
        };
      },
    };
    const synthFastFail = createDigestPlotSynthesizer(nonRetryModel, {
      maxAttempts: 3,
      retryDelayMs: 5000,
      timeoutMs: 2000,
    });
    const fastFailBody = await synthFastFail({
      title: "测试电影",
      anchorLabel: "正片",
      snippets: ["开场镜头。"],
    });
    expect(fastFailBody).toBeNull();
    expect(nonRetryCalls).toBe(1);

    // 2. 改名后重跑正片、并发 409、在途删卡中止、以及 locked 剧情重跑不泄密
    let gateResolve: (() => void) | null = null;
    let blockInGate = false;
    const controlledModel = new MockChatModel();
    controlledModel.stream = async function* (req) {
      if (blockInGate) {
        await new Promise<void>((resolve) => {
          gateResolve = resolve;
          req.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        if (req.signal?.aborted) return;
      }
      yield { type: "text_delta" as const, delta: "改名后仍精准命中的正片剧情梗概。" };
    };

    const { rt, authHeaders, cleanup } = await setupRuntime({
      digestModel: controlledModel,
      plotDelaySec: 0,
    });
    try {
      const started = await rt.cinema.start({ title: "旧片名" });
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      const itemId = rt.hub.findItemByTitle("screen", "旧片名")!.id;
      const sid = rt.engine.getActiveSessionId();
      const { event: u1 } = rt.events.append({
        sessionId: sid,
        role: "user",
        kind: "chat",
        activity: "cinema",
        content: "开场好震撼",
      });
      // 快照里的 episodeTitle 与当时片名相同，故归档为「正片」
      rt.events.setCinemaSnapshot(u1.id, {
        title: "旧片名",
        episodeTitle: "旧片名",
        progress: "15:00 / 120:00",
      });
      rt.events.setCinemaDigestState(u1.id, {
        status: "done",
        digest: "主角在暴雨夜登上旧列车。",
      });
      await rt.cinema.end({ reason: "user_ended" });
      await rt.hub.flushBackgroundTasks();

      const plotId = rt.hub.getItemDetail(itemId, "user").plots[0]!.id;
      expect(rt.hub.getItemDetail(itemId, "user").plots[0]!.anchorLabel).toBe("正片");

      // 清空用户进度（令正片处于防剧透锁定状态），并将作品改名为新片名
      rt.hub.upsertParticipant(itemId, "user", { status: "want", progressValue: 0, progressLabel: null });
      rt.hub.patchItem(itemId, { title: "新片名 (2026)" });

      // 改名后重跑正片：应能回退按原会话标题匹配，且 locked=true 时绝不泄露 body
      const lockedRes = await rt.app.request(
        `/api/v1/hub/items/${itemId}/plots/${plotId}/resynthesize`,
        { method: "POST", headers: authHeaders },
      );
      expect(lockedRes.status).toBe(200);
      const lockedJson = (await lockedRes.json()) as {
        plot: { locked: boolean; body: string | null; source: string };
      };
      expect(lockedJson.plot.locked).toBe(true);
      expect(lockedJson.plot.body).toBeNull();
      expect(lockedJson.plot.source).toBe("cinema_digest");

      // 开启闸门，测试并发 409 与在途删卡中止
      blockInGate = true;
      const firstReqPromise = rt.app.request(
        `/api/v1/hub/items/${itemId}/plots/${plotId}/resynthesize`,
        { method: "POST", headers: authHeaders },
      );
      // 等待 firstReq 进入模型调用注册 resynthControllers
      for (let i = 0; i < 20 && !gateResolve; i += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(gateResolve).not.toBeNull();

      const conflictRes = await rt.app.request(
        `/api/v1/hub/items/${itemId}/plots/${plotId}/resynthesize`,
        { method: "POST", headers: authHeaders },
      );
      expect(conflictRes.status).toBe(409);
      const conflictJson = (await conflictRes.json()) as { error: { code: string } };
      expect(conflictJson.error.code).toBe("PLOT_RESYNTH_IN_PROGRESS");

      // 在途期间删除该条剧情：应立即中止重跑且保持删除状态
      const delRes = await rt.app.request(`/api/v1/hub/items/${itemId}/plots/${plotId}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(delRes.status).toBe(200);

      const firstRes = await firstReqPromise;
      expect(firstRes.status).toBe(502);
      const firstErr = (await firstRes.json()) as { error: { code: string } };
      expect(firstErr.error.code).toBe("PLOT_RESYNTH_ABORTED");
      expect(rt.hub.getItemDetail(itemId, "user").plots.length).toBe(0);
    } finally {
      await cleanup();
    }
  });

  test("护栏：忽略挂钟时间/超片长异常进度，绝不锁死 9999 或刚开播误标看过", async () => {
    // 1. parseScreenProgress 单元测试
    const wallClock = parseScreenProgress({
      title: "示例电影",
      progress: "20:15:33",
      positionSec: 72933,
    });
    expect(wallClock.sec).toBe(0);
    expect(wallClock.progressValue).toBe(0);
    expect(wallClock.progressLabel).toBe("");

    const overDur = parseScreenProgress({
      title: "示例电影",
      progress: "16:47:12 / 02:16:16",
    });
    expect(overDur.sec).toBe(0);
    expect(overDur.durationSec).toBe(8176);
    expect(overDur.progressValue).toBe(0);

    const normal = parseScreenProgress({
      title: "示例电影",
      progress: "02:14:07 / 02:16:16",
    });
    expect(normal.sec).toBe(8047);
    expect(normal.progressValue).toBe(8047);
    expect(normal.progressLabel).toBe("02:14:07");

    // 2. syncCinemaSession 集成回归
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/movie/701")) {
        return new Response(
          JSON.stringify({
            id: 701,
            title: "示例短片",
            release_date: "2020-01-01",
            runtime: 44,
            genres: [{ name: "动画" }],
            credits: { cast: [], crew: [] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const { rt, cleanup } = await setupRuntime({ fetchImpl: mockFetch });
    try {
      await rt.hub.setTmdbApiKey("v3-key");
      const item = rt.hub.createItem({ title: "示例短片", autoEnrich: false }).item;
      await rt.hub.enrichItem(item.id, { tmdbId: 701, mediaType: "movie" });
      expect(rt.hub.getItemById(item.id)!.meta.runtimeMin).toBe(44);

      // 场景 A：晚上 20:15:33 刚开播未识别到进度条，旧采集端送来挂钟时间
      rt.hub.syncCinemaSession({
        id: "sess-wallclock-1",
        slug: "cinema",
        title: "示例短片",
        topicHint: "示例短片",
        status: "active",
        startEventId: "e1",
        startedAt: rt.clock.now(),
        lastHeartbeatAt: rt.clock.now(),
        metadata: { dramaName: "示例短片", progress: "20:15:33", positionSec: 72933 },
      });
      expect(rt.hub.getParticipant(item.id, "user")?.status).toBe("doing");
      expect(rt.hub.getParticipant(item.id, "user")?.progressValue).toBe(0);
      expect(rt.hub.getParticipant(item.id, "user")?.progressLabel).toBeNull();
      expect(rt.hub.getParticipant(item.id, "resident")?.status).toBe("doing");

      // 场景 B：凌晨 02:30:00（< 6 小时但远超 44 分钟片长）的挂钟时间同样被拦截
      rt.hub.syncCinemaSession({
        id: "sess-wallclock-2",
        slug: "cinema",
        title: "示例短片",
        topicHint: "示例短片",
        status: "active",
        startEventId: "e2",
        startedAt: rt.clock.now(),
        lastHeartbeatAt: rt.clock.now(),
        metadata: { dramaName: "示例短片", progress: "02:30:00", positionSec: 9000 },
      });
      expect(rt.hub.getParticipant(item.id, "user")?.status).toBe("doing");
      expect(rt.hub.getParticipant(item.id, "user")?.progressValue).toBe(0);

      // 场景 C：随后真实播放进度到达 39:40 / 45:03（88% 未达 90%），正常推进且不被 9999 挡住
      rt.hub.syncCinemaSession({
        id: "sess-wallclock-2",
        slug: "cinema",
        title: "示例短片",
        topicHint: "示例短片",
        status: "active",
        startEventId: "e2",
        startedAt: rt.clock.now(),
        lastHeartbeatAt: rt.clock.now(),
        metadata: { dramaName: "示例短片", progress: "~00:39:40 / 45:03", positionSec: 2380 },
      });
      expect(rt.hub.getParticipant(item.id, "user")?.status).toBe("doing");
      expect(rt.hub.getParticipant(item.id, "user")?.progressValue).toBe(2380);
      expect(rt.hub.getParticipant(item.id, "user")?.progressLabel).toBe("39:40");
    } finally {
      await cleanup();
    }
  });

  test("伴看摘要链路升级：电影归正与外语年份兼容、单次直通与链式分幕 Map-Reduce、时间轴留痕、跨场次合并与老记录重跑归正", async () => {
    // 1. 电影版本后缀、本地媒体扩展名、mediaType=movie 外语原名+年份、以及 sourceAliases 均统一归正为「正片」
    for (const epTitle of [
      "测试电影(原声版)",
      "测试电影（国语版）",
      "测试电影 (4K修复版)",
      "测试电影 (4K修复版) (原声版)",
      "测试电影.mp4",
      "测试电影 (4K修复版).mp4 — ~/Downloads",
      "/tmp/movies/测试电影.mkv",
    ]) {
      const parsed = parseScreenProgress({
        title: "测试电影",
        episodeTitle: epTitle,
        progress: "42:10 / 02:00:00",
      });
      expect(parsed.episodeGroupLabel).toBe("正片");
    }
    expect(
      parseScreenProgress({
        title: "可能的爱",
        episodeTitle: "Possible Love 2026",
        progress: "01:12:00 / 02:46:30",
        mediaType: "movie",
      }).episodeGroupLabel,
    ).toBe("正片");
    expect(
      parseScreenProgress({
        title: "世界的主人",
        episodeTitle: "The World of Love 2025",
        progress: "00:55:00 / 01:58:50",
        sourceAliases: ["The World of Love"],
      }).episodeGroupLabel,
    ).toBe("正片");

    // 2a. 6000 字长片单次直通（默认 18,000 字阈值内不再硬切 Map-Reduce），保留自然段换行与轻度思考参数
    const singlePassCalls: Array<{ text: string; thinkingLevel?: string; maxTokens?: number }> = [];
    const singlePassModel = {
      id: "mock-sp-digest",
      contextWindow: 128_000,
      async *stream(req: {
        messages: Array<{ role: string; content: unknown }>;
        thinkingLevel?: string;
        maxTokens?: number;
      }) {
        const userText = String(req.messages[req.messages.length - 1]?.content ?? "");
        singlePassCalls.push({
          text: userText,
          thinkingLevel: req.thinkingLevel,
          maxTokens: req.maxTokens,
        });
        yield {
          type: "text_delta" as const,
          delta: "第一段：主角甲从开场一路追查旧案线索。\n\n第二段：在终局关键伏笔中于戏台后揭开尘封二十年的真相。",
        };
      },
    };
    const spSynth = createDigestPlotSynthesizer(singlePassModel, { maxAttempts: 1, timeoutMs: 2000 });
    const longSnippets = Array.from(
      { length: 24 },
      (_, idx) => `[${String(idx * 5).padStart(2, "0")}:00] 第${idx + 1}段剧情实录：${"主角甲在调查旧案线索并与各方周旋。".repeat(12)}`,
    );
    longSnippets.push("[01:58:00] 终局关键伏笔：主角甲在戏台后找到了尘封二十年的真相。");
    const spResult = await spSynth({
      title: "超长测试电影",
      anchorLabel: "正片",
      snippets: longSnippets,
      verifiedCharacters: ["Protagonist A（又称：主角甲、演员甲）", "Sidekick B（又称：演员乙）"],
      castNames: ["演员甲", "演员乙"],
      isMovie: true,
      runtimeMin: 166,
    });
    expect(singlePassCalls).toHaveLength(1);
    expect(singlePassCalls[0]?.thinkingLevel).toBe("low");
    expect(singlePassCalls[0]?.text).toContain("500–750 字");
    expect(singlePassCalls[0]?.text).toContain("片长：约 166 分钟");
    expect(singlePassCalls[0]?.text).toContain("终局关键伏笔");
    // 已知演员真名应从角色“又称”中剥离，保留真实剧中别名，防止剧情摘要把演员真名写成角色名
    expect(singlePassCalls[0]?.text).toContain("Protagonist A（又称：主角甲）");
    expect(singlePassCalls[0]?.text).not.toContain("演员甲");
    expect(singlePassCalls[0]?.text).not.toContain("演员乙");
    expect(spResult).toContain("\n\n");
    expect(spResult).toContain("终局关键伏笔");

    // 2b. 超出直通阈值时走两阶段「链式分幕 Map-Reduce」：第 2 幕自动带入第 1 幕已整理前情，且不丢终局尾部
    const mapReducePrompts: string[] = [];
    const mrModel = {
      id: "mock-mr-digest",
      contextWindow: 128_000,
      async *stream(req: { messages: Array<{ role: string; content: unknown }> }) {
        const userText = String(req.messages[req.messages.length - 1]?.content ?? "");
        mapReducePrompts.push(userText);
        if (userText.includes("本幕带时间轴观影记录")) {
          yield {
            type: "text_delta" as const,
            delta: `第${mapReducePrompts.length}幕摘要：${userText.includes("终局关键伏笔") ? "主角甲揭开终局关键伏笔" : "主角甲初查密室线索"}。`,
          };
          return;
        }
        yield {
          type: "text_delta" as const,
          delta: "汇总完整正片剧情：主角甲从初查密室线索一路追查到终局关键伏笔并完成收束。",
        };
      },
    };
    const mrSynth = createDigestPlotSynthesizer(mrModel, {
      maxAttempts: 1,
      timeoutMs: 2000,
      singlePassCharLimit: 2400,
      mapChunkCharLimit: 1800,
    });
    const mrResult = await mrSynth({
      title: "测试电影",
      anchorLabel: "正片",
      snippets: longSnippets,
      verifiedCharacters: ["主角甲（别称：小甲；主角）"],
      isMovie: true,
    });
    expect(mrResult).toContain("终局关键伏笔");
    // 至少触发 2 次分幕 Map + 1 次 Reduce，且第 2 幕必须携带第 1 幕前情
    expect(mapReducePrompts.length).toBeGreaterThanOrEqual(3);
    expect(mapReducePrompts[1]).toContain("此前阶段已整理前情");
    expect(mapReducePrompts[1]).toContain("主角甲初查密室线索");
    expect(mapReducePrompts.some((p) => p.includes("终局关键伏笔"))).toBe(true);
    expect(mapReducePrompts[mapReducePrompts.length - 1]).toContain("主角甲（别称：小甲；主角）");

    // 3. 端到端：时间戳自动附带 + verifiedCharacters 同步 + 失败 digest/未摘要 relay 兜底 + 跨场次同集合并 + 删剧情同步 plot_status
    const synthCalls: Array<{ snippets: string[]; verifiedCharacters: string[] }> = [];
    const e2eDigestModel = new MockChatModel();
    e2eDigestModel.stream = async function* (req) {
      const userText = String(req.messages[req.messages.length - 1]?.content ?? "");
      synthCalls.push({
        snippets: userText.split("\n"),
        verifiedCharacters: userText.includes("主角甲") ? ["主角甲"] : [],
      });
      if (userText.includes("外语老片重新总结")) {
        yield {
          type: "text_delta" as const,
          delta: "第一段：主角甲抵达海边小镇。\n\n第二段：外语老片重新总结完成全片收束。",
        };
      } else if (userText.includes("后半段反转")) {
        yield {
          type: "text_delta" as const,
          delta: "S1E05 完整合并剧情：主角甲先在前半段发现密信，随后在后半段反转中识破内鬼。",
        };
      } else {
        yield {
          type: "text_delta" as const,
          delta: "S1E05 前半段剧情：主角甲在书房发现密信。",
        };
      }
    };

    const { rt, authHeaders, cleanup } = await setupRuntime({
      digestModel: e2eDigestModel,
      plotDelaySec: 0,
    });
    try {
      // 第一场伴看：仅看 S1E05 前半段，且模拟 1 条失败 cinemaDigest（回退 weavedTimeline）+ 1 条片尾演职员表噪声
      const s1 = await rt.cinema.start({ title: "长篇剧" });
      expect(s1.ok).toBe(true);
      if (!s1.ok) return;
      rt.hub.syncCinemaSession({
        ...s1.session,
        metadata: {
          ...s1.session.metadata,
          dramaName: "长篇剧",
          episodeTitle: "S1E05",
          progress: "18:00 / 45:00",
          verifiedCharacters: ["主角甲（别称：小甲）"],
        },
      });
      const itemId = rt.hub.findItemByTitle("screen", "长篇剧")!.id;
      expect(rt.hub.getItemById(itemId)?.meta.verifiedCharacters).toEqual(["主角甲（别称：小甲）"]);
      rt.hub.upsertParticipant(itemId, "user", { status: "doing", season: 1, episode: 6 });

      const sid = rt.engine.getActiveSessionId();
      const { event: u1 } = rt.events.append({
        sessionId: sid,
        role: "user",
        kind: "chat",
        activity: "cinema",
        content: "这封信有问题",
      });
      rt.events.setCinemaSnapshot(u1.id, {
        title: "长篇剧",
        episodeTitle: "S1E05",
        progress: "15:00 / 45:00",
        weavedTimeline: ["[14:55] 「书房抽屉里藏着一封密信」"],
      });
      // 不写 cinemaDigest（模拟摘要模型该轮失败），应自动回退提取 weavedTimeline
      const { event: uNoise } = rt.events.append({
        sessionId: sid,
        role: "user",
        kind: "chat",
        activity: "cinema",
        content: "片尾了",
      });
      rt.events.setCinemaSnapshot(uNoise.id, {
        title: "长篇剧",
        episodeTitle: "S1E05",
        progress: "44:30 / 45:00",
      });
      rt.events.setCinemaDigestState(uNoise.id, {
        status: "done",
        digest: "画面滚动播放片尾字幕、出品人、监制与总制片人名单，随后进入下集预告。",
      });

      await rt.cinema.end({ reason: "user_ended" });
      await rt.hub.flushBackgroundTasks();

      const afterS1 = rt.hub.getItemDetail(itemId, "user");
      expect(afterS1.plots.length).toBe(1);
      expect(afterS1.plots[0]!.anchorLabel).toBe("S1E05");
      expect(afterS1.plots[0]!.body).toContain("前半段剧情");
      // 确认片尾字幕噪声未喂给合成器，且回退提取的密信台词带时间戳进入合成器
      expect(synthCalls[0]?.snippets.some((l) => l.includes("密信"))).toBe(true);
      expect(synthCalls[0]?.snippets.some((l) => l.includes("出品人"))).toBe(false);
      expect(synthCalls[0]?.verifiedCharacters).toEqual(["主角甲"]);

      // 4. 电影历史伪分集标签（如外语原名+年份 "Foreign Movie 2025"）手动重跑重新总结时，应自动命中历史片段并归正为「正片」
      const createdMovie = rt.hub.createItem({
        kind: "screen",
        title: "海边旧梦",
        createdBy: "user",
        autoEnrich: false,
      });
      const movieId = createdMovie.item.id;
      rt.db
        .query("UPDATE hub_items SET meta_json = ? WHERE id = ?")
        .run(JSON.stringify({ mediaType: "movie", runtimeMin: 140, sourceAliases: ["Foreign Movie"] }), movieId);
      const ms = await rt.cinema.start({ title: "海边旧梦" });
      expect(ms.ok).toBe(true);
      if (!ms.ok) return;
      rt.hub.syncCinemaSession({
        ...ms.session,
        metadata: {
          ...ms.session.metadata,
          dramaName: "海边旧梦",
          episodeTitle: "Foreign Movie 2025",
          progress: "01:10:00 / 02:20:00",
        },
      });
      const { event: mEv } = rt.events.append({
        sessionId: sid,
        role: "user",
        kind: "chat",
        activity: "cinema",
        content: "看到海边了",
      });
      rt.events.setCinemaSnapshot(mEv.id, {
        sessionId: ms.session.id,
        title: "海边旧梦",
        episodeTitle: "Foreign Movie 2025",
        progress: "01:10:00 / 02:20:00",
      });
      rt.events.setCinemaDigestState(mEv.id, {
        status: "done",
        digest: "外语老片重新总结：主角甲抵达海边小镇与旧友重逢。",
      });
      await rt.cinema.end({ reason: "user_ended" });
      await rt.hub.flushBackgroundTasks();

      // 模拟历史库中已存在一条 anchor_label 为外语原名+年份的旧剧情条目
      const moviePlots = rt.hub.getItemDetail(movieId, "user").plots;
      expect(moviePlots.length).toBe(1);
      expect(moviePlots[0]!.anchorLabel).toBe("正片");
      rt.db
        .query("UPDATE hub_plot_entries SET anchor_label = 'Foreign Movie 2025' WHERE id = ?")
        .run(moviePlots[0]!.id);
      const resynthMovie = await rt.hub.resynthesizePlot(movieId, moviePlots[0]!.id);
      expect(resynthMovie.anchorLabel).toBe("正片");
      expect(resynthMovie.body).toContain("\n\n");
      expect(resynthMovie.body).toContain("外语老片重新总结");
      // 喂给合成器的片段应自动带播放进度时间锚点 [01:10:00]
      expect(synthCalls[synthCalls.length - 1]?.snippets.some((l) => l.includes("[01:10:00]"))).toBe(true);

      // 第二场伴看：同一集 S1E05 后半段，模拟一条未摘要（summarized: false）的 cinema_relay 兜底收录
      const s2 = await rt.cinema.start({ title: "长篇剧" });
      expect(s2.ok).toBe(true);
      if (!s2.ok) return;
      rt.hub.syncCinemaSession({
        ...s2.session,
        metadata: {
          ...s2.session.metadata,
          dramaName: "长篇剧",
          episodeTitle: "S1E05",
          progress: "38:00 / 45:00",
        },
      });
      rt.events.append({
        sessionId: sid,
        role: "user",
        kind: "cinema_relay",
        activity: "cinema",
        content: "[37:50] 「后半段反转：内鬼居然是副队长！」",
        metadata: {
          activitySessionId: s2.session.id,
          title: "长篇剧",
          episodeTitle: "S1E05",
          progress: "38:00 / 45:00",
          summarized: false,
        },
      });
      await rt.cinema.end({ reason: "user_ended" });
      await rt.hub.flushBackgroundTasks();

      // 跨场次同集应合并为 1 条完整剧情，而非产生 2 条重复 S1E05
      const afterS2 = rt.hub.getItemDetail(itemId, "user");
      expect(afterS2.plots.length).toBe(1);
      expect(afterS2.plots[0]!.anchorLabel).toBe("S1E05");
      expect(afterS2.plots[0]!.body).toContain("完整合并剧情");
      // 第二次合成输入同时包含第一场与第二场的片段
      const lastCall = synthCalls[synthCalls.length - 1];
      expect(lastCall?.snippets.some((l) => l.includes("密信"))).toBe(true);
      expect(lastCall?.snippets.some((l) => l.includes("后半段反转"))).toBe(true);

      // 删除该条剧情后，对应 hub_activity_links.plot_status 应同步回落为 'empty'
      const plotId = afterS2.plots[0]!.id;
      const delRes = await rt.app.request(`/api/v1/hub/items/${itemId}/plots/${plotId}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(delRes.status).toBe(200);
      const linkRows = rt.db
        .query("SELECT activity_session_id, plot_status FROM hub_activity_links WHERE item_id = ?")
        .all(itemId) as Array<{ activity_session_id: string; plot_status: string }>;
      expect(linkRows).toHaveLength(2);
      expect(linkRows.every((r) => r.plot_status === "empty")).toBe(true);

      // 角色表权威覆盖同步：伴看删除误认角色 / 纯 characters 含 visualTraits 时同步落盘，不再残留脏角色
      rt.hub.syncCinemaSession({
        ...s2.session,
        metadata: {
          ...s2.session.metadata,
          dramaName: "长篇剧",
          characters: [
            { name: "搭档乙", aliases: "老乙", visualTraits: "左眉有疤", verified: true },
            { name: "路人甲", verified: false },
          ],
        },
      });
      expect(rt.hub.getItemById(itemId)?.meta.verifiedCharacters).toEqual([
        "搭档乙（又称：老乙） - 左眉有疤",
      ]);

      // 伴看清空角色列表时，同步清除架子上的 verifiedCharacters
      rt.hub.syncCinemaSession({
        ...s2.session,
        metadata: {
          ...s2.session.metadata,
          dramaName: "长篇剧",
          verifiedCharacters: [],
          characters: [],
        },
      });
      expect(rt.hub.getItemById(itemId)?.meta.verifiedCharacters).toBeUndefined();

      // 若场次已标记 done 且同分集剧情已存在，再次误重扫旧场次不再白跑合成模型
      const s2SynthRes = await rt.hub.synthesizeSessionPlots({
        sessionId: s2.session.id,
        slug: "cinema",
        title: "长篇剧",
        topicHint: "长篇剧",
        sinceEventId: s2.session.startEventId,
        untilEventId: "",
        reason: "user_ended",
      });
      expect(s2SynthRes).toBeGreaterThanOrEqual(1);
      rt.db
        .query("UPDATE hub_activity_links SET plot_status = 'done' WHERE activity_session_id = ?")
        .run(s1.session.id);
      const callsBeforeRescan = synthCalls.length;
      const s1RescanRes = await rt.hub.synthesizeSessionPlots({
        sessionId: s1.session.id,
        slug: "cinema",
        title: "长篇剧",
        topicHint: "长篇剧",
        sinceEventId: s1.session.startEventId,
        untilEventId: "",
        reason: "user_ended",
      });
      expect(s1RescanRes).toBe(0);
      expect(synthCalls.length).toBe(callsBeforeRescan);
    } finally {
      await cleanup();
    }
  });

  test("memory_thread_path 规范化、校验、工具读写与存活提示", async () => {
    // 1. 纯路径规范化与非法拒绝
    expect(normalizeMemoryThreadPath(null)).toBeNull();
    expect(normalizeMemoryThreadPath(undefined)).toBeNull();
    expect(normalizeMemoryThreadPath("   ")).toBeNull();
    expect(normalizeMemoryThreadPath("threads/dune.md")).toBe("threads/dune.md");
    expect(normalizeMemoryThreadPath("memory/threads/dune.md")).toBe("threads/dune.md");
    expect(normalizeMemoryThreadPath("./threads\\sci-fi//dune.md")).toBe("threads/sci-fi/dune.md");

    for (const bad of [
      "../threads/a.md",
      "threads/../secret.md",
      "/threads/a.md",
      "episodes/2026-12.md",
      "threads/a.txt",
      "threads/.md",
      "threads/bad\x00.md",
    ]) {
      expect(() => normalizeMemoryThreadPath(bad)).toThrow();
    }

    const { rt, dataDir, cleanup } = await setupRuntime();
    try {
      // v16 部分索引已建立
      const idxRow = rt.db
        .query("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_hub_items_memory_thread'")
        .get() as { name: string } | null;
      expect(idxRow?.name).toBe("idx_hub_items_memory_thread");

      const toolCtx = {
        turnId: "t-link-1",
        sessionId: "s-link-1",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };

      // 2. hub.upsert 创建时直接绑定（此时文件尚不存在 -> 应带不存在提示）
      const upsertRes = await rt.registry.invoke(
        "hub.upsert",
        {
          kind: "screen",
          title: "沙丘",
          media_type: "movie",
          status: "doing",
          memory_thread_path: "memory/threads/dune-notes.md",
        },
        toolCtx,
      );
      expect(upsertRes.ok).toBe(true);
      expect(upsertRes.output).toContain("threads/dune-notes.md");
      expect(upsertRes.output).toContain("文件当前不存在");

      const item = rt.hub.findItemByTitle("screen", "沙丘")!;
      expect(item.memoryThreadPath).toBe("threads/dune-notes.md");

      // hub.get 在文件不存在时给出存活提示
      const getMissing = await rt.registry.invoke("hub.get", { item_id: item.id }, toolCtx);
      expect(getMissing.ok).toBe(true);
      expect(getMissing.output).toContain("关联笔记：threads/dune-notes.md（文件当前不存在，可能已移动或归档）（如需回看可调 read）");

      // 创建真实笔记文件后，存活提示消失
      await fs.mkdir(path.join(dataDir, "memory", "threads"), { recursive: true });
      await fs.writeFile(
        path.join(dataDir, "memory", "threads", "dune-notes.md"),
        "# 沙丘追剧笔记\n\n保罗与厄拉科斯的世界观记录。\n",
        "utf8",
      );
      const getAlive = await rt.registry.invoke("hub.get", { item_id: item.id }, toolCtx);
      expect(getAlive.ok).toBe(true);
      expect(getAlive.output).toContain("关联笔记：threads/dune-notes.md（如需回看可调 read）");
      expect(getAlive.output).not.toContain("文件当前不存在");

      // 3. hub.update_progress 仅传 memory_thread_path 解绑，再重新绑定
      const unbindRes = await rt.registry.invoke(
        "hub.update_progress",
        { item_id: item.id, memory_thread_path: "" },
        toolCtx,
      );
      expect(unbindRes.ok).toBe(true);
      expect(unbindRes.output).toContain("已解除关联笔记");
      expect(rt.hub.getItemById(item.id)?.memoryThreadPath).toBeNull();

      const rebindRes = await rt.registry.invoke(
        "hub.update_progress",
        { item_id: item.id, status: "done", memory_thread_path: "threads/dune-notes.md" },
        toolCtx,
      );
      expect(rebindRes.ok).toBe(true);
      expect(rebindRes.output).toContain("关联笔记：threads/dune-notes.md");
      expect(rt.hub.getItemById(item.id)?.memoryThreadPath).toBe("threads/dune-notes.md");

      // 4. hub.upsert 命中已有作品时更新关联与非法路径报错
      const badRes = await rt.registry.invoke(
        "hub.update_progress",
        { item_id: item.id, memory_thread_path: "episodes/nope.md" },
        toolCtx,
      );
      expect(badRes.ok).toBe(false);
      expect(badRes.output).toContain("threads/");

      const existingUnbind = await rt.registry.invoke(
        "hub.upsert",
        { kind: "screen", title: "沙丘", memory_thread_path: "" },
        toolCtx,
      );
      expect(existingUnbind.ok).toBe(true);
      expect(existingUnbind.output).toContain("已解除关联笔记");
      expect(rt.hub.getItemById(item.id)?.memoryThreadPath).toBeNull();
    } finally {
      await cleanup();
    }
  });

  test("召回命中 threads 笔记时反查架子作品（含 N:1、上限 5 条与 DirectEngine 注入）", async () => {
    const { rt, dataDir, chatModel, cleanup } = await setupRuntime();
    try {
      await fs.mkdir(path.join(dataDir, "memory", "threads"), { recursive: true });
      await fs.writeFile(
        path.join(dataDir, "memory", "threads", "sf-reading-list.md"),
        "---\ntitle: 科幻长线追更总单\n---\n\n沙丘与海伯利安的对照阅读线索。\n",
        "utf8",
      );
      await rt.memoryIndex.reindexAll();

      // N:1：两部作品共用同一篇 threads 笔记
      const b1 = rt.hub.createItem({
        kind: "book",
        title: "海伯利安",
        createdBy: "resident",
        status: "doing",
        memoryThreadPath: "threads/sf-reading-list.md",
      });
      const s1 = rt.hub.createItem({
        kind: "screen",
        title: "沙丘2",
        createdBy: "user",
        status: "want",
        memoryThreadPath: "threads/sf-reading-list.md",
      });

      // findItemsByMemoryThreadPaths 忽略非 threads/ 路径并返回两条
      const found = rt.hub.findItemsByMemoryThreadPaths([
        "episodes/2026-12-07.md",
        "facts/self.md",
        "memory/threads/sf-reading-list.md",
      ]);
      expect(found.length).toBe(2);
      expect(found.map((f) => f.item.id).sort()).toEqual([b1.item.id, s1.item.id].sort());

      // 非 threads/ 路径时返回 null
      expect(rt.hub.buildRecallLinksContext(["episodes/2026-12-07.md"])).toBeNull();

      const block = rt.hub.buildRecallLinksContext(["threads/sf-reading-list.md"]);
      expect(block).not.toBeNull();
      expect(block!).toContain("<hub_links");
      expect(block!).toContain(b1.item.id);
      expect(block!).toContain("《海伯利安》");
      expect(block!).toContain(s1.item.id);
      expect(block!).toContain("《沙丘2》");

      // DirectEngine 真实一轮对话触发 recall 命中 threads/sf-reading-list.md，prompt 中应带 <hub_links>
      chatModel.queueStream(() => [
        { type: "text_delta", delta: "咱们可以接着聊海伯利安。" },
      ]);
      await rt.engine.runTurn({
        mode: "chat",
        userText: "最近那个科幻长线追更总单里海伯利安聊到哪了？",
      });
      const lastReq = chatModel.requests[chatModel.requests.length - 1];
      const userMsgText = (lastReq?.messages ?? [])
        .filter((m) => m.role === "user")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
        .join("\n");
      expect(userMsgText).toContain("<recalled_memories");
      expect(userMsgText).toContain("<hub_links");
      expect(userMsgText).toContain("《海伯利安》");
      expect(userMsgText).toContain("《沙丘2》");

      // 上限 5 条验证：再挂 5 部作品到同一篇笔记，总计 7 部，输出只保留 5 条
      for (let i = 0; i < 5; i++) {
        rt.hub.createItem({
          kind: "book",
          title: `科幻番外${i + 1}`,
          createdBy: "resident",
          status: "want",
          memoryThreadPath: "threads/sf-reading-list.md",
        });
      }
      const capped = rt.hub.buildRecallLinksContext(["threads/sf-reading-list.md"])!;
      const itemLines = capped.split("\n").filter((l) => l.startsWith("- "));
      expect(itemLines.length).toBe(5);
    } finally {
      await cleanup();
    }
  });

  test("hub.upsert 命中已有音乐作品时支持绑定、解绑及校验 memory_thread_path", async () => {
    const { rt, cleanup } = await setupRuntime();
    try {
      const toolCtx = {
        turnId: "t-music-link",
        sessionId: "s-music-link",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };

      const created = rt.hub.createItem({
        kind: "music",
        title: "夜曲",
        musicType: "track",
        neteaseId: "186016",
        createdBy: "user",
        status: "done",
        autoEnrich: false,
      });
      expect(created.item.memoryThreadPath).toBeNull();

      // 1. 通过 hub.upsert 复用已有网易云单曲并绑定关联笔记
      const bindRes = await rt.registry.invoke(
        "hub.upsert",
        {
          kind: "music",
          title: "夜曲",
          music_type: "track",
          netease_id: "186016",
          memory_thread_path: "memory/threads/jay-songs.md",
        },
        toolCtx,
      );
      expect(bindRes.ok).toBe(true);
      expect(rt.hub.getItemById(created.item.id)?.memoryThreadPath).toBe("threads/jay-songs.md");

      // 2. 传空串解绑
      const unbindRes = await rt.registry.invoke(
        "hub.upsert",
        {
          kind: "music",
          title: "夜曲",
          music_type: "track",
          netease_id: "186016",
          memory_thread_path: "",
        },
        toolCtx,
      );
      expect(unbindRes.ok).toBe(true);
      expect(rt.hub.getItemById(created.item.id)?.memoryThreadPath).toBeNull();

      // 3. 传非法路径报错
      const badRes = await rt.registry.invoke(
        "hub.upsert",
        {
          kind: "music",
          title: "夜曲",
          music_type: "track",
          netease_id: "186016",
          memory_thread_path: "episodes/invalid.md",
        },
        toolCtx,
      );
      expect(badRes.ok).toBe(false);
      expect(badRes.output).toContain("threads/");
    } finally {
      await cleanup();
    }
  });

  test("批注评论双向通知闭环：user 评论进 hub.note.added 且不污染历史；resident 评论先落未看标记再发含 noteEvent 的 hub.updated（双向严守防剧透）", async () => {
    const { rt, clock, cleanup } = await setupRuntime();
    try {
      const created = rt.hub.createItem({
        kind: "book",
        title: "测试双人共读书",
        createdBy: "user",
        status: "doing",
        autoEnrich: false,
      });
      const itemId = created.item.id;
      // 双方进度均在第 1 章第 5 段
      rt.hub.upsertParticipant(itemId, "user", { status: "doing", chapter: 1, para: 5 });
      rt.hub.upsertParticipant(itemId, "resident", { status: "doing", chapter: 1, para: 5 });

      // 捕获 SSE 帧并验证收到 hub.updated 时未看标记已落盘（无竞态）
      const hubFrames: Array<{ payload: Record<string, unknown>; unseenAtEmit: number }> = [];
      const origEmit = rt.sse.emit.bind(rt.sse);
      rt.sse.emit = ((event: string, data: Record<string, unknown>) => {
        if (event === "hub.updated") {
          hubFrames.push({
            payload: data,
            unseenAtEmit: rt.hub.getUnseenSummary().bookUnseen,
          });
        }
        return origEmit(event as never, data as never);
      }) as typeof rt.sse.emit;

      // 1. resident 留一条第 1 章批注（对用户可见）
      const toolCtx = {
        sessionId: "sess-hub-note",
        turnId: "turn-hub-note",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };
      const r1 = await rt.registry.invoke(
        "hub.add_note",
        {
          item_id: itemId,
          chapter: 1,
          para: 2,
          quote_text: "第一章第二段原句",
          body: "这一段的伏笔埋得很深",
        },
        toolCtx,
      );
      expect(r1.ok).toBe(true);
      expect(hubFrames.length).toBe(1);
      expect(hubFrames[0]!.unseenAtEmit).toBeGreaterThanOrEqual(1);
      const ne1 = hubFrames[0]!.payload.noteEvent as Record<string, unknown>;
      expect(ne1).toBeTruthy();
      expect(ne1.itemTitle).toBe("测试双人共读书");
      expect(ne1.lockedForUser).toBe(false);
      expect(ne1.bodyExcerpt).toContain("伏笔埋得很深");

      const detail = rt.hub.getItemDetail(itemId, "user");
      expect(detail?.notes.length).toBe(1);
      const residentNoteId = detail!.notes[0]!.id;

      // 2. user 回复 resident 的批注 → 写入 hub.note.added 系统事实，绝不泄漏到 listHistory
      rt.hub.addNote(itemId, "user", {
        body: "我也注意到了这一句",
        replyToNoteId: residentNoteId,
      });
      const unnoticed1 = rt.events.listUnnoticedEvents(20);
      const addedEv1 = unnoticed1.find((e) => e.kind === "hub.note.added");
      expect(addedEv1).toBeTruthy();
      expect(addedEv1!.metadata?.repliedToActor).toBe("resident");
      expect(addedEv1!.metadata?.lockedForResident).toBe(false);
      expect(String(addedEv1!.metadata?.bodyExcerpt ?? "")).toContain("我也注意到了这一句");
      const historyKinds = rt.events.listHistory({ limit: 50 }).items.map((e) => e.kind);
      expect(historyKinds).not.toContain("hub.note.added");

      // 3. user 在第 5 章（领先 resident 第 1 章）留防剧透批注 → 不得泄露正文
      rt.hub.upsertParticipant(itemId, "user", { status: "doing", chapter: 5, para: 0 });
      rt.hub.addNote(itemId, "user", {
        chapter: 5,
        para: 1,
        quoteText: "第五章原句",
        body: "第五章剧透密文XYZ",
        spoilerGuard: true,
      });
      const unnoticed2 = rt.events.listUnnoticedEvents(20).filter((e) => e.kind === "hub.note.added");
      const spoilerEv = unnoticed2[unnoticed2.length - 1]!;
      expect(spoilerEv.metadata?.lockedForResident).toBe(true);
      expect(spoilerEv.metadata?.bodyExcerpt).toBeUndefined();
      expect(spoilerEv.content).not.toContain("第五章剧透密文XYZ");

      // 4. resident 在第 8 章（领先 user 第 5 章）留防剧透批注 → noteEvent 折叠且不泄露正文
      rt.hub.upsertParticipant(itemId, "resident", { status: "doing", chapter: 8, para: 0 });
      const r2 = await rt.registry.invoke(
        "hub.add_note",
        {
          item_id: itemId,
          chapter: 8,
          para: 0,
          quote_text: "第八章原句",
          body: "第八章大结局剧透ABC",
          spoiler_guard: true,
        },
        toolCtx,
      );
      expect(r2.ok).toBe(true);
      const ne2 = hubFrames[hubFrames.length - 1]!.payload.noteEvent as Record<string, unknown>;
      expect(ne2.lockedForUser).toBe(true);
      expect(ne2.bodyExcerpt).toBeUndefined();

      // 5. 超长 emoji 正文按 Unicode 码点安全截断，不产生孤立 UTF-16 代理码元
      const longEmojiBody = "😀".repeat(85);
      rt.hub.addNote(itemId, "resident", {
        chapter: 1,
        para: 3,
        quoteText: "表情段原句",
        body: longEmojiBody,
        spoilerGuard: false,
      });
      const neEmoji = hubFrames[hubFrames.length - 1]!.payload.noteEvent as Record<string, unknown>;
      const emojiExcerpt = String(neEmoji.bodyExcerpt ?? "");
      expect(emojiExcerpt.endsWith("…")).toBe(true);
      expect(Array.from(emojiExcerpt)).toHaveLength(81);
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emojiExcerpt)).toBe(false);

      // 6. 睡眠窗与勿扰期间仍广播 hub.updated 刷新未看角标，但不附带 noteEvent 避免后台误弹本地通知
      clock.jumpToWallClock(2026, 12, 8, 1, 0, 0);
      rt.hub.addNote(itemId, "resident", {
        chapter: 1,
        para: 4,
        quoteText: "睡眠窗原句",
        body: "凌晨睡眠窗内悄悄写的批注",
        spoilerGuard: false,
      });
      expect(hubFrames[hubFrames.length - 1]!.payload.noteEvent).toBeUndefined();

      clock.jumpToWallClock(2026, 12, 8, 14, 0, 0);
      rt.config.userStatus = {
        moodText: rt.config.userStatus?.moodText ?? null,
        undisturbed: true,
        updatedAt: clock.now(),
      };
      rt.hub.addNote(itemId, "resident", {
        chapter: 1,
        para: 5,
        quoteText: "勿扰段原句",
        body: "勿扰模式下写的批注",
        spoilerGuard: false,
      });
      expect(hubFrames[hubFrames.length - 1]!.payload.noteEvent).toBeUndefined();
    } finally {
      await cleanup();
    }
  });

  test("本地文件名年份消歧 + sourceAliases 永久绑定（POST /cinema/bind 与 enrichItem 自动留原名）", async () => {
    expect(
      pickBestTmdbCandidate(
        "The World of Love",
        [
          {
            tmdbId: 1001,
            mediaType: "movie",
            title: "The World of Love",
            originalTitle: "The World of Love",
            year: 2010,
            overview: null,
            posterUrl: null,
          },
          {
            tmdbId: 202501,
            mediaType: "movie",
            title: "世界的主人",
            originalTitle: "The World of Love",
            year: 2025,
            overview: null,
            posterUrl: null,
          },
        ],
        2025,
      )?.tmdbId,
    ).toBe(202501);

    const tmdbSearchQueries: string[] = [];
    const mockFetch = Object.assign(
      async (input: URL | RequestInfo) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (u.pathname.endsWith("/search/multi")) {
          tmdbSearchQueries.push(u.searchParams.get("query") ?? "");
          return new Response(
            JSON.stringify({
              results: [
                {
                  id: 1001,
                  media_type: "movie",
                  title: "The World of Love",
                  original_title: "The World of Love",
                  release_date: "2010-05-01",
                },
                {
                  id: 202501,
                  media_type: "movie",
                  title: "世界的主人",
                  original_title: "The World of Love",
                  release_date: "2025-09-12",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.pathname.endsWith("/movie/202501/credits")) {
          return new Response(
            JSON.stringify({
              cast: [{ id: 88, name: "演员甲", character: "主角甲", order: 0, profile_path: null }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.pathname.endsWith("/movie/202501")) {
          return new Response(
            JSON.stringify({
              id: 202501,
              title: "世界的主人",
              original_title: "The World of Love",
              release_date: "2025-09-12",
              runtime: 118,
              overview: "合成测试简介",
              genres: [{ name: "剧情" }],
              credits: { cast: [], crew: [] },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
      { preconnect: () => {} },
    ) as typeof fetch;

    const { rt, authHeaders: headers, cleanup } = await setupRuntime({ fetchImpl: mockFetch });
    try {
      await rt.hub.setTmdbApiKey("demo-tmdb-key");

      // 1. 候选检索自动剥离【中字】与年份 2025 传纯片名，并按 2025 选中正确条目
      const candResp = await rt.app.request(
        `/api/v1/activities/cinema/cast/candidates?drama=${encodeURIComponent("【中字】The.World.of.Love.2025.1080p.WAVVE.WEB-DL.mkv")}`,
        { headers },
      );
      expect(candResp.status).toBe(200);
      const candJson = (await candResp.json()) as {
        matchedFrom: string | null;
        tmdb: { tmdbId: number; mediaType: string; title: string; year: number | null } | null;
      };
      expect(tmdbSearchQueries).toEqual(["The World of Love"]);
      expect(candJson.matchedFrom).toBe("search");
      expect(candJson.tmdb?.tmdbId).toBe(202501);
      expect(candJson.tmdb?.title).toBe("世界的主人");

      // 2. 绑定原始乱文件名 -> 规范 TMDB 中文片名，后续再次按原名查询直接命中架子
      const bindResp = await rt.app.request("/api/v1/activities/cinema/bind", {
        method: "POST",
        headers,
        body: JSON.stringify({
          tmdbId: 202501,
          mediaType: "movie",
          sourceAlias: "The World of Love",
        }),
      });
      expect(bindResp.status).toBe(200);
      const bindJson = (await bindResp.json()) as {
        ok: boolean;
        bound: boolean;
        drama: string;
        item: { id: string; title: string; sourceAliases: string[] };
      };
      expect(bindJson.ok).toBe(true);
      expect(bindJson.drama).toBe("世界的主人");
      expect(bindJson.item.sourceAliases).toContain("The World of Love");

      const found = rt.hub.findItemByTitle("screen", "【中字】The.World.of.Love.2025.1080p.WAVVE.WEB-DL.mkv");
      expect(found?.id).toBe(bindJson.item.id);
      expect(found?.title).toBe("世界的主人");

      const candAfterBind = await rt.app.request(
        `/api/v1/activities/cinema/cast/candidates?drama=${encodeURIComponent("The World of Love")}`,
        { headers },
      );
      const candAfterJson = (await candAfterBind.json()) as {
        matchedFrom: string | null;
        drama: string;
      };
      expect(candAfterJson.matchedFrom).toBe("hub");
      expect(candAfterJson.drama).toBe("世界的主人");
      expect(tmdbSearchQueries.length).toBe(1);

      // 3. 在架子上手动 enrich 改名时，旧标题也会自动沉淀为 sourceAliases
      const created = rt.hub.createItem({
        kind: "screen",
        title: "Old Messy Release 2025",
        createdBy: "user",
        autoEnrich: false,
      }).item;
      const enriched = await rt.hub.enrichItem(created.id, {
        tmdbId: 202501,
        mediaType: "movie",
      });
      expect(enriched?.title).toBe("世界的主人");
      expect(enriched?.meta.sourceAliases).toContain("Old Messy Release 2025");
    } finally {
      await cleanup();
    }
  });

  test("审查回归：bindCinemaTitleToTmdb 失败清理孤儿条目、重绑剔除旧别名、candidates 透出 sourceDrama 与 boundItem", async () => {
    const mockFetch = Object.assign(
      async (input: URL | RequestInfo) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (u.pathname.endsWith("/search/multi")) {
          return new Response(
            JSON.stringify({
              results: [
                {
                  id: 202502,
                  media_type: "movie",
                  title: "正确作品B",
                  original_title: "Correct Work B",
                  release_date: "2025-08-01",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.pathname.endsWith("/movie/202501/credits") || u.pathname.endsWith("/movie/202502/credits")) {
          return new Response(
            JSON.stringify({
              cast: [{ id: 99, name: "演员乙", character: "主角乙", order: 0, profile_path: null }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.pathname.endsWith("/movie/202501")) {
          return new Response(
            JSON.stringify({
              id: 202501,
              title: "旧作品A",
              original_title: "Old Work A",
              release_date: "2024-01-01",
              runtime: 100,
              overview: "旧作品简介",
              genres: [{ name: "剧情" }],
              credits: { cast: [], crew: [] },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.pathname.endsWith("/movie/202502")) {
          return new Response(
            JSON.stringify({
              id: 202502,
              title: "正确作品B",
              original_title: "Correct Work B",
              release_date: "2025-08-01",
              runtime: 112,
              overview: "正确作品简介",
              genres: [{ name: "剧情" }],
              credits: { cast: [], crew: [] },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
      { preconnect: () => {} },
    ) as typeof fetch;

    const { rt, authHeaders: headers, cleanup } = await setupRuntime({ fetchImpl: mockFetch });
    try {
      // 1. 未配置 TMDB Key 时：candidates 仍应返回 sourceDrama；bindCinemaTitleToTmdb 失败不得留下孤儿空条目
      const noKeyCand = await rt.app.request(
        `/api/v1/activities/cinema/cast/candidates?drama=${encodeURIComponent("Messy.Title.2025")}`,
        { headers },
      );
      expect(noKeyCand.status).toBe(200);
      const noKeyJson = (await noKeyCand.json()) as { keyConfigured: boolean; sourceDrama?: string };
      expect(noKeyJson.keyConfigured).toBe(false);
      expect(noKeyJson.sourceDrama).toBe("Messy.Title.2025");

      let bindThrew = false;
      try {
        await rt.hub.bindCinemaTitleToTmdb({
          sourceAlias: "Messy.Title.2025",
          tmdbId: 202501,
          mediaType: "movie",
        });
      } catch {
        bindThrew = true;
      }
      expect(bindThrew).toBe(true);
      expect(rt.hub.listItems({ kind: "screen" }).length).toBe(0);

      // 2. 配置 Key 后先绑到 202501，再改绑到 202502 -> 旧条目的冲突 sourceAliases 应被剔除
      await rt.hub.setTmdbApiKey("demo-tmdb-key");
      const firstBound = await rt.hub.bindCinemaTitleToTmdb({
        sourceAlias: "Messy.Title.2025",
        tmdbId: 202501,
        mediaType: "movie",
      });
      expect(firstBound.title).toBe("旧作品A");
      expect(firstBound.meta.sourceAliases).toContain("Messy.Title.2025");

      const secondBound = await rt.hub.bindCinemaTitleToTmdb({
        sourceAlias: "Messy.Title.2025",
        tmdbId: 202502,
        mediaType: "movie",
      });
      expect(secondBound.title).toBe("正确作品B");
      expect(secondBound.meta.sourceAliases).toContain("Messy.Title.2025");

      const oldDetail = rt.hub.getItemDetail(firstBound.id, "user");
      const oldAliases = Array.isArray(oldDetail?.item.meta.sourceAliases)
        ? (oldDetail.item.meta.sourceAliases as string[])
        : [];
      expect(oldAliases).not.toContain("Messy.Title.2025");
      expect(rt.hub.findItemByTitle("screen", "Messy.Title.2025")?.id).toBe(secondBound.id);

      // 3. 手动改搜词 q 或显式指定 tmdbId 时，candidates 仍透出已绑定的 boundItem 与 sourceDrama
      const explicitCand = await rt.app.request(
        `/api/v1/activities/cinema/cast/candidates?drama=${encodeURIComponent("Messy.Title.2025")}&tmdbId=202501&mediaType=movie`,
        { headers },
      );
      expect(explicitCand.status).toBe(200);
      const explicitJson = (await explicitCand.json()) as {
        sourceDrama?: string;
        matchedFrom?: string | null;
        boundItem?: { id: string; title: string; tmdbId: number; mediaType: string };
      };
      expect(explicitJson.sourceDrama).toBe("Messy.Title.2025");
      expect(explicitJson.matchedFrom).toBe("explicit");
      expect(explicitJson.boundItem?.tmdbId).toBe(202502);
      expect(explicitJson.boundItem?.title).toBe("正确作品B");
    } finally {
      await cleanup();
    }
  });

  test("伴看 TMDB 演员中文档案提取：translations/also_known_as 优先级、简繁偏好、跳过已中文与降级容错", async () => {
    // 1. 基础中文名判定：排除日文假名与韩文谚文
    expect(isChineseName("爱德华·诺顿")).toBe(true);
    expect(isChineseName("Edward Norton")).toBe(false);
    expect(isChineseName("송강호")).toBe(false);
    expect(isChineseName("エドワード・ノートン")).toBe(false);
    expect(isChineseName("木村拓哉")).toBe(true);

    // 2. translations 精确区域优先于其他区域与 also_known_as
    expect(
      pickLocalizedPersonName(
        {
          name: "Edward Norton",
          also_known_as: ["愛德華·諾頓", "爱德华·诺顿（昵称）"],
          translations: {
            translations: [
              { iso_639_1: "zh", iso_3166_1: "TW", data: { name: "愛德華·諾頓" } },
              { iso_639_1: "zh", iso_3166_1: "CN", data: { name: "爱德华·诺顿" } },
            ],
          },
        },
        "zh-CN",
        "Edward Norton",
      ),
    ).toBe("爱德华·诺顿");

    // 3. zh-CN 译名仍为英文时回退：简体 also_known_as 优先于繁体 zh-TW 与昵称/带括号项
    expect(
      pickLocalizedPersonName(
        {
          name: "Brad Pitt",
          also_known_as: ["William Bradley Pitt", "ブラッド・ピット", "畢彼特", "皮特", "布拉德·皮特 (Brad Pitt)", "布拉德·皮特"],
          translations: {
            translations: [
              { iso_639_1: "zh", iso_3166_1: "CN", data: { name: "Brad Pitt" } },
              { iso_639_1: "zh", iso_3166_1: "TW", data: { name: "畢彼特" } },
            ],
          },
        },
        "zh-CN",
        "Brad Pitt",
      ),
    ).toBe("布拉德·皮特");

    // 4. 无 zh-CN 时，strict 简体 also_known_as 可优先于繁体 zh-TW，但若配置为 zh-TW 则优先繁体
    const dualScriptPerson = {
      name: "Helena Bonham Carter",
      also_known_as: ["海伦娜·伯翰·卡特", "海倫娜·寶咸·卡特"],
      translations: {
        translations: [
          { iso_639_1: "zh", iso_3166_1: "TW", data: { name: "海倫娜·寶咸·卡特" } },
        ],
      },
    };
    expect(pickLocalizedPersonName(dualScriptPerson, "zh-CN", "Helena Bonham Carter")).toBe("海伦娜·伯翰·卡特");
    expect(pickLocalizedPersonName(dualScriptPerson, "zh-TW", "Helena Bonham Carter")).toBe("海倫娜·寶咸·卡特");

    // 昵称（无间隔号且无简体专属字）不得覆盖正式的繁体 zh-TW 译名
    expect(
      pickLocalizedPersonName(
        {
          name: "Leonardo DiCaprio",
          also_known_as: ["小李子"],
          translations: {
            translations: [
              { iso_639_1: "zh", iso_3166_1: "TW", data: { name: "李奧納多·狄卡皮歐" } },
            ],
          },
        },
        "zh-CN",
        "Leonardo DiCaprio",
      ),
    ).toBe("李奧納多·狄卡皮歐");

    // 5. 端到端 /api/v1/activities/cinema/cast/candidates 验证电影 credits 补查、去重命中英文原名、跳过中文名与单条失败/429 降级
    const personCalls: number[] = [];
    let return429OnSecondBatch = false;
    const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes("/movie/550/credits")) {
        return new Response(
          JSON.stringify({
            cast: [
              {
                id: 819,
                name: "Edward Norton",
                known_for_department: "Acting",
                order: 0,
                character: "Narrator",
                profile_path: "/norton.jpg",
              },
              {
                id: 287,
                name: "Brad Pitt",
                known_for_department: "Acting",
                order: 1,
                character: "",
                profile_path: "/pitt.jpg",
              },
              {
                id: 7470,
                name: "송강호",
                known_for_department: "Acting",
                order: 2,
                character: "Detective",
                profile_path: null,
              },
              {
                id: 9001,
                name: "客串中文演员",
                known_for_department: "Acting",
                order: 3,
                character: "医生",
                profile_path: null,
              },
              {
                id: 9002,
                name: "Error Actor",
                known_for_department: "Acting",
                order: 4,
                character: "Guard",
                profile_path: null,
              },
              {
                id: 9003,
                name: "Rate Limited Actor",
                known_for_department: "Acting",
                order: 5,
                character: "Clerk",
                profile_path: null,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/movie/550?") && url.includes("append_to_response=credits")) {
        return new Response(
          JSON.stringify({
            id: 550,
            title: "搏击俱乐部",
            original_title: "Fight Club",
            release_date: "1999-10-15",
            overview: "合成测试简介",
            genres: [{ name: "剧情" }],
            runtime: 139,
            credits: {
              cast: [
                { id: 819, name: "Edward Norton" },
                { id: 287, name: "Brad Pitt" },
                { id: 9001, name: "客串中文演员" },
                { id: 9002, name: "Error Actor" },
              ],
              crew: [{ job: "Director", name: "David Fincher" }],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/person/")) {
        const match = url.match(/\/person\/(\d+)/);
        const pid = match ? Number(match[1]) : 0;
        personCalls.push(pid);
        if (pid === 819) {
          return new Response(
            JSON.stringify({
              id: 819,
              name: "Edward Norton",
              translations: {
                translations: [
                  { iso_639_1: "zh", iso_3166_1: "CN", data: { name: "爱德华·诺顿" } },
                ],
              },
              also_known_as: ["Edward Harrison Norton"],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (pid === 287) {
          return new Response(
            JSON.stringify({
              id: 287,
              name: "Brad Pitt",
              also_known_as: ["畢彼特", "布拉德·皮特", "ブラッド・ピット"],
              translations: { translations: [] },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (pid === 7470) {
          return new Response(
            JSON.stringify({
              id: 7470,
              name: "송강호",
              also_known_as: ["Song Kang-ho", "宋康昊", "ソン・ガンホ"],
              translations: { translations: [] },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (pid === 9002) {
          return new Response("upstream boom", { status: 500 });
        }
        if (pid === 9003 && return429OnSecondBatch) {
          return new Response("too many requests", { status: 429 });
        }
        return new Response(JSON.stringify({ id: pid, name: "Rate Limited Actor", also_known_as: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url.includes("/api/characters") && (!init?.method || init.method === "GET")) {
        return new Response(
          JSON.stringify({
            ok: true,
            drama: "搏击俱乐部",
            characters: [
              {
                name: "Edward Norton",
                drama: "搏击俱乐部",
                aliases: "",
                visual_traits: "",
                current_outfit: "",
                speech_relations: "",
                has_avatar: false,
                avatar_source: "manual",
                verified: true,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const { rt, authHeaders, cleanup } = await setupRuntime({
      fetchImpl: mockFetch,
      cinemaFetchImpl: mockFetch,
    });
    try {
      await rt.hub.setTmdbApiKey("demo-tmdb-key");
      return429OnSecondBatch = true;
      const res = await rt.app.request(
        "/api/v1/activities/cinema/cast/candidates?drama=搏击俱乐部&tmdbId=550&mediaType=movie",
        { headers: authHeaders },
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        cast: Array<{
          tmdbPersonId: number;
          actorName: string;
          originalActorName?: string;
          characterName: string;
          suggestedName: string;
          suggestedAliases: string;
          alreadyExists: boolean;
        }>;
      };

      // 已有纯中文名的演员（9001）不发起 /person 请求
      expect(personCalls).not.toContain(9001);
      expect(personCalls).toContain(819);
      expect(personCalls).toContain(287);
      expect(personCalls).toContain(7470);

      // 爱德华·诺顿：translations zh-CN 命中，并仍通过 originalActorName 命中已有英文名角色；演员真名绝不混入 suggestedAliases
      expect(data.cast[0]).toMatchObject({
        tmdbPersonId: 819,
        actorName: "爱德华·诺顿",
        originalActorName: "Edward Norton",
        characterName: "Narrator",
        suggestedName: "Narrator",
        suggestedAliases: "",
        alreadyExists: true,
      });

      // 布拉德·皮特：also_known_as 简体优先；无角色名时建议名直接用中文演员名，英文演员名不混入别名
      expect(data.cast[1]).toMatchObject({
        tmdbPersonId: 287,
        actorName: "布拉德·皮特",
        originalActorName: "Brad Pitt",
        characterName: "",
        suggestedName: "布拉德·皮特",
        suggestedAliases: "",
        alreadyExists: false,
      });

      // 韩文原名演员同样补查并提取汉字名，演员名保留在 actorName / originalActorName 而不污染角色别名
      expect(data.cast[2]).toMatchObject({
        tmdbPersonId: 7470,
        actorName: "宋康昊",
        originalActorName: "송강호",
        suggestedAliases: "",
      });

      // 单条 500 或 429 降级保留英文原名，不中断整体返回
      expect(data.cast[4]?.actorName).toBe("Error Actor");
      expect(data.cast[4]?.originalActorName).toBeUndefined();
      expect(data.cast[5]?.actorName).toBe("Rate Limited Actor");

      // 6. 架子 TMDB 详情摘要 meta.cast 复用同一套人物中文档案补查
      personCalls.length = 0;
      const shelfCreated = rt.hub.createItem({ title: "搏击俱乐部", autoEnrich: false });
      const enrichedShelf = await rt.hub.enrichItem(shelfCreated.item.id, {
        tmdbId: 550,
        mediaType: "movie",
      });
      expect(enrichedShelf?.meta.cast).toEqual([
        "爱德华·诺顿",
        "布拉德·皮特",
        "客串中文演员",
        "Error Actor",
      ]);
      expect(personCalls).not.toContain(9001);
      expect(personCalls).toContain(819);
      expect(personCalls).toContain(287);

      // 非中文语言配置（en-US）跳过所有 /person 补查请求（主演候选与架子摘要均跳过）
      personCalls.length = 0;
      const baseHub = mergeHubConfig(rt.config.hub);
      rt.config.hub = {
        ...baseHub,
        tmdb: { ...baseHub.tmdb, language: "en-US" },
      };
      const enRes = await rt.app.request(
        "/api/v1/activities/cinema/cast/candidates?drama=Fight%20Club&tmdbId=550&mediaType=movie",
        { headers: authHeaders },
      );
      expect(enRes.status).toBe(200);
      expect(personCalls.length).toBe(0);

      const enShelf = await rt.hub.enrichItem(shelfCreated.item.id, {
        tmdbId: 550,
        mediaType: "movie",
      });
      expect(enShelf?.meta.cast).toEqual([
        "Edward Norton",
        "Brad Pitt",
        "客串中文演员",
        "Error Actor",
      ]);
      expect(personCalls.length).toBe(0);
    } finally {
      await cleanup();
    }
  });

  test("normalizeMatchKey ignores U+2027 (‧) and U+30FB (・) middle dots", () => {
    expect(normalizeMatchKey("布拉德‧皮特")).toBe(normalizeMatchKey("布拉德·皮特"));
    expect(normalizeMatchKey("ブレッド・ピット")).toBe("ブレッドピット");
    expect(normalizeMatchKey("爱德华·诺顿")).toBe(normalizeMatchKey("爱德华・诺顿"));
  });

  test("listItems and hub.list apply query/status/actor filters before limit truncation", async () => {
    const { clock, rt, cleanup } = await setupRuntime();
    try {
      // 先创建 3 部目标作品（排在 updated_at 最靠后的位置，超出默认 limit=20）
      const eatDrink = rt.hub.createItem({
        kind: "screen",
        title: "饮食男女",
        creator: "李安",
        status: "done",
        createdBy: "user",
        autoEnrich: false,
      });
      clock.advance(1000);
      const perfectBlue = rt.hub.createItem({
        kind: "screen",
        title: "未麻的部屋",
        subtitle: "PERFECT BLUE",
        creator: "今敏",
        status: "done",
        createdBy: "resident",
        autoEnrich: false,
      });
      clock.advance(1000);
      const devils = rt.hub.createItem({
        kind: "screen",
        title: "鬼子来了",
        creator: "姜文",
        status: "paused",
        createdBy: "user",
        autoEnrich: false,
      });

      // 再创建 22 部更新时间更晚的作品，把上面 3 部挤出全库/影视前 20
      for (let i = 1; i <= 22; i++) {
        clock.advance(1000);
        rt.hub.createItem({
          kind: "screen",
          title: `填充影片 ${i}`,
          status: "want",
          createdBy: "user",
          autoEnrich: false,
        });
      }

      // 1. kind="all" + query + limit=20（与 hub.list 默认参数一致）
      expect(rt.hub.listItems({ kind: "all", query: "饮食男女", limit: 20 }).map((x) => x.item.id)).toEqual([
        eatDrink.item.id,
      ]);
      expect(rt.hub.listItems({ kind: "all", query: "未麻", limit: 20 }).map((x) => x.item.id)).toEqual([
        perfectBlue.item.id,
      ]);
      expect(rt.hub.listItems({ kind: "screen", query: "鬼子来了", limit: 20 }).map((x) => x.item.id)).toEqual([
        devils.item.id,
      ]);

      // 2. status / actor 筛选同样不应被 limit 提前截断
      expect(rt.hub.listItems({ kind: "all", status: "done", limit: 20 }).map((x) => x.item.id)).toEqual([
        perfectBlue.item.id,
        eatDrink.item.id,
      ]);
      expect(rt.hub.listItems({ kind: "screen", actor: "resident", limit: 20 }).map((x) => x.item.id)).toEqual([
        perfectBlue.item.id,
      ]);
      // 3. 无过滤条件时依然遵守 limit 上限
      expect(rt.hub.listItems({ kind: "all", limit: 20 }).length).toBe(20);

      // 4. 端到端验证 hub.list 工具默认参数调用
      const reg = new ToolRegistry();
      registerHubTools(reg, rt.hub);
      const listTool = reg.get("hub.list")!;
      const res = await listTool.execute({ query: "饮食男女" }, {} as never);
      expect(res.ok).toBe(true);
      expect(res.output).toContain("《饮食男女》");
    } finally {
      await cleanup();
    }
  });

  test("审查回归：cast/import 无 bindTmdb 时不劫持无关活跃剧名，仅在命中 sourceAliases 时同步别名与活剧名", async () => {
    const switchCalls: Array<{ drama?: string; alias?: string }> = [];
    const importDramas: string[] = [];
    const cinemaFetch = Object.assign(
      async (input: URL | RequestInfo, init?: RequestInit) => {
        const u = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        );
        if (u.pathname === "/health") {
          return new Response(
            JSON.stringify({ ok: true, cowatch: true, active_drama: "正在看的剧A" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.pathname === "/switch_drama") {
          switchCalls.push(JSON.parse(String(init?.body ?? "{}")) as { drama?: string; alias?: string });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (u.pathname === "/api/characters/import") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            drama?: string;
            items?: Array<{ name?: string }>;
          };
          importDramas.push(body.drama ?? "");
          return new Response(
            JSON.stringify({
              ok: true,
              drama: body.drama ?? "",
              imported: body.items?.length ?? 0,
              created: body.items?.length ?? 0,
              updated: 0,
              skipped: 0,
              errors: [],
              characters: (body.items ?? []).map((it) => ({
                name: it.name ?? "",
                drama: body.drama ?? "",
                aliases: "",
                visual_traits: "",
                current_outfit: "",
                speech_relations: "",
                has_avatar: false,
                avatar_source: "manual",
                verified: true,
              })),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.pathname === "/resume" || u.pathname === "/set_audio_rewind" || u.pathname === "/pause") {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
      { preconnect: () => {} },
    ) as typeof fetch;

    const { rt, authHeaders, cleanup } = await setupRuntime({ cinemaFetchImpl: cinemaFetch });
    try {
      // 1. 正在看《正在看的剧A》时导入无关联的《无关的剧B》角色 -> 不得调用 /switch_drama，也不得劫持活跃会话标题
      const started = await rt.cinema.start({ title: "正在看的剧A" });
      expect(started.ok).toBe(true);
      const unrelatedResp = await rt.app.request("/api/v1/activities/cinema/cast/import", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          drama: "无关的剧B",
          items: [{ name: "配角乙" }],
        }),
      });
      expect(unrelatedResp.status).toBe(200);
      expect(switchCalls).toHaveLength(0);
      expect(importDramas).toEqual(["无关的剧B"]);
      expect(rt.cinema.getActiveSession()?.title).toBe("正在看的剧A");
      expect(rt.cinema.getActiveSession()?.metadata.dramaName).toBe("正在看的剧A");

      // 2. 若目标作品已在架子 sourceAliases 登记了当前活跃片名，则安全同步别名与活剧名
      const created = rt.hub.createItem({
        kind: "screen",
        title: "规范片名C",
        status: "doing",
        createdBy: "user",
        autoEnrich: false,
      });
      rt.db
        .query("UPDATE hub_items SET meta_json = ? WHERE id = ?")
        .run(JSON.stringify({ mediaType: "tv", sourceAliases: ["正在看的剧A"] }), created.item.id);
      const aliasResp = await rt.app.request("/api/v1/activities/cinema/cast/import", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          drama: "规范片名C",
          items: [{ name: "主角丙" }],
        }),
      });
      expect(aliasResp.status).toBe(200);
      expect(switchCalls).toEqual([{ drama: "规范片名C", alias: "正在看的剧A" }]);
      expect(rt.cinema.getActiveSession()?.title).toBe("规范片名C");
      expect(rt.cinema.getActiveSession()?.metadata.dramaName).toBe("规范片名C");
      await rt.cinema.end({ reason: "user_ended" });
    } finally {
      await cleanup();
    }
  });
});
