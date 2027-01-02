# Spec 15 · 系统运行日志、全场景观测统计与运行诊断（Runtime Logging & Diagnostics）

> **状态**：现行活契约
> **版本**：v0.2（2027-01-02，吸纳全量架构与隐私审查修订：强化内容/路径零泄露规则与导出拒出兜底、明确测试隔离与启动三阶段注入、多进程单写者轮转与纯 `stderr` 约束、`llm/` 必填 `purpose` 编译期收口、`usage/stats` 双口径与 `coverageSince`、`context_assembler` 预期缓存失效判定、异步批写与独立事务、`diagnostics_service` 迁至 `api/`、`bash/fs_tools` 拦 `<dataDir>/logs`、崩溃日志豁免总开关、Web 端降级与统计清理双兜底）
> **上游契约**：[`CAPABILITIES.md`](../CAPABILITIES.md)（C6.1, C6.2, C6.4, NG-4, NG-6）· [`ARCHITECTURE.md`](../ARCHITECTURE.md) §1/§2/§7 · [`API.md`](../API.md) §2.6 · [`05-testing-and-ops.md`](05-testing-and-ops.md) · [`DESIGN.md`](../../DESIGN.md)
> **负责模块**：`server/src/core/logger.ts`（新增）、`server/src/core/telemetry.ts`（新增）、`server/src/core/db.ts`（迁移 `v22`）、`server/src/core/config.ts`、`server/src/api/diagnostics_service.ts`（新增）、`server/src/api/diagnostics_routes.ts`（新增）、`server/src/api/admin_routes.ts`、`server/src/bootstrap.ts`、`server/src/index.ts`、`server/src/schedulers.ts`、`server/src/llm/`（4 处统一出口）、`server/src/engine/`、`server/src/memory/`、`server/src/tools/`、`server/src/notifications/`、`server/src/extensions/bash.ts`（封口 `logs/`）与其他 `extensions/`、`server/scripts/diag.ts`（新增）、`app/lib/core/diagnostics/`（新增）、`app/lib/features/settings/sections/diagnostics_section.dart`（新增）、`app/lib/features/settings/sections/usage_section.dart`

---

## 1. 设计背景与五条架构铁律

Psyber 是 7×24 本地单进程常驻系统，内部同时运行对话主循环、记忆双轨召回、多阶段夜间整理与写后复核、周期脉冲门控、多媒体摘要与转码、观影伴看采集、外部 MCP 桥接、离线通知与自动热备。随着功能封板并进入长期日常使用，许多“**聊天还能照常进行、但实际已经在悄悄变慢/变笨/烧额度/丢后台任务**”的隐形问题难以排查：

- 现有 60+ 处 `console.warn/error` 仅输出到终端，服务后台运行或重启后现场丢失；
- 现有 `GET /api/v1/usage/stats` 仅统计落入 `events` 表的 `assistant` 消息（且一轮多步工具调用内后步覆盖前步），后台整理、复核、反思、梗概、附件摘要、召回/脉冲门控、伴看接力与生图的真实 Token 与失败率完全隐身；
- 向量降级 FTS5、决策门控超时、体检雷达跳过、Prompt Cache 突然击穿、工具频繁报错被模型圆场掩盖、离线通知被前台误判或通道超时吞掉等问题均缺乏结构化留痕。

为此确立五条设计铁律：

1. **严守 NG-4（主陪伴面零污染）**：所有运行日志、健康状态灯、耗时与统计面板**绝不进入主聊天流或生活空间主界面**，仅落盘于 `<dataDir>/logs/`、暴露在鉴权后的只读诊断接口，并在设置页独立「运行诊断」分区展示。
2. **内容零泄露与强脱敏（不止防密钥，更防内容与路径外泄）**：
   - `redactSecrets` / `redactUnknownJson` 只能抹掉凭证，**不足以防止业务内容泄露**（例如模型服务商错误里回显的提示词片段、MCP/工具报错里带的网页原文、OpenList/网易云文件名暴露观影听歌内容、或 `private/某篇日记.md` 泄露抽屉标题）；
   - 因此确立**白名单构造铁律**（适用 `debug`/`info`/`warn`/`error` **全部级别**）：
     - `msg` 只能由调用方使用**固定中文模板 + 标准化错误码/状态码**拼装，严禁把未清洗的 `err.message`、外部响应体、用户输入或卡片正文塞进日志；
     - 外部异常必须经 `sanitizeLogError(err)` 提取（仅保留 `err.name`、HTTP 状态码、标准化 `code` 与剥离长引文/非预期响应体的极短摘要 ≤ 160 字符，再过 `redactSecrets`）；
     - 文件路径与 URL 必须经 `sanitizeLogPath(raw, dataDir)` / `sanitizeLogUrl(raw)` 清洗：命中 `private/`、`user_drawer/`、`desk/`、`library/` 的任何路径统一折叠为 `[private]` / `[user_drawer]` / `[desk]` / `[library]`（连文件名都不留）；外部 URL 只留 `origin + 路径模板`（剥离 query 参数与末段媒体文件名）；
     - `ask_user(sensitive_fill)` 敏感内容、工具入参/出参全文及对话原文严禁入日志或统计表。
3. **严格分层、单向依赖与工具边界封口**：
   - `core/` **仅放最底层的 `logger.ts` 与 `telemetry.ts`**（零外圈依赖，任何层均可单向调用）；
   - 跨模块健康汇总器置于最外圈 **`api/diagnostics_service.ts`**，直接读取各模块只读状态方法，绝不把外圈依赖通过海量回调反向灌入 `core/`；
   - **禁止 Psyber 读取运行日志（守住第一人称主权与 NG-4）**：将 `path.join(realDataDir, "logs")` 正式加入 [`server/src/extensions/bash.ts`](../../server/src/extensions/bash.ts) 的 `protectedPaths`（`fs_tools` 共用 `findProtectedPathHit`），彻底封堵 AI 经 `bash`/`fs_*` 偷读 `system.jsonl`、`pulse.jsonl`、`perception.jsonl` 或 `review.jsonl` 的路径。
4. **测试绝对隔离与非阻塞可清空**：
   - 日志器默认处于 **No-op**（无操作），严禁在模块加载期或未注入 `dataDir` 时隐式写入 `~/.psyber/default`；测试环境统一注入内存收集器 `MemoryLogger`，不触碰磁盘；
   - 任意日志写入或统计表落盘失败仅静默降级，**绝不阻塞或打断主对话、整理轮或备份流程**；
   - SQLite 新增的两张统计表为**可随时清空的派生观测表**，写入独立于主业务事务；`<dataDir>/logs/` 继续排除在云端加密备份之外。
5. **原生轻量化（零重型外部监控栈）**：全部基于 Bun 原生文件 I/O、`bun:sqlite` 与现有 Hono / Flutter 架构实现，不引入 Prometheus、Grafana、ELK 或 Sentry。

---

## 2. 统一结构化运行日志（`<dataDir>/logs/system.jsonl`）

### 2.1 生命周期注入、启动早期顺序与测试隔离

严禁将落盘日志器做成“import 即绑定默认目录”的隐式全局单例：

1. **默认实例与测试隔离**：
   - `core/logger.ts` 提供接口 `RuntimeLogger` 及三种实现：`NoopLogger`（模块级默认兜底）、`MemoryLogger`（单测默认注入，零磁盘 I/O，供断言校验）与 `FileRuntimeLogger`（仅由 `bootPsyberRuntime()` 传入已解析的 `dataDir` 后创建并向下注入各服务）。
2. **进程启动三阶段兜底顺序（`server/src/index.ts` → `bootstrap.ts`）**：
   - **Stage 0（`resolveDataDir` 完成前）**：`uncaughtException` / `unhandledRejection` 钩子仅同步写入 `process.stderr`；
   - **Stage 1a（`dataDir` 已解析、`config.json` 尚未加载或加载失败）**：崩溃钩子已获知 `dataDir`，按默认路径同步追加 `<dataDir>/logs/system.jsonl`（同时写 `stderr`），确保配置损坏导致的启动失败也有迹可循；
   - **Stage 1b（`config.json` 加载完毕）**：`FileRuntimeLogger` 切换到用户 `config.diagnostics` 参数（`fileLevel`、`consoleLevel`、`logMaxFileMb`、`logMaxFiles`、`enabled`）。

### 2.2 多进程并发、纯 `stderr` 与写盘刷盘策略

1. **终端输出一律走 `stderr`（严禁污染 `stdout`）**：
   - `server/scripts/mcp_stdio.ts` 通过 `stdout` 传输 JSON-RPC 2.0 协议帧；因此 `RuntimeLogger` 的全部终端回显**强制使用 `process.stderr.write` / `console.error`，绝不向 `stdout` 写入任何字节**（只有 CLI 明确面向终端用户的结构化结果或配对二维码才走 `stdout`）。
2. **多进程单写者轮转约定（防文件改名撞车）**：
   - `<dataDir>` 可能同时被常驻主服务与独立短命脚本进程（`memory_mcp.ts`、`backup.ts`、`replay.ts`、`diag.ts` 等）访问；
   - **只有常驻主服务进程**（`bootPsyberRuntime` 持有 `rotateEnabled: true`）负责检测体积并执行 `system.jsonl` → `.1` → `.2` 原子轮转；
   - 短命 CLI / 脚本进程构造日志器时强制 `rotateEnabled: false`（仅 `O_APPEND` 追加单行 `< 4 KiB` 且条目自动附带 `pid` 字段，绝不执行 rename 轮转）；
   - `mcp_stdio.ts` 为纯透明代理进程，**完全不打开或写入 `<dataDir>/logs/`**（只写 `stderr`）。
3. **异步批写 + `error` 同步落盘（防卡事件循环且不丢崩溃现场）**：
   - `debug` / `info` / `warn` 写入内存队列（每 `250ms` 或满 `32` 条合并一次异步 `fs.appendFile`）；内存队列硬上限 `1000` 条，溢出时丢弃最旧的 `debug`/`info` 并递增内存计数器 `droppedLogCount`；
   - `error` 级别、进程退出钩子（`beforeExit` / `SIGINT` / `SIGTERM`）以及 `uncaughtException` / `unhandledRejection` 先把队列中待刷条目连同当前记录**同步 `fs.appendFileSync` 立即落盘**；
   - 轮转按 `diagnostics.logMaxFileMb`（默认 `4` MiB）× `diagnostics.logMaxFiles`（默认 `3`，含当前文件与 `.1`/`.2`，封顶 `12 MiB`）执行；磁盘写失败时静默降级为 60 秒节流 `stderr` 警告，绝不抛异常。
4. **崩溃记录不受总开关关闭**：
   - 当 `diagnostics.enabled = false` 时，仅停止常规运行日志与派生统计表写入；**`process.uncaught_exception` 与 `process.unhandled_rejection` 崩溃记录始终保留**（写 `stderr` 并在 `dataDir` 就绪时同步追加至 `system.jsonl`）。
5. **与既有专项日志的分工**：
   - `logs/pulse.jsonl`、`logs/review.jsonl`、`logs/perception.jsonl` 保持各自领域深度明细不动；当这些模块出现 `warn` / `error` 或静默降级时，同步写一条摘要到 `system.jsonl`，使其成为全局排障单一总入口。

### 2.3 日志条目结构（`SystemLogEntry`）

```ts
export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogModule =
  | "boot"
  | "api"
  | "sse"
  | "engine"
  | "llm"
  | "memory"
  | "recall"
  | "tidy"
  | "review"
  | "reflect"
  | "gist"
  | "digest"
  | "tools"
  | "mcp"
  | "mood"
  | "pulse"
  | "perception"
  | "notify"
  | "cinema"
  | "hub"
  | "music"
  | "space"
  | "backup"
  | "media"
  | "process";

export interface SystemLogEntry {
  /** Unix 毫秒时间戳（必须取自注入的 Clock.now()，遵守 Spec 05 时间铁律） */
  ts: number;
  /** 进程 ID，便于区分主服务与 CLI 附属进程 */
  pid: number;
  level: LogLevel;
  module: LogModule;
  /** 点分稳定事件名，如 "llm.fallback" / "recall.embedding_degraded" */
  event: string;
  /** 固定模板拼接的简短可读中文摘要（上限 240 字符，严禁夹带原文或未清洗外部响应） */
  msg: string;
  /** 可选关联键：串联同一次对话轮、会话或后台作业 */
  turnId?: string;
  sessionId?: string;
  jobId?: string;
  /** 耗时（毫秒） */
  durationMs?: number;
  /** 标准化错误码或降级原因码，如 "RATE_LIMITED" / "TIMEOUT" / "EMBEDDING_UNAVAILABLE" */
  code?: string;
  /** 精简结构化附加字段（经白名单键值 + 路径/URL 清洗 + redactUnknownJson，序列化上限 2 KiB） */
  meta?: Record<string, unknown>;
}
```

### 2.4 必接管与必埋点清单

1. **接管全量散落 `console.warn` / `console.error`**：将 `server/src/` 下现有约 65 处运行期 `console.warn/error` 迁移至注入的 `logger.warn(...)` / `logger.error(...)`（同步走 `stderr` 回显，受 `consoleLevel` 控制）。
2. **进程级兜底捕获**：`server/src/index.ts` 注册 `uncaughtException` 与 `unhandledRejection`，堆栈取前 1500 字符经 `sanitizeLogError` + `redactSecrets` 清洗后同步落盘。
3. **关键静默降级点强制写 `warn`**：
   - `recall.embedding_degraded`、`recall.decision_timeout` / `recall.decision_error`；
   - `radar.failed_skipped`、`review.stage_b_degraded` / `review.stage_c_rolled_back`；
   - `llm.retry`、`llm.fallback`、`llm.modality_stripped`、`llm.truncated_max_tokens`、`llm.prefix_cache_miss_unexpected`；
   - `lock.slow_wait`（`turnMutex`、`memoryGitMutex` 或 `backupInFlight` 等锁超 `diagnostics.slowLockMs`）；
   - `notify.failed`（`warn`）/ `notify.suppressed`（`info`）；
   - `mcp.exited` / `mcp.degraded`、`cinema.bridge_recovered`、`upstream.rate_limited` / `upstream.error`。

---

## 3. 全场景统计数据模型（统一入口 + DB `v22` + 实时快照）

### 3.1 模型调用埋点唯一收口（编译期防漏）

不再在各业务文件里手工零散埋点，而是利用现有 `server/src/llm/` 已收口的 **4 个统一动态出口** 实施强类型拦截：

1. 在 `core/telemetry.ts` 定义统一枚举：
   ```ts
   export type LlmCallPurpose =
     | "chat"
     | "wake"
     | "solitude"
     | "tidy"
     | "review"
     | "revision"
     | "reflect"
     | "gist"
     | "digest"
     | "recall_decision"
     | "embedding"
     | "pulse_gate"
     | "cinema_relay"
     | "plot_synth"
     | "image_gen"
     | "replay_lite"
     | "probe";
   ```
2. 在 4 个底层请求接口中将 **`purpose: LlmCallPurpose` 设为必填字段**（辅以可选关联上下文 `trace?: { turnId?: string; sessionId?: string; jobId?: string; prefixMeta?: PrefixCacheTraceMeta }`）：
   - `ChatStreamRequest`（覆盖 `DynamicChatModel` / `PiAiChatClient`：所有主对话、唤醒、整理、复核、反思、梗概、摘要、伴看接力、剧情合成、探针与回放）；
   - `DecisionRequest`（覆盖 `DynamicDecisionClient` / `GeminiDecisionClient` / `LlmFallbackDecisionClient`：召回门控、脉冲门控、反思门控等）；
   - `EmbeddingRequest`（覆盖 `DynamicEmbeddingClient` / `GeminiEmbeddingClient` / `OpenAiEmbeddingClient`：卡片索引与查询向量化）；
   - `ImageGenRequest`（覆盖 `DynamicImageGenClient` / `GoogleImageGenClient`：自主生图）。
3. **编译期护栏**：后续新增任何模型调用若忘记传 `purpose`，`cd server && bun run typecheck` 直接报错，杜绝漏记；埋点逻辑仅写在上述 4 个出口内部（统一捕获 `ttftMs`、`durationMs`、`retryCount`、`isFallback`、`fallbackFrom`、`stopReason`、`errorCode`、Token 与费用），业务层零记账样板代码。测试中的 `MockChatModel` / `MockEmbeddingModel` 仅需透传/兼容该字段。

### 3.2 「意外破缓存」精确判定标准

为避免正常换段、重启或切模型引发频繁误报，由 [`server/src/engine/context_assembler.ts`](../../server/src/engine/context_assembler.ts) 在每次主动重置或切换静态前缀时记录预期原因：

```ts
export type PrefixResetReason =
  | "session_start"   // 新会话首轮
  | "rollover"        // 达阈值或手动换段
  | "bedtime"         // 跨夜日结重建
  | "config_change"   // 修改 userPrompt / 贴纸 / 联网搜索工具变更等主动失效
  | "mcp_return"      // 关闭对外记忆 MCP 出差模式返回后刷新
  | "model_switch"    // 主备切换或用户更换模型槽位
  | "restart";        // 服务重启且未复用持久化基线
```

每轮发往主模型的首个请求携带 `prefixMeta: { prefixHash, prefixChanged, resetReason, prevTurnGapSec, providerSupportsCache }`，并在发包后消费掉 `resetReason`。满足以下**两条之一**才记为 `unexpected_cache_miss = 1` 并写 `llm.prefix_cache_miss_unexpected` 警告：
1. **无因前缀突变**：同 `sessionId` 且同模型下，`prefixChanged === 1` 但 `resetReason === null`（说明代码无意破坏了 Static Prefix 稳定性）；
2. **短间隔零缓存读**：同 `sessionId` 且同模型下，`prefixChanged === 0`、`providerSupportsCache === true`（仅对已知支持 Prompt Caching 的厂商生效，不对无缓存中转站误报）、`prevTurnGapSec <= 240`（4 分钟内，远小于常见 5 分钟缓存 TTL）、`inputTokens >= 2048`（过滤极短输入不触发缓存门槛的情况），但 `cacheReadTokens === 0`。

### 3.3 SQLite 迁移 `v22` DDL 与独立事务边界（`server/src/core/db.ts`）

- **独立短写事务铁律**：`llm_call_stats` 与 `runtime_events_stats` 的写入一律走独立短语句，**绝不并入 `events` 主对话事务或 `MemoryTx`**；写入异常仅自增内存失败计数并节流打印 `stderr`，绝不引发主业务回滚。
- **高频节制**：每 1 秒的 Event Loop 采样与空转心跳（`idle`）绝不写库，仅在真实调用、真实任务、真实工具/通知/上游异常时落盘。

```sql
-- 1. 全场景 LLM / Embedding / Decision / 生图调用账本（派生表，可随时清空）
CREATE TABLE IF NOT EXISTS llm_call_stats (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at            INTEGER NOT NULL,
  purpose               TEXT NOT NULL,     -- 对应 LlmCallPurpose 枚举
  turn_id               TEXT,
  session_id            TEXT,
  job_id                TEXT,
  provider              TEXT NOT NULL,
  model                 TEXT NOT NULL,
  slot                  TEXT,              -- chat | memory_task | decision | digest | embedding | image_gen
  status                TEXT NOT NULL,     -- ok | error | timeout | aborted
  stop_reason           TEXT,              -- stop | length | tool_calls | error | ...
  error_code            TEXT,              -- RATE_LIMITED | AUTH_EXPIRED | TIMEOUT | PROVIDER_ERROR | ...
  is_fallback           INTEGER NOT NULL DEFAULT 0,
  fallback_from         TEXT,
  retry_count           INTEGER NOT NULL DEFAULT 0,
  input_tokens          INTEGER NOT NULL DEFAULT 0,
  output_tokens         INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens    INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd    REAL NOT NULL DEFAULT 0, -- 写入时按当时价格表定格快照，后续改价不回溯重算
  ttft_ms               INTEGER,           -- 流式首字延迟，非流式为 NULL
  duration_ms           INTEGER NOT NULL DEFAULT 0,
  prefix_hash           TEXT,              -- Static Prefix 前 12 位 SHA-256（仅 chat/wake/solitude）
  prefix_changed        INTEGER NOT NULL DEFAULT 0,
  prefix_reset_reason   TEXT,              -- PrefixResetReason 或 NULL
  unexpected_cache_miss INTEGER NOT NULL DEFAULT 0, -- 严格按 §3.2 双条件判定
  prev_turn_gap_sec     INTEGER,
  context_chars_json    TEXT               -- JSON: {"system":N,"continuity":N,"history":N,"runtime":N,"recall":N}
);

CREATE INDEX IF NOT EXISTS idx_llm_call_stats_created_at ON llm_call_stats(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_call_stats_purpose_ts ON llm_call_stats(purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_call_stats_turn_id ON llm_call_stats(turn_id);

-- 2. 后台作业、单轮耗时拆解、工具调用与离线通知投递记录（派生表，可随时清空）
CREATE TABLE IF NOT EXISTS runtime_events_stats (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at      INTEGER NOT NULL,
  category        TEXT NOT NULL,         -- job | turn_timing | tool | notification | upstream
  name            TEXT NOT NULL,         -- 如 tidy / backup_cloud / web_search / mcp:chrome / bark / netease
  status          TEXT NOT NULL,         -- ok | degraded | skipped | failed | blocked | suppressed | rate_limited
  duration_ms     INTEGER NOT NULL DEFAULT 0,
  turn_id         TEXT,
  session_id      TEXT,
  code            TEXT,                  -- 失败码 / 跳过原因 / 通知抑制原因 / 工具守卫拦截码
  summary         TEXT,                  -- 固定模板 + 脱敏错误码摘要（≤ 200 字符，严禁夹带原文或敏感路径）
  metrics_json    TEXT                   -- 分类结构化数值（绝不含参数/响应正文）
);

CREATE INDEX IF NOT EXISTS idx_runtime_events_cat_ts ON runtime_events_stats(category, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runtime_events_cat_name_ts ON runtime_events_stats(category, name, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runtime_events_turn_id ON runtime_events_stats(turn_id);
```

### 3.4 `runtime_events_stats.metrics_json` 各分类约定

| `category` | `name` 示例 | `metrics_json` 字段约定 | 解决什么隐形问题 |
| :--- | :--- | :--- | :--- |
| `job` | `tidy` / `review` / `reflect` / `gist` / `rollover` / `digest` / `backup_local` / `backup_cloud` / `media_cleanup` / `plot_synth` / `cinema_relay` | `{ trigger, processedCount, writtenCount, skippedCount, cursorLagBefore }` | 后台整理/热备/摘要/清理是否连续多天静默失败或空转 |
| `turn_timing` | `chat` / `wake` / `solitude` | `{ lockWaitMs, recallMs, assembleMs, mediaPrepMs, ttftMs, llmTotalMs, toolsTotalMs, persistMs, toolCallsCount, silent }` | 用户体感“回复变慢”时精确归因是哪一段拖后腿 |
| `tool` | `web_search` / `bash` / `hub.upsert` / `music_play` / `mcp:<server>:<tool>` | `{ tier, source, guardedBlocked }`（**绝不存 args/output 正文**） | 抓出频繁报错被 AI 圆场遮掩的“哑火工具”与慢工具 P95 |
| `notification` | `wake` / `door_updated` / `approval_required` / `hub_note` | `{ sentChannels, failedChannels, suppressedReason }` | 解释“为什么手机没弹通知”（前台活跃误判 vs 勿扰 vs Bark 超时） |
| `upstream` | `netease` / `tmdb` / `openlist` / `windy` / `weather` / `cowatch` | `{ httpStatus, retryCount }` | 定位外部音源/片库/天气限流、Cookie 过期或伴看掉线恢复频率 |

### 3.5 与既有 `GET /api/v1/usage/stats` 的双口径说明

由于现有 `events.metadata.usage` 是按助手消息落盘（一轮多步工具调用内后步覆盖前步，且涵盖升级 `v22` 之前全部历史），而 `llm_call_stats` 是从升级 `v22` 起按**每一次真实模型请求**（含工具循环各步、重试与全部后台调用）记账，两者粒度天然不同，**绝不强行拼接伪造总账**：

- `GET /api/v1/usage/stats?days=N&scope=chat`（**默认**，与旧版 100% 向前兼容）：
  - 继续读取 `events` 表，保留升级前的完整历史累计，响应附带 `scope: "chat"`、`unit: "turns"`、`coverageSince: null`；
- `GET /api/v1/usage/stats?days=N&scope=all`：
  - 基于 `llm_call_stats` 按真实请求聚合全场景数据，响应附带 `scope: "all"`、`unit: "calls"`、**`coverageSince: number | null`**（`llm_call_stats` 中最早记录时间戳）以及 **`byPurpose`** 明细列表；
  - 客户端在 `含后台全部` 视图下，若所选范围起点早于 `coverageSince`，在卡片旁安静注明 `自 YYYY-MM-DD 起按实际模型调用统计`；
- **费用口径声明**：`estimated_cost_usd` 为每次调用落盘时依据当时生效的价格目录 / `modelOverrides` 计算定格的快照值，后续调整价格表**不回溯重算**历史记录。

### 3.6 派生统计表滚动清理的双兜底机制

为防止关闭 `bedtime` 或长期低活跃实例导致统计表无限膨胀，采用**三道防线**：
1. **常规路径**：挂在夜间 `bedtime` 维护阶段（与 `media_cleanup` 同周期）执行按 `diagnostics.retentionDays` 清理；
2. **24h 独立兜底**：服务端启动 Stage 8 异步检查一次，且心跳定时器每 24 小时检查一次上次清理时间（记录于 `task_cursors` 的 `diagnostics_prune` 键），距上次超过 24 小时即自动补跑清理（不依赖 `bedtime` 是否触发）；
3. **硬行数封顶**：两张表各自设硬行数上限 `200,000` 行；每次清理先删超期行，若仍超上限则按 `id ASC` 分批删除最旧溢出记录。

### 3.7 零写盘的实时健康快照（由外圈 `api/diagnostics_service.ts` 按需组装）

调用 `GET /api/v1/diagnostics/summary` 时实时读取，不增加后台写盘：
1. **进程与资源**：`uptimeSec`、`pid`、`rssBytes`、`heapUsedBytes`、`eventLoopLagP95Ms`（轻量 `setInterval(1000)` 维护 60 样本环形数组）、`uncaughtExceptions`、`unhandledRejections`、`droppedLogCount`、`telemetryWriteErrors`；
2. **SQLite 与磁盘体积**：`sqliteBytes`、`walBytes`、`eventsCount`、`mediaBytes` / `mediaAssetCount`、`logsBytes`、最近本地与云端备份时间/状态、`memory/.git` 脏状态或 `index.lock` 残留；
3. **记忆与索引健康**：`activeCardsCount`、`vectorCoveredCount`、`vectorCoverageRate`、`frontmatterErrorCount`、`disputedCardsCount`、`cursorLag`（`daily_wrapup`/`bedtime`/`reflect_daily`/`reflect_weekly` 积压条数与小时数）、近 24h 降级计数；
4. **连接与扩展实时态**：SSE 在线数（总/前/后）、`sync.reset` 计数、各外部 MCP 状态与重启次数、`cowatch` 活跃与恢复次数。

---

## 4. 确定性健康评级规则（红 / 黄 / 绿）

每条非绿项均输出**一句话白话原因 + 可执行排查方向**：

| 检查项 | 警告（`warn`）条件 | 严重（`error`）条件 | 白话提示方向 |
| :--- | :--- | :--- | :--- |
| **进程与内存** | `rssBytes >= 1.0 GiB` 或 `eventLoopLagP95Ms >= 250ms` | 出现未捕获异常或 `rssBytes >= 2.0 GiB` | 检查伴看长跑或外部子进程是否泄漏，必要时重启服务 |
| **SQLite WAL** | `walBytes >= 64 MiB` | `walBytes >= 256 MiB` | 存在长读事务阻碍 WAL 合并，建议检查是否卡住查询或重启 |
| **记忆整理游标** | 距最新活跃对话滞后 `>= 36h`（非 `departed` 且非出差 MCP 模式） | 滞后 `>= 72h` 或最近连续 `3` 次 `tidy` 失败 | 检查模型额度/连通性或查看 `tidy` 错误日志 |
| **向量索引覆盖** | 已配置 `embedding` 且覆盖率 `< 95%` | 已配置 `embedding` 且覆盖率 `< 80%` 或近 24h 降级 `>= 5` 次 | 检查 `embedding` 槽位额度或超时设置 |
| **模型与缓存** | 近 24h 主模型错误率 `>= 10%` 或 `fallback >= 3` 次或意外破缓存（§3.2）`>= 3` 次 | 近 24h 主模型错误率 `>= 30%` | 检查对应服务商密钥、限流、网络或 Static Prefix 稳定性 |
| **本地 / 云端备份** | 本地最近热备距今 `>= 48h`，或已启用云端备份但上次失败 | 本地热备距今 `>= 7d` 或连续 `3` 次失败 | 检查目标目录可写性、云盘同步状态或备份口令 |
| **外部 MCP / 工具** | 任一已启用 MCP 处于 `degraded`，或单工具近 24h 失败率 `>= 30%`（调用 `>= 5` 次） | 多个关键 MCP 不可用或伴生进程频繁崩溃 | 在「MCP 扩展」尝试重连并查看对应错误日志 |
| **离线通知** | 近 24h 存在通道投递失败（`failedChannels` 非空） | 近 24h 推送通道 100% 失败 | 检查 Bark/ntfy/Webhook 令牌与网络连通性 |

---

## 5. 可调配置项（`<dataDir>/config.json` `diagnostics` 节点）

统一收口于 `config.diagnostics`（由 `mergeDiagnosticsConfig` 提供默认值与边界校验，支持 `PATCH /api/v1/settings` 热更新）：

| 参数名 | 单位 | 默认值 | 允许范围 | 用途与调大 / 调小的直观影响 |
| :--- | :--- | :--- | :--- | :--- |
| `diagnostics.enabled` | 布尔 | `true` | `true \| false` | 常规运行日志与派生统计总开关；关闭后省去全部观测 I/O，但**不关闭进程级崩溃兜底记录** |
| `diagnostics.fileLevel` | 枚举 | `"info"` | `"debug" \| "info" \| "warn" \| "error"` | 写入 `logs/system.jsonl` 的最低级别；调至 `"debug"` 细节最多但轮转快，调至 `"warn"` 最省空间 |
| `diagnostics.consoleLevel` | 枚举 | `"warn"` | `"debug" \| "info" \| "warn" \| "error"` | 同步回显到 `stderr` 的最低级别；日常保 `"warn"` 防刷屏，排障可改 `"info"` |
| `diagnostics.logMaxFileMb` | MiB | `4` | `1..20` | 单个 `system.jsonl` 轮转体积上限；调大保留更长时间跨度，调小减少检索开销 |
| `diagnostics.logMaxFiles` | 个 | `3` | `1..10` | `system.jsonl` 含轮转份数最大保留数（默认 4 MiB × 3 = 12 MiB 封顶） |
| `diagnostics.retentionDays` | 天 | `30` | `7..90` | SQLite 派生统计表保留天数；调大可看更长趋势，调小让库更轻 |
| `diagnostics.slowLockMs` | 毫秒 | `2000` | `200..30000` | 互斥锁等待超过该值记 `lock.slow_wait` 警告；调小更敏感，调大只抓严重卡顿 |
| `diagnostics.slowTurnMs` | 毫秒 | `15000` | `3000..120000` | 单轮对话总耗时超过该值额外记一条 `engine.slow_turn` 摘要警告 |

---

## 6. 后端 API 契约与本地 CLI

全部接口复用 `/api/v1/*` Bearer Token 鉴权与 `{ error: { code, message } }` 格式，响应目标 `< 50ms`。

### 6.1 `GET /api/v1/diagnostics/summary?days=7`

返回当前系统健康总览与近 `days` 天（`1..90`，默认 `7`）聚合结果（含 `overallStatus`、`checks`、`process`、`storage`、`memory`、`llm`（含 `unexpectedCacheMisses` 与 `byPurpose`）、`turnLatency`、`jobs`、`tools`、`notifications`、`connections`）。

### 6.2 `GET /api/v1/diagnostics/logs`

倒序分页查询 `<dataDir>/logs/system.jsonl`（必要时跨 `.1`/`.2` 轮转文件补足，单条坏行静默跳过绝不 500）：
- 查询参数：`level`（`"all" | "warn_error" | "error" | "warn" | "info" | "debug"`，默认 `"warn_error"`）、`module`、`turnId`、`q`（匹配 `event`/`msg`/`code`）、`beforeTs`、`limit`（默认 `80`，范围 `1..200`）；
- 响应：`{ entries: SystemLogEntry[], hasMore: boolean, nextBeforeTs: number | null }`。

### 6.3 `GET /api/v1/diagnostics/turns/:turnId`

只读单轮链路诊断：返回该 `turnId` 关联的 `turn_timing` 分段耗时、`llm_call_stats` 记录（含 `prefixHash`/`prefixChanged`/`prefixResetReason`/`unexpectedCacheMiss`/`contextChars`/`ttftMs`/重试与降级）、该轮内 `tool` 耗时与错误码，以及 `system.jsonl` 中同 `turnId` 事件；**严禁返回任何聊天正文或工具参数原文**。

### 6.4 `POST /api/v1/diagnostics/export`

一键生成可安全发给开发者排障的**脱敏诊断包**（`application/json`，`Content-Disposition: attachment; filename="psyber-diag-YYYYMMDD-HHmmss.json"`）：
- 包含：`summary`（近 7 天）、最近 200 条 `warn`/`error` 日志、脱敏非敏感配置快照（复用 `sanitizeSettings`）、以及可选由前端随请求体附带的客户端环形日志 `clientLogs`（最多 200 条，服务端强制过路径/URL 清洗与 `redactUnknownJson`）；
- **导出终态安全自检（强拦截）**：序列化为 JSON 字符串后执行一次终态扫描（`detectSecrets` + 检查是否存在未打码的 `<dataDir>/private/`、`user_drawer/` 物理路径片段）；若终态扫描**任一命中**，**立即拒绝导出并返回 `500 DIAGNOSTICS_REDACTION_FAILED`**（同时写一条不含原文的 `error` 日志提示哪类规则命中），绝不带病外发。

### 6.5 `DELETE /api/v1/diagnostics/stats?scope=stats|logs|all`

用户随时清空派生观测数据（**强制使用查询参数 `?scope=`，不使用 DELETE 请求体**；缺省或非法 `scope` 返回 `400 INVALID_SCOPE` 防误清空）：
- `scope=stats`：清空 `llm_call_stats` 与 `runtime_events_stats`；
- `scope=logs`：清空 `logs/system.jsonl` 及轮转份（不动 `pulse.jsonl`/`review.jsonl`/`perception.jsonl`）；
- `scope=all`：两者同时清空。

### 6.6 本地运维 CLI（`bun run diag`）

新增 `server/scripts/diag.ts`（`server/package.json` 注册 `"diag": "bun run scripts/diag.ts"`）：
- 以 `rotateEnabled: false` 只读模式检查 `<dataDir>/psyber.sqlite` 与 `<dataDir>/logs/system.jsonl`（若本机主服务在线可优先调 `/api/v1/diagnostics/summary` 拿进程态指标，离线则直读磁盘给出存储/记忆/历史统计）；
- 参数：`--data-dir <dir>`、`--days 7`、`--errors 20`、`--json`、`--export <path>`（与 §6.4 共用同一终态脱敏自检）。

---

## 7. Flutter 客户端观测与设置页「运行诊断」UI 规程

严格遵循 [`DESIGN.md`](../../DESIGN.md)「静室信笺」美学与“布局自解释、拒绝多余说明文案”原则。

### 7.1 客户端本地环形日志（`ClientDiagnosticsBuffer` · 跨端含 Web 兼容）

新增 `app/lib/core/diagnostics/client_diagnostics_buffer.dart`：
- **内存环形缓冲**：默认上限 `300` 条（只存元数据，强制剥离 URL query 与用户文本）；
- **自动采集项**：
  1. 网络与选路：主备地址切换、健康探活超时、HTTP 非 2xx 错误与超时（路径模板、方法、状态码、耗时）；
  2. SSE 生命周期：断连原因、重连退避次数、`sync.reset`（`buffer_overflow` / `server_restarted`）与前后台切换；
  3. 端上本地能力：语音录制失败、系统音频采集失败、图片/视频压缩失败、IINA 唤起失败；
  4. 未捕获异常：`FlutterError.onError` 与 `PlatformDispatcher.onError`（堆栈截断至前 800 字符）。
- **跨平台错误持久化降级（兼容 Web）**：
  - **非 Web（macOS / iOS / Android / Windows / Linux）**：捕获到 `error` 级别时节流落盘最近 50 条至 App 支持目录 `client_errors.jsonl`（单文件 ≤ 256 KiB）；
  - **Web（`kIsWeb`）**：绝不引入或调用 `dart:io` 文件 API；保持内存环形缓冲，并将最近 30 条 `error` 摘要节流写入现有轻量键值存储（`SharedPreferences` / `localStorage`，单键上限 ≤ 32 KiB），刷新页面后仍可查看上次异常。

### 7.2 设置页独立分组 `SettingsSection.diagnostics`（「运行诊断」）

在 [`app/lib/features/settings/settings_panel.dart`](../../app/lib/features/settings/settings_panel.dart) 紧邻 `SettingsSection.about` 前新增独立分组 `SettingsSection.diagnostics`（标题 `运行诊断`，图标 `PhosphorIconsLight.heartbeat`），拆分至 `app/lib/features/settings/sections/diagnostics_section.dart`：

- **视觉规范（对齐 `DESIGN.md`）**：暖纸卡面（`_SurfaceBox`）、`tabularFigures` 对齐数值、克制 `8px` 微点指示（`statusSuccess` / `thresholdAmber` / `dangerInk`）、窄屏（`< 640px`）自动单列堆叠与 `Wrap` 防溢出。
- **信息架构（顶栏 + 4 个轻量分段）**：
  - **顶部摘要条**：整体状态微点 + 运行时长 + 时间范围（`今天 / 7 天 / 30 天`）+ `刷新` / `导出诊断包`；
  - **分段 1 · 概览**：8 项确定性健康检查（异常置顶，一句白话原因与方向）+ 进程/WAL/磁盘/SSE 精简指标格；
  - **分段 2 · 模型与耗时**：按用途拆账（聊天 vs 整理/复核/摘要/门控/伴看）、主备降级与意外破缓存计数、单轮分段平均耗时条；
  - **分段 3 · 任务、记忆与工具**：后台作业最近状态、向量覆盖率与游标滞后、工具/MCP/上游异常榜、离线通知投递与抑制原因；
  - **分段 4 · 日志**：来源切换（`服务端日志` / `本端 App`）+ 级别筛选（默认 `告警与错误` / `全部`）+ 模块筛选 + 搜索，底部提供二次确认的「清空统计与日志」（调 `DELETE /api/v1/diagnostics/stats?scope=...`）。
- **「用量」页增强（`usage_section.dart`）**：顶部新增 `仅对话` / `含后台全部` 分段切换；切到 `含后台全部` 时调用 `GET /api/v1/usage/stats?days=N&scope=all`，展示「按用途分布」卡片，并在所选时间窗早于 `coverageSince` 时于卡片角落轻标统计起始日。

---

## 8. 分期实施切片与验证顺序

> **收口状态（已落地）**：Slice 1–4 均已按契约落地并通过离线验证，[`docs/ARCHITECTURE.md`](../ARCHITECTURE.md)、[`docs/API.md`](../API.md)、[`docs/ROADMAP.md`](../ROADMAP.md) 与 [`STATE.md`](../../STATE.md) 已同步更新为「已落地」。

### Slice 1 · 统一运行日志底座、安全边界封口与全库告警接管
- 实现 `server/src/core/logger.ts`（`NoopLogger` / `MemoryLogger` / `FileRuntimeLogger`：异步批写、`error` 与退出同步落盘、单写者轮转、纯 `stderr`、白名单清洗 `sanitizeLogError`/`sanitizeLogPath`/`sanitizeLogUrl`、`redactSecrets`/`redactUnknownJson`）；
- `server/src/extensions/bash.ts` 将 `path.join(realDataDir, "logs")` 纳入 `protectedPaths`（`bash` 与 `fs_tools` 共用拦截）并补单测；
- `server/src/core/config.ts` 新增 `diagnostics` 配置、`mergeDiagnosticsConfig` 与 `PATCH /api/v1/settings` 校验；
- `server/src/index.ts` 与 `bootstrap.ts` 按三阶段启动顺序接入日志器与永不关闭的崩溃兜底钩子；
- 将全库约 65 处运行期 `console.warn/error` 迁移至注入日志器，并在 `recall`/`radar`/`review`/`pulse`/`notifications`/`mcp` 补齐静默降级事件点。
- **验收**：单测覆盖轮转、非主进程 `appendOnly` 不轮转、零 `stdout` 污染、测试默认 `MemoryLogger` 不落盘、路径/原文/凭证清洗、`bash`/`fs_tools` 拦 `logs/` 与只读目录容错；`bun run typecheck && bun test` 全绿。

### Slice 2 · 模型统一入口、DB `v22` 统计表与核心链路埋点
- 在 `server/src/llm/` 4 个统一出口（`Chat`/`Decision`/`Embedding`/`ImageGen`）加入必填 `purpose: LlmCallPurpose` 与统一埋点收口；
- `server/src/engine/context_assembler.ts` 接入 `PrefixResetReason` 追踪与 §3.2 意外破缓存判定；
- `server/src/core/db.ts` 新增迁移 `v22`（`llm_call_stats`、`runtime_events_stats`）；
- 实现 `server/src/core/telemetry.ts`（独立短写事务、聚合查询与三道防线滚动清理）；
- 接入单轮耗时拆解、后台作业、工具耗时失败、通知投递、外部上游异常埋点，并扩展 `GET /api/v1/usage/stats?scope=chat|all`（含 `unit` / `coverageSince` / `byPurpose`）。
- **验收**：全离线单测验证各 `purpose` 入表、预期破缓存不误报、异常破缓存命中、`usage/stats` 双口径与 `coverageSince` 准确、24h 清理与 20 万行硬上限生效。

### Slice 3 · 外圈诊断服务、HTTP 接口与本地 CLI
- 实现 `server/src/api/diagnostics_service.ts`（实时健康快照、§4 确定性评级、终态脱敏自检与拒出保护）；
- 新增 `server/src/api/diagnostics_routes.ts` 挂载 `GET /summary`、`GET /logs`、`GET /turns/:turnId`、`POST /export`、`DELETE /stats?scope=...`；
- 新增 `server/scripts/diag.ts` 与 `package.json` 脚本 `bun run diag`。
- **验收**：API 离线集成测试覆盖鉴权、筛选分页、坏行跳过、评级阈值、`DELETE` 查询参数校验与导出自检拦截。

### Slice 4 · Flutter 跨端环缓冲、设置页「运行诊断」与状态收口
- 实现 `app/lib/core/diagnostics/client_diagnostics_buffer.dart`（含 `kIsWeb` 无 `dart:io` 降级）并接入网络、SSE、媒体/伴看与全局异常钩子；
- 新增 `app/lib/features/settings/sections/diagnostics_section.dart` 与 `SettingsSection.diagnostics`，升级 `usage_section.dart`；
- 跑通 `cd app && flutter analyze --no-pub && flutter test --no-pub`；
- 将 `ARCHITECTURE.md`、`API.md`、`ROADMAP.md` 与 `STATE.md` 中的 Spec 15 状态收口为「已落地」。

---

## 9. 出口验收清单（全离线可复现）

- [x] **内容与凭证双重零泄露**：单测构造含 API Key、Bearer Token、JWT、模拟对话原文、网页响应文本、`private/secret-title.md` 与 `user_drawer/note.md` 路径的错误与导出输入，断言 `system.jsonl`、`llm_call_stats`、`runtime_events_stats` 均无原文与原路径；且模拟绕过注入明文凭证时 `POST /diagnostics/export` 严格拒绝导出并返回 `500 DIAGNOSTICS_REDACTION_FAILED`；
- [x] **测试隔离与多进程安全**：确认运行全量 `bun test` 绝不向 `~/.psyber/default` 写入任何日志文件；确认 `RuntimeLogger` 零 `stdout` 写入、`rotateEnabled: false` 进程不触发轮转；
- [x] **AI 边界封口**：单测确认 `bash` 与 `fs_*` 对 `<dataDir>/logs/system.jsonl`、`pulse.jsonl` 的读取与修改均被硬拦截；
- [x] **编译期防漏**：4 个 `llm/` 统一出口的 `purpose` 均不可省略，全库无绕过出口的裸模型调用；
- [x] **时间与清理确定性**：全模块使用 `Clock.now()`，无裸 `Date.now()`；关闭 `bedtime` 时 24h 心跳兜底清理与 20 万行硬上限仍正常生效；
- [x] **NG-4 与全量回归**：主陪伴面零新增监控元素；服务端 `PSYBER_DATA_DIR=~/.psyber/test bun run typecheck`（0 错误）与 `bun test`（**641 pass / 3 fail**，仅 3 项既有无关提示词断言，Spec 15 全部新测通过），客户端 `flutter analyze --no-pub --no-fatal-infos`（0 error/warning，95 条既有弃用 info）与 `flutter test --no-pub`（**264/264 pass**），`core/diagnostics/` 跨端存储/导出模块零 `dart:io`/`dart:html`（备注：Web 整包编译需待既有 `api_client.dart` 脱钩 `dart:io`）。
