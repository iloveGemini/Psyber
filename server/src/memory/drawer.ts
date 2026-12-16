import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Clock } from "../core/clock.ts";
import {
  encodeSealedFile,
  isValidDrawerId,
  parseManifestOnly,
  sha256Hex,
  unsealFile,
  type DrawerEntryContent,
  type DrawerManifest,
} from "../core/legacy_sealed.ts";
import type { EventStore, StoredEvent } from "../store/events.ts";

export { isValidDrawerId, type DrawerEntryContent, type DrawerManifest };

export interface DrawerEntrySummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  peeked: boolean;
  lastPeekedAt?: number;
}

export interface DrawerOpenedResult extends DrawerEntryContent {
  peekedEventId: string;
  peekedEvent: StoredEvent;
}

/**
 * 上锁抽屉存储层（Spec 02 §2 & Spec 03 §1.2）：
 * - 物理落盘于 <dataDir>/private/*.sealed（独立于 memory/，绝不进 memory/.git 与 SQLite 记忆索引）；
 * - Psyber通过 drawer_read / drawer_write 透明读写，不产生 privacy.peeked；
 * - 用户通过 openEntryForUser 拆封时严格执行「写 privacy.peeked 先于返回明文」。
 */
export class DrawerStore {
  private readonly privateDir: string;
  private readonly tmpDir: string;

  constructor(
    private readonly dataDir: string,
    private readonly getInstanceId: () => string,
    private readonly clock: Clock,
  ) {
    this.privateDir = path.join(dataDir, "private");
    this.tmpDir = path.join(dataDir, ".tmp");
  }

  private entryPath(id: string): string {
    return path.join(this.privateDir, `${id}.sealed`);
  }

  /** 仅读取第 1–2 行明文清单，绝不解封正文（供 GET /api/v1/drawer 与Psyber列目录共用） */
  async listEntries(events?: EventStore): Promise<DrawerEntrySummary[]> {
    let filenames: string[];
    try {
      filenames = await fs.readdir(this.privateDir);
    } catch {
      return [];
    }

    const peekStats = events ? events.getDrawerPeekStats() : new Map<string, number>();
    const results: DrawerEntrySummary[] = [];

    for (const file of filenames) {
      if (!file.endsWith(".sealed")) continue;
      const expectedId = file.slice(0, -".sealed".length);
      if (!isValidDrawerId(expectedId)) continue;
      try {
        const raw = await fs.readFile(path.join(this.privateDir, file), "utf8");
        const manifest = parseManifestOnly(raw);
        if (!manifest || manifest.id !== expectedId) continue;
        const lastPeekedAt = peekStats.get(manifest.id);
        results.push({
          id: manifest.id,
          title: manifest.title,
          createdAt: manifest.createdAt,
          updatedAt: manifest.updatedAt,
          peeked: lastPeekedAt !== undefined,
          ...(lastPeekedAt !== undefined ? { lastPeekedAt } : {}),
        });
      } catch {
        // 忽略单个损坏文件，避免整个抽屉列表崩溃
      }
    }

    results.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    return results;
  }

  /** Psyber写入或更新私密抽屉条目（保留原 createdAt，原子落盘，绝不写 privacy.peeked） */
  async writeEntry(opts: {
    id: string;
    title: string;
    content: string;
  }): Promise<DrawerManifest> {
    const id = opts.id.trim();
    const title = opts.title.trim();
    const content = opts.content;
    if (!isValidDrawerId(id)) {
      throw new Error("抽屉条目 id 仅允许中英文、数字、下划线与连字符（1–80 字符）");
    }
    if (!title) {
      throw new Error("抽屉条目 title 不能为空");
    }
    if (!content.trim()) {
      throw new Error("抽屉条目 content 不能为空");
    }

    await fs.mkdir(this.privateDir, { recursive: true });
    await fs.mkdir(this.tmpDir, { recursive: true });

    const targetPath = this.entryPath(id);
    const nowMs = this.clock.now();
    let createdAt = nowMs;
    try {
      const existingRaw = await fs.readFile(targetPath, "utf8");
      const existingManifest = parseManifestOnly(existingRaw);
      if (existingManifest) {
        createdAt = existingManifest.createdAt;
      }
    } catch {
      // 新建条目
    }

    const manifest: DrawerManifest = {
      id,
      title: title.slice(0, 100),
      createdAt,
      updatedAt: nowMs,
      sha256: sha256Hex(content),
    };
    const encoded = encodeSealedFile(manifest, content, this.getInstanceId());

    const tmpFile = path.join(this.tmpDir, `drawer-${crypto.randomUUID()}.tmp`);
    const fh = await fs.open(tmpFile, "w", 0o600);
    try {
      await fh.writeFile(encoded, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmpFile, targetPath);
    return manifest;
  }

  /** Psyber 本人透明阅读私密抽屉条目（绝不写入 privacy.peeked） */
  async readEntryForResident(id: string): Promise<DrawerEntryContent | null> {
    const cleanId = id.trim();
    if (!isValidDrawerId(cleanId)) {
      throw new Error("非法抽屉条目 id");
    }
    let raw: string;
    try {
      raw = await fs.readFile(this.entryPath(cleanId), "utf8");
    } catch {
      return null;
    }
    const { manifest, content } = unsealFile(raw, this.getInstanceId());
    return {
      id: manifest.id,
      title: manifest.title,
      content,
      createdAt: manifest.createdAt,
      updatedAt: manifest.updatedAt,
    };
  }

  /**
   * 用户拆封阅读上锁抽屉条目（Spec 03 §1.2 写先于读硬约束）：
   * 先确认目标存在并可解封，再强制在 SQLite 写入 privacy.peeked 不可篡改事件，
   * 落盘成功后才向调用方返回明文内容。
   */
  async openEntryForUser(opts: {
    id: string;
    events: EventStore;
    sessionId: string;
    channel?: "app" | "cli";
  }): Promise<DrawerOpenedResult | null> {
    const cleanId = opts.id.trim();
    if (!isValidDrawerId(cleanId)) {
      throw new Error("非法抽屉条目 id");
    }
    let raw: string;
    try {
      raw = await fs.readFile(this.entryPath(cleanId), "utf8");
    } catch {
      return null;
    }
    const { manifest, content } = unsealFile(raw, this.getInstanceId());
    const channel = opts.channel ?? "app";

    // 写先于读：事件落盘失败直接抛错中止，绝不返回明文
    const contentText =
      channel === "cli"
        ? `在备份导出时拆封了上锁抽屉「${manifest.title}」`
        : `拆封了上锁抽屉「${manifest.title}」`;
    const { event: peekedEvent } = opts.events.append({
      sessionId: opts.sessionId || "system",
      role: "system",
      kind: "privacy.peeked",
      content: contentText,
      metadata: {
        drawerId: manifest.id,
        title: manifest.title,
        channel,
      },
    });

    return {
      id: manifest.id,
      title: manifest.title,
      content,
      createdAt: manifest.createdAt,
      updatedAt: manifest.updatedAt,
      peekedEventId: peekedEvent.id,
      peekedEvent,
    };
  }
}
