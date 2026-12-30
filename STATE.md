# Psyber 当前状态

> 快速交接入口，仅记当前快照与决策指针（≤ 30 行，过程见 `git log`，设计见 `docs/`）。
> 最后更新：2026-12-30

## 1. 当前阶段
- **功能主线**：硬功能基本封板（Spec 01–14 主体已落地，最近完成 `<aside>` 心里话隐身念头、伴看动态多格分镜与接力升级、书房双游标防重锁 `v21`）。
- **当前重心**：按 [`docs/CLEANUP-AND-REFACTOR-PLAN.md`](docs/CLEANUP-AND-REFACTOR-PLAN.md) 分批清理历史包袱，随后转入 UI 美化与交互打磨（参照 [`DESIGN.md`](DESIGN.md)）。
- **清理进度**：Phase 1（T1.1–T1.5）、Phase 2（T2.1–T2.6）与 Phase 3 核心项（T3.1–T3.3：设置页/阅读器/AppController 无损 `part` 拆分；T3.4 按需留置）已完成。

## 2. 活跃待办与阻塞
- **清理接力**：Phase 3 核心热点拆分已收口；按 [`CLEANUP-AND-REFACTOR-PLAN.md`](docs/CLEANUP-AND-REFACTOR-PLAN.md) 下一步可进入 Phase 4（后端超大文件拆分）、Phase 5（契约文档对齐）或直接启动 UI 美化打磨。
- **Spec 14 Slice 3 验收**：已切 `hybrid` + 9 项白名单（排除 `situation:venting`）；待存量 `lessons/` 补齐槽位后跑 `eval:lesson-ab` 与对照回放。
- **Spec 13 Phase 3**：本机验证 `apple_speech_helper.swift` 后接入网易云播客订阅/分集/转写。
- **Spec 12 Phase 3 观察**：在真实优酷/B站/爱奇艺窗口核验独看切集合成与一键拉起体验。

## 3. 关键文档指针
- 北极星与架构：[`docs/CAPABILITIES.md`](docs/CAPABILITIES.md) · [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/MEMORY.md`](docs/MEMORY.md) · [`docs/API.md`](docs/API.md)
- 视觉与交互：[`DESIGN.md`](DESIGN.md) · 执行规程：[`docs/spec/`](docs/spec/) · 整理方案：[`docs/CLEANUP-AND-REFACTOR-PLAN.md`](docs/CLEANUP-AND-REFACTOR-PLAN.md)

## 4. 最新验证状态
- **2026-12-30（Phase 3 T3.1–T3.3 前端热点拆分）**：`app` 全量 `dart analyze lib/ test/` 0 error / 0 warning（纯物理 `part` 拆分，零行为变更；沙盒受限于 Flutter SDK 只读 `lockfile`，`flutter test --no-pub` 需在本机终端补充运行）。
- **2026-12-30（Phase 2 T2.6 `cowatch_helper` 重命名）**：`swiftc -O cowatch/cowatch_helper.swift -o cowatch/cowatch_helper` 通过；`server` `typecheck` 零错误，`cowatch_core.test.ts` 16/16 pass，全量 `bun test` 591/594 pass（仅余 3 项既有基线失败）。
