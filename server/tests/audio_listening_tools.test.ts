import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hashBearerToken } from "../src/api/pairing.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { loadOrCreateConfig, saveConfig } from "../src/core/config.ts";
import { openDatabase, runMigrations } from "../src/core/db.ts";
import { MediaStore } from "../src/core/media.ts";
import { CinemaActivityPlugin } from "../src/extensions/cinema.ts";
import { HubService } from "../src/extensions/hub/service.ts";
import { registerMusicListenTool } from "../src/extensions/music/listen.ts";
import type { NcmApiClient } from "../src/extensions/music/netease_provider.ts";
import { MusicService } from "../src/extensions/music/service.ts";
import { registerViewMediaTool } from "../src/extensions/view_media.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import type { AudioDigestClient, AudioDigestRequest } from "../src/llm/audio_digest.ts";
import { EventStore } from "../src/store/events.ts";
import { ToolRegistry, type ToolExecutionContext } from "../src/tools/registry.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

function makeToolCtx(overrides?: Partial<ToolExecutionContext>): ToolExecutionContext {
  return {
    turnId: "turn-audio-1",
    sessionId: "sess-audio-1",
    mode: "chat",
    touchedMemoryPaths: new Set(),
    expressionCount: 0,
    expressions: [],
    ...overrides,
  };
}

function makeFakeNcmClient(opts?: {
  urlLevelsSeen?: string[];
  freeTrialInfo?: { start: number; end: number } | null;
  durationMs?: number;
  lyric?: string;
}): NcmApiClient {
  const durationMs = opts?.durationMs ?? 210_000;
  const lyric =
    opts?.lyric ??
    "[00:01.00]窗外雨声轻轻落下\n[00:08.50]晚风吹过旧唱片机\n[01:15.00]副歌在高潮处炸裂\n[01:28.00]余音慢慢散进夜色";
  return {
    cloudsearch: async () => ({
      body: {
        code: 200,
        result: {
          songs: [
            {
              id: 261588,
              name: "夜雨寄北",
              dt: durationMs,
              ar: [{ name: "测试歌手" }],
              al: { name: "测试专辑", picUrl: "https://example.invalid/cover.jpg" },
            },
          ],
        },
      },
    }),
    song_detail: async () => ({
      body: {
        code: 200,
        songs: [
          {
            id: 261588,
            name: "夜雨寄北",
            dt: durationMs,
            ar: [{ name: "测试歌手" }],
            al: { name: "测试专辑", picUrl: "https://example.invalid/cover.jpg" },
          },
        ],
      },
    }),
    song_url_v1: async (q) => {
      if (opts?.urlLevelsSeen && typeof q.level === "string") {
        opts.urlLevelsSeen.push(q.level);
      }
      return {
        body: {
          code: 200,
          data: [
            {
              id: 261588,
              url: "https://music.example.invalid/261588.mp3",
              level: String(q.level ?? "standard"),
              br: 128000,
              time: durationMs,
              type: "mp3",
              freeTrialInfo: opts?.freeTrialInfo ?? null,
            },
          ],
        },
      };
    },
    song_url: async () => ({ body: { code: 200, data: [] } }),
    lyric_new: async () => ({ body: { code: 200, lrc: { lyric } } }),
    top_song: async () => ({ body: { code: 200, data: [] } }),
    recommend_songs: async () => ({ body: { code: 200, data: { dailySongs: [] } } }),
    recommend_resource: async () => ({ body: { code: 200, recommend: [] } }),
    personalized: async () => ({ body: { code: 200, result: [] } }),
    personal_fm: async () => ({ body: { code: 200, data: [] } }),
    fm_trash: async () => ({ body: { code: 200 } }),
    playmode_intelligence_list: async () => ({ body: { code: 200, data: [] } }),
    user_playlist: async () => ({ body: { code: 200, playlist: [] } }),
    playlist_detail: async () => ({ body: { code: 200, playlist: undefined } }),
    playlist_tracks: async () => ({ body: { code: 200 } }),
    like: async () => ({ body: { code: 200 } }),
    likelist: async () => ({ body: { code: 200, ids: [] } }),
    comment_music: async () => ({ body: { code: 200, hotComments: [], comments: [] } }),
    login_qr_key: async () => ({ body: { data: { unikey: "k" } } }),
    login_qr_create: async () => ({ body: { data: { qrurl: "https://example.invalid/qr" } } }),
    login_qr_check: async () => ({ body: { code: 801 } }),
    user_account: async () => ({ body: { account: null, profile: null } }),
  };
}

// 1x1 valid JPEG bytes
const TINY_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

describe("music_listen 全曲自主聆听、近期片段回溯与架子留痕", () => {
  test("网易云全曲直听：优先拉 standard 128k MP3、落盘 media 留 hash、不打扰唱片角播放态，并自动记架子与晋升常听", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-music-listen-"));
    try {
      const clock = new VirtualClock(Date.UTC(2026, 11, 15, 3, 0, 0));
      const db = openDatabase(path.join(tmpDir, "psyber.db"));
      runMigrations(db, clock.now());
      const events = new EventStore(db, clock);
      const media = new MediaStore(db, tmpDir);
      const config = await loadOrCreateConfig(tmpDir, clock.now());
      config.music = { ...config.music!, neteaseQuality: "lossless" };
      config.hub = {
        ...config.hub!,
        enabled: true,
        music: {
          ...config.hub!.music,
          autoArchiveEnabled: true,
          frequentThreshold: 2,
        },
      };

      const levelsSeen: string[] = [];
      const music = new MusicService({
        dataDir: tmpDir,
        clock,
        cursors: events,
        getConfig: () => config,
        ncmClient: makeFakeNcmClient({ urlLevelsSeen: levelsSeen }),
      });

      const fakeMp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x01, 0x02, 0x03, 0x04]);
      const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("cover.jpg")) {
          return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          });
        }
        return new Response(fakeMp3Bytes, {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        });
      }) as typeof fetch;

      const hub = new HubService({
        db,
        dataDir: tmpDir,
        clock,
        media,
        getConfig: () => config,
        music,
        fetchImpl: fakeFetch,
      });

      const registry = new ToolRegistry();
      registerMusicListenTool(registry, music, {
        media,
        clock,
        supportsAudioInput: () => true,
        onResidentTrackListened: (track) => {
          const summary = hub.recordResidentMusicListen(track);
          return summary ? { id: summary.item.id } : null;
        },
        fetchImpl: fakeFetch,
      });
      registerViewMediaTool(registry, {
        media,
        supportsAudioInput: () => true,
      });

      expect(music.getState().isPlaying).toBe(false);
      expect(music.getState().currentTrack).toBeNull();

      const res1 = await registry.invoke("music_listen", { query: "夜雨寄北" }, makeToolCtx());
      expect(res1.ok).toBe(true);
      expect(levelsSeen[0]).toBe("standard");
      expect(res1.audios?.length).toBe(1);
      expect(res1.audios?.[0]?.mimeType).toBe("audio/mpeg");
      expect(res1.previewAudioUrl).toMatch(/^\/api\/v1\/media\/[a-f0-9]{64}$/);
      expect(res1.previewLabel).toContain("夜雨寄北");
      expect(res1.output).toContain("窗外雨声轻轻落下");
      expect(res1.output).toContain("完整歌曲");
      expect(res1.output).toContain("已在音乐架子记为听过");

      expect(music.getState().isPlaying).toBe(false);
      expect(music.getState().currentTrack).toBeNull();

      const listed = hub.listItems({ kind: "music" });
      expect(listed.length).toBe(1);
      const itemId = listed[0]!.item.id;
      const detail1 = hub.getItemDetail(itemId, "user");
      expect(detail1.participants.resident?.status).toBe("done");
      expect(detail1.participants.resident?.mode).toBe("solo");
      expect(detail1.participants.resident?.progressValue).toBe(1);
      expect(detail1.participants.user).toBeNull();

      const res2 = await registry.invoke("music_listen", { id: "netease:261588" }, makeToolCtx());
      expect(res2.ok).toBe(true);
      const detail2 = hub.getItemDetail(itemId, "user");
      expect(detail2.participants.resident?.status).toBe("doing");
      expect(detail2.participants.resident?.progressValue).toBe(2);

      const hashMatch = res1.output.match(/media:([a-f0-9]{64})/);
      expect(hashMatch).not.toBeNull();
      const replay = await registry.invoke("view_media", { mediaId: `media:${hashMatch![1]}` }, makeToolCtx());
      expect(replay.ok).toBe(true);
      expect(replay.audios?.length).toBe(1);

      hub.stop();
      db.close();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("recent_sec 实时进度回溯与 start_sec 精准切片：按播放进度切片、附窗口歌词、走 clip 摘要且不刷全曲架子计次", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-music-rewind-"));
    try {
      const clock = new VirtualClock(Date.UTC(2026, 11, 15, 3, 20, 0));
      const db = openDatabase(path.join(tmpDir, "psyber.db"));
      runMigrations(db, clock.now());
      const events = new EventStore(db, clock);
      const media = new MediaStore(db, tmpDir);
      const config = await loadOrCreateConfig(tmpDir, clock.now());

      const music = new MusicService({
        dataDir: tmpDir,
        clock,
        cursors: events,
        getConfig: () => config,
        ncmClient: makeFakeNcmClient(),
      });

      // 模拟唱片角正在播放《夜雨寄北》，已播到 85 秒，过了 5 秒后约在 90 秒
      music.updateState(
        {
          soundTrackMode: "music",
          isPlaying: true,
          currentTrack: {
            id: "netease:261588",
            source: "netease",
            title: "夜雨寄北",
            artist: "测试歌手",
            durationSec: 210,
          },
          positionSec: 85,
          durationSec: 210,
        },
        { emitter: "client" },
      );
      clock.advance(5_000);

      const clipCalls: Array<{ startSec: number; durationSec: number }> = [];
      let shelfRecordCount = 0;
      const digestCalls: AudioDigestRequest[] = [];
      const registry = new ToolRegistry();
      registerMusicListenTool(registry, music, {
        media,
        clock,
        supportsAudioInput: () => false,
        audioDigestClient: {
          canSummarize: () => true,
          summarizeAudio: async (req) => {
            digestCalls.push(req);
            return "副歌部分弦乐拉满，电吉他与鼓点进入。";
          },
        },
        onResidentTrackListened: () => {
          shelfRecordCount += 1;
          return { id: "should-not-count" };
        },
        fetchImpl: (async () =>
          new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { "content-type": "audio/mpeg" },
          })) as unknown as typeof fetch,
        clipImpl: async (_input, startSec, durationSec) => {
          clipCalls.push({ startSec, durationSec });
          return { bytes: new Uint8Array([7, 7, 7, 7]), mimeType: "audio/mp4" };
        },
      });

      // 1) 传 recent_sec=20 -> 从 90s - 20s = 70s 开始切 20 秒（覆盖 [70s, 90s]）
      const recentRes = await registry.invoke("music_listen", { recent_sec: 20 }, makeToolCtx());
      expect(recentRes.ok).toBe(true);
      expect(clipCalls.length).toBe(1);
      expect(clipCalls[0]?.startSec).toBe(70);
      expect(clipCalls[0]?.durationSec).toBe(20);
      expect(recentRes.output).toContain("回溯片段 1:10–1:30");
      expect(recentRes.output).toContain("副歌在高潮处炸裂");
      expect(recentRes.output).not.toContain("窗外雨声轻轻落下");
      expect(recentRes.previewLabel).toContain("回溯《夜雨寄北》1:10–1:30");
      expect(digestCalls[0]?.mode).toBe("clip");
      // 短片段回溯不刷全曲听过计次
      expect(shelfRecordCount).toBe(0);

      // 2) 指定 start_sec=75, duration_sec=15 精准切一段
      const sliceRes = await registry.invoke(
        "music_listen",
        { id: "netease:261588", start_sec: 75, duration_sec: 15 },
        makeToolCtx(),
      );
      expect(sliceRes.ok).toBe(true);
      expect(clipCalls[1]).toEqual({ startSec: 75, durationSec: 15 });
      expect(sliceRes.output).toContain("回溯片段 1:15–1:30");

      db.close();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("VIP 30 秒试听提示、纯文本主模型降级 music_full 摘要与本地大文件自动转码", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-music-listen-edge-"));
    try {
      const clock = new VirtualClock(Date.UTC(2026, 11, 15, 3, 10, 0));
      const db = openDatabase(path.join(tmpDir, "psyber.db"));
      runMigrations(db, clock.now());
      const events = new EventStore(db, clock);
      const media = new MediaStore(db, tmpDir);
      const config = await loadOrCreateConfig(tmpDir, clock.now());

      const localDir = path.join(tmpDir, "library", "music");
      await fs.mkdir(localDir, { recursive: true });
      const localFlac = path.join(localDir, "独立乐队 - 午夜晴空.flac");
      await fs.writeFile(localFlac, new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x01, 0x02]));
      await fs.writeFile(
        path.join(localDir, "独立乐队 - 午夜晴空.lrc"),
        "[00:02.00]路灯把影子拉长\n[00:10.00]风里有一点咸味",
        "utf-8",
      );

      const music = new MusicService({
        dataDir: tmpDir,
        clock,
        cursors: events,
        getConfig: () => config,
        ncmClient: makeFakeNcmClient({
          freeTrialInfo: { start: 0, end: 30 },
        }),
      });

      const digestCalls: AudioDigestRequest[] = [];
      const fakeDigest: AudioDigestClient = {
        canSummarize: () => true,
        summarizeAudio: async (req) => {
          digestCalls.push(req);
          return "木吉他扫弦开场，中段鼓点进入情绪抬升，人声清澈偏叙事。";
        },
      };

      let transcodedCount = 0;
      const registry = new ToolRegistry();
      registerViewMediaTool(registry, {
        media,
        supportsAudioInput: () => false,
        audioDigestClient: fakeDigest,
      });
      registerMusicListenTool(registry, music, {
        media,
        clock,
        supportsAudioInput: () => false,
        audioDigestClient: fakeDigest,
        fetchImpl: (async () =>
          new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { "content-type": "audio/mpeg" },
          })) as unknown as typeof fetch,
        transcodeImpl: async () => {
          transcodedCount += 1;
          return { bytes: new Uint8Array([9, 8, 7, 6]), mimeType: "audio/mp4" };
        },
      });

      const trialRes = await registry.invoke("music_listen", { id: "netease:261588" }, makeToolCtx());
      expect(trialRes.ok).toBe(true);
      expect(trialRes.audios).toBeUndefined();
      expect(trialRes.output).toContain("30 秒试听片段");
      expect(trialRes.output).toContain("木吉他扫弦开场");
      expect(digestCalls.length).toBe(1);
      expect(digestCalls[0]?.mode).toBe("music_full");
      expect(digestCalls[0]?.source).toBe("music_track");

      const localTracks = await music.local.scanTracks(true);
      expect(localTracks.length).toBe(1);
      const localRes = await registry.invoke(
        "music_listen",
        { id: localTracks[0]!.id },
        makeToolCtx(),
      );
      expect(localRes.ok).toBe(true);
      expect(transcodedCount).toBe(1);
      expect(localRes.output).toContain("午夜晴空");
      expect(localRes.output).toContain("路灯把影子拉长");

      const localHashMatch = localRes.output.match(/media:([a-f0-9]{64})/);
      expect(localHashMatch).not.toBeNull();
      const replayDigest = await registry.invoke(
        "view_media",
        { mediaId: `media:${localHashMatch![1]}` },
        makeToolCtx(),
      );
      expect(replayDigest.ok).toBe(true);
      expect(digestCalls.at(-1)?.mode).toBe("music_full");
      expect(digestCalls.at(-1)?.source).toBe("music_track");

      db.close();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("cinema.get_frame_at 音画回溯与 /api/v1/activities/cinema/audio-clip 闭环", () => {
  test("cinema.get_frame_at(include_audio: true) 支持直听、摘要降级、超 60s 温和降级与开关关闭拦截", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-cinema-audio-"));
    try {
      const clock = new VirtualClock(Date.UTC(2026, 11, 15, 4, 0, 0));
      const db = openDatabase(path.join(tmpDir, "psyber.db"));
      runMigrations(db, clock.now());
      const events = new EventStore(db, clock);
      const media = new MediaStore(db, tmpDir);
      const config = await loadOrCreateConfig(tmpDir, clock.now());
      config.cinema = { ...config.cinema!, bridgeUrl: "http://127.0.0.1:18765", audioRewindEnabled: true };

      let matchedSecondsAgo = 18;
      let audioClipCalls: string[] = [];
      const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/health")) {
          return new Response(
            JSON.stringify({
              ok: true,
              cowatch: true,
              active_drama: "庆余年",
              progress: "12:15",
              audio_rewind_enabled: true,
              audio_rewind_supported: true,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/resume") || url.includes("/set_audio_rewind")) {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/frame_at")) {
          return new Response(
            JSON.stringify({
              ok: true,
              summary: "命中 12:03 画面",
              image_base64: Buffer.from(TINY_JPEG).toString("base64"),
              matched_seconds_ago: matchedSecondsAgo,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/audio_clip")) {
          audioClipCalls.push(url);
          return new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), {
            status: 200,
            headers: {
              "content-type": "audio/mp4",
              "x-audio-duration": "15",
              "x-audio-has-sound": "1",
              "x-audio-buffered-sec": "48",
            },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      let supportsAudio = true;
      const digestCalls: AudioDigestRequest[] = [];
      const cinema = new CinemaActivityPlugin({
        db,
        events,
        clock,
        getConfig: () => config,
        getActiveSessionId: () => "sess-1",
        media,
        fetchImpl: fakeFetch,
        allowAutoSpawn: false,
        supportsAudioInput: () => supportsAudio,
        audioDigestClient: {
          canSummarize: () => true,
          summarizeAudio: async (req) => {
            digestCalls.push(req);
            return "背景配乐鼓点骤起，男主压低嗓音说出一句反问。";
          },
        },
      });

      const registry = new ToolRegistry();
      cinema.registerTools(registry);
      const started = await cinema.start({ title: "庆余年" });
      expect(started.ok).toBe(true);

      // 1) 主模型支持音频：同时返回历史帧 + 当轮原声 + 落盘 previewAudioUrl
      const r1 = await registry.invoke(
        "cinema.get_frame_at",
        { progress: "12:03", include_audio: true, audio_duration_sec: 15 },
        makeToolCtx(),
      );
      expect(r1.ok).toBe(true);
      expect(r1.images?.length).toBe(1);
      expect(r1.audios?.length).toBe(1);
      expect(r1.previewImageUrl).toMatch(/^\/api\/v1\/media\/[a-f0-9]{64}$/);
      expect(r1.previewAudioUrl).toMatch(/^\/api\/v1\/media\/[a-f0-9]{64}$/);
      expect(r1.previewDurationSec).toBe(15);
      expect(r1.previewLabel).toBe("回看 12:03 画面与剧声");
      expect(audioClipCalls[0]).toContain("seconds_ago=18");
      expect(audioClipCalls[0]).toContain("duration_sec=15");

      // 2) 纯文本主模型降级 audioDigestClient（mode: "clip"）
      supportsAudio = false;
      const r2 = await registry.invoke(
        "cinema.get_frame_at",
        { seconds_ago: 12, include_audio: true },
        makeToolCtx(),
      );
      expect(r2.ok).toBe(true);
      expect(r2.audios).toBeUndefined();
      expect(r2.output).toContain("背景配乐鼓点骤起");
      expect(r2.previewAudioUrl).toMatch(/^\/api\/v1\/media\/[a-f0-9]{64}$/);
      expect(digestCalls.length).toBe(1);
      expect(digestCalls[0]?.mode).toBe("clip");

      // 3) 回看 >60 秒老画面：照常出图并温和说明音频缓存仅 60 秒
      matchedSecondsAgo = 120;
      const r3 = await registry.invoke(
        "cinema.get_frame_at",
        { progress: "09:10", include_audio: true },
        makeToolCtx(),
      );
      expect(r3.ok).toBe(true);
      expect(r3.images?.length).toBe(1);
      expect(r3.previewAudioUrl).toBeUndefined();
      expect(r3.output).toContain("最近 60 秒");

      // 4) 关闭 audioRewindEnabled：仅返回画面不拉音频
      matchedSecondsAgo = 10;
      config.cinema.audioRewindEnabled = false;
      const prevCalls = audioClipCalls.length;
      const r4 = await registry.invoke(
        "cinema.get_frame_at",
        { seconds_ago: 10, include_audio: true },
        makeToolCtx(),
      );
      expect(r4.ok).toBe(true);
      expect(r4.images?.length).toBe(1);
      expect(r4.output).toContain("已在设置中关闭");
      expect(audioClipCalls.length).toBe(prevCalls);

      db.close();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("HTTP 端到端：POST /api/v1/activities/cinema/audio-clip 一键捞剧声落盘，且设置开关联动 cowatch", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-cinema-audio-e2e-"));
    try {
      const clock = new VirtualClock(Date.UTC(2026, 11, 15, 5, 0, 0));
      const setAudioRewindPayloads: string[] = [];
      const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/health")) {
          return new Response(
            JSON.stringify({
              ok: true,
              cowatch: true,
              active_drama: "漫长的季节",
              progress: "25:30",
              audio_rewind_enabled: true,
              audio_rewind_supported: true,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/set_audio_rewind")) {
          setAudioRewindPayloads.push(url);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/resume") || url.includes("/pause")) {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/api/audio_clip")) {
          return new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), {
            status: 200,
            headers: {
              "content-type": "audio/mp4",
              "x-audio-duration": "15",
              "x-audio-has-sound": "1",
              "x-audio-buffered-sec": "55",
            },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const runtime = await bootPsyberRuntime({
        dataDir: tmpDir,
        clock,
        chatModel: new MockChatModel(),
        fetchImpl: fakeFetch,
        cinemaAllowAutoSpawn: false,
      });

      try {
        const token = "psy_cinema_audio_token";
        runtime.config.auth.devices.push({
          deviceId: "dev_mac",
          deviceName: "MacBook",
          platform: "macos",
          tokenHash: hashBearerToken(token),
          createdAt: clock.now(),
          lastSeenAt: clock.now(),
        });
        await saveConfig(tmpDir, runtime.config);

        // 旧 listen_system_audio 已彻底移除
        expect(runtime.registry.get("listen_system_audio")).toBeUndefined();

        // 未开启伴看时返回 409
        const noCinemaRes = await runtime.app.request("/api/v1/activities/cinema/audio-clip", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ durationSec: 15 }),
        });
        expect(noCinemaRes.status).toBe(409);

        // 开启伴看后，一键捞取 15 秒剧声 -> 落盘返回 hash/url
        await runtime.cinema.start({ title: "漫长的季节" });
        const okRes = await runtime.app.request("/api/v1/activities/cinema/audio-clip", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ durationSec: 15 }),
        });
        expect(okRes.status).toBe(200);
        const okJson = (await okRes.json()) as {
          ok: boolean;
          hash: string;
          url: string;
          durationSec: number;
          source: string;
        };
        expect(okJson.ok).toBe(true);
        expect(okJson.hash).toMatch(/^[a-f0-9]{64}$/);
        expect(okJson.url).toBe(`/api/v1/media/${okJson.hash}`);
        expect(okJson.durationSec).toBe(15);
        expect(okJson.source).toBe("system_audio");

        // 关闭 cinema.audioRewindEnabled -> 联动通知 cowatch 并拦截后续捞取
        const patchRes = await runtime.app.request("/api/v1/settings", {
          method: "PATCH",
          headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ cinema: { audioRewindEnabled: false } }),
        });
        expect(patchRes.status).toBe(200);
        expect(setAudioRewindPayloads.some((u) => u.includes("enabled=0"))).toBe(true);

        const blockedRes = await runtime.app.request("/api/v1/activities/cinema/audio-clip", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ durationSec: 15 }),
        });
        expect(blockedRes.status).toBe(409);
      } finally {
        await runtime.stop({ waitTimeoutMs: 2_000 });
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
