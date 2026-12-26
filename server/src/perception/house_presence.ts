import type { Clock } from "../core/clock.ts";
import { mergePerceptionConfig, type PsyberConfig } from "../core/config.ts";
import type { MusicPlaybackState } from "../extensions/music/types.ts";
import { vagueMomentWhen } from "../core/clock.ts";

export interface HousePresenceCursorStore {
  getCursor(key: string): string | null;
  setCursor(key: string, value: string): void;
}

export interface HousePresenceEntry {
  /** 去重键（同一本书 / 同一首歌 / 同类屋内动作覆盖旧记录，避免刷屏） */
  key: string;
  kind: "book" | "music" | "desk";
  summary: string;
  /** 最近一次活跃/心跳时间（用于 6 小时 TTL 过期裁剪） */
  updatedAt: number;
  /** 摘要文案最近一次实质变化的时间（仅变化时推进，防止唱片机/书架心跳反复触发 <turn_event> 重报） */
  changedAt?: number;
}

const HOUSE_PRESENCE_CURSOR_KEY = "house_presence_log";
/** 屋内余温保留时长：6 小时（足够 Psyber 独处醒来时自然瞄一眼，过期自动淡出） */
export const HOUSE_PRESENCE_TTL_MS = 6 * 60 * 60_000;
const MAX_ENTRIES = 4;

const NOISE_LABELS: Record<string, string> = {
  rain: "雨声",
  breeze: "微风",
  coffee: "咖啡馆",
};

/**
 * 极轻的「同屋在场感」追踪器（纯可选独立开关，仅限 Psyber 屋子内部：书架 / 唱片机 / 书桌）。
 *
 * 设计护栏：
 * - 独立于外部桌面/手机监控总开关（perception.enabled），默认关闭；
 * - 关闭开关时立刻拒记、立即清空持久化缓存，且绝不注入 <house_presence>；
 * - 只记极轻客观动作（翻到哪一章、单曲循环哪首歌、书桌动笔），绝不监控电脑其他应用，也不触发强打扰弹窗。
 */
export class HousePresenceTracker {
  private entries: HousePresenceEntry[] = [];
  private lastMusicTrackId: string | null = null;
  private lastMusicPositionSec = 0;
  private singleRepeatCount = 1;

  constructor(
    private readonly deps: {
      clock: Clock;
      cursors: HousePresenceCursorStore;
      getConfig: () => PsyberConfig;
    },
  ) {
    this.loadFromCursor();
  }

  isEnabled(): boolean {
    const cfg = mergePerceptionConfig(this.deps.getConfig().perception);
    return cfg.housePresence.enabled;
  }

  private loadFromCursor(): void {
    const raw = this.deps.cursors.getCursor(HOUSE_PRESENCE_CURSOR_KEY);
    if (!raw) {
      this.entries = [];
      return;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        this.entries = [];
        return;
      }
      const out: HousePresenceEntry[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const r = item as Record<string, unknown>;
        const key = typeof r.key === "string" ? r.key.trim() : "";
        const kind = r.kind === "book" || r.kind === "music" || r.kind === "desk" ? r.kind : null;
        const summary = typeof r.summary === "string" ? r.summary.trim() : "";
        const updatedAt = typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : 0;
        const changedAt =
          typeof r.changedAt === "number" && Number.isFinite(r.changedAt) && r.changedAt > 0
            ? r.changedAt
            : updatedAt;
        if (key && kind && summary && updatedAt > 0) {
          out.push({ key, kind, summary, updatedAt, changedAt });
        }
      }
      this.entries = out.slice(0, MAX_ENTRIES);
      this.pruneExpired();
    } catch {
      this.entries = [];
    }
  }

  private persist(): void {
    this.deps.cursors.setCursor(HOUSE_PRESENCE_CURSOR_KEY, JSON.stringify(this.entries));
  }

  private pruneExpired(nowMs = this.deps.clock.now()): boolean {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => nowMs - e.updatedAt <= HOUSE_PRESENCE_TTL_MS);
    return this.entries.length !== before;
  }

  private upsert(entry: HousePresenceEntry): void {
    if (!this.isEnabled()) return;
    this.pruneExpired(entry.updatedAt);
    const prev = this.entries.find((e) => e.key === entry.key);
    const sameSummary = Boolean(prev && prev.summary === entry.summary);
    const nextEntry: HousePresenceEntry = {
      ...entry,
      changedAt: sameSummary
        ? (prev!.changedAt ?? prev!.updatedAt)
        : (entry.changedAt ?? entry.updatedAt),
    };
    const filtered = this.entries.filter((e) => e.key !== entry.key);
    filtered.unshift(nextEntry);
    filtered.sort((a, b) => b.updatedAt - a.updatedAt);
    this.entries = filtered.slice(0, MAX_ENTRIES);
    this.persist();
  }

  /** 用户一键关闭开关或主动清痕时立刻擦除全部屋内记录 */
  clear(): void {
    this.entries = [];
    this.lastMusicTrackId = null;
    this.lastMusicPositionSec = 0;
    this.singleRepeatCount = 1;
    this.deps.cursors.setCursor(HOUSE_PRESENCE_CURSOR_KEY, "[]");
  }

  /** 书架翻书进度推进（仅限用户端在 Psyber 书架内的阅读） */
  recordBookProgress(info: {
    itemId: string;
    title: string;
    status: string;
    progressLabel?: string | null;
  }): void {
    if (!this.isEnabled()) return;
    const title = info.title.trim().slice(0, 28);
    if (!title) return;
    const label = info.progressLabel?.trim().slice(0, 28) || "";
    const summary =
      info.status === "done"
        ? `在书架读完了《${title}》`
        : label
          ? `在书架翻到《${title}》${label}`
          : `在书架翻看《${title}》`;
    this.upsert({
      key: `book:${info.itemId}`,
      kind: "book",
      summary,
      updatedAt: this.deps.clock.now(),
    });
  }

  /** 唱片机播放与单曲循环追踪（仅记用户端 client 操作，不把 Psyber 自己放的歌算作用户动静） */
  recordMusicPlayback(state: MusicPlaybackState, prev?: MusicPlaybackState): void {
    if (!this.isEnabled()) return;
    if (state.emitter !== "client" || !state.isPlaying) return;
    const nowMs = this.deps.clock.now();

    if (state.soundTrackMode === "noise") {
      const noiseKey = (state.activeNoiseTrack ?? "").trim().toLowerCase();
      const label = NOISE_LABELS[noiseKey] ?? "氛围白噪音";
      this.upsert({
        key: "music:noise",
        kind: "music",
        summary: `在唱片机开着${label}`,
        updatedAt: nowMs,
      });
      return;
    }

    const track = state.currentTrack;
    if (!track || !track.title.trim()) return;
    const title = track.title.trim().slice(0, 32);
    const artist = track.artist?.trim().slice(0, 24) || "";

    if (this.lastMusicTrackId !== track.id) {
      this.lastMusicTrackId = track.id;
      this.lastMusicPositionSec = state.positionSec;
      this.singleRepeatCount = 1;
    } else if (
      state.playMode === "single" &&
      prev?.isPlaying &&
      this.lastMusicPositionSec >= 25 &&
      state.positionSec <= 8
    ) {
      // 单曲循环从后段回到开头，记作新一轮循环
      this.singleRepeatCount = Math.min(99, this.singleRepeatCount + 1);
      this.lastMusicPositionSec = state.positionSec;
    } else {
      this.lastMusicPositionSec = state.positionSec;
    }

    const summary =
      state.playMode === "single"
        ? this.singleRepeatCount > 1
          ? `在唱片机单曲循环《${title}》（已循环第 ${this.singleRepeatCount} 遍）`
          : `在唱片机单曲循环《${title}》${artist ? ` - ${artist}` : ""}`
        : `在唱片机听《${title}》${artist ? ` - ${artist}` : ""}`;

    this.upsert({
      key: `music:${track.id}`,
      kind: "music",
      summary,
      updatedAt: nowMs,
    });
  }

  /** 书桌动笔或粘便利贴的极轻痕迹 */
  recordDeskActivity(info: { pinned?: boolean; title?: string }): void {
    if (!this.isEnabled()) return;
    const cleanTitle = info.title?.trim().slice(0, 24) || "";
    const summary = info.pinned
      ? cleanTitle
        ? `在书桌顶上粘了张置顶便利贴《${cleanTitle}》`
        : "在书桌顶上粘了张置顶便利贴"
      : "在书桌动了笔";
    this.upsert({
      key: info.pinned ? "desk:sticky" : "desk:write",
      kind: "desk",
      summary,
      updatedAt: this.deps.clock.now(),
    });
  }

  /** 返回当前有效屋内近况列表（未开启时恒返回空数组） */
  listActive(nowMs = this.deps.clock.now()): HousePresenceEntry[] {
    if (!this.isEnabled()) return [];
    if (this.pruneExpired(nowMs)) {
      this.persist();
    }
    return this.entries.map((e) => ({ ...e }));
  }

  /** 返回上次已读游标之后的新增屋内近况行（仅按摘要实质变化时间 changedAt 判定，防止心跳反复重报） */
  renderDeltaLines(
    seenAtMs: number,
    timeZone: string,
    nowMs = this.deps.clock.now(),
  ): {
    lines: string[];
    maxUpdatedAt: number | null;
    bookProgressItems?: Map<string, "doing" | "done">;
  } {
    const active = this.listActive(nowMs)
      .filter((e) => (e.changedAt ?? e.updatedAt) > seenAtMs)
      .sort((a, b) => (a.changedAt ?? a.updatedAt) - (b.changedAt ?? b.updatedAt));
    if (active.length === 0) {
      return { lines: [], maxUpdatedAt: null };
    }
    let maxUpdatedAt = active[0]!.changedAt ?? active[0]!.updatedAt;
    const bookProgressItems = new Map<string, "doing" | "done">();
    const lines = active.map((e) => {
      const ts = e.changedAt ?? e.updatedAt;
      if (ts > maxUpdatedAt) maxUpdatedAt = ts;
      if (e.kind === "book" && e.key.startsWith("book:")) {
        const itemId = e.key.slice("book:".length).trim();
        if (itemId) {
          bookProgressItems.set(itemId, e.summary.startsWith("在书架读完了") ? "done" : "doing");
        }
      }
      const when = vagueMomentWhen(ts, nowMs, timeZone, { recentAsJustNow: true });
      return `屋内近况：${when}${e.summary}`;
    });
    return {
      lines,
      maxUpdatedAt,
      ...(bookProgressItems.size > 0 ? { bookProgressItems } : {}),
    };
  }

  /** 渲染注入 Dynamic Tail 的极轻 <house_presence> 块（未开启或无近期动态时返回 null） */
  renderContextBlock(timeZone: string, nowMs = this.deps.clock.now()): string | null {
    const active = this.listActive(nowMs);
    if (active.length === 0) return null;
    const lines = active.map((e) => {
      const ts = e.changedAt ?? e.updatedAt;
      const when = vagueMomentWhen(ts, nowMs, timeZone, { recentAsJustNow: true });
      return `- ${when}${e.summary}`;
    });
    return `<house_presence>\n屋内近况（对方已开启同屋可见，仅限 Psyber 屋内，供自然知晓）：\n${lines.join("\n")}\n</house_presence>`;
  }

  /** 渲染给 Pulse 态势板的单行极轻背景（不计入强提醒信号） */
  renderPulseLine(timeZone: string, nowMs = this.deps.clock.now()): string | null {
    const active = this.listActive(nowMs);
    if (active.length === 0) return null;
    const parts = active.slice(0, 2).map((e) => {
      const when = vagueMomentWhen(e.updatedAt, nowMs, timeZone, { recentAsJustNow: true });
      return `${when}${e.summary}`;
    });
    return `同屋近况：${parts.join("；")}`;
  }
}
