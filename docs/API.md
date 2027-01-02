# Psyber 前后端 API 契约（API）

> **版本**：v1.5（2027-01-02，Spec 15 运行日志与诊断接口及 `/usage/stats?scope=all` 已落地）
> **原则**：极简、版本化、面向 Flutter 多端（支持本机/局域网/公网选路、断线重连与离线安全降级），严禁泄露底层内部字段。

---

## 1. 通用约定

- **协议**：REST JSON (`/api/v1/*`) + 单一长连接 SSE (`/api/v1/stream`)
- **鉴权**：除 `/api/v1/health` 与 `/api/v1/auth/pair` 外，全部请求携带 `Authorization: Bearer <token>`（SSE `/api/v1/stream`、媒体 `/api/v1/media/:hash`、窗台实景图 `/api/v1/webcams/:id/image`、书桌原文件 `/api/v1/desk/raw` 与本地音频 `/api/v1/music/local/*` 额外支持 Query `?token=`，以兼容图片/音视频/EventSource 组件）。
- **错误格式**：统一返回 `{ "error": { "code": "STRING_CODE", "message": "可读中文提示" } }`。
- **时间格式**：时间戳统一 Unix 毫秒整数（`epochMs`），客户端按本地时区渲染。

---

## 2. 端点总览（**Ring 1 极简 MVP 仅落标 `Ring 1` 的 15 个 REST + 1 个 SSE = 16 个核心端点**；后续随 Ring 1.5 与 Spec 06–11 持续扩展至全量 REST + 1 SSE）

### 2.1 健康检查、设备配对、OAuth 授权、门状态与初生引导（Onboarding / Genesis）

| 方法与路径 | 分期 | 说明 |
| :--- | :--- | :--- |
| `GET /api/v1/health` | **Ring 1** | 非阻塞探活与服务端版本（要求 `< 20ms`；含可选 `memoryMcpEnabled` 出差状态标识） |
| `POST /api/v1/auth/pair` | **Ring 1** | 新设备使用桌面端/CLI 生成的一次性配对码兑换长期 Bearer Token（按真实客户端 IP 限流 + Origin 防跨站） |
| `POST /api/v1/auth/local-pair` | **Ring 1.5** | 仅限本机桌面端免码配对（严格校验回环 IP、无浏览器 Origin 头及 `0600` `local_pair.json` 启动密钥） |
| `POST /api/v1/auth/pair-code` | **Ring 1.5** | 已配对设备签发 5 分钟一次性配对码与扫码二维码 JSON 载荷 `{ v: 1, urls, code }` |
| `GET /api/v1/llm/oauth/providers` | Ring 1.5 | 列出官方白名单 OAuth 服务商（严格限定 `openai` Sign in with ChatGPT 与 `openrouter` PKCE） |
| `POST /api/v1/llm/oauth/start` | Ring 1.5 | 发起官方白名单 OAuth 授权会话（返回 `sessionId`、`authUrl`、`status`；拒绝灰区/非白名单 Provider） |
| `GET /api/v1/llm/oauth/sessions/:sessionId` / `POST .../submit` / `DELETE ...` | Ring 1.5 | 轮询授权进度、远程服务端手动粘贴回调 URL、或取消会话释放本地回调端口 |
| `POST /api/v1/llm/oauth/disconnect` | Ring 1.5 | 断开指定 Provider 的 OAuth 授权并从 `0600` `credentials.json` 清除凭证 |
| `GET /api/v1/door` | **Ring 1** | 获取当前门状态（Ring 1 为 `open`/`quiet`/`closed`，Ring 2 扩展后两态）、门牌便签与未读门缝纸条数 |
| `GET /api/v1/genesis` | **Ring 1** | 查询Psyber初始化状态（凭证、基础称呼、作息窗） |
| `POST /api/v1/genesis` | **Ring 1** | 提交初始化配置（支持空白中性开局，前几轮对话自然定名） |

### 2.2 聊天、门缝留言、消息生命周期与工具审批

| 方法与路径 | 分期 | 说明 |
| :--- | :--- | :--- |
| `GET /api/v1/chat/history?before=<id>&limit=50` | **Ring 1** | 分页拉取时间线（含对话、门缝留言、粗粒度唤醒触发 `wake_trigger` 与独处沉默/活动痕 `wake`、具身表达元数据、可折叠 `✦ 整理记忆` 静默任务卡，并附带当前 `activeSessionId`、`activeTurnId`、可选在途实时快照 `activeTurn`、可选待回复互动卡 `pendingAskUser` 与 `latestStreamSeq`；中间 `tool_step`/`tool_result` 不透出前端，媒体仅返回 URL，**严禁内联 base64**；断线重连或中途打开客户端可直接无损衔接） |
| `POST /api/v1/chat/messages` | **Ring 1** | 发送用户消息（携带 `clientMessageId` 幂等键防重发，可附 `attachments`、`stickerId`、`videoClip`、`voiceClip: { mediaHash, durationSec, mimeType?, source?: "mic" \| "system_audio" }`、Ring 1.5 可选 `urgent: true` 仅于 `closed` 态一次性紧急直达或穿透 Psyber 勿扰 `except: { urgent: true }`，以及可选 `doorNote: true` 允许在 `open`/`quiet` 态也主动以「门缝纸条」投递且不触发回复）；门为 `closed` 且非紧急时自动作为「门缝纸条」落盘不唤醒回复；命中 Psyber 自主勿扰（`schedule.dnd`）且未放行时仍按普通 `chat` 消息落盘并返回 `deferredByDnd: true`、`turnId: null`，待出勿扰时段后自动唤醒合并回复（不扣唤醒额度）；上下文达阈值时先同步整理旧会话再切新会话 |
| `DELETE /api/v1/chat/messages/:id` | **Ring 1** | 静默软删当前活跃会话内的消息并**级联软删同会话后续消息与关联工具行**（返回 `deletedIds`；已换段的旧会话返回 `409 SESSION_LOCKED`；绝不告知Psyber，不污染后续记忆整理） |
| `POST /api/v1/turns/:turnId/abort` | **Ring 1** | 主动中止正在生成的对话轮或工具循环（保留已落盘的部分内容） |
| `POST /api/v1/turns/:turnId/retry` | Ring 1.5 | 失败轮次原地无痕重试（不重复插入用户消息，避免聊天流出现重复气泡） |
| `POST /api/v1/chat/messages/:id/edit` | Ring 1.5 | 静默编辑当前会话最后一条用户消息、级联弃用后续消息并重新生成（旧会话返 `409`；`closed`/`cooling_off` 时仅允许编辑 `door_note` 不唤醒） |
| `POST /api/v1/chat/messages/:id/reroll` | Ring 1.5 | 静默重摇当前会话的普通对话助手回复（仅 `kind='chat'`，旧会话返 `409`；保留同 `group_id` 候选版本组，级联弃用同会话其后轮次并返回可选 `discardedAfterIds`，绝不告知Psyber） |
| `POST /api/v1/chat/messages/:id/version` | Ring 1.5 | 切换当前会话同一 `group_id` 的历史版本（旧会话返 `409 SESSION_LOCKED`） |
| `POST /api/v1/chat/messages/:id/retract` | Ring 1.5 | 双向社交撤回（用户撤回自己的消息，置 `status='retracted'`，Psyber仅见占位不知原文；与静默 `DELETE` 严格区分） |
| `POST /api/v1/chat/wrap-up` | Ring 1.5 | 用户手动触发「存记忆换段」：先同步完成旧会话 `daily_wrapup` 整理再切新 `session_id`（前端显示「正在收拢这段记忆…」） |
| `POST /api/v1/chat/messages/:id/digest` | Ring 1.5 | 手动重算或重试失败的图片/短视频/系统音频附件摘要或伴看剧情摘要（支持可选 `?kind=attachment\|cinema`，省略时有媒体优先算附件、否则有伴看快照则算剧情摘要；返 `202` `{ ok, messageId, kind, status: "pending" }`；未配置 `digest` 槽位返 `409 DIGEST_NOT_CONFIGURED`） |
| `POST /api/v1/door-notes/:id/open` | **Ring 1** | 标记对方或Psyber门缝纸条已拆阅，写入 `openedAt` 并广播 `door_note.opened` |
| `POST /api/v1/shares/:id/open` | Ring 1.5 | 用户首次点开Psyber递出的折叠分享卡（`ShareCard`）时上报拆阅回执，写入 `share.opened` 并告知Psyber |
| `POST /api/v1/turns/:turnId/approval` | Ring 2 | 响应同步高风险工具审批（`bash` / `browser` / 外部 MCP 120s 实时确认卡） |
| `POST /api/v1/turns/:turnId/ask-user` | Ring 2 | 响应**回合内同步互动卡** `ask_user`（`single_choice` / `multi_choice` / `text` / `confirm` / `sensitive_fill`，300s 超时；`sensitive_fill` 仅直通本机 `stdio` 浏览器 MCP 如 `huashu-chrome` 且遵守 `includeTools`/`excludeTools`/`disabledTools`，敏感原文绝不进 LLM、SQLite 或 SSE；与异步权限申请卡 `/api/v1/requests*` 区分） |
| `GET /api/v1/requests` | Ring 2 | 获取待处理与近期的**异步**申请卡列表（高敏健康数据、未授权本机目录访问等，待后续） |
| `POST /api/v1/requests/:id/decide` | Ring 2 | 响应**异步**申请卡（`approve` 仅本次 / `allow_today` 今天都允许 / `decline` 不了，待后续） |

### 2.3 实时事件流（SSE）

- `GET /api/v1/stream`（**Ring 1** 仅需单连接实时推流，断线重连后由客户端直接拉 `/api/v1/chat/history` 与 `/api/v1/door` 补齐；`streamSeq` 500 条内存环形缓冲与 `sync.reset` 延后至 **Ring 1.5**）：
- **Ring 1 核心事件（8 类 + `ping`）**：
  - `message.created` — 新消息 / 门缝纸条 / 助手落盘同步
  - `door.updated` — 门状态与门牌便签变更
  - `turn.start` — 新一轮开始（`mode: "chat" | "wake"`；`wake` 模式在前 16 字符确认非 `[SILENT]` 前暂缓广播）
  - `turn.thinking` — 流式思考增量（`wake` 模式下随 `turn.start` 一并暂缓）
  - `turn.expression` — 具身身体语言与内联媒体事件（`haptic` / `atmosphere` / `motion` 来自 `express` 工具，`sticker` 来自正文流式 `[sticker:id]` 标签，`image` 来自正文流式 `[image:media:<hash>]` 标签）
  - `turn.text` — 流式正文增量（`delta`）
  - `turn.done` — 本轮结束（含 `turnId`、`mode`、`messageId`、`recallCount`、`aborted`、`silent`、`rolledOver`、`contextUsage`）
  - `turn.error` — 结构化异常（`AUTH_EXPIRED` / `RATE_LIMITED` / `PROVIDER_ERROR` / `CONTEXT_OVERFLOW`）
  - `ping` — 每 25 秒保活心跳
- **Ring 1.5 / Ring 2 扩展事件**：`message.updated`（版本切换/编辑/软删/社交撤回/`digest`/`cinema_snapshot`/`cinema_digest`/`reorder`）、`identity.updated`（定名/代词/称呼变更）、`avatars.updated`（双人头像更新）、`resident_status.updated`（Psyber 左上角个签/心绪变更）、`door_notes.read` / `door_note.opened`（门缝纸条已读推进与拆封回执；用户首次拆阅 Psyber 留下的门缝纸条同时写入 `door_note.opened` 系统事实供 `<events_notice>` 与 Pulse 告知 Psyber，绝不误入聊天历史流）、`turn.tool`（同轮手账聚合工具进度，其中 `kind: "audio"` 支持 `previewAudioUrl`/`previewDurationSec` 独立渲染听觉卡片）、`turn.desk_card`（Psyber 写入/搬上书桌直出可点开书桌卡，Spec 09）、`turn.music_handover`（递歌或「一起听」插播通知卡，含可选 `delivery: "hand_over" | "queue_next" | "direct"` 与 `startedNow`）、`turn.drawer_request`（Psyber 发起抽屉查阅请求或婉拒结果通知卡，历史接口 `GET /api/v1/chat/history` 自动按 `drawer_access_requests` 回填实时状态）、`turn.schedule_card`（Psyber 新增临时闹钟或更新自主作息摘要卡）、`turn.cinema_proposal`（伴看新角色/更新剧照/改名待确认提案内嵌卡）、`turn.watch_invite`（Psyber 通过 `hub.invite_watch` 发起的「一起看电影/追剧」观影邀请卡，随消息元数据 `watchInvites` 持久化；若唤醒轮发出邀请卡后输出 `[SILENT]`，服务端转为纯卡片可见消息且不丢卡）、`turn.tidy`（静默整理轮 `started`/`done`/`deferred`/`error` 进度）、`turn.rollover`（同步换段收尾中/完成/失败状态提示）、`turn.silence`（独处/唤醒主动沉默极轻痕迹）、`turn.model_switched`（主备模型切换点提示）、`turn.approval_required` / `turn.approval_resolved`、`turn.ask_user_required` / `turn.ask_user_resolved`（回合内同步互动卡与安全盲填多端销除，载荷绝不回显用户 `text` 或 `selectedOptions`）、`share.opened`、`desk.updated` / `drawer.updated` / `drawer.request.updated`（共享书桌与双向抽屉实时同步，Spec 09）、`webcam_window.updated`（共享「双人窗台」换窗实时同步，载荷 `{ window }`）、`user_status.updated`、`memory_mcp.updated`（出差互斥模式开关或读写模式变更）、`request.created` / `request.decided`（Ring 2 规划预留）、`activity.updated`、`cinema.proposals.updated`、`music.updated`（唱片角播放状态与队列变更）、`music.resident_updated`（Psyber 本地「此刻在听」或本地音乐/播客库变更）、`music.handover`（Psyber 持久递歌新增或处理状态同步，载荷 `{ handover, pendingCount, action? }`），`hub.updated`（架子作品/进度/批注/剧情变更，载荷 `{ itemId, noteEvent? }`；Psyber 新留或回复批注且未处于勿扰/睡眠窗时附带 `noteEvent` 供客户端后台弹本地通知，防剧透折叠时不透传 `bodyExcerpt`；用户侧新留或回复批注仅写入内部系统事实 `hub.note.added` 进 `<events_notice>` 与 Pulse，绝不进入聊天历史流）、`sync.reset`。

### 2.4 召回评测与反馈（评测模式专用）

| 方法与路径 | 分期 | 说明 |
| :--- | :--- | :--- |
| `GET /api/v1/turns/:turnId/recall` | **Ring 1** | 获取某轮回复实际命中的常规记忆召回清单与路由日志（`{ turnId, items, log }`，含未浮出/跳过原因与门控分），供客户端评测浮条按需展开 |
| `POST /api/v1/recall/feedback` | **Ring 1** | 提交单条标注：`{ turnId, cardPath?, verdict: "useful" \| "noisy" \| "missed", note? }`；标 `noisy`/`missed` 时自动冻结不可变错题快照至 `recall_mistakes` |
| `GET /api/v1/recall/mistakes` | **Ring 1** | 获取冻结的召回错题快照列表（支持 `?limit=50`，范围 `1..200`，含当轮问句、近 4 轮上下文、卡片标题/摘要与当时记忆库 Git `HEAD`） |
| `GET /api/v1/recall/stats` | Ring 1.5 | 获取累计标注统计与各轨道命中率摘要 |

### 2.5 共享书桌与双向对称抽屉（Spec 09 已落地 · 详契见 [Spec 09 §5](spec/09-desk-and-drawer.md)）

| 方法与路径 | 分期 | 说明 |
| :--- | :--- | :--- |
| `GET /api/v1/desk` / `GET/PATCH/DELETE /api/v1/desk/file` / `GET /api/v1/desk/raw` / `POST /api/v1/desk/notes` / `POST /api/v1/desk/unseal` / `POST /api/v1/desk/move-to-drawer` / `POST /api/v1/desk/seen` | Ring 2 (Spec 09) | 双方共享书桌（映射 `<dataDir>/desk/` 与门缝纸条投影）：列举暖纸条目/便利贴/桌角多类型文件（含 `hasUnreadUpdate` 与 `unseenCount` 未看提醒）、读写勾选、原文件字节流预览（支持 `?peek=1` 不消标、HTTP `Range` 分片流式响应、完整音视频/文档/代码/Office MIME 与 HTML/SVG 离线 CSP 沙盒）、二进制或超限文本安全兜底（`isBinary` / `tooLargeForPreview`）、时间胶囊火漆拆封、从书桌收回到我的抽屉（仅限自己独有文件）及显式标记已看 |
| `GET /api/v1/space/unseen` | Ring 2 (Spec 07 / 09 / 12 / 13) | 轻量汇总书桌与各生活空间当前来自 Psyber 的未看更新角标 `{ deskCount, hubCount, bookUnseen, musicUnseen, screenUnseen, deskPaths, hubItemIds }`（多端同步；`musicUnseen` 同时计入待收递歌数 `pendingHandovers`；点开具体文件、作品详情、处理递歌或直进电子书阅读器自动消红点） |
| `GET/POST /api/v1/drawer/mine/notes` / `GET/PATCH/DELETE .../notes/:id` / `.../unseal` / `.../move-to-desk` / `.../share-once` | Ring 2 (Spec 09) | 用户私密抽屉（`<dataDir>/user_drawer/`，Psyber 绝不可直读）：随手记/日记/私人清单、时间胶囊火漆封存与拆封、切换「藏深处/露标题」、搬上书桌永久共享、或发一次性会话分享卡 |
| `GET/POST /api/v1/drawer/mine/collections` / `PATCH/DELETE .../collections/:id` | Ring 2 (Spec 09) | 用户私藏匣（原话、分享卡、图片、架子批注，预留语音条/作品）增删改查，带原消息跳转锚点 |
| `GET /api/v1/drawer/resident`（兼容旧 `GET /api/v1/drawer`） | Ring 1.5 → Spec 09 | 列举 Psyber 抽屉非隐藏条目的标题清单（**绝不返回正文**）；旧单向强拆端点 `POST /api/v1/drawer/:id/open` 已移除 |
| `GET/POST /api/v1/drawer/requests` / `POST .../requests/:id/decide` / `POST .../requests/:id/cancel` | Ring 2 (Spec 09) | 双向对称查阅请求：用户/Psyber 申请查看对方露标题条目，主人决定 `approve_once`（一次性分享卡）/ `move_to_desk`（搬上书桌）/ `decline`（婉拒）或撤回 |

### 2.6 活动扩展、媒体、贴纸、模型与用量、用户状态、感知账本与设置

| 方法与路径 | 分期 | 说明 |
| :--- | :--- | :--- |
| `POST /api/v1/media` | **Ring 1** | 上传用户图片/音频/多模态附件（含 `audio/mp4` / `audio/m4a` 等异步语音条音频，SHA-256 去重落盘 `media/`，返回 `{ hash, url, mimeType, size }`） |
| `GET /api/v1/media/:hash` | **Ring 1** | 按 SHA-256 哈希拉取图片、头像与贴纸（带 `ETag`、`Cache-Control: immutable` 与 `X-Content-Type-Options: nosniff`） |
| `GET /api/v1/settings` | **Ring 1** | 读取脱敏配置快照（模型槽位、召回与只读体检雷达 `recall`/`radar`、对外记忆 MCP `memoryMcp`、观影伴看采集 `cinema`、伴生余光感知 `perception`（含独立可选开关 `housePresence.enabled` 仅限 Psyber 屋内书架/唱片机/书桌近况）、周期脉冲唤醒门控 `pulse`、运行日志与诊断配置 `diagnostics`（Spec 15 已落地）、内置联网搜索 `webSearch`、看风景 `worldWebcam`（仅返回 `windyKeyConfigured`，绝不返回明文密钥）、云端加密备份 `backup`（含 `cloud`、`passphraseConfigured`、`defaultIcloudDir`，绝不返回口令明文）、部署设备与用户自定义提示词及近 5 版发送历史 `serviceDevice`/`userPrompt`/`userPromptUpdatedAt`/`userPromptHistory`、可选对话尾部自然感锚点开关 `dynamicStyleAnchor`、同会话 `<session_baseline>` 持久化开关 `persistSessionBaseline`（默认 `true`）、用户免打扰与唤醒护栏 `circadian`、只读的 Psyber 自主作息视图 `residentSchedule`、通知与设备概览，严禁返回明文密钥或哈希） |
| `PATCH /api/v1/settings` | **Ring 1** | 更新模型服务商与槽位（支持 `anthropic` / `openai` / `google` / `google-vertex` / `openrouter` / `openai-compat`，其中 `google-vertex` 支持 Express API Key 及可选 `vertexProject`/`vertexLocation` 走本机 ADC）、新 BYOK `apiKey`（落 `credentials.json`）、`recall`/`radar` 召回与体检参数、`backup`（`cloud: { enabled, targetDir, keepDaily, keepWeekly, syncMedia, syncStickers, syncLibrary }`，`targetDir` 禁指入 `dataDir` 内部且限 ≤512 字符）与只写 `backupSecrets: { passphrase }`（至少 8 位，落 `0600 credentials.json`，传 `null`/空串清除）、`webSearch`/`webSearchSecrets`（内置原生联网搜索开关、服务商与加密保存的 `tavilyApiKey`，配置后热注册 `web_search` 为 Tier 1）、`worldWebcamSecrets: { windyApiKey }`（只写，落 `0600 credentials.json`，传 `null`/空串清除；配置后热注册 Tier 3 工具 `world_webcam` 并重放 `disabledTools`）、`memoryMcp` 开关与权限配置、`cinema` 伴看采集参数、伴看 60 秒音频回溯开关、按节奏静默接力与伴看主动搭话配置（`timeoutMs`/`syncPauseResume`/`audioRewindEnabled`/`relayEnabled`/`relayPollIntervalSec`/`relayGridFrames`/`relayThreshold`/`relayMaxChars`/`proactiveCommentEnabled`/`proactiveCooldownMin`）、`pulse` 周期脉冲唤醒门控参数（`mode`=`off`/`shadow`/`active`、`intervalMin`、`minCooldownMin`、`threshold`、`timeoutMs`、`logEnabled` 及独处轨 `solitude: { enabled, dailyBudget, minCooldownMin, threshold }`）、`diagnostics` 运行日志与诊断参数（Spec 15 已落地：`enabled`/`fileLevel`/`consoleLevel`/`logMaxFileMb`/`logMaxFiles`/`retentionDays`/`slowLockMs`/`slowTurnMs`）、`serviceDevice`/`userPrompt`（自动脱敏并失效静态前缀缓存）、`dynamicStyleAnchor`（每轮 `chat` 及活跃伴看 `wake` 尾部追加 `<style_anchor>`，零破坏 Prompt Cache）、`persistSessionBaseline`（默认 `true`，设 `false` 或环境变量 `PSYBER_FRESH_BASELINE=1` 时重启重算最新 `<session_baseline>` 并清掉旧持久化快照）、用户免打扰窗与每日唤醒额度 `circadian.dailyWakeBudget` 及通知配置（Ring 1.5 补 `digest`/主备降级链/思考档位/双上下文上限/`bash`/MCP 与设备吊销；不直接篡改 Psyber 自主作息） |
| `GET /api/v1/activities` | Ring 1.5 | 列出已加载的 `ActivityPlugin` 当前状态（支持 `?probe=0` 跳过桥接探测；`spaces` 字段当前固定返回 `[]`） |
| `GET /api/v1/stickers` / `POST /api/v1/stickers` | Ring 1.5 | `GET` 已落地读静态 `stickers/`；`POST` 动态上传为 Ring 1.5 规划待补（后端暂未实现） |
| `POST /api/v1/devices/push-token` | Ring 1.5 | 注册或更新单设备离线推送令牌（Ring 1.5/2 规划待补；当前使用全局 `desktop` + `webhook`/`bark`/`ntfy`） |
| `GET /api/v1/llm/models` / `POST /api/v1/llm/catalog/sync` / `POST /api/v1/llm/test` | Ring 1.5 → Spec 11 | 自动发现可用模型（透出三层裁决后的只读 `resolvedCapabilities`）、手动刷新远端模型目录缓存，以及一键连通性与按需分级多模态能力探测（`POST /llm/test` 支持可选 `probe?: ("text"\|"image"\|"audio"\|"video")[]` 与 `force?: boolean`，返回 `capabilities` 实测诊断并缓存至 `<dataDir>/model_probe_cache.json`） |
| `GET /api/v1/usage/stats` | Ring 1.5 → Spec 15 | 设置页消耗统计（支持 `?days=N`；默认 `scope=chat` 基于 `events` 返今日/累计/按日/按模型轮次统计；`?scope=all` 基于派生表 `llm_call_stats` 按真实调用统计全场景含后台消耗并附 `unit`/`coverageSince`/`byPurpose`） |
| `GET /api/v1/diagnostics/summary` / `GET /api/v1/diagnostics/logs` / `GET /api/v1/diagnostics/turns/:turnId` / `POST /api/v1/diagnostics/export` / `DELETE /api/v1/diagnostics/stats` | Spec 15（已落地） | 系统运行诊断只读与运维接口（严守 NG-4 仅限设置页与 CLI）：分别提供健康总评/资源/记忆/耗时/任务/工具/通知聚合、倒序分页查询脱敏 `logs/system.jsonl`、单轮链路耗时/缓存诊断、终态强脱敏自检诊断包导出（未过检直接拒出返 `500`）与按查询参数 `?scope=stats\|logs\|all` 清空派生统计与日志；详见 [Spec 15 §6](spec/15-runtime-logging-and-diagnostics.md) |
| `POST /api/v1/notifications/test` | Ring 1.5 | 向指定通道（`webhook` / `bark` / `ntfy` / `desktop`）发送一条测试通知 |
| `GET /api/v1/mcp/presets` / `POST /api/v1/mcp/:id/reconnect` | Ring 1.5 | 读取内置开源 MCP 生态预设清单、手动重连指定外部 MCP 服务器 |
| `GET /api/v1/user-status` / `PATCH /api/v1/user-status` | Ring 1.5 | 读取或更新用户侧双人状态签（手动心绪短句 + 勿扰开关，勿扰态抑制非紧急 `wake`） |
| `POST /api/v1/avatars/:who` | Ring 1.5 | 上传用户或Psyber头像（`:who` 为 `user` 或 `resident`，SHA-256 落盘 `media/`） |
| `POST /api/v1/perception/report` | Ring 2 | 外部设备/客户端/快捷指令上报脱敏语义感知（支持 `place` / `phone` / `desk` / `music` / `routine` / `timezone` / `presence`（含端内 `activity`: `reading`/`listening`/`writing` 与 `activityDetail`） / `calendar_busy`；严格校验 `perception` 采集上限开关，硬拦截原始 GPS 坐标与日历明细字段，命中 Psyber 自设 `schedule.triggers` 时经统一护栏触发唤醒） |
| `GET /api/v1/perception/ledger` | Ring 2 | 读取「透明感知账本」（支持 `?limit=N`，列出 `perception` 开关状态、Psyber此刻可见的全部余光快照、可选 `habitProfile` 作息/互动节律摘要、近期状态变化与触发器计数） |
| `DELETE /api/v1/perception/ledger/:scope` | Ring 2 | 分项一键彻底擦除感知账本（现行支持 `desk` / `place` / `phone` / `weather` / `music` / `routine` / `ambient` / `presence` / `calendar_busy` / `habit` / `mobile` / `all`；擦除 `habit`/`all` 时同步清空画像缓存、重置冷却并记录清除水位以防旧时间戳立即重算；擦除权永久归用户） |
| `POST /api/v1/perception/ledger/habit/recompute` | Ring 2 | 手动按当前算法从历史纯时间戳重新计算 `habitProfile`（须开启 `perception.enabled && perception.habit.enabled`；清除 `perception:habit_cleared_at` 水位并刷新缓存，保留当日触发冷却，返回 `{ ok, habitProfile }`） |
| `GET /api/v1/pulse` | Ring 2 | 只读调试接口（Spec 06）：返回当前 `pulse` 配置、`<dataDir>/logs/pulse.jsonl` 最近 `limit` 条（默认 20，最大 100）脉冲门控判定记录与统计摘要（`total`/`passed`/`blocked`/`skipped`/`shadowPassed`/`replied`/`silent`/`errors`/`fallbacks`），严禁在主聊天 UI 暴露内部打分（NG-4） |
| `GET /api/v1/backup/status` | Ring 1.5 | 查询本地 SQLite 日备份数量、云端加密快照清单、目标根目录与可写性（逐级向上探测首个存在祖先目录）、`lastRun` 及待重启生效的 `pendingRestore` 摘要 |
| `POST /api/v1/backup/run` | Ring 1.5 | 手动执行一次云端加密快照与媒体增量镜像（`{ passphrase?, dryRun? }`；与本地热备/导出共享单飞锁，并发返 `409 BACKUP_IN_FLIGHT`） |
| `POST /api/v1/backup/export` | Ring 1.5 | 打包并返回加密核心快照二进制流（`{ passphrase? }`，`application/octet-stream` + `x-psyber-backup-filename` + `cache-control: no-store`；与备份共享单飞锁） |
| `POST /api/v1/backup/import` | Ring 1.5 | 校验并**暂存**加密快照恢复（支持 multipart `file` 上传 ≤512 MB 或 JSON `{ snapshotPath, passphrase?, restoreAssets? }`；`snapshotPath` 严格限定为真实路径位于 `<resolvedRootDir>/snapshots/` 内的普通文件且 ≤512 MB）。在线调用绝不直接覆盖活跃 SQLite/配置，而是写入 `.pending_restore/` 于下次重启启动阶段原子切换，返回 `{ ok, staged: true, restartRequired: true, restartRecommended: true, restoredDay, instanceId, restoredItems, restoredAssetFiles }`；格式/口令/清单/校验和错误统一返 `400` |
| `GET/POST /api/v1/music/state` | Ring 2 | 读取或同步内置唱片角播放状态（音乐/白噪音模式、当前曲目、队列、播放模式、进度与 `emitter: "client" \| "agent"` 防回环标识；变更广播 `music.updated` SSE） |
| `GET/POST /api/v1/hub/items*` 等 | Ring 2 | 「架子」Phase 1a + 1b + 2（影视 + 音乐 + 书房）：多品类增删改查（列表带 `hasUnreadUpdate` / `unreadReason` 与 `unseenCount` 未看提醒，点开详情自动消红点）、重复条目手动合并（`POST /api/v1/hub/items/:id/merge`）、User 状态卡（含双游标 `progressValue` / `furthestProgressValue` 防往回翻重锁）与双向防剧透批注（支持 `replyToNoteId` 两层接茬回复与 `book/toc` 透出 `recentNoteHints` 已读区未读提示列表）、影视 TMDB 补全与分集剧情重跑/删除、OpenList 只读片库接入（`GET/PUT /api/v1/hub/openlist/config`、`POST /api/v1/hub/openlist/test`、`GET /api/v1/hub/openlist/list`、`POST /api/v1/hub/openlist/import`（目录导入先过滤已绑定 `openlistPath`（及可选 `skipPaths` 冲突跳过路径，上限 500）再按自然序执行单批上限，返 `totalCandidates`/`alreadyImportedCount`/`remainingCount`/`stoppedReason`/`rateLimited`/`rateLimitMessage`；导入先查 TMDB 再查重挂片源，支持 `merged` 与 `watch_source_conflict`/`replaceWatchSource`）、`POST /api/v1/hub/openlist/resolve`，实时签发播放/外挂字幕链与 `iina://weblink` 唤起链接，不落盘时效直链；`hub.list` 支持 `playable_only` 只翻已刮削入库的片单，`hub.invite_watch` 可凭 `item_id` 或 `title` 发出带片源的观影邀请卡）、网易云单曲/专辑/歌单搜索导入与双人主题歌单、听歌自动归档、电子书（`.epub`/`.txt`/`.md`）上传/本地导入与章节段落读取、封面上传及全品类 `hub.upsert` 工具；变更广播 `hub.updated`；完整端点表见 [Spec 07 §7.1–7.3](spec/07-activity-hub.md) 与 [Spec 12 §4.2](spec/12-living-spaces-and-activity-flow.md) |
| `GET/POST /api/v1/music/*` | Ring 2 | 唱片角音乐接口（Spec 13）：`GET /search`（支持单曲/歌单/专辑）、`GET /parse`（播放链、LRC 原文歌词与 `tlyricText` 翻译歌词）、`GET /local/:id/stream`（兼容兜底）、`GET /playlists`、`GET/POST /playlists/:id/tracks`（支持 `limit`/`offset` 全量分页，返回 `{ tracks, total?, limit, offset, hasMore }`，越界偏移返回空数组）、`GET /albums/:id`、`GET /recent`（网易云最近播放，上游异常如实透传）、`GET /recommend`、`GET /fm`、`POST /fm/trash`、`GET /intelligence`、`GET/POST /like`、`GET /comments`（`comment_new` 最热/推荐/最新分页，严格校验 `resourceType`/`sort` 与 ID 前缀）、`GET /comments/floor`（楼层回复）、`POST /comments/like`（要求布尔 `like`）、播客分集 `GET /podcasts/:rid/programs`（附带本地 `userProgress`/`residentProgress` 双人进度与短评备忘）、`GET/POST /podcasts/progress`（支持 `note` 备忘与局部更新、`completed=false` 归零结尾断点）、持久化递歌 `GET /handovers`（`?status=pending\|accepted\|dismissed\|all`）与 `POST /handovers/:id/action`（`{ action: "accept" \| "dismiss" }`）、Psyber 本地双人解耦只读浏览 `GET /resident/state`、`GET /resident/likes`、`GET /resident/playlists`、`GET /resident/playlists/:id/tracks`、`GET /resident/podcasts`、`GET /resident/history` 及网易云扫码鉴权 `GET /auth/status`、`POST /auth/qr`、`GET /auth/qr/check`、`POST /auth/logout`（Cookie 强制 `0600` 存 `credentials.json`） |
| `GET /api/v1/webcams/window` / `POST /api/v1/webcams/window/open` / `GET /api/v1/webcams/:id/image` / `POST /api/v1/webcams/:id/snapshot` / `POST /api/v1/webcams/favorites` / `DELETE /api/v1/webcams/favorites/:id` | Ring 2 | 共享「双人窗台」世界实景接口：读取/切换当前窗台（记录 `openedBy: "user" \| "resident"`，与 `world_webcam` 工具共享缓存并广播 `webcam_window.updated` SSE）、带鉴权与 `X-Content-Type-Options: nosniff` 代理预览图（兼容 `?token=`、`?refresh=1`，强制光栅 MIME 白名单且校验 Windy Key 有效）、一键抓拍落盘 `media/` 供发送到对话，以及收藏管理（上限 30 条，`detailUrl` 仅允许无凭据 `http/https`） |

---

## 3. 观影扩展子路由（Ring 1.5 首个 `ActivityPlugin`: `cinema`）

挂载于 `/api/v1/activities/cinema/*`，完全隔离在扩展模块内：
- `POST /api/v1/activities/cinema/start` — 开启观影会话（支持可选 `mode?: "together" | "solo"`，默认 `"together"`；`"solo"` 为独看记录模式，零写入 `events`、零注入 `<active_activity>`、不主动搭话、仅推进 `user` 进度且自动合成分集剧情与记录 `watchSource`；macOS 默认在进程内自动拉起 `InProcessCoWatchBridge` 并执行 `/resume` 补全剧名/集数/进度，服务端重启或运行期掉线时亦支持按需自动恢复；非 macOS 平台或启动失败时安全降级纯文字伴看并附可读 `bridge.error`）
- `POST /api/v1/activities/cinema/frame` — 手动上报当前进度、可选字幕、单帧或 **2×2 四宫格分镜图**（存 `media/` 返回 hash；注：推流采样间隔由采集端 `cowatch` 自控，服务端仅校验 `≤ 512 KB` 单图体积并原样落盘）及可选角色定妆小抄同步
- `POST /api/v1/activities/cinema/end` — 结束观影（停止进程内 `InProcessCoWatchBridge` 释放屏幕采集），触发活动收尾回调（`solo` 模式不写入 `events` 结束系统事件，但仍触发分集剧情合成）
- `GET /api/v1/activities/cinema/grid` — 带 Bearer 鉴权代理本地采集源的最新动态分镜图（支持可选 `?index=N` 拉取拆图后的第 `N+1` 张分镜图，默认 `0`，供跨端 Flutter 预览与快照展示）
- `POST /api/v1/activities/cinema/audio-clip` — 从伴看采集服务（`cowatch`）最近 60 秒内存环形音频缓存中按需回溯截取一段伴看剧声（`{ durationSec?: number, secondsAgo?: number }`，默认 15s、范围 5..30s，需 `cinema.audioRewindEnabled` 开启），落盘 `media/` 返回 `{ hash, url, mimeType, durationSec, hasAudio, source: "system_audio" }` 供伴看条与全屏悬浮窗一键挂到待发区发送（跨端可用）
- `GET /api/v1/activities/cinema/windows` / `POST /api/v1/activities/cinema/window` / `POST /api/v1/activities/cinema/mode` / `POST /api/v1/activities/cinema/watch-mode` — 列出或切换伴看窗口（`GET /windows` 返回 `{ windows, activeWindowId, selectionMode }`，每项窗口增补 `bundle_id` 供记录观看来源；标注当前激活窗口与 `"auto" | "manual"` 模式）；`POST /mode` 支持切换 `auto` / `drama` / `variety` 内容模式，并兼容接收 `{ mode: "solo" | "together" }` 热切换观影模式；`POST /watch-mode` 专用于运行中热切换 `solo ↔ together`（不断前情、不重选窗口）
- `POST /api/v1/activities/cinema/overlay` — 同步全屏悬浮伴看形态开关（`{ enabled: boolean, sessionId?: string }`；更新当前活跃伴看会话 `metadata.overlayMode` 并广播 `activity.updated`；开启时仅向 Dynamic Tail `<active_activity view="fullscreen_overlay">` 注入客观观看形态事实，不改 Static Prefix、不固化文风；无活跃伴看会话时幂等返回 `{ ok: true, active: false, overlayMode: false }`）
- `GET /api/v1/activities/cinema/characters` / `DELETE /api/v1/activities/cinema/characters/:name` — 查询当前剧集已确认角色表与待确认角色变更提案列表，或手动移除指定角色
- `GET /api/v1/activities/cinema/avatar` / `GET /api/v1/activities/cinema/proposals/:id/preview` — 带 Bearer 鉴权代理角色正式定妆照与待确认预抠人脸图
- `POST /api/v1/activities/cinema/proposals/:id/decide` — 审批角色变更提案（`action: "approve" | "edit_and_approve" | "reject"`，编辑确认支持改名/别名/外貌/装扮/关系后转正，变更广播 `cinema.proposals.updated` SSE）
- `GET /api/v1/activities/cinema/cast/candidates` — 拉取当前剧集 TMDB 主演候选列表（支持 `drama`/`q`/`tmdbId`/`mediaType`/`limit`；检索词自动剥离前导字幕/发布标签与末尾年份，以年份优先消歧；优先复用「架子」`hub_items` 主标题或 `meta.sourceAliases` 已绑定的 TMDB 条目，剧集走 `/tv/{id}/aggregate_credits` 按出场集数排序；配置为中文语言时，对尚无纯中文名的演员按 6 路并发补查 `/person/{id}?append_to_response=translations`，按 `translations` 目标区域 → `person.name` → `also_known_as` 优先提取中文译名并保留 `originalActorName` 供前端独立展示「演员：...」；`suggestedAliases` 仅拆分角色自身多个剧中称呼（如 `"角色A / 别称B"`），**绝不将演员真名混入角色别名**，对照当前角色表标注 `alreadyExists`）
- `GET /api/v1/activities/cinema/cast/photo` — 带 Bearer 鉴权与路径正则校验代理 TMDB 演员头像缩略图（`w185` / `w342`），避免客户端直连外部图床
- `POST /api/v1/activities/cinema/bind` — 将当前伴看原始剧名/文件名永久绑定到指定 TMDB 条目（`{ tmdbId, mediaType: "tv" | "movie", sourceAlias? }`；写入/更新 `hub_items.meta.sourceAliases` 并触发 TMDB 补全、改链 `hub_activity_links`，同步更新 `cinema`/`cowatch` 内部别名映射与活跃会话标题，避免后续帧切回原乱名字）
- `POST /api/v1/activities/cinema/cast/import` — 批量导入勾选的主演到当前剧集角色表（4 路并发拉取 `w342` 头像转发至本地 `cowatch` `POST /api/characters/import`，默认 `overwriteAvatar: false` 绝不覆盖已有剧照 `still` 与手写备注；可选携带 `bindTmdb: { tmdbId, mediaType, sourceAlias? }` 先完成作品绑定再按规范中文片名导入角色）

### 3.1 书房伴读扩展子路由（`ActivityPlugin`: `reading`）

挂载于 `/api/v1/activities/reading/*`，与 `cinema` 通过 `CompositeActivityProvider` 共用 `activity_sessions` 与 `activity.updated` SSE（同一时间仅允许一项沉浸活动活跃）：
- `POST /api/v1/activities/reading/start` — 开启「一起读」伴读会话（`{ itemId, chapterIndex?, paraIndex? }`；若伴看 `cinema` 正在进行则返回 `409 ACTIVITY_CONFLICT`），激活 `activityHint: "reading"`
- `POST /api/v1/activities/reading/viewport` — 阅读器滚动节流上报当前章节与段落（`{ itemId, chapterIndex, paraIndex }`），服务端按坐标实时切出前后可视原文窗注入 Dynamic Tail `<active_activity type="reading">`
- `POST /api/v1/activities/reading/end` — 结束「一起读」伴读会话，广播 `activity.updated`

---

## 3.5 对外记忆 MCP 服务（Streamable HTTP · 可开关出差模式）

用于向外部第三方客户端（如 Cursor、Claude Code 等）按需暴露记忆检索与受控读写能力。默认关闭且支持零重启热切换：

- **传输端点**：`POST /mcp`（JSON-RPC 2.0，Streamable HTTP，`initialize` 签发 `mcp-session-id`；`notifications/*` 返回 `202`）、`DELETE /mcp`（关闭会话返 `204`）、`GET /mcp`（返回 `405`）。非 `initialize` 请求若携带 `mcp-session-id`，须命中当前令牌对应的活跃会话（已关闭、伪造或跨令牌返回 `404`）；未携带 `mcp-session-id` 时兼容无状态调用。
- **本地 `stdio` 薄代理入口（`bun run mcp:stdio`）**：[`server/scripts/mcp_stdio.ts`](../server/scripts/mcp_stdio.ts) 将标准输入输出 JSON-RPC 2.0 行流透明转发至本机 `/mcp`，不直连 SQLite 或 `memory/.git`；主服务关闭 `memoryMcp` 后立即失效。
- **四道安全防线**：
  1. `memoryMcp.enabled === false` 时统一返回 `404`；
  2. `memoryMcp.allowRemote === false`（默认）仅放行本机回环 IP，非回环返回 `403`；
  3. 携带 `Origin` 头时执行同源 / 白名单防跨站校验，非法返回 `403`；
  4. 仅接受 `Authorization: Bearer <token>` 中的专属 MCP 令牌（`psbm_...`），不接受 Query 参数或设备配对 Token；无效返回 `401`。MCP 令牌亦不可访问 `/api/v1/*`。
- **出差互斥保护**：当 `memoryMcp.enabled = true` 时，内部作息心跳与整理暂停，`POST /api/v1/chat/messages`、`POST /api/v1/chat/wrap-up`、`POST /api/v1/turns/:turnId/retry`、`POST /api/v1/chat/messages/:id/edit`、`POST /api/v1/chat/messages/:id/reroll` 统一返回 `409 MCP_ACTIVE`。
- **令牌管理端点（需设备配对 Bearer Token）**：
  - `POST /api/v1/memory-mcp/tokens` — 签发新外部客户端令牌（`{ name, accessMode? }`，响应一次性返回明文 `token` 与脱敏 `tokenInfo`）
  - `DELETE /api/v1/memory-mcp/tokens/:id` — 立即吊销指定 MCP 令牌
- **暴露工具**：
  - 只读（`read_only` / `read_write`）：`memory_context`、`memory_search`（向量/FTS5 + 1 跳双链邻居，零额外 LLM 成本）、`memory_glob`、`memory_grep`、`memory_read`（`countAccess: false`）、`memory_history`；
  - 写入（仅 `read_write` 且令牌未降权时在 `tools/list` 暴露）：`memory_write`、`memory_edit`（受 `protectCoreFiles` 与 `MemoryTools` 沙箱保护，写后自动提交带来源标记的 Git Commit；当处于 `memory_replay` 活跃步骤内时，暂存变动并按该步历史时钟校验/索引，在 `next` 结算时统一单次 Commit，允许更新 `core/state.md`/`core/dates.md`/`core/glossary.md` 及反思期 `core/open.md`；其中完整模式 `phase: "bedtime"` 核实/反思步禁写 `gists/`，随后的纯净 `phase: "gist"` 步仅允许写 `gists/{days,weeks,months,years}/*.md`）。
  - 历史搬家任务工具（三重门控：仅当 `enabled === true && effectiveAccessMode === "read_write" && replayToolsEnabled === true` 时在 `tools/list` 暴露，默认 `replayToolsEnabled = false`）：`memory_replay`
    - 参数：`action: "start" | "next" | "status" | "abort"`，可选 `days`（默认 `1`，上限 `365`）、`until`（`YYYY-MM-DD`）、`all`（布尔）、`step_id`、`summary`、`max_chars`（默认 `20000`，范围 `4000..100000`）、`min_chars`（默认 `5000`，范围 `0..40000`）、`mode`（`"full" | "lite" | "auto"`，默认 `"full"`）、`compact_rules`（布尔，默认 `false`）、`daily_reflect`（布尔，缺省按决策模型门控自动判定）、`output_to_file`（布尔，默认 `false`）、`rollback`（仅 `abort` 有效，默认 `false`）、`cancel_plan`（仅 `abort` 有效，默认 `true`，设 `false` 仅中止当前步保留计划）。
    - **断点防跳步**：仅当携带匹配当前在途步骤的 `step_id` 调用 `next` 时，才在互斥锁内统一 Git 提交本步改动、同步推进 `daily_wrapup` / `bedtime` / `reflect` 游标与 `replay_state.json` 并返回下一步；完整模式按 `wrapup` → 按需 `bedtime`（反思与看板核实） → 独立纯净 `gist`（写 `gists/`） → 周日 `reflect_weekly` 推进；若新窗口未带 `step_id` 调用 `next` 或重调 `start`，服务端原样续接未完步骤与已写清单，绝不跳过未完成对话。CLI 执行 `bun run mcp -- disable` 时会只读检查是否存在未结算搬家步骤并打印提醒。
    - **截断豁免与隐私边界**：`memory_replay` 返回的任务包完全豁免全局 `maxOutputChars` 截断，确保已纳入批次的原始对话完整送达；仅在 `replayToolsEnabled` 开启时按游标分批受控下发非删除/非撤回原文的历史 `chat`/`wake`/`door_note` 对话，严禁暴露 `private/` 上锁抽屉、`deleted` 消息或用户 `retracted` 原文。

---

## 4. 客户端断线与性能红线（吸收自过往长连接客户端实战教训）

1. **历史接口绝不内联大图/视频**：媒体资产一律存 `media/` 按哈希 URL 拉取，单页历史响应控制在 `< 200 KB`。
2. **后台静默重连不弹红条**：Flutter 切前后台时自动中止并合并重试 SSE 与拉取，静默忽略预期内的连接取消错误。
3. **非阻塞健康探活**：`/api/v1/health` 不扫磁盘、不调外部进程，保证多地址竞速选路瞬时完成。
