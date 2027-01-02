import type { Clock } from "../core/clock.ts";
import {
  DEFAULT_NOTIFICATIONS_CONFIG,
  type PsyberConfig,
} from "../core/config.ts";
import { noopLogger, sanitizeLogError, type RuntimeLogger } from "../core/logger.ts";
import type { TelemetryStore } from "../core/telemetry.ts";

export interface NotificationPayload {
  kind: "wake" | "door_updated" | "approval_required" | "ask_user_required" | "hub_note" | "test";
  title: string;
  body: string;
  turnId?: string;
}

export interface NotificationDispatchResult {
  suppressedReason?: "foreground_active" | "sleep_window" | "user_undisturbed" | "no_channels";
  sentChannels: string[];
  failedChannels: string[];
}

export interface NotificationHubDeps {
  clock: Clock;
  getConfig: () => PsyberConfig;
  hasActiveForegroundClient: () => boolean;
  /** 注入睡眠窗判定回调，严格维持 notifications/ 仅依赖 core/（不反向导入 mood/） */
  isInSleepWindow?: () => boolean;
  /** 可选凭证解析器：按 credentialKey 从 credentials.json 读取通道密钥 */
  getCredential?: (key: string) => Promise<string | null>;
  /** 可注入桌面通知发送器，测试环境 100% 离线模拟 */
  desktopSender?: (payload: NotificationPayload) => Promise<void>;
  /** 可注入 fetch 实现，测试环境 100% 离线阻断外网 */
  fetchImpl?: typeof fetch;
  /** 可选结构化运行日志器（缺省 No-op） */
  logger?: RuntimeLogger;
  /** 可选派生统计存储（记录 notification 投递与抑制原因） */
  telemetry?: TelemetryStore;
}

const CHANNEL_TIMEOUT_MS = 5000;

/** 严格转义 AppleScript 双引号字符串（反斜杠、双引号与换行），防止脚本注入 */
function escapeAppleScriptString(input: string): string {
  return input
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, " ");
}

async function defaultDesktopNotify(payload: NotificationPayload): Promise<void> {
  if (process.platform === "darwin") {
    const safeTitle = escapeAppleScriptString(payload.title);
    const safeBody = escapeAppleScriptString(payload.body);
    const proc = Bun.spawn([
      "osascript",
      "-e",
      `display notification "${safeBody}" with title "${safeTitle}"`,
    ]);
    await proc.exited;
  } else if (process.platform === "linux") {
    const proc = Bun.spawn(["notify-send", payload.title, payload.body]);
    await proc.exited;
  }
}

async function runWithTimeout<T>(fn: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 离线通知中心（desktop + webhook + bark + ntfy），带前台抑制、睡眠窗与勿扰抑制及 5s 超时隔离。
 */
export class NotificationHub {
  constructor(private readonly deps: NotificationHubDeps) {}

  async notify(
    payload: NotificationPayload,
    opts?: {
      bypassSuppression?: boolean;
      bypassSleepWindow?: boolean;
      channels?: readonly string[];
    },
  ): Promise<NotificationDispatchResult> {
    const cfg = this.deps.getConfig();
    const logger = this.deps.logger ?? noopLogger;
    const telemetry = this.deps.telemetry;
    if (!opts?.bypassSuppression) {
      if (this.deps.hasActiveForegroundClient()) {
        logger.info("notify", "notify.suppressed", "离线通知因前台在线被抑制", {
          code: "foreground_active",
          turnId: payload.turnId,
          meta: { kind: payload.kind, suppressedReason: "foreground_active" },
        });
        telemetry?.recordRuntimeEvent({
          category: "notification",
          name: payload.kind,
          status: "suppressed",
          turnId: payload.turnId,
          code: "foreground_active",
          metrics: { sentChannels: [], failedChannels: [], suppressedReason: "foreground_active" },
        });
        return { suppressedReason: "foreground_active", sentChannels: [], failedChannels: [] };
      }

      if ((payload.kind === "wake" || payload.kind === "hub_note") && cfg.userStatus?.undisturbed) {
        logger.info("notify", "notify.suppressed", "离线通知因用户勿扰模式被抑制", {
          code: "user_undisturbed",
          turnId: payload.turnId,
          meta: { kind: payload.kind, suppressedReason: "user_undisturbed" },
        });
        telemetry?.recordRuntimeEvent({
          category: "notification",
          name: payload.kind,
          status: "suppressed",
          turnId: payload.turnId,
          code: "user_undisturbed",
          metrics: { sentChannels: [], failedChannels: [], suppressedReason: "user_undisturbed" },
        });
        return { suppressedReason: "user_undisturbed", sentChannels: [], failedChannels: [] };
      }

      if (
        (payload.kind === "wake" || payload.kind === "hub_note") &&
        !opts?.bypassSleepWindow &&
        this.deps.isInSleepWindow?.()
      ) {
        logger.info("notify", "notify.suppressed", "离线通知因睡眠静默窗被抑制", {
          code: "sleep_window",
          turnId: payload.turnId,
          meta: { kind: payload.kind, suppressedReason: "sleep_window" },
        });
        telemetry?.recordRuntimeEvent({
          category: "notification",
          name: payload.kind,
          status: "suppressed",
          turnId: payload.turnId,
          code: "sleep_window",
          metrics: { sentChannels: [], failedChannels: [], suppressedReason: "sleep_window" },
        });
        return { suppressedReason: "sleep_window", sentChannels: [], failedChannels: [] };
      }
    }

    const notifCfg = cfg.notifications ?? DEFAULT_NOTIFICATIONS_CONFIG;
    const tasks: Array<{ channel: string; run: () => Promise<void> }> = [];
    const fetchFn = this.deps.fetchImpl ?? fetch;

    // macOS 桌面通知已由客户端 App 原生 UNUserNotificationCenter 接管，不再从服务端调用 osascript（脚本编辑器）
    if (notifCfg.desktop?.enabled && (this.deps.desktopSender || process.platform === "linux")) {
      const sender = this.deps.desktopSender ?? defaultDesktopNotify;
      tasks.push({
        channel: "desktop",
        run: () => sender(payload),
      });
    }

    if (notifCfg.webhook?.enabled && notifCfg.webhook.url) {
      const webhook = notifCfg.webhook;
      tasks.push({
        channel: "webhook",
        run: async () => {
          const headers: Record<string, string> = {
            ...(webhook.headers ?? {}),
            "content-type": "application/json",
          };
          if (webhook.credentialKey && this.deps.getCredential) {
            const secret = await this.deps.getCredential(webhook.credentialKey);
            if (secret) {
              headers.authorization = `Bearer ${secret}`;
            }
          }
          const res = await fetchFn(webhook.url, {
            method: "POST",
            headers,
            body: JSON.stringify({
              ...payload,
              timestamp: this.deps.clock.now(),
            }),
            signal: AbortSignal.timeout(CHANNEL_TIMEOUT_MS),
          });
          if (!res.ok) {
            throw new Error(`Webhook HTTP ${res.status}`);
          }
        },
      });
    }

    if (notifCfg.bark?.enabled) {
      const bark = notifCfg.bark;
      tasks.push({
        channel: "bark",
        run: async () => {
          const keyName = bark.deviceKeyRef?.trim() || "bark_device_key";
          const deviceKey = this.deps.getCredential ? await this.deps.getCredential(keyName) : null;
          if (!deviceKey) {
            throw new Error("Bark deviceKey 未配置");
          }
          const rawBase = bark.serverUrl?.trim() || "https://api.day.app";
          const base = rawBase.endsWith("/") ? rawBase.slice(0, -1) : rawBase;
          const res = await fetchFn(`${base}/push`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              device_key: deviceKey,
              title: payload.title,
              body: payload.body,
              group: bark.group?.trim() || "Psyber",
              url: "psyber://open",
            }),
            signal: AbortSignal.timeout(CHANNEL_TIMEOUT_MS),
          });
          if (!res.ok) {
            throw new Error(`Bark HTTP ${res.status}`);
          }
        },
      });
    }

    if (notifCfg.ntfy?.enabled && notifCfg.ntfy.topic?.trim()) {
      const ntfy = notifCfg.ntfy;
      tasks.push({
        channel: "ntfy",
        run: async () => {
          const rawBase = ntfy.serverUrl?.trim() || "https://ntfy.sh";
          const base = rawBase.endsWith("/") ? rawBase.slice(0, -1) : rawBase;
          const headers: Record<string, string> = {
            "content-type": "application/json",
          };
          if (ntfy.credentialKey && this.deps.getCredential) {
            const token = await this.deps.getCredential(ntfy.credentialKey);
            if (token) {
              headers.authorization = `Bearer ${token}`;
            }
          }
          const res = await fetchFn(base, {
            method: "POST",
            headers,
            body: JSON.stringify({
              topic: ntfy.topic.trim(),
              title: payload.title,
              message: payload.body,
            }),
            signal: AbortSignal.timeout(CHANNEL_TIMEOUT_MS),
          });
          if (!res.ok) {
            throw new Error(`ntfy HTTP ${res.status}`);
          }
        },
      });
    }

    const filteredTasks =
      opts?.channels && opts.channels.length > 0
        ? tasks.filter((t) => opts.channels!.includes(t.channel))
        : opts?.channels
          ? []
          : tasks;

    if (filteredTasks.length === 0) {
      logger.info("notify", "notify.suppressed", "离线通知未发送（无可用投递通道）", {
        code: "no_channels",
        turnId: payload.turnId,
        meta: { kind: payload.kind, suppressedReason: "no_channels" },
      });
      telemetry?.recordRuntimeEvent({
        category: "notification",
        name: payload.kind,
        status: "suppressed",
        turnId: payload.turnId,
        code: "no_channels",
        metrics: { sentChannels: [], failedChannels: [], suppressedReason: "no_channels" },
      });
      return { suppressedReason: "no_channels", sentChannels: [], failedChannels: [] };
    }

    const dispatchStartMs = this.deps.clock.now();
    const settled = await Promise.allSettled(
      filteredTasks.map((t) => runWithTimeout(t.run, CHANNEL_TIMEOUT_MS)),
    );

    const sentChannels: string[] = [];
    const failedChannels: string[] = [];
    const failedDetails: Array<{ channel: string; error: ReturnType<typeof sanitizeLogError> }> = [];
    settled.forEach((res, idx) => {
      const ch = filteredTasks[idx]!.channel;
      if (res.status === "fulfilled") {
        sentChannels.push(ch);
      } else {
        failedChannels.push(ch);
        failedDetails.push({ channel: ch, error: sanitizeLogError(res.reason) });
      }
    });

    if (failedChannels.length > 0) {
      logger.warn("notify", "notify.failed", "部分或全部离线通知通道投递失败", {
        code: failedDetails[0]?.error.code ?? "CHANNEL_ERROR",
        turnId: payload.turnId,
        meta: {
          kind: payload.kind,
          sentChannels,
          failedChannels,
          errors: failedDetails,
        },
      });
    }

    telemetry?.recordRuntimeEvent({
      category: "notification",
      name: payload.kind,
      status: failedChannels.length > 0 ? (sentChannels.length > 0 ? "degraded" : "failed") : "ok",
      durationMs: Math.max(0, this.deps.clock.now() - dispatchStartMs),
      turnId: payload.turnId,
      code: failedChannels.length > 0 ? (failedDetails[0]?.error.code ?? "CHANNEL_ERROR") : undefined,
      metrics: {
        sentChannels,
        failedChannels,
        suppressedReason: null,
      },
    });

    return { sentChannels, failedChannels };
  }
}
