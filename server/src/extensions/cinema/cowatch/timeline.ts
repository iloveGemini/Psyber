/** Single-step capture evaluation and anchored timeline context-pack formatting. */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { CharacterBook, selectKeyframesForGrid } from "./character_book.js";
import {
  CoWatchConfig,
  EMPTY_SCENE_CUT_MIN_INTERVAL,
  FACE_SHOT_CHANGE_MIN_INTERVAL,
  GRID_MAX_PANELS_PER_IMAGE,
  GRID_MAX_TOTAL_PANELS,
  LONG_SHOT_FACE_SAMPLE_INTERVAL,
  MIN_KEYFRAME_INTERVAL,
  MOTION_PEAK_MIN_INTERVAL,
  SCENE_CUT_MIN_INTERVAL,
  SCENE_FALLBACK_INTERVAL,
  SCENE_TEXT_MIN_INTERVAL,
  SILENT_VISUAL_COOLDOWN,
  SILENT_VISUAL_MIN_INTERVAL,
  SUB_SCENE_CUT_MIN_INTERVAL,
  TRANSITION_FRAME_REPLACE_WINDOW,
  UNTRUSTED_CONTENT_HINT,
  WINDOW_REVISIT_REFRESH_INTERVAL,
  getConfig,
  resolveVisualDiffThresholds,
} from "./config.js";
import {
  VarietySpeakerTracker,
  cleanEpisodeTitle,
  cleanSceneTextsList,
  cleanSubtitleText,
  cleanSubtitlesList,
  detectBilingualSubtitles,
  detectContentMode,
  extractDramaName,
  extractSubtitleOcrConfidence,
  formatFaceContext,
  isNoiseSubtitle,
  isOcrJitterVariant,
  isPlausibleDramaName,
  isSimilar,
  isSimilarSubtitle,
  normalizeSubtitleLang,
  parseHmsToSec,
  preferCleanerSubtitle,
  shortProgressTag,
  splitVarietySpeaker,
} from "./text_utils.js";
import { atomicWriteJson } from "./windows.js";

export interface SubtitleRecord {
  time?: string;
  wall_ts?: number;
  progress?: string;
  kind?: string;
  subtitle?: string;
  scene_text?: string;
  event?: string;
  face_context?: string;
  cut_note?: string;
  frame_path?: string;
  ocr_conf?: number | null;
  authoritative?: boolean;
  _seen_count?: number;
  _last_seen_ts?: number;
  _variant_counts?: Record<string, number>;
}

export interface KeyframeRecord {
  frame_id?: string;
  path: string;
  time?: string;
  wall_ts?: number;
  progress?: string;
  progress_sec?: number | null;
  reason?: string;
  event_type?: string;
  diff?: number | null;
  visual_diff?: number | null;
  face_context?: string;
  subtitle?: string;
  scene_text?: string;
  drama?: string;
}

export interface CaptureStepResult {
  trigger_reason: string | null;
  trigger_kind: string;
  trigger_entry_idx: number | null;
  replace_last_keyframe?: boolean;
  subs: string;
  scene_txt: string;
  face_ctx: string;
  diff: number | null;
  is_scene_change: boolean;
  is_window_revisit: boolean;
  matched_win_label: string;
  matched_win_path: string;
  should_update_compare_ref: boolean;
  last_subtitle: string;
  last_scene_text: string;
  last_sub_time: number;
  has_new_sub: boolean;
  sub_updated: boolean;
  has_new_scene_text: boolean;
  has_cut_event: boolean;
  bilingual_detected: boolean;
  pending_entries: SubtitleRecord[];
}

function nowYmdHms(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function compactPanelReason(kfObj: KeyframeRecord): string {
  const raw = String(kfObj.reason || "画面抽帧").trim();
  const cleaned = raw.replace(/\s*\((?:差异\s*)?[>~]?\d+(?:\.\d+)?\)/g, "").trim();
  if (cleaned.length > 28) return cleaned.slice(0, 27).trimEnd() + "…";
  return cleaned || "画面抽帧";
}

function shortPanelLabel(kfObj: KeyframeRecord): string {
  const evType = String(kfObj.event_type || "");
  const labelMap: Record<string, string> = {
    sub_cut: "台词+切镜",
    scene_text: "画面文字",
    scene_cut: "切镜",
    face_sample: "表情",
    motion: "动作",
    fallback: "抽帧",
    sub: "台词",
  };
  if (evType in labelMap) return labelMap[evType];
  const compact = compactPanelReason(kfObj);
  return compact.split(":")[0].trim() || "抽帧";
}

function recordSubVariant(
  entry: SubtitleRecord,
  subs: string,
  nowT: number,
  subConf: number | null,
  isVariety: boolean,
): boolean {
  const oldText = String(entry.subtitle || "");
  entry._seen_count = Number(entry._seen_count || 1) + 1;
  entry._last_seen_ts = nowT;

  let vc = entry._variant_counts;
  if (!vc || typeof vc !== "object") {
    vc = oldText ? { [oldText]: Math.max(1, entry._seen_count - 1) } : {};
    entry._variant_counts = vc;
  }
  if (subs in vc || Object.keys(vc).length < 8) {
    vc[subs] = Number(vc[subs] || 0) + 1;
  }

  const oldConf = entry.ocr_conf ?? null;
  if (subs === oldText) {
    if (subConf !== null && (oldConf === null || subConf > oldConf)) {
      entry.ocr_conf = subConf;
    }
    return false;
  }

  const oldVotes = Number(vc[oldText] || 1);
  const newVotes = Number(vc[subs] || 1);
  if (
    preferCleanerSubtitle(oldText, subs, {
      oldConf,
      newConf: subConf,
      oldVotes,
      newVotes,
      isVariety,
    })
  ) {
    entry.subtitle = subs;
    if (subConf !== null) entry.ocr_conf = subConf;
    return true;
  }
  return false;
}

function entryDeltaSec(
  prevS: SubtitleRecord,
  prevSec: number | null,
  curS: SubtitleRecord,
  curSec: number | null,
): number | null {
  const prevWt = Number(prevS.wall_ts || 0.0);
  const curWt = Number(curS.wall_ts || 0.0);
  if (prevWt > 0 && curWt > 0) return curWt - prevWt;
  if (prevSec !== null && curSec !== null) return curSec - prevSec;
  return null;
}

const SUB_CORE_STRIP_RE = /[\s：:，,。.！!？?、…\-—~·•"'“”‘’()（）\[\]【】]+/g;

/** 判定 A -> B -> A' 中短时单帧闪现的 B 是否为与 A 无字面重叠的瞬时 OCR 幻觉（如切镜模糊误识「上上鼻」） */
function isTransientHallucinationBounce(opts: {
  prev2Txt: string;
  prev1Txt: string;
  curTxt: string;
  dtB: number | null;
  dtA: number | null;
  prev1SeenCount?: number;
  prev1Conf?: number | null;
  isVariety: boolean;
}): boolean {
  const { prev2Txt, prev1Txt, curTxt, dtB, dtA, prev1SeenCount, prev1Conf = null, isVariety } = opts;
  if (dtB === null || dtA === null) return false;
  if (dtB < 0 || dtB > 2.0 || dtA < 0 || dtA > 4.0) return false;
  if (prev1SeenCount !== undefined && prev1SeenCount > 1) return false;
  if (prev1Conf !== null && prev1Conf > 0.55) return false;
  const aCore = prev2Txt.replace(SUB_CORE_STRIP_RE, "");
  const bCore = prev1Txt.replace(SUB_CORE_STRIP_RE, "");
  if (aCore.length < 4 || bCore.length === 0 || bCore.length > 4) return false;
  return isSimilarSubtitle(curTxt, prev2Txt, { isVariety });
}

export function faceShotTier(faceCtx: string): "none" | "closeup" | "single" | "duo" | "group" {
  const s = (faceCtx || "").trim();
  if (!s) return "none";
  if (s.includes("单人特写")) return "closeup";
  if (s.includes("双人同框")) return "duo";
  if (s.includes("多人同框")) return "group";
  if (s.includes("单人画面")) return "single";
  return "single";
}

function isFaceShotUpgraded(prevFaceCtx: string, curFaceCtx: string): boolean {
  const cur = faceShotTier(curFaceCtx);
  if (cur === "none") return false;
  const prev = faceShotTier(prevFaceCtx);
  if (prev === cur) return false;
  return (
    prev === "none" ||
    cur === "closeup" ||
    (prev === "single" && (cur === "duo" || cur === "group")) ||
    (prev === "duo" && cur === "single")
  );
}

export function evaluateCaptureStep(opts: {
  data: Record<string, unknown>;
  nowStr: string;
  nowT: number;
  progress: string;
  epTitle: string;
  isPaused: boolean;
  lastSubtitle: string;
  lastSceneText: string;
  lastKfTime: number;
  lastKfFaceCtx?: string;
  lastKfIsEmptyTransition?: boolean;
  subtitlesBuf: SubtitleRecord[];
  windowRefMap?: Record<string, string> | null;
  contentMode?: string;
  subtitleLang?: string;
  lastSubTime?: number;
  speakerTracker?: VarietySpeakerTracker | null;
  knownSpeakers?: string[] | null;
}): CaptureStepResult {
  const {
    data,
    nowStr,
    nowT,
    progress,
    epTitle,
    isPaused,
    lastKfTime,
    lastKfFaceCtx = "",
    lastKfIsEmptyTransition = false,
    subtitlesBuf,
    windowRefMap = null,
    contentMode = "auto",
    subtitleLang = "auto",
    lastSubTime = 0.0,
    speakerTracker = null,
    knownSpeakers = null,
  } = opts;
  let lastSubtitle = opts.lastSubtitle;
  let lastSceneText = opts.lastSceneText;

  const dataMode = typeof data.content_mode === "string" ? data.content_mode : "";
  const effectiveMode =
    contentMode === "drama" || contentMode === "variety"
      ? contentMode
      : dataMode === "drama" || dataMode === "variety"
        ? dataMode
        : detectContentMode(epTitle);
  const isVariety = effectiveMode === "variety";
  const diffThresholds = resolveVisualDiffThresholds(data.fp_revision);
  const diff = data.visual_diff != null ? Number(data.visual_diff) : null;
  const isSceneChange = isPaused ? false : Boolean(data.is_scene_change);
  const rawSubs = Array.isArray(data.subtitles) ? data.subtitles : [];
  const isAuthoritativeSub = Boolean(data.authoritative_subtitle);
  const authoritativeDedupe = Boolean(data.authoritative_dedupe);
  const authoritativeProgress =
    isAuthoritativeSub && typeof data.authoritative_progress === "string" && data.authoritative_progress
      ? data.authoritative_progress
      : progress;
  const effectiveSubLang = normalizeSubtitleLang(subtitleLang);
  const bilingualDetected = isAuthoritativeSub
    ? false
    : Boolean(data.bilingual_detected) || detectBilingualSubtitles(rawSubs);
  let subs = isAuthoritativeSub
    ? rawSubs
        .map((s) => String(s || "").trim())
        .filter((s) => s.length > 0)
        .join(" ")
        .trim()
    : cleanSubtitlesList(rawSubs, { subtitleLang: effectiveSubLang });
  if (isPaused || (!isAuthoritativeSub && isNoiseSubtitle(subs))) subs = "";
  if (isVariety && subs && speakerTracker) {
    [subs] = speakerTracker.normalizeSubtitle(subs, {
      nowT,
      isSceneChange,
      visualDiff: diff,
      sameShotThreshold: diffThresholds.varietySameShot,
      knownNames: knownSpeakers,
    });
  }

  const sceneTxt =
    isPaused || isVariety
      ? ""
      : cleanSceneTextsList(
          Array.isArray(data.scene_texts) ? data.scene_texts : [],
          subs,
          epTitle,
        );
  const faceCtx =
    isPaused || isVariety
      ? ""
      : formatFaceContext(
          String(data.face_summary || ""),
          Array.isArray(data.on_screen_characters) ? data.on_screen_characters : [],
        );

  const minWinDiff = data.min_window_diff != null ? Number(data.min_window_diff) : null;
  const matchedWinLabel = String(data.matched_window_label || "").trim();
  const matchedWinPath = matchedWinLabel && windowRefMap ? windowRefMap[matchedWinLabel] || "" : "";
  const isWindowRevisit =
    minWinDiff !== null && minWinDiff < diffThresholds.windowRevisit && Boolean(matchedWinLabel);
  const timeSinceKf = nowT - lastKfTime;

  const subConf = extractSubtitleOcrConfidence(data);
  let effectiveLastSubTime = lastSubTime;
  let lastVisualEvTime = 0.0;
  const recentSubEntries: SubtitleRecord[] = [];
  for (let i = subtitlesBuf.length - 1; i >= 0; i--) {
    const item = subtitlesBuf[i];
    if (!item || typeof item !== "object") continue;
    const wt = Number(item.wall_ts || 0.0);
    const k = item.kind || "subtitle";
    if (k === "subtitle" && recentSubEntries.length < 2) {
      recentSubEntries.push(item);
    }
    if (wt && (k === "subtitle" || k === "scene_text") && effectiveLastSubTime <= 0.0) {
      effectiveLastSubTime = wt;
    }
    if (wt && (k === "visual_event" || k === "scene_cut") && lastVisualEvTime <= 0.0) {
      lastVisualEvTime = wt;
    }
    if (effectiveLastSubTime > 0 && lastVisualEvTime > 0 && recentSubEntries.length >= 2) break;
  }

  const lastSubEntry = recentSubEntries[0] ?? null;
  const prev2SubEntry = recentSubEntries[1] ?? null;

  let triggerReason: string | null = null;
  let triggerKind = "";
  let triggerEntryIdx: number | null = null;
  let replaceLastKeyframe = false;
  let hasNewSub = false;
  let subUpdated = false;
  let hasNewSceneText = false;
  let hasCutEvent = false;
  const pendingEntries: SubtitleRecord[] = [];
  let updatedLastSubTime = lastSubTime;

  if (!isPaused) {
    if (sceneTxt && !isSimilar(sceneTxt, lastSceneText)) {
      lastSceneText = sceneTxt;
      hasNewSceneText = true;
      updatedLastSubTime = nowT;
      pendingEntries.push({
        time: nowStr,
        wall_ts: nowT,
        progress,
        kind: "scene_text",
        scene_text: sceneTxt,
        face_context: faceCtx,
        subtitle: "",
      });
      if (timeSinceKf >= SCENE_TEXT_MIN_INTERVAL) {
        triggerReason = `画面文字: ${sceneTxt}`;
        triggerKind = "scene_text";
        triggerEntryIdx = pendingEntries.length - 1;
      }
    }

    let handledAsExistingSub = false;
    if (subs) {
      if (isAuthoritativeSub) {
        // 权威字幕轨（mpv IPC + 内嵌/外挂 SRT）已按精确时间轴去重，不做 OCR 抖动/幻觉过滤；
        // 仅在 ipc_live -> srt_cache 切换瞬间允许 exact 重复去重
        if (authoritativeDedupe && lastSubtitle && subs === lastSubtitle) {
          handledAsExistingSub = true;
        }
      } else if (isSimilarSubtitle(subs, lastSubtitle, { isVariety })) {
        handledAsExistingSub = true;
        if (
          lastSubEntry &&
          isSimilarSubtitle(String(lastSubEntry.subtitle || ""), lastSubtitle, { isVariety })
        ) {
          if (recordSubVariant(lastSubEntry, subs, nowT, subConf, isVariety)) {
            lastSubtitle = String(lastSubEntry.subtitle || subs);
            subUpdated = true;
          }
        } else if (isVariety && lastSubtitle) {
          const [newSpk] = splitVarietySpeaker(subs);
          const [oldSpk] = splitVarietySpeaker(lastSubtitle);
          if (newSpk && !oldSpk) {
            lastSubtitle = subs;
            subUpdated = true;
          }
        }
      } else if (lastSubEntry && prev2SubEntry) {
        const prev1Txt = String(lastSubEntry.subtitle || "");
        const prev2Txt = String(prev2SubEntry.subtitle || "");
        const dtB = nowT - Number(lastSubEntry.wall_ts || 0.0);
        const dtA = nowT - Number(prev2SubEntry.wall_ts || 0.0);
        const isJitterBounce =
          dtB >= 0 &&
          dtB <= 3.5 &&
          dtA >= 0 &&
          dtA <= 8.0 &&
          isSimilarSubtitle(subs, prev2Txt, { isVariety }) &&
          isOcrJitterVariant(prev1Txt, prev2Txt, { isVariety, relaxed: true });
        const isHallucinationBounce = isTransientHallucinationBounce({
          prev2Txt,
          prev1Txt,
          curTxt: subs,
          dtB,
          dtA,
          prev1SeenCount: Number(lastSubEntry._seen_count || 1),
          prev1Conf: lastSubEntry.ocr_conf ?? null,
          isVariety,
        });
        if (isJitterBounce || isHallucinationBounce) {
          const idxToRemove = subtitlesBuf.indexOf(lastSubEntry);
          if (idxToRemove !== -1) subtitlesBuf.splice(idxToRemove, 1);
          recordSubVariant(prev2SubEntry, subs, nowT, subConf, isVariety);
          lastSubtitle = String(prev2SubEntry.subtitle || prev2Txt);
          subUpdated = true;
          handledAsExistingSub = true;
        }
      }

      if (!isAuthoritativeSub && !handledAsExistingSub && lastSubtitle) {
        const refEntry =
          lastSubEntry &&
          isSimilarSubtitle(String(lastSubEntry.subtitle || ""), lastSubtitle, { isVariety })
            ? lastSubEntry
            : null;
        const refTs = refEntry
          ? Number(refEntry._last_seen_ts || refEntry.wall_ts || 0.0)
          : effectiveLastSubTime;
        const dtLast = refTs > 0 ? nowT - refTs : 999.0;
        const confs = [subConf, refEntry?.ocr_conf ?? null].filter((c): c is number => c !== null);
        const minConf = confs.length > 0 ? Math.min(...confs) : null;
        if (
          dtLast >= 0 &&
          dtLast <= 2.5 &&
          isOcrJitterVariant(subs, lastSubtitle, {
            isVariety,
            relaxed: false,
            minConf,
            isSceneChange,
          })
        ) {
          handledAsExistingSub = true;
          if (refEntry) {
            if (recordSubVariant(refEntry, subs, nowT, subConf, isVariety)) {
              lastSubtitle = String(refEntry.subtitle || subs);
              subUpdated = true;
            }
          } else if (preferCleanerSubtitle(lastSubtitle, subs, { newConf: subConf, isVariety })) {
            lastSubtitle = subs;
          }
        }
      }
    }

    if (subs && !handledAsExistingSub) {
      lastSubtitle = subs;
      hasNewSub = true;
      updatedLastSubTime = nowT;
      const cutWithSub = isSceneChange || (diff !== null && diff >= diffThresholds.subCut);
      let cutNote = "";
      if (cutWithSub && !isVariety) {
        cutNote = isWindowRevisit ? `切回 ${matchedWinLabel}` : "切镜";
      }

      pendingEntries.push({
        time: nowStr,
        wall_ts: nowT,
        progress: authoritativeProgress,
        kind: "subtitle",
        subtitle: subs,
        face_context: faceCtx,
        cut_note: cutNote,
        ocr_conf: isAuthoritativeSub ? 1.0 : subConf,
        ...(isAuthoritativeSub ? { authoritative: true } : {}),
        _seen_count: 1,
        _last_seen_ts: nowT,
        _variant_counts: { [subs]: 1 },
      });
      const subIdx = pendingEntries.length - 1;

      const hasFace = !isVariety && Boolean(faceCtx);
      const faceUpgraded = !isVariety && isFaceShotUpgraded(lastKfFaceCtx, faceCtx);
      // 仅当新出现的人脸帧属于同一镜头的延续落定（非大幅切镜）时，才顶替刚才的无人脸空过渡帧；
      // 若切回人脸时画面剧烈跳变（cutWithSub），说明前一张空镜是独立插入的证物/静景特写，绝不顶替
      const canReplaceTransition =
        !isVariety &&
        lastKfIsEmptyTransition &&
        hasFace &&
        !cutWithSub &&
        !isWindowRevisit &&
        timeSinceKf >= 0.8 &&
        timeSinceKf <= TRANSITION_FRAME_REPLACE_WINDOW;

      if (cutWithSub && !isWindowRevisit && timeSinceKf >= SUB_SCENE_CUT_MIN_INTERVAL) {
        triggerReason = `台词+切镜: ${subs}`;
        triggerKind = "sub_cut";
        triggerEntryIdx = subIdx;
      } else if (canReplaceTransition) {
        // 紧接纯空镜过渡帧之后同镜头落定出清晰人脸+台词：顶替过渡帧并保留场景锚点身份
        triggerReason = `台词+切镜: ${subs}`;
        triggerKind = "sub_cut";
        triggerEntryIdx = subIdx;
        replaceLastKeyframe = true;
      } else if (
        !cutWithSub &&
        !isWindowRevisit &&
        faceUpgraded &&
        timeSinceKf >= FACE_SHOT_CHANGE_MIN_INTERVAL
      ) {
        triggerReason = `人物表情: ${subs}`;
        triggerKind = "face_sample";
        triggerEntryIdx = subIdx;
      } else if (
        !cutWithSub &&
        (!isWindowRevisit || timeSinceKf >= LONG_SHOT_FACE_SAMPLE_INTERVAL) &&
        timeSinceKf >= (hasFace ? LONG_SHOT_FACE_SAMPLE_INTERVAL : MIN_KEYFRAME_INTERVAL)
      ) {
        triggerReason = hasFace ? `长镜表情: ${subs}` : `台词: ${subs}`;
        triggerKind = hasFace ? "face_sample" : "sub";
        triggerEntryIdx = subIdx;
      } else if (
        cutWithSub &&
        isWindowRevisit &&
        timeSinceKf >= LONG_SHOT_FACE_SAMPLE_INTERVAL &&
        !triggerReason
      ) {
        triggerReason = hasFace ? `长镜表情: ${subs}` : `台词: ${subs}`;
        triggerKind = hasFace ? "face_sample" : "sub";
        triggerEntryIdx = subIdx;
      }
    } else {
      const hasFace = !isVariety && Boolean(faceCtx);
      const faceUpgraded = !isVariety && isFaceShotUpgraded(lastKfFaceCtx, faceCtx);
      const prevHadFace = !isVariety && Boolean(lastKfFaceCtx);
      // 仅当画面属于同一镜头摇稳落定（非大幅切镜 isSceneChange）时才顶替前一张空镜过渡帧，
      // 保护「人物 → 关键证物特写 → 切回人物惊恐脸」的独立插入镜头不被顶掉
      const canReplaceTransition =
        !isVariety &&
        lastKfIsEmptyTransition &&
        hasFace &&
        !isSceneChange &&
        !isWindowRevisit &&
        timeSinceKf >= 0.8 &&
        timeSinceKf <= TRANSITION_FRAME_REPLACE_WINDOW;

      if (isSceneChange || (isWindowRevisit && diff !== null && diff >= diffThresholds.subCut)) {
        if (isWindowRevisit) {
          if (
            !isVariety &&
            nowT - effectiveLastSubTime >= SILENT_VISUAL_MIN_INTERVAL &&
            nowT - lastVisualEvTime >= SILENT_VISUAL_COOLDOWN
          ) {
            hasCutEvent = true;
            pendingEntries.push({
              time: nowStr,
              wall_ts: nowT,
              progress,
              kind: "scene_cut",
              cut_note: `切回 ${matchedWinLabel}`,
              face_context: faceCtx,
              subtitle: "",
            });
          }
        } else if (!triggerReason) {
          // 有人脸、综艺模式、或从人脸镜头大幅切向独立静物/关键证物特写走 1.8s 快通道；
          // 空镜接空镜（双雕像）及同背景走出画面的普通空镜走 4.5s 防连抓
          const isHighContrastInsertShot =
            !hasFace && prevHadFace && diff !== null && diff >= diffThresholds.insertShot;
          const cutMinGap =
            hasFace || isVariety || isHighContrastInsertShot
              ? SCENE_CUT_MIN_INTERVAL
              : EMPTY_SCENE_CUT_MIN_INTERVAL;
          if (timeSinceKf >= cutMinGap) {
            triggerReason = "镜头切换";
            triggerKind = "scene_cut";
          }
        }
      } else if (canReplaceTransition && !triggerReason) {
        // 紧接无人脸过渡帧后 3 秒内同镜头落定清晰人脸画面：顶替过渡帧并继承场景锚点
        triggerReason = "镜头落定";
        triggerKind = "scene_cut";
        replaceLastKeyframe = true;
      } else if (
        diff !== null &&
        diff >= diffThresholds.motionPeak &&
        timeSinceKf >= MOTION_PEAK_MIN_INTERVAL
      ) {
        if (!isWindowRevisit && !triggerReason) {
          triggerReason = "动作剧变";
          triggerKind = "motion";
        }
      } else if (
        !isWindowRevisit &&
        faceUpgraded &&
        timeSinceKf >= FACE_SHOT_CHANGE_MIN_INTERVAL &&
        !triggerReason
      ) {
        triggerReason = "景别特写";
        triggerKind = "face_sample";
      } else if (hasFace && timeSinceKf >= LONG_SHOT_FACE_SAMPLE_INTERVAL && !triggerReason) {
        triggerReason = "长镜表情采样";
        triggerKind = "face_sample";
      } else if (timeSinceKf >= SCENE_FALLBACK_INTERVAL) {
        if (
          (diff === null || diff >= diffThresholds.staticFrame) &&
          (!isWindowRevisit || timeSinceKf >= WINDOW_REVISIT_REFRESH_INTERVAL) &&
          !triggerReason
        ) {
          triggerReason = "画面动作抽帧";
          triggerKind = "fallback";
        }
      }

      if (
        !isVariety &&
        !replaceLastKeyframe &&
        (triggerKind === "scene_cut" || triggerKind === "motion") &&
        !hasNewSceneText &&
        nowT - effectiveLastSubTime >= SILENT_VISUAL_MIN_INTERVAL &&
        nowT - lastVisualEvTime >= SILENT_VISUAL_COOLDOWN
      ) {
        hasCutEvent = true;
        pendingEntries.push({
          time: nowStr,
          wall_ts: nowT,
          progress,
          kind: "visual_event",
          event: triggerReason || "",
          face_context: faceCtx,
          subtitle: "",
        });
        triggerEntryIdx = pendingEntries.length - 1;
      }
    }
  }

  for (const entry of pendingEntries) {
    subtitlesBuf.push(entry);
  }

  const shouldUpdateCompareRef = Boolean(
    isWindowRevisit &&
      !triggerReason &&
      (isSceneChange || (diff !== null && diff >= diffThresholds.motionPeak)),
  );

  return {
    trigger_reason: triggerReason,
    trigger_kind: triggerKind,
    trigger_entry_idx: triggerEntryIdx,
    ...(replaceLastKeyframe ? { replace_last_keyframe: true } : {}),
    subs,
    scene_txt: sceneTxt,
    face_ctx: faceCtx,
    diff,
    is_scene_change: isSceneChange,
    is_window_revisit: isWindowRevisit,
    matched_win_label: matchedWinLabel,
    matched_win_path: matchedWinPath,
    should_update_compare_ref: shouldUpdateCompareRef,
    last_subtitle: lastSubtitle,
    last_scene_text: lastSceneText,
    last_sub_time: updatedLastSubTime,
    has_new_sub: hasNewSub,
    sub_updated: subUpdated,
    has_new_scene_text: hasNewSceneText,
    has_cut_event: hasCutEvent,
    bilingual_detected: bilingualDetected,
    pending_entries: pendingEntries,
  };
}

interface TimelineEvent {
  kind: string;
  prog_tag: string;
  sec: number | null;
  frame_path: string;
  text: string;
  face_ctx: string;
  cut_note: string;
}

export function formatContextPack(opts: {
  episodeTitle: string;
  progress: string;
  subtitles: SubtitleRecord[];
  keyframes: KeyframeRecord[];
  gridPath: string;
  gridPaths?: string[];
  isPaused?: boolean;
  dramaName?: string;
  charBook?: CharacterBook | null;
  preselected?: boolean;
  contentMode?: string;
  hasWindow?: boolean | null;
  config?: CoWatchConfig | null;
  mirrorPaths?: string[] | null;
  writeDisk?: boolean;
}): Record<string, unknown> {
  const cfg = opts.config ?? getConfig();
  const isPaused = Boolean(opts.isPaused);
  const writeDisk = opts.writeDisk ?? true;
  const cleanTitle = cleanEpisodeTitle(opts.episodeTitle);
  const rawTargetDrama =
    (opts.dramaName || "").trim() || extractDramaName(opts.episodeTitle);
  const targetDrama = isPlausibleDramaName(rawTargetDrama) ? rawTargetDrama : "";
  const effectiveMode =
    opts.contentMode === "drama" || opts.contentMode === "variety"
      ? opts.contentMode
      : detectContentMode(cleanTitle, targetDrama);
  const isVariety = effectiveMode === "variety";
  const selectedKfs = opts.preselected
    ? (opts.keyframes || []).slice(0, GRID_MAX_TOTAL_PANELS)
    : selectKeyframesForGrid(opts.keyframes, GRID_MAX_TOTAL_PANELS);

  const cleanSubs: SubtitleRecord[] = [];
  const cleanSubEvents: TimelineEvent[] = [];
  const sceneTextEntries: Array<{ progress: string; scene_text: string }> = [];
  const events: TimelineEvent[] = [];

  for (const s of opts.subtitles || []) {
    if (!s || typeof s !== "object") continue;
    const progTag = shortProgressTag(s.progress || "", s.time || "");
    const sSec = parseHmsToSec(progTag);
    const fPath = s.frame_path || "";
    const kind = s.kind || "subtitle";
    const faceCtx = isVariety ? "" : (s.face_context || "").trim();
    const cutNote = isVariety ? "" : (s.cut_note || "").trim();

    if (kind === "scene_text" || (s.scene_text && kind !== "subtitle")) {
      if (isVariety) continue;
      const stRaw = (s.scene_text || "").trim();
      if (
        stRaw &&
        (sceneTextEntries.length === 0 ||
          !isSimilar(stRaw, sceneTextEntries[sceneTextEntries.length - 1].scene_text))
      ) {
        sceneTextEntries.push({ progress: progTag, scene_text: stRaw });
        events.push({
          kind: "scene_text",
          prog_tag: progTag,
          sec: sSec,
          frame_path: fPath,
          text: stRaw,
          face_ctx: faceCtx,
          cut_note: "",
        });
      }
      continue;
    }

    if (kind === "scene_cut") {
      if (isVariety || !cutNote) continue;
      events.push({
        kind: "scene_cut",
        prog_tag: progTag,
        sec: sSec,
        frame_path: fPath,
        text: "",
        face_ctx: "",
        cut_note: cutNote,
      });
      continue;
    }

    if (kind === "visual_event") {
      if (isVariety) continue;
      const evTxt = (s.event || "纯画面动作")
        .trim()
        .replace(/\s*\((?:差异\s*)?[>~]?\d+(?:\.\d+)?\)/g, "")
        .trim();
      events.push({
        kind: "visual_event",
        prog_tag: progTag,
        sec: sSec,
        frame_path: fPath,
        text: evTxt,
        face_ctx: faceCtx,
        cut_note: "",
      });
      continue;
    }

    const rawTxt = (s.subtitle || "").trim();
    if (s.authoritative) {
      if (!rawTxt) continue;
      if (
        cleanSubs.length > 0 &&
        cleanSubs[cleanSubs.length - 1]!.authoritative &&
        cleanSubs[cleanSubs.length - 1]!.subtitle === rawTxt &&
        cleanSubEvents[cleanSubEvents.length - 1]!.prog_tag === progTag
      ) {
        continue;
      }
      cleanSubs.push({ ...s, subtitle: rawTxt });
      const subEv: TimelineEvent = {
        kind: "subtitle",
        prog_tag: progTag,
        sec: sSec,
        frame_path: fPath,
        text: rawTxt,
        face_ctx: faceCtx,
        cut_note: cutNote,
      };
      events.push(subEv);
      cleanSubEvents.push(subEv);
      continue;
    }

    let txt = cleanSubtitleText(rawTxt);
    if (!txt || isNoiseSubtitle(txt)) continue;
    txt = txt.replace(/\s+[a-zA-Z0-9]$/, "").trim();
    const sConf = s.ocr_conf ?? null;

    if (
      cleanSubs.length > 0 &&
      isSimilarSubtitle(txt, cleanSubs[cleanSubs.length - 1].subtitle || "", { isVariety })
    ) {
      const lastSub = cleanSubs[cleanSubs.length - 1];
      if (
        preferCleanerSubtitle(lastSub.subtitle || "", txt, {
          oldConf: lastSub.ocr_conf ?? null,
          newConf: sConf,
          isVariety,
        })
      ) {
        lastSub.subtitle = txt;
        if (sConf !== null) lastSub.ocr_conf = sConf;
        cleanSubEvents[cleanSubEvents.length - 1].text = txt;
      }
      continue;
    }

    if (cleanSubs.length >= 2) {
      const prev2 = cleanSubs[cleanSubs.length - 2];
      const prev1 = cleanSubs[cleanSubs.length - 1];
      const dtB = entryDeltaSec(prev1, cleanSubEvents[cleanSubEvents.length - 1].sec, s, sSec);
      const dtA = entryDeltaSec(prev2, cleanSubEvents[cleanSubEvents.length - 2].sec, s, sSec);
      const isJitterBounce =
        (dtB === null || (dtB >= 0 && dtB <= 4.0)) &&
        (dtA === null || (dtA >= 0 && dtA <= 8.0)) &&
        isSimilarSubtitle(txt, prev2.subtitle || "", { isVariety }) &&
        isOcrJitterVariant(prev1.subtitle || "", prev2.subtitle || "", {
          isVariety,
          relaxed: true,
        });
      const isHallucinationBounce = isTransientHallucinationBounce({
        prev2Txt: prev2.subtitle || "",
        prev1Txt: prev1.subtitle || "",
        curTxt: txt,
        dtB,
        dtA,
        prev1SeenCount: prev1._seen_count !== undefined ? Number(prev1._seen_count) : undefined,
        prev1Conf: prev1.ocr_conf ?? null,
        isVariety,
      });
      if (isJitterBounce || isHallucinationBounce) {
        cleanSubs.pop();
        const badEv = cleanSubEvents.pop()!;
        const idx = events.indexOf(badEv);
        if (idx !== -1) events.splice(idx, 1);
        if (
          preferCleanerSubtitle(prev2.subtitle || "", txt, {
            oldConf: prev2.ocr_conf ?? null,
            newConf: sConf,
            isVariety,
          })
        ) {
          prev2.subtitle = txt;
          if (sConf !== null) prev2.ocr_conf = sConf;
          cleanSubEvents[cleanSubEvents.length - 1].text = txt;
        }
        continue;
      }
    }

    if (cleanSubs.length > 0) {
      const prev1 = cleanSubs[cleanSubs.length - 1];
      const dt1 = entryDeltaSec(prev1, cleanSubEvents[cleanSubEvents.length - 1].sec, s, sSec);
      const confs = [sConf, prev1.ocr_conf ?? null].filter((c): c is number => c !== null);
      const minConf = confs.length > 0 ? Math.min(...confs) : null;
      if (
        dt1 !== null &&
        dt1 >= 0 &&
        dt1 <= 2.5 &&
        isOcrJitterVariant(txt, prev1.subtitle || "", {
          isVariety,
          relaxed: false,
          minConf,
        })
      ) {
        if (
          preferCleanerSubtitle(prev1.subtitle || "", txt, {
            oldConf: prev1.ocr_conf ?? null,
            newConf: sConf,
            isVariety,
          })
        ) {
          prev1.subtitle = txt;
          if (sConf !== null) prev1.ocr_conf = sConf;
          cleanSubEvents[cleanSubEvents.length - 1].text = txt;
        }
        continue;
      }
    }

    cleanSubs.push({ ...s, subtitle: txt });
    const subEv: TimelineEvent = {
      kind: "subtitle",
      prog_tag: progTag,
      sec: sSec,
      frame_path: fPath,
      text: txt,
      face_ctx: faceCtx,
      cut_note: cutNote,
    };
    events.push(subEv);
    cleanSubEvents.push(subEv);
  }

  const pathToEvIdx = new Map<string, number>();
  events.forEach((ev, idx) => {
    if (ev.frame_path && !pathToEvIdx.has(ev.frame_path)) {
      pathToEvIdx.set(ev.frame_path, idx);
    }
  });

  const panelAnchors: number[] = [];
  let cursor = 0;
  for (const kf of selectedKfs) {
    const kfPath = kf.path || "";
    const shortProg = shortProgressTag(kf.progress || "", kf.time || "");
    const kfSec = parseHmsToSec(shortProg);
    let anchor: number;
    if (kfPath && pathToEvIdx.has(kfPath) && pathToEvIdx.get(kfPath)! >= cursor) {
      anchor = pathToEvIdx.get(kfPath)!;
    } else if (kfSec !== null) {
      anchor = events.length;
      for (let j = cursor; j < events.length; j++) {
        const es = events[j].sec;
        if (es !== null && es >= kfSec) {
          anchor = j;
          break;
        }
      }
    } else {
      anchor = cursor;
    }
    panelAnchors.push(anchor);
    cursor = anchor;
  }

  let lastCutSig = "";
  let lastFaceCtx = "";
  let lastRenderedPlainVisual = "";

  const renderEvent = (ev: TimelineEvent, suppressFirstCut = false): string | null => {
    const { prog_tag: progTag, kind, face_ctx: faceCtx, cut_note: cutNote } = ev;

    if (kind === "scene_text") {
      lastRenderedPlainVisual = "";
      let facePart = "";
      if (faceCtx && (faceCtx.includes("疑似:") || faceCtx !== lastFaceCtx)) {
        facePart = ` (${faceCtx})`;
        lastFaceCtx = faceCtx;
      }
      return `[${progTag}] [📜]${facePart} 「${ev.text}」`;
    }

    if (kind === "scene_cut") {
      lastRenderedPlainVisual = "";
      const cutSig = `${progTag}:${cutNote}`;
      if (cutSig === lastCutSig) return null;
      lastCutSig = cutSig;
      const icon = cutNote.includes("切回") ? "↩️" : "✂️";
      return `[${progTag}] [${icon}${cutNote}]`;
    }

    if (kind === "visual_event") {
      let facePart = "";
      if (faceCtx && (faceCtx.includes("疑似:") || faceCtx !== lastFaceCtx)) {
        facePart = ` (${faceCtx})`;
        lastFaceCtx = faceCtx;
      }
      if (!facePart && ev.text === lastRenderedPlainVisual) return null;
      lastRenderedPlainVisual = facePart ? "" : ev.text;
      return `[${progTag}] [⚡纯画面·${ev.text}]${facePart}`;
    }

    lastRenderedPlainVisual = "";
    if (isVariety) {
      return `[${progTag}] ${ev.text}`;
    }

    const tagParts: string[] = [];
    if (cutNote && !(suppressFirstCut && cutNote === "切镜")) {
      const cutSig = `${progTag}:${cutNote}`;
      if (cutSig !== lastCutSig) {
        lastCutSig = cutSig;
        const icon = cutNote.includes("切回") ? "↩️" : "✂️";
        tagParts.push(`${icon}${cutNote}`);
      }
    }
    if (faceCtx && faceCtx !== lastFaceCtx) {
      tagParts.push(faceCtx);
      lastFaceCtx = faceCtx;
    }
    const tagStr = tagParts.length > 0 ? `[${tagParts.join(" ")}] ` : "";
    return `[${progTag}] ${tagStr}「${ev.text}」`;
  };

  const sectionBlocks: string[][] = [];

  if (selectedKfs.length === 0) {
    const rendered = events.map((ev) => renderEvent(ev)).filter((ln): ln is string => Boolean(ln));
    if (rendered.length > 0) sectionBlocks.push(rendered);
  } else {
    const firstAnchor = panelAnchors[0];
    if (firstAnchor > 0) {
      const earlierLines = events
        .slice(0, firstAnchor)
        .map((ev) => renderEvent(ev))
        .filter((ln): ln is string => Boolean(ln));
      if (earlierLines.length > 0) {
        sectionBlocks.push(["[更早台词]", ...earlierLines]);
      }
    }

    for (let pI = 0; pI < selectedKfs.length; pI++) {
      const kf = selectedKfs[pI];
      const idx = pI + 1;
      const startI = panelAnchors[pI];
      const endI = pI + 1 < panelAnchors.length ? panelAnchors[pI + 1] : events.length;
      const shortProg = shortProgressTag(kf.progress || "", kf.time || "");
      const kfPath = kf.path || "";
      const panelFace = isVariety ? "" : (kf.face_context || "").trim();
      lastFaceCtx = panelFace;

      const sliceEvents = events.slice(startI, endI);
      const bodyLines: string[] = [];
      sliceEvents.forEach((ev, evPos) => {
        const isPanelAnchorEv = evPos === 0 && Boolean(kfPath) && ev.frame_path === kfPath;
        const ln = renderEvent(ev, isPanelAnchorEv);
        if (ln) bodyLines.push(ln);
      });

      let header = `📍 画面 #${idx} (${shortProg})`;
      if (panelFace) header += ` | ${panelFace}`;
      if (bodyLines.length === 0) header += ` · ${shortPanelLabel(kf)}`;
      sectionBlocks.push([header, ...bodyLines]);
    }
  }

  const weavedLines = sectionBlocks.flat();
  const timelineBody =
    sectionBlocks.length > 0
      ? sectionBlocks.map((b) => b.join("\n")).join("\n\n")
      : "  - (近期无台词)";

  const cb = opts.charBook ?? new CharacterBook({ config: cfg });
  const charsList = targetDrama ? cb.listCharacters(targetDrama) : [];
  const charSection =
    !targetDrama || (isVariety && charsList.length === 0)
      ? ""
      : cb.formatPromptSection(targetDrama);
  const progDisplay = opts.progress || "未知";
  const statusStr = isPaused ? `${progDisplay}（已暂停）` : progDisplay;
  const rawGridCandidates =
    Array.isArray(opts.gridPaths) && opts.gridPaths.length > 0
      ? opts.gridPaths
      : opts.gridPath
        ? [opts.gridPath]
        : [];
  const validGrids =
    selectedKfs.length > 0
      ? rawGridCandidates.filter((p) => Boolean(p && existsSync(p)))
      : [];
  const validGrid = validGrids[0] || "";

  const splitHint =
    validGrids.length > 1
      ? `分镜共 ${selectedKfs.length} 格（拆为 ${validGrids.length} 张图，图一 #1–#${GRID_MAX_PANELS_PER_IMAGE}、图二 #${GRID_MAX_PANELS_PER_IMAGE + 1}–#${selectedKfs.length}）；`
      : "";
  const gridGuide = isVariety
    ? `注：${splitHint}${UNTRUSTED_CONTENT_HINT}`
    : `注：${splitHint}回看更早帧可用 get_frame_at；${UNTRUSTED_CONTENT_HINT}`;

  const promptParts = [
    "<video_cowatch_context>",
    `正在观看：${cleanTitle} | 进度：${statusStr}`,
  ];
  if (charSection) promptParts.push(charSection);
  promptParts.push(gridGuide, "", timelineBody, "</video_cowatch_context>");
  const promptBlock = promptParts.join("\n");

  const pack: Record<string, unknown> = {
    updated_at: nowYmdHms(),
    drama_name: targetDrama,
    content_mode: effectiveMode,
    episode_title: cleanTitle,
    latest_playback_progress: opts.progress,
    is_paused: isPaused,
    grid_image_path: validGrid,
    grid_image_paths: validGrids,
    characters: charsList,
    grid_panels: selectedKfs.map((kf, idx) => ({
      panel: idx + 1,
      progress: shortProgressTag(kf.progress || "", kf.time || ""),
      reason: compactPanelReason(kf),
      face_context: isVariety ? "" : kf.face_context || "",
      source_frame: kf.path || "",
    })),
    subtitles_timeline: cleanSubs.map(
      (s) => `[${shortProgressTag(s.progress || "", s.time || "")}] ${s.subtitle}`,
    ),
    scene_texts_timeline: isVariety
      ? []
      : sceneTextEntries.map((st) => `[${st.progress}] ${st.scene_text}`),
    weaved_timeline: weavedLines,
    prompt_block: promptBlock,
  };
  if (opts.hasWindow !== undefined && opts.hasWindow !== null) {
    pack.has_window = Boolean(opts.hasWindow);
  }
  if (writeDisk) {
    atomicWriteJson(cfg.packPath, pack, ".context_pack_");
    for (const mp of opts.mirrorPaths || []) {
      if (mp && resolve(mp) !== resolve(cfg.packPath)) {
        atomicWriteJson(mp, pack, ".context_pack_");
      }
    }
  }
  return pack;
}
