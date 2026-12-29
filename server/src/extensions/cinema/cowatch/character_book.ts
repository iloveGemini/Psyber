/** Multi-drama character archive (CharacterBook) and importance-weighted storyboard selection. */

import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { CoWatchConfig, GRID_MAX_TOTAL_PANELS, getConfig } from "./config.js";
import { resolveHelperBin } from "./helper_client.js";
import type { KeyframeRecord } from "./timeline.js";

export interface CharacterRecord {
  name: string;
  drama: string;
  aliases: string;
  visual_traits: string;
  current_outfit: string;
  speech_relations: string;
  avatar_path: string;
  avatar_source: string;
  verified: boolean;
  updated_at: string;
}

interface DramaCharactersEntry {
  characters: Record<string, CharacterRecord>;
  updated_at?: string;
}

interface CharacterDbData {
  active_drama: string;
  dramas: Record<string, DramaCharactersEntry>;
  characters?: Record<string, CharacterRecord>;
}

function nowYmdHms(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function safeFilename(name: string): string {
  const cleaned = name.trim().replace(/[^\w\u4e00-\u9fa5\-]+/g, "_");
  return cleaned || "char";
}

export function displayWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) || 0;
    const isWide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x2fffd);
    w += isWide ? 2 : 1;
  }
  return w;
}

function mergeTextField(primary: string, secondary: string): string {
  const p = (primary || "").trim();
  const s = (secondary || "").trim();
  if (!p) return s;
  if (!s || p.includes(s)) return p;
  if (s.includes(p)) return s;
  return `${p}；${s}`;
}

const LOW_VALUE_SCENE_TEXT_KEYWORDS = [
  "休息一下",
  "稍后回来",
  "即将播放",
  "下集预告",
  "敬请期待",
  "片尾",
];

function normSceneTextKey(kf: KeyframeRecord): string {
  let txt = String(kf.scene_text || "").trim();
  if (!txt) {
    const reason = String(kf.reason || "").trim();
    if (reason.startsWith("画面文字:")) {
      txt = reason.slice("画面文字:".length).trim();
    }
  }
  return txt.replace(/[\s/·,，。.！!？?]+/g, "");
}

export function scoreKeyframeImportance(
  kf: KeyframeRecord,
  opts: { seenSceneTexts?: Set<string> | null } = {},
): number {
  const seenSceneTexts = opts.seenSceneTexts ?? null;
  const evType = String(kf.event_type || "");
  const reason = String(kf.reason || "");
  const diff = Number(kf.diff ?? kf.visual_diff ?? 0.0) || 0.0;
  const sceneKey = normSceneTextKey(kf);
  const rawScene = String(kf.scene_text || reason);
  const isLowValueScene = LOW_VALUE_SCENE_TEXT_KEYWORDS.some((kw) => rawScene.includes(kw));

  let base: number;
  if (evType === "sub_cut" || (!evType && reason.startsWith("台词+切镜"))) {
    base = 3.8;
  } else if (evType === "scene_text" || (!evType && reason.startsWith("画面文字"))) {
    if (isLowValueScene || (seenSceneTexts && sceneKey && seenSceneTexts.has(sceneKey))) {
      base = 0.9;
    } else {
      base = 3.3;
    }
  } else if (evType === "face_sample") {
    base = 2.9;
  } else if (evType === "sub" || (!evType && reason.startsWith("台词"))) {
    base = 2.6;
  } else if (evType === "motion" || (!evType && reason.startsWith("动作剧变"))) {
    base = 2.3;
  } else if (evType === "scene_cut" || (!evType && reason.startsWith("镜头切换"))) {
    base = 2.1;
  } else {
    base = 1.0;
  }

  const faceCtx = String(kf.face_context || "");
  let faceBonus = 0.0;
  if (faceCtx.includes("疑似:")) faceBonus += 1.2;
  if (faceCtx.includes("多人同框") || faceCtx.includes("双人同框")) {
    faceBonus += 0.9;
  } else if (faceCtx.includes("单人特写")) {
    faceBonus += 0.8;
  } else if (faceCtx.includes("单人画面")) {
    faceBonus += 0.45;
  } else if (faceCtx) {
    faceBonus += 0.3;
  } else if (evType === "scene_cut" || evType === "fallback" || evType === "scene_text" || !evType) {
    // 既无人脸也无字卡与台词的纯空镜过渡帧在超上限竞争时进一步让位
    const noTextOrSub = !String(kf.subtitle || "").trim() && !String(kf.scene_text || "").trim();
    faceBonus -= evType === "scene_cut" && noTextOrSub ? 0.7 : 0.3;
  }

  let subTxt = String(kf.subtitle || "").trim();
  if (!subTxt && (reason.startsWith("台词+切镜:") || reason.startsWith("台词:"))) {
    subTxt = reason.split(":", 2)[1]?.trim() || "";
  }
  const subBonus = subTxt.length >= 6 ? 0.35 : 0.0;

  return base + Math.min(1.0, diff * 1.2) + faceBonus + subBonus;
}

function extractKfTs(kf: KeyframeRecord): number | null {
  const raw = kf.wall_ts;
  if (raw != null) {
    const val = Number(raw);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return null;
}

export function isSceneAnchorKeyframe(kf: KeyframeRecord): boolean {
  const evType = String(kf.event_type || "");
  if (evType === "scene_cut" || evType === "sub_cut" || evType === "scene_text") return true;
  const reason = String(kf.reason || "");
  return (
    reason.startsWith("镜头切换") ||
    reason.startsWith("台词+切镜") ||
    reason.startsWith("画面文字:")
  );
}

export function selectKeyframesForGrid(
  keyframesList: KeyframeRecord[] | null | undefined,
  maxPanels = 4,
): KeyframeRecord[] {
  const items: KeyframeRecord[] = [];
  const seenPaths = new Set<string>();
  for (const kf of keyframesList || []) {
    const p = kf.path || "";
    if (!p || seenPaths.has(p)) continue;
    seenPaths.add(p);
    items.push(kf);
  }
  if (items.length <= maxPanels) return items;

  const n = items.length;
  const timestamps = items.map(extractKfTs);
  const allTsValid = timestamps.every((t): t is number => t !== null);
  const useTimeBuckets = allTsValid && timestamps[n - 1]! - timestamps[0]! >= 4.0;

  const chosenIndices: number[] = [];
  const chosenSceneKeys = new Set<string>();
  const chosenSubs = new Set<string>();

  const effectiveScore = (idx: number, recencyRatio = 0.0): number => {
    const kf = items[idx];
    let sc = scoreKeyframeImportance(kf, { seenSceneTexts: chosenSceneKeys });
    // 场景锚点帧（真切镜/画面字卡）加权，避免在多帧竞争时被普通补帧挤掉
    if (isSceneAnchorKeyframe(kf)) sc += 1.4;
    const sk = normSceneTextKey(kf);
    if (sk && chosenSceneKeys.has(sk)) sc -= 2.2;
    const sub = String(kf.subtitle || "").trim();
    if (sub && chosenSubs.has(sub)) sc -= 1.2;
    return sc + recencyRatio;
  };

  const recordPick = (idx: number): void => {
    chosenIndices.push(idx);
    const sk = normSceneTextKey(items[idx]);
    if (sk) chosenSceneKeys.add(sk);
    const sub = String(items[idx].subtitle || "").trim();
    if (sub) chosenSubs.add(sub);
  };

  // 当本轮不重复的新场景锚点总数未超出上限时，先全部保底入选（切一个新场景至少留一帧，重复画面字卡不重复占位）
  const sceneAnchorIndices: number[] = [];
  const seenAnchorSceneTexts = new Set<string>();
  for (let idx = 0; idx < n; idx++) {
    const kf = items[idx]!;
    if (!isSceneAnchorKeyframe(kf)) continue;
    const isTextAnchor =
      String(kf.event_type || "") === "scene_text" || String(kf.reason || "").startsWith("画面文字:");
    if (isTextAnchor) {
      const sk = normSceneTextKey(kf);
      if (sk) {
        if (seenAnchorSceneTexts.has(sk)) continue;
        seenAnchorSceneTexts.add(sk);
      }
    }
    sceneAnchorIndices.push(idx);
  }
  if (sceneAnchorIndices.length > 0 && sceneAnchorIndices.length <= maxPanels) {
    for (const idx of sceneAnchorIndices) {
      recordPick(idx);
    }
  } else {
    const buckets: number[][] = Array.from({ length: maxPanels }, () => []);
    if (useTimeBuckets) {
      const tMin = timestamps[0]!;
      const span = timestamps[n - 1]! - tMin;
      for (let idx = 0; idx < n; idx++) {
        let b = Math.floor(((timestamps[idx]! - tMin) / span) * maxPanels);
        if (b >= maxPanels) b = maxPanels - 1;
        buckets[b].push(idx);
      }
    } else {
      for (let b = 0; b < maxPanels; b++) {
        const startI = Math.floor((b * n) / maxPanels);
        const endI = Math.floor(((b + 1) * n) / maxPanels);
        for (let i = startI; i < endI; i++) buckets[b].push(i);
      }
    }

    for (let b = 0; b < buckets.length; b++) {
      const bIndices = buckets[b];
      if (bIndices.length === 0) continue;
      const isLast = b === maxPanels - 1;
      const bLen = Math.max(1, bIndices.length - 1);
      let bestIdx = bIndices[0];
      let bestScore = -Infinity;
      for (let pos = 0; pos < bIndices.length; pos++) {
        const idx = bIndices[pos];
        const sc = effectiveScore(idx, isLast ? 0.15 * (pos / bLen) : 0.0);
        if (sc > bestScore || (sc === bestScore && idx > bestIdx)) {
          bestScore = sc;
          bestIdx = idx;
        }
      }
      recordPick(bestIdx);
    }
  }

  if (chosenIndices.length < maxPanels) {
    const chosenSet = new Set(chosenIndices);
    while (chosenIndices.length < maxPanels && chosenSet.size < n) {
      let bestIdx = -1;
      let bestScore = -Infinity;
      const totalSpan = useTimeBuckets ? Math.max(1.0, timestamps[n - 1]! - timestamps[0]!) : 1.0;
      for (let idx = 0; idx < n; idx++) {
        if (chosenSet.has(idx)) continue;
        let bonus = 0.0;
        if (useTimeBuckets && chosenIndices.length > 0) {
          let minDist = Infinity;
          for (const c of chosenIndices) {
            const d = Math.abs(timestamps[idx]! - timestamps[c]!);
            if (d < minDist) minDist = d;
          }
          bonus = (0.3 * minDist) / totalSpan;
        }
        const sc = effectiveScore(idx) + bonus;
        if (sc > bestScore || (sc === bestScore && idx > bestIdx)) {
          bestScore = sc;
          bestIdx = idx;
        }
      }
      if (bestIdx === -1) break;
      chosenSet.add(bestIdx);
      recordPick(bestIdx);
    }
  }

  chosenIndices.sort((a, b) => a - b);
  return chosenIndices.map((i) => items[i]);
}

export class CharacterBook {
  readonly config: CoWatchConfig;
  readonly dbPath: string;
  readonly avatarsDir: string;
  readonly previewAvatarsDir: string;
  private readonly helperBinOverride: string;
  private activeDrama: string;
  private cachedMtime: number | null = null;
  private cachedData: CharacterDbData | null = null;

  constructor(opts: {
    dbPath?: string | null;
    defaultDrama?: string;
    config?: CoWatchConfig | null;
    helperBin?: string;
  } = {}) {
    this.config = opts.config ?? getConfig();
    this.helperBinOverride = (opts.helperBin || "").trim();
    this.dbPath = opts.dbPath || this.config.charDbPath;
    this.avatarsDir = opts.dbPath
      ? join(dirname(resolve(this.dbPath)), "avatars")
      : this.config.avatarsDir;
    this.previewAvatarsDir = opts.dbPath
      ? join(dirname(resolve(this.dbPath)), "preview_avatars")
      : this.config.previewAvatarsDir;
    this.activeDrama = (opts.defaultDrama || "").trim();
    mkdirSync(this.avatarsDir, { recursive: true });
    mkdirSync(this.previewAvatarsDir, { recursive: true });
  }

  private emptyData(): CharacterDbData {
    return {
      active_drama: this.activeDrama || "默认剧集",
      dramas: {},
    };
  }

  private load(): CharacterDbData {
    if (!existsSync(this.dbPath)) return this.emptyData();
    let data: CharacterDbData;
    try {
      const mtime = statSync(this.dbPath).mtimeMs;
      if (this.cachedData !== null && this.cachedMtime === mtime) {
        data = structuredClone(this.cachedData);
      } else {
        data = JSON.parse(readFileSync(this.dbPath, "utf-8")) as CharacterDbData;
        this.cachedMtime = mtime;
        this.cachedData = structuredClone(data);
      }
    } catch {
      return this.emptyData();
    }

    const rawObj = data as unknown as Record<string, unknown>;
    if ("characters" in rawObj && !("dramas" in rawObj)) {
      const oldChars = (rawObj.characters as Record<string, CharacterRecord> | undefined) || {};
      const legacyDrama = "历史剧集";
      data = {
        active_drama: this.activeDrama || legacyDrama,
        dramas:
          Object.keys(oldChars).length > 0
            ? {
                [legacyDrama]: {
                  characters: oldChars,
                  updated_at: nowYmdHms(),
                },
              }
            : {},
      };
      this.save(data);
    }

    if (!data.dramas || typeof data.dramas !== "object") {
      data.dramas = {};
    }
    if (this.activeDrama) {
      data.active_drama = this.activeDrama;
    } else if (!data.active_drama) {
      data.active_drama = Object.keys(data.dramas)[0] || "默认剧集";
    }
    return data;
  }

  private save(data: CharacterDbData): void {
    const dbDir = dirname(resolve(this.dbPath));
    mkdirSync(dbDir, { recursive: true });
    const tmpPath = join(
      dbDir,
      `.characters_${process.pid}_${Date.now()}_${Math.random().toString(16).slice(2, 8)}.tmp`,
    );
    try {
      writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
      renameSync(tmpPath, this.dbPath);
      this.cachedMtime = statSync(this.dbPath).mtimeMs;
      this.cachedData = structuredClone(data);
    } catch (err) {
      if (existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  setActiveDrama(dramaName: string): void {
    const cleaned = (dramaName || "").trim();
    if (!cleaned) return;
    this.activeDrama = "";
    const data = this.load();
    const fileExists = existsSync(this.dbPath);
    this.activeDrama = cleaned;
    if (!fileExists || data.active_drama !== cleaned) {
      data.active_drama = cleaned;
      this.save(data);
    }
  }

  getActiveDrama(): string {
    if (this.activeDrama) return this.activeDrama;
    const data = this.load();
    return data.active_drama || "默认剧集";
  }

  listDramas(): string[] {
    const data = this.load();
    return Object.entries(data.dramas || {})
      .filter(([, v]) => v && typeof v === "object" && v.characters && Object.keys(v.characters).length > 0)
      .map(([k]) => k);
  }

  pruneEmptyDramas(): number {
    const data = this.load();
    const dramas = data.dramas || {};
    const emptyKeys = Object.entries(dramas)
      .filter(([, v]) => !v || typeof v !== "object" || !v.characters || Object.keys(v.characters).length === 0)
      .map(([k]) => k);
    for (const k of emptyKeys) delete dramas[k];
    if (emptyKeys.length > 0) this.save(data);
    return emptyKeys.length;
  }

  private resolveDrama(drama?: string | null): string {
    if (drama && drama.trim()) return drama.trim();
    return this.getActiveDrama();
  }

  listCharacters(drama?: string | null): CharacterRecord[] {
    const targetDrama = this.resolveDrama(drama);
    const data = this.load();
    const entry = data.dramas?.[targetDrama];
    return entry?.characters ? Object.values(entry.characters) : [];
  }

  getCharacter(name: string, drama?: string | null): CharacterRecord | null {
    const targetDrama = this.resolveDrama(drama);
    const data = this.load();
    return data.dramas?.[targetDrama]?.characters?.[name] ?? null;
  }

  resolvePanelRecord(
    panelIndex: number,
    keyframesList?: KeyframeRecord[] | null,
    drama?: string | null,
  ): KeyframeRecord | null {
    if (keyframesList && keyframesList.length > 0) {
      const selected = selectKeyframesForGrid(keyframesList, GRID_MAX_TOTAL_PANELS);
      if (panelIndex >= 1 && panelIndex <= selected.length) {
        const rec = selected[panelIndex - 1];
        if (rec.path && existsSync(rec.path)) return rec;
      }
      return null;
    }

    if (resolve(this.dbPath) === resolve(this.config.charDbPath)) {
      const packCandidate = this.config.packPath;
      if (existsSync(packCandidate)) {
        try {
          const pack = JSON.parse(readFileSync(packCandidate, "utf-8")) as {
            drama_name?: string;
            grid_panels?: Array<{ panel?: number; source_frame?: string; progress?: string; reason?: string }>;
          };
          const targetDrama = (drama || "").trim();
          const packDrama = (pack.drama_name || "").trim();
          if (!targetDrama || !packDrama || packDrama === targetDrama) {
            for (const p of pack.grid_panels || []) {
              if (p.panel === panelIndex && p.source_frame && existsSync(p.source_frame)) {
                return {
                  path: p.source_frame,
                  progress: p.progress || "",
                  reason: p.reason || "",
                };
              }
            }
          }
        } catch {
          // ignore
        }
      }
    }
    return null;
  }

  resolvePanelImage(
    panelIndex: number,
    keyframesList?: KeyframeRecord[] | null,
    drama?: string | null,
  ): string {
    const rec = this.resolvePanelRecord(panelIndex, keyframesList, drama);
    return rec?.path || "";
  }

  upsertCharacter(opts: {
    name: string;
    aliases?: string;
    visual_traits?: string;
    current_outfit?: string;
    speech_relations?: string;
    from_panel?: number;
    source_image?: string;
    face_strategy?: string;
    keyframes_list?: KeyframeRecord[] | null;
    drama?: string | null;
    panel_source?: string;
    source_progress?: string;
  }): Record<string, unknown> {
    const name = (opts.name || "").trim();
    const fromPanel = opts.from_panel ?? 0;
    const faceStrategy = opts.face_strategy || "largest";
    if (!name) return { ok: false, error: "角色名不能为空" };
    if (!Number.isInteger(fromPanel) || fromPanel < 0 || fromPanel > GRID_MAX_TOTAL_PANELS) {
      return {
        ok: false,
        error: `from_panel 必须为 1~${GRID_MAX_TOTAL_PANELS}（0 表示不更新头像），当前传入: ${fromPanel}`,
      };
    }

    const hasTextUpdate = [
      opts.aliases,
      opts.visual_traits,
      opts.current_outfit,
      opts.speech_relations,
    ].some((v) => Boolean((v || "").trim()));
    const hasImageSource = Boolean((opts.source_image || "").trim() || fromPanel >= 1);
    if (!hasTextUpdate && !hasImageSource) {
      return {
        ok: false,
        error:
          "未提供任何角色特征或头像来源（from_panel=0 且描述字段全空），已拒绝写入空壳角色。" +
          `请检查参数名是否正确：抠图用 from_panel (1~${GRID_MAX_TOTAL_PANELS})，特征用 aliases / visual_traits / current_outfit / speech_relations。`,
      };
    }

    const targetDrama = this.resolveDrama(opts.drama);
    const data = this.load();
    if (!data.dramas[targetDrama]) {
      data.dramas[targetDrama] = { characters: {} };
    }
    const dramaEntry = data.dramas[targetDrama];
    const chars = dramaEntry.characters;
    const existing = chars[name];

    let imgToCrop = (opts.source_image || "").trim();
    let resolvedProgress = (opts.source_progress || "").trim();
    if (!imgToCrop && [1, 2, 3, 4].includes(fromPanel)) {
      const panelRec = this.resolvePanelRecord(fromPanel, opts.keyframes_list, targetDrama);
      if (panelRec) {
        imgToCrop = panelRec.path || "";
        if (!resolvedProgress) {
          resolvedProgress = String(panelRec.progress || panelRec.time || "").trim();
        }
      }
    }

    let avatarPath = existing?.avatar_path || "";
    let cropInfo: Record<string, unknown> | null = null;

    if (imgToCrop && existsSync(imgToCrop)) {
      const dramaDir = join(this.avatarsDir, safeFilename(targetDrama));
      mkdirSync(dramaDir, { recursive: true });
      const outAvatar = join(dramaDir, `avatar_${safeFilename(name)}.jpg`);
      const helperBin = this.helperBinOverride || resolveHelperBin(this.config);
      try {
        const res = Bun.spawnSync([helperBin, "--crop-face", imgToCrop, outAvatar, faceStrategy], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const stdout = new TextDecoder().decode(res.stdout).trim();
        cropInfo = JSON.parse(stdout) as Record<string, unknown>;
        if (cropInfo.success && existsSync(outAvatar)) {
          avatarPath = outAvatar;
        }
      } catch (e) {
        cropInfo = { success: false, error: `人脸抠图返回解析失败: ${String(e)}` };
      }
      if (cropInfo) {
        cropInfo.source_frame = basename(imgToCrop);
        if (resolvedProgress) cropInfo.source_progress = resolvedProgress;
        if (opts.panel_source) cropInfo.panel_source = opts.panel_source;
      }
    } else if (hasImageSource) {
      cropInfo = {
        success: false,
        error: fromPanel
          ? `未找到第 ${fromPanel} 格对应的原始分镜图（可能尚未拉取分镜图或缓存已过期）`
          : `指定的源图片不存在: ${opts.source_image}`,
      };
      if (opts.panel_source) cropInfo.panel_source = opts.panel_source;
    }

    const avatarCropped = Boolean(cropInfo && cropInfo.success);
    const avatarSource = avatarCropped
      ? "still"
      : existing?.avatar_source || (avatarPath ? "still" : "");
    const record: CharacterRecord = {
      name,
      drama: targetDrama,
      aliases: (opts.aliases || "").trim() || existing?.aliases || "",
      visual_traits: (opts.visual_traits || "").trim() || existing?.visual_traits || "",
      current_outfit: (opts.current_outfit || "").trim() || existing?.current_outfit || "",
      speech_relations: (opts.speech_relations || "").trim() || existing?.speech_relations || "",
      avatar_path: avatarPath,
      avatar_source: avatarSource,
      verified: existing?.verified ?? true,
      updated_at: nowYmdHms(),
    };
    chars[name] = record;
    dramaEntry.updated_at = record.updated_at;
    this.save(data);

    const result: Record<string, unknown> = {
      ok: true,
      drama: targetDrama,
      character: record,
      avatar_cropped: avatarCropped,
      crop_info: cropInfo,
    };
    if (hasImageSource && !avatarCropped) {
      const errMsg = String(cropInfo?.error || "未检测到可用人脸");
      result.warning = `角色文字档案已保存，但未能抠出定妆头像：${errMsg}`;
    }
    return result;
  }

  private cleanupStalePreviews(maxAgeSec = 7200.0): void {
    if (!existsSync(this.previewAvatarsDir)) return;
    const cutoffMs = Date.now() - maxAgeSec * 1000;
    try {
      for (const fname of readdirSync(this.previewAvatarsDir)) {
        const fpath = join(this.previewAvatarsDir, fname);
        try {
          const st = statSync(fpath);
          if (st.isFile() && st.mtimeMs < cutoffMs) {
            unlinkSync(fpath);
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  resolvePreviewFile(previewId: string): string | null {
    const pid = (previewId || "").trim();
    if (!/^[a-fA-F0-9_-]{6,64}$/.test(pid)) return null;
    const root = resolve(this.previewAvatarsDir);
    const cand = resolve(join(root, `preview_${pid}.jpg`));
    if (!cand.startsWith(root + sep)) return null;
    return existsSync(cand) ? cand : null;
  }

  discardPreview(previewId: string): Record<string, unknown> {
    const fpath = this.resolvePreviewFile(previewId);
    if (!fpath) return { ok: true, removed: false };
    try {
      unlinkSync(fpath);
      return { ok: true, removed: true };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  previewCrop(opts: {
    from_panel?: number;
    source_image?: string;
    face_strategy?: string;
    keyframes_list?: KeyframeRecord[] | null;
    drama?: string | null;
    panel_source?: string;
    source_progress?: string;
  }): Record<string, unknown> {
    const fromPanel = opts.from_panel ?? 0;
    const faceStrategy = opts.face_strategy || "largest";
    if (!Number.isInteger(fromPanel) || fromPanel < 0 || fromPanel > GRID_MAX_TOTAL_PANELS) {
      return {
        ok: false,
        error: `from_panel 必须为 1~${GRID_MAX_TOTAL_PANELS}，当前传入: ${fromPanel}`,
      };
    }
    const targetDrama = this.resolveDrama(opts.drama);
    this.cleanupStalePreviews();
    let imgToCrop = (opts.source_image || "").trim();
    let resolvedProgress = (opts.source_progress || "").trim();
    if (!imgToCrop && [1, 2, 3, 4].includes(fromPanel)) {
      const panelRec = this.resolvePanelRecord(fromPanel, opts.keyframes_list, targetDrama);
      if (panelRec) {
        imgToCrop = panelRec.path || "";
        if (!resolvedProgress) {
          resolvedProgress = String(panelRec.progress || panelRec.time || "").trim();
        }
      }
    }

    if (!imgToCrop || !existsSync(imgToCrop)) {
      return {
        ok: false,
        drama: targetDrama,
        error: fromPanel
          ? `未找到第 ${fromPanel} 格对应的原始分镜图（可能尚未拉取分镜图或缓存已过期）`
          : "未提供有效的源帧画面",
      };
    }

    mkdirSync(this.previewAvatarsDir, { recursive: true });
    const previewId = randomUUID().replace(/-/g, "").slice(0, 16);
    const outPreview = join(this.previewAvatarsDir, `preview_${previewId}.jpg`);
    const helperBin = this.helperBinOverride || resolveHelperBin(this.config);
    let cropInfo: Record<string, unknown>;
    try {
      const res = Bun.spawnSync([helperBin, "--crop-face", imgToCrop, outPreview, faceStrategy], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const stdout = new TextDecoder().decode(res.stdout).trim();
      cropInfo = JSON.parse(stdout) as Record<string, unknown>;
    } catch (e) {
      cropInfo = { success: false, error: `人脸抠图返回解析失败: ${String(e)}` };
    }

    cropInfo.source_frame = basename(imgToCrop);
    if (resolvedProgress) cropInfo.source_progress = resolvedProgress;
    if (opts.panel_source) cropInfo.panel_source = opts.panel_source;

    if (!(cropInfo.success && existsSync(outPreview))) {
      const errMsg = String(cropInfo.error || "未检测到可用人脸");
      return {
        ok: false,
        drama: targetDrama,
        error: `未能抠出人脸预览：${errMsg}`,
        crop_info: cropInfo,
      };
    }

    return {
      ok: true,
      drama: targetDrama,
      preview_id: previewId,
      preview_path: outPreview,
      source_progress: resolvedProgress,
      crop_info: cropInfo,
    };
  }

  commitPreviewCharacter(opts: {
    name: string;
    aliases?: string;
    visual_traits?: string;
    current_outfit?: string;
    speech_relations?: string;
    preview_id?: string;
    drama?: string | null;
    avatar_source?: string;
    verified?: boolean;
    overwrite_text?: boolean;
  }): Record<string, unknown> {
    const name = (opts.name || "").trim();
    if (!name) return { ok: false, error: "角色名不能为空" };

    const targetDrama = this.resolveDrama(opts.drama);
    const data = this.load();
    if (!data.dramas[targetDrama]) data.dramas[targetDrama] = { characters: {} };
    const dramaEntry = data.dramas[targetDrama];
    const chars = dramaEntry.characters;
    const existing = chars[name];

    let avatarPath = existing?.avatar_path || "";
    let resolvedAvatarSource = existing?.avatar_source || (avatarPath ? "still" : "");
    let avatarCommitted = false;
    const pid = (opts.preview_id || "").trim();
    if (pid) {
      const previewFile = this.resolvePreviewFile(pid);
      if (!previewFile) {
        return { ok: false, error: "预览人脸图已过期或不存在，请重新截图" };
      }
      const dramaDir = join(this.avatarsDir, safeFilename(targetDrama));
      mkdirSync(dramaDir, { recursive: true });
      const outAvatar = join(dramaDir, `avatar_${safeFilename(name)}.jpg`);
      try {
        renameSync(previewFile, outAvatar);
      } catch {
        copyFileSync(previewFile, outAvatar);
        try {
          unlinkSync(previewFile);
        } catch {
          // ignore
        }
      }
      avatarPath = outAvatar;
      resolvedAvatarSource = opts.avatar_source || "still";
      avatarCommitted = true;
    }

    const pickField = (incoming: string | undefined, key: keyof CharacterRecord): string => {
      const cleaned = (incoming || "").trim();
      if (opts.overwrite_text) return cleaned;
      return cleaned || String(existing?.[key] || "");
    };

    const record: CharacterRecord = {
      name,
      drama: targetDrama,
      aliases: pickField(opts.aliases, "aliases"),
      visual_traits: pickField(opts.visual_traits, "visual_traits"),
      current_outfit: pickField(opts.current_outfit, "current_outfit"),
      speech_relations: pickField(opts.speech_relations, "speech_relations"),
      avatar_path: avatarPath,
      avatar_source: resolvedAvatarSource,
      verified: opts.verified ?? true,
      updated_at: nowYmdHms(),
    };
    chars[name] = record;
    dramaEntry.updated_at = record.updated_at;
    this.save(data);
    return {
      ok: true,
      drama: targetDrama,
      character: record,
      avatar_committed: avatarCommitted,
    };
  }

  private static writePortraitAvatarBytes(rawBytes: Uint8Array, outPath: string): void {
    mkdirSync(dirname(resolve(outPath)), { recursive: true });
    const tmpPath = `${outPath}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      writeFileSync(tmpPath, rawBytes);
      // Best-effort normalize on macOS via built-in sips; fall back cleanly to raw bytes.
      if (process.platform === "darwin") {
        const normPath = `${tmpPath}.jpg`;
        const res = Bun.spawnSync(
          ["sips", "-s", "format", "jpeg", "-Z", "256", tmpPath, "--out", normPath],
          { stdout: "ignore", stderr: "ignore" },
        );
        if (res.exitCode === 0 && existsSync(normPath)) {
          renameSync(normPath, outPath);
          try {
            unlinkSync(tmpPath);
          } catch {
            // ignore
          }
          return;
        }
        if (existsSync(normPath)) {
          try {
            unlinkSync(normPath);
          } catch {
            // ignore
          }
        }
      }
      renameSync(tmpPath, outPath);
    } catch (err) {
      if (existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  importCharacters(
    items: Array<Record<string, unknown>>,
    opts: { drama?: string | null; overwrite_avatar?: boolean } = {},
  ): Record<string, unknown> {
    if (!Array.isArray(items) || items.length === 0) {
      return { ok: false, error: "待导入角色列表不能为空" };
    }
    if (items.length > 30) {
      return { ok: false, error: "单次最多导入 30 位角色" };
    }

    const maxAvatarBytes = 5 * 1024 * 1024;
    const targetDrama = this.resolveDrama(opts.drama);
    const data = this.load();
    if (!data.dramas[targetDrama]) data.dramas[targetDrama] = { characters: {} };
    const dramaEntry = data.dramas[targetDrama];
    const chars = dramaEntry.characters;

    let created = 0;
    let updated = 0;
    let skipped = 0;
    const errors: Array<Record<string, unknown>> = [];
    const nowStr = nowYmdHms();
    const dramaDir = join(this.avatarsDir, safeFilename(targetDrama));

    for (let idx = 0; idx < items.length; idx++) {
      const raw = items[idx];
      if (!raw || typeof raw !== "object") {
        skipped += 1;
        continue;
      }
      const name = String(raw.name || "").trim();
      if (!name) {
        errors.push({ index: idx, error: "角色名不能为空" });
        skipped += 1;
        continue;
      }

      const aliases = String(raw.aliases || "").trim();
      const visualTraits = String(raw.visual_traits || "").trim();
      const currentOutfit = String(raw.current_outfit || "").trim();
      const speechRelations = String(raw.speech_relations || "").trim();
      let reqSource = String(raw.avatar_source || "manual").trim();
      if (reqSource !== "manual" && reqSource !== "still") reqSource = "manual";

      const existing = chars[name];
      const isNew = !existing;
      let avatarPath = String(existing?.avatar_path || "");
      const hasExistingAvatar = Boolean(avatarPath && existsSync(avatarPath));
      let resolvedAvatarSource = String(
        existing?.avatar_source || (hasExistingAvatar ? "still" : ""),
      );

      const rawB64 = String(raw.avatar_base64 || "").trim();
      let avatarWritten = false;
      if (rawB64 && (!hasExistingAvatar || opts.overwrite_avatar)) {
        const cleanB64 = rawB64
          .replace(/^data:[^;,]+;base64,/i, "")
          .replace(/\s+/g, "");
        try {
          if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleanB64) || cleanB64.length % 4 !== 0) {
            throw new Error("Invalid base64 encoding");
          }
          const decoded = Buffer.from(cleanB64, "base64");
          if (decoded.length > 0 && decoded.length <= maxAvatarBytes) {
            const outAvatar = join(dramaDir, `avatar_${safeFilename(name)}.jpg`);
            CharacterBook.writePortraitAvatarBytes(decoded, outAvatar);
            avatarPath = outAvatar;
            resolvedAvatarSource = reqSource;
            avatarWritten = true;
          } else {
            errors.push({ index: idx, name, error: "头像体积超出 5MB 限制或为空" });
          }
        } catch (e) {
          errors.push({ index: idx, name, error: `头像解码失败: ${String(e)}` });
        }
      }

      const aliasParts: string[] = [];
      for (const rawA of [existing?.aliases || "", aliases]) {
        for (const part of String(rawA).split(/[、,，/]+/)) {
          const p = part.trim();
          if (p && p !== name && !aliasParts.includes(p)) aliasParts.push(p);
        }
      }
      const mergedAliases = aliasParts.join("、");
      const newTraits = String(existing?.visual_traits || "").trim() || visualTraits;
      const newOutfit = String(existing?.current_outfit || "").trim() || currentOutfit;
      const newRelations = String(existing?.speech_relations || "").trim() || speechRelations;

      if (!isNew) {
        const changed =
          avatarWritten ||
          mergedAliases !== String(existing.aliases || "").trim() ||
          newTraits !== String(existing.visual_traits || "").trim() ||
          newOutfit !== String(existing.current_outfit || "").trim() ||
          newRelations !== String(existing.speech_relations || "").trim();
        if (!changed) {
          skipped += 1;
          continue;
        }
        updated += 1;
      } else {
        created += 1;
      }

      chars[name] = {
        name,
        drama: targetDrama,
        aliases: mergedAliases,
        visual_traits: newTraits,
        current_outfit: newOutfit,
        speech_relations: newRelations,
        avatar_path: avatarPath,
        avatar_source: resolvedAvatarSource,
        verified: true,
        updated_at: nowStr,
      };
    }

    if (created > 0 || updated > 0) {
      dramaEntry.updated_at = nowStr;
      this.save(data);
    }

    return {
      ok: true,
      drama: targetDrama,
      imported: created + updated,
      created,
      updated,
      skipped,
      errors,
    };
  }

  private cleanupUnusedAvatar(avatarPath: string, dramas: Record<string, DramaCharactersEntry>): void {
    if (!avatarPath || !existsSync(avatarPath)) return;
    const avatarsRoot = resolve(this.avatarsDir);
    if (!resolve(avatarPath).startsWith(avatarsRoot + sep)) return;
    const stillUsed = Object.values(dramas).some((dEntry) =>
      Object.values(dEntry.characters || {}).some((c) => c.avatar_path === avatarPath),
    );
    if (!stillUsed) {
      try {
        unlinkSync(avatarPath);
      } catch {
        // ignore
      }
    }
  }

  removeCharacter(name: string, drama?: string | null): Record<string, unknown> {
    const targetDrama = this.resolveDrama(drama);
    const data = this.load();
    const dramas = data.dramas || {};
    const dramaEntry = dramas[targetDrama];
    const chars = dramaEntry?.characters;
    if (chars && name in chars) {
      const removed = chars[name];
      delete chars[name];
      if (Object.keys(chars).length === 0) {
        delete dramas[targetDrama];
      } else {
        dramaEntry.updated_at = nowYmdHms();
      }
      this.save(data);
      this.cleanupUnusedAvatar(removed.avatar_path || "", dramas);
      return { ok: true, drama: targetDrama, removed };
    }
    return { ok: false, error: `剧集 [${targetDrama}] 中未找到角色: ${name}` };
  }

  renameCharacter(oldName: string, newName: string, drama?: string | null): Record<string, unknown> {
    const oldN = (oldName || "").trim();
    const newN = (newName || "").trim();
    if (!oldN || !newN) return { ok: false, error: "原角色名与新角色名均不能为空" };
    if (oldN === newN) return { ok: false, error: "原角色名与新角色名相同" };

    const targetDrama = this.resolveDrama(drama);
    const data = this.load();
    const dramas = data.dramas || {};
    const dramaEntry = dramas[targetDrama];
    const chars = dramaEntry?.characters;
    if (!chars || !(oldN in chars)) {
      return { ok: false, error: `剧集 [${targetDrama}] 中未找到原角色: ${oldN}` };
    }

    const oldRec = chars[oldN];
    delete chars[oldN];
    const existingNew = chars[newN];

    const aliasItems: string[] = [];
    for (const rawA of [existingNew?.aliases || "", oldRec.aliases || "", oldN]) {
      for (const part of rawA.split(/[、,，/]+/)) {
        const p = part.trim();
        if (p && p !== newN && !aliasItems.includes(p)) aliasItems.push(p);
      }
    }

    const existingAvatar = existingNew?.avatar_path || "";
    const oldAvatar = oldRec.avatar_path || "";
    const hasExistingAvatar = Boolean(existingAvatar && existsSync(existingAvatar));
    let avatarPath = hasExistingAvatar ? existingAvatar : oldAvatar;
    if (avatarPath && existsSync(avatarPath)) {
      const dramaDir = join(this.avatarsDir, safeFilename(targetDrama));
      mkdirSync(dramaDir, { recursive: true });
      const newAvatar = join(dramaDir, `avatar_${safeFilename(newN)}.jpg`);
      if (resolve(avatarPath) !== resolve(newAvatar)) {
        try {
          renameSync(avatarPath, newAvatar);
          avatarPath = newAvatar;
        } catch {
          // ignore
        }
      }
    }

    const merged: CharacterRecord = {
      name: newN,
      drama: targetDrama,
      aliases: aliasItems.join("、"),
      visual_traits: mergeTextField(existingNew?.visual_traits || "", oldRec.visual_traits || ""),
      current_outfit: mergeTextField(existingNew?.current_outfit || "", oldRec.current_outfit || ""),
      speech_relations: mergeTextField(
        existingNew?.speech_relations || "",
        oldRec.speech_relations || "",
      ),
      avatar_path: avatarPath,
      avatar_source:
        existingNew?.avatar_source || oldRec.avatar_source || (avatarPath ? "still" : ""),
      verified: Boolean(existingNew?.verified ?? true) || Boolean(oldRec.verified ?? true),
      updated_at: nowYmdHms(),
    };
    chars[newN] = merged;
    dramaEntry.updated_at = merged.updated_at;
    this.save(data);

    if (oldAvatar && (!avatarPath || resolve(oldAvatar) !== resolve(avatarPath))) {
      this.cleanupUnusedAvatar(oldAvatar, dramas);
    }

    return { ok: true, drama: targetDrama, old_name: oldN, character: merged };
  }

  getCastRefs(drama?: string | null): Array<[string, string]> {
    const targetDrama = this.resolveDrama(drama);
    const result: Array<[string, string]> = [];
    for (const c of this.listCharacters(targetDrama)) {
      if (c.avatar_path && existsSync(c.avatar_path)) {
        result.push([c.name, c.avatar_path]);
      }
    }
    return result;
  }

  getCastForGrid(drama?: string | null): Array<[string, string]> {
    const targetDrama = this.resolveDrama(drama);
    const result: Array<[string, string]> = [];
    for (const c of this.listCharacters(targetDrama)) {
      if (c.avatar_path && existsSync(c.avatar_path)) {
        let label = c.name;
        if (c.aliases) {
          const shortAlias = c.aliases.split("、")[0].split(",")[0].trim();
          const candidate = `${label}(${shortAlias})`;
          if (shortAlias && shortAlias !== label && displayWidth(candidate) <= 12) {
            label = candidate;
          }
        }
        result.push([c.avatar_path, label]);
      }
    }
    return result;
  }

  formatPromptSection(drama?: string | null): string {
    const targetDrama = this.resolveDrama(drama);
    const chars = this.listCharacters(targetDrama);
    if (chars.length === 0) {
      return `🎭 暂无《${targetDrama}》角色档案（可用 save_character 建档）`;
    }
    const lines = [`🎭 角色档案（《${targetDrama}》，已印于首张分镜图顶部）：`];
    for (const c of chars) {
      const parts = [`**${c.name}**`];
      if (c.aliases) parts[0] += `（又名/称呼：${c.aliases}）`;
      if (c.visual_traits) parts.push(`长相/特征：${c.visual_traits}`);
      if (c.current_outfit) parts.push(`当前装扮：${c.current_outfit}`);
      if (c.speech_relations) parts.push(`关系/口癖：${c.speech_relations}`);
      lines.push("  - " + parts.join(" | "));
    }
    return lines.join("\n");
  }
}
