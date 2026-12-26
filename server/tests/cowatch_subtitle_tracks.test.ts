import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LocalSubtitleTrackManager,
  parseAss,
  parseSrtOrVtt,
  parseSubtitleText,
} from "../src/extensions/cinema/cowatch/subtitle_tracks.js";
import {
  type SubtitleRecord,
  evaluateCaptureStep,
  formatContextPack,
} from "../src/extensions/cinema/cowatch/timeline.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = mkdtempSync(join(tmpdir(), "psyber-subtrack-test-"));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("cowatch authoritative subtitle tracks", () => {
  test("parses SRT and WebVTT with tags, multiline dialogue, and BOM", () => {
    const srt = [
      "\uFEFF1",
      "00:01:20,372 --> 00:01:23,082",
      "<i>你们好！</i>要去哪里玩？",
      "",
      "2",
      "00:01:23,083 --> 00:01:23,917",
      "是的",
      "",
      "3",
      "00:01:27,379 --> 00:01:28,505",
      "大老远地来了",
      "都不进去？",
    ].join("\r\n");

    const cues = parseSrtOrVtt(srt);
    expect(cues).toHaveLength(3);
    expect(cues[0]!.text).toBe("你们好！要去哪里玩？");
    expect(cues[0]!.startSec).toBeCloseTo(80.372, 3);
    expect(cues[1]!.text).toBe("是的");
    expect(cues[2]!.text).toBe("大老远地来了 都不进去？");

    const vtt = [
      "WEBVTT",
      "",
      "NOTE synthetic comment",
      "",
      "01:05.500 --> 01:07.250 align:center",
      "{\\an8}去哪里玩？",
    ].join("\n");
    const vttCues = parseSubtitleText(vtt, "vtt");
    expect(vttCues).toHaveLength(1);
    expect(vttCues[0]!.startSec).toBeCloseTo(65.5, 3);
    expect(vttCues[0]!.text).toBe("去哪里玩？");
  });

  test("parses ASS dialogue, strips override tags, and skips vector drawings", () => {
    const ass = [
      "[Script Info]",
      "Title: Synthetic Sample",
      "",
      "[Events]",
      "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
      "Dialogue: 0,0:00:10.50,0:00:12.00,Default,,0,0,0,,{\\pos(640,50)}你好，世界\\N第二行",
      "Dialogue: 0,0:00:11.00,0:00:13.00,Drawing,,0,0,0,,{\\p1}m 0 0 l 100 0 100 100{\\p0}",
      "Dialogue: 0,0:00:15.25,0:00:16.80,Default,,0,0,0,,Wait, keep commas, please!",
    ].join("\n");

    const cues = parseAss(ass);
    expect(cues).toHaveLength(2);
    expect(cues[0]!.startSec).toBeCloseTo(10.5, 2);
    expect(cues[0]!.text).toBe("你好，世界 第二行");
    expect(cues[1]!.text).toBe("Wait, keep commas, please!");
  });

  test("sweeps short sub-second cues without missing any and never spoils future cues", async () => {
    const sampleCues = parseSrtOrVtt(
      [
        "1",
        "00:01:20,372 --> 00:01:23,082",
        "你们好！要去哪里玩？",
        "",
        "2",
        "00:01:23,083 --> 00:01:23,917",
        "是的",
        "",
        "3",
        "00:01:24,200 --> 00:01:25,000",
        "铁子",
        "",
        "4",
        "00:01:27,379 --> 00:01:28,505",
        "去哪里玩？",
      ].join("\n"),
    );

    let resolveExtract!: (val: typeof sampleCues) => void;
    const extractPromise = new Promise<typeof sampleCues>((resolve) => {
      resolveExtract = resolve;
    });

    const mgr = new LocalSubtitleTrackManager({
      extractorFn: () => extractPromise,
    });

    const baseIpc = {
      duration: 9990,
      is_paused: false,
      path: "/tmp/synthetic_movie.mkv",
      sub_delay: 0,
      active_sub_track: {
        id: 30,
        ff_index: 32,
        codec: "subrip",
        lang: "zho",
        title: "简体中文",
        external: false,
        external_filename: "",
      },
    };

    // 1. 抽轨中：先走 ipc_live 权威实时台词
    const r1 = mgr.poll({ ...baseIpc, time_pos: 81.5, sub_text: "你们好！要去哪里玩？" });
    expect(r1.authoritative).toBe(true);
    expect(r1.mode).toBe("ipc_live");
    expect(r1.cues.map((c) => c.text)).toEqual(["你们好！要去哪里玩？"]);

    // 2. 抽轨完成，下一拍 time_pos 跳到 85.2s（跨越了「是的」和「铁子」两句短台词）
    resolveExtract(sampleCues);
    await Bun.sleep(10);

    const r2 = mgr.poll({ ...baseIpc, time_pos: 85.2, sub_text: "" });
    expect(r2.authoritative).toBe(true);
    expect(r2.mode).toBe("srt_cache");
    // 不重复发「你们好！要去哪里玩？」，不漏掉「是的」「铁子」，且绝不提前剧透 87.379s 的「去哪里玩？」
    expect(r2.cues.map((c) => c.text)).toEqual(["是的", "铁子"]);
    expect(r2.cues[0]!.progress).toBe("00:01:23 / 02:46:30");

    // 3. 继续推进到 87.6s -> 才放出「去哪里玩？」
    const r3 = mgr.poll({ ...baseIpc, time_pos: 87.6, sub_text: "去哪里玩？" });
    expect(r3.cues.map((c) => c.text)).toEqual(["去哪里玩？"]);

    // 4. 同一句仍在屏幕上（88.0s）不重复吐出
    const r4 = mgr.poll({ ...baseIpc, time_pos: 88.0, sub_text: "去哪里玩？" });
    expect(r4.cues).toHaveLength(0);
  });

  test("handles sub_delay, forward seek without dumping skipped lines, rewind, and paused seek", async () => {
    const sampleCues = parseSrtOrVtt(
      [
        "1",
        "00:00:10,000 --> 00:00:12,000",
        "第一句",
        "",
        "2",
        "00:01:00,000 --> 00:01:02,000",
        "被快进跳过的台词",
        "",
        "3",
        "00:03:00,000 --> 00:03:03,000",
        "快进落点台词",
      ].join("\n"),
    );

    const mgr = new LocalSubtitleTrackManager({
      extractorFn: async () => sampleCues,
    });
    const baseIpc = {
      duration: 600,
      is_paused: false,
      path: "/tmp/synthetic_seek.mkv",
      active_sub_track: { id: 1, ff_index: 2, codec: "subrip", external: false },
    };

    // 触发异步加载并等待就绪
    mgr.poll({ ...baseIpc, time_pos: 5.0, sub_delay: 0, sub_text: "" });
    await Bun.sleep(10);

    // sub_delay = +2.0s 表示字幕晚 2 秒出现，所以 10s 的台词在 video time 12.2s 时才出现
    const beforeDelay = mgr.poll({ ...baseIpc, time_pos: 11.0, sub_delay: 2.0, sub_text: "" });
    expect(beforeDelay.cues).toHaveLength(0);
    const afterDelay = mgr.poll({ ...baseIpc, time_pos: 12.2, sub_delay: 2.0, sub_text: "" });
    expect(afterDelay.cues.map((c) => c.text)).toEqual(["第一句"]);
    expect(afterDelay.cues[0]!.progress).toBe("00:00:12 / 00:10:00");

    // 大跨度快进到 181s（跳过 60s 的台词）-> 只吐落点台词，绝不倾倒跳过区间
    const seekFwd = mgr.poll({ ...baseIpc, time_pos: 181.0, sub_delay: 0, sub_text: "" });
    expect(seekFwd.cues.map((c) => c.text)).toEqual(["快进落点台词"]);

    // 暂停状态下拖动回到 10.5s -> 暂停期间不吐词且重置游标；恢复播放时只从 10.5s 往前
    const pausedSeek = mgr.poll(
      { ...baseIpc, time_pos: 10.5, sub_delay: 0, is_paused: true, sub_text: "" },
      { isPaused: true },
    );
    expect(pausedSeek.cues).toHaveLength(0);
    const resumed = mgr.poll({ ...baseIpc, time_pos: 11.0, sub_delay: 0, is_paused: false, sub_text: "" });
    expect(resumed.cues.map((c) => c.text)).toEqual(["第一句"]);
  });

  test("reads external UTF-16LE srt file directly and falls back to OCR for bitmap/hardsub/no-IPC", async () => {
    const dir = makeTmpDir();
    const srtPath = join(dir, "external_sub.srt");
    const content = "1\n00:00:05,000 --> 00:00:08,000\n外挂字幕测试\n";
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(content, "utf16le")]);
    writeFileSync(srtPath, utf16);

    const mgr = new LocalSubtitleTrackManager();

    // 1. 无 IPC -> OCR 回退
    expect(mgr.poll(undefined).authoritative).toBe(false);

    // 2. 硬字幕（无选中字幕轨且 sub_text 为空）-> OCR 回退
    expect(
      mgr.poll({
        time_pos: 6.0,
        path: "/tmp/hardsub.mkv",
        sub_text: "",
        active_sub_track: null,
      }).authoritative,
    ).toBe(false);

    // 3. 蓝光图形字幕 PGS -> OCR 回退
    expect(
      mgr.poll({
        time_pos: 6.0,
        path: "/tmp/bluray.mkv",
        sub_text: "",
        active_sub_track: { id: 1, ff_index: 3, codec: "hdmv_pgs_subtitle", external: false },
      }).authoritative,
    ).toBe(false);

    // 4. 外挂 UTF-16LE .srt -> 自动读取并按精准时间吐词
    mgr.poll({
      time_pos: 4.0,
      duration: 120,
      path: "/tmp/movie.mkv",
      sub_text: "",
      active_sub_track: {
        id: 1,
        codec: "subrip",
        external: true,
        external_filename: srtPath,
      },
    });
    await Bun.sleep(20);
    const hit = mgr.poll({
      time_pos: 6.0,
      duration: 120,
      path: "/tmp/movie.mkv",
      sub_text: "",
      active_sub_track: {
        id: 1,
        codec: "subrip",
        external: true,
        external_filename: srtPath,
      },
    });
    expect(hit.authoritative).toBe(true);
    expect(hit.mode).toBe("srt_cache");
    expect(hit.cues.map((c) => c.text)).toEqual(["外挂字幕测试"]);
  });

  test("authoritative subtitles bypass OCR noise/bounce filters while preserving scene_texts", () => {
    const buf: SubtitleRecord[] = [];
    const s1 = evaluateCaptureStep({
      data: {
        subtitles: ["是的"],
        authoritative_subtitle: true,
        authoritative_progress: "00:01:23 / 02:46:30",
        scene_texts: ["Netflix Presents"],
        is_scene_change: false,
      },
      nowStr: "13:30:01",
      nowT: 1000,
      progress: "00:01:23 / 02:46:30",
      epTitle: "Sample Movie",
      isPaused: false,
      lastSubtitle: "",
      lastSceneText: "",
      lastKfTime: 0,
      subtitlesBuf: buf,
    });
    expect(s1.has_new_sub).toBe(true);
    expect(s1.has_new_scene_text).toBe(true);
    expect(s1.subs).toBe("是的");

    // A -> B -> A 真实对话（如两人先后说「是的」），权威字幕不被 OCR 幻觉跳回过滤吞掉
    const s2 = evaluateCaptureStep({
      data: {
        subtitles: ["什么？"],
        authoritative_subtitle: true,
        authoritative_progress: "00:01:24 / 02:46:30",
        scene_texts: [],
      },
      nowStr: "13:30:02",
      nowT: 1001,
      progress: "00:01:24 / 02:46:30",
      epTitle: "Sample Movie",
      isPaused: false,
      lastSubtitle: s1.last_subtitle,
      lastSceneText: s1.last_scene_text,
      lastKfTime: 1000,
      subtitlesBuf: buf,
    });
    const s3 = evaluateCaptureStep({
      data: {
        subtitles: ["是的"],
        authoritative_subtitle: true,
        authoritative_progress: "00:01:26 / 02:46:30",
        scene_texts: [],
      },
      nowStr: "13:30:04",
      nowT: 1003,
      progress: "00:01:26 / 02:46:30",
      epTitle: "Sample Movie",
      isPaused: false,
      lastSubtitle: s2.last_subtitle,
      lastSceneText: s2.last_scene_text,
      lastKfTime: 1000,
      subtitlesBuf: buf,
    });
    expect(s3.has_new_sub).toBe(true);

    const pack = formatContextPack({
      episodeTitle: "Sample Movie",
      progress: "00:01:26 / 02:46:30",
      subtitles: buf,
      keyframes: [],
      gridPath: "",
      dramaName: "Sample Movie",
      writeDisk: false,
    });
    expect(pack.subtitles_timeline).toEqual([
      "[01:23] 是的",
      "[01:24] 什么？",
      "[01:26] 是的",
    ]);
    expect(pack.scene_texts_timeline).toEqual(["[01:23] Netflix Presents"]);
  });

  test("preserves gap short cue and repeated identical lines across ipc_live -> srt_cache transition", async () => {
    const cues = parseSrtOrVtt(
      [
        "1",
        "00:00:10,000 --> 00:00:12,000",
        "是的",
        "",
        "2",
        "00:00:12,300 --> 00:00:12,900",
        "快跑",
        "",
        "3",
        "00:00:13,100 --> 00:00:14,500",
        "是的",
      ].join("\n"),
    );

    let resolveExtract!: (val: typeof cues) => void;
    const extractPromise = new Promise<typeof cues>((resolve) => {
      resolveExtract = resolve;
    });
    const mgr = new LocalSubtitleTrackManager({
      extractorFn: () => extractPromise,
    });
    const baseIpc = {
      duration: 120,
      is_paused: false,
      path: "/tmp/synthetic_gap.mkv",
      active_sub_track: { id: 1, ff_index: 2, codec: "subrip", external: false },
    };

    // t=10.5s：抽轨中，ipc_live 吐出第一句「是的」
    const p1 = mgr.poll({ ...baseIpc, time_pos: 10.5, sub_text: "是的" });
    expect(p1.mode).toBe("ipc_live");
    expect(p1.cues.map((c) => c.text)).toEqual(["是的"]);

    // t=13.0s：抽轨中恰好落在空白期（sub_text=""），旧逻辑会把 prevPos 推进到 13.0s 并漏掉 12.3s 的「快跑」
    const p2 = mgr.poll({ ...baseIpc, time_pos: 13.0, sub_text: "" });
    expect(p2.mode).toBe("ipc_live");
    expect(p2.cues).toHaveLength(0);

    // 抽轨完成，t=13.5s 切换到 srt_cache：不重复第一句「是的」，不漏「快跑」，且第二句「是的」也不标 dedupeWithLast
    resolveExtract(cues);
    await Bun.sleep(10);
    const p3 = mgr.poll({ ...baseIpc, time_pos: 13.5, sub_text: "是的" });
    expect(p3.mode).toBe("srt_cache");
    expect(p3.cues.map((c) => c.text)).toEqual(["快跑", "是的"]);
    expect(p3.cues.every((c) => !c.dedupeWithLast)).toBe(true);

    // 半包 track_list_incomplete=true：保持 srt_cache 模式与游标不重置
    const p4 = mgr.poll({
      ...baseIpc,
      time_pos: 13.8,
      sub_text: "是的",
      active_sub_track: null,
      track_list_incomplete: true,
    });
    expect(p4.authoritative).toBe(true);
    expect(p4.mode).toBe("srt_cache");
    expect(p4.cues).toHaveLength(0);
  });

  test("does not misclassify SRT containing 'Dialogue:' line as ASS and invalidates modified external SRT", async () => {
    const srtWithDialogue = [
      "1",
      "00:00:02,000 --> 00:00:04,000",
      "Dialogue: hello world",
      "",
      "2",
      "00:00:05,000 --> 00:00:07,000",
      "Second line",
    ].join("\n");
    const parsed = parseSubtitleText(srtWithDialogue, "srt");
    expect(parsed.map((c) => c.text)).toEqual(["Dialogue: hello world", "Second line"]);

    const dir = makeTmpDir();
    const srtPath = join(dir, "replaceable.srt");
    writeFileSync(srtPath, "1\n00:00:01,000 --> 00:00:03,000\n旧版本字幕\n", "utf-8");

    const mgr = new LocalSubtitleTrackManager();
    const baseIpc = {
      duration: 60,
      is_paused: false,
      path: "/tmp/movie_ext.mkv",
      sub_text: "",
      active_sub_track: { id: 1, codec: "subrip", external: true, external_filename: srtPath },
    };
    mgr.poll({ ...baseIpc, time_pos: 1.5 });
    await Bun.sleep(20);
    expect(mgr.poll({ ...baseIpc, time_pos: 1.8 }).cues.map((c) => c.text)).toEqual(["旧版本字幕"]);

    // 覆盖同名外挂字幕（确保 mtimeMs/size 改变）
    await Bun.sleep(15);
    writeFileSync(srtPath, "1\n00:00:01,000 --> 00:00:03,000\n更新后的新字幕内容\n", "utf-8");
    mgr.poll({ ...baseIpc, time_pos: 1.5 });
    await Bun.sleep(20);
    expect(mgr.poll({ ...baseIpc, time_pos: 1.8 }).cues.map((c) => c.text)).toEqual(["更新后的新字幕内容"]);
  });
});
