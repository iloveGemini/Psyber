# Psyber 规划与分期路线图（ROADMAP）

> **版本**：v1.3（2026-11-30，同步最新代码落地状态：勾选 Ring 1.5 与 Ring 2 首批已落地能力，补入 Spec 06 周期脉冲与主动唤醒门控，明确仍待实现的尾项与 UI 美化待收口项）
> **推进铁律**：**先规划至全局明朗自洽，再写分期落地文档，最后落代码**；每份文档之间零矛盾、零缺口。现有陪伴系统照常运行不断档。

---

## 当前阶段：Ring 0 + Ring 1 + Ring 1.5 主体 + Ring 2 首批扩展（`bash`/余光感知/自主作息触发器/语音录播/历史搬家）已落地 → 推进 Spec 06 唤醒门控与剩余 Ring 1.5/2 尾项

### P0 · 顶层北极星与四大核心契约（✅ 已同步）
- [x] `docs/CAPABILITIES.md` — 6 大能力支柱、7 条明确不做（Non-Goals）、Ring 0/1/1.5/2 牵连面分层与架构追溯表
- [x] `docs/ARCHITECTURE.md` — 单进程后端 + C/S 纯窗口、Direct Engine + `pi-ai`、三层工具治理、对外记忆 MCP 与扩展槽位
- [x] `docs/MEMORY.md`（v1.0）— 双层真相切分、九大目录（`core`/`episodes`/`gists`/`reflections`/`threads`/`lessons`/`entities`/`favorite`/`sensitive`）、原生 5 工具 + `write_episodes`、独立 `gist_pass`、双轨召回与淡出、源头脱敏与评测闭环
- [x] `docs/API.md`（v0.9）— 全量 REST + SSE + `/activities/cinema/*` + `/mcp` 契约

### P1 · 执行细节落地规程（`docs/spec/01`–`06`）
- [x] `docs/spec/01-engine-tools-prompts.md` — `pi-ai` OAuth/BYOK、三明治上下文、`tidy` + `gist_pass`、三层工具与审批流、Prompt 协议
- [x] `docs/spec/02-memory-execution.md` — 纯 `memory/` 5 工具沙箱与 `gist` 硬门禁、`REGISTRY.yaml` 校验、SQLite 核心 DDL、双轨召回与软淡出
- [x] `docs/spec/03-boundaries-expression-activities.md` — 门/上锁抽屉/分享卡、具身表达、离线通知、`circadian`、`cinema` 伴看（`cowatch` 自控采样与双层接力）、外部 MCP 与感知账本
- [x] `docs/spec/04-api-and-flutter.md` — 全量路由精确 JSON Schema 与 SSE 载荷契约
- [x] `docs/spec/05-testing-and-ops.md` — 虚拟时钟 `Clock`、离线测试矩阵、`VACUUM INTO` 热备、CLI 脚本与启动流程
- [ ] `docs/spec/06-pulse-and-wake-gate.md`（v0.1 规划中）— 30 分钟周期脉冲 + Decision Gate + Psyber 自主决策（待落地 Slice 1 & 2）
- [ ] `docs/spec/07-activity-hub.md`（v0.1 规划草案）— 双人活动中心与沉浸体验规程（书影音游共享架子 + 双向进度防剧透 + 书房 / 本地放映厅 / 唱片角 / 轻游戏桌）
- [ ] `docs/spec/08-client-perception-and-music.md`（v0.1 执行规程）— 远程部署客户端感知下沉（桌面本地采样/音乐两态/通话占用 + iOS 语义地理围栏/时区/脱敏忙闲/原生 `AppIntent`）与全端可插拔音源迷你唱片胶囊

---

## 后续实施阶段（✅ 已完成主体闭环，收敛剩余尾项）

### Ring 0 + Ring 1 · 极简开源全栈可实测 MVP（✅ 已完成，详见 `STATE.md`）

### Ring 1.5 · 实测驱动的体验深化与独立功能包（主体 ✅ 已落地，剩余 4 项尾项）
- **✅ 已落地**：
  - `gists/{days,weeks,months,years}` 四层分形 + 独立纯净梗概轮 `gist_pass`、`reranker` 二阶段精排、`access_count` 召回保活、手动「存记忆换段」（`/chat/wrap-up`）与评测透明告知；
  - 上锁抽屉（`drawer_read`/`drawer_write` + `/api/v1/drawer`）、主动折叠分享卡（`share` + `ShareCard` + `/shares/:id/open`）、关门紧急通道（`urgent: true`）与双人状态签；
  - 静默修对话（`Edit`/`Reroll`/`Version` + 3 秒二步删）与双向社交撤回（`Retract` + `retract_message`）、`SilenceLine`/`FailureLine` 原地重试、手账折卡聚合、`ModelSwitchDivider`、草稿/`⌘V`/短视频 `VideoTile`；
  - `digest` 附件摘要槽位 + `view_media`、主备降级链、`thinking.level`（含 `auto`）、双上下文上限、白名单 OAuth（`openai`/`openrouter`）、模型目录同步与连通测试、用量统计、双人头像与 5 套暖调色板；
  - 观影伴看 `cinema`（`cowatch` 自控采样、四宫格、角色定妆、自动拉起、双层接力与可选主动搭话）、外部 MCP（含预设与图片透传）、SSE 500 帧环形缓冲与 `streamSeq`/`sync.reset`、Bark/ntfy 独立通道与设备吊销、对外记忆 MCP（含两步式 `memory_replay` 搬家）。
- **⏳ 待补尾项**：
  - [ ] 非阻塞 C2.7 写后复核修订轮接入（`prompts/review.md` v4 / `revision.md` v3 已就绪）；
  - [ ] 观影结束自动触发 `activity:cinema` 专题整理轮（`onActivityEnded` 接线）与 `cinema_frame` 24 小时淘汰；
  - [ ] Flutter 多地址并发竞速、`POST /api/v1/stickers` 后端上传接口、`GET /api/v1/recall/stats`、`POST /api/v1/devices/push-token`；
  - [ ] GFS 三级备份轮转与 `export`/`restore` CLI；按 [`UI-POLISH-BRIEF-20261120.md`](UI-POLISH-BRIEF-20261120.md) 完成 Flutter UI 细化收口。

### Ring 2 · 独立扩展能力（首批 ✅ 已落地，其余按需装入）
- **✅ 已落地**：`bash`（废纸篓可逆免审 + `confirm` 审批）、`fs_*`/`web_fetch`/`chat_history`/`memory_history`/`user_prompt_history`、异步语音条（`VoiceTile` + Apple 原生 STT 录播）、伴生余光感知（macOS 桌面/地理/专注/天气剧变 + `schedule.triggers[]` + 透明感知账本 UI）、内置迷你唱片胶囊与双轨可插拔音乐源（本地曲库/原生白噪音/可选网易云扫码 + `AVPlayer` + `MPNowPlayingInfoCenter`）、`core/dates.md` 周期日子动态注入、历史记忆搬家（`replay` 脚本 + MCP `memory_replay`）。
- **⏳ 待装入**：
  - [ ] `docs/spec/06-pulse-and-wake-gate.md`（30m 周期脉冲 + Decision Gate + `GET /api/v1/pulse`）；
  - [ ] `docs/spec/07-activity-hub.md`（双人活动中心：书影音游共享架子、EPUB/TXT 书房、本地放映厅、悬浮唱片角与异步轻游戏桌）；
  - [ ] `docs/spec/08-client-perception-and-music.md` 尾项（Slice 4：`EventKit` 客户端本地脱敏日程忙闲；Slice 1–3 与 Slice 5 已落地）；
  - [ ] `browser`（自逛网页）、`look_at_screen`（显式看屏 + `ScreenCard`）、`ask_user`（异步健康/目录申请卡 `/api/v1/requests*`）；
  - [ ] 轻量生图/生视频执行器（`image_gen`）、语音回复朗读 TTS / 云端 STT、桌面置顶浮窗 `Float`、APNs/FCM 原生推送；
  - [ ] 三段式关系离开（`door` 开放 `cooling_off` 24–72h 时间锁 → `departed` + `DEPARTED.md`）、`rp` 同窗舞台、Flutter 记忆星图视图。
