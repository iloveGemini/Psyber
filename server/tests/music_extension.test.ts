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
import { registerMusicListenTool } from "../src/extensions/music/listen.ts";
import {
  DefaultPodcastTranscriber,
  isAppleSpeechAnalyzerSupported,
} from "../src/extensions/music/podcast_transcriber.ts";
import { sanitizeCoverUrl } from "../src/extensions/music/resident_store.ts";
import { MusicService, registerMusicTools } from "../src/extensions/music/service.ts";
import { MusicError } from "../src/extensions/music/types.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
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

      // 5. Tier 3 工具端到端（via DirectEngine tool_call）：防幻觉 ID 校验 -> search -> play（自动升级 HTTPS 链接 + SSE emitter='agent'）
      mockModel.queueStream(() => [
        {
          type: "tool_call",
          id: "tc-bad",
          name: "tool_call",
          args: { name: "music_play", arguments: { id: "netease:9999999" } },
        },
        {
          type: "tool_call",
          id: "tc-search",
          name: "tool_call",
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
            name: "tool_call",
            args: {
              name: "music_play",
              arguments: { id: "netease:186016", delivery: "direct", reason: "听首歌放松一下" },
            },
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

      // 6. 客户端同步播放秒数，不刷 SSE 广播；单人听歌模式仅注入极薄一行，开启「一起听」后展开三句实时歌词窗
      const sseCountBeforePos = emittedSse.length;
      await runtime.app.request("/api/v1/music/state", {
        method: "POST",
        headers,
        body: JSON.stringify({ positionSec: 6.2 }),
      });
      expect(emittedSse.length).toBe(sseCountBeforePos);
      const soloCtxLine = runtime.music.getContextLine() ?? "";
      expect(soloCtxLine).toContain("《晴天》");
      expect(soloCtxLine).not.toContain("上句「第一句歌词」");

      await runtime.app.request("/api/v1/music/state", {
        method: "POST",
        headers,
        body: JSON.stringify({ listenTogether: true }),
      });
      const musicCtxLine = runtime.music.getContextLine() ?? "";
      expect(musicCtxLine).toContain("一起听");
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
            name: "tool_call",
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

  test("Spec 13 Phase 1：歌单全量分页、翻译歌词 tlyric、最近播放、多类型搜索与评论/楼层/点赞", async () => {
    const dataDir = path.join(os.tmpdir(), `psyber-music-p1-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 11, 25, 10, 0, 0), tz);
    const mockModel = new MockChatModel();

    const commentCalls: Array<Record<string, unknown>> = [];
    const likedComments = new Set<string>();
    const fakeNcm: NcmApiClient = {
      login_qr_key: async () => ({ body: { code: 200, data: { unikey: "k1" } } }),
      login_qr_create: async () => ({ body: { code: 200, data: { qrurl: "", qrimg: "" } } }),
      login_qr_check: async () => ({ body: { code: 801 } }),
      user_account: async ({ cookie }) =>
        cookie
          ? { body: { code: 200, profile: { userId: 77, nickname: "乐迷A" } } }
          : { body: { code: 200, profile: null } },
      cloudsearch: async ({ type }) => {
        if (type === 1000) {
          return {
            body: {
              code: 200,
              result: {
                playlists: [
                  {
                    id: 5001,
                    name: "深夜安静歌单",
                    trackCount: 80,
                    coverImgUrl: "http://p1.music.126.net/pl.jpg",
                    creator: { userId: 77, nickname: "乐迷A" },
                  },
                ],
              },
            },
          };
        }
        if (type === 10) {
          return {
            body: {
              code: 200,
              result: {
                albums: [
                  {
                    id: 6001,
                    name: "安静专辑",
                    artist: { name: "音乐人X" },
                    picUrl: "http://p1.music.126.net/alb.jpg",
                    size: 10,
                  },
                ],
              },
            },
          };
        }
        return {
          body: {
            code: 200,
            result: {
              songs: [
                {
                  id: 20001,
                  name: "夜曲",
                  ar: [{ name: "音乐人X" }],
                  al: { name: "安静专辑", picUrl: "http://p1.music.126.net/c1.jpg" },
                  dt: 215000,
                },
              ],
            },
          },
        };
      },
      album: async () => ({
        body: {
          code: 200,
          album: {
            id: 6001,
            name: "安静专辑",
            artist: { name: "音乐人X" },
            picUrl: "http://p1.music.126.net/alb.jpg",
            size: 2,
          },
          songs: [
            { id: 20001, name: "夜曲", ar: [{ name: "音乐人X" }], dt: 215000 },
            { id: 20002, name: "晨光", ar: [{ name: "音乐人X" }], dt: 198000 },
          ],
        },
      }),
      playlist_track_all: async ({ limit, offset }) => {
        const start = Number(offset ?? 0);
        const count = Number(limit ?? 50);
        const all = Array.from({ length: 65 }, (_, i) => ({
          id: 30000 + i,
          name: `曲目 ${i + 1}`,
          ar: [{ name: "合集歌手" }],
          dt: 180000,
        }));
        return { body: { code: 200, songs: all.slice(start, start + count) } };
      },
      song_url_v1: async ({ id }) => ({
        body: {
          code: 200,
          data: [{ id: Number(id), url: `http://m701.music.126.net/${id}.mp3` }],
        },
      }),
      song_url: async () => ({ body: { code: 200, data: [] } }),
      lyric_new: async () => ({
        body: {
          code: 200,
          lrc: { lyric: "[00:01.00]Hello world\n[00:05.00]Good night" },
          tlyric: { lyric: "[00:01.00]你好世界\n[00:05.00]晚安" },
        },
      }),
      top_song: async () => ({ body: { code: 200, data: [] } }),
      recommend_songs: async () => ({ body: { code: 200, data: { dailySongs: [] } } }),
      recommend_resource: async () => ({ body: { code: 200, recommend: [] } }),
      personalized: async () => ({ body: { code: 200, result: [] } }),
      personal_fm: async () => ({ body: { code: 200, data: [] } }),
      fm_trash: async () => ({ body: { code: 200 } }),
      playmode_intelligence_list: async () => ({ body: { code: 200, data: [] } }),
      user_playlist: async () => ({
        body: {
          code: 200,
          playlist: [{ id: 5001, name: "深夜安静歌单", trackCount: 65, creator: { userId: 77 } }],
        },
      }),
      playlist_detail: async () => ({ body: { code: 200, playlist: { id: 5001, name: "深夜安静歌单", tracks: [] } } }),
      playlist_tracks: async () => ({ body: { code: 200 } }),
      like: async () => ({ body: { code: 200 } }),
      likelist: async () => ({ body: { code: 200, ids: [] } }),
      comment_music: async () => ({ body: { code: 200, hotComments: [] } }),
      comment_new: async (q) => {
        commentCalls.push(q);
        return {
          body: {
            code: 200,
            data: {
              totalCount: 128,
              hasMore: Number(q.pageNo ?? 1) === 1,
              cursor: "1700000000000",
              comments: [
                {
                  commentId: 90001,
                  user: { nickname: "听众一号", avatarUrl: "http://p1.music.126.net/u1.jpg" },
                  content: "副歌进来的瞬间起鸡皮疙瘩",
                  likedCount: 520,
                  liked: likedComments.has("90001"),
                  time: 1700000000000,
                  timeStr: "2026-12-01",
                  ipLocation: { location: "上海" },
                  showFloorComment: { replyCount: 3 },
                },
              ],
            },
          },
        };
      },
      comment_floor: async () => ({
        body: {
          code: 200,
          data: {
            totalCount: 1,
            hasMore: false,
            time: 1700000005000,
            ownerComment: {
              commentId: 90001,
              user: { nickname: "听众一号" },
              content: "副歌进来的瞬间起鸡皮疙瘩",
              likedCount: 520,
              time: 1700000000000,
            },
            comments: [
              {
                commentId: 90002,
                user: { nickname: "听众二号" },
                content: "同感，尤其耳机听鼓点",
                likedCount: 12,
                time: 1700000005000,
              },
            ],
          },
        },
      }),
      comment_like: async ({ cid, t }) => {
        if (Number(t) === 1) likedComments.add(String(cid));
        else likedComments.delete(String(cid));
        return { body: { code: 200 } };
      },
      record_recent_song: async () => ({
        body: {
          code: 200,
          data: {
            total: 1,
            list: [
              {
                playTime: 1700000012345,
                data: {
                  id: 20001,
                  name: "夜曲",
                  ar: [{ name: "音乐人X" }],
                  dt: 215000,
                },
              },
            ],
          },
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
      const token = "psyber-music-p1-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-p1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac P1",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

      // 未登录点赞评论返回 401
      const unauthLikeRes = await runtime.app.request("/api/v1/music/comments/like", {
        method: "POST",
        headers,
        body: JSON.stringify({ id: "netease:20001", commentId: "90001", like: true }),
      });
      expect(unauthLikeRes.status).toBe(401);

      // 写入 mock cookie 后验证全链路
      const prevCreds = await loadCredentials(dataDir);
      await saveCredentials(dataDir, { ...prevCreds, neteaseCookie: "MUSIC_U=p1-cookie;" });

      // 1) 歌单全量分页（第 1 页 50 首 hasMore=true，第 2 页 15 首 hasMore=false）
      const page1Res = await runtime.app.request(
        "/api/v1/music/playlists/netease:5001/tracks?limit=50&offset=0",
        { headers },
      );
      expect(page1Res.status).toBe(200);
      const page1 = (await page1Res.json()) as { tracks: Array<{ id: string }>; hasMore: boolean };
      expect(page1.tracks.length).toBe(50);
      expect(page1.hasMore).toBe(true);

      const page2Res = await runtime.app.request(
        "/api/v1/music/playlists/netease:5001/tracks?limit=50&offset=50",
        { headers },
      );
      const page2 = (await page2Res.json()) as { tracks: Array<{ id: string }>; hasMore: boolean };
      expect(page2.tracks.length).toBe(15);
      expect(page2.hasMore).toBe(false);

      // 2) parse 返回 lrcText + tlyricText
      const parseRes = await runtime.app.request("/api/v1/music/parse?id=netease:20001", { headers });
      expect(parseRes.status).toBe(200);
      const parsed = (await parseRes.json()) as {
        track: { lrcText?: string; tlyricText?: string };
      };
      expect(parsed.track.lrcText).toContain("Hello world");
      expect(parsed.track.tlyricText).toContain("你好世界");

      // 3) 最近播放与多类型搜索（歌单/专辑）+ 专辑详情
      const recentRes = await runtime.app.request("/api/v1/music/recent?limit=20", { headers });
      expect(recentRes.status).toBe(200);
      const recentJson = (await recentRes.json()) as { items: Array<{ track: { id: string }; playTime: number }> };
      expect(recentJson.items.length).toBe(1);
      expect(recentJson.items[0]!.track.id).toBe("netease:20001");

      const plSearchRes = await runtime.app.request("/api/v1/music/search?q=深夜&type=playlist", { headers });
      expect(plSearchRes.status).toBe(200);
      const plSearch = (await plSearchRes.json()) as { playlists: Array<{ id: string; title: string }> };
      expect(plSearch.playlists[0]?.title).toBe("深夜安静歌单");

      const albSearchRes = await runtime.app.request("/api/v1/music/search?q=安静&type=album", { headers });
      expect(albSearchRes.status).toBe(200);
      const albSearch = (await albSearchRes.json()) as { albums: Array<{ id: string; title: string }> };
      expect(albSearch.albums[0]?.title).toBe("安静专辑");

      const albDetailRes = await runtime.app.request("/api/v1/music/albums/6001", { headers });
      expect(albDetailRes.status).toBe(200);
      const albDetail = (await albDetailRes.json()) as { album: { tracks: Array<{ id: string }> } };
      expect(albDetail.album.tracks.length).toBe(2);

      // 4) 评论列表（歌曲 type=0、播客 type=4、latest cursor）、楼层回复与点赞
      const hotRes = await runtime.app.request(
        "/api/v1/music/comments?id=netease:20001&sort=hot&pageNo=1&pageSize=20",
        { headers },
      );
      expect(hotRes.status).toBe(200);
      const hotJson = (await hotRes.json()) as {
        totalCount: number;
        hasMore: boolean;
        comments: Array<{ commentId: string; userAvatar?: string; replyCount: number; ipLocation?: string }>;
      };
      expect(hotJson.totalCount).toBe(128);
      expect(hotJson.hasMore).toBe(true);
      expect(hotJson.comments[0]?.userAvatar).toStartWith("https://");
      expect(hotJson.comments[0]?.replyCount).toBe(3);
      expect(hotJson.comments[0]?.ipLocation).toBe("上海");
      expect(commentCalls[0]?.type).toBe(0);
      expect(commentCalls[0]?.sortType).toBe(2);

      const progRes = await runtime.app.request(
        "/api/v1/music/comments?id=netease_dj:88001&resourceType=program&sort=latest&cursor=16999",
        { headers },
      );
      expect(progRes.status).toBe(200);
      expect(commentCalls[1]?.type).toBe(4);
      expect(commentCalls[1]?.id).toBe("88001");
      expect(commentCalls[1]?.sortType).toBe(3);
      expect(commentCalls[1]?.cursor).toBe("16999");

      const floorRes = await runtime.app.request(
        "/api/v1/music/comments/floor?parentCommentId=90001&id=netease:20001",
        { headers },
      );
      expect(floorRes.status).toBe(200);
      const floorJson = (await floorRes.json()) as {
        totalCount: number;
        comments: Array<{ commentId: string; content: string }>;
      };
      expect(floorJson.totalCount).toBe(1);
      expect(floorJson.comments[0]?.content).toContain("鼓点");

      const likeRes = await runtime.app.request("/api/v1/music/comments/like", {
        method: "POST",
        headers,
        body: JSON.stringify({ id: "netease:20001", commentId: "90001", like: true }),
      });
      expect(likeRes.status).toBe(200);
      expect(((await likeRes.json()) as { ok: boolean }).ok).toBe(true);
      expect(likedComments.has("90001")).toBe(true);
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Spec 13 Phase 1 审查回归：满页精确 hasMore、越界 offset 不误报 502、上游错误码透传与严格参数校验", async () => {
    const dataDir = path.join(os.tmpdir(), `psyber-music-p1-reg-${crypto.randomUUID()}`);
    const tz = "Asia/Shanghai";
    const clock = new VirtualClock(Date.UTC(2026, 11, 25, 11, 0, 0), tz);
    const mockModel = new MockChatModel();

    let commentCode = 200;
    let floorCode = 200;
    let recentCode = 200;
    let likeCode = 200;
    const fiftySongs = Array.from({ length: 50 }, (_, i) => ({
      id: 40000 + i,
      name: `满页曲目 ${i + 1}`,
      ar: [{ name: "歌手" }],
      dt: 180000,
    }));

    const fakeNcm: NcmApiClient = {
      login_qr_key: async () => ({ body: { code: 200, data: { unikey: "k1" } } }),
      login_qr_create: async () => ({ body: { code: 200, data: { qrurl: "", qrimg: "" } } }),
      login_qr_check: async () => ({ body: { code: 801 } }),
      user_account: async ({ cookie }) =>
        cookie
          ? { body: { code: 200, profile: { userId: 88, nickname: "回归测试" } } }
          : { body: { code: 200, profile: null } },
      cloudsearch: async () => ({ body: { code: 200, result: { songs: [] } } }),
      playlist_track_all: async ({ offset, limit }) => {
        const start = Number(offset ?? 0);
        const count = Number(limit ?? 50);
        if (start >= fiftySongs.length) {
          throw new Error("empty song detail");
        }
        return { body: { code: 200, songs: fiftySongs.slice(start, start + count) } };
      },
      song_url_v1: async () => ({ body: { code: 200, data: [] } }),
      song_url: async () => ({ body: { code: 200, data: [] } }),
      lyric_new: async () => ({ body: { code: 200, lrc: { lyric: "" } } }),
      top_song: async () => ({ body: { code: 200, data: [] } }),
      recommend_songs: async () => ({ body: { code: 200, data: { dailySongs: [] } } }),
      recommend_resource: async () => ({ body: { code: 200, recommend: [] } }),
      personalized: async () => ({ body: { code: 200, result: [] } }),
      personal_fm: async () => ({ body: { code: 200, data: [] } }),
      fm_trash: async () => ({ body: { code: 200 } }),
      playmode_intelligence_list: async () => ({ body: { code: 200, data: [] } }),
      user_playlist: async () => ({ body: { code: 200, playlist: [] } }),
      playlist_detail: async () => ({
        body: {
          code: 200,
          playlist: {
            id: 7001,
            name: "恰好 50 首",
            trackCount: 50,
            trackIds: fiftySongs.map((s) => ({ id: s.id })),
            tracks: [],
          },
        },
      }),
      playlist_tracks: async () => ({ body: { code: 200 } }),
      like: async () => ({ body: { code: 200 } }),
      likelist: async () => ({ body: { code: 200, ids: [] } }),
      comment_music: async () => ({ body: { code: 200, hotComments: [] } }),
      comment_new: async () => ({
        body: {
          code: commentCode,
          data: { totalCount: 0, hasMore: false, cursor: "", comments: [] },
        },
      }),
      comment_floor: async () => ({
        body: {
          code: floorCode,
          data: { totalCount: 0, hasMore: false, time: -1, comments: [] },
        },
      }),
      comment_like: async () => ({ body: { code: likeCode } }),
      record_recent_song: async () => ({
        body: { code: recentCode, data: { total: 0, list: [] } },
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
      const token = "psyber-music-p1-reg-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-p1-reg",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac Reg",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      const prevCreds = await loadCredentials(dataDir);
      await saveCredentials(dataDir, { ...prevCreds, neteaseCookie: "MUSIC_U=reg-cookie;" });
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

      // 1) 恰好 50 首：首页 hasMore 必须为 false 且带 total=50；越界 offset=50 返回空数组而非 502
      const exactPage = await runtime.app.request(
        "/api/v1/music/playlists/netease:7001/tracks?limit=50&offset=0",
        { headers },
      );
      expect(exactPage.status).toBe(200);
      const exactJson = (await exactPage.json()) as {
        tracks: unknown[];
        total?: number;
        hasMore: boolean;
      };
      expect(exactJson.tracks.length).toBe(50);
      expect(exactJson.total).toBe(50);
      expect(exactJson.hasMore).toBe(false);

      const overflowPage = await runtime.app.request(
        "/api/v1/music/playlists/netease:7001/tracks?limit=50&offset=50",
        { headers },
      );
      expect(overflowPage.status).toBe(200);
      const overflowJson = (await overflowPage.json()) as { tracks: unknown[]; hasMore: boolean };
      expect(overflowJson.tracks.length).toBe(0);
      expect(overflowJson.hasMore).toBe(false);

      // 2) 严格参数与前缀校验
      expect(
        (await runtime.app.request("/api/v1/music/comments?id=netease:100&resourceType=bad", { headers })).status,
      ).toBe(400);
      expect(
        (await runtime.app.request("/api/v1/music/comments?id=netease:100&sort=bad", { headers })).status,
      ).toBe(400);
      expect(
        (await runtime.app.request("/api/v1/music/comments?id=netease_dj_radio:100&resourceType=program", { headers })).status,
      ).toBe(400);
      expect(
        (await runtime.app.request("/api/v1/music/comments?id=netease_dj:100&resourceType=song", { headers })).status,
      ).toBe(400);
      expect(
        (
          await runtime.app.request("/api/v1/music/comments/like", {
            method: "POST",
            headers,
            body: JSON.stringify({ id: "netease:100", commentId: "1", like: "false" }),
          })
        ).status,
      ).toBe(400);

      // 3) 上游非 200 错误码如实透传，不再伪装为空列表
      commentCode = 301;
      expect(
        (await runtime.app.request("/api/v1/music/comments?id=netease:100", { headers })).status,
      ).toBe(401);
      commentCode = 500;
      expect(
        (await runtime.app.request("/api/v1/music/comments?id=netease:100", { headers })).status,
      ).toBe(502);
      commentCode = 200;

      floorCode = 500;
      expect(
        (await runtime.app.request("/api/v1/music/comments/floor?parentCommentId=1&id=netease:100", { headers })).status,
      ).toBe(502);
      floorCode = 200;

      recentCode = 301;
      expect((await runtime.app.request("/api/v1/music/recent", { headers })).status).toBe(401);
      recentCode = 500;
      expect((await runtime.app.request("/api/v1/music/recent", { headers })).status).toBe(502);
      recentCode = 200;

      likeCode = 301;
      expect(
        (
          await runtime.app.request("/api/v1/music/comments/like", {
            method: "POST",
            headers,
            body: JSON.stringify({ id: "netease:100", commentId: "1", like: true }),
          })
        ).status,
      ).toBe(401);

      // 4) music_comments 工具播客空评论措辞正确
      const toolRes = await runtime.registry.invoke(
        "music_comments",
        { track_id: "netease_dj:88001", resource_type: "program" },
        {
          sessionId: "s-reg",
          turnId: "t-reg",
          mode: "chat",
          touchedMemoryPaths: new Set<string>(),
          expressionCount: 0,
          expressions: [],
        },
      );
      expect(toolRes.ok).toBe(true);
      expect(toolRes.output).toContain("这期播客");
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Spec 13 Phase 2：双人数据解耦、持久化递歌（hand_over vs direct）、music_resident_library、双人断点隔离与 /resident/* 接口", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-music-phase2-"));
    const clock = new VirtualClock(Date.UTC(2026, 11, 25, 12, 0, 0));
    let userPlaylistMutateCalls = 0;

    const fakeNcm: NcmApiClient = {
      cloudsearch: async () => ({
        body: {
          code: 200,
          result: {
            songs: [
              {
                id: 300001,
                name: "夜航船",
                ar: [{ name: "独立乐队" }],
                al: { name: "冬夜集", picUrl: "http://p1.music.126.net/yh.jpg" },
                dt: 215000,
              },
              {
                id: 300002,
                name: "晚风来信",
                ar: [{ name: "民谣歌手" }],
                al: { name: "南窗", picUrl: "http://p1.music.126.net/wf.jpg" },
                dt: 190000,
              },
            ],
          },
        },
      }),
      song_url_v1: async () => ({
        body: {
          code: 200,
          data: [{ id: 300001, url: "http://m701.music.126.net/yh.mp3", time: 215000 }],
        },
      }),
      lyric_new: async () => ({
        body: {
          code: 200,
          lrc: { lyric: "[00:01.00]窗外飘着微雪\n[00:10.00]夜航船慢慢离岸" },
        },
      }),
      user_account: async () => ({
        body: { code: 200, profile: { userId: 777, nickname: "用户甲" } },
      }),
      user_playlist: async () => ({
        body: {
          code: 200,
          playlist: [
            { id: 9001, name: "用户甲喜欢的音乐", trackCount: 1, specialType: 5, userId: 777 },
          ],
        },
      }),
      playlist_track_all: async () => ({
        body: {
          code: 200,
          songs: [
            {
              id: 300002,
              name: "晚风来信",
              ar: [{ name: "民谣歌手" }],
              al: { name: "南窗", picUrl: "https://p1.music.126.net/wf.jpg" },
              dt: 190000,
            },
          ],
        },
      }),
      playlist_tracks: async () => {
        userPlaylistMutateCalls += 1;
        return { body: { code: 200 } };
      },
      song_url: async () => ({ body: { code: 200, data: [] } }),
      song_detail: async () => ({ body: { code: 200, songs: [] } }),
      top_song: async () => ({ body: { code: 200, data: [] } }),
      recommend_songs: async () => ({ body: { code: 200, data: { dailySongs: [] } } }),
      recommend_resource: async () => ({ body: { code: 200, recommend: [] } }),
      personalized: async () => ({ body: { code: 200, result: [] } }),
      personal_fm: async () => ({ body: { code: 200, data: [] } }),
      fm_trash: async () => ({ body: { code: 200 } }),
      playmode_intelligence_list: async () => ({ body: { code: 200, data: [] } }),
      playlist_detail: async () => ({ body: { code: 200, playlist: { id: 9001, name: "用户甲喜欢的音乐", trackCount: 1, tracks: [] } } }),
      like: async () => ({ body: { code: 200 } }),
      likelist: async () => ({ body: { code: 200, ids: [300002] } }),
      comment_music: async () => ({ body: { code: 200, hotComments: [] } }),
      login_qr_key: async () => ({ body: { data: { unikey: "u" } } }),
      login_qr_create: async () => ({ body: { data: { qrurl: "https://example.com" } } }),
      login_qr_check: async () => ({ body: { code: 801 } }),
    };

    const fakeFetch: typeof fetch = (async () =>
      new Response(new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x01, 0x02, 0x03]), {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      })) as unknown as typeof fetch;

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      ncmClient: fakeNcm,
      fetchImpl: fakeFetch,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
    });
    const emittedSse: Array<{ event: string; data: Record<string, unknown> }> = [];
    runtime.sse.subscribe((frame) => emittedSse.push({ event: frame.event, data: frame.data }));
    const token = `tok-${crypto.randomBytes(8).toString("hex")}`;
    const cfg = runtime.config;
    cfg.auth.devices.push({
      deviceId: "dev-p2",
      deviceName: "Phase2Test",
      platform: "macos",
      tokenHash: hashBearerToken(token),
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });
    await saveConfig(dataDir, cfg);
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const toolCtx = {
      sessionId: "s-p2",
      turnId: "t-p2",
      mode: "chat" as const,
      touchedMemoryPaths: new Set<string>(),
      expressionCount: 0,
      expressions: [],
    };

    try {
      const creds = await loadCredentials(dataDir);
      creds.neteaseCookie = "MUSIC_U=phase2_cookie;";
      await saveCredentials(dataDir, creds);

      // 用户当前正在播放《晚风来信》
      await runtime.app.request("/api/v1/music/state", {
        method: "POST",
        headers,
        body: JSON.stringify({
          soundTrackMode: "music",
          isPlaying: true,
          currentTrack: {
            id: "netease:300002",
            source: "netease",
            title: "晚风来信",
            artist: "民谣歌手",
            durationSec: 190,
          },
          positionSec: 40,
        }),
      });

      // 1) 搜歌进白名单
      const searchRes = await runtime.registry.invoke(
        "music_search",
        { query: "夜航船" },
        toolCtx,
      );
      expect(searchRes.ok).toBe(true);
      expect(searchRes.output).toContain("netease:300001");

      // 2) music_play 默认 delivery="hand_over"：持久化落库、发 music.handover、计入 musicUnseen、不打断用户当前播放
      const handoverRes = await runtime.registry.invoke(
        "music_play",
        {
          id: "netease:300001",
          note: "刚才听到这首觉得很适合今晚下雨的时候听",
        },
        toolCtx,
      );
      expect(handoverRes.ok).toBe(true);
      expect(handoverRes.output).toContain("未打断当前播放");
      // 用户播放器仍停留在《晚风来信》
      expect(runtime.music.getState().currentTrack?.id).toBe("netease:300002");
      expect(emittedSse.some((e) => e.event === "music.handover")).toBe(true);

      // /api/v1/space/unseen 计入待收递歌数
      const unseenRes1 = await runtime.app.request("/api/v1/space/unseen", { headers });
      expect(unseenRes1.status).toBe(200);
      const unseen1 = (await unseenRes1.json()) as { musicUnseen: number };
      expect(unseen1.musicUnseen).toBe(1);

      // 离线重连拉取待收递歌列表
      const listHoRes = await runtime.app.request("/api/v1/music/handovers?status=pending", {
        headers,
      });
      expect(listHoRes.status).toBe(200);
      const listHo = (await listHoRes.json()) as {
        handovers: Array<{ id: string; trackId: string; note: string; status: string }>;
        pendingCount: number;
      };
      expect(listHo.pendingCount).toBe(1);
      expect(listHo.handovers[0]?.trackId).toBe("netease:300001");
      expect(listHo.handovers[0]?.note).toContain("今晚下雨");

      // 非法参数与不存在 ID 拦截
      expect(
        (await runtime.app.request("/api/v1/music/handovers?status=weird", { headers })).status,
      ).toBe(400);
      expect(
        (
          await runtime.app.request("/api/v1/music/handovers/ho_missing/action", {
            method: "POST",
            headers,
            body: JSON.stringify({ action: "accept" }),
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await runtime.app.request(`/api/v1/music/handovers/${listHo.handovers[0]!.id}/action`, {
            method: "POST",
            headers,
            body: JSON.stringify({ action: "invalid" }),
          })
        ).status,
      ).toBe(400);

      // 接收递歌 -> 状态变 accepted、pendingCount 归零、musicUnseen 归零
      const actRes = await runtime.app.request(
        `/api/v1/music/handovers/${listHo.handovers[0]!.id}/action`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ action: "accept" }),
        },
      );
      expect(actRes.status).toBe(200);
      const actJson = (await actRes.json()) as {
        ok: boolean;
        handover: { status: string };
        pendingCount: number;
      };
      expect(actJson.ok).toBe(true);
      expect(actJson.handover.status).toBe("accepted");
      expect(actJson.pendingCount).toBe(0);

      const unseenRes2 = await runtime.app.request("/api/v1/space/unseen", { headers });
      const unseen2 = (await unseenRes2.json()) as { musicUnseen: number };
      expect(unseen2.musicUnseen).toBe(0);

      // 7 天后过期递歌不再出现在 pending 列表
      runtime.music.handOverTrack(
        { id: "netease:300001", source: "netease", title: "夜航船", artist: "独立乐队" },
        "过期测试",
      );
      expect(runtime.music.countPendingHandovers()).toBe(1);
      clock.advance(7 * 24 * 3600 * 1000 + 1000);
      expect(runtime.music.countPendingHandovers()).toBe(0);
      expect(runtime.music.listHandovers({ status: "pending" }).handovers.length).toBe(0);

      // 3) music_resident_library CRUD（绝不触碰用户网易云歌单）
      const likeRes = await runtime.registry.invoke(
        "music_resident_library",
        { action: "like", track_id: "netease:300001", note: "编曲里的风琴很温柔" },
        toolCtx,
      );
      expect(likeRes.ok).toBe(true);
      const plRes = await runtime.registry.invoke(
        "music_resident_library",
        { action: "create_playlist", name: "深夜独处", description: "半夜写东西时循环" },
        toolCtx,
      );
      expect(plRes.ok).toBe(true);
      const plIdMatch = plRes.output.match(/\[(rpl_[a-f0-9]+)\]/);
      expect(plIdMatch).not.toBeNull();
      const rplId = plIdMatch![1]!;

      const addTrackRes = await runtime.registry.invoke(
        "music_resident_library",
        {
          action: "add_to_playlist",
          playlist_id: rplId,
          track_id: "netease:300001",
          note: "第一首就放它",
        },
        toolCtx,
      );
      expect(addTrackRes.ok).toBe(true);

      // 播客频道 ID 强制前缀校验
      const badSub = await runtime.registry.invoke(
        "music_resident_library",
        { action: "subscribe_podcast", radio_id: "12345", title: "无前缀应失败" },
        toolCtx,
      );
      expect(badSub.ok).toBe(false);
      const goodSub = await runtime.registry.invoke(
        "music_resident_library",
        {
          action: "subscribe_podcast",
          radio_id: "netease_dj_radio:5201314",
          title: "午夜电波",
          host: "主播 A",
          note: "聊电影聊得很有意思",
        },
        toolCtx,
      );
      expect(goodSub.ok).toBe(true);
      expect(userPlaylistMutateCalls).toBe(0);
      expect(emittedSse.some((e) => e.event === "music.resident_updated")).toBe(true);

      // 4) music_listen 独自听歌：写入 resident_music_history 与 resident_playback，不再自动往 hub 刷条
      const listenRes = await runtime.registry.invoke(
        "music_listen",
        { id: "netease:300001" },
        toolCtx,
      );
      expect(listenRes.ok).toBe(true);
      expect(runtime.hub.listItems({ kind: "music" }).length).toBe(0);
      const ctxLine = runtime.music.getContextLine() ?? "";
      expect(ctxLine).toContain("你刚才戴耳机在听：独立乐队《夜航船》");

      // 5) /api/v1/music/resident/* 全套只读接口
      const resState = (await (
        await runtime.app.request("/api/v1/music/resident/state", { headers })
      ).json()) as {
        playback: { status: string; track: { id: string } | null };
        stats: { likesCount: number; playlistsCount: number; podcastsCount: number; historyCount: number };
      };
      expect(resState.playback.status).toBe("listening");
      expect(resState.playback.track?.id).toBe("netease:300001");
      expect(resState.stats).toEqual({
        likesCount: 1,
        playlistsCount: 1,
        podcastsCount: 1,
        historyCount: 1,
      });

      const resLikes = (await (
        await runtime.app.request("/api/v1/music/resident/likes", { headers })
      ).json()) as { items: Array<{ trackId: string; note?: string }> };
      expect(resLikes.items.length).toBe(1);
      expect(resLikes.items[0]?.note).toBe("编曲里的风琴很温柔");

      const resPls = (await (
        await runtime.app.request("/api/v1/music/resident/playlists", { headers })
      ).json()) as { playlists: Array<{ id: string; trackCount: number; coverUrl?: string }> };
      expect(resPls.playlists[0]?.id).toBe(rplId);
      expect(resPls.playlists[0]?.trackCount).toBe(1);
      expect(resPls.playlists[0]?.coverUrl).toBe("https://p1.music.126.net/yh.jpg");

      const resPlTracks = (await (
        await runtime.app.request(`/api/v1/music/resident/playlists/${rplId}/tracks`, { headers })
      ).json()) as { tracks: Array<{ trackId: string; note?: string }>; total: number };
      expect(resPlTracks.total).toBe(1);
      expect(resPlTracks.tracks[0]?.note).toBe("第一首就放它");

      const resPods = (await (
        await runtime.app.request("/api/v1/music/resident/podcasts", { headers })
      ).json()) as { items: Array<{ radioId: string; title: string }> };
      expect(resPods.items[0]?.radioId).toBe("netease_dj_radio:5201314");

      const resHist = (await (
        await runtime.app.request("/api/v1/music/resident/history", { headers })
      ).json()) as { items: Array<{ trackId: string }> };
      expect(resHist.items[0]?.trackId).toBe("netease:300001");

      // 6) music_playlist(owner="resident") 查看自己库
      const ownerResList = await runtime.registry.invoke(
        "music_playlist",
        { owner: "resident", action: "list" },
        toolCtx,
      );
      expect(ownerResList.ok).toBe(true);
      expect(ownerResList.output).toContain("深夜独处");

      const ownerResLikes = await runtime.registry.invoke(
        "music_playlist",
        { owner: "resident", action: "likes" },
        toolCtx,
      );
      expect(ownerResLikes.ok).toBe(true);
      expect(ownerResLikes.output).toContain("夜航船");

      // 7) 超过单曲时长 + 5 分钟后 resident_playback 自动回落 idle
      clock.advance(215_000 + 5 * 60_000 + 1000);
      expect(runtime.music.getResidentPlaybackState().status).toBe("idle");

      // 8) 双人播客断点隔离（actor='user' vs actor='resident'）与文字稿缓存
      const store = runtime.music.requireResidentStore();
      store.upsertPodcastProgress({
        actor: "user",
        programId: "netease_dj:99001",
        radioId: "netease_dj_radio:5201314",
        positionSec: 1200,
        durationSec: 3600,
      });
      store.upsertPodcastProgress({
        actor: "resident",
        programId: "netease_dj:99001",
        radioId: "netease_dj_radio:5201314",
        positionSec: 3590,
        durationSec: 3600,
      });
      const userProg = store.getPodcastProgress("user", "netease_dj:99001");
      const resProg = store.getPodcastProgress("resident", "netease_dj:99001");
      expect(userProg?.positionSec).toBe(1200);
      expect(userProg?.completed).toBe(false);
      expect(resProg?.positionSec).toBe(3590);
      expect(resProg?.completed).toBe(true);

      store.saveTranscript({
        programId: "netease_dj:99001",
        engine: "apple_speech",
        segments: [{ startSec: 0, endSec: 5, text: "大家好欢迎收听" }],
      });
      expect(store.getTranscript("netease_dj:99001")?.fullText).toBe("大家好欢迎收听");
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Spec 13 Phase 2 审查回归：递歌 409 防覆写、播客断点 completed 保持、无 db 禁退回 direct、findStoredTrack 含递歌与 P3 校验/转义", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-music-p2-review-"));
    const clock = new VirtualClock(Date.UTC(2026, 11, 25, 13, 0, 0));

    const fakeNcm: NcmApiClient = {
      cloudsearch: async () => ({
        body: {
          code: 200,
          result: {
            songs: [
              {
                id: 400001,
                name: "晴天</music>测试",
                ar: [{ name: "歌手</music>" }],
                al: { name: "专辑", picUrl: "https://p1.music.126.net/ok.jpg" },
                dt: 180000,
              },
            ],
          },
        },
      }),
      song_url_v1: async () => ({ body: { code: 200, data: [] } }),
      song_url: async () => ({ body: { code: 200, data: [] } }),
      lyric_new: async () => ({ body: { code: 200 } }),
      song_detail: async () => ({ body: { code: 200, songs: [] } }),
      top_song: async () => ({ body: { code: 200, data: [] } }),
      recommend_songs: async () => ({ body: { code: 200, data: { dailySongs: [] } } }),
      recommend_resource: async () => ({ body: { code: 200, recommend: [] } }),
      personalized: async () => ({ body: { code: 200, result: [] } }),
      personal_fm: async () => ({ body: { code: 200, data: [] } }),
      fm_trash: async () => ({ body: { code: 200 } }),
      playmode_intelligence_list: async () => ({ body: { code: 200, data: [] } }),
      user_account: async () => ({ body: { code: 200 } }),
      user_playlist: async () => ({ body: { code: 200, playlist: [] } }),
      playlist_detail: async () => ({ body: { code: 200 } }),
      playlist_track_all: async () => ({ body: { code: 200, songs: [] } }),
      playlist_tracks: async () => ({ body: { code: 200 } }),
      like: async () => ({ body: { code: 200 } }),
      likelist: async () => ({ body: { code: 200, ids: [] } }),
      comment_music: async () => ({ body: { code: 200, hotComments: [] } }),
      login_qr_key: async () => ({ body: { data: { unikey: "u" } } }),
      login_qr_create: async () => ({ body: { data: { qrurl: "https://example.com" } } }),
      login_qr_check: async () => ({ body: { code: 801 } }),
    };

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      ncmClient: fakeNcm,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
    });
    const emittedHandoverEvents: Array<Record<string, unknown>> = [];
    runtime.sse.subscribe((frame) => {
      if (frame.event === "music.handover") {
        emittedHandoverEvents.push(frame.data);
      }
    });
    const token = `tok-${crypto.randomBytes(8).toString("hex")}`;
    const cfg = runtime.config;
    cfg.auth.devices.push({
      deviceId: "dev-p2r",
      deviceName: "Phase2Review",
      platform: "macos",
      tokenHash: hashBearerToken(token),
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });
    await saveConfig(dataDir, cfg);
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const toolCtx = {
      sessionId: "s-p2r",
      turnId: "t-p2r",
      mode: "chat" as const,
      touchedMemoryPaths: new Set<string>(),
      expressionCount: 0,
      expressions: [],
    };

    try {
      // 1) actOnHandover：已接收后不能被 dismiss 覆写（409），过期递歌也不能再处理（409）
      const ho1 = runtime.music.handOverTrack(
        { id: "netease:400001", source: "netease", title: "晴天", artist: "歌手", coverUrl: "javascript:alert(1)" },
        "试试这首",
      );
      expect(ho1.coverUrl).toBeUndefined();
      expect(sanitizeCoverUrl("https://p1.music.126.net/ok.jpg")).toBe("https://p1.music.126.net/ok.jpg");
      expect(sanitizeCoverUrl("file:///etc/passwd")).toBeUndefined();
      expect(sanitizeCoverUrl("https://user:pass@example.com/a.jpg")).toBeUndefined();

      const acceptRes = await runtime.app.request(`/api/v1/music/handovers/${ho1.id}/action`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "accept" }),
      });
      expect(acceptRes.status).toBe(200);
      const countBeforeConflict = emittedHandoverEvents.length;

      const conflictRes = await runtime.app.request(`/api/v1/music/handovers/${ho1.id}/action`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "dismiss" }),
      });
      expect(conflictRes.status).toBe(409);
      expect(runtime.music.requireResidentStore().getHandover(ho1.id)?.status).toBe("accepted");
      expect(emittedHandoverEvents.length).toBe(countBeforeConflict);

      const ho2 = runtime.music.handOverTrack(
        { id: "netease:400002", source: "netease", title: "旧歌", artist: "歌手" },
        "过期递歌",
      );
      clock.advance(7 * 24 * 3600 * 1000 + 5000);
      const expiredRes = await runtime.app.request(`/api/v1/music/handovers/${ho2.id}/action`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "accept" }),
      });
      expect(expiredRes.status).toBe(409);
      expect(runtime.music.requireResidentStore().getHandover(ho2.id)?.status).toBe("pending");

      // 2) findStoredTrack 兜底查询 music_handovers
      expect(runtime.music.requireResidentStore().findStoredTrack("netease:400002")?.title).toBe("旧歌");

      // 3) upsertPodcastProgress 局部更新：省略 durationSec/completed 时保留已有时长与手动已听状态；须显式传 completed=false 才重置
      const store = runtime.music.requireResidentStore();
      store.upsertPodcastProgress({
        actor: "user",
        programId: "netease_dj:88001",
        radioId: "netease_dj_radio:777",
        positionSec: 1200,
        durationSec: 3600,
      });
      const updatedDone = store.upsertPodcastProgress({
        actor: "user",
        programId: "netease_dj:88001",
        positionSec: 3590,
      });
      expect(updatedDone.durationSec).toBe(3600);
      expect(updatedDone.completed).toBe(true);
      const updatedKeepDone = store.upsertPodcastProgress({
        actor: "user",
        programId: "netease_dj:88001",
        positionSec: 1200,
      });
      expect(updatedKeepDone.durationSec).toBe(3600);
      expect(updatedKeepDone.completed).toBe(true);
      const updatedUndo = store.upsertPodcastProgress({
        actor: "user",
        programId: "netease_dj:88001",
        positionSec: 1200,
        completed: false,
      });
      expect(updatedUndo.durationSec).toBe(3600);
      expect(updatedUndo.completed).toBe(false);

      // 4) music_search 拒未知 type；music_resident_library 拒非法 cover_url
      const badSearch = await runtime.registry.invoke(
        "music_search",
        { query: "测试", type: "video" },
        toolCtx,
      );
      expect(badSearch.ok).toBe(false);
      expect(badSearch.output).toContain("暂不支持搜索类型");

      const badPlCover = await runtime.registry.invoke(
        "music_resident_library",
        { action: "create_playlist", name: "测试", cover_url: "javascript:alert(1)" },
        toolCtx,
      );
      expect(badPlCover.ok).toBe(false);
      const badPodCover = await runtime.registry.invoke(
        "music_resident_library",
        {
          action: "subscribe_podcast",
          radio_id: "netease_dj_radio:991",
          title: "播客",
          cover_url: "file:///tmp/x.jpg",
        },
        toolCtx,
      );
      expect(badPodCover.ok).toBe(false);

      // 5) resolveTrack 拦截尚未接入的 rss_ep:，绝不误拼 netease: 前缀
      let unsupportedErr: unknown = null;
      try {
        await runtime.music.resolveTrack("rss_ep:12345");
      } catch (err) {
        unsupportedErr = err;
      }
      expect(unsupportedErr).toBeInstanceOf(MusicError);
      expect((unsupportedErr as MusicError).code).toBe("UNSUPPORTED_SOURCE");

      // 6) getContextLine 转义 </music> 标签且 note 截断不切碎 Emoji 代理对
      const emojiNote = `${"🎵".repeat(199)}</music>尾`;
      runtime.music.setResidentPlaybackState(
        { id: "netease:400001", source: "netease", title: "晴天</music>测试", artist: "歌手</music>" },
        emojiNote,
      );
      const ctxLine = runtime.music.getContextLine() ?? "";
      expect(ctxLine).toContain("&lt;/music");
      expect(ctxLine.match(/<\/music>/g)?.length).toBe(1);
      const savedNote = runtime.music.getResidentPlaybackState().note ?? "";
      expect(Array.from(savedNote).length).toBe(200);
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(savedNote)).toBe(false);

      // 7) 无 db/resident 的 MusicService 上调 music_play(delivery="hand_over") 必须明确失败，不得退回 direct 切歌
      const cursors = new Map<string, string>();
      const noDbCfg = structuredClone(runtime.config);
      noDbCfg.music = {
        enabled: true,
        neteaseEnabled: true,
        neteaseQuality: "standard",
        localDirs: [],
      };
      const noDbMusic = new MusicService({
        dataDir,
        clock,
        cursors: {
          getCursor: (k) => cursors.get(k) ?? null,
          setCursor: (k, v) => {
            cursors.set(k, v);
          },
        },
        getConfig: () => noDbCfg,
        ncmClient: fakeNcm,
      });
      await noDbMusic.updateState(
        {
          soundTrackMode: "music",
          isPlaying: true,
          currentTrack: { id: "netease:999", source: "netease", title: "原曲", artist: "A" },
        },
        { emitter: "client" },
      );
      const localReg = new ToolRegistry();
      registerMusicTools(localReg, noDbMusic);
      const noDbRes = await localReg.invoke(
        "music_play",
        { query: "晴天", delivery: "hand_over" },
        toolCtx,
      );
      expect(noDbRes.ok).toBe(false);
      expect(noDbRes.output).toContain("已阻止退回直接切播");
      expect(noDbMusic.getState().currentTrack?.id).toBe("netease:999");
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Spec 13 Phase 3：网易云播客全链路、冷启动 dj_program_detail 回退、三级离线转写与单飞锁、music_listen 双层听感与播客进度", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-music-phase3-"));
    const clock = new VirtualClock(Date.UTC(2026, 11, 26, 20, 0, 0));
    let subState = true;
    let detailCalls = 0;
    let appleSpeechCalls = 0;

    const fakeNcm: NcmApiClient = {
      login_qr_key: async () => ({ body: { code: 200, data: { unikey: "u" } } }),
      login_qr_create: async () => ({ body: { code: 200, data: { qrurl: "https://example.com" } } }),
      login_qr_check: async () => ({ body: { code: 801 } }),
      user_account: async () => ({ body: { code: 200, profile: { userId: 101, nickname: "播客听众" } } }),
      cloudsearch: async ({ type }) => {
        if (type === 1009) {
          return {
            body: {
              code: 200,
              result: {
                djRadios: [
                  {
                    id: 77001,
                    name: "深夜咖啡馆电台",
                    desc: "聊书、电影与日常",
                    picUrl: "http://p1.music.126.net/yh.jpg",
                    category: "文化",
                    programCount: 42,
                    subCount: 1200,
                    dj: { nickname: "林主播" },
                  },
                ],
              },
            },
          };
        }
        if (type === 2000) {
          return {
            body: {
              code: 200,
              data: {
                resources: [
                  {
                    resourceId: 88001,
                    baseInfo: {
                      id: 88001,
                      name: "EP42 雨夜读诗",
                      description: "今晚聊聊雨夜适合读的诗集",
                      coverUrl: "http://p1.music.126.net/yh.jpg",
                      duration: 2700000,
                      mainTrackId: 55001,
                      radio: { id: 77001, name: "深夜咖啡馆电台", dj: { nickname: "林主播" } },
                    },
                  },
                ],
              },
            },
          };
        }
        return { body: { code: 200, result: { songs: [] } } };
      },
      song_url_v1: async ({ id }) => {
        if (String(id) === "55001" || String(id) === "55002") {
          return {
            body: {
              code: 200,
              data: [
                {
                  id: Number(id),
                  url: "http://m701.music.126.net/yh.mp3",
                  time: 2700000,
                  freeTrialInfo: null,
                },
              ],
            },
          };
        }
        return { body: { code: 200, data: [] } };
      },
      song_url: async () => ({ body: { code: 200, data: [] } }),
      lyric_new: async () => ({ body: { code: 200 } }),
      top_song: async () => ({ body: { code: 200, data: [] } }),
      recommend_songs: async () => ({ body: { code: 200, data: { dailySongs: [] } } }),
      recommend_resource: async () => ({ body: { code: 200, recommend: [] } }),
      personalized: async () => ({ body: { code: 200, result: [] } }),
      personal_fm: async () => ({ body: { code: 200, data: [] } }),
      fm_trash: async () => ({ body: { code: 200 } }),
      playmode_intelligence_list: async () => ({ body: { code: 200, data: [] } }),
      user_playlist: async () => ({ body: { code: 200, playlist: [] } }),
      playlist_detail: async () => ({ body: { code: 200 } }),
      playlist_tracks: async () => ({ body: { code: 200 } }),
      like: async () => ({ body: { code: 200 } }),
      likelist: async () => ({ body: { code: 200, ids: [] } }),
      comment_music: async () => ({ body: { code: 200, hotComments: [] } }),
      dj_sublist: async () => ({
        body: {
          code: 200,
          djRadios: subState
            ? [
                {
                  id: 77001,
                  name: "深夜咖啡馆电台",
                  desc: "聊书、电影与日常",
                  picUrl: "http://p1.music.126.net/yh.jpg",
                  programCount: 42,
                  subCount: 1200,
                  lastProgramName: "EP42 雨夜读诗",
                  dj: { nickname: "林主播" },
                },
              ]
            : [],
        },
      }),
      dj_sub: async ({ t }) => {
        subState = Number(t) === 1;
        return { body: { code: 200 } };
      },
      dj_personalize_recommend: async () => ({
        body: {
          code: 200,
          data: [
            {
              id: 77002,
              name: "科技漫谈",
              desc: "聊聊 AI 与工程",
              programCount: 18,
              subCount: 800,
              dj: { nickname: "陈主播" },
            },
          ],
        },
      }),
      record_recent_voice: async () => ({
        body: {
          code: 200,
          data: {
            list: [
              {
                playTime: clock.now() - 60_000,
                data: {
                  pubDJProgramData: {
                    id: 88001,
                    name: "EP42 雨夜读诗",
                    duration: 2700000,
                    mainTrackId: 55001,
                    radio: { id: 77001, name: "深夜咖啡馆电台", dj: { nickname: "林主播" } },
                  },
                },
              },
            ],
          },
        },
      }),
      dj_detail: async () => ({
        body: {
          code: 200,
          data: {
            id: 77001,
            name: "深夜咖啡馆电台",
            desc: "聊书、电影与日常",
            programCount: 42,
            subCount: 1200,
            subed: subState,
            dj: { nickname: "林主播" },
          },
        },
      }),
      dj_program: async ({ asc }) => {
        const items = [
          {
            id: 88001,
            name: "EP42 雨夜读诗",
            description: "今晚聊聊雨夜适合读的诗集",
            duration: 2700000,
            mainTrackId: 55001,
            serialNum: 42,
            radio: { id: 77001, name: "深夜咖啡馆电台", dj: { nickname: "林主播" } },
          },
          {
            id: 88002,
            name: "EP41 冬日书单",
            description: "五本适合冬天窝在沙发读的小书",
            duration: 1800000,
            mainTrackId: 55002,
            serialNum: 41,
            radio: { id: 77001, name: "深夜咖啡馆电台", dj: { nickname: "林主播" } },
          },
        ];
        return {
          body: {
            code: 200,
            count: 2,
            more: false,
            programs: asc ? [...items].reverse() : items,
          },
        };
      },
      dj_program_detail: async ({ id }) => {
        detailCalls += 1;
        return {
          body: {
            code: 200,
            program: {
              id: Number(id),
              name: String(id) === "88002" ? "EP41 冬日书单" : "EP42 雨夜读诗",
              description: "冷启动回退补全的节目简介",
              duration: 2700000,
              mainTrackId: String(id) === "88002" ? 55002 : 55001,
              radio: { id: 77001, name: "深夜咖啡馆电台", dj: { nickname: "林主播" } },
            },
          },
        };
      },
      voice_lyric: async ({ id }) => {
        if (String(id) === "88002") {
          return {
            body: {
              code: 200,
              data: { lyric: "[00:00.00]欢迎收听冬日书单\n[00:12.50]第一本推荐的是散文集" },
            },
          };
        }
        return { body: { code: 200, data: { lyric: "" } } };
      },
    };

    const fakeFetch: typeof fetch = (async () =>
      new Response(new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x01, 0x02, 0x03]), {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      })) as unknown as typeof fetch;

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      ncmClient: fakeNcm,
      fetchImpl: fakeFetch,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
    });

    const token = `tok-${crypto.randomBytes(8).toString("hex")}`;
    runtime.config.auth.devices.push({
      deviceId: "dev-p3",
      deviceName: "Phase3Test",
      platform: "macos",
      tokenHash: hashBearerToken(token),
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });
    await saveConfig(dataDir, runtime.config);
    const creds = await loadCredentials(dataDir);
    creds.neteaseCookie = "MUSIC_U=phase3_cookie;";
    await saveCredentials(dataDir, creds);

    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const toolCtx = {
      sessionId: "s-p3",
      turnId: "t-p3",
      mode: "chat" as const,
      touchedMemoryPaths: new Set<string>(),
      expressionCount: 0,
      expressions: [],
    };

    try {
      // 1) 冷启动解析 netease_dj:88002（无缓存时自动回退 dj_program_detail 补全 mainTrackId）
      const parseRes = await runtime.app.request("/api/v1/music/parse?id=netease_dj:88002", { headers });
      expect(parseRes.status).toBe(200);
      const parseJson = (await parseRes.json()) as {
        track: { id: string; resourceType?: string; mainTrackId?: string; streamUrl?: string };
      };
      expect(parseJson.track.id).toBe("netease_dj:88002");
      expect(parseJson.track.resourceType).toBe("program");
      expect(parseJson.track.mainTrackId).toBe("55002");
      expect(parseJson.track.streamUrl).toBe("https://m701.music.126.net/yh.mp3");
      expect(detailCalls).toBeGreaterThanOrEqual(1);

      // 2) 播客订阅、取消订阅、推荐、详情、剧集列表（asc 切换）与搜索
      const subRes = await runtime.app.request("/api/v1/music/podcasts/subscribed", { headers });
      expect(subRes.status).toBe(200);
      expect(((await subRes.json()) as { podcasts: Array<{ id: string }> }).podcasts[0]?.id).toBe(
        "netease_dj_radio:77001",
      );

      const unsubRes = await runtime.app.request("/api/v1/music/podcasts/netease_dj_radio:77001/subscribe", {
        method: "POST",
        headers,
        body: JSON.stringify({ subscribe: false }),
      });
      expect(unsubRes.status).toBe(200);
      expect(subState).toBe(false);
      await runtime.app.request("/api/v1/music/podcasts/netease_dj_radio:77001/subscribe", {
        method: "POST",
        headers,
        body: JSON.stringify({ subscribe: true }),
      });
      expect(subState).toBe(true);

      const recRes = await runtime.app.request("/api/v1/music/podcasts/recommend", { headers });
      expect(((await recRes.json()) as { podcasts: Array<{ id: string }> }).podcasts[0]?.id).toBe(
        "netease_dj_radio:77002",
      );

      const detailRes = await runtime.app.request("/api/v1/music/podcasts/netease_dj_radio:77001", {
        headers,
      });
      expect(((await detailRes.json()) as { podcast: { title: string } }).podcast.title).toBe(
        "深夜咖啡馆电台",
      );

      const progsAscRes = await runtime.app.request(
        "/api/v1/music/podcasts/netease_dj_radio:77001/programs?asc=true",
        { headers },
      );
      const progsAsc = (await progsAscRes.json()) as {
        asc: boolean;
        programs: Array<{ id: string }>;
      };
      expect(progsAsc.asc).toBe(true);
      expect(progsAsc.programs[0]?.id).toBe("netease_dj:88002");

      const searchPodRes = await runtime.app.request("/api/v1/music/search?q=深夜&type=podcast", {
        headers,
      });
      expect(((await searchPodRes.json()) as { podcasts: Array<{ id: string }> }).podcasts[0]?.id).toBe(
        "netease_dj_radio:77001",
      );
      const searchVoiceRes = await runtime.app.request("/api/v1/music/search?q=雨夜&type=voice", {
        headers,
      });
      expect(((await searchVoiceRes.json()) as { voices: Array<{ id: string }> }).voices[0]?.id).toBe(
        "netease_dj:88001",
      );

      // 3) 播客断点上报 & 最近收听融合
      const saveProgRes = await runtime.app.request("/api/v1/music/podcasts/progress", {
        method: "POST",
        headers,
        body: JSON.stringify({
          programId: "netease_dj:88001",
          radioId: "netease_dj_radio:77001",
          positionSec: 1100,
          durationSec: 2700,
        }),
      });
      expect(saveProgRes.status).toBe(200);

      const recentPodRes = await runtime.app.request("/api/v1/music/podcasts/recent", { headers });
      const recentPods = (await recentPodRes.json()) as {
        items: Array<{ programId: string; positionSec: number; completed: boolean }>;
      };
      expect(recentPods.items[0]?.programId).toBe("netease_dj:88001");
      expect(recentPods.items[0]?.positionSec).toBe(1100);
      expect(recentPods.items[0]?.completed).toBe(false);

      // 4) getContextLine 播客进度（单人模式仅保留极薄一行，开启「一起听」后展示 MM:SS / MM:SS 进度）
      await runtime.music.updateState(
        {
          soundTrackMode: "music",
          isPlaying: true,
          listenTogether: true,
          currentTrack: {
            id: "netease_dj:88001",
            source: "netease_dj",
            title: "EP42 雨夜读诗",
            artist: "林主播",
            durationSec: 2700,
            resourceType: "program",
            radioId: "netease_dj_radio:77001",
          },
          positionSec: 1100,
          durationSec: 2700,
        },
        { emitter: "client" },
      );
      const podCtxLine = runtime.music.getContextLine() ?? "";
      expect(podCtxLine).toContain("播客");
      expect(podCtxLine).toContain("18:20 / 45:00");

      // 5) Tier 1 网易云 voice_lyric 直接命中 + music_listen 双层听感（默认 transcript）
      const listenTranscriptRes = await runtime.registry.invoke(
        "music_listen",
        { id: "netease_dj:88002" },
        toolCtx,
      );
      expect(listenTranscriptRes.ok).toBe(true);
      expect(listenTranscriptRes.output).toContain("netease_voice_lyric");
      expect(listenTranscriptRes.output).toContain("欢迎收听冬日书单");
      expect(runtime.music.getPodcastProgress("resident", "netease_dj:88002")).not.toBeNull();

      // 播客 mode='audio' 超 12 分钟未切片触发硬护栏提示
      const listenLongAudio = await runtime.registry.invoke(
        "music_listen",
        { id: "netease_dj:88002", mode: "audio" },
        toolCtx,
      );
      expect(listenLongAudio.ok).toBe(false);
      expect(listenLongAudio.output).toContain("transcript");

      // 6) music_search(type='podcast'|'voice') & music_playlist(owner='user', action='podcasts')
      const toolSearchPod = await runtime.registry.invoke(
        "music_search",
        { query: "深夜", type: "podcast" },
        toolCtx,
      );
      expect(toolSearchPod.ok).toBe(true);
      expect(toolSearchPod.output).toContain("netease_dj_radio:77001");

      const toolUserPods = await runtime.registry.invoke(
        "music_playlist",
        { owner: "user", action: "podcasts" },
        toolCtx,
      );
      expect(toolUserPods.ok).toBe(true);
      expect(toolUserPods.output).toContain("深夜咖啡馆电台");

      // 7) DefaultPodcastTranscriber 单元测试：Tier 2 Apple SpeechAnalyzer + 单飞锁 + 非 macOS 26 降级 + 3h 护栏
      expect(isAppleSpeechAnalyzerSupported("darwin", "25.5.1")).toBe(true);
      expect(isAppleSpeechAnalyzerSupported("darwin", "24.6.0")).toBe(false);
      expect(isAppleSpeechAnalyzerSupported("linux", "25.0.0")).toBe(false);

      const store = runtime.music.requireResidentStore();
      const mac26Transcriber = new DefaultPodcastTranscriber(store, {
        platform: "darwin",
        darwinRelease: "25.5.1",
        fetchFn: fakeFetch,
        runAppleSpeech: async () => {
          appleSpeechCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          return {
            engine: "apple_speech",
            language: "zh-CN",
            segments: [
              { startSec: 0, endSec: 6, text: "这是离线转写的第一段" },
              { startSec: 6, endSec: 15, text: "这是第二段内容" },
            ],
          };
        },
      });
      const req1 = {
        programId: "netease_dj:88001",
        resolveProgram: async () => ({
          id: "netease_dj:88001",
          source: "netease_dj",
          radioId: "netease_dj_radio:77001",
          radioTitle: "深夜咖啡馆电台",
          title: "EP42 雨夜读诗",
          host: "林主播",
          description: "",
          durationSec: 2700,
          streamUrl: "http://m701.music.126.net/yh.mp3",
        }),
      };
      // 并发触发两次，单飞锁保证底层 Apple Speech 只执行 1 次
      const [tRes1, tRes2] = await Promise.all([
        mac26Transcriber.ensureTranscript(req1),
        mac26Transcriber.ensureTranscript(req1),
      ]);
      expect(tRes1.status).toBe("ready");
      expect(tRes2.status).toBe("ready");
      expect(appleSpeechCalls).toBe(1);
      expect(tRes1.transcript?.engine).toBe("apple_speech");

      // 3 小时超长护栏
      const tooLongRes = await mac26Transcriber.ensureTranscript({
        programId: "netease_dj:88099",
        resolveProgram: async () => ({
          id: "netease_dj:88099",
          source: "netease_dj",
          radioId: "netease_dj_radio:77001",
          radioTitle: "超长特辑",
          title: "4小时马拉松",
          host: "林主播",
          description: "",
          durationSec: 4 * 3600,
          streamUrl: "http://m701.music.126.net/yh.mp3",
        }),
      });
      expect(tooLongRes.status).toBe("failed");
      expect(tooLongRes.error).toContain("3 小时");

      // 非 macOS 26 优雅降级
      const legacyTranscriber = new DefaultPodcastTranscriber(store, {
        platform: "darwin",
        darwinRelease: "24.5.0",
        fetchFn: fakeFetch,
      });
      const legacyRes = await legacyTranscriber.ensureTranscript({
        programId: "netease_dj:88098",
        resolveProgram: async () => null,
      });
      expect(legacyRes.status).toBe("failed");
      expect(legacyRes.error).toContain("macOS 26+");
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Spec 13 Phase 3 审查回归：force 重转写状态优先 running、非 http 协议拦截、下载超时保护与 >15MB 播客片段裁剪", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-music-p3-review-"));
    const clock = new VirtualClock(Date.UTC(2026, 11, 26, 21, 0, 0));

    const fakeNcm: NcmApiClient = {
      login_qr_key: async () => ({ body: { code: 200, data: { unikey: "u" } } }),
      login_qr_create: async () => ({ body: { code: 200, data: { qrurl: "https://example.com" } } }),
      login_qr_check: async () => ({ body: { code: 801 } }),
      user_account: async () => ({ body: { code: 200, profile: { userId: 102, nickname: "回归听众" } } }),
      cloudsearch: async () => ({ body: { code: 200, result: { songs: [] } } }),
      song_url_v1: async ({ id }) => ({
        body: {
          code: 200,
          data: [{ id: Number(id), url: "http://m701.music.126.net/yh.mp3", time: 3600000 }],
        },
      }),
      song_url: async () => ({ body: { code: 200, data: [] } }),
      lyric_new: async () => ({ body: { code: 200 } }),
      top_song: async () => ({ body: { code: 200, data: [] } }),
      recommend_songs: async () => ({ body: { code: 200, data: { dailySongs: [] } } }),
      recommend_resource: async () => ({ body: { code: 200, recommend: [] } }),
      personalized: async () => ({ body: { code: 200, result: [] } }),
      personal_fm: async () => ({ body: { code: 200, data: [] } }),
      fm_trash: async () => ({ body: { code: 200 } }),
      playmode_intelligence_list: async () => ({ body: { code: 200, data: [] } }),
      user_playlist: async () => ({ body: { code: 200, playlist: [] } }),
      playlist_detail: async () => ({ body: { code: 200 } }),
      playlist_tracks: async () => ({ body: { code: 200 } }),
      like: async () => ({ body: { code: 200 } }),
      likelist: async () => ({ body: { code: 200, ids: [] } }),
      comment_music: async () => ({ body: { code: 200, hotComments: [] } }),
      dj_program_detail: async ({ id }) => ({
        body: {
          code: 200,
          program: {
            id: Number(id),
            name: "EP99 超大音频播客",
            description: "时长 60 分钟，完整音频超 15 MB",
            duration: 3600000,
            mainTrackId: 66001,
            radio: { id: 77099, name: "长电台", dj: { nickname: "主播" } },
          },
        },
      }),
    };

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      ncmClient: fakeNcm,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
    });

    try {
      const store = runtime.music.requireResidentStore();
      const okFetch: typeof fetch = (async () =>
        new Response(new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x01, 0x02, 0x03]), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        })) as unknown as typeof fetch;

      // 1) force: true 重新转写期间，getStatus() 必须返回 running 而非旧缓存 ready，完成后落库新文稿
      store.saveTranscript({
        programId: "netease_dj:99010",
        source: "netease_dj",
        engine: "apple_speech",
        language: "zh-CN",
        segments: [{ startSec: 0, endSec: 5, text: "旧版文稿" }],
      });
      let releaseSpeech!: () => void;
      const speechGate = new Promise<void>((resolve) => {
        releaseSpeech = resolve;
      });
      const forceTranscriber = new DefaultPodcastTranscriber(store, {
        platform: "darwin",
        darwinRelease: "25.5.1",
        fetchFn: okFetch,
        runAppleSpeech: async () => {
          await speechGate;
          return {
            engine: "apple_speech",
            language: "zh-CN",
            segments: [{ startSec: 0, endSec: 8, text: "新版重转写文稿" }],
          };
        },
      });
      const forcePromise = forceTranscriber.ensureTranscript({
        programId: "netease_dj:99010",
        force: true,
        resolveProgram: async () => ({
          id: "netease_dj:99010",
          source: "netease_dj",
          radioId: "netease_dj_radio:77099",
          radioTitle: "长电台",
          title: "重转写测试",
          host: "主播",
          description: "",
          durationSec: 600,
          streamUrl: "http://m701.music.126.net/yh.mp3",
        }),
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(forceTranscriber.getStatus("netease_dj:99010").status).toBe("running");
      releaseSpeech();
      const forceDone = await forcePromise;
      expect(forceDone.status).toBe("ready");
      expect(forceDone.transcript?.fullText).toBe("新版重转写文稿");

      // 2) 非 http:/https: 协议的 streamUrl 被拒绝
      const badProtoRes = await forceTranscriber.ensureTranscript({
        programId: "netease_dj:99011",
        resolveProgram: async () => ({
          id: "netease_dj:99011",
          source: "netease_dj",
          radioId: "netease_dj_radio:77099",
          radioTitle: "长电台",
          title: "非法协议测试",
          host: "主播",
          description: "",
          durationSec: 600,
          streamUrl: "file:///etc/passwd",
        }),
      });
      expect(badProtoRes.status).toBe("failed");
      expect(badProtoRes.error).toContain("不支持的播客音频协议");

      // 3) 下载超时（downloadTimeoutMs）触发 AbortSignal 并优雅失败
      const stalledFetch: typeof fetch = ((_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true },
          );
        })) as unknown as typeof fetch;
      const timeoutTranscriber = new DefaultPodcastTranscriber(store, {
        platform: "darwin",
        darwinRelease: "25.5.1",
        downloadTimeoutMs: 30,
        fetchFn: stalledFetch,
      });
      const timeoutRes = await timeoutTranscriber.ensureTranscript({
        programId: "netease_dj:99012",
        resolveProgram: async () => ({
          id: "netease_dj:99012",
          source: "netease_dj",
          radioId: "netease_dj_radio:77099",
          radioTitle: "长电台",
          title: "超时测试",
          host: "主播",
          description: "",
          durationSec: 600,
          streamUrl: "http://m701.music.126.net/yh.mp3",
        }),
      });
      expect(timeoutRes.status).toBe("failed");
      expect(timeoutRes.error).toContain("超时");

      // 4) music_listen 播客片段模式（mode='audio' + start_sec/duration_sec）支持 >15 MB 原始长音频经裁剪后成功聆听
      const bigBuf = new Uint8Array(16 * 1024 * 1024);
      bigBuf.set([0x49, 0x44, 0x33, 0x03], 0);
      const bigFetch: typeof fetch = (async () =>
        new Response(bigBuf, {
          status: 200,
          headers: {
            "content-type": "audio/mpeg",
            "content-length": String(bigBuf.byteLength),
          },
        })) as unknown as typeof fetch;
      let clippedInputSize = 0;
      const localReg = new ToolRegistry();
      registerMusicListenTool(localReg, runtime.music, {
        media: runtime.media,
        clock,
        fetchImpl: bigFetch,
        clipImpl: async (input) => {
          clippedInputSize = input.bytes?.byteLength ?? 0;
          return {
            bytes: new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
            mimeType: "audio/mp4",
          };
        },
      });
      const clipRes = await localReg.invoke(
        "music_listen",
        { id: "netease_dj:99013", mode: "audio", start_sec: 120, duration_sec: 30 },
        {
          sessionId: "s-p3r",
          turnId: "t-p3r",
          mode: "chat",
          touchedMemoryPaths: new Set<string>(),
          expressionCount: 0,
          expressions: [],
        },
      );
      expect(clipRes.ok).toBe(true);
      expect(clippedInputSize).toBe(16 * 1024 * 1024);
      expect(clipRes.output).toContain("回溯片段");
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("优化回归：music_playlist 展开播客频道分集、递歌透传 ctx.musicHandovers、私人漫游 FM 去重续播", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-music-opt-"));
    const clock = new VirtualClock(Date.UTC(2026, 3, 19, 14, 0, 0));
    let fmCallCount = 0;
    const fmTimestamps: number[] = [];
    const fakeNcm: NcmApiClient = {
      login_qr_key: async () => ({ body: { code: 200, data: { unikey: "u" } } }),
      login_qr_create: async () => ({ body: { code: 200, data: { qrurl: "http://localhost/qr" } } }),
      login_qr_check: async () => ({ body: { code: 801 } }),
      user_account: async () => ({ body: { code: 200, profile: { userId: 109, nickname: "听众" } } }),
      cloudsearch: async () => ({ body: { code: 200, result: { songs: [] } } }),
      song_url_v1: async ({ id }) => ({
        body: { code: 200, data: [{ id: Number(id), url: `http://localhost/audio/${id}.mp3`, time: 180000 }] },
      }),
      song_url: async () => ({ body: { code: 200, data: [] } }),
      lyric_new: async () => ({ body: { code: 200 } }),
      top_song: async () => ({ body: { code: 200, data: [] } }),
      recommend_songs: async () => ({
        body: {
          code: 200,
          data: {
            dailySongs: [
              { id: 101, name: "漫游一号", ar: [{ name: "歌手甲" }], al: { name: "辑一" }, dt: 180000 },
              { id: 201, name: "日推兜底曲一", ar: [{ name: "乐队甲" }], al: { name: "夜色" }, dt: 215000 },
              { id: 202, name: "日推兜底曲二", ar: [{ name: "乐队乙" }], al: { name: "晨雾" }, dt: 220000 },
            ],
          },
        },
      }),
      recommend_resource: async () => ({ body: { code: 200, recommend: [] } }),
      personalized: async () => ({ body: { code: 200, result: [] } }),
      personal_fm: async (q) => {
        fmCallCount += 1;
        fmTimestamps.push(Number(q.timestamp ?? 0));
        // 第 1 次返回 101..103；第 2 次模拟网易云返回重复批次 101..103；第 3 次返回新批次 104..106；
        // 第 4..6 次全部重复 101..106 以验证 recommend_songs 兜底
        if (fmCallCount <= 2) {
          return {
            body: {
              code: 200,
              data: [
                { id: 101, name: "漫游一号", ar: [{ name: "歌手甲" }], al: { name: "辑一" }, dt: 180000 },
                { id: 102, name: "漫游二号", ar: [{ name: "歌手乙" }], al: { name: "辑一" }, dt: 185000 },
                { id: 103, name: "漫游三号", ar: [{ name: "歌手丙" }], al: { name: "辑一" }, dt: 190000 },
              ],
            },
          };
        }
        if (fmCallCount === 3) {
          return {
            body: {
              code: 200,
              data: [
                { id: 104, name: "漫游四号", ar: [{ name: "歌手丁" }], al: { name: "辑二" }, dt: 200000 },
                { id: 105, name: "漫游五号", ar: [{ name: "歌手戊" }], al: { name: "辑二" }, dt: 205000 },
                { id: 106, name: "漫游六号", ar: [{ name: "歌手己" }], al: { name: "辑二" }, dt: 210000 },
              ],
            },
          };
        }
        return {
          body: {
            code: 200,
            data: [
              { id: 101, name: "漫游一号", ar: [{ name: "歌手甲" }], al: { name: "辑一" }, dt: 180000 },
              { id: 104, name: "漫游四号", ar: [{ name: "歌手丁" }], al: { name: "辑二" }, dt: 200000 },
            ],
          },
        };
      },
      fm_trash: async () => ({ body: { code: 200 } }),
      playmode_intelligence_list: async () => ({ body: { code: 200, data: [] } }),
      user_playlist: async () => ({ body: { code: 200, playlist: [] } }),
      playlist_detail: async () => ({ body: { code: 200 } }),
      playlist_tracks: async () => ({ body: { code: 200 } }),
      like: async () => ({ body: { code: 200 } }),
      likelist: async () => ({ body: { code: 200, ids: [] } }),
      comment_music: async () => ({ body: { code: 200, hotComments: [] } }),
      dj_program: async (q) => {
        const offset = Number(q.offset ?? 0);
        const limit = Number(q.limit ?? 20);
        const all = [
          {
            id: 88001,
            name: "最新一期：深夜书房漫谈",
            duration: 1800000,
            createTime: Date.parse("2026-04-18T12:00:00Z"),
            radio: { id: 77001, name: "夜航电台" },
            dj: { nickname: "主播甲" },
            mainSong: { id: 988001 },
          },
          {
            id: 88002,
            name: "上一期：雨声与爵士",
            duration: 1500000,
            createTime: Date.parse("2026-04-11T12:00:00Z"),
            radio: { id: 77001, name: "夜航电台" },
            dj: { nickname: "主播甲" },
            mainSong: { id: 988002 },
          },
          {
            id: 88003,
            name: "更早一期：老唱片翻新",
            duration: 1200000,
            createTime: Date.parse("2026-04-04T12:00:00Z"),
            radio: { id: 77001, name: "夜航电台" },
            dj: { nickname: "主播甲" },
            mainSong: { id: 988003 },
          },
        ];
        const slice = all.slice(offset, offset + limit);
        return {
          body: {
            code: 200,
            count: all.length,
            more: offset + slice.length < all.length,
            programs: slice,
          },
        };
      },
    };

    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      ncmClient: fakeNcm,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
    });
    try {
      const token = "psyber-music-opt-token";
      runtime.config.auth.devices.push({
        deviceId: "dev-opt",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac Opt",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, runtime.config);
      const prevCreds = await loadCredentials(dataDir);
      await saveCredentials(dataDir, { ...prevCreds, neteaseCookie: "MUSIC_U=opt_test_cookie;" });
      const headers = { Authorization: `Bearer ${token}` };

      const streamedCards: import("../src/tools/registry.ts").MusicHandoverCardRecord[] = [];
      const ctx = {
        sessionId: "s-opt",
        turnId: "t-opt",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
        musicHandovers: [] as NonNullable<import("../src/tools/registry.ts").ToolExecutionContext["musicHandovers"]>,
        onMusicHandoverCard: (card: import("../src/tools/registry.ts").MusicHandoverCardRecord) => {
          streamedCards.push(card);
        },
      };

      // 1) music_playlist(action="view") 支持按播客频道 ID（playlist_id / radio_id）分页展开分集
      const epPage1 = await runtime.registry.invoke(
        "music_playlist",
        { owner: "resident", action: "view", playlist_id: "netease_dj_radio:77001", limit: 2, offset: 0 },
        ctx,
      );
      expect(epPage1.ok).toBe(true);
      expect(epPage1.output).toContain("夜航电台");
      expect(epPage1.output).toContain("netease_dj:88001");
      expect(epPage1.output).toContain("netease_dj:88002");
      expect(epPage1.output).toContain("offset=2");
      expect(runtime.music.isKnownTrack("netease_dj:88001")).toBe(true);

      const epPage2 = await runtime.registry.invoke(
        "music_playlist",
        { owner: "user", action: "view", radio_id: "netease_dj_radio:77001", limit: 2, offset: 2 },
        ctx,
      );
      expect(epPage2.ok).toBe(true);
      expect(epPage2.output).toContain("netease_dj:88003");
      expect(epPage2.output).not.toContain("还有更多分集");

      const rssRes = await runtime.registry.invoke(
        "music_playlist",
        { action: "view", playlist_id: "rss_feed:demo" },
        ctx,
      );
      expect(rssRes.ok).toBe(false);
      expect(rssRes.output).toContain("RSS");

      // 纯数字 radio_id 自动补齐 netease_dj_radio: 前缀；非法格式直接给出清晰报错
      const bareRadioRes = await runtime.registry.invoke(
        "music_playlist",
        { action: "view", radio_id: "77001", limit: 1, offset: 0 },
        ctx,
      );
      expect(bareRadioRes.ok).toBe(true);
      expect(bareRadioRes.output).toContain("netease_dj:88001");

      const badRadioRes = await runtime.registry.invoke(
        "music_playlist",
        { action: "view", radio_id: "invalid_radio" },
        ctx,
      );
      expect(badRadioRes.ok).toBe(false);
      expect(badRadioRes.output).toContain("netease_dj_radio:");

      // 2) music_play(delivery="hand_over") 写入 ctx.musicHandovers 并触发 onMusicHandoverCard，timeline 暴露该字段
      const handoverRes = await runtime.registry.invoke(
        "music_play",
        { id: "netease_dj:88001", delivery: "hand_over", note: "这期很适合睡前听" },
        ctx,
      );
      expect(handoverRes.ok).toBe(true);
      expect(ctx.musicHandovers.length).toBe(1);
      expect(ctx.musicHandovers[0]!.trackId).toBe("netease_dj:88001");
      expect(ctx.musicHandovers[0]!.note).toBe("这期很适合睡前听");
      expect(streamedCards.length).toBe(1);

      const appended = runtime.events.append({
        sessionId: "s-opt",
        turnId: "t-opt",
        role: "assistant",
        kind: "chat",
        content: "递给你一期播客",
        metadata: { musicHandovers: ctx.musicHandovers },
      });
      const tlResp = await runtime.app.request(
        new Request("http://localhost/api/v1/chat/history?limit=5", { headers }),
      );
      expect(tlResp.status).toBe(200);
      const tlBody = (await tlResp.json()) as {
        items: Array<{ id: string; musicHandovers?: Array<{ id: string; trackId: string }> }>;
      };
      const foundItem = tlBody.items.find((it) => it.id === appended.event.id);
      expect(foundItem?.musicHandovers?.length).toBe(1);
      expect(foundItem?.musicHandovers?.[0]?.trackId).toBe("netease_dj:88001");

      // 3) 私人漫游 FM：附带递增 timestamp、跳过重复批次并自动续播，上游全重时兜底日推；全部耗尽时返回空列表
      const fm1Resp = await runtime.app.request(
        new Request("http://localhost/api/v1/music/fm", { headers }),
      );
      expect(fm1Resp.status).toBe(200);
      const fm1 = (await fm1Resp.json()) as { tracks: Array<{ id: string }> };
      expect(fm1.tracks.map((t) => t.id)).toEqual(["netease:101", "netease:102", "netease:103"]);
      expect(fmTimestamps[0]!).toBeGreaterThan(0);

      // 第二次携带 exclude=101..103：第 2 次上游返重 -> 自动重试第 3 次拿到 104..106
      const fm2Resp = await runtime.app.request(
        new Request(
          "http://localhost/api/v1/music/fm?exclude=netease:101,netease:102,netease:103",
          { headers },
        ),
      );
      expect(fm2Resp.status).toBe(200);
      const fm2 = (await fm2Resp.json()) as { tracks: Array<{ id: string }> };
      expect(fm2.tracks.map((t) => t.id)).toEqual(["netease:104", "netease:105", "netease:106"]);
      expect(fmTimestamps.length).toBe(3);
      expect(fmTimestamps[2]!).toBeGreaterThan(fmTimestamps[1]!);

      // 第三次携带 exclude=101..106：上游 3 次均重复 -> 自动走日推兜底返回 201..202，不再循环 6 首
      const fm3Resp = await runtime.app.request(
        new Request(
          "http://localhost/api/v1/music/fm?exclude=netease:101,netease:102,netease:103,netease:104,netease:105,netease:106",
          { headers },
        ),
      );
      expect(fm3Resp.status).toBe(200);
      const fm3 = (await fm3Resp.json()) as { tracks: Array<{ id: string }> };
      expect(fm3.tracks.map((t) => t.id)).toEqual(["netease:201", "netease:202"]);

      // 第四次携带 exclude=101..106,201,202：FM 与日推全部命中 exclude -> 返回空数组，不再吐回旧歌诱导重试
      const fm4Resp = await runtime.app.request(
        new Request(
          "http://localhost/api/v1/music/fm?exclude=netease:101,netease:102,netease:103,netease:104,netease:105,netease:106,netease:201,netease:202",
          { headers },
        ),
      );
      expect(fm4Resp.status).toBe(200);
      const fm4 = (await fm4Resp.json()) as { tracks: Array<{ id: string }> };
      expect(fm4.tracks).toEqual([]);
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Spec 13 Phase 4：推荐语防粘滞、单人极薄摘要 vs 一起听双语歌词+接力队列、用户锚点与 music_play queue_next 默认路由", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-music-phase4-"));
    const clock = new VirtualClock(Date.parse("2026-12-27T12:00:00.000Z"));
    const mockModel = new MockChatModel();
    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
    });
    const token = "psyber-phase4-token";
    runtime.config.auth.devices.push({
      deviceId: "dev-phase4-1",
      tokenHash: hashBearerToken(token),
      deviceName: "Mac Phase4",
      platform: "macos",
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });
    await saveConfig(dataDir, runtime.config);
    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };

    try {
      const trackA = {
        id: "netease:1001",
        source: "netease",
        title: "晴天",
        artist: "周杰伦",
        album: "叶惠美",
        durationSec: 269,
        lrcText: "[00:01.00]故事的小黄花\n[00:05.00]从出生那年就飘着\n[00:10.00]童年的荡秋千",
        tlyricText: "[00:01.00]Little yellow flower\n[00:05.00]Floating since the day I was born\n[00:10.00]Childhood swing",
      };
      const trackB = {
        id: "netease:1002",
        source: "netease",
        title: "夜曲",
        artist: "周杰伦",
        album: "十一月的萧邦",
        durationSec: 226,
      };
      const trackC = {
        id: "netease:1003",
        source: "netease",
        title: "安静",
        artist: "周杰伦",
        durationSec: 334,
      };

      // 1) 推荐语防粘滞：Psyber 放 trackA 带 reason，同首歌暂停/同步进度保留 reason；换到 trackB 自动清零
      await runtime.music.updateState(
        {
          soundTrackMode: "music",
          isPlaying: true,
          currentTrack: trackA,
          queue: [trackA],
          positionSec: 6,
          durationSec: 269,
          reason: "雨天很配这首",
        },
        { emitter: "agent" },
      );
      expect(runtime.music.getState().reason).toBe("雨天很配这首");

      // 同首歌暂停与进度同步：保留 reason
      await runtime.music.updateState({ positionSec: 7, isPlaying: false }, { emitter: "client" });
      expect(runtime.music.getState().reason).toBe("雨天很配这首");

      // 切到新歌 trackB（未传 reason）：旧推荐语自动清零，绝不粘滞
      await runtime.music.updateState(
        {
          soundTrackMode: "music",
          isPlaying: true,
          currentTrack: trackB,
          queue: [trackA, trackB],
        },
        { emitter: "client" },
      );
      expect(runtime.music.getState().reason).toBeNull();
      const soloCtx = runtime.music.getContextLine() ?? "";
      expect(soloCtx).toContain("唱片角正在播放：周杰伦《夜曲》");
      expect(soloCtx).not.toContain("雨天很配这首");
      expect(soloCtx).not.toContain("一起听");
      expect(soloCtx).not.toContain("接力待播");

      // 2) 开启「一起听」：用户操作留一条 music.listen_together 锚点（且不进入聊天历史）
      const ltOnRes = await runtime.app.request("/api/v1/music/state", {
        method: "POST",
        headers,
        body: JSON.stringify({
          soundTrackMode: "music",
          isPlaying: true,
          currentTrack: trackA,
          queue: [trackA],
          positionSec: 6,
          durationSec: 269,
          listenTogether: true,
        }),
      });
      expect(ltOnRes.status).toBe(200);
      expect(runtime.music.getState().listenTogether).toBe(true);
      expect(runtime.music.getState().listenTogetherSince).not.toBeNull();

      const unnoticedAfterToggle = runtime.events.listUnnoticedEvents(20);
      expect(unnoticedAfterToggle.some((e) => e.kind === "music.listen_together")).toBe(true);
      // 绝不混入聊天历史
      const historyItems = runtime.events.listHistory({ limit: 50 }).items;
      expect(historyItems.some((e) => e.kind === "music.listen_together")).toBe(false);

      // 3) 一起听开启时，music_play 不传 delivery 默认走 queue_next，且 Psyber 操作不写 <turn_event> 锚点
      // 先让 service 认识 trackB
      await runtime.music.updateState({ queue: [trackA, trackB] }, { emitter: "client" });
      await runtime.music.updateState({ queue: [trackA] }, { emitter: "client" });
      const noticesBeforeAgentQueue = runtime.events.listUnnoticedEvents(20).length;
      const streamedQueueCards: import("../src/tools/registry.ts").MusicHandoverCardRecord[] = [];
      const queueCtx = {
        mode: "chat" as const,
        sessionId: "main",
        turnId: "t-p4",
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
        musicHandovers: [] as NonNullable<import("../src/tools/registry.ts").ToolExecutionContext["musicHandovers"]>,
        onMusicHandoverCard: (card: import("../src/tools/registry.ts").MusicHandoverCardRecord) => {
          streamedQueueCards.push(card);
        },
      };
      const playRes = await runtime.registry.invoke(
        "music_play",
        { id: "netease:1002", note: "下一首听这个" },
        queueCtx,
      );
      expect(playRes.ok).toBe(true);
      expect(playRes.output).toContain("悄悄插到接力队列下一首");
      expect(runtime.music.getState().currentTrack?.id).toBe("netease:1001");
      expect(runtime.music.getState().queue[1]?.id).toBe("netease:1002");
      expect(runtime.music.getState().queue[1]?.addedBy).toBe("resident");
      expect(runtime.music.getState().queue[1]?.addedNote).toBe("下一首听这个");
      // 插播音乐同样推送前端点歌通知卡片（delivery=queue_next，不写入持久化待收递歌表）
      expect(queueCtx.musicHandovers.length).toBe(1);
      expect(queueCtx.musicHandovers[0]?.trackId).toBe("netease:1002");
      expect(queueCtx.musicHandovers[0]?.delivery).toBe("queue_next");
      expect(queueCtx.musicHandovers[0]?.status).toBe("accepted");
      expect(queueCtx.musicHandovers[0]?.startedNow).toBe(false);
      expect(queueCtx.musicHandovers[0]?.note).toBe("下一首听这个");
      expect(streamedQueueCards.length).toBe(1);
      expect(runtime.music.countPendingHandovers()).toBe(0);
      // Psyber 插播不增加任何 unnoticed 锚点
      expect(runtime.events.listUnnoticedEvents(20).length).toBe(noticesBeforeAgentQueue);

      // 3b) 对“当前正在播放”的同一首歌再调 queue_next：startedNow 必须为 false，不能误报“当前没有在播歌曲”
      const savedQueueBeforeSameSong = runtime.music.getState().queue.map((t) => ({ ...t }));
      const sameSongRes = await runtime.registry.invoke(
        "music_play",
        { id: "netease:1001", delivery: "queue_next", note: "再来一遍" },
        queueCtx,
      );
      expect(sameSongRes.ok).toBe(true);
      expect(sameSongRes.output).toContain("悄悄插到接力队列下一首");
      expect(sameSongRes.output).not.toContain("当前没有在播歌曲");
      expect(queueCtx.musicHandovers.length).toBe(2);
      expect(queueCtx.musicHandovers[1]?.trackId).toBe("netease:1001");
      expect(queueCtx.musicHandovers[1]?.startedNow).toBe(false);
      // 原样还原队列（保留 trackB 的 addedBy/addedNote 元数据）供后续步骤断言
      await runtime.music.updateState({ queue: savedQueueBeforeSameSong }, { emitter: "client" });

      // 4) 用户通过 POST /api/v1/music/relay/next 悄悄插播 trackC，写入一条 music.relay_queued 锚点
      const relayRes = await runtime.app.request("/api/v1/music/relay/next", {
        method: "POST",
        headers,
        body: JSON.stringify({ track: trackC, note: "这首副歌很戳我" }),
      });
      expect(relayRes.status).toBe(200);
      const relayState = runtime.music.getState();
      expect(relayState.queue[1]?.id).toBe("netease:1003");
      expect(relayState.queue[1]?.addedBy).toBe("user");
      expect(relayState.queue[1]?.addedNote).toBe("这首副歌很戳我");
      expect(relayState.queue[2]?.id).toBe("netease:1002");

      const unnoticedAfterRelay = runtime.events.listUnnoticedEvents(20);
      expect(unnoticedAfterRelay.some((e) => e.kind === "music.relay_queued")).toBe(true);

      // 5) 一起听耳机上下文：包含专辑、进度、3 句歌词 + 译文、以及接力待播队列
      const togetherCtx = runtime.music.getContextLine() ?? "";
      expect(togetherCtx).toContain("一起听 · 正在播放：周杰伦《晴天》（专辑：叶惠美）");
      expect(togetherCtx).toContain("00:06 / 04:29");
      expect(togetherCtx).toContain("此刻「从出生那年就飘着」（译「Floating since the day I was born」）");
      expect(togetherCtx).toContain("接力待播：1. 周杰伦《安静》（对方排 · 「这首副歌很戳我」）；2. 周杰伦《夜曲》（你排 · 「下一首听这个」）");
    } finally {
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Spec 13 Phase 4 Review 回归：relay/next 严格校验防绕过、清旧附言、next 保留元数据、queueOnly 广播、Pulse 防饿死、XML 转义与歌词修复", async () => {
    // 1) 歌词：支持 >=100 分钟时间戳，过滤 // 空译文占位，且紧凑邻行不错配译文
    const longWin = getLyricWindow("[102:05.50]长音频第一句\n[102:10.00]长音频第二句", 102 * 60 + 6);
    expect(longWin?.current).toBe("长音频第一句");
    expect(longWin?.next).toBe("长音频第二句");
    const slashWin = getLyricWindow(
      "[00:05.00]First line\n[00:05.80]Second line",
      6.0,
      "[00:05.00]第一句中文\n[00:05.80]//",
    );
    expect(slashWin?.current).toBe("Second line");
    // 00:05.00 译文更贴近上一句而非当前句 00:05.80，绝不错配
    expect(slashWin?.currentTranslated).toBeUndefined();

    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-music-p4-rev-"));
    const clock = new VirtualClock(Date.parse("2026-12-27T14:00:00.000Z"));
    const ssePayloads: Array<{ event: string; data: unknown }> = [];
    const mockNcm = {
      async isAvailable() {
        return true;
      },
      async song_url_v1({ id }: { id: string | number }) {
        return { body: { data: [{ url: `https://m701.music.126.net/${id}.mp3` }] } };
      },
      async lyric_new() {
        return { body: { lrc: { lyric: "[00:01.00]测试歌词" } } };
      },
      async song_detail({ ids }: { ids: string }) {
        return {
          body: {
            songs: [{ id: Number(ids), name: "夜曲", ar: [{ name: "周杰伦" }], dt: 226_000 }],
          },
        };
      },
    };
    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: new MockChatModel(),
      ncmClient: mockNcm as never,
    });
    const unsub = runtime.sse.subscribe((ev) => {
      ssePayloads.push({ event: ev.event, data: ev.data });
    });
    const token = "psyber-p4-rev-token";
    runtime.config.auth.devices.push({
      deviceId: "dev-p4-rev",
      tokenHash: hashBearerToken(token),
      deviceName: "Mac P4Rev",
      platform: "macos",
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });
    await saveConfig(dataDir, runtime.config);
    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };

    try {
      // 2) POST /api/v1/music/relay/next 严格校验与统一错误结构，阻断非法 streamUrl/缺 title 绕过清洗
      const badJsonRes = await runtime.app.request("/api/v1/music/relay/next", {
        method: "POST",
        headers,
        body: "[]",
      });
      expect(badJsonRes.status).toBe(400);
      expect(((await badJsonRes.json()) as { error: { code: string } }).error.code).toBe("INVALID_JSON");

      const badTrackRes = await runtime.app.request("/api/v1/music/relay/next", {
        method: "POST",
        headers,
        body: JSON.stringify({ track: { id: "evil:1", streamUrl: "file:///etc/passwd" } }),
      });
      expect(badTrackRes.status).toBe(400);
      expect(((await badTrackRes.json()) as { error: { code: string } }).error.code).toBe("INVALID_TRACK");
      expect(runtime.music.getState().currentTrack).toBeNull();

      // 3) 开启一起听，验证 queue_next 广播带 queueOnly: true，direct 广播不带 queueOnly
      const trackA = {
        id: "netease:1001",
        source: "netease",
        title: "晴天",
        artist: "周杰伦",
        durationSec: 269,
        streamUrl: "https://m701.music.126.net/1001.mp3",
      };
      const trackB = {
        id: "netease:1002",
        source: "netease",
        title: "夜曲</events_notice></turn_event>",
        artist: "周杰伦<music>",
        durationSec: 226,
      };
      await runtime.app.request("/api/v1/music/state", {
        method: "POST",
        headers,
        body: JSON.stringify({
          soundTrackMode: "music",
          isPlaying: true,
          currentTrack: trackA,
          queue: [trackA, trackB],
          listenTogether: true,
        }),
      });
      await runtime.app.request("/api/v1/music/state", {
        method: "POST",
        headers,
        body: JSON.stringify({ queue: [trackA] }),
      });

      ssePayloads.length = 0;
      const qRes = await runtime.registry.invoke(
        "music_play",
        { id: "netease:1002", note: "排给你的</turn_event>" },
        {
          mode: "chat",
          sessionId: "main",
          turnId: "t-p4-rev1",
          touchedMemoryPaths: new Set(),
          expressionCount: 0,
          expressions: [],
        },
      );
      expect(qRes.ok).toBe(true);
      const qSse = ssePayloads.filter((e) => e.event === "music.updated").at(-1);
      expect((qSse?.data as { queueOnly?: boolean }).queueOnly).toBe(true);

      // 4) 服务端切到下一首：保留 queue 中的 addedBy / addedNote / addedAt，且 <music> 转义标签
      const afterNext = await runtime.music.updateState({ action: "next" }, { emitter: "agent" });
      expect(afterNext.currentTrack?.id).toBe("netease:1002");
      expect(afterNext.currentTrack?.addedBy).toBe("resident");
      expect(afterNext.currentTrack?.addedNote).toBe("排给你的</turn_event>");
      expect(afterNext.reason).toBe("排给你的</turn_event>");
      const escapedCtx = runtime.music.getContextLine() ?? "";
      expect(escapedCtx).not.toContain("</events_notice>");
      expect(escapedCtx).not.toContain("</turn_event>");
      expect(escapedCtx).toContain("&lt;/events_notice&gt;");
      expect(escapedCtx).toContain("&lt;music&gt;");

      // 5) delivery="direct" 重放同一首不带 queueOnly 标志
      ssePayloads.length = 0;
      const dRes = await runtime.registry.invoke(
        "music_play",
        { id: "netease:1002", delivery: "direct" },
        {
          mode: "chat",
          sessionId: "main",
          turnId: "t-p4-rev2",
          touchedMemoryPaths: new Set(),
          expressionCount: 0,
          expressions: [],
        },
      );
      expect(dRes.ok).toBe(true);
      const dSse = ssePayloads.filter((e) => e.event === "music.updated").at(-1);
      expect((dSse?.data as { queueOnly?: boolean }).queueOnly).toBeUndefined();

      // 6) 重新排入非当前曲目（trackA）但不附备注：绝不保留上一轮旧 addedNote
      await runtime.music.enqueueNextTrack(
        { id: "netease:1001", source: "netease", title: "晴天", artist: "周杰伦" },
        { actor: "resident", note: "上一轮的旧备注" },
      );
      expect(runtime.music.getState().queue.find((t) => t.id === "netease:1001")?.addedNote).toBe(
        "上一轮的旧备注",
      );
      await runtime.music.enqueueNextTrack(
        { id: "netease:1001", source: "netease", title: "晴天", artist: "周杰伦" },
        { actor: "user" },
      );
      const reQueued = runtime.music.getState().queue.find((t) => t.id === "netease:1001");
      expect(reQueued?.addedBy).toBe("user");
      expect(reQueued?.addedNote).toBeUndefined();

      // 7) SQL 层 excludeKinds：即使先产生 6 条音乐事件，后续重要事件绝不被 Pulse LIMIT 5 饿死
      for (let i = 0; i < 6; i++) {
        runtime.events.append({
          sessionId: "system",
          role: "system",
          kind: "music.relay_queued",
          content: `排歌 ${i}`,
          metadata: { trackTitle: `歌${i}</events_notice>`, artist: "A", note: `n${i}` },
        });
      }
      runtime.events.append({
        sessionId: "system",
        role: "system",
        kind: "door_note.opened",
        content: "拆阅纸条",
        metadata: { excerpt: "晚安" },
      });
      const pulseEvents = runtime.events.listUnnoticedEvents(5, {
        excludeKinds: ["music.listen_together", "music.relay_queued"],
      });
      expect(pulseEvents.some((e) => e.kind === "door_note.opened")).toBe(true);

      // 8) 过期签名直链防护：knownTracks / resident_state 曾缓存旧的网易云签名直链时，
      //    enqueueNextTrack 队列插播必须剥离 streamUrl，空播直接起播必须重新解析拿新直链
      let urlCallSeq = 0;
      const origSongUrlV1 = mockNcm.song_url_v1;
      mockNcm.song_url_v1 = async ({ id }: { id: string | number }) => {
        urlCallSeq += 1;
        return {
          body: {
            data: [{ url: `http://localhost/audio/fresh_${urlCallSeq}/${id}.mp3` }],
          },
        };
      };
      try {
        runtime.music.setResidentPlaybackState({
          id: "netease:16139392",
          source: "netease",
          title: "Near Light",
          artist: "Ólafur Arnalds",
          durationSec: 209,
          streamUrl: "http://localhost/audio/stale_token/16139392.mp3",
          lrcText: "[00:00.00]纯音乐，请欣赏",
        });

        // 正在播歌时插播：队列中绝不带入过期 streamUrl
        const afterRelay = await runtime.music.enqueueNextTrack(
          {
            id: "netease:16139392",
            source: "netease",
            title: "Near Light",
            artist: "Ólafur Arnalds",
          },
          { actor: "resident", note: "接力插播" },
        );
        const queuedNearLight = afterRelay.queue.find((t) => t.id === "netease:16139392");
        expect(queuedNearLight).toBeDefined();
        expect(queuedNearLight?.streamUrl).toBeUndefined();
        expect(queuedNearLight?.addedBy).toBe("resident");
        expect(queuedNearLight?.addedNote).toBe("接力插播");

        // 空播放器直接起播：必须调用 resolveTrack 拿到新直链，绝不复用旧直链
        await runtime.music.updateState(
          { soundTrackMode: "silent", isPlaying: false, currentTrack: null, queue: [] },
          { emitter: "client" },
        );
        const afterDirectStart = await runtime.music.enqueueNextTrack(
          {
            id: "netease:16139392",
            source: "netease",
            title: "Near Light",
            artist: "Ólafur Arnalds",
            streamUrl: "http://localhost/audio/stale_token/16139392.mp3",
          },
          { actor: "resident" },
        );
        expect(afterDirectStart.currentTrack?.id).toBe("netease:16139392");
        expect(afterDirectStart.currentTrack?.streamUrl).toContain("fresh_1");
        expect(afterDirectStart.currentTrack?.streamUrl).not.toContain("stale_token");
      } finally {
        mockNcm.song_url_v1 = origSongUrlV1;
      }
    } finally {
      unsub();
      await runtime.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
