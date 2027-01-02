import crypto from "node:crypto";
import path from "node:path";
import type { Database } from "bun:sqlite";
import { Hono, type Context } from "hono";
import type { Clock } from "../core/clock.ts";
import { saveConfig, type PsyberConfig } from "../core/config.ts";
import type { StoredCredentials } from "../core/credentials.ts";
import type { EmbeddingClient } from "../core/embedding.ts";
import { noopLogger, sanitizeLogError, type RuntimeLogger } from "../core/logger.ts";
import type { MediaStore } from "../core/media.ts";
import { AsyncMutex } from "../core/mutex.ts";
import type { TelemetryStore } from "../core/telemetry.ts";
import { ulid } from "../core/ulid.ts";
import { shouldDigestCinemaSnapshot, type CinemaDigestSnapshotInput } from "../engine/digest.ts";
import {
  formatCoarseWakePhrase,
  formatToolActionLabel,
  type DirectEngine,
  type TurnCheckpoint,
} from "../engine/direct.ts";
import { McpReplayRunner } from "../engine/replay_runner.ts";
import { formatSseFrame, type SseHub } from "../engine/sse.ts";
import { parseMessageBlocks } from "../expression/express.ts";
import type { CinemaActivityPlugin } from "../extensions/cinema.ts";
import type { HubService } from "../extensions/hub/service.ts";
import type { ReadingActivityPlugin } from "../extensions/hub/reading.ts";
import { HubError } from "../extensions/hub/types.ts";
import type { McpManager } from "../extensions/mcp.ts";
import type { MusicService } from "../extensions/music/service.ts";
import type { WorldWebcamService } from "../extensions/world_webcam.ts";
import type { SpaceService } from "../extensions/space/service.ts";
import type { DrawerAccessRequestRecord, UserSharePayload } from "../extensions/space/types.ts";
import type { ModelProbeCacheStore } from "../llm/capabilities.ts";
import type { ModelCatalogService } from "../llm/catalog.ts";
import type { ChatModelClient } from "../llm/client.ts";
import type { OAuthAuthResolver, OAuthSessionManager } from "../llm/oauth.ts";
import type { ResolvedByokSlot } from "../llm/router.ts";
import { readIdentityProfile } from "../memory/genesis.ts";
import type { MemoryIndex } from "../memory/index.ts";
import {
  getTurnRecallLog,
  getTurnRecallTraces,
  listRecallMistakes,
  saveRecallFeedback,
} from "../memory/recall.ts";
import type { MemoryTools } from "../memory/tools.ts";
import type { ResidentScheduleView } from "../mood/schedule.ts";
import type { NotificationHub } from "../notifications/hub.ts";
import type { PerceptionHub } from "../perception/hub.ts";
import type { EventStore, StoredEvent } from "../store/events.ts";
import type { AskUserResult, ToolRegistry } from "../tools/registry.ts";
import { registerAdminRoutes, sanitizeSettings } from "./admin_routes.ts";
import { registerDiagnosticsRoutes } from "./diagnostics_routes.ts";
import { DiagnosticsService } from "./diagnostics_service.ts";
import { registerCinemaRoutes } from "./cinema_routes.ts";
import { registerHubRoutes } from "./hub_routes.ts";
import { registerMemoryMcpRoutes } from "./memory_mcp.ts";
import { registerMusicRoutes } from "./music_routes.ts";
import { registerSpaceRoutes } from "./space_routes.ts";
import { hashBearerToken, type PairingManager } from "./pairing.ts";

const VALID_ULID_OR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface VoiceClipMeta {
  mediaHash: string;
  durationSec: number;
  mimeType?: string;
  source?: "mic" | "system_audio";
}

function parseVoiceClip(raw: unknown): VoiceClipMeta | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const vc = raw as {
    mediaHash?: unknown;
    durationSec?: unknown;
    mimeType?: unknown;
    source?: unknown;
  };
  if (
    typeof vc.mediaHash !== "string" ||
    !vc.mediaHash.trim() ||
    typeof vc.durationSec !== "number" ||
    !Number.isFinite(vc.durationSec) ||
    vc.durationSec < 0
  ) {
    return undefined;
  }
  const mimeType =
    typeof vc.mimeType === "string" && vc.mimeType.trim() ? vc.mimeType.trim() : undefined;
  const source =
    vc.source === "system_audio" ? "system_audio" : vc.source === "mic" ? "mic" : undefined;
  return {
    mediaHash: vc.mediaHash.trim(),
    durationSec: vc.durationSec,
    ...(mimeType ? { mimeType } : {}),
    ...(source ? { source } : {}),
  };
}

export interface VideoClipMeta {
  durationSec: number;
  frameHashes: string[];
  mediaHash?: string;
  mimeType?: string;
}

function parseVideoClip(raw: unknown): VideoClipMeta | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const vc = raw as {
    durationSec?: unknown;
    frameHashes?: unknown;
    mediaHash?: unknown;
    mimeType?: unknown;
  };
  if (typeof vc.durationSec !== "number" || !Number.isFinite(vc.durationSec) || vc.durationSec < 0) {
    return undefined;
  }
  const rawMediaHash =
    typeof vc.mediaHash === "string" && /^[a-f0-9]{64}$/i.test(vc.mediaHash.trim())
      ? vc.mediaHash.trim().toLowerCase()
      : undefined;
  const rawFrameHashes = Array.isArray(vc.frameHashes)
    ? vc.frameHashes
        .filter((h): h is string => typeof h === "string" && h.trim().length > 0)
        .map((h) => h.trim())
    : [];
  if (rawFrameHashes.length === 0 && rawMediaHash === undefined) {
    return undefined;
  }
  const mimeType =
    typeof vc.mimeType === "string" && vc.mimeType.trim() ? vc.mimeType.trim() : undefined;
  return {
    durationSec: vc.durationSec,
    frameHashes: rawFrameHashes,
    ...(rawMediaHash ? { mediaHash: rawMediaHash } : {}),
    ...(mimeType ? { mimeType } : {}),
  };
}

export { hashBearerToken };

export interface ToTimelineItemOptions {
  space?: SpaceService;
  drawerRequestMap?: ReadonlyMap<string, DrawerAccessRequestRecord>;
}

export function toTimelineItem(
  ev: StoredEvent,
  events: EventStore,
  opts?: ToTimelineItemOptions,
) {
  const meta = ev.metadata ?? {};
  if (ev.status === "retracted") {
    const retractedBy =
      meta.retractedBy === "user" || meta.retractedBy === "resident"
        ? meta.retractedBy
        : ev.role === "user"
          ? "user"
          : "resident";
    return {
      ...ev,
      content: "",
      thinking: null,
      metadata: { retractedBy, retractedAt: meta.retractedAt ?? ev.createdAt },
      versionCount: 1,
      retracted: true,
      retractedBy,
    };
  }

  let stickerId = typeof meta.stickerId === "string" ? meta.stickerId : null;
  let exprSticker: { id: string; label: string; url: string } | null = null;
  if (!stickerId && Array.isArray(meta.expressions)) {
    for (let i = meta.expressions.length - 1; i >= 0; i--) {
      const expr = meta.expressions[i];
      if (!expr || typeof expr !== "object") continue;
      const rec = expr as Record<string, unknown>;
      if (typeof rec.stickerId === "string" && rec.stickerId.trim()) {
        stickerId = rec.stickerId.trim();
      }
      if (rec.sticker && typeof rec.sticker === "object") {
        const st = rec.sticker as Record<string, unknown>;
        if (
          typeof st.id === "string" &&
          typeof st.label === "string" &&
          typeof st.url === "string"
        ) {
          exprSticker = { id: st.id, label: st.label, url: st.url };
        }
      }
      if (stickerId || exprSticker) break;
    }
  }
  const stickerRec = stickerId ? events.getSticker(stickerId) : null;
  const resolvedSticker = stickerRec
    ? {
        id: stickerRec.id,
        label: stickerRec.label,
        url: `/api/v1/media/${stickerRec.mediaHash}`,
      }
    : exprSticker;
  const recallCount = typeof meta.recallCount === "number" ? meta.recallCount : undefined;
  const toolMode: "chat" | "wake" = ev.kind === "wake" ? "wake" : "chat";
  const normalizeToolEntry = (entry: unknown): unknown => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const obj = entry as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    const label = typeof obj.label === "string" ? obj.label.trim() : "";
    if (name && (!label || label === name)) {
      const translated = formatToolActionLabel(name, toolMode);
      if (translated && translated !== name) {
        return { ...obj, label: translated };
      }
    }
    return entry;
  };
  const toolSummary = Array.isArray(meta.toolSummary)
    ? meta.toolSummary.map(normalizeToolEntry)
    : undefined;
  const journalSteps = Array.isArray(meta.journalSteps)
    ? meta.journalSteps.map((step) => {
        if (!step || typeof step !== "object" || Array.isArray(step)) return step;
        const sObj = step as Record<string, unknown>;
        if (!Array.isArray(sObj.tools)) return step;
        return { ...sObj, tools: sObj.tools.map(normalizeToolEntry) };
      })
    : undefined;
  const model = typeof meta.model === "string" ? meta.model : undefined;
  const usage = meta.usage && typeof meta.usage === "object" ? meta.usage : undefined;
  const videoClip = parseVideoClip(meta.videoClip);
  const voiceClip = parseVoiceClip(meta.voiceClip);
  const attachmentDigest =
    typeof meta.attachmentDigest === "string" && meta.attachmentDigest.trim().length > 0
      ? meta.attachmentDigest.trim()
      : undefined;
  const rawDigestStatus = meta.attachmentDigestStatus;
  const attachmentDigestStatus =
    rawDigestStatus === "pending" || rawDigestStatus === "done" || rawDigestStatus === "failed"
      ? rawDigestStatus
      : attachmentDigest
        ? "done"
        : undefined;
  const cinemaSnapshot =
    meta.cinemaSnapshot && typeof meta.cinemaSnapshot === "object" && !Array.isArray(meta.cinemaSnapshot)
      ? meta.cinemaSnapshot
      : undefined;
  const cinemaDigest =
    typeof meta.cinemaDigest === "string" && meta.cinemaDigest.trim().length > 0
      ? meta.cinemaDigest.trim()
      : undefined;
  const rawCinemaDigestStatus = meta.cinemaDigestStatus;
  const cinemaDigestStatus =
    rawCinemaDigestStatus === "pending" ||
    rawCinemaDigestStatus === "done" ||
    rawCinemaDigestStatus === "failed"
      ? rawCinemaDigestStatus
      : cinemaDigest
        ? "done"
        : undefined;
  const urgent = meta.urgent === true ? true : undefined;
  const shares = Array.isArray(meta.shares) ? meta.shares : undefined;
  const deskCards = Array.isArray(meta.deskCards) ? meta.deskCards : undefined;
  const musicHandovers = Array.isArray(meta.musicHandovers) ? meta.musicHandovers : undefined;
  const rawDrawerRequests = Array.isArray(meta.drawerRequests) ? meta.drawerRequests : undefined;
  let drawerRequests = rawDrawerRequests;
  if (rawDrawerRequests && rawDrawerRequests.length > 0 && (opts?.drawerRequestMap || opts?.space)) {
    const liveMap =
      opts.drawerRequestMap ??
      new Map(
        opts.space!
          .listRequestsByIds(
            rawDrawerRequests
              .map((item) =>
                item && typeof item === "object" && !Array.isArray(item)
                  ? String((item as Record<string, unknown>).id ?? "").trim()
                  : "",
              )
              .filter(Boolean),
          )
          .map((r) => [r.id, r]),
      );
    drawerRequests = rawDrawerRequests.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      const live = id ? liveMap.get(id) : undefined;
      if (!live) return item;
      return {
        ...rec,
        status: live.status,
        replyNote: live.replyNote,
        decidedAt: live.decidedAt ?? null,
        deskPath: live.deskPath ?? null,
      };
    });
  }
  const scheduleCards = Array.isArray(meta.scheduleCards) ? meta.scheduleCards : undefined;
  const cinemaProposals = Array.isArray(meta.cinemaProposals) ? meta.cinemaProposals : undefined;
  const watchInvites = Array.isArray(meta.watchInvites) ? meta.watchInvites : undefined;
  const userShare =
    meta.userShare && typeof meta.userShare === "object" && !Array.isArray(meta.userShare)
      ? meta.userShare
      : undefined;
  const blocks = parseMessageBlocks(meta.blocks);
  const openedAt = typeof meta.openedAt === "number" ? meta.openedAt : undefined;
  let readByResident: boolean | undefined;
  if (ev.role === "user" && ev.kind === "door_note") {
    const cursor = events.getCursor("door_notes_read");
    readByResident = Boolean(cursor && ev.id <= cursor);
  }

  const wakePhrase =
    ev.kind === "wake_trigger"
      ? typeof meta.wakePhrase === "string" &&
        meta.wakePhrase.trim() &&
        meta.wakePhrase.trim() !== "感知到动静醒的"
        ? meta.wakePhrase.trim()
        : formatCoarseWakePhrase(ev.content)
      : undefined;
  const silent = ev.kind === "wake" && meta.silent === true ? true : undefined;
  const ownTime = ev.kind === "wake" || ev.kind === "wake_trigger" ? true : undefined;
  const wakeCategories = Array.isArray(meta.wakeCategories)
    ? meta.wakeCategories.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : undefined;

  const versionCount = ev.role === "assistant" && ev.groupId ? events.countGroupVersions(ev.groupId) : 1;
  let publicMetadata: Record<string, unknown> | null = null;
  if (ev.metadata && typeof ev.metadata === "object") {
    const { toolCalls: _omitToolCalls, aside: _omitAside, ...restMeta } = ev.metadata;
    publicMetadata = Object.keys(restMeta).length > 0 ? restMeta : null;
  }

  return {
    ...ev,
    metadata: publicMetadata,
    versionCount,
    ...(recallCount !== undefined ? { recallCount } : {}),
    ...(toolSummary !== undefined ? { toolSummary } : {}),
    ...(journalSteps !== undefined ? { journalSteps } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(videoClip !== undefined ? { videoClip } : {}),
    ...(voiceClip !== undefined ? { voiceClip } : {}),
    ...(attachmentDigest !== undefined ? { attachmentDigest } : {}),
    ...(attachmentDigestStatus !== undefined ? { attachmentDigestStatus } : {}),
    ...(cinemaSnapshot !== undefined ? { cinemaSnapshot } : {}),
    ...(cinemaDigest !== undefined ? { cinemaDigest } : {}),
    ...(cinemaDigestStatus !== undefined ? { cinemaDigestStatus } : {}),
    ...(urgent ? { urgent: true } : {}),
    ...(shares !== undefined ? { shares } : {}),
    ...(deskCards !== undefined ? { deskCards } : {}),
    ...(musicHandovers !== undefined ? { musicHandovers } : {}),
    ...(drawerRequests !== undefined ? { drawerRequests } : {}),
    ...(scheduleCards !== undefined ? { scheduleCards } : {}),
    ...(cinemaProposals !== undefined ? { cinemaProposals } : {}),
    ...(watchInvites !== undefined ? { watchInvites } : {}),
    ...(userShare !== undefined ? { userShare } : {}),
    ...(blocks !== undefined ? { blocks } : {}),
    ...(openedAt !== undefined ? { openedAt } : {}),
    ...(readByResident !== undefined ? { readByResident } : {}),
    ...(resolvedSticker ? { sticker: resolvedSticker } : {}),
    ...(wakePhrase !== undefined ? { wakePhrase } : {}),
    ...(silent ? { silent: true } : {}),
    ...(ownTime ? { ownTime: true } : {}),
    ...(wakeCategories && wakeCategories.length > 0 ? { wakeCategories } : {}),
  };
}

export interface AppDeps {
  version: string;
  clock: Clock;
  getConfig: () => PsyberConfig;
  events: EventStore;
  getActiveSessionId: () => string;
  dataDir?: string;
  promptsDir?: string;
  db?: Database;
  memoryIndex?: MemoryIndex;
  memoryTools?: MemoryTools;
  decisionClient?: import("../engine/reflect.ts").DecisionClient;
  embedding?: EmbeddingClient;
  memoryGitMutex?: AsyncMutex;
  sse?: SseHub;
  engine?: DirectEngine;
  pairing?: PairingManager;
  media?: MediaStore;
  mcp?: McpManager;
  cinema?: CinemaActivityPlugin;
  reading?: ReadingActivityPlugin;
  music?: MusicService;
  hub?: HubService;
  space?: SpaceService;
  worldWebcam?: WorldWebcamService;
  perception?: PerceptionHub;
  toolRegistry?: ToolRegistry;
  modelCatalog?: ModelCatalogService;
  probeCache?: ModelProbeCacheStore;
  notifications?: NotificationHub;
  telemetry?: TelemetryStore;
  /** 记忆 MCP 开关切换回调（用于出差互斥交接：停/启心跳与刷新索引） */
  onMemoryMcpTransition?: (prevEnabled: boolean, nextEnabled: boolean) => Promise<void> | void;
  /** 同步高风险工具审批超时（毫秒，默认 120_000） */
  approvalTimeoutMs?: number;
  /** ask_user 互动卡片等待超时（毫秒，默认 300_000） */
  askUserTimeoutMs?: number;
  /** 用户新消息（chat / door_note）落盘时回调，用于立即重置 consecutiveUnansweredWakes = 0 */
  onUserMessagePersisted?: () => void;
  /** 设置变更（PATCH /api/v1/settings）后回调，用于热更新作息心跳定时器 */
  onSettingsUpdated?: () => void;
  /** 内置联网搜索配置或密钥变更后回调，同步热更新 ToolRegistry 中的 web_search 注册状态 */
  onWebSearchUpdated?: (creds: StoredCredentials) => void;
  /** 内置看风景（Windy Webcams）密钥变更后回调，同步热更新 ToolRegistry 中的 world_webcam 注册状态 */
  onWorldWebcamUpdated?: (creds: StoredCredentials) => void;
  /** 用户双人状态签（勿扰开关）变更后回调，用于及时重排闹钟调度 */
  onUserStatusUpdated?: () => void;
  /** 读取 Psyber 自主作息只读视图（供 GET /api/v1/settings 展示） */
  getResidentScheduleView?: () => ResidentScheduleView;
  /** 检查 Psyber 自设勿扰（dnd）是否暂缓本次用户消息唤醒 */
  checkResidentDnd?: (opts: { urgent?: boolean }) => {
    inDnd: boolean;
    blocked: boolean;
    endsAtMs: number | null;
  };
  /** 检查冷静期是否已满 72 小时并即时回落为 closed */
  ensureCoolingOffFresh?: () => Promise<boolean>;
  /** 用户消息被 Psyber 勿扰暂缓唤醒时的回调（用于登记出勿扰后合并唤醒） */
  onDndMessageDeferred?: (eventId: string) => void;
  /** 仅在明确部署于可信反向代理后时才信任 x-forwarded-for */
  trustProxy?: boolean;
  /** 自定义获取客户端连接 IP（用于 /auth/pair 与 /auth/local-pair 防爆破限流及回环守卫） */
  getClientIp?: (req: Request) => string;
  /** 返回用于扫码配对二维码的候选后端地址列表 */
  getPairUrls?: () => string[];
  /** 显式放行的浏览器 Origin 白名单（用于跨域 Web 客户端，默认仅允许同源） */
  allowedOrigins?: string[];
  /** 可注入 fetch 实现（用于 /llm/models 离线测试） */
  fetchImpl?: typeof fetch;
  /** 可注入 LLM 探测工厂（用于 /llm/test 离线测试） */
  llmTestClientFactory?: (resolved: ResolvedByokSlot) => ChatModelClient;
  /** 可注入官方 OAuth 会话管理器（缺省按 dataDir 自动创建） */
  oauthManager?: OAuthSessionManager;
  /** 可注入 OAuth 协议实现（供离线自动化测试使用） */
  oauthResolver?: OAuthAuthResolver;
  /** 最近一次云端备份执行记录（供 /api/v1/backup/status 展示） */
  getLastCloudBackupRun?: () => import("../core/backup.ts").CloudBackupStatus["lastRun"];
  setLastCloudBackupRun?: (run: import("../core/backup.ts").CloudBackupStatus["lastRun"]) => void;
  /** 停机信号：触发时立即中止所有在途对话轮，避免与 db.close() 竞态 */
  shutdownSignal?: AbortSignal;
  /** 结构化运行日志器（缺省 No-op，严禁模块隐式写磁盘） */
  logger?: RuntimeLogger;
  /** 外圈运行时诊断聚合服务（缺省按 dataDir/db/telemetry 自动构建） */
  diagnostics?: DiagnosticsService;
  /** 进程级崩溃计数器只读钩子 */
  crashCounts?: () => { uncaughtExceptions: number; unhandledRejections: number };
}

/**
 * 创建 Ring 1 极简 Hono HTTP + SSE 应用：
 * - /api/v1/health 免鉴权非阻塞探活
 * - 其余业务端点统一校验 Bearer Token 哈希（SSE / media 兼容 ?token=）
 * - 聊天、门状态、召回评测与 SSE 路由在本文件注册；配对、创世、媒体与设置委托给 admin_routes.ts
 */
export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const requestDeviceIds = new WeakMap<Request, string>();
  const activeAborts = new Map<string, AbortController>();
  if (deps.shutdownSignal) {
    deps.shutdownSignal.addEventListener(
      "abort",
      () => {
        for (const ac of activeAborts.values()) {
          ac.abort();
        }
      },
      { once: true },
    );
  }
  interface RerollRetryContext {
    groupId: string;
    version: number;
    historyBeforeSeq: number;
    restoreCandidateIdOnFailure: string;
  }
  const retryOrigins = new Map<
    string,
    {
      userEventId: string;
      activityHint?: string;
      checkpoint?: TurnCheckpoint;
      rerollContext?: RerollRetryContext;
    }
  >();
  // Spec 01 §4.3：scope: "session" 仅对当前 sessionId 有效，换段后自动清空失效
  let approvedSessionId = "";
  const sessionApprovedTools = new Set<string>();
  const getSessionApprovedTools = (): Set<string> => {
    const current = deps.getActiveSessionId();
    if (current !== approvedSessionId) {
      sessionApprovedTools.clear();
      approvedSessionId = current;
    }
    return sessionApprovedTools;
  };
  const pendingApprovals = new Map<
    string,
    {
      turnId: string;
      toolName: string;
      resolve: (res: { decision: "allow" | "deny"; scope?: "once" | "session"; reason?: string }) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const MAX_ASK_USER_TEXT_CHARS = 4_000;
  const MAX_ASK_USER_OPTIONS = 12;
  const MAX_ASK_USER_OPTION_ID_CHARS = 80;
  const MAX_ASK_USER_REASON_CHARS = 200;
  const pendingAskUsers = new Map<
    string,
    {
      turnId: string;
      sensitive: boolean;
      payload: Record<string, unknown>;
      resolve: (res: AskUserResult) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  const dispatchChatTurn = (opts: {
    turnId: string;
    userEvent: StoredEvent;
    /** 仅当轮内存中向主模型传递用户原文（数据库与后续历史已脱敏，绝不落盘或保留至重试） */
    liveUserText?: string;
    stickerId?: string;
    attachments?: string[];
    videoClip?: VideoClipMeta;
    voiceClip?: VoiceClipMeta;
    urgent?: boolean;
    activityHint?: string;
    groupId?: string;
    version?: number;
    historyBeforeSeq?: number;
    restoreCandidateIdOnFailure?: string;
    resumeCheckpoint?: TurnCheckpoint;
  }) => {
    if (!deps.engine || deps.shutdownSignal?.aborted) return;
    const ac = new AbortController();
    const activeTurnId = opts.turnId;
    activeAborts.set(activeTurnId, ac);
    const onShutdown = () => ac.abort();
    deps.shutdownSignal?.addEventListener("abort", onShutdown, { once: true });
    let persistedInTurn = false;
    let deferredTurnError: {
      turnId: string;
      code: string;
      message: string;
      retryable: boolean;
    } | null = null;
    let resultCheckpoint: TurnCheckpoint | undefined;
    let resultHadError = false;
    const turnHadSecretInput =
      opts.liveUserText !== undefined && opts.liveUserText !== opts.userEvent.content;
    void deps.engine
      .runTurn({
        mode: "chat",
        userText: opts.liveUserText ?? opts.userEvent.content,
        userEventId: opts.userEvent.id,
        stickerId: opts.stickerId,
        attachments: opts.attachments,
        videoClip: opts.videoClip,
        voiceClip: opts.voiceClip,
        urgent: opts.urgent,
        activityHint: opts.activityHint,
        turnId: activeTurnId,
        groupId: opts.groupId,
        version: opts.version,
        historyBeforeSeq: opts.historyBeforeSeq,
        resumeCheckpoint: opts.resumeCheckpoint,
        signal: ac.signal,
        callbacks: {
          onTurnStart: (info) => deps.sse?.emit("turn.start", info),
          onUserMessageReordered: (ev) =>
            deps.sse?.emit("message.updated", {
              action: "reorder",
              message: toTimelineItem(ev, deps.events),
            }),
          onThinkingDelta: (delta, step) =>
            deps.sse?.emit("turn.thinking", {
              turnId: activeTurnId,
              delta,
              ...(step !== undefined ? { step } : {}),
            }),
          onToolProgress: (info) => deps.sse?.emit("turn.tool", { ...info }),
          onTextDelta: (delta) => deps.sse?.emit("turn.text", { turnId: activeTurnId, delta }),
          onExpression: (payload) =>
            deps.sse?.emit("turn.expression", { turnId: activeTurnId, ...payload }),
          onDeskCard: (card) =>
            deps.sse?.emit("turn.desk_card", { turnId: activeTurnId, card }),
          onMusicHandoverCard: (card) =>
            deps.sse?.emit("turn.music_handover", { turnId: activeTurnId, card }),
          onDrawerRequestCard: (card) =>
            deps.sse?.emit("turn.drawer_request", { turnId: activeTurnId, card }),
          onScheduleCard: (card) =>
            deps.sse?.emit("turn.schedule_card", { turnId: activeTurnId, card }),
          onCinemaProposalCard: (card) =>
            deps.sse?.emit("turn.cinema_proposal", { turnId: activeTurnId, card }),
          onWatchInviteCard: (card) =>
            deps.sse?.emit("turn.watch_invite", { turnId: activeTurnId, card }),
          onDeskUpdated: (info) =>
            deps.sse?.emit("desk.updated", { ...info }),
          onDrawerUpdated: (info) =>
            deps.sse?.emit("drawer.updated", { ...info }),
          onDrawerRequestUpdated: (request) =>
            deps.sse?.emit("drawer.request.updated", { request }),
          onDoorUpdated: (state, note) => {
            const curCfg = deps.getConfig();
            const dnd = deps.checkResidentDnd?.({});
            deps.sse?.emit("door.updated", {
              state,
              note,
              updatedAt: curCfg.door.updatedAt || deps.clock.now(),
              coolingOffStartedAt: curCfg.door.coolingOffStartedAt ?? null,
              departedAt: curCfg.door.departedAt ?? null,
              farewell: curCfg.door.farewell ?? null,
              residentDndActive: Boolean(dnd?.blocked),
            });
          },
          onResidentStatusUpdated: (status) =>
            deps.sse?.emit("resident_status.updated", { ...status }),
          onAvatarsUpdated: (avatars) =>
            deps.sse?.emit("avatars.updated", { ...avatars }),
          onDoorNotePersisted: (ev) =>
            deps.sse?.emit("message.created", { message: toTimelineItem(ev, deps.events) }),
          onDoorNotesRead: (upToId) =>
            deps.sse?.emit("door_notes.read", { upToId }),
          onMessageRetracted: (ev) =>
            deps.sse?.emit("message.updated", {
              action: "retract",
              retractedId: ev.id,
              message: toTimelineItem(ev, deps.events),
            }),
          onAssistantPersisted: (ev) => {
            persistedInTurn = true;
            if (
              turnHadSecretInput ||
              ev.content.includes("[已隐藏:") ||
              Boolean(ev.thinking && ev.thinking.includes("[已隐藏:"))
            ) {
              deps.sse?.purgeTurnStreamFrames(activeTurnId);
            }
            const item = toTimelineItem(ev, deps.events, { space: deps.space });
            if (opts.groupId) {
              deps.sse?.emit("message.updated", {
                action: "version",
                groupId: opts.groupId,
                message: item,
              });
            } else {
              deps.sse?.emit("message.created", { message: item });
            }
          },
          onSystemNoticePersisted: (ev) => {
            deps.sse?.emit("message.created", { message: toTimelineItem(ev, deps.events) });
          },
          onIdentityUpdated: (identity) => {
            deps.sse?.emit("identity.updated", { ...identity });
          },
          onModelSwitched: (info) => deps.sse?.emit("turn.model_switched", info),
          onRequestApproval: (req) => {
            if (getSessionApprovedTools().has(req.toolName)) {
              return Promise.resolve({ decision: "allow", scope: "session" });
            }
            const approvalId = ulid(deps.clock.now());
            const timeoutMs = deps.approvalTimeoutMs ?? 120_000;
            const expiresAt = deps.clock.now() + timeoutMs;
            return new Promise((resolve) => {
              let notifyTimer: ReturnType<typeof setTimeout> | undefined;
              const finish = (res: {
                decision: "allow" | "deny";
                scope?: "once" | "session";
                reason?: string;
              }) => {
                const entry = pendingApprovals.get(approvalId);
                if (!entry) return;
                if (notifyTimer !== undefined) clearTimeout(notifyTimer);
                clearTimeout(entry.timer);
                pendingApprovals.delete(approvalId);
                resolve(res);
              };
              const timer = setTimeout(() => {
                deps.sse?.emit("turn.approval_resolved", {
                  approvalId,
                  turnId: req.turnId,
                  decision: "deny",
                  reason: "审批超时未响应",
                });
                finish({ decision: "deny", reason: "工具调用审批超时（120s），已自动拒绝" });
              }, timeoutMs);
              pendingApprovals.set(approvalId, {
                turnId: req.turnId,
                toolName: req.toolName,
                resolve: finish,
                timer,
              });
              ac.signal.addEventListener(
                "abort",
                () => {
                  finish({ decision: "deny", reason: "当前轮次已中止" });
                },
                { once: true },
              );
              deps.sse?.emit("turn.approval_required", {
                approvalId,
                turnId: req.turnId,
                toolName: req.toolName,
                summary: req.summary,
                arguments: req.arguments,
                expiresAt,
              });
              if (deps.notifications) {
                const hasFg = (deps.sse?.foregroundSubscriberCount ?? 0) > 0;
                if (!hasFg) {
                  void deps.notifications.notify({
                    kind: "approval_required",
                    title: "需要确认操作",
                    body: req.summary,
                    turnId: req.turnId,
                  });
                } else {
                  notifyTimer = setTimeout(() => {
                    if (pendingApprovals.has(approvalId)) {
                      void deps.notifications?.notify(
                        {
                          kind: "approval_required",
                          title: "需要确认操作",
                          body: req.summary,
                          turnId: req.turnId,
                        },
                        { bypassSuppression: true },
                      );
                    }
                  }, 15_000);
                }
              }
            });
          },
          onRequestUserInput: (req) => {
            if (ac.signal.aborted) {
              return Promise.resolve({ action: "cancel", reason: "当前轮次已中止" });
            }
            const askId = ulid(deps.clock.now());
            const timeoutMs = deps.askUserTimeoutMs ?? 300_000;
            const expiresAt = deps.clock.now() + timeoutMs;
            const sensitive = Boolean(req.sensitive);
            const publicPayload: Record<string, unknown> = {
              askId,
              turnId: req.turnId,
              kind: req.kind,
              ...(req.title ? { title: req.title } : {}),
              question: req.question,
              ...(req.options && req.options.length > 0 ? { options: req.options } : {}),
              ...(!sensitive && req.allowCustomText ? { allowCustomText: true } : {}),
              ...(req.placeholder ? { placeholder: req.placeholder } : {}),
              ...(req.confirmLabel ? { confirmLabel: req.confirmLabel } : {}),
              sensitive,
              ...(req.browserFill ? { browserFill: req.browserFill } : {}),
              expiresAt,
            };
            return new Promise<AskUserResult>((resolve) => {
              let notifyTimer: ReturnType<typeof setTimeout> | undefined;
              const onAbort = () => {
                if (pendingAskUsers.has(askId) && !deps.shutdownSignal?.aborted) {
                  deps.sse?.emit("turn.ask_user_resolved", {
                    askId,
                    turnId: req.turnId,
                    action: "cancel",
                  });
                }
                finish({ action: "cancel", reason: "当前轮次已中止" });
              };
              const finish = (res: AskUserResult) => {
                const entry = pendingAskUsers.get(askId);
                if (!entry) return;
                ac.signal.removeEventListener("abort", onAbort);
                if (notifyTimer !== undefined) clearTimeout(notifyTimer);
                clearTimeout(entry.timer);
                pendingAskUsers.delete(askId);
                resolve(res);
              };
              const timer = setTimeout(() => {
                deps.sse?.emit("turn.ask_user_resolved", {
                  askId,
                  turnId: req.turnId,
                  action: "timeout",
                });
                finish({
                  action: "timeout",
                  reason: `等待用户响应超时（${Math.round(timeoutMs / 1000)}s），已自动取消`,
                });
              }, timeoutMs);
              pendingAskUsers.set(askId, {
                turnId: req.turnId,
                sensitive,
                payload: publicPayload,
                resolve: finish,
                timer,
              });
              ac.signal.addEventListener("abort", onAbort, { once: true });
              deps.sse?.emit("turn.ask_user_required", publicPayload);
              if (deps.notifications) {
                const notifTitle = sensitive ? "需要安全填写" : req.title || "需要你的回复";
                const questionChars = Array.from(req.question);
                const notifBody =
                  questionChars.length > 140
                    ? questionChars.slice(0, 140).join("")
                    : req.question;
                const hasFg = (deps.sse?.foregroundSubscriberCount ?? 0) > 0;
                if (!hasFg) {
                  void deps.notifications.notify({
                    kind: "ask_user_required",
                    title: notifTitle,
                    body: notifBody,
                    turnId: req.turnId,
                  });
                } else {
                  notifyTimer = setTimeout(() => {
                    if (pendingAskUsers.has(askId)) {
                      void deps.notifications?.notify(
                        {
                          kind: "ask_user_required",
                          title: notifTitle,
                          body: notifBody,
                          turnId: req.turnId,
                        },
                        { bypassSuppression: true },
                      );
                    }
                  }, 15_000);
                }
              }
            });
          },
          onTurnSilence: (info) => deps.sse?.emit("turn.silence", info),
          onTurnDone: (info) => {
            retryOrigins.delete(activeTurnId);
            deps.sse?.emit("turn.done", info);
          },
          onTurnError: (err) => {
            if (turnHadSecretInput) {
              deps.sse?.purgeTurnStreamFrames(activeTurnId);
            }
            // 先暂存错误，待 checkpoint 落入 retryOrigins 且 activeAborts 释放后再广播 turn.error，杜绝客户端立即点重试竞态
            deferredTurnError = err;
          },
        },
      })
      .then((result) => {
        if (result.error) {
          resultHadError = true;
          resultCheckpoint = result.checkpoint;
        }
      })
      .catch((err) => {
        if (deps.shutdownSignal?.aborted) return;
        const sanitized = sanitizeLogError(err, deps.dataDir);
        (deps.logger ?? noopLogger).error("api", "api.chat_turn_failed", "对话轮次发生意外异常", {
          turnId: activeTurnId,
          code: sanitized.code ?? sanitized.name,
          meta: { error: sanitized },
        });
        deferredTurnError = {
          turnId: activeTurnId,
          code: "PROVIDER_ERROR",
          message: err instanceof Error ? err.message || "生成回复时发生意外异常" : "生成回复时发生意外异常",
          retryable: true,
        };
      })
      .finally(() => {
        deps.shutdownSignal?.removeEventListener("abort", onShutdown);
        if (resultHadError && resultCheckpoint) {
          const origin = retryOrigins.get(activeTurnId);
          if (origin) {
            origin.checkpoint = resultCheckpoint;
          }
        }
        activeAborts.delete(activeTurnId);
        if (!persistedInTurn && opts.restoreCandidateIdOnFailure && !deps.shutdownSignal?.aborted) {
          deps.events.restoreAssistantCandidate(opts.restoreCandidateIdOnFailure);
          deps.engine?.syncContextUsageFromStore();
        }
        if (deferredTurnError && !deps.shutdownSignal?.aborted) {
          deps.sse?.emit("turn.error", deferredTurnError);
        }
      });
  };

  // 非阻塞探活（免鉴权、不扫磁盘、不调外部网络）
  app.get("/api/v1/health", (c) => {
    const cfg = deps.getConfig();
    return c.json({
      ok: true,
      version: deps.version,
      instanceId: cfg.instanceId,
      serverTimeMs: deps.clock.now(),
      memoryMcpEnabled: Boolean(cfg.memoryMcp?.enabled),
    });
  });

  const rejectIfMemoryMcpActive = (c: Context) => {
    if (!deps.getConfig().memoryMcp?.enabled) return null;
    return c.json(
      {
        error: {
          code: "MCP_ACTIVE",
          message:
            "当前已开启对外记忆 MCP（出差模式），内部对话已暂停以防记忆分叉。请先关闭 MCP 模式后再聊天。",
        },
      },
      409,
    );
  };

  // 跨站 Origin 守卫：拦截恶意网页静默探测 /auth/pair、/auth/local-pair 或发起跨站写请求
  app.use("/api/v1/*", async (c, next) => {
    const origin = c.req.header("origin")?.trim();
    if (origin) {
      if (c.req.path === "/api/v1/auth/local-pair") {
        return c.json(
          { error: { code: "LOCAL_PAIR_FORBIDDEN", message: "禁止浏览器跨站调用本机免码配对" } },
          403,
        );
      }
      const isProtectedMethod =
        c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.method !== "OPTIONS";
      if (isProtectedMethod) {
        const allowed = new Set(deps.allowedOrigins ?? []);
        let originHost = "";
        try {
          originHost = new URL(origin).host.toLowerCase();
        } catch {
          originHost = "";
        }
        const reqHost = (c.req.header("host") ?? "").trim().toLowerCase();
        const sameHost = Boolean(originHost && reqHost && originHost === reqHost);
        if (!sameHost && !allowed.has(origin)) {
          return c.json(
            { error: { code: "ORIGIN_FORBIDDEN", message: "已拒绝来自非同源页面的跨站请求" } },
            403,
          );
        }
      }
    }
    return next();
  });

  // 业务路由统一 Bearer Token 鉴权中间件
  app.use("/api/v1/*", async (c, next) => {
    if (
      c.req.path === "/api/v1/health" ||
      c.req.path === "/api/v1/auth/pair" ||
      c.req.path === "/api/v1/auth/local-pair"
    ) {
      return next();
    }
    const authHeader = c.req.header("authorization") ?? "";
    let token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (
      !token &&
      (c.req.path === "/api/v1/stream" ||
        c.req.path.startsWith("/api/v1/media/") ||
        (c.req.path.startsWith("/api/v1/webcams/") && c.req.path.endsWith("/image")) ||
        c.req.path === "/api/v1/desk/raw" ||
        c.req.path.startsWith("/api/v1/music/local/"))
    ) {
      token = c.req.query("token") ?? "";
    }
    if (!token) {
      return c.json({ error: { code: "UNAUTHORIZED", message: "缺少访问令牌" } }, 401);
    }

    const tokenHash = hashBearerToken(token);
    const devices = deps.getConfig().auth?.devices ?? [];
    const matched = devices.find((d) => d.tokenHash === tokenHash);
    if (!matched) {
      return c.json({ error: { code: "UNAUTHORIZED", message: "访问令牌无效或已吊销" } }, 401);
    }
    matched.lastSeenAt = deps.clock.now();
    requestDeviceIds.set(c.req.raw, matched.deviceId);
    return next();
  });

  registerAdminRoutes(app, deps);
  const diagnosticsService =
    deps.diagnostics ??
    (deps.dataDir && deps.db && deps.telemetry
      ? new DiagnosticsService({
          dataDir: deps.dataDir,
          db: deps.db,
          clock: deps.clock,
          logger: deps.logger,
          telemetry: deps.telemetry,
          version: deps.version,
          getConfig: deps.getConfig,
          getSanitizedSettings: async () => {
            const { loadCredentials } = await import("../core/credentials.ts");
            const creds = await loadCredentials(deps.dataDir!);
            return sanitizeSettings(deps.getConfig(), creds, deps) as Record<string, unknown>;
          },
          getConnectionsSnapshot: () => ({
            sseOnlineTotal: deps.sse?.subscriberCount ?? 0,
            sseForeground: deps.sse?.foregroundSubscriberCount ?? 0,
            sseBackground: Math.max(
              0,
              (deps.sse?.subscriberCount ?? 0) - (deps.sse?.foregroundSubscriberCount ?? 0),
            ),
            syncResetCount: deps.sse?.syncResetCount ?? 0,
          }),
          getBackupSnapshot: () => ({
            lastCloudBackupRun: deps.getLastCloudBackupRun?.(),
          }),
          getCowatchSnapshot: () => {
            const snap = deps.cinema?.getDiagnosticsSnapshot();
            return {
              active: snap?.active ?? false,
              recoveryCount: snap?.recoveryCount ?? 0,
            };
          },
          getMcpSnapshot: () => deps.mcp?.getDiagnosticsSnapshot() ?? [],
          getCrashCounts: deps.crashCounts,
        })
      : null);
  registerDiagnosticsRoutes(app, () => diagnosticsService);

  app.get("/api/v1/door", async (c) => {
    await deps.ensureCoolingOffFresh?.();
    const cfg = deps.getConfig();
    const unreadDoorNotes = deps.events.countUnreadDoorNotes();
    const moodText = cfg.residentStatus?.moodText ?? cfg.door.note ?? null;
    const moodUpdatedAt = cfg.residentStatus?.updatedAt ?? 0;
    const dnd = deps.checkResidentDnd?.({});
    return c.json({
      state: cfg.door.state,
      note: moodText,
      moodText,
      moodUpdatedAt,
      updatedAt: cfg.door.updatedAt,
      unreadDoorNotes,
      coolingOffStartedAt: cfg.door.coolingOffStartedAt ?? null,
      departedAt: cfg.door.departedAt ?? null,
      farewell: cfg.door.farewell ?? null,
      residentDndActive: Boolean(dnd?.blocked),
    });
  });

  app.get("/api/v1/chat/history", async (c) => {
    const beforeId = c.req.query("before") ?? undefined;
    const rawLimit = c.req.query("limit");
    const limit = rawLimit ? Number(rawLimit) : 50;
    // 在读取历史与在途轮次前同步拍下 SSE 序号与在途实时快照（零 await 间隙），确保中途打开/重连客户端无损衔接且不重复帧
    const latestStreamSeq = deps.sse?.latestStreamSeq;
    const page = deps.events.listHistory({
      beforeId,
      limit: Number.isFinite(limit) ? limit : 50,
    });
    const contextUsage = deps.engine?.getContextUsage();
    const activeTurn = deps.engine?.getActiveTurnSnapshot() ?? null;
    const activeTurnId =
      activeTurn?.turnId ??
      deps.engine?.getActiveTurn()?.turnId ??
      activeAborts.keys().next().value ??
      null;
    let pendingAskUser: Record<string, unknown> | null = null;
    for (const entry of pendingAskUsers.values()) {
      if (activeTurnId && entry.turnId === activeTurnId) {
        pendingAskUser = entry.payload;
        break;
      }
      pendingAskUser = entry.payload;
    }
    const rolloverInProgress = deps.engine?.isRolloverInProgress() ?? false;
    const identity = deps.dataDir
      ? await readIdentityProfile(deps.dataDir, deps.clock.now(), deps.getConfig().timezone)
      : undefined;
    const drawerRequestIds = new Set<string>();
    if (deps.space) {
      for (const ev of page.items) {
        const rawReqs = ev.metadata?.drawerRequests;
        if (!Array.isArray(rawReqs)) continue;
        for (const req of rawReqs) {
          if (req && typeof req === "object" && !Array.isArray(req)) {
            const id = typeof (req as Record<string, unknown>).id === "string"
              ? String((req as Record<string, unknown>).id).trim()
              : "";
            if (id) drawerRequestIds.add(id);
          }
        }
      }
    }
    const drawerRequestMap =
      deps.space && drawerRequestIds.size > 0
        ? new Map(deps.space.listRequestsByIds(Array.from(drawerRequestIds)).map((r) => [r.id, r]))
        : undefined;
    return c.json({
      ...page,
      items: page.items.map((ev) => toTimelineItem(ev, deps.events, { drawerRequestMap })),
      activeSessionId: deps.getActiveSessionId(),
      activeTurnId,
      ...(activeTurn ? { activeTurn } : {}),
      ...(pendingAskUser ? { pendingAskUser } : {}),
      ...(latestStreamSeq !== undefined ? { latestStreamSeq } : {}),
      rolloverInProgress,
      ...(identity ? { identity } : {}),
      ...(contextUsage ? { contextUsage } : {}),
    });
  });

  app.post("/api/v1/chat/messages", async (c) => {
    let body: {
      clientMessageId?: string;
      content?: string;
      activityHint?: string;
      attachments?: unknown;
      stickerId?: string;
      videoClip?: unknown;
      voiceClip?: unknown;
      urgent?: boolean;
      doorNote?: boolean;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }

    const content = typeof body.content === "string" ? body.content : "";
    if (
      body.attachments !== undefined &&
      (!Array.isArray(body.attachments) ||
        body.attachments.some((a) => typeof a !== "string" || !a.trim()))
    ) {
      return c.json(
        { error: { code: "INVALID_ATTACHMENTS", message: "attachments 必须为非空字符串数组" } },
        400,
      );
    }
    const attachments = Array.isArray(body.attachments) ? (body.attachments as string[]) : [];
    const hasAttachments = attachments.length > 0;
    const stickerId = typeof body.stickerId === "string" ? body.stickerId.trim() : "";
    const hasSticker = stickerId.length > 0;
    const urgentRequested = body.urgent === true;
    const doorNoteRequested = body.doorNote === true;

    const videoClip = parseVideoClip(body.videoClip);
    const voiceClip = parseVoiceClip(body.voiceClip);
    const hasVoiceClip = voiceClip !== undefined;

    if (!content.trim() && !hasAttachments && !hasSticker && !hasVoiceClip && !videoClip) {
      return c.json(
        { error: { code: "EMPTY_MESSAGE", message: "消息内容、图片、语音或贴纸不能同时为空" } },
        400,
      );
    }

    await deps.ensureCoolingOffFresh?.();
    const cfg = deps.getConfig();
    const doorState = cfg.door.state as string;
    if (doorState === "departed") {
      return c.json(
        { error: { code: "RELATIONSHIP_DEPARTED", message: "Psyber 已正式告别，本档案已转为只读纪念态。" } },
        410,
      );
    }
    const mcpBlocked = rejectIfMemoryMcpActive(c);
    if (mcpBlocked) return mcpBlocked;
    if (doorState === "cooling_off" && urgentRequested) {
      return c.json(
        { error: { code: "DOOR_COOLING_OFF", message: "冷静期期间严禁紧急打扰，请先写门缝纸条" } },
        409,
      );
    }

    if (hasSticker) {
      const sticker = deps.events.getSticker(stickerId);
      if (!sticker) {
        return c.json({ error: { code: "INVALID_STICKER", message: `未知贴纸 ID: ${stickerId}` } }, 400);
      }
    }

    const isUrgentBypass = doorState === "closed" && urgentRequested;
    const deliverAsDoorNote =
      (doorNoteRequested && !isUrgentBypass) ||
      (doorState === "closed" && !isUrgentBypass) ||
      doorState === "cooling_off";
    const dndCheck = !deliverAsDoorNote
      ? deps.checkResidentDnd?.({ urgent: urgentRequested })
      : undefined;
    const deferredByDnd = Boolean(dndCheck?.blocked);
    const isUrgentEffective =
      isUrgentBypass || Boolean(urgentRequested && dndCheck?.inDnd && !dndCheck.blocked);
    const kind = deliverAsDoorNote ? "door_note" : "chat";
    const turnId = deliverAsDoorNote || deferredByDnd ? null : ulid(deps.clock.now());

    const explicitActivityHint =
      typeof body.activityHint === "string" && body.activityHint.trim()
        ? body.activityHint.trim()
        : undefined;
    const metadata: Record<string, unknown> = {};
    if (hasAttachments) metadata.attachments = attachments;
    if (hasSticker) metadata.stickerId = stickerId;
    if (videoClip) metadata.videoClip = videoClip;
    if (voiceClip) metadata.voiceClip = voiceClip;
    if (isUrgentEffective) metadata.urgent = true;
    if (explicitActivityHint) metadata.activityHint = explicitActivityHint;

    const activeActivity = deps.cinema?.getActiveCoWatchSession() ?? null;
    const { event, deduplicated } = deps.events.append({
      sessionId: deps.getActiveSessionId(),
      turnId,
      clientMessageId: body.clientMessageId ?? null,
      role: "user",
      kind,
      activity: activeActivity?.slug ?? null,
      content,
      metadata: Object.keys(metadata).length > 0 ? metadata : null,
    });

    const timelineItem = toTimelineItem(event, deps.events);

    if (!deduplicated) {
      if (hasSticker) {
        deps.events.incrementStickerUsage(stickerId, "user");
      }
      // 对齐 Spec 04 §2.2：新消息（含门缝纸条与勿扰暂缓消息）落盘时立即重置连续未回唤醒计数
      deps.onUserMessagePersisted?.();
      deps.sse?.emit("message.created", { message: timelineItem });
      if (
        (hasAttachments ||
          videoClip ||
          (voiceClip && (voiceClip.source === "system_audio" || !content.trim()))) &&
        deps.engine
      ) {
        void deps.engine.scheduleAttachmentDigest({
          eventId: event.id,
          attachments: hasAttachments ? attachments : undefined,
          videoClip,
          voiceClip,
          userText: event.content,
        });
      }
      if (deferredByDnd) {
        deps.onDndMessageDeferred?.(event.id);
      } else if (!deliverAsDoorNote && deps.engine && event.turnId) {
        for (const entry of retryOrigins.values()) {
          entry.checkpoint = undefined;
        }
        const activityHint =
          typeof body.activityHint === "string" && body.activityHint.trim()
            ? body.activityHint.trim()
            : activeActivity?.slug;
        retryOrigins.set(event.turnId, { userEventId: event.id, activityHint });
        dispatchChatTurn({
          turnId: event.turnId,
          userEvent: event,
          liveUserText: content,
          stickerId: hasSticker ? stickerId : undefined,
          attachments: hasAttachments ? attachments : undefined,
          videoClip,
          voiceClip,
          urgent: isUrgentEffective || undefined,
          activityHint,
        });
      }
    }

    return c.json(
      {
        message: timelineItem,
        deliveredAs: deliverAsDoorNote ? "door_note" : "chat",
        ...(deferredByDnd ? { deferredByDnd: true } : {}),
        turnId: event.turnId,
      },
      202,
    );
  });

  app.post("/api/v1/chat/wrap-up", async (c) => {
    const cfg = deps.getConfig();
    if ((cfg.door.state as string) === "departed") {
      return c.json(
        { error: { code: "RELATIONSHIP_DEPARTED", message: "Psyber 已正式告别，本档案已转为只读纪念态。" } },
        410,
      );
    }
    const mcpBlocked = rejectIfMemoryMcpActive(c);
    if (mcpBlocked) return mcpBlocked;
    if (!deps.engine) {
      return c.json({ error: { code: "ENGINE_UNAVAILABLE", message: "对话引擎尚未就绪" } }, 503);
    }
    const result = await deps.engine.manualRollover();
    if (!result.ok) {
      return c.json(
        {
          error: {
            code: "ROLLOVER_FAILED",
            message: result.error || "整理记忆失败，暂保留当前对话段",
          },
        },
        502,
      );
    }
    return c.json(
      {
        oldSessionId: result.oldSessionId,
        newSessionId: result.newSessionId,
        queued: false,
        wrapped: result.wrapped,
      },
      202,
    );
  });

  app.post("/api/v1/turns/:turnId/retry", async (c) => {
    const turnId = c.req.param("turnId");
    if (!VALID_ULID_OR_ID_RE.test(turnId)) {
      return c.json({ error: { code: "INVALID_ID", message: "非法 turnId" } }, 400);
    }
    await deps.ensureCoolingOffFresh?.();
    const cfg = deps.getConfig();
    if ((cfg.door.state as string) === "departed") {
      return c.json(
        { error: { code: "RELATIONSHIP_DEPARTED", message: "Psyber 已正式告别，本档案已转为只读纪念态。" } },
        410,
      );
    }
    const mcpBlocked = rejectIfMemoryMcpActive(c);
    if (mcpBlocked) return mcpBlocked;
    if (cfg.door.state === "closed" || (cfg.door.state as string) === "cooling_off") {
      return c.json(
        { error: { code: "DOOR_CLOSED", message: "门正关着，暂不打扰" } },
        409,
      );
    }
    if (activeAborts.has(turnId) || deps.events.hasAssistantReplyForTurn(turnId)) {
      return c.json(
        { error: { code: "TURN_NOT_RETRYABLE", message: "该轮对话已完成或正在生成中" } },
        409,
      );
    }
    if (activeAborts.size > 0 || Boolean(deps.engine?.getActiveTurn())) {
      return c.json(
        { error: { code: "TURN_IN_PROGRESS", message: "当前已有正在生成的回复，请稍后再重试" } },
        409,
      );
    }

    const mapped = retryOrigins.get(turnId);
    const origUser = mapped
      ? deps.events.getById(mapped.userEventId)
      : deps.events.findUserEventByTurnId(turnId);
    if (!origUser || origUser.status !== "active" || origUser.role !== "user") {
      return c.json(
        { error: { code: "TURN_NOT_RETRYABLE", message: "找不到可重试的失败轮次" } },
        409,
      );
    }
    if (deps.engine?.isUserEventQueued(origUser.id)) {
      return c.json(
        { error: { code: "TURN_IN_PROGRESS", message: "该消息已在生成队列中，请稍候" } },
        409,
      );
    }
    const rerollCtx = mapped?.rerollContext;
    if (rerollCtx) {
      const activeSessionId = deps.getActiveSessionId();
      if (origUser.sessionId !== activeSessionId) {
        return c.json(
          { error: { code: "TURN_NOT_RETRYABLE", message: "该轮对话所在会话已结束，无法重试" } },
          409,
        );
      }
      const prevAssistant = deps.events.getById(rerollCtx.restoreCandidateIdOnFailure);
      if (
        !prevAssistant ||
        prevAssistant.status !== "active" ||
        prevAssistant.sessionId !== activeSessionId ||
        deps.events.hasActiveConversationEventAfter(prevAssistant.seq)
      ) {
        return c.json(
          { error: { code: "TURN_NOT_RETRYABLE", message: "该轮对话时间线已变更，无法继续重试" } },
          409,
        );
      }
      const demoted = deps.events.demoteAssistantToCandidate(
        rerollCtx.restoreCandidateIdOnFailure,
        { activeSessionId },
      );
      if (!demoted) {
        return c.json(
          { error: { code: "TURN_NOT_RETRYABLE", message: "该轮对话状态已变更，无法继续重试" } },
          409,
        );
      }
    } else if (
      deps.events.hasAssistantReplyForTurn(origUser.turnId ?? turnId, origUser.id)
    ) {
      return c.json(
        { error: { code: "TURN_NOT_RETRYABLE", message: "该轮对话已完成，无需重试" } },
        409,
      );
    }

    const newTurnId = ulid(deps.clock.now());
    const meta = origUser.metadata ?? {};
    const attachments = Array.isArray(meta.attachments)
      ? (meta.attachments.filter((x): x is string => typeof x === "string"))
      : undefined;
    const stickerId = typeof meta.stickerId === "string" ? meta.stickerId : undefined;
    const videoClip = parseVideoClip(meta.videoClip);

    const voiceClip = parseVoiceClip(meta.voiceClip);
    const resolvedActivityHint =
      mapped?.activityHint ??
      (typeof meta.activityHint === "string" && meta.activityHint.trim()
        ? meta.activityHint.trim()
        : undefined) ??
      origUser.activity ??
      undefined;
    const canResumeCheckpoint = !deps.events.hasActiveConversationEventAfter(origUser.seq);
    const resumeCheckpoint = canResumeCheckpoint ? mapped?.checkpoint : undefined;

    retryOrigins.set(newTurnId, {
      userEventId: origUser.id,
      activityHint: resolvedActivityHint,
      ...(rerollCtx ? { rerollContext: rerollCtx } : {}),
    });
    retryOrigins.delete(turnId);

    dispatchChatTurn({
      turnId: newTurnId,
      userEvent: origUser,
      stickerId,
      attachments: attachments && attachments.length > 0 ? attachments : undefined,
      videoClip,
      voiceClip,
      activityHint: resolvedActivityHint,
      ...(rerollCtx
        ? {
            groupId: rerollCtx.groupId,
            version: rerollCtx.version,
            historyBeforeSeq: rerollCtx.historyBeforeSeq,
            restoreCandidateIdOnFailure: rerollCtx.restoreCandidateIdOnFailure,
          }
        : {}),
      resumeCheckpoint,
    });

    return c.json({ turnId: newTurnId, retriedFromTurnId: turnId }, 202);
  });

  app.delete("/api/v1/chat/messages/:id", (c) => {
    const id = c.req.param("id");
    if (!VALID_ULID_OR_ID_RE.test(id)) {
      return c.json({ error: { code: "INVALID_ID", message: "非法消息 ID" } }, 400);
    }
    const cfg = deps.getConfig();
    if ((cfg.door.state as string) === "departed") {
      return c.json(
        { error: { code: "RELATIONSHIP_DEPARTED", message: "Psyber 已正式告别，本档案已转为只读纪念态。" } },
        410,
      );
    }
    const res = deps.events.softDelete(id, { activeSessionId: deps.getActiveSessionId() });
    if (!res.deleted) {
      const status = res.code === "SESSION_LOCKED" ? 409 : 404;
      return c.json(
        { error: { code: res.code ?? "NOT_FOUND", message: res.error ?? "消息不存在或已删除" } },
        status,
      );
    }
    const contextUsage = deps.engine?.syncContextUsageFromStore();
    for (const delId of res.deletedIds) {
      deps.sse?.emit("message.updated", { action: "delete", deletedId: delId });
    }
    return c.json({
      deletedId: id,
      deletedIds: res.deletedIds,
      eventSeq: res.eventSeq,
      ...(contextUsage ? { contextUsage } : {}),
    });
  });

  app.post("/api/v1/chat/messages/:id/digest", async (c) => {
    const id = c.req.param("id");
    if (!VALID_ULID_OR_ID_RE.test(id)) {
      return c.json({ error: { code: "INVALID_ID", message: "非法消息 ID" } }, 400);
    }
    if ((deps.getConfig().door.state as string) === "departed") {
      return c.json(
        { error: { code: "RELATIONSHIP_DEPARTED", message: "Psyber 已正式告别，本档案已转为只读纪念态。" } },
        410,
      );
    }
    const queryKind = (c.req.query("kind") ?? "").trim().toLowerCase();
    let bodyKind = "";
    try {
      const parsed = (await c.req.json()) as { kind?: unknown };
      if (parsed && typeof parsed.kind === "string") {
        bodyKind = parsed.kind.trim().toLowerCase();
      }
    } catch {
      // 允许空请求体或无 JSON 体
    }
    const requestedKind = queryKind || bodyKind;
    if (requestedKind && requestedKind !== "attachment" && requestedKind !== "cinema") {
      return c.json({ error: { code: "INVALID_KIND", message: "kind 须为 attachment 或 cinema" } }, 400);
    }

    const target = deps.events.getById(id);
    if (!target || target.status === "deleted" || target.role !== "user") {
      return c.json({ error: { code: "NOT_FOUND", message: "找不到对应的用户消息" } }, 404);
    }
    const meta = target.metadata ?? {};
    const attachments = Array.isArray(meta.attachments)
      ? meta.attachments.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
    const videoClip = parseVideoClip(meta.videoClip);
    const voiceClip = parseVoiceClip(meta.voiceClip);
    const rawCinemaSnap = meta.cinemaSnapshot;
    const cinemaSnapshot =
      rawCinemaSnap && typeof rawCinemaSnap === "object" && !Array.isArray(rawCinemaSnap)
        ? (rawCinemaSnap as CinemaDigestSnapshotInput)
        : undefined;

    const hasMedia = attachments.length > 0 || Boolean(videoClip) || Boolean(voiceClip);
    const runCinema =
      requestedKind === "cinema" || (!requestedKind && !hasMedia && Boolean(cinemaSnapshot));

    if (runCinema) {
      if (!deps.engine || !deps.engine.canRunCinemaDigest()) {
        return c.json(
          { error: { code: "DIGEST_NOT_CONFIGURED", message: "尚未配置摘要模型槽位" } },
          409,
        );
      }
      if (!cinemaSnapshot || !shouldDigestCinemaSnapshot(cinemaSnapshot)) {
        return c.json(
          { error: { code: "NO_CINEMA_DIGEST_SOURCE", message: "该消息不含可摘要的新观影画面或台词" } },
          400,
        );
      }
      let enrichedSnapshot: CinemaDigestSnapshotInput = { ...cinemaSnapshot };
      if (deps.cinema && (!enrichedSnapshot.verifiedCharacters || enrichedSnapshot.verifiedCharacters.length === 0)) {
        try {
          const listed = await deps.cinema.listCharacters(enrichedSnapshot.title, c.req.raw.signal);
          if (listed.bridgeOk && listed.characters.length > 0) {
            const verified = listed.characters
              .filter((ch) => ch.verified)
              .slice(0, 20)
              .map((ch) => {
                const al = ch.aliases ? `（又称：${ch.aliases}）` : "";
                const rel = ch.speechRelations
                  ? ` - ${ch.speechRelations.slice(0, 60)}`
                  : ch.visualTraits
                    ? ` - ${ch.visualTraits.slice(0, 60)}`
                    : "";
                return `- ${ch.name}${al}${rel}`;
              });
            if (verified.length > 0) {
              enrichedSnapshot = { ...enrichedSnapshot, verifiedCharacters: verified };
            }
          }
        } catch {
          // 采集桥不可达时退回仅按快照原内容摘要
        }
      }
      void deps.engine.scheduleCinemaDigest({
        eventId: target.id,
        snapshot: enrichedSnapshot,
        userText: target.content,
        force: true,
      });
      return c.json({ ok: true, messageId: target.id, kind: "cinema", status: "pending" }, 202);
    }

    if (
      !deps.engine ||
      !deps.engine.canRunAttachmentDigest({
        hasVisual: attachments.length > 0 || Boolean(videoClip),
        hasAudio: Boolean(voiceClip),
      })
    ) {
      return c.json(
        { error: { code: "DIGEST_NOT_CONFIGURED", message: "尚未配置附件摘要模型槽位" } },
        409,
      );
    }
    if (!hasMedia) {
      return c.json(
        { error: { code: "NO_MEDIA_ATTACHMENTS", message: "该消息不含图片、短视频或音频附件" } },
        400,
      );
    }
    void deps.engine.scheduleAttachmentDigest({
      eventId: target.id,
      attachments: attachments.length > 0 ? attachments : undefined,
      videoClip,
      voiceClip,
      userText: target.content,
      force: true,
    });
    return c.json({ ok: true, messageId: target.id, kind: "attachment", status: "pending" }, 202);
  });

  app.post("/api/v1/chat/messages/:id/retract", (c) => {
    const id = c.req.param("id");
    if (!VALID_ULID_OR_ID_RE.test(id)) {
      return c.json({ error: { code: "INVALID_ID", message: "非法消息 ID" } }, 400);
    }
    const cfg = deps.getConfig();
    if ((cfg.door.state as string) === "departed") {
      return c.json(
        { error: { code: "RELATIONSHIP_DEPARTED", message: "Psyber 已正式告别，本档案已转为只读纪念态。" } },
        410,
      );
    }
    if (activeAborts.size > 0) {
      return c.json(
        { error: { code: "TURN_IN_PROGRESS", message: "当前正在回复中，稍后再撤回" } },
        409,
      );
    }
    const res = deps.events.retract(id, "user");
    if (!res.ok) {
      const status = res.code === "NOT_FOUND" ? 404 : 409;
      return c.json({ error: { code: res.code, message: res.error } }, status);
    }
    const timelineItem = toTimelineItem(res.event, deps.events);
    deps.sse?.emit("message.updated", {
      action: "retract",
      retractedId: id,
      message: timelineItem,
    });
    return c.json({ retractedId: id, eventSeq: res.event.seq, message: timelineItem });
  });

  app.post("/api/v1/chat/messages/:id/edit", async (c) => {
    const id = c.req.param("id");
    if (!VALID_ULID_OR_ID_RE.test(id)) {
      return c.json({ error: { code: "INVALID_ID", message: "非法消息 ID" } }, 400);
    }
    let body: { content?: string; clientMessageId?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!content) {
      return c.json({ error: { code: "EMPTY_MESSAGE", message: "编辑后的消息内容不能为空" } }, 400);
    }
    await deps.ensureCoolingOffFresh?.();
    const cfg = deps.getConfig();
    const doorState = cfg.door.state as string;
    if (doorState === "departed") {
      return c.json(
        { error: { code: "RELATIONSHIP_DEPARTED", message: "Psyber 已正式告别，本档案已转为只读纪念态。" } },
        410,
      );
    }
    const mcpBlocked = rejectIfMemoryMcpActive(c);
    if (mcpBlocked) return mcpBlocked;
    for (const ac of activeAborts.values()) {
      ac.abort();
    }

    const existing = deps.events.getById(id);
    const isDoorNote = existing?.kind === "door_note";
    const existingUrgent = existing?.metadata?.urgent === true;
    const dndCheck = !isDoorNote
      ? deps.checkResidentDnd?.({ urgent: existingUrgent })
      : undefined;
    const deferredByDnd = Boolean(dndCheck?.blocked);
    const newTurnId = isDoorNote || deferredByDnd ? null : ulid(deps.clock.now());
    const res = deps.events.editLatestUserMessage(id, content, {
      doorState,
      newTurnId,
      clientMessageId: typeof body.clientMessageId === "string" ? body.clientMessageId : null,
      activeSessionId: deps.getActiveSessionId(),
    });
    if (!res.ok) {
      const status = res.code === "NOT_FOUND" ? 404 : 409;
      return c.json({ error: { code: res.code, message: res.error } }, status);
    }

    const contextUsage = deps.engine?.syncContextUsageFromStore();
    const timelineItem = toTimelineItem(res.event, deps.events);
    for (const discardedId of res.discardedAssistantIds) {
      deps.sse?.emit("message.updated", { action: "delete", deletedId: discardedId });
    }
    deps.sse?.emit("message.updated", {
      action: "edit",
      groupId: res.groupId,
      message: timelineItem,
    });

    if (deferredByDnd) {
      deps.onDndMessageDeferred?.(res.event.id);
    } else if (res.event.kind === "chat" && deps.engine && res.event.turnId) {
      const meta = res.event.metadata ?? {};
      const attachments = Array.isArray(meta.attachments)
        ? meta.attachments.filter((x): x is string => typeof x === "string")
        : undefined;
      const stickerId = typeof meta.stickerId === "string" ? meta.stickerId : undefined;
      const videoClip = parseVideoClip(meta.videoClip);
      const voiceClip = parseVoiceClip(meta.voiceClip);
      retryOrigins.set(res.event.turnId, {
        userEventId: res.event.id,
        activityHint: res.event.activity ?? undefined,
      });
      dispatchChatTurn({
        turnId: res.event.turnId,
        userEvent: res.event,
        liveUserText: content,
        stickerId,
        attachments: attachments && attachments.length > 0 ? attachments : undefined,
        videoClip,
        voiceClip,
        urgent: meta.urgent === true ? true : undefined,
        activityHint: res.event.activity ?? undefined,
      });
    }

    return c.json(
      {
        message: timelineItem,
        ...(deferredByDnd ? { deferredByDnd: true } : {}),
        ...(contextUsage ? { contextUsage } : {}),
        turnId: res.event.turnId,
      },
      202,
    );
  });

  app.post("/api/v1/chat/messages/:id/reroll", async (c) => {
    const id = c.req.param("id");
    if (!VALID_ULID_OR_ID_RE.test(id)) {
      return c.json({ error: { code: "INVALID_ID", message: "非法消息 ID" } }, 400);
    }
    await deps.ensureCoolingOffFresh?.();
    const cfg = deps.getConfig();
    const doorState = cfg.door.state as string;
    if (doorState === "departed") {
      return c.json(
        { error: { code: "RELATIONSHIP_DEPARTED", message: "Psyber 已正式告别，本档案已转为只读纪念态。" } },
        410,
      );
    }
    const mcpBlocked = rejectIfMemoryMcpActive(c);
    if (mcpBlocked) return mcpBlocked;
    if (activeAborts.size > 0) {
      return c.json(
        { error: { code: "TURN_IN_PROGRESS", message: "当前已有正在生成的回复，请稍后再试" } },
        409,
      );
    }
    const prep = deps.events.prepareRerollAssistantMessage(id, {
      doorState,
      activeSessionId: deps.getActiveSessionId(),
    });
    if (!prep.ok) {
      const status = prep.code === "NOT_FOUND" ? 404 : 409;
      return c.json({ error: { code: prep.code, message: prep.error } }, status);
    }
    for (const discardedId of prep.discardedAfterIds) {
      deps.sse?.emit("message.updated", { action: "delete", deletedId: discardedId });
    }

    const newTurnId = ulid(deps.clock.now());
    const meta = prep.userEvent.metadata ?? {};
    const attachments = Array.isArray(meta.attachments)
      ? meta.attachments.filter((x): x is string => typeof x === "string")
      : undefined;
    const stickerId = typeof meta.stickerId === "string" ? meta.stickerId : undefined;
    const videoClip = parseVideoClip(meta.videoClip);
    const voiceClip = parseVoiceClip(meta.voiceClip);
    const resolvedActivityHint =
      (typeof meta.activityHint === "string" && meta.activityHint.trim()
        ? meta.activityHint.trim()
        : undefined) ??
      prep.userEvent.activity ??
      undefined;
    // 清理同 userEventId 的旧重试条目与检查点，避免连续 reroll 后旧 turnId 滞留
    for (const [oldTurnId, origin] of retryOrigins.entries()) {
      if (origin.userEventId === prep.userEvent.id) {
        retryOrigins.delete(oldTurnId);
      }
    }
    retryOrigins.set(newTurnId, {
      userEventId: prep.userEvent.id,
      activityHint: resolvedActivityHint,
      rerollContext: {
        groupId: prep.groupId,
        version: prep.nextVersion,
        historyBeforeSeq: prep.userEvent.seq,
        restoreCandidateIdOnFailure: prep.previousAssistantEvent.id,
      },
    });

    dispatchChatTurn({
      turnId: newTurnId,
      userEvent: prep.userEvent,
      stickerId,
      attachments: attachments && attachments.length > 0 ? attachments : undefined,
      videoClip,
      voiceClip,
      activityHint: resolvedActivityHint,
      groupId: prep.groupId,
      version: prep.nextVersion,
      historyBeforeSeq: prep.userEvent.seq,
      restoreCandidateIdOnFailure: prep.previousAssistantEvent.id,
    });

    return c.json(
      {
        turnId: newTurnId,
        groupId: prep.groupId,
        nextVersion: prep.nextVersion,
        ...(prep.discardedAfterIds.length > 0 ? { discardedAfterIds: prep.discardedAfterIds } : {}),
      },
      202,
    );
  });

  app.post("/api/v1/chat/messages/:id/version", async (c) => {
    const id = c.req.param("id");
    if (!VALID_ULID_OR_ID_RE.test(id)) {
      return c.json({ error: { code: "INVALID_ID", message: "非法消息 ID" } }, 400);
    }
    let body: { version?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const version =
      typeof body.version === "number" && Number.isInteger(body.version) && body.version >= 1
        ? body.version
        : null;
    if (version === null) {
      return c.json({ error: { code: "INVALID_VERSION_TARGET", message: "version 必须为正整数" } }, 400);
    }
    const cfg = deps.getConfig();
    if ((cfg.door.state as string) === "departed") {
      return c.json(
        { error: { code: "RELATIONSHIP_DEPARTED", message: "Psyber 已正式告别，本档案已转为只读纪念态。" } },
        410,
      );
    }
    if (activeAborts.size > 0) {
      return c.json(
        { error: { code: "TURN_IN_PROGRESS", message: "当前已有正在生成的回复，请稍后再切换版本" } },
        409,
      );
    }
    const res = deps.events.switchVersion(id, version, {
      activeSessionId: deps.getActiveSessionId(),
    });
    if (!res.ok) {
      const status = res.code === "NOT_FOUND" ? 404 : 409;
      return c.json({ error: { code: res.code, message: res.error } }, status);
    }
    const contextUsage = deps.engine?.syncContextUsageFromStore();
    const activatedItem = toTimelineItem(res.activated, deps.events);
    deps.sse?.emit("message.updated", {
      action: "version",
      groupId: res.groupId,
      message: activatedItem,
    });
    return c.json({
      activated: activatedItem,
      groupId: res.groupId,
      ...(contextUsage ? { contextUsage } : {}),
    });
  });

  app.post("/api/v1/shares/:id/open", (c) => {
    const id = c.req.param("id");
    if (!VALID_ULID_OR_ID_RE.test(id)) {
      return c.json({ error: { code: "INVALID_ID", message: "非法分享卡 ID" } }, 400);
    }
    const res = deps.events.openShare(id);
    if (!res.ok) {
      return c.json({ error: { code: "NOT_FOUND", message: res.error } }, 404);
    }
    if (res.firstOpen) {
      deps.sse?.emit("share.opened", {
        shareId: res.shareId,
        openedAt: res.openedAt,
      });
    }
    return c.json({
      ok: true,
      shareId: res.shareId,
      openedAt: res.openedAt,
      firstOpen: res.firstOpen,
    });
  });

  app.post("/api/v1/door-notes/:id/open", (c) => {
    const id = c.req.param("id");
    if (!VALID_ULID_OR_ID_RE.test(id)) {
      return c.json({ error: { code: "INVALID_ID", message: "非法门缝纸条 ID" } }, 400);
    }
    const res = deps.events.openDoorNote(id);
    if (!res.ok) {
      return c.json({ error: { code: "NOT_FOUND", message: res.error } }, 404);
    }
    if (res.firstOpen) {
      deps.sse?.emit("door_note.opened", {
        id: res.id,
        openedAt: res.openedAt,
      });
    }
    return c.json({
      ok: true,
      id: res.id,
      openedAt: res.openedAt,
      firstOpen: res.firstOpen,
    });
  });

  app.post("/api/v1/turns/:turnId/approval", async (c) => {
    const turnId = c.req.param("turnId");
    if (!VALID_ULID_OR_ID_RE.test(turnId)) {
      return c.json({ error: { code: "INVALID_ID", message: "非法 turnId" } }, 400);
    }
    let body: { approvalId?: string; decision?: string; scope?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const approvalId = typeof body.approvalId === "string" ? body.approvalId.trim() : "";
    const decision = body.decision === "allow" || body.decision === "deny" ? body.decision : null;
    const scope = body.scope === "session" ? "session" : "once";
    if (!approvalId || !decision) {
      return c.json(
        { error: { code: "INVALID_APPROVAL", message: "缺少合法 approvalId 或 decision(allow/deny)" } },
        400,
      );
    }
    const entry = pendingApprovals.get(approvalId);
    if (!entry || entry.turnId !== turnId) {
      return c.json(
        { error: { code: "APPROVAL_ALREADY_RESOLVED", message: "该审批已处理或已超时" } },
        409,
      );
    }
    if (decision === "allow" && scope === "session") {
      getSessionApprovedTools().add(entry.toolName);
    }
    deps.sse?.emit("turn.approval_resolved", {
      approvalId,
      turnId,
      decision,
      scope,
    });
    entry.resolve({ decision, scope });
    return c.json({ ok: true, approvalId, decision });
  });

  app.post("/api/v1/turns/:turnId/ask-user", async (c) => {
    const turnId = c.req.param("turnId");
    if (!VALID_ULID_OR_ID_RE.test(turnId)) {
      return c.json({ error: { code: "INVALID_ID", message: "非法 turnId" } }, 400);
    }
    let body: {
      askId?: unknown;
      action?: unknown;
      selectedOptions?: unknown;
      text?: unknown;
      reason?: unknown;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const askId = typeof body.askId === "string" ? body.askId.trim() : "";
    const action = body.action === "submit" || body.action === "cancel" ? body.action : null;
    if (!askId || !action) {
      return c.json(
        { error: { code: "INVALID_ASK_USER", message: "缺少合法 askId 或 action(submit/cancel)" } },
        400,
      );
    }
    const entry = pendingAskUsers.get(askId);
    if (!entry || entry.turnId !== turnId) {
      return c.json(
        { error: { code: "ASK_USER_ALREADY_RESOLVED", message: "该互动请求已处理或已超时" } },
        409,
      );
    }
    let selectedOptions: string[] | undefined;
    if (body.selectedOptions !== undefined && body.selectedOptions !== null) {
      if (!Array.isArray(body.selectedOptions) || body.selectedOptions.length > MAX_ASK_USER_OPTIONS) {
        return c.json(
          { error: { code: "INVALID_ASK_USER", message: `selectedOptions 须为数组且最多 ${MAX_ASK_USER_OPTIONS} 项` } },
          400,
        );
      }
      const cleaned: string[] = [];
      for (const item of body.selectedOptions) {
        if (typeof item !== "string") {
          return c.json(
            { error: { code: "INVALID_ASK_USER", message: "selectedOptions 元素须为字符串" } },
            400,
          );
        }
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (trimmed.length > MAX_ASK_USER_OPTION_ID_CHARS) {
          return c.json(
            { error: { code: "INVALID_ASK_USER", message: `selectedOptions 单项长度不可超过 ${MAX_ASK_USER_OPTION_ID_CHARS} 字符` } },
            400,
          );
        }
        cleaned.push(trimmed);
      }
      if (cleaned.length > 0 && action === "submit" && !entry.sensitive) {
        selectedOptions = cleaned;
      }
    }
    let text: string | undefined;
    if (body.text !== undefined && body.text !== null) {
      if (typeof body.text !== "string") {
        return c.json(
          { error: { code: "INVALID_ASK_USER", message: "text 须为字符串" } },
          400,
        );
      }
      if (body.text.length > MAX_ASK_USER_TEXT_CHARS) {
        return c.json(
          { error: { code: "INVALID_ASK_USER", message: `text 长度不可超过 ${MAX_ASK_USER_TEXT_CHARS} 字符` } },
          400,
        );
      }
      if (action === "submit") {
        text = body.text;
      }
    }
    if (action === "submit" && entry.sensitive && (typeof text !== "string" || text.length === 0)) {
      return c.json(
        { error: { code: "INVALID_ASK_USER", message: "安全盲填提交内容不能为空" } },
        400,
      );
    }
    let reason: string | undefined;
    if (body.reason !== undefined && body.reason !== null) {
      if (typeof body.reason !== "string") {
        return c.json(
          { error: { code: "INVALID_ASK_USER", message: "reason 须为字符串" } },
          400,
        );
      }
      const trimmedReason = body.reason.trim();
      if (trimmedReason.length > MAX_ASK_USER_REASON_CHARS) {
        return c.json(
          { error: { code: "INVALID_ASK_USER", message: `reason 长度不可超过 ${MAX_ASK_USER_REASON_CHARS} 字符` } },
          400,
        );
      }
      if (trimmedReason) {
        reason = trimmedReason;
      }
    }
    // 严禁在 SSE 事件中回显 text 或 selectedOptions，确保安全盲填内容绝不进入 SSE 广播与回放缓冲
    deps.sse?.emit("turn.ask_user_resolved", {
      askId,
      turnId,
      action,
    });
    entry.resolve({
      action,
      ...(selectedOptions && selectedOptions.length > 0 ? { selectedOptions } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(reason ? { reason } : {}),
    });
    return c.json({ ok: true, askId, action });
  });

  app.post("/api/v1/turns/:turnId/abort", (c) => {
    const turnId = c.req.param("turnId");
    if (!VALID_ULID_OR_ID_RE.test(turnId)) {
      return c.json({ error: { code: "INVALID_ID", message: "非法 turnId" } }, 400);
    }
    const ac = activeAborts.get(turnId);
    if (ac) {
      ac.abort();
      return c.json({ ok: true, turnId, aborted: true });
    }
    return c.json({ ok: true, turnId, aborted: false });
  });

  app.get("/api/v1/turns/:turnId/recall", (c) => {
    const turnId = c.req.param("turnId");
    if (!VALID_ULID_OR_ID_RE.test(turnId)) {
      return c.json({ error: { code: "INVALID_ID", message: "非法 turnId" } }, 400);
    }
    if (!deps.db) {
      return c.json({ turnId, items: [], log: null });
    }
    return c.json({
      turnId,
      items: getTurnRecallTraces(deps.db, turnId, {
        dataDir: deps.dataDir,
        timeZone: deps.getConfig().timezone,
      }),
      log: getTurnRecallLog(deps.db, turnId),
    });
  });

  app.post("/api/v1/recall/feedback", async (c) => {
    if (!deps.db) {
      return c.json({ error: { code: "NOT_READY", message: "数据库未就绪" } }, 503);
    }
    let body: { turnId?: string; cardPath?: string; verdict?: string; note?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    if (!body.turnId || !body.verdict || !["useful", "noisy", "missed"].includes(body.verdict)) {
      return c.json({ error: { code: "INVALID_FEEDBACK", message: "缺少合法 turnId 或 verdict" } }, 400);
    }
    if ((body.verdict === "useful" || body.verdict === "noisy") && !body.cardPath) {
      return c.json({ error: { code: "MISSING_CARD_PATH", message: "useful/noisy 标注必填 cardPath" } }, 400);
    }
    if (body.cardPath !== undefined) {
      const cp = typeof body.cardPath === "string" ? body.cardPath.trim() : "";
      const badCardPath =
        typeof body.cardPath !== "string" ||
        (cp.length > 0 &&
          (cp.includes("\0") ||
            cp.includes("\\") ||
            path.isAbsolute(cp) ||
            cp.split("/").some((seg) => seg === "..")));
      if (badCardPath) {
        return c.json({ error: { code: "INVALID_CARD_PATH", message: "非法的 cardPath" } }, 400);
      }
    }
    const id = saveRecallFeedback(deps.db, {
      turnId: body.turnId,
      cardPath: body.cardPath,
      verdict: body.verdict as "useful" | "noisy" | "missed",
      note: body.note,
      nowMs: deps.clock.now(),
      dataDir: deps.dataDir,
      logger: deps.logger,
    });
    return c.json({ id, ok: true });
  });

  app.get("/api/v1/recall/mistakes", (c) => {
    if (!deps.db) {
      return c.json({ items: [] });
    }
    const rawLimit = Number(c.req.query("limit") ?? "50");
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 50;
    return c.json({
      items: listRecallMistakes(deps.db, limit),
    });
  });

  app.get("/api/v1/stream", (c) => {
    const rawLastEventId = c.req.query("lastEventId") ?? c.req.header("last-event-id") ?? "";
    const parsedLastId = /^\d+$/.test(rawLastEventId.trim()) ? Number(rawLastEventId.trim()) : null;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (chunk: string) => {
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            // 连接已关闭
          }
        };

        const foreground = c.req.query("foreground") !== "false";
        const deviceId = requestDeviceIds.get(c.req.raw);
        let replayedMaxId = parsedLastId ?? 0;
        const replay = deps.sse && parsedLastId !== null ? deps.sse.replaySince(parsedLastId) : null;
        if (replay) {
          replayedMaxId = replay.latestStreamSeq;
        }
        let closed = false;
        let timer: ReturnType<typeof setInterval> | null = null;
        let unsubscribe: (() => void) | undefined;
        const closeStream = () => {
          if (closed) return;
          closed = true;
          if (timer !== null) {
            clearInterval(timer);
            timer = null;
          }
          unsubscribe?.();
          try {
            controller.close();
          } catch {
            // 已关闭
          }
        };
        // 先建立订阅再同步回放，避免订阅间隙漏帧（超过 replayedMaxId 的新帧才放行）
        unsubscribe = deps.sse?.subscribe(
          (frame) => {
            if (frame.id !== undefined && frame.id <= replayedMaxId) {
              return;
            }
            send(formatSseFrame(frame));
          },
          { foreground, deviceId, onClose: closeStream },
        );

        send(formatSseFrame({ event: "ping", data: { ts: deps.clock.now() } }));
        if (replay?.resetReason) {
          send(
            formatSseFrame({
              event: "sync.reset",
              data: {
                reason: replay.resetReason,
                latestStreamSeq: replay.latestStreamSeq,
              },
            }),
          );
        } else if (replay) {
          for (const frame of replay.frames) {
            send(formatSseFrame(frame));
          }
        }

        timer = setInterval(() => {
          send(formatSseFrame({ event: "ping", data: { ts: deps.clock.now() } }));
        }, 25_000);

        c.req.raw.signal.addEventListener("abort", closeStream);
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    });
  });

  // Ring 1.5 内置活动插件路由（观影伴看 cinema，支持本地 HTTP /pull 桥接与手动 frame 上报）
  if (deps.cinema) {
    const cinema = deps.cinema;

    app.get("/api/v1/activities", async (c) => {
      const probe = c.req.query("probe") !== "0";
      const activeSession =
        cinema.getActiveSession() ??
        deps.reading?.getActiveSession() ??
        cinema.getAnyActiveSession() ??
        null;
      const bridge = probe ? await cinema.probeBridgeStatus() : undefined;
      return c.json({
        activeSession,
        spaces: [],
        cinemaProposals: cinema.listProposals(),
        ...(bridge ? { cinema: bridge } : {}),
      });
    });

    registerCinemaRoutes(app, {
      cinema,
      clock: deps.clock,
      getConfig: deps.getConfig,
      dataDir: deps.dataDir,
      media: deps.media,
      hub: deps.hub,
      fetchImpl: deps.fetchImpl,
    });

    // ── 书房「一起读」伴读活动子路由（Spec 07 §7.3） ──
    if (deps.reading) {
      const reading = deps.reading;

      app.post("/api/v1/activities/reading/start", async (c) => {
        if (deps.getConfig().door.state === "departed") {
          return c.json(
            { error: { code: "RELATIONSHIP_DEPARTED", message: "Psyber 已正式告别，本档案已转为只读纪念态。" } },
            410,
          );
        }
        let body: { itemId?: unknown; chapterIndex?: unknown; paraIndex?: unknown } = {};
        try {
          const text = await c.req.text();
          if (text.trim()) body = JSON.parse(text) as typeof body;
        } catch {
          return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
        }
        const itemId = typeof body.itemId === "string" ? body.itemId.trim() : "";
        if (!itemId) {
          return c.json({ error: { code: "INVALID_ARGUMENT", message: "请提供 itemId" } }, 400);
        }
        try {
          const session = reading.start({
            itemId,
            chapterIndex: typeof body.chapterIndex === "number" ? body.chapterIndex : undefined,
            paraIndex: typeof body.paraIndex === "number" ? body.paraIndex : undefined,
          });
          return c.json({ ok: true, session });
        } catch (err) {
          if (err instanceof HubError) {
            return c.json({ error: { code: err.code, message: err.message } }, err.status);
          }
          return c.json(
            { error: { code: "READING_ERROR", message: err instanceof Error ? err.message : "开启一起读失败" } },
            500,
          );
        }
      });

      app.post("/api/v1/activities/reading/viewport", async (c) => {
        let body: {
          itemId?: unknown;
          chapterIndex?: unknown;
          paraIndex?: unknown;
          syncProgress?: unknown;
        } = {};
        try {
          const text = await c.req.text();
          if (text.trim()) body = JSON.parse(text) as typeof body;
        } catch {
          return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
        }
        const itemId = typeof body.itemId === "string" ? body.itemId.trim() : "";
        if (
          !itemId ||
          typeof body.chapterIndex !== "number" ||
          !Number.isFinite(body.chapterIndex) ||
          typeof body.paraIndex !== "number" ||
          !Number.isFinite(body.paraIndex)
        ) {
          return c.json(
            { error: { code: "INVALID_ARGUMENT", message: "请提供 itemId、chapterIndex 与 paraIndex" } },
            400,
          );
        }
        try {
          const session = reading.updateViewport({
            itemId,
            chapterIndex: body.chapterIndex,
            paraIndex: body.paraIndex,
            syncProgress: typeof body.syncProgress === "boolean" ? body.syncProgress : true,
          });
          return c.json({ ok: true, session });
        } catch (err) {
          if (err instanceof HubError) {
            return c.json({ error: { code: err.code, message: err.message } }, err.status);
          }
          return c.json(
            { error: { code: "READING_ERROR", message: err instanceof Error ? err.message : "同步阅读视口失败" } },
            500,
          );
        }
      });

      app.post("/api/v1/activities/reading/end", (c) => {
        const res = reading.end();
        return c.json({ ok: true, ended: res.ended, session: res.session });
      });
    }
  }

  if (deps.music) {
    registerMusicRoutes(app, deps.music);
  }
  app.get("/api/v1/space/unseen", async (c) => {
    const deskPaths = deps.space ? await deps.space.getDeskUnseenPaths() : [];
    const hubUnseen =
      deps.hub && deps.hub.isEnabled()
        ? deps.hub.getUnseenSummary()
        : { itemIds: [], bookUnseen: 0, musicUnseen: 0, screenUnseen: 0 };
    const pendingHandovers = deps.music ? deps.music.countPendingHandovers() : 0;
    return c.json({
      deskCount: deskPaths.length,
      hubCount: hubUnseen.itemIds.length,
      bookUnseen: hubUnseen.bookUnseen,
      musicUnseen: hubUnseen.musicUnseen + pendingHandovers,
      screenUnseen: hubUnseen.screenUnseen,
      deskPaths,
      hubItemIds: hubUnseen.itemIds,
    });
  });

  if (deps.hub) {
    registerHubRoutes(app, deps.hub);
  }
  if (deps.space) {
    registerSpaceRoutes(app, {
      space: deps.space,
      events: deps.events,
      clock: deps.clock,
      sse: deps.sse,
      getConfig: deps.getConfig,
      getActiveSessionId: deps.getActiveSessionId,
      sendUserShareMessage: async ({
        userShare,
        message,
        clientMessageId,
      }: {
        userShare: UserSharePayload;
        message?: string;
        clientMessageId?: string;
      }) => {
        if (deps.getConfig().memoryMcp?.enabled) {
          return {
            ok: false as const,
            status: 409 as const,
            code: "MCP_ACTIVE",
            message: "当前已开启对外记忆 MCP（出差模式），请先关闭后再递出分享卡。",
          };
        }
        await deps.ensureCoolingOffFresh?.();
        const doorState: string = deps.getConfig().door.state;
        if (doorState === "departed") {
          return {
            ok: false as const,
            status: 410 as const,
            code: "RELATIONSHIP_DEPARTED",
            message: "Psyber 已正式告别，当前档案为只读纪念态。",
          };
        }
        const deliverAsDoorNote = doorState === "closed" || doorState === "cooling_off";
        const dndCheck = !deliverAsDoorNote ? deps.checkResidentDnd?.({ urgent: false }) : undefined;
        const deferredByDnd = Boolean(dndCheck?.blocked);
        const kind = deliverAsDoorNote ? "door_note" : "chat";
        const turnId = deliverAsDoorNote || deferredByDnd ? null : ulid(deps.clock.now());
        const content = (message ?? "").trim();
        const activeActivity = deps.cinema?.getActiveCoWatchSession() ?? null;
        const { event, deduplicated } = deps.events.append({
          sessionId: deps.getActiveSessionId(),
          turnId,
          clientMessageId: clientMessageId ?? null,
          role: "user",
          kind,
          activity: activeActivity?.slug ?? null,
          content,
          metadata: { userShare },
        });
        const timelineItem = toTimelineItem(event, deps.events);
        if (!deduplicated) {
          deps.onUserMessagePersisted?.();
          deps.sse?.emit("message.created", { message: timelineItem });
          if (deferredByDnd) {
            deps.onDndMessageDeferred?.(event.id);
          } else if (!deliverAsDoorNote && deps.engine && event.turnId) {
            for (const entry of retryOrigins.values()) {
              entry.checkpoint = undefined;
            }
            retryOrigins.set(event.turnId, { userEventId: event.id, activityHint: activeActivity?.slug });
            dispatchChatTurn({
              turnId: event.turnId,
              userEvent: event,
              liveUserText: event.content,
              activityHint: activeActivity?.slug,
            });
          }
        }
        return {
          ok: true as const,
          eventId: event.id,
          turnId: event.turnId,
          kind,
          ...(deferredByDnd ? { deferredByDnd: true } : {}),
        };
      },
    });
  }

  if (deps.dataDir && deps.db && deps.memoryIndex && deps.memoryTools) {
    const gitMutex = deps.memoryGitMutex ?? new AsyncMutex();
    const replayRunner = new McpReplayRunner({
      db: deps.db,
      dataDir: deps.dataDir,
      promptsDir: deps.promptsDir ?? path.resolve(import.meta.dir, "../../../prompts"),
      clock: deps.clock,
      events: deps.events,
      memoryIndex: deps.memoryIndex,
      decisionClient: deps.decisionClient,
      embedding: deps.embedding,
      gitMutex,
      getConfig: deps.getConfig,
    });
    registerMemoryMcpRoutes(app, {
      version: deps.version,
      dataDir: deps.dataDir,
      db: deps.db,
      clock: deps.clock,
      getConfig: deps.getConfig,
      memoryIndex: deps.memoryIndex,
      memoryTools: deps.memoryTools,
      embedding: deps.embedding,
      gitMutex,
      replayRunner,
      getClientIp: deps.getClientIp,
      allowedOrigins: deps.allowedOrigins,
      onTokenUsed: async () => {
        if (deps.dataDir) {
          await saveConfig(deps.dataDir, deps.getConfig());
        }
      },
    });
  }

  if (deps.worldWebcam) {
    const webcams = deps.worldWebcam;

    app.get("/api/v1/webcams/window", async (c) => {
      const state = await webcams.getState();
      return c.json(state);
    });

    app.post("/api/v1/webcams/window/open", async (c) => {
      let body: {
        webcamId?: unknown;
        country?: unknown;
        category?: unknown;
        near?: unknown;
      } = {};
      try {
        const raw = await c.req.text();
        if (raw.trim()) {
          const parsed: unknown = JSON.parse(raw);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return c.json({ error: { code: "INVALID_JSON", message: "请求体必须为 JSON 对象" } }, 400);
          }
          body = parsed as typeof body;
        }
      } catch {
        return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
      }

      const res = await webcams.openWindow({
        webcamId: typeof body.webcamId === "string" ? body.webcamId : undefined,
        country: typeof body.country === "string" ? body.country : undefined,
        category: typeof body.category === "string" ? body.category : undefined,
        near: body.near as { lat: number; lng: number; radiusKm?: number } | undefined,
        openedBy: "user",
        signal: c.req.raw.signal,
      });
      if (!res.ok) {
        return c.json(
          { error: { code: res.code, message: res.error } },
          res.status as 400 | 401 | 404 | 409 | 429 | 502,
        );
      }
      return c.json({ ok: true, window: res.window, favorites: res.favorites });
    });

    app.get("/api/v1/webcams/:id/image", async (c) => {
      const id = c.req.param("id");
      const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
      const res = await webcams.fetchWebcamImage(id, {
        refresh,
        signal: c.req.raw.signal,
      });
      if (!res.ok) {
        return c.json(
          { error: { code: res.code, message: res.error } },
          res.status as 400 | 401 | 404 | 409 | 429 | 502,
        );
      }
      return new Response(new Uint8Array(res.bytes), {
        status: 200,
        headers: {
          "content-type": res.mimeType,
          "x-content-type-options": "nosniff",
          "cache-control": refresh ? "no-store" : "private, max-age=60",
        },
      });
    });

    app.post("/api/v1/webcams/:id/snapshot", async (c) => {
      const id = c.req.param("id");
      const res = await webcams.snapshotToMedia(id, { signal: c.req.raw.signal });
      if (!res.ok) {
        return c.json(
          { error: { code: res.code, message: res.error } },
          res.status as 400 | 401 | 404 | 409 | 429 | 502 | 503,
        );
      }
      return c.json({
        ok: true,
        mediaHash: res.mediaHash,
        mimeType: res.mimeType,
        window: res.window,
      });
    });

    app.post("/api/v1/webcams/favorites", async (c) => {
      let body: { webcamId?: unknown; title?: unknown; location?: unknown; detailUrl?: unknown };
      try {
        const parsed: unknown = await c.req.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return c.json({ error: { code: "INVALID_JSON", message: "请求体必须为 JSON 对象" } }, 400);
        }
        body = parsed as typeof body;
      } catch {
        return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
      }
      const webcamId = typeof body.webcamId === "string" ? body.webcamId.trim() : "";
      if (!webcamId) {
        return c.json({ error: { code: "INVALID_ARGUMENT", message: "请提供 webcamId" } }, 400);
      }
      const res = await webcams.addFavorite({
        webcamId,
        title: typeof body.title === "string" ? body.title : undefined,
        location: typeof body.location === "string" ? body.location : undefined,
        detailUrl: typeof body.detailUrl === "string" ? body.detailUrl : undefined,
      });
      if (!res.ok) {
        return c.json({ error: { code: "INVALID_ARGUMENT", message: res.error } }, 400);
      }
      return c.json({ ok: true, favorites: res.favorites });
    });

    app.delete("/api/v1/webcams/favorites/:id", async (c) => {
      const id = c.req.param("id");
      const favorites = await webcams.removeFavorite(id);
      return c.json({ ok: true, favorites });
    });
  }

  return app;
}
