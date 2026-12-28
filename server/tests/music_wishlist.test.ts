import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { registerMusicRoutes } from "../src/api/music_routes.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { loadOrCreateConfig } from "../src/core/config.ts";
import { loadCredentials, saveCredentials } from "../src/core/credentials.ts";
import { openDatabase, runMigrations } from "../src/core/db.ts";
import { MediaStore } from "../src/core/media.ts";
import { registerMusicListenTool } from "../src/extensions/music/listen.ts";
import type { NcmApiClient } from "../src/extensions/music/netease_provider.ts";
import { MusicService, registerMusicTools } from "../src/extensions/music/service.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

describe("许愿盒：唱片角盲抽（similar / wild_playlist）与播客分集已听标记及短评备忘", () => {
  test("端到端验证盲抽、播客分集标记/备忘、HTTP 契约与 music_listen 自动标记", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-music-wishlist-"));
    const clock = new VirtualClock(Date.UTC(2026, 11, 28, 10, 0, 0), "Asia/Shanghai");
    const db = openDatabase(path.join(dataDir, "psyber.db"));
    runMigrations(db, clock.now());
    const cfg = await loadOrCreateConfig(dataDir, clock.now());
    cfg.music = {
      enabled: true,
      neteaseEnabled: true,
      neteaseQuality: "standard",
      localDirs: [],
    };
    const creds = await loadCredentials(dataDir);
    await saveCredentials(dataDir, { ...creds, neteaseCookie: "MUSIC_U=wishlist_test_cookie;" });

    const fakeNcm: NcmApiClient = {
      login_qr_key: async () => ({ body: { code: 200, data: { unikey: "u" } } }),
      login_qr_create: async () => ({ body: { code: 200, data: { qrurl: "https://example.com" } } }),
      login_qr_check: async () => ({ body: { code: 801 } }),
      user_account: async () => ({ body: { code: 200, profile: { userId: 108, nickname: "测试听众" } } }),
      cloudsearch: async () => ({ body: { code: 200, result: { songs: [] } } }),
      song_url_v1: async ({ id }) => ({
        body: {
          code: 200,
          data: [{ id: Number(id), url: `https://m701.music.126.net/${id}.mp3`, time: 210000 }],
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
      playlist_track_all: async ({ id }) => {
        if (String(id) === "90010") {
          return {
            body: {
              code: 200,
              songs: [
                { id: 60001, name: "海风吹过旧码头", ar: [{ name: "落日飞车" }], al: { name: "夜航" }, dt: 220000 },
                { id: 60002, name: "午夜便利店", ar: [{ name: "告五人" }], al: { name: "霓虹" }, dt: 195000 },
              ],
            },
          };
        }
        return { body: { code: 200, songs: [] } };
      },
      playlist_tracks: async () => ({ body: { code: 200 } }),
      like: async () => ({ body: { code: 200 } }),
      likelist: async () => ({ body: { code: 200, ids: [] } }),
      comment_music: async () => ({ body: { code: 200, hotComments: [] } }),
      simi_song: async ({ id }) => {
        if (String(id) === "50001") {
          return {
            body: {
              code: 200,
              songs: [
                // 已红心曲目应被自动过滤
                { id: 50001, name: "种子曲一", artists: [{ name: "艺人甲" }], album: { name: "辑一" }, duration: 200000 },
                // 已听过历史曲目应被自动过滤
                { id: 50002, name: "已听历史曲", artists: [{ name: "艺人乙" }], album: { name: "辑二" }, duration: 210000 },
                // 真正的新鲜相似曲
                { id: 50010, name: "雾中电车", artists: [{ name: "独立乐队A" }], album: { name: "冬日站台" }, duration: 230000 },
                { id: 50011, name: "琥珀色的雨", artists: [{ name: "独立乐队B" }], album: { name: "雨季" }, duration: 245000 },
              ],
            },
          };
        }
        return { body: { code: 200, songs: [] } };
      },
      simi_playlist: async () => ({
        body: {
          code: 200,
          playlists: [
            {
              id: 90010,
              name: "深夜戴耳机独行指南",
              trackCount: 28,
              playCount: 152000,
              creator: { nickname: "野路子乐迷" },
              tags: ["独立", "夜晚"],
            },
          ],
        },
      }),
      top_playlist: async ({ cat }) => ({
        body: {
          code: 200,
          playlists: [
            {
              id: 90010,
              name: `${String(cat ?? "全部")}·冷门精选集`,
              trackCount: 35,
              playCount: 88000,
              creator: { nickname: "唱片挖宝人" },
              tags: [String(cat ?? "爵士")],
            },
          ],
        },
      }),
      dj_program: async () => ({
        body: {
          code: 200,
          count: 3,
          more: false,
          programs: [
            {
              id: 91001,
              name: "E901 深夜出租车司机",
              duration: 1800000,
              createTime: Date.parse("2026-12-20T12:00:00Z"),
              serialNum: 901,
              mainTrackId: 71001,
              radio: { id: 78001, name: "故事FM" },
              dj: { nickname: "爱哲" },
            },
            {
              id: 91002,
              name: "E900 县城书店十年",
              duration: 1500000,
              createTime: Date.parse("2026-12-18T12:00:00Z"),
              serialNum: 900,
              mainTrackId: 71002,
              radio: { id: 78001, name: "故事FM" },
              dj: { nickname: "爱哲" },
            },
            {
              id: 91003,
              name: "E899 凌晨四点的菜市场",
              duration: 1200000,
              createTime: Date.parse("2026-12-15T12:00:00Z"),
              serialNum: 899,
              mainTrackId: 71003,
              radio: { id: 78001, name: "故事FM" },
              dj: { nickname: "爱哲" },
            },
          ],
        },
      }),
      dj_program_detail: async ({ id }) => ({
        body: {
          code: 200,
          program: {
            id: Number(id),
            name: "E899 凌晨四点的菜市场",
            duration: 1200000,
            mainTrackId: 71003,
            radio: { id: 78001, name: "故事FM" },
            dj: { nickname: "爱哲" },
          },
        },
      }),
      voice_lyric: async () => ({
        body: {
          code: 200,
          data: { lyric: "[00:00.00]欢迎收听故事FM\n[00:10.00]今天讲凌晨四点的菜市场" },
        },
      }),
    };

    const cursors = new Map<string, string>();
    const music = new MusicService({
      dataDir,
      clock,
      db,
      cursors: {
        getCursor: (k) => cursors.get(k) ?? null,
        setCursor: (k, v) => {
          cursors.set(k, v);
        },
      },
      getConfig: () => cfg,
      ncmClient: fakeNcm,
    });
    const registry = new ToolRegistry();
    registerMusicTools(registry, music);
    registerMusicListenTool(registry, music, {
      media: new MediaStore(db, dataDir),
      clock,
    });

    const app = new Hono();
    registerMusicRoutes(app, music);

    const toolCtx = {
      sessionId: "s-wish",
      turnId: "t-wish",
      mode: "chat" as const,
      touchedMemoryPaths: new Set<string>(),
      expressionCount: 0,
      expressions: [],
    };

    try {
      // 1) 校验 DB migration v20：music_podcast_progress 已含 note 字段
      const cols = db
        .query("SELECT name FROM pragma_table_info('music_podcast_progress')")
        .all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === "note")).toBe(true);

      // 2) 给 Psyber 准备 1 首红心种子曲（50001）与 1 首已听历史曲（50002）
      const store = music.requireResidentStore();
      store.likeTrack({
        trackId: "netease:50001",
        title: "种子曲一",
        artist: "艺人甲",
        durationSec: 200,
      });
      store.recordHistory({
        trackId: "netease:50002",
        title: "已听历史曲",
        artist: "艺人乙",
        durationSec: 210,
      });

      // 3) music_playlist(action="similar")：默认抽自己红心，过滤已红心与已听过，新鲜曲目自动入 knownTracks
      const simiRes = await registry.invoke(
        "music_playlist",
        { action: "similar", limit: 5 },
        toolCtx,
      );
      expect(simiRes.ok).toBe(true);
      expect(simiRes.output).toContain("雾中电车");
      expect(simiRes.output).toContain("琥珀色的雨");
      expect(simiRes.output).not.toContain("已听历史曲");
      expect(music.isKnownTrack("netease:50010")).toBe(true);
      expect(music.isKnownTrack("netease:50011")).toBe(true);

      // 4) music_playlist(action="wild_playlist")：按红心抽相似野生歌单 + 按标签抽热门野生歌单并直接拆包
      const wildSeedRes = await registry.invoke(
        "music_playlist",
        { action: "wild_playlist", limit: 3 },
        toolCtx,
      );
      expect(wildSeedRes.ok).toBe(true);
      expect(wildSeedRes.output).toContain("深夜戴耳机独行指南");
      expect(wildSeedRes.output).toContain("netease:90010");

      const wildTagUnpackRes = await registry.invoke(
        "music_playlist",
        { action: "wild_playlist", tag: "爵士", unpack: true, limit: 3 },
        toolCtx,
      );
      expect(wildTagUnpackRes.ok).toBe(true);
      expect(wildTagUnpackRes.output).toContain("爵士·冷门精选集");
      expect(wildTagUnpackRes.output).toContain("海风吹过旧码头");
      expect(music.isKnownTrack("netease:60001")).toBe(true);

      // 5) 播客分集已听标记 + 短评备忘 + 历史记录兜底
      // 模拟一期老记录仅存在于 resident_music_history（无 progress 行）
      store.recordHistory({
        trackId: "netease_dj:91002",
        resourceType: "program",
        title: "E900 县城书店十年",
        artist: "爱哲",
        durationSec: 1500,
        note: "老板聊实体书店挺动人",
      });

      const markRes = await registry.invoke(
        "music_resident_library",
        {
          action: "mark_podcast_episode",
          program_id: "netease_dj:91001",
          radio_id: "netease_dj_radio:78001",
          completed: true,
          note: "和她聊过这期，夜班司机那段超催泪",
        },
        toolCtx,
      );
      expect(markRes.ok).toBe(true);
      expect(markRes.output).toContain("已听完");
      expect(markRes.output).toContain("夜班司机那段超催泪");

      // music_playlist(action="view", radio_id=...) 展示 [已听完] + 备忘 + 老历史兜底
      const viewPodRes = await registry.invoke(
        "music_playlist",
        { action: "view", radio_id: "netease_dj_radio:78001" },
        toolCtx,
      );
      expect(viewPodRes.ok).toBe(true);
      expect(viewPodRes.output).toContain("E901 深夜出租车司机");
      expect(viewPodRes.output).toContain("[已听完]");
      expect(viewPodRes.output).toContain("备忘：和她聊过这期，夜班司机那段超催泪");
      expect(viewPodRes.output).toContain("老板聊实体书店挺动人");

      // HTTP 接口：POST /api/v1/music/podcasts/progress 保存用户端标记与备忘，GET /:rid/programs 返回双人进度
      const userProgPost = await app.request("/api/v1/music/podcasts/progress", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          actor: "user",
          programId: "netease_dj:91001",
          radioId: "netease_dj_radio:78001",
          completed: true,
          note: "通勤路上听完了",
        }),
      });
      expect(userProgPost.status).toBe(200);
      const userProgJson = (await userProgPost.json()) as {
        ok: boolean;
        progress: { completed: boolean; note?: string };
      };
      expect(userProgJson.ok).toBe(true);
      expect(userProgJson.progress.completed).toBe(true);
      expect(userProgJson.progress.note).toBe("通勤路上听完了");

      const progsHttpRes = await app.request("/api/v1/music/podcasts/netease_dj_radio:78001/programs");
      expect(progsHttpRes.status).toBe(200);
      const progsJson = (await progsHttpRes.json()) as {
        programs: Array<{
          id: string;
          userProgress?: { completed: boolean; note?: string };
          residentProgress?: { completed: boolean; note?: string };
        }>;
      };
      const ep901 = progsJson.programs.find((p) => p.id === "netease_dj:91001");
      expect(ep901?.userProgress?.completed).toBe(true);
      expect(ep901?.userProgress?.note).toBe("通勤路上听完了");
      expect(ep901?.residentProgress?.completed).toBe(true);
      expect(ep901?.residentProgress?.note).toBe("和她聊过这期，夜班司机那段超催泪");

      const ep900 = progsJson.programs.find((p) => p.id === "netease_dj:91002");
      expect(ep900?.residentProgress?.completed).toBe(true);
      expect(ep900?.residentProgress?.note).toBe("老板聊实体书店挺动人");

      // 清空备忘与重置未听
      const clearNoteRes = await registry.invoke(
        "music_resident_library",
        {
          action: "mark_podcast_episode",
          program_id: "netease_dj:91001",
          completed: false,
          note: "",
        },
        toolCtx,
      );
      expect(clearNoteRes.ok).toBe(true);
      const afterClear = store.getPodcastProgress("resident", "netease_dj:91001");
      expect(afterClear?.completed).toBe(false);
      expect(afterClear?.note).toBeUndefined();

      // 6) music_listen(transcript 模式) 读完单页文字稿自动将 E899 标记 completed: true
      const listenRes = await registry.invoke(
        "music_listen",
        { id: "netease_dj:91003" },
        toolCtx,
      );
      expect(listenRes.ok).toBe(true);
      expect(listenRes.output).toContain("凌晨四点的菜市场");
      const ep899Prog = store.getPodcastProgress("resident", "netease_dj:91003");
      expect(ep899Prog?.completed).toBe(true);
    } finally {
      db.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Review P1–P3 回归：空文稿/跳页防误标、completed=false 归零断点、ID 校验、保留半听备忘、301 错误透传、空歌单跳过与全量/用户去重", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-music-wishlist-reg-"));
    const clock = new VirtualClock(Date.UTC(2026, 11, 28, 12, 0, 0), "Asia/Shanghai");
    const db = openDatabase(path.join(dataDir, "psyber.db"));
    runMigrations(db, clock.now());
    const cfg = await loadOrCreateConfig(dataDir, clock.now());
    cfg.music = {
      enabled: true,
      neteaseEnabled: true,
      neteaseQuality: "standard",
      localDirs: [],
    };
    const creds = await loadCredentials(dataDir);
    await saveCredentials(dataDir, { ...creds, neteaseCookie: "MUSIC_U=reg_cookie;" });

    let simiReturnCode = 200;
    const longTranscriptLine = "这是一段用于测试多页播客顺序阅读判断的长文字稿内容。".repeat(4);
    const twoPageLyric = Array.from({ length: 60 }, (_, i) => {
      const sec = i * 10;
      const mm = String(Math.floor(sec / 60)).padStart(2, "0");
      const ss = String(sec % 60).padStart(2, "0");
      return `[${mm}:${ss}.00]第${i + 1}段：${longTranscriptLine}`;
    }).join("\n");

    const fakeNcm: NcmApiClient = {
      login_qr_key: async () => ({ body: { code: 200, data: { unikey: "u" } } }),
      login_qr_create: async () => ({ body: { code: 200, data: { qrurl: "https://example.com" } } }),
      login_qr_check: async () => ({ body: { code: 801 } }),
      user_account: async () => ({ body: { code: 200, profile: { userId: 208, nickname: "用户" } } }),
      cloudsearch: async () => ({ body: { code: 200, result: { songs: [] } } }),
      song_url_v1: async () => ({ body: { code: 200, data: [] } }),
      song_url: async () => ({ body: { code: 200, data: [] } }),
      lyric_new: async () => ({ body: { code: 200 } }),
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
          playlist: [
            { id: 10001, name: "我喜欢的音乐", trackCount: 2, creator: { userId: 208 } },
          ],
        },
      }),
      playlist_detail: async () => ({ body: { code: 200 } }),
      playlist_track_all: async ({ id }) => {
        if (String(id) === "10001") {
          return {
            body: {
              code: 200,
              songs: [
                { id: 80001, name: "用户红心A", ar: [{ name: "歌手A" }], dt: 200000 },
                { id: 80002, name: "用户红心B", ar: [{ name: "歌手B" }], dt: 200000 },
              ],
            },
          };
        }
        if (String(id) === "91010") {
          return {
            body: {
              code: 200,
              songs: [
                { id: 81001, name: "有效野生曲", ar: [{ name: "独立乐队" }], dt: 210000 },
              ],
            },
          };
        }
        return { body: { code: 200, songs: [] } };
      },
      playlist_tracks: async () => ({ body: { code: 200 } }),
      like: async () => ({ body: { code: 200 } }),
      likelist: async () => ({ body: { code: 200, ids: [] } }),
      comment_music: async () => ({ body: { code: 200, hotComments: [] } }),
      simi_song: async () => {
        if (simiReturnCode !== 200) {
          return { body: { code: simiReturnCode } };
        }
        return {
          body: {
            code: 200,
            songs: [
              // 用户自己的另一首红心曲（未抽作种子时也应排除）
              { id: 80001, name: "用户红心A", artists: [{ name: "歌手A" }], duration: 200000 },
              { id: 80002, name: "用户红心B", artists: [{ name: "歌手B" }], duration: 200000 },
              // 超过 200 条之前的老红心曲应被 listAllHeardTrackIds 排除
              { id: 70000, name: "老红心0", artists: [{ name: "老歌手" }], duration: 200000 },
              // 真正新鲜曲
              { id: 80099, name: "全新发现曲", artists: [{ name: "新乐队" }], duration: 200000 },
            ],
          },
        };
      },
      simi_playlist: async () => {
        if (simiReturnCode !== 200) {
          return { body: { code: simiReturnCode } };
        }
        return { body: { code: 200, playlists: [] } };
      },
      top_playlist: async () => {
        if (simiReturnCode !== 200) {
          return { body: { code: simiReturnCode } };
        }
        return {
          body: {
            code: 200,
            playlists: [
              { id: 91009, name: "空壳歌单", trackCount: 0, creator: { nickname: "路人" } },
              { id: 91010, name: "非空精选单", trackCount: 12, creator: { nickname: "乐迷" } },
            ],
          },
        };
      },
      dj_program_detail: async ({ id }) => ({
        body: {
          code: 200,
          program: {
            id: Number(id),
            name: `测试播客 ${id}`,
            duration: 1800000,
            mainTrackId: Number(id) + 1000,
            radio: { id: 78002, name: "测试频道" },
            dj: { nickname: "主播" },
          },
        },
      }),
      voice_lyric: async ({ id }) => {
        if (String(id) === "92001") {
          return { body: { code: 200, data: { lyric: "" } } };
        }
        return { body: { code: 200, data: { lyric: twoPageLyric } } };
      },
    };

    const cursors = new Map<string, string>();
    const music = new MusicService({
      dataDir,
      clock,
      db,
      cursors: {
        getCursor: (k) => cursors.get(k) ?? null,
        setCursor: (k, v) => {
          cursors.set(k, v);
        },
      },
      getConfig: () => cfg,
      ncmClient: fakeNcm,
    });
    const registry = new ToolRegistry();
    registerMusicTools(registry, music);
    registerMusicListenTool(registry, music, {
      media: new MediaStore(db, dataDir),
      clock,
    });
    const toolCtx = {
      sessionId: "s-wish-reg",
      turnId: "t-wish-reg",
      mode: "chat" as const,
      touchedMemoryPaths: new Set<string>(),
      expressionCount: 0,
      expressions: [],
    };

    try {
      const store = music.requireResidentStore();

      // 1) 空文字稿（92001）：matchedCount=0，不误标 completed: true
      store.saveTranscript({
        programId: "netease_dj:92001",
        source: "netease_dj",
        engine: "voice_lyric",
        segments: [],
      });
      const emptyListen = await registry.invoke(
        "music_listen",
        { id: "netease_dj:92001" },
        toolCtx,
      );
      expect(emptyListen.ok).toBe(true);
      expect(store.getPodcastProgress("resident", "netease_dj:92001")?.completed).toBe(false);

      // 2) 多页文字稿（92002）：直接跳读 page=2 不误标已听完；先读 page=1 再读 page=2 才标已听完
      const jumpRes = await registry.invoke(
        "music_listen",
        { id: "netease_dj:92002", page: 2 },
        toolCtx,
      );
      expect(jumpRes.ok).toBe(true);
      expect(store.getPodcastProgress("resident", "netease_dj:92002")?.completed).toBe(false);

      store.upsertPodcastProgress({
        actor: "resident",
        programId: "netease_dj:92003",
        radioId: "netease_dj_radio:78002",
        positionSec: 0,
        durationSec: 1800,
        completed: false,
      });
      const p1 = await registry.invoke("music_listen", { id: "netease_dj:92003", page: 1 }, toolCtx);
      expect(p1.ok).toBe(true);
      expect(store.getPodcastProgress("resident", "netease_dj:92003")?.completed).toBe(false);
      const p2 = await registry.invoke("music_listen", { id: "netease_dj:92003", page: 2 }, toolCtx);
      expect(p2.ok).toBe(true);
      expect(store.getPodcastProgress("resident", "netease_dj:92003")?.completed).toBe(true);

      // 3) completed: false 重置：非结尾断点保留原位；位于结尾区间（nearEnd）的旧断点自动归零，防下次无 completed 保存翻回已听完
      const resetMid = store.upsertPodcastProgress({
        actor: "resident",
        programId: "netease_dj:92003",
        completed: false,
      });
      expect(resetMid.completed).toBe(false);
      expect(resetMid.positionSec).toBeGreaterThan(0);

      store.upsertPodcastProgress({
        actor: "resident",
        programId: "netease_dj:92005",
        radioId: "netease_dj_radio:78002",
        positionSec: 1800,
        durationSec: 1800,
        completed: true,
      });
      const resetProg = store.upsertPodcastProgress({
        actor: "resident",
        programId: "netease_dj:92005",
        completed: false,
      });
      expect(resetProg.completed).toBe(false);
      expect(resetProg.positionSec).toBe(0);
      const touchNoteOnly = store.upsertPodcastProgress({
        actor: "resident",
        programId: "netease_dj:92005",
        note: "打算重听一遍",
      });
      expect(touchNoteOnly.completed).toBe(false);
      expect(touchNoteOnly.note).toBe("打算重听一遍");

      // 4) mark_podcast_episode 拒绝普通歌曲 ID（即便已在 knownTracks）
      music.rememberTracks([
        { id: "netease:50001", source: "netease", title: "普通歌", artist: "歌手", durationSec: 200 },
      ]);
      const rejectSongRes = await registry.invoke(
        "music_resident_library",
        { action: "mark_podcast_episode", program_id: "netease:50001", completed: true },
        toolCtx,
      );
      expect(rejectSongRes.ok).toBe(false);

      // 5) 对已有半听进度的播客只传 note（省略 completed）：保留原状态与断点；纯空格清空给提示
      store.upsertPodcastProgress({
        actor: "resident",
        programId: "netease_dj:92004",
        radioId: "netease_dj_radio:78002",
        positionSec: 360,
        durationSec: 1800,
        completed: false,
      });
      const noteOnlyRes = await registry.invoke(
        "music_resident_library",
        { action: "mark_podcast_episode", program_id: "netease_dj:92004", note: "前六分钟就挺抓人" },
        toolCtx,
      );
      expect(noteOnlyRes.ok).toBe(true);
      expect(noteOnlyRes.output).toContain("听到 06:00");
      const afterNoteOnly = store.getPodcastProgress("resident", "netease_dj:92004");
      expect(afterNoteOnly?.completed).toBe(false);
      expect(afterNoteOnly?.positionSec).toBe(360);
      expect(afterNoteOnly?.note).toBe("前六分钟就挺抓人");

      const spaceClearRes = await registry.invoke(
        "music_resident_library",
        { action: "mark_podcast_episode", program_id: "netease_dj:92004", note: "   " },
        toolCtx,
      );
      expect(spaceClearRes.ok).toBe(true);
      expect(spaceClearRes.output).toContain("已清空备忘");
      expect(store.getPodcastProgress("resident", "netease_dj:92004")?.note).toBeUndefined();

      // 6) >200 条红心全量去重 + owner="user" 排除用户未抽作种子的其他红心曲
      for (let i = 0; i < 205; i++) {
        store.likeTrack({
          trackId: `netease:${70000 + i}`,
          title: `老红心${i}`,
          artist: "老歌手",
        });
      }
      const userSimi = await music.discoverSimilarTracks({ owner: "user", limit: 10 });
      expect(userSimi.tracks.map((t) => t.track.id)).toEqual(["netease:80099"]);

      // 7) unpack: true 跳过 trackCount=0 的空壳歌单，自动拆开非空歌单
      const wild = await music.discoverWildPlaylists({ tag: "独立", limit: 4, unpack: true });
      expect(wild.unpacked?.playlist.id).toBe("netease:91010");
      expect(wild.unpacked?.tracks.map((t) => t.id)).toEqual(["netease:81001"]);

      // 8) 上游返回 301 时抛出 NETEASE_LOGIN_REQUIRED 而非静默返回 []
      simiReturnCode = 301;
      await expect(
        music.discoverSimilarTracks({ seedTrackId: "netease:80001", limit: 5 }),
      ).rejects.toThrow("请先扫码登录网易云账号");
      await expect(
        music.discoverWildPlaylists({ seedTrackId: "netease:80001", limit: 5 }),
      ).rejects.toThrow("请先扫码登录网易云账号");
      await expect(
        music.discoverWildPlaylists({ tag: "爵士", limit: 5 }),
      ).rejects.toThrow("请先扫码登录网易云账号");
    } finally {
      db.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
