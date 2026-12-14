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
  DynamicAudioDigestClient,
  GoogleAudioDigestClient,
  OpenAiAudioDigestClient,
  type AudioDigestClient,
  type AudioDigestRequest,
} from "../src/llm/audio_digest.ts";
import { injectAudioIntoProviderPayload, preparePiAiMessages } from "../src/llm/client.ts";
import { ModelCatalogService } from "../src/llm/catalog.ts";
import {
  DynamicChatModel,
  buildPiAiChatClient,
  resolveConfiguredSlotSupportsAudio,
} from "../src/llm/router.ts";
import { formatTidyAttachmentSuffix } from "../src/engine/tidy.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");
const FAKE_M4A_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20,
]);

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeBaseConfig(): PsyberConfig {
  return {
    instanceId: "inst-sys-audio-test",
    timezone: "Asia/Shanghai",
    door: { state: "open", note: null, updatedAt: 0 },
    auth: { devices: [] },
    circadian: { ...DEFAULT_CIRCADIAN_CONFIG },
  };
}

describe("系统音频摘要适配器与聊天全链路", () => {
  test("GoogleAudioDigestClient 发送原生 inlineData、过滤 thought 并脱敏输出", async () => {
    const captured: Array<{
      url: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }> = [];

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers: Record<string, string> = {};
      if (init?.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headers[k.toLowerCase()] = v;
        }
      }
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      captured.push({ url, headers, body });

      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: "internal thought ignored", thought: true },
                  { text: "轻快的木吉他伴奏，女声清唱副歌“晚风吹过街角”。" },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const client = new GoogleAudioDigestClient({
      apiKey: "AIza-fake-audio-key",
      modelId: "models/gemini-2.5-flash",
      baseUrl: "https://relay.example.test/v1",
      fetchImpl: fakeFetch,
    });

    const summary = await client.summarizeAudio({
      audioBase64: Buffer.from(FAKE_M4A_BYTES).toString("base64"),
      mimeType: "audio/m4a",
      durationSec: 12.2,
      source: "system_audio",
      userText: "听听这段副歌",
    });

    expect(summary).toBe("轻快的木吉他伴奏，女声清唱副歌“晚风吹过街角”。");
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe(
      "https://relay.example.test/v1beta/models/gemini-2.5-flash:generateContent",
    );
    expect(captured[0]!.headers["x-goog-api-key"]).toBe("AIza-fake-audio-key");
    const contents = captured[0]!.body.contents as Array<{ parts: Array<Record<string, unknown>> }>;
    expect(contents[0]!.parts[0]).toEqual({
      inlineData: {
        mimeType: "audio/mp4",
        data: Buffer.from(FAKE_M4A_BYTES).toString("base64"),
      },
    });
  });

  test("OpenAiAudioDigestClient 发送 input_audio 载荷并解析返回文本", async () => {
    const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      captured.push({ url, body });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "钢琴独奏前奏，节奏缓慢温和。" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const client = new OpenAiAudioDigestClient({
      apiKey: "sk-fake",
      modelId: "gpt-4o-audio-preview",
      baseUrl: "https://api.example.test/v1/",
      fetchImpl: fakeFetch,
    });

    const summary = await client.summarizeAudio({
      audioBase64: Buffer.from(FAKE_M4A_BYTES).toString("base64"),
      mimeType: "audio/mp4",
      durationSec: 8,
      source: "system_audio",
    });

    expect(summary).toBe("钢琴独奏前奏，节奏缓慢温和。");
    expect(captured[0]!.url).toBe("https://api.example.test/v1/chat/completions");
    const msgs = captured[0]!.body.messages as Array<{ content: unknown }>;
    const userContent = msgs[1]!.content as Array<Record<string, unknown>>;
    expect(userContent[1]).toEqual({
      type: "input_audio",
      input_audio: {
        data: Buffer.from(FAKE_M4A_BYTES).toString("base64"),
        format: "m4a",
      },
    });
  });

  test("DynamicAudioDigestClient 复用 digest 槽位解析且对不支持音频的协议安全返回 null", async () => {
    const dir = await makeTempDir("psyber-dyn-audio-");
    try {
      const providers = {
        anthropic_main: { kind: "anthropic" as const, authMode: "api_key" as const },
        google_digest: {
          kind: "google" as const,
          authMode: "api_key" as const,
          baseUrl: "https://g.example.test",
        },
      };
      let config: PsyberConfig = {
        ...makeBaseConfig(),
        llm: {
          providers,
          slots: {
            chat: { provider: "anthropic_main", model: "claude-sonnet-4-5" },
            digest: { provider: "google_digest", model: "gemini-2.5-flash" },
          },
          thinking: { enabled: false },
        },
      };
      await saveCredentials(dir, {
        apiKeys: {
          anthropic_main: "sk-ant-fake",
          google_digest: "AIza-fake-digest",
        },
        channelTokens: {},
      });

      let fetchCalls = 0;
      const client = new DynamicAudioDigestClient({
        dataDir: dir,
        getConfig: () => config,
        fetchImpl: (async () => {
          fetchCalls += 1;
          return new Response(
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: "雨声与合成器铺底。" }] } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as unknown as typeof fetch,
      });

      const okRes = await client.summarizeAudio({
        audioBase64: Buffer.from(FAKE_M4A_BYTES).toString("base64"),
        mimeType: "audio/mp4",
        durationSec: 10,
        source: "system_audio",
      });
      expect(okRes).toBe("雨声与合成器铺底。");
      expect(fetchCalls).toBe(1);

      // 未配 digest 且 chat 为 anthropic 时安全跳过，不发网络请求
      config = {
        ...config,
        llm: {
          providers,
          slots: { chat: { provider: "anthropic_main", model: "claude-sonnet-4-5" } },
          thinking: { enabled: false },
        },
      };
      const skipped = await client.summarizeAudio({
        audioBase64: Buffer.from(FAKE_M4A_BYTES).toString("base64"),
        mimeType: "audio/mp4",
        durationSec: 10,
        source: "system_audio",
      });
      expect(skipped).toBeNull();
      expect(fetchCalls).toBe(1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("端到端：上传系统音频并以 voiceClip(source=system_audio) 发送，当轮与跨轮均获听觉内容且支持重算", async () => {
    const dir = await makeTempDir("psyber-sysaudio-e2e-");
    const token = "test-token-sysaudio";
    const clock = new VirtualClock(Date.UTC(2026, 11, 14, 13, 30, 0), "Asia/Shanghai");
    const mockModel = new MockChatModel();
    mockModel.queueStream(() => [
      { type: "text_delta", delta: "这段吉他切音挺抓耳的，副歌一下就起来了。" },
      { type: "usage", inputTokens: 80, outputTokens: 20, totalTokens: 100, stopReason: "stop" },
    ]);
    mockModel.queueStream(() => [
      { type: "text_delta", delta: "刚才那首的鼓点确实很脆。" },
      { type: "usage", inputTokens: 90, outputTokens: 15, totalTokens: 105, stopReason: "stop" },
    ]);

    let digestRuns = 0;
    const fakeAudioDigest: AudioDigestClient = {
      async summarizeAudio(req: AudioDigestRequest) {
        digestRuns += 1;
        expect(req.source).toBe("system_audio");
        expect(req.mimeType).toBe("audio/mp4");
        return digestRuns === 1
          ? "电吉他切音伴奏，男声唱到“把灯关掉再听一遍”。"
          : "重算后的音频描述：电吉他节奏轻快，伴随清脆军鼓。";
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir: dir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel: mockModel,
      audioDigestClient: fakeAudioDigest,
      cinemaAllowAutoSpawn: false,
      writeLocalPairFile: false,
      startHeartbeatTimer: false,
      fetchImpl: (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch,
    });
    rt.config.auth.devices.push({
      deviceId: "dev-audio-1",
      deviceName: "Test Mac",
      platform: "macos",
      tokenHash: hashBearerToken(token),
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });

    try {
      const form = new FormData();
      form.append(
        "file",
        new File([FAKE_M4A_BYTES], "sysaudio_clip.m4a", { type: "audio/mp4" }),
      );
      const uploadRes = await rt.app.request("/api/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: form,
      });
      expect(uploadRes.status).toBe(200);
      const uploaded = (await uploadRes.json()) as { hash: string; mimeType: string };
      expect(uploaded.hash).toMatch(/^[a-f0-9]{64}$/);
      expect(["audio/mp4", "audio/x-m4a"]).toContain(uploaded.mimeType);

      const sendRes = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          clientMessageId: "sysaudio-msg-1",
          content: "你听这段副歌",
          voiceClip: {
            mediaHash: uploaded.hash,
            durationSec: 12.4,
            mimeType: "audio/mp4",
            source: "system_audio",
          },
        }),
      });
      expect(sendRes.status).toBe(202);
      const sentBody = (await sendRes.json()) as {
        message: { id: string; voiceClip?: { source?: string; durationSec: number } };
      };
      expect(sentBody.message.voiceClip?.source).toBe("system_audio");

      // 等待首轮生成与摘要回填完成
      for (let i = 0; i < 40 && mockModel.requests.length < 1; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await rt.engine.waitForPendingDigests();

      expect(mockModel.requests).toHaveLength(1);
      const turn1User = mockModel.requests[0]!.messages.at(-1)!;
      const turn1Text =
        typeof turn1User.content === "string"
          ? turn1User.content
          : turn1User.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
      expect(turn1Text).toContain("[电脑音频 12秒 · 听觉内容：电吉他切音伴奏，男声唱到“把灯关掉再听一遍”。] 你听这段副歌");

      // 第二轮对话应复用已落盘的 attachmentDigest，且不产生多余“附带了媒体附件”占位
      const sendRes2 = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          clientMessageId: "sysaudio-msg-2",
          content: "是不是鼓点也很脆",
        }),
      });
      expect(sendRes2.status).toBe(202);
      for (let i = 0; i < 40 && mockModel.requests.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }

      expect(mockModel.requests).toHaveLength(2);
      const histUser = mockModel.requests[1]!.messages[0]!;
      const histText = typeof histUser.content === "string" ? histUser.content : "";
      expect(histText).toContain("[电脑音频 12秒 · 听觉内容：电吉他切音伴奏，男声唱到“把灯关掉再听一遍”。] 你听这段副歌");
      expect(histText).not.toContain("附带了媒体附件");

      // 支持手动重算音频摘要
      const redigestRes = await rt.app.request(`/api/v1/chat/messages/${sentBody.message.id}/digest`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(redigestRes.status).toBe(202);
      await rt.engine.waitForPendingDigests();
      const updatedEv = rt.events.getById(sentBody.message.id);
      expect(updatedEv?.metadata?.attachmentDigest).toBe(
        "重算后的音频描述：电吉他节奏轻快，伴随清脆军鼓。",
      );
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("主对话模型支持音频时当轮直传原始 audio 块给 chat（Google/OpenAI 载荷注入），跨轮仍回落摘要保缓存", async () => {
    const fakeGoogleModel = {
      id: "gemini-2.5-flash",
      name: "Gemini 2.5 Flash",
      api: "google-generative-ai",
      provider: "google",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 65_536,
    } as const;

    const audioBase64 = Buffer.from(FAKE_M4A_BYTES).toString("base64");
    const prepared = preparePiAiMessages(
      [
        {
          role: "user",
          content: "__PSYBER_AUDIO_0__",
          timestamp: 900,
        },
        {
          role: "user",
          content: [
            { type: "text", text: "你听这首歌" },
            { type: "audio", data: audioBase64, mimeType: "audio/m4a" },
          ],
          timestamp: 1000,
        },
      ],
      fakeGoogleModel as never,
    );
    const [generatedToken] = Array.from(prepared.audioByToken.keys());
    expect(generatedToken).toMatch(/^__PSYBER_AUDIO_[a-f0-9]{12}_0__$/);
    expect(prepared.audioByToken.get(generatedToken!)).toEqual({
      type: "audio",
      data: audioBase64,
      mimeType: "audio/m4a",
    });
    const googlePayload: { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> } = {
      contents: [
        { role: "user", parts: [{ text: "__PSYBER_AUDIO_0__" }] },
        { role: "user", parts: [{ functionResponse: { name: "recall", response: { ok: true } } }] },
        { role: "model", parts: [{ text: "查到了。" }] },
        { role: "user", parts: [{ text: "你听这首歌" }, { text: generatedToken! }] },
      ],
    };
    injectAudioIntoProviderPayload(googlePayload, "google-generative-ai", prepared.audioByToken);
    expect(googlePayload.contents[0]!.parts).toEqual([{ text: "__PSYBER_AUDIO_0__" }]);
    expect(googlePayload.contents[1]!.parts).toEqual([
      { functionResponse: { name: "recall", response: { ok: true } } },
    ]);
    expect(googlePayload.contents[3]!.parts).toEqual([
      { text: "你听这首歌" },
      { inlineData: { mimeType: "audio/mp4", data: audioBase64 } },
    ]);

    const openAiPayload: { messages: Array<{ role: string; content: unknown }> } = {
      messages: [
        { role: "tool", content: "ok" },
        {
          role: "user",
          content: [
            { type: "text", text: "你听这首歌" },
            { type: "text", text: generatedToken! },
          ],
        },
      ],
    };
    injectAudioIntoProviderPayload(openAiPayload, "openai-completions", prepared.audioByToken);
    expect(openAiPayload.messages[1]!.content).toEqual([
      { type: "text", text: "你听这首歌" },
      { type: "input_audio", input_audio: { data: audioBase64, format: "m4a" } },
    ]);

    const cfg: PsyberConfig = {
      ...makeBaseConfig(),
      llm: {
        providers: {
          g: { kind: "google", authMode: "api_key" },
          a: { kind: "anthropic", authMode: "api_key" },
        },
        slots: {
          chat: { provider: "g", model: "gemini-3-flash-preview" },
        },
        thinking: { enabled: false },
      },
    };
    expect(resolveConfiguredSlotSupportsAudio(cfg, "chat")).toBe(true);
    // 即使 models.dev 缓存将 gemini 条目错标为仅 text/image，也应识别 gemini chat 原生支持音频
    const staleCatalog = new ModelCatalogService();
    (staleCatalog as unknown as {
      catalogEntries: Array<Record<string, unknown>>;
      rebuildIndex: () => void;
    }).catalogEntries = [
      {
        id: "gemini-3-flash-preview",
        name: "Gemini 3 Flash Preview",
        provider: "google",
        contextWindow: 1_048_576,
        maxTokens: 65_536,
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        reasoning: true,
        toolCall: true,
      },
    ];
    (staleCatalog as unknown as { rebuildIndex: () => void }).rebuildIndex();
    expect(resolveConfiguredSlotSupportsAudio(cfg, "chat", staleCatalog)).toBe(true);
    const builtClient = buildPiAiChatClient(
      {
        providerId: "g",
        kind: "google",
        apiKey: "AIza-fake",
        modelId: "gemini-3-flash-preview",
      },
      staleCatalog,
    );
    expect(builtClient.supportsAudioInput).toBe(true);

    // 验证经由 pi-ai 实际发线时，即使历史里包含 tool_calls + toolResult（Google 协议中会转成 role:"user"），
    // inlineData 仍能精准落在最后一轮真实用户消息中而不是错位塞进 functionResponse
    const originalFetch = globalThis.fetch;
    const wireBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (typeof init?.body === "string") {
        wireBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      const sse =
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { parts: [{ text: "听到了。" }], role: "model" },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 },
        })}\n\n`;
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    try {
      const chunks: string[] = [];
      for await (const chunk of builtClient.stream({
        systemPrompt: "sys",
        tools: [],
        thinkingLevel: "off",
        messages: [
          { role: "user", content: "先帮我查一下", timestamp: 100 },
          {
            role: "assistant",
            content: "好的",
            toolCalls: [{ id: "tc-1", name: "recall", arguments: { query: "song" } }],
            timestamp: 101,
          },
          {
            role: "toolResult",
            toolCallId: "tc-1",
            toolName: "recall",
            content: "{\"items\":[]}",
            isError: false,
            timestamp: 102,
          },
          { role: "assistant", content: "没有找到相关记录。", timestamp: 103 },
          {
            role: "user",
            content: [
              { type: "text", text: "现在直接听这段" },
              { type: "audio", data: audioBase64, mimeType: "audio/mp4" },
            ],
            timestamp: 104,
          },
        ],
      })) {
        if (chunk.type === "text_delta") chunks.push(chunk.delta);
      }
      expect(chunks.join("")).toBe("听到了。");
      expect(wireBodies).toHaveLength(1);
      const contents = wireBodies[0]!.contents as Array<{
        role: string;
        parts: Array<Record<string, unknown>>;
      }>;
      expect(contents.length).toBeGreaterThanOrEqual(4);
      const lastTurn = contents.at(-1)!;
      expect(lastTurn.role).toBe("user");
      expect(lastTurn.parts).toEqual([
        { text: "现在直接听这段" },
        { inlineData: { mimeType: "audio/mp4", data: audioBase64 } },
      ]);
      // 确保前面的 functionResponse 回传轮没有被误注入 inlineData 或保留占位符
      const serializedEarlier = JSON.stringify(contents.slice(0, -1));
      expect(serializedEarlier).not.toContain("inlineData");
      expect(serializedEarlier).not.toContain("__PSYBER_AUDIO_");
    } finally {
      globalThis.fetch = originalFetch;
    }

    cfg.llm!.slots.chat = { provider: "g", model: "gemini-nano-banana-3" };
    expect(resolveConfiguredSlotSupportsAudio(cfg, "chat")).toBe(false);
    cfg.llm!.slots.chat = { provider: "a", model: "claude-sonnet-4-5" };
    expect(resolveConfiguredSlotSupportsAudio(cfg, "chat")).toBe(false);

    // 端到端验证：supportsAudioInput=true 时当轮直接把 audio 块传给主模型，不阻塞等待 digest；第二轮历史只留摘要
    const dir = await makeTempDir("psyber-direct-audio-");
    const token = "test-token-direct-audio";
    const clock = new VirtualClock(Date.UTC(2026, 11, 14, 14, 0, 0), "Asia/Shanghai");
    const audioChatModel = new MockChatModel(200_000, true);
    audioChatModel.queueStream(() => [
      { type: "text_delta", delta: "我直接听到了！这首鼓点超带感。" },
      { type: "usage", inputTokens: 120, outputTokens: 20, totalTokens: 140, stopReason: "stop" },
    ]);
    audioChatModel.queueStream(() => [
      { type: "text_delta", delta: "对，第二遍听还是喜欢。" },
      { type: "usage", inputTokens: 90, outputTokens: 15, totalTokens: 105, stopReason: "stop" },
    ]);

    let releaseDigest!: (v: string) => void;
    const delayedDigestPromise = new Promise<string>((resolve) => {
      releaseDigest = resolve;
    });

    const rt = await bootPsyberRuntime({
      dataDir: dir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel: audioChatModel,
      audioDigestClient: {
        summarizeAudio: () => delayedDigestPromise,
      },
      cinemaAllowAutoSpawn: false,
      writeLocalPairFile: false,
      startHeartbeatTimer: false,
      fetchImpl: (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch,
    });
    rt.config.auth.devices.push({
      deviceId: "dev-audio-direct",
      deviceName: "Test Mac",
      platform: "macos",
      tokenHash: hashBearerToken(token),
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });

    try {
      const form = new FormData();
      form.append("file", new File([FAKE_M4A_BYTES], "clip.m4a", { type: "audio/mp4" }));
      const uploadRes = await rt.app.request("/api/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: form,
      });
      const uploaded = (await uploadRes.json()) as { hash: string };

      const send1 = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          clientMessageId: "direct-audio-1",
          content: "你直接听听这首",
          voiceClip: {
            mediaHash: uploaded.hash,
            durationSec: 12,
            mimeType: "audio/mp4",
            source: "system_audio",
          },
        }),
      });
      expect(send1.status).toBe(202);

      // 即使 digest 尚未 resolve，主对话轮也应立即发出并直接携带 audio 块
      for (let i = 0; i < 40 && audioChatModel.requests.length < 1; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(audioChatModel.requests).toHaveLength(1);
      const req1Content = audioChatModel.requests[0]!.messages.at(-1)!.content;
      expect(Array.isArray(req1Content)).toBe(true);
      if (Array.isArray(req1Content)) {
        const audioParts = req1Content.filter((p) => p.type === "audio");
        expect(audioParts).toHaveLength(1);
        expect(audioParts[0]!.mimeType).toBe("audio/mp4");
        expect(audioParts[0]!.data).toBe(audioBase64);
      }

      // 随后放行后台 digest，第二轮历史应仅保留文本摘要而不重传 audio base64
      releaseDigest("高亢男声流行摇滚副歌。");
      await rt.engine.waitForPendingDigests();

      const send2 = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          clientMessageId: "direct-audio-2",
          content: "怎么样",
        }),
      });
      expect(send2.status).toBe(202);
      for (let i = 0; i < 40 && audioChatModel.requests.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(audioChatModel.requests).toHaveLength(2);
      const hist1 = audioChatModel.requests[1]!.messages[0]!.content;
      expect(typeof hist1).toBe("string");
      expect(hist1).toContain("[电脑音频 12秒 · 听觉内容：高亢男声流行摇滚副歌。] 你直接听听这首");
      expect(hist1).toContain(`[音频引用: media:${uploaded.hash}]`);
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("审查回归：OpenRouter/Vertex 路由、不可用槽位 409/免误报 failed、图文音频混发防重复与降级重写", async () => {
    const dir = await makeTempDir("psyber-sysaudio-review-");
    try {
      const urls: string[] = [];
      const fakeFetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        urls.push(url);
        if (url.includes("openrouter.ai")) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: "OpenRouter 听觉摘要。" } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: "Vertex Express 听觉摘要。" }] } }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      let cfg: PsyberConfig = {
        ...makeBaseConfig(),
        llm: {
          providers: {
            or: { kind: "openrouter", authMode: "api_key" },
            vx: { kind: "google-vertex", authMode: "api_key" },
            vx_adc: {
              kind: "google-vertex",
              authMode: "api_key",
              vertexProject: "demo-proj",
              vertexLocation: "us-central1",
            },
            ds: { kind: "openai-compat", authMode: "api_key", baseUrl: "https://ds.example.test/v1" },
          },
          slots: {
            chat: { provider: "ds", model: "deepseek-chat" },
            digest: { provider: "or", model: "google/gemini-2.5-flash" },
          },
          thinking: { enabled: false },
        },
      };
      await saveCredentials(dir, {
        apiKeys: {
          or: "sk-or-fake",
          vx: "AIza-vx-express",
          ds: "sk-ds-fake",
        },
        channelTokens: {},
      });

      const adcDigestMock = new MockChatModel(1_000_000, true);
      adcDigestMock.queueStream(() => [
        { type: "text_delta", delta: "Vertex ADC 听觉摘要。" },
        { type: "usage", inputTokens: 10, outputTokens: 5, totalTokens: 15, stopReason: "stop" },
      ]);

      const dyn = new DynamicAudioDigestClient({
        dataDir: dir,
        getConfig: () => cfg,
        digestModel: adcDigestMock,
        fetchImpl: fakeFetch,
      });

      // 1) OpenRouter 未配 baseUrl 必须命中 openrouter.ai 而不是 api.openai.com
      expect(dyn.canSummarize()).toBe(true);
      const orSummary = await dyn.summarizeAudio({
        audioBase64: Buffer.from(FAKE_M4A_BYTES).toString("base64"),
        mimeType: "audio/mp4",
        durationSec: 6,
        source: "system_audio",
      });
      expect(orSummary).toBe("OpenRouter 听觉摘要。");
      expect(urls[0]).toBe("https://openrouter.ai/api/v1/chat/completions");

      // 2) Vertex Express 未配 baseUrl 必须命中 aiplatform.googleapis.com 而不是 generativelanguage.googleapis.com
      cfg.llm!.slots.digest = { provider: "vx", model: "gemini-2.5-flash" };
      const vxSummary = await dyn.summarizeAudio({
        audioBase64: Buffer.from(FAKE_M4A_BYTES).toString("base64"),
        mimeType: "audio/mp4",
        durationSec: 6,
        source: "system_audio",
      });
      expect(vxSummary).toBe("Vertex Express 听觉摘要。");
      expect(urls[1]).toBe(
        "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent",
      );

      // 3) Vertex ADC（无 apiKey，走 project/location）复用 digestModel
      cfg.llm!.slots.digest = { provider: "vx_adc", model: "gemini-2.5-flash" };
      const adcSummary = await dyn.summarizeAudio({
        audioBase64: Buffer.from(FAKE_M4A_BYTES).toString("base64"),
        mimeType: "audio/mp4",
        durationSec: 6,
        source: "system_audio",
      });
      expect(adcSummary).toBe("Vertex ADC 听觉摘要。");
      expect(adcDigestMock.requests).toHaveLength(1);

      // 4) 非音频 openai-compat 模型（deepseek-chat）应返回 canSummarize=false 且不发网络请求
      cfg.llm!.slots.digest = undefined;
      expect(dyn.canSummarize()).toBe(false);
      const dsSummary = await dyn.summarizeAudio({
        audioBase64: Buffer.from(FAKE_M4A_BYTES).toString("base64"),
        mimeType: "audio/mp4",
        durationSec: 6,
        source: "system_audio",
      });
      expect(dsSummary).toBeNull();
      expect(urls).toHaveLength(2);

      // 5) DynamicChatModel 缓存签名感知 inputModalities 覆盖更新，且降级至非音频备用模型时重写“可直接聆听”提示
      let fallbackSeenText = "";
      let fallbackSeenAudioCount = -1;
      const dynChat = new DynamicChatModel({
        dataDir: dir,
        getConfig: () => cfg,
        clientFactory: (resolved) => {
          if (resolved.modelId === "primary-audio") {
            return {
              contextWindow: 128_000,
              modelId: resolved.modelId,
              providerId: resolved.providerId,
              supportsAudioInput: true,
              async *stream() {
                yield {
                  type: "error",
                  code: "RATE_LIMITED",
                  message: "429",
                  retryable: true,
                };
              },
            };
          }
          return {
            contextWindow: 128_000,
            modelId: resolved.modelId,
            providerId: resolved.providerId,
            supportsAudioInput: Boolean(resolved.metadataOverride?.inputModalities?.includes("audio")),
            async *stream(req) {
              const last = req.messages.at(-1)!;
              if (Array.isArray(last.content)) {
                fallbackSeenAudioCount = last.content.filter((b) => b.type === "audio").length;
                fallbackSeenText = last.content
                  .filter((b) => b.type === "text")
                  .map((b) => b.text)
                  .join("\n");
              }
              yield { type: "text_delta", delta: "ok" };
              yield { type: "usage", inputTokens: 1, outputTokens: 1, totalTokens: 2, stopReason: "stop" };
            },
          };
        },
      });
      cfg.llm!.slots.chat = { provider: "ds", model: "deepseek-chat" };
      expect(dynChat.supportsAudioInput).toBe(false);
      cfg.llm!.providers.ds!.modelOverrides = {
        "deepseek-chat": { inputModalities: ["text", "audio"] },
      };
      expect(dynChat.supportsAudioInput).toBe(true);

      cfg.llm!.providers.ds!.modelOverrides = {};
      cfg.llm!.slots.chat = { provider: "ds", model: "primary-audio" };
      cfg.llm!.slots.fallbacks = [{ provider: "ds", model: "deepseek-chat" }];
      for await (const _chunk of dynChat.stream({
        systemPrompt: "sys",
        tools: [],
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `[分享了一段约 8 秒的电脑正在播放的音频]\n[附带了音频原声，可直接聆听：media:${"a".repeat(64)}]`,
              },
              { type: "audio", data: Buffer.from(FAKE_M4A_BYTES).toString("base64"), mimeType: "audio/mp4" },
            ],
            timestamp: 100,
          },
        ],
      })) {
        // drain
      }
      expect(fallbackSeenAudioCount).toBe(0);
      expect(fallbackSeenText).toContain("暂不支持直听");
      expect(fallbackSeenText).not.toContain("可直接聆听");

      // 6) tidy 格式化在图文+音频混发时同时保留图片与电脑音频标签
      const tidySuffix = formatTidyAttachmentSuffix(
        JSON.stringify({
          attachments: ["a".repeat(64)],
          voiceClip: { mediaHash: "b".repeat(64), durationSec: 12, source: "system_audio" },
          attachmentDigest: "窗外雨景；轻缓钢琴声",
        }),
        { includeMediaHashes: true },
      );
      expect(tidySuffix).toContain(
        `附带了 1 张图片 (media/${"a".repeat(64)})、分享了约 12 秒电脑音频 (media/${"b".repeat(64)})`,
      );
      expect(tidySuffix).toContain("窗外雨景；轻缓钢琴声");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("审查回归：不可用音频摘要槽位不误标 failed 且重算返 409；图文+音频混发历史不重复注入摘要", async () => {
    const dir = await makeTempDir("psyber-sysaudio-mixed-");
    const token = "test-token-mixed";
    const clock = new VirtualClock(Date.UTC(2026, 11, 14, 15, 0, 0), "Asia/Shanghai");
    const mockModel = new MockChatModel(200_000, false);
    const digestModel = new MockChatModel(128_000, false);
    digestModel.queueStream(() => [
      { type: "text_delta", delta: "窗边有一杯热咖啡。" },
      { type: "usage", inputTokens: 20, outputTokens: 10, totalTokens: 30, stopReason: "stop" },
    ]);
    mockModel.queueStream(() => [
      { type: "text_delta", delta: "看到了也听到了。" },
      { type: "usage", inputTokens: 80, outputTokens: 20, totalTokens: 100, stopReason: "stop" },
    ]);
    mockModel.queueStream(() => [
      { type: "text_delta", delta: "历史摘要很清晰。" },
      { type: "usage", inputTokens: 90, outputTokens: 20, totalTokens: 110, stopReason: "stop" },
    ]);

    let audioEnabled = false;
    const rt = await bootPsyberRuntime({
      dataDir: dir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel: mockModel,
      digestModel,
      audioDigestClient: {
        canSummarize: () => audioEnabled,
        async summarizeAudio() {
          return "柔和爵士萨克斯独奏。";
        },
      },
      cinemaAllowAutoSpawn: false,
      writeLocalPairFile: false,
      startHeartbeatTimer: false,
      fetchImpl: (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch,
    });
    rt.config.auth.devices.push({
      deviceId: "dev-mixed-1",
      deviceName: "Test Mac",
      platform: "macos",
      tokenHash: hashBearerToken(token),
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });

    try {
      const audioForm = new FormData();
      audioForm.append("file", new File([FAKE_M4A_BYTES], "clip.m4a", { type: "audio/mp4" }));
      const audioUp = await rt.app.request("/api/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: audioForm,
      });
      const audioHash = ((await audioUp.json()) as { hash: string }).hash;

      // 当音频槽位不可用且只发纯音频：不误标 failed，且手动重算返 409
      const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const imgForm = new FormData();
      imgForm.append("file", new File([fakePng], "pic.png", { type: "image/png" }));
      const imgUp = await rt.app.request("/api/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: imgForm,
      });
      const imgHash = ((await imgUp.json()) as { hash: string }).hash;

      // 即使存在视觉 digestModel，当音频能力不可用时，纯音频重算必须返回 409 DIGEST_NOT_CONFIGURED，且消息不会被误标为 failed
      const pureAudioEv = rt.events.append({
        sessionId: rt.events.getLatestChatSession()?.sessionId ?? "sess-1",
        turnId: null,
        clientMessageId: "pure-audio-unconfigured",
        role: "user",
        kind: "door_note",
        activity: null,
        content: "",
        metadata: {
          voiceClip: { mediaHash: audioHash, durationSec: 5, mimeType: "audio/mp4", source: "system_audio" },
        },
      }).event;
      const unconfiguredRes = await rt.app.request(`/api/v1/chat/messages/${pureAudioEv.id}/digest`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(unconfiguredRes.status).toBe(409);
      const afterUnconfigured = rt.events.getById(pureAudioEv.id);
      expect(afterUnconfigured?.metadata?.attachmentDigestStatus).toBeUndefined();

      // 开启音频能力，验证图文+音频混发：第二轮历史里合并摘要只出现一次，且不误标为“听觉内容”
      audioEnabled = true;
      const sendMixed = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          clientMessageId: "mixed-1",
          content: "边喝咖啡边听这首",
          attachments: [imgHash],
          voiceClip: {
            mediaHash: audioHash,
            durationSec: 10,
            mimeType: "audio/mp4",
            source: "system_audio",
          },
        }),
      });
      expect(sendMixed.status).toBe(202);
      for (let i = 0; i < 40 && mockModel.requests.length < 1; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      await rt.engine.waitForPendingDigests();

      const sendNext = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          clientMessageId: "mixed-2",
          content: "挺配的吧",
        }),
      });
      expect(sendNext.status).toBe(202);
      for (let i = 0; i < 40 && mockModel.requests.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }

      const histContent = mockModel.requests[1]!.messages[0]!.content;
      expect(typeof histContent).toBe("string");
      const text = histContent as string;
      const matches = text.match(/窗边有一杯热咖啡。；柔和爵士萨克斯独奏。/g) ?? [];
      expect(matches).toHaveLength(1);
      expect(text).not.toContain("听觉内容：窗边有一杯热咖啡");
      expect(text).toContain(`[音频引用: media:${audioHash}]`);
    } finally {
      await rt.stop();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("view_media 重听历史音频：支持音频主模型当轮临时注入并跨轮回收，纯文本主模型自动降级音频摘要", async () => {
    const audioBase64 = Buffer.from(FAKE_M4A_BYTES).toString("base64");
    const fakeGoogleModel = {
      id: "gemini-2.5-flash",
      name: "Gemini 2.5 Flash",
      api: "google-generative-ai",
      provider: "google",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 65_536,
    } as const;

    // 1) 协议层：并行多个 toolResult 后统一追加临时 user 音频消息，不打断连续 toolResult
    const preparedTool = preparePiAiMessages(
      [
        { role: "user", content: "重听一下那段", timestamp: 100 },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "tc-a", name: "tool_call", arguments: { name: "view_media", arguments: { mediaId: "x" } } },
            { id: "tc-b", name: "read", arguments: { path: "core/state.md" } },
          ],
          timestamp: 101,
        },
        {
          role: "toolResult",
          toolCallId: "tc-a",
          toolName: "tool_call",
          content: "已载入音频原声",
          audios: [{ type: "audio", data: audioBase64, mimeType: "audio/mp4" }],
          isError: false,
          timestamp: 102,
        },
        {
          role: "toolResult",
          toolCallId: "tc-b",
          toolName: "read",
          content: "state ok",
          isError: false,
          timestamp: 103,
        },
      ],
      fakeGoogleModel as never,
    );
    expect(preparedTool.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "toolResult",
      "user",
    ]);
    const [toolAudioToken] = Array.from(preparedTool.audioByToken.keys());
    const openAiPayload: { messages: Array<{ role: string; content: unknown }> } = {
      messages: [
        { role: "tool", content: "已载入音频原声" },
        { role: "tool", content: "state ok" },
        {
          role: "user",
          content: [
            { type: "text", text: "Attached audio(s) from tool result:" },
            { type: "text", text: toolAudioToken! },
          ],
        },
      ],
    };
    injectAudioIntoProviderPayload(openAiPayload, "openai-completions", preparedTool.audioByToken);
    expect(openAiPayload.messages[2]!.content).toEqual([
      { type: "text", text: "Attached audio(s) from tool result:" },
      { type: "input_audio", input_audio: { data: audioBase64, format: "m4a" } },
    ]);

    // 2) 端到端（支持音频主模型）：tool_call(view_media) 当轮返回 audios 块，下一轮自动回收不落盘 base64
    const dir1 = await makeTempDir("psyber-viewmedia-audio-direct-");
    const token = "tok-vm-audio";
    const clock = new VirtualClock(Date.UTC(2026, 11, 14, 16, 0, 0), "Asia/Shanghai");
    const audioChat = new MockChatModel(200_000, true);
    const rt1 = await bootPsyberRuntime({
      dataDir: dir1,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel: audioChat,
      cinemaAllowAutoSpawn: false,
      writeLocalPairFile: false,
      startHeartbeatTimer: false,
      fetchImpl: (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch,
    });
    rt1.config.auth.devices.push({
      deviceId: "dev-vm-1",
      deviceName: "Test Mac",
      platform: "macos",
      tokenHash: hashBearerToken(token),
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });
    try {
      const form = new FormData();
      form.append("file", new File([FAKE_M4A_BYTES], "old.m4a", { type: "audio/mp4" }));
      const up = await rt1.app.request("/api/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: form,
      });
      const hash = ((await up.json()) as { hash: string }).hash;

      audioChat.queueStream(() => [
        {
          type: "tool_call",
          id: "tc-vm-1",
          name: "tool_call",
          args: { name: "view_media", arguments: { mediaId: `media:${hash}` } },
        },
        { type: "usage", inputTokens: 50, outputTokens: 15, totalTokens: 65, stopReason: "toolUse" },
      ]);
      audioChat.queueStream(() => [
        { type: "text_delta", delta: "我重新听了一遍，确实有一段吉他泛音。" },
        { type: "usage", inputTokens: 80, outputTokens: 20, totalTokens: 100, stopReason: "stop" },
      ]);
      audioChat.queueStream(() => [
        { type: "text_delta", delta: "嗯嗯。" },
        { type: "usage", inputTokens: 70, outputTokens: 5, totalTokens: 75, stopReason: "stop" },
      ]);

      await rt1.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ clientMessageId: "vm-1", content: `帮我重听 media:${hash}` }),
      });
      for (let i = 0; i < 40 && audioChat.requests.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(audioChat.requests).toHaveLength(2);
      const step2ToolMsg = audioChat.requests[1]!.messages.find((m) => m.role === "toolResult");
      expect(step2ToolMsg && step2ToolMsg.role === "toolResult" ? step2ToolMsg.audios : undefined).toEqual([
        { type: "audio", data: audioBase64, mimeType: "audio/mp4" },
      ]);

      // 下一轮确认音频原件已自动回收，不会再次发送 base64
      await rt1.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ clientMessageId: "vm-2", content: "好" }),
      });
      for (let i = 0; i < 40 && audioChat.requests.length < 3; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const turn2Json = JSON.stringify(audioChat.requests[2]!.messages);
      expect(turn2Json).not.toContain(audioBase64);
    } finally {
      await rt1.stop();
      await fs.rm(dir1, { recursive: true, force: true });
    }

    // 3) 端到端（纯文本主模型）：view_media 自动降级调用 audioDigestClient 重听并返回文字描述
    const dir2 = await makeTempDir("psyber-viewmedia-audio-fallback-");
    const textChat = new MockChatModel(200_000, false);
    const rt2 = await bootPsyberRuntime({
      dataDir: dir2,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel: textChat,
      audioDigestClient: {
        async summarizeAudio() {
          return "重听细节：前 3 秒有清脆木吉他泛音，随后进入女声哼唱。";
        },
      },
      cinemaAllowAutoSpawn: false,
      writeLocalPairFile: false,
      startHeartbeatTimer: false,
      fetchImpl: (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch,
    });
    rt2.config.auth.devices.push({
      deviceId: "dev-vm-2",
      deviceName: "Test Mac",
      platform: "macos",
      tokenHash: hashBearerToken(token),
      createdAt: clock.now(),
      lastSeenAt: clock.now(),
    });
    try {
      const form = new FormData();
      form.append("file", new File([FAKE_M4A_BYTES], "old2.m4a", { type: "audio/mp4" }));
      const up = await rt2.app.request("/api/v1/media", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: form,
      });
      const hash = ((await up.json()) as { hash: string }).hash;

      textChat.queueStream(() => [
        {
          type: "tool_call",
          id: "tc-vm-2",
          name: "tool_call",
          args: { name: "view_media", arguments: { mediaId: `media:${hash}` } },
        },
        { type: "usage", inputTokens: 50, outputTokens: 15, totalTokens: 65, stopReason: "toolUse" },
      ]);
      textChat.queueStream(() => [
        { type: "text_delta", delta: "重听结果说前 3 秒是木吉他泛音。" },
        { type: "usage", inputTokens: 80, outputTokens: 20, totalTokens: 100, stopReason: "stop" },
      ]);

      await rt2.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ clientMessageId: "vm-fb-1", content: `帮我重听 media:${hash}` }),
      });
      for (let i = 0; i < 40 && textChat.requests.length < 2; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(textChat.requests).toHaveLength(2);
      const step2ToolMsg = textChat.requests[1]!.messages.find((m) => m.role === "toolResult");
      expect(step2ToolMsg && step2ToolMsg.role === "toolResult" ? step2ToolMsg.content : "").toContain(
        "前 3 秒有清脆木吉他泛音，随后进入女声哼唱",
      );
      expect(step2ToolMsg && step2ToolMsg.role === "toolResult" ? step2ToolMsg.audios : undefined).toBeUndefined();
    } finally {
      await rt2.stop();
      await fs.rm(dir2, { recursive: true, force: true });
    }
  });
});
