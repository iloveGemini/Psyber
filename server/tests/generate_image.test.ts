import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { VirtualClock } from "../src/core/clock.ts";
import { DEFAULT_CIRCADIAN_CONFIG, type PsyberConfig } from "../src/core/config.ts";
import {
  StickerTagStreamParser,
  type ExpressionPayload,
  parseMessageBlocks,
  renderBlocksForHistory,
  renderBlocksReadable,
} from "../src/expression/express.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import {
  GoogleImageGenClient,
  type ImageGenClient,
  type ImageGenRequest,
  isGoogleImageGenModel,
  normalizeGoogleApiBaseUrl,
} from "../src/llm/image_gen.ts";
import {
  discoverProviderModels,
  resolveByokSlot,
  testModelConnection,
} from "../src/llm/router.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

// 最小 1x1 透明 PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG_BYTES = new Uint8Array(Buffer.from(TINY_PNG_BASE64, "base64"));

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeBaseConfig(): PsyberConfig {
  return {
    instanceId: "inst-image-gen-test",
    timezone: "Asia/Shanghai",
    door: { state: "open", note: null, updatedAt: 0 },
    auth: { devices: [] },
    circadian: { ...DEFAULT_CIRCADIAN_CONFIG },
  };
}

describe("Google 原生生图客户端（Nano Banana 3）与路由接入", () => {
  test("normalizeGoogleApiBaseUrl 与 isGoogleImageGenModel 正确归一化与识别模型", () => {
    expect(normalizeGoogleApiBaseUrl()).toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(normalizeGoogleApiBaseUrl("https://relay.example.test/")).toBe(
      "https://relay.example.test/v1beta",
    );
    expect(normalizeGoogleApiBaseUrl("https://relay.example.test/v1")).toBe(
      "https://relay.example.test/v1beta",
    );
    expect(normalizeGoogleApiBaseUrl("https://relay.example.test/v1beta/")).toBe(
      "https://relay.example.test/v1beta",
    );

    expect(isGoogleImageGenModel("gemini-nano-banana-3")).toBe(true);
    expect(isGoogleImageGenModel("models/gemini-nano-banana-3")).toBe(true);
    expect(isGoogleImageGenModel("gemini-2.5-flash-image")).toBe(true);
    expect(isGoogleImageGenModel("gemini-3-pro-image-preview")).toBe(true);
    expect(isGoogleImageGenModel("gemini-2.5-flash")).toBe(false);
    expect(isGoogleImageGenModel("gpt-5")).toBe(false);
  });

  test("GoogleImageGenClient.generate 发送 Google 原生载荷、过滤 thought 并解码图片", async () => {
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
                  { text: "internal reasoning should be skipped", thought: true },
                  { text: "画好啦，一只在窗台打盹的橘猫。" },
                  {
                    inlineData: {
                      mimeType: "image/png",
                      data: TINY_PNG_BASE64,
                    },
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const client = new GoogleImageGenClient({
      apiKey: "AIza-fake-banana-key",
      modelId: "gemini-nano-banana-3",
      providerId: "google-relay",
      baseUrl: "https://relay.example.test/v1",
      fetchImpl: fakeFetch,
    });

    const res = await client.generate({
      purpose: "image_gen",
      prompt: "窗台上的橘猫，水彩绘本风",
      aspectRatio: "3:4",
      imageSize: "2K",
      background: "TRANSPARENT",
      referenceImages: [{ mimeType: "image/png", base64: TINY_PNG_BASE64 }],
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe(
      "https://relay.example.test/v1beta/models/gemini-nano-banana-3:generateContent",
    );
    expect(captured[0]?.headers["x-goog-api-key"]).toBe("AIza-fake-banana-key");
    expect(captured[0]?.body).toEqual({
      contents: [
        {
          role: "user",
          parts: [
            { inlineData: { mimeType: "image/png", data: TINY_PNG_BASE64 } },
            { text: "窗台上的橘猫，水彩绘本风" },
          ],
        },
      ],
      generationConfig: {
        responseModalities: ["TEXT", "IMAGE"],
        imageConfig: {
          aspectRatio: "3:4",
          imageSize: "2K",
          background: "TRANSPARENT",
        },
      },
    });

    expect(res.modelId).toBe("gemini-nano-banana-3");
    expect(res.providerId).toBe("google-relay");
    expect(res.text).toBe("画好啦，一只在窗台打盹的橘猫。");
    expect(res.images).toHaveLength(1);
    expect(res.images[0]?.mimeType).toBe("image/png");
    expect(res.images[0]?.bytes.byteLength).toBe(TINY_PNG_BYTES.byteLength);
  });

  test("router: image_gen 槽位严格不回落 chat、目录内置 gemini-nano-banana-3 且检测连接走 probe", async () => {
    const cfg = makeBaseConfig();
    cfg.llm = {
      providers: {
        "google-main": {
          kind: "google",
          authMode: "api_key",
          baseUrl: "https://relay.example.test",
        },
      },
      slots: {
        chat: { provider: "google-main", model: "gemini-2.5-pro" },
      },
      thinking: { enabled: true },
    };

    const creds = {
      apiKeys: { "google-main": "AIza-test-key-123" },
      channelTokens: {},
    };

    // 未配置 image_gen 时绝不回落 chat
    const missing = resolveByokSlot(cfg, creds, "image_gen");
    expect(missing.ok).toBe(false);

    // 显式配置 image_gen 后正常解析
    cfg.llm.slots.image_gen = { provider: "google-main", model: "gemini-nano-banana-3" };
    const resolved = resolveByokSlot(cfg, creds, "image_gen");
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.slot.modelId).toBe("gemini-nano-banana-3");
      expect(resolved.slot.kind).toBe("google");
    }

    // discoverProviderModels 自动包含内置 gemini-nano-banana-3
    const emptyModelsFetch = (async () =>
      new Response(JSON.stringify({ models: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

    const discovered = await discoverProviderModels(cfg, creds, "google-main", emptyModelsFetch);
    expect(discovered.some((m) => m.id === "gemini-nano-banana-3")).toBe(true);

    // testModelConnection 识别生图模型：TEXT probe 400 时自动回落 1K 生图 probe
    let probeCalls = 0;
    const probeFetch = (async () => {
      probeCalls += 1;
      if (probeCalls === 1) {
        return new Response("TEXT-only unsupported", { status: 400 });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: "image/png", data: TINY_PNG_BASE64 } }],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const probeResult = await testModelConnection({
      config: cfg,
      creds,
      providerId: "google-main",
      modelId: "gemini-nano-banana-3",
      fetchImpl: probeFetch,
    });
    expect(probeResult.ok).toBe(true);
    expect(probeCalls).toBe(2);

    // 回归：中转站 HTTP 200 包装 { error } 时，probe 与 generate 均须识别并脱敏报错，绝不误报连通
    const wrappedErrFetch = (async () =>
      new Response(
        JSON.stringify({ error: { message: "bad key AIzaSySecretTokenShouldRedact1234567890" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;
    const wrappedProbeRes = await testModelConnection({
      config: cfg,
      creds,
      providerId: "google-main",
      modelId: "models/gemini-nano-banana-3",
      fetchImpl: wrappedErrFetch,
    });
    expect(wrappedProbeRes.ok).toBe(false);
    expect(wrappedProbeRes.error).toContain("Google 生图接口返回错误");
    expect(wrappedProbeRes.error).not.toContain("AIzaSySecretTokenShouldRedact1234567890");

    const client200Err = new GoogleImageGenClient({
      apiKey: "AIza-fake-banana-key",
      modelId: "gemini-nano-banana-3",
      fetchImpl: wrappedErrFetch,
    });
    await expect(client200Err.generate({ purpose: "image_gen", prompt: "画一只猫" })).rejects.toThrow(/error=/);
  });
});

describe("内联图标签 [image:media:<hash>] 流式解析与块渲染", () => {
  test("跨分片解析 [image:media:<hash>] 与 [image:<hash>]，自动跳过代码块与行内反引号", () => {
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);
    const parser = new StickerTagStreamParser();

    const chunks = [
      "给你看刚画的：",
      "[ima",
      `ge:media:${hashA.slice(0, 20)}`,
      `${hashA.slice(20)}]`,
      " 还有示例 `[image:media:",
      `${hashB}]\` 不该被解析。\n`,
      "```md\n",
      `[image:media:${hashB}]\n`,
      "```\n",
      `第二张：[image:${hashB}]`,
    ];

    const pieces = [...chunks.flatMap((c) => parser.push(c)), ...parser.flush()];
    const imageTags = pieces.filter((p) => p.type === "image_tag");
    expect(imageTags).toEqual([
      { type: "image_tag", hash: hashA },
      { type: "image_tag", hash: hashB },
    ]);

    const combinedText = pieces
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("");
    expect(combinedText).toContain(`\`[image:media:${hashB}]\``);
    expect(combinedText).toContain("```md\n");
  });

  test("renderBlocksForHistory / renderBlocksReadable / parseMessageBlocks 支持 image 块", () => {
    const hash = "c".repeat(64);
    const blocks = parseMessageBlocks([
      { type: "text", text: "画好了！" },
      { type: "image", hash: hash.toUpperCase(), url: `/api/v1/media/${hash}` },
      { type: "image", hash: "not-a-hash", url: "/api/v1/media/bad" },
    ]);
    expect(blocks).toEqual([
      { type: "text", text: "画好了！" },
      { type: "image", hash, url: `/api/v1/media/${hash}` },
    ]);
    expect(renderBlocksForHistory(blocks!)).toBe(`画好了！\n[image:media:${hash}]`);
    expect(renderBlocksReadable(blocks!)).toBe(`画好了！ [图片 media:${hash}]`);
  });
});

describe("generate_image 工具与 DirectEngine 端到端出图流", () => {
  test("generate_image 持久化存入 MediaStore、支持 preview 开关与参考图，并在回复中透出 [image:media:<hash>]", async () => {
    const dataDir = await makeTempDir("psyber-image-gen-");
    const clock = new VirtualClock(Date.UTC(2026, 11, 10, 10, 0, 0), "Asia/Shanghai");
    const mockChat = new MockChatModel();
    const genRequests: ImageGenRequest[] = [];

    const fakeImageGen: ImageGenClient = {
      async generate(req) {
        genRequests.push(req);
        return {
          images: [{ bytes: TINY_PNG_BYTES, mimeType: "image/png" }],
          text: "完成绘制",
          modelId: "gemini-nano-banana-3",
        };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel: mockChat,
      imageGenClient: fakeImageGen,
      startHeartbeatTimer: false,
    });

    try {
      const toolCtx = {
        turnId: "turn-img-1",
        sessionId: "sess-img-1",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };

      // 1. 直接调用 generate_image（默认 preview = true）
      const res1 = await rt.registry.invoke(
        "generate_image",
        { prompt: "海边落日灯塔", aspectRatio: "16:9", imageSize: "1K" },
        toolCtx,
      );
      expect(res1.ok).toBe(true);
      expect(res1.images).toHaveLength(1);
      expect(res1.output).toContain("[image:media:<hash>]");

      const hashMatch = /media:([a-f0-9]{64})/.exec(res1.output);
      expect(hashMatch?.[1]).toBeDefined();
      const generatedHash = hashMatch![1]!;
      const meta = rt.media.get(generatedHash);
      expect(meta?.origin).toBe("creative");
      expect(meta?.pinned).toBe(false);

      // 2. preview: false + referenceMediaIds
      const res2 = await rt.registry.invoke(
        "generate_image",
        {
          prompt: "加上一只飞过的海鸥",
          referenceMediaIds: [`media:${generatedHash}`],
          preview: false,
        },
        toolCtx,
      );
      expect(res2.ok).toBe(true);
      expect(res2.images).toBeUndefined();
      expect(genRequests[1]?.referenceImages).toHaveLength(1);

      // 3. guard 拦截非法参数（aspectRatio 与非布尔 preview），且 tool_search 返回完整未截断 schema
      const badRatio = await rt.registry.invoke(
        "generate_image",
        { prompt: "测试", aspectRatio: "99:1" },
        toolCtx,
      );
      expect(badRatio.ok).toBe(false);

      const badPreview = await rt.registry.invoke(
        "generate_image",
        { prompt: "测试", preview: "false" },
        toolCtx,
      );
      expect(badPreview.ok).toBe(false);

      const searchResult = rt.registry.searchExtendedTools("generate_image 画画 生图");
      expect(searchResult).toContain("generate_image");
      expect(searchResult).not.toContain("…（已截断）");

      // 4. DirectEngine 端到端：助手通过正文 [image:media:<hash>] 发图，合法图发 SSE + 落库 blocks，缺失 hash 静默丢弃
      const missingHash = "f".repeat(64);
      mockChat.queueStream(() => [
        { type: "text_delta", delta: "刚画好了给你看看：" },
        { type: "text_delta", delta: `[image:media:${generatedHash}]` },
        { type: "text_delta", delta: `[image:media:${missingHash}]` },
        { type: "text_delta", delta: " 喜欢吗？" },
        { type: "usage", inputTokens: 100, outputTokens: 30, totalTokens: 130, stopReason: "stop" },
      ]);

      const expressions: ExpressionPayload[] = [];
      const turn = await rt.engine.runTurn({
        mode: "chat",
        userText: "把刚才那张画发给我看",
        callbacks: {
          onExpression: (payload) => {
            expressions.push(payload);
          },
        },
      });

      expect(turn.error).toBeUndefined();
      expect(expressions).toHaveLength(1);
      expect(expressions[0]?.image).toEqual({
        hash: generatedHash,
        url: `/api/v1/media/${generatedHash}`,
      });
      expect(turn.message?.metadata?.blocks).toEqual([
        { type: "text", text: "刚画好了给你看看：" },
        { type: "image", hash: generatedHash, url: `/api/v1/media/${generatedHash}` },
        { type: "text", text: "喜欢吗？" },
      ]);

      // 5. 多步工具轮中：finalStepText 自动剥离无效 [image:media:<missing>]，避免污染跨轮历史
      mockChat.queueStream(() => [
        { type: "text_delta", delta: "我先画一张。" },
        {
          type: "tool_call",
          id: "call_img_step0",
          name: "tool_call",
          args: { name: "generate_image", arguments: { prompt: "夜晚的星空灯塔" } },
        },
        { type: "usage", inputTokens: 50, outputTokens: 20, totalTokens: 70, stopReason: "toolUse" },
      ]);
      mockChat.queueStream(() => [
        { type: "text_delta", delta: `画好了：[image:media:${generatedHash}][image:media:${missingHash}]` },
        { type: "usage", inputTokens: 80, outputTokens: 20, totalTokens: 100, stopReason: "stop" },
      ]);
      const multiStepTurn = await rt.engine.runTurn({
        mode: "chat",
        userText: "再画一张星空灯塔",
      });
      expect(multiStepTurn.error).toBeUndefined();
      const finalStepText = multiStepTurn.message?.metadata?.finalStepText as string | undefined;
      expect(finalStepText).toBeDefined();
      expect(finalStepText).not.toContain(missingHash);
      expect(finalStepText).toContain(`[image:media:${generatedHash}]`);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true });
    }
  });

  test("generate_image 在 MediaStore.save 抛错（如超过 20MB 上限）时优雅返回 ok: false 而不崩溃", async () => {
    const dataDir = await makeTempDir("psyber-image-oversize-");
    const clock = new VirtualClock(Date.UTC(2026, 11, 10, 10, 0, 0), "Asia/Shanghai");
    const oversizeBytes = new Uint8Array(21 * 1024 * 1024);
    const rt = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel: new MockChatModel(),
      imageGenClient: {
        async generate() {
          return {
            images: [{ bytes: oversizeBytes, mimeType: "image/png" }],
            modelId: "gemini-nano-banana-3",
          };
        },
      },
      startHeartbeatTimer: false,
    });
    try {
      const res = await rt.registry.invoke(
        "generate_image",
        { prompt: "超大图测试" },
        {
          turnId: "turn-oversize",
          sessionId: "sess-oversize",
          mode: "chat",
          touchedMemoryPaths: new Set<string>(),
          expressionCount: 0,
          expressions: [],
        },
      );
      expect(res.ok).toBe(false);
      expect(res.output).toContain("保存生成图片失败");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true });
    }
  });
});
