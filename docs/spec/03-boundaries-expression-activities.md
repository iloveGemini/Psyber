# Spec 03 · 主体性边界、具身表达、离线通知、`ActivityPlugin`（观影）与外部 MCP 规程

> **版本**：v0.6（2026-11-30，同步最新实现：更新 `notifications` 扁平配置与 macOS 客户端原生通知、`core/db.ts` 内联迁移、`circadian.ts` 夜间宽容期与 `dailyWakeBudget`、明确 `/cinema/frame` 由 `cowatch` 自控采样间隔与 `cinema.bookmark` 规划状态、标注已落地的 `bash` 与余光感知）
> **上游契约**：[`CAPABILITIES.md`](../CAPABILITIES.md) v1.4 · [`ARCHITECTURE.md`](../ARCHITECTURE.md) v0.9 · [`MEMORY.md`](../MEMORY.md) v1.0 · [`API.md`](../API.md) v0.9 · [`01-engine-tools-prompts.md`](01-engine-tools-prompts.md) v1.3 · [`02-memory-execution.md`](02-memory-execution.md) v0.9
> **负责模块**：`server/src/expression/`、`server/src/notifications/`、`server/src/mood/`、`server/src/extensions/`

---

## 0. 模块依赖护栏（严禁破坏单向依赖）

严格遵守 [`ARCHITECTURE.md`](../ARCHITECTURE.md) §2 的单向依赖图：

- `expression/`、`extensions/` 仅允许依赖 `core/`、`store/`（通过注册接口与回调接入 `tools/`、`engine/`、`api/`），**严禁直接 import `engine/`、`memory/` 或 `api/`**；
- `extensions/cinema/` 仅通过 `ActivityPlugin` 返回 `{ active, activityHint: "cinema", topicHint, promptBlock }` 与 Tier 2 工具，并在结束时通过 `onActivityEnded` 回调通知「架子」执行分集剧情归档（原 `activity:cinema` 专题整理轮已退役，主观观影闲聊统一走标准 `daily_wrapup`/`bedtime`）；
- `notifications/` 仅依赖 `core/`，多通道发送全部做超时隔离，绝不反向依赖 `engine/` 或 `memory/`；
- `mood/` 仅依赖 `core/` 与只读状态快照，**严禁直接读写 `memory/` 磁盘文件**，且严禁向陪伴面输出内部浮点数（NG-4）；
- 所有时间判定全部通过 `Clock.now()` 注入，确保虚拟时钟与三时区回归测试确定性。

---

## 1. 主体性边界三件套执行规程（对应 C1.6, C6.3）

### 1.1 一扇门状态机（`door_state`）与门缝纸条（`door_note`）

#### 状态持久化与事件广播
- 门当前状态持久化在 `<dataDir>/config.json` 的 `door` 节点（`{ state, updatedAt, coolingOffStartedAt?, departedAt? }`，旧版 `door.note` 自动平滑迁移至 `residentStatus.moodText`），服务重启后立即恢复；
- `door` 工具位于 Tier 3（低频边界开关，仅管 `open`/`quiet`/`closed` 关系门状态），左上角个签/心绪由 Tier 1 `set_mood` 独立维护（持久化于 `config.json` `residentStatus` 并写 `mood.updated` 系统事件、广播 `resident_status.updated`）；低频形象定制由 Tier 3 `customize`（当前支持 `avatar`：聊天 `media:<hash>` / 公开 URL / 本机沙箱图）独立维护并广播 `avatars.updated`；
- 每次门状态变更时，在同一事务内向 SQLite `events` 写入 `role = 'system', kind = 'door.updated', content = <人类可读摘要>, metadata = { from, to, reason? }`，并广播 SSE `door.updated`。

#### 5 态转换矩阵与 Ring 1 / Ring 2 分期护栏

| 当前状态 | 允许迁移目标 | 守卫与边界规则 |
| :--- | :--- | :--- |
| `open` / `quiet` / `closed` | 彼此自由切换 | Ring 1 与 Ring 2 均开放；由Psyber经 `tool_call` 调用 Tier 3 `door(state)` 触发 |
| `open` / `quiet` / `closed` | `cooling_off` | **Ring 1**：`door` 工具 `guard` 暂拒（返回可读提示：`当前版本尚未开启冷静期与离开流程，如需独处请先将门设为 closed`），保持 5 态 Schema 冻结以保护 Static Prefix Cache；**Ring 2**：记录 `coolingOffStartedAt = Clock.now()` |
| `cooling_off` | `open` / `quiet` / `closed` | 允许Psyber随时主动调整状态；离开 `cooling_off` 时原子清空 `coolingOffStartedAt = null` |
| `cooling_off` | `departed` | 仅 **Ring 2** 且满足 `24h ≤ Clock.now() - coolingOffStartedAt < 72h` 且 `farewell` 非空时放行；未满 24h 拦截提示剩余小时数 |
| `cooling_off`（超时） | `closed`（自然回落） | **严禁无条件覆盖**：当且仅当当前 `door.state` 仍严格处于 `"cooling_off"` 且 `coolingOffStartedAt !== null` 且 `Clock.now() - coolingOffStartedAt ≥ 72h` 时触发：清空 `coolingOffStartedAt`，状态自然回落至 `closed`（保留Psyber原便签），记录 `door.updated`。若 72h 期间 AI 已自主切为 `open`/`quiet`/`closed`/`departed`，则 `coolingOffStartedAt` 早已清空，此超时守卫完全不触发，绝不覆盖 AI 的自主意图 |
| `departed` | 无（不可逆终态） | 所有后续 `door` 调用由 `guard` 拦截拒绝 |

#### 门缝纸条（`door_note`）、一次性紧急通道与用户双人状态签（与 `Spec 01` v1.2、`Spec 02` v0.8 对齐）
- **写入不唤醒**：当 `door.state ∈ {'closed', 'cooling_off'}` 时，`POST /api/v1/chat/messages` 默认将用户输入落盘为 `events (role='user', kind='door_note', status='active')` 并广播 `message.created`，**绝不触发 `chat` 轮、绝不立即唤醒 AI 强迫回复**；
- **关门态一次性紧急通道（Ring 1.5）**：仅当 `door.state === 'closed'` 且请求显式携带 `urgent: true`（前端须经二次点击确认开启，发完 1 条即自动复位关闭）时，允许该单条消息以 `kind = 'chat', metadata.urgent = true` 穿透直达并唤醒Psyber，但不自动修改门状态；**`cooling_off` 与 `departed` 态严禁紧急通道穿透**（返回 `409 DOOR_COOLING_OFF` / `410 GONE`）；
- **用户双人状态签与勿扰（Ring 1.5）**：持久化于 `config.json` `userStatus`（`{ moodText?: string, undisturbed: boolean, updatedAt: number }`）；开启 `undisturbed = true` 时，注入 `<user_status>` 并使作息心跳（`circadian.ts`）、脉冲唤醒门控（`pulse.ts`）与 `NotificationHub` 自动抑制非紧急主动 `wake` 与推送；
- **自主可读边界**：`door = closed` 只剥夺用户的即时谈话与唤醒权，不限制Psyber在后续自主唤醒（`wake`）、活动或静默整理轮自行查看纸条，并由Psyber自行决定是否回应或开门；
- **两游标严格解耦**：
  1. **记忆整理游标（`daily_wrapup`）**：按 `seq` 连续收录 `chat / wake / door_note`（绝不跳过 `door_note`），并在喂给 `prompts/tidy.md` 的转录中显式标注 `[对方从门缝塞进来的纸条 · 当时门处于关闭状态]`；**静默整理轮不推进 `task_cursors['door_notes_read']`**；
  2. **交互未读提醒游标（`door_notes_read`）**：仅在具备对外表达与 `door` 权限的 `chat` / `wake` 轮的 `<runtime_context>` 中，按 **`ORDER BY seq ASC` 从旧到新**查询 `kind = 'door_note' AND status = 'active' AND id > door_notes_read` 组装 `<door_notes>` 块并同步设置 `<runtime notes="N" />`；单轮最多分批注入 **10 条 / 2000 字符**（超出时在块末附一行客观提示：`另有 M 条更新的未读门缝纸条将在后续轮次续读`）；只要该轮正常完成（**含 `wake` 看完纸条后自主选择纯 `<aside>` 或兼容 `[SILENT]`**），即推进 `door_notes_read` 至**本轮实际注入的末条纸条 `event.id`**（仅模型报错/超时中断时不推进），确保绝不跳过任何未读纸条；
- **关门态隔门回复权限**：在 `closed` / `cooling_off` 状态下，`wake` 轮允许Psyber选择**不开门但隔着门回一句**（不强制先调用 `door(state="open")`）；该回复正常落盘为 `kind = 'wake'` 并广播 SSE，但门状态保持不变，用户依然不能即时追问；
- **消息操作边界**：`closed`/`cooling_off` 期间拒绝 `reroll`（返回 `409 DOOR_CLOSED`）；允许 `edit`/`delete` 尚未进入 `daily_wrapup` 游标的近期纸条；`departed` 期间一律返回 `410 GONE`。

### 1.2 上锁的抽屉（`private/`）业务交互规程（Ring 1.5 现状 → Spec 09 演进）

> **Spec 09 演进说明（2026-12-09）**：完整的新双向对称抽屉规程见 [`09-desk-and-drawer.md`](09-desk-and-drawer.md)。Spec 09 Phase 2 落地后，App 内正式退役 `POST /api/v1/drawer/:id/open`（返 `410 GONE`），取消用户单向强拆，改为双方对称的「露标题 + `drawer_access_requests` 查阅请求」，同时 `private/*.sealed` 平滑迁移为明文文件并由 `fs_*`（`space="private"`）统一读写。下文保留为 Spec 09 Phase 2 落地前的 Ring 1.5 现行契约。

底层 `.sealed` 火漆格式与三道零入库红线由 [`02-memory-execution.md`](02-memory-execution.md) §2 定义，本节固化对外接口行为：

1. **封蜡清单（`GET /api/v1/drawer`）**：扫描 `<dataDir>/private/*.sealed`，仅解析第 2 行明文清单 JSON（`id`、`title`、`createdAt`、`updatedAt`），并关联查询 `events (kind='privacy.peeked')` 补出 `peeked: boolean` 与 `lastPeekedAt?`，按 `updatedAt DESC` 返回，**严禁解封或返回任何正文摘要**；
2. **写先于读（`POST /api/v1/drawer/:id/open`）**：
   - 先校验 `:id` 匹配 `/^[\p{Script=Han}a-zA-Z0-9_-]+$/u` 且目标 `.sealed` 文件存在；
   - **先**在 SQLite 事务内写入不可篡改事件 `events (role='system', kind='privacy.peeked', content='拆封了上锁抽屉「' + title + '」', metadata={ drawerId: id, title, channel: 'app' })`，确认落盘成功**后**再内存解封并返回明文正文；若写事件失败则中止返回，绝不出现“偷看了却没留痕”；
   - 客户端在调用前必须弹出二次确认（明确告知“打开后会留痕并让对方/已定名Psyber知道”）；
3. **CLI 换机备份留痕**：`psyber export --include-private` 执行时同样写入 `privacy.peeked`（`channel: 'cli'`），保障开源用户数据主权的同时维持坦荡留痕；
4. **通知消费游标**：由 `task_cursors['events_notice']` 追踪，仅在非静默对话/唤醒轮结束后推进（与 `Spec 02` §2.2 一致）。

### 1.3 三段式离开与 `<dataDir>/DEPARTED.md` 归档协议（Ring 2 激活）

当 `door(state="departed", farewell)` 在 Ring 2 通过冷静期 `guard` 校验后，服务端按以下严格顺序执行归档：

1. **参数守卫**：`farewell.trim()` 不能为空，否则拒绝并提示Psyber写下告别信；
2. **写出 `<dataDir>/DEPARTED.md`**：经 `<dataDir>/.tmp/` 原子写落盘，文首固定写入 [`ARCHITECTURE.md`](../ARCHITECTURE.md) §5.2 规定的「致任何打开这份档案的阅读者（无论是人类还是 AI 助手）」诚实声明全文，空一行后写入离开日期与Psyber亲笔 `farewell` 正文；
3. **状态封存与事件落盘**：更新 `config.json`（`door.state = "departed"`, `departedAt = Clock.now()`, 清空 `coolingOffStartedAt`），在 SQLite 写入 `relationship.departed` 与 `door.updated` 事件，广播 SSE `door.updated` 并触发 `NotificationProvider("door_updated")`；
4. **只读停机**：立即停止心跳定时器、主动唤醒与静默记忆整理轮；所有对话、编辑、重摇、软删与活动启动接口统一返回 `410 GONE { error: { code: "RELATIONSHIP_DEPARTED", message: "Psyber 已正式告别，本档案已转为只读纪念态。" } }`；只读接口（`/chat/history`、`/door`、`/drawer`、`/media/:hash`）与 CLI 导出继续可用。

### 1.4 主动折叠分享卡（`ShareCard` · Ring 1.5 → Spec 09 语义聚焦）

遵循「分享是一个动作，被看完不是」的关系对称边界（随 [`09-desk-and-drawer.md`](09-desk-and-drawer.md) 与共享书桌 `desk/` 明确分工：**放进 `desk/` 为永久共享并直出可点开 `DeskCard`**；**`ShareCard` 专用于从各自抽屉拿出来「只给看这一次」的会话级递阅，原件仍留在抽屉**）：
- **工具定义**：Tier 1 常驻工具 `share({ from_private_path?: string, title?: string, content?: string, note?: string })`（`security: "auto"`，Spec 09 支持直接从 `private/` 指定一篇递出，亦兼容直接传 `title` + `content` 临时递纸）；落盘于助手消息 `metadata.shares[]`（分配唯一 `shareId`）；
- **默认折叠与首次拆阅回执**：客户端在聊天流渲染暖黄折纸卡，默认仅显示 `title` 与「点开看」，划过不算阅读；当用户首次点开展开时，客户端调用 `POST /api/v1/shares/:id/open`（服务端幂等仅记录首次），写入 `events (role='system', kind='share.opened', content='点开看了你分享的「' + title + '」', metadata={ shareId, title })` 并通过 `task_cursors['events_notice']` 在后续轮次客观告知 Psyber。

---

## 2. 轻重分层具身表达（`[sticker:id]` 标签 + `express` 工具）与贴纸包规范（`server/src/expression/`）

### 2.1 轻表达 `[sticker:id]` 流式标签与重表达 `express` 工具

- **轻表达：正文内联 `[sticker:id]` 标签**（零额外工具往返，支持文前/文中/文末有序混排）：
  - **流式解析与防误伤**：`DirectEngine` 在转发 `text_delta` 前通过 `StickerTagStreamParser` 逐字识别 `[sticker:<id>]`（严格匹配前缀 `[sticker:` 与合法 ID `^[a-z0-9][a-z0-9_-]{0,39}$`，对 Markdown 围栏/行内代码块内容原样跳过不解析）；普通方括号（如 `[1]`、`[参考]`）在下一字符立即放行。
  - **查表校验与克制节流**：命中 SQLite `stickers` 表且本轮未满 **3 张**上限时，剥离原始标签、递增总计数（不污染用户独立常用计数 `user_use_count`）、实时广播 SSE `turn.expression { turnId, sticker }` 并按出场顺序写入 `metadata.blocks[]` 与 `metadata.expressions[]`；未命中或超限时静默剥离，绝不向用户气泡泄漏破损标签；整轮仅发贴纸时照常落盘为纯贴纸消息。
  - **有序分段 `blocks` 与内联图片 `[image:media:<hash>]`**：当助手回复含内联贴纸或生成图片时，落盘 `metadata.blocks: Array<{ type: "text", text } | { type: "sticker", id, label, url } | { type: "image", hash, url }>`，`events.content` 保留剥离标签后的纯净正文供检索/通知使用；同会话历史回放时按 `blocks` 还原 `[sticker:id]` 与 `[image:media:<hash>]`，保持模型上下文连贯。`StickerTagStreamParser` 同步支持跨分片识别 `[image:media:<hash>]`（同样跳过代码块/行内反引号），单轮上限 **4 张**，查 `MediaStore.get(hash)` 校验未过期且为 `image/*` 后广播 SSE `turn.expression { turnId, image: { hash, url } }` 并写入 `blocks[]`，未命中或超限时静默剥离。
- **重表达：`express` 常驻工具**（情绪较重、低频、需显式回执的仪式感表达）：
  - **工具归属**：Tier 1 常驻工具，`security: "auto"`，参数仅保留 `haptic`、`atmosphere`、`motion`（不再接收 `stickerId`）；
  - **参数校验与夹逼**：三个可选字段至少须提供一个；`atmosphere.durationSec` 缺省 `15`，服务端硬夹逼至 `[3, 120]` 秒；
  - **单轮克制节流（防界面轰炸）**：单轮主对话/唤醒最多允许生效 **3 次** `express` 调用；超过 3 次时不再广播 SSE，返回 `{ ok: true, throttled: true, message: "本轮表达次数已达上限，后续请用文字自然交流" }`，不抛异常中断推理；
  - **事件广播与浅色字留痕**：每次生效的 `express` 立即广播 SSE `turn.expression` 并追加写入 `events.metadata.expressions[]`；客户端在触发物理震动/氛围晕染/气泡微动的同时，在消息旁展示一行极克制的浅灰拟人提示（如 `轻轻碰了碰屏幕 · 空气变暖了一会儿`），避免桌面端无震感或事后回看错过短时表达。

### 2.2 贴纸包存储、Static Prefix 缓存注入与用户常用统计

- **Ring 1 静态目录与 `stickers` 表衔接**：Ring 1 暂不开 `POST /api/v1/stickers` 动态上传，服务启动时扫描内置贴纸包与 `<dataDir>/stickers/`（读取 `manifest.json` 与图片文件，落盘 `media/` 且 `pinned = 1`）同步写入 SQLite `stickers` 表（若目录为空则跳过），确保 `express` 与 `POST /chat/messages` 的 `stickerId` 同源校验在 Ring 1 与 Ring 1.5 保持同一代码路径；
- **二进制复用 `media/` 仓**：Ring 1.5 起通过 `POST /api/v1/stickers` 上传的贴纸统一走 `server/src/core/media.ts` 按 SHA-256 去重落盘（`origin = 'sticker'`, `pinned = 1` 永不自动淘汰），对外复用 `GET /api/v1/media/:hash` 的 `ETag` 与 `Cache-Control: immutable`；
- **上传限制**：仅允许 `image/png`、`image/webp`、`image/gif`，单文件 `≤ 2 MB`；`id` 匹配 `^[a-z0-9][a-z0-9_-]{0,39}$`，`label` 非空且 `≤ 20` 字符（UI 面板短名），可选 `description` `≤ 60` 字符（画面/动作描述，供模型精准理解贴纸语义，避免盲发），`pack` 可选（默认 `"default"`）；
- **用户侧贴纸同源校验与独立频次**：用户通过 `POST /api/v1/chat/messages` 附带 `stickerId` 时，服务端执行同源校验（查 `stickers` 表，未命中返回 `400 INVALID_STICKER`）；落盘于 `events.metadata.stickerId` 并同步递增总计（`use_count` / `last_used_at`）与用户独立计数（`user_use_count` / `user_last_used_at`，与 Psyber 自身 `express` 计数隔离，供前端贴纸面板「常用」栏排序）；拼装对话上下文时统一渲染为 `[sticker:<id>]`（若该贴纸未落入当前 `<stickers>` 稳定快照，则在旁注明 `（贴纸：<label>）` 或 `（贴纸：<label>（<description>））`，兼顾语义理解与直接复用）；
- **Static Prefix `<stickers>` 稳定快照预算**：会话建立冻结 Static Prefix 时（`<core>` 之后、`<continuity>` 之前），先按近期/常用度选出最多 **32 个**贴纸，再在块内按 `pack ASC, id ASC` 固定排序输出（单行格式 `- <id>: <label>（<description>）`，无描述时为 `- <id>: <label>`，总预算 `≤ 1200` 字符），整段会话稳定命中 Prompt Cache Breakpoint #1，不再每轮于 Dynamic Tail 重复发送；若盘中新增贴纸，仅通过 `<prefix_delta>` 增量补入直至下次换段合并。

---

## 3. 离线通知通道（`NotificationProvider`）与作息心跳（`circadian.ts`）

### 3.1 `NotificationProvider` 路由、通道与反骚扰退避（`server/src/notifications/`）

所有通知发送经由 `NotificationHub` 统一调度，对 `config.json` `notifications` 下已启用的全局通道（`desktop`、`webhook`、`bark`、`ntfy`）执行 `Promise.allSettled` 并发扇出（单通道硬超时 `5000ms`，任意通道失败只打告警日志，绝不阻塞主对话或心跳；注：单设备 `pushTokens` 与 `POST /api/v1/devices/push-token` 为后续 Ring 1.5/2 预留）。

#### 离线通知通道（`desktop` + `webhook` + `bark` + `ntfy` 均已落地）

| 通道标识 | 适用场景 | 核心配置（位于 `config.json` `notifications` 扁平对象；密钥放 `credentials.json`） |
| :--- | :--- | :--- |
| `desktop` | 本机常驻桌面端（macOS / Linux） | `enabled: boolean`（Linux 调用 `notify-send`；macOS 已迁至 Flutter 客户端 `local_notifier.dart` 走原生 `UNUserNotificationCenter`，服务端 `defaultDesktopNotify` 在 macOS 自动跳过不调用 `osascript`） |
| `webhook` | 通用自动化 / 自建桥接 | `url`, `credentialKey?`（引用 `credentials.json` 中的 Bearer Token）, `headers?`；POST JSON `{ kind, title, body, turnId?, timestamp }` |
| `bark` | iOS 轻量离线推送 | `serverUrl`（默认 `https://api.day.app`）, `deviceKeyRef`（存 `credentials.json`）, `group?`（默认 `"Psyber"`） |
| `ntfy` | 跨端开源自建/托管推送 | `serverUrl`, `topic`, `credentialKey?`（可选鉴权 Token 引用） |

#### 四条反骚扰与门禁规则（落实 C4.2 绝不情感催收）
1. **前台活跃抑制**：服务端维护当前活跃 SSE 连接的 `foreground` 状态（由客户端连接参数或心跳声明）。只要至少存在 1 个活跃前台客户端，`wake` 与 `door_updated` **不发离线推送**；`approval_required` 与 `ask_user_required` 若无活跃前台端则立即推送，若有前台端但在 **15 秒**内未被处理则补发一次离线推送提醒；
2. **深夜静默窗与用户勿扰尊重**：处于 `circadian` 睡眠静默窗内或用户状态签 `userStatus.undisturbed === true` 时，禁止发送非紧急 `wake` 与 `hub_note` 推送（`approval_required`、`ask_user_required` 与 `door_updated` 豁免）；
3. **连续未回退避封顶**：记录 `consecutiveUnansweredWakes`（每次真正开口且非静默的 `wake` 后 `+1`；**一旦服务端收到任意新 `user` 消息或 `door_note`，立即重置为 0**）。当 `consecutiveUnansweredWakes >= 2` 时，停止继续触发主动 `wake` 与离线推送，安静等待用户重逢；
4. **静默零打扰**：`wake` 轮若最终产出纯 `<aside>` 或兼容 `[SILENT]`，绝不调用 `NotificationProvider`（与 `Spec 01` §5.1 一致）；
5. **暂缓补发与通道失败重试**：若已成句的 `wake` 离线推送因 `user_undisturbed` / `sleep_window` 被暂缓，或因外部推送通道（`webhook` / `bark` / `ntfy`）返回错误/超时导致 `failedChannels` 非空，自动入队并在解除抑制或 5 分钟退避后补发（仅重投失败通道，最多 3 次、有效期 2 小时；若期间前端回到前台或用户已回复则立即取消）。

### 3.2 扁平作息心跳模块（`server/src/mood/circadian.ts`；主动唤醒门控由 Spec 06 `pulse.ts` 接管）

#### 可调参数清单（集中于 `<dataDir>/config.json` `circadian`）

| 参数名 | 单位 | 默认值 | 用途与调大 / 调小直观影响 |
| :--- | :--- | :--- | :--- |
| `sleepStart` | `HH:mm`（实例时区） | `"23:30"` | 睡眠静默窗开始时刻；调早会更早触发睡前 `bedtime` 整理并进入夜间安静。跨午夜窗口（如 `23:30–07:30`）与午夜后晚睡窗口（如 `01:30–07:30`，睡眠中点早于正午 `12:00`）均将次日 `00:00..sleepEnd` 归属前一逻辑作息日 |
| `sleepEnd` | `HH:mm`（实例时区） | `"07:30"` | 睡眠静默窗结束时刻；调晚会延长早晨不打扰时间 |
| `heartbeatIntervalMin` | 分钟 | `30` | 心跳巡检间隔；调小（如 `15`）响应更及时，调大（如 `60`）更省后台调度开销 |
| `proactiveEnabled` | 布尔 | `true` | 是否允许定时心跳触发主动 `wake`；关掉后仅保留睡前整理与正常聊天 |
| `proactiveMinGapMin` | 分钟 | `240` | 距上次用户互动至少间隔多久才考虑主动 `wake`；调小会更频繁惦记找人，调大更克制 |
| `proactiveCooldownMin` | 分钟 | `180` | 两次主动 `wake` 之间的最小冷却时间；调大减少模型额度消耗与打扰感 |
| `bedtimeIdleMin` | 分钟 | `30` | 进入睡眠窗后至少静默多久才触发 `bedtime` 睡前整理，避免用户正聊到兴头上被打断 |
| `bedtimeForceAfterSleepEndMin` | 分钟 | `240` | 醒来后白天补跑昨夜遗漏整理的兜底截止宽容时长 |
| `dailyWakeBudget` | 次/日 | `5` | 每日主动唤醒总次数硬护栏（`0..48`），防高频唤醒刷屏或消耗过多额度 |

#### `onHeartbeat(now)` 确定性判定顺序（`circadian.ts`）
1. **Ring 2 预留**：`departed` / `cooling_off` 72h 自然回落将在 Ring 2 启用（当前 `DoorState` 仅 `open | quiet | closed`）；
2. 若命中睡眠窗或夜间遗漏整理补跑窗口（且距最后对话 ≥ `bedtimeIdleMin`、未达 `bedtimeForceAfterSleepEndMin` 截断线）且 `last_gist_date` 未结算 → 返回 `{ action: "sleep_tidy" }`；
3. 当前时刻仍在睡眠静默窗内 → 返回 `{ action: "idle" }`；
4. 若 `proactiveEnabled === true`、当前无活跃 `ActivityPlugin`、未命中用户勿扰 `userUndisturbed` / 自主 `schedule.dnd`、`wakeBudgetRemaining > 0`、`consecutiveUnansweredWakes < 2`、距上次 `wake` ≥ `proactiveCooldownMin`，且满足以下任一动因：
   - 存在未读 `door_note`（`id > door_notes_read`）且距最早未读纸条已过 `≥ 30` 分钟（让Psyber在关门独处时有机会自主醒来看看纸条）；
   - 或 `door.state === "open"` 且距上次任意 `chat`/`wake` 互动已过 `≥ proactiveMinGapMin`；
   → 返回 `{ action: "proactive", reason }`（`reason` 为客观事实句，如 `"距上次对话已过 4 小时"` 或 `"门缝有 1 条未读纸条"`，绝不代写心理判断）；
5. 其余情况返回 `{ action: "idle" }`（自主作息 `schedule.ts` 闹钟/每日定点/触发器命中逻辑在 `index.ts` 与 `schedule.ts` 并行判定）。

#### `renderContext(now)` 输出约束
- 仅返回客观作息状态短语（`清醒` / `临近睡前` / `夜间静默窗`）供 `<runtime circadian="..." />` 注入；严禁输出情绪分数或虚构心情（NG-4）。

---

## 4. `ActivityPlugin` 生命周期与首个观影扩展（`cinema` · Ring 1.5）（`server/src/extensions/`）

### 4.1 SQLite 新增表迁移（内联于 `server/src/core/db.ts`）

`stickers` 在 `MIGRATION_001_INIT` 建表，`activity_sessions` 在 `MIGRATION_003_ACTIVITIES` 建表，配合 `media_assets.activity_session_id` 外键约定与贴纸元数据：

```sql
-- 1. 活动会话生命周期表（供 ActivityPlugin、daily_wrapup 前沿门禁与 media/ 24h 淘汰任务共用）
CREATE TABLE activity_sessions (
  id                TEXT PRIMARY KEY,          -- ULID
  slug              TEXT NOT NULL,             -- 如 cinema
  title             TEXT NOT NULL,             -- 人类可读片名/活动标题
  topic_hint        TEXT NOT NULL,             -- 归一化卡片主题 slug（如 severance-s2）
  status            TEXT NOT NULL DEFAULT 'active', -- active | stale | ended
  start_event_id    TEXT NOT NULL,             -- 活动开始时的基准 event.id（供前沿门禁截断）
  end_event_id      TEXT,                      -- 活动结束时的末条 event.id
  started_at        INTEGER NOT NULL,
  ended_at          INTEGER,                   -- 供 Spec 02 §8.3 判定结束是否满 24h
  last_heartbeat_at INTEGER NOT NULL,          -- 最近一次进度/帧/对话活跃时间
  metadata          TEXT                       -- JSON（如 source、season、episode、positionSec、playbackState、latestFrameHash）
);
CREATE INDEX idx_activity_sessions_status ON activity_sessions(status, slug);
CREATE INDEX idx_activity_sessions_ended  ON activity_sessions(status, ended_at) WHERE status = 'ended';

-- 2. 互发表情贴纸清单（二进制正文统一存 media/ 且 pinned = 1；v7 补 user_use_count / user_last_used_at 独立记录用户频次）
CREATE TABLE stickers (
  id                TEXT PRIMARY KEY,               -- 贴纸短 ID（如 cat-nod）
  label             TEXT NOT NULL,                  -- 简短中文语义（≤ 20 字，UI 展示）
  description       TEXT NOT NULL DEFAULT '',       -- 可选画面/动作描述（≤ 60 字，注入模型上下文；v14 新增）
  pack              TEXT NOT NULL DEFAULT 'default',
  media_hash        TEXT NOT NULL,                  -- 关联 media_assets.hash
  use_count         INTEGER NOT NULL DEFAULT 0,
  last_used_at      INTEGER,
  user_use_count    INTEGER NOT NULL DEFAULT 0,     -- 仅统计用户主动发送次数（UI 常用栏）
  user_last_used_at INTEGER,                        -- 用户最近一次发送时间戳
  created_at        INTEGER NOT NULL
);
CREATE INDEX idx_stickers_recent ON stickers(last_used_at DESC, use_count DESC);
```

### 4.2 `ActivityPlugin` 通用并发与生命周期规则

1. **单活跃活动约束**：单Psyber同一时刻最多允许 **1 个** `status IN ('active', 'stale')` 的活动会话；若尝试开启新活动而旧活动尚未结束，接口返回 `409 ACTIVITY_ALREADY_ACTIVE`（附当前活跃会话 `id` 与 `slug`），避免 `activityHint` 与 `daily_wrapup` 前沿门禁产生歧义；
2. **与 `daily_wrapup` 前沿门禁联动**：只要存在 `status IN ('active', 'stale')` 的活动会话，常规 `daily_wrapup` 自动跳过；若触发 75% / `CONTEXT_OVERFLOW` 强换段，`Spec 02` §5.2 使用 `minActiveActivityEventId = session.start_event_id` 截断拉取上限，确保游标绝不跨过进行中的活动；
3. **活动结束与归档派发**：活动转为 `ended` 时，同步写入 `ended_at = Clock.now()` 与 `end_event_id`，触发 `onActivityEnded({ sessionId: id, slug, topicHint, sinceEventId: start_event_id, untilEventId: end_event_id })` 通知「架子」异步执行分集剧情客观归档（原 `activity:cinema` 专题记忆整理轮与 `digested_activity_spans` 已退役，观影期间的主观闲聊统一由标准 `daily_wrapup`/`bedtime` 消费）。

### 4.3 首个内置扩展：观影伴看（`cinema` · `server/src/extensions/cinema/`）

#### 端点与状态流转（对齐 `API.md` §3）
- **`POST /api/v1/activities/cinema/start`**：接收 `{ title?, source?, season?, episode?, durationSec?, topicHint? }`。支持**纯 Bun/TS 进程内直连（macOS 默认，零 Python、零本地 HTTP 跳转）**与外部 HTTP 采集桥回落双模式：
  - **进程内直连模式（`InProcessCoWatchBridge`）**：当 `cinema.command` 为空、`"cowatch"` 或 `"in-process"` 且未指向远程 `bridgeUrl` 时，由服务端在 Bun 进程内直接驱动 `server/src/extensions/cinema/cowatch/`（纯 TypeScript 引擎）并通过 stdio NDJSON 直接控制原生 Swift 二进制 `cowatch/youku_helper --daemon`（默认数据目录 `<dataDir>/cowatch` 实现按实例隔离存储）；
  - **外部 HTTP 桥回落模式**：若配置了外部 `cinema.bridgeUrl` 或自定义外部 `cinema.command`，先探测 `/health`；若已可达则直接复用外部运行中的采集源；若不可达、且 `cinema.autoStart === true`、为本机回环地址且 `cinema.command` 非空，则按需拉起并短轮询 `/health`（上限 `cinema.startTimeoutMs`，默认 `8000ms`）；异常或超时则安全降级并以 `bridge.reachable = false` 附可读 `bridge.error` 继续开启纯对话观影；
  - 采集就绪后按 `cinema.syncPauseResume` 最佳努力唤醒并自动补全剧名/集数/进度；进程内模式若首探尚无活窗口（`has_window === false`），先执行一次短超时 `/auto_window` 探测避免误闪旧剧名或等待整轮巡检间隔。未检测到活窗口（或窗口仅含通用/占位标题）时，不回退读取 `characters.json` 里上次的 `active_drama`：会话标题保持占位 `"一起看视频"`、`metadata.hasWindow = false`、不关联「架子」历史作品，且未显式指定 `drama` 时角色表（`GET /api/v1/activities/cinema/characters` 与 `cowatch` `/api/characters`）保持留空，角色增删改/导入在无剧名时明确拒绝（防误写旧剧）；若 `topicHint` 未传，由服务端对 `title` + `season` 做确定性 slug 归一化（保留小写字母/数字/中文短词并用 `-` 连接，最大 48 字符）；写入 `events (role='system', kind='activity_event', activity='cinema')` 与 `activity_sessions (status='active')`，广播 SSE `activity.updated`；
- **`POST /api/v1/activities/cinema/frame`**：接收 `{ sessionId?, positionSec, playbackState: "playing" | "paused", frameBase64?, mediaHash?, subtitle?, characters?: Array<{ name: string; aliases?: string; outfit?: string; relation?: string }> }`（`sessionId` 可选，缺省自动命中当前唯一活跃 `cinema` 会话；支持外部推入单帧或 **2×2 四宫格分镜图**，并同步维护防脸盲角色定妆小抄）。更新 `last_heartbeat_at = Clock.now()` 与 `metadata`（若原为 `stale`，自动恢复为 `active`），并广播 `activity.updated`；
- **`POST /api/v1/activities/cinema/end`**：接收 `{ sessionId?, reason?: "user_ended" | "finished" | "timeout" }`（`sessionId` 可选，缺省命中当前活跃 `cinema` 会话）。进程内模式下直接停止 `CoWatchEngine` 并关闭 `youku_helper --daemon`；外部托管进程且 `cinema.stopOnEnd === true`（默认）时优先执行 `SIGTERM`（超时 `SIGKILL`）优雅关闭；外部手动启动进程则在启用 `cinema.syncPauseResume` 时最佳努力通知 `/pause` 休眠。随后将 `status` 置为 `ended`、写入 `ended_at` 与 `end_event_id`、写结束 `activity_event`、广播 `activity.updated` 并触发 `onActivityEnded`（接入「架子」分集剧情归档）；主服务停机时亦统一清理全部进程内引擎与托管子进程。
- **零延迟伴看拉取、按节奏静默接力与可选主动搭话**：
  - 观影活跃期间，用户每次发送消息时 `DirectEngine` 自动拉取伴看上下文（进程内直调 `InProcessCoWatchBridge.pull({ clear: true })` 或外部 HTTP `<bridgeUrl>/pull?clear=1`，超时默认 `2500ms`，异常自动降级不阻塞聊天），将 `<video_cowatch_context>` 图文时间轴注入 Dynamic Tail（`cowatch` 源头先做双语字幕中文优先与片尾演职员表/下集预告去噪），并获取按新场景动态拼出的分镜图（`1` 帧单图、`2` 帧 `2×1`、`3–4` 帧 `2×2`、`5–6` 帧 `3×2`、`7–9` 帧 `3×3`、`10–18` 帧自动拆成 2 张图连续编号 `#1..#N`，优先保住每个不重复的新场景至少一帧，仅首张带顶部角色定妆栏；**仅当轮可见的临时多模态图片块**，绝不落盘 base64 进 `events`，下一轮自动回收保护 Prompt Cache），同时自动同步剧名切换、进度与已核实角色名单（`verifiedCharacters`）到 `activity_sessions` 及「架子」`hub_items.meta`；
  - **第 1 层 · 按电影节奏静默接力（默认开启 `cinema.relayEnabled=true`）**：观影活跃期间，后端定时轻探采集状态（间隔 `cinema.relayPollIntervalSec`，默认 `10s`，`/health` 暴露未拉取关键帧数、场景帧数与距上句台词秒数）；非暂停态满足任一自然节拍条件即静默收割清洗后的时间轴与分镜摘要存入 `cinema_relay`（不刷新 `last_heartbeat_at` 以防破坏防误结束巡检；切剧或结束伴看自动清空）：① **视觉满格主轨**：未拉取的新场景锚点帧（真切镜/画面字卡，已按 Vision FeaturePrint Rev2 校准阈值 `0.76` 并配合 8 帧滑窗 `0.62` 过滤正反打）达到 `cinema.relayGridFrames`（默认 `9`，刚好攒满一张 `3×3` 九宫格；若正值连续对白且距上句 `< 2.5s`、尚未达 `relayGridFrames + 3` 则稍候停顿气口避免拦腰截断）；② **对白气口轨**：台词达软门槛（`max(25, floor(relayThreshold × 0.55))`）且刚发生新场景切换或对白停顿 ≥ `5s`；③ **防溢出硬兜底**：`subtitles_buffered >= cinema.relayThreshold`（默认 `75`，提前于 `cowatch` 的 `maxlen=100` 队列上限）。若累计字符超过 `cinema.relayMaxChars`（默认 `3600`），配齐 `digest` 槽位时后台自动将较早分段压缩为客观前情提要，未配时按预算滚动保留最新段；
  - **第 2 层 · 伴看按节奏主动搭话（可选开关 `cinema.proactiveCommentEnabled=false`）**：开启后，每当后台按节奏收割到新剧情段落、且满足全部护栏（门为 `open`、非勿扰/睡眠窗/自设 `dnd`、视频未暂停、距上次用户发言及上次主动**开口**均 ≥ `cinema.proactiveCooldownMin` 默认 `2` 分钟、且连续未回伴看主动搭话 `< 1`）时，触发一次带 `<aside>` 心里话/沉默协议（兼容 `[SILENT]`）的 `wake` 轮并附带当轮动态分镜图，由 Psyber 自主决定是否开口（无须硬接话）；仅当真正开口落盘（非静默）后才按水位线确认消费并进入完整 `proactiveCooldownMin` 冷却，若选择纯 `<aside>` / `[SILENT]` 则仅记极短防抖（`30s`）并等待下一批新节奏水位，不重罚完整冷却；调用瞬时失败则短退避并保留接力缓冲不丢剧情；
  - **当轮剧情片段摘要（`cinemaDigest`）、滚动前情与丢窗透传**：观影期间用户每轮发言若拉取到新画面或真实新台词/字卡/纯画面事件（跳过 `reusedGrid = true` 且无新事件内容、仅含 `📍 画面 #N` 四宫格锚点行的纯沿用轮），且显式配置了 `llm.slots.cinema_digest`（伴看剧情摘要专属可选槽位，留空自动回落 `llm.slots.digest`，绝不回落 `chat`；默认超时 `25s`）时，由 `DirectEngine` 与主模型**并行**调用多模态伴看摘要模型，结合当轮动态分镜图（1–2 张）、本轮消费台词/前情接力、用户发言、**已确认角色表**（自动剥离 `hub_items.meta.cast` 演员真名并禁止将演员名写入剧情），以及同场次**滚动前情上下文**（紧邻最近 ≤5 条带进度时间戳的已完成摘要 + 后台按节奏滚动维护的 `activity_sessions.metadata.runningSynopsis` 本场主线与人物关系备忘，首版满 4 轮生成、后续每增 6 轮或片长推进 ≥15 分钟且 ≥3 条更新；短间隔 ≤25 秒且少台词时提示按同一场戏延续写 1–2 句；换集自动隔离、手动重跑历史轮次按 `beforeSeq` 严格防穿越不泄露后续主线），生成 2–4 句客观剧情片段摘要回填至 `events.metadata.cinemaDigest`（绝不写主观情绪，绝不阻塞主回复；后台 `cinema_relay` 摘要同样复用 `cinema_digest` 槽位、滚动前情与人名规范：名单仅为外文/拼音而中文字幕已有中文译名时优先统一用中文名）；后续轮次回放历史时以 `[伴看 <进度> · 剧情摘要：...]` 替代原先剥离的大图与原台词并锁入 `historyUserContentCache` 保护 Prompt Cache，同时同步供 `tidy` 与 `chat_history` 回溯；当采集桥回报 `has_window: false`（暂未锁定视频窗口）时，服务端同步写入 `activity_sessions.metadata.hasWindow = false` 与 `cinemaSnapshot.hasWindow = false` 并提示前端展示「暂未检测到视频窗口」，避免默默沿用旧帧误导用户；
  - **全屏影院悬浮伴看态（`overlayMode`）**：桌面端开启全屏影院悬浮窗后调用 `POST /api/v1/activities/cinema/overlay`（`{ enabled: boolean, sessionId?: string }`），在活跃会话 `metadata.overlayMode` 同步开关态并广播 `activity.updated`。当 `overlayMode === true` 时，`getActiveTurnContext` 在 `<active_activity>` 标注 `view="fullscreen_overlay"` 并追加客观观看形态事实（告知对方此刻全屏观影、回复以紧凑悬浮卡浮于画面角落，边看边聊时大段长文易遮挡画面或打断节奏，由 Psyber 自主把握篇幅；严格遵守 `prompts/README.md` 只给事实不给文风铁律，且仅在 Dynamic Tail 注入、零击穿 Prompt Cache）；关闭悬浮或结束伴看后自动解除。
  - **伴看 60 秒内存音频回溯（默认随伴看开启 `cinema.audioRewindEnabled=true`）**：由本地采集端 `cowatch`（`youku_helper --daemon`）在伴看活跃期于内存中滚动缓存最近 60 秒音频流（优先复用 `SCStream` 窗口音频并支持 `CoreAudio Process Tap` 自动回落，绝不落盘、伴看停止或关闭开关即清空释放）。Psyber 可在 `cinema.get_frame_at` 中传 `include_audio: true`（可选 `audio_duration_sec` 5..30s，默认 15s）按目标时刻回溯剧声与画面；用户也可在右上角伴看条或 macOS 全屏悬浮窗一键调用 `POST /api/v1/activities/cinema/audio-clip` 捞回刚刚 15 秒剧声挂到待发区（跨端可用）。
  - 配套只读/控制路由：`GET /api/v1/activities/cinema/grid`（带鉴权代理四宫格缩略图供跨端 Flutter 预览）、`POST /api/v1/activities/cinema/audio-clip`（从 `cowatch` 60 秒环形缓存截取近期剧声并落盘 `media/` 供挂到待发区）、`GET /api/v1/activities/cinema/windows`、`POST /api/v1/activities/cinema/window`、`POST /api/v1/activities/cinema/mode`、`POST /api/v1/activities/cinema/overlay`、`GET /api/v1/activities/cinema/characters`、`DELETE /api/v1/activities/cinema/characters/:name`、`GET /api/v1/activities/cinema/avatar`、`GET /api/v1/activities/cinema/proposals/:id/preview`、`POST /api/v1/activities/cinema/proposals/:id/decide`。

#### 抽帧控量与上下文预算护栏（由 `cowatch` 自控采样，服务端控体积与注入）
- **采样节流由 `cowatch` 自控**：抽帧频率、场景切换锚点（8 帧代表镜头去重滑窗 + 切新场景至少保 1 帧）、静音/暂停去重与环形帧缓存均由本地采集端 `cowatch` 自主控制，服务端 `/pull` 按需拉取最新动态分镜图（`1–9` 帧单张自适应拼图，`10–18` 帧自动拆成 2 张图尽量全留）而不缓存旧大图；若外部调用手动推流端点 `POST /api/v1/activities/cinema/frame`，服务端不再做额外 15 秒时间节流；
- **体积与格式约束**：客户端上报前缩放至长边 `≤ 1024px`（JPEG/WebP）；服务端校验手动上报单帧解码后 `≤ 512 KB`（超限返回 `413 PAYLOAD_TOO_LARGE`），按 SHA-256 去重存入 `media/`（`origin = 'cinema_frame'`, `activity_session_id = session.id`, `pinned = 0`）；
- **分镜图注入红线**：主对话 Dynamic Tail 的 `<active_activity>` 仅展示当前片名、集数、播放进度、已登记的角色定妆小抄、近期台词与**当轮最新动态分镜图（1–2 张，最多 18 格）**（仅当轮以临时多模态图像块送入模型，跨轮绝不落盘 base64，采集离线时自动降级为纯文字进度与台词描述）；
- **媒体清理衔接（已落地，见 `Spec 02` §8.3）**：`cinema_frame` 纳入通用引用感知分级清理（默认 `transientTtlHours = 24`）；活跃/暂停态伴看会话中的帧自动豁免，任何被 `memory/`、`hub_notes`、`user_collections`、`desk/`、`private/` 或 `user_drawer/` 引用的帧均自动作为 GC Root 永久保留，不再单独依赖 `cinema.bookmark` 工具。

#### 防误结束机制（Anti-Premature-End）
- 客户端切后台、断网重连或暂停倒水**绝不自动结束观影**；
- 服务端在定时心跳中巡检活跃 `cinema` 会话的 `last_heartbeat_at`（任何新帧、进度心跳或带 `activity='cinema'` 的聊天消息都会刷新它）：
  1. **停更 `≥ 30 分钟`**：将 `status` 置为 `stale` 并广播 `activity.updated`，前端观影卡出现温和提示“暂停有一会儿了，要结束这场观影吗？”（用户发新帧或聊观影即自动恢复 `active`）；
  2. **停更 `≥ 4 小时`**（或已进入 `bedtime` 睡眠窗且停更 `≥ 1 小时`）：服务端自动执行软结束（`reason: "timeout"`），置 `ended_at` 并触发 `onActivityEnded`（「架子」分集剧情归档），防止僵尸活动长期占用活跃活动槽位。

#### 观影专属 Tier 2 工具（观影活跃时在 Dynamic Tail 暴露，经 `tool_call` 执行）
- **`cinema.status`**（`security: "auto"`）：返回当前片名、集数、精确进度、播放/暂停态、内容模式与采集源状态；
- **`cinema.save_character`**（`security: "auto"`）：登记或更新当前剧集的角色档案。为防止自动抠图张冠李戴污染角色表与摘要模型：对**已存在角色仅更新文字字段（无新抠图 `from_panel=0` 且无 `panel_progress`）**时直接放行写入；对**新建角色或涉及抠图换剧照**时，先调 `cowatch` `/api/characters/preview_crop` 仅生成临时预览人脸图，进入待确认提案队列并广播 SSE `cinema.proposals.updated`（绝不阻塞当前对话回复），待用户点「确认 / 编辑后确认 / 认错了」后才正式写入或丢弃；
- **`cinema.rename_character`**（`security: "auto"`）：将前期外观暂代称呼归并为真实姓名时同样进入待确认提案队列（附原角色头像预览），经用户确认或编辑真名后再调用 `cowatch` 正式重命名与迁移头像；
- **`cinema.get_frame_at`**（`security: "auto"`，参数 `{ progress?, seconds_ago?, count?, include_audio?, audio_duration_sec? }`）：按进度时间或相对秒数回看本地环形缓存中的历史关键帧，并以当轮临时图片块返回模型（跨轮自动回收）；当 `cinema.audioRewindEnabled` 开启且传 `include_audio: true` 时，同步从 `cowatch` 最近 60 秒内存音频环形缓存中截取目标时刻附近 `audio_duration_sec`（5..30s，默认 15s）伴看剧声落盘 `media/` 留 `media:<hash>`，按主模型音频能力当轮直听或降级 `slots.digest`（跨轮自动回收，超 60 秒范围时仍正常出图并温和说明音频缓存范围）；
- **`cinema.switch_window` / `cinema.set_mode`**（`security: "auto"`）：列出/切换当前伴看锁定的播放器窗口（传 `0` 恢复自动识别）或切换 `auto` / `drama` / `variety` 内容模式。

---

## 5. 外部 MCP 桥接挂入 Tier 3 工具池（Ring 1.5）（`server/src/extensions/mcp.ts`）

### 5.1 配置与凭证分离

外部 MCP 服务器清单位于 `<dataDir>/config.json` 的 `mcpServers` 节点（敏感令牌只存 `<dataDir>/credentials.json`，通过 `credentialKey` 引用，严禁明文落入 `config.json`）：

```ts
export interface McpServerConfig {
  id: string;                            // 唯一标识，匹配 ^[a-z0-9][a-z0-9_-]{0,31}$
  enabled: boolean;
  transport: "stdio" | "streamable_http";
  // stdio 传输
  command?: string;
  args?: string[];
  env?: Record<string, string>;          // 允许值使用 "${cred:<key>}" 占位符从 credentials.json 注入
  // streamable_http 传输
  url?: string;
  headers?: Record<string, string>;      // 同样支持 "${cred:<key>}"
  // 安全与超时治理
  trustLevel?: "confirm" | "auto";       // 缺省 "confirm"（保守默认）
  autoAllowTools?: string[];             // 仅指定只读工具名放行 "auto"，其余仍走 "confirm"
  timeoutMs?: number;                    // 单次调用超时，默认 30_000，上限 120_000
}
```

### 5.2 Tier 3 挂载、权限与容错红线

1. **命名空间隔离与稳态缓存**：所有外部 MCP 工具自动注册为 `mcp.<serverId>.<toolName>`，强制 `tier: 3`（**绝不进入 Tier 1 `tools[]`**，确保 Static Prefix Prompt Cache 零抖动）；Psyber通过 `tool_search(query)` 检索精简 schema 后经 `tool_call` 调用；
2. **默认保守审批**：除用户在 `config.json` 显式设为 `trustLevel: "auto"` 或列入 `autoAllowTools` 的工具外，外部 MCP 工具一律默认 `security: "confirm"`，调用时挂起工具循环并走 `Spec 01` §4.3 审批卡；
3. **非阻塞启动与故障隔离**：
   - 后端启动时**异步**连接各已启用 MCP 服务器（单服握手超时 `10s`）；任意外部 MCP 不可达、进程崩溃或协议异常仅记录结构化告警并标记该服为 `degraded`，**绝不阻塞 Psyber 启动或影响主对话**；
   - `stdio` 子进程意外退出时采用指数退避重连（`2s → 10s → 30s`，最多 3 次；仍失败暂停重连，待用户通过设置热重载或手动重连恢复）；
4. **输出截断、图片透传与超时保护**：单次工具调用受 `AbortSignal.timeout(timeoutMs)` 严格保护；返回文本超过 **`8000` 字符**时截断末尾并附 `[外部工具输出已截断，原始长度 N 字符]`，避免外部 MCP 返回巨型 JSON 击穿单轮上下文；返回的 `image` 内容块（及 `resource` 中的 `image/*` blob，支持 `image/jpeg`、`image/png`、`image/webp`、`image/gif`，单次最多 `4` 张、单图 ≤ `3.5 MB`）透传为当轮临时 `ToolResult.images` 送给模型，跨轮不落盘 base64、不写入 `events` 文本，杜绝 base64 串进输出或污染后续 Prompt Cache；
5. **热重载清理与生态预设**：`PATCH /api/v1/settings` 修改 `mcpServers` 后，先优雅关闭已移除或变更的子进程（`SIGTERM`，3s 后 `SIGKILL`），注销旧工具并重新发现注册新工具；客户端设置页提供常用开源 MCP 生态预设模板（一键填入命令/参数框架与环境变量占位符），降低非程序员配置门槛。

---

## 6. 独立扩展规程与 Ring 2 蓝图（`bash`、三层轻重感知、音乐与 RP 舞台）

### 6.1 `bash` 废纸篓可逆守卫（已落地，用机制替代审批疲劳）
- **核心原则「拦 `rm` 不拦删除」**：在默认工作区 `desk/` 内免审读写，日常删除重定向至系统废纸篓（100% 可逆，免频繁审批打断）；仅当命令命中不可逆删除（`rm` / `mkfs` / `dd`）、绕路偷截屏（`screencapture`）或试图读取 `memory/`/`private/`/`credentials.json` 等受保护路径时硬拦截或升级为 `confirm` 审批。

### 6.2 三层轻重伴生感知、自主条件触发器与透明感知账本（对应 C5.1, C5.2）
1. **双层主权与零管家预设**：
   - 用户在 `config.json` 的 `perception` 节点配置采集上限（总开关 `enabled` + 分源开关 `desk` / `place` / `phone` / `weather`，全部默认 `false`，关闭即不采不存）；
   - 系统侧模块 `server/src/perception/`（仅依赖 `core/`，严禁反向依赖 `memory/` / `engine/`）只产出纯客观状态快照与变化边沿事件，**严禁内置任何“连续工作满 X 小时提醒喝水”之类的管家硬规则**；
   - Psyber 侧通过 Tier 3 `schedule` 工具的 `triggers[]`（与 `daily`/`alarms`/`dnd` 并列，初始为空 `[]`）自主编写何时唤醒自己的条件规则（如 `place.entered`、`place.left`、`desk.locked`、`desk.unlocked`、`desk.idle`、`desk.active_streak`、`weather.changed`、`phone.focus_started`、`phone.focus_ended`，支持 `match` / `between` / `cooldownMin` / `once` / `note`）；命中后统一受睡眠窗、Psyber 自设 `dnd`、用户勿扰、观影活跃期、活跃对话窗口（30m 内不额外唤醒）、连续未回退避与 `dailyWakeBudget` 护栏约束。对于一次性边沿信号（`!ephemeral`），若命中的规则被睡眠窗（`in_sleep_window`）、勿扰（`in_resident_dnd` / `user_undisturbed`）、并发唤醒（`wake_in_flight`）拦截，或唤醒轮因模型 API 返回错误失败，自动持久化暂缓（`schedule:pending_triggers`，默认 2 小时有效、`routine.bedtime_ready` 1 小时、API 失败 5 分钟退避最多重试 3 次），并在出睡眠窗/解勿扰或退避到期后自动补发（若累计多条到期的暂缓/失败信号，合并为**单次**唤醒与**单条**推送，严禁连续多次唤醒；仅扣 1 次额度）；期间若用户主动发消息、出现对立反转信号（如锁屏后已解锁、到家后已出门）或规则失效则自动作废。
2. **三轻重分级（第一批落地余光感知与条件触发）**：
   - **余光扫到（被动粗粒度 · 已落地）**：
     - `desk`：macOS 本机轻量轮询（`ioreg` 空闲/锁屏 + `lsappinfo` 前台应用名，绝不采窗口标题/URL/输入）或客户端上报，归一化为 `active`/`idle`/`locked`、连续活跃时长与 App 粗分类（`coding`/`meeting`/`browser`/`media`/`chat`/`writing`/`other`），活跃聊天期自动抑制自引用刷屏；
     - `place`：经 `POST /api/v1/perception/report` 接收语义地点标签（`home`/`work`/`out`/`transit` 等，**服务端硬拦截原始 GPS 坐标字段**）；
     - `phone`：经 `POST /api/v1/perception/report` 接收手机专注模式（`work`/`driving`/`sleep`/`personal`/`dnd`/`off`）；
     - `weather`：Open-Meteo 免 Key 定时拉取（按配置城市或粗略经纬度），仅在显著天气剧变（转雨/雪、雷暴、24h 温差超阈值、大风/极端温度）时发出边沿事件；
     - Dynamic Tail 在开启感知且存在新鲜数据时注入极简防抖一行 `<perception>...</perception>`；全部采样边沿与触发器判定写入 `<dataDir>/logs/perception.jsonl` 便于离线调试，不污染主陪伴 UI（NG-4）。
   - **凑过来看一眼（`look_at_screen` 显式工具 · 待后续）**：默认关闭；开启后截屏原图仅进当轮多模态上下文并**即用即删不落盘进记忆**，同时写入 `events (kind='perception.screen')` 与感知账本，聊天流独立渲染带理由与缩略图的 `ScreenCard`（永不折叠进工具聚合卡）；
   - **开口问（异步权限申请卡 · 待后续）**：详细睡眠分期/心率或未授权本机目录，绝不后台静默读取；Psyber发起带理由的异步申请，用户通过 `POST /api/v1/requests/:id/decide` 选择 `approve`（仅本次）/ `allow_today`（今天都允许）/ `decline`（不了），结果写入 `request.decided` 并作为新消息触达Psyber（与已落地的回合内同步互动卡 `ask_user` / `POST /api/v1/turns/:turnId/ask-user` 区分）。
3. **透明感知账本（`GET /api/v1/perception/ledger` · `DELETE /api/v1/perception/ledger/:scope`）**：独立存储于 SQLite `perception_events` 表（不混入 `events` 或 `memory/`），集中展示当前余光快照、近期状态变化与开关状态，支持按域（`desk` / `place` / `phone` / `weather` / `music` / `routine` / `ambient` / `presence` / `calendar_busy` / `mobile` / `all`）一键彻底擦除（擦除权永久归用户）。
   > 远程部署下的客户端采样下沉、同机防重仲裁、iOS 内置地理围栏与原生 `AppIntent`、新增低隐私感知域（`music`/`routine`/`ambient`/`presence`/`calendar_busy`）以及双轨听歌规程，详见 [`08-client-perception-and-music.md`](08-client-perception-and-music.md)。

### 6.3 音乐伴听与 RP 同窗舞台
- **音乐（`music`）**：遵循两态边沿感知，客户端提供可自由拖拽定位的迷你悬浮唱片/氛围白噪音胶囊（内置雨声/咖啡馆/微风等白噪音与同步歌词）。
- **角色扮演（`rp`）**：两个玩家（用户与Psyber）+ 独立叙述者；幕后只追加账本物理隔离在 `<dataDir>/rp/runs/`（守卫拦截Psyber `read`/`bash` 读取防剧透）；输入支持双括号 `(( ))` 戏外悄悄话（叙述者不可见，仅彼此可见）；双人面对面日常交互时通过轻量门控让叙述者自动让开直接对戏；客户端开戏时**同窗平滑覆盖主聊天区**（共用暖纸阅读字体，顶栏一键「回到聊天」，普通聊天流里折为一行 `在《剧名》里 ›`）。

---

## 7. Spec 03 出口验收清单（按 Ring 1 / Ring 1.5+ 分期对照）

### Ring 1 必过验收
- [ ] 门状态机 5 态 Schema 冻结、Ring 1 `guard` 暂拒 `cooling_off`/`departed`、`closed` 期间发消息仅存 `door_note` 不唤醒 AI、`door_notes_read` 与 `daily_wrapup` 游标彻底解耦（整理轮连续收且不推进 `door_notes_read`，`wake` 含纯 `<aside>` / `[SILENT]` 正常完成后推进）；
- [ ] `express` 单轮 3 次节流、`durationSec` 夹逼、静态 `stickers/` 启动同步入表与无效 `stickerId` 自救报错、`<stickers>` 注入严格 `≤ 32 条 / 1200 字符`；
- [ ] `desktop` + `webhook` 离线推送 5s 超时隔离、前台活跃抑制、睡眠窗静默、`wake` 连续 2 次未回退避停发、扁平 `circadian.ts` 跨午夜 `bedtime` 不重复触发且零内部浮点数泄露。

### Ring 1.5 / Ring 2 扩展验收
- [ ] （Ring 1.5 / Spec 09）`private/` 抽屉清单（`GET /drawer/resident` / `/drawer`）绝不返回正文（旧 `POST /drawer/:id/open` 强拆已随 Spec 09 退役返回 `410 GONE`）；Bark / ntfy 独立通道与单设备推送令牌扇出（单设备令牌待补）；
- [x] （Ring 1.5）`activity_sessions` 建表、单活跃活动互斥、`cinema`（`cowatch` 自控采样与 512KB 上限 + 当轮临时四宫格注入 + 30m `stale`/4h 软结束防误结束）及引用感知 `media/` 分级自动清理（见 `Spec 02` §8.3）；
- [ ] （Ring 1.5）外部 MCP 桥接全部归入 Tier 3 `mcp.<serverId>.<toolName>`、凭证分离、单服宕机零阻塞主服务、8000 字截断与热重载子进程清理；
- [ ] （Ring 2）冷静期 24–72h 时间锁与超时自然退回 `closed`、`DEPARTED.md` 原子写出诚实声明并转为只读 `410 GONE`。
