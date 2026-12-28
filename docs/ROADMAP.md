# Psyber 规划与分期路线图（ROADMAP）

> **版本**：v1.7（2026-12-17，同步 Spec 06 实机校准修复/双轨独处脉冲/临时增量闹钟/`core/open.md` 升级，及 Spec 08 端内活动感知与桌面/天气/时区校准）
> **推进铁律**：**先规划至全局明朗自洽，再写分期落地文档，最后落代码**；每份文档之间零矛盾、零缺口。现有陪伴系统照常运行不断档。

---

## 当前阶段：Ring 0 + Ring 1 + Ring 1.5 主体 + Ring 2 多项核心扩展（`bash`/余光感知与客户端下沉/Spec 06 脉冲门控/双轨听歌/「架子」Phase 1a–2b/Spec 09 共享书桌与抽屉/语音录播/历史搬家）已落地

### P0 · 顶层北极星与四大核心契约（✅ 已同步）
- [x] `docs/CAPABILITIES.md` — 6 大能力支柱、7 条明确不做（Non-Goals）、Ring 0/1/1.5/2 牵连面分层与架构追溯表
- [x] `docs/ARCHITECTURE.md` — 单进程后端 + C/S 纯窗口、Direct Engine + `pi-ai`、三层工具治理、对外记忆 MCP 与扩展槽位
- [x] `docs/MEMORY.md`（v1.1）— 双层真相切分、九大目录（`core`/`episodes`/`gists`/`reflections`/`threads`/`lessons`/`entities`/`favorite`/`sensitive`）、原生 5 工具 + `write_episodes`、独立 `gist_pass`、冷热（`warmth`）与有效性（`status`）解耦、Markdown 分块检索、双轨召回与评测闭环
- [x] `docs/API.md` — 全量 REST + SSE + `/activities/cinema/*` + `/hub/*` + `/music/*` + `/mcp` 契约

### P1 · 执行细节落地规程（`docs/spec/01`–`11`）
- [x] `docs/spec/01-engine-tools-prompts.md` — `pi-ai` OAuth/BYOK、三明治上下文、`tidy` + `gist_pass`、三层工具与审批流、Prompt 协议
- [x] `docs/spec/02-memory-execution.md` — 纯 `memory/` 5 工具沙箱与 `gist` 硬门禁、`REGISTRY.yaml` 校验、SQLite 核心 DDL、冷热/分块与双轨召回
- [x] `docs/spec/03-boundaries-expression-activities.md` — 门/上锁抽屉/分享卡、具身表达、离线通知、`circadian`、`cinema` 伴看（`cowatch` 自控采样与双层接力）、外部 MCP 与感知账本
- [x] `docs/spec/04-api-and-flutter.md` — 全量路由精确 JSON Schema 与 SSE 载荷契约
- [x] `docs/spec/05-testing-and-ops.md` — 虚拟时钟 `Clock`、离线测试矩阵、`VACUUM INTO` 热备、CLI 脚本与启动流程
- [x] `docs/spec/06-pulse-and-wake-gate.md`（Slice 1–3 全量落地，含实机校准、双轨独处脉冲 `worth_solo_action`、`schedule.addAlarm` 与 `core/open.md` 升级）— 30 分钟周期脉冲 + Decision Gate + 独处自处双轨决策
- [ ] `docs/spec/07-activity-hub.md`（Phase 1a 影视 + Phase 1b 音乐 + Phase 2a/2b 书房已落地）— 双人活动中心与沉浸体验规程（后续分期：书房 Phase 2c 独处翻书 / 本地放映厅 / 轻游戏桌）
- [x] `docs/spec/08-client-perception-and-music.md`（Slice 1–3 & 5 已落地；Slice 4 `EventKit` 日程忙闲暂缓）— 远程部署客户端感知下沉（桌面本地采样/音乐两态/通话占用 + iOS 语义地理围栏/时区/在场感/原生 `AppIntent`）与全端可插拔音源迷你唱片胶囊
- [x] `docs/spec/09-desk-and-drawer.md`（Phase 1–3 全栈已落地，含时间胶囊火漆拆封与笔记插图渲染）— 共享书桌（复用 `desk/` + 直出 `DeskCard` + `<desk>` 运行时动态注入）与双向对称抽屉（我的抽屉随手记/私藏匣 + TA 的抽屉取消强拆改为双向查阅请求 + 统一复用 `fs_*` `space` 参数取代专用抽屉工具）
- [x] `docs/spec/10-ui-room-shell.md`（Phase 1–3 已全量落地，含星图插槽与宽屏 Master-Detail 分栏）— 「静室」空间壳（对话 / 空间 / 架子）、材质分层与 `/ command` 交互规范
- [x] `docs/spec/11-multimodal-capabilities-and-routing.md`（Phase 1–4 全栈已落地）— 多模态能力三层分层、分级探针、统一 `ModalityRouter` 分流与原生视频双路线

---

## 后续实施阶段（✅ 已完成主体闭环，收敛剩余尾项）

### Ring 0 + Ring 1 · 极简开源全栈可实测 MVP（✅ 已完成，详见 `STATE.md`）

### Ring 1.5 · 实测驱动的体验深化与独立功能包（主体 ✅ 已落地，剩余 2 项尾项）
- **✅ 已落地**：
  - `gists/{days,weeks,months,years}` 四层分形 + 独立纯净梗概轮 `gist_pass`、Decision 门控精排（原独立 `reranker` 与 RRF 混排已移除）、`access_count` 召回保活、冷热（`warmth`）与有效性（`status`）解耦、长卡 Markdown 分块检索、手动「存记忆换段」（`/chat/wrap-up`）与评测透明告知；
  - **C2.7 写后独立复核与冲突对账**（`server/src/engine/review.ts` + `tidy.ts` 非阻塞阶段 B/C、确定性引用/路径硬过滤、阶段 C 增量隔离回滚、Git Commit 复核后缀、`config.review` 开关与 `PATCH /api/v1/settings` 校验，配合 `memory/radar.ts` 只读雷达与 `disputed` 状态卡保护）；
  - 共享书桌与双向对称抽屉（`Spec 09` 已升级取代旧 `drawer_read`/`drawer_write` 与 `/drawer/:id/open` 强拆）、主动折叠分享卡（`share` + `ShareCard` + `/shares/:id/open`）、关门紧急通道（`urgent: true`）与双人状态签；
  - 静默修对话（`Edit`/`Reroll`/`Version` + 3 秒二步删）与双向社交撤回（`Retract` + `retract_message`）、`SilenceLine`/`FailureLine` 原地重试、手账折卡聚合、`ModelSwitchDivider`、草稿/`⌘V`/短视频 `VideoTile`；
  - `digest` 多模态摘要槽位 + `view_media` + Spec 11 能力探测与分流、主备降级链、`decision -> digest` 自动降级、`thinking.level`（含 `auto`）、双上下文上限、白名单 OAuth（`openai`/`openrouter`）、Google Vertex AI、模型目录同步与连通测试、用量统计、双人头像与暖纸日夜双态色板（见 `DESIGN.md`）；
  - 观影伴看 `cinema`（`cowatch` 自控采样、四宫格、角色定妆与预抠图待确认闭环、自动拉起、双层接力、历史帧回看与可选主动搭话）、外部 MCP（含预设与图片透传）、SSE 500 帧环形缓冲与 `streamSeq`/`sync.reset`、Bark/ntfy 独立通道与设备吊销、对外记忆 MCP（含两步式 `memory_replay` 搬家）。
- **⏳ 待补尾项**：
  - [x] 非阻塞 C2.7 写后复核修订轮接入（`server/src/engine/review.ts` + `config.review` + `tidy_review_and_reconcile.test.ts` 已落地）；
  - [x] 引用感知 `media/` 分级自动清理（`server/src/core/media_cleanup.ts` + `config.mediaCleanup` + `PATCH /api/v1/settings` + 睡前热备后自动执行，瞬态默认 24h / 聊天媒体默认 30d，保护结构资产、活跃活动会话与全量 GC Roots，淘汰后返回 `410 MEDIA_EXPIRED`；原 `activity:cinema` 专题整理轮已确认退役，由「架子」分集剧情归档 + 标准 `daily_wrapup`/`bedtime` 承接）；
  - [ ] Flutter 多地址并发竞速、`POST /api/v1/stickers` 后端上传接口、`GET /api/v1/recall/stats`、`POST /api/v1/devices/push-token`；
  - [ ] GFS 三级备份轮转与 `export`/`restore` CLI；结合 [`DESIGN.md`](../DESIGN.md) 与 `Spec 10` 完成剩余低优先级 UI 细节收口（历史草稿 [`UI-POLISH-BRIEF-20261120.md`](UI-POLISH-BRIEF-20261120.md) 主体已由 `DESIGN.md` 承接）。

### Ring 2 · 独立扩展能力（多项核心能力 ✅ 已落地，其余按需装入）
- **✅ 已落地**：
  - `bash`（废纸篓可逆免审 + `confirm` 审批）、`fs_*`/`web_fetch`/`chat_history`/`memory_history`/`user_prompt_history`；
  - 异步语音条（`VoiceTile` + Apple 原生 STT 录播）；
  - 伴生余光感知与客户端下沉（Spec 08 Slice 1–3：macOS 桌面本地采样/扩展分类与 `appName` 透出/音乐两态/通话占用、iOS 语义地理围栏/等价时区防抖/端内活动 `presence`（看书/听歌/写东西）/原生 `AppIntent`、天气双语地名回退与重试、`schedule.triggers[]` 与透明感知账本 UI）；
  - 周期脉冲与主动唤醒门控（Spec 06 Slice 1–3：30m 硬门禁 + `worth_reaching_out` / `worth_solo_action` 双轨 Decision Gate + 独处脉冲独立预算/冷却 + `schedule.addAlarm` 临时增量闹钟 + `core/open.md` 800 字升级 + `GET /api/v1/pulse` + Flutter 三态开关）；
  - 双轨听歌与内置迷你唱片胶囊（Spec 08 Slice 5：本地曲库/原生白噪音/可选网易云扫码 + `AVPlayer` + `MPNowPlayingInfoCenter`）；
  - 「架子」Phase 1a + 1b + 2a/2b（Spec 07：影视共享架子与 TMDB/分集剧情归档、音乐架子与网易云听歌自动归档、书房 `book` 品类与 EPUB/TXT/MD 章节解析、暖纸阅读器及「一起读」实时伴读）；
  - 「共享书桌与双向对称抽屉」Phase 1–3（Spec 09：复用 `desk/` 为双方共享书桌、直出 `DeskCard`、我的抽屉随手记/私藏匣、TA 的抽屉双向查阅请求、`fs_*` `space` 统一与时间胶囊火漆拆封）；
  - Google 原生自主生图执行器（`image_gen` 槽位 + `generate_image` 工具 + 流式 `[image:media:<hash>]` 内联发图）；
  - `core/dates.md` 周期日子动态注入、历史记忆搬家（`replay` 脚本 + MCP `memory_replay`）。
- **⏳ 待装入 / 暂缓**：
  - [ ] `docs/spec/07-activity-hub.md` 后续分期（书房 Phase 2c 日常线索与独处翻书脉冲、本地放映厅、异步轻游戏桌）；
  - [ ] `docs/spec/08-client-perception-and-music.md` Slice 4（暂缓：`EventKit` 客户端本地脱敏日程忙闲）；
  - [ ] `browser`（自逛网页）、`look_at_screen`（显式看屏 + `ScreenCard`）、异步健康/目录权限申请卡（`/api/v1/requests*`，与已落地的回合内同步互动卡 `ask_user` 区分）；
  - [ ] 轻量生视频执行器、语音回复朗读 TTS / 云端 STT、桌面置顶浮窗 `Float`、APNs/FCM 原生推送；
  - [ ] 三段式关系离开（`door` 开放 `cooling_off` 24–72h 时间锁 → `departed` + `DEPARTED.md`）、`rp` 同窗舞台、Flutter 记忆星图视图。
