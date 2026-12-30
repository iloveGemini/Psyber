import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hashBearerToken } from "../src/api/app.ts";
import { VirtualClock } from "../src/core/clock.ts";
import { saveConfig } from "../src/core/config.ts";
import {
  formatMcpCallResult,
  MAX_MCP_IMAGE_BYTES,
  MAX_MCP_IMAGES,
  MAX_MCP_OUTPUT_CHARS,
  McpManager,
  validateMcpServers,
} from "../src/extensions/mcp.ts";
import {
  IsolatedChromeCompanion,
  looksLikeChromeExtensionNotReady,
  type CompanionChromeProcessHandle,
} from "../src/extensions/mcp_companion_chrome.ts";
import { formatToolActionLabel } from "../src/engine/direct.ts";
import { bootPsyberRuntime } from "../src/index.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { ChatModelClient, ChatStreamChunk, ChatStreamRequest } from "../src/llm/client.ts";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeAuthHeader(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

describe("Ring 1.5 外部 MCP 桥接（Tier 3 隔离、凭证分离、confirm 审批、16000 字截断与热重载）", () => {
  test("streamable_http MCP 挂载为 Tier 3、${cred:...} 凭证隔离、16000 字截断与预设接口", async () => {
    const dataDir = await makeTempDir("psyber-mcp-http-");
    const clock = new VirtualClock(Date.parse("2026-11-21T12:00:00Z"), "Asia/Shanghai");
    const observedAuthHeaders: string[] = [];
    const seenToolNamesInLlm: string[][] = [];

    let callStep = 0;
    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        seenToolNamesInLlm.push(req.tools.map((t) => t.name));
        callStep += 1;
        if (callStep === 1) {
          yield {
            type: "tool_call",
            id: "tc_search",
            name: "tool_search",
            args: { query: "tavily" },
          };
          yield { type: "usage", inputTokens: 100, outputTokens: 20, totalTokens: 120 };
          return;
        }
        if (callStep === 2) {
          yield {
            type: "tool_call",
            id: "tc_call",
            name: "tool_call",
            args: { name: "mcp.tavily.search", arguments: { q: "psyber" } },
          };
          yield { type: "usage", inputTokens: 150, outputTokens: 20, totalTokens: 170 };
          return;
        }
        const lastToolMsg = [...req.messages].reverse().find((m) => m.role === "toolResult");
        const toolOut = lastToolMsg?.role === "toolResult" ? lastToolMsg.content : "";
        yield { type: "text_delta", delta: `查到了：${toolOut.slice(-40)}` };
        yield { type: "usage", inputTokens: 200, outputTokens: 30, totalTokens: 230 };
      },
    };

    const mockFetch: typeof fetch = (async (_input, init) => {
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization");
      if (auth) observedAuthHeaders.push(auth);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
      };
      if (body.method === "initialize") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2024-11-05", capabilities: {} },
          }),
          { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "sess-1" } },
        );
      }
      if (body.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "search",
                  description: "联网搜索公开网页",
                  inputSchema: { type: "object", properties: { q: { type: "string" } } },
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (body.method === "tools/call") {
        const huge = "A".repeat(MAX_MCP_OUTPUT_CHARS + 500);
        return new Response(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: huge }] },
          })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      fetchImpl: mockFetch,
      startHeartbeatTimer: false,
    });
    try {
      const token = "psb_mcp_test_1";
      rt.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      // 1. 预设接口可用
      const presetRes = await rt.app.request("/api/v1/mcp/presets", {
        headers: makeAuthHeader(token),
      });
      expect(presetRes.status).toBe(200);
      const presetJson = (await presetRes.json()) as { presets: Array<{ id: string }> };
      expect(presetJson.presets.some((p) => p.id === "tavily")).toBe(true);

      // 2. 通过 PATCH /settings 写入 MCP 与隔离密钥，触发热重载
      const patchRes = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          mcpSecrets: { tavily_key: "secret-tavily-999" },
          mcpServers: [
            {
              id: "tavily",
              enabled: true,
              transport: "streamable_http",
              url: "https://mcp.example.test/mcp",
              headers: { Authorization: "Bearer ${cred:tavily_key}" },
              trustLevel: "auto",
            },
          ],
        }),
      });
      expect(patchRes.status).toBe(200);
      const patchJson = (await patchRes.json()) as {
        settings: { mcpServers: Array<{ id: string; status: string; tools: string[] }> };
      };
      expect(patchJson.settings.mcpServers[0]?.status).toBe("connected");
      expect(patchJson.settings.mcpServers[0]?.tools).toEqual(["mcp.tavily.search"]);

      // 3. 凭证隔离核验：config.json 绝不含明文密钥，但实际请求注入了真实密钥
      const rawConfigText = await fs.readFile(path.join(dataDir, "config.json"), "utf8");
      expect(rawConfigText).not.toContain("secret-tavily-999");
      expect(rawConfigText).toContain("${cred:tavily_key}");
      expect(observedAuthHeaders.every((h) => h === "Bearer secret-tavily-999")).toBe(true);

      // 4. 对话中通过 tool_search + tool_call 调用；Tier 1 工具声明绝不含 mcp.tavily.search
      const turnRes = await rt.engine.runTurn({ mode: "chat", userText: "帮我搜一下 psyber" });
      expect(turnRes.error).toBeUndefined();
      expect(seenToolNamesInLlm.every((list) => !list.includes("mcp.tavily.search"))).toBe(true);
      expect(turnRes.text).toContain(`[外部工具输出已截断，原始长度 ${MAX_MCP_OUTPUT_CHARS + 500} 字符]`);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("默认 confirm 审批挂起 -> POST /turns/:turnId/approval 放行并广播销除（重复提交 409）", async () => {
    const dataDir = await makeTempDir("psyber-mcp-confirm-");
    const clock = new VirtualClock(Date.parse("2026-11-21T12:10:00Z"), "Asia/Shanghai");

    let step = 0;
    const mockModel: ChatModelClient = {
      modelId: "mock-chat",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        step += 1;
        if (step === 1) {
          yield {
            type: "tool_call",
            id: "tc_1",
            name: "tool_call",
            args: { name: "mcp.demo.echo", arguments: { text: "hello-mcp" } },
          };
          return;
        }
        const toolMsg = [...req.messages].reverse().find((m) => m.role === "toolResult");
        yield {
          type: "text_delta",
          delta: `外部回声：${toolMsg?.role === "toolResult" ? toolMsg.content : ""}`,
        };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      startHeartbeatTimer: false,
      mcpClientFactory: () => ({
        async initialize() {},
        async listTools() {
          return [{ name: "echo", description: "回声测试" }];
        },
        async callTool(_name, args) {
          return { content: [{ type: "text", text: `ECHO:${String(args.text ?? "")}` }] };
        },
        async close() {},
      }),
    });

    try {
      const token = "psb_mcp_confirm_1";
      rt.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      // 不传 trustLevel，默认应为 confirm
      await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          mcpServers: [
            {
              id: "demo",
              enabled: true,
              transport: "streamable_http",
              url: "https://demo.example.test/mcp",
            },
          ],
        }),
      });

      const sseEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
      let resolveApprovalReq!: (payload: Record<string, unknown>) => void;
      const approvalReqPromise = new Promise<Record<string, unknown>>((resolve) => {
        resolveApprovalReq = resolve;
      });
      let resolveTurnDone!: () => void;
      const turnDonePromise = new Promise<void>((resolve) => {
        resolveTurnDone = resolve;
      });

      const unsub = rt.sse.subscribe((frame) => {
        const data = (frame.data ?? {}) as Record<string, unknown>;
        sseEvents.push({ event: frame.event, data });
        if (frame.event === "turn.approval_required") {
          resolveApprovalReq(data);
        }
        if (frame.event === "turn.done") {
          resolveTurnDone();
        }
      });

      const sendRes = await rt.app.request("/api/v1/chat/messages", {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ clientMessageId: "c_1", content: "测试审批" }),
      });
      expect(sendRes.status).toBe(202);

      const reqData = await approvalReqPromise;
      expect(reqData.toolName).toBe("mcp.demo.echo");
      const approvalId = String(reqData.approvalId);
      const turnId = String(reqData.turnId);

      // 放行审批
      const approveRes = await rt.app.request(`/api/v1/turns/${turnId}/approval`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ approvalId, decision: "allow", scope: "once" }),
      });
      expect(approveRes.status).toBe(200);

      // 重复审批必须返 409
      const dupRes = await rt.app.request(`/api/v1/turns/${turnId}/approval`, {
        method: "POST",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ approvalId, decision: "deny" }),
      });
      expect(dupRes.status).toBe(409);

      await turnDonePromise;
      unsub();

      expect(sseEvents.some((e) => e.event === "turn.approval_resolved")).toBe(true);
      const history = rt.events.listHistory({ limit: 10 }).items;
      const reply = history.find((e) => e.role === "assistant");
      expect(reply?.content).toContain("外部回声：ECHO:hello-mcp");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("真实 stdio 子进程、单服宕机零阻塞启动与热重载清理旧工具", async () => {
    const dataDir = await makeTempDir("psyber-mcp-stdio-");
    const clock = new VirtualClock(Date.parse("2026-11-21T12:20:00Z"), "Asia/Shanghai");

    const stdioScript = [
      `const dec = new TextDecoder();`,
      `let buf = "";`,
      `for await (const chunk of Bun.stdin.stream()) {`,
      `  buf += dec.decode(chunk, { stream: true });`,
      `  let idx = buf.indexOf("\\n");`,
      `  while (idx >= 0) {`,
      `    const line = buf.slice(0, idx).trim();`,
      `    buf = buf.slice(idx + 1);`,
      `    idx = buf.indexOf("\\n");`,
      `    if (!line) continue;`,
      `    const msg = JSON.parse(line);`,
      `    if (msg.method === "initialize") {`,
      `      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {} } }));`,
      `    } else if (msg.method === "tools/list") {`,
      `      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping", description: "本地 stdio 探活" }] } }));`,
      `    } else if (msg.method === "tools/call") {`,
      `      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "pong-from-stdio" }] } }));`,
      `    }`,
      `  }`,
      `}`,
    ].join("\n");

    // 预写入 config.json：一个不可达 HTTP 服务 + 一个真实 stdio 服务
    const token = "psb_mcp_stdio_1";
    await saveConfig(dataDir, {
      instanceId: "inst-mcp-stdio",
      timezone: "Asia/Shanghai",
      door: { state: "open", note: null, updatedAt: clock.now() },
      auth: {
        devices: [
          {
            deviceId: "dev-1",
            tokenHash: hashBearerToken(token),
            deviceName: "Mac",
            platform: "macos",
            createdAt: clock.now(),
            lastSeenAt: clock.now(),
          },
        ],
      },
      mcpServers: [
        {
          id: "broken_http",
          enabled: true,
          transport: "streamable_http",
          url: "https://broken.invalid/mcp",
        },
        {
          id: "local_stdio",
          enabled: true,
          transport: "stdio",
          command: process.execPath,
          args: ["-e", stdioScript],
          trustLevel: "auto",
        },
      ],
    });

    const failingFetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      fetchImpl: failingFetch,
      mcpHandshakeTimeoutMs: 2_000,
      mcpReconnectDelaysMs: [50],
      startHeartbeatTimer: false,
    });
    try {
      // 启动绝不因 broken_http 阻塞或抛错；等异步连接完成后检查状态隔离
      await rt.mcp.waitForReady();
      const statuses = rt.mcp.getStatusList();
      const broken = statuses.find((s) => s.id === "broken_http");
      const local = statuses.find((s) => s.id === "local_stdio");
      expect(broken?.status).toBe("degraded");
      expect(broken?.lastError).toContain("ECONNREFUSED");
      expect(local?.status).toBe("connected");
      expect(local?.tools).toEqual(["mcp.local_stdio.ping"]);

      // 热重载移除 local_stdio 后，旧工具应被注销且进程被关闭
      const reloadRes = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({ mcpServers: [] }),
      });
      expect(reloadRes.status).toBe(200);
      expect(rt.mcp.getStatusList()).toEqual([]);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("formatMcpCallResult 图片透传、纯图结果、格式归一、数量上限与防 base64 泄漏", () => {
    const sampleB64 = Buffer.from("fake-jpeg-bytes").toString("base64");

    // 1. 文本 + 标准 image 块 + data URI / image/jpg 归一 + resource 嵌入图
    const mixed = formatMcpCallResult({
      content: [
        { type: "text", text: "<video_cowatch_context>进度 12:03</video_cowatch_context>" },
        { type: "image", data: `data:image/jpg;base64,${sampleB64}\n`, mimeType: "" },
        {
          type: "resource",
          resource: { uri: "file:///frame.png", mimeType: "image/png", blob: sampleB64 },
        },
      ],
    });
    expect(mixed.ok).toBe(true);
    expect(mixed.output).toBe("<video_cowatch_context>进度 12:03</video_cowatch_context>");
    expect(mixed.output).not.toContain(sampleB64);
    expect(mixed.images).toEqual([
      { type: "image", data: sampleB64, mimeType: "image/jpeg" },
      { type: "image", data: sampleB64, mimeType: "image/png" },
    ]);

    // 2. 纯图片响应：绝不把 JSON.stringify(res) 的 base64 倒进 output
    const imageOnly = formatMcpCallResult({
      content: [{ type: "image", data: sampleB64, mimeType: "image/webp" }],
    });
    expect(imageOnly.ok).toBe(true);
    expect(imageOnly.output).toContain("1 张图片");
    expect(imageOnly.output).not.toContain(sampleB64);
    expect(imageOnly.images).toEqual([{ type: "image", data: sampleB64, mimeType: "image/webp" }]);

    // 3. 超过 MAX_MCP_IMAGES 截断 + 不支持格式 + 超体积拦截，均不泄漏 base64
    const oversizedB64 = "A".repeat(Math.ceil(((MAX_MCP_IMAGE_BYTES + 1024) * 4) / 3));
    const guarded = formatMcpCallResult({
      content: [
        { type: "image", data: sampleB64, mimeType: "image/svg+xml" },
        { type: "image", data: oversizedB64, mimeType: "image/png" },
        ...Array.from({ length: MAX_MCP_IMAGES + 2 }, () => ({
          type: "image",
          data: sampleB64,
          mimeType: "image/jpeg",
        })),
      ],
    });
    expect(guarded.ok).toBe(true);
    expect(guarded.images?.length).toBe(MAX_MCP_IMAGES);
    expect(guarded.output).toContain("暂不支持格式 image/svg+xml");
    expect(guarded.output).toContain("超过单图上限");
    expect(guarded.output).toContain(`仅载入前 ${MAX_MCP_IMAGES} 张`);
    expect(guarded.output).not.toContain(sampleB64);
    expect(guarded.output).not.toContain("AAAA".repeat(20));
  });

  test("端到端 MCP 图片透传：经 tool_call 送入当轮模型 toolResult.images，跨轮不落盘 base64", async () => {
    const dataDir = await makeTempDir("psyber-mcp-image-e2e-");
    const clock = new VirtualClock(Date.parse("2026-11-28T01:30:00Z"), "Asia/Shanghai");
    const gridB64 = Buffer.from("mock-2x2-grid-jpeg-payload").toString("base64");
    const observedToolImagesPerCall: Array<Array<{ mimeType: string; data: string }>> = [];

    let step = 0;
    const mockModel: ChatModelClient = {
      modelId: "mock-vision-chat",
      contextWindow: 100_000,
      async *stream(req: ChatStreamRequest): AsyncIterable<ChatStreamChunk> {
        step += 1;
        const toolResults = req.messages.filter((m) => m.role === "toolResult");
        const latestImages = toolResults.flatMap((m) =>
          m.role === "toolResult" && m.images ? m.images.map((i) => ({ mimeType: i.mimeType, data: i.data })) : [],
        );
        observedToolImagesPerCall.push(latestImages);

        if (step === 1) {
          yield {
            type: "tool_call",
            id: "tc_cowatch",
            name: "tool_call",
            args: { name: "mcp.cowatch.get_recent_video_context", arguments: { clear_subtitles: true } },
          };
          return;
        }
        if (step === 2) {
          yield { type: "text_delta", delta: `看到了四宫格（共 ${latestImages.length} 张图）` };
          return;
        }
        // 第二轮普通聊天：确认历史消息里绝不残留上一轮 MCP 图片 base64
        const hasLeakedBase64 = JSON.stringify(req.messages).includes(gridB64);
        yield { type: "text_delta", delta: hasLeakedBase64 ? "LEAKED" : "第二轮干净" };
      },
    };

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      chatModel: mockModel,
      startHeartbeatTimer: false,
      mcpClientFactory: () => ({
        async initialize() {},
        async listTools() {
          return [{ name: "get_recent_video_context", description: "获取观影四宫格与字幕时间轴" }];
        },
        async callTool() {
          return {
            content: [
              { type: "text", text: "[12:03] 台词：这一幕也太帅了" },
              { type: "image", data: gridB64, mimeType: "image/jpeg" },
            ],
          };
        },
        async close() {},
      }),
    });

    try {
      const token = "psb_mcp_img_1";
      rt.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      const patchRes = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          mcpServers: [
            {
              id: "cowatch",
              enabled: true,
              transport: "streamable_http",
              url: "https://cowatch.example.test/mcp",
              trustLevel: "auto",
            },
          ],
        }),
      });
      expect(patchRes.status).toBe(200);

      // 第一轮：调用 MCP 获取图文并验证模型真实收到 image 块
      const turn1 = await rt.engine.runTurn({ mode: "chat", userText: "看看刚才那段画面" });
      expect(turn1.error).toBeUndefined();
      expect(turn1.text).toContain("看到了四宫格（共 1 张图）");
      expect(observedToolImagesPerCall[1]).toEqual([{ mimeType: "image/jpeg", data: gridB64 }]);

      // 验证 SQLite events 绝未落盘 base64
      const history = rt.events.listHistory({ limit: 20 }).items;
      expect(JSON.stringify(history)).not.toContain(gridB64);

      // 第二轮：确认跨轮自动回收，不再携带旧图 base64
      const turn2 = await rt.engine.runTurn({ mode: "chat", userText: "接着聊别的" });
      expect(turn2.error).toBeUndefined();
      expect(turn2.text).toBe("第二轮干净");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("PATCH /settings 增删或开关其他 MCP 时，自动保留已有服务器的 headers / env / autoAllowTools 不被清空", async () => {
    const dataDir = await makeTempDir("psyber-mcp-preserve-");
    const clock = new VirtualClock(Date.parse("2026-12-03T02:00:00Z"), "Asia/Shanghai");
    const observedHeaders: Array<Record<string, string> | undefined> = [];

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      startHeartbeatTimer: false,
      mcpClientFactory: (cfg) => {
        if (cfg.id === "authed_http") {
          observedHeaders.push(cfg.headers);
        }
        return {
          async initialize() {},
          async listTools() {
            return [{ name: "ping", description: "ping" }];
          },
          async callTool() {
            return { content: [{ type: "text", text: "pong" }] };
          },
          async close() {},
        };
      },
    });

    try {
      const token = "psb_mcp_preserve_1";
      rt.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      // 1. 首次添加带 Authorization 占位符与 autoAllowTools 的 HTTP MCP
      const res1 = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          mcpServers: [
            {
              id: "authed_http",
              enabled: true,
              transport: "streamable_http",
              url: "https://mcp.example.test/v1",
              headers: { Authorization: "Bearer ${cred:authed_http_auth}" },
              autoAllowTools: ["ping"],
              trustLevel: "confirm",
            },
          ],
          mcpSecrets: { authed_http_auth: "secret-tok-123" },
        }),
      });
      expect(res1.status).toBe(200);
      expect(observedHeaders.at(-1)).toEqual({ Authorization: "Bearer ${cred:authed_http_auth}" });

      // 2. 模拟客户端添加第二个 MCP：回传现有 authed_http 的 toConfigJson()（不含 headers / autoAllowTools）
      const res2 = await rt.app.request("/api/v1/settings", {
        method: "PATCH",
        headers: { ...makeAuthHeader(token), "content-type": "application/json" },
        body: JSON.stringify({
          mcpServers: [
            {
              id: "authed_http",
              enabled: true,
              transport: "streamable_http",
              url: "https://mcp.example.test/v1",
              trustLevel: "confirm",
            },
            {
              id: "second_http",
              enabled: true,
              transport: "streamable_http",
              url: "https://second.example.test/v1",
              trustLevel: "confirm",
            },
          ],
        }),
      });
      expect(res2.status).toBe(200);

      const savedAuthed = rt.config.mcpServers?.find((s) => s.id === "authed_http");
      expect(savedAuthed?.headers).toEqual({ Authorization: "Bearer ${cred:authed_http_auth}" });
      expect(savedAuthed?.autoAllowTools).toEqual(["ping"]);
      expect(observedHeaders.at(-1)).toEqual({ Authorization: "Bearer ${cred:authed_http_auth}" });
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("默认配置预置关闭态 huashu-chrome（零启动），开启开关时保留 excludeTools/autoAllowTools 并过滤高危工具", async () => {
    const dataDir = await makeTempDir("psyber-mcp-default-chrome-");
    const clock = new VirtualClock(Date.parse("2026-12-22T22:30:00Z"), "Asia/Shanghai");
    let spawnCalls = 0;

    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      startHeartbeatTimer: false,
      mcpClientFactory: () => {
        spawnCalls += 1;
        return {
          async initialize() {},
          async listTools() {
            return [
              { name: "read_text", description: "读取网页正文" },
              { name: "click", description: "点击元素" },
              { name: "eval", description: "执行脚本" },
              { name: "fetch", description: "发起抓取请求" },
            ];
          },
          async callTool() {
            return { content: [{ type: "text", text: "ok" }] };
          },
          async close() {},
        };
      },
    });

    try {
      const token = "psb_mcp_default_chrome_1";
      rt.config.auth.devices.push({
        deviceId: "dev-1",
        tokenHash: hashBearerToken(token),
        deviceName: "Mac",
        platform: "macos",
        createdAt: clock.now(),
        lastSeenAt: clock.now(),
      });
      await saveConfig(dataDir, rt.config);

      // 1. 首次启动默认已包含 huashu-chrome，但默认关闭且绝不拉起子进程
      await rt.mcp.waitForReady();
      expect(spawnCalls).toBe(0);
      const initial = rt.mcp.getStatusList().find((s) => s.id === "huashu-chrome");
      expect(initial?.enabled).toBe(false);
      expect(initial?.status).toBe("disabled");
      expect(initial?.command).toBe("huashu-chrome");
      expect(initial?.args).toEqual(["mcp"]);

      // 2. 预设接口同步返回 huashu-chrome，含 excludeTools 与 autoAllowTools
      const presetRes = await rt.app.request("/api/v1/mcp/presets", {
        headers: makeAuthHeader(token),
      });
      expect(presetRes.status).toBe(200);
      const presetJson = (await presetRes.json()) as {
        presets: Array<{ id: string; autoAllowTools?: string[]; excludeTools?: string[] }>;
      };
      const chromePreset = presetJson.presets.find((p) => p.id === "huashu-chrome");
      expect(chromePreset?.autoAllowTools).toContain("read_text");
      expect(chromePreset?.excludeTools).toContain("eval");
      expect(chromePreset?.excludeTools).toContain("fetch");

      // 3. 模拟 Flutter 设置页拨动总开关（仅回传 toConfigJson，不含 autoAllowTools / excludeTools）
      const toggleRes = await rt.app.request("/api/v1/settings", {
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
              timeoutMs: 30000,
            },
          ],
        }),
      });
      expect(toggleRes.status).toBe(200);
      expect(spawnCalls).toBe(1);

      const active = rt.mcp.getStatusList().find((s) => s.id === "huashu-chrome");
      expect(active?.status).toBe("connected");
      expect(active?.tools).toEqual([
        "mcp.huashu-chrome.read_text",
        "mcp.huashu-chrome.click",
      ]);
      expect(rt.registry.get("mcp.huashu-chrome.read_text")?.security).toBe("auto");
      expect(rt.registry.get("mcp.huashu-chrome.click")?.security).toBe("confirm");
      expect(rt.registry.get("mcp.huashu-chrome.eval")).toBeUndefined();
      expect(rt.registry.get("mcp.huashu-chrome.fetch")).toBeUndefined();
      // 确认 companionChrome 配置在开关拨动时同样被保留
      const savedChrome = rt.config.mcpServers?.find((s) => s.id === "huashu-chrome");
      expect(savedChrome?.companionChrome?.enabled).toBe(true);
      expect(savedChrome?.companionChrome?.idleCloseMs).toBe(180_000);
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("IsolatedChromeCompanion 按需拉起独立 userDataDir、复用已有托管进程、空闲自动关闭且绝不误杀外部手动窗口", async () => {
    const dataDir = await makeTempDir("psyber-companion-chrome-");
    try {
      // 场景 1：按需拉起 -> 复用 -> 空闲自动 SIGTERM 关闭
      const spawned: Array<{ exe: string; args: string[]; kills: Array<NodeJS.Signals | number | undefined> }> = [];
      const companion = new IsolatedChromeCompanion(
        "huashu-chrome",
        { enabled: true, idleCloseMs: 180_000, startupWaitMs: 0 },
        {
          dataDir,
          idleCloseMsOverride: 40,
          killGraceMs: 100,
          hasExternalRunningInstance: async () => false,
          resolveExecutable: async () => "/mock/Google Chrome",
          sleep: async () => {},
          spawnProcess: (exe, args): CompanionChromeProcessHandle => {
            const kills: Array<NodeJS.Signals | number | undefined> = [];
            let resolveExit!: (code: number | null) => void;
            const exited = new Promise<number | null>((resolve) => {
              resolveExit = resolve;
            });
            spawned.push({ exe, args, kills });
            return {
              pid: 42424,
              exited,
              kill: (sig) => {
                kills.push(sig);
                resolveExit(0);
              },
            };
          },
        },
      );

      expect(companion.isManagedRunning()).toBe(false);
      const first = await companion.beginUse();
      expect(first).toEqual({ coldStarted: true, managed: true });
      expect(companion.isManagedRunning()).toBe(true);
      expect(spawned.length).toBe(1);
      expect(spawned[0]?.exe).toBe("/mock/Google Chrome");
      expect(spawned[0]?.args).toContain(`--user-data-dir=${path.join(dataDir, "chrome-profile")}`);
      expect(spawned[0]?.args).toContain("--disable-background-timer-throttling");
      expect(spawned[0]?.args).toContain("--disable-backgrounding-occluded-windows");
      expect(spawned[0]?.args).toContain("--disable-renderer-backgrounding");
      expect(spawned[0]?.args).not.toContain("--headless=new");

      // 并发/二次调用复用同一托管进程，不重复拉起
      const second = await companion.beginUse();
      expect(second).toEqual({ coldStarted: false, managed: true });
      expect(spawned.length).toBe(1);

      // 仅归还一次时仍有活跃调用，不应触发空闲关闭
      companion.endUse();
      await new Promise((r) => setTimeout(r, 70));
      expect(companion.isManagedRunning()).toBe(true);
      expect(spawned[0]?.kills).toEqual([]);

      // 全部归还后，超过 idleCloseMs 自动 SIGTERM 关闭
      companion.endUse();
      await new Promise((r) => setTimeout(r, 90));
      expect(companion.isManagedRunning()).toBe(false);
      expect(spawned[0]?.kills).toEqual(["SIGTERM"]);

      // 场景 2：检测到用户已手动打开隔离窗口时，不拉起也不关闭
      let externalSpawnCalls = 0;
      const externalCompanion = new IsolatedChromeCompanion(
        "huashu-chrome",
        { enabled: true, idleCloseMs: 180_000, startupWaitMs: 0 },
        {
          dataDir,
          idleCloseMsOverride: 20,
          hasExternalRunningInstance: async () => true,
          resolveExecutable: async () => "/mock/Google Chrome",
          spawnProcess: () => {
            externalSpawnCalls += 1;
            throw new Error("should not spawn");
          },
        },
      );
      const extRes = await externalCompanion.beginUse();
      expect(extRes).toEqual({ coldStarted: false, managed: false });
      expect(externalSpawnCalls).toBe(0);
      externalCompanion.endUse();
      await externalCompanion.close();
      expect(externalCompanion.isManagedRunning()).toBe(false);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("McpManager 伴生 Chrome 集成：连接时不拉起、工具调用时按需拉起、冷启动扩展未就绪自动重试一次、停用时关闭", async () => {
    const registry = new ToolRegistry();
    let beginCount = 0;
    let endCount = 0;
    let closeCount = 0;
    let callAttempts = 0;

    const manager = new McpManager({
      registry,
      loadCredentials: async () => ({ apiKeys: {}, channelTokens: {} }),
      companionRetryDelayMs: 10,
      clientFactory: () => ({
        async initialize() {},
        async listTools() {
          return [{ name: "read_text", description: "读取正文" }];
        },
        async callTool() {
          callAttempts += 1;
          if (callAttempts === 1) {
            return {
              isError: true,
              content: [{ type: "text", text: "Chrome extension not connected yet" }],
            };
          }
          return {
            content: [{ type: "text", text: "文章正文内容" }],
          };
        },
        async close() {},
      }),
      companionChromeFactory: () => ({
        async beginUse() {
          beginCount += 1;
          return { coldStarted: beginCount === 1, managed: true };
        },
        endUse() {
          endCount += 1;
        },
        async close() {
          closeCount += 1;
        },
        isManagedRunning() {
          return beginCount > 0 && closeCount === 0;
        },
      }),
    });

    await manager.reload([
      {
        id: "huashu-chrome",
        enabled: true,
        transport: "stdio",
        command: "huashu-chrome",
        args: ["mcp"],
        trustLevel: "auto",
        companionChrome: { enabled: true, idleCloseMs: 180_000, startupWaitMs: 0 },
      },
    ]);
    await manager.waitForReady();

    // 仅建立 MCP 连接时不拉起浏览器
    expect(beginCount).toBe(0);
    expect(endCount).toBe(0);

    // 真正执行工具时触发按需拉起，并在冷启动遇到扩展未就绪错误时自动重试一次成功
    const tool = registry.get("mcp.huashu-chrome.read_text");
    expect(tool).toBeDefined();
    const res = await tool!.execute({}, { turnId: "t1" } as never);
    expect(beginCount).toBe(1);
    expect(endCount).toBe(1);
    expect(callAttempts).toBe(2);
    expect(res.ok).toBe(true);
    expect(res.output).toContain("文章正文内容");

    // 停用 / 关闭时立即关闭伴生 Chrome
    await manager.stop();
    expect(closeCount).toBe(1);
  });

  test("tool_search 经 McpManager 注入 searchPriority 排序，并递归保留数组 items 与嵌套对象 schema", async () => {
    const registry = new ToolRegistry();
    const longDesc = "Very detailed English tool description explaining usage, refs, iframes, background tabs, and edge cases. ".repeat(3);
    const sampleTools = [
      { name: "ask" },
      { name: "click" },
      { name: "key" },
      { name: "navigate" },
      { name: "query" },
      { name: "read_text" },
      { name: "scroll" },
      { name: "snapshot" },
      { name: "tabs" },
      { name: "type" },
    ];

    const manager = new McpManager({
      registry,
      loadCredentials: async () => ({ apiKeys: {}, channelTokens: {} }),
      clientFactory: () => ({
        async initialize() {},
        async listTools() {
          return sampleTools.map((t) => ({
            name: t.name,
            description: longDesc,
            inputSchema:
              t.name === "query"
                ? {
                    type: "object",
                    required: ["tabId"],
                    properties: {
                      tabId: { type: "number", description: "Target tab id. Omit to use the active controlled tab." },
                      selectors: {
                        type: "array",
                        description: "List of CSS selectors to inspect in order.",
                        items: { type: "string" },
                      },
                      options: {
                        type: "object",
                        required: ["depth"],
                        properties: {
                          depth: { type: "number", description: "Maximum traversal depth for nested DOM inspection." },
                        },
                      },
                    },
                  }
                : {
                    type: "object",
                    properties: {
                      tabId: { type: "number", description: "Target tab id. Omit to use the active controlled tab." },
                      ref: { type: "string", description: "Element ref from snapshot output." },
                    },
                  },
          }));
        },
        async callTool() {
          return { content: [{ type: "text", text: "ok" }] };
        },
        async close() {},
      }),
    });

    await manager.reload([
      {
        id: "huashu-chrome",
        enabled: true,
        transport: "stdio",
        command: "huashu-chrome",
        args: ["mcp"],
        trustLevel: "confirm",
        autoAllowTools: ["read_text", "tabs", "navigate", "snapshot", "scroll", "query"],
      },
    ]);
    await manager.waitForReady();
    try {
      const out = registry.searchExtendedTools("huashu-chrome", 12);
      expect(out).toContain("mcp.huashu-chrome.read_text");
      expect(out).toContain("mcp.huashu-chrome.tabs");
      expect(out).toContain("mcp.huashu-chrome.navigate");
      expect(out).toContain("mcp.huashu-chrome.snapshot");
      expect(out).toContain("mcp.huashu-chrome.scroll");
      expect(out).toContain("mcp.huashu-chrome.query");
      expect(out.indexOf("mcp.huashu-chrome.read_text")).toBeLessThan(
        out.indexOf("mcp.huashu-chrome.snapshot"),
      );
      expect(out.indexOf("mcp.huashu-chrome.tabs")).toBeLessThan(
        out.indexOf("mcp.huashu-chrome.click"),
      );
      // 确认递归 compactParams 保留了 array.items 与嵌套 object.properties/required
      expect(out).toContain('"items":{"type":"string"}');
      expect(out).toContain('"required":["depth"]');
    } finally {
      await manager.stop();
    }
  });

  test("IsolatedChromeCompanion 并发竞态：启动中途 close 不遗留孤儿进程，close 未完成前 beginUse 需等待", async () => {
    const dataDir = await makeTempDir("psyber-companion-race-");
    try {
      // 1. resolveExecutable 尚未返回时调用 close()：绝不应继续 spawn
      let releaseResolve!: (val: string | null) => void;
      const resolveGate = new Promise<string | null>((resolve) => {
        releaseResolve = resolve;
      });
      let spawnCalls1 = 0;
      const c1 = new IsolatedChromeCompanion(
        "huashu-chrome",
        { enabled: true, idleCloseMs: 180_000, startupWaitMs: 0 },
        {
          dataDir,
          hasExternalRunningInstance: async () => false,
          resolveExecutable: () => resolveGate,
          spawnProcess: () => {
            spawnCalls1 += 1;
            throw new Error("should not spawn after close");
          },
        },
      );
      const beginP = c1.beginUse();
      const closeP = c1.close();
      releaseResolve("/mock/Chrome");
      const [beginRes] = await Promise.all([beginP, closeP]);
      expect(spawnCalls1).toBe(0);
      expect(beginRes).toEqual({ coldStarted: false, managed: false });
      expect(c1.isManagedRunning()).toBe(false);

      // 2. startupWaitMs 期间调用 close()：立即中断等待并终止已拉起的进程
      const kills2: Array<NodeJS.Signals | number | undefined> = [];
      let waitAborted = false;
      const c2 = new IsolatedChromeCompanion(
        "huashu-chrome",
        { enabled: true, idleCloseMs: 180_000, startupWaitMs: 5_000 },
        {
          dataDir,
          killGraceMs: 100,
          hasExternalRunningInstance: async () => false,
          resolveExecutable: async () => "/mock/Chrome",
          sleep: (_ms, sig) =>
            new Promise<void>((resolve) => {
              if (sig?.aborted) {
                waitAborted = true;
                resolve();
                return;
              }
              sig?.addEventListener(
                "abort",
                () => {
                  waitAborted = true;
                  resolve();
                },
                { once: true },
              );
            }),
          spawnProcess: (): CompanionChromeProcessHandle => {
            let resolveExit!: (code: number | null) => void;
            const exited = new Promise<number | null>((resolve) => {
              resolveExit = resolve;
            });
            return {
              pid: 51515,
              exited,
              kill: (sig) => {
                kills2.push(sig);
                resolveExit(0);
              },
            };
          },
        },
      );
      const begin2 = c2.beginUse();
      // 等待进入 sleep
      await new Promise((r) => setTimeout(r, 15));
      await c2.close();
      const res2 = await begin2;
      expect(waitAborted).toBe(true);
      expect(kills2).toEqual(["SIGTERM"]);
      expect(res2).toEqual({ coldStarted: false, managed: false });
      expect(c2.isManagedRunning()).toBe(false);

      // 3. close() 正在等待旧进程退出时，新 beginUse() 必须等 close() 完成后再拉起新实例
      let spawnSeq = 0;
      let releaseOldExit!: (code: number | null) => void;
      const c3 = new IsolatedChromeCompanion(
        "huashu-chrome",
        { enabled: true, idleCloseMs: 180_000, startupWaitMs: 0 },
        {
          dataDir,
          killGraceMs: 500,
          hasExternalRunningInstance: async () => false,
          resolveExecutable: async () => "/mock/Chrome",
          sleep: async () => {},
          spawnProcess: (): CompanionChromeProcessHandle => {
            spawnSeq += 1;
            const mySeq = spawnSeq;
            let resolveExit!: (code: number | null) => void;
            const exited = new Promise<number | null>((resolve) => {
              resolveExit = resolve;
            });
            if (mySeq === 1) {
              releaseOldExit = resolveExit;
            }
            return {
              pid: 60000 + mySeq,
              exited,
              kill: () => {
                if (mySeq > 1) resolveExit(0);
              },
            };
          },
        },
      );
      await c3.beginUse();
      c3.endUse();
      const closing3 = c3.close();
      let secondStarted = false;
      const begin3 = c3.beginUse().then((r) => {
        secondStarted = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(secondStarted).toBe(false);
      expect(spawnSeq).toBe(1);
      releaseOldExit(0);
      await closing3;
      const res3 = await begin3;
      expect(secondStarted).toBe(true);
      expect(spawnSeq).toBe(2);
      expect(res3).toEqual({ coldStarted: true, managed: true });
      c3.endUse();
      await c3.close();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("looksLikeChromeExtensionNotReady 仅匹配明确断连短语，不误判普通扩展权限/业务错误", () => {
    expect(looksLikeChromeExtensionNotReady("Chrome extension not connected yet")).toBe(true);
    expect(looksLikeChromeExtensionNotReady("Error: no browser connected")).toBe(true);
    expect(looksLikeChromeExtensionNotReady("扩展未连接，请检查插件")).toBe(true);
    expect(looksLikeChromeExtensionNotReady("Chrome extension blocked access to chrome://settings")).toBe(false);
    expect(looksLikeChromeExtensionNotReady("WebSocket to target API is not connected")).toBe(false);
  });

  test("validateMcpServers 拒绝含换行符或空字节的 companionChrome 路径参数", () => {
    const badDir = validateMcpServers([
      {
        id: "huashu-chrome",
        enabled: true,
        transport: "stdio",
        command: "huashu-chrome",
        companionChrome: { enabled: true, userDataDir: "/tmp/profile\n--evil" },
      },
    ]);
    expect(badDir.ok).toBe(false);
    if (!badDir.ok) expect(badDir.error).toContain("userDataDir");

    const badExe = validateMcpServers([
      {
        id: "huashu-chrome",
        enabled: true,
        transport: "stdio",
        command: "huashu-chrome",
        companionChrome: { enabled: true, executablePath: "/usr/bin/chrome\0bad" },
      },
    ]);
    expect(badExe.ok).toBe(false);
    if (!badExe.ok) expect(badExe.error).toContain("executablePath");

    const withHeadlessTrue = validateMcpServers([
      {
        id: "huashu-chrome",
        enabled: true,
        transport: "stdio",
        command: "huashu-chrome",
        companionChrome: { enabled: true, headless: true },
      },
    ]);
    expect(withHeadlessTrue.ok).toBe(true);
    if (withHeadlessTrue.ok) {
      expect(withHeadlessTrue.servers[0]?.companionChrome?.headless).toBe(true);
    }

    const withHeadlessFalse = validateMcpServers([
      {
        id: "huashu-chrome",
        enabled: true,
        transport: "stdio",
        command: "huashu-chrome",
        companionChrome: { enabled: true, headless: false },
      },
    ]);
    expect(withHeadlessFalse.ok).toBe(true);
    if (withHeadlessFalse.ok) {
      expect(withHeadlessFalse.servers[0]?.companionChrome?.headless).toBe(false);
    }
  });

  test("IsolatedChromeCompanion 开启 headless 时传入 --headless=new", async () => {
    const dataDir = await makeTempDir("psyber-companion-headless-");
    try {
      const spawnedArgs: string[][] = [];
      const companion = new IsolatedChromeCompanion(
        "huashu-chrome",
        { enabled: true, headless: true, idleCloseMs: 180_000, startupWaitMs: 0 },
        {
          dataDir,
          hasExternalRunningInstance: async () => false,
          resolveExecutable: async () => "/mock/Google Chrome",
          sleep: async () => {},
          spawnProcess: (_exe, args): CompanionChromeProcessHandle => {
            spawnedArgs.push(args);
            let resolveExit!: (code: number | null) => void;
            const exited = new Promise<number | null>((resolve) => {
              resolveExit = resolve;
            });
            return { pid: 42425, exited, kill: () => resolveExit(0) };
          },
        },
      );
      const res = await companion.beginUse();
      expect(res).toEqual({ coldStarted: true, managed: true });
      expect(spawnedArgs[0]).toContain("--headless=new");
      expect(spawnedArgs[0]).toContain("--disable-backgrounding-occluded-windows");
      expect(spawnedArgs[0]).toContain("--disable-renderer-backgrounding");
      companion.endUse();
      await companion.close();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("McpManager 在 companion.beginUse 抛错时安全返回失败且不调用 endUse，重试等待响应 AbortSignal", async () => {
    // 1. beginUse 抛错时返回 { ok: false } 且不调用 endUse
    const registry1 = new ToolRegistry();
    let endCalls1 = 0;
    const m1 = new McpManager({
      registry: registry1,
      loadCredentials: async () => ({ apiKeys: {}, channelTokens: {} }),
      clientFactory: () => ({
        async initialize() {},
        async listTools() {
          return [{ name: "read_text", description: "读取正文" }];
        },
        async callTool() {
          return { content: [{ type: "text", text: "ok" }] };
        },
        async close() {},
      }),
      companionChromeFactory: () => ({
        async beginUse() {
          throw new Error("companion launch boom");
        },
        endUse() {
          endCalls1 += 1;
        },
        async close() {},
        isManagedRunning: () => false,
      }),
    });
    await m1.reload([
      {
        id: "huashu-chrome",
        enabled: true,
        transport: "stdio",
        command: "huashu-chrome",
        trustLevel: "auto",
        companionChrome: { enabled: true },
      },
    ]);
    await m1.waitForReady();
    const res1 = await registry1.get("mcp.huashu-chrome.read_text")!.execute({}, { turnId: "t1" } as never);
    expect(res1.ok).toBe(false);
    expect(res1.output).toContain("companion launch boom");
    expect(endCalls1).toBe(0);
    await m1.stop();

    // 2. 重试等待期间 AbortSignal 中止时立即退出，不白等 retryDelayMs
    const registry2 = new ToolRegistry();
    const ac = new AbortController();
    let callCount2 = 0;
    const m2 = new McpManager({
      registry: registry2,
      loadCredentials: async () => ({ apiKeys: {}, channelTokens: {} }),
      companionRetryDelayMs: 5_000,
      clientFactory: () => ({
        async initialize() {},
        async listTools() {
          return [{ name: "read_text", description: "读取正文" }];
        },
        async callTool() {
          callCount2 += 1;
          setTimeout(() => ac.abort(), 20);
          return {
            isError: true,
            content: [{ type: "text", text: "Chrome extension not connected yet" }],
          };
        },
        async close() {},
      }),
      companionChromeFactory: () => ({
        async beginUse() {
          return { coldStarted: true, managed: true };
        },
        endUse() {},
        async close() {},
        isManagedRunning: () => true,
      }),
    });
    await m2.reload([
      {
        id: "huashu-chrome",
        enabled: true,
        transport: "stdio",
        command: "huashu-chrome",
        trustLevel: "auto",
        companionChrome: { enabled: true },
      },
    ]);
    await m2.waitForReady();
    const t0 = Date.now();
    const res2 = await registry2
      .get("mcp.huashu-chrome.read_text")!
      .execute({}, { turnId: "t2", signal: ac.signal } as never);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(1_000);
    expect(callCount2).toBe(1);
    expect(res2.ok).toBe(false);
    await m2.stop();
  });

  test("formatToolActionLabel 为 huashu-chrome 子工具生成自然中文状态且与搜索区分", () => {
    expect(formatToolActionLabel("mcp.huashu-chrome.tabs", "chat")).toBe("看了看浏览器标签页");
    expect(formatToolActionLabel("mcp.huashu-chrome.navigate", "chat")).toBe("打开了一个网页");
    expect(formatToolActionLabel("mcp.huashu-chrome.snapshot", "chat")).toBe("扫了一眼浏览器页面");
    expect(formatToolActionLabel("mcp.huashu-chrome.read_text", "chat")).toBe("在浏览器里读了网页正文");
    expect(formatToolActionLabel("mcp.huashu-chrome.query", "chat")).toBe("在当前网页里找了找内容");
    expect(formatToolActionLabel("mcp.huashu-chrome.scroll", "chat")).toBe("往下翻了翻网页");
    expect(formatToolActionLabel("mcp.huashu-chrome.wait", "chat")).toBe("等网页加载了一会儿");
    expect(formatToolActionLabel("mcp.huashu-chrome.learnings", "chat")).toBe("翻了翻站点浏览笔记");
    expect(formatToolActionLabel("mcp.huashu-chrome.click", "chat")).toBe("在浏览器里点了一下");
    expect(formatToolActionLabel("mcp.huashu-chrome.type", "chat")).toBe("在浏览器里输入了内容");
    expect(formatToolActionLabel("mcp.huashu-chrome.select", "chat")).toBe("在浏览器里选了一项");
    expect(formatToolActionLabel("mcp.huashu-chrome.key", "chat")).toBe("在浏览器里按了按键");
    expect(formatToolActionLabel("mcp.huashu-chrome.ask", "chat")).toBe("浏览器里遇到需要你处理的一步");

    expect(formatToolActionLabel("mcp.huashu-chrome.read_text", "wake")).toBe("趁你不在，在浏览器里读了网页正文");
    expect(formatToolActionLabel("mcp.huashu-chrome.ask", "wake")).toBe("趁你不在，浏览器里遇到需处理的一步（未弹出）");
    expect(formatToolActionLabel("mcp.huashu-chrome.custom_op", "chat")).toBe("在浏览器里操作了一步（custom_op）");
    expect(formatToolActionLabel("mcp.huashu-chrome.custom_op", "wake")).toBe("趁你不在，在浏览器里操作了一步（custom_op）");

    // 确认与 web_search / web_fetch / tool_search 文案明显区分，且不影响其他 MCP 默认格式
    const searchLabel = formatToolActionLabel("web_search", "chat");
    const fetchLabel = formatToolActionLabel("web_fetch", "chat");
    const toolSearchLabel = formatToolActionLabel("tool_search", "chat");
    for (const op of ["tabs", "navigate", "snapshot", "read_text", "query", "scroll"]) {
      const label = formatToolActionLabel(`mcp.huashu-chrome.${op}`, "chat");
      expect(label).not.toBe(searchLabel);
      expect(label).not.toBe(fetchLabel);
      expect(label).not.toBe(toolSearchLabel);
      expect(label).not.toContain("搜");
    }
    expect(formatToolActionLabel("mcp.other.fetch", "chat")).toBe("调用了外部工具 other/fetch");
  });
});
