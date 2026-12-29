import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Database } from "bun:sqlite";
import type { Hono } from "hono";
import { createApp, toTimelineItem } from "./api/app.ts";
import {
  DEFAULT_DISCOVERY_PORT,
  getLanUrls,
  startLanDiscoveryResponder,
  type LanDiscoveryResponder,
} from "./api/discovery.ts";
import { PairingManager, buildPairQrPayload, isLoopbackIp } from "./api/pairing.ts";
import { renderTerminalQr } from "./api/qr.ts";
import {
  applyPendingRestore,
  performCloudBackup,
  performSqliteBackup,
  type CloudBackupStatus,
} from "./core/backup.ts";
import { SystemClock, localDateStartMs, localDateTime, localDay, type Clock } from "./core/clock.ts";
import {
  DEFAULT_CIRCADIAN_CONFIG,
  initDataDir,
  loadOrCreateConfig,
  mergeCinemaConfig,
  mergeCircadianConfig,
  mergeHubConfig,
  mergeMemoryMcpConfig,
  mergePerceptionConfig,
  mergePulseConfig,
  saveConfig,
  type PsyberConfig,
} from "./core/config.ts";
import { loadCredentials } from "./core/credentials.ts";
import { openDatabase, runMigrations } from "./core/db.ts";
import {
  cleanupTransientLocks,
  initMemoryGitRepo,
  recoverUncommittedTrackedCards,
} from "./core/git.ts";
import { MediaStore } from "./core/media.ts";
import { runMediaCleanup, type MediaCleanupResult } from "./core/media_cleanup.ts";
import { AsyncMutex } from "./core/mutex.ts";
import { stripFrontmatter } from "./core/prompts.ts";
import { ulid } from "./core/ulid.ts";
import {
  generateCinemaRelayDigest,
  isCinemaDigestSlotConfigured,
  loadCinemaPriorContext,
  lookupSessionCastNames,
  maybeRefreshCinemaRunningSynopsis,
} from "./engine/digest.ts";
import { DirectEngine, type RolloverReason } from "./engine/direct.ts";
import {
  evaluateAndRunReflect,
  maybeRunReflectAfterBedtime,
  type DecisionClient,
  type ReflectScope,
  type ReflectTaskOutcome,
} from "./engine/reflect.ts";
import { SseHub } from "./engine/sse.ts";
import {
  runMemoryTidyTask,
  type HotTidySessionContext,
  type TidyTaskOutcome,
  type TidyTaskType,
} from "./engine/tidy.ts";
import { syncStaticStickers } from "./expression/stickers.ts";
import { registerBashTool } from "./extensions/bash.ts";
import {
  CinemaActivityPlugin,
  isCinemaSoloSession,
  type ActivitySessionView,
  type CinemaEndedSummary,
  type CinemaProcessSpawner,
  type CinemaRelayDigester,
  type CinemaRelayHarvestResult,
} from "./extensions/cinema.ts";
import {
  createDigestPlotSynthesizer,
  type HubPlotSynthesizerFn,
} from "./extensions/hub/plot_synthesizer.ts";
import { HubService } from "./extensions/hub/service.ts";
import { normalizeMatchKey } from "./extensions/hub/types.ts";
import { CompositeActivityProvider, ReadingActivityPlugin } from "./extensions/hub/reading.ts";
import { registerHubTools } from "./extensions/hub/tools.ts";
import { registerChatHistoryTool } from "./extensions/chat_history.ts";
import { registerCustomizeTool } from "./extensions/customize.ts";
import { registerFsTools } from "./extensions/fs_tools.ts";
import { SpaceService } from "./extensions/space/service.ts";
import { registerSpaceTools } from "./extensions/space/tools.ts";
import { registerMemoryHistoryTool } from "./extensions/memory_history.ts";
import { registerMemorySchemaTool } from "./extensions/memory_schema.ts";
import { registerScheduleTool } from "./extensions/schedule.ts";
import { registerGenerateImageTool } from "./extensions/generate_image.ts";
import { registerUserPromptHistoryTool } from "./extensions/user_prompt_history.ts";
import { registerViewMediaTool } from "./extensions/view_media.ts";
import { registerMusicListenTool } from "./extensions/music/listen.ts";
import { registerWebFetchTool, type UrlGuardOptions } from "./extensions/web_fetch.ts";
import { syncWebSearchToolRegistration } from "./extensions/web_search.ts";
import { syncWorldWebcamToolRegistration, WorldWebcamService, type WorldWebcamDeps } from "./extensions/world_webcam.ts";
import { McpManager, type McpManagerDeps } from "./extensions/mcp.ts";
import type { NcmApiClient } from "./extensions/music/netease_provider.ts";
import { MusicService, registerMusicTools } from "./extensions/music/service.ts";
import {
  ModelProbeCacheStore,
  type MediaModality,
  type ResolvedModelCapabilities,
} from "./llm/capabilities.ts";
import { ModelCatalogService } from "./llm/catalog.ts";
import type { ChatModelClient } from "./llm/client.ts";
import { DynamicDecisionClient, LlmFallbackDecisionClient } from "./llm/decision.ts";
import { DynamicEmbeddingClient, type EmbeddingClient } from "./llm/embedding.ts";
import type { AudioDigestClient } from "./llm/audio_digest.ts";
import { DynamicMediaDigestClient, type MediaDigestClient } from "./llm/media_digest.ts";
import { synthesizeLegacyCapabilities } from "./llm/modality_router.ts";
import { DynamicImageGenClient, type ImageGenClient } from "./llm/image_gen.ts";
import { DynamicChatModel, type ResolvedByokSlot } from "./llm/router.ts";
import { findUpcomingCoreDates } from "./memory/dates.ts";
import { filterActiveStateMarkdown } from "./memory/frontmatter.ts";
import { readIdentityProfile } from "./memory/genesis.ts";
import { scanEpisodeIndexes } from "./memory/gist.ts";
import { MemoryIndex } from "./memory/index.ts";
import { listMemorySubdirsSummary } from "./memory/radar.ts";
import { MemoryTools, isAllowedWritePath } from "./memory/tools.ts";
import {
  evaluateHeartbeat,
  getLogicalNightDate,
  getSleepWindowEndMs,
  getSleepWindowStatus,
  type HeartbeatDecision,
} from "./mood/circadian.ts";
import {
  appendPulseLog,
  evaluatePulseHardGate,
  evaluatePulseWakeGate,
  evaluateSolitudeHardGate,
  evaluateSolitudeWakeGate,
  type PulseHardGateInput,
  type PulseSnapshotInput,
  type PulseTodayWakeTrace,
} from "./mood/pulse.ts";
import {
  AWAKE_WINDOW_MS,
  PENDING_NOTIFICATION_MAX_RETRIES,
  PENDING_NOTIFICATION_RETRY_BACKOFF_MS,
  PENDING_TRIGGER_MAX_RETRIES,
  PENDING_TRIGGER_RETRY_BACKOFF_MS,
  ResidentScheduleStore,
  computeNextScheduleDelayMs,
  evaluateDnd,
  evaluateMatchingTriggers,
  findPendingDue,
  formatCompactTime,
  renderDeliveredDueBlock,
  renderScheduleContextLine,
  type PendingTriggerItem,
  type PendingTriggerReason,
  type TriggerSignalInput,
} from "./mood/schedule.ts";
import {
  NotificationHub,
  type NotificationPayload,
} from "./notifications/hub.ts";
import { buildAmbientPulseDates, loadCalendarOverridesSync } from "./perception/ambient.ts";
import { isHabitQuietPaused } from "./perception/habit_profile.ts";
import { HousePresenceTracker } from "./perception/house_presence.ts";
import { PerceptionHub } from "./perception/hub.ts";
import type {
  DeskSample,
  PerceptionSignalEvent,
  PerceptionSnapshot,
} from "./perception/types.ts";
import { EventStore } from "./store/events.ts";
import { ToolRegistry, registerCoreTier1Tools } from "./tools/registry.ts";

export function resolveDataDir(): string {
  const raw = process.env.PSYBER_DATA_DIR || "~/.psyber/default";
  if (raw.startsWith("~/")) {
    return path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
}

export { DynamicChatModel } from "./llm/router.ts";

export interface BootOptions {
  dataDir?: string;
  promptsDir?: string;
  builtinStickersDir?: string;
  version?: string;
  /** 可注入虚拟时钟，供离线测试快进时间 */
  clock?: Clock;
  /** 可注入对话模型客户端，供离线测试阻断外网调用 */
  chatModel?: ChatModelClient;
  /** 可注入附件摘要模型客户端（供离线测试验证 digest 槽位） */
  digestModel?: ChatModelClient;
  /** 可注入伴看剧情摘要模型客户端（供离线测试验证 cinema_digest 槽位；未传时回落 digestModel） */
  cinemaDigestModel?: ChatModelClient;
  /** 可注入写后独立复核模型客户端（C2.7 Stage B，供离线测试或覆盖配置槽位） */
  reviewModel?: ChatModelClient;
  /** 可注入音频摘要客户端（供离线测试验证系统音频理解） */
  audioDigestClient?: AudioDigestClient;
  /** 整理与反思轮的单步瞬时错误退避延迟（离线测试注入 chatModel 时默认空数组不等待） */
  tidyRetryDelaysMs?: number[];
  /** 可注入决策模型客户端（供离线测试验证反思门控） */
  decisionClient?: DecisionClient;
  /** 可注入向量嵌入客户端（供离线测试或覆盖配置槽位） */
  embeddingClient?: EmbeddingClient;
  /** 可注入生图模型客户端（供离线测试或覆盖配置槽位） */
  imageGenClient?: ImageGenClient;
  /** 可注入桌面通知发送器，供离线测试阻断系统弹窗 */
  desktopSender?: (payload: NotificationPayload) => Promise<void>;
  /** 可注入桌面状态采样器（用于离线测试替代本机 macOS ioreg/lsappinfo） */
  deskSampler?: () => Promise<DeskSample | null>;
  /** 可注入网易云 API 客户端，供离线测试阻断外网 */
  ncmClient?: NcmApiClient;
  /** 可注入 fetch 实现，供离线测试阻断外网请求 */
  fetchImpl?: typeof fetch;
  /** 可注入看风景 URL 守卫选项（仅离线测试跳过 DNS 解析） */
  worldWebcamUrlGuard?: UrlGuardOptions;
  /** 观影伴看（cinema）子进程启动器与生命周期参数（默认禁用在 mock fetch 测试里误拉真实系统进程） */
  cinemaProcessSpawner?: CinemaProcessSpawner;
  cinemaAllowAutoSpawn?: boolean;
  cinemaStartPollIntervalMs?: number;
  cinemaKillGraceMs?: number;
  /** 可注入模型探测工厂，供 /api/v1/llm/test 离线测试 */
  llmTestClientFactory?: (resolved: ResolvedByokSlot) => ChatModelClient;
  /** 可注入外部 MCP 客户端工厂与超时配置，供离线单测验证 */
  mcpClientFactory?: McpManagerDeps["clientFactory"];
  mcpHandshakeTimeoutMs?: number;
  mcpReconnectDelaysMs?: number[];
  /** 同步工具审批超时（毫秒，默认 120_000） */
  approvalTimeoutMs?: number;
  /** ask_user 互动卡片等待超时（毫秒，默认 300_000） */
  askUserTimeoutMs?: number;
  /** 可注入 bash 内置 trash 废纸篓目录，供离线测试隔离避免触碰真实废纸篓 */ 
  bashTrashDir?: string;
  /** 是否启动后台定时心跳（生产默认 true，单测可传 false 后手动调用 tickHeartbeat） */
  startHeartbeatTimer?: boolean;
  /** 启动发现昨夜因关机错过 bedtime 时是否自动在后台补跑（默认 true） */
  catchUpMissedBedtime?: boolean;
  /** 自定义客户端真实 IP 解析器（生产环境由 Bun.serve server.requestIP 注入） */
  getClientIp?: (req: Request) => string;
  /** 返回扫码二维码所需的候选局域网 URL 列表 */
  getPairUrls?: () => string[];
  /** 显式放行的浏览器 Origin 白名单 */
  allowedOrigins?: string[];
  /** HTTP 服务端口（用于写入 0600 local_pair.json） */
  httpPort?: number;
  /** 传输协议（http 或 https） */
  protocol?: "http" | "https";
  /** 是否写入 0600 local_pair.json 供本机桌面端免码配对（生产启动默认 true，单测默认 false） */
  writeLocalPairFile?: boolean;
  /** 可选：额外写入用户级活跃实例指针（如 ~/.psyber/active_local_pair.json），供自定义 PSYBER_DATA_DIR 切换实例时本机桌面端自动识别 */
  activeLocalPairPath?: string;
  /** 纯记忆 MCP 模式（仅本次进程强制开启 /mcp 并暂停内部 Psyber 活动，不覆写磁盘 config.json 开关） */
  mcpOnly?: boolean;
}

export interface CinemaRelayTickResult {
  relay: CinemaRelayHarvestResult;
  proactiveWake: "none" | "disabled" | "blocked" | "replied" | "silent" | "error";
  blockReason?: string;
}

export interface PsyberRuntime {
  app: Hono;
  dataDir: string;
  config: PsyberConfig;
  clock: Clock;
  db: Database;
  events: EventStore;
  memoryIndex: MemoryIndex;
  media: MediaStore;
  mcp: McpManager;
  cinema: CinemaActivityPlugin;
  reading: ReadingActivityPlugin;
  music: MusicService;
  hub: HubService;
  space: SpaceService;
  registry: ToolRegistry;
  perception: PerceptionHub;
  pairing: PairingManager;
  sse: SseHub;
  notifications: NotificationHub;
  engine: DirectEngine;
  /** 手动触发一次作息心跳判定（用于测试或 CLI 调试） */
  tickHeartbeat: () => Promise<
    | HeartbeatDecision
    | { action: "alarm"; by: "alarm" | "daily"; key: string; reason: string; budgeted: boolean }
    | { action: "dnd_release"; count: number; reason: string }
    | {
        action: "trigger_catchup";
        triggerId: string;
        firedKey: string;
        reason: string;
        mergedTriggerIds?: string[];
      }
  >;
  /** 手动触发一次观影防溢出静默接力与可选主动搭话巡检（用于测试或 CLI 调试） */
  tickCinemaRelay: () => Promise<CinemaRelayTickResult>;
  /** 将异步记忆整理任务排入单队列（自动去重，不阻塞前台对话） */
  enqueueTidy: (taskType: TidyTaskType, nightDate?: string, maxSeq?: number | null) => Promise<TidyTaskOutcome | null>;
  /** 手动触发一次日/周深度反思门控与执行（用于测试或 CLI 调试） */
  triggerReflect: (scope: ReflectScope, targetDay?: string) => Promise<ReflectTaskOutcome>;
  /** 手动触发一次 SQLite VACUUM INTO 本地日原子热备 */
  triggerBackup: () => Promise<string | null>;
  /** 手动触发一次引用感知的媒体仓分级清理 */
  triggerMediaCleanup: () => Promise<MediaCleanupResult | null>;
  /** 等待当前队列中的异步整理与备份任务收尾（可选超时毫秒，避免停机无限阻塞） */
  waitForIdle: (timeoutMs?: number) => Promise<boolean>;
  /** 从磁盘 config.json 重新加载 memoryMcp 配置并应用出差/回家状态交接（供 CLI 热重载使用） */
  reloadMemoryMcpConfigFromDisk: () => Promise<void>;
  /** 优雅停机：停心跳、断 SSE、删本机凭证、等后台收尾、关数据库连接 */
  stop: (opts?: { waitTimeoutMs?: number }) => Promise<void>;
}

/**
 * 装配并启动单进程 Psyber 运行时（对齐 Spec 05 §5.1 8 步启动编排）：
 * - 数据目录初始化、Git 沙箱与崩溃自愈
 * - SQLite 迁移、记忆索引、静态贴纸同步
 * - PairingManager、MediaStore、NotificationHub、circadian 心跳（支持热更新）、单队列 tidy 与每日 VACUUM INTO 热备
 */
export async function bootPsyberRuntime(opts: BootOptions = {}): Promise<PsyberRuntime> {
  const dataDir = opts.dataDir ?? resolveDataDir();
  const promptsDir = opts.promptsDir ?? path.resolve(import.meta.dir, "../../prompts");
  const builtinStickersDir = opts.builtinStickersDir ?? path.resolve(import.meta.dir, "../../stickers");
  const version = opts.version ?? "0.1.0";

  // Stage 1–5: 目录骨架、崩溃清理、待生效恢复应用、Git 沙箱自愈、配置与 SQLite 迁移
  await initDataDir(dataDir);
  await cleanupTransientLocks(dataDir);
  const bootClock = opts.clock ?? new SystemClock();
  const appliedRestore = await applyPendingRestore(dataDir, bootClock.now());
  if (appliedRestore) {
    console.log(
      `[psyber] Applied pending backup restore (${appliedRestore.manifest.localDay}): ${appliedRestore.restoredItems.join(", ")}`,
    );
  }
  await initMemoryGitRepo(dataDir);
  await recoverUncommittedTrackedCards(dataDir, isAllowedWritePath);

  const config = await loadOrCreateConfig(dataDir, bootClock.now());
  if (opts.mcpOnly) {
    config.memoryMcp = mergeMemoryMcpConfig(config.memoryMcp, { enabled: true });
  }
  const isMemoryMcpActive = () => Boolean(opts.mcpOnly || config.memoryMcp?.enabled);
  // 未注入测试时钟时使用动态读取 config.timezone 的 SystemClock，避免业务层裸调 Date.now()
  const clock: Clock = opts.clock ?? new SystemClock(() => config.timezone);

  const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
  runMigrations(db, clock.now());

  // Stage 6: 记忆索引与静态贴纸同步（先同步仓库内置贴纸包，再同步用户 dataDir/stickers）
  const memoryIndex = new MemoryIndex(db, dataDir, clock);
  await memoryIndex.reindexAll();
  await syncStaticStickers(db, dataDir, clock, { builtinStickersDir });

  // Stage 7: 装配事件仓、媒体仓、配对管理器、记忆工具、SSE 与离线通知中心
  const events = new EventStore(db, clock);
  const media = new MediaStore(db, dataDir);
  const pairing = new PairingManager(clock);
  const localSecret = pairing.issueLocalSecret();
  const localPairPath = path.join(dataDir, "local_pair.json");
  const activeLocalPairPath = opts.activeLocalPairPath;
  const writePrivateJson = async (targetPath: string, content: string) => {
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
    await fs.writeFile(tmpPath, content, { mode: 0o600 });
    await fs.chmod(tmpPath, 0o600).catch(() => {});
    await fs.rename(tmpPath, targetPath);
    await fs.chmod(targetPath, 0o600).catch(() => {});
  };
  if (opts.writeLocalPairFile) {
    const payload = JSON.stringify(
      {
        secret: localSecret,
        port: opts.httpPort ?? 3721,
        host: "127.0.0.1",
        protocol: opts.protocol ?? "http",
        instanceId: config.instanceId,
        pid: process.pid,
        updatedAt: clock.now(),
      },
      null,
      2,
    );
    await writePrivateJson(localPairPath, payload);
    if (activeLocalPairPath && path.resolve(activeLocalPairPath) !== path.resolve(localPairPath)) {
      await writePrivateJson(activeLocalPairPath, payload).catch(() => {});
    }
  }
  const housePresence = new HousePresenceTracker({
    clock,
    cursors: events,
    getConfig: () => config,
  });

  const space = new SpaceService({
    dataDir,
    db,
    events,
    clock,
    getInstanceId: () => config.instanceId,
    onUserDeskActivity: (info) => housePresence.recordDeskActivity(info),
  });
  await space.ensureDirs();
  await space.migrateLegacySealedDrawer();

  const memoryTools = new MemoryTools(dataDir, memoryIndex, clock);
  let onDepartedHook: (() => void) | null = null;
  const isDeparted = (): boolean => config.door.state === "departed";
  const registry = new ToolRegistry();
  let mcpRef: McpManager | null = null;
  registerCoreTier1Tools(registry, {
    memoryTools,
    events,
    clock,
    getConfig: () => config,
    saveConfig: (cfg) => saveConfig(dataDir, cfg),
    dataDir,
    onDeparted: () => onDepartedHook?.(),
    readPrivateFile: (relPath) => space.readResidentPrivateFile(relPath),
    callBrowserToolDirect: (serverId, toolName, args, signal) =>
      mcpRef
        ? mcpRef.callToolDirect(serverId, toolName, args, signal)
        : Promise.resolve({ ok: false, output: "外部 MCP 管理器尚未就绪" }),
    checkBrowserToolDirect: (serverId, toolName) =>
      mcpRef
        ? mcpRef.checkBrowserToolDirect(serverId, toolName)
        : { ok: false, reason: "外部 MCP 管理器尚未就绪" },
  });
  registerCustomizeTool(registry, {
    dataDir,
    media,
    events,
    clock,
    getConfig: () => config,
    saveConfig: (cfg) => saveConfig(dataDir, cfg),
    fetchImpl: opts.fetchImpl,
  });
  registerBashTool(registry, {
    dataDir,
    getConfig: () => config,
    trashDir: opts.bashTrashDir,
  });
  registerFsTools(registry, {
    dataDir,
    getConfig: () => config,
    spaceService: space,
  });
  registerSpaceTools(registry, {
    space,
    clock,
  });
  registerMemoryHistoryTool(registry, {
    dataDir,
  });
  registerMemorySchemaTool(registry, {
    promptsDir,
    getMemorySubdirsSummary: () => listMemorySubdirsSummary(path.join(dataDir, "memory")),
  });
  registerChatHistoryTool(registry, {
    events,
    clock,
  });
  registerUserPromptHistoryTool(registry, {
    events,
    clock,
  });
  const scheduleStore = new ResidentScheduleStore(events);
  let onScheduleUpdatedHook: () => void = () => {};
  registerScheduleTool(registry, {
    clock,
    getConfig: () => config,
    scheduleStore,
    onScheduleUpdated: () => {
      onScheduleUpdatedHook();
    },
  });
  const imageGenClient: ImageGenClient =
    opts.imageGenClient ??
    new DynamicImageGenClient({
      dataDir,
      getConfig: () => config,
      fetchImpl: opts.fetchImpl,
    });
  registerGenerateImageTool(registry, {
    media,
    clock,
    imageGen: imageGenClient,
  });
  registerWebFetchTool(registry, {
    fetchImpl: opts.fetchImpl,
  });
  const webSearchDeps = {
    getConfig: () => config,
    loadCredentials: () => loadCredentials(dataDir),
    fetchImpl: opts.fetchImpl,
  };
  const initialCreds = await loadCredentials(dataDir);
  syncWebSearchToolRegistration(registry, config, initialCreds, webSearchDeps);
  registry.setDisabledTools(config.disabledTools ?? []);

  const modelCatalog = new ModelCatalogService(dataDir);
  await modelCatalog.loadFromDisk();
  const probeCache = new ModelProbeCacheStore(dataDir);
  await probeCache.loadFromDisk();
  // 仅在常规运行模式且缓存过期时异步静默刷新 models.dev 目录（单测关闭心跳时零外网请求）
  if (opts.startHeartbeatTimer !== false && modelCatalog.isStale(clock.now())) {
    void modelCatalog.syncFromRemote({ fetchImpl: opts.fetchImpl, nowMs: clock.now() });
  }

  // Stage 7b: 异步非阻塞挂载外部 MCP 桥接（强制 Tier 3，单服宕机绝不阻塞启动；出差模式开启时不连外部 MCP）
  const mcp = new McpManager({
    registry,
    dataDir,
    loadCredentials: () => loadCredentials(dataDir),
    fetchImpl: opts.fetchImpl,
    handshakeTimeoutMs: opts.mcpHandshakeTimeoutMs,
    reconnectDelaysMs: opts.mcpReconnectDelaysMs,
    clientFactory: opts.mcpClientFactory,
  });
  mcpRef = mcp;
  if (!isMemoryMcpActive()) {
    mcp.connectAllAsync(config.mcpServers ?? []);
  }

  const sse = new SseHub();
  let digestCinemaRelayHook: CinemaRelayDigester | undefined;
  let refreshCinemaSynopsisHook:
    | ((opts: {
        activitySessionId: string;
        title: string;
        episodeTitle?: string;
        verifiedCharacters?: string[];
        signal?: AbortSignal;
      }) => void)
    | undefined;
  let supportsAudioInputHook: () => boolean = () => false;
  let getChatCapabilitiesHook: () => ResolvedModelCapabilities | null = () => null;
  let getSyncProxyCapabilitiesHook: (modality: MediaModality) => ResolvedModelCapabilities | null = () => null;
  let audioDigestClientRef: AudioDigestClient | undefined;
  let mediaDigestClientRef: MediaDigestClient | undefined;
  let onCinemaSessionChangedHook: (session: { id: string } | null) => void = () => {};
  let onCinemaSessionHubSyncHook: (session: ActivitySessionView | null) => void = () => {};
  let onCinemaEndedHubHook: (summary: CinemaEndedSummary) => void = () => {};
  let onCinemaSoloEpisodeHook: (summary: CinemaEndedSummary) => void = () => {};
  let resolveCanonicalCinemaDramaHook: (rawDrama: string) => string | null = () => null;
  const cinema = new CinemaActivityPlugin({
    db,
    events,
    clock,
    dataDir,
    getConfig: () => config,
    getActiveSessionId: () => engineRef?.getActiveSessionId() ?? events.getActiveSessionState()?.sessionId ?? ulid(clock.now()),
    media,
    fetchImpl: opts.fetchImpl,
    allowAutoSpawn: opts.cinemaAllowAutoSpawn ?? (opts.cinemaProcessSpawner ? true : !opts.fetchImpl),
    spawnProcess: opts.cinemaProcessSpawner,
    startPollIntervalMs: opts.cinemaStartPollIntervalMs,
    killGraceMs: opts.cinemaKillGraceMs,
    digestRelaySegment: (o) =>
      digestCinemaRelayHook ? digestCinemaRelayHook(o) : Promise.resolve(null),
    refreshRunningSynopsis: (o) => {
      refreshCinemaSynopsisHook?.(o);
    },
    getChatCapabilities: () => getChatCapabilitiesHook(),
    getSyncProxyCapabilities: (modality) => getSyncProxyCapabilitiesHook(modality),
    supportsAudioInput: () => supportsAudioInputHook(),
    audioDigestClient: {
      canSummarize: () =>
        Boolean(
          mediaDigestClientRef
            ? mediaDigestClientRef.canSummarizeModality("audio", "foreground")
            : audioDigestClientRef?.canSummarize
              ? audioDigestClientRef.canSummarize()
              : audioDigestClientRef,
        ),
      summarizeAudio: (input) =>
        mediaDigestClientRef
          ? mediaDigestClientRef.summarizeAudio(input, "foreground")
          : audioDigestClientRef
            ? audioDigestClientRef.summarizeAudio(input)
            : Promise.resolve(null),
    },
    promptsDir,
    resolveCanonicalDrama: (rawDrama) => resolveCanonicalCinemaDramaHook(rawDrama),
    onSessionUpdated: (session) => {
      onCinemaSessionChangedHook(session);
      onCinemaSessionHubSyncHook(session);
      sse.emit("activity.updated", { session });
    },
    onActivityEnded: (summary) => {
      onCinemaEndedHubHook(summary);
    },
    onSoloEpisodeCompleted: (summary) => {
      onCinemaSoloEpisodeHook(summary);
    },
    onProposalsUpdated: (proposals) => {
      sse.emit("cinema.proposals.updated", { proposals });
    },
  });
  cinema.registerTools(registry);

  let onMusicStateUpdatedHook: (
    state: ReturnType<MusicService["getState"]>,
    prev: ReturnType<MusicService["getState"]>,
  ) => Promise<void> = async () => {};
  const music = new MusicService({
    dataDir,
    db,
    clock,
    cursors: events,
    getConfig: () => config,
    ncmClient: opts.ncmClient,
    onStateBroadcast: (state, _prev, meta) => {
      sse.emit("music.updated", {
        state,
        ...(meta?.queueOnly ? { queueOnly: true } : {}),
      });
    },
    onResidentStateBroadcast: (playback, reason) => {
      sse.emit("music.resident_updated", {
        playback,
        ...(reason ? { reason } : {}),
      });
    },
    onHandoverEvent: (payload) => {
      sse.emit("music.handover", {
        handover: payload.handover,
        pendingCount: payload.pendingCount,
        ...(payload.action ? { action: payload.action } : {}),
      });
    },
    onPerceptionSync: async (state, prev) => {
      await onMusicStateUpdatedHook(state, prev);
    },
    onUserListenTogetherAnchor: (info) => {
      events.append({
        sessionId: "system",
        role: "system",
        kind: info.kind,
        content: info.content,
        metadata: info.metadata,
      });
    },
  });
  registerMusicTools(registry, music);

  const isInSleepWindow = () =>
    getSleepWindowStatus(clock.now(), config.timezone, config.circadian).inSleepWindow;

  let hubPlotSynthesizerHook: HubPlotSynthesizerFn | undefined;
  let hubDigestConfiguredHook: (() => boolean) | undefined;
  let onHubItemDeletedHook: ((itemId: string) => void) | undefined;
  const hub = new HubService({
    db,
    dataDir,
    clock,
    media,
    getConfig: () => config,
    saveOpenListConfig: async (nextOpenList) => {
      const nextHub = mergeHubConfig(config.hub, { openlist: nextOpenList });
      await saveConfig(dataDir, { ...config, hub: nextHub });
      config.hub = nextHub;
    },
    music,
    fetchImpl: opts.fetchImpl,
    synthesizePlot: (input) =>
      hubPlotSynthesizerHook ? hubPlotSynthesizerHook(input) : Promise.resolve(null),
    isDigestConfigured: () => (hubDigestConfiguredHook ? hubDigestConfiguredHook() : false),
    onUpdated: (itemId) => {
      sse.emit("hub.updated", { itemId });
    },
    onDeleted: (itemId) => {
      onHubItemDeletedHook?.(itemId);
    },
    onScreenAliasBound: ({ sourceAlias, canonicalTitle }) => {
      const active = cinema.getActiveSession();
      if (!active) return;
      const aliasKey = normalizeMatchKey(sourceAlias);
      if (!aliasKey) return;
      const activeDrama =
        typeof active.metadata?.dramaName === "string" ? active.metadata.dramaName.trim() : "";
      if (
        normalizeMatchKey(activeDrama) === aliasKey ||
        normalizeMatchKey(active.title) === aliasKey
      ) {
        void cinema.bindDramaAlias(sourceAlias, canonicalTitle).catch(() => {});
      }
    },
    onNoteOpenedByUser: (info) => {
      const anchor = info.anchorLabel?.trim() ? `（${info.anchorLabel.trim()}）` : "";
      events.append({
        sessionId: "system",
        role: "system",
        kind: "hub.note.opened",
        content: `对方拆阅了你在《${info.itemTitle}》${anchor}的剧透折叠批注`,
        metadata: {
          itemId: info.itemId,
          itemTitle: info.itemTitle,
          noteId: info.noteId,
          anchorLabel: info.anchorLabel,
          openedAt: clock.now(),
        },
      });
    },
    onNoteAddedByUser: (info) => {
      const anchor = info.anchorLabel?.trim() ? `（${info.anchorLabel.trim()}）` : "";
      const repliedToResident = info.repliedToActor === "resident";
      const excerpt =
        !info.lockedForResident && info.bodyExcerpt?.trim()
          ? `：「${info.bodyExcerpt.trim()}」`
          : "";
      const content = info.lockedForResident
        ? repliedToResident
          ? `对方回复了你在《${info.itemTitle}》${anchor}的批注（超出你当前进度，防剧透已折叠）`
          : `对方在《${info.itemTitle}》${anchor}留了一条新批注（超出你当前进度，防剧透已折叠）`
        : repliedToResident
          ? `对方回复了你在《${info.itemTitle}》${anchor}的批注${excerpt}`
          : `对方在《${info.itemTitle}》${anchor}留了一条新批注${excerpt}`;
      events.append({
        sessionId: "system",
        role: "system",
        kind: "hub.note.added",
        content,
        metadata: {
          itemId: info.itemId,
          itemTitle: info.itemTitle,
          itemKind: info.itemKind,
          noteId: info.noteId,
          noteType: info.noteType,
          anchorLabel: info.anchorLabel,
          replyToNoteId: info.replyToNoteId,
          repliedToActor: info.repliedToActor,
          lockedForResident: info.lockedForResident,
          ...(info.lockedForResident ? {} : { bodyExcerpt: info.bodyExcerpt }),
          addedAt: clock.now(),
        },
      });
    },
    onNoteAddedByResident: (info) => {
      const anchor = info.anchorLabel?.trim() || "";
      const kindLabel =
        info.itemKind === "book"
          ? "书房批注"
          : info.itemKind === "screen"
            ? "影院批注"
            : info.itemKind === "music"
              ? "唱片批注"
              : "架上批注";
      const title = info.itemTitle ? `${kindLabel} · 《${info.itemTitle}》` : kindLabel;
      let body: string;
      if (info.lockedForUser) {
        const loc = anchor || "后面进度";
        body = info.isReplyToUser
          ? `回复了你在${loc}的批注（防剧透已折叠）`
          : `在${loc}留了一条防剧透批注`;
      } else {
        const prefix = info.isReplyToUser
          ? anchor
            ? `回复了你在${anchor}的批注：`
            : "回复了你的批注："
          : anchor
            ? `在${anchor}留了批注：`
            : "留了一条新批注：";
        const excerpt = info.bodyExcerpt?.trim() || "（点击查看）";
        body = `${prefix}${excerpt}`;
      }
      // 睡眠窗或勿扰期间仍发 hub.updated 刷新未看角标，但不附带 noteEvent 避免客户端后台误弹通知
      const suppressNoteEvent = Boolean(config.userStatus?.undisturbed) || isInSleepWindow();
      sse.emit("hub.updated", {
        itemId: info.itemId,
        ...(suppressNoteEvent
          ? {}
          : {
              noteEvent: {
                noteId: info.noteId,
                itemId: info.itemId,
                itemTitle: info.itemTitle,
                itemKind: info.itemKind,
                noteType: info.noteType,
                anchorLabel: info.anchorLabel,
                isReplyToUser: info.isReplyToUser,
                lockedForUser: info.lockedForUser,
                ...(info.lockedForUser ? {} : { bodyExcerpt: info.bodyExcerpt }),
              },
            }),
      });
      void notifications.notify({
        kind: "hub_note",
        title,
        body,
      });
    },
    onUserBookProgress: (info) => {
      housePresence.recordBookProgress(info);
    },
  });
  const reading = new ReadingActivityPlugin({
    db,
    clock,
    hub,
    onSessionUpdated: (session) => {
      sse.emit("activity.updated", { session });
    },
  });
  onHubItemDeletedHook = (itemId) => {
    const active = reading.getActiveSession();
    if (active && (active.metadata.itemId as string | undefined) === itemId) {
      reading.end();
    }
  };
  registerHubTools(registry, hub);
  resolveCanonicalCinemaDramaHook = (rawDrama) => {
    if (!hub.isEnabled()) return null;
    const matched = hub.findItemByTitle("screen", rawDrama);
    return matched?.title?.trim() || null;
  };
  onCinemaSessionHubSyncHook = (session) => {
    hub.syncCinemaSession(session);
  };
  onCinemaEndedHubHook = (summary) => {
    hub.onCinemaSessionEnded(summary);
  };
  onCinemaSoloEpisodeHook = (summary) => {
    hub.onCinemaSoloEpisodeCompleted(summary);
  };

  registry.setDisabledTools(config.disabledTools ?? []);

  let onPerceptionSignalsHook: (signals: PerceptionSignalEvent[]) => Promise<void> = async () => {};
  let onPerceptionTimezoneChangedHook: (tz: string) => Promise<void> = async () => {};
  const perception = new PerceptionHub({
    db,
    dataDir,
    clock,
    cursors: events,
    getConfig: () => config,
    deskSampler: opts.deskSampler,
    fetchImpl: opts.fetchImpl,
    onSignals: (signals) => onPerceptionSignalsHook(signals),
    onTimezoneChanged: (tz) => onPerceptionTimezoneChangedHook(tz),
  });
  onMusicStateUpdatedHook = async (state, prev) => {
    const pCfg = perception.getConfig();
    if (!pCfg.enabled || !pCfg.music.enabled) return;
    if (state.soundTrackMode === "music" && state.isPlaying && state.currentTrack) {
      await perception
        .ingestReport({
          sensor: "music",
          value: "playing",
          title: state.currentTrack.title,
          artist: state.currentTrack.artist,
          source: "built_in",
        })
        .catch(() => {});
    } else {
      const curMusicSnap = perception.getSnapshot().music;
      const builtInWasPlaying =
        (prev.soundTrackMode === "music" && prev.isPlaying) ||
        (curMusicSnap?.state === "playing" && curMusicSnap.source === "built_in");
      if (builtInWasPlaying) {
        await perception
          .ingestReport({
            sensor: "music",
            value: "stopped",
            source: "built_in",
          })
          .catch(() => {});
      }
    }
  };
  const notifications = new NotificationHub({
    clock,
    getConfig: () => config,
    // 对齐 Spec 03 §3.1：仅计 foreground !== false 的活跃前台连接
    hasActiveForegroundClient: () => sse.foregroundSubscriberCount > 0,
    isInSleepWindow,
    getCredential: async (key) => {
      const creds = await loadCredentials(dataDir);
      return creds.channelTokens[key] ?? null;
    },
    desktopSender: opts.desktopSender,
    fetchImpl: opts.fetchImpl,
  });

  const chatModel =
    opts.chatModel ??
    new DynamicChatModel({
      dataDir,
      getConfig: () => config,
      slot: "chat",
      catalog: modelCatalog,
      probeCache,
      promptsDir,
    });
  const tidyModel =
    opts.chatModel ??
    new DynamicChatModel({
      dataDir,
      getConfig: () => config,
      slot: "memory_task",
      catalog: modelCatalog,
      probeCache,
      promptsDir,
    });
  const digestModel: ChatModelClient | undefined =
    opts.digestModel ??
    (opts.chatModel
      ? undefined
      : new DynamicChatModel({
          dataDir,
          getConfig: () => config,
          slot: "digest",
          catalog: modelCatalog,
          probeCache,
          promptsDir,
        }));
  const cinemaDigestModel: ChatModelClient | undefined =
    opts.cinemaDigestModel ??
    opts.digestModel ??
    (opts.chatModel
      ? undefined
      : new DynamicChatModel({
          dataDir,
          getConfig: () => config,
          slot: "cinema_digest",
          catalog: modelCatalog,
          probeCache,
          promptsDir,
        }));
  const mediaDigestClient: MediaDigestClient | undefined =
    opts.audioDigestClient || opts.chatModel
      ? undefined
      : new DynamicMediaDigestClient({
          dataDir,
          getConfig: () => config,
          catalog: modelCatalog,
          probeCache,
        });
  const audioDigestClient: AudioDigestClient | undefined =
    opts.audioDigestClient ?? mediaDigestClient;
  const resolveChatCapsForTools = (): ResolvedModelCapabilities | null => {
    if (chatModel.capabilities) return chatModel.capabilities;
    return synthesizeLegacyCapabilities({
      supportsImage: true,
      supportsAudio: Boolean(chatModel.supportsAudioInput),
      supportsVideo: false,
    });
  };
  const resolveSyncProxyCapsForTools = (modality: MediaModality): ResolvedModelCapabilities | null => {
    if (mediaDigestClient) {
      return mediaDigestClient.getCapabilities(modality, "foreground");
    }
    if (modality === "audio" && audioDigestClient) {
      const ok = audioDigestClient.canSummarize ? audioDigestClient.canSummarize() : true;
      if (ok) return synthesizeLegacyCapabilities({ supportsAudio: true });
    }
    return null;
  };
  supportsAudioInputHook = () => Boolean(chatModel.supportsAudioInput);
  getChatCapabilitiesHook = resolveChatCapsForTools;
  getSyncProxyCapabilitiesHook = resolveSyncProxyCapsForTools;
  audioDigestClientRef = audioDigestClient;
  mediaDigestClientRef = mediaDigestClient;
  registerViewMediaTool(registry, {
    media,
    getChatCapabilities: resolveChatCapsForTools,
    getSyncProxyCapabilities: resolveSyncProxyCapsForTools,
    mediaDigestClient,
    supportsAudioInput: () => Boolean(chatModel.supportsAudioInput),
    audioDigestClient,
    promptsDir,
  });
  registerMusicListenTool(registry, music, {
    media,
    clock,
    getChatCapabilities: resolveChatCapsForTools,
    getSyncProxyCapabilities: resolveSyncProxyCapsForTools,
    mediaDigestClient,
    supportsAudioInput: () => Boolean(chatModel.supportsAudioInput),
    audioDigestClient,
    promptsDir,
    fetchImpl: opts.fetchImpl,
  });
  const worldWebcamService = new WorldWebcamService({
    loadCredentials: () => loadCredentials(dataDir),
    dataDir,
    media,
    clock,
    fetchImpl: opts.fetchImpl,
    urlGuard: opts.worldWebcamUrlGuard,
    onWindowUpdated: (window) => {
      sse.emit("webcam_window.updated", { window });
    },
  });
  const worldWebcamDeps: WorldWebcamDeps = {
    loadCredentials: () => loadCredentials(dataDir),
    dataDir,
    media,
    clock,
    getChatCapabilities: resolveChatCapsForTools,
    getSyncProxyCapabilities: resolveSyncProxyCapsForTools,
    mediaDigestClient,
    promptsDir,
    fetchImpl: opts.fetchImpl,
    urlGuard: opts.worldWebcamUrlGuard,
    service: worldWebcamService,
  };
  syncWorldWebcamToolRegistration(registry, initialCreds, worldWebcamDeps);
  // 新注册的 Tier 3 工具同步应用已保存的 disabledTools 列表
  registry.setDisabledTools(config.disabledTools ?? []);
  digestCinemaRelayHook = async (o) => {
    const hasExplicitCinemaDigest = Boolean(
      opts.cinemaDigestModel || opts.digestModel || isCinemaDigestSlotConfigured(config),
    );
    if (!cinemaDigestModel || !hasExplicitCinemaDigest) return null;
    const priorContext = o.activitySessionId
      ? loadCinemaPriorContext(db, {
          activitySessionId: o.activitySessionId,
          currentProgress: o.progress,
          currentEpisodeTitle: o.episodeTitle,
          currentTitle: o.title,
        })
      : undefined;
    const castNames = o.activitySessionId ? lookupSessionCastNames(db, o.activitySessionId) : [];
    return generateCinemaRelayDigest({
      digestModel: cinemaDigestModel,
      title: o.title,
      episodeTitle: o.episodeTitle,
      progress: o.progress,
      timelineText: o.timelineText,
      verifiedCharacters: o.verifiedCharacters,
      ...(castNames.length > 0 ? { castNames } : {}),
      ...(priorContext ? { priorContext } : {}),
      ...(o.inlineImage
        ? {
            inlineImage: {
              type: "image",
              data: o.inlineImage.data,
              mimeType: o.inlineImage.mimeType,
            },
          }
        : {}),
      ...(Array.isArray(o.inlineImages) && o.inlineImages.length > 0
        ? {
            inlineImages: o.inlineImages.map((img) => ({
              type: "image" as const,
              data: img.data,
              mimeType: img.mimeType,
            })),
          }
        : {}),
      signal: o.signal,
    });
  };
  refreshCinemaSynopsisHook = (o) => {
    const hasExplicitCinemaDigest = Boolean(
      opts.cinemaDigestModel || opts.digestModel || isCinemaDigestSlotConfigured(config),
    );
    if (!cinemaDigestModel || !hasExplicitCinemaDigest || !o.activitySessionId) return;
    void maybeRefreshCinemaRunningSynopsis({
      db,
      digestModel: cinemaDigestModel,
      activitySessionId: o.activitySessionId,
      title: o.title,
      episodeTitle: o.episodeTitle,
      verifiedCharacters: o.verifiedCharacters,
      signal: o.signal,
    }).catch(() => null);
  };
  hubDigestConfiguredHook = () =>
    Boolean(
      cinemaDigestModel &&
        (opts.cinemaDigestModel || opts.digestModel || isCinemaDigestSlotConfigured(config)),
    );
  hubPlotSynthesizerHook = async (input) => {
    const hasExplicitCinemaDigest = Boolean(
      opts.cinemaDigestModel || opts.digestModel || isCinemaDigestSlotConfigured(config),
    );
    if (!cinemaDigestModel || !hasExplicitCinemaDigest) return null;
    // 离线测试注入 digestModel/cinemaDigestModel 时跳过真实 3s 退避等待，生产环境默认 60s 超时 + 3s 短退避重试 1 次
    return createDigestPlotSynthesizer(
      cinemaDigestModel,
      opts.cinemaDigestModel || opts.digestModel ? { retryDelayMs: 0 } : undefined,
    )(input);
  };
  const decisionClient: DecisionClient =
    opts.decisionClient ??
    (opts.chatModel
      ? new LlmFallbackDecisionClient(opts.chatModel, "injected-chat-model")
      : new DynamicDecisionClient({
          dataDir,
          getConfig: () => config,
          catalog: modelCatalog,
          fetchImpl: opts.fetchImpl,
        }));

  const embeddingClient: EmbeddingClient | undefined =
    opts.embeddingClient ??
    (opts.chatModel
      ? undefined
      : new DynamicEmbeddingClient({
          dataDir,
          getConfig: () => config,
          fetchImpl: opts.fetchImpl,
        }));

  // 运行时作息与异步队列状态
  let lastBedtimeNightDate = events.getBedtimeNightDate();
  let lastWakeMs = events.getLastWakeMs();
  let userMessageSeq = 0;
  let consecutiveUnansweredWakes = 0;
  let lastPulseEvalMs: number | null = null;
  let lastSolitudeMs: number | null = null;
  let lastSolitudeEvalMs: number | null = null;
  let lastProactiveWakeAtMs: number | null = null;
  let lastProactiveUnanswered = false;
  let todayWakesDay = "";
  let todayWakes: PulseTodayWakeTrace[] = [];
  let stopped = false;
  const shutdownAc = new AbortController();

  // 启动时从 events 回填当日唤醒轨迹（含 [SILENT]）与上次主动唤醒未回状态，避免重启短暂失忆
  {
    const bootNowMs = clock.now();
    const bootToday = localDay(bootNowMs, config.timezone);
    const bootDayStartMs = localDateStartMs(bootToday, config.timezone);
    const wakeRows = db
      .query(
        `SELECT w.created_at, w.metadata, t.content AS trigger_reason
         FROM events w
         LEFT JOIN events t
           ON t.turn_id = w.turn_id AND t.kind = 'wake_trigger' AND t.status = 'active'
         WHERE w.role = 'assistant'
           AND w.kind = 'wake'
           AND w.status = 'active'
           AND w.created_at >= ?
         ORDER BY w.seq DESC
         LIMIT 5`,
      )
      .all(bootDayStartMs) as Array<{
      created_at: number;
      metadata: string | null;
      trigger_reason: string | null;
    }>;
    if (wakeRows.length > 0) {
      todayWakesDay = bootToday;
      todayWakes = wakeRows.reverse().map((row) => {
        let isSilent = false;
        if (row.metadata) {
          try {
            const parsed = JSON.parse(row.metadata) as { silent?: unknown };
            isSilent = parsed.silent === true;
          } catch {
            // 忽略损坏 JSON
          }
        }
        return {
          timeText: localDateTime(row.created_at, config.timezone).slice(11, 16),
          reasonSummary: row.trigger_reason?.trim() || "主动唤醒",
          outcome: isSilent ? "silent" : "replied",
        };
      });
    }

    const lastSpokenWake = db
      .query(
        `SELECT w.created_at, t.content AS trigger_reason
         FROM events w
         LEFT JOIN events t
           ON t.turn_id = w.turn_id AND t.kind = 'wake_trigger' AND t.status = 'active'
         WHERE w.role = 'assistant'
           AND w.kind = 'wake'
           AND w.status = 'active'
           AND COALESCE(json_extract(w.metadata, '$.silent'), 0) != 1
         ORDER BY w.seq DESC
         LIMIT 1`,
      )
      .get() as { created_at: number; trigger_reason: string | null } | null;
    if (lastSpokenWake) {
      const reason = lastSpokenWake.trigger_reason ?? "";
      const isNonProactive =
        reason.includes("勿扰时段") ||
        reason.startsWith("一次性闹钟") ||
        reason.startsWith("每日定点");
      if (!isNonProactive) {
        const priorUser = db
          .query(
            `SELECT 1 FROM events
             WHERE role = 'user'
               AND kind IN ('chat', 'door_note')
               AND status = 'active'
               AND created_at >= ?
               AND created_at <= ?
             LIMIT 1`,
          )
          .get(lastSpokenWake.created_at - AWAKE_WINDOW_MS, lastSpokenWake.created_at);
        const lastUserMs = events.getLastUserMessageMs();
        if (!priorUser && (lastUserMs === null || lastUserMs < lastSpokenWake.created_at)) {
          lastProactiveWakeAtMs = lastSpokenWake.created_at;
          lastProactiveUnanswered = true;
        }
      }
    }

    // 启动回填上次独处唤醒时间，避免重启后独处最小冷却归零；同时排除静默独处轮对主动联系冷却 lastWakeMs 的干扰
    const lastSolitudeRow = db
      .query(
        `SELECT w.created_at
         FROM events w
         JOIN events t
           ON t.turn_id = w.turn_id AND t.kind = 'wake_trigger' AND t.status = 'active'
         WHERE w.role = 'assistant'
           AND w.kind = 'wake'
           AND w.status = 'active'
           AND (t.content LIKE '独处自处轮%' OR t.content LIKE '独处自约闹钟%')
         ORDER BY w.seq DESC
         LIMIT 1`,
      )
      .get() as { created_at: number } | null;
    if (lastSolitudeRow) {
      lastSolitudeMs = lastSolitudeRow.created_at;
    }

    const lastReachableWakeRow = db
      .query(
        `SELECT w.created_at
         FROM events w
         LEFT JOIN events t
           ON t.turn_id = w.turn_id AND t.kind = 'wake_trigger' AND t.status = 'active'
         WHERE w.role = 'assistant'
           AND w.kind = 'wake'
           AND w.status = 'active'
           AND NOT (
             COALESCE(json_extract(w.metadata, '$.silent'), 0) = 1
             AND (t.content LIKE '独处自处轮%' OR t.content LIKE '独处自约闹钟%')
           )
         ORDER BY w.seq DESC
         LIMIT 1`,
      )
      .get() as { created_at: number } | null;
    lastWakeMs = lastReachableWakeRow ? lastReachableWakeRow.created_at : null;
  }

  const recordTodayWake = (
    atMs: number,
    reasonSummary: string,
    outcome: "replied" | "silent" | "error",
  ): void => {
    const day = localDay(atMs, config.timezone);
    if (todayWakesDay !== day) {
      todayWakesDay = day;
      todayWakes = [];
    }
    const timeText = localDateTime(atMs, config.timezone).slice(11, 16);
    todayWakes.push({ timeText, reasonSummary, outcome });
    if (todayWakes.length > 5) {
      todayWakes = todayWakes.slice(-5);
    }
  };
  const getTodayWakes = (today: string): PulseTodayWakeTrace[] =>
    todayWakesDay === today ? [...todayWakes] : [];

  const tidyMutex = new AsyncMutex();
  const memoryGitMutex = new AsyncMutex();
  const pendingPromises = new Set<Promise<unknown>>();
  let dailyWrapupQueued = false;
  let queuedBedtimeNightDate: string | null = null;
  let engineRef: DirectEngine | null = null;

  const trackBackground = <T>(p: Promise<T>): Promise<T> => {
    pendingPromises.add(p);
    p.finally(() => {
      pendingPromises.delete(p);
    });
    return p;
  };

  let lastCloudBackupRun: CloudBackupStatus["lastRun"];

  const triggerBackup = async (): Promise<string | null> => {
    if (stopped) return null;
    let localPath: string | null = null;
    try {
      localPath = await performSqliteBackup(db, dataDir, clock);
    } catch (err) {
      console.error("[psyber] SQLite VACUUM INTO backup failed:", err);
    }
    if (!stopped && config.backup?.cloud?.enabled) {
      try {
        const creds = await loadCredentials(dataDir);
        const passphrase = creds.backupPassphrase ?? "";
        if (passphrase.trim().length === 0) {
          lastCloudBackupRun = {
            ok: false,
            at: clock.now(),
            error: "未配置备份加密口令，已跳过自动云端备份",
          };
          console.warn("[psyber] Cloud backup skipped: backupPassphrase not configured");
        } else {
          const cloudRes = await performCloudBackup({
            db,
            dataDir,
            clock,
            config,
            passphrase,
          });
          if (cloudRes) {
            lastCloudBackupRun = {
              ok: cloudRes.ok,
              at: cloudRes.createdAt,
              snapshotFilename: cloudRes.snapshotFilename,
              snapshotBytes: cloudRes.snapshotBytes,
              copiedAssets: cloudRes.assets.copiedFiles,
            };
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        lastCloudBackupRun = { ok: false, at: clock.now(), error: msg };
        console.warn("[psyber] Cloud backup failed (local backup unaffected):", msg);
      }
    }
    return localPath;
  };

  const triggerMediaCleanup = async (): Promise<MediaCleanupResult | null> => {
    if (stopped) return null;
    try {
      return await runMediaCleanup({ db, dataDir, clock, config });
    } catch (err) {
      console.warn("[psyber] media cleanup failed:", err);
      return null;
    }
  };

  /** 判断整理槽位是否与主对话共用同一模型（共用时才启用会话尾部热写以命中 Prompt Cache） */
  const canUseHotTidyModel = (): boolean => {
    if (opts.chatModel) return true;
    const chatSlot = config.llm?.slots?.chat;
    const memSlot = config.llm?.slots?.memory_task;
    if (!memSlot) return true;
    return Boolean(chatSlot && memSlot.provider === chatSlot.provider && memSlot.model === chatSlot.model);
  };

  const tidyRetryDelaysMs = opts.tidyRetryDelaysMs ?? (opts.chatModel ? [] : undefined);
  // 仅在生产环境或测试显式注入 decisionClient 时在 bedtime 中合并日反思门控，避免离线测试共用 MockChatModel 抢占队列
  const bedtimeDecisionClient = opts.decisionClient ?? (opts.chatModel ? undefined : decisionClient);
  // C2.7 写后独立复核模型：生产默认复用 memory_task（tidyModel）；离线单测注入 chatModel 时除非显式注入 reviewModel，避免抢占单一 Mock 队列
  const reviewModel = opts.reviewModel ?? (opts.chatModel ? undefined : tidyModel);

  const runPostBedtimeReflectAndBackup = async (targetNight: string): Promise<void> => {
    if (stopped) return;
    await tidyMutex.runExclusive(async () => {
      if (stopped) return;
      // 换段之后独立异步跑日/周反思与热备，不阻塞新段聊天也不受旧段尾部干扰
      const reflectRes = await maybeRunReflectAfterBedtime(
        {
          db,
          dataDir,
          promptsDir,
          clock,
          memoryIndex,
          memoryTools,
          chatModel: tidyModel,
          decisionClient,
          embedding: embeddingClient,
          getConfig: () => config,
          ...(tidyRetryDelaysMs !== undefined ? { retryDelaysMs: tidyRetryDelaysMs } : {}),
        },
        { targetDay: targetNight },
      );
      const reflectTouched = [
        ...reflectRes.daily.touchedMemoryPaths,
        ...(reflectRes.weekly?.touchedMemoryPaths ?? []),
      ];
      if (
        reflectTouched.includes("core/self.md") ||
        reflectTouched.includes("core/user.md")
      ) {
        const identity = await readIdentityProfile(dataDir, clock.now(), config.timezone);
        sse.emit("identity.updated", { ...identity });
      }
      // Spec 05 §4.1：bedtime 睡前整理与反思完成后自动触发一次 VACUUM INTO 本地日原子热备与媒体仓引用感知清理
      await triggerBackup();
      await triggerMediaCleanup();
    });
  };

  const runSyncDailyWrapup = async (ctx: {
    oldSessionId: string;
    reason: RolloverReason;
    cutoffSeq: number | null;
    excludeEventIds?: ReadonlySet<string>;
    hotSession?: HotTidySessionContext | null;
  }): Promise<{ ok: boolean; error?: string }> => {
    if (stopped) return { ok: false, error: "服务正在停机" };
    const useHot = ctx.reason !== "overflow" && canUseHotTidyModel() && Boolean(ctx.hotSession);
    const initialMode: "hot" | "cold" = useHot ? "hot" : "cold";
    sse.emit("turn.tidy", {
      phase: "started",
      taskType: "daily_wrapup",
      mode: initialMode,
      reason: ctx.reason,
      sessionId: ctx.oldSessionId,
    });
    const outcome = await tidyMutex.runExclusive(async () => {
      if (stopped) return null;
      return runMemoryTidyTask(
        {
          db,
          dataDir,
          promptsDir,
          clock,
          events,
          memoryIndex,
          memoryTools,
          chatModel: tidyModel,
          ...(reviewModel ? { reviewModel } : {}),
          getConfig: () => config,
          ...(tidyRetryDelaysMs !== undefined ? { retryDelaysMs: tidyRetryDelaysMs } : {}),
        },
        {
          taskType: "daily_wrapup",
          nightDate: getLogicalNightDate(clock.now(), config.timezone, config.circadian),
          maxSeq: ctx.cutoffSeq,
          excludeEventIds: ctx.excludeEventIds,
          hotSession: useHot ? ctx.hotSession : null,
        },
      );
    });
    if (!outcome) {
      sse.emit("turn.tidy", {
        phase: "error",
        taskType: "daily_wrapup",
        mode: initialMode,
        reason: ctx.reason,
        sessionId: ctx.oldSessionId,
        message: "服务正在停机",
      });
      return { ok: false, error: "服务正在停机" };
    }
    if (
      outcome.ok &&
      (outcome.touchedMemoryPaths.includes("core/self.md") ||
        outcome.touchedMemoryPaths.includes("core/user.md"))
    ) {
      const identity = await readIdentityProfile(dataDir, clock.now(), config.timezone);
      sse.emit("identity.updated", { ...identity });
    }
    sse.emit("turn.tidy", {
      phase: outcome.ok ? "done" : "error",
      taskType: "daily_wrapup",
      mode: outcome.mode ?? initialMode,
      reason: ctx.reason,
      sessionId: ctx.oldSessionId,
      ...(outcome.ok
        ? { summary: outcome.summary, touchedMemoryPaths: outcome.touchedMemoryPaths }
        : { message: outcome.error || "整理记忆失败" }),
    });
    return { ok: outcome.ok, error: outcome.error };
  };

  const enqueueTidy = (
    taskType: TidyTaskType,
    nightDate?: string,
    maxSeq?: number | null,
  ): Promise<TidyTaskOutcome | null> => {
    if (stopped || isMemoryMcpActive() || isDeparted()) return Promise.resolve(null);
    if (taskType === "daily_wrapup") {
      if (dailyWrapupQueued) return Promise.resolve(null);
      dailyWrapupQueued = true;
    } else if (taskType === "bedtime") {
      const targetNight = nightDate ?? getLogicalNightDate(clock.now(), config.timezone, config.circadian);
      if (lastBedtimeNightDate === targetNight || queuedBedtimeNightDate === targetNight) {
        return Promise.resolve(null);
      }
      queuedBedtimeNightDate = targetNight;
    }

    const job = (async () => {
      const resolvedLogicalNight =
        nightDate ?? getLogicalNightDate(clock.now(), config.timezone, config.circadian);
      const targetNight = taskType === "bedtime" ? resolvedLogicalNight : undefined;
      const reason = taskType === "bedtime" ? "bedtime" : "background";
      let completedBedtimeNight: string | null = null;
      let coldBedtimeDigestedEventId: string | null | undefined;
      let shouldRolloverAfterCold = false;
      let finalOutcome: TidyTaskOutcome | null = null;

      try {
        if (stopped) return null;
        const allowHot = canUseHotTidyModel() && Boolean(engineRef);

        if (allowHot && engineRef) {
          // 单向锁顺序：turnMutex（可让路）-> tidyMutex，杜绝死锁；用户发消息即刻 abort 让路
          let startedEmitted = false;
          let activeMode: "hot" | "cold" = "cold";
          let activeSessionId = engineRef.getActiveSessionId();

          const runRes = await engineRef.runYieldableSessionTidy(
            { maxSeq },
            async ({ sessionId, hotSession, signal }) => {
              activeSessionId = sessionId;
              activeMode = hotSession ? "hot" : "cold";
              startedEmitted = true;
              sse.emit("turn.tidy", {
                phase: "started",
                taskType,
                mode: activeMode,
                reason,
                sessionId,
                ...(targetNight ? { nightDate: targetNight } : {}),
              });
              const res = await tidyMutex.runExclusive(async () => {
                if (stopped) return null;
                return runMemoryTidyTask(
                  {
                    db,
                    dataDir,
                    promptsDir,
                    clock,
                    events,
                    memoryIndex,
                    memoryTools,
                    chatModel: tidyModel,
                    ...(reviewModel ? { reviewModel } : {}),
                    ...(taskType === "bedtime" && bedtimeDecisionClient ? { decisionClient: bedtimeDecisionClient } : {}),
                    ...(taskType === "bedtime" && embeddingClient ? { embedding: embeddingClient } : {}),
                    getConfig: () => config,
                    ...(tidyRetryDelaysMs !== undefined ? { retryDelaysMs: tidyRetryDelaysMs } : {}),
                  },
                  { taskType, nightDate: resolvedLogicalNight, maxSeq, hotSession, signal },
                );
              });
              return {
                result: res,
                shouldRollover: Boolean(res?.ok && !res.deferred && taskType === "bedtime" && !signal.aborted),
                digestedUpToEventId: res?.lastProcessedEventId ?? null,
                deferred: !res || Boolean(res.deferred),
              };
            },
          );

          if (runRes.deferred) {
            if (startedEmitted) {
              sse.emit("turn.tidy", {
                phase: "deferred",
                taskType,
                mode: activeMode,
                reason,
                sessionId: runRes.sessionId,
                ...(targetNight ? { nightDate: targetNight } : {}),
                message: "检测到新对话，已暂缓整理等待下次空闲",
              });
            }
            return null;
          }

          finalOutcome = runRes.result;
          if (finalOutcome) {
            const mode = finalOutcome.mode ?? activeMode;
            if (finalOutcome.deferred) {
              sse.emit("turn.tidy", {
                phase: "deferred",
                taskType,
                mode,
                reason,
                sessionId: activeSessionId,
                ...(targetNight ? { nightDate: targetNight } : {}),
                message: "检测到新对话，已暂缓整理等待下次空闲",
              });
              return finalOutcome;
            }
            if (
              finalOutcome.ok &&
              (finalOutcome.touchedMemoryPaths.includes("core/self.md") ||
                finalOutcome.touchedMemoryPaths.includes("core/user.md"))
            ) {
              const identity = await readIdentityProfile(dataDir, clock.now(), config.timezone);
              sse.emit("identity.updated", { ...identity });
            }
            sse.emit("turn.tidy", {
              phase: finalOutcome.ok ? "done" : "error",
              taskType,
              mode,
              reason,
              sessionId: activeSessionId,
              ...(targetNight ? { nightDate: targetNight } : {}),
              ...(finalOutcome.ok
                ? {
                    summary: finalOutcome.summary,
                    touchedMemoryPaths: finalOutcome.touchedMemoryPaths,
                  }
                : { message: finalOutcome.error || "整理记忆失败" }),
            });
            if (taskType === "bedtime" && finalOutcome.ok && targetNight) {
              lastBedtimeNightDate = targetNight;
              completedBedtimeNight = targetNight;
            }
          }
        } else {
          // 独立冷写槽位（memory_task 与 chat 使用不同模型）
          const sessionId = engineRef?.getActiveSessionId();
          sse.emit("turn.tidy", {
            phase: "started",
            taskType,
            mode: "cold",
            reason,
            ...(sessionId ? { sessionId } : {}),
            ...(targetNight ? { nightDate: targetNight } : {}),
          });
          finalOutcome = await tidyMutex.runExclusive(async () => {
            if (stopped) return null;
            return runMemoryTidyTask(
              {
                db,
                dataDir,
                promptsDir,
                clock,
                events,
                memoryIndex,
                memoryTools,
                chatModel: tidyModel,
                ...(reviewModel ? { reviewModel } : {}),
                ...(taskType === "bedtime" && bedtimeDecisionClient ? { decisionClient: bedtimeDecisionClient } : {}),
                ...(taskType === "bedtime" && embeddingClient ? { embedding: embeddingClient } : {}),
                getConfig: () => config,
                ...(tidyRetryDelaysMs !== undefined ? { retryDelaysMs: tidyRetryDelaysMs } : {}),
              },
              {
                taskType,
                nightDate: resolvedLogicalNight,
                maxSeq,
                excludeEventIds: engineRef?.getQueuedUserEventIds(),
              },
            );
          });
          if (finalOutcome) {
            if (
              finalOutcome.ok &&
              (finalOutcome.touchedMemoryPaths.includes("core/self.md") ||
                finalOutcome.touchedMemoryPaths.includes("core/user.md"))
            ) {
              const identity = await readIdentityProfile(dataDir, clock.now(), config.timezone);
              sse.emit("identity.updated", { ...identity });
            }
            sse.emit("turn.tidy", {
              phase: finalOutcome.ok ? "done" : "error",
              taskType,
              mode: "cold",
              reason,
              ...(sessionId ? { sessionId } : {}),
              ...(targetNight ? { nightDate: targetNight } : {}),
              ...(finalOutcome.ok
                ? {
                    summary: finalOutcome.summary,
                    touchedMemoryPaths: finalOutcome.touchedMemoryPaths,
                  }
                : { message: finalOutcome.error || "整理记忆失败" }),
            });
            if (taskType === "bedtime" && finalOutcome.ok && targetNight) {
              lastBedtimeNightDate = targetNight;
              completedBedtimeNight = targetNight;
              coldBedtimeDigestedEventId = finalOutcome.lastProcessedEventId;
              shouldRolloverAfterCold = true;
            }
          }
        }
      } finally {
        if (taskType === "daily_wrapup") {
          dailyWrapupQueued = false;
        } else {
          queuedBedtimeNightDate = null;
        }
      }

      if (shouldRolloverAfterCold && !stopped) {
        await engineRef?.onBedtimeCompleted(coldBedtimeDigestedEventId);
      }
      // 反思与热备在换段之后独立执行，不阻塞新段聊天
      if (completedBedtimeNight && !stopped) {
        await runPostBedtimeReflectAndBackup(completedBedtimeNight);
      }
      return finalOutcome;
    })();

    return trackBackground(job);
  };

  // Stage 8: 装配 DirectEngine（换段前先同步排空 daily_wrapup，期间通过 SSE turn.tidy / turn.rollover 通知前端）
  const engine = new DirectEngine({
    dataDir,
    promptsDir,
    clock,
    getConfig: () => config,
    events,
    memoryIndex,
    registry,
    chatModel,
    db,
    media,
    embedding: embeddingClient,
    decisionClient: bedtimeDecisionClient,
    digestModel,
    cinemaDigestModel,
    mediaDigestClient,
    audioDigestClient,
    modelCatalog,
    probeCache,
    forceDigestModel: Boolean(opts.digestModel),
    forceCinemaDigestModel: Boolean(opts.cinemaDigestModel),
    activityProvider: new CompositeActivityProvider([cinema, reading]),
    perceptionProvider: {
      getContextLine: (o) => perception.renderContextLine(o),
      getSituationSignals: (o) => perception.getSituationSignals(o),
    },
    housePresenceProvider: {
      renderDeltaLines: (seenAtMs, tz) => housePresence.renderDeltaLines(seenAtMs, tz),
    },
    musicProvider: {
      getContextLine: () => music.getContextLine(),
      isSituationListeningActive: () => music.isSituationListeningActive(),
    },
    spaceProvider: {
      buildDeskBaseline: () => space.buildDeskBaseline(),
      buildDeskDelta: (seenAtMs) => space.buildDeskDelta(seenAtMs),
      listPendingRequestsForResident: (limit) => space.listPendingRequestsForResident(limit),
      buildVisibleUserDrawerTitlesContext: (seenAtMs) =>
        space.buildVisibleUserDrawerTitlesContext(seenAtMs),
    },
    hubProvider: {
      buildBaseline: () => hub.buildBaseline(),
      buildDelta: (seenAtMs, deltaOpts) => hub.buildDelta(seenAtMs, deltaOpts),
      buildRecallLinksContext: (recalledPaths) => hub.buildRecallLinksContext(recalledPaths),
    },
    scheduleProvider: {
      getContextLine: () => {
        const nowMs = clock.now();
        const c = mergeCircadianConfig(config.circadian);
        const today = localDay(nowMs, config.timezone);
        return renderScheduleContextLine({
          record: scheduleStore.readRecord(),
          firedKeys: scheduleStore.readFiredKeys(nowMs),
          nowMs,
          timeZone: config.timezone,
          budgetUsed: scheduleStore.getBudgetUsedToday(today),
          budgetLimit: c.dailyWakeBudget ?? 5,
          proactiveEnabled: c.proactiveEnabled,
        });
      },
      peekDueInline: () => {
        const nowMs = clock.now();
        const record = scheduleStore.readRecord();
        if (!record) return null;
        const fired = scheduleStore.readFiredKeys(nowMs);
        const dueItems = findPendingDue(
          record,
          fired,
          nowMs,
          config.timezone,
          events.getLastUserMessageMs(),
        );
        if (dueItems.length === 0) return null;
        const block = renderDeliveredDueBlock(dueItems, nowMs, config.timezone);
        if (!block) return null;
        return { block, keys: dueItems.map((d) => d.key) };
      },
      commitDueInline: (keys: string[]) => {
        if (keys.length === 0) return;
        scheduleStore.markFired(keys, clock.now());
        onScheduleUpdatedHook();
      },
      onAssistantReplied: () => {
        if (scheduleStore.readDndPending()) {
          scheduleStore.clearDndPending();
          onScheduleUpdatedHook();
        }
      },
    },
    onAttachmentDigestUpdated: (ev) => {
      sse.emit("message.updated", {
        action: "digest",
        messageId: ev.id,
        message: toTimelineItem(ev, events),
      });
    },
    onCinemaSnapshotUpdated: (ev) => {
      sse.emit("message.updated", {
        action: "cinema_snapshot",
        messageId: ev.id,
        message: toTimelineItem(ev, events),
      });
    },
    onCinemaDigestUpdated: (ev) => {
      sse.emit("message.updated", {
        action: "cinema_digest",
        messageId: ev.id,
        message: toTimelineItem(ev, events),
      });
    },
    onBeforeRollover: (ctx) => runSyncDailyWrapup(ctx),
    onRolloverStatus: (ev) => {
      sse.emit("turn.rollover", { ...ev });
    },
  });
  engineRef = engine;

  const episodeCardDay = (relPath: string, createdAt: number): string => {
    const m = /^episodes\/(\d{4})\/(\d{2})\/(\d{2})\//.exec(relPath);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : localDay(createdAt, config.timezone);
  };

  const resolveBedtimeCoverage = async (today: string) => {
    const { days, months, years } = await scanEpisodeIndexes(path.join(dataDir, "memory"), today);
    const settledDays = new Set(days.map((d) => d.key));
    let effectiveLast = lastBedtimeNightDate;
    const bump = (candidate: string | null | undefined) => {
      if (candidate && /^\d{4}-\d{2}-\d{2}$/.test(candidate)) {
        if (effectiveLast === null || candidate > effectiveLast) {
          effectiveLast = candidate;
        }
      }
    };
    for (const d of days) bump(d.key);
    for (const m of months) bump(m.coveredUntil);
    for (const y of years) {
      if (y.coveredUntil && /^\d{4}-\d{2}$/.test(y.coveredUntil)) {
        bump(`${y.coveredUntil}-31`);
      }
    }
    return {
      effectiveLast,
      isDaySettled: (day: string) =>
        settledDays.has(day) || (effectiveLast !== null && day <= effectiveLast),
    };
  };

  type BedtimeCoverage = Awaited<ReturnType<typeof resolveBedtimeCoverage>>;

  const findUnsettledNightBefore = (today: string, coverage: BedtimeCoverage): string | null => {
    let candidate: string | null = null;
    const consider = (day: string | null) => {
      if (!day || day >= today || coverage.isDaySettled(day)) return;
      if (candidate === null || day > candidate) {
        candidate = day;
      }
    };

    const oldestPendingMs = events.getOldestPendingWrapupMs();
    if (oldestPendingMs !== null) {
      consider(getLogicalNightDate(oldestPendingMs, config.timezone, config.circadian));
    }
    const latestChat = events.getLatestChatEvent();
    if (latestChat !== null) {
      consider(getLogicalNightDate(latestChat.createdAt, config.timezone, config.circadian));
    }
    for (const r of memoryIndex.listAllRows()) {
      if (r.space !== "episodes") continue;
      consider(episodeCardDay(r.path, r.created_at));
    }
    return candidate;
  };

  const hasUnsettledActivityForNight = (nightDate: string, coverage: BedtimeCoverage): boolean => {
    if (coverage.isDaySettled(nightDate)) return false;
    const oldestPendingMs = events.getOldestPendingWrapupMs();
    if (
      oldestPendingMs !== null &&
      getLogicalNightDate(oldestPendingMs, config.timezone, config.circadian) <= nightDate
    ) {
      return true;
    }
    const latestChat = events.getLatestChatEvent();
    if (
      latestChat !== null &&
      getLogicalNightDate(latestChat.createdAt, config.timezone, config.circadian) === nightDate
    ) {
      return true;
    }
    return memoryIndex
      .listAllRows()
      .some((r) => r.space === "episodes" && episodeCardDay(r.path, r.created_at) === nightDate);
  };

  const executeWakeTurn = async (
    wakeReason: string,
    wakeOpts: {
      countTowardsUnanswered: boolean;
      bypassSleepWindow?: boolean;
      updateLastWakeMs?: boolean;
    },
  ): Promise<{ ok: boolean; silent: boolean; replied: boolean }> => {
    const wakeStartMs = clock.now();
    const lastUserMsBeforeWake = events.getLastUserMessageMs();
    const userMessageSeqBeforeWake = userMessageSeq;
    if (wakeOpts.updateLastWakeMs !== false) {
      lastWakeMs = wakeStartMs;
    }

    const wakeTurnId = ulid(clock.now());
    const wakeRes = await engine.runTurn({
      mode: "wake",
      wakeReason,
      turnId: wakeTurnId,
      callbacks: {
        onTurnStart: (info) => sse.emit("turn.start", info),
        onThinkingDelta: (delta, step) =>
          sse.emit("turn.thinking", {
            turnId: wakeTurnId,
            delta,
            ...(step !== undefined ? { step } : {}),
          }),
        onToolProgress: (info) => sse.emit("turn.tool", { ...info }),
        onTextDelta: (delta) => sse.emit("turn.text", { turnId: wakeTurnId, delta }),
        onExpression: (payload) => sse.emit("turn.expression", { turnId: wakeTurnId, ...payload }),
        onDeskCard: (card) => sse.emit("turn.desk_card", { turnId: wakeTurnId, card }),
        onMusicHandoverCard: (card) => sse.emit("turn.music_handover", { turnId: wakeTurnId, card }),
        onDrawerRequestCard: (card) => sse.emit("turn.drawer_request", { turnId: wakeTurnId, card }),
        onScheduleCard: (card) => sse.emit("turn.schedule_card", { turnId: wakeTurnId, card }),
        onCinemaProposalCard: (card) => sse.emit("turn.cinema_proposal", { turnId: wakeTurnId, card }),
        onWatchInviteCard: (card) => sse.emit("turn.watch_invite", { turnId: wakeTurnId, card }),
        onDeskUpdated: (info) => sse.emit("desk.updated", { ...info }),
        onDrawerUpdated: (info) => sse.emit("drawer.updated", { ...info }),
        onDrawerRequestUpdated: (request) => sse.emit("drawer.request.updated", { request }),
        onWakeTriggerPersisted: (ev) => sse.emit("message.created", { message: toTimelineItem(ev, events) }),
        onAssistantPersisted: (ev) => {
          // 非静默唤醒在落盘瞬间即推送 message.created（早于 turn.done 与可能耗时较长的 75% 换段整理），沉默痕仍于 turn.silence 后推送
          if (!(ev.kind === "wake" && ev.metadata?.silent === true)) {
            sse.emit("message.created", { message: toTimelineItem(ev, events) });
          }
        },
        onSystemNoticePersisted: (ev) => sse.emit("message.created", { message: toTimelineItem(ev, events) }),
        onIdentityUpdated: (identity) => sse.emit("identity.updated", { ...identity }),
        onDoorUpdated: (state, note) => {
          const dnd = evaluateDnd(scheduleStore.readRecord()?.schedule, clock.now(), config.timezone);
          sse.emit("door.updated", {
            state,
            note,
            updatedAt: config.door.updatedAt || clock.now(),
            coolingOffStartedAt: config.door.coolingOffStartedAt ?? null,
            departedAt: config.door.departedAt ?? null,
            farewell: config.door.farewell ?? null,
            residentDndActive: dnd.blocked,
          });
          void notifications.notify({
            kind: "door_updated",
            title: "门状态更新",
            body: note ? `门牌：${note}` : `当前门状态：${state}`,
          });
        },
        onResidentStatusUpdated: (status) => {
          sse.emit("resident_status.updated", { ...status });
        },
        onAvatarsUpdated: (avatars) => {
          sse.emit("avatars.updated", { ...avatars });
        },
        onDoorNotePersisted: (ev) => {
          sse.emit("message.created", { message: toTimelineItem(ev, events) });
        },
        onDoorNotesRead: (upToId) => {
          sse.emit("door_notes.read", { upToId });
        },
        onTurnSilence: (info) => {
          // 仅当前端正处于前台观看时才推轻呼吸痕，绝不唤醒后台客户端或发推送
          if (sse.foregroundSubscriberCount > 0) {
            sse.emit("turn.silence", info);
          }
        },
        onTurnDone: (info) => sse.emit("turn.done", info),
        onTurnError: (err) => sse.emit("turn.error", err),
      },
    });

    const ok = !wakeRes.error && !wakeRes.aborted;
    const replied = ok && !wakeRes.silent && Boolean(wakeRes.message);
    // 沉默唤醒落盘后同步推送时间线记录（粗粒度活动/沉默痕），但不发离线推送、不扣额度、不计入未回上限
    if (ok && wakeRes.silent && wakeRes.message) {
      sse.emit("message.created", { message: toTimelineItem(wakeRes.message, events) });
    }
    // 对齐 Spec 03 §3.1：仅在真正开口且非 [SILENT]、非报错时才发送通知；自约闹钟与出勿扰回复不计入闲置连续未回上限
    if (replied && wakeRes.message) {
      if (wakeOpts.updateLastWakeMs === false) {
        lastWakeMs = clock.now();
      }
      if (wakeOpts.countTowardsUnanswered && userMessageSeq === userMessageSeqBeforeWake) {
        consecutiveUnansweredWakes += 1;
        // 仅统计发前 30m 无对方消息的主动发出，避免正常聊完收尾被误判为“超时未回”
        if (lastUserMsBeforeWake === null || wakeStartMs - lastUserMsBeforeWake >= AWAKE_WINDOW_MS) {
          lastProactiveWakeAtMs = clock.now();
          lastProactiveUnanswered = true;
        }
      }
      const identity = await readIdentityProfile(dataDir, clock.now(), config.timezone);
      const wakeBlocks = Array.isArray(wakeRes.message.metadata?.blocks)
        ? (wakeRes.message.metadata.blocks as Array<{ type?: string; label?: string; id?: string }>)
        : [];
      const fallbackWakeBody = wakeBlocks.some((b) => b.type === "image")
        ? "[发来一张图片]"
        : (() => {
            const st = wakeBlocks.find((b) => b.type === "sticker");
            return st ? `[贴纸：${st.label || st.id || "表情"}]` : "有一条新消息";
          })();
      const notifPayload: NotificationPayload = {
        kind: "wake",
        title: identity.residentName || "Psyber",
        body: wakeRes.text.trim().slice(0, 140) || fallbackWakeBody,
        turnId: wakeRes.turnId,
      };
      const notifRes = await notifications.notify(notifPayload, {
        bypassSleepWindow: wakeOpts.bypassSleepWindow,
      });
      if (
        notifRes.suppressedReason === "user_undisturbed" ||
        notifRes.suppressedReason === "sleep_window"
      ) {
        const queuedAt = clock.now();
        scheduleStore.enqueuePendingNotification(
          {
            id: wakeRes.turnId,
            payload: {
              kind: "wake",
              title: notifPayload.title,
              body: notifPayload.body,
              turnId: notifPayload.turnId,
            },
            bypassSleepWindow: wakeOpts.bypassSleepWindow,
            reason: notifRes.suppressedReason,
            createdAt: queuedAt,
            retryCount: 0,
            nextRetryAt: queuedAt,
          },
          queuedAt,
        );
        onScheduleUpdatedHook();
      } else if (notifRes.failedChannels.length > 0) {
        console.warn(
          "[psyber] wake notification channel(s) failed, queuing retry:",
          notifRes.failedChannels.join(", "),
        );
        const queuedAt = clock.now();
        scheduleStore.enqueuePendingNotification(
          {
            id: wakeRes.turnId,
            payload: {
              kind: "wake",
              title: notifPayload.title,
              body: notifPayload.body,
              turnId: notifPayload.turnId,
            },
            bypassSleepWindow: wakeOpts.bypassSleepWindow,
            channels: notifRes.failedChannels,
            reason: "channel_error",
            createdAt: queuedAt,
            retryCount: 1,
            nextRetryAt: queuedAt + PENDING_NOTIFICATION_RETRY_BACKOFF_MS,
          },
          queuedAt,
        );
        onScheduleUpdatedHook();
      }
    }
    return { ok, silent: wakeRes.silent, replied };
  };

  let heartbeatInFlight = false;
  let perceptionWakeInFlight = false;
  let alarmBackoffMinMs = 0;

  const DEFER_TRIGGER_BLOCK_REASONS = new Set<PendingTriggerReason>([
    "in_sleep_window",
    "in_resident_dnd",
    "user_undisturbed",
    "wake_in_flight",
  ]);

  const toTriggerSignalInput = (sig: PerceptionSignalEvent): TriggerSignalInput => ({
    eventType: sig.eventType,
    summary: sig.summary,
    ...(sig.value !== undefined ? { value: sig.value } : {}),
    ...(sig.minutes !== undefined ? { minutes: sig.minutes } : {}),
    ...(sig.fromBusyMin !== undefined ? { fromBusyMin: sig.fromBusyMin } : {}),
    ...(sig.category !== undefined ? { category: sig.category } : {}),
    ...(sig.dominantCategory !== undefined ? { dominantCategory: sig.dominantCategory } : {}),
    ...(sig.weatherKinds !== undefined ? { weatherKinds: [...sig.weatherKinds] } : {}),
    at: sig.at,
  });

  const isPendingTriggerStaleBySnapshot = (
    sig: TriggerSignalInput,
    snap: PerceptionSnapshot,
    nowMs: number,
    inSleepWindow: boolean,
  ): boolean => {
    switch (sig.eventType) {
      case "place.entered":
        return Boolean(
          snap.place &&
            snap.place.updatedAt > sig.at &&
            sig.value &&
            snap.place.value !== sig.value,
        );
      case "place.left":
        return Boolean(
          snap.place &&
            snap.place.updatedAt > sig.at &&
            sig.value &&
            snap.place.value === sig.value,
        );
      case "desk.locked":
        return Boolean(snap.desk && snap.desk.updatedAt > sig.at && snap.desk.state !== "locked");
      case "desk.unlocked":
        return Boolean(snap.desk && snap.desk.updatedAt > sig.at && snap.desk.state === "locked");
      case "desk.call_started":
        return Boolean(snap.desk && snap.desk.updatedAt > sig.at && snap.desk.inCall === false);
      case "desk.call_ended":
        return Boolean(snap.desk && snap.desk.updatedAt > sig.at && snap.desk.inCall === true);
      case "phone.focus_started":
        return Boolean(snap.phone && snap.phone.updatedAt > sig.at && snap.phone.focus === "off");
      case "phone.focus_ended":
        return Boolean(snap.phone && snap.phone.updatedAt > sig.at && snap.phone.focus !== "off");
      case "music.started":
        return Boolean(snap.music && snap.music.updatedAt > sig.at && snap.music.state !== "playing");
      case "music.stopped":
        return Boolean(snap.music && snap.music.updatedAt > sig.at && snap.music.state === "playing");
      case "calendar.busy_started":
        return Boolean(
          snap.calendarBusy && snap.calendarBusy.updatedAt > sig.at && !snap.calendarBusy.inBusy,
        );
      case "calendar.busy_ended":
        return Boolean(
          snap.calendarBusy && snap.calendarBusy.updatedAt > sig.at && snap.calendarBusy.inBusy,
        );
      case "routine.woke_up":
        return Boolean(snap.routine?.bedtimeReadyAt && snap.routine.bedtimeReadyAt > sig.at);
      case "routine.bedtime_ready":
        if (snap.routine?.wokeUpAt && snap.routine.wokeUpAt > sig.at) return true;
        return !inSleepWindow && nowMs - sig.at > 15 * 60_000;
      case "habit.unusually_quiet":
        return (
          Boolean(snap.desk && snap.desk.state === "active" && snap.desk.updatedAt > sig.at) ||
          isHabitQuietPaused(snap, nowMs)
        );
      default:
        return false;
    }
  };

  const formatDeferredReasonLabel = (reason: PendingTriggerReason): string => {
    switch (reason) {
      case "in_sleep_window":
        return "夜间睡眠窗";
      case "in_resident_dnd":
        return "自设勿扰时段";
      case "user_undisturbed":
        return "对方勿扰模式";
      case "wake_in_flight":
        return "当时正有唤醒进行中";
      case "wake_error":
        return "唤醒调用异常重试";
    }
  };

  const buildTriggerWakeReason = (
    sig: TriggerSignalInput,
    note: string,
    nowMs: number,
    deferredReason?: PendingTriggerReason,
  ): string => {
    const delayed = deferredReason && nowMs - sig.at >= 60_000;
    if (deferredReason && delayed) {
      const when = formatCompactTime(sig.at, nowMs, config.timezone);
      return `感知条件触发（${when} ${sig.summary}，此前因${formatDeferredReasonLabel(deferredReason)}暂缓）｜当时留给自己的提示：${note}`;
    }
    if (deferredReason === "wake_error") {
      return `感知条件触发（${sig.summary}，此前因唤醒异常重试）｜当时留给自己的提示：${note}`;
    }
    return `感知条件触发（${sig.summary}）｜当时留给自己的提示：${note}`;
  };

  const flushPendingNotifications = async (nowMs: number): Promise<void> => {
    const pending = scheduleStore.readPendingNotifications(nowMs);
    if (pending.length === 0) return;
    if (sse.foregroundSubscriberCount > 0) {
      scheduleStore.clearPendingNotifications();
      return;
    }
    const lastUserMs = events.getLastUserMessageMs();
    const inSleep = getSleepWindowStatus(
      nowMs,
      config.timezone,
      mergeCircadianConfig(config.circadian),
    ).inSleepWindow;
    let mutated = false;
    const dueFullChannelItems: typeof pending = [];
    const dueScopedItems: typeof pending = [];

    for (const item of pending) {
      if (lastUserMs !== null && lastUserMs >= item.createdAt) {
        scheduleStore.removePendingNotification(item.id);
        mutated = true;
        continue;
      }
      if (inSleep && !item.bypassSleepWindow) continue;
      if (item.nextRetryAt > nowMs) continue;
      if (!item.channels || item.channels.length === 0) {
        dueFullChannelItems.push(item);
      } else {
        dueScopedItems.push(item);
      }
    }

    const processNotifGroup = async (
      group: typeof pending,
      channels?: readonly string[],
    ): Promise<void> => {
      if (group.length === 0) return;
      const ordered = [...group].sort((a, b) => a.createdAt - b.createdAt);
      const latest = ordered[ordered.length - 1]!;
      const mergedPayload: NotificationPayload =
        ordered.length === 1
          ? latest.payload
          : {
              ...latest.payload,
              body: ordered
                .map((x) => x.payload.body)
                .filter(Boolean)
                .join(" / ")
                .slice(0, 140),
            };
      const bypassSleep = ordered.every((x) => Boolean(x.bypassSleepWindow));
      const res = await notifications.notify(mergedPayload, {
        bypassSleepWindow: bypassSleep,
        ...(channels ? { channels } : {}),
      });
      if (res.suppressedReason === "foreground_active" || res.suppressedReason === "no_channels") {
        for (const x of ordered) scheduleStore.removePendingNotification(x.id);
        mutated = true;
      } else if (
        res.suppressedReason === "user_undisturbed" ||
        res.suppressedReason === "sleep_window"
      ) {
        for (const x of ordered) {
          if (x.reason !== res.suppressedReason) {
            scheduleStore.enqueuePendingNotification(
              { ...x, reason: res.suppressedReason },
              nowMs,
            );
            mutated = true;
          }
        }
      } else if (res.failedChannels.length > 0) {
        // 多条合并后如遇通道失败，收敛为最新一条承载合并摘要，避免后续重复拆弹
        for (let i = 0; i < ordered.length - 1; i++) {
          scheduleStore.removePendingNotification(ordered[i]!.id);
        }
        const nextRetryCount = latest.retryCount + 1;
        if (nextRetryCount <= PENDING_NOTIFICATION_MAX_RETRIES) {
          scheduleStore.enqueuePendingNotification(
            {
              ...latest,
              payload: {
                kind: "wake",
                title: mergedPayload.title,
                body: mergedPayload.body,
                ...(mergedPayload.turnId ? { turnId: mergedPayload.turnId } : {}),
              },
              bypassSleepWindow: bypassSleep,
              channels: res.failedChannels,
              reason: "channel_error",
              retryCount: nextRetryCount,
              nextRetryAt: nowMs + PENDING_NOTIFICATION_RETRY_BACKOFF_MS,
            },
            nowMs,
          );
        } else {
          console.warn(
            "[psyber] wake notification retry exhausted on channels:",
            res.failedChannels.join(", "),
          );
          scheduleStore.removePendingNotification(latest.id);
        }
        mutated = true;
      } else {
        for (const x of ordered) scheduleStore.removePendingNotification(x.id);
        mutated = true;
      }
    };

    await processNotifGroup(dueFullChannelItems);
    // 局部失败通道按同通道集合分组，避免串扰已成功通道
    const scopedGroups = new Map<string, typeof pending>();
    for (const item of dueScopedItems) {
      const key = [...(item.channels ?? [])].sort().join(",");
      const list = scopedGroups.get(key) ?? [];
      list.push(item);
      scopedGroups.set(key, list);
    }
    for (const group of scopedGroups.values()) {
      await processNotifGroup(group, group[0]!.channels);
    }

    if (mutated) {
      onScheduleUpdatedHook();
    }
  };

  const EPHEMERAL_TRIGGER_BLOCK_LOG_COOLDOWN_MS = 30 * 60_000;
  const lastEphemeralTriggerBlockLogMs = new Map<string, number>();

  onPerceptionSignalsHook = async (signals: PerceptionSignalEvent[]): Promise<void> => {
    if (stopped || isMemoryMcpActive() || isDeparted() || signals.length === 0) return;
    const nowMs = clock.now();
    for (const sig of signals) {
      if (!sig.ephemeral) {
        scheduleStore.supersedePendingTriggersBySignal(toTriggerSignalInput(sig), nowMs);
      }
    }
    const record = scheduleStore.readRecord();
    if (!record || !record.schedule.triggers?.length) return;
    const firedKeys = scheduleStore.readFiredKeys(nowMs);

    const matchedMap = new Map<
      string,
      {
        signal: PerceptionSignalEvent;
        rule: ReturnType<typeof evaluateMatchingTriggers>[number]["rule"];
        firedKey: string;
      }
    >();

    for (const signal of signals) {
      const decisions = evaluateMatchingTriggers({
        record,
        firedKeys,
        signal,
        nowMs,
        timeZone: config.timezone,
      });
      for (const d of decisions) {
        if (d.matched) {
          matchedMap.set(d.rule.id, { signal, rule: d.rule, firedKey: d.firedKey });
        } else if (
          !(
            signal.ephemeral &&
            (d.skipReason === "min_minutes_not_met" ||
              d.skipReason === "cooldown" ||
              d.skipReason === "habit_once_per_logical_day" ||
              d.skipReason === "desk_away_shared_cooldown")
          )
        ) {
          await perception.appendDebugLog({
            kind: "trigger_skipped",
            triggerId: d.rule.id,
            on: d.rule.on,
            signalSummary: signal.summary,
            skipReason: d.skipReason,
          });
        }
      }
    }

    const matchedList = Array.from(matchedMap.values());
    if (matchedList.length === 0) return;

    const circadianCfg = mergeCircadianConfig(config.circadian);
    const today = localDay(nowMs, config.timezone);
    const sleepStatus = getSleepWindowStatus(nowMs, config.timezone, circadianCfg);
    const dndEval = evaluateDnd(record.schedule, nowMs, config.timezone);
    const budgetLimit = circadianCfg.dailyWakeBudget ?? 5;
    const budgetUsed = scheduleStore.getBudgetUsedToday(today);
    const lastUserMs = events.getLastUserMessageMs();

    let blockReason: string | null = null;
    if (perceptionWakeInFlight || heartbeatInFlight) {
      blockReason = "wake_in_flight";
    } else if (config.door.state !== "open") {
      blockReason = `door_${config.door.state}`;
    } else if (!circadianCfg.proactiveEnabled) {
      blockReason = "proactive_disabled";
    } else if (config.userStatus?.undisturbed) {
      blockReason = "user_undisturbed";
    } else if (sleepStatus.inSleepWindow) {
      blockReason = "in_sleep_window";
    } else if (dndEval.inDnd) {
      blockReason = "in_resident_dnd";
    } else if (cinema.getActiveCoWatchSession()) {
      blockReason = "cinema_active";
    } else if (budgetUsed >= budgetLimit) {
      blockReason = "budget_exhausted";
    } else if (consecutiveUnansweredWakes >= 2) {
      blockReason = "unanswered_cap";
    } else if (lastUserMs !== null && nowMs - lastUserMs < AWAKE_WINDOW_MS) {
      blockReason = "user_in_active_chat";
    }

    if (blockReason) {
      let anyDeferred = false;
      const canDeferReason = DEFER_TRIGGER_BLOCK_REASONS.has(blockReason as PendingTriggerReason);
      for (const entry of matchedList) {
        const deferred = !entry.signal.ephemeral && canDeferReason;
        if (deferred) {
          scheduleStore.enqueuePendingTrigger(
            {
              triggerId: entry.rule.id,
              firedKey: entry.firedKey,
              signal: toTriggerSignalInput(entry.signal),
              reason: blockReason as PendingTriggerReason,
              enqueuedAt: nowMs,
              retryCount: 0,
              nextRetryAt: nowMs,
            },
            nowMs,
          );
          anyDeferred = true;
        }
        let shouldLogBlock = true;
        if (entry.signal.ephemeral) {
          const throttleKey = `${entry.rule.id}:${blockReason}`;
          const prevLoggedAt = lastEphemeralTriggerBlockLogMs.get(throttleKey);
          if (
            prevLoggedAt !== undefined &&
            nowMs >= prevLoggedAt &&
            nowMs - prevLoggedAt < EPHEMERAL_TRIGGER_BLOCK_LOG_COOLDOWN_MS
          ) {
            shouldLogBlock = false;
          } else {
            lastEphemeralTriggerBlockLogMs.set(throttleKey, nowMs);
            if (lastEphemeralTriggerBlockLogMs.size > 128) {
              for (const [k, ts] of lastEphemeralTriggerBlockLogMs) {
                if (nowMs - ts >= EPHEMERAL_TRIGGER_BLOCK_LOG_COOLDOWN_MS) {
                  lastEphemeralTriggerBlockLogMs.delete(k);
                }
              }
            }
          }
        }
        if (shouldLogBlock) {
          await perception.appendDebugLog({
            kind: "trigger_blocked",
            triggerId: entry.rule.id,
            on: entry.rule.on,
            signalSummary: entry.signal.summary,
            note: entry.rule.note,
            blockReason,
            ...(deferred ? { deferred: true } : {}),
          });
        }
      }
      if (anyDeferred) {
        onScheduleUpdatedHook();
      }
      return;
    }

    const chosen = matchedList[0]!;
    for (const extra of matchedList.slice(1)) {
      if (!extra.signal.ephemeral) {
        scheduleStore.enqueuePendingTrigger(
          {
            triggerId: extra.rule.id,
            firedKey: extra.firedKey,
            signal: toTriggerSignalInput(extra.signal),
            reason: "wake_in_flight",
            enqueuedAt: nowMs,
            retryCount: 0,
            nextRetryAt: nowMs,
          },
          nowMs,
        );
      }
    }

    const { signal, rule, firedKey } = chosen;
    perceptionWakeInFlight = true;
    const wakeReason = buildTriggerWakeReason(toTriggerSignalInput(signal), rule.note, nowMs);
    const job = (async () => {
      try {
        const wakeOutcome = await executeWakeTurn(wakeReason, {
          countTowardsUnanswered: true,
        });
        recordTodayWake(
          clock.now(),
          `感知触发（${signal.summary}）`,
          !wakeOutcome.ok ? "error" : wakeOutcome.silent ? "silent" : "replied",
        );
        if (wakeOutcome.ok) {
          scheduleStore.removePendingTrigger(rule.id, signal.at);
          scheduleStore.markFired(firedKey, clock.now());
          if (!wakeOutcome.silent) {
            scheduleStore.incrementBudgetUsedToday(localDay(clock.now(), config.timezone));
          }
          await perception.appendDebugLog({
            kind: "trigger_woke",
            triggerId: rule.id,
            on: rule.on,
            signalSummary: signal.summary,
            note: rule.note,
            outcome: wakeOutcome.silent ? "silent" : "replied",
            budgeted: !wakeOutcome.silent,
          });
        } else {
          const latestUserMs = events.getLastUserMessageMs();
          const userRepliedMeanwhile = latestUserMs !== null && latestUserMs >= signal.at;
          const retryQueued = !signal.ephemeral && !stopped && !userRepliedMeanwhile;
          if (retryQueued) {
            const failAt = clock.now();
            scheduleStore.enqueuePendingTrigger(
              {
                triggerId: rule.id,
                firedKey,
                signal: toTriggerSignalInput(signal),
                reason: "wake_error",
                enqueuedAt: nowMs,
                retryCount: 1,
                nextRetryAt: failAt + PENDING_TRIGGER_RETRY_BACKOFF_MS,
              },
              failAt,
            );
            onScheduleUpdatedHook();
          }
          await perception.appendDebugLog({
            kind: "trigger_wake_error",
            triggerId: rule.id,
            on: rule.on,
            signalSummary: signal.summary,
            note: rule.note,
            ...(retryQueued ? { retryQueued: true } : {}),
          });
        }
      } finally {
        perceptionWakeInFlight = false;
        if (scheduleStore.readPendingTriggers(clock.now()).length > 0) {
          onScheduleUpdatedHook();
        }
      }
    })();
    void trackBackground(job);
  };

  const extractMarkdownBullets = (raw: string, maxItems: number): string[] => {
    const body = stripFrontmatter(raw);
    const items: string[] = [];
    for (const line of body.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("<!--")) continue;
      const cleaned = trimmed.replace(/^[-*+]\s+/, "").trim();
      if (!cleaned) continue;
      items.push(cleaned);
      if (items.length >= maxItems) break;
    }
    return items;
  };

  const computeRecent7dActiveDaysInSlot = (nowMs: number, timeZone: string): number => {
    const sevenDaysAgo = nowMs - 7 * 86_400_000;
    const nowHm = localDateTime(nowMs, timeZone).slice(11, 16);
    const [nowH, nowM] = nowHm.split(":").map(Number);
    const nowMin = (nowH ?? 0) * 60 + (nowM ?? 0);
    const rows = db
      .query(
        `SELECT created_at FROM events
         WHERE role = 'user'
           AND kind IN ('chat', 'door_note')
           AND status = 'active'
           AND created_at >= ?
           AND created_at < ?`,
      )
      .all(sevenDaysAgo, nowMs) as Array<{ created_at: number }>;
    const activeDays = new Set<string>();
    for (const r of rows) {
      const dt = localDateTime(r.created_at, timeZone);
      const day = dt.slice(0, 10);
      const hm = dt.slice(11, 16);
      const [h, m] = hm.split(":").map(Number);
      const min = (h ?? 0) * 60 + (m ?? 0);
      const rawDiff = Math.abs(min - nowMin);
      const circularDiff = Math.min(rawDiff, 1440 - rawDiff);
      if (circularDiff <= 60) {
        activeDays.add(day);
      }
    }
    return Math.min(7, activeDays.size);
  };

  const readRecentConversationTail = (): string[] => {
    const rows = db
      .query(
        `SELECT role, content FROM events
         WHERE status = 'active'
           AND role IN ('user', 'assistant')
           AND kind IN ('chat', 'wake', 'door_note')
           AND COALESCE(json_extract(metadata, '$.silent'), 0) != 1
           AND TRIM(content) != ''
         ORDER BY seq DESC
         LIMIT 4`,
      )
      .all() as Array<{ role: string; content: string }>;
    return rows
      .reverse()
      .map((r) => `${r.role === "user" ? "对方" : "助手"}：${r.content.replace(/\s+/g, " ").trim()}`);
  };

  const buildPulseSnapshotInput = async (params: {
    nowMs: number;
    today: string;
    inSleepWindow: boolean;
    inResidentDnd: boolean;
    cinemaActive: boolean;
    proactiveEnabled: boolean;
    wakeBudgetRemaining: number;
    unreadDoorNotesCount: number;
  }): Promise<PulseSnapshotInput> => {
    const [stateRaw, openRaw, datesRaw] = await Promise.all([
      fs.readFile(path.join(dataDir, "memory", "core", "state.md"), "utf8").catch(() => ""),
      fs.readFile(path.join(dataDir, "memory", "core", "open.md"), "utf8").catch(() => ""),
      fs.readFile(path.join(dataDir, "memory", "core", "dates.md"), "utf8").catch(() => ""),
    ]);

    const filteredState = stateRaw ? filterActiveStateMarkdown(stateRaw, params.today) : null;
    const activeStateItems = filteredState ? extractMarkdownBullets(filteredState, 6) : [];
    const openItems = openRaw ? extractMarkdownBullets(openRaw, 5) : [];
    const upcomingDates = datesRaw
      ? findUpcomingCoreDates(datesRaw, params.today, 1).map((m) => {
          const dayLabel = m.daysUntil === 0 ? "今天" : "明天";
          const years = m.anniversaryYears ? `（第 ${m.anniversaryYears} 周年）` : "";
          return `${dayLabel}：${m.entry.text}${years}`;
        })
      : [];
    const perceptionCfg = perception.getConfig();
    if (perceptionCfg.enabled && perceptionCfg.ambient.enabled) {
      const calendarOverrides = loadCalendarOverridesSync(dataDir);
      const ambientDates = buildAmbientPulseDates(
        params.today,
        perceptionCfg.ambient.region,
        calendarOverrides,
      );
      upcomingDates.push(...ambientDates);
    }

    const lastUserMessageMs = events.getLastUserMessageMs();
    const stillUnanswered =
      lastProactiveUnanswered &&
      (lastUserMessageMs === null ||
        lastProactiveWakeAtMs === null ||
        lastUserMessageMs < lastProactiveWakeAtMs);

    const pendingRelationSignals = events
      .listUnnoticedEvents(5, {
        excludeKinds: ["music.listen_together", "music.relay_queued"],
      })
      .map((ev) => {
      const meta = ev.metadata ?? {};
      const title =
        typeof meta.title === "string" && meta.title.trim() ? `「${meta.title.trim()}」` : "";
      if (ev.kind === "privacy.peeked") return `对方拆封查看了上锁抽屉条目${title}`;
      if (ev.kind === "share.opened") return `对方拆阅了之前分享的内容${title}`;
      if (ev.kind === "hub.note.opened") {
        const itemTitle =
          typeof meta.itemTitle === "string" && meta.itemTitle.trim() ? `《${meta.itemTitle.trim()}》` : "架上作品";
        const anchor =
          typeof meta.anchorLabel === "string" && meta.anchorLabel.trim() ? `（${meta.anchorLabel.trim()}）` : "";
        return `对方拆阅了你在${itemTitle}${anchor}的剧透折叠批注`;
      }
      if (ev.kind === "hub.note.added") {
        const itemTitle =
          typeof meta.itemTitle === "string" && meta.itemTitle.trim() ? `《${meta.itemTitle.trim()}》` : "架上作品";
        const anchor =
          typeof meta.anchorLabel === "string" && meta.anchorLabel.trim() ? `（${meta.anchorLabel.trim()}）` : "";
        const repliedToResident = meta.repliedToActor === "resident";
        const locked = meta.lockedForResident === true;
        if (locked) {
          return repliedToResident
            ? `对方回复了你在${itemTitle}${anchor}的批注（防剧透已折叠）`
            : `对方在${itemTitle}${anchor}留了一条防剧透批注`;
        }
        const excerpt =
          typeof meta.bodyExcerpt === "string" && meta.bodyExcerpt.trim()
            ? `：「${meta.bodyExcerpt.trim()}」`
            : "";
        return repliedToResident
          ? `对方回复了你在${itemTitle}${anchor}的批注${excerpt}`
          : `对方在${itemTitle}${anchor}留了一条新批注${excerpt}`;
      }
      if (ev.kind === "door_note.opened") {
        const excerpt =
          typeof meta.excerpt === "string" && meta.excerpt.trim()
            ? `（「${meta.excerpt.trim()}」）`
            : "";
        return `对方拆阅了你留在门缝下的纸条${excerpt}`;
      }
      return ev.content.trim() || "存在未处理的系统关系事件";
    });
    for (const req of space.listPendingRequestsForResident(3)) {
      pendingRelationSignals.push(`对方请求查看你抽屉里的「${req.targetTitle}」`);
    }
    const deskSeenAtMs = Number(events.getCursor("desk_seen_at") ?? "0") || 0;
    const deskPulseSignals = await space.getDeskPulseSignals(deskSeenAtMs).catch(() => []);
    pendingRelationSignals.push(...deskPulseSignals);
    const drawerTitlesSeenAtMs = Number(events.getCursor("user_drawer_titles_seen_at") ?? "0") || 0;
    const drawerTitlePulseSignals = await space
      .getUserDrawerTitlePulseSignals(drawerTitlesSeenAtMs)
      .catch(() => []);
    pendingRelationSignals.push(...drawerTitlePulseSignals);
    const hubSeenAtMs = Number(events.getCursor("hub_seen_at") ?? "0") || 0;
    pendingRelationSignals.push(...hub.getPulseSignals(hubSeenAtMs));

    return {
      nowMs: params.nowMs,
      timeZone: config.timezone,
      doorState: config.door.state,
      unreadDoorNotesCount: params.unreadDoorNotesCount,
      inSleepWindow: params.inSleepWindow,
      inResidentDnd: params.inResidentDnd,
      userUndisturbed: Boolean(config.userStatus?.undisturbed),
      cinemaActive: params.cinemaActive,
      proactiveEnabled: params.proactiveEnabled,
      wakeBudgetRemaining: params.wakeBudgetRemaining,
      consecutiveUnansweredWakes,
      lastUserMessageMs,
      lastInteractionMs: events.getLastInteractionMs(),
      lastWakeMs,
      lastPulseEvalMs,
      perceptionLine: (() => {
        const base = perception.renderContextLine({ activeChatRecent: false });
        const house = housePresence.renderPulseLine(config.timezone, params.nowMs);
        if (base && house) return `${base} | ${house}`;
        return base ?? house;
      })(),
      recent7dActiveDaysInSlot: computeRecent7dActiveDaysInSlot(params.nowMs, config.timezone),
      lastProactiveUnanswered: stillUnanswered,
      todayWakes: getTodayWakes(params.today),
      activeStateItems,
      openItems,
      upcomingDates,
      userMoodText: config.userStatus?.moodText ?? null,
      pendingRelationSignals: pendingRelationSignals.slice(0, 8),
      recentConversationTail: readRecentConversationTail(),
      residentMoodNote: config.residentStatus?.moodText ?? config.door.note ?? null,
    };
  };

  let lastObservedResidentDndActive: boolean | null = null;
  let coolingOffRefreshInFlight: Promise<boolean> | null = null;

  const emitResidentDndIfChanged = (nowMs = clock.now()): boolean => {
    const currentDndActive = evaluateDnd(
      scheduleStore.readRecord()?.schedule,
      nowMs,
      config.timezone,
    ).blocked;
    if (lastObservedResidentDndActive !== null && lastObservedResidentDndActive !== currentDndActive) {
      sse.emit("door.updated", {
        state: config.door.state,
        note: config.door.note,
        updatedAt: config.door.updatedAt || nowMs,
        coolingOffStartedAt: config.door.coolingOffStartedAt ?? null,
        departedAt: config.door.departedAt ?? null,
        farewell: config.door.farewell ?? null,
        residentDndActive: currentDndActive,
      });
    }
    lastObservedResidentDndActive = currentDndActive;
    return currentDndActive;
  };

  const ensureCoolingOffFresh = (nowMs = clock.now()): Promise<boolean> => {
    if (coolingOffRefreshInFlight) return coolingOffRefreshInFlight;
    if (
      config.door.state !== "cooling_off" ||
      typeof config.door.coolingOffStartedAt !== "number" ||
      nowMs - config.door.coolingOffStartedAt < 72 * 3_600_000
    ) {
      return Promise.resolve(false);
    }
    const job = (async () => {
      config.door.state = "closed";
      config.door.coolingOffStartedAt = null;
      config.door.updatedAt = nowMs;
      await saveConfig(dataDir, config);
      events.append({
        sessionId: engine.getActiveSessionId(),
        turnId: null,
        role: "system",
        kind: "door.updated",
        content: "冷静期满 72 小时自然结束，门状态回落为关门",
        metadata: { from: "cooling_off", to: "closed", reason: "cooling_off_expired" },
      });
      const dnd = evaluateDnd(scheduleStore.readRecord()?.schedule, nowMs, config.timezone);
      lastObservedResidentDndActive = dnd.blocked;
      sse.emit("door.updated", {
        state: "closed",
        note: config.door.note,
        updatedAt: nowMs,
        coolingOffStartedAt: null,
        departedAt: null,
        farewell: null,
        residentDndActive: dnd.blocked,
      });
      return true;
    })();
    coolingOffRefreshInFlight = job.finally(() => {
      coolingOffRefreshInFlight = null;
    });
    return coolingOffRefreshInFlight;
  };

  const tickHeartbeat = async (): Promise<
    | HeartbeatDecision
    | { action: "alarm"; by: "alarm" | "daily"; key: string; reason: string; budgeted: boolean }
    | { action: "dnd_release"; count: number; reason: string }
    | {
        action: "trigger_catchup";
        triggerId: string;
        firedKey: string;
        reason: string;
        mergedTriggerIds?: string[];
      }
  > => {
    if (stopped || heartbeatInFlight || perceptionWakeInFlight || isMemoryMcpActive() || isDeparted()) {
      return { action: "idle" };
    }
    heartbeatInFlight = true;
    alarmBackoffMinMs = 0;
    try {
      const nowMs = clock.now();
      await ensureCoolingOffFresh(nowMs);
      const today = localDay(nowMs, config.timezone);
      const circadianCfg = mergeCircadianConfig(config.circadian);
      const sleepStatus = getSleepWindowStatus(nowMs, config.timezone, circadianCfg);
      await cinema.checkIdleStatus(sleepStatus.inSleepWindow).catch(() => {});

      const scheduleRecord = scheduleStore.readRecord();
      emitResidentDndIfChanged(nowMs);
      const firedKeys = scheduleStore.readFiredKeys(nowMs);
      const dndPending = scheduleStore.readDndPending();
      const cinemaActive = Boolean(cinema.getActiveCoWatchSession());
      const budgetLimit = circadianCfg.dailyWakeBudget ?? 5;
      const budgetUsed = scheduleStore.getBudgetUsedToday(today);

      // 0) 补发因勿扰/睡眠窗/通道异常暂缓的离线 wake 推送（仅走通知通道，不占用唤醒流程）
      await flushPendingNotifications(nowMs);

      // 1) 走出 Psyber 自设阻塞勿扰时段：合并唤醒回复暂缓的用户消息（成功后再按 latestEventId 清理游标，失败 5 分钟后重试，不扣额度）
      if (dndPending) {
        const dndEval = evaluateDnd(scheduleRecord?.schedule, nowMs, config.timezone);
        if (!dndEval.blocked) {
          if (cinemaActive) {
            alarmBackoffMinMs = 5 * 60_000;
          } else {
            const reason = `刚才在我的勿扰时段里收到 ${dndPending.count} 条新消息，现在已走出勿扰时段。`;
            const wakeOutcome = await executeWakeTurn(reason, {
              countTowardsUnanswered: false,
              bypassSleepWindow: true,
            });
            if (wakeOutcome.ok) {
              scheduleStore.clearDndPendingIfMatch(dndPending.latestEventId);
              rescheduleAlarmTimer();
              return { action: "dnd_release", count: dndPending.count, reason };
            }
            alarmBackoffMinMs = 5 * 60_000;
            rescheduleAlarmTimer();
            return { action: "idle" };
          }
        }
      }

      // 2) Psyber 自约一次性闹钟与每日定点（受用户总开关、勿扰与每日唤醒额度护栏约束；30m 内真实对话不扣额度）
      if (scheduleRecord) {
        const dueItems = findPendingDue(
          scheduleRecord,
          firedKeys,
          nowMs,
          config.timezone,
          events.getLastUserMessageMs(),
        );
        if (dueItems.length > 0) {
          const userUndisturbedNow = Boolean(config.userStatus?.undisturbed);
          const runnableDue = cinemaActive
            ? undefined
            : userUndisturbedNow
              ? dueItems.find((d) => d.by === "alarm" && d.mode === "solitude")
              : dueItems[0];
          if (!runnableDue) {
            // 观影活跃期或用户开勿扰（且无独处自约闹钟）时退避 5 分钟，杜绝 1 秒死循环空转
            alarmBackoffMinMs = 5 * 60_000;
          } else {
            const due = runnableDue;
            const isSolitudeAlarm = due.by === "alarm" && due.mode === "solitude";
            const needsBudget = !due.awakeAtDue && !isSolitudeAlarm;
            if (!circadianCfg.proactiveEnabled || (needsBudget && budgetUsed >= budgetLimit)) {
              scheduleStore.markFired(due.key, nowMs);
              rescheduleAlarmTimer();
            } else {
              const label = isSolitudeAlarm
                ? "独处自约闹钟"
                : due.by === "alarm"
                  ? "一次性闹钟"
                  : "每日定点";
              const timeText = formatCompactTime(due.dueMs, nowMs, config.timezone);
              const reason = `${label}到点（${timeText}）${due.note ? `｜当时留给自己的提示：${due.note}` : ""}`;
              const wakeOutcome = await executeWakeTurn(reason, {
                countTowardsUnanswered: false,
                bypassSleepWindow: true,
                updateLastWakeMs: !isSolitudeAlarm,
              });
              const wakeDoneMs = clock.now();
              recordTodayWake(
                wakeDoneMs,
                `${label}（${timeText}）${due.note ? `：${due.note}` : ""}`,
                !wakeOutcome.ok ? "error" : wakeOutcome.silent ? "silent" : "replied",
              );
              if (wakeOutcome.ok) {
                scheduleStore.markFired(due.key, nowMs);
                if (isSolitudeAlarm) {
                  lastSolitudeMs = wakeDoneMs;
                }
                if (!due.awakeAtDue && !wakeOutcome.silent) {
                  scheduleStore.incrementBudgetUsedToday(today);
                }
                rescheduleAlarmTimer();
                return {
                  action: "alarm",
                  by: due.by,
                  key: due.key,
                  reason,
                  budgeted: !due.awakeAtDue && !wakeOutcome.silent,
                };
              }
              alarmBackoffMinMs = 5 * 60_000;
              rescheduleAlarmTimer();
              return { action: "idle" };
            }
          }
        }
      }

      // 3) 补发/重试因睡眠窗、勿扰或 API 异常暂缓的一次性感知条件触发器（TTL / 状态反转 / 用户已互动自动淘汰）
      const pendingTriggers = scheduleStore.readPendingTriggers(nowMs);
      if (pendingTriggers.length > 0) {
        const lastUserMsForPending = events.getLastUserMessageMs();
        const snap = perception.getSnapshot();
        const validPending = scheduleStore.prunePendingTriggers(nowMs, (item) => {
          if (lastUserMsForPending !== null && lastUserMsForPending >= item.signal.at) {
            return false;
          }
          if (isPendingTriggerStaleBySnapshot(item.signal, snap, nowMs, sleepStatus.inSleepWindow)) {
            return false;
          }
          if (!scheduleRecord) return false;
          const matches = evaluateMatchingTriggers({
            record: scheduleRecord,
            firedKeys,
            signal: item.signal,
            nowMs,
            timeZone: config.timezone,
          });
          return matches.some((d) => d.rule.id === item.triggerId && d.matched);
        });

        const dueTriggers = validPending
          .filter((item) => item.nextRetryAt <= nowMs)
          .sort((a, b) => a.signal.at - b.signal.at);
        if (dueTriggers.length > 0) {
          const dndEval = evaluateDnd(scheduleRecord?.schedule, nowMs, config.timezone);
          const duePairs = dueTriggers
            .map((item) => ({
              item,
              rule: scheduleRecord?.schedule.triggers?.find((r) => r.id === item.triggerId),
            }))
            .filter(
              (pair): pair is { item: PendingTriggerItem; rule: NonNullable<typeof pair.rule> } => {
                if (!pair.rule) {
                  scheduleStore.removePendingTrigger(pair.item.triggerId, pair.item.signal.at);
                  return false;
                }
                return true;
              },
            );

          if (duePairs.length > 0) {
            let blockReason: string | null = null;
            if (config.door.state !== "open") {
              blockReason = `door_${config.door.state}`;
            } else if (!circadianCfg.proactiveEnabled) {
              blockReason = "proactive_disabled";
            } else if (config.userStatus?.undisturbed) {
              blockReason = "user_undisturbed";
            } else if (sleepStatus.inSleepWindow) {
              blockReason = "in_sleep_window";
            } else if (dndEval.inDnd) {
              blockReason = "in_resident_dnd";
            } else if (cinemaActive) {
              blockReason = "cinema_active";
            } else if (budgetUsed >= budgetLimit) {
              blockReason = "budget_exhausted";
            } else if (consecutiveUnansweredWakes >= 2) {
              blockReason = "unanswered_cap";
            } else if (
              lastUserMsForPending !== null &&
              nowMs - lastUserMsForPending < AWAKE_WINDOW_MS
            ) {
              blockReason = "user_in_active_chat";
            }

            if (blockReason) {
              if (
                blockReason === "in_sleep_window" ||
                blockReason === "in_resident_dnd" ||
                blockReason === "user_undisturbed" ||
                blockReason === "cinema_active"
              ) {
                if (blockReason === "cinema_active") {
                  for (const { item } of duePairs) {
                    scheduleStore.enqueuePendingTrigger(
                      { ...item, nextRetryAt: nowMs + 5 * 60_000 },
                      nowMs,
                    );
                  }
                } else {
                  for (const { item } of duePairs) {
                    if (item.reason !== blockReason) {
                      scheduleStore.enqueuePendingTrigger(
                        { ...item, reason: blockReason as PendingTriggerReason },
                        nowMs,
                      );
                    }
                  }
                }
              } else {
                for (const { item, rule } of duePairs) {
                  scheduleStore.removePendingTrigger(item.triggerId, item.signal.at);
                  await perception.appendDebugLog({
                    kind: "trigger_blocked",
                    triggerId: rule.id,
                    on: rule.on,
                    signalSummary: item.signal.summary,
                    note: rule.note,
                    blockReason,
                    droppedPending: true,
                  });
                }
              }
              rescheduleAlarmTimer();
            } else {
              const wakeReason =
                duePairs.length === 1
                  ? buildTriggerWakeReason(
                      duePairs[0]!.item.signal,
                      duePairs[0]!.rule.note,
                      nowMs,
                      duePairs[0]!.item.reason,
                    )
                  : [
                      `合并感知条件触发（以下 ${duePairs.length} 条此前因暂缓或异常重试累计，合并为本次一次唤醒）：`,
                      ...duePairs.map(({ item, rule }) => {
                        const when = formatCompactTime(item.signal.at, nowMs, config.timezone);
                        return `- ${when} ${item.signal.summary}（${formatDeferredReasonLabel(item.reason)}）｜当时留给自己的提示：${rule.note}`;
                      }),
                    ].join("\n");

              const wakeOutcome = await executeWakeTurn(wakeReason, {
                countTowardsUnanswered: true,
              });
              const doneMs = clock.now();
              const summaryLabel =
                duePairs.length === 1
                  ? `感知触发（${duePairs[0]!.item.signal.summary}）`
                  : `感知触发合并（${duePairs.map((p) => p.item.signal.summary).join("；")}）`;
              recordTodayWake(
                doneMs,
                summaryLabel,
                !wakeOutcome.ok ? "error" : wakeOutcome.silent ? "silent" : "replied",
              );

              if (wakeOutcome.ok) {
                for (const { item, rule } of duePairs) {
                  scheduleStore.removePendingTrigger(item.triggerId, item.signal.at);
                  await perception.appendDebugLog({
                    kind: "trigger_woke",
                    triggerId: rule.id,
                    on: rule.on,
                    signalSummary: item.signal.summary,
                    note: rule.note,
                    outcome: wakeOutcome.silent ? "silent" : "replied",
                    budgeted: !wakeOutcome.silent,
                    deferredFromMs: item.signal.at,
                    ...(duePairs.length > 1 ? { mergedCount: duePairs.length } : {}),
                  });
                }
                scheduleStore.markFired(
                  duePairs.map((p) => p.item.firedKey),
                  doneMs,
                );
                if (!wakeOutcome.silent) {
                  scheduleStore.incrementBudgetUsedToday(localDay(doneMs, config.timezone));
                }
                rescheduleAlarmTimer();
                return {
                  action: "trigger_catchup",
                  triggerId: duePairs[0]!.item.triggerId,
                  firedKey: duePairs[0]!.item.firedKey,
                  reason: wakeReason,
                  ...(duePairs.length > 1
                    ? { mergedTriggerIds: duePairs.map((p) => p.item.triggerId) }
                    : {}),
                };
              }

              const retryAt = doneMs + PENDING_TRIGGER_RETRY_BACKOFF_MS;
              const latestUserMsAfterWake = events.getLastUserMessageMs();
              for (const { item, rule } of duePairs) {
                const userRepliedMeanwhile =
                  latestUserMsAfterWake !== null && latestUserMsAfterWake >= item.signal.at;
                const nextRetryCount = item.retryCount + 1;
                if (!userRepliedMeanwhile && nextRetryCount <= PENDING_TRIGGER_MAX_RETRIES) {
                  scheduleStore.enqueuePendingTrigger(
                    {
                      ...item,
                      reason: "wake_error",
                      retryCount: nextRetryCount,
                      nextRetryAt: retryAt,
                    },
                    doneMs,
                  );
                } else {
                  scheduleStore.removePendingTrigger(item.triggerId, item.signal.at);
                }
                await perception.appendDebugLog({
                  kind: "trigger_wake_error",
                  triggerId: rule.id,
                  on: rule.on,
                  signalSummary: item.signal.summary,
                  note: rule.note,
                  retryCount: nextRetryCount,
                });
              }
              rescheduleAlarmTimer();
              return { action: "idle" };
            }
          }
        }
      }

      const logicalToday = sleepStatus.nightDate;
      const coverage = await resolveBedtimeCoverage(logicalToday);
      const unsettledPriorNightDate = sleepStatus.inSleepWindow
        ? null
        : findUnsettledNightBefore(logicalToday, coverage);
      const hasUnsettledCurrentNight = sleepStatus.inSleepWindow
        ? hasUnsettledActivityForNight(sleepStatus.nightDate, coverage)
        : false;
      const unreadDoorNotesCount = events.countUnreadDoorNotes();
      const oldestUnreadDoorNoteMs =
        unreadDoorNotesCount > 0 ? events.getOldestUnreadDoorNoteMs() : null;
      const wakeBudgetRemaining = Math.max(0, budgetLimit - scheduleStore.getBudgetUsedToday(today));

      const decision = evaluateHeartbeat({
        nowMs,
        timeZone: config.timezone,
        circadian: circadianCfg,
        doorState: config.door.state,
        lastBedtimeNightDate: coverage.effectiveLast,
        hasUnsettledCurrentNight,
        hasUnsettledPriorNight: unsettledPriorNightDate !== null,
        unsettledPriorNightDate,
        lastInteractionMs: events.getLastInteractionMs(),
        lastWakeMs,
        consecutiveUnansweredWakes,
        unreadDoorNotesCount,
        oldestUnreadDoorNoteMs,
        userUndisturbed: Boolean(config.userStatus?.undisturbed),
        wakeBudgetRemaining,
      });

      // 若存在尚未出勿扰回复的暂缓用户消息，暂缓触发 bedtime 换段，避免把未回消息切进旧会话
      if (decision.action === "sleep_tidy" && !scheduleStore.readDndPending()) {
        let cutoffSeq: number | null | undefined;
        if (decision.cutoffBeforeSleepEnd && typeof decision.sleepEndMs === "number") {
          const row = db
            .query(
              `SELECT MAX(seq) AS max_seq FROM events
               WHERE status IN ('active', 'retracted')
                 AND role IN ('user', 'assistant', 'tool')
                 AND kind IN ('chat', 'wake', 'door_note', 'wake_trigger', 'tool_result', 'cinema_relay')
                 AND created_at <= ?`,
            )
            .get(decision.sleepEndMs) as { max_seq: number | null } | null;
          cutoffSeq = row?.max_seq ?? null;
        }
        void enqueueTidy("bedtime", decision.nightDate, cutoffSeq);
        return decision;
      }

      const runCircadianProactiveFallback = async (): Promise<HeartbeatDecision> => {
        if (decision.action === "proactive" && !cinemaActive) {
          const wakeOutcome = await executeWakeTurn(decision.reason, {
            countTowardsUnanswered: true,
          });
          const wakeDoneMs = clock.now();
          recordTodayWake(
            wakeDoneMs,
            decision.reason,
            !wakeOutcome.ok ? "error" : wakeOutcome.silent ? "silent" : "replied",
          );
          if (wakeOutcome.ok && !wakeOutcome.silent) {
            scheduleStore.incrementBudgetUsedToday(localDay(wakeDoneMs, config.timezone));
          }
          return decision;
        }
        return decision.action === "proactive" ? { action: "idle" } : decision;
      };

      const pulseCfg = mergePulseConfig(config.pulse);
      if (pulseCfg.mode === "off") {
        return await runCircadianProactiveFallback();
      }

      // 仅当显式配置了 decision 或 digest 轻量槽位（或测试显式注入）时才进第 2 层；严禁悄悄回落至昂贵 chat 主模型
      const hasExplicitDecision = Boolean(
        opts.decisionClient ||
          (config.llm?.slots?.decision?.provider?.trim() &&
            config.llm?.slots?.decision?.model?.trim()),
      );
      const hasExplicitDigest = Boolean(
        opts.digestModel ||
          (config.llm?.slots?.digest?.provider?.trim() &&
            config.llm?.slots?.digest?.model?.trim()),
      );
      const digestDecisionFallback: DecisionClient | undefined =
        hasExplicitDigest && digestModel
          ? new LlmFallbackDecisionClient(digestModel, "digest-fallback")
          : undefined;
      const pulsePrimaryClient: DecisionClient | undefined = hasExplicitDecision
        ? bedtimeDecisionClient
        : digestDecisionFallback;
      const pulseFallbackClient: DecisionClient | undefined =
        hasExplicitDecision && digestDecisionFallback ? digestDecisionFallback : undefined;

      // Spec 06 · 第 1 层确定性硬门禁（0 Token、零磁盘与全表扫描；睡眠窗/冷却/活跃对话等例行拦阻不刷 pulse.jsonl）
      const dndEval = evaluateDnd(scheduleRecord?.schedule, nowMs, config.timezone);
      const lastUserMessageMs = events.getLastUserMessageMs();

      const trySolitudeTrack = async (
        existingSnapshot?: PulseSnapshotInput,
      ): Promise<HeartbeatDecision | null> => {
        const solCfg = pulseCfg.solitude;
        if (!solCfg?.enabled) return null;
        const solitudeBudgetRemaining = Math.max(
          0,
          solCfg.dailyBudget - scheduleStore.getSolitudeBudgetUsedToday(today),
        );
        const solHard = evaluateSolitudeHardGate(
          {
            nowMs,
            inSleepWindow: sleepStatus.inSleepWindow,
            inResidentDnd: dndEval.inDnd,
            doorState: config.door.state,
            cinemaActive,
            proactiveEnabled: circadianCfg.proactiveEnabled,
            solitudeBudgetRemaining,
            lastUserMessageMs,
            lastSolitudeMs,
            lastSolitudeEvalMs,
            lastWakeMs,
            timeZone: config.timezone,
          },
          pulseCfg,
        );
        if (!solHard.allowed) return null;

        const snap =
          existingSnapshot ??
          (await buildPulseSnapshotInput({
            nowMs,
            today,
            inSleepWindow: sleepStatus.inSleepWindow,
            inResidentDnd: dndEval.inDnd,
            cinemaActive,
            proactiveEnabled: circadianCfg.proactiveEnabled,
            wakeBudgetRemaining,
            unreadDoorNotesCount,
          }));
        const solRes = await evaluateSolitudeWakeGate(
          {
            promptsDir,
            decisionClient: pulsePrimaryClient,
            fallbackDecisionClient: pulseFallbackClient,
            pulseConfig: pulseCfg,
          },
          {
            ...snap,
            solitudeBudgetRemaining,
            lastSolitudeMs,
            lastSolitudeEvalMs,
          },
          { signal: shutdownAc.signal },
        );
        if (solRes.action !== "blocked") {
          lastSolitudeEvalMs = nowMs;
        }
        if (pulseCfg.mode === "shadow") {
          if (solRes.action !== "blocked") {
            await appendPulseLog(dataDir, solRes.logEntry, pulseCfg.logEnabled);
          }
          return null;
        }
        if (solRes.action === "wake") {
          const wakeOutcome = await executeWakeTurn(solRes.wakeReason, {
            countTowardsUnanswered: false,
            updateLastWakeMs: false,
          });
          const wakeDoneMs = clock.now();
          const outcome: "replied" | "silent" | "error" = !wakeOutcome.ok
            ? "error"
            : wakeOutcome.silent
              ? "silent"
              : "replied";
          if (wakeOutcome.ok) {
            lastSolitudeMs = wakeDoneMs;
            scheduleStore.incrementSolitudeBudgetUsedToday(localDay(wakeDoneMs, config.timezone));
          }
          recordTodayWake(wakeDoneMs, solRes.wakeReason, outcome);
          await appendPulseLog(
            dataDir,
            { ...solRes.logEntry, outcome },
            pulseCfg.logEnabled,
          );
          return { action: "proactive", reason: solRes.wakeReason };
        }
        if (solRes.action !== "blocked") {
          await appendPulseLog(dataDir, solRes.logEntry, pulseCfg.logEnabled);
        }
        return null;
      };

      const hardGateInput: PulseHardGateInput = {
        nowMs,
        doorState: config.door.state,
        unreadDoorNotesCount,
        inSleepWindow: sleepStatus.inSleepWindow,
        inResidentDnd: dndEval.inDnd,
        userUndisturbed: Boolean(config.userStatus?.undisturbed),
        cinemaActive,
        proactiveEnabled: circadianCfg.proactiveEnabled,
        wakeBudgetRemaining,
        consecutiveUnansweredWakes,
        lastUserMessageMs,
        lastWakeMs,
        lastPulseEvalMs,
      };
      const preHard = evaluatePulseHardGate(hardGateInput, pulseCfg);
      if (!preHard.allowed) {
        const solDecision = await trySolitudeTrack();
        if (solDecision) return solDecision;
        return pulseCfg.mode === "shadow" ? await runCircadianProactiveFallback() : { action: "idle" };
      }

      // Spec 06 · 第 2 层周期脉冲门控（shadow 仅打分落日志不接管，active 正式接管并在异常时平滑退回保底心跳）
      const snapshotInput = await buildPulseSnapshotInput({
        nowMs,
        today,
        inSleepWindow: sleepStatus.inSleepWindow,
        inResidentDnd: dndEval.inDnd,
        cinemaActive,
        proactiveEnabled: circadianCfg.proactiveEnabled,
        wakeBudgetRemaining,
        unreadDoorNotesCount,
      });
      const pulseRes = await evaluatePulseWakeGate(
        {
          promptsDir,
          decisionClient: pulsePrimaryClient,
          fallbackDecisionClient: pulseFallbackClient,
          pulseConfig: pulseCfg,
        },
        snapshotInput,
        { signal: shutdownAc.signal },
      );
      if (pulseRes.action !== "blocked") {
        lastPulseEvalMs = nowMs;
      }

      if (pulseCfg.mode === "shadow") {
        if (pulseRes.action === "fallback") {
          console.warn("[psyber] pulse wake gate fallback (shadow):", pulseRes.fallbackReason);
        }
        if (pulseRes.action !== "blocked") {
          await appendPulseLog(dataDir, pulseRes.logEntry, pulseCfg.logEnabled);
        }
        await trySolitudeTrack(snapshotInput);
        return await runCircadianProactiveFallback();
      }

      // pulseCfg.mode === "active"
      if (pulseRes.action === "wake") {
        const wakeOutcome = await executeWakeTurn(pulseRes.wakeReason, {
          countTowardsUnanswered: true,
        });
        const wakeDoneMs = clock.now();
        const outcome: "replied" | "silent" | "error" = !wakeOutcome.ok
          ? "error"
          : wakeOutcome.silent
            ? "silent"
            : "replied";
        if (wakeOutcome.ok && !wakeOutcome.silent) {
          scheduleStore.incrementBudgetUsedToday(localDay(wakeDoneMs, config.timezone));
        }
        recordTodayWake(wakeDoneMs, pulseRes.wakeReason, outcome);
        await appendPulseLog(
          dataDir,
          { ...pulseRes.logEntry, outcome },
          pulseCfg.logEnabled,
        );
        return { action: "proactive", reason: pulseRes.wakeReason };
      }

      if (pulseRes.action === "fallback") {
        console.warn("[psyber] pulse wake gate fallback:", pulseRes.fallbackReason);
        await appendPulseLog(dataDir, pulseRes.logEntry, pulseCfg.logEnabled);
        return await runCircadianProactiveFallback();
      }

      if (pulseRes.action !== "blocked") {
        await appendPulseLog(dataDir, pulseRes.logEntry, pulseCfg.logEnabled);
      }
      const solDecision = await trySolitudeTrack(snapshotInput);
      if (solDecision) return solDecision;
      return { action: "idle" };
    } finally {
      heartbeatInFlight = false;
      if (scheduleStore.readPendingTriggers(clock.now()).length > 0) {
        rescheduleAlarmTimer();
      }
    }
  };

  let cinemaRelayInFlight = false;
  let cinemaWakeInFlight = false;
  let lastCinemaProactiveWakeMs = 0;
  let cinemaSilentDebounceUntilMs = 0;
  let cinemaProactiveErrorBackoffUntilMs = 0;
  let lastEvaluatedCinemaRelayWatermark = 0;
  let consecutiveUnansweredCinemaWakes = 0;
  let lastCinemaSessionIdForWake: string | null = cinema.getActiveSession()?.id ?? null;
  let lastCinemaBlockLogKey = "";

  onCinemaSessionChangedHook = (session) => {
    const nextId = session?.id ?? null;
    if (nextId !== lastCinemaSessionIdForWake) {
      lastCinemaSessionIdForWake = nextId;
      consecutiveUnansweredCinemaWakes = 0;
      lastCinemaProactiveWakeMs = 0;
      cinemaSilentDebounceUntilMs = 0;
      cinemaProactiveErrorBackoffUntilMs = 0;
      lastEvaluatedCinemaRelayWatermark = 0;
      lastCinemaBlockLogKey = "";
    }
  };

  /**
   * 观影伴看双层巡检：
   * - 第 1 层（静默防溢出接力）：探查 cowatch /health 队列水位，达阈值时静默拉取并暂存纯文字时间轴；
   * - 第 2 层（可选主动搭话）：开启 proactiveCommentEnabled 且满足冷却/门状态/勿扰/睡眠窗/未回上限时触发 wake 轮；
   *   若上次收拢因冷却或忙碌被拦下，在后续巡检中仍有未评估的积压前情（watermark > lastEvaluated）时会自动补评一次；
   *   仅在真正开口落盘后按水位线确认消费接力缓冲，若模型输出 [SILENT] 则记水位与完整冷却，若瞬时报错仅做 60s 短退避。
   */
  const tickCinemaRelay = async (): Promise<CinemaRelayTickResult> => {
    if (stopped || cinemaRelayInFlight || isMemoryMcpActive()) {
      return { relay: { action: "idle" }, proactiveWake: "none" };
    }
    cinemaRelayInFlight = true;
    try {
      const harvested = await cinema.harvestRelayIfNeeded();
      const relayStats = cinema.getRelayStats();
      const hasPendingUnseenBacklog =
        harvested.action === "below_threshold" &&
        !harvested.isPaused &&
        relayStats.segmentsCount > 0 &&
        relayStats.watermarkSeq > lastEvaluatedCinemaRelayWatermark;

      if (harvested.action !== "harvested" && !hasPendingUnseenBacklog) {
        return { relay: harvested, proactiveWake: "none" };
      }

      const cinemaCfg = mergeCinemaConfig(config.cinema);
      if (!cinemaCfg.proactiveCommentEnabled) {
        return { relay: harvested, proactiveWake: "disabled" };
      }

      if (harvested.isPaused) {
        return { relay: harvested, proactiveWake: "blocked", blockReason: "video_paused" };
      }

      const targetWatermarkSeq = harvested.watermarkSeq ?? relayStats.watermarkSeq;
      const nowMs = clock.now();
      const active = cinema.getActiveSession();
      if (isCinemaSoloSession(active)) {
        return { relay: harvested, proactiveWake: "blocked", blockReason: "solo_mode" };
      }
      const circadianCfg = mergeCircadianConfig(config.circadian);
      const sleepStatus = getSleepWindowStatus(nowMs, config.timezone, circadianCfg);
      const dndEval = evaluateDnd(scheduleStore.readRecord()?.schedule, nowMs, config.timezone);
      const lastUserMs = events.getLastUserMessageMs();
      const cooldownMs = cinemaCfg.proactiveCooldownMin * 60_000;

      let blockReason: string | null = null;
      if (cinemaWakeInFlight || heartbeatInFlight || perceptionWakeInFlight) {
        blockReason = "wake_in_flight";
      } else if (!active || active.status !== "active") {
        blockReason = "session_not_active";
      } else if (config.door.state !== "open") {
        blockReason = `door_${config.door.state}`;
      } else if (config.userStatus?.undisturbed) {
        blockReason = "user_undisturbed";
      } else if (sleepStatus.inSleepWindow) {
        blockReason = "in_sleep_window";
      } else if (dndEval.inDnd) {
        blockReason = "in_resident_dnd";
      } else if (consecutiveUnansweredCinemaWakes >= 1) {
        blockReason = "unanswered_cap";
      } else if (lastUserMs !== null && nowMs - lastUserMs < cooldownMs) {
        blockReason = "recent_user_message";
      } else if (cinemaProactiveErrorBackoffUntilMs > nowMs) {
        blockReason = "error_backoff";
      } else if (cinemaSilentDebounceUntilMs > nowMs) {
        blockReason = "silent_debounce";
      } else if (lastCinemaProactiveWakeMs > 0 && nowMs - lastCinemaProactiveWakeMs < cooldownMs) {
        blockReason = "cooldown";
      }

      if (blockReason) {
        const blockLogKey = `${active?.id ?? "-"}:${blockReason}:${targetWatermarkSeq}`;
        if (blockLogKey !== lastCinemaBlockLogKey) {
          lastCinemaBlockLogKey = blockLogKey;
          console.log(
            `[psyber] cinema proactive wake blocked: ${blockReason} (progress=${harvested.progress || "-"}, relaySegments=${relayStats.segmentsCount}, unanswered=${consecutiveUnansweredCinemaWakes})`,
          );
        }
        return { relay: harvested, proactiveWake: "blocked", blockReason };
      }
      lastCinemaBlockLogKey = "";

      cinemaWakeInFlight = true;
      try {
        const userMessageSeqBeforeWake = userMessageSeq;
        const sessionIdBeforeWake = active?.id ?? null;
        const title = harvested.title || active?.title || "一起看视频";
        const progPart = harvested.progress ? `（进度：${harvested.progress}）` : "";
        const wakeReason = `一起看《${title}》${progPart}，对方暂未发言，刚攒满一段新画面与台词`;
        const wakeOutcome = await executeWakeTurn(wakeReason, {
          countTowardsUnanswered: false,
        });
        const sameSession = lastCinemaSessionIdForWake === sessionIdBeforeWake;
        if (wakeOutcome.replied) {
          if (sameSession) {
            lastCinemaProactiveWakeMs = clock.now();
            cinemaSilentDebounceUntilMs = 0;
            cinemaProactiveErrorBackoffUntilMs = 0;
            lastEvaluatedCinemaRelayWatermark = Math.max(
              lastEvaluatedCinemaRelayWatermark,
              targetWatermarkSeq,
            );
            if (userMessageSeq === userMessageSeqBeforeWake) {
              consecutiveUnansweredCinemaWakes += 1;
            }
            if (targetWatermarkSeq > 0) {
              await cinema.acknowledgeRelayUpTo(targetWatermarkSeq);
            }
          }
          return { relay: harvested, proactiveWake: "replied" };
        }
        if (wakeOutcome.ok && wakeOutcome.silent) {
          if (sameSession) {
            // 主动选择沉默不打扰时，不吃满完整 proactiveCooldownMin，仅设 30s 极短防抖并等待下一批新节奏水位
            cinemaSilentDebounceUntilMs = clock.now() + Math.min(30_000, cooldownMs);
            cinemaProactiveErrorBackoffUntilMs = 0;
            lastEvaluatedCinemaRelayWatermark = Math.max(
              lastEvaluatedCinemaRelayWatermark,
              targetWatermarkSeq,
            );
          }
          return { relay: harvested, proactiveWake: "silent" };
        }
        // 瞬时模型/网络报错仅做 60s 短退避，不吃满完整 proactiveCooldownMin 且保留水位供退避后补评
        if (sameSession) {
          cinemaProactiveErrorBackoffUntilMs = clock.now() + Math.min(60_000, cooldownMs);
        }
        return { relay: harvested, proactiveWake: "error" };
      } finally {
        cinemaWakeInFlight = false;
      }
    } finally {
      cinemaRelayInFlight = false;
    }
  };

  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let alarmTimer: ReturnType<typeof setTimeout> | null = null;
  let cinemaRelayTimer: ReturnType<typeof setInterval> | null = null;

  const rescheduleCinemaRelayTimer = (): void => {
    if (cinemaRelayTimer !== null) {
      clearInterval(cinemaRelayTimer);
      cinemaRelayTimer = null;
    }
    if (stopped || opts.startHeartbeatTimer === false || isMemoryMcpActive()) return;
    const cinemaCfg = mergeCinemaConfig(config.cinema);
    if (!cinemaCfg.relayEnabled) return;
    const intervalMs = Math.max(5_000, cinemaCfg.relayPollIntervalSec * 1000);
    cinemaRelayTimer = setInterval(() => {
      if (!cinema.getActiveSession()) return;
      void tickCinemaRelay().catch((err) => {
        console.error("[psyber] Cinema relay tick error:", err);
      });
    }, intervalMs);
    cinemaRelayTimer.unref?.();
  };

  const rescheduleAlarmTimer = (): void => {
    if (alarmTimer !== null) {
      clearTimeout(alarmTimer);
      alarmTimer = null;
    }
    if (stopped || opts.startHeartbeatTimer === false || isMemoryMcpActive()) return;
    const nowMs = clock.now();
    const cCfg = mergeCircadianConfig(config.circadian);
    const sleepSt = getSleepWindowStatus(nowMs, config.timezone, cCfg);
    const sleepEndMs = sleepSt.inSleepWindow
      ? getSleepWindowEndMs(nowMs, config.timezone, cCfg)
      : null;
    const delayMs = computeNextScheduleDelayMs(
      scheduleStore.readRecord(),
      scheduleStore.readFiredKeys(nowMs),
      scheduleStore.readDndPending(),
      nowMs,
      config.timezone,
      {
        pendingTriggers: scheduleStore.readPendingTriggers(nowMs),
        pendingNotifications: scheduleStore.readPendingNotifications(nowMs),
        inSleepWindow: sleepSt.inSleepWindow,
        sleepEndsAtMs: sleepEndMs,
        userUndisturbed: Boolean(config.userStatus?.undisturbed),
        proactiveEnabled: cCfg.proactiveEnabled,
      },
    );
    if (delayMs === null) return;
    // 若当前正有唤醒或心跳在执行，兜底定时器放宽至 15s（完成后会由 finally 立即重排），杜绝 1s 空转轮询
    const minWaitMs = perceptionWakeInFlight || heartbeatInFlight ? 15_000 : 1_000;
    // 最长每小时重算一次，避开 setTimeout 溢出与夏令时偏移；+500ms 保证触发时已跨过目标时刻
    const waitMs = Math.min(Math.max(minWaitMs, alarmBackoffMinMs, delayMs + 500), 60 * 60_000);
    alarmTimer = setTimeout(() => {
      alarmTimer = null;
      void tickHeartbeat()
        .catch((err) => {
          console.error("[psyber] Schedule tick error:", err);
        })
        .finally(() => {
          rescheduleAlarmTimer();
        });
    }, waitMs);
  };
  onScheduleUpdatedHook = () => {
    emitResidentDndIfChanged();
    rescheduleAlarmTimer();
  };
  sse.setOnForegroundSubscribed(() => {
    if (scheduleStore.readPendingNotifications(clock.now()).length > 0) {
      scheduleStore.clearPendingNotifications();
      rescheduleAlarmTimer();
    }
  });
  onPerceptionTimezoneChangedHook = async (newTz: string): Promise<void> => {
    if (stopped || config.timezone === newTz) return;
    config.timezone = newTz;
    await saveConfig(dataDir, config);
    rescheduleAlarmTimer();
  };

  const rescheduleHeartbeatTimer = (): void => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (isDeparted()) {
      if (alarmTimer !== null) {
        clearTimeout(alarmTimer);
        alarmTimer = null;
      }
      if (cinemaRelayTimer !== null) {
        clearInterval(cinemaRelayTimer);
        cinemaRelayTimer = null;
      }
      perception.reconfigureTimers({ enableTimers: false });
      return;
    }
    rescheduleAlarmTimer();
    rescheduleCinemaRelayTimer();
    perception.reconfigureTimers({
      enableTimers: opts.startHeartbeatTimer !== false && !isMemoryMcpActive(),
    });
    if (stopped || opts.startHeartbeatTimer === false || isMemoryMcpActive()) return;
    const baseIntervalMin =
      config.circadian?.heartbeatIntervalMin ?? DEFAULT_CIRCADIAN_CONFIG.heartbeatIntervalMin;
    const pulseCfg = mergePulseConfig(config.pulse);
    const intervalMin =
      pulseCfg.mode !== "off" ? Math.min(baseIntervalMin, pulseCfg.intervalMin) : baseIntervalMin;
    const intervalMs = Math.max(60_000, intervalMin * 60_000);
    heartbeatTimer = setInterval(() => {
      void tickHeartbeat().catch((err) => {
        console.error("[psyber] Heartbeat tick error:", err);
      });
    }, intervalMs);
  };
  onDepartedHook = () => {
    scheduleStore.clearPendingNotifications();
    scheduleStore.prunePendingTriggers(clock.now(), () => false);
    if (reading.getActiveSession()) {
      reading.end();
    }
    if (cinema.getActiveSession()) {
      void cinema.stopManagedBridge({ shutdown: true }).catch(() => {});
    }
    rescheduleHeartbeatTimer();
  };
  await ensureCoolingOffFresh();
  rescheduleHeartbeatTimer();

  // 启动时若库里仍有未结束的活跃伴看会话，异步自动拉起/重连本地采集服务（不阻塞 HTTP 启动，出差模式与告别态跳过）
  if (!isMemoryMcpActive() && !isDeparted() && cinema.getActiveSession()) {
    void trackBackground(
      cinema.recoverOnBoot(shutdownAc.signal).catch((err) => {
        console.error("[psyber] Cinema boot recovery failed:", err);
      }),
    );
  }

  // 若此前因关机错过了睡眠窗 bedtime，白天开机时按真实未结算日期异步补跑（不阻塞前台第一轮对话，也不对空日子误跑；出差模式与告别态暂停）
  if (opts.catchUpMissedBedtime !== false && !isMemoryMcpActive() && !isDeparted()) {
    const sleepStatus = getSleepWindowStatus(clock.now(), config.timezone, config.circadian);
    if (!sleepStatus.inSleepWindow) {
      const logicalToday = sleepStatus.nightDate;
      const coverage = await resolveBedtimeCoverage(logicalToday);
      const missedNight = findUnsettledNightBefore(logicalToday, coverage);
      if (missedNight !== null) {
        void enqueueTidy("bedtime", missedNight);
      }
    }
  }

  const handleMemoryMcpTransition = async (prevEnabled: boolean, nextEnabled: boolean): Promise<void> => {
    if (stopped || prevEnabled === nextEnabled) return;
    if (!prevEnabled && nextEnabled) {
      rescheduleHeartbeatTimer();
      await waitForIdle(5_000);
      await engine.waitForTurnIdle();
      sse.emit("memory_mcp.updated", {
        enabled: true,
        accessMode: config.memoryMcp?.accessMode ?? "read_only",
      });
      return;
    }
    await memoryIndex.reindexAll();
    await engine.invalidateStaticPrefix();
    lastBedtimeNightDate = events.getBedtimeNightDate();
    if (mcp.getStatusList().length === 0 && (config.mcpServers?.length ?? 0) > 0) {
      mcp.connectAllAsync(config.mcpServers ?? []);
    }
    rescheduleHeartbeatTimer();
    if (cinema.getActiveSession()) {
      void trackBackground(
        cinema.recoverOnBoot(shutdownAc.signal).catch((err) => {
          console.error("[psyber] Cinema recovery after MCP exit failed:", err);
        }),
      );
    }
    sse.emit("memory_mcp.updated", {
      enabled: false,
      accessMode: config.memoryMcp?.accessMode ?? "read_only",
    });
  };

  const reloadMemoryMcpConfigFromDisk = async (): Promise<void> => {
    if (stopped) return;
    const prevEnabled = isMemoryMcpActive();
    const diskCfg = await loadOrCreateConfig(dataDir, clock.now());
    const nextMemoryMcp = mergeMemoryMcpConfig(
      diskCfg.memoryMcp,
      opts.mcpOnly ? { enabled: true } : undefined,
    );
    config.memoryMcp = nextMemoryMcp;
    const nextEnabled = isMemoryMcpActive();
    if (prevEnabled !== nextEnabled) {
      await handleMemoryMcpTransition(prevEnabled, nextEnabled);
    }
  };

  const app = createApp({
    version,
    shutdownSignal: shutdownAc.signal,
    clock,
    getConfig: () => config,
    events,
    getActiveSessionId: () => engine.getActiveSessionId(),
    dataDir,
    promptsDir,
    db,
    memoryIndex,
    memoryTools,
    decisionClient: bedtimeDecisionClient,
    embedding: embeddingClient,
    memoryGitMutex,
    sse,
    engine,
    pairing,
    media,
    mcp,
    cinema,
    reading,
    music,
    hub,
    space,
    perception,
    toolRegistry: registry,
    modelCatalog,
    probeCache,
    notifications,
    approvalTimeoutMs: opts.approvalTimeoutMs,
    askUserTimeoutMs: opts.askUserTimeoutMs,
    onUserMessagePersisted: () => {
      userMessageSeq += 1;
      consecutiveUnansweredWakes = 0;
      consecutiveUnansweredCinemaWakes = 0;
      lastProactiveUnanswered = false;
      const msgNow = clock.now();
      scheduleStore.clearPendingNotifications();
      scheduleStore.prunePendingTriggers(msgNow, (item) => item.signal.at > msgNow);
      void perception.notifyUserActive("chat").catch(() => {});
      rescheduleAlarmTimer();
    },
    onSettingsUpdated: () => {
      if (!mergePerceptionConfig(config.perception).housePresence.enabled) {
        housePresence.clear();
      }
      rescheduleHeartbeatTimer();
      if (cinema.getActiveSession()) {
        void cinema.syncBridgeAudioRewind(config.cinema?.audioRewindEnabled).catch(() => {});
      }
      if (hub.isEnabled()) {
        if (!registry.get("hub.list")) {
          registerHubTools(registry, hub);
          registry.setDisabledTools(config.disabledTools ?? []);
        }
      } else {
        reading.end();
        registry.unregisterByPrefix("hub.");
      }
    },
    onWebSearchUpdated: (creds) => {
      syncWebSearchToolRegistration(registry, config, creds, webSearchDeps);
    },
    worldWebcam: worldWebcamService,
    onWorldWebcamUpdated: (creds) => {
      worldWebcamService.clearCache();
      syncWorldWebcamToolRegistration(registry, creds, worldWebcamDeps);
      registry.setDisabledTools(config.disabledTools ?? []);
    },
    onUserStatusUpdated: () => {
      alarmBackoffMinMs = 0;
      rescheduleAlarmTimer();
    },
    getResidentScheduleView: () => {
      const c = mergeCircadianConfig(config.circadian);
      return scheduleStore.buildReadOnlyView({
        nowMs: clock.now(),
        timeZone: config.timezone,
        dailyWakeBudget: c.dailyWakeBudget ?? 5,
      });
    },
    checkResidentDnd: (o) =>
      evaluateDnd(scheduleStore.readRecord()?.schedule, clock.now(), config.timezone, o),
    ensureCoolingOffFresh: () => ensureCoolingOffFresh(),
    onDndMessageDeferred: (eventId) => {
      scheduleStore.recordDndDeferredMessage(eventId, clock.now());
      rescheduleAlarmTimer();
    },
    onMemoryMcpTransition: (prevEnabled, nextEnabled) =>
      handleMemoryMcpTransition(prevEnabled, nextEnabled),
    getClientIp: opts.getClientIp,
    getPairUrls: opts.getPairUrls,
    allowedOrigins: opts.allowedOrigins,
    fetchImpl: opts.fetchImpl,
    llmTestClientFactory: opts.llmTestClientFactory,
    getLastCloudBackupRun: () => lastCloudBackupRun,
    setLastCloudBackupRun: (run) => {
      lastCloudBackupRun = run;
    },
  });

  const waitForIdle = async (timeoutMs?: number): Promise<boolean> => {
    const drain = (async () => {
      while (pendingPromises.size > 0) {
        await Promise.allSettled(Array.from(pendingPromises));
      }
      await engine.waitForTurnIdle();
      await engine.waitForPendingDigests();
      return true;
    })();
    if (timeoutMs === undefined || timeoutMs <= 0) {
      return drain;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    });
    const finished = await Promise.race([drain, timedOut]);
    if (timer !== null) clearTimeout(timer);
    return finished;
  };

  const stop = async (stopOpts?: { waitTimeoutMs?: number }): Promise<void> => {
    stopped = true;
    shutdownAc.abort();
    hub.stop();
    perception.stop();
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (alarmTimer !== null) {
      clearTimeout(alarmTimer);
      alarmTimer = null;
    }
    if (cinemaRelayTimer !== null) {
      clearInterval(cinemaRelayTimer);
      cinemaRelayTimer = null;
    }
    sse.disconnectAll();
    if (opts.writeLocalPairFile) {
      await fs.rm(localPairPath, { force: true }).catch(() => {});
      if (activeLocalPairPath) {
        try {
          const raw = await fs.readFile(activeLocalPairPath, "utf-8");
          const parsed = JSON.parse(raw) as { pid?: unknown };
          if (parsed?.pid === process.pid) {
            await fs.rm(activeLocalPairPath, { force: true }).catch(() => {});
          }
        } catch {
          // 文件不存在或已由其他实例覆盖，静默忽略
        }
      }
    }
    await mcp.stop().catch(() => {});
    await cinema.stopManagedBridge({ shutdown: true }).catch(() => {});
    const idle = await waitForIdle(stopOpts?.waitTimeoutMs);
    if (!idle) {
      console.warn("[psyber] 后台整理任务收尾超时，已跳过等待并继续停机。");
    }
    try {
      db.close();
    } catch {
      // 避免停机阶段因数据库句柄状态异常阻断进程退出
    }
  };

  return {
    app,
    dataDir,
    config,
    clock,
    db,
    events,
    memoryIndex,
    media,
    mcp,
    cinema,
    reading,
    music,
    hub,
    space,
    registry,
    perception,
    pairing,
    sse,
    notifications,
    engine,
    tickHeartbeat,
    tickCinemaRelay,
    enqueueTidy,
    triggerReflect: (scope: ReflectScope, targetDay?: string) =>
      tidyMutex.runExclusive(() =>
        evaluateAndRunReflect(
          {
            db,
            dataDir,
            promptsDir,
            clock,
            memoryIndex,
            memoryTools,
            chatModel: tidyModel,
            decisionClient,
            embedding: embeddingClient,
            getConfig: () => config,
          },
          { scope, targetDay },
        ),
      ),
    triggerBackup,
    triggerMediaCleanup,
    waitForIdle,
    reloadMemoryMcpConfigFromDisk,
    stop,
  };
}

async function main(): Promise<void> {
  const mcpOnly =
    process.argv.includes("--mcp-only") || process.env.PSYBER_MEMORY_MCP === "1";
  const port = Number(process.env.PSYBER_PORT || 3721);
  // Spec 05 §5.3：默认监听 0.0.0.0 供局域网移动端扫码直连，仅本机使用可设 127.0.0.1
  const host = process.env.PSYBER_HOST || "0.0.0.0";
  const tlsCertPath = process.env.PSYBER_TLS_CERT?.trim();
  const tlsKeyPath = process.env.PSYBER_TLS_KEY?.trim();
  const protocol: "http" | "https" = tlsCertPath && tlsKeyPath ? "https" : "http";
  const allowedOrigins = (process.env.PSYBER_CORS_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const requestIps = new WeakMap<Request, string>();
  const resolvePairUrls = () => {
    const lan = getLanUrls(port, protocol);
    return lan.length > 0 ? lan : [`${protocol}://127.0.0.1:${port}`];
  };

  const runtime = await bootPsyberRuntime({
    httpPort: port,
    protocol,
    writeLocalPairFile: true,
    activeLocalPairPath: path.join(os.homedir(), ".psyber", "active_local_pair.json"),
    allowedOrigins,
    mcpOnly,
    getClientIp: (req) => requestIps.get(req) ?? "unknown",
    getPairUrls: resolvePairUrls,
  });

  const server = Bun.serve({
    hostname: host,
    port,
    // SSE 长连接心跳间隔 25s，必须禁用 Bun 默认 10s idleTimeout，避免流式生成中途被服务端强行断流
    idleTimeout: 0,
    ...(tlsCertPath && tlsKeyPath
      ? { tls: { cert: Bun.file(tlsCertPath), key: Bun.file(tlsKeyPath) } }
      : {}),
    fetch(req, srv) {
      const ip = srv.requestIP(req)?.address;
      if (ip) {
        requestIps.set(req, ip);
      }
      return runtime.app.fetch(req);
    },
  });

  console.log(`Psyber server listening on ${protocol}://${host}:${port} (dataDir=${runtime.dataDir})`);
  if (mcpOnly || runtime.config.memoryMcp?.enabled) {
    console.log(
      `[psyber] 记忆 MCP 出差模式已开启（mode=${runtime.config.memoryMcp?.accessMode ?? "read_only"}, endpoint=${protocol}://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}/mcp），内部对话与作息心跳已暂停以防记忆分叉。`,
    );
  }
  if (protocol === "http" && !isLoopbackIp(host)) {
    console.log(
      "[psyber] 安全提示：当前局域网以明文 HTTP 监听，请仅在可信 Wi-Fi 或 Tailscale 下配对；如需加密可配置 PSYBER_TLS_CERT 与 PSYBER_TLS_KEY。",
    );
  }

  let discovery: LanDiscoveryResponder | null = null;
  if (!isLoopbackIp(host) && process.env.PSYBER_DISCOVERY !== "0") {
    const discoveryPort = Number(process.env.PSYBER_DISCOVERY_PORT || DEFAULT_DISCOVERY_PORT);
    let cachedResidentName: string | null = null;
    void readIdentityProfile(runtime.dataDir, runtime.clock.now(), runtime.config.timezone)
      .then((id) => {
        cachedResidentName = id.residentName;
      })
      .catch(() => {});
    try {
      discovery = await startLanDiscoveryResponder({
        port: discoveryPort,
        httpPort: port,
        protocol,
        version: "0.1.0",
        getInstanceId: () => runtime.config.instanceId,
        getResidentName: () => cachedResidentName,
        getUrls: resolvePairUrls,
      });
      console.log(`[psyber] 局域网自动发现已启用（UDP ${discovery.port}，仅广播发现信息，不含配对码）`);
    } catch (err) {
      console.warn("[psyber] 局域网自动发现启动失败（不影响主服务）：", err);
    }
  }

  const printPairCodeWithQr = (prefix: string) => {
    const pair = runtime.pairing.issueCode();
    const urls = resolvePairUrls();
    const qrPayload = buildPairQrPayload(urls, pair.code);
    console.log(`${prefix}（5 分钟有效）：${pair.code}`);
    console.log(`[psyber] 候选连接地址：${urls.join(" , ")}`);
    try {
      console.log(renderTerminalQr(qrPayload));
    } catch {
      // 载荷过长或终端不支持时回退文本提示
    }
  };

  const forcePair =
    process.argv.includes("--pair") ||
    process.argv.includes("-p") ||
    process.env.PSYBER_PAIR === "1" ||
    process.env.PSYBER_ISSUE_PAIR === "1";

  // 首次无已配对设备，或启动时带 --pair 选项时，自动打印 8 位一次性配对码与终端二维码
  if (runtime.config.auth.devices.length === 0 || forcePair) {
    printPairCodeWithQr(
      runtime.config.auth.devices.length === 0
        ? "[psyber] 尚未配对任何客户端，一次性配对码"
        : "[psyber] 已手动请求签发新设备配对码",
    );
  } else {
    console.log(
      `[psyber] 当前已有 ${runtime.config.auth.devices.length} 台已配对设备。如需配对新客户端，可在本终端按 p 回车，或在桌面端设置「工具与设备」生成扫码二维码。`,
    );
  }

  // 交互式终端模式下，支持随时在控制台按 p / pair 回车签发新配对码
  let ttyListener: ((chunk: string) => void) | null = null;
  if (process.stdin.isTTY) {
    process.stdin.setEncoding("utf-8");
    ttyListener = (chunk: string) => {
      const text = chunk.trim().toLowerCase();
      if (text === "p" || text === "pair") {
        printPairCodeWithQr("[psyber] 控制台交互签发一次性配对码");
      }
    };
    process.stdin.on("data", ttyListener);
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      console.log(`[psyber] 再次收到 ${signal}，立即强制退出。`);
      process.exit(130);
      return;
    }
    shuttingDown = true;
    console.log(
      `[psyber] 收到 ${signal}，正在等待后台整理收尾并安全停机（再次按 Ctrl+C 可立即退出）...`,
    );
    if (ttyListener) {
      process.stdin.off("data", ttyListener);
      process.stdin.pause();
      (process.stdin as { unref?: () => void }).unref?.();
    }

    const hardExitTimer = setTimeout(() => {
      console.warn("[psyber] 停机收尾超过 5 秒，已自动退出。");
      process.exit(0);
    }, 5_000);
    hardExitTimer.unref?.();

    try {
      runtime.sse.disconnectAll();
      void server.stop(true);
      await discovery?.close();
      await runtime.stop({ waitTimeoutMs: 4_000 });
    } catch (err) {
      console.error("[psyber] 停机过程中出现异常：", err);
    } finally {
      clearTimeout(hardExitTimer);
      process.exit(0);
    }
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("SIGUSR2", () => {
    void runtime.reloadMemoryMcpConfigFromDisk().catch((err) => {
      console.error("[psyber] 重载 memoryMcp 配置失败：", err);
    });
  });
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("Failed to start Psyber server:", err);
    process.exit(1);
  });
}
