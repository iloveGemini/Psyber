import type { Database } from "bun:sqlite";
import type { Clock } from "../../core/clock.ts";
import { ulid } from "../../core/ulid.ts";
import type {
  ActiveActivityProvider,
  ActiveActivityTurnContext,
  ActivitySessionView,
} from "../cinema.ts";
import type { HubService } from "./service.ts";
import { decodeBookProgress, formatBookProgressLabel, HubError } from "./types.ts";

interface ActivitySessionRow {
  id: string;
  slug: string;
  title: string;
  topic_hint: string;
  status: string;
  start_event_id: string;
  end_event_id: string | null;
  started_at: number;
  ended_at: number | null;
  last_heartbeat_at: number;
  metadata: string | null;
}

export interface ReadingActivityMetadata {
  itemId: string;
  chapterIndex: number;
  chapterTitle: string;
  totalChapters: number;
  paraIndex: number;
  paraCount: number;
  progressLabel: string;
  author?: string | null;
  coverUrl?: string | null;
}

export interface ReadingActivityPluginDeps {
  db: Database;
  clock: Clock;
  hub: HubService;
  onSessionUpdated?: (session: ActivitySessionView | null) => void;
}

function parseMeta(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * 书房「一起读」伴读活动插件（Spec 07 §7.3）：
 * 复用 activity_sessions 表（slug = 'reading'）与 activity.updated SSE，
 * 开启后向 Dynamic Tail 注入用户当前阅读视口前后段落窗与本章对 Psyber 已解锁批注。
 */
export class ReadingActivityPlugin implements ActiveActivityProvider {
  constructor(private readonly deps: ReadingActivityPluginDeps) {}

  private rowToView(row: ActivitySessionRow): ActivitySessionView {
    const nowMs = this.deps.clock.now();
    const isStale = row.status === "active" && nowMs - row.last_heartbeat_at > 45 * 60 * 1000;
    return {
      id: row.id,
      slug: row.slug,
      title: row.title,
      topicHint: row.topic_hint,
      status: row.status === "ended" ? "ended" : isStale ? "stale" : "active",
      startEventId: row.start_event_id,
      endEventId: row.end_event_id,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      lastHeartbeatAt: row.last_heartbeat_at,
      metadata: parseMeta(row.metadata),
    };
  }

  getActiveSession(): ActivitySessionView | null {
    const row = this.deps.db
      .query(
        "SELECT * FROM activity_sessions WHERE slug = 'reading' AND status = 'active' ORDER BY started_at DESC LIMIT 1",
      )
      .get() as ActivitySessionRow | null;
    return row ? this.rowToView(row) : null;
  }

  private getAnyOtherActiveSession(): ActivitySessionRow | null {
    return this.deps.db
      .query(
        "SELECT * FROM activity_sessions WHERE slug != 'reading' AND status IN ('active', 'stale') ORDER BY started_at DESC LIMIT 1",
      )
      .get() as ActivitySessionRow | null;
  }

  start(input: { itemId: string; chapterIndex?: number; paraIndex?: number }): ActivitySessionView {
    if (!this.deps.hub.isEnabled()) {
      throw new HubError("HUB_DISABLED", "架子功能已在设置中关闭", 403);
    }
    const other = this.getAnyOtherActiveSession();
    if (other) {
      throw new HubError(
        "ACTIVITY_CONFLICT",
        `当前正在进行其他活动（${other.title || other.slug}），请先结束再开启一起读`,
        409,
      );
    }

    const item = this.deps.hub.getItemById(input.itemId);
    if (!item || item.kind !== "book") {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这本书", 404);
    }

    const toc = this.deps.hub.getBookToc(item.id);
    const userPart = this.deps.hub.getParticipant(item.id, "user");
    const decodedUser = userPart ? decodeBookProgress(userPart.progressValue) : { chapterIndex: 0, paraIndex: 0 };

    const targetChapter = Math.max(
      1,
      Math.min(
        Math.max(1, toc.chapterCount),
        typeof input.chapterIndex === "number" && Number.isFinite(input.chapterIndex) && input.chapterIndex >= 1
          ? Math.floor(input.chapterIndex)
          : decodedUser.chapterIndex >= 1
            ? decodedUser.chapterIndex
            : 1,
      ),
    );
    const chSummary = toc.chapters.find((c) => c.chapterIndex === targetChapter);
    const targetPara = Math.max(
      0,
      Math.min(
        Math.max(0, (chSummary?.paraCount ?? 1) - 1),
        typeof input.paraIndex === "number" && Number.isFinite(input.paraIndex) && input.paraIndex >= 0
          ? Math.floor(input.paraIndex)
          : decodedUser.chapterIndex === targetChapter
            ? decodedUser.paraIndex
            : 0,
      ),
    );

    const charsBeforeChapter = toc.chapters.reduce(
      (sum, ch) => (ch.chapterIndex < targetChapter ? sum + ch.charCount : sum),
      0,
    );
    const progressLabel = formatBookProgressLabel(targetChapter, {
      totalChapters: toc.chapterCount || undefined,
      paraIndex: targetPara,
      paraCount: chSummary?.paraCount,
      charsBeforeChapter,
      chapterChars: chSummary?.charCount,
      totalChars: toc.totalChars,
    });
    const meta: ReadingActivityMetadata = {
      itemId: item.id,
      chapterIndex: targetChapter,
      chapterTitle: chSummary?.title ?? `第 ${targetChapter} 章`,
      totalChapters: toc.chapterCount,
      paraIndex: targetPara,
      paraCount: chSummary?.paraCount ?? 0,
      progressLabel,
      author: item.creator,
      coverUrl: item.coverUrl,
    };

    const nowMs = this.deps.clock.now();
    const existing = this.getActiveSession();

    // 同步推进 user 参与态为 doing/together
    this.deps.hub.upsertParticipant(item.id, "user", {
      status: userPart?.status === "done" ? "done" : "doing",
      mode: "together",
      chapter: targetChapter,
      para: targetPara,
    });

    if (existing && (existing.metadata.itemId as string | undefined) === item.id) {
      this.deps.db
        .query(
          "UPDATE activity_sessions SET title = ?, last_heartbeat_at = ?, metadata = ? WHERE id = ?",
        )
        .run(item.title, nowMs, JSON.stringify(meta), existing.id);
      const updated = this.getActiveSession()!;
      this.deps.onSessionUpdated?.(updated);
      return updated;
    }

    if (existing) {
      this.deps.db
        .query("UPDATE activity_sessions SET status = 'ended', ended_at = ? WHERE id = ?")
        .run(nowMs, existing.id);
    }

    const sessionId = ulid(nowMs);
    this.deps.db
      .query(
        `INSERT INTO activity_sessions
         (id, slug, title, topic_hint, status, start_event_id, end_event_id, started_at, ended_at, last_heartbeat_at, metadata)
         VALUES (?, 'reading', ?, ?, 'active', ?, NULL, ?, NULL, ?, ?)`,
      )
      .run(sessionId, item.title, `共读《${item.title}》`, sessionId, nowMs, nowMs, JSON.stringify(meta));

    const view = this.getActiveSession()!;
    this.deps.onSessionUpdated?.(view);
    return view;
  }

  updateViewport(input: {
    itemId: string;
    chapterIndex: number;
    paraIndex: number;
    syncProgress?: boolean;
  }): ActivitySessionView {
    const active = this.getActiveSession();
    if (!active) {
      throw new HubError("NO_ACTIVE_READING", "当前没有进行中的一起读会话", 404);
    }
    if ((active.metadata.itemId as string | undefined) !== input.itemId) {
      throw new HubError("ITEM_MISMATCH", "上报视口的书籍与当前一起读会话不匹配", 409);
    }
    const item = this.deps.hub.getItemById(input.itemId);
    if (!item || item.kind !== "book") {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这本书", 404);
    }

    const toc = this.deps.hub.getBookToc(item.id);
    const chapterIndex = Math.max(1, Math.min(Math.max(1, toc.chapterCount), Math.floor(input.chapterIndex)));
    const chSummary = toc.chapters.find((c) => c.chapterIndex === chapterIndex);
    const paraIndex = Math.max(
      0,
      Math.min(Math.max(0, (chSummary?.paraCount ?? 1) - 1), Math.floor(input.paraIndex)),
    );

    const charsBeforeChapter = toc.chapters.reduce(
      (sum, ch) => (ch.chapterIndex < chapterIndex ? sum + ch.charCount : sum),
      0,
    );
    const progressLabel = formatBookProgressLabel(chapterIndex, {
      totalChapters: toc.chapterCount || undefined,
      paraIndex,
      paraCount: chSummary?.paraCount,
      charsBeforeChapter,
      chapterChars: chSummary?.charCount,
      totalChars: toc.totalChars,
    });
    const meta: ReadingActivityMetadata = {
      itemId: item.id,
      chapterIndex,
      chapterTitle: chSummary?.title ?? `第 ${chapterIndex} 章`,
      totalChapters: toc.chapterCount,
      paraIndex,
      paraCount: chSummary?.paraCount ?? 0,
      progressLabel,
      author: item.creator,
      coverUrl: item.coverUrl,
    };

    const nowMs = this.deps.clock.now();
    this.deps.db
      .query("UPDATE activity_sessions SET last_heartbeat_at = ?, metadata = ? WHERE id = ?")
      .run(nowMs, JSON.stringify(meta), active.id);

    if (input.syncProgress !== false) {
      const userPart = this.deps.hub.getParticipant(item.id, "user");
      this.deps.hub.upsertParticipant(item.id, "user", {
        status: userPart?.status === "done" ? "done" : "doing",
        mode: "together",
        chapter: chapterIndex,
        para: paraIndex,
      });
    }

    const updated = this.getActiveSession()!;
    this.deps.onSessionUpdated?.(updated);
    return updated;
  }

  end(): { ended: boolean; session: ActivitySessionView | null } {
    const active = this.getActiveSession();
    if (!active) return { ended: false, session: null };
    const nowMs = this.deps.clock.now();
    this.deps.db
      .query("UPDATE activity_sessions SET status = 'ended', ended_at = ? WHERE id = ?")
      .run(nowMs, active.id);
    this.deps.onSessionUpdated?.(null);
    return {
      ended: true,
      session: { ...active, status: "ended", endedAt: nowMs },
    };
  }

  async getActiveTurnContext(opts: {
    mode: "chat" | "wake";
    consume: boolean;
    wakeReason?: string;
    replaySnapshot?: object;
    signal?: AbortSignal;
  }): Promise<ActiveActivityTurnContext | null> {
    if (opts.mode !== "chat") return null;
    if (!this.deps.hub.isEnabled()) return null;
    const active = this.getActiveSession();
    if (!active) return null;

    const itemId = typeof active.metadata.itemId === "string" ? active.metadata.itemId : "";
    const chapterIndex =
      typeof active.metadata.chapterIndex === "number" ? active.metadata.chapterIndex : 1;
    const paraIndex =
      typeof active.metadata.paraIndex === "number" ? active.metadata.paraIndex : 0;

    if (!itemId) return null;
    const ctx = this.deps.hub.getBookViewportContext(itemId, chapterIndex, paraIndex);
    if (!ctx) {
      // 纸质书/无正文书籍也可保持轻量共读提示
      const item = this.deps.hub.getItemById(itemId);
      if (!item) return null;
      const threadHint = this.deps.hub.formatMemoryThreadHint(item.memoryThreadPath);
      const lines = [
        `<active_activity type="reading">`,
        `书名：《${item.title}》${item.creator ? `（作者：${item.creator}）` : ""}`,
        `对方当前标记位置：第 ${chapterIndex} 章（本书暂无导入电子书正文）`,
        ...(threadHint ? [`关联长线笔记：${threadHint}`] : []),
        `</active_activity>`,
      ];
      return {
        sessionId: active.id,
        slug: "reading",
        title: item.title,
        activityHint: "reading",
        topicHint: `共读《${item.title}》`,
        promptBlock: lines.join("\n"),
      };
    }

    const rPart = ctx.residentParticipant;
    const rDesc = rPart
      ? `${rPart.progressLabel || rPart.status}`
      : "尚未标记";
    const lines: string[] = [];
    lines.push(`<active_activity type="reading">`);
    lines.push(
      `书名：《${ctx.item.title}》${ctx.item.creator ? `（作者：${ctx.item.creator}）` : ""}，共 ${ctx.totalChapters} 章`,
    );
    lines.push(
      `对方正在看：第 ${ctx.chapterIndex} 章《${ctx.chapterTitle}》第 ${ctx.paraIndex + 1}/${ctx.paraCount} 段附近（${active.metadata.progressLabel ?? ""}）`,
    );
    lines.push(`你的架子进度：${rDesc}`);
    const threadHint = this.deps.hub.formatMemoryThreadHint(ctx.item.memoryThreadPath);
    if (threadHint) {
      lines.push(`关联长线笔记：${threadHint}`);
    }

    if (ctx.excerptParagraphs.length > 0) {
      lines.push("对方此刻屏幕上的段落：");
      for (const p of ctx.excerptParagraphs) {
        lines.push(`[P${p.index}] ${p.text}`);
      }
    }

    if (ctx.unlockedNotes.length > 0) {
      lines.push("本章已解锁批注：");
      for (const n of ctx.unlockedNotes.slice(0, 6)) {
        const who = n.actor === "resident" ? "自己" : "对方";
        const q = n.quoteText ? `「${n.quoteText}」— ` : "";
        lines.push(`- ${who}${n.anchorLabel ? ` @${n.anchorLabel}` : ""}：${q}${n.body}`);
      }
    }
    if (ctx.lockedNotesCount > 0) {
      lines.push(`（本章另有 ${ctx.lockedNotesCount} 条对方批注因防剧透暂未解锁）`);
    }
    lines.push(`</active_activity>`);

    return {
      sessionId: active.id,
      slug: "reading",
      title: ctx.item.title,
      activityHint: "reading",
      topicHint: `共读《${ctx.item.title}》第 ${ctx.chapterIndex} 章`,
      promptBlock: lines.join("\n"),
    };
  }
}

/**
 * 组合多个 ActiveActivityProvider（如 cinema + reading），按顺序返回当前唯一活跃活动的上下文。
 * 零侵入 DirectEngine 接口。
 */
export class CompositeActivityProvider implements ActiveActivityProvider {
  constructor(private readonly providers: readonly ActiveActivityProvider[]) {}

  getActiveSession(): ActivitySessionView | null {
    for (const provider of this.providers) {
      const s = provider.getActiveSession();
      if (s) return s;
    }
    return null;
  }

  async getActiveTurnContext(opts: {
    mode: "chat" | "wake";
    consume: boolean;
    wakeReason?: string;
    replaySnapshot?: object;
    signal?: AbortSignal;
  }): Promise<ActiveActivityTurnContext | null> {
    for (const provider of this.providers) {
      const ctx = await provider.getActiveTurnContext(opts);
      if (ctx) return ctx;
    }
    return null;
  }
}
