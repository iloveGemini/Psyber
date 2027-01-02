import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import type { Api, AssistantMessage, AssistantMessageEvent, Model, Models } from "@earendil-works/pi-ai";
import { saveConfig } from "../src/core/config.ts";
import { MediaStore } from "../src/core/media.ts";
import { redactUnknownJson } from "../src/core/redact.ts";
import { DirectEngine } from "../src/engine/direct.ts";
import { PiAiChatClient, toPiAiMessages, type ChatStreamChunk } from "../src/llm/client.ts";
import { ToolRegistry, registerCoreTier1Tools } from "../src/tools/registry.ts";
import { createTestContext, type TestContext } from "./helpers.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

let ctx: TestContext | null = null;

afterEach(async () => {
  if (ctx) {
    await ctx.cleanup();
    ctx = null;
  }
});

function fakeModel(api: Api, provider: string, id: string): Model<Api> {
  return {
    id,
    name: id,
    api,
    provider,
    baseUrl: "",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 16_384,
  };
}

function makePartial(model: Model<Api>, content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

describe("多厂商思考签名透传（Vertex/Gemini thoughtSignature、OpenAI 空摘要 reasoning、Claude redacted_thinking）", () => {
  test("PiAiChatClient.stream 按 contentIndex 隔离透传思考签名、redacted 标记与 Vertex thoughtSignature", async () => {
    const model = fakeModel("google-vertex", "google-vertex", "gemini-2.5-pro");
    const partial = makePartial(model, [
      {
        type: "thinking",
        thinking: "",
        thinkingSignature: '{"id":"rs_123","type":"reasoning","encrypted_content":"enc"}',
      },
      {
        type: "thinking",
        thinking: "[Reasoning redacted]",
        thinkingSignature: "claude-redacted-blob",
        redacted: true,
      },
      {
        type: "thinking",
        thinking: "继续思考",
        thinkingSignature: "claude-normal-sig",
      },
      {
        type: "toolCall",
        id: "call_1",
        name: "tool_call",
        arguments: { name: "door", arguments: { state: "open" } },
        thoughtSignature: "QUJDREVGR0g=",
      },
    ]);

    const partialBeforeBlock2Sig = makePartial(model, [
      partial.content[0]!,
      partial.content[1]!,
      { type: "thinking", thinking: "继续思考" },
      partial.content[3]!,
    ]);

    const fakeEvents: AssistantMessageEvent[] = [
      { type: "thinking_end", contentIndex: 0, content: "", partial },
      { type: "thinking_end", contentIndex: 1, content: "[Reasoning redacted]", partial },
      // Block 2 在 thinking_delta 时还没有签名，绝不能串染 Block 1 的 signature
      { type: "thinking_delta", contentIndex: 2, delta: "继续思考", partial: partialBeforeBlock2Sig },
      { type: "thinking_end", contentIndex: 2, content: "继续思考", partial },
      {
        type: "toolcall_end",
        contentIndex: 3,
        toolCall: partial.content[3] as Extract<AssistantMessage["content"][number], { type: "toolCall" }>,
        partial,
      },
      { type: "done", reason: "toolUse", message: partial },
    ];

    const fakeModels = {
      streamSimple: () => ({
        async *[Symbol.asyncIterator]() {
          for (const ev of fakeEvents) yield ev;
        },
      }),
    } as unknown as Models;

    const client = new PiAiChatClient(fakeModels, model, "fake-key");
    const chunks: ChatStreamChunk[] = [];
    for await (const ch of client.stream({
      purpose: "chat",
      systemPrompt: "sys",
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
      tools: [],
    })) {
      chunks.push(ch);
    }

    expect(chunks[0]).toEqual({
      type: "thinking_delta",
      delta: "",
      blockIndex: 0,
      signature: '{"id":"rs_123","type":"reasoning","encrypted_content":"enc"}',
    });
    expect(chunks[1]).toEqual({
      type: "thinking_delta",
      delta: "",
      blockIndex: 1,
      signature: "claude-redacted-blob",
      redacted: true,
    });
    expect(chunks[2]).toEqual({
      type: "thinking_delta",
      delta: "继续思考",
      blockIndex: 2,
    });
    expect(chunks[3]).toEqual({
      type: "thinking_delta",
      delta: "",
      blockIndex: 2,
      signature: "claude-normal-sig",
    });
    expect(chunks[4]).toEqual({
      type: "tool_call",
      id: "call_1",
      name: "tool_call",
      args: { name: "door", arguments: { state: "open" } },
      thoughtSignature: "QUJDREVGR0g=",
    });
  });

  test("toPiAiMessages 保留 toolCall.thoughtSignature、无文本纯签名 thinking（OpenAI Responses）、Claude 多块混排及跨模型元信息", () => {
    const vertexModel = fakeModel("google-vertex", "google-vertex", "gemini-2.5-pro");
    const openaiModel = fakeModel("openai-responses", "openai", "o3");
    const claudeModel = fakeModel("anthropic-messages", "anthropic", "claude-sonnet-4-5");

    // 1. Vertex/Gemini toolCall.thoughtSignature
    const vertexMsgs = toPiAiMessages(
      [
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "tc-1",
              name: "tool_call",
              arguments: { name: "door" },
              thoughtSignature: "QUJDREVGR0g=",
            },
          ],
          timestamp: 1,
        },
      ],
      vertexModel,
    );
    const vertexAsst = vertexMsgs[0] as AssistantMessage;
    expect(vertexAsst.content).toEqual([
      {
        type: "toolCall",
        id: "tc-1",
        name: "tool_call",
        arguments: { name: "door" },
        thoughtSignature: "QUJDREVGR0g=",
      },
    ]);

    // 2. OpenAI Responses：无思考摘要文本但有 thinkingSignature（reasoning item JSON）时绝不能被跳过
    const openaiMsgs = toPiAiMessages(
      [
        {
          role: "assistant",
          content: "",
          thinkingSignature: '{"id":"rs_1","type":"reasoning","encrypted_content":"xyz"}',
          toolCalls: [{ id: "call_1|fc_1", name: "read", arguments: { path: "core/self.md" } }],
          timestamp: 2,
        },
      ],
      openaiModel,
    );
    const openaiAsst = openaiMsgs[0] as AssistantMessage;
    expect(openaiAsst.content[0]).toEqual({
      type: "thinking",
      thinking: "",
      thinkingSignature: '{"id":"rs_1","type":"reasoning","encrypted_content":"xyz"}',
    });

    // 3. Claude redacted_thinking 与普通 thinking 同轮混排：按块分别保留，绝不串染 redacted 标记
    const claudeMsgs = toPiAiMessages(
      [
        {
          role: "assistant",
          content: "",
          thinkingBlocks: [
            {
              thinking: "",
              signature: "opaque-redacted-data",
              redacted: true,
            },
            {
              thinking: "接下来读取文件",
              signature: "normal-thinking-sig",
            },
          ],
          toolCalls: [{ id: "toolu_1", name: "read", arguments: { path: "core/self.md" } }],
          timestamp: 3,
        },
      ],
      claudeModel,
    );
    const claudeAsst = claudeMsgs[0] as AssistantMessage;
    expect(claudeAsst.content.slice(0, 2)).toEqual([
      {
        type: "thinking",
        thinking: "",
        thinkingSignature: "opaque-redacted-data",
        redacted: true,
      },
      {
        type: "thinking",
        thinking: "接下来读取文件",
        thinkingSignature: "normal-thinking-sig",
      },
    ]);

    // 4. 跨模型历史消息保留原始 provider / model，防止误判为同模型而透传不兼容签名
    const switchedMsgs = toPiAiMessages(
      [
        {
          role: "assistant",
          content: "",
          model: "gemini-2.5-flash",
          provider: "google",
          toolCalls: [
            {
              id: "tc-old",
              name: "glob",
              arguments: { pattern: "core/*.md" },
              thoughtSignature: "QUJDREVGR0g=",
            },
          ],
          timestamp: 4,
        },
      ],
      vertexModel,
    );
    const switchedAsst = switchedMsgs[0] as AssistantMessage;
    expect(switchedAsst.model).toBe("gemini-2.5-flash");
    expect(switchedAsst.provider).toBe("google");
  });

  test("DirectEngine 单步多思考块混排、重试不串染签名，以及同会话跨模型回放保留来源模型元信息", async () => {
    ctx = await createTestContext();
    const mockChat = new MockChatModel();
    let currentModelId = "gemini-2.5-pro";
    let currentProviderId = "google-vertex";
    Object.defineProperty(mockChat, "modelId", { get: () => currentModelId });
    Object.defineProperty(mockChat, "providerId", { get: () => currentProviderId });

    const registry = new ToolRegistry();
    registerCoreTier1Tools(registry, {
      memoryTools: ctx.tools,
      events: ctx.events,
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      saveConfig: (cfg) => saveConfig(ctx!.dataDir, cfg),
    });
    const engine = new DirectEngine({
      dataDir: ctx.dataDir,
      promptsDir: PROMPTS_DIR,
      clock: ctx.clock,
      getConfig: () => ctx!.config,
      events: ctx.events,
      memoryIndex: ctx.index,
      registry,
      chatModel: mockChat,
      db: ctx.db,
      media: new MediaStore(ctx.db, ctx.dataDir),
      retryDelaysMs: [0, 0],
    });

    // Turn 1 Step 1 Attempt 0：先吐纯签名 redacted 块后遭遇 429 重试
    mockChat.queueStream(() => [
      { type: "thinking_delta", delta: "", blockIndex: 0, signature: "stale-sig", redacted: true },
      { type: "error", code: "RATE_LIMITED", message: "429", retryable: true },
    ]);
    // Turn 1 Step 1 Attempt 1：重试成功，包含 redacted_thinking + 普通 thinking 两块 + Vertex thoughtSignature
    mockChat.queueStream(() => [
      { type: "thinking_delta", delta: "", blockIndex: 0, signature: "redacted-blob", redacted: true },
      { type: "thinking_delta", delta: "先看下目录", blockIndex: 1 },
      { type: "thinking_delta", delta: "", blockIndex: 1, signature: "normal-sig" },
      {
        type: "tool_call",
        id: "tc-vertex-1",
        name: "glob",
        args: { pattern: "core/*.md" },
        thoughtSignature: "QUJDREVGR0g=",
      },
    ]);
    // Turn 1 Step 2：最终回复
    mockChat.queueStream(() => [{ type: "text_delta", delta: "看完了核心目录。" }]);

    const r1 = await engine.runTurn({ mode: "chat", userText: "看看核心目录有什么" });
    expect(r1.text).toBe("看完了核心目录。");

    // 校验同轮 Step 2 发回模型的 assistant 消息完整保留两块思考（无 stale-sig 泄漏）与 thoughtSignature
    const reqStep2 = mockChat.requests[2]!;
    const step1Asst = reqStep2.messages.find((m) => m.role === "assistant");
    expect(step1Asst?.role).toBe("assistant");
    if (step1Asst?.role === "assistant") {
      expect(step1Asst.thinkingBlocks).toEqual([
        { thinking: "", signature: "redacted-blob", redacted: true },
        { thinking: "先看下目录", signature: "normal-sig" },
      ]);
      expect(step1Asst.toolCalls?.[0]?.thoughtSignature).toBe("QUJDREVGR0g=");
      expect(step1Asst.model).toBe("gemini-2.5-pro");
      expect(step1Asst.provider).toBe("google-vertex");
    }

    // Turn 2：同会话切模型到 gemini-2.5-flash，验证从 DB 回放的 tool_step 保留旧 model/provider 元信息
    currentModelId = "gemini-2.5-flash";
    currentProviderId = "google";
    mockChat.queueStream(() => [{ type: "text_delta", delta: "嗯，刚刚看过。" }]);
    await engine.runTurn({ mode: "chat", userText: "确认一下" });

    const reqTurn2 = mockChat.requests[3]!;
    const replayedToolStep = reqTurn2.messages.find(
      (m) => m.role === "assistant" && Array.isArray(m.toolCalls) && m.toolCalls.length > 0,
    );
    expect(replayedToolStep?.role).toBe("assistant");
    if (replayedToolStep?.role === "assistant") {
      expect(replayedToolStep.toolCalls?.[0]?.thoughtSignature).toBe("QUJDREVGR0g=");
      expect(replayedToolStep.model).toBe("gemini-2.5-pro");
      expect(replayedToolStep.provider).toBe("google-vertex");
    }
  });

  test("redactUnknownJson 跳过 thoughtSignature 与 thinkingSignature，避免破坏加密签名", () => {
    const fakeBlob = "AIzaSyD1234567890abcdefghij1234567890";
    const res = redactUnknownJson({
      toolCalls: [
        {
          id: "tc-1",
          name: "glob",
          arguments: { secret: fakeBlob },
          thoughtSignature: fakeBlob,
        },
      ],
      thinkingSignature: fakeBlob,
    });
    expect(res.value.toolCalls[0]?.thoughtSignature).toBe(fakeBlob);
    expect(res.value.thinkingSignature).toBe(fakeBlob);
    expect(res.value.toolCalls[0]?.arguments.secret).toContain("[已隐藏:");
  });
});
