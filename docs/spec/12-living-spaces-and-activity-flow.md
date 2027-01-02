# Spec 12 · 生活化空间重构、直达消费流与全局悬浮对话气泡

> **状态**：演进中（主体已落地，待 Phase 3 实机观察收尾后评估归档或转正）
> **版本**：v0.2（2026-12-19 修订拍板）
> **地位**：客户端空间架构与跨媒介消费体验升级规程。在**零新增核心数据库表、零破坏既有记忆与伴看主链路**的前提下，重构空间导航、压缩内容消费路径、解耦「独看记录」与「一起看」，并确立根级全局双浮层器皿。
> **上游与修订关系**：
> - 演进 [`archive/10-ui-room-shell.md`](archive/10-ui-room-shell.md)（已归档；一级导航由「对话 / 书桌 / 抽屉 / 星图 / 架子」升级为「对话 / 书桌 / 书架 / 唱片机 / 影院」，并将根级浮层提升至 App 根级壳层；其中 `MusicMiniCapsule` 已于 [`13-turntable-player-redesign.md`](13-turntable-player-redesign.md) 移除并由系统原生播控承接）；
> - 演进 [`09-desk-and-drawer.md`](09-desk-and-drawer.md)（前端将「书桌」与「抽屉」及「星图」合并归拢至「书桌」一级空间，底层磁盘隔离与双向权限守卫 100% 保持不变）；
> - 演进 [`07-activity-hub.md`](07-activity-hub.md)（拆出书架 / 唱片机 / 影院三个生活空间，翻转点击即消费的交互默认，新增影视 `watchSource` 与「独看记录」模式）；
> - 演进 [`06-pulse-and-wake-gate.md`](06-pulse-and-wake-gate.md)（明确独看进度与剧情落盘不触发 Pulse 唤醒信号，气泡场景感知复用 `presence.activity`）；
> - 遵循 [`DESIGN.md`](../../DESIGN.md)（严格守住「纸做内容底，玻璃做浮层器皿」与静室克制美学）。

---

## 1. 背景与核心设计原则

前期「架子」参考豆瓣的信息档案范式（`打开 App → 对话 → 架子 → 切品类 → 详情页 → 进入阅读/播放`），导致高频消费路径长达 5 步；同时 `cinema` 将「本地观影记录」与「实时一起看」强绑定，用户无法在不打扰主对话的前提下独自追剧并沉淀剧情。

本次重构确立四条核心原则：

1. **空间即生活隐喻**：取消抽象的「架子」，拆分为可走动的真实房间部件——**书桌、书架、唱片机、影院**，与**对话**并列为一级空间；物理上本就位于桌下的「抽屉」以及「星图」收拢进**书桌**。
2. **点击即消费，详情退居次级**：有正文内容的书点击直进阅读器，单曲点击直播，手账/简介/批注退居卡片辅助动作与消费视图内部抽屉。
3. **采集与陪伴彻底解耦**：观影支持**独看记录（Solo Watch）**与**一起看（Co-watch）**双模式并可热切换；用户独自看完的剧安静沉淀进度、来源与分集剧情，供 Psyber 事后翻阅，但绝不打扰主对话或触发主动唤醒。
4. **根级浮层伴随，不破坏主线程**：**悬浮对话气泡**统一托管于 App 最外层（`MaterialApp.builder` 根级浮层；原并列托管的迷你唱片胶囊已于 [`13-turntable-player-redesign.md`](13-turntable-player-redesign.md) 移除并改由系统原生播控承接），跨路由与阅读器不遮挡、随手开关；对话气泡直接读写主对话流、复用现有 `presence.activity` 感知，绝不另造第二条上下文通道。

---

## 2. 信息架构：五生活空间与导航布局

### 2.1 一级空间清单（`RoomNavDestination` 升级）

| 一级空间 | 物理隐喻与定位 | 内部结构与默认交互 | 角标规则 |
| :--- | :--- | :--- | :--- |
| **对话** | 主交流流（默认落点） | 纯净聊天时间线 + `AdaptiveComposer` + `/` 命令体系 | 未读消息（必要时） |
| **书桌** | 书写、共享桌面、私密抽屉与记忆星图 | 内部分段：`桌面`（置顶便利贴 + 共享文件树） · `我的抽屉`（随手记 / 私藏匣 / 门缝纸条） · `TA 的抽屉` · `星图`（保留 `fullBleed` 沉浸画布模式） | 聚合原书桌未看数 + 抽屉待处理查阅请求数 |
| **书架** | 阅读空间（原架子·书房） | 有正文的电子书**点击直进阅读器续读**；纯手账纸质书点击进详情页；右侧辅助入口与阅读器内抽屉直达手账/批注 | `book` 品类未看更新数 |
| **唱片机** | 听歌、歌词与白噪音（原架子·音乐 + 唱片角整合） | 顶部承接完整播放台（封面、进度、逐行歌词、白噪音混音、队列），下方为常听/歌单/专辑/单曲库与双人乐评；单曲点击即播 | `music` 品类未看更新数 |
| **影院** | 追剧、独看记录与伴看（原架子·影视 + 放映控制台） | 顶部常驻轻量观影控制台（手动开启「独看记录 / 一起看」、选窗口、模式切换），下方为片单；带来源的剧可一键拉起对应视频 App | `screen` 品类未看更新数 |

### 2.2 双端导航承接（`desktopBreakpoint = 920px`）

- **桌面端（`>= 920px`）**：
  - 左侧可折叠空间栏（`248px`，`⌘\`）：顶部 `DualStatusCard` + 中部 5 个平级空间（`对话` + 极淡细线 + `书桌 / 书架 / 唱片机 / 影院`）+ 底部工具行（设置 `⌘,` · 唱片抽屉 · 外观）。
  - 右侧主画布继续采用 `IndexedStack` 保活各空间滚动位置、编辑态与阅读页码。
- **移动端（`< 920px`）**：
  - **左滑抽屉（`LeftArchiveDrawer`）**：与桌面左侧栏同构，承接双人状态、5 个一级空间直达与设置/外观。
  - **对话页**：无底栏，完整底部留给 `AdaptiveComposer`。
  - **对话页与独处空间（`书桌 / 书架 / 唱片机 / 影院`）**：均不挂底栏切换胶囊，统一由 `LeftArchiveDrawer` 切换各空间（2026-12-21 已移除原 `_SolitudeBottomSwitcher`，腾出完整底部视口）；切入 `书桌 → 星图` 时自动进入 `fullBleed` 暗色玻璃态。

### 2.3 「书桌」合并后内部分区守卫

- 合并**仅发生在前端导航组织层**，[`09-desk-and-drawer.md`](09-desk-and-drawer.md) 定义的磁盘路径隔离（`desk/`、`private/`、`user_drawer/`）、共创所有权守卫、`user_drawer/` 硬拦截与双向查阅请求机制**保持 100% 不变**。
- `书桌` 页内顶部采用柔和分段胶囊区分边界，并配以副标题视觉提示：
  - `桌面`：「你与 TA 共用的桌面」
  - `我的抽屉`：「仅自己可见的私密格子」（内含 `随手记 / 私藏匣 / 纸条` 轻筛选）
  - `TA 的抽屉`：「露标题清单与双向查阅请求」（待回应请求挂琥珀提示点）
  - `星图`：点击进入全屏沉浸星图插槽（桌面保留侧栏微缩/折叠入口，移动顶栏转半透明浮层胶囊）。

---

## 3. 去豆瓣化直达交互（书架 / 唱片机 / 影院）

### 3.1 书架（`BookshelfPage`）

- **卡片点击行为翻转**：
  - `bookHasContent == true`（已导入 EPUB / TXT / MD）：点击卡片主体**直接打开 `BookReaderPage` 续读上次 `(chapterIndex, paraIndex)` 位置**，彻底跳过 `ShelfDetailPage`。
  - `bookHasContent == false`（手动建档的纸质书/外站书）：点击卡片主体进入 `ShelfDetailPage`。
- **详情/手账入口不丢失**：
  - 电子书卡片右侧提供轻量「手账/详情」图标按钮（桌面端同时支持右键菜单/悬停操作，移动端支持长按），一键进入 `ShelfDetailPage`。
  - **`BookReaderPage` 内部闭环**：阅读器顶栏/更多菜单新增「书籍手账与批注」入口（桌面端可右侧边栏切换，移动端弹出详情/手账页），阅读中途随时查看简介、修改状态或拆阅 TA 的防剧透批注，无需退回书架。
- **顶部优先展示**：在读（`doing`）且最近阅读的书籍默认置顶并展示清晰章节进度条。

### 3.2 唱片机（`TurntablePage`）

- **一级页定位**：将原「架子·音乐」与「唱片角/声景控制」合并为完整的「唱片机」一级页面：
  - **上半区（播放台）**：当前曲目封面、播放控制、进度条、可展开/内联的逐行同步歌词、白噪音/伴生声景切换与播放队列管理。
  - **下半区（唱片库）**：常听 / 听过 / 想听筛选，展示单曲、专辑、网易云歌单与双人主题歌单。
- **卡片直达交互**：
  - **单曲（`track`）**：点击卡片主体直接播放，右侧轻量小图标（或长按）进乐评与歌词摘录详情页。
  - **专辑 / 歌单（`album` / `playlist`）**：点击卡片主体进详情看曲目表；点封面或右侧播放按钮一键整张送入队列播放。
- **全局播控演进（Spec 13）**：原根级迷你唱片胶囊（`MusicMiniCapsule`）与轻量唱片抽屉（`MusicDrawerSheet`）已于 [`13-turntable-player-redesign.md`](13-turntable-player-redesign.md) 移除，改由 macOS/iOS 系统原生播控（控制中心 / 锁屏 / 灵动岛）+ 左侧栏播放指示点 + `⇧⌘M` 快捷键直达唱片机承接。
- **音源范围（本期约束）**：继续沿用现成网易云音乐主源，**本期不接入 Spotify**；数据模型中保留后续扩展多音源插件化的兼容空间。

### 3.3 影院（`CinemaPage`）

- **顶部常驻观影控制台**：
  - 展示当前连接状态、检测到的播放窗口与当前模式（空闲 / 独看记录中 / 一起看中）；
  - 提供手动操作：**「开始独看记录」** / **「开始一起看」**、选窗口、以及运行中一键热切换。
- **片单卡片直达交互**：
  - 点击卡片主体进入 `ShelfDetailPage`（查阅分集剧情、双人进度与防剧透批注）；
  - 当条目已记录 `watchSource`（观看来源）时，卡片右侧展示**「继续观看」**快捷按钮，一键拉起对应视频 App（或移动端已填链接）；在看剧集同时提供轻量 `+1 集` 快捷记进度操作。

---

## 4. 影院双模式解耦与观看来源拉起

### 4.1 「独看记录（Solo Watch）」vs「一起看（Co-watch）」

把 `cowatch` 底层采集管道（窗口追踪、片名/集数识别、字幕与关键帧抽取、定时生成分集剧情梗概并归档至 `hub_items` / `hub_plot_entries`）与「实时伴看对话层」彻底拆开：

| 能力维度 | 独看记录（`watchMode: "solo"`） | 一起看（`watchMode: "together"`） |
| :--- | :--- | :--- |
| **触发方式** | 用户在「影院」或右抽屉「最近活动」**手动点击开启** | 用户在「影院」或右抽屉「最近活动」手动点击开启 |
| **窗口识别与字幕/关键帧采集** | 开启（自动识别剧名、集数、进度与 `watchSource`） | 开启 |
| **注入 `<active_activity type="cinema">`** | **关闭**（对话上下文零注入） | 开启 |
| **聊天消息附带四宫格 / 台词 / 音频回溯** | **关闭** | 开启 |
| **看剧主动搭话（Proactive Comment）** | **关闭** | 按设置开启 |
| **主聊天时间线开始/结束系统事件** | **不写入**（`events` 零噪音） | 按既有逻辑写入 |
| **全屏影院悬浮窗（`CinemaOverlay`）** | **关闭**（不自动弹出） | 按设置开启 |
| **进度归档（`hub_participants`）** | 仅更新 `actor='user'`（`status='doing'`, `mode='solo'`），不动 `resident` | 同步更新 `user` 与 `resident`（`mode='together'`） |
| **分集剧情合成（`hub_plot_entries`）** | **开启**（切集或结束后按既有 `digest` 管道自动合成） | 开启 |
| **Pulse 唤醒信号（`pendingRelationSignals`）** | **不触发**（仅沉淀档案，绝不因此主动推送或唤醒搭话） | 按既有规则处理 |
| **Psyber 事后翻阅** | 可通过 `hub.list` / `hub.get` 与 `<activity_hub>` 余光自然查阅（受防剧透规则保护） | 同左 |
| **中途热切换** | 运行中可一键升级为「一起看」，不断前情、不重选窗口 | 运行中可一键降级为「独看记录」，继续安静记进度 |

### 4.2 观看来源记录与客户端原生拉起（`watchSource`）

复用 `hub_items.meta_json`，支持精简字段 `watchSource`（无需改表结构；**不做浏览器 AppleScript 抓 URL，也不做沙盒 `local_file` 持久化授权**）：

```json
{
  "watchSource": {
    "kind": "app",              // "app" | "url" | "openlist"
    "appName": "优酷",           // 窗口所属视频 App 名称
    "bundleId": "com.youku.mac",// macOS Bundle ID（原生拉起锚点）
    "url": null,                // 可选：用户手动粘贴的平台分享链/网页链（供移动端兜底）
    "openlistPath": null,       // 可选：OpenList 稳定片源路径（电影文件或剧集目录，不落过期直链）
    "openlistIsDir": false,     // 可选：openlistPath 是否为剧集目录
    "openlistLastFile": null,   // 可选：剧集目录最近一次播放的具体集文件路径
    "updatedAt": 1797730000000
  }
}
```

- **自动采集机制（macOS `cowatch`）**：
  - `cowatch/cowatch_helper.swift` 在 `--list-windows` 输出中为每个窗口增补 `bundle_id`（通过 `NSRunningApplication(processIdentifier: pid)?.bundleIdentifier` 获取，无额外权限要求）。
  - 独看记录或伴看锁定原生视频 App 窗口并归档剧目时，自动将 `{ kind: "app", appName, bundleId }` 写入 `watchSource`（若用户已手动编辑/锁定链接或已绑定 `openlist` 片源，则保留用户字段不覆盖）。
- **OpenList 片库接入与 IINA 一键拉起（macOS 桌面端）**：
  - 支持用户对接本机或局域网自建的 **OpenList** 实例（如 macOS OpenList Desktop 挂载夸克 TV/网盘），服务端仅通过标准只读 REST API（`/api/fs/list`、`/api/fs/get`、`/api/auth/login`）交互，**不内置任何网盘逆向驱动、不请求第三方公共中转 API、不执行写/删操作**。
  - 连接配置存放于 `<dataDir>/config.json` 的 `hub.openlist`（`enabled`、`baseUrl`、`rootPath`、`authMode: "guest" | "token" | "password"`、`username`、`timeoutMs`），敏感凭证（`openlistToken`、`openlistPassword`）强制仅存 `0600` 权限的 `credentials.json`，永不回显明文。
  - **温和刮削、查重挂载与片单绑定**：用户在影院页通过「OpenList 片库」浏览配置根目录下的视频与剧集文件夹，支持单片入架或单目录温和串行批量导入；文件名清洗自动剥离前导排行榜前缀（如 `Top101.` / `Top 10 - `），并对含 `蓝光原盘`/`REMUX`/`剧场版`/`导演剪辑版`/`修复版`/`cc典藏版` 等明确电影版标记（按剥离前缀标签前的原名判断，排除季集/`全N集`/`全集`/`全季`）的目录按 `movie` 检索；整目录导入按与浏览视图一致的自然序执行，在应用单批上限 `maxItems`（默认 `30`，上限 `50`）**前先过滤已绑定的 `openlistPath` 与可选 `skipPaths`（单次上限 500，供前端在当前目录续导时跳过本会话已报冲突的条目）**，并返回 `totalCandidates`/`alreadyImportedCount`/`remainingCount`/`stoppedReason`/`rateLimited`/`rateLimitMessage` 供连续续导与限流/退避提示（遇 OpenList 或 TMDB `429` 限流/退避时提前暂停本批并透出可读提示，不再静默吞掉）；导入时**先解析/检索 TMDB 再查重**（优先级：`openlistPath` 完全相同跳过 → `external_ref` 相同合并 → 标题/别名归一化且年份不冲突/TMDB 不冲突时兜底合并），命中旧卡时保留旧卡 `id` 与双人进度/批注/剧情/伴看关联、状态不倒退、仅补全缺失 `watchSource`（已有不同片源时不静默覆盖，并返回 `reason: "watch_source_conflict"` 供用户确认 `replaceWatchSource`）；伴看标题反查（`findItemByTitle("screen", ...)`）在 `match_key` 与 `sourceAliases` 之外补充精确匹配非空非弱副标题 `subtitle`（覆盖简繁与外文原名差异）及电影目录（`mediaType === "movie"`）的 `openlistLastFile`（剧集目录仍跳过 `openlistLastFile` 防 `01.mkv` 撞车）；伴看自动建档后的自动刮削若命中架子上已有的同一 TMDB `external_ref`（且临时卡未被用户手改锁字段），自动事务合并回旧卡并保留旧卡片源、关联与别名；同时在详情页提供手动合并接口 `POST /api/v1/hub/items/:id/merge`（`{ sourceItemId }`，支持 `screen`/`music` 同品类事务合并进度、批注、分集剧情、伴看关联、私藏匣引用与 `sourceAliases`）。已有片单条目亦可在详情页一键绑定 OpenList 文件/目录。
  - **实时签发与唤起 IINA**：用户点播时由服务端实时向 OpenList 请求最新签名入口（`<baseUrl>/d/<encodedPath>?sign=<sign>`，天然沿用 OpenList 后台配置的 302 直链或本机代理策略），若同目录存在同名 `.srt`/`.ass`/`.ssa`/`.vtt` 字幕则一并签发并拼装 `iina://weblink?url=...[&mpv_sub-file=...]`；由 macOS 客户端经 `NSWorkspace` 唤起 IINA 开播，并支持一键联动开启「一起看 / 独看记录」。
  - **Psyber 只读片库边界**：不向 Psyber 暴露原始 OpenList 目录浏览或写操作工具；Psyber 仍仅通过既有 `hub.list`（新增可选 `playable_only: true` 筛选）与 `hub.get` 翻阅**已完成刮削入架的影院片单**，并在结果中明确标注 `[影视·片库可播]` 方便约看挑片。
  - **聊天观影邀请卡（`hub.invite_watch` / `turn.watch_invite`）**：Psyber 可调用 `hub.invite_watch` 向对方发出带海报与片源的观影邀请卡（优先传 `item_id`，无架上作品也可传自由 `title`）：
    - 传入 `episode_path` 时必须校验目标作品绑定的是 OpenList 剧集目录且路径归属该目录，越界或不适用时当场返回 `ok: false`；
    - 关联了 `item_id` 的邀请卡不固化瞬时 `openlistLastFile` 快照，用户点击「IINA 一起看」时由服务端按最新观看进度或实播记录续播（避免跳回旧集或换绑目录后失效）；
    - 唤醒轮发出邀请卡后即使模型以 `[SILENT]` 收尾，也不判为静默行（同时抑制纯 `[SILENT]` 文本），确保卡片可见落库；该工具回执列入跨轮防折叠清单。
- **拉起归属客户端原生层（不归 Bun 服务端）**：
  - **macOS（沙盒合规）**：由 Flutter macOS 客户端通过原生 `MethodChannel` 调用 **`NSWorkspace.shared.urlForApplication(withBundleIdentifier:)` + `NSWorkspace.shared.openApplication(at:configuration:)`** 拉起目标视频 App，或经 `NSWorkspace.shared.open(url)` 唤起 `iina://weblink?...`（先检测 `com.colliderli.iina` 是否安装）；若缺失则轻提示。
  - **iOS / Android**：若用户为该剧手动填写了 `url`，经 `url_launcher`（`LaunchMode.externalApplication`）通过系统 Universal Link 唤起对应 App 或网页；若仅记录了桌面端 `bundleId` 或 `openlist` 片源且无 `url`，轻提示桌面端可用。

---

## 5. 根级全局双浮层器皿与右抽屉「最近活动」

### 5.1 根级全局浮层（`MaterialApp.builder` 顶层壳统一托管）

因 `BookReaderPage`、`ShelfDetailPage` 等页面通过根 `Navigator.push` 打开，会完全覆盖 `RoomShell` 的 `Stack`。为确保在阅读器及任意二级页内都能随手拉开对话，**全局轻玻璃浮层统一提升至 App 最外层（`MaterialApp.builder` 顶层 `Stack` / 根级 `Overlay`）**：

1. **迷你唱片胶囊（`MusicMiniCapsule` · 已由 Spec 13 移除）**：
   - 原 Phase 2 曾与对话气泡并列托管于根级浮层（并移除 `BookReaderPage` 局部重复挂载）；现已由 [`13-turntable-player-redesign.md`](13-turntable-player-redesign.md) 彻底移除应用内悬浮胶囊与 `MusicDrawerSheet`，改为系统原生播控，根级浮层宿主 `PsyberRootOverlayHost` 当前仅托管 `ChatFloatBubble`。
2. **悬浮对话气泡（`ChatFloatBubble` · 新增）**：
   - **显隐规则（由统一全局状态驱动）**：
     - 在 `书桌 / 书架 / 唱片机 / 影院` 及二级页（含 `BookReaderPage`、`ShelfDetailPage`）中**默认可见**；
     - 在以下场景**自动隐藏**：`对话` 主页、登录/创世引导页、全屏图片灯箱，以及**宽屏 `BookReaderPage` 右侧「本章批注 / 边读边聊」分栏处于展开态时**（避免与阅读器内置伴聊栏重复；收起分栏或窄屏/移动端阅读器中则正常显示）。
   - **收起态**：右下角（与唱片胶囊自然避让）一枚克制轻玻璃圆润微泡（`PsyberGlassSurface`，暖纸日夜双态适配）；有未读新回复或流式输出时带柔和微点/呼吸感。
   - **展开态**：
     - **桌面端**：右下角就近浮出一张轻玻璃迷你对话窗（宽 `360–400px`、高自适应上限约 65% 视口），含最近消息流、轻量化输入台与「回到完整对话页」跳转按钮；
     - **移动端**：底部弹出轻玻璃半屏/可拖拽 `BottomSheet` 对话窗，收起即无缝回到原页面。
   - **主线程一致与上下文零污染契约**：
     - **直接读写主对话流**：与 `ChatPage` 共享同一套 `AppController` 消息流、发送队列与草稿状态（不另起割裂子线程）；
     - **零打断当前视图**：展开与收起仅操作根级浮层状态，不触发路由跳转、不卸载底层阅读器页码或书桌编辑光标；
     - **复用 `presence.activity` 感知**：**严禁**往用户消息里拼接任何场景提示或另建第二条场景通道；当前正在读哪本书、听哪首歌完全复用既有 `presence.activity` → `<perception>`（Spec 06 Slice 2），气泡发送的永远是纯净用户原话。

### 5.2 右抽屉 / 桌面 Popover 升级：「常用活动」→「最近活动」

原右上角入口（「常用活动」Popover / `RightActivityDrawer`）升级为全局**「最近活动」**案头，让用户在「对话」主页或任意空间都能 1 步续接正在进行的读 / 听 / 看：

1. **最近在读**：展示最近活跃的 1–2 本有正文在读书（书名 + 章节/百分比进度），点击直接打开 `BookReaderPage` 续读。
2. **最近在听**：复用现有唱片与声景快捷卡（播控中显示当前曲目/白噪音，空闲时显示最近听过并一键续播/展开唱片抽屉）。
3. **最近在看 / 观影控制**：
   - 观影进行中（独看记录 / 一起看）时显示实时状态卡与一键切换/结束控制；
   - 空闲时提供「开始独看记录」「开始一起看」，以及最近一部带 `watchSource` 在看剧的「一键继续观看」快捷入口。

---

## 6. 接口与代码改动清单

### 6.1 服务端与 macOS Helper（零新表）

- `cowatch/cowatch_helper.swift` & `server/src/extensions/cinema/cowatch/windows.ts`：`WindowInfo` 增补 `bundle_id` 字段。
- `server/src/extensions/cinema/`（活动插件与 `in_process_bridge.ts`）：
  - `POST /api/v1/activities/cinema/start` 支持可选参数 `{ mode?: "together" | "solo" }`（默认 `"together"` 向下兼容）；
  - 新增 `POST /api/v1/activities/cinema/mode`（或复用配置更新接口）支持运行中热切换 `solo ↔ together`；
  - `mode === "solo"` 时严格执行 §4.1 全部 6 条隔离（不注入 `<active_activity type="cinema">`、不附带画面/台词/音频回溯、不主动搭话、不写主聊天系统事件、不触发悬浮窗、仅写 `user` 进度且 `mode='solo'`），但正常合成 `hub_plot_entries`。
- `server/src/extensions/hub/` & `server/src/api/hub_routes.ts` & `server/src/pulse/`：
  - `hub_items.meta_json` 支持 `watchSource`（`app` / 手填 `url`）读写；
  - `GET /api/v1/space/unseen` 返回按品类拆分的未看计数（`bookUnseen`, `musicUnseen`, `screenUnseen`，向下兼容保留 `hubCount`）；
  - Pulse 信号聚合过滤 `mode === 'solo'` 的独看进度推进与剧情落盘，确保独看绝不进入 `pendingRelationSignals` 触发唤醒。

### 6.2 Flutter 客户端（`app/lib/` & `app/macos/`）

- **macOS 原生拉起桥接**：
  - `app/macos/Runner/` 新增轻量 `MethodChannel` 方法，调用 `NSWorkspace.shared.urlForApplication(withBundleIdentifier:)` + `openApplication(at:configuration:)` 拉起外部视频 App。
- **根级双浮层与壳层**：
  - `main.dart`（`MaterialApp.builder`）：挂载统一根级浮层宿主（当前托管 `ChatFloatBubble`；原 `MusicMiniCapsule` 已于 Spec 13 移除），由集中显隐控制器感知当前空间、路由及宽屏阅读器侧栏展开态；
  - `features/hub/book_reader_page.dart`：已移除原局部唱片胶囊，顶栏/菜单增加直达 `ShelfDetailPage`（书籍手账与批注）的入口，并向外同步右侧分栏展开态供气泡互斥隐藏；
  - `features/shell/room_shell.dart`：`IndexedStack` 挂载 5 个一级空间（`对话 / 书桌 / 书架 / 唱片机 / 影院`）；移动端移除底部悬浮胶囊 `_SolitudeBottomSwitcher`，统一走 `LeftArchiveDrawer` 切换；
  - `features/chat/widgets/app_drawers.dart`：`RoomNavDestination` 更新为 5 项；`RightActivityDrawer` & `ActivityPopoverCard` 升级为「最近活动」（新增「最近在读」卡片与「独看记录」入口）；
  - 新增 `features/chat/widgets/chat_float_bubble.dart`：根级悬浮对话气泡与轻玻璃迷你对话窗（直连主 `AppController` 对话流，不修改用户消息内容）。
- **空间与页面改造**：
  - `features/space/desk_page.dart`（或整合原 `space_hub_page.dart`）：合并 `桌面 / 我的抽屉 / TA 的抽屉 / 星图` 分段，保留宽屏 Master-Detail 与星图 `fullBleed` 沉浸态；
  - `features/hub/shelf_page.dart` 拆分为三个生活空间入口页（共享底层列表/卡片基础组件）：
    - `BookshelfPage`（`kind: 'book'`，有正文点击直进 `BookReaderPage` + 右侧详情小图标）
    - `TurntablePage`（`kind: 'music'`，顶部整合播放台/歌词/白噪音 + 下方曲库，单曲点击即播）
    - `CinemaPage`（`kind: 'screen'`，顶部整合独看/伴看控制台 + 下方片单与一键续看）

---

## 7. 分期实施路线与验收基线

按「先顺路径、再补根级浮窗、最后打通影院独看与拉起」拆为 3 个可独立回归的切片：

| 阶段 | 范围 | 完成后可直观验证的体验 |
| :--- | :--- | :--- |
| **Phase 1 · 五空间导航 + 直达消费 + 最近活动** | · 一级导航切换为 `对话 / 书桌 / 书架 / 唱片机 / 影院`（书桌合并抽屉与星图）<br>· 书架有正文书点一下直进阅读器 + 阅读器内补手账入口<br>· 右抽屉 & Popover 升级为「最近活动」（含最近在读直进阅读器） | 打开 App 到进书正文从 5 步压到 **1–2 步**；空间命名与心理模型完全生活化 |
| **Phase 2 · 根级浮层（对话气泡）+ 唱片机完整整合** | · 将新增 `ChatFloatBubble` 统一托管至 `MaterialApp.builder` 根级浮层（阅读器/详情页不被盖住，宽屏阅读器分栏展开时自动互斥隐藏，复用 `presence.activity` 不污染消息；原并列托管的 `MusicMiniCapsule` 已于 Spec 13 移除）<br>· 唱片机一级页整合播放台/歌词/白噪音 + 曲库，单曲点击即播 | 看书、写书桌、选歌时随时右下角拉开气泡跟 TA 聊两句再收起，不跳页不丢进度 |
| **Phase 3 · 影院独看记录 + 客户端原生拉起视频 App** | · 服务端 + `cowatch_helper.swift` 采集 `bundle_id` 写入 `watchSource`<br>· 解耦 `watchMode: "solo" \| "together"` 并落全 6 条隔离与 Pulse 不唤醒护栏，支持热切换<br>· macOS 原生 `NSWorkspace` 通道 + 影院控制台 + 卡片/最近活动一键拉起视频 App | 自己静静追剧自动记进度与剧情供 Psyber 事后翻阅且绝不打扰；点一下直接拉起视频 App 续看 |

### 验证基线
- 后端改动需补充离线单测（`solo` 模式不注入 `<active_activity type="cinema">`、不写主时间线系统事件、不进 Pulse `pendingRelationSignals` 但正常归档进度与剧情；`watchSource` 写入与锁字段保护；分类未看计数），通过 `cd server && bun run typecheck && bun test`；
- 客户端每阶段收口须更新导航、浮层互斥与交互回归用例，通过 `cd app && flutter analyze --no-pub && flutter test --no-pub`。
