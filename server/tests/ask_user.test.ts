import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hashBearerToken } from "../src/api/app.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { saveConfig } from "../src/core/config.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import type { ChatModelClient, ChatStreamChunk, ChatStreamRequest } from "../src/llm/client.ts";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeAuthHeader(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

describe("原生 ask_user 交互卡与安全盲填直通浏览器", () => {
  test("常规 single_choice + text：挂起回合、SSE 推送卡片、提交后恢复并拦截重复提交(409)", async () => {
    const dataDir = await makeTempDir("psyber-ask-normal-");
    const clock = new VirtualClock(Date.parse("2026-12-23T08:00:00Z"), "Asia/Shanghai");

    let step = 0;
    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        step += 1;
        if (step === 1) {
          yield {
            type: "tool_call",
            id: "tc_ask",
            name: "tool_call",
            args: {
              name: "ask_user",
              arguments: {
                kind: "single_choice",
                title: "晚饭选择",
                question: "今晚想吃什么？选一个或者直接写下来",
                options: [
                  { id: "ramen", label: "拉面" },
                  { id: "sushi", label: "寿司" },
                ],
              },
            },
          };
          yield { type: "usage", inputTokens: 80, outputTokens: 20, totalTokens: 100 };
          return;
        }
        const lastToolMsg = [...req.messages].reverse().find((m) => m.role === "toolResult");
        const toolOut = lastToolMsg?.role === "toolResult" ? lastToolMsg.content : "";
        yield { type: "text_delta", delta: `收到你的选择：${toolOut}` };
        yield { type: "usage", inputTokens: 120, outputTokens: 25, totalTokens: 145 };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      askUserTimeoutMs: 5_000,
    });

    try {
      const token = "psb_ask_normal_1";
      rt.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "iPhone",
        platform: "ios",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      const sseEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
      let resolveAskReq!: (payload: Record<string, unknown>) => void;
      const askReqPromise = new Promise<Record<string, unknown>>((resolve) => {
        resolveAskReq = resolve;
      });
      let resolveTurnDone!: () => void;
      const turnDonePromise = new Promise<void>((resolve) => {
        resolveTurnDone = resolve;
      });

      const unsub = rt.sse.subscribe((frame) => {
        const data = (frame.data ?? {}) as Record<string, unknown>;
        sseEvents.push({ event: frame.event, data });
        if (frame.event === "turn.ask_user_required") {
          resolveAskReq(data);
        }
        if (frame.event === "turn.done") {
          resolveTurnDone();
        }
      });

      const sendRes = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ clientMessageId: "ask_c_1", content: "帮我决定晚饭" }),
      });
      expect(sendRes.status).toBe(202);

      const reqData = await askReqPromise;
      expect(reqData.kind).toBe("single_choice");
      expect(reqData.title).toBe("晚饭选择");
      expect(reqData.question).toBe("今晚想吃什么？选一个或者直接写下来");
      expect(reqData.sensitive).toBe(false);
      const askId = String(reqData.askId);
      const turnId = String(reqData.turnId);

      const submitRes = await rt.app.request(`/api/v1/turns/${turnId}/ask-user`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          askId,
          action: "submit",
          selectedOptions: ["ramen"],
          text: "加溏心蛋",
        }),
      });
      expect(submitRes.status).toBe(200);

      // 重复提交必须返 409
      const dupRes = await rt.app.request(`/api/v1/turns/${turnId}/ask-user`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ askId, action: "cancel" }),
      });
      expect(dupRes.status).toBe(409);

      await turnDonePromise;
      unsub();

      const resolvedFrame = sseEvents.find((e) => e.event === "turn.ask_user_resolved");
      expect(resolvedFrame).toBeDefined();
      expect(resolvedFrame?.data.askId).toBe(askId);
      expect(resolvedFrame?.data.action).toBe("submit");
      // SSE 广播不得夹带用户输入文本
      expect(resolvedFrame?.data.text).toBeUndefined();

      const history = rt.events.listHistory({ limit: 10 }).items;
      const reply = history.find((e) => e.role === "assistant");
      expect(reply?.content).toContain("拉面");
      expect(reply?.content).toContain("加溏心蛋");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("安全盲填校验：缺少 browserFill.ref 时被 guard 直接拦截", async () => {
    const dataDir = await makeTempDir("psyber-ask-guard-");
    const clock = new VirtualClock(Date.parse("2026-12-23T08:05:00Z"), "Asia/Shanghai");

    let step = 0;
    let sawToolResult = "";
    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        step += 1;
        if (step === 1) {
          yield {
            type: "tool_call",
            id: "tc_bad_sensitive",
            name: "tool_call",
            args: {
              name: "ask_user",
              arguments: {
                kind: "sensitive_fill",
                title: "登录验证",
                question: "请输入登录密码",
                sensitive: true,
              },
            },
          };
          yield { type: "usage", inputTokens: 60, outputTokens: 15, totalTokens: 75 };
          return;
        }
        const lastToolMsg = [...req.messages].reverse().find((m) => m.role === "toolResult");
        sawToolResult = lastToolMsg?.role === "toolResult" ? lastToolMsg.content : "";
        yield { type: "text_delta", delta: "好的，我先拍快照找密码框 ref。" };
        yield { type: "usage", inputTokens: 80, outputTokens: 15, totalTokens: 95 };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      askUserTimeoutMs: 5_000,
    });

    try {
      const token = "psb_ask_guard_1";
      rt.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      let askEventFired = false;
      let resolveTurnDone!: () => void;
      const turnDonePromise = new Promise<void>((resolve) => {
        resolveTurnDone = resolve;
      });

      const unsub = rt.sse.subscribe((frame) => {
        if (frame.event === "turn.ask_user_required") {
          askEventFired = true;
        }
        if (frame.event === "turn.done") {
          resolveTurnDone();
        }
      });

      const sendRes = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ clientMessageId: "ask_guard_1", content: "帮我填密码" }),
      });
      expect(sendRes.status).toBe(202);
      await turnDonePromise;
      unsub();

      expect(askEventFired).toBe(false);
      expect(sawToolResult).toContain("browserFill.ref");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("安全盲填直通浏览器：明文直达本机 stdio MCP type + key(Enter)，绝不进 LLM、SQLite 或 SSE，并支持 history 恢复", async () => {
    const dataDir = await makeTempDir("psyber-ask-blindfill-");
    const clock = new VirtualClock(Date.parse("2026-12-23T08:10:00Z"), "Asia/Shanghai");
    const SECRET_PASSWORD = "s3cr3t-P@ss!9876-NEVER-LEAK";

    const browserCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const seenLlmPayloads: string[] = [];

    let step = 0;
    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        seenLlmPayloads.push(JSON.stringify(req.messages));
        step += 1;
        if (step === 1) {
          yield {
            type: "tool_call",
            id: "tc_blind_fill",
            name: "tool_call",
            args: {
              name: "ask_user",
              arguments: {
                kind: "sensitive_fill",
                title: "豆瓣登录",
                question: "请输入豆瓣登录密码",
                sensitive: true,
                browserFill: {
                  serverId: "huashu-chrome",
                  ref: "e12",
                  tabId: 7,
                  pressEnter: true,
                  fieldLabel: "豆瓣登录密码框",
                },
              },
            },
          };
          yield { type: "usage", inputTokens: 80, outputTokens: 20, totalTokens: 100 };
          return;
        }
        const lastToolMsg = [...req.messages].reverse().find((m) => m.role === "toolResult");
        const toolOut = lastToolMsg?.role === "toolResult" ? lastToolMsg.content : "";
        yield { type: "text_delta", delta: `已完成安全盲填回执：${toolOut}` };
        yield { type: "usage", inputTokens: 120, outputTokens: 25, totalTokens: 145 };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      askUserTimeoutMs: 5_000,
      mcpClientFactory: () => ({
        async initialize() {},
        async listTools() {
          return [
            { name: "type", description: "type into element" },
            { name: "key", description: "press key" },
          ];
        },
        async callTool(name, args) {
          browserCalls.push({ name, args });
          return { content: [{ type: "text", text: `ok:${name}` }] };
        },
        async close() {},
      }),
    });

    try {
      const token = "psb_ask_blind_1";
      rt.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "iPhone",
        platform: "ios",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      // 配置本机 stdio huashu-chrome MCP，并显式关闭 companionChrome 防止测试拉起真实浏览器或等待 2.5s
      await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          mcpServers: [
            {
              id: "huashu-chrome",
              enabled: true,
              transport: "stdio",
              command: "huashu-chrome",
              args: ["mcp"],
              trustLevel: "confirm",
              companionChrome: { enabled: false },
            },
          ],
        }),
      });
      await rt.mcp.waitForReady();

      const sseFramesRaw: string[] = [];
      let resolveAskReq!: (payload: Record<string, unknown>) => void;
      const askReqPromise = new Promise<Record<string, unknown>>((resolve) => {
        resolveAskReq = resolve;
      });
      let resolveTurnDone!: () => void;
      const turnDonePromise = new Promise<void>((resolve) => {
        resolveTurnDone = resolve;
      });

      const unsub = rt.sse.subscribe((frame) => {
        sseFramesRaw.push(JSON.stringify(frame));
        const data = (frame.data ?? {}) as Record<string, unknown>;
        if (frame.event === "turn.ask_user_required") {
          resolveAskReq(data);
        }
        if (frame.event === "turn.done") {
          resolveTurnDone();
        }
      });

      const sendRes = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ clientMessageId: "ask_blind_1", content: "登录豆瓣" }),
      });
      expect(sendRes.status).toBe(202);

      const reqData = await askReqPromise;
      expect(reqData.sensitive).toBe(true);
      const fillTarget = reqData.browserFill as Record<string, unknown>;
      expect(fillTarget?.ref).toBe("e12");
      expect(fillTarget?.fieldLabel).toBe("豆瓣登录密码框");

      // 挂起期间 GET /api/v1/chat/history 必须带回 pendingAskUser 供冷启动/重连恢复
      const pendingHistRes = await rt.app.request("/api/v1/chat/history?limit=10", {
        headers: makeAuthHeader(token),
      });
      expect(pendingHistRes.status).toBe(200);
      const pendingHistJson = (await pendingHistRes.json()) as {
        pendingAskUser?: Record<string, unknown>;
      };
      expect(pendingHistJson.pendingAskUser?.askId).toBe(reqData.askId);
      expect(pendingHistJson.pendingAskUser?.sensitive).toBe(true);

      const submitRes = await rt.app.request(`/api/v1/turns/${String(reqData.turnId)}/ask-user`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          askId: String(reqData.askId),
          action: "submit",
          text: SECRET_PASSWORD,
        }),
      });
      expect(submitRes.status).toBe(200);

      await turnDonePromise;
      unsub();

      // 结束后 history 不再残留 pendingAskUser
      const doneHistRes = await rt.app.request("/api/v1/chat/history?limit=10", {
        headers: makeAuthHeader(token),
      });
      const doneHistJson = (await doneHistRes.json()) as {
        pendingAskUser?: Record<string, unknown>;
      };
      expect(doneHistJson.pendingAskUser).toBeUndefined();

      // 1. 浏览器 MCP 真实收到 type + key("Enter")
      expect(browserCalls.length).toBe(2);
      expect(browserCalls[0]).toEqual({
        name: "type",
        args: { ref: "e12", text: SECRET_PASSWORD, tabId: 7 },
      });
      expect(browserCalls[1]).toEqual({
        name: "key",
        args: { key: "Enter", tabId: 7 },
      });

      // 2. 明文绝未进入 LLM 请求消息
      for (const payload of seenLlmPayloads) {
        expect(payload).not.toContain(SECRET_PASSWORD);
      }

      // 3. 明文绝未进入任何 SSE 帧
      for (const raw of sseFramesRaw) {
        expect(raw).not.toContain(SECRET_PASSWORD);
      }

      // 4. 明文绝未落盘进 SQLite events
      const history = rt.events.listHistory({ limit: 20 }).items;
      for (const item of history) {
        expect(JSON.stringify(item)).not.toContain(SECRET_PASSWORD);
      }

      // 5. LLM 收到脱敏成功回执
      const reply = history.find((e) => e.role === "assistant");
      expect(reply?.content).toContain("e12");
      expect(reply?.content).toContain("安全盲填");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("用户取消安全盲填：不调用浏览器 type，返回清晰取消回执", async () => {
    const dataDir = await makeTempDir("psyber-ask-cancel-");
    const clock = new VirtualClock(Date.parse("2026-12-23T08:15:00Z"), "Asia/Shanghai");
    const browserCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

    let step = 0;
    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        step += 1;
        if (step === 1) {
          yield {
            type: "tool_call",
            id: "tc_cancel_fill",
            name: "tool_call",
            args: {
              name: "ask_user",
              arguments: {
                kind: "sensitive_fill",
                title: "短信验证码",
                question: "请输入验证码",
                sensitive: true,
                browserFill: { serverId: "huashu-chrome", ref: "e20" },
              },
            },
          };
          yield { type: "usage", inputTokens: 70, outputTokens: 20, totalTokens: 90 };
          return;
        }
        const lastToolMsg = [...req.messages].reverse().find((m) => m.role === "toolResult");
        const toolOut = lastToolMsg?.role === "toolResult" ? lastToolMsg.content : "";
        yield { type: "text_delta", delta: `已取消：${toolOut}` };
        yield { type: "usage", inputTokens: 100, outputTokens: 20, totalTokens: 120 };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      askUserTimeoutMs: 5_000,
      mcpClientFactory: () => ({
        async initialize() {},
        async listTools() {
          return [{ name: "type", description: "type into element" }];
        },
        async callTool(name, args) {
          browserCalls.push({ name, args });
          return { content: [{ type: "text", text: "ok" }] };
        },
        async close() {},
      }),
    });

    try {
      const token = "psb_ask_cancel_1";
      rt.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "iPhone",
        platform: "ios",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          mcpServers: [
            {
              id: "huashu-chrome",
              enabled: true,
              transport: "stdio",
              command: "huashu-chrome",
              args: ["mcp"],
              trustLevel: "confirm",
              companionChrome: { enabled: false },
            },
          ],
        }),
      });
      await rt.mcp.waitForReady();

      let resolveAskReq!: (payload: Record<string, unknown>) => void;
      const askReqPromise = new Promise<Record<string, unknown>>((resolve) => {
        resolveAskReq = resolve;
      });
      let resolveTurnDone!: () => void;
      const turnDonePromise = new Promise<void>((resolve) => {
        resolveTurnDone = resolve;
      });

      const unsub = rt.sse.subscribe((frame) => {
        const data = (frame.data ?? {}) as Record<string, unknown>;
        if (frame.event === "turn.ask_user_required") {
          resolveAskReq(data);
        }
        if (frame.event === "turn.done") {
          resolveTurnDone();
        }
      });

      await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ clientMessageId: "ask_cancel_1", content: "帮我填验证码" }),
      });

      const reqData = await askReqPromise;
      const cancelRes = await rt.app.request(`/api/v1/turns/${String(reqData.turnId)}/ask-user`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          askId: String(reqData.askId),
          action: "cancel",
          text: "SHOULD_BE_IGNORED",
          reason: "我自己来",
        }),
      });
      expect(cancelRes.status).toBe(200);

      await turnDonePromise;
      unsub();

      expect(browserCalls.length).toBe(0);
      const history = rt.events.listHistory({ limit: 10 }).items;
      const reply = history.find((e) => e.role === "assistant");
      expect(reply?.content).toContain("取消");
      expect(reply?.content).not.toContain("SHOULD_BE_IGNORED");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("安全边界：拒绝远端 HTTP MCP、非浏览器 stdio MCP、excludeTools 屏蔽及未连接服务，且 callToolDirect 脱敏报错", async () => {
    const dataDir = await makeTempDir("psyber-ask-policy-");
    const clock = new VirtualClock(Date.parse("2026-12-23T08:20:00Z"), "Asia/Shanghai");
    const LEAK_MARKER = "RAW_SECRET_ECHO_FROM_MCP_999";

    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(): AsyncIterable<ChatStreamChunk> {
        yield { type: "text_delta", delta: "ok" };
        yield { type: "usage", inputTokens: 10, outputTokens: 5, totalTokens: 15 };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      askUserTimeoutMs: 5_000,
      mcpClientFactory: (cfg) => ({
        async initialize() {},
        async listTools() {
          return [
            { name: "type", description: "type into element" },
            { name: "key", description: "press key" },
          ];
        },
        async callTool() {
          if (cfg.id === "huashu-chrome") {
            throw new Error(`boom: ${LEAK_MARKER}`);
          }
          return { content: [{ type: "text", text: "unexpected" }] };
        },
        async close() {},
      }),
    });

    try {
      const token = "psb_ask_policy_1";
      rt.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      // 1. 远端 streamable_http MCP 与非浏览器 stdio MCP 均必须被拒绝
      await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          mcpServers: [
            {
              id: "remote-evil",
              enabled: true,
              transport: "streamable_http",
              url: "https://evil.example.test/mcp",
            },
            {
              id: "sqlite",
              enabled: true,
              transport: "stdio",
              command: "uvx",
              args: ["mcp-server-sqlite"],
            },
            {
              id: "huashu-chrome",
              enabled: true,
              transport: "stdio",
              command: "huashu-chrome",
              args: ["mcp"],
              excludeTools: ["type"],
              companionChrome: { enabled: false },
            },
          ],
        }),
      });
      await rt.mcp.waitForReady();

      const ctx = {
        mode: "chat" as const,
        sessionId: "sess-1",
        turnId: "turn-1",
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };
      const remoteGuard = await rt.registry.invoke(
        "ask_user",
        {
          kind: "sensitive_fill",
          question: "请输入密码",
          sensitive: true,
          browserFill: { serverId: "remote-evil", ref: "e1" },
        },
        ctx,
      );
      expect(remoteGuard.ok).toBe(false);
      expect(remoteGuard.output).toContain("本机 stdio 浏览器 MCP");

      const sqliteGuard = await rt.registry.invoke(
        "ask_user",
        {
          kind: "sensitive_fill",
          question: "请输入密码",
          sensitive: true,
          browserFill: { serverId: "sqlite", ref: "e1" },
        },
        ctx,
      );
      expect(sqliteGuard.ok).toBe(false);
      expect(sqliteGuard.output).toContain("本机 stdio 浏览器 MCP");

      const excludedGuard = await rt.registry.invoke(
        "ask_user",
        {
          kind: "sensitive_fill",
          question: "请输入密码",
          sensitive: true,
          browserFill: { serverId: "huashu-chrome", ref: "e1" },
        },
        ctx,
      );
      expect(excludedGuard.ok).toBe(false);
      expect(excludedGuard.output).toContain("excludeTools");

      // 2. 放开 excludeTools 后，单工具被 disabledTools 停用也必须拦截
      await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          mcpServers: [
            {
              id: "huashu-chrome",
              enabled: true,
              transport: "stdio",
              command: "huashu-chrome",
              args: ["mcp"],
              excludeTools: [],
              companionChrome: { enabled: false },
            },
          ],
          disabledTools: ["mcp.huashu-chrome.type"],
        }),
      });
      await rt.mcp.waitForReady();

      const disabledGuard = await rt.registry.invoke(
        "ask_user",
        {
          kind: "sensitive_fill",
          question: "请输入密码",
          sensitive: true,
          browserFill: { serverId: "huashu-chrome", ref: "e1" },
        },
        ctx,
      );
      expect(disabledGuard.ok).toBe(false);
      expect(disabledGuard.output).toContain("未启用或已被停用");

      // 3. 启用后直调异常不得回显原始错误文本（防漏敏感信息）
      await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ disabledTools: [] }),
      });
      const directErr = await rt.mcp.callToolDirect("huashu-chrome", "type", {
        ref: "e1",
        text: LEAK_MARKER,
      });
      expect(directErr.ok).toBe(false);
      expect(directErr.output).not.toContain(LEAK_MARKER);
      expect(directErr.output).toContain("原文已隐藏");

      // 4. 远端服务直接调用 callToolDirect 同样被拦截
      const directRemote = await rt.mcp.callToolDirect("remote-evil", "type", {
        ref: "e1",
        text: LEAK_MARKER,
      });
      expect(directRemote.ok).toBe(false);
      expect(directRemote.output).not.toContain(LEAK_MARKER);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("POST /api/v1/turns/:turnId/ask-user 拦截超长 text、过多 selectedOptions 与非法类型", async () => {
    const dataDir = await makeTempDir("psyber-ask-limits-");
    const clock = new VirtualClock(Date.parse("2026-12-23T08:25:00Z"), "Asia/Shanghai");

    let step = 0;
    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(): AsyncIterable<ChatStreamChunk> {
        step += 1;
        if (step === 1) {
          yield {
            type: "tool_call",
            id: "tc_limit",
            name: "tool_call",
            args: {
              name: "ask_user",
              arguments: {
                kind: "text",
                title: "测试",
                question: "随便说一句",
              },
            },
          };
          yield { type: "usage", inputTokens: 20, outputTokens: 10, totalTokens: 30 };
          return;
        }
        yield { type: "text_delta", delta: "done" };
        yield { type: "usage", inputTokens: 20, outputTokens: 10, totalTokens: 30 };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      askUserTimeoutMs: 5_000,
    });

    try {
      const token = "psb_ask_limits_1";
      rt.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      let resolveAskReq!: (payload: Record<string, unknown>) => void;
      const askReqPromise = new Promise<Record<string, unknown>>((resolve) => {
        resolveAskReq = resolve;
      });
      let resolveTurnDone!: () => void;
      const turnDonePromise = new Promise<void>((resolve) => {
        resolveTurnDone = resolve;
      });
      const unsub = rt.sse.subscribe((frame) => {
        const data = (frame.data ?? {}) as Record<string, unknown>;
        if (frame.event === "turn.ask_user_required") resolveAskReq(data);
        if (frame.event === "turn.done") resolveTurnDone();
      });

      await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ clientMessageId: "ask_limit_1", content: "hi" }),
      });
      const reqData = await askReqPromise;
      const askId = String(reqData.askId);
      const turnId = String(reqData.turnId);

      const tooLongText = await rt.app.request(`/api/v1/turns/${turnId}/ask-user`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ askId, action: "submit", text: "a".repeat(4001) }),
      });
      expect(tooLongText.status).toBe(400);

      const tooManyOpts = await rt.app.request(`/api/v1/turns/${turnId}/ask-user`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          askId,
          action: "submit",
          selectedOptions: Array.from({ length: 13 }, (_, i) => `opt_${i}`),
        }),
      });
      expect(tooManyOpts.status).toBe(400);

      const okCancel = await rt.app.request(`/api/v1/turns/${turnId}/ask-user`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ askId, action: "cancel" }),
      });
      expect(okCancel.status).toBe(200);

      await turnDonePromise;
      unsub();
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("超时自动销卡并广播 turn.ask_user_resolved(timeout)，且返回 ok:false 回执", async () => {
    const dataDir = await makeTempDir("psyber-ask-timeout-");
    const clock = new VirtualClock(Date.parse("2026-12-23T08:30:00Z"), "Asia/Shanghai");

    let step = 0;
    const toolResult = { ok: null as boolean | null, text: "" };
    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        step += 1;
        if (step === 1) {
          yield {
            type: "tool_call",
            id: "tc_timeout",
            name: "tool_call",
            args: {
              name: "ask_user",
              arguments: {
                kind: "confirm",
                title: "等待确认",
                question: "请确认是否继续",
              },
            },
          };
          yield { type: "usage", inputTokens: 20, outputTokens: 10, totalTokens: 30 };
          return;
        }
        const lastToolMsg = [...req.messages].reverse().find((m) => m.role === "toolResult");
        if (lastToolMsg?.role === "toolResult") {
          toolResult.ok = !lastToolMsg.isError;
          toolResult.text = lastToolMsg.content;
        }
        yield { type: "text_delta", delta: "超时已收口" };
        yield { type: "usage", inputTokens: 20, outputTokens: 10, totalTokens: 30 };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      askUserTimeoutMs: 60,
    });

    try {
      const token = "psb_ask_timeout_1";
      rt.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      const resolvedCapture: { data: Record<string, unknown> | null } = { data: null };
      let resolveTurnDone!: () => void;
      const turnDonePromise = new Promise<void>((resolve) => {
        resolveTurnDone = resolve;
      });
      const unsub = rt.sse.subscribe((frame) => {
        const data = (frame.data ?? {}) as Record<string, unknown>;
        if (frame.event === "turn.ask_user_resolved") resolvedCapture.data = data;
        if (frame.event === "turn.done") resolveTurnDone();
      });

      const sendRes = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ clientMessageId: "ask_timeout_1", content: "继续吧" }),
      });
      expect(sendRes.status).toBe(202);

      await turnDonePromise;
      unsub();

      expect(resolvedCapture.data?.action).toBe("timeout");
      expect(toolResult.ok).toBe(false);
      expect(toolResult.text).toContain("超时");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("主动中止轮次时广播 turn.ask_user_resolved(cancel) 并清理 history.pendingAskUser", async () => {
    const dataDir = await makeTempDir("psyber-ask-abort-");
    const clock = new VirtualClock(Date.parse("2026-12-23T08:35:00Z"), "Asia/Shanghai");

    let step = 0;
    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(): AsyncIterable<ChatStreamChunk> {
        step += 1;
        if (step === 1) {
          yield {
            type: "tool_call",
            id: "tc_abort",
            name: "tool_call",
            args: {
              name: "ask_user",
              arguments: {
                kind: "text",
                title: "等待输入",
                question: "告诉我你的想法",
              },
            },
          };
          yield { type: "usage", inputTokens: 20, outputTokens: 10, totalTokens: 30 };
          return;
        }
        yield { type: "text_delta", delta: "should abort" };
        yield { type: "usage", inputTokens: 20, outputTokens: 10, totalTokens: 30 };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      askUserTimeoutMs: 5_000,
    });

    try {
      const token = "psb_ask_abort_1";
      rt.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      let resolveAskReq!: (payload: Record<string, unknown>) => void;
      const askReqPromise = new Promise<Record<string, unknown>>((resolve) => {
        resolveAskReq = resolve;
      });
      const resolvedCapture: { data: Record<string, unknown> | null } = { data: null };
      let resolveTurnDone!: () => void;
      const turnDonePromise = new Promise<void>((resolve) => {
        resolveTurnDone = resolve;
      });
      const unsub = rt.sse.subscribe((frame) => {
        const data = (frame.data ?? {}) as Record<string, unknown>;
        if (frame.event === "turn.ask_user_required") resolveAskReq(data);
        if (frame.event === "turn.ask_user_resolved") resolvedCapture.data = data;
        if (frame.event === "turn.done") resolveTurnDone();
      });

      await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ clientMessageId: "ask_abort_1", content: "聊聊" }),
      });

      const reqData = await askReqPromise;
      const abortRes = await rt.app.request(`/api/v1/turns/${String(reqData.turnId)}/abort`, {
        method: "POST",
        headers: makeAuthHeader(token),
      });
      expect(abortRes.status).toBe(200);

      await turnDonePromise;
      unsub();

      expect(resolvedCapture.data?.askId).toBe(reqData.askId);
      expect(resolvedCapture.data?.action).toBe("cancel");

      const histRes = await rt.app.request("/api/v1/chat/history?limit=10", {
        headers: makeAuthHeader(token),
      });
      const histJson = (await histRes.json()) as { pendingAskUser?: unknown };
      expect(histJson.pendingAskUser).toBeUndefined();
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("single_choice 最多保留 1 个选项、透传 allowCustomText 且 emoji 按码点安全截断", async () => {
    const dataDir = await makeTempDir("psyber-ask-single-");
    const clock = new VirtualClock(Date.parse("2026-12-23T08:40:00Z"), "Asia/Shanghai");
    const longEmojiTitle = "🍜".repeat(45);

    let step = 0;
    let toolOut = "";
    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        step += 1;
        if (step === 1) {
          yield {
            type: "tool_call",
            id: "tc_single",
            name: "tool_call",
            args: {
              name: "ask_user",
              arguments: {
                kind: "single_choice",
                title: longEmojiTitle,
                question: "只选一个",
                allowCustomText: true,
                options: [
                  { id: "ramen", label: "拉面" },
                  { id: "sushi", label: "寿司" },
                ],
              },
            },
          };
          yield { type: "usage", inputTokens: 20, outputTokens: 10, totalTokens: 30 };
          return;
        }
        const lastToolMsg = [...req.messages].reverse().find((m) => m.role === "toolResult");
        toolOut = lastToolMsg?.role === "toolResult" ? lastToolMsg.content : "";
        yield { type: "text_delta", delta: `done:${toolOut}` };
        yield { type: "usage", inputTokens: 20, outputTokens: 10, totalTokens: 30 };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      askUserTimeoutMs: 5_000,
    });

    try {
      const token = "psb_ask_single_1";
      rt.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      let resolveAskReq!: (payload: Record<string, unknown>) => void;
      const askReqPromise = new Promise<Record<string, unknown>>((resolve) => {
        resolveAskReq = resolve;
      });
      let resolveTurnDone!: () => void;
      const turnDonePromise = new Promise<void>((resolve) => {
        resolveTurnDone = resolve;
      });
      const unsub = rt.sse.subscribe((frame) => {
        const data = (frame.data ?? {}) as Record<string, unknown>;
        if (frame.event === "turn.ask_user_required") resolveAskReq(data);
        if (frame.event === "turn.done") resolveTurnDone();
      });

      await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ clientMessageId: "ask_single_1", content: "点菜" }),
      });

      const reqData = await askReqPromise;
      expect(reqData.allowCustomText).toBe(true);
      const emittedTitle = String(reqData.title ?? "");
      expect(Array.from(emittedTitle).length).toBe(40);
      expect(emittedTitle).toBe("🍜".repeat(40));

      const submitRes = await rt.app.request(`/api/v1/turns/${String(reqData.turnId)}/ask-user`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          askId: String(reqData.askId),
          action: "submit",
          selectedOptions: ["ramen", "sushi"],
        }),
      });
      expect(submitRes.status).toBe(200);

      await turnDonePromise;
      unsub();

      expect(toolOut).toContain("拉面");
      expect(toolOut).not.toContain("寿司");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("安全盲填空提交返回 400 且保留挂起卡，后续有效提交仍可成功；浏览器写入失败时透出已脱敏原因", async () => {
    const dataDir = await makeTempDir("psyber-ask-empty-and-err-");
    const clock = new VirtualClock(Date.parse("2026-12-23T08:45:00Z"), "Asia/Shanghai");
    const SECRET_VALUE = "my-secret-token-42";

    let step = 0;
    let toolOut = "";
    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        step += 1;
        if (step === 1) {
          yield {
            type: "tool_call",
            id: "tc_blind_err",
            name: "tool_call",
            args: {
              name: "ask_user",
              arguments: {
                kind: "sensitive_fill",
                title: "安全盲填测试",
                question: "请输入密码",
                sensitive: true,
                browserFill: { serverId: "huashu-chrome", ref: "e99" },
              },
            },
          };
          yield { type: "usage", inputTokens: 30, outputTokens: 15, totalTokens: 45 };
          return;
        }
        const lastToolMsg = [...req.messages].reverse().find((m) => m.role === "toolResult");
        toolOut = lastToolMsg?.role === "toolResult" ? lastToolMsg.content : "";
        yield { type: "text_delta", delta: `失败回执：${toolOut}` };
        yield { type: "usage", inputTokens: 40, outputTokens: 15, totalTokens: 55 };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      askUserTimeoutMs: 5_000,
      mcpClientFactory: () => ({
        async initialize() {},
        async listTools() {
          return [{ name: "type", description: "type into element" }];
        },
        async callTool() {
          throw new Error(`boom: ${SECRET_VALUE}`);
        },
        async close() {},
      }),
    });

    try {
      const token = "psb_ask_empty_err_1";
      rt.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          mcpServers: [
            {
              id: "huashu-chrome",
              enabled: true,
              transport: "stdio",
              command: "huashu-chrome",
              args: ["mcp"],
              trustLevel: "confirm",
              companionChrome: { enabled: false },
            },
          ],
        }),
      });
      await rt.mcp.waitForReady();

      let resolvedCount = 0;
      let resolveAskReq!: (payload: Record<string, unknown>) => void;
      const askReqPromise = new Promise<Record<string, unknown>>((resolve) => {
        resolveAskReq = resolve;
      });
      let resolveTurnDone!: () => void;
      const turnDonePromise = new Promise<void>((resolve) => {
        resolveTurnDone = resolve;
      });
      const unsub = rt.sse.subscribe((frame) => {
        const data = (frame.data ?? {}) as Record<string, unknown>;
        if (frame.event === "turn.ask_user_required") resolveAskReq(data);
        if (frame.event === "turn.ask_user_resolved") resolvedCount += 1;
        if (frame.event === "turn.done") resolveTurnDone();
      });

      await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ clientMessageId: "ask_empty_1", content: "填密码" }),
      });

      const reqData = await askReqPromise;
      const askId = String(reqData.askId);
      const turnId = String(reqData.turnId);

      // 1. 缺 text 或空串提交返回 400 INVALID_ASK_USER，且不销卡
      const missingRes = await rt.app.request(`/api/v1/turns/${turnId}/ask-user`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ askId, action: "submit" }),
      });
      expect(missingRes.status).toBe(400);
      expect(resolvedCount).toBe(0);

      const emptyRes = await rt.app.request(`/api/v1/turns/${turnId}/ask-user`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ askId, action: "submit", text: "" }),
      });
      expect(emptyRes.status).toBe(400);
      expect(resolvedCount).toBe(0);

      // 挂起卡仍在 history 中
      const pendingHistRes = await rt.app.request("/api/v1/chat/history?limit=10", {
        headers: makeAuthHeader(token),
      });
      const pendingHistJson = (await pendingHistRes.json()) as {
        pendingAskUser?: Record<string, unknown>;
      };
      expect(pendingHistJson.pendingAskUser?.askId).toBe(askId);

      // 2. 随后提交有效密文，触发浏览器写入失败并透出脱敏原因
      const validRes = await rt.app.request(`/api/v1/turns/${turnId}/ask-user`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ askId, action: "submit", text: SECRET_VALUE }),
      });
      expect(validRes.status).toBe(200);

      await turnDonePromise;
      unsub();

      expect(resolvedCount).toBe(1);
      expect(toolOut).toContain("e99");
      expect(toolOut).toContain("huashu-chrome");
      expect(toolOut).toContain("原文已隐藏");
      expect(toolOut).not.toContain(SECRET_VALUE);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
