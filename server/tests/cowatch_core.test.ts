import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VirtualClock } from "../src/core/clock.ts";
import { loadOrCreateConfig } from "../src/core/config.ts";
import { openDatabase, runMigrations } from "../src/core/db.ts";
import { MediaStore } from "../src/core/media.ts";
import { CinemaActivityPlugin } from "../src/extensions/cinema.ts";
import { isPlaceholderCinemaTitle, normalizeMatchKey } from "../src/extensions/hub/types.ts";
import { DeliveryTracker, GenericAdapter, createAdapter } from "../src/extensions/cinema/cowatch/adapters.ts";
import {
  CharacterBook,
  displayWidth,
  selectKeyframesForGrid,
} from "../src/extensions/cinema/cowatch/character_book.ts";
import { CoWatchConfig } from "../src/extensions/cinema/cowatch/config.ts";
import { CoWatchEngine } from "../src/extensions/cinema/cowatch/engine.ts";
import {
  appendFrameIndex,
  buildDynamicGrids,
  getGridKeyframes,
  loadFrameIndex,
  removeFrameFromIndex,
  resolveWindowRefMap,
} from "../src/extensions/cinema/cowatch/frames.ts";
import {
  HelperDaemonClient,
  ensureCompiled,
  ensureCompiledAsync,
  resolveHelperBin,
} from "../src/extensions/cinema/cowatch/helper_client.ts";
import { InProcessCoWatchBridge } from "../src/extensions/cinema/cowatch/in_process_bridge.ts";
import { createFakeInProcessBridge } from "./helpers/fake_cowatch_bridge.ts";
import {
  DramaSwitchGuard,
  ProgressTracker,
  VarietySpeakerTracker,
  cleanEpisodeTitle,
  cleanSubtitleText,
  cleanSubtitlesList,
  detectBilingualSubtitles,
  detectContentMode,
  extractDramaName,
  extractTitleAndYearHint,
  isNoiseSubtitle,
  isOcrJitterVariant,
  preferCleanerSubtitle,
  resolveDetectedDrama,
  shortProgressTag,
} from "../src/extensions/cinema/cowatch/text_utils.ts";
import {
  type SubtitleRecord,
  evaluateCaptureStep,
  formatContextPack,
} from "../src/extensions/cinema/cowatch/timeline.ts";
import {
  AutoWindowTracker,
  type WindowInfo,
  isNativeVideoApp,
  isVideoWindow,
  pickBestVideoWindow,
  windowPlayerTier,
} from "../src/extensions/cinema/cowatch/windows.ts";
import { EventStore } from "../src/store/events.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "psyber-cowatch-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

describe("cowatch pure-TS core: adapters & config", () => {
  test("GenericAdapter is active by default and toggleable", () => {
    const adapter = new GenericAdapter();
    expect(adapter.isActive()).toBe(true);
    expect(adapter.setActive(false)).toBe(false);
    expect(adapter.isActive()).toBe(false);
    expect(adapter.setActive(true)).toBe(true);
    expect(adapter.isActive()).toBe(true);
    expect(adapter.readCursor()).toBeNull();
    expect(adapter.mirrorPackPaths()).toEqual([]);

    const cfg = new CoWatchConfig({ dataDir: makeTempDir() });
    const created = createAdapter(cfg);
    expect(created.name).toBe("generic");
    expect(created.isActive()).toBe(true);
  });
});

describe("cowatch pure-TS core: text_utils & timeline", () => {
  test("extractDramaName, cleanEpisodeTitle, and detectContentMode", () => {
    expect(extractDramaName("护心 第12集 - 优酷")).toBe("护心");
    expect(extractDramaName("唐朝诡事录 1-6")).toBe("唐朝诡事录");
    expect(cleanEpisodeTitle("理智与情感.mp4")).toBe("理智与情感");
    expect(cleanEpisodeTitle("理智与情感.mp4  —  /Users/demo/Downloads")).toBe("理智与情感");
    expect(extractDramaName("理智与情感.mp4  —  /Users/demo/Downloads")).toBe("理智与情感");
    expect(cleanEpisodeTitle("护心 第12集.mkv  —  /Users/demo/Movies/护心")).toBe("护心 第12集");
    expect(extractDramaName("护心 第12集.mkv  —  /Users/demo/Movies/护心")).toBe("护心");
    expect(cleanEpisodeTitle("唐朝诡事录.S01E05.1080p.WEB-DL.H265.mp4")).toBe("唐朝诡事录 S01E05");
    expect(extractDramaName("唐朝诡事录.S01E05.1080p.WEB-DL.H265.mp4")).toBe("唐朝诡事录");
    expect(cleanEpisodeTitle("2046.mp4")).toBe("2046");
    expect(extractDramaName("2046.mp4")).toBe("2046");
    expect(extractTitleAndYearHint("2046.mp4")).toEqual({ title: "2046", year: null });
    expect(
      cleanEpisodeTitle("【中字】The.World.of.Love.2025.1080p.WAVVE.WEB-DL.H264.AAC.mkv"),
    ).toBe("The World of Love 2025");
    expect(
      extractDramaName("【中字】The.World.of.Love.2025.1080p.WAVVE.WEB-DL.H264.AAC.mkv"),
    ).toBe("The World of Love");
    expect(
      extractTitleAndYearHint("【中字】The.World.of.Love.2025.1080p.WAVVE.WEB-DL.H264.AAC.mkv"),
    ).toEqual({ title: "The World of Love", year: 2025 });
    expect(extractDramaName("【我推的孩子】 第1集 - 哔哩哔哩")).toBe("我推的孩子");
    expect(extractDramaName("The.World.of.Love.S01E05.1080p.mkv")).toBe("The World of Love");
    expect(cleanEpisodeTitle("利刃出鞘(原声版)")).toBe("利刃出鞘");
    expect(cleanEpisodeTitle("利刃出鞘（国语版）")).toBe("利刃出鞘");
    expect(cleanEpisodeTitle("霸王别姬 (4K修复版)")).toBe("霸王别姬");
    expect(cleanEpisodeTitle("更新亮点")).toBe("视频伴看");
    expect(extractDramaName("Window — OpenSubtitles")).toBe("默认剧集");
    expect(cleanEpisodeTitle("飞牛播放器")).toBe("视频伴看");
    expect(extractDramaName("飞牛播放器")).toBe("默认剧集");

    expect(detectContentMode("花儿与少年 第3期 上篇", "花儿与少年")).toBe("variety");
    expect(detectContentMode("花儿与少年2026 首映篇：花少团热舞集结亮相", "花儿与少年2026")).toBe("variety");
    expect(detectContentMode("护心 第12集", "护心")).toBe("drama");
    expect(detectContentMode("护心 第12集", "护心", "variety")).toBe("variety");
    expect(
      resolveDetectedDrama(
        { drama_name: "现在就出发 第4季" },
        "现在就出发 第4季 先导片上：沈腾沙滩十八滚",
      ),
    ).toBe("现在就出发 第4季");
  });

  test("subtitle cleaning, noise filtering, and bilingual language modes", () => {
    expect(cleanSubtitleText("独家冠名：999感冒灵 你真的不记得我了吗")).toBe("你真的不记得我了吗");
    expect(cleanSubtitleText("你还拿黄 黄正经压我呢。 只看Ta")).toBe("你还拿黄 黄正经压我呢。");
    expect(cleanSubtitleText("0 你好，请进")).toBe("你好，请进");
    expect(cleanSubtitleText("N 你好。n")).toBe("你好。");
    expect(cleanSubtitleText("No way!")).toBe("No way");
    expect(cleanSubtitleText("Oh, really?")).toBe("Oh, really");
    expect(cleanSubtitleText("Let's go in")).toBe("Let's go in");
    expect(isNoiseSubtitle("跳过片头")).toBe(true);
    expect(isNoiseSubtitle("只看Ta")).toBe(true);
    expect(isNoiseSubtitle("臻彩1080P")).toBe(true);
    expect(isNoiseSubtitle("导演：张三")).toBe(true);
    expect(isNoiseSubtitle("下集预告")).toBe(true);
    expect(isNoiseSubtitle("导演说今天不拍了")).toBe(false);
    expect(isNoiseSubtitle("I am so glad to be here")).toBe(false);
    expect(isNoiseSubtitle("QXRT目")).toBe(true);
    expect(isNoiseSubtitle("ZKP工")).toBe(true);
    expect(isNoiseSubtitle("A8D3国")).toBe(true);
    expect(isNoiseSubtitle("93 （a）")).toBe(true);
    expect(isNoiseSubtitle("92 （S）")).toBe(true);
    expect(isNoiseSubtitle("© 匙（#）")).toBe(true);
    expect(isNoiseSubtitle("(sighs)")).toBe(false);
    expect(isNoiseSubtitle("VIP卡")).toBe(false);
    expect(isNoiseSubtitle("CEO说")).toBe(false);
    expect(isNoiseSubtitle("HELLO啊")).toBe(false);
    expect(isNoiseSubtitle("SORRY呀")).toBe(false);
    expect(isNoiseSubtitle("我今天去KTV了")).toBe(false);
    expect(shortProgressTag("~00:13:23 / 00:41:31")).toBe("~13:23");

    const bilingual = ["别激动 爸爸 这对你没好处", "Calm yourself, Father, this cannot be good for you."];
    const englishOnly = ["Calm yourself, Father, this cannot be good for you."];
    expect(detectBilingualSubtitles(bilingual)).toBe(true);
    expect(detectBilingualSubtitles(englishOnly)).toBe(false);

    expect(cleanSubtitlesList(bilingual, { subtitleLang: "auto" })).toBe("别激动 爸爸 这对你没好处");
    expect(cleanSubtitlesList(englishOnly, { subtitleLang: "auto" })).toBe("Calm yourself, Father, this cannot be good for you");
    expect(cleanSubtitlesList(englishOnly, { subtitleLang: "zh" })).toBe("");
    expect(cleanSubtitlesList(bilingual, { subtitleLang: "all" })).toBe(
      "别激动 爸爸 这对你没好处 Calm yourself, Father, this cannot be good for you",
    );
  });

  test("VarietySpeakerTracker normalization and OCR jitter dedup + bounce collapse", () => {
    const tracker = new VarietySpeakerTracker();
    expect(tracker.normalizeSubtitle("吴君如：好了", { nowT: 10.0 })).toEqual(["吴君如：好了", "吴君如"]);
    expect(tracker.normalizeSubtitle("吳君如：应大家要求", { nowT: 12.0 })).toEqual(["吴君如：应大家要求", "吴君如"]);
    expect(
      tracker.normalizeSubtitle("我们为大家准备了一场", { nowT: 14.0, isSceneChange: false, visualDiff: 0.12 }),
    ).toEqual(["吴君如：我们为大家准备了一场", "吴君如"]);
    expect(
      tracker.normalizeSubtitle("好难", { nowT: 15.0, isSceneChange: true, visualDiff: 0.65 }),
    ).toEqual(["好难", ""]);

    expect(isOcrJitterVariant("莫非是爹爹他有意身退", "募非是慾爹他有崽身遮")).toBe(true);
    expect(isOcrJitterVariant("完子车也擦坏丁", "完了车也摔坏了")).toBe(true);
    expect(isOcrJitterVariant("还是跟我走呢", "你再跟我走了")).toBe(false);
    expect(isOcrJitterVariant("他来了", "她来了")).toBe(false);

    expect(preferCleanerSubtitle("募非是慾爹他有崽身遮", "莫非是爹爹他有意身退")).toBe(true);
    expect(preferCleanerSubtitle("莫非是爹爹他有意身退", "募非是慾爹他有崽身遮")).toBe(false);
    expect(preferCleanerSubtitle("完子车也擦坏丁", "完了车也摔坏了", { oldConf: 0.3, newConf: 0.8 })).toBe(true);

    const subsBuf: SubtitleRecord[] = [];
    let lastSub = "";
    let lastSubT = 0.0;
    const stream: Array<[number, string, string, number]> = [
      [100.0, "~32:41", "莫非是爹爹他有意身退", 0.85],
      [101.0, "~32:42", "募非是慾爹他有崽身遮", 0.3],
      [101.35, "~32:42", "莫非是爹爹他有意身退", 0.85],
      [110.0, "~32:51", "寙货这", 0.3],
      [111.0, "~32:52", "瓜货这", 0.85],
      [120.0, "~33:01", "还是跟我走呢", 0.9],
      [121.0, "~33:02", "你再跟我走了", 0.9],
    ];
    for (const [ts, prog, text, conf] of stream) {
      const step = evaluateCaptureStep({
        data: {
          subtitles: [text],
          visual_diff: 0.1,
          all_ocr: [{ role: "subtitle", text, confidence: conf }],
        },
        nowStr: "12:42:00",
        nowT: ts,
        progress: prog,
        epTitle: "主角 第1集",
        isPaused: false,
        lastSubtitle: lastSub,
        lastSceneText: "",
        lastKfTime: ts - 10.0,
        subtitlesBuf: subsBuf,
        contentMode: "drama",
        lastSubTime: lastSubT,
      });
      lastSub = step.last_subtitle;
      lastSubT = step.last_sub_time;
    }
    expect(subsBuf.map((s) => s.subtitle)).toEqual([
      "莫非是爹爹他有意身退",
      "瓜货这",
      "还是跟我走呢",
      "你再跟我走了",
    ]);

    // 孤立单字前缀防反向覆盖 + 反向清洗（保留常见叹词前缀）
    expect(preferCleanerSubtitle("真的吗", "甲 真的吗", { oldConf: 0.5, newConf: 0.5 })).toBe(false);
    expect(preferCleanerSubtitle("甲 真的吗", "真的吗", { oldConf: 0.5, newConf: 0.5 })).toBe(true);
    expect(preferCleanerSubtitle("快跑 别回头", "甲 快跑 别回头", { oldConf: 0.5, newConf: 0.5 })).toBe(false);
    expect(preferCleanerSubtitle("甲 快跑 别回头", "快跑 别回头", { oldConf: 0.5, newConf: 0.5 })).toBe(true);
    expect(preferCleanerSubtitle("真的吗", "喂 真的吗", { oldConf: 0.5, newConf: 0.5 })).toBe(true);
    expect(preferCleanerSubtitle("嗯 你来了", "你来了", { oldConf: 0.5, newConf: 0.5 })).toBe(false);

    // 短时单帧瞬时幻觉 A -> B -> A'（零重合字符）回滚并拒绝脏前缀覆盖
    const bounceBuf: SubtitleRecord[] = [];
    let bounceLast = "";
    let bounceLastT = 0.0;
    const bounceStream: Array<[number, string, string, number]> = [
      [200.0, "~05:00", "怎么会变成这样", 0.5],
      [200.35, "~05:01", "乙丙丁", 0.3],
      [200.9, "~05:01", "甲 怎么会变成这样", 0.5],
      // 负例 1：A 太短（< 4 字），不吞真实短对话
      [210.0, "~05:10", "嗯", 0.5],
      [210.35, "~05:11", "走吧", 0.3],
      [210.9, "~05:11", "嗯", 0.5],
      // 负例 2：B 置信度高（> 0.55），不误删
      [220.0, "~05:20", "明天记得早点来", 0.9],
      [220.35, "~05:21", "不去", 0.9],
      [220.9, "~05:21", "明天记得早点来", 0.9],
      // 负例 3：跨度超过 4s，不误删
      [230.0, "~05:30", "现在已经太晚了", 0.5],
      [233.0, "~05:33", "丙丁", 0.3],
      [234.5, "~05:34", "现在已经太晚了", 0.5],
    ];
    for (const [ts, prog, text, conf] of bounceStream) {
      const step = evaluateCaptureStep({
        data: {
          subtitles: [text],
          visual_diff: 0.1,
          all_ocr: [{ role: "subtitle", text, confidence: conf }],
        },
        nowStr: "12:00:00",
        nowT: ts,
        progress: prog,
        epTitle: "合成测试电影",
        isPaused: false,
        lastSubtitle: bounceLast,
        lastSceneText: "",
        lastKfTime: ts - 10.0,
        subtitlesBuf: bounceBuf,
        contentMode: "drama",
        lastSubTime: bounceLastT,
      });
      bounceLast = step.last_subtitle;
      bounceLastT = step.last_sub_time;
    }
    expect(bounceBuf.map((s) => s.subtitle)).toEqual([
      "怎么会变成这样",
      "嗯",
      "走吧",
      "嗯",
      "明天记得早点来",
      "不去",
      "明天记得早点来",
      "现在已经太晚了",
      "丙丁",
      "现在已经太晚了",
    ]);

    const pack = formatContextPack({
      episodeTitle: "合成测试电影",
      progress: "00:05:02 / 01:00:00",
      subtitles: [
        { time: "12:00:00", wall_ts: 200.0, progress: "05:00", subtitle: "怎么会变成这样", ocr_conf: 0.5, _seen_count: 2 },
        { time: "12:00:00", wall_ts: 200.35, progress: "05:01", subtitle: "乙丙丁", ocr_conf: 0.3, _seen_count: 1 },
        { time: "12:00:01", wall_ts: 200.9, progress: "05:01", subtitle: "甲 怎么会变成这样", ocr_conf: 0.5, _seen_count: 1 },
      ],
      keyframes: [],
      gridPath: "",
      writeDisk: false,
    });
    expect(pack.subtitles_timeline).toEqual(["[05:00] 怎么会变成这样"]);

    const guard = new DramaSwitchGuard(3);
    expect(guard.shouldSwitch("护心", "嫁金钗", true)).toBe(false);
    expect(guard.shouldSwitch("护心", "嫁金钗", true)).toBe(false);
    expect(guard.shouldSwitch("护心", "嫁金钗", true)).toBe(true);
    expect(guard.shouldSwitch("护心", "嫁金钗", false)).toBe(true);
  });

  test("ProgressTracker ignores wall-clock timestamps without duration anchor", () => {
    const pt = new ProgressTracker();
    expect(pt.update("", false)).toBe("");
    expect(pt.update("20:15:33", false)).toBe("");
    expect(pt.update("16:47:12 / 02:16:16", false)).toBe("");
    expect(pt.update("00:04:32 / 02:16:16", true)).toBe("00:04:32 / 02:16:16");
    expect(pt.update("", true)).toBe("~00:04:32 / 02:16:16");
  });
});

describe("cowatch pure-TS core: CharacterBook, windows & DeliveryTracker", () => {
  test("CharacterBook CRUD, rename, displayWidth, and keyframe selection", () => {
    const tmp = makeTempDir();
    const cfg = new CoWatchConfig({ dataDir: tmp });
    cfg.ensureDirs();
    const book = new CharacterBook({ config: cfg, defaultDrama: "护心" });

    const res = book.upsertCharacter({
      name: "黑衣人",
      visual_traits: "黑衣蒙面",
      current_outfit: "黑斗篷",
      speech_relations: "神秘反派",
    });
    expect(res.ok).toBe(true);
    expect(book.listCharacters("护心").length).toBe(1);

    const renamed = book.renameCharacter("黑衣人", "素影", "护心");
    expect(renamed.ok).toBe(true);
    expect((renamed.character as { aliases: string }).aliases).toContain("黑衣人");
    expect(book.listDramas()).toEqual(["护心"]);

    const removed = book.removeCharacter("素影", "护心");
    expect(removed.ok).toBe(true);
    expect(book.listCharacters("护心")).toEqual([]);

    expect(displayWidth("天曜(阿福)")).toBe(10);
    expect(displayWidth("Mi Lan")).toBe(6);

    const kfs = Array.from({ length: 8 }, (_, i) => ({
      path: `/tmp/f_${i}.jpg`,
      wall_ts: 100.0 + i * 5.0,
      event_type: "sub",
      subtitle: `台词内容第${i}句测试`,
    }));
    const selected = selectKeyframesForGrid(kfs, 4);
    expect(selected.length).toBe(4);
    expect(selected.map((k) => k.wall_ts)).toEqual([...selected.map((k) => k.wall_ts)].sort((a, b) => a! - b!));

    const dt = new DeliveryTracker({ adapter: new GenericAdapter() });
    dt.recordPull([{ path: "/tmp/a.jpg", wall_ts: 10.0 }], {
      clear: true,
      gridImagePath: "/tmp/g.jpg",
      nowTs: 12.0,
    });
    expect(dt.deliveredPathsSet().has("/tmp/a.jpg")).toBe(true);
    const [resolved, src] = dt.resolveSavePanels();
    expect(src).toBe("pull");
    expect(resolved.length).toBe(1);
  });

  test("AutoWindowTracker debounce, IINA window priority, and formatContextPack", () => {
    const tmp = makeTempDir();
    const cfg = new CoWatchConfig({ dataDir: tmp });
    cfg.ensureDirs();

    const utilWin: WindowInfo = {
      window_id: 35181,
      owner: "IINA",
      title: "更新亮点",
      width: 740,
      height: 620,
      on_screen: true,
      minimized: false,
      is_video: true,
      owner_match: true,
      z_index: 5,
    };
    const playerWin: WindowInfo = {
      window_id: 35200,
      owner: "IINA",
      title: "理智与情感.mp4  —  /Users/demo/Downloads",
      width: 1104,
      height: 621,
      on_screen: true,
      minimized: false,
      is_video: true,
      owner_match: true,
      z_index: 50,
    };
    expect(windowPlayerTier(utilWin)).toBe(1);
    expect(windowPlayerTier(playerWin)).toBe(0);
    expect(pickBestVideoWindow([utilWin, playerWin])?.window_id).toBe(35200);

    const feiniuIdleWin: WindowInfo = {
      window_id: 40001,
      owner: "飞牛播放器",
      title: "飞牛播放器",
      width: 1201,
      height: 800,
      on_screen: true,
      minimized: false,
      z_index: 20,
    };
    const feiniuPlayingWin: WindowInfo = {
      ...feiniuIdleWin,
      window_id: 40002,
      title: "世界的主人",
    };
    const unrelatedSearchTab: WindowInfo = {
      window_id: 40003,
      owner: "Google Chrome",
      title: "飞牛网盘使用教程 - Google 搜索",
      width: 1280,
      height: 800,
      on_screen: true,
      minimized: false,
      z_index: 1,
    };
    expect(isNativeVideoApp(feiniuIdleWin)).toBe(true);
    expect(isVideoWindow(feiniuIdleWin)).toBe(true);
    expect(isVideoWindow(unrelatedSearchTab)).toBe(false);
    expect(windowPlayerTier(feiniuIdleWin)).toBe(1);
    expect(windowPlayerTier(feiniuPlayingWin)).toBe(0);
    expect(pickBestVideoWindow([unrelatedSearchTab, feiniuIdleWin, feiniuPlayingWin])?.window_id).toBe(40002);

    const initWin: WindowInfo = {
      window_id: 24716,
      owner: "哔哩哔哩",
      title: "请回答1988十周年",
      width: 1280,
      height: 720,
      on_screen: true,
      minimized: false,
      is_video: true,
      owner_match: true,
      z_index: 1,
    };
    const tracker = new AutoWindowTracker({
      initialWin: initWin,
      selectionMode: "auto",
      config: cfg,
      listWindowsFn: () => [],
    });
    const t0 = tracker.lastProbeTime;
    const [w1, e1] = tracker.ensureWindow(t0 + 5.0);
    expect(w1?.window_id).toBe(24716);
    expect(e1).toBeNull();

    tracker.noteCaptureAlive(24716);
    const [w2, e2] = tracker.ensureWindow(t0 + 10.0);
    expect(w2?.window_id).toBe(24716);
    expect(e2).toBeNull();

    const [w3, e3] = tracker.ensureWindow(t0 + 15.0);
    expect(w3).toBeNull();
    expect(e3?.reason).toBe("window_closed");

    const book = new CharacterBook({ config: cfg, defaultDrama: "护心" });
    const dummyKf = join(tmp, "kf_1.jpg");
    writeFileSync(dummyKf, new Uint8Array([0xff, 0xd8, 0xff, 0xe0]));
    const pack = formatContextPack({
      episodeTitle: "护心 第2集",
      progress: "00:12:03 / 00:45:00",
      subtitles: [{ time: "09:30:00", progress: "00:12:03 / 00:45:00", subtitle: "你真的不记得我了吗？" }],
      keyframes: [{ time: "09:30:00", wall_ts: 100.0, progress: "00:12:03 / 00:45:00", path: dummyKf }],
      gridPath: dummyKf,
      dramaName: "护心",
      charBook: book,
      config: cfg,
    });
    expect(String(pack.prompt_block)).toContain("<video_cowatch_context>");
    expect(existsSync(cfg.packPath)).toBe(true);
  });
});

describe("cowatch pure-TS core: HelperDaemonClient & CoWatchEngine + CinemaActivityPlugin in-process", () => {
  test("HelperDaemonClient handles large NDJSON payload, timeout reset, and auto-recovery", async () => {
    const tmp = makeTempDir();
    const mockScript = join(tmp, "mock_daemon.sh");
    const bunBin = process.execPath;
    writeFileSync(
      mockScript,
      `#!/usr/bin/env bash
exec "${bunBin}" -e '
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  let idx;
  while ((idx = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.cmd === "quit") {
      process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
      process.exit(0);
    } else if (req.cmd === "big") {
      process.stdout.write(JSON.stringify({ ok: true, blob: "x".repeat(120000) }) + "\\n");
    } else if (req.cmd === "hang_partial") {
      process.stdout.write("{\\"ok\\":");
      await Bun.sleep(5000);
    } else {
      process.stdout.write(JSON.stringify({ ok: true, echo: req.cmd }) + "\\n");
    }
  }
}
'
`,
      "utf-8",
    );
    chmodSync(mockScript, 0o755);

    const client = new HelperDaemonClient(mockScript);
    try {
      const bigResp = await client.request({ cmd: "big" }, 2.0);
      expect(bigResp?.ok).toBe(true);
      expect(String(bigResp?.blob).length).toBe(120000);

      const t0 = Date.now();
      const hangResp = await client.request({ cmd: "hang_partial" }, 0.25);
      expect(hangResp).toBeNull();
      expect(Date.now() - t0).toBeLessThan(1500);

      const recResp = await client.request({ cmd: "ping" }, 2.0);
      expect(recResp?.ok).toBe(true);
      expect(recResp?.echo).toBe("ping");
    } finally {
      await client.close();
    }

    // If running on macOS with compiled Swift binary, verify real cowatch_helper --daemon ping
    if (process.platform === "darwin") {
      const cfg = new CoWatchConfig({ dataDir: tmp });
      const helperBin = resolveHelperBin(cfg);
      if (existsSync(helperBin)) {
        const realDaemon = new HelperDaemonClient(ensureCompiled(cfg));
        try {
          const pong = await realDaemon.request({ cmd: "ping" }, 3.0);
          expect(pong?.ok).toBe(true);
          expect(pong?.pong).toBe(true);
          const stopped = await realDaemon.request({ cmd: "stop_stream" }, 2.0);
          expect(stopped?.ok).toBe(true);
        } finally {
          await realDaemon.close();
        }
      }
    }
  });

  test("InProcessCoWatchBridge integrates directly with CinemaActivityPlugin without HTTP or Python", async () => {
    const tmp = makeTempDir();
    const cowatchDir = join(tmp, "cowatch");
    const cfg = new CoWatchConfig({ dataDir: cowatchDir });
    cfg.ensureDirs();

    const engine = new CoWatchEngine({
      config: cfg,
      seedRecent: false,
      helperBin: "/nonexistent/helper",
      targetWin: {
        window_id: 9001,
        owner: "IINA",
        title: "护心 第2集.mp4",
        width: 1280,
        height: 720,
        on_screen: true,
        minimized: false,
        is_video: true,
        owner_match: true,
      },
      logFn: () => {},
    });
    // Mark running without spawning real capture loop so test is 100% deterministic offline
    engine.running = true;
    engine.latestProgress = "00:12:03 / 00:45:00";
    engine.subtitles.push({
      time: "09:30:00",
      progress: "00:12:03 / 00:45:00",
      subtitle: "你真的不记得我了吗？",
    });
    const fakeJpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    writeFileSync(cfg.gridPath, fakeJpg);
    engine.lastGridOut = cfg.gridPath;
    engine.lastGridPanels = [
      {
        path: cfg.gridPath,
        time: "09:30:00",
        wall_ts: 100.0,
        progress: "00:12:03 / 00:45:00",
        reason: "台词",
      },
    ];

    const bridge = new InProcessCoWatchBridge({ engine });

    const db = openDatabase(":memory:");
    const clock = new VirtualClock(1_760_000_000_000, "Asia/Shanghai");
    runMigrations(db, clock.now());
    const events = new EventStore(db, clock);
    const media = new MediaStore(db, join(tmp, "media"));
    const appCfg = await loadOrCreateConfig(tmp, clock.now(), clock.timeZone);

    const plugin = new CinemaActivityPlugin({
      db,
      events,
      clock,
      getConfig: () => appCfg,
      getActiveSessionId: () => "main",
      dataDir: tmp,
      media,
      inProcessBridge: bridge,
    });

    const status = await plugin.probeBridgeStatus();
    expect(status.configured).toBe(true);
    expect(status.reachable).toBe(true);
    expect(status.managedByServer).toBe(true);
    expect(status.health?.active_drama).toBe("护心");

    const started = await plugin.start({ title: "护心" });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error("expected start ok");
    expect(started.bridge.configured).toBe(true);
    expect(started.bridge.reachable).toBe(true);

    // Pull context directly in-process (zero HTTP)
    const turnCtx = await plugin.getActiveTurnContext({ mode: "chat", consume: true });
    expect(turnCtx).not.toBeNull();
    expect(turnCtx?.promptBlock).toContain("你真的不记得我了吗");
    expect(turnCtx?.images?.length).toBe(1);
    expect(turnCtx?.images?.[0]?.mimeType).toBe("image/jpeg");

    // Proxy grid image directly in-process
    const gridImg = await plugin.proxyLatestGridImage();
    expect(gridImg?.mimeType).toBe("image/jpeg");
    expect(gridImg?.bytes.byteLength).toBeGreaterThan(0);

    // Character import & list & remove directly in-process
    const imported = await plugin.importCharacters({
      drama: "护心",
      items: [
        {
          name: "天曜",
          aliases: "灵龙",
          visualTraits: "黑发",
          avatarBase64: Buffer.from(fakeJpg).toString("base64"),
          avatarSource: "manual",
        },
      ],
    });
    expect(imported.ok).toBe(true);
    expect(imported.created).toBe(1);

    const avatar = await plugin.proxyCharacterAvatar("天曜", "护心");
    expect(avatar?.mimeType).toBe("image/jpeg");

    const listed = await plugin.listCharacters("护心");
    expect(listed.bridgeOk).toBe(true);
    expect(listed.characters.map((c) => c.name)).toEqual(["天曜"]);

    // Audio rewind out-of-range guard in-process
    const audioOor = await plugin.fetchBridgeAudioClip({ secondsAgo: 90, durationSec: 15 });
    expect(audioOor.ok).toBe(false);
    if (!audioOor.ok) {
      expect(audioOor.code).toBe("OUT_OF_RANGE");
    }

    // End session stops the in-process bridge
    const ended = await plugin.end({ reason: "user_ended" });
    expect(ended.ok).toBe(true);
    expect(bridge.isRunning()).toBe(false);
    expect(readFileSync(cfg.packPath, "utf-8")).toContain("护心");

    db.close();
  });

  test("review regressions: aborting start stops newly started inProcessBridge & ensureWindowAsync stays non-blocking", async () => {
    // 1. ensureWindowAsync should not call synchronous listWindowsFn when no current window is locked
    const cfg = new CoWatchConfig({ dataDir: join(makeTempDir(), "cw-win") });
    cfg.ensureDirs();
    let syncCalls = 0;
    let asyncCalls = 0;
    const winItem: WindowInfo = {
      window_id: 7788,
      owner: "IINA",
      title: "长安十二时辰 第1集.mp4",
      width: 1280,
      height: 720,
      on_screen: true,
      minimized: false,
      is_video: true,
      owner_match: true,
    };
    const tracker = new AutoWindowTracker({
      config: cfg,
      listWindowsFn: () => {
        syncCalls += 1;
        return [winItem];
      },
      listWindowsAsyncFn: async () => {
        asyncCalls += 1;
        return [winItem];
      },
    });
    const [firstWin, firstEvt] = tracker.ensureWindowAsync(Date.now() / 1000);
    expect(firstWin).toBeNull();
    expect(firstEvt).toBeNull();
    expect(syncCalls).toBe(0);
    expect(asyncCalls).toBe(1);
    await Bun.sleep(10);
    const [secondWin, secondEvt] = tracker.ensureWindowAsync(Date.now() / 1000);
    expect(secondWin?.window_id).toBe(7788);
    expect(secondEvt?.reason).toBe("auto_detected");
    expect(syncCalls).toBe(0);

    // 2. ensureCompiledAsync respects already-aborted signal
    const abortedAc = new AbortController();
    abortedAc.abort();
    await expect(ensureCompiledAsync(cfg, abortedAc.signal)).rejects.toThrow("已取消编译");

    // 3. Aborting CinemaActivityPlugin.start() during /resume cleans up newly started in-process engine
    const tmp = makeTempDir();
    const cwDir2 = join(tmp, "cowatch");
    const cfg2 = new CoWatchConfig({ dataDir: cwDir2 });
    cfg2.ensureDirs();
    const engine2 = new CoWatchEngine({
      config: cfg2,
      seedRecent: false,
      helperBin: "/nonexistent/helper",
      targetWin: null,
      logFn: () => {},
    });
    const bridge2 = new InProcessCoWatchBridge({ engine: engine2 });
    const ac = new AbortController();
    const origReq = bridge2.requestJson.bind(bridge2);
    bridge2.requestJson = async (method, relPath, params, jsonBody) => {
      if (relPath === "/resume") {
        ac.abort();
      }
      return origReq(method, relPath, params, jsonBody);
    };

    const db = openDatabase(":memory:");
    const clock = new VirtualClock(1_760_000_000_000, "Asia/Shanghai");
    runMigrations(db, clock.now());
    const events = new EventStore(db, clock);
    const appCfg = await loadOrCreateConfig(tmp, clock.now(), clock.timeZone);
    const plugin = new CinemaActivityPlugin({
      db,
      events,
      clock,
      getConfig: () => appCfg,
      getActiveSessionId: () => "main",
      dataDir: tmp,
      inProcessBridge: bridge2,
    });

    const started = await plugin.start({ title: "护心", signal: ac.signal });
    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.code).toBe("START_ABORTED");
    }
    expect(bridge2.isRunning()).toBe(false);
    expect(plugin.getActiveSession()).toBeNull();
    db.close();

    // 4. Concurrent CinemaActivityPlugin.start() must serialize and NOT let the losing call stop the winning bridge
    const tmp3 = makeTempDir();
    const cfg3 = new CoWatchConfig({ dataDir: join(tmp3, "cowatch") });
    cfg3.ensureDirs();
    let startCount = 0;
    let stopCount = 0;
    const engine3 = new CoWatchEngine({
      config: cfg3,
      seedRecent: false,
      helperBin: "/nonexistent/helper",
      targetWin: null,
      logFn: () => {},
    });
    const bridge3 = new InProcessCoWatchBridge({ engine: engine3 });
    const origStartAsync = bridge3.startAsync.bind(bridge3);
    bridge3.startAsync = async (sig) => {
      startCount += 1;
      await Bun.sleep(25);
      return origStartAsync(sig);
    };
    const origStop = bridge3.stop.bind(bridge3);
    bridge3.stop = async () => {
      stopCount += 1;
      return origStop();
    };
    // Prevent real capture loop background timer while still testing start/stop serialization
    engine3.start = () => {
      engine3.running = true;
    };

    const db3 = openDatabase(":memory:");
    const clock3 = new VirtualClock(1_760_000_000_000, "Asia/Shanghai");
    runMigrations(db3, clock3.now());
    const events3 = new EventStore(db3, clock3);
    const appCfg3 = await loadOrCreateConfig(tmp3, clock3.now(), clock3.timeZone);
    const plugin3 = new CinemaActivityPlugin({
      db: db3,
      events: events3,
      clock: clock3,
      getConfig: () => appCfg3,
      getActiveSessionId: () => "main",
      dataDir: tmp3,
      inProcessBridge: bridge3,
    });

    const [raceA, raceB] = await Promise.all([
      plugin3.start({ title: "并发测试剧A" }),
      plugin3.start({ title: "并发测试剧B" }),
    ]);
    expect(raceA.ok).toBe(true);
    expect(raceB.ok).toBe(false);
    if (!raceB.ok) {
      expect(raceB.code).toBe("ACTIVITY_ALREADY_ACTIVE");
    }
    expect(startCount).toBe(1);
    expect(stopCount).toBe(0);
    expect(bridge3.isRunning()).toBe(true);

    await plugin3.end({ reason: "user_ended" });
    expect(bridge3.isRunning()).toBe(false);
    db3.close();

    // 5. CoWatchEngine.stop() interrupts sleeping captureLoop immediately (< 250ms)
    const tmp4 = makeTempDir();
    const cfg4 = new CoWatchConfig({ dataDir: join(tmp4, "cowatch") });
    cfg4.ensureDirs();
    const engine4 = new CoWatchEngine({
      config: cfg4,
      seedRecent: false,
      helperBin: "/nonexistent/helper",
      targetWin: null,
      logFn: () => {},
    });
    engine4.start();
    await Bun.sleep(20);
    const tStop0 = Date.now();
    await engine4.stop();
    expect(Date.now() - tStop0).toBeLessThan(250);
  });

  test("review regressions: sci-fi future year preserved, multi-tag peel, bindDramaAlias state & canonical drama", async () => {
    // 1. 未来科幻年份（如 2049 / 2077）无括号时不被误剥为发行年份；带括号年份仍可提取
    expect(extractTitleAndYearHint("Blade Runner 2049")).toEqual({
      title: "Blade Runner 2049",
      year: null,
    });
    expect(extractTitleAndYearHint("Cyberpunk 2077")).toEqual({
      title: "Cyberpunk 2077",
      year: null,
    });
    expect(extractTitleAndYearHint("Blade Runner 2049 (2017)")).toEqual({
      title: "Blade Runner 2049",
      year: 2017,
    });
    expect(extractDramaName("Blade.Runner.2049.1080p.mkv")).toBe("Blade Runner 2049");

    // 2. 连续前导标签剥离 + 括号剧名保护
    expect(extractDramaName("【字幕组】【中字】【1080p】The.World.of.Love.2025.WEB-DL.mkv")).toBe(
      "The World of Love",
    );
    expect(extractDramaName("【我推的孩子】 第1集")).toContain("我推的孩子");

    // 3. CoWatchEngine.bindDramaAlias 递增 publishSeq、保留 lastGridPanels 并记录 deliveryTracker
    const tmp = makeTempDir();
    const cfg = new CoWatchConfig({ dataDir: join(tmp, "cowatch") });
    cfg.ensureDirs();
    const engine = new CoWatchEngine({
      config: cfg,
      seedRecent: false,
      helperBin: "/nonexistent/helper",
      targetWin: null,
      logFn: () => {},
    });
    const priv = engine as unknown as {
      currentDrama: string;
      publishSeq: number;
      lastGridPanels: Array<{ ts: number; progress: string }>;
    };
    priv.currentDrama = "The World of Love";
    priv.lastGridPanels = [{ ts: 1000, progress: "01:23" }];
    const seqBefore = priv.publishSeq;

    const bound = engine.bindDramaAlias("The World of Love", "世界的主人");
    expect(bound).toBe("世界的主人");
    expect(priv.currentDrama).toBe("世界的主人");
    expect(priv.publishSeq).toBeGreaterThan(seqBefore);
    expect(priv.lastGridPanels.length).toBe(1);
    expect(priv.lastGridPanels[0]?.progress).toBe("01:23");
    const aliasMap = (engine as unknown as { dramaAliases: Map<string, string> }).dramaAliases;
    expect(aliasMap.get("theworldoflove")).toBe("世界的主人");

    // 3b. 二次重绑传递改写旧别名（A -> 错绑名 -> 规范名），显式 alias 不误绑无关 episodeTitle，且跨剧名导入不劫持当前活剧名
    engine.episodeTitle = "OtherShow S01E02 2026";
    priv.currentDrama = "Tantara";
    engine.bindDramaAlias("Tantara", "Wrong Auto Match");
    expect(engine.resolveCanonicalDrama("Tantara")).toBe("Wrong Auto Match");
    expect(engine.resolveCanonicalDrama("OtherShow")).toBe("OtherShow");
    const rebound = engine.bindDramaAlias("Wrong Auto Match", "规范中文片名");
    expect(rebound).toBe("规范中文片名");
    expect(priv.currentDrama).toBe("规范中文片名");
    expect((JSON.parse(readFileSync(join(cfg.dataDir, "characters.json"), "utf-8")) as { active_drama?: string }).active_drama).toBe("规范中文片名");
    expect(engine.resolveCanonicalDrama("Tantara")).toBe("规范中文片名");
    expect(engine.resolveCanonicalDrama("Wrong Auto Match")).toBe("规范中文片名");
    expect(engine.resolveCanonicalDrama("OtherShow")).toBe("OtherShow");
    const impOther = engine.importCharacters(
      [{ name: "他剧角色", visual_traits: "长发" }],
      { drama: "无关他剧" },
    );
    expect(impOther.ok).toBe(true);
    expect(priv.currentDrama).toBe("规范中文片名");
    expect(engine.resolveCanonicalDrama("规范中文片名")).toBe("规范中文片名");
    expect(engine.listCharacters("无关他剧").characters).toHaveLength(1);
    const impSame = engine.importCharacters(
      [{ name: "角色甲", visual_traits: "短发" }],
      { drama: "规范中文片名" },
    );
    expect(impSame.ok).toBe(true);
    const pulledAfterImport = engine.pull({ clear: false }) as {
      drama_name?: string;
      characters?: Array<{ name: string }>;
    };
    expect(pulledAfterImport.drama_name).toBe("规范中文片名");
    expect(pulledAfterImport.characters?.map((c) => c.name)).toEqual(["角色甲"]);

    // 4. CinemaActivityPlugin 在 start 时通过 resolveCanonicalDrama 规范化桥接上报的原始剧名，且 bindDramaAlias 支持传递改写并忽略占位标题
    const db = openDatabase(":memory:");
    const clock = new VirtualClock(Date.parse("2026-04-10T12:00:00Z"));
    runMigrations(db, clock.now());
    const events = new EventStore(db, clock);
    const config = await loadOrCreateConfig(tmp, clock.now());
    const switchCalls: Array<{ drama?: string; alias?: string }> = [];
    const plugin = new CinemaActivityPlugin({
      db,
      events,
      clock,
      dataDir: tmp,
      getConfig: () => config,
      getActiveSessionId: () => "sess_canonical",
      allowAutoSpawn: false,
      resolveCanonicalDrama: (raw) => (raw.includes("The World of Love") ? "世界的主人" : null),
      inProcessBridge: createFakeInProcessBridge({
        fetchImpl: (async (input: URL | RequestInfo, init?: RequestInit) => {
          const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
          if (u.pathname === "/health") {
            return new Response(
              JSON.stringify({
                ok: true,
                cowatch: true,
                active_drama: "The World of Love",
                progress: "05:10",
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (u.pathname === "/switch_drama") {
            switchCalls.push(JSON.parse(String(init?.body ?? "{}")) as { drama?: string; alias?: string });
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          if (u.pathname === "/resume" || u.pathname === "/set_audio_rewind" || u.pathname === "/pause") {
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      }),
    });
    const started = await plugin.start();
    expect(started.ok).toBe(true);
    if (started.ok) {
      expect(started.session.title).toBe("世界的主人");
      expect(started.session.metadata.dramaName).toBe("世界的主人");
    }
    await plugin.bindDramaAlias("Tantara", "Wrong Auto Match");
    await plugin.bindDramaAlias("Wrong Auto Match", "规范中文片名");
    const pluginPriv = plugin as unknown as {
      resolveCanonicalDrama: (raw?: string) => string;
      dramaAliasMap: Map<string, string>;
    };
    expect(pluginPriv.resolveCanonicalDrama("Tantara")).toBe("规范中文片名");
    expect(pluginPriv.resolveCanonicalDrama("Wrong Auto Match")).toBe("规范中文片名");
    await plugin.end({ reason: "user_ended" });

    // 占位标题会话下调用 bindDramaAlias 不得污染 dramaAliasMap 或向 /switch_drama 传占位别名
    switchCalls.length = 0;
    const placeholderPlugin = new CinemaActivityPlugin({
      db,
      events,
      clock,
      dataDir: tmp,
      getConfig: () => config,
      getActiveSessionId: () => "sess_placeholder",
      allowAutoSpawn: false,
      inProcessBridge: createFakeInProcessBridge({
        fetchImpl: (async (input: URL | RequestInfo, init?: RequestInit) => {
          const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
          if (u.pathname === "/switch_drama") {
            switchCalls.push(JSON.parse(String(init?.body ?? "{}")) as { drama?: string; alias?: string });
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          if (u.pathname === "/health" || u.pathname === "/resume" || u.pathname === "/set_audio_rewind" || u.pathname === "/pause") {
            return new Response(JSON.stringify({ ok: true, cowatch: true }), { status: 200 });
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      }),
    });
    const placeholderStarted = await placeholderPlugin.start({ title: "视频伴看" });
    expect(placeholderStarted.ok).toBe(true);
    await placeholderPlugin.bindDramaAlias("一起看视频", "规范中文片名");
    const placeholderPriv = placeholderPlugin as unknown as {
      resolveCanonicalDrama: (raw?: string) => string;
      dramaAliasMap: Map<string, string>;
    };
    expect(placeholderPriv.dramaAliasMap.has(normalizeMatchKey("视频伴看"))).toBe(false);
    expect(placeholderPriv.dramaAliasMap.has(normalizeMatchKey("一起看视频"))).toBe(false);
    expect(placeholderPriv.resolveCanonicalDrama("视频伴看")).toBe("视频伴看");
    expect(switchCalls).toEqual([{ drama: "规范中文片名" }]);
    await placeholderPlugin.end({ reason: "user_ended" });
    db.close();
  });

  test("no window detected: never falls back to previous drama for title, subtitles, pack, or character book", async () => {
    // 1. 占位词防护：涵盖「默认剧集」与「视频伴看」
    expect(isPlaceholderCinemaTitle("默认剧集")).toBe(true);
    expect(isPlaceholderCinemaTitle("视频伴看")).toBe(true);
    expect(isPlaceholderCinemaTitle("一起看视频")).toBe(true);

    // 2. 预置上次看过的「旧剧」角色库与 180 秒内的旧 context_pack.json，但没有活窗口
    const tmp = makeTempDir();
    const cwDir = join(tmp, "cowatch");
    const cfg = new CoWatchConfig({ dataDir: cwDir });
    cfg.ensureDirs();
    const book = new CharacterBook({ config: cfg, helperBin: "/nonexistent/helper" });
    const savedChar = book.upsertCharacter({
      name: "旧角色",
      visual_traits: "蓝衬衫",
      drama: "旧剧",
    });
    expect(savedChar.ok).toBe(true);
    book.setActiveDrama("旧剧");
    writeFileSync(
      cfg.packPath,
      JSON.stringify({
        drama_name: "旧剧",
        content_mode: "drama",
        subtitles_timeline: ["[01:02:03] 上次旧台词"],
      }),
      "utf-8",
    );

    const engine = new CoWatchEngine({
      config: cfg,
      helperBin: "/nonexistent/helper",
      targetWin: null,
      logFn: () => {},
    });

    // 构造时不回退「旧剧」，不续接旧字幕，health.has_window=false 且 active_drama/episode_title 为空
    const health = engine.getHealth();
    expect(health.has_window).toBe(false);
    expect(health.active_drama).toBe("");
    expect(health.episode_title).toBe("");
    expect(engine.subtitles).toEqual([]);

    // 角色表、UI 状态、头像、写删改/导入/回看在未显式指定剧名时全部留空或拒绝
    expect(engine.listCharacters()).toEqual({ ok: true, drama: "", characters: [] });
    const uiState = engine.getUiState() as { selected_drama: string; characters: unknown[]; dramas: string[] };
    expect(uiState.selected_drama).toBe("");
    expect(uiState.characters).toEqual([]);
    expect(uiState.dramas).toContain("旧剧");
    expect(engine.resolveAvatarFile("旧角色")).toBeNull();
    expect(engine.saveCharacter({ name: "误写角色", visualTraits: "黑衣" }).ok).toBe(false);
    expect(engine.removeCharacter("旧角色").ok).toBe(false);
    expect(engine.renameCharacter("旧角色", "新名").ok).toBe(false);
    expect(engine.importCharacters([{ name: "误导角色" }]).ok).toBe(false);
    expect(engine.getFrameAt({ secondsAgo: 10 }).ok).toBe(false);
    expect(engine.listCharacters("旧剧").characters).toHaveLength(1);

    // formatContextPack 空剧名/通用标题下不泄露旧剧角色或「默认剧集」
    const emptyPack = formatContextPack({
      episodeTitle: "",
      progress: "",
      subtitles: [],
      keyframes: [],
      gridPath: "",
      dramaName: "",
      charBook: book,
      config: cfg,
      writeDisk: false,
    });
    expect(emptyPack.drama_name).toBe("");
    expect(emptyPack.characters).toEqual([]);
    expect(String(emptyPack.prompt_block)).not.toContain("旧角色");
    expect(String(emptyPack.prompt_block)).not.toContain("默认剧集");

    // 3. CinemaActivityPlugin + 外部桥接回报 has_window=false + 旧剧名时，start/listCharacters/remove/import 均不回退旧剧
    const db = openDatabase(":memory:");
    const clock = new VirtualClock(Date.parse("2026-12-26T06:00:00Z"));
    runMigrations(db, clock.now());
    const events = new EventStore(db, clock);
    const config = await loadOrCreateConfig(tmp, clock.now());
    let hasWindow = false;
    let bridgeDrama = "旧剧";
    let bridgeEp = "旧剧 第9集";
    let bridgeChars = [{ name: "旧角色", drama: "旧剧", has_avatar: false, verified: true }];
    let charQueryCount = 0;

    const plugin = new CinemaActivityPlugin({
      db,
      events,
      clock,
      dataDir: tmp,
      getConfig: () => config,
      getActiveSessionId: () => "sess_nowin",
      allowAutoSpawn: false,
      inProcessBridge: createFakeInProcessBridge({
        fetchImpl: (async (input: URL | RequestInfo) => {
          const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
          if (u.pathname === "/health") {
            return new Response(
              JSON.stringify({
                ok: true,
                cowatch: true,
                has_window: hasWindow,
                active_drama: bridgeDrama,
                episode_title: bridgeEp,
                progress: hasWindow ? "00:10" : "",
                subtitles_buffered: 0,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (u.pathname === "/api/characters") {
            charQueryCount += 1;
            return new Response(
              JSON.stringify({
                ok: true,
                drama: u.searchParams.get("drama") || bridgeDrama,
                characters: bridgeChars,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (u.pathname === "/resume" || u.pathname === "/set_audio_rewind" || u.pathname === "/pause") {
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      }),
    });

    // 会话未开启且无窗口时，listCharacters 返回空且不打 /api/characters
    const beforeStartChars = await plugin.listCharacters();
    expect(beforeStartChars.bridgeOk).toBe(true);
    expect(beforeStartChars.drama).toBe("");
    expect(beforeStartChars.characters).toEqual([]);
    expect(charQueryCount).toBe(0);

    const started = await plugin.start();
    expect(started.ok).toBe(true);
    if (started.ok) {
      expect(started.session.title).toBe("一起看视频");
      expect(started.session.metadata.dramaName).toBeUndefined();
      expect(started.session.metadata.episodeTitle).toBeUndefined();
      expect(started.session.metadata.hasWindow).toBe(false);
    }
    expect(await plugin.listCharacters()).toMatchObject({ bridgeOk: true, drama: "", characters: [] });
    expect((await plugin.removeCharacter("旧角色")).ok).toBe(false);
    expect((await plugin.importCharacters({ items: [{ name: "误导角色" }] })).ok).toBe(false);
    expect(await plugin.proxyCharacterAvatar("旧角色")).toBeNull();

    // 检测到新窗口后，标题与角色表立即切换至「新剧」
    hasWindow = true;
    bridgeDrama = "新剧";
    bridgeEp = "新剧 第1集";
    bridgeChars = [{ name: "新角色", drama: "新剧", has_avatar: false, verified: true }];
    await plugin.harvestRelayIfNeeded();
    const activeAfter = plugin.getActiveSession();
    expect(activeAfter?.title).toBe("新剧");
    expect(activeAfter?.metadata.dramaName).toBe("新剧");
    expect(activeAfter?.metadata.hasWindow).toBe(true);
    const charsAfter = await plugin.listCharacters();
    expect(charsAfter.drama).toBe("新剧");
    expect(charsAfter.characters.map((c) => c.name)).toEqual(["新角色"]);
    expect(charQueryCount).toBe(1);

    await plugin.end({ reason: "user_ended" });

    // 4. 进程内桥接 start() 若首探 has_window=false，会先触发一次 /auto_window 探测
    let autoWindowCalls = 0;
    const fakeBridge = {
      isRunning: () => true,
      startAsync: async () => ({} as CoWatchEngine),
      stop: async () => {},
      readImage: async () => null,
      extractAudioClip: async () => ({ ok: false as const, code: "EMPTY" as const, error: "empty" }),
      requestJson: async <T>(_method: "GET" | "POST", relPath: string) => {
        if (relPath === "/health") {
          const detected = autoWindowCalls > 0;
          return {
            ok: true as const,
            data: {
              ok: true,
              cowatch: true,
              has_window: detected,
              active_drama: detected ? "首探新剧" : "",
              episode_title: detected ? "首探新剧 第1集" : "",
            } as T,
          };
        }
        if (relPath === "/auto_window") {
          autoWindowCalls += 1;
          return {
            ok: true as const,
            data: { success: true, active_drama: "首探新剧" } as T,
          };
        }
        return { ok: true as const, data: { ok: true } as T };
      },
    } as unknown as InProcessCoWatchBridge;

    const inProcPlugin = new CinemaActivityPlugin({
      db,
      events,
      clock,
      dataDir: tmp,
      getConfig: () => config,
      getActiveSessionId: () => "sess_inproc",
      inProcessBridge: fakeBridge,
      allowAutoSpawn: true,
    });
    const inProcStarted = await inProcPlugin.start();
    expect(inProcStarted.ok).toBe(true);
    expect(autoWindowCalls).toBe(1);
    if (inProcStarted.ok) {
      expect(inProcStarted.session.title).toBe("首探新剧");
      expect(inProcStarted.session.metadata.hasWindow).toBe(true);
    }
    await inProcPlugin.end({ reason: "user_ended" });
    db.close();
  });

  test("review regressions: closing window in-process hides stale cast, clears stale progress, and aborts bridgeJson on timeout", async () => {
    const tmp = makeTempDir();
    const db = openDatabase(":memory:");
    const clock = new VirtualClock(Date.parse("2026-12-26T06:00:00Z"));
    runMigrations(db, clock.now());
    const events = new EventStore(db, clock);
    const config = await loadOrCreateConfig(tmp, clock.now());
    const media = new MediaStore(db, tmp);

    const cwDir = join(tmp, "cowatch");
    const cfg = new CoWatchConfig({ dataDir: cwDir });
    cfg.ensureDirs();
    const fakeHelper = join(tmp, "fake_helper.sh");
    writeFileSync(fakeHelper, "#!/bin/sh\necho '{\"windows\":[]}'\n", { mode: 0o755 });

    const engine = new CoWatchEngine({
      config: cfg,
      helperBin: fakeHelper,
      targetWin: { window_id: 1, owner: "IINA", title: "测试剧 第1集" },
      seedRecent: false,
      logFn: () => {},
    });
    engine.charBook.upsertCharacter({
      name: "角色甲",
      visual_traits: "黑外套",
      drama: "测试剧",
    });

    const bridge = new InProcessCoWatchBridge({ engine });
    engine.running = true;

    const plugin = new CinemaActivityPlugin({
      db,
      events,
      clock,
      media,
      dataDir: tmp,
      getConfig: () => config,
      getActiveSessionId: () => "sess-review-1",
      inProcessBridge: bridge,
      allowAutoSpawn: true,
    });

    const started = await plugin.start();
    expect(started.ok).toBe(true);

    // 1. 模拟运行中关窗：targetWin = null，但 engine.currentDrama 仍保留「测试剧」缓冲
    engine.targetWin = null;
    const listedAfterClose = await plugin.listCharacters();
    expect(listedAfterClose.bridgeOk).toBe(true);
    expect(listedAfterClose.drama).toBe("");
    expect(listedAfterClose.characters).toEqual([]);

    // 2. syncBridgeHealthIntoSession 在 has_window=false 时清空旧集数/进度
    const active = plugin.getActiveSession()!;
    const cleared = (plugin as unknown as {
      syncBridgeHealthIntoSession: (
        s: typeof active,
        b: { configured: boolean; reachable: boolean; managedByServer: boolean; health: Record<string, unknown> },
      ) => typeof active | null;
    }).syncBridgeHealthIntoSession(active, {
      configured: true,
      reachable: true,
      managedByServer: true,
      health: {
        ok: true,
        has_window: false,
        active_drama: "测试剧",
        episode_title: "测试剧 第1集",
        progress: "00:12:34 / 00:45:00",
      },
    });
    expect(cleared?.metadata.episodeTitle).toBeUndefined();
    expect(cleared?.metadata.progress).toBeUndefined();
    expect(cleared?.metadata.positionSec).toBeUndefined();

    // 3. bridgeJson 超时联动 AbortSignal 传入 inProcessBridge.requestJson
    let receivedSignal: AbortSignal | undefined;
    const origRequestJson = bridge.requestJson.bind(bridge);
    bridge.requestJson = async (method, relPath, params, body, sig) => {
      if (relPath === "/slow_probe") {
        receivedSignal = sig;
        await Bun.sleep(250);
        return { ok: false as const, error: "slow" };
      }
      return origRequestJson(method, relPath, params, body, sig);
    };
    const timeoutRes = await (plugin as unknown as {
      bridgeJson: (
        m: "GET" | "POST",
        p: string,
        q?: Record<string, string>,
        s?: AbortSignal,
        t?: number,
      ) => Promise<{ ok: boolean }>;
    }).bridgeJson("GET", "/slow_probe", undefined, undefined, 100);
    expect(timeoutRes.ok).toBe(false);
    expect(receivedSignal?.aborted).toBe(true);

    bridge.requestJson = origRequestJson;
    await plugin.end({ reason: "user_ended" });
    db.close();
  });

  test("SCStream notices are logged on both fast_noop and full frames, and recovery re-logs SCK active", async () => {
    const tmp = makeTempDir();
    const fakeHelper = join(tmp, "fake_helper");
    writeFileSync(fakeHelper, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeHelper, 0o755);

    const cfg = CoWatchConfig.fromEnv({ dataDir: tmp, helperBinOverride: fakeHelper });
    const logs: string[] = [];
    const initialWin: WindowInfo = {
      window_id: 4242,
      owner: "IINA",
      title: "Test.Movie.2026.mkv",
      on_screen: true,
    };
    const engine = new CoWatchEngine({
      config: cfg,
      helperBin: fakeHelper,
      forceCapture: true,
      seedRecent: false,
      targetWin: initialWin,
      logFn: (m) => logs.push(m),
    });

    const responses: Array<Record<string, unknown>> = [
      {
        ok: true,
        capture_source: "sck_stream",
        on_screen: true,
        episode_title: "Test Movie",
        subtitles: [],
        scene_texts: [],
      },
      {
        ok: true,
        fast_noop: true,
        capture_source: "sck_stream",
        on_screen: true,
        sck_notices: ["⚠️ ScreenCaptureKit 常驻流中断（test），正在尝试恢复"],
      },
      {
        ok: true,
        capture_source: "screencapture",
        on_screen: true,
        episode_title: "Test Movie",
        subtitles: [],
        scene_texts: [],
        sck_notices: ["⚠️ 检测到 ScreenCaptureKit 流连续 2 次画面滞后，暂退回截图兜底 30 秒后自动恢复"],
      },
      {
        ok: true,
        capture_source: "sck_stream",
        on_screen: true,
        episode_title: "Test Movie",
        subtitles: [],
        scene_texts: [],
        sck_notices: ["ℹ️ ScreenCaptureKit 冷却结束，正在尝试恢复常驻流"],
      },
      {
        error: "未找到 ID 为 4242 的窗口，可能已关闭",
      },
      {
        ok: true,
        capture_source: "sck_stream",
        on_screen: true,
        episode_title: "Test Movie",
        subtitles: [],
        scene_texts: [],
      },
    ];
    let idx = 0;
    let doneCount = 0;
    (engine.windowTracker as unknown as { ensureWindowAsync: () => [WindowInfo | null, null] }).ensureWindowAsync =
      () => [initialWin, null];
    (engine.helperDaemon as unknown as { request: () => Promise<Record<string, unknown> | null> }).request =
      async () => {
        if (idx >= responses.length) {
          doneCount = responses.length;
          engine.running = false;
          return null;
        }
        const res = responses[idx]!;
        idx += 1;
        return res;
      };

    engine.start();
    const deadline = Date.now() + 5000;
    while (doneCount < responses.length && Date.now() < deadline) {
      await Bun.sleep(40);
    }
    await engine.stop();

    expect(idx).toBe(responses.length);
    expect(logs.filter((l) => l.includes("已启用 ScreenCaptureKit 常驻流")).length).toBe(3);
    expect(logs.some((l) => l.includes("常驻流中断（test）"))).toBe(true);
    expect(logs.some((l) => l.includes("暂退回截图兜底 30 秒后自动恢复"))).toBe(true);
    expect(logs.some((l) => l.includes("冷却结束，正在尝试恢复常驻流"))).toBe(true);
  });

  test("stop() 中断 helperDaemon.request() 后不再补跑 captureViaOneshot()", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cowatch-stop-no-oneshot-"));
    const cfg = CoWatchConfig.fromEnv({ dataDir: tmp });
    const fakeHelper = join(tmp, "fake_helper");
    writeFileSync(fakeHelper, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeHelper, 0o755);
    const engine = new CoWatchEngine({
      config: cfg,
      helperBin: fakeHelper,
      forceCapture: true,
      seedRecent: false,
      targetWin: null,
    });
    const initialWin: WindowInfo = {
      window_id: 5151,
      owner: "IINA",
      title: "Stop Guard Movie",
      width: 1280,
      height: 720,
      on_screen: true,
      minimized: false,
      is_video: true,
      owner_match: true,
      z_index: 1,
    };
    let oneshotCalls = 0;
    let releaseReq!: () => void;
    let reqStarted!: () => void;
    const reqStartedPromise = new Promise<void>((resolve) => {
      reqStarted = resolve;
    });
    (engine.windowTracker as unknown as { ensureWindowAsync: () => [WindowInfo | null, null] }).ensureWindowAsync =
      () => [initialWin, null];
    (engine.helperDaemon as unknown as { request: () => Promise<Record<string, unknown> | null> }).request =
      async () => {
        reqStarted();
        await new Promise<void>((resolve) => {
          releaseReq = resolve;
        });
        return null;
      };
    (engine as unknown as { captureViaOneshot: () => Promise<null> }).captureViaOneshot =
      async () => {
        oneshotCalls += 1;
        return null;
      };

    try {
      engine.start();
      await reqStartedPromise;
      const stopPromise = engine.stop();
      releaseReq();
      await stopPromise;

      expect(oneshotCalls).toBe(0);
    } finally {
      releaseReq?.();
      await engine.stop().catch(() => {});
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("scene-anchor priority selection, 2-image dynamic grid splitting, and health rhythm metrics", () => {
    const tmp = makeTempDir();
    try {
      // 1. 场景锚点优先保底：12 个 scene_cut + 10 个 fallback，选 18 帧时必须保住全部 12 个新场景
      const mixedKfs = Array.from({ length: 22 }, (_, i) => ({
        path: join(tmp, `kf_${i}.jpg`),
        wall_ts: 1000 + i * 3,
        progress: `00:${String(Math.floor((i * 3) / 60)).padStart(2, "0")}:${String((i * 3) % 60).padStart(2, "0")}`,
        event_type: i < 12 ? "scene_cut" : "fallback",
        reason: i < 12 ? "镜头切换" : "画面动作抽帧",
        diff: i < 12 ? 0.65 : 0.15,
      }));
      const selected = selectKeyframesForGrid(mixedKfs, 18);
      expect(selected.length).toBe(18);
      const keptScenes = selected.filter((k) => k.event_type === "scene_cut");
      expect(keptScenes.length).toBe(12);

      // 2. 动态多格模式（maxPanels > 4）：只切了 2 个新场景就返回 2 帧，不拿旧帧硬凑
      const unpulled2 = mixedKfs.slice(0, 2);
      const exact2 = getGridKeyframes(mixedKfs, unpulled2, { maxPanels: 18 });
      expect(exact2.length).toBe(2);

      // 3. 12 帧调用原生 cowatch_helper 生成 2 张动态拼图（图一 3x3=1440x810，图二 2x2=960x540）
      // 1x1 合法最小灰度 JPEG
      const tinyJpg = Buffer.from(
        "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
        "base64",
      );
      const realFrames = mixedKfs.slice(0, 12);
      for (const kf of realFrames) {
        writeFileSync(kf.path, tinyJpg);
      }
      const cfg = CoWatchConfig.fromEnv({ dataDir: tmp });
      cfg.ensureDirs();
      const helperBin = ensureCompiled(cfg);
      const grids = buildDynamicGrids(realFrames, {
        dramaName: "",
        saveSnapshot: true,
        preselected: true,
        config: cfg,
        helperBin,
      });
      expect(grids.length).toBe(2);
      expect(existsSync(grids[0]!)).toBe(true);
      expect(existsSync(grids[1]!)).toBe(true);

      const readJpegSize = (p: string): { w: number; h: number } | null => {
        const buf = readFileSync(p);
        let i = 2;
        while (i + 9 < buf.length) {
          if (buf[i] !== 0xff) {
            i += 1;
            continue;
          }
          const marker = buf[i + 1]!;
          const len = buf.readUInt16BE(i + 2);
          if (marker === 0xc0 || marker === 0xc2) {
            return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
          }
          i += 2 + len;
        }
        return null;
      };
      expect(readJpegSize(grids[0]!)).toEqual({ w: 1440, h: 810 });
      expect(readJpegSize(grids[1]!)).toEqual({ w: 960, h: 540 });

      // 4. CoWatchEngine.getHealth() 未出图前 grid_count 为 0，透出未拉取帧与节奏信号，pull({clear:true}) 后归零并复位空过渡态
      const eng = new CoWatchEngine({ config: cfg, helperBin, seedRecent: false, targetWin: null });
      expect(eng.getHealth().grid_count).toBe(0);
      eng.keyframes.push(...realFrames);
      eng.unpulledKeyframes.push(...realFrames);
      eng.lastKfIsEmptyTransition = true;
      const hBefore = eng.getHealth();
      expect(hBefore.unpulled_keyframes).toBe(12);
      expect(hBefore.unpulled_scene_frames).toBe(12);
      const pack = eng.pull({ clear: true }) as { grid_image_paths?: string[]; grid_panels?: unknown[] };
      expect(pack.grid_image_paths?.length).toBe(2);
      expect(pack.grid_panels?.length).toBe(12);
      expect(eng.lastKfIsEmptyTransition).toBe(false);
      expect(eng.resolveGridFile(0)).toBeTruthy();
      expect(eng.resolveGridFile(1)).toBeTruthy();

      // P1-2: 刚 pull 清空只新抓 1 帧时，正反打去重参考窗仍保留完整 8 帧，绝不退化成 1 帧
      const winRefAfterPull = resolveWindowRefMap(eng.keyframes, [realFrames[0]!]);
      expect(Object.keys(winRefAfterPull).length).toBe(8);
      const hAfter = eng.getHealth();
      expect(hAfter.unpulled_keyframes).toBe(0);
      expect(hAfter.grid_count).toBe(2);
      expect(hAfter.panels_count).toBe(12);

      // 5. P2-3: bindDramaAlias 保留全部 12 帧与双图路径，绝不裁回 4 格
      eng.currentDrama = "Raw.Movie.2026";
      eng.bindDramaAlias("Raw.Movie.2026", "规范电影名");
      const boundPack = JSON.parse(readFileSync(cfg.packPath, "utf-8")) as {
        grid_image_paths?: string[];
        grid_panels?: unknown[];
      };
      expect(boundPack.grid_image_paths?.length).toBe(2);
      expect(boundPack.grid_panels?.length).toBe(12);

      // 6. P1-1: resetContext 清理磁盘 secondaryGridPath，且单图态 resolveGridFile(1) 绝不回退读残留旧图 2
      expect(existsSync(cfg.secondaryGridPath)).toBe(true);
      eng.resetContext("下一部新剧");
      expect(existsSync(cfg.secondaryGridPath)).toBe(false);
      expect(eng.resolveGridFile(1)).toBeNull();
      // 即使外部意外留下一个孤立 secondaryGridPath，当前单图态 resolveGridFile(1) 仍返回 null
      writeFileSync(cfg.secondaryGridPath, tinyJpg);
      eng.keyframes.push(...realFrames.slice(0, 3));
      eng.unpulledKeyframes.push(...realFrames.slice(0, 3));
      eng.pull({ clear: true });
      expect(eng.resolveGridFile(1)).toBeNull();

      // 7. P1-1: buildDynamicGrids 首图失败时不把图 2 前移顶替图 1，并清理残留图 2
      writeFileSync(cfg.secondaryGridPath, tinyJpg);
      const failFirstHelper = join(tmp, "fail_first_helper.sh");
      writeFileSync(
        failFirstHelper,
        `#!/bin/sh\nif [ "$2" = "${cfg.gridPath}" ]; then exit 1; fi\ncp "${realFrames[0]!.path}" "$2"\nexit 0\n`,
      );
      chmodSync(failFirstHelper, 0o755);
      const brokenGrids = buildDynamicGrids(realFrames, {
        dramaName: "",
        saveSnapshot: false,
        preselected: true,
        config: cfg,
        helperBin: failFirstHelper,
      });
      expect(brokenGrids).toEqual([]);
      expect(existsSync(cfg.secondaryGridPath)).toBe(false);

      // 8. P2-5: 综艺说话人延续与 Rev2 阈值（0.62）对齐：同机位微动 0.50 不提前断开说话人
      const vTracker = new VarietySpeakerTracker();
      const [firstSub] = vTracker.normalizeSubtitle("嘉宾甲：这事挺有意思", { nowT: 100 });
      expect(firstSub).toBe("嘉宾甲：这事挺有意思");
      const [contSub, contSpk] = vTracker.normalizeSubtitle("后面还有反转呢", {
        nowT: 102,
        isSceneChange: false,
        visualDiff: 0.5,
      });
      expect(contSpk).toBe("嘉宾甲");
      expect(contSub).toBe("嘉宾甲：后面还有反转呢");

      // 9. P3: 重复画面字卡锚点按 normSceneTextKey 去重，不重复占用配额
      const dupTextKfs = [
        { path: join(tmp, "t1.jpg"), wall_ts: 1, event_type: "scene_text", scene_text: "三年后" },
        { path: join(tmp, "t2.jpg"), wall_ts: 2, event_type: "scene_text", scene_text: "三年后" },
        { path: join(tmp, "s1.jpg"), wall_ts: 3, event_type: "scene_cut", reason: "镜头切换" },
        { path: join(tmp, "s2.jpg"), wall_ts: 4, event_type: "scene_cut", reason: "镜头切换" },
        { path: join(tmp, "s3.jpg"), wall_ts: 5, event_type: "scene_cut", reason: "镜头切换" },
      ];
      const dedupSel = selectKeyframesForGrid(dupTextKfs, 4);
      expect(dedupSel.filter((k) => k.event_type === "scene_text").length).toBe(1);
      expect(dedupSel.filter((k) => k.event_type === "scene_cut").length).toBe(3);

      // 10. 废过渡帧过滤 + 景别特写 + 长镜头表情采样回归
      const subsBuf: SubtitleRecord[] = [];
      // (a) 无人脸纯空镜 2s 内不连抓（需 >= 4.5s），有人脸特写 2s 快切照抓不误
      const emptySkip = evaluateCaptureStep({
        data: { is_scene_change: true, visual_diff: 0.9, subtitles: [], face_summary: "" },
        nowStr: "00:16:26",
        nowT: 102,
        progress: "00:16:26",
        epTitle: "测试电影",
        isPaused: false,
        lastSubtitle: "",
        lastSceneText: "",
        lastKfTime: 100,
        lastKfFaceCtx: "",
        lastKfIsEmptyTransition: false,
        subtitlesBuf: subsBuf,
        contentMode: "drama",
      });
      expect(emptySkip.trigger_reason).toBeNull();

      const faceCut = evaluateCaptureStep({
        data: { is_scene_change: true, visual_diff: 0.9, subtitles: [], face_summary: "单人特写(中)" },
        nowStr: "00:16:26",
        nowT: 102,
        progress: "00:16:26",
        epTitle: "测试电影",
        isPaused: false,
        lastSubtitle: "",
        lastSceneText: "",
        lastKfTime: 100,
        lastKfFaceCtx: "",
        lastKfIsEmptyTransition: false,
        subtitlesBuf: subsBuf,
        contentMode: "drama",
      });
      expect(faceCut.trigger_kind).toBe("scene_cut");

      // (b) 刚抓完无人脸过渡帧后 2s 内同镜头落定清晰人脸：触发 replace_last_keyframe 顶替过渡帧；
      //     但若是「人脸 → 高突变无字证物特写(0.92) → 大幅切回人物惊恐脸」视线三连剪，证物放行且绝不被顶替
      const replaceStep = evaluateCaptureStep({
        data: { is_scene_change: false, visual_diff: 0.35, subtitles: [], face_summary: "双人同框" },
        nowStr: "00:15:23",
        nowT: 202,
        progress: "00:15:23",
        epTitle: "测试电影",
        isPaused: false,
        lastSubtitle: "",
        lastSceneText: "",
        lastKfTime: 200,
        lastKfFaceCtx: "",
        lastKfIsEmptyTransition: true,
        subtitlesBuf: subsBuf,
        contentMode: "drama",
      });
      expect(replaceStep.trigger_kind).toBe("scene_cut");
      expect(replaceStep.replace_last_keyframe).toBe(true);

      const insertProp = evaluateCaptureStep({
        data: { is_scene_change: true, visual_diff: 0.92, subtitles: [], face_summary: "" },
        nowStr: "00:22:02",
        nowT: 252,
        progress: "00:22:02",
        epTitle: "测试电影",
        isPaused: false,
        lastSubtitle: "",
        lastSceneText: "",
        lastKfTime: 250,
        lastKfFaceCtx: "单人特写(中)",
        lastKfIsEmptyTransition: false,
        subtitlesBuf: subsBuf,
        contentMode: "drama",
      });
      expect(insertProp.trigger_kind).toBe("scene_cut");

      const reactFaceAfterProp = evaluateCaptureStep({
        data: { is_scene_change: true, visual_diff: 0.9, subtitles: [], face_summary: "单人特写(中)" },
        nowStr: "00:22:04",
        nowT: 254,
        progress: "00:22:04",
        epTitle: "测试电影",
        isPaused: false,
        lastSubtitle: "",
        lastSceneText: "",
        lastKfTime: 252,
        lastKfFaceCtx: "",
        lastKfIsEmptyTransition: true,
        subtitlesBuf: subsBuf,
        contentMode: "drama",
      });
      expect(reactFaceAfterProp.trigger_kind).toBe("scene_cut");
      expect(reactFaceAfterProp.replace_last_keyframe).toBeUndefined();

      // (c) 同机位长对话：20s 无景别变化不重复刷屏；景别推近单人特写 5s 立即抓拍；同档位满 50s 补采 1 张表情帧
      const midSkip = evaluateCaptureStep({
        data: { is_scene_change: false, visual_diff: 0.38, subtitles: ["还在聊"], authoritative_subtitle: true, face_summary: "双人同框" },
        nowStr: "00:16:00",
        nowT: 320,
        progress: "00:16:00",
        epTitle: "测试电影",
        isPaused: false,
        lastSubtitle: "上一句",
        lastSceneText: "",
        lastKfTime: 300,
        lastKfFaceCtx: "双人同框",
        lastKfIsEmptyTransition: false,
        subtitlesBuf: subsBuf,
        contentMode: "drama",
      });
      expect(midSkip.trigger_reason).toBeNull();

      const closeupStep = evaluateCaptureStep({
        data: { is_scene_change: false, visual_diff: 0.4, subtitles: ["表情变了"], authoritative_subtitle: true, face_summary: "单人特写(左)" },
        nowStr: "00:16:05",
        nowT: 325,
        progress: "00:16:05",
        epTitle: "测试电影",
        isPaused: false,
        lastSubtitle: "还在聊",
        lastSceneText: "",
        lastKfTime: 320,
        lastKfFaceCtx: "双人同框",
        lastKfIsEmptyTransition: false,
        subtitlesBuf: subsBuf,
        contentMode: "drama",
      });
      expect(closeupStep.trigger_kind).toBe("face_sample");

      const longSample = evaluateCaptureStep({
        data: { is_scene_change: false, visual_diff: 0.35, subtitles: ["聊了一分钟"], authoritative_subtitle: true, face_summary: "双人同框" },
        nowStr: "00:16:52",
        nowT: 352,
        progress: "00:16:52",
        epTitle: "测试电影",
        isPaused: false,
        lastSubtitle: "表情变了",
        lastSceneText: "",
        lastKfTime: 300,
        lastKfFaceCtx: "双人同框",
        lastKfIsEmptyTransition: false,
        subtitlesBuf: subsBuf,
        contentMode: "drama",
      });
      expect(longSample.trigger_kind).toBe("face_sample");

      // (d) P2-7: 正反打切回旧机位（isWindowRevisit=true）即便人脸档位变化，也不每 4s 误刷 face_sample
      const revisitFaceSkip = evaluateCaptureStep({
        data: {
          is_scene_change: false,
          visual_diff: 0.4,
          min_window_diff: 0.3,
          matched_window_label: "#1",
          subtitles: [],
          face_summary: "单人特写(左)",
        },
        nowStr: "00:17:00",
        nowT: 360,
        progress: "00:17:00",
        epTitle: "测试电影",
        isPaused: false,
        lastSubtitle: "聊了一分钟",
        lastSceneText: "",
        lastKfTime: 352,
        lastKfFaceCtx: "双人同框",
        lastKfIsEmptyTransition: false,
        subtitlesBuf: subsBuf,
        windowRefMap: { "#1": realFrames[0]!.path },
        contentMode: "drama",
      });
      expect(revisitFaceSkip.is_window_revisit).toBe(true);
      expect(revisitFaceSkip.trigger_reason).toBeNull();

      // (e) P2-6: macOS 13 Rev1（fp_revision=1）下 min_window_diff=0.35 (>0.20) 不误判为切回旧机位
      const rev1Step = evaluateCaptureStep({
        data: {
          fp_revision: 1,
          is_scene_change: true,
          visual_diff: 0.55,
          min_window_diff: 0.35,
          matched_window_label: "#1",
          subtitles: [],
          face_summary: "单人特写(中)",
        },
        nowStr: "00:17:10",
        nowT: 370,
        progress: "00:17:10",
        epTitle: "测试电影",
        isPaused: false,
        lastSubtitle: "",
        lastSceneText: "",
        lastKfTime: 360,
        lastKfFaceCtx: "",
        lastKfIsEmptyTransition: false,
        subtitlesBuf: subsBuf,
        windowRefMap: { "#1": realFrames[0]!.path },
        contentMode: "drama",
      });
      expect(rev1Step.is_window_revisit).toBe(false);
      expect(rev1Step.trigger_kind).toBe("scene_cut");

      // (f) removeFrameFromIndex 精准移除被顶替的过渡帧索引而不误删相邻帧
      const keptKf = realFrames[0]!;
      const replacedKf = realFrames[1]!;
      appendFrameIndex(keptKf, "测试电影", cfg);
      appendFrameIndex(replacedKf, "测试电影", cfg);
      expect(loadFrameIndex("测试电影", cfg).map((f) => f.path)).toEqual([
        keptKf.path,
        replacedKf.path,
      ]);
      removeFrameFromIndex(replacedKf.path, "测试电影", cfg);
      expect(loadFrameIndex("测试电影", cfg).map((f) => f.path)).toEqual([keptKf.path]);

      // (g) 拼图失败时 pull({ clear: true }) 同步清空 lastGridOut 与 lastGridOuts，resolveGridFile(0) 与 grid_count 不泄漏旧图 1
      const failAllHelper = join(tmp, "fail_all_helper.sh");
      writeFileSync(failAllHelper, "#!/bin/sh\nexit 1\n");
      chmodSync(failAllHelper, 0o755);
      writeFileSync(cfg.gridPath, tinyJpg);
      const failEng = new CoWatchEngine({
        config: cfg,
        helperBin: failAllHelper,
        seedRecent: false,
        targetWin: null,
      });
      failEng.lastGridOut = cfg.gridPath;
      failEng.lastGridOuts = [cfg.gridPath];
      failEng.keyframes.push(...realFrames.slice(0, 2));
      failEng.unpulledKeyframes.push(...realFrames.slice(0, 2));
      const failedPack = failEng.pull({ clear: true }) as { grid_image_paths?: string[] };
      expect(failedPack.grid_image_paths).toEqual([]);
      expect(failEng.lastGridOut).toBe("");
      expect(failEng.lastGridOuts).toEqual([]);
      expect(failEng.resolveGridFile(0)).toBeNull();
      expect(failEng.getHealth().grid_count).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
