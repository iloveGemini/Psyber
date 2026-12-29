import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hashBearerToken } from "../src/api/app.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { DEFAULT_CINEMA_CONFIG, loadOrCreateConfig, saveConfig } from "../src/core/config.ts";
import {
  generateCinemaTurnDigest,
  isCinemaDigestSlotConfigured,
  shouldDigestCinemaSnapshot,
} from "../src/engine/digest.ts";
import { resolveByokSlot } from "../src/llm/router.ts";
import {
  CinemaActivityPlugin,
  type CinemaManagedProcess,
  type CinemaProcessSpawner,
} from "../src/extensions/cinema.ts";
import type { InProcessCoWatchBridge } from "../src/extensions/cinema/cowatch/in_process_bridge.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import type { ChatModelClient, ChatStreamChunk, ChatStreamRequest } from "../src/llm/client.ts";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeAuthHeader(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

describe("内置观影伴看插件（cinema · HTTP /pull 零延迟桥接、Tier 2 工具与防误结束巡检）", () => {
  test("开启/前置 /pull?clear=1 自动附带四宫格图与时间轴、跨轮不落盘 base64、切剧同步与停采联动", async () => {
    const dataDir = await makeTempDir("psyber-cinema-pull-");
    const clock = new VirtualClock(Date.parse("2026-11-28T02:00:00Z"), "Asia/Shanghai");
    const gridBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
    const gridB64 = Buffer.from(gridBytes).toString("base64");

    const bridgeCalls: string[] = [];
    let currentDrama = "测试剧甲";
    let currentProgress = "12:03 / 42:00";
    let hasGridOnPull = true;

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
            active_drama: currentDrama,
            episode_title: `${currentDrama} 第3集`,
            progress: currentProgress,
            content_mode: "drama",
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/pull") {
        return new Response(
          JSON.stringify({
            drama_name: currentDrama,
            content_mode: "drama",
            episode_title: `${currentDrama} 第3集`,
            latest_playback_progress: currentProgress,
            is_paused: false,
            grid_image_path: hasGridOnPull ? "/tmp/fake_grid.jpg" : "",
            characters: [{ name: "角色A" }],
            prompt_block: `<video_cowatch_context>\n正在观看：${currentDrama} 第3集 | 进度：${currentProgress}\n📍 画面 #1 (12:03)\n  「台词测试」\n</video_cowatch_context>`,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/grid.jpg") {
        return new Response(gridBytes, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      if (url.pathname === "/windows") {
        return new Response(
          JSON.stringify({
            windows: [{ window_id: 2026, owner: "IINA", title: "测试剧乙 第1集" }],
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/select_window") {
        currentDrama = "测试剧乙";
        return new Response(
          JSON.stringify({ success: true, active_drama: currentDrama }),
          { status: 200 },
        );
      }
      if (url.pathname === "/set_mode") {
        const mode = url.searchParams.get("mode") ?? "auto";
        return new Response(
          JSON.stringify({ success: true, content_mode: mode, content_mode_override: mode }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const seenToolLists: string[][] = [];
    const seenUserImagesPerTurn: number[] = [];
    const seenUserTextsPerTurn: string[] = [];
    const seenHistoryHasLeakedBase64: boolean[] = [];

    const mockModel: ChatModelClient = {
      modelId: "mock-vision-chat",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        seenToolLists.push(req.tools.map((t) => t.name));
        const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
        const priorMessages = req.messages.slice(0, -1);
        seenHistoryHasLeakedBase64.push(JSON.stringify(priorMessages).includes(gridB64));
        if (lastUser && lastUser.role === "user") {
          if (Array.isArray(lastUser.content)) {
            const imgs = lastUser.content.filter((p) => p.type === "image");
            const txt = lastUser.content
              .filter((p) => p.type === "text")
              .map((p) => (p.type === "text" ? p.text : ""))
              .join("\n");
            seenUserImagesPerTurn.push(imgs.length);
            seenUserTextsPerTurn.push(txt);
          } else {
            seenUserImagesPerTurn.push(0);
            seenUserTextsPerTurn.push(lastUser.content);
          }
        }
        yield { type: "text_delta", delta: `收到了，当前看的是 ${currentDrama}` };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      fetchImpl: mockFetch,
      startHeartbeatTimer: false,
    });

    try {
      const token = "psb_cinema_test_1";
      rt.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      // 1. 探测活动状态与采集源连通性
      const probeRes = await rt.app.request("/api/v1/activities", {
        headers: makeAuthHeader(token),
      });
      expect(probeRes.status).toBe(200);
      const probeJson = (await probeRes.json()) as {
        activeSession: unknown;
        cinema: { reachable: boolean; health?: { active_drama?: string } };
      };
      expect(probeJson.activeSession).toBeNull();
      expect(probeJson.cinema.reachable).toBe(true);
      expect(probeJson.cinema.health?.active_drama).toBe("测试剧甲");

      // 2. 开启观影（自动 /resume + 探测剧名），重复开启返 409
      const sseEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
      const unsub = rt.sse.subscribe((frame) => {
        sseEvents.push({ event: frame.event, data: (frame.data ?? {}) as Record<string, unknown> });
      });

      const startRes = await rt.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(startRes.status).toBe(200);
      const startJson = (await startRes.json()) as {
        session: { id: string; slug: string; title: string; status: string };
      };
      expect(startJson.session.slug).toBe("cinema");
      expect(startJson.session.title).toBe("测试剧甲");
      expect(bridgeCalls).toContain("/resume");

      const dupStartRes = await rt.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(dupStartRes.status).toBe(409);

      // 3. 代理四宫格预览、窗口列举/切换与模式切换
      const gridRes = await rt.app.request("/api/v1/activities/cinema/grid", {
        headers: makeAuthHeader(token),
      });
      expect(gridRes.status).toBe(200);
      expect(gridRes.headers.get("content-type")).toBe("image/jpeg");

      const winsRes = await rt.app.request("/api/v1/activities/cinema/windows", {
        headers: makeAuthHeader(token),
      });
      expect(winsRes.status).toBe(200);
      const winsJson = (await winsRes.json()) as { windows: Array<{ window_id: number }> };
      expect(winsJson.windows[0]?.window_id).toBe(2026);

      const selRes = await rt.app.request("/api/v1/activities/cinema/window", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ windowId: 2026 }),
      });
      expect(selRes.status).toBe(200);
      expect(rt.cinema.getActiveSession()?.title).toBe("测试剧乙");

      const modeRes = await rt.app.request("/api/v1/activities/cinema/mode", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ mode: "variety" }),
      });
      expect(modeRes.status).toBe(200);

      // 4. 第一轮发消息：零工具轮次前置注入四宫格图 + <video_cowatch_context>；不污染 Tier 1 tools[]
      const turn1 = await rt.engine.runTurn({ mode: "chat", userText: "这段也太好笑了" });
      expect(turn1.error).toBeUndefined();
      expect(bridgeCalls).toContain("/pull?clear=1");
      expect(seenUserImagesPerTurn[0]).toBe(1);
      expect(seenUserTextsPerTurn[0]).toContain("<active_activity");
      expect(seenUserTextsPerTurn[0]).toContain("<video_cowatch_context>");
      expect(seenToolLists[0]?.every((t) => !t.startsWith("cinema."))).toBe(true);

      // 5. 第二轮发消息（无新图）：确认历史消息绝不残留上一轮四宫格 base64，SQLite events 也绝不存 base64
      hasGridOnPull = false;
      currentProgress = "14:20 / 42:00";
      const turn2 = await rt.engine.runTurn({ mode: "chat", userText: "后来怎么了" });
      expect(turn2.error).toBeUndefined();
      expect(seenUserImagesPerTurn[1]).toBe(0);
      expect(seenHistoryHasLeakedBase64[1]).toBe(false);
      expect(JSON.stringify(rt.events.listHistory({ limit: 20 }).items)).not.toContain(gridB64);

      // 6. 结束观影：联动 /pause 并广播 activity.updated(session=null)
      const endRes = await rt.app.request("/api/v1/activities/cinema/end", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ reason: "user_ended" }),
      });
      expect(endRes.status).toBe(200);
      expect(bridgeCalls).toContain("/pause");
      expect(rt.cinema.getActiveSession()).toBeNull();
      expect(sseEvents.some((e) => e.event === "activity.updated" && e.data.session === null)).toBe(true);
      unsub();

      // 7. 设置页 PATCH cinema 配置校验与持久化
      const settingsPatch = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          cinema: { bridgeUrl: "http://127.0.0.1:19999", timeoutMs: 3000, syncPauseResume: false },
        }),
      });
      expect(settingsPatch.status).toBe(200);
      const settingsJson = (await settingsPatch.json()) as {
        settings: {
          cinema: {
            bridgeUrl: string;
            timeoutMs: number;
            syncPauseResume: boolean;
            autoStart: boolean;
            command: string;
            args: string[];
            startTimeoutMs: number;
            stopOnEnd: boolean;
            audioRewindEnabled: boolean;
            relayEnabled: boolean;
            relayPollIntervalSec: number;
            relayGridFrames: number;
            relayThreshold: number;
            relayMaxChars: number;
            proactiveCommentEnabled: boolean;
            proactiveCooldownMin: number;
          };
        };
      };
      expect(settingsJson.settings.cinema).toEqual({
        bridgeUrl: "http://127.0.0.1:19999",
        timeoutMs: 3000,
        syncPauseResume: false,
        autoStart: true,
        command: "cowatch",
        args: ["serve"],
        startTimeoutMs: 8000,
        stopOnEnd: true,
        audioRewindEnabled: true,
        relayEnabled: true,
        relayPollIntervalSec: 10,
        relayGridFrames: 9,
        relayThreshold: 75,
        relayMaxChars: 3600,
        proactiveCommentEnabled: false,
        proactiveCooldownMin: 2,
      });
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("观影 Tier 2 工具（save_character / get_frame_at 临时带图）、采集离线降级与心跳防误结束巡检", async () => {
    const dataDir = await makeTempDir("psyber-cinema-tools-");
    const clock = new VirtualClock(Date.parse("2026-11-28T03:00:00Z"), "Asia/Shanghai");
    const lookbackImgPath = path.join(dataDir, "lookback_frame.jpg");
    const lookbackBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7, 6]);
    const lookbackB64 = Buffer.from(lookbackBytes).toString("base64");
    await fs.writeFile(lookbackImgPath, lookbackBytes);

    let bridgeOffline = false;
    const savedChars: string[] = [];

    const mockFetch: typeof fetch = (async (input) => {
      if (bridgeOffline) {
        throw new Error("ECONNREFUSED");
      }
      const url = new URL(String(input));
      if (url.pathname === "/resume" || url.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({ ok: true, active_drama: "悬疑剧", progress: "20:10 / 45:00" }),
          { status: 200 },
        );
      }
      if (url.pathname === "/pull") {
        return new Response(
          JSON.stringify({
            drama_name: "悬疑剧",
            episode_title: "悬疑剧 第5集",
            latest_playback_progress: "20:10 / 45:00",
            grid_image_path: "",
            prompt_block: "<video_cowatch_context>\n[20:05] ⚡ 纯画面镜头切换\n</video_cowatch_context>",
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/characters") {
        return new Response(
          JSON.stringify({ ok: true, drama: "悬疑剧", characters: [] }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/characters/preview_crop") {
        return new Response(
          JSON.stringify({
            ok: true,
            drama: "悬疑剧",
            preview_id: "prev_detective_1",
            preview_url: "/api/preview_avatar?id=prev_detective_1",
            source_progress: "20:08",
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/preview_avatar") {
        return new Response(lookbackBytes, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      if (url.pathname === "/api/characters/commit_crop") {
        const body = (await (input instanceof Request ? input.json() : Promise.resolve({}))) as Record<string, unknown>;
        savedChars.push(String(body.name ?? ""));
        return new Response(JSON.stringify({ ok: true, character: { name: body.name } }), { status: 200 });
      }
      if (url.pathname === "/api/characters/discard_preview") {
        return new Response(JSON.stringify({ ok: true, removed: true }), { status: 200 });
      }
      if (url.pathname === "/save_character") {
        const name = url.searchParams.get("name") ?? "";
        savedChars.push(name);
        return new Response(JSON.stringify({ ok: true, name, avatar_cropped: true }), { status: 200 });
      }
      if (url.pathname === "/frame_at") {
        return new Response(
          JSON.stringify({
            ok: true,
            summary: "已回看 20:05 历史帧",
            image_path: lookbackImgPath,
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    let callCount = 0;
    let sawLookbackImageInToolResult = false;
    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        callCount += 1;
        if (callCount === 1) {
          yield {
            type: "tool_call",
            id: "tc_save_char",
            name: "tool_call",
            args: {
              name: "cinema.save_character",
              arguments: { name: "侦探甲", from_panel: 2, visual_traits: "风衣、眼镜" },
            },
          };
          return;
        }
        if (callCount === 2) {
          yield {
            type: "tool_call",
            id: "tc_frame_at",
            name: "tool_call",
            args: { name: "cinema.get_frame_at", arguments: { progress: "20:05", count: 2 } },
          };
          return;
        }
        if (callCount === 3) {
          const lastTool = [...req.messages].reverse().find((m) => m.role === "toolResult");
          if (
            lastTool?.role === "toolResult" &&
            lastTool.images?.some((img) => img.data === lookbackB64)
          ) {
            sawLookbackImageInToolResult = true;
          }
          yield { type: "text_delta", delta: "记下角色也回看到刚才那帧了" };
          return;
        }
        yield { type: "text_delta", delta: "采集断了也能正常聊" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      fetchImpl: mockFetch,
      startHeartbeatTimer: false,
    });

    try {
      const started = await rt.cinema.start();
      expect(started.ok).toBe(true);

      // 1. 工具链路：save_character 新角色抠图进入待确认提案（不直接覆盖角色表）+ get_frame_at 临时图片送入模型并落媒体仓供前端回看胶囊渲染
      const toolProgressEvents: Array<{ name?: string; label?: string; status?: string; previewImageUrl?: string }> = [];
      const turn1 = await rt.engine.runTurn({
        mode: "chat",
        userText: "记住第2格是侦探甲，再帮我回看20:05",
        callbacks: {
          onToolProgress: (ev) => toolProgressEvents.push(ev),
        },
      });
      expect(turn1.error).toBeUndefined();
      expect(savedChars).toEqual([]);
      const proposals = rt.cinema.listProposals();
      expect(proposals.length).toBe(1);
      expect(proposals[0]?.name).toBe("侦探甲");
      expect(proposals[0]?.kind).toBe("create");
      expect(proposals[0]?.previewId).toBe("prev_detective_1");
      expect(sawLookbackImageInToolResult).toBe(true);
      expect(JSON.stringify(rt.events.listHistory({ limit: 20 }).items)).not.toContain(lookbackB64);

      const frameRunningEv = toolProgressEvents.find(
        (e) => e.name === "cinema.get_frame_at" && e.status === "running",
      );
      expect(frameRunningEv?.label).toBe("回看 20:05 画面");
      const frameDoneEv = toolProgressEvents.find(
        (e) => e.name === "cinema.get_frame_at" && e.status === "done",
      );
      expect(frameDoneEv?.label).toBe("回看 20:05 画面");
      expect(frameDoneEv?.previewImageUrl).toMatch(/^\/api\/v1\/media\/[a-f0-9]+$/);
      const persistedToolSummary = (turn1.message?.metadata?.toolSummary ?? []) as Array<{
        name?: string;
        label?: string;
        previewImageUrl?: string;
      }>;
      const persistedFrameTool = persistedToolSummary.find((t) => t.name === "cinema.get_frame_at");
      expect(persistedFrameTool?.label).toBe("回看 20:05 画面");
      expect(persistedFrameTool?.previewImageUrl).toBe(frameDoneEv?.previewImageUrl);
      const savedHash = frameDoneEv!.previewImageUrl!.replace("/api/v1/media/", "");
      const mediaAsset = await rt.media.readForLlm(savedHash);
      expect(mediaAsset?.mimeType).toBe("image/jpeg");
      expect(mediaAsset?.base64).toBe(lookbackB64);

      // 2. 采集服务宕机：安全降级不阻塞主对话
      bridgeOffline = true;
      const turn2 = await rt.engine.runTurn({ mode: "chat", userText: "采集停了还能说话吗" });
      expect(turn2.error).toBeUndefined();
      expect(turn2.text).toBe("采集断了也能正常聊");

      // 3. 防误结束巡检：35 分钟未互动转 stale；4 小时未互动自动软结束
      clock.advance(35 * 60_000);
      await rt.tickHeartbeat();
      expect(rt.cinema.getActiveSession()?.status).toBe("stale");

      clock.advance(4 * 60 * 60_000);
      await rt.tickHeartbeat();
      expect(rt.cinema.getActiveSession()).toBeNull();
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("开伴看自动拉起本地采集服务、stopOnEnd 清理、复用外部进程与早退降级", async () => {
    const dataDir = await makeTempDir("psyber-cinema-autostart-");
    const cwdDir = await makeTempDir("psyber-cowatch-cwd-");
    const clock = new VirtualClock(Date.parse("2026-11-29T12:00:00Z"), "Asia/Shanghai");

    let bridgeAlive = false;
    let bridgeActive = false;
    let earlyExitMode = false;
    const bridgeCalls: string[] = [];
    const spawnCalls: Array<{
      command: string;
      args: string[];
      cwd?: string;
      env: Record<string, string>;
      signals: string[];
    }> = [];

    const mockFetch: typeof fetch = (async (input) => {
      if (!bridgeAlive) {
        throw new Error("ECONNREFUSED");
      }
      const url = new URL(String(input));
      bridgeCalls.push(url.pathname);
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: bridgeActive,
            active_drama: "自动拉起测试剧",
            progress: "01:20 / 40:00",
            content_mode: "drama",
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/resume") {
        bridgeActive = true;
        return new Response(JSON.stringify({ ok: true, cowatch: true }), { status: 200 });
      }
      if (url.pathname === "/pause") {
        bridgeActive = false;
        return new Response(JSON.stringify({ ok: true, cowatch: false }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const spawner: CinemaProcessSpawner = (opts) => {
      const record = {
        command: opts.command,
        args: [...opts.args],
        cwd: opts.cwd,
        env: { ...opts.env },
        signals: [] as string[],
      };
      spawnCalls.push(record);

      let resolveExited!: (code: number | null) => void;
      const exited = new Promise<number | null>((resolve) => {
        resolveExited = resolve;
      });

      if (earlyExitMode) {
        const stderr = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("Traceback...\nModuleNotFoundError: No module named 'cowatch'\n"));
            controller.close();
          },
        });
        setTimeout(() => resolveExited(1), 10);
        const proc: CinemaManagedProcess = {
          pid: 9001,
          exited,
          stderr,
          kill: (sig) => {
            record.signals.push(String(sig ?? "SIGTERM"));
            resolveExited(0);
          },
        };
        return proc;
      }

      // 模拟短暂启动延迟后绑定端口就绪
      setTimeout(() => {
        bridgeAlive = true;
      }, 25);

      const proc: CinemaManagedProcess = {
        pid: 9000 + spawnCalls.length,
        exited,
        kill: (sig) => {
          record.signals.push(String(sig ?? "SIGTERM"));
          bridgeAlive = false;
          bridgeActive = false;
          resolveExited(0);
        },
      };
      return proc;
    };

    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(): AsyncIterable<ChatStreamChunk> {
        yield { type: "text_delta", delta: "ok" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      fetchImpl: mockFetch,
      cinemaProcessSpawner: spawner,
      cinemaStartPollIntervalMs: 15,
      cinemaKillGraceMs: 50,
      startHeartbeatTimer: false,
    });

    try {
      const token = "psb_cinema_auto_1";
      rt.config.auth.devices.push({
        deviceId: "dev-auto-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      // 配置相对命令与 cwd，验证自动按 cwd 解析且注入端口环境变量
      const cfgPatch = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          cinema: {
            bridgeUrl: "http://127.0.0.1:18899",
            autoStart: true,
            command: ".venv/bin/python",
            args: ["-u", "-m", "cowatch.cli", "serve"],
            cwd: cwdDir,
            startTimeoutMs: 2000,
            stopOnEnd: true,
          },
        }),
      });
      expect(cfgPatch.status).toBe(200);

      // 非法配置拦截验证
      const badPatch = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          cinema: { startTimeoutMs: 500 },
        }),
      });
      expect(badPatch.status).toBe(400);

      // 1. 探测尚未启动时应展示 canAutoStart=true
      const actBefore = await rt.app.request("/api/v1/activities", {
        headers: makeAuthHeader(token),
      });
      expect(actBefore.status).toBe(200);
      const actBeforeJson = (await actBefore.json()) as {
        cinema: { reachable: boolean; autoStart: boolean; canAutoStart: boolean; managedByServer: boolean };
      };
      expect(actBeforeJson.cinema.reachable).toBe(false);
      expect(actBeforeJson.cinema.autoStart).toBe(true);
      expect(actBeforeJson.cinema.canAutoStart).toBe(true);
      expect(actBeforeJson.cinema.managedByServer).toBe(false);

      // 2. 开启伴看：自动拉起、等 /health 就绪、再 /resume、识别剧名
      const startRes = await rt.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(startRes.status).toBe(200);
      const startJson = (await startRes.json()) as {
        session: { title: string; metadata: Record<string, unknown> };
        bridge: { reachable: boolean; managedByServer: boolean; health?: { cowatch?: boolean } };
      };
      expect(spawnCalls).toHaveLength(1);
      expect(spawnCalls[0]?.command).toBe(path.join(cwdDir, ".venv/bin/python"));
      expect(spawnCalls[0]?.args).toEqual(["-u", "-m", "cowatch.cli", "serve"]);
      expect(spawnCalls[0]?.cwd).toBe(path.resolve(cwdDir));
      expect(spawnCalls[0]?.env.COWATCH_HOST).toBe("127.0.0.1");
      expect(spawnCalls[0]?.env.COWATCH_PORT).toBe("18899");
      expect(startJson.bridge.reachable).toBe(true);
      expect(startJson.bridge.managedByServer).toBe(true);
      expect(startJson.bridge.health?.cowatch).toBe(true);
      expect(startJson.session.title).toBe("自动拉起测试剧");
      expect(rt.cinema.hasManagedProcess()).toBe(true);

      // 3. stopOnEnd=true：结束伴看直接 SIGTERM 关闭自起进程
      const endRes = await rt.app.request("/api/v1/activities/cinema/end", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ reason: "user_ended" }),
      });
      expect(endRes.status).toBe(200);
      expect(spawnCalls[0]?.signals).toEqual(["SIGTERM"]);
      expect(rt.cinema.hasManagedProcess()).toBe(false);
      expect(bridgeAlive).toBe(false);

      // 4. stopOnEnd=false：结束只 /pause 保留热进程，由 runtime.stop() 最终清理
      await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ cinema: { stopOnEnd: false } }),
      });
      const start2 = await rt.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(start2.status).toBe(200);
      expect(spawnCalls).toHaveLength(2);

      bridgeCalls.length = 0;
      await rt.app.request("/api/v1/activities/cinema/end", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ reason: "user_ended" }),
      });
      expect(spawnCalls[1]?.signals).toEqual([]);
      expect(bridgeCalls).toContain("/pause");
      expect(rt.cinema.hasManagedProcess()).toBe(true);

      // 模拟外部已运行的采集服务：先人工清理，再置 bridgeAlive=true，不应再触发 spawn 也不得误杀
      await rt.cinema.stopManagedBridge();
      expect(spawnCalls[1]?.signals).toEqual(["SIGTERM"]);
      bridgeAlive = true;
      bridgeActive = false;
      const startExternal = await rt.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(startExternal.status).toBe(200);
      expect(spawnCalls).toHaveLength(2);
      expect(rt.cinema.hasManagedProcess()).toBe(false);
      await rt.app.request("/api/v1/activities/cinema/end", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ reason: "user_ended" }),
      });
      expect(bridgeAlive).toBe(true);

      // 5. 早退降级：命令退出码非 0 时快速降级为纯对话伴看并附可读错误
      bridgeAlive = false;
      earlyExitMode = true;
      const startFail = await rt.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ title: "纯聊兜底" }),
      });
      expect(startFail.status).toBe(200);
      const failJson = (await startFail.json()) as {
        session: { title: string; metadata: Record<string, unknown> };
        bridge: { reachable: boolean; error?: string };
      };
      expect(failJson.session.title).toBe("纯聊兜底");
      expect(failJson.session.metadata.bridgeConnected).toBe(false);
      expect(failJson.bridge.reachable).toBe(false);
      expect(failJson.bridge.error).toContain("退出码 1");
      expect(failJson.bridge.error).toContain("ModuleNotFoundError");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
      await fs.rm(cwdDir, { recursive: true, force: true });
    }
  });

  test("回归：取消/停机不落僵尸会话与孤儿进程、stopOnEnd=false 换端口重拉、秒退延迟 stderr 排空", async () => {
    const dataDir = await makeTempDir("psyber-cinema-races-");
    const cwdDir = await makeTempDir("psyber-cowatch-race-cwd-");
    const clock = new VirtualClock(Date.parse("2026-11-29T13:00:00Z"), "Asia/Shanghai");

    let activeBridgePort: string | null = null;
    let mode: "slow_ready" | "instant_exit_delayed_stderr" | "never_ready" = "slow_ready";
    const spawned: Array<{ port: string; signals: string[] }> = [];

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      const reqPort = url.port || "80";
      if (!activeBridgePort || activeBridgePort !== reqPort) {
        throw new Error("ECONNREFUSED");
      }
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({ ok: true, cowatch: true, active_drama: `端口${reqPort}剧` }),
          { status: 200 },
        );
      }
      if (url.pathname === "/resume" || url.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const spawner: CinemaProcessSpawner = (opts) => {
      const port = opts.env.COWATCH_PORT ?? "";
      const rec = { port, signals: [] as string[] };
      spawned.push(rec);

      let resolveExited!: (code: number | null) => void;
      const exited = new Promise<number | null>((resolve) => {
        resolveExited = resolve;
      });

      if (mode === "instant_exit_delayed_stderr") {
        // 进程 0ms 立刻退出，stderr 延迟 20ms 才到达，验证 drainManagedStderr 能兜住
        const stderr = new ReadableStream<Uint8Array>({
          start(controller) {
            setTimeout(() => {
              controller.enqueue(new TextEncoder().encode("ImportError: delayed stderr detail\n"));
              controller.close();
            }, 20);
          },
        });
        resolveExited(2);
        return {
          pid: 9500 + spawned.length,
          exited,
          stderr,
          kill: (sig) => rec.signals.push(String(sig ?? "SIGTERM")),
        };
      }

      if (mode === "slow_ready") {
        setTimeout(() => {
          activeBridgePort = port;
        }, 20);
      }

      return {
        pid: 9500 + spawned.length,
        exited,
        kill: (sig) => {
          rec.signals.push(String(sig ?? "SIGTERM"));
          if (activeBridgePort === port) activeBridgePort = null;
          resolveExited(0);
        },
      };
    };

    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(): AsyncIterable<ChatStreamChunk> {
        yield { type: "text_delta", delta: "ok" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      fetchImpl: mockFetch,
      cinemaProcessSpawner: spawner,
      cinemaStartPollIntervalMs: 15,
      cinemaKillGraceMs: 50,
      startHeartbeatTimer: false,
    });

    try {
      rt.config.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        bridgeUrl: "http://127.0.0.1:18891",
        timeoutMs: 1500,
        syncPauseResume: true,
        autoStart: true,
        command: "cowatch",
        args: ["serve"],
        cwd: cwdDir,
        startTimeoutMs: 2000,
        stopOnEnd: false,
      };
      await saveConfig(dataDir, rt.config);

      // 1. stopOnEnd=false 保留旧端口热进程后，修改 bridgeUrl 到新端口应清掉旧进程并立即重拉新端口
      const s1 = await rt.cinema.start();
      expect(s1.ok).toBe(true);
      expect(spawned).toHaveLength(1);
      expect(spawned[0]?.port).toBe("18891");
      await rt.cinema.end();
      expect(rt.cinema.hasManagedProcess()).toBe(true);
      expect(spawned[0]?.signals).toEqual([]);

      rt.config.cinema = {
        ...rt.config.cinema,
        bridgeUrl: "http://127.0.0.1:18892",
      };
      const s2 = await rt.cinema.start();
      expect(s2.ok).toBe(true);
      if (s2.ok) {
        expect(s2.bridge.reachable).toBe(true);
        expect(s2.session.title).toBe("端口18892剧");
      }
      expect(spawned[0]?.signals).toEqual(["SIGTERM"]);
      expect(spawned).toHaveLength(2);
      expect(spawned[1]?.port).toBe("18892");
      await rt.cinema.end();
      await rt.cinema.stopManagedBridge();

      // 2. 秒退延迟 stderr：即使 exited 立刻 resolve，仍应等管道排空拿到完整错误摘要
      mode = "instant_exit_delayed_stderr";
      activeBridgePort = null;
      const s3 = await rt.cinema.start({ title: "秒退兜底" });
      expect(s3.ok).toBe(true);
      if (s3.ok) {
        expect(s3.bridge.reachable).toBe(false);
        expect(s3.bridge.error).toContain("退出码 2");
        expect(s3.bridge.error).toContain("ImportError: delayed stderr detail");
      }
      await rt.cinema.end();

      // 3. 客户端中途取消：返回 START_ABORTED，不写僵尸会话、不留孤儿进程
      mode = "never_ready";
      activeBridgePort = null;
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30);
      const s4 = await rt.cinema.start({ signal: ac.signal });
      expect(s4.ok).toBe(false);
      if (!s4.ok) {
        expect(s4.code).toBe("START_ABORTED");
      }
      expect(rt.cinema.getActiveSession()).toBeNull();
      expect(rt.cinema.hasManagedProcess()).toBe(false);

      // 4. 停机中止：stopManagedBridge({ shutdown: true }) 后启动直接返回 START_ABORTED 且不再拉起新进程
      const beforeShutdownSpawns = spawned.length;
      await rt.cinema.stopManagedBridge({ shutdown: true });
      const s5 = await rt.cinema.start();
      expect(s5.ok).toBe(false);
      if (!s5.ok) {
        expect(s5.code).toBe("START_ABORTED");
      }
      expect(spawned.length).toBe(beforeShutdownSpawns);
      expect(rt.cinema.getActiveSession()).toBeNull();
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
      await fs.rm(cwdDir, { recursive: true, force: true });
    }
  });

  test("观影卡快照：发消息自动落盘四宫格与时间轴、SSE 推送 message.updated、连发无变化标记 reusedGrid 且不回灌模型历史", async () => {
    const dataDir = await makeTempDir("psyber-cinema-snapshot-");
    const clock = new VirtualClock(Date.parse("2026-11-29T14:00:00Z"), "Asia/Shanghai");
    const gridBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 11, 22, 33, 44, 55, 66]);
    const gridB64 = Buffer.from(gridBytes).toString("base64");

    let pullCount = 0;
    let bridgeOffline = false;

    const mockFetch: typeof fetch = (async (input) => {
      if (bridgeOffline) throw new Error("ECONNREFUSED");
      const url = new URL(String(input));
      if (url.pathname === "/resume" || url.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: true,
            active_drama: "观影卡测试剧",
            episode_title: "观影卡测试剧 第2集",
            progress: "08:15 / 45:00",
            content_mode: "drama",
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/pull") {
        pullCount += 1;
        const isSecondNoChange = pullCount === 2;
        return new Response(
          JSON.stringify({
            drama_name: "观影卡测试剧",
            episode_title: "观影卡测试剧 第2集",
            content_mode: "drama",
            latest_playback_progress: isSecondNoChange ? "08:16 / 45:00" : "08:15 / 45:00",
            is_paused: false,
            grid_image_path: "/tmp/grid_snap.jpg",
            characters: [{ name: "主角甲" }, { name: "主角乙" }],
            subtitles_timeline: isSecondNoChange ? [] : ["[08:10] 你怎么在这里？", "[08:14] 别回头。"],
            scene_texts_timeline: isSecondNoChange ? [] : ["[08:12] 地下档案室"],
            weaved_timeline: isSecondNoChange
              ? ["📍 画面 #1 (08:15) · 抽帧"]
              : ["📍 画面 #1 (08:10)", "[08:10] 「你怎么在这里？」", "[08:12] [📜] 「地下档案室」", "[08:14] 「别回头。」"],
            prompt_block: isSecondNoChange
              ? "<video_cowatch_context>\n正在观看：观影卡测试剧 第2集 | 进度：08:16 / 45:00\n📍 画面 #1 (08:15) · 抽帧\n</video_cowatch_context>"
              : "<video_cowatch_context>\n正在观看：观影卡测试剧 第2集 | 进度：08:15 / 45:00\n📍 画面 #1 (08:10)\n[08:10] 「你怎么在这里？」\n</video_cowatch_context>",
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/grid.jpg") {
        return new Response(gridBytes, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const historySnapshotsInLlm: string[] = [];
    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        const prior = req.messages.slice(0, -1);
        historySnapshotsInLlm.push(JSON.stringify(prior));
        yield { type: "text_delta", delta: "看到了！" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      fetchImpl: mockFetch,
      startHeartbeatTimer: false,
    });

    try {
      const token = "psb_cinema_snap_1";
      rt.config.auth.devices.push({
        deviceId: "dev-snap-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      const started = await rt.cinema.start();
      expect(started.ok).toBe(true);

      const sseUpdates: Array<{ action?: string; message?: Record<string, unknown> }> = [];
      const unsub = rt.sse.subscribe((frame) => {
        if (frame.event === "message.updated") {
          sseUpdates.push((frame.data ?? {}) as { action?: string; message?: Record<string, unknown> });
        }
      });

      // 1. 第一条消息：应生成完整 cinemaSnapshot、将四宫格落盘至 MediaStore 并广播 SSE
      const send1 = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ content: "哇这幕好紧张" }),
      });
      expect(send1.status).toBe(202);
      await rt.engine.waitForTurnIdle();

      const snapUpdate1 = sseUpdates.find((u) => u.action === "cinema_snapshot");
      expect(snapUpdate1).toBeDefined();
      const snap1 = snapUpdate1?.message?.cinemaSnapshot as Record<string, unknown>;
      expect(snap1.title).toBe("观影卡测试剧");
      expect(snap1.episodeTitle).toBe("观影卡测试剧 第2集");
      expect(snap1.progress).toBe("08:15 / 45:00");
      expect(snap1.bridgeConnected).toBe(true);
      expect(snap1.subtitlesCount).toBe(2);
      expect(snap1.sceneTextsCount).toBe(1);
      expect(snap1.charactersCount).toBe(2);
      expect(snap1.reusedGrid).toBeUndefined();
      expect(typeof snap1.gridMediaHash).toBe("string");
      expect(snap1.gridMediaUrl).toBe(`/api/v1/media/${snap1.gridMediaHash}`);
      expect(Array.isArray(snap1.weavedTimeline)).toBe(true);
      expect((snap1.weavedTimeline as string[]).length).toBe(4);

      // 四宫格图片应可通过 /api/v1/media/<hash> 拉取
      const mediaRes = await rt.app.request(String(snap1.gridMediaUrl), {
        headers: makeAuthHeader(token),
      });
      expect(mediaRes.status).toBe(200);
      expect(mediaRes.headers.get("content-type")).toBe("image/jpeg");

      // 2. 第二条连发消息（同图且无新台词）：应标记 reusedGrid=true，且第一条消息的快照绝不回灌进模型历史
      const send2 = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ content: "快看快看" }),
      });
      expect(send2.status).toBe(202);
      await rt.engine.waitForTurnIdle();

      const snapUpdates = sseUpdates.filter((u) => u.action === "cinema_snapshot");
      expect(snapUpdates.length).toBe(2);
      const snap2 = snapUpdates[1]?.message?.cinemaSnapshot as Record<string, unknown>;
      expect(snap2.reusedGrid).toBe(true);
      expect(snap2.gridMediaHash).toBe(snap1.gridMediaHash);
      // 严守 Prompt Cache：第二轮 LLM 历史消息中绝不含第一轮的四宫格 base64 或 cinemaSnapshot
      expect(historySnapshotsInLlm[1]).not.toContain(gridB64);
      expect(historySnapshotsInLlm[1]).not.toContain("cinemaSnapshot");
      expect(historySnapshotsInLlm[1]).not.toContain("地下档案室");

      // 3. 第三条消息在采集离线时发送：应落盘 bridgeConnected=false 与可读 bridgeNote
      bridgeOffline = true;
      const send3 = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ content: "刚才卡了吗" }),
      });
      expect(send3.status).toBe(202);
      await rt.engine.waitForTurnIdle();

      const histRes = await rt.app.request("/api/v1/chat/history?limit=20", {
        headers: makeAuthHeader(token),
      });
      expect(histRes.status).toBe(200);
      const histJson = (await histRes.json()) as {
        items: Array<{ role: string; content: string; cinemaSnapshot?: Record<string, unknown> }>;
      };
      const userItems = histJson.items.filter((i) => i.role === "user");
      expect(userItems.length).toBe(3);
      expect(userItems[0]?.cinemaSnapshot?.gridMediaHash).toBe(snap1.gridMediaHash);
      expect(userItems[1]?.cinemaSnapshot?.reusedGrid).toBe(true);
      expect(userItems[2]?.cinemaSnapshot?.bridgeConnected).toBe(false);
      expect(String(userItems[2]?.cinemaSnapshot?.bridgeNote ?? "")).toContain("不可达");

      unsub();
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("第 1 层静默防溢出接力：达水位自动 /pull?clear=1 经 digest 摘要落库 cinema_relay、不刷新心跳、前端隐藏而历史/检索可见、切剧重置计数", async () => {
    const dataDir = await makeTempDir("psyber-cinema-relay-l1-");
    const clock = new VirtualClock(Date.parse("2026-11-29T06:00:00Z"), "Asia/Shanghai"); // 14:00
    const gridBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 21, 22, 23, 24]);

    let subtitlesBuffered = 30;
    let isPaused = false;
    let activeDrama = "接力测试剧";
    let progress = "10:00 / 45:00";
    let pullSeq = 0;
    const pullCalls: string[] = [];
    const seenChatUserTexts: string[] = [];
    const seenChatHistories: string[][] = [];
    const digestPrompts: string[] = [];
    const digestImageCounts: number[] = [];

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/resume" || url.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: true,
            active_drama: activeDrama,
            episode_title: `${activeDrama} 第1集`,
            progress,
            content_mode: "drama",
            is_paused: isPaused,
            subtitles_buffered: subtitlesBuffered,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/pull") {
        pullSeq += 1;
        pullCalls.push(`${url.pathname}${url.search}`);
        if (url.searchParams.get("clear") === "1") {
          subtitlesBuffered = 0;
        }
        const pad = "这是一段较长的台词内容用于触发前情缓冲字数上限。".repeat(12);
        return new Response(
          JSON.stringify({
            drama_name: activeDrama,
            episode_title: `${activeDrama} 第1集`,
            content_mode: "drama",
            latest_playback_progress: progress,
            is_paused: false,
            grid_image_path: "/tmp/grid_relay.jpg",
            characters: [
              { name: "林探长", aliases: "林队", speech_relations: "刑警队长", verified: true },
              { name: "未确认路人", visual_traits: "黑帽", verified: false },
            ],
            weaved_timeline: [
              `[10:0${pullSeq}] 「第${pullSeq}段台词：${pad}」`,
              `[10:1${pullSeq}] [📜] 「第${pullSeq}段场景字卡」`,
            ],
            prompt_block: `<video_cowatch_context>\n正在观看：${activeDrama} 第1集 | 进度：${progress}\n[10:1${pullSeq}] 最新一帧台词\n</video_cowatch_context>`,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/grid.jpg") {
        return new Response(gridBytes, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const chatModel: ChatModelClient = {
      modelId: "mock-chat-relay-l1",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        const priorUsers = req.messages
          .slice(0, -1)
          .filter((m) => m.role === "user")
          .map((m) =>
            typeof m.content === "string"
              ? m.content
              : m.content
                  .filter((p) => p.type === "text")
                  .map((p) => (p.type === "text" ? p.text : ""))
                  .join("\n"),
          );
        seenChatHistories.push(priorUsers);
        const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
        if (lastUser && typeof lastUser.content === "string") {
          seenChatUserTexts.push(lastUser.content);
        } else if (lastUser && Array.isArray(lastUser.content)) {
          seenChatUserTexts.push(
            lastUser.content
              .filter((p) => p.type === "text")
              .map((p) => (p.type === "text" ? p.text : ""))
              .join("\n"),
          );
        }
        yield { type: "text_delta", delta: "前情和最新画面我都接上了。" };
      },
    };

    const synopsisPrompts: string[] = [];
    const digestModel: ChatModelClient = {
      modelId: "mock-digest-relay-l1",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        let imgCount = 0;
        const txt = req.messages
          .map((m) => {
            if (typeof m.content === "string") return m.content;
            if (Array.isArray(m.content)) {
              return m.content
                .map((p) => {
                  if (p.type === "image") {
                    imgCount += 1;
                    return "";
                  }
                  return p.type === "text" ? p.text : "";
                })
                .join("\n");
            }
            return "";
          })
          .join("\n");
        if (req.systemPrompt?.includes("滚动前情备忘整理器")) {
          synopsisPrompts.push(txt);
          yield { type: "text_delta", delta: "主线备忘：林探长持续在档案室追查旧案线索。" };
          return;
        }
        digestPrompts.push(txt);
        digestImageCounts.push(imgCount);
        const idx = digestPrompts.length;
        yield { type: "text_delta", delta: `第${idx}段前情摘要：林探长在档案室发现线索并开始追查。` };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel,
      digestModel,
      fetchImpl: mockFetch,
      startHeartbeatTimer: false,
    });

    try {
      const token = "cinema-relay-l1-token";
      rt.config.auth.devices.push({
        deviceId: "dev-relay-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      rt.config.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        relayEnabled: true,
        relayThreshold: 60,
        relayMaxChars: 800,
        proactiveCommentEnabled: false,
      };
      await saveConfig(dataDir, rt.config);

      // 1. 开启伴看，记录初始心跳时间
      const startRes = await rt.cinema.start();
      expect(startRes.ok).toBe(true);
      const initialHeartbeat = rt.cinema.getActiveSession()!.lastHeartbeatAt;

      // 2. 低于阈值不拉取
      const t1 = await rt.tickCinemaRelay();
      expect(t1.relay.action).toBe("below_threshold");
      expect(pullCalls).toHaveLength(0);

      // 3. 暂停态跳过拉取
      subtitlesBuffered = 80;
      isPaused = true;
      const t2 = await rt.tickCinemaRelay();
      expect(t2.relay.action).toBe("skipped_paused");
      expect(pullCalls).toHaveLength(0);

      // 4. 恢复播放且达到水位 -> 静默 /pull?clear=1 经 digest 模型看图+台词+已核实角色生成摘要并落库 cinema_relay，绝不推进 lastHeartbeatAt
      isPaused = false;
      clock.advance(5 * 60_000);
      progress = "15:00 / 45:00";
      const t3 = await rt.tickCinemaRelay();
      expect(t3.relay.action).toBe("harvested");
      expect(t3.relay.summarized).toBe(true);
      expect(typeof t3.relay.eventId).toBe("string");
      expect(t3.proactiveWake).toBe("disabled");
      expect(pullCalls).toEqual(["/pull?clear=1"]);
      expect(rt.cinema.getActiveSession()!.lastHeartbeatAt).toBe(initialHeartbeat);
      expect(rt.cinema.getRelayStats().segmentsCount).toBe(1);
      expect(digestPrompts).toHaveLength(1);
      expect(digestImageCounts[0]).toBe(1);
      expect(digestPrompts[0]).toContain("林探长");
      expect(digestPrompts[0]).not.toContain("未确认路人");

      const relayEv1 = rt.events.getById(t3.relay.eventId!);
      expect(relayEv1?.kind).toBe("cinema_relay");
      expect(relayEv1?.role).toBe("user");
      expect(relayEv1?.activity).toBe("cinema");
      expect(relayEv1?.metadata?.summarized).toBe(true);
      expect(relayEv1?.metadata?.title).toBe("接力测试剧");

      // 前端聊天时间线对 cinema_relay 隐藏（仅有开启伴看的 activity_event）
      const hiddenHistRes = await rt.app.request("/api/v1/chat/history?limit=20", {
        headers: makeAuthHeader(token),
      });
      expect(hiddenHistRes.status).toBe(200);
      const hiddenHistJson = (await hiddenHistRes.json()) as { items: Array<{ kind: string }> };
      expect(hiddenHistJson.items.every((i) => i.kind !== "cinema_relay")).toBe(true);

      // 5. 连续多次达水位 -> 每段独立经 digest 摘要落库，互不挤压
      for (const p of ["20:00 / 45:00", "25:00 / 45:00", "30:00 / 45:00"]) {
        subtitlesBuffered = 75;
        progress = p;
        clock.advance(60_000);
        const tick = await rt.tickCinemaRelay();
        expect(tick.relay.action).toBe("harvested");
        expect(tick.relay.summarized).toBe(true);
      }
      expect(digestPrompts).toHaveLength(4);
      // 第 2–4 段接力摘要均应拿到紧邻前段摘要作为前情，避免接力断节
      expect(digestPrompts[1]).toContain("紧邻前几轮已记录摘要");
      expect(digestPrompts[1]).toContain("[15:00] 第1段前情摘要");
      expect(digestPrompts[3]).toContain("[25:00] 第3段前情摘要");
      expect(rt.cinema.getRelayStats().segmentsCount).toBe(4);
      // 满 4 段后后台应触发首版滚动主线备忘更新并写回 activity_sessions.metadata.runningSynopsis
      await new Promise((r) => setTimeout(r, 20));
      expect(synopsisPrompts.length).toBeGreaterThanOrEqual(1);
      expect(rt.cinema.getActiveSession()?.metadata.runningSynopsis).toContain("主线备忘");

      // 6. 用户终于发言 -> 前情摘要按时间顺序出现在 Segment 2 历史消息中，不再重复拼入 Dynamic Tail 的 <cowatch_relay>
      const sendRes = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ content: "刚才这一大段发生啥了" }),
      });
      expect(sendRes.status).toBe(202);
      await rt.engine.waitForTurnIdle();
      await rt.engine.waitForPendingDigests();

      expect(seenChatUserTexts).toHaveLength(1);
      const injected = seenChatUserTexts[0]!;
      expect(injected).not.toContain("<cowatch_relay");
      expect(injected).toContain("<video_cowatch_context>");
      expect(seenChatHistories[0]).toHaveLength(4);
      expect(seenChatHistories[0]?.[0]).toContain(
        "[伴看前情 · 《接力测试剧》 15:00 · 剧情摘要：第1段前情摘要：林探长在档案室发现线索并开始追查。]",
      );
      expect(seenChatHistories[0]?.[3]).toContain(
        "[伴看前情 · 《接力测试剧》 30:00 · 剧情摘要：第4段前情摘要：林探长在档案室发现线索并开始追查。]",
      );
      expect(rt.cinema.getRelayStats().segmentsCount).toBe(0);
      expect(rt.cinema.getRelayStats().totalChars).toBe(0);

      // 前端历史仍隐藏 cinema_relay（不含任何 cinema_relay），但 chat_history FTS 可检索到
      const histAfterRes = await rt.app.request("/api/v1/chat/history?limit=20", {
        headers: makeAuthHeader(token),
      });
      const histAfterJson = (await histAfterRes.json()) as { items: Array<{ kind: string }> };
      expect(histAfterJson.items.filter((i) => i.kind === "chat")).toHaveLength(2);
      expect(histAfterJson.items.every((i) => i.kind !== "cinema_relay")).toBe(true);
      const ftsHits = rt.events.searchChatHistory({ query: "档案室发现线索", limit: 10 });
      expect(ftsHits.hits.some((h) => h.event.kind === "cinema_relay")).toBe(true);

      // 7. 再次收拢一段后切剧 -> 自动重置未消费前情计数，新落库事件带新剧名
      subtitlesBuffered = 80;
      progress = "35:00 / 45:00";
      const tBeforeSwitch = await rt.tickCinemaRelay();
      expect(tBeforeSwitch.relay.action).toBe("harvested");
      expect(rt.cinema.getRelayStats().segmentsCount).toBe(1);

      activeDrama = "另一部新剧";
      subtitlesBuffered = 70;
      progress = "02:00 / 40:00";
      const tAfterSwitch = await rt.tickCinemaRelay();
      expect(tAfterSwitch.relay.action).toBe("harvested");
      expect(rt.cinema.getRelayStats().segmentsCount).toBe(1);
      const newDramaEv = rt.events.getById(tAfterSwitch.relay.eventId!);
      expect(newDramaEv?.metadata?.title).toBe("另一部新剧");
      const ctx = await rt.cinema.getActiveTurnContext({ mode: "wake", consume: false });
      expect(ctx?.promptBlock).toContain("另一部新剧");
      expect(ctx?.promptBlock).not.toContain("<cowatch_relay");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("第 2 层可选主动搭话：门/勿扰/睡眠/冷却拦截、[SILENT] 保留前情、开口确认消费与未回上限及 settings 校验", async () => {
    const dataDir = await makeTempDir("psyber-cinema-relay-l2-");
    // 2026-11-29 14:00 Asia/Shanghai（非睡眠窗）
    const clock = new VirtualClock(Date.parse("2026-11-29T06:00:00Z"), "Asia/Shanghai");
    const gridBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 31, 32, 33, 34]);

    let subtitlesBuffered = 80;
    let progress = "12:00 / 45:00";
    let pullIdx = 0;
    let nextWakeReply = "[SILENT]";
    const wakePrompts: string[] = [];
    const wakeHistories: string[][] = [];
    const wakeImageCounts: number[] = [];

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/resume" || url.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: true,
            active_drama: "搭话测试剧",
            episode_title: "搭话测试剧 第3集",
            progress,
            content_mode: "drama",
            is_paused: false,
            subtitles_buffered: subtitlesBuffered,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/pull") {
        pullIdx += 1;
        if (url.searchParams.get("clear") === "1") {
          subtitlesBuffered = 0;
        }
        return new Response(
          JSON.stringify({
            drama_name: "搭话测试剧",
            episode_title: "搭话测试剧 第3集",
            content_mode: "drama",
            latest_playback_progress: progress,
            is_paused: false,
            grid_image_path: "/tmp/grid_l2.jpg",
            weaved_timeline: [`[12:0${pullIdx}] 「反转台词#${pullIdx}」`],
            prompt_block: `<video_cowatch_context>\n正在观看：搭话测试剧 第3集 | 进度：${progress}\n[12:0${pullIdx}] 反转台词#${pullIdx}\n</video_cowatch_context>`,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/grid.jpg") {
        return new Response(gridBytes, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const chatModel: ChatModelClient = {
      modelId: "mock-chat-relay-l2",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        const isWake = req.systemPrompt.includes("[SILENT]") ||
          req.messages.some(
            (m) =>
              m.role === "user" &&
              (typeof m.content === "string"
                ? m.content.includes("一起看《") && m.content.includes("刚攒满一段")
                : m.content.some(
                    (p) =>
                      p.type === "text" &&
                      p.text.includes("一起看《") &&
                      p.text.includes("刚攒满一段"),
                  )),
          );
        if (isWake) {
          const priorUsers = req.messages
            .slice(0, -1)
            .filter((m) => m.role === "user")
            .map((m) =>
              typeof m.content === "string"
                ? m.content
                : m.content
                    .filter((p) => p.type === "text")
                    .map((p) => (p.type === "text" ? p.text : ""))
                    .join("\n"),
            );
          wakeHistories.push(priorUsers);
          const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
          if (lastUser && Array.isArray(lastUser.content)) {
            wakePrompts.push(
              lastUser.content
                .filter((p) => p.type === "text")
                .map((p) => (p.type === "text" ? p.text : ""))
                .join("\n"),
            );
            wakeImageCounts.push(lastUser.content.filter((p) => p.type === "image").length);
          } else if (lastUser && typeof lastUser.content === "string") {
            wakePrompts.push(lastUser.content);
            wakeImageCounts.push(0);
          }
          yield { type: "text_delta", delta: nextWakeReply };
          return;
        }
        yield { type: "text_delta", delta: "收到你的消息了。" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel,
      fetchImpl: mockFetch,
      startHeartbeatTimer: false,
    });

    try {
      const token = "cinema-relay-l2-token";
      rt.config.auth.devices.push({
        deviceId: "dev-relay-2",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      rt.config.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        relayEnabled: true,
        relayThreshold: 60,
        proactiveCommentEnabled: true,
        proactiveCooldownMin: 5,
      };
      await saveConfig(dataDir, rt.config);

      // 1. 校验 PATCH /api/v1/settings 对新字段的边界检查
      const badThreshold = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ cinema: { relayThreshold: 5 } }),
      });
      expect(badThreshold.status).toBe(400);

      const badCooldown = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ cinema: { proactiveCooldownMin: 120 } }),
      });
      expect(badCooldown.status).toBe(400);

      const okPatch = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          cinema: {
            relayEnabled: true,
            relayPollIntervalSec: 15,
            relayThreshold: 60,
            relayMaxChars: 2400,
            proactiveCommentEnabled: true,
            proactiveCooldownMin: 5,
          },
        }),
      });
      expect(okPatch.status).toBe(200);

      await rt.cinema.start();

      // 2. 关门状态拦截主动搭话，但第 1 层前情仍照常暂存
      rt.config.door.state = "closed";
      subtitlesBuffered = 80;
      const blockedDoor = await rt.tickCinemaRelay();
      expect(blockedDoor.relay.action).toBe("harvested");
      expect(blockedDoor.proactiveWake).toBe("blocked");
      expect(blockedDoor.blockReason).toBe("door_closed");
      expect(rt.cinema.getRelayStats().segmentsCount).toBe(1);

      // 3. 勿扰状态拦截主动搭话
      rt.config.door.state = "open";
      rt.config.userStatus = { moodText: null, undisturbed: true, updatedAt: clock.now() };
      subtitlesBuffered = 80;
      const blockedUndisturbed = await rt.tickCinemaRelay();
      expect(blockedUndisturbed.relay.action).toBe("harvested");
      expect(blockedUndisturbed.proactiveWake).toBe("blocked");
      expect(blockedUndisturbed.blockReason).toBe("user_undisturbed");
      expect(rt.cinema.getRelayStats().segmentsCount).toBe(2);

      // 4. 解除勿扰后触发 wake，模型返回 [SILENT] -> 前情缓冲绝不能清空，防止漏剧情
      rt.config.userStatus = { moodText: null, undisturbed: false, updatedAt: clock.now() };
      nextWakeReply = "[SILENT]";
      subtitlesBuffered = 80;
      progress = "18:00 / 45:00";
      const silentTick = await rt.tickCinemaRelay();
      expect(silentTick.relay.action).toBe("harvested");
      expect(silentTick.proactiveWake).toBe("silent");
      expect(wakePrompts).toHaveLength(1);
      expect(wakePrompts[0]).not.toContain("<cowatch_relay ");
      expect(wakeHistories[0]?.join("\n")).toContain("[伴看前情 · 《搭话测试剧》");
      expect(wakeHistories[0]?.join("\n")).toContain("反转台词#1");
      expect(wakeImageCounts[0]).toBe(1); // 临时带当前四宫格图
      expect(rt.cinema.getRelayStats().segmentsCount).toBe(3);

      // 5. [SILENT] 仅触发 30s 短防抖（不吃满完整 proactiveCooldownMin），10s 内拦截为 silent_debounce
      subtitlesBuffered = 80;
      clock.advance(10_000);
      const debounceTick = await rt.tickCinemaRelay();
      expect(debounceTick.relay.action).toBe("harvested");
      expect(debounceTick.proactiveWake).toBe("blocked");
      expect(debounceTick.blockReason).toBe("silent_debounce");
      expect(rt.cinema.getRelayStats().segmentsCount).toBe(4);

      // 6. 过 30s 短防抖后模型真正开口 -> 按水位线清空未消费计数，但已落库的 cinema_relay 仍留在历史中防失忆
      clock.advance(60_000);
      nextWakeReply = "这段反转也太突然了吧，主角居然早有准备。";
      subtitlesBuffered = 80;
      progress = "24:00 / 45:00";
      const repliedTick = await rt.tickCinemaRelay();
      expect(repliedTick.relay.action).toBe("harvested");
      expect(repliedTick.proactiveWake).toBe("replied");
      expect(rt.cinema.getRelayStats().segmentsCount).toBe(0);

      // 6a. 真正开口后进入完整 proactiveCooldownMin 冷却，且受 unanswered_cap 保护
      const persistedRelays = rt.events
        .listRecentMessages(20)
        .filter((e) => e.kind === "cinema_relay");
      expect(persistedRelays.length).toBeGreaterThanOrEqual(5);

      // 6b. 校验 [SILENT] 唤醒与开口唤醒均将当轮伴看快照落库到 wake_trigger.metadata.cinemaSnapshot，并经历史接口透出
      const histAfterWakeRes = await rt.app.request("/api/v1/chat/history?limit=30", {
        headers: makeAuthHeader(token),
      });
      expect(histAfterWakeRes.status).toBe(200);
      const histAfterWakeJson = (await histAfterWakeRes.json()) as {
        items: Array<{
          kind: string;
          silent?: boolean;
          cinemaSnapshot?: {
            title?: string;
            progress?: string;
            bridgeConnected?: boolean;
            gridMediaHash?: string;
            gridMediaUrl?: string;
            relaySegmentsCount?: number;
            weavedTimeline?: string[];
          };
        }>;
      };
      const wakeTriggers = histAfterWakeJson.items.filter((i) => i.kind === "wake_trigger");
      expect(wakeTriggers.length).toBe(2);
      for (const wt of wakeTriggers) {
        expect(wt.cinemaSnapshot).toBeDefined();
        expect(wt.cinemaSnapshot?.title).toBe("搭话测试剧");
        expect(wt.cinemaSnapshot?.bridgeConnected).toBe(true);
        expect(typeof wt.cinemaSnapshot?.gridMediaHash).toBe("string");
        expect(wt.cinemaSnapshot?.gridMediaUrl).toBe(`/api/v1/media/${wt.cinemaSnapshot?.gridMediaHash}`);
        expect((wt.cinemaSnapshot?.relaySegmentsCount ?? 0)).toBeGreaterThanOrEqual(1);
        expect(wt.cinemaSnapshot?.weavedTimeline?.some((l) => l.includes("反转台词"))).toBe(true);
      }

      // 7. 用户尚未回复时，再过冷却期也受 unanswered_cap 保护不刷屏
      clock.advance(10 * 60_000);
      subtitlesBuffered = 80;
      const capTick = await rt.tickCinemaRelay();
      expect(capTick.relay.action).toBe("harvested");
      expect(capTick.proactiveWake).toBe("blocked");
      expect(capTick.blockReason).toBe("unanswered_cap");

      // 8. 用户回复一条消息 -> 重置连续未回计数；先受 recent_user_message 冷却，过冷却后恢复可主动搭话
      const userSend = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ content: "我也没想到他留了后手" }),
      });
      expect(userSend.status).toBe(202);
      await rt.engine.waitForTurnIdle();

      subtitlesBuffered = 80;
      clock.advance(60_000);
      const recentTick = await rt.tickCinemaRelay();
      expect(recentTick.proactiveWake).toBe("blocked");
      expect(recentTick.blockReason).toBe("recent_user_message");

      clock.advance(6 * 60_000);
      subtitlesBuffered = 80;
      nextWakeReply = "后面这段节奏又提起来了。";
      const resumedTick = await rt.tickCinemaRelay();
      expect(resumedTick.proactiveWake).toBe("replied");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("审查回归：影院主动搭话生成途中收到用户消息不误置 unanswered_cap，且拦截日志精简去重", async () => {
    const dataDir = await makeTempDir("psyber-cinema-wake-race-");
    const clock = new VirtualClock(Date.parse("2026-11-29T06:00:00Z"), "Asia/Shanghai"); // 14:00
    const gridBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 51, 52, 53, 54]);
    let subtitlesBuffered = 80;
    let pullIdx = 0;

    let releaseFirstWake!: () => void;
    const firstWakeRelease = new Promise<void>((resolve) => {
      releaseFirstWake = resolve;
    });
    let markFirstWakeStarted!: () => void;
    const firstWakeStarted = new Promise<void>((resolve) => {
      markFirstWakeStarted = resolve;
    });
    let wakeCalls = 0;

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/resume" || url.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: true,
            active_drama: "竞态测试剧",
            episode_title: "竞态测试剧 第1集",
            progress: `00:1${pullIdx}:00 / 45:00`,
            content_mode: "drama",
            is_paused: false,
            subtitles_buffered: subtitlesBuffered,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/pull") {
        pullIdx += 1;
        if (url.searchParams.get("clear") === "1") subtitlesBuffered = 0;
        return new Response(
          JSON.stringify({
            drama_name: "竞态测试剧",
            episode_title: "竞态测试剧 第1集",
            content_mode: "drama",
            latest_playback_progress: `00:1${pullIdx}:00 / 45:00`,
            is_paused: false,
            grid_image_path: "/tmp/grid_race.jpg",
            weaved_timeline: [`[00:1${pullIdx}:00] 「剧情片段#${pullIdx}」`],
            prompt_block: `<video_cowatch_context>\n剧情片段#${pullIdx}\n</video_cowatch_context>`,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/grid.jpg") {
        return new Response(gridBytes, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const chatModel: ChatModelClient = {
      modelId: "mock-chat-cinema-race",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
        const lastUserText = !lastUser
          ? ""
          : typeof lastUser.content === "string"
            ? lastUser.content
            : lastUser.content
                .filter((p): p is { type: "text"; text: string } => p.type === "text")
                .map((p) => p.text)
                .join("\n");
        const isWake = lastUserText.includes("一起看《") && lastUserText.includes("刚攒满一段");
        if (isWake) {
          wakeCalls += 1;
          if (wakeCalls === 1) {
            markFirstWakeStarted();
            await firstWakeRelease;
            yield { type: "text_delta", delta: "这段剪辑真有意思。" };
            return;
          }
          yield { type: "text_delta", delta: "又到下一个转折了。" };
          return;
        }
        yield { type: "text_delta", delta: "看到你消息啦。" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel,
      fetchImpl: mockFetch,
      startHeartbeatTimer: false,
    });

    const origLog = console.log;
    const logs: string[] = [];
    console.log = (...args: unknown[]) => {
      logs.push(args.map((a) => String(a)).join(" "));
    };

    try {
      const token = "cinema-race-token";
      rt.config.auth.devices.push({
        deviceId: "dev-race",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      rt.config.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        relayEnabled: true,
        relayThreshold: 60,
        proactiveCommentEnabled: true,
        proactiveCooldownMin: 5,
      };
      await saveConfig(dataDir, rt.config);
      await rt.cinema.start();

      // 1. 启动第 1 轮主动搭话，在其生成途中用户发送新消息（触发 onUserMessagePersisted 归零并递增 userMessageSeq）
      const firstWakePromise = rt.tickCinemaRelay();
      await firstWakeStarted;

      const userSend = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ content: "我也刚看到这里" }),
      });
      expect(userSend.status).toBe(202);

      releaseFirstWake();
      const firstTick = await firstWakePromise;
      expect(firstTick.proactiveWake).toBe("replied");
      await rt.engine.waitForTurnIdle();

      // 2. 冷却期内先验证拦截日志输出，且同水印重复巡检不刷屏
      clock.advance(60_000);
      subtitlesBuffered = 80;
      const blocked1 = await rt.tickCinemaRelay();
      expect(blocked1.proactiveWake).toBe("blocked");
      expect(blocked1.blockReason).toBe("recent_user_message");
      subtitlesBuffered = 0;
      const blocked2 = await rt.tickCinemaRelay();
      expect(blocked2.proactiveWake).toBe("blocked");
      expect(blocked2.blockReason).toBe("recent_user_message");
      const blockLogs = logs.filter((l) => l.includes("cinema proactive wake blocked: recent_user_message"));
      expect(blockLogs).toHaveLength(1);

      // 3. 冷却期满后，必须能再次主动搭话，绝不误撞 unanswered_cap
      clock.advance(6 * 60_000);
      subtitlesBuffered = 80;
      const secondTick = await rt.tickCinemaRelay();
      expect(secondTick.proactiveWake).toBe("replied");
      expect(wakeCalls).toBe(2);

      // 4. 用户确实未回复第 2 轮主动搭话时，过冷却期仍应按 unanswered_cap 拦截并记录精简日志
      clock.advance(6 * 60_000);
      subtitlesBuffered = 80;
      const capTick = await rt.tickCinemaRelay();
      expect(capTick.proactiveWake).toBe("blocked");
      expect(capTick.blockReason).toBe("unanswered_cap");
      expect(logs.some((l) => l.includes("cinema proactive wake blocked: unanswered_cap"))).toBe(true);
    } finally {
      console.log = origLog;
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("审查回归：影院主动搭话生成途中结束并重开新会话，旧 wake 结束不污染新会话冷却与报错退避", async () => {
    const dataDir = await makeTempDir("psyber-cinema-session-switch-race-");
    const clock = new VirtualClock(Date.parse("2026-11-29T06:00:00Z"), "Asia/Shanghai"); // 14:00
    const gridBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 61, 62, 63, 64]);
    let subtitlesBuffered = 80;
    let currentDrama = "旧剧A";
    let pullIdx = 0;

    let pendingWakeGate: { started: () => void; release: Promise<void>; mode: "reply" | "error" } | null = null;
    let wakeCalls = 0;

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/resume" || url.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: true,
            active_drama: currentDrama,
            episode_title: `${currentDrama} 第1集`,
            progress: `00:1${pullIdx}:00 / 45:00`,
            content_mode: "drama",
            is_paused: false,
            subtitles_buffered: subtitlesBuffered,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/pull") {
        pullIdx += 1;
        if (url.searchParams.get("clear") === "1") subtitlesBuffered = 0;
        return new Response(
          JSON.stringify({
            drama_name: currentDrama,
            episode_title: `${currentDrama} 第1集`,
            content_mode: "drama",
            latest_playback_progress: `00:1${pullIdx}:00 / 45:00`,
            is_paused: false,
            grid_image_path: "/tmp/grid_switch_race.jpg",
            weaved_timeline: [`[00:1${pullIdx}:00] 「${currentDrama}片段#${pullIdx}」`],
            prompt_block: `<video_cowatch_context>\n${currentDrama}片段#${pullIdx}\n</video_cowatch_context>`,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/grid.jpg") {
        return new Response(gridBytes, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const chatModel: ChatModelClient = {
      modelId: "mock-chat-cinema-session-switch",
      contextWindow: 100_000,
      async *stream(): AsyncIterable<ChatStreamChunk> {
        wakeCalls += 1;
        const gate = pendingWakeGate;
        if (gate) {
          pendingWakeGate = null;
          gate.started();
          await gate.release;
          if (gate.mode === "error") {
            yield { type: "error", code: "AUTH_EXPIRED", message: "transient wake error", retryable: false };
            return;
          }
          yield { type: "text_delta", delta: "旧会话的吐槽。" };
          return;
        }
        yield { type: "text_delta", delta: `新会话 ${currentDrama} 马上就能搭话。` };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel,
      fetchImpl: mockFetch,
      startHeartbeatTimer: false,
    });

    try {
      rt.config.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        relayEnabled: true,
        relayThreshold: 60,
        proactiveCommentEnabled: true,
        proactiveCooldownMin: 5,
      };
      await saveConfig(dataDir, rt.config);

      // 1. replied 竞态：旧会话 A 正在生成主动搭话时切到新会话 B，旧 wake 返回后绝不给新会话 B 挂上冷却或未回上限
      await rt.cinema.start({ title: "旧剧A" });
      let releaseA!: () => void;
      const releaseAPromise = new Promise<void>((r) => {
        releaseA = r;
      });
      let startedA!: () => void;
      const startedAPromise = new Promise<void>((r) => {
        startedA = r;
      });
      pendingWakeGate = { started: startedA, release: releaseAPromise, mode: "reply" };

      const tickAPromise = rt.tickCinemaRelay();
      await startedAPromise;

      await rt.cinema.end();
      currentDrama = "新剧B";
      await rt.cinema.start({ title: "新剧B" });

      releaseA();
      const tickA = await tickAPromise;
      expect(tickA.proactiveWake).toBe("replied");

      // 不推进时钟（0ms），新会话 B 应立即可以主动搭话，不撞 cooldown / unanswered_cap
      subtitlesBuffered = 80;
      const tickB = await rt.tickCinemaRelay();
      expect(tickB.proactiveWake).toBe("replied");

      // 2. error 竞态：旧会话 C 正在生成主动搭话时切到新会话 D，旧 wake 报错返回后绝不给新会话 D 挂上 60s error_backoff
      await rt.cinema.end();
      currentDrama = "旧剧C";
      await rt.cinema.start({ title: "旧剧C" });
      let releaseC!: () => void;
      const releaseCPromise = new Promise<void>((r) => {
        releaseC = r;
      });
      let startedC!: () => void;
      const startedCPromise = new Promise<void>((r) => {
        startedC = r;
      });
      pendingWakeGate = { started: startedC, release: releaseCPromise, mode: "error" };

      subtitlesBuffered = 80;
      const tickCPromise = rt.tickCinemaRelay();
      await startedCPromise;

      await rt.cinema.end();
      currentDrama = "新剧D";
      await rt.cinema.start({ title: "新剧D" });

      releaseC();
      const tickC = await tickCPromise;
      expect(tickC.proactiveWake).toBe("error");

      // 不推进时钟（0ms），新会话 D 应立即可以主动搭话，不撞 error_backoff
      subtitlesBuffered = 80;
      const tickD = await rt.tickCinemaRelay();
      expect(tickD.proactiveWake).toBe("replied");
      expect(wakeCalls).toBe(4);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("审查回归：reroll/无断点重试不覆写历史观影卡、前情接力不误判 reusedGrid、远程禁用本地回退与魔数校验、积压补评及报错短退避", async () => {
    const dataDir = await makeTempDir("psyber-cinema-review-reg-");
    const clock = new VirtualClock(Date.parse("2026-11-29T07:00:00Z"), "Asia/Shanghai"); // 15:00
    const gridBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 41, 42, 43, 44, 45, 46]);
    const secretTextPath = path.join(dataDir, "not_an_image.txt");
    await fs.writeFile(secretTextPath, "SECRET_TOKEN_SHOULD_NOT_BE_READ", "utf-8");
    const validLocalImgPath = path.join(dataDir, "local_grid.jpg");
    await fs.writeFile(validLocalImgPath, gridBytes);

    let subtitlesBuffered = 0;
    let healthIncludeIsPaused = true;
    let pullIsPaused = false;
    let pullProgress = "05:00 / 45:00";
    let pullSubtitles: string[] = ["[05:00] 第一轮台词"];
    let pullGridPath = validLocalImgPath;
    let httpGridOk = true;
    let pullCallCount = 0;
    let failNextChat = false;
    let failNextWake = false;
    let nextWakeReply = "[SILENT]";
    const seenTexts: string[] = [];
    const seenImgCounts: number[] = [];

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/resume" || url.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: true,
            active_drama: "回归测试剧",
            episode_title: "回归测试剧 第1集",
            progress: pullProgress,
            content_mode: "drama",
            ...(healthIncludeIsPaused ? { is_paused: false } : {}),
            subtitles_buffered: subtitlesBuffered,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/pull") {
        pullCallCount += 1;
        if (url.searchParams.get("clear") === "1") {
          subtitlesBuffered = 0;
        }
        return new Response(
          JSON.stringify({
            drama_name: "回归测试剧",
            episode_title: "回归测试剧 第1集",
            content_mode: "drama",
            latest_playback_progress: pullProgress,
            is_paused: pullIsPaused,
            grid_image_path: pullGridPath,
            subtitles_timeline: pullSubtitles,
            scene_texts_timeline: [],
            weaved_timeline: pullSubtitles,
            prompt_block: `<video_cowatch_context>\n正在观看：回归测试剧 第1集 | 进度：${pullProgress}\n${pullSubtitles.join("\n")}\n</video_cowatch_context>`,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/grid.jpg") {
        if (!httpGridOk) return new Response("fail", { status: 500 });
        return new Response(gridBytes, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const chatModel: ChatModelClient = {
      modelId: "mock-review-reg",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
        const isWake =
          lastUser !== undefined &&
          (typeof lastUser.content === "string"
            ? lastUser.content.includes("<wake_mode>")
            : lastUser.content.some((p) => p.type === "text" && p.text.includes("<wake_mode>")));
        if (lastUser) {
          if (typeof lastUser.content === "string") {
            seenTexts.push(lastUser.content);
            seenImgCounts.push(0);
          } else {
            seenTexts.push(
              lastUser.content
                .filter((p) => p.type === "text")
                .map((p) => (p.type === "text" ? p.text : ""))
                .join("\n"),
            );
            seenImgCounts.push(lastUser.content.filter((p) => p.type === "image").length);
          }
        }
        if (isWake) {
          if (failNextWake) {
            yield { type: "error", code: "AUTH_EXPIRED", message: "transient auth error", retryable: false };
            return;
          }
          yield { type: "text_delta", delta: nextWakeReply };
          return;
        }
        if (failNextChat) {
          failNextChat = false;
          yield { type: "error", code: "PROVIDER_ERROR", message: "502 temporary", retryable: true };
          return;
        }
        yield { type: "text_delta", delta: "看到了这幕。" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel,
      fetchImpl: mockFetch,
      startHeartbeatTimer: false,
    });

    try {
      const token = "cinema-review-reg-token";
      rt.config.auth.devices.push({
        deviceId: "dev-reg-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      rt.config.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        relayEnabled: true,
        relayThreshold: 60,
        proactiveCommentEnabled: true,
        proactiveCooldownMin: 5,
      };
      await saveConfig(dataDir, rt.config);
      await rt.cinema.start();

      // 1. 第一条消息落盘初始观影快照（05:00 / 第一轮台词）
      const send1 = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ content: "第一句评论" }),
      });
      expect(send1.status).toBe(202);
      const send1Body = (await send1.json()) as { message: { id: string } };
      await rt.engine.waitForTurnIdle();
      const firstUserEv = rt.events.getById(send1Body.message.id)!;
      const firstSnap = firstUserEv.metadata?.cinemaSnapshot as Record<string, unknown>;
      expect(firstSnap.progress).toBe("05:00 / 45:00");

      // 2. 后台收拢一段前情（此时进度推进到 15:00），然后用户对第一条回复点 reroll
      subtitlesBuffered = 80;
      pullProgress = "15:00 / 45:00";
      pullSubtitles = ["[15:00] 后台收拢的新前情"];
      const harvestBeforeReroll = await rt.tickCinemaRelay();
      expect(harvestBeforeReroll.relay.action).toBe("harvested");
      expect(harvestBeforeReroll.proactiveWake).toBe("blocked");
      expect(harvestBeforeReroll.blockReason).toBe("recent_user_message");
      expect(rt.cinema.getRelayStats().segmentsCount).toBe(1);

      const histBeforeRes = await rt.app.request("/api/v1/chat/history?limit=10", {
        headers: makeAuthHeader(token),
      });
      expect(histBeforeRes.status).toBe(200);
      const histBeforeJson = (await histBeforeRes.json()) as {
        items: Array<{ id: string; role: string }>;
      };
      const firstAssistantEv = histBeforeJson.items.find((e) => e.role === "assistant")!;
      const pullsBeforeReroll = pullCallCount;
      const rerollRes = await rt.app.request(`/api/v1/chat/messages/${firstAssistantEv.id}/reroll`, {
        method: "POST",
        headers: makeAuthHeader(token),
      });
      expect(rerollRes.status).toBe(202);
      await rt.engine.waitForTurnIdle();

      // reroll 绝不拉新 /pull、绝不清前情、绝不覆写原消息 05:00 快照，且向模型回放原 05:00 快照与四宫格
      expect(pullCallCount).toBe(pullsBeforeReroll);
      expect(rt.cinema.getRelayStats().segmentsCount).toBe(1);
      const afterRerollUserEv = rt.events.getById(send1Body.message.id)!;
      expect((afterRerollUserEv.metadata?.cinemaSnapshot as Record<string, unknown>).progress).toBe(
        "05:00 / 45:00",
      );
      expect(seenTexts[seenTexts.length - 1]).toContain("第一轮台词");
      expect(seenImgCounts[seenImgCounts.length - 1]).toBe(1);

      // 3. 无 checkpoint 重试（模拟重启后直接复跑已带 cinemaSnapshot 的用户消息）：也不再拉 /pull、不覆写原快照
      const pullsBeforeRetry = pullCallCount;
      await rt.engine.runTurn({
        mode: "chat",
        userEventId: firstUserEv.id,
        userText: firstUserEv.content,
      });
      expect(pullCallCount).toBe(pullsBeforeRetry);
      expect(rt.cinema.getRelayStats().segmentsCount).toBe(1);

      // 4. 存在已落库的前情接力段且当次 /pull 字幕为空、四宫格未变 -> 前情已独立落库 cinema_relay，本轮画面仍标记 reusedGrid=true（避免重复摘要旧图）且不再拼入 rawPromptBlock
      pullSubtitles = [];
      const send2 = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ content: "刚才这一段讲了啥" }),
      });
      expect(send2.status).toBe(202);
      const send2Body = (await send2.json()) as { message: { id: string } };
      await rt.engine.waitForTurnIdle();
      const snap2 = rt.events.getById(send2Body.message.id)?.metadata?.cinemaSnapshot as Record<
        string,
        unknown
      >;
      expect(snap2.reusedGrid).toBe(true);
      // 仅有 relaySegmentsCount、无新图无新字幕时不应触发单轮 cinemaDigest（避免离线无图误报 failed 或重复摘要旧图）
      expect(shouldDigestCinemaSnapshot({ relaySegmentsCount: 1 })).toBe(false);
      expect(
        shouldDigestCinemaSnapshot({
          gridMediaHash: String(snap2.gridMediaHash ?? ""),
          reusedGrid: true,
          relaySegmentsCount: 1,
        }),
      ).toBe(false);
      expect(snap2.relaySegmentsCount).toBe(1);
      expect(String(snap2.rawPromptBlock ?? "")).not.toContain("<cowatch_relay ");
      expect(rt.events.getById(harvestBeforeReroll.relay.eventId!)?.kind).toBe("cinema_relay");
      expect(rt.cinema.getRelayStats().segmentsCount).toBe(0);

      // 5. /health 无 is_paused 而 /pull 返回 is_paused=true -> 二次兜底拦截主动搭话（video_paused）
      clock.advance(6 * 60_000);
      healthIncludeIsPaused = false;
      pullIsPaused = true;
      subtitlesBuffered = 80;
      pullSubtitles = ["[20:00] 暂停前遗留台词"];
      const pausedFallbackTick = await rt.tickCinemaRelay();
      expect(pausedFallbackTick.relay.action).toBe("harvested");
      expect(pausedFallbackTick.proactiveWake).toBe("blocked");
      expect(pausedFallbackTick.blockReason).toBe("video_paused");
      expect(rt.cinema.getRelayStats().segmentsCount).toBe(1);

      // 6. 恢复播放但水位低于阈值（below_threshold）-> 仍有未评估积压前情，先模拟瞬时报错进入 60s 短退避，61s 后成功补评
      pullIsPaused = false;
      healthIncludeIsPaused = true;
      subtitlesBuffered = 10;
      failNextWake = true;
      const errTick = await rt.tickCinemaRelay();
      failNextWake = false;
      expect(errTick.relay.action).toBe("below_threshold");
      expect(errTick.proactiveWake).toBe("error");

      // 30s 内受 error_backoff 拦截
      clock.advance(30_000);
      const backoffTick = await rt.tickCinemaRelay();
      expect(backoffTick.proactiveWake).toBe("blocked");
      expect(backoffTick.blockReason).toBe("error_backoff");

      // 61s 后短退避结束（无需等满 5 分钟），补评积压前情并返回 [SILENT]
      clock.advance(35_000);
      nextWakeReply = "[SILENT]";
      const backlogSilentTick = await rt.tickCinemaRelay();
      expect(backlogSilentTick.relay.action).toBe("below_threshold");
      expect(backlogSilentTick.proactiveWake).toBe("silent");

      // 再过 6 分钟且无新段入队 -> 同一水位已被评估过，不再重复唤醒
      clock.advance(6 * 60_000);
      const noRepeatTick = await rt.tickCinemaRelay();
      expect(noRepeatTick.proactiveWake).toBe("none");

      // 7. 安全回归：本地回环拒绝非图片魔数文件；远程非回环彻底禁止本地文件回退
      httpGridOk = false;
      pullGridPath = secretTextPath;
      const localNonImgCtx = await rt.cinema.getActiveTurnContext({ mode: "chat", consume: false });
      expect(localNonImgCtx?.images).toBeUndefined();

      rt.config.cinema = { ...rt.config.cinema, bridgeUrl: "https://remote-cowatch.example.com:18765" };
      pullGridPath = validLocalImgPath;
      const remoteLocalFallbackCtx = await rt.cinema.getActiveTurnContext({
        mode: "chat",
        consume: false,
      });
      expect(remoteLocalFallbackCtx?.images).toBeUndefined();
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("当轮伴看剧情摘要（cinemaDigest）：并行看图+台词+已核实角色、历史回放替换大图原台词、跳过复用帧、tidy与chat_history同步可见", async () => {
    const dataDir = await makeTempDir("psyber-cinema-digest-");
    const clock = new VirtualClock(Date.parse("2026-12-02T01:00:00Z"), "Asia/Shanghai");
    const gridBytes1 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 11, 22, 33, 44]);
    let turnNo = 0;

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/resume" || url.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({ ok: true, active_drama: "长夜迷案", progress: "05:12 / 45:00" }),
          { status: 200 },
        );
      }
      if (url.pathname === "/pull") {
        turnNo += 1;
        if (turnNo === 1) {
          return new Response(
            JSON.stringify({
              drama_name: "长夜迷案",
              episode_title: "第1集",
              latest_playback_progress: "05:12 / 45:00",
              grid_image_path: "/tmp/grid1.jpg",
              characters: [
                { name: "林探长", aliases: "林队", speech_relations: "刑警队长", verified: true },
                { name: "未确认路人", visual_traits: "蓝帽", verified: false },
              ],
              subtitles_timeline: ["[05:10] 林探长：把那封信拿出来！"],
              weaved_timeline: ["[05:10] 林探长：把那封信拿出来！"],
              prompt_block: "<video_cowatch_context>\n[05:10] 林探长：把那封信拿出来！\n</video_cowatch_context>",
            }),
            { status: 200 },
          );
        }
        // 第 2 轮：画面未变且无新台词（reusedGrid=true）
        return new Response(
          JSON.stringify({
            drama_name: "长夜迷案",
            episode_title: "第1集",
            latest_playback_progress: "05:12 / 45:00",
            grid_image_path: "/tmp/grid1.jpg",
            subtitles_timeline: [],
            scene_texts_timeline: [],
            weaved_timeline: [],
            prompt_block: "",
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/grid.jpg") {
        return new Response(gridBytes1, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const digestReqs: Array<{ text: string; imageCount: number }> = [];
    const mockDigestModel: ChatModelClient = {
      modelId: "mock-digest-vision",
      contextWindow: 64_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        const last = req.messages[req.messages.length - 1];
        let text = "";
        let imageCount = 0;
        if (last?.role === "user") {
          if (typeof last.content === "string") {
            text = last.content;
          } else {
            for (const p of last.content) {
              if (p.type === "text") text += p.text;
              if (p.type === "image") imageCount += 1;
            }
          }
        }
        digestReqs.push({ text, imageCount });
        yield {
          type: "text_delta",
          delta: "林探长推门撞见男主慌忙把信塞进袖口，要求对方交出信件。",
        };
      },
    };

    const chatHistorySeen: string[][] = [];
    const mockChatModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        const userHist = req.messages
          .slice(0, -1)
          .filter((m) => m.role === "user")
          .map((m) => (typeof m.content === "string" ? m.content : ""));
        chatHistorySeen.push(userHist);
        yield { type: "text_delta", delta: "他藏信那个动作超慌张哈哈" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockChatModel,
      digestModel: mockDigestModel,
      fetchImpl: mockFetch,
      startHeartbeatTimer: false,
    });
    const token = "cinema-digest-test-token";
    rt.config.auth.devices.push({
      deviceId: "dev-digest-1",
      tokenHash: hashBearerToken(token),
      deviceName: "Mac",
      platform: "macos",
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });
    await saveConfig(dataDir, rt.config);
    const sseFrames: Array<{ event: string; data: Record<string, unknown> }> = [];
    const unsub = rt.sse.subscribe((f) => sseFrames.push({ event: f.event, data: f.data }));

    try {
      const startRes = await rt.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ title: "长夜迷案" }),
      });
      expect(startRes.status).toBe(200);

      // 第 1 轮：有新四宫格 + 台词 → 并行生成 cinemaDigest
      const send1 = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ content: "哈哈他这反应太好笑了" }),
      });
      expect(send1.status).toBe(202);
      const send1Body = (await send1.json()) as { message: { id: string } };
      await rt.engine.waitForTurnIdle();
      await rt.engine.waitForPendingDigests();

      expect(digestReqs.length).toBe(1);
      expect(digestReqs[0]?.imageCount).toBe(1);
      expect(digestReqs[0]?.text).toContain("林探长");
      expect(digestReqs[0]?.text).not.toContain("未确认路人");
      expect(digestReqs[0]?.text).toContain("把那封信拿出来");

      const ev1 = rt.events.getById(send1Body.message.id)!;
      expect(ev1.metadata?.cinemaDigestStatus).toBe("done");
      expect(ev1.metadata?.cinemaDigest).toContain("林探长推门撞见男主慌忙把信塞进袖口");
      expect(
        sseFrames.some(
          (f) => f.event === "message.updated" && f.data.action === "cinema_digest",
        ),
      ).toBe(true);

      // 第 2 轮：画面未变且无新台词 → 1) 历史回放带出第 1 轮剧情摘要；2) 第 2 轮自身跳过不跑摘要
      const send2 = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ content: "确实太僵硬了" }),
      });
      expect(send2.status).toBe(202);
      const send2Body = (await send2.json()) as { message: { id: string } };
      await rt.engine.waitForTurnIdle();
      await rt.engine.waitForPendingDigests();

      // 第 2 轮收到的历史用户消息包含第 1 轮的 [伴看 05:12 · 剧情摘要：...]
      expect(chatHistorySeen[1]?.[0]).toContain("[伴看 05:12 · 剧情摘要：林探长推门撞见男主慌忙把信塞进袖口");
      // 第 2 轮因 reusedGrid 且无新台词，绝不多调 digest 模型
      expect(digestReqs.length).toBe(1);
      const ev2 = rt.events.getById(send2Body.message.id)!;
      expect(ev2.metadata?.cinemaDigest).toBeUndefined();

      // 历史接口透出 cinemaDigest，chat_history 工具也可检索回看
      const histRes = await rt.app.request("/api/v1/chat/history?limit=10", {
        headers: makeAuthHeader(token),
      });
      expect(histRes.status).toBe(200);
      const histJson = (await histRes.json()) as {
        items: Array<{ id: string; cinemaDigest?: string; cinemaDigestStatus?: string }>;
      };
      const item1 = histJson.items.find((i) => i.id === send1Body.message.id);
      expect(item1?.cinemaDigest).toContain("林探长推门撞见男主慌忙把信塞进袖口");
      expect(item1?.cinemaDigestStatus).toBe("done");
    } finally {
      unsub();
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("角色表防污染闭环：已有角色纯改文字直接放行；新建/换剧照/改名走预抠图提案队列并支持确认、编辑改名与认错了丢弃", async () => {
    const dataDir = await makeTempDir("psyber-cinema-proposals-");
    const clock = new VirtualClock(Date.parse("2026-12-02T02:00:00Z"), "Asia/Shanghai");
    const previewJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6]);
    const avatarJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9, 9]);

    const chars = new Map<
      string,
      {
        name: string;
        drama: string;
        aliases: string;
        visual_traits: string;
        current_outfit: string;
        speech_relations: string;
        has_avatar: boolean;
        avatar_source: string;
        verified: boolean;
      }
    >();
    chars.set("林探长", {
      name: "林探长",
      drama: "长夜迷案",
      aliases: "林队",
      visual_traits: "寸头",
      current_outfit: "旧风衣",
      speech_relations: "主角",
      has_avatar: true,
      avatar_source: "still",
      verified: true,
    });
    const discardedPreviews: string[] = [];
    let previewSeq = 0;

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = new URL(String(input));
      const parseBody = async (): Promise<Record<string, unknown>> => {
        if (init?.body && typeof init.body === "string") {
          return JSON.parse(init.body) as Record<string, unknown>;
        }
        return {};
      };
      if (url.pathname === "/resume" || url.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname === "/health") {
        return new Response(JSON.stringify({ ok: true, active_drama: "长夜迷案" }), { status: 200 });
      }
      if (url.pathname === "/api/characters") {
        return new Response(
          JSON.stringify({ ok: true, drama: "长夜迷案", characters: Array.from(chars.values()) }),
          { status: 200 },
        );
      }
      if (url.pathname === "/save_character") {
        const name = url.searchParams.get("name") ?? "";
        const existing = chars.get(name);
        const rec = {
          name,
          drama: "长夜迷案",
          aliases: url.searchParams.get("aliases") || existing?.aliases || "",
          visual_traits: url.searchParams.get("visual_traits") || existing?.visual_traits || "",
          current_outfit: url.searchParams.get("current_outfit") || existing?.current_outfit || "",
          speech_relations: url.searchParams.get("speech_relations") || existing?.speech_relations || "",
          has_avatar: existing?.has_avatar ?? false,
          avatar_source: existing?.avatar_source ?? "",
          verified: true,
        };
        chars.set(name, rec);
        return new Response(JSON.stringify({ ok: true, character: rec }), { status: 200 });
      }
      if (url.pathname === "/api/characters/preview_crop") {
        previewSeq += 1;
        const pid = `prev_${previewSeq}`;
        return new Response(
          JSON.stringify({
            ok: true,
            drama: "长夜迷案",
            preview_id: pid,
            preview_url: `/api/preview_avatar?id=${pid}`,
            source_progress: "12:34",
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/preview_avatar") {
        return new Response(previewJpeg, { status: 200, headers: { "content-type": "image/jpeg" } });
      }
      if (url.pathname === "/api/avatar") {
        return new Response(avatarJpeg, { status: 200, headers: { "content-type": "image/jpeg" } });
      }
      if (url.pathname === "/api/characters/commit_crop") {
        const body = await parseBody();
        const name = String(body.name ?? "").trim();
        const existing = chars.get(name);
        const rec = {
          name,
          drama: "长夜迷案",
          aliases: String(body.aliases ?? existing?.aliases ?? ""),
          visual_traits: String(body.visual_traits ?? existing?.visual_traits ?? ""),
          current_outfit: String(body.current_outfit ?? existing?.current_outfit ?? ""),
          speech_relations: String(body.speech_relations ?? existing?.speech_relations ?? ""),
          has_avatar: Boolean(body.preview_id) || Boolean(existing?.has_avatar),
          avatar_source: body.preview_id ? "still" : existing?.avatar_source ?? "",
          verified: true,
        };
        chars.set(name, rec);
        return new Response(JSON.stringify({ ok: true, character: rec }), { status: 200 });
      }
      if (url.pathname === "/api/characters/discard_preview") {
        const body = await parseBody();
        discardedPreviews.push(String(body.preview_id ?? ""));
        return new Response(JSON.stringify({ ok: true, removed: true }), { status: 200 });
      }
      if (url.pathname === "/rename_character") {
        const oldName = url.searchParams.get("old_name") ?? "";
        const newName = url.searchParams.get("new_name") ?? "";
        const oldRec = chars.get(oldName);
        if (!oldRec) return new Response(JSON.stringify({ ok: false, error: "not found" }), { status: 200 });
        chars.delete(oldName);
        const renamed = { ...oldRec, name: newName };
        chars.set(newName, renamed);
        return new Response(JSON.stringify({ ok: true, character: renamed }), { status: 200 });
      }
      if (url.pathname === "/remove_character") {
        const name = url.searchParams.get("name") ?? "";
        chars.delete(name);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    let pendingToolCall: { name: string; arguments: Record<string, unknown> } | null = null;
    const mockChatModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(): AsyncIterable<ChatStreamChunk> {
        if (pendingToolCall) {
          const call = pendingToolCall;
          pendingToolCall = null;
          yield {
            type: "tool_call",
            id: `tc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name: "tool_call",
            args: call,
          };
          return;
        }
        yield { type: "text_delta", delta: "好呀，已处理。" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockChatModel,
      fetchImpl: mockFetch,
      startHeartbeatTimer: false,
    });
    const token = "cinema-proposal-test-token";
    rt.config.auth.devices.push({
      deviceId: "dev-prop-1",
      tokenHash: hashBearerToken(token),
      deviceName: "Mac",
      platform: "macos",
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });
    await saveConfig(dataDir, rt.config);
    const proposalEvents: number[] = [];
    const unsub = rt.sse.subscribe((f) => {
      if (f.event === "cinema.proposals.updated") {
        const list = Array.isArray(f.data.proposals) ? f.data.proposals : [];
        proposalEvents.push(list.length);
      }
    });

    try {
      await rt.cinema.start({ title: "长夜迷案" });

      // 1. 已有角色纯更新文字备注 → 直接放行，不进待确认提案
      pendingToolCall = {
        name: "cinema.save_character",
        arguments: { name: "林探长", current_outfit: "换了黑色皮夹克" },
      };
      const textOnlyTurn = await rt.engine.runTurn({ mode: "chat", userText: "他换皮夹克了" });
      expect(textOnlyTurn.error).toBeUndefined();
      expect(chars.get("林探长")?.current_outfit).toBe("换了黑色皮夹克");
      expect(rt.cinema.listProposals().length).toBe(0);

      // 2. 新建角色 + 抠图 → 进入提案队列并广播 SSE，不提前改写角色表
      pendingToolCall = {
        name: "cinema.save_character",
        arguments: { name: "疑似神秘女", from_panel: 3, visual_traits: "红风衣、长发" },
      };
      const createTurn = await rt.engine.runTurn({ mode: "chat", userText: "第3格这个红衣女是谁" });
      expect(createTurn.error).toBeUndefined();
      expect(chars.has("疑似神秘女")).toBe(false);
      const listAfterCreate = rt.cinema.listProposals();
      expect(listAfterCreate.length).toBe(1);
      const p1 = listAfterCreate[0]!;
      expect(p1.kind).toBe("create");

      // 预览图鉴权代理可读
      const prevRes = await rt.app.request(`/api/v1/activities/cinema/proposals/${p1.id}/preview`, {
        headers: makeAuthHeader(token),
      });
      expect(prevRes.status).toBe(200);
      expect(prevRes.headers.get("content-type")).toBe("image/jpeg");

      // 3. 用户点「编辑后确认」：改成真名「沈微」并补别名 → 正式写入角色表
      const editApproveRes = await rt.app.request(`/api/v1/activities/cinema/proposals/${p1.id}/decide`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          action: "edit_and_approve",
          name: "沈微",
          aliases: "红衣女",
          visual_traits: "红风衣、长发",
          speech_relations: "关键证人",
        }),
      });
      expect(editApproveRes.status).toBe(200);
      expect(chars.has("疑似神秘女")).toBe(false);
      expect(chars.get("沈微")?.aliases).toBe("红衣女");
      expect(chars.get("沈微")?.has_avatar).toBe(true);
      expect(rt.cinema.listProposals().length).toBe(0);

      // 4. 已有角色换剧照 → 进提案队列，点「认错了」丢弃并清理预览图
      pendingToolCall = {
        name: "cinema.save_character",
        arguments: { name: "林探长", from_panel: 1 },
      };
      const stillTurn = await rt.engine.runTurn({ mode: "chat", userText: "第1格林探长正脸很清楚" });
      expect(stillTurn.error).toBeUndefined();
      const p2 = rt.cinema.listProposals()[0]!;
      expect(p2.kind).toBe("update_still");
      const rejectRes = await rt.app.request(`/api/v1/activities/cinema/proposals/${p2.id}/decide`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ action: "reject" }),
      });
      expect(rejectRes.status).toBe(200);
      expect(discardedPreviews).toContain(p2.previewId!);
      expect(rt.cinema.listProposals().length).toBe(0);

      // 5. 角色改名提案 → 点「确认」生效
      pendingToolCall = {
        name: "cinema.rename_character",
        arguments: { old_name: "林探长", new_name: "林深" },
      };
      const renameTurn = await rt.engine.runTurn({ mode: "chat", userText: "原来他全名叫林深" });
      expect(renameTurn.error).toBeUndefined();
      expect(chars.has("林探长")).toBe(true);
      const p3 = rt.cinema.listProposals()[0]!;
      expect(p3.kind).toBe("rename");
      const approveRenameRes = await rt.app.request(`/api/v1/activities/cinema/proposals/${p3.id}/decide`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ action: "approve" }),
      });
      expect(approveRenameRes.status).toBe(200);
      expect(chars.has("林探长")).toBe(false);
      expect(chars.has("林深")).toBe(true);

      // 6. GET /characters + DELETE /characters/:name
      const getCharsRes = await rt.app.request("/api/v1/activities/cinema/characters", {
        headers: makeAuthHeader(token),
      });
      expect(getCharsRes.status).toBe(200);
      const getCharsJson = (await getCharsRes.json()) as {
        characters: Array<{ name: string }>;
        proposals: unknown[];
      };
      expect(getCharsJson.characters.map((c) => c.name).sort()).toEqual(["林深", "沈微"]);

      const delRes = await rt.app.request(`/api/v1/activities/cinema/characters/${encodeURIComponent("沈微")}`, {
        method: "DELETE",
        headers: makeAuthHeader(token),
      });
      expect(delRes.status).toBe(200);
      expect(chars.has("沈微")).toBe(false);
      expect(proposalEvents.length).toBeGreaterThanOrEqual(4);
    } finally {
      unsub();
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("审查回归：并发审批防误删、含 % 角色名删除、改名补写失败可幂等重试、已有角色抠图失败降级直写、长接力摘要保留最新台词", async () => {
    const dataDir = await makeTempDir("psyber-cinema-review-reg-");
    const clock = new VirtualClock(Date.parse("2026-12-02T03:00:00Z"), "Asia/Shanghai");
    const previewJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 7, 7, 7, 7]);

    const chars = new Map<
      string,
      {
        name: string;
        drama: string;
        aliases: string;
        visual_traits: string;
        current_outfit: string;
        speech_relations: string;
        has_avatar: boolean;
        updated_at: string;
        verified: boolean;
      }
    >();
    chars.set("林探长", {
      name: "林探长",
      drama: "长夜迷案",
      aliases: "林队",
      visual_traits: "寸头",
      current_outfit: "风衣",
      speech_relations: "主角",
      has_avatar: true,
      updated_at: "2026-12-02T03:00:00Z",
      verified: true,
    });
    chars.set("100%嫌疑人", {
      name: "100%嫌疑人",
      drama: "长夜迷案",
      aliases: "",
      visual_traits: "鸭舌帽",
      current_outfit: "",
      speech_relations: "",
      has_avatar: false,
      updated_at: "2026-12-02T03:00:00Z",
      verified: true,
    });

    let failCharactersStatus = 0;
    let failPreviewCrop = false;
    let failNextPatchCommit = false;
    let renameCalls = 0;
    let commitCalls = 0;
    let delayCommitMs = 0;
    let previewSeq = 0;
    const longRelayBody = "较早过场台词。".repeat(600);
    const latestSubtitleLine = "[18:45] 林探长：凶手就在这间屋子里！";

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/resume" || url.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({ ok: true, active_drama: "长夜迷案", progress: "18:45 / 45:00" }),
          { status: 200 },
        );
      }
      if (url.pathname === "/pull") {
        return new Response(
          JSON.stringify({
            drama_name: "长夜迷案",
            episode_title: "第3集",
            latest_playback_progress: "18:45 / 45:00",
            grid_image_path: "/tmp/grid-reg.jpg",
            characters: Array.from(chars.values()),
            subtitles_timeline: [latestSubtitleLine],
            weaved_timeline: [latestSubtitleLine],
            prompt_block:
              `<cowatch_relay>\n${longRelayBody}\n</cowatch_relay>\n\n` +
              `<unverified_boilerplate>未核实路人甲</unverified_boilerplate>\n${latestSubtitleLine}`,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/grid.jpg" || url.pathname === "/api/preview_avatar") {
        return new Response(previewJpeg, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      if (url.pathname === "/api/characters") {
        if (failCharactersStatus > 0) {
          return new Response("bridge err", { status: failCharactersStatus });
        }
        return new Response(
          JSON.stringify({ ok: true, drama: "长夜迷案", characters: Array.from(chars.values()) }),
          { status: 200 },
        );
      }
      if (url.pathname === "/save_character") {
        const name = url.searchParams.get("name") ?? "";
        const cur = chars.get(name);
        if (cur) {
          const outfit = url.searchParams.get("current_outfit") ?? "";
          if (outfit) cur.current_outfit = outfit;
        }
        return new Response(JSON.stringify({ ok: true, name }), { status: 200 });
      }
      if (url.pathname === "/api/characters/preview_crop") {
        if (failPreviewCrop) {
          return new Response(JSON.stringify({ ok: false, error: "画面太暗未检测到人脸" }), { status: 200 });
        }
        previewSeq += 1;
        return new Response(
          JSON.stringify({ ok: true, drama: "长夜迷案", preview_id: `prev_reg_${previewSeq}` }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/characters/commit_crop") {
        if (delayCommitMs > 0) {
          await new Promise((r) => setTimeout(r, delayCommitMs));
        }
        if (failNextPatchCommit) {
          failNextPatchCommit = false;
          return new Response(JSON.stringify({ ok: false, error: "写入磁盘临时失败" }), { status: 200 });
        }
        commitCalls += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const name = String(body.name ?? "");
        const prev = chars.get(name);
        chars.set(name, {
          name,
          drama: "长夜迷案",
          aliases: String(body.aliases ?? prev?.aliases ?? ""),
          visual_traits: String(body.visual_traits ?? prev?.visual_traits ?? ""),
          current_outfit: String(body.current_outfit ?? prev?.current_outfit ?? ""),
          speech_relations: String(body.speech_relations ?? prev?.speech_relations ?? ""),
          has_avatar: Boolean(body.preview_id) || Boolean(prev?.has_avatar),
          updated_at: "2026-12-02T03:05:00Z",
          verified: true,
        });
        return new Response(JSON.stringify({ ok: true, character: chars.get(name) }), { status: 200 });
      }
      if (url.pathname === "/api/characters/discard_preview") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname === "/rename_character") {
        renameCalls += 1;
        const oldName = url.searchParams.get("old_name") ?? "";
        const newName = url.searchParams.get("new_name") ?? "";
        const cur = chars.get(oldName);
        if (!cur) return new Response(JSON.stringify({ ok: false, error: "not found" }), { status: 200 });
        chars.delete(oldName);
        chars.set(newName, { ...cur, name: newName });
        return new Response(JSON.stringify({ ok: true, character: chars.get(newName) }), { status: 200 });
      }
      if (url.pathname === "/remove_character") {
        const name = url.searchParams.get("name") ?? "";
        if (!chars.has(name)) {
          return new Response(JSON.stringify({ ok: false, error: "not found" }), { status: 200 });
        }
        chars.delete(name);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const digestTexts: string[] = [];
    const mockDigestModel: ChatModelClient = {
      modelId: "mock-digest-reg",
      contextWindow: 64_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        const last = req.messages[req.messages.length - 1];
        if (last?.role === "user") {
          const text =
            typeof last.content === "string"
              ? last.content
              : last.content.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n");
          digestTexts.push(text);
        }
        yield { type: "text_delta", delta: "林探长点破凶手就在屋子里。" };
      },
    };

    let pendingToolCall: { name: string; arguments: Record<string, unknown> } | null = null;
    let lastToolResult: { content: string; isError: boolean } | null = null;
    const mockChatModel: ChatModelClient = {
      modelId: "mock-chat-reg",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        const lastMsg = req.messages[req.messages.length - 1];
        if (lastMsg?.role === "toolResult") {
          lastToolResult = {
            content: lastMsg.content,
            isError: Boolean(lastMsg.isError),
          };
          yield { type: "text_delta", delta: "好。" };
          return;
        }
        if (pendingToolCall) {
          const call = pendingToolCall;
          pendingToolCall = null;
          yield {
            type: "tool_call",
            id: `tc-reg-${Date.now()}-${Math.random()}`,
            name: "tool_call",
            args: call,
          };
          return;
        }
        yield { type: "text_delta", delta: "收到。" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockChatModel,
      digestModel: mockDigestModel,
      fetchImpl: mockFetch,
      startHeartbeatTimer: false,
    });
    const token = "cinema-reg-token";
    rt.config.auth.devices.push({
      deviceId: "dev-reg-1",
      tokenHash: hashBearerToken(token),
      deviceName: "Mac",
      platform: "macos",
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });
    await saveConfig(dataDir, rt.config);

    try {
      await rt.cinema.start({ title: "长夜迷案" });

      // 1. 剧情摘要：长接力保留尾部最新台词 + 不泄 rawPromptBlock 未核实模板 + 不把 verifiedCharacters 落盘 metadata
      const sendRes = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ content: "哇这一句好燃" }),
      });
      expect(sendRes.status).toBe(202);
      const sendBody = (await sendRes.json()) as { message: { id: string } };
      await rt.engine.waitForTurnIdle();
      await rt.engine.waitForPendingDigests();
      expect(digestTexts.length).toBe(1);
      expect(digestTexts[0]).toContain("凶手就在这间屋子里");
      expect(digestTexts[0]).not.toContain("未核实路人甲");
      const persistedEv = rt.events.getById(sendBody.message.id)!;
      const persistedSnap = persistedEv.metadata?.cinemaSnapshot as Record<string, unknown> | undefined;
      expect(persistedSnap?.verifiedCharacters).toBeUndefined();

      // 1b. POST /api/v1/chat/messages/:id/digest?kind=cinema 支持手动重算当轮剧情摘要并自动补入已核实角色
      const retryDigestRes = await rt.app.request(
        `/api/v1/chat/messages/${sendBody.message.id}/digest?kind=cinema`,
        {
          method: "POST",
          headers: makeAuthHeader(token),
        },
      );
      expect(retryDigestRes.status).toBe(202);
      const retryDigestJson = (await retryDigestRes.json()) as { kind?: string; status?: string };
      expect(retryDigestJson.kind).toBe("cinema");
      expect(retryDigestJson.status).toBe("pending");
      await rt.engine.waitForPendingDigests();
      expect(digestTexts.length).toBe(2);
      expect(digestTexts[1]).toContain("林探长");

      // 2. 头像代理 URL 带 v=updated_at 版本号防客户端缓存旧照
      const charListRes = await rt.app.request("/api/v1/activities/cinema/characters", {
        headers: makeAuthHeader(token),
      });
      const charListJson = (await charListRes.json()) as {
        characters: Array<{ name: string; avatarUrl?: string }>;
      };
      const linChar = charListJson.characters.find((c) => c.name === "林探长");
      expect(linChar?.avatarUrl).toContain("v=2026-12-02T03%3A00%3A00Z");

      // 3. DELETE 含 % 的角色名不抛 500；删除不存在角色桥接错返回 502
      const delPctRes = await rt.app.request(
        `/api/v1/activities/cinema/characters/${encodeURIComponent("100%嫌疑人")}`,
        { method: "DELETE", headers: makeAuthHeader(token) },
      );
      expect(delPctRes.status).toBe(200);
      expect(chars.has("100%嫌疑人")).toBe(false);
      const delMissingRes = await rt.app.request(
        `/api/v1/activities/cinema/characters/${encodeURIComponent("不存在角色")}`,
        { method: "DELETE", headers: makeAuthHeader(token) },
      );
      expect(delMissingRes.status).toBe(502);

      const runCinemaTool = async (name: string, args: Record<string, unknown>) => {
        pendingToolCall = { name, arguments: args };
        lastToolResult = null;
        const turn = await rt.engine.runTurn({ mode: "chat", userText: `触发工具 ${name}` });
        expect(turn.error).toBeUndefined();
        expect(lastToolResult).not.toBeNull();
        return lastToolResult!;
      };

      // 4. listCharacters 桥接异常时，save_character / rename_character 直接报明确错而非误分类
      failCharactersStatus = 404;
      const errSave = await runCinemaTool("cinema.save_character", {
        name: "林探长",
        current_outfit: "西装",
      });
      expect(errSave.isError).toBe(true);
      expect(errSave.content).toContain("/api/characters");
      expect(rt.cinema.listProposals().length).toBe(0);
      failCharactersStatus = 0;

      // 5. 已有角色同时传 from_panel + 文字，但抠图失败 → 不建空图 update_still 提案，直接落盘文字备注
      failPreviewCrop = true;
      const fallbackSave = await runCinemaTool("cinema.save_character", {
        name: "林探长",
        from_panel: 2,
        current_outfit: "雨衣",
      });
      expect(fallbackSave.isError).toBe(false);
      expect(fallbackSave.content).toContain("crop_failed");
      expect(chars.get("林探长")?.current_outfit).toBe("雨衣");
      expect(rt.cinema.listProposals().length).toBe(0);
      failPreviewCrop = false;

      // 6. 并发审批两条提案 + 同提案双点防重入：不会因过期下标误删或重复 commit
      await runCinemaTool("cinema.save_character", {
        name: "角色A",
        from_panel: 1,
        visual_traits: "短发",
      });
      await runCinemaTool("cinema.save_character", {
        name: "角色B",
        from_panel: 2,
        visual_traits: "长发",
      });
      const twoProps = rt.cinema.listProposals();
      expect(twoProps.length).toBe(2);
      const [pA, pB] = twoProps;
      delayCommitMs = 30;
      const [rA1, rA2, rB] = await Promise.all([
        rt.app.request(`/api/v1/activities/cinema/proposals/${pA!.id}/decide`, {
          method: "POST",
          headers: { ...makeAuthHeader(token), "content-type": "application/json" },
          body: JSON.stringify({ action: "approve" }),
        }),
        rt.app.request(`/api/v1/activities/cinema/proposals/${pA!.id}/decide`, {
          method: "POST",
          headers: { ...makeAuthHeader(token), "content-type": "application/json" },
          body: JSON.stringify({ action: "approve" }),
        }),
        rt.app.request(`/api/v1/activities/cinema/proposals/${pB!.id}/decide`, {
          method: "POST",
          headers: { ...makeAuthHeader(token), "content-type": "application/json" },
          body: JSON.stringify({ action: "approve" }),
        }),
      ]);
      delayCommitMs = 0;
      expect([rA1.status, rA2.status].sort()).toEqual([200, 404]);
      expect(rB.status).toBe(200);
      expect(commitCalls).toBe(2);
      expect(chars.has("角色A")).toBe(true);
      expect(chars.has("角色B")).toBe(true);
      expect(rt.cinema.listProposals().length).toBe(0);

      // 7. rename + edit_and_approve 补写失败返回 502 保留提案，重试只补写不再重复 rename
      await runCinemaTool("cinema.rename_character", {
        old_name: "林探长",
        new_name: "林深",
      });
      const renameProp = rt.cinema.listProposals()[0]!;
      failNextPatchCommit = true;
      const firstTry = await rt.app.request(`/api/v1/activities/cinema/proposals/${renameProp.id}/decide`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ action: "edit_and_approve", name: "林深", aliases: "老林" }),
      });
      expect(firstTry.status).toBe(502);
      expect(renameCalls).toBe(1);
      expect(rt.cinema.listProposals().length).toBe(1);

      const secondTry = await rt.app.request(`/api/v1/activities/cinema/proposals/${renameProp.id}/decide`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ action: "edit_and_approve", name: "林深", aliases: "老林" }),
      });
      expect(secondTry.status).toBe(200);
      expect(renameCalls).toBe(1);
      expect(chars.get("林深")?.aliases).toBe("老林");
      expect(rt.cinema.listProposals().length).toBe(0);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("伴看重启自愈、选窗全量同步（含当前窗口高亮）与内容模式三态透传", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-cinema-recover-"));
    const clock = new VirtualClock(Date.parse("2026-08-20T14:00:00Z"));

    let bridgeAlive = false;
    let spawnCount = 0;
    let resumeCount = 0;
    let activeWindowId = 201;
    let selectionMode: "auto" | "manual" = "auto";
    let activeDrama = "漫长的季节";
    let episodeTitle = "漫长的季节 第1集";
    let progress = "08:15 / 50:00";
    let contentMode: "drama" | "variety" = "drama";
    let contentModeOverride: "auto" | "drama" | "variety" = "auto";

    const spawner: CinemaProcessSpawner = () => {
      spawnCount += 1;
      let resolveExit!: (code: number | null) => void;
      const exited = new Promise<number | null>((resolve) => {
        resolveExit = resolve;
      });
      setTimeout(() => {
        bridgeAlive = true;
      }, 15);
      return {
        pid: 41000 + spawnCount,
        exited,
        kill() {
          bridgeAlive = false;
          resolveExit(0);
        },
      };
    };

    const mockFetch = (async (input: string | URL | Request) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const u = new URL(urlStr);
      if (!bridgeAlive) {
        throw new Error("ECONNREFUSED");
      }
      if (u.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: true,
            is_paused: false,
            active_drama: activeDrama,
            episode_title: episodeTitle,
            progress,
            content_mode: contentMode,
            content_mode_override: contentModeOverride,
            subtitles_buffered: 3,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.pathname === "/resume") {
        resumeCount += 1;
        return new Response(JSON.stringify({ ok: true, cowatch: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.pathname === "/windows") {
        return new Response(
          JSON.stringify({
            windows: [
              { window_id: 201, owner: "IINA", title: "漫长的季节 第1集" },
              { window_id: 202, owner: "Chrome", title: "花儿与少年 第3期" },
              { window_id: 203, owner: "mpv", title: "测试电影" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.pathname === "/api/state") {
        return new Response(
          JSON.stringify({
            active_window: {
              window_id: activeWindowId,
              selection_mode: selectionMode,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.pathname === "/select_window") {
        const wid = Number(u.searchParams.get("id") || "0");
        activeWindowId = wid;
        selectionMode = "manual";
        if (wid === 202) {
          activeDrama = "花儿与少年";
          episodeTitle = "花儿与少年 第3期";
          progress = "12:40 / 80:00";
          contentMode = contentModeOverride === "auto" ? "variety" : contentModeOverride;
        } else if (wid === 203) {
          activeDrama = "测试电影";
          episodeTitle = "";
          progress = "";
          contentMode = contentModeOverride === "auto" ? "drama" : contentModeOverride;
        }
        return new Response(
          JSON.stringify({ success: true, active_drama: activeDrama }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.pathname === "/set_mode") {
        const m = (u.searchParams.get("mode") || "auto") as "auto" | "drama" | "variety";
        contentModeOverride = m;
        contentMode = m === "auto" ? (activeDrama === "花儿与少年" ? "variety" : "drama") : m;
        return new Response(
          JSON.stringify({
            success: true,
            content_mode: contentMode,
            content_mode_override: contentModeOverride,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.pathname === "/pull") {
        return new Response(
          JSON.stringify({
            drama_name: activeDrama,
            episode_title: episodeTitle,
            latest_playback_progress: progress,
            is_paused: false,
            content_mode: contentMode,
            subtitles_timeline: ["[12:40] 欢迎来到花儿与少年"],
            weaved_timeline: ["[12:40] 欢迎来到花儿与少年"],
            prompt_block: "正在观看：花儿与少年 第3期",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(): AsyncIterable<ChatStreamChunk> {
        yield { type: "text_delta", delta: "ok" };
      },
    };

    const token = "psb_cinema_recover_1";
    const rt1 = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      fetchImpl: mockFetch,
      cinemaProcessSpawner: spawner,
      cinemaStartPollIntervalMs: 10,
      cinemaKillGraceMs: 40,
      startHeartbeatTimer: false,
    });

    try {
      rt1.config.auth.devices.push({
        deviceId: "dev-recover-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt1.config);

      // 1. 开启伴看：自动拉起采集服务并记录 contentModeOverride = "auto"
      const startRes = await rt1.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(startRes.status).toBe(200);
      const startedJson = (await startRes.json()) as {
        session: { title: string; metadata: Record<string, unknown> };
      };
      expect(startedJson.session.title).toBe("漫长的季节");
      expect(startedJson.session.metadata.contentMode).toBe("drama");
      expect(startedJson.session.metadata.contentModeOverride).toBe("auto");
      expect(spawnCount).toBe(1);
      expect(resumeCount).toBe(1);
    } finally {
      // 模拟服务器重启：stop() 会杀掉自管 cowatch，但 SQLite 活跃会话保留
      await rt1.stop();
    }
    expect(bridgeAlive).toBe(false);

    // 2. 重启后自动恢复：无需重新开关伴看，boot 时自动重拉 cowatch + /resume
    const rt2 = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      fetchImpl: mockFetch,
      cinemaProcessSpawner: spawner,
      cinemaStartPollIntervalMs: 10,
      cinemaKillGraceMs: 40,
      startHeartbeatTimer: false,
    });
    try {
      await rt2.waitForIdle(2000);
      expect(spawnCount).toBe(2);
      expect(resumeCount).toBe(2);
      expect(bridgeAlive).toBe(true);
      const recoveredSession = rt2.cinema.getActiveSession();
      expect(recoveredSession?.metadata.bridgeConnected).toBe(true);
      expect(recoveredSession?.metadata.contentModeOverride).toBe("auto");

      // 3. 窗口列表返回当前激活窗口与选择模式
      const winRes = await rt2.app.request("/api/v1/activities/cinema/windows", {
        headers: makeAuthHeader(token),
      });
      expect(winRes.status).toBe(200);
      const winJson = (await winRes.json()) as {
        windows: Array<{ window_id: number }>;
        activeWindowId: number | null;
        selectionMode: string | null;
      };
      expect(winJson.windows.length).toBe(3);
      expect(winJson.activeWindowId).toBe(201);
      expect(winJson.selectionMode).toBe("auto");

      // 4. 切窗到综艺窗口：自动同步新剧名、进度、自动识别出的 variety 模式与最新帧 URL
      const selRes = await rt2.app.request("/api/v1/activities/cinema/window", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ windowId: 202 }),
      });
      expect(selRes.status).toBe(200);
      const afterWin = rt2.cinema.getActiveSession();
      expect(afterWin?.title).toBe("花儿与少年");
      expect(afterWin?.metadata.episodeTitle).toBe("花儿与少年 第3期");
      expect(afterWin?.metadata.progress).toBe("12:40 / 80:00");
      expect(afterWin?.metadata.contentMode).toBe("variety");
      expect(afterWin?.metadata.contentModeOverride).toBe("auto");

      // 4b. 切到无集数与进度的电影窗口：不得残留上一窗口的 episodeTitle / progress
      const selMovieRes = await rt2.app.request("/api/v1/activities/cinema/window", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ windowId: 203 }),
      });
      expect(selMovieRes.status).toBe(200);
      const afterMovieWin = rt2.cinema.getActiveSession();
      expect(afterMovieWin?.title).toBe("测试电影");
      expect(afterMovieWin?.metadata.episodeTitle).toBeUndefined();
      expect(afterMovieWin?.metadata.progress).toBeUndefined();
      expect(afterMovieWin?.metadata.positionSec).toBeUndefined();

      // 再切回窗口 202 验证以下模式切换测试不受影响
      await rt2.app.request("/api/v1/activities/cinema/window", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ windowId: 202 }),
      });

      // 5. 手动锁 drama 后再切回 auto，应恢复自动识别为 variety
      const lockRes = await rt2.app.request("/api/v1/activities/cinema/mode", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ mode: "drama" }),
      });
      expect(lockRes.status).toBe(200);
      expect(rt2.cinema.getActiveSession()?.metadata.contentMode).toBe("drama");
      expect(rt2.cinema.getActiveSession()?.metadata.contentModeOverride).toBe("drama");

      const autoRes = await rt2.app.request("/api/v1/activities/cinema/mode", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ mode: "auto" }),
      });
      expect(autoRes.status).toBe(200);
      expect(rt2.cinema.getActiveSession()?.metadata.contentMode).toBe("variety");
      expect(rt2.cinema.getActiveSession()?.metadata.contentModeOverride).toBe("auto");

      // 6. 运行期采集意外掉线：getActiveTurnContext 懒自愈重拉并成功拉取
      bridgeAlive = false;
      clock.advance(35_000);
      const ctx = await rt2.cinema.getActiveTurnContext({ mode: "chat", consume: true });
      expect(spawnCount).toBe(3);
      expect(ctx?.snapshot?.bridgeConnected).toBe(true);
      expect(ctx?.snapshot?.title).toBe("花儿与少年");
    } finally {
      await rt2.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("审查回归：伴看期间非伴看唤醒不落盘伴看卡，多段积压保留最新 80 行且裁剪旧段内存正文", async () => {
    const dataDir = await makeTempDir("psyber-cinema-wake-guard-");
    const clock = new VirtualClock(Date.parse("2026-12-04T07:00:00Z"), "Asia/Shanghai"); // 15:00
    const gridBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 11, 22, 33, 44, 55, 66]);

    let harvestIndex = 0;
    const fetchMock: typeof fetch = (async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/resume") || url.endsWith("/pause")) {
        return new Response(JSON.stringify({ ok: true, cowatch: url.endsWith("/resume") }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/health")) {
        return new Response(
          JSON.stringify({
            status: "ok",
            cowatch: true,
            active_drama: "悬疑大剧",
            progress: `${String(harvestIndex + 1).padStart(2, "0")}:00 / 45:00`,
            is_paused: false,
            subtitles_buffered: 80,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/pull")) {
        harvestIndex += 1;
        const prog = `${String(harvestIndex).padStart(2, "0")}:00 / 45:00`;
        const lines = Array.from(
          { length: 6 },
          (_, j) => `[${String(harvestIndex).padStart(2, "0")}:${String(j * 10).padStart(2, "0")}] 第${harvestIndex}段台词-${j + 1}`,
        );
        return new Response(
          JSON.stringify({
            drama_name: "悬疑大剧",
            latest_playback_progress: prog,
            is_paused: false,
            weaved_timeline: lines,
            subtitles_timeline: lines,
            prompt_block: lines.join("\n"),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/grid.jpg")) {
        return new Response(gridBytes, { status: 200, headers: { "content-type": "image/jpeg" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const chatModel: ChatModelClient = {
      modelId: "mock-wake-guard",
      contextWindow: 128_000,
      async *stream(_req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        yield { type: "text_delta", delta: "到点了，先提醒你一下。" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      startHeartbeatTimer: false,
      fetchImpl: fetchMock,
      cinemaAllowAutoSpawn: false,
      chatModel,
    });
    try {
      const token = "cinema-wake-guard-token";
      rt.config.auth.devices.push({
        deviceId: "dev-wake-guard",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      rt.config.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        bridgeUrl: "http://127.0.0.1:9777",
        relayEnabled: true,
        relayThreshold: 30,
        proactiveCommentEnabled: false,
      };
      await saveConfig(dataDir, rt.config);
      await rt.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ title: "悬疑大剧" }),
      });

      // 1. 连续积压 25 段接力（共 150 行 > 80 行且 > 20 段内容上限）
      for (let i = 0; i < 25; i++) {
        const res = await rt.cinema.harvestRelayIfNeeded();
        expect(res.action).toBe("harvested");
      }
      expect(rt.cinema.getRelayStats().segmentsCount).toBe(25);
      // 校验旧段正文已裁剪释放，内存仅保留最近 20 段正文
      const internalSegments = (
        rt.cinema as unknown as { pendingRelaySegments: Array<{ content?: string }> }
      ).pendingRelaySegments;
      expect(internalSegments.length).toBe(25);
      expect(internalSegments.filter((s) => typeof s.content === "string").length).toBeLessThanOrEqual(20);
      expect(internalSegments[0]?.content).toBeUndefined();
      expect(internalSegments[24]?.content).toContain("第25段台词-6");

      // 2. 伴看期间发生「非伴看唤醒」（一次性闹钟）：不落盘 cinemaSnapshot，也不向媒体仓多存 cinema_frame
      const mediaBefore = rt.db
        .query("SELECT COUNT(*) AS cnt FROM media_assets WHERE origin = 'cinema_frame'")
        .get() as { cnt: number };
      const alarmRes = await rt.engine.runTurn({
        mode: "wake",
        wakeReason: "一次性闹钟到点：记得吃药",
      });
      expect(alarmRes.error).toBeUndefined();
      const mediaAfterAlarm = rt.db
        .query("SELECT COUNT(*) AS cnt FROM media_assets WHERE origin = 'cinema_frame'")
        .get() as { cnt: number };
      expect(mediaAfterAlarm.cnt).toBe(mediaBefore.cnt);

      const histAfterAlarm = (await (
        await rt.app.request("/api/v1/chat/history?limit=20", {
          headers: makeAuthHeader(token),
        })
      ).json()) as {
        items: Array<{ kind: string; wakePhrase?: string; cinemaSnapshot?: unknown }>;
      };
      const alarmTrigger = histAfterAlarm.items.find((i) => i.kind === "wake_trigger");
      expect(alarmTrigger).toBeDefined();
      expect(alarmTrigger?.wakePhrase).toBe("闹钟响了");
      expect(alarmTrigger?.cinemaSnapshot).toBeUndefined();

      // 3. 伴看主动搭话唤醒：落盘 cinemaSnapshot 且 weavedTimeline 保住最新第 25 段（而非最老第 1 段）
      const cinemaWakeRes = await rt.engine.runTurn({
        mode: "wake",
        wakeReason: "一起看《悬疑大剧》（进度：25:00 / 45:00），对方有一会儿没发言，刚收拢了一段新剧情与台词",
      });
      expect(cinemaWakeRes.error).toBeUndefined();
      const histAfterCinemaWake = (await (
        await rt.app.request("/api/v1/chat/history?limit=20", {
          headers: makeAuthHeader(token),
        })
      ).json()) as {
        items: Array<{
          kind: string;
          wakePhrase?: string;
          cinemaSnapshot?: {
            relaySegmentsCount?: number;
            weavedTimeline?: string[];
            gridMediaHash?: string;
          };
        }>;
      };
      const cinemaTrigger = histAfterCinemaWake.items.find(
        (i) => i.kind === "wake_trigger" && i.wakePhrase === "一起看视频时醒的",
      );
      expect(cinemaTrigger?.cinemaSnapshot).toBeDefined();
      expect(cinemaTrigger?.cinemaSnapshot?.relaySegmentsCount).toBe(25);
      expect(typeof cinemaTrigger?.cinemaSnapshot?.gridMediaHash).toBe("string");
      const tl = cinemaTrigger?.cinemaSnapshot?.weavedTimeline ?? [];
      expect(tl.length).toBeLessThanOrEqual(80);
      expect(tl.some((l) => l.includes("📍 25:00 / 45:00"))).toBe(true);
      expect(tl.some((l) => l.includes("第25段台词-6"))).toBe(true);
      expect(tl.some((l) => l.includes("第1段台词-1"))).toBe(false);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("审查回归：/health 暂停或低缓冲即时同步集数/暂停态/模式不刷新心跳，且 get_frame_at base64 严格验魔数", async () => {
    const dataDir = await makeTempDir("psyber-cinema-review-fix-");
    const clock = new VirtualClock(Date.parse("2026-12-07T01:00:00Z"), "Asia/Shanghai");
    const validJpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const validJpegDataUri = `data:image/jpeg;base64,${Buffer.from(validJpegBytes).toString("base64")}`;

    let healthPayload: Record<string, unknown> = {
      status: "ok",
      cowatch: true,
      active_drama: "悬疑大剧",
      episode_title: "第1集",
      progress: "05:00 / 45:00",
      is_paused: true,
      content_mode: "drama",
      content_mode_override: "auto",
      subtitles_buffered: 5,
    };
    let frameAtMode: "valid_b64" | "invalid_b64" = "valid_b64";

    const fetchMock: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/resume" || url.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname === "/health") {
        return new Response(JSON.stringify(healthPayload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/frame_at") {
        if (frameAtMode === "valid_b64") {
          return new Response(
            JSON.stringify({
              ok: true,
              summary: "已回看 04:50",
              image_base64: validJpegDataUri,
              image_mime: "image/jpeg",
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            summary: "仅文本摘要",
            image_base64: Buffer.from("not-a-valid-image").toString("base64"),
            image_mime: "image/jpeg",
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    let stepIdx = 0;
    const chatModel: ChatModelClient = {
      modelId: "mock-review-fix",
      contextWindow: 128_000,
      async *stream(_req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        stepIdx += 1;
        if (stepIdx === 1 || stepIdx === 3) {
          yield {
            type: "tool_call",
            id: `tc_lb_${stepIdx}`,
            name: "tool_call",
            args: { name: "cinema.get_frame_at", arguments: { seconds_ago: 15 } },
          };
          return;
        }
        yield { type: "text_delta", delta: "看到了。" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      startHeartbeatTimer: false,
      fetchImpl: fetchMock,
      cinemaAllowAutoSpawn: false,
      chatModel,
    });
    try {
      const token = "cinema-review-token";
      rt.config.auth.devices.push({
        deviceId: "dev-review",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      rt.config.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        bridgeUrl: "http://127.0.0.1:9788",
        relayEnabled: true,
        relayThreshold: 30,
        proactiveCommentEnabled: false,
      };
      await saveConfig(dataDir, rt.config);

      await rt.app.request("/api/v1/activities/cinema/start", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ title: "悬疑大剧" }),
      });
      const initialHeartbeat = rt.cinema.getActiveSession()!.lastHeartbeatAt;

      const sseEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
      const unsub = rt.sse.subscribe((frame) => {
        sseEvents.push({ event: frame.event, data: (frame.data ?? {}) as Record<string, unknown> });
      });

      // 1. 暂停态且仅 episode_title 变化（剧名、进度不变）：立即同步并推 SSE，且不刷新 lastHeartbeatAt
      clock.advance(60_000);
      healthPayload = {
        ...healthPayload,
        episode_title: "第2集",
      };
      const pausedRes = await rt.cinema.harvestRelayIfNeeded();
      expect(pausedRes.action).toBe("skipped_paused");
      const afterPaused = rt.cinema.getActiveSession()!;
      expect(afterPaused.metadata.episodeTitle).toBe("第2集");
      expect(afterPaused.metadata.isPaused).toBe(true);
      expect(afterPaused.lastHeartbeatAt).toBe(initialHeartbeat);
      expect(sseEvents.filter((e) => e.event === "activity.updated").length).toBe(1);

      // 无视觉变化重复轮询：不重复广播 SSE
      const pausedAgain = await rt.cinema.harvestRelayIfNeeded();
      expect(pausedAgain.action).toBe("skipped_paused");
      expect(sseEvents.filter((e) => e.event === "activity.updated").length).toBe(1);

      // 2. 切为播放且低缓冲（< relayThreshold）并改模式：同样即时同步 SSE 且不刷新心跳
      clock.advance(60_000);
      healthPayload = {
        ...healthPayload,
        is_paused: false,
        progress: "06:10 / 45:00",
        content_mode: "variety",
        content_mode_override: "variety",
      };
      const lowRes = await rt.cinema.harvestRelayIfNeeded();
      expect(lowRes.action).toBe("below_threshold");
      const afterLow = rt.cinema.getActiveSession()!;
      expect(afterLow.metadata.isPaused).toBe(false);
      expect(afterLow.metadata.progress).toBe("06:10 / 45:00");
      expect(afterLow.metadata.contentMode).toBe("variety");
      expect(afterLow.metadata.contentModeOverride).toBe("variety");
      expect(afterLow.lastHeartbeatAt).toBe(initialHeartbeat);
      expect(sseEvents.filter((e) => e.event === "activity.updated").length).toBe(2);
      unsub();

      // 3. cinema.get_frame_at: 合法 JPEG data URI 正常入媒体仓；非法文本 base64 不落盘垃圾文件
      const turnValid = await rt.engine.runTurn({ mode: "chat", userText: "回看15秒前" });
      const validSummary = (turnValid.message?.metadata?.toolSummary ?? []) as Array<{
        name?: string;
        previewImageUrl?: string;
      }>;
      expect(validSummary.find((t) => t.name === "cinema.get_frame_at")?.previewImageUrl).toMatch(
        /^\/api\/v1\/media\/[a-f0-9]+$/,
      );

      const countBeforeInvalid = rt.db
        .query("SELECT COUNT(*) AS cnt FROM media_assets WHERE origin = 'cinema_frame'")
        .get() as { cnt: number };
      frameAtMode = "invalid_b64";
      const turnInvalid = await rt.engine.runTurn({ mode: "chat", userText: "再回看一次" });
      const invalidSummary = (turnInvalid.message?.metadata?.toolSummary ?? []) as Array<{
        name?: string;
        previewImageUrl?: string;
      }>;
      expect(invalidSummary.find((t) => t.name === "cinema.get_frame_at")?.previewImageUrl).toBeUndefined();
      const countAfterInvalid = rt.db
        .query("SELECT COUNT(*) AS cnt FROM media_assets WHERE origin = 'cinema_frame'")
        .get() as { cnt: number };
      expect(countAfterInvalid.cnt).toBe(countBeforeInvalid.cnt);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("审查回归：纯四宫格锚点行不误触发 reusedGrid 无图摘要，真实纯画面事件不误标 reusedGrid，且 has_window=false 透传至会话与快照", async () => {
    const dataDir = await makeTempDir("psyber-cinema-window-");
    const clock = new VirtualClock(Date.parse("2026-12-07T09:45:00+08:00"), "Asia/Shanghai");
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

    let hasWindow = true;
    let pullStep = 0;

    const mockFetch = (async (input: string | URL) => {
      const u = new URL(typeof input === "string" ? input : input.toString());
      if (u.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: true,
            is_paused: false,
            has_window: hasWindow,
            active_drama: "请回答1988十周年",
            episode_title: "请回答1988十周年 E01",
            progress: "~00:00:33 / 1:32:58",
            content_mode: "variety",
            content_mode_override: "auto",
            subtitles_buffered: 0,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.pathname === "/resume" || u.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u.pathname === "/api/grid.jpg") {
        return new Response(jpegBytes, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      if (u.pathname === "/pull") {
        pullStep += 1;
        if (pullStep === 1) {
          // 首轮：有真实台词与四宫格
          return new Response(
            JSON.stringify({
              drama_name: "请回答1988十周年",
              episode_title: "请回答1988十周年 E01",
              latest_playback_progress: "~00:00:33 / 1:32:58",
              is_paused: false,
              has_window: true,
              content_mode: "variety",
              grid_image_path: "/tmp/grid_anchor.jpg",
              subtitles_timeline: ["[~00:00:32] 双门洞凤凰堂的巷弄里"],
              scene_texts_timeline: [],
              weaved_timeline: [
                "📍 画面 #1 (09:44:59)",
                "[~00:00:32] 「双门洞凤凰堂的巷弄里」",
              ],
              prompt_block: "<video_cowatch_context>首轮</video_cowatch_context>",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (pullStep === 2) {
          // 第 2 轮：丢窗且无新台词，weaved_timeline 只有 4 行「📍 画面 #N」锚点标题
          return new Response(
            JSON.stringify({
              drama_name: "请回答1988十周年",
              episode_title: "请回答1988十周年 E01",
              latest_playback_progress: "~00:00:33 / 1:32:58",
              is_paused: false,
              has_window: false,
              content_mode: "variety",
              grid_image_path: "/tmp/grid_anchor.jpg",
              subtitles_timeline: [],
              scene_texts_timeline: [],
              weaved_timeline: [
                "📍 画面 #1 (09:44:59) · 台词+切镜",
                "📍 画面 #2 (09:45:04) | 单人特写(中) · 台词+切镜",
                "📍 画面 #3 (09:45:10) | 多人同框(3人) · 台词+切镜",
                "📍 画面 #4 (~00:32) · 台词+切镜",
              ],
              prompt_block: "<video_cowatch_context>仅锚点</video_cowatch_context>",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        // 第 3 轮：虽然图相同且无 subtitles/scene_texts，但 weaved_timeline 含真实纯画面动作事件 -> 不应误标 reusedGrid
        return new Response(
          JSON.stringify({
            drama_name: "请回答1988十周年",
            episode_title: "请回答1988十周年 E01",
            latest_playback_progress: "~00:00:40 / 1:32:58",
            is_paused: false,
            has_window: true,
            content_mode: "variety",
            grid_image_path: "/tmp/grid_anchor.jpg",
            subtitles_timeline: [],
            scene_texts_timeline: [],
            weaved_timeline: [
              "📍 画面 #4 (~00:32)",
              "[~00:40] [⚡纯画面·动作剧变]",
            ],
            prompt_block: "<video_cowatch_context>纯画面动作</video_cowatch_context>",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      fetchImpl: mockFetch,
      startHeartbeatTimer: false,
      chatModel: {
        modelId: "mock-chat",
        contextWindow: 100_000,
        async *stream(): AsyncIterable<ChatStreamChunk> {
          yield { type: "text_delta", delta: "收到" };
        },
      },
    });

    try {
      // 1. 纯「📍 画面 #N」锚点 + reusedGrid=true 绝不应触发无图摘要
      expect(
        shouldDigestCinemaSnapshot({
          gridMediaHash: "a".repeat(64),
          reusedGrid: true,
          subtitlesCount: 0,
          sceneTextsCount: 0,
          weavedTimeline: [
            "📍 画面 #1 (09:44:59) · 台词+切镜",
            "📍 画面 #2 (09:45:04) | 单人特写(中) · 台词+切镜",
          ],
        }),
      ).toBe(false);
      // 含真实纯画面动作行时应允许摘要
      expect(
        shouldDigestCinemaSnapshot({
          gridMediaHash: "a".repeat(64),
          reusedGrid: true,
          subtitlesCount: 0,
          sceneTextsCount: 0,
          weavedTimeline: [
            "📍 画面 #4 (~00:32)",
            "[~00:40] [⚡纯画面·动作剧变]",
          ],
        }),
      ).toBe(true);

      await rt.cinema.start({ title: "请回答1988十周年" });

      // 2. /health 丢窗 -> 立即同步 hasWindow=false 并推 SSE（且不刷新 lastHeartbeatAt）
      const initialHb = rt.cinema.getActiveSession()!.lastHeartbeatAt;
      const sseEvents: Array<{ event: string }> = [];
      const unsub = rt.sse.subscribe((ev) => sseEvents.push({ event: ev.event }));

      clock.advance(20_000);
      hasWindow = false;
      const lostRes = await rt.cinema.harvestRelayIfNeeded();
      expect(lostRes.action).toBe("below_threshold");
      expect(rt.cinema.getActiveSession()?.metadata.hasWindow).toBe(false);
      expect(rt.cinema.getActiveSession()?.lastHeartbeatAt).toBe(initialHb);
      expect(sseEvents.filter((e) => e.event === "activity.updated").length).toBe(1);

      // 3. chat 拉取：第 1 轮正常；第 2 轮丢窗+纯锚点 -> reusedGrid=true 且 hasWindow=false + bridgeNote；第 3 轮有纯画面事件 -> reusedGrid 不为 true 且恢复 hasWindow=true
      const ctx1 = await rt.cinema.getActiveTurnContext({ mode: "chat", consume: true });
      expect(ctx1?.snapshot?.reusedGrid).toBeUndefined();
      expect(ctx1?.snapshot?.hasWindow).toBeUndefined();

      const ctx2 = await rt.cinema.getActiveTurnContext({ mode: "chat", consume: true });
      expect(ctx2?.snapshot?.reusedGrid).toBe(true);
      expect(ctx2?.snapshot?.hasWindow).toBe(false);
      expect(ctx2?.snapshot?.bridgeNote).toContain("暂未检测到视频窗口");
      expect(ctx2?.promptBlock).toContain("暂未检测到视频窗口");
      expect(shouldDigestCinemaSnapshot(ctx2!.snapshot!)).toBe(false);

      const ctx3 = await rt.cinema.getActiveTurnContext({ mode: "chat", consume: true });
      expect(ctx3?.snapshot?.reusedGrid).toBeUndefined();
      expect(ctx3?.snapshot?.hasWindow).toBeUndefined();
      expect(rt.cinema.getActiveSession()?.metadata.hasWindow).toBe(true);

      unsub();
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("全屏影院悬浮伴看态：/overlay 幂等切换 metadata.overlayMode、不刷新心跳、仅开启时向 Dynamic Tail 注入客观观看形态事实", async () => {
    const dataDir = await makeTempDir("psyber-cinema-overlay-");
    const clock = new VirtualClock(Date.parse("2026-12-11T02:00:00Z"), "Asia/Shanghai");
    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      startHeartbeatTimer: false,
    });
    try {
      if (rt.config.cinema) {
        rt.config.cinema.bridgeUrl = "";
        rt.config.cinema.autoStart = false;
      }
      const token = "psb_cinema_overlay_test";
      rt.config.auth.devices.push({
        deviceId: "dev-overlay",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      // 1. 无活跃伴看时调用 /overlay 应幂等返回 200 active=false
      const idleRes = await rt.app.request("/api/v1/activities/cinema/overlay", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
      expect(idleRes.status).toBe(200);
      expect(await idleRes.json()).toEqual({ ok: true, active: false, overlayMode: false });

      // 2. 参数非法返回 400
      const badRes = await rt.app.request("/api/v1/activities/cinema/overlay", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ enabled: "yes" }),
      });
      expect(badRes.status).toBe(400);

      // 3. 开启伴看后默认未开悬浮态
      const started = await rt.cinema.start({ title: "全屏观影测试剧" });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const initialHb = started.session.lastHeartbeatAt;

      const ctxOff = await rt.cinema.getActiveTurnContext({ mode: "chat", consume: false });
      expect(ctxOff?.promptBlock).not.toContain('view="fullscreen_overlay"');
      expect(ctxOff?.promptBlock).not.toContain("紧凑悬浮卡片");

      // 4. 开启悬浮态：更新 metadata.overlayMode、广播 activity.updated、不刷新 lastHeartbeatAt
      const sseEvents: Array<{ event: string }> = [];
      const unsub = rt.sse.subscribe((ev) => sseEvents.push({ event: ev.event }));
      clock.advance(15_000);

      const onRes = await rt.app.request("/api/v1/activities/cinema/overlay", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ enabled: true, sessionId: started.session.id }),
      });
      expect(onRes.status).toBe(200);
      const onJson = (await onRes.json()) as {
        ok: boolean;
        active: boolean;
        overlayMode: boolean;
        session?: { lastHeartbeatAt: number; metadata: Record<string, unknown> };
      };
      expect(onJson.ok).toBe(true);
      expect(onJson.active).toBe(true);
      expect(onJson.overlayMode).toBe(true);
      expect(onJson.session?.metadata.overlayMode).toBe(true);
      expect(onJson.session?.lastHeartbeatAt).toBe(initialHb);
      expect(sseEvents.filter((e) => e.event === "activity.updated").length).toBe(1);

      // 5. Dynamic Tail 常规路径与 replaySnapshot 路径均注入客观观看形态事实
      const ctxOn = await rt.cinema.getActiveTurnContext({ mode: "chat", consume: false });
      expect(ctxOn?.promptBlock).toContain('view="fullscreen_overlay"');
      expect(ctxOn?.promptBlock).toContain("紧凑悬浮卡片");

      const ctxReplay = await rt.cinema.getActiveTurnContext({
        mode: "chat",
        consume: false,
        replaySnapshot: ctxOn?.snapshot,
      });
      expect(ctxReplay?.promptBlock).toContain('view="fullscreen_overlay"');
      expect(ctxReplay?.promptBlock).toContain("紧凑悬浮卡片");

      // 6. 关闭悬浮态后立即撤除注入
      const offRes = await rt.app.request("/api/v1/activities/cinema/overlay", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      expect(offRes.status).toBe(200);
      expect(((await offRes.json()) as { overlayMode: boolean }).overlayMode).toBe(false);

      const ctxOffAgain = await rt.cinema.getActiveTurnContext({ mode: "chat", consume: false });
      expect(ctxOffAgain?.promptBlock).not.toContain('view="fullscreen_overlay"');
      expect(ctxOffAgain?.promptBlock).not.toContain("紧凑悬浮卡片");

      unsub();
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("主仓内置 cowatch 自动发现、COWATCH_DATA_DIR 默认隔离与已核实角色表自动同步至会话和架子", async () => {
    const dataDir = await makeTempDir("psyber-cinema-inrepo-");
    const clock = new VirtualClock(Date.parse("2026-12-16T10:00:00Z"), "Asia/Shanghai");

    let bridgeAlive = false;
    const spawnCalls: Array<{
      command: string;
      args: string[];
      cwd?: string;
      env: Record<string, string>;
    }> = [];

    const spawner: CinemaProcessSpawner = (opts) => {
      spawnCalls.push({
        command: opts.command,
        args: [...opts.args],
        cwd: opts.cwd,
        env: { ...opts.env },
      });
      let resolveExited!: (code: number | null) => void;
      const exited = new Promise<number | null>((resolve) => {
        resolveExited = resolve;
      });
      setTimeout(() => {
        bridgeAlive = true;
      }, 15);
      return {
        pid: 42001,
        exited,
        kill() {
          bridgeAlive = false;
          resolveExited(0);
        },
      };
    };

    const mockFetch: typeof fetch = (async (input) => {
      if (!bridgeAlive) throw new Error("ECONNREFUSED");
      const url = new URL(String(input));
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: true,
            active_drama: "同步测试剧",
            episode_title: "同步测试剧 第2集",
            progress: "10:00 / 45:00",
            content_mode: "drama",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/resume" || url.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname === "/pull") {
        return new Response(
          JSON.stringify({
            drama_name: "同步测试剧",
            episode_title: "同步测试剧 第2集",
            latest_playback_progress: "10:00 / 45:00",
            is_paused: false,
            content_mode: "drama",
            characters: [
              { name: "主角甲", aliases: "小甲", speech_relations: "主角", verified: true },
              { name: "未确认路人", verified: false },
            ],
            weaved_timeline: ["[10:00] 主角甲：出发吧"],
            prompt_block: "<video_cowatch_context>\n[10:00] 主角甲：出发吧\n</video_cowatch_context>",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/api/characters/import") {
        return new Response(
          JSON.stringify({
            ok: true,
            drama: "同步测试剧",
            imported: 1,
            created: 1,
            updated: 0,
            skipped: 0,
            errors: [],
            characters: [
              { name: "主角甲", aliases: "小甲", speech_relations: "主角", verified: true },
              { name: "搭档乙", aliases: "老乙", speech_relations: "搭档", verified: true },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      fetchImpl: mockFetch,
      cinemaProcessSpawner: spawner,
      cinemaStartPollIntervalMs: 10,
      cinemaKillGraceMs: 40,
      startHeartbeatTimer: false,
      chatModel: {
        modelId: "mock-chat",
        contextWindow: 100_000,
        async *stream(): AsyncIterable<ChatStreamChunk> {
          yield { type: "text_delta", delta: "ok" };
        },
      },
    });

    try {
      // 未配置 cwd 时应自动发现主仓内置 cowatch/ 并默认注入 COWATCH_DATA_DIR=<dataDir>/cowatch
      rt.config.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        autoStart: true,
        cwd: undefined,
        startTimeoutMs: 2000,
      };
      await saveConfig(dataDir, rt.config);

      const started = await rt.cinema.start({});
      expect(started.ok).toBe(true);
      expect(spawnCalls).toHaveLength(1);
      expect(spawnCalls[0]?.cwd).toMatch(/cowatch$/);
      expect(spawnCalls[0]?.env.COWATCH_DATA_DIR).toBe(path.join(dataDir, "cowatch"));

      // /pull 拉取到角色表后，应同步写入会话 metadata 并级联同步至架子 hub_items.meta.verifiedCharacters
      await rt.cinema.getActiveTurnContext({ mode: "chat", consume: true });
      const sessAfterPull = rt.cinema.getActiveSession();
      expect(sessAfterPull?.metadata.charactersCount).toBe(2);
      expect(Array.isArray(sessAfterPull?.metadata.verifiedCharacters)).toBe(true);
      expect((sessAfterPull?.metadata.verifiedCharacters as string[]).length).toBe(1);
      expect((sessAfterPull?.metadata.verifiedCharacters as string[])[0]).toContain("主角甲");

      const hubItemAfterPull = rt.hub.findItemByTitle("screen", "同步测试剧");
      expect(hubItemAfterPull).not.toBeNull();
      expect(hubItemAfterPull?.meta.verifiedCharacters).toEqual(["主角甲（又称：小甲） - 主角"]);

      // importCharacters 后，应即时把新角色列表同步回活跃会话与架子
      const impRes = await rt.cinema.importCharacters({
        drama: "同步测试剧",
        items: [{ name: "搭档乙", aliases: "老乙" }],
      });
      expect(impRes.ok).toBe(true);
      const hubItemAfterImport = rt.hub.findItemByTitle("screen", "同步测试剧");
      expect(hubItemAfterImport?.meta.verifiedCharacters).toEqual([
        "主角甲（又称：小甲） - 主角",
        "搭档乙（又称：老乙） - 搭档",
      ]);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("逐轮伴看摘要滚动前情：紧邻摘要注入、短间隔续聊提示、满 4 轮生成 runningSynopsis、历史重跑防穿越与换集隔离", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-cinema-prior-"));
    const clock = new VirtualClock(Date.UTC(2026, 6, 10, 12, 0, 0), "Asia/Shanghai");

    const turnDigestCalls: Array<{ systemPrompt: string; userText: string }> = [];
    const synopsisCalls: Array<{ systemPrompt: string; userText: string }> = [];
    let turnSeq = 0;

    const digestModel: ChatModelClient = {
      modelId: "mock-prior-digest",
      contextWindow: 128_000,
      async *stream(req): AsyncIterable<ChatStreamChunk> {
        const userText = req.messages
          .map((m) =>
            typeof m.content === "string"
              ? m.content
              : Array.isArray(m.content)
                ? m.content.map((p) => (p.type === "text" ? p.text : "[IMG]")).join("\n")
                : "",
          )
          .join("\n");
        if (req.systemPrompt?.includes("滚动前情备忘整理器")) {
          synopsisCalls.push({ systemPrompt: req.systemPrompt, userText });
          yield {
            type: "text_delta",
            delta: "全局备忘：主角甲（陈安）在医院走廊撞见可疑男子并一路追查到老宅。",
          };
          return;
        }
        turnDigestCalls.push({ systemPrompt: req.systemPrompt ?? "", userText });
        turnSeq += 1;
        yield {
          type: "text_delta",
          delta: `第${turnSeq}轮客观摘要：陈安继续跟进线索并出现新进展。`,
        };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      digestModel,
      startHeartbeatTimer: false,
      chatModel: {
        modelId: "mock-chat",
        contextWindow: 100_000,
        async *stream(): AsyncIterable<ChatStreamChunk> {
          yield { type: "text_delta", delta: "ok" };
        },
      },
    });

    try {
      const start = await rt.cinema.start({ title: "悬疑新片" });
      expect(start.ok).toBe(true);
      if (!start.ok) return;
      const sessionId = start.session.id;
      const chatSid = rt.engine.getActiveSessionId();

      const appendCinemaTurn = (opts: {
        progress: string;
        episodeTitle?: string;
        subtitlesCount?: number;
        line: string;
      }) => {
        const { event } = rt.events.append({
          sessionId: chatSid,
          role: "user",
          kind: "chat",
          activity: "cinema",
          content: `讨论：${opts.line}`,
        });
        const snap = {
          sessionId,
          title: "悬疑新片",
          ...(opts.episodeTitle ? { episodeTitle: opts.episodeTitle } : {}),
          progress: opts.progress,
          subtitlesCount: opts.subtitlesCount ?? 6,
          weavedTimeline: [`[${opts.progress.split("/")[0]?.trim()}] 「${opts.line}」`],
          verifiedCharacters: ["Chen An（又称：演员甲）"],
        };
        rt.events.setCinemaSnapshot(event.id, snap);
        return { event, snap };
      };

      // 第 1 轮：无前情，且人名规则应提示中文字幕优先统一中文名
      const r1 = appendCinemaTurn({ progress: "00:05:00 / 02:00:00", line: "陈安推开档案室大门" });
      await rt.engine.scheduleCinemaDigest({ eventId: r1.event.id, snapshot: r1.snap });
      await rt.engine.waitForPendingDigests();
      expect(turnDigestCalls).toHaveLength(1);
      expect(turnDigestCalls[0]!.userText).not.toContain("紧邻前几轮已记录摘要");
      expect(turnDigestCalls[0]!.systemPrompt).toContain("优先统一使用中文字幕中的中文人名");

      // 第 2 轮：距第 1 轮仅推进 15 秒且少台词 -> 带入第 1 轮摘要 + 短间隔同场续聊提示
      const r2 = appendCinemaTurn({
        progress: "00:05:15 / 02:00:00",
        subtitlesCount: 4,
        line: "桌上只有半张烧焦的收据",
      });
      await rt.engine.scheduleCinemaDigest({ eventId: r2.event.id, snapshot: r2.snap });
      await rt.engine.waitForPendingDigests();
      expect(turnDigestCalls).toHaveLength(2);
      expect(turnDigestCalls[1]!.userText).toContain("[00:05:00] 第1轮客观摘要");
      expect(turnDigestCalls[1]!.userText).toContain("仅推进约 15 秒");

      // 第 3、4 轮：推进到第 4 轮后自动生成本场首版 runningSynopsis
      const r3 = appendCinemaTurn({ progress: "00:18:00 / 02:00:00", line: "老宅地下室传来脚步声" });
      await rt.engine.scheduleCinemaDigest({ eventId: r3.event.id, snapshot: r3.snap });
      await rt.engine.waitForPendingDigests();
      expect(synopsisCalls).toHaveLength(0);

      const r4 = appendCinemaTurn({ progress: "00:32:00 / 02:00:00", line: "黑衣人亮出旧警徽" });
      await rt.engine.scheduleCinemaDigest({ eventId: r4.event.id, snapshot: r4.snap });
      await rt.engine.waitForPendingDigests();
      expect(synopsisCalls).toHaveLength(1);
      expect(rt.cinema.getActiveSession()?.metadata.runningSynopsis).toContain("全局备忘：主角甲（陈安）");

      // 第 5 轮：同时获得 runningSynopsis（全局备忘）+ 紧邻前几轮摘要
      const r5 = appendCinemaTurn({ progress: "00:46:00 / 02:00:00", line: "陈安在天台质问对方" });
      await rt.engine.scheduleCinemaDigest({ eventId: r5.event.id, snapshot: r5.snap });
      await rt.engine.waitForPendingDigests();
      expect(turnDigestCalls).toHaveLength(5);
      expect(turnDigestCalls[4]!.userText).toContain("本场已演主线备忘");
      expect(turnDigestCalls[4]!.userText).toContain("全局备忘：主角甲（陈安）");
      expect(turnDigestCalls[4]!.userText).toContain("[00:32:00] 第4轮客观摘要");
      expect(turnDigestCalls[4]!.userText).not.toContain("仅推进约");

      // 手动重跑第 1 轮（force: true）：严格防穿越，绝不把后面才生成的 runningSynopsis 或第 2–5 轮摘要剧透给第 1 轮
      await rt.engine.scheduleCinemaDigest({
        eventId: r1.event.id,
        snapshot: r1.snap,
        force: true,
      });
      await rt.engine.waitForPendingDigests();
      expect(turnDigestCalls).toHaveLength(6);
      expect(turnDigestCalls[5]!.userText).not.toContain("全局备忘");
      expect(turnDigestCalls[5]!.userText).not.toContain("第2轮客观摘要");
      expect(turnDigestCalls[5]!.userText).not.toContain("第4轮客观摘要");

      // 换集隔离：切换到 S1E02 后，S1E01 的摘要不会混入 S1E02 前情
      const ep1 = appendCinemaTurn({
        episodeTitle: "S1E01",
        progress: "00:40:00 / 00:45:00",
        line: "第一集结尾反转",
      });
      await rt.engine.scheduleCinemaDigest({ eventId: ep1.event.id, snapshot: ep1.snap });
      await rt.engine.waitForPendingDigests();

      const ep2 = appendCinemaTurn({
        episodeTitle: "S1E02",
        progress: "00:02:00 / 00:45:00",
        line: "第二集全新开场",
      });
      await rt.engine.scheduleCinemaDigest({ eventId: ep2.event.id, snapshot: ep2.snap });
      await rt.engine.waitForPendingDigests();
      const ep2Call = turnDigestCalls[turnDigestCalls.length - 1]!;
      expect(ep2Call.userText).not.toContain("第7轮客观摘要");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("伴看剧情专属槽位 cinema_digest：独立路由、留空回落 digest、绝不回落 chat，并与附件 digest 分流", async () => {
    const dataDir = await makeTempDir("psyber-cinema-slot-split-");
    const defaultCfg = await loadOrCreateConfig(dataDir, Date.now());
    const creds = {
      apiKeys: { google: "test-key" },
      channelTokens: {},
    };
    const baseCfg = {
      ...defaultCfg,
      llm: {
        ...defaultCfg.llm,
        thinking: { enabled: false },
        providers: {
          google: {
            kind: "google" as const,
            authMode: "api_key" as const,
            models: ["chat-model", "lite-model", "flash-logic-model"],
          },
        },
        slots: {
          chat: { provider: "google", model: "chat-model" },
        },
      },
    };

    // 1. 仅配置 chat 时：cinema_digest 绝不回落 chat
    expect(isCinemaDigestSlotConfigured(baseCfg)).toBe(false);
    expect(resolveByokSlot(baseCfg, creds, "cinema_digest").ok).toBe(false);

    // 2. 配置 digest 但留空 cinema_digest：平滑回落到 digest
    const withDigestCfg = {
      ...baseCfg,
      llm: {
        ...baseCfg.llm,
        slots: {
          ...baseCfg.llm.slots,
          digest: { provider: "google", model: "lite-model" },
        },
      },
    };
    expect(isCinemaDigestSlotConfigured(withDigestCfg)).toBe(true);
    const fb = resolveByokSlot(withDigestCfg, creds, "cinema_digest");
    expect(fb.ok).toBe(true);
    if (fb.ok) expect(fb.slot.modelId).toBe("lite-model");

    // 3. 显式配置 cinema_digest：优先使用独立逻辑轻模型，不影响附件 digest
    const withBothCfg = {
      ...withDigestCfg,
      llm: {
        ...withDigestCfg.llm,
        slots: {
          ...withDigestCfg.llm.slots,
          cinema_digest: { provider: "google", model: "flash-logic-model" },
        },
      },
    };
    const resolvedCinema = resolveByokSlot(withBothCfg, creds, "cinema_digest");
    const resolvedDigest = resolveByokSlot(withBothCfg, creds, "digest");
    expect(resolvedCinema.ok).toBe(true);
    expect(resolvedDigest.ok).toBe(true);
    if (resolvedCinema.ok) expect(resolvedCinema.slot.modelId).toBe("flash-logic-model");
    if (resolvedDigest.ok) expect(resolvedDigest.slot.modelId).toBe("lite-model");

    // 4. 端到端分流：bootPsyberRuntime 同时注入 digestModel 与 cinemaDigestModel 时，伴看逐轮摘要走 cinemaDigestModel、绝不打扰附件 digestModel
    const clock = new VirtualClock(Date.UTC(2026, 6, 11, 12, 0, 0), "Asia/Shanghai");
    let attachCalls = 0;
    let cinemaCalls = 0;
    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      startHeartbeatTimer: false,
      chatModel: {
        modelId: "mock-chat",
        contextWindow: 100_000,
        async *stream() {
          yield { type: "text_delta", delta: "ok" };
        },
      },
      digestModel: {
        modelId: "mock-attach-lite",
        contextWindow: 100_000,
        async *stream() {
          attachCalls += 1;
          yield { type: "text_delta", delta: "普通附件摘要" };
        },
      },
      cinemaDigestModel: {
        modelId: "mock-cinema-flash",
        contextWindow: 100_000,
        async *stream() {
          cinemaCalls += 1;
          yield { type: "text_delta", delta: "伴看专属模型生成的剧情摘要。" };
        },
      },
    });
    try {
      const start = await rt.cinema.start({ title: "分流测试片" });
      expect(start.ok).toBe(true);
      if (!start.ok) return;
      const { event } = rt.events.append({
        sessionId: rt.engine.getActiveSessionId(),
        role: "user",
        kind: "chat",
        activity: "cinema",
        content: "这幕好紧张",
      });
      const snap = {
        sessionId: start.session.id,
        title: "分流测试片",
        progress: "00:12:00 / 01:40:00",
        subtitlesCount: 5,
        weavedTimeline: ["[00:12:00] 「快关门，有人追上来了！」"],
      };
      rt.events.setCinemaSnapshot(event.id, snap);
      await rt.engine.scheduleCinemaDigest({ eventId: event.id, snapshot: snap });
      await rt.engine.waitForPendingDigests();
      expect(cinemaCalls).toBe(1);
      expect(attachCalls).toBe(0);
      expect(rt.events.getById(event.id)?.metadata?.cinemaDigest).toBe("伴看专属模型生成的剧情摘要。");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("结束伴看与定时接力/自愈并发时绝不复活采集进程（覆盖 19:25:38 同源竞态）", async () => {
    const dataDir = await makeTempDir("psyber-cinema-end-race-");
    const clock = new VirtualClock(Date.UTC(2026, 11, 27, 11, 25, 0), "Asia/Shanghai");
    let bridgeAlive = false;
    let bridgeActive = true;
    const spawnCalls: Array<{ signals: string[] }> = [];
    let releaseFirstExit!: () => void;
    let onFirstKilled!: () => void;
    const firstKilled = new Promise<void>((resolve) => {
      onFirstKilled = resolve;
    });

    const spawnProcess: CinemaProcessSpawner = () => {
      const idx = spawnCalls.length;
      const entry = { signals: [] as string[] };
      spawnCalls.push(entry);
      bridgeAlive = true;
      bridgeActive = true;
      let resolveExited!: (code: number | null) => void;
      const exited = new Promise<number | null>((resolve) => {
        resolveExited = resolve;
      });
      return {
        pid: 9000 + idx,
        exited,
        stderr: null,
        kill(signal) {
          entry.signals.push(String(signal ?? "SIGTERM"));
          bridgeAlive = false;
          if (idx === 0) {
            onFirstKilled();
            // 暂缓退出，模拟 stopManagedBridge() 尚未结束期间定时巡检跑进来看到桥接离线
            void new Promise<void>((resolve) => {
              releaseFirstExit = resolve;
            }).then(() => resolveExited(0));
            return;
          }
          resolveExited(0);
        },
      };
    };

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (!bridgeAlive) throw new TypeError("ECONNREFUSED");
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: bridgeActive,
            has_window: true,
            active_drama: "竞态测试片",
            progress: "00:10:00 / 01:40:00",
            is_paused: false,
            subtitles_buffered: 5,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/resume") {
        bridgeActive = true;
        return new Response(JSON.stringify({ ok: true, cowatch: true }), { status: 200 });
      }
      if (url.pathname === "/pause") {
        bridgeActive = false;
        return new Response(JSON.stringify({ ok: true, cowatch: false }), { status: 200 });
      }
      if (url.pathname === "/set_audio_rewind") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      startHeartbeatTimer: false,
      fetchImpl: mockFetch,
      cinemaProcessSpawner: spawnProcess,
      cinemaStartPollIntervalMs: 15,
      cinemaKillGraceMs: 500,
    });
    try {
      const cfg = await loadOrCreateConfig(dataDir, clock.now());
      cfg.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        ...cfg.cinema,
        bridgeUrl: "http://127.0.0.1:18911",
        command: "mock-cowatch",
        args: ["serve"],
        autoStart: true,
        stopOnEnd: true,
      };
      await saveConfig(dataDir, cfg);
      rt.config.cinema = cfg.cinema;

      const started = await rt.cinema.start({ title: "竞态测试片" });
      expect(started.ok).toBe(true);
      expect(spawnCalls).toHaveLength(1);

      const endPromise = rt.cinema.end({ reason: "user_ended" });
      await firstKilled;
      // 模拟 end() 正在停流、桥接已断线时定时接力并发触发（此前会命中 maybeAutoRecoverBridge 重新拉起新进程）
      const relayRes = await rt.cinema.harvestRelayIfNeeded();
      expect(relayRes.action).toBe("idle");
      releaseFirstExit();

      const endRes = await endPromise;
      expect(endRes.ok).toBe(true);
      expect(spawnCalls).toHaveLength(1);
      expect(rt.cinema.hasManagedProcess()).toBe(false);
      expect(rt.cinema.getActiveSession()).toBeNull();
    } finally {
      releaseFirstExit?.();
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("in-process 自愈启动在途时执行 end()：启动完成后立即自毁，不留无主采集引擎", async () => {
    const dataDir = await makeTempDir("psyber-cinema-inproc-race-");
    const clock = new VirtualClock(Date.UTC(2026, 11, 27, 11, 30, 0), "Asia/Shanghai");
    let running = false;
    let startCalls = 0;
    let stopCalls = 0;
    let enteredRecoverStart!: () => void;
    let releaseRecoverStart!: () => void;
    const recoverStartEntered = new Promise<void>((resolve) => {
      enteredRecoverStart = resolve;
    });

    const fakeBridge = {
      isRunning: () => running,
      async startAsync() {
        startCalls += 1;
        enteredRecoverStart();
        await new Promise<void>((resolve) => {
          releaseRecoverStart = resolve;
        });
        running = true;
      },
      async stop() {
        stopCalls += 1;
        running = false;
      },
      async requestJson(_method: "GET" | "POST", relPath: string) {
        if (!running) return { ok: false as const, error: "进程内伴看引擎未启动" };
        if (relPath === "/health") {
          return {
            ok: true as const,
            data: { ok: true, cowatch: true, has_window: true, active_drama: "测试片" },
          };
        }
        return { ok: true as const, data: { ok: true } };
      },
      async readImage() {
        return null;
      },
      async extractAudioClip() {
        return { ok: false as const, code: "UNAVAILABLE" as const, error: "mock" };
      },
    } as unknown as InProcessCoWatchBridge;

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      startHeartbeatTimer: false,
    });
    const plugin = new CinemaActivityPlugin({
      db: rt.db,
      events: rt.events,
      clock,
      dataDir,
      getConfig: () => rt.config,
      getActiveSessionId: () => rt.engine.getActiveSessionId(),
      inProcessBridge: fakeBridge,
      allowAutoSpawn: true,
    });
    try {
      // 先用已运行态插入一条活跃伴看会话
      running = true;
      const started = await plugin.start({ title: "恢复竞态片" });
      expect(started.ok).toBe(true);
      // 模拟采集引擎意外离线，recoverOnBoot() 正在 startAsync() 等待中
      running = false;
      const recoverPromise = plugin.recoverOnBoot();
      await recoverStartEntered;
      expect(startCalls).toBe(1);

      // 此时用户点击结束伴看
      const endRes = await plugin.end({ reason: "user_ended" });
      expect(endRes.ok).toBe(true);

      // 随后 startAsync() 才返回完成：必须立即 stop() 回收，不得留下无人监管的 running=true 引擎
      releaseRecoverStart();
      const recoverRes = await recoverPromise;
      expect(recoverRes.recovered).toBe(false);
      expect(running).toBe(false);
      expect(stopCalls).toBeGreaterThanOrEqual(1);
      expect(plugin.hasManagedProcess()).toBe(false);
    } finally {
      releaseRecoverStart?.();
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("独看模式 end() 拉完尾段字幕后立即停流释放屏幕共享，不等慢摘要模型返回", async () => {
    const dataDir = await makeTempDir("psyber-cinema-solo-fast-stop-");
    const clock = new VirtualClock(Date.UTC(2026, 11, 27, 12, 0, 0), "Asia/Shanghai");
    let bridgeAlive = false;
    const signals: string[] = [];
    let digestStartedResolve!: () => void;
    let releaseDigest!: () => void;
    const digestStarted = new Promise<void>((resolve) => {
      digestStartedResolve = resolve;
    });

    const spawnProcess: CinemaProcessSpawner = () => {
      bridgeAlive = true;
      let resolveExited!: (code: number | null) => void;
      const exited = new Promise<number | null>((resolve) => {
        resolveExited = resolve;
      });
      return {
        pid: 9123,
        exited,
        stderr: null,
        kill(signal) {
          signals.push(String(signal ?? "SIGTERM"));
          bridgeAlive = false;
          resolveExited(0);
        },
      };
    };

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (!bridgeAlive) throw new TypeError("ECONNREFUSED");
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: true,
            has_window: true,
            active_drama: "独看电影",
            progress: "01:40:00 / 02:00:00",
            is_paused: false,
            subtitles_buffered: 3,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/pull") {
        return new Response(
          JSON.stringify({
            drama_name: "独看电影",
            latest_playback_progress: "01:40:00 / 02:00:00",
            has_window: true,
            weaved_timeline: ["[01:39:50] 「真相就在这封信里。」"],
            subtitles_timeline: ["[01:39:50] 「真相就在这封信里。」"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      startHeartbeatTimer: false,
      fetchImpl: mockFetch,
      cinemaProcessSpawner: spawnProcess,
      cinemaStartPollIntervalMs: 15,
      cinemaDigestModel: {
        modelId: "mock-slow-digest",
        contextWindow: 100_000,
        async *stream() {
          digestStartedResolve();
          await new Promise<void>((resolve) => {
            releaseDigest = resolve;
          });
          yield { type: "text_delta", delta: "尾段收尾摘要：主角拿到关键信件。" };
        },
      },
    });
    try {
      const cfg = await loadOrCreateConfig(dataDir, clock.now());
      cfg.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        ...cfg.cinema,
        bridgeUrl: "http://127.0.0.1:18912",
        command: "mock-cowatch",
        args: ["serve"],
        autoStart: true,
        stopOnEnd: true,
      };
      await saveConfig(dataDir, cfg);
      rt.config.cinema = cfg.cinema;

      const started = await rt.cinema.start({ title: "独看电影", mode: "solo" });
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      const endPromise = rt.cinema.end({ sessionId: started.session.id, reason: "user_ended" });
      await digestStarted;
      // 关键断言：慢摘要模型还未返回时，采集进程必须已经收到 SIGTERM 并释放屏幕共享
      expect(signals).toEqual(["SIGTERM"]);
      expect(bridgeAlive).toBe(false);
      expect(rt.cinema.hasManagedProcess()).toBe(false);

      releaseDigest();
      const endRes = await endPromise;
      expect(endRes.ok).toBe(true);
      const row = rt.db
        .query("SELECT metadata FROM activity_sessions WHERE id = ?")
        .get(started.session.id) as { metadata: string };
      const meta = JSON.parse(row.metadata) as {
        soloRelaySegments?: Array<{ content: string; summarized: boolean }>;
      };
      expect(meta.soloRelaySegments?.[0]?.content).toBe("尾段收尾摘要：主角拿到关键信件。");
      expect(meta.soloRelaySegments?.[0]?.summarized).toBe(true);
    } finally {
      releaseDigest?.();
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("旧 recoverAndSyncBridge 过期后绝不误杀新会话 B 进程，也不会抬高代次打断 start()", async () => {
    const dataDir = await makeTempDir("psyber-cinema-stale-recover-");
    const clock = new VirtualClock(Date.UTC(2026, 11, 27, 12, 10, 0), "Asia/Shanghai");
    const spawnEntries: Array<{ pid: number; signals: string[] }> = [];
    const state: { activePid: number | null; blockedResume: boolean } = {
      activePid: null,
      blockedResume: false,
    };
    let firstRecoverResumeStartedResolve!: () => void;
    let releaseFirstRecoverResume!: () => void;
    const firstRecoverResumeStarted = new Promise<void>((resolve) => {
      firstRecoverResumeStartedResolve = resolve;
    });

    const spawnProcess: CinemaProcessSpawner = () => {
      const pid = 9200 + spawnEntries.length;
      const entry = { pid, signals: [] as string[] };
      spawnEntries.push(entry);
      state.activePid = pid;
      let resolveExited!: (code: number | null) => void;
      const exited = new Promise<number | null>((resolve) => {
        resolveExited = resolve;
      });
      return {
        pid,
        exited,
        stderr: null,
        kill(signal) {
          entry.signals.push(String(signal ?? "SIGTERM"));
          if (state.activePid === pid) state.activePid = null;
          resolveExited(0);
        },
      };
    };

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (state.activePid === null) throw new TypeError("ECONNREFUSED");
      if (url.pathname === "/resume" && !state.blockedResume) {
        state.blockedResume = true;
        firstRecoverResumeStartedResolve();
        await new Promise<void>((resolve) => {
          releaseFirstRecoverResume = resolve;
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: true,
            has_window: true,
            active_drama: state.activePid === 9200 ? "旧会话A" : "新会话B",
            progress: "00:05:00 / 01:30:00",
            is_paused: false,
            subtitles_buffered: 1,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      startHeartbeatTimer: false,
      fetchImpl: mockFetch,
      cinemaProcessSpawner: spawnProcess,
      cinemaStartPollIntervalMs: 15,
    });
    try {
      const cfg = await loadOrCreateConfig(dataDir, clock.now());
      cfg.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        ...cfg.cinema,
        bridgeUrl: "http://127.0.0.1:18913",
        command: "mock-cowatch",
        args: ["serve"],
        autoStart: true,
        stopOnEnd: true,
      };
      await saveConfig(dataDir, cfg);
      rt.config.cinema = cfg.cinema;

      // 先插入一条活跃会话 A（当前模拟桥接掉线）
      rt.db
        .query(
          `INSERT INTO activity_sessions
           (id, slug, title, topic_hint, status, start_event_id, started_at, last_heartbeat_at, metadata)
           VALUES ('sess_a', 'cinema', '旧会话A', '旧会话A', 'active', '', ?, ?, ?)`,
        )
        .run(clock.now(), clock.now(), JSON.stringify({ watchMode: "together" }));

      // 发起旧自愈任务：它拉起进程 9200 后释放 launchMutex，卡在 /resume 阶段
      const staleRecoverPromise = rt.cinema.recoverOnBoot();
      await firstRecoverResumeStarted;
      expect(state.activePid).toBe(9200);

      // 期间结束 A（停掉 9200），并立即开启新会话 B（拉起进程 9201）
      const endA = await rt.cinema.end({ sessionId: "sess_a", reason: "user_ended" });
      expect(endA.ok).toBe(true);
      const startB = await rt.cinema.start({ title: "新会话B" });
      expect(startB.ok).toBe(true);
      expect(spawnEntries).toHaveLength(2);
      expect(state.activePid).toBe(9201);

      // 放行旧自愈：它醒来后看到代次已变更，绝不能误杀会话 B 的采集进程 9201
      releaseFirstRecoverResume();
      const staleRes = await staleRecoverPromise;
      expect(staleRes.recovered).toBe(false);
      expect(state.activePid).toBe(9201);
      expect(spawnEntries[1]?.signals).toEqual([]);
      expect(rt.cinema.hasManagedProcess()).toBe(true);
      expect(rt.cinema.getActiveSession()?.title).toBe("新会话B");
    } finally {
      releaseFirstRecoverResume?.();
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("solo 慢摘要期间并发 end() 复用同一收尾结果，且拒绝 setWatchMode/recordFrame", async () => {
    const dataDir = await makeTempDir("psyber-cinema-solo-end-dedupe-");
    const clock = new VirtualClock(Date.UTC(2026, 11, 27, 12, 20, 0), "Asia/Shanghai");
    let bridgeAlive = false;
    let pullCalls = 0;
    let digestStartedResolve!: () => void;
    let releaseDigest!: () => void;
    const digestStarted = new Promise<void>((resolve) => {
      digestStartedResolve = resolve;
    });

    const spawnProcess: CinemaProcessSpawner = () => {
      bridgeAlive = true;
      let resolveExited!: (code: number | null) => void;
      const exited = new Promise<number | null>((resolve) => {
        resolveExited = resolve;
      });
      return {
        pid: 9301,
        exited,
        stderr: null,
        kill() {
          bridgeAlive = false;
          resolveExited(0);
        },
      };
    };

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (!bridgeAlive) throw new TypeError("ECONNREFUSED");
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: true,
            has_window: true,
            active_drama: "去重独看片",
            progress: "00:40:00 / 01:30:00",
            is_paused: false,
            subtitles_buffered: 2,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/pull") {
        pullCalls += 1;
        return new Response(
          JSON.stringify({
            drama_name: "去重独看片",
            latest_playback_progress: "00:40:00 / 01:30:00",
            has_window: true,
            weaved_timeline: ["[00:39:50] 「我们马上出发。」"],
            subtitles_timeline: ["[00:39:50] 「我们马上出发。」"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      startHeartbeatTimer: false,
      fetchImpl: mockFetch,
      cinemaProcessSpawner: spawnProcess,
      cinemaStartPollIntervalMs: 15,
      cinemaDigestModel: {
        modelId: "mock-slow-dedupe-digest",
        contextWindow: 100_000,
        async *stream() {
          digestStartedResolve();
          await new Promise<void>((resolve) => {
            releaseDigest = resolve;
          });
          yield { type: "text_delta", delta: "尾段摘要：众人决定出发。" };
        },
      },
    });
    try {
      const cfg = await loadOrCreateConfig(dataDir, clock.now());
      cfg.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        ...cfg.cinema,
        bridgeUrl: "http://127.0.0.1:18914",
        command: "mock-cowatch",
        args: ["serve"],
        autoStart: true,
        stopOnEnd: true,
      };
      await saveConfig(dataDir, cfg);
      rt.config.cinema = cfg.cinema;

      const started = await rt.cinema.start({ title: "去重独看片", mode: "solo" });
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      const firstEnd = rt.cinema.end({ sessionId: started.session.id, reason: "user_ended" });
      await digestStarted;

      // 慢摘要期间：重复 end() 复用同一收尾；切模式和手动上报帧均被拒绝
      const secondEnd = rt.cinema.end({ sessionId: started.session.id, reason: "user_ended" });
      const thirdEnd = rt.cinema.end({ reason: "user_ended" });
      const switchRes = await rt.cinema.setWatchMode("together", { sessionId: started.session.id });
      const frameRes = rt.cinema.recordFrame({
        sessionId: started.session.id,
        positionSec: 2500,
        playbackState: "playing",
      });
      expect(switchRes.ok).toBe(false);
      expect(frameRes.ok).toBe(false);

      releaseDigest();
      const [r1, r2, r3] = await Promise.all([firstEnd, secondEnd, thirdEnd]);
      expect(r1.ok).toBe(true);
      expect(r2).toEqual(r1);
      expect(r3).toEqual(r1);
      expect(pullCalls).toBe(1);

      const row = rt.db
        .query("SELECT status, metadata FROM activity_sessions WHERE id = ?")
        .get(started.session.id) as { status: string; metadata: string };
      expect(row.status).toBe("ended");
      const meta = JSON.parse(row.metadata) as { bridgeConnected?: boolean };
      expect(meta.bridgeConnected).toBe(false);
    } finally {
      releaseDigest?.();
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("solo 模式 end() 处于尾段 /pull 窗口时，并发 recoverOnBoot 不会抢先停掉桥接导致丢尾段", async () => {
    const dataDir = await makeTempDir("psyber-cinema-solo-pull-shield-");
    const clock = new VirtualClock(Date.UTC(2026, 11, 27, 12, 30, 0), "Asia/Shanghai");
    let bridgeAlive = false;
    let pullStartedResolve!: () => void;
    let releasePull!: () => void;
    const signals: string[] = [];
    const pullStarted = new Promise<void>((resolve) => {
      pullStartedResolve = resolve;
    });

    const spawnProcess: CinemaProcessSpawner = () => {
      bridgeAlive = true;
      let resolveExited!: (code: number | null) => void;
      const exited = new Promise<number | null>((resolve) => {
        resolveExited = resolve;
      });
      return {
        pid: 9401,
        exited,
        stderr: null,
        kill(signal) {
          signals.push(String(signal ?? "SIGTERM"));
          bridgeAlive = false;
          resolveExited(0);
        },
      };
    };

    const mockFetch: typeof fetch = (async (input) => {
      const url = new URL(String(input));
      if (!bridgeAlive) throw new TypeError("ECONNREFUSED");
      if (url.pathname === "/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            cowatch: true,
            has_window: true,
            active_drama: "尾段保护电影",
            progress: "01:10:00 / 01:30:00",
            is_paused: false,
            subtitles_buffered: 3,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/pull") {
        pullStartedResolve();
        await new Promise<void>((resolve) => {
          releasePull = resolve;
        });
        if (!bridgeAlive) {
          throw new TypeError("ECONNREFUSED");
        }
        return new Response(
          JSON.stringify({
            drama_name: "尾段保护电影",
            latest_playback_progress: "01:10:00 / 01:30:00",
            has_window: true,
            weaved_timeline: ["[01:09:50] 「最后这一句台词不能丢。」"],
            subtitles_timeline: ["[01:09:50] 「最后这一句台词不能丢。」"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      startHeartbeatTimer: false,
      fetchImpl: mockFetch,
      cinemaProcessSpawner: spawnProcess,
      cinemaStartPollIntervalMs: 15,
    });
    try {
      const cfg = await loadOrCreateConfig(dataDir, clock.now());
      cfg.cinema = {
        ...DEFAULT_CINEMA_CONFIG,
        ...cfg.cinema,
        bridgeUrl: "http://127.0.0.1:18915",
        command: "mock-cowatch",
        args: ["serve"],
        autoStart: true,
        stopOnEnd: true,
      };
      await saveConfig(dataDir, cfg);
      rt.config.cinema = cfg.cinema;

      const started = await rt.cinema.start({ title: "尾段保护电影", mode: "solo" });
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      const endPromise = rt.cinema.end({ sessionId: started.session.id, reason: "user_ended" });
      await pullStarted;

      // 在 /pull 尚未完成时并发调用 recoverOnBoot()：必须直接放弃，不得抢杀桥接
      const recoverRes = await rt.cinema.recoverOnBoot();
      expect(recoverRes.recovered).toBe(false);
      expect(bridgeAlive).toBe(true);
      expect(signals).toEqual([]);

      releasePull();
      const endRes = await endPromise;
      expect(endRes.ok).toBe(true);
      expect(signals).toEqual(["SIGTERM"]);

      const row = rt.db
        .query("SELECT metadata FROM activity_sessions WHERE id = ?")
        .get(started.session.id) as { metadata: string };
      const meta = JSON.parse(row.metadata) as {
        soloRelaySegments?: Array<{ content: string }>;
      };
      expect(meta.soloRelaySegments?.[0]?.content).toContain("最后这一句台词不能丢");
    } finally {
      releasePull?.();
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("按电影节奏收割（九宫格满格主轨、防半句截断与对白停顿气口）及拆 2 张分镜图多图注入", async () => {
    const dataDir = await makeTempDir("psyber-cinema-rhythm-");
    const clock = new VirtualClock(Date.parse("2026-12-29T08:00:00Z"), "Asia/Shanghai");
    let healthPayload: Record<string, unknown> = {
      ok: true,
      cowatch: true,
      is_paused: false,
      has_window: true,
      active_drama: "节奏电影",
      episode_title: "节奏电影",
      progress: "00:10:00 / 02:00:00",
      subtitles_buffered: 12,
      unpulled_keyframes: 9,
      unpulled_scene_frames: 9,
      seconds_since_last_sub: 1.0,
      last_event_was_scene_cut: false,
    };
    const jpg1 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x01, 0xff, 0xd9]);
    const jpg2 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x02, 0xff, 0xd9]);
    let pullCalls = 0;
    let failGrid0 = false;
    let failGrid1 = false;

    const mockFetch = (async (input: string | URL | Request) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (u.pathname === "/health") {
        return new Response(JSON.stringify(healthPayload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.pathname === "/resume" || u.pathname === "/pause") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.pathname === "/pull") {
        pullCalls += 1;
        return new Response(
          JSON.stringify({
            drama_name: "节奏电影",
            episode_title: "节奏电影",
            latest_playback_progress: String(healthPayload.progress || "00:10:00 / 02:00:00"),
            is_paused: false,
            has_window: true,
            grid_image_path: "/tmp/mock_grid_p1.jpg",
            grid_image_paths: ["/tmp/mock_grid_p1.jpg", "/tmp/mock_grid_p2.jpg"],
            grid_panels: Array.from({ length: 12 }, (_, idx) => ({
              panel: idx + 1,
              progress: `00:${String(10 + idx).padStart(2, "0")}:00`,
              reason: "镜头切换",
            })),
            subtitles_timeline: ["[00:10:00] 刚刚切到新场景"],
            weaved_timeline: ["📍 画面 #1 (00:10:00) · 切镜", "[00:10:00] 「刚刚切到新场景」"],
            prompt_block: "<video_cowatch_context>\n📍 画面 #1\n</video_cowatch_context>",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.pathname === "/api/grid.jpg") {
        const idx = u.searchParams.get("index");
        if (idx === "1") {
          if (failGrid1) return new Response("missing grid 2", { status: 404 });
          return new Response(jpg2, {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          });
        }
        if (failGrid0) return new Response("missing grid 1", { status: 404 });
        return new Response(jpg1, {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const digestImageCounts: number[] = [];
    const digestSystemPrompts: string[] = [];
    const mockDigestModel: ChatModelClient = {
      modelId: "mock-digest-rhythm",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        digestSystemPrompts.push(req.systemPrompt);
        let imgs = 0;
        for (const m of req.messages) {
          if (Array.isArray(m.content)) {
            imgs += m.content.filter((p) => p.type === "image").length;
          }
        }
        digestImageCounts.push(imgs);
        yield { type: "text_delta", delta: "角色进入新场景并展开对话。" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      digestModel: mockDigestModel,
      fetchImpl: mockFetch,
      startHeartbeatTimer: false,
    });
    try {
      const token = "cinema-rhythm-token";
      rt.config.auth.devices.push({
        deviceId: "dev-rhythm",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      // 校验 relayGridFrames 参数边界（4..18 整数，拒绝小数）
      const badFrames = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ cinema: { relayGridFrames: 2 } }),
      });
      expect(badFrames.status).toBe(400);

      const floatFrames = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ cinema: { relayGridFrames: 9.5 } }),
      });
      expect(floatFrames.status).toBe(400);

      const okFrames = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ cinema: { relayGridFrames: 9, relayThreshold: 75 } }),
      });
      expect(okFrames.status).toBe(200);

      await rt.cinema.start({ title: "节奏电影" });

      // 1. 只有普通补帧 9 帧但真新场景仅 2 帧 -> 不误触发视觉满格
      healthPayload = {
        ...healthPayload,
        unpulled_keyframes: 9,
        unpulled_scene_frames: 2,
        seconds_since_last_sub: 4.0,
      };
      const nonSceneRes = await rt.cinema.harvestRelayIfNeeded();
      expect(nonSceneRes.action).toBe("below_threshold");
      expect(pullCalls).toBe(0);

      // 2. 刚到 9 个新场景帧但 1.0 秒前刚出新台词且未切场 -> 先等停顿气口不拦腰截断
      healthPayload = {
        ...healthPayload,
        unpulled_keyframes: 9,
        unpulled_scene_frames: 9,
        seconds_since_last_sub: 1.0,
      };
      const waitRes = await rt.cinema.harvestRelayIfNeeded();
      expect(waitRes.action).toBe("below_threshold");
      expect(pullCalls).toBe(0);

      // 3. 台词停顿 >= 2.5 秒 -> 踩中视觉九宫格满格气口立即收割，且后台 digest 收到全部 2 张分镜图（P2-4）
      healthPayload = { ...healthPayload, seconds_since_last_sub: 3.0 };
      const gridRes = await rt.cinema.harvestRelayIfNeeded();
      expect(gridRes.action).toBe("harvested");
      expect(gridRes.triggerReason).toBe("grid_full");
      expect(pullCalls).toBe(1);
      expect(digestImageCounts[0]).toBe(2);

      // 4. 室内戏画面未满 9 帧（仅 3 帧），但台词已达软门槛（>=41）且安静 >= 5s -> 走 dialogue_pause 自然收口
      healthPayload = {
        ...healthPayload,
        progress: "00:18:00 / 02:00:00",
        unpulled_keyframes: 3,
        unpulled_scene_frames: 3,
        subtitles_buffered: 45,
        seconds_since_last_sub: 6.0,
        last_event_was_scene_cut: false,
      };
      const pauseRes = await rt.cinema.harvestRelayIfNeeded();
      expect(pauseRes.action).toBe("harvested");
      expect(pauseRes.triggerReason).toBe("dialogue_pause");
      expect(pullCalls).toBe(2);

      // 5. 聊天拉取拆成 2 张图（12 格）：两张图均进入 images[]、snapshot.gridMediaUrls、动态主链路提示词（P1-1）与当轮 turnDigest（P2-4）
      const turnCtx = await rt.cinema.getActiveTurnContext({ mode: "chat", consume: true });
      expect(turnCtx).not.toBeNull();
      expect(turnCtx?.images?.length).toBe(2);
      expect(turnCtx?.promptBlock).toContain("共 12 格，拆为 2 张图");
      expect(turnCtx?.promptBlock).not.toContain("2×2 四宫格");
      expect(turnCtx?.snapshot?.gridMediaUrls?.length).toBe(2);
      expect(turnCtx?.snapshot?.panelsCount).toBe(12);
      expect(turnCtx?.snapshot?.gridMediaUrl).toBe(turnCtx?.snapshot?.gridMediaUrls?.[0]);

      const beforeTurnDigestCalls = digestImageCounts.length;
      const turnDigestText = await generateCinemaTurnDigest({
        digestModel: mockDigestModel,
        media: rt.media,
        snapshot: turnCtx!.snapshot!,
        userText: "这段双图分镜真密",
      });
      expect(turnDigestText).toContain("角色进入新场景");
      expect(digestImageCounts[beforeTurnDigestCalls]).toBe(2);
      expect(digestSystemPrompts[beforeTurnDigestCalls]).toContain("动态分镜图");
      expect(digestSystemPrompts[beforeTurnDigestCalls]).not.toContain("2×2 四宫格");

      // 6. P1-2: replaySnapshot 还原全部 2 张分镜图，且提示语为动态分镜而非 2×2 四宫格
      const replayCtx = await rt.cinema.getActiveTurnContext({
        mode: "chat",
        consume: false,
        replaySnapshot: turnCtx!.snapshot!,
      });
      expect(replayCtx?.images?.length).toBe(2);
      expect(replayCtx?.promptBlock).toContain("共 12 格，拆为 2 张图");
      expect(replayCtx?.promptBlock).not.toContain("2×2 四宫格");

      // 7. P2-6: 正常有窗态 wake 携带 2 张分镜图与 panelsCount=12；仅图 1 可达时收口为 9 格并如实提示；丢窗态不拉图
      const wakeCtx = await rt.cinema.getActiveTurnContext({
        mode: "wake",
        consume: false,
        wakeReason: "一起看《节奏电影》（进度：00:18:00 / 02:00:00），对方暂未发言，刚攒满一段新画面与台词",
      });
      expect(wakeCtx?.images?.length).toBe(2);
      expect(wakeCtx?.snapshot?.panelsCount).toBe(12);
      expect(wakeCtx?.snapshot?.gridMediaUrls?.length).toBe(2);

      failGrid1 = true;
      const partialWakeCtx = await rt.cinema.getActiveTurnContext({
        mode: "wake",
        consume: false,
        wakeReason: "一起看《节奏电影》（进度：00:18:00 / 02:00:00），对方暂未发言，刚攒满一段新画面与台词",
      });
      expect(partialWakeCtx?.images?.length).toBe(1);
      expect(partialWakeCtx?.snapshot?.panelsCount).toBe(9);
      expect(partialWakeCtx?.promptBlock).toContain("仅附首张分镜图 #1..#9");
      failGrid1 = false;

      // 8. 后台接力收割时若图 1 拉取失败，立即 break（绝不单独把图 2 当首图送给 digest）
      failGrid0 = true;
      const beforeFailDigestCalls = digestImageCounts.length;
      healthPayload = {
        ...healthPayload,
        progress: "00:22:00 / 02:00:00",
        unpulled_keyframes: 9,
        unpulled_scene_frames: 9,
        seconds_since_last_sub: 4.0,
      };
      const failGridRelayRes = await rt.cinema.harvestRelayIfNeeded();
      expect(failGridRelayRes.action).toBe("harvested");
      expect(digestImageCounts[beforeFailDigestCalls]).toBe(0);
      failGrid0 = false;

      healthPayload = { ...healthPayload, has_window: false, unpulled_scene_frames: 0, subtitles_buffered: 0 };
      await rt.cinema.harvestRelayIfNeeded();
      const lostWinWakeCtx = await rt.cinema.getActiveTurnContext({
        mode: "wake",
        consume: false,
        wakeReason: "一起看《节奏电影》，对方暂未发言，刚攒满一段新画面与台词",
      });
      expect(lostWinWakeCtx?.images ?? []).toHaveLength(0);
      expect(lostWinWakeCtx?.snapshot?.hasWindow).toBe(false);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
