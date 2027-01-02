# Spec 04 · REST/SSE 精确契约、多端同步、消息版本状态机与 Flutter 客户端架构规程

> **状态**：现行活契约
> **版本**：v0.7（2026-12-16，同步 API v1.1：补齐 `sse.ts` 已落地的 7 个扩展 SSE 事件、更新 §2.3 标题与 Spec 09 旧强拆接口退役说明）
> **上游契约**：[`CAPABILITIES.md`](../CAPABILITIES.md) v1.4 · [`ARCHITECTURE.md`](../ARCHITECTURE.md) v0.9 · [`MEMORY.md`](../MEMORY.md) v1.0 · [`API.md`](../API.md) v0.9 · [`01-engine-tools-prompts.md`](01-engine-tools-prompts.md) v1.3 · [`02-memory-execution.md`](02-memory-execution.md) v0.9 · [`03-boundaries-expression-activities.md`](03-boundaries-expression-activities.md) v0.6
> **负责模块**：`server/src/api/`、`server/src/store/`、`app/lib/`

---

## 0. 模块依赖与前后端边界护栏

- **服务端（`server/src/api/`）**：Hono 路由层只负责参数校验、Bearer Token 鉴权、SSE 广播封装与 HTTP 错误码映射，**严禁在路由层直接拼接 Prompt、直写 `memory/` 磁盘或复制召回/锁逻辑**；全部业务经由 `engine/`、`store/`、`memory/`、`expression/`、`extensions/` 导出方法调用。
- **客户端（`app/lib/`）**：严格遵守「窗不跑生活」（C6.1），Flutter 客户端只管展示、输入、多地址选路、断线续传与具身渲染，**绝不在 Dart 侧复制召回打分、游标判定、冷静期计时或权限校验逻辑**。
- **通用响应约定**：
  - 所有时间戳为 Unix 毫秒整数（`epochMs: number`）；
  - 所有错误统一返回 `{ "error": { "code": string, "message": string, "details"?: unknown } }`；
  - 所有媒体资产均返回相对路径 `/api/v1/media/<sha256>`，**历史接口严禁内联 base64**（单页响应 `< 200 KB`）；
  - **两套序号严格隔离**：`eventSeq` 为 SQLite `events.seq`（持久事件表序号）；`streamSeq` 为 SSE 内存环形缓冲序号（含 `turn.text` 等瞬态流帧），两者绝不混用。

---

## 1. 设备配对、鉴权与令牌安全规程

### 1.1 一次性配对码与长期 Bearer Token

1. **配对码生成（服务端本机 / CLI）**：
   - 启动 `server/` 首次无设备时，或在终端运行 `psyber pair`（等同 `bun run pair`，桌面端设置页也可触发），服务端在内存中生成一次性配对载荷：`code`（8 位 Crockford Base32，如 `K7M9-P2XQ`）、`expiresAt = Clock.now() + 300_000`（5 分钟有效）、`singleUse = true`；
   - 二维码内容为轻量 JSON：`{ "v": 1, "urls": ["http://192.168.x.x:3721", ...], "code": "K7M9-P2XQ" }`（仅在扫描后由客户端调用配对接口兑换 Token，二维码本身不含长期密钥）。
2. **兑换令牌（`POST /api/v1/auth/pair`）**：
   - 请求体：`{ "code": string, "deviceName": string, "platform": "macos" | "ios" | "android" | "windows" | "web" }`；
   - 校验通过后立即销毁一次性 `code`，生成 32 字节加密随机 `token`（前缀 `psb_`），**仅将 `SHA-256(token)`** 与 `{ deviceId, deviceName, platform, createdAt, lastSeenAt }` 存入 `<dataDir>/config.json` 的 `auth.devices[]`（绝不明文落盘 Token）；
   - 响应 `200 OK`：`{ "deviceId": string, "token": string, "instanceId": string, "serverVersion": string }`（同步返回 `instanceId` 供客户端持久化用于后续多地址防串连校验）；
   - 失败错误码：`401 PAIR_CODE_INVALID` / `410 PAIR_CODE_EXPIRED` / `429 PAIR_RATE_LIMITED`（单 IP 5 分钟内失败 5 次锁定 10 分钟）。
3. **仅对本机桌面端免码（`POST /api/v1/auth/local-pair`）与局域网自动发现**：
   - 服务端启动时生成 32 字节随机启动密钥写入 `0600` 权限的 `<dataDir>/local_pair.json`（停机自动清理）；`POST /api/v1/auth/local-pair` 严格要求来源 IP 为回环地址（`127.0.0.1` / `::1`）、禁止携带浏览器 `Origin` 头且密钥常量时间校验通过，仅供同机桌面端免码连入；
   - 已配对端可调用 `POST /api/v1/auth/pair-code` 签发 5 分钟一次性配对码与扫码二维码载荷；
   - 局域网自动发现（默认 UDP `37219`，`PSYBER_DISCOVERY=0` 可关闭）仅应答 `instanceId`、称呼与候选 URL 等非敏感元信息，绝不广播配对码或密钥；
   - 可通过 `PSYBER_TLS_CERT` 与 `PSYBER_TLS_KEY` 开启原生 HTTPS/TLS 加密传输，且服务端对跨站写请求执行 `Origin` 校验。
4. **请求鉴权与设备吊销**：
   - 常规 REST：请求头 `Authorization: Bearer <token>`；
   - SSE `/api/v1/stream`、媒体 `/api/v1/media/:hash`、窗台实景图 `/api/v1/webcams/:id/image`、书桌原文件 `/api/v1/desk/raw` 与本地音频 `/api/v1/music/local/*`（兼容 Web `EventSource` / `<img>` / 音视频组件无法带自定义 Header 的场景）：优先读 `Authorization` 头，其次允许 Query `?token=<token>`（服务端访问日志必须自动脱敏 `token=` 参数，绝不打印明文）；
   - **设备吊销**：通过 `PATCH /api/v1/settings` 提交 `revokeDeviceIds: string[]`，服务端立即从 `auth.devices[]` 移除对应设备、删除 `credentials.json` 中的 `pushTokens[deviceId]`，并主动关闭该设备的全部活跃 SSE 连接。
5. **错误码**：缺失、无效或已吊销令牌统一返回 `401 UNAUTHORIZED`。

---

## 2. 全部 REST 端点精确 JSON Schema（**Ring 1 仅落 `API.md` 标注的 15 个 REST + 1 个 SSE = 16 个核心端点**，其余按 Ring 1.5 / Spec 06–11 分期扩展）

### 2.1 健康检查、配对、OAuth、门状态与初生引导

| 端点 | 请求载荷 / Query | 响应 `200 OK` 精确结构 |
| :--- | :--- | :--- |
| `GET /api/v1/health` | 无（免鉴权，硬性 `< 20ms`，不扫磁盘/不调外网） | `{ "ok": true, "version": string, "instanceId": string, "serverTimeMs": number, "memoryMcpEnabled": boolean }` |
| `POST /api/v1/auth/pair` | `{ "code": string, "deviceName": string, "platform": string, "clientId"?: string }` | `{ "deviceId": string, "token": string, "instanceId": string, "serverVersion": string }` |
| `POST /api/v1/auth/pair-code` | 无（需已配对鉴权） | `{ "code": string, "expiresAt": number, "urls": string[], "qrPayload": string }` |
| `GET /api/v1/llm/oauth/providers` | 无 | `{ "providers": Array<{ "id": "openai"\|"openrouter", "label": string, "supportsBrowserCallback": boolean, "supportsManualPaste": boolean }> }` |
| `POST /api/v1/llm/oauth/start` | `{ "provider": "openai"\|"openrouter", "mode"?: "auto"\|"manual" }` | `{ "sessionId": string, "provider": string, "authUrl": string, "status": "pending", "expiresAt": number }` |
| `GET/POST/DELETE /api/v1/llm/oauth/sessions/:sessionId(/submit)` | `submit`: `{ "redirectUrl"?: string, "code"?: string }` | `GET`/`POST`: `{ "sessionId": string, "status": string, "error"?: string }`；`DELETE`: `{ "ok": true }` |
| `POST /api/v1/llm/oauth/disconnect` | `{ "provider": "openai"\|"openrouter" }` | `{ "ok": true, "provider": string }` |
| `GET /api/v1/door` | 无 | `{ "state": "open"\|"quiet"\|"closed", "note": string \| null, "updatedAt": number, "unreadDoorNotes": number }`（`cooling_off`/`departed` 留待 Ring 2 启用） |
| `GET /api/v1/genesis` | 无 | `{ "initialized": boolean, "named": boolean, "residentName": string \| null, "residentPronoun": string \| null, "userName": string \| null, "userPronoun": string \| null, "hasChatProvider": boolean, "timezone": string, "sleepWindow": { "start": string, "end": string } }` |
| `POST /api/v1/genesis` | `{ "residentName"?: string, "userName"?: string, "userPronoun"?: string, "timezone": string, "sleepWindow"?: { "start": string, "end": string }, "llm"?: Partial<LlmConfig>, "credentials"?: Record<string, { "apiKey": string }> }` | `{ "ok": true, "named": boolean, "residentName": string \| null, "residentPronoun": string \| null, "userName": string \| null, "userPronoun": string \| null }`（`credentials` 中的 BYOK `apiKey` 直落 `credentials.json` 0600，绝不写入 `config.json`；`self.md` 以 `name` 与可选 `pronoun: ""` 初始化（不再设 `named` 字段），若填 `residentName` 则写入 `name` 并直接完成定名，留空保持 `name: ""` 进入中性初生；同步初始化 `user.md` `name` 与 `pronoun`） |

### 2.2 聊天、门缝留言、版本控制、分享与审批

```ts
// 统一时间线条目视图（供 /chat/history 与 message.created / message.updated 共用）
// ExpressionPayload 定义见 ARCHITECTURE.md §5.1
export interface TimelineItem {
  id: string;                            // ULID (events.id)
  seq: number;                           // 全局单调事件序号 (events.seq)
  sessionId: string;
  turnId: string | null;
  clientMessageId: string | null;
  groupId: string | null;                // edit/reroll 版本组 ID
  version: number;                       // 当前版本号（1-based）
  versionCount: number;                  // 同 groupId 下可切换版本总数（candidate + active）
  role: "user" | "assistant" | "system" | "task";
  kind: "chat" | "door_note" | "wake" | "wake_trigger" | "silence" | "memory_task" | "activity_event" | "door.updated" | "mood.updated" | "avatar.updated" | "privacy.peeked" | "share.opened" | "perception.screen" | "request.decided" | "relationship.departed";
  activity: string | null;
  content: string;
  thinking?: string | null;              // 仅 assistant 折叠展示
  attachments?: Array<{ hash: string; url: string; mimeType: string; digest?: string }>;
  videoClip?: { mediaHash: string; durationSec?: number; mimeType?: string };
  voiceClip?: { mediaHash: string; durationSec: number; mimeType?: string; source?: "mic" | "system_audio" };
  attachmentDigest?: string;
  attachmentDigestStatus?: "pending" | "done" | "failed";
  cinemaSnapshot?: Record<string, unknown>;
  sticker?: { id: string; label: string; url: string } | null;
  blocks?: Array<{ type: "text"; text: string } | { type: "sticker"; id: string; label: string; url: string } | { type: "image"; hash: string; url: string }>;
  expressions?: ExpressionPayload[];     // 历史具身表达记录
  shares?: Array<{ id: string; title: string; content: string; openedAt?: number }>; // Ring 1.5 折叠分享卡
  toolSummary?: Array<{ name: string; label: string; ok: boolean; kind?: "general" | "screen"; previewImageUrl?: string }>;
  journalSteps?: Array<{ step: number; thinking?: string; tools?: Array<{ name: string; label: string; ok: boolean; kind?: "general" | "screen"; previewImageUrl?: string }> }>;
  model?: string;
  usage?: { model?: string; inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; estimatedCostUsd?: number };
  retracted?: boolean;                   // Ring 1.5 双向社交撤回标记（为 true 时界面隐藏正文与思考）
  retractedBy?: "user" | "resident";
  urgent?: boolean;                      // Ring 1.5 关门态一次性紧急直达标记
  openedAt?: number;                     // 门缝纸条首次拆阅时间戳
  readByResident?: boolean;              // 用户门缝纸条是否已被 Psyber 读取
  wakePhrase?: string;                   // 仅 wake_trigger；粗粒度唤醒短语
  silent?: boolean;                      // 仅 wake；独处沉默痕标记
  ownTime?: boolean;                     // 独处/唤醒标识
  wakeCategories?: string[];             // 独处工具粗粒度活动类别
  recallCount?: number;                  // 仅 assistant；供评测模式浮条显示
  aborted?: boolean;
  createdAt: number;
}
```

| 端点 | 请求载荷 / Query | 响应结构与关键状态码 |
| :--- | :--- | :--- |
| `GET /api/v1/chat/history` | `?before=<eventId>&limit=50`（`limit` 夹逼 `1..100`） | `200`: `{ "items": TimelineItem[], "hasMore": boolean, "nextBefore": string \| null, "latestEventSeq": number, "activeSessionId": string, "activeTurnId": string \| null, "activeTurn"?: ActiveTurnSnapshot, "latestStreamSeq"?: number, "rolloverInProgress": boolean, "identity"?: { "residentName": string \| null, "residentPronoun": string \| null, "named": boolean, "userName": string \| null, "userPronoun": string \| null }, "contextUsage"?: ContextUsageSnapshot }`（返回 `status IN ('active', 'retracted')` 且排除中间 `tool_step`/`tool_result` 的项，其中 `retracted` 项剥除正文与思考；按 `seq DESC` 截取 `limit` 条后翻转为 `seq ASC` 旧→新返回；若当前有在途可见轮次，同步返回截至 `latestStreamSeq` 的 `activeTurn` 实时快照供中途打开客户端无损衔接） |
| `POST /api/v1/chat/messages` | `{ "clientMessageId": string, "content": string, "activityHint"?: string, "attachments"?: string[], "stickerId"?: string, "videoClip"?: object, "voiceClip"?: { "mediaHash": string, "durationSec": number, "mimeType"?: string, "source"?: "mic" \| "system_audio" }, "urgent"?: boolean, "doorNote"?: boolean }`（`attachments` 为已上传的 media hash 数组；纯图/纯贴纸/纯音频允许 `content` 为 `""`；`urgent: true` 仅于 `closed` 态一次性直达，`cooling_off` 返 `409 DOOR_COOLING_OFF`） | `202 Accepted`: `{ "message": TimelineItem, "deliveredAs": "chat" \| "door_note", "turnId": string \| null, "deferredByDnd"?: true }`；重复 `clientMessageId` 幂等返回原记录；落盘新消息时立即重置 `consecutiveUnansweredWakes = 0`；出差互斥态返 `409 MCP_ACTIVE`；上下文达阈值时先同步整理旧会话再切新段；空消息返 `400 EMPTY_MESSAGE`；无效附件/贴纸返 `400 INVALID_ATTACHMENTS` / `400 INVALID_STICKER`；`departed` 返 `410 RELATIONSHIP_DEPARTED` |
| `POST /api/v1/chat/messages/:id/digest` | 可选 `?kind=attachment\|cinema` | `202`: `{ "ok": true, "messageId": string, "kind": "attachment"\|"cinema", "status": "pending" }`（未配 `digest` 槽位返 `409 DIGEST_NOT_CONFIGURED`；无对应媒体或伴看摘要来源返 `400`） |
| `POST /api/v1/chat/messages/:id/edit` | `{ "content": string, "clientMessageId"?: string }` | `202`: `{ "message": TimelineItem, "turnId": string \| null, "deferredByDnd"?: true }`（静默修对话，见 §4 状态机）；出差态返 `409 MCP_ACTIVE`；旧会话或非末条活跃用户消息返 `409 NOT_LATEST_USER_MESSAGE`；关门态编辑 `chat` 返 `409 DOOR_CLOSED`；`departed` 返 `410 RELATIONSHIP_DEPARTED` |
| `POST /api/v1/chat/messages/:id/reroll` | `{}` | `202`: `{ "turnId": string, "groupId": string, "nextVersion": number, "discardedAfterIds"?: string[] }`（静默修对话，仅限当前会话 `kind='chat'` 活跃助手回复，级联弃用同会话其后轮次，绝不告知Psyber）；旧会话或非目标类型返 `409 INVALID_REROLL_TARGET`；出差态返 `409 MCP_ACTIVE`；`closed`/`cooling_off` 返 `409 DOOR_CLOSED`；流式生成中返 `409 TURN_IN_PROGRESS`；`departed` 返 `410 RELATIONSHIP_DEPARTED` |
| `POST /api/v1/chat/messages/:id/version` | `{ "version": number }` | `200`: `{ "activated": TimelineItem, "groupId": string }`（仅允许在当前会话的 `candidate` 助手版本组间切换并广播 `message.updated`）；旧会话返 `409 SESSION_LOCKED`；目标非 `candidate` 返 `409 INVALID_VERSION_TARGET`；流式生成中返 `409 TURN_IN_PROGRESS` |
| `POST /api/v1/chat/messages/:id/retract` | `{}`（Ring 1.5 社交撤回） | `200`: `{ "retractedId": string, "eventSeq": number, "message": TimelineItem }`（仅允许用户撤回自己的活跃消息，置 `status = 'retracted'` 并广播 `message.updated`；流式生成中返 `409 TURN_IN_PROGRESS`；`departed` 返 `410 RELATIONSHIP_DEPARTED`） |
| `POST /api/v1/door-notes/:id/open` | 无 | `200`: `{ "ok": true, "id": string, "openedAt": number, "firstOpen": boolean }`（标记门缝纸条首次拆阅并广播 `door_note.opened`） |
| `DELETE /api/v1/chat/messages/:id` | 无 | `200`: `{ "deletedId": string, "deletedIds": string[], "eventSeq": number }`（当前会话静默级联软删目标及其后续消息与工具行，置 `status = 'deleted'`，绝不告知Psyber，广播 `message.updated`）；旧会话返 `409 SESSION_LOCKED`；`departed` 返 `410 GONE` |
| `POST /api/v1/turns/:turnId/abort` | 无 | `200`: `{ "ok": true, "turnId": string, "aborted": boolean }`（幂等；已结束轮返回 `aborted: false`） |
| `POST /api/v1/turns/:turnId/retry` | `{}`（Ring 1.5 原地无痕重试） | `202`: `{ "turnId": string, "retriedFromTurnId": string }`（沿用上一失败轮次的用户原话与同消息召回结果直接续跑，不重复插入用户消息气泡且不重复调用 Embedding/Decision；若上一轮已在多步工具循环中完成部分步骤，则补推已完成进度并从断点步骤接续；亦支持 `reroll` 失败后的原地断点重试）；非可重试失败轮返 `409 TURN_NOT_RETRYABLE` |
| `POST /api/v1/chat/wrap-up` | `{}`（Ring 1.5 手动存记忆换段） | `202`: `{ "oldSessionId": string, "newSessionId": string, "queued": false, "wrapped": boolean }`（同步完成旧会话 `daily_wrapup` 整理后切新段；若整理失败返 `502 ROLLOVER_FAILED` 且保留旧段不硬切） |
| `POST /api/v1/shares/:id/open` | `{}`（Ring 1.5 分享卡首次拆阅回执） | `200`: `{ "ok": true, "shareId": string, "openedAt": number, "firstOpen": boolean }`（幂等；仅首次写入 `share.opened` 并广播） |
| `POST /api/v1/turns/:turnId/approval` | `{ "approvalId": string, "decision": "allow" \| "deny", "scope"?: "once" \| "session" }` | `200`: `{ "ok": true, "approvalId": string, "decision": "allow" \| "deny" }`；已超时或已被他端处理返 `409 APPROVAL_ALREADY_RESOLVED` |
| `GET /api/v1/requests` | 无（Ring 2 异步申请卡列表） | `200`: `{ "pending": AsyncRequestView[], "recent": AsyncRequestView[] }`（健康细节、未授权目录等异步申请） |
| `POST /api/v1/requests/:id/decide` | `{ "decision": "approve" \| "allow_today" \| "decline" }`（Ring 2） | `200`: `{ "ok": true, "id": string, "state": string }`（记录决定并写入 `request.decided` 通知Psyber） |

### 2.3 召回评测、抽屉、活动、媒体、贴纸、模型用量、用户状态、感知账本与设置

```ts
// 活跃活动视图（供 /activities、/activities/cinema/* 与 activity.updated 共用）
export interface ActivitySessionView {
  id: string;                            // ULID (activity_sessions.id)
  slug: string;                          // 如 "cinema"
  title: string;
  topicHint: string;
  status: "active" | "stale" | "ended";
  startedAt: number;
  endedAt: number | null;
  lastHeartbeatAt: number;
  metadata: Record<string, unknown>;     // 如 cinema 的 source/season/episode/positionSec/playbackState/latestFrameUrl
}

// 脱敏设置快照（严禁返回任何 API Key / OAuth Token / Push Token 明文）
export interface SanitizedSettings {
  timezone: string;
  serviceDevice?: string;
  userPrompt?: string;
  userPromptUpdatedAt?: number | null;
  userPromptHistory?: Array<{ version: number; text: string; firstSentAt: number }>;
  llm: {
    providers: Record<string, { kind: string; authMode: "oauth" | "api_key"; baseUrl?: string; models?: string[]; modelOverrides?: Record<string, unknown>; authStatus: "configured" | "unset" }>;
    slots: LlmConfig["slots"];
    thinking: LlmConfig["thinking"];
    contextLimits?: LlmConfig["contextLimits"];
  };
  avatars?: { userUrl?: string; residentUrl?: string };
  identity?: { residentName: string | null; residentPronoun: string | null; named: boolean; userName: string | null; userPronoun: string | null };
  userStatus?: { moodText: string | null; undisturbed: boolean; updatedAt: number };
  residentStatus?: { moodText: string | null; updatedAt: number };
  recallEvalMode?: boolean; // 可选：是否开启对话召回评测检视模式（跨端持久化，默认 false）
  recallEvalNoticeResident?: boolean; // 可选：开启召回评测检视时是否坦诚告知Psyber
  dynamicStyleAnchor?: boolean; // 可选：每轮 chat 及活跃伴看 wake 尾部追加轻量自然感锚点（<style_anchor>，默认 false）
  persistSessionBaseline?: boolean; // 可选：是否按 session_id 持久化冻结 <session_baseline>（默认 true）
  recall: RecallConfig;
  radar: RadarConfig;
  circadian: { sleepStart: string; sleepEnd: string; bedtimeIdleMin: number; bedtimeForceAfterSleepEndMin: number; heartbeatIntervalMin: number; proactiveEnabled: boolean; proactiveMinGapMin: number; proactiveCooldownMin: number; dailyWakeBudget: number };
  pulse?: PulseConfig;
  residentSchedule?: ResidentScheduleView;
  notifications: { desktop?: { enabled: boolean }; webhook?: { enabled: boolean; url?: string }; bark?: { enabled: boolean; serverUrl?: string }; ntfy?: { enabled: boolean; serverUrl?: string; topic?: string }; hasBarkKey: boolean; hasNtfyToken: boolean };
  bash?: { deskDir?: string; allowedDirs: string[]; timeoutMs: number; maxOutputChars: number };
  webSearch?: { enabled: boolean; provider: "tavily"; defaultMaxResults: number; timeoutMs: number; tavilyKeyConfigured: boolean };
  memoryMcp?: SanitizedMemoryMcpConfig;
  cinema?: CinemaConfig;
  perception?: PerceptionConfig;
  music?: MusicConfig;
  hub?: HubConfig;
  tools: ToolCatalogItem[];
  disabledTools?: string[];
  mcpServers: Array<{ id: string; enabled: boolean; transport: "stdio" | "streamable_http"; trustLevel: "confirm" | "auto"; status: "connected" | "degraded" | "disabled" }>;
  devices: Array<{ deviceId: string; deviceName: string; platform: string; createdAt: number; lastSeenAt: number }>;
  system?: { version: string; dataDir?: string; configPath?: string; memoryDir?: string; catalogUpdatedAt?: number; catalogModelCount?: number };
}
```

| 端点 | 请求载荷 | 响应 `200 OK` 精确结构与关键错误码 |
| :--- | :--- | :--- |
| `GET /api/v1/turns/:turnId/recall` | 无 | `{ "turnId": string, "items": Array<{ "cardPath": string, "title": string, "track": "same_activity"\|"cross_vector"\|"daily_recent"\|"entity_direct"\|"cold_direct"\|"linked_hop"\|"verbatim_event", "semScore": number, "kwScore": number, "rerankScore": number \| null, "finalScore": number, "excerpt": string, "fullContent"?: string, "feedback"?: "useful"\|"noisy"\|"missed" }>, "log": TurnRecallLog \| null }`（**严禁包含 `private/`**；卡片与原话正文均经 `redactSecrets` 脱敏，原话标题规范化为 `历史原话 · MM-DD #<seq>`） |
| `POST /api/v1/recall/feedback` | `{ "turnId": string, "cardPath"?: string, "verdict": "useful"\|"noisy"\|"missed", "note"?: string }` | `{ "id": number, "ok": true }`（`useful`/`noisy` 必填 `cardPath`） |
| `GET /api/v1/recall/stats` | 无 | `{ "total": number, "useful": number, "noisy": number, "missed": number, "precision": number \| null, "byTrack": Record<string, { "hits": number, "useful": number, "noisy": number }> }` |
| `GET /api/v1/drawer` | 无 | `{ "items": Array<{ "id": string, "title": string, "createdAt": number, "updatedAt": number, "peeked": boolean, "lastPeekedAt"?: number }> }`（**绝不返回正文**；随 [Spec 09](09-desk-and-drawer.md) 演进为 `GET /api/v1/drawer/resident` + `/api/v1/drawer/mine/*` + `/api/v1/drawer/requests/*`） |
| `POST /api/v1/drawer/:id/open` | — | **已移除**（原 [Spec 09](09-desk-and-drawer.md) Phase 2 退役过渡桩已清理），改由 `/api/v1/drawer/requests` 双向查阅请求替代 |
| `GET /api/v1/activities` | `?probe=0` 可选 | `{ "activeSession": ActivitySessionView \| null, "spaces": [], "cinema"?: CinemaBridgeStatus }` |
| `POST /api/v1/media` | `multipart/form-data`（字段 `file`，上限 `20 MB`） | `{ "hash": string, "url": string, "mimeType": string, "size": number }`；超 `20 MB` 返 `413 PAYLOAD_TOO_LARGE` |
| `GET /api/v1/media/:hash` | 无（支持 `If-None-Match`） | 二进制流 + `ETag` + `Cache-Control: public, max-age=31536000, immutable` + `X-Content-Type-Options: nosniff`；已淘汰临时观影帧返 `410 GONE` |
| `GET /api/v1/stickers` | 无 | `{ "items": Array<{ "id": string, "label": string, "description": string, "pack": string, "url": string, "useCount": number, "userUseCount": number, "userLastUsedAt": number \| null }> }`（按固定目录顺序返回，前端据此渲染「常用」栏与各分类固定网格） |
| `POST /api/v1/stickers` | `multipart/form-data`（规划待补） | Ring 1.5 规划接口，后端当前仅实现 `GET` |
| `POST /api/v1/devices/push-token` | 规划待补 | Ring 1.5/2 规划接口，后端当前使用全局通知通道 |
| `GET /api/v1/settings` | 无 | `SanitizedSettings`（含 `worldWebcam: { windyKeyConfigured }`；**严禁返回任何 API Key / OAuth Token 明文**） |
| `PATCH /api/v1/settings` | 局部配置补丁（支持 `llm`/`apiKeys`/`deleteProviderIds`/`credentials`、`recall`、`radar`、`circadian`、`notifications`/`notificationSecrets`、`bash`、`webSearch`/`webSearchSecrets`、`worldWebcamSecrets`、`mcpServers`/`mcpSecrets`、`memoryMcp`、`cinema`、`perception`、`disabledTools`、`serviceDevice`、`userPrompt`、`timezone`、`recallEvalMode`、`recallEvalNoticeResident`、`dynamicStyleAnchor`、`persistSessionBaseline`、`revokeDeviceIds`） | `{ "ok": true, "settings": SanitizedSettings }`（热更新 `webSearch` Tier 1 注册、`world_webcam` Tier 3 注册（重放 `disabledTools`）、`mcpServers`/`perception`/`cinema` 与 `circadian` 定时器，立即吊销指定设备并断其 SSE） |
| `GET /api/v1/llm/models` / `POST /api/v1/llm/catalog/sync` | `?provider=<id>` | `{ "models": Array<{ "id": string; "name": string; "provider": string; "contextWindow"?: number; "maxTokens"?: number; "thinkingLevels"?: string[]; "resolvedCapabilities"?: ResolvedModelCapabilities }> }` / `{ "ok": true, "syncedAt": number }` |
| `POST /api/v1/llm/test` | `{ "provider": string; "model": string; "probe"?: Array<"text"\|"image"\|"audio"\|"video">; "force"?: boolean }` | `{ "ok": boolean; "latencyMs": number; "error"?: string; "capabilities"?: { "text"?: { "status": "supported"\|"unsupported"\|"unknown"; "latencyMs"?: number; "detail"?: string }; "image"?: ProbeCapabilitySummary; "audio"?: ProbeCapabilitySummary; "video"?: ProbeCapabilitySummary } }`（不传 `probe` 时保持纯文本/专用槽位探活向下兼容；传 `probe` 时写入 `<dataDir>/model_probe_cache.json`，瞬时报错与不确定结果不写负缓存；详见 [Spec 11](11-multimodal-capabilities-and-routing.md)） |
| `GET /api/v1/usage/stats` | `?days=N` 可选 | `{ "today": UsageBucket, "total": UsageBucket, "daily": Array<{ "date": string } & UsageBucket>, "byModel": Array<{ "model": string } & UsageBucket>, "range"?: UsageBucket, "rangeDays"?: number }` |
| `POST /api/v1/notifications/test` | `{ "channel": "desktop"\|"webhook"\|"bark"\|"ntfy" }` | `{ "ok": boolean, "error"?: string }` |
| `GET /api/v1/mcp/presets` / `POST /api/v1/mcp/:id/reconnect` | 无 | 返回内置 MCP 预设清单 / 重连结果 `{ "ok": boolean, "status": string }` |
| `GET /api/v1/user-status` / `PATCH /api/v1/user-status` | `{ "moodText"?: string \| null, "undisturbed"?: boolean }` | `{ "moodText": string \| null, "undisturbed": boolean, "updatedAt": number }`（广播 `user_status.updated`） |
| `POST /api/v1/avatars/:who` | `multipart/form-data`（`file`，`:who` 为 `user` 或 `resident`，上限 `5 MB`） | `{ "who": "user" \| "resident", "hash": string, "url": string }`（落盘 `media/`，`pinned = 1`，广播 `avatars.updated`） |
| `POST /api/v1/perception/report` | `{ "sensor": "place" \| "phone" \| "desk", "value": string }` | `{ "ok": true, "recorded": boolean, "event"?: object }`（硬拦截原始 GPS 字段） |
| `GET /api/v1/perception/ledger` | `?limit=50` 可选 | `{ "enabled": boolean, "sources": { "desk": boolean, "place": boolean, "phone": boolean, "weather": boolean }, "snapshot": { "desk"?: object, "place"?: object, "phone"?: object, "weather"?: object }, "counts": object, "recentEvents": Array<object>, "triggerCount": number }` |
| `DELETE /api/v1/perception/ledger/:scope` | 无（`:scope` 为 `desk` \| `place` \| `phone` \| `weather` \| `mobile` \| `all`） | `{ "ok": true, "scope": string, "deletedCount": number }`（彻底擦除对应感知数据与账本，擦除权永久归用户） |
| `GET /api/v1/webcams/window` | 无 | `{ "keyConfigured": boolean, "window": WebcamWindowSnapshot \| null, "favorites": WebcamFavoriteItem[] }` |
| `POST /api/v1/webcams/window/open` | `{ "webcamId"?: string, "country"?: string, "category"?: string, "near"?: { "lat": number, "lng": number, "radiusKm"?: number } }`（可为空对象） | `{ "ok": true, "window": WebcamWindowSnapshot, "favorites": WebcamFavoriteItem[] }`（非对象 JSON 返 `400 INVALID_JSON`，未配 Key 返 `409 WINDY_KEY_NOT_CONFIGURED`，无活跃点位返 `404 NO_WEBCAM_FOUND`；变更广播 `webcam_window.updated`） |
| `GET /api/v1/webcams/:id/image` | `?refresh=1` 可选 | 代理二进制光栅图片（`image/jpeg\|png\|webp\|gif`，`image/jpg` 归一化为 `image/jpeg`）+ `X-Content-Type-Options: nosniff` + `Cache-Control: no-store \| private, max-age=60`（先校 Windy Key 再读 90s 图片缓存；`401/403` 自动清对应元数据缓存） |
| `POST /api/v1/webcams/:id/snapshot` | 无 | `{ "ok": true, "mediaHash": string, "mimeType": string, "window": WebcamWindowSnapshot }`（压缩落盘 `media/`，供发到对话） |
| `POST /api/v1/webcams/favorites` / `DELETE /api/v1/webcams/favorites/:id` | `POST`: `{ "webcamId": string, "title"?: string, "location"?: string, "detailUrl"?: string }` | `{ "ok": true, "favorites": WebcamFavoriteItem[] }`（上限 30 条，`detailUrl` 强制清洗为无凭据 `http/https`） |

### 2.4 观影扩展子路由（对齐 `Spec 03` §4.3 与 `API.md` §3）

- `POST /api/v1/activities/cinema/start`：`{ "title"?: string, "source"?: string, "season"?: number, "episode"?: number, "durationSec"?: number, "topicHint"?: string, "mode"?: "together"\|"solo" }` → `200`: `{ "session": ActivitySessionView, "bridge": CinemaBridgeStatus }`（已有活跃活动返 `409 ACTIVITY_ALREADY_ACTIVE`；`START_ABORTED` 返 `503`；`mode="solo"` 启用 Spec 12 独看记录隔离）
- `POST /api/v1/activities/cinema/frame`：`{ "sessionId"?: string, "positionSec": number, "playbackState": "playing"\|"paused", "frameBase64"?: string, "mediaHash"?: string, "subtitle"?: string, "characters"?: Array<{ "name": string, "aliases"?: string, "outfit"?: string, "relation"?: string }> }` → `200`: `{ "accepted": true, "frameSaved": boolean, "mediaHash"?: string, "sessionStatus": string, "session": ActivitySessionView }`（单帧/四宫格解码超 `512 KB` 返 `413 PAYLOAD_TOO_LARGE`；由 `cowatch` 自控采样）
- `POST /api/v1/activities/cinema/end`：`{ "sessionId"?: string, "reason"?: "user_ended"\|"finished"\|"timeout" }` → `200`: `{ "ok": true, "sessionId": string, "endedAt": number }`
- `GET /api/v1/activities/cinema/windows` / `POST /api/v1/activities/cinema/window` / `POST /api/v1/activities/cinema/mode` / `POST /api/v1/activities/cinema/watch-mode`：`GET /windows` 返回 `{ "windows": CinemaBridgeWindow[], "activeWindowId": number \| null, "selectionMode": "auto" \| "manual" \| null }`（每项窗口可选附 `bundle_id`）；`POST /window` 接收 `{ "windowId": number }`（`0` 切回自动识别并广播最新会话状态）；`POST /mode` 接收 `{ "mode": "auto" \| "drama" \| "variety" }` 更新内容模式（亦兼容接收 `{ "mode": "solo" \| "together" }` 热切换观影模式）；`POST /watch-mode` 接收 `{ "mode": "solo" \| "together" }` 返回 `{ "ok": true, "watchMode": "solo" \| "together", "session": ActivitySessionView }`
- `POST /api/v1/activities/cinema/overlay`：`{ "enabled": boolean, "sessionId"?: string }` → `200`: `{ "ok": true, "active": boolean, "overlayMode": boolean, "session"?: ActivitySessionView }`（同步 macOS 全屏影院悬浮伴看态；关闭悬浮或结束伴看自动复位；配套 macOS 原生 `NSPanel` 悬浮层由 `psyber/cinema_overlay` 通道驱动，支持系统独立全屏桌面之上悬浮、`Option + Space` 全局呼出/收起输入条、空闲角落极淡胶囊、AI 流式回复与贴纸气泡自动浮现及自动淡出、点击展开最近多轮历史抽屉与内置语音转文字输入）

---

## 3. SSE 实时事件流精确载荷与多端同步协议

> **Ring 1 极简版**：仅推送 **8 类核心事件**（`message.created`、`door.updated`、`turn.start`、`turn.thinking`、`turn.expression`、`turn.text`、`turn.done`、`turn.error` + `ping`），**断线重连后由客户端直接拉 `/api/v1/chat/history` 与 `/api/v1/door` 补齐**；下文 500 条内存环形缓冲、`streamSeq` 续传与 `sync.reset` 于 **Ring 1.5** 启用。

连接地址：`GET /api/v1/stream?lastEventId=<streamSeq>&foreground=<true|false>`（支持标准请求头 `Last-Event-ID`，Query 优先）。服务端维护内存环形事件缓冲（默认保留最近 **`500` 条**事件，覆盖短时切后台/弱网断连）。

### 3.1 实时事件 + `ping` 心跳精确 JSON 载荷

每条非心跳 SSE 帧均携带内存流全局单调整数 `id: <streamSeq>`（与 SQLite `events.seq` 独立，服务重启后从 1 重新递增并向携带旧 `lastEventId` 的客户端下发 `sync.reset`）、`event: <name>` 与 `data: <json>`（`ping` 不递增 `streamSeq`）：

| `event` 名称 | `data` JSON 结构 | 备注 |
| :--- | :--- | :--- |
| `message.created` | `{ "message": TimelineItem }` | 任一端发消息、塞纸条、系统提醒或助手落盘时广播给全部在线端 |
| `message.updated` | `{ "action": "edit"\|"version"\|"delete"\|"retract"\|"digest"\|"cinema_snapshot"\|"reorder", "message"?: TimelineItem, "deletedId"?: string, "retractedId"?: string, "groupId"?: string }` | 多端同步版本切换、静默编辑/软删、社交撤回、附件摘要、观影快照回填，以及唤醒/忙碌排队消息开跑时的时间线顺序校正（`reorder`） |
| `door.updated` | `{ "state": string, "note": string \| null, "updatedAt": number }` | 门状态或门牌便签变更时广播 |
| `door_notes.read` / `door_note.opened` | `{ "upToId": string }` / `{ "id": string, "openedAt": number }` | 门缝纸条已读推进与首次拆阅多端同步 |
| `identity.updated` | `{ "residentName": string \| null, "residentPronoun": string \| null, "named": boolean, "userName": string \| null, "userPronoun": string \| null }` | `core/self.md` / `core/user.md` 名字或代词变更时同步广播 |
| `avatars.updated` | `{ "userUrl"?: string, "residentUrl"?: string }` | 双人头像上传后即时刷新 |
| `user_status.updated` | `{ "moodText": string \| null, "undisturbed": boolean, "updatedAt": number }` | 用户侧双人状态签（心绪与勿扰）多端实时同步 |
| `resident_status.updated` | `{ "moodText": string \| null, "updatedAt": number }` | Psyber 左上角个签/心绪多端实时同步 |
| `memory_mcp.updated` | `{ "enabled": boolean, "accessMode": "read_only"\|"read_write" }` | 对外记忆 MCP 出差互斥模式开关或读写模式热切换广播 |
| `turn.start` | `{ "turnId": string, "mode": "chat"\|"wake", "label"?: string }` | **`wake` 模式在前 16 字符确认非 `[SILENT]`（或产生实质工具调用）前暂缓广播** |
| `turn.tidy` | `{ "phase": "started"\|"done"\|"deferred"\|"error", "taskType": string, "mode": string, "reason"?: string, "sessionId"?: string, "message"?: string }` | 静默整理轮进度与错误广播 |
| `turn.thinking` | `{ "turnId": string, "delta": string, "step"?: number }` | `wake` 模式下随 `turn.start` 一并暂缓；`step` 区分单轮多步思考归属 |
| `turn.expression` | `{ "turnId": string, "haptic"?: string, "atmosphere"?: object, "motion"?: string, "sticker"?: { "id": string, "label": string, "url": string }, "image"?: { "hash": string, "url": string } }` | 客户端 Expression Renderer 与流式气泡实时消费 |
| `turn.tool` | `{ "turnId": string, "callId": string, "name": string, "label": string, "kind"?: "general"\|"screen"\|"audio", "status": "running"\|"done"\|"error", "step"?: number, "screenshotUrl"?: string, "previewImageUrl"?: string, "previewAudioUrl"?: string, "previewDurationSec"?: number, "reason"?: string }` | 前端同轮手账按 `step` 聚合工具进度（`kind === 'screen'` 独立渲染 `ScreenCard`；`cinema.get_frame_at` 携带 `previewImageUrl`/`previewAudioUrl` 或处于 `running` 时独立渲染回看胶囊，支持点看大图与内联播放回溯剧声；`music_listen` 落盘后渲染独立回听胶囊） |
| `turn.desk_card` | `{ "turnId": string, "card": { "path": string, "title": string, "action": "created"\|"updated"\|"moved", "excerpt"?: string, "kind"?: "note"\|"checklist", "isMarkdown": boolean, "mimeType"?: string, "size"?: number, "unlockAt"?: string, "capsuleState"?: "none"\|"sealed"\|"ready"\|"unsealed" } }` | Psyber 写入/搬上共享书桌时直出可点开 `DeskCard`（Spec 09） |
| `turn.rollover` | `{ "phase": "wrapping"\|"done"\|"error", "reason": "threshold"\|"overflow"\|"manual"\|"bedtime", "oldSessionId"?: string, "newSessionId"?: string, "contextUsage"?: ContextUsageSnapshot, "message"?: string }` | 同步收尾换段状态；`phase === "wrapping"` 时前端展示「正在收拢这段记忆…」轻提示 |
| `turn.silence` | `{ "turnId": string, "ownTime": boolean }` | 独处/唤醒轮Psyber主动选择沉默时的极轻呼吸痕（与 `turn.error` 视觉语域严格隔离，Ring 1.5） |
| `turn.model_switched` | `{ "turnId": string, "model": string, "reason"?: string }` | 相对上一条助手回复发生模型切换时广播，仅于切换点渲染 `ModelSwitchDivider`（Ring 1.5） |
| `share.opened` | `{ "shareId": string, "openedAt": number }` | 折叠分享卡首次拆阅多端同步（Ring 1.5） |
| `desk.updated` | `{ "action"?: string, "path"?: string }` | 共享书桌文件/便利贴/时间胶囊/已看状态变更时多端同步（Spec 09） |
| `drawer.updated` | `{ "scope"?: "mine"\|"resident"\|"collections", "id"?: string }` | 我的抽屉随手记、私藏匣或 TA 的抽屉目录变更时多端同步（Spec 09） |
| `drawer.request.updated` | `{ "request": DrawerAccessRequestRecord }` | 双向抽屉查阅请求创建、审批或撤回时多端同步（Spec 09） |
| `webcam_window.updated` | `{ "window": WebcamWindowSnapshot }` | 共享「双人窗台」由用户或 Psyber（`world_webcam` `view`）换窗时实时同步 |
| `turn.approval_required` | `{ "approvalId": string, "turnId": string, "toolName": string, "summary": string, "arguments": object, "expiresAt": number }` | 同步高风险工具挂起审批卡（Ring 2） |
| `turn.approval_resolved` | `{ "approvalId": string, "turnId": string, "decision": "allow"\|"deny", "scope"?: "once"\|"session", "reason"?: string, "resolvedByDevice"?: string }` | 多端同步自动销除待审批弹窗（Ring 2） |
| `turn.ask_user_required` | `{ "askId": string, "turnId": string, "kind": "single_choice"\|"multi_choice"\|"text"\|"confirm"\|"sensitive_fill", "title"?: string, "question": string, "options"?: AskUserOption[], "allowCustomText"?: boolean, "placeholder"?: string, "confirmLabel"?: string, "sensitive": boolean, "browserFill"?: { "serverId"?: string, "ref": string, "tabId"?: number, "pressEnter"?: boolean, "fieldLabel"?: string }, "expiresAt": number }` | 回合内同步互动卡挂起（含安全盲填直通本机浏览器；冷启动/`sync.reset` 由 `GET /api/v1/chat/history` 的 `pendingAskUser` 恢复） |
| `turn.ask_user_resolved` | `{ "askId": string, "turnId": string, "action": "submit"\|"cancel"\|"timeout" }` | 多端同步销除互动卡（提交、取消、超时或轮次中止均广播；**严禁回显 `text` 或 `selectedOptions`**） |
| `request.created` / `request.decided` | `{ "request": AsyncRequestView }` | 异步健康/目录申请卡创建与用户响应同步（Ring 2，待后续） |
| `turn.text` | `{ "turnId": string, "delta": string }` | 流式回复增量 |
| `turn.error` | `{ "turnId": string \| null, "code": "AUTH_EXPIRED"\|"RATE_LIMITED"\|"PROVIDER_ERROR"\|"CONTEXT_OVERFLOW", "message": string, "retryable": boolean }` | 结构化错误提示 |
| `turn.done` | `{ "turnId": string, "mode": string, "messageId"?: string, "recallCount"?: number, "aborted"?: boolean, "silent"?: boolean, "rolledOver"?: boolean, "contextUsage"?: ContextUsageSnapshot }` | 本轮结束 |
| `activity.updated` | `{ "session": ActivitySessionView \| null }` | 伴看/伴读等沉浸活动开始、进度/帧/视口刷新、`stale` 提醒或结束 |
| `cinema.proposals.updated` | `{ "proposals": CinemaCharacterProposal[] }` | 伴看剧集角色变更提案新增或审批后广播（Ring 1.5） |
| `music.updated` | `{ "state": MusicPlaybackState }` | 唱片角播放状态、曲目或队列变更时多端同步（Spec 08） |
| `hub.updated` | `{ "itemId"?: string }` | 「架子」作品、双方进度、批注、剧情或未看状态变更时多端同步（Spec 07） |
| `sync.reset` | `{ "reason": "buffer_overflow"\|"server_restarted", "latestStreamSeq": number }` | 客户端收到后记录 `latestStreamSeq` 作为新游标，并全量重拉 `/chat/history`、`/door`、`/activities` |
| `ping` | `{ "ts": number }` | 每 `25s` 发送一次保活心跳（不递增 `streamSeq`） |

### 3.2 多端幂等与前后台状态同步

1. **发送幂等**：客户端发消息前在本地生成 ULID 作为 `clientMessageId`；弱网重试时携带相同 `clientMessageId`，服务端凭 `events.client_message_id UNIQUE` 约束直接返回已落盘记录，绝不重复入库或触发双倍回复。
2. **前后台声明**：Flutter 切前后台时通过轻量重连或 `foreground=true/false` 参数更新连接标记，供 `Spec 03` §3.1 `NotificationHub` 做前台活跃抑制。

---

## 4. 消息 `Edit` / `Reroll` / `Version` / `Delete` / `Retract` 状态机与游标联动（Ring 1 仅落发消息 + 软删 + 中止；完整五态与撤回于 Ring 1.5 启用）

所有消息修改严格遵守 SQLite `events` 只追加原则（`group_id`、`version`、`status ∈ {'active', 'candidate', 'discarded', 'deleted', 'retracted'}`），**严禁覆盖旧行正文**，并严格维持 **`Spec 02` §7.5 前提：每次 `edit` 与 `reroll` 必须生成全新 `turn_id`**（使 2 小时召回去重 `EXISTS (SELECT 1 FROM events e WHERE e.turn_id = r.turn_id AND e.role = 'assistant' AND e.status = 'active')` 自动失效弃用轮）。

| 操作 | 合法前置条件 | 数据库状态流转 | 与记忆整理游标（`daily_wrapup`）联动 |
| :--- | :--- | :--- | :--- |
| **`Edit`**（编辑用户消息） | 目标行须归属当前活跃会话且为**最后一条 `role = 'user' AND kind IN ('chat', 'door_note') AND status = 'active'`**（旧会话或非末条返 `409 NOT_LATEST_USER_MESSAGE`）；若当前 `door.state ∈ {'closed', 'cooling_off'}`，**仅允许编辑 `kind === 'door_note'`**（编辑 `kind === 'chat'` 返回 `409 DOOR_CLOSED` 防止绕过关门唤醒）；若正在流式生成，服务端先自动 `abort` 旧轮 | ① 原用户行及其后同会话全部事件（含工具行/唤醒行/回复）置 `status = 'discarded'`；② 复用/新建 `group_id`，写入 `version = maxVersion + 1, status = 'active'` 的新用户行（带新 `turn_id`）；③ 若为 `chat`（此时门必为 `open`/`quiet`），立即用新 `turn_id` 重新触发回复；若为 `door_note` 仅广播 `message.updated` 不唤醒 | 若原用户行 `id > daily_wrapup` 游标（尚未被整理），旧行已标 `discarded`，整理轮只看新 `active` 行；已换段旧会话直接锁定不允许编辑 |
| **`Reroll`**（重摇助手回复） | 目标行须归属当前活跃会话且为 `role = 'assistant' AND kind = 'chat' AND status = 'active'`（旧会话或 `wake` 回复返 `409 INVALID_REROLL_TARGET`），`door.state ∈ {'open', 'quiet'}`（否则返 `409 DOOR_CLOSED`），且当前无进行中的流式生成（否则返 `409 TURN_IN_PROGRESS`） | ① 原助手行及其同轮 `tool_step`/`tool_result` 置 `status = 'candidate'`（保留在版本组中供切回）；② 级联弃用同会话 `seq > target.seq` 且非同 `group_id` 的全部后续轮次（保留同组兄弟候选版本）；③ 分配**全新 `turn_id`** 重新生成 `version = maxVersion + 1, status = 'active'` 的新助手行 | 新版本落盘为 `active`、旧版本为 `candidate`；若尚未进 `daily_wrapup` 游标，整理轮仅消费当前 `active` 版本 |
| **`Version`**（切换历史版本） | 目标行须归属当前活跃会话（旧会话返 `409 SESSION_LOCKED`），且同 `group_id` 下存在指定 `version` 且 **`status === 'candidate'`**（仅限 `Reroll` 产生的助手版本组；`Edit` 弃用的 `discarded` 行与 `deleted` 行一律返 `409 INVALID_VERSION_TARGET`，防止时间线用户/助手错位） | 单事务内将该组原 `active` 行（含同轮工具行）置 `candidate`，将目标 `version`（含同轮工具行）置 `active`，广播 `message.updated` | 仅切换当前未收尾会话的上下文与可见版本，不改写已提交的记忆卡片 |
| **`Delete`**（静默软删 · 修对话） | 目标行须归属当前活跃会话（已换段旧会话返 `409 SESSION_LOCKED`）、`status IN ('active', 'retracted')` 且 `door.state != 'departed'` | 单事务内级联将目标行、同轮工具行及同会话 `seq >= target.seq` 的后续消息一并置 `status = 'deleted'`（**绝不告知Psyber**，前端在非末尾消息时明确提示级联清除后续消息），逐条广播 `message.updated` | 当前未收尾会话软删后整理轮直接忽略；已换段入记忆的旧会话锁死不可删 |
| **`Retract`**（双向社交撤回 · Ring 1.5） | 用户只能撤回自己的活跃消息，且当前无流式生成；Psyber通过 Tier 3 `retract_message(quote)` 精确引原文撤回自己的消息 | 将目标行置 `status = 'retracted'`（记 `metadata.retractedBy = 'user' \| 'resident'`），广播 `message.updated`；界面统一渲染居中一行「你撤回了一条消息」/「<residentName/Psyber>撤回了一条消息」（隐藏正文与思考） | **天然不对称**：用户撤回后，对Psyber上下文与未整理转录均替换为`（<userLabel>撤回了一条消息）`不露原文；Psyber撤回后，Psyber自身上下文与记忆整理仍保留原话并注「已撤回」 |

---

## 5. Flutter 全端客户端架构与核心状态机（`app/lib/`）

### 5.1 目录职责与状态管理约束

- **目录划分**（严格对齐 `ARCHITECTURE.md` §2）：
  - `core/network/`：多地址竞速选路器（`EndpointSelector`）、REST 客户端（`ApiClient`）、SSE 断线续传管理器（`SseClient`）、Token 安全存储（`flutter_secure_storage`）；
  - `expression/`：`ExpressionRenderer`（消费 `turn.expression` 映射平台原生触觉、界面光温色罩、微动效与贴纸气泡）；
  - `features/chat/`：主时间线、流式 `thinking` 折叠卡、审批确认卡、编辑/重摇版本切换器、门状态顶栏与门缝纸条输入框、可开关召回评测浮条；
  - `features/activities/`：活动渲染槽与 Ring 1.5 观影伴看卡（`CinemaCard`）；
  - `features/genesis/`：扫码/配对码引导、OAuth 浏览器拉起与回调提交、初生配置；
  - `features/settings/`：主题、评测模式开关、多地址配置、已配对设备管理/吊销、贴纸包上传、上锁抽屉入口（含二次确认弹窗）。
- **状态管理**：采用轻量不可变状态 + 依赖注入（如 Riverpod），按连接态、时间线、门状态、活跃活动与表达式 5 个独立状态域隔离，避免流式 `turn.text` 高频刷新触发整页重绘。

### 5.2 多地址竞速选路状态机（Ring 1.5；Ring 1 先落单配置地址 + 切后台静默重连）

支持用户为同一台后端配置多个候选地址（典型顺序：`本机 loopback` → `局域网 LAN` → `公网/Tailscale`）：

```text
[Disconnected]
   │ 并发向全部候选地址发 GET /api/v1/health（单请求超时 1500ms）
   ▼
[Probing] ──► 取首个返回 200 且 instanceId 匹配的最快地址（优先同级局域网）
   │                                       │ 全部失败
   ▼                                       ▼
[Connected(activeBaseUrl)]          [OfflineBackoff]（指数退避 2s→5s→15s→30s，
   │ 连续 2 次请求失败或 SSE 断开           App 切回前台时立即重置退避重探）
   └───────────────────────────────────────┘
```

- **实例防串连校验**：首次配对时从 `POST /api/v1/auth/pair` 响应直接记住后端 `instanceId`，后续多地址探活必须校验 `/health` 返回的 `instanceId` 一致，防止换 Wi-Fi 后误连到局域网内其他同端口服务。
- **静默重连红线（对齐 `API.md` §4）**：App 切后台主动中止 SSE 与进行中拉取，切回前台合并为单次重连（带 `lastEventId=<streamSeq>`）；**所有预期内的连接取消（`CanceledException`）绝不弹出红色错误条**，仅在持续离线超过 5 秒时在顶栏显示温和的「正在重新连接…」微提示。

### 5.3 具身表达渲染器（`ExpressionRenderer`）与界面克制规范

| `ExpressionPayload` 字段 | 移动端（iOS / Android）渲染 | 桌面端 / Web 渲染 |
| :--- | :--- | :--- |
| `haptic` | `light` → `HapticFeedback.lightImpact()`；`medium` → `mediumImpact()`；`double` → 两次间隔 `90ms` 轻震；`heartbeat` → `0ms/140ms` 双拍轻重震 | 映射为当前气泡或输入框边框一次极轻微的 `180ms` 弹性微抖动 |
| `atmosphere` | 聊天背景纸感画布叠一层极低不透明度（`subtle: 0.06` / `noticeable: 0.14`）的色温渐变层，按 `durationSec` 缓入缓出 | 同移动端，缓入 `600ms`、到期缓出 `1200ms` |
| `motion` | 对应当轮助手气泡执行单次克制微动效（`shake`/`breathe`/`hesitate`/`nod`，时长 `≤ 600ms`） | 同移动端；系统开启「减少动态效果」时自动降级为静态淡入 |
| `sticker` | 独立贴纸气泡渲染 `/api/v1/media/<hash>`（带本地磁盘缓存） | 同移动端 |

### 5.4 核心交互组件与终态体验契约

1. **门状态、门缝纸条与双人状态签**：
   - `door.state === "open"` / `"quiet"`：正常聊天输入框（`quiet` 顶栏显示柔和便签提示）；左侧栏顶部呈现「双人状态签」（Psyber 门牌心绪 + 用户快捷心绪短句与一键「勿扰」开关）；
   - `door.state ∈ {"closed", "cooling_off"}`：输入框切换为「门缝塞纸条」暖黄便签纸样式，发送按钮改为「塞纸条」，明确不展示“对方正在输入”；仅 `closed` 态旁留极克制的「有急事（一次性直达）」二次确认开关（发完 1 条自动复位）；
   - `door.state === "departed"`：隐藏输入框，底部展示只读纪念条与查看亲笔告别信入口。
2. **视觉语域隔离与不对称阅读体（Ring 1.5）**：
   - **不对称排版与图文分离**：Psyber侧无外框气泡 + 衬线阅读体，用户侧纯文字使用微暖气泡，贴纸/图片独立无气泡渲染（图文同发时媒体与文字气泡分离）；仅在相对上一条助手回复切换模型时插入一行极淡的 `ModelSwitchDivider`；
   - **沉默 vs 故障隔离**：Psyber主动沉默渲染极轻斜体 `SilenceLine`；系统故障中断渲染警示 `FailureLine`（人话病因 + 默认可展开排查建议/原始报错 + 原地无痕「重试」按钮，绝不重复插入用户消息）；
   - **同轮工具手账聚合卡**：将同一轮的思考与多步工具调用按步（`step`）分段聚合为单张可展开手账折卡（按“陪聊 / 独处”映射去技术味温情短语，避免多步思考糊成一团）；唯独 `look_at_screen` 隐私动作永不折叠，独立渲染带理由与可点击大图的 `ScreenCard`；
   - **顶栏克制化与多端自适应**：宽屏桌面端移除顶部通栏（状态统一收敛至左侧边栏双人状态卡），窄屏移动端采用 Roxy 风格顶部透明渐隐浮层（中间仅留头像 + 状态色点 + 状态提示）；流式回复停止能力统一收敛至输入台发送/停止按钮，移除消息底栏重复「正在回复」与「停止生成」按钮。
   - **折叠分享卡（`ShareCard`）**：默认只展标题与「点开看」，首次点开上报 `/shares/:id/open` 拆阅回执。
3. **输入台手感与多模态体验（Ring 1.5）**：
   - 本地草稿自动持久化；桌面端支持 `⌘V` 剪贴板粘图、文件拖拽、`Enter` 发送 / `Shift+Enter` 换行 / `⌘+Enter` 必发；移动端虚拟键盘 `Enter` 永远换行、按钮发送；
   - 贴纸选择后暂存输入台预览胶囊，支持继续配文/配图一并发送；随手发送短视频时支持原生压缩上传原片（或温和回落前端抽帧），时间线渲染原生 AVKit 播放（或 4 帧轮播回退）的 `VideoTile`；
   - **`/ command` 命令体系**（自原 Spec 10 迁入）：输入框首位键入 `/` 或中文全角 `／` 自动在上方弹出命令浮层，支持方向键 / Tab / 回车选中及中英文模糊过滤；输入框左侧 / `+` 菜单提供快捷入口照顾移动端单手点选；关门或休息时移除常驻操作条，placeholder 提示 `门关着，发出去会变成门缝纸条 · 输入 / 可用紧急通道`：
     - `/wrap`（中文别名 `/换段` `/存记忆`，**立即执行**）：调用 `wrapUpMemorySession()`，命令项右侧实时显示本段上下文水位（如 `42%`），完全替代 `_ContextSessionFooter`；
     - `/note`（中文别名 `/纸条` `/留纸条`，**消息修饰胶囊**）：在输入框生成可取消的 `[纸条 ×]` 胶囊，发送后自动复位，支持文字/图片/语音，不打扰对方即时回复（`POST /api/v1/chat/messages` 携带 `doorNote: true`，门开着时也可主动留纸条）；
     - `/urgent`（中文别名 `/紧急` `/有急事`，**消息修饰胶囊**）：生成琥珀色 `[紧急 ×]` 胶囊（关门态保留轻量二次确认），发送后自动复位，兼容文字/图片/语音条。
4. **可开关召回评测浮条（默认关闭 · NG-4）**：
   - 仅当用户在设置页开启「召回评测模式」（`recallEvalMode` 持久化于服务端 `PATCH /api/v1/settings`）后，在 `recallCount > 0` 的助手气泡下方渲染单行折叠胶囊；点击才懒加载 `GET /api/v1/turns/:turnId/recall`，展示门控与候选摘要、轨道标签、可读标题、召回摘要与脱敏全文/上下文弹窗，支持单点标 `准 / 噪声` 及补充 `漏召` 备注（设置页可选开启“评测检视对Psyber透明告知”）。
5. **审批卡、异步申请卡与活动伴看槽（Ring 1.5 / Ring 2）**：
   - 观影伴看（`cinema`）：门楣下方窄横幅 + 时间线可折叠 `CoWatchCard`（支持 2×2 四宫格分镜预览与「角色定妆小抄」防脸盲标签）+ 可选侧边分屏网页栏（桌面左右拖宽、手机上下堆叠）；
   - RP 舞台（`rp` · Ring 2）：开戏时同窗平滑覆盖主聊天区（顶栏一键「回到聊天」，普通流内折为一行），支持 `(( ))` 双括号戏外吐槽；音乐模块已演进为一体化「唱片机」空间 + macOS/iOS 系统原生播控（原应用内迷你悬浮唱片胶囊已移除，详见 [`13-turntable-player-redesign.md`](13-turntable-player-redesign.md)）；
   - 高风险同步审批卡（120s 倒计时，多端同步销除）与异步健康/目录申请卡（「同意 / 今天都允许 / 不了」）。
6. **设置中心、个性化与性能红线**：
   - 外观支持 **2 套暖纸日夜双态色板**（暖纸白 `warmPaper`、曜夜暖黑 `obsidianNight` + 跟随系统，均配极克制无字纯纸微颗粒 `PaperGrainOverlay`，详见 `DESIGN.md`）与**双人头像本地上传**；桌面端远期提供可选极窄轻量浮窗模式（Float）；
   - 设置页独立提供「消耗统计」分区（今日/累计/按日/按模型费用与 Prompt Cache 命中率，严禁常驻主聊天面）与 Ring 2「透明感知账本」（逐项展示 + 分项一键擦除）；
   - 聊天时间线列表使用 `ListView.builder` 虚拟化与分页预取，单页 50 条响应严格 `< 200 KB`。

---

## 6. Spec 04 出口验收清单（按 Ring 1 / Ring 1.5+ 分期对照）

### Ring 1 必过验收
- [ ] Ring 1 核心 15 个 REST + 1 个 SSE（共 16 端点）的请求/响应 JSON Schema、错误码与鉴权脱敏全绿；`POST /genesis` 支持一步传入 BYOK `apiKey` 直落 `credentials.json`，`GET /settings` 零密钥泄露；
- [ ] 配对码 5 分钟过期、一次性销毁、防爆破限流、`instanceId` 随配对返回、`SHA-256(token)` 落盘；
- [ ] SSE 8 类核心事件 + `ping` 心跳、`wake` `[SILENT]` 暂缓推 `turn.start`/`turn.thinking`、`clientMessageId` 多端幂等、软删与中止生成全绿；
- [ ] Flutter 单地址配置、切后台静默重连不弹红条（断线后直接拉 `/chat/history` 与 `/door` 补齐）、`ExpressionRenderer`、门缝纸条输入框与懒加载评测浮条全绿。

### Ring 1.5 / Ring 2 扩展验收
- [ ] （Ring 1.5）全量 29+3 端点、远端 OAuth、`revokeDeviceIds` 即时吊销断流、`streamSeq` 500 条环形缓冲与 `sync.reset`、`Edit`/`Reroll`/`Version` 四态版本组（`409 TURN_IN_PROGRESS`）与 Flutter 多地址竞速选路全绿；
- [ ] （Ring 2）`turn.approval_required`/`resolved` 审批卡多端同步销除、`departed` 全写接口返 `410 GONE` 全绿。
