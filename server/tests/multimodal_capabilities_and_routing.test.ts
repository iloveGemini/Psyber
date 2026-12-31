import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { hashBearerToken } from "../src/api/pairing.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { DEFAULT_CIRCADIAN_CONFIG, type PsyberConfig } from "../src/core/config.ts";
import { saveCredentials } from "../src/core/credentials.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import {
  buildProbeCacheKey,
  capabilitiesToPiAiInput,
  CODE_ROUTE_MATRIX,
  GOOGLE_MAX_INLINE_RAW_BYTES,
  isModalityDirectAllowed,
  ModelProbeCacheStore,
  resolveModelCapabilities,
} from "../src/llm/capabilities.ts";
import { ModelCatalogService } from "../src/llm/catalog.ts";
import {
  injectMediaPartsIntoPayload,
  prepareMediaWireMessages,
} from "../src/llm/media_wire.ts";
import { DynamicMediaDigestClient } from "../src/llm/media_digest.ts";
import {
  computeVideoCompressPasses,
  executeModalityRoute,
  MAX_INLINE_VIDEO_DURATION_SEC,
  parseFfmpegDurationSec,
  planModalityRoute,
  resolveMaxInlineVideoDurationSec,
} from "../src/llm/modality_router.ts";
import {
  evaluateAudioProbe,
  evaluateImageProbe,
  evaluateVideoProbe,
  PROBE_VIDEO_MP4_BASE64,
} from "../src/llm/probe_fixtures.ts";
import { runModelCapabilitiesProbe } from "../src/llm/probe.ts";
import {
  buildPiAiChatClient,
  DynamicChatModel,
  resolveForegroundProxySlot,
  stripUnsupportedMediaBlocks,
} from "../src/llm/router.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeBaseConfig(): PsyberConfig {
  return {
    instanceId: "inst-spec11-test",
    timezone: "Asia/Shanghai",
    door: { state: "open", note: null, updatedAt: 0 },
    auth: { devices: [] },
    circadian: { ...DEFAULT_CIRCADIAN_CONFIG },
  };
}

describe("Spec 11 · 多模态三层能力模型、分级探针、统一分流与原生视频双路线", () => {
  test("1) 三层优先级裁决严格单调：code_limit > override > probe > catalog > heuristic", async () => {
    const dir = await makeTempDir("psyber-spec11-caps-");
    try {
      const catalog = new ModelCatalogService();
      const probeCache = new ModelProbeCacheStore(dir);
      const now = 1_765_000_000_000;

      // (a) code_limit 硬拦截高于 override：anthropic 即使 override 写 ["text", "image", "audio", "video"]，audio/video 仍为 code_limit
      const antCaps = resolveModelCapabilities({
        providerId: "ant",
        kind: "anthropic",
        modelId: "claude-sonnet-4-5",
        override: { inputModalities: ["text", "image", "audio", "video"] },
        catalog,
        probeCache,
        nowMs: now,
      });
      expect(antCaps.image).toMatchObject({ status: "supported", source: "override" });
      expect(antCaps.audio).toMatchObject({ status: "unsupported", source: "code_limit" });
      expect(antCaps.video).toMatchObject({ status: "unsupported", source: "code_limit" });

      // (b) probe 结果高于 catalog：对 openai-compat 下的 gpt-4o（catalog 标了 audio），若探针实测 silently_dropped 则判 unsupported
      const orKey = buildProbeCacheKey({
        providerId: "relay",
        kind: "openai-compat",
        baseUrl: "https://relay.example.test/v1",
        modelId: "gpt-4o",
      });
      await probeCache.saveResults({
        key: orKey,
        providerId: "relay",
        modelId: "gpt-4o",
        api: "openai-completions",
        baseUrl: "https://relay.example.test/v1",
        nowMs: now,
        results: {
          audio: {
            status: "unsupported",
            verdict: "silently_dropped",
            latencyMs: 320,
            detail: "网关静默吞掉音频",
            probedAt: now,
          },
        },
      });
      const probedCaps = resolveModelCapabilities({
        providerId: "relay",
        kind: "openai-compat",
        baseUrl: "https://relay.example.test/v1",
        modelId: "gpt-4o",
        catalog,
        probeCache,
        nowMs: now + 1000,
      });
      expect(probedCaps.audio.status).toBe("unsupported");
      expect(probedCaps.audio.source).toBe("probe");
      expect(probedCaps.audio.verdict).toBe("silently_dropped");

      // (c) override 高于 probe（在 code_limit 允许范围内）
      const overriddenCaps = resolveModelCapabilities({
        providerId: "relay",
        kind: "openai-compat",
        baseUrl: "https://relay.example.test/v1",
        modelId: "gpt-4o",
        override: { inputModalities: ["text", "image", "audio"] },
        catalog,
        probeCache,
        nowMs: now + 1000,
      });
      expect(overriddenCaps.audio).toMatchObject({ status: "supported", source: "override" });

      // (d) 未知自定义模型：image/audio 均返回 unknown（仅受 code_limit 限制的 video 为 code_limit），
      // 且 unknown 默认规则：image 允许直传，audio/video 不允许直传
      const unknownCaps = resolveModelCapabilities({
        providerId: "relay",
        kind: "openai-compat",
        baseUrl: "https://relay.example.test/v1",
        modelId: "my-private-llm-v1",
        override: { contextWindow: 65_536 }, // 仅覆写窗口不应污染 inputModalities
        catalog,
        probeCache,
        nowMs: now,
      });
      expect(unknownCaps.image).toMatchObject({ status: "unknown", source: "heuristic" });
      expect(unknownCaps.audio).toMatchObject({ status: "unknown", source: "heuristic" });
      expect(unknownCaps.video).toMatchObject({ status: "unsupported", source: "code_limit" });
      expect(isModalityDirectAllowed("image", unknownCaps.image)).toBe(true);
      expect(isModalityDirectAllowed("audio", unknownCaps.audio)).toBe(false);
      expect(isModalityDirectAllowed("video", unknownCaps.video)).toBe(false);
      expect(capabilitiesToPiAiInput(unknownCaps)).toEqual(["text", "image"]);

      // (e) 目录明确标注纯文本（deepseek-chat）：image 为 unsupported，Model.input 为 ["text"]
      const dsCaps = resolveModelCapabilities({
        providerId: "relay",
        kind: "openai-compat",
        baseUrl: "https://relay.example.test/v1",
        modelId: "deepseek-chat",
        catalog,
        probeCache,
        nowMs: now,
      });
      expect(dsCaps.image).toMatchObject({ status: "unsupported", source: "catalog" });
      expect(capabilitiesToPiAiInput(dsCaps)).toEqual(["text"]);
      expect(isModalityDirectAllowed("image", dsCaps.image)).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("2) 探针语义校验与防误杀缓存：silently_dropped / transient_error / inconclusive / force 缓存命中 / 视频顺序校验", async () => {
    // 语义校验器单测
    expect(evaluateImageProbe("Red").verdict).toBe("pass");
    expect(evaluateImageProbe("我看不到图片，无法判断颜色").verdict).toBe("silently_dropped");
    expect(evaluateImageProbe("blue").verdict).toBe("silently_dropped");
    expect(evaluateImageProbe("", "length").verdict).toBe("inconclusive");

    expect(evaluateAudioProbe("7").verdict).toBe("pass");
    expect(evaluateAudioProbe("seven").verdict).toBe("pass");
    expect(evaluateAudioProbe("无法播放音频，听不到声音").verdict).toBe("silently_dropped");
    expect(evaluateAudioProbe("", "length").verdict).toBe("inconclusive");

    // 视频探针必须按序识别 red -> blue，单帧答 red 或倒序 blue -> red 必须拦截
    expect(evaluateVideoProbe("red -> blue").verdict).toBe("pass");
    expect(evaluateVideoProbe("红色变成蓝色").verdict).toBe("pass");
    expect(evaluateVideoProbe("red").verdict).toBe("silently_dropped");
    expect(evaluateVideoProbe("blue -> red").verdict).toBe("silently_dropped");

    const dir = await makeTempDir("psyber-spec11-probe-");
    try {
      const probeCache = new ModelProbeCacheStore(dir);
      const now = 1_765_000_000_000;
      let callCount = 0;

      // Case A: 中转站 HTTP 200 但静默吞图、audio 报 429 transient_error -> image 写负缓存，audio 绝不写负缓存
      const resA = await runModelCapabilitiesProbe({
        providerId: "relay",
        kind: "openai-compat",
        modelId: "custom-model",
        baseUrl: "https://relay.example.test/v1",
        modalities: ["text", "image", "audio", "video"],
        probeCache,
        nowMs: () => now,
        createClient: () => {
          const mock = new MockChatModel();
          mock.queueStream((req) => {
            callCount += 1;
            const userMsg = req.messages[0]!;
            if (userMsg.role === "user" && typeof userMsg.content === "string") {
              return [
                { type: "text_delta", delta: "PONG" },
                { type: "usage", inputTokens: 5, outputTokens: 2, totalTokens: 7, stopReason: "stop" },
              ];
            }
            const parts = userMsg.role === "user" && Array.isArray(userMsg.content) ? userMsg.content : [];
            if (parts.some((p) => p.type === "image")) {
              return [
                { type: "text_delta", delta: "I cannot see any image." },
                { type: "usage", inputTokens: 5, outputTokens: 8, totalTokens: 13, stopReason: "stop" },
              ];
            }
            // 音频遇到 429 临时错误
            return [{ type: "error", code: "RATE_LIMITED", message: "429 too many requests", retryable: true }];
          });
          return mock;
        },
      });

      expect(resA.ok).toBe(true);
      expect(resA.capabilities.text?.status).toBe("supported");
      expect(resA.capabilities.image?.verdict).toBe("silently_dropped");
      expect(resA.capabilities.image?.status).toBe("unsupported");
      expect(resA.capabilities.audio?.verdict).toBe("transient_error");
      expect(resA.capabilities.video?.source).toBe("code_limit"); // 未发网络请求
      expect(callCount).toBe(3); // text + image + audio(1st attempt short-circuits on transient_error)

      // 验证缓存：image 命中负缓存，audio 未写入负缓存
      const key = buildProbeCacheKey({
        providerId: "relay",
        kind: "openai-compat",
        baseUrl: "https://relay.example.test/v1",
        modelId: "custom-model",
      });
      expect(probeCache.getFreshRecord(key, "image", now + 100)?.verdict).toBe("silently_dropped");
      expect(probeCache.getFreshRecord(key, "audio", now + 100)).toBeUndefined();

      // Case B: force: false 复测 text + image，必须命中缓存零网络请求
      const beforeCachedCalls = callCount;
      const resB = await runModelCapabilitiesProbe({
        providerId: "relay",
        kind: "openai-compat",
        modelId: "custom-model",
        baseUrl: "https://relay.example.test/v1",
        modalities: ["text", "image"],
        force: false,
        probeCache,
        nowMs: () => now + 500,
        createClient: () => {
          callCount += 100;
          return new MockChatModel();
        },
      });
      expect(resB.ok).toBe(true);
      expect(resB.capabilities.image?.cached).toBe(true);
      expect(callCount).toBe(beforeCachedCalls);

      // Case C: inconclusive（空回复 + length 截断）同样不写负缓存
      const resC = await runModelCapabilitiesProbe({
        providerId: "relay",
        kind: "openai-compat",
        modelId: "reasoning-model",
        baseUrl: "https://relay.example.test/v1",
        modalities: ["image"],
        probeCache,
        nowMs: () => now,
        createClient: () => {
          const mock = new MockChatModel();
          mock.queueStream(() => [
            { type: "thinking_delta", delta: "let me think..." },
            { type: "usage", inputTokens: 10, outputTokens: 256, totalTokens: 266, stopReason: "length" },
          ]);
          return mock;
        },
      });
      expect(resC.capabilities.image?.verdict).toBe("inconclusive");
      const rKey = buildProbeCacheKey({
        providerId: "relay",
        kind: "openai-compat",
        baseUrl: "https://relay.example.test/v1",
        modelId: "reasoning-model",
      });
      expect(probeCache.getFreshRecord(rKey, "image", now + 100)).toBeUndefined();

      // Case D: Google 协议原生视频探针实测通过
      const resVid = await runModelCapabilitiesProbe({
        providerId: "g",
        kind: "google",
        modelId: "gemini-2.5-flash",
        modalities: ["video"],
        probeCache,
        nowMs: () => now,
        createClient: () => {
          const mock = new MockChatModel();
          mock.queueStream((req) => {
            const firstUser = req.messages[0];
            const hasVideo =
              firstUser?.role === "user" &&
              Array.isArray(firstUser.content) &&
              firstUser.content.some((p) => p.type === "video" && p.data === PROBE_VIDEO_MP4_BASE64);
            return [
              { type: "text_delta", delta: hasVideo ? "RED -> BLUE" : "no video" },
              { type: "usage", inputTokens: 20, outputTokens: 5, totalTokens: 25, stopReason: "stop" },
            ];
          });
          return mock;
        },
      });
      expect(resVid.capabilities.video?.status).toBe("supported");
      expect(resVid.capabilities.video?.verdict).toBe("pass");
      expect(resVid.capabilities.video?.verifiedFormats).toEqual(["mp4"]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("3) planModalityRoute 与 executeModalityRoute 矩阵：纯文本降级、unknown 默认、无 ffmpeg 不硬发、视频 direct vs decompose", async () => {
    const catalog = new ModelCatalogService();
    const textOnlyChat = resolveModelCapabilities({
      providerId: "ds",
      kind: "openai-compat",
      baseUrl: "https://ds.example.test/v1",
      modelId: "deepseek-chat",
      catalog,
    });
    const geminiDigest = resolveModelCapabilities({
      providerId: "g",
      kind: "google",
      modelId: "gemini-2.5-flash",
      catalog,
    });
    const unknownCustom = resolveModelCapabilities({
      providerId: "relay",
      kind: "openai-compat",
      baseUrl: "https://relay.example.test/v1",
      modelId: "mystery-llm",
      catalog,
    });

    // (a) 纯文本主模型 + 多模态摘要 -> 图片与音频双双走 sync_digest
    expect(
      planModalityRoute({
        modality: "image",
        mimeType: "image/png",
        chatCapabilities: textOnlyChat,
        syncProxyCapabilities: geminiDigest,
        explicitDigestCapabilities: geminiDigest,
      }).mode,
    ).toBe("sync_digest");
    expect(
      planModalityRoute({
        modality: "audio",
        mimeType: "audio/mp4",
        chatCapabilities: textOnlyChat,
        syncProxyCapabilities: geminiDigest,
        explicitDigestCapabilities: geminiDigest,
      }).mode,
    ).toBe("sync_digest");

    // (b) unknown 时：图片直传、音频走摘要、视频走 decompose
    expect(
      planModalityRoute({
        modality: "image",
        mimeType: "image/jpeg",
        chatCapabilities: unknownCustom,
        syncProxyCapabilities: geminiDigest,
      }).mode,
    ).toBe("direct");
    expect(
      planModalityRoute({
        modality: "audio",
        mimeType: "audio/mp3",
        chatCapabilities: unknownCustom,
        syncProxyCapabilities: geminiDigest,
      }).mode,
    ).toBe("sync_digest");
    expect(
      planModalityRoute({
        modality: "video",
        mimeType: "video/mp4",
        hasKeyframes: true,
        chatCapabilities: unknownCustom,
        syncProxyCapabilities: geminiDigest,
      }).mode,
    ).toBe("decompose");

    // (c) verifiedFormats 仅含 ["wav", "mp3"]，遇到 m4a：无 ffmpeg 时绝不硬发，降级 sync_digest；有 ffmpeg 时转码 wav 直传
    const wavOnlyRelay = {
      ...unknownCustom,
      audio: {
        status: "supported" as const,
        source: "probe" as const,
        verifiedFormats: ["wav", "mp3"],
      },
    };
    expect(
      planModalityRoute({
        modality: "audio",
        mimeType: "audio/mp4",
        chatCapabilities: wavOnlyRelay,
        syncProxyCapabilities: geminiDigest,
        canTranscodeAudio: false,
      }).mode,
    ).toBe("sync_digest");
    const withFfmpegPlan = planModalityRoute({
      modality: "audio",
      mimeType: "audio/mp4",
      chatCapabilities: wavOnlyRelay,
      syncProxyCapabilities: geminiDigest,
      canTranscodeAudio: true,
    });
    expect(withFfmpegPlan.mode).toBe("direct");
    expect(withFfmpegPlan.transcodeAudioTo).toBe("wav");

    // 执行层：转码器失败时不硬发，自动安全回退到 sync_digest
    const failedTranscodeRes = await executeModalityRoute(
      {
        modality: "audio",
        mediaHash: "b".repeat(64),
        mimeType: "audio/mp4",
        bytes: new Uint8Array([1, 2, 3]),
        durationSec: 5,
      },
      {
        chatCapabilities: wavOnlyRelay,
        syncProxyCapabilities: geminiDigest,
        canTranscodeAudio: true,
        transcodeAudio: async () => null,
        summaryHandlers: {
          summarizeAudio: async () => "转码失败后由摘要代理解析的吉他声。",
        },
        promptsDir: PROMPTS_DIR,
      },
    );
    expect(failedTranscodeRes.mode).toBe("sync_digest");
    expect(failedTranscodeRes.audios).toHaveLength(0);
    expect(failedTranscodeRes.digestText).toBe("转码失败后由摘要代理解析的吉他声。");

    // (d) 未配显式 digest 时 shouldScheduleAsyncDigest 严格为 false（绝不回落 chat）
    expect(
      planModalityRoute({
        modality: "image",
        mimeType: "image/png",
        chatCapabilities: geminiDigest,
        explicitDigestCapabilities: null,
      }).shouldScheduleAsyncDigest,
    ).toBe(false);

    // (e) 视频双路线：Google <= 14 MiB & <= 30s -> direct；超长/超限或 Anthropic -> decompose（关键帧+音轨递归）
    const googleVideoPlan = planModalityRoute({
      modality: "video",
      mimeType: "video/mp4",
      byteLength: 2 * 1024 * 1024,
      durationSec: 12,
      hasKeyframes: true,
      chatCapabilities: geminiDigest,
    });
    expect(googleVideoPlan.mode).toBe("direct");

    const oversizeVideoPlan = planModalityRoute({
      modality: "video",
      mimeType: "video/mp4",
      byteLength: GOOGLE_MAX_INLINE_RAW_BYTES + 1,
      durationSec: 12,
      hasKeyframes: true,
      chatCapabilities: geminiDigest,
    });
    expect(oversizeVideoPlan.mode).toBe("decompose");

    const claudeCaps = resolveModelCapabilities({
      providerId: "ant",
      kind: "anthropic",
      modelId: "claude-sonnet-4-5",
      catalog,
    });
    const decomposed = await executeModalityRoute(
      {
        modality: "video",
        mediaHash: "c".repeat(64),
        mimeType: "video/mp4",
        base64: PROBE_VIDEO_MP4_BASE64,
        durationSec: 8,
        keyframes: [{ mimeType: "image/jpeg", base64: "ZmFrZWZyYW1l" }],
        audioTrack: {
          mediaHash: "d".repeat(64),
          mimeType: "audio/mpeg",
          base64: "ZmFrZWF1ZGlv",
          durationSec: 8,
        },
      },
      {
        chatCapabilities: claudeCaps,
        syncProxyCapabilities: geminiDigest,
        summaryHandlers: {
          summarizeAudio: async () => "背景有轻柔雨声与脚步声。",
        },
        promptsDir: PROMPTS_DIR,
      },
    );
    expect(decomposed.mode).toBe("decompose");
    expect(decomposed.videos).toHaveLength(0);
    expect(decomposed.images).toHaveLength(1); // Claude 支持看图，关键帧直传
    expect(decomposed.audios).toHaveLength(0); // Claude 不支持直听，音轨走 sync_digest
    expect(decomposed.injectedText).toContain("背景有轻柔雨声与脚步声");
  });

  test("4) media_wire 视频/音频编码与 DynamicChatModel 候选链对称剥离", async () => {
    // Google inlineData 编码 video + audio（含 toolResult.videos）
    const fakeModel = {
      id: "gemini-2.5-flash",
      name: "Gemini 2.5 Flash",
      api: "google-generative-ai" as const,
      provider: "google",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      reasoning: true,
      input: ["text", "image"] as Array<"text" | "image">,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 8192,
    };
    const prepared = prepareMediaWireMessages(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "看看这段视频" },
            { type: "video", data: PROBE_VIDEO_MP4_BASE64, mimeType: "video/mp4" },
          ],
          timestamp: 1000,
        },
        {
          role: "toolResult",
          toolCallId: "tc-1",
          toolName: "view_media",
          content: "已载入视频原片",
          videos: [{ type: "video", data: PROBE_VIDEO_MP4_BASE64, mimeType: "video/mp4" }],
          isError: false,
          timestamp: 1001,
        },
      ],
      fakeModel,
    );
    const tokens = Array.from(prepared.mediaByToken.keys());
    expect(tokens).toHaveLength(2);
    const googlePayload: {
      contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    } = {
      contents: [
        { role: "user", parts: [{ text: "看看这段视频" }, { text: tokens[0]! }] },
        { role: "user", parts: [{ text: "Attached video(s) from tool result:" }, { text: tokens[1]! }] },
      ],
    };
    injectMediaPartsIntoPayload(googlePayload, "google-generative-ai", prepared.mediaByToken);
    expect(googlePayload.contents[0]!.parts[1]).toEqual({
      inlineData: { mimeType: "video/mp4", data: PROBE_VIDEO_MP4_BASE64 },
    });
    expect(googlePayload.contents[1]!.parts[1]).toEqual({
      inlineData: { mimeType: "video/mp4", data: PROBE_VIDEO_MP4_BASE64 },
    });

    // 候选链对称剥离：主模型与纯文本备用模型各自按能力剥离 audios & videos
    const stripped = stripUnsupportedMediaBlocks(
      [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `[附带了音频原声，可直接聆听：media:${"a".repeat(64)}]\n[附带了视频原片，可直接观看：media:${"b".repeat(64)}]`,
            },
            { type: "audio", data: "YWJj", mimeType: "audio/mp4" },
            { type: "video", data: "ZGVm", mimeType: "video/mp4" },
          ],
          timestamp: 1000,
        },
        {
          role: "toolResult",
          toolCallId: "tc-2",
          toolName: "view_media",
          content: "已载入音频原声 / 已载入视频原片",
          audios: [{ type: "audio", data: "YWJj", mimeType: "audio/mp4" }],
          videos: [{ type: "video", data: "ZGVm", mimeType: "video/mp4" }],
          isError: false,
          timestamp: 1001,
        },
      ],
      {
        audio: { status: "unsupported", source: "code_limit" },
        video: { status: "unsupported", source: "code_limit" },
      },
      PROMPTS_DIR,
    );
    const uParts = (stripped[0] as Extract<(typeof stripped)[0], { role: "user" }>).content as Array<{
      type: string;
      text?: string;
    }>;
    expect(uParts.some((p) => p.type === "audio" || p.type === "video")).toBe(false);
    expect(uParts[0]!.text).toContain("暂不支持直听");
    expect(uParts[0]!.text).toContain("暂不支持直看");
    const tr = stripped[1] as Extract<(typeof stripped)[1], { role: "toolResult" }>;
    expect(tr.audios).toBeUndefined();
    expect(tr.videos).toBeUndefined();
    expect(tr.content).toContain("暂不支持直听");
    expect(tr.content).toContain("暂不支持直看");

    // 明确纯文本模型通过 buildPiAiChatClient 构造时，内部 pi-ai model.input 为 ["text"]
    const textClient = buildPiAiChatClient({
      providerId: "relay",
      kind: "openai-compat",
      modelId: "deepseek-chat",
      apiKey: "sk-fake",
      baseUrl: "https://relay.example.test/v1",
    });
    expect(textClient.capabilities?.image.status).toBe("unsupported");
    expect(
      (textClient as unknown as { model: { input: string[] } }).model.input,
    ).toEqual(["text"]);
  });

  test("5) HTTP 端到端：/api/v1/llm/test(probe/force) 落盘缓存、/api/v1/llm/models 透出 resolvedCapabilities、纯文本主模型收图走 sync_digest", async () => {
    const dir = await makeTempDir("psyber-spec11-http-");
    const token = "test-token-spec11";
    const clock = new VirtualClock(Date.UTC(2026, 11, 15, 10, 0, 0), "Asia/Shanghai");

    try {
      const mockChat = new MockChatModel();
      // 赋予 mockChat 明确纯文本能力，验证发图时不再静默变瞎，而是经 ModalityRouter 走 sync_digest
      Object.defineProperty(mockChat, "capabilities", {
        value: resolveModelCapabilities({
          providerId: "relay",
          kind: "openai-compat",
          baseUrl: "https://relay.example.test/v1",
          modelId: "deepseek-chat",
        }),
      });
      mockChat.queueStream(() => [
        { type: "text_delta", delta: "看到你发的日落咖啡杯照片了！" },
        { type: "usage", inputTokens: 60, outputTokens: 20, totalTokens: 80, stopReason: "stop" },
      ]);

      const mockDigest = new MockChatModel();
      mockDigest.queueStream(() => [
        { type: "text_delta", delta: "窗边木桌上放着一杯拿铁咖啡，窗外是橙红色日落。" },
        { type: "usage", inputTokens: 50, outputTokens: 20, totalTokens: 70, stopReason: "stop" },
      ]);
      // 第二次给异步回填用（若触发）
      mockDigest.queueStream(() => [
        { type: "text_delta", delta: "窗边木桌上放着一杯拿铁咖啡，窗外是橙红色日落。" },
        { type: "usage", inputTokens: 50, outputTokens: 20, totalTokens: 70, stopReason: "stop" },
      ]);

      let probeCalls = 0;
      const rt = await bootPsyberRuntime({
        dataDir: dir,
        promptsDir: PROMPTS_DIR,
        clock,
        chatModel: mockChat,
        digestModel: mockDigest,
        cinemaAllowAutoSpawn: false,
        writeLocalPairFile: false,
        startHeartbeatTimer: false,
        fetchImpl: (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch,
        llmTestClientFactory: () => {
          const m = new MockChatModel();
          const responder = (req: Parameters<MockChatModel["stream"]>[0]) => {
            probeCalls += 1;
            const u = req.messages[0]!;
            if (u.role === "user" && typeof u.content === "string") {
              return [
                { type: "text_delta" as const, delta: "PONG" },
                { type: "usage" as const, inputTokens: 5, outputTokens: 2, totalTokens: 7, stopReason: "stop" as const },
              ];
            }
            const parts = u.role === "user" && Array.isArray(u.content) ? u.content : [];
            if (parts.some((p) => p.type === "image")) {
              return [
                { type: "text_delta" as const, delta: "red" },
                { type: "usage" as const, inputTokens: 10, outputTokens: 2, totalTokens: 12, stopReason: "stop" as const },
              ];
            }
            return [
              { type: "text_delta" as const, delta: "听不到任何声音" },
              { type: "usage" as const, inputTokens: 10, outputTokens: 6, totalTokens: 16, stopReason: "stop" as const },
            ];
          };
          // openai-completions 音频探测会依次尝试 mp3 / wav，预置多条响应
          m.queueStream(responder);
          m.queueStream(responder);
          m.queueStream(responder);
          return m;
        },
      });

      try {
        rt.config.auth.devices.push({
          deviceId: "dev-1",
          tokenHash: hashBearerToken(token),
          deviceName: "Test",
          platform: "macos",
          createdAt: clock.now(),
          lastSeenAt: clock.now(),
        });
        rt.config.llm = {
          providers: {
            relay: {
              kind: "openai-compat",
              authMode: "api_key",
              baseUrl: "https://relay.example.test/v1",
              models: ["custom-chat-x"],
            },
          },
          slots: {
            chat: { provider: "relay", model: "custom-chat-x" },
          },
          thinking: { enabled: false },
        };
        await saveCredentials(dir, { apiKeys: { relay: "sk-relay" }, channelTokens: {} });

        // 1) POST /api/v1/llm/test 带 probe 参数
        const probeRes = await rt.app.request("/api/v1/llm/test", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            provider: "relay",
            model: "custom-chat-x",
            probe: ["text", "image", "audio", "video"],
          }),
        });
        expect(probeRes.status).toBe(200);
        const probeJson = (await probeRes.json()) as {
          ok: boolean;
          capabilities: Record<string, { status: string; source?: string; verdict?: string }>;
        };
        expect(probeJson.ok).toBe(true);
        expect(probeJson.capabilities.text?.status).toBe("supported");
        expect(probeJson.capabilities.image).toMatchObject({ status: "supported", verdict: "pass" });
        expect(probeJson.capabilities.audio).toMatchObject({
          status: "unsupported",
          verdict: "silently_dropped",
        });
        expect(probeJson.capabilities.video).toMatchObject({
          status: "unsupported",
          source: "code_limit",
        });

        // 2) GET /api/v1/llm/models 必须透出刚刚落盘的 resolvedCapabilities
        const modelsRes = await rt.app.request("/api/v1/llm/models?provider=relay", {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(modelsRes.status).toBe(200);
        const modelsJson = (await modelsRes.json()) as {
          models: Array<{
            id: string;
            resolvedCapabilities?: {
              image: { status: string; source: string };
              audio: { status: string; source: string; verdict?: string };
              video: { status: string; source: string };
            };
          }>;
        };
        const m = modelsJson.models.find((item) => item.id === "custom-chat-x");
        expect(m?.resolvedCapabilities?.image).toMatchObject({ status: "supported", source: "probe" });
        expect(m?.resolvedCapabilities?.audio).toMatchObject({
          status: "unsupported",
          source: "probe",
          verdict: "silently_dropped",
        });
        expect(m?.resolvedCapabilities?.video).toMatchObject({
          status: "unsupported",
          source: "code_limit",
        });

        // 3) 再次调用 /llm/test（force: false）直接命中缓存，不增加 probeCalls
        const callsBefore = probeCalls;
        const cachedRes = await rt.app.request("/api/v1/llm/test", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            provider: "relay",
            model: "custom-chat-x",
            probe: ["text", "image", "audio"],
          }),
        });
        expect(cachedRes.status).toBe(200);
        expect(probeCalls).toBe(callsBefore);

        // 4) 纯文本主模型收图 -> 不再静默变瞎，走 sync_digest 注入客观画面转述
        const savedImg = await rt.media.save({
          bytes: Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJ0lEQVR42u3NsQkAAAjAsP7/tF7hIASyp6lTCQQCgUAgEAgEgi/BAjLD/C5w/SM9AAAAAElFTkSuQmCC",
            "base64",
          ),
          mimeType: "image/png",
          origin: "user_upload",
          nowMs: clock.now(),
        });
        const chatRes = await rt.app.request("/api/v1/chat/messages", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            content: "看这张照片",
            attachments: [savedImg.hash],
          }),
        });
        expect(chatRes.status).toBe(202);
        const deadline = Date.now() + 3000;
        while (mockChat.requests.length < 1 && Date.now() < deadline) {
          await Bun.sleep(10);
        }
        await rt.engine.waitForPendingDigests();

        expect(mockChat.requests).toHaveLength(1);
        const lastUser = mockChat.requests[0]!.messages.at(-1)!;
        const userText =
          typeof lastUser.content === "string"
            ? lastUser.content
            : lastUser.content
                .filter((p): p is { type: "text"; text: string } => p.type === "text")
                .map((p) => p.text)
                .join("\n");
        const sentImages =
          typeof lastUser.content === "string"
            ? []
            : lastUser.content.filter((p) => p.type === "image");
        expect(sentImages).toHaveLength(0);
        expect(mockDigest.requests).toHaveLength(1);
        expect(userText).toContain("图片理解转述");
        expect(userText).toContain("拿铁咖啡");
      } finally {
        await rt.stop();
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("6) 单向依赖红线与 DynamicMediaDigestClient 回落语义：extensions/ 禁止反向依赖 engine/、memory/、api/，前台代理绝不回落 chat", async () => {
    // 递归扫描 server/src/extensions/ 下所有 .ts 文件，禁止反向导入 engine/、memory/、api/
    const extRoot = path.resolve(import.meta.dir, "../src/extensions");
    const violations: string[] = [];
    async function walk(dirPath: string): Promise<void> {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.name.endsWith(".ts")) {
          const content = await fs.readFile(full, "utf8");
          const match = content.match(
            /(?:from|import\s*\(?)\s*["'][^"']*\/(engine|memory|api)(?:\/|["'])/,
          );
          if (match) {
            violations.push(`${path.relative(extRoot, full)} -> ${match[1]}/`);
          }
        }
      }
    }
    await walk(extRoot);
    expect(violations).toEqual([]);

    // DynamicMediaDigestClient：后台异步仅认显式 digest；前台代理可回落显式 memory_task，绝不回落 chat
    const dir = await makeTempDir("psyber-spec11-proxy-");
    try {
      await saveCredentials(dir, {
        apiKeys: { g: "AIza-fake" },
        channelTokens: {},
      });
      let cfg: PsyberConfig = {
        ...makeBaseConfig(),
        llm: {
          providers: { g: { kind: "google", authMode: "api_key" } },
          slots: {
            chat: { provider: "g", model: "gemini-2.5-flash" },
          },
          thinking: { enabled: false },
        },
      };
      const digest = new DynamicMediaDigestClient({
        dataDir: dir,
        getConfig: () => cfg,
      });
      // 仅配了 chat：background 与 foreground 均必须拒绝回落 chat
      expect(digest.canSummarizeModality("audio", "background")).toBe(false);
      expect(digest.canSummarizeModality("audio", "foreground")).toBe(false);

      // 显式配了 memory_task（但未配 digest）：background 仍为 false，foreground 可用
      cfg = {
        ...cfg,
        llm: {
          ...cfg.llm!,
          slots: {
            chat: { provider: "g", model: "gemini-2.5-flash" },
            memory_task: { provider: "g", model: "gemini-2.5-flash" },
          },
        },
      };
      expect(digest.canSummarizeModality("audio", "background")).toBe(false);
      expect(digest.canSummarizeModality("audio", "foreground")).toBe(true);
      expect(CODE_ROUTE_MATRIX["google-generative-ai"].video.supported).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("10) 审查回归：音频探针测完 mp3+wav、空载荷降级、图片压缩/混合批次、代理内置模态、工具文案剥离与缓存写锁/TTL签名", async () => {
    // #1 openai-completions 音频探针在 mp3 通过后继续探测 wav，再测 m4a
    const audioMock = new MockChatModel();
    audioMock.queueStream(() => [{ type: "text_delta", delta: "7" }]);
    audioMock.queueStream(() => [{ type: "text_delta", delta: "7" }]);
    audioMock.queueStream(() => [
      { type: "error", code: "PROVIDER_ERROR", message: "unsupported format m4a", retryable: false },
    ]);
    const audioProbe = await runModelCapabilitiesProbe({
      providerId: "oai-compat",
      kind: "openai-compatible",
      modelId: "gpt-audio-compat",
      createClient: () => audioMock,
      modalities: ["audio"],
      nowMs: () => 1_700_000_000_000,
    });
    expect(audioProbe.capabilities.audio?.status).toBe("supported");
    expect(audioProbe.capabilities.audio?.verifiedFormats).toEqual(["mp3", "wav"]);
    expect(audioMock.requests.length).toBe(3);

    // #2 空/过期载荷绝不走 direct：有关键帧的视频走 decompose，无载荷音频走 text_fallback
    const geminiCaps = resolveModelCapabilities({
      providerId: "g",
      kind: "google",
      modelId: "gemini-2.5-flash",
    });
    const tinyPngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const expiredVideoRes = await executeModalityRoute(
      {
        modality: "video",
        mediaHash: "a".repeat(64),
        mimeType: "video/mp4",
        base64: undefined,
        durationSec: 6,
        keyframes: [{ mimeType: "image/png", base64: tinyPngB64 }],
      },
      {
        chatCapabilities: geminiCaps,
        promptsDir: PROMPTS_DIR,
      },
    );
    expect(expiredVideoRes.mode).toBe("decompose");
    expect(expiredVideoRes.videos).toHaveLength(0);
    expect(expiredVideoRes.images).toHaveLength(1);

    const emptyAudioRes = await executeModalityRoute(
      {
        modality: "audio",
        mediaHash: "b".repeat(64),
        mimeType: "audio/mpeg",
        base64: "",
      },
      {
        chatCapabilities: geminiCaps,
        syncProxyCapabilities: geminiCaps,
        promptsDir: PROMPTS_DIR,
      },
    );
    expect(emptyAudioRes.mode).toBe("text_fallback");
    expect(emptyAudioRes.audios).toHaveLength(0);

    // #9 图片超限时先尝试压缩；混合批次仅降级超限子集，合规图片保持直传
    const claudeCaps = resolveModelCapabilities({
      providerId: "a",
      kind: "anthropic",
      modelId: "claude-sonnet-4-20250514",
    });
    const hugeB64 = Buffer.alloc(6 * 1024 * 1024, 1).toString("base64");
    const compressedRes = await executeModalityRoute(
      {
        modality: "image",
        mimeType: "image/png",
        base64: hugeB64,
      },
      {
        chatCapabilities: claudeCaps,
        compressImage: async () => ({ bytes: new Uint8Array([1, 2, 3, 4]), mimeType: "image/jpeg" }),
        promptsDir: PROMPTS_DIR,
      },
    );
    expect(compressedRes.mode).toBe("direct");
    expect(compressedRes.images).toHaveLength(1);
    expect(compressedRes.images[0]?.mimeType).toBe("image/jpeg");

    let summarizedCount = 0;
    const mixedRes = await executeModalityRoute(
      {
        modality: "image",
        mimeType: "image/png",
        images: [
          { type: "image", data: tinyPngB64, mimeType: "image/png" },
          { type: "image", data: hugeB64, mimeType: "image/png" },
        ],
        mediaRefs: ["media:small", "media:huge"],
      },
      {
        chatCapabilities: claudeCaps,
        syncProxyCapabilities: geminiCaps,
        compressImage: async () => null,
        summaryHandlers: {
          summarizeImage: async (req) => {
            summarizedCount = req.images.length;
            return "一张超高分辨率全景图";
          },
        },
        promptsDir: PROMPTS_DIR,
      },
    );
    expect(mixedRes.mode).toBe("direct");
    expect(mixedRes.images).toHaveLength(1);
    expect(mixedRes.images[0]?.data).toBe(tinyPngB64);
    expect(summarizedCount).toBe(1);
    expect(mixedRes.digestText).toBe("一张超高分辨率全景图");
    expect(mixedRes.injectedText).toContain("一张超高分辨率全景图");

    // #4 resolveForegroundProxySlot 透传 pi-ai 内置模态元数据（即使本地 catalog 为空也能识别内置模型识图能力）
    const fgRes = resolveForegroundProxySlot({
      config: {
        ...makeBaseConfig(),
        llm: {
          providers: { a: { kind: "anthropic", authMode: "api_key" } },
          slots: {
            chat: { provider: "a", model: "claude-3-5-sonnet-20241022" },
            digest: { provider: "a", model: "claude-3-5-sonnet-20241022" },
          },
          thinking: { enabled: false },
        },
      },
      creds: { apiKeys: { a: "sk-ant-fake" }, channelTokens: {} },
      modality: "image",
      catalog: new ModelCatalogService(),
    });
    expect(fgRes.ok).toBe(true);
    if (fgRes.ok) {
      expect(fgRes.capabilities.image.status).toBe("supported");
    }

    // #5 stripUnsupportedMediaBlocks 覆写 music_listen / cinema.get_frame_at 音频工具文案并兜底追加标注
    const strippedTools = stripUnsupportedMediaBlocks(
      [
        {
          role: "toolResult",
          toolCallId: "tc-music",
          toolName: "music_listen",
          content: "已播放《夜曲》。原声已附在本轮工具返回中供亲耳聆听（下一轮自动回收以省上下文）。",
          audios: [{ type: "audio", data: "AAA=", mimeType: "audio/mpeg" }],
          isError: false,
          timestamp: 1,
        },
        {
          role: "toolResult",
          toolCallId: "tc-cinema",
          toolName: "cinema.get_frame_at",
          content: "已截帧。已同步回溯对应时刻附近约 25 秒伴看原声（仅本轮附带供亲耳聆听，下轮自动回收）。",
          audios: [{ type: "audio", data: "BBB=", mimeType: "audio/mpeg" }],
          isError: false,
          timestamp: 2,
        },
        {
          role: "toolResult",
          toolCallId: "tc-custom",
          toolName: "custom_audio",
          content: "工具返回了音频数据",
          audios: [{ type: "audio", data: "CCC=", mimeType: "audio/mpeg" }],
          isError: false,
          timestamp: 3,
        },
      ],
      { audio: { status: "unsupported", source: "code_limit" }, video: { status: "unsupported", source: "code_limit" } },
      PROMPTS_DIR,
    );
    for (const m of strippedTools) {
      expect(m.role).toBe("toolResult");
      if (m.role === "toolResult") {
        expect(m.audios).toBeUndefined();
        expect(m.content).not.toContain("供亲耳聆听");
        expect(m.content).toContain("音频原声已省略");
      }
    }

    // #8 ModelProbeCacheStore 写锁并发持久化 + getFreshSignature 感知 TTL 过期
    const dir = await makeTempDir("psyber-spec11-cache-lock-");
    try {
      const store = new ModelProbeCacheStore(dir);
      const k1 = buildProbeCacheKey({ providerId: "p1", kind: "openai-compatible", modelId: "m1" });
      const k2 = buildProbeCacheKey({ providerId: "p2", kind: "openai-compatible", modelId: "m2" });
      const t0 = 1_700_000_000_000;
      await Promise.all([
        store.saveResults({
          key: k1,
          providerId: "p1",
          modelId: "m1",
          api: "openai-completions",
          nowMs: t0,
          results: { audio: { status: "supported", verdict: "pass", latencyMs: 50, probedAt: t0, verifiedFormats: ["mp3"] } },
        }),
        store.saveResults({
          key: k2,
          providerId: "p2",
          modelId: "m2",
          api: "openai-completions",
          nowMs: t0,
          results: { image: { status: "supported", verdict: "pass", latencyMs: 40, probedAt: t0 } },
        }),
      ]);
      const reloaded = new ModelProbeCacheStore(dir);
      await reloaded.loadFromDisk();
      expect(reloaded.getEntry(k1)?.results.audio?.status).toBe("supported");
      expect(reloaded.getEntry(k2)?.results.image?.status).toBe("supported");
      expect(reloaded.getFreshSignature(k1, t0 + 1000)).not.toBe("");
      expect(reloaded.getFreshSignature(k1, t0 + 31 * 24 * 60 * 60 * 1000)).toBe("");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("11) 第二轮审查回归：音频 text_fallback 注入兜底文案、混合超限图不误指 mediaRefs、音频探针总预算截断", async () => {
    // 1) 混合图片批次中仅无 mediaRefs 的活动图超限时，不能把可直发的 loadedMediaRefs 误指为被省略图片
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJ0lEQVR42u3NsQkAAAjAsP7/tF7hIASyp6lTCQQCgUAgEAgEgi/BAjLD/C5w/SM9AAAAAElFTkSuQmCC",
      "base64",
    ).toString("base64");
    const hugePng = Buffer.alloc(21 * 1024 * 1024, 0x41).toString("base64");
    const chatCaps = resolveModelCapabilities({
      providerId: "p-img",
      kind: "openai",
      modelId: "gpt-4o",
      override: { inputModalities: ["text", "image"] },
    });
    const mixedRes = await executeModalityRoute(
      {
        modality: "image",
        mimeType: "image/png",
        images: [
          { type: "image", mimeType: "image/png", data: tinyPng },
          { type: "image", mimeType: "image/png", data: hugePng },
        ],
        mediaRefs: ["media:userfit0001"],
      },
      {
        chatCapabilities: chatCaps,
        promptsDir: PROMPTS_DIR,
      },
    );
    expect(mixedRes.mode).toBe("direct");
    expect(mixedRes.images).toHaveLength(1);
    expect(mixedRes.injectedText).toBeDefined();
    expect(mixedRes.injectedText).toContain("部分附带图片");
    expect(mixedRes.injectedText).not.toContain("media:userfit0001");

    // 2) 音频探针总时间预算：mp3 + wav 消耗超过预算后跳过可选的 m4a 探测
    let probeAudioCalls = 0;
    const slowAudioClient = {
      contextWindow: 128_000,
      async *stream() {
        probeAudioCalls += 1;
        await Bun.sleep(450);
        yield { type: "text_delta" as const, delta: "7" };
        yield {
          type: "usage" as const,
          inputTokens: 10,
          outputTokens: 10,
          totalTokens: 20,
          stopReason: "stop" as const,
        };
      },
    };
    const audioProbeOut = await runModelCapabilitiesProbe({
      providerId: "p-slow",
      kind: "openai-compat",
      modelId: "slow-audio-model",
      modalities: ["audio"],
      perModalityTimeoutMs: 600,
      nowMs: () => 1_700_000_000_000,
      createClient: () => slowAudioClient,
    });
    expect(audioProbeOut.capabilities.audio?.status).toBe("supported");
    expect(audioProbeOut.capabilities.audio?.verifiedFormats).toEqual(["mp3", "wav"]);
    expect(probeAudioCalls).toBe(2);

    // 3) 端到端音频 text_fallback：纯文本 chat 且无音频 digest 槽位时，fallback_audio 文案必须注入发给主模型的消息中
    const dir = await makeTempDir("psyber-spec11-audio-fallback-");
    try {
      const clock = new VirtualClock(1_700_000_000_000);
      const token = "audio-fallback-token";
      const cfg: PsyberConfig = {
        ...makeBaseConfig(),
        auth: {
          devices: [
            {
              deviceId: "dev-audio-fb",
              deviceName: "AudioFb",
              platform: "macos",
              tokenHash: hashBearerToken(token),
              createdAt: clock.now(),
              lastSeenAt: clock.now(),
            },
          ],
        },
        llm: {
          providers: {
            "p-text-only": {
              kind: "anthropic",
              authMode: "api_key",
              models: ["text-only-audio-fb"],
              modelOverrides: {
                "text-only-audio-fb": { inputModalities: ["text"] },
              },
            },
          },
          slots: {
            chat: { provider: "p-text-only", model: "text-only-audio-fb" },
          },
          thinking: { enabled: false },
        },
      };
      await fs.writeFile(path.join(dir, "config.json"), JSON.stringify(cfg, null, 2), "utf8");

      const mockChat = new MockChatModel();
      Object.defineProperty(mockChat, "capabilities", {
        value: resolveModelCapabilities({
          providerId: "p-text-only",
          kind: "anthropic",
          modelId: "text-only-audio-fb",
          override: { inputModalities: ["text"] },
        }),
      });
      mockChat.queueStream(() => [
        { type: "text_delta", delta: "收到了，不过我目前听不到原声。" },
        { type: "usage", inputTokens: 20, outputTokens: 15, totalTokens: 35, stopReason: "stop" },
      ]);

      const rt = await bootPsyberRuntime({
        dataDir: dir,
        promptsDir: PROMPTS_DIR,
        clock,
        chatModel: mockChat,
        cinemaAllowAutoSpawn: false,
        writeLocalPairFile: false,
        startHeartbeatTimer: false,
        fetchImpl: (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch,
      });
      try {
        const savedAudio = await rt.media.save({
          bytes: Buffer.from("fake-mp3-bytes"),
          mimeType: "audio/mpeg",
          origin: "user_upload",
          nowMs: clock.now(),
        });
        const chatRes = await rt.app.request("/api/v1/chat/messages", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            content: "",
            voiceClip: {
              mediaHash: savedAudio.hash,
              mimeType: "audio/mpeg",
              durationSec: 4,
              source: "voice_memo",
            },
          }),
        });
        expect(chatRes.status).toBe(202);
        const deadline = Date.now() + 3000;
        while (mockChat.requests.length < 1 && Date.now() < deadline) {
          await Bun.sleep(10);
        }
        expect(mockChat.requests).toHaveLength(1);
        const lastUser = mockChat.requests[0]!.messages.at(-1)!;
        const userText =
          typeof lastUser.content === "string"
            ? lastUser.content
            : lastUser.content
                .filter((p): p is { type: "text"; text: string } => p.type === "text")
                .map((p) => p.text)
                .join("\n");
        expect(userText).toContain(`media:${savedAudio.hash}`);
        expect(userText).toMatch(/语音|音频|未配置|无法/);
      } finally {
        await rt.stop();
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("12) 视频直传默认 90s 软上限、可配置覆盖与超 14 MiB 临时压缩推理副本", async () => {
    const catalog = new ModelCatalogService();
    const geminiChat = resolveModelCapabilities({
      providerId: "g",
      kind: "google",
      modelId: "gemini-2.5-flash",
      catalog,
    });

    // (a) 默认 90s：39.5s / 5.88 MB 走 direct；91s 走 decompose
    expect(MAX_INLINE_VIDEO_DURATION_SEC).toBe(90);
    expect(resolveMaxInlineVideoDurationSec(undefined)).toBe(90);
    expect(resolveMaxInlineVideoDurationSec(0)).toBe(1);
    expect(resolveMaxInlineVideoDurationSec(9999)).toBe(600);

    expect(
      planModalityRoute({
        modality: "video",
        mimeType: "video/mp4",
        byteLength: Math.round(5.88 * 1024 * 1024),
        durationSec: 39.54,
        hasKeyframes: true,
        chatCapabilities: geminiChat,
      }).mode,
    ).toBe("direct");

    expect(
      planModalityRoute({
        modality: "video",
        mimeType: "video/mp4",
        byteLength: Math.round(5.88 * 1024 * 1024),
        durationSec: 91,
        hasKeyframes: true,
        chatCapabilities: geminiChat,
      }).mode,
    ).toBe("decompose");

    // (b) 显式覆盖时长上限（如收紧到 30s 或放宽到 120s）
    expect(
      planModalityRoute({
        modality: "video",
        mimeType: "video/mp4",
        byteLength: 5 * 1024 * 1024,
        durationSec: 39.54,
        maxInlineVideoDurationSec: 30,
        hasKeyframes: true,
        chatCapabilities: geminiChat,
      }).mode,
    ).toBe("decompose");
    expect(
      planModalityRoute({
        modality: "video",
        mimeType: "video/mp4",
        byteLength: 5 * 1024 * 1024,
        durationSec: 95,
        maxInlineVideoDurationSec: 120,
        hasKeyframes: true,
        chatCapabilities: geminiChat,
      }).mode,
    ).toBe("direct");

    // (c) 超 14 MiB 且时长 <= 90s：压缩成功走 direct 并保留原 media:<hash>；压缩失败退回 decompose；超时长跳过压缩
    const oversizeBytes = new Uint8Array(GOOGLE_MAX_INLINE_RAW_BYTES + 1024);
    const tinyCompressed = new Uint8Array([1, 2, 3, 4, 5]);
    const vidHash = "e".repeat(64);
    let compressCalls = 0;

    const compressedDirect = await executeModalityRoute(
      {
        modality: "video",
        mediaHash: vidHash,
        mimeType: "video/quicktime",
        bytes: oversizeBytes,
        durationSec: 45,
        keyframes: [{ mimeType: "image/jpeg", base64: "ZmFrZQ==" }],
      },
      {
        chatCapabilities: geminiChat,
        compressVideo: async (req) => {
          compressCalls += 1;
          expect(req.maxBytes).toBe(GOOGLE_MAX_INLINE_RAW_BYTES);
          expect(req.durationSec).toBe(45);
          return { bytes: tinyCompressed, mimeType: "video/mp4" };
        },
        promptsDir: PROMPTS_DIR,
      },
    );
    expect(compressCalls).toBe(1);
    expect(compressedDirect.mode).toBe("direct");
    expect(compressedDirect.videos).toHaveLength(1);
    expect(compressedDirect.videos[0]!.mimeType).toBe("video/mp4");
    expect(compressedDirect.videos[0]!.data).toBe(Buffer.from(tinyCompressed).toString("base64"));
    expect(compressedDirect.injectedText).toContain(`media:${vidHash}`);

    const compressFailed = await executeModalityRoute(
      {
        modality: "video",
        mediaHash: vidHash,
        mimeType: "video/mp4",
        bytes: oversizeBytes,
        durationSec: 45,
        keyframes: [{ mimeType: "image/jpeg", base64: "ZmFrZQ==" }],
      },
      {
        chatCapabilities: geminiChat,
        compressVideo: async () => null,
        promptsDir: PROMPTS_DIR,
      },
    );
    expect(compressFailed.mode).toBe("decompose");
    expect(compressFailed.videos).toHaveLength(0);
    expect(compressFailed.images).toHaveLength(1);

    let skippedCalls = 0;
    const tooLongSkipped = await executeModalityRoute(
      {
        modality: "video",
        mediaHash: vidHash,
        mimeType: "video/mp4",
        bytes: oversizeBytes,
        durationSec: 120,
        keyframes: [{ mimeType: "image/jpeg", base64: "ZmFrZQ==" }],
      },
      {
        chatCapabilities: geminiChat,
        compressVideo: async () => {
          skippedCalls += 1;
          return { bytes: tinyCompressed, mimeType: "video/mp4" };
        },
        promptsDir: PROMPTS_DIR,
      },
    );
    expect(skippedCalls).toBe(0);
    expect(tooLongSkipped.mode).toBe("decompose");

    // (d) PATCH /api/v1/settings 校验与持久化 llm.maxInlineVideoDurationSec
    const dir = await makeTempDir("psyber-video-cfg-");
    try {
      const clock = new VirtualClock(Date.UTC(2026, 11, 31, 12, 0, 0));
      const token = "video-cfg-token";
      const cfg: PsyberConfig = {
        ...makeBaseConfig(),
        auth: {
          devices: [
            {
              deviceId: "dev-video-cfg",
              tokenHash: hashBearerToken(token),
              deviceName: "Test",
              platform: "macos",
              createdAt: clock.now(),
              lastSeenAt: clock.now(),
            },
          ],
        },
        llm: {
          providers: {
            g: { kind: "google", authMode: "api_key", models: ["gemini-2.5-flash"] },
          },
          slots: { chat: { provider: "g", model: "gemini-2.5-flash" } },
          thinking: { enabled: false, level: "off" },
        },
      };
      await fs.writeFile(path.join(dir, "config.json"), JSON.stringify(cfg, null, 2));
      const rt = await bootPsyberRuntime({
        dataDir: dir,
        promptsDir: PROMPTS_DIR,
        clock,
        chatModel: new MockChatModel(),
        cinemaAllowAutoSpawn: false,
        writeLocalPairFile: false,
        startHeartbeatTimer: false,
        fetchImpl: (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch,
      });
      try {
        const headers = {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        };
        const badRes = await rt.app.request("/api/v1/settings", {
          method: "PATCH",
          headers,
          body: JSON.stringify({ llm: { maxInlineVideoDurationSec: 0 } }),
        });
        expect(badRes.status).toBe(400);

        const overRes = await rt.app.request("/api/v1/settings", {
          method: "PATCH",
          headers,
          body: JSON.stringify({ llm: { maxInlineVideoDurationSec: 601 } }),
        });
        expect(overRes.status).toBe(400);

        const nanRes = await rt.app.request("/api/v1/settings", {
          method: "PATCH",
          headers,
          body: JSON.stringify({ llm: { maxInlineVideoDurationSec: "120" } }),
        });
        expect(nanRes.status).toBe(400);

        const okRes = await rt.app.request("/api/v1/settings", {
          method: "PATCH",
          headers,
          body: JSON.stringify({ llm: { maxInlineVideoDurationSec: 120 } }),
        });
        expect(okRes.status).toBe(200);
        const okJson = (await okRes.json()) as {
          ok?: boolean;
          settings?: { llm?: { maxInlineVideoDurationSec?: number } };
        };
        expect(okJson.ok).toBe(true);
        expect(okJson.settings?.llm?.maxInlineVideoDurationSec).toBe(120);

        const getRes = await rt.app.request("/api/v1/settings", { headers });
        const getJson = (await getRes.json()) as { llm?: { maxInlineVideoDurationSec?: number } };
        expect(getJson.llm?.maxInlineVideoDurationSec).toBe(120);

        const resetRes = await rt.app.request("/api/v1/settings", {
          method: "PATCH",
          headers,
          body: JSON.stringify({ llm: { maxInlineVideoDurationSec: null } }),
        });
        expect(resetRes.status).toBe(200);
        const resetJson = (await resetRes.json()) as {
          ok?: boolean;
          settings?: { llm?: { maxInlineVideoDurationSec?: number } };
        };
        expect(resetJson.ok).toBe(true);
        expect(resetJson.settings?.llm?.maxInlineVideoDurationSec).toBeUndefined();
      } finally {
        await rt.stop();
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("13) 视频审查回归：缺失 durationSec 先探测时长防盲压、长时长码率预算收敛", async () => {
    // (a) ffmpeg stderr 时长解析
    expect(parseFfmpegDurationSec("  Duration: 00:02:15.50, start: 0.000000")).toBeCloseTo(135.5, 2);
    expect(parseFfmpegDurationSec("Duration: N/A")).toBeUndefined();

    // (b) 600s 长视频两档码率均收敛在 14 MiB 目标预算内（留余量）
    const passes600 = computeVideoCompressPasses({
      maxBytes: GOOGLE_MAX_INLINE_RAW_BYTES,
      durationSec: 600,
    });
    expect(passes600).toHaveLength(2);
    expect(passes600[0]!.videoBps).toBeDefined();
    expect(((passes600[0]!.videoBps! + passes600[0]!.audioBps) * 600) / 8).toBeLessThan(
      GOOGLE_MAX_INLINE_RAW_BYTES,
    );
    expect(((passes600[1]!.videoBps! + passes600[1]!.audioBps) * 600) / 8).toBeLessThan(
      ((passes600[0]!.videoBps! + passes600[0]!.audioBps) * 600) / 8,
    );

    // (c) view_media 场景（未传 durationSec）：探测到 150s > 90s 时直接跳过压缩走 decompose
    const catalog = new ModelCatalogService();
    const geminiChat = resolveModelCapabilities({
      providerId: "g",
      kind: "google",
      modelId: "gemini-2.5-flash",
      catalog,
    });
    const oversizeBytes = new Uint8Array(GOOGLE_MAX_INLINE_RAW_BYTES + 1024);
    let compressCalls = 0;
    const probedTooLong = await executeModalityRoute(
      {
        modality: "video",
        mediaHash: "f".repeat(64),
        mimeType: "video/mp4",
        bytes: oversizeBytes,
        keyframes: [{ mimeType: "image/jpeg", base64: "ZmFrZQ==" }],
      },
      {
        chatCapabilities: geminiChat,
        probeVideoDuration: async () => 150,
        compressVideo: async () => {
          compressCalls += 1;
          return { bytes: new Uint8Array([1, 2, 3]), mimeType: "video/mp4" };
        },
        promptsDir: PROMPTS_DIR,
      },
    );
    expect(compressCalls).toBe(0);
    expect(probedTooLong.mode).toBe("decompose");
    expect(probedTooLong.videos).toHaveLength(0);
    expect(probedTooLong.images).toHaveLength(1);
  });
});
