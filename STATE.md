# Psyber 当前状态

> 开发交接用，不替代 `docs/` 中的架构与契约；过程见 `git log`，全文保持精简（≲ 100 行，无超长单行）。
> 最后更新：2026-12-28（完成工作区代码 review 修复：`bun run typecheck` 清零、wake 静默判定/流式前缀收敛、`recall.ts` 白名单与 `runCatalogScan` 上限对齐、`admin_routes.ts` 复用枚举真相源，验证见 §2）。

## 1. 当前阶段
Spec 14 Slice 1–3 与 Spec 13 Phase 4 已落地，§3.3 实模枚举验收（9/10 达标，排除 `situation:venting`）与 100 轮回放隔离验收已通过，部署配置已切 `hybrid` + 9 项白名单；待 `lessons/` 改写补齐槽位后跑 `eval:lesson-ab` 与 `lesson_pin` 对照验收，随后推进 Spec 14 Slice 4 与 Spec 13 Phase 3。

### 已完成（近期）
- **工作区 Review 修复（2026-12-28）**：`direct.ts` 修复 `toolCtx.pendingDoorNotes` 可空报错（TS18048），收紧 `isSilentWakeModelOutput` 与新增 `couldBeSilentWakePrefix` 防无匹配纸条误吞或流式憋到轮末；`lesson_slots.ts`/`recall.ts` 对齐 `enabledLessonMoods`/`enabledLessonSituations` 到出题判定与候选池权重，并为 `runCatalogScan` 经验卡补 `MAX_LESSON_DECISION_POOL=12` 上限；`admin_routes.ts` 改为直接复用 `LESSON_MOOD_VALUES`/`LESSON_SITUATION_VALUES`；修复 `reflect_and_decision.test.ts`（`fetchImpl` 类型与无效 `"done"` 分片）及 `runtime_context_layers.test.ts`（`TestContext`、`registerCoreTier1Tools`、`DirectEngineDeps` 签名并补防误吞断言）；`spec14_slice3.test.ts` 补白名单出题与 12 张上限回归用例。
- **Spec 14 §3.3 验收 & 评测 CLI 加固（2026-12-28）**：100 轮实模回放 `situation_hybrid` `timeoutFallbacks=0`（嵌入缓存 `20804/0` 命中）；`typecheck` 存量/并发 10 处报错已在上方 Review 修复中清零。
- **Spec 14 Slice 3 & Review P1–P3 修复（2026-12-27）**：
  - 契约与提示词：[recall-gate.md](prompts/recall-gate.md)（v6）新增 `# lesson_relevance`、`# needs_memory` 隔离红线与 10 个枚举双边判据；同步 [prompts/README.md](prompts/README.md)、[MEMORY.md](docs/MEMORY.md)、[01-engine-tools-prompts.md](docs/spec/01-engine-tools-prompts.md)、[02-memory-execution.md](docs/spec/02-memory-execution.md)、[14-contextual-lessons-and-routine.md](docs/spec/14-contextual-lessons-and-routine.md)。
  - 索引与触发：[db.ts](server/src/core/db.ts) 迁移 `v19`（`situation_triggers` / `situation_states` / `situation_states_json`）；[lesson_slots.ts](server/src/memory/lesson_slots.ts)、[frontmatter.ts](server/src/memory/frontmatter.ts)、[index.ts](server/src/memory/index.ts) 落地 0-token 自动标签宽松提取（含否定语境过滤）、手写槽位严格 OR/AND 匹配及旧库回填。
  - 隔离与 `hybrid` 固化：[hub.ts](server/src/perception/hub.ts) `getSituationSignals` 严守 `perception.enabled`；[recall.ts](server/src/memory/recall.ts) 零额外往返隔离 `<lesson_situation>`、`hybrid` 高置信（`>= 0.65`）输出 `lesson_pin`（≤2 张/轮）；[direct.ts](server/src/engine/direct.ts) 与 [events.ts](server/src/store/events.ts) 合并渲染 Segment 2 `<pinned_lesson>`（UI/FTS/`verbatim`/话单隐藏，reroll/删除联动）。
  - 门禁与 P1–P3 修复：[config.ts](server/src/core/config.ts) 与 [admin_routes.ts](server/src/api/admin_routes.ts) 验收前默认保持 `"hint_only"` 并新增 `enabledMoods`/`enabledSituations` 白名单校验；[lesson_slots.ts](server/src/memory/lesson_slots.ts)/[recall.ts](server/src/memory/recall.ts) 阻断无门控精排把未判情绪/局面卡误 `pin`、补精排失败与 1 跳邻卡硬事实阻塞过滤、分离 `preservedLessonLogs`/`preservedVerbatimLogs`、按 Step 3 真实结果修正 `top_candidates_json` 轨道、无有效经验卡时不发枚举题；[lesson_lifecycle.ts](server/src/memory/lesson_lifecycle.ts) 统一 `cinema -> cowatch` 退避键；[direct.ts](server/src/engine/direct.ts) 修复孤立 `pin` 顺序与 `stripTurnEnvelopeForRecall`；[lesson_slots_eval.ts](server/src/memory/lesson_slots_eval.ts) 补超时/XML 转义/单条容错；[eval_lesson_ab.ts](server/scripts/eval_lesson_ab.ts) 改用 `parseCardMarkdown` + `redactSecrets` + `resolveByokSlotChain`；压缩本文件。
  - 评测与测试：新增 `eval:lesson-slots`、[eval_lesson_ab.ts](server/scripts/eval_lesson_ab.ts)、`eval:recall-replay` `situation_*` 变体与 [spec14_slice3.test.ts](server/tests/spec14_slice3.test.ts)。
- **Spec 14 §3.3 实模验收、回放对照与评测 CLI 加固（2026-12-28）**：
  - 评测防失真与容错：[decision.ts](server/src/llm/decision.ts) 新增可选 `disableDigestFallback`（默认不改线上）；[lesson_slots_eval.ts](server/src/memory/lesson_slots_eval.ts) 新增超时/429/5xx 重试、可选 `delayMs` 与 `backends` 作答来源统计；[eval_lesson_slots_gate.ts](server/scripts/eval_lesson_slots_gate.ts) 默认 `no-fallback`、`--timeout-ms 30000`、`--retries 2`；[eval_recall_replay.ts](server/scripts/eval_recall_replay.ts) 启用 `no-fallback`、`decisionTimeoutMs: 30000` 与 `enabledMoods`/`enabledSituations` 透传。
  - 实模验收结论（`gemini-decision-2`, `threshold=0.7`, 无降级；本地代理 15s 超时跳过 25/110，两轮互补覆盖）：9/10 达标（`mood`: `[low, irritated, anxious, tired, unwell]`；`situation`: `[conflict, seeking_help, sharing_news, leaving]`），**`situation:venting` 未达标（精确率 `53.3%`, TP=16/FP=14）暂排除**。
  - 100 轮离线回放对照（旧格式 `lessons/`，0 手写槽位、`activities: []`）：vs `embed_gate_hop` 基线，普通卡 `quietFP` `14.3% -> 10.7%`、`Q+F` `11.4%` 持平、`CB/Cont Hit@5` `56.1%` 持平、`Res nDCG@5` `0.244 -> 0.242`；`lessons/` 命中 `5 -> 10`（噪声 `100% -> 80%`），`lesson_pin` 触发为 `0`（因旧卡无手写槽位且回放无活跃活动）。
  - 提示词补齐硬事实槽位说明：[_memory-schema.md](prompts/_memory-schema.md)（v10）与 [reflect.md](prompts/reflect.md)（v15）补充可选 `when_activity` / `when_time` 说明并同步 [prompts/README.md](prompts/README.md)、[01-engine-tools-prompts.md](docs/spec/01-engine-tools-prompts.md) 与 [spec14_slice1.test.ts](server/tests/spec14_slice1.test.ts)（`when_perception` 仍留给 0-token 兜底）。
- **Spec 14 Slice 2（2026-12-27）**：`recall.lessons` 配置与校验、[lesson_lifecycle.ts](server/src/memory/lesson_lifecycle.ts) 路径归一化/已读排除/同情境 2 次未读 30m 退避、`<lesson_hints>`、短卡免折叠、Radar E0/E1/E2 线上行为体检与 `recall_feedback_bar.dart` 标签。
- **Spec 14 Slice 1（2026-12-27）**：[reflect.md](prompts/reflect.md)（v14）/ [_memory-schema.md](prompts/_memory-schema.md)（v9）经验自检与修订护栏、`when_mood`/`when_situation` 槽位与 Radar 泛化/撞车/未知枚举巡检、[ambient.ts](server/src/perception/ambient.ts) 节假日三表 + 本地覆盖 + 明日拐点。
- **Spec 13 Phase 4（2026-12-27）**：显式「一起听」与接力队列、彻底删除听歌自动入架、`queueOnly` 透传与失败回滚。
- **伴看稳定性与 Spec 12 Phase 3（2026-12-27）**：`youku_helper` 结束竞态修复、横幅防连点；影院独看 6 项硬隔离、`watchSource` 一键拉起、滚动前情与 `cinema_digest` 槽位。
- **历史里程碑（2026-11-21–12-27）**：详见 `git log` 与 `docs/`（`recallEvalMode` 持久化、历史工具返回跨轮折叠、`recall.verbatim` 原话补充轨、Spec 09 共享书桌预览、`SCStream` 暂停误判修复、mpv/IINA 字幕轨直读、macOS IME/AXTree 稳定化、唱片机优化与 Spec 13 Phase 1–2、多模态与感知脉冲等）。

### 下一步
- **Spec 14 Slice 3 改写验收（已切 `hybrid` + 9 项白名单，`enabledSituations` 排除 `venting`）**：待存量 `lessons/` 补齐槽位（优先由反思轮自主修订，或在测试副本上试改）后，跑 `eval:lesson-ab` 与仅叠加 `lessons/` 的对照回放验证 `lesson_pin` 触发；后续按需收紧 `prompts/recall-gate.md` 的 `# situation_venting` 判据并重跑 `eval:lesson-slots`。
- **Spec 14 Slice 4**：`server/src/perception/habit_profile.ts`（0-token 基线，默认关闭）、`/api/v1/perception/ledger`、Flutter 账本页与一键清除及 `habit.*` 触发器。
- **Spec 13 Phase 3**：本机验证 `apple_speech_helper.swift` 后接入网易云播客订阅/分集/转写；顺手修复存量 `app/test/music_player_optimization_test.dart:1691` 缺 `showRecallBar`。
- **Spec 12 Phase 3 实机观察**：在真实优酷/B站/爱奇艺窗口核验独看切集合成与一键拉起体验。

## 2. 验证结果
- **工作区 Review 修复（2026-12-28）**：`git diff --check` 零告警；`cd server && bun run typecheck` **零错误**；`spec14_slice1..3` + `reflect_and_decision` + `runtime_context_layers` **58/58 pass**（802 断言，含新增白名单出题、`runCatalogScan` 12 张上限及 wake `[SILENT]` 回归）。
- **Spec 14 §3.3 验收 & 评测 CLI 加固（2026-12-28）**：100 轮实模回放 `situation_hybrid` `timeoutFallbacks=0`（嵌入缓存 `20804/0` 命中）。
- **Spec 14 Slice 3 & Review P1–P3 修复（2026-12-27）**：`git diff --check` 零告警；`STATE.md` 压至 **32 行 / ~6.3 KB**；`cd server && bun run typecheck` 零错误；`spec14_slice1..3` + `recall_and_tools` + `recall_verbatim` + `runtime_context_layers` **56/56 pass**（901 断言，含新增 4 组 P1–P3 回归测试）；全量 `bun test` **542/543 pass**（77 文件，8475 断言，唯一失败为存量 `tests/retract_share_urgent_status.test.ts` `<eval_notice>`）。
- **Spec 14 Slice 3 初版（2026-12-27）**：`typecheck` 零错误；`spec14_slice1..3` **29/29 pass**；全量 `bun test` **538/539 pass**（唯一失败为存量 `tests/retract_share_urgent_status.test.ts` `<eval_notice>`）。
- **Spec 14 Slice 2 / Slice 1 / Spec 13 Phase 4（2026-12-27）**：`spec14_slice2` **9/9**、Slice 1 相关 8 文件 **70/70**、Spec 13 Phase 4 后端 **34/34** & 客户端 **20/20** pass；存量失败项为 `tests/retract_share_urgent_status.test.ts` `<eval_notice>`。
- **伴看竞态 / 召回评测 / 书桌 / 折叠 / 原话轨（2026-12-26–27）**：均已通过 `typecheck`、对应单测与 `flutter analyze`（明细见 `git log`）。
