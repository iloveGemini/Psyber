import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Hono } from "hono";
import {
  BackupError,
  createEncryptedCoreSnapshotBytes,
  getCloudBackupStatus,
  getDefaultIcloudBackupDir,
  isPathInsideDir,
  isTargetInsideDataDir,
  MAX_BACKUP_UPLOAD_BYTES,
  MIN_BACKUP_PASSPHRASE_LENGTH,
  performCloudBackup,
  resolveCloudBackupRootDir,
  stageEncryptedSnapshotRestore,
} from "../core/backup.ts";
import {
  DEFAULT_CIRCADIAN_CONFIG,
  DEFAULT_DIAGNOSTICS_CONFIG,
  DEFAULT_NOTIFICATIONS_CONFIG,
  DEFAULT_RECALL_CONFIG,
  MAX_INLINE_VIDEO_DURATION_LIMIT_SEC,
  MIN_INLINE_VIDEO_DURATION_SEC,
  isNeteaseAudioQuality,
  NETEASE_AUDIO_QUALITIES,
  mergeBackupConfig,
  mergeCinemaConfig,
  mergeCircadianConfig,
  mergeDiagnosticsConfig,
  mergeHubConfig,
  mergeMemoryMcpConfig,
  mergeMusicConfig,
  mergePerceptionConfig,
  mergePulseConfig,
  mergeMediaCleanupConfig,
  mergeRadarConfig,
  mergeRecallConfig,
  mergeReviewConfig,
  mergeWebSearchConfig,
  saveConfig,
  type BackupConfig,
  type BashToolConfig,
  type CinemaConfig,
  type CircadianConfig,
  type DiagnosticsConfig,
  type HubConfig,
  type LlmConfig,
  type McpServerConfig,
  type MediaCleanupConfig,
  type MemoryMcpAccessMode,
  type MemoryMcpConfig,
  type ModelMetadataOverride,
  type MusicConfig,
  type NotificationsConfig,
  type PerceptionConfig,
  type PsyberConfig,
  type PulseConfig,
  type RadarConfig,
  type RecallConfig,
  type ReviewConfig,
  type WebSearchConfig,
} from "../core/config.ts";
import { readPulseDebugView } from "../mood/pulse.ts";
import { PerceptionError, type PerceptionLedgerScope } from "../perception/types.ts";
import { loadCredentials, saveCredentials, type StoredCredentials } from "../core/credentials.ts";
import { MAX_MEDIA_UPLOAD_BYTES, MediaStore } from "../core/media.ts";
import { redactSecrets } from "../core/redact.ts";
import {
  buildBashPolicy,
  DEFAULT_BASH_MAX_OUTPUT_CHARS,
  DEFAULT_BASH_TIMEOUT_MS,
  expandHomePath,
  findProtectedPathHit,
  MAX_BASH_TIMEOUT_MS,
  MIN_BASH_TIMEOUT_MS,
  resolveRealPathSafe,
} from "../extensions/bash.ts";
import { MCP_PRESETS, validateMcpServers } from "../extensions/mcp.ts";
import {
  isOfficialOAuthKind,
  OFFICIAL_OAUTH_PROVIDERS,
  OAuthSessionManager,
} from "../llm/oauth.ts";
import type { ProbeTargetModality } from "../llm/probe.ts";
import {
  discoverProviderModels,
  resolveEffectiveThinkingLevel,
  testModelConnection,
} from "../llm/router.ts";
import {
  applyGenesisMemory,
  readIdentityProfile,
  type IdentityProfile,
} from "../memory/genesis.ts";
import { LESSON_MOOD_VALUES, LESSON_SITUATION_VALUES } from "../memory/lesson_slots.ts";
import type { AppDeps } from "./app.ts";
import { hashBearerToken } from "./app.ts";
import { buildPairQrPayload, issueMemoryMcpToken, normalizeClientIp } from "./pairing.ts";

const HH_MM_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function sanitizeSettings(
  cfg: PsyberConfig,
  creds: StoredCredentials,
  deps: AppDeps,
  identity?: IdentityProfile,
) {
  const providers: Record<
    string,
    {
      kind: string;
      authMode: string;
      baseUrl?: string;
      vertexProject?: string;
      vertexLocation?: string;
      models?: string[];
      modelOverrides?: Record<string, ModelMetadataOverride>;
      authStatus: "configured" | "unset";
    }
  > = {};
  if (cfg.llm?.providers) {
    for (const [id, p] of Object.entries(cfg.llm.providers)) {
      const isConfigured =
        p.authMode === "oauth"
          ? Boolean(creds.oauth?.[id]?.access)
          : Boolean(creds.apiKeys[id]) ||
            (p.kind === "google-vertex" &&
              Boolean(p.vertexProject?.trim() && p.vertexLocation?.trim()));
      providers[id] = {
        kind: p.kind,
        authMode: p.authMode,
        ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
        ...(p.vertexProject ? { vertexProject: p.vertexProject } : {}),
        ...(p.vertexLocation ? { vertexLocation: p.vertexLocation } : {}),
        ...(Array.isArray(p.models) && p.models.length > 0 ? { models: p.models } : {}),
        ...(p.modelOverrides && Object.keys(p.modelOverrides).length > 0
          ? { modelOverrides: p.modelOverrides }
          : {}),
        authStatus: isConfigured ? "configured" : "unset",
      };
    }
  }

  const mcpServers = deps.mcp
    ? deps.mcp.getStatusList()
    : (cfg.mcpServers ?? []).map((s) => ({
        id: s.id,
        enabled: s.enabled,
        transport: s.transport,
        ...(s.description ? { description: s.description } : {}),
        ...(s.command ? { command: s.command } : {}),
        ...(s.args ? { args: s.args } : {}),
        ...(s.url ? { url: s.url } : {}),
        trustLevel: s.trustLevel ?? "confirm",
        ...(s.autoAllowTools ? { autoAllowTools: s.autoAllowTools } : {}),
        timeoutMs: s.timeoutMs ?? 30_000,
        status: s.enabled ? "degraded" : "disabled",
        toolCount: 0,
        tools: [],
      }));

  const catalogStatus = deps.modelCatalog?.getStatus();
  const effectiveLevel = resolveEffectiveThinkingLevel(cfg);
    const rawMemoryMcp = mergeMemoryMcpConfig(cfg.memoryMcp);
    const memoryMcp = {
      enabled: rawMemoryMcp.enabled,
      accessMode: rawMemoryMcp.accessMode,
      allowRemote: rawMemoryMcp.allowRemote,
      protectCoreFiles: rawMemoryMcp.protectCoreFiles,
      maxOutputChars: rawMemoryMcp.maxOutputChars,
      disabledTools: rawMemoryMcp.disabledTools,
      replayToolsEnabled: rawMemoryMcp.replayToolsEnabled,
      tokens: rawMemoryMcp.tokens.map((t) => ({
        id: t.id,
        name: t.name,
        ...(t.accessMode ? { accessMode: t.accessMode } : {}),
        createdAt: t.createdAt,
        ...(t.lastUsedAt !== undefined ? { lastUsedAt: t.lastUsedAt } : {}),
      })),
    };

    return {
    timezone: cfg.timezone,
    llm: {
      providers,
      slots: cfg.llm?.slots ?? {},
      thinking: {
        enabled: effectiveLevel !== "off",
        level: effectiveLevel,
        ...(cfg.llm?.thinking?.budgetTokens !== undefined
          ? { budgetTokens: cfg.llm.thinking.budgetTokens }
          : {}),
      },
      ...(cfg.llm?.contextLimits ? { contextLimits: cfg.llm.contextLimits } : {}),
      ...(cfg.llm?.maxInlineVideoDurationSec !== undefined
        ? { maxInlineVideoDurationSec: cfg.llm.maxInlineVideoDurationSec }
        : {}),
    },
    avatars: {
      ...(cfg.avatars?.userHash ? { userUrl: `/api/v1/media/${cfg.avatars.userHash}` } : {}),
      ...(cfg.avatars?.residentHash
        ? { residentUrl: `/api/v1/media/${cfg.avatars.residentHash}` }
        : {}),
    },
    ...(identity ? { identity } : {}),
    userStatus: {
      moodText: cfg.userStatus?.moodText ?? null,
      undisturbed: cfg.userStatus?.undisturbed === true,
      updatedAt: cfg.userStatus?.updatedAt ?? 0,
    },
    residentStatus: {
      moodText: cfg.residentStatus?.moodText ?? cfg.door.note ?? null,
      updatedAt: cfg.residentStatus?.updatedAt ?? 0,
    },
    recallEvalMode: Boolean(cfg.recallEvalMode),
    recallEvalNoticeResident: Boolean(cfg.recallEvalNoticeResident),
    dynamicStyleAnchor: Boolean(cfg.dynamicStyleAnchor),
    persistSessionBaseline: cfg.persistSessionBaseline !== false,
    serviceDevice: cfg.serviceDevice ?? "",
    userPrompt: cfg.userPrompt ?? "",
    userPromptUpdatedAt: cfg.userPromptUpdatedAt ?? null,
    userPromptHistory: deps.events.listSentUserPromptHistory(),
    circadian: mergeCircadianConfig(cfg.circadian),
    pulse: mergePulseConfig(cfg.pulse),
    ...(deps.getResidentScheduleView ? { residentSchedule: deps.getResidentScheduleView() } : {}),
    notifications: {
      ...(cfg.notifications ?? DEFAULT_NOTIFICATIONS_CONFIG),
      hasBarkKey: Boolean(
        creds.channelTokens[cfg.notifications?.bark?.deviceKeyRef || "bark_device_key"],
      ),
      hasNtfyToken: Boolean(
        cfg.notifications?.ntfy?.credentialKey &&
          creds.channelTokens[cfg.notifications.ntfy.credentialKey],
      ),
    },
    recall: mergeRecallConfig(cfg.recall),
    radar: mergeRadarConfig(cfg.radar),
    review: mergeReviewConfig(cfg.review),
    diagnostics: mergeDiagnosticsConfig(cfg.diagnostics),
    mediaCleanup: mergeMediaCleanupConfig(cfg.mediaCleanup),
    backup: {
      ...mergeBackupConfig(cfg.backup),
      passphraseConfigured: Boolean(creds.backupPassphrase?.trim()),
      defaultIcloudDir: getDefaultIcloudBackupDir(),
    },
    bash: {
      allowedDirs: cfg.bash?.allowedDirs ?? [],
      timeoutMs: cfg.bash?.timeoutMs ?? DEFAULT_BASH_TIMEOUT_MS,
      maxOutputChars: cfg.bash?.maxOutputChars ?? DEFAULT_BASH_MAX_OUTPUT_CHARS,
      ...(deps.dataDir ? { deskDir: path.join(deps.dataDir, "desk") } : {}),
    },
    webSearch: {
      ...mergeWebSearchConfig(cfg.webSearch),
      tavilyKeyConfigured: Boolean(creds.tavilyApiKey?.trim()),
    },
    worldWebcam: {
      windyKeyConfigured: Boolean(creds.windyApiKey?.trim()),
    },
    mcpServers,
    memoryMcp,
    cinema: mergeCinemaConfig(cfg.cinema),
    perception: mergePerceptionConfig(cfg.perception),
    music: mergeMusicConfig(cfg.music),
    hub: mergeHubConfig(cfg.hub),
    tools: deps.toolRegistry?.listAllTools() ?? [],
    disabledTools: cfg.disabledTools ?? [],
    system: {
      version: deps.version,
      ...(deps.dataDir
        ? {
            dataDir: deps.dataDir,
            configPath: path.join(deps.dataDir, "config.json"),
            memoryDir: path.join(deps.dataDir, "memory"),
          }
        : {}),
      ...(catalogStatus
        ? {
            catalogUpdatedAt: catalogStatus.updatedAt,
            catalogModelCount: catalogStatus.modelCount,
          }
        : {}),
    },
    devices: (cfg.auth?.devices ?? []).map((d) => ({
      deviceId: d.deviceId,
      deviceName: d.deviceName,
      platform: d.platform,
      createdAt: d.createdAt,
      lastSeenAt: d.lastSeenAt,
    })),
  };
}

function validateMemoryMcpPatch(patch: Partial<MemoryMcpConfig>): string | null {
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
    return "memoryMcp.enabled 须为布尔值";
  }
  if (
    patch.accessMode !== undefined &&
    patch.accessMode !== "read_only" &&
    patch.accessMode !== "read_write"
  ) {
    return "memoryMcp.accessMode 须为 read_only 或 read_write";
  }
  if (patch.allowRemote !== undefined && typeof patch.allowRemote !== "boolean") {
    return "memoryMcp.allowRemote 须为布尔值";
  }
  if (patch.protectCoreFiles !== undefined && typeof patch.protectCoreFiles !== "boolean") {
    return "memoryMcp.protectCoreFiles 须为布尔值";
  }
  if (patch.maxOutputChars !== undefined && !isNumInRange(patch.maxOutputChars, 1_000, 50_000)) {
    return "memoryMcp.maxOutputChars 须在 1000..50000 之间";
  }
  if (patch.disabledTools !== undefined) {
    if (!Array.isArray(patch.disabledTools) || patch.disabledTools.some((t) => typeof t !== "string")) {
      return "memoryMcp.disabledTools 须为字符串数组";
    }
  }
  if (patch.replayToolsEnabled !== undefined && typeof patch.replayToolsEnabled !== "boolean") {
    return "memoryMcp.replayToolsEnabled 须为布尔值";
  }
  if ((patch as Record<string, unknown>).tokens !== undefined) {
    return "memoryMcp.tokens 不可通过 /settings 直接覆盖，请使用 /api/v1/memory-mcp/tokens 管理令牌";
  }
  return null;
}

function validatePerceptionPatch(patch: Partial<PerceptionConfig>): string | null {
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
    return "perception.enabled 须为布尔值";
  }
  if (patch.logEnabled !== undefined && typeof patch.logEnabled !== "boolean") {
    return "perception.logEnabled 须为布尔值";
  }
  if (patch.desk !== undefined) {
    if (!patch.desk || typeof patch.desk !== "object" || Array.isArray(patch.desk)) {
      return "perception.desk 必须为对象";
    }
    if (patch.desk.enabled !== undefined && typeof patch.desk.enabled !== "boolean") {
      return "perception.desk.enabled 须为布尔值";
    }
    if (patch.desk.localFallback !== undefined && typeof patch.desk.localFallback !== "boolean") {
      return "perception.desk.localFallback 须为布尔值";
    }
    if (
      patch.desk.pollIntervalSec !== undefined &&
      !isNumInRange(patch.desk.pollIntervalSec, 15, 600)
    ) {
      return "perception.desk.pollIntervalSec 须在 15..600 秒之间";
    }
    if (
      patch.desk.idleThresholdMin !== undefined &&
      !isNumInRange(patch.desk.idleThresholdMin, 1, 60)
    ) {
      return "perception.desk.idleThresholdMin 须在 1..60 分钟之间";
    }
    if (
      patch.desk.streakGraceMin !== undefined &&
      !isNumInRange(patch.desk.streakGraceMin, 1, 60)
    ) {
      return "perception.desk.streakGraceMin 须在 1..60 分钟之间";
    }
    if (patch.desk.appCategories !== undefined) {
      if (
        !patch.desk.appCategories ||
        typeof patch.desk.appCategories !== "object" ||
        Array.isArray(patch.desk.appCategories)
      ) {
        return "perception.desk.appCategories 须为键值对象";
      }
      const entries = Object.entries(patch.desk.appCategories);
      if (entries.length > 200) {
        return "perception.desk.appCategories 最多配置 200 条映射";
      }
      const allowedCats = new Set([
        "coding",
        "meeting",
        "browser",
        "media",
        "chat",
        "writing",
        "other",
      ]);
      for (const [k, v] of entries) {
        const trimmed = k.trim();
        if (!trimmed || trimmed.length > 64 || /[\0\r\n]/.test(trimmed)) {
          return "perception.desk.appCategories 应用名须为 1..64 字符的单行字符串";
        }
        if (typeof v !== "string" || !allowedCats.has(v)) {
          return `perception.desk.appCategories 包含不支持的分类「${String(v)}」`;
        }
      }
    }
  }
  if (patch.place !== undefined) {
    if (!patch.place || typeof patch.place !== "object" || Array.isArray(patch.place)) {
      return "perception.place 必须为对象";
    }
    if (patch.place.enabled !== undefined && typeof patch.place.enabled !== "boolean") {
      return "perception.place.enabled 须为布尔值";
    }
  }
  if (patch.phone !== undefined) {
    if (!patch.phone || typeof patch.phone !== "object" || Array.isArray(patch.phone)) {
      return "perception.phone 必须为对象";
    }
    if (patch.phone.enabled !== undefined && typeof patch.phone.enabled !== "boolean") {
      return "perception.phone.enabled 须为布尔值";
    }
  }
  if (patch.weather !== undefined) {
    if (!patch.weather || typeof patch.weather !== "object" || Array.isArray(patch.weather)) {
      return "perception.weather 必须为对象";
    }
    if (patch.weather.enabled !== undefined && typeof patch.weather.enabled !== "boolean") {
      return "perception.weather.enabled 须为布尔值";
    }
    if (patch.weather.city !== undefined && typeof patch.weather.city !== "string") {
      return "perception.weather.city 须为字符串";
    }
    if (
      patch.weather.latitude !== undefined &&
      patch.weather.latitude !== null &&
      !isNumInRange(patch.weather.latitude, -90, 90)
    ) {
      return "perception.weather.latitude 须在 -90..90 之间";
    }
    if (
      patch.weather.longitude !== undefined &&
      patch.weather.longitude !== null &&
      !isNumInRange(patch.weather.longitude, -180, 180)
    ) {
      return "perception.weather.longitude 须在 -180..180 之间";
    }
    if (
      patch.weather.pollIntervalMin !== undefined &&
      !isNumInRange(patch.weather.pollIntervalMin, 15, 360)
    ) {
      return "perception.weather.pollIntervalMin 须在 15..360 分钟之间";
    }
    if (
      patch.weather.tempSwingThresholdC !== undefined &&
      !isNumInRange(patch.weather.tempSwingThresholdC, 3, 15)
    ) {
      return "perception.weather.tempSwingThresholdC 须在 3..15 ℃之间";
    }
  }
  if (patch.music !== undefined) {
    if (!patch.music || typeof patch.music !== "object" || Array.isArray(patch.music)) {
      return "perception.music 必须为对象";
    }
    if (patch.music.enabled !== undefined && typeof patch.music.enabled !== "boolean") {
      return "perception.music.enabled 须为布尔值";
    }
    if (
      patch.music.includeTrackInfo !== undefined &&
      typeof patch.music.includeTrackInfo !== "boolean"
    ) {
      return "perception.music.includeTrackInfo 须为布尔值";
    }
  }
  if (patch.routine !== undefined) {
    if (!patch.routine || typeof patch.routine !== "object" || Array.isArray(patch.routine)) {
      return "perception.routine 必须为对象";
    }
    if (patch.routine.enabled !== undefined && typeof patch.routine.enabled !== "boolean") {
      return "perception.routine.enabled 须为布尔值";
    }
  }
  if (patch.ambient !== undefined) {
    if (!patch.ambient || typeof patch.ambient !== "object" || Array.isArray(patch.ambient)) {
      return "perception.ambient 必须为对象";
    }
    if (patch.ambient.enabled !== undefined && typeof patch.ambient.enabled !== "boolean") {
      return "perception.ambient.enabled 须为布尔值";
    }
    if (
      patch.ambient.region !== undefined &&
      patch.ambient.region !== "CN" &&
      patch.ambient.region !== "NONE"
    ) {
      return "perception.ambient.region 仅支持 CN 或 NONE";
    }
    if (
      patch.ambient.autoSyncTimezone !== undefined &&
      typeof patch.ambient.autoSyncTimezone !== "boolean"
    ) {
      return "perception.ambient.autoSyncTimezone 须为布尔值";
    }
  }
  if (patch.presence !== undefined) {
    if (!patch.presence || typeof patch.presence !== "object" || Array.isArray(patch.presence)) {
      return "perception.presence 必须为对象";
    }
    if (patch.presence.enabled !== undefined && typeof patch.presence.enabled !== "boolean") {
      return "perception.presence.enabled 须为布尔值";
    }
  }
  if (patch.housePresence !== undefined) {
    if (
      !patch.housePresence ||
      typeof patch.housePresence !== "object" ||
      Array.isArray(patch.housePresence)
    ) {
      return "perception.housePresence 必须为对象";
    }
    if (
      patch.housePresence.enabled !== undefined &&
      typeof patch.housePresence.enabled !== "boolean"
    ) {
      return "perception.housePresence.enabled 须为布尔值";
    }
  }
  if (patch.calendarBusy !== undefined) {
    if (
      !patch.calendarBusy ||
      typeof patch.calendarBusy !== "object" ||
      Array.isArray(patch.calendarBusy)
    ) {
      return "perception.calendarBusy 必须为对象";
    }
    if (
      patch.calendarBusy.enabled !== undefined &&
      typeof patch.calendarBusy.enabled !== "boolean"
    ) {
      return "perception.calendarBusy.enabled 须为布尔值";
    }
  }
  if (patch.habit !== undefined) {
    if (!patch.habit || typeof patch.habit !== "object" || Array.isArray(patch.habit)) {
      return "perception.habit 必须为对象";
    }
    if (patch.habit.enabled !== undefined && typeof patch.habit.enabled !== "boolean") {
      return "perception.habit.enabled 须为布尔值";
    }
    if (
      patch.habit.workdayWindowDays !== undefined &&
      !isNumInRange(patch.habit.workdayWindowDays, 14, 45)
    ) {
      return "perception.habit.workdayWindowDays 须在 14..45 天之间";
    }
    if (
      patch.habit.offdayWindowDays !== undefined &&
      !isNumInRange(patch.habit.offdayWindowDays, 28, 90)
    ) {
      return "perception.habit.offdayWindowDays 须在 28..90 天之间";
    }
  }
  return null;
}

function validateCircadianPatch(patch: Partial<CircadianConfig>): string | null {
  if (patch.sleepStart !== undefined && (typeof patch.sleepStart !== "string" || !HH_MM_RE.test(patch.sleepStart))) {
    return "circadian.sleepStart 须为合法 HH:mm 格式";
  }
  if (patch.sleepEnd !== undefined && (typeof patch.sleepEnd !== "string" || !HH_MM_RE.test(patch.sleepEnd))) {
    return "circadian.sleepEnd 须为合法 HH:mm 格式";
  }
  for (const field of ["heartbeatIntervalMin", "proactiveMinGapMin", "proactiveCooldownMin"] as const) {
    const v = patch[field];
    if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v < 1 || v > 1440)) {
      return `circadian.${field} 须为 1..1440 之间的数字`;
    }
  }
  if (patch.proactiveEnabled !== undefined && typeof patch.proactiveEnabled !== "boolean") {
    return "circadian.proactiveEnabled 须为布尔值";
  }
  if (patch.dailyWakeBudget !== undefined) {
    if (
      typeof patch.dailyWakeBudget !== "number" ||
      !Number.isInteger(patch.dailyWakeBudget) ||
      patch.dailyWakeBudget < 0 ||
      patch.dailyWakeBudget > 48
    ) {
      return "circadian.dailyWakeBudget 须为 0..48 之间的整数";
    }
  }
  return null;
}

function validatePulsePatch(patch: Partial<PulseConfig>): string | null {
  if (
    patch.mode !== undefined &&
    patch.mode !== "off" &&
    patch.mode !== "shadow" &&
    patch.mode !== "active"
  ) {
    return "pulse.mode 须为 off、shadow 或 active";
  }
  if (patch.intervalMin !== undefined && !isNumInRange(patch.intervalMin, 5, 240)) {
    return "pulse.intervalMin 须在 5..240 分钟之间";
  }
  if (patch.minCooldownMin !== undefined && !isNumInRange(patch.minCooldownMin, 10, 1440)) {
    return "pulse.minCooldownMin 须在 10..1440 分钟之间";
  }
  if (patch.threshold !== undefined && !isNumInRange(patch.threshold, 0, 1)) {
    return "pulse.threshold 须在 0..1 之间";
  }
  if (patch.timeoutMs !== undefined && !isNumInRange(patch.timeoutMs, 500, 30_000)) {
    return "pulse.timeoutMs 须在 500..30000 毫秒之间";
  }
  if (patch.logEnabled !== undefined && typeof patch.logEnabled !== "boolean") {
    return "pulse.logEnabled 须为布尔值";
  }
  if (patch.solitude !== undefined) {
    if (!patch.solitude || typeof patch.solitude !== "object" || Array.isArray(patch.solitude)) {
      return "pulse.solitude 必须为对象";
    }
    if (patch.solitude.enabled !== undefined && typeof patch.solitude.enabled !== "boolean") {
      return "pulse.solitude.enabled 须为布尔值";
    }
    if (
      patch.solitude.dailyBudget !== undefined &&
      (!isNumInRange(patch.solitude.dailyBudget, 0, 12) ||
        !Number.isInteger(patch.solitude.dailyBudget))
    ) {
      return "pulse.solitude.dailyBudget 须为 0..12 之间的整数";
    }
    if (
      patch.solitude.minCooldownMin !== undefined &&
      !isNumInRange(patch.solitude.minCooldownMin, 30, 1440)
    ) {
      return "pulse.solitude.minCooldownMin 须在 30..1440 分钟之间";
    }
    if (
      patch.solitude.threshold !== undefined &&
      !isNumInRange(patch.solitude.threshold, 0, 1)
    ) {
      return "pulse.solitude.threshold 须在 0..1 之间";
    }
  }
  return null;
}

function isNumInRange(v: unknown, min: number, max: number): boolean {
  return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
}

function validateRecallPatch(patch: Partial<RecallConfig>): string | null {
  if (patch.charBudget !== undefined && !isNumInRange(patch.charBudget, 200, 20_000)) {
    return "recall.charBudget 须在 200..20000 之间";
  }
  if (patch.dedupWindowMin !== undefined && !isNumInRange(patch.dedupWindowMin, 0, 1440)) {
    return "recall.dedupWindowMin 须在 0..1440 之间";
  }
  if (patch.recentDailyWindowHours !== undefined && !isNumInRange(patch.recentDailyWindowHours, 1, 720)) {
    return "recall.recentDailyWindowHours 须在 1..720 之间";
  }
  if (patch.embedTimeoutMs !== undefined && !isNumInRange(patch.embedTimeoutMs, 200, 30_000)) {
    return "recall.embedTimeoutMs 须在 200..30000 之间";
  }
  if (patch.decisionTimeoutMs !== undefined && !isNumInRange(patch.decisionTimeoutMs, 200, 60_000)) {
    return "recall.decisionTimeoutMs 须在 200..60000 之间";
  }
  if (patch.queryWindowTurns !== undefined && !isNumInRange(patch.queryWindowTurns, 0, 20)) {
    return "recall.queryWindowTurns 须在 0..20 之间";
  }
  if (patch.candidatePool !== undefined && !isNumInRange(patch.candidatePool, 1, 100)) {
    return "recall.candidatePool 须在 1..100 之间";
  }
  if (patch.catalogScanMaxCards !== undefined && !isNumInRange(patch.catalogScanMaxCards, 0, 1000)) {
    return "recall.catalogScanMaxCards 须在 0..1000 之间";
  }
  for (const scoreField of ["ftsMinScore", "embedMinScore"] as const) {
    if (patch[scoreField] !== undefined && !isNumInRange(patch[scoreField], 0, 1)) {
      return `recall.${scoreField} 须在 0..1 之间`;
    }
  }
  if (patch.gate !== undefined) {
    if (!patch.gate || typeof patch.gate !== "object" || Array.isArray(patch.gate)) {
      return "recall.gate 须为对象";
    }
    if (patch.gate.enabled !== undefined && typeof patch.gate.enabled !== "boolean") {
      return "recall.gate.enabled 须为布尔值";
    }
    if (patch.gate.threshold !== undefined && !isNumInRange(patch.gate.threshold, 0, 1)) {
      return "recall.gate.threshold 须在 0..1 之间";
    }
  }
  if (patch.rerank !== undefined) {
    if (!patch.rerank || typeof patch.rerank !== "object" || Array.isArray(patch.rerank)) {
      return "recall.rerank 须为对象";
    }
    if (patch.rerank.threshold !== undefined && !isNumInRange(patch.rerank.threshold, 0, 1)) {
      return "recall.rerank.threshold 须在 0..1 之间";
    }
  }
  if (patch.multiHop !== undefined) {
    if (!patch.multiHop || typeof patch.multiHop !== "object" || Array.isArray(patch.multiHop)) {
      return "recall.multiHop 须为对象";
    }
    if (patch.multiHop.enabled !== undefined && typeof patch.multiHop.enabled !== "boolean") {
      return "recall.multiHop.enabled 须为布尔值";
    }
    if (patch.multiHop.maxNeighbors !== undefined && !isNumInRange(patch.multiHop.maxNeighbors, 1, 30)) {
      return "recall.multiHop.maxNeighbors 须在 1..30 之间";
    }
    if (patch.multiHop.sufficientThreshold !== undefined && !isNumInRange(patch.multiHop.sufficientThreshold, 0, 1)) {
      return "recall.multiHop.sufficientThreshold 须在 0..1 之间";
    }
    if (patch.multiHop.neighborThreshold !== undefined && !isNumInRange(patch.multiHop.neighborThreshold, 0, 1)) {
      return "recall.multiHop.neighborThreshold 须在 0..1 之间";
    }
    if (patch.multiHop.timeoutMs !== undefined && !isNumInRange(patch.multiHop.timeoutMs, 200, 60_000)) {
      return "recall.multiHop.timeoutMs 须在 200..60000 之间";
    }
  }
  if (patch.sensitive !== undefined) {
    if (!patch.sensitive || typeof patch.sensitive !== "object" || Array.isArray(patch.sensitive)) {
      return "recall.sensitive 须为对象";
    }
    if (
      patch.sensitive.allowExternalEmbedding !== undefined &&
      typeof patch.sensitive.allowExternalEmbedding !== "boolean"
    ) {
      return "recall.sensitive.allowExternalEmbedding 须为布尔值";
    }
    if (
      patch.sensitive.rerankThreshold !== undefined &&
      !isNumInRange(patch.sensitive.rerankThreshold, 0, 1)
    ) {
      return "recall.sensitive.rerankThreshold 须在 0..1 之间";
    }
    if (
      patch.sensitive.ftsMinScore !== undefined &&
      !isNumInRange(patch.sensitive.ftsMinScore, 0, 1)
    ) {
      return "recall.sensitive.ftsMinScore 须在 0..1 之间";
    }
  }
  if (patch.cold !== undefined) {
    if (!patch.cold || typeof patch.cold !== "object" || Array.isArray(patch.cold)) {
      return "recall.cold 须为对象";
    }
    if (patch.cold.embedMinScore !== undefined && !isNumInRange(patch.cold.embedMinScore, 0, 1)) {
      return "recall.cold.embedMinScore 须在 0..1 之间";
    }
    if (patch.cold.ftsMinScore !== undefined && !isNumInRange(patch.cold.ftsMinScore, 0, 1)) {
      return "recall.cold.ftsMinScore 须在 0..1 之间";
    }
    if (patch.cold.rerankThreshold !== undefined && !isNumInRange(patch.cold.rerankThreshold, 0, 1)) {
      return "recall.cold.rerankThreshold 须在 0..1 之间";
    }
    if (patch.cold.maxCandidates !== undefined && !isNumInRange(patch.cold.maxCandidates, 0, 20)) {
      return "recall.cold.maxCandidates 须在 0..20 之间";
    }
  }
  if (patch.lessons !== undefined) {
    if (!patch.lessons || typeof patch.lessons !== "object" || Array.isArray(patch.lessons)) {
      return "recall.lessons 须为对象";
    }
    if (
      patch.lessons.deliveryMode !== undefined &&
      patch.lessons.deliveryMode !== "hint_only" &&
      patch.lessons.deliveryMode !== "hybrid"
    ) {
      return "recall.lessons.deliveryMode 仅支持 hint_only | hybrid";
    }
    if (
      patch.lessons.directPinThreshold !== undefined &&
      !isNumInRange(patch.lessons.directPinThreshold, 0, 1)
    ) {
      return "recall.lessons.directPinThreshold 须在 0..1 之间";
    }
    if (
      patch.lessons.unreadBackoffMin !== undefined &&
      (!isNumInRange(patch.lessons.unreadBackoffMin, 0, 1440) ||
        !Number.isInteger(patch.lessons.unreadBackoffMin))
    ) {
      return "recall.lessons.unreadBackoffMin 须为 0..1440 之间的整数";
    }
    const validMoods: ReadonlySet<string> = new Set(LESSON_MOOD_VALUES);
    const validSituations: ReadonlySet<string> = new Set(LESSON_SITUATION_VALUES);
    if (patch.lessons.enabledMoods !== undefined) {
      if (
        !Array.isArray(patch.lessons.enabledMoods) ||
        !patch.lessons.enabledMoods.every(
          (v) => typeof v === "string" && validMoods.has(v.trim().toLowerCase()),
        )
      ) {
        return "recall.lessons.enabledMoods 须为合法情绪枚举数组";
      }
    }
    if (patch.lessons.enabledSituations !== undefined) {
      if (
        !Array.isArray(patch.lessons.enabledSituations) ||
        !patch.lessons.enabledSituations.every(
          (v) => typeof v === "string" && validSituations.has(v.trim().toLowerCase()),
        )
      ) {
        return "recall.lessons.enabledSituations 须为合法互动局面枚举数组";
      }
    }
  }
  if (patch.episodeFadeDays !== undefined && !isNumInRange(patch.episodeFadeDays, 0, 3650)) {
    return "recall.episodeFadeDays 须在 0..3650 之间";
  }
  return null;
}

function validateRadarPatch(patch: Partial<RadarConfig>): string | null {
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
    return "radar.enabled 须为布尔值";
  }
  const numericBounds: Array<[keyof RadarConfig, number, number]> = [
    ["maxPairsDaily", 1, 100],
    ["maxPairsWeekly", 1, 100],
    ["topKPerCard", 1, 10],
    ["minSimilarity", 0, 1],
    ["concurrency", 1, 16],
    ["timeoutMs", 500, 120_000],
    ["maxFindingsDaily", 1, 20],
    ["maxFindingsWeekly", 1, 30],
    ["favoriteMaxTotal", 0, 10_000],
    ["favoriteMaxPerFolder", 0, 5_000],
  ];
  for (const [field, min, max] of numericBounds) {
    if (patch[field] !== undefined && !isNumInRange(patch[field], min, max)) {
      return `radar.${field} 须在 ${min}..${max} 之间`;
    }
  }
  if (patch.thresholds !== undefined) {
    if (!patch.thresholds || typeof patch.thresholds !== "object" || Array.isArray(patch.thresholds)) {
      return "radar.thresholds 须为对象";
    }
    for (const k of ["redundant", "contradiction", "obsolete", "link", "promote", "merge"] as const) {
      const v = patch.thresholds[k];
      if (v !== undefined && !isNumInRange(v, 0, 1)) {
        return `radar.thresholds.${k} 须在 0..1 之间`;
      }
    }
  }
  return null;
}

function validateReviewPatch(patch: Partial<ReviewConfig>): string | null {
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
    return "review.enabled 须为布尔值";
  }
  if (patch.timeoutMs !== undefined && !isNumInRange(patch.timeoutMs, 5_000, 300_000)) {
    return "review.timeoutMs 须在 5000..300000 之间";
  }
  return null;
}

const VALID_DIAGNOSTICS_LEVELS = new Set(["debug", "info", "warn", "error"]);

function validateDiagnosticsPatch(patch: Partial<DiagnosticsConfig>): string | null {
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
    return "diagnostics.enabled 须为布尔值";
  }
  if (
    patch.fileLevel !== undefined &&
    (typeof patch.fileLevel !== "string" || !VALID_DIAGNOSTICS_LEVELS.has(patch.fileLevel))
  ) {
    return "diagnostics.fileLevel 仅支持 debug | info | warn | error";
  }
  if (
    patch.consoleLevel !== undefined &&
    (typeof patch.consoleLevel !== "string" || !VALID_DIAGNOSTICS_LEVELS.has(patch.consoleLevel))
  ) {
    return "diagnostics.consoleLevel 仅支持 debug | info | warn | error";
  }
  if (
    patch.logMaxFileMb !== undefined &&
    (!isNumInRange(patch.logMaxFileMb, 1, 20) || !Number.isInteger(patch.logMaxFileMb))
  ) {
    return "diagnostics.logMaxFileMb 须为 1..20 之间的整数（MiB）";
  }
  if (
    patch.logMaxFiles !== undefined &&
    (!isNumInRange(patch.logMaxFiles, 1, 10) || !Number.isInteger(patch.logMaxFiles))
  ) {
    return "diagnostics.logMaxFiles 须为 1..10 之间的整数";
  }
  if (
    patch.retentionDays !== undefined &&
    (!isNumInRange(patch.retentionDays, 7, 90) || !Number.isInteger(patch.retentionDays))
  ) {
    return "diagnostics.retentionDays 须为 7..90 之间的整数天";
  }
  if (
    patch.slowLockMs !== undefined &&
    (!isNumInRange(patch.slowLockMs, 200, 30_000) || !Number.isInteger(patch.slowLockMs))
  ) {
    return "diagnostics.slowLockMs 须为 200..30000 之间的整数毫秒";
  }
  if (
    patch.slowTurnMs !== undefined &&
    (!isNumInRange(patch.slowTurnMs, 3_000, 120_000) || !Number.isInteger(patch.slowTurnMs))
  ) {
    return "diagnostics.slowTurnMs 须为 3000..120000 之间的整数毫秒";
  }
  return null;
}

function validateMediaCleanupPatch(patch: Partial<MediaCleanupConfig>): string | null {
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
    return "mediaCleanup.enabled 须为布尔值";
  }
  if (
    patch.transientTtlHours !== undefined &&
    (!isNumInRange(patch.transientTtlHours, 0, 8_760) || !Number.isInteger(patch.transientTtlHours))
  ) {
    return "mediaCleanup.transientTtlHours 须为 0..8760 之间的整数小时";
  }
  if (
    patch.chatMediaTtlDays !== undefined &&
    (!isNumInRange(patch.chatMediaTtlDays, 0, 3_650) || !Number.isInteger(patch.chatMediaTtlDays))
  ) {
    return "mediaCleanup.chatMediaTtlDays 须为 0..3650 之间的整数天";
  }
  return null;
}

async function validateBackupPatch(
  patch: Partial<BackupConfig>,
  dataDir?: string,
): Promise<string | null> {
  if (patch.cloud !== undefined) {
    if (!patch.cloud || typeof patch.cloud !== "object" || Array.isArray(patch.cloud)) {
      return "backup.cloud 必须为对象";
    }
    const c = patch.cloud;
    if (c.enabled !== undefined && typeof c.enabled !== "boolean") {
      return "backup.cloud.enabled 须为布尔值";
    }
    if (c.targetDir !== undefined) {
      if (typeof c.targetDir !== "string" || /[\0\r\n]/.test(c.targetDir)) {
        return "backup.cloud.targetDir 须为合法单行路径字符串";
      }
      const trimmed = c.targetDir.trim();
      if (trimmed.length > 512) {
        return "backup.cloud.targetDir 长度不能超过 512 个字符";
      }
      if (trimmed) {
        const expanded = expandHomePath(trimmed);
        if (!path.isAbsolute(expanded)) {
          return "backup.cloud.targetDir 须为绝对路径或 ~/ 开头（留空则使用默认 iCloud 路径）";
        }
        if (dataDir && (await isTargetInsideDataDir(expanded, dataDir))) {
          return "backup.cloud.targetDir 不能位于当前数据目录内部";
        }
      }
    }
    if (
      c.keepDaily !== undefined &&
      (!isNumInRange(c.keepDaily, 1, 90) || !Number.isInteger(c.keepDaily))
    ) {
      return "backup.cloud.keepDaily 须为 1..90 之间的整数";
    }
    if (
      c.keepWeekly !== undefined &&
      (!isNumInRange(c.keepWeekly, 0, 52) || !Number.isInteger(c.keepWeekly))
    ) {
      return "backup.cloud.keepWeekly 须为 0..52 之间的整数";
    }
    for (const f of ["syncMedia", "syncStickers", "syncLibrary"] as const) {
      if (c[f] !== undefined && typeof c[f] !== "boolean") {
        return `backup.cloud.${f} 须为布尔值`;
      }
    }
  }
  return null;
}

function validateNotificationsPatch(patch: Partial<NotificationsConfig>): string | null {
  if (patch.webhook?.url !== undefined && patch.webhook.url !== "" && !isValidHttpUrl(patch.webhook.url)) {
    return "notifications.webhook.url 必须为合法的 http:// 或 https:// 地址";
  }
  if (patch.bark?.serverUrl !== undefined && patch.bark.serverUrl !== "" && !isValidHttpUrl(patch.bark.serverUrl)) {
    return "notifications.bark.serverUrl 必须为合法的 http:// 或 https:// 地址";
  }
  if (patch.ntfy?.serverUrl !== undefined && patch.ntfy.serverUrl !== "" && !isValidHttpUrl(patch.ntfy.serverUrl)) {
    return "notifications.ntfy.serverUrl 必须为合法的 http:// 或 https:// 地址";
  }
  return null;
}

const MIN_BASH_MAX_OUTPUT_CHARS = 256;
const MAX_BASH_MAX_OUTPUT_CHARS = 64_000;
const MAX_BASH_ALLOWED_DIRS = 32;

async function validateBashPatch(
  patch: Partial<BashToolConfig>,
  dataDir?: string,
): Promise<{ ok: true; value: Partial<BashToolConfig> } | { ok: false; error: string }> {
  const out: Partial<BashToolConfig> = {};
  if (patch.timeoutMs !== undefined) {
    if (
      typeof patch.timeoutMs !== "number" ||
      !Number.isFinite(patch.timeoutMs) ||
      patch.timeoutMs < MIN_BASH_TIMEOUT_MS ||
      patch.timeoutMs > MAX_BASH_TIMEOUT_MS
    ) {
      return {
        ok: false,
        error: `bash.timeoutMs 须为 ${MIN_BASH_TIMEOUT_MS}..${MAX_BASH_TIMEOUT_MS} 之间的数字`,
      };
    }
    out.timeoutMs = Math.floor(patch.timeoutMs);
  }
  if (patch.maxOutputChars !== undefined) {
    if (
      typeof patch.maxOutputChars !== "number" ||
      !Number.isFinite(patch.maxOutputChars) ||
      patch.maxOutputChars < MIN_BASH_MAX_OUTPUT_CHARS ||
      patch.maxOutputChars > MAX_BASH_MAX_OUTPUT_CHARS
    ) {
      return {
        ok: false,
        error: `bash.maxOutputChars 须为 ${MIN_BASH_MAX_OUTPUT_CHARS}..${MAX_BASH_MAX_OUTPUT_CHARS} 之间的数字`,
      };
    }
    out.maxOutputChars = Math.floor(patch.maxOutputChars);
  }
  if (patch.allowedDirs !== undefined) {
    if (!Array.isArray(patch.allowedDirs)) {
      return { ok: false, error: "bash.allowedDirs 必须为字符串数组" };
    }
    if (patch.allowedDirs.length > MAX_BASH_ALLOWED_DIRS) {
      return { ok: false, error: `bash.allowedDirs 最多配置 ${MAX_BASH_ALLOWED_DIRS} 个目录` };
    }
    const homeDir = await resolveRealPathSafe(os.homedir());
    const policy = dataDir ? await buildBashPolicy(dataDir) : null;
    const deduped: string[] = [];
    const seenReal = new Set<string>();
    for (const raw of patch.allowedDirs) {
      if (typeof raw !== "string") {
        return { ok: false, error: "bash.allowedDirs 元素必须为字符串" };
      }
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (trimmed.includes("\0")) {
        return { ok: false, error: "bash.allowedDirs 路径包含非法空字符" };
      }
      const expanded = expandHomePath(trimmed);
      if (!path.isAbsolute(expanded)) {
        return { ok: false, error: `bash.allowedDirs 须使用绝对路径或 ~/ 开头：${trimmed}` };
      }
      const realDir = await resolveRealPathSafe(expanded);
      if (realDir === "/" || realDir === homeDir || (policy && realDir === policy.dataDir)) {
        return { ok: false, error: `禁止将根目录、主目录或实例数据根目录加入免审目录：${trimmed}` };
      }
      if (policy) {
        const hit = findProtectedPathHit(realDir, policy);
        if (hit) {
          return { ok: false, error: `禁止将受保护敏感路径（${path.basename(hit)}）加入免审目录：${trimmed}` };
        }
      }
      if (!seenReal.has(realDir)) {
        seenReal.add(realDir);
        deduped.push(trimmed);
      }
    }
    out.allowedDirs = deduped;
  }
  return { ok: true, value: out };
}

/** 注册配对、创世引导、媒体仓与脱敏设置子路由，避免 app.ts 单文件发散膨胀 */
export function registerAdminRoutes(app: Hono, deps: AppDeps): void {
  const resolveClientIp = (req: Request, xff?: string): string =>
    normalizeClientIp(
      deps.getClientIp?.(req) ??
        (deps.trustProxy ? xff?.split(",")[0]?.trim() : undefined) ??
        "direct",
    );

  const normalizeClientId = (raw: unknown): string | undefined => {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    if (!/^[A-Za-z0-9._-]{8,64}$/.test(trimmed)) return undefined;
    return trimmed;
  };

  const persistPairedDevice = async (info: {
    deviceId: string;
    token: string;
    deviceName: string;
    platform: string;
    clientId?: string;
  }) => {
    const cfg = deps.getConfig();
    const now = deps.clock.now();
    const cleanName = info.deviceName.trim();
    const cleanPlatform = info.platform.trim();
    const cleanClientId = normalizeClientId(info.clientId);
    const tokenHash = hashBearerToken(info.token);

    const existing = cleanClientId
      ? cfg.auth.devices.find((d) => d.clientId === cleanClientId)
      : undefined;

    let finalDeviceId = info.deviceId;
    if (existing) {
      finalDeviceId = existing.deviceId;
      existing.tokenHash = tokenHash;
      existing.deviceName = cleanName;
      existing.platform = cleanPlatform;
      existing.lastSeenAt = now;
      // 轮换旧 Token 时顺手断开旧 SSE 连接，确保旧会话不会残留
      deps.sse?.disconnectDevices([existing.deviceId]);
    } else {
      cfg.auth.devices.push({
        deviceId: info.deviceId,
        ...(cleanClientId ? { clientId: cleanClientId } : {}),
        tokenHash,
        deviceName: cleanName,
        platform: cleanPlatform,
        createdAt: now,
        lastSeenAt: now,
      });
    }
    if (deps.dataDir) {
      await saveConfig(deps.dataDir, cfg);
    }
    return {
      deviceId: finalDeviceId,
      token: info.token,
      instanceId: cfg.instanceId,
      serverVersion: deps.version,
    };
  };

  // 一次性配对码兑换长期 Bearer Token（免鉴权，默认不信任可伪造的 x-forwarded-for）
  app.post("/api/v1/auth/pair", async (c) => {
    if (!deps.pairing) {
      return c.json({ error: { code: "PAIRING_UNAVAILABLE", message: "当前未启用配对服务" } }, 503);
    }
    let body: { code?: string; deviceName?: string; platform?: string; clientId?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    if (!body.code || !body.deviceName || !body.platform) {
      return c.json({ error: { code: "INVALID_PAIR_REQUEST", message: "缺少 code、deviceName 或 platform" } }, 400);
    }

    const clientIp = resolveClientIp(c.req.raw, c.req.header("x-forwarded-for"));
    const res = deps.pairing.verifyAndConsume(body.code, clientIp);
    if (!res.ok) {
      return c.json({ error: { code: res.code, message: res.message } }, res.status);
    }

    return c.json(
      await persistPairedDevice({
        deviceId: res.deviceId,
        token: res.token,
        deviceName: body.deviceName,
        platform: body.platform,
        clientId: body.clientId,
      }),
    );
  });

  // 仅限本机桌面端免码配对：严格要求来源为回环 IP、无浏览器 Origin 头且携带 0600 local_pair.json 中的启动密钥
  app.post("/api/v1/auth/local-pair", async (c) => {
    if (!deps.pairing) {
      return c.json({ error: { code: "PAIRING_UNAVAILABLE", message: "当前未启用配对服务" } }, 503);
    }
    let body: { secret?: string; deviceName?: string; platform?: string; clientId?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    if (!body.secret || !body.deviceName || !body.platform) {
      return c.json({ error: { code: "INVALID_PAIR_REQUEST", message: "缺少 secret、deviceName 或 platform" } }, 400);
    }
    const clientIp = resolveClientIp(c.req.raw, c.req.header("x-forwarded-for"));
    const res = deps.pairing.verifyLocalSecret(body.secret, clientIp);
    if (!res.ok) {
      return c.json({ error: { code: res.code, message: res.message } }, res.status);
    }
    return c.json(
      await persistPairedDevice({
        deviceId: res.deviceId,
        token: res.token,
        deviceName: body.deviceName,
        platform: body.platform,
        clientId: body.clientId,
      }),
    );
  });

  // 已配对设备签发新设备一次性配对码与扫码二维码载荷（需 Bearer Token 鉴权）
  app.post("/api/v1/auth/pair-code", (c) => {
    if (!deps.pairing) {
      return c.json({ error: { code: "PAIRING_UNAVAILABLE", message: "当前未启用配对服务" } }, 503);
    }
    const issued = deps.pairing.issueCode();
    const urls = deps.getPairUrls?.() ?? [];
    const qrPayload = buildPairQrPayload(urls, issued.code);
    return c.json({
      code: issued.code,
      expiresAt: issued.expiresAt,
      urls,
      qrPayload,
    });
  });

  app.get("/api/v1/genesis", async (c) => {
    const cfg = deps.getConfig();
    const identity: IdentityProfile = deps.dataDir
      ? await readIdentityProfile(deps.dataDir, deps.clock.now(), cfg.timezone)
      : {
          residentName: null,
          residentPronoun: null,
          named: false,
          userName: null,
          userPronoun: null,
        };
    const creds: StoredCredentials = deps.dataDir
      ? await loadCredentials(deps.dataDir)
      : { apiKeys: {}, channelTokens: {}, mcpSecrets: {} };
    const chatProvider = cfg.llm?.slots?.chat?.provider;
    const chatProviderCfg = chatProvider ? cfg.llm?.providers?.[chatProvider] : undefined;
    const hasChatProvider = Boolean(
      chatProvider &&
        (creds.apiKeys[chatProvider] ||
          creds.oauth?.[chatProvider]?.access ||
          (chatProviderCfg?.kind === "google-vertex" &&
            chatProviderCfg.vertexProject?.trim() &&
            chatProviderCfg.vertexLocation?.trim())),
    );
    const circadian = cfg.circadian ?? DEFAULT_CIRCADIAN_CONFIG;

    const serverUrls = deps.getPairUrls?.() ?? [];
    return c.json({
      initialized: Boolean(cfg.genesisCompleted),
      named: identity.named,
      residentName: identity.residentName,
      residentPronoun: identity.residentPronoun,
      userName: identity.userName,
      userPronoun: identity.userPronoun,
      hasChatProvider,
      timezone: cfg.timezone,
      sleepWindow: { start: circadian.sleepStart, end: circadian.sleepEnd },
      ...(serverUrls.length > 0 ? { serverUrls } : {}),
    });
  });

  app.post("/api/v1/genesis", async (c) => {
    let body: {
      residentName?: string;
      userName?: string;
      userPronoun?: string;
      timezone?: string;
      sleepWindow?: { start?: string; end?: string };
      llm?: Partial<LlmConfig>;
      credentials?: Record<string, { apiKey?: string }>;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }

    const cfg = deps.getConfig();
    if (typeof body.timezone === "string" && body.timezone.trim()) {
      cfg.timezone = body.timezone.trim();
    }
    const circadian = { ...(cfg.circadian ?? DEFAULT_CIRCADIAN_CONFIG) };
    if (typeof body.sleepWindow?.start === "string" && HH_MM_RE.test(body.sleepWindow.start)) {
      circadian.sleepStart = body.sleepWindow.start;
    }
    if (typeof body.sleepWindow?.end === "string" && HH_MM_RE.test(body.sleepWindow.end)) {
      circadian.sleepEnd = body.sleepWindow.end;
    }
    cfg.circadian = circadian;
    if (body.llm && typeof body.llm === "object") {
      cfg.llm = {
        providers: { ...(cfg.llm?.providers ?? {}), ...(body.llm.providers ?? {}) },
        slots: { ...(cfg.llm?.slots ?? {}), ...(body.llm.slots ?? {}) },
        thinking: { ...(cfg.llm?.thinking ?? { enabled: true }), ...(body.llm.thinking ?? {}) },
        ...(cfg.llm?.contextLimits ? { contextLimits: cfg.llm.contextLimits } : {}),
        ...(cfg.llm?.maxInlineVideoDurationSec !== undefined
          ? { maxInlineVideoDurationSec: cfg.llm.maxInlineVideoDurationSec }
          : {}),
      };
    }
    cfg.genesisCompleted = true;

    let identity: IdentityProfile = {
      residentName: body.residentName?.trim() || null,
      residentPronoun: null,
      named: Boolean(typeof body.residentName === "string" && body.residentName.trim()),
      userName: body.userName?.trim() || null,
      userPronoun: body.userPronoun?.trim() || null,
    };
    if (deps.dataDir) {
      // BYOK API Key 直落 0600 权限的 credentials.json，绝不写入 config.json
      if (body.credentials && typeof body.credentials === "object") {
        const creds = await loadCredentials(deps.dataDir);
        for (const [provider, entry] of Object.entries(body.credentials)) {
          if (entry && typeof entry.apiKey === "string" && entry.apiKey.trim()) {
            creds.apiKeys[provider] = entry.apiKey.trim();
          }
        }
        await saveCredentials(deps.dataDir, creds);
      }

      await applyGenesisMemory({
        dataDir: deps.dataDir,
        memoryIndex: deps.memoryIndex,
        residentName: body.residentName,
        userName: body.userName,
        userPronoun: body.userPronoun,
      });
      await saveConfig(deps.dataDir, cfg);
      identity = await readIdentityProfile(deps.dataDir, deps.clock.now(), cfg.timezone);
      deps.sse?.emit("identity.updated", { ...identity });
    }

    return c.json({
      ok: true,
      named: identity.named,
      residentName: identity.residentName,
      residentPronoun: identity.residentPronoun,
      userName: identity.userName,
      userPronoun: identity.userPronoun,
    });
  });

  // 媒体内容寻址上传与不可变 ETag 读取
  app.post("/api/v1/media", async (c) => {
    const mediaStore = deps.media ?? (deps.db && deps.dataDir ? new MediaStore(deps.db, deps.dataDir) : null);
    if (!mediaStore) {
      return c.json({ error: { code: "MEDIA_UNAVAILABLE", message: "媒体仓未就绪" } }, 503);
    }
    const formData = await c.req.formData().catch(() => null);
    const file = formData?.get("file");
    if (!(file instanceof File)) {
      return c.json({ error: { code: "MISSING_FILE", message: "缺少 multipart file 字段" } }, 400);
    }
    if (file.size > MAX_MEDIA_UPLOAD_BYTES) {
      return c.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "单文件大小超过 20 MB 上限" } }, 413);
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    try {
      const saved = await mediaStore.save({
        bytes,
        mimeType: file.type || "application/octet-stream",
        origin: "user_upload",
        nowMs: deps.clock.now(),
      });
      return c.json({
        hash: saved.hash,
        url: saved.url,
        mimeType: saved.mimeType,
        size: saved.sizeBytes,
      });
    } catch (err) {
      if ((err as Error).message === "PAYLOAD_TOO_LARGE") {
        return c.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "单文件大小超过 20 MB 上限" } }, 413);
      }
      throw err;
    }
  });

  app.get("/api/v1/media/:hash", async (c) => {
    const mediaStore = deps.media ?? (deps.db && deps.dataDir ? new MediaStore(deps.db, deps.dataDir) : null);
    if (!mediaStore) {
      return c.json({ error: { code: "MEDIA_UNAVAILABLE", message: "媒体仓未就绪" } }, 503);
    }
    const hash = c.req.param("hash");
    const item = await mediaStore.read(hash);
    if (!item) {
      return c.json({ error: { code: "NOT_FOUND", message: "媒体文件不存在" } }, 404);
    }
    if (item.expired) {
      return c.json({ error: { code: "MEDIA_EXPIRED", message: "该媒体文件已过期清理" } }, 410);
    }
    const etag = `"${hash.toLowerCase()}"`;
    if (c.req.header("if-none-match") === etag) {
      return c.body(null, 304);
    }
    return new Response(new Uint8Array(item.bytes), {
      status: 200,
      headers: {
        "content-type": item.mimeType,
        "x-content-type-options": "nosniff",
        etag,
        "cache-control": "public, max-age=31536000, immutable",
      },
    });
  });

  // 静态贴纸列表（对齐 Spec 04 §2.3：按固定目录顺序返回，附带用户独立常用计数供前端「常用」栏排序）
  app.get("/api/v1/stickers", (c) => {
    const items = deps.events.listStickers(200, "catalog").map((s) => ({
      id: s.id,
      label: s.label,
      description: s.description,
      pack: s.pack,
      url: `/api/v1/media/${s.mediaHash}`,
      useCount: s.useCount,
      userUseCount: s.userUseCount,
      userLastUsedAt: s.userLastUsedAt,
    }));
    return c.json({ items });
  });

  // 脱敏设置读写（绝不返回任何明文令牌或密钥）
  app.get("/api/v1/settings", async (c) => {
    const cfg = deps.getConfig();
    const creds = deps.dataDir
      ? await loadCredentials(deps.dataDir)
      : { apiKeys: {}, channelTokens: {}, mcpSecrets: {} };
    const identity = deps.dataDir
      ? await readIdentityProfile(deps.dataDir, deps.clock.now(), cfg.timezone)
      : undefined;
    return c.json(sanitizeSettings(cfg, creds, deps, identity));
  });

  app.patch("/api/v1/settings", async (c) => {
    let body: {
      timezone?: string;
      circadian?: Partial<CircadianConfig>;
      pulse?: Partial<PulseConfig>;
      notifications?: Partial<NotificationsConfig>;
      notificationSecrets?: { barkDeviceKey?: string; ntfyToken?: string };
      recall?: Partial<RecallConfig>;
      radar?: Partial<RadarConfig>;
      review?: Partial<ReviewConfig>;
      diagnostics?: Partial<DiagnosticsConfig>;
      mediaCleanup?: Partial<MediaCleanupConfig>;
      backup?: Partial<BackupConfig>;
      backupSecrets?: { passphrase?: string | null };
      llm?: Omit<Partial<LlmConfig>, "contextLimits" | "maxInlineVideoDurationSec"> & {
        contextLimits?: { chat?: number | null; solo?: number | null } | null;
        maxInlineVideoDurationSec?: number | null;
        deleteProviderIds?: string[];
        apiKeys?: Record<string, string>;
      };
      credentials?: Record<string, { apiKey?: string }>;
      bash?: Partial<BashToolConfig>;
      webSearch?: Partial<WebSearchConfig>;
      webSearchSecrets?: { tavilyApiKey?: string | null };
      worldWebcamSecrets?: { windyApiKey?: string | null };
      cinema?: Partial<CinemaConfig>;
      perception?: Partial<PerceptionConfig>;
      music?: Partial<MusicConfig>;
      hub?: Partial<HubConfig>;
      mcpServers?: McpServerConfig[];
      mcpSecrets?: Record<string, string>;
      memoryMcp?: Partial<MemoryMcpConfig>;
      disabledTools?: string[];
      revokeDeviceIds?: string[];
      recallEvalMode?: boolean;
      recallEvalNoticeResident?: boolean;
      dynamicStyleAnchor?: boolean;
      persistSessionBaseline?: boolean;
      serviceDevice?: string | null;
      userPrompt?: string | null;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }

    if (body.circadian !== undefined) {
      if (!body.circadian || typeof body.circadian !== "object" || Array.isArray(body.circadian)) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "circadian 配置必须为对象" } }, 400);
      }
      const err = validateCircadianPatch(body.circadian);
      if (err) return c.json({ error: { code: "INVALID_SETTINGS", message: err } }, 400);
    }
    if (body.pulse !== undefined) {
      if (!body.pulse || typeof body.pulse !== "object" || Array.isArray(body.pulse)) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "pulse 配置必须为对象" } }, 400);
      }
      const err = validatePulsePatch(body.pulse);
      if (err) return c.json({ error: { code: "INVALID_SETTINGS", message: err } }, 400);
    }
    if (body.recall !== undefined) {
      if (!body.recall || typeof body.recall !== "object" || Array.isArray(body.recall)) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "recall 配置必须为对象" } }, 400);
      }
      const err = validateRecallPatch(body.recall);
      if (err) return c.json({ error: { code: "INVALID_SETTINGS", message: err } }, 400);
    }
    if (body.radar !== undefined) {
      if (!body.radar || typeof body.radar !== "object" || Array.isArray(body.radar)) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "radar 配置必须为对象" } }, 400);
      }
      const err = validateRadarPatch(body.radar);
      if (err) return c.json({ error: { code: "INVALID_SETTINGS", message: err } }, 400);
    }
    if (body.review !== undefined) {
      if (!body.review || typeof body.review !== "object" || Array.isArray(body.review)) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "review 配置必须为对象" } }, 400);
      }
      const err = validateReviewPatch(body.review);
      if (err) return c.json({ error: { code: "INVALID_SETTINGS", message: err } }, 400);
    }
    if (body.diagnostics !== undefined) {
      if (!body.diagnostics || typeof body.diagnostics !== "object" || Array.isArray(body.diagnostics)) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "diagnostics 配置必须为对象" } }, 400);
      }
      const err = validateDiagnosticsPatch(body.diagnostics);
      if (err) return c.json({ error: { code: "INVALID_SETTINGS", message: err } }, 400);
    }
    if (body.mediaCleanup !== undefined) {
      if (!body.mediaCleanup || typeof body.mediaCleanup !== "object" || Array.isArray(body.mediaCleanup)) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "mediaCleanup 配置必须为对象" } }, 400);
      }
      const err = validateMediaCleanupPatch(body.mediaCleanup);
      if (err) return c.json({ error: { code: "INVALID_SETTINGS", message: err } }, 400);
    }
    if (body.backup !== undefined) {
      if (!body.backup || typeof body.backup !== "object" || Array.isArray(body.backup)) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "backup 配置必须为对象" } }, 400);
      }
      const err = await validateBackupPatch(body.backup, deps.dataDir);
      if (err) return c.json({ error: { code: "INVALID_SETTINGS", message: err } }, 400);
    }
    if (body.backupSecrets !== undefined) {
      if (
        !body.backupSecrets ||
        typeof body.backupSecrets !== "object" ||
        Array.isArray(body.backupSecrets)
      ) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "backupSecrets 必须为对象" } }, 400);
      }
      const rawPass = (body.backupSecrets as Record<string, unknown>).passphrase;
      if (rawPass !== undefined && rawPass !== null && typeof rawPass !== "string") {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "backupSecrets.passphrase 须为字符串或 null" } },
          400,
        );
      }
      if (
        typeof rawPass === "string" &&
        rawPass.trim().length > 0 &&
        rawPass.length < MIN_BACKUP_PASSPHRASE_LENGTH
      ) {
        return c.json(
          {
            error: {
              code: "INVALID_SETTINGS",
              message: `备份加密口令至少需要 ${MIN_BACKUP_PASSPHRASE_LENGTH} 个字符（且不能全为空格）`,
            },
          },
          400,
        );
      }
    }
    if (body.notifications !== undefined) {
      if (!body.notifications || typeof body.notifications !== "object" || Array.isArray(body.notifications)) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "notifications 配置必须为对象" } }, 400);
      }
      const err = validateNotificationsPatch(body.notifications);
      if (err) return c.json({ error: { code: "INVALID_SETTINGS", message: err } }, 400);
    }
    let validatedBash: Partial<BashToolConfig> | null = null;
    if (body.bash !== undefined) {
      if (!body.bash || typeof body.bash !== "object" || Array.isArray(body.bash)) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "bash 配置必须为对象" } }, 400);
      }
      const checked = await validateBashPatch(body.bash, deps.dataDir);
      if (!checked.ok) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: checked.error } }, 400);
      }
      validatedBash = checked.value;
    }
    if (body.cinema !== undefined) {
      if (!body.cinema || typeof body.cinema !== "object" || Array.isArray(body.cinema)) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "cinema 配置必须为对象" } }, 400);
      }
      if (
        body.cinema.timeoutMs !== undefined &&
        (typeof body.cinema.timeoutMs !== "number" ||
          !Number.isFinite(body.cinema.timeoutMs) ||
          body.cinema.timeoutMs < 500 ||
          body.cinema.timeoutMs > 15_000)
      ) {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "cinema.timeoutMs 须为 500..15000 的数值" } },
          400,
        );
      }
      if (body.cinema.syncPauseResume !== undefined && typeof body.cinema.syncPauseResume !== "boolean") {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "cinema.syncPauseResume 须为布尔值" } },
          400,
        );
      }
      if (
        body.cinema.audioRewindEnabled !== undefined &&
        typeof body.cinema.audioRewindEnabled !== "boolean"
      ) {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "cinema.audioRewindEnabled 须为布尔值" } },
          400,
        );
      }

      if (body.cinema.relayEnabled !== undefined && typeof body.cinema.relayEnabled !== "boolean") {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "cinema.relayEnabled 须为布尔值" } },
          400,
        );
      }
      if (
        body.cinema.relayPollIntervalSec !== undefined &&
        (typeof body.cinema.relayPollIntervalSec !== "number" ||
          !Number.isFinite(body.cinema.relayPollIntervalSec) ||
          body.cinema.relayPollIntervalSec < 5 ||
          body.cinema.relayPollIntervalSec > 120)
      ) {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "cinema.relayPollIntervalSec 须为 5..120 的数值" } },
          400,
        );
      }
      if (
        body.cinema.relayGridFrames !== undefined &&
        (typeof body.cinema.relayGridFrames !== "number" ||
          !Number.isInteger(body.cinema.relayGridFrames) ||
          body.cinema.relayGridFrames < 4 ||
          body.cinema.relayGridFrames > 18)
      ) {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "cinema.relayGridFrames 须为 4..18 的整数" } },
          400,
        );
      }
      if (
        body.cinema.relayThreshold !== undefined &&
        (typeof body.cinema.relayThreshold !== "number" ||
          !Number.isFinite(body.cinema.relayThreshold) ||
          body.cinema.relayThreshold < 10 ||
          body.cinema.relayThreshold > 95)
      ) {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "cinema.relayThreshold 须为 10..95 的数值" } },
          400,
        );
      }
      if (
        body.cinema.relayMaxChars !== undefined &&
        (typeof body.cinema.relayMaxChars !== "number" ||
          !Number.isFinite(body.cinema.relayMaxChars) ||
          body.cinema.relayMaxChars < 800 ||
          body.cinema.relayMaxChars > 12_000)
      ) {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "cinema.relayMaxChars 须为 800..12000 的数值" } },
          400,
        );
      }
      if (
        body.cinema.proactiveCommentEnabled !== undefined &&
        typeof body.cinema.proactiveCommentEnabled !== "boolean"
      ) {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "cinema.proactiveCommentEnabled 须为布尔值" } },
          400,
        );
      }
      if (
        body.cinema.proactiveCooldownMin !== undefined &&
        (typeof body.cinema.proactiveCooldownMin !== "number" ||
          !Number.isFinite(body.cinema.proactiveCooldownMin) ||
          body.cinema.proactiveCooldownMin < 1 ||
          body.cinema.proactiveCooldownMin > 60)
      ) {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "cinema.proactiveCooldownMin 须为 1..60 的数值" } },
          400,
        );
      }
    }
    let validatedMcpServers: McpServerConfig[] | null = null;
    if (body.mcpServers !== undefined) {
      const checked = validateMcpServers(body.mcpServers);
      if (!checked.ok) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: checked.error } }, 400);
      }
      validatedMcpServers = checked.servers;
    }
    if (body.webSearch !== undefined) {
      if (!body.webSearch || typeof body.webSearch !== "object" || Array.isArray(body.webSearch)) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "webSearch 配置必须为对象" } }, 400);
      }
      if (body.webSearch.provider !== undefined && body.webSearch.provider !== "tavily") {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "webSearch.provider 当前仅支持 tavily" } },
          400,
        );
      }
      if (
        body.webSearch.defaultMaxResults !== undefined &&
        (typeof body.webSearch.defaultMaxResults !== "number" ||
          !Number.isFinite(body.webSearch.defaultMaxResults) ||
          body.webSearch.defaultMaxResults < 1 ||
          body.webSearch.defaultMaxResults > 10)
      ) {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "webSearch.defaultMaxResults 须在 1–10 之间" } },
          400,
        );
      }
      if (
        body.webSearch.timeoutMs !== undefined &&
        (typeof body.webSearch.timeoutMs !== "number" ||
          !Number.isFinite(body.webSearch.timeoutMs) ||
          body.webSearch.timeoutMs < 3_000 ||
          body.webSearch.timeoutMs > 60_000)
      ) {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "webSearch.timeoutMs 须在 3000–60000 毫秒之间" } },
          400,
        );
      }
    }
    if (body.webSearchSecrets !== undefined) {
      if (
        !body.webSearchSecrets ||
        typeof body.webSearchSecrets !== "object" ||
        Array.isArray(body.webSearchSecrets)
      ) {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "webSearchSecrets 必须为对象" } },
          400,
        );
      }
      const rawTavilyKey = (body.webSearchSecrets as Record<string, unknown>).tavilyApiKey;
      if (rawTavilyKey !== undefined && rawTavilyKey !== null && typeof rawTavilyKey !== "string") {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "webSearchSecrets.tavilyApiKey 须为字符串或 null" } },
          400,
        );
      }
    }
    if (body.worldWebcamSecrets !== undefined) {
      if (
        !body.worldWebcamSecrets ||
        typeof body.worldWebcamSecrets !== "object" ||
        Array.isArray(body.worldWebcamSecrets)
      ) {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "worldWebcamSecrets 必须为对象" } },
          400,
        );
      }
      const rawWindyKey = (body.worldWebcamSecrets as Record<string, unknown>).windyApiKey;
      if (rawWindyKey !== undefined && rawWindyKey !== null && typeof rawWindyKey !== "string") {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "worldWebcamSecrets.windyApiKey 须为字符串或 null" } },
          400,
        );
      }
    }
    if (body.memoryMcp !== undefined) {
      if (!body.memoryMcp || typeof body.memoryMcp !== "object" || Array.isArray(body.memoryMcp)) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "memoryMcp 配置必须为对象" } }, 400);
      }
      const err = validateMemoryMcpPatch(body.memoryMcp);
      if (err) return c.json({ error: { code: "INVALID_SETTINGS", message: err } }, 400);
    }
    if (body.perception !== undefined) {
      if (!body.perception || typeof body.perception !== "object" || Array.isArray(body.perception)) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "perception 配置必须为对象" } }, 400);
      }
      const err = validatePerceptionPatch(body.perception);
      if (err) return c.json({ error: { code: "INVALID_SETTINGS", message: err } }, 400);
    }
    if (body.music !== undefined) {
      if (!body.music || typeof body.music !== "object" || Array.isArray(body.music)) {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "music 配置必须为对象" } }, 400);
      }
      if (body.music.enabled !== undefined && typeof body.music.enabled !== "boolean") {
        return c.json({ error: { code: "INVALID_SETTINGS", message: "music.enabled 须为布尔值" } }, 400);
      }
      if (
        body.music.neteaseEnabled !== undefined &&
        typeof body.music.neteaseEnabled !== "boolean"
      ) {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "music.neteaseEnabled 须为布尔值" } },
          400,
        );
      }
      if (
        body.music.neteaseQuality !== undefined &&
        !isNeteaseAudioQuality(body.music.neteaseQuality)
      ) {
        return c.json(
          {
            error: {
              code: "INVALID_SETTINGS",
              message: `music.neteaseQuality 须为 ${NETEASE_AUDIO_QUALITIES.join(" / ")} 之一`,
            },
          },
          400,
        );
      }
      if (body.music.localDirs !== undefined) {
        if (!Array.isArray(body.music.localDirs)) {
          return c.json(
            { error: { code: "INVALID_SETTINGS", message: "music.localDirs 必须为字符串数组" } },
            400,
          );
        }
        if (body.music.localDirs.length > 12) {
          return c.json(
            { error: { code: "INVALID_SETTINGS", message: "music.localDirs 最多配置 12 个目录" } },
            400,
          );
        }
        const homeDir = await resolveRealPathSafe(os.homedir());
        const policy = deps.dataDir ? await buildBashPolicy(deps.dataDir) : null;
        for (const raw of body.music.localDirs) {
          if (typeof raw !== "string" || /[\0\r\n]/.test(raw)) {
            return c.json(
              { error: { code: "INVALID_SETTINGS", message: "music.localDirs 元素须为合法单行路径字符串" } },
              400,
            );
          }
          const trimmed = raw.trim();
          if (!trimmed) continue;
          const expanded = expandHomePath(trimmed);
          if (!path.isAbsolute(expanded)) {
            return c.json(
              { error: { code: "INVALID_SETTINGS", message: `music.localDirs 须使用绝对路径或 ~/ 开头：${trimmed}` } },
              400,
            );
          }
          const realDir = await resolveRealPathSafe(expanded);
          if (realDir === "/" || realDir === homeDir || (policy && realDir === policy.dataDir)) {
            return c.json(
              { error: { code: "INVALID_SETTINGS", message: `禁止将根目录、主目录或数据根目录加入本地曲库目录：${trimmed}` } },
              400,
            );
          }
          if (policy) {
            const hit = findProtectedPathHit(realDir, policy);
            if (hit) {
              return c.json(
                { error: { code: "INVALID_SETTINGS", message: `禁止将受保护敏感路径（${path.basename(hit)}）加入本地曲库目录：${trimmed}` } },
                400,
              );
            }
          }
        }
      }
    }

    const cfg = deps.getConfig();
    const prevMemoryMcpEnabled = Boolean(cfg.memoryMcp?.enabled);
    if (typeof body.timezone === "string" && body.timezone.trim()) {
      cfg.timezone = body.timezone.trim();
    }
    if (typeof body.recallEvalMode === "boolean") {
      cfg.recallEvalMode = body.recallEvalMode;
    }
    if (typeof body.recallEvalNoticeResident === "boolean") {
      cfg.recallEvalNoticeResident = body.recallEvalNoticeResident;
    }
    if (typeof body.dynamicStyleAnchor === "boolean") {
      cfg.dynamicStyleAnchor = body.dynamicStyleAnchor;
    }
    if (typeof body.persistSessionBaseline === "boolean") {
      cfg.persistSessionBaseline = body.persistSessionBaseline;
    }
    let staticPrefixDirty = false;
    let chatModelChanged = false;
    if (body.serviceDevice !== undefined) {
      const prevDevice = cfg.serviceDevice ?? "";
      if (body.serviceDevice === null) {
        delete cfg.serviceDevice;
      } else if (typeof body.serviceDevice === "string" && !/[\0\r\n]/.test(body.serviceDevice)) {
        const trimmed = body.serviceDevice.trim().slice(0, 64);
        if (trimmed) cfg.serviceDevice = trimmed;
        else delete cfg.serviceDevice;
      } else {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "serviceDevice 须为单行字符串或 null" } },
          400,
        );
      }
      if ((cfg.serviceDevice ?? "") !== prevDevice) {
        staticPrefixDirty = true;
      }
    }
    if (body.userPrompt !== undefined) {
      const prevPrompt = cfg.userPrompt ?? "";
      if (body.userPrompt === null) {
        delete cfg.userPrompt;
      } else if (typeof body.userPrompt === "string" && !/\0/.test(body.userPrompt)) {
        const trimmed = redactSecrets(body.userPrompt.trim().slice(0, 8000)).text;
        if (trimmed) cfg.userPrompt = trimmed;
        else delete cfg.userPrompt;
      } else {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "userPrompt 须为字符串或 null" } },
          400,
        );
      }
      if ((cfg.userPrompt ?? "") !== prevPrompt) {
        cfg.userPromptUpdatedAt = deps.clock.now();
        staticPrefixDirty = true;
      }
    }
    if (body.circadian && typeof body.circadian === "object" && !Array.isArray(body.circadian)) {
      cfg.circadian = mergeCircadianConfig(cfg.circadian, body.circadian);
    }
    if (body.pulse && typeof body.pulse === "object" && !Array.isArray(body.pulse)) {
      cfg.pulse = mergePulseConfig(cfg.pulse, body.pulse);
    }
    if (body.notifications && typeof body.notifications === "object" && !Array.isArray(body.notifications)) {
      const prev = cfg.notifications ?? DEFAULT_NOTIFICATIONS_CONFIG;
      cfg.notifications = {
        ...prev,
        ...body.notifications,
        desktop: {
          ...prev.desktop,
          ...(body.notifications.desktop ?? {}),
        },
        ...(prev.webhook || body.notifications.webhook
          ? {
              webhook: {
                enabled: false,
                url: "",
                ...(prev.webhook ?? {}),
                ...(body.notifications.webhook ?? {}),
              },
            }
          : {}),
        ...(prev.bark || body.notifications.bark
          ? {
              bark: {
                enabled: false,
                ...(prev.bark ?? {}),
                ...(body.notifications.bark ?? {}),
              },
            }
          : {}),
        ...(prev.ntfy || body.notifications.ntfy
          ? {
              ntfy: {
                enabled: false,
                topic: "",
                ...(prev.ntfy ?? {}),
                ...(body.notifications.ntfy ?? {}),
              },
            }
          : {}),
      };
    }
    if (body.recall && typeof body.recall === "object" && !Array.isArray(body.recall)) {
      cfg.recall = mergeRecallConfig(cfg.recall, body.recall);
    }
    if (body.radar && typeof body.radar === "object" && !Array.isArray(body.radar)) {
      cfg.radar = mergeRadarConfig(cfg.radar, body.radar);
    }
    if (body.review && typeof body.review === "object" && !Array.isArray(body.review)) {
      cfg.review = mergeReviewConfig(cfg.review, body.review);
    }
    let diagnosticsUpdated = false;
    if (body.diagnostics && typeof body.diagnostics === "object" && !Array.isArray(body.diagnostics)) {
      cfg.diagnostics = mergeDiagnosticsConfig(cfg.diagnostics, body.diagnostics);
      diagnosticsUpdated = true;
    }
    if (body.mediaCleanup && typeof body.mediaCleanup === "object" && !Array.isArray(body.mediaCleanup)) {
      cfg.mediaCleanup = mergeMediaCleanupConfig(cfg.mediaCleanup, body.mediaCleanup);
    }
    if (body.backup && typeof body.backup === "object" && !Array.isArray(body.backup)) {
      cfg.backup = mergeBackupConfig(cfg.backup, body.backup);
    }
    if (validatedBash !== null) {
      cfg.bash = {
        ...(cfg.bash ?? {}),
        ...(validatedBash.allowedDirs !== undefined ? { allowedDirs: validatedBash.allowedDirs } : {}),
        ...(validatedBash.timeoutMs !== undefined ? { timeoutMs: validatedBash.timeoutMs } : {}),
        ...(validatedBash.maxOutputChars !== undefined ? { maxOutputChars: validatedBash.maxOutputChars } : {}),
      };
    }
    if (body.llm && typeof body.llm === "object") {
      const rawLevel = body.llm.thinking?.level;
      if (
        rawLevel !== undefined &&
        rawLevel !== "off" &&
        rawLevel !== "low" &&
        rawLevel !== "medium" &&
        rawLevel !== "high" &&
        rawLevel !== "xhigh"
      ) {
        return c.json(
          { error: { code: "INVALID_SETTINGS", message: "llm.thinking.level 须为 off/low/medium/high/xhigh" } },
          400,
        );
      }
      const mergedThinking = {
        ...(cfg.llm?.thinking ?? { enabled: true }),
        ...(body.llm.thinking ?? {}),
      };
      if (rawLevel !== undefined) {
        mergedThinking.enabled = rawLevel !== "off";
      }
      let mergedLimits: LlmConfig["contextLimits"] = cfg.llm?.contextLimits;
      if (body.llm.contextLimits === null) {
        mergedLimits = undefined;
      } else if (body.llm.contextLimits !== undefined) {
        if (typeof body.llm.contextLimits !== "object" || Array.isArray(body.llm.contextLimits)) {
          return c.json(
            { error: { code: "INVALID_SETTINGS", message: "llm.contextLimits 须为对象或 null" } },
            400,
          );
        }
        const nextLimits: NonNullable<LlmConfig["contextLimits"]> = {
          ...(cfg.llm?.contextLimits ?? {}),
        };
        for (const key of ["chat", "solo"] as const) {
          const rawVal = (body.llm.contextLimits as Record<string, unknown>)[key];
          if (rawVal === undefined) continue;
          if (rawVal === null) {
            delete nextLimits[key];
          } else if (
            typeof rawVal === "number" &&
            Number.isFinite(rawVal) &&
            rawVal >= 1_000 &&
            rawVal <= 2_000_000
          ) {
            nextLimits[key] = Math.floor(rawVal);
          } else {
            return c.json(
              {
                error: {
                  code: "INVALID_SETTINGS",
                  message: `llm.contextLimits.${key} 须为 1000–2000000 之间的数字或 null`,
                },
              },
              400,
            );
          }
        }
        mergedLimits = Object.keys(nextLimits).length > 0 ? nextLimits : undefined;
      }
      const nextProviders = { ...(cfg.llm?.providers ?? {}), ...(body.llm.providers ?? {}) };
      if (Array.isArray(body.llm.deleteProviderIds)) {
        for (const pid of body.llm.deleteProviderIds) {
          if (typeof pid === "string" && pid.trim()) {
            delete nextProviders[pid.trim()];
          }
        }
      }
      const nextSlots: Record<string, unknown> = {
        ...(cfg.llm?.slots ?? {}),
        ...(body.llm.slots ?? {}),
      };
      for (const [k, v] of Object.entries(nextSlots)) {
        if (v === null) {
          delete nextSlots[k];
        }
      }
      if (Array.isArray(nextSlots.chatCandidates)) {
        const seen = new Set<string>();
        const cleaned: Array<{ provider: string; model: string }> = [];
        for (const item of nextSlots.chatCandidates) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const provider = typeof rec.provider === "string" ? rec.provider.trim() : "";
          const model = typeof rec.model === "string" ? rec.model.trim() : "";
          if (!provider || !model) continue;
          const key = `${provider}::${model}`;
          if (seen.has(key)) continue;
          seen.add(key);
          cleaned.push({ provider, model });
        }
        nextSlots.chatCandidates = cleaned;
      }
      let mergedMaxVideoSec: LlmConfig["maxInlineVideoDurationSec"] =
        cfg.llm?.maxInlineVideoDurationSec;
      if (body.llm.maxInlineVideoDurationSec === null) {
        mergedMaxVideoSec = undefined;
      } else if (body.llm.maxInlineVideoDurationSec !== undefined) {
        const rawSec = body.llm.maxInlineVideoDurationSec;
        if (
          typeof rawSec === "number" &&
          Number.isFinite(rawSec) &&
          rawSec >= MIN_INLINE_VIDEO_DURATION_SEC &&
          rawSec <= MAX_INLINE_VIDEO_DURATION_LIMIT_SEC
        ) {
          mergedMaxVideoSec = Math.floor(rawSec);
        } else {
          return c.json(
            {
              error: {
                code: "INVALID_SETTINGS",
                message: `llm.maxInlineVideoDurationSec 须为 ${MIN_INLINE_VIDEO_DURATION_SEC}–${MAX_INLINE_VIDEO_DURATION_LIMIT_SEC} 之间的数字或 null`,
              },
            },
            400,
          );
        }
      }
      const prevChatRef = cfg.llm?.slots?.chat;
      const nextChatRef = (nextSlots as LlmConfig["slots"]).chat;
      if (
        (prevChatRef?.provider ?? "") !== (nextChatRef?.provider ?? "") ||
        (prevChatRef?.model ?? "") !== (nextChatRef?.model ?? "")
      ) {
        chatModelChanged = true;
      }
      cfg.llm = {
        providers: nextProviders,
        slots: nextSlots as LlmConfig["slots"],
        thinking: mergedThinking,
        ...(mergedLimits ? { contextLimits: mergedLimits } : {}),
        ...(mergedMaxVideoSec !== undefined
          ? { maxInlineVideoDurationSec: mergedMaxVideoSec }
          : {}),
      };
    }
    if (validatedMcpServers !== null) {
      const prevById = new Map((cfg.mcpServers ?? []).map((s) => [s.id, s]));
      const rawById = new Map<string, Record<string, unknown>>();
      if (Array.isArray(body.mcpServers)) {
        for (const item of body.mcpServers) {
          if (item && typeof item === "object" && !Array.isArray(item)) {
            const rec = item as unknown as Record<string, unknown>;
            const id = typeof rec.id === "string" ? rec.id.trim() : "";
            if (id) rawById.set(id, rec);
          }
        }
      }
      // GET /settings 脱敏后的 McpServerStatusView 不下发 headers/env/cwd/includeTools/excludeTools；
      // 客户端增删或切换开关时回传 toConfigJson() 会省略这些字段，须自动保留同 ID 原值防止认证头与环境变量被静默清空。
      validatedMcpServers = validatedMcpServers.map((next) => {
        const prev = prevById.get(next.id);
        if (!prev) return next;
        const raw = rawById.get(next.id) ?? {};
        const merged: McpServerConfig = { ...next };
        if (merged.transport === "streamable_http" && prev.transport === "streamable_http") {
          if (raw.headers === undefined && prev.headers) merged.headers = prev.headers;
        }
        if (merged.transport === "stdio" && prev.transport === "stdio") {
          if (raw.env === undefined && prev.env) merged.env = prev.env;
          if (raw.cwd === undefined && prev.cwd) merged.cwd = prev.cwd;
        }
        if (raw.autoAllowTools === undefined && prev.autoAllowTools) {
          merged.autoAllowTools = prev.autoAllowTools;
        }
        if (raw.includeTools === undefined && prev.includeTools) {
          merged.includeTools = prev.includeTools;
        }
        if (raw.excludeTools === undefined && prev.excludeTools) {
          merged.excludeTools = prev.excludeTools;
        }
        if (raw.companionChrome === undefined && prev.companionChrome) {
          merged.companionChrome = prev.companionChrome;
        }
        return merged;
      });
      cfg.mcpServers = validatedMcpServers;
    }
    if (body.memoryMcp && typeof body.memoryMcp === "object" && !Array.isArray(body.memoryMcp)) {
      const { tokens: _ignoredTokens, ...patchWithoutTokens } = body.memoryMcp;
      cfg.memoryMcp = mergeMemoryMcpConfig(cfg.memoryMcp, patchWithoutTokens);
    }
    if (body.cinema && typeof body.cinema === "object" && !Array.isArray(body.cinema)) {
      cfg.cinema = mergeCinemaConfig(cfg.cinema, body.cinema);
    }
    if (body.perception && typeof body.perception === "object" && !Array.isArray(body.perception)) {
      cfg.perception = mergePerceptionConfig(cfg.perception, body.perception);
    }
    if (body.music && typeof body.music === "object" && !Array.isArray(body.music)) {
      cfg.music = mergeMusicConfig(cfg.music, body.music);
    }
    if (body.hub && typeof body.hub === "object" && !Array.isArray(body.hub)) {
      cfg.hub = mergeHubConfig(cfg.hub, body.hub);
    }
    let webSearchTouched = false;
    if (body.webSearch && typeof body.webSearch === "object" && !Array.isArray(body.webSearch)) {
      cfg.webSearch = mergeWebSearchConfig(cfg.webSearch, body.webSearch);
      webSearchTouched = true;
    }
    if (body.webSearchSecrets !== undefined) {
      webSearchTouched = true;
    }
    const worldWebcamTouched = body.worldWebcamSecrets !== undefined;
    if (Array.isArray(body.disabledTools)) {
      const sanitizedDisabled = body.disabledTools
        .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        .map((t) => t.trim())
        .filter((t) => {
          const reg = deps.toolRegistry?.get(t);
          return !reg || reg.tier !== 1;
        });
      cfg.disabledTools = Array.from(new Set(sanitizedDisabled));
      deps.toolRegistry?.setDisabledTools(cfg.disabledTools);
    }
    if (Array.isArray(body.revokeDeviceIds) && body.revokeDeviceIds.length > 0) {
      const toRevoke = new Set(
        body.revokeDeviceIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0),
      );
      cfg.auth.devices = (cfg.auth.devices ?? []).filter((d) => !toRevoke.has(d.deviceId));
      // 对齐 Spec 04 §1.1：吊销设备后立即踢断其全部活跃 SSE 长连接
      deps.sse?.disconnectDevices(toRevoke);
    }

    let creds: StoredCredentials = { apiKeys: {}, channelTokens: {}, mcpSecrets: {} };
    if (deps.dataDir) {
      creds = await loadCredentials(deps.dataDir);
      let credsChanged = false;
      if (Array.isArray(body.llm?.deleteProviderIds)) {
        for (const pid of body.llm.deleteProviderIds) {
          const cleanPid = typeof pid === "string" ? pid.trim() : "";
          if (!cleanPid) continue;
          if (creds.apiKeys[cleanPid]) {
            delete creds.apiKeys[cleanPid];
            credsChanged = true;
          }
          if (creds.oauth?.[cleanPid]) {
            delete creds.oauth[cleanPid];
            credsChanged = true;
          }
        }
      }
      if (body.credentials && typeof body.credentials === "object") {
        for (const [provider, entry] of Object.entries(body.credentials)) {
          if (entry && typeof entry.apiKey === "string" && entry.apiKey.trim()) {
            creds.apiKeys[provider] = entry.apiKey.trim();
            credsChanged = true;
            const pCfg = cfg.llm?.providers?.[provider];
            if (pCfg && pCfg.authMode === "oauth" && body.llm?.providers?.[provider]?.authMode !== "oauth") {
              pCfg.authMode = "api_key";
            }
          }
        }
      }
      // 兼容客户端通过 llm.apiKeys 扁平字典提交的 API Key
      if (body.llm?.apiKeys && typeof body.llm.apiKeys === "object") {
        for (const [provider, rawKey] of Object.entries(body.llm.apiKeys)) {
          if (typeof rawKey === "string" && rawKey.trim()) {
            creds.apiKeys[provider] = rawKey.trim();
            credsChanged = true;
          }
        }
      }
      if (body.mcpSecrets && typeof body.mcpSecrets === "object") {
        creds.mcpSecrets ??= {};
        for (const [key, value] of Object.entries(body.mcpSecrets)) {
          if (typeof value === "string" && value.trim()) {
            creds.mcpSecrets[key.trim()] = value.trim();
            credsChanged = true;
          }
        }
      }
      if (body.webSearchSecrets && typeof body.webSearchSecrets === "object") {
        const rawKey = body.webSearchSecrets.tavilyApiKey;
        if (rawKey === null || (typeof rawKey === "string" && !rawKey.trim())) {
          if (creds.tavilyApiKey !== undefined) {
            delete creds.tavilyApiKey;
            credsChanged = true;
          }
        } else if (typeof rawKey === "string" && rawKey.trim()) {
          creds.tavilyApiKey = rawKey.trim();
          credsChanged = true;
        }
      }
      if (body.worldWebcamSecrets && typeof body.worldWebcamSecrets === "object") {
        const rawKey = body.worldWebcamSecrets.windyApiKey;
        if (rawKey === null || (typeof rawKey === "string" && !rawKey.trim())) {
          if (creds.windyApiKey !== undefined) {
            delete creds.windyApiKey;
            credsChanged = true;
          }
        } else if (typeof rawKey === "string" && rawKey.trim()) {
          creds.windyApiKey = rawKey.trim();
          credsChanged = true;
        }
      }
      if (body.backupSecrets && typeof body.backupSecrets === "object") {
        const rawPass = body.backupSecrets.passphrase;
        if (rawPass === null || (typeof rawPass === "string" && rawPass.trim().length === 0)) {
          if (creds.backupPassphrase !== undefined) {
            delete creds.backupPassphrase;
            credsChanged = true;
          }
        } else if (typeof rawPass === "string" && rawPass.trim().length > 0) {
          creds.backupPassphrase = rawPass;
          credsChanged = true;
        }
      }
      if (body.notificationSecrets && typeof body.notificationSecrets === "object") {
        creds.channelTokens ??= {};
        const { barkDeviceKey, ntfyToken } = body.notificationSecrets;
        if (typeof barkDeviceKey === "string" && barkDeviceKey.trim()) {
          const keyRef = cfg.notifications?.bark?.deviceKeyRef || "bark_device_key";
          creds.channelTokens[keyRef] = barkDeviceKey.trim();
          if (cfg.notifications?.bark) {
            cfg.notifications.bark.deviceKeyRef = keyRef;
          }
          credsChanged = true;
        }
        if (typeof ntfyToken === "string") {
          const keyRef = cfg.notifications?.ntfy?.credentialKey || "ntfy_token";
          if (ntfyToken.trim()) {
            creds.channelTokens[keyRef] = ntfyToken.trim();
            if (cfg.notifications?.ntfy) {
              cfg.notifications.ntfy.credentialKey = keyRef;
            }
          } else {
            delete creds.channelTokens[keyRef];
          }
          credsChanged = true;
        }
      }
      if (credsChanged) {
        await saveCredentials(deps.dataDir, creds);
      }
      await saveConfig(deps.dataDir, cfg);
    }

    if (diagnosticsUpdated) {
      deps.logger?.updateConfig?.(cfg.diagnostics ?? DEFAULT_DIAGNOSTICS_CONFIG);
    }

    if (validatedMcpServers !== null && deps.mcp) {
      await deps.mcp.reload(validatedMcpServers);
    }

    const nextMemoryMcpEnabled = Boolean(cfg.memoryMcp?.enabled);
    if (prevMemoryMcpEnabled !== nextMemoryMcpEnabled) {
      await deps.onMemoryMcpTransition?.(prevMemoryMcpEnabled, nextMemoryMcpEnabled);
    }

    const hadWebSearchTool = Boolean(deps.toolRegistry?.get("web_search"));
    if (webSearchTouched) {
      deps.onWebSearchUpdated?.(creds);
      const hasWebSearchToolNow = Boolean(deps.toolRegistry?.get("web_search"));
      if (hadWebSearchTool !== hasWebSearchToolNow) {
        staticPrefixDirty = true;
      }
    }
    if (worldWebcamTouched) {
      deps.onWorldWebcamUpdated?.(creds);
    }

    if (chatModelChanged) {
      await deps.engine?.invalidateStaticPrefix("model_switch");
    } else if (staticPrefixDirty) {
      await deps.engine?.invalidateStaticPrefix("config_change");
    }
    deps.onSettingsUpdated?.();
    const identity = deps.dataDir
      ? await readIdentityProfile(deps.dataDir, deps.clock.now(), cfg.timezone)
      : undefined;
    return c.json({ ok: true, settings: sanitizeSettings(cfg, creds, deps, identity) });
  });

  // Ring 1.5 离线通知测试（绕过前台/睡眠窗抑制，直接检测所有已启用通道）
  app.post("/api/v1/notifications/test", async (c) => {
    if (!deps.notifications) {
      return c.json({ error: { code: "NOTIFICATIONS_UNAVAILABLE", message: "通知服务未就绪" } }, 503);
    }
    const res = await deps.notifications.notify(
      {
        kind: "test",
        title: "Psyber 测试通知",
        body: "离线触达通道已连通，静默时段不会打扰你。",
      },
      { bypassSuppression: true },
    );
    return c.json({ ok: true, ...res });
  });

  // Ring 1.5 外部 MCP 生态预设与单服手动重连
  app.get("/api/v1/mcp/presets", (c) => {
    return c.json({ presets: MCP_PRESETS });
  });

  app.post("/api/v1/mcp/:id/reconnect", async (c) => {
    const id = c.req.param("id");
    if (!deps.mcp) {
      return c.json({ error: { code: "MCP_UNAVAILABLE", message: "外部 MCP 管理器未就绪" } }, 503);
    }
    const status = await deps.mcp.reconnect(id);
    if (!status) {
      return c.json({ error: { code: "NOT_FOUND", message: `未找到 MCP 服务器: ${id}` } }, 404);
    }
    return c.json({ ok: true, server: status });
  });

  // Ring 1.5 用户双人状态签（手动心绪短句 + 勿扰开关，勿扰开启时抑制非紧急主动 wake）
  app.get("/api/v1/user-status", (c) => {
    const cfg = deps.getConfig();
    return c.json({
      moodText: cfg.userStatus?.moodText ?? null,
      undisturbed: cfg.userStatus?.undisturbed === true,
      updatedAt: cfg.userStatus?.updatedAt ?? 0,
    });
  });

  app.patch("/api/v1/user-status", async (c) => {
    let body: { moodText?: string | null; undisturbed?: boolean };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const cfg = deps.getConfig();
    const prev = cfg.userStatus ?? { moodText: null, undisturbed: false, updatedAt: 0 };
    let moodText = prev.moodText;
    if (body.moodText !== undefined) {
      if (body.moodText === null) {
        moodText = null;
      } else if (typeof body.moodText === "string") {
        const trimmed = body.moodText.trim();
        moodText = trimmed ? trimmed.slice(0, 60) : null;
      } else {
        return c.json(
          { error: { code: "INVALID_USER_STATUS", message: "moodText 须为字符串或 null" } },
          400,
        );
      }
    }
    let undisturbed = prev.undisturbed;
    if (body.undisturbed !== undefined) {
      if (typeof body.undisturbed !== "boolean") {
        return c.json(
          { error: { code: "INVALID_USER_STATUS", message: "undisturbed 须为布尔值" } },
          400,
        );
      }
      undisturbed = body.undisturbed;
    }
    const updatedAt = deps.clock.now();
    cfg.userStatus = { moodText, undisturbed, updatedAt };
    if (deps.dataDir) {
      await saveConfig(deps.dataDir, cfg);
    }
    deps.onUserStatusUpdated?.();
    deps.sse?.emit("user_status.updated", { moodText, undisturbed, updatedAt });
    return c.json({ moodText, undisturbed, updatedAt });
  });

  // 官方白名单 OAuth 一键授权（仅限 OpenAI Sign in with ChatGPT 与 OpenRouter OAuth PKCE）
  const oauthManager =
    deps.oauthManager ??
    (deps.dataDir
      ? new OAuthSessionManager({
          dataDir: deps.dataDir,
          getConfig: deps.getConfig,
          oauthResolver: deps.oauthResolver,
          onSettingsUpdated: deps.onSettingsUpdated,
          now: () => deps.clock.now(),
        })
      : null);

  app.get("/api/v1/llm/oauth/providers", (c) => {
    return c.json({ providers: OFFICIAL_OAUTH_PROVIDERS });
  });

  app.post("/api/v1/llm/oauth/start", async (c) => {
    if (!oauthManager) {
      return c.json({ error: { code: "OAUTH_UNAVAILABLE", message: "当前实例未配置数据目录，无法启动授权" } }, 503);
    }
    let body: { kind?: string; providerId?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const rawKind = typeof body.kind === "string" ? body.kind.trim().toLowerCase() : "";
    if (!isOfficialOAuthKind(rawKind)) {
      return c.json(
        {
          error: {
            code: "UNSUPPORTED_OAUTH_PROVIDER",
            message: "为保护账号安全，仅支持官方白名单授权：openai（Sign in with ChatGPT）与 openrouter",
          },
        },
        400,
      );
    }
    const providerId =
      typeof body.providerId === "string" && body.providerId.trim()
        ? body.providerId.trim().slice(0, 64)
        : undefined;
    const session = await oauthManager.start({ kind: rawKind, providerId });
    return c.json(session, 202);
  });

  app.get("/api/v1/llm/oauth/sessions/:sessionId", (c) => {
    if (!oauthManager) {
      return c.json({ error: { code: "OAUTH_UNAVAILABLE", message: "授权服务未就绪" } }, 503);
    }
    const session = oauthManager.getSession(c.req.param("sessionId").trim());
    if (!session) {
      return c.json({ error: { code: "NOT_FOUND", message: "授权会话不存在或已过期" } }, 404);
    }
    return c.json(session);
  });

  app.post("/api/v1/llm/oauth/sessions/:sessionId/submit", async (c) => {
    if (!oauthManager) {
      return c.json({ error: { code: "OAUTH_UNAVAILABLE", message: "授权服务未就绪" } }, 503);
    }
    let body: { input?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const input = typeof body.input === "string" ? body.input : "";
    const res = oauthManager.submitManualInput(c.req.param("sessionId").trim(), input);
    if (!res.ok) {
      return c.json({ error: { code: "INVALID_OAUTH_INPUT", message: res.error } }, 400);
    }
    return c.json({ ok: true });
  });

  app.delete("/api/v1/llm/oauth/sessions/:sessionId", (c) => {
    if (!oauthManager) {
      return c.json({ error: { code: "OAUTH_UNAVAILABLE", message: "授权服务未就绪" } }, 503);
    }
    const cancelled = oauthManager.cancel(c.req.param("sessionId").trim());
    return c.json({ ok: true, cancelled });
  });

  app.post("/api/v1/llm/oauth/disconnect", async (c) => {
    if (!oauthManager) {
      return c.json({ error: { code: "OAUTH_UNAVAILABLE", message: "授权服务未就绪" } }, 503);
    }
    let body: { providerId?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const providerId = typeof body.providerId === "string" ? body.providerId.trim() : "";
    if (!providerId) {
      return c.json({ error: { code: "INVALID_REQUEST", message: "缺少 providerId" } }, 400);
    }
    const res = await oauthManager.disconnect(providerId);
    const cfg = deps.getConfig();
    const creds = deps.dataDir
      ? await loadCredentials(deps.dataDir)
      : { apiKeys: {}, channelTokens: {}, mcpSecrets: {} };
    const identity = deps.dataDir
      ? await readIdentityProfile(deps.dataDir, deps.clock.now(), cfg.timezone)
      : undefined;
    return c.json({
      ...res,
      settings: sanitizeSettings(cfg, creds, deps, identity),
    });
  });

  // Ring 1.5 模型自动发现与一键连通测试（Spec 11 透出 resolvedCapabilities 与分级多模态探针）
  app.get("/api/v1/llm/models", async (c) => {
    const provider = c.req.query("provider")?.trim() || undefined;
    const creds: StoredCredentials = deps.dataDir
      ? await loadCredentials(deps.dataDir)
      : { apiKeys: {}, channelTokens: {}, mcpSecrets: {} };
    const models = await discoverProviderModels(
      deps.getConfig(),
      creds,
      provider,
      deps.fetchImpl,
      deps.modelCatalog,
      {
        dataDir: deps.dataDir,
        oauthResolver: deps.oauthResolver,
        probeCache: deps.probeCache,
      },
    );
    return c.json({ models });
  });

  // 手动同步 models.dev 模型元数据目录到本地缓存
  app.post("/api/v1/llm/catalog/sync", async (c) => {
    if (!deps.modelCatalog) {
      return c.json({ error: { code: "CATALOG_UNAVAILABLE", message: "模型目录服务未就绪" } }, 503);
    }
    const res = await deps.modelCatalog.syncFromRemote({
      fetchImpl: deps.fetchImpl,
      nowMs: deps.clock.now(),
    });
    return c.json(res, res.ok ? 200 : 502);
  });

  app.post("/api/v1/llm/test", async (c) => {
    let body: { provider?: string; model?: string; probe?: unknown; force?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const providerId = typeof body.provider === "string" ? body.provider.trim() : "";
    const modelId = typeof body.model === "string" ? body.model.trim() : "";
    if (!providerId || !modelId) {
      return c.json({ error: { code: "INVALID_REQUEST", message: "缺少 provider 或 model" } }, 400);
    }
    let probe: ProbeTargetModality[] | undefined;
    if (body.probe !== undefined) {
      if (!Array.isArray(body.probe)) {
        return c.json({ error: { code: "INVALID_REQUEST", message: "probe 必须为字符串数组" } }, 400);
      }
      const allowed = new Set<ProbeTargetModality>(["text", "image", "audio", "video"]);
      const parsed: ProbeTargetModality[] = [];
      for (const item of body.probe) {
        if (typeof item !== "string" || !allowed.has(item as ProbeTargetModality)) {
          return c.json(
            { error: { code: "INVALID_REQUEST", message: `probe 包含非法模态：${String(item)}` } },
            400,
          );
        }
        parsed.push(item as ProbeTargetModality);
      }
      if (parsed.length > 0) probe = parsed;
    }
    const force = body.force === true;
    const creds: StoredCredentials = deps.dataDir
      ? await loadCredentials(deps.dataDir)
      : { apiKeys: {}, channelTokens: {}, mcpSecrets: {} };
    const result = await testModelConnection({
      config: deps.getConfig(),
      creds,
      providerId,
      modelId,
      dataDir: deps.dataDir,
      oauthResolver: deps.oauthResolver,
      catalog: deps.modelCatalog,
      probeCache: deps.probeCache,
      probe,
      force,
      clientFactory: deps.llmTestClientFactory,
      fetchImpl: deps.fetchImpl,
      logger: deps.logger,
      telemetry: deps.telemetry,
      clock: deps.clock,
    });
    return c.json(result);
  });

  // Ring 1.5 / Spec 15 §3.5 设置页双口径消耗统计（?days=1|7|30|90&scope=chat|all）
  app.get("/api/v1/usage/stats", (c) => {
    const cfg = deps.getConfig();
    const rawDays = c.req.query("days")?.trim();
    const parsedDays = rawDays && /^\d+$/.test(rawDays) ? Number(rawDays) : undefined;
    const rawScope = c.req.query("scope")?.trim() || "chat";
    if (rawScope === "chat") {
      return c.json({
        scope: "chat",
        unit: "turns",
        coverageSince: null,
        ...deps.events.getUsageStats(cfg.timezone, { days: parsedDays }),
      });
    }
    if (rawScope === "all") {
      if (!deps.telemetry) {
        return c.json(
          { error: { code: "TELEMETRY_UNAVAILABLE", message: "全场景调用统计服务尚未就绪" } },
          503,
        );
      }
      return c.json(deps.telemetry.getAllScopeUsageStats(cfg.timezone, { days: parsedDays }));
    }
    return c.json(
      { error: { code: "INVALID_SCOPE", message: "scope 参数仅支持 chat 或 all" } },
      400,
    );
  });

  // Ring 1.5 双人头像上传（POST /api/v1/avatars/:who，上限 5 MB，落盘 media/ 且 pinned = 1）
  app.post("/api/v1/avatars/:who", async (c) => {
    const who = c.req.param("who");
    if (who !== "user" && who !== "resident") {
      return c.json({ error: { code: "INVALID_AVATAR_TARGET", message: "头像目标仅支持 user 或 resident" } }, 400);
    }
    const mediaStore =
      deps.media ?? (deps.db && deps.dataDir ? new MediaStore(deps.db, deps.dataDir) : null);
    if (!mediaStore) {
      return c.json({ error: { code: "MEDIA_UNAVAILABLE", message: "媒体仓未就绪" } }, 503);
    }
    const formData = await c.req.formData().catch(() => null);
    const file = formData?.get("file");
    if (!(file instanceof File)) {
      return c.json({ error: { code: "MISSING_FILE", message: "缺少 multipart file 字段" } }, 400);
    }
    const maxAvatarBytes = 5 * 1024 * 1024;
    if (file.size > maxAvatarBytes) {
      return c.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "头像图片大小超过 5 MB 上限" } }, 413);
    }
    const mimeType = file.type || "image/png";
    if (!mimeType.startsWith("image/")) {
      return c.json({ error: { code: "INVALID_MEDIA_TYPE", message: "头像仅支持图片格式" } }, 400);
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const saved = await mediaStore.save({
      bytes,
      mimeType,
      origin: "user_upload",
      nowMs: deps.clock.now(),
      pinned: true,
    });
    const cfg = deps.getConfig();
    cfg.avatars = {
      ...(cfg.avatars ?? {}),
      ...(who === "user" ? { userHash: saved.hash } : { residentHash: saved.hash }),
    };
    if (deps.dataDir) {
      await saveConfig(deps.dataDir, cfg);
    }
    deps.sse?.emit("avatars.updated", {
      ...(cfg.avatars.userHash ? { userUrl: `/api/v1/media/${cfg.avatars.userHash}` } : {}),
      ...(cfg.avatars.residentHash
        ? { residentUrl: `/api/v1/media/${cfg.avatars.residentHash}` }
        : {}),
    });
    return c.json({
      who,
      hash: saved.hash,
      url: saved.url,
    });
  });

  // 对外记忆 MCP 专属访问令牌签发与吊销（明文仅创建时返回一次，落盘仅存 SHA-256 哈希）
  app.post("/api/v1/memory-mcp/tokens", async (c) => {
    let body: { name?: unknown; accessMode?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 48) {
      return c.json(
        { error: { code: "INVALID_REQUEST", message: "令牌名称 name 须为 1..48 字符" } },
        400,
      );
    }
    let accessMode: MemoryMcpAccessMode | undefined;
    if (body.accessMode !== undefined) {
      if (body.accessMode !== "read_only" && body.accessMode !== "read_write") {
        return c.json(
          { error: { code: "INVALID_REQUEST", message: "accessMode 须为 read_only 或 read_write" } },
          400,
        );
      }
      accessMode = body.accessMode;
    }

    const createdAt = deps.clock.now();
    const { rawToken, entry: tokenEntry } = issueMemoryMcpToken(name, createdAt, accessMode);

    const cfg = deps.getConfig();
    const current = mergeMemoryMcpConfig(cfg.memoryMcp);
    cfg.memoryMcp = mergeMemoryMcpConfig(current, {
      tokens: [...current.tokens, tokenEntry],
    });
    if (deps.dataDir) {
      await saveConfig(deps.dataDir, cfg);
    }

    return c.json(
      {
        ok: true,
        token: rawToken,
        tokenInfo: {
          id: tokenEntry.id,
          name: tokenEntry.name,
          ...(tokenEntry.accessMode ? { accessMode: tokenEntry.accessMode } : {}),
          createdAt: tokenEntry.createdAt,
        },
        endpoint: "/mcp",
      },
      201,
    );
  });

  app.delete("/api/v1/memory-mcp/tokens/:id", async (c) => {
    const id = c.req.param("id").trim();
    const cfg = deps.getConfig();
    const current = mergeMemoryMcpConfig(cfg.memoryMcp);
    const nextTokens = current.tokens.filter((t) => t.id !== id);
    if (nextTokens.length === current.tokens.length) {
      return c.json({ error: { code: "NOT_FOUND", message: `未找到记忆 MCP 令牌: ${id}` } }, 404);
    }
    cfg.memoryMcp = mergeMemoryMcpConfig(current, { tokens: nextTokens });
    if (deps.dataDir) {
      await saveConfig(deps.dataDir, cfg);
    }
    return c.json({ ok: true, revokedId: id });
  });

  // Ring 2 伴生余光感知上报（iPhone 快捷指令 / 桌面端）与透明感知账本
  app.post("/api/v1/perception/report", async (c) => {
    if (!deps.perception) {
      return c.json({ error: { code: "PERCEPTION_UNAVAILABLE", message: "感知服务未就绪" } }, 503);
    }
    let body: Record<string, unknown>;
    try {
      const parsed = await c.req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json({ error: { code: "INVALID_JSON", message: "请求体必须为 JSON 对象" } }, 400);
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }

    try {
      const res = await deps.perception.ingestReport(body);
      return c.json({
        ok: true,
        recorded: res.recorded,
        changed: res.changed,
        events: res.events.map((e) => ({
          id: e.id,
          domain: e.domain,
          eventType: e.eventType,
          summary: e.summary,
          at: e.at,
        })),
      });
    } catch (err) {
      if (err instanceof PerceptionError) {
        return c.json(
          { error: { code: err.code, message: err.message } },
          err.status as 400 | 403,
        );
      }
      throw err;
    }
  });

  app.get("/api/v1/perception/ledger", (c) => {
    if (!deps.perception) {
      return c.json({ error: { code: "PERCEPTION_UNAVAILABLE", message: "感知服务未就绪" } }, 503);
    }
    const rawLimit = Number(c.req.query("limit") ?? 50);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 50;
    const scheduleView = deps.getResidentScheduleView?.();
    const triggerCount = scheduleView?.schedule?.triggers.length ?? 0;
    return c.json(deps.perception.getLedger({ limit, triggerCount }));
  });

  app.delete("/api/v1/perception/ledger/:scope", async (c) => {
    if (!deps.perception) {
      return c.json({ error: { code: "PERCEPTION_UNAVAILABLE", message: "感知服务未就绪" } }, 503);
    }
    const rawScope = c.req.param("scope").trim().toLowerCase();
    const validScopes = new Set<PerceptionLedgerScope>([
      "desk",
      "place",
      "phone",
      "weather",
      "music",
      "routine",
      "ambient",
      "presence",
      "calendar_busy",
      "habit",
      "mobile",
      "all",
    ]);
    if (!validScopes.has(rawScope as PerceptionLedgerScope)) {
      return c.json(
        {
          error: {
            code: "INVALID_SCOPE",
            message: `不支持的擦除域「${rawScope}」，可选：desk / place / phone / weather / music / routine / ambient / presence / calendar_busy / habit / mobile / all`,
          },
        },
        400,
      );
    }
    const res = await deps.perception.clearLedger(rawScope as PerceptionLedgerScope);
    return c.json({ ok: true, scope: rawScope, deletedCount: res.deletedCount });
  });

  app.post("/api/v1/perception/ledger/habit/recompute", (c) => {
    if (!deps.perception) {
      return c.json({ error: { code: "PERCEPTION_UNAVAILABLE", message: "感知服务未就绪" } }, 503);
    }
    try {
      const habitProfile = deps.perception.recomputeHabitProfile();
      return c.json({ ok: true, habitProfile });
    } catch (err) {
      if (err instanceof PerceptionError) {
        return c.json(
          { error: { code: err.code, message: err.message } },
          err.status as 400 | 403,
        );
      }
      throw err;
    }
  });

  // Spec 06 · 周期脉冲唤醒门控只读调试日志（绝不进入主聊天 UI，供开发者离线回放与校准阈值）
  app.get("/api/v1/pulse", async (c) => {
    const rawLimit = Number(c.req.query("limit") ?? 20);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 20;
    const cfg = deps.getConfig();
    if (!deps.dataDir) {
      return c.json({
        config: mergePulseConfig(cfg.pulse),
        recent: [],
        stats: {
          total: 0,
          passed: 0,
          blocked: 0,
          skipped: 0,
          shadowPassed: 0,
          replied: 0,
          silent: 0,
          errors: 0,
          fallbacks: 0,
        },
      });
    }
    return c.json(await readPulseDebugView(deps.dataDir, cfg.pulse, limit));
  });

  // 自动云端备份状态、手动触发与一键加密导入导出
  app.get("/api/v1/backup/status", async (c) => {
    if (!deps.dataDir) {
      return c.json({ error: { code: "BACKUP_UNAVAILABLE", message: "当前实例未配置数据目录" } }, 503);
    }
    const cfg = deps.getConfig();
    const creds = await loadCredentials(deps.dataDir);
    const status = await getCloudBackupStatus({
      dataDir: deps.dataDir,
      config: cfg,
      passphraseConfigured: Boolean(creds.backupPassphrase?.trim()),
      lastRun: deps.getLastCloudBackupRun?.(),
    });
    return c.json(status);
  });

  app.post("/api/v1/backup/run", async (c) => {
    if (!deps.dataDir || !deps.db) {
      return c.json({ error: { code: "BACKUP_UNAVAILABLE", message: "数据库或数据目录未就绪" } }, 503);
    }
    let body: { passphrase?: unknown; dryRun?: unknown } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) body = JSON.parse(text) as typeof body;
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const cfg = deps.getConfig();
    const creds = await loadCredentials(deps.dataDir);
    const passphrase =
      typeof body.passphrase === "string" && body.passphrase.trim().length > 0
        ? body.passphrase
        : (creds.backupPassphrase ?? "");
    const dryRun = body.dryRun === true;
    if (!dryRun && (passphrase.trim().length === 0 || passphrase.length < MIN_BACKUP_PASSPHRASE_LENGTH)) {
      return c.json(
        {
          error: {
            code: "PASSPHRASE_REQUIRED",
            message: `请先设置至少 ${MIN_BACKUP_PASSPHRASE_LENGTH} 位的备份加密口令`,
          },
        },
        400,
      );
    }
    try {
      const result = await performCloudBackup({
        db: deps.db,
        dataDir: deps.dataDir,
        clock: deps.clock,
        config: cfg,
        passphrase: passphrase || "dry-run-placeholder",
        dryRun,
      });
      if (!result) {
        return c.json(
          { error: { code: "BACKUP_IN_FLIGHT", message: "当前已有云端备份任务正在进行中，请稍候" } },
          409,
        );
      }
      if (!dryRun) {
        deps.setLastCloudBackupRun?.({
          ok: result.ok,
          at: result.createdAt,
          snapshotFilename: result.snapshotFilename,
          snapshotBytes: result.snapshotBytes,
          copiedAssets: result.assets.copiedFiles,
        });
      }
      return c.json(result);
    } catch (err) {
      if (err instanceof BackupError) {
        if (!dryRun && err.status >= 500) {
          deps.setLastCloudBackupRun?.({ ok: false, at: deps.clock.now(), error: err.message });
        }
        return c.json(
          { error: { code: err.code, message: err.message } },
          err.status as 400 | 403 | 404 | 409 | 413 | 500,
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      if (!dryRun) {
        deps.setLastCloudBackupRun?.({ ok: false, at: deps.clock.now(), error: message });
      }
      return c.json({ error: { code: "BACKUP_FAILED", message } }, 500);
    }
  });

  app.post("/api/v1/backup/export", async (c) => {
    if (!deps.dataDir || !deps.db) {
      return c.json({ error: { code: "BACKUP_UNAVAILABLE", message: "数据库或数据目录未就绪" } }, 503);
    }
    let body: { passphrase?: unknown } = {};
    try {
      const text = await c.req.text();
      if (text.trim()) body = JSON.parse(text) as typeof body;
    } catch {
      return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
    }
    const cfg = deps.getConfig();
    const creds = await loadCredentials(deps.dataDir);
    const passphrase =
      typeof body.passphrase === "string" && body.passphrase.trim().length > 0
        ? body.passphrase
        : (creds.backupPassphrase ?? "");
    if (passphrase.trim().length === 0 || passphrase.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
      return c.json(
        {
          error: {
            code: "PASSPHRASE_REQUIRED",
            message: `请先设置至少 ${MIN_BACKUP_PASSPHRASE_LENGTH} 位的加密口令，或在导出时临时输入口令`,
          },
        },
        400,
      );
    }
    try {
      const { bytes, filename } = await createEncryptedCoreSnapshotBytes({
        db: deps.db,
        dataDir: deps.dataDir,
        clock: deps.clock,
        config: cfg,
        passphrase,
      });
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${filename}"`,
          "x-psyber-backup-filename": filename,
          "cache-control": "no-store",
        },
      });
    } catch (err) {
      if (err instanceof BackupError) {
        return c.json(
          { error: { code: err.code, message: err.message } },
          err.status as 400 | 403 | 404 | 409 | 413 | 500,
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: { code: "EXPORT_FAILED", message } }, 500);
    }
  });

  app.post("/api/v1/backup/import", async (c) => {
    if (!deps.dataDir) {
      return c.json({ error: { code: "BACKUP_UNAVAILABLE", message: "当前实例未配置数据目录" } }, 503);
    }
    const contentType = (c.req.header("content-type") ?? "").toLowerCase();
    const creds = await loadCredentials(deps.dataDir);
    let encryptedBytes: Uint8Array | null = null;
    let passphrase = "";
    let assetsDir: string | undefined;

    if (contentType.includes("multipart/form-data")) {
      const rawContentLength = Number(c.req.header("content-length") ?? "");
      if (
        Number.isFinite(rawContentLength) &&
        rawContentLength > MAX_BACKUP_UPLOAD_BYTES + 1024 * 1024
      ) {
        return c.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "备份包体积超过 512 MB 上限" } }, 413);
      }
      const formData = await c.req.formData().catch(() => null);
      const file = formData?.get("file");
      if (!(file instanceof File)) {
        return c.json({ error: { code: "MISSING_FILE", message: "缺少备份快照文件（file 字段）" } }, 400);
      }
      if (file.size > MAX_BACKUP_UPLOAD_BYTES) {
        return c.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "备份包体积超过 512 MB 上限" } }, 413);
      }
      encryptedBytes = new Uint8Array(await file.arrayBuffer());
      const rawPass = formData?.get("passphrase");
      passphrase =
        typeof rawPass === "string" && rawPass.trim().length > 0
          ? rawPass
          : (creds.backupPassphrase ?? "");
    } else {
      let body: { snapshotPath?: unknown; passphrase?: unknown; restoreAssets?: unknown };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: { code: "INVALID_JSON", message: "请求体不是合法 JSON" } }, 400);
      }
      const rawPath = typeof body.snapshotPath === "string" ? body.snapshotPath.trim() : "";
      if (!rawPath) {
        return c.json({ error: { code: "MISSING_SNAPSHOT", message: "缺少 snapshotPath 或上传文件" } }, 400);
      }
      if (/[\0\r\n]/.test(rawPath)) {
        return c.json({ error: { code: "INVALID_SNAPSHOT_PATH", message: "快照路径包含非法字符" } }, 400);
      }

      // 严控 snapshotPath 白名单：仅允许真实路径位于当前实例云端备份 snapshots/ 目录内的普通文件
      const cfg = deps.getConfig();
      const resolvedRootDir = resolveCloudBackupRootDir(
        mergeBackupConfig(cfg.backup).cloud.targetDir,
        cfg.instanceId,
      );
      const allowedSnapshotsDir = path.join(resolvedRootDir, "snapshots");
      const realSnapshotsDir = await fs.realpath(allowedSnapshotsDir).catch(() => null);
      if (!realSnapshotsDir) {
        return c.json(
          { error: { code: "NOT_FOUND", message: "云端备份快照目录不存在，请先执行备份或直接上传文件" } },
          404,
        );
      }

      const resolvedCandidate = path.resolve(expandHomePath(rawPath));
      const lstat = await fs.lstat(resolvedCandidate).catch(() => null);
      if (!lstat) {
        return c.json({ error: { code: "NOT_FOUND", message: "找不到指定的云端快照文件" } }, 404);
      }
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return c.json(
          { error: { code: "INVALID_SNAPSHOT_PATH", message: "仅允许从云端快照目录内的普通文件恢复" } },
          403,
        );
      }
      const realCandidate = await fs.realpath(resolvedCandidate).catch(() => null);
      if (
        !realCandidate ||
        !isPathInsideDir(realSnapshotsDir, realCandidate) ||
        path.dirname(realCandidate) !== realSnapshotsDir
      ) {
        return c.json(
          {
            error: {
              code: "FORBIDDEN_SNAPSHOT_PATH",
              message: "仅允许恢复当前实例云端快照目录（snapshots/）内的文件，其他本机文件请使用上传或 CLI",
            },
          },
          403,
        );
      }
      if (lstat.size > MAX_BACKUP_UPLOAD_BYTES) {
        return c.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "备份包体积超过 512 MB 上限" } }, 413);
      }
      try {
        encryptedBytes = await fs.readFile(realCandidate);
      } catch {
        return c.json({ error: { code: "NOT_FOUND", message: "读取云端快照文件失败" } }, 404);
      }
      passphrase =
        typeof body.passphrase === "string" && body.passphrase.trim().length > 0
          ? body.passphrase
          : (creds.backupPassphrase ?? "");
      if (body.restoreAssets !== false) {
        assetsDir = path.join(path.dirname(realSnapshotsDir), "assets");
      }
    }

    if (passphrase.trim().length === 0) {
      return c.json(
        { error: { code: "PASSPHRASE_REQUIRED", message: "请输入解密口令，或先在设置中保存备份口令" } },
        400,
      );
    }

    try {
      const res = await stageEncryptedSnapshotRestore({
        encryptedBytes,
        targetDataDir: deps.dataDir,
        passphrase,
        assetsDir,
        nowMs: deps.clock.now(),
      });
      return c.json({
        ok: true,
        staged: true,
        restartRequired: true,
        restartRecommended: true,
        restoredDay: res.manifest.localDay,
        instanceId: res.manifest.instanceId,
        restoredItems: res.restoredItems,
        restoredAssetFiles: 0,
      });
    } catch (err) {
      if (err instanceof BackupError) {
        return c.json(
          { error: { code: err.code, message: err.message } },
          err.status as 400 | 403 | 404 | 409 | 413 | 500,
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: { code: "RESTORE_FAILED", message } }, 500);
    }
  });
}
