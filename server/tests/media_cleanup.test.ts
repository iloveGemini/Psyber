import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { VirtualClock } from "../src/core/clock.ts";
import { initDataDir, loadOrCreateConfig } from "../src/core/config.ts";
import { openDatabase, runMigrations } from "../src/core/db.ts";
import { MediaStore } from "../src/core/media.ts";
import {
  extractMediaHashesFromText,
  runMediaCleanup,
} from "../src/core/media_cleanup.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import type { ChatModelClient } from "../src/llm/client.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "psyber-media-cleanup-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function mediaDiskPath(dataDir: string, hash: string, ext: string): string {
  return path.join(dataDir, "media", hash.slice(0, 2), `${hash}.${ext}`);
}

async function fileExists(absPath: string): Promise<boolean> {
  try {
    await fs.access(absPath);
    return true;
  } catch {
    return false;
  }
}

const DUMMY_CHAT_MODEL: ChatModelClient = {
  contextWindow: 128_000,
  async *stream() {
    yield { type: "text_delta", delta: "ok" };
  },
};

describe("media_cleanup 引用感知分级清理", () => {
  test("extractMediaHashesFromText 能识别多种引用格式并统一小写", () => {
    const h1 = "a".repeat(64);
    const h2 = "B".repeat(64);
    const h3 = "c".repeat(64);
    const h4 = "d".repeat(64);
    const text = [
      `内联图：[image:media:${h1}]`,
      `API 路径：/api/v1/media/${h2}`,
      `相对路径：media/${h3}.png`,
      `分桶路径：media/dd/${h4}.jpg`,
      `非法短串：media:12345`,
    ].join("\n");

    const found = extractMediaHashesFromText(text);
    expect(found.size).toBe(4);
    expect(found.has(h1)).toBe(true);
    expect(found.has(h2.toLowerCase())).toBe(true);
    expect(found.has(h3)).toBe(true);
    expect(found.has(h4)).toBe(true);
  });

  test("按来源分级淘汰（瞬态 24h vs 聊天 30d），并保护所有 GC Roots 与活跃伴看会话", async () => {
    const dataDir = await makeTempDir();
    const baseMs = Date.UTC(2026, 4, 1, 0, 0, 0);
    const clock = new VirtualClock(baseMs);
    await initDataDir(dataDir);
    const config = await loadOrCreateConfig(dataDir, clock.now());
    const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
    runMigrations(db, clock.now());
    const media = new MediaStore(db, dataDir);

    const save = (tag: string, origin: Parameters<MediaStore["save"]>[0]["origin"], activitySessionId?: string | null) =>
      media.save({
        bytes: new TextEncoder().encode(`payload-${tag}`),
        mimeType: origin === "system_audio" || origin === "music_listen" ? "audio/wav" : "image/png",
        origin,
        nowMs: clock.now(),
        activitySessionId,
      });

    // 1) 未引用瞬态资产（应在 24h 后淘汰）
    const unrefCinema = await save("unref-cinema", "cinema_frame");
    const unrefMusic = await save("unref-music", "music_listen");
    const unrefAudio = await save("unref-audio", "system_audio");

    // 2) 活跃伴看会话中的帧（即使超 24h 也不得在观影中途清理）
    db.query(
      `INSERT INTO activity_sessions (id, slug, title, topic_hint, status, start_event_id, started_at, last_heartbeat_at, metadata)
       VALUES ('act_live', 'cinema', '测试电影', '一起看测试电影', 'active', 'ev_start_1', ?, ?, '{}')`,
    ).run(baseMs, baseMs);
    const activeSessionFrame = await save("active-cinema-frame", "cinema_frame", "act_live");

    // 3) 未引用聊天与创作资产（24h 后不淘汰，30d 后淘汰）
    const unrefUpload = await save("unref-upload", "user_upload");
    const unrefCreative = await save("unref-creative", "creative");

    // 4) 结构性资产（永不淘汰）
    const stickerAsset = await save("sticker", "sticker");
    const hubCover = await save("hub-cover", "hub_cover");
    const hubBookImg = await save("hub-book-img", "hub_book_image");

    // 5) 被各类 GC Roots 引用的聊天/瞬态资产（永不淘汰）
    const avatarUser = await save("avatar-user", "user_upload");
    const avatarResident = await save("avatar-resident", "creative");
    config.avatars = { userHash: avatarUser.hash, residentHash: avatarResident.hash };

    const refByMemory = await save("ref-memory", "user_upload");
    await fs.writeFile(
      path.join(dataDir, "memory", "favorite", "fav-photo.md"),
      `---\ntitle: 收藏照片\n---\n留着这张图：/api/v1/media/${refByMemory.hash}\n`,
      "utf8",
    );

    const refByDesk = await save("ref-desk", "creative");
    await fs.mkdir(path.join(dataDir, "desk"), { recursive: true });
    await fs.writeFile(
      path.join(dataDir, "desk", "note.md"),
      `书桌附图：[image:media:${refByDesk.hash}]\n`,
      "utf8",
    );

    const refByPrivate = await save("ref-private", "user_upload");
    await fs.mkdir(path.join(dataDir, "private"), { recursive: true });
    await fs.writeFile(
      path.join(dataDir, "private", "diary.md"),
      `私密附图：media/${refByPrivate.hash}.png\n`,
      "utf8",
    );

    const refByDrawer = await save("ref-drawer", "user_upload");
    await fs.mkdir(path.join(dataDir, "user_drawer"), { recursive: true });
    await fs.writeFile(
      path.join(dataDir, "user_drawer", "box.md"),
      `抽屉附图：media:${refByDrawer.hash}\n`,
      "utf8",
    );

    const refByCollection = await save("ref-collection", "user_upload");
    db.query(
      `INSERT INTO user_collections (id, kind, title, media_hash, created_at, updated_at)
       VALUES ('col_1', 'image', '收藏截图', ?, ?, ?)`,
    ).run(refByCollection.hash, baseMs, baseMs);

    const refByHubNote = await save("ref-hub-note", "cinema_frame");
    db.query(
      `INSERT INTO hub_items (id, kind, title, created_by, created_at, updated_at)
       VALUES ('hub_1', 'screen', '测试片', 'user', ?, ?)`,
    ).run(baseMs, baseMs);
    db.query(
      `INSERT INTO hub_notes (id, item_id, actor, note_type, body, created_at, updated_at)
       VALUES ('hn_1', 'hub_1', 'user', 'note', ?, ?, ?)`,
    ).run(`关键一帧 media:${refByHubNote.hash}`, baseMs, baseMs);

    // 推进 25 小时：仅未引用瞬态资产过期，聊天媒体与所有受保护项全部保留
    clock.advance(25 * 3_600_000);
    const res25h = await runMediaCleanup({ db, dataDir, clock, config });
    expect(res25h.enabled).toBe(true);
    expect(res25h.deletedCount).toBe(3);
    expect(res25h.skippedActiveSessionCount).toBe(1);
    expect(new Set(res25h.deletedHashes)).toEqual(
      new Set([unrefCinema.hash, unrefMusic.hash, unrefAudio.hash]),
    );
    expect(res25h.freedBytes).toBeGreaterThan(0);

    // 磁盘已删，但 DB 行仍在且 expired = 1
    expect(await fileExists(mediaDiskPath(dataDir, unrefCinema.hash, unrefCinema.ext))).toBe(false);
    expect(media.get(unrefCinema.hash)?.expired).toBe(true);
    expect((await media.read(unrefCinema.hash))?.expired).toBe(true);

    // 未满 30 天的聊天上传与活跃伴看帧仍在
    expect(await fileExists(mediaDiskPath(dataDir, unrefUpload.hash, unrefUpload.ext))).toBe(true);
    expect(await fileExists(mediaDiskPath(dataDir, unrefCreative.hash, unrefCreative.ext))).toBe(true);
    expect(await fileExists(mediaDiskPath(dataDir, activeSessionFrame.hash, activeSessionFrame.ext))).toBe(true);

    // 推进至第 31 天并结束伴看会话：未引用聊天媒体 + 已结束伴看帧过期，所有 GC Roots 仍健在
    db.query("UPDATE activity_sessions SET status = 'ended' WHERE id = 'act_live'").run();
    clock.advance(30 * 86_400_000);
    const res31d = await runMediaCleanup({ db, dataDir, clock, config });
    expect(res31d.deletedCount).toBe(3);
    expect(new Set(res31d.deletedHashes)).toEqual(
      new Set([unrefUpload.hash, unrefCreative.hash, activeSessionFrame.hash]),
    );

    const mustSurvive = [
      stickerAsset,
      hubCover,
      hubBookImg,
      avatarUser,
      avatarResident,
      refByMemory,
      refByDesk,
      refByPrivate,
      refByDrawer,
      refByCollection,
      refByHubNote,
    ];
    for (const asset of mustSurvive) {
      expect(media.get(asset.hash)?.expired).toBe(false);
      expect(await fileExists(mediaDiskPath(dataDir, asset.hash, asset.ext))).toBe(true);
    }

    // 重传曾被淘汰的同字节文件时，应自动恢复磁盘文件并重置 expired = 0
    const revived = await media.save({
      bytes: new TextEncoder().encode("payload-unref-upload"),
      mimeType: "image/png",
      origin: "user_upload",
      nowMs: clock.now(),
    });
    expect(revived.hash).toBe(unrefUpload.hash);
    expect(media.get(revived.hash)?.expired).toBe(false);
    expect(await fileExists(mediaDiskPath(dataDir, revived.hash, revived.ext))).toBe(true);
    const readBack = await media.read(revived.hash);
    expect(readBack?.expired).toBe(false);
    expect(new TextDecoder().decode(readBack!.bytes)).toBe("payload-unref-upload");

    db.close();
  });

  test("配置开关 enabled=false 与 TTL=0 能按预期关闭对应清理", async () => {
    const dataDir = await makeTempDir();
    const baseMs = Date.UTC(2026, 4, 1, 0, 0, 0);
    const clock = new VirtualClock(baseMs);
    await initDataDir(dataDir);
    const config = await loadOrCreateConfig(dataDir, clock.now());
    const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
    runMigrations(db, clock.now());
    const media = new MediaStore(db, dataDir);

    const frame = await media.save({
      bytes: new TextEncoder().encode("frame-1"),
      mimeType: "image/png",
      origin: "cinema_frame",
      nowMs: clock.now(),
    });
    const upload = await media.save({
      bytes: new TextEncoder().encode("upload-1"),
      mimeType: "image/png",
      origin: "user_upload",
      nowMs: clock.now(),
    });

    clock.advance(45 * 86_400_000);

    // 1) 总开关关闭：零删除
    config.mediaCleanup = { enabled: false, transientTtlHours: 24, chatMediaTtlDays: 30 };
    const offRes = await runMediaCleanup({ db, dataDir, clock, config });
    expect(offRes.enabled).toBe(false);
    expect(offRes.deletedCount).toBe(0);
    expect(media.get(frame.hash)?.expired).toBe(false);

    // 2) 开启总开关但 chatMediaTtlDays = 0：只删瞬态帧，保留聊天图
    config.mediaCleanup = { enabled: true, transientTtlHours: 24, chatMediaTtlDays: 0 };
    const partialRes = await runMediaCleanup({ db, dataDir, clock, config });
    expect(partialRes.deletedCount).toBe(1);
    expect(partialRes.deletedHashes).toEqual([frame.hash]);
    expect(media.get(frame.hash)?.expired).toBe(true);
    expect(media.get(upload.hash)?.expired).toBe(false);

    db.close();
  });

  test("Settings API 读写与校验 mediaCleanup，清理后 GET /api/v1/media/:hash 返回 410 MEDIA_EXPIRED", async () => {
    const dataDir = await makeTempDir();
    const clock = new VirtualClock(Date.UTC(2026, 4, 1, 10, 0, 0));
    const runtime = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: DUMMY_CHAT_MODEL,
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
    });

    try {
      const issued = runtime.pairing.issueCode();
      const pairRes = await runtime.app.request("/api/v1/auth/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: issued.code, deviceName: "TestMac", platform: "macos" }),
      });
      const { token } = (await pairRes.json()) as { token: string };
      const authHeaders = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };

      // 默认设置
      const getRes = await runtime.app.request("/api/v1/settings", { headers: authHeaders });
      expect(getRes.status).toBe(200);
      const settings = (await getRes.json()) as {
        mediaCleanup: { enabled: boolean; transientTtlHours: number; chatMediaTtlDays: number };
      };
      expect(settings.mediaCleanup).toEqual({
        enabled: true,
        transientTtlHours: 24,
        chatMediaTtlDays: 30,
      });

      // 非法参数拦截
      const badRes = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ mediaCleanup: { chatMediaTtlDays: -5 } }),
      });
      expect(badRes.status).toBe(400);

      // 合法更新
      const patchRes = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ mediaCleanup: { transientTtlHours: 12, chatMediaTtlDays: 7 } }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as {
        settings: { mediaCleanup: { enabled: boolean; transientTtlHours: number; chatMediaTtlDays: number } };
      };
      expect(patched.settings.mediaCleanup).toEqual({
        enabled: true,
        transientTtlHours: 12,
        chatMediaTtlDays: 7,
      });

      // 上传一张聊天图并推进 8 天后触发清理，再请求 GET /api/v1/media/:hash 返回 410 MEDIA_EXPIRED
      const saved = await runtime.media.save({
        bytes: new TextEncoder().encode("ephemeral-chat-photo"),
        mimeType: "image/png",
        origin: "user_upload",
        nowMs: clock.now(),
      });
      clock.advance(8 * 86_400_000);
      const cleanRes = await runtime.triggerMediaCleanup();
      expect(cleanRes?.deletedHashes).toContain(saved.hash);

      const fetchExpired = await runtime.app.request(`/api/v1/media/${saved.hash}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(fetchExpired.status).toBe(410);
      const errBody = (await fetchExpired.json()) as { error: { code: string; message: string } };
      expect(errBody.error.code).toBe("MEDIA_EXPIRED");
      expect(errBody.error.message).toBe("该媒体文件已过期清理");
      // 小数 TTL 拦截（须为整数）
      const badFloatHours = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ mediaCleanup: { transientTtlHours: 1.5 } }),
      });
      expect(badFloatHours.status).toBe(400);

      const badFloatDays = await runtime.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ mediaCleanup: { chatMediaTtlDays: 7.5 } }),
      });
      expect(badFloatDays.status).toBe(400);
    } finally {
      await runtime.stop({ waitTimeoutMs: 2000 });
    }
  });

  test("默认 pinned 按来源分层，显式 pinned=true 受永久保护，且 v13 迁移归零历史非结构性 pinned", async () => {
    const dataDir = await makeTempDir();
    const baseMs = Date.UTC(2026, 4, 1, 0, 0, 0);
    const clock = new VirtualClock(baseMs);
    await initDataDir(dataDir);
    const config = await loadOrCreateConfig(dataDir, clock.now());
    const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
    runMigrations(db, clock.now());
    const media = new MediaStore(db, dataDir);

    // 结构性资产默认 pinned = true
    const sticker = await media.save({
      bytes: new TextEncoder().encode("pin-sticker"),
      mimeType: "image/png",
      origin: "sticker",
      nowMs: baseMs,
    });
    const cover = await media.save({
      bytes: new TextEncoder().encode("pin-cover"),
      mimeType: "image/png",
      origin: "hub_cover",
      nowMs: baseMs,
    });
    const bookImg = await media.save({
      bytes: new TextEncoder().encode("pin-book"),
      mimeType: "image/png",
      origin: "hub_book_image",
      nowMs: baseMs,
    });
    expect(media.get(sticker.hash)?.pinned).toBe(true);
    expect(media.get(cover.hash)?.pinned).toBe(true);
    expect(media.get(bookImg.hash)?.pinned).toBe(true);

    // 非结构性资产默认 pinned = false
    const upload = await media.save({
      bytes: new TextEncoder().encode("unpin-upload"),
      mimeType: "image/png",
      origin: "user_upload",
      nowMs: baseMs,
    });
    const creative = await media.save({
      bytes: new TextEncoder().encode("unpin-creative"),
      mimeType: "image/png",
      origin: "creative",
      nowMs: baseMs,
    });
    const frame = await media.save({
      bytes: new TextEncoder().encode("unpin-frame"),
      mimeType: "image/png",
      origin: "cinema_frame",
      nowMs: baseMs,
    });
    const music = await media.save({
      bytes: new TextEncoder().encode("unpin-music"),
      mimeType: "audio/mpeg",
      origin: "music_listen",
      nowMs: baseMs,
    });
    const sysAudio = await media.save({
      bytes: new TextEncoder().encode("unpin-sysaudio"),
      mimeType: "audio/mp4",
      origin: "system_audio",
      nowMs: baseMs,
    });
    expect(media.get(upload.hash)?.pinned).toBe(false);
    expect(media.get(creative.hash)?.pinned).toBe(false);
    expect(media.get(frame.hash)?.pinned).toBe(false);
    expect(media.get(music.hash)?.pinned).toBe(false);
    expect(media.get(sysAudio.hash)?.pinned).toBe(false);

    // 显式 pinned: true 的普通上传超过 30 天仍受保护
    const explicitPinned = await media.save({
      bytes: new TextEncoder().encode("explicit-pinned-upload"),
      mimeType: "image/png",
      origin: "user_upload",
      nowMs: baseMs,
      pinned: true,
    });
    expect(media.get(explicitPinned.hash)?.pinned).toBe(true);

    clock.advance(40 * 86_400_000);
    const res = await runMediaCleanup({ db, dataDir, clock, config });
    expect(res.deletedHashes).not.toContain(explicitPinned.hash);
    expect(media.get(explicitPinned.hash)?.expired).toBe(false);
    expect(await fileExists(mediaDiskPath(dataDir, explicitPinned.hash, explicitPinned.ext))).toBe(true);

    // 模拟从 v12 升级到 v13：历史非结构性 pinned=1 归零，结构性保持 pinned=1
    db.query("DELETE FROM _migrations WHERE version = 13").run();
    db.query("UPDATE media_assets SET pinned = 1 WHERE hash = ?").run(explicitPinned.hash);
    runMigrations(db, clock.now());
    expect(media.get(explicitPinned.hash)?.pinned).toBe(false);
    expect(media.get(sticker.hash)?.pinned).toBe(true);
    expect(media.get(cover.hash)?.pinned).toBe(true);

    db.close();
  });

  test("stale 态伴看会话中的媒体帧同样豁免过期清理", async () => {
    const dataDir = await makeTempDir();
    const baseMs = Date.UTC(2026, 4, 1, 0, 0, 0);
    const clock = new VirtualClock(baseMs);
    await initDataDir(dataDir);
    const config = await loadOrCreateConfig(dataDir, clock.now());
    const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
    runMigrations(db, clock.now());
    const media = new MediaStore(db, dataDir);

    db.query(
      `INSERT INTO activity_sessions (id, slug, title, topic_hint, status, start_event_id, started_at, last_heartbeat_at, metadata)
       VALUES ('act_stale', 'cinema', '暂停电影', '一起看暂停电影', 'stale', 'ev_start_s', ?, ?, '{}')`,
    ).run(baseMs, baseMs);
    const staleFrame = await media.save({
      bytes: new TextEncoder().encode("stale-session-frame"),
      mimeType: "image/png",
      origin: "cinema_frame",
      nowMs: baseMs,
      activitySessionId: "act_stale",
    });

    clock.advance(25 * 3_600_000);
    const res = await runMediaCleanup({ db, dataDir, clock, config });
    expect(res.skippedActiveSessionCount).toBe(1);
    expect(res.deletedCount).toBe(0);
    expect(media.get(staleFrame.hash)?.expired).toBe(false);
    expect(await fileExists(mediaDiskPath(dataDir, staleFrame.hash, staleFrame.ext))).toBe(true);

    db.close();
  });

  test("GC Root 表查询异常时 fail-closed 中止清理且不删任何文件", async () => {
    const dataDir = await makeTempDir();
    const baseMs = Date.UTC(2026, 4, 1, 0, 0, 0);
    const clock = new VirtualClock(baseMs);
    await initDataDir(dataDir);
    const config = await loadOrCreateConfig(dataDir, clock.now());
    const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
    runMigrations(db, clock.now());
    const media = new MediaStore(db, dataDir);

    const frame = await media.save({
      bytes: new TextEncoder().encode("fail-closed-frame"),
      mimeType: "image/png",
      origin: "cinema_frame",
      nowMs: baseMs,
    });

    // 破坏 hub_notes 列名以触发 SQL 错误
    db.exec("ALTER TABLE hub_notes RENAME COLUMN body TO body_broken;");
    clock.advance(25 * 3_600_000);

    await expect(runMediaCleanup({ db, dataDir, clock, config })).rejects.toThrow();
    expect(media.get(frame.hash)?.expired).toBe(false);
    expect(await fileExists(mediaDiskPath(dataDir, frame.hash, frame.ext))).toBe(true);

    db.close();
  });

  test("过期重传变更 mimeType/ext 正确更新，活跃行同哈希可向更高保留层级提升", async () => {
    const dataDir = await makeTempDir();
    const baseMs = Date.UTC(2026, 4, 1, 0, 0, 0);
    const clock = new VirtualClock(baseMs);
    await initDataDir(dataDir);
    const config = await loadOrCreateConfig(dataDir, clock.now());
    const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
    runMigrations(db, clock.now());
    const media = new MediaStore(db, dataDir);

    // 1) 过期后以不同 mimeType 重传，应更新 ext 与 mimeType 且能正常 read
    const payloadA = new TextEncoder().encode("revive-mime-change");
    const first = await media.save({
      bytes: payloadA,
      mimeType: "image/png",
      origin: "cinema_frame",
      nowMs: baseMs,
    });
    expect(first.ext).toBe("png");

    clock.advance(25 * 3_600_000);
    await runMediaCleanup({ db, dataDir, clock, config });
    expect(media.get(first.hash)?.expired).toBe(true);

    const revived = await media.save({
      bytes: payloadA,
      mimeType: "image/jpeg",
      origin: "user_upload",
      nowMs: clock.now(),
    });
    expect(revived.hash).toBe(first.hash);
    expect(media.get(revived.hash)?.ext).toBe("jpg");
    expect(media.get(revived.hash)?.mimeType).toBe("image/jpeg");
    expect(media.get(revived.hash)?.origin).toBe("user_upload");
    expect(media.get(revived.hash)?.expired).toBe(false);
    const readBack = await media.read(revived.hash);
    expect(readBack?.expired).toBe(false);
    expect(readBack?.mimeType).toBe("image/jpeg");

    // 2) 活跃行从瞬态 cinema_frame 重传为 user_upload，origin 提升且清除 activity_session_id，过 25h 不被瞬态清理误删
    const payloadB = new TextEncoder().encode("promote-origin-tier");
    const savedFrame = await media.save({
      bytes: payloadB,
      mimeType: "image/png",
      origin: "cinema_frame",
      nowMs: clock.now(),
      activitySessionId: "act_old",
    });
    const promoted = await media.save({
      bytes: payloadB,
      mimeType: "image/png",
      origin: "user_upload",
      nowMs: clock.now() + 1000,
    });
    expect(promoted.hash).toBe(savedFrame.hash);
    expect(media.get(promoted.hash)?.origin).toBe("user_upload");
    const row = db
      .query("SELECT activity_session_id FROM media_assets WHERE hash = ?")
      .get(promoted.hash) as { activity_session_id: string | null };
    expect(row.activity_session_id).toBeNull();

    clock.advance(25 * 3_600_000);
    const res25h = await runMediaCleanup({ db, dataDir, clock, config });
    expect(res25h.deletedHashes).not.toContain(promoted.hash);
    expect(media.get(promoted.hash)?.expired).toBe(false);

    db.close();
  });
});
