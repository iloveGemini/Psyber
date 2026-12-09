import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { VirtualClock } from "../src/core/clock.ts";
import { loadCredentials } from "../src/core/credentials.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function pairClient(rt: Awaited<ReturnType<typeof bootPsyberRuntime>>): Promise<string> {
  const code = rt.pairing.issueCode().code;
  const res = await rt.app.request("/api/v1/auth/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, deviceName: "TestMac", platform: "macos" }),
  });
  const json = (await res.json()) as { token: string };
  return json.token;
}

describe("内置原生 Tier 1 联网搜索（web_search / Tavily）与 Tier 1 工具分层冻结", () => {
  test("未配 Key 时 web_search 不占 Tier 1，配置 Key 后热注册且顺序冻结，关闭/清 Key 立即注销，支持离线搜索与错误脱敏", async () => {
    const dataDir = await makeTempDir("psyber-web-search-");
    const clock = new VirtualClock(Date.UTC(2026, 11, 9, 4, 0, 0), "Asia/Shanghai");
    const mockChat = new MockChatModel();

    const fetchRequests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    let fetchMode: "ok" | "401" | "429" | "timeout" = "ok";

    const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers: Record<string, string> = {};
      if (init?.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headers[k.toLowerCase()] = v;
        }
      }
      const parsedBody =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      fetchRequests.push({ url, headers, body: parsedBody });

      if (fetchMode === "401") {
        return new Response(JSON.stringify({ detail: "Invalid API key tvly-secret-leak" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      if (fetchMode === "429") {
        return new Response("rate limited", { status: 429 });
      }
      if (fetchMode === "timeout") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return new Response(
        JSON.stringify({
          answer: "上海明天晴转多云，气温 8–15℃。",
          results: [
            {
              title: "上海明日天气预报",
              url: "https://weather.example.test/shanghai",
              published_date: "2026-12-09",
              content: "预计明天白天晴到多云，早晚偏凉，微风。",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const rt = await bootPsyberRuntime({
      dataDir,
      promptsDir: PROMPTS_DIR,
      clock,
      chatModel: mockChat,
      fetchImpl: fakeFetch,
      startHeartbeatTimer: false,
    });

    try {
      const token = await pairClient(rt);
      const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };

      // 1. 未配 Tavily Key 时：Tier 1 固定 12 工具，不含 web_search 与低频 set_mood
      const initialTier1 = rt.registry.getTier1Definitions().map((t) => t.name);
      expect(initialTier1).toEqual([
        "glob",
        "grep",
        "read",
        "write",
        "edit",
        "express",
        "share",
        "fs_read",
        "fs_write",
        "fs_edit",
        "tool_search",
        "tool_call",
      ]);

      const getRes0 = await rt.app.request("/api/v1/settings", { headers: auth });
      expect(getRes0.status).toBe(200);
      const s0 = (await getRes0.json()) as {
        webSearch: {
          enabled: boolean;
          provider: string;
          defaultMaxResults: number;
          timeoutMs: number;
          tavilyKeyConfigured: boolean;
        };
      };
      expect(s0.webSearch).toEqual({
        enabled: true,
        provider: "tavily",
        defaultMaxResults: 5,
        timeoutMs: 15000,
        tavilyKeyConfigured: false,
      });

      // 2. 配置 Tavily API Key：仅写 credentials.json，绝不进 config.json 与 settings 响应，web_search 立刻热注册到 Tier 1
      const secretKey = "tvly-test-key-0123456789abcdef";
      const patchKeyRes = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({
          webSearch: { defaultMaxResults: 6, timeoutMs: 5000 },
          webSearchSecrets: { tavilyApiKey: secretKey },
        }),
      });
      expect(patchKeyRes.status).toBe(200);
      const rawPatchText = await patchKeyRes.text();
      expect(rawPatchText).not.toContain(secretKey);
      const patchJson = JSON.parse(rawPatchText) as {
        ok: boolean;
        settings: {
          webSearch: { enabled: boolean; defaultMaxResults: number; timeoutMs: number; tavilyKeyConfigured: boolean };
          tools: Array<{ name: string; tier: number; locked: boolean }>;
        };
      };
      expect(patchJson.settings.webSearch.tavilyKeyConfigured).toBe(true);
      expect(patchJson.settings.webSearch.defaultMaxResults).toBe(6);
      expect(patchJson.settings.webSearch.timeoutMs).toBe(5000);
      expect(patchJson.settings.tools.find((t) => t.name === "web_search")).toMatchObject({
        name: "web_search",
        tier: 1,
        locked: true,
      });

      const cfgRaw = await fs.readFile(path.join(dataDir, "config.json"), "utf8");
      expect(cfgRaw).not.toContain(secretKey);
      const storedCreds = await loadCredentials(dataDir);
      expect(storedCreds.tavilyApiKey).toBe(secretKey);

      const tier1WithSearch = rt.registry.getTier1Definitions().map((t) => t.name);
      expect(tier1WithSearch).toEqual([
        "glob",
        "grep",
        "read",
        "write",
        "edit",
        "express",
        "share",
        "fs_read",
        "fs_write",
        "fs_edit",
        "web_search",
        "tool_search",
        "tool_call",
      ]);

      // 3. 调用 web_search：验证请求载荷与结果格式
      const toolCtx = {
        turnId: "turn-ws-1",
        sessionId: "sess-ws-1",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };
      const okRes = await rt.registry.invoke(
        "web_search",
        { query: "上海明天天气", topic: "news", time_range: "day" },
        toolCtx,
      );
      expect(okRes.ok).toBe(true);
      expect(okRes.output).toContain("上海明天晴转多云");
      expect(okRes.output).toContain("https://weather.example.test/shanghai");
      expect(fetchRequests).toHaveLength(1);
      expect(fetchRequests[0]?.url).toBe("https://api.tavily.com/search");
      expect(fetchRequests[0]?.headers.authorization).toBe(`Bearer ${secretKey}`);
      expect(fetchRequests[0]?.body).toMatchObject({
        query: "上海明天天气",
        topic: "news",
        time_range: "day",
        max_results: 6,
      });

      // 4. 鉴权失败 401 / 频控 429 安全报错且不泄露 Key
      fetchMode = "401";
      const err401 = await rt.registry.invoke("web_search", { query: "测试鉴权" }, toolCtx);
      expect(err401.ok).toBe(false);
      expect(err401.output).toContain("鉴权失败");
      expect(err401.output).not.toContain(secretKey);

      fetchMode = "429";
      const err429 = await rt.registry.invoke("web_search", { query: "测试频控" }, toolCtx);
      expect(err429.ok).toBe(false);
      expect(err429.output).toContain("429");

      // 5. 关闭开关或清除 Key 后 web_search 立刻从 Tier 1 注销
      const disableRes = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ webSearch: { enabled: false } }),
      });
      expect(disableRes.status).toBe(200);
      expect(rt.registry.get("web_search")).toBeUndefined();

      // 重新开启后立刻恢复
      const reEnableRes = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ webSearch: { enabled: true } }),
      });
      expect(reEnableRes.status).toBe(200);
      expect(rt.registry.get("web_search")?.tier).toBe(1);

      // 清除 Key 后再次注销
      const clearRes = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ webSearchSecrets: { tavilyApiKey: null } }),
      });
      expect(clearRes.status).toBe(200);
      const cleared = (await clearRes.json()) as { settings: { webSearch: { tavilyKeyConfigured: boolean } } };
      expect(cleared.settings.webSearch.tavilyKeyConfigured).toBe(false);
      expect(rt.registry.get("web_search")).toBeUndefined();

      // 6. 参数越界校验拦截
      const badProvider = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ webSearch: { provider: "unknown" } }),
      });
      expect(badProvider.status).toBe(400);

      const badMax = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ webSearch: { defaultMaxResults: 99 } }),
      });
      expect(badMax.status).toBe(400);

      const badSecretType = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: auth,
        body: JSON.stringify({ webSearchSecrets: { tavilyApiKey: 12345 } }),
      });
      expect(badSecretType.status).toBe(400);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
