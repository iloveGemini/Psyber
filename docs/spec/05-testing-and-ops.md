# Spec 05 · 测试矩阵、虚拟时钟、SQLite 灾备与运维编排规程

> **版本**：v0.8（2026-12-16，同步引用感知 `media/` 分级清理回归，全量测试基线 60 文件 / 339 项后端 + 133 项 Flutter + 5 项 `epub-clean`）
> **上游契约**：[`CAPABILITIES.md`](../CAPABILITIES.md) v1.4 · [`ARCHITECTURE.md`](../ARCHITECTURE.md) v0.9 · [`MEMORY.md`](../MEMORY.md) v1.0 · [`API.md`](../API.md) v0.9 · [`01-engine-tools-prompts.md`](01-engine-tools-prompts.md) v1.3 · [`02-memory-execution.md`](02-memory-execution.md) v0.9 · [`03-boundaries-expression-activities.md`](03-boundaries-expression-activities.md) v0.6 · [`04-api-and-flutter.md`](04-api-and-flutter.md) v0.6
> **负责模块**：`server/src/core/`（`clock.ts`, `backup.ts`）、`server/src/index.ts`、`server/tests/`、`server/scripts/`

---

## 0. 测试与运维四条铁律

1. **测试 100% 离线，零外部 API 依赖（遵守 `AGENTS.md` 红线）**：
   - 自动化单测、集成测试与 CI 流程**严禁发起任何外部网络请求**（包括 OpenAI、Anthropic、Google、Embedding / Reranker 服务或外部 Webhook）；
   - 所有模型交互均通过确定性内存 Mock 驱动，确保毫秒级极速执行与零 Token 成本，任何网络波动不得造成测试挂起或误报；
   - 试跑与手工集成测试一律使用 `PSYBER_DATA_DIR=~/.psyber/test`，严禁读取正式库作为样本。
2. **时间判定必须可注入、可快进（时间确定性）**：
   - 全库严禁直接调用 `Date.now()`、`new Date()` 获取未注入的系统时间；
   - 所有生命周期（作息、到期、冷静期、Token 刷新、心跳、每日热备命名与轮转）必须通过 `Clock.now()` 与 `clock.timeZone` 驱动，保证能在单测中以微秒级“快进 10 天”或“跨越夏令时”验证演化逻辑。
3. **数据目录单点闭环，随拷随走（本地优先零外部状态）**：
   - 单 Psyber 实例的一切状态（SQLite、Git、封条日记、媒体、凭证）严格收敛于 `<dataDir>` 内部；
   - 绝不依赖系统全局注册表、外部数据库或隐藏后台服务；迁移或灾备只需对 `<dataDir>` 做一致性归档。
4. **备份不阻塞读写，提交不误伤工作区（稳态生产准绳）**：
   - 数据库热备份强制采用 SQLite 原生 `VACUUM INTO`（先写临时文件再原子 `rename`），单飞串行执行，不阻塞前台读写事务；
   - Git 自动化提交严格限定在 `MemoryTx` 显式记录的白名单路径（崩溃恢复仅限已跟踪白名单文件），严禁 `git add -A`，严禁 `git reset --hard`。

---

## 1. 虚拟时钟 `Clock` 注入与三时区确定性测试矩阵

### 1.1 `Clock` 接口与运行时实现（`server/src/core/clock.ts`）

```ts
export interface Clock {
  /** 当前 Unix 毫秒时间戳 */
  now(): number;
  /** 当前配置的 IANA 时区（如 "Asia/Shanghai"） */
  readonly timeZone: string;
}

/** 生产环境系统时钟 */
export class SystemClock implements Clock {
  constructor(public readonly timeZone: string) {}
  now(): number {
    return Date.now();
  }
}

/** 测试环境可快进虚拟时钟 */
export class VirtualClock implements Clock {
  private currentMs: number;

  constructor(initialMs: number, public timeZone: string) {
    this.currentMs = initialMs;
  }

  now(): number {
    return this.currentMs;
  }

  /** 手动设定时间 */
  setTime(ms: number): void {
    this.currentMs = ms;
  }

  /** 快进指定毫秒（如 advance(10 * 86_400_000) 快进 10 天） */
  advance(ms: number): void {
    this.currentMs += ms;
  }

  /** 跳转至特定墙上时间（如 2026-11-20 23:35:00） */
  jumpToWallClock(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): void {
    this.currentMs = fromWallClock(this.timeZone, year, month, day, hour, minute, second);
  }
}
```

### 1.2 三时区回归测试矩阵（Ring 1.5 专项回归；Ring 1 先用标准 `Intl.DateTimeFormat` 保证本地日正确）

时钟计算逻辑（`localDay`, `wallClock`, `vagueWhen`, `addCalendarDays`）必须在自动化测试中对以下三类代表性时区进行全覆盖回归：

| 时区标识 | 代表特征 | 关键攻防测试点 |
| :--- | :--- | :--- |
| **`Asia/Shanghai`** (UTC+8) | 恒定固定偏移、无夏令时（典型东八区基准） | 跨午夜零点切日、月末 28/29/30/31 天递进、元旦跨年、每日热备按本地日命名 |
| **`America/New_York`** (UTC-5 / UTC-4) | 存在夏令时（DST）、春季 23 小时日、秋季 25 小时日 | 春季跳时（02:00 跳 03:00）作息窗判定、秋季回拨（01:00 重复两次）`daily/` 状态卡 `expires_at` 日历日加减不产生 1 小时漂移 |
| **`Europe/London`** (UTC+0 / UTC+1) | 格林威治标准时间与英夏令时切换、零时区对齐 | `vagueWhen` 判定、ISO 周（周一跨月/跨年）计算 |

#### 必须通过的确定性测试断言：
1. **夏令时 23h/25h 免疫**：在 `America/New_York` 时区下，于秋季回拨日前一天创建 `ttl_days: 10` 的短期状态卡，其 `expires_at` 解析出的本地时间必须严格等于第 10 天的 `00:00:00`，绝不因 25 小时日产生 `23:00:00` 的偏差；
2. **跨午夜睡前整理不跑重**：在 `sleepStart: "23:30"`, `sleepEnd: "07:30"` 配置下，时钟在 `23:45` 触发了一次 `bedtime`，时钟步进至次日 `00:15`（仍在睡眠窗内），心跳判定必须返回 `{ action: "idle" }`，**严禁同一夜晚重复触发两次 `bedtime`**；
3. **ISO 周跨年不拆分**：遇到 12 月 31 日是周四的情形，该整周统一归入当年的 ISO 周编号，`gist/weeks/` 跨月周整条写进当年度文件。

---

## 2. 100% 离线测试架构与 Mock 体系

### 2.1 极薄分层 Mock 接口（`server/tests/mocks/`）

```ts
export type MockStreamChunk =
  | { type: "thinking_delta"; delta: string; signature?: string }
  | { type: "text_delta"; delta: string }
  | { type: "tool_call"; id: string; name: string; args: unknown }
  | { type: "error"; code: "AUTH_EXPIRED" | "RATE_LIMITED" | "PROVIDER_ERROR" | "CONTEXT_OVERFLOW" };

// 1. MockChatModel（支持流式思考、正文、工具调用、AbortSignal 与结构化错误模拟）
export class MockChatModel {
  private queue: Array<(messages: unknown[], signal?: AbortSignal) => MockStreamChunk[] | AsyncIterable<MockStreamChunk>> = [];

  queueStream(fn: (messages: unknown[], signal?: AbortSignal) => MockStreamChunk[] | AsyncIterable<MockStreamChunk>): void {
    this.queue.push(fn);
  }

  async *stream(messages: unknown[], opts?: { signal?: AbortSignal }): AsyncIterable<MockStreamChunk> {
    const handler = this.queue.shift();
    if (!handler) throw new Error("MockChatModel: unexpected call with no queued response");
    const out = handler(messages, opts?.signal);
    for await (const chunk of out) {
      if (opts?.signal?.aborted) return;
      yield chunk;
    }
  }
}

// 2. MockEmbeddingModel（确定性可预测向量，支持模拟超时/故障降级）
export class MockEmbeddingModel implements EmbeddingClient {
  readonly dim = 64;
  public failWith?: Error;

  /** 基于文本 SHA-256 哈希与字符词袋生成确定性 L2 归一化 Float32Array */
  async embed(text: string): Promise<Float32Array> {
    if (this.failWith) throw this.failWith;
    return deterministicBagOfWordsVector(text, this.dim);
  }
}

// 3. MockRerankerClient（支持确定性打分与 2500ms 超时降级测试）
export class MockRerankerClient implements RerankerClient {
  public failWith?: Error;
  public customScores?: Record<string, number>;

  async rerank(query: string, docs: Array<{ id: string; text: string }>): Promise<Array<{ id: string; score: number }>> {
    if (this.failWith) throw this.failWith;
    return docs.map((d) => ({
      id: d.id,
      score: this.customScores?.[d.id] ?? deterministicOverlapScore(query, d.text),
    }));
  }
}

// 4. MockNotificationProvider（通知留痕）
export class MockNotificationProvider implements NotificationProvider {
  readonly channel = "mock";
  public readonly sent: Array<{ kind: string; title: string; body: string; turnId?: string }> = [];

  async notify(payload: { kind: string; title: string; body: string; turnId?: string }): Promise<void> {
    this.sent.push(payload);
  }
}
```

### 2.2 隔离测试环境工厂（`createTestContext`）

每个测试用例独占一个完全沙箱化的临时目录，支持物理目录与 SQLite 隔离，绝不触碰用户真实目录：

```ts
export interface TestContext {
  dataDir: string;
  db: Database;
  clock: VirtualClock;
  mockChat: MockChatModel;
  mockEmbedding: MockEmbeddingModel;
  mockReranker: MockRerankerClient;
  mockNotify: MockNotificationProvider;
  cleanup: () => Promise<void>;
}

export async function createTestContext(opts: { timeZone?: string; initialTimeMs?: number } = {}): Promise<TestContext> {
  const uuid = crypto.randomUUID();
  const dataDir = path.join(os.tmpdir(), `psyber-test-${uuid}`);
  await fs.mkdir(dataDir, { recursive: true });

  const clock = new VirtualClock(opts.initialTimeMs ?? 1795046400000, opts.timeZone ?? "Asia/Shanghai");
  await initDataDirectoryStructure(dataDir);
  const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
  await runMigrations(db);
  await initMemoryGitRepo(dataDir);

  return {
    dataDir,
    db,
    clock,
    mockChat: new MockChatModel(),
    mockEmbedding: new MockEmbeddingModel(),
    mockReranker: new MockRerankerClient(),
    mockNotify: new MockNotificationProvider(),
    cleanup: async () => {
      db.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  };
}
```

---

## 3. 核心契约自动化回归用例清单（当前已落地 60 个离线测试文件）

下表列出最初规划的 T01–T15 契约主题与当前 `server/tests/` 实际测试文件的对应关系（另含 `llm_oauth.test.ts`、`perception_triggers.test.ts`、`pulse_wake_gate.test.ts`、`hub_shelf.test.ts`、`hub_music.test.ts`、`hub_book_and_reading.test.ts`、`desk_and_drawer.test.ts`、`multimodal_capabilities_and_routing.test.ts`、`attachment_digest.test.ts`、`chat_history.test.ts`、`episode_p1_quality_and_batch.test.ts`、`gist_p0_layers_and_gates.test.ts`、`replay_mcp.test.ts`、`voice_clip.test.ts`、`redact.test.ts`、`media_cleanup.test.ts` 等扩展套件，全量 60 文件共 339 项后端测试，另配 Flutter 133 项与 `skills/epub-clean` 5 项离线回归）：

| 编号 | 原规划主题 | 实际测试文件（`server/tests/`）与当前状态 |
| :--- | :--- | :--- |
| **T01–T02** | 沙箱路径与 `edit` 两阶段匹配 | `sandbox_paths_and_edit.test.ts`、`memory_folders_and_limits.test.ts`（已落地） |
| **T03** | C2.7 独立复核与冲突对账 | `tidy_review_and_reconcile.test.ts`、`memory_radar.test.ts`（已落地） |
| **T04–T06** | FTS5 中文切分、双轨召回与淡出 | `index_fts_and_lifecycle.test.ts`、`recall_and_tools.test.ts`、`memory_fading.test.ts`、`memory_p1_zones.test.ts`（已落地） |
| **T07** | 一扇门状态机与闹钟作息 | `slice3_circadian_tidy_api.test.ts`、`alarms_schedule.test.ts`（已落地 3 态；`cooling_off`/`departed` 留待 Ring 2） |
| **T08** | 共享书桌与双向对称抽屉（含旧 `.sealed` 迁移） | `edit_reroll_version_drawer.test.ts`、`desk_and_drawer.test.ts`（已落地，旧强拆已退役返 `410`） |
| **T09** | 并发锁与引擎主循环 | `direct_engine.test.ts`、`reflect_and_decision.test.ts`（已落地） |
| **T10** | 观影伴看与媒体清理 | `cinema_activity.test.ts`、`media_cleanup.test.ts`（已落地；含引用感知分级清理与 `410 MEDIA_EXPIRED`） |
| **T11** | 消息操作与社交撤回 | `events_and_api.test.ts`、`edit_reroll_version_drawer.test.ts`、`retract_share_urgent_status.test.ts`、`chat_ux_and_retry.test.ts`（已落地） |
| **T12** | 75% 同步换段与 `<continuity>` | `session_rollover_and_continuity.test.ts`、`attachment_digest.test.ts`（已落地） |
| **T13** | 配对、局域网发现与 SSE | `pairing_discovery.test.ts`（已落地） |
| **T14** | 具身表达与外部 MCP / 工具 | `mcp_bridge.test.ts`、`bash_tool.test.ts`、`fs_tools.test.ts`、`web_fetch.test.ts`、`memory_history.test.ts`（已落地） |
| **T15** | 时钟、热备与崩溃自愈 | `runtime_boot_and_backup.test.ts`（已落地 7 份日备；GFS 三级轮转待补） |

---

## 4. SQLite 在线备份（`VACUUM INTO`）、保留轮转与灾难恢复

### 4.1 在线单飞原子热备份（`server/src/core/backup.ts`）

SQLite 原生 `VACUUM INTO` 在 WAL 模式下持有一个一致性只读快照，**不阻塞前台并发读与常规写入**（仅在快照期间短暂延后 WAL checkpoint 截断），生成一个已清理碎片的事务级一致性备份副本：

- **触发时机**：每次 `bedtime` 睡前整理完成后自动触发一次（若当日未启用 `bedtime` 或处于 `departed` 态，亦可通过 `psyber backup` 手动触发）；内存单飞锁（`backupInFlight`）防止并发重入，备份失败仅记结构化告警日志，绝不中断主服务。
- **本地日命名与原子落盘**（严格走 `Clock`，绝不用 UTC `toISOString()`）：

```ts
export async function performSqliteBackup(db: Database, dataDir: string, clock: Clock): Promise<string> {
  const backupsDir = path.join(dataDir, "backups");
  await fs.mkdir(backupsDir, { recursive: true });

  const dateStr = localDay(clock.now(), clock.timeZone).replace(/-/g, ""); // 按实例本地时区取 YYYYMMDD
  const tmpFile = path.join(backupsDir, `psyber-${dateStr}.sqlite.tmp`);
  const targetFile = path.join(backupsDir, `psyber-${dateStr}.sqlite`);
  const latestLink = path.join(backupsDir, "psyber-latest.sqlite");

  try { await fs.unlink(tmpFile); } catch {}

  // 严格参数化执行 VACUUM INTO 到临时文件，再原子 rename，防断电留下半截备份
  db.run(`VACUUM INTO ?`, [tmpFile]);
  await fs.rename(tmpFile, targetFile);

  // 原子更新 psyber-latest.sqlite 软链指向最新完整备份
  const tmpLink = path.join(backupsDir, `.psyber-latest.${crypto.randomUUID()}.tmp`);
  await fs.symlink(path.basename(targetFile), tmpLink);
  await fs.rename(tmpLink, latestLink);

  // 按本地日历日执行保留轮转清理（当前实现 rotateDailyBackups(backupsDir, 7)；GFS 三级轮转待 Ring 1.5 启用）
  await rotateDailyBackups(backupsDir, 7);

  return targetFile;
}
```

### 4.2 备份保留与轮转策略（Ring 1 简单保留最近 7 份每日备份；GFS 三级轮转于 Ring 1.5 启用）

为防止单机磁盘被每日备份堆满，备份轮转器按实例本地日历日执行清理：

1. **保留最近 7 天的每日备份**：保证过去一周内任一天的状态均可无损还原；
2. **保留最近 4 周的周日备份**：按周维度保留一个月内的周快照；
3. **保留最近 12 个月的月末备份**：年维度归档；
4. 其余过期的 `psyber-YYYYMMDD.sqlite` 备份文件自动物理删除（永远不删 `psyber-latest.sqlite` 当前指向的目标文件）。

### 4.3 灾难恢复与换机迁移（CLI）

- **全量无损导出（严格区分默认导出与 `--include-private`）**：
  ```bash
  # 默认导出（不包含 private/ 上锁抽屉）
  psyber export --data-dir ~/.psyber/default --output ~/psyber-backup-20261120.tar.gz

  # 含上锁抽屉的完整换机导出（先留痕再热备打包）
  psyber export --data-dir ~/.psyber/default --output ~/psyber-full-20261120.tar.gz --include-private
  ```
  - **执行顺序与隐私红线**：
    1. 默认导出**绝不包含 `private/`**，仅打包 `VACUUM INTO` 生成的快照 sqlite、`memory/`（含 `.git`）、`media/`、`stickers/`、`DEPARTED.md`（若有）以及**脱敏 `config.json`**（剥离 `auth.devices` 与凭证引用，**必须保留 `instanceId`**，严禁打包 `credentials.json`）；
    2. 仅当显式传入 `--include-private` 时才纳入 `private/`，且严格按 **先向原库 SQLite `events` 写入 `privacy.peeked`（`channel: 'cli'`）→ 再执行 `VACUUM INTO` → 再打包** 的顺序执行（确保导出包内的数据库自身也忠实记录了此次拆封）；由于脱敏 `config.json` 保留了 `instanceId`，换机导入后 `.sealed` 日记可按 `Spec 02` §2.1 无损解封。
- **WAL 安全冷备还原（强制清理 `-wal`/`-shm` 防数据库损坏）**：
  - 推荐使用内置命令一键安全还原（自动检查服务已停止、备份坏库、删除 `-wal`/`-shm` 并拷贝恢复）：
    ```bash
    psyber stop
    psyber restore --input ~/.psyber/default/backups/psyber-latest.sqlite
    psyber start
    ```
  - 若手动命令行还原，**必须在拷贝前删除残留的 WAL 与 SHM 文件**（否则 SQLite 重启时会把旧 WAL 重放到好备份上直接冲坏数据库）：
    ```bash
    psyber stop
    rm -f ~/.psyber/default/psyber.sqlite-wal ~/.psyber/default/psyber.sqlite-shm
    cp ~/.psyber/default/backups/psyber-latest.sqlite ~/.psyber/default/psyber.sqlite
    psyber start
    ```

### 4.4 云端加密备份、轮转与重启暂存恢复（`server/src/core/backup.ts` + `scripts/backup.ts`）

- **加密核心快照（`PSYBENC1`）**：`PSYBENC1`（8B）+ `salt`（32B）+ `iv`（12B）+ `authTag`（16B）+ `AES-256-GCM` 密文（`scrypt` 异步派生，`N=16384, r=8, p=1`）。新加密/保存口令最小长度 `8` 位（解密兼容任意非空口令）；口令仅存 `0600 credentials.json`（`backupPassphrase`），绝不进 `config.json`、日志或快照包。
- **快照内容与脱敏边界**：包含 `VACUUM INTO` 一致性 `psyber.sqlite`、`memory/`（含 `.git`）、`desk/`、`private/`、`user_drawer/`、`DEPARTED.md`（若有）、`manifest.json`（含必填 `sqliteSha256`）与脱敏 `config.json`（**剥离 `auth.devices` 与 `memoryMcp.tokens` 哈希**，保留 `instanceId`）；排除 `credentials.json`、`logs/`、`backups/`、`.tmp/`、`.pending_restore/`、`local_pair.json`。备份与解包全程拒绝符号链接、硬链接、`..`/绝对路径逃逸及 `targetDir` 落入 `dataDir` 内部。
- **轻轮转与增量媒体镜像**：
  - `rotateCloudSnapshots(dir, keepDaily, keepWeekly)` 保留最新 `keepDaily` 份（1..90，默认 7），并在 `keepDaily` 之外**额外**保留最近 `keepWeekly` 个尚未被日快照覆盖的 ISO 周内各自最新的一份锚点（0..52，默认 4）；
  - `media/`、`stickers/`、`library/` 默认以单份只增不删方式增量镜像至 `<targetRootDir>/assets/`（对非内容寻址目录按大小 + `mtimeMs` 判定变更，避免同长度改写漏同步）。
- **单飞锁与安全恢复**：
  - 本地 `VACUUM INTO` 热备、云端快照与一键导出共享按 `dataDir` 隔离的单飞锁，避免并发抢占与内存峰值；
  - 离线 CLI（`bun run restore`）直接执行 `restoreFromEncryptedSnapshot`：先验清单/文件头/必填 `sqliteSha256` 与 tar 条目安全，再将旧库（含 `-wal`/`-shm`）及旧核心目录留存到 `backups/pre-restore-<ts>*` 后原子切换，失败自动回滚；
  - 在线接口 `POST /api/v1/backup/import` 绝不在活跃 `bun:sqlite` 句柄下覆盖主库，而是调用 `stageEncryptedSnapshotRestore` 校验后落盘 `.pending_restore/`，于下次 `bootPsyberRuntime` 在打开 `config.json` / `psyber.sqlite` 之前由 `applyPendingRestore` 原子应用（并保留当前磁盘的 `auth.devices` 与 `memoryMcp.tokens`）。

---

## 5. 服务端启动编排、自愈与 CLI 运维命令集

### 5.1 服务端启动生命周期（`bootPsyberRuntime` @ `server/src/index.ts`）

服务单进程启动时严格按顺序执行下列阶段（自定义 `PSYBER_DATA_DIR` 时还会写入 `~/.psyber/active_local_pair.json` 供本机桌面客户端自动发现免码连入），任意强前置条件失败则打印结构化错误并安全退出：

```text
[Stage 1: Config & Credential] ──► 应用 .pending_restore/ 暂存恢复（若有）后加载 config.json（首次生成 instanceId），检查 credentials.json (0600)
       │
[Stage 2: Storage Init] ─────────► 创建基础目录骨架 (media, stickers, backups, logs, memory/*, .tmp；private/ 首次写抽屉时懒创建)
       │
[Stage 3: SQLite & Migrations] ──► 打开 psyber.sqlite (WAL 模式)，执行 core/db.ts 内联迁移 (v1–v6)
       │
[Stage 4: Git Sandbox Init] ─────► 检查 memory/.git (无则 git init 并配置 Psyber Resident 本地作者)
       │
[Stage 5: Crash Recovery] ───────► 清理 .tmp/，检查并释放 index.lock，仅对已跟踪白名单脏卡片兜底提交
       │
[Stage 6: Index Reconciliation] ─► 扫描 memory/ 增量刷新 card_index/card_fts/card_links，异步排队补齐向量
       │
[Stage 7: Extension Async Boot] ──► 异步连接启用的外部 MCP 服务（单服 10s 超时，失败不阻塞）
       │
[Stage 8: Engine & HTTP Start] ──► 绑定 Hono 端口；启动 Circadian 心跳与感知采样，补跑昨夜遗漏整理（非 mcpOnly 且非 departed）
```

> **Stage 8 守卫**：若当前 `door.state === "departed"`（对齐 `Spec 03` §1.3 只读停机），跳过 Circadian 心跳、主动唤醒、静默整理与模型预热，仅提供只读 HTTP 接口；若处于未配置 `slots.chat` 的初生状态，跳过模型预热，等待用户通过 Genesis 向导或 OAuth 完成配置。任何开局静默预热均异步执行，绝不阻塞端口监听。

### 5.2 崩溃自愈守卫（Crash Recovery Guard，与 `Spec 02` §5.3 严格对齐）

针对电脑突发断电、`kill -9` 强杀导致的环境脏状态：
1. **清理孤儿锁**：检查 `<dataDir>/memory/.git/index.lock`，确认当前系统中无正在运行的 `git` 子进程后，安全删除该锁文件；
2. **清理半死临时文件**：清空 `<dataDir>/.tmp/` 下遗留的 `.tmp` 碎片；
3. **已跟踪卡片兜底认领（绝不误收未跟踪杂文件）**：若 `git status --porcelain` 检出上次崩溃残留的未提交改动，**仅暂存其中已跟踪（严格排除 `??` 未跟踪文件）且位于 `Spec 02` §1.1 写白名单内的记忆卡片路径**，执行一次安全兜底提交：
   `git commit -m "recovery(memory): preserve uncommitted changes on startup"`
   并立即刷新增量索引（若仅有未跟踪文件则不提交）；若崩溃恰好发生在 C2.7 复核前，由于 `task_cursors` 尚未推进，下次整理轮会自动幂等重跑对账并收敛，既不丢数据也不跳过游标。

### 5.3 环境变量、开源一键启动与 CLI 运维命令统一映射

#### 环境变量速查表

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PSYBER_DATA_DIR` | `~/.psyber/default` | 单个 Psyber 数据目录（**开发试跑与自动化测试一律使用 `~/.psyber/test`**，遵守 `AGENTS.md` 隔离红线） |
| `PSYBER_PORT` | `3721` | Hono HTTP / SSE 监听端口 |
| `PSYBER_HOST` | `0.0.0.0` | 监听地址（默认局域网可达供移动端扫码直连，仅本机使用可设为 `127.0.0.1`） |

#### 开源一键启动与 `server/package.json` 脚本映射表

当前仓库未注册全局 `bin.psyber` 或 `src/cli/`，所有运维与评测脚本均通过 `cd server && bun run <script>` 执行（以下为实际已落地的脚本清单；`stop`/`status`/`memory:reindex` 留待后续运维 CLI 补充）：

```bash
# 开源本地一键启动（克隆仓库后两行命令即可跑起后端并扫码配对）
cd server && bun install
bun run start    # 首次无已配对设备时自动打印 8 位一次性配对码与终端二维码
```

| `bun run` 脚本 | 实际入口与参数 | 说明 |
| :--- | :--- | :--- |
| `bun run start` | `src/index.ts`（支持 `--pair`、`--mcp-only`） | 启动单进程后端（`--mcp-only` 或 `PSYBER_MEMORY_MCP=1` 仅运行对外记忆 MCP） |
| `bun run pair` | `src/index.ts --pair` | 启动并强制生成新一次性 8 位配对码与终端二维码 |
| `bun run mcp` | `scripts/memory_mcp.ts` | 对外记忆 MCP 状态查询、启停（`enable --mode read_write --replay` / `disable`）与令牌管理 |
| `bun run mcp:stdio` | `scripts/mcp_stdio.ts` | 本地 `stdio` 透明转发桥（转发至本机 `/mcp`） |
| `bun run replay` | `scripts/replay.ts` | 历史对话导入与自动化整理回放（支持 `--status`/`--init`/`--import-only`/`--mode`/`--all`） |
| `bun run eval:recall-replay` | `scripts/eval_recall_replay.ts` | 闲聊回放离线召回评测（`prepare` / `grade` / `apply-review` / `run`） |
| `bun run radar:dryrun` | `scripts/dryrun_radar.ts` | 只读记忆体检雷达离线试跑 |
| `bun run pulse:dryrun` | `scripts/dryrun_pulse.ts` | 周期脉冲唤醒门控离线试跑 |
| `bun run audit:secrets` | `scripts/audit_secrets.ts` | 只读审计 `memory/` 与 `events` 中的疑似明文凭证 |
| `bun run backup` | `scripts/backup.ts backup`（支持 `--dry-run`/`--data-dir`/`--target`/`--passphrase`） | 手动执行云端加密快照与媒体增量镜像（缺目录直接报错，绝不误建空库） |
| `bun run restore` | `scripts/backup.ts restore`（`--input`/`--assets`/`--to`/`--passphrase`） | 离线解密校验并安全冷恢复加密快照（含 `pre-restore` 留存与 `-wal`/`-shm` 清理） |
| `bun test` / `bun run typecheck` | `bun test` / `tsc --noEmit` | 离线测试套件与 TS 静态类型检查 |

---

## 6. Spec 05 出口验收清单（按 Ring 1 / Ring 1.5 分期对照）

### Ring 1 必过验收
- [ ] 虚拟时钟 `VirtualClock` 实现完成，支持 `advance()` 与 `jumpToWallClock()`，全库（含热备与轮转）无未受控的裸 `Date.now()` / UTC `toISOString()`；
- [ ] 离线测试 Mock 体系全绿：`MockChatModel`（含流式 `thinking_delta` / `AbortSignal` / 错误模拟）、`MockEmbeddingModel`、`MockNotificationProvider` 100% 离线运行；
- [ ] Ring 1 必过 5 套核心主链路离线测试全绿（`cd server && bun test`）；
- [ ] 启动 8 步编排严密（含未配置 `chat` 守卫）、崩溃残留 `index.lock` 自动清理、仅对已跟踪白名单脏卡片兜底提交（排除 `??` 未跟踪文件）；
- [ ] SQLite `VACUUM INTO` 本地日原子热备与保留最近 7 份轮转、环境变量（含 `PSYBER_DATA_DIR=~/.psyber/test`）与基础启动/配对脚本贯通。

### Ring 1.5 扩展验收
- [ ] 三时区矩阵自动化回归通过：`Asia/Shanghai` 跨日、`America/New_York` 夏令时 23h/25h 免疫、`Europe/London` ISO 周判定全绿；
- [ ] 全量契约测试套件与三时区矩阵全绿（`cd server && bun test`）；
- [ ] GFS 三级轮转、`psyber restore` 清理 `-wal`/`-shm` 还原与 `psyber export --include-private` 先记 `privacy.peeked` 再热备全绿。
