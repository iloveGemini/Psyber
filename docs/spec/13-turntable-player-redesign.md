# Spec 13 · 唱片机播放器化升级：网易云统一音源、双人数据解耦、评论与播客

> **状态**：演进中（Phase 1–2 已落地，待 Phase 3 播客转写收尾后拟转正为音乐模块唯一活契约）
> **版本**：v0.3（2026-12-25 审阅定稿：去掉悬浮迷你唱片胶囊 `MusicMiniCapsule` 与独立抽屉 `MusicDrawerSheet`，改由 macOS/iOS 原生控制中心/锁屏组件 + `MPMediaItemPropertyArtwork` 封面统一控播，左侧导航栏「唱片机」保留在播微点与 `⇧⌘M` 直达；区分播客频道 `netease_dj_radio:` 与单集 `netease_dj:` 前缀并补 `dj_program_detail` 兜底与 `dj_sub` 用户订阅；保留旧版双人唱片架浏览入口；`music_play` 保留暂停/切歌/白噪音兼容并理清 `music_listen` 与 Hub 边界；Phase 3 转写补单飞锁与异步状态机）
> **地位**：唱片机（Turntable）空间与音乐模块的一体化播放器升级规程。围绕「统一网易云主音源、各听各的且彼此可见、补齐评论与播客、前端真正播放器化」落地端到端设计。
> **上游与修订关系**：
> - 演进 [`08-client-perception-and-music.md`](08-client-perception-and-music.md) §5（界面层聚焦网易云主源并移除本地音乐目录入口；补齐双人播放态解耦、评论与播客接口）；
> - 演进 [`12-living-spaces-and-activity-flow.md`](12-living-spaces-and-activity-flow.md) §3.2（将 `TurntablePage` 升级为完整一体化播放器，把原 `MusicDrawerSheet` 中的曲库/搜歌/漫游/账号能力收拢进唱片机一级空间）；
> - 衔接 [`07-activity-hub.md`](07-activity-hub.md)（保留既有 `hub_items(kind='music')` 双人乐评与歌词摘录的兼容互通）；
> - 遵循 [`DESIGN.md`](../../DESIGN.md)（暖纸内容底 + 轻玻璃浮层器皿）。
> **负责模块**：`server/src/extensions/music/`、`server/src/api/music_routes.ts`、`server/src/core/db.ts`、`app/lib/core/music/`、`app/lib/features/music/`、`app/lib/features/hub/living_space_pages.dart`

---

## 1. 背景与核心设计决议

当前唱片机模块存在四个结构性痛点：
1. **入口割裂**：`TurntablePage` 只有顶部紧凑播控条 + 底部 Hub 音乐归档，而真正的网易云搜歌、歌单、日推、私人 FM 与扫码登录全部藏在弹窗 `MusicDrawerSheet` 中。
2. **双人归属混杂**：播放态只有一个全局 `task_cursors['music:state']`，Psyber 调 `music_play` 会直接顶掉用户正在放的歌；`music_playlist(action='add')` 会直接修改用户的网易云歌单；Psyber 没有独立的本地红心、歌单、播客订阅与「此刻在听」状态。
3. **能力有后端无前端或未吃满**：`NeteaseMusicProvider.getComments()` 已供 AI 工具使用，但无 REST 接口和前端界面；`getPlaylistTracks` 截断前 50 首，未启用包内已有的 `playlist_track_all` 分页；无播客接入。
4. **本地目录干扰主链路**：唱片机界面混合了本地音乐目录（`local`）与网易云，增加了选择与维护负担。

本次升级确立五条核心设计决议：

1. **唱片机界面统一走网易云，直接移除本地音乐目录入口**：前端搜索、曲库、歌单与播放流全面以网易云音乐为核心音源，**直接从唱片机界面移除本地曲库（`local`）入口与切换项**（白噪音 `rain` / `breeze` / `coffee` 作为独立声景开关保留；服务端旧 `/local/:id/stream` 路由按需保留兜底或后续清理，不在 UI 暴露）。
2. **双人数据解耦 + 互相可见（「各听各的，彼此可见」）**：
   - **User 侧数据存网易云账号**（红心、歌单、日推、漫游、最近播放、订阅播客）；
   - **Psyber 侧数据存服务端本地 SQLite 独立表**（TA 的红心、自建歌单与选歌备注、收听历史、播客订阅与笔记、以及 TA 独立的「此刻在听」播放态）；
   - 播客断点进度按 `(actor, program_id)` 维度独立记录，双方听长播客互不覆盖进度；
   - 双方互不干扰各自收听，同时均可在唱片机或通过 AI 工具完整浏览对方的歌单、红心、播客订阅与最近在听。
3. **Psyber 给用户放歌做成工具参数（`direct` vs `hand_over`）且递歌持久化**：
   - 自己戴耳机听走 `music_listen`（只更新 Psyber 自己的 `resident_playback`、本地历史与断点进度，不碰用户扬声器）；
   - 给用户放歌/推歌走 `music_play`，通过显式参数控制投递方式：
     - `delivery: "hand_over"`（递一首歌给用户）：后端**持久化落库** `music_handovers`（像门缝纸条一样防离线/锁屏错过）并同步推 SSE `music.handover`，客户端在线立即浮现、离线重连后自动拉取待收递歌卡，由用户一键点开播或加入下一首，不打断当前播放；
     - `delivery: "direct"`（直接切播）：立刻切换客户端当前正在播放的曲目（沿用现有 SSE `music.updated` 机制，适用于用户明确要求「帮我放一首 XX」等场景）。
4. **补齐网易云评论全链路**：后端升级至 `comment_new` + `comment_floor`，覆盖歌曲与播客节目，支持按最热 / 推荐 / 最新排序与分页；前端提供评论面板与「和 TA 聊聊这条评论」快捷引用。
5. **原生接入网易云播客（预留多源扩展 + 双层收听）**：
   - 所有播客 ID 从建表起强制带源前缀且区分频道与单集：**播客频道 `netease_dj_radio:<rid>`，播客单集 `netease_dj:<programId>`**（未来无痛扩展 `rss_feed:<hash>` / `rss_ep:<hash>`）；
   - Phase 3 复用项目已安装的 `@neteasecloudmusicapienhanced/api`，通过 `mainTrackId`（缺失时自动调 `dj_program_detail` 回查）走现有 `song_url_v1` 解析音频流，并接入 `dj_sub` 支持用户一键订阅/取消订阅；客户端补齐倍速、±15s 跳转与断点续播；
   - AI 听长播客采用**「先转写带时间戳文字稿快速刷主线 + 挑感兴趣的时间段切原声细听语调」**的双层收听模式；转写后端做成可插拔 `PodcastTranscriber`（带单飞去重锁、异步状态机 `pending/running/ready/failed` 与 3h/200MB 护栏），**macOS 26+ 默认直接走苹果原生离线 `SpeechAnalyzer` / `SpeechTranscriber`（零 Whisper 重依赖）**。
6. **移除应用内悬浮胶囊，回归系统原生播控**：
   - 彻底移除悬浮 `MusicMiniCapsule` 与重复的 `MusicDrawerSheet` 抽屉，还给聊天、书房、书桌彻底干净的静室画面；
   - 跨应用/锁屏播控统一交由 **macOS 控制中心/菜单栏「正在播放」、键盘媒体键、iOS 锁屏/控制中心/灵动岛与 AirPods** 承担，补齐原生 `MPMediaItemPropertyArtwork` 封面图下发与缓存；
   - 应用内通过左侧导航栏/移动左抽屉「唱片机」一键直达（`⇧⌘M` 改为直切唱片机页），播放中在「唱片机」导航项右侧展示轻量在播微点；TA 递歌时在非唱片机页顶部短暂轻弹暖纸提示条，同时点亮唱片机未看角标（并入 `musicUnseen`）。

---

## 2. 核心数据架构：双人解耦与互相可见

### 2.1 双人数据归属总览

| 维度 | User 侧（云端 · 网易云账号） | Psyber 侧（本地 · SQLite 独立表） | 互动与互相可见 |
| :--- | :--- | :--- | :--- |
| **红心 / 喜欢** | 网易云 `likelist` / `like` | `resident_music_likes` | User 可浏览 TA 的红心并一键红心到自己网易云；TA 可查 User 红心 |
| **歌单** | 网易云自建与收藏歌单（`user_playlist` + `playlist_track_all`） | `resident_music_playlists` + `resident_music_playlist_tracks` | 彼此可浏览对方歌单；User 可一键将 TA 的歌单曲目收藏到自己网易云 |
| **播客订阅** | 网易云订阅 `dj_sublist` | `resident_podcast_subs` | 彼此可浏览对方订阅的播客频道 |
| **播客断点进度** | `music_podcast_progress(actor='user')` | `music_podcast_progress(actor='resident')` | 共用一张进度表，按 `actor` 隔离，双方独立续听长播客 |
| **播客文字稿缓存** | 共享缓存 `music_podcast_transcripts` | 共享缓存 `music_podcast_transcripts` | 单集转写一次双端复用，省算力、省 token |
| **播放态** | 客户端实际发声态 `user_playback`（沿用 `music:state`） | `resident_playback`（TA 此刻戴耳机在听什么） | 默认各听各的；通过 `music_play(delivery)` 显式「递歌（持久化）」或「直接切播」 |
| **最近播放 / 历史** | `record_recent_song` / `record_recent_dj` | `resident_music_history`（统一承载歌曲与播客历史） | 唱片机展示双方的最近常听 |
| **双人乐评与摘录** | 沿用 `hub_items(kind='music')` | 沿用 `hub_items(kind='music')` | 沉浸播放页「双人记事」Tab 兼容读写既有 Hub 数据，零数据丢失 |

### 2.2 服务端本地 SQLite 新增表（`server/src/core/db.ts`）

所有播客相关 ID 统一强制带源前缀且区分频道与单集（频道 `netease_dj_radio:<rid>`，单集 `netease_dj:<programId>`；未来扩展 `rss_feed:<hash>` / `rss_ep:<hash>`），杜绝纯数字硬编码，确保未来扩展 RSS / 小宇宙零拆表迁移：

```sql
-- 1. Psyber 的红心喜欢（歌曲或播客单集）
CREATE TABLE IF NOT EXISTS resident_music_likes (
  track_id       TEXT PRIMARY KEY,             -- netease:<songId> | netease_dj:<programId> | rss:<hash>
  resource_type  TEXT NOT NULL DEFAULT 'song', -- 'song' | 'program'
  title          TEXT NOT NULL,
  artist         TEXT NOT NULL DEFAULT '',
  album          TEXT NOT NULL DEFAULT '',
  cover_url      TEXT,
  duration_sec   INTEGER,
  main_track_id  TEXT,                         -- 网易云播客单集对应的 mainTrackId
  note           TEXT,                         -- TA 喜欢的原因/短评
  created_at     INTEGER NOT NULL
);

-- 2. Psyber 的自建歌单
CREATE TABLE IF NOT EXISTS resident_music_playlists (
  id             TEXT PRIMARY KEY,             -- 如 rpl_<nanoid>
  name           TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  cover_url      TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);

-- 3. Psyber 歌单曲目关联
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
  note           TEXT,                         -- 选入该歌单的理由/心情备注
  position       INTEGER NOT NULL DEFAULT 0,
  added_at       INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, track_id)
);

-- 4. Psyber 的播客频道订阅
CREATE TABLE IF NOT EXISTS resident_podcast_subs (
  radio_id       TEXT PRIMARY KEY,             -- 带源前缀：netease_dj_radio:<rid> | rss_feed:<hash>
  source         TEXT NOT NULL DEFAULT 'netease_dj',
  title          TEXT NOT NULL,
  host           TEXT NOT NULL DEFAULT '',
  description    TEXT NOT NULL DEFAULT '',
  cover_url      TEXT,
  note           TEXT,                         -- TA 订阅这个播客的原因
  subscribed_at  INTEGER NOT NULL
);

-- 5. Psyber 的收听历史（统一承载歌曲与播客单集）
CREATE TABLE IF NOT EXISTS resident_music_history (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  track_id       TEXT NOT NULL,                -- 带源前缀：netease:<id> | netease_dj:<programId>
  resource_type  TEXT NOT NULL DEFAULT 'song', -- 'song' | 'program'
  title          TEXT NOT NULL,
  artist         TEXT NOT NULL DEFAULT '',
  cover_url      TEXT,
  duration_sec   INTEGER,
  listened_at    INTEGER NOT NULL,
  note           TEXT                          -- 可选听后感
);

-- 6. 播客单集断点续播进度（User 与 Psyber 共用，按 actor 隔离）
CREATE TABLE IF NOT EXISTS music_podcast_progress (
  actor          TEXT NOT NULL DEFAULT 'user', -- 'user' | 'resident'
  program_id     TEXT NOT NULL,                -- 带源前缀：netease_dj:<programId> | rss_ep:<hash>
  radio_id       TEXT NOT NULL DEFAULT '',     -- 带源前缀：netease_dj_radio:<rid> | rss_feed:<hash>
  position_sec   INTEGER NOT NULL DEFAULT 0,
  duration_sec   INTEGER NOT NULL DEFAULT 0,
  completed      INTEGER NOT NULL DEFAULT 0,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (actor, program_id)
);

-- 7. 播客单集带时间戳文字稿缓存（一次转写，双端复用）
CREATE TABLE IF NOT EXISTS music_podcast_transcripts (
  program_id     TEXT PRIMARY KEY,             -- 带源前缀：netease_dj:<programId> | rss:<hash>
  source         TEXT NOT NULL DEFAULT 'netease_dj',
  engine         TEXT NOT NULL,                -- 'voice_lyric' | 'apple_speech' | 'external_stt'
  language       TEXT NOT NULL DEFAULT 'zh-CN',
  segments_json  TEXT NOT NULL,                -- JSON: [{ "startSec": number, "endSec": number, "text": string }]
  full_text      TEXT NOT NULL DEFAULT '',
  created_at     INTEGER NOT NULL
);

-- 8. 递歌持久化队列（防止用户锁屏/离线错过 SSE music.handover）
CREATE TABLE IF NOT EXISTS music_handovers (
  id             TEXT PRIMARY KEY,             -- 如 ho_<nanoid>
  track_id       TEXT NOT NULL,                -- 带源前缀
  resource_type  TEXT NOT NULL DEFAULT 'song', -- 'song' | 'program'
  title          TEXT NOT NULL,
  artist         TEXT NOT NULL DEFAULT '',
  album          TEXT NOT NULL DEFAULT '',
  cover_url      TEXT,
  duration_sec   INTEGER,
  main_track_id  TEXT,
  note           TEXT NOT NULL DEFAULT '',     -- Psyber 递歌附言
  status         TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'accepted' | 'dismissed'
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,             -- 默认 7 天过期自动不再弹出
  handled_at     INTEGER
);
```

> **Psyber 实时在听态（`resident_playback`）**：存于 `task_cursors['music:resident_state']` 并通过 SSE `music.resident_updated` 推送，结构包含 `{ status: 'listening' | 'idle', track, startedAt, expiresAt, note }`。单曲播完（或超过 `durationSec + 5m`）自动回落 `idle`，前端在「TA 的」分区实时展示「TA 正在听：xxx」。

---

## 3. AI 工具与动态上下文升级

### 3.1 `music_play` 投递方式参数化（含离线持久化与既有播控兼容）

重构 Tier 3 工具 `music_play`（`server/src/extensions/music/service.ts`），**保留现有暂停/继续/切歌（`action: "play" | "pause" | "resume" | "next" | "prev"`）、白噪音（`mode: "noise"`, `noise_track`）与 `query` 关键词一步直达能力**，并把具体曲目/播客点播拆为显式 `delivery` 参数：

| 参数 | 类型 | 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `action` | `"play" \| "pause" \| "resume" \| "next" \| "prev"` | 否（默认 `"play"`） | 播控动作；`pause/resume/next/prev` 与白噪音模式直接控制客户端，不走 `hand_over` |
| `mode` / `noise_track` | `"music" \| "noise"` / `"rain" \| "breeze" \| "coffee"` | 否 | 切换音乐或氛围白噪音（兼容既有调用） |
| `id` / `track_id` | `string` | 否 | 带源前缀的曲目或播客节目 ID（兼容 `id` 与 `track_id` 两种字段名；须命中检索白名单防幻觉） |
| `query` | `string` | 否 | 未传 ID 时按关键词搜网易云首条匹配并投递 |
| `delivery` | `"hand_over" \| "direct"` | 否（默认 `"hand_over"`） | **`"hand_over"`**：写入 `music_handovers(status='pending')` 并推 SSE `music.handover`（同时计入 `musicUnseen` 角标），客户端在线即刻顶部轻弹、离线重连后自动拉取待收递歌卡，用户一键「立即播放」「下一首播放」或「收起」，不打断当前播放；**`"direct"`**：直接切换用户客户端当前播放曲目（SSE `music.updated`, `emitter: "agent"`），仅用于用户明确要求直接放歌、换歌或开启一起听的场景 |
| `note` / `reason` | `string` | 否 | 递歌/放歌时附带的一句短话（兼容 `note` 与 `reason`，展示在递歌卡片上，≤ 80 字） |

- **工具提示词约束**：
  - 用户明确说「帮我放一首 XX」「切下一首」「暂停」「开点雨声」时传 `delivery: "direct"`（或对应 `action`/`noise_track`）；
  - 对话中自然分享、推荐、或在用户可能正在听别的歌时主动递歌，优先传 `delivery: "hand_over"`；
  - 若只是 Psyber 自己想听一首歌或播客，调用 `music_listen` 而不是 `music_play`。
- **与 Hub 音乐架子的边界**：Phase 2 落地 `resident_music_history` 后，`music_listen` 随手听歌仅记入 TA 的本地收听历史与 `resident_playback`，**不再自动往共享 `hub_items(kind='music')` 刷条**，仅在双方主动写乐评或收藏上架时入双人架子；同时在 `prompts/main.md` 与 `direct.ts` 状态标签补齐 `music_resident_library`。

### 3.2 其他音乐 AI 工具拆分与权限收口

| 工具名 | 归属与职责 | 变更点 |
| :--- | :--- | :--- |
| `music_search` | 统一搜索网易云 | 新增 `type: "song" \| "playlist" \| "podcast" \| "voice"`（默认 `"song"`），移除 `local` 选项 |
| `music_listen` | Psyber 自己戴耳机听 | 听完自动写 `resident_music_history`、更新 `resident_playback`，播客单集同步更新 `music_podcast_progress(actor='resident')`。针对长播客采用**双层收听**：支持 `mode: "transcript"`（优先读缓存文字稿并分页/按时间区间浏览，像翻书一样低 token 刷完主线）与 `mode: "audio"`（对感兴趣的时间戳传入 `start_sec` + `duration_sec` 切 1–3 分钟原声细听语调，保留 12 分钟单次原声护栏） |
| `music_playlist` | 查看 User 或 Psyber 的歌单/红心/播客/最近播放与盲抽发现 | 支持 `owner: "user" \| "resident"`（`list/view/likes/recent/podcasts` 默认 `user`，`similar/wild_playlist` 默认 `resident`）；`view` 展开播客频道分集时自动附带双人进度与 `resident` 短评备忘；新增 `similar`（按红心或指定 `track_id` 捞相似新曲并排除已听/红心，含全量本地记录与 `owner="user"` 时排除用户已听）与 `wild_playlist`（按红心相似或风格 `tag` 抽野生歌单，可选 `unpack=true` 跳过空歌单顺手拆单）；`owner="user"` **默认只读**，仅在用户明确要求代操作时才允许 `add` 到用户网易云歌单 |
| `music_resident_library`（新增） | Psyber 自管本地音乐与播客库 | 支持 `action: "like" \| "unlike" \| "create_playlist" \| "add_to_playlist" \| "remove_from_playlist" \| "delete_playlist" \| "subscribe_podcast" \| "unsubscribe_podcast" \| "mark_podcast_episode"`（给播客单集打已听/未听标记或写短评备忘，限播客单集 ID，保留已有断点且 `completed=false` 时归零结尾断点），全部读写本地 SQLite 表，绝不误改用户网易云账号 |
| `music_comments` | 读取网易云评论 | 新增 `resource_type: "song" \| "program"` 与 `sort: "hot" \| "recommend" \| "latest"`，支持查看播客节目评论 |

### 3.3 Dynamic Tail `<music>` 上下文升级

`MusicService.getContextLine()` 同时简明呈现双人状态（严格控制 token 体积）：
- 用户播放中：保留现有曲名/歌手/白噪音 + 3 句实时歌词窗（播客则显示节目名 + 当前播放进度，如 `18:20 / 45:00`）；
- Psyber 自己在听：若 `resident_playback` 处于活跃窗内，追加一行极短提示（如 `你刚才戴耳机在听：《xxx》`），保持对话连续性。

---

## 4. 网易云播客接入与离线语音转写方案

基于项目已安装的 `@neteasecloudmusicapienhanced/api`（已实测验证其内建模块与文档），同时在协议层抽象 `PodcastSourceProvider`（本期仅实现 `netease_dj`，后续可无痛扩展 `rss` / `xiaoyuzhou`）。

### 4.1 网易云播客接口映射与音频解析机制

| 能力 | 网易云 API 模块 | 服务端路由 | 说明 |
| :--- | :--- | :--- | :--- |
| 用户订阅的播客 | `dj_sublist` / `dj_sub` | `GET /api/v1/music/podcasts/subscribed`、`POST /api/v1/music/podcasts/:rid/subscribe` | 需网易云登录；支持查看订阅与一键订阅/取消订阅 |
| 推荐 / 热门播客 | `dj_recommend` / `dj_personalize_recommend` | `GET /api/v1/music/podcasts/recommend` | 发现页展示 |
| 最近收听播客/声音 | `record_recent_dj` / `record_recent_voice` | `GET /api/v1/music/podcasts/recent` | 与 `music_podcast_progress(actor='user')` 合并 |
| 搜索播客 / 声音 | `cloudsearch(type=1009 \| 2000)` / `voicelist_search` | `GET /api/v1/music/search?type=podcast\|voice` | 统一走搜索接口：频道返回 `netease_dj_radio:<rid>`，单集返回 `netease_dj:<programId>` |
| 播客详情与分集列表 | `dj_detail(rid)` + `dj_program(rid, limit, offset, asc)` | `GET /api/v1/music/podcasts/:rid` / `/programs` | 支持正序/倒序与分页；`/programs` 附带本地 `userProgress` / `residentProgress`（含 `note` 短评备忘；无进度行时回退老 `resident_music_history` 标为已听完） |
| 单集播放流解析 | **`dj_program_detail(id)` 兜底 + `song_url_v1(id=mainTrackId)`** | `GET /api/v1/music/parse?id=netease_dj:<programId>` | 核心机制：`dj_program` 的 `mp3Url` 已废弃，优先读已缓存 `mainTrackId`，冷启动/递歌未命中缓存时自动调 `dj_program_detail` 回查 `mainTrackId` 与元信息，再走 `song_url_v1`/`song_url` 拿音频直链 |
| 播客节目评论 | `comment_new(type=4, id=programId)` | `GET /api/v1/music/comments?resourceType=program&id=...` | **注意**：评论接口必须传剥离前缀后的 `programId`，不可传 `mainTrackId` |
| 单集断点进度同步 | `music_podcast_progress` | `GET/POST /api/v1/music/podcasts/progress` | 播放中每 15s 节流上报及暂停/切集时保存（支持 `actor`、`note` 短评备忘及省略字段不覆盖旧值的局部更新；显式 `completed=false` 且未传新 `positionSec` 时自动归零位于结尾 `nearEnd` 的旧断点，防下次上报回翻） |
| 单集文字稿获取/触发 | `music_podcast_transcripts` + `PodcastTranscriber` | `GET/POST /api/v1/music/podcasts/:programId/transcript` | 返回带时间戳分段文字稿，供 AI 与前端共用 |

### 4.2 播客语音转写策略（优先苹果原生 `SpeechAnalyzer`，不引入 Whisper）

为了避免把 60 分钟原声硬灌进多模态上下文导致 token 爆炸，同时不给项目引入沉重的 Whisper 模型与构建依赖，转写层抽象为可插拔 `PodcastTranscriber`，按以下优先级运行：

1. **一级（零开销）**：先查 `music_podcast_transcripts` 本地缓存；若无缓存且网易云该单集自带 `voice_lyric`，直接解析落库返回。
2. **二级（macOS 26+ 默认方案 · Apple 原生 `SpeechAnalyzer` + `SpeechTranscriber`）**：
   - 采用与 `cowatch/cowatch_helper.swift` 同构的极轻 Swift Helper CLI（`server/src/extensions/music/apple_speech_helper.swift`），调用 macOS 26（Tahoe）原生 `SpeechAnalyzer` + `SpeechTranscriber(locale: zh-CN, preset: .offlineTranscription)`；
   - **优势**：完全离线、免费、系统自带模型（通过 `AssetInventory` 按需系统级下载，零 App/服务端包体积增量）、专为长音频与播客对话设计、原生支持中文与粤语、输出带时间戳分段 JSON，直接缓存进 `music_podcast_transcripts`；
   - **权限与触发**：按需触发（用户点击「生成文字稿」或 Psyber 调 `music_listen(mode='transcript')` 时后台异步跑），不自动对所有播客全量转写；内置**单飞去重锁**（同 `program_id` 不重复转写）、**异步状态机**（`pending / running / ready / failed`）与**时长/体积护栏（≤ 3 小时 / 200 MB）**，避免 HTTP 超时。
3. **三级（旧版 macOS < 26 或非 Mac Linux 服务端降级）**：
   - **注意**：macOS 15 及更早版本仅有旧版 `SFSpeechRecognizer`，其底层面向短听写（存在 1 分钟单次上限，长音频切段拼接不稳定且识别率一般），因此**不在旧版 macOS 强行用 `SFSpeechRecognizer` 硬拼 1 小时播客**；
   - 当宿主机非 macOS 26+ 时，可按需配置可选外部 STT API，或优雅降级为「读节目简介 + 人工/AI 指定时间段调用 `music_listen(mode='audio', start_sec, duration_sec)` 切片听原声」。

### 4.3 长音频客户端能力增强（`MusicController` + 原生 `psyber/music` 通道）

- **倍速播放**：原生 `AVPlayer`（iOS / macOS `psyber/music` MethodChannel）新增 `setPlaybackRate(double rate)`，支持 `0.8x / 1.0x / 1.25x / 1.5x / 1.75x / 2.0x`；切换回普通歌曲时自动复位 `1.0x`。
- **±15s 快进退**：播客模式下播放控制条扩展「-15s / +15s」，并同步注册到系统锁屏 `MPRemoteCommandCenter`（`skipBackwardCommand` / `skipForwardCommand`）。
- **断点续播**：点击播客分集播放时，自动读取 `music_podcast_progress(actor='user')` 中未播完的 `positionSec` 并 `seek` 续播；剩余不足 15 秒自动标记 `completed = 1`。
- **付费/VIP 兜底**：当 `song_url_v1` 返回空链或试听片段时，前端明确提示「该期播客需要网易云 VIP 或单独购买，当前账号暂无播放权限」，不静默卡死。

---

## 5. 音乐与播客评论系统

### 5.1 服务端 REST API（`server/src/api/music_routes.ts`）

- `GET /api/v1/music/comments`
  - Query：`id`（支持带源前缀，服务端剥离为网易云数字 ID）、`resourceType=song|program`（默认 `song`）、`sort=hot|recommend|latest`（对应 `comment_new` 的 `sortType: 2 | 1 | 3`）、`pageNo`、`pageSize`（默认 20，上限 50）、`cursor`（`latest` 排序翻页游标）。
  - 返回：`{ totalCount, hasMore, cursor, comments: MusicComment[] }`，每条含 `commentId`, `userName`, `userAvatar`, `content`, `likedCount`, `liked`, `timeStr`, `ipLocation`, `replyCount`, `beReplied`。
- `GET /api/v1/music/comments/floor`
  - Query：`parentCommentId`、`id`、`resourceType=song|program`、`limit`、`time`。
  - 底层调用 `comment_floor`，用于展开某条评论下的楼层回复。
- `POST /api/v1/music/comments/like`（可选，需用户网易云登录）
  - Body：`{ id, resourceType, commentId, like: boolean }`，底层调用 `comment_like`。

### 5.2 前端交互体验

- **入口**：底部常驻播控栏与沉浸播放页显示评论图标及数量角标（如 `999+`）；曲目列表右侧更多菜单亦支持「查看评论」。
- **视图**：支持切换「最热 / 推荐 / 最新」，滚动触底自动翻页，点击「查看 X 条回复」展开楼层回复。
- **「和 TA 聊聊这条评论」**：每条评论提供轻量操作按钮，点击后唤起悬浮对话气泡（或跳回对话页）并在输入框预置上下文引用（曲名/播客名 + 该条评论摘要），方便直接与 Psyber 讨论。

---

## 6. 前端播放器化重构

### 6.1 收拢割裂入口，移除悬浮胶囊与本地曲库 UI

- **`TurntablePage` 升级为完整一体化播放器**：把原 `MusicDrawerSheet` 里的搜索、歌单、日推/漫游、网易云登录与音质设置全部直接融入唱片机一级页面。
- **彻底移除 `MusicMiniCapsule` 与 `MusicDrawerSheet`**：
  - 根级浮层宿主 `PsyberRootOverlayHost` 不再挂载 `MusicMiniCapsule`，跨应用与锁屏播控统一交由 **macOS / iOS 系统原生「正在播放」控制中心/锁屏/灵动岛/媒体键**；
  - 原生 `psyber/music` 通道在 macOS 与 iOS 补齐 `coverUrl` 异步拉取与缓存写入 `MPMediaItemPropertyArtwork`，确保系统播控组件完整展示封面、歌名、歌手与进度；
  - 左侧空间栏 / 移动左抽屉的「唱片机」导航项在播放中展示轻量在播微点；`⇧⌘M` 快捷键改为直接切换至唱片机空间。
- **移除本地曲库 UI**：`TurntablePage`、搜索筛选栏与播控队列中完全移除「本地曲库 / local」标签与入口。

### 6.2 唱片机信息架构

**桌面端（`>= 920px`）**：左侧子导航 + 右侧主内容区 + 底部全宽常驻播控栏。
**移动端（`< 920px`）**：顶部横向分段 Tab + 主内容区 + 底部迷你播控条（点击展开沉浸播放页）。

主内容区包含 5 个清晰分区（并保留既有双人音乐架子入口）：
1. **我的（网易云）**：
   - 未登录时提供一体化扫码登录卡片（替代原先藏在抽屉第 4 个 Tab 的登录页）；
   - 登录后展示「我喜欢的音乐」大卡、自建歌单、收藏歌单（支持 `playlist_track_all` 全量加载与分页）、最近播放、音质偏好设置，以及既有「双人唱片架 / 共同乐评」快捷浏览入口（确保未在播的历史音乐收藏与乐评随时可查）。
2. **TA 的（Psyber）**：
   - 顶部实时卡片展示 Psyber 的 `resident_playback`（「TA 正在听」或「TA 最近听过」）；
   - 下方展示 TA 的红心列表、TA 的自建歌单（含每首歌的选歌备注）、TA 订阅的播客频道、以及 TA 的收听历史与笔记；
   - 每首歌支持直接点播、加入队列、以及**「一键红心到我的网易云」**。
3. **发现与漫游**：
   - 每日推荐、私人 FM（含不喜欢 `fm/trash`）、心动模式（`intelligence`）、**场景漫游**（`personal_fm_mode`：专注/助眠/雨天/咖啡馆等）。
4. **播客**：
   - 我的订阅（`dj_sublist` + 一键订阅/退订 `dj_sub`）、最近收听（带进度条与「继续收听」）、推荐播客；点进播客展示简介与分集列表（支持正/倒序）。
5. **搜索**：
   - 顶部统一搜索栏，结果按 **单曲 / 歌单 / 专辑 / 播客 / 声音** 分 Tab 展示。

### 6.3 沉浸播放详情页与持久化「递歌」卡片

- **沉浸播放详情页**（点击底部播控栏封面展开）：
  - **左侧**：黑胶/封面主视觉、完整播控、音质切换、白噪音（`rain` / `breeze` / `coffee`）独立开关、队列抽屉；播客模式下切换为倍速 + ±15s 快进退。
  - **右侧三合一 Tab**：
    - `歌词 / 文稿`：歌曲显示逐行滚动歌词 + 翻译歌词开关（`tlyric`）；播客显示节目简介与（已生成时的）带时间戳文字稿（点击段落可跳播）。
    - `评论`：网易云热评/最新评论与楼层回复。
    - `双人记事`：读写既有 Hub `kind='music'` 乐评与歌词摘录。
- **持久化「TA 递来一首歌」轻卡片**（响应 `music_handovers` 与 SSE `music.handover`）：
  - 客户端在线收到 SSE 或离线重连拉取 `GET /api/v1/music/handovers?status=pending` 后，在唱片机顶部常驻呈现待收递歌卡，同时点亮侧边栏唱片机未看角标（并入 `musicUnseen`）；若用户正处于对话/书架等非唱片机页，在顶部短暂轻弹一条可点击/滑走的暖纸提示条（不常驻挡屏）；
  - 提供「立即播放」「下一首播放」「收起」三个轻量动作，点击后调用 `POST /api/v1/music/handovers/:id/action` 更新为 `accepted` 或 `dismissed`，绝不重复骚扰也不会因锁屏丢失。

---

## 7. 服务端与客户端改动清单

### 7.1 服务端（`server/`）

- `server/src/core/db.ts`：新增 §2.2 的 8 张本地表及索引迁移。
- `server/src/extensions/music/netease_provider.ts`：
  - `getPlaylistTracks` 改用 `playlist_track_all` 支持 `limit` / `offset` 全量分页；
  - `parseTrack`（`lyric_new`）增加返回翻译歌词 `tlyricText`；
  - 新增 `getCommentsV2`（`comment_new`）、`getCommentFloor`（`comment_floor`）、`likeComment`（`comment_like`）；
  - 新增播客系列方法：`getSubscribedPodcasts`、`getRecommendPodcasts`、`getRecentPodcasts`、`searchPodcasts`、`getPodcastDetail`、`getPodcastPrograms`、`parsePodcastProgram`（经 `mainTrackId` 调 `song_url_v1`，统一输出 `netease_dj:` 前缀 ID）；
  - 新增 `getRecentSongs`（`record_recent_song`）、`getPersonalFmByMode`（`personal_fm_mode`）。
- `server/src/extensions/music/resident_store.ts`（新增）：封装 Psyber 本地红心、歌单、曲目、播客订阅、收听历史、双人播客断点续播、文字稿缓存与 `music_handovers` 的 SQLite CRUD。
- `server/src/extensions/music/podcast_transcriber.ts` & `apple_speech_helper.swift`（新增）：可插拔播客转写器，macOS 26+ 默认调用 `SpeechAnalyzer` / `SpeechTranscriber` 离线生成带时间戳文字稿并缓存。
- `server/src/extensions/music/service.ts` & `listen.ts`：
  - 拆分 `user_playback` 与 `resident_playback`；
  - `music_play` 增加 `delivery: "hand_over" | "direct"` 与 `note` 参数，`hand_over` 写库并推 SSE；
  - 新增 `music_resident_library` 工具；升级 `music_playlist`（增加 `owner`）、`music_search`（支持播客/声音）、`music_comments`（支持播客节目）；
  - `music_listen` 适配播客双层收听（`mode: "transcript" | "audio"`）并同步写 `resident_music_history`、`resident_playback` 与 `music_podcast_progress(actor='resident')`。
- `server/src/api/music_routes.ts`：
  - 新增 `/comments`、`/comments/floor`、`/comments/like`；
  - 新增 `/recent`、`/fm/mode`；
  - 新增 `/handovers`（`GET` 待收列表）与 `/handovers/:id/action`（`POST` 接收/忽略）；
  - 新增 `/podcasts/subscribed`、`/podcasts/recommend`、`/podcasts/recent`、`/podcasts/:rid`、`/podcasts/:rid/programs`、`/podcasts/progress`、`/podcasts/:programId/transcript`；
  - 新增 `/resident/state`、`/resident/likes`、`/resident/playlists`、`/resident/playlists/:id/tracks`、`/resident/podcasts`、`/resident/history`。

### 7.2 客户端（`app/`）

- `app/macos/Runner/` & `app/ios/Runner/`：
  - Phase 1：原生 `psyber/music` 通道在 `playTrack` / `updateMetadata` 接收 `coverUrl`，异步拉取并缓存写入 `MPMediaItemPropertyArtwork`，让系统控制中心/锁屏/菜单栏完整显示专辑封面；
  - Phase 3：新增 `setPlaybackRate`、`seekBy`（±15s）及锁屏 `MPRemoteCommandCenter` 快进退支持。
- `app/lib/features/shell/root_overlay_host.dart` & `room_shell.dart`：
  - 移除 `MusicMiniCapsule` 挂载与相关高度避让逻辑；`⇧⌘M` 改为直接跳转唱片机空间；侧边栏/左抽屉「唱片机」项增加播放中呼吸微点。
- `app/lib/core/music/music_controller.dart`：
  - 传递 `coverUrl` 至原生桥接；扩展 `tlyric` 翻译歌词解析与显示开关；
  - Phase 2/3：监听新增 SSE 事件 `music.resident_updated` 与 `music.handover`，支持播客条目（`resourceType: 'program'`）、倍速状态、±15s 跳转与 15s 节流上报断点进度。
- `app/lib/features/music/`：
  - 新建模块化组件：`turntable_player_page.dart`（一体化播放器主壳）、`music_my_library_tab.dart`（我的网易云 + 双人唱片架入口）、`music_resident_tab.dart`（TA 的本地音乐与播客空间）、`music_discover_tab.dart`（日推/FM/场景漫游）、`music_podcast_tab.dart`（播客专区）、`music_search_tab.dart`（多类型搜索）、`music_comments_sheet.dart`（评论与楼层回复）、`music_now_playing_page.dart`（沉浸播放详情页）；
  - 删除 `music_mini_capsule.dart` 与 `music_drawer_sheet.dart`（清理所有引用）。
- `app/lib/features/hub/living_space_pages.dart`：`TurntablePage` 直接挂载新的 `TurntablePlayerPage`。

---

## 8. 分期实施路线与验收基线

| 阶段 | 核心交付 | 验收效果 |
| :--- | :--- | :--- |
| **Phase 1 · 播放器化 + 评论 + 网易云补齐 + 原生控播** | · 修复 `playlist_track_all` 全量分页，接入 `record_recent_song` 与 `tlyric` 翻译歌词<br>· 上线 `comments` / `comments/floor` / `comments/like` 接口与前端评论面板（含「和 TA 聊聊这条评论」）<br>· 重构 `TurntablePage` 为完整一体化播放器（含沉浸播放详情页 + 队列 + 双人唱片架入口），彻底移除本地曲库 UI、`MusicMiniCapsule` 与 `MusicDrawerSheet`<br>· macOS / iOS 原生播控补齐 `MPMediaItemPropertyArtwork` 封面显示，侧边栏「唱片机」加在播微点 | 唱片机无需开弹窗即可搜歌/刷歌单/看日推/扫码登录；歌单全量不截断；歌曲可看热评、最新评论、楼层回复与翻译歌词；系统控制中心/锁屏直接带封面控播，应用内零胶囊遮挡 |
| **Phase 2 · 双人数据解耦与持久化递歌** | · 落地 SQLite Psyber 本地音乐/播客订阅表、双人断点表与 `music_handovers` 持久化表，暴露 `/resident/*` 与 `/handovers/*` 接口<br>· `music_play` 落地 `delivery: "hand_over" \| "direct"` 参数，客户端上线离线重连拉取与「递歌」轻卡片<br>· 新增 `music_resident_library`，收口 `music_playlist` 读写边界<br>· 上线唱片机「TA 的」分区（实时在听、红心、歌单、播客订阅、历史与一键收藏到自己网易云） | 真正实现「各听各的，彼此可见」；锁屏也不会错过 TA 递来的歌；Psyber 听歌不再误切用户扬声器 |
| **Phase 3 · 网易云播客 + Apple 原生离线转写** | · 封装播客订阅/推荐/搜索/分集接口（ID 统一带 `netease_dj:` 前缀），经 `mainTrackId` 复用 `song_url_v1` 解析音频流<br>· 落地双人断点续播、原生 `AVPlayer` 倍速与 ±15s 快进退、播客节目评论（`type=4`）<br>· 落地 `apple_speech_helper.swift`（macOS 26+ `SpeechAnalyzer`）离线文字稿缓存 + `music_listen` 双层收听（先读稿再按需切原声） | 可在唱片机完整浏览并播放网易云播客，支持倍速与双人各自续播；Psyber 能低开销刷完一小时播客主线并挑段落细听原声 |
| **Phase 4 · 进阶体验打磨（已落地）** | · 显式「一起听」与共享接力队列（`listenTogether`、`delivery="queue_next"`、`POST /api/v1/music/relay/next`、`queueOnly` 瞬态广播标志）<br>· 单人听歌移除 `<turn_event>` 固化，仅保留极薄一行 `<music>`；一起听时递出完整耳机上下文（元信息 + 进度 + 点歌人/附言 + 3 句双语歌词窗 + 接力待播队列）<br>· 修复点歌推荐语 `reason` 换歌粘滞 bug；一起听下仅用户端操作留轻量 `<turn_event>` 锚点（Pulse 查询在 SQL 层排除，避免饿死）<br>· 彻底移除双人唱片架自动入架逻辑及 `hub.music.*` 配置，仅保留手动收藏、双人主题歌单与写过乐评/摘录的唱片，并支持分区筛选与单曲快捷排到下一首 | 沉浸式双人共听体验，同时保持记忆与唱片架干净无噪音 |

### 验证基线
- 服务端每阶段须补齐离线单测（双人数据隔离、`resident_*` 与 `resident_podcast_subs` CRUD、`music_podcast_progress` 按 `actor` 隔离、`music_handovers` 持久化与重连拉取、`music_play` `hand_over` vs `queue_next` vs `direct` 事件分发、播客 `netease_dj:` 前缀与 `mainTrackId` 解析、`programId` 评论路由、分页边界、推荐语防粘滞与一起听耳机上下文），通过 `cd server && bun run typecheck && bun test`；
- 客户端每阶段须补齐播放器状态、一起听开关与共享接力队列、递歌卡片（含离线拉取）、评论分页与播客倍速/续播回归用例，通过 `cd app && flutter analyze --no-pub && flutter test --no-pub`。
