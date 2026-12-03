import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { VirtualClock } from "../src/core/clock.ts";
import { saveConfig } from "../src/core/config.ts";
import { loadCredentials, saveCredentials } from "../src/core/credentials.ts";
import { parseLrcLines, getLyricWindow } from "../src/extensions/music/lyrics.ts";
import type { NcmApiClient } from "../src/extensions/music/netease_provider.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import { hashBearerToken } from "../src/api/pairing.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const SAMPLE_LRC = `[00:01.00]第一句歌词
[00:05.50]第二句歌词
[00:12.00]第三句歌词`;

describe("唱片角与可插拔音源（Spec 08 Slice 5A）", () => {
  test("LRC 解析与三句实时歌词窗（上一句 / 此刻 / 下句）", () => {
    const lines = parseLrcLines(SAMPLE_LRC);
    expect(lines.length).toBe(3);

    const beforeFirst = getLyricWindow(SAMPLE_LRC, 0.5);
    expect(beforeFirst).toEqual({ next: "第一句歌词" });

    const mid = getLyricWindow(SAMPLE_LRC, 6.0);
    expect(mid).toEqual({
      previous: "第一句歌词",
      current: "第二句歌词",
      next: "第三句歌词",
    });

    const last = getLyricWindow(SAMPLE_LRC, 18.0);
    expect(last).toEqual({
      previous: "第二句歌词",
      current: "第三句歌词",
    });
  });

  test("端到端：本地曲库 Range 流、网易云 mock 扫码与 0600 凭证、SSE 同步、Tier 3 防幻觉点歌与 Dynamic Tail 三句歌词窗", async () => {
    const dataDir = path.join(os.tmpdir(), `psyber-music-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 11, 1, 12, 0, 0), tz);
    const mockModel = new MockChatModel();

    // 1. 准备本地曲库样本（audio + 同名 .lrc）
    const musicDir = path.join(dataDir, "library", "music");
    await fs.mkdir(musicDir, { recursive: true });
    const fakeMp3 = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    await fs.writeFile(path.join(musicDir, "测试歌手 - 夜雨微光.mp3"), fakeMp3);
    await fs.writeFile(path.join(musicDir, "测试歌手 - 夜雨微光.lrc"), SAMPLE_LRC, "utf8");

    let qrCheckCount = 0;
    let liked = false;
    const fakeNcm: NcmApiClient = {
      login_qr_key: async () => ({ body: { code: 200, data: { unikey: "key-demo-1" } } }),
      login_qr_create: async () => ({
        body: { code: 200, data: { qrurl: "https://music.163.com/login?codekey=key-demo-1", qrimg: "data:image/png;base64,AAA" } },
      }),
      login_qr_check: async () => {
        qrCheckCount += 1;
        if (qrCheckCount === 1) {
          return { body: { code: 801, message: "等待扫码" } };
        }
        return { body: { code: 803, message: "授权成功", cookie: "MUSIC_U=secret_cookie_123;" } };
      },
      user_account: async ({ cookie }) =>
        cookie
          ? {
              body: {
                code: 200,
                profile: { userId: 42, nickname: "测试听众", avatarUrl: "http://p1.music.126.net/ava.jpg" },
              },
            }
          : { body: { code: 200, profile: null } },
      cloudsearch: async ({ keywords }) => ({
        body: {
          code: 200,
          result: {
            songs: String(keywords).includes("晴天")
              ? [
                  {
                    id: 186016,
                    name: "晴天",
                    ar: [{ name: "测试艺人" }],
                    al: { name: "叶惠美", picUrl: "http://p1.music.126.net/cover.jpg" },
                    dt: 269000,
                  },
                ]
              : [],
          },
        },
      }),
      song_url_v1: async ({ id }) => ({
        body: {
          code: 200,
          data: [{ id: Number(id), url: "http://m701.music.126.net/demo-track.mp3" }],
        },
      }),
      song_url: async () => ({ body: { code: 200, data: [] } }),
      lyric_new: async () => ({ body: { code: 200, lrc: { lyric: SAMPLE_LRC } } }),
      top_song: async () => ({
        body: {
          code: 200,
          data: [{ id: 186016, name: "晴天", ar: [{ name: "测试艺人" }], dt: 269000 }],
        },
      }),
      recommend_songs: async () => ({
        body: {
          code: 200,
          data: {
            dailySongs: [{ id: 186016, name: "晴天", ar: [{ name: "测试艺人" }], dt: 269000 }],
          },
        },
      }),
      recommend_resource: async () => ({ body: { code: 200, recommend: [] } }),
      personalized: async () => ({ body: { code: 200, result: [] } }),
      personal_fm: async () => ({
        body: {
          code: 200,
          data: [{ id: 99901, name: "深夜漫游", ar: [{ name: "漫游者" }], dt: 190000 }],
        },
      }),
      fm_trash: async () => ({ body: { code: 200 } }),
      playmode_intelligence_list: async () => ({
        body: {
          code: 200,
          data: [{ id: 888, songInfo: { id: 888, name: "心动曲", ar: [{ name: "歌手B" }], dt: 200000 } }],
        },
      }),
      user_playlist: async () => ({
        body: {
          code: 200,
          playlist: [
            { id: 7001, name: "我喜欢的音乐", trackCount: 12, creator: { userId: 42 } },
          ],
        },
      }),
      playlist_detail: async () => ({
        body: {
          code: 200,
          playlist: {
            id: 7001,
            name: "我喜欢的音乐",
            tracks: [{ id: 186016, name: "晴天", ar: [{ name: "测试艺人" }], dt: 269000 }],
          },
        },
      }),
      playlist_tracks: async () => ({ body: { code: 200 } }),
      like: async ({ like }) => {
        liked = String(like) === "true";
        return { body: { code: 200 } };
      },
      likelist: async () => ({ body: { code: 200, ids: liked ? [186016] : [] } }),
      comment_music: async () => ({
        body: {
          code: 200,
          hotComments: [{ user: { nickname: "路人甲" }, content: "下雨天听很温柔", time: 1000, likedCount: 99 }],
        },
      }),
    };

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      ncmClient: fakeNcm,
    });

    try {
      const token = "psyber-music-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-music-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac Music",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

      // 捕获 SSE music.updated 广播
      const emittedSse: Array<{ event: string; data: Record<string, unknown> }> = [];
      const unsub = runtime.sse.subscribe((frame) => {
        emittedSse.push({ event: frame.event, data: frame.data });
      });

      // 2. 开启感知音乐联动，验证内置播放自动同步 PerceptionHub
      await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          perception: { enabled: true, music: { enabled: true, includeTrackInfo: true } },
        }),
      });

      // 3. 本地曲库检索 + Range 分片流验证
      const localSearchRes = await runtime.app.request("/api/v1/music/search?q=夜雨&source=local", { headers });
      expect(localSearchRes.status).toBe(200);
      const localSearchJson = (await localSearchRes.json()) as {
        tracks: Array<{ id: string; title: string; artist: string; streamUrl: string }>;
      };
      expect(localSearchJson.tracks.length).toBe(1);
      expect(localSearchJson.tracks[0]!.title).toBe("夜雨微光");
      expect(localSearchJson.tracks[0]!.artist).toBe("测试歌手");

      const localId = localSearchJson.tracks[0]!.id;
      const rangeRes = await runtime.app.request(
        `/api/v1/music/local/${encodeURIComponent(localId)}/stream?token=${token}`,
        { headers: { Range: "bytes=0-9" } },
      );
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("content-range")).toBe(`bytes 0-9/${fakeMp3.length}`);
      expect(await rangeRes.text()).toBe("0123456789");

      // 后缀 Range (bytes=-6) 验证
      const suffixRes = await runtime.app.request(
        `/api/v1/music/local/${encodeURIComponent(localId)}/stream?token=${token}`,
        { headers: { Range: "bytes=-6" } },
      );
      expect(suffixRes.status).toBe(206);
      expect(suffixRes.headers.get("content-range")).toBe(
        `bytes ${fakeMp3.length - 6}-${fakeMp3.length - 1}/${fakeMp3.length}`,
      );
      expect(await suffixRes.text()).toBe("UVWXYZ");

      // music.localDirs 安全校验：禁止根目录
      const badDirsRes = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ music: { localDirs: ["/"] } }),
      });
      expect(badDirsRes.status).toBe(400);

      // 4. 网易云扫码登录：801 -> 803，Cookie 存 0600 credentials.json 且绝不进 config.json
      const qrRes = await runtime.app.request("/api/v1/music/auth/qr", { method: "POST", headers });
      expect(qrRes.status).toBe(200);
      const qrJson = (await qrRes.json()) as { unikey: string };
      expect(qrJson.unikey).toBe("key-demo-1");

      const check1 = await runtime.app.request(`/api/v1/music/auth/qr/check?key=${qrJson.unikey}`, { headers });
      expect(((await check1.json()) as { code: number }).code).toBe(801);
      const check2 = await runtime.app.request(`/api/v1/music/auth/qr/check?key=${qrJson.unikey}`, { headers });
      const check2Json = (await check2.json()) as { code: number; auth?: { isLoggedIn: boolean; nickname?: string; avatarUrl?: string } };
      expect(check2Json.code).toBe(803);
      expect(check2Json.auth?.isLoggedIn).toBe(true);
      expect(check2Json.auth?.nickname).toBe("测试听众");
      expect(check2Json.auth?.avatarUrl).toStartWith("https://");

      const creds = await loadCredentials(dataDir);
      expect(creds.neteaseCookie).toBe("MUSIC_U=secret_cookie_123;");
      const rawCfg = await fs.readFile(path.join(dataDir, "config.json"), "utf8");
      expect(rawCfg).not.toContain("secret_cookie_123");

      // 5. Tier 3 工具端到端（via DirectEngine call_tool）：防幻觉 ID 校验 -> search -> play（自动升级 HTTPS 链接 + SSE emitter='agent'）
      mockModel.queueStream(() => [
        {
          type: "tool_call",
          id: "tc-bad",
          name: "call_tool",
          args: { name: "music_play", arguments: { id: "netease:9999999" } },
        },
        {
          type: "tool_call",
          id: "tc-search",
          name: "call_tool",
          args: { name: "music_search", arguments: { query: "晴天", source: "netease" } },
        },
      ]);
      mockModel.queueStream((req) => {
        const toolResults = req.messages.filter((m) => m.role === "toolResult").map((m) => String(m.content));
        expect(toolResults.some((t) => t.includes("music_search"))).toBe(true);
        expect(toolResults.some((t) => t.includes("netease:186016"))).toBe(true);
        return [
          {
            type: "tool_call",
            id: "tc-play",
            name: "call_tool",
            args: { name: "music_play", arguments: { id: "netease:186016", reason: "听首歌放松一下" } },
          },
        ];
      });
      mockModel.queueStream(() => [{ type: "text_delta", delta: "给你放上这首《晴天》啦。" }]);

      const chatRes = await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "帮我找一首晴天放一下", clientMessageId: "c-music-1" }),
      });
      expect(chatRes.status).toBe(202);
      await runtime.waitForIdle();

      expect(emittedSse.some((e) => e.event === "music.updated")).toBe(true);
      const stateAfterPlay = runtime.music.getState();
      expect(stateAfterPlay.emitter).toBe("agent");
      expect(stateAfterPlay.currentTrack?.streamUrl).toBe("https://m701.music.126.net/demo-track.mp3");
      expect(runtime.perception.getSnapshot().music?.title).toBe("晴天");

      // 6. 客户端同步播放秒数，不刷 SSE 广播，且下轮对话 Dynamic Tail 自动注入 <music> 三句实时歌词窗
      const sseCountBeforePos = emittedSse.length;
      await runtime.app.request("/api/v1/music/state", {
        method: "POST",
        headers,
        body: JSON.stringify({ positionSec: 6.2 }),
      });
      expect(emittedSse.length).toBe(sseCountBeforePos);
      const musicCtxLine = runtime.music.getContextLine() ?? "";
      expect(musicCtxLine).toContain("《晴天》");
      expect(musicCtxLine).toContain("上句「第一句歌词」");
      expect(musicCtxLine).toContain("此刻「第二句歌词」");
      expect(musicCtxLine).toContain("下句「第三句歌词」");

      let sawMusicTailInReq = false;
      mockModel.queueStream((req) => {
        const lastUserMsg = [...req.messages].reverse().find((m) => m.role === "user");
        const contentStr = typeof lastUserMsg?.content === "string" ? lastUserMsg.content : JSON.stringify(lastUserMsg?.content ?? "");
        sawMusicTailInReq = contentStr.includes("<music>") && contentStr.includes("此刻「第二句歌词」");
        return [
          {
            type: "tool_call",
            id: "tc-comments",
            name: "call_tool",
            args: { name: "music_comments", arguments: {} },
          },
        ];
      });
      mockModel.queueStream((req) => {
        const hasComment = req.messages.some(
          (m) => m.role === "toolResult" && String(m.content).includes("下雨天听很温柔"),
        );
        expect(hasComment).toBe(true);
        return [{ type: "text_delta", delta: "评论区有人说下雨天听很温柔呢。" }];
      });
      await runtime.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "这首歌唱到哪一句了？", clientMessageId: "c-music-2" }),
      });
      await runtime.waitForIdle();
      expect(sawMusicTailInReq).toBe(true);

      // 7. 红心与登出清理
      await runtime.app.request("/api/v1/music/like", {
        method: "POST",
        headers,
        body: JSON.stringify({ id: "netease:186016", like: true }),
      });
      const likesJson = (await (await runtime.app.request("/api/v1/music/like", { headers })).json()) as { ids: string[] };
      expect(likesJson.ids).toContain("netease:186016");

      await runtime.app.request("/api/v1/music/auth/logout", { method: "POST", headers });
      expect((await loadCredentials(dataDir)).neteaseCookie).toBeUndefined();

      unsub();
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("审查回归：localDirs 展开 ~/、非对象 JSON 返回 400、streamUrl 协议过滤、纯数字 ID 缓存命中与暂停态不重复上报 stopped", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-music-review-"));
    const tildeDirName = `music-tilde-${crypto.randomUUID().slice(0, 8)}`;
    const tildeAbsDir = path.join(os.homedir(), ".psyber", "test", tildeDirName);
    const tildeSpec = `~/.psyber/test/${tildeDirName}`;
    await fs.mkdir(tildeAbsDir, { recursive: true });
    await fs.writeFile(path.join(tildeAbsDir, "测试歌手 - 波浪号曲目.mp3"), Buffer.from("ID3-tilde"));

    const clock = new VirtualClock(new Date("2026-12-01T14:00:00+08:00").getTime());
    const mockModel = new MockChatModel();
    const fakeNcm: NcmApiClient = {
      login_qr_key: async () => ({ body: { code: 200, data: { unikey: "k1" } } }),
      login_qr_create: async () => ({ body: { code: 200, data: { qrurl: "https://example.com/qr", qrimg: "" } } }),
      login_qr_check: async () => ({ body: { code: 801 } }),
      user_account: async () => ({ body: { code: 200, profile: { userId: 42, nickname: "测试听众" } } }),
      cloudsearch: async () => ({
        body: {
          code: 200,
          result: {
            songs: [{ id: 186016, name: "晴天", ar: [{ name: "测试音乐人" }], al: { name: "叶惠美" }, dt: 269000 }],
          },
        },
      }),
      song_url_v1: async () => ({ body: { code: 200, data: [{ id: 186016, url: "https://cdn.example.com/186016.mp3" }] } }),
      song_url: async () => ({ body: { code: 200, data: [] } }),
      lyric_new: async () => ({ body: { code: 200, lrc: { lyric: SAMPLE_LRC } } }),
      top_song: async () => ({ body: { code: 200, data: [] } }),
      recommend_resource: async () => ({ body: { code: 200, recommend: [] } }),
      personalized: async () => ({ body: { code: 200, result: [] } }),
      user_playlist: async () => ({ body: { code: 200, playlist: [] } }),
      playlist_detail: async () => ({ body: { code: 200, playlist: { id: 7001, name: "测试", tracks: [] } } }),
      recommend_songs: async () => ({ body: { code: 200, data: { dailySongs: [] } } }),
      personal_fm: async () => ({ body: { code: 200, data: [] } }),
      fm_trash: async () => ({ body: { code: 200 } }),
      playmode_intelligence_list: async () => ({ body: { code: 200, data: [] } }),
      playlist_tracks: async () => ({ body: { code: 200 } }),
      like: async () => ({ body: { code: 200 } }),
      likelist: async () => ({ body: { code: 200, ids: [] } }),
      comment_music: async () => ({ body: { code: 200, hotComments: [] } }),
    };

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
      ncmClient: fakeNcm,
    });

    try {
      const token = "psyber-review-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-review-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac Review",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };

      // 1) 配置 ~/... 本地曲库目录并开启音乐余光感知
      const patchRes = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          music: {
            enabled: true,
            localDirs: [tildeSpec],
            netease: { enabled: true },
          },
          perception: {
            enabled: true,
            music: { enabled: true, includeTrackInfo: true },
          },
        }),
      });
      expect(patchRes.status).toBe(200);

      const searchRes = await runtime.app.request(
        "/api/v1/music/search?q=" + encodeURIComponent("波浪号曲目") + "&source=local",
        { headers },
      );
      expect(searchRes.status).toBe(200);
      const searchJson = (await searchRes.json()) as { tracks: Array<{ title: string }> };
      expect(searchJson.tracks.some((t) => t.title === "波浪号曲目")).toBe(true);

      // 2) 非对象 JSON（null / 数组）在 playlists/fm/like 写接口统一返 400 而非 500
      for (const badBody of ["null", "[]"]) {
        for (const url of [
          "/api/v1/music/playlists/netease%3A9001/tracks",
          "/api/v1/music/fm/trash",
          "/api/v1/music/like",
        ]) {
          const r = await runtime.app.request(url, { method: "POST", headers, body: badBody });
          expect(r.status).toBe(400);
          const j = (await r.json()) as { error?: { code?: string } };
          expect(j.error?.code).toBe("INVALID_JSON");
        }
      }

      // 3) sanitizeTrack 剥除非法 streamUrl（file://），放行合法 https:// 与 /api/v1/music/local/
      const badUriRes = await runtime.app.request("/api/v1/music/state", {
        method: "POST",
        headers,
        body: JSON.stringify({
          soundTrackMode: "music",
          isPlaying: false,
          currentTrack: {
            id: "local:bad",
            source: "local",
            title: "非法流测试",
            artist: "测试",
            streamUrl: "file:///etc/passwd",
          },
        }),
      });
      expect(badUriRes.status).toBe(200);
      const badUriJson = (await badUriRes.json()) as {
        state: { currentTrack?: { streamUrl?: string } };
      };
      expect(badUriJson.state.currentTrack?.streamUrl).toBeUndefined();

      // 4) 纯数字 ID 调 resolveTrack 能通过 getKnownTrack 命中已缓存的 netease:<id> 元数据
      const existingCreds = await loadCredentials(dataDir);
      await saveCredentials(dataDir, { ...existingCreds, neteaseCookie: "MUSIC_U=mock-cookie-for-review;" });
      await runtime.music.search("晴天", "netease", 5);
      const resolvedByBareId = await runtime.music.resolveTrack("186016");
      expect(resolvedByBareId.id).toBe("netease:186016");
      expect(resolvedByBareId.title).toBe("晴天");
      expect(resolvedByBareId.artist).toBe("测试音乐人");

      // 5) 暂停态改循环模式不会重复向 PerceptionHub 补报 stopped
      await runtime.music.updateState(
        {
          soundTrackMode: "music",
          isPlaying: true,
          currentTrack: resolvedByBareId,
        },
        { emitter: "client" },
      );
      await runtime.music.updateState({ isPlaying: false }, { emitter: "client" });
      const ledgerAfterPause = runtime.perception.getLedger({ limit: 50 });
      const stoppedCount1 = ledgerAfterPause.recentEvents.filter(
        (e) => e.domain === "music" && e.eventType === "music.stopped",
      ).length;
      expect(stoppedCount1).toBe(1);

      await runtime.music.updateState({ playMode: "random" }, { emitter: "client" });
      const ledgerAfterMode = runtime.perception.getLedger({ limit: 50 });
      const stoppedCount2 = ledgerAfterMode.recentEvents.filter(
        (e) => e.domain === "music" && e.eventType === "music.stopped",
      ).length;
      expect(stoppedCount2).toBe(1);

      // 6) 客户端失联导致 isPlaying 悬空超过 10 分钟后自动停止注入 <music>；切 silent 清空曲目并同步停止感知
      await runtime.music.updateState(
        {
          soundTrackMode: "music",
          isPlaying: true,
          currentTrack: resolvedByBareId,
        },
        { emitter: "client" },
      );
      expect(runtime.music.getContextLine()).toContain("《晴天》");
      clock.advance(11 * 60_000);
      expect(runtime.music.getContextLine()).toBeNull();

      const stoppedState = await runtime.music.updateState(
        { soundTrackMode: "silent", isPlaying: false },
        { emitter: "client" },
      );
      expect(stoppedState.soundTrackMode).toBe("silent");
      expect(stoppedState.isPlaying).toBe(false);
      expect(stoppedState.currentTrack).toBeNull();
      expect(runtime.music.getContextLine()).toBeNull();
      expect(runtime.perception.getSnapshot().music?.state).toBe("stopped");
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
      await fs.rm(tildeAbsDir, { recursive: true, force: true });
    }
  });
});
