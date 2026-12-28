import type { Database } from "bun:sqlite";
import { localDay, type Clock, type TurnEnvelope } from "../core/clock.ts";
import { buildSafeFtsQuery, tokenizeForFts } from "../core/fts.ts";
import { redactSecrets, redactUnknownJson } from "../core/redact.ts";
import { ulid } from "../core/ulid.ts";

export type EventRole = "user" | "assistant" | "tool" | "system" | "task";
export type EventKind =
  | "chat"
  | "door_note"
  | "wake"
  | "wake_trigger"
  | "cinema_relay"
  | "tool_step"
  | "tool_result"
  | "lesson_pin"
  | "memory_task"
  | "activity_event"
  | "door.updated"
  | "mood.updated"
  | "avatar.updated"
  | "privacy.peeked"
  | "share.opened"
  | "request.decided"
  | "hub.note.opened"
  | "hub.note.added"
  | "door_note.opened"
  | "music.listen_together"
  | "music.relay_queued"
  | "relationship.departed";
export type EventStatus = "active" | "candidate" | "discarded" | "deleted" | "retracted";

export interface StoredEvent {
  id: string;
  seq: number;
  sessionId: string;
  turnId: string | null;
  clientMessageId: string | null;
  groupId: string | null;
  version: number;
  status: EventStatus;
  role: EventRole;
  kind: EventKind;
  activity: string | null;
  content: string;
  thinking: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: number;
}

export interface StickerRecord {
  id: string;
  label: string;
  description: string;
  pack: string;
  mediaHash: string;
  useCount: number;
  lastUsedAt: number | null;
  userUseCount: number;
  userLastUsedAt: number | null;
  createdAt: number;
}

export interface AppendEventInput {
  sessionId: string;
  turnId?: string | null;
  clientMessageId?: string | null;
  groupId?: string | null;
  version?: number;
  role: EventRole;
  kind: EventKind;
  activity?: string | null;
  content: string;
  thinking?: string | null;
  metadata?: Record<string, unknown> | null;
}

/** 持久化的 Layer 1 基线比对快照（用于盘中漂移与跨日检测，重启后不丢锚点） */
export interface PersistedSessionBaselineSnapshot {
  localDay: string;
  shortTermState: string;
  upcomingDates: string;
  userStatusKey: string;
  residentStatusKey: string;
}

/** 持久化的活跃会话指针（存入 task_cursors['active_session']），确保换段未发言重启不复活旧段 */
export interface ActiveSessionRecord {
  sessionId: string;
  /** true 表示已切新段、尚未在本段发出首轮（首轮发送前惰性定格 continuity） */
  fresh: boolean;
  /** 换段截取「上一段末尾原话」时的事件 seq 上限（避免重启丢过渡或误吞新段排队消息） */
  carryOverUntilSeq?: number | null;
  /** 本段首轮定格后的 <continuity> 文本（同段与短停重启字节级复用，保护 Prompt Cache #1） */
  continuity?: string | null;
  /** 本段首轮定格后的 <session_baseline> 文本（同段短停重启字节级复用，保护 Prompt Cache #1） */
  sessionBaseline?: string | null;
  /** 本段最近一次已播报的 Layer 1 基线比对快照（随盘中漂移更新，重启不重复播报已发过的漂移） */
  sessionBaselineSnapshot?: PersistedSessionBaselineSnapshot | null;
}

interface EventRow {
  id: string;
  seq: number;
  session_id: string;
  turn_id: string | null;
  client_message_id: string | null;
  group_id: string | null;
  version: number;
  status: EventStatus;
  role: EventRole;
  kind: EventKind;
  activity: string | null;
  content: string;
  thinking: string | null;
  metadata: string | null;
  created_at: number;
}

function mapRow(row: EventRow): StoredEvent {
  return {
    id: row.id,
    seq: row.seq,
    sessionId: row.session_id,
    turnId: row.turn_id,
    clientMessageId: row.client_message_id,
    groupId: row.group_id,
    version: row.version,
    status: row.status,
    role: row.role,
    kind: row.kind,
    activity: row.activity,
    content: row.content,
    thinking: row.thinking,
    metadata: row.metadata ? (JSON.parse(row.metadata) as Record<string, unknown>) : null,
    createdAt: row.created_at,
  };
}

/**
 * 只追加原始事件账本：事务内保证 clientMessageId 幂等与 seq 单调递增，并提供游标与贴纸查询。
 */
export function resolveEventCursorSeq(
  db: Database,
  cursorId?: string | null,
): number | null {
  const trimmed = cursorId?.trim() ?? "";
  if (!trimmed) return 0;
  const row = db
    .query("SELECT seq FROM events WHERE id = ?")
    .get(trimmed) as { seq: number } | null;
  return row ? row.seq : null;
}

export class EventStore {
  constructor(
    private readonly db: Database,
    private readonly clock: Clock,
  ) {}

  append(input: AppendEventInput): { event: StoredEvent; deduplicated: boolean } {
    const tx = this.db.transaction(() => {
      if (input.clientMessageId) {
        const existing = this.db
          .query("SELECT * FROM events WHERE client_message_id = ?")
          .get(input.clientMessageId) as EventRow | null;
        if (existing) {
          return { row: existing, deduplicated: true };
        }
      }

      const nowMs = this.clock.now();
      const id = ulid(nowMs);
      const maxRow = this.db.query("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events").get() as {
        max_seq: number;
      };
      const nextSeq = maxRow.max_seq + 1;
      // 源头落库脱敏（Spec 01 §1.1）：任何进入 events 的正文、思考与 metadata 均自动替换为占位符
      const safeContent = redactSecrets(input.content).text;
      const safeThinking = input.thinking ? redactSecrets(input.thinking).text : null;
      const safeMetadata = input.metadata ? redactUnknownJson(input.metadata).value : null;
      this.db
        .query(
          `INSERT INTO events (
            id, seq, session_id, turn_id, client_message_id,
            group_id, version, status, role, kind,
            source, fonds, activity, content, thinking, metadata, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, 'live', '', ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          nextSeq,
          input.sessionId,
          input.turnId ?? null,
          input.clientMessageId ?? null,
          input.groupId ?? null,
          input.version ?? 1,
          input.role,
          input.kind,
          input.activity ?? null,
          safeContent,
          safeThinking,
          safeMetadata ? JSON.stringify(safeMetadata) : null,
          nowMs,
        );
      if (this.isSearchableChatEvent(input.role, input.kind)) {
        this.upsertEventFts(nextSeq, safeContent);
      }
      const inserted = this.db.query("SELECT * FROM events WHERE id = ?").get(id) as EventRow;
      return { row: inserted, deduplicated: false };
    });

    const result = tx();
    return { event: mapRow(result.row), deduplicated: result.deduplicated };
  }

  getById(id: string): StoredEvent | null {
    const row = this.db.query("SELECT * FROM events WHERE id = ?").get(id) as EventRow | null;
    return row ? mapRow(row) : null;
  }

  /** 将游标 eventId 反查为对应 seq（空游标返回 0；库中查无此 ID 返回 null 供调用方回退 id 比较） */
  resolveEventSeq(cursorId?: string | null): number | null {
    return resolveEventCursorSeq(this.db, cursorId);
  }

  /** 查找指定 turnId 对应的活跃用户消息（供原地无痕重试使用） */
  findUserEventByTurnId(turnId: string): StoredEvent | null {
    const row = this.db
      .query(
        `SELECT * FROM events
         WHERE turn_id = ? AND role = 'user' AND kind IN ('chat', 'door_note') AND status = 'active'
         ORDER BY seq DESC
         LIMIT 1`,
      )
      .get(turnId) as EventRow | null;
    return row ? mapRow(row) : null;
  }

  /** 判断指定 turnId 或用户消息 ID 是否已经成功落盘过活跃助手回复（不含中间 tool_step） */
  hasAssistantReplyForTurn(turnId: string, userEventId?: string): boolean {
    const row = userEventId
      ? this.db
          .query(
            `SELECT 1 FROM events
             WHERE role = 'assistant' AND kind IN ('chat', 'wake') AND status = 'active'
               AND (turn_id = ? OR json_extract(metadata, '$.inReplyTo') = ?)
             LIMIT 1`,
          )
          .get(turnId, userEventId)
      : this.db
          .query(
            `SELECT 1 FROM events
             WHERE turn_id = ? AND role = 'assistant' AND kind IN ('chat', 'wake') AND status = 'active'
             LIMIT 1`,
          )
          .get(turnId);
    return row !== null;
  }

  /**
   * 按 seq DESC 截取 limit 条活跃事件后翻转为 seq ASC（旧→新）返回，供聊天时间线分页。
   */
  listHistory(opts: { beforeId?: string; limit?: number } = {}): {
    items: StoredEvent[];
    hasMore: boolean;
    nextBefore: string | null;
    latestEventSeq: number;
  } {
    const limit = Math.min(100, Math.max(1, opts.limit ?? 50));
    let beforeSeq: number | null = null;
    if (opts.beforeId) {
      const anchor = this.db.query("SELECT seq FROM events WHERE id = ?").get(opts.beforeId) as {
        seq: number;
      } | null;
      if (anchor) beforeSeq = anchor.seq;
    }

    const rows = (
      beforeSeq !== null
        ? this.db
            .query(
              `SELECT * FROM events
               WHERE status IN ('active', 'retracted')
                 AND role != 'tool'
                 AND kind NOT IN ('tool_step', 'tool_result', 'lesson_pin', 'cinema_relay', 'hub.note.opened', 'hub.note.added', 'door_note.opened', 'music.listen_together', 'music.relay_queued')
                 AND seq < ?
               ORDER BY seq DESC
               LIMIT ?`,
            )
            .all(beforeSeq, limit + 1)
        : this.db
            .query(
              `SELECT * FROM events
               WHERE status IN ('active', 'retracted')
                 AND role != 'tool'
                 AND kind NOT IN ('tool_step', 'tool_result', 'lesson_pin', 'cinema_relay', 'hub.note.opened', 'hub.note.added', 'door_note.opened', 'music.listen_together', 'music.relay_queued')
               ORDER BY seq DESC
               LIMIT ?`,
            )
            .all(limit + 1)
    ) as EventRow[];

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const ordered = sliced.reverse().map(mapRow);

    const latestRow = this.db
      .query("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events")
      .get() as { max_seq: number };

    return {
      items: ordered,
      hasMore,
      nextBefore: hasMore && ordered.length > 0 ? ordered[0].id : null,
      latestEventSeq: latestRow.max_seq,
    };
  }

  softDelete(
    id: string,
    opts?: { activeSessionId?: string },
  ): {
    deleted: boolean;
    eventSeq: number | null;
    deletedIds: string[];
    code?: string;
    error?: string;
  } {
    const tx = this.db.transaction(() => {
      const row = this.db
        .query("SELECT id, seq, session_id, turn_id, status FROM events WHERE id = ?")
        .get(id) as {
        id: string;
        seq: number;
        session_id: string;
        turn_id: string | null;
        status: EventStatus;
      } | null;
      if (!row || (row.status !== "active" && row.status !== "retracted")) {
        return {
          deleted: false,
          eventSeq: null,
          deletedIds: [] as string[],
          code: "NOT_FOUND",
          error: "消息不存在或已删除",
        };
      }
      if (opts?.activeSessionId && row.session_id !== opts.activeSessionId) {
        return {
          deleted: false,
          eventSeq: null,
          deletedIds: [] as string[],
          code: "SESSION_LOCKED",
          error: "该消息属于已落记忆的旧会话，不支持删除",
        };
      }
      const targets = (
        row.turn_id
          ? this.db
              .query(
                `SELECT id, seq, role, kind FROM events
                 WHERE session_id = ?
                   AND status IN ('active', 'retracted', 'candidate')
                   AND (seq >= ? OR (turn_id = ? AND kind IN ('tool_step', 'tool_result', 'lesson_pin')))
                 ORDER BY seq ASC`,
              )
              .all(row.session_id, row.seq, row.turn_id)
          : this.db
              .query(
                `SELECT id, seq, role, kind FROM events
                 WHERE session_id = ?
                   AND status IN ('active', 'retracted', 'candidate')
                   AND seq >= ?
                 ORDER BY seq ASC`,
              )
              .all(row.session_id, row.seq)
      ) as Array<{ id: string; seq: number; role: EventRole; kind: EventKind }>;

      const delStmt = this.db.query("UPDATE events SET status = 'deleted' WHERE id = ?");
      const visibleDeletedIds: string[] = [];
      for (const t of targets) {
        delStmt.run(t.id);
        this.deleteEventFts(t.seq);
        if (
          t.role !== "tool" &&
          t.kind !== "tool_step" &&
          t.kind !== "tool_result" &&
          t.kind !== "lesson_pin" &&
          t.kind !== "cinema_relay"
        ) {
          visibleDeletedIds.push(t.id);
        }
      }
      return { deleted: true, eventSeq: row.seq, deletedIds: visibleDeletedIds };
    });
    return tx();
  }

  /**
   * 双向社交撤回（Spec 04 §4）：只允许撤回自己的活跃消息，标记 status = 'retracted'，
   * 保留原文在数据库列中以实现不对称可见性（用户撤回对Psyber隐藏，Psyber撤回仅对前端隐藏）。
   */
  retract(
    id: string,
    by: "user" | "resident",
  ): { ok: true; event: StoredEvent } | { ok: false; code: string; error: string } {
    const tx = this.db.transaction(() => {
      const row = this.db.query("SELECT * FROM events WHERE id = ?").get(id) as EventRow | null;
      if (!row) {
        return { ok: false as const, code: "NOT_FOUND", error: "找不到这条消息" };
      }
      if (row.status === "retracted") {
        return { ok: false as const, code: "ALREADY_RETRACTED", error: "这条消息已经撤回过了" };
      }
      if (row.status !== "active") {
        return { ok: false as const, code: "NOT_RETRACTABLE", error: "只能撤回当前活跃的消息" };
      }
      if (by === "user" && (row.role !== "user" || (row.kind !== "chat" && row.kind !== "door_note"))) {
        return { ok: false as const, code: "FORBIDDEN_RETRACT", error: "只能撤回自己发送的消息" };
      }
      if (by === "resident" && (row.role !== "assistant" || (row.kind !== "chat" && row.kind !== "wake"))) {
        return { ok: false as const, code: "FORBIDDEN_RETRACT", error: "只能撤回自己说过的话" };
      }

      const meta: Record<string, unknown> = row.metadata
        ? (JSON.parse(row.metadata) as Record<string, unknown>)
        : {};
      meta.retractedBy = by;
      meta.retractedAt = this.clock.now();
      this.db
        .query("UPDATE events SET status = 'retracted', metadata = ? WHERE id = ?")
        .run(JSON.stringify(meta), id);
      this.deleteEventFts(row.seq);
      const updated = this.db.query("SELECT * FROM events WHERE id = ?").get(id) as EventRow;
      return { ok: true as const, event: mapRow(updated) };
    });
    return tx();
  }

  /**
   * 按精准原文子串查找Psyber可撤回的活跃消息（防止模型幻觉乱撤）：
   * 必须匹配且仅匹配 1 条；0 条或多条均拒绝撤回。
   */
  findRetractableAssistantMessage(
    sessionId: string,
    quote: string,
  ): { event?: StoredEvent; error?: string } {
    const needle = quote.trim();
    if (!needle) {
      return { error: "请精准引用要撤回的那句话中的一段原文，不能留空。" };
    }
    const rows = this.db
      .query(
        `SELECT * FROM events
         WHERE session_id = ? AND role = 'assistant' AND status = 'active'
           AND kind IN ('chat', 'wake')
         ORDER BY seq ASC`,
      )
      .all(sessionId) as EventRow[];
    const matches = rows.filter((r) => r.content.includes(needle));
    if (matches.length === 0) {
      return { error: `我说过的话里没找到「${needle}」（已经撤回的不算）。` };
    }
    if (matches.length > 1) {
      return { error: `「${needle}」匹配到了 ${matches.length} 条回复，请多引用几个字精确定位。` };
    }
    return { event: mapRow(matches[0]) };
  }

  getCursor(taskKey: string): string | null {
    const row = this.db
      .query("SELECT last_event_id FROM task_cursors WHERE task_key = ?")
      .get(taskKey) as { last_event_id: string } | null;
    return row ? row.last_event_id : null;
  }

  setCursor(taskKey: string, lastEventId: string, meta?: Record<string, unknown>): void {
    this.db
      .query(
        `INSERT INTO task_cursors (task_key, last_event_id, meta_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(task_key) DO UPDATE SET
           last_event_id = excluded.last_event_id,
           meta_json = excluded.meta_json,
           updated_at = excluded.updated_at`,
      )
      .run(taskKey, lastEventId, meta ? JSON.stringify(meta) : null, this.clock.now());
  }

  countUnreadDoorNotes(afterEventId?: string | null): number {
    const cursor = afterEventId === undefined ? this.getCursor("door_notes_read") : afterEventId;
    const row = this.db
      .query(
        `SELECT COUNT(*) AS cnt FROM events
         WHERE role = 'user' AND kind = 'door_note' AND status = 'active' AND id > ?`,
      )
      .get(cursor ?? "") as { cnt: number };
    return row.cnt;
  }

  /**
   * 按 ORDER BY seq ASC 从旧到新查询未读门缝纸条（对齐 Spec 03 §1.1）：
   * 单轮最多分批返回 maxCount 条且总正文 ≤ maxChars 字符，并返回剩余未读条数供附注提示。
   */
  listUnreadDoorNotes(opts: { maxCount?: number; maxChars?: number } = {}): {
    items: StoredEvent[];
    remainingCount: number;
  } {
    const maxCount = Math.max(1, opts.maxCount ?? 10);
    const maxChars = Math.max(100, opts.maxChars ?? 2000);
    const cursor = this.getCursor("door_notes_read") ?? "";

    const rows = this.db
      .query(
        `SELECT * FROM events
         WHERE role = 'user' AND kind = 'door_note' AND status = 'active' AND id > ?
         ORDER BY seq ASC`,
      )
      .all(cursor) as EventRow[];

    const items: StoredEvent[] = [];
    let usedChars = 0;
    for (const row of rows) {
      if (items.length >= maxCount) break;
      const ev = mapRow(row);
      if (items.length > 0 && usedChars + ev.content.length > maxChars) break;
      items.push(ev);
      usedChars += ev.content.length;
    }

    return {
      items,
      remainingCount: Math.max(0, rows.length - items.length),
    };
  }

  /** 读取持久化的活跃会话状态（task_cursors['active_session']） */
  getActiveSessionState(): ActiveSessionRecord | null {
    const row = this.db
      .query("SELECT last_event_id, meta_json FROM task_cursors WHERE task_key = 'active_session'")
      .get() as { last_event_id: string; meta_json: string | null } | null;
    if (!row) return null;
    if (!row.meta_json) {
      return row.last_event_id ? { sessionId: row.last_event_id, fresh: false } : null;
    }
    try {
      const parsed = JSON.parse(row.meta_json) as Partial<ActiveSessionRecord>;
      const sessionId =
        typeof parsed.sessionId === "string" && parsed.sessionId.trim()
          ? parsed.sessionId.trim()
          : row.last_event_id;
      if (!sessionId) return null;
      const rawSnap = parsed.sessionBaselineSnapshot;
      const sessionBaselineSnapshot: PersistedSessionBaselineSnapshot | null =
        rawSnap &&
        typeof rawSnap === "object" &&
        !Array.isArray(rawSnap) &&
        typeof rawSnap.localDay === "string" &&
        typeof rawSnap.shortTermState === "string" &&
        typeof rawSnap.upcomingDates === "string" &&
        typeof rawSnap.userStatusKey === "string" &&
        typeof rawSnap.residentStatusKey === "string"
          ? {
              localDay: rawSnap.localDay,
              shortTermState: rawSnap.shortTermState,
              upcomingDates: rawSnap.upcomingDates,
              userStatusKey: rawSnap.userStatusKey,
              residentStatusKey: rawSnap.residentStatusKey,
            }
          : null;
      return {
        sessionId,
        fresh: parsed.fresh === true,
        carryOverUntilSeq:
          typeof parsed.carryOverUntilSeq === "number" && Number.isFinite(parsed.carryOverUntilSeq)
            ? parsed.carryOverUntilSeq
            : null,
        continuity: typeof parsed.continuity === "string" ? parsed.continuity : null,
        sessionBaseline: typeof parsed.sessionBaseline === "string" ? parsed.sessionBaseline : null,
        sessionBaselineSnapshot,
      };
    } catch {
      return row.last_event_id ? { sessionId: row.last_event_id, fresh: false } : null;
    }
  }

  /** 持久化活跃会话指针与首轮定格的 <continuity> / <session_baseline>（原子写入 task_cursors） */
  setActiveSessionState(state: ActiveSessionRecord): void {
    this.setCursor("active_session", state.sessionId, {
      sessionId: state.sessionId,
      fresh: state.fresh,
      carryOverUntilSeq: state.carryOverUntilSeq ?? null,
      continuity: state.continuity ?? null,
      sessionBaseline: state.sessionBaseline ?? null,
      sessionBaselineSnapshot: state.sessionBaselineSnapshot ?? null,
    });
  }

  /** 完整查询指定会话内的对话消息（按 seq ASC，不再用全局 limit 截断击穿缓存） */
  listSessionMessages(
    sessionId: string,
    opts: { excludeEventId?: string; excludeEventIds?: ReadonlySet<string>; beforeSeq?: number } = {},
  ): StoredEvent[] {
    const rows = (
      opts.beforeSeq !== undefined
        ? this.db
            .query(
              `SELECT * FROM events
               WHERE session_id = ? AND status IN ('active', 'retracted')
                 AND (
                   (role IN ('user', 'assistant', 'tool')
                     AND kind IN ('chat', 'door_note', 'wake', 'wake_trigger', 'tool_step', 'tool_result', 'cinema_relay'))
                   OR (role = 'system' AND kind = 'lesson_pin')
                 )
                 AND seq < ?
               ORDER BY seq ASC`,
            )
            .all(sessionId, opts.beforeSeq)
        : this.db
            .query(
              `SELECT * FROM events
               WHERE session_id = ? AND status IN ('active', 'retracted')
                 AND (
                   (role IN ('user', 'assistant', 'tool')
                     AND kind IN ('chat', 'door_note', 'wake', 'wake_trigger', 'tool_step', 'tool_result', 'cinema_relay'))
                   OR (role = 'system' AND kind = 'lesson_pin')
                 )
               ORDER BY seq ASC`,
            )
            .all(sessionId)
    ) as EventRow[];
    const mapped = rows.map(mapRow);
    const excludeIds = opts.excludeEventIds;
    if (!opts.excludeEventId && (!excludeIds || excludeIds.size === 0)) {
      return mapped;
    }
    return mapped.filter((e) => e.id !== opts.excludeEventId && !excludeIds?.has(e.id));
  }

  /** 查询指定会话最近 N 条活跃或已撤回对话消息（按 seq ASC 返回） */
  listRecentSessionMessages(sessionId: string, limit = 12): StoredEvent[] {
    const rows = this.db
      .query(
        `SELECT * FROM events
         WHERE session_id = ? AND status IN ('active', 'retracted')
           AND role IN ('user', 'assistant')
           AND kind IN ('chat', 'door_note', 'wake')
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(sessionId, Math.max(1, limit)) as EventRow[];
    return rows.reverse().map(mapRow);
  }

  /** 跨会话取最近 N 条对话（支持 maxSeq 截止点，避免把换段期间排队的新消息算进上一段原话） */
  listRecentMessages(limit = 12, maxSeq?: number | null): StoredEvent[] {
    const rows = (
      typeof maxSeq === "number" && Number.isFinite(maxSeq)
        ? this.db
            .query(
              `SELECT * FROM events
               WHERE status IN ('active', 'retracted')
                 AND role IN ('user', 'assistant')
                 AND kind IN ('chat', 'door_note', 'wake', 'cinema_relay')
                 AND seq <= ?
               ORDER BY seq DESC
               LIMIT ?`,
            )
            .all(maxSeq, Math.max(1, limit))
        : this.db
            .query(
              `SELECT * FROM events
               WHERE status IN ('active', 'retracted')
                 AND role IN ('user', 'assistant')
                 AND kind IN ('chat', 'door_note', 'wake', 'cinema_relay')
               ORDER BY seq DESC
               LIMIT ?`,
            )
            .all(Math.max(1, limit))
    ) as EventRow[];
    return rows.reverse().map(mapRow);
  }

  /** 返回最近一条有效对话的完整定位信息（含 id、seq、sessionId、createdAt） */
  getLatestChatEvent(): { id: string; seq: number; sessionId: string; createdAt: number } | null {
    const row = this.db
      .query(
        `SELECT id, seq, session_id, created_at FROM events
         WHERE status IN ('active', 'retracted')
           AND role IN ('user', 'assistant')
           AND kind IN ('chat', 'door_note', 'wake')
         ORDER BY seq DESC
         LIMIT 1`,
      )
      .get() as { id: string; seq: number; session_id: string; created_at: number } | null;
    if (!row) return null;
    return { id: row.id, seq: row.seq, sessionId: row.session_id, createdAt: row.created_at };
  }

  /** 返回最近一条有效对话所属的 sessionId 与时间，供重启恢复连续性 */
  getLatestChatSession(): { sessionId: string; lastMessageAt: number } | null {
    const latest = this.getLatestChatEvent();
    if (!latest) return null;
    return { sessionId: latest.sessionId, lastMessageAt: latest.createdAt };
  }

  hasMessagesInSession(sessionId: string): boolean {
    const row = this.db
      .query(
        `SELECT 1 AS hit FROM events
         WHERE session_id = ? AND status IN ('active', 'retracted')
           AND role IN ('user', 'assistant')
           AND kind IN ('chat', 'door_note', 'wake')
         LIMIT 1`,
      )
      .get(sessionId) as { hit: number } | null;
    return row !== null;
  }

  hasMessagesBeforeSession(sessionId: string): boolean {
    const row = this.db
      .query(
        `SELECT 1 AS hit FROM events
         WHERE session_id != ? AND status IN ('active', 'retracted')
           AND role IN ('user', 'assistant')
           AND kind IN ('chat', 'door_note', 'wake')
         LIMIT 1`,
      )
      .get(sessionId) as { hit: number } | null;
    return row !== null;
  }

  /** 将排队等待换段期间已落盘的用户事件重绑至换段后的新 sessionId，避免跨段错位 */
  rebindEventSessionId(eventId: string, newSessionId: string): void {
    this.db.query("UPDATE events SET session_id = ? WHERE id = ?").run(newSessionId, eventId);
  }

  /**
   * 将唤醒轮/忙碌轮排队期间提前落盘的用户事件顺延到最新 seq 尾部：
   * 保证时间线与后续模型回放严格呈现「在途轮回复 → 排队用户消息 → 本轮真实回复」，并同步迁移 event_fts rowid。
   */
  moveEventToTail(eventId: string): { moved: boolean; event: StoredEvent | null } {
    const tx = this.db.transaction(() => {
      const row = this.db
        .query("SELECT * FROM events WHERE id = ? AND status = 'active'")
        .get(eventId) as EventRow | null;
      if (!row) {
        return { moved: false, event: null as StoredEvent | null };
      }
      const latest = this.db
        .query("SELECT COALESCE(MAX(seq), 0) AS max_seq, COALESCE(MAX(created_at), 0) AS max_ts FROM events")
        .get() as { max_seq: number; max_ts: number };
      if (row.seq >= latest.max_seq) {
        return { moved: false, event: mapRow(row) };
      }
      const nextSeq = latest.max_seq + 1;
      const nextCreatedAt = Math.max(row.created_at, latest.max_ts);
      this.db
        .query("UPDATE events SET seq = ?, created_at = ? WHERE id = ?")
        .run(nextSeq, nextCreatedAt, eventId);
      if (this.isSearchableChatEvent(row.role, row.kind)) {
        this.deleteEventFts(row.seq);
        this.upsertEventFts(nextSeq, row.content);
      }
      const updated = this.db.query("SELECT * FROM events WHERE id = ?").get(eventId) as EventRow;
      return { moved: true, event: mapRow(updated) };
    });
    return tx();
  }

  /** 判断指定 seq 之后是否存在活跃/已撤回的对话轮事件（忽略偶发系统提示，用于安全判定断点续跑资格） */
  hasActiveConversationEventAfter(seq: number): boolean {
    const row = this.db
      .query(
        `SELECT 1 AS hit FROM events
         WHERE seq > ?
           AND status IN ('active', 'retracted')
           AND role IN ('user', 'assistant')
           AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger')
         LIMIT 1`,
      )
      .get(seq) as { hit: number } | null;
    return row !== null;
  }

  /** 更新用户事件的附件摘要状态与正文（pending / done / failed） */
  setAttachmentDigestState(
    eventId: string,
    state: { status: "pending" | "done" | "failed"; digest?: string | null },
  ): StoredEvent | null {
    const tx = this.db.transaction(() => {
      const row = this.db
        .query("SELECT * FROM events WHERE id = ? AND status != 'deleted'")
        .get(eventId) as EventRow | null;
      if (!row) return null;
      let meta: Record<string, unknown> = {};
      if (row.metadata) {
        try {
          const parsed = JSON.parse(row.metadata);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            meta = parsed as Record<string, unknown>;
          }
        } catch {
          meta = {};
        }
      }
      meta.attachmentDigestStatus = state.status;
      if (typeof state.digest === "string" && state.digest.trim().length > 0) {
        meta.attachmentDigest = redactSecrets(state.digest.trim()).text;
      } else if (state.digest === null) {
        delete meta.attachmentDigest;
      }
      this.db
        .query("UPDATE events SET metadata = ? WHERE id = ?")
        .run(JSON.stringify(meta), eventId);
      const updated = this.db.query("SELECT * FROM events WHERE id = ?").get(eventId) as EventRow;
      return mapRow(updated);
    });
    return tx();
  }

  /** 将轻量 digest 模型生成的附件文字摘要回填至用户事件的 metadata.attachmentDigest */
  setAttachmentDigest(eventId: string, digest: string): boolean {
    const cleaned = digest.trim();
    if (!cleaned) return false;
    return this.setAttachmentDigestState(eventId, { status: "done", digest: cleaned }) !== null;
  }

  /** 将当轮固化的长间隔时间提示回填至事件的 metadata.timeHint（只写一次，保护后续 Segment 2 Prompt Cache 稳定） */
  setTimeHint(eventId: string, timeHint: string): StoredEvent | null {
    const cleaned = timeHint.trim();
    if (!cleaned) return null;
    const tx = this.db.transaction(() => {
      const row = this.db
        .query("SELECT * FROM events WHERE id = ? AND status != 'deleted'")
        .get(eventId) as EventRow | null;
      if (!row) return null;
      let meta: Record<string, unknown> = {};
      if (row.metadata) {
        try {
          const parsed = JSON.parse(row.metadata);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            meta = parsed as Record<string, unknown>;
          }
        } catch {
          meta = {};
        }
      }
      meta.timeHint = cleaned;
      this.db
        .query("UPDATE events SET metadata = ? WHERE id = ?")
        .run(JSON.stringify(meta), eventId);
      const updated = this.db.query("SELECT * FROM events WHERE id = ?").get(eventId) as EventRow;
      return mapRow(updated);
    });
    return tx();
  }

  /** 将当轮固化的系统事件信封 <turn_event> 回填至事件的 metadata.turnEnvelope（只写一次，保护后续历史回放与重摇字节稳定） */
  setTurnEnvelope(eventId: string, envelope: TurnEnvelope): StoredEvent | null {
    if (!envelope || typeof envelope.rendered !== "string" || !envelope.rendered.trim()) return null;
    const tx = this.db.transaction(() => {
      const row = this.db
        .query("SELECT * FROM events WHERE id = ? AND status != 'deleted'")
        .get(eventId) as EventRow | null;
      if (!row) return null;
      let meta: Record<string, unknown> = {};
      if (row.metadata) {
        try {
          const parsed = JSON.parse(row.metadata);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            meta = parsed as Record<string, unknown>;
          }
        } catch {
          meta = {};
        }
      }
      meta.turnEnvelope = redactUnknownJson(envelope).value;
      this.db
        .query("UPDATE events SET metadata = ? WHERE id = ?")
        .run(JSON.stringify(meta), eventId);
      const updated = this.db.query("SELECT * FROM events WHERE id = ?").get(eventId) as EventRow;
      return mapRow(updated);
    });
    return tx();
  }

  /** 将伴看当轮实际送给模型的观影快照回填至用户事件的 metadata.cinemaSnapshot（仅供前端展示，绝不回灌历史上下文） */
  setCinemaSnapshot(eventId: string, snapshot: object): StoredEvent | null {
    const tx = this.db.transaction(() => {
      const row = this.db
        .query("SELECT * FROM events WHERE id = ? AND status != 'deleted'")
        .get(eventId) as EventRow | null;
      if (!row) return null;
      let meta: Record<string, unknown> = {};
      if (row.metadata) {
        try {
          const parsed = JSON.parse(row.metadata);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            meta = parsed as Record<string, unknown>;
          }
        } catch {
          meta = {};
        }
      }
      meta.cinemaSnapshot = redactUnknownJson(snapshot).value;
      this.db
        .query("UPDATE events SET metadata = ? WHERE id = ?")
        .run(JSON.stringify(meta), eventId);
      const updated = this.db.query("SELECT * FROM events WHERE id = ?").get(eventId) as EventRow;
      return mapRow(updated);
    });
    return tx();
  }

  /** 更新用户事件的当轮伴看剧情摘要状态与正文（pending / done / failed） */
  setCinemaDigestState(
    eventId: string,
    state: { status: "pending" | "done" | "failed"; digest?: string | null },
  ): StoredEvent | null {
    const tx = this.db.transaction(() => {
      const row = this.db
        .query("SELECT * FROM events WHERE id = ? AND status != 'deleted'")
        .get(eventId) as EventRow | null;
      if (!row) return null;
      let meta: Record<string, unknown> = {};
      if (row.metadata) {
        try {
          const parsed = JSON.parse(row.metadata);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            meta = parsed as Record<string, unknown>;
          }
        } catch {
          meta = {};
        }
      }
      meta.cinemaDigestStatus = state.status;
      if (typeof state.digest === "string" && state.digest.trim().length > 0) {
        meta.cinemaDigest = redactSecrets(state.digest.trim()).text;
      } else if (state.digest === null) {
        delete meta.cinemaDigest;
      }
      this.db
        .query("UPDATE events SET metadata = ? WHERE id = ?")
        .run(JSON.stringify(meta), eventId);
      const updated = this.db.query("SELECT * FROM events WHERE id = ?").get(eventId) as EventRow;
      return mapRow(updated);
    });
    return tx();
  }

  /** 冷启动续接原会话或删改回退时恢复最近一次带有效 usage 的助手回复总 Token 占用 */
  getLatestSessionUsageTokens(sessionId: string): number {
    const rows = this.db
      .query(
        `SELECT metadata FROM events
         WHERE session_id = ? AND role = 'assistant' AND kind IN ('chat', 'wake') AND status = 'active'
           AND metadata IS NOT NULL
         ORDER BY seq DESC
         LIMIT 20`,
      )
      .all(sessionId) as Array<{ metadata: string | null }>;
    for (const row of rows) {
      if (!row?.metadata) continue;
      try {
        const meta = JSON.parse(row.metadata) as {
          usage?: {
            totalTokens?: unknown;
            inputTokens?: unknown;
            outputTokens?: unknown;
            cacheReadTokens?: unknown;
            cacheWriteTokens?: unknown;
          };
        };
        const u = meta.usage;
        if (!u) continue;
        if (typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens) && u.totalTokens > 0) {
          return Math.floor(u.totalTokens);
        }
        const sum =
          (typeof u.inputTokens === "number" && Number.isFinite(u.inputTokens) ? u.inputTokens : 0) +
          (typeof u.outputTokens === "number" && Number.isFinite(u.outputTokens) ? u.outputTokens : 0) +
          (typeof u.cacheReadTokens === "number" && Number.isFinite(u.cacheReadTokens) ? u.cacheReadTokens : 0) +
          (typeof u.cacheWriteTokens === "number" && Number.isFinite(u.cacheWriteTokens) ? u.cacheWriteTokens : 0);
        if (Number.isFinite(sum) && sum > 0) {
          return Math.floor(sum);
        }
      } catch {
        continue;
      }
    }
    return 0;
  }

  getSticker(stickerId: string): StickerRecord | null {
    const row = this.db
      .query(
        `SELECT id, label, description, pack, media_hash, use_count, last_used_at,
                user_use_count, user_last_used_at, created_at
         FROM stickers WHERE id = ?`,
      )
      .get(stickerId) as {
      id: string;
      label: string;
      description: string;
      pack: string;
      media_hash: string;
      use_count: number;
      last_used_at: number | null;
      user_use_count: number;
      user_last_used_at: number | null;
      created_at: number;
    } | null;
    if (!row) return null;
    return {
      id: row.id,
      label: row.label,
      description: row.description ?? "",
      pack: row.pack,
      mediaHash: row.media_hash,
      useCount: row.use_count,
      lastUsedAt: row.last_used_at,
      userUseCount: row.user_use_count ?? 0,
      userLastUsedAt: row.user_last_used_at ?? null,
      createdAt: row.created_at,
    };
  }

  listStickers(limit = 32, orderBy: "recent" | "catalog" = "recent"): StickerRecord[] {
    // catalog 顺序按入库原序保留 manifest.json 编排（日常 -> 情绪 -> 静室 -> 自定义），不因使用频次打乱面板位置
    const orderClause =
      orderBy === "catalog"
        ? "ORDER BY created_at ASC, rowid ASC"
        : "ORDER BY last_used_at DESC, use_count DESC, id ASC";
    const rows = this.db
      .query(
        `SELECT id, label, description, pack, media_hash, use_count, last_used_at,
                user_use_count, user_last_used_at, created_at
         FROM stickers
         ${orderClause}
         LIMIT ?`,
      )
      .all(Math.max(1, limit)) as Array<{
      id: string;
      label: string;
      description: string;
      pack: string;
      media_hash: string;
      use_count: number;
      last_used_at: number | null;
      user_use_count: number;
      user_last_used_at: number | null;
      created_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      description: r.description ?? "",
      pack: r.pack,
      mediaHash: r.media_hash,
      useCount: r.use_count,
      lastUsedAt: r.last_used_at,
      userUseCount: r.user_use_count ?? 0,
      userLastUsedAt: r.user_last_used_at ?? null,
      createdAt: r.created_at,
    }));
  }

  incrementStickerUsage(stickerId: string, actor: "user" | "resident" = "resident"): void {
    const now = this.clock.now();
    if (actor === "user") {
      this.db
        .query(
          `UPDATE stickers
           SET use_count = use_count + 1,
               last_used_at = ?,
               user_use_count = user_use_count + 1,
               user_last_used_at = ?
           WHERE id = ?`,
        )
        .run(now, now, stickerId);
      return;
    }
    this.db
      .query("UPDATE stickers SET use_count = use_count + 1, last_used_at = ? WHERE id = ?")
      .run(now, stickerId);
  }

  getBedtimeNightDate(): string | null {
    const row = this.db
      .query("SELECT meta_json FROM task_cursors WHERE task_key = 'bedtime'")
      .get() as { meta_json: string | null } | null;
    if (!row?.meta_json) return null;
    try {
      const parsed = JSON.parse(row.meta_json) as { last_gist_date?: unknown };
      return typeof parsed.last_gist_date === "string" && parsed.last_gist_date
        ? parsed.last_gist_date
        : null;
    } catch {
      return null;
    }
  }

  getBedtimeLastRunAt(): number | null {
    const row = this.db
      .query("SELECT meta_json FROM task_cursors WHERE task_key = 'bedtime'")
      .get() as { meta_json: string | null } | null;
    if (!row?.meta_json) return null;
    try {
      const parsed = JSON.parse(row.meta_json) as { last_run_at?: unknown };
      return typeof parsed.last_run_at === "number" && Number.isFinite(parsed.last_run_at)
        ? parsed.last_run_at
        : null;
    } catch {
      return null;
    }
  }

  getOldestPendingWrapupMs(): number | null {
    const cursor = this.getCursor("daily_wrapup") ?? "";
    const cursorSeq = this.resolveEventSeq(cursor);
    const row = (
      cursorSeq !== null
        ? this.db
            .query(
              `SELECT created_at FROM events
               WHERE status IN ('active', 'retracted')
                 AND role IN ('user', 'assistant', 'tool')
                 AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result', 'cinema_relay')
                 AND seq > ?
               ORDER BY seq ASC
               LIMIT 1`,
            )
            .get(cursorSeq)
        : this.db
            .query(
              `SELECT created_at FROM events
               WHERE status IN ('active', 'retracted')
                 AND role IN ('user', 'assistant', 'tool')
                 AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result', 'cinema_relay')
                 AND id > ?
               ORDER BY seq ASC
               LIMIT 1`,
            )
            .get(cursor)
    ) as { created_at: number } | null;
    return row ? row.created_at : null;
  }

  getLastInteractionMs(): number | null {
    const row = this.db
      .query(
        `SELECT MAX(created_at) AS ts FROM events
         WHERE status = 'active'
           AND kind IN ('chat', 'wake', 'door_note')
           AND COALESCE(json_extract(metadata, '$.silent'), 0) != 1`,
      )
      .get() as { ts: number | null } | null;
    return typeof row?.ts === "number" ? row.ts : null;
  }

  /** 返回同会话内上一条有效互动时间戳（chat / door_note / 非静默 wake，用于判断是否固化长间隔时间提示；传 includeSilentWake 可回落参考静默唤醒） */
  getPreviousSessionInteractionMs(
    sessionId: string,
    opts: {
      excludeEventId?: string;
      excludeEventIds?: ReadonlySet<string>;
      beforeSeq?: number;
      includeSilentWake?: boolean;
    } = {},
  ): number | null {
    const silentClause = opts.includeSilentWake
      ? ""
      : "AND COALESCE(json_extract(metadata, '$.silent'), 0) != 1";
    const rows = (
      opts.beforeSeq !== undefined
        ? this.db
            .query(
              `SELECT id, created_at FROM events
               WHERE session_id = ?
                 AND status IN ('active', 'retracted')
                 AND role IN ('user', 'assistant')
                 AND kind IN ('chat', 'wake', 'door_note')
                 ${silentClause}
                 AND seq < ?
               ORDER BY seq DESC
               LIMIT 20`,
            )
            .all(sessionId, opts.beforeSeq)
        : this.db
            .query(
              `SELECT id, created_at FROM events
               WHERE session_id = ?
                 AND status IN ('active', 'retracted')
                 AND role IN ('user', 'assistant')
                 AND kind IN ('chat', 'wake', 'door_note')
                 ${silentClause}
               ORDER BY seq DESC
               LIMIT 20`,
            )
            .all(sessionId)
    ) as Array<{ id: string; created_at: number }>;
    for (const row of rows) {
      if (opts.excludeEventId && row.id === opts.excludeEventId) continue;
      if (opts.excludeEventIds?.has(row.id)) continue;
      return row.created_at;
    }
    return null;
  }

  /** 返回最近一条活跃用户消息时间戳（用于判断闹钟到点时是否处于真实对话窗口，防止自约 wake 绕过每日额度） */
  getLastUserMessageMs(): number | null {
    const row = this.db
      .query(
        `SELECT MAX(created_at) AS ts FROM events
         WHERE status = 'active' AND role = 'user' AND kind IN ('chat', 'door_note')`,
      )
      .get() as { ts: number | null } | null;
    return typeof row?.ts === "number" ? row.ts : null;
  }

  getLastWakeMs(): number | null {
    const row = this.db
      .query(
        `SELECT MAX(created_at) AS ts FROM events
         WHERE status = 'active' AND kind = 'wake'`,
      )
      .get() as { ts: number | null } | null;
    return typeof row?.ts === "number" ? row.ts : null;
  }

  getOldestUnreadDoorNoteMs(): number | null {
    const cursor = this.getCursor("door_notes_read") ?? "";
    const row = this.db
      .query(
        `SELECT created_at FROM events
         WHERE role = 'user' AND kind = 'door_note' AND status = 'active' AND id > ?
         ORDER BY seq ASC
         LIMIT 1`,
      )
      .get(cursor) as { created_at: number } | null;
    return row ? row.created_at : null;
  }

  /**
   * 标记 Psyber 留下的门缝纸条首次被用户点开拆封（幂等保留首次 openedAt，并写入 door_note.opened 系统事实回执）。
   */
  openDoorNote(
    id: string,
  ):
    | { ok: true; id: string; excerpt: string; openedAt: number; firstOpen: boolean }
    | { ok: false; error: string } {
    const tx = this.db.transaction(() => {
      const row = this.db
        .query(
          `SELECT * FROM events
           WHERE id = ? AND role = 'assistant' AND kind = 'door_note' AND status = 'active'
           LIMIT 1`,
        )
        .get(id) as EventRow | null;
      if (!row) {
        return { ok: false as const, error: "找不到对应的门缝纸条" };
      }
      const collapsed = (row.content ?? "").replace(/\s+/g, " ").trim();
      const chars = Array.from(collapsed);
      const excerpt = chars.length > 40 ? `${chars.slice(0, 40).join("")}…` : collapsed;
      let meta: Record<string, unknown> = {};
      if (row.metadata) {
        try {
          meta = JSON.parse(row.metadata) as Record<string, unknown>;
        } catch {
          meta = {};
        }
      }
      if (typeof meta.openedAt === "number") {
        return { ok: true as const, id, excerpt, openedAt: meta.openedAt, firstOpen: false };
      }
      const nowMs = this.clock.now();
      meta.openedAt = nowMs;
      this.db
        .query("UPDATE events SET metadata = ? WHERE id = ?")
        .run(JSON.stringify(meta), row.id);
      const excerptPart = excerpt ? `（「${excerpt}」）` : "";
      this.append({
        sessionId: "system",
        role: "system",
        kind: "door_note.opened",
        content: `拆阅了你留在门缝下的纸条${excerptPart}`,
        metadata: {
          doorNoteId: id,
          excerpt,
          openedAt: nowMs,
        },
      });
      return { ok: true as const, id, excerpt, openedAt: nowMs, firstOpen: true };
    });
    return tx();
  }

  /**
   * 标记Psyber主动分享卡首次被用户点开拆阅（幂等保留首次 openedAt，并写入 share.opened 系统事件）。
   */
  openShare(
    shareId: string,
  ):
    | { ok: true; shareId: string; title: string; openedAt: number; firstOpen: boolean }
    | { ok: false; error: string } {
    const tx = this.db.transaction(() => {
      const rows = this.db
        .query(
          `SELECT * FROM events
           WHERE role = 'assistant' AND status = 'active'
             AND metadata IS NOT NULL AND metadata LIKE '%"shares"%'
           ORDER BY seq DESC
           LIMIT 200`,
        )
        .all() as EventRow[];

      for (const row of rows) {
        if (!row.metadata) continue;
        let meta: Record<string, unknown>;
        try {
          meta = JSON.parse(row.metadata) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (!Array.isArray(meta.shares)) continue;
        const shares = meta.shares as Array<{
          id?: string;
          title?: string;
          content?: string;
          createdAt?: number;
          openedAt?: number;
        }>;
        const target = shares.find((s) => s && s.id === shareId);
        if (!target) continue;

        const title = typeof target.title === "string" ? target.title : "分享";
        if (typeof target.openedAt === "number") {
          return {
            ok: true as const,
            shareId,
            title,
            openedAt: target.openedAt,
            firstOpen: false,
          };
        }

        const nowMs = this.clock.now();
        target.openedAt = nowMs;
        this.db
          .query("UPDATE events SET metadata = ? WHERE id = ?")
          .run(JSON.stringify(meta), row.id);

        return {
          ok: true as const,
          shareId,
          title,
          openedAt: nowMs,
          firstOpen: true,
        };
      }

      return { ok: false as const, error: "找不到对应的分享卡片" };
    });

    const result = tx();
    if (result.ok && result.firstOpen) {
      this.append({
        sessionId: "system",
        role: "system",
        kind: "share.opened",
        content: `点开看了你分享的《${result.title}》`,
        metadata: {
          shareId: result.shareId,
          title: result.title,
          openedAt: result.openedAt,
        },
      });
    }
    return result;
  }

  /** 列举近期Psyber递出的分享卡及拆阅状态（供 <runtime_context> 客观回执给Psyber） */
  listRecentShares(
    sinceMs: number,
    limit = 5,
  ): Array<{ id: string; title: string; createdAt: number; openedAt?: number }> {
    const rows = this.db
      .query(
        `SELECT metadata, created_at FROM events
         WHERE role = 'assistant' AND status = 'active'
           AND created_at >= ?
           AND metadata IS NOT NULL AND metadata LIKE '%"shares"%'
         ORDER BY seq DESC
         LIMIT 50`,
      )
      .all(sinceMs) as Array<{ metadata: string | null; created_at: number }>;

    const items: Array<{ id: string; title: string; createdAt: number; openedAt?: number }> = [];
    for (const row of rows) {
      if (!row.metadata) continue;
      try {
        const meta = JSON.parse(row.metadata) as Record<string, unknown>;
        if (!Array.isArray(meta.shares)) continue;
        for (const s of meta.shares) {
          if (!s || typeof s !== "object") continue;
          const item = s as {
            id?: unknown;
            title?: unknown;
            createdAt?: unknown;
            openedAt?: unknown;
          };
          if (typeof item.id !== "string" || typeof item.title !== "string") continue;
          items.push({
            id: item.id,
            title: item.title,
            createdAt: typeof item.createdAt === "number" ? item.createdAt : row.created_at,
            ...(typeof item.openedAt === "number" ? { openedAt: item.openedAt } : {}),
          });
          if (items.length >= limit) return items;
        }
      } catch {
        // 忽略损坏 JSON
      }
    }
    return items;
  }

  /** 统计同一版本组下可切换（active + candidate）的助手版本总数 */
  countGroupVersions(groupId: string | null): number {
    if (!groupId) return 1;
    const row = this.db
      .query(
        `SELECT COUNT(*) AS cnt FROM events
         WHERE group_id = ? AND role = 'assistant' AND kind IN ('chat', 'wake') AND status IN ('active', 'candidate')`,
      )
      .get(groupId) as { cnt: number };
    return Math.max(1, row.cnt);
  }

  /**
   * 静默编辑当前会话最后一条活跃用户消息（Spec 04 §4）：
   * - 仅允许编辑同会话最后一条 role='user' AND kind IN ('chat', 'door_note') AND status='active'；
   * - closed/cooling_off 态仅允许编辑 door_note，禁止编辑 chat；
   * - 弃用原用户行及紧随其后的所有事件（含工具行/唤醒行/回复），只追加新版本 active 用户行。
   */
  editLatestUserMessage(
    id: string,
    newContent: string,
    opts: {
      doorState: string;
      newTurnId: string | null;
      clientMessageId?: string | null;
      activeSessionId?: string;
    },
  ):
    | { ok: true; event: StoredEvent; groupId: string; discardedAssistantIds: string[] }
    | { ok: false; code: string; error: string } {
    const tx = this.db.transaction(() => {
      const target = this.db.query("SELECT * FROM events WHERE id = ?").get(id) as EventRow | null;
      if (!target) {
        return { ok: false as const, code: "NOT_FOUND", error: "找不到这条消息" };
      }
      if (opts.activeSessionId && target.session_id !== opts.activeSessionId) {
        return {
          ok: false as const,
          code: "NOT_LATEST_USER_MESSAGE",
          error: "该消息属于已收尾的旧会话，不能再编辑",
        };
      }
      if (
        target.role !== "user" ||
        (target.kind !== "chat" && target.kind !== "door_note") ||
        target.status !== "active"
      ) {
        return {
          ok: false as const,
          code: "NOT_LATEST_USER_MESSAGE",
          error: "仅允许编辑当前会话最后一条活跃的用户消息",
        };
      }
      const latestUser = this.db
        .query(
          `SELECT id FROM events
           WHERE session_id = ? AND role = 'user' AND kind IN ('chat', 'door_note') AND status = 'active'
           ORDER BY seq DESC
           LIMIT 1`,
        )
        .get(target.session_id) as { id: string } | null;
      if (!latestUser || latestUser.id !== target.id) {
        return {
          ok: false as const,
          code: "NOT_LATEST_USER_MESSAGE",
          error: "仅允许编辑当前会话最后一条活跃的用户消息",
        };
      }
      if (
        (opts.doorState === "closed" || opts.doorState === "cooling_off") &&
        target.kind !== "door_note"
      ) {
        return {
          ok: false as const,
          code: "DOOR_CLOSED",
          error: "门正关着，暂不允许编辑普通对话消息",
        };
      }

      const groupId = target.group_id ?? target.id;
      if (!target.group_id) {
        this.db.query("UPDATE events SET group_id = ? WHERE id = ?").run(groupId, target.id);
      }
      this.db.query("UPDATE events SET status = 'discarded' WHERE id = ?").run(target.id);
      this.deleteEventFts(target.seq);

      const trailingRows = this.db
        .query(
          `SELECT id, seq, role, kind FROM events
           WHERE session_id = ? AND seq > ?
             AND status IN ('active', 'candidate', 'retracted')`,
        )
        .all(target.session_id, target.seq) as Array<{
        id: string;
        seq: number;
        role: EventRole;
        kind: EventKind;
      }>;
      const discardedAssistantIds = trailingRows
        .filter(
          (r) =>
            r.role !== "tool" &&
            r.kind !== "tool_step" &&
            r.kind !== "tool_result" &&
            r.kind !== "lesson_pin" &&
            r.kind !== "cinema_relay",
        )
        .map((r) => r.id);
      if (trailingRows.length > 0) {
        this.db
          .query(
            `UPDATE events SET status = 'discarded'
             WHERE session_id = ? AND seq > ?
               AND status IN ('active', 'candidate', 'retracted')`,
          )
          .run(target.session_id, target.seq);
        for (const a of trailingRows) {
          this.deleteEventFts(a.seq);
        }
      }

      const verRow = this.db
        .query("SELECT COALESCE(MAX(version), 0) AS max_ver FROM events WHERE group_id = ?")
        .get(groupId) as { max_ver: number };
      const nextVersion = verRow.max_ver + 1;

      const nowMs = this.clock.now();
      const newId = ulid(nowMs);
      const maxSeqRow = this.db
        .query("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events")
        .get() as { max_seq: number };
      const nextSeq = maxSeqRow.max_seq + 1;

      const safeNewContent = redactSecrets(newContent).text;
      this.db
        .query(
          `INSERT INTO events (
            id, seq, session_id, turn_id, client_message_id,
            group_id, version, status, role, kind,
            source, fonds, activity, content, thinking, metadata, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 'user', ?, 'live', '', ?, ?, NULL, ?, ?)`,
        )
        .run(
          newId,
          nextSeq,
          target.session_id,
          opts.newTurnId,
          opts.clientMessageId ?? null,
          groupId,
          nextVersion,
          target.kind,
          target.activity,
          safeNewContent,
          target.metadata,
          nowMs,
        );
      if (this.isSearchableChatEvent("user", target.kind)) {
        this.upsertEventFts(nextSeq, safeNewContent);
      }
      const inserted = this.db.query("SELECT * FROM events WHERE id = ?").get(newId) as EventRow;
      return {
        ok: true as const,
        event: mapRow(inserted),
        groupId,
        discardedAssistantIds,
      };
    });
    return tx();
  }

  /**
   * 静默重摇助手回复（Spec 04 §4）：
   * - 目标须为 role='assistant' AND status='active'，且门处于 open/quiet；
   * - 原助手行置为 status='candidate'，分配/复用 groupId 与 nextVersion，返回对应用户消息供重新生成。
   */
  prepareRerollAssistantMessage(
    id: string,
    opts: { doorState: string; activeSessionId?: string },
  ):
    | {
        ok: true;
        groupId: string;
        nextVersion: number;
        userEvent: StoredEvent;
        previousAssistantEvent: StoredEvent;
        discardedAfterIds: string[];
      }
    | { ok: false; code: string; error: string } {
    const tx = this.db.transaction(() => {
      const target = this.db.query("SELECT * FROM events WHERE id = ?").get(id) as EventRow | null;
      if (!target) {
        return { ok: false as const, code: "NOT_FOUND", error: "找不到这条消息" };
      }
      if (opts.activeSessionId && target.session_id !== opts.activeSessionId) {
        return {
          ok: false as const,
          code: "INVALID_REROLL_TARGET",
          error: "该回复属于已收尾的旧会话，不能再重摇",
        };
      }
      if (
        target.role !== "assistant" ||
        target.status !== "active" ||
        target.kind !== "chat"
      ) {
        return {
          ok: false as const,
          code: "INVALID_REROLL_TARGET",
          error: "仅允许重摇当前活跃的普通对话助手回复",
        };
      }
      if (opts.doorState !== "open" && opts.doorState !== "quiet") {
        return {
          ok: false as const,
          code: "DOOR_CLOSED",
          error: "门正关着，暂不允许重摇回复",
        };
      }

      const meta = target.metadata ? (JSON.parse(target.metadata) as Record<string, unknown>) : {};
      let userRow: EventRow | null = null;
      if (typeof meta.inReplyTo === "string" && meta.inReplyTo) {
        userRow = this.db
          .query(
            "SELECT * FROM events WHERE id = ? AND role = 'user' AND kind IN ('chat', 'door_note') AND status = 'active'",
          )
          .get(meta.inReplyTo) as EventRow | null;
      }
      if (!userRow) {
        userRow = this.db
          .query(
            `SELECT * FROM events
             WHERE session_id = ? AND role = 'user' AND kind IN ('chat', 'door_note') AND status = 'active' AND seq < ?
             ORDER BY seq DESC
             LIMIT 1`,
          )
          .get(target.session_id, target.seq) as EventRow | null;
      }
      if (!userRow) {
        return {
          ok: false as const,
          code: "INVALID_REROLL_TARGET",
          error: "找不到对应的上一条用户消息，无法重摇",
        };
      }

      const groupId = target.group_id ?? target.id;
      this.db
        .query("UPDATE events SET group_id = ?, status = 'candidate' WHERE id = ?")
        .run(groupId, target.id);
      this.deleteEventFts(target.seq);

      // 将同轮中间工具步骤与工具结果一并挂入该版本候选，防止污染后续历史回放
      if (target.turn_id) {
        this.db
          .query(
            `UPDATE events SET group_id = ?, version = ?, status = 'candidate'
             WHERE session_id = ? AND turn_id = ?
               AND kind IN ('tool_step', 'tool_result', 'lesson_pin')
               AND status = 'active'`,
          )
          .run(groupId, target.version, target.session_id, target.turn_id);
      }

      // 级联弃用同会话中该回复之后的全部后续消息（含工具行/唤醒行/对话），但保留同版本组内的其他候选版本
      const trailingRows = this.db
        .query(
          `SELECT id, seq, role, kind FROM events
           WHERE session_id = ? AND seq > ?
             AND (group_id IS NULL OR group_id != ?)
             AND status IN ('active', 'candidate', 'retracted')`,
        )
        .all(target.session_id, target.seq, groupId) as Array<{
        id: string;
        seq: number;
        role: EventRole;
        kind: EventKind;
      }>;
      const discardedAfterIds = trailingRows
        .filter(
          (r) =>
            r.role !== "tool" &&
            r.kind !== "tool_step" &&
            r.kind !== "tool_result" &&
            r.kind !== "lesson_pin" &&
            r.kind !== "cinema_relay",
        )
        .map((r) => r.id);
      if (trailingRows.length > 0) {
        this.db
          .query(
            `UPDATE events SET status = 'discarded'
             WHERE session_id = ? AND seq > ?
               AND (group_id IS NULL OR group_id != ?)
               AND status IN ('active', 'candidate', 'retracted')`,
          )
          .run(target.session_id, target.seq, groupId);
        for (const r of trailingRows) {
          this.deleteEventFts(r.seq);
        }
      }

      const verRow = this.db
        .query("SELECT COALESCE(MAX(version), 0) AS max_ver FROM events WHERE group_id = ?")
        .get(groupId) as { max_ver: number };
      const nextVersion = verRow.max_ver + 1;

      const prevUpdated = this.db
        .query("SELECT * FROM events WHERE id = ?")
        .get(target.id) as EventRow;
      return {
        ok: true as const,
        groupId,
        nextVersion,
        userEvent: mapRow(userRow),
        previousAssistantEvent: mapRow(prevUpdated),
        discardedAfterIds,
      };
    });
    return tx();
  }

  /** 若 Reroll 生成失败或空中断，将原 candidate 助手回复及其同轮工具记录恢复为 active，避免时间线丢消息 */
  restoreAssistantCandidate(previousId: string): void {
    const row = this.db
      .query("SELECT seq, session_id, turn_id, role, kind, content FROM events WHERE id = ? AND status = 'candidate'")
      .get(previousId) as {
      seq: number;
      session_id: string;
      turn_id: string | null;
      role: EventRole;
      kind: EventKind;
      content: string;
    } | null;
    if (!row) return;
    this.db
      .query("UPDATE events SET status = 'active' WHERE id = ? AND status = 'candidate'")
      .run(previousId);
    if (row.turn_id) {
      this.db
        .query(
          `UPDATE events SET status = 'active'
           WHERE session_id = ? AND turn_id = ?
             AND kind IN ('tool_step', 'tool_result', 'lesson_pin')
             AND status = 'candidate'`,
        )
        .run(row.session_id, row.turn_id);
    }
    if (this.isSearchableChatEvent(row.role, row.kind)) {
      this.upsertEventFts(row.seq, row.content);
    }
  }

  /** 在 Reroll 失败后原地重试时，将已临时恢复的旧版本助手回复及其同轮工具记录重新降回 candidate */
  demoteAssistantToCandidate(previousId: string, opts?: { activeSessionId?: string }): boolean {
    const tx = this.db.transaction(() => {
      const row = this.db
        .query("SELECT seq, session_id, turn_id, role, kind FROM events WHERE id = ? AND status = 'active'")
        .get(previousId) as {
        seq: number;
        session_id: string;
        turn_id: string | null;
        role: EventRole;
        kind: EventKind;
      } | null;
      if (!row) return false;
      if (opts?.activeSessionId && row.session_id !== opts.activeSessionId) return false;
      this.db
        .query("UPDATE events SET status = 'candidate' WHERE id = ? AND status = 'active'")
        .run(previousId);
      if (row.turn_id) {
        this.db
          .query(
            `UPDATE events SET status = 'candidate'
             WHERE session_id = ? AND turn_id = ?
               AND kind IN ('tool_step', 'tool_result', 'lesson_pin')
               AND status = 'active'`,
          )
          .run(row.session_id, row.turn_id);
      }
      if (this.isSearchableChatEvent(row.role, row.kind)) {
        this.deleteEventFts(row.seq);
      }
      return true;
    });
    return tx();
  }

  /**
   * 切换助手版本组（Spec 04 §4）：
   * 仅允许在同 group_id 的 candidate 助手版本间切换；Edit 弃用的 discarded 与 deleted 一律拒返 409。
   */
  switchVersion(
    messageId: string,
    targetVersion: number,
    opts?: { activeSessionId?: string },
  ):
    | { ok: true; activated: StoredEvent; groupId: string }
    | { ok: false; code: string; error: string } {
    const tx = this.db.transaction(() => {
      const anchor = this.db
        .query("SELECT * FROM events WHERE id = ?")
        .get(messageId) as EventRow | null;
      if (!anchor) {
        return { ok: false as const, code: "NOT_FOUND", error: "找不到这条消息" };
      }
      if (opts?.activeSessionId && anchor.session_id !== opts.activeSessionId) {
        return {
          ok: false as const,
          code: "SESSION_LOCKED",
          error: "该消息属于已收尾的旧会话，不能再切换版本",
        };
      }
      if (!anchor.group_id || anchor.role !== "assistant") {
        return {
          ok: false as const,
          code: "INVALID_VERSION_TARGET",
          error: "该消息不存在可切换的历史版本组",
        };
      }

      const target = this.db
        .query(
          `SELECT * FROM events
           WHERE group_id = ? AND version = ? AND role = 'assistant'
             AND kind IN ('chat', 'wake')
           LIMIT 1`,
        )
        .get(anchor.group_id, targetVersion) as EventRow | null;
      if (!target || target.status !== "candidate") {
        return {
          ok: false as const,
          code: "INVALID_VERSION_TARGET",
          error: "目标版本不存在或不允许切换",
        };
      }

      const prevActives = this.db
        .query(
          `SELECT seq, turn_id FROM events
           WHERE group_id = ? AND role = 'assistant' AND kind IN ('chat', 'wake') AND status = 'active'`,
        )
        .all(anchor.group_id) as Array<{ seq: number; turn_id: string | null }>;
      this.db
        .query(
          `UPDATE events SET status = 'candidate'
           WHERE group_id = ? AND status = 'active'`,
        )
        .run(anchor.group_id);
      for (const p of prevActives) {
        this.deleteEventFts(p.seq);
        if (p.turn_id) {
          this.db
            .query(
              `UPDATE events SET status = 'candidate'
               WHERE session_id = ? AND turn_id = ? AND kind IN ('tool_step', 'tool_result', 'lesson_pin') AND status = 'active'`,
            )
            .run(anchor.session_id, p.turn_id);
        }
      }
      this.db.query("UPDATE events SET status = 'active' WHERE id = ?").run(target.id);
      if (target.turn_id) {
        this.db
          .query(
            `UPDATE events SET status = 'active'
             WHERE session_id = ? AND turn_id = ? AND kind IN ('tool_step', 'tool_result', 'lesson_pin') AND status = 'candidate'`,
          )
          .run(target.session_id, target.turn_id);
      }
      if (this.isSearchableChatEvent(target.role, target.kind)) {
        this.upsertEventFts(target.seq, target.content);
      }

      const activated = this.db
        .query("SELECT * FROM events WHERE id = ?")
        .get(target.id) as EventRow;
      return {
        ok: true as const,
        activated: mapRow(activated),
        groupId: anchor.group_id,
      };
    });
    return tx();
  }

  /** 汇总每个上锁抽屉条目的最近拆封时间戳（供 GET /api/v1/drawer 标注 peeked） */
  getDrawerPeekStats(): Map<string, number> {
    const rows = this.db
      .query(
        `SELECT metadata, created_at FROM events
         WHERE kind = 'privacy.peeked' AND metadata IS NOT NULL
         ORDER BY seq ASC`,
      )
      .all() as Array<{ metadata: string | null; created_at: number }>;
    const map = new Map<string, number>();
    for (const row of rows) {
      if (!row.metadata) continue;
      try {
        const meta = JSON.parse(row.metadata) as { drawerId?: unknown };
        if (typeof meta.drawerId === "string" && meta.drawerId) {
          map.set(meta.drawerId, row.created_at);
        }
      } catch {
        // 忽略损坏 JSON
      }
    }
    return map;
  }

  /** 查询尚未经 events_notice 游标告知Psyber的系统事实事件（privacy.peeked / share.opened / request.decided / hub.note.opened / hub.note.added / door_note.opened / music.*）；支持 SQL 层 excludeKinds 防低优先级事件饿死 */
  listUnnoticedEvents(limit = 20, opts?: { excludeKinds?: readonly EventKind[] }): StoredEvent[] {
    const cursor = this.getCursor("events_notice") ?? "";
    const excludes = (opts?.excludeKinds ?? []).filter(
      (k): k is EventKind => typeof k === "string" && k.length > 0,
    );
    const excludeClause =
      excludes.length > 0 ? `AND kind NOT IN (${excludes.map(() => "?").join(", ")})` : "";
    const rows = this.db
      .query(
        `SELECT * FROM events
         WHERE kind IN ('privacy.peeked', 'share.opened', 'request.decided', 'hub.note.opened', 'hub.note.added', 'door_note.opened', 'music.listen_together', 'music.relay_queued')
           AND status = 'active'
           AND id > ?
           ${excludeClause}
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all(cursor, ...excludes, Math.max(1, limit)) as EventRow[];
    return rows.map(mapRow);
  }

  /** 汇总 Token 消耗、Prompt Cache 命中率与预估费用（GET /api/v1/usage/stats，绝不常驻主聊天面） */
  getUsageStats(
    timeZone: string,
    opts?: { days?: number },
  ): {
    today: UsageBucket;
    total: UsageBucket;
    range: UsageBucket;
    rangeDays: number | null;
    daily: Array<{ date: string } & UsageBucket>;
    byModel: Array<{ model: string } & UsageBucket>;
  } {
    const rows = this.db
      .query(
        `SELECT metadata, created_at FROM events
         WHERE role = 'assistant'
           AND metadata IS NOT NULL
           AND metadata LIKE '%"usage"%'
         ORDER BY seq ASC`,
      )
      .all() as Array<{ metadata: string | null; created_at: number }>;

    const nowMs = this.clock.now();
    const todayKey = localDay(nowMs, timeZone);
    const rangeDays =
      opts?.days !== undefined && Number.isFinite(opts.days) && opts.days >= 1
        ? Math.min(365, Math.floor(opts.days))
        : null;
    const cutoffMs =
      rangeDays !== null
        ? rangeDays === 1
          ? null
          : nowMs - (rangeDays - 1) * 24 * 60 * 60 * 1000
        : null;
    const cutoffDayKey =
      rangeDays === 1
        ? todayKey
        : cutoffMs !== null
          ? localDay(cutoffMs, timeZone)
          : null;

    const makeAcc = () => ({
      turnCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estimatedCostUsd: 0,
    });
    const totalAcc = makeAcc();
    const todayAcc = makeAcc();
    const rangeAcc = makeAcc();
    const dailyMap = new Map<string, ReturnType<typeof makeAcc>>();
    const modelMap = new Map<string, ReturnType<typeof makeAcc>>();

    const addTo = (
      acc: ReturnType<typeof makeAcc>,
      u: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        estimatedCostUsd: number;
      },
    ) => {
      acc.turnCount += 1;
      acc.inputTokens += u.inputTokens;
      acc.outputTokens += u.outputTokens;
      acc.cacheReadTokens += u.cacheReadTokens;
      acc.cacheWriteTokens += u.cacheWriteTokens;
      acc.estimatedCostUsd += u.estimatedCostUsd;
    };

    for (const row of rows) {
      if (!row.metadata) continue;
      try {
        const meta = JSON.parse(row.metadata) as {
          model?: unknown;
          usage?: {
            model?: unknown;
            inputTokens?: unknown;
            outputTokens?: unknown;
            cacheReadTokens?: unknown;
            cacheWriteTokens?: unknown;
            estimatedCostUsd?: unknown;
          };
        };
        const u = meta.usage;
        if (!u || typeof u !== "object") continue;
        const parsed = {
          inputTokens:
            typeof u.inputTokens === "number" && Number.isFinite(u.inputTokens) ? u.inputTokens : 0,
          outputTokens:
            typeof u.outputTokens === "number" && Number.isFinite(u.outputTokens)
              ? u.outputTokens
              : 0,
          cacheReadTokens:
            typeof u.cacheReadTokens === "number" && Number.isFinite(u.cacheReadTokens)
              ? u.cacheReadTokens
              : 0,
          cacheWriteTokens:
            typeof u.cacheWriteTokens === "number" && Number.isFinite(u.cacheWriteTokens)
              ? u.cacheWriteTokens
              : 0,
          estimatedCostUsd:
            typeof u.estimatedCostUsd === "number" && Number.isFinite(u.estimatedCostUsd)
              ? u.estimatedCostUsd
              : 0,
        };
        const modelName =
          typeof u.model === "string" && u.model.trim()
            ? u.model.trim()
            : typeof meta.model === "string" && meta.model.trim()
              ? meta.model.trim()
              : "unknown";
        const dayKey = localDay(row.created_at, timeZone);

        addTo(totalAcc, parsed);
        if (dayKey === todayKey) addTo(todayAcc, parsed);

        const inRange = cutoffDayKey === null || dayKey >= cutoffDayKey;
        if (!inRange) continue;

        addTo(rangeAcc, parsed);

        let dAcc = dailyMap.get(dayKey);
        if (!dAcc) {
          dAcc = makeAcc();
          dailyMap.set(dayKey, dAcc);
        }
        addTo(dAcc, parsed);

        let mAcc = modelMap.get(modelName);
        if (!mAcc) {
          mAcc = makeAcc();
          modelMap.set(modelName, mAcc);
        }
        addTo(mAcc, parsed);
      } catch {
        // 忽略损坏 JSON
      }
    }

    const finalize = (acc: ReturnType<typeof makeAcc>): UsageBucket => {
      const denom = acc.inputTokens + acc.cacheReadTokens;
      const cacheHitRate = denom > 0 ? Number((acc.cacheReadTokens / denom).toFixed(4)) : 0;
      return {
        turnCount: acc.turnCount,
        inputTokens: acc.inputTokens,
        outputTokens: acc.outputTokens,
        cacheReadTokens: acc.cacheReadTokens,
        cacheWriteTokens: acc.cacheWriteTokens,
        cacheHitRate,
        estimatedCostUsd: Number(acc.estimatedCostUsd.toFixed(6)),
      };
    };

    const dailyLimit = rangeDays !== null ? Math.min(90, rangeDays) : 30;
    const daily = Array.from(dailyMap.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .slice(0, dailyLimit)
      .map(([date, acc]) => ({ date, ...finalize(acc) }));

    const byModel = Array.from(modelMap.entries())
      .map(([model, acc]) => ({ model, ...finalize(acc) }))
      .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.inputTokens - a.inputTokens);

    return {
      today: finalize(todayAcc),
      total: finalize(totalAcc),
      range: finalize(rangeAcc),
      rangeDays,
      daily,
      byModel,
    };
  }

  private isSearchableChatEvent(role: EventRole, kind: EventKind): boolean {
    return (
      (role === "user" || role === "assistant") &&
      (kind === "chat" || kind === "wake" || kind === "door_note" || kind === "cinema_relay")
    );
  }

  private upsertEventFts(seq: number, content: string): void {
    try {
      this.db.query("DELETE FROM event_fts WHERE rowid = ?").run(seq);
      const tokens = tokenizeForFts(content);
      if (tokens) {
        this.db.query("INSERT INTO event_fts(rowid, content_tokens) VALUES (?, ?)").run(seq, tokens);
      }
    } catch {
      // 兼容尚未跑迁移 v6 的极简测试库
    }
  }

  private deleteEventFts(seq: number): void {
    try {
      this.db.query("DELETE FROM event_fts WHERE rowid = ?").run(seq);
    } catch {
      // 兼容尚未跑迁移 v6 的极简测试库
    }
  }

  /** 全量从 events 重建 event_fts 派生索引（绝不修改原始事件表） */
  rebuildEventFts(): number {
    const tx = this.db.transaction(() => {
      this.db.exec("DELETE FROM event_fts;");
      const rows = this.db
        .query(
          `SELECT seq, content FROM events
           WHERE status = 'active'
             AND role IN ('user', 'assistant')
             AND kind IN ('chat', 'wake', 'door_note', 'cinema_relay')
           ORDER BY seq ASC`,
        )
        .all() as Array<{ seq: number; content: string }>;
      const insert = this.db.query("INSERT INTO event_fts(rowid, content_tokens) VALUES (?, ?)");
      let count = 0;
      let maxSeq = 0;
      for (const r of rows) {
        if (r.seq > maxSeq) maxSeq = r.seq;
        const tokens = tokenizeForFts(r.content);
        if (tokens) {
          insert.run(r.seq, tokens);
          count += 1;
        }
      }
      this.setCursor("event_fts_sync", String(maxSeq), { backfilled: true });
      return count;
    });
    return tx();
  }

  /**
   * 增量补齐未入 event_fts 的活跃对话（含 v5->v6 升级与历史搬家直插行）：
   * - 首次运行（尚未记录 event_fts_sync 游标）用 NOT EXISTS 扫全量缺口，避免新消息先入库抬高 MAX(rowid) 导致历史行永久漏索引；
   * - 完成首次回填后仅按 seq > syncedSeq 增量扫描，保持 O(1) 探测开销。
   */
  syncUnindexedEventFts(): number {
    try {
      this.db.query("SELECT 1 FROM event_fts LIMIT 1").get();
    } catch {
      return 0;
    }

    const cursorRaw = this.getCursor("event_fts_sync");
    const syncedSeq = cursorRaw ? Number(cursorRaw) : NaN;
    const needsFullBackfill = !Number.isFinite(syncedSeq) || syncedSeq < 0;

    const missing = needsFullBackfill
      ? (this.db
          .query(
            `SELECT e.seq, e.content FROM events e
             WHERE e.status = 'active'
               AND e.role IN ('user', 'assistant')
               AND e.kind IN ('chat', 'wake', 'door_note', 'cinema_relay')
               AND NOT EXISTS (SELECT 1 FROM event_fts f WHERE f.rowid = e.seq)
             ORDER BY e.seq ASC`,
          )
          .all() as Array<{ seq: number; content: string }>)
      : (this.db
          .query(
            `SELECT seq, content FROM events
             WHERE seq > ?
               AND status = 'active'
               AND role IN ('user', 'assistant')
               AND kind IN ('chat', 'wake', 'door_note', 'cinema_relay')
             ORDER BY seq ASC`,
          )
          .all(syncedSeq) as Array<{ seq: number; content: string }>);

    const maxRow = this.db
      .query("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events")
      .get() as { max_seq: number } | null;
    const latestSeq = maxRow?.max_seq ?? 0;

    if (missing.length === 0) {
      if (needsFullBackfill || latestSeq > syncedSeq) {
        this.setCursor("event_fts_sync", String(latestSeq), { backfilled: true });
      }
      return 0;
    }

    const tx = this.db.transaction(() => {
      const del = this.db.query("DELETE FROM event_fts WHERE rowid = ?");
      const insert = this.db.query("INSERT INTO event_fts(rowid, content_tokens) VALUES (?, ?)");
      let count = 0;
      for (const r of missing) {
        const tokens = tokenizeForFts(r.content);
        if (tokens) {
          del.run(r.seq);
          insert.run(r.seq, tokens);
          count += 1;
        }
      }
      this.setCursor("event_fts_sync", String(latestSeq), { backfilled: true });
      return count;
    });
    return tx();
  }

  /**
   * 只读检索历史对话（供 Tier 3 chat_history 工具调用）：
   * - 严格只查 status='active' 的 chat/wake/door_note，绝不泄露 deleted 或用户已撤回消息原文；
   * - 有 query 时：精准多词子串匹配优先，不足 limit 时由 event_fts 2-gram 模糊补全；
   * - 仅按日期范围查时：按时间正序返回并附带总条数。
   */
  searchChatHistory(opts: {
    query?: string;
    fromMs?: number;
    toMs?: number;
    role?: "user" | "assistant" | "all";
    limit?: number;
  }): { hits: ChatHistoryHit[]; totalCount: number } {
    const limit = Math.max(1, Math.min(40, Math.floor(opts.limit ?? 15)));
    const roleFilter = opts.role === "user" || opts.role === "assistant" ? opts.role : null;
    const rawQuery = (opts.query ?? "").trim();

    const whereParts: string[] = [
      "e.status = 'active'",
      "e.role IN ('user', 'assistant')",
      "e.kind IN ('chat', 'wake', 'door_note', 'cinema_relay')",
    ];
    const baseParams: Array<string | number> = [];
    if (roleFilter) {
      whereParts.push("e.role = ?");
      baseParams.push(roleFilter);
    }
    if (typeof opts.fromMs === "number" && Number.isFinite(opts.fromMs)) {
      whereParts.push("e.created_at >= ?");
      baseParams.push(opts.fromMs);
    }
    if (typeof opts.toMs === "number" && Number.isFinite(opts.toMs)) {
      whereParts.push("e.created_at < ?");
      baseParams.push(opts.toMs);
    }
    const baseWhere = whereParts.join(" AND ");

    if (!rawQuery) {
      const countRow = this.db
        .query(`SELECT COUNT(*) AS cnt FROM events e WHERE ${baseWhere}`)
        .get(...baseParams) as { cnt: number };
      const rows = this.db
        .query(
          `SELECT e.* FROM events e
           WHERE ${baseWhere}
           ORDER BY e.seq ASC
           LIMIT ?`,
        )
        .all(...baseParams, limit) as EventRow[];
      return {
        hits: rows.map((r) => ({ event: mapRow(r), matchType: "date" as const })),
        totalCount: countRow.cnt,
      };
    }

    this.syncUnindexedEventFts();

    // 阶段 1：精准多词子串匹配（空格拆词全部命中，不区分大小写）
    const terms = rawQuery
      .split(/\s+/)
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length > 0)
      .slice(0, 6);
    const exactConditions = terms.map(() => "LOWER(e.content) LIKE ? ESCAPE '\\'");
    const exactParams = terms.map((t) => `%${t.replace(/[%_\\]/g, "\\$&")}%`);
    const exactRows = this.db
      .query(
        `SELECT e.* FROM events e
         WHERE ${baseWhere} AND ${exactConditions.join(" AND ")}
         ORDER BY e.seq DESC
         LIMIT ?`,
      )
      .all(...baseParams, ...exactParams, limit) as EventRow[];

    const hits: ChatHistoryHit[] = exactRows.map((r) => ({
      event: mapRow(r),
      matchType: "exact" as const,
    }));
    const seenSeq = new Set(hits.map((h) => h.event.seq));

    // 阶段 2：不足 limit 时使用 event_fts CJK 2-gram 模糊补全
    if (hits.length < limit) {
      const ftsExpr = buildSafeFtsQuery(rawQuery);
      if (ftsExpr) {
        const remain = limit - hits.length;
        try {
          const ftsRows = this.db
            .query(
              `SELECT e.* FROM event_fts f
               JOIN events e ON e.seq = f.rowid
               WHERE event_fts MATCH ? AND ${baseWhere}
               ORDER BY bm25(event_fts) ASC, e.seq DESC
               LIMIT ?`,
            )
            .all(ftsExpr, ...baseParams, remain + seenSeq.size) as EventRow[];
          for (const r of ftsRows) {
            if (seenSeq.has(r.seq)) continue;
            seenSeq.add(r.seq);
            hits.push({ event: mapRow(r), matchType: "fuzzy" });
            if (hits.length >= limit) break;
          }
        } catch {
          // 异常 FTS 查询静默降级为已有精准命中
        }
      }
    }

    return { hits, totalCount: hits.length };
  }

  /**
   * 展开指定 seq 前后的对话上下文（按 seq ASC 返回，供 chat_history around_seq 使用）：
   * 包含 active 与 retracted，调用方须对用户撤回消息隐藏原文以守住撤回不对称性；
   * 若 targetSeq 不存在或已删除，返回空数组避免误吐全库最新消息。
   */
  listChatHistoryAroundSeq(
    targetSeq: number,
    opts: { before?: number; after?: number } = {},
  ): StoredEvent[] {
    const anchor = this.db
      .query(
        `SELECT 1 FROM events
         WHERE seq = ?
           AND status IN ('active', 'retracted')
           AND role IN ('user', 'assistant')
           AND kind IN ('chat', 'wake', 'door_note', 'cinema_relay')
         LIMIT 1`,
      )
      .get(targetSeq);
    if (!anchor) return [];

    const before = Math.max(0, Math.min(20, Math.floor(opts.before ?? 6)));
    const after = Math.max(0, Math.min(20, Math.floor(opts.after ?? 6)));
    const prevRows = this.db
      .query(
        `SELECT * FROM events
         WHERE status IN ('active', 'retracted')
           AND role IN ('user', 'assistant')
           AND kind IN ('chat', 'wake', 'door_note', 'cinema_relay')
           AND seq <= ?
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(targetSeq, before + 1) as EventRow[];
    const nextRows =
      after > 0
        ? (this.db
            .query(
              `SELECT * FROM events
               WHERE status IN ('active', 'retracted')
                 AND role IN ('user', 'assistant')
                 AND kind IN ('chat', 'wake', 'door_note', 'cinema_relay')
                 AND seq > ?
               ORDER BY seq ASC
               LIMIT ?`,
            )
            .all(targetSeq, after) as EventRow[])
        : [];
    return [...prevRows.reverse(), ...nextRows].map(mapRow);
  }

  /** 读取最近真实发送过的用户自定义提示词历史版本（最多 5 版，按版本号降序：最新在前） */
  listSentUserPromptHistory(limit = 5): UserPromptHistoryEntry[] {
    const cap = Math.max(1, Math.min(MAX_USER_PROMPT_HISTORY, Math.floor(limit)));
    const entries = this.readUserPromptHistoryAsc();
    return entries.slice(-cap).reverse();
  }

  /** 预判当前自定义提示词在本次发送时对应的版本号（未变动沿用最新版号，变动则递增，绝不因草稿保存刷号） */
  resolveUserPromptVersionForSend(rawContent: string): {
    version: number;
    isNew: boolean;
    firstSentAt?: number;
  } {
    const safe = redactSecrets(rawContent.trim()).text;
    const entries = this.readUserPromptHistoryAsc();
    const latest = entries[entries.length - 1];
    if (latest && latest.content === safe) {
      return { version: latest.version, isNew: false, firstSentAt: latest.firstSentAt };
    }
    return { version: (latest?.version ?? 0) + 1, isNew: true };
  }

  /**
   * 在真实对话/唤醒轮实际送出系统提示词时记录自定义提示词版本：
   * - 仅保留最近 5 个真实发送过的版本；
   * - 同内容复用当前版本并累计 sentTurns；
   * - 若此前有内容、之后被用户清空并真实对话，也记为新版本（content=""）以便回溯对比。
   */
  recordSentUserPrompt(rawContent: string, sentAtMs?: number): UserPromptHistoryEntry | null {
    const safe = redactSecrets(rawContent.trim()).text;
    const nowMs = sentAtMs ?? this.clock.now();
    const entries = this.readUserPromptHistoryAsc();
    const latest = entries[entries.length - 1];

    if (!safe && !latest) {
      return null;
    }

    let active: UserPromptHistoryEntry;
    if (latest && latest.content === safe) {
      active = {
        ...latest,
        lastSentAt: nowMs,
        sentTurns: latest.sentTurns + 1,
      };
      entries[entries.length - 1] = active;
    } else {
      active = {
        version: (latest?.version ?? 0) + 1,
        content: safe,
        firstSentAt: nowMs,
        lastSentAt: nowMs,
        sentTurns: 1,
      };
      entries.push(active);
    }

    const trimmed = entries.slice(-MAX_USER_PROMPT_HISTORY);
    this.setCursor("user_prompt_history", `v${active.version}`, {
      entries: trimmed,
    });
    return active;
  }

  private readUserPromptHistoryAsc(): UserPromptHistoryEntry[] {
    const row = this.db
      .query("SELECT meta_json FROM task_cursors WHERE task_key = 'user_prompt_history'")
      .get() as { meta_json: string | null } | null;
    if (!row?.meta_json) return [];
    try {
      const parsed = JSON.parse(row.meta_json) as { entries?: unknown };
      if (!Array.isArray(parsed.entries)) return [];
      const out: UserPromptHistoryEntry[] = [];
      for (const item of parsed.entries) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        const version = typeof rec.version === "number" && Number.isInteger(rec.version) ? rec.version : 0;
        const content = typeof rec.content === "string" ? rec.content : "";
        const firstSentAt = typeof rec.firstSentAt === "number" && Number.isFinite(rec.firstSentAt) ? rec.firstSentAt : 0;
        const lastSentAt = typeof rec.lastSentAt === "number" && Number.isFinite(rec.lastSentAt) ? rec.lastSentAt : firstSentAt;
        const sentTurns = typeof rec.sentTurns === "number" && Number.isFinite(rec.sentTurns) ? Math.max(1, Math.floor(rec.sentTurns)) : 1;
        if (version >= 1) {
          out.push({ version, content, firstSentAt, lastSentAt, sentTurns });
        }
      }
      return out.sort((a, b) => a.version - b.version);
    } catch {
      return [];
    }
  }
}

export const MAX_USER_PROMPT_HISTORY = 5;

export interface UserPromptHistoryEntry {
  version: number;
  content: string;
  firstSentAt: number;
  lastSentAt: number;
  sentTurns: number;
}

export interface ChatHistoryHit {
  event: StoredEvent;
  matchType: "exact" | "fuzzy" | "date";
}

export interface UsageBucket {
  turnCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number;
  estimatedCostUsd: number;
}
