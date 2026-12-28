# Psyber 记忆系统契约（MEMORY）

> **版本**：v1.1（2026-12-07，精简必填 `kind` 并放宽 `threads/` 2 层子目录与自由分类；解耦内容有效性 `status: active|disputed|obsolete` 与记忆冷热 `warmth: warm|cold`，历史 `faded`/`resolved`/`archived` 与 90 天软淡出 `episodes/` 统一归入冷态支持点名秒捞；升级端到端 Markdown 结构化 Chunk 分块检索）
> **核心理念**：记忆不是通用客观知识库，而是**为人与 AI 的真实互动服务的活代码库**；`memory/` 中的一切皆由 AI 自己记录、双方相处演化而来。

## 1. 双层真相切分与配置层隔离

| 层级 | 载体 | 存储内容 | 修改方式 |
| :--- | :--- | :--- | :--- |
| **原始账本 + 派生索引** | SQLite (`psyber.sqlite`) | `events`（只追加对话、具身表达与系统事件）、`event_fts`（历史原文回查全文索引）、`media_assets`、`stickers`、`activity_sessions`、`perception_events`、`card_index`（卡片元信息缓存）、`card_embeddings`（分模型向量缓存）、`card_fts`（FTS5 全文）、`card_links`（`[[短标题]]` 与相对路径双向链接缓存）、`recall_traces`、`recall_logs`、`recall_feedback`、`recall_mistakes`、`task_cursors` | 系统程序确定性维护；除 `events`、`recall_feedback`、`recall_mistakes`、`media_assets` 与 `perception_events` 账本外，其余索引表随时可删可全量重建 |
| **记忆卡片唯一真相** | 磁盘 Markdown (`memory/`) | 常驻成果（`core/`）、情景切片（`episodes/`）、四层时间梗概（`gists/`）、深度反思（`reflections/`）、跨天内容线（`threads/`）、有条件经验（`lessons/`）、实体档案（`entities/`）、逐字原话收藏（`favorite/`）、高敏私密记忆隔离区（`sensitive/`） | 由主 AI 通过原生 5 文件工具直接读写（冷写整理轮含批量写卡辅助工具 `write_episodes`，出差互斥模式下可经外部 `memory_mcp` 受控读写），每次整理任务结束及主对话当轮即时写卡自动 `git commit` 留痕 |
| **用户自定义系统提示词** | 配置文件 (`config.json`) | 用户显式设定的偏好与约定注入槽（`userPrompt`，独立于 `memory/`，含版本与日期标注及近 5 版发送历史） | 由用户在设置中维护，不混入 AI 自主书写的 `memory/` 记忆库 |

- **零双写漂移**：系统绝不在 SQLite 维护另一份需要强双向同步的记忆正文；只要 `memory/` 下文件被 `write`/`edit`（或用户在磁盘外部修改），按文件 `mtime/hash` 增量刷新 `card_index`、`card_fts` 与 `card_embeddings`。
- **多模态与大产物分离**：观影抽帧、互发表情、轻量生图/生视频的二进制资产全部落盘在 `<dataDir>/media/`（SHA-256 寻址）并记在 `events.metadata` 中；Markdown 记忆卡片仅写第一人称文字感受与 `[照片](media/<hash>)` 引用。
- **源头凭证脱敏与记忆写盘防线（`core/redact.ts`）**：高置信度结构化凭证（厂商前缀 API Key / Token、PEM 私钥块、带账密 URL、JWT、Bearer/Basic 认证头、高熵密钥配置键值）在进入持久化存储前统一拦截处理——① 用户发送/编辑的消息当轮在内存中保留明文给主对话模型（便于即时排障），但写入 `events`、进入召回检索查询（`recall_traces` / 外部向量与决策接口）与附件摘要前立即脱敏；② AI 回复与思考落盘、附件摘要（`digest`）、导入/回放（`replay`）、静默整理喂稿及所有外部读取工具（`bash`、`fs_*`、`web_fetch`、外部 `mcp.*`、`memory_history`）返回结果一律立即替换为可读占位符 `[已隐藏:<类别>]`；③ `memory/` 的 `write`/`edit` 落盘前硬拦截疑似明文凭证并返回可读原因，由 Psyber 以第一人称改写为不含明文的事实描述后再保存（绝不静默篡改其正文）。

## 2. 目录结构、链接引用与 `REGISTRY.yaml`

### 2.1 职责单一目录结构

```text
memory/
├── core/                         # 核心档案区（前 7 项常驻前缀；dates.md 每日动态抽取未来 7 天）
│   ├── self.md                   # 我是谁（frontmatter 含 name / pronoun）
│   ├── user.md                   # 关于她/他（初始化写入 pronoun 与「关于她/他」标题；frontmatter 含 name / pronoun）
│   ├── boundaries.md             # 双方处出来的相处边界（双向、可随磨合调整；高敏雷区只写脱敏提示+短链）
│   ├── mirror.md                 # 极度克制的全局自我提醒（单条 ≤ 80 字，不挂溯源尾巴）
│   ├── open.md                   # 未完挂念与自己想做的事（分 `## 想做的事` 与 `## 未完挂念` 两段；闭环即删）
│   ├── state.md                  # 近期短期状态（每条带 [至 YYYY-MM-DD]，恢复/过期即删）与长线指针
│   ├── glossary.md               # 双方专属暗语、外号、内部梗与小仪式（极薄常驻 ≤ 600 字，每条一行）
│   └── dates.md                  # 周期纪念日、生日、忌日与重大里程碑（不全文常驻；系统每日动态抽取今天+未来7天注入）
├── episodes/                     # 情景记忆切片树（仅放一事一卡 ep-*.md）
│   └── 2026/10/11/               # 日期两位补零（01..31）；无互动的日子不建目录
│       └── ep-myths.md           # 情景片段（一事一卡、建议 150–350 字，软上限 400 字，用 [[短标题]] 串专卡）
├── gists/                        # 四层时间梗概（独立纯净梗概轮维护，不挂 [[短标题]]）
│   ├── days/2026-10-11.md        # 日梗概（150–250 字，硬上限 300 字；绝不复述 sensitive/ 细节）
│   ├── weeks/2026-W41.md         # 周梗概（硬上限 500 字）
│   ├── months/2026-10.md         # 月梗概（硬上限 800 字，必填 covered_until）
│   └── years/2026.md             # 年梗概（硬上限 1200 字，必填 covered_until）
├── reflections/                  # 深度反思与溯源台账（不参与自动召回）
│   ├── days/2026-10-11-rhythm.md # 日反思（心路历程、参考依据与分流去向）
│   └── weeks/2026-W41-review.md  # 周反思（跨天规律与长期认知分流）
├── threads/                      # 跨天延续的内容线与手账（原 activities/，不常驻；lists/ 豁免双次成林）
│   ├── REGISTRY.yaml             # 内容线注册表（新建前必查重）
│   ├── lists/                    # 个人心愿单、口味忌口与一次性作品随手记（豁免双次成林）
│   └── bedtime-stories/
│       └── greek-myths.md
├── lessons/                      # 有使用条件限制的沉淀经验（平铺或最多 2 层子文件夹；按场景触发、不常驻）
│   ├── REGISTRY.yaml             # 轻量分类索引（记录类别说明与可选阶段性复核周期 decay）
│   └── late-night-no-guess.md
├── entities/                     # 实体档案（人、地方、机构、反复讨论的项目等）
│   ├── REGISTRY.yaml             # 实体注册表（新建前必查重）
│   └── projects/
│       └── psyche.md
├── favorite/                     # 逐字原话收藏（平铺或最多 2 层子文件夹；永不腐烂，配软水位提醒防囤粮）
│   └── 2026-10-13-memory-belongs-to-you.md
└── sensitive/                    # 双方共享的高敏私密记忆物理隔离区（平铺或最多 2 层子文件夹；必填 when_to_recall）
    └── health-allergies.md
```

### 2.2 存一份、用链接串起来 & 过程与成果分离

- **统一链接格式**：站内跨卡片引用统一使用双链短标题 `[[短标题]]`（兼容相对 `memory/` 根目录的标准 Markdown 链接如 `[希腊神话故事集](threads/bedtime-stories/greek-myths.md)`）；媒体附件固定使用相对路径引用（如 `[照片](media/<hash>)`），AI 看到 `[[短标题]]` 或相对路径即可直接 `read(path)` 展开。
- **情景切片瘦身（`ep-*.md`）**：已收进 `threads/`、`favorite/`、`entities/` 的长内容在 `ep-` 中只留一句钩子与链接；无专卡的一次性生活片段与当下感受留在 `ep-` 写具体。
- **反思闭环（`reflections/`）**：`reflections/{days,weeks,months,years}/*.md` 专门承载心路历程、参考依据与分流去向台账，其最终成果按作用范围以干净自然语言分流到三处（`core/` 正文不堆砌溯源链接）：
  1. **想明白了、全局适用** → 极简结论写入 `core/`（`self.md` / `user.md` / `boundaries.md` / `mirror.md`）；
  2. **想明白了、有使用场景限制** → 写入对应的 `threads/`、`entities/` 或 `lessons/`（必填 `when_to_recall`）；
  3. **还没想完 / 自己想做的事 / 待观察苗头** → 分别挂入 `core/open.md` 的 `## 想做的事` 或 `## 未完挂念`，独处或反思时对照推进，闭环后再迁移/清理（只读雷达不因跨周未提及将持续推进中的个人计划误判过时）。
- **四层时间梗概（`gists/` + `covered_until` + 独立纯净写作轮 `prompts/gist.md`）**：按「有内容的日子」建 `gists/days/YYYY-MM-DD.md`（硬上限 300 字）、ISO 周结束时汇总 `gists/weeks/YYYY-Www.md`（硬上限 500 字）、月末或水位触发时滚入 `gists/months/YYYY-MM.md`（硬上限 800 字，必填 `covered_until: YYYY-MM-DD`）与 `gists/years/YYYY.md`（硬上限 1200 字，必填 `covered_until: YYYY-MM`）；所有激活态梗概共享 **8,000 字**总预算（80% 即 6,400 字软水位提醒）。`<continuity>` 严格按「`年` + `未滚进年的月` + `未滚进月的周` + `未滚进周/月的天`」拼接，天然零重叠、零断层。
  - **分层职责与工具硬门禁（防流水账）**：梗概在独立纯净轮（仅 `<self>` + `prompts/gist.md`，隔离注册表与复杂 Schema）完成，写入时由工具执行硬字数与格式门禁（禁止 `[[短标题]]`、标题、列表与加粗）。日 = 会影响以后的一两件事 + 变化 + 悬而未决；周 = 仅看本周日梗概提炼主线与相处底色；月 = 优先看本月周梗概按几条线与关系走向整篇重写，不逐日排列；年 = 按阶段与转折组织。向上滚动是按上层职责整篇提炼重写，不是把下层逐日压短串联。

### 2.3 `threads/REGISTRY.yaml`、`entities/REGISTRY.yaml` 与 `lessons/REGISTRY.yaml` 契约

- **`threads/REGISTRY.yaml`**：召回引擎与整理任务数据驱动读取本文件，遵循「先查后建」「写前 YAML 校验」原则；`card_style` 是 Psyber 为该 `space` 定下的建卡粒度与总览/专卡分工约定，可随双方相处习惯与反馈随时演进，长期不淡出类型默认 `decay: none`。
- **`entities/REGISTRY.yaml`**：类别自由生长（`people`/`places`/`orgs`/`projects`……），同时满足「有实质联系、有具体内容、不同日期/会话出现两次以上或被亲口嘱咐记住」才建档。
- **`lessons/REGISTRY.yaml`**：极薄分类索引与宽松写前校验（仅校验合法 YAML 与 `categories` 映射及每项非空 `title`，可选 `decay: none | slow | short` 与 `description`）；不强制要求先建注册表才能写卡，显式标为 `short`（≥30 天）或 `slow`（≥90 天）的阶段性经验分类会在周反思只读雷达中提示久未活跃复核，缺省按 `none` 永不淡出。
- **`favorite/` 与 `sensitive/` 目录管理**：不配 `REGISTRY.yaml`，以磁盘真实目录为唯一真相，支持根目录平铺及最多 2 层自定义子文件夹（整理与反思轮由系统自动扫描现存子目录名供参考）；`favorite/` 另配可配置软水位提醒（`radar.favoriteMaxTotal` 默认 100、`radar.favoriteMaxPerFolder` 默认 30，`0` 禁用），超线绝不拒写，仅客观提示精选整理。

## 3. 卡片最小 Frontmatter 规范与生命周期

```yaml
---
title: 深夜聊天不瞎猜时间           # 简短标题（缺省取文件名）
status: active                    # 内容有效性：active | disputed | obsolete（仅被推翻/不再作数才标 obsolete；历史 faded/resolved/archived 兼容视作有效+冷态）
warmth: warm                      # 可选记忆冷热：warm（默认） | cold（有效但已完结/暂告段落，平时隐身、点名秒捞）
kind: movie                       # 可选：固定目录已由路径决定，无需填写；仅 threads/ 可按需自由设定简短分类词
pinned: true                      # 可选布尔：仅极少数需长期保持热态、免于 90 天自动降温的 ep-*.md 使用
felt: "一句话记录当时的真实感受"    # 可选单行字符串：仅 ep-*.md 使用，供近期上下文与梗概写作透出
source_seq: [101, 118]            # 可选二元正整数区间：仅 ep-*.md 使用，标记对应原始对话序号血缘
created: 2026-10-12
updated: 2026-10-13
when_to_recall: "半夜聊天、看到日期跳转或想关心对方困不困时"  # lessons/ 与 sensitive/ 必填，其他可选
date_kind: ordinary               # ordinary | celebrate | gentle | deadline
tags: [深夜, 时间]                 # 可选自由标签
source: live                      # live | import
---
```

| 目录 / 类型 | 衰减与冷热策略 | 消费方式 |
| :--- | :--- | :--- |
| `core/*` | 永不降温 | `self`/`user`/`boundaries`/`mirror`/`open`/`glossary` 与 `core/state.md` 长期主线常驻顶部系统前缀；`core/state.md` 的短期状态与待办每轮按 `[至 YYYY-MM-DD]` 过滤过期项后动态注入尾部 `<short_term_state>` 保缓存；`core/dates.md` 不全文常驻，每日动态筛选「今天 + 未来 7 天」注入 `<upcoming_dates>`（区分喜庆 `celebrate` / 敏感忌日 `gentle` / 里程碑 `milestone` / 一次性 `deadline`） |
| `gists/{days,weeks,months,years}/*.md` | 永不降温 | 专供 `<continuity>` 时间骨架，不进入日常 FTS5/向量检索池 |
| `episodes/YYYY/MM/DD/ep-*.md` | 索引层 90 天自动降温（`recall.episodeFadeDays`，`0` 禁用） | 参与全局检索与近 72h 闲聊补挂；未标 `pinned: true`、超 90 天无更新/未被召回且无 `core/`/`favorite/`/`lessons/` 有效入链时自动降为冷态（绝不改盘，平时泛聊/1 跳自动跳过；点名或高匹配追问时仍可精准捞出并自然回温） |
| `reflections/{days,weeks,months,years}/*.md` | 慢衰减 / 可追溯 | 不参与自动召回，供长期复盘与追溯心路 |
| `threads/*` · `lessons/*` · `entities/*` · `favorite/*` | `entities`/`favorite` 永不自动降温；`threads` 按 `REGISTRY.yaml` `decay`、`lessons` 仅对 `lessons/REGISTRY.yaml` 显式标注 `short`/`slow` 的阶段性分类经周反思只读雷达提示 | 按触发词、链接 `read`、`<lesson_situation>` 情境触发或语义/FTS5 检索按需浮现；其中 `lessons/` 默认走两段式 `hint_only`（`recall.lessons.deliveryMode`，实跑 `bun run eval:lesson-slots` 完成 §3.3 精确率 ≥ 0.9 验收后可切换 `hybrid`，并支持通过 `enabledMoods`/`enabledSituations` 填写达标枚举白名单，或退回 `legacy_dynamic`）：`hybrid` 下结构化槽位或显式活动高置信命中（`>= directPinThreshold`）静默固化进 Segment 2 `<pinned_lesson>`（每轮最多 2 张，UI/导出/原话检索严格隐藏），其余边界命中（及 `hint_only` 全部命中）在 Dynamic Tail 以极简 `<lesson_hints>` 索引行（≤ 4 条）提示并由 Psyber 按需主动 `read` 固化（≤ 1500 字免折叠，同会话已读/已固化排除、改写重提、换段清零，同情境累计 2 次未读进入 30m 退避）；`<lesson_situation>` 严格隔离只服务 `lessons/` 绝不抬升普通记忆 `needs_memory`；周反思纯本地扫描久未活跃的热态 `threads/` 与阶段性 `lessons/`（`short` ≥ 30d、`slow` ≥ 90d，豁免 `decay: none`/`thread:lists`）及 `lessons/` E0/E1/E2 卫生信号送入 `<memory_radar>` 由 Psyber 自主决定是否标为 `warmth: cold`（有效降温）或 `status: obsolete`（旧规废止）；`favorite/` 超软水位时仅作精选整理提醒，绝不拦截写入 |
| `sensitive/*` | 永不自动降温 | **高敏物理隔离区**：明文 Markdown 存于本机；**对外 `memory_mcp` 全工具默认硬屏蔽（大小写与多级 `./` 规范化防绕过）**；默认不发往外部 Embedding 接口与快脑体检雷达（`recall.sensitive.allowExternalEmbedding = false`），未配 Embedding 走全卡直扫时亦先经本地 FTS5 过滤绝不把未命中高敏卡标题外发给云端决策模型；仅走本地 FTS5 命中 + 高门槛精排（默认 `0.55`）按需浮现，严禁被近 72h 闲聊补挂与 1 跳双链自动带出；召回评测默认排除 |

## 4. 原生 5 文件工具沙箱（Tier 1 常驻核心）

`glob` / `grep` / `read` / `write` / `edit` 严格锁定在 `<dataDir>/memory/`：
- `core/self.md` 与 `core/user.md` 禁止 `write` 整篇覆写，必须 `edit` 局部修订；
- `episodes/` 写路径校验允许 `episodes/YYYY/MM/DD/ep-*.md`，时间梗概允许 `gists/{days,weeks,months,years}/*.md`，反思允许 `reflections/{days,weeks,months,years}/*.md`；`threads/` 支持 `threads/<space-slug>/<topic>.md` 及 `space` 下最多 1 层自定义子目录（`threads/<space-slug>/<subdir>/<topic>.md`）；
- `favorite/`、`lessons/`、`sensitive/` 支持根目录平铺及最多 2 层自定义子文件夹（支持中英文文件夹名，拦截隐藏点目录、空白/控制字符与越界路径）；
- `threads/REGISTRY.yaml` 与 `entities/REGISTRY.yaml` 写前严格校验 YAML Schema，`lessons/REGISTRY.yaml` 写前执行宽松 YAML 结构校验；
- 私密抽屉（Psyber `private/` 与用户 `user_drawer/`）及共享书桌（`desk/`）均与 `memory/` 物理隔离，绝不混入原生 5 记忆工具、Git 仓库或 SQLite 记忆索引（详见 [Spec 09](spec/09-desk-and-drawer.md)；`private/` 随 Spec 09 统一由 `fs_*` `space="private"` 访问并退役旧 `drawer_read`/`drawer_write`）。

## 5. 任务制第一人称写入、独立反思门控与极简 3 步召回

1. **高频整理（`daily_wrapup` / `bedtime`，聚焦事实与情景归档）**：
   - **换段结晶（`daily_wrapup`）**：按窗口预算分批排空未整理对话，只整理事实与归档：`episodes/YYYY/MM/DD/ep-*.md`、`threads/`、`entities/`、`favorite/`、`sensitive/`、`core/state.md`；本轮不写 `gists/`，也不做深度反思。
   - **每日睡前整理（`bedtime`）**：先排空剩余未整理对话并按需完成反思/雷达核实与看板对账，再进入独立纯净时间梗概轮写 `gists/days/YYYY-MM-DD.md`；系统报告当前时间梗概水位（8,000 字上限 / 80% 软提醒），由 AI 自主决定是否向上滚动至 `gists/weeks/`、`gists/months/` 或 `gists/years/` 并更新 `covered_until`。
   - **前置只读体检雷达（`memory/radar.ts`，严守 NG-2 绝不代写）**：在 `bedtime` Step 2 之前（当存在新增/改动卡片且配置了 `llm.slots.decision` 时）与 `reflect_weekly` 启动之前，若 `radar.enabled` 开启，系统以严格只读方式执行两路低成本扫描（其中 `reflect_weekly` 即使未配 `decision` 槽位也会纯本地执行 `threads/` 与阶段性 `lessons/` 久未活跃扫描）：① 把近期新卡摘要对照 `core/state.md` / `core/open.md` 活跃条目，并行判定 `board_obsolete` / `board_contradiction`；② 为新卡通过 `card_embeddings`（降级 FTS5）挑出相似历史旧卡，每对一次并行问 5 个结构化问题（`redundant`、`contradiction`、`obsolete`、`link`、`representation`，其中已有 `card_links` 双向连边自动跳过 `link`，并对历史 `ep-*.md` 屏蔽 `obsolete`/`merge` 护栏）。高置信度线索渲染为客观的 `<memory_radar>` 清单递给 Psyber 自主核实与处置（`bedtime` 含 `link` 补链提示，`reflect_weekly` 聚焦 `promote` / `contradiction` / `redundant` / `obsolete`）；高置信 `contradiction` / `promote` 线索同步作为参考上下文送入日/周反思门控综合判断。超时、异常或未配置时静默跳过，绝不阻塞整理或反思。
2. **独立深度反思（`reflect`，`bedtime` 后按 Git + Decision 门控按需触发）**：
   - **每日门控（`reflect_daily`）**：`bedtime` 完成后，对比 `memory/` 自上次日反思 commit 到 `HEAD` 的 Git 变更（忽略 `gists/`、`reflections/`、`core/state.md`）。无实质变更则 0 Token 跳过；有实质变更时交由决策槽位（`llm.slots.decision`，原生支持 Google `gemini-decision-1` 的 `POST /v1beta/decisions`，未配时自动降级至 `digest` / `memory_task` / `chat`）判断是否值得启动反思。
   - **周日门控（`reflect_weekly`）**：仅周日 `bedtime` 后额外对比自上周反思 commit 至今的 Git 变更（连同本周已写过的日反思 `reflections/days/*.md` 摘要一起送入决策模型），若新增内容已被日反思充分吸收且无跨天新规律则直接跳过。
   - **自主探索与分流**：反思一旦启动，AI 自主通过 `glob`/`grep`/`read` 扩大查证范围，心路历程写入 `reflections/{days,weeks}/*.md`，成果按作用范围分流至 `core/{self,user,boundaries,mirror,open}.md`、`lessons/`、`threads/` 或 `entities/`。
3. **极简 3 步召回 + 专名直通轨道、查询预处理（时间结构化过滤、三层停用词、回指/归责正则兜底）、长卡 Chunk 分块、冷卡点名直击、原话证据补充轨（`recall.verbatim`）、Decision 联合门控精排、1 跳双链早停扩展与全量可观测/错题快照回归**：
   - ① **专名直通与查询预处理（`memory/recall_query.ts`）**：先扫描 `entities/REGISTRY.yaml` 的实体本名与 `aliases`（单非 emoji 字符忽略、emoji 允许，ASCII 词边界校验），命中即走 `entity_direct` 轨道（豁免空档短路与 `needs_memory` 门控拒判，受本会话 2h 去重约束，最终「专名在前、记忆在后」并标注 `[专名直通]`）；其余查询过空档短路（豁免续接触发词与过去回指/归责线索）后，解析显式/相对时间表达式（前后各放宽 1 天）结构化收窄候选池（空窗或无过线命中自动回落全集）并剥离纯时间词；FTS5 查询侧采用三层停用词（通用虚词 + `core/self.md`/`core/user.md` 双方称呼 + 有效卡数 ≥10 时的高 DF ≥60% 词元，带安全退化链）；语义榜与 FTS5 榜通过纯函数 `fuseRankListsRrf` 按名次融合；命中明确过去回指或归责线索（如“上次/还记得/之前说过/你点的/下次不许/怪你”）时兜底放行低分 `needs_memory` 门控防漏判；拼装「当前一句 + 最近 N 轮对话」作为查询窗口与 `<resident_context>` 常驻摘要；
   - ② **端到端长卡 Chunk 分块**：短卡（≤ 1,000 字）单块缓存零膨胀；长卡（> 1,000 字）按 Markdown `##`/`###` 小节与段落分块（~700 字/块，带 ~100 字重叠与小节标题头，按 `chunk_hash` 增量缓存至 `card_embeddings`）。粗筛按卡归并取最高分块，精排直接把命中片段（配简短导语）送给裁判，最终注入超预算时优先聚焦展示导语 + 命中片段；
   - ③ **冷热分层（热卡常规召回 + 冷卡点名秒捞 + `obsolete` 彻底隔离）**：`status: obsolete` 彻底退出所有自动召回；有效冷卡（显式 `warmth: cold`、历史 `faded`/`resolved`/`archived` 及 >90 天软淡出 `episodes/`）跳过 `daily_recent`、`same_activity` 与 1 跳联想，但当本轮对话**标题直呼**或跨过更高精准语义/FTS 门槛时，进入独立点名通道并附 `[冷记忆]` 提示经精排确认后精准捞出；
   - ④ **原话证据补充轨（`memory/verbatim.ts` + `recall.verbatim`）**：弥补记忆卡片有损压缩遗漏的具体原话与“谁提的/谁做的”细小归属——排除当前会话且仅检索 `status = 'active'` 对话（严守删除与用户撤回不对称性并脱敏），采用三层借词策略（当前 `user` 词优先；借词时优先取紧邻上轮与本会话 `user` 共现词及近 2 轮 `user` 词，拦截 `assistant` 单方面低频比喻词污染），在 `event_fts` 执行低 DF 筛选（全库超 `maxDf` 时自动收窄至近 14 天局部低 DF 复查，且为近 7 天命中保留至多 2 个保底坑位），按命中发言方动态打包同会话 30 分钟内的「一问一答」微切片（命中 `assistant` 拼前 1 条 `user`，命中 `user` 拼后 1 条 `assistant`）；切片零额外往返并入当轮 `Decision` 并行精排（独立高门槛 `0.55`、高敏伤痛未主动提及一律判 `false`、**无 Decision 裁判或超时时严格不降级直塞**），单轮最多注入 2 条 / ≤ 450 字并走 2h 按 `seq` 去重与 `recall_traces` 留痕；
   - ⑤ **轻量 1 跳双链扩展 + 证据充分性早停**：若门控放行且 Top-5 尚有空位，从派生表 `card_links` 查锚点卡的双向 `[[短标题]]`/相对路径热态邻卡（排除冷卡与 `sensitive/`；无邻卡则 0 额外调用直接结束）；有邻卡时在严格预算内发起至多 1 次并行 `DecisionClient.decide` 判定 `evidence_sufficient` 与 `hop_neighbor_relevance`；
   - ⑥ **2h 本会话去重、预算截断与全量复盘留痕**：2h 本会话去重（续接触发词豁免）并按 3200 字符预算截断（原话切片使用独立 450 字预算）；每轮召回决策（`recalled` / `skipped_blank` / `skipped_gate` / `decision_timeout` / `empty_pool` / `filtered_out` 及门控分/过滤前候选）自动写入 `recall_logs`；用户对某轮标注 `noisy`/`missed` 时同步把当轮问句、近 4 轮上下文、卡片标题/摘要与记忆库 Git `HEAD` 冻结到 `recall_mistakes`（按 `(turn_id, card_path, verdict)` 去重），供 `recall_eval.ts` 的 `runMistakesRegression` 离线回归验错。
