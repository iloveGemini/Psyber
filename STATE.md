# Psyber 当前状态

> 开发交接用，不替代 `docs/` 中的架构与契约；全文保持精简（≲ 100 行）。
> 最后更新：2026-12-09（落地「架子」分集剧情短退避自动重试、手动重新总结与单条删除全链路并完成代码审查修复；后端 258/258、客户端 65/65、`cowatch` 20/20 全绿）。

## 1. 当前阶段：「架子」Phase 1a + 伴看主演表导入落地与记忆系统升级收口

### 已完成
- **「架子」分集剧情自动重试、手动重新总结与删除（`docs/` + `server/` + `app/`，2026-12-09）**：
  - **契约与后端**：更新 [docs/spec/07-activity-hub.md](docs/spec/07-activity-hub.md) 与 [docs/API.md](docs/API.md)；`extensions/hub/plot_synthesizer.ts` 将单次摘要超时放宽至 45s 并内置 1 次短退避（3s）可中止自动重试（`retryable=false` 快速失败）；`extensions/hub/service.ts` 与 `api/hub_routes.ts` 新增 `POST /api/v1/hub/items/:id/plots/:plotId/resynthesize`（直接回读 `events` 原场原始片段重算并支持改名后回退会话原标题匹配，仅成功才覆盖 `body` 与 `source='cinema_digest'`，失败保留原样并防并发重复提交）及 `DELETE /api/v1/hub/items/:id/plots/:plotId`（删除单条剧情不动原始伴看记录并中止在途重跑），补齐 `tests/hub_shelf.test.ts` 端到端与审查回归用例。
  - **Flutter 客户端**：`api_client.dart`（120s 超时）/ `app_controller.dart` 接通重跑与删除接口；`shelf_detail_page.dart` 对降级条高亮标注「伴看实录 · 未总结」并提供一键「重新总结」按钮（摘要条保留轻量重跑图标）及确认删除按钮，顶栏改用 `Expanded + Wrap` 防止窄屏长标签溢出，补齐 `test/psyber_app_test.dart` Widget 与窄屏回归用例。
- **伴看主演表导入（`screen-share` + `Psyber/server` + `Psyber/app`，2026-12-08）**：
  - **`cowatch` 采集端**：`character_book.py` 新增 `import_characters`（256×256 上偏 15% 人像裁剪、无损合并：保留已有 `still` 剧照与手写外貌/装扮/关系、合并别名，上限 30 人）与 `POST /api/characters/import`，写入后自动刷新四宫格参考栏；补齐单元测试（20/20 pass）。
  - **Psyber 服务端**：`extensions/hub/tmdb.ts` 新增 `fetchTmdbCast`（剧集优先 `/aggregate_credits` 按出场集数排序、过滤非演员与全 `(uncredited)` 角色，中止时不再回退重试）与 `fetchTmdbProfileImage`（限制光栅图 MIME 与 `..` 路径防穿越）；`api/app.ts` 新增 `/api/v1/activities/cinema/cast/{candidates,photo,import}`（复用 `HubService.findItemByTitle`、占位剧名隔离、报错 `redactSecrets` 脱敏、4 路并发导入）；`cinema.ts` 抽取 `mapBridgeCharacters` 去重；补齐 `tests/hub_shelf.test.ts` 端到端与审查回归测试（7/7 pass）。
  - **Flutter 客户端**：伴看角色表区块新增「导入主演」按钮与弹窗（默认预选前 6 位未入表主演、>8 人温和提示、支持搜剧/切换候选剧目保持切换条/行内改名改别名与缺失 TMDB Key 快捷配置，含请求序号防乱序与部分失败提示），修复全选判断与文案选择器冲突并补齐 `test/psyber_app_test.dart` 回归用例。
- **位置感知与触发器对齐修复（`server/`，2026-12-07）**：
  - 新增 `server/src/core/perception_aliases.ts` 抽离位置/手机专注态语义别名映射，打通 `mood/schedule.ts` 解析与求值时的中文别名归一化（修复已有 `match.value: "在家"` 无法命中 `"home"` 信号的 `value_mismatch`）；同步修复 `perception/hub.ts` 在具体地点切 `"out"` 时仅发 `place.left`（不重复发 `到达「外出」`）、离开 `"out"`/`"transit"` 时不发 `离开了「外出」`，并将无前值的 `"out"`/`"transit"` 改为 `"外出了"`/`"在路上了"`；补齐 `tests/perception_triggers.test.ts` 回归用例。
- **「架子」Phase 1a：影视共享架子、TMDB 客观建档与 `cinema` 分集剧情归档（`docs/` + `server/` + `app/`，2026-12-07）**：
  - **契约与存储**：更新 [docs/spec/07-activity-hub.md](docs/spec/07-activity-hub.md)（v0.2 §7.1）与 [docs/API.md](docs/API.md)；`core/db.ts` Migration v10 建表 `hub_items` / `hub_participants` / `hub_notes` / `hub_plot_entries` / `hub_activity_links`；`core/config.ts` 新增 `hub` 节点（`enabled`/`tmdb`/`plotDelaySec`）；`core/credentials.ts` 新增 `tmdbApiKey`（`0600 credentials.json`，绝不进 `config.json`）；`core/media.ts` 扩展 `hub_cover`；`engine/sse.ts` 新增 `hub.updated`。
  - **客观建档与 `cinema` 归档**：新增 `server/src/extensions/hub/`（`types.ts`/`tmdb.ts`/`plot_synthesizer.ts`/`service.ts`/`tools.ts`）与 `server/src/api/hub_routes.ts`；支持 TMDB v3/v4 自动建档与海报落盘 `media/`（含并发序号中止防晚到覆盖与剧/影切换清理旧类型字段）、User 手改字段进 `locked_fields` 永不覆盖、对称双向进度防剧透（编辑批注锚点与清空进度同步重算防剧透坐标；批注留拆阅回执，分集剧情单次提前展开）；接入 `CinemaActivityPlugin` 的 `onSessionUpdated` / `onActivityEnded`，自动按片名建档、单调推进双方进度（仅明确 `movie` 达 90% 标 `done`，剧集缺集号不误标），伴看结束后由无记忆 `digest` 槽位仅按实录合成分集剧情（幂等、兜底严格按 `activitySessionId` 隔离）；注册 5 个 Tier 3 `hub.*` 工具并随 `hub.enabled` 实时联控路由/工具/侧栏；新增 `server/tests/hub_shelf.test.ts`（5 组 113 断言）。
  - **Flutter「架子」页面**：左侧边栏新增「架子」入口，落地 `app/lib/features/hub/`（`hub_models.dart`/`shelf_page.dart`/`shelf_detail_page.dart`），支持影视列表筛选/搜索、TMDB Key 配置、手动新建与 TMDB 候选挑选、手改客观资料、双人状态卡、防剧透折叠分集剧情与双人批注拆阅，并实时响应 `hub.updated` SSE；补齐 `app/test/psyber_app_test.dart` 回归用例。
- **记忆系统三项升级与审查全项修复（`prompts/` + `docs/` + `server/`，2026-12-07）**：
  - **契约与提示词同步**：升级 [`prompts/_memory-schema.md`](prompts/_memory-schema.md)（v6）、[`prompts/tidy.md`](prompts/tidy.md)（v20）、[`prompts/reflect.md`](prompts/reflect.md)（v10）、[`prompts/gist.md`](prompts/gist.md)（v4）、[`prompts/recall-gate.md`](prompts/recall-gate.md)（v4），对齐 [`prompts/README.md`](prompts/README.md)、[`docs/MEMORY.md`](docs/MEMORY.md)（v1.1）与 Spec 01/02。
  - **`kind` 精简与 `threads/` 放开**：`memory/frontmatter.ts` 改为由固定目录推导 `kind`（`threads/` 省略默认 `note`、填写放开自由分类词）；`memory/tools.ts` 移除缺 `kind` 提醒并放宽 `threads/<space>/[<子目录>/]<topic>.md` 最多 2 层；`memory/radar.ts` 移除 `kind === "work"` 硬豁免改由 `decay: none` 与冷热控制。
  - **冷热（`warmth`）与有效性（`status`）双维解耦**：`core/db.ts` Migration v8 为 `card_index` 加 `warmth` 列；`status` 聚焦内容有效性（`active | disputed | obsolete`，仅 `obsolete` 彻底屏蔽自动召回与默认 `grep`，`read` 醒目标注已废止）；历史 `faded`/`resolved`/`archived` 与超 90 天普通 `episodes/` 统一归入「内容有效 + 冷态」；`core/config.ts` 新增 `recall.cold`（`admin_routes.ts` 补齐 `PATCH /settings` 校验），`memory/recall.ts` 落地冷卡平时隐身、点名直呼或高分精准匹配经 `cold_direct` 秒捞（被点名的 90 天旧 `episodes/` 自动回温，且 `maxCandidates=0` 严格禁入含高敏冷卡）。
  - **端到端 Markdown Chunk 分块检索与 MCP 对齐**：新增 `server/src/memory/chunks.ts`（≤1,000 字单块零膨胀，>1,000 字按 `##`/`###` 与段落分块，护栏跳过代码围栏 `#` 注释与精确前导空白偏移）；`core/db.ts` Migration v8/v9 重建 `card_embeddings(path, model_key, chunk_index)` 并记录 `total_chunks`/`chunk_hash`/`heading`/`char_start`/`char_end`；`memory/embeddings.ts` 实现按 `chunk_hash` 增量复用与 `total_chunks` 完整校验（杜绝追加新段超时后误命中快路径）；`memory/recall.ts`、`memory/radar.ts` 与 `api/memory_mcp.ts`（`memory_search` 同步 `obsolete` 屏蔽、冷卡点名 `[冷记忆]` 与分块聚焦摘录）全链路贯通；新增 `tests/memory_warmth_chunks_and_kind.test.ts`（4 组端到端与审查回归用例）。
- **`decision -> digest` 运行时降级加固（`docs/` + `server/`，2026-12-07）**：`llm/decision.ts` `DynamicDecisionClient` 在显式 `slots.decision` 超时/报错且调用方未中止时自动降级至独立轻量 `slots.digest`（绝不回落昂贵 `chat`），防网络波动导致日/周反思门控静默跳过；同步 Spec 01 §1.3 与 `tests/reflect_and_decision.test.ts`。
- **近期关键里程碑（2026-12-01–07，详情见 `git log`）**：
  - **伴看体验全链路**（12-02–07）：跨桌面/全屏丢窗修复与 `hasWindow` 透传、纯锚点无图防误摘要、历史帧回看胶囊/大图灯箱与 `/health` 即时同步、伴看主动搭话唤醒卡、`cinema_relay` 独立落库、当轮剧情摘要与角色变更预抠图待确认闭环、采集自愈与三态内容模式。
  - **客户端与多端互联**（12-02–07）：iOS 免费签名无线自动续签与 `launchd` 定时脚本（`docs/howto/ios-auto-resign.md`）、iOS 地理围栏/快捷指令 ATS 修复与局域网↔Tailscale 双路无感回退、原生相册选图/短视频抽帧、Apple 原生离线翻译与流式思绪预览、定位反解时区。
  - **消息与上下文稳定性**（12-01–04）：未编辑消息重试/重摇复用召回、排队保序与多步唤醒中途同步、单轮断流互斥重试、`core/state.md` 拆层保缓存与时间感升级、本段容量水位修复、`<stickers>` 迁入 Static Prefix、轻重分层 `[sticker:id]` 与 `set_mood`/`door`/`customize` 分层。
  - **感知、脉冲、音乐与模型接入**（12-01）：Spec 06 周期脉冲两层门控与 `schedule.triggers`、Spec 08 Slice 1–3 & 5（macOS 桌面采样、iOS 地理围栏/`AppIntent`、内置迷你唱片胶囊 + 本地/网易云双音源与音质档位）、Google Vertex AI（Express Key + ADC）与精简搬家（`auto`/`lite`）双任务对齐。
- **基座与早期阶段（2026-11-21–30，详情见 `git log`）**：完成官方白名单 OAuth（OpenAI/OpenRouter）、四层时间梗概独立写作轮（`gist_pass`）、`favorite/`/`lessons/`/`sensitive/` 2 层子目录与高敏物理隔离、`userPrompt` 版本注入、`chat_history`/`event_fts`、源头凭证脱敏（`redact.ts`）、对外记忆 MCP 两阶段、快脑体检雷达与 1 跳双链召回。

### 下一步
- **梗概新规则真实试跑**：在测试副本 `~/.psyber/test/gist-trial` 上跑一轮 `bedtime`（强制软水位触发月梗概滚动）对比效果（需在部署者本机终端执行）。
- **感知与脉冲后续**：按 [docs/spec/08-client-perception-and-music.md](docs/spec/08-client-perception-and-music.md) 视需要排期 **Slice 4**（`EventKit` 日程忙闲，暂缓）；在实机按 Spec 06 先开 `pulse.mode = "shadow"` 试跑 2–3 天并结合 `GET /api/v1/pulse` 校准 `threshold` 后再切 `"active"`。
- **「架子」后续分期**：按 [docs/spec/07-activity-hub.md](docs/spec/07-activity-hub.md) 实测 Phase 1a（影视 + TMDB + `cinema` 归档）顺手后，再逐步扩展书（EPUB/TXT 书房）、本地影音与轻游戏。
- **安全凭证库与低优先级 UI 收口**：随 Ring 2 内置 `browser` 落地 `0600` 安全凭证盲填；按 [docs/UI-POLISH-BRIEF-20261120.md](docs/UI-POLISH-BRIEF-20261120.md) 与 Spec 04 收口 `serviceDevice`/`memoryMcp`/`recallFeedback` UI 细节及 Ring 1.5 尾项。

## 2. 验证结果
- **`server/`（2026-12-09）**：`bun run typecheck` 零错误；全量 `bun test` **258/258 pass**（49 个文件，**4,214** 断言全绿，含分集剧情重试/重跑/删除及审查回归）。
- **`screen-share`（2026-12-08）**：`unittest` **20/20 pass**（含批量导入与已有 `still` 剧照保留回归）。
- **`app/`（2026-12-09）**：`flutter analyze --no-pub` 零错误；全量 `flutter test --no-pub` **65/65 pass**（含架子分集剧情重跑、删除与窄屏防溢出回归用例）。
