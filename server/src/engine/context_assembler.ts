import {
  localDateTime,
  localDay,
  localWeekday,
  vagueMomentWhen,
  vagueWhen,
} from "../core/clock.ts";
import { detectServiceDevice } from "../core/config.ts";
import {
  computePrefixHash,
  doesProviderSupportPromptCache,
  type PrefixCacheTraceMeta,
  type PrefixResetReason,
} from "../core/telemetry.ts";
import { foldHistoricalToolResult } from "./tool_result_folding.ts";
import { readPrompt, renderPromptVariables, stripFrontmatter } from "../core/prompts.ts";
import { redactSecrets } from "../core/redact.ts";
import type { MediaModality, ResolvedModelCapabilities } from "../llm/capabilities.ts";
import type {
  ChatAudioContent,
  ChatImageContent,
  ChatMessage,
  ChatToolCall,
  ChatUserContent,
  ChatVideoContent,
} from "../llm/client.ts";
import { executeModalityRoute } from "../llm/modality_router.ts";
import { renderUpcomingDatesBlock } from "../memory/dates.ts";
import { splitStateMarkdown } from "../memory/frontmatter.ts";
import { parseSelfIdentity, readIdentityProfile } from "../memory/genesis.ts";
import {
  cloneTurnRecallTraces,
  recallMemories,
  type RecalledLessonPin,
} from "../memory/recall.ts";
import { computeSituationTimeSlot } from "../memory/lesson_lifecycle.ts";
import {
  normalizeLessonActivity,
  type LessonMood,
  type LessonSituation,
  type RecallSituationContext,
} from "../memory/lesson_slots.ts";
import { isAmbientWorkday, loadCalendarOverridesSync } from "../perception/ambient.ts";
import { renderCircadianState } from "../mood/circadian.ts";
import type { ActiveSessionRecord, StoredEvent } from "../store/events.ts";
import { parseMessageBlocks, renderBlocksForHistory } from "../expression/express.ts";
import type { VideoClipDigestInput, VoiceClipDigestInput } from "./digest.ts";
import { STYLE_ANCHOR_MAX_CHARS } from "../memory/tools.ts";
import {
  clipCodePoints,
  DOOR_NOTE_HISTORY_PREFIX,
  formatHistoryUserContentWithSticker,
  formatPrefixDeltaSummary,
  formatShortTermStateInline,
  formatUserTextWithVoice,
  getEventEnvelopePrefix,
  isTruthyEnvFlag,
  readOptionalMemoryFile,
  renderPinnedLessonsBlock,
  sanitizeInlineStickerField,
  STATIC_PREFIX_PATHS,
  STICKER_INJECT_LIMIT,
  STICKER_INJECT_MAX_CHARS,
  stripUpcomingDatesWrapper,
  type DirectEngineDeps,
  type SessionBaselineSnapshot,
} from "./turn_helpers.ts";

export interface ContextAssemblerHost {
  getActiveState: () => ActiveSessionRecord;
  setActiveState: (next: ActiveSessionRecord) => void;
  getQueuedUserEventIds: () => ReadonlySet<string>;
  getEffectiveChatCapabilities: () => ResolvedModelCapabilities;
  getExplicitDigestCapabilities: () => ResolvedModelCapabilities | null;
  getSyncProxyCapabilities: (modality: MediaModality) => ResolvedModelCapabilities | null;
  summarizeImagesForSyncProxy: (req: {
    images: ChatImageContent[];
    contextHint?: string;
    isVideoKeyframes?: boolean;
    durationSec?: number;
    signal?: AbortSignal;
  }) => Promise<string | null>;
  summarizeAudioForSyncProxy: (req: {
    audioBase64: string;
    mimeType: string;
    durationSec: number;
    source?: "mic" | "system_audio" | "music_track";
    mode?: "clip" | "music_full";
    trackLabel?: string;
    userText?: string;
    signal?: AbortSignal;
  }) => Promise<string | null>;
  isExplicitAudioDigestAvailable: () => boolean;
  scheduleAttachmentDigest: (opts: {
    eventId: string;
    attachments?: string[];
    videoClip?: VideoClipDigestInput;
    voiceClip?: VoiceClipDigestInput;
    userText?: string;
    force?: boolean;
  }) => Promise<string | null> | null;
  awaitJobOrAbort: <T>(job: Promise<T>, signal?: AbortSignal) => Promise<T | null>;
}

/**
 * 三明治上下文拼装器：
 * - Static Prefix（Layer 1 `<session_baseline>` 与 `<continuity>` 会话级锁死）
 * - Segment 2 Append-Only History 回放与前缀锁缓存
 * - Layer 2 一次性 `<turn_event>` 增量采集与差分摘要
 * - Segment 3 Dynamic Tail（`<runtime_context>`、召回、多模态路由与活跃活动注入）
 */
export class DirectContextAssembler {
  private staticPrefixSnapshot: string | null = null;
  private pendingPrefixResetReason: PrefixResetReason | null = "restart";
  private readonly lastPrefixBySession = new Map<
    string,
    { prefixHash: string; modelKey: string; lastTurnAtMs: number }
  >();
  private sessionBaselineSnapshot: SessionBaselineSnapshot | null = null;
  private pendingInitialBaselinePersist: {
    sessionId: string;
    baseline: string;
    snapshot: SessionBaselineSnapshot;
  } | null = null;
  private lastAnnouncedStateLongTerm: string | null = null;
  private prefixDeltaStateLongTerm: string | null = null;
  private readonly lastAnnouncedPrefixBodies = new Map<string, string>();
  private injectedStickerIds = new Set<string>();
  private readonly prefixDelta = new Map<string, string>();
  /** 当前会话已渲染过的历史用户消息前缀锁（防异步 digest 晚到中途改写历史击穿 Prompt Cache） */
  private readonly historyUserContentCache = new Map<string, string>();
  /** 当前会话已渲染过的历史工具返回前缀锁（防盘中热改折叠配置中途改写历史击穿 Prompt Cache） */
  private readonly historyToolResultCache = new Map<string, string>();
  /** 未编辑用户消息的召回结果缓存（API 报错重试 / reroll 复用，避免重复调用 Embedding/Decision） */
  private readonly turnRecallCache = new Map<
    string,
    {
      sessionId: string;
      query: string;
      activityHint: string;
      sourceTurnId: string;
      recallCount: number;
      renderedBlock: string | null;
      lessonPins?: RecalledLessonPin[];
    }
  >();

  constructor(
    private readonly deps: DirectEngineDeps,
    private readonly host: ContextAssemblerHost,
  ) {}

  resetStaticPrefixCache(reason?: PrefixResetReason): void {
    this.staticPrefixSnapshot = null;
    if (reason !== undefined) {
      this.pendingPrefixResetReason = reason;
    }
    this.sessionBaselineSnapshot = null;
    this.pendingInitialBaselinePersist = null;
    this.lastAnnouncedStateLongTerm = null;
    this.prefixDeltaStateLongTerm = null;
    this.lastAnnouncedPrefixBodies.clear();
    this.injectedStickerIds.clear();
  }

  /**
   * 构造首步请求的 Static Prefix 稳定性与缓存观测元数据（消耗 pendingPrefixResetReason）。
   * 不在此处写入 lastPrefixBySession，待首步发包完成后再调用 commitTurnPrefixSent 避免失败重试污染基线。
   */
  buildTurnPrefixMeta(params: {
    sessionId: string;
    systemPrompt: string;
    continuityChars: number;
    historyChars: number;
    runtimeChars: number;
    recallChars: number;
    provider?: string;
    model?: string;
    providerKind?: string;
    nowMs: number;
  }): PrefixCacheTraceMeta {
    const prefixHash = computePrefixHash(params.systemPrompt);
    const provider = params.provider?.trim() || "unknown";
    const model = params.model?.trim() || "unknown";
    const modelKey = `${provider}:${model}`;
    const prev = this.lastPrefixBySession.get(params.sessionId);

    let sameSessionAndModel = false;
    let prefixChanged = false;
    let resetReason: PrefixResetReason | null = this.pendingPrefixResetReason;
    let prevTurnGapSec: number | null = null;

    if (!prev) {
      sameSessionAndModel = false;
      prefixChanged = false;
      resetReason = resetReason ?? "session_start";
    } else {
      prevTurnGapSec = Math.max(0, Math.floor((params.nowMs - prev.lastTurnAtMs) / 1000));
      prefixChanged = prev.prefixHash !== prefixHash;
      if (prev.modelKey !== modelKey) {
        sameSessionAndModel = false;
        resetReason = resetReason ?? "model_switch";
      } else {
        sameSessionAndModel = true;
      }
    }
    this.pendingPrefixResetReason = null;

    return {
      prefixHash,
      prefixChanged,
      resetReason,
      prevTurnGapSec,
      providerSupportsCache: doesProviderSupportPromptCache(
        provider,
        model,
        params.providerKind,
      ),
      sameSessionAndModel,
      targetModelKey: modelKey,
      contextChars: {
        system: params.systemPrompt.length,
        continuity: params.continuityChars,
        history: params.historyChars,
        runtime: params.runtimeChars,
        recall: params.recallChars,
      },
    };
  }

  commitTurnPrefixSent(params: {
    sessionId: string;
    prefixHash?: string;
    provider?: string;
    model?: string;
    nowMs: number;
  }): void {
    if (!params.prefixHash) return;
    const provider = params.provider?.trim() || "unknown";
    const model = params.model?.trim() || "unknown";
    if (this.lastPrefixBySession.size >= 64) {
      const oldest = this.lastPrefixBySession.keys().next().value;
      if (oldest !== undefined) this.lastPrefixBySession.delete(oldest);
    }
    this.lastPrefixBySession.set(params.sessionId, {
      prefixHash: params.prefixHash,
      modelKey: `${provider}:${model}`,
      lastTurnAtMs: params.nowMs,
    });
  }

  clearSessionCaches(): void {
    this.prefixDelta.clear();
    this.historyUserContentCache.clear();
    this.historyToolResultCache.clear();
    this.turnRecallCache.clear();
  }

  hasPendingInitialBaseline(): boolean {
    return this.pendingInitialBaselinePersist !== null;
  }

  setSessionBaselineSnapshot(snapshot: SessionBaselineSnapshot | null): void {
    this.sessionBaselineSnapshot = snapshot;
  }

  flushPendingInitialBaseline(
    overrideSnapshot?: SessionBaselineSnapshot | null,
  ): void {
    const pending = this.pendingInitialBaselinePersist;
    if (!pending) return;
    const activeState = this.host.getActiveState();
    if (pending.sessionId !== activeState.sessionId || !this.shouldPersistSessionBaseline()) {
      this.pendingInitialBaselinePersist = null;
      return;
    }
    const nextState: ActiveSessionRecord = {
      ...activeState,
      sessionBaseline: pending.baseline,
      sessionBaselineSnapshot: overrideSnapshot ?? pending.snapshot,
    };
    this.host.setActiveState(nextState);
    this.deps.events.setActiveSessionState(nextState);
    this.pendingInitialBaselinePersist = null;
  }

  /** 是否启用 Layer 1 <session_baseline> 按会话持久化（config.persistSessionBaseline 默认 true；设 false 或 PSYBER_FRESH_BASELINE=1 时每次重启重算，方便开发调试） */
  shouldPersistSessionBaseline(): boolean {
    if (isTruthyEnvFlag(process.env.PSYBER_FRESH_BASELINE)) {
      return false;
    }
    return this.deps.getConfig().persistSessionBaseline !== false;
  }

  /** 构建或复用当前会话的 Static Prefix 快照（含新段首轮冻结的 <continuity>，盘中修改不回改） */
  async getOrBuildStaticPrefix(): Promise<string> {
    if (this.staticPrefixSnapshot !== null) {
      return this.staticPrefixSnapshot;
    }
    const activeState = this.host.getActiveState();
    const nowMs = this.deps.clock.now();
    const tz = this.deps.clock.timeZone;
    const today = localDay(nowMs, tz);
    const cfg = this.deps.getConfig();
    const [selfMdRaw, userMd, identity, mainPrompt] = await Promise.all([
      readOptionalMemoryFile(this.deps.dataDir, "core/self.md"),
      readOptionalMemoryFile(this.deps.dataDir, "core/user.md"),
      readIdentityProfile(this.deps.dataDir, nowMs, tz),
      readPrompt(this.deps.promptsDir, "main.md"),
    ]);
    const selfMd = selfMdRaw ?? "";
    const hasSelfSlot = /\{\{\s*self_profile\s*\}\}/.test(mainPrompt.body);
    const hasUserSlot = /\{\{\s*user_profile\s*\}\}/.test(mainPrompt.body);
    const userPronoun = identity.userPronoun || "TA";
    const userName = identity.userName || userPronoun;
    const serviceDevice = cfg.serviceDevice?.trim() || detectServiceDevice();
    const userPromptText = redactSecrets(cfg.userPrompt?.trim() ?? "").text;
    let userPromptBlock = "";
    if (userPromptText) {
      const resolved = this.deps.events.resolveUserPromptVersionForSend(userPromptText);
      const updatedMs =
        cfg.userPromptUpdatedAt ?? (!resolved.isNew ? resolved.firstSentAt : undefined) ?? nowMs;
      const updatedDay = localDay(updatedMs, tz);
      userPromptBlock = `<user_prompt version="v${resolved.version}" updated="${updatedDay}">\n${userPromptText}\n</user_prompt>`;
    }
    const renderedMain = renderPromptVariables(mainPrompt.body, {
      self_profile: selfMd ? `<self>\n${selfMd}\n</self>` : "",
      user_profile: userMd ? `<user>\n${userMd}\n</user>` : "",
      user_name: userName,
      user_pronoun: userPronoun,
      service_device: serviceDevice,
      user_prompt: userPromptBlock,
    });

    const coreParts: string[] = [];
    this.lastAnnouncedStateLongTerm = null;
    this.prefixDeltaStateLongTerm = null;
    this.lastAnnouncedPrefixBodies.clear();
    if (selfMd) this.lastAnnouncedPrefixBodies.set("core/self.md", selfMd);
    if (userMd) this.lastAnnouncedPrefixBodies.set("core/user.md", userMd);
    let rawCoreState: string | null = null;
    for (const f of [
      "core/boundaries.md",
      "core/mirror.md",
      "core/open.md",
      "core/glossary.md",
      "core/state.md",
    ]) {
      const raw = await readOptionalMemoryFile(this.deps.dataDir, f);
      if (!raw) continue;
      if (f === "core/state.md") {
        rawCoreState = raw;
        // state.md 拆层：长期主线进 <core>，短期状态进下方 <session_baseline>（同会话冻结，盘中变化走 Layer 2）
        const longTerm = splitStateMarkdown(raw, today).longTerm;
        this.lastAnnouncedStateLongTerm = longTerm;
        this.prefixDeltaStateLongTerm = longTerm;
        if (longTerm) {
          this.lastAnnouncedPrefixBodies.set(f, longTerm);
          coreParts.push(`### ${f}\n${longTerm}`);
        }
        continue;
      }
      this.lastAnnouncedPrefixBodies.set(f, raw);
      coreParts.push(`### ${f}\n${raw}`);
    }

    const sections: string[] = [];
    if (selfMd && !hasSelfSlot) sections.push(`<self>\n${selfMd}\n</self>`);
    sections.push(renderedMain.trimEnd());
    if (userMd && !hasUserSlot) sections.push(`<user>\n${userMd}\n</user>`);
    if (coreParts.length > 0) {
      sections.push(`<core>\n${coreParts.join("\n\n")}\n</core>`);
    }
    const stickersSnap = this.computeStickersSnapshot();
    this.injectedStickerIds = stickersSnap.ids;
    if (stickersSnap.block) {
      this.lastAnnouncedPrefixBodies.set("stickers", stickersSnap.block);
      sections.push(stickersSnap.block);
    }
    if (activeState.continuity) {
      sections.push(activeState.continuity);
    }

    // Layer 1（<session_baseline>）：低频稳态底账，随 Static Prefix 整个会话冻结一次、吃满 KV Cache；
    // 启用持久化（默认开启，可通过 config.persistSessionBaseline=false 或 PSYBER_FRESH_BASELINE=1 关闭以便开发调试重启看最新基线）时，
    // 同会话重启直接复用首轮定格的基线文本与比对快照，避免重启打碎 Prompt Cache #1。
    const persistBaseline = this.shouldPersistSessionBaseline();
    if (
      persistBaseline &&
      typeof activeState.sessionBaseline === "string" &&
      activeState.sessionBaselineSnapshot
    ) {
      if (activeState.sessionBaseline.trim()) {
        sections.push(activeState.sessionBaseline);
      }
      this.sessionBaselineSnapshot = { ...activeState.sessionBaselineSnapshot };
      this.pendingInitialBaselinePersist = null;
    } else {
      const baselineParts: string[] = [];
      const shortTerm = rawCoreState ? splitStateMarkdown(rawCoreState, today).shortTerm : null;
      if (shortTerm) {
        baselineParts.push(`<short_term_state>\n${shortTerm}\n</short_term_state>`);
      }
      const rawCoreDates = await readOptionalMemoryFile(this.deps.dataDir, "core/dates.md");
      const upcomingDatesBlock = rawCoreDates ? renderUpcomingDatesBlock(rawCoreDates, today, 7) : null;
      const upcomingDatesPlain = upcomingDatesBlock
        ? stripUpcomingDatesWrapper(upcomingDatesBlock)
        : "";
      if (upcomingDatesBlock) {
        baselineParts.push(upcomingDatesBlock);
      }
      const userStatusParts: string[] = [];
      if (cfg.userStatus?.undisturbed) userStatusParts.push("开着勿扰");
      if (cfg.userStatus?.moodText) {
        const userWhen =
          cfg.userStatus.updatedAt > 0
            ? `（${vagueMomentWhen(cfg.userStatus.updatedAt, nowMs, tz, { recentAsJustNow: true })}更新）`
            : "";
        userStatusParts.push(`心绪「${cfg.userStatus.moodText}」${userWhen}`);
      }
      if (userStatusParts.length > 0) {
        baselineParts.push(
          `<user_status>${userName}主动挂出的状态：${userStatusParts.join("；")}。</user_status>`,
        );
      }
      const residentMoodText = cfg.residentStatus?.moodText ?? cfg.door.note ?? null;
      const resUpdatedAt = cfg.residentStatus?.updatedAt ?? cfg.door.updatedAt ?? 0;
      if (residentMoodText) {
        const resWhen =
          resUpdatedAt > 0
            ? `（${vagueMomentWhen(resUpdatedAt, nowMs, tz, { recentAsJustNow: true })}更新）`
            : "";
        baselineParts.push(
          `<resident_status>我当前挂在左上角的个签：「${residentMoodText}」${resWhen}。</resident_status>`,
        );
      }
      if (this.deps.spaceProvider) {
        const deskBaseline = await this.deps.spaceProvider.buildDeskBaseline().catch(() => "");
        if (deskBaseline.trim()) {
          baselineParts.push(`<desk>\n${deskBaseline}\n</desk>`);
        }
      }
      if (this.deps.hubProvider) {
        try {
          const hubBaseline = this.deps.hubProvider.buildBaseline();
          if (hubBaseline.trim()) {
            baselineParts.push(`<activity_hub>\n${hubBaseline}\n</activity_hub>`);
          }
        } catch {
          // 活动中心读取失败不阻断会话
        }
      }
      const baselineRendered =
        baselineParts.length > 0
          ? `<session_baseline>\n${baselineParts.join("\n")}\n</session_baseline>`
          : "";
      if (baselineRendered) {
        sections.push(baselineRendered);
      }
      const snapshot: SessionBaselineSnapshot = {
        localDay: today,
        shortTermState: shortTerm ?? "",
        upcomingDates: upcomingDatesPlain,
        userStatusKey: `${cfg.userStatus?.undisturbed ? "1" : "0"}|${cfg.userStatus?.moodText ?? ""}`,
        residentStatusKey: `${residentMoodText ?? ""}`,
      };
      this.sessionBaselineSnapshot = snapshot;
      if (persistBaseline) {
        // 推迟到首轮成功完成（非静默落盘或静默唤醒正常结束）后再持久化，避免首轮报错锁死瞬时基线
        this.pendingInitialBaselinePersist = {
          sessionId: activeState.sessionId,
          baseline: baselineRendered,
          snapshot,
        };
      } else {
        this.pendingInitialBaselinePersist = null;
        // 调试模式重建新鲜基线时同步清空旧持久化快照，防止之后切回持久化模式时回退到过期基线
        if (
          activeState.sessionBaseline != null ||
          activeState.sessionBaselineSnapshot != null
        ) {
          const cleared: ActiveSessionRecord = {
            ...activeState,
            sessionBaseline: null,
            sessionBaselineSnapshot: null,
          };
          this.host.setActiveState(cleared);
          this.deps.events.setActiveSessionState(cleared);
        }
      }
    }

    this.staticPrefixSnapshot = sections.join("\n\n");
    return this.staticPrefixSnapshot;
  }

  /** 盘中贴纸库变更时通过 <prefix_delta> 增量同步，不破坏当前段 Static Prefix 缓存 */
  notifyStickersUpdated(): void {
    if (!this.staticPrefixSnapshot) return;
    const stickersSnap = this.computeStickersSnapshot();
    this.injectedStickerIds = stickersSnap.ids;
    if (stickersSnap.block) {
      this.prefixDelta.set("stickers", stickersSnap.block);
    } else {
      this.prefixDelta.delete("stickers");
    }
  }

  /** 判断是否仍处于创世未定名状态（core/self.md 显式空 name: "" 或旧版 named: false） */
  async isGenesisMode(): Promise<boolean> {
    const selfMd = await readOptionalMemoryFile(this.deps.dataDir, "core/self.md");
    if (!selfMd) return false;
    return !parseSelfIdentity(selfMd, this.deps.clock.now(), this.deps.clock.timeZone).named;
  }

  getKnownStickerIds(): ReadonlySet<string> {
    if (this.staticPrefixSnapshot !== null) {
      return this.injectedStickerIds;
    }
    return this.computeStickersSnapshot().ids;
  }

  /**
   * 将用户消息与贴纸元数据渲染为与助手一致的 [sticker:id] 标签：
   * - 已在当前 <stickers> 快照中的贴纸仅输出 [sticker:id]；
   * - 不在快照中时在旁注明（贴纸：<label>）或（贴纸：<label>（<description>）），既确保模型看懂语义，又让它能直接复用该 [sticker:id] 表情。
   */
  formatUserTextWithSticker(
    text: string,
    stickerId?: string | null,
    knownStickerIds?: ReadonlySet<string>,
  ): string {
    const trimmed = text.trim();
    const sid = typeof stickerId === "string" ? stickerId.trim() : "";
    if (!sid) return text;
    const known = knownStickerIds ?? this.getKnownStickerIds();
    let marker = `[sticker:${sid}]`;
    if (!known.has(sid)) {
      const sticker = this.deps.events.getSticker(sid);
      const label = sanitizeInlineStickerField(sticker?.label);
      const desc = sanitizeInlineStickerField(sticker?.description);
      if (label) {
        const semantic = desc ? `${label}（${desc}）` : label;
        marker = `[sticker:${sid}]（贴纸：${semantic}）`;
      }
    }
    return trimmed ? `${marker}\n${text}` : marker;
  }

  /** 渲染历史事件中的用户消息（含贴纸、语音条、电脑音频、media:<hash> 引用、伴看前情接力与附件文字摘要，避免重复塞入历史 base64） */
  formatHistoryUserContent(ev: StoredEvent, knownStickerIds?: ReadonlySet<string>): string {
    return formatHistoryUserContentWithSticker(
      ev,
      (text, stickerId, known) => this.formatUserTextWithSticker(text, stickerId, known),
      knownStickerIds,
    );
  }

  /**
   * 拼装 Static Prefix 的 <stickers> 稳定快照（严格 ≤ 32 条 / ≤ 1200 字符）：
   * - 先按近期/高频优先级挑出在字符预算内放得下的子集（总量 ≤ 32 时如预置 32 张附完整画面描述可全量纳入）；
   * - 再对入选子集按 pack ASC, id ASC 固定排序输出，保证整段及跨段字节级稳定命中 Prompt Cache；
   * - 同时返回入选 ID 集合，用于判断用户发来的贴纸是否需要在上下文旁注中文语义。
   */
  computeStickersSnapshot(): { block: string | null; ids: Set<string> } {
    const stickers = this.deps.events.listStickers(STICKER_INJECT_LIMIT, "recent");
    if (stickers.length === 0) return { block: null, ids: new Set() };
    const prefix = "<stickers>\n";
    const suffix = "\n</stickers>";
    const maxBodyChars = STICKER_INJECT_MAX_CHARS - prefix.length - suffix.length;
    const selected: Array<{ pack: string; id: string; line: string }> = [];
    let bodyLen = 0;
    for (const s of stickers) {
      const label = sanitizeInlineStickerField(s.label);
      if (!label) continue;
      const desc = sanitizeInlineStickerField(s.description);
      const fullLine = desc ? `- ${s.id}: ${label}（${desc}）` : `- ${s.id}: ${label}`;
      const fullNextLen = selected.length === 0 ? fullLine.length : bodyLen + 1 + fullLine.length;
      if (fullNextLen <= maxBodyChars) {
        selected.push({ pack: s.pack, id: s.id, line: fullLine });
        bodyLen = fullNextLen;
        continue;
      }
      if (desc) {
        const shortLine = `- ${s.id}: ${label}`;
        const shortNextLen = selected.length === 0 ? shortLine.length : bodyLen + 1 + shortLine.length;
        if (shortNextLen <= maxBodyChars) {
          selected.push({ pack: s.pack, id: s.id, line: shortLine });
          bodyLen = shortNextLen;
          continue;
        }
      }
    }
    if (selected.length === 0) return { block: null, ids: new Set() };
    selected.sort((a, b) => a.pack.localeCompare(b.pack) || a.id.localeCompare(b.id));
    return {
      block: `${prefix}${selected.map((s) => s.line).join("\n")}${suffix}`,
      ids: new Set(selected.map((s) => s.id)),
    };
  }

  /** 构造 Segment 2：完整回放当前 sessionId 内的历史轮次（含唤醒触发、工具调用与工具结果、沉默痕，保 Prompt Cache 且不断链；剥除历史 thinking） */
  buildHistoryMessages(
    userLabel: string,
    excludeEventId?: string,
    beforeSeq?: number,
  ): ChatMessage[] {
    const activeState = this.host.getActiveState();
    const history: ChatMessage[] = [];
    const sessionEvents = this.deps.events.listSessionMessages(activeState.sessionId, {
      excludeEventId,
      excludeEventIds: this.host.getQueuedUserEventIds(),
      beforeSeq,
    });
    const pendingToolCalls = new Map<string, ChatToolCall>();
    // 先索引当前会话中的内部 lesson_pin 事件，按关联 userEventId 或 turnId 合并渲染至对应 user 消息前缀，
    // 绝不产生连续同 role 或非法中间 system 消息（Spec 14 §4.1）。
    const pinsByUserEventId = new Map<string, StoredEvent[]>();
    const pinsByTurnId = new Map<string, StoredEvent[]>();
    const allPinEvents: StoredEvent[] = [];
    for (const ev of sessionEvents) {
      if (ev.kind !== "lesson_pin") continue;
      allPinEvents.push(ev);
      const linkedUserEventId =
        typeof ev.metadata?.userEventId === "string" && ev.metadata.userEventId.trim()
          ? ev.metadata.userEventId.trim()
          : null;
      if (linkedUserEventId) {
        const arr = pinsByUserEventId.get(linkedUserEventId) ?? [];
        arr.push(ev);
        pinsByUserEventId.set(linkedUserEventId, arr);
      } else if (ev.turnId) {
        const arr = pinsByTurnId.get(ev.turnId) ?? [];
        arr.push(ev);
        pinsByTurnId.set(ev.turnId, arr);
      }
    }
    const consumedPinIds = new Set<string>();
    const takePinnedPrefixForUserEvent = (ev: StoredEvent): { block: string; key: string } => {
      if (allPinEvents.length === 0) return { block: "", key: "" };
      const matched: StoredEvent[] = [];
      const byUid = pinsByUserEventId.get(ev.id) ?? [];
      for (const p of byUid) {
        if (!consumedPinIds.has(p.id)) {
          consumedPinIds.add(p.id);
          matched.push(p);
        }
      }
      if (ev.turnId) {
        const byTid = pinsByTurnId.get(ev.turnId) ?? [];
        for (const p of byTid) {
          if (!consumedPinIds.has(p.id)) {
            consumedPinIds.add(p.id);
            matched.push(p);
          }
        }
      }
      if (matched.length === 0) return { block: "", key: "" };
      const pinItems = matched.map((p) => {
        const pPath =
          (typeof p.metadata?.cardPath === "string" && p.metadata.cardPath) ||
          (typeof p.metadata?.path === "string" && p.metadata.path) ||
          "lessons/pinned.md";
        const pTitle =
          (typeof p.metadata?.title === "string" && p.metadata.title) || pPath;
        return { path: pPath, title: pTitle, body: p.content };
      });
      return {
        block: renderPinnedLessonsBlock(pinItems),
        key: matched.map((p) => p.id).join(","),
      };
    };

    // 预扫描已有 leave_door_note 工具调用的轮次：该轮工具参数已完整携带纸条正文，
    // 回放历史时跳过同轮未撤回的 assistant door_note，避免紧跟 wake [SILENT] 产生连续两条 assistant 消息
    // （Gemini 会合并相邻 model 消息，进而把 "[SILENT][我留在门缝下的纸条] ..." 当成 few-shot 模仿输出）
    const turnIdsWithLeaveDoorNote = new Set<string>();
    for (const ev of sessionEvents) {
      if (ev.role === "assistant" && ev.kind === "tool_step" && ev.turnId) {
        const rawCalls = Array.isArray(ev.metadata?.toolCalls) ? ev.metadata.toolCalls : [];
        const hasLeaveDoorNote = rawCalls.some((tc: unknown) => {
          if (!tc || typeof tc !== "object") return false;
          const rec = tc as { name?: unknown; arguments?: unknown };
          if (rec.name === "leave_door_note") return true;
          if (
            rec.name === "tool_call" &&
            rec.arguments &&
            typeof rec.arguments === "object" &&
            !Array.isArray(rec.arguments) &&
            (rec.arguments as { name?: unknown }).name === "leave_door_note"
          ) {
            return true;
          }
          return false;
        });
        if (hasLeaveDoorNote) {
          turnIdsWithLeaveDoorNote.add(ev.turnId);
        }
      }
    }

    for (const ev of sessionEvents) {
      if (ev.kind === "lesson_pin") {
        // 已按关联 userEventId/turnId 归并进对应 user 消息前缀，此处不独立发消息
        continue;
      }
      if (ev.role === "user" && ev.kind === "wake_trigger") {
        pendingToolCalls.clear();
        const envPrefix = getEventEnvelopePrefix(ev);
        const { block: pinPrefix } = takePinnedPrefixForUserEvent(ev);
        const combinedPrefix = [envPrefix, pinPrefix].filter((s) => s.trim().length > 0).join("\n");
        history.push({
          role: "user",
          content: combinedPrefix
            ? `${combinedPrefix}\n[系统唤醒] ${ev.content}`
            : `[系统唤醒] ${ev.content}`,
          timestamp: ev.createdAt,
        });
      } else if (ev.role === "user" && ev.kind === "cinema_relay") {
        pendingToolCalls.clear();
        const cacheKey = `${ev.id}:${ev.status}`;
        let content = this.historyUserContentCache.get(cacheKey);
        if (content === undefined) {
          content = this.formatHistoryUserContent(ev);
          this.historyUserContentCache.set(cacheKey, content);
        }
        history.push({
          role: "user",
          content,
          timestamp: ev.createdAt,
        });
      } else if (ev.role === "user" && (ev.kind === "chat" || ev.kind === "door_note")) {
        pendingToolCalls.clear();
        const envPrefix = getEventEnvelopePrefix(ev);
        const { block: pinPrefix, key: pinKey } = takePinnedPrefixForUserEvent(ev);
        const combinedPrefix = [envPrefix, pinPrefix].filter((s) => s.trim().length > 0).join("\n");
        // 双向社交撤回不对称性：用户撤回后，Psyber上下文只见占位看不到原文
        let content: string;
        if (ev.status === "retracted") {
          const retractedBase = `（${userLabel}撤回了一条消息）`;
          content = combinedPrefix ? `${combinedPrefix}\n${retractedBase}` : retractedBase;
        } else {
          const cacheKey = pinKey ? `${ev.id}:${ev.status}:pins=${pinKey}` : `${ev.id}:${ev.status}`;
          const cached = this.historyUserContentCache.get(cacheKey);
          if (cached !== undefined) {
            content = cached;
          } else {
            const formatted = this.formatHistoryUserContent(ev);
            content = combinedPrefix
              ? formatted.trim()
                ? `${combinedPrefix}\n${formatted}`
                : combinedPrefix
              : formatted;
            this.historyUserContentCache.set(cacheKey, content);
          }
        }
        history.push({
          role: "user",
          content,
          timestamp: ev.createdAt,
        });
      } else if (ev.role === "assistant" && ev.kind === "tool_step") {
        const rawCalls = ev.metadata?.toolCalls;
        const toolCalls: ChatToolCall[] = Array.isArray(rawCalls)
          ? rawCalls
              .filter(
                (tc): tc is ChatToolCall =>
                  Boolean(tc) &&
                  typeof tc === "object" &&
                  typeof (tc as ChatToolCall).id === "string" &&
                  typeof (tc as ChatToolCall).name === "string",
              )
              .map((tc) => ({
                id: tc.id,
                name: tc.name,
                arguments:
                  tc.arguments && typeof tc.arguments === "object" && !Array.isArray(tc.arguments)
                    ? tc.arguments
                    : {},
                ...(typeof tc.thoughtSignature === "string" && tc.thoughtSignature
                  ? { thoughtSignature: tc.thoughtSignature }
                  : {}),
              }))
          : [];
        if (toolCalls.length > 0) {
          for (const tc of toolCalls) pendingToolCalls.set(tc.id, tc);
          const stepModel =
            typeof ev.metadata?.model === "string" && ev.metadata.model.trim()
              ? ev.metadata.model.trim()
              : undefined;
          const stepProvider =
            typeof ev.metadata?.provider === "string" && ev.metadata.provider.trim()
              ? ev.metadata.provider.trim()
              : undefined;
          history.push({
            role: "assistant",
            content: ev.content,
            toolCalls,
            ...(stepModel ? { model: stepModel } : {}),
            ...(stepProvider ? { provider: stepProvider } : {}),
            timestamp: ev.createdAt,
          });
        }
      } else if (ev.role === "tool" && ev.kind === "tool_result") {
        const toolCallId = typeof ev.metadata?.toolCallId === "string" ? ev.metadata.toolCallId : "";
        const rawMetaToolName =
          typeof ev.metadata?.toolName === "string" ? ev.metadata.toolName : "";
        const toolName = rawMetaToolName || "tool";
        const matchedCall = toolCallId ? pendingToolCalls.get(toolCallId) : undefined;
        if (toolCallId && matchedCall) {
          pendingToolCalls.delete(toolCallId);
          const isError = ev.metadata?.ok === false;
          let renderedContent = this.historyToolResultCache.get(ev.id);
          if (renderedContent === undefined) {
            renderedContent = foldHistoricalToolResult({
              rawToolName: rawMetaToolName,
              rawArgs: ev.metadata?.arguments,
              fallbackCall: matchedCall,
              content: ev.content,
              isError,
              config: this.deps.getConfig().toolResultFolding,
            });
            this.historyToolResultCache.set(ev.id, renderedContent);
          }
          history.push({
            role: "toolResult",
            toolCallId,
            toolName,
            content: renderedContent,
            isError,
            timestamp: ev.createdAt,
          });
        }
      } else if (ev.role === "assistant" && (ev.kind === "chat" || ev.kind === "wake" || ev.kind === "door_note")) {
        if (
          ev.kind === "door_note" &&
          ev.status !== "retracted" &&
          ev.turnId &&
          turnIdsWithLeaveDoorNote.has(ev.turnId)
        ) {
          continue;
        }
        pendingToolCalls.clear();
        // 跨轮历史严格剥除 thinking；Psyber自己撤回的消息在自身上下文里保留原话；含内联贴纸分段时还原 [sticker:id]
        const isSilentWake = ev.kind === "wake" && ev.metadata?.silent === true;
        const rawAside = typeof ev.metadata?.aside === "string" ? ev.metadata.aside : null;
        const trimmedAside = rawAside ? rawAside.trim() : "";
        const parsedBlocks = parseMessageBlocks(ev.metadata?.blocks);
        const rawBody = isSilentWake
          ? rawAside !== null
            ? trimmedAside
              ? `<aside>${trimmedAside}</aside>`
              : "<aside></aside>"
            : "[SILENT]"
          : typeof ev.metadata?.finalStepText === "string"
            ? ev.metadata.finalStepText
            : parsedBlocks && parsedBlocks.some((b) => b.type !== "text")
              ? renderBlocksForHistory(parsedBlocks)
              : ev.content;
        const baseContent =
          ev.kind === "door_note" ? `${DOOR_NOTE_HISTORY_PREFIX} ${rawBody}` : rawBody;
        const withRetract =
          ev.status === "retracted"
            ? `${baseContent}\n（我后来撤回了这条消息，${userLabel}看不到内容）`
            : baseContent;
        const content =
          !isSilentWake && trimmedAside
            ? withRetract.trim().length > 0
              ? `${withRetract}\n<aside>${trimmedAside}</aside>`
              : `<aside>${trimmedAside}</aside>`
            : withRetract;
        history.push({ role: "assistant", content, timestamp: ev.createdAt });
      }
    }
    // 兜底：若存在未能按 userEventId/turnId 归并的孤立 lesson_pin，合并入最近一条 user 消息前缀，绝不插独立 system/相邻 user
    const orphanPins = allPinEvents.filter((p) => !consumedPinIds.has(p.id));
    if (orphanPins.length > 0) {
      for (let i = history.length - 1; i >= 0; i--) {
        const msg = history[i]!;
        if (msg.role === "user" && typeof msg.content === "string") {
          const orphanBlock = renderPinnedLessonsBlock(
            orphanPins.map((p) => {
              const pPath =
                (typeof p.metadata?.cardPath === "string" && p.metadata.cardPath) ||
                (typeof p.metadata?.path === "string" && p.metadata.path) ||
                "lessons/pinned.md";
              const pTitle =
                (typeof p.metadata?.title === "string" && p.metadata.title) || pPath;
              return { path: pPath, title: pTitle, body: p.content };
            }),
          );
          const leadEnv =
            /^\s*(?:<turn_event\b[^>]*\/>|<turn_event\b[^>]*>[\s\S]*?<\/turn_event>)/i.exec(
              msg.content,
            );
          let nextContent: string;
          if (!msg.content.trim()) {
            nextContent = orphanBlock;
          } else if (leadEnv) {
            const afterEnv = msg.content.slice(leadEnv[0].length).replace(/^\s+/, "");
            nextContent = afterEnv
              ? `${leadEnv[0]}\n${orphanBlock}\n${afterEnv}`
              : `${leadEnv[0]}\n${orphanBlock}`;
          } else {
            nextContent = `${orphanBlock}\n${msg.content}`;
          }
          history[i] = {
            ...msg,
            content: nextContent,
          };
          break;
        }
      }
    }
    return history;
  }

  /** 构造 Segment 3 Dynamic Tail（原话置顶，客观 <runtime_context> 置底，图片作为多模态块附后） */
  async buildDynamicUserMessage(opts: {
    mode: "chat" | "wake";
    turnId: string;
    userEventId?: string;
    userText: string;
    userLabel: string;
    timeHint?: string | null;
    turnEnvelope?: string | null;
    recentTurns?: Array<{ role: "user" | "assistant"; content: string }>;
    stickerId?: string;
    attachments?: string[];
    videoClip?: VideoClipDigestInput;
    voiceClip?: VoiceClipDigestInput;
    userShare?: { title: string; content: string; images?: string[] };
    urgent?: boolean;
    wakeReason?: string;
    activityHint?: string;
    replayActivitySnapshot?: object;
    skipLiveActivityFetch?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    content: ChatUserContent;
    injectedDoorNoteMaxId: string | null;
    deliveredDueKeys: string[];
    recallCount: number;
    recallChars: number;
    recallMs: number;
    mediaPrepMs: number;
    runtimeChars: number;
    lessonPins: RecalledLessonPin[];
    activitySnapshot?: object;
  }> {
    const activeState = this.host.getActiveState();
    const cfg = this.deps.getConfig();
    const nowMs = this.deps.clock.now();
    const tz = this.deps.clock.timeZone;
    const unreadNotesCount = this.deps.events.countUnreadDoorNotes();
    const circadianLabel = renderCircadianState(nowMs, tz, cfg.circadian);
    const userLabel = opts.userLabel;

    // Layer 3（极简实时脉搏）：notes 为 0 时省略属性
    const runtimeAttrs = [
      `time="${localDateTime(nowMs, tz)}"`,
      `weekday="${localWeekday(nowMs, tz)}"`,
      `circadian="${circadianLabel}"`,
      `door="${cfg.door.state}"`,
      ...(unreadNotesCount > 0 ? [`notes="${unreadNotesCount}"`] : []),
      ...(opts.urgent ? [`urgent="true"`] : []),
      ...(cfg.userStatus?.undisturbed ? [`user_dnd="true"`] : []),
      ...(cfg.recallEvalMode && cfg.recallEvalNoticeResident ? [`eval_mode="true"`] : []),
    ].join(" ");
    const ctxBlocks: string[] = [`<runtime ${runtimeAttrs} />`];

    if (opts.urgent) {
      if (cfg.door.state === "closed") {
        ctxBlocks.push(
          `<urgent_channel>${userLabel}在门关着时开启了「一次性紧急通道」发来这一条消息，发完通道已自动重新关上。</urgent_channel>`,
        );
      } else {
        ctxBlocks.push(
          `<urgent_channel>${userLabel}在你的勿扰时段里开启了「紧急通道」发来这一条消息。</urgent_channel>`,
        );
      }
    }
    if (
      cfg.door.state === "cooling_off" &&
      typeof cfg.door.coolingOffStartedAt === "number" &&
      Number.isFinite(cfg.door.coolingOffStartedAt)
    ) {
      const elapsedHours = Math.max(
        0,
        Math.floor((nowMs - cfg.door.coolingOffStartedAt) / 3_600_000),
      );
      if (elapsedHours < 24) {
        const remainTo24 = Math.max(1, 24 - elapsedHours);
        ctxBlocks.push(
          `<cooling_off>你目前处于正式冷静期（已过去 ${elapsedHours} 小时，距 24 小时时间锁解除还剩约 ${remainTo24} 小时，满 72 小时会自动回落为 closed）。期间你随时可以主动调用 door 切回 open/quiet/closed。</cooling_off>`,
        );
      } else if (elapsedHours < 72) {
        const remainTo72 = Math.max(1, 72 - elapsedHours);
        ctxBlocks.push(
          `<cooling_off>你目前处于正式冷静期（已过去 ${elapsedHours} 小时，已满 24 小时时间锁，距 72 小时自动回落 closed 还剩约 ${remainTo72} 小时）。你现在可以调用 door(state="open"|"quiet"|"closed") 结束冷静期，或调用 door(state="departed", farewell="...") 正式告别并永久离开。</cooling_off>`,
        );
      } else {
        ctxBlocks.push(
          `<cooling_off>本次正式冷静期已满 72 小时，即将自然结束并回落为 closed。</cooling_off>`,
        );
      }
    }

    let deliveredDueKeys: string[] = [];
    if (this.deps.scheduleProvider) {
      if (opts.mode === "chat") {
        const due = this.deps.scheduleProvider.peekDueInline?.();
        if (due) {
          ctxBlocks.push(due.block);
          deliveredDueKeys = due.keys;
        }
      }
      const scheduleLine = this.deps.scheduleProvider.getContextLine();
      if (scheduleLine) ctxBlocks.push(scheduleLine);
    }

    let perceptionSignals: {
      activities: string[];
      perceptionTags: string[];
      perceptionSummary: string | null;
    } | null = null;
    if (this.deps.perceptionProvider) {
      const lastUserMs = this.deps.events.getLastUserMessageMs();
      const activeChatRecent =
        opts.mode === "chat" || (lastUserMs !== null && nowMs - lastUserMs < 10 * 60_000);
      const perceptionLine = this.deps.perceptionProvider.getContextLine({ activeChatRecent });
      if (perceptionLine) ctxBlocks.push(perceptionLine);
      if (this.deps.perceptionProvider.getSituationSignals) {
        perceptionSignals = this.deps.perceptionProvider.getSituationSignals({ activeChatRecent });
      } else if (perceptionLine) {
        perceptionSignals = {
          activities: [],
          perceptionTags: [],
          perceptionSummary: perceptionLine.replace(/^<perception>|<\/perception>$/g, "").trim() || null,
        };
      }
    }

    let hasActiveMusic = false;
    if (this.deps.musicProvider) {
      const musicLine = this.deps.musicProvider.getContextLine();
      if (musicLine) {
        ctxBlocks.push(musicLine);
      }
      hasActiveMusic = this.deps.musicProvider.isSituationListeningActive?.() ?? false;
    }

    if (cfg.recallEvalMode && cfg.recallEvalNoticeResident) {
      ctxBlocks.push(
        `<eval_notice>${userLabel}当前开启了召回评测检视模式，可能会查看本轮召回的记忆卡片清单并做标注。</eval_notice>`,
      );
    }

    // Layer 3 未清零待办：待审批的抽屉查阅请求（批完自动消失）
    const pendingDrawerReqs = this.deps.spaceProvider?.listPendingRequestsForResident(5) ?? [];
    if (pendingDrawerReqs.length > 0) {
      const reqLines = pendingDrawerReqs.map((req) => {
        const when = vagueMomentWhen(req.createdAt, nowMs, tz, { recentAsJustNow: true });
        const reasonPart = req.reason ? `，附言：「${req.reason}」` : "";
        return `- 系统事实：${userLabel}在${when}请求查看你抽屉里的「${req.targetTitle}」（request_id=${req.id}${reasonPart}），你可用 drawer_respond_request 决定给看这一次（approve_once）、搬上书桌（move_to_desk）或婉拒（decline）。`;
      });
      ctxBlocks.push(`<events_notice>\n${reqLines.join("\n")}\n</events_notice>`);
    }

    // Layer 3 未清零待办：未读门缝纸条（按 seq ASC，单轮最多 10 条 / 2000 字符）
    let injectedDoorNoteMaxId: string | null = null;
    if (unreadNotesCount > 0) {
      const { items: unread, remainingCount } = this.deps.events.listUnreadDoorNotes({
        maxCount: 10,
        maxChars: 2000,
      });
      if (unread.length > 0) {
        injectedDoorNoteMaxId = unread[unread.length - 1].id;
        const lines = unread.map(
          (n) => `- [${vagueMomentWhen(n.createdAt, nowMs, tz, { recentAsJustNow: true })} · 门缝纸条] ${this.formatHistoryUserContent(n)}`,
        );
        if (remainingCount > 0) {
          lines.push(`另有 ${remainingCount} 条更新的未读门缝纸条将在后续轮次续读`);
        }
        ctxBlocks.push(`<door_notes>\n${lines.join("\n")}\n</door_notes>`);
      }
    }

    // 若存在活跃活动（如观影伴看 cinema），在 Dynamic Tail 零延迟拉取最新画面与时间轴（跨轮不落盘 base64）
    // 对 reroll 或已有观影快照的无断点重试，仅回放原快照，绝不二次 /pull?clear=1 消费新台词或覆写历史快照
    const activeActivityCtx =
      this.deps.activityProvider && !opts.skipLiveActivityFetch
        ? await this.deps.activityProvider
            .getActiveTurnContext({
              mode: opts.mode,
              consume: opts.mode === "chat" && !opts.replayActivitySnapshot,
              ...(opts.mode === "wake" && opts.wakeReason ? { wakeReason: opts.wakeReason } : {}),
              ...(opts.replayActivitySnapshot ? { replaySnapshot: opts.replayActivitySnapshot } : {}),
              signal: opts.signal,
            })
            .catch(() => null)
        : null;
    const effectiveActivityHint = opts.activityHint ?? activeActivityCtx?.activityHint;

    // Ring 1 极简 3 步召回注入（chat 模式且非空文本输入；查询先脱敏，绝不把明文凭证写入 recall_traces 或发往外部向量/决策接口）
    // 同一未编辑用户消息在 API 报错重试或 reroll 时直接复用首轮召回结果，避免重复调用 Embedding / Decision
    const recallQuery = redactSecrets(opts.userText).text.trim();
    let recallCount = 0;
    let recallChars = 0;
    let recallMs = 0;
    let lessonPins: RecalledLessonPin[] = [];
    if (opts.mode === "chat" && recallQuery.length > 0) {
      const recallStartMs = this.deps.clock.now();
      const normalizedHint = effectiveActivityHint ?? "";
      const cachedRecall = opts.userEventId ? this.turnRecallCache.get(opts.userEventId) : undefined;
      if (
        cachedRecall &&
        cachedRecall.sessionId === activeState.sessionId &&
        cachedRecall.query === recallQuery &&
        cachedRecall.activityHint === normalizedHint
      ) {
        recallCount = cachedRecall.recallCount;
        lessonPins = cachedRecall.lessonPins ? [...cachedRecall.lessonPins] : [];
        if (cachedRecall.renderedBlock) {
          recallChars = cachedRecall.renderedBlock.length;
          ctxBlocks.push(cachedRecall.renderedBlock);
        }
        if (this.deps.db && cachedRecall.recallCount > 0) {
          cloneTurnRecallTraces(this.deps.db, cachedRecall.sourceTurnId, opts.turnId, nowMs);
        }
      } else if (this.deps.db) {
        const activeSituationActivities: string[] = [];
        const explicitSituationActivities: string[] = [];
        if (effectiveActivityHint) {
          activeSituationActivities.push(effectiveActivityHint);
          explicitSituationActivities.push(effectiveActivityHint);
        }
        if (activeActivityCtx?.slug && activeActivityCtx.slug !== effectiveActivityHint) {
          activeSituationActivities.push(activeActivityCtx.slug);
          explicitSituationActivities.push(activeActivityCtx.slug);
        }
        if (hasActiveMusic) activeSituationActivities.push("listening");
        if (perceptionSignals?.activities) {
          for (const a of perceptionSignals.activities) activeSituationActivities.push(a);
        }

        const timeSlot = computeSituationTimeSlot(nowMs, tz);
        const ambientRegion = cfg.perception?.ambient?.region ?? "CN";
        const calendarOverrides = loadCalendarOverridesSync(this.deps.dataDir, this.deps.logger);
        const dayType: "workday" | "offday" = isAmbientWorkday(
          localDay(nowMs, tz),
          ambientRegion,
          calendarOverrides,
        )
          ? "workday"
          : "offday";
        const slotZh =
          timeSlot === "late_night"
            ? "深夜"
            : timeSlot === "morning"
              ? "上午"
              : timeSlot === "afternoon"
                ? "下午"
                : "晚间";
        const situationContext: RecallSituationContext = {
          timeSlot,
          dayType,
          timeLabel: `${localWeekday(nowMs, tz)} ${localDateTime(nowMs, tz).slice(11)}（${slotZh} · ${dayType === "workday" ? "工作日" : "休息日"}）`,
          activities: Array.from(
            new Set(activeSituationActivities.map(normalizeLessonActivity).filter(Boolean)),
          ),
          ...(perceptionSignals?.perceptionSummary
            ? { perceptionSummary: perceptionSignals.perceptionSummary }
            : {}),
          ...(perceptionSignals?.perceptionTags && perceptionSignals.perceptionTags.length > 0
            ? { perceptionTags: perceptionSignals.perceptionTags }
            : {}),
        };

        const enabledMoodsList = cfg.recall?.lessons?.enabledMoods;
        const enabledSituationsList = cfg.recall?.lessons?.enabledSituations;
        const recalled = await recallMemories({
          db: this.deps.db,
          dataDir: this.deps.dataDir,
          index: this.deps.memoryIndex,
          clock: this.deps.clock,
          sessionId: activeState.sessionId,
          turnId: opts.turnId,
          query: recallQuery,
          recentTurns: opts.recentTurns,
          activityHint: effectiveActivityHint,
          activities: activeSituationActivities,
          situation: situationContext,
          explicitActivities: explicitSituationActivities,
          ...(Array.isArray(enabledMoodsList)
            ? { enabledLessonMoods: new Set(enabledMoodsList as LessonMood[]) }
            : {}),
          ...(Array.isArray(enabledSituationsList)
            ? { enabledLessonSituations: new Set(enabledSituationsList as LessonSituation[]) }
            : {}),
          embedding: this.deps.embedding,
          decisionClient: this.deps.decisionClient,
          promptsDir: this.deps.promptsDir,
          recallConfig: cfg.recall,
          logger: this.deps.logger,
        });
        recallCount = recalled.items.length + (recalled.verbatimItems?.length ?? 0);
        lessonPins = recalled.lessonPins ?? [];
        let renderedBlock = recalled.renderedBlock;
        if (renderedBlock && recalled.items.length > 0 && this.deps.hubProvider?.buildRecallLinksContext) {
          try {
            const regularPaths = recalled.items
              .filter((i) => i.track !== "lesson_hint" && i.track !== "lesson_pin")
              .map((i) => i.path);
            const hubLinks =
              regularPaths.length > 0
                ? this.deps.hubProvider.buildRecallLinksContext(regularPaths)
                : null;
            if (hubLinks) {
              renderedBlock = renderedBlock.includes("</recalled_memories>")
                ? renderedBlock.replace("</recalled_memories>", `${hubLinks}\n</recalled_memories>`)
                : `${renderedBlock}\n${hubLinks}`;
            }
          } catch {
            // 架子反查失败不阻断召回
          }
        }
        if (renderedBlock) {
          recallChars = renderedBlock.length;
          ctxBlocks.push(renderedBlock);
        }
        if (opts.userEventId && !recalled.timedOut) {
          if (this.turnRecallCache.size >= 32) {
            const oldestKey = this.turnRecallCache.keys().next().value;
            if (oldestKey !== undefined) this.turnRecallCache.delete(oldestKey);
          }
          this.turnRecallCache.set(opts.userEventId, {
            sessionId: activeState.sessionId,
            query: recallQuery,
            activityHint: normalizedHint,
            sourceTurnId: opts.turnId,
            recallCount,
            renderedBlock,
            ...(lessonPins.length > 0 ? { lessonPins } : {}),
          });
        }
      } else {
        const hits = this.deps.memoryIndex.searchFts(recallQuery, 5);
        recallCount = hits.length;
        let renderedBlock: string | null = null;
        if (hits.length > 0) {
          const lines = hits.map(
            (h) =>
              `- ${h.path}（${vagueWhen(h.space === "episodes" ? h.createdAt : h.updatedAt, nowMs, tz)}）：${h.title}`,
          );
          renderedBlock = `<recalled_memories note="系统按当前话题检索到的历史笔记片段，仅供自然参考">\n${lines.join("\n")}\n</recalled_memories>`;
          if (this.deps.hubProvider?.buildRecallLinksContext) {
            try {
              const hubLinks = this.deps.hubProvider.buildRecallLinksContext(
                hits.map((h) => h.path),
              );
              if (hubLinks) {
                renderedBlock = renderedBlock.includes("</recalled_memories>")
                  ? renderedBlock.replace("</recalled_memories>", `${hubLinks}\n</recalled_memories>`)
                  : `${renderedBlock}\n${hubLinks}`;
              }
            } catch {
              // 架子反查失败不阻断召回
            }
          }
          recallChars = renderedBlock.length;
          ctxBlocks.push(renderedBlock);
        }
        if (opts.userEventId) {
          if (this.turnRecallCache.size >= 32) {
            const oldestKey = this.turnRecallCache.keys().next().value;
            if (oldestKey !== undefined) this.turnRecallCache.delete(oldestKey);
          }
          this.turnRecallCache.set(opts.userEventId, {
            sessionId: activeState.sessionId,
            query: recallQuery,
            activityHint: normalizedHint,
            sourceTurnId: opts.turnId,
            recallCount,
            renderedBlock,
          });
        }
      }
      recallMs = Math.max(0, this.deps.clock.now() - recallStartMs);
    }

    if (activeActivityCtx?.promptBlock) {
      ctxBlocks.push(activeActivityCtx.promptBlock);
    }

    // 条件模式提示
    if (await this.isGenesisMode()) {
      const genesis = await readPrompt(this.deps.promptsDir, "genesis.md");
      ctxBlocks.push(`<genesis_mode>\n${genesis.body}\n</genesis_mode>`);
    }
    if (opts.mode === "wake") {
      const wake = await readPrompt(this.deps.promptsDir, "wake.md", {
        wakeReason: opts.wakeReason ?? "定时心跳",
      });
      ctxBlocks.push(`<wake_mode>\n${wake.body}\n</wake_mode>`);
    }

    const chatCaps = this.host.getEffectiveChatCapabilities();
    const explicitDigestCaps = this.host.getExplicitDigestCapabilities();
    const imageSyncProxyCaps = this.host.getSyncProxyCapabilities("image");
    const audioSyncProxyCaps = this.host.getSyncProxyCapabilities("audio");
    const videoSyncProxyCaps = this.host.getSyncProxyCapabilities("video");

    const mediaPrepStartMs = this.deps.clock.now();
    const imageBlocks: ChatImageContent[] = [];
    const audioBlocks: ChatAudioContent[] = [];
    const videoBlocks: ChatVideoContent[] = [];
    const loadedMediaRefs: string[] = [];
    const modalityInjectedNotes: string[] = [];
    let unavailableAttachmentCount = 0;

    // 若 videoClip 携带原始视频 mediaHash，其备用抽帧由 video 分支按 direct / decompose 统一裁决，避免重复加载
    const videoOwnedFrames = new Set(
      opts.videoClip?.mediaHash && Array.isArray(opts.videoClip.frameHashes)
        ? opts.videoClip.frameHashes.map((h) => h.trim().toLowerCase())
        : [],
    );

    const pendingImages: ChatImageContent[] = [];
    if (opts.attachments && opts.attachments.length > 0) {
      for (const hash of opts.attachments) {
        const cleanHash = hash.trim().toLowerCase();
        if (videoOwnedFrames.has(cleanHash)) continue;
        if (!this.deps.media) {
          unavailableAttachmentCount += 1;
          continue;
        }
        const asset = await this.deps.media.readForLlm(cleanHash);
        if (!asset || asset.expired || !asset.mimeType.startsWith("image/")) {
          unavailableAttachmentCount += 1;
          continue;
        }
        loadedMediaRefs.push(`media:${cleanHash}`);
        pendingImages.push({
          type: "image",
          data: asset.base64,
          mimeType: asset.mimeType,
        });
      }
    }
    const hasActivityImages = Boolean(activeActivityCtx?.images && activeActivityCtx.images.length > 0);
    if (hasActivityImages) {
      pendingImages.push(...activeActivityCtx!.images!);
    }
    const hasVisualAttachments =
      (Array.isArray(opts.attachments) && opts.attachments.length > 0) || Boolean(opts.videoClip);
    const wantsAudioProcessing = Boolean(
      opts.voiceClip &&
        this.deps.media &&
        (opts.voiceClip.source === "system_audio" || !opts.userText.trim()),
    );
    const storedUserEv = opts.userEventId
      ? this.deps.events.getById(opts.userEventId)
      : null;
    const existingAttachmentDigest =
      storedUserEv?.metadata &&
      typeof storedUserEv.metadata.attachmentDigest === "string" &&
      storedUserEv.metadata.attachmentDigest.trim().length > 0
        ? storedUserEv.metadata.attachmentDigest.trim()
        : null;
    const isPureImageTurn = Boolean(
      opts.userEventId &&
        !hasActivityImages &&
        !opts.videoClip &&
        !wantsAudioProcessing &&
        loadedMediaRefs.length > 0,
    );
    const isPureVideoTurn = Boolean(
      opts.userEventId &&
        !hasActivityImages &&
        !wantsAudioProcessing &&
        (!opts.attachments ||
          opts.attachments.every((h) => videoOwnedFrames.has(h.trim().toLowerCase()))),
    );

    if (pendingImages.length > 0) {
      const imgResolution = await executeModalityRoute(
        {
          modality: "image",
          mimeType: pendingImages[0]!.mimeType,
          images: pendingImages,
          mediaRefs: loadedMediaRefs,
          contextHint: opts.userText ? redactSecrets(opts.userText).text : undefined,
        },
        {
          chatCapabilities: chatCaps,
          syncProxyCapabilities: imageSyncProxyCaps,
          explicitDigestCapabilities: explicitDigestCaps,
          summaryHandlers: {
            summarizeImage: async (req) => {
              if (isPureImageTurn) {
                if (existingAttachmentDigest) return existingAttachmentDigest;
                const job = this.host.scheduleAttachmentDigest({
                  eventId: opts.userEventId!,
                  attachments: opts.attachments,
                  userText: opts.userText ? redactSecrets(opts.userText).text : undefined,
                });
                if (job) {
                  return await this.host.awaitJobOrAbort(job, opts.signal);
                }
              }
              const summary = await this.host.summarizeImagesForSyncProxy(req);
              if (summary && isPureImageTurn) {
                const doneEv = this.deps.events.setAttachmentDigestState(opts.userEventId!, {
                  status: "done",
                  digest: summary,
                });
                if (doneEv) this.deps.onAttachmentDigestUpdated?.(doneEv);
              }
              return summary;
            },
          },
          promptsDir: this.deps.promptsDir,
          signal: opts.signal,
        },
      );
      imageBlocks.push(...imgResolution.images);
      if (imgResolution.injectedText) {
        modalityInjectedNotes.push(imgResolution.injectedText);
      }
    }

    // Spec 11 Phase 4：若 videoClip 附带原生视频 mediaHash，统一走 ModalityRouter 的 direct vs decompose 双路线
    let videoDirectNote = "";
    let hasAttachedVideoKeyframes = Boolean(
      opts.videoClip && !opts.videoClip.mediaHash && imageBlocks.length > 0,
    );
    if (opts.videoClip?.mediaHash && this.deps.media) {
      const cleanVidHash = opts.videoClip.mediaHash.trim().toLowerCase();
      const vidAsset = await this.deps.media.readForLlm(cleanVidHash);
      const keyframes: Array<{ mimeType: string; base64: string }> = [];
      const frameRefs: string[] = [];
      for (const fh of opts.videoClip.frameHashes ?? []) {
        const cleanFh = fh.trim().toLowerCase();
        const frameAsset = await this.deps.media.readForLlm(cleanFh);
        if (frameAsset && !frameAsset.expired && frameAsset.mimeType.startsWith("image/")) {
          keyframes.push({ mimeType: frameAsset.mimeType, base64: frameAsset.base64 });
          frameRefs.push(`media:${cleanFh}`);
        }
      }
      if ((vidAsset && !vidAsset.expired) || keyframes.length > 0) {
        const vidRes = await executeModalityRoute(
          {
            modality: "video",
            mediaHash: cleanVidHash,
            mediaRefs: frameRefs.length > 0 ? frameRefs : [`media:${cleanVidHash}`],
            mimeType: opts.videoClip.mimeType?.trim() || vidAsset?.mimeType || "video/mp4",
            base64: vidAsset && !vidAsset.expired ? vidAsset.base64 : undefined,
            durationSec: opts.videoClip.durationSec,
            keyframes,
            contextHint: opts.userText ? redactSecrets(opts.userText).text : undefined,
          },
          {
            chatCapabilities: chatCaps,
            syncProxyCapabilities: videoSyncProxyCaps,
            explicitDigestCapabilities: explicitDigestCaps,
            maxInlineVideoDurationSec: cfg.llm?.maxInlineVideoDurationSec,
            summaryHandlers: {
              summarizeImage: async (req) => {
                if (isPureVideoTurn) {
                  if (existingAttachmentDigest) return existingAttachmentDigest;
                  const job = this.host.scheduleAttachmentDigest({
                    eventId: opts.userEventId!,
                    videoClip: opts.videoClip,
                    userText: opts.userText ? redactSecrets(opts.userText).text : undefined,
                  });
                  if (job) {
                    return await this.host.awaitJobOrAbort(job, opts.signal);
                  }
                }
                const summary = await this.host.summarizeImagesForSyncProxy(req);
                if (summary && isPureVideoTurn) {
                  const doneEv = this.deps.events.setAttachmentDigestState(opts.userEventId!, {
                    status: "done",
                    digest: summary,
                  });
                  if (doneEv) this.deps.onAttachmentDigestUpdated?.(doneEv);
                }
                return summary;
              },
              summarizeAudio: (req) => this.host.summarizeAudioForSyncProxy(req),
              summarizeVideo: this.deps.mediaDigestClient
                ? async (req) => {
                    if (isPureVideoTurn) {
                      if (existingAttachmentDigest) return existingAttachmentDigest;
                      const job = this.host.scheduleAttachmentDigest({
                        eventId: opts.userEventId!,
                        videoClip: opts.videoClip,
                        userText: opts.userText ? redactSecrets(opts.userText).text : undefined,
                      });
                      if (job) {
                        return await this.host.awaitJobOrAbort(job, opts.signal);
                      }
                    }
                    const summary = await this.deps.mediaDigestClient!.summarizeVideo(
                      req,
                      "foreground",
                    );
                    if (summary && isPureVideoTurn) {
                      const doneEv = this.deps.events.setAttachmentDigestState(
                        opts.userEventId!,
                        {
                          status: "done",
                          digest: summary,
                        },
                      );
                      if (doneEv) this.deps.onAttachmentDigestUpdated?.(doneEv);
                    }
                    return summary;
                  }
                : undefined,
            },
            promptsDir: this.deps.promptsDir,
            signal: opts.signal,
          },
        );
        videoBlocks.push(...vidRes.videos);
        imageBlocks.push(...vidRes.images);
        audioBlocks.push(...vidRes.audios);
        hasAttachedVideoKeyframes = vidRes.mode === "decompose" && vidRes.images.length > 0;
        if (vidRes.mode === "direct" && vidRes.injectedText) {
          videoDirectNote = vidRes.injectedText;
        } else if (vidRes.injectedText) {
          modalityInjectedNotes.push(vidRes.injectedText);
        }
      }
    }

    let currentAudioDigest: string | null = null;
    if (wantsAudioProcessing && opts.voiceClip && this.deps.media) {
      const existingAudioDigest = !hasVisualAttachments ? existingAttachmentDigest : null;

      const audioAsset = await this.deps.media.readForLlm(opts.voiceClip.mediaHash);
      if (audioAsset && !audioAsset.expired && audioAsset.mimeType.startsWith("audio/")) {
        const rawMime = (opts.voiceClip.mimeType?.trim() || audioAsset.mimeType).toLowerCase();
        const audioRes = await executeModalityRoute(
          {
            modality: "audio",
            mediaHash: opts.voiceClip.mediaHash,
            mimeType: rawMime,
            base64: audioAsset.base64,
            durationSec: opts.voiceClip.durationSec,
            audioSource: opts.voiceClip.source,
            contextHint: opts.userText ? redactSecrets(opts.userText).text : undefined,
          },
          {
            chatCapabilities: chatCaps,
            syncProxyCapabilities: audioSyncProxyCaps,
            explicitDigestCapabilities: explicitDigestCaps,
            summaryHandlers: {
              summarizeAudio: async (req) => {
                if (existingAudioDigest) return existingAudioDigest;
                // 纯音频有事件 ID 且后台显式 digest 正在运行或可复用时，复用同一后台摘要任务防双倍调用
                if (opts.userEventId && !hasVisualAttachments && this.host.isExplicitAudioDigestAvailable()) {
                  const job = this.host.scheduleAttachmentDigest({
                    eventId: opts.userEventId,
                    voiceClip: opts.voiceClip,
                    userText: opts.userText ? redactSecrets(opts.userText).text : undefined,
                  });
                  if (job) {
                    return await this.host.awaitJobOrAbort(job, opts.signal);
                  }
                }
                const summary = await this.host.summarizeAudioForSyncProxy(req);
                if (summary && opts.userEventId && !hasVisualAttachments) {
                  const doneEv = this.deps.events.setAttachmentDigestState(opts.userEventId, {
                    status: "done",
                    digest: summary,
                  });
                  if (doneEv) this.deps.onAttachmentDigestUpdated?.(doneEv);
                }
                return summary;
              },
            },
            promptsDir: this.deps.promptsDir,
            signal: opts.signal,
          },
        );
        if (audioRes.mode === "direct" && audioRes.audios.length > 0) {
          audioBlocks.push(...audioRes.audios);
        } else if (audioRes.mode === "sync_digest" && audioRes.digestText) {
          currentAudioDigest = audioRes.digestText;
        } else if (existingAudioDigest) {
          currentAudioDigest = existingAudioDigest;
        } else if (audioRes.injectedText) {
          modalityInjectedNotes.push(audioRes.injectedText);
        }
      } else if (existingAudioDigest) {
        currentAudioDigest = existingAudioDigest;
      }
    }

    const mediaPrepMs = Math.max(0, this.deps.clock.now() - mediaPrepStartMs);
    const textWithVoice = formatUserTextWithVoice(
      opts.userText,
      opts.voiceClip,
      currentAudioDigest,
    );
    const displayUserText = this.formatUserTextWithSticker(textWithVoice, opts.stickerId);
    const videoNote = videoDirectNote
      ? videoDirectNote
      : opts.videoClip && hasAttachedVideoKeyframes
        ? `[附带了一段约 ${Math.max(1, Math.round(opts.videoClip.durationSec))} 秒的短视频，以下是按时间提取的画面帧]`
        : "";
    const mediaRefNote =
      loadedMediaRefs.length > 0 ? `[图片引用: ${loadedMediaRefs.join(", ")}]` : "";
    const audioRefNote =
      opts.voiceClip?.mediaHash && /^[a-f0-9]{64}$/i.test(opts.voiceClip.mediaHash.trim())
        ? audioBlocks.length > 0
          ? `[附带了音频原声，可直接聆听：media:${opts.voiceClip.mediaHash.trim().toLowerCase()}]`
          : `[音频引用: media:${opts.voiceClip.mediaHash.trim().toLowerCase()}]`
        : "";
    const unavailableNote =
      unavailableAttachmentCount > 0 ? `[附带了 ${unavailableAttachmentCount} 张图片，暂无法读取]` : "";
    const userShareImages = Array.isArray(opts.userShare?.images)
      ? opts.userShare.images.filter((s) => s.trim().length > 0)
      : [];
    const userShareImageNote =
      userShareImages.length > 0 ? `\n[附带图片引用: ${userShareImages.join(", ")}]` : "";
    const userShareBlock = opts.userShare?.content?.trim()
      ? `[${userLabel}从抽屉取出《${opts.userShare.title || "未命名便签"}》一次性递给你看这一次（原件仍留在对方抽屉）]\n${opts.userShare.content.trim()}${userShareImageNote}`
      : "";
    const pinnedLessonsBlock = renderPinnedLessonsBlock(lessonPins);
    const topText = [
      (opts.turnEnvelope ?? opts.timeHint)?.trim() ?? "",
      pinnedLessonsBlock,
      displayUserText,
      userShareBlock,
      videoNote,
      ...modalityInjectedNotes,
      mediaRefNote,
      audioRefNote,
      unavailableNote,
    ]
      .filter((s) => s.trim().length > 0)
      .join("\n");

    const runtimeBlock = `<runtime_context>\n${ctxBlocks.join("\n")}\n</runtime_context>`;
    let styleAnchorBlock = "";
    if ((opts.mode === "chat" || activeActivityCtx?.slug === "cinema") && cfg.dynamicStyleAnchor) {
      const customAnchorRaw = await readOptionalMemoryFile(
        this.deps.dataDir,
        "core/style_anchor.md",
      );
      const rawBody = customAnchorRaw ? stripFrontmatter(customAnchorRaw).trim() : "";
      const body = rawBody ? Array.from(rawBody).slice(0, STYLE_ANCHOR_MAX_CHARS).join("") : "";
      if (body) {
        styleAnchorBlock = `\n\n<style_anchor>\n${body}\n</style_anchor>`;
      }
    }
    const fullText = topText
      ? `${topText}\n\n${runtimeBlock}${styleAnchorBlock}`
      : `${runtimeBlock}${styleAnchorBlock}`;
    const mediaBlocks: Array<ChatImageContent | ChatAudioContent | ChatVideoContent> = [
      ...imageBlocks,
      ...audioBlocks,
      ...videoBlocks,
    ];
    const content: ChatUserContent =
      mediaBlocks.length > 0 ? [{ type: "text", text: fullText }, ...mediaBlocks] : fullText;
    return {
      content,
      injectedDoorNoteMaxId,
      deliveredDueKeys,
      recallCount,
      recallChars,
      recallMs,
      mediaPrepMs,
      runtimeChars: runtimeBlock.length,
      lessonPins,
      ...(activeActivityCtx?.snapshot ? { activitySnapshot: activeActivityCtx.snapshot } : {}),
    };
  }

  /**
   * Layer 2（一次性固化进 `<turn_event>`）：收集上一轮以来的所有一次性增量事件。
   * 仅收集与格式化，不推进游标；游标与基线快照须在非静默轮次成功落盘后推进。
   */
  async collectTurnDeltaItems(opts: {
    nowMs: number;
    tz: string;
    userLabel: string;
  }): Promise<{
    items: string[];
    injectedNoticeMaxId: string | null;
    injectedDeskMaxUpdatedAt: number | null;
    injectedHubMaxUpdatedAt: number | null;
    injectedDrawerTitlesMaxUpdatedAt: number | null;
    injectedHousePresenceMaxUpdatedAt: number | null;
    pendingBaselineSnapshot: SessionBaselineSnapshot | null;
    consumedPrefixDeltaEntries: Array<[string, string]>;
    pendingAnnouncedStateLongTerm: { set: true; value: string | null } | null;
  }> {
    const { nowMs, tz, userLabel } = opts;
    const cfg = this.deps.getConfig();
    const items: string[] = [];

    // 1. 同屋在场感（house_presence）增量
    let injectedHousePresenceMaxUpdatedAt: number | null = null;
    const housePresenceBookProgress = new Map<string, "doing" | "done">();
    if (this.deps.housePresenceProvider?.renderDeltaLines) {
      const hpSeenRaw = this.deps.events.getCursor("house_presence_seen_at");
      const hpSeenAtMs = hpSeenRaw ? Number(hpSeenRaw) || 0 : 0;
      try {
        const hpDelta = this.deps.housePresenceProvider.renderDeltaLines(hpSeenAtMs, tz);
        for (const ln of hpDelta.lines) items.push(ln);
        if (hpDelta.bookProgressItems) {
          for (const [itemId, status] of hpDelta.bookProgressItems) {
            housePresenceBookProgress.set(itemId, status);
          }
        }
        injectedHousePresenceMaxUpdatedAt = hpDelta.maxUpdatedAt;
      } catch {
        // ignore
      }
    }

    // 2. 系统事实（events_notice：拆封、已读分享、书房批注、门缝纸条已读等）
    let injectedNoticeMaxId: string | null = null;
    const noticedHubNoteIds = new Set<string>();
    const unnoticedEvents = this.deps.events.listUnnoticedEvents(20);
    if (unnoticedEvents.length > 0) {
      injectedNoticeMaxId = unnoticedEvents[unnoticedEvents.length - 1]!.id;
      for (const ev of unnoticedEvents) {
        const when = vagueMomentWhen(ev.createdAt, nowMs, tz, { recentAsJustNow: true });
        const meta = ev.metadata ?? {};
        const title = typeof meta.title === "string" ? meta.title : "";
        if (ev.kind === "privacy.peeked") {
          items.push(`${userLabel}在${when}拆封查看了上锁抽屉中的「${title || ev.content}」`);
        } else if (ev.kind === "share.opened") {
          items.push(`${userLabel}在${when}打开阅读了你分享的「${title || ev.content}」`);
        } else if (ev.kind === "hub.note.opened") {
          const itemTitle =
            typeof meta.itemTitle === "string" && meta.itemTitle.trim()
              ? `《${meta.itemTitle.trim()}》`
              : "架上作品";
          const anchor =
            typeof meta.anchorLabel === "string" && meta.anchorLabel.trim()
              ? `（${meta.anchorLabel.trim()}）`
              : "";
          items.push(`${userLabel}在${when}拆阅了你在${itemTitle}${anchor}的剧透折叠批注`);
        } else if (ev.kind === "hub.note.added") {
          if (typeof meta.noteId === "string" && meta.noteId.trim()) {
            noticedHubNoteIds.add(meta.noteId.trim());
          }
          const itemTitle =
            typeof meta.itemTitle === "string" && meta.itemTitle.trim()
              ? `《${meta.itemTitle.trim()}》`
              : "架上作品";
          const anchor =
            typeof meta.anchorLabel === "string" && meta.anchorLabel.trim()
              ? `（${meta.anchorLabel.trim()}）`
              : "";
          const repliedToResident = meta.repliedToActor === "resident";
          const locked = meta.lockedForResident === true;
          const excerpt =
            !locked && typeof meta.bodyExcerpt === "string" && meta.bodyExcerpt.trim()
              ? `：「${meta.bodyExcerpt.trim()}」`
              : "";
          if (locked) {
            items.push(
              repliedToResident
                ? `${userLabel}在${when}回复了你在${itemTitle}${anchor}的批注（超出你当前进度，防剧透已折叠）`
                : `${userLabel}在${when}在${itemTitle}${anchor}留了一条新批注（超出你当前进度，防剧透已折叠）`,
            );
          } else {
            items.push(
              repliedToResident
                ? `${userLabel}在${when}回复了你在${itemTitle}${anchor}的批注${excerpt}`
                : `${userLabel}在${when}在${itemTitle}${anchor}留了一条新批注${excerpt}`,
            );
          }
        } else if (ev.kind === "door_note.opened") {
          const excerpt =
            typeof meta.excerpt === "string" && meta.excerpt.trim()
              ? `（「${meta.excerpt.trim()}」）`
              : "";
          items.push(`${userLabel}在${when}拆阅了你留在门缝下的纸条${excerpt}`);
        } else if (ev.kind === "music.listen_together") {
          const esc = (s: string) => s.replace(/\r?\n+/g, " ").replace(/</g, "&lt;").replace(/>/g, "&gt;").trim();
          const enabled = meta.listenTogether === true;
          const trackTitleRaw = typeof meta.trackTitle === "string" ? esc(meta.trackTitle) : "";
          const trackTitle = trackTitleRaw ? `（正在放《${trackTitleRaw}》）` : "";
          items.push(
            enabled
              ? `${userLabel}在${when}打开了唱片机「一起听」，把另一只耳机递给了你${trackTitle}`
              : `${userLabel}在${when}收起了唱片机「一起听」`,
          );
        } else if (ev.kind === "music.relay_queued") {
          const esc = (s: string) => s.replace(/\r?\n+/g, " ").replace(/</g, "&lt;").replace(/>/g, "&gt;").trim();
          const trackTitleRaw = typeof meta.trackTitle === "string" ? esc(meta.trackTitle) : "";
          const trackTitle = trackTitleRaw ? `《${trackTitleRaw}》` : "一首歌";
          const artistRaw = typeof meta.artist === "string" ? esc(meta.artist) : "";
          const artist = artistRaw ? `${artistRaw} - ` : "";
          const noteRaw = typeof meta.note === "string" ? esc(meta.note) : "";
          const note = noteRaw ? `（附言：「${noteRaw}」）` : "";
          items.push(`${userLabel}在${when}往一起听接力队列的下一首悄悄排了 ${artist}${trackTitle}${note}`);
        } else {
          items.push(`（${when}）${ev.content}`);
        }
      }
    }

    // 3. 共享书桌用户变动增量
    let injectedDeskMaxUpdatedAt: number | null = null;
    if (this.deps.spaceProvider) {
      const seenCursorRaw = this.deps.events.getCursor("desk_seen_at");
      const seenAtMs = seenCursorRaw ? Number(seenCursorRaw) || 0 : 0;
      const deskDelta = await this.deps.spaceProvider
        .buildDeskDelta(seenAtMs)
        .catch(() => ({ lines: [], maxUserUpdatedAt: null }));
      for (const ln of deskDelta.lines) items.push(ln);
      injectedDeskMaxUpdatedAt = deskDelta.maxUserUpdatedAt;
    }

    // 4. 活动中心（书房/影单）用户变动增量（跳过已在 events_notice 播报过的同条批注与同轮屋内近况已报过的书架进度）
    let injectedHubMaxUpdatedAt: number | null = null;
    if (this.deps.hubProvider) {
      const hubSeenRaw = this.deps.events.getCursor("hub_seen_at");
      const hubSeenAtMs = hubSeenRaw ? Number(hubSeenRaw) || 0 : 0;
      try {
        const deltaOpts: {
          excludeNoteIds?: ReadonlySet<string>;
          excludeBookProgressItems?: ReadonlyMap<string, "doing" | "done">;
        } = {};
        if (noticedHubNoteIds.size > 0) deltaOpts.excludeNoteIds = noticedHubNoteIds;
        if (housePresenceBookProgress.size > 0) {
          deltaOpts.excludeBookProgressItems = housePresenceBookProgress;
        }
        const hubDelta = this.deps.hubProvider.buildDelta(
          hubSeenAtMs,
          Object.keys(deltaOpts).length > 0 ? deltaOpts : undefined,
        );
        for (const ln of hubDelta.lines) items.push(ln);
        injectedHubMaxUpdatedAt = hubDelta.maxUserUpdatedAt;
      } catch {
        // ignore
      }
    }

    // 5. 对方抽屉新露出或更新开放标题
    let injectedDrawerTitlesMaxUpdatedAt: number | null = null;
    if (this.deps.spaceProvider?.buildVisibleUserDrawerTitlesContext) {
      const drawerTitlesSeenRaw = this.deps.events.getCursor("user_drawer_titles_seen_at");
      const drawerTitlesSeenAtMs = drawerTitlesSeenRaw ? Number(drawerTitlesSeenRaw) || 0 : 0;
      const drawerTitleCtx = await this.deps.spaceProvider
        .buildVisibleUserDrawerTitlesContext(drawerTitlesSeenAtMs)
        .catch(() => ({ block: "", maxUpdatedAt: null }));
      if (drawerTitleCtx.block.trim()) {
        items.push(drawerTitleCtx.block.trim());
      }
      injectedDrawerTitlesMaxUpdatedAt = drawerTitleCtx.maxUpdatedAt;
    }

    // 6. Layer 1 基线盘中漂移（跨午夜或外部修改 state / dates / status）
    let pendingBaselineSnapshot: SessionBaselineSnapshot | null = null;
    if (this.sessionBaselineSnapshot) {
      const snap = this.sessionBaselineSnapshot;
      const today = localDay(nowMs, tz);
      const crossedMidnight = today !== snap.localDay;
      const rawCoreState = await readOptionalMemoryFile(this.deps.dataDir, "core/state.md");
      const curShortTerm = rawCoreState ? (splitStateMarkdown(rawCoreState, today).shortTerm ?? "") : "";
      const rawCoreDates = await readOptionalMemoryFile(this.deps.dataDir, "core/dates.md");
      const curUpcomingBlock = rawCoreDates ? renderUpcomingDatesBlock(rawCoreDates, today, 7) : null;
      const curUpcomingDates = curUpcomingBlock
        ? stripUpcomingDatesWrapper(curUpcomingBlock)
        : "";
      const curUserStatusKey = `${cfg.userStatus?.undisturbed ? "1" : "0"}|${cfg.userStatus?.moodText ?? ""}`;
      const curResidentMood = cfg.residentStatus?.moodText ?? cfg.door.note ?? null;
      const curResidentStatusKey = `${curResidentMood ?? ""}`;

      let drifted = crossedMidnight;
      if (curShortTerm !== snap.shortTermState) {
        drifted = true;
        const inlineShortTerm = formatShortTermStateInline(curShortTerm);
        items.push(
          inlineShortTerm
            ? `${crossedMidnight ? "跨日短期状态更新" : "短期状态已更新"}：${clipCodePoints(inlineShortTerm, 240)}`
            : crossedMidnight
              ? "跨日短期状态已清空"
              : "短期状态已清空",
        );
      }
      if (curUpcomingDates !== snap.upcomingDates) {
        drifted = true;
        items.push(
          curUpcomingDates
            ? `${crossedMidnight ? "跨日近期纪念日更新" : "近期纪念日已更新"}：${clipCodePoints(curUpcomingDates.replace(/\s+/g, " "), 240)}`
            : crossedMidnight
              ? "跨日近期纪念日已清空"
              : "近期纪念日已清空",
        );
      }
      if (curUserStatusKey !== snap.userStatusKey) {
        drifted = true;
        const parts: string[] = [];
        if (cfg.userStatus?.undisturbed) parts.push("开着勿扰");
        if (cfg.userStatus?.moodText) parts.push(`心绪「${cfg.userStatus.moodText}」`);
        items.push(
          parts.length > 0
            ? `${userLabel}更新了状态：${parts.join("；")}`
            : `${userLabel}清空了状态`,
        );
      }
      if (curResidentStatusKey !== snap.residentStatusKey) {
        drifted = true;
        items.push(
          curResidentMood
            ? `我当前的个签已更新为：「${curResidentMood}」`
            : "我已清空左上角个签",
        );
      }
      if (drifted) {
        pendingBaselineSnapshot = {
          localDay: today,
          shortTermState: curShortTerm,
          upcomingDates: curUpcomingDates,
          userStatusKey: curUserStatusKey,
          residentStatusKey: curResidentStatusKey,
        };
      }
    }

    // 7. 盘中 Static Prefix 变更（stickers / core 文件）按行 diff 一次性播报后消费
    const consumedPrefixDeltaEntries: Array<[string, string]> = [];
    let pendingAnnouncedStateLongTerm: { set: true; value: string | null } | null = null;
    if (this.prefixDelta.size > 0) {
      for (const [rel, body] of this.prefixDelta.entries()) {
        consumedPrefixDeltaEntries.push([rel, body]);
        if (rel === "core/state.md") {
          pendingAnnouncedStateLongTerm = { set: true, value: this.prefixDeltaStateLongTerm };
        }
        const summary = formatPrefixDeltaSummary(this.lastAnnouncedPrefixBodies.get(rel), body, 280);
        if (rel === "stickers") {
          items.push(`贴纸库已更新：${summary}`);
        } else {
          items.push(`核心记忆 ${rel} 已更新：${summary}`);
        }
      }
    }

    return {
      items,
      injectedNoticeMaxId,
      injectedDeskMaxUpdatedAt,
      injectedHubMaxUpdatedAt,
      injectedDrawerTitlesMaxUpdatedAt,
      injectedHousePresenceMaxUpdatedAt,
      pendingBaselineSnapshot,
      consumedPrefixDeltaEntries,
      pendingAnnouncedStateLongTerm,
    };
  }

  /** 非静默轮次落盘后，消费已播报的 prefixDelta 与长期状态基线 */
  commitConsumedPrefixDeltas(
    consumedPrefixDeltaEntries: ReadonlyArray<[string, string]>,
    pendingAnnouncedStateLongTerm: { set: true; value: string | null } | null,
  ): void {
    if (consumedPrefixDeltaEntries.length > 0) {
      for (const [k, v] of consumedPrefixDeltaEntries) {
        this.lastAnnouncedPrefixBodies.set(k, v);
        if (this.prefixDelta.get(k) === v) {
          this.prefixDelta.delete(k);
        }
      }
    }
    if (pendingAnnouncedStateLongTerm?.set) {
      this.lastAnnouncedStateLongTerm = pendingAnnouncedStateLongTerm.value;
    }
  }

  /** 仅在已知本轮是否消费了上一笔 prefixDelta 后同步 Static Prefix 文件变更，修复 A -> B -> A 回退漏通知 */
  async syncStaticPrefixDelta(touchedMemoryPaths: ReadonlySet<string>): Promise<void> {
    const today = localDay(this.deps.clock.now(), this.deps.clock.timeZone);
    for (const rel of touchedMemoryPaths) {
      if (STATIC_PREFIX_PATHS.has(rel)) {
        const raw = await readOptionalMemoryFile(this.deps.dataDir, rel);
        if (rel === "core/state.md") {
          // 短期状态走 <session_baseline> 与漂移检测，仅长期主线相对最近已播报值变化（含清空/改回）才进增量
          const latestLongTerm = raw ? splitStateMarkdown(raw, today).longTerm : null;
          if (latestLongTerm !== this.lastAnnouncedStateLongTerm) {
            this.prefixDelta.set(rel, latestLongTerm ?? "（当前已无进行中的长线）");
            this.prefixDeltaStateLongTerm = latestLongTerm;
          } else {
            this.prefixDelta.delete(rel);
            this.prefixDeltaStateLongTerm = this.lastAnnouncedStateLongTerm;
          }
          continue;
        }
        const prevBody = this.lastAnnouncedPrefixBodies.get(rel) ?? null;
        if (raw !== prevBody) {
          if (raw) this.prefixDelta.set(rel, raw);
          else this.prefixDelta.delete(rel);
        } else {
          this.prefixDelta.delete(rel);
        }
      }
    }
  }
}
