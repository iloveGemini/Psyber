import type {
  AuthEvent,
  AuthPrompt,
  OAuthAuth,
  OAuthCredential,
  ProviderAuthInteraction,
} from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";

import { saveConfig, type LlmProviderConfig, type PsyberConfig } from "../core/config.ts";
import {
  loadCredentials,
  saveCredentials,
  type StoredOAuthCredential,
} from "../core/credentials.ts";
import { AsyncMutex } from "../core/mutex.ts";

/**
 * 严格白名单：仅允许官方明文支持第三方本地/开源应用接入的 OAuth 通道。
 * 不接入借用第一方 CLI/IDE client_id 或伪装请求头的灰区/禁区通道，避免用户账号风控。
 */
export type OfficialOAuthKind = "openai" | "openrouter";

export interface OfficialOAuthProviderMeta {
  kind: OfficialOAuthKind;
  defaultProviderId: string;
  label: string;
  subtitle: string;
  defaultBaseUrl: string;
  isSubscription: boolean;
}

export const OFFICIAL_OAUTH_PROVIDERS: readonly OfficialOAuthProviderMeta[] = [
  {
    kind: "openai",
    defaultProviderId: "openai",
    label: "Sign in with ChatGPT",
    subtitle: "OpenAI 官方订阅授权（ChatGPT Plus / Pro，自动续期）",
    defaultBaseUrl: "https://api.openai.com/v1",
    isSubscription: true,
  },
  {
    kind: "openrouter",
    defaultProviderId: "openrouter",
    label: "Sign in with OpenRouter",
    subtitle: "OpenRouter 官方 PKCE 授权，一键获取聚合多模型 Key",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    isSubscription: false,
  },
] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_TTL_MS = 10 * 60 * 1000;
const REFRESH_MARGIN_MS = 60 * 1000;

export function isOfficialOAuthKind(raw: string): raw is OfficialOAuthKind {
  return raw === "openai" || raw === "openrouter";
}

export function getOfficialOAuthMeta(kind: OfficialOAuthKind): OfficialOAuthProviderMeta {
  return OFFICIAL_OAUTH_PROVIDERS.find((p) => p.kind === kind)!;
}

export type OAuthAuthResolver = (kind: OfficialOAuthKind) => OAuthAuth;

export function defaultOAuthAuthResolver(kind: OfficialOAuthKind): OAuthAuth {
  if (kind === "openai") {
    const oauth = openaiProvider().auth.oauth;
    if (!oauth) throw new Error("pi-ai openaiProvider 缺少 oauth 定义");
    return oauth;
  }
  const oauth = openrouterProvider().auth.oauth;
  if (!oauth) throw new Error("pi-ai openrouterProvider 缺少 oauth 定义");
  return oauth;
}

/** 每个 (dataDir + providerId) 独立的互斥锁，防止并发请求重复刷新轮换中的 Refresh Token */
const refreshMutexes = new Map<string, AsyncMutex>();

function getRefreshMutex(dataDir: string, providerId: string): AsyncMutex {
  const key = `${dataDir}::${providerId}`;
  let mutex = refreshMutexes.get(key);
  if (!mutex) {
    mutex = new AsyncMutex();
    refreshMutexes.set(key, mutex);
  }
  return mutex;
}

/**
 * 解析并按需刷新指定 Provider 的 OAuth Access Token：
 * - 若凭证未过期，直接返回 access；
 * - 若已过期或临近过期且存在 refresh token，在单 provider 互斥锁内执行一次刷新并原子落盘 credentials.json；
 * - 刷新失败时抛出清晰中文提示，引导用户在设置页重新授权。
 */
export async function resolveOAuthAccessToken(opts: {
  dataDir: string;
  providerId: string;
  kind: OfficialOAuthKind;
  oauthResolver?: OAuthAuthResolver;
  signal?: AbortSignal;
  nowMs?: number;
}): Promise<string> {
  const now = opts.nowMs ?? Date.now();
  const initialCreds = await loadCredentials(opts.dataDir);
  const initial = initialCreds.oauth?.[opts.providerId];
  if (!initial || !initial.access) {
    throw new Error(`尚未完成 ${opts.providerId} 的官方账号授权，请先在设置中登录`);
  }
  if (initial.expires > now + REFRESH_MARGIN_MS || !initial.refresh) {
    return initial.access;
  }

  const mutex = getRefreshMutex(opts.dataDir, opts.providerId);
  return mutex.runExclusive(async () => {
    const latestCreds = await loadCredentials(opts.dataDir);
    const current = latestCreds.oauth?.[opts.providerId];
    if (!current || !current.access) {
      throw new Error(`尚未完成 ${opts.providerId} 的官方账号授权，请先在设置中登录`);
    }
    const checkNow = opts.nowMs ?? Date.now();
    if (current.expires > checkNow + REFRESH_MARGIN_MS || !current.refresh) {
      return current.access;
    }

    const oauth = (opts.oauthResolver ?? defaultOAuthAuthResolver)(opts.kind);
    const signal = opts.signal ?? AbortSignal.timeout(30_000);
    let refreshed: OAuthCredential;
    try {
      refreshed = await oauth.refresh(current as OAuthCredential, signal);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `401 ${opts.providerId} 授权令牌续期失败（请重新登录授权）：${detail}`,
      );
    }
    latestCreds.oauth = {
      ...(latestCreds.oauth ?? {}),
      [opts.providerId]: { ...refreshed, type: "oauth" } as StoredOAuthCredential,
    };
    await saveCredentials(opts.dataDir, latestCreds);
    return refreshed.access;
  });
}

export type OAuthSessionStatus =
  | "starting"
  | "awaiting_auth"
  | "exchanging"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface OAuthSessionSnapshot {
  sessionId: string;
  kind: OfficialOAuthKind;
  providerId: string;
  status: OAuthSessionStatus;
  authUrl?: string;
  instructions?: string;
  progressMessage?: string;
  needsManualCode: boolean;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

interface InternalOAuthSession {
  snapshot: OAuthSessionSnapshot;
  abortController: AbortController;
  manualPrompt?: {
    resolve: (input: string) => void;
    reject: (err: Error) => void;
  };
  authUrlReadyWaiters: Array<() => void>;
}

export interface OAuthSessionManagerDeps {
  dataDir: string;
  getConfig: () => PsyberConfig;
  oauthResolver?: OAuthAuthResolver;
  onSettingsUpdated?: () => void;
  now?: () => number;
}

function formatOAuthError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes("EADDRINUSE") || raw.includes("Port 1455 is in use")) {
    return "本地回调端口 1455 已被占用（可能是另一个未完成的登录或 Codex CLI），请关闭冲突进程后重试。";
  }
  if (raw.toLowerCase().includes("cancel") || raw.toLowerCase().includes("abort")) {
    return "已取消授权登录";
  }
  return raw || "官方账号授权失败，请稍后重试";
}

/**
 * 单进程内存态 OAuth 登录会话管理器：
 * - 将 @earendil-works/pi-ai 的交互式 login(interaction) 桥接为 HTTP 轮询 + 可选手动粘贴回调 URL 接口；
 * - 授权成功后原子落盘至 0600 credentials.json，并自动在 config.json 中登记/更新对应 Provider。
 */
export class OAuthSessionManager {
  private readonly sessions = new Map<string, InternalOAuthSession>();
  private readonly nowFn: () => number;
  private readonly oauthResolver: OAuthAuthResolver;

  constructor(private readonly deps: OAuthSessionManagerDeps) {
    this.nowFn = deps.now ?? (() => Date.now());
    this.oauthResolver = deps.oauthResolver ?? defaultOAuthAuthResolver;
  }

  private pruneExpired(): void {
    const cutoff = this.nowFn() - SESSION_TTL_MS;
    for (const [id, entry] of this.sessions.entries()) {
      const st = entry.snapshot.status;
      if (
        (st === "succeeded" || st === "failed" || st === "cancelled") &&
        entry.snapshot.updatedAt < cutoff
      ) {
        this.sessions.delete(id);
      }
    }
  }

  private async ensureDeviceId(): Promise<string> {
    const creds = await loadCredentials(this.deps.dataDir);
    if (creds.oauthDeviceId && UUID_RE.test(creds.oauthDeviceId)) {
      return creds.oauthDeviceId;
    }
    const cfgInstanceId = this.deps.getConfig().instanceId;
    const chosen = UUID_RE.test(cfgInstanceId) ? cfgInstanceId : crypto.randomUUID();
    creds.oauthDeviceId = chosen;
    await saveCredentials(this.deps.dataDir, creds);
    return chosen;
  }

  /**
   * 启动一次官方 OAuth 授权流程；最多等待 waitForAuthUrlMs 让首包直接返回 authUrl。
   */
  async start(opts: {
    kind: OfficialOAuthKind;
    providerId?: string;
    waitForAuthUrlMs?: number;
  }): Promise<OAuthSessionSnapshot> {
    this.pruneExpired();
    const meta = getOfficialOAuthMeta(opts.kind);
    const providerId = opts.providerId?.trim() || meta.defaultProviderId;

    // 若同 providerId（或同为 openai 共享 1455 端口）已有进行中的登录，先安全取消释放端口
    for (const [existingId, existing] of this.sessions.entries()) {
      const isPending =
        existing.snapshot.status === "starting" ||
        existing.snapshot.status === "awaiting_auth" ||
        existing.snapshot.status === "exchanging";
      if (
        isPending &&
        (existing.snapshot.providerId === providerId ||
          (opts.kind === "openai" && existing.snapshot.kind === "openai"))
      ) {
        this.cancel(existingId);
      }
    }

    const deviceId = opts.kind === "openai" ? await this.ensureDeviceId() : undefined;
    const now = this.nowFn();
    const sessionId = crypto.randomUUID();
    const abortController = new AbortController();

    const entry: InternalOAuthSession = {
      snapshot: {
        sessionId,
        kind: opts.kind,
        providerId,
        status: "starting",
        needsManualCode: false,
        createdAt: now,
        updatedAt: now,
      },
      abortController,
      authUrlReadyWaiters: [],
    };
    this.sessions.set(sessionId, entry);

    const notifyWaiters = () => {
      const waiters = entry.authUrlReadyWaiters.splice(0);
      for (const fn of waiters) fn();
    };

    const interaction: ProviderAuthInteraction = {
      signal: abortController.signal,
      notify: (event: AuthEvent) => {
        if (abortController.signal.aborted) return;
        entry.snapshot.updatedAt = this.nowFn();
        if (event.type === "auth_url") {
          entry.snapshot.authUrl = event.url;
          entry.snapshot.instructions = event.instructions;
          if (entry.snapshot.status === "starting") {
            entry.snapshot.status = "awaiting_auth";
          }
          notifyWaiters();
        } else if (event.type === "progress") {
          entry.snapshot.progressMessage = event.message;
          if (event.message.toLowerCase().includes("exchang")) {
            entry.snapshot.status = "exchanging";
          }
        }
      },
      prompt: (prompt: AuthPrompt) => {
        if (abortController.signal.aborted || prompt.signal?.aborted) {
          return Promise.reject(new Error("Login cancelled"));
        }
        return new Promise<string>((resolve, reject) => {
          const cleanup = () => {
            if (entry.manualPrompt?.resolve === onResolve) {
              entry.manualPrompt = undefined;
            }
            entry.snapshot.needsManualCode = false;
            abortController.signal.removeEventListener("abort", onAbort);
            prompt.signal?.removeEventListener("abort", onAbort);
          };
          const onResolve = (val: string) => {
            cleanup();
            resolve(val);
          };
          const onReject = (err: Error) => {
            cleanup();
            reject(err);
          };
          const onAbort = () => onReject(new Error("Login cancelled"));

          entry.manualPrompt = { resolve: onResolve, reject: onReject };
          entry.snapshot.needsManualCode = true;
          entry.snapshot.updatedAt = this.nowFn();
          abortController.signal.addEventListener("abort", onAbort, { once: true });
          prompt.signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    };

    const oauth = this.oauthResolver(opts.kind);
    void (async () => {
      try {
        const credential = await oauth.login(interaction, {
          agentName: "Psyber",
          ...(deviceId ? { getDeviceId: () => deviceId } : {}),
        });
        if (abortController.signal.aborted) {
          entry.snapshot.status = "cancelled";
          entry.snapshot.updatedAt = this.nowFn();
          notifyWaiters();
          return;
        }
        await this.persistSuccess(opts.kind, providerId, credential);
        entry.snapshot.status = "succeeded";
        entry.snapshot.needsManualCode = false;
        entry.snapshot.progressMessage = "授权成功，已安全保存凭证";
        entry.snapshot.updatedAt = this.nowFn();
        notifyWaiters();
      } catch (err) {
        if (abortController.signal.aborted) {
          entry.snapshot.status = "cancelled";
          entry.snapshot.error = "已取消授权登录";
        } else {
          entry.snapshot.status = "failed";
          entry.snapshot.error = formatOAuthError(err);
        }
        entry.snapshot.needsManualCode = false;
        entry.snapshot.updatedAt = this.nowFn();
        notifyWaiters();
      }
    })();

    const waitMs = opts.waitForAuthUrlMs ?? 2000;
    if (!entry.snapshot.authUrl && entry.snapshot.status === "starting" && waitMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs);
        entry.authUrlReadyWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    return { ...entry.snapshot };
  }

  private async persistSuccess(
    kind: OfficialOAuthKind,
    providerId: string,
    credential: OAuthCredential,
  ): Promise<void> {
    const creds = await loadCredentials(this.deps.dataDir);
    creds.oauth = {
      ...(creds.oauth ?? {}),
      [providerId]: { ...credential, type: "oauth" } as StoredOAuthCredential,
    };
    await saveCredentials(this.deps.dataDir, creds);

    const cfg = this.deps.getConfig();
    const meta = getOfficialOAuthMeta(kind);
    const existing = cfg.llm?.providers?.[providerId];
    const nextProvider: LlmProviderConfig = {
      kind,
      authMode: "oauth",
      baseUrl: existing?.baseUrl?.trim() || meta.defaultBaseUrl,
      ...(existing?.models && existing.models.length > 0 ? { models: existing.models } : {}),
      ...(existing?.modelOverrides && Object.keys(existing.modelOverrides).length > 0
        ? { modelOverrides: existing.modelOverrides }
        : {}),
    };
    cfg.llm = {
      providers: {
        ...(cfg.llm?.providers ?? {}),
        [providerId]: nextProvider,
      },
      slots: cfg.llm?.slots ?? {},
      thinking: cfg.llm?.thinking ?? { enabled: true },
      ...(cfg.llm?.contextLimits ? { contextLimits: cfg.llm.contextLimits } : {}),
      ...(cfg.llm?.maxInlineVideoDurationSec !== undefined
        ? { maxInlineVideoDurationSec: cfg.llm.maxInlineVideoDurationSec }
        : {}),
    };
    await saveConfig(this.deps.dataDir, cfg);
    this.deps.onSettingsUpdated?.();
  }

  getSession(sessionId: string): OAuthSessionSnapshot | null {
    this.pruneExpired();
    const entry = this.sessions.get(sessionId);
    return entry ? { ...entry.snapshot } : null;
  }

  submitManualInput(sessionId: string, input: string): { ok: true } | { ok: false; error: string } {
    const entry = this.sessions.get(sessionId);
    if (!entry) return { ok: false, error: "找不到对应的 OAuth 授权会话" };
    if (!entry.manualPrompt) {
      return { ok: false, error: "当前会话不在等待手动回调链接的状态" };
    }
    const trimmed = input.trim();
    if (!trimmed) {
      return { ok: false, error: "回调链接或授权码不能为空" };
    }
    entry.snapshot.status = "exchanging";
    entry.snapshot.progressMessage = "正在交换授权令牌…";
    entry.snapshot.updatedAt = this.nowFn();
    entry.manualPrompt.resolve(trimmed);
    return { ok: true };
  }

  cancel(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    if (!entry) return false;
    if (
      entry.snapshot.status === "starting" ||
      entry.snapshot.status === "awaiting_auth" ||
      entry.snapshot.status === "exchanging"
    ) {
      entry.snapshot.status = "cancelled";
      entry.snapshot.needsManualCode = false;
      entry.snapshot.error = "已取消授权登录";
      entry.snapshot.updatedAt = this.nowFn();
      entry.abortController.abort();
      entry.manualPrompt?.reject(new Error("Login cancelled"));
    }
    return true;
  }

  async disconnect(providerId: string): Promise<{ ok: true; hadOAuth: boolean }> {
    const creds = await loadCredentials(this.deps.dataDir);
    const hadOAuth = Boolean(creds.oauth?.[providerId]);
    if (creds.oauth && creds.oauth[providerId]) {
      delete creds.oauth[providerId];
      await saveCredentials(this.deps.dataDir, creds);
    }
    const cfg = this.deps.getConfig();
    const providerCfg = cfg.llm?.providers?.[providerId];
    if (providerCfg && providerCfg.authMode === "oauth" && creds.apiKeys[providerId]) {
      providerCfg.authMode = "api_key";
      await saveConfig(this.deps.dataDir, cfg);
    }
    this.deps.onSettingsUpdated?.();
    return { ok: true, hadOAuth };
  }

  disposeAll(): void {
    for (const id of this.sessions.keys()) {
      this.cancel(id);
    }
    this.sessions.clear();
  }
}
