import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hashBearerToken } from "../src/api/pairing.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import type { NcmApiClient } from "../src/extensions/music/netease_provider.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const FAKE_PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);

function makeFakeFetch(): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("music.126.net/cover")) {
      return new Response(FAKE_PNG, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

function makeFakeNcmClient(): NcmApiClient {
  const songsById: Record<string, {
    id: number;
    name: string;
    ar: Array<{ id: number; name: string }>;
    al: { id: number; name: string; picUrl: string; publishTime: number };
    dt: number;
    publishTime: number;
  }> = {
    "186016": {
      id: 186016,
      name: "晴天",
      ar: [{ id: 6452, name: "周杰伦" }],
      al: {
        id: 18905,
        name: "叶惠美",
        picUrl: "https://p1.music.126.net/cover/qingtian.png",
        publishTime: Date.UTC(2003, 6, 31),
      },
      dt: 269000,
      publishTime: Date.UTC(2003, 6, 31),
    },
    "25706282": {
      id: 25706282,
      name: "夜空中最亮的星",
      ar: [{ id: 12977, name: "逃跑计划" }],
      al: {
        id: 2285012,
        name: "世界",
        picUrl: "https://p1.music.126.net/cover/star.png",
        publishTime: Date.UTC(2011, 11, 31),
      },
      dt: 252000,
      publishTime: Date.UTC(2011, 11, 31),
    },
    "999001": {
      id: 999001,
      name: "雨夜短曲",
      ar: [{ id: 1001, name: "某乐队" }],
      al: {
        id: 99910,
        name: "午夜电台",
        picUrl: "https://p1.music.126.net/cover/short.png",
        publishTime: Date.UTC(2024, 3, 1),
      },
      dt: 24000, // 24 秒短曲：50% = 12 秒即有效收听
      publishTime: Date.UTC(2024, 3, 1),
    },
  };

  return {
    login_qr_key: async () => ({ body: { code: 200, data: { unikey: "k" } } }),
    login_qr_create: async () => ({ body: { code: 200, data: { qrurl: "https://example.com", qrimg: "" } } }),
    login_qr_check: async () => ({ body: { code: 801, message: "waiting" } }),
    user_account: async () => ({ body: { code: 200, profile: { userId: 7788, nickname: "听歌人" } } }),
    cloudsearch: async (q) => {
      const type = Number(q.type ?? 1);
      if (type === 10) {
        return {
          body: {
            code: 200,
            result: {
              albums: [
                {
                  id: 18905,
                  name: "叶惠美",
                  artist: { id: 6452, name: "周杰伦" },
                  picUrl: "https://p1.music.126.net/cover/yehuimei.png",
                  publishTime: Date.UTC(2003, 6, 31),
                  size: 11,
                  description: "周杰伦第四张录音室专辑",
                },
              ],
            },
          },
        };
      }
      if (type === 1000) {
        return {
          body: {
            code: 200,
            result: {
              playlists: [
                {
                  id: 88001,
                  name: "雨天书房白噪",
                  trackCount: 2,
                  coverImgUrl: "https://p1.music.126.net/cover/rain_pl.png",
                  description: "下雨天适合一起发呆的歌",
                  tags: ["轻音乐", "夜晚"],
                  creator: { userId: 1, nickname: "云村选曲" },
                },
              ],
            },
          },
        };
      }
      const kw = String(q.keywords ?? "");
      const matched = Object.values(songsById).filter(
        (s) => s.name.includes(kw) || s.ar[0]!.name.includes(kw),
      );
      return {
        body: {
          code: 200,
          result: { songs: matched.length > 0 ? matched : [songsById["186016"]!] },
        },
      };
    },
    song_detail: async (q) => {
      const id = String(q.ids ?? "");
      const found = songsById[id];
      return { body: { code: 200, songs: found ? [found] : [] } };
    },
    album: async (q) => {
      if (String(q.id) !== "18905") return { body: { code: 404 } };
      return {
        body: {
          code: 200,
          album: {
            id: 18905,
            name: "叶惠美",
            artist: { id: 6452, name: "周杰伦" },
            picUrl: "https://p1.music.126.net/cover/yehuimei.png",
            publishTime: Date.UTC(2003, 6, 31),
            size: 2,
            description: "经典华语专辑",
            subType: "录音室版",
          },
          songs: [songsById["186016"]!, songsById["25706282"]!],
        },
      };
    },
    song_url_v1: async (q) => ({
      body: {
        code: 200,
        data: [{ id: Number(q.id), url: `https://m8.music.126.net/stream/${q.id}.mp3`, level: "exhigh" }],
      },
    }),
    song_url: async (q) => ({
      body: {
        code: 200,
        data: [{ id: Number(q.id), url: `https://m8.music.126.net/stream/${q.id}.mp3` }],
      },
    }),
    lyric_new: async () => ({
      body: {
        code: 200,
        lrc: {
          lyric: "[00:28.50]故事的小黄花\n[00:32.00]从出生那年就飘着\n",
        },
      },
    }),
    top_song: async () => ({ body: { code: 200, data: [songsById["186016"]!] } }),
    recommend_songs: async () => ({ body: { code: 200, data: { dailySongs: [songsById["186016"]!] } } }),
    recommend_resource: async () => ({ body: { code: 200, recommend: [] } }),
    personalized: async () => ({
      body: {
        code: 200,
        result: [
          {
            id: 88001,
            name: "雨天书房白噪",
            trackCount: 2,
            picUrl: "https://p1.music.126.net/cover/rain_pl.png",
          },
        ],
      },
    }),
    personal_fm: async () => ({ body: { code: 200, data: [] } }),
    fm_trash: async () => ({ body: { code: 200 } }),
    playmode_intelligence_list: async () => ({ body: { code: 200, data: [] } }),
    user_playlist: async () => ({
      body: {
        code: 200,
        playlist: [
          {
            id: 88001,
            name: "雨天书房白噪",
            trackCount: 2,
            coverImgUrl: "https://p1.music.126.net/cover/rain_pl.png",
            creator: { userId: 7788, nickname: "听歌人" },
          },
        ],
      },
    }),
    playlist_detail: async (q) => {
      if (String(q.id) !== "88001") return { body: { code: 404 } };
      return {
        body: {
          code: 200,
          playlist: {
            id: 88001,
            name: "雨天书房白噪",
            trackCount: 2,
            coverImgUrl: "https://p1.music.126.net/cover/rain_pl.png",
            description: "下雨天适合一起发呆的歌",
            tags: ["轻音乐", "夜晚"],
            creator: { userId: 7788, nickname: "听歌人" },
            tracks: [songsById["186016"]!, songsById["25706282"]!],
          },
        },
      };
    },
    playlist_tracks: async () => ({ body: { code: 200 } }),
    like: async () => ({ body: { code: 200 } }),
    likelist: async () => ({ body: { code: 200, ids: [186016] } }),
    comment_music: async () => ({ body: { code: 200, hotComments: [] } }),
  };
}

async function setupRuntime() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-hub-music-"));
  const clock = new VirtualClock(Date.parse("2026-12-14T10:00:00.000Z"), "Asia/Shanghai");
  const token = "hub-music-test-token";
  const rt = await bootPsyberRuntime({
    dataDir: dir,
    clock,
    chatModel: new MockChatModel(),
    fetchImpl: makeFakeFetch(),
    ncmClient: makeFakeNcmClient(),
    cinemaAllowAutoSpawn: false,
    writeLocalPairFile: false,
  });
  rt.config.auth.devices.push({
    deviceId: "dev-hub-music",
    deviceName: "TestDevice",
    platform: "macos",
    tokenHash: hashBearerToken(token),
    createdAt: clock.now(),
    lastSeenAt: clock.now(),
  });
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  // 启用网易云音源
  await rt.app.request("/api/v1/settings", {
    method: "PATCH",
    headers: authHeaders,
    body: JSON.stringify({ music: { enabled: true, neteaseEnabled: true } }),
  });
  return { dir, clock, rt, authHeaders };
}

describe("架子 Phase 1b：音乐架子（网易云全形态、双人主题歌单、听歌自动归档与常听晋升、书房留坑）", () => {
  test("网易云单曲/专辑/歌单搜索建档、封面落盘、去重、歌词读取与书房 book 留坑校验", async () => {
    const { dir, rt, authHeaders } = await setupRuntime();
    try {
      // 1. 搜索单曲 / 专辑 / 歌单
      const trackSearch = (await (
        await rt.app.request("/api/v1/hub/music/search?q=晴天&type=track", { headers: authHeaders })
      ).json()) as { candidates: Array<{ musicType: string; neteaseId: string; title: string }> };
      expect(trackSearch.candidates.length).toBe(1);
      expect(trackSearch.candidates[0]!.neteaseId).toBe("186016");

      const albumSearch = (await (
        await rt.app.request("/api/v1/hub/music/search?q=叶惠美&type=album", { headers: authHeaders })
      ).json()) as { candidates: Array<{ musicType: string; neteaseId: string; year?: number }> };
      expect(albumSearch.candidates[0]!.musicType).toBe("album");
      expect(albumSearch.candidates[0]!.year).toBe(2003);

      // 2. 新建单曲并同步补全封面、年份与去重
      const createSongRes = await rt.app.request("/api/v1/hub/items", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          kind: "music",
          musicType: "track",
          neteaseId: "186016",
          title: "晴天",
          status: "want",
        }),
      });
      expect(createSongRes.status).toBe(201);
      const createdSong = (await createSongRes.json()) as {
        item: { id: string; year: number; coverMediaHash: string | null; externalRef: string; enrichStatus: string };
      };
      expect(createdSong.item.year).toBe(2003);
      expect(createdSong.item.coverMediaHash).toBeTruthy();
      expect(createdSong.item.externalRef).toBe("netease:song/186016");
      expect(createdSong.item.enrichStatus).toBe("done");

      // 重复添加同一网易云单曲应去重返回同 ID
      const dupRes = await rt.app.request("/api/v1/hub/items", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          kind: "music",
          musicType: "track",
          neteaseId: "186016",
          title: "晴天",
        }),
      });
      const dupSong = (await dupRes.json()) as { item: { id: string } };
      expect(dupSong.item.id).toBe(createdSong.item.id);

      // 读取单曲歌词
      const lyricsRes = await rt.app.request(`/api/v1/hub/items/${createdSong.item.id}/lyrics`, {
        headers: authHeaders,
      });
      expect(lyricsRes.status).toBe(200);
      const lyrics = (await lyricsRes.json()) as { lines: Array<{ text: string }> };
      expect(lyrics.lines.map((l) => l.text)).toEqual(["故事的小黄花", "从出生那年就飘着"]);

      // 3. 新建专辑与导入网易云歌单（带曲目表）
      const createAlbumRes = await rt.app.request("/api/v1/hub/items", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          kind: "music",
          musicType: "album",
          neteaseId: "18905",
          title: "叶惠美",
          status: "done",
        }),
      });
      const createdAlbum = (await createAlbumRes.json()) as {
        item: { id: string; meta: { tracks?: Array<{ neteaseId: string }> }; overview: string | null };
      };
      expect(createdAlbum.item.meta.tracks?.length).toBe(2);
      expect(createdAlbum.item.overview).toContain("经典华语专辑");

      const plListRes = await rt.app.request("/api/v1/hub/music/netease-playlists", {
        headers: authHeaders,
      });
      const plList = (await plListRes.json()) as { playlists: Array<{ id: string }> };
      expect(plList.playlists.length).toBeGreaterThan(0);

      const importPlRes = await rt.app.request("/api/v1/hub/items", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          kind: "music",
          musicType: "playlist",
          neteaseId: "88001",
          title: "雨天书房白噪",
        }),
      });
      const importedPl = (await importPlRes.json()) as {
        item: { id: string; meta: { isCustomPlaylist?: boolean; tracks?: unknown[] } };
      };
      expect(importedPl.item.meta.isCustomPlaylist).toBe(false);
      expect(importedPl.item.meta.tracks?.length).toBe(2);

      // 4. 书房 book 品类已于 Phase 2 正式开放
      const bookCreateRes = await rt.app.request("/api/v1/hub/items", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ kind: "book", title: "三体", creator: "刘慈欣" }),
      });
      expect(bookCreateRes.status).toBe(201);
      const bookListRes = await rt.app.request("/api/v1/hub/items?kind=book", {
        headers: authHeaders,
      });
      expect(bookListRes.status).toBe(200);
      const bookListData = (await bookListRes.json()) as { items: Array<{ item: { title: string } }> };
      expect(bookListData.items.some((x) => x.item.title === "三体")).toBe(true);
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("双人主题歌单增删曲目、自动落盘首曲封面、一键送唱片角播放与 Tier 3 工具全链路", async () => {
    const { dir, rt, authHeaders } = await setupRuntime();
    try {
      // 1. User 新建双人主题歌单
      const plRes = await rt.app.request("/api/v1/hub/items", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          kind: "music",
          musicType: "playlist",
          isCustomPlaylist: true,
          title: "深夜开车一起听",
          overview: "适合高架桥兜风",
          status: "doing",
        }),
      });
      expect(plRes.status).toBe(201);
      const pl = (await plRes.json()) as { item: { id: string } };

      // 2. User 添第一首歌（自动补封面）
      const addRes = await rt.app.request(`/api/v1/hub/items/${pl.item.id}/tracks`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ neteaseId: "186016" }),
      });
      expect(addRes.status).toBe(201);
      await rt.hub.flushBackgroundTasks();
      const afterFirst = rt.hub.getItemById(pl.item.id)!;
      expect(afterFirst.meta.tracks?.length).toBe(1);
      expect(afterFirst.meta.tracks?.[0]?.addedBy).toBe("user");
      expect(afterFirst.coverMediaHash).toBeTruthy();

      // 3. Psyber 通过 Tier 3 工具 hub.upsert 往同一个双人歌单添第二首歌
      const toolCtx = {
        turnId: "t1",
        sessionId: "s1",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };
      const toolAdd = await rt.registry.get("hub.upsert")!.execute(
        { kind: "music", music_action: "add_playlist_track", playlist_item_id: pl.item.id, netease_id: "25706282" },
        toolCtx,
      );
      expect(toolAdd.ok).toBe(true);
      expect(toolAdd.output).toContain("共 2 首");

      // 4. 一键指定第二首送唱片角播放
      const playRes = await rt.app.request(`/api/v1/hub/items/${pl.item.id}/play`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ trackId: "25706282" }),
      });
      expect(playRes.status).toBe(200);
      const playData = (await playRes.json()) as {
        state: { isPlaying: boolean; currentTrack: { id: string } | null; queue: unknown[] };
      };
      expect(playData.state.isPlaying).toBe(true);
      expect(playData.state.currentTrack?.id).toBe("netease:25706282");
      expect(playData.state.queue.length).toBe(2);

      // 5. 移除曲目
      const delRes = await rt.app.request(`/api/v1/hub/items/${pl.item.id}/tracks/186016`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(delRes.status).toBe(200);
      expect(rt.hub.getItemById(pl.item.id)!.meta.tracks?.length).toBe(1);

      // 6. Tier 3 hub.list / hub.get / hub.add_note（音乐默认不防剧透）
      const noteTool = await rt.registry.get("hub.add_note")!.execute(
        { item_id: pl.item.id, body: "夜里开车听这一张很稳", quote_text: "每当我找不到存在的意义" },
        toolCtx,
      );
      expect(noteTool.ok).toBe(true);
      const detail = rt.hub.getItemDetail(pl.item.id, "user");
      expect(detail.notes.length).toBe(1);
      expect(detail.notes[0]!.spoilerGuard).toBe(false);
      expect(detail.notes[0]!.locked).toBe(false);

      const listTool = await rt.registry.get("hub.list")!.execute({ kind: "music" }, toolCtx);
      expect(listTool.ok).toBe(true);
      expect(listTool.output).toContain("深夜开车一起听");
      expect(listTool.output).toContain("常听");
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("唱片胶囊听歌自动归档「听过」、防切歌噪音、满次自动晋升「常听」、尊重手动搁置与 Psyber 点歌双人记次", async () => {
    const { dir, clock, rt, authHeaders } = await setupRuntime();
    try {
      // 把自动归档阈值设为 30s、常听阈值设为 2 次便于精确验证
      await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          hub: { music: { autoArchiveEnabled: true, autoArchiveMinSec: 30, frequentThreshold: 2 } },
        }),
      });

      const track = {
        id: "netease:186016",
        source: "netease",
        title: "晴天",
        artist: "周杰伦",
        album: "叶惠美",
        durationSec: 269,
        coverUrl: "https://p1.music.126.net/cover/qingtian.png",
      };

      // 1. 切歌噪音测试：只播 10 秒就切走，绝不入架
      await rt.music.updateState(
        { soundTrackMode: "music", isPlaying: true, currentTrack: track, positionSec: 0, durationSec: 269 },
        { emitter: "client" },
      );
      clock.advance(10_000);
      await rt.music.updateState({ positionSec: 10 }, { emitter: "client" });
      await rt.music.updateState({ soundTrackMode: "silent", isPlaying: false }, { emitter: "client" });
      expect(rt.hub.listItems({ kind: "music" }).length).toBe(0);

      // 2. 拖动进度条防作弊：墙钟只过了 2 秒但 positionSec 跳到 120 秒，不误触达标
      await rt.music.updateState(
        { soundTrackMode: "music", isPlaying: true, currentTrack: track, positionSec: 0, durationSec: 269 },
        { emitter: "client" },
      );
      clock.advance(2_000);
      await rt.music.updateState({ positionSec: 120 }, { emitter: "client" });
      expect(rt.hub.listItems({ kind: "music" }).length).toBe(0);

      // 3. 真实继续听满 30 秒 → 自动建档进架子，User 状态为「听过（done）」且记录「听过 1 次」
      for (let i = 1; i <= 6; i++) {
        clock.advance(5_000);
        await rt.music.updateState({ positionSec: 120 + i * 5 }, { emitter: "client" });
      }
      await rt.hub.flushBackgroundTasks();
      const afterFirst = rt.hub.listItems({ kind: "music" });
      expect(afterFirst.length).toBe(1);
      const itemId = afterFirst[0]!.item.id;
      expect(afterFirst[0]!.participants.user?.status).toBe("done");
      expect(afterFirst[0]!.participants.user?.progressValue).toBe(1);
      expect(afterFirst[0]!.participants.user?.progressLabel).toBe("听过 1 次");
      expect(afterFirst[0]!.item.coverMediaHash).toBeTruthy();

      // 4. 单曲循环回到开头再听满 30 秒 → 累计 2 次，自动晋升「常听（doing）」！
      clock.advance(5_000);
      await rt.music.updateState({ positionSec: 2 }, { emitter: "client" });
      for (let i = 1; i <= 6; i++) {
        clock.advance(5_000);
        await rt.music.updateState({ positionSec: 2 + i * 5 }, { emitter: "client" });
      }
      const afterSecond = rt.hub.getItemSummary(itemId)!;
      expect(afterSecond.participants.user?.status).toBe("doing");
      expect(afterSecond.participants.user?.progressValue).toBe(2);
      expect(afterSecond.participants.user?.progressLabel).toBe("听过 2 次");

      // 5. 用户手动标为「搁置（paused）」后，再播满一轮只加次数、绝不覆写手动状态
      rt.hub.upsertParticipant(itemId, "user", { status: "paused" });
      clock.advance(5_000);
      await rt.music.updateState({ positionSec: 1 }, { emitter: "client" });
      for (let i = 1; i <= 6; i++) {
        clock.advance(5_000);
        await rt.music.updateState({ positionSec: 1 + i * 5 }, { emitter: "client" });
      }
      const afterPaused = rt.hub.getItemSummary(itemId)!;
      expect(afterPaused.participants.user?.status).toBe("paused");
      expect(afterPaused.participants.user?.progressValue).toBe(3);

      // 6. Psyber 主动点一首短曲（24s → 50%=12s 即有效），同时给 user 与 resident 记 together！
      const shortTrack = {
        id: "netease:999001",
        source: "netease",
        title: "雨夜短曲",
        artist: "某乐队",
        durationSec: 24,
      };
      await rt.music.updateState(
        { soundTrackMode: "music", isPlaying: true, currentTrack: shortTrack, positionSec: 0, durationSec: 24 },
        { emitter: "agent" },
      );
      for (let i = 1; i <= 3; i++) {
        clock.advance(5_000);
        await rt.music.updateState({ positionSec: i * 5 }, { emitter: "client" });
      }
      await rt.hub.flushBackgroundTasks();
      const shortItem = rt.hub.findItemByExternalRef("music", "netease:song/999001");
      expect(shortItem).not.toBeNull();
      const shortSummary = rt.hub.getItemSummary(shortItem!.id)!;
      expect(shortSummary.participants.user?.mode).toBe("together");
      expect(shortSummary.participants.resident?.status).toBe("done");
      expect(shortSummary.participants.resident?.progressValue).toBe(1);
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("审查回归：tracks 缺 id 不崩 500、MusicError 透传 403、超短曲循环重开计次", async () => {
    const { dir, clock, rt, authHeaders } = await setupRuntime();
    try {
      // 1. 新建自定义歌单时 tracks 仅传 title + neteaseId（不传 id），同时混入无效曲目，不应 500
      const createPlRes = await rt.app.request("/api/v1/hub/items", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          kind: "music",
          musicType: "playlist",
          isCustomPlaylist: true,
          title: "兼容测试歌单",
          tracks: [
            { title: "晴天", neteaseId: "186016", artist: "周杰伦" },
            { title: "无效曲", neteaseId: "bad-id" },
          ],
        }),
      });
      expect(createPlRes.status).toBe(201);
      const createdPl = (await createPlRes.json()) as {
        item: { id: string; meta: { tracks?: Array<{ id: string; neteaseId: string }> } };
      };
      expect(createdPl.item.meta.tracks?.length).toBe(1);
      expect(createdPl.item.meta.tracks?.[0]?.id).toBe("netease:186016");

      // 建一首单曲用于后续禁用态测试
      const songRes = await rt.app.request("/api/v1/hub/items", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          kind: "music",
          musicType: "track",
          neteaseId: "186016",
          title: "晴天",
        }),
      });
      const songItem = (await songRes.json()) as { item: { id: string } };

      // 2. 唱片角关闭时，play / lyrics 应返回 403 MUSIC_DISABLED，而不是 500
      await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ music: { enabled: false } }),
      });
      const playDisabledRes = await rt.app.request(`/api/v1/hub/items/${songItem.item.id}/play`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
      });
      expect(playDisabledRes.status).toBe(403);
      const playErr = (await playDisabledRes.json()) as { error: { code: string } };
      expect(playErr.error.code).toBe("MUSIC_DISABLED");

      const lyricsDisabledRes = await rt.app.request(`/api/v1/hub/items/${songItem.item.id}/lyrics`, {
        headers: authHeaders,
      });
      expect(lyricsDisabledRes.status).toBe(403);
      const lyricsErr = (await lyricsDisabledRes.json()) as { error: { code: string } };
      expect(lyricsErr.error.code).toBe("NETEASE_DISABLED");

      // 重新打开唱片角，测试 12 秒超短曲单曲循环重开计次
      await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          music: { enabled: true, neteaseEnabled: true },
          hub: { music: { autoArchiveEnabled: true, autoArchiveMinSec: 30, frequentThreshold: 2 } },
        }),
      });
      const tinyTrack = {
        id: "netease:123456",
        source: "netease",
        title: "十二秒间奏",
        artist: "测试人",
        durationSec: 12,
      };
      await rt.music.updateState(
        { soundTrackMode: "music", isPlaying: true, currentTrack: tinyTrack, positionSec: 0, durationSec: 12 },
        { emitter: "client" },
      );
      clock.advance(4_000);
      await rt.music.updateState({ positionSec: 4 }, { emitter: "client" });
      clock.advance(4_000);
      await rt.music.updateState({ positionSec: 8 }, { emitter: "client" }); // 累计 8s >= 6s，第 1 次计次
      clock.advance(2_000);
      await rt.music.updateState({ positionSec: 10 }, { emitter: "client" });
      // 从 10s 单曲循环回片头 1s
      clock.advance(2_000);
      await rt.music.updateState({ positionSec: 1 }, { emitter: "client" });
      clock.advance(4_000);
      await rt.music.updateState({ positionSec: 5 }, { emitter: "client" });
      clock.advance(4_000);
      await rt.music.updateState({ positionSec: 9 }, { emitter: "client" }); // 第 2 次计次，晋升常听
      await rt.hub.flushBackgroundTasks();

      const tinyItem = rt.hub.findItemByExternalRef("music", "netease:song/123456");
      expect(tinyItem).not.toBeNull();
      const tinySummary = rt.hub.getItemSummary(tinyItem!.id)!;
      expect(tinySummary.participants.user?.progressValue).toBe(2);
      expect(tinySummary.participants.user?.status).toBe("doing");
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
