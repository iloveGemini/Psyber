# Psyber 历史包袱清理与架构整理接力方案

> **状态**：规划定稿（待分批接力执行）
>
> **基准提交**：`7c7b091`（2026-12-29，209 commits，约 23.5 万行生产代码）
>
> **目标**：硬功能基本封板、即将转入 **UI 美化与交互体验打磨** 阶段前，按「**先动少返工**」原则分批清理历史遗留、收拢过渡兼容层、拆分超大文件，让后续改 UI 和维护代码更顺手。

---

## 0. 共识与红线（不改什么）

本方案**不做功能削减**，只做清场、解耦与可维护性治理。以下两项经审视确认为**有意为之的核心资产**：

1. **保留自研娱乐宿主（`hub/`、`music/`、`cinema/`、`space/`）**：外部阅读器、音乐 App 与流媒体均为封闭生态，无法提供正文游标、逐句批注、音频回溯、实时帧级分镜与双游标同步。自研宿主是拿到「第一现场共享语境」的必要前提，不是偏航。
2. **保留精细记忆管线（`recall.ts`、`radar.ts`、`review.ts` 等）**：相比让主模型在对话轮次里多轮 `grep`/`read` 自搜，把确定性过滤、冷热门槛、结构化分块与轻量门控前置到代码中，能显著降低延迟、节省上下文 Token 并提升精准度。后续策略为**封板稳态**——不再堆叠新枚举与新规则，仅在实聊评测发现明确问题时微调参数。

**执行纪律**：
- **纯整理不混需求**：清理与拆分提交中禁止顺手改业务逻辑或 UI 行为。
- **小步可验证**：每完成一个 Task（或一组同主题小项），跑通对应验收命令后独立提交，随时可回滚。
- **零私人信息**：本方案与后续清理代码严禁写入真实人名、私人账号或本机绝对路径。

---

## 1. 总览：为什么按这个顺序推进

按「**风险最低、依赖最少、对后续步骤降噪最大**」排序，避免在拆分大文件时被废弃兼容代码干扰、避免在清理过程中产生重复合并冲突：

| 阶段 | 定位 | 优先级 | 预计返工风险 | 核心收益 |
| :--- | :--- | :--- | :--- | :--- |
| **Phase 1** | Tier 1 零风险清场（死文件、离线评测迁出、文档减负） | P1（随时可做） | 极低 | 立减 3,200+ 行生产目录噪声，消除检索干扰 |
| **Phase 2** | Tier 2 历史兼容层退役（确认无旧数据依赖后逐项移除） | P2（逐项确认） | 低 | 移除过渡期双轨逻辑，简化生命周期与状态机 |
| **Phase 3** | Tier 3 前端热点拆分（服务下一阶段 UI/交互打磨） | P2（UI 大改前） | 低–中 | 解决 11k 行设置页与 5.5k 行阅读器改一处动全身 |
| **Phase 4** | Tier 3 后端超大文件物理拆分（零行为变更） | P3（不急，按需） | 中 | 清晰职责边界，降低后续修 Bug 的上下文开销 |
| **Phase 5** | 顶层契约文档对齐与长期防漂移 | P3（收口） | 极低 | 让 `docs/` 与代码现状一致，减轻每次提交同步税 |

> **依赖关系**：Phase 1 → Phase 2 必须在 Phase 4（拆分 `direct.ts` / `cinema.ts`）**之前**完成，否则会白拆一堆即将删除的兼容分支。Phase 3（前端）与 Phase 2（后端）彼此独立，可穿插推进。

---

## 2. Phase 1 · Tier 1 零风险清场

零生产行为变更，不依赖旧数据目录迁移确认，可一次性做完或分 2 次提交。

- [x] **T1.1 删除废弃旧抽屉模块 `server/src/memory/drawer.ts`（222 行）**
  - **现状**：`server/src/` 内 **0 处引用**，仅 `server/tests/desk_and_drawer.test.ts` 第 9 行 / 第 489 行在构造历史 `.sealed` 迁移测试夹具时使用。
  - **改动**：将测试夹具改为直接调用 `server/src/core/legacy_sealed.ts`（或保留在测试文件内联构造），随后删除 `server/src/memory/drawer.ts`。
  - **注**：若同时确认 Phase 2 的 **T2.1（退役 `.sealed` 迁移链）**，可直接一并删除该迁移用例与 `legacy_sealed.ts`，避免二次修改。
- [x] **T1.2 删除空壳转发文件 `server/src/memory/fts.ts`（7 行）**
  - **现状**：仅 re-export `../core/fts.ts`，唯一引用在 `server/src/memory/index.ts:20`。
  - **改动**：将 `server/src/memory/index.ts:20` 的导入路径改为 `../core/fts.ts`，删除 `server/src/memory/fts.ts`。
- [x] **T1.3 删除废弃美化草稿 `docs/UI-POLISH-BRIEF-20261120.md`**
  - **现状**：已被 `DESIGN.md` 完全替代；唯一引用在 `docs/ROADMAP.md:47`。
  - **改动**：移除 `docs/ROADMAP.md:47` 中的历史草稿括号引用，删除该文件。
- [x] **T1.4 将离线评测模块移出生产源码目录（`server/src/memory/` 立减 3,014 行）**
  - **现状**：以下两文件在 `server/src/` 内 **0 处引用**，仅被 `server/scripts/` 及对应测试调用：
    - `server/src/memory/recall_eval.ts`（1,908 行）→ 仅 `server/scripts/eval_recall_replay.ts:27`
    - `server/src/memory/lesson_slots_eval.ts`（1,106 行）→ 仅 `server/scripts/eval_lesson_slots_gate.ts:17`
  - **改动**：移至 `server/scripts/eval/`，同步更新两个脚本及对应测试的 import 路径。
- [x] **T1.5 `STATE.md` 瘦身（解除提交同步税）**
  - **现状**：虽为 82 行，但单行长达 1,000–3,000 字符（49.7 KB），209 次提交中修改了 168 次，实质已退化为 `git log` 的压缩复本。
  - **改动**：保留 ≤ 30 行精简结构（仅记录：当前阶段、活跃未完成项/阻塞、最近关键决策链接、验证状态），过程历史交给 `git log`；必要时同步收紧 `AGENTS.md` 交接说明。

**Phase 1 验收**：
```bash
cd server && bun run typecheck && bun test
```

---

## 3. Phase 2 · Tier 2 历史兼容层退役

以下各项需先确认**「当前实际在用的数据目录均已完成历史迁移 / 不再依赖旧运行模式」**后再逐项删除。建议每 1–2 项独立提交。

- [ ] **T2.1 退役 `.sealed` 加密抽屉迁移链**
  - **前置确认**：所有在用数据目录的 `private/*.sealed` 已迁移为明文 Markdown（或已归档至 `backups/legacy-sealed/`）。
  - **涉及位置**：
    - 删除 `server/src/core/legacy_sealed.ts`
    - `server/src/extensions/space/service.ts`（约第 455–480 行迁移逻辑、第 2309 行跳过 `.sealed`）
    - `server/src/memory/recall.ts`（约第 1522 行拦截 `.sealed` 路径正则）
    - `server/src/extensions/bash.ts`（约第 79 行 `.sealed` 规则文案与正则）
    - `server/tests/desk_and_drawer.test.ts` 中对应的迁移测试用例
- [ ] **T2.2 清理旧工具名与旧目录兼容别名**
  - **前置确认**：不再需要在聊天手账中特殊兼容 2026-12-09 前的老 `drawer_read`/`drawer_write` 与 `call_tool` 事件名；所有数据目录已完成 `workspace/` → `desk/` 迁移。
  - **涉及位置**：
    - `drawer_read` / `drawer_write`：`server/src/engine/direct.ts`（约第 340–341、415–416、661–662 行）
    - `call_tool` 别名：`server/src/engine/direct.ts`（约第 2208、2297、2331 行）、`server/src/engine/tool_result_folding.ts`（约第 149 行）、`server/src/memory/lesson_lifecycle.ts`（约第 134 行）
    - `workspace/` 旧目录回退：`server/src/extensions/bash.ts`（约第 263 行）及 `app/lib/features/settings/settings_panel.dart`（约第 3421 行占位提示文本）
- [ ] **T2.3 清理已删除槽位与过渡配置分支**
  - **前置确认**：配置文件中已不再使用 `slots.reranker` 及 `recall.lessons.deliveryMode = "legacy_dynamic"`。
  - **涉及位置**：
    - `reranker` 清洗逻辑：`server/src/api/admin_routes.ts`（约第 187、1976、2073 行）
    - `legacy_dynamic` 分支：`server/src/core/config.ts`（约第 72、89、258 行）、`server/src/memory/recall.ts`（约第 779 行）、`server/src/api/admin_routes.ts`（约第 761–763 行）及 `server/tests/spec14_slice2.test.ts` 对应断言
- [ ] **T2.4 退役 `cinema.ts` 中的外部子进程托管双轨层**
  - **前置确认**：已全面使用进程内 TS `InProcessCoWatchBridge`，不再外挂独立外部 HTTP/Python Bridge 进程。
  - **涉及位置**：`server/src/extensions/cinema.ts` 中的 `managedProc`、`CinemaManagedProcess`、`CinemaProcessSpawner`、`defaultSpawnProcess`、`terminateManagedProcOnly` 以及相关外部启停/轮询分支。
  - **收益**：消除新旧 bridge/managedProc 交错的竞态状态机，为 Phase 4 拆分 `cinema.ts` 大幅减负。
- [ ] **T2.5 收敛历史 `status` 枚举（`faded` / `resolved` / `archived` → `warmth: cold`）**
  - **前置确认**：跑一遍只读扫描，确认在用 `memory/` 目录下的 Markdown frontmatter 中已无 `faded` / `resolved` / `archived` 状态值（或提供一次性批处理脚本归一）。
  - **涉及位置**：`server/src/memory/radar.ts`、`server/src/memory/recall.ts` 中的历史状态过滤条件（统一收口为 `status: active | disputed | obsolete` + `warmth: warm | cold`）。
- [ ] **T2.6 （可选）`cowatch/youku_helper.swift` 重命名去原型味**
  - **现状**：早已演化为通用 macOS `SCStream`/OCR/mpv 采集守护进程，文件名仍沿用早期原型名。
  - **改动**：低优先级，仅在下次动到采集端代码时顺手重命名为 `cowatch_helper.swift` 并同步 `in_process_bridge.ts` / 文档与 `.gitignore` 编译产物规则。

**Phase 2 验收**：
```bash
cd server && bun run typecheck && bun test
cd app && flutter analyze --no-pub && flutter test --no-pub
```

---

## 4. Phase 3 · Tier 3 前端热点拆分（服务下一阶段 UI 打磨）

进入 UI 美化与交互打磨阶段后，**改哪页拆哪页**即可，不必一口气停工重构全端。以下是体量最大、最影响后续迭代手感的 4 个文件：

- [ ] **T3.1 拆分 `app/lib/features/settings/settings_panel.dart`（11,382 行，全库第 1 大文件）**
  - **建议切片**：先拆壳与共享表单组件，再按设置分类拆出独立子页到 `app/lib/features/settings/sections/`（如 `models_section.dart`、`memory_recall_section.dart`、`perception_pulse_section.dart`、`cinema_hub_section.dart`、`mcp_tools_section.dart`、`space_backup_section.dart`、`appearance_section.dart`）。
  - **附加收益**：明确区分「日常外观/体验设置」与「低频高级/实验调试开关」，后续调设置页 UI 与交互会非常清爽。
- [ ] **T3.2 拆分 `app/lib/features/hub/book_reader_page.dart`（5,562 行）**
  - **建议切片**：抽离 `reader_overlay_chrome.dart`（顶底浮栏与设置弹层）、`reader_toc_search.dart`（目录树与书内检索）、`reader_annotations.dart`（划线/批注/脚注弹窗）、`reader_chapter_view.dart`（正文排版与滚动引擎）。
- [ ] **T3.3 拆分 `app/lib/core/state/app_controller.dart`（4,531 行）**
  - **建议切片**：保持对外 `AppController` 门面不变，按领域拆分为 `part` 或委托控制器（聊天流/SSE、活动与观影、音乐与播客、空间书桌/抽屉、设置与配对）。
- [ ] **T3.4 按需拆分 `app/lib/core/models/models.dart`（7,306 行）与 `app/lib/core/network/api_client.dart`（5,492 行）**
  - **策略**：低优先级；仅在某个模块改动频繁时，用 `part` 或按域文件（`hub_models.dart`、`music_models.dart`、`space_models.dart`、`perception_models.dart`）渐进拆出。

**Phase 3 验收**：
```bash
cd app && flutter analyze --no-pub && flutter test --no-pub
```

---

## 5. Phase 4 · Tier 3 后端超大文件物理拆分（零行为变更）

> 严格要求：**在 Phase 2 清理完成后执行**，纯文件/函数搬迁与职责切片，不改任何 API、Prompt 或数据库语义。

- [ ] **T4.1 拆分 `server/src/engine/direct.ts`（6,104 行）**
  - **目标边界**：
    - `context_assembler.ts`：Static Prefix、3 层 `runtime_context` 渲染与差分摘要
    - `turn_helpers.ts`：`<aside>` / `[sticker:id]` 文本处理、工具动作文案映射、静默判定
    - `rollover.ts`：换段协调与 `<continuity>` 冻结
    - `direct.ts`：保留薄编排层 `DirectEngine`（主对话回合、审批挂起、Wake 调度入口）
- [ ] **T4.2 拆分 `server/src/extensions/hub/service.ts`（7,608 行）**
  - **目标边界**：按资源域拆分 `hub_screen_service.ts`（影视/TMDB/OpenList 导入与合并）、`hub_book_service.ts`（书房/双游标/批注重锚）、`hub_music_service.ts`（音乐条目归档），由 `service.ts` 统一组合导出。
- [ ] **T4.3 拆分 `server/src/extensions/cinema.ts`（5,538 行，完成 T2.4 后再做）**
  - **目标边界**：将路由注册、快照/接力状态机、观影会话持久化拆出，避免单文件耦合协议与生命周期。
- [ ] **T4.4 瘦身 `server/src/index.ts`（4,206 行）**
  - **目标边界**：抽离 `bootstrap.ts`（依赖组装与启动）与 `schedulers.ts`（心跳/脉冲/备份/感知定时任务注册），让 `index.ts` 退回清晰可读的入口文件。

**Phase 4 验收**：
```bash
cd server && bun run typecheck && bun test
```

---

## 6. Phase 5 · 顶层契约文档对齐与长期防漂移

目前顶层契约相对代码存在不同程度滞后（`CAPABILITIES.md` / `ARCHITECTURE.md` 停在 `2026-12-09`，`MEMORY.md` 停在 `2026-12-07`，`API.md` / `ROADMAP.md` 停在 `2026-12-17`）。

- [ ] **T5.1 统一校准顶层契约中的「规划 → 已落地」表述**
  - `docs/CAPABILITIES.md`：同步 Spec 09/10/11/12/13/14 现状及「自研宿主 + 精细记忆管线」的定位说明。
  - `docs/ARCHITECTURE.md`：移除已完成的 Spec 09“规划”字样，同步 `extensions/hub/`、`music/`、`space/`、`cinema/cowatch/` 的真实目录与职责。
  - `docs/MEMORY.md`：同步 Spec 14（经验卡生命周期/槽位、`verbatim` 原话召回、已移除 `reranker`/RRF）。
  - `docs/API.md` 与 `docs/ROADMAP.md`：收口已落地条目，移除已删除草稿引用。
- [ ] **T5.2 明确长期文档分工**
  - **顶层文档**只守「架构不变量」（原则、真相源、单向依赖、Non-Goals），不逐条抄写细枝末节的参数变化。
  - **`STATE.md`** 只留 ≤ 30 行当前快照，彻底告别流水账。

---

## 7. 接力执行建议（每次怎么开工）

每次有空闲想顺手清一点时，直接挑**一个未勾选 Task**执行：
1. 在当前分支确认工作区干净（`git status`）。
2. 只做该 Task 范围内的改动，不跨项发散。
3. 跑通对应 Phase 的验收命令。
4. 勾选本文件中对应 `- [x]`，在 `STATE.md` 记一行（不堆长段过程），提交一次独立 commit。
