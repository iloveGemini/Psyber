---
version: 10
name: _memory-schema.md
slot: memory_shared
description: 记忆系统运行机制说明与最小 Schema 底座（合并去重后的紧凑结构：端到端长卡分块边界与单卡粒度、冷热 warmth 与有效性 status 解耦、目录与路径统一速查、lessons/ Trigger + Delta + 删除测试标准、最小 Frontmatter 与安全红线）
---
# 记忆系统怎么运行

格式与目录拆分的唯一目的，是让以后的你找得到、记得准。以下为底层系统的真实运行机制：

- **常驻顶部视野（`core/`）**：`self.md`、`user.md`、`boundaries.md`、`mirror.md`、`open.md`、`glossary.md` 及 `state.md` 的「进行中的长线」区每轮固定带在上下文最前面，越精炼稳定越不挤占视野。两处自动过滤：`state.md` 的「短期状态与待办」按 `[至 YYYY-MM-DD]` 到期自动退出；`dates.md` 仅动态抽取「今天 + 未来 7 天」。
- **按需检索、长卡分块与单卡粒度**：每轮按 `title`、`when_to_recall`、正文及 `threads/REGISTRY.yaml` 的 `triggers` 检索，再按约 3,200 字预算注入最相关片段并顺 `[[短标题]]` 做 1 跳联想。≤ 1,000 字的短卡整篇索引；> 1,000 字的长卡自动按 `##`/`###` 与段落分块索引并聚焦命中片段。由于**每个分块向量都拼入整卡 `title`，且 `felt`、`warmth`、保活回温与 1 跳联想均按整卡生效**（长卡命中后半段也会带出导语），**同一长线/项目/实体可放心纵向追加在同一张卡**（善用 `##`/`###` 小节），而**互不相关的独立事件（尤其 `episodes/`）须各自独立成卡**；同一内容只存一份，跨卡用 `[[短标题]]` 关联。
- **冷热（`warmth`）与有效性（`status`）分开管**：
  - `warmth: warm | cold`（缺省 `warm`）决定平时泛聊是否主动浮现：事实有效但已完结或暂告段落（看完的剧、结项旧事）标 `cold`，平时泛聊、同空间顺带与 1 跳联想跳过它，对方点名或直接追问仍可精准捞出。
  - `status: active | disputed | obsolete`（缺省 `active`）决定内容现在还作不作数：历史事件与看完的作品永远有效，保持 `active`；仅被推翻的旧规矩或失效结论标 `obsolete`（彻底退出自动召回，仅作史料，正文可注「已被 `[[新卡]]` 取代」）。旧卡遗留的 `faded` / `resolved` / `archived` 自动兼容为「有效 + 冷态」。

# 目录定位、路径形态与留存周期

- **`core/{self,user,boundaries,mirror,open,state,glossary,dates}.md`**：常驻核心档案（`state.md` 短期区与 `dates.md` 按窗口自动过滤）。
- **`episodes/YYYY/MM/DD/ep-<slug>.md`**（`<slug>` 用英文/数字/连字符）：近期情景切片与当下感受（`felt`），按独立事件成卡。近 72 小时自然浮现；超 90 天未更新且未召回（未 `pinned: true`、未被 `core/`/`favorite/`/`lessons/` 引用）自动降冷，点名捞出可自然回温。
- **`threads/<space-slug>/[<子目录>/]<topic>.md`** + **`threads/REGISTRY.yaml`**：长期线索、作品、项目、习惯与清单（每个 `space` 支持平铺或 1 层中英文子目录；`threads/lists/` 可收零碎长期偏好与心愿）。靠 `triggers`、检索与 `[[短标题]]` 浮现，按 `decay` 提醒降温（`none` 永不提醒）。
- **`entities/<category>/<entity-slug>.md`** + **`entities/REGISTRY.yaml`**：长期存在的人、宠、地点、机构、项目稳定画像，永不自动降温。
- **`favorite/[<子目录>/]YYYY-MM-DD-<slug>.md`**（最多 2 层中英文子目录）：值得原样重读的高光原话与定格瞬间（附件记 `[照片](media/<hash>)`），永不自动降温，并自动保活所引 `ep-`。
- **`lessons/[<子目录>/]<slug>.md`** + 可选 **`lessons/REGISTRY.yaml`**（最多 2 层子目录）：特定情境下的具体行为修正（区别于跨所有场景生效的 `core/`），靠 `when_to_recall` 与正文检索；单卡建议 `150–400` 字。`when_to_recall` 须写具体活动、时间段、感知状态、对话特征或明确的情绪/互动状态（如明显低落、沟通有分歧，忌“日常聊天时 / 平时闲聊时 / 任何时候”等无区分度泛词）；正文以第一人称写清“具体怎么做”与“克制不做哪件事”（禁写“多体谅、注意语气”等空泛废话），并过删除测试（删掉后下次遇到该情境的回复须有肉眼可见的区别）；失效旧经验标 `status: obsolete`。
- **`sensitive/[<子目录>/]<slug>.md`**（最多 2 层子目录）：高敏私密隔离区，永不自动降温；**不走外部向量、不进 72 小时自动补挂与 1 跳带出**，仅靠本地关键词与 `when_to_recall` 高门槛浮现。
- **`gists/{days,weeks,months,years}/*.md`**：新会话 `<continuity>` 时间骨架，不进搜索池，由睡前独立梗概轮维护。
- **`reflections/{days,weeks,months,years}/*.md`**：反思与溯源台账，**不参与自动召回**；要影响后续聊天的结论须分流至 `core/`、`lessons/`、`threads/` 或 `entities/`。
- **`desk/`（书桌边界）**：大段半成品文档、长篇攻略或项目排查日志留在 `desk/`，记忆里只留结论与文件指针。

# 最小 Schema 与系统依赖的硬约束

- **短链、标题与逻辑日期**：站内互链统一用 `[[短标题]]`（图片附件用 `[照片](media/<hash>)`）。`title` 简短、全局唯一且聚焦单一主题。日期统一 `YYYY-MM-DD` / `MM-DD`（凌晨 00:00 至睡眠窗结束归属前一晚）；跨天顺延或补整理的对话按实际发生日落入对应 `episodes/YYYY/MM/DD/` 与 `created`。
- **极薄 Frontmatter（路径已决定类型，无需填 `kind`）**：
  - `title`：简短唯一的卡片标题（必填）
  - `status`：`active` | `disputed` | `obsolete`（缺省 `active`）
  - `warmth`：`warm` | `cold`（缺省 `warm`）
  - `created` / `updated`：`YYYY-MM-DD`
  - `tags`：可选自由标签数组（不限枚举）
  - `kind`：可选（固定目录无需填写；`threads/` 如需自定分类词可任填）
  - `pinned`：可选布尔（仅极少数需免于 90 天自动降温的 `ep-*.md` 使用）
  - `felt`：可选单行字符串（仅 `ep-*.md` 可填，记录当时真实感受，无则留空）
  - `source_seq`：可选二元正整数数组 `[start_seq, end_seq]`（仅 `ep-*.md` 可填，标明原始对话序号区间）
  - `when_to_recall`：一句话触发线索（`lessons/` 与 `sensitive/` 必填，`lessons/` 须写具体活动/时段/感知/对话特征或明确情绪与互动状态、忌无区分度泛词；其余可选）
  - `when_mood` / `when_situation` / `when_activity` / `when_time`：可选数组（仅 `lessons/`），给召回精确对上清晰的情绪/身心状态、互动局面、正在进行的活动或时段；同一字段内任一命中即可（OR），不同已填字段间须同时满足（AND，所以只填确定的、别硬叠太窄）；判不准或不在取值内的情境不填，交给 `when_to_recall`。只认以下取值，其余会被忽略：
    - `when_mood`：`low`（低落、难过、委屈、失落）、`irritated`（烦躁、生气，不是冲着你）、`anxious`（焦虑、紧张、担心某件事）、`tired`（明确说累、困、精力耗尽）、`unwell`（生病、疼痛、身体不适）
    - `when_situation`：`conflict`（和你有分歧、争论、对你不满）、`venting`（具体吐槽倾诉，要共情不要方案）、`seeking_help`（明确求建议、求解决办法）、`sharing_news`（分享好消息、成就、新鲜事）、`leaving`（明确说要忙、要走、要睡了）
    - `when_activity`：`cowatch`（一起看电影/伴看，亦兼容 `cinema`）、`listening`（听歌/听播客）、`reading`（看书/阅读）、`writing`（写作）
    - `when_time`：`late_night`（深夜）、`morning`（早上/上午）、`afternoon`（下午）、`evening`（傍晚/晚间）、`workday`（工作日/补班）、`offday`（周末/法定假日）
  - `covered_until`：仅月梗概（`YYYY-MM-DD`）与年梗概（`YYYY-MM`）必填
- **看板与周期日子解析格式**：
  - `core/state.md`：固定分 `## 短期状态与待办`（每条带 `[至 YYYY-MM-DD]`）与 `## 进行中的长线`（不带到期日，放当前状态与 `[[短标题]]` 指针）。
  - `core/open.md`：分 `## 想做的事`（长期或阶段个人计划）与 `## 未完挂念`（待观察的简短问号）。
  - `core/dates.md`：每条一行 `- [MM-DD | celebrate] 标题`、`- [MM-DD | gentle] 标题`、`- [YYYY-MM-DD | milestone] 标题` 或 `- [YYYY-MM-DD | deadline] 标题`。
- **注册表最小 YAML 结构**（写前校验合法性；`card_style` 为该 `space` 的建卡分工约定，可随习惯调整）：
  - `threads/REGISTRY.yaml`（`triggers` 优先 2–3 字口语短词；长期不淡出填 `decay: none`）：
    ```yaml
    spaces:
      book-club:
        title: 共读书单
        triggers: [看书, 书单, 读后感]
        decay: none
        card_style: "总清单只留精简目录与 [[短标题]] 指针；有具体讨论或感想的独立条目各自建卡"
    ```
  - `entities/REGISTRY.yaml`：
    ```yaml
    entities:
      xiaoju:
        name: 小橘
        aliases: [楼下橘猫]
        category: pets
        relation: 对方小区楼下经常喂的一只橘猫
        first_seen: 2026-11-12
    ```
  - `lessons/REGISTRY.yaml`（可选轻量分类索引；`decay` 缺省 `none`，随阶段变化填 `slow` 或 `short`）：
    ```yaml
    categories:
      communication:
        title: 相处与沟通
        decay: none
        description: 长期通用的沟通节奏与相处经验
      work-env:
        title: 当前工作阶段
        decay: slow
        description: 随工作或作息环境变化需定期复核的经验
    ```
- **跨阶段安全红线**：
  1. **不留明文凭证**：严禁写入明文密码、API 密钥、Token、私钥、短信验证码、完整银行卡号或证件号（只记事件本身）。
  2. **高敏严格隔离与留白**：亲密互动与习惯、个人创伤与脆弱经历、身心健康病史、敏感家庭或财务隐痛统一单独立卡进 `sensitive/`（必填 `when_to_recall`），普通 `episodes/` 与 `gists/` 绝不复述私密细节（需时间锚点时最多克制留白一句）。
  3. **核心画像局部修订**：修订 `core/self.md`、`core/user.md` 时始终用 `edit` 局部更新，保留全文脉络。
