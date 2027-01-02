import { redactSecrets } from "../core/redact.ts";
import {
  buildProbeCacheKey,
  CODE_ROUTE_MATRIX,
  ModelProbeCacheStore,
  resolveProviderApi,
  type CapabilitySource,
  type CapabilityStatus,
  type MediaModality,
  type PiAiApiName,
  type ProbeModalityRecord,
  type ProbeVerdict,
} from "./capabilities.ts";
import type {
  ChatMessage,
  ChatModelClient,
  ChatStopReason,
} from "./client.ts";
import {
  classifyProbeError,
  evaluateModalityProbe,
  PROBE_AUDIO_M4A_BASE64,
  PROBE_AUDIO_MP3_BASE64,
  PROBE_AUDIO_WAV_BASE64,
  PROBE_PROMPTS,
  PROBE_RED_PNG_BASE64,
  PROBE_VIDEO_MP4_BASE64,
} from "./probe_fixtures.ts";

export type ProbeTargetModality = "text" | MediaModality;

export interface ProbeCapabilitySummary {
  status: CapabilityStatus;
  source?: CapabilitySource;
  verdict?: ProbeVerdict;
  verifiedFormats?: string[];
  latencyMs?: number;
  detail?: string;
  probedAt?: number;
  cached?: boolean;
}

export interface ProbeCapabilitiesReport {
  text?: ProbeCapabilitySummary;
  image?: ProbeCapabilitySummary;
  audio?: ProbeCapabilitySummary;
  video?: ProbeCapabilitySummary;
}

export interface RunModelProbeOptions {
  providerId: string;
  kind: string;
  modelId: string;
  baseUrl?: string;
  modalities: ProbeTargetModality[];
  force?: boolean;
  probeCache?: ModelProbeCacheStore;
  /** 构建执行探测的客户端；forceImageInput=true 确保即使目录未知也向网关实发测试图 */
  createClient: (opts: { forceImageInput?: boolean }) => ChatModelClient;
  /** 单模态超时（毫秒，默认 12_000） */
  perModalityTimeoutMs?: number;
  nowMs?: () => number;
  signal?: AbortSignal;
}

export interface RunModelProbeResult {
  ok: boolean;
  latencyMs: number;
  error?: string;
  capabilities: ProbeCapabilitiesReport;
}

const DEFAULT_PROBE_TIMEOUT_MS = 12_000;
const PROBE_MAX_TOKENS = 256;
const PROBE_CONCURRENCY = 2;

function normalizeRequestedModalities(raw: ProbeTargetModality[]): ProbeTargetModality[] {
  const valid: ProbeTargetModality[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (item === "text" || item === "image" || item === "audio" || item === "video") {
      if (!seen.has(item)) {
        seen.add(item);
        valid.push(item);
      }
    }
  }
  return valid;
}

async function runSingleProbeCall(opts: {
  client: ChatModelClient;
  messages: ChatMessage[];
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<
  | { ok: true; text: string; stopReason?: ChatStopReason; latencyMs: number }
  | { ok: false; error: string; latencyMs: number }
> {
  const start = Date.now();
  const ac = new AbortController();
  if (opts.signal?.aborted) {
    ac.abort(opts.signal.reason);
  }
  const onExternalAbort = () => ac.abort(opts.signal?.reason);
  opts.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => ac.abort(new Error("probe timeout")), opts.timeoutMs);

  let text = "";
  let stopReason: ChatStopReason | undefined;
  try {
    for await (const chunk of opts.client.stream({
      purpose: "probe",
      systemPrompt: "You are a concise test responder. Follow the instruction directly.",
      messages: opts.messages,
      tools: [],
      maxTokens: PROBE_MAX_TOKENS,
      thinkingLevel: "off",
      signal: ac.signal,
    })) {
      if (chunk.type === "error") {
        return {
          ok: false,
          error: redactSecrets(chunk.message || "模型探测失败").text,
          latencyMs: Date.now() - start,
        };
      }
      if (chunk.type === "text_delta") {
        text += chunk.delta;
      } else if (chunk.type === "usage" && chunk.stopReason) {
        stopReason = chunk.stopReason;
      }
    }
    if (ac.signal.aborted && !text.trim()) {
      return {
        ok: false,
        error: "probe timeout",
        latencyMs: Date.now() - start,
      };
    }
    return {
      ok: true,
      text,
      stopReason,
      latencyMs: Date.now() - start,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message || "模型探测失败" : String(err);
    return {
      ok: false,
      error: redactSecrets(rawMsg).text,
      latencyMs: Date.now() - start,
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onExternalAbort);
  }
}

async function probeAudioModality(opts: {
  api: PiAiApiName;
  client: ChatModelClient;
  timeoutMs: number;
  nowMs: number;
  signal?: AbortSignal;
}): Promise<ProbeModalityRecord> {
  const attempts: Array<{ format: string; mimeType: string; data: string }> =
    opts.api === "openai-completions"
      ? [
          { format: "mp3", mimeType: "audio/mpeg", data: PROBE_AUDIO_MP3_BASE64 },
          { format: "wav", mimeType: "audio/wav", data: PROBE_AUDIO_WAV_BASE64 },
        ]
      : [{ format: "mp3", mimeType: "audio/mpeg", data: PROBE_AUDIO_MP3_BASE64 }];

  const verifiedFormats: string[] = [];
  let totalLatency = 0;
  let lastFail: ProbeModalityRecord | null = null;
  const totalBudgetMs = Math.max(opts.timeoutMs, Math.min(24_000, opts.timeoutMs * 2));
  const deadline = Date.now() + totalBudgetMs;

  for (const attempt of attempts) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 200) break;
    const res = await runSingleProbeCall({
      client: opts.client,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: PROBE_PROMPTS.audio },
            { type: "audio", data: attempt.data, mimeType: attempt.mimeType },
          ],
          timestamp: opts.nowMs,
        },
      ],
      timeoutMs: Math.min(opts.timeoutMs, remainingMs),
      signal: opts.signal,
    });
    totalLatency += res.latencyMs;

    if (!res.ok) {
      const classified = classifyProbeError(res.error);
      lastFail = {
        status: "unsupported",
        verdict: classified.verdict,
        latencyMs: totalLatency,
        detail: classified.detail,
        probedAt: opts.nowMs,
      };
      // 遇到临时网络/限流错误：若尚无已通过格式则直接短路返回；否则保留已验证格式并结束循环
      if (classified.verdict === "transient_error") {
        if (verifiedFormats.length === 0) {
          return lastFail;
        }
        break;
      }
      continue;
    }

    const evalRes = evaluateModalityProbe("audio", res.text, res.stopReason);
    if (evalRes.verdict === "pass") {
      verifiedFormats.push(attempt.format);
      // Google 原生协议原生支持全部白名单格式；openai-completions 需测完 mp3 与 wav 列表后再探一次 m4a
      if (opts.api === "google-generative-ai" || opts.api === "google-vertex") {
        return {
          status: "supported",
          verdict: "pass",
          verifiedFormats: ["mp3", "wav", "m4a", "ogg", "flac", "webm"],
          latencyMs: totalLatency,
          probedAt: opts.nowMs,
        };
      }
      continue;
    }

    lastFail = {
      status: evalRes.status,
      verdict: evalRes.verdict,
      latencyMs: totalLatency,
      ...(evalRes.detail ? { detail: evalRes.detail } : {}),
      probedAt: opts.nowMs,
    };
    if (evalRes.verdict === "inconclusive") {
      if (verifiedFormats.length === 0) {
        return lastFail;
      }
      continue;
    }
  }

  if (verifiedFormats.length > 0) {
    // 测一下 m4a 是否也被该网关透传（失败不影响主通过结果，只是不把 m4a 放进 verifiedFormats）
    const m4aRemainingMs = deadline - Date.now();
    if (m4aRemainingMs >= 1000) {
      const m4aRes = await runSingleProbeCall({
        client: opts.client,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: PROBE_PROMPTS.audio },
              { type: "audio", data: PROBE_AUDIO_M4A_BASE64, mimeType: "audio/mp4" },
            ],
            timestamp: opts.nowMs,
          },
        ],
        timeoutMs: Math.min(opts.timeoutMs, m4aRemainingMs),
        signal: opts.signal,
      });
      totalLatency += m4aRes.latencyMs;
      if (m4aRes.ok && evaluateModalityProbe("audio", m4aRes.text, m4aRes.stopReason).verdict === "pass") {
        verifiedFormats.push("m4a");
      }
    }
    return {
      status: "supported",
      verdict: "pass",
      verifiedFormats,
      latencyMs: totalLatency,
      probedAt: opts.nowMs,
    };
  }

  return (
    lastFail ?? {
      status: "unsupported",
      verdict: "protocol_rejected",
      latencyMs: totalLatency,
      detail: "音频探测未通过",
      probedAt: opts.nowMs,
    }
  );
}

/**
 * Spec 11 §3 分级实测探针执行器：
 * 1. 先跑 text（若在请求列表内），连通失败直接短路返回；
 * 2. 代码路线不支持的模态（CodeRouteMatrix.supported === false）直接返回 code_limit，零网络请求；
 * 3. `force !== true` 且命中 TTL 内缓存的模态直接返回缓存；
 * 4. 其余模态以并发度 2 执行实测，仅将非 transient_error / 非 inconclusive 结果写入 model_probe_cache.json。
 */
export async function runModelCapabilitiesProbe(
  opts: RunModelProbeOptions,
): Promise<RunModelProbeResult> {
  const start = Date.now();
  const nowFn = opts.nowMs ?? (() => Date.now());
  const timeoutMs = opts.perModalityTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const api = resolveProviderApi(opts.kind);
  const requested = normalizeRequestedModalities(opts.modalities);
  const capabilities: ProbeCapabilitiesReport = {};

  if (opts.probeCache) {
    await opts.probeCache.loadFromDisk();
  }
  const cacheKey = buildProbeCacheKey({
    providerId: opts.providerId,
    kind: opts.kind,
    api,
    baseUrl: opts.baseUrl,
    modelId: opts.modelId,
  });

  const toPersist: Partial<Record<ProbeTargetModality, ProbeModalityRecord>> = {};

  // Step 1: text 连通测试（若包含）
  if (requested.includes("text")) {
    const cachedText =
      !opts.force ? opts.probeCache?.getFreshRecord(cacheKey, "text", nowFn()) : undefined;
    if (cachedText) {
      capabilities.text = {
        status: cachedText.status,
        source: "probe",
        verdict: cachedText.verdict,
        latencyMs: cachedText.latencyMs,
        ...(cachedText.detail ? { detail: cachedText.detail } : {}),
        probedAt: cachedText.probedAt,
        cached: true,
      };
    } else {
      const client = opts.createClient({});
      const res = await runSingleProbeCall({
        client,
        messages: [{ role: "user", content: PROBE_PROMPTS.text, timestamp: nowFn() }],
        timeoutMs,
        signal: opts.signal,
      });
      const ts = nowFn();
      if (!res.ok) {
        capabilities.text = {
          status: "unsupported",
          source: "probe",
          verdict: classifyProbeError(res.error).verdict,
          latencyMs: res.latencyMs,
          detail: res.error,
          probedAt: ts,
        };
        return {
          ok: false,
          latencyMs: Date.now() - start,
          error: res.error,
          capabilities,
        };
      }
      const evalRes = evaluateModalityProbe("text", res.text, res.stopReason);
      const rec: ProbeModalityRecord = {
        status: evalRes.status,
        verdict: evalRes.verdict,
        latencyMs: res.latencyMs,
        ...(evalRes.detail ? { detail: evalRes.detail } : {}),
        probedAt: ts,
      };
      capabilities.text = {
        status: rec.status,
        source: "probe",
        verdict: rec.verdict,
        latencyMs: rec.latencyMs,
        ...(rec.detail ? { detail: rec.detail } : {}),
        probedAt: rec.probedAt,
      };
      toPersist.text = rec;
      if (evalRes.status !== "supported") {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          error: evalRes.detail ?? "文本连通探测未返回有效内容",
          capabilities,
        };
      }
    }
  }

  // Step 2: 过滤出待测多模态项（code_limit 与有效缓存直接就地返回）
  const mediaQueue: MediaModality[] = [];
  for (const mod of requested) {
    if (mod === "text") continue;
    const codeSpec = CODE_ROUTE_MATRIX[api][mod];
    if (!codeSpec.supported) {
      capabilities[mod] = {
        status: "unsupported",
        source: "code_limit",
        ...(codeSpec.unsupportedReason ? { detail: codeSpec.unsupportedReason } : {}),
      };
      continue;
    }
    const cached = !opts.force ? opts.probeCache?.getFreshRecord(cacheKey, mod, nowFn()) : undefined;
    if (cached) {
      capabilities[mod] = {
        status: cached.status,
        source: "probe",
        verdict: cached.verdict,
        ...(cached.verifiedFormats ? { verifiedFormats: cached.verifiedFormats } : {}),
        latencyMs: cached.latencyMs,
        ...(cached.detail ? { detail: cached.detail } : {}),
        probedAt: cached.probedAt,
        cached: true,
      };
      continue;
    }
    mediaQueue.push(mod);
  }

  // Step 3: 并发度 2 执行多模态实测
  const runOneMedia = async (mod: MediaModality): Promise<void> => {
    const ts = nowFn();
    if (mod === "audio") {
      const client = opts.createClient({});
      const rec = await probeAudioModality({
        api,
        client,
        timeoutMs,
        nowMs: ts,
        signal: opts.signal,
      });
      toPersist.audio = rec;
      capabilities.audio = {
        status: rec.status,
        source: "probe",
        verdict: rec.verdict,
        ...(rec.verifiedFormats ? { verifiedFormats: rec.verifiedFormats } : {}),
        latencyMs: rec.latencyMs,
        ...(rec.detail ? { detail: rec.detail } : {}),
        probedAt: rec.probedAt,
      };
      return;
    }

    if (mod === "image") {
      const client = opts.createClient({ forceImageInput: true });
      const res = await runSingleProbeCall({
        client,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: PROBE_PROMPTS.image },
              { type: "image", data: PROBE_RED_PNG_BASE64, mimeType: "image/png" },
            ],
            timestamp: ts,
          },
        ],
        timeoutMs,
        signal: opts.signal,
      });
      let rec: ProbeModalityRecord;
      if (!res.ok) {
        const classified = classifyProbeError(res.error);
        rec = {
          status: "unsupported",
          verdict: classified.verdict,
          latencyMs: res.latencyMs,
          detail: classified.detail,
          probedAt: ts,
        };
      } else {
        const evalRes = evaluateModalityProbe("image", res.text, res.stopReason);
        rec = {
          status: evalRes.status,
          verdict: evalRes.verdict,
          latencyMs: res.latencyMs,
          ...(evalRes.detail ? { detail: evalRes.detail } : {}),
          probedAt: ts,
        };
      }
      toPersist.image = rec;
      capabilities.image = {
        status: rec.status,
        source: "probe",
        verdict: rec.verdict,
        latencyMs: rec.latencyMs,
        ...(rec.detail ? { detail: rec.detail } : {}),
        probedAt: rec.probedAt,
      };
      return;
    }

    if (mod === "video") {
      const client = opts.createClient({});
      const res = await runSingleProbeCall({
        client,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: PROBE_PROMPTS.video },
              { type: "video", data: PROBE_VIDEO_MP4_BASE64, mimeType: "video/mp4" },
            ],
            timestamp: ts,
          },
        ],
        timeoutMs,
        signal: opts.signal,
      });
      let rec: ProbeModalityRecord;
      if (!res.ok) {
        const classified = classifyProbeError(res.error);
        rec = {
          status: "unsupported",
          verdict: classified.verdict,
          latencyMs: res.latencyMs,
          detail: classified.detail,
          probedAt: ts,
        };
      } else {
        const evalRes = evaluateModalityProbe("video", res.text, res.stopReason);
        rec = {
          status: evalRes.status,
          verdict: evalRes.verdict,
          ...(evalRes.verdict === "pass" ? { verifiedFormats: ["mp4"] } : {}),
          latencyMs: res.latencyMs,
          ...(evalRes.detail ? { detail: evalRes.detail } : {}),
          probedAt: ts,
        };
      }
      toPersist.video = rec;
      capabilities.video = {
        status: rec.status,
        source: "probe",
        verdict: rec.verdict,
        ...(rec.verifiedFormats ? { verifiedFormats: rec.verifiedFormats } : {}),
        latencyMs: rec.latencyMs,
        ...(rec.detail ? { detail: rec.detail } : {}),
        probedAt: rec.probedAt,
      };
    }
  };

  // 有界并发池（concurrency = 2）
  let cursor = 0;
  const workerCount = Math.min(PROBE_CONCURRENCY, mediaQueue.length);
  const workers: Promise<void>[] = [];
  for (let w = 0; w < workerCount; w++) {
    workers.push(
      (async () => {
        while (cursor < mediaQueue.length) {
          const idx = cursor++;
          const mod = mediaQueue[idx];
          if (mod) await runOneMedia(mod);
        }
      })(),
    );
  }
  await Promise.all(workers);

  if (opts.probeCache && Object.keys(toPersist).length > 0) {
    await opts.probeCache.saveResults({
      key: cacheKey,
      providerId: opts.providerId,
      modelId: opts.modelId,
      api,
      baseUrl: opts.baseUrl,
      results: toPersist,
      nowMs: nowFn(),
    });
  }

  return {
    ok: true,
    latencyMs: Date.now() - start,
    capabilities,
  };
}
