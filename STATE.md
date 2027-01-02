# Psyber 当前状态

> 快速交接入口，仅记当前快照与决策指针（≤ 30 行，过程见 `git log`，设计见 `docs/`）。
> 最后更新：2027-01-02

## 1. 当前阶段
- **功能主线**：硬功能基本封板（Spec 01–14 主体已落地，最近完成 `<aside>` 心里话隐身念头、伴看动态多格分镜与接力升级、书房双游标防重锁 `v21`）。
- **当前重心**：历史包袱清理与架构整理（Phase 1–5）与 **Spec 15 运行日志与诊断**（Slice 1–4）均已落地，转入 **UI 美化与交互打磨**（参照 [`DESIGN.md`](DESIGN.md)）。

## 2. 活跃待办与阻塞
- **下一重心**：参照 [`DESIGN.md`](DESIGN.md) 推进 UI 美化与交互体验打磨。
- **Spec 15 收尾**：Slice 1–4 已全栈落地并经 3 轮独立审查 `LGTM`（含 `client_diagnostics_buffer`、设置页「运行诊断」、双口径「用量」及 `bun run diag`）；整包 Web 编译待 `api_client.dart` 脱钩 `dart:io`。
- **Spec 14 Slice 3 验收**：已切 `hybrid` + 9 项白名单（排除 `situation:venting`）；待存量 `lessons/` 补齐槽位后跑 `eval:lesson-ab` 与对照回放。
- **Spec 13 Phase 3**：本机验证 `apple_speech_helper.swift` 后接入网易云播客订阅/分集/转写。
- **Spec 12 Phase 3 观察**：在真实优酷/B站/爱奇艺窗口核验独看切集合成与一键拉起体验。

## 3. 关键文档指针
- 北极星与架构：[`docs/CAPABILITIES.md`](docs/CAPABILITIES.md) · [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/MEMORY.md`](docs/MEMORY.md) · [`docs/API.md`](docs/API.md)
- 视觉与交互：[`DESIGN.md`](DESIGN.md) · 执行规程：[`docs/spec/`](docs/spec/)

## 4. 最新验证状态
- **2027-01-02（Spec 15 审查问题修复 #1/#2/#3/#4/#6）**：修复 `logger.ts`/`client_diagnostics_buffer.dart` 带空格私密路径脱敏绕过、`llm/` 4 处 `AbortSignal.timeout` 误判 `aborted`（含 `media_digest` 静默 abort）、`telemetry.ts` 全量 SQL 聚合 + `diagnostics_service.ts` 64 KiB 字节块逆向读日志（byteOffset 续翻）与 Frontmatter/`git` 短 TTL 缓存、`diag.ts` 信号吊销临时设备/透出 `error.code`/只读 WAL 提示，以及 Flutter 设置页请求序列号防竞态与卡片列表全宽左右对齐；服务端 `typecheck` 0 错误、Spec 15 套件 **49/49 pass**，Flutter `analyze` 0 error/warning（95 条既有弃用 info）、`diagnostics_test.dart` **7/7 pass**。
- **2027-01-02（Spec 15 运行日志与诊断全量落地 + 3 轮审查 `LGTM`）**：完成 Slice 1–4（`system.jsonl`、DB `v22` 统计表与 4 个 `llm/` 必填 `purpose`、8 项健康评级/导出脱敏拒出闸门/`bun run diag`、Flutter 跨端缓冲与设置页「运行诊断」/双口径「用量」）；既有全量 `bun test` **641 pass / 3 fail**（仅 3 项既有无关提示词旧断言）、Flutter `test` **264/264 pass**，`~/.psyber/default/logs` 未被写入。
- **2026-12-31（伴看快捷入口精简重构 + 审查修复）**：`app_drawers.dart` / `living_space_pages.dart` 收拢低频开关至「更多」菜单，补齐 OpenList 续看/选集/下一集快捷动作（`openlist_library_sheet.dart` 默认联动）；修复 `res.warning` 静默吞错、路径未命中误回第 1 集与子串匹配短名截胡；`flutter analyze --no-pub` 0 error/warning（仅 94 条既有弃用 info），两套测试 **107/107 pass**。
- **2026-12-31（原生视频直传 90s 默认上限 + 服务端临时 `ffmpeg` 压缩 + 审查修复）**：默认软上限 `90s`（`llm.maxInlineVideoDurationSec`，`1..600`），超 `14 MiB` 临时压缩推理副本；修复 `oauth.ts` / `genesis` 抹掉配置、客户端硬编码 `90s`、`view_media` 缺失 `durationSec` 盲压长视频、双档超时叠加与长时长码率下限过高；`server` `typecheck` 0 错误，两套测试 **15/15 pass**，Spec 11 已同步。
