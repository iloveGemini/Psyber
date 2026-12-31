# Psyber 当前状态

> 快速交接入口，仅记当前快照与决策指针（≤ 30 行，过程见 `git log`，设计见 `docs/`）。
> 最后更新：2026-12-31

## 1. 当前阶段
- **功能主线**：硬功能基本封板（Spec 01–14 主体已落地，最近完成 `<aside>` 心里话隐身念头、伴看动态多格分镜与接力升级、书房双游标防重锁 `v21`）。
- **当前重心**：历史包袱清理与架构整理（[`docs/CLEANUP-AND-REFACTOR-PLAN.md`](docs/CLEANUP-AND-REFACTOR-PLAN.md) Phase 1–5 全部完成）已全量收口，正式转入 **UI 美化与交互打磨**（参照 [`DESIGN.md`](DESIGN.md)）。
- **清理进度**：Phase 1（T1.1–T1.5）、Phase 2（T2.1–T2.6）、Phase 3（T3.1–T3.4）、Phase 4（T4.1–T4.5）与 Phase 5（T5.1–T5.2）全部完成。

## 2. 活跃待办与阻塞
- **下一重心**：参照 [`DESIGN.md`](DESIGN.md) 推进 UI 美化与交互体验打磨。
- **Spec 14 Slice 3 验收**：已切 `hybrid` + 9 项白名单（排除 `situation:venting`）；待存量 `lessons/` 补齐槽位后跑 `eval:lesson-ab` 与对照回放。
- **Spec 13 Phase 3**：本机验证 `apple_speech_helper.swift` 后接入网易云播客订阅/分集/转写。
- **Spec 12 Phase 3 观察**：在真实优酷/B站/爱奇艺窗口核验独看切集合成与一键拉起体验。

## 3. 关键文档指针
- 北极星与架构：[`docs/CAPABILITIES.md`](docs/CAPABILITIES.md) · [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/MEMORY.md`](docs/MEMORY.md) · [`docs/API.md`](docs/API.md)
- 视觉与交互：[`DESIGN.md`](DESIGN.md) · 执行规程：[`docs/spec/`](docs/spec/) · 整理方案：[`docs/CLEANUP-AND-REFACTOR-PLAN.md`](docs/CLEANUP-AND-REFACTOR-PLAN.md)

## 4. 最新验证状态
- **2026-12-31（原生视频直传 90s 默认上限 + 服务端临时 `ffmpeg` 压缩 + 审查修复）**：默认软上限 `90s`（`llm.maxInlineVideoDurationSec`，`1..600`），超 `14 MiB` 临时压缩推理副本；修复 `oauth.ts` / `genesis` 抹掉配置、客户端硬编码 `90s`、`view_media` 缺失 `durationSec` 盲压长视频、双档超时叠加与长时长码率下限过高；`server` `typecheck` 0 错误，两套测试 **15/15 pass**，Spec 11 已同步。
- **2026-12-30（伴生隔离 Chrome 锁屏/无头支持）**：`McpCompanionChromeConfig` 新增可选 `headless?: boolean`（默认 `false`，`true` 时传 `--headless=new`），启动参数补齐 `--disable-backgrounding-occluded-windows` 与 `--disable-renderer-backgrounding`，同步更新 `docs/howto/chrome-browsing-mcp.md`；`server` `typecheck` 0 错误，`tests/mcp_bridge.test.ts` **16/16 pass**，macOS 锁屏/熄屏端到端实测 `read_text`、`screenshot`（**37ms**）与自动回收均通过（`lockLeft: false`）。
- **2026-12-30（伴看节奏调优与别名重绑修复）**：`[SILENT]` 改为 `90s → 完整冷却` 阶梯退避，`relayGridFrames` 默认升至 `12`（含设置弹窗提示）并补 `< 90s && < 15 句` 防碎片化门禁；修复 `cast/import` 与 `engine.importCharacters` 误劫持无关活跃剧名，补齐 `cinema.ts` 传递改写、占位标题过滤与 `bindDramaAlias` 边界；`server` `typecheck` 0 错误，三组测试 **63/63 pass**，`cinema_section.dart` `flutter analyze` 0 问题。
