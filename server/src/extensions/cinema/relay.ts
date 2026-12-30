import { AsyncMutex } from "../../core/mutex.ts";
import { normalizeMatchKey, parseScreenProgress } from "../hub/types.ts";
import {
  extractRelayTimelineText,
  extractVerifiedCharacters,
  isCinemaSoloSession,
  MAX_PENDING_RELAY_CONTENT_CHARS,
  MAX_PENDING_RELAY_CONTENT_SEGMENTS,
  normalizeTopicHint,
  parseProgressToSec,
  parseSingleClockToSec,
  trimRelayFallbackText,
  type ActivitySessionView,
  type CinemaBridgeHealth,
  type CinemaPendingRelaySegment,
  type CinemaPluginHost,
  type CinemaPullPack,
  type CinemaRelayHarvestResult,
  type CinemaSoloRelaySegment,
} from "./types_and_helpers.ts";

export class CinemaRelayController {
  readonly relayMutex = new AsyncMutex();
  private relaySessionId: string | null = null;
  private relayDramaName = "";
  private relaySeq = 0;
  private lastRelayHarvestMs = 0;
  /** 自上次对话/主动搭话确认以来已落库的新接力段计数与近期摘要（用于 Layer 2 主动搭话水位与伴看卡展示；旧段正文自动裁剪防挂机内存增长） */
  pendingRelaySegments: CinemaPendingRelaySegment[] = [];

  constructor(private readonly host: CinemaPluginHost) {}

  getRelayDramaName(): string {
    return this.relayDramaName;
  }

  setRelayDramaName(dramaName: string): void {
    this.relayDramaName = dramaName.trim();
  }

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.relayMutex.runExclusive(fn);
  }

  resetRelayState(sessionId: string | null = null, dramaName = ""): void {
    this.relaySessionId = sessionId;
    this.relayDramaName = dramaName.trim();
    this.lastRelayHarvestMs = 0;
    this.pendingRelaySegments = [];
  }

  /** 仅保留最近若干段在总字符预算内的正文供伴看唤醒卡展示，更早段落释放 content 但保留 seq/chars 统计 */
  private prunePendingRelayContent(): void {
    let keptSegments = 0;
    let keptChars = 0;
    for (let i = this.pendingRelaySegments.length - 1; i >= 0; i--) {
      const seg = this.pendingRelaySegments[i]!;
      if (!seg.content) continue;
      const isNewest = keptSegments === 0;
      if (isNewest) {
        if (seg.content.length > MAX_PENDING_RELAY_CONTENT_CHARS) {
          seg.content = seg.content.slice(-MAX_PENDING_RELAY_CONTENT_CHARS);
        }
        keptSegments = 1;
        keptChars = seg.content.length;
        continue;
      }
      if (
        keptSegments >= MAX_PENDING_RELAY_CONTENT_SEGMENTS ||
        keptChars + seg.content.length > MAX_PENDING_RELAY_CONTENT_CHARS
      ) {
        seg.content = undefined;
      } else {
        keptSegments += 1;
        keptChars += seg.content.length;
      }
    }
  }

  syncRelaySessionAndDrama(sessionId: string, dramaName?: string): void {
    const cleanDrama = this.host.resolveCanonicalDrama(dramaName);
    if (this.relaySessionId !== sessionId) {
      this.resetRelayState(sessionId, cleanDrama);
      return;
    }
    if (cleanDrama && this.relayDramaName && cleanDrama !== this.relayDramaName) {
      this.resetRelayState(sessionId, cleanDrama);
      void this.host.clearProposalsForOtherDrama(cleanDrama);
      return;
    }
    if (cleanDrama && !this.relayDramaName) {
      this.relayDramaName = cleanDrama;
    }
  }

  syncRelayBridgeMetadata(
    session: ActivitySessionView,
    fields: {
      dramaName: string;
      episodeTitle: string;
      progress: string;
      isPaused?: boolean;
      hasWindow?: boolean;
      windowOwner?: string;
      windowBundleId?: string;
      contentMode?: string;
      contentModeOverride?: string;
      bridgeConnected?: boolean;
      panelsCount?: number;
      onlyUpdateIfChanged: boolean;
    },
  ): { segmentsCount: number; totalChars: number; watermarkSeq: number } {
    const resolvedDrama = this.host.resolveUsableDrama(fields.dramaName, fields.hasWindow);
    const cleanEpisodeTitle = this.host.resolveUsableEpisodeTitle(fields.episodeTitle, fields.hasWindow);
    if (resolvedDrama) {
      this.syncRelaySessionAndDrama(session.id, resolvedDrama);
    }
    const stats = this.getRelayStats();
    const latest = this.host.getActiveSession();
    if (!latest || latest.id !== session.id) return stats;

    const posSec = parseProgressToSec(fields.progress);
    const nextTitle = resolvedDrama || cleanEpisodeTitle || latest.title;
    const nextTopic = resolvedDrama ? normalizeTopicHint(resolvedDrama) : latest.topicHint;
    const contentMode = (fields.contentMode ?? "").trim();
    const contentModeOverride = (fields.contentModeOverride ?? "").trim();
    const windowOwner = fields.hasWindow === false ? "" : (fields.windowOwner ?? "").trim();
    const windowBundleId = fields.hasWindow === false ? "" : (fields.windowBundleId ?? "").trim();
    const nextBridgeConnected = fields.bridgeConnected ?? true;

    const changedVisually =
      nextTitle !== latest.title ||
      latest.metadata.bridgeConnected !== nextBridgeConnected ||
      (cleanEpisodeTitle.length > 0 &&
        cleanEpisodeTitle !== String(latest.metadata.episodeTitle ?? "")) ||
      (fields.progress.length > 0 && fields.progress !== String(latest.metadata.progress ?? "")) ||
      (fields.isPaused !== undefined && fields.isPaused !== Boolean(latest.metadata.isPaused)) ||
      (fields.hasWindow !== undefined && fields.hasWindow !== (latest.metadata.hasWindow !== false)) ||
      (windowOwner.length > 0 && windowOwner !== String(latest.metadata.windowOwner ?? "")) ||
      (windowBundleId.length > 0 && windowBundleId !== String(latest.metadata.windowBundleId ?? "")) ||
      (contentMode.length > 0 && contentMode !== String(latest.metadata.contentMode ?? "")) ||
      (contentModeOverride.length > 0 &&
        contentModeOverride !== String(latest.metadata.contentModeOverride ?? "")) ||
      stats.segmentsCount !== Number(latest.metadata.relaySegmentsCount ?? 0);

    if (fields.onlyUpdateIfChanged && !changedVisually) {
      return stats;
    }

    // 注意：故意保留原 latest.lastHeartbeatAt，避免无人看管自动连播阻断防误结束巡检
    this.host.updateSessionMetadata(latest.id, {
      title: nextTitle,
      topicHint: nextTopic,
      heartbeatAt: latest.lastHeartbeatAt,
      metaPatch: {
        bridgeConnected: nextBridgeConnected,
        ...(resolvedDrama ? { dramaName: resolvedDrama } : {}),
        ...(cleanEpisodeTitle ? { episodeTitle: cleanEpisodeTitle } : {}),
        ...(fields.progress ? { progress: fields.progress } : {}),
        ...(posSec !== undefined ? { positionSec: posSec } : {}),
        ...(fields.isPaused !== undefined
          ? { playbackState: fields.isPaused ? "paused" : "playing", isPaused: fields.isPaused }
          : {}),
        ...(fields.hasWindow !== undefined ? { hasWindow: fields.hasWindow } : {}),
        ...(windowOwner ? { windowOwner } : {}),
        ...(windowBundleId ? { windowBundleId } : {}),
        ...(contentMode ? { contentMode } : {}),
        ...(contentModeOverride ? { contentModeOverride } : {}),
        ...(fields.panelsCount !== undefined ? { panelsCount: fields.panelsCount } : {}),
        relaySegmentsCount: stats.segmentsCount,
        relayChars: stats.totalChars,
      },
      broadcast: changedVisually,
    });
    return stats;
  }

  appendSoloRelaySegment(
    sessionId: string,
    segment: CinemaSoloRelaySegment,
  ): { segments: CinemaSoloRelaySegment[]; totalChars: number } {
    const current = this.host.getSessionById(sessionId);
    const existingRaw = Array.isArray(current?.metadata.soloRelaySegments)
      ? (current!.metadata.soloRelaySegments as CinemaSoloRelaySegment[])
      : [];
    const prevSeq =
      typeof current?.metadata.soloRelayNextSeq === "number" && Number.isFinite(current.metadata.soloRelayNextSeq)
        ? Math.max(0, Math.floor(current.metadata.soloRelayNextSeq))
        : existingRaw.reduce((max, s, idx) => Math.max(max, typeof s.seq === "number" ? s.seq : idx + 1), 0);
    const nextSeq = prevSeq + 1;
    const stampedSegment: CinemaSoloRelaySegment = { ...segment, seq: nextSeq };
    const next = [...existingRaw, stampedSegment];
    // 上限保护（最多 60 段 / 36000 字），按 FIFO 保留最新段落防 metadata 无限膨胀
    const MAX_SOLO_SEGMENTS = 60;
    const MAX_SOLO_CHARS = 36_000;
    while (next.length > MAX_SOLO_SEGMENTS) {
      next.shift();
    }
    let totalChars = next.reduce((acc, s) => acc + (typeof s.content === "string" ? s.content.length : 0), 0);
    while (next.length > 1 && totalChars > MAX_SOLO_CHARS) {
      const removed = next.shift();
      totalChars -= removed?.content.length ?? 0;
    }
    if (current) {
      this.host.updateSessionMetadata(sessionId, {
        heartbeatAt: current.lastHeartbeatAt,
        metaPatch: {
          soloRelaySegments: next,
          soloRelaySegmentsCount: next.length,
          soloRelayNextSeq: nextSeq,
        },
        broadcast: false,
      });
    }
    return { segments: next, totalChars };
  }

  private detectEpisodeLabel(title: string, episodeTitle?: string, progress?: string): string {
    const parsed = parseScreenProgress({
      title,
      episodeTitle,
      progress,
    });
    if (parsed.episode > 0) {
      return parsed.season > 0 ? `S${parsed.season}E${parsed.episode}` : `E${parsed.episode}`;
    }
    return parsed.episodeGroupLabel || "";
  }

  getRelayStats(): { segmentsCount: number; totalChars: number; watermarkSeq: number } {
    const segmentsCount = this.pendingRelaySegments.length;
    const totalChars = this.pendingRelaySegments.reduce((sum, s) => sum + s.chars, 0);
    const watermarkSeq =
      segmentsCount > 0 ? this.pendingRelaySegments[segmentsCount - 1]!.seq : 0;
    return { segmentsCount, totalChars, watermarkSeq };
  }

  /**
   * 第 1 层防溢出静默接力（方案 B：即时摘要 + 持久化落库）：
   * - 轻探 /health，当非暂停态且 subtitles_buffered >= relayThreshold 时提前 /pull?clear=1 收割时间轴；
   * - 即时调用可选 digest 槽位（复用伴看单轮剧情摘要提示词 + 已核实角色表 + 当时四宫格）压成 260 字内客观剧情摘要；
   *   未配置 digest 或失败时降级为按 relayMaxChars 确定性裁剪的纯文字时间轴；
   * - 直接作为不可变 `cinema_relay` 事件写入 SQLite `events`（自然按序进入 Segment 2 历史、睡前整理与检索，前端时间线隐藏不刷屏）；
   * - 绝不刷新 lastHeartbeatAt（防止自动播片导致防误结束巡检永远不触发）。
   */
  async harvestRelayIfNeeded(signal?: AbortSignal): Promise<CinemaRelayHarvestResult> {
    return this.relayMutex.runExclusive(async () => {
      const active = this.host.getActiveSession();
      if (!active || this.host.getActiveEndingCount() > 0) return { action: "idle" };
      const cfg = this.host.getCinemaConfig();
      if (!cfg.relayEnabled) return { action: "idle" };
      if (!this.host.hasBridgeConfigured()) return { action: "idle" };

      let healthRes = await this.host.bridgeJson<CinemaBridgeHealth>(
        "GET",
        "/health",
        undefined,
        signal,
        Math.min(cfg.timeoutMs, 1500),
      );
      if (!healthRes.ok || !healthRes.data) {
        if (this.host.getActiveEndingCount() > 0 || !this.host.getActiveSession()) {
          return { action: "idle" };
        }
        const recovered = await this.host.maybeAutoRecoverBridge(signal);
        if (recovered) {
          healthRes = await this.host.bridgeJson<CinemaBridgeHealth>(
            "GET",
            "/health",
            undefined,
            signal,
            Math.min(cfg.timeoutMs, 1500),
          );
        }
      }
      if (!healthRes.ok || !healthRes.data) {
        return { action: "unreachable" };
      }
      const health = healthRes.data;
      const healthHasWindow =
        typeof health.has_window === "boolean" ? health.has_window : undefined;
      const healthDrama = this.host.resolveUsableDrama(health.active_drama, healthHasWindow);
      const healthEp = this.host.resolveUsableEpisodeTitle(health.episode_title, healthHasWindow);
      const healthProgress = (health.progress || "").trim();
      const healthMode = (health.content_mode || "").trim();
      const healthModeOverride = (health.content_mode_override || "").trim();
      const healthPaused = typeof health.is_paused === "boolean" ? health.is_paused : undefined;
      const healthWindowOwner = healthHasWindow === false ? "" : (health.window_owner || "").trim();
      const healthWindowBundleId = healthHasWindow === false ? "" : (health.window_bundle_id || "").trim();
      const isSolo = isCinemaSoloSession(active);
      const prevDramaName = this.host.resolveUsableDrama(
        typeof active.metadata.dramaName === "string" ? active.metadata.dramaName : active.title,
        true,
      );
      const prevEpLabel = this.detectEpisodeLabel(
        String(active.metadata.dramaName ?? active.title),
        typeof active.metadata.episodeTitle === "string" ? active.metadata.episodeTitle : undefined,
        typeof active.metadata.progress === "string" ? active.metadata.progress : undefined,
      );
      const nextEpLabel = this.detectEpisodeLabel(
        healthDrama || String(active.metadata.dramaName ?? active.title),
        healthEp || undefined,
        healthProgress || undefined,
      );
      const dramaSwitched =
        isSolo &&
        Boolean(
          prevDramaName &&
            healthDrama &&
            normalizeMatchKey(prevDramaName) !== normalizeMatchKey(healthDrama),
        );
      const episodeSwitched =
        isSolo &&
        !dramaSwitched &&
        Boolean(prevEpLabel && nextEpLabel && prevEpLabel !== nextEpLabel) &&
        prevEpLabel !== "正片" &&
        nextEpLabel !== "正片";
      const soloShouldFlush = dramaSwitched || episodeSwitched;
      const buffered =
        typeof health.subtitles_buffered === "number" &&
        Number.isFinite(health.subtitles_buffered)
          ? health.subtitles_buffered
          : 0;
      const unpulledKeyframes =
        typeof health.unpulled_keyframes === "number" &&
        Number.isFinite(health.unpulled_keyframes)
          ? health.unpulled_keyframes
          : 0;
      const unpulledSceneFrames =
        typeof health.unpulled_scene_frames === "number" &&
        Number.isFinite(health.unpulled_scene_frames)
          ? health.unpulled_scene_frames
          : unpulledKeyframes;
      const secondsSinceLastSub =
        typeof health.seconds_since_last_sub === "number" &&
        Number.isFinite(health.seconds_since_last_sub)
          ? health.seconds_since_last_sub
          : null;
      const lastEventWasSceneCut = health.last_event_was_scene_cut === true;

      const checkNowMs = this.host.deps.clock.now();
      const sinceLastHarvestMs =
        this.lastRelayHarvestMs > 0 ? checkNowMs - this.lastRelayHarvestMs : Infinity;
      // 防快剪/综艺把接力切得过碎：距上次收割不足 90 秒且累计台词不足 15 句时，
      // 仅允许视觉帧达到硬溢出余量（relayGridFrames + 3）才触发 grid_full，其余稍候凑足一段更完整的画面与台词
      const tooSoonAndSparse = sinceLastHarvestMs < 90_000 && buffered < 15;

      // 三轨自然节奏收割条件：
      // 1. 视觉满格主轨（贴合电影剪辑节奏）：未拉取的新场景锚点帧（真切镜/画面字卡）达到 relayGridFrames（默认 12 帧）；
      //    若正值连续对白（< 2.5s）或距上次收割不足 90s 且台词稀少（< 15 句），且尚未达 relayGridFrames + 3，则稍候避免切碎
      const gridFullReady =
        unpulledSceneFrames >= cfg.relayGridFrames &&
        (unpulledSceneFrames >= cfg.relayGridFrames + 3 ||
          (!tooSoonAndSparse &&
            (lastEventWasSceneCut ||
              secondsSinceLastSub === null ||
              secondsSinceLastSub >= 2.5)));
      // 2. 对白密集 + 自然气口（防室内话痨戏半天不切大场景）：达到软门槛且遇切场或对白留白 >= 5s
      const dialogueSoftMin = Math.max(25, Math.floor(cfg.relayThreshold * 0.55));
      const dialoguePauseReady =
        buffered >= dialogueSoftMin &&
        (lastEventWasSceneCut || (secondsSinceLastSub !== null && secondsSinceLastSub >= 5.0));
      // 3. 台词硬上限兜底（防 cowatch 100 句队列溢出）
      const subtitleCapReady = buffered >= cfg.relayThreshold;
      const harvestTriggerReason: CinemaRelayHarvestResult["triggerReason"] = soloShouldFlush
        ? "solo_switch"
        : gridFullReady
          ? "grid_full"
          : dialoguePauseReady
            ? "dialogue_pause"
            : subtitleCapReady
              ? "subtitle_cap"
              : undefined;

      // 即使处于暂停态或字幕缓冲未达收割阈值，只要 /health 中的剧名/集数/进度/暂停态/窗口态/模式有变化，也立即同步会话并推送 SSE（不刷新 lastHeartbeatAt）
      const syncHealthMetadata = () => {
        const current = this.host.getActiveSession();
        if (!current || current.id !== active.id) return;
        this.syncRelayBridgeMetadata(current, {
          dramaName: healthDrama,
          episodeTitle: healthEp,
          progress: healthProgress,
          isPaused: healthPaused,
          hasWindow: healthHasWindow,
          windowOwner: healthWindowOwner,
          windowBundleId: healthWindowBundleId,
          contentMode: healthMode,
          contentModeOverride: healthModeOverride,
          onlyUpdateIfChanged: true,
        });
      };

      const emitSoloFlushForPrev = () => {
        if (!this.host.deps.onSoloEpisodeCompleted) return;
        const prevTitle = prevDramaName || String(active.metadata.dramaName ?? active.title);
        this.host.deps.onSoloEpisodeCompleted({
          sessionId: active.id,
          slug: "cinema",
          title: prevTitle,
          topicHint: active.topicHint,
          sinceEventId: active.startEventId,
          untilEventId: "",
          reason: "finished",
          watchMode: "solo",
          ...(prevDramaName ? { filterDramaName: prevDramaName } : {}),
        });
      };

      if (health.cowatch === false || health.is_paused === true) {
        // 暂停态若检测到独看切集/换剧：有待冲刷台词且桥接仍在伴看态则先走 /pull 收尾；否则先按旧作品触发合成再更新元数据
        if (soloShouldFlush && health.cowatch !== false && buffered > 0) {
          // fall through to /pull flush
        } else {
          if (soloShouldFlush) {
            emitSoloFlushForPrev();
          }
          syncHealthMetadata();
          return { action: "skipped_paused" };
        }
      }
      if (!harvestTriggerReason) {
        syncHealthMetadata();
        return {
          action: "below_threshold",
          sessionId: active.id,
          title: (healthDrama || healthEp || active.title).trim() || active.title,
          progress: healthProgress || undefined,
          isPaused: false,
          bufferedBefore: buffered,
          unpulledKeyframesBefore: unpulledKeyframes,
        };
      }

      const pullRes = await this.host.bridgeJson<CinemaPullPack>("GET", "/pull", { clear: "1" }, signal);
      if (!pullRes.ok || !pullRes.data) {
        return { action: "unreachable", bufferedBefore: buffered };
      }
      const pack = pullRes.data;
      const packIsPaused = Boolean(pack.is_paused);
      const packHasWindow =
        typeof pack.has_window === "boolean" ? pack.has_window : healthHasWindow;
      const packWindowOwner =
        packHasWindow === false ? "" : (pack.window_owner || healthWindowOwner).trim();
      const packWindowBundleId =
        packHasWindow === false ? "" : (pack.window_bundle_id || healthWindowBundleId).trim();
      const dramaName = this.host.resolveUsableDrama(
        pack.drama_name || healthRes.data.active_drama,
        packHasWindow,
      );
      const episodeTitle = this.host.resolveUsableEpisodeTitle(
        pack.episode_title || healthRes.data.episode_title,
        packHasWindow,
      );
      const progress = (pack.latest_playback_progress || healthRes.data.progress || "").trim();
      this.syncRelaySessionAndDrama(active.id, dramaName);

      const packDramaSwitched =
        isSolo &&
        Boolean(
          prevDramaName &&
            dramaName &&
            normalizeMatchKey(prevDramaName) !== normalizeMatchKey(dramaName),
        );
      const flushPrev = isSolo && (dramaSwitched || packDramaSwitched || episodeSwitched);
      const { text, entryCount } = extractRelayTimelineText(pack);
      if (!text) {
        if (flushPrev) {
          emitSoloFlushForPrev();
        }
        syncHealthMetadata();
        return {
          action: "below_threshold",
          sessionId: active.id,
          title: dramaName || episodeTitle || active.title,
          progress: progress || undefined,
          isPaused: packIsPaused,
          bufferedBefore: buffered,
        };
      }

      const nextTitle = dramaName || episodeTitle || active.title;
      // 切集/换剧触发独看收拢时，判断本次收割内容属于旧集残留还是新集已攒满的一批字幕：
      // - 未满阈值仅因切集触发的拉取，属于旧集尾段残留；
      // - 已满阈值且字幕时间戳明显对齐新集进度（远离旧集进度），先冲刷旧集再把本段归属新集。
      let belongsToPrev = flushPrev;
      if (flushPrev && buffered >= cfg.relayThreshold) {
        const prevSec = parseProgressToSec(
          typeof active.metadata.progress === "string" ? active.metadata.progress : undefined,
        );
        const nextSec = parseProgressToSec(progress);
        if (prevSec !== undefined && nextSec !== undefined) {
          const tsMatches = Array.from(text.matchAll(/\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g));
          const parsedTs = tsMatches
            .map((m) => parseSingleClockToSec(m[1]))
            .filter((v): v is number => v !== undefined);
          if (parsedTs.length > 0) {
            const sampleSec = parsedTs[parsedTs.length - 1]!;
            if (Math.abs(sampleSec - nextSec) <= 180 && Math.abs(sampleSec - prevSec) > 300) {
              belongsToPrev = false;
            }
          }
        }
      }
      if (flushPrev && !belongsToPrev) {
        emitSoloFlushForPrev();
      }
      const segDramaName = belongsToPrev ? (prevDramaName || undefined) : (dramaName || undefined);
      const segTitle =
        belongsToPrev ? (prevDramaName || String(active.metadata.dramaName ?? active.title)) : nextTitle;
      const segEpisodeTitle =
        belongsToPrev
          ? (typeof active.metadata.episodeTitle === "string" ? active.metadata.episodeTitle : undefined)
          : (episodeTitle && episodeTitle !== nextTitle ? episodeTitle : undefined);
      const segProgress =
        belongsToPrev
          ? (typeof active.metadata.progress === "string" ? active.metadata.progress : progress || undefined)
          : (progress || undefined);
      const verifiedCharacters = extractVerifiedCharacters(pack.characters);
      const relayGridPaths = Array.isArray(pack.grid_image_paths)
        ? pack.grid_image_paths
            .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
            .map((p) => p.trim())
            .slice(0, 2)
        : [];
      const primaryRelayGrid = (relayGridPaths[0] || pack.grid_image_path || "").trim();
      const effectiveRelayGridPaths =
        relayGridPaths.length > 0 ? relayGridPaths : primaryRelayGrid ? [primaryRelayGrid] : [];
      const inlineImages: Array<{ data: string; mimeType: string }> = [];
      if (this.host.deps.digestRelaySegment && effectiveRelayGridPaths.length > 0) {
        for (let gIdx = 0; gIdx < effectiveRelayGridPaths.length; gIdx++) {
          const gPath = effectiveRelayGridPaths[gIdx]!;
          const relGridUrl = gIdx === 0 ? "/api/grid.jpg" : `/api/grid.jpg?index=${gIdx}`;
          const fetched = await this.host.fetchBridgeImage(relGridUrl, gPath, signal).catch(() => null);
          if (!fetched) break;
          if (gIdx > 0 && inlineImages.some((im) => im.data === fetched.image.data)) continue;
          inlineImages.push({ data: fetched.image.data, mimeType: fetched.image.mimeType });
        }
      }
      const inlineImage = inlineImages[0];
      const relayPanelsCount = Array.isArray(pack.grid_panels) ? pack.grid_panels.length : undefined;

      let summarized = false;
      let persistedContent = "";
      let trimmed = false;
      if (this.host.deps.digestRelaySegment) {
        try {
          const digested = await this.host.deps.digestRelaySegment({
            activitySessionId: active.id,
            title: segTitle,
            ...(segEpisodeTitle && segEpisodeTitle !== segTitle ? { episodeTitle: segEpisodeTitle } : {}),
            ...(segProgress ? { progress: segProgress } : {}),
            timelineText: text,
            ...(verifiedCharacters.length > 0 ? { verifiedCharacters } : {}),
            ...(inlineImage ? { inlineImage } : {}),
            ...(inlineImages.length > 0 ? { inlineImages } : {}),
            signal,
          });
          if (digested && digested.trim()) {
            persistedContent = digested.trim();
            summarized = true;
          }
        } catch {
          // 摘要失败时安全退回确定性字符预算裁剪后的原文落库
        }
      }
      if (!summarized) {
        const fallback = trimRelayFallbackText(text, cfg.relayMaxChars);
        persistedContent = fallback.text;
        trimmed = fallback.trimmed;
      }

      const nowMs = this.host.deps.clock.now();
      this.lastRelayHarvestMs = nowMs;
      let relayEventId: string | undefined;
      let seq: number | undefined;
      if (isSolo) {
        // Spec 12 §4.1：独看记录模式绝不写 events，客观剧情段暂存在 activity_sessions.metadata.soloRelaySegments
        this.appendSoloRelaySegment(active.id, {
          ...(segDramaName ? { dramaName: segDramaName } : {}),
          title: segTitle,
          ...(segEpisodeTitle ? { episodeTitle: segEpisodeTitle } : {}),
          ...(segProgress ? { progress: segProgress } : {}),
          content: persistedContent,
          summarized,
          entryCount,
          capturedAt: nowMs,
        });
        if (summarized && this.host.deps.refreshRunningSynopsis) {
          this.host.deps.refreshRunningSynopsis({
            activitySessionId: active.id,
            title: segTitle,
            ...(segEpisodeTitle && segEpisodeTitle !== segTitle ? { episodeTitle: segEpisodeTitle } : {}),
            ...(verifiedCharacters.length > 0 ? { verifiedCharacters } : {}),
            signal,
          });
        }
      } else {
        const { event: relayEvent } = this.host.deps.events.append({
          sessionId: this.host.deps.getActiveSessionId(),
          role: "user",
          kind: "cinema_relay",
          activity: this.host.slug,
          content: persistedContent,
          metadata: {
            activitySessionId: active.id,
            title: nextTitle,
            ...(episodeTitle && episodeTitle !== nextTitle ? { episodeTitle } : {}),
            ...(progress ? { progress } : {}),
            summarized,
            entryCount,
            capturedAt: nowMs,
          },
        });
        relayEventId = relayEvent.id;
        if (summarized && this.host.deps.refreshRunningSynopsis) {
          this.host.deps.refreshRunningSynopsis({
            activitySessionId: active.id,
            title: nextTitle,
            ...(episodeTitle && episodeTitle !== nextTitle ? { episodeTitle } : {}),
            ...(verifiedCharacters.length > 0 ? { verifiedCharacters } : {}),
            signal,
          });
        }

        seq = ++this.relaySeq;
        this.pendingRelaySegments.push({
          seq,
          chars: persistedContent.length,
          ...(progress ? { progress } : {}),
          content: persistedContent,
        });
        this.prunePendingRelayContent();
      }
      // 必须在 syncRelayBridgeMetadata 改链 hub_activity_links 之前先触发旧剧/旧集冲刷，避免换剧后剧情串到新剧页
      if (flushPrev && belongsToPrev) {
        emitSoloFlushForPrev();
      }
      const stats = this.syncRelayBridgeMetadata(active, {
        dramaName,
        episodeTitle,
        progress,
        isPaused: packIsPaused,
        hasWindow: typeof pack.has_window === "boolean" ? pack.has_window : healthHasWindow,
        windowOwner: packWindowOwner,
        windowBundleId: packWindowBundleId,
        contentMode: healthMode,
        contentModeOverride: healthModeOverride,
        ...(relayPanelsCount !== undefined && relayPanelsCount > 0
          ? { panelsCount: relayPanelsCount }
          : {}),
        onlyUpdateIfChanged: false,
      });
      if (Array.isArray(pack.characters)) {
        this.host.syncCharactersIntoActiveSession(pack.characters, dramaName);
      }

      return {
        action: "harvested",
        ...(harvestTriggerReason ? { triggerReason: harvestTriggerReason } : {}),
        sessionId: active.id,
        title: nextTitle,
        progress: progress || undefined,
        isPaused: packIsPaused,
        bufferedBefore: buffered,
        unpulledKeyframesBefore: unpulledKeyframes,
        ...(seq !== undefined ? { watermarkSeq: seq } : {}),
        ...(relayEventId ? { eventId: relayEventId } : {}),
        segmentsCount: stats.segmentsCount,
        totalChars: stats.totalChars,
        summarized,
        compressed: summarized || trimmed,
      };
    });
  }

  /**
   * 第 2 层伴看主动搭话真正开口落盘后，按水位线确认未读计数；
   * 已落库的 `cinema_relay` 事件永久保留在 `events` 中（不删除、防 wake 轮次失忆）。
   */
  async acknowledgeRelayUpTo(watermarkSeq: number): Promise<void> {
    if (!Number.isFinite(watermarkSeq) || watermarkSeq <= 0) return;
    await this.relayMutex.runExclusive(async () => {
      this.pendingRelaySegments = this.pendingRelaySegments.filter((s) => s.seq > watermarkSeq);
      const active = this.host.getActiveSession();
      if (active && this.relaySessionId === active.id) {
        const stats = this.getRelayStats();
        this.host.updateSessionMetadata(active.id, {
          heartbeatAt: active.lastHeartbeatAt,
          metaPatch: {
            relaySegmentsCount: stats.segmentsCount,
            relayChars: stats.totalChars,
          },
          broadcast: stats.segmentsCount !== Number(active.metadata.relaySegmentsCount ?? 0),
        });
      }
    });
  }
}
