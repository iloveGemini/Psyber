# Spec 14 · 情境化经验召回、节假日预告与用户作息基线（Contextual Lessons, Holidays & User Routine）

> **状态**：演进中（Slice 1–3 已落地，待存量补齐槽位并完成 `eval:lesson-ab` 验收后归档）
> **版本**：v0.4（2026-12-27，吸收轻量评估与进化机制：补齐 `reflect.md` 存量修订护栏与 `radar.ts` 触发撞车 0-token 体检，Slice 2 接入 `recall_traces`/`recall_feedback` 行为信号 E0/E1/E2 分级巡检，Slice 3 明确路由评测与正文抽测解耦；新增 `lessons/` 可选枚举槽位 `when_mood` / `when_situation`（§3.3），由 Slice 3 门控判定后精确对接）
> **上游契约**：[`CAPABILITIES.md`](../CAPABILITIES.md)（C4.1–C4.3, C5.1–C5.2, NG-1, NG-2, NG-4, NG-6）· [`01-engine-tools-prompts.md`](01-engine-tools-prompts.md) §2（三明治上下文）· [`02-memory-execution.md`](02-memory-execution.md) · [`06-pulse-and-wake-gate.md`](06-pulse-and-wake-gate.md) · [`08-client-perception-and-music.md`](08-client-perception-and-music.md)
> **涉及模块**：`server/src/perception/ambient.ts`、`server/src/perception/hub.ts`、`server/src/perception/habit_profile.ts`（新增）、`server/src/mood/schedule.ts`、`server/src/mood/pulse.ts`、`server/src/core/db.ts`（迁移 `v19`）、`server/src/memory/frontmatter.ts`、`server/src/memory/index.ts`、`server/src/memory/recall.ts`、`server/src/memory/radar.ts`、`server/src/engine/direct.ts`、`server/src/engine/tool_result_folding.ts`、`prompts/reflect.md`、`prompts/_memory-schema.md`、`prompts/recall-gate.md`、`prompts/main.md`、Flutter 感知账本 UI

---

## 1. 设计背景与核心决议

在现有「余光感知 + 周期脉冲 + 按需记忆召回」框架运行稳定后，围绕**节假日意识、经验卡片（`lessons/`）实用性、情境触发与用户作息规律**四个实际痛点，确立以下五条设计决议：

1. **节假日三表分轨维护并补全“明日拐点”**：
   - 将**法定节假日/调休表**、**民俗农历节日表（2025–2030）**与**公历非放假文化节点表（`MM-DD` 跨年复用，如平安夜、圣诞节、跨年夜、情人节等）**拆开维护，互不依赖；
   - 2027 年法定放假安排落地时严格对照国务院办公厅正式通知逐条核对（绝不凭记忆填写），并支持 `<dataDir>/calendar_overrides.json` 覆盖（支持 `YYYY-MM-DD` 单日与 `MM-DD` 周期增删、关闭或改回普通工作日）与单条容错校验；
   - 补齐「**明天收假上班**」「明天调休补班」「明天开始放假」「明天重要节日/文化节点」四类高价值拐点预告，透传给 `<perception>` 与 `pulse_snapshot`，零硬编码打卡提醒。
2. **`lessons/` 是人格化的局部 Skill，用「可观测触发 + 动作差值 + 轻量进化闭环」治抽象与膨胀**：
   - 在 `reflect.md` 与 `_memory-schema.md` 中补强 `lessons/` 专属写作标准、删除测试与**存量修订护栏**（先删 → 再改 → 再移 → 最后加、等价选更短），划清 `core/`（全局底色）与 `lessons/`（特定情境下的具体行为修正）；
   - 清晰的情绪/互动局面用 **可选枚举槽位 `when_mood` / `when_situation`**（§3.3）声明，门控判出同一枚举即可精确对上；枚举外的模糊情境仍只写 `when_to_recall`，交给语义裁决；
   - 由 `memory/radar.ts` 执行 0-token 静态体检（`vague_lesson_trigger` 仅拦无区分度泛词，填了合法槽位的卡免检长度/泛词 + `invalid_lesson_slot` 槽位取值无法识别 + `overlapping_lesson_trigger` 触发撞车（文字重合或槽位完全相同且无其他硬事实槽位区分） + 既有超长水位提示），并在 Slice 2 接入 `recall_traces`/`recall_feedback` 线上行为信号，按证据强度分级（E0 静态硬伤 < E1 召回异常 < E2 实聊实锤）喂给周反思渐进淘汰或重写。
3. **`lessons/` 分阶段从 `hint_only` 演进到混合固化召回，并用离线回放评测校验**：
   - 普通 `<recalled_memories>` 挂在 **Segment 3（Dynamic Tail）** 阅后即焚，不适合整场活动持续生效的行为准则；但纯 `<lesson_hints>` + 主动 `read` 会多一次工具往返、增加延迟，且在聊天界面露出工具步骤可能触及 NG-4，弱模型也可能出现拒读或滥读；
   - Slice 2 先以 **`hint_only`** 上线跑通索引召回、主动 `read` 固化与会话生命周期闭环；待 Slice 3 接通 `<situation>` 与结构化槽位后，再开启 **`hybrid`**（高置信命中静默追加进 **Segment 2** 一次，读一次管整场、零额外往返、不破 KV Cache、UI 零露出；边界不确定命中仍走 `<lesson_hints>`），避免空档期把不该 pin 的卡硬塞进历史。
4. **`<situation>` 严格隔离：只服务 `lessons/`，不抬升普通记忆误召回**：
   - 解决 `recallMemories()` 看不到时段/活动/感知与情绪/互动状态的盲区，同时严格限定 `<situation>`（含 0-token 硬事实与复用当轮 `Decision` 判出的 `mood` / `situation` 枚举态）只参与 `lessons/` 的相关性判断，绝不抬升普通记忆的 `needs_memory`（防止看电影或情绪低落时每轮都在翻旧账）；
   - 尽量少让 Psyber 手写规则字段（对齐 NG-2）：索引层先从 `when_to_recall` 原文 **0-token 自动提取标签**做宽松候选拉取；仅当手写了结构化槽位时才执行严格「同字段内 OR / 跨字段间 AND」。
5. **习惯画像严守 NG-6 隐私边界，与设备原始信号前缀分家**：
   - 统计推导出的作息/互动习惯属于新生成的「用户画像」，默认与感知总开关绑定，绝不偷偷默认开启，且必须在客户端**感知账本页面**直接展示并支持一键清除；
   - 推导出的相对边沿信号统一使用 **`habit.*`** 前缀（`habit.stay_up_late` / `habit.unusually_quiet` / `habit.first_active`），与手机快捷指令上报的原始事件 `routine.*` 彻底区分。

---

## 2. 落地实施顺序（风险由低到高）

按复杂度、先后依赖与隐私敏感度分层推进，每一步可独立验收：

1. **Slice 1（写作规范 + 节假日三表 + Radar 老卡巡检）**：最便宜、零架构风险、立即可见效；随后跑一次现有回放评测，量化确认「lesson 漏召」是否为主要瓶颈。
2. **Slice 2（`lessons/` 两段式 `hint_only` 召回 + 已读失效/退避 + 评测标注）**：先以 `hint_only` 模式上线验证索引召回、主动 `read` 固化、已读排除/变更重提与免折叠保护（不在此阶段开启自动 `lesson_pin`，避免缺少情境条件时误 pin）。
3. **Slice 3（`<situation>` 情境隔离注入 + 槽位/自动提取 + DB `v19` + 启用 `hybrid` 自动 pin）**：接通 `<situation>` 与结构化槽位后再开启 `hybrid` 模式，并用 100 轮回放集验收「普通记忆安静时误召回率不升高」及对比 `hybrid` vs `hint_only` 表现。
4. **Slice 4（User Habit 0-Token 基线 + 账本 UI + `habit.*` 相对触发器）**：隐私最敏感，放最后完整交付客户端账本可视化与擦除闭环。

---

## 3. Slice 1 · `lessons/` 写作规范、节假日三表与老卡巡检

### 3.1 `lessons/` 写作规范、修订护栏与 Radar 0-token 体检

- **修改 `prompts/reflect.md` 与 `prompts/_memory-schema.md`**，为 `lessons/` 加入「Trigger + Delta + 删除测试」四条自检与**两条存量修订护栏**：
  1. **`when_to_recall` 必须写可观测线索或明确互动状态**：写具体的活动、时间段、感知状态、对话特征或明确的情绪/互动状态（如“一起看电影（cowatch）暂停或对方感叹画面时”、“对方明显情绪低落或烦躁时”、“双方沟通有分歧时”），禁用“日常聊天时 / 平时闲聊时 / 任何时候 / 所有场景”等无区分度泛词；
  2. **正文必须写清“动作差值（Delta）”**：第一人称明确写出**具体怎么做**与**克制不做哪件事**（可选附一句极短分寸参考），禁止写“多体谅、注意语气”这类正确废话；
  3. **删除测试**：落笔前自问“删掉这条 lesson 后，下次遇到该情境我的回复会与有它时有肉眼可见的区别吗？”无区别则重写具体或放弃落卡；
  4. **长度建议**：单张 `lessons/` 控制在 `150–400` 字以内；
  5. **存量修订护栏（防膨胀）**：① **先删 → 再改 → 再移 → 最后加**（先删废话/旧条款，再细化动作差值，已成全局习惯迁入 `core/` 或失效标 `obsolete`，最后才加新细节）；② **等价选更短**（效果等价时越改越短才保留，触发撞车的两张卡能合为一张 `≤ 300` 字小卡优先合并）。
- **存量老卡 0-token 静态体检（`server/src/memory/radar.ts`，E0 级线索）**：
  - **`vague_lesson_trigger`**：扫描活跃 `lessons/` 中 `when_to_recall` 缺失、过短（`< 6` 字）或仅由无区分度泛词（如“任何时候 / 日常闲聊 / 平时聊天 / 沟通交流”）构成的旧卡；**填了至少一个合法 `when_mood` / `when_situation` 取值的卡只检查 `when_to_recall` 是否缺失**，不再按长度或泛词误报（如“心情不好时”配 `when_mood: [low]`）；
  - **`invalid_lesson_slot`**：`when_mood` / `when_situation` 出现枚举外取值（§3.3）时提示修正；索引与匹配直接忽略未知值，绝不拒写或回滚（NG-2）；
  - **`overlapping_lesson_trigger`**：对通过非泛化校验的活跃 `lessons/` 做 0-token `when_to_recall` 词元重叠比对；另外两张卡的情绪/局面槽位集合完全相同、且都没有 `when_activity` / `when_time` / `when_perception` 硬事实槽位区分时也标出（解决“低落 / 心情不好”字面不同但触发一致的漏报），提示反思轮合并或划清边界；
  - 三类线索统一归入 `source: "lesson_hygiene"`，与既有 `buildCoreBudgetWatermark` 偏长经验卡水位提示协同工作，在周反思雷达中共享保底名额且绝不扰动非反思 `bedtime`。

### 3.2 `ambient.ts` 节假日三表、明日拐点与覆盖校验

1. **三表分离维护**：
   - **法定节假日与调休表（`CN_STATUTORY_CALENDAR`）**：保留 2025–2026，补齐 **2027 年表**（落地实现时严格对照国务院办公厅正式放假通知逐条核对，绝不凭记忆硬编；未覆盖年份返回 `null`）。
   - **民俗农历节日表（`CN_FOLK_FESTIVALS`）**：独立维护 2025–2030 年关键民俗正日（除夕、元宵、端午、七夕、中秋、重阳、冬至等），不依赖放假通知即可提前确定。
   - **公历非放假文化节点表（`FIXED_SOLAR_OBSERVANCES`）**：按 `MM-DD` 跨年复用，收录既不放假也不走农历的常见节点（如 `02-14` 情人节、`04-01` 愚人节、`10-31` 万圣夜、`12-24` 平安夜、`12-25` 圣诞节、`12-31` 跨年夜），标注 `kind: "observance"`（不改变工作日/休息日判定，不影响 Habit 分桶）。
   - **本地覆盖文件（`<dataDir>/calendar_overrides.json`）**：支持用户/运维手动补充或调整任意节点，同时接受 `YYYY-MM-DD`（单年）与 `MM-DD`（每年周期）两种键；支持设为 `{ "kind": "workday", "label": "普通工作日" }` 改回普通工作日，或 `{ "disabled": true }` 关闭不关注的默认文化节点。解析时**逐条严格校验**（键格式、合法 `kind`、非空短 `label`），单条格式错误仅记录警告并跳过该条，**绝不因一行写错导致整份文件失效**。
2. **明日拐点预告 `resolveAmbientTomorrowPreview(localDayStr, region)`**：
   - 仅在明日属于以下四类高价值拐点时返回预告，其余普通日返回 `null`：
     - **明日调休补班**（如 `明日：春节调休补班（工作日）`）；
     - **明日收假上班**（今日为法定连休最后一天，明日恢复工作日，如 `明日：收假上班`）；
     - **明日开始放假**（今日非假期，明日进入法定连休首日，如 `明日：劳动节假期开始`）；
     - **明日为重要民俗正日或核心文化节点**（如 `明日：除夕` / `明日：中秋` / `明日：平安夜` / `明日：跨年夜`）。
3. **渲染与透传**：
   - `PerceptionHub.renderContextLine()` 在开启 `ambient.enabled` 时输出 `今日：...`（区分连休、民俗正日与文化节点，避免连续 7 天天天刷同一句）与（若有）`明日：...`；
   - `server/src/index.ts` 组装 `pulse_snapshot` 时，若今日命中民俗正日 / 文化节点 / 假期首日 / 调休补班，或命中明日拐点预告，以 `[公共节日] ...` 附入 `upcomingDates`（与 `core/dates.md` 个人重要日子明确区分）。

### 3.3 `lessons/` 可选枚举槽位 `when_mood` / `when_situation`

**为什么要枚举**：门控判出“对方此刻低落”后，必须有一个确定字段去对上卡片；只靠从 `when_to_recall` 原文猜标签，召回宽但对不准。分工为：**枚举内的清晰局面 → 槽位精确匹配；枚举外的模糊情境 → `when_to_recall` + 语义裁决**。

- **字段语义**：
  - `when_mood`：对方此刻的**情绪或身心状态**（单人状态）；
  - `when_situation`：当前的**互动局面**（双方之间的状态）；
  - 均为可选数组（单个字符串宽容包为数组），仅 `lessons/` 生效；沿用 §5.2 组合规则：**同字段内 OR、已填字段间 AND**，因此两者同填会使触发变窄，写作规范建议一般只填一个（只管情绪安抚的卡填 `when_mood`，明确管回应策略如“先听吐槽别急着给方案”的卡填 `when_situation`）；
  - `when_to_recall` 仍必填（槽位给机器精确对接，自然语言给语义裁决与人读）。
- **枚举选取标准**：只看当轮文字即可判断、值与值之间不易混淆、宁漏勿误（判不准留空）、能直接改变回应方式（过删除测试）。
- **初版枚举（单一真相源：`server/src/memory/lesson_slots.ts`，`_memory-schema.md` 与 Slice 3 `recall-gate.md` 的列表由测试保证同步）**：

| `when_mood` | 判据 |
| :--- | :--- |
| `low` | 低落、难过、委屈、失落 |
| `irritated` | 烦躁、生气（不是冲着 Psyber） |
| `anxious` | 焦虑、紧张、担心某件事 |
| `tired` | 明确说累、困、精力耗尽 |
| `unwell` | 生病、疼痛、身体不适 |

| `when_situation` | 判据 |
| :--- | :--- |
| `conflict` | 与 Psyber 有分歧、争论、对 Psyber 不满 |
| `venting` | 具体吐槽倾诉，要共情不要方案 |
| `seeking_help` | 明确求建议、求解决办法 |
| `sharing_news` | 分享好消息、成就、新鲜事 |
| `leaving` | 明确说要忙、要走、要睡了 |

- **演进规则**：新增取值可随时加；**改名或删除须同时迁移存量卡**，故英文 id 一次定好。
- **门控准确率验收（Slice 3 开启匹配前必做，手动执行、不进 CI）**：用合成夹具（synthetic fixtures）为每个取值准备 ≥ 10 条正例与易混负例（重点：`venting` vs `seeking_help`、`irritated` vs `conflict`、`tired` vs `leaving`、`tired` vs `unwell`），实跑 `recall-gate` 判定；**单值精确率 ≥ 0.9 才启用该值的精确匹配**，不达标的值合并、改判据或暂时只走语义，不改卡片字段名。
- **当前阶段（Slice 1）落地范围**：枚举常量、`frontmatter` 宽容解析、写卡时未知取值软提醒、Radar 三项体检；门控判定与召回匹配随 Slice 3 接入。

---

## 4. Slice 2 · `lessons/` 两段式召回、会话生命周期与混合固化演进

### 4.1 分阶段启用策略（对齐 Slice 2 → Slice 3 依赖）

`lessons/` 不再整篇混入普通 `<recalled_memories>`（Dynamic Tail 阅后即焚），按两阶段平滑启用：

1. **Slice 2 阶段默认跑 `hint_only`（纯索引提示 + 主动 `read` 固化）**：
   - 在 `<situation>` 与结构化槽位尚未接入前，**不启用自动静默固化**，避免空档期把不该 pin 的卡片硬塞进历史；
   - 命中的 `lessons/` 在 Dynamic Tail 渲染为极简索引行（每条约 50–60 字，最多 4 条）：
     ```xml
     <lesson_hints note="以下是与当前情境或话题可能相关的经验索引；仅当此刻确实用得上时主动 read 查看全文（读过一次即留在当前会话中），用不上直接忽略">
     - lessons/cowatch-pacing.md | 经验·共看电影不抢话剧透 | 何时想起：一起看电影（cowatch）暂停或对方感叹画面时
     </lesson_hints>
     ```
   - 若 Psyber 主动调 `read` 读取该卡，工具结果自然进入 Segment 2 历史并常驻整场会话。
2. **Slice 3 接通 `<situation>` 与槽位后，启用 `hybrid`（高置信静默固化 + 边界 `<lesson_hints>`）**：
   - **高置信静默固化（`lesson_pin`）触发条件**：当前会话尚未固化该卡，且满足「结构化槽位命中（或显式活动命中）+ `recall-gate` 高分通过（`>= recall.lessons.directPinThreshold`，默认 `0.65`）」，每轮最多静默固化 `2` 张；中置信命中（`[rerankThreshold, directPinThreshold)`）仍走 `<lesson_hints>`；
   - **落盘与上下文拼装规则（严防 API 报错与 UI 泄露）**：
     - 写入 `events` 表时使用独立内部 `kind = "lesson_pin"`；
     - **多厂商 API 角色交替安全**：回放组装 Segment 2 时，严禁产生连续两条同 role 消息或非法的中间 `system` 消息——统一合并渲染为**紧邻该轮 `user` 消息的受保护内部前缀块**（`<pinned_lesson path="lessons/...">...</pinned_lesson>`），在 Anthropic / OpenAI / Gemini 所有协议下 100% 合法且保 Append-Only 前缀缓存稳定；
     - **严格隐藏（守住 NG-4）**：Flutter 聊天列表接口、历史导出、搬家 `replay` 与 `verbatim` 原话检索一律过滤 `lesson_pin` 内部事件，界面零气泡、零“正在读取 lessons/xxx”提示。
3. **离线回放对比验证**：
   - 配置项 `recall.lessons.deliveryMode` 支持 `"hint_only"`（Slice 2 默认）/ `"hybrid"`（Slice 3 接通情境后切换并对比）两档；Slice 3 落地时通过离线回放评测对比 `"hybrid"` 与 `"hint_only"` 在强/弱模型上的命中率、额外延迟与工具调用噪音，再敲定长期默认值。

### 4.2 会话级已读/已固化排除、失效重提与未读退避

1. **路径归一化**：所有 `lessons/` 路径比较前统一做归一化（去掉 `./` 前缀、折叠重复 `/`、去掉 `<dataDir>/memory/` 绝对路径前缀），确保 `./lessons/a.md`、`lessons/a.md` 与绝对路径视作同一张卡。
2. **已读/已固化排除 + 变更重提例外**：
   - 从当前 `sessionId` 的活跃 `events` 中收集每张已 `read` 或已 `lesson_pin` 的 `lessons/` 路径及其**最新读取时间戳 `seenAt`**；
   - **换段自然清零**：切换新 `sessionId` 后，历史已读集合自动归零；
   - **卡片被改写时重提**：若卡片在 `card_index` 中的 `updated_at > seenAt`（例如会话期间静默整理轮修订了该 lesson），该卡**不再排除**，允许按最新内容重新提示或重新固化。
3. **同情境未读退避**：
   - 若某张卡通过 `<lesson_hints>` 递送但本轮未被 `read`，在同一 `situationKey`（`timeSlot + activities.sort().join(',')`）下累计 2 次未读即进入 `30` 分钟退避；若 `situationKey` 切换（如新进 `cowatch` 或跨时段），立即解除退避。
   - 退避记录复用 `recall_traces`（`track = "lesson_hint"`），无需新建表。
4. **折叠保护（`server/src/engine/tool_result_folding.ts`）**：
   - 对 `toolName === "read"` 且归一化路径以 `lessons/` 开头的成功返回，若原文 `<= 1500` 字，显式豁免通用折叠，确保已读 lesson 在整场会话中不被折成存根。
5. **评测标注与线上行为信号体检（E1/E2 级线索）**：
   - `getTurnRecallTraces` 与召回评测条（`recall_feedback` / `recall_mistakes`）同步展示 `lesson_hint` 与 `lesson_pin` 轨迹，方便实机直接打标 `useful` / `noisy` / `missed`；
   - `radar.ts` 复用 `recall_traces` 与 `recall_feedback` 落地 0-LLM **行为信号体检**，按证据分级推送至周反思（**E0 静态硬伤** < **E1 召回异常** < **E2 实聊实锤**）：
     - **E1（召回行为异常）**：近 30 天某张活跃 `lessons/` 通过 `<lesson_hints>` 累计推送 `≥ 3` 次但主动 `read` 采纳率为 `0`（或多次触发未读退避），提示触发写偏或内容冗余；
     - **E2（实聊反馈实锤）**：近 30 天 `recall_feedback` 累计被标为 `noisy` `≥ 2` 次的活跃 `lessons/`，优先置顶提示周反思重写边界或标 `status: obsolete`。

---

## 5. Slice 3 · `<situation>` 情境隔离注入与触发提取

### 5.1 `<situation>` 组装（硬事实 + 高置信语义态）与严格隔离边界

在 `recallMemories()` 中新增可选入参 `situation?: RecallSituationContext`（硬事实由 `direct.ts` 纯内存聚合 `clock`、`ambient.ts`、`cowatch`、`PerceptionHub` 生成；高置信语义态零额外往返复用当轮 `Decision` 判定）：

```ts
export interface RecallSituationContext {
  timeSlot: "late_night" | "morning" | "afternoon" | "evening";
  dayType: "workday" | "offday";
  timeLabel: string;             // 如 "周六 01:40（深夜 · 休息日）"
  activities: string[];          // 如 ["cowatch"] / ["listening"] / ["reading"] / ["writing"]
  perceptionSummary?: string | null;
  perceptionTags?: string[];     // 如 ["desk.coding", "place.work", "weather.rain", "habit.stay_up_late"]
  mood?: LessonMood[];           // §3.3 枚举，零额外往返由当轮 Decision 高置信判定（仅用于 lessons/ 拉取）
  situation?: LessonSituation[]; // 同上
}
```

- **硬事实 + 高置信枚举态分层**：
  - **硬事实层**（`timeSlot` / `dayType` / `activities` / `perceptionTags`）：0-token 纯确定性提取，零延迟、无误判；
  - **高置信枚举态层**（`mood` / `situation`，取值严格限于 §3.3 枚举）：解决「用户不会字面打出“我心情不好”导致 FTS/向量漏召」的痛点，**复用当轮已有 `recall-gate` `Decision` 调用顺带判定（零额外往返）**；`recall-gate.md` 新增两组多选输出，每个取值写明 `## true` / `## false` 判据，只有正例判据明确命中才输出，否则为空（宁漏勿误）；具体编码（多选 `choice` 或逐值布尔）在门控准确率验收时定；
  - **降级**：`Decision` 不可用或超时时 `mood = situation = []`，`lessons/` 退回 `when_to_recall` 文本/语义召回，不阻塞主对话；
  - **留痕与隐私（NG-1 / NG-4 / NG-6）**：判出的枚举态**写入当轮 `recall_traces`**（与命中卡同条，供召回评测条标注与离线回放对比门控准确率），保留与清理随 `recall_traces` 现行口径；**不进**习惯画像、`events` 对话流、前台上下文与聊天 UI，不作为长期情绪标签使用。
- **严格隔离原则（防止误召回普通记忆）**：
  - `prompts/recall-gate.md` 的 `# needs_memory` 判据**保持不变**，不受 `<situation>`（含 `semanticStates`）抬升（不会因为一直在 `cowatch` 或情绪低落就每轮强行翻普通旧账）；
  - `<situation>` 仅作用于 `lessons/` 候选召回与 `lessons/` 的 `# card_relevance` 判定；即使普通记忆的 `needs_memory` 判为 `false`，只要本轮存在 `situation_lesson` 命中且未在已读/退避列表内，仍可单独对这几张 `lessons/` 做轻量相关性裁决（最多 3–5 张）。
- **验收红线与评测解耦**：
  - **路由层评测**：使用现有 100 轮离线回放评测集（`bun run eval:recall-replay`）专注验收 `when_to_recall`/槽位与语义态路由命中率，且开启 `<situation>` 后普通记忆的**安静时误召回率（false positive rate）不得升高**；
  - **正文层按需抽测（替代重型多子 agent 盲评）**：路由确认无误后，对少数核心或争议 `lessons/`（或修订 `reflect.md` 规范时），按需从历史对话抽 2–3 条真实触发回合跑一次极简 **“带该卡 vs 裸跑”** 离线对照，人工扫一眼验证真·删除测试即可。

### 5.2 自动提取标签（宽松拉入）+ 可选手写槽位（严格 AND/OR）

为避免让 Psyber 写卡时背诵过多谓词枚举（守住 NG-2），采用「自动提取兜底 + 手写精确约束」双层设计：

1. **自动提取标签（0-token 规则，默认生效，宽松拉入候选池）**：
   - 索引层（`memory/frontmatter.ts` + `memory/index.ts`）在解析 `lessons/` 时，用轻量关键词映射表从 `when_to_recall` 原文自动提取候选标签（如“一起看电影 / 伴看 / cowatch” → `cowatch`，“听歌 / 放歌” → `listening`，“深夜 / 半夜 / 熬夜” → `late_night`，“写代码 / coding” → `desk.coding`，“心情不好 / 低落 / 委屈” → `mood: low`，“沟通分歧 / 吵架 / 有矛盾” → `situation: conflict`）；
   - **重要边界**：自动提取的标签**只用于将卡片宽松拉入 `situation_lesson` 候选池，绝不参与严格的跨字段 AND 过滤**（防止句子里偶现词被误提取后反而把合法卡片拦死）；最终是否命中由 `<situation>` + `recall-gate` 语义裁决。
2. **可选手写结构化槽位（仅在需要精确限定时手写，严格组合语义）**：
   - `lessons/` Frontmatter 支持可选数组：`when_activity`、`when_time`、`when_perception`，以及 §3.3 的 `when_mood`、`when_situation`；
   - **严格组合规则**：**同一字段内为 OR**（任一值命中即该字段满足），**已填写的不同字段之间为 AND**（所有填写了的非空字段必须全部满足才算命中）。
   - 合法示例（情境自洽）：
     ```yaml
     ---
     title: 经验·深夜一起看电影别剧透
     status: active
     created: 2026-12-27
     updated: 2026-12-27
     when_to_recall: 深夜一起看电影暂停或对方感叹画面时
     when_activity: [cowatch]
     when_time: [late_night, evening]
     ---
     ```
     （上例要求：必须正在 `cowatch`，**且**当前处于 `late_night` 或 `evening`。）
3. **数据库迁移与回退说明（`server/src/core/db.ts`）**：
   - 当前数据库迁移已至 `v18`，本 Slice 新增 **迁移 `v19`**：为 `card_index` 表增加可空列 `situation_triggers TEXT`（存 JSON `{ manual?: { activities?, times?, perceptions?, moods?, situations? }, auto?: { activities?, times?, perceptions?, moods?, situations? } }`）；
   - **可回退性**：`card_index` 为 `memory/` Markdown 文件的纯派生索引表，降级回退时可直接忽略该列或清空 `card_index` 后启动重建，零数据丢失风险。

---

## 6. Slice 4 · User Habit 0-Token 本地基线与 `habit.*` 相对触发器

### 6.1 隐私同意边界与账本可视化（严守 NG-6）

- **开关绑定**：新增配置 `perception.habit.enabled`（默认 `false`），且**强依赖 `perception.enabled === true`**；即使用户有聊天记录，只要未显式开启感知总开关与习惯基线子开关，绝不计算、不存储、不注入任何作息/互动画像。
- **客户端感知账本透明展示与擦除**：
  - `GET /api/v1/perception/ledger` 新增 `habitProfile` 摘要字段（展示工作日/休息日的样本天数、置信度、常规起止与高频时段，零具体对话内容）；
  - Flutter 感知账本页面新增「作息与互动节律（统计推算）」卡片，支持用户直接查看并**一键清除**（`clearLedger("habit")` 或 `clearLedger("all")` 立即清空 `task_cursors` 中的画像缓存、重置触发冷却，并写入 `perception:habit_cleared_at` 水位，此后基线仅统计清除时刻之后的新时间戳，避免旧数据立刻重算回来）。

### 6.2 滚动统计口径、防偏差与中性措辞

新增纯本地模块 `server/src/perception/habit_profile.ts`（仅读时间戳，绝不读消息正文）：

1. **分桶双窗口（修复休息日样本不足问题）**：
   - **`workday` 桶**（普通工作日 + 调休补班日）：默认回溯过去 **`21` 天**，有效样本门槛 `>= 7` 天；
   - **`offday` 桶**（双休日 + 法定节假日）：单独使用更长回溯窗口 **`56` 天（8 周）**，有效样本门槛 **`>= 5` 天**（避免 21 天内仅 6 个周末导致休息日永远 `insufficient`）。
2. **防自我强化偏差（排除主动唤醒引出的回复）**：
   - 统计 `peakChatWindows` 与 `activeStartMin` 时，**排除位于 Psyber 用户可见主动唤醒消息（`role = 'assistant' AND kind = 'wake' AND content != '[SILENT]'`）之后 `30` 分钟内的用户首条回复**，防止系统主动搭话把该时段越推越“高频”。
3. **稳健统计与拒拟合闸门**：
   - 使用中位数与四分位距 `[p25, p75]`，以本地 `04:00` 为逻辑日界处理跨零点活跃；
   - 某项 IQR 跨度 `> 180` 分钟时该项置 `null`，宁缺毋滥。
4. **数据源标注与中性措辞**：
   - 画像记录 `dataBasis: "desk_and_chat" | "chat_only"`；
   - 仅当明显偏离基线时在 `<perception>` / `<pulse_snapshot>` 注入一句**纯客观中性陈述**（绝不默认对方在上班）：
     - 超过 `activeEndMin[1]` 至少 `60` 分钟且当前仍活跃 → `节律观察：已晚于平时最后活跃时段约 X 分钟`；
     - 处于 `peakChatWindows` 后半段且持续静默满 `180` 分钟（即使当日早些时候活跃过也允许评估）→ 当日尚无互动/活跃时为 `节律观察：平时此时段常有互动，今日暂未见动静`，当日曾活跃时为 `节律观察：平时此时段常有互动，已持续静默约 X 分钟`。

### 6.3 独立前缀 `habit.*` 相对触发器

在 `RESIDENT_TRIGGER_EVENTS` 中新增 **`habit.*`** 前缀事件，与手机快捷指令上报的 `routine.*` 原始事件清晰分离（默认零预设，由 Psyber 按性格自主决定是否挂载）：

| 事件名 | 触发条件与防抖护栏 | 支持的 `match` 参数 |
| :--- | :--- | :--- |
| `habit.stay_up_late` | 对应桶 `activeEndMin` 有效，当前晚于 `activeEndMin[1]` 至少 `N` 分钟且近 15m 内有活跃；**每逻辑日（04:00 起）最多触发 1 次** | `minMinutes`（默认 60）、`category`（可选桌面类别） |
| `habit.unusually_quiet` | 对应桶 `peakChatWindows` 有效，已过常规高频窗中点且持续静默满 `N` 分钟；**最近 48 小时内发生 `ambient.timezone_changed` 或当前位置长时间处于 `out`/`transit`（出远门）时自动暂停评估** | `minMinutes`（默认 180） |
| `habit.first_active` | 当日（04:00 逻辑日界后）首次观测到活跃信号（桌面解锁/活跃或首条用户消息，兜底无快捷指令场景）；每日最多触发 1 次 | 无 |

---

## 7. 配置项与契约同步清单

### 7.1 新增配置项（`<dataDir>/config.json`）

| 参数路径 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `recall.lessons.deliveryMode` | `"hint_only"`（Slice 3 后切 `"hybrid"`） | `"hint_only"`（仅 `<lesson_hints>` + 主动 `read`）/ `"hybrid"`（高置信 `lesson_pin` + 边界 `<lesson_hints>`） |
| `recall.lessons.directPinThreshold` | `0.65` | 混合模式下高置信静默固化进 Segment 2 的分数门槛 |
| `recall.lessons.unreadBackoffMin` | `30` | 同情境连续 2 次 `<lesson_hints>` 未被 `read` 后的退避分钟数 |
| `perception.habit.enabled` | `false` | 0-token 本地作息/互动习惯基线开关（强绑定 `perception.enabled`） |
| `perception.habit.workdayWindowDays` | `21` | 工作日桶回溯天数（`14..45`） |
| `perception.habit.offdayWindowDays` | `56` | 休息日桶回溯天数（`28..90`） |

### 7.2 契约同步清单（落地各 Slice 时同步更新）

- [`docs/spec/01-engine-tools-prompts.md`](01-engine-tools-prompts.md) §2：补充 Dynamic Tail 的 `<lesson_hints>`、`<situation>`（仅限召回裁判）与 Segment 2 内部 `lesson_pin` 合并渲染规则（守住角色交替与 KV Cache）；
- [`docs/spec/02-memory-execution.md`](02-memory-execution.md)：补充 `card_index` 迁移 `v19`、`lessons/` 两段式/混合召回轨、`lesson_hint`/`lesson_pin` 评测标注与 `radar` 泛化旧卡巡检；
- [`docs/spec/06-pulse-and-wake-gate.md`](06-pulse-and-wake-gate.md)：补充公共节日拐点透传进 `upcomingDates` 与 `habit.*` 相对触发器；
- [`docs/spec/08-client-perception-and-music.md`](08-client-perception-and-music.md)：补充 `ambient` 三表 + 覆盖文件、`habit` 统计画像域与客户端感知账本展示/一键清除；
- `MEMORY.md`（若存在）与 `prompts/README.md`：同步更新 `lessons/` 递送方式与 `reflect.md` / `recall-gate.md` / `main.md` 版本记录。

---

## 8. 实施切片清单

- [x] **Slice 1（写作规范 + 修订护栏 + 节假日三表 + Radar 静态体检 + 基线评测）**：
  - 更新 `prompts/reflect.md`（v14）与 `prompts/_memory-schema.md`（v9）（Trigger + Delta + 删除测试 + 150–400 字，及先删再改再移最后加 / 等价选更短两条存量修订护栏；放行明确情绪低落/沟通分歧类触发词）；
  - `server/src/memory/radar.ts` 新增 0-token 静态体检：`vague_lesson_trigger`（仅拦缺失/过短/无区分度泛词）与 `overlapping_lesson_trigger`（触发撞车），统一归入 `lesson_hygiene` 并在周反思预留保底名额；
  - 升级 `server/src/perception/ambient.ts`（对照国办发明电〔2026〕10号补齐 2027 法定表、2025–2030 民俗农历表、`MM-DD` 公历文化节点表含平安夜/圣诞/跨年夜等、`calendar_overrides.json` 支持单日与 `MM-DD` 增删/关闭/改回普通工作日及单条容错校验、四类明日拐点预告含「明日收假上班」），透传至 `hub.ts` 与 `pulse_snapshot`；
  - 新增 `lessons/` 可选枚举槽位 `when_mood` / `when_situation`（§3.3）：`server/src/memory/lesson_slots.ts` 单一真相源、写卡未知取值软提醒、Radar 合法槽位免检长度/泛词 + `invalid_lesson_slot` + 槽位相同撞车；
  - 基线数据沿用 2026-12-27 100 轮离线回放基线（见 `git show 7c7b091:STATE.md`），后续开启 Slice 2/3 前可在部署者本地回放库手动运行 `bun run eval:recall-replay` 对比。
- [x] **Slice 2（`lessons/` 两段式 `hint_only` 召回、生命周期闭环与线上行为体检）**：
  - 以 `recall.lessons.deliveryMode = "hint_only"` 落地 Dynamic Tail `<lesson_hints>` 索引召回（最多 4 条、独立于 `<recalled_memories>`、不提前累加 `card_index.access_count`）与主动 `read` 固化；
  - 新增 `server/src/memory/lesson_lifecycle.ts` 实现路径归一化、会话级已读/已固化排除、`updated_at > seenAt` 变更重提、换 `sessionId` 清零、同情境 2 次未读退避（30m，切活动/跨时段/到期/改写立即解除）；
  - `tool_result_folding.ts` 增加 `read(lessons/*)` 短卡（`<= 1500` 字）免折叠保护；客户端 `recall_feedback_bar.dart` 与后端 `getTurnRecallTraces` 接入 `lesson_hint`/`lesson_pin` 轨迹展示与标注；`radar.ts` 落地基于 `recall_traces`/`recall_feedback` 的 E1/E2 行为信号体检（多次 `noisy` > 高推送零采纳/反复退避 > E0 静态硬伤）喂给周反思并屏蔽非反思 `bedtime`。
- [x] **Slice 3（`<situation>` 情境隔离注入 + 槽位/自动提取 + DB `v19` + 启用 `hybrid` 自动 pin）**：
  - `db.ts` 迁移 `v19` 为 `card_index` 增加 `situation_triggers` 列、为 `recall_traces` 增加 `situation_states` 列、为 `recall_logs` 增加 `situation_states_json` 列；`memory/index.ts` 同步索引与旧库一次性补算回填（`index:lesson_situation_triggers_v19`）；
  - `lesson_slots.ts` / `frontmatter.ts` / `memory/index.ts` 落地 `when_to_recall` 0-token 自动标签提取（仅宽松候选拉入、绝不参与跨字段 AND 拦截）与可选手写槽位（`when_activity` 归一化 `cinema -> cowatch`、`when_time`、`when_perception`、`when_mood`、`when_situation`）严格同字段 OR / 跨字段 AND 匹配；
  - `prompts/recall-gate.md`（v6）新增 `# lesson_relevance`、`# needs_memory` 隔离红线与 10 个枚举槽位双边判据；新增 §3.3 合成夹具（10 枚举 × ≥10 正例 + 4 组易混负例）与手动验收 CLI（`bun run eval:lesson-slots`）、按需单卡“带卡 vs 裸跑”对照 CLI（`bun run eval:lesson-ab`）及 `eval:recall-replay` `situation_hint_only` / `situation_hybrid` 变体（均支持部署者按需手动实跑，不进 CI）；
  - `recall.ts` / `direct.ts` / `perception/hub.ts` / `store/events.ts` 接入 `<lesson_situation>` 严格隔离（`needs_memory = false` 时 0 普通记忆误召回、零额外往返复用单次 Decision）、Segment 2 内部 `lesson_pin` 合并渲染（`<pinned_lesson>` 与首轮前缀字节一致保 KV Cache 与多厂商角色交替，聊天列表 / HTTP / `event_fts` / `verbatim` / 整理话单严格隐藏，reroll/软删联动），已支持 `recall.lessons.enabledMoods` / `enabledSituations` 枚举白名单配置；在部署者实跑 `bun run eval:lesson-slots` 完成真实模型 §3.3 精确率 ≥ 0.9 验收前，默认仍保持 `deliveryMode = "hint_only"`（验收通过后切至 `"hybrid"` 并按需填入达标白名单），已通过 `spec14_slice3.test.ts`（含 100 轮合成离线回放对照 `hybrid` vs `hint_only` 与 0% 安静轮误召回增量）验收。
- [x] **Slice 4（User Habit 0-Token 基线 + 客户端账本 UI + `habit.*` 触发器）**：
  - 新增 `server/src/perception/habit_profile.ts`（`workday` 21d / `offday` 56d≥5天、排除主动唤醒后 30m 回复、中位数+IQR、中性措辞、`dataBasis` 区分）；
  - 绑定 `perception.enabled` + `perception.habit.enabled`（默认关闭），在 `/api/v1/perception/ledger` 与 Flutter 感知账本页展示并支持一键清除；
  - 在 `mood/schedule.ts` 与 `extensions/schedule.ts` 注册 `habit.stay_up_late`（每晚限 1 次）、`habit.unusually_quiet`（跨时区/出远门暂停）、`habit.first_active` 并补齐单测。
