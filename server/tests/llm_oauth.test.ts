import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";

import { createApp, hashBearerToken } from "../src/api/app.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { DEFAULT_CIRCADIAN_CONFIG, initDataDir, saveConfig, type PsyberConfig } from "../src/core/config.ts";
import { loadCredentials, saveCredentials } from "../src/core/credentials.ts";
import { openDatabase, runMigrations } from "../src/core/db.ts";
import type { ChatModelClient, ChatStreamChunk } from "../src/llm/client.ts";
import {
  OFFICIAL_OAUTH_PROVIDERS,
  OAuthSessionManager,
  resolveOAuthAccessToken,
  type OAuthAuthResolver,
} from "../src/llm/oauth.ts";
import {
  DynamicChatModel,
  buildPiAiChatClient,
  discoverProviderModels,
  type ResolvedByokSlot,
} from "../src/llm/router.ts";
import { EventStore } from "../src/store/events.ts";

const cleanupDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = path.join(os.tmpdir(), `psyber-oauth-test-${crypto.randomUUID()}`);
  await initDataDir(dir);
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function makeConfig(deviceAuth: string): PsyberConfig {
  return {
    instanceId: crypto.randomUUID(),
    timezone: "Asia/Shanghai",
    door: { state: "open", note: null, updatedAt: 0 },
    auth: {
      devices: [
        {
          deviceId: "dev-1",
          tokenHash: hashBearerToken(deviceAuth),
          deviceName: "Test Mac",
          platform: "macos",
          createdAt: 1_000,
          lastSeenAt: 1_000,
        },
      ],
    },
    circadian: { ...DEFAULT_CIRCADIAN_CONFIG },
  };
}

describe("官方白名单 OAuth 授权与自动续期（llm/oauth.ts + admin_routes.ts）", () => {
  test("仅放行官方白名单 openai 与 openrouter，拒绝灰区/禁区 Provider", async () => {
    const dataDir = await makeTempDir();
    const deviceAuth = "fixture-device-auth-1";
    const cfg = makeConfig(deviceAuth);
    await saveConfig(dataDir, cfg);
    const db = openDatabase(path.join(dataDir, "psyber.db"));
    const clock = new VirtualClock(1_700_000_000_000);
    runMigrations(db, clock.now());
    const events = new EventStore(db, clock);

    const app = createApp({
      version: "0.1.0-test",
      clock,
      getConfig: () => cfg,
      events,
      getActiveSessionId: () => "sess-1",
      dataDir,
      db,
    });

    const listRes = await app.request("/api/v1/llm/oauth/providers", {
      headers: { authorization: `Bearer ${deviceAuth}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { providers: Array<{ kind: string }> };
    expect(listJson.providers.map((p) => p.kind)).toEqual(["openai", "openrouter"]);
    expect(OFFICIAL_OAUTH_PROVIDERS.length).toBe(2);

    for (const forbidden of ["anthropic", "github-copilot", "openai-codex", "xai", "kimi-coding", "meta"]) {
      const res = await app.request("/api/v1/llm/oauth/start", {
        method: "POST",
        headers: {
          authorization: `Bearer ${deviceAuth}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ kind: forbidden }),
      });
      expect(res.status).toBe(400);
      const errJson = (await res.json()) as { error: { code: string } };
      expect(errJson.error.code).toBe("UNSUPPORTED_OAUTH_PROVIDER");
    }

    db.close();
  });

  test("完整 OAuth 启动 -> 手动粘贴回调 -> 落盘 0600 credentials.json + 脱敏设置 + 断开清理", async () => {
    const dataDir = await makeTempDir();
    const deviceAuth = "fixture-device-auth-2";
    const cfg = makeConfig(deviceAuth);
    await saveConfig(dataDir, cfg);
    const db = openDatabase(path.join(dataDir, "psyber.db"));
    const clock = new VirtualClock(1_700_000_000_000);
    runMigrations(db, clock.now());
    const events = new EventStore(db, clock);

    let capturedAgentName = "";
    let capturedDeviceId = "";
    const fakeResolver: OAuthAuthResolver = (kind): OAuthAuth => ({
      name: kind === "openai" ? "OpenAI (ChatGPT subscription)" : "OpenRouter OAuth",
      isSubscription: kind === "openai",
      async login(interaction, options) {
        capturedAgentName = options?.agentName ?? "";
        capturedDeviceId = options?.getDeviceId?.() ?? "";
        interaction.notify({
          type: "auth_url",
          url: `https://example.invalid/auth/${kind}`,
          instructions: "请在浏览器中完成授权",
        });
        const pasted = await interaction.prompt({
          type: "manual_code",
          message: "粘贴回调链接",
          signal: interaction.signal,
        });
        expect(pasted).toBe("fixture-callback-input");
        return {
          type: "oauth",
          access: `fixture-access-${kind}`,
          refresh: kind === "openai" ? "fixture-refresh-val" : "",
          expires: clock.now() + 3600_000,
          ...(kind === "openai" ? { clientId: "dyn-client-1" } : {}),
        };
      },
      async refresh(cred) {
        return { ...cred, access: "fixture-refreshed" };
      },
      async toAuth(cred) {
        return { apiKey: cred.access };
      },
    });

    const app = createApp({
      version: "0.1.0-test",
      clock,
      getConfig: () => cfg,
      events,
      getActiveSessionId: () => "sess-1",
      dataDir,
      db,
      oauthResolver: fakeResolver,
    });

    const startRes = await app.request("/api/v1/llm/oauth/start", {
      method: "POST",
      headers: {
        authorization: `Bearer ${deviceAuth}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "openai" }),
    });
    expect(startRes.status).toBe(202);
    const started = (await startRes.json()) as {
      sessionId: string;
      status: string;
      authUrl?: string;
      providerId: string;
    };
    expect(started.providerId).toBe("openai");
    expect(started.status).toBe("awaiting_auth");
    expect(started.authUrl).toBe("https://example.invalid/auth/openai");
    expect(capturedAgentName).toBe("Psyber");
    expect(capturedDeviceId).toMatch(/^[0-9a-f-]{36}$/i);

    const submitRes = await app.request(`/api/v1/llm/oauth/sessions/${started.sessionId}/submit`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${deviceAuth}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ input: "fixture-callback-input" }),
    });
    expect(submitRes.status).toBe(200);

    await Bun.sleep(20);
    const pollRes = await app.request(`/api/v1/llm/oauth/sessions/${started.sessionId}`, {
      headers: { authorization: `Bearer ${deviceAuth}` },
    });
    expect(pollRes.status).toBe(200);
    const polled = (await pollRes.json()) as { status: string };
    expect(polled.status).toBe("succeeded");

    const savedCreds = await loadCredentials(dataDir);
    expect(savedCreds.oauth?.openai?.access).toBe("fixture-access-openai");
    expect(savedCreds.oauth?.openai?.refresh).toBe("fixture-refresh-val");
    const stat = await fs.stat(path.join(dataDir, "credentials.json"));
    expect(stat.mode & 0o777).toBe(0o600);

    const settingsRes = await app.request("/api/v1/settings", {
      headers: { authorization: `Bearer ${deviceAuth}` },
    });
    const settingsText = await settingsRes.text();
    expect(settingsText).not.toContain("fixture-access-openai");
    expect(settingsText).not.toContain("fixture-refresh-val");
    const settingsJson = JSON.parse(settingsText) as {
      llm: { providers: Record<string, { kind: string; authMode: string; authStatus: string }> };
    };
    expect(settingsJson.llm.providers.openai).toMatchObject({
      kind: "openai",
      authMode: "oauth",
      authStatus: "configured",
    });

    const discRes = await app.request("/api/v1/llm/oauth/disconnect", {
      method: "POST",
      headers: {
        authorization: `Bearer ${deviceAuth}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ providerId: "openai" }),
    });
    expect(discRes.status).toBe(200);
    const discJson = (await discRes.json()) as {
      ok: boolean;
      hadOAuth: boolean;
      settings: { llm: { providers: Record<string, { authStatus: string }> } };
    };
    expect(discJson.hadOAuth).toBe(true);
    expect(discJson.settings.llm.providers.openai?.authStatus).toBe("unset");

    db.close();
  });

  test("过期 OAuth 令牌并发请求仅触发一次加锁续期，并自动将新令牌写入磁盘与客户端", async () => {
    const dataDir = await makeTempDir();
    const now = Date.now();
    await saveCredentials(dataDir, {
      apiKeys: {},
      oauth: {
        openai: {
          type: "oauth",
          access: "fixture-stale-1",
          refresh: "fixture-ref-1",
          expires: now - 10_000,
          clientId: "dyn-1",
        },
      },
      channelTokens: {},
    });

    let refreshCount = 0;
    const fakeResolver: OAuthAuthResolver = (): OAuthAuth => ({
      name: "OpenAI (ChatGPT subscription)",
      isSubscription: true,
      async login() {
        throw new Error("not used");
      },
      async refresh(cred: OAuthCredential) {
        refreshCount += 1;
        await Bun.sleep(25);
        return {
          ...cred,
          access: `fixture-fresh-${refreshCount}`,
          refresh: `fixture-ref-${refreshCount + 1}`,
          expires: now + 3_600_000,
        };
      },
      async toAuth(cred) {
        return { apiKey: cred.access };
      },
    });

    const tokens = await Promise.all(
      Array.from({ length: 5 }, () =>
        resolveOAuthAccessToken({
          dataDir,
          providerId: "openai",
          kind: "openai",
          oauthResolver: fakeResolver,
          nowMs: now,
        }),
      ),
    );
    expect(refreshCount).toBe(1);
    expect(tokens).toEqual([
      "fixture-fresh-1",
      "fixture-fresh-1",
      "fixture-fresh-1",
      "fixture-fresh-1",
      "fixture-fresh-1",
    ]);

    const persisted = await loadCredentials(dataDir);
    expect(persisted.oauth?.openai?.access).toBe("fixture-fresh-1");
    expect(persisted.oauth?.openai?.refresh).toBe("fixture-ref-2");

    const cfg = makeConfig("fixture-auth");
    cfg.llm = {
      providers: {
        openai: { kind: "openai", authMode: "oauth" },
      },
      slots: {
        chat: { provider: "openai", model: "gpt-5" },
      },
      thinking: { enabled: true },
    };
    const seenKeys: string[] = [];
    const dynamic = new DynamicChatModel({
      dataDir,
      getConfig: () => cfg,
      oauthResolver: fakeResolver,
      clientFactory: (slot: ResolvedByokSlot): ChatModelClient => {
        seenKeys.push(slot.apiKey);
        return {
          contextWindow: 128_000,
          async *stream(): AsyncIterable<ChatStreamChunk> {
            yield { type: "text_delta", delta: "ok" };
          },
        };
      },
    });
    const chunks: ChatStreamChunk[] = [];
    for await (const c of dynamic.stream({ purpose: "chat", systemPrompt: "sys", messages: [], tools: [] })) {
      chunks.push(c);
    }
    expect(seenKeys).toEqual(["fixture-fresh-1"]);
    expect(chunks).toEqual([{ type: "text_delta", delta: "ok" }]);
  });

  test("OpenRouter 支持 OAuth 凭证离线构造客户端与模型发现，取消会话会立刻中止登录", async () => {
    const dataDir = await makeTempDir();
    const cfg = makeConfig("fixture-auth");
    cfg.llm = {
      providers: {
        openrouter: {
          kind: "openrouter",
          authMode: "oauth",
          baseUrl: "https://openrouter.ai/api/v1",
        },
      },
      slots: {
        chat: { provider: "openrouter", model: "anthropic/claude-sonnet-4.5" },
      },
      thinking: { enabled: true },
    };

    const client = buildPiAiChatClient({
      providerId: "openrouter",
      kind: "openrouter",
      authMode: "oauth",
      modelId: "anthropic/claude-sonnet-4.5",
      apiKey: "fixture-or-key",
    });
    expect(client.contextWindow).toBeGreaterThan(0);

    const fakeFetch: typeof fetch = (async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "anthropic/claude-sonnet-4.5",
              name: "Claude Sonnet 4.5",
              context_length: 200_000,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const models = await discoverProviderModels(
      cfg,
      {
        apiKeys: {},
        oauth: {
          openrouter: {
            type: "oauth",
            access: "fixture-or-key",
            refresh: "",
            expires: Number.MAX_SAFE_INTEGER,
          },
        },
        channelTokens: {},
      },
      "openrouter",
      fakeFetch,
    );
    expect(models.some((m) => m.id === "anthropic/claude-sonnet-4.5")).toBe(true);

    let aborted = false;
    const manager = new OAuthSessionManager({
      dataDir,
      getConfig: () => cfg,
      oauthResolver: () => ({
        name: "OpenRouter OAuth",
        async login(interaction) {
          interaction.notify({ type: "auth_url", url: "https://example.invalid/openrouter" });
          await new Promise<void>((_, reject) => {
            interaction.signal.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("Login cancelled"));
            });
          });
          throw new Error("unreachable");
        },
        async refresh(c) {
          return c;
        },
        async toAuth(c) {
          return { apiKey: c.access };
        },
      }),
    });

    const session = await manager.start({ kind: "openrouter" });
    expect(session.status).toBe("awaiting_auth");
    expect(manager.cancel(session.sessionId)).toBe(true);
    expect(aborted).toBe(true);
    expect(manager.getSession(session.sessionId)?.status).toBe("cancelled");
  });

  test("OAuth 写回 provider 配置时保留 contextLimits 与 maxInlineVideoDurationSec", async () => {
    const dataDir = await makeTempDir();
    const cfg = makeConfig("fixture-auth");
    cfg.llm = {
      providers: {},
      slots: {},
      thinking: { enabled: true },
      contextLimits: { chat: 64_000 },
      maxInlineVideoDurationSec: 120,
    };
    const manager = new OAuthSessionManager({
      dataDir,
      getConfig: () => cfg,
      oauthResolver: () => ({
        name: "OpenRouter OAuth",
        async login() {
          return {
            type: "oauth",
            access: "fixture-token",
            refresh: "",
            expires: Date.now() + 60_000,
          };
        },
        async refresh(c) {
          return c;
        },
        async toAuth(c) {
          return { apiKey: c.access };
        },
      }),
    });

    const started = await manager.start({ kind: "openrouter" });
    // 等待异步 login + persistProvider 完成
    for (let i = 0; i < 50; i += 1) {
      const snap = manager.getSession(started.sessionId);
      if (snap?.status === "succeeded" || snap?.status === "failed") break;
      await Bun.sleep(10);
    }
    expect(manager.getSession(started.sessionId)?.status).toBe("succeeded");
    expect(cfg.llm?.contextLimits?.chat).toBe(64_000);
    expect(cfg.llm?.maxInlineVideoDurationSec).toBe(120);
  });
});
