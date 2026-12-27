# Spec 09 · 共享书桌（Desk）与双向对称抽屉（Drawer）规程

> **版本**：v0.2（2026-12-09 补全 Phase 3 契约：时间胶囊 `unlock_at`/`unsealed_at` 三态火漆封存与拆封端点、不剧透护栏、以及书桌/抽屉/分享卡/私藏匣图片附件渲染；延续四空间模型、共享书桌归属与共创守卫、双向对称抽屉与统一 `fs_*`）
> **地位**：Ring 2 独立扩展与主体性边界升级规程（先落契约，按切片落地，绝不破坏既有陪伴与记忆主链路）。
> **上游契约**：[`CAPABILITIES.md`](../CAPABILITIES.md)（C1.5, C1.6, C3.6, C3.7, C6.2, C6.3, NG-1–NG-4, NG-6）· [`ARCHITECTURE.md`](../ARCHITECTURE.md) §2/§4/§5/§7 · [`API.md`](../API.md) · [`01-engine-tools-prompts.md`](01-engine-tools-prompts.md) · [`02-memory-execution.md`](02-memory-execution.md) · [`03-boundaries-expression-activities.md`](03-boundaries-expression-activities.md)
> **规划模块**：`server/src/extensions/space/`（`desk.ts` / `drawer.ts` / `collections.ts` / `requests.ts`）、`server/src/extensions/fs_tools.ts`、`server/src/extensions/bash.ts`、`server/src/api/space_routes.ts`、`app/lib/features/space/`

---

## 0. 模块依赖与设计护栏

严格遵守 [`ARCHITECTURE.md`](../ARCHITECTURE.md) §2 单向依赖与总纲 Non-Goals：

- **单向依赖**：`api/space_routes.ts -> engine / extensions/space -> store / core`。**严禁** `memory/` 依赖 `extensions/space/`，也**严禁** `extensions/space/` 直接读写 `memory/` 磁盘或索引表。
- **第一人称记忆主权（NG-2）**：书桌文件、用户抽屉与私藏匣**绝不自动写入 `memory/` 或触发后台代笔**。Psyber 看到书桌新内容或收到一次性分享卡后，要不要记住、怎么写进 `memory/`，100% 由 Psyber 自己在正常整理轮决定。
- **反焦虑与反臃肿（NG-1, NG-3）**：
  - 不做打卡天数、日记热力图、待办完成率、截止时间红字催命；
  - 不做重型富文本编辑器、多层知识库目录树、双链图谱；正文为清爽纯文本 / 轻量 Markdown（含标准 `- [ ]` / `- [x]` 任务勾选列表）+ 贴图。
- **Prompt Cache 零破坏**：Tier 1 常驻工具列表按分组顺序冻结（Spec 01 §4.2）：高频直接读写的 `fs_read`/`fs_write`/`fs_edit` 与一次性递阅 `share` 位于 Tier 1，低频清单/搬移（`fs_list`/`fs_move`）与抽屉请求工具（`drawer_*`）位于 Tier 3；书桌动态感知仅经 Dynamic Tail 轻量注入。
- **时间与测试确定性**：全部时间戳经 `Clock.now()` 注入；所有文件写入经 `<dataDir>/.tmp/` `fsync` + 原子 `rename`。

---

## 1. 四空间心智模型与核心语义

将既有功能与新增个人生活空间收束为四个直觉、零重叠的物理隐喻：

| 侧边栏空间 | 物理载体 | 归属与可见性 | 核心定位 |
| :--- | :--- | :--- | :--- |
| **聊天** | SQLite `events` | 双方实时互动 | 对话时间线、门开关状态、内联 `DeskCard`（书桌新物）与 `ShareCard`（抽屉一次性递阅） |
| **书桌（Desk）** | `<dataDir>/desk/` + `events(door_note)` 投影 | **双方永久共享** | 随手摆出来的公共桌面：双方随笔/便签/轻清单（`.md`）、图片、桌角普通文件、以及门缝纸条归拢 |
| **抽屉（Drawer）** | **我的抽屉**：`<dataDir>/user_drawer/` + `user_collections`<br>**TA 的抽屉**：`<dataDir>/private/` | **各自私密、双向对称** | 一人一个抽屉，**彼此均无权强行翻看**。默认藏深处或仅露标题，想看对方露标题的内容必须发起**查阅请求**，由主人决定「给看这一次 / 搬上书桌 / 先不给看」 |
| **架子（Hub）** | `hub_*` 表 + `library/` | 双方共享文化柜 | 一起看过/在追的影视、后续书房/音乐/轻游戏 |

### 1.1 「摆上书桌」vs「抽屉一次性分享」的清晰边界

本规程彻底消除“写了书桌还要再手动分享一遍”的冗余，将分享收敛为**两种直觉的现实动作**：

1. **放在书桌（`desk/`）= 永久共享、随手可见、不强迫立刻聊天**
   - **Psyber 写入书桌**：Psyber 调用 `fs_write` / `fs_edit` / `fs_move` 将内容写入或移入 `space: "desk"` 时，**不再藏进灰色工具手账折卡**，而是在当轮聊天流直接呈现为一张**可点开的暖纸「书桌卡（`DeskCard`）」**（展示标题、动作、简要预览，点开可直接阅读或跳至书桌），无需额外再调 `share`。
   - **用户在书桌写作或搬上桌**：用户在 App「书桌」新建随手记/便利贴、编辑文件、勾选清单，或把抽屉条目「移到书桌」时，直接落盘 `<dataDir>/desk/`（**不强行触发对话轮打扰对方**）；下次 `chat` 或 `wake` 轮的 Dynamic Tail `<desk>` 块会自动把书桌近期变动与置顶便利贴带给 Psyber，互动松弛自然。
   - **所有权与共创收回守卫（双向对称）**：书桌条目通过 `author`（原始创建者）与 `contributors`（编辑参与者列表）判定归属：
     - **单方所有**（仅自己创建且对方未编辑过）：只有所有者本人可将条目「收进抽屉」；
     - **对方所有**：禁止将对方放上书桌的文件收进自己的抽屉（用户可点「收进私藏匣」复制留底，绝不挪走书桌原件）；
     - **双方共创**（任一方编辑了对方放上书桌的条目，自动合并 `contributors: [user, resident]`）：**双方均禁止单方面收回各自抽屉**，留作共享桌面上的共同产物。

2. **主动分享卡（`ShareCard`）= 从抽屉里拿出来「只给看这一次（会话级）」**
   - **原件留在抽屉，不进 `desk/`**：适用于“这东西我还是收在自己抽屉里，只是这一回拿出来给你看一眼”。
   - **Psyber → User**：Psyber 调用 Tier 3 `share`（支持 `from_private_path` 直接从 `private/` 指定一篇，亦向下兼容临时 `title` + `content` 递纸）在聊天流中递出暖纸折叠卡 `ShareCard`；默认折叠至标题，用户首次点开触发 `share.opened` 拆阅回执；本卡仅存在于当段聊天记录，**不长期摆在书桌上**。
   - **User → Psyber**：用户在「我的抽屉」对任意笔记点击 **「递给 TA 看一次」** → 发送携带 `userShare` 的聊天气泡（门关闭时自动退化为带分享卡的门缝纸条），正文**仅随该条消息进入当前会话上下文**；原件仍安全留在 `<dataDir>/user_drawer/`，绝不移入 `desk/`，会话换段后 Psyber 不再持有原件读取权限。

---

## 2. 磁盘目录布局、文件格式与历史迁移

```text
<dataDir>/
├── desk/                        # 双方共享书桌（复用既有 desk/，纯磁盘可读）
│   ├── *.md                     # 暖纸随手记 / 日记 / 便利贴清单（可选极薄 Frontmatter）
│   ├── *.png / *.jpg / ...      # 桌面图片或普通文件（脚本/数据文件归入前端「桌角文件」区）
│   └── ...                      # 允许轻量单/多层子目录
├── private/                     # Psyber 私密抽屉（普通文件，取消 .sealed 混淆；历史 .sealed 自动迁移）
│   ├── *.md / ...               # 根目录默认露标题（可设 hidden: true 或放 _hidden/ 完全隐身）
│   └── _hidden/                 # 约定隐藏子目录：连标题也不对用户展示
└── user_drawer/                 # 用户私密抽屉（硬拦截写入 bash/fs_* protectedPaths，Psyber 绝不可直读）
    └── notes/
        └── <id>.md              # 用户随手记 / 日记 / 私人清单（默认完全隐身，可单篇开启 visible_title: true）
```

> **私藏匣（Collections）存储**：用户从聊天或架子收藏的「原话 / 分享卡快照 / 图片 / 架子批注（及未来语音条、作品）」带消息锚点与结构化元数据，存于 SQLite `user_collections` 表（独立于记忆索引，绝不向 Psyber 暴露工具或上下文，支持导出为 Markdown/JSON）。

### 2.1 轻量 Markdown Frontmatter 约定（宽容解析，绝不强校验报错）

`desk/`、`private/` 与 `user_drawer/notes/` 中的 `.md` 文件均可使用极薄 YAML Frontmatter；**任何无 Frontmatter 的普通 `.md` 文件均完全合法且宽容读取**（标题回退取首个 `# ` 标题或去后缀文件名）：

```yaml
---
title: 周末想做的三件事
kind: checklist          # note（默认：随手记/日记）| checklist（便利贴/轻清单）
author: user             # user | resident（原始创建者，缺省按来源或默认推断）
contributors:            # 参与编辑者集合（单人如 [user]，双方都编辑过自动合并为 [user, resident] 即共创）
  - user
pinned: true             # 仅 desk/ 生效：true 时在书桌顶部置顶并进入 Psyber <desk> 常驻轻摘要
visible_title: false     # 仅 user_drawer/ 生效：默认 false 完全隐身；true 时 Psyber 仅可见标题并可发起查阅请求
hidden: false            # 仅 private/ 生效：默认 false 露标题；true（或位于 _hidden/）时连标题也隐藏
images:                  # 可选：附带图片，复用 media/<hash>
  - "media:sha256..."
unlock_at: 2027-03-01    # 可选（Phase 3 时间胶囊）：YYYY-MM-DD 或 ISO 时间，未拆封前呈火漆信封态、不剧透正文
unsealed_at: 2027-03-01T08:00:00Z # 可选：点击拆封火漆后自动写入，保留「已拆封时间胶囊」纪念标
created: 2026-12-09T21:30:00+08:00
updated: 2026-12-09T21:35:00+08:00
---
- [ ] 去拿快递
- [ ] 给阳台的薄荷换土
- [x] 买全麦吐司
```

- **便利贴勾选语法**：采用标准 Markdown `- [ ] ` / `- [x] `。用户在前端勾选即原地更新对应行并刷新 `updated`；Psyber 通过 `fs_read(space="desk")` 即可天然读懂并（在合适时）用 `fs_edit` 互动。
- **时间胶囊三态与防剧透护栏（Phase 3）**：
  - 支持在「书桌」或「我的抽屉」给任意随手记/信件设置 `unlock_at`（`YYYY-MM-DD` 按本机当日 `00:00` 计，或完整 ISO 时间戳），服务端结合 `Clock.now()` 计算 `capsuleState`:
    - `none`：普通纸页（未设置 `unlock_at`）；
    - `sealed`：已设 `unlock_at`、尚无 `unsealed_at` 且 `now < unlockAt`（封存中）；
    - `ready`：已设 `unlock_at`、尚无 `unsealed_at` 且 `now >= unlockAt`（已到期，等待点击火漆拆封）；
    - `unsealed`：已写入 `unsealed_at`（已拆封，恢复正常正文阅读并在纸眉留一行纪念标）。
  - 凡处于 `sealed` 或 `ready` 的时间胶囊：列表摘要 `excerpt` 置空不剧透；`GET /api/v1/desk/file` 与 `GET /api/v1/drawer/mine/notes/:id` 默认返回 `content: ""`；Dynamic Tail `<desk>` 与 `DeskCard` 仅客观提示胶囊封存/到期日期而不泄正文；未拆封的抽屉胶囊禁止触发 `share-once` 意外泄出正文。
  - 用户点击火漆拆封（到期拆封或主动确认提前拆封）调用 `POST /api/v1/desk/unseal` 或 `POST /api/v1/drawer/mine/notes/:id/unseal`，服务端写入 `unsealed_at` 并返回完整正文；**拆封书桌胶囊不改变 `contributors` 共创归属**。在抽屉与书桌间移动胶囊时，无损保留 `unlock_at` 与 `unsealed_at`。

### 2.2 历史 `private/*.sealed` 一次性平滑迁移

服务启动初始化 `SpaceStore`（或首次访问 `private/`）时：
1. 扫描 `<dataDir>/private/*.sealed`；
2. 用既有 `instanceId` + `psyber-sealed-v1` 算法解封校验 `sha256`，保留原 `title`、`createdAt`、`updatedAt` 写出为同名 `<id>.md`（头部附极薄 `title`/`created`/`updated` Frontmatter，原子落盘）；
3. 确认新 `.md` 落盘且校验无误后，将原 `.sealed` 移至 `<dataDir>/backups/legacy-sealed/` 留底备份（不直接硬删防意外），日志记一行提示；
4. 若某 `.sealed` 解封失败，保留原文件不动并打告警日志，绝不阻塞启动。

### 2.3 三道零污染隔离红线

1. **绝不混入 `memory/` 与其 Git/索引**：`desk/`、`private/`、`user_drawer/` 与 `user_collections` 永远不进入 `memory/.git`、`card_index`、`card_fts`、`card_embeddings`、`recall_traces`、`memory_mcp`。
2. **用户抽屉硬拦截**：`<dataDir>/user_drawer` 必须列入 `server/src/extensions/bash.ts` 与 `fs_tools.ts` 的 `protectedPaths`（与 `memory/`、`credentials.json`、`psyber.sqlite` 同级），同时在 `bash.ts` 的字面敏感路径拦截中新增 `user_drawer`；Psyber 任何 `bash` / `fs_*` 调用触碰 `user_drawer` 一律硬拦截。
3. **本机数据主权兜底**：取消 App 内强拆 Psyber 抽屉按钮后，用户换机备份的数据主权仍由 CLI `psyber export` 保障（`--include-private` 导出整份 `<dataDir>` 留作迁移，不涉及 App 内日常偷看）。

---

## 3. 统一文件工具协议（取代 `drawer_read` / `drawer_write`）

**废弃并移除**旧专用工具 `drawer_read` / `drawer_write`，统一收敛到 `fs_*` 工具族（高频 `fs_read` / `fs_write` / `fs_edit` 与 `share` 位于 Tier 1，低频清单/搬移 `fs_list` / `fs_move` 位于 Tier 3）：

### 3.1 `fs_*` 空间参数 `space` 与工具清单

| 工具名 | 安全级 | 关键参数 | 行为与守卫规程 |
| :--- | :--- | :--- | :--- |
| **`fs_list`** *(新增)* | `auto` | `space?: "desk" \| "private"`（默认 `"desk"`）, `path?: string` | 列出 `desk/` 或 `private/` 下的目录树与文件摘要（相对路径、类型、`title`、大小、`updatedAt`，上限 200 条）；不支持列出 `host` 全盘（本机其他目录仍走 `bash` 审批）与 `user_drawer`。 |
| **`fs_read`** *(升级)* | `guarded` | `path: string`, `space?: "desk" \| "private" \| "host"`（默认 `"desk"`）, `offset?`, `limit?` | `space="desk"` 解析到 `<dataDir>/desk/`（免审）；`space="private"` 解析到 `<dataDir>/private/`（免审）；绝对路径或 `~/` 或 `space="host"` 按既有 `allowedDirs`/审批守卫处理。**严禁读取 `user_drawer/`、`memory/` 与敏感路径**。 |
| **`fs_write`** *(升级)* | `guarded` | `path: string`, `content: string`, `space?: "desk" \| "private" \| "host"`（默认 `"desk"`）, `pinned?: boolean`, `kind?: "note" \| "checklist"` | 同上空间路由。`desk/` 与 `private/` 内免审；**强制前置 `detectSecrets` 明文凭证拦截**；在 `space="desk"` 下传 `pinned: true`（或 `kind`）时服务端自动补全/合并极薄 YAML Frontmatter 粘成书桌置顶便利贴；返回值首行**显式回显落盘空间**（如 `已粘到【共享书桌置顶便利贴 desk/】...`、`已写入【共享书桌 desk/】...` 或 `已写入【私密抽屉 private/】...`），防模型写错空间不自知。 |
| **`fs_edit`** *(升级)* | `guarded` | `path: string`, `old_string: string`, `new_string: string`, `space?: "desk" \| "private" \| "host"`（默认 `"desk"`） | 同上空间路由与回显；Psyber 在 `private/` 中首次获得局部精确编辑能力。 |
| **`fs_move`** *(新增)* | `guarded` | `from_space: "desk" \| "private"`, `from_path: string`, `to_space: "desk" \| "private"`, `to_path: string`, `overwrite?: boolean`（默认 `false`） | 在共享书桌与 Psyber 抽屉间移动或重命名文件（如将私密草稿搬上书桌永久共享，或把桌上**自己单独所有**的笔记收回抽屉）；**`desk → private` 强制校验归属，若目标属于用户或属于双方共创则硬拦截拒绝**；禁止触碰 `host` / `user_drawer` / `memory`；目标已存在且 `overwrite=false` 时拒写防覆盖。 |

> **防误写与脱敏双铁律**：
> 1. **防路径混淆**：当 `space` 为 `"desk"` 或 `"private"` 时，硬拦截绝对路径、以 `~/` 开头、含 `..` 或 `\0`，且当 `space="desk"` 时若 `path` 以 `private/` 开头则主动拒写并提示：`若要写入私密抽屉请设置 space: "private"`（反向同理），根治手滑泄密。
> 2. **聊天手账脱敏（`space === "private"`）**：在 `DirectEngine` 聚合聊天时间线手账折卡与 `metadata.journalSteps` 时，凡涉及 `space: "private"` 的 `fs_list`/`fs_read`/`fs_write`/`fs_edit`（及 `fs_move` 的 `private` 端路径），归入 `drawer` 分类并强制脱敏文案（如 `翻看了自己的抽屉` / `往抽屉里写了一点东西`），**绝不暴露私密路径、标题、参数或正文**。
> 3. **共享书桌直出 `DeskCard`（`space === "desk"`）**：凡在 `chat` 或非静默 `wake` 轮中成功执行 `fs_write(space="desk")`、`fs_edit(space="desk")` 或 `fs_move(to_space="desk")`，服务端将该操作记录至该轮助手消息的 `metadata.deskCards[]` 并实时广播 SSE `turn.desk_card` 与 `desk.updated`（同轮同路径去重，单轮最多直出 5 张，超出折叠为「以及其余 N 个书桌文件」）。客户端在聊天流中直接将其渲染为可点开阅读的暖纸书桌卡，不再隐藏于灰色工具手账里。

### 3.2 `share`（Tier 1）与双向抽屉请求工具（Tier 3）

| 工具名 | 安全级 | 关键参数 | 行为规程 |
| :--- | :--- | :--- | :--- |
| **`share`** *(升级)* | `auto` | `from_private_path?: string`, `title?: string`, `content?: string`, `note?: string` | **一次性会话级分享卡**：若提供 `from_private_path`，服务端读取 `<dataDir>/private/<path>` 正文与标题打包为折叠 `ShareCard`（原件仍留在 `private/`，绝不复制到 `desk/`）；亦兼容直接传 `title` + `content` 的临时一次性递纸。用户首次点开展开触发 `share.opened` 回执。 |
| **`drawer_list_user`** *(新增)* | `auto` | 无 | 仅列出 `<dataDir>/user_drawer/notes/` 中用户**显式标记 `visible_title: true`** 的条目清单（返回 `id`、`title`、`updatedAt`、以及当前是否已有 `pending` 请求；**绝不返回正文、绝不返回未露标题的条目或私藏匣**）。 |
| **`drawer_request_access`** *(新增)* | `auto` | `note_id: string`, `reason?: string` | Psyber 向用户发起查阅请求：校验目标存在且 `visible_title: true`、同条目无重复 `pending` 请求 → 写入 `drawer_access_requests (requester='resident', target_owner='user', status='pending')` 并广播 SSE `drawer.request.updated`（前端在聊天/抽屉展示轻量请求卡）。 |
| **`drawer_respond_request`** *(新增)* | `guarded` | `request_id: string`, `decision: "approve_once" \| "move_to_desk" \| "decline"`, `reply_note?: string` | Psyber 响应用户对其抽屉发来的 `pending` 请求：<br>• `approve_once`：读取对应 `private/` 文件并在本轮自动挂出一张一次性 `ShareCard`（原件留抽屉）；<br>• `move_to_desk`：将对应 `private/` 文件移动至 `desk/`（永久共享并在本轮直出 `DeskCard`）；<br>• `decline`：更新请求状态为 `declined`（不泄露任何正文）。 |

---

## 4. 双向查阅请求状态机与 Dynamic Tail 注入

### 4.1 SQLite Schema 扩展（Migration v11）

```sql
-- 1. 用户私密私藏匣（仅用户访问，严禁暴露给 Psyber 或记忆索引）
CREATE TABLE user_collections (
  id                TEXT PRIMARY KEY,          -- ULID
  kind              TEXT NOT NULL,             -- quote | share | image | hub_note | voice | artwork
  title             TEXT,                      -- 可选短标题
  excerpt           TEXT NOT NULL DEFAULT '',  -- 原话正文 / 摘要文本
  note              TEXT NOT NULL DEFAULT '',  -- 用户随手加的“为什么存它”批注
  media_hash        TEXT,                      -- 关联 media/ SHA-256（图片/未来语音与作品）
  source_event_id   TEXT,                      -- 聊天原消息锚点（支持点击跳回上下文）
  source_session_id TEXT,
  source_hub_item_id TEXT,                     -- 架子原作品锚点（kind='hub_note' 时）
  source_author     TEXT,                      -- resident | user
  source_created_at INTEGER,                   -- 原内容发生时间
  tags              TEXT NOT NULL DEFAULT '[]',-- JSON 字符串数组（轻量标签）
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX idx_user_collections_kind_created ON user_collections(kind, created_at DESC);

-- 2. 双向抽屉查阅请求表
CREATE TABLE drawer_access_requests (
  id              TEXT PRIMARY KEY,            -- ULID
  requester       TEXT NOT NULL,               -- user | resident
  target_owner    TEXT NOT NULL,               -- resident | user（必与 requester 互斥）
  target_id       TEXT NOT NULL,               -- private/ 相对路径 或 user_drawer noteId
  target_title    TEXT NOT NULL,
  reason          TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'pending', -- pending | approved_once | moved_to_desk | declined | cancelled
  share_event_id  TEXT,                        -- approve_once 生成的一次性分享卡 event.id
  desk_path       TEXT,                        -- move_to_desk 落盘的 desk/ 相对路径
  reply_note      TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL,
  decided_at      INTEGER
);
CREATE INDEX idx_drawer_req_status ON drawer_access_requests(target_owner, status, created_at DESC);
```

### 4.2 状态流转约束

- `pending` → `approved_once`（对方同意「给看这一次」：发一次性分享卡，原件留在原抽屉）
- `pending` → `moved_to_desk`（对方同意「搬上书桌」：文件移至 `desk/` 永久共享）
- `pending` → `declined`（对方婉拒，不强迫、不泄露正文）
- `pending` → `cancelled`（发起方撤回尚未处理的请求）
- 同一 `(requester, target_owner, target_id)` 同时至多允许 1 条 `pending` 请求（防连点刷屏）；终态不可逆改。

### 4.3 Dynamic Tail 客观注入（严守「系统只报事实，不代写判断」）

仅在 `chat` / `wake` 轮的 `<runtime_context>` 动态尾巴中按需注入，无内容时完全省略（零 Token 浪费）：

1. **`<desk>`（书桌余光与新变动）**：
   - 追踪用户对 `desk/` 的最近写入/编辑/拆封/搬入时间戳（`task_cursors['desk:user_touched']`，覆盖用户共写 resident 条目与非 `.md` 桌角文件，并向下兼容 `author === "user"` 的 `updatedAt`）与服务端游标 `task_cursors['desk_seen_at']`；
   - 仅当存在**用户新放上/修改的书桌条目**（最多 5 条 `.md` + 最多 3 条非 `.md` 文件）或**置顶便利贴**（`pinned: true`，最多 5 条，标注粘贴作者，总预算 ≤ 700 字）时注入；
   - 正常非静默轮结束后推进 `desk_seen_at` 至本轮展示的最高时间戳，避免重复刷屏；未读用户变动亦同步喂入 Pulse `pendingRelationSignals`；
   - 末尾客观提示：`书桌全文可用 fs_read(space="desk", path=...) 查看，写随笔或便利贴用 fs_write/fs_edit(space="desk", ...)。`
2. **`<events_notice>` 扩展客观通知**：
   - 用户发起查阅请求：`系统事实：<userLabel>请求查看你抽屉里的「<title>」（request_id=<id>[，附言：…]），你可用 drawer_respond_request 决定给看这一次、搬上书桌或婉拒。`（保持在待处理列表直至 Psyber 处理或用户撤回，单次注入最多 5 条 `pending` 请求，并同步喂入 Pulse `pendingRelationSignals`）；
   - 用户决定 Psyber 的查阅请求：`系统事实：<userLabel>对你查阅「<title>」的请求选择了「已搬上书桌（desk/<path>）」/「先不给看」`（`approve_once` 直接作为带 `userShare` 的分享卡消息送入对话流）；
   - 用户抽屉新露出标题：当用户将抽屉笔记设为 `visible_title: true` 或更新此类笔记（`updatedAt > task_cursors['user_drawer_titles_seen_at']`）时，仅以标题清单形式注入单行客观提示（严禁泄漏正文与未开放标题条目），非静默轮后推进 `user_drawer_titles_seen_at`，并同步喂入 Pulse `pendingRelationSignals`。

---

## 5. REST API 与 SSE 契约（挂载于 `/api/v1/desk/*` 与 `/api/v1/drawer/*`）

全部端点复用统一 Bearer 鉴权与 `{ error: { code, message } }` 错误格式。

### 5.1 共享书桌（`/api/v1/desk/*`）

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /api/v1/desk` | 汇总书桌全景：返回 `{ items, files, doorNotes, unseenCount }`。<br>• `items`：`desk/` 下的 `.md`/`.markdown` 暖纸条目（含 `path`, `title`, `kind`, `author`, `pinned`, `excerpt`, `checklistSummary?: { done, total }`, `images`, `createdAt`, `updatedAt`, `hasUnreadUpdate?`，按 `pinned DESC, updatedAt DESC` 排序）；<br>• `files`：`desk/` 下非 Markdown 文件（图片直接可预览，其余归「桌角文件」区，含 `path`, `name`, `mimeType`, `size`, `updatedAt`, `hasUnreadUpdate?`）；<br>• `doorNotes`：近期 `events(kind='door_note')` 投影（默认最近 30 条，支持 `?doorLimit=N`，带已读/拆阅态）；<br>• `unseenCount`：当前来自 Psyber 且用户尚未点开查看的书桌更新数（用户读取/编辑/拆封/删除/移出或调 `POST /api/v1/desk/seen` 自动消标）。 |
| `POST /api/v1/desk/seen` | 显式标记书桌未看更新已读：`{ path?: string, all?: boolean }` → 清除对应路径（或全部）未看标记并广播 SSE `desk.updated { action: "seen", path? }`。 |
| `GET /api/v1/desk/file?path=<relPath>` | 读取书桌单个文本/Markdown 文件全文（含解析后的 frontmatter 与正文；默认自动清除该路径未看标记并广播 `seen`，`HEAD` 或 `?peek=1` 只读预览不消标；二进制或超 2 MB 文本安全返回 `isBinary: true` 且 `content: ""`/`raw: ""` 防乱码，超 2 MB 文本额外带 `tooLargeForPreview: true`，Markdown 仍从文件头解析归属/置顶/胶囊元数据；原字节流统一走 `GET /api/v1/desk/raw?path=<relPath>`）。 |
| `GET /api/v1/desk/raw?path=<relPath>` | 拉取书桌任意原文件字节流（含完整 MIME 映射：图片/SVG/HTML/XML/CSV/PDF/EPUB/音视频/代码/Office 等，文本类响应带 `charset=utf-8`；支持 `HEAD` 与 `?peek=1` 只读预览不消未看标记，如聊天 `DeskCard` 图片缩略图；返回 `ETag` 并校验 `If-Range`，支持单段 HTTP `Range` 分片流式响应（合法 `bytes=a-b`/`a-`/`-n`，非 `bytes` 单位或多段 `Range` 按 RFC 9110 忽略并返 `200`，非法单段如 `bytes=-`/`bytes=-0` 或 0 字节 `Range` 返回 `416` 且不消未看标记）与 `Accept-Ranges: bytes` 供音视频拖动播放；超 20 MB 返回 `413 FILE_TOO_LARGE`；对 `.html`/`.htm`/`.xml`/`.xhtml`/`.svg` 下发严格离线沙盒 `Content-Security-Policy`（含 `sandbox` 隔离同源，SVG 禁用脚本）与 `X-Content-Type-Options: nosniff` 防跨站脚本；未拆封胶囊返回 `409 CAPSULE_SEALED`）。 |
| `POST /api/v1/desk/notes` | 用户在书桌新建一条随手记或便利贴：`{ title?, kind?: "note" \| "checklist", content, pinned?, images?, unlockAt? }` → 生成安全文件名落盘 `<dataDir>/desk/`，广播 SSE `desk.updated`。 |
| `PATCH /api/v1/desk/file` | 用户更新书桌 Markdown 条目：`{ path, title?, content?, kind?, pinned?, images?, unlockAt? }`（支持快捷勾选便利贴项；`unlockAt: null` 可清除胶囊日期），更新 `updated` 并广播 `desk.updated`。 |
| `POST /api/v1/desk/unseal` | 拆封书桌时间胶囊：`{ path }` → 写入 `unsealed_at`（**不改变 `contributors` 归属**），广播 SSE `desk.updated`，返回包含完整正文的 `item`。 |
| `DELETE /api/v1/desk/file?path=<relPath>` | 删除书桌条目（先移至系统废纸篓或 `.trash/` 可逆留底），广播 `desk.updated`。 |
| `POST /api/v1/desk/move-to-drawer` | 用户将书桌某条**自己单独所有**的 `.md`/`.markdown` 收回到「我的抽屉」：`{ path }` → 校验归属（对方创建或双方共创一律返回 `403 DESK_OWNERSHIP_FORBIDDEN`）→ 原子移入 `<dataDir>/user_drawer/notes/` 并重置 `visible_title: false`，广播 `desk.updated` 与 `drawer.updated`。 |

### 5.2 双向抽屉（`/api/v1/drawer/*`）

#### 我的抽屉 · 随手记/日记/私人清单（`/api/v1/drawer/mine/*`）

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /api/v1/drawer/mine/notes` | 列举 `<dataDir>/user_drawer/notes/` 条目摘要（支持 `?kind=note\|checklist&q=` 筛选，按 `updatedAt DESC`）。 |
| `GET /api/v1/drawer/mine/notes/:id` | 读取单篇用户抽屉笔记全文。 |
| `POST /api/v1/drawer/mine/notes` | 新建笔记：`{ title?, kind?, content, visibleTitle?: false, images?, unlockAt? }` → 落盘 `<dataDir>/user_drawer/notes/<id>.md`，广播 `drawer.updated`。 |
| `PATCH /api/v1/drawer/mine/notes/:id` | 编辑正文、标题、勾选清单项、或切换 `visibleTitle`（「藏深处」↔「露标题」），广播 `drawer.updated`。 |
| `DELETE /api/v1/drawer/mine/notes/:id` | 删除该篇（同时自动 `cancelled` 关联的 `pending` 请求），广播 `drawer.updated`。 |
| `POST /api/v1/drawer/mine/notes/:id/unseal` | 拆封抽屉时间胶囊：写入 `unsealed_at`，广播 SSE `drawer.updated`，返回包含完整正文的 `item`。 |
| `POST /api/v1/drawer/mine/notes/:id/move-to-desk` | **永久共享**：原子移动至 `<dataDir>/desk/`（自动带上 `author: user`，保留 `images`/`unlock_at`/`unsealed_at`），广播 `desk.updated` 与 `drawer.updated`。 |
| `POST /api/v1/drawer/mine/notes/:id/share-once` | **一次性递阅**：将正文作为一次性用户分享卡发送至当前聊天（支持可选 `{ message?, clientMessageId }`，原件保留在 `user_drawer/`；门关闭时作为门缝纸条落盘不唤醒）。 |

#### 我的抽屉 · 私藏匣（`/api/v1/drawer/mine/collections/*`）

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /api/v1/drawer/mine/collections` | 分页/筛选拉取用户私藏（`?kind=quote\|share\|image\|hub_note\|voice\|artwork&q=&limit=50&before=`）。 |
| `POST /api/v1/drawer/mine/collections` | 一键收藏：`{ kind, title?, excerpt?, note?, mediaHash?, sourceEventId?, sourceHubItemId?, sourceAuthor?, sourceCreatedAt?, tags? }`（支持按 `sourceEventId + kind` 软去重提示），广播 `drawer.updated`。 |
| `PATCH /api/v1/drawer/mine/collections/:id` | 修改收藏批注 `note`、标题或标签。 |
| `DELETE /api/v1/drawer/mine/collections/:id` | 移除单条收藏。 |

#### TA 的抽屉与双向查阅请求（`/api/v1/drawer/resident` & `/api/v1/drawer/requests/*`）

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /api/v1/drawer/resident` | 列举 Psyber `<dataDir>/private/` 中**非隐藏**条目的标题清单（返回 `path`, `title`, `createdAt`, `updatedAt`, `pendingRequestId?`，**绝不返回正文**）。*(兼容期 `GET /api/v1/drawer` 可映射至本接口；旧强拆端点 `POST /api/v1/drawer/:id/open` 正式退役返回 `410 GONE` 并提示改用查阅请求。)* |
| `GET /api/v1/drawer/requests` | 列举双向查阅请求列表（含 `incoming` 发给用户的请求与 `outgoing` 用户发给 Psyber 的请求，默认返回全部 `pending` + 最近 20 条已处理记录）。 |
| `POST /api/v1/drawer/requests` | 用户向 Psyber 发起查阅请求：`{ targetPath, reason? }` → 校验目标存在且非隐藏 → 写 `pending` 请求并广播 `drawer.request.updated`。 |
| `POST /api/v1/drawer/requests/:id/decide` | 用户回应 Psyber 发来的查阅请求：`{ decision: "approve_once" \| "move_to_desk" \| "decline", replyNote? }`：<br>• `approve_once`：将用户笔记以一次性分享卡送入当前对话（原件留 `user_drawer/`）；<br>• `move_to_desk`：将笔记移入 `<dataDir>/desk/` 永久共享并通知 Psyber；<br>• `decline`：礼貌拒绝并写入客观事件通知 Psyber。 |
| `POST /api/v1/drawer/requests/:id/cancel` | 用户撤回自己发出的 `pending` 请求。 |

### 5.3 新增 SSE 实时事件

- `turn.desk_card`：`{ turnId, card: { path, title, action: "created" | "updated" | "moved", excerpt?, kind?, isMarkdown, mimeType?, size? } }` — Psyber 当轮写入/更新/搬上书桌时即时推流渲染书桌卡（非 Markdown 文件亦自动带上 `mimeType`/`size`，HTML/SVG 尝试提取 `<title>`，CSV/TSV 附带行列摘要）；
- `desk.updated`：`{ action, path? }` — 书桌文件变更（任意端写入、编辑、勾选、移入/移出、删除），驱动多端书桌页刷新；
- `drawer.updated`：`{ scope: "mine" | "resident" | "collections", id? }` — 抽屉目录/私藏变更；
- `drawer.request.updated`：`{ request }` — 双向查阅请求新建、同意、搬上桌、拒绝或撤回，驱动请求徽标与卡片即时同步。

---

## 6. Flutter 客户端体验与导航布局（`app/lib/features/space/`）

### 6.1 左侧边栏统一四空间导航

收拢原本零散藏在设置页的「上锁抽屉」，侧边栏主导航收敛为清爽的四项：
1. **聊天**（客厅 / 对话流）
2. **书桌**（共享桌面，带新物微弱暖点提示）
3. **抽屉**（顶部轻量分段切换：**「我的抽屉」** 默认激活 · **「TA 的抽屉」**，有待回应请求时显温柔徽标）
4. **架子**（书影音共享柜）

### 6.2 关键界面交互

- **「书桌」页**：
  - 顶部极简「写一张」按钮（快捷切「随手记 / 便利贴清单」）；
  - 置顶区：可直接在卡片上点选勾选框的暖色**便利贴清单**；
  - 纸面流：双方放在 `desk/` 的随手记/草稿/图片暖纸卡片（标清柔和的作者角标，支持点开阅读/编辑/「收进我的抽屉」）；
  - 桌角折叠区：**「门缝纸条」**（近期塞过的纸条合集）与 **「桌角文件」**（非 Markdown 文件的轻量文件条，可预览文本）。
- **「我的抽屉」页**：
  - 顶部轻量分段：**随手记**（流式纸感时间线，短写即随手记、长写即日记，含私人清单）· **私藏匣**（按原话/分享卡/图片/批注轻筛选，点击原话可跳回原对话位置）；
  - 单篇笔记详情页右下角两个极简动作：**「摆上书桌」**（永久共享）与 **「递给 TA 看一次」**（一次性分享卡），以及顶部一个安静的小锁图标切换「藏深处 / 露标题」。
- **「TA 的抽屉」页**：
  - 展示 Psyber 抽屉中露标题的火漆暖纸清单（无任何强拆按钮）；
  - 每条右侧展示 **「请求看看」**（附可选一句悄悄话）或 **「等待 TA 回应 · 撤回」**；
  - 上方如有 Psyber 向用户发来的查阅请求，显示温柔请求卡，提供三个一键决定：**「给 TA 看这一次」 / 「摆上书桌」 / 「先不给看」**。
- **聊天流增强**：
  - 气泡长按 / 悬停操作菜单新增 **「收进我的抽屉」**（一键入私藏匣，可顺手补一句批注）；
  - Psyber 写入 `desk/` 时，助手消息旁直接展示暖纸 **「书桌卡（`DeskCard`）」**（点开预览全文或直达书桌）；
  - 双方递出的一次性抽屉分享卡均渲染为暖纸折叠 **「分享卡（`ShareCard`）」**（注明「来自抽屉 · 本次递阅」）。

---

## 7. 分期落地切片与验收矩阵

遵循「先跑通最小闭环、再逐片打磨」原则，分为 3 个独立可验证切片：

### Phase 1 · 核心底座与「书桌 + 我的抽屉 + `fs_*` 统一」（首要闭环）
- **后端**：
  - SQLite Migration v11（`user_collections` + `drawer_access_requests`）；
  - 历史 `private/*.sealed` 启动平滑迁移；
  - `bash.ts` & `fs_tools.ts` 保护红线纳入 `user_drawer/`；`fs_read`/`fs_write`/`fs_edit` 升级支持 `space: "desk" | "private" | "host"` + 新增 `fs_list`/`fs_move`，移除旧 `drawer_read`/`drawer_write`；
  - `DirectEngine` 落地 `space="private"` 手账脱敏、`space="desk"` 直出 `DeskCard`（`turn.desk_card`）及 Dynamic Tail `<desk>` 轻量注入；
  - `space_routes.ts` 落地 `/api/v1/desk/*` 与 `/api/v1/drawer/mine/*`（含随手记/清单/私藏匣/搬上桌/一次性递阅）；
- **提示词**：同步修订 `prompts/main.md`（空间边界与 `fs_*` / `share` / 抽屉协作指引）与 `Spec 01`；
- **客户端**：侧边栏新增「书桌」「抽屉」，落地书桌暖纸页（含便利贴勾选、门缝纸条汇总、桌角文件）、我的抽屉（随手记流 + 私藏匣 + 聊天一键收藏）与聊天流 `DeskCard`。

### Phase 2 · 双向对称查阅请求与「TA 的抽屉」升级
- **后端**：
  - 退役 `POST /api/v1/drawer/:id/open`（返 `410 GONE`），上线 `GET /api/v1/drawer/resident` 与 `/api/v1/drawer/requests/*`；
  - 注册 Tier 3 `drawer_list_user` / `drawer_request_access` / `drawer_respond_request` 与升级 `share(from_private_path)`；
  - `<events_notice>` 接入双向请求与处理结果的客观通知；
- **客户端**：落地「TA 的抽屉」露标题清单 + 「请求看看」流程、双方待处理请求卡（「给看这一次 / 摆上书桌 / 先不给看」）、以及笔记「藏深处 / 露标题」开关；移除设置页旧强拆抽屉入口。

### Phase 3 · 时间胶囊火漆仪式、笔记插图与私藏匣媒体渲染
- **时间胶囊（`unlock_at` + `unsealed_at`）**：书桌与我的抽屉均支持设定未来拆封日期；未到期呈火漆信封封存态（列表/详情/`<desk>`/`DeskCard` 全链路防剧透），到期亮起暖金「可拆封」火漆，点开触发火漆印章拆封动效并落盘 `unsealed_at`（未到期亦提供二次确认「提前拆封」避免锁死）；
- **笔记插图、正文图文混排与私藏匣媒体**：复用 `POST /api/v1/media` 与 `media:<sha256>`，既支持 Frontmatter `images: ["media:<sha256>"]` 画廊附件，也支持在书桌/抽屉 `.md` 正文中直接内联 `![说明](media:<sha256>)` 或 `[image:media:<sha256>(|说明)?]` 渲染为图文混排暖纸插画（支持点击全屏灯箱与保存/私藏，底部画廊自动去重正文已嵌图，列表摘要自动清洗为 `[插画]`/`[图：说明]`，且受 `media_cleanup` GC Roots 持久保护）；私藏匣卡片支持渲染 `image` / `artwork` 缩略图并无缝预留 `voice` 音频条展示。

### Phase 4 · 多类型书桌文件直接分享与预览（两步落地）
- **第一步（纯 Flutter 跨端零依赖渲染 + Markdown 富块补齐）**：
  - `RichMessageText` 补齐 **GFM Markdown 表格**与**任务勾选列表（`- [ ]` / `- [x]`）**（书桌详情支持正文中直接点击勾选落盘）；
  - 统一多类型文件预览路由（`desk_file_preview.dart`）：支持 **CSV/TSV 交互暖纸表格**（排序/筛选/源码切换）、**图片缩放与保存/复制**、**代码与 JSON 暖纸轻量高亮**（行号/软换行/JSON 格式化与折叠树）、以及**未知/二进制文件信息卡**（彻底消灭乱码，提供保存/打开，`.epub` 专属一键「收到书架去读」直连 `importHubBook`）；
  - 聊天流 `DeskCard` 与书桌文件树按文件类型展示专属图标、类型徽标及栅格图缩略图。
- **第二步（原生受控沙盒预览与音视频内嵌播放）**：
  - 通过 `psyber/file_preview` 原生桥接（macOS `WKWebView`/`PDFKit`/`QLPreviewPanel`/`NSWorkspace`；iOS `WKWebView`/`PDFKit`/`QLPreviewController`），为 **`.html`/`.htm`** 与 **`.svg`** 提供零外网严格沙盒离线快照内联预览 + 一键拉起交互式原生预览窗，为 **`.pdf`** 提供首页快照与原生 `PDFKit` 多页翻阅，为未知格式提供系统 QuickLook / 系统应用打开；
  - 书桌内音频（`.mp3`/`.m4a`/`.wav`/`.aac`/`.ogg`/`.flac`）复用 `VoiceBridge` 内嵌暖纸播放卡，视频（`.mp4`/`.mov`/`.webm`/`.m4v`）复用原生 `AVKit` 播放器。

### 离线验收门槛
- [ ] **物理隔离单测**：`fs_*` 与 `bash` 任何相对路径、符号链接、绝对路径触碰 `user_drawer/`、`memory/`、`credentials.json` 100% 硬拦截；`space="desk"` 写 `private/...` 路径被防呆拒写；
- [ ] **脱敏与直出测试**：`space="private"` 工具调用在聊天 `journalSteps` 与 SSE 中零正文/路径泄露；`space="desk"` 写入/编辑/搬上桌稳定产出 `turn.desk_card` 与 `metadata.deskCards[]`；
- [ ] **书桌动态注入测试**：用户在 `desk/` 新增随手记或置顶便利贴 → 下轮 `<desk>` 准确透出且非静默轮结束后推进 `desk_seen_at` 不重复刷屏；
- [ ] **双向对称请求测试**：旧 `/drawer/:id/open` 返回 `410`；用户未设 `visible_title: true` 的笔记对 `drawer_list_user` 完全不可见；双向 `approve_once`（一次性分享卡、原件留抽屉）/ `move_to_desk`（永久移入书桌）/ `decline` 全路径幂等防重；
- [ ] **历史迁移测试**：含旧 `.sealed` 的测试目录启动后无损迁出 `.md` 且原 `.sealed` 备份留底，重跑幂等；
- [ ] **Flutter Widget 测试**：四空间导航、便利贴勾选、一键收进私藏匣、`DeskCard` 展开与双向请求卡全绿。
