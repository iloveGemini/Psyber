# Psyber 当前状态

> 快速交接入口，仅记当前快照与决策指针（≤ 30 行，过程见 `git log`，设计见 `docs/`）。
> 最后更新：2026-12-30

## 1. 当前阶段
- **功能主线**：硬功能基本封板（Spec 01–14 主体已落地，最近完成 `<aside>` 心里话隐身念头、伴看动态多格分镜与接力升级、书房双游标防重锁 `v21`）。
- **当前重心**：按 [`docs/CLEANUP-AND-REFACTOR-PLAN.md`](docs/CLEANUP-AND-REFACTOR-PLAN.md) 分批清理历史包袱，随后转入 UI 美化与交互打磨（参照 [`DESIGN.md`](DESIGN.md)）。
- **清理进度**：Phase 1（Tier 1 零风险清场 T1.1–T1.5）已完成；Phase 2–5 待按序接力。

## 2. 活跃待办与阻塞
- **清理接力**：确认在用数据目录无旧依赖后推进 [`CLEANUP-AND-REFACTOR-PLAN.md`](docs/CLEANUP-AND-REFACTOR-PLAN.md) Phase 2（退役 `.sealed` 迁移链、旧工具/目录别名、过渡配置及伴看外部子进程双轨层）。
- **Spec 14 Slice 3 验收**：已切 `hybrid` + 9 项白名单（排除 `situation:venting`）；待存量 `lessons/` 补齐槽位后跑 `eval:lesson-ab` 与对照回放。
- **Spec 13 Phase 3**：本机验证 `apple_speech_helper.swift` 后接入网易云播客订阅/分集/转写。
- **Spec 12 Phase 3 观察**：在真实优酷/B站/爱奇艺窗口核验独看切集合成与一键拉起体验。

## 3. 关键文档指针
- 北极星与架构：[`docs/CAPABILITIES.md`](docs/CAPABILITIES.md) · [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/MEMORY.md`](docs/MEMORY.md) · [`docs/API.md`](docs/API.md)
- 视觉与交互：[`DESIGN.md`](DESIGN.md) · 执行规程：[`docs/spec/`](docs/spec/) · 整理方案：[`docs/CLEANUP-AND-REFACTOR-PLAN.md`](docs/CLEANUP-AND-REFACTOR-PLAN.md)

## 4. 最新验证状态
- **2026-12-30（Phase 1 零风险清场）**：`cd server && bun run typecheck` **零错误**；全量 `bun test` **593/596 pass**（82 文件，9400 断言；3 项失败均为既有存量提示词版本/评测提示断言：`spec14_slice1`、`pulse_wake_gate`、`retract_share_urgent_status`）；本次改动关联套件全部通过。
