import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { MusicConfig } from "../../core/config.ts";
import { expandHomePath } from "../bash.ts";
import type { MusicPlaylistSummary, MusicSourceProvider, MusicTrack } from "./types.ts";

const AUDIO_EXT_MIME: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
};

const MAX_SCAN_DEPTH = 3;
const MAX_LOCAL_TRACKS = 500;

export interface LocalTrackFile {
  id: string;
  filePath: string;
  mimeType: string;
  size: number;
  lrcPath?: string;
  track: MusicTrack;
}

function parseTitleAndArtist(stem: string): { title: string; artist: string } {
  const cleaned = stem.trim();
  const dashIdx = cleaned.indexOf(" - ");
  if (dashIdx > 0 && dashIdx < cleaned.length - 3) {
    return {
      artist: cleaned.slice(0, dashIdx).trim() || "本地曲库",
      title: cleaned.slice(dashIdx + 3).trim() || cleaned,
    };
  }
  return { title: cleaned || "未命名曲目", artist: "本地曲库" };
}

function stableLocalId(absPath: string): string {
  const digest = crypto.createHash("sha256").update(absPath).digest("hex").slice(0, 16);
  return `local:${digest}`;
}

/**
 * 内置本地曲库数据源（默认扫描 <dataDir>/library/music/ 及可选只读挂载目录）：
 * - 零外部网络依赖、零账号要求；
 * - 同名 .lrc 文件自动配对为同步歌词；
 * - 仅扫描显式配置的音乐目录，绝不扫描 memory/ 或 private/。
 */
export class LocalMusicProvider implements MusicSourceProvider {
  readonly slug = "local";
  readonly label = "本地曲库";

  private cacheById = new Map<string, LocalTrackFile>();
  private lastScanAt = 0;

  constructor(
    private readonly deps: {
      dataDir: string;
      getMusicConfig: () => MusicConfig;
    },
  ) {}

  private getScanRoots(): string[] {
    const roots = [path.resolve(this.deps.dataDir, "library", "music")];
    const extra = this.deps.getMusicConfig().localDirs ?? [];
    for (const dir of extra) {
      const trimmed = dir.trim();
      if (!trimmed) continue;
      // 与 admin_routes.ts 校验逻辑保持一致，展开 ~/ 路径后再解析绝对路径
      const resolved = path.resolve(expandHomePath(trimmed));
      if (!roots.includes(resolved)) {
        roots.push(resolved);
      }
    }
    return roots;
  }

  async scanTracks(force = false): Promise<LocalTrackFile[]> {
    const now = Date.now();
    if (!force && this.lastScanAt > 0 && now - this.lastScanAt < 10_000) {
      return Array.from(this.cacheById.values());
    }

    const nextMap = new Map<string, LocalTrackFile>();
    const roots = this.getScanRoots();

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > MAX_SCAN_DEPTH || nextMap.size >= MAX_LOCAL_TRACKS) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (nextMap.size >= MAX_LOCAL_TRACKS) break;
        if (entry.name.startsWith(".")) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        const mimeType = AUDIO_EXT_MIME[ext];
        if (!mimeType) continue;

        let stat;
        try {
          stat = await fs.stat(fullPath);
        } catch {
          continue;
        }
        if (!stat.isFile() || stat.size <= 0) continue;

        const stem = path.basename(entry.name, path.extname(entry.name));
        const { title, artist } = parseTitleAndArtist(stem);
        const lrcCandidate = path.join(dir, `${stem}.lrc`);
        let hasLrc = false;
        try {
          const lrcStat = await fs.stat(lrcCandidate);
          hasLrc = lrcStat.isFile() && lrcStat.size > 0 && lrcStat.size <= 512 * 1024;
        } catch {
          hasLrc = false;
        }

        const id = stableLocalId(fullPath);
        nextMap.set(id, {
          id,
          filePath: fullPath,
          mimeType,
          size: stat.size,
          ...(hasLrc ? { lrcPath: lrcCandidate } : {}),
          track: {
            id,
            source: "local",
            title,
            artist,
            streamUrl: `/api/v1/music/local/${encodeURIComponent(id)}/stream`,
          },
        });
      }
    };

    for (const root of roots) {
      await walk(root, 0);
    }

    this.cacheById = nextMap;
    this.lastScanAt = now;
    return Array.from(nextMap.values());
  }

  async isAvailable(): Promise<boolean> {
    const items = await this.scanTracks();
    return items.length > 0;
  }

  async countTracks(): Promise<number> {
    const items = await this.scanTracks();
    return items.length;
  }

  async search(query: string, limit = 15): Promise<MusicTrack[]> {
    const items = await this.scanTracks();
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, limit).map((i) => ({ ...i.track }));
    const matched = items.filter(
      (i) =>
        i.track.title.toLowerCase().includes(q) ||
        i.track.artist.toLowerCase().includes(q),
    );
    return matched.slice(0, limit).map((i) => ({ ...i.track }));
  }

  async listPlaylists(): Promise<MusicPlaylistSummary[]> {
    const items = await this.scanTracks();
    if (items.length === 0) return [];
    return [
      {
        id: "local:all",
        name: "本地曲库",
        source: "local",
        trackCount: items.length,
        isMine: true,
      },
    ];
  }

  async getPlaylistTracks(playlistId: string, limit = 100): Promise<MusicTrack[]> {
    if (playlistId !== "local:all") return [];
    const items = await this.scanTracks();
    return items.slice(0, limit).map((i) => ({ ...i.track }));
  }

  async resolveTrack(trackId: string): Promise<MusicTrack | null> {
    const clean = trackId.trim();
    if (!clean.startsWith("local:")) return null;
    await this.scanTracks();
    const item = this.cacheById.get(clean);
    if (!item) return null;
    let lrcText: string | undefined;
    if (item.lrcPath) {
      try {
        lrcText = await fs.readFile(item.lrcPath, "utf8");
      } catch {
        lrcText = undefined;
      }
    }
    return {
      ...item.track,
      ...(lrcText ? { lrcText } : {}),
    };
  }

  async resolveLocalFile(trackId: string): Promise<LocalTrackFile | null> {
    const clean = trackId.trim();
    if (!clean.startsWith("local:")) return null;
    await this.scanTracks();
    return this.cacheById.get(clean) ?? null;
  }
}
