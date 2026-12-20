# Psyber 当前状态

> 开发交接用，不替代 `docs/` 中的架构与契约；全文保持精简（≲ 100 行）。
> 最后更新：2026-12-20（书房阅读器 EPUB 目录树解耦与同文件 `#fragment` 跳转、短插页自动合并、批注按原文引用无损重锚落地；后端 383/383、客户端 159/159 全绿）。

## 1. 当前阶段：Spec 12 生活化空间重构（Phase 1/2 已验收，书房阅读器一、二步优化完成）

### 已完成
- **修复 iOS 自动续签复用旧描述文件（`app/scripts/` + `docs/howto/ios-auto-resign.md`，2026-12-20）**：`ios_resign.sh` 改为按描述文件真实到期日判定续签与提醒（默认剩余 ≤ 2 天续签、≤ 1 天提醒，支持 `IOS_RENEW_BEFORE_DAYS` 与 `--renew`），临期或 `--renew` 时先备份移走匹配 `Runner` 的旧 Xcode 自动管理 `.mobileprovision` 再调 `xcodebuild -allowProvisioningUpdates`（失败自动还原），校验到期时间往后顺延后才推进 `last_success_at`（日常 `run-now` 仅推包不打乱续签记录）；`ios_resign_schedule.sh run-now` 透传 `--renew`/`--dry-run`。9 个模拟场景全过，实机已真续签至 `2026-12-27 16:34`。
- **书房阅读器交互优化 · 第一、二步（`server/` + `app/`，2026-12-20）**：
  - **第一步（移动端「上轻下重」5-Tab 底座）**：精简移动端顶栏，底部新增 `目录 / 批注 / 进度 / 主题 / 排版` 5-Tab 统一面板（含 3×2 纸张主题色卡、低矮排版面板、可拖进度条与同轨 TA 进度点、跨章「返回原进度」胶囊、目录「去底部/回当前章」、批注概览卡及全局浮层避让）。
  - **第二步（可点划线批注叠卡 + 书内全文检索「搜本书」）**：
    - **划线批注浮层叠卡**：正文带批注下划线与行内批注卡均支持点击弹出居中浮层卡片栈（顶卡呈现装饰引号、划线原文、章节段落与 4 动作栏 `复制 / 写批注 / 摘录 / 带这段去聊`，下方逐张堆叠双方批注且防剧透批注可原地拆阅，底部圆形 `×` 关闭）；通过 `_InteractiveParagraphText` 安全托管 `TapGestureRecognizer` 生命周期。
    - **书内关键词检索**：后端新增 `HubService.searchBook` 与 `GET /api/v1/hub/items/:id/book/search`（跳过插图占位、归一化换行并返回高亮上下文片段）；客户端在移动端目录面板与桌面端目录弹窗顶部统一接入 `搜本书 | 目录` 分段胶囊，展示总命中数与关键词高亮片段，点击结果直跳对应章段并联动弹出「返回原进度」胶囊。
  - **审查加固与组件拆分（2026-12-20）**：补录 [docs/spec/07-activity-hub.md](docs/spec/07-activity-hub.md) `GET /api/v1/hub/items/:id/book/search` 契约；`HubService.searchBook` 改为流式 `iterate()`、`parseBookImageToken` 精确跳过插图、200 字上限、Unicode 大小写不敏感正则按不重叠次数计数并做 UTF-16 代理对边界保护；修复划线叠卡串入同段其他划线/跨段短词批注与原地拆阅无引文批注消失 bug、划词态轻点误弹、插图回退显示原始占位符、搜索防抖未取消与 `InteractiveParagraphText` 重绘重建手势器；补齐同章搜书跳段记录、失败切章不误弹、回原章自动消胶囊、单章进度条拖拽；窄屏/大字号「行距/字距」自适应及底部面板可滚动兜底；`ReaderOverlayState.returnOriginVisible` 抬高窄屏悬浮气泡避让胶囊；拆出 `reader_palette.dart` 与 `reader_panels.dart` 统一桌面/移动端主题、排版、批注列表与弹窗（`ReaderPrefsMutator` 防同帧连点旧快照覆盖），`book_reader_page.dart` 精简约 1,400 行（6432 → 5034）。
  - **目录树解耦、短插页合并与批注按引文无损重锚（2026-12-20）**：`book_parser.ts` 在剥离标签前记录元素 `id -> paraIndex`、保留同文件 `#fragment` 完整层级目录树 `tocEntries`（如「第一部」下的「一」），并在含目录的 EPUB 中将未收录且无 `h1–h3` 的短插页（< 350 字，如献词/题词页）并入前一章；`service.ts` 持久化并下发 `tocEntries`，写入书房批注时按 `quote_text` 自动吸附同章真实段落，`reindexBook` 按 `quote_text`/插图 hash 事务重锚旧批注；`book_reader_page.dart` 目录按 `tocEntries` 缩进折叠并支持同章跳段（去除已划线解锁批注的段下胶囊并去重重复章标题）。
  - **测试覆盖**：后端 `hub_book_and_reading.test.ts` 14/14、全量 **383/383 pass**（6148 断言）；客户端 `hub_book_reader_test.dart` 24/24、`dart analyze` 0 问题、全量 **159/159 pass**。
- **Spec 12 Phase 2 · 全局悬浮对话气泡 + 根级双浮层 + 完整唱片机播控台 & 审查加固（`app/`，2026-12-20）**：
  - **根级双浮层宿主（`MaterialApp.builder` + `Overlay.wrap` + `PsyberRootNavigatorObserver`）**：新增 `app/lib/features/shell/root_overlay_host.dart`（`PsyberRootOverlayHost`/`PsyberRootNavigatorObserver`）与 `app/lib/features/chat/widgets/chat_float_bubble.dart`（`ChatFloatBubble`），在 `app/lib/main.dart` 统一挂载全局 `MusicMiniCapsule` 与 `ChatFloatBubble`；通过 `Overlay.wrap` 提供合法 `Overlay` 祖先并保持 `Stack` 树结构恒定，模态弹窗/灯箱打开时自动退让（`MusicMiniCapsule` 保留拖拽位与 `navigatorKey` 菜单上下文），移除 `RoomShell`/`ChatPage`/`BookReaderPage` 3 处重复挂载。
  - **全局悬浮对话气泡与交互加固**：`AppController` 新增 `activeRoomSpaceNotifier`、`navigateToSpaceRequestNotifier`、`readerOverlayNotifier`、`chatDraftNotifier`、`floatChatExpandedNotifier`、`floatChatUnreadCountNotifier`（统一补 `_disposed` 守卫；阅读无伴读栏时正常计未读）；`media_actions.dart` 新增 `psyberFullscreenLightboxCountNotifier` / `runWithPsyberLightboxOverlay`；气泡在主对话页、配对/创世页、灯箱、模态弹窗与宽屏阅读器右侧栏展开时自动隐藏（移动端弹抽屉同步隐藏气泡，阅读器压栈手账详情页临时暂停 `ReaderOverlayState`，`⇧⌘M` 同步 `activeRoomSpace`）；过滤 `hub.note.opened`/系统通知/`cinema_relay`/`wake_trigger`，补齐中文 IME composing 回车保护、发送失败回填原文+错误条与近底跟随滚动。
  - **唱片抽屉直达入口与完整唱片机内联播控台**：`MusicDrawerSheet` 顶栏新增「打开唱片机」（支持 `showOpenTurntable` 在唱片机页内隐藏，并修复漫游+已登录态 2.1px 溢出）；`ShelfPage` 抽出共享搜索/筛选布局支持 `scrollableHeader`；`TurntablePage` 升级为完整内联播控台（封面/进度拖拽/循环/切歌/停止、网易云条件红心与音质、雨声/微风/咖啡馆白噪音、可展开 LRC 歌词点击跳转、可展开队列点击切歌与曲库抽屉入口）。
  - **测试覆盖**：更新 `app/test/hub_book_reader_test.dart`，新增 `app/test/living_spaces_phase2_test.dart`（含审查回归用例）。
- **Spec 12 Phase 1 · 五生活空间导航 + 直达消费 + 最近活动（`docs/` + `server/` + `app/`，2026-12-20）**：
  - 后端同步 [docs/API.md](docs/API.md)，`HubService.getUnseenSummary()` 与 `GET /api/v1/space/unseen` 返回 `bookUnseen`/`musicUnseen`/`screenUnseen`（保留 `hubCount`），`GET /api/v1/hub/items/:id/book/toc`（非 `?peek=1`）自动消红点；补齐 `server/tests/wake_unseen_and_links.test.ts`。
  - 客户端 `RoomNavDestination`/`RoomShell`/`SpaceHubPage`/`DeskPage`/`DrawerPage` 升级为 `对话 / 书桌（桌面·我的抽屉·TA的抽屉·星图）/ 书架 / 唱片机 / 影院` 五空间并按品类挂未看角标；新增 `living_space_pages.dart`（电子书点击直进 `BookReaderPage` + 顶栏 `reader_book_detail_button` 回手账闭环、单曲点击直播、剧集 `+1 集` 快捷记进度）；右上角 Popover 与右抽屉升级为「最近活动」（含「最近在读」直进阅读器）；新增 `app/test/living_spaces_phase1_test.dart`。
- **修复 `hub.note.opened` 拆阅回执误入聊天框（`server/` + `app/`，2026-12-20）**：`EventStore.listHistory` 排除 `hub.note.opened`（仅保留给 `<events_notice>` 与 Pulse），Flutter `TimelineItem.isHubNoteOpened`、`ChatPage` 与 `ChatFloatBubble` 同步过滤；补齐前后端回归用例。
- **`door` 冷静期/告别五态、`/urgent`、媒体保存私藏与客户端精简（`server/` + `app/` + `prompts/` + `docs/`，2026-12-19）**：开放 `cooling_off` 与 24–72h 时间锁 `departed`（写 `DEPARTED.md`、挡写返 `410`）及 `/urgent`；统一 `media_actions.dart` + macOS/iOS 原生下载/复制/视频私藏与 Mem-mcp 设置卡；移动端顶栏收敛门态色点、模型/思考迁入头像浮窗、修复手机端软键盘与加载更早消息滚动补偿。
- **书房阅读体验、Spec 07/09 感知闭环与未分类应用发现（2026-12-17–18）**：书房宽屏常驻顶栏/移动页眉页脚/中文排版主题与 iOS 系统字体加载、按字数加权进度、上下标/插图/脚注与无感连章；`HubService` `<activity_hub>` 线索与拆阅回执、`SpaceService` 书桌 `desk:user_touched` 与抽屉新露标题感知；桌面未分类应用发现与 `perception.desk.appCategories` 自定义映射。
- **`cowatch` 彻底去 Python 化、召回 5 项增强与独处脉冲/贴纸/媒体清理/写后复核（2026-12-16–17）**：纯 TS `server/src/extensions/cinema/cowatch/` 直连 `youku_helper --daemon`、Map-Reduce 全量剧情合成与跨场次合并；召回时间词过滤/三层停用词/专名直通/`recall_logs`/`recall_mistakes` 与 RRF 调优；双轨独处脉冲（含深夜/跨轨冷却与桌面离开冷却）、`schedule.addAlarm`、`core/open.md` 与端内活动感知；32 张贴纸 `description`；Mark-and-Sweep `media/` 分级自动清理；C2.7 非阻塞写后独立复核（阶段 B/C）与 `extensions/` 反向依赖解耦；EPUB 清洗器 `skills/epub-clean` P0–P2 加固。
- **早期阶段归档（2026-11-21–12-15，详情见 `git log`）**：
  - **12-14–15**：Spec 11 多模态三层能力分层/探针/原生视频双路线、伴看 60s 音频回溯与音乐片段回溯、桌面系统音频截取、共享空间未看与正文可点链接、音乐播放器封面/歌单网格/无限漫游、音乐架子 Phase 1b、Spec 10 静室空间壳与 `/command`、午夜后晚睡窗逻辑日与触发/推送暂缓重试。
  - **12-01–11**：macOS 全屏伴看、Google 原生生图、共享书桌与双向抽屉（Spec 09）、架子 Phase 1a、记忆冷热/有效性双维与分块检索、iOS 无线续签、Spec 06/08 感知脉冲与迷你唱片胶囊、Vertex AI 与 OAuth。
  - **11-21–30**：`gist_pass` 四层梗概、高敏物理隔离、`chat_history`/`event_fts`、凭证脱敏、快脑体检雷达与 1 跳双链召回。

### 下一步
- **Spec 12 Phase 3（影院独看记录 + 客户端原生拉起视频 App）**：`youku_helper.swift` 采集 `bundle_id` 写 `watchSource`、`cinema` 解耦 `watchMode: "solo" | "together"` 6 条隔离与 Pulse 不唤醒护栏，及 macOS `NSWorkspace` 原生拉起视频 App。
- **实机观察与收口**：在 `~/.psyber/test/gist-trial` 跑一轮 `bedtime` 对比月梗概滚动；按 [docs/spec/09-desk-and-drawer.md](docs/spec/09-desk-and-drawer.md) 实机试用书桌、双向抽屉与时间胶囊；低优先级收口 `0600` 凭证盲填及 [UI 优化清单](docs/UI-POLISH-BRIEF-20261120.md) 尾项。

## 2. 验证结果
- **`server/`（2026-12-20）**：`bun run typecheck` 零错误；全量 `bun test` **383/383 pass**（64 个文件，6148 断言）。
- **`app/`（2026-12-20）**：`dart analyze` 零问题；全量 `flutter test --no-pub` **159/159 pass**。
- **`cowatch/`（2026-12-17）**：纯 TS 直连原生 `youku_helper.swift`（`swiftc -O` 编译通过，守护进程实机联通）。
- **`skills/epub-clean/`（2026-12-16）**：零依赖合成回归 **5/5 pass**。
