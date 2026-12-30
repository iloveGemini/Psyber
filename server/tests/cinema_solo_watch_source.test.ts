import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hashBearerToken } from "../src/api/app.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { DEFAULT_CINEMA_CONFIG, mergeHubConfig, saveConfig } from "../src/core/config.ts";
import { createFakeInProcessBridge } from "./helpers/fake_cowatch_bridge.ts";
import { loadCinemaPriorContext, maybeRefreshCinemaRunningSynopsis } from "../src/engine/digest.ts";
import { collectCinemaSessionPlotGroups } from "../src/extensions/hub/plot_synthesizer.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import type { ChatModelClient, ChatStreamChunk, ChatStreamRequest } from "../src/llm/client.ts";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeAuthHeader(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

function makeMockChatModel(capturedRequests: ChatStreamRequest[]): ChatModelClient {
  return {
    modelId: "mock-chat",
    contextWindow: 64_000,
    async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
      capturedRequests.push(req);
      yield { type: "text_delta", delta: "收到，慢慢看就好。" };
    },
  };
}

function makeMockDigestModel(): ChatModelClient {
  return {
    modelId: "mock-digest",
    contextWindow: 32_000,
    async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
      const userPrompt = req.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
      if (userPrompt.includes("第2集") || userPrompt.includes("第二集")) {
        yield { type: "text_delta", delta: "主角在第二集顺着线索找到旧实验室，确认了幕后主使的身份。" };
      } else {
        yield { type: "text_delta", delta: "主角在第一集意外发现失踪案的新线索，决定独自展开调查。" };
      }
    },
  };
}

describe("Spec 12 Phase 3 · 影院独看记录隔离、热切换与 watchSource", () => {
  test("solo 模式零写入 events、零注入 <active_activity>、禁主动搭话与悬浮窗、仅推 user 进度、不进 Pulse 且正常合成分集剧情", async () => {
    const dataDir = await makeTempDir("psyber-cinema-solo-");
    const clock = new VirtualClock(Date.parse("2026-12-27T06:00:00Z"), "Asia/Shanghai");
    const capturedChatReqs: ChatStreamRequest[] = [];
    const bridgeCalls: string[] = [];

    let episodeTitle = "三体 第1集";
    let progress = "18:20 / 45:00";
    let subtitlesBuffered = 82;
    let subtitlesTimeline = ["[17:50] 汪淼发现倒计时再次出现", "[18:10] 史强赶到实验室核对照片"];
    let windowOwner = "优酷";
    let windowBundleId = "com.youku.mac";

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      bridgeCalls.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/resume") {
        return new Response(JSON.stringify({ ok: true, cowatch: true }), { status: 200 });
      }
      if (url.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true, cowatch: false }), { status: 200 });
      }
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            adapter: "generic",
            cowatch: true,
            has_window: true,
            window_owner: windowOwner,
            window_bundle_id: windowBundleId,
            active_drama: "三体",
            episode_title: episodeTitle,
            progress,
            is_paused: false,
            content_mode: "drama",
            subtitles_buffered: subtitlesBuffered,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/pull") {
        const subs = [...subtitlesTimeline];
        if (url.searchParams.get("clear") === "1") {
          subtitlesTimeline = [];
          subtitlesBuffered = 0;
        }
        return new Response(
          JSON.stringify({
            drama_name: "三体",
            episode_title: episodeTitle,
            latest_playback_progress: progress,
            is_paused: false,
            has_window: true,
            window_owner: windowOwner,
            window_bundle_id: windowBundleId,
            subtitles_timeline: subs,
            weaved_timeline: subs,
            prompt_block: `<video_cowatch_context>\n${subs.join("\n")}\n</video_cowatch_context>`,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/windows") {
        return new Response(
          JSON.stringify({
            windows: [
              {
                window_id: 9001,
                owner: "优酷",
                bundle_id: "com.youku.mac",
                title: episodeTitle,
                width: 1280,
                height: 720,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/state") {
        return new Response(
          JSON.stringify({
            active_window: { window_id: 9001, selection_mode: "auto" },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: makeMockChatModel(capturedChatReqs),
      digestModel: makeMockDigestModel(),
      fetchImpl: mockFetch,
      cinemaInProcessBridge: createFakeInProcessBridge({ fetchImpl: mockFetch }),
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
    });

    try {
      const token = "solo-test-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-solo-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      runtime.config.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        proactiveCommentEnabled: true,
        relayEnabled: true,
        relayThreshold: 75,
      };
      runtime.config.hub = mergeHubConfig({
        ...runtime.config.hub,
        enabled: true,
        plotDelaySec: 0,
      });
      await saveConfig(dataDir, runtime.config);

      // 1) /windows 应透出 bundle_id
      const winResp = await runtime.app.request("/api/v1/activities/cinema/windows", {
        headers: makeAuthHeader(token),
      });
      expect(winResp.status).toBe(200);
      const winJson = (await winResp.json()) as {
        windows: Array<{ window_id: number; owner: string; bundle_id?: string }>;
      };
      expect(winJson.windows[0]?.bundle_id).toBe("com.youku.mac");

      // 2) 开启独看记录（mode: "solo"）
      const startResp = await runtime.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ mode: "solo" }),
      });
      expect(startResp.status).toBe(200);
      const startJson = (await startResp.json()) as {
        session: { id: string; title: string; startEventId: string; metadata: Record<string, unknown> };
      };
      expect(startJson.session.metadata.watchMode).toBe("solo");
      expect(startJson.session.startEventId).toBe("");
      expect(runtime.cinema.getActiveSession()?.id).toBe(startJson.session.id);
      expect(runtime.cinema.getActiveCoWatchSession()).toBeNull();

      // events 零噪音：不写 activity_event
      const activityEventsAfterStart = runtime.db
        .query("SELECT COUNT(*) AS cnt FROM events WHERE kind IN ('activity_event', 'cinema_relay')")
        .get() as { cnt: number };
      expect(activityEventsAfterStart.cnt).toBe(0);

      // 悬浮窗在 solo 模式强制不可开启
      const overlayResp = await runtime.app.request("/api/v1/activities/cinema/overlay", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
      expect(overlayResp.status).toBe(200);
      const overlayJson = (await overlayResp.json()) as { overlayMode: boolean };
      expect(overlayJson.overlayMode).toBe(false);

      // 3) 独看期间普通聊天：绝不注入 <active_activity slug="cinema">，不拉 /pull，不附带画面/台词
      const pullCountBeforeChat = bridgeCalls.filter((c) => c.startsWith("/pull")).length;
      const chatTurnCtx = await runtime.cinema.getActiveTurnContext({
        mode: "chat",
        consume: true,
      });
      expect(chatTurnCtx).toBeNull();
      const chatResp = await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ content: "今天午饭吃面条" }),
      });
      expect(chatResp.status).toBe(202);
      await runtime.engine.waitForTurnIdle();
      const pullCountAfterChat = bridgeCalls.filter((c) => c.startsWith("/pull")).length;
      expect(pullCountAfterChat).toBe(pullCountBeforeChat);
      expect(capturedChatReqs.length).toBeGreaterThan(0);
      const lastChatReqStr = JSON.stringify(capturedChatReqs[capturedChatReqs.length - 1]);
      expect(lastChatReqStr).not.toContain("<active_activity");
      expect(lastChatReqStr).not.toContain("<video_cowatch_context>");

      // 用户消息行也不应打上 activity='cinema'
      const userChatRow = runtime.db
        .query("SELECT activity FROM events WHERE role = 'user' AND kind = 'chat' ORDER BY seq DESC LIMIT 1")
        .get() as { activity: string | null };
      expect(userChatRow.activity).toBeNull();

      // 4) 后台静默收割 + 主动搭话被 solo_mode 拦下 + events 零 cinema_relay
      const relayTick = await runtime.tickCinemaRelay();
      expect(relayTick.relay.action).toBe("harvested");
      expect(relayTick.proactiveWake).toBe("blocked");
      expect(relayTick.blockReason).toBe("solo_mode");

      const relayEventsInDb = runtime.db
        .query("SELECT COUNT(*) AS cnt FROM events WHERE kind = 'cinema_relay'")
        .get() as { cnt: number };
      expect(relayEventsInDb.cnt).toBe(0);

      // 5) 核验架子归档：仅推进 user（mode='solo'），不动 resident；自动记录 watchSource；Pulse 信号为空
      const screenItem = runtime.hub.findItemByTitle("screen", "三体");
      expect(screenItem).not.toBeNull();
      expect(screenItem!.meta.watchSource?.kind).toBe("app");
      expect(screenItem!.meta.watchSource?.appName).toBe("优酷");
      expect(screenItem!.meta.watchSource?.bundleId).toBe("com.youku.mac");
      const userPart = runtime.hub.getParticipant(screenItem!.id, "user");
      const resPart = runtime.hub.getParticipant(screenItem!.id, "resident");
      expect(userPart?.status).toBe("doing");
      expect(userPart?.mode).toBe("solo");
      expect(resPart).toBeNull();
      expect(runtime.hub.getPulseSignals(0)).toEqual([]);

      // 6) 切集触发分集剧情合成（第1集 -> 第2集），随后结束会话自动合成第2集
      episodeTitle = "三体 第2集";
      progress = "05:12 / 45:00";
      subtitlesBuffered = 12; // 即使未满 75 条，切集也应主动冲刷收拢
      subtitlesTimeline = ["[44:10] 第一集尾声汪淼决定前往红岸基地档案室"];
      await runtime.tickCinemaRelay();
      await new Promise((r) => setTimeout(r, 80));

      // 第2集尾段台词未满阈值，在 end() 时自动收尾拉取并合成
      subtitlesBuffered = 10;
      subtitlesTimeline = ["[22:30] 第二集汪淼进入三体游戏看到乱纪元"];
      const endResp = await runtime.app.request("/api/v1/activities/cinema/end", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(endResp.status).toBe(200);
      await new Promise((r) => setTimeout(r, 120));

      // 结束后仍零 activity_event / cinema_relay
      const totalNoiseEvents = runtime.db
        .query("SELECT COUNT(*) AS cnt FROM events WHERE kind IN ('activity_event', 'cinema_relay')")
        .get() as { cnt: number };
      expect(totalNoiseEvents.cnt).toBe(0);

      // 分集剧情正常写入 hub_plot_entries，且仍绝不进 Pulse pendingRelationSignals
      const detail = runtime.hub.getItemDetail(screenItem!.id, "user");
      expect(detail.plots.length).toBeGreaterThanOrEqual(2);
      expect(detail.plots.some((p) => p.anchorLabel.includes("第 1 集"))).toBe(true);
      expect(detail.plots.some((p) => p.anchorLabel.includes("第 2 集"))).toBe(true);
      expect(runtime.hub.getPulseSignals(0)).toEqual([]);
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("热切换 solo ↔ together 不断前情不重选窗口，且 watchSource 保护用户手填链接并校验协议", async () => {
    const dataDir = await makeTempDir("psyber-cinema-hotswitch-");
    const clock = new VirtualClock(Date.parse("2026-12-27T07:00:00Z"), "Asia/Shanghai");
    let subtitlesBuffered = 80;
    let subtitlesTimeline = ["[10:05] 独看阶段关键线索：保险柜密码藏在旧车票背面"];

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/resume" || url.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true, cowatch: url.pathname === "/resume" }), { status: 200 });
      }
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: true,
            has_window: true,
            window_owner: "哔哩哔哩",
            window_bundle_id: "com.bilibili.bilibiliPC",
            active_drama: "漫长的季节",
            episode_title: "漫长的季节 第4集",
            progress: "10:15 / 60:00",
            is_paused: false,
            content_mode: "drama",
            subtitles_buffered: subtitlesBuffered,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/pull") {
        const subs = [...subtitlesTimeline];
        if (url.searchParams.get("clear") === "1") {
          subtitlesTimeline = [];
          subtitlesBuffered = 0;
        }
        return new Response(
          JSON.stringify({
            drama_name: "漫长的季节",
            episode_title: "漫长的季节 第4集",
            latest_playback_progress: "10:15 / 60:00",
            is_paused: false,
            has_window: true,
            window_owner: "哔哩哔哩",
            window_bundle_id: "com.bilibili.bilibiliPC",
            subtitles_timeline: subs,
            weaved_timeline: subs,
            prompt_block: `<video_cowatch_context>\n${subs.join("\n")}\n</video_cowatch_context>`,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: makeMockChatModel([]),
      fetchImpl: mockFetch,
      cinemaInProcessBridge: createFakeInProcessBridge({ fetchImpl: mockFetch }),
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
    });

    try {
      const token = "hotswitch-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-hotswitch-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      runtime.config.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        relayEnabled: true,
        relayThreshold: 75,
      };
      await saveConfig(dataDir, runtime.config);

      // 预先建档并手动填写移动端链接（随后自动采集不得覆盖该链接）
      const created = runtime.hub.createItem({
        kind: "screen",
        title: "漫长的季节",
        createdBy: "user",
        autoEnrich: false,
      });

      // 非法链接协议必须拒掉
      const badPatch = await runtime.app.request(`/api/v1/hub/items/${created.item.id}`, {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ watchSource: { url: "javascript:alert(1)" } }),
      });
      expect(badPatch.status).toBe(400);

      // 合法 https 链接写入并锁定
      const goodPatch = await runtime.app.request(`/api/v1/hub/items/${created.item.id}`, {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          watchSource: { url: "https://v.qq.com/x/cover/long-season" },
        }),
      });
      expect(goodPatch.status).toBe(200);

      // 开启独看并收割一段前情
      const startResp = await runtime.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ mode: "solo" }),
      });
      expect(startResp.status).toBe(200);
      const startJson = (await startResp.json()) as { session: { id: string } };
      await runtime.tickCinemaRelay();

      // 自动采集补充了桌面端 bundleId，同时完整保留用户手填的 url
      const itemAfterSolo = runtime.hub.getItemById(created.item.id)!;
      expect(itemAfterSolo.meta.watchSource?.bundleId).toBe("com.bilibili.bilibiliPC");
      expect(itemAfterSolo.meta.watchSource?.appName).toBe("哔哩哔哩");
      expect(itemAfterSolo.meta.watchSource?.url).toBe("https://v.qq.com/x/cover/long-season");
      expect(itemAfterSolo.meta.watchSource?.userEdited).toBe(true);
      expect(runtime.hub.getParticipant(created.item.id, "resident")).toBeNull();

      // 热切换 solo -> together（通过 /watch-mode）
      const upgradeResp = await runtime.app.request("/api/v1/activities/cinema/watch-mode", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ mode: "together" }),
      });
      expect(upgradeResp.status).toBe(200);
      const upgradeJson = (await upgradeResp.json()) as {
        watchMode: string;
        session: { id: string; metadata: Record<string, unknown> };
      };
      expect(upgradeJson.watchMode).toBe("together");
      expect(upgradeJson.session.id).toBe(startJson.session.id);
      expect(runtime.cinema.getActiveCoWatchSession()?.id).toBe(startJson.session.id);

      // 升级后 resident 立即同步入场
      expect(runtime.hub.getParticipant(created.item.id, "resident")?.mode).toBe("together");

      // 首轮对话拉取应一次性注入独看阶段的前情（不断前情）
      const turnCtx1 = await runtime.cinema.getActiveTurnContext({ mode: "chat", consume: true });
      expect(turnCtx1).not.toBeNull();
      expect(turnCtx1!.promptBlock).toContain("保险柜密码藏在旧车票背面");
      // 第二轮不再重复注入同一段独看前情
      const turnCtx2 = await runtime.cinema.getActiveTurnContext({ mode: "chat", consume: true });
      expect(turnCtx2).not.toBeNull();
      expect(turnCtx2!.promptBlock).not.toContain("对方刚从独看切到一起看");

      // 开启悬浮窗后再热降级 together -> solo（通过兼容路径 /mode）：强制关闭悬浮窗并停止注入
      runtime.cinema.setOverlayMode(true);
      expect(runtime.cinema.getActiveSession()?.metadata.overlayMode).toBe(true);

      const downgradeResp = await runtime.app.request("/api/v1/activities/cinema/mode", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ mode: "solo" }),
      });
      expect(downgradeResp.status).toBe(200);
      const downgradeJson = (await downgradeResp.json()) as {
        watchMode: string;
        session: { id: string; metadata: Record<string, unknown> };
      };
      expect(downgradeJson.watchMode).toBe("solo");
      expect(downgradeJson.session.id).toBe(startJson.session.id);
      expect(downgradeJson.session.metadata.overlayMode).toBe(false);
      expect(await runtime.cinema.getActiveTurnContext({ mode: "chat", consume: true })).toBeNull();

      // space/unseen 返回分品类计数
      const unseenResp = await runtime.app.request("/api/v1/space/unseen", {
        headers: makeAuthHeader(token),
      });
      expect(unseenResp.status).toBe(200);
      const unseenJson = (await unseenResp.json()) as {
        hubCount: number;
        bookUnseen: number;
        musicUnseen: number;
        screenUnseen: number;
      };
      expect(typeof unseenJson.bookUnseen).toBe("number");
      expect(typeof unseenJson.musicUnseen).toBe("number");
      expect(typeof unseenJson.screenUnseen).toBe("number");
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("回归测试：独看进度不进 buildDelta/buildRuntimeContext、切集摘要沿用旧集元数据、工具与音频回溯严格隔离", async () => {
    const dataDir = await makeTempDir("psyber-cinema-solo-reg1-");
    const clock = new VirtualClock(Date.parse("2026-12-27T08:00:00Z"), "Asia/Shanghai");
    const digestPrompts: string[] = [];

    let episodeTitle = "暗黑 第1集";
    let progress = "42:10 / 45:00";
    let subtitlesBuffered = 85;
    let subtitlesTimeline = ["[41:50] 失踪男孩在洞穴前停住脚步", "[42:05] 森林里传来低沉的轰鸣声"];

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            running: true,
            paused: false,
            subtitles_buffered: subtitlesBuffered,
            window_title: episodeTitle,
            window_owner: "Safari",
            window_bundle_id: "com.apple.Safari",
            drama_name: "暗黑",
            episode_title: episodeTitle,
            progress,
            media_type: "tv",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/pull") {
        const current = subtitlesTimeline;
        subtitlesTimeline = [];
        subtitlesBuffered = 0;
        return new Response(
          JSON.stringify({
            subtitles_timeline: current,
            subtitles: current.join("\n"),
            window_title: episodeTitle,
            window_owner: "Safari",
            window_bundle_id: "com.apple.Safari",
            drama_name: "暗黑",
            episode_title: episodeTitle,
            progress,
            media_type: "tv",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const digestModel: ChatModelClient = {
      modelId: "mock-digest-capture",
      contextWindow: 32_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        const prompt = req.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
        digestPrompts.push(prompt);
        yield { type: "text_delta", delta: "男孩在洞穴入口听到异响，第一集戛然而止。" };
      },
    };

    const token = "solo-reg1-token";
    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      fetchImpl: mockFetch,
      cinemaInProcessBridge: createFakeInProcessBridge({ fetchImpl: mockFetch }),
      chatModel: makeMockChatModel([]),
      digestModel,
    });

    try {
      runtime.config.auth.devices.push({
        deviceId: "dev-solo-reg1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      runtime.config.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        relayEnabled: true,
        relayThreshold: 60,
        relayPollIntervalSec: 1,
        audioRewindEnabled: true,
      };
      runtime.config.hub = mergeHubConfig({
        ...runtime.config.hub,
        enabled: true,
        plotDelaySec: 0,
      });
      await saveConfig(dataDir, runtime.config);

      const seenBefore = clock.now();
      clock.advance(5_000);
      const startResp = await runtime.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ mode: "solo" }),
      });
      expect(startResp.status).toBe(200);
      await runtime.tickCinemaRelay();

      // Fix #1：独看自动建档与进度推进绝不进 buildDelta / buildRuntimeContext 近期动向
      const delta = runtime.hub.buildDelta(seenBefore);
      expect(delta.lines.join("\n")).not.toContain("暗黑");
      const rtCtx = runtime.hub.buildRuntimeContext(seenBefore);
      expect(rtCtx.block).not.toContain("对方近期架上动向");

      // Fix #6：独看模式下音频回溯与所有伴看 Tier 2 工具均隐藏/拒绝独看会话
      const audioRes = await runtime.cinema.captureAudioClipToMedia({ secondsAgo: 10, durationSec: 10 });
      expect(audioRes.ok).toBe(false);
      if (!audioRes.ok) {
        expect(audioRes.code).toBe("NO_ACTIVE_CINEMA");
      }

      const toolCtx = {
        sessionId: runtime.engine.getActiveSessionId(),
        turnId: "turn-solo-reg1",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };
      const statusRes = await runtime.registry.get("cinema.status")!.execute({}, toolCtx);
      expect(statusRes.ok).toBe(true);
      const parsedStatus = JSON.parse(statusRes.output) as {
        activeSession: unknown;
        bridge: { reachable: boolean };
      };
      expect(parsedStatus.activeSession).toBeNull();
      expect(parsedStatus.bridge.reachable).toBe(false);

      for (const [toolName, toolArgs] of [
        ["cinema.save_character", { name: "约拿" }],
        ["cinema.rename_character", { old_name: "黄衣男孩", new_name: "约拿" }],
        ["cinema.get_frame_at", { seconds_ago: 10 }],
        ["cinema.switch_window", {}],
        ["cinema.set_mode", { mode: "drama" }],
      ] as const) {
        const res = await runtime.registry.get(toolName)!.execute(toolArgs, toolCtx);
        expect(res.ok).toBe(false);
        expect(res.output).toContain("独看记录模式");
      }

      // Fix #3：切集触发收拢时，传给 digestRelaySegment 的必须是前一集（第1集）元数据，而非新集（第2集）
      digestPrompts.length = 0;
      clock.advance(60_000);
      episodeTitle = "暗黑 第2集";
      progress = "00:15 / 45:00";
      subtitlesBuffered = 5;
      subtitlesTimeline = ["[44:30] 洞穴深处的铁门缓缓关闭"];

      await runtime.tickCinemaRelay();
      expect(digestPrompts.length).toBeGreaterThanOrEqual(1);
      const switchPrompt = digestPrompts[0]!;
      expect(switchPrompt).toContain("暗黑 第1集");
      expect(switchPrompt).toContain("42:10 / 45:00");
      expect(switchPrompt).not.toContain("暗黑 第2集");
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("回归测试：solo->together 剧情事件不丢、切集合成不锁死 plot_status、FIFO 淘汰后交接游标不失效", async () => {
    const dataDir = await makeTempDir("psyber-cinema-solo-reg2-");
    const clock = new VirtualClock(Date.parse("2026-12-27T10:00:00Z"), "Asia/Shanghai");

    let episodeTitle = "风骚律师 第1集";
    let progress = "15:00 / 45:00";
    let subtitlesBuffered = 70;
    let subtitlesTimeline = ["[14:40] 吉米在法庭上提出新的辩护理由"];

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            running: true,
            paused: false,
            subtitles_buffered: subtitlesBuffered,
            window_title: episodeTitle,
            window_owner: "VLC",
            window_bundle_id: "org.videolan.vlc",
            drama_name: "风骚律师",
            episode_title: episodeTitle,
            progress,
            media_type: "tv",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/pull") {
        const current = subtitlesTimeline;
        subtitlesTimeline = [];
        subtitlesBuffered = 0;
        return new Response(
          JSON.stringify({
            subtitles_timeline: current,
            subtitles: current.join("\n"),
            window_title: episodeTitle,
            window_owner: "VLC",
            window_bundle_id: "org.videolan.vlc",
            drama_name: "风骚律师",
            episode_title: episodeTitle,
            progress,
            media_type: "tv",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const token = "solo-reg2-token";
    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      fetchImpl: mockFetch,
      cinemaInProcessBridge: createFakeInProcessBridge({ fetchImpl: mockFetch }),
      chatModel: makeMockChatModel([]),
      digestModel: makeMockDigestModel(),
    });

    try {
      runtime.config.auth.devices.push({
        deviceId: "dev-solo-reg2",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      runtime.config.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        relayEnabled: true,
        relayThreshold: 60,
        relayPollIntervalSec: 1,
      };
      runtime.config.hub = mergeHubConfig({
        ...runtime.config.hub,
        enabled: true,
        plotDelaySec: 0,
      });
      await saveConfig(dataDir, runtime.config);

      const startResp = await runtime.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ mode: "solo" }),
      });
      expect(startResp.status).toBe(200);
      const startJson = (await startResp.json()) as { session: { id: string } };
      const sessionId = startJson.session.id;

      // Fix #5：连续写入 62 段独看内容触发 FIFO（上限 60），先交接一次，再退回 solo 追加新段并切回 together
      for (let i = 1; i <= 62; i += 1) {
        clock.advance(1_000);
        subtitlesBuffered = 70;
        subtitlesTimeline = [`[15:${String(i % 60).padStart(2, "0")}] 独看剧情段_${i}`];
        await runtime.tickCinemaRelay();
      }

      const up1 = await runtime.app.request("/api/v1/activities/cinema/watch-mode", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ mode: "together" }),
      });
      expect(up1.status).toBe(200);
      const ctx1 = await runtime.cinema.getActiveTurnContext({ mode: "chat", consume: true });
      expect(ctx1?.promptBlock).toContain("对方刚从独看切到一起看");

      // 降级回 solo，再追加第 63 段（数组长度仍停留在 60），再次切回 together 仍须注入新段
      await runtime.app.request("/api/v1/activities/cinema/watch-mode", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ mode: "solo" }),
      });
      clock.advance(2_000);
      subtitlesBuffered = 70;
      subtitlesTimeline = ["[16:30] 独看新剧情段_63_必须被交接"];
      await runtime.tickCinemaRelay();

      await runtime.app.request("/api/v1/activities/cinema/watch-mode", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ mode: "together" }),
      });
      const ctx2 = await runtime.cinema.getActiveTurnContext({ mode: "chat", consume: true });
      expect(ctx2?.promptBlock).toContain("对方刚从独看切到一起看");

      // Fix #2：solo 开场（start_event_id=null）切到 together 后，带 cinemaSnapshot.sessionId 的事件不应被过滤掉
      runtime.events.append({
        sessionId: runtime.engine.getActiveSessionId(),
        role: "user",
        kind: "chat",
        activity: "cinema",
        content: "这集节奏太紧张了",
        metadata: {
          cinemaSnapshot: {
            sessionId,
            title: "风骚律师",
            episodeTitle: "风骚律师 第2集",
            progress: "20:00 / 45:00",
          },
          cinemaDigest: "一起看阶段：吉米与金在律所会议室核对伪造证据的细节。",
        },
      });
      const groups = collectCinemaSessionPlotGroups(runtime.db, {
        activitySessionId: sessionId,
        title: "风骚律师",
        sinceEventId: null,
        untilEventId: null,
      });
      const ep2 = groups.find((g) => g.anchorLabel === "第 2 集");
      expect(ep2).toBeDefined();
      expect(ep2!.snippets.some((s) => s.includes("核对伪造证据"))).toBe(true);

      // Fix #4：中途切集触发 onCinemaSoloEpisodeCompleted 不应把 hub_activity_links.plot_status 标为 done
      runtime.hub.onCinemaSoloEpisodeCompleted({
        sessionId,
        slug: "cinema",
        title: "风骚律师",
        topicHint: "",
        sinceEventId: "",
        untilEventId: "",
        reason: "finished",
        watchMode: "solo",
      });
      await runtime.hub.flushBackgroundTasks();
      const linkAfterMid = runtime.db
        .query("SELECT plot_status FROM hub_activity_links WHERE activity_session_id = ?")
        .get(sessionId) as { plot_status: string } | null;
      expect(linkAfterMid).not.toBeNull();
      expect(linkAfterMid!.plot_status).not.toBe("done");
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("Review 修复回归：跨剧不串剧、同集补片段重合成、paused 切集冲刷、doingParts 过滤独看、独看前情/防穿越/超时与 watchSource 分字段锁定", async () => {
    const dataDir = await makeTempDir("psyber-cinema-review-fix-");
    const clock = new VirtualClock(Date.parse("2026-12-27T12:00:00Z"), "Asia/Shanghai");

    let activeDrama = "剧甲";
    let episodeTitle = "剧甲 第1集";
    let progress = "12:00 / 45:00";
    let isPaused = false;
    let hasWindow = true;
    let windowOwner = "优酷";
    let windowBundleId = "com.youku.mac";
    let subtitlesBuffered = 80;
    let subtitlesTimeline = ["[11:40] 剧甲第一集主角发现旧照片"];

    const seenDigestPrompts: string[] = [];
    const seenSynopsisPrompts: string[] = [];
    const plotSynthInputs: Array<{ title: string; anchorLabel: string; snippets: string[] }> = [];

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: true,
            has_window: hasWindow,
            window_owner: hasWindow ? windowOwner : "",
            window_bundle_id: hasWindow ? windowBundleId : "",
            active_drama: hasWindow ? activeDrama : "",
            episode_title: hasWindow ? episodeTitle : "",
            progress: hasWindow ? progress : "",
            is_paused: isPaused,
            content_mode: "drama",
            subtitles_buffered: subtitlesBuffered,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/pull") {
        const subs = [...subtitlesTimeline];
        if (url.searchParams.get("clear") === "1") {
          subtitlesTimeline = [];
          subtitlesBuffered = 0;
        }
        return new Response(
          JSON.stringify({
            drama_name: activeDrama,
            episode_title: episodeTitle,
            latest_playback_progress: progress,
            is_paused: isPaused,
            has_window: hasWindow,
            window_owner: windowOwner,
            window_bundle_id: windowBundleId,
            subtitles_timeline: subs,
            weaved_timeline: subs,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const digestModel: ChatModelClient = {
      modelId: "mock-review-digest",
      contextWindow: 32_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        const sys = req.systemPrompt ?? "";
        const body = req.messages
          .map((m) => (typeof m.content === "string" ? m.content : ""))
          .join("\n");
        if (sys.includes("滚动前情备忘整理器")) {
          seenSynopsisPrompts.push(body);
          yield { type: "text_delta", delta: `滚动备忘：${body.includes("剧乙") ? "剧乙主线" : "剧甲主线"}` };
          return;
        }
        if (sys.includes("观影档案剧情整理器")) {
          const titleMatch = body.match(/作品：《([^》]+)》/);
          const anchorMatch = body.match(/位置：([^·\n]+)/);
          const anchorText = anchorMatch?.[1]?.trim() ?? "";
          plotSynthInputs.push({
            title: titleMatch?.[1] ?? "",
            anchorLabel: anchorText,
            snippets: body.split("\n").filter((l) => /^\d+\./.test(l)),
          });
          yield { type: "text_delta", delta: `汇总剧情(${titleMatch?.[1] ?? ""}-${anchorText}-${body.split("\n").filter((l) => /^\d+\./.test(l)).length}条)` };
          return;
        }
        seenDigestPrompts.push(body);
        yield { type: "text_delta", delta: `摘要：${body.includes("补看") ? "补看结尾线索" : body.includes("剧乙") ? "剧乙情节" : "剧甲情节"}_${seenDigestPrompts.length}` };
      },
    };

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      fetchImpl: mockFetch,
      cinemaInProcessBridge: createFakeInProcessBridge({ fetchImpl: mockFetch }),
      chatModel: makeMockChatModel([]),
      digestModel,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
    });

    try {
      const token = "review-fix-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-rf-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      runtime.config.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        relayEnabled: true,
        relayThreshold: 60,
      };
      runtime.config.hub = mergeHubConfig({
        ...runtime.config.hub,
        enabled: true,
        plotDelaySec: 0,
      });
      await saveConfig(dataDir, runtime.config);

      // 预建《剧甲》并仅手动补填链接（应只锁 urlEdited，不锁 appEdited）
      const itemA = runtime.hub.createItem({
        kind: "screen",
        title: "剧甲",
        createdBy: "user",
        autoEnrich: false,
      }).item;
      const patchUrl = await runtime.app.request(`/api/v1/hub/items/${itemA.id}`, {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ watchSource: { url: "https://example.com/drama-a" } }),
      });
      expect(patchUrl.status).toBe(200);

      // 开启独看并收割《剧甲》第 1 集（优酷）
      const startResp = await runtime.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ mode: "solo" }),
      });
      expect(startResp.status).toBe(200);
      const sessionId = ((await startResp.json()) as { session: { id: string } }).session.id;

      await runtime.tickCinemaRelay();
      // 仅补填链接不应锁住桌面应用锚点；换到 IINA 后自动更新 bundleId 并保留手填链接
      const ws1 = runtime.hub.getItemById(itemA.id)!.meta.watchSource!;
      expect(ws1.bundleId).toBe("com.youku.mac");
      expect(ws1.url).toBe("https://example.com/drama-a");
      expect(ws1.urlEdited).toBe(true);
      expect(ws1.appEdited).toBe(false);

      windowOwner = "IINA";
      windowBundleId = "com.colliderli.iina";
      subtitlesBuffered = 70;
      subtitlesTimeline = ["[18:00] 剧甲第一集发现密信"];
      clock.advance(5_000);
      await runtime.tickCinemaRelay();
      const ws2 = runtime.hub.getItemById(itemA.id)!.meta.watchSource!;
      expect(ws2.bundleId).toBe("com.colliderli.iina");
      expect(ws2.appName).toBe("IINA");
      expect(ws2.url).toBe("https://example.com/drama-a");
      // 独看收割第 2 段应自动读到第 1 段独看前情
      expect(seenDigestPrompts[1]).toContain("紧邻前几轮已记录摘要");

      // buildRuntimeContext 的「在读/在看」也必须排除独看影视
      const rtCtx = runtime.hub.buildRuntimeContext(0);
      expect(rtCtx.block).not.toContain("剧甲");

      // 显式手动锁定 bundleId 后，自动采集不再覆盖
      await runtime.app.request(`/api/v1/hub/items/${itemA.id}`, {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ watchSource: { appName: "手动播放器", bundleId: "com.custom.player" } }),
      });
      windowOwner = "VLC";
      windowBundleId = "org.videolan.vlc";
      subtitlesBuffered = 70;
      subtitlesTimeline = ["[22:00] 剧甲第一集继续推进"];
      clock.advance(5_000);
      await runtime.tickCinemaRelay();
      expect(runtime.hub.getItemById(itemA.id)!.meta.watchSource?.bundleId).toBe("com.custom.player");

      // 凑满 4 段独看摘要后，应触发 solo runningSynopsis 落盘
      subtitlesBuffered = 70;
      subtitlesTimeline = ["[30:00] 剧甲第一集高潮对峙"];
      clock.advance(5_000);
      await runtime.tickCinemaRelay();
      await new Promise((r) => setTimeout(r, 40));
      expect(seenSynopsisPrompts.length).toBeGreaterThanOrEqual(1);
      expect(runtime.cinema.getActiveSession()?.metadata.runningSynopsis).toContain("剧甲主线");

      // 同场跨剧切换：《剧甲》第1集 -> 《剧乙》第2集（且 paused=true + residual buffered=10）
      activeDrama = "剧乙";
      episodeTitle = "剧乙 第2集";
      progress = "02:00 / 45:00";
      isPaused = true;
      subtitlesBuffered = 10;
      subtitlesTimeline = ["[44:00] 剧甲第一集尾声补看镜头"];
      clock.advance(5_000);
      await runtime.tickCinemaRelay();
      await runtime.hub.flushBackgroundTasks();

      // 《剧甲》必须拿到自己的第 1 集剧情，且《剧乙》绝不能收到《剧甲》的片段
      const itemB = runtime.hub.findItemByTitle("screen", "剧乙")!;
      expect(itemB).not.toBeNull();
      const detailA = runtime.hub.getItemDetail(itemA.id, "user");
      expect(detailA.plots.some((p) => p.anchorLabel === "第 1 集")).toBe(true);
      expect(detailA.plots.find((p) => p.anchorLabel === "第 1 集")!.body).toContain("剧甲");
      const detailBBefore = runtime.hub.getItemDetail(itemB.id, "user");
      expect(detailBBefore.plots.length).toBe(0);

      // 恢复播放并收割《剧乙》第2集两段：先切到第3集触发首次合成，再回到第2集补看新片段并 end()，确认同集重合成更新！
      isPaused = false;
      subtitlesBuffered = 70;
      subtitlesTimeline = ["[10:00] 剧乙第二集开场冲突"];
      clock.advance(5_000);
      await runtime.tickCinemaRelay();
      // 跨剧后《剧乙》不应继承《剧甲》的 runningSynopsis
      expect(seenDigestPrompts[seenDigestPrompts.length - 1]).not.toContain("剧甲主线");

      episodeTitle = "剧乙 第3集";
      progress = "01:00 / 45:00";
      subtitlesBuffered = 0;
      subtitlesTimeline = [];
      clock.advance(5_000);
      await runtime.tickCinemaRelay();
      await runtime.hub.flushBackgroundTasks();
      const ep2CountBefore = runtime.hub
        .getItemDetail(itemB.id, "user")
        .plots.find((p) => p.anchorLabel === "第 2 集")!.body;
      expect(ep2CountBefore).toContain("剧乙-第 2 集-1条");

      // 回看第 2 集并补一段新内容后结束会话：应重新合成并覆盖（变为 2 条）
      episodeTitle = "剧乙 第2集";
      progress = "41:00 / 45:00";
      subtitlesBuffered = 70;
      subtitlesTimeline = ["[41:00] 剧乙第二集补看隐藏彩蛋"];
      clock.advance(5_000);
      await runtime.tickCinemaRelay();

      // 关窗探活应清空残留 windowOwner / windowBundleId
      hasWindow = false;
      await runtime.cinema.probeBridgeStatus();
      await runtime.app.request("/api/v1/activities/cinema/windows", {
        headers: makeAuthHeader(token),
      });
      await runtime.tickCinemaRelay();
      const endResp = await runtime.app.request("/api/v1/activities/cinema/end", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(endResp.status).toBe(200);
      await runtime.hub.flushBackgroundTasks();

      const detailBAfter = runtime.hub.getItemDetail(itemB.id, "user");
      const ep2After = detailBAfter.plots.find((p) => p.anchorLabel === "第 2 集")!;
      expect(ep2After.body).toContain("剧乙-第 2 集-2条");
      // 确认《剧甲》剧情没有混进《剧乙》
      expect(detailBAfter.plots.every((p) => !(p.body ?? "").includes("剧甲"))).toBe(true);

      // runningSynopsis 防穿越边界：严格 < beforeSeq（等于 runningSynopsisLastSeq 时不得返回备忘）
      const { event: boundaryEv } = runtime.events.append({
        sessionId: runtime.engine.getActiveSessionId(),
        role: "user",
        kind: "chat",
        activity: "cinema",
        content: "test",
        metadata: { cinemaSnapshot: { sessionId, title: "电影A" }, cinemaDigest: "边界轮摘要" },
      });
      runtime.db
        .query("UPDATE activity_sessions SET metadata = ? WHERE id = ?")
        .run(
          JSON.stringify({
            runningSynopsis: "包含边界轮的备忘",
            runningSynopsisLastSeq: boundaryEv.seq,
            runningSynopsisLastSoloSeq: 0,
            runningSynopsisDrama: "电影a",
          }),
          sessionId,
        );
      expect(
        loadCinemaPriorContext(runtime.db, {
          activitySessionId: sessionId,
          beforeSeq: boundaryEv.seq,
          currentTitle: "电影A",
        })?.runningSynopsis,
      ).toBeUndefined();
      // 电影 A -> 电影 B（均无显式集号）不得串入电影 A 的 runningSynopsis
      expect(
        loadCinemaPriorContext(runtime.db, {
          activitySessionId: sessionId,
          currentTitle: "电影B",
        })?.runningSynopsis,
      ).toBeUndefined();

      // maybeRefreshCinemaRunningSynopsis 应尊重调用方传入的更短 timeoutMs（不再强制抬高到 25s）
      let abortedByTimeout = false;
      const slowModel: ChatModelClient = {
        modelId: "slow-model",
        contextWindow: 32_000,
        async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 400);
            req.signal?.addEventListener("abort", () => {
              abortedByTimeout = true;
              clearTimeout(t);
              resolve();
            });
          });
          yield { type: "text_delta", delta: "should abort" };
        },
      };
      runtime.db
        .query("UPDATE activity_sessions SET status = 'active', metadata = ? WHERE id = ?")
        .run(JSON.stringify({ runningSynopsisLastSeq: 0, runningSynopsisLastSoloSeq: 0 }), sessionId);
      const t0 = Date.now();
      const timedOut = await maybeRefreshCinemaRunningSynopsis({
        db: runtime.db,
        digestModel: slowModel,
        activitySessionId: sessionId,
        title: "电影A",
        timeoutMs: 60,
        force: true,
      });
      expect(timedOut).toBeNull();
      expect(abortedByTimeout).toBe(true);
      expect(Date.now() - t0).toBeLessThan(350);
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});
