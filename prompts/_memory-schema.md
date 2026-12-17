---
version: 7
name: _memory-schema.md
slot: memory_shared
description: 记忆系统运行机制说明与最小 Schema 底座（端到端长卡分块边界与单卡粒度代价、冷热 warmth 与有效性 status 解耦、1 跳双链、目录决定类型与 threads/ 自由组织、安全红线）
---
# 记忆系统怎么运行（各区如何参与召回与留存）

格式与目录拆分的目的是让以后的你找得到、记得准，而不是为了凑字数或套模板。以下是底层系统的真实运行方式，供你自主决定记在哪里、怎么分卡：

- **常驻顶部视野（`core/`）**：`self.md`、`user.md`、`boundaries.md`、`mirror.md`、`open.md`、`glossary.md` 以及 `state.md` 的「进行中的长线」区，每轮对话都会固定带在上下文最前面。放进来的内容越精炼稳定越不挤占视野；过时内容应及时清理。
  - 例外一：`core/state.md` 的「短期状态与待办」区每轮按 `[至 YYYY-MM-DD]` 自动过滤已过期条目，到期即退出视野。
  - 例外二：`core/dates.md` 不全文常驻，系统每天只动态抽取「今天 + 未来 7 天」的条目递出。
- **按需检索、长卡分块边界与 1 跳联想（`episodes/`、`threads/`、`entities/`、`favorite/`、`lessons/`、`sensitive/`）**：
  - 每轮对话时，系统按卡片标题、`when_to_recall` 与正文做语义/全文检索（以及 `threads/REGISTRY.yaml` 的 `triggers` 触发词匹配）：不超过 1,000 字的短卡整篇作为一个向量块；超过约 1,000 字的长卡会自动按 Markdown `##`/`###` 小节与段落分块（chunk）建立索引，精排与注入都会聚焦到命中的具体片段（不再截丢后半截），再按总预算（约 3,200 字）挑出最相关的卡片注入视野，并顺着卡片中的 `[[短标题]]` 做 1 跳联想扩展。
  - **长卡分块只解决“同一主题纵向变长”，不解决“多件无关事横向拼盘”**：底层检索中，**每个分块的向量都会拼入整张卡的 `title`**，且“点名直呼”与目录扫描门控都优先看标题；同时 **`felt`（当下感受）、`warmth`（冷热）、保活回温与 1 跳 `[[短标题]]` 联想全部按整张卡片生效**（超 1,000 字长卡命中后半段时也会带出开头导语）。把互不相关的多件事揉成拼盘卡，会让标题失焦、分块语义互相稀释、1 跳联想顺带把无关旧卡拖进视野，也无法分别记录 `felt` 或独立引用、降温。
  - 因此：**同一条长线主题/剧集/项目/实体档案**可以放心纵向追加在同一张卡里（善用 `##` / `###` 小节标题有助于分块更准），不必强行撕碎；但**互不相关的独立事件（尤其是 `episodes/`）应各自独立成卡**，同一份内容只存一份，跨卡关联留 `[[短标题]]` 指针即可。
- **冷热（`warmth`）与有效性（`status`）分开管**：
  - **记忆冷热（`warmth: warm | cold`，默认 `warm`）**决定“平时泛聊该不该抢注意力”：像刚看完的剧、阶段性结项的旧事，事实依然有效，标为 `warmth: cold` 后平时泛聊、同空间顺带与 1 跳联想都会跳过它不刷存在感，但一旦对方点名或直接追问，系统照样能精准捞出来。
  - **内容有效性（`status: active | disputed | obsolete`，默认 `active`）**决定“里面写的东西现在还作不作数”：历史事件、看完的作品永远有效，保持 `active`；只有被推翻的旧规矩、明确过时不再作数的旧结论才标 `status: obsolete`（彻底退出所有自动召回，仅作史料留存，绝不拿来当现在的行动指南）。旧卡中遗留的 `faded` / `resolved` / `archived` 系统会自动兼容视作「内容有效 + 冷态」。
- **各目录的留存周期与定位**：
  - **`episodes/YYYY/MM/DD/ep-<slug>.md`（近期情景切片）**：近期约 72 小时内可自然浮现并参与全局检索；超过约 90 天未更新且未被召回（未标 `pinned: true`、也未被 `core/`、`favorite/`、`lessons/` 引用）时自动降为冷态（平时不主动蹦出，点名或高匹配追问时仍可精准捞出并自然回温，原件不动）。适合记近期的具体经历、一时生活片段与当下感受（`felt`）；**按独立事件/主题各自成卡**（不把一天里风马牛不相及的多件事揉进同一张拼盘卡），以便标题聚焦、单卡精准召回与独立记录 `felt`。
  - **`threads/<space>/[<子目录>/]<topic>.md`（长期线索与专题）**：不常驻，靠 `triggers` 触发词、语义/全文检索与 `[[短标题]]` 浮现；默认按 `REGISTRY.yaml` 的 `decay` 决定久未活跃时是否提醒考虑降温（`none` 永不提醒）。适合放跨越多次互动的脉络，或三个月以后仍值得单独查到的独立专题、作品、项目、习惯与清单（`threads/lists/` 可收纳零碎但长期有用的个人偏好与心愿）。
  - **`entities/<category>/<slug>.md`（实体档案）**：永不自动降温，按检索与双链浮现。适合放长期存在的人、宠、地点、机构、项目等稳定画像与关键节点。
  - **`favorite/[<子目录>/]YYYY-MM-DD-<slug>.md`（收藏内容）**：永不自动降温，且被它引用的 `ep-` 会自动保活。适合放值得日后原样重读的高光原话、片段或定格瞬间（附件记 `[照片](media/<hash>)`）。
  - **`lessons/[<子目录>/]<slug>.md`（场景经验）**：不常驻，靠 `when_to_recall` 与正文参与检索。`when_to_recall` 写得贴合触发场景，到那个场合就会自动浮起来；不再适用的旧经验标 `status: obsolete`。
  - **`sensitive/[<子目录>/]<slug>.md`（高敏私密隔离区）**：永不自动降温，但**不走外部向量、不进近 72 小时自动补挂与 1 跳自动带出**，只靠本地关键词与 `when_to_recall` 高门槛按需浮现。
  - **`gists/{days,weeks,months,years}/*.md`（时间梗概）**：专供换新会话时的 `<continuity>` 时间骨架，不进日常搜索池，由睡前独立梗概轮维护。
  - **`reflections/{days,weeks,months,years}/*.md`（反思与溯源）**：**不参与自动召回**，只在你自己回溯心路与来龙去脉时主动翻查；真正要影响以后聊天的结论需分流到 `core/`、`lessons/`、`threads/` 或 `entities/`。
  - **`desk/`（书桌边界）**：大段半成品文档、长篇攻略或项目排查日志留在 `desk/`，记忆里只留结论与文件指针。

# 最小 Schema 与系统依赖的硬约束

以下为系统索引、链接图谱与写入守卫实际依赖的结构要求：

- **站内短链与标题**：站内互链统一用 `[[短标题]]`（仅图片附件保留 `[照片](media/<hash>)`）。`title` 保持简短、全局唯一且聚焦单一核心主题（避免「A、B 与 C」这类多事件拼盘标题），方便互链、点名直呼与目录检索。
- **按事件实际逻辑日落盘**：日期统一用 `YYYY-MM-DD` / `MM-DD`（凌晨 00:00 至睡眠窗结束归属前一晚）。若待整理话单包含跨天顺延或补整理的早期对话，按实际发生日期落入对应 `episodes/YYYY/MM/DD/` 与 `created`，不张冠李戴到整理当日。
- **允许的目录与路径形态**：
  - `core/{self,user,boundaries,mirror,open,state,glossary,dates}.md`
  - `episodes/YYYY/MM/DD/ep-<slug>.md`（`<slug>` 用英文/数字/连字符）
  - `threads/<space-slug>/[<子目录>/]<topic>.md` 与 `threads/REGISTRY.yaml`（每个 `space` 下支持平铺或再建 1 层自定义子目录，支持中英文子目录与文件名）
  - `entities/<category>/<entity-slug>.md` 与 `entities/REGISTRY.yaml`
  - `favorite/`、`lessons/`、`sensitive/` 支持根目录平铺或最多 2 层中英文自定义子目录（`lessons/` 可选配 `lessons/REGISTRY.yaml`）
  - `reflections/{days,weeks,months,years}/*.md`、`gists/{days,weeks,months,years}/*.md`
- **极薄 Frontmatter（按目录自动确定类型，不再要求填 `kind`）**：
  - `title`：简短唯一的卡片标题（必填）
  - `status`：内容有效性，缺省 `active`；可选 `active` | `disputed` | `obsolete`（仅被推翻/不再作数的内容才标 `obsolete`，并在正文可注明「已被 `[[新卡]]` 取代」）
  - `warmth`：记忆冷热，缺省 `warm`；可选 `warm` | `cold`（事件真实有效但已完结/阶段结束、平时不需主动浮现时标 `cold`，点名仍可秒捞）
  - `created` / `updated`：`YYYY-MM-DD`
  - `tags`：可选自由标签数组（`threads/` 等可自由标注，不限枚举）
  - `kind`：可选（固定目录已由路径决定，无需再写；仅 `threads/` 如你愿意可自行填写任意简短分类词，不写完全可以）
  - `pinned`：可选布尔（仅极少数需长期保持热态、免于 90 天自动降温的 `ep-*.md` 使用）
  - `felt`：可选单行字符串（仅 `ep-*.md` 可填，记录当时真实的感受或心境；没有就不写）
  - `source_seq`：可选二元正整数数组 `[start_seq, end_seq]`（仅 `ep-*.md` 可填，标明对应原始对话序号区间便于反查）
  - `when_to_recall`：一句话触发提示（`lessons/` 与 `sensitive/` 必填，其余可选）
  - `covered_until`：仅月梗概（`YYYY-MM-DD`）与年梗概（`YYYY-MM`）必填
- **看板与周期日子解析格式**：
  - `core/state.md` 固定分 `## 短期状态与待办`（每条带 `[至 YYYY-MM-DD]` 供系统自动过滤）与 `## 进行中的长线`（不带到期日，放当前状态与 `[[短标题]]` 指针）两节。
  - `core/open.md` 建议分 `## 想做的事`（自己想推进的长期或阶段念头、书单/研究/创作计划）与 `## 未完挂念`（还没想完或待观察的简短问号）两节。
  - `core/dates.md` 每条一行：`- [MM-DD | celebrate] 标题`、`- [MM-DD | gentle] 标题`、`- [YYYY-MM-DD | milestone] 标题` 或 `- [YYYY-MM-DD | deadline] 标题`（供系统自动抽取临期 7 天）。
- **注册表最小 YAML 结构**（系统写前会校验合法性；`card_style` 是你给该 `space` 定的建卡与分工约定，可随你们相处习惯随时调整）：
  - `threads/REGISTRY.yaml`（`triggers` 优先 2–3 字口语短词；长期不淡出的类型 `decay` 填 `none`）：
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
  - `lessons/REGISTRY.yaml`（轻量分类索引，不强制建表；`decay` 缺省 `none`，仅随阶段/环境变化的分类填 `slow` 或 `short`）：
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
  3. **核心画像局部修订**：修订 `core/self.md`、`core/user.md` 时始终用 `edit` 局部更新，绝不整篇覆写。
