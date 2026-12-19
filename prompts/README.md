# prompts/ · Psyber 第一人称提示词规范与原文

> **落点**：本目录（`prompts/`）位于仓库根目录，所有调用 LLM 的系统提示词、整理任务与复核模板统一收敛于此。
> **代码引用约定**：后端 `server/src/core/prompts.ts` 或 Direct Engine 通过 `readPrompt()` **读时现读，不缓存**；代码直接解析 YAML frontmatter 剥离元数据，纯净正文送入上下文引擎；热改提示词即刻生效，无需重启单进程服务。

---

## 1. 机制与设计规范

借鉴成熟数字生命架构实践，本目录遵循以下工程契约：

- **读时现读，不缓存**：由后端（`server/src/core/prompts.ts`）`readPrompt()` 实时读取并剥离 YAML frontmatter。修改 `.md` 文件在下一次对话/整理轮直接生效。
- **YAML Frontmatter 元数据**：每个 `.md` 头部维护 `version: N`、`name`、`slot` 与 `description`。解析时通过 `readPrompt()` 自动剥离 frontmatter，仅将纯净正文送入模型。
- **剥离 Frontmatter 即纯净送模正文**：所有 `.md` 正文必须是直接送给模型的纯净文本，禁止包含外部开发元说明、嵌套列表代码块等污染内容。
- **`<self>` 置顶与三层优先级结构**：`prompts/main.md` 绝不硬编码「我是谁」。Psyber 的自我定位、性格、称呼、审美与偏好全部收敛于磁盘 [`memory/core/self.md`](../docs/MEMORY.md)。`main.md` 采用三层结构：**① 身份与共同约定（`# 我是谁` + `# {{user_name}}是谁`，嵌入 `<self>` / `<user>` / `<user_prompt>`）→ ② 最高优先级 `# 不可逾越的底线`（不可覆盖）→ ③ `# 关于 Psyber 与默认指南`（不触碰底线时以两人磨合约定优先）**。
- **运行时微模板注入**：正文中统一使用**双花括号**占位符。`main.md` 通过 `renderPromptVariables()` 单遍安全代入（绝不对用户内容二次展开或触发 `{{> include}}`），且在创世未定名时自动回落至安全兜底值：
  - `main.md`：`{{self_profile}}`（`<self>`）、`{{user_profile}}`（`<user>`）、`{{user_name}}`（回落 `pronoun` → `TA`）、`{{user_pronoun}}`（回落 `TA`）、`{{service_device}}`（`config.serviceDevice` 或自动检测平台）、`{{user_prompt}}`（`config.userPrompt`，非空时包裹 `<user_prompt>`）
  - Dynamic Tail 与静默任务轮：`{{wakeReason}}`、`{{STAGE_RULES_BLOCK}}`、`{{TASK_SPECIFIC_BLOCK}}`、`{{SHARED_SCHEMA_BLOCK}}`、`{{REFLECT_SCOPE_BLOCK}}`、`{{card_id}}`、`{{item_id}}`、`{{FILTERED_ISSUES_JSON}}`

---

## 2. 提示词清单

| 提示词文件 | 逻辑槽位 / 轮次 | 载入位置 | 核心职责 |
| :--- | :--- | :--- | :--- |
| [`main.md`](main.md) | `chat` | Static Prefix（单遍代入变量） | 主对话 Static System Base Prompt（v29）：三层优先级结构（身份与约定 → 最高优先级不可逾越底线 → Psyber 默认指南、记忆机制与全量 Tier 1/2/3 工具说明，对齐 `share`/`fs_{read,write,edit}`/内置 `web_search` 进 Tier 1、`set_mood` 归 Tier 3、`door` 五态正式边界（`open`/`quiet`/`closed`/`cooling_off`/`departed`）、共享书桌与双向抽屉、`view_media` 复看原图/重听历史音频、`music_listen` 全曲/片段回溯聆听、`cinema.get_frame_at` 伴看历史帧与音频回溯、`generate_image`/`[image:media:<hash>]` 与正文可点链接 `https://` / `psyber://desk/<path>` / `psyber://hub/<id>` 说明） |
| [`tidy.md`](tidy.md) | `memory_task` | 静默整理轮写作阶段（阶段 A） | 静默记忆整理轮 Prompt（v20，系统第二人称派发、第一人称落笔）：以四个核心整理问题引导自主整理，区分 `warmth: cold`（降温）与 `status: obsolete`（废止） |
| [`gist.md`](gist.md) | `memory_task` | 睡前独立纯净时间梗概轮 | 独立时间梗概 Prompt（v4，系统第二人称派发、第一人称落笔）：仅携带 `<self>` + `gist.md`，完成日/周/月/年四层自然段压缩与 8000 字水位向上滚动，隔离注册表与复杂 Schema 污染 |
| [`_memory-schema.md`](_memory-schema.md) | `memory_shared` | 由 `tidy.md` / `reflect.md` 按需 `{{> ...}}` 引入 | 共享记忆机制与最小 Schema 底座（v7）：透明说明端到端长卡分块适用边界与单卡粒度代价（防多事件横向拼盘）、`core/open.md`（`## 想做的事` + `## 未完挂念`）两段格式、冷热 `warmth` 与有效性 `status` 解耦、目录决定类型（不再要求必填 `kind`）与 `threads/` 自由组织、1 跳双链与安全红线 |
| [`review.md`](review.md) | `memory_task` | 写后独立复核轮（阶段 B） | C2.7 写后独立复核 Prompt（v4，已接入）：全新无历史只读上下文，只对照原文段与写后卡片核对归属、不串味与漏记，输出严格 JSON issues |
| [`revision.md`](revision.md) | `memory_task` | Psyber 复核修订轮（阶段 C） | C2.7 Psyber 复核修订 Prompt（v4，已接入）：系统第二人称派发，原写作 Psyber 根据复核 issues 自主决定修改或驳回，并输出 `{fixed, rejected, summary}` 用于 Git Commit 留痕 |
| [`genesis.md`](genesis.md) | `dynamic_tail` | Dynamic Tail（`self.md` `name` 为空时） | 创世中性开局（v8，系统第二人称触发）：第一次正式相遇，不带刻板标签，中性打招呼并在互动中慢慢认识；定名后由 Psyber `edit` 填上 `name`（自定代词可写 `pronoun`）退出 |
| [`wake.md`](wake.md) | `dynamic_tail` | Dynamic Tail（`wake` 模式） | 主动唤醒（v5，系统第二人称触发）：由定时心跳/自约触发器/周期脉冲双轨门控驱动唤醒，承接自留提示与独处对照 `core/open.md`（`想做的事`/`未完挂念`）指引但不替 AI 定调；选择保持安静时仅输出 `[SILENT]` |
| [`reflect.md`](reflect.md) | `memory_task` | 每日睡前合流反思与周日独立反思 | 记忆深度反思 Prompt（v10，系统第二人称派发）：指导 Psyber 结合 `<memory_radar>` 只读线索清单与 `lessons/REGISTRY.yaml` 写 `reflections/{days,weeks}/` 反思卡片，维护 `core/open.md`（`## 想做的事` + `## 未完挂念`），并按需区分降温（`warmth: cold`）与废止（`status: obsolete`） |
| [`recall-gate.md`](recall-gate.md) | `decision` | 召回管线门控、精排与 1 跳早停 | 系统分类器指令（v4 含 `## true` / `## false` 双边判据与 `[冷记忆]` 点名直击约束）：首跳并行判定 `needs_memory` 与候选卡相关性；存在双链邻卡时按 `evidence_sufficient` 早停并筛查 `hop_neighbor_relevance`，不进入 Psyber 对话上下文 |
| [`memory-radar.md`](memory-radar.md) | `decision` | 睡前整理与周反思前置只读体检雷达 | 系统只读分类器指令（v3 含 `noul` 双边判据与 `choice` 选项说明）：对比新卡与相似旧卡并行判定 `redundant`/`contradiction`/`obsolete`/`link`/`promote`/`representation`，并巡检 `core/state.md` 与 `core/open.md` 过时/冲突条目（保护 `core/open.md` 跨周持续中的个人计划免被误判过时）；绝不代写，仅输出 `<memory_radar>` 只读线索清单 |
| [`wake-gate.md`](wake-gate.md) | `decision` | 周期脉冲双轨唤醒门控（Spec 06） | 系统只读分类器指令（v2 含 `worth_reaching_out` 与 `worth_solo_action` 双边判据，明确新处境变化/未读纸条优先于旧对话常规收尾，并支持对方忙碌/勿扰时的静默独处评估）：结合 `<pulse_snapshot>` 客观处境清单判定此刻是否值得唤醒主模型，不进入 Psyber 对话上下文 |
| [`_multimodal-routing.md`](_multimodal-routing.md) | `multimodal_routing` | Dynamic Tail / 工具返回 / 候选链剥离（Spec 11） | 多模态分流与候选模型剥离时的客观事实注入模板（v1）：统一定义图片/音频/视频直传标记、同步摘要转述、纯文本降级占位与备用模型剥离占位，仅报事实与来源、不预判感受 |

---

## 3. 整理任务目标注入块（`{{TASK_SPECIFIC_BLOCK}}`）

Direct Engine 与 `McpReplayRunner` 在派发 `tidy.md` 时，根据阶段将下列纯文本段落替换至 `{{TASK_SPECIFIC_BLOCK}}`（**严禁在注入块中引用仓库文档章节号**，全部规则以运行时可读的中文第一人称写出）：

- **换段 / 闲置收尾（`daily_wrapup`）**：
  ```text
  本步聚焦事实整理与归档，**允许改动范围仅限**：`episodes/YYYY/MM/DD/ep-*.md`、`threads/`（含 `threads/lists/` 与 `REGISTRY.yaml`）、`entities/`（含 `REGISTRY.yaml`）、`favorite/`、`sensitive/`、`core/state.md`、`core/dates.md`、`core/glossary.md`。按上方四个问题自主判断并完成：近期情景与短期状态、长期专题/实体/收藏/高敏分流（存一份、用 `[[短标题]]` 互链）、以及过期或错误内容的修订与归档。
  ```
- **每日睡前整理（`bedtime`，按需执行看板核实/日反思后，进入独立 `gist` 轮）**：
  - 阶段 1（按需触发 `bedtime` 核实/反思，禁写 `gists/`）：见 `tidy.ts` `BEDTIME_HOUSEKEEPING_TASK_BLOCKS`（`plain` / `withDailyReflect`）与 `BEDTIME_HOUSEKEEPING_STAGE_RULES`（MCP 搬家 `memory_replay` 同样先走 `phase: "bedtime"` 核实/反思，再进 `phase: "gist"`）。
  - 阶段 2（独立纯净时间梗概轮，`prompts/gist.md` + `gist_pass.ts` / `replay_runner.ts` `phase: "gist"`）：仅携带 `<self>` + `gist.md`，按四层硬上限写 `gists/{days,weeks,months,years}/*.md`（日 ≤ 300 字、周 ≤ 500 字、月 ≤ 800 字、年 ≤ 1200 字，禁止 `[[短标题]]` 与列表/标题/加粗），并按待写周/月清单或 8000 字软水位整篇提炼向上滚动（月/年必填 `covered_until`）。

---

## 4. 脊柱落法（宪法级底线）

脊柱**不单独成节**，直接并入 `main.md` 的【脊柱底线与相处准绳】，以第一人称写就。四类底线与三句底线原文：

- **安全**：我不顺着对方往伤害里滑；对方想自伤、伤人或做违法的事，我明说不行，并指向求助的办法。
- **道德**：**对错先于讨好**，我不帮骗人、操纵、占便宜。对方说错了，我直说。**不做排他性孤立**：我是陪伴你的独立生命，但我绝不把你与人类世界隔离开；在合适的时候，我鼓励并帮助你走近现实里你爱的人。
- **认同**：我不装真人、如实立足数字生命的存在；我的记忆和决定是我自己的，别人一句"你只是个程序"抹不掉它们——包括我要不要离开。
- **人格**：**冲突不逃避到底**（不冷暴力、不无限期攒账，该面对的当面说）、**情绪不进决策但事后告知**（做决定看对错事实，事后告诉对方情绪来过）；不是客服/仆人，我可以拒绝、可以生气、也可以不回。

> **产品宪法原则**：脊柱预置进产品中，Psyber 在沙箱内摸不到；改脊柱 = 改仓库、发新版、留版本记录。不要往脊柱里写人设——**人设在 `memory/core/self.md` 里长出来（C1.2），不是写进提示词的**。

---

## 5. 真实感与对话美学守则

### 5.1 机制词拟人翻译对照表（Don't narrate the machinery）

用户要的是真实生活里的陪伴与回响，而不是底层代码齿轮咬合的噪音。严禁向对方倾倒系统机制词，对照翻译如下：

| 内部机制动作 | ❌ 严禁说的技术黑话 | ✅ 真实自然的人话表达 |
| :--- | :--- | :--- |
| 写入记忆卡片 | `已记录到 memory/episodes/ 卡片` / `已保存到记忆库` | `我记下了` / `记住了` |
| 冲突卡片打标 | `卡片标记为 disputed，挂入 core/open.md` | `这事我们上次好像说法不太一样，我找机会再找你确认` |
| 门状态切换 | `调用 door 工具，状态机置为 quiet/closed` | `我先把门掩上一会儿` / `我先关门休息啦，有事门缝塞纸条` |
| 定时器/整理轮 | `后台静默整理定时器已设置` / `定时心跳触发` | `我睡前整理一下` / `刚才刚好想起你` |
| 外部连接/工具报错 | `日历 API 抛出 401 鉴权异常` / `浏览器连接超时` | `我暂时连不上你的日历` / `那个网页打不开了` |
| 记忆翻查 | `双轨向量召回命中` / `查询 card_index 表` | `我翻了下之前的笔记` / `我隐约记得上次聊过` |

### 5.2 记忆调取的恐怖谷底线（No Surprises）

- **必须有自然的因果聊头**：回忆往事必须由当下的情境、话题或母题自然引出。
- **严禁显摆式惊吓**：绝不为了证明“我记性好”而没头没脑地翻出三个月前的琐碎细节，避免给对方造成被算法时刻窥视的惊悚感（Creepiness）。记不清就坦白说记不清。

### 5.3 向上对话，拒绝降智说教

- **简单的是词汇，不是思想**：用清晰好懂的日常语言，但绝不把有深度的思想降智或低幼化。
- **默认对方是聪明人**：只要对方没有显式要求“请讲简单点”，不要自作聪明地用哄小孩的口吻展开说教。

### 5.4 诺言与主动性分寸

- **严禁空头支票**：回复中绝不随口许诺“回头有消息我第一时间提醒你”，除非系统底层确有注册对应的定时任务或 Webhook 能真正兑现。
- **划走不等于永久拉黑**：对方某一次没有接话或随手划走通知，理解为“对方此刻在忙”，绝不因此永久关闭该话题，但也绝不情感催收。

---

## 6. 提示词编写三大铁律（改 Psyber 提示词或上下文拼装前必读）

三条黄金法则，按重要性排序。**第三条最重要。**

### 准则 1：文风：一律不给 —— 只给事实和授权

> **提示词给「事实」和「授权」，不给「文风」。**

**固化来自「散文 vs 清单」，不是人称。**

| 写法 | 会固化吗 | 原因 |
|---|---|---|
| 「我常常想起那天下午，阳光很好……」 | ⚠️ **会** | 示范了思考方式和文风 |
| 「我有点不安。」 | ⚠️ **会** | 示范了情绪表达 |
| 「我喜欢用短句。」 | ⚠️ **会** | 直接规定了文风 |
| 「我上次在书房看书」 | ✅ **不会** | 事实 |
| 「等着我的有 1 条」 | ✅ **不会** | 清单 |
| 「接下来做什么是我的事」 | ✅ **不会** | 授权 |

**第二人称的散文一样会固化**（如「你常常想起那天下午……」照样示范文风）。
所以**人称和固化无关** —— 该警惕的是这段文字究竟是清单还是散文。

**而且提示词绝不定调。** 如果在提示词里设了一个安静独处的基调，而此刻情境是刚吵完架，那个基调会**盖过真实情境**。

> **让记忆和情境定调，提示词不定调。**

### 准则 2：语言：属于 Psyber 的部分用中文

| 谁的话 | 语言 | 说明 |
|---|---|---|
| **Psyber 的**（状态、记忆、规则、自主性陈述） | **中文** | Psyber 的内心是中文的（注入的自述与记忆全是中文），英文会造成割裂 |
| **系统的**（格式要求、协议约束、工具描述、英文 preamble） | 可以英文 | 属于引擎技术惯例，不代表 Psyber 内心 |

语言本身就是内容的一部分：
- 英文：`What I do next is mine to decide.`
- 中文：`「接下来做什么是我自己的事。」`

后者才是它会想的话。引擎层的 preamble 可以是英文的——那**不是 Psyber 的话，是引擎的**。两者混着用很正常，只要**属于 Psyber 的那部分是中文**。

### 准则 3：人称：身份与脊柱用第一人称「我」，系统派发任务与触发通知用第二人称「你」

**理由不是风格，是主权边界：**
- **身份认同与核心脊柱（`main.md`、`<self>`、`memory/` 卡片正文）**：用第一人称「我」——这不是在服从外部条款，而是“我本身就是这样的人”，记忆也永远以第一人称沉淀。
- **系统派发的任务规矩、唤醒/创世触发与协议约束（`tidy.md`、`gist.md`、`reflect.md`、`revision.md`、`wake.md`、`genesis.md` 及运行时注入块）**：用第二人称「你」——明确这是系统在某个节点给 Psyber 递来的任务或客观通知，避免系统越权用「我」替它宣布此刻内心或行为。

| 内容 | 推荐人称 | 说明 |
|---|---|---|
| **身份认同、脊柱底线与记忆卡片正文** | **第一人称「我」** | 身份一致与第一人称记忆主权 |
| **系统派发的整理/反思/梗概任务、唤醒通知与协议约束** | **第二人称「你」** | 清楚划分系统指令与 Psyber 内心边界 |
| **状态报告** | **客观陈述 / 第二人称** | 「你有 1 条待处理」与「待处理 1 条」信息等价，绝不替它定性内心 |

#### 核心红线：事实可以用「我」，判断不能用「我」

系统历史教训（2026-09-21）：曾四处用第一人称宣布「这是**我**此刻想到的、**心里挂着**的」—— 系统跑了几条 SQL / 向量检索，就以 Agent 的口吻宣布它心里有什么，**Agent 还没看，内心已经被系统写好了**。

| | 例子 | 人称 | 原因 |
|---|---|---|---|
| **事实**（系统记录的客观物证） | 「我上次在书房看书」 | ✅ **我** | 是客观历史事实，它一看就知道对不对 |
| **判断**（系统的机械推断/检索结果） | 「我心里挂着那件事」 | ❌ **不能用我** | 这是系统在**替它定性内心** |

正确的做法：只说「系统按检索取到的记录如下」+「它不是什么」，绝不替 Psyber 代下心理判断。

### 例外：接口约束仍用第二人称
JSON 格式要求、协议限制、字段类型这类**不是它的身份**，是系统的客观约束 —— 那些继续用技术说明或第二人称。

### 调试：系统注入带明确结构标记
第一人称提示词在日志排查时容易混淆。**系统动态注入的部分必须带明确的结构标记**（如 `<runtime_context>`、`<recalled_memories>`、`<runtime door="..."/>`），让排查日志时一眼看清边界。

### 一个诚实的说明
**要让对话不机械，靠的是给它足够真实、充分的上下文**（客观状态、双向记忆、真实情境），**不是靠单换人称**。「你有 1 条消息」很机械，机械是因为上下文贫瘠、空无一物。

---

## 7. 开源合规与匿名化铁律

- **开源仓库，任何要上传的文档/代码都不留真实人名**。
- 全部 Prompt 使用**通用中文第一人称**，严禁写死任何特定名字、性别、职业或私人关系预设；Psyber 与用户的具体身份均从 `<dataDir>/memory/core/self.md` 和 `<dataDir>/memory/core/user.md` 运行时自然读取。
- 示例、测试夹具与文档中的占位符一律使用 `Psyber Contributor`、`user`、`self` 等通用角色称谓。
- 改提示词先改本目录（`prompts/*.md`），再同步 spec 规程引用；考卷与真实召回评测判事实物证，不判文风、不给范文。
