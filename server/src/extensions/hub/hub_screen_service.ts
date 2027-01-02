import {
  mergeHubConfig,
  saveConfig,
  type HubOpenListConfig,
  type OpenListAuthMode,
} from "../../core/config.ts";
import { loadCredentials, saveCredentials } from "../../core/credentials.ts";
import { redactSecrets } from "../../core/redact.ts";
import type { TelemetryStore } from "../../core/telemetry.ts";
import { ulid } from "../../core/ulid.ts";
import type { ActivitySessionView, CinemaEndedSummary } from "../cinema.ts";
import { cleanEpisodeTitle, extractTitleAndYearHint } from "../cinema/cowatch/text_utils.ts";
import { isNativeVideoApp } from "../cinema/cowatch/windows.ts";
import {
  computeSnippetsSig,
  mapItemRow,
  mapPlotRow,
  mergeSourceAliases,
  safeParseMeta,
  type HubItemRow,
  type HubParticipantRow,
  type HubPlotRow,
  type HubServiceHost,
} from "./hub_service_helpers.ts";
import {
  basenameOpenListPath,
  ensurePathWithinRoot,
  findMatchingSubtitle,
  isVideoFileName,
  joinOpenListPath,
  normalizeOpenListPath,
  OpenListClient,
  parseMediaFromFullPath,
  stripLeadingReleaseNoise,
  validateOpenListBaseUrl,
  type OpenListBrowseEntry,
  type OpenListResolvedPlayback,
} from "./openlist.ts";
import {
  buildEpisodePlotBody,
  collectCinemaSessionPlotGroups,
} from "./plot_synthesizer.ts";
import {
  downloadTmdbPoster,
  fetchTmdbDetails,
  isTmdbRateLimitError,
  pickBestTmdbCandidate,
  searchTmdbMulti,
  searchTmdbSmart,
} from "./tmdb.ts";
import {
  HubError,
  isPlaceholderCinemaTitle,
  isSpoilerLocked,
  isValidParticipantStatus,
  normalizeMatchKey,
  parseScreenProgress,
  type HubActor,
  type HubItemDetail,
  type HubItemMeta,
  type HubItemRecord,
  type HubItemSummary,
  type HubParticipantMode,
  type HubParticipantStatus,
  type HubPlotEntryView,
  type HubScreenMeta,
  type HubWatchSource,
  type TmdbSearchCandidate,
} from "./types.ts";

export class HubScreenService {
  private readonly pendingPlotTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; summary: CinemaEndedSummary }
  >();
  private readonly inFlightPlots = new Map<string, Promise<void>>();
  private readonly pendingSoloPlotReruns = new Map<
    string,
    { summary: CinemaEndedSummary; targetItemId?: string }
  >();
  private readonly lastSynthesizedPlotSig = new Map<string, string>();
  private readonly resynthControllers = new Map<string, AbortController>();
  private readonly openlistClient = new OpenListClient();
  private openlistConfigLock: Promise<void> = Promise.resolve();
  private readonly inFlightOpenListImports = new Map<
    string,
    Promise<
      | { outcome: "imported"; summary: HubItemSummary; rateLimitMessage?: string }
      | {
          outcome: "merged";
          summary: HubItemSummary;
          replacedWatchSource: boolean;
          rateLimitMessage?: string;
        }
      | {
          outcome: "skipped";
          summary: HubItemSummary;
          reason: "same_path" | "watch_source_conflict";
          existingWatchSource?: HubWatchSource | null;
          rateLimitMessage?: string;
        }
    >
  >();

  constructor(private readonly host: HubServiceHost) {}

  stop(): void {
    for (const entry of this.pendingPlotTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.pendingPlotTimers.clear();
    this.pendingSoloPlotReruns.clear();
    this.lastSynthesizedPlotSig.clear();
    for (const ac of this.resynthControllers.values()) {
      ac.abort(new Error("HUB_STOPPED"));
    }
    this.resynthControllers.clear();
  }

  abortItemPlots(itemId: string, reason: string): void {
    const plotRows = this.host.deps.db
      .query("SELECT id FROM hub_plot_entries WHERE item_id = ?")
      .all(itemId) as Array<{ id: string }>;
    for (const p of plotRows) {
      const ac = this.resynthControllers.get(p.id);
      if (ac) {
        ac.abort(new Error(reason));
        this.resynthControllers.delete(p.id);
      }
    }
  }

  hasPendingPlotTasks(): boolean {
    return (
      this.pendingPlotTimers.size > 0 ||
      this.inFlightPlots.size > 0 ||
      this.pendingSoloPlotReruns.size > 0
    );
  }

  async flushPendingPlotTimers(): Promise<void> {
    const timers = Array.from(this.pendingPlotTimers.entries());
    this.pendingPlotTimers.clear();
    for (const [, entry] of timers) {
      clearTimeout(entry.timer);
      const prevJob = this.inFlightPlots.get(entry.summary.sessionId);
      if (prevJob) {
        await prevJob.catch(() => undefined);
      }
      await this.synthesizeSessionPlots(entry.summary);
    }
  }

  getInFlightPlotValues(): Promise<void>[] {
    return Array.from(this.inFlightPlots.values());
  }

  // ── TMDB 凭证（强制 0600 存 credentials.json） ────────────────────────────

  async getTmdbKeyStatus(): Promise<{ configured: boolean }> {
    const creds = await loadCredentials(this.host.deps.dataDir);
    return { configured: Boolean(creds.tmdbApiKey?.trim()) };
  }

  async setTmdbApiKey(rawKey: string | null): Promise<{ configured: boolean }> {
    const creds = await loadCredentials(this.host.deps.dataDir);
    const trimmed = typeof rawKey === "string" ? rawKey.trim() : "";
    if (trimmed) {
      creds.tmdbApiKey = trimmed;
    } else {
      delete creds.tmdbApiKey;
    }
    await saveCredentials(this.host.deps.dataDir, creds);
    return { configured: Boolean(trimmed) };
  }

  private async readTmdbApiKey(): Promise<string | null> {
    const creds = await loadCredentials(this.host.deps.dataDir);
    return creds.tmdbApiKey?.trim() || null;
  }

  // ── OpenList 只读影视片库接入（Spec 12 §4.2） ────────────────────────────

  private async readOpenListCredentials(): Promise<{
    token: string | null;
    password: string | null;
  }> {
    const creds = await loadCredentials(this.host.deps.dataDir);
    return {
      token: creds.openlistToken?.trim() || null,
      password: creds.openlistPassword || null,
    };
  }

  async getOpenListConfigView(): Promise<
    HubOpenListConfig & { tokenConfigured: boolean; passwordConfigured: boolean }
  > {
    const cfg = this.host.getHubConfig().openlist;
    const creds = await this.readOpenListCredentials();
    return {
      ...cfg,
      tokenConfigured: Boolean(creds.token),
      passwordConfigured: Boolean(creds.password),
    };
  }

  private isSameOpenListCredentialScope(a: string, b: string): boolean {
    const scopeOf = (raw: string): string | null => {
      try {
        const u = new URL(validateOpenListBaseUrl(raw));
        const p = u.pathname.replace(/\/+$/, "");
        return `${u.origin}${p}`;
      } catch {
        return null;
      }
    };
    const sa = scopeOf(a);
    const sb = scopeOf(b);
    return sa !== null && sb !== null ? sa === sb : a.trim() === b.trim();
  }

  async updateOpenListConfig(patch: {
    enabled?: boolean;
    baseUrl?: string;
    rootPath?: string;
    authMode?: OpenListAuthMode;
    username?: string;
    timeoutMs?: number;
    token?: string | null;
    password?: string | null;
  }): Promise<HubOpenListConfig & { tokenConfigured: boolean; passwordConfigured: boolean }> {
    const run = async (): Promise<
      HubOpenListConfig & { tokenConfigured: boolean; passwordConfigured: boolean }
    > => {
      const prev = this.host.getHubConfig().openlist;
      const nextBaseUrl =
        patch.baseUrl !== undefined ? validateOpenListBaseUrl(patch.baseUrl) : prev.baseUrl;
      const nextRootPath =
        patch.rootPath !== undefined
          ? normalizeOpenListPath(patch.rootPath, "/")
          : prev.rootPath;
      const nextAuthMode: OpenListAuthMode =
        patch.authMode === "guest" || patch.authMode === "token" || patch.authMode === "password"
          ? patch.authMode
          : prev.authMode;
      const nextUsername =
        patch.username !== undefined ? patch.username.trim() : prev.username;
      const nextTimeoutMs =
        typeof patch.timeoutMs === "number" && Number.isFinite(patch.timeoutMs)
          ? Math.max(2000, Math.min(30_000, Math.floor(patch.timeoutMs)))
          : prev.timeoutMs;
      const nextEnabled = typeof patch.enabled === "boolean" ? patch.enabled : prev.enabled;

      const nextCfg: HubOpenListConfig = {
        enabled: nextEnabled,
        baseUrl: nextBaseUrl,
        rootPath: nextRootPath,
        authMode: nextAuthMode,
        username: nextUsername,
        timeoutMs: nextTimeoutMs,
      };

      const scopeChanged = !this.isSameOpenListCredentialScope(nextBaseUrl, prev.baseUrl);
      const usernameChanged = nextUsername !== prev.username;
      const shouldClearToken = scopeChanged && patch.token === undefined;
      const shouldClearPassword = (scopeChanged || usernameChanged) && patch.password === undefined;

      const persistCfg = async (targetCfg: HubOpenListConfig): Promise<void> => {
        if (this.host.deps.saveOpenListConfig) {
          await this.host.deps.saveOpenListConfig(targetCfg);
        } else {
          const currentFull = this.host.deps.getConfig();
          const nextHub = mergeHubConfig(currentFull.hub, { openlist: targetCfg });
          await saveConfig(this.host.deps.dataDir, { ...currentFull, hub: nextHub });
          currentFull.hub = nextHub;
        }
      };

      // 先落盘非敏感配置再写 0600 凭证；跨 origin/子路径或改用户名时自动清理旧凭证防外泄，写失败则回滚配置
      await persistCfg(nextCfg);
      if (
        patch.token !== undefined ||
        patch.password !== undefined ||
        shouldClearToken ||
        shouldClearPassword
      ) {
        try {
          const creds = await loadCredentials(this.host.deps.dataDir);
          let changed = false;
          if (patch.token !== undefined) {
            const trimmed = typeof patch.token === "string" ? patch.token.trim() : "";
            if (trimmed) creds.openlistToken = trimmed;
            else delete creds.openlistToken;
            changed = true;
          } else if (shouldClearToken && creds.openlistToken !== undefined) {
            delete creds.openlistToken;
            changed = true;
          }
          if (patch.password !== undefined) {
            if (typeof patch.password === "string" && patch.password.length > 0) {
              creds.openlistPassword = patch.password;
            } else {
              delete creds.openlistPassword;
            }
            changed = true;
          } else if (shouldClearPassword && creds.openlistPassword !== undefined) {
            delete creds.openlistPassword;
            changed = true;
          }
          if (changed) {
            await saveCredentials(this.host.deps.dataDir, creds);
          }
        } catch (err) {
          try {
            await persistCfg(prev);
          } catch {
            // best-effort rollback
          }
          throw err;
        }
      }

      this.openlistClient.clearCache();
      const creds = await this.readOpenListCredentials();
      return {
        ...nextCfg,
        tokenConfigured: Boolean(creds.token),
        passwordConfigured: Boolean(creds.password),
      };
    };

    const prevLock = this.openlistConfigLock;
    let releaseLock!: () => void;
    this.openlistConfigLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    await prevLock;
    try {
      return await run();
    } finally {
      releaseLock();
    }
  }

  async testOpenListConnection(
    draft?: {
      baseUrl?: string;
      rootPath?: string;
      authMode?: OpenListAuthMode;
      username?: string;
      timeoutMs?: number;
      token?: string | null;
      password?: string | null;
    },
    signal?: AbortSignal,
  ): Promise<{ ok: true; rootPath: string; userBasePath: string; itemCount: number }> {
    const saved = this.host.getHubConfig().openlist;
    const savedCreds = await this.readOpenListCredentials();
    const effectiveCfg: HubOpenListConfig = {
      enabled: true,
      baseUrl:
        draft?.baseUrl !== undefined ? validateOpenListBaseUrl(draft.baseUrl) : saved.baseUrl,
      rootPath:
        draft?.rootPath !== undefined
          ? normalizeOpenListPath(draft.rootPath, "/")
          : saved.rootPath,
      authMode:
        draft?.authMode === "guest" || draft?.authMode === "token" || draft?.authMode === "password"
          ? draft.authMode
          : saved.authMode,
      username: draft?.username !== undefined ? draft.username.trim() : saved.username,
      timeoutMs:
        typeof draft?.timeoutMs === "number" && Number.isFinite(draft.timeoutMs)
          ? Math.max(2000, Math.min(30_000, Math.floor(draft.timeoutMs)))
          : saved.timeoutMs,
    };
    const sameOrigin = this.isSameOpenListCredentialScope(effectiveCfg.baseUrl, saved.baseUrl);
    const sameUsername = effectiveCfg.username === saved.username;
    const effectiveCreds = {
      token:
        draft?.token !== undefined
          ? typeof draft.token === "string" && draft.token.trim()
            ? draft.token.trim()
            : null
          : sameOrigin
            ? savedCreds.token
            : null,
      password:
        draft?.password !== undefined
          ? typeof draft.password === "string" && draft.password.length > 0
            ? draft.password
            : null
          : sameOrigin && sameUsername
            ? savedCreds.password
            : null,
    };
    // 测试连接使用独立临时客户端，避免污染线上缓存
    const tester = new OpenListClient();
    return tester.testConnection({
      config: effectiveCfg,
      credentials: effectiveCreds,
      fetchImpl: this.host.deps.fetchImpl,
      signal,
      logger: this.host.deps.logger,
      telemetry: this.host.deps.telemetry,
    });
  }

  private buildOpenListLinkIndex(): Map<string, { id: string; title: string }> {
    const rows = this.host.deps.db
      .query("SELECT * FROM hub_items WHERE kind = 'screen'")
      .all() as HubItemRow[];
    const map = new Map<string, { id: string; title: string }>();
    for (const row of rows) {
      const item = mapItemRow(row);
      const ws = item.meta.watchSource;
      if (ws?.kind === "openlist" && ws.openlistPath) {
        try {
          map.set(normalizeOpenListPath(ws.openlistPath), { id: item.id, title: item.title });
        } catch {
          // ignore malformed historical path
        }
      }
    }
    return map;
  }

  private async requireEnabledOpenListContext(signal?: AbortSignal) {
    const cfg = this.host.getHubConfig().openlist;
    if (!cfg.enabled) {
      throw new HubError("OPENLIST_DISABLED", "尚未启用 OpenList 片库，请先在影院片库设置中开启并测试连接", 400);
    }
    const creds = await this.readOpenListCredentials();
    return {
      config: cfg,
      credentials: creds,
      fetchImpl: this.host.deps.fetchImpl,
      signal,
      logger: this.host.deps.logger,
      telemetry: this.host.deps.telemetry,
    };
  }

  async browseOpenList(
    rawPath?: string | null,
    opts?: { refresh?: boolean; signal?: AbortSignal },
  ): Promise<{
    path: string;
    rootPath: string;
    entries: OpenListBrowseEntry[];
  }> {
    const ctx = await this.requireEnabledOpenListContext(opts?.signal);
    const rootPath = normalizeOpenListPath(ctx.config.rootPath, "/");
    const targetPath = rawPath?.trim() ? ensurePathWithinRoot(rawPath, rootPath) : rootPath;
    const listed = await this.openlistClient.listDir(ctx, targetPath, {
      refresh: opts?.refresh === true,
    });
    const linkIndex = this.buildOpenListLinkIndex();

    const entries: OpenListBrowseEntry[] = [];
    for (const raw of listed.entries) {
      const isDir = raw.is_dir === true;
      const isVideo = !isDir && isVideoFileName(raw.name, raw.type);
      if (!isDir && !isVideo) continue;
      const fullPath = joinOpenListPath(listed.path, raw.name);
      const linked = linkIndex.get(fullPath);
      const parsed = parseMediaFromFullPath(fullPath, isDir, rootPath);
      entries.push({
        name: raw.name,
        path: fullPath,
        isDir,
        isVideo,
        size: typeof raw.size === "number" && Number.isFinite(raw.size) ? raw.size : 0,
        modified: typeof raw.modified === "string" && raw.modified.trim() ? raw.modified.trim() : null,
        hasSubtitle: isVideo ? findMatchingSubtitle(raw.name, listed.entries) !== null : false,
        parsed,
        linkedItemId: linked?.id ?? null,
        linkedItemTitle: linked?.title ?? null,
      });
    }

    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true, sensitivity: "base" });
    });

    return {
      path: listed.path,
      rootPath,
      entries,
    };
  }

  private findExistingScreenForOpenListImport(opts: {
    candidateTitles: string[];
    resolvedTmdb: { tmdbId: number; mediaType: "movie" | "tv"; year?: number | null } | null;
    yearHint?: number | null;
  }): HubItemRecord | null {
    // 1. 优先按 TMDB 唯一 external_ref 精确匹配（零误合并）
    if (opts.resolvedTmdb) {
      const ref = `tmdb:${opts.resolvedTmdb.mediaType}/${Math.floor(opts.resolvedTmdb.tmdbId)}`;
      const byRef = this.host.findItemByExternalRef("screen", ref);
      if (byRef) return byRef;
    }

    // 2. 兜底按标题/别名归一化匹配（仅在无 TMDB ID 冲突且年份不冲突时自动并入）
    const effectiveYear =
      typeof opts.yearHint === "number" && Number.isFinite(opts.yearHint)
        ? Math.floor(opts.yearHint)
        : typeof opts.resolvedTmdb?.year === "number" && Number.isFinite(opts.resolvedTmdb.year)
          ? Math.floor(opts.resolvedTmdb.year)
          : null;
    for (const rawTitle of opts.candidateTitles) {
      const clean = rawTitle.trim();
      if (!clean || isPlaceholderCinemaTitle(clean)) continue;
      const candidate = this.host.findItemByTitle("screen", clean);
      if (!candidate) continue;

      const extMatch =
        candidate.externalRef && /^tmdb:(movie|tv)\/(\d+)$/.exec(candidate.externalRef.trim());
      const boundTmdbId =
        typeof candidate.meta.tmdbId === "number" && Number.isFinite(candidate.meta.tmdbId)
          ? Math.floor(candidate.meta.tmdbId)
          : extMatch
            ? Number.parseInt(extMatch[2]!, 10)
            : null;
      const boundMediaType =
        candidate.meta.mediaType === "movie" || candidate.meta.mediaType === "tv"
          ? candidate.meta.mediaType
          : extMatch
            ? (extMatch[1] as "movie" | "tv")
            : null;
      if (opts.resolvedTmdb && boundTmdbId !== null) {
        if (
          boundTmdbId !== Math.floor(opts.resolvedTmdb.tmdbId) ||
          (boundMediaType !== null && boundMediaType !== opts.resolvedTmdb.mediaType)
        ) {
          continue;
        }
      }
      if (
        effectiveYear !== null &&
        typeof candidate.year === "number" &&
        Number.isFinite(candidate.year) &&
        Math.abs(candidate.year - effectiveYear) > 1
      ) {
        continue;
      }
      return candidate;
    }
    return null;
  }

  async importSingleOpenListEntry(
    opts: {
      path: string;
      isDir: boolean;
      status?: HubParticipantStatus;
      tmdbId?: number;
      mediaType?: "movie" | "tv";
      title?: string;
      year?: number;
      replaceWatchSource?: boolean;
      skipEnrich?: boolean;
      stopOnTmdbRateLimit?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<
    | { outcome: "imported"; summary: HubItemSummary; rateLimitMessage?: string }
    | {
        outcome: "merged";
        summary: HubItemSummary;
        replacedWatchSource: boolean;
        rateLimitMessage?: string;
      }
    | {
        outcome: "skipped";
        summary: HubItemSummary;
        reason: "same_path" | "watch_source_conflict";
        existingWatchSource?: HubWatchSource | null;
        rateLimitMessage?: string;
      }
  > {
    const cfg = this.host.getHubConfig().openlist;
    const safePath = ensurePathWithinRoot(opts.path, cfg.rootPath);
    while (true) {
      const inFlight = this.inFlightOpenListImports.get(safePath);
      if (!inFlight) break;
      const first = await inFlight;
      // 若后发请求明确要求覆盖片源而前一个任务因冲突跳过，放行继续执行覆盖逻辑
      if (
        opts.replaceWatchSource === true &&
        first.outcome === "skipped" &&
        first.reason === "watch_source_conflict"
      ) {
        continue;
      }
      return {
        outcome: "skipped",
        summary: first.summary,
        reason: first.outcome === "skipped" ? first.reason : "same_path",
        existingWatchSource:
          first.outcome === "skipped" && first.existingWatchSource !== undefined
            ? first.existingWatchSource
            : (first.summary.item.meta.watchSource ?? null),
        ...(first.rateLimitMessage ? { rateLimitMessage: first.rateLimitMessage } : {}),
      };
    }
    const job = this.runImportSingleOpenListEntry(safePath, opts, signal);
    this.inFlightOpenListImports.set(safePath, job);
    try {
      return await job;
    } finally {
      if (this.inFlightOpenListImports.get(safePath) === job) {
        this.inFlightOpenListImports.delete(safePath);
      }
    }
  }

  private async runImportSingleOpenListEntry(
    safePath: string,
    opts: {
      path: string;
      isDir: boolean;
      status?: HubParticipantStatus;
      tmdbId?: number;
      mediaType?: "movie" | "tv";
      title?: string;
      year?: number;
      replaceWatchSource?: boolean;
      skipEnrich?: boolean;
      stopOnTmdbRateLimit?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<
    | { outcome: "imported"; summary: HubItemSummary; rateLimitMessage?: string }
    | {
        outcome: "merged";
        summary: HubItemSummary;
        replacedWatchSource: boolean;
        rateLimitMessage?: string;
      }
    | {
        outcome: "skipped";
        summary: HubItemSummary;
        reason: "same_path" | "watch_source_conflict";
        existingWatchSource?: HubWatchSource | null;
        rateLimitMessage?: string;
      }
  > {
    const linkIndex = this.buildOpenListLinkIndex();
    const existingLink = linkIndex.get(safePath);
    if (existingLink) {
      const summary = this.host.getItemSummary(existingLink.id);
      if (summary) {
        return {
          outcome: "skipped",
          summary,
          reason: "same_path",
          existingWatchSource: summary.item.meta.watchSource ?? null,
        };
      }
    }

    const cfg = this.host.getHubConfig().openlist;
    const baseName = basenameOpenListPath(safePath);
    const parsed = parseMediaFromFullPath(safePath, opts.isDir, cfg.rootPath);
    const finalTitle = opts.title?.trim() || parsed.title || baseName;
    // 保留 openlist.ts 对蓝光原盘/剧场版等单部电影目录的推断，不再无脑用 isDir 强覆盖为 tv
    const explicitMediaType = opts.mediaType ?? parsed.mediaType;
    const directTmdbId = opts.tmdbId ?? parsed.tmdbId ?? undefined;
    const yearHint = typeof opts.year === "number" ? opts.year : parsed.year;
    const altTitles = [...(parsed.altTitle ? [parsed.altTitle] : [])];
    let rateLimitMessage: string | undefined;

    // 导入前先预解析 TMDB 候选，命中已有片单条目时直接挂片源，避免“先建卡再刮削”产生重复条目
    let resolvedTmdb: { tmdbId: number; mediaType: "movie" | "tv"; year?: number | null } | null =
      directTmdbId
        ? { tmdbId: Math.floor(directTmdbId), mediaType: explicitMediaType, year: yearHint ?? null }
        : null;
    if (!resolvedTmdb && !opts.skipEnrich) {
      try {
        const apiKey = await this.readTmdbApiKey();
        if (apiKey && !signal?.aborted) {
          const titleHint = extractTitleAndYearHint(finalTitle);
          const searchQuery = stripLeadingReleaseNoise(titleHint.title || finalTitle);
          const effectiveYear = titleHint.year ?? yearHint ?? null;
          const candidates = await searchTmdbSmart(
            searchQuery,
            {
              apiKey,
              config: this.host.getHubConfig().tmdb,
              fetchImpl: this.host.deps.fetchImpl,
              signal,
              logger: this.host.deps.logger,
              telemetry: this.host.deps.telemetry,
            },
            {
              mediaType: explicitMediaType,
              ...(effectiveYear !== null ? { year: effectiveYear } : {}),
              ...(altTitles.length > 0 ? { altTitles } : {}),
            },
          );
          const best = pickBestTmdbCandidate(searchQuery, candidates, effectiveYear, altTitles);
          if (best) {
            resolvedTmdb = {
              tmdbId: best.tmdbId,
              mediaType: best.mediaType,
              year: best.year,
            };
          }
        }
      } catch (err) {
        if (signal?.aborted && opts.stopOnTmdbRateLimit) throw err;
        if (isTmdbRateLimitError(err)) {
          // 批量导入遇 TMDB 限流直接抛出，避免继续建出一批未刮削空壳卡片
          if (opts.stopOnTmdbRateLimit) throw err;
          rateLimitMessage = err.message;
        }
        // TMDB 预检失败不阻断建档与片源挂载，仍继续走本地标题查重
      }
    }

    const rawStemAlias = opts.isDir ? baseName : baseName.replace(/\.[^.]+$/, "");
    const ws: HubWatchSource = {
      kind: "openlist",
      appName: "IINA",
      bundleId: "com.colliderli.iina",
      openlistPath: safePath,
      openlistIsDir: opts.isDir,
      updatedAt: this.host.deps.clock.now(),
      userEdited: true,
      appEdited: true,
    };

    const existingTarget = this.findExistingScreenForOpenListImport({
      candidateTitles: [finalTitle, parsed.title, ...(parsed.altTitle ? [parsed.altTitle] : [])],
      resolvedTmdb,
      yearHint,
    });
    if (existingTarget) {
      const existingWs = existingTarget.meta.watchSource;
      let isSameOpenListPath = false;
      if (existingWs?.kind === "openlist" && existingWs.openlistPath) {
        try {
          isSameOpenListPath = normalizeOpenListPath(existingWs.openlistPath) === safePath;
        } catch {
          isSameOpenListPath = false;
        }
      }
      // 仅当旧卡已有不同 openlistPath 或原生视频 App 锚点时视为片源冲突；仅手填网页兜底链接时无损挂上 OpenList
      const hasConflictWs =
        Boolean(existingWs) &&
        !isSameOpenListPath &&
        (existingWs!.kind === "openlist" ||
          existingWs!.kind === "app" ||
          Boolean(existingWs!.bundleId?.trim()) ||
          Boolean(existingWs!.appName?.trim()));
      if (hasConflictWs && opts.replaceWatchSource !== true) {
        const conflictSummary = this.host.getItemSummary(existingTarget.id);
        if (conflictSummary) {
          return {
            outcome: "skipped",
            summary: conflictSummary,
            reason: "watch_source_conflict",
            existingWatchSource: existingWs ?? null,
          };
        }
      }

      const mergedWs: HubWatchSource = {
        ...ws,
        ...(existingWs?.url ? { url: existingWs.url } : {}),
        ...(isSameOpenListPath && existingWs?.openlistLastFile
          ? { openlistLastFile: existingWs.openlistLastFile }
          : {}),
        urlEdited: existingWs?.urlEdited === true,
      };
      const mergedAliases = mergeSourceAliases(
        existingTarget.meta.sourceAliases,
        [rawStemAlias, parsed.title, ...(parsed.altTitle ? [parsed.altTitle] : [])],
        existingTarget.title,
      );
      const nextMeta: HubScreenMeta = {
        ...existingTarget.meta,
        ...(existingTarget.meta.mediaType ? {} : { mediaType: resolvedTmdb?.mediaType ?? explicitMediaType }),
        ...(mergedAliases.length > 0 ? { sourceAliases: mergedAliases } : {}),
        watchSource: mergedWs,
      };
      const nowMs = this.host.deps.clock.now();
      this.host.deps.db
        .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(nextMeta), nowMs, existingTarget.id);
      this.host.deps.onUpdated?.(existingTarget.id);

      // 旧卡尚未刮削完成时补拉 TMDB 详情（尊重用户手改 lockedFields，不覆盖双人状态）
      if (!opts.skipEnrich && !rateLimitMessage && existingTarget.enrichStatus !== "done" && resolvedTmdb) {
        try {
          await this.enrichItem(existingTarget.id, {
            tmdbId: resolvedTmdb.tmdbId,
            mediaType: resolvedTmdb.mediaType,
            signal,
            onError: (err) => {
              if (isTmdbRateLimitError(err)) {
                rateLimitMessage = err.message;
              }
            },
          });
        } catch {
          // 补全失败不影响已挂载的片源
        }
      }
      const refreshedExisting = this.host.getItemSummary(existingTarget.id);
      if (refreshedExisting) {
        return {
          outcome: "merged",
          summary: refreshedExisting,
          replacedWatchSource: hasConflictWs && opts.replaceWatchSource === true,
          ...(rateLimitMessage ? { rateLimitMessage } : {}),
        };
      }
    }

    // 不提前锁死自动推测的年份/标题，仅将解析年份与备选标题作为临时 hint 透传 TMDB 智能检索
    const created = this.host.createItem({
      kind: "screen",
      title: finalTitle,
      ...(typeof opts.year === "number" ? { year: opts.year } : {}),
      createdBy: "user",
      status: opts.status ?? "want",
      mediaType: resolvedTmdb?.mediaType ?? explicitMediaType,
      ...(directTmdbId ? { tmdbId: directTmdbId } : {}),
      autoEnrich: false,
    });

    const existingItem = this.host.getItemById(created.item.id)!;
    const mergedAliases = mergeSourceAliases(
      existingItem.meta.sourceAliases,
      [rawStemAlias, parsed.title, ...(parsed.altTitle ? [parsed.altTitle] : [])],
      finalTitle,
    );
    const nextMeta: HubScreenMeta = {
      ...existingItem.meta,
      mediaType: resolvedTmdb?.mediaType ?? explicitMediaType,
      ...(mergedAliases.length > 0 ? { sourceAliases: mergedAliases } : {}),
      watchSource: ws,
    };
    const nowMs = this.host.deps.clock.now();
    this.host.deps.db
      .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextMeta), nowMs, created.item.id);
    this.host.deps.onUpdated?.(created.item.id);

    if (!opts.skipEnrich && !rateLimitMessage) {
      try {
        await this.enrichItem(created.item.id, {
          ...(resolvedTmdb
            ? { tmdbId: resolvedTmdb.tmdbId, mediaType: resolvedTmdb.mediaType }
            : { searchMediaType: explicitMediaType, ...(yearHint ? { yearHint } : {}), ...(altTitles.length > 0 ? { altTitles } : {}) }),
          signal,
          onError: (err) => {
            if (isTmdbRateLimitError(err)) {
              rateLimitMessage = err.message;
            }
          },
        });
      } catch {
        // TMDB 刮削失败不阻断已建档的片单与 IINA 播放源
      }
    } else if (!opts.skipEnrich && rateLimitMessage) {
      // 预检阶段即因 TMDB 429 跳过补全时，显式标为 failed 以便详情页展示准确状态与提示
      this.host.setEnrichStatus(created.item.id, "failed");
    }

    const refreshed = this.host.getItemSummary(created.item.id) ?? created;
    return {
      outcome: "imported",
      summary: refreshed,
      ...(rateLimitMessage ? { rateLimitMessage } : {}),
    };
  }

  async importFromOpenList(
    input:
      | {
          mode?: "single";
          path: string;
          isDir?: boolean;
          status?: HubParticipantStatus;
          tmdbId?: number;
          mediaType?: "movie" | "tv";
          title?: string;
          year?: number;
          replaceWatchSource?: boolean;
        }
      | {
          mode: "directory";
          dirPath: string;
          status?: HubParticipantStatus;
          throttleMs?: number;
          maxItems?: number;
          skipPaths?: string[];
        },
    signal?: AbortSignal,
  ): Promise<{
    imported: HubItemSummary[];
    merged: Array<{ path: string; item: HubItemSummary; replacedWatchSource: boolean }>;
    skipped: Array<{
      path: string;
      itemId: string;
      title: string;
      reason: "same_path" | "watch_source_conflict";
      existingWatchSource?: HubWatchSource | null;
    }>;
    errors: Array<{ path: string; error: string }>;
    totalCandidates?: number;
    alreadyImportedCount?: number;
    remainingCount?: number;
    stoppedReason?: "max_items" | "rate_limited" | "aborted" | null;
    rateLimited?: boolean;
    rateLimitMessage?: string | null;
  }> {
    const ctx = await this.requireEnabledOpenListContext(signal);

    if (input.mode === "directory") {
      const safeDir = ensurePathWithinRoot(input.dirPath, ctx.config.rootPath);
      const listed = await this.openlistClient.listDir(ctx, safeDir, { refresh: false });
      const candidates = listed.entries
        .filter((e) => e.is_dir === true || isVideoFileName(e.name, e.type))
        .sort((a, b) => {
          const aDir = a.is_dir === true;
          const bDir = b.is_dir === true;
          if (aDir !== bDir) return aDir ? -1 : 1;
          return a.name.localeCompare(b.name, "zh-Hans-CN", {
            numeric: true,
            sensitivity: "base",
          });
        });

      // 在切片前先过滤已绑定 openlistPath 的条目与本轮续导跳过路径（如已报片源冲突的条目），确保连续点击「导入本目录」不会卡死
      const linkIndex = this.buildOpenListLinkIndex();
      const skipPathSet = new Set<string>();
      for (const rawSkip of (input.skipPaths ?? []).slice(0, 500)) {
        if (typeof rawSkip !== "string" || !rawSkip.trim()) continue;
        try {
          skipPathSet.add(ensurePathWithinRoot(rawSkip, ctx.config.rootPath));
        } catch {
          // 忽略越界或畸形的跳过路径
        }
      }
      const pendingCandidates: typeof candidates = [];
      let alreadyImportedCount = 0;
      for (const entry of candidates) {
        const fullPath = joinOpenListPath(listed.path, entry.name);
        if (linkIndex.has(fullPath)) {
          alreadyImportedCount += 1;
          continue;
        }
        if (skipPathSet.has(fullPath)) {
          continue;
        }
        pendingCandidates.push(entry);
      }

      const maxItems = Math.max(1, Math.min(50, Math.floor(input.maxItems ?? 30)));
      const throttleMs = Math.max(0, Math.min(2000, Math.floor(input.throttleMs ?? 350)));
      const batch = pendingCandidates.slice(0, maxItems);
      const imported: HubItemSummary[] = [];
      const merged: Array<{ path: string; item: HubItemSummary; replacedWatchSource: boolean }> = [];
      const skipped: Array<{
        path: string;
        itemId: string;
        title: string;
        reason: "same_path" | "watch_source_conflict";
        existingWatchSource?: HubWatchSource | null;
      }> = [];
      const errors: Array<{ path: string; error: string }> = [];
      let processedCount = 0;
      let stoppedReason: "max_items" | "rate_limited" | "aborted" | null = null;
      let rateLimited = false;
      let rateLimitMessage: string | null = null;

      for (const [idx, entry] of batch.entries()) {
        if (signal?.aborted) {
          stoppedReason = "aborted";
          break;
        }
        const fullPath = joinOpenListPath(listed.path, entry.name);
        try {
          const res = await this.importSingleOpenListEntry(
            {
              path: fullPath,
              isDir: entry.is_dir === true,
              status: input.status,
              stopOnTmdbRateLimit: true,
            },
            signal,
          );
          processedCount += 1;
          if (res.outcome === "skipped") {
            skipped.push({
              path: fullPath,
              itemId: res.summary.item.id,
              title: res.summary.item.title,
              reason: res.reason,
              ...(res.existingWatchSource ? { existingWatchSource: res.existingWatchSource } : {}),
            });
          } else if (res.outcome === "merged") {
            merged.push({
              path: fullPath,
              item: res.summary,
              replacedWatchSource: res.replacedWatchSource,
            });
            if (res.rateLimitMessage) {
              rateLimited = true;
              stoppedReason = "rate_limited";
              rateLimitMessage = `${res.rateLimitMessage}；已提前暂停本批导入（已挂载片源但刮削失败的条目可在详情页重试补全）`;
              break;
            }
          } else {
            imported.push(res.summary);
            if (res.rateLimitMessage) {
              rateLimited = true;
              stoppedReason = "rate_limited";
              rateLimitMessage = `${res.rateLimitMessage}；已提前暂停本批导入（已入库但刮削失败的条目可在详情页重试补全）`;
              break;
            }
          }
        } catch (err) {
          if (signal?.aborted) {
            stoppedReason = "aborted";
            break;
          }
          const msg = err instanceof Error ? err.message : String(err);
          errors.push({ path: fullPath, error: msg });
          if (
            (err instanceof HubError && err.code === "OPENLIST_RATE_LIMITED") ||
            isTmdbRateLimitError(err)
          ) {
            rateLimited = true;
            stoppedReason = "rate_limited";
            rateLimitMessage = msg;
            break;
          }
          processedCount += 1;
        }
        // 温和节流，避免短时间密集访问触发 TMDB / 网盘风控
        if (throttleMs > 0 && idx + 1 < batch.length && !signal?.aborted) {
          await new Promise<void>((resolve) => {
            const onAbort = () => {
              clearTimeout(t);
              resolve();
            };
            const t = setTimeout(() => {
              signal?.removeEventListener("abort", onAbort);
              resolve();
            }, throttleMs);
            signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
      }
      const remainingCount = Math.max(0, pendingCandidates.length - processedCount);
      if (!stoppedReason && remainingCount > 0) {
        stoppedReason = "max_items";
      }
      return {
        imported,
        merged,
        skipped,
        errors,
        totalCandidates: candidates.length,
        alreadyImportedCount,
        remainingCount,
        stoppedReason,
        rateLimited,
        rateLimitMessage,
      };
    }

    const safePath = ensurePathWithinRoot(input.path, ctx.config.rootPath);
    let isDir = input.isDir;
    if (isDir === undefined) {
      const info = await this.openlistClient.getFile(ctx, safePath);
      isDir = info.is_dir === true;
    }
    const res = await this.importSingleOpenListEntry(
      {
        path: safePath,
        isDir,
        status: input.status,
        tmdbId: input.tmdbId,
        mediaType: input.mediaType,
        title: input.title,
        year: input.year,
        replaceWatchSource: input.replaceWatchSource,
      },
      signal,
    );
    if (res.outcome === "skipped") {
      return {
        imported: [],
        merged: [],
        skipped: [
          {
            path: safePath,
            itemId: res.summary.item.id,
            title: res.summary.item.title,
            reason: res.reason,
            ...(res.existingWatchSource ? { existingWatchSource: res.existingWatchSource } : {}),
          },
        ],
        errors: [],
        ...(res.rateLimitMessage
          ? { rateLimited: true, rateLimitMessage: res.rateLimitMessage }
          : {}),
      };
    }
    if (res.outcome === "merged") {
      return {
        imported: [],
        merged: [
          {
            path: safePath,
            item: res.summary,
            replacedWatchSource: res.replacedWatchSource,
          },
        ],
        skipped: [],
        errors: [],
        ...(res.rateLimitMessage
          ? { rateLimited: true, rateLimitMessage: res.rateLimitMessage }
          : {}),
      };
    }
    return {
      imported: [res.summary],
      merged: [],
      skipped: [],
      errors: [],
      ...(res.rateLimitMessage
        ? { rateLimited: true, rateLimitMessage: res.rateLimitMessage }
        : {}),
    };
  }

  async resolveOpenListPlayback(
    input: {
      itemId?: string;
      path?: string;
      isDir?: boolean;
      episodePath?: string;
      season?: number;
      episode?: number;
      recordLastFile?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<OpenListResolvedPlayback & { itemId?: string; title?: string }> {
    const ctx = await this.requireEnabledOpenListContext(signal);
    let sourcePath = input.path?.trim() || "";
    let isDir = input.isDir;
    const explicitEpisode = input.episode !== undefined;
    let preferredSeason = input.season ?? null;
    let preferredEpisode = input.episode ?? null;
    let lastPlayedFile: string | null = null;
    let boundItem: HubItemRecord | null = null;

    if (input.itemId?.trim()) {
      boundItem = this.host.getItemById(input.itemId.trim());
      if (!boundItem) {
        throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
      }
      const ws = boundItem.meta.watchSource;
      if (!ws || ws.kind !== "openlist" || !ws.openlistPath) {
        throw new HubError("OPENLIST_NOT_BOUND", "该作品尚未绑定 OpenList 片源", 400);
      }
      sourcePath = ws.openlistPath;
      isDir = ws.openlistIsDir === true;
      lastPlayedFile = ws.openlistLastFile ?? null;
      if (!input.episodePath && preferredEpisode === null) {
        const userPart = this.host.getParticipant(boundItem.id, "user");
        if (userPart && userPart.progressValue > 0) {
          const decodedSeason = Math.floor(userPart.progressValue / 1_000_000);
          const decodedEp = Math.floor((userPart.progressValue % 1_000_000) / 10_000);
          if (decodedEp > 0) {
            preferredSeason = decodedSeason > 0 ? decodedSeason : null;
            preferredEpisode = decodedEp;
          }
        }
      }
    }

    if (!sourcePath) {
      throw new HubError("OPENLIST_PATH_REQUIRED", "请提供 itemId 或 OpenList 文件路径", 400);
    }

    const resolved = await this.openlistClient.resolvePlayback(ctx, {
      sourcePath,
      isDir,
      episodePath: input.episodePath,
      preferredSeason,
      preferredEpisode,
      lastPlayedFile,
      // 未显式指定集数时优先续播用户上次用 IINA 实际打开的集，避免「仅播放第 5 集」下次又退回第 2 集
      preferLastPlayed: !explicitEpisode,
    });

    const shouldRecord = input.recordLastFile !== false;
    if (shouldRecord && boundItem && resolved.isDirSource) {
      // 重读最新行并局部更新 watchSource.openlistLastFile，避免并发覆盖且不打乱架子 updated_at 排序
      const latest = this.host.getItemById(boundItem.id);
      const latestWs = latest?.meta.watchSource;
      if (
        latest &&
        latestWs?.kind === "openlist" &&
        latestWs.openlistPath === sourcePath &&
        latestWs.openlistLastFile !== resolved.filePath
      ) {
        const nowMs = this.host.deps.clock.now();
        const nextMeta: HubScreenMeta = {
          ...latest.meta,
          watchSource: {
            ...latestWs,
            openlistLastFile: resolved.filePath,
            updatedAt: nowMs,
          },
        };
        this.host.deps.db
          .query("UPDATE hub_items SET meta_json = ? WHERE id = ?")
          .run(JSON.stringify(nextMeta), latest.id);
      }
    }

    return {
      ...resolved,
      ...(boundItem ? { itemId: boundItem.id, title: boundItem.title } : {}),
    };
  }

  async searchTmdb(query: string, signal?: AbortSignal): Promise<TmdbSearchCandidate[]> {
    const apiKey = await this.readTmdbApiKey();
    if (!apiKey) {
      throw new HubError("TMDB_KEY_NOT_CONFIGURED", "尚未配置 TMDB API Key", 400);
    }
    const q = query.trim();
    if (!q) return [];
    try {
      return await searchTmdbMulti(q, {
        apiKey,
        config: this.host.getHubConfig().tmdb,
        fetchImpl: this.host.deps.fetchImpl,
        signal,
        logger: this.host.deps.logger,
        telemetry: this.host.deps.telemetry,
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = redactSecrets(
        rawMsg.replace(/([?&]api_key=)[^&\s]+/gi, "$1[REDACTED]"),
      ).text;
      throw new HubError("TMDB_SEARCH_FAILED", `TMDB 搜索失败：${safeMsg}`, 502);
    }
  }

  /**
   * 将重复条目（sourceItemId）合并进主条目（targetItemId）：
   * - 仅支持同品类 `screen` 或 `music`（电子书涉及磁盘目录搬迁暂不开放）；
   * - 全流程在单 SQLite 事务中完成：保留主卡 `id` 与非空字段，状态不倒退、进度取更靠后者、
   *   迁移 `hub_notes`、`hub_plot_entries`、`hub_activity_links` 与私藏匣引用，合并别名与缺失片源后删除副卡。
   */
  mergeItems(
    targetItemId: string,
    opts: {
      sourceItemId: string;
      preferSourceWatchSource?: boolean;
    },
  ): {
    detail: HubItemDetail;
    mergedFromId: string;
    moved: {
      participants: number;
      notes: number;
      plots: number;
      activityLinks: number;
    };
  } {
    const sourceItemId = opts.sourceItemId.trim();
    if (!sourceItemId) {
      throw new HubError("MISSING_SOURCE_ITEM_ID", "请选择要合并的重复条目", 400);
    }
    if (targetItemId === sourceItemId) {
      throw new HubError("SAME_ITEM_MERGE", "不能将作品合并到它自己", 400);
    }

    const target = this.host.getItemById(targetItemId);
    if (!target) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到主条目", 404);
    }
    const source = this.host.getItemById(sourceItemId);
    if (!source) {
      throw new HubError("SOURCE_ITEM_NOT_FOUND", "架子上找不到待合并的副条目", 404);
    }
    if (target.kind !== source.kind) {
      throw new HubError("KIND_MISMATCH", "只能合并相同品类的条目", 400);
    }
    if (target.kind !== "screen" && target.kind !== "music") {
      throw new HubError("MERGE_UNSUPPORTED_KIND", "当前仅支持合并影视或音乐条目", 400);
    }

    this.host.cancelInFlightEnrich(sourceItemId, "ITEM_MERGED");
    const sourcePlotRows = this.host.deps.db
      .query("SELECT id FROM hub_plot_entries WHERE item_id = ?")
      .all(sourceItemId) as Array<{ id: string }>;
    for (const p of sourcePlotRows) {
      const ac = this.resynthControllers.get(p.id);
      if (ac) {
        ac.abort(new Error("ITEM_MERGED"));
        this.resynthControllers.delete(p.id);
      }
    }

    const statusRank: Record<HubParticipantStatus, number> = {
      want: 0,
      paused: 1,
      dropped: 2,
      doing: 3,
      done: 4,
    };
    const nowMs = this.host.deps.clock.now();
    const targetLocked = new Set(target.lockedFields);
    const sourceLocked = new Set(source.lockedFields);

    const adoptField = <T>(
      fieldName: string,
      tVal: T | null,
      sVal: T | null,
      isEmpty: (v: T | null) => boolean,
    ): T | null => {
      if (!isEmpty(tVal)) return tVal;
      if (!isEmpty(sVal)) {
        if (sourceLocked.has(fieldName)) targetLocked.add(fieldName);
        return sVal;
      }
      return tVal;
    };
    const isBlankStr = (v: string | null) => !v || !v.trim();
    const nextSubtitle = adoptField("subtitle", target.subtitle, source.subtitle, isBlankStr);
    const nextCreator = adoptField("creator", target.creator, source.creator, isBlankStr);
    const nextYear = adoptField("year", target.year, source.year, (v) => v === null);
    const nextOverview = adoptField("overview", target.overview, source.overview, isBlankStr);
    const nextCover = adoptField(
      "cover_media_hash",
      target.coverMediaHash,
      source.coverMediaHash,
      isBlankStr,
    );
    const extractTmdbIdFromRef = (ref: string | null | undefined): number | null => {
      if (!ref) return null;
      const m = /^tmdb:(?:movie|tv)\/(\d+)$/.exec(ref.trim());
      return m?.[1] ? Number.parseInt(m[1], 10) : null;
    };
    const targetBoundTmdbId =
      target.kind === "screen" &&
      typeof (target.meta as HubScreenMeta).tmdbId === "number" &&
      Number.isFinite((target.meta as HubScreenMeta).tmdbId)
        ? Math.floor((target.meta as HubScreenMeta).tmdbId!)
        : extractTmdbIdFromRef(target.externalRef);
    const sourceRefTmdbId = extractTmdbIdFromRef(source.externalRef);
    const canAdoptExternalRef =
      target.kind !== "screen" ||
      targetBoundTmdbId === null ||
      sourceRefTmdbId === null ||
      targetBoundTmdbId === sourceRefTmdbId;
    const nextExternalRef = canAdoptExternalRef
      ? adoptField("external_ref", target.externalRef, source.externalRef, isBlankStr)
      : target.externalRef;
    const nextThreadPath = target.memoryThreadPath || source.memoryThreadPath || null;

    const mergedTags: string[] = [];
    const tagSeen = new Set<string>();
    for (const tag of [...target.tags, ...source.tags]) {
      const t = tag.trim();
      if (t && !tagSeen.has(t.toLowerCase())) {
        tagSeen.add(t.toLowerCase());
        mergedTags.push(t);
      }
    }

    const nextMeta: HubItemMeta = { ...target.meta };
    if (target.kind === "screen") {
      const tMeta = target.meta as HubScreenMeta;
      const sMeta = source.meta as HubScreenMeta;
      const mergedAliases = mergeSourceAliases(
        tMeta.sourceAliases,
        [...(sMeta.sourceAliases ?? []), source.title],
        target.title,
      );
      if (mergedAliases.length > 0) nextMeta.sourceAliases = mergedAliases;

      if (tMeta.tmdbId === undefined && sMeta.tmdbId !== undefined) {
        nextMeta.tmdbId = sMeta.tmdbId;
        if (sMeta.mediaType) nextMeta.mediaType = sMeta.mediaType;
        if (sMeta.cast && sMeta.cast.length > 0) nextMeta.cast = sMeta.cast;
        if (sMeta.seasons !== undefined) nextMeta.seasons = sMeta.seasons;
        if (sMeta.episodes !== undefined) nextMeta.episodes = sMeta.episodes;
        if (sMeta.runtimeMin !== undefined) nextMeta.runtimeMin = sMeta.runtimeMin;
      } else if (!tMeta.mediaType && sMeta.mediaType) {
        nextMeta.mediaType = sMeta.mediaType;
      }

      const charSeen = new Set<string>();
      const mergedChars: string[] = [];
      for (const ch of [...(tMeta.verifiedCharacters ?? []), ...(sMeta.verifiedCharacters ?? [])]) {
        const key = normalizeMatchKey(ch);
        if (key && !charSeen.has(key)) {
          charSeen.add(key);
          mergedChars.push(ch);
        }
      }
      if (mergedChars.length > 0) nextMeta.verifiedCharacters = mergedChars;

      if (sMeta.watchSource && (!tMeta.watchSource || opts.preferSourceWatchSource === true)) {
        nextMeta.watchSource = sMeta.watchSource;
      }
    } else if (target.kind === "music") {
      const tTracks = Array.isArray((target.meta as { tracks?: unknown[] }).tracks)
        ? (target.meta as { tracks: unknown[] }).tracks
        : [];
      const sTracks = Array.isArray((source.meta as { tracks?: unknown[] }).tracks)
        ? (source.meta as { tracks: unknown[] }).tracks
        : [];
      if (tTracks.length === 0 && sTracks.length > 0) {
        (nextMeta as { tracks?: unknown[] }).tracks = sTracks;
      }
    }

    const adoptedDoneEnrich =
      target.enrichStatus !== "done" &&
      source.enrichStatus === "done" &&
      Boolean(source.externalRef?.trim()) &&
      nextExternalRef === source.externalRef;
    const nextEnrichStatus = adoptedDoneEnrich ? "done" : target.enrichStatus;
    const nextEnrichedAt = adoptedDoneEnrich ? (source.enrichedAt ?? nowMs) : target.enrichedAt;

    const moved = { participants: 0, notes: 0, plots: 0, activityLinks: 0 };

    const tx = this.host.deps.db.transaction(() => {
      this.host.deps.db
        .query(
          `UPDATE hub_items
           SET subtitle = ?, creator = ?, year = ?, overview = ?, cover_media_hash = ?,
               tags_json = ?, external_ref = ?, memory_thread_path = ?, meta_json = ?,
               locked_fields_json = ?, enrich_status = ?, enriched_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextSubtitle,
          nextCreator,
          nextYear,
          nextOverview,
          nextCover,
          JSON.stringify(mergedTags),
          nextExternalRef,
          nextThreadPath,
          JSON.stringify(nextMeta),
          JSON.stringify(Array.from(targetLocked)),
          nextEnrichStatus,
          nextEnrichedAt,
          nowMs,
          targetItemId,
        );

      const sourceParticipants = this.host.deps.db
        .query("SELECT * FROM hub_participants WHERE item_id = ?")
        .all(sourceItemId) as HubParticipantRow[];
      for (const sp of sourceParticipants) {
        const tp = this.host.deps.db
          .query("SELECT * FROM hub_participants WHERE item_id = ? AND actor = ?")
          .get(targetItemId, sp.actor) as HubParticipantRow | null;
        if (!tp) {
          this.host.deps.db
            .query("UPDATE hub_participants SET item_id = ? WHERE item_id = ? AND actor = ?")
            .run(targetItemId, sourceItemId, sp.actor);
          moved.participants += 1;
        } else {
          const tRank = isValidParticipantStatus(tp.status) ? statusRank[tp.status] : 0;
          const sRank = isValidParticipantStatus(sp.status) ? statusRank[sp.status] : 0;
          const nextStatus =
            sRank > tRank
              ? sp.status
              : sRank < tRank
                ? tp.status
                : sp.updated_at > tp.updated_at
                  ? sp.status
                  : tp.status;
          const sameUnit = (tp.progress_unit ?? "") === (sp.progress_unit ?? "");
          let useSourceProgress = false;
          if (sameUnit) {
            if (sRank > tRank && sp.progress_value > 0) {
              useSourceProgress = true;
            } else if (tRank > sRank && tp.status === "done") {
              useSourceProgress = false;
            } else if (
              sRank === tRank &&
              tp.status === "done" &&
              tp.progress_value === 0 &&
              sp.progress_value > 0
            ) {
              useSourceProgress = true;
            } else {
              useSourceProgress = sp.progress_value > tp.progress_value;
            }
          } else if (tp.progress_value === 0 && sp.progress_value > 0) {
            useSourceProgress = sRank >= tRank || tp.status !== "done";
          }
          const nextMode = tp.mode === "together" || sp.mode === "together" ? "together" : tp.mode;
          const nextStarted =
            tp.started_at !== null && sp.started_at !== null
              ? Math.min(tp.started_at, sp.started_at)
              : (tp.started_at ?? sp.started_at);
          const nextFinished =
            tp.finished_at !== null && sp.finished_at !== null
              ? Math.max(tp.finished_at, sp.finished_at)
              : (tp.finished_at ?? sp.finished_at);
          const nextProgressValue = useSourceProgress ? sp.progress_value : tp.progress_value;
          const nextFurthestProgressValue = sameUnit
            ? Math.max(
                tp.furthest_progress_value ?? 0,
                sp.furthest_progress_value ?? 0,
                tp.progress_value,
                sp.progress_value,
                nextProgressValue,
              )
            : Math.max(
                useSourceProgress
                  ? (sp.furthest_progress_value ?? 0)
                  : (tp.furthest_progress_value ?? 0),
                nextProgressValue,
              );
          this.host.deps.db
            .query(
              `UPDATE hub_participants
               SET status = ?, mode = ?, progress_unit = ?, progress_value = ?,
                   furthest_progress_value = ?,
                   progress_max = ?, progress_label = ?, stance = ?, impression = ?,
                   recommended_by = ?, recommendation_note = ?,
                   started_at = ?, finished_at = ?, updated_at = ?
               WHERE item_id = ? AND actor = ?`,
            )
            .run(
              nextStatus,
              nextMode,
              useSourceProgress ? sp.progress_unit : tp.progress_unit,
              nextProgressValue,
              nextFurthestProgressValue,
              useSourceProgress ? sp.progress_max : tp.progress_max,
              useSourceProgress ? sp.progress_label : tp.progress_label,
              tp.stance?.trim() ? tp.stance : sp.stance,
              tp.impression?.trim() ? tp.impression : sp.impression,
              tp.recommended_by?.trim() ? tp.recommended_by : sp.recommended_by,
              tp.recommendation_note?.trim() ? tp.recommendation_note : sp.recommendation_note,
              nextStarted,
              nextFinished,
              Math.max(tp.updated_at, sp.updated_at),
              targetItemId,
              sp.actor,
            );
          this.host.deps.db
            .query("DELETE FROM hub_participants WHERE item_id = ? AND actor = ?")
            .run(sourceItemId, sp.actor);
          moved.participants += 1;
        }
      }

      moved.notes = this.host.deps.db
        .query("UPDATE hub_notes SET item_id = ? WHERE item_id = ?")
        .run(targetItemId, sourceItemId).changes;
      moved.plots = this.host.deps.db
        .query("UPDATE hub_plot_entries SET item_id = ? WHERE item_id = ?")
        .run(targetItemId, sourceItemId).changes;
      moved.activityLinks = this.host.deps.db
        .query("UPDATE hub_activity_links SET item_id = ? WHERE item_id = ?")
        .run(targetItemId, sourceItemId).changes;

      const hasCollections = this.host.deps.db
        .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_collections'")
        .get();
      if (hasCollections) {
        this.host.deps.db
          .query("UPDATE user_collections SET source_hub_item_id = ? WHERE source_hub_item_id = ?")
          .run(targetItemId, sourceItemId);
      }

      this.host.deps.db.query("DELETE FROM hub_items WHERE id = ?").run(sourceItemId);
    });
    tx();

    // 静默清理已删除副条目的未看标记，避免触发针对已删除 ID 的 onUpdated SSE
    const unseenMap = this.host.readUnseenMap();
    if (sourceItemId in unseenMap) {
      delete unseenMap[sourceItemId];
      this.host.writeUnseenMap(unseenMap);
    }

    this.host.deps.onDeleted?.(sourceItemId);
    this.host.deps.onUpdated?.(targetItemId);
    return {
      detail: this.host.getItemDetail(targetItemId, "user"),
      mergedFromId: sourceItemId,
      moved,
    };
  }

  async enrichItem(
    itemId: string,
    opts: {
      tmdbId?: number;
      mediaType?: "tv" | "movie";
      searchMediaType?: "tv" | "movie";
      yearHint?: number | null;
      altTitles?: string[];
      /** 仅伴看自动建档后的自动刮削启用：命中同一 TMDB external_ref 且未手改锁字段时自动合并回旧卡 */
      mergeDuplicateByExternalRef?: boolean;
      signal?: AbortSignal;
      onError?: (err: unknown) => void;
    } = {},
  ): Promise<HubItemRecord | null> {
    if (
      opts.tmdbId !== undefined &&
      (!Number.isInteger(opts.tmdbId) || opts.tmdbId <= 0)
    ) {
      throw new HubError("INVALID_TMDB_ID", "tmdbId 须为正整数", 400);
    }
    const existing = this.host.getItemById(itemId);
    if (!existing) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }
    if (existing.kind === "music") {
      return this.host.enrichMusicItem(itemId, { signal: opts.signal });
    }
    if (existing.kind !== "screen") {
      return existing;
    }

    // 中止同一作品更早的在途补全，用单调序号彻底防止先发后至覆盖手动匹配或留下孤儿海报
    const mySeq = this.host.cancelInFlightEnrich(itemId, "ENRICH_SUPERSEDED");
    const localAc = new AbortController();
    this.host.enrichControllers.set(itemId, localAc);
    const onParentAbort = () => localAc.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) localAc.abort(opts.signal.reason);
      else opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }

    const isStillCurrent = () =>
      !this.host.isStopped() &&
      !localAc.signal.aborted &&
      this.host.enrichSeq.get(itemId) === mySeq;

    try {
      const apiKey = await this.readTmdbApiKey();
      if (!isStillCurrent()) return this.host.getItemById(itemId);
      if (!apiKey) {
        if (this.host.getItemById(itemId)) this.host.setEnrichStatus(itemId, "no_key");
        return this.host.getItemById(itemId);
      }

      this.host.setEnrichStatus(itemId, "pending");
      const reqCtx = {
        apiKey,
        config: this.host.getHubConfig().tmdb,
        fetchImpl: this.host.deps.fetchImpl,
        signal: localAc.signal,
        logger: this.host.deps.logger,
        telemetry: this.host.deps.telemetry,
      };

      let mediaType = opts.mediaType;
      let tmdbId = opts.tmdbId;
      if (!mediaType || !tmdbId) {
        const titleHint = extractTitleAndYearHint(existing.title);
        const searchQuery = stripLeadingReleaseNoise(titleHint.title || existing.title);
        const effectiveYear = titleHint.year ?? opts.yearHint ?? existing.year;
        const preferredType =
          opts.searchMediaType ??
          (existing.meta.mediaType === "movie" || existing.meta.mediaType === "tv"
            ? existing.meta.mediaType
            : undefined);
        const altTitles = opts.altTitles ?? [];
        const candidates = await searchTmdbSmart(searchQuery, reqCtx, {
          ...(preferredType ? { mediaType: preferredType } : {}),
          ...(effectiveYear !== null && effectiveYear !== undefined ? { year: effectiveYear } : {}),
          ...(altTitles.length > 0 ? { altTitles } : {}),
        });
        if (!isStillCurrent()) return this.host.getItemById(itemId);
        const best = pickBestTmdbCandidate(searchQuery, candidates, effectiveYear, altTitles);
        if (!best) {
          if (this.host.getItemById(itemId)) this.host.setEnrichStatus(itemId, "not_found");
          return this.host.getItemById(itemId);
        }
        mediaType = best.mediaType;
        tmdbId = best.tmdbId;
      }

      const details = await fetchTmdbDetails(mediaType, tmdbId, reqCtx);
      if (!isStillCurrent()) return this.host.getItemById(itemId);
      const beforePoster = this.host.getItemById(itemId);
      if (!beforePoster) return null;

      // 伴看自动建档后若 TMDB 解析出架子上已存在的同一作品（如未知外文别名或繁简首播未命中），自动合并回旧卡以保留旧卡片源与关联
      if (
        opts.mergeDuplicateByExternalRef === true &&
        !opts.tmdbId &&
        details.externalRef &&
        beforePoster.lockedFields.length === 0
      ) {
        const existingByRef = this.host.findItemByExternalRef("screen", details.externalRef);
        if (existingByRef && existingByRef.id !== itemId) {
          const prevTitle = beforePoster.title;
          const merged = this.mergeItems(existingByRef.id, { sourceItemId: itemId });
          if (
            normalizeMatchKey(prevTitle) !== normalizeMatchKey(merged.detail.item.title) &&
            !isPlaceholderCinemaTitle(prevTitle)
          ) {
            this.host.deps.onScreenAliasBound?.({
              itemId: merged.detail.item.id,
              sourceAlias: prevTitle,
              canonicalTitle: merged.detail.item.title,
            });
          }
          return merged.detail.item;
        }
      }

      let downloadedCoverHash: string | null = null;
      if (!beforePoster.lockedFields.includes("cover_media_hash") && details.posterPath) {
        downloadedCoverHash = await downloadTmdbPoster(
          details.posterPath,
          this.host.deps.media,
          this.host.deps.clock.now(),
          reqCtx,
        );
      }

      // 海报下载完成后再次校验序号与记录存活，防止中途删除或被新匹配取代
      if (!isStillCurrent()) return this.host.getItemById(itemId);
      const latest = this.host.getItemById(itemId);
      if (!latest) return null;
      const locked = new Set(latest.lockedFields);

      const coverMediaHash =
        !locked.has("cover_media_hash") && downloadedCoverHash
          ? downloadedCoverHash
          : latest.coverMediaHash;

      const nextTitle = !locked.has("title") && details.title ? details.title : latest.title;
      const nextSubtitle = !locked.has("subtitle") ? details.subtitle : latest.subtitle;
      const nextCreator = !locked.has("creator") ? details.creator : latest.creator;
      const nextYear = !locked.has("year") ? details.year : latest.year;
      const nextOverview = !locked.has("overview") ? details.overview : latest.overview;
      const nextTags = !locked.has("tags") && details.tags.length > 0 ? details.tags : latest.tags;
      const nextExternalRef = !locked.has("external_ref") ? details.externalRef : latest.externalRef;

      // 切换影视类型（如剧集改配电影）时清除旧 TMDB 专属字段，仅保留伴看 verifiedCharacters 与原名别名等非 TMDB 信息
      const prevTitle = latest.title;
      const cleanedPrevMeta: HubScreenMeta = { ...latest.meta };
      const existingAliases = Array.isArray(latest.meta.sourceAliases) ? latest.meta.sourceAliases : [];
      delete cleanedPrevMeta.mediaType;
      delete cleanedPrevMeta.tmdbId;
      delete cleanedPrevMeta.cast;
      delete cleanedPrevMeta.seasons;
      delete cleanedPrevMeta.episodes;
      delete cleanedPrevMeta.runtimeMin;
      const mergedAliases =
        normalizeMatchKey(prevTitle) !== normalizeMatchKey(nextTitle)
          ? mergeSourceAliases(existingAliases, [prevTitle], nextTitle)
          : mergeSourceAliases(existingAliases, [], nextTitle);
      const mergedMeta: HubScreenMeta = {
        ...cleanedPrevMeta,
        ...details.meta,
        ...(mergedAliases.length > 0 ? { sourceAliases: mergedAliases } : {}),
      };
      const nowMs = this.host.deps.clock.now();

      this.host.deps.db
        .query(
          `UPDATE hub_items
           SET title = ?, subtitle = ?, creator = ?, year = ?, overview = ?,
               cover_media_hash = ?, tags_json = ?, external_ref = ?,
               meta_json = ?, match_key = ?, enrich_status = 'done', enriched_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextTitle,
          nextSubtitle,
          nextCreator,
          nextYear,
          nextOverview,
          coverMediaHash,
          JSON.stringify(nextTags),
          nextExternalRef,
          JSON.stringify(mergedMeta),
          normalizeMatchKey(nextTitle),
          nowMs,
          nowMs,
          itemId,
        );

      if (normalizeMatchKey(prevTitle) !== normalizeMatchKey(nextTitle) && !isPlaceholderCinemaTitle(prevTitle)) {
        this.host.deps.onScreenAliasBound?.({
          itemId,
          sourceAlias: prevTitle,
          canonicalTitle: nextTitle,
        });
      }

      this.host.deps.onUpdated?.(itemId);
      return this.host.getItemById(itemId);
    } catch (err) {
      // 被新补全取代、作品已删除或主动停机时绝不覆盖状态为 failed
      if (isStillCurrent() && this.host.getItemById(itemId)) {
        this.host.setEnrichStatus(itemId, "failed");
        opts.onError?.(err);
      }
      return this.host.getItemById(itemId);
    } finally {
      opts.signal?.removeEventListener("abort", onParentAbort);
      if (this.host.enrichControllers.get(itemId) === localAc) {
        this.host.enrichControllers.delete(itemId);
      }
    }
  }

  /**
   * 将伴看原始剧名/本地文件名永久绑定到指定 TMDB 条目：
   * - 优先复用同 `tmdb:{mediaType}/{tmdbId}` 已有架子条目，其次复用未绑定其他 TMDB ID 的同名条目，否则新建；
   * - 将原始剧名写入 `meta.sourceAliases`（不新建数据库表），拉取 TMDB 详情与海报，并改链活跃伴看会话。
   */
  async bindCinemaTitleToTmdb(opts: {
    sourceAlias?: string;
    tmdbId: number;
    mediaType: "tv" | "movie";
    titleHint?: string;
    sessionId?: string;
    signal?: AbortSignal;
  }): Promise<HubItemRecord> {
    if (!Number.isInteger(opts.tmdbId) || opts.tmdbId <= 0) {
      throw new HubError("INVALID_TMDB_ID", "tmdbId 须为正整数", 400);
    }
    const cleanAlias = (opts.sourceAlias ?? "").trim();
    const usableAlias = cleanAlias && !isPlaceholderCinemaTitle(cleanAlias) ? cleanAlias : "";
    const externalRef = `tmdb:${opts.mediaType}/${Math.floor(opts.tmdbId)}`;

    const targetTmdbId = Math.floor(opts.tmdbId);
    let target = this.host.findItemByExternalRef("screen", externalRef);
    let created = false;
    if (!target && usableAlias) {
      const byAlias = this.host.findItemByTitle("screen", usableAlias);
      if (byAlias) {
        const boundId = typeof byAlias.meta.tmdbId === "number" ? Math.floor(byAlias.meta.tmdbId) : null;
        const boundType = byAlias.meta.mediaType ?? null;
        if (!boundId || (boundId === targetTmdbId && boundType === opts.mediaType)) {
          target = byAlias;
        }
      }
    }
    if (!target) {
      const fallbackTitle = (opts.titleHint ?? "").trim() || usableAlias || `TMDB ${targetTmdbId}`;
      target = this.host.createItem({
        kind: "screen",
        title: fallbackTitle,
        createdBy: "user",
        tmdbId: targetTmdbId,
        mediaType: opts.mediaType,
        autoEnrich: false,
      }).item;
      created = true;
    }

    const enriched =
      (await this.enrichItem(target.id, {
        tmdbId: targetTmdbId,
        mediaType: opts.mediaType,
        signal: opts.signal,
      })) ?? this.host.getItemById(target.id);
    if (!enriched) {
      throw new HubError("ITEM_NOT_FOUND", "绑定后找不到目标作品", 404);
    }
    if (enriched.enrichStatus === "no_key") {
      if (created) this.host.deleteItem(target.id);
      throw new HubError("TMDB_KEY_NOT_CONFIGURED", "尚未配置 TMDB API Key", 400);
    }
    if (
      enriched.enrichStatus !== "done" ||
      enriched.meta.tmdbId !== targetTmdbId ||
      enriched.meta.mediaType !== opts.mediaType
    ) {
      if (created) this.host.deleteItem(target.id);
      throw new HubError("TMDB_ENRICH_FAILED", "拉取 TMDB 资料失败，未完成绑定", 502);
    }

    const nowMs = this.host.deps.clock.now();
    if (usableAlias) {
      const conflictKeys = new Set<string>();
      const rawKey = normalizeMatchKey(usableAlias);
      if (rawKey) conflictKeys.add(rawKey);
      const cleanedAlias = extractTitleAndYearHint(usableAlias).title;
      const cleanedKey = cleanedAlias ? normalizeMatchKey(cleanedAlias) : "";
      if (cleanedKey) conflictKeys.add(cleanedKey);
      if (conflictKeys.size > 0) {
        const otherRows = this.host.deps.db
          .query(
            "SELECT id, meta_json FROM hub_items WHERE kind = 'screen' AND id != ? AND meta_json LIKE '%sourceAliases%'",
          )
          .all(enriched.id) as Array<{ id: string; meta_json: string }>;
        for (const row of otherRows) {
          const otherMeta = safeParseMeta(row.meta_json);
          const otherAliases = Array.isArray(otherMeta.sourceAliases) ? otherMeta.sourceAliases : [];
          const filtered = otherAliases.filter((a) => {
            if (typeof a !== "string") return false;
            const ak = normalizeMatchKey(a);
            const ack = normalizeMatchKey(extractTitleAndYearHint(a).title);
            return !(conflictKeys.has(ak) || (ack && conflictKeys.has(ack)));
          });
          if (filtered.length !== otherAliases.length) {
            const nextOtherMeta: HubScreenMeta = { ...otherMeta };
            if (filtered.length > 0) {
              nextOtherMeta.sourceAliases = filtered;
            } else {
              delete nextOtherMeta.sourceAliases;
            }
            this.host.deps.db
              .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
              .run(JSON.stringify(nextOtherMeta), nowMs, row.id);
            this.host.deps.onUpdated?.(row.id);
          }
        }
      }
    }

    const prevAliases = Array.isArray(enriched.meta.sourceAliases) ? enriched.meta.sourceAliases : [];
    const nextAliases = mergeSourceAliases(prevAliases, [usableAlias], enriched.title);
    if (JSON.stringify(nextAliases) !== JSON.stringify(prevAliases)) {
      const nextMeta: HubScreenMeta = {
        ...enriched.meta,
        ...(nextAliases.length > 0 ? { sourceAliases: nextAliases } : {}),
      };
      this.host.deps.db
        .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(nextMeta), nowMs, enriched.id);
      this.host.deps.onUpdated?.(enriched.id);
    }

    if (opts.sessionId?.trim()) {
      this.host.deps.db
        .query(
          `INSERT INTO hub_activity_links (activity_session_id, item_id, plot_status, created_at, updated_at)
           VALUES (?, ?, 'none', ?, ?)
           ON CONFLICT(activity_session_id) DO UPDATE SET item_id = excluded.item_id, updated_at = excluded.updated_at`,
        )
        .run(opts.sessionId.trim(), enriched.id, nowMs, nowMs);
    }

    return this.host.getItemById(enriched.id) ?? enriched;
  }

  /** 单次提前展开一条剧透折叠的分集剧情（不留回执） */
  revealPlot(itemId: string, plotId: string): HubPlotEntryView {
    const row = this.host.deps.db
      .query("SELECT * FROM hub_plot_entries WHERE id = ? AND item_id = ?")
      .get(plotId, itemId) as HubPlotRow | null;
    if (!row) {
      throw new HubError("PLOT_NOT_FOUND", "找不到这条分集剧情", 404);
    }
    const rec = mapPlotRow(row);
    return {
      id: rec.id,
      itemId: rec.itemId,
      anchorOrder: rec.anchorOrder,
      anchorLabel: rec.anchorLabel,
      source: rec.source,
      activitySessionId: rec.activitySessionId,
      locked: false,
      body: rec.body,
      createdAt: rec.createdAt,
    };
  }

  /** 读取一场伴看会话的原始标题、起止事件边界与兜底集号/进度 */
  private readSessionPlotContext(
    sessionId: string,
    itemTitle: string,
    itemMeta?: Pick<HubScreenMeta, "mediaType" | "sourceAliases">,
  ): {
    sessionTitle: string;
    startEventId: string | null;
    endEventId: string | null;
    fallbackProgressValue: number;
    fallbackEpisodeLabel: string;
  } {
    let fallbackProgressValue = 0;
    let fallbackEpisodeLabel = "正片";
    let sessionTitle = itemTitle;
    const sessionRow = this.host.deps.db
      .query("SELECT start_event_id, end_event_id, title, metadata FROM activity_sessions WHERE id = ?")
      .get(sessionId) as {
      start_event_id: string | null;
      end_event_id: string | null;
      title: string;
      metadata: string | null;
    } | null;
    if (sessionRow) {
      let meta: Record<string, unknown> | null = null;
      if (sessionRow.metadata) {
        try {
          const parsedMeta = JSON.parse(sessionRow.metadata);
          if (parsedMeta && typeof parsedMeta === "object" && !Array.isArray(parsedMeta)) {
            meta = parsedMeta as Record<string, unknown>;
          }
        } catch {
          // 忽略损坏 metadata
        }
      }
      const metaDrama = typeof meta?.dramaName === "string" ? meta.dramaName.trim() : "";
      const rowTitle = sessionRow.title?.trim() ?? "";
      sessionTitle = metaDrama || rowTitle || itemTitle;
      if (meta) {
        const parsed = parseScreenProgress({
          title: sessionTitle,
          season: typeof meta.season === "number" ? meta.season : undefined,
          episode: typeof meta.episode === "number" ? meta.episode : undefined,
          episodeTitle: typeof meta.episodeTitle === "string" ? meta.episodeTitle : undefined,
          progress: typeof meta.progress === "string" ? meta.progress : undefined,
          positionSec: typeof meta.positionSec === "number" ? meta.positionSec : undefined,
          mediaType: itemMeta?.mediaType,
          sourceAliases: itemMeta?.sourceAliases,
        });
        fallbackProgressValue = parsed.progressValue;
        fallbackEpisodeLabel = parsed.episodeGroupLabel;
      }
    }
    return {
      sessionTitle,
      startEventId: sessionRow?.start_event_id ?? null,
      endEventId: sessionRow?.end_event_id ?? null,
      fallbackProgressValue,
      fallbackEpisodeLabel,
    };
  }

  /** 跨场次收集同一作品同一分集（anchorLabel）的全部原始伴看片段，按时间正序合并去重 */
  private collectItemEpisodeSnippets(
    itemId: string,
    itemTitle: string,
    anchorLabel: string,
    extraSessionId?: string,
    itemMeta?: Pick<HubScreenMeta, "mediaType" | "sourceAliases">,
  ): { anchorOrder: number; snippets: string[]; sessionIds: string[]; resolvedAnchorLabel: string } {
    const linkedRows = this.host.deps.db
      .query(
        "SELECT activity_session_id FROM hub_activity_links WHERE item_id = ? ORDER BY created_at ASC",
      )
      .all(itemId) as Array<{ activity_session_id: string }>;
    const sessionIds: string[] = [];
    const seenSessions = new Set<string>();
    for (const r of linkedRows) {
      if (r.activity_session_id && !seenSessions.has(r.activity_session_id)) {
        seenSessions.add(r.activity_session_id);
        sessionIds.push(r.activity_session_id);
      }
    }
    if (extraSessionId && !seenSessions.has(extraSessionId)) {
      seenSessions.add(extraSessionId);
      sessionIds.push(extraSessionId);
    }

    // 电影作品历史旧记录可能曾被标为外语原名+年份（如 Possible Love 2026），重跑时自动归正匹配「正片」
    const targetAnchorLabel =
      itemMeta?.mediaType === "movie" &&
      parseScreenProgress({
        title: itemTitle,
        episodeTitle: anchorLabel,
        mediaType: itemMeta.mediaType,
        sourceAliases: itemMeta.sourceAliases,
      }).episodeGroupLabel === "正片"
        ? "正片"
        : anchorLabel;

    let maxOrder = 1;
    const snippets: string[] = [];
    const seenSnippets = new Set<string>();
    const allowedDramaTitles = [
      itemTitle,
      ...(Array.isArray(itemMeta?.sourceAliases) ? itemMeta!.sourceAliases : []),
    ];

    for (const sid of sessionIds) {
      const sessionCtx = this.readSessionPlotContext(sid, itemTitle, itemMeta);
      let groups = collectCinemaSessionPlotGroups(this.host.deps.db, {
        activitySessionId: sid,
        title: itemTitle,
        sinceEventId: sessionCtx.startEventId,
        untilEventId: sessionCtx.endEventId,
        fallbackProgressValue: sessionCtx.fallbackProgressValue,
        fallbackEpisodeLabel: sessionCtx.fallbackEpisodeLabel,
        mediaType: itemMeta?.mediaType,
        sourceAliases: itemMeta?.sourceAliases,
        allowedDramaTitles,
      });
      let matched =
        groups.find((g) => g.anchorLabel === targetAnchorLabel) ??
        groups.find((g) => g.anchorLabel === anchorLabel);
      if ((!matched || matched.snippets.length === 0) && sessionCtx.sessionTitle !== itemTitle) {
        groups = collectCinemaSessionPlotGroups(this.host.deps.db, {
          activitySessionId: sid,
          title: sessionCtx.sessionTitle,
          sinceEventId: sessionCtx.startEventId,
          untilEventId: sessionCtx.endEventId,
          fallbackProgressValue: sessionCtx.fallbackProgressValue,
          fallbackEpisodeLabel: sessionCtx.fallbackEpisodeLabel,
          mediaType: itemMeta?.mediaType,
          sourceAliases: itemMeta?.sourceAliases,
          allowedDramaTitles,
        });
        matched =
          groups.find((g) => g.anchorLabel === targetAnchorLabel) ??
          groups.find((g) => g.anchorLabel === anchorLabel);
      }
      if (!matched) continue;
      if (matched.anchorOrder > maxOrder) maxOrder = matched.anchorOrder;
      for (const s of matched.snippets) {
        const dedupeKey = s.replace(/^\[~?\d{1,2}:\d{2}(?::\d{2})?\]\s*/, "").trim();
        if (dedupeKey && !seenSnippets.has(dedupeKey)) {
          seenSnippets.add(dedupeKey);
          snippets.push(s);
        }
      }
    }

    return { anchorOrder: maxOrder, snippets, sessionIds, resolvedAnchorLabel: targetAnchorLabel };
  }

  /**
   * 手动从原场伴看记录重新总结单条分集剧情：
   * - 跨场次收集同作品同集的完整原始片段重算（绝不拿已截断的实录正文二次压缩）
   * - 仅在 digest 模型成功返回非空摘要时覆盖 body 与 source='cinema_digest'，并合并清理同集重复条目
   */
  async resynthesizePlot(
    itemId: string,
    plotId: string,
    opts: { signal?: AbortSignal; viewer?: HubActor } = {},
  ): Promise<HubPlotEntryView> {
    const item = this.host.getItemById(itemId);
    if (!item) {
      throw new HubError("ITEM_NOT_FOUND", "架子上找不到这部作品", 404);
    }
    const row = this.host.deps.db
      .query("SELECT * FROM hub_plot_entries WHERE id = ? AND item_id = ?")
      .get(plotId, itemId) as HubPlotRow | null;
    if (!row) {
      throw new HubError("PLOT_NOT_FOUND", "找不到这条分集剧情", 404);
    }
    if (this.resynthControllers.has(plotId)) {
      throw new HubError("PLOT_RESYNTH_IN_PROGRESS", "该集剧情正在重新总结中，请稍候", 409);
    }
    if (!this.host.deps.synthesizePlot || (this.host.deps.isDigestConfigured && !this.host.deps.isDigestConfigured())) {
      throw new HubError("DIGEST_NOT_CONFIGURED", "尚未配置摘要模型（请先在设置中配置 digest 槽位）", 400);
    }
    const sessionId = row.activity_session_id?.trim();
    if (!sessionId) {
      throw new HubError("PLOT_SOURCE_NOT_FOUND", "这条分集剧情缺少关联伴看场次，无法重新总结", 400);
    }

    const collected = this.collectItemEpisodeSnippets(
      itemId,
      item.title,
      row.anchor_label,
      sessionId,
      item.meta,
    );
    if (collected.snippets.length === 0) {
      throw new HubError("PLOT_SOURCE_EMPTY", "找不到该集对应的原始伴看记录，无法重新总结", 400);
    }

    const localAc = new AbortController();
    this.resynthControllers.set(plotId, localAc);
    const onParentAbort = () => localAc.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) localAc.abort(opts.signal.reason);
      else opts.signal.addEventListener("abort", onParentAbort, { once: true });
    }

    const effectiveAnchorLabel = collected.resolvedAnchorLabel || row.anchor_label;
    const isMoviePlot = item.meta.mediaType === "movie" || effectiveAnchorLabel.trim() === "正片";
    let merged: string | null = null;
    try {
      merged = await this.host.deps.synthesizePlot({
        title: item.title,
        anchorLabel: effectiveAnchorLabel,
        snippets: collected.snippets,
        verifiedCharacters: item.meta.verifiedCharacters,
        castNames: item.meta.cast,
        isMovie: isMoviePlot,
        runtimeMin: typeof item.meta.runtimeMin === "number" ? item.meta.runtimeMin : undefined,
        signal: localAc.signal,
      });
    } catch {
      merged = null;
    } finally {
      opts.signal?.removeEventListener("abort", onParentAbort);
      if (this.resynthControllers.get(plotId) === localAc) {
        this.resynthControllers.delete(plotId);
      }
    }

    if (this.host.isStopped() || localAc.signal.aborted) {
      throw new HubError("PLOT_RESYNTH_ABORTED", "重新总结已取消", 502);
    }
    const cleaned = merged?.trim() ?? "";
    if (!cleaned) {
      throw new HubError("PLOT_SYNTHESIS_FAILED", "重新总结失败：摘要模型超时或返回错误，已保留原内容", 502);
    }

    const nextAnchorOrder = Math.max(row.anchor_order, collected.anchorOrder);
    let updatedChanges = 0;
    this.host.deps.db.transaction(() => {
      // 清理同作品同分集（含归正后的「正片」）由历史跨场次产生的冗余重复行，避免触发 UNIQUE(activity_session_id, anchor_label) 冲突
      this.host.deps.db
        .query("DELETE FROM hub_plot_entries WHERE item_id = ? AND anchor_label IN (?, ?) AND id != ?")
        .run(itemId, row.anchor_label, effectiveAnchorLabel, plotId);
      const updateRes = this.host.deps.db
        .query(
          `UPDATE hub_plot_entries
           SET body = ?, source = 'cinema_digest', anchor_order = ?, anchor_label = ?
           WHERE id = ? AND item_id = ?`,
        )
        .run(cleaned, nextAnchorOrder, effectiveAnchorLabel, plotId, itemId);
      updatedChanges = updateRes.changes;
    })();
    if (updatedChanges === 0) {
      throw new HubError("PLOT_NOT_FOUND", "找不到这条分集剧情（可能已被删除）", 404);
    }

    const nowMs = this.host.deps.clock.now();
    this.host.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(nowMs, itemId);
    this.host.deps.onUpdated?.(itemId);

    const updatedRow = this.host.deps.db
      .query("SELECT * FROM hub_plot_entries WHERE id = ? AND item_id = ?")
      .get(plotId, itemId) as HubPlotRow;
    const rec = mapPlotRow(updatedRow);
    const viewer = opts.viewer ?? "user";
    const viewerPart = this.host.getParticipant(itemId, viewer);
    const locked = isSpoilerLocked({
      viewer: viewerPart,
      anchorOrder: rec.anchorOrder,
      spoilerGuard: true,
      isOwn: false,
    });
    return {
      id: rec.id,
      itemId: rec.itemId,
      anchorOrder: rec.anchorOrder,
      anchorLabel: rec.anchorLabel,
      source: rec.source,
      activitySessionId: rec.activitySessionId,
      locked,
      body: locked ? null : rec.body,
      createdAt: rec.createdAt,
    };
  }

  /** 删除单条分集剧情（不动原始 events 伴看记录；若该场次已无剩余剧情则同步 plot_status='empty'） */
  deletePlot(itemId: string, plotId: string): boolean {
    const existing = this.host.deps.db
      .query("SELECT id, anchor_label, activity_session_id FROM hub_plot_entries WHERE id = ? AND item_id = ?")
      .get(plotId, itemId) as { id: string; anchor_label: string; activity_session_id: string | null } | null;
    if (!existing) return false;
    const ac = this.resynthControllers.get(plotId);
    if (ac) {
      ac.abort(new Error("PLOT_DELETED"));
      this.resynthControllers.delete(plotId);
    }
    const nowMs = this.host.deps.clock.now();
    this.host.deps.db
      .query("DELETE FROM hub_plot_entries WHERE id = ? AND item_id = ?")
      .run(plotId, itemId);
    const remainingRows = this.host.deps.db
      .query("SELECT anchor_label, activity_session_id FROM hub_plot_entries WHERE item_id = ?")
      .all(itemId) as Array<{ anchor_label: string; activity_session_id: string | null }>;
    const remainingSessionIds = new Set(
      remainingRows.map((r) => r.activity_session_id).filter((id): id is string => Boolean(id)),
    );
    const remainingAnchorLabels = new Set(remainingRows.map((r) => r.anchor_label));
    const doneLinks = this.host.deps.db
      .query("SELECT activity_session_id FROM hub_activity_links WHERE item_id = ? AND plot_status = 'done'")
      .all(itemId) as Array<{ activity_session_id: string }>;
    if (doneLinks.length > 0) {
      const itemRecord = this.host.getItemById(itemId);
      const itemTitle = itemRecord?.title ?? "";
      for (const link of doneLinks) {
        if (remainingSessionIds.has(link.activity_session_id)) continue;
        let shouldReset = remainingRows.length === 0 || link.activity_session_id === existing.activity_session_id;
        if (!shouldReset && itemTitle) {
          // 跨场次合并曾把旧场次剧情合并到其他场次 ID 上，检查其曾覆盖的分集是否均已不在剩余剧情里
          const ctx = this.readSessionPlotContext(link.activity_session_id, itemTitle, itemRecord?.meta);
          let groups = collectCinemaSessionPlotGroups(this.host.deps.db, {
            activitySessionId: link.activity_session_id,
            title: itemTitle,
            sinceEventId: ctx.startEventId,
            untilEventId: ctx.endEventId,
            fallbackProgressValue: ctx.fallbackProgressValue,
            fallbackEpisodeLabel: ctx.fallbackEpisodeLabel,
            mediaType: itemRecord?.meta.mediaType,
            sourceAliases: itemRecord?.meta.sourceAliases,
          });
          if (groups.length === 0 && ctx.sessionTitle !== itemTitle) {
            groups = collectCinemaSessionPlotGroups(this.host.deps.db, {
              activitySessionId: link.activity_session_id,
              title: ctx.sessionTitle,
              sinceEventId: ctx.startEventId,
              untilEventId: ctx.endEventId,
              fallbackProgressValue: ctx.fallbackProgressValue,
              fallbackEpisodeLabel: ctx.fallbackEpisodeLabel,
              mediaType: itemRecord?.meta.mediaType,
              sourceAliases: itemRecord?.meta.sourceAliases,
            });
          }
          if (groups.length > 0 && groups.every((g) => !remainingAnchorLabels.has(g.anchorLabel))) {
            shouldReset = true;
          }
        }
        if (shouldReset) {
          this.host.deps.db
            .query("UPDATE hub_activity_links SET plot_status = 'empty', updated_at = ? WHERE activity_session_id = ?")
            .run(nowMs, link.activity_session_id);
        }
      }
    }
    this.host.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(nowMs, itemId);
    this.host.deps.onUpdated?.(itemId);
    return true;
  }

  // ── Cinema 伴看联动：自动建档、推进双人进度、结束后合成分集剧情 ──────────

  syncCinemaSession(session: ActivitySessionView | null): HubItemRecord | null {
    if (!session || session.slug !== "cinema" || !this.host.isEnabled()) return null;
    const meta = session.metadata ?? {};
    const dramaName = typeof meta.dramaName === "string" ? meta.dramaName.trim() : "";
    const rawTitle = dramaName || (session.title ?? "").trim();
    if (isPlaceholderCinemaTitle(rawTitle)) return null;
    const cleanedCandidate = cleanEpisodeTitle(rawTitle);
    const safeTitle =
      cleanedCandidate && !isPlaceholderCinemaTitle(cleanedCandidate)
        ? cleanedCandidate
        : rawTitle;

    let item = this.host.findItemByTitle("screen", rawTitle);
    if (!item && safeTitle !== rawTitle) {
      item = this.host.findItemByTitle("screen", safeTitle);
    }
    let createdNewItem = false;
    if (!item) {
      const created = this.host.createItem({
        kind: "screen",
        title: safeTitle,
        createdBy: "user",
        autoEnrich: false,
      });
      item = created.item;
      createdNewItem = true;
    }

    const nowMs = this.host.deps.clock.now();
    this.host.deps.db
      .query(
        `INSERT INTO hub_activity_links (activity_session_id, item_id, plot_status, created_at, updated_at)
         VALUES (?, ?, 'none', ?, ?)
         ON CONFLICT(activity_session_id) DO UPDATE SET item_id = excluded.item_id, updated_at = excluded.updated_at`,
      )
      .run(session.id, item.id, nowMs, nowMs);

    // 同步伴看权威角色快照（当会话明确携带 verifiedCharacters 或 characters 数组时覆盖同步，支持删除与改名纠偏）
    const hasVerifiedField = Array.isArray(meta.verifiedCharacters);
    const hasCharactersField = Array.isArray(meta.characters);
    if (hasVerifiedField || hasCharactersField) {
      const incomingCharEntries: string[] = [];
      if (hasVerifiedField) {
        for (const raw of meta.verifiedCharacters as unknown[]) {
          if (typeof raw !== "string") continue;
          const clean = raw.replace(/^\s*-\s*/, "").trim();
          if (clean) incomingCharEntries.push(clean);
        }
      } else if (hasCharactersField) {
        for (const c of meta.characters as Array<Record<string, unknown>>) {
          if (!c || typeof c !== "object") continue;
          if (c.verified === false) continue;
          const name = typeof c.name === "string" ? c.name.trim() : "";
          if (!name) continue;
          const aliases = typeof c.aliases === "string" ? c.aliases.trim() : "";
          const relRaw =
            (typeof c.speechRelations === "string" && c.speechRelations.trim()) ||
            (typeof c.speech_relations === "string" && c.speech_relations.trim()) ||
            (typeof c.visualTraits === "string" && c.visualTraits.trim()) ||
            (typeof c.visual_traits === "string" && c.visual_traits.trim()) ||
            "";
          const rel = relRaw ? relRaw.slice(0, 60) : "";
          const entry = `${name}${aliases ? `（又称：${aliases}）` : ""}${rel ? ` - ${rel}` : ""}`;
          incomingCharEntries.push(entry);
        }
      }
      const extractBaseName = (entry: string): string =>
        entry.replace(/^\s*-\s*/, "").split(/[（(]|\s-\s/)[0]?.trim() || entry.trim();
      const byBase = new Map<string, string>();
      for (const inc of incomingCharEntries) {
        const key = extractBaseName(inc);
        byBase.set(key, inc);
      }
      const nextList = Array.from(byBase.values()).slice(0, 24);
      const prevList = item.meta.verifiedCharacters ?? [];
      if (JSON.stringify(nextList) !== JSON.stringify(prevList)) {
        const nextMeta: HubScreenMeta = { ...item.meta };
        if (nextList.length > 0) {
          nextMeta.verifiedCharacters = nextList;
        } else {
          delete nextMeta.verifiedCharacters;
        }
        this.host.deps.db
          .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify(nextMeta), nowMs, item.id);
        item = { ...item, meta: nextMeta };
      }
    }

    const rawParsed = parseScreenProgress({
      title: safeTitle,
      season: typeof meta.season === "number" ? meta.season : undefined,
      episode: typeof meta.episode === "number" ? meta.episode : undefined,
      episodeTitle: typeof meta.episodeTitle === "string" ? meta.episodeTitle : undefined,
      progress: typeof meta.progress === "string" ? meta.progress : undefined,
      positionSec: typeof meta.positionSec === "number" ? meta.positionSec : undefined,
      durationSec: typeof meta.durationSec === "number" ? meta.durationSec : undefined,
      mediaType: item.meta.mediaType,
      sourceAliases: item.meta.sourceAliases,
    });

    // 仅明确为电影且本轮无分集号时，按片长 ≥ 90% 自动标看过；避免剧集缺集号快照时把整部剧误标成 done
    const isMovieLike =
      item.meta.mediaType === "movie" && rawParsed.season === 0 && rawParsed.episode === 0;
    const knownDurationSec =
      rawParsed.durationSec ??
      (typeof item.meta.runtimeMin === "number" && item.meta.runtimeMin > 0
        ? item.meta.runtimeMin * 60
        : undefined);
    // 若秒数明显超出已知电影片长（如凌晨挂钟时间或异常 OCR 误报），退回无秒数进度，绝不锁死 progress_value 或误判看过
    const secExceedsMovieRuntime =
      isMovieLike &&
      typeof knownDurationSec === "number" &&
      knownDurationSec > 0 &&
      rawParsed.sec > Math.max(knownDurationSec * 1.25, knownDurationSec + 600);
    const parsed = secExceedsMovieRuntime
      ? parseScreenProgress({
          title: safeTitle,
          season: rawParsed.season,
          episode: rawParsed.episode,
          episodeTitle: typeof meta.episodeTitle === "string" ? meta.episodeTitle : undefined,
          durationSec: rawParsed.durationSec,
        })
      : rawParsed;
    const movieCompleted =
      isMovieLike &&
      typeof knownDurationSec === "number" &&
      knownDurationSec > 0 &&
      parsed.sec > 0 &&
      parsed.sec / knownDurationSec >= 0.9 &&
      parsed.sec <= Math.max(knownDurationSec * 1.25, knownDurationSec + 600);

    // 自动采集原生视频 App 观看来源（Spec 12 §4.2）：仅记录原生视频 App 的 appName/bundleId，保留用户手填链接不覆盖
    const windowOwner = typeof meta.windowOwner === "string" ? meta.windowOwner.trim() : "";
    const windowBundleId = typeof meta.windowBundleId === "string" ? meta.windowBundleId.trim() : "";
    if (
      meta.hasWindow !== false &&
      windowOwner &&
      windowBundleId &&
      isNativeVideoApp({ window_id: 0, owner: windowOwner, bundle_id: windowBundleId }) &&
      !(item.meta.watchSource?.kind === "openlist" && item.meta.watchSource.openlistPath)
    ) {
      const prevWs = item.meta.watchSource;
      const keepUrl = prevWs?.url ?? null;
      const keepUserEdited = prevWs?.userEdited === true;
      const keepUrlEdited = prevWs?.urlEdited;
      const keepAppEdited = prevWs?.appEdited;
      // 仅当用户显式编辑/锁定了桌面端 appName/bundleId（或旧记录仅含 userEdited+bundleId）时才禁止自动更新应用锚点；仅补填链接不锁应用锚点
      const appExplicitlyLocked =
        keepAppEdited === true ||
        (keepAppEdited === undefined &&
          keepUrlEdited === undefined &&
          keepUserEdited &&
          Boolean(prevWs?.bundleId));
      const canUpdateAppAnchor = !appExplicitlyLocked;
      const nextAppName = canUpdateAppAnchor ? windowOwner.slice(0, 80) : (prevWs?.appName ?? null);
      const nextBundleId = canUpdateAppAnchor ? windowBundleId.slice(0, 160) : (prevWs?.bundleId ?? null);
      const nextKind: "app" | "url" =
        keepUserEdited && prevWs?.kind === "url" && keepUrl && !nextBundleId ? "url" : "app";
      const wsChanged =
        !prevWs ||
        prevWs.kind !== nextKind ||
        (prevWs.appName ?? null) !== nextAppName ||
        (prevWs.bundleId ?? null) !== nextBundleId;
      if (wsChanged && nextBundleId) {
        const nextWs: HubWatchSource = {
          kind: nextKind,
          appName: nextAppName,
          bundleId: nextBundleId,
          url: keepUrl,
          updatedAt: nowMs,
          ...(keepUserEdited ? { userEdited: true } : {}),
          ...(keepUrlEdited !== undefined ? { urlEdited: keepUrlEdited } : {}),
          ...(keepAppEdited !== undefined ? { appEdited: keepAppEdited } : {}),
        };
        const nextMeta: HubScreenMeta = { ...item.meta, watchSource: nextWs };
        this.host.deps.db
          .query("UPDATE hub_items SET meta_json = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify(nextMeta), nowMs, item.id);
        item = { ...item, meta: nextMeta };
      }
    }

    const watchMode: HubParticipantMode = meta.watchMode === "solo" ? "solo" : "together";
    const actorsToSync: readonly HubActor[] =
      watchMode === "solo" ? (["user"] as const) : (["user", "resident"] as const);

    for (const actor of actorsToSync) {
      const existing = this.host.getParticipant(item.id, actor);
      const prevValue = existing?.progressValue ?? 0;
      const nextValue = Math.max(prevValue, parsed.progressValue);
      const nextLabel =
        parsed.progressValue >= prevValue && parsed.progressLabel
          ? parsed.progressLabel
          : existing?.progressLabel ?? (parsed.progressLabel || null);
      const nextStatus: HubParticipantStatus =
        existing?.status === "done" || movieCompleted ? "done" : "doing";

      this.host.upsertParticipant(item.id, actor, {
        status: nextStatus,
        mode: watchMode,
        progressValue: nextValue,
        progressLabel: nextLabel,
      });
    }

    if (createdNewItem) {
      this.host.setEnrichStatus(item.id, "pending");
      this.host.scheduleEnrich(item.id, { mergeDuplicateByExternalRef: true });
    }

    return this.host.getItemById(item.id);
  }

  /** 伴看结束回调：安排延迟 plotDelaySec 秒后基于实录合成分集剧情 */
  onCinemaSessionEnded(summary: CinemaEndedSummary): void {
    if (!this.host.isEnabled() || this.host.isStopped()) return;

    let linkRow = this.host.deps.db
      .query("SELECT item_id FROM hub_activity_links WHERE activity_session_id = ?")
      .get(summary.sessionId) as { item_id: string } | null;

    if (!linkRow && !isPlaceholderCinemaTitle(summary.title)) {
      let item = this.host.findItemByTitle("screen", summary.title);
      let createdNewItem = false;
      if (!item) {
        item = this.host.createItem({
          kind: "screen",
          title: summary.title,
          createdBy: "user",
          autoEnrich: false,
        }).item;
        createdNewItem = true;
      }
      if (summary.watchMode === "solo" && !this.host.getParticipant(item.id, "user")) {
        this.host.upsertParticipant(item.id, "user", { status: "doing", mode: "solo" });
      }
      const nowMs = this.host.deps.clock.now();
      this.host.deps.db
        .query(
          `INSERT INTO hub_activity_links (activity_session_id, item_id, plot_status, created_at, updated_at)
           VALUES (?, ?, 'scheduled', ?, ?)
           ON CONFLICT(activity_session_id) DO UPDATE SET item_id = excluded.item_id, plot_status = 'scheduled', updated_at = excluded.updated_at`,
        )
        .run(summary.sessionId, item.id, nowMs, nowMs);
      if (createdNewItem) {
        this.host.setEnrichStatus(item.id, "pending");
        this.host.scheduleEnrich(item.id, { mergeDuplicateByExternalRef: true });
      }
      linkRow = { item_id: item.id };
    }

    if (!linkRow) return;

    const nowMs = this.host.deps.clock.now();
    this.host.deps.db
      .query("UPDATE hub_activity_links SET plot_status = 'scheduled', updated_at = ? WHERE activity_session_id = ?")
      .run(nowMs, summary.sessionId);

    // 仅清除当前作品的挂起独看重跑，保留同场换剧前刚排队的旧剧冲刷
    this.pendingSoloPlotReruns.delete(`${summary.sessionId}::${linkRow.item_id}`);
    const prev = this.pendingPlotTimers.get(summary.sessionId);
    if (prev) clearTimeout(prev.timer);

    const delayMs = this.host.getHubConfig().plotDelaySec * 1000;
    const run = () => {
      this.pendingPlotTimers.delete(summary.sessionId);
      const prevJob = this.inFlightPlots.get(summary.sessionId);
      const job: Promise<void> = (prevJob ? prevJob.catch(() => undefined) : Promise.resolve())
        .then(() => {
          if (this.host.isStopped()) return;
          return this.synthesizeSessionPlots(summary).then(() => undefined);
        })
        .catch(() => undefined)
        .finally(() => {
          if (this.inFlightPlots.get(summary.sessionId) === job) {
            this.inFlightPlots.delete(summary.sessionId);
          }
        });
      this.inFlightPlots.set(summary.sessionId, job);
    };

    if (delayMs <= 0) {
      const timer = setTimeout(run, 0);
      this.pendingPlotTimers.set(summary.sessionId, { timer, summary });
    } else {
      const timer = setTimeout(run, delayMs);
      this.pendingPlotTimers.set(summary.sessionId, { timer, summary });
    }
  }

  /** 独看记录切集/换剧时立即触发分集剧情合成（同步锁定目标作品 ID，避免改链后串剧；与 inFlightPlots 互斥） */
  onCinemaSoloEpisodeCompleted(summary: CinemaEndedSummary): void {
    if (!this.host.isEnabled() || this.host.isStopped()) return;
    const hintTitle = (summary.filterDramaName || summary.title || "").trim();
    const resolvedItem =
      hintTitle && !isPlaceholderCinemaTitle(hintTitle)
        ? this.host.findItemByTitle("screen", hintTitle)
        : null;
    const linkFallback = resolvedItem
      ? null
      : (this.host.deps.db
          .query("SELECT item_id FROM hub_activity_links WHERE activity_session_id = ?")
          .get(summary.sessionId) as { item_id: string } | null);
    const targetItemId = resolvedItem?.id ?? linkFallback?.item_id;
    const rerunKey = `${summary.sessionId}::${targetItemId ?? ""}`;
    if (this.inFlightPlots.has(summary.sessionId)) {
      this.pendingSoloPlotReruns.set(rerunKey, { summary, targetItemId });
      return;
    }
    this.dispatchSoloPlotJob(summary, targetItemId);
  }

  private dispatchSoloPlotJob(summary: CinemaEndedSummary, targetItemId?: string): void {
    if (this.host.isStopped()) return;
    const job: Promise<void> = this.synthesizeSessionPlots(summary, {
      markLinkDone: false,
      targetItemId,
      filterDramaName: summary.filterDramaName,
    })
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        if (this.inFlightPlots.get(summary.sessionId) === job) {
          this.inFlightPlots.delete(summary.sessionId);
        }
        if (!this.host.isStopped()) {
          const prefix = `${summary.sessionId}::`;
          for (const [k, pending] of this.pendingSoloPlotReruns.entries()) {
            if (!k.startsWith(prefix)) continue;
            this.pendingSoloPlotReruns.delete(k);
            this.dispatchSoloPlotJob(pending.summary, pending.targetItemId);
            break;
          }
        }
      });
    this.inFlightPlots.set(summary.sessionId, job);
  }

  /** 立即执行某场伴看的分集剧情合成（幂等：同一场同一集无新增片段时不重复调模型） */
  async synthesizeSessionPlots(
    summary: CinemaEndedSummary,
    opts: { markLinkDone?: boolean; targetItemId?: string; filterDramaName?: string } = {},
  ): Promise<number> {
    const markLinkDone = opts.markLinkDone !== false;
    const linkRow = this.host.deps.db
      .query("SELECT item_id, plot_status FROM hub_activity_links WHERE activity_session_id = ?")
      .get(summary.sessionId) as { item_id: string; plot_status: string } | null;
    const targetItemId = opts.targetItemId ?? linkRow?.item_id;
    if (!targetItemId) return 0;

    const item = this.host.getItemById(targetItemId);
    if (!item) return 0;

    // 读 activity_sessions 拿本场兜底分集与进度（防止某些 digest 快照没带 episodeTitle）
    const sessionCtx = this.readSessionPlotContext(summary.sessionId, item.title, item.meta);
    const allowedDramaTitles = [
      item.title,
      ...(Array.isArray(item.meta.sourceAliases) ? item.meta.sourceAliases : []),
      ...(opts.filterDramaName ? [opts.filterDramaName] : []),
    ];

    const groups = collectCinemaSessionPlotGroups(this.host.deps.db, {
      activitySessionId: summary.sessionId,
      title: item.title,
      sinceEventId: summary.sinceEventId ?? sessionCtx.startEventId,
      untilEventId: summary.untilEventId ?? sessionCtx.endEventId,
      fallbackProgressValue: sessionCtx.fallbackProgressValue,
      fallbackEpisodeLabel: sessionCtx.fallbackEpisodeLabel,
      mediaType: item.meta.mediaType,
      sourceAliases: item.meta.sourceAliases,
      allowedDramaTitles,
    });

    const nowMs = this.host.deps.clock.now();
    if (groups.length === 0) {
      if (markLinkDone) {
        this.host.deps.db
          .query("UPDATE hub_activity_links SET plot_status = 'empty', updated_at = ? WHERE activity_session_id = ?")
          .run(nowMs, summary.sessionId);
      }
      return 0;
    }

    let inserted = 0;
    try {
      for (const group of groups) {
        const existingRows = this.host.deps.db
          .query(
            "SELECT id, anchor_order, activity_session_id FROM hub_plot_entries WHERE item_id = ? AND anchor_label = ? ORDER BY created_at ASC",
          )
          .all(item.id, group.anchorLabel) as Array<{
          id: string;
          anchor_order: number;
          activity_session_id: string | null;
        }>;
        if (markLinkDone && existingRows.length > 0 && linkRow?.plot_status === "done") {
          continue;
        }

        // 跨场次同集自动合并：若同一作品同一分集分多次观看，合并全部场次原始片段生成唯一完整梗概
        const collected = this.collectItemEpisodeSnippets(
          item.id,
          item.title,
          group.anchorLabel,
          summary.sessionId,
          item.meta,
        );
        const effectiveSnippets = collected.snippets.length > 0 ? collected.snippets : group.snippets;
        const sigKey = `${item.id}::${group.anchorLabel}::${summary.sessionId}`;
        const currentSig = computeSnippetsSig(effectiveSnippets);
        if (
          existingRows.some((r) => r.activity_session_id === summary.sessionId) &&
          this.lastSynthesizedPlotSig.get(sigKey) === currentSig
        ) {
          continue;
        }
        const effectiveOrder = Math.max(group.anchorOrder, collected.anchorOrder);
        const isMoviePlot = item.meta.mediaType === "movie" || group.anchorLabel.trim() === "正片";

        const built = await buildEpisodePlotBody({
          title: item.title,
          anchorLabel: group.anchorLabel,
          snippets: effectiveSnippets,
          verifiedCharacters: item.meta.verifiedCharacters,
          castNames: item.meta.cast,
          isMovie: isMoviePlot,
          runtimeMin: typeof item.meta.runtimeMin === "number" ? item.meta.runtimeMin : undefined,
          synthesizer: this.host.deps.synthesizePlot,
        });
        if (!built) continue;
        this.lastSynthesizedPlotSig.set(sigKey, currentSig);

        const plotNow = this.host.deps.clock.now();
        if (existingRows.length > 0) {
          const primary = existingRows[0]!;
          const nextOrder = Math.max(primary.anchor_order, effectiveOrder);
          this.host.deps.db.transaction(() => {
            if (existingRows.length > 1) {
              this.host.deps.db
                .query("DELETE FROM hub_plot_entries WHERE item_id = ? AND anchor_label = ? AND id != ?")
                .run(item.id, group.anchorLabel, primary.id);
            }
            this.host.deps.db
              .query(
                `UPDATE hub_plot_entries
                 SET body = ?, source = ?, anchor_order = ?, activity_session_id = ?
                 WHERE id = ? AND item_id = ?`,
              )
              .run(built.body, built.source, nextOrder, summary.sessionId, primary.id, item.id);
          })();
          inserted += 1;
        } else {
          this.host.deps.db
            .query(
              `INSERT OR IGNORE INTO hub_plot_entries
               (id, item_id, anchor_order, anchor_label, body, source, activity_session_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              ulid(plotNow),
              item.id,
              effectiveOrder,
              group.anchorLabel,
              built.body,
              built.source,
              summary.sessionId,
              plotNow,
            );
          inserted += 1;
        }
      }

      const doneAt = this.host.deps.clock.now();
      if (markLinkDone) {
        this.host.deps.db
          .query("UPDATE hub_activity_links SET plot_status = 'done', updated_at = ? WHERE activity_session_id = ?")
          .run(doneAt, summary.sessionId);
      }
      if (inserted > 0) {
        this.host.deps.db.query("UPDATE hub_items SET updated_at = ? WHERE id = ?").run(doneAt, item.id);
        this.host.deps.onUpdated?.(item.id);
      }
      return inserted;
    } catch {
      if (markLinkDone) {
        this.host.deps.db
          .query("UPDATE hub_activity_links SET plot_status = 'failed', updated_at = ? WHERE activity_session_id = ?")
          .run(this.host.deps.clock.now(), summary.sessionId);
      }
      return inserted;
    }
  }

}
