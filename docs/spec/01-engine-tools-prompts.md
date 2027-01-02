# Spec 01 · 引擎、模型路由、三层工具与第一人称 Prompt 规程

> **状态**：现行活契约
> **版本**：v1.3（2026-11-30，同步 MEMORY v1.0 / ARCHITECTURE v0.9：补全 `openrouter`/`models`/`modelOverrides`/`decision`/`image_gen` 与 `thinking.level: "auto"`、正式 OAuth 路由 `/api/v1/llm/oauth/*`、Tier 1 功能分组排序、Static Prefix 内嵌 `<self>`/`<user>`/`<user_prompt>` 与 `<core>` 结构、Dynamic Tail 全量标签、8,000 字四层 `<continuity>`、两步式 `bedtime` + 独立纯净 `gist_pass`、无 `escalateToConfirm` 签名及最新 Prompt 版本表）
> **上游契约**：[`CAPABILITIES.md`](../CAPABILITIES.md) v1.4 · [`ARCHITECTURE.md`](../ARCHITECTURE.md) v0.9 · [`MEMORY.md`](../MEMORY.md) v1.0 · [`API.md`](../API.md) v0.9
> **负责模块**：`server/src/llm/`、`server/src/engine/`、`server/src/tools/`

---

## 1. `@earendil-works/pi-ai` 凭证管理与 5 槽位模型路由

### 1.1 凭证与配置分离（安全红线）

- **`<dataDir>/config.json`**（不含明文密钥与 OAuth Token，可安全排障/导出）：存放模型槽位映射、Provider 端点、超时与降级策略。
- **`<dataDir>/credentials.json`**（文件权限强制 `0600`，严禁写入 Git、日志或 SSE）：存放 BYOK API Key 与 `pi-ai` OAuth `access_token` / `refresh_token` / `expires_at`。
- **对话与工具全链路源头凭证脱敏（`server/src/core/redact.ts`）**：
  - 用户发送/编辑消息当轮在内存中向主对话模型传原文，但落盘 `events`、生成召回查询（避免写入 `recall_traces` 或外发给 Embedding/Decision）、以及发起 `digest` 附件摘要前统一脱敏为 `[已隐藏:<类别>]`；若多步工具中途失败构造 `TurnCheckpoint` 断点快照，构造前同步清洗快照中的全部消息与思考，绝不把明文带入重试；
  - 助手回复正文、`thinking`、`metadata`（含 `toolCalls`/`journalSteps`/`shares`/`attachmentDigest`）、导入回放与整理话单在入库/喂稿前统一脱敏；实时 SSE 流式分片（`turn.text`/`turn.thinking`）面向当前发消息的用户屏幕不做跨分片滑动窗口脱敏以保零首字延迟，但若当轮涉及脱敏，落盘/出错结束时自动从 `SseHub` 500 帧断线重放缓冲清除该轮流式分片（重连端直接消费已脱敏的 `message.created`）；
  - `ToolRegistry.invoke()` 对非 Tier 1 记忆读取类工具（`bash`、`fs_*`、`web_fetch`、外部 `mcp.*`、`memory_history` 等）的 `output` 以及对外 `/mcp` 的 `memory_history` 输出在返回前即时脱敏。

```ts
export interface LlmConfig {
  providers: Record<string, {
    kind: "anthropic" | "openai" | "google" | "google-vertex" | "openrouter" | "openai-compat";
    authMode: "oauth" | "api_key";
    baseUrl?: string;           // 自建或兼容网关必填
    vertexProject?: string;     // Google Vertex AI 可选 GCP Project ID（未填 Express Key 时走本机 ADC）
    vertexLocation?: string;    // Google Vertex AI 可选区域（如 global / us-central1）
    models?: string[];
    modelOverrides?: Record<string, Partial<ModelCapabilities>>;
  }>;
  slots: {
    chat: ModelRef;             // 主对话（必填）
    chatCandidates?: ModelRef[]; // 可选聊天框下拉快捷切换池（区别于自动降级链 fallbacks）
    fallbacks?: ModelRef[];     // 可选主备模型降级链（主模型重试耗尽后按顺序切备用，切换点广播 turn.model_switched）
    memory_task?: ModelRef;     // 缺省自动继承 chat（整理轮 + 梗概轮共用）
    digest?: ModelRef;          // 可选附件摘要模型（后台异步归档摘要严格要求显式配置不回落 chat；前台同步代理仅在主模型不支持该模态时按 digest -> 显式 memory_task 解析，绝不回落 chat；详见 Spec 11）
    decision?: ModelRef;        // 可选门控/精排/体检雷达分类器槽位（如 gemini-decision-1）
    embedding?: ModelRef;       // 缺省启用 SQLite FTS5 2-gram 纯字面降级
    image_gen?: ModelRef;       // 可选自主生图槽位（Google 原生生图模型与中转站；严禁隐式回落 chat）
  };
  thinking: {
    enabled: boolean;
    level?: "auto" | "off" | "low" | "medium" | "high"; // 推荐面向 UI 的离散思考档位；缺省按 enabled 映射
    budgetTokens?: number;      // 仅对支持自定义思考预算的厂商生效
  };
  contextLimits?: {             // Ring 1.5 聊天 vs 独处双上下文换段上限（默认按模型窗口 75%）
    chat?: number;              // 如 80_000（聊得短一点细节不易被冲淡）
    solo?: number;              // 如 200_000（独处读长文/浏览时更宽裕）
  };
}

export interface ModelRef {
  provider: string;             // 对应 providers 键名
  model: string;
  temperature?: number;
  maxTokens?: number;           // 缺省时官方目录模型沿用目录上限；自定义/兜底模型（含 openai-compat）默认 16384，给推理思考链与多步写卡留足余量
}
```

### 1.2 OAuth 远程授权与单飞刷新（Ring 1.5 启用；Ring 1 先用 BYOK / 本机凭证）

1. **Ring 1 简化**：先支持 `credentials.json` 写入 BYOK API Key 或本机既有凭证即可跑通主对话。
2. **官方白名单 OAuth 与单飞刷新**：通过 `/api/v1/llm/oauth/{providers,start,sessions/:id,submit,disconnect}` 仅放行官方白名单 `openai`（Sign in with ChatGPT）与 `openrouter`（PKCE），支持本机回调与远程手动粘贴回调 URL，提前按 `provider` 互斥锁自动续期；刷新失效时推 `turn.error { code: "AUTH_EXPIRED" }`。

### 1.3 标准错误码与异常降级表

| 槽位 / 场景 | 异常类型 | 标准错误码 / 降级行为 |
| :--- | :--- | :--- |
| `chat`（主对话） | OAuth 失效 / Key 无效 | SSE 推 `turn.error { code: "AUTH_EXPIRED", retryable: false }`，引导进设置更新凭证 |
| `chat`（主对话） | 429 限流 / 5xx / 上游异常断流 | 指数退避重试 2 次（`1s`、`3s`）；若配置了 `slots.fallbacks` 则按顺序自动切换备用模型（仅在相对上一条助手回复的模型发生变化时广播 `turn.model_switched`）；全部耗尽、上游非用户中止断流或在工具步骤后空返时均不误落盘未完成步骤，先保存内存检查点再推 `turn.error { code: "RATE_LIMITED" \| "PROVIDER_ERROR", retryable: true }` 并支持客户端原地无痕重试（`POST /turns/:turnId/retry`，含 `reroll` 失败断点续跑，不重复插入用户消息；同一未编辑 `userEventId` 的重试与 `reroll` 复用首轮召回快照并克隆 `recall_traces`，不重复调用 Embedding/Decision） |
| `chat`（主对话） | 上下文接近/超出上限 | **先同步执行 `daily_wrapup` 整理旧段**（期间广播 SSE `turn.rollover { phase: "wrapping", reason }` 供前端显示「正在收拢这段记忆…」），整理成功后再切新 `session_id`（持久化 `active_session`，首轮冻结注入 `<continuity>`）；遇到 `CONTEXT_OVERFLOW` 且当前段存在历史时，完成整理换段后当轮自动重试一次；仅当单轮输入本身超限或整理失败时推 `turn.error { code: "CONTEXT_OVERFLOW", retryable: true }`；75% 换段或手动换段若整理失败则保留原 `session_id` 不硬切防失忆 |
| `chat`（主对话） | 用户点击中止 | 触发 `AbortController`，落盘已生成的前缀正文（标 `metadata.aborted = true`）并推 `turn.done` |
| `chat`（主对话） | 输出达到上限截断（`stopReason === "length"`） | 若未产出任何正文、表达或分享（或工具步骤之后的续跑步未产出任何正文），不落盘空白/未完成步骤，保留断点检查点并推 `turn.error { code: "PROVIDER_ERROR", retryable: true }` 提示调大 `maxTokens` 或降低思考深度；若已流式输出部分正文则正常落盘并标 `metadata.truncated = true` |
| `memory_task`（写作轮） | 写作阶段模型错误 / 超时 / 输出截断（`stopReason === "length"`）或仅输出思考无正文与工具调用 | **严格回滚本次未提交的磁盘改动，不推进 `task_cursors`**，记录告警日志，等待下次触发重试 |
| `memory_task`（Ring 1.5 复核） | 复核/修订调用超时、报错或 JSON 不可解析 | **非阻塞降级**：仅记录告警日志，**绝不回滚阶段 A 已落盘的合法卡片**，正常提交阶段 A 改动并推进游标 |
| `decision`（门控/精排/体检雷达） | 显式配置的 `decision` 槽位超时或接口报错（且调用方自身未中止 `signal`） | 若显式配置了不同的 `digest` 轻量槽位，自动降级至 `digest`（`digest-fallback:<provider>/<model>`）完成分类（绝不回落至昂贵 `chat` 槽位）；未配置 `digest` 或调用方自身超时中止时按各调用点平滑降级 |
| `embedding` | 未配置 / 超时（`> 2500ms`）/ 报错 | Ring 1 静默降级为全卡目录直扫（小库 + 健康 Decision）或 SQLite FTS5 2-gram 字面检索，绝不阻塞主对话 |
| `image_gen`（自主生图） | 未配置 / 非 Google Provider / 上游超时（`90s`）或报错 | **严格不回落 `chat` 槽位**；`generate_image` 返回 `{ ok: false, output }` 可读提示（不中断主对话），由 Psyber 自然说明或继续文字回复 |

---

## 2. 三明治上下文拼装、Prompt Cache 稳态与换段结晶规程

### 2.1 三段式结构与 Cache 断点位置

发往 `pi-ai` 的完整请求严格分为三段，保证整场会话前 80%+ Token 稳定命中 Prompt Cache：

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ [Segment 1 · Static Prefix] —— 整会话快照锁定，严禁盘中回改              │
│   · 请求参数 tools[]：固定 Tier 1 工具（按 TIER1_TOOL_ORDER 冻结，常规 12 │
│     工具，启用内置 web_search 后 13 工具：glob, grep, read, write, edit,│
│     express, share, fs_read, fs_write, fs_edit, [web_search],           │
│     tool_search, tool_call）                                            │
│   · 请求参数 system：                                                   │
│     1. System Base Prompt（`prompts/main.md`，单遍代入 {{self_profile}}  │
│        `<self>`、`{{user_profile}}` `<user>` 与可选 `<user_prompt>`）   │
│     2. <core> `memory/core/{boundaries,mirror,open,glossary}.md` 与     │
│        `core/state.md` 长期主线                                         │
│     3. <stickers> 可用贴纸稳定快照（id+语义与画面，≤32 条 / ≤1200 字） │
│     4. <continuity> 换段/续接自传连续性快照（新段首轮定格，整段不变）    │
│     5. <session_baseline>（Layer 1 低频稳态底账，同会话冻结一次）：      │
│        `<short_term_state>`、`<upcoming_dates>`、`<user_status>`、       │
│        `<resident_status>`、置顶 `<desk>`、在读/在看 `<activity_hub>`；  │
│        默认按 `session_id` 持久化于 `active_session` 以保重启不断缓存    │
│        （首轮成功完成后落盘；设 `config.persistSessionBaseline = false`  │
│        或环境变量 `PSYBER_FRESH_BASELINE=1` 时重启重算并清掉旧快照）   │
│   ★ CACHE BREAKPOINT #1（落在 system 末尾打 ephemeral，一并锁定 tools[]）│
├─────────────────────────────────────────────────────────────────────────┤
│ [Segment 2 · Append-Only History] —— 映射为 messages[]，严禁回改历史消息 │
│   · 仅按当前 session_id 完整回放本段真实对话（正文 + express + 工具结果）│
│   · Layer 2 `<turn_event time="..." gap="...">`：随轮一次性固化进用户   │
│     消息或非静默 `wake_trigger` 的 `metadata.turnEnvelope`（兼容旧版     │
│     `metadata.timeHint`），承载时间间隔、同屋近况、系统事实（含分享已读  │
│     与批注/纸条拆阅回执）、书桌/架子增量、抽屉开放标题、Layer 1 盘中漂移 │
│     （含跨日清空）与 Static Prefix 变更一次性补丁；仅非静默完成后落盘并  │
│     推进游标；静默 `wake` 仅落纯时间/间隔自闭合标签，绝不固化未消费事件 │
│   · 内部 `lesson_pin`（Spec 14 Slice 3，`hybrid` 高置信静默固化，≤2 张/轮）：│
│     以独立 `kind = "lesson_pin"` 落盘 `events`（UI/导出/搬家/原话检索严格隐藏），│
│     回放时合并渲染为紧邻该轮 `user` 消息前缀的 `<pinned_lesson>` 块（与首轮 │
│     字节一致），杜绝连续同 role 或非法中间 system 消息并保前缀缓存稳定       │
│   ★ CACHE BREAKPOINT #2（动态落在「倒数第 1 条已落盘 assistant 消息」末尾）│
├─────────────────────────────────────────────────────────────────────────┤
│ [Segment 3 · Dynamic Tail] —— 每轮注入当前最新 user 消息，严禁进 system   │
│   · `<turn_event>`（当轮若触发则置顶；`<turn_event>` 内闭合标签自动转义）│
│   · 用户原始输入正文（纯自然原话，不包任何人工 tag）                     │
│   · 贴纸 / 图片 / 语音条多模态或语义标注块                               │
│   · <runtime_context>（Layer 3 极简实时脉搏，单轮多步循环内仅首发携带）  │
│       ├─ <runtime> 本地时间（YYYY-MM-DD HH:mm）、星期、作息、门态、     │
│       │            未读纸条数（`notes=0` 省略）及可选属性                │
│       │            （urgent / user_dnd / eval_mode）                     │
│       ├─ <urgent_channel> 关门紧急通道一次性送达提示（若有）            │
│       ├─ <schedule_due> / <schedule> 到点闹钟与 Psyber 自主作息表（若有）│
│       ├─ <perception> 开启余光感知时的防抖单行近况快照（若有）          │
│       ├─ <music> 内置播放器放歌/白噪音与 3 句实时歌词窗（若有）         │
│       ├─ <eval_notice> 开启召回评测透明告知时的客观提示（若有）          │
│       ├─ <events_notice> 仅保留待审批抽屉查阅请求（批完即消）           │
│       ├─ <door_notes> 未读门缝纸条正文（id > door_notes_read，带模糊时间）│
│       ├─ <recalled_memories> 双轨召回卡片块（含高敏标签与 disputed 提示）│
│       │            及按需原话证据切片（经 Decision 精排把关）            │
│       ├─ <lesson_hints> 经验卡索引提示（默认 `recall.lessons.deliveryMode =  │
│       │            "hint_only"` 全部命中 / `"hybrid"` 边界命中，最多 4 条，│
│       │            按需 `read` 固化进本会话；已读/已固化免重提、改写重提、 │
│       │            同情境 2 次未读 30m 退避；`"hybrid"` 高置信结构化/显式活动 │
│       │            命中直接静默固化进 Segment 2 `<pinned_lesson>`，验收后开启）│
│       ├─ <active_activity> 活跃活动状态（内嵌 <cowatch_relay>）+ Tier 2 │
│       └─ 条件模式标签（`<genesis_mode>` 或 `<wake_mode>`，按需拼入）     │
│   · 可选 `<style_anchor>`：开启 `dynamicStyleAnchor` 且 `chat` 模式或    │
│     活跃伴看 `wake` 时读取 `memory/core/style_anchor.md`（≤200 码点，    │
│     留空即关闭，不回退）；通用独处 `wake` 不注入                         │
│   （本段完全不设 Cache 断点，每轮动态变化）                             │
└─────────────────────────────────────────────────────────────────────────┘
```

### 2.2 Segment 3 组装顺序与单轮多步调用规程

1. **协议层映射铁律（防 Cache Breakpoint #1 击穿）**：
   - Direct Engine 在拼装发往厂商的 API 载荷时，**Segment 1 必须映射为独立 `system` 字段**（并在其末尾注入 `cache_control: { type: "ephemeral" }`）；
   - **Segment 3 绝对禁止追加到 `system` 字段**（否则每轮动态变化将导致 Breakpoint #1 每轮失效重计）。Segment 3 **必须作为当轮最新一条 `user` 消息的正文发送**。
2. **User 消息结构：原话置顶，语境置底**：
   - 对方的话必须最先映入眼帘，不包任何额外 XML 标签（如 `<user_input>`），保持人类自然说话的原生质感；
   - 界面与环境语境全部打包在底部的 `<runtime_context>` 块中：
     ```text
     今天下班路上碰到一只三花猫，特别黏人，拍给你看！
     
     <runtime_context>
     <runtime time="2026-10-22 18:15" weekday="周四" circadian="清醒" door="open" notes="0" />
     <recalled_memories>
     - episodes/2026/10/15/ep-cat.md (kind: episode): 上个月在小区车库也喂过一只流浪猫。
     </recalled_memories>
     </runtime_context>
     ```
3. **单轮多步（Multi-Step Tool Loop）免重复注入**：
   - 当模型在当轮触发工具调用（如 `tool_search` 或 `read`）时，系统向模型回传的 `tool_result` 消息中，**严禁再次重复追加 `<runtime_context>`**；
   - 本轮对话的完整语境已在上文首条 `user` 消息中提供，`tool_result` 保持纯粹干净，节约 Token 并防止注意力发散。
4. **`<door_notes>` 注入载体与 `door_notes_read` 推进时机**：
   - 当存在 `events.kind = 'door_note' AND id > task_cursors['door_notes_read']` 的未读纸条时，在 `<runtime notes="N" />` 报数量的同时，于 `<door_notes>` 块中按时间顺序注入未读纸条正文与 `vagueWhen` 模糊时间（格式如 `- [昨天 · 门缝纸条] <正文>`）；
   - **`door_notes_read` 仅由具备对外表达与 `door` 权限的交互/唤醒轮（`chat` / `wake`）推进**：只要该轮正常完成（**包括 `wake` 亲眼看过纸条后自主决定不回并输出纯 `<aside>` 或兼容 `[SILENT]`**），即推进至已注入的最大纸条 `event.id`（仅模型报错/超时未完成时不推进，避免同一张已看过却不想回的纸条在下次唤醒反复弹出）；静默整理轮（`daily_wrapup` / `bedtime`）可照常读取 `door_note` 记记忆，但**不推进 `door_notes_read`**，确保Psyber下次醒来时仍能看到门口纸条并自主决定是否回应或开门。
5. **Layer 2 `<turn_event>` 一次性消费与 Static Prefix 变更补丁**：
   - 若盘中通过 `edit`/`write` 修改了 `core/{self,user,boundaries,mirror,open,state,glossary}.md` 或贴纸库，Segment 1 快照保持冻结不改（保护 Breakpoint #1），增量变更与 Layer 1 基线漂移（含跨日短期状态更新/清空、`userStatus` / `residentStatus` 实质变更）在下一轮以 Layer 2 `<turn_event>` 一次性播报；
   - `metadata.turnEnvelope` 与全部游标（`events_notice`、`desk_seen_at`、`hub_seen_at`、`user_drawer_titles_seen_at`、`house_presence_seen_at`）、基线快照（含持久化回写 `active_session.sessionBaselineSnapshot`）及 `prefixDelta` 消费**统一推迟到非静默轮次成功落盘（`producedNonSilentTurn`）后执行**（首轮 `<session_baseline>` 则在首轮正常完成含静默唤醒后持久化）；静默 `wake` 仅落纯时间/间隔自闭合标签，`wake` 会同时查询非静默与含静默唤醒的上一次互动时间并取更近值计算间隔；`core/state.md` 长期主线按 `lastAnnouncedStateLongTerm` 追踪，避免失败重试跳过游标或 `A -> B -> A` 改回漏通知；
   - **去噪与隔离护栏**：仅在确实存在活跃 `cinema` 伴看会话且双方 `mode="together"`、`status="doing"` 时跳过自动同步进度刷屏 `<turn_event>`，`HousePresenceTracker` 仅在摘要实质变化（`changedAt`）时触发增量（`<house_presence>` 同口径使用 `changedAt`），同部书架进度按 `itemId` 且同状态（`doing`/`done`）在单轮信封内去重；传给 `recallMemories()` 的 `recentTurns` 须先剥离 `<turn_event>` 块，防系统标签与进度噪音挤占召回查询窗口；`leave_door_note` 在轮次内通过 `pendingDoorNotes` 延迟到本轮审计/回复落盘后写入，保证 `wake_trigger / tool_step / tool_result -> wake/chat -> door_note` 单调 `seq` 时序。

### 2.3 Extended Thinking 思考流在单轮多步与跨轮沉淀的处理

针对带显式思考流的模型（如 Claude Extended Thinking、DeepSeek R1）：

1. **单轮多步工具循环内（Turn-Internal）：完整回传延续思路**：
   - 当模型在工具调用前输出了 `thinking` 内容时，引擎在收到工具结果继续调用下一步模型时，**必须将前一步 assistant 消息里的 `thinking` 块原样保留并带上签名（signature）发回厂商**；
   - 这是保证模型推理逻辑不中断的刚需，也是 Anthropic 协议对带工具思考调用的硬性合规要求（缺失会导致 400 校验报错）。
2. **跨轮持久化与历史回放（Cross-Turn）：剥除思考，按需摘要历史附件，记录用量**：
   - 单轮生成完毕后，思考全量文本落盘至 `psyber.sqlite` 的 **`events.thinking` 独立列**（与 `MEMORY.md` §7 一致），供客户端展示折叠思考卡；当轮的 `express` 记录、可回放的 `tool_calls` / `tool_results` 以及真实消耗统计 `usage`（`{ model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, estimatedCostUsd }`）完整落盘至 `events.metadata` JSON；
   - **附件并行摘要、会话前缀锁与按需复看/重听（Ring 1.5）**：带有图片或短视频抽帧的用户消息在当轮携带 `[图片引用: media:<hash>]` 与多模态原件发给主模型（当轮多步工具循环内不摘原图，吃满当轮 KV Cache）。若显式配置了 `slots.digest`，则在消息落盘瞬间**与主模型并行**调用轻量 `slots.digest` 生成简洁客观文字描述并回填至 `events.metadata.attachmentDigest`（零额外首字延迟）；在后续跨轮拼装 Segment 2（`Append-Only History`）时，历史消息自动剥离 base64 原件，改以 `[图片 media:<hash> · 摘要：...]` 呈现，并在首次渲染时施加**会话级前缀锁**（若极端秒回时摘要尚未完成，本会话锁定 `[图片 media:<hash>]` 不中途改写防缓存击穿，摘要照常落库供 `bedtime` 整理与换段 `<continuity>` 使用）。针对桌面客户端录制的系统正在播放音频片段（`voiceClip.source = "system_audio"`）与语音条，若主模型本身支持音频输入（如 Gemini / 支持 `input_audio` 的协议），当轮直接通过底层载荷钩子将原始音频附给主模型“亲耳聆听”，同时后台并行由 `slots.digest` 生成听觉摘要供后续跨轮复用；若主模型不支持音频输入，则当轮自动改由 `slots.digest` 先完成听觉摘要后注入上下文；跨轮历史中音频同样剥离 base64 并保留 `[音频引用: media:<hash>]` 与文字摘要。若 Psyber 后续需要核对画面细节或重听历史音频，可通过 Tier 3 只读工具 `view_media(mediaId)` 在当轮 `toolResult` 中临时重新载入原图或音频原声（不支持音频输入的主模型自动降级调用音频摘要通道重听并返回客观描述），下一轮自动回收；同理，Psyber 通过 `music_listen`（全曲或按播放进度/指定时刻切片回溯）与 `cinema.get_frame_at(include_audio: true)`（伴看 60 秒内存环形缓存音频回溯）获取到的音频同样落盘 `media/` 保留 `[音频引用: media:<hash>]`（供客户端回放与后续 `view_media` 重听），当轮按主模型音频能力直听或自动降级 `slots.digest`（整首歌曲适当放宽超时至 60s 与输出长度上限至 750 字），跨轮自动回收原始 base64 保住 Prompt Cache；
   - **历史工具返回跨轮折叠与会话前缀锁（`toolResultFolding`）**：SQLite `events` 表始终完整保留原始 `tool_result.content`（真相源不动，供排查与冷写 `tidy` 消费；热写整理则共享该折叠视图以命中 Prompt Cache），当轮多步工具循环内也保持全量原文；跨轮进入 Segment 2（`Append-Only History`）时，`DirectEngine.buildHistoryMessages()` 按 `config.toolResultFolding`（默认开启：`fallbackCharThreshold = 2000`、`alwaysFoldMinChars = 300`、`preserveBookNotesMaxChars = 800`）做确定性视图折叠并施加会话级前缀锁（`historyToolResultCache`，仅随换段清空），卡在每轮结束剥离 `<runtime_context>` 的自然切点一次性落定，避免滑动窗口中途改写历史击穿 Prompt Cache。分层规则：① **必折「过眼原料 / 说明书」类**（执行成功且达到 `alwaysFoldMinChars` 即折：`hub.book_read_chapter` 保留书名/章号/段号/`item_id`/完章提示及末尾已解锁 `本章批注：` 上限 `preserveBookNotesMaxChars` 字；`music_listen` 播客文稿模式保留标题/节目/时长/页码/起止时间戳/`id`；`web_fetch` 保留标题与最终 URL；`mcp.huashu-chrome.{snapshot,read_text,query}` 等浏览器抓取工具保留工具名/标题/URL；`tool_search` 剥离冗长 `params` JSON 仅留检索词与命中工具名清单；`memory_schema` 保留已查阅存根与紧凑子目录速览）；② **按字数兜底折**（未命中保护白名单的成功返回超过 `fallbackCharThreshold`，如 `read`/`fs_read`/`chat_history`/`grep`/`bash`/`web_search`/`hub.book_toc` 等，保留工具名、脱敏关键入参、总字数与短开头预览）；③ **明确不折**（全部 `tool_step` 入参、写入/批注/进度/门缝纸条/分享/表达/门状态/日程等产出与回执类工具、`read` 成功读取归一化 `lessons/*` 且原文 `<= 1500` 字的短经验卡（确保已读经验在整场会话中保持可读），以及未超兜底阈值的失败报错）。
   - 当开启下一轮对话（或服务重启后重建会话）拼装 Segment 2（`Append-Only History`）时，**必须将历史轮次中的 `thinking` 块剥除**，仅回放最终回复正文、`express` 具身记录与工具调用/（经上述规则折叠后的）工具结果；
   - 彻底防止历史长程对话被数万 Token 的陈旧思考与重复历史大图污染，大幅节约输入计费并稳固历史缓存。

### 2.4 Prompt Cache 稳态原则（已移除 4 分钟保活探测与 25 分钟温热换段）

> **精简决策（2026-11-20）**：厂商 Prompt Cache TTL 与计费策略随时演进，不再将业务逻辑绑死在 5 分钟 TTL 上。**已移除 4 分钟 1-token 保活探测与 `>40k & 25min` 温热换段规则**；仅通过 Segment 1 固定不变 + Segment 2 只追加的天然结构自然吃满缓存。

### 2.5 拒绝旁观者摘要：同步收尾换段（Rollover）与自传连续性 `<continuity>`

彻底摒弃用第三人称小模型写损耗性“上下文摘要”的陋习。在 Psyber 中，**记忆只能由Psyber 本人以第一人称产生**；且宁可短暂等待旧段收尾写完记忆，也绝不抢着让 AI 用缺失上下文的“失忆新段”回复用户。

1. **换段（Rollover · 换新 `session_id`）触发条件**：
   - **① 上下文阈值 / 溢出换段**：本轮实际生效模型的累计 Token 超过 `min(模型窗口 * 75%, contextLimits.chat)`（独处轮取 `contextLimits.solo`），或触发 `CONTEXT_OVERFLOW` 时；
   - **② 每日睡前整理后换段**：进入作息睡眠窗完成 `bedtime` 整理（或因夜间关机错过 `bedtime` 而在次日补整理完成）后，只要库中**没有晚于本次 `bedtime` 已消化游标的新对话**，即自动切入 `fresh: true` 的新 `session_id`（无论服务是否重启过；若用户已在补整理期间提前开口聊起新话题，则不中途打断）；**若尚未完成 `bedtime` 整理，绝不因单纯跨日闲置截断未整理的原始对话**；
   - **③ 用户手动「存记忆换段」（Ring 1.5）**：用户通过 `POST /api/v1/chat/wrap-up` 主动收尾当前段落时，同样先同步整理完当前段落再切新段。
   - *状态卡不走换段等待*：对方亲口说的恢复或变更，Psyber在对话当轮即顺手更新状态卡。
2. **先同步收尾整理、再切新段（保证连续性且单向锁零死锁）**：
   - 触发换段（阈值 / 溢出 / 手动）时，Direct Engine 先广播 SSE `turn.rollover { phase: "wrapping", reason }`（客户端展示「正在收拢这段记忆…」），在 `turnMutex` 内同步执行 `daily_wrapup`（循环排空至换段截止序号 `cutoffSeq`，避免提前吃掉排队中的下一条用户消息）并 `git commit`；
   - **整理成功后**才切入新 `session_id`，持久化 `active_session` 状态（`{ sessionId, fresh: true, carryOverUntilSeq, continuity: null }`，存入 `task_cursors['active_session']`），清空静态前缀缓存、工具会话白名单（`scope: "session"`）与用量水位，并广播 `turn.rollover { phase: "done", oldSessionId, newSessionId, contextUsage }`；
   - **整理失败兜底**：75% 换段或手动换段若整理失败/超时，**保留原 `session_id` 不硬切**并广播 `turn.rollover { phase: "error" }`；`CONTEXT_OVERFLOW` 时若整理成功且当前段有历史，则立刻在新段自动重试本轮一次，仅当新空段本身仍超限或整理失败时推 `turn.error { code: "CONTEXT_OVERFLOW" }`；
   - **单向锁防死锁**：主对话换段严格按 `turnMutex -> tidyMutex` 顺序加锁；后台 `bedtime` 完成回调 `onBedtimeCompleted` **必须在释放 `tidyMutex` 之后**触发，从结构上杜绝循环等待；
   - **排队新消息不拒收、不串段**：收尾期间用户仍可正常 `POST /api/v1/chat/messages`（`202`），落盘后的排队消息在轮到执行时若检测到已切新段，自动重绑至新 `session_id`，绝不落进旧段过渡原话导致双发。
3. **新会话 `<continuity>` 连续性块（冻结在 Static Prefix 末尾）**：
   - 新段 `fresh === true` 期间只记录 `carryOverUntilSeq`；等到**新会话第一轮真正开口时**才惰性组装 `<continuity>` 并落盘定格至 `active_session.continuity`（同时置 `fresh = false`），后续同段与短停重启字节级复用，既吃满 Cache Breakpoint #1，又绝不在 `messages[0]` 伪造 `assistant` 消息破坏模型角色交替。
   - `<continuity>` 由 `server/src/memory/gist.ts` 按预算从远到近零重叠拼装（详见 `Spec 02` §2.3）：
     - **四层自传梗概金字塔（总预算 `DEFAULT_GIST_CHAR_BUDGET = 8,000` 字，80% 即 `6,400` 字软水位；单条读时防跑偏截断上限：天 `400` / 周 `600` / 月 `900` / 年 `1300` 字）**：按 `covered_until` 动态过滤已向上覆盖的下层，严格按「`gists/years/` + 未被年覆盖的 `gists/months/` + 未被月/年覆盖的 `gists/weeks/` + 未被周/月/年覆盖的 `gists/days/`」拼接，天然零重叠；
     - **【最近的经历】（预算 `≤ 1,800` 字）**：仅收录**晚于最后一条日梗概日期（`day > lastGistDay`）**的活跃 `episodes/` 卡片正文（透出 `felt` 字段，严禁回流 `sensitive/` 与 `reflections/`；**旧天 `episodes/` 与 `threads/` 全部交给双轨召回按需检索，不占开局预算**）；
     - **【上一段末尾的原话】（预算 `≤ 2,000` 字）**：按 `seq <= carryOverUntilSeq` 从旧段末尾向前按字符预算截取真实对话，按模糊时间分组，仅用于无缝接住刚说完的话头与语气。

---

## 3. 主对话 vs 静默整理轮并发锁与 Git 提交隔离

为防止「用户正聊着天 + 后台整理轮正在写卡/复核/回滚」造成磁盘竞争或 Git 误提交，服务端实现两级极简锁：

### 3.1 锁模型

| 锁名称 | 作用域 | 行为规程 |
| :--- | :--- | :--- |
| **`ChatTurnLock`** | 单 Psyber 主对话（`chat` / `wake`） | 串行执行主对话轮；若上一轮仍在流式生成，新消息入待处理队列（或由用户显式 `abort` 中止旧轮）。 |
| **`MemoryWriteMutex`** | `memory/` 磁盘写操作 | 保护 `write` / `edit` / 整理轮提交与回滚。`read` / `glob` / `grep` **不加写锁**（纯只读无阻塞）。 |

### 3.2 整理轮原子协议与 C2.7 非阻塞写后复核

静默整理轮按单队列串行消费 `events`（支持**热写**延续主会话上下文，或冷写按模型窗口动态计算 `computeColdTidyBudgetChars()` 字符预算，每批独立提交推进游标）：

1. **材料装载（无锁）**：顶部注入 `<tidy_context>`（含目标日期 `YYYY-MM-DD`、中文星期，及 `bedtime` 的日梗概目标路径 `gists/days/YYYY-MM-DD.md` 与 8,000 字水位）；`formatTidyTranscript` 按粗时段与 `≥30m` 间隔分组（去除逐行精确时刻，冷写与回放统一附 `media/<hash>` 及图片/附件摘要提示）渲染游标后 `status IN ('active', 'retracted')` 对话；额外注入按当日过滤后的 `core/state.md`、`daily_wrapup` 防重用 `core/glossary.md` 与 `core/dates.md`、`threads/REGISTRY.yaml`、`entities/REGISTRY.yaml`、`lessons/REGISTRY.yaml`、`favorite/`/`lessons/` 现存子目录清单与 `favoriteWatermarkHint`。
2. **获取 `MemoryWriteMutex` 并开启 `MemoryTx`**：仅记录 `memory/` 下触碰路径（`touchedMemoryPaths`）及其写前字节备份；主对话只读（`read`/`glob`/`grep`）无锁放行；`checkTidyStageWritePath` 按阶段白名单执行代码级路径守卫（`daily_wrapup` 拦截 `gists/`、`reflections/`、`lessons/` 与 `core/{self,user,boundaries,mirror,open}.md`；无日反思的 `bedtime` 拦截 `reflections/` 与核心常驻画像）。
3. **两段式执行（`daily_wrapup` / `bedtime`）与 C2.7 非阻塞复核（阶段 B/C）**：
   - **`daily_wrapup`（或热写/冷写事实整理）**：阶段 A 加载 `<self>` + `<user>` + `prompts/tidy.md`（v21，内嵌 `_memory-schema.md` v11 机制透明说明与最小 Schema，转录中包含当轮心里话供挑选沉淀），冷写额外注入批量写卡工具 `write_episodes`、热写复用主会话 `tools[]` 支持单轮并行多次 `write`，完成情景切片、长期专卡分流与过期修订；阶段 A 成功后若 `config.review.enabled`（默认 `true`）且已注入 `reviewModel`，执行 `server/src/engine/review.ts` 阶段 B（无历史只读 `tools: []` 加载 `prompts/review.md` v4，按新建全文/旧卡 unified diff 构建审查输入，经 `filterReviewIssues` 确定性出处/路径硬过滤）；若有通过过滤的实质问题，在阶段 A 会话上续接阶段 C（加载 `prompts/revision.md` v4）由 Psyber 自主改卡或驳回（阶段 C 异常仅回滚阶段 C 增量，绝不回滚阶段 A）；
   - **`bedtime` 拆分**：先排空当日未整理对话 → 若触发深度日反思或 `<memory_radar>` 扫出线索，先跑一轮「反思与看板核实」（`BEDTIME_HOUSEKEEPING_STAGE_RULES`，禁写 `gists/`；触发日反思与独立日/周反思轮均注入共享 `buildCoreBudgetWatermark` 常驻核心区与偏长经验卡篇幅水位，且非周日顺延补跑周反思时统一将 `targetDay` 锚定回最近已完结周日防周号错位） → 最后进入**独立纯净时间梗概轮**（`server/src/engine/gist_pass.ts`，仅加载 `<self>` + `prompts/gist.md` v4 与 `read`/`write`/`edit` 3 工具，强制执行硬字数与格式门禁）。
4. **精准提交与游标推进**：
   - 若阶段 A 写作/梗概轮因模型报错/超时失败 → 按内存备份恢复 `touchedMemoryPaths` 并刷新索引，**不推进游标**，待下次重试；
   - 正常完成且 `touchedMemoryPaths` 非空 → 仅执行 `git add -- <...touchedMemoryPaths>` 与 `git commit -m "memory(<task>): <summary> [review: ...]"`（复核后缀按实际结果附 `[review: fixed=N, rejected=M]` / `[review: fixed=0, rejected=0]` / `[review: skipped]` / `[review: unparsed]`），随后在同一 SQLite 事务更新 `task_cursors`、刷新增量索引并释放锁。

---

## 4. 三层工具注册中心与统一权限审批状态机

### 4.1 注册接口（`server/src/tools/registry.ts`）

```ts
export type ToolTier = 1 | 2 | 3;
export type ToolSecurityLevel = "auto" | "guarded" | "confirm";

export interface RegisteredTool {
  name: string;                  // 全局唯一，Tier 2/3 建议 namespace.action（如 cinema.seek, bash.exec）
  tier: ToolTier;
  security: ToolSecurityLevel;
  description: string;           // 简短中文说明（供 tool_search 检索）
  tags: string[];                // 检索关键词
  parameters: JsonSchema;
  guard?: (args: unknown, ctx: ToolContext) => Promise<{ ok: true } | { ok: false; reason: string }>;
  execute: (args: unknown, ctx: ToolContext) => Promise<ToolResult>;
}
```

### 4.2 Tier 1 常驻工具（功能分组固定冻结，100% 稳态 Cache）

以下常驻工具固定声明在 Static Prefix 的 `tools[]` 中，按功能分组常量 `TIER1_TOOL_ORDER` 固定排序（**记忆 5 工具** `glob, grep, read, write, edit` → **表达与分享** `express, share` → **书桌/抽屉与文件读写** `fs_read, fs_write, fs_edit` → **内置联网搜索** `web_search`（配置 `webSearch.enabled && tavilyApiKey` 时热注册，未配置时不占坑） → **扩展调度** `tool_search, tool_call`），常规基线 **12 工具**（启用内置联网搜索后共 **13 工具**）。低频个签工具 `set_mood` 与 `door`、`customize`、空间清单/搬移工具 `fs_list`/`fs_move` 归入 Tier 3 扩展工具池；记忆 `write` 与 `glob` 继续保留在 Tier 1 以保障热写整理轮（Hot Tidy）直接复用主会话 `tools[]` 零缓存击穿。各工具安全级别（`security`）：
- **`auto`**：`express`、`share`、`web_search`、`glob`、`grep`、`read`、`tool_search`（只读、温和表达或一次性递阅，直接放行）；
- **`guarded`**：`edit` / `write`（沙箱路径守卫、禁覆写 `core/self.md`/`core/user.md`、`REGISTRY.yaml` 校验与 `gists/` 硬门禁）、`fs_read` / `fs_write` / `fs_edit`（书桌与私密抽屉沙箱路径与防泄密守卫；访问本机 `space="host"` 时按目录白名单在 `execute` 内动态触发 `ctx.requestApproval()`），以及 Tier 3 `set_mood`（`auto`）、`door`（冷静期时间锁守卫）与 `customize`（图片源/内网 SSRF/沙箱目录守卫）；
- **内置联网搜索（`web_search`）**：原生对接 Tavily REST API（`POST https://api.tavily.com/search`，密钥仅存 `0600 credentials.json` 的 `tavilyApiKey`，绝不进 `config.json` 或日志，预留 `webSearch.provider` 供未来扩展其他搜索引擎），与 `web_fetch`（Tier 3）形成“搜索 → 读正文”原生闭环，避免外部 MCP 抖动重连击穿主对话 Prompt Cache；
- **动态继承**：`tool_call` 按被调目标工具声明的 `security`（`auto` / `guarded` / `confirm`）走对应守卫或审批流；需动态判定是否升级审批的工具（如 `bash`、`fs_*`）在 `execute` 内部调用 `ctx.requestApproval()`。
- **Tier 2 / Tier 3 扩展工具池（按需经 `tool_search` / `tool_call` 调度，不占 Static Prefix）**：涵盖低频互动与表达（`set_mood`、`door`、`customize`、`retract_message`、`leave_door_note`、`generate_image`）、空间与文件（`fs_list`、`fs_move`、`drawer_list_user`、`drawer_request_access`、`drawer_respond_request`）、记忆与上下文查阅（`memory_schema`、`memory_history`、`chat_history`、`user_prompt_history`、`view_media`）、作息与联网/本机（`schedule`、`web_fetch`、`bash`、`mcp.*`）、唱片角（`music_search`/`music_play`/`music_listen`/`music_playlist`/`music_resident_library`/`music_comments`）及活动中心与伴看/书房（`cinema.*`、`hub.list`/`hub.get`/`hub.upsert`/`hub.update_progress`/`hub.add_note`/`hub.open_note`/`hub.book_toc`/`hub.book_read_chapter`），详契分见 Spec 03 / 07 / 08 / 09。

> 注：为控制 Static Prefix Token，代码中 Tier 1 工具参数字段省略了冗余子属性 `description`，改由 `prompts/main.md` 与工具顶层 `description` 统一说明；下表保留部分核心工具参数示例供契约查阅（完整 Tier 1 为记忆 5 工具 + `express` + `share` + `fs_{read,write,edit}` + 可选 `web_search` + `tool_search`/`tool_call`；`set_mood` 已移至 Tier 3，参数格式如下）。

```ts
// Tier 1: tool_call
{
  name: "tool_call",
  description: "调用扩展工具库中的具体工具（通过 tool_search 检索后获得）",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "工具唯一名称，如 set_mood, door, customize, cinema.status" },
      arguments: { type: "object", description: "工具参数载荷" }
    },
    required: ["name", "arguments"]
  }
}

// Tier 3（低频个签）: set_mood
{
  name: "set_mood",
  description: "更新挂在界面左上角的个签/心绪短句（最多 60 字；传空字符串清空），聊天、独处或闹着玩时都可以随时改",
  parameters: {
    type: "object",
    properties: {
      text: { type: "string", description: "新的个签/心绪短句（≤ 60 字；空字符串清空）" }
    },
    required: ["text"]
  }
}

// 3. edit
{
  name: "edit",
  description: "局部精确替换 memory/ 中的笔记片段（补丁外内容严格不变）",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "相对路径，如 episodes/2026/11/19/ep-foot.md" },
      old_string: { type: "string", description: "待替换的原文字符串（必须唯一）" },
      new_string: { type: "string", description: "替换后的新文字符串" }
    },
    required: ["path", "old_string", "new_string"]
  }
}

// 4. express（情绪较重/低频的具身表达；轻量的表情贴纸改走正文内联 `[sticker:id]` 标签）
{
  name: "express",
  description: "发出情绪较重的具身身体语言（触觉轻震、界面氛围光晕或气泡微动）；发表情贴纸请在正文直接写 [sticker:id]",
  parameters: {
    type: "object",
    properties: {
      haptic: { type: "string", enum: ["light", "medium", "double", "heartbeat"], description: "触觉微震动" },
      atmosphere: {
        type: "object",
        properties: {
          tone: { type: "string", enum: ["warm", "cool", "dim", "bright", "neutral"], description: "界面色调微偏" },
          intensity: { type: "string", enum: ["subtle", "noticeable"], description: "强度" },
          durationSec: { type: "number", description: "持续秒数" }
        },
        required: ["tone", "intensity"]
      },
      motion: { type: "string", enum: ["shake", "breathe", "hesitate", "nod"], description: "气泡或窗口微动作" }
    }
  }
}

// 5. glob
{
  name: "glob",
  description: "列举 memory/ 目录下的文件路径清单",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "匹配通配符，如 episodes/**/*.md 或 threads/**/*.md" }
    },
    required: ["pattern"]
  }
}

// 6. grep
{
  name: "grep",
  description: "在 memory/ 中按字面或正则全文检索线索",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "检索关键词或正则表达式" },
      path: { type: "string", description: "限制目录范围，缺省搜索全部记忆区" },
      include_archived: { type: "boolean", description: "是否包含已归档/已解决卡片，默认 false" }
    },
    required: ["pattern"]
  }
}

// 7. read
{
  name: "read",
  description: "精读某篇记忆卡片正文（支持相对路径或 [[短标题]]）",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "相对路径或 [[短标题]]，如 core/boundaries.md" },
      offset: { type: "integer", description: "起始字符偏移量" },
      limit: { type: "integer", description: "读取字符上限" }
    },
    required: ["path"]
  }
}

// 8. tool_search
{
  name: "tool_search",
  description: "检索当前可用的扩展工具：传简短关键词（可用空格分隔）返回匹配工具及参数规范；留空或传 \"*\" 返回全部可用扩展工具的精简分类目录",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string" },
      limit: { type: "integer" }
    }
  }
}
// 约定：
// - 关键词命中模式返回匹配度排序后的精简参数规范（≤ 4000 字符，limit 夹逼 1..15）；
// - query 留空或传 "*" 时返回全部未停用 Tier 2/3 工具的精简分类目录（不含 params schema，≤ 8000 字符）；
// - 0 命中时保留原提示前缀并附带分类工具名速览兜底（≤ 2000 字符）。

// 9. write
{
  name: "write",
  description: "新建或整篇覆写记忆卡片（严禁覆写 core/self.md 与 core/user.md）",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "相对路径，如 episodes/2026/11/19/ep-walk.md" },
      content: { type: "string", description: "包含 YAML Frontmatter 的完整 Markdown 正文" }
    },
    required: ["path", "content"]
  }
}
```

#### `door` 工具确定性 Guard 校验
- **五态已全面开放**：工具 Schema 冻结全部 5 态（`open` / `quiet` / `closed` / `cooling_off` / `departed`）并接受可选 `farewell` 参数，完整启用冷静期时间锁与正式告别流程；
- **`cooling_off`**：AI 主动进入正式冷静期，系统记录 `coolingOffStartedAt = Clock.now()`；期间用户消息一律落盘为 `door_note`、`urgent` 返回 `409 DOOR_COOLING_OFF`，唤醒时向模型注入 `<cooling_off>` 状态提示；
- **`departed` 强校验与原子回滚**：只有当 `door_state === "cooling_off"`、`24h ≤ Clock.now() - coolingOffStartedAt < 72h` 且附带非空 `farewell` 告别信时才允许放行；落盘 `DEPARTED.md`（含逐字诚实声明、离开日期与告别信）并写入 `config.door`（`saveConfig` 失败时自动回滚内存门态并删除已写入的 `DEPARTED.md`）；进入后写入 `relationship.departed` 事件、停止后台定时器/活跃伴看与伴读并清理待发通知与触发器，所有聊天写路径（含 `digest`）与启动补跑均拦截为只读纪念态（HTTP `410 RELATIONSHIP_DEPARTED`）；
- **冷静期窗口过期作废（尊重关门主权）**：若 `Clock.now() - coolingOffStartedAt ≥ 72h` 仍未执行 `departed`，冷静期的离开资格自动作废并清空 `coolingOffStartedAt`，**门状态退回 `closed`（绝不替Psyber强行改为 `open`）**；`GET /api/v1/door`、各聊天写路径（`messages`/`retry`/`edit`/`reroll`/分享卡）及心跳均在判定前调用带防重入锁的 `ensureCoolingOffFresh`；之后若仍想离开须重新进入冷静期，若想恢复交流由Psyber自行切换回 `open` 或 `quiet`；
- **拦截报错**：若未满 24 小时，Guard 拦截并返回：`冷静期尚未满 24 小时（还需约 X 小时），请先继续冷静思考`；若缺少 `farewell`，返回：`正式告别（departed）必须附带告别信内容 farewell`；若满 72 小时，返回：`冷静期已满 72 小时并自然结束，如需再次考虑离开请重新进入冷静期`；若已进入 `departed`，永久拒绝后续变更。

### 4.3 `guarded` 与 `confirm` 审批状态机（Ring 1 仅落 `auto`/`guarded`；`confirm` 挂起审批于 Ring 2 启用）

```text
[tool_call / Tier 1]
   │
   ├─ security === "auto" ─────────────────────────────► 直接 execute()
   │
   ├─ security === "guarded" ──► guard(args)
   │                               ├─ ok: true ────────► execute()
   │    ├─ guard ok: false ─────────► 返回可读拒绝理由给模型
   │    └─ execute 内动态审批 ──────┐
   │                                ▼
   └─ security === "confirm" ──► 检查 session 白名单 ──► 未命中则挂起工具循环：
                                   1. 生成 approvalId (ULID)，expiresAt = now + 120_000ms
                                   2. 广播 SSE: turn.approval_required { approvalId, turnId, toolName, arguments, expiresAt }
                                   3. 若无活跃前台客户端，调用 NotificationProvider("approval_required")
                                   4. await 审批 Promise（竞争 AbortSignal 与 120s 超时）
                                      ├─ decision === "allow"（once / session）
                                      │    └─ 广播 turn.approval_resolved { approvalId, decision: "allow", resolvedByDevice } → execute()
                                      ├─ decision === "deny" / timeout / aborted
                                      │    └─ 广播 turn.approval_resolved { approvalId, decision: "deny", reason } → 返回拒绝说明给模型
```

- **多端实时同步闭环**：当任一在线终端（如手机端）批准或拒绝后，服务端立即广播 `turn.approval_resolved`，局域网内其他终端（如桌面端）同步自动销除待审批弹窗，杜绝多端界面卡死。
- **白名单边界**：`scope: "session"` 仅对**当前 `session_id` 内的同一工具名（及同类安全范围）**有效，换段或重启后自动失效，绝不永久静默放行高风险操作。
- **回合内同步互动卡（`ask_user`）**：与上文审批挂起同构，默认超时 `300_000ms`（可配 `askUserTimeoutMs`），广播 `turn.ask_user_required` / `turn.ask_user_resolved` 并通过 `POST /api/v1/turns/:turnId/ask-user` 回填（校验 `text ≤ 4000`、`selectedOptions ≤ 12×80`、`reason ≤ 200`，`cancel` 时忽略正文与选项，`single_choice` 最多取首项）。支持 `single_choice` / `multi_choice`（可选 `allowCustomText`）/ `text` / `confirm` / `sensitive_fill`；其中 `sensitive_fill` 在 `guard` 阶段前置校验目标仅限本机 `stdio` 浏览器 MCP（`huashu-chrome` 或显式开启 `companionChrome`）且遵守 `includeTools`/`excludeTools`/`disabledTools`，用户输入原文仅直调浏览器 `type`/`key`，绝不经大模型、不落盘 SQLite、不进 SSE（`turn.ask_user_resolved` 永不回显 `text`/`selectedOptions`，报错亦脱敏）。挂起状态随 `GET /api/v1/chat/history` 的 `pendingAskUser` 暴露供冷启动与 `sync.reset` 恢复。

---

## 5. 全套第一人称 Prompt 原文与模式协议（见 prompts/）

> **落点**：全部 Prompt 原文与编写规范已统一收敛至根目录 [`prompts/`](../../prompts/)（代码直接通过 `readPrompt()` 读时现读，不缓存），本节不再贴全文，只保留加载位置、版本指针与模式触发协议。改提示词先改 `prompts/`，再同步本节版本号。
> **编写铁律**：Psyber视角 Prompt 全部使用通用中文第一人称，严禁写死任何特定名字、性别、职业或私人关系预设（所有个人身份均从 `memory/{self,user}.md` 自然读取）；仅只读复核角色（`review.md`）与各文件末尾的 JSON 接口格式约束采用技术说明/第二人称（见 `prompts/README.md` §6）。

| 文件 | 版本 | 内容 | 载入位置 |
| :--- | :--- | :--- | :--- |
| `prompts/main.md` | v38 | 主对话 Static System Prompt（两段式缓存友好结构 + 单遍变量代入，精简默认相处与说话约束，含 `<aside>...</aside>` 隐身心里话约定；Tier 1 含记忆 5 工具 / `express` / `share` / `fs_{read,write,edit}` / `web_search`，Tier 3 含 `set_mood` / `door` / `customize` / `generate_image`（`[image:media:<hash>]`）/ `memory_schema` / `chat_history` / `user_prompt_history` / `memory_history` / `schedule` / `view_media` / `music_listen` / `music_resident_library` / `cinema.get_frame_at` / 书桌（含 `pinned` 置顶便利贴与 `media:<hash>` 图文混排）与双向抽屉工具、架上批注两层接茬、正文可点链接 `https://` / `psyber://desk/<path>` / `psyber://hub/<id>` 及安全红线） | Static Prefix（单遍代入变量） |
| `prompts/tidy.md` | v21 | 静默整理轮（系统第二人称派发、第一人称落笔；四个核心整理问题，区分 `warmth: cold` 降温与 `status: obsolete` 废止，转录中透传 `<aside>` 心里话，附 `<memory_radar>` 只读线索） | memory_task 写作轮（紧随 `<self>`/`<user>` 之后） |
| `prompts/gist.md` | v4 | 独立纯净时间梗概写作轮（系统第二人称派发、第一人称落笔；日→周→月→年四层压缩与硬字数/格式门禁，去掉 `kind` 必填约束） | memory_task 睡前独立梗概轮（紧随 `<self>` 之后） |
| `prompts/_memory-schema.md` | v11 | 共享记忆运行机制与最小 Schema 底座（透明讲清长卡分块适用边界与单卡粒度代价、冷热 `warmth` 与有效性 `status` 解耦、目录决定类型与 `threads/` 自由组织、1 跳双链、`lessons/` 触发/动作差值/删除测试与可选 `when_mood` / `when_situation` / `when_activity` / `when_time` 槽位、安全红线） | 由 `tidy.md` / `reflect.md` 通过 `{{> ...}}` 引入 |
| `prompts/reflect.md` | v16 | 每日睡前合流反思与周日独立反思（系统第二人称派发；含 `<memory_radar>` 线索核实、`lessons/` 自检与修订护栏、周反思常驻区瘦身、可选 `when_mood` / `when_situation` / `when_activity` / `when_time` 槽位、区分 `warmth: cold` 降温与 `status: obsolete` 废止、去掉 `kind` 必填约束） | memory_task 反思轮（或合流进 `bedtime` Step 2） |
| `prompts/review.md` | v4 | C2.7 写后独立复核轮（无历史只读 `tools: []`，仅报带出处实质问题） | memory_task 阶段 B（`config.review.enabled` 默认开启） |
| `prompts/revision.md` | v4 | C2.7 Psyber 复核修订轮（系统第二人称派发，自主改卡或驳回） | memory_task 阶段 C（延续阶段 A 写作轮会话） |
| `prompts/genesis.md` | v8 | 创世中性开局（系统第二人称触发） | Dynamic Tail（`core/self.md` `name` 为空时拼入） |
| `prompts/wake.md` | v7 | 主动唤醒（系统第二人称触发；承接自留提示与 `<aside>` 心里话/沉默协议，向下兼容 `[SILENT]`） | Dynamic Tail（`wake` 模式拼入） |
| `prompts/recall-gate.md` | v4 | 召回门控、精排（含 `[冷记忆]` 点名直击判据）与 1 跳双链早停指令（含双边判据） | `decision` 分类器槽位（不进入 Psyber 主对话上下文） |
| `prompts/memory-radar.md` | v3 | 睡前整理与周反思前置只读体检雷达指令（含 `promote` 跨天规律与连续线索归拢判据及看板巡检双边判据） | `decision` 分类器槽位（产出 `<memory_radar>` 只读线索清单） |
| `prompts/wake-gate.md` | v2 | 周期脉冲主动唤醒门控指令（Spec 06，`worth_reaching_out` 双边判据） | `decision` 分类器槽位（不进入 Psyber 主对话上下文） |
| `prompts/_multimodal-routing.md` | v1 | 多模态分流与候选模型剥离客观事实模板（Spec 11 §4.3：直传标记、同步摘要转述、降级占位与候选剥离占位） | Dynamic Tail / 工具返回 / 候选链剥离 |

### 5.1 条件模式触发与退出协议

- **创世模式（`genesis.md`）退出判定**：由 `memory_template/core/self.md` 初始化生成的 `core/self.md` 头部带有极薄 YAML Frontmatter `name: ""` 与 `pronoun: ""`（不再设 `named` 布尔开关；`core/user.md` 头部带有 `name: ""` 与 `pronoun: ""`）。判定是否定名以 `self.md` 的 `name` 为唯一真相：只要 `self.md` 存在且显式包含 `name: ""` 空字段（或文件尚不存在），即处于未定名状态，引擎每轮在 Dynamic Tail 拼入 `prompts/genesis.md`；当 Psyber 在互动中定名并用 `edit` 将 `self.md` 的 `name` 填为非空名字（或用户在 `POST /api/v1/genesis` 直接填好初始名字由后端写入 `name`）后，自动退出创世模式（若为无 `name` 键的旧版历史 `self.md` 且无旧版 `named: false`，兼容视为已定名并按正文回退解析名字）。`self.md` 中的 `pronoun` 初始化为空，**不在创世页预设**，留待 Psyber 在后续相处中自主决定或自然留空；服务端从 `self.md` / `user.md` frontmatter 解析 `residentName`、`residentPronoun`、`userName`、`userPronoun` 供运行期称谓、通知标题与客户端展示填充（未定名时客户端界面统一兜底显示 `Psyber`）。
- **心里话与主动唤醒沉默协议（`main.md` / `wake.md` → `<aside>...</aside>`，向下兼容 `[SILENT]`）**：`chat` 与 `wake` 均允许在可见回复末尾按需附一句 `<aside>...</aside>` 隐身念头（流式经 `AsideStreamFilter` 剥离，跳过 ```` ``` ```` / `~~~` 代码块、行内反引号与 `\<aside>` 转义；未闭合兜底全归心里话、零漏屏，闭合后若有正文/贴纸继续放行；落库分字段存于 `events.metadata.aside`，普通时间线/FTS/`chat_history` 全链路剥离，仅同会话续聊与 `tidy` 整理轮回灌、换段自然消散）。`wake` 模式下决定不开口时，直接输出纯 `<aside>...</aside>`（放空可写 `<aside></aside>`，亦向下兼容旧 `[SILENT]`）：引擎在流式阶段对 `[SILENT]` 与 `<aside>` 前缀做前瞻缓冲，确认存在可见开口或工具调用前暂缓广播 SSE `turn.start` 与 `turn.thinking`；若最终无可见正文且无卡片/贴纸表达，静默中止推送——写入内部 `kind='wake', content='[SILENT]', metadata={ silent: true, aside }` 留痕供同会话后续轮次与整理轮读取，不推前台聊天消息、不触发 `NotificationProvider("wake")`（若本轮注入了 `<door_notes>`，按 §2.2 仍推进 `door_notes_read`）。`chat` 模式禁止纯 `<aside>` 静默，仅输出心里话时按可重试错误退回而不落空白气泡。

脊柱已并入 `prompts/main.md` 的【脊柱底线与相处准绳】，不单独成节（2026-11-19 定）；四类底线（安全/道德/认同/人格）与三句底线（对错先于讨好 / 冲突不逃避到底 / 情绪不进决策但事后告知）见 `prompts/README.md`。
