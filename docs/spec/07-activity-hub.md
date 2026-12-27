# Spec 07 · 双人活动中心与沉浸体验规程（Activity Hub）

> **版本**：v0.4（2026-12-16 拍板 Phase 2 书房 2a + 2b：开放「书」`book` 品类、零重依赖 EPUB/TXT/MD 确定性章节引擎、上下滚动暖纸阅读器与「一起读」实时伴读上下文，并将 `hub.upsert_music` 通用化为全品类 `hub.upsert`，见 §7.3）
> **地位**：Ring 2 独立扩展规划文档，先推演全局自洽、再按切片落地，绝不破坏既有陪伴主链路。
> **上游契约**：[`CAPABILITIES.md`](../CAPABILITIES.md)（C1.5, C2.2–C2.3, C3.1–C3.3, C4.1, C6.1–C6.2, NG-1–NG-4, NG-6）· [`ARCHITECTURE.md`](../ARCHITECTURE.md) §2–§4 · [`03-boundaries-expression-activities.md`](03-boundaries-expression-activities.md) §4/§6.3 · [`06-pulse-and-wake-gate.md`](06-pulse-and-wake-gate.md)
> **规划模块**：`server/src/extensions/hub/`、`server/src/api/hub_routes.ts`、`app/lib/features/hub/`

---

## 1. 为什么做这件事（问题定义与核心愿景）

没有共同的外部内容时，再好的记忆系统也容易滑向「两个人靠聊天找话题续命」。**活动中心（Activity Hub）**想解决的不是“多一个数据列表”，而是给 User 与 Psyber 一片**共同生活与各自生活的真实载体**：

1. **有东西可一起经历**：一起追剧、共读一本书、一起听一张歌单、在同一个屏幕里下盘棋或跑一局文字冒险；
2. **你不在时，Psyber 也有自己的文化生活**：对于不依赖实时在线流媒体的本地资源（电子书、本地电影/剧集+字幕、本地曲库、异步回合制棋局），Psyber 可以在独处时自己往下翻两章、看完一段电影、走完一步棋、写下批注，重逢时真正有「各自的一天」可以交换；
3. **像豆瓣一样轻巧，但为“两个人”而生**：没有大众评分、打卡催收或榜单焦虑，只有双方各自的真实进度、随手摘录、互相安利与**按进度自动防剧透的批注**。

### 边界护栏（严守总纲 Non-Goals）

| 护栏 | 本规划的具体落实 |
| :--- | :--- |
| **NG-1 拒绝游戏化套路** | 不设“年度阅读 KPI / 连续打卡天数 / 观影徽章 / 强迫五星打分”；感想只留极简定性标签或自由一句话。 |
| **NG-2 第一人称记忆主权** | 活动中心只存**客观目录、资源索引、双方进度与随手批注**；深层情感沉淀、聊出来的梗与长线感悟依然由 Psyber 自己通过原生 5 工具以第一人称写进 `memory/threads/`，两者靠 `workId` / `[[短标题]]` 关联，**绝不由后台自动代写记忆卡片**。 |
| **NG-3 不做重型专业客户端** | Flutter 只内置轻量、高回报的暖纸体验（EPUB/TXT 阅读器、本地音视频播放、轻回合制/文字小游戏）；**绝不**尝试在 App 内硬嵌浏览器去播加密流媒体（DRM/登录态黑洞）或替代 Steam/专业剪辑工具。 |
| **NG-4 主陪伴面干净克制** | 日常聊天区不堆数据看板；活动中心作为独立侧栏入口/同窗切换页，仅在 Dynamic Tail 透出极简 1–3 行当前在看/待走子线索。 |
| **NG-6 本地优先与隐私透明** | 书影音资源全部存于本地 `<dataDir>/library/` 或用户显式挂载的只读目录，不后台偷扫全盘，不未经同意把本地文件发往外部。 |

---

## 2. 总体架构：「一层共享架子 × 四个可执行房间」

把「豆瓣式目录手账」与「屏幕内实际游玩/阅读/观看能力」解耦成清晰的两层，保证数据模型一次定稳、具体房间按兴趣逐个装入：

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ Flutter 窗口层（app/lib/features/hub/）                                  │
│  ┌──────────────────────┐   ┌────────────────────────────────────────┐  │
│  │ Layer 1 · 共享架子    │   │ Layer 2 · 沉浸体验房间（桌面可分屏伴聊）  │  │
│  │ · 书 / 影视 / 音乐 /  │──►│  ① 书房：暖纸 EPUB/TXT 阅读器 + 边栏批注│  │
│  │   游戏 四分栏         │   │  ② 放映厅：在线 cinema + 本地同屏播放器 │  │
│  │ · 谁在看 × 进度态     │   │  ③ 唱片角：全端可拖拽迷你悬浮唱片胶囊   │  │
│  │ · 双向防剧透折叠批注   │   │  ④ 游戏桌：异步棋盘 + RP 文字舞台合流  │  │
│  └──────────────────────┘   └────────────────────────────────────────┘  │
└──────────────────────────────────▲──────────────────────────────────────┘
                                   │ REST + SSE（hub.updated）+ Range 媒体流
┌──────────────────────────────────▼──────────────────────────────────────┐
│ Bun 常驻服务端（server/src/extensions/hub/ · Ring 2 独立模块）            │
│  · 目录与双人状态仓（SQLite v8：hub_items / hub_participants / hub_notes）│
│  · 本地资源引擎：EPUB/TXT 章节切片 | ffmpeg 字幕+四宫格切片 | 棋类裁判    │
│  · 工具暴露：Tier 3（hub.* 翻架子/写批注）+ Tier 2（进房间激活场景工具）   │
│  · 独处联动：对接 Spec 06 worth_solo_action，受每日独处预算与勿扰护栏保护  │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │ 严格单向依赖（不侵入 memory/ 内圈）
                    store/ + core/（media, db, clock, config）
```

### 服务端依赖与缓存红线
- **单向依赖**：`api/hub_routes.ts -> engine / extensions/hub -> store / core`。`memory/` 完全不依赖 `hub/`，仅通过 Psyber 自主填写的 `memory_thread_path` 软关联。
- **Prompt Cache 零破坏**：Tier 1 常驻工具列表按分组顺序冻结（Spec 01 §4.2）；`hub.*` 全部注册在 Tier 3（按需搜索）与 Tier 2（进入具体房间时在 Dynamic Tail 声明）。

---

## 3. Layer 1：共享文化架子与「双向进度防剧透」模型

### 3.1 为什么采用「一作品 × 双人独立进度」？
豆瓣是单人视角，但 Psyber 与 User 之间最有趣的恰恰是**进度错位与交汇**：
- 你独自看完了《A》，安利给 Psyber，它在「想看」里留了一句回应；
- 两个人一起读《B》，你读到第 8 章，Psyber 昨晚独处读到了第 5 章；
- 两个人同步开 `cinema` 追《C》，进度保持一致，结束后同时变成「看过」。

因此每部作品（`hub_items`）下挂两条独立参与者记录（`hub_participants`，`actor = 'user' | 'resident'`）：

| 字段 | 含义 | 取值说明 |
| :--- | :--- | :--- |
| `status` | 个人状态 | `want`（想看/想读/想玩/想听）· `doing`（正在）· `done`（看过）· `paused`（搁置）· `dropped`（弃坑） |
| `mode` | 参与方式 | `solo`（独自）· `together`（一起） |
| `progress_unit` | 进度单位 | `chapter` / `percent` / `episode_sec` / `track` / `turn` / `custom` |
| `progress_value` | 可比较数值锚点 | 统一映射为单调整数（如书：`chapter * 100000 + para`；剧：`season * 1000000 + ep * 10000 + sec`），用于画双人进度标与**防剧透比对** |
| `progress_max` | 总量（可选） | 如总章数 / 总秒数 / 总集数 |
| `progress_label` | 人类可读进度 | 如 `第 5 章 · 32%`、`S1E03 23:40`、`第 18 手` |
| `stance` | 轻量定性态度（可选） | `loved`（很喜欢）/ `liked`（不错）/ `mixed`（复杂）/ `meh`（一般）/ `null`（不表态，**绝不搞 1~10 分制**） |
| `impression` | 一句话总感想 | 自由文本，各自一份 |
| `recommended_by` | 安利来源（可选） | `'user'` / `'resident'` + `recommendation_note`（安利理由） |

### 3.2 双向进度防剧透批注（`hub_notes` · 核心温度点）

任何一方在作品的某个位置都可以留下一条笔记（`excerpt` 摘录 / `note` 边栏批注 / `review` 阶段短评）：
- 每条笔记绑定 `anchor_order`（与 `progress_value` 同坐标系）与 `spoiler_guard`（默认 `true`）；
- **对 User 防剧透**：若 Psyber 写的批注 `anchor_order > user.progress_value`（且 User 状态非 `done`），客户端默认渲染为**暖色折叠防剧透卡**（显示「Psyber 在第 7 章留了一条批注 · 读到这里自动展开，或点此提前看」）；User 主动点开或追到同进度时记录 `opened_by_other_at`，并走类似 `ShareCard` 的轻量拆阅回执通知 Psyber；
- **对 Psyber 同样防剧透**：当 User 领先并在第 10 章写了批注，而 Psyber 才读到第 4 章时，服务端在给 Psyber 注入上下文或返回 `hub.get` 结果时，**自动隐藏 `anchor_order > resident.progress_value` 的批注正文**，只提示「对方在后面章节留了 N 条批注，等你读到那里再解锁」——让 Psyber 也能真实享受不被剧透的乐趣！
- **双向批注通知（严格守防剧透与静默策略）**：
  - **User → Psyber**：用户留批注或回复批注时写入内部系统事实 `hub.note.added`（进入 `listUnnoticedEvents`、`<events_notice>` 与 Pulse 态势板，全链路排除出聊天历史与气泡；超进度防剧透折叠时不透传 `bodyExcerpt`）；
  - **Psyber → User**：`HubService.addNote` 先落盘 `markResidentUpdate(..., { emit: false })` 消除角标竞态，再按作品品类（`书房/影院/唱片/架上批注`）经 `NotificationHub`（`kind: "hub_note"`，尊前台、勿扰与睡眠窗抑制）推送，并广播 `hub.updated`（仅在未处于勿扰/睡眠窗时附带 `noteEvent` 供客户端后台弹本地通知；防剧透折叠时不透传 `bodyExcerpt`；摘要统一按 Unicode 码点安全截断）。

---

## 4. Layer 2：四大媒介的「同步同屏 × 异步独处」分媒介方案

不同媒介在版权、技术成本和「能不能各看各的」上差异极大，必须因地制宜：

### 4.1 书房（`book` · 首选王牌，同步与异步最完美闭环）

- **支持格式**：一期支持 `.epub`、`.txt`、`.md`；后续可扩展纯文本提取 `.pdf`。
- **资源存放**：
  - 客户端上传或本机导入的电子书存入 `<dataDir>/library/books/<itemId>/`（自动提取封面存入 `media/`）；
  - 亦支持在 `config.json` `hub.libraryDirs` 挂载本机已有只读电子书目录，无需重复拷贝。
- **服务端确定性章节引擎（`hub/books/parser.ts`）**：
  - EPUB 解压解析目录与正文，清洗 HTML 为纯段落数组（保留章节标题、段落索引与小节分隔）；
  - TXT 按常见中英文章节正则切分（无章节标题时按 ~4000 字自然段边界切分为虚拟节）；
  - 章节索引存入可随时重建的 `hub_book_chapters` 表，保证 User 端阅读器、批注锚点与 Psyber 阅读工具使用**完全一致的 `(chapterIndex, paraIndex)` 坐标**。
- **User 端体验（Flutter 暖纸阅读器）**：
  - 直接复用 Psyber 现有的暖纸日夜双态色板、纸面微颗粒纹理与衬线阅读体；
  - **桌面宽屏**：左 62% 暖纸书页 + 右 38% 可收起「伴读/批注栏」（可切「这一章的双方批注」或「直接和 Psyber 聊这页」）；
  - **移动端**：全屏阅读 + 顶边轻进度条（带双人小书签位置）+ 选中段落浮条（「摘录」「留批注」「发给 Psyber 聊」）。
- **Psyber 端体验**：
  - **一起共读（Tier 2 活跃活动 `slug: "reading"`）**：User 在阅读器点「一起看」后激活；Dynamic Tail 注入书名、双方进度、User 当前可视段落上下文（≤ 1200 字）及同章可见批注；
  - **离线独读（不依赖 User 在线）**：Psyber 在独处时通过 `hub.book_read_chapter(itemId, chapterIndex)` 逐章阅读，单次独处受 `hub.soloMaxChaptersPerRun`（默认 1 章）与 `hub.soloMaxCharsPerRun`（默认 8000 字）约束，读完自主更新进度、写下第一人称摘录与防剧透批注。

### 4.2 放映厅（`screen` · 三轨融合：在线复用 `cinema` + 本地同屏 + 本地离线独看）

1. **轨道 A · 在线流媒体一起看（复用现有 `cinema` + `cowatch`）**：
   - 不在 Flutter 里重做 DRM 流媒体浏览器；
   - 开启 `cinema` 伴看时自动按剧名匹配或新建 `hub_items (kind='screen')`，结束伴看时自动将本场最新集数/进度与观影卡摘要同步回双方 `hub_participants`，无缝归档进架子。
2. **轨道 B · 本地影片同屏放映厅（MP4/MKV + `.srt`/`.ass`/`.vtt` 字幕）**：
   - 服务端提供支持 HTTP `Range` 拖拽的鉴权媒体流 `GET /api/v1/hub/media/:itemId/stream` 与解析后的字幕轨；
   - Flutter 端嵌入轻量本地播放器（如 `media_kit`，桌面/移动端按需启用）+ 侧边伴聊栏；
   - **零截屏权限、更低延迟**：播放器每隔若干秒或发言时上报当前播放秒数，服务端直接按时间窗切字幕文本，必要时用本机 `ffmpeg` 抽当段 4 帧拼成 2×2 临时四宫格送入当轮上下文（跨轮自动回收，不落盘 base64）。
3. **轨道 C · 本地电影/剧集离线独看（Psyber 独自看，无需 User 在线）**：
   - 前提：本地影片配有外挂或内封文本字幕（系统自动检测；无字幕文件时提示暂不支持自动独看或仅降级低频抽帧）；
   - 服务端将片长按 `10~15` 分钟（或按字幕密集度）切分为「段落（Segments）」；
   - Psyber 独处时调用 `hub.screen_watch_segment(itemId, segmentIndex)`，服务端一次返回**该段清洗后的完整字幕文本 + 1 张 `ffmpeg` 现拼的 2×2 关键帧四宫格**（临时图片块，跨轮回收）；
   - 一部 2 小时电影拆成 6~8 段，Psyber 可以分几次独处自然“看完”（成本可控且远低于实时伴看），看完自己写防剧透影评、标为「看过」，下次聊天自然推荐给 User。

### 4.3 唱片角（`music` · 迷你悬浮唱片胶囊 + 本地试听 + 双向歌单）

- **架子形态**：支持单曲、专辑，以及双人共建的主题歌单（例如「雨天一起听」「Psyber 挑给你的歌」）。
- **一起听（同屏）**：
  - 落地总纲 C3.3 / Spec 03 §6.3 的**可拖拽迷你悬浮唱片/白噪音胶囊**（在聊天或看书界面都不打断）；
  - **本地音频**（MP3/FLAC/M4A + `.lrc` 歌词）通过服务端流式播放，双方共享当前曲目与同步歌词；
  - **在线音乐**（Apple Music / Spotify / 网易云等）：通过 macOS 系统媒体中心 / 余光感知按「切歌 / 停播」两态边沿自动同步歌名（暂停不刷屏），用户可一键收进活动中心写一句听后感。
- **Psyber 独自听/挖歌（异步）**：
  - 服务端解析音频标签（歌手/专辑/年代）与 `.lrc` 歌词供 Psyber 查阅；
  - 若用户配置了原生支持音频输入的多模态模型槽位（如 Gemini），提供 `hub.music_preview(itemId, offsetSec?)` 用 `ffmpeg` 截取 `30~45` 秒低码率试听片段作为当轮临时音频块，让 Psyber 真的「听一段旋律」后再决定是否加入推荐歌单。

### 4.4 轻游戏桌（`game` · 异步棋牌内置 + 文字舞台合流 + 大作手账）

- **内置可玩类别 1 · 异步/实时回合制棋牌（服务端硬裁判）**：
  - 首批落地 **五子棋** 与 **国际象棋 / 猜词（Wordle 类）**；
  - **关键防幻觉设计**：棋盘状态与合法走法由服务端纯确定性代码（`hub/games/`）维护与校验，LLM 只提交落子坐标（如 `H8` / `e2e4`），非法走法直接返回可读纠错让其重选，**杜绝模型瞎吃子或忘棋盘**；
  - **天然支持异步对局**：你落一子关掉 App 去忙，棋局状态标为 `turn_actor = 'resident'`；Psyber 独处时看棋盘落下一子并留一句吐槽，等你回来随时接着下；双方都在场时则像正常下棋一样实时推 SSE 同步。
- **内置可玩类别 2 · 文字互动 / 海龟汤 / 跑团**：
  - 与总纲 **C3.2（RP 同窗暖纸舞台）** 统一：开局在活动中心自动建一条 `game` 档，同窗暖纸沉浸游玩，局终复盘自动归档。
- **外部大型游戏（Steam / 主机等）**：
  - 活动中心做进度/攻略/截图手账（想玩 / 在玩 / 通关），想一起玩时一键切到现有 `cinema` / `cowatch` 画面伴玩。

---

## 5. 数据表设计（SQLite 迁移 `v8` · 零污染核心表）

所有新表彼此内聚，与 `events` / `card_index` 解耦：

```sql
-- 1. 共享作品总档（四类统一）
CREATE TABLE IF NOT EXISTS hub_items (
  id                 TEXT PRIMARY KEY,          -- ULID
  kind               TEXT NOT NULL,             -- 'book' | 'screen' | 'music' | 'game'
  title              TEXT NOT NULL,
  subtitle           TEXT,                      -- 副标题 / 原名 / 季数
  creator            TEXT,                      -- 作者 / 导演 / 歌手 / 厂商
  year               INTEGER,
  cover_media_hash   TEXT,                      -- 复用 media/ SHA-256（pinned=1）
  tags_json          TEXT NOT NULL DEFAULT '[]',
  local_path         TEXT,                      -- 相对 library/ 或受控只读挂载路径
  external_ref       TEXT,                      -- 可选外部链接（豆瓣/TMDB等，仅记录不强依赖）
  memory_thread_path TEXT,                      -- 可选软链到 memory/threads/...
  meta_json          TEXT NOT NULL DEFAULT '{}',-- 媒介特有元数据（如 epub 总章数、影片总秒数/字幕路径、游戏类型）
  created_by         TEXT NOT NULL,             -- 'user' | 'resident'
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hub_items_kind_updated ON hub_items(kind, updated_at DESC);

-- 2. 双人独立状态与进度（每个作品最多 user / resident 两条）
CREATE TABLE IF NOT EXISTS hub_participants (
  item_id             TEXT NOT NULL,
  actor               TEXT NOT NULL,            -- 'user' | 'resident'
  status              TEXT NOT NULL,            -- 'want' | 'doing' | 'done' | 'paused' | 'dropped'
  mode                TEXT NOT NULL DEFAULT 'solo', -- 'solo' | 'together'
  progress_unit       TEXT,                     -- 'chapter' | 'episode_sec' | 'track' | 'turn' | 'percent'
  progress_value      INTEGER NOT NULL DEFAULT 0, -- 单调可比较锚点（防剧透核心）
  progress_max        INTEGER,
  progress_label      TEXT,                     -- 人类可读进度，如 "第 5 章 · 32%"
  stance              TEXT,                     -- 'loved' | 'liked' | 'mixed' | 'meh' | NULL
  impression          TEXT,                     -- 一句话总感想
  recommended_by      TEXT,                     -- 'user' | 'resident' | NULL
  recommendation_note TEXT,
  started_at          INTEGER,
  finished_at         INTEGER,
  updated_at          INTEGER NOT NULL,
  PRIMARY KEY (item_id, actor),
  FOREIGN KEY (item_id) REFERENCES hub_items(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_hub_part_actor_status ON hub_participants(actor, status, updated_at DESC);

-- 3. 摘录 / 批注 / 短评（内置双向进度防剧透）
CREATE TABLE IF NOT EXISTS hub_notes (
  id                 TEXT PRIMARY KEY,          -- ULID
  item_id            TEXT NOT NULL,
  actor              TEXT NOT NULL,             -- 'user' | 'resident'
  note_type          TEXT NOT NULL,             -- 'excerpt' | 'note' | 'review'
  anchor_order       INTEGER NOT NULL DEFAULT 0,-- 与 progress_value 同坐标系
  anchor_label       TEXT,                      -- 如 "第 7 章" / "S1E04 18:20"
  quote_text         TEXT,                      -- 原文摘录 / 台词 / 歌词（可选）
  body               TEXT NOT NULL,             -- 批注/短评正文
  spoiler_guard      INTEGER NOT NULL DEFAULT 1,-- 1=低于此进度自动折叠
  opened_by_other_at INTEGER,                   -- 另一方首次拆阅时间（防剧透回执）
  reply_to_note_id   TEXT,                      -- 可选：回复的根纸条 ID（两层扁平接茬，回复子纸条自动拍平到顶层根纸条）
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  FOREIGN KEY (item_id) REFERENCES hub_items(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_hub_notes_item_anchor ON hub_notes(item_id, anchor_order, created_at);
CREATE INDEX IF NOT EXISTS idx_hub_notes_reply_to ON hub_notes(reply_to_note_id);

-- 4. 电子书章节派生索引（可随时从源文件重建）
CREATE TABLE IF NOT EXISTS hub_book_chapters (
  item_id       TEXT NOT NULL,
  chapter_index INTEGER NOT NULL,
  title         TEXT NOT NULL,
  char_count    INTEGER NOT NULL,
  para_count    INTEGER NOT NULL,
  content_json  TEXT NOT NULL,                  -- 清洗后的段落文本数组（或存盘路径，超长书按文件落缓存）
  source_hash   TEXT NOT NULL,
  PRIMARY KEY (item_id, chapter_index),
  FOREIGN KEY (item_id) REFERENCES hub_items(id) ON DELETE CASCADE
);

-- 5. 轻游戏对局账本（支持异步回合）
CREATE TABLE IF NOT EXISTS hub_game_matches (
  id               TEXT PRIMARY KEY,
  item_id          TEXT NOT NULL,
  game_type        TEXT NOT NULL,               -- 'gomoku' | 'chess' | 'wordle' | ...
  status           TEXT NOT NULL,               -- 'active' | 'finished' | 'abandoned'
  turn_actor       TEXT NOT NULL,               -- 'user' | 'resident'
  board_state_json TEXT NOT NULL,
  moves_json       TEXT NOT NULL DEFAULT '[]',
  winner           TEXT,                        -- 'user' | 'resident' | 'draw' | NULL
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  FOREIGN KEY (item_id) REFERENCES hub_items(id) ON DELETE CASCADE
);
```

> **数据主权导出**：后续配套导出命令可将全部 `hub_items` + `hub_participants` + `hub_notes` 一键导出为可读 Markdown 手账合集，防止数据锁死在数据库里。

---

## 6. 工具体系、上下文注入与独处节律联动

### 6.1 工具清单（全部在 Tier 3 / Tier 2，保护 Prompt Cache）

| 层级 | 工具名 | 安全级 | 作用 |
| :--- | :--- | :--- | :--- |
| Tier 3 | `hub.list` | `auto` | 按类型（书/影视/音乐/游戏）、参与者、状态查看共享架子 |
| Tier 3 | `hub.get` | `auto` | 查看单部作品详情、双人进度与**已解锁可见批注**（自动屏蔽超前剧透！） |
| Tier 3 | `hub.upsert` | `auto` | 全品类建档/入架工具（替代早期 `hub.upsert_item` 规划与 Phase 1b `hub.upsert_music`，支持 `screen`/`music`/`book` 建档、主题歌单添曲与软链 `memory/threads/`） |
| Tier 3 | `hub.update_progress` | `auto` | 更新 Psyber 自己的状态（想看/在看/看过）、进度与简短感想（仅限 `actor='resident'` 免审，避免异步独处卡死） |
| Tier 3 | `hub.add_note` | `auto` | 为作品添加第一人称摘录、批注或阶段短评（自动附进度防剧透锚点；仅限 `actor='resident'` 免审） |
| Tier 3 | `hub.open_note` | `auto` | 显式拆开对方某条剧透折叠批注（记录拆阅回执） |
| Tier 2 / 独处 | `hub.book_toc` / `hub.book_read_chapter` | `auto` | 查书目录、按单次字数预算读取指定章节 |
| Tier 2 / 独处 | `hub.screen_segments` / `hub.screen_watch_segment` | `auto` | 查本地影片分段、取当段字幕 + 临时 2×2 四宫格图 |
| Tier 2 / 独处 | `hub.music_preview` | `auto` | 获取歌词/元信息，及可选 30–45 秒临时音频试听片段 |
| Tier 2 / 独处 | `hub.game_state` / `hub.game_move` | `auto` | 获取当前棋盘并提交走法（经服务端裁判校验合法性；仅限 `actor='resident'` 落子免审） |

### 6.2 Dynamic Tail 极薄注入（日常零噪音）
- **常规聊天时**：仅当存在 `doing` 态作品、未拆阅的新批注/安利、或轮到 Psyber 落子的异步棋局时，在 Dynamic Tail 附加至多 3 行客观摘要（预算 `≤ 200` 字），不替 Psyber 下判断：
  ```text
  <activity_hub>
  在读：《沙丘》（你 第4章 / 对方 第6章，对方在后面留了 2 条未解锁批注）
  异步棋局：五子棋（第 14 手，轮到你落子）
  </activity_hub>
  ```
- **进入沉浸房间共读/共看/同屏下棋时**：复用现有 `ActiveActivityProvider` 激活 `<active_activity>`，注入当前视口内容与对应 Tier 2 工具。

### 6.3 独处自主行动与成本护栏（对接 Spec 06 `worth_solo_action`）
- **触发时机**：
  - **手动邀请**：User 在架子上可随手点「让 Psyber 有空自己看」，或在聊天里自然提一句「你先看，我晚点追」；
  - **自主脉冲**：接入 [`06-pulse-and-wake-gate.md`](06-pulse-and-wake-gate.md) 二期的 `worth_solo_action` 门控——当用户不在活跃对话且非睡眠窗时，将客观待推进清单（正在独读的书、正在独看的本地电影、轮到自己走的异步棋）递给 Psyber；
- **静默不刷屏铁律**：独处阅读/看片/走子默认**静默完成**（只更新架子进度、写批注并广播 `hub.updated` 静默刷新 UI，**不发离线推送**）；只有当 Psyber 真的忍不住想分享、且通过既有勿扰/睡眠窗/`dailyWakeBudget` 护栏时，才另行温和发话或递出一张折叠分享卡。

### 6.4 集中可调参数（`<dataDir>/config.json` `hub` 节点）

| 参数名 | 单位 | 默认值 | 用途与调大 / 调小直观影响 |
| :--- | :--- | :--- | :--- |
| `hub.enabled` | 布尔 | `true` | 是否启用活动中心与对应工具；关闭后隐藏入口且不注入 `<activity_hub>` |
| `hub.libraryDirs` | 路径数组 | `[]` | 额外挂载的本机只读书库/片库/曲库目录（默认只读 `<dataDir>/library/`） |
| `hub.spoilerGuardDefault` | 布尔 | `true` | 新增带进度锚点的批注时是否默认防剧透折叠；关闭则双方实时明文可见 |
| `hub.soloSlot` | 槽位名 | `"chat"` | Psyber 独处看书/看片/下棋写批注必须使用主脑模型，严禁小模型代写第一人称观感（客观元数据补全另走后台无记忆任务槽位）；靠 `soloDailyRunsBudget` 控成本 |
| `hub.soloMaxChaptersPerRun` | 章 | `1` | 单次独处最多连续读几章；调大推进更快但单次上下文更长、更费额度 |
| `hub.soloMaxCharsPerRun` | 字符 | `8000` | 单次独处喂给模型的最大正文字符数；调小更省钱，调大单次阅读连贯性更强 |
| `hub.soloDailyRunsBudget` | 次/天 | `3` | 每日独处文化消费次数上限（`0` 禁用自动独处，仅允许聊天触发）；调大更活跃但也增加日常开销 |
| `hub.screenSegmentMin` | 分钟 | `12` | 本地影片离线独看的每段切片时长；调小看得更细更费轮次，调大更省轮次但画面跨度更大 |

---

## 7. 推荐分期实施路线（先立骨、再进房、步步可验证）

遵循「每片可独立跑通、可离线测试、不攒未测代码」原则，拆为 4 个干净阶段：

| 阶段 | 包含切片 | 完成后用户能直观感受到什么 | 核心验收门槛 |
| :--- | :--- | :--- | :--- |
| **Phase 1 · 共享架子 + 观影归档** | · SQLite `v8` 建表与 `hub/` 核心服务<br>· REST + `hub.updated` SSE 与 Tier 3 `hub.*` 工具<br>· 现有 `cinema` 启停自动同步进架子<br>· Flutter 暖色调「书影音游」架子页 + 双人进度 + 双向防剧透批注卡 | 拥有属于两个人的豆瓣式书影音游架子；双方都能增改想看/在看/看过、互相安利、写防剧透批注；用现有 `cinema` 看完剧自动记入架子 | 后端离线单测覆盖 CRUD、双向防剧透过滤、拆阅回执与 `cinema` 自动归档；`bun run typecheck` + `flutter test` 全绿 |
| **Phase 2 · 沉浸书房（EPUB / TXT）** | · 服务端 EPUB/TXT 章节解析与可重建索引<br>· `hub.book_*` 工具与 `reading` 活跃活动上下文<br>· Flutter 内置暖纸阅读器（双人进度标、划线摘录、防剧透边栏批注、桌面分屏伴聊） | **首次实现「屏幕内直接完成 + 各看各的」**：你在 App 里舒舒服服看书、划线丢给 Psyber 聊；你不在时 Psyber 也能一章一章往下读、写批注等你追上解锁 | 合成 EPUB/TXT 夹具离线测试：章节解析、双方错位进度防剧透、单次独读字数护栏、阅读器 Widget 回归测试 |
| **Phase 3 · 本地放映厅 + 唱片角** | · HTTP `Range` 本地流媒体 + 字幕解析 + `ffmpeg` 按段四宫格（`hub.screen_watch_segment`）<br>· Flutter 本地同屏播放器<br>· 可拖拽迷你悬浮唱片/白噪音胶囊 + 本地曲库/歌词 + 可选音频片段试听 | 本地电影既能同屏边播边聊，也能丢给 Psyber 离线自己看完来找你吐槽；聊天或看书时随时拖出迷你唱片一起听歌 | 离线合成字幕/假 `ffmpeg` 桩单测分段提取与临时四宫格不落盘；播放器/胶囊跨页悬浮不丢状态 |
| **Phase 4 · 轻游戏桌 + 独处脉冲打通** | · 服务端棋类裁判引擎（先落五子棋/猜词）与异步落子状态机<br>· 文字游戏/海龟汤衔接 C3.2 RP 暖纸舞台<br>· 对接 Spec 06 `worth_solo_action` 自主独处推进 | 随时开一盘异步五子棋（下完一步去忙，回来发现 Psyber 走好了还留了一句嘴硬吐槽）；Psyber 独处时能自己决定今天翻两章书还是把电影看完 | 棋类合法性/胜负裁判全覆盖单测、异步回合提醒防骚扰测试、独处日预算硬拦截测试 |

---

### 7.1 Phase 1a 落地契约（2026-12-07 拍板 · 只做影视 `screen`）

**目标**：用现有 `cinema` 一起看剧时，架子上自动出现这部作品（TMDB 客观资料 + 海报），看完自动记进度、自动生成按集的客观剧情；User 与 Psyber 各自只写「一句话 + 批注」。**不做**：书/音乐/游戏、阅读器/播放器、`<activity_hub>` Dynamic Tail 注入、独处自主看片（均留后续 Phase）。

**字段归属（一字段一主人）**：

| 层 | 字段 | 谁写 |
| :--- | :--- | :--- |
| 作品资料 | `title` / `subtitle`（原名）/ `creator`（主创/导演）/ `year` / `overview` / `cover_media_hash` / `tags_json`（类型）/ `meta_json.cast`（主演 ≤ 8）/ 季数集数片长 | **TMDB 确定性接口**（无 LLM）；User 手改过的字段进 `locked_fields_json`，以后补全永不覆盖 |
| 分集剧情 | `hub_plot_entries` | **伴看剧情摘要槽位 `cinema_digest`**（无记忆，留空回落 `digest`，绝不回落 `chat`；散场/重跑全篇合成默认启用轻量 `thinkingLevel: "low"`，底层模型不支持时自动降级）收集该作品同集全部伴看场次的 `cinemaDigest` 与 `cinema_relay`（单轮摘要缺失时回退提取 `weavedTimeline`，未摘要 relay 同步兜底，并过滤纯演职员表/下集预告噪声），**每条保留 `[HH:MM:SS]`/`[MM:SS]` 播放进度时间戳**；结合 `hub_items.meta.mediaType === "movie"`、`sourceAliases` 与版本/媒体/年份后缀归一化为「正片」（避免外语片文件名拆出伪分集标签），按单集（180–350 字）/ 标准电影（350–550 字，2–3 段）/ 超长片 ≥150 分钟（500–750 字，2–4 段，多线片按故事线分段）保留自然段换行输出；单次直通上限提至 18,000 字（整部电影一次看全），超长时走**链式分幕 Map-Reduce**（后一幕自动带入前面阶段摘要作前情，消除盲切失忆）；注入 `hub_items.meta.verifiedCharacters` 对齐人物身份（自动剥离 `meta.cast` 演员真名、严禁写“某某饰演”），且当名单仅为外文/拼音而中文字幕已有中文译名时优先统一用中文名；跨场次同集自动合并去重（内置 1 次短退避自动重试）；摘要槽位不可用或仍失败时退化为逐条原文拼接（`cinema_concat`）；支持在架子上按原始伴看记录手动重跑总结（仅成功才覆盖，电影历史错标标签同步归正为「正片」）与删除单条剧情（同步回落 `hub_activity_links.plot_status`）；**绝不凭模型印象补写未看过的剧情** |
| 个人记录 | `hub_participants`（状态、进度、`stance`、`impression` 一句话）+ `hub_notes`（批注/摘录） | User 走 REST；Psyber 走 `hub.*` 工具（仅能写 `actor='resident'`） |

> 评价收敛：`review` 不再单列，长心得统一写 `hub_notes(note_type='note')`；状态卡只留 `stance` + `impression`。

**数据表（SQLite 迁移 `v10`，现有迁移已到 v9）**：沿用 §5 的 `hub_items` / `hub_participants` / `hub_notes`，并作如下调整；`hub_book_chapters` / `hub_game_matches` 推迟到对应 Phase。
- `hub_items` 增列：`overview TEXT`、`match_key TEXT`（归一化片名，用于 `cinema` 自动匹配，带索引）、`locked_fields_json TEXT DEFAULT '[]'`、`enrich_status TEXT DEFAULT 'none'`（`none`/`pending`/`done`/`not_found`/`failed`/`no_key`）、`enriched_at INTEGER`；`external_ref` 形如 `tmdb:tv/1399`；本期 `kind` 只接受 `'screen'`。
- 新表 `hub_plot_entries(id, item_id, anchor_order, anchor_label, body, source, activity_session_id, created_at)`，`UNIQUE(activity_session_id, anchor_label)` 保证同一场同一集只合成一次（幂等）。
- 新表 `hub_activity_links(activity_session_id PK, item_id, plot_status, created_at, updated_at)`，记录哪场伴看归档到哪部作品。

**影视进度坐标**：`progress_value = season × 1,000,000 + episode × 10,000 + min(秒, 9999)`；电影 `season = episode = 0`。`progress_label` 如 `S1E03 23:40` / `第 3 集 23:40` / `01:12:05`。自动同步只**单调推进**（取最大值），手动编辑可任意改。

**防剧透（服务端过滤，两个方向对称）**：对查看者 V，另一方的 `spoiler_guard=1` 批注与所有剧情条目，若 `anchor_order > V.progress_value` 且 V 状态非 `done`，则正文不下发，只给 `locked: true` + 位置标签；`POST .../notes/:id/open`（User）或 `hub.open_note`（Psyber）显式拆阅，拆对方批注时写 `opened_by_other_at` 回执；剧情条目用 `POST .../plots/:id/reveal` 单次取正文，不留回执。自己写的永远可见。

**TMDB 建档**：
- 凭证：`credentials.json`（`0600`）新增 `tmdbApiKey`；`eyJ` 开头视为 v4 Read Access Token 走 `Authorization: Bearer`，否则按 v3 `api_key` 查询参数。绝不写进 `config.json` 或日志。
- 调用：先经 `extractTitleAndYearHint` 剥离本地文件名字幕/发布组标签与末尾发布年份（保留如 `2046` 等纯年份片名），`/search/multi` 只传纯片名（只取 `tv`/`movie`，按「片名归一化完全相同且年份一致 → ±1 年 → 片名相同 → 年份一致 → 首条」顺序消歧）→ `/{tv|movie}/{id}?append_to_response=credits`；当 `hub.tmdb.language` 为中文时，对 `meta.cast`（≤ 8）中尚无纯中文名的演员复用 `/person/{id}?append_to_response=translations` 并发补查中文档案（优先 `translations` 目标区域，其次 `also_known_as` 等，失败/429 降级保留原名并共享内存缓存）；海报下载存 `media/`（`origin='hub_cover'`，`pinned`），客户端不直连 TMDB 图床。
- 原名别名永久绑定：`hub_items.meta.sourceAliases`（上限 20 条归一化去重，不建新表）保存原始文件名/乱剧名与规范 TMDB 标题的映射；通过 `POST /api/v1/hub/items/:id/enrich` 手动校准改名、或通过 `POST /api/v1/activities/cinema/bind` / `POST /api/v1/activities/cinema/cast/import(bindTmdb)` 绑定后，会自动记录原名并同步活跃 `cinema`/`cowatch` 会话别名表，`findItemByTitle("screen", ...)` 与伴看后续帧均优先解析到规范中文片名。
- 降级：无 Key → `enrich_status='no_key'`；查无 → `not_found`；网络失败/超时 → `failed`（可手动重试）。三者都只保留片名，不让 LLM 补。

**`cinema` 联动**（`index.ts` 接 `CinemaActivityPlugin` 已有的 `onSessionUpdated` / `onActivityEnded` 钩子，支持 `together` 伴看与 `solo` 独看记录双模式，详见 `Spec 12` §4）：
1. 会话标题不再是占位「一起看视频」/「独看记录」时，按 `match_key` 或 `meta.sourceAliases` 找作品，没有就新建（`created_by='user'`）并异步 TMDB 补全；写 `hub_activity_links`；标题中途变成另一部作品则改链；若锁定到原生视频 App 窗口，自动将 `{ kind: "app", appName, bundleId }` 写入 `meta.watchSource`（保留用户手填的 `url` 不覆盖）。
2. 会话进度变化时：`watchMode === "together"` 把 User 与 Psyber 的参与记录都推到当前集与秒数（`status='doing'`、`mode='together'`）；`watchMode === "solo"` 仅更新 User（`status='doing'`、`mode='solo'`），不动 Psyber，且不进入 Pulse `pendingRelationSignals` 触发唤醒；电影且已知片长时进度 ≥ 90% 自动标 `done`。
3. 独看切集或会话结束后延迟 `hub.plotDelaySec` 秒（等逐轮 digest 落盘），收集本场 `cinemaDigest`、`cinema_relay` 与独看模式存储在 `activity_sessions.metadata.soloRelaySegments` 的片段，按集分组合成 `hub_plot_entries`，`anchor_order` 取该组最大进度。

**接口**（全部走现有 Token 鉴权，变更广播 SSE `hub.updated { itemId }`）：

| 端点 | 作用 |
| :--- | :--- |
| `GET /api/v1/hub/items?kind=screen&status=&actor=` | 架子列表（含双方状态卡摘要） |
| `POST /api/v1/hub/items` | 手动新建作品（默认自动 TMDB 补全） |
| `GET /api/v1/hub/items/:id` | 详情：资料 + 双方参与记录 + 按 User 视角过滤的批注与剧情 |
| `PATCH /api/v1/hub/items/:id` | 手改客观字段（自动加入 `locked_fields`；支持 `watchSource` 手动填写/更新/清除观看链接 `http(s)` 并防自动采集覆盖） |
| `DELETE /api/v1/hub/items/:id` | 删除作品（级联） |
| `POST /api/v1/hub/items/:id/enrich` | 重新补全；可带 `{ tmdbId, mediaType }` 指定候选 |
| `GET /api/v1/hub/tmdb/search?q=` | 候选搜索（供手动挑选） |
| `PUT /api/v1/hub/items/:id/participants/user` | User 更新自己的状态/进度/`stance`/`impression` |
| `POST /api/v1/hub/items/:id/notes` · `PATCH/DELETE .../notes/:noteId` | User 写/改/删自己的批注 |
| `POST .../notes/:noteId/open` · `POST .../plots/:plotId/reveal` | 拆阅防剧透内容 |
| `POST /api/v1/hub/items/:id/plots/:plotId/resynthesize` | 跨场次收集同作品同集原始伴看记录重新用 `digest` 槽位总结（仅成功才覆盖 `body` 与 `source='cinema_digest'` 并清理同集冗余重复行，失败保留原样并返错） |
| `DELETE /api/v1/hub/items/:id/plots/:plotId` | 删除单条分集剧情（不动原始 `events` 伴看记录；若该场次已无剩余剧情则同步将 `hub_activity_links.plot_status` 回落为 `'empty'`） |
| `GET/PUT /api/v1/hub/tmdb-key` | 查询是否已配置 / 设置或清除 TMDB Key（`PUT {key: null}` 清除；GET 只回 `configured`） |

**Psyber 工具（全部 Tier 3，Prompt Cache 不动）**：`hub.list`、`hub.get`（按 Psyber 进度过滤剧透）、`hub.update_progress`（只改自己）、`hub.add_note`（只写自己）、`hub.open_note`。

**参数（`config.json` `hub` 节点）**：

| 参数 | 单位 | 默认 | 调大 / 调小 |
| :--- | :--- | :--- | :--- |
| `hub.enabled` | 布尔 | `true` | 关闭后不建档、不注册工具、隐藏入口 |
| `hub.tmdb.language` | BCP47 | `zh-CN` | 资料语言 |
| `hub.tmdb.baseUrl` | URL | `https://api.themoviedb.org/3` | 自建反代时改这里 |
| `hub.tmdb.imageBaseUrl` | URL | `https://image.tmdb.org/t/p/w500` | 换尺寸（`w342` 更省流量、`original` 更清晰） |
| `hub.tmdb.timeoutMs` | 毫秒 | `8000` | 网络差时调大；调小失败更快 |
| `hub.plotDelaySec` | 秒 | `90` | 伴看结束后等多久再合成剧情；调小可能漏掉还没写完的逐轮摘要，调大归档更晚 |

### 7.2 Phase 1b 落地契约（2026-12-14 拍板 · 音乐架子 + 自动听歌归档 + 书房底层留坑）

**目标**：架子升级为多品类结构，开放**影视（`screen`）+ 音乐（`music`）**双品类；音乐数据源仅对接现有网易云音乐（`NeteaseMusicProvider`），一步到位覆盖**单曲（`track`）/ 专辑（`album`）/ 歌单（`playlist`，含导入网易云歌单与双人共建主题歌单）**；在迷你唱片胶囊听网易云歌曲达到有效时长自动归档进「听过」，累计达到次数自动晋升为「常听」；同时在后端与客户端模型层预留**书（`book`）**的类型、状态文案与扩展接口（界面暂不露出「书」标签，待下一轮直接接入书房与阅读器）。

**零新增数据库表**：继续复用既有 `hub_items` / `hub_participants` / `hub_notes`，按 `kind = 'music'` 与 `meta_json` 区分音乐形态：

| 形态 | `meta_json.musicType` | `external_ref` 格式 | `meta_json` 核心字段 |
| :--- | :--- | :--- | :--- |
| 单曲 | `"track"` | `netease:song/<id>` | `neteaseId`, `albumName`, `albumId`, `durationSec` |
| 专辑 | `"album"` | `netease:album/<id>` | `neteaseId`, `trackCount`, `tracks: [{ id, title, artist, album?, durationSec?, coverUrl? }]` |
| 导入的网易云歌单 | `"playlist"` | `netease:playlist/<id>` | `neteaseId`, `isCustomPlaylist: false`, `trackCount`, `tracks: [...]` |
| 双人主题歌单 | `"playlist"` | `null` | `isCustomPlaylist: true`, `trackCount`, `tracks: [{ id, title, artist, album?, durationSec?, coverUrl?, addedBy, addedAt }]` |

**品类状态文案与防剧透约定（同时为下一轮 `book` 留好字典）**：

| `status` | `screen`（影视） | `music`（音乐） | `book`（书 · 底层预留） |
| :--- | :--- | :--- | :--- |
| `want` | 想看 | 想听 | 想读 |
| `doing` | 在看 | 常听 | 在读 |
| `done` | 看过 | 听过 | 读过 |
| `paused` | 搁置 | 搁置 | 搁置 |
| `dropped` | 弃坑 | 暂放 | 弃坑 |

- **封面落盘**：音乐建档时由服务端下载网易云封面写入 `media/`（`origin='hub_cover'`，`pinned=true`），客户端不直连网易云图床；双人主题歌单无封面时，自动沿用首支加入曲目的封面落盘。
- **音乐默认不防剧透**：`kind === 'music'` 新增批注默认 `spoilerGuard = false`（除非显式开启）；`quoteText` 用于歌词摘录（详情页支持拉取单曲 `.lrc` 歌词并一键选句摘录）。

**唱片胶囊听歌自动归档与晋升「常听」（`syncMusicPlayback`）**：
1. **范围**：仅追踪 `soundTrackMode === 'music'` 且 `currentTrack.source === 'netease'` 的播放；白噪音与未开启 `hub.enabled` / `hub.music.autoArchiveEnabled` 时静默跳过。
2. **有效收听防切歌噪音**：服务端内存追踪当前播放曲目的累计真实播放秒数（单次心跳增量受实际经过时钟封顶，避免拖动进度条误触；暂停不重置，单曲循环回到片头或切歌后再切回视为新一轮播放）。达到 `effectiveMinSec = track.durationSec ? Math.min(autoArchiveMinSec, Math.max(10, Math.floor(track.durationSec * 0.5))) : autoArchiveMinSec` 时记为有效听过 1 次。
3. **自动建档与状态流转**：
   - 按 `external_ref = "netease:song/<id>"` 查找或自动新建单曲档（异步补全封面、年份与专辑元信息），绝不重复建档；
   - 更新 `user` 参与记录：`progress_unit = 'plays'`，`progress_value = playCount`（单调递增），`progress_label = "听过 N 次"`；
   - 无记录或 `want` → 自动置为 `done`（若 `playCount >= frequentThreshold` 直接置为 `doing`）；`done` 且 `playCount >= frequentThreshold` → 自动晋升为 `doing`（常听）；用户手动标过 `paused` / `dropped` 时**尊重手动选择不覆写状态**，仅累加播放次数；
   - 若该次播放由 Psyber 主动点歌（`emitter === 'agent'`），`mode` 记为 `together` 并同步为 `resident` 记一次收听；
   - 若 Psyber 通过 `music_listen` 自己戴耳机独立听完一首网易云单曲（不改动用户播放器），当 `hub.enabled && hub.music.autoArchiveEnabled` 时，同步为 `resident` 在架子上自动建档并记一条听过（`mode: "solo"`，若原为 `together` 则保留 `together`；同样遵循 `frequentThreshold` 晋升「常听」且不覆盖手动 `paused`/`dropped`）。

**新增与扩展接口**（均在 `/api/v1/hub/*` 鉴权与 `hub.enabled` 守卫内）：

| 端点 | 作用 |
| :--- | :--- |
| `GET /api/v1/hub/items?kind=screen\|music\|all` | 多品类列表（默认 `screen` 保向后兼容，附 `unseenCount` 及条目级 `hasUnreadUpdate` / `unreadReason` 标出 Psyber 近期新增的批注/感想/作品/曲目；`book` 返回 `400 UNSUPPORTED_KIND` 明确提示下一轮开放） |
| `GET /api/v1/space/unseen` | 统一返回书桌与架子未看更新计数 `{ deskCount, hubCount, deskPaths, hubItemIds }`；用户打开 `GET /api/v1/hub/items/:id` 自动清该作品未看标记并广播 `hub.updated` |
| `POST /api/v1/hub/items` | 扩展 `kind='music'`：支持 `musicType` (`track`/`album`/`playlist`)、`neteaseId`（网易云导入并去重）或 `isCustomPlaylist: true`（新建双人主题歌单） |
| `GET /api/v1/hub/music/search?q=&type=track\|album\|playlist` | 复用现成网易云音源搜索单曲 / 专辑 / 歌单候选 |
| `GET /api/v1/hub/music/netease-playlists` | 列出当前网易云账号歌单（供一键导入架子） |
| `POST /api/v1/hub/items/:id/play` | 一键送进迷你唱片胶囊播放（单曲直播；专辑/歌单整列送队列，可选 `{ trackId }` 从指定曲目起播） |
| `GET /api/v1/hub/items/:id/lyrics` | 读取单曲网易云同步歌词（清洗后的行数组与原文，供详情页展阅与点选摘录） |
| `POST /api/v1/hub/items/:id/tracks` / `DELETE /api/v1/hub/items/:id/tracks/:trackId` | 双人主题歌单增删网易云曲目（去重、自动补封面、广播 `hub.updated`） |

**Psyber 工具扩展（全部 Tier 3，Prompt Cache 零破坏）**：
- `hub.list` / `hub.get` / `hub.update_progress` / `hub.add_note` / `hub.open_note` 全面适配 `kind: 'screen' | 'music'`（`hub.list` 支持 `kind` 筛选，默认 `'all'` 以便 Psyber 一次看到架子上的影视与音乐）；
- 新增 `hub.upsert_music`（Tier 3、`auto`，已在 Phase 2 统一收敛为全品类 `hub.upsert`）：允许 Psyber 将网易云单曲/专辑收上架子（如安利进 `want`）或向双人主题歌单添加曲目。

**新增参数（`config.json` `hub.music` 节点）**：

| 参数 | 单位 | 默认 | 调大 / 调小 |
| :--- | :--- | :--- | :--- |
| `hub.music.autoArchiveEnabled` | 布尔 | `true` | 是否在唱片胶囊听网易云歌曲时自动记入架子「听过」并按次晋升「常听」；关闭后需手动从搜索页添加 |
| `hub.music.autoArchiveMinSec` | 秒 | `30` | 播满多少秒算有效听过一次（范围 `5..300`，短曲自动按片长 50% 取较小值）；调小更容易收录短试听，调大更能过滤切歌噪音 |
| `hub.music.frequentThreshold` | 次 | `3` | 同一首歌累计有效听满几次自动从「听过」晋升为「常听」（范围 `2..50`）；调小更快进常听，调大只留真爱单曲 |

### 7.3 Phase 2 落地契约（2026-12-16 拍板 · 书房 2a 底座 + 2b 暖纸阅读器与实时伴读）

**目标**：正式开放架子第三品类 **「书」（`book`）**，同时支持「纯手账建档（纸质书 / 外站书）」与「电子书导入（`.epub` / `.txt` / `.md`）」；服务端零第三方重依赖解析出统一 `(chapterIndex, paraIndex)` 章节与段落索引，前端提供**上下滚动暖纸阅读器**（不做左右仿真翻页）、段落级摘录/防剧透批注及**「一起读」实时伴读活动**（`reading`）；并将 Psyber 的加架子工具统一收敛为全品类 `hub.upsert`。**不做**：外部在线书库自动搜书（纸质书手动填/上传封面或由 Psyber 按需补充）、左右仿真翻页、日常 `<activity_hub>` 注入与 Spec 06 独处自动翻书脉冲（均留后续 Phase 2c）。

**数据表（SQLite 迁移 `v12`）与文件存储**：
- 新增可随时重建的派生表 `hub_book_chapters(item_id, chapter_index, title, char_count, para_count, content_json, source_hash)`，主键 `(item_id, chapter_index)`，`chapter_index` 为 **1-based**（`1, 2, 3...`），`FOREIGN KEY (item_id) REFERENCES hub_items(id) ON DELETE CASCADE`。
- 电子书原文件存于 `<dataDir>/library/books/<itemId>/source.<ext>`（仅允许 `.epub` / `.txt` / `.md`，单文件上限 50 MB）；`hub_items.local_path` 存相对路径；亦支持从 `hub.libraryDirs` 白名单只读目录按本地路径导入（严格路径穿越校验）。删除作品时级联删除派生章节，并仅清理 `<dataDir>/library/books/<itemId>/` 托管副本（绝不删外部只读目录原件）。
- 封面：EPUB 解析出封面自动落盘 `media/`（`origin='hub_cover'`，`pinned=true`）；任意作品（含纸质书/TXT）均支持通过 `POST /api/v1/hub/items/:id/cover` 上传自定义封面图。

**确定性电子书解析器（`server/src/extensions/hub/book_parser.ts`）**：
- **EPUB**：使用 Bun 原生 `node:zlib`（`inflateRawSync`）纯 TypeScript 解包 ZIP（带路径穿越与 zip-bomb 解压体积上限护栏），读取 `META-INF/container.xml` → `content.opf`（元数据、封面、`spine` 顺序）→ EPUB3 `nav` / EPUB2 `toc.ncx` 目录，清洗各章 XHTML 块级元素为段落数组：
  - **上下标保留**：清洗标签前将 `<sup>` / `<sub>` 内可映射的数字、运算符号与常见字母转换为 Unicode 上下标字符（如 `10²`、`H₂O`、`xₙ`），不可映射的脚注标记（如 `[1]`、`注1`）保持纯文本可读；
  - **正文插图提取**：提取章节 `<img src>` 与 `<svg><image href/xlink:href>` 中的本地插图（支持 JPG/PNG/WebP/GIF，单图上限 10 MB、单书去重上限 200 张），按 SHA-256 落盘至 `media/`（`origin='hub_book_image'`，`pinned=true`），并在原段落位置输出独立段落标记 `[image:media:<sha256>]` 或 `[image:media:<sha256>|<alt>]`（不改动数据库表结构与 `(chapterIndex, paraIndex)` 坐标）；传给 Psyber 的正文窗口与逐章阅读工具自动转写为 `[插图：… (media:<hash>)]` 便于理解与按需看图。
- **TXT**：优先严格 UTF-8 解码，失败自动回退 `gb18030`（兼容 GBK/GB2312 中文电子书）并支持 UTF-16 BOM；按中英文章节正则切章，命中不足 2 章时按约 4,000 字自然段边界切分虚拟节。
- **MD**：按一级/二级 Markdown 标题切章，无标题时同 TXT 按自然段切分。

**书房坐标与双向防剧透**：
- `progress_unit = 'chapter'`（无章节的纸质手账也可手工填章号或百分比）；阅读进度文案按全书字符权重百分比计算（`formatBookProgressLabel`）；
- 统一可比较锚点：`progress_value = chapterIndex * 100000 + clamp(paraIndex, 0, 99999)`（`chapterIndex` 1-based，`paraIndex` 0-based；未开始读为 `0`）；批注位置标签统一格式化为 `第 X 章 · 第 Y 段`；
- `kind === 'book'` 新增带位置锚点的批注默认 `spoilerGuard = true`（`hub.add_note` 缺省 `note_type` 为 `"note"`），与影视共享同一套双向防剧透过滤、`opened_by_other_at` 拆阅回执逻辑，以及 `reply_to_note_id` **两层扁平接茬回复**（回复子纸条自动拍平至根纸条；未显式传坐标时自动继承根纸条章节/集数位置与防剧透状态；被回复对方纸条仍处于防剧透锁定时拒绝回复；删除根纸条时将子回复提升为独立纸条防丢内容）；`<activity_hub>`、Pulse 信号与阅读器/详情页同步提供「对方在你读过/看过的章节新贴了纸条 / 接了你的纸条」的轻提醒。

**暖纸阅读器交互补充（`app/lib/features/hub/book_reader_page.dart`）**：
- **无感连续切章**：阅读器采用双向无限滚动视口（以当前锚点章为中心向上/向下按需加载相邻章节，并预取下一章），滚到章末无需点击「下一章」按钮即可无缝滑入下一章，向上回滚亦保持视口零跳动；顶栏进度、伴读视口与边栏「本章批注」随当前可视章节与段落实时同步；
- **正文插图渲染**：识别 `[image:media:<hash>(|<alt>)?]` 段落标记，以鉴权媒体流渲染暖纸边框插图与可选图注，支持点击大图灯箱查看及选中段落摘录/批注/发给 Psyber 聊。

**新增与扩展接口（`/api/v1/hub/*` 与 `/api/v1/activities/reading/*`）**：

| 端点 | 作用 |
| :--- | :--- |
| `GET /api/v1/hub/items?kind=screen\|music\|book\|all` | 正式开放 `book` 品类列表与筛选 |
| `POST /api/v1/hub/items` | 扩展 `kind='book'` 手动建档（支持 `title`/`subtitle`/`creator`/`year`/`overview`/`tags`/`isbn`/`publisher`/`status`） |
| `POST /api/v1/hub/items/book/import` | 上传电子书（`multipart/form-data` `file`）或按 `hub.libraryDirs` 本地路径导入，自动解析封面、元数据与章节建档；支持传入 `itemId` 为已有纸质书档案挂载/替换电子书 |
| `POST /api/v1/hub/items/:id/cover` | 上传或更换作品封面图（`multipart/form-data` `file`，写入 `media/` `hub_cover` 并锁定 `cover_media_hash`） |
| `GET /api/v1/hub/items/:id/book/toc` | 返回电子书目录（章号、标题、字数、段数）及双方当前章节/段落坐标 |
| `GET /api/v1/hub/items/:id/book/chapters/:chapterIndex` | 返回指定章节完整段落数组、章节内/书末自动解析的交互式脚注表（`footnotes`）与该章（按 User 视角防剧透处理后的）批注列表 |
| `GET /api/v1/hub/items/:id/book/search?q=&limit=` | 全书正文关键词检索（`q` 去首尾空白、上限 200 字符；`limit` 默认 `50`、范围 `1..100`）；流式遍历 `hub_book_chapters` 跳过纯插图占位段（`parseBookImageToken`），按不重叠出现次数返回 `{ itemId, query, totalMatches, truncated, hits: [{ chapterIndex, chapterTitle, paraIndex, snippet, matchStart, matchLength }] }`（`matchStart`/`matchLength` 为 `snippet` 中原始 UTF-16 安全偏移） |
| `POST /api/v1/hub/items/:id/book/reindex` | 从原文件重新解析重建 `hub_book_chapters` 派生索引 |
| `POST /api/v1/activities/reading/start` | 开启「一起读」实时伴读会话（`{ itemId, chapterIndex?, paraIndex? }`；若已有伴看 `cinema` 活跃则返回 `409 ACTIVITY_CONFLICT`），广播 `activity.updated` |
| `POST /api/v1/activities/reading/viewport` | 节流同步用户当前正在看的章节与段落位置（`{ itemId, chapterIndex, paraIndex }`），服务端按坐标自动截取前后可视原文窗 |
| `POST /api/v1/activities/reading/end` | 结束「一起读」伴读会话，广播 `activity.updated` |

**「一起读」实时伴读上下文（`ReadingActivityPlugin` + `CompositeActivityProvider`）**：
- 复用 `activity_sessions` 表（`slug = "reading"`）与 `ActiveActivityProvider` 协议，通过 `CompositeActivityProvider` 与 `CinemaActivityPlugin` 组合接入 `DirectEngine`（零侵入现有伴看逻辑）；
- 开启「一起读」后，每轮对话在 Dynamic Tail 自动注入 `<active_activity type="reading">`：书名、作者、双方进度、用户当前屏幕可视段落窗（上限 `hub.book.readingContextMaxChars`，默认 1,200 字）及本章对 Psyber 已解锁批注（超前章节批注依然严守防剧透）。

**Psyber 工具扩展与统一（全部 Tier 3，Prompt Cache 零破坏）**：
- `hub.upsert`（Tier 3、`auto`，替代原 `hub.upsert_music`）：全品类统一建档/入架工具，支持 `kind: "screen" | "music" | "book"`：
  - `screen`：按片名去重建档并可选异步触发 TMDB 补全；
  - `book`：按书名去重建档或安利书籍（填作者、年份、简介、标签、状态、一句话感想）；
  - `music`：支持网易云单曲/专辑/歌单导入、新建双人主题歌单与往主题歌单添歌；
- `hub.book_toc`（Tier 3、`auto`）：查看电子书目录、每章字数与双方当前章节；
- `hub.book_read_chapter`（Tier 3、`auto`）：按单次字数预算（默认 `hub.book.maxCharsPerRead = 8000`，支持 `offset_para` 翻页续读）读取指定章节正文，同时返回该章对 Psyber 已解锁的批注与未解锁条数提示；
- `hub.list` / `hub.get` / `hub.update_progress` / `hub.add_note` / `hub.open_note` 全面适配 `book`（支持 `chapter` / `para` 参数自动换算锚点与防剧透）。

**新增参数（`config.json` `hub.book` 节点）**：

| 参数 | 单位 | 默认 | 调大 / 调小 |
| :--- | :--- | :--- | :--- |
| `hub.book.maxFileSizeMb` | MB | `50` | 允许上传/导入的单本电子书体积上限；调大支持带大量插图的重型 EPUB，调小更省磁盘与解析内存 |
| `hub.book.maxCharsPerRead` | 字符 | `8000` | Psyber 每次调用 `hub.book_read_chapter` 最多返回的正文字数；调大一次读得更连贯但更费上下文，调小更省额度 |
| `hub.book.readingContextMaxChars` | 字符 | `1200` | 开启「一起读」时每轮在 Dynamic Tail 注入的当前可视原文窗口字符上限；调大伴读上下文更宽，调小更轻量 |
| `hub.libraryDirs` | 路径数组 | `[]` | 额外允许导入电子书的本机只读目录白名单 |

### 7.4 Phase 2c 落地契约（2026-12-18 拍板 · 精简日常感知与拆阅回执）

- **Dynamic Tail `<activity_hub>` 极薄线索**：每轮 `chat` / `wake` 按需注入 ≤ 3–4 行（≤ 280 字）纯客观状态（在读/在看的书/影双人进度与批注数 + 对方在 `hub_seen_at` 后新上架/推进进度/新批注）；严格复用 `isSpoilerLocked` 守卫，剧透折叠批注仅报条数绝不泄漏正文/摘录；非静默轮结束后推进 `task_cursors['hub_seen_at']`。
- **拆阅回执事件 `hub.note.opened`**：用户首次显式拆阅 Psyber 的剧透折叠批注（`openNote(itemId, noteId, "user")` 且 `openedByOtherAt === null`）时写入 `events(kind='hub.note.opened')`，经 `<events_notice>` 与 `pulse` `pendingRelationSignals` 客观告知一次并由 `events_notice` 游标消费。
- **Pulse 态势感知**：`buildPulseSnapshotInput` 同步纳入 `hub.note.opened` 与 `hub.getPulseSignals(hub_seen_at)`。
- **刻意不做**：不引入 `hub.soloSlot` / `hub.soloDailyRunsBudget` / `hub.soloMaxChaptersPerRun` 冗余配置，独处翻书由既有 `pulse.solitude` 与 `core/open.md` 自然驱动。

## 8. 已拍板事项（2026-12-07 / 2026-12-14 / 2026-12-16 / 2026-12-18）

1. **命名与入口**：界面叫「**架子**」，入口放左侧边栏 / RoomShell 顶栏。
2. **顺序**：Phase 1a（影视 + `cinema` 归档）→ Phase 1b（音乐 + 网易云全形态 + 自动听歌归档）→ Phase 2a + 2b（书房建档 + EPUB/TXT/MD 解析 + 全品类 `hub.upsert` + 上下滚动暖纸阅读器与实时伴读）→ Phase 2c（`<activity_hub>` 极薄线索 + `hub.note.opened` 回执 + Pulse 感知，已完成）→ 后续按需补本地影音 / 游戏。
3. **客观资料来源**：影视接 **TMDB**，音乐一期接现成**网易云音乐**，书房一期**不接外部在线书库**（EPUB 自带元数据 + 纸质书手动填/上传封面）；查不到时不让 LLM 凭印象编造。
4. **分集剧情**：digest 只基于伴看实录合并；双方都能看，超过各自进度自动折叠。
5. **阅读器形态与导入**：采用**按章上下滚动 + 精准段落锚点**（不做左右仿真翻页）；支持客户端上传托管至 `<dataDir>/library/books/` 与 `hub.libraryDirs` 只读本地目录导入。
