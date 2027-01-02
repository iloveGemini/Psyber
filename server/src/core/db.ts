import { Database } from "bun:sqlite";

const MIGRATION_001_INIT = `
CREATE TABLE IF NOT EXISTS _migrations (
  version    INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

-- 1. 只追加原始事件账本
CREATE TABLE IF NOT EXISTS events (
  id                TEXT PRIMARY KEY,
  seq               INTEGER UNIQUE NOT NULL,
  session_id        TEXT NOT NULL,
  turn_id           TEXT,
  client_message_id TEXT UNIQUE,
  group_id          TEXT,
  version           INTEGER NOT NULL DEFAULT 1,
  status            TEXT NOT NULL DEFAULT 'active',
  role              TEXT NOT NULL,
  kind              TEXT NOT NULL,
  source            TEXT NOT NULL DEFAULT 'live',
  fonds             TEXT NOT NULL DEFAULT '',
  activity          TEXT,
  content           TEXT NOT NULL,
  thinking          TEXT,
  metadata          TEXT,
  created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_session   ON events(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_status_id ON events(status, id);
CREATE INDEX IF NOT EXISTS idx_events_activity  ON events(activity, id) WHERE activity IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_events_group     ON events(group_id, version) WHERE group_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_events_turn      ON events(turn_id) WHERE turn_id IS NOT NULL;

-- 2. 卡片可重建元索引（仅扫描 memory/**/*.md）
CREATE TABLE IF NOT EXISTS card_index (
  path           TEXT PRIMARY KEY,
  space          TEXT NOT NULL,
  title          TEXT NOT NULL,
  kind           TEXT NOT NULL,
  status         TEXT NOT NULL,
  tags           TEXT,
  when_to_recall TEXT,
  date_kind      TEXT NOT NULL DEFAULT 'ordinary',
  expires_at     INTEGER,
  pinned         INTEGER NOT NULL DEFAULT 0,
  access_count   INTEGER NOT NULL DEFAULT 0,
  last_accessed  INTEGER,
  content_hash   TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_card_space_status ON card_index(space, status);
CREATE INDEX IF NOT EXISTS idx_card_expires      ON card_index(expires_at) WHERE expires_at IS NOT NULL AND status = 'active';

-- 3. CJK 友好 FTS5 全文索引
CREATE VIRTUAL TABLE IF NOT EXISTS card_fts USING fts5(
  path UNINDEXED,
  title_tokens,
  trigger_tokens,
  body_tokens,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- 4. 分模型向量缓存
CREATE TABLE IF NOT EXISTS card_embeddings (
  path         TEXT NOT NULL,
  model_key    TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  dim          INTEGER NOT NULL,
  vec          BLOB NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (path, model_key)
);

-- 5. 召回留痕与真实评测标注
CREATE TABLE IF NOT EXISTS recall_traces (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id       TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  query         TEXT NOT NULL,
  activity_hint TEXT,
  card_path     TEXT NOT NULL,
  track         TEXT NOT NULL,
  sem_score     REAL NOT NULL DEFAULT 0,
  kw_score      REAL NOT NULL DEFAULT 0,
  rerank_score  REAL,
  final_score   REAL NOT NULL DEFAULT 0,
  excerpt       TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recall_traces_turn    ON recall_traces(turn_id);
CREATE INDEX IF NOT EXISTS idx_recall_traces_session ON recall_traces(session_id, created_at);

CREATE TABLE IF NOT EXISTS recall_feedback (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id       TEXT NOT NULL,
  card_path     TEXT,
  verdict       TEXT NOT NULL,
  note          TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recall_feedback_turn ON recall_feedback(turn_id);

-- 6. 静默整理与未读纸条游标
CREATE TABLE IF NOT EXISTS task_cursors (
  task_key      TEXT PRIMARY KEY,
  last_event_id TEXT NOT NULL,
  meta_json     TEXT,
  updated_at    INTEGER NOT NULL
);

-- 7. 媒体内容寻址账本
CREATE TABLE IF NOT EXISTS media_assets (
  hash                TEXT PRIMARY KEY,
  ext                 TEXT NOT NULL,
  mime_type           TEXT NOT NULL,
  size_bytes          INTEGER NOT NULL,
  origin              TEXT NOT NULL,
  activity_session_id TEXT,
  pinned              INTEGER NOT NULL DEFAULT 0,
  expired             INTEGER NOT NULL DEFAULT 0,
  created_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_cleanup ON media_assets(origin, pinned, expired, created_at);

-- 8. 互发表情贴纸清单（Ring 1 由静态 stickers/ 目录同步入表）
CREATE TABLE IF NOT EXISTS stickers (
  id           TEXT PRIMARY KEY,
  label        TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  pack         TEXT NOT NULL DEFAULT 'default',
  media_hash   TEXT NOT NULL,
  use_count    INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stickers_recent ON stickers(last_used_at DESC, use_count DESC);
`;

const MIGRATION_002_CARD_LINKS = `
-- 9. 卡片双向链接可重建派生索引（供 1 跳轻量多跳召回使用，唯一真相仍在 memory/*.md）
CREATE TABLE IF NOT EXISTS card_links (
  src_path    TEXT NOT NULL,
  target_ref  TEXT NOT NULL,
  link_kind   TEXT NOT NULL,
  PRIMARY KEY (src_path, target_ref, link_kind)
);
CREATE INDEX IF NOT EXISTS idx_card_links_src    ON card_links(src_path);
CREATE INDEX IF NOT EXISTS idx_card_links_target ON card_links(link_kind, target_ref);
`;

const MIGRATION_003_ACTIVITIES = `
-- 10. 活动会话生命周期表（对齐 Spec 03 §4.1，供 ActivityPlugin / cinema 伴看持久化与防误结束巡检）
CREATE TABLE IF NOT EXISTS activity_sessions (
  id                TEXT PRIMARY KEY,
  slug              TEXT NOT NULL,
  title             TEXT NOT NULL,
  topic_hint        TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'active',
  start_event_id    TEXT NOT NULL,
  end_event_id      TEXT,
  started_at        INTEGER NOT NULL,
  ended_at          INTEGER,
  last_heartbeat_at INTEGER NOT NULL,
  metadata          TEXT
);
CREATE INDEX IF NOT EXISTS idx_activity_sessions_status ON activity_sessions(status, slug);
CREATE INDEX IF NOT EXISTS idx_activity_sessions_ended  ON activity_sessions(status, ended_at) WHERE status = 'ended';
`;

const MIGRATION_005_PERCEPTION = `
-- 11. 伴生余光感知透明账本表（独立于 events 与 memory/，支持按域一键彻底擦除）
CREATE TABLE IF NOT EXISTS perception_events (
  id          TEXT PRIMARY KEY,
  domain      TEXT NOT NULL,
  event_type  TEXT NOT NULL,
  summary     TEXT NOT NULL,
  payload     TEXT NOT NULL,
  source      TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_perception_domain_at ON perception_events(domain, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_perception_created_at ON perception_events(created_at DESC);
`;

const MIGRATION_010_HUB = `
-- 「架子」共享作品总档（Spec 07 §7.1；客观资料由 TMDB 确定性接口填，locked_fields_json 记 User 手改过、不可自动覆盖的字段）
CREATE TABLE IF NOT EXISTS hub_items (
  id                 TEXT PRIMARY KEY,
  kind               TEXT NOT NULL,
  title              TEXT NOT NULL,
  subtitle           TEXT,
  creator            TEXT,
  year               INTEGER,
  overview           TEXT,
  cover_media_hash   TEXT,
  tags_json          TEXT NOT NULL DEFAULT '[]',
  local_path         TEXT,
  external_ref       TEXT,
  memory_thread_path TEXT,
  meta_json          TEXT NOT NULL DEFAULT '{}',
  match_key          TEXT NOT NULL DEFAULT '',
  locked_fields_json TEXT NOT NULL DEFAULT '[]',
  enrich_status      TEXT NOT NULL DEFAULT 'none',
  enriched_at        INTEGER,
  created_by         TEXT NOT NULL,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hub_items_kind_updated ON hub_items(kind, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_hub_items_match ON hub_items(kind, match_key);

-- 双人独立状态与进度（progress_value 是防剧透比较的单调坐标）
CREATE TABLE IF NOT EXISTS hub_participants (
  item_id             TEXT NOT NULL,
  actor               TEXT NOT NULL,
  status              TEXT NOT NULL,
  mode                TEXT NOT NULL DEFAULT 'solo',
  progress_unit       TEXT,
  progress_value      INTEGER NOT NULL DEFAULT 0,
  progress_max        INTEGER,
  progress_label      TEXT,
  stance              TEXT,
  impression          TEXT,
  recommended_by      TEXT,
  recommendation_note TEXT,
  started_at          INTEGER,
  finished_at         INTEGER,
  updated_at          INTEGER NOT NULL,
  PRIMARY KEY (item_id, actor),
  FOREIGN KEY (item_id) REFERENCES hub_items(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_hub_part_actor_status ON hub_participants(actor, status, updated_at DESC);

-- 摘录 / 批注（各写各的，按进度双向防剧透）
CREATE TABLE IF NOT EXISTS hub_notes (
  id                 TEXT PRIMARY KEY,
  item_id            TEXT NOT NULL,
  actor              TEXT NOT NULL,
  note_type          TEXT NOT NULL,
  anchor_order       INTEGER NOT NULL DEFAULT 0,
  anchor_label       TEXT,
  quote_text         TEXT,
  body               TEXT NOT NULL,
  spoiler_guard      INTEGER NOT NULL DEFAULT 1,
  opened_by_other_at INTEGER,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  FOREIGN KEY (item_id) REFERENCES hub_items(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_hub_notes_item_anchor ON hub_notes(item_id, anchor_order, created_at);

-- 分集客观剧情（只来自伴看实录的 digest 合并；同一场同一集幂等）
CREATE TABLE IF NOT EXISTS hub_plot_entries (
  id                  TEXT PRIMARY KEY,
  item_id             TEXT NOT NULL,
  anchor_order        INTEGER NOT NULL DEFAULT 0,
  anchor_label        TEXT NOT NULL DEFAULT '',
  body                TEXT NOT NULL,
  source              TEXT NOT NULL,
  activity_session_id TEXT,
  created_at          INTEGER NOT NULL,
  UNIQUE (activity_session_id, anchor_label),
  FOREIGN KEY (item_id) REFERENCES hub_items(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_hub_plot_item_anchor ON hub_plot_entries(item_id, anchor_order);

-- 哪场伴看归档到哪部作品
CREATE TABLE IF NOT EXISTS hub_activity_links (
  activity_session_id TEXT PRIMARY KEY,
  item_id             TEXT NOT NULL,
  plot_status         TEXT NOT NULL DEFAULT 'none',
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  FOREIGN KEY (item_id) REFERENCES hub_items(id) ON DELETE CASCADE
);
`;

const MIGRATION_011_SPACE = `
-- Spec 09: 用户私密私藏匣（仅用户访问，绝不暴露给 Psyber 或记忆索引）
CREATE TABLE IF NOT EXISTS user_collections (
  id                 TEXT PRIMARY KEY,
  kind               TEXT NOT NULL,
  title              TEXT,
  excerpt            TEXT NOT NULL DEFAULT '',
  note               TEXT NOT NULL DEFAULT '',
  media_hash         TEXT,
  source_event_id    TEXT,
  source_session_id  TEXT,
  source_hub_item_id TEXT,
  source_author      TEXT,
  source_created_at  INTEGER,
  tags               TEXT NOT NULL DEFAULT '[]',
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_collections_kind_created ON user_collections(kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_user_collections_source_event ON user_collections(source_event_id);

-- Spec 09: 双向对称抽屉查阅请求
CREATE TABLE IF NOT EXISTS drawer_access_requests (
  id             TEXT PRIMARY KEY,
  requester      TEXT NOT NULL,
  target_owner   TEXT NOT NULL,
  target_id      TEXT NOT NULL,
  target_title   TEXT NOT NULL,
  reason         TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'pending',
  share_event_id TEXT,
  desk_path      TEXT,
  reply_note     TEXT NOT NULL DEFAULT '',
  created_at     INTEGER NOT NULL,
  decided_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_drawer_req_status ON drawer_access_requests(target_owner, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_drawer_req_target ON drawer_access_requests(requester, target_owner, target_id, status);
`;

const MIGRATION_006_EVENT_FTS = `
-- 12. 对话原件可重建 FTS5 派生索引（rowid 绑定 events.seq，供 chat_history 模糊检索，随时可从 events 重建）
CREATE VIRTUAL TABLE IF NOT EXISTS event_fts USING fts5(
  content_tokens,
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(created_at, seq);
`;

const MIGRATION_012_HUB_BOOKS = `
-- 电子书章节派生索引（Spec 07 §7.3，可随时从源文件重建；chapter_index 为 1-based）
CREATE TABLE IF NOT EXISTS hub_book_chapters (
  item_id       TEXT NOT NULL,
  chapter_index INTEGER NOT NULL,
  title         TEXT NOT NULL,
  char_count    INTEGER NOT NULL,
  para_count    INTEGER NOT NULL,
  content_json  TEXT NOT NULL,
  source_hash   TEXT NOT NULL,
  depth         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (item_id, chapter_index),
  FOREIGN KEY (item_id) REFERENCES hub_items(id) ON DELETE CASCADE
);
`;

const MIGRATION_018_MUSIC_PHASE2 = `
-- Spec 13 Phase 2: Psyber 本地音乐/播客库、双人播客断点、文字稿缓存与持久化递歌队列
CREATE TABLE IF NOT EXISTS resident_music_likes (
  track_id       TEXT PRIMARY KEY,
  resource_type  TEXT NOT NULL DEFAULT 'song',
  title          TEXT NOT NULL,
  artist         TEXT NOT NULL DEFAULT '',
  album          TEXT NOT NULL DEFAULT '',
  cover_url      TEXT,
  duration_sec   INTEGER,
  main_track_id  TEXT,
  note           TEXT,
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_resident_music_likes_created ON resident_music_likes(created_at DESC);

CREATE TABLE IF NOT EXISTS resident_music_playlists (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  cover_url      TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_resident_music_playlists_updated ON resident_music_playlists(updated_at DESC);

CREATE TABLE IF NOT EXISTS resident_music_playlist_tracks (
  playlist_id    TEXT NOT NULL REFERENCES resident_music_playlists(id) ON DELETE CASCADE,
  track_id       TEXT NOT NULL,
  resource_type  TEXT NOT NULL DEFAULT 'song',
  title          TEXT NOT NULL,
  artist         TEXT NOT NULL DEFAULT '',
  album          TEXT NOT NULL DEFAULT '',
  cover_url      TEXT,
  duration_sec   INTEGER,
  main_track_id  TEXT,
  note           TEXT,
  position       INTEGER NOT NULL DEFAULT 0,
  added_at       INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, track_id)
);
CREATE INDEX IF NOT EXISTS idx_resident_playlist_tracks_order ON resident_music_playlist_tracks(playlist_id, position ASC, added_at ASC);

CREATE TABLE IF NOT EXISTS resident_podcast_subs (
  radio_id       TEXT PRIMARY KEY,
  source         TEXT NOT NULL DEFAULT 'netease_dj',
  title          TEXT NOT NULL,
  host           TEXT NOT NULL DEFAULT '',
  description    TEXT NOT NULL DEFAULT '',
  cover_url      TEXT,
  note           TEXT,
  subscribed_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_resident_podcast_subs_at ON resident_podcast_subs(subscribed_at DESC);

CREATE TABLE IF NOT EXISTS resident_music_history (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  track_id       TEXT NOT NULL,
  resource_type  TEXT NOT NULL DEFAULT 'song',
  title          TEXT NOT NULL,
  artist         TEXT NOT NULL DEFAULT '',
  cover_url      TEXT,
  duration_sec   INTEGER,
  listened_at    INTEGER NOT NULL,
  note           TEXT
);
CREATE INDEX IF NOT EXISTS idx_resident_music_history_at ON resident_music_history(listened_at DESC);

CREATE TABLE IF NOT EXISTS music_podcast_progress (
  actor          TEXT NOT NULL DEFAULT 'user',
  program_id     TEXT NOT NULL,
  radio_id       TEXT NOT NULL DEFAULT '',
  position_sec   INTEGER NOT NULL DEFAULT 0,
  duration_sec   INTEGER NOT NULL DEFAULT 0,
  completed      INTEGER NOT NULL DEFAULT 0,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (actor, program_id)
);
CREATE INDEX IF NOT EXISTS idx_music_podcast_progress_actor ON music_podcast_progress(actor, updated_at DESC);

CREATE TABLE IF NOT EXISTS music_podcast_transcripts (
  program_id     TEXT PRIMARY KEY,
  source         TEXT NOT NULL DEFAULT 'netease_dj',
  engine         TEXT NOT NULL,
  language       TEXT NOT NULL DEFAULT 'zh-CN',
  segments_json  TEXT NOT NULL,
  full_text      TEXT NOT NULL DEFAULT '',
  created_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS music_handovers (
  id             TEXT PRIMARY KEY,
  track_id       TEXT NOT NULL,
  resource_type  TEXT NOT NULL DEFAULT 'song',
  title          TEXT NOT NULL,
  artist         TEXT NOT NULL DEFAULT '',
  album          TEXT NOT NULL DEFAULT '',
  cover_url      TEXT,
  duration_sec   INTEGER,
  main_track_id  TEXT,
  note           TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'pending',
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  handled_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_music_handovers_status_exp ON music_handovers(status, expires_at, created_at DESC);
`;

/** 派生统计表每表硬行数上限（Spec 15 §3.6），超出后按 id ASC 分批清理最旧记录 */
export const DEFAULT_TELEMETRY_MAX_ROWS = 200_000;

const MIGRATION_022_TELEMETRY = `
-- 1. 全场景 LLM / Embedding / Decision / 生图调用账本（派生表，可随时清空）
CREATE TABLE IF NOT EXISTS llm_call_stats (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at            INTEGER NOT NULL,
  purpose               TEXT NOT NULL,
  turn_id               TEXT,
  session_id            TEXT,
  job_id                TEXT,
  provider              TEXT NOT NULL,
  model                 TEXT NOT NULL,
  slot                  TEXT,
  status                TEXT NOT NULL,
  stop_reason           TEXT,
  error_code            TEXT,
  is_fallback           INTEGER NOT NULL DEFAULT 0,
  fallback_from         TEXT,
  retry_count           INTEGER NOT NULL DEFAULT 0,
  input_tokens          INTEGER NOT NULL DEFAULT 0,
  output_tokens         INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens    INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd    REAL NOT NULL DEFAULT 0,
  ttft_ms               INTEGER,
  duration_ms           INTEGER NOT NULL DEFAULT 0,
  prefix_hash           TEXT,
  prefix_changed        INTEGER NOT NULL DEFAULT 0,
  prefix_reset_reason   TEXT,
  unexpected_cache_miss INTEGER NOT NULL DEFAULT 0,
  prev_turn_gap_sec     INTEGER,
  context_chars_json    TEXT
);

CREATE INDEX IF NOT EXISTS idx_llm_call_stats_created_at ON llm_call_stats(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_call_stats_purpose_ts ON llm_call_stats(purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_call_stats_turn_id ON llm_call_stats(turn_id);

-- 2. 后台作业、单轮耗时拆解、工具调用与离线通知投递记录（派生表，可随时清空）
CREATE TABLE IF NOT EXISTS runtime_events_stats (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at      INTEGER NOT NULL,
  category        TEXT NOT NULL,
  name            TEXT NOT NULL,
  status          TEXT NOT NULL,
  duration_ms     INTEGER NOT NULL DEFAULT 0,
  turn_id         TEXT,
  session_id      TEXT,
  code            TEXT,
  summary         TEXT,
  metrics_json    TEXT
);

CREATE INDEX IF NOT EXISTS idx_runtime_events_cat_ts ON runtime_events_stats(category, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runtime_events_cat_name_ts ON runtime_events_stats(category, name, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runtime_events_turn_id ON runtime_events_stats(turn_id);
`;

/**
 * 打开 SQLite 数据库并启用 WAL + 外键 + 忙等待，保证单进程并发读写稳定。
 */
export function openDatabase(dbPath: string): Database {
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

export function runMigrations(db: Database, nowMs: number): void {
  db.exec(MIGRATION_001_INIT);
  const v1 = db.query("SELECT 1 FROM _migrations WHERE version = 1").get();
  if (!v1) {
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (1, ?)").run(nowMs);
  }
  db.exec(MIGRATION_002_CARD_LINKS);
  const v2 = db.query("SELECT 1 FROM _migrations WHERE version = 2").get();
  if (!v2) {
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (2, ?)").run(nowMs);
  }
  db.exec(MIGRATION_003_ACTIVITIES);
  const v3 = db.query("SELECT 1 FROM _migrations WHERE version = 3").get();
  if (!v3) {
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (3, ?)").run(nowMs);
  }
  const v4 = db.query("SELECT 1 FROM _migrations WHERE version = 4").get();
  if (!v4) {
    const hasPinned = db
      .query("SELECT 1 FROM pragma_table_info('card_index') WHERE name = 'pinned'")
      .get();
    if (!hasPinned) {
      db.exec("ALTER TABLE card_index ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;");
    }
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (4, ?)").run(nowMs);
  }
  const v5 = db.query("SELECT 1 FROM _migrations WHERE version = 5").get();
  if (!v5) {
    db.exec(MIGRATION_005_PERCEPTION);
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (5, ?)").run(nowMs);
  }
  const v6 = db.query("SELECT 1 FROM _migrations WHERE version = 6").get();
  if (!v6) {
    db.exec(MIGRATION_006_EVENT_FTS);
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (6, ?)").run(nowMs);
  }
  const v7 = db.query("SELECT 1 FROM _migrations WHERE version = 7").get();
  if (!v7) {
    const hasUserUseCount = db
      .query("SELECT 1 FROM pragma_table_info('stickers') WHERE name = 'user_use_count'")
      .get();
    if (!hasUserUseCount) {
      db.exec("ALTER TABLE stickers ADD COLUMN user_use_count INTEGER NOT NULL DEFAULT 0;");
    }
    const hasUserLastUsedAt = db
      .query("SELECT 1 FROM pragma_table_info('stickers') WHERE name = 'user_last_used_at'")
      .get();
    if (!hasUserLastUsedAt) {
      db.exec("ALTER TABLE stickers ADD COLUMN user_last_used_at INTEGER;");
    }
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (7, ?)").run(nowMs);
  }
  const v8 = db.query("SELECT 1 FROM _migrations WHERE version = 8").get();
  if (!v8) {
    // 1. card_index 新增记忆冷热列 warmth（warm | cold），与内容有效性 status 解耦
    const hasWarmth = db
      .query("SELECT 1 FROM pragma_table_info('card_index') WHERE name = 'warmth'")
      .get();
    if (!hasWarmth) {
      db.exec("ALTER TABLE card_index ADD COLUMN warmth TEXT NOT NULL DEFAULT 'warm';");
    }
    // 2. card_embeddings 为纯派生向量缓存表，升级为支持长卡分块（chunk_index + chunk_hash + heading + char_start/end）
    const hasChunkIndex = db
      .query("SELECT 1 FROM pragma_table_info('card_embeddings') WHERE name = 'chunk_index'")
      .get();
    if (!hasChunkIndex) {
      db.exec(`
        DROP TABLE IF EXISTS card_embeddings;
        CREATE TABLE card_embeddings (
          path         TEXT NOT NULL,
          model_key    TEXT NOT NULL,
          chunk_index  INTEGER NOT NULL DEFAULT 0,
          total_chunks INTEGER NOT NULL DEFAULT 1,
          content_hash TEXT NOT NULL,
          chunk_hash   TEXT NOT NULL,
          heading      TEXT NOT NULL DEFAULT '',
          char_start   INTEGER NOT NULL DEFAULT 0,
          char_end     INTEGER NOT NULL DEFAULT 0,
          dim          INTEGER NOT NULL,
          vec          BLOB NOT NULL,
          updated_at   INTEGER NOT NULL,
          PRIMARY KEY (path, model_key, chunk_index)
        );
        CREATE INDEX IF NOT EXISTS idx_card_embeddings_model_path ON card_embeddings(model_key, path);
      `);
    }
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (8, ?)").run(nowMs);
  }
  const v9 = db.query("SELECT 1 FROM _migrations WHERE version = 9").get();
  if (!v9) {
    const hasTotalChunks = db
      .query("SELECT 1 FROM pragma_table_info('card_embeddings') WHERE name = 'total_chunks'")
      .get();
    if (!hasTotalChunks) {
      // 给已升级过 v8 的库补齐 total_chunks 并清空旧派生行，防止不完整缓存误命中快路径
      db.exec(`
        ALTER TABLE card_embeddings ADD COLUMN total_chunks INTEGER NOT NULL DEFAULT 1;
        DELETE FROM card_embeddings;
      `);
    }
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (9, ?)").run(nowMs);
  }
  const v10 = db.query("SELECT 1 FROM _migrations WHERE version = 10").get();
  if (!v10) {
    db.exec(MIGRATION_010_HUB);
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (10, ?)").run(nowMs);
  }
  const v11 = db.query("SELECT 1 FROM _migrations WHERE version = 11").get();
  if (!v11) {
    db.exec(MIGRATION_011_SPACE);
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (11, ?)").run(nowMs);
  }
  const v12 = db.query("SELECT 1 FROM _migrations WHERE version = 12").get();
  if (!v12) {
    db.exec(MIGRATION_012_HUB_BOOKS);
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (12, ?)").run(nowMs);
  }
  const v13 = db.query("SELECT 1 FROM _migrations WHERE version = 13").get();
  if (!v13) {
    db.exec(
      "UPDATE media_assets SET pinned = 0 WHERE origin NOT IN ('sticker', 'hub_cover', 'hub_book_image') AND pinned = 1;",
    );
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (13, ?)").run(nowMs);
  }
  const v14 = db.query("SELECT 1 FROM _migrations WHERE version = 14").get();
  if (!v14) {
    const hasDescription = db
      .query("SELECT 1 FROM pragma_table_info('stickers') WHERE name = 'description'")
      .get();
    if (!hasDescription) {
      db.exec("ALTER TABLE stickers ADD COLUMN description TEXT NOT NULL DEFAULT '';");
    }
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (14, ?)").run(nowMs);
  }
  const v15 = db.query("SELECT 1 FROM _migrations WHERE version = 15").get();
  if (!v15) {
    db.exec(`
      -- 13. 召回全量路由日志（含跳过/拦截/空池轮次，便于复盘为何未浮出）
      CREATE TABLE IF NOT EXISTS recall_logs (
        turn_id                TEXT PRIMARY KEY,
        session_id             TEXT NOT NULL,
        query                  TEXT NOT NULL,
        outcome                TEXT NOT NULL,
        gate_score             REAL,
        used_decision_gate     INTEGER NOT NULL DEFAULT 0,
        callback_bypassed_gate INTEGER NOT NULL DEFAULT 0,
        timed_out              INTEGER NOT NULL DEFAULT 0,
        time_filter_json       TEXT,
        top_candidates_json    TEXT,
        recalled_count         INTEGER NOT NULL DEFAULT 0,
        created_at             INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_recall_logs_session ON recall_logs(session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_recall_logs_outcome ON recall_logs(outcome, created_at DESC);

      -- 14. 召回错题快照集（noisy/missed 反馈自动冻结现场，不随后续记忆改动漂移）
      CREATE TABLE IF NOT EXISTS recall_mistakes (
        id                     INTEGER PRIMARY KEY AUTOINCREMENT,
        turn_id                TEXT NOT NULL,
        session_id             TEXT,
        query                  TEXT NOT NULL,
        recent_turns_json      TEXT NOT NULL DEFAULT '[]',
        card_path              TEXT NOT NULL DEFAULT '',
        card_title             TEXT NOT NULL DEFAULT '',
        card_excerpt_snapshot  TEXT NOT NULL DEFAULT '',
        snapshot_commit        TEXT,
        verdict                TEXT NOT NULL,
        note                   TEXT,
        turn_created_at        INTEGER,
        created_at             INTEGER NOT NULL,
        UNIQUE(turn_id, card_path, verdict)
      );
      CREATE INDEX IF NOT EXISTS idx_recall_mistakes_created ON recall_mistakes(created_at DESC);
    `);
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (15, ?)").run(nowMs);
  }
  const hasTurnCreatedAt = db
    .query("SELECT 1 FROM pragma_table_info('recall_mistakes') WHERE name = 'turn_created_at'")
    .get();
  if (!hasTurnCreatedAt) {
    db.exec("ALTER TABLE recall_mistakes ADD COLUMN turn_created_at INTEGER;");
  }

  const v16 = db.query("SELECT 1 FROM _migrations WHERE version = 16").get();
  if (!v16) {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_hub_items_memory_thread ON hub_items(memory_thread_path) WHERE memory_thread_path IS NOT NULL;",
    );
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (16, ?)").run(nowMs);
  }

  const hasBookChapterDepth = db
    .query("SELECT 1 FROM pragma_table_info('hub_book_chapters') WHERE name = 'depth'")
    .get();
  if (!hasBookChapterDepth) {
    db.exec("ALTER TABLE hub_book_chapters ADD COLUMN depth INTEGER NOT NULL DEFAULT 0;");
  }

  const v17 = db.query("SELECT 1 FROM _migrations WHERE version = 17").get();
  if (!v17) {
    const hasReplyToNoteId = db
      .query("SELECT 1 FROM pragma_table_info('hub_notes') WHERE name = 'reply_to_note_id'")
      .get();
    if (!hasReplyToNoteId) {
      db.exec("ALTER TABLE hub_notes ADD COLUMN reply_to_note_id TEXT;");
    }
    db.exec("CREATE INDEX IF NOT EXISTS idx_hub_notes_reply_to ON hub_notes(reply_to_note_id);");
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (17, ?)").run(nowMs);
  }

  const v18 = db.query("SELECT 1 FROM _migrations WHERE version = 18").get();
  if (!v18) {
    db.exec(MIGRATION_018_MUSIC_PHASE2);
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (18, ?)").run(nowMs);
  }

  const hasRecallTraceExcerpt = db
    .query("SELECT 1 FROM pragma_table_info('recall_traces') WHERE name = 'excerpt'")
    .get();
  if (!hasRecallTraceExcerpt) {
    db.exec("ALTER TABLE recall_traces ADD COLUMN excerpt TEXT;");
  }

  const v19 = db.query("SELECT 1 FROM _migrations WHERE version = 19").get();
  if (!v19) {
    // Spec 14 Slice 3：可重建派生列 situation_triggers + 当轮枚举态留痕列（供评测与回放，不进对话流与 UI）
    const hasSituationTriggers = db
      .query("SELECT 1 FROM pragma_table_info('card_index') WHERE name = 'situation_triggers'")
      .get();
    if (!hasSituationTriggers) {
      db.exec("ALTER TABLE card_index ADD COLUMN situation_triggers TEXT;");
    }
    const hasTraceSituationStates = db
      .query("SELECT 1 FROM pragma_table_info('recall_traces') WHERE name = 'situation_states'")
      .get();
    if (!hasTraceSituationStates) {
      db.exec("ALTER TABLE recall_traces ADD COLUMN situation_states TEXT;");
    }
    const hasLogSituationStates = db
      .query("SELECT 1 FROM pragma_table_info('recall_logs') WHERE name = 'situation_states_json'")
      .get();
    if (!hasLogSituationStates) {
      db.exec("ALTER TABLE recall_logs ADD COLUMN situation_states_json TEXT;");
    }
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (19, ?)").run(nowMs);
  }

  const v20 = db.query("SELECT 1 FROM _migrations WHERE version = 20").get();
  if (!v20) {
    // 播客分集已听短评备忘 + 按节目批量查进度索引
    const hasProgressNote = db
      .query("SELECT 1 FROM pragma_table_info('music_podcast_progress') WHERE name = 'note'")
      .get();
    if (!hasProgressNote) {
      db.exec("ALTER TABLE music_podcast_progress ADD COLUMN note TEXT;");
    }
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_music_podcast_progress_actor_radio ON music_podcast_progress(actor, radio_id, updated_at DESC);",
    );
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (20, ?)").run(nowMs);
  }
  const v21 = db.query("SELECT 1 FROM _migrations WHERE version = 21").get();
  if (!v21) {
    // 书房/片单双游标：持久记录「读过的最远进度」，避免往回翻后再进入时已解锁批注重锁
    const hasFurthestProgress = db
      .query(
        "SELECT 1 FROM pragma_table_info('hub_participants') WHERE name = 'furthest_progress_value'",
      )
      .get();
    if (!hasFurthestProgress) {
      db.exec(
        "ALTER TABLE hub_participants ADD COLUMN furthest_progress_value INTEGER NOT NULL DEFAULT 0;",
      );
    }
    db.exec(
      "UPDATE hub_participants SET furthest_progress_value = progress_value WHERE furthest_progress_value < progress_value;",
    );
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (21, ?)").run(nowMs);
  }
  const v22 = db.query("SELECT 1 FROM _migrations WHERE version = 22").get();
  if (!v22) {
    db.exec(MIGRATION_022_TELEMETRY);
    db.query("INSERT INTO _migrations (version, applied_at) VALUES (22, ?)").run(nowMs);
  }
}
