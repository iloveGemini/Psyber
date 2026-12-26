# Psyber 当前状态

> 开发交接用，不替代 `docs/` 中的架构与契约；全文保持精简（≲ 100 行，单行精炼）。
> 最后更新：2026-12-26（三层 `<runtime_context>` 与 `<turn_event>` 7 项收口优化及全量 Review 修复完成：按 `itemId` 同态去重、活跃伴看会话门控、`onlyBookSubLabelMoved` 完整性、`<session_baseline>` 首轮成功后再落盘及调试切换防回退、`formatPrefixDeltaSummary` 一对一模板前缀剥离、`wake` 双查取更近 `gap`、`activeActivityCtx?.slug === "cinema"`、`pendingDoorNotes` 脱敏及 `house_presence` 时间口径统一）。

## 1. 当前阶段：Spec 13 唱片机播放器化升级（Phase 1–3 已落地，收口优化中）

### 已完成（近期）
- **三层 `<runtime_context>` 与 `<turn_event>` 实机日志 7 项收口优化与 Review 全部修复（`docs/` + `prompts/` + `server/`，2026-12-26）**：
  - 去噪与隔离：[house_presence.ts](server/src/perception/house_presence.ts) 新增 `changedAt` 并统一 `renderDeltaLines`/`renderContextBlock` 时间口径、透出 `bookProgressItems`（`itemId -> "doing"|"done"`）；[hub/service.ts](server/src/extensions/hub/service.ts) `buildDelta` 仅在确实存在活跃 `cinema` 会话（`activity_sessions` `active`/`stale`）且双方 `doing`+`together` 时跳过同步进度、按 `itemId` 与同态跳过书架重复行（不吞状态变更），`upsertParticipant` 跳过无变化写入且 `onlyBookSubLabelMoved` 补齐 `progressUnit`/`progressMax`/非空 `progressLabel`；[direct.ts](server/src/engine/direct.ts) 移除书名正则耦合，并为 `recallMemories` 的 `recentTurns` 剥离 `<turn_event>` 前缀防挤占词窗。
  - 缓存与调试开关：[events.ts](server/src/store/events.ts) `ActiveSessionRecord` 持久化 `sessionBaseline` 与 `sessionBaselineSnapshot`，[direct.ts](server/src/engine/direct.ts) 首轮基线改在首轮正常完成（含静默 `wake`）后再落盘，`persistSessionBaseline=false` 或 `PSYBER_FRESH_BASELINE=1` 重建新鲜基线时同步清空旧持久化快照防切回回退；`persistSessionBaseline`（默认 `true`，`/api/v1/settings` 可读写）已同步 [docs/API.md](docs/API.md) 与 [04-api-and-flutter.md](docs/spec/04-api-and-flutter.md)。
  - 格式、时序与边界：[direct.ts](server/src/engine/direct.ts) 修复 `<upcoming_dates note=...>` 开标签剥离与去掉 `## 短期状态与待办` 冗余标题，`formatPrefixDeltaSummary` 剥离列表/日期模板前缀后按一对一前后缀重叠判定防误吞真删除；[registry.ts](server/src/tools/registry.ts) + [core_tools.ts](server/src/tools/core_tools.ts) 经 `pendingDoorNotes` 延迟 `leave_door_note` 落盘保单调 `seq` 并在 checkpoint 脱敏；`<style_anchor>` 显式判 `activeActivityCtx?.slug === "cinema"`；`wake` 同时查非静默与含静默唤醒互动时间并取更近值算 `gap`；同步 [01-engine-tools-prompts.md](docs/spec/01-engine-tools-prompts.md) 与 [prompts/README.md](prompts/README.md)。
- **伴看 `SCStream` 暂停误判卡死修复与 Review 收口（`cowatch/` + `server/`，2026-12-26）**：[youku_helper.swift](cowatch/youku_helper.swift) 记录 `.idle` 帧 `lastHeartbeatTime`（心跳活跃时低频 10s 抽检，核验未变复用 SCK 帧保住尺寸与音频缓存）；`compareImagesVisually` 改三态 `VisualDiffResult`（小幅宽高比差做顶/中/底等比裁切并改用 `.high` 缩采样消除 3K→32×18 最近邻混叠误报；`>8%` 返回 `.incomparable` 保留新截图且连续 2 次未追上再重建/退避）；`nextSckStallCount` 将累计窗口拉至 `300s` 确保 `15s → 30s → 60s → 120s` 真正封顶 120s；`sckHealthySinceByWid` 在 `stopActiveStream`、`hasError()`、离屏切回及 `fr.age > 2.2s` 时严格清零，关闭窗口同步清理全部状态，离屏无首帧不再打印 `999.0s`；捕获 `didStopWithError`/启动失败详情经 `sck_notices` 回传，[engine.ts](server/src/extensions/cinema/cowatch/engine.ts) 统一写入 `watcher.log` 并在降级或 `data.error` 丢窗时重置 `loggedSckActive`。
- **工作区 Review 全部修复（`cowatch/` + `server/` + `app/`，2026-12-26）**：
  - 字幕轨：[subtitle_tracks.ts](server/src/extensions/cinema/cowatch/subtitle_tracks.ts) 补齐 `liveSweepAnchorSec` + `liveEmittedEntries` 消除 `ipc_live -> srt_cache` 漏短台词与误吞同文连台词；`parseSubtitleText` 不再因 SRT 含 `Dialogue:` 误判 ASS；外挂缓存键纳入 `size`/`mtimeMs`；`ffmpeg` 超时 `SIGTERM` 后补 1.5s `SIGKILL`；支持 `track_list_incomplete` 保留上一拍模式防震荡。
  - mpv/IINA IPC：[youku_helper.swift](cowatch/youku_helper.swift) 对 `EAGAIN`/`EWOULDBLOCK`/`EINTR` 持续读至 `deadline`，新增 `MpvTrackCacheEntry`（2s 缓存避免快通道每 0.35s 拉全量 `track-list`）与 `track_list_incomplete` 标记；`fast_sub` 权威字幕改精准字符串判变并在 `fast_noop` 回传 `ipc_playback`/`is_paused`/`playback_progress`；[engine.ts](server/src/extensions/cinema/cowatch/engine.ts) 在 `fast_noop` 同步推进字幕与进度并移除 `"视频"` 兜底标题。
  - 无活窗口与超时：[cinema.ts](server/src/extensions/cinema.ts) 进程内 `bridgeJson` 超时联动 `AbortController`；进程内 `listCharacters` 未显式指定 `drama` 时先核验 `/health` 的 `has_window`；`syncBridgeHealthIntoSession` 在 `has_window === false` 时清空 `episodeTitle`/`progress`/`positionSec`；[windows.ts](server/src/extensions/cinema/cowatch/windows.ts) 注明关窗保留缓冲的设计；[app_drawers.dart](app/lib/features/chat/widgets/app_drawers.dart) 标注 `placeholderTitles` 同步来源，活跃会话关窗且角色为空时统一展示「暂未检测到视频窗口」。
  - TMDB 与判重：[tmdb.ts](server/src/extensions/hub/tmdb.ts) `personNameCache` 改为真 LRU、补充 30s `429` 冷却及在途请求去重（仅默认 `fetch`）；[types.ts](server/src/extensions/hub/types.ts) `normalizeMatchKey` 补齐 `‧` / `・`。
- **伴看未检测到视频窗口时不回退旧剧名且角色表留空（`docs/` + `server/` + `app/`，2026-12-26）**：[engine.ts](server/src/extensions/cinema/cowatch/engine.ts)、[timeline.ts](server/src/extensions/cinema/cowatch/timeline.ts)、[frames.ts](server/src/extensions/cinema/cowatch/frames.ts)、[cinema.ts](server/src/extensions/cinema.ts)、[models.dart](app/lib/core/models/models.dart) 与 [app_drawers.dart](app/lib/features/chat/widgets/app_drawers.dart) 屏蔽无活窗口/占位剧名回退 `active_drama`；同步 [03-boundaries-expression-activities.md](docs/spec/03-boundaries-expression-activities.md)。
- **伴看 TMDB 主演表与架子摘要优先提取演员中文名（`docs/` + `server/`，2026-12-26）**：[tmdb.ts](server/src/extensions/hub/tmdb.ts) 并发补查 `/person/{id}?append_to_response=translations`（6 路/4s/`429` 熔断/缓存），[app.ts](server/src/api/app.ts) `/cast/candidates` 透出 `originalActorName` 并以 `、` 合并别名判重；同步 [docs/API.md](docs/API.md) 与 [07-activity-hub.md](docs/spec/07-activity-hub.md)。
- **伴看 mpv/IINA IPC + 本地内嵌/外挂字幕轨直读（`cowatch/` + `server/`，2026-12-26）**：[youku_helper.swift](cowatch/youku_helper.swift) 与 [subtitle_tracks.ts](server/src/extensions/cinema/cowatch/subtitle_tracks.ts) 落地毫秒级 `time_pos` + 异步 `ffmpeg` 抽轨/外挂 `.srt`/`.ass`/`.vtt` 直读与 `(lastPos, currentPos]` 防剧透区间清扫，图形轨/硬字幕无缝回退 OCR。
- **macOS 输入法与 `AXTree` 稳定化（`app/` + `cowatch/`，2026-12-25–26）**：[MainFlutterWindow.swift](app/macos/Runner/MainFlutterWindow.swift) 新增 `PsyberMacIMEStartEditingGuard` 规避微信输入法首次/切回首字母直上屏；全量替换 `SelectableText` 为 `SelectionArea` + `Text`；`PsyberRootOverlayHost` 收缩 `Overlay.wrap` 并加 `Semantics(container: true)` 修复 `AXTree` 闪退；`MusicController` 拆出 `progressTickNotifier` 局部刷新进度；`youku_helper` AX 过滤跳过 `Psyber`。
- **唱片机体验优化与 Spec 13 Phase 1–2（`docs/` + `prompts/` + `server/` + `app/`，2026-12-25）**：播客频道 `netease_dj_radio:...` 分集展开、主聊天暖纸 `ChatMusicHandoverCard`、私人漫游 FM `excludeIds` 无限续播；SQLite v18 双人音乐解耦与「TA 的」分区、持久化递歌、`music_play`/`music_resident_library`/`music_comments`；macOS/iOS 锁屏与控制中心封面控播；`huashu-chrome` 中文状态条。详情见 `git log` 与 [13-turntable-player-redesign.md](docs/spec/13-turntable-player-redesign.md)。
- **伴看 OCR 降噪、飞牛播放器与 TMDB 原名绑定（`cowatch/` + `server/` + `app/`，2026-12-25）**：倾斜道具字/孤立校徽过滤与韩/日语自动检测；接入「飞牛播放器」AX 提取；`sourceAliases` 原名↔规范 TMDB 永久绑定与年份消歧（`POST /api/v1/activities/cinema/bind`）。
- **前期核心里程碑归档（2026-11-21–12-24，详见 `git log` 与 `docs/`）**：
  - **12-22–24**：客户端冗余文案精简与 `DESIGN.md`；三层 `<runtime_context>` 与自定义 `core/style_anchor.md`；主动唤醒 `userMessageSeq` 竞态修复；「双人窗台」与 `world_webcam`；`tool_search` 全量目录；`PSYBENC1` 云端加密备份与在线暂存恢复；回合内 `ask_user` 盲填；`huashu-chrome` 隔离浏览器 MCP；`dynamicStyleAnchor`；「带这段去聊」与双向批注通知。
  - **12-16–21**：同屋互动 5 项增强与门缝纸条回执；书架三视图/书脊墙与阅读器 5-Tab/划线叠卡/书内检索；Spec 12 Phase 1–2（五生活空间 + 全局双浮层 + 完整唱片机）；iOS 自动续签修复；`door` 五态与 `/urgent`；`cowatch` 去 Python 化、召回 5 项增强、双轨独处脉冲、媒体清理、C2.7 写后复核、`skills/epub-clean`。
  - **11-21–12-15**：Spec 11 多模态分层与 60s 音频回溯；Spec 06/08/09/10（感知脉冲、书桌抽屉、静室壳）；架子 Phase 1a/1b；`gist_pass` 四层梗概、高敏物理隔离、`chat_history`/`event_fts`、Vertex AI 与 OAuth。

### 下一步
- **Spec 13 Phase 3（网易云播客 + Apple `SpeechAnalyzer` 离线转写）**：先在本机做 `apple_speech_helper.swift` 最小验证，再接入播客订阅/分集/双人断点/倍速/±15s 与双层收听。
- **Spec 12 Phase 3（影院独看记录 + 客户端原生拉起视频 App）**及实机观察收口。

## 2. 验证结果
- **三层 `<runtime_context>` 与 `<turn_event>` 7 项优化与 Review 修复验证（2026-12-26）**：
  - `git diff --check` + `cd server && bun run typecheck`：零错误。
  - `cd server && bun test tests/runtime_context_layers.test.ts` 等定向回归及全量 `bun test`：**473/473 pass**（0 fail，7466 断言，71 文件，新增覆盖：伴看结束后残留 `mode="together"` 不误吞进度、`progressMax` 变动刷新 `updated_at`、`renderContextBlock` 用 `changedAt`、>28 字含 `》` 书名按 `itemId` 去重及 `dropped` 不被吞、`formatPrefixDeltaSummary` 模板前缀与一对一配对、首轮报错不锁基线、调试模式切回持久化不回退、非 `cinema` 活动 `wake` 不注 `<style_anchor>`、已有聊天后连续静默唤醒取更近时间算 `gap`、checkpoint `pendingDoorNotes` 脱敏及 `/api/v1/settings` 读写 `persistSessionBaseline`）。
- **伴看 `SCStream` 误杀修复与 Review 收口验证（2026-12-26）**：
  - `swiftc -O cowatch/youku_helper.swift -o cowatch/youku_helper.tmp && mv -f`：零告警原子编译通过；`--daemon` `ping`/`quit` 冒烟返回 `has_sck: true`。
  - 独立 Swift 验证脚本（原样提取 `VisualDiffResult`/`compareImagesVisually`/`sckCooldownSeconds`/`nextSckStallCount`）：10/10 断言通过（含 `+54px` 顶/底/对称 chrome 静态帧精确对齐零误报、真实换镜 `.different`、`>8%` 缩放 `.incomparable`、按冷却推进序列 `[15, 30, 60, 120, 120, 120]` 及超 `300s` 归 1）。
  - `cd server && bun run typecheck`：零错误；`bun test tests/cowatch_core.test.ts tests/cowatch_subtitle_tracks.test.ts`：**22/22 pass**（310 断言，含 `sck_notices`、降级与丢窗后恢复重打日志回归）。
- **工作区 Review 修复验证（2026-12-26）**：
  - `swiftc -O cowatch/youku_helper.swift -o cowatch/youku_helper`：零告警编译通过。
  - `cd server && bun run typecheck`：零错误。
  - `cd server && bun test tests/cowatch_core.test.ts tests/cowatch_subtitle_tracks.test.ts tests/hub_shelf.test.ts tests/cinema_activity.test.ts`：**59/59 pass**（1219 断言）。
  - `cd app && flutter test test/psyber_app_test.dart --plain-name "视频窗口"`：**3/3 pass**（含桥接卡片与活跃会话关窗回归）。
  - `cd app && flutter analyze`（改动文件）：零错误/警告，仅存量 Flutter 3.50.4 `material.dart`/`cupertino.dart` deprecation `info`。
- **前序基线（2026-12-25–26，详见 `git log`）**：`app/` 全量 `flutter test` **191/191 pass**；`server/` 伴看与架子回归全过、IINA `/tmp/cowatch-iina.sock` 与 7.85GB MKV 抽轨（1784 条 / 0.60s）实机通过；`skills/epub-clean/` **5/5 pass**；macOS 微信输入法 `AXTree` 与首字母组字实机通过。
