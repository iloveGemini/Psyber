import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Database } from "bun:sqlite";
import type { Hono } from "hono";
import { sanitizeSettings } from "./api/admin_routes.ts";
import { createApp, toTimelineItem, type AppDeps } from "./api/app.ts";
import { DiagnosticsService, EventLoopLagMonitor } from "./api/diagnostics_service.ts";
import { PairingManager } from "./api/pairing.ts";
import { applyPendingRestore } from "./core/backup.ts";
import { SystemClock, localDay, type Clock } from "./core/clock.ts";
import {
  initDataDir,
  loadOrCreateConfig,
  mergeCircadianConfig,
  mergeHubConfig,
  mergeMemoryMcpConfig,
  mergePerceptionConfig,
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
import {
  FileRuntimeLogger,
  noopLogger,
  type RuntimeLogger,
} from "./core/logger.ts";
import { MediaStore } from "./core/media.ts";
import type { MediaCleanupResult } from "./core/media_cleanup.ts";
import { AsyncMutex } from "./core/mutex.ts";
import { TelemetryStore } from "./core/telemetry.ts";
import { ulid } from "./core/ulid.ts";
import {
  generateCinemaRelayDigest,
  isCinemaDigestSlotConfigured,
  loadCinemaPriorContext,
  lookupSessionCastNames,
  maybeRefreshCinemaRunningSynopsis,
} from "./engine/digest.ts";
import { DirectEngine } from "./engine/direct.ts";
import type { DecisionClient, ReflectScope, ReflectTaskOutcome } from "./engine/reflect.ts";
import { SseHub } from "./engine/sse.ts";
import type { TidyTaskOutcome, TidyTaskType } from "./engine/tidy.ts";
import { syncStaticStickers } from "./expression/stickers.ts";
import { registerBashTool } from "./extensions/bash.ts";
import {
  CinemaActivityPlugin,
  type ActivitySessionView,
  type CinemaEndedSummary,
  type CinemaRelayDigester,
} from "./extensions/cinema.ts";
import type { InProcessCoWatchBridge } from "./extensions/cinema/cowatch/in_process_bridge.ts";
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
import {
  syncWorldWebcamToolRegistration,
  WorldWebcamService,
  type WorldWebcamDeps,
} from "./extensions/world_webcam.ts";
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
import { MemoryIndex } from "./memory/index.ts";
import { listMemorySubdirsSummary } from "./memory/radar.ts";
import { MemoryTools, isAllowedWritePath } from "./memory/tools.ts";
import { getSleepWindowStatus } from "./mood/circadian.ts";
import {
  ResidentScheduleStore,
  evaluateDnd,
  findPendingDue,
  renderDeliveredDueBlock,
  renderScheduleContextLine,
} from "./mood/schedule.ts";
import { NotificationHub, type NotificationPayload } from "./notifications/hub.ts";
import { HousePresenceTracker } from "./perception/house_presence.ts";
import { PerceptionHub } from "./perception/hub.ts";
import type { DeskSample, PerceptionSignalEvent } from "./perception/types.ts";
import {
  createRuntimeSchedulers,
  type CinemaRelayTickResult,
  type HeartbeatTickResult,
} from "./schedulers.ts";
import { EventStore } from "./store/events.ts";
import { ToolRegistry, registerCoreTier1Tools } from "./tools/registry.ts";

export type { CinemaRelayTickResult } from "./schedulers.ts";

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
  /** 可选注入进程内伴看引擎（供离线测试模拟），以及是否允许自动拉起真实 macOS 进程内采集引擎（注入 mock fetch 时默认关闭防误拉） */
  cinemaInProcessBridge?: InProcessCoWatchBridge;
  cinemaAllowAutoSpawn?: boolean;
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
  /** 可注入结构化运行日志器（测试环境传 MemoryLogger 避免落盘；缺省在配置加载完成后创建 FileRuntimeLogger） */
  logger?: RuntimeLogger;
  /** 可注入派生统计存储（缺省在数据库迁移后创建 TelemetryStore） */
  telemetry?: TelemetryStore;
  /** 日志器就绪回调（供 index.ts 将 Stage 1a 崩溃上报器无缝升级至 Stage 1b） */
  onLoggerCreated?: (logger: RuntimeLogger) => void;
  /** 进程级崩溃计数器只读钩子（供诊断总览汇总） */
  crashCounts?: () => { uncaughtExceptions: number; unhandledRejections: number };
}

export interface PsyberRuntime {
  app: Hono;
  dataDir: string;
  config: PsyberConfig;
  clock: Clock;
  logger: RuntimeLogger;
  telemetry: TelemetryStore;
  diagnostics: DiagnosticsService;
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
  tickHeartbeat: () => Promise<HeartbeatTickResult>;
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
  // Stage 1a: config 加载前若需应用待生效恢复，使用非轮转临时日志器确保 asset backfill 失败留痕
  const restoreLogger =
    opts.logger ??
    new FileRuntimeLogger({
      dataDir,
      clock: bootClock,
      config: { enabled: true, fileLevel: "warn", consoleLevel: "warn" },
      rotateEnabled: false,
    });
  const appliedRestore = await applyPendingRestore(dataDir, bootClock.now(), restoreLogger);
  if (!opts.logger) {
    restoreLogger.close();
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

  // Stage 1b: config 加载完毕后创建单一主写者 FileRuntimeLogger（rotateEnabled: true），测试可注入 MemoryLogger
  const ownsLogger = !opts.logger;
  const logger: RuntimeLogger =
    opts.logger ??
    new FileRuntimeLogger({
      dataDir,
      clock,
      config: config.diagnostics,
      rotateEnabled: true,
    });
  opts.onLoggerCreated?.(logger);
  if (appliedRestore) {
    logger.info("boot", "boot.pending_restore_applied", "启动阶段已应用待生效备份恢复", {
      meta: {
        localDay: appliedRestore.manifest.localDay,
        restoredItems: appliedRestore.restoredItems,
      },
    });
  }

  const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
  runMigrations(db, clock.now());
  const telemetry =
    opts.telemetry ??
    new TelemetryStore({
      db,
      clock,
      logger,
      dataDir,
      isEnabled: () => config.diagnostics?.enabled !== false,
      getRetentionDays: () => config.diagnostics?.retentionDays ?? 30,
    });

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
    onUserDeskActivity: (info) => housePresence.recordDeskActivity(info),
  });
  await space.ensureDirs();

  const memoryTools = new MemoryTools(dataDir, memoryIndex, clock);
  let onDepartedHook: (() => void) | null = null;
  const isDeparted = (): boolean => config.door.state === "departed";
  const registry = new ToolRegistry({ telemetry, clock });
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
      telemetry,
      clock,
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
    logger,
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
    allowAutoSpawn: opts.cinemaAllowAutoSpawn ?? (opts.cinemaInProcessBridge ? true : !opts.fetchImpl),
    inProcessBridge: opts.cinemaInProcessBridge,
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
    logger,
    telemetry,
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
    logger,
    telemetry,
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
    logger,
    telemetry,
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
    logger,
    telemetry,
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
    logger,
    telemetry,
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
      logger,
      telemetry,
      clock,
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
      logger,
      telemetry,
      clock,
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
          logger,
          telemetry,
          clock,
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
          logger,
          telemetry,
          clock,
        }));
  const mediaDigestClient: MediaDigestClient | undefined =
    opts.audioDigestClient || opts.chatModel
      ? undefined
      : new DynamicMediaDigestClient({
          dataDir,
          getConfig: () => config,
          catalog: modelCatalog,
          probeCache,
          logger,
          telemetry,
          clock,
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
    getMaxInlineVideoDurationSec: () => config.llm?.maxInlineVideoDurationSec,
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
    logger,
    telemetry,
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
    logger,
    telemetry,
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
          logger,
          telemetry,
          clock,
        }));

  const embeddingClient: EmbeddingClient | undefined =
    opts.embeddingClient ??
    (opts.chatModel
      ? undefined
      : new DynamicEmbeddingClient({
          dataDir,
          getConfig: () => config,
          fetchImpl: opts.fetchImpl,
          telemetry,
          clock,
          catalog: modelCatalog,
        }));



  let stopped = false;
  const shutdownAc = new AbortController();
  const memoryGitMutex = new AsyncMutex({
    now: () => clock.now(),
    getSlowWaitMs: () => config.diagnostics?.slowLockMs ?? 2_000,
    onSlowWait: (waitMs) => {
      logger.warn("memory", "lock.slow_wait", "记忆 Git 互斥锁等待时间过长", {
        durationMs: waitMs,
        code: "SLOW_LOCK_WAIT",
        meta: { lock: "memoryGitMutex" },
      });
    },
  });
  let engineRef: DirectEngine | null = null;

  const tidyRetryDelaysMs = opts.tidyRetryDelaysMs ?? (opts.chatModel ? [] : undefined);
  // 仅在生产环境或测试显式注入 decisionClient 时在 bedtime 中合并日反思门控，避免离线测试共用 MockChatModel 抢占队列
  const bedtimeDecisionClient = opts.decisionClient ?? (opts.chatModel ? undefined : decisionClient);
  // C2.7 写后独立复核模型：生产默认复用 memory_task（tidyModel）；离线单测注入 chatModel 时除非显式注入 reviewModel，避免抢占单一 Mock 队列
  const reviewModel = opts.reviewModel ?? (opts.chatModel ? undefined : tidyModel);

  const schedulers = createRuntimeSchedulers({
    dataDir,
    promptsDir,
    config,
    clock,
    db,
    events,
    memoryIndex,
    memoryTools,
    sse,
    cinema,
    reading,
    hub,
    space,
    perception,
    housePresence,
    notifications,
    scheduleStore,
    tidyModel,
    digestModel,
    reviewModel,
    decisionClient,
    bedtimeDecisionClient,
    embeddingClient,
    hasInjectedChatModel: Boolean(opts.chatModel),
    hasInjectedDecisionClient: Boolean(opts.decisionClient),
    hasInjectedDigestModel: Boolean(opts.digestModel),
    tidyRetryDelaysMs,
    startHeartbeatTimer: opts.startHeartbeatTimer,
    catchUpMissedBedtime: opts.catchUpMissedBedtime,
    isMemoryMcpActive,
    isDeparted,
    isStopped: () => stopped,
    shutdownSignal: shutdownAc.signal,
    getEngine: () => engineRef,
    logger,
    telemetry,
  });

  onDepartedHook = () => schedulers.onDeparted();
  onScheduleUpdatedHook = () => schedulers.onScheduleUpdated();
  onCinemaSessionChangedHook = (session) => schedulers.onCinemaSessionChanged(session);
  onPerceptionSignalsHook = (signals) => schedulers.onPerceptionSignals(signals);
  onPerceptionTimezoneChangedHook = (newTz) => schedulers.onPerceptionTimezoneChanged(newTz);
  sse.setOnForegroundSubscribed(() => schedulers.onForegroundSubscribed());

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
    onBeforeRollover: (ctx) => schedulers.runSyncDailyWrapup(ctx),
    onRolloverStatus: (ev) => {
      sse.emit("turn.rollover", { ...ev });
    },
    logger,
    telemetry,
  });
  engineRef = engine;


  await schedulers.startBootTasks();

  const handleMemoryMcpTransition = async (prevEnabled: boolean, nextEnabled: boolean): Promise<void> => {
    if (stopped || prevEnabled === nextEnabled) return;
    if (!prevEnabled && nextEnabled) {
      schedulers.rescheduleHeartbeatTimer();
      await schedulers.waitForIdle(5_000);
      await engine.waitForTurnIdle();
      sse.emit("memory_mcp.updated", {
        enabled: true,
        accessMode: config.memoryMcp?.accessMode ?? "read_only",
      });
      return;
    }
    await memoryIndex.reindexAll();
    await engine.invalidateStaticPrefix("mcp_return");
    schedulers.syncBedtimeNightDate();
    if (mcp.getStatusList().length === 0 && (config.mcpServers?.length ?? 0) > 0) {
      mcp.connectAllAsync(config.mcpServers ?? []);
    }
    schedulers.rescheduleHeartbeatTimer();
    schedulers.recoverCinemaAfterMcpExit();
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

  const eventLoopMonitor = new EventLoopLagMonitor();
  let appDepsRef: AppDeps | null = null;
  const diagnostics = new DiagnosticsService({
    dataDir,
    db,
    clock,
    logger,
    telemetry,
    version,
    getConfig: () => config,
    getSanitizedSettings: async () => {
      const creds = await loadCredentials(dataDir);
      if (appDepsRef) {
        return sanitizeSettings(config, creds, appDepsRef) as Record<string, unknown>;
      }
      return sanitizeSettings(config, creds, {
        version,
        clock,
        getConfig: () => config,
        events,
        getActiveSessionId: () => engine.getActiveSessionId(),
        dataDir,
        mcp,
        modelCatalog,
        toolRegistry: registry,
        logger,
      }) as Record<string, unknown>;
    },
    getConnectionsSnapshot: () => ({
      sseOnlineTotal: sse.subscriberCount,
      sseForeground: sse.foregroundSubscriberCount,
      sseBackground: Math.max(0, sse.subscriberCount - sse.foregroundSubscriberCount),
      syncResetCount: sse.syncResetCount,
    }),
    getBackupSnapshot: () => ({
      lastCloudBackupRun: schedulers.getLastCloudBackupRun(),
    }),
    getCowatchSnapshot: () => {
      const snap = cinema.getDiagnosticsSnapshot();
      return { active: snap.active, recoveryCount: snap.recoveryCount };
    },
    getMcpSnapshot: () => mcp.getDiagnosticsSnapshot(),
    eventLoopMonitor,
    getCrashCounts: opts.crashCounts,
  });

  const appDeps: AppDeps = {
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
    onUserMessagePersisted: () => schedulers.onUserMessagePersisted(),
    onSettingsUpdated: () => {
      if (!mergePerceptionConfig(config.perception).housePresence.enabled) {
        housePresence.clear();
      }
      schedulers.rescheduleHeartbeatTimer();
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
    onUserStatusUpdated: () => schedulers.onUserStatusUpdated(),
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
    ensureCoolingOffFresh: () => schedulers.ensureCoolingOffFresh(),
    onDndMessageDeferred: (eventId) => schedulers.onDndMessageDeferred(eventId),
    onMemoryMcpTransition: (prevEnabled, nextEnabled) =>
      handleMemoryMcpTransition(prevEnabled, nextEnabled),
    getClientIp: opts.getClientIp,
    getPairUrls: opts.getPairUrls,
    allowedOrigins: opts.allowedOrigins,
    fetchImpl: opts.fetchImpl,
    llmTestClientFactory: opts.llmTestClientFactory,
    getLastCloudBackupRun: () => schedulers.getLastCloudBackupRun(),
    setLastCloudBackupRun: (run) => schedulers.setLastCloudBackupRun(run),
    logger,
    telemetry,
    diagnostics,
    crashCounts: opts.crashCounts,
  };
  appDepsRef = appDeps;
  const app = createApp(appDeps);

  const stop = async (stopOpts?: { waitTimeoutMs?: number }): Promise<void> => {
    stopped = true;
    shutdownAc.abort();
    eventLoopMonitor.dispose();
    hub.stop();
    perception.stop();
    schedulers.stopTimers();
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
    const idle = await schedulers.waitForIdle(stopOpts?.waitTimeoutMs);
    if (!idle) {
      logger.warn("boot", "boot.shutdown_idle_timeout", "后台整理任务收尾超时，已跳过等待并继续停机", {
        code: "SHUTDOWN_IDLE_TIMEOUT",
      });
    }
    try {
      db.close();
    } catch {
      // 避免停机阶段因数据库句柄状态异常阻断进程退出
    }
    if (ownsLogger) {
      logger.close();
    } else {
      logger.flushSync();
    }
  };

  return {
    app,
    dataDir,
    config,
    clock,
    logger,
    telemetry,
    diagnostics,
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
    tickHeartbeat: schedulers.tickHeartbeat,
    tickCinemaRelay: schedulers.tickCinemaRelay,
    enqueueTidy: schedulers.enqueueTidy,
    triggerReflect: schedulers.triggerReflect,
    triggerBackup: schedulers.triggerBackup,
    triggerMediaCleanup: schedulers.triggerMediaCleanup,
    waitForIdle: schedulers.waitForIdle,
    reloadMemoryMcpConfigFromDisk,
    stop,
  };
}
