/** Host integration adapters and delivery cursor tracking. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CoWatchConfig, GRID_MAX_TOTAL_PANELS, getConfig } from "./config.js";
import type { KeyframeRecord, SubtitleRecord } from "./timeline.js";
import { getGridKeyframes } from "./frames.js";

function expandHome(p: string): string {
  if (!p) return "";
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

export interface CinemaCursor {
  updated_at: string;
  at_ms: number;
  at_ts: number;
  key: string;
}

export interface HostAdapter {
  readonly name: string;
  isActive(): boolean;
  setActive(active: boolean): boolean;
  inactiveMessage(): string;
  readCursor(): CinemaCursor | null;
  mirrorPackPaths(): string[];
}

export class GenericAdapter implements HostAdapter {
  readonly name = "generic";
  private readonly stateFile: string;
  private active: boolean;

  constructor(stateFile = "", initialActive = true) {
    this.stateFile = stateFile ? expandHome(stateFile) : "";
    this.active = initialActive;
  }

  isActive(): boolean {
    if (this.stateFile && existsSync(this.stateFile)) {
      try {
        const data = JSON.parse(readFileSync(this.stateFile, "utf-8"));
        if (data && typeof data === "object" && "cowatch" in data) {
          return Boolean((data as Record<string, unknown>).cowatch);
        }
      } catch {
        // ignore
      }
    }
    return this.active;
  }

  setActive(active: boolean): boolean {
    this.active = Boolean(active);
    if (this.stateFile) {
      try {
        mkdirSync(dirname(resolve(this.stateFile)), { recursive: true });
        let data: Record<string, unknown> = {};
        if (existsSync(this.stateFile)) {
          const existing = JSON.parse(readFileSync(this.stateFile, "utf-8"));
          if (existing && typeof existing === "object" && !Array.isArray(existing)) {
            data = existing as Record<string, unknown>;
          }
        }
        data.cowatch = this.active;
        writeFileSync(this.stateFile, JSON.stringify(data, null, 2), "utf-8");
      } catch {
        // ignore
      }
    }
    return this.active;
  }

  inactiveMessage(): string {
    return "当前伴看处于暂停状态。如需恢复屏幕伴看，请调用 resume_cowatch（或点击开启伴看）。";
  }

  readCursor(): CinemaCursor | null {
    return null;
  }

  mirrorPackPaths(): string[] {
    return [];
  }
}

export function createAdapter(config?: CoWatchConfig | null): HostAdapter {
  const cfg = config ?? getConfig();
  return new GenericAdapter(cfg.stateFile);
}

function parseYmdHmsToTs(text: string): number | null {
  const s = (text || "").trim();
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/.exec(s);
  if (!m) return null;
  const dt = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
  );
  const ms = dt.getTime();
  return Number.isFinite(ms) ? ms / 1000 : null;
}

export function readCinemaCursor(cursorPath: string): CinemaCursor | null {
  if (!cursorPath || !existsSync(cursorPath)) return null;
  try {
    const data = JSON.parse(readFileSync(cursorPath, "utf-8")) as Record<string, unknown>;
    if (!data || typeof data !== "object" || data.roomId !== "screen-share") return null;
    const cursors =
      data.cursors && typeof data.cursors === "object"
        ? (data.cursors as Record<string, unknown>)
        : {};
    const updatedAt = String(cursors.updatedAt || "").trim();
    const atMs = Math.trunc(Number(data.at || 0));
    const atTs = atMs > 0 ? atMs / 1000 : 0.0;
    if (!updatedAt && atTs <= 0.0) return null;
    return {
      updated_at: updatedAt,
      at_ms: atMs,
      at_ts: atTs,
      key: `${updatedAt}|${atMs}`,
    };
  } catch {
    return null;
  }
}

interface PublishedPackSnapshot {
  updated_at: string;
  published_ts: number;
  cutoff_ts: number;
  panels: KeyframeRecord[];
  grid_image_path: string;
}

export class DeliveryTracker {
  readonly adapter: HostAdapter | null;
  readonly cursorPath: string;
  private readonly historySize: number;
  private readonly deliveredPathsSize: number;
  packHistory: PublishedPackSnapshot[] = [];
  lastDeliveredPanels: KeyframeRecord[] = [];
  lastDeliveredTs = 0.0;
  lastDeliveredSource = "";
  lastDeliveredGridPath = "";
  deliveredPanelPaths: string[] = [];
  consumedCutoffTs = 0.0;
  private startedAt: number;
  private lastSyncedCursorKey: string | null;

  constructor(opts: {
    adapter?: HostAdapter | null;
    cursorPath?: string;
    historySize?: number;
    deliveredPathsSize?: number;
  } = {}) {
    this.adapter = opts.adapter ?? null;
    this.cursorPath = opts.cursorPath ? expandHome(opts.cursorPath) : "";
    this.historySize = opts.historySize ?? 180;
    this.deliveredPathsSize = opts.deliveredPathsSize ?? 64;
    this.startedAt = Date.now() / 1000;
    const initCur = this.readCursor();
    this.lastSyncedCursorKey = initCur ? initCur.key : null;
  }

  private readCursor(): CinemaCursor | null {
    if (this.cursorPath) return readCinemaCursor(this.cursorPath);
    if (this.adapter) return this.adapter.readCursor();
    return null;
  }

  reset(): void {
    this.packHistory = [];
    this.lastDeliveredPanels = [];
    this.lastDeliveredTs = 0.0;
    this.lastDeliveredSource = "";
    this.lastDeliveredGridPath = "";
    this.deliveredPanelPaths = [];
    this.consumedCutoffTs = 0.0;
    this.startedAt = Date.now() / 1000;
    const initCur = this.readCursor();
    this.lastSyncedCursorKey = initCur ? initCur.key : null;
  }

  private rememberDeliveredPath(p: string): void {
    if (!p || this.deliveredPanelPaths.includes(p)) return;
    this.deliveredPanelPaths.push(p);
    if (this.deliveredPanelPaths.length > this.deliveredPathsSize) {
      this.deliveredPanelPaths.shift();
    }
  }

  deliveredPathsSet(): Set<string> {
    return new Set(this.deliveredPanelPaths);
  }

  protectedPaths(): Set<string> {
    const out = new Set<string>();
    for (const kf of this.lastDeliveredPanels) {
      if (kf.path) out.add(kf.path);
    }
    return out;
  }

  recordPublishedPack(
    pack: Record<string, unknown> | null | undefined,
    panels: KeyframeRecord[] | null | undefined,
    snapshotTs?: number | null,
  ): void {
    if (!pack || typeof pack !== "object") return;
    const updatedAt = String(pack.updated_at || "").trim();
    if (!updatedAt) return;
    const panelList = (panels || [])
      .filter((kf) => kf && typeof kf === "object" && kf.path)
      .map((kf) => ({ ...kf }));
    if (panelList.length === 0) return;
    const pubTs = Date.now() / 1000;
    const snapTs = snapshotTs != null ? Number(snapshotTs) : pubTs;
    const maxPanelTs = panelList.reduce((m, kf) => Math.max(m, Number(kf.wall_ts || 0)), 0.0);
    this.packHistory.push({
      updated_at: updatedAt,
      published_ts: pubTs,
      cutoff_ts: Math.max(snapTs, maxPanelTs),
      panels: panelList,
      grid_image_path: String(pack.grid_image_path || ""),
    });
    if (this.packHistory.length > this.historySize) {
      this.packHistory.shift();
    }
  }

  recordPull(
    panels: KeyframeRecord[] | null | undefined,
    opts: { clear: boolean; gridImagePath?: string; nowTs?: number | null },
  ): void {
    const ts = opts.nowTs != null ? Number(opts.nowTs) : Date.now() / 1000;
    const panelList = (panels || [])
      .filter((kf) => kf && typeof kf === "object" && kf.path)
      .map((kf) => ({ ...kf }));
    if (panelList.length > 0) {
      this.lastDeliveredPanels = panelList;
      this.lastDeliveredTs = ts;
      this.lastDeliveredSource = "pull";
      this.lastDeliveredGridPath = opts.gridImagePath || "";
      for (const kf of panelList) {
        if (kf.path) this.rememberDeliveredPath(kf.path);
      }
    }
    if (opts.clear) {
      const maxPanelTs = panelList.reduce((m, kf) => Math.max(m, Number(kf.wall_ts || 0)), 0.0);
      this.consumedCutoffTs = Math.max(this.consumedCutoffTs, ts, maxPanelTs);
    }
  }

  private matchSnapshot(updatedAt: string, atTs: number): PublishedPackSnapshot | null {
    if (updatedAt) {
      for (let i = this.packHistory.length - 1; i >= 0; i--) {
        const snap = this.packHistory[i];
        if (snap.updated_at === updatedAt && (atTs <= 0.0 || snap.published_ts <= atTs + 0.5)) {
          return snap;
        }
      }
      for (let i = this.packHistory.length - 1; i >= 0; i--) {
        const snap = this.packHistory[i];
        if (snap.updated_at === updatedAt) return snap;
      }
    }
    if (atTs > 0.0) {
      for (let i = this.packHistory.length - 1; i >= 0; i--) {
        const snap = this.packHistory[i];
        if (snap.published_ts <= atTs + 1.5) return snap;
      }
    }
    return null;
  }

  syncCursor(unpulledKeyframes: KeyframeRecord[], subtitles?: SubtitleRecord[] | null): boolean {
    const cur = this.readCursor();
    if (!cur || cur.key === this.lastSyncedCursorKey) return false;

    const snap = this.matchSnapshot(cur.updated_at, cur.at_ts);
    if (!snap && cur.at_ts > 0.0 && cur.at_ts < this.startedAt - 2.0) {
      this.lastSyncedCursorKey = cur.key;
      return false;
    }

    this.lastSyncedCursorKey = cur.key;
    const cursorTs = cur.at_ts > 0.0 ? cur.at_ts : Date.now() / 1000;

    const snapPaths = new Set<string>();
    let cutoff = this.consumedCutoffTs;
    if (snap) {
      for (const kf of snap.panels) {
        if (kf.path) {
          snapPaths.add(kf.path);
          this.rememberDeliveredPath(kf.path);
        }
      }
      if (cursorTs >= this.lastDeliveredTs) {
        this.lastDeliveredPanels = [...snap.panels];
        this.lastDeliveredTs = cursorTs;
        this.lastDeliveredSource = "host_cursor";
        this.lastDeliveredGridPath = snap.grid_image_path || "";
      }
      cutoff = Math.max(cutoff, snap.cutoff_ts);
    } else {
      const parsedTs = parseYmdHmsToTs(cur.updated_at);
      if (parsedTs && parsedTs >= this.startedAt - 2.0) {
        cutoff = Math.max(cutoff, parsedTs);
      } else if (cursorTs >= this.startedAt - 2.0) {
        cutoff = Math.max(cutoff, cursorTs);
      }
    }

    this.consumedCutoffTs = cutoff;

    if (cutoff > 0.0 || snapPaths.size > 0) {
      const keptKfs = unpulledKeyframes.filter(
        (kf) => Number(kf.wall_ts || 0) > cutoff && !snapPaths.has(kf.path || ""),
      );
      unpulledKeyframes.length = 0;
      unpulledKeyframes.push(...keptKfs);

      if (subtitles && cutoff > 0.0) {
        const keptSubs = subtitles.filter(
          (s) => s && typeof s === "object" && Number(s.wall_ts || 0) > cutoff,
        );
        subtitles.length = 0;
        subtitles.push(...keptSubs);
      }
    }

    return true;
  }

  resolveSavePanels(opts: {
    fallbackLastGrid?: KeyframeRecord[] | null;
    allKeyframes?: KeyframeRecord[] | null;
    unpulledKeyframes?: KeyframeRecord[] | null;
  } = {}): [KeyframeRecord[], string] {
    if (this.lastDeliveredPanels.length > 0) {
      return [[...this.lastDeliveredPanels], this.lastDeliveredSource || "delivered"];
    }
    if (opts.fallbackLastGrid && opts.fallbackLastGrid.length > 0) {
      return [[...opts.fallbackLastGrid], "latest_grid"];
    }
    return [
      getGridKeyframes(opts.allKeyframes, opts.unpulledKeyframes, {
        maxPanels: GRID_MAX_TOTAL_PANELS,
        excludePaths: this.deliveredPathsSet(),
      }),
      "fallback_grid",
    ];
  }
}
