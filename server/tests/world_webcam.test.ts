import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { VirtualClock } from "../src/core/clock.ts";
import { loadCredentials, type StoredCredentials } from "../src/core/credentials.ts";
import { MediaStore } from "../src/core/media.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import { synthesizeLegacyCapabilities } from "../src/llm/modality_router.ts";
import { openDatabase, runMigrations } from "../src/core/db.ts";
import { ToolRegistry, type ToolExecutionContext } from "../src/tools/registry.ts";
import { MockChatModel } from "./mocks/chat_model.ts";
import {
  isWorldWebcamReady,
  syncWorldWebcamToolRegistration,
} from "../src/extensions/world_webcam.ts";

// 1x1 合法 PNG 字节（用于离线单测通过图片解压缩与 MediaStore 校验）
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const MOCK_DETAIL_URL = "https://api.windy.com/webcams/docs";
const MOCK_PREVIEW_URL = new URL("preview.png", MOCK_DETAIL_URL).toString();
const MOCK_LOOPBACK_URL = new URL("/internal.jpg", ["http://", "127", ".0.0.1:8080"].join("")).toString();

function isWindyApiListOrDetail(url: string): boolean {
  return url.includes("/webcams/api/v3/webcams");
}

function sampleWebcamPayload(overrides?: Partial<Record<string, unknown>>) {
  return {
    webcamId: 1234567890,
    title: "Reykjavik Harbor Sunset",
    status: "active",
    lastUpdatedOn: "2026-12-23T15:30:00.000Z",
    location: {
      city: "Reykjavik",
      region: "Capital Region",
      country: "Iceland",
      country_code: "IS",
      latitude: 64.1466,
      longitude: -21.9426,
    },
    categories: [
      { id: "harbor", name: "Harbor" },
      { id: "city", name: "City" },
    ],
    images: {
      current: {
        preview: MOCK_PREVIEW_URL,
      },
    },
    urls: {
      detail: MOCK_DETAIL_URL,
    },
    ...overrides,
  };
}

function makeCreds(windyApiKey?: string): StoredCredentials {
  return {
    apiKeys: {},
    channelTokens: {},
    ...(windyApiKey ? { windyApiKey } : {}),
  };
}

function makeCtx(turnId: string): ToolExecutionContext {
  return {
    turnId,
    sessionId: "s_test",
    mode: "chat",
    touchedMemoryPaths: new Set<string>(),
    expressionCount: 0,
    expressions: [],
  };
}

describe("world_webcam 内置看风景工具", () => {
  test("按 windyApiKey 动态注册与注销 Tier 3 工具", () => {
    const registry = new ToolRegistry();
    const deps = {
      loadCredentials: async (): Promise<StoredCredentials> => makeCreds(),
    };

    expect(isWorldWebcamReady(makeCreds())).toBe(false);
    expect(syncWorldWebcamToolRegistration(registry, makeCreds(), deps)).toBe(false);
    expect(registry.get("world_webcam")).toBeUndefined();

    const creds = makeCreds("windy_demo_key");
    expect(isWorldWebcamReady(creds)).toBe(true);
    expect(syncWorldWebcamToolRegistration(registry, creds, deps)).toBe(true);

    const tool = registry.get("world_webcam");
    expect(tool).toBeDefined();
    expect(tool?.tier).toBe(3);
    expect(tool?.security).toBe("auto");

    expect(syncWorldWebcamToolRegistration(registry, makeCreds(), deps)).toBe(false);
    expect(registry.get("world_webcam")).toBeUndefined();
  });

  test("list 模式携带 x-windy-api-key、过滤离线摄像头且不下载图片", async () => {
    const registry = new ToolRegistry();
    const seenRequests: Array<{ url: string; apiKey: string | null }> = [];
    const creds = makeCreds("windy_secret_abc");

    syncWorldWebcamToolRegistration(registry, creds, {
      loadCredentials: async () => creds,
      urlGuard: { skipDnsLookup: true },
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const headers = new Headers(init?.headers);
        seenRequests.push({ url, apiKey: headers.get("x-windy-api-key") });
        return new Response(
          JSON.stringify({
            webcams: [
              sampleWebcamPayload(),
              sampleWebcamPayload({ webcamId: 999, title: "Offline Cam", status: "inactive" }),
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const res = await registry.invoke(
      "world_webcam",
      { mode: "list", country: "is", category: "harbor", count: 5 },
      makeCtx("t1"),
    );

    expect(res.ok).toBe(true);
    expect(res.images).toBeUndefined();
    expect(seenRequests.length).toBe(1);
    expect(seenRequests[0]?.apiKey).toBe("windy_secret_abc");
    expect(seenRequests[0]?.url).toContain("countries=IS");
    expect(seenRequests[0]?.url).toContain("categories=harbor");
    expect(res.output).toContain("Reykjavik Harbor Sunset");
    expect(res.output).toContain(MOCK_DETAIL_URL);
    expect(res.output).not.toContain("Offline Cam");
  });

  test("view 模式直看实景图、命中 5 分钟 TTL 缓存，并在 shareable=true 时落盘 MediaStore", async () => {
    const dir = await makeTempDir("psyber-webcam-media-");
    const clock = new VirtualClock(Date.parse("2026-12-23T16:00:00Z"));
    const db = openDatabase(path.join(dir, "psyber.sqlite"));
    runMigrations(db, clock.now());
    try {
    const media = new MediaStore(db, dir);
    const registry = new ToolRegistry();
    const creds = makeCreds("windy_secret_view");

    let apiCalls = 0;
    let imgCalls = 0;

    syncWorldWebcamToolRegistration(registry, creds, {
      loadCredentials: async () => creds,
      media,
      clock,
      urlGuard: { skipDnsLookup: true },
      getChatCapabilities: () => synthesizeLegacyCapabilities({ supportsImage: true }),
      randomImpl: () => 0,
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (isWindyApiListOrDetail(url)) {
          apiCalls += 1;
          return new Response(JSON.stringify(sampleWebcamPayload()), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        imgCalls += 1;
        return new Response(TINY_PNG, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }) as typeof fetch,
    });

    const first = await registry.invoke(
      "world_webcam",
      { webcamId: "1234567890", shareable: true },
      makeCtx("t1"),
    );

    expect(first.ok).toBe(true);
    expect(first.images?.length).toBe(1);
    const savedHashMatch = first.output.match(/\[image:media:([a-f0-9]{64})\]/);
    expect(savedHashMatch).not.toBeNull();
    expect(first.output).toContain(MOCK_DETAIL_URL);
    expect(apiCalls).toBe(1);
    expect(imgCalls).toBe(1);

    // 同一 webcamId 在 5 分钟内复用元数据缓存，不重复打 Windy API
    clock.advance(60_000);
    const second = await registry.invoke("world_webcam", { webcamId: "1234567890" }, makeCtx("t2"));
    expect(second.ok).toBe(true);
    expect(apiCalls).toBe(1);
    expect(imgCalls).toBe(2);
    expect(second.output).not.toContain("[image:media:");
    } finally {
      db.close();
    }
  });

  test("纯文本主模型下自动走 digest 视觉摘要代理路由", async () => {
    const registry = new ToolRegistry();
    const creds = makeCreds("windy_secret_digest");
    let digestCalled = 0;

    syncWorldWebcamToolRegistration(registry, creds, {
      loadCredentials: async () => creds,
      urlGuard: { skipDnsLookup: true },
      getChatCapabilities: () => synthesizeLegacyCapabilities({ supportsImage: false }),
      getSyncProxyCapabilities: () => synthesizeLegacyCapabilities({ supportsImage: true }),
      mediaDigestClient: {
        canSummarizeModality: () => true,
        getCapabilities: () => synthesizeLegacyCapabilities({ supportsImage: true }),
        async summarizeImage() {
          digestCalled += 1;
          return "港湾上空飘着粉橘色晚霞，水面平静，几艘渔船停泊在码头。";
        },
        async summarizeVideo() {
          return null;
        },
        async summarizeAudio() {
          return null;
        },
      },
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (isWindyApiListOrDetail(url)) {
          return new Response(JSON.stringify(sampleWebcamPayload()), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(TINY_PNG, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }) as typeof fetch,
    });

    const res = await registry.invoke("world_webcam", { webcamId: "1234567890" }, makeCtx("t3"));
    expect(res.ok).toBe(true);
    expect(res.images).toBeUndefined();
    expect(digestCalled).toBe(1);
    expect(res.output).toContain("港湾上空飘着粉橘色晚霞");
  });

  test("401/429 错误处理、非图片 MIME 拒绝与 SSRF 内网图片拦截", async () => {
    const creds = makeCreds("windy_super_secret_key");

    // 1) 401 无效 Key
    const reg401 = new ToolRegistry();
    syncWorldWebcamToolRegistration(reg401, creds, {
      loadCredentials: async () => creds,
      fetchImpl: (async () => new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch,
    });
    const res401 = await reg401.invoke("world_webcam", { webcamId: "123" }, makeCtx("t4"));
    expect(res401.ok).toBe(false);
    expect(res401.output).toContain("401/403");
    expect(res401.output).not.toContain("windy_super_secret_key");

    // 2) 429 限流
    const reg429 = new ToolRegistry();
    syncWorldWebcamToolRegistration(reg429, creds, {
      loadCredentials: async () => creds,
      fetchImpl: (async () => new Response("Too Many Requests", { status: 429 })) as unknown as typeof fetch,
    });
    const res429 = await reg429.invoke("world_webcam", { webcamId: "123" }, makeCtx("t5"));
    expect(res429.ok).toBe(false);
    expect(res429.output).toContain("429");

    // 3) 非图片 MIME 与 SVG 拒绝
    const regHtml = new ToolRegistry();
    syncWorldWebcamToolRegistration(regHtml, creds, {
      loadCredentials: async () => creds,
      urlGuard: { skipDnsLookup: true },
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (isWindyApiListOrDetail(url)) {
          return new Response(JSON.stringify(sampleWebcamPayload()), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("<html>not an image</html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }) as typeof fetch,
    });
    const resHtml = await regHtml.invoke("world_webcam", { webcamId: "1234567890" }, makeCtx("t6"));
    expect(resHtml.ok).toBe(false);
    expect(resHtml.output).toContain("不支持的图片 MIME");

    const regSvg = new ToolRegistry();
    let svgBodyCancelled = false;
    syncWorldWebcamToolRegistration(regSvg, creds, {
      loadCredentials: async () => creds,
      urlGuard: { skipDnsLookup: true },
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (isWindyApiListOrDetail(url)) {
          return new Response(JSON.stringify(sampleWebcamPayload()), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const stream = new ReadableStream({
          cancel() {
            svgBodyCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "image/svg+xml" },
        });
      }) as typeof fetch,
    });
    const resSvg = await regSvg.invoke("world_webcam", { webcamId: "1234567890" }, makeCtx("t6b"));
    expect(resSvg.ok).toBe(false);
    expect(resSvg.output).toContain("image/svg+xml");
    expect(svgBodyCancelled).toBe(true);

    // 4) SSRF 内网图片地址拦截（不触发图片 fetch）
    let ssrfFetchAttempted = false;
    const regSsrf = new ToolRegistry();
    syncWorldWebcamToolRegistration(regSsrf, creds, {
      loadCredentials: async () => creds,
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (isWindyApiListOrDetail(url)) {
          return new Response(
            JSON.stringify(
              sampleWebcamPayload({
                images: { current: { preview: MOCK_LOOPBACK_URL } },
              }),
            ),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        ssrfFetchAttempted = true;
        return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
      }) as typeof fetch,
    });
    const resSsrf = await regSsrf.invoke("world_webcam", { webcamId: "1234567890" }, makeCtx("t7"));
    expect(resSsrf.ok).toBe(false);
    expect(ssrfFetchAttempted).toBe(false);
    expect(resSsrf.output).toContain("不安全的图片地址");
  });

  test("多图混排（direct + fallback）保留全部信息、401 失效缓存、随机页回退、detail 协议清洗与摘要指令隔离", async () => {
    const creds = makeCreds("windy_secret_regress");

    // 1) 摘要路由接收 instruction 而非 contextHint，且不与网络超时信号耦合
    let capturedInstruction: string | undefined;
    let capturedContextHint: string | undefined;
    let capturedSignalAborted: boolean | undefined;
    const regDigest = new ToolRegistry();
    syncWorldWebcamToolRegistration(regDigest, creds, {
      loadCredentials: async () => creds,
      urlGuard: { skipDnsLookup: true },
      getChatCapabilities: () => synthesizeLegacyCapabilities({ supportsImage: false }),
      getSyncProxyCapabilities: () => synthesizeLegacyCapabilities({ supportsImage: true }),
      timeoutMs: 200,
      mediaDigestClient: {
        canSummarizeModality: () => true,
        getCapabilities: () => synthesizeLegacyCapabilities({ supportsImage: true }),
        async summarizeImage(req) {
          capturedInstruction = req.instruction;
          capturedContextHint = req.contextHint;
          capturedSignalAborted = req.signal?.aborted ?? false;
          return "海面晴朗微风。";
        },
        async summarizeVideo() {
          return null;
        },
        async summarizeAudio() {
          return null;
        },
      },
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (isWindyApiListOrDetail(url)) {
          return new Response(
            JSON.stringify(
              sampleWebcamPayload({
                urls: { detail: "javascript:alert(1)" },
              }),
            ),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
      }) as typeof fetch,
    });
    const resDigest = await regDigest.invoke("world_webcam", { webcamId: "1234567890" }, makeCtx("r1"));
    expect(resDigest.ok).toBe(true);
    expect(capturedInstruction).toContain("Reykjavik Harbor Sunset");
    expect(capturedContextHint).toBeUndefined();
    expect(capturedSignalAborted).toBe(false);
    expect(resDigest.output).toContain("https://www.windy.com/webcams/1234567890");
    expect(resDigest.output).not.toContain("javascript:");

    // 2) count=2 时若第 1 张 direct、第 2 张超限降级，保留第 2 张说明且标明附图归属
    const camA = sampleWebcamPayload({
      webcamId: 101,
      title: "Cam Alpha",
      images: { current: { preview: "https://api.windy.com/alpha.png" } },
    });
    const camB = sampleWebcamPayload({
      webcamId: 102,
      title: "Cam Beta",
      images: { current: { preview: "https://api.windy.com/beta.png" } },
    });
    // 构造 4MB 非合法 PNG 字节（sips/magick 无法转码，触发超过 Anthropic 3.5MB 硬上限降级到视觉摘要代理）
    const oversizedPseudoPng = Buffer.alloc(4 * 1024 * 1024, 0xff);
    const regMixedOversized = new ToolRegistry();
    syncWorldWebcamToolRegistration(regMixedOversized, creds, {
      loadCredentials: async () => creds,
      urlGuard: { skipDnsLookup: true },
      randomImpl: () => 0,
      getChatCapabilities: () => ({
        providerId: "test",
        modelId: "test",
        api: "anthropic-messages",
        text: { status: "supported" },
        image: { status: "supported", source: "heuristic" },
        audio: { status: "unsupported", source: "heuristic" },
        video: { status: "unsupported", source: "heuristic" },
        toolCall: "supported",
        reasoning: false,
      }),
      getSyncProxyCapabilities: () => synthesizeLegacyCapabilities({ supportsImage: true }),
      mediaDigestClient: {
        canSummarizeModality: () => true,
        getCapabilities: () => synthesizeLegacyCapabilities({ supportsImage: true }),
        async summarizeImage() {
          return "远处雪山云雾缭绕。";
        },
        async summarizeVideo() {
          return null;
        },
        async summarizeAudio() {
          return null;
        },
      },
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (isWindyApiListOrDetail(url)) {
          return new Response(JSON.stringify({ webcams: [camA, camB] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("alpha.png")) {
          return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
        }
        return new Response(oversizedPseudoPng, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }) as typeof fetch,
    });
    const resMixed = await regMixedOversized.invoke(
      "world_webcam",
      { country: "IS", count: 2 },
      makeCtx("r2"),
    );
    expect(resMixed.ok).toBe(true);
    expect(resMixed.images?.length).toBe(1);
    expect(resMixed.output).toContain("Cam Alpha");
    expect(resMixed.output).toContain("已附第 1 张实景原图");
    expect(resMixed.output).toContain("Cam Beta");
    expect(resMixed.output).toContain("远处雪山云雾缭绕");

    // 3) 预览图返回 403 时清掉 5 分钟 API 缓存，下次调用重新请求 Windy API
    let apiCount403 = 0;
    let imgAttempt = 0;
    const clock = new VirtualClock(Date.parse("2026-12-23T16:00:00Z"));
    const regCacheBust = new ToolRegistry();
    syncWorldWebcamToolRegistration(regCacheBust, creds, {
      loadCredentials: async () => creds,
      clock,
      urlGuard: { skipDnsLookup: true },
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (isWindyApiListOrDetail(url)) {
          apiCount403 += 1;
          return new Response(JSON.stringify(sampleWebcamPayload()), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        imgAttempt += 1;
        if (imgAttempt === 1) {
          return new Response("Forbidden", { status: 403 });
        }
        return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
      }) as typeof fetch,
    });
    const first403 = await regCacheBust.invoke("world_webcam", { webcamId: "1234567890" }, makeCtx("r3a"));
    expect(first403.ok).toBe(false);
    expect(apiCount403).toBe(1);
    clock.advance(5_000);
    const secondOk = await regCacheBust.invoke("world_webcam", { webcamId: "1234567890" }, makeCtx("r3b"));
    expect(secondOk.ok).toBe(true);
    expect(apiCount403).toBe(2);

    // 4) 无筛选随机页仅包含离线摄像头时，自动回退 offset=0
    const seenOffsets: string[] = [];
    const regFallback = new ToolRegistry();
    syncWorldWebcamToolRegistration(regFallback, creds, {
      loadCredentials: async () => creds,
      urlGuard: { skipDnsLookup: true },
      randomImpl: () => 0.5, // initialOffset = 250
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        if (isWindyApiListOrDetail(url.toString())) {
          const offset = url.searchParams.get("offset") ?? "0";
          seenOffsets.push(offset);
          if (offset === "250") {
            return new Response(
              JSON.stringify({
                webcams: [sampleWebcamPayload({ webcamId: 200, status: "inactive" })],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ webcams: [sampleWebcamPayload({ webcamId: 201 })] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(TINY_PNG, { status: 200, headers: { "content-type": "image/png" } });
      }) as typeof fetch,
    });
    const resFallback = await regFallback.invoke("world_webcam", {}, makeCtx("r4"));
    expect(resFallback.ok).toBe(true);
    expect(seenOffsets).toEqual(["250", "0"]);

    // 5) tool_search 压缩后仍保留 mode=list 与 shareable / media:<hash> 关键信息
    const searchOut = regFallback.searchExtendedTools("world_webcam");
    expect(searchOut).toContain("list");
    expect(searchOut).toContain("shareable");
    expect(searchOut).toContain("media:<hash>");
  });

  test("GET/PATCH /api/v1/settings 读写 windyApiKey 并热同步 world_webcam 注册状态", async () => {
    const dir = await makeTempDir("psyber-webcam-settings-");
    const server = await bootPsyberRuntime({
      dataDir: dir,
      promptsDir: path.resolve(import.meta.dir, "../../prompts"),
      clock: new VirtualClock(Date.parse("2026-12-23T16:00:00Z")),
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
    });
    try {
      const pairRes = await server.app.request("/api/v1/auth/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: server.pairing.issueCode().code,
          deviceName: "TestMac",
          platform: "macos",
        }),
      });
      const pairJson = (await pairRes.json()) as { token: string };
      const auth = { authorization: `Bearer ${pairJson.token}` };

      // 初始未配置
      const get1 = await server.app.request("/api/v1/settings", { headers: auth });
      expect(get1.status).toBe(200);
      const snap1 = (await get1.json()) as {
        worldWebcam: { windyKeyConfigured: boolean };
        tools: Array<{ name: string; tier: number }>;
      };
      expect(snap1.worldWebcam.windyKeyConfigured).toBe(false);
      expect(snap1.tools.some((t) => t.name === "world_webcam")).toBe(false);

      // 配置 Windy Key
      const patch1 = await server.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          worldWebcamSecrets: { windyApiKey: "windy_live_test_key_999" },
        }),
      });
      expect(patch1.status).toBe(200);
      const patch1Text = await patch1.text();
      expect(patch1Text).not.toContain("windy_live_test_key_999");
      const patch1Body = JSON.parse(patch1Text) as {
        ok: boolean;
        settings: {
          worldWebcam: { windyKeyConfigured: boolean };
          tools: Array<{ name: string; tier: number }>;
        };
      };
      expect(patch1Body.ok).toBe(true);
      expect(patch1Body.settings.worldWebcam.windyKeyConfigured).toBe(true);
      const regTool = patch1Body.settings.tools.find((t) => t.name === "world_webcam");
      expect(regTool).toBeDefined();
      expect(regTool?.tier).toBe(3);

      const savedCreds = await loadCredentials(dir);
      expect(savedCreds.windyApiKey).toBe("windy_live_test_key_999");

      // 清除 Windy Key
      const patch2 = await server.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          worldWebcamSecrets: { windyApiKey: null },
        }),
      });
      expect(patch2.status).toBe(200);
      const patch2Body = (await patch2.json()) as {
        ok: boolean;
        settings: {
          worldWebcam: { windyKeyConfigured: boolean };
          tools: Array<{ name: string }>;
        };
      };
      expect(patch2Body.ok).toBe(true);
      expect(patch2Body.settings.worldWebcam.windyKeyConfigured).toBe(false);
      expect(patch2Body.settings.tools.some((t) => t.name === "world_webcam")).toBe(false);

      const clearedCreds = await loadCredentials(dir);
      expect(clearedCreds.windyApiKey).toBeUndefined();

      // GET /api/v1/media/:hash 返回 X-Content-Type-Options: nosniff
      const uploadRes = await server.app.request("/api/v1/media", {
        method: "POST",
        headers: auth,
        body: (() => {
          const fd = new FormData();
          fd.append("file", new Blob([TINY_PNG], { type: "image/png" }), "tiny.png");
          return fd;
        })(),
      });
      expect(uploadRes.status).toBe(200);
      const uploaded = (await uploadRes.json()) as { url: string };
      const mediaRes = await server.app.request(uploaded.url, { headers: auth });
      expect(mediaRes.status).toBe(200);
      expect(mediaRes.headers.get("x-content-type-options")).toBe("nosniff");
    } finally {
      await server.stop();
    }
  });
});
