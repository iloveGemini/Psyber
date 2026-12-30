# Psyber 当前状态

> 快速交接入口，仅记当前快照与决策指针（≤ 30 行，过程见 `git log`，设计见 `docs/`）。
> 最后更新：2026-12-30

## 1. 当前阶段
- **功能主线**：硬功能基本封板（Spec 01–14 主体已落地，最近完成 `<aside>` 心里话隐身念头、伴看动态多格分镜与接力升级、书房双游标防重锁 `v21`）。
- **当前重心**：按 [`docs/CLEANUP-AND-REFACTOR-PLAN.md`](docs/CLEANUP-AND-REFACTOR-PLAN.md) 分批清理历史包袱，随后转入 UI 美化与交互打磨（参照 [`DESIGN.md`](DESIGN.md)）。
- **清理进度**：Phase 1（T1.1–T1.5）与 Phase 2（T2.1–T2.6，含 `cowatch_helper.swift` 重命名）已全部完成。

## 2. 活跃待办与阻塞
- **清理接力**：Phase 2 已全部收口；按 [`CLEANUP-AND-REFACTOR-PLAN.md`](docs/CLEANUP-AND-REFACTOR-PLAN.md) 下一步可进入 Phase 3（前端热点拆分，服务 UI 美化与交互打磨）或 Phase 4。
- **Spec 14 Slice 3 验收**：已切 `hybrid` + 9 项白名单（排除 `situation:venting`）；待存量 `lessons/` 补齐槽位后跑 `eval:lesson-ab` 与对照回放。
- **Spec 13 Phase 3**：本机验证 `apple_speech_helper.swift` 后接入网易云播客订阅/分集/转写。
- **Spec 12 Phase 3 观察**：在真实优酷/B站/爱奇艺窗口核验独看切集合成与一键拉起体验。

## 3. 关键文档指针
- 北极星与架构：[`docs/CAPABILITIES.md`](docs/CAPABILITIES.md) · [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/MEMORY.md`](docs/MEMORY.md) · [`docs/API.md`](docs/API.md)
- 视觉与交互：[`DESIGN.md`](DESIGN.md) · 执行规程：[`docs/spec/`](docs/spec/) · 整理方案：[`docs/CLEANUP-AND-REFACTOR-PLAN.md`](docs/CLEANUP-AND-REFACTOR-PLAN.md)

## 4. 最新验证状态
- **2026-12-30（Phase 2 T2.6 `cowatch_helper` 重命名）**：`swiftc -O cowatch/cowatch_helper.swift -o cowatch/cowatch_helper` 编译通过；`server` `typecheck` 零错误，`cowatch_core.test.ts` 16/16 pass，全量 `bun test` 591/594 pass（仅余 3 项既有基线失败）；`app/` 无改动。
- **2026-12-30（Phase 2 T2.4b + T2.5 及 review 收口）**：`server` `typecheck` 零错误；收口后 8 个记忆/召回套件 51/51 pass、`hub_shelf` 20/20 pass（408 断言）；`app` `flutter analyze --no-pub` 0 error/warning（94 条 SDK 弃用 info），关联 3 套件 111/111 pass（全量另有既有溢出 `music_now_playing_page.dart:951`）。
