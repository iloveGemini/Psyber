import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { bootPsyberRuntime } from "../src/bootstrap.ts";
import { VirtualClock } from "../src/core/clock.ts";
import {
  DEFAULT_DIAGNOSTICS_CONFIG,
  initDataDir,
  loadOrCreateConfig,
  type PsyberConfig,
} from "../src/core/config.ts";
import { saveCredentials } from "../src/core/credentials.ts";
import {
  DEFAULT_TELEMETRY_MAX_ROWS,
  openDatabase,
  runMigrations,
} from "../src/core/db.ts";
import { MemoryLogger } from "../src/core/logger.ts";
import {
  computePrefixHash,
  doesProviderSupportPromptCache,
  estimateTokenCostUsd,
  evaluateUnexpectedCacheMiss,
  TELEMETRY_PRUNE_CURSOR_KEY,
  TelemetryStore,
  type LlmCallPurpose,
} from "../src/core/telemetry.ts";
import { DirectEngine } from "../src/engine/direct.ts";
import { PiAiChatClient, type ChatStreamChunk } from "../src/llm/client.ts";
import { DynamicDecisionClient } from "../src/llm/decision.ts";
import { DynamicEmbeddingClient } from "../src/llm/embedding.ts";
import { DynamicImageGenClient } from "../src/llm/image_gen.ts";
import { DynamicMediaDigestClient } from "../src/llm/media_digest.ts";
import { DynamicChatModel, testModelConnection } from "../src/llm/router.ts";
import { MemoryIndex } from "../src/memory/index.ts";
import { NotificationHub } from "../src/notifications/hub.ts";
import { EventStore } from "../src/store/events.ts";
import { registerCoreTier1Tools } from "../src/tools/core_tools.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { fetchOpenMeteoWeather } from "../src/perception/weather.ts";
import { MockChatModel } from "./mocks/chat_model.ts";

const ALL_17_PURPOSES: LlmCallPurpose[] = [
  "chat",
  "wake",
  "solitude",
  "tidy",
  "review",
  "revision",
  "reflect",
  "gist",
  "digest",
  "recall_decision",
  "embedding",
  "pulse_gate",
  "cinema_relay",
  "plot_synth",
  "image_gen",
  "replay_lite",
  "probe",
];

async function makeTempDir(prefix = "psyber-telemetry-"): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function makeBaseConfig(
  dataDir: string,
  nowMs: number,
  overrides?: Partial<PsyberConfig>,
): Promise<PsyberConfig> {
  await initDataDir(dataDir);
  const base = await loadOrCreateConfig(dataDir, nowMs);
  return {
    ...base,
    timezone: "Asia/Shanghai",
    llm: {
      providers: {
        openai: { kind: "openai", authMode: "api_key" },
        anthropic: { kind: "anthropic", authMode: "api_key" },
        google: { kind: "google", authMode: "api_key" },
        proxy: {
          kind: "openai-compat",
          authMode: "api_key",
          baseUrl: "https://relay.example.invalid/v1",
        },
      },
      slots: {
        chat: { provider: "openai", model: "gpt-4o" },
        fallbacks: [{ provider: "anthropic", model: "claude-sonnet-4-5" }],
        decision: { provider: "google", model: "gemini-decision-1" },
        digest: { provider: "openai", model: "gpt-4o-mini" },
        embedding: { provider: "google", model: "gemini-embedding-2" },
        image_gen: { provider: "google", model: "gemini-nano-banana-3" },
      },
      thinking: { enabled: false, level: "off" },
    },
    ...overrides,
  };
}

describe("Spec 15 Slice 2 · DB v22 与 TelemetryStore 底座", () => {
  test("迁移 v22 创建 llm_call_stats / runtime_events_stats 及全部 6 个索引，接受全部 17 种 purpose", async () => {
    const dataDir = await makeTempDir();
    try {
      const clock = new VirtualClock(Date.parse("2027-01-02T03:00:00Z"));
      const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
      runMigrations(db, clock.now());

      const tables = db
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('llm_call_stats', 'runtime_events_stats')")
        .all() as Array<{ name: string }>;
      expect(tables.map((t) => t.name).sort()).toEqual([
        "llm_call_stats",
        "runtime_events_stats",
      ]);

      const indexes = db
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%stats%' OR name LIKE 'idx_runtime_events_%'",
        )
        .all() as Array<{ name: string }>;
      expect(indexes.map((i) => i.name).sort()).toEqual([
        "idx_llm_call_stats_created_at",
        "idx_llm_call_stats_purpose_ts",
        "idx_llm_call_stats_turn_id",
        "idx_runtime_events_cat_name_ts",
        "idx_runtime_events_cat_ts",
        "idx_runtime_events_turn_id",
      ]);

      const telemetry = new TelemetryStore({ db, clock, dataDir });
      for (const p of ALL_17_PURPOSES) {
        telemetry.recordLlmCall({
          purpose: p,
          provider: "openai",
          model: "gpt-4o",
          status: "ok",
          inputTokens: 100,
          outputTokens: 20,
          durationMs: 120,
          estimatedCostUsd: estimateTokenCostUsd(
            { input: 2.5, output: 10 },
            { inputTokens: 100, outputTokens: 20 },
          ),
        });
      }

      const usage = telemetry.getAllScopeUsageStats("Asia/Shanghai");
      expect(usage.scope).toBe("all");
      expect(usage.unit).toBe("calls");
      expect(usage.total.callCount).toBe(17);
      expect(usage.total.turnCount).toBe(17);
      expect(usage.byPurpose).toHaveLength(17);
      expect(usage.coverageSince).toBe(clock.now());
      expect(DEFAULT_TELEMETRY_MAX_ROWS).toBe(200_000);

      db.close();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("TelemetryStore 写失败静默降级并递增 writeErrors，且绝不泄露敏感原文/密钥/私密路径", async () => {
    const dataDir = await makeTempDir();
    try {
      const clock = new VirtualClock(Date.parse("2027-01-02T03:00:00Z"));
      const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
      runMigrations(db, clock.now());

      const telemetry = new TelemetryStore({ db, clock, dataDir });
      telemetry.recordRuntimeEvent({
        category: "tool",
        name: "fs_read",
        status: "blocked",
        durationMs: 12,
        code: "GUARD_BLOCKED",
        summary: `拒绝读取 ${path.join(dataDir, "private", "secret-diary.md")} 携带 sk-1234567890abcdefghijklmnop 和用户私密正文`,
        metrics: {
          tier: 3,
          source: "builtin",
          guardedBlocked: true,
          args: { path: "SHOULD_NOT_APPEAR" },
          output: "SECRET_OUTPUT_TEXT",
          prompt: "SECRET_PROMPT_TEXT",
        },
      });

      const row = db
        .query("SELECT summary, metrics_json FROM runtime_events_stats LIMIT 1")
        .get() as { summary: string; metrics_json: string };
      expect(row.summary).not.toContain("secret-diary.md");
      expect(row.summary).not.toContain("sk-1234567890");
      expect(row.summary).toContain("[private]");
      expect(row.metrics_json).not.toContain("SHOULD_NOT_APPEAR");
      expect(row.metrics_json).not.toContain("SECRET_OUTPUT_TEXT");
      expect(row.metrics_json).not.toContain("SECRET_PROMPT_TEXT");
      expect(JSON.parse(row.metrics_json)).toEqual({
        tier: 3,
        source: "builtin",
        guardedBlocked: true,
      });

      // 关闭 DB 后写入应静默降级，不抛异常，并递增 writeErrors
      db.close();
      expect(() =>
        telemetry.recordLlmCall({
          purpose: "chat",
          provider: "openai",
          model: "gpt-4o",
          status: "ok",
          durationMs: 10,
        }),
      ).not.toThrow();
      expect(() =>
        telemetry.recordRuntimeEvent({
          category: "job",
          name: "tidy",
          status: "ok",
          durationMs: 10,
        }),
      ).not.toThrow();
      expect(telemetry.getStats().writeErrors).toBe(2);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("Spec 15 Slice 2 · 4 处统一 LLM 出口埋点与防双计", () => {
  test("DynamicChatModel 记录 fallback 且通过 skipTelemetry 防止与 PiAiChatClient 双重计数", async () => {
    const dataDir = await makeTempDir();
    try {
      await initDataDir(dataDir);
      const clock = new VirtualClock(Date.parse("2027-01-02T04:00:00Z"));
      const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
      runMigrations(db, clock.now());
      const logger = new MemoryLogger({ clock, dataDir });
      const telemetry = new TelemetryStore({ db, clock, logger, dataDir });
      const cfg = await makeBaseConfig(dataDir, clock.now());
      await saveCredentials(dataDir, {
        apiKeys: {
          openai: "sk-test-openai-placeholder-key",
          anthropic: "sk-ant-test-placeholder-key",
        },
        channelTokens: {},
      });

      const fakeModels = {
        streamSimple: async function* () {
          clock.advance(50);
          yield { type: "text_delta", delta: "ok" };
          yield {
            type: "done",
            reason: "stop",
            message: {
              usage: {
                input: 120,
                output: 30,
                totalTokens: 150,
                cacheRead: 0,
                cacheWrite: 0,
                cost: { total: 0.002 },
              },
            },
          };
        },
      } as unknown as Models;

      const dynamic = new DynamicChatModel({
        dataDir,
        getConfig: () => cfg,
        slot: "chat",
        logger,
        telemetry,
        clock,
        clientFactory: (resolved) => {
          if (resolved.providerId === "openai") {
            return {
              contextWindow: 128_000,
              modelId: resolved.modelId,
              providerId: resolved.providerId,
              async *stream(): AsyncIterable<ChatStreamChunk> {
                clock.advance(30);
                yield { type: "error", code: "RATE_LIMITED", message: "429", retryable: true };
              },
            };
          }
          const innerModel = {
            id: resolved.modelId,
            name: resolved.modelId,
            api: "anthropic-messages",
            provider: "anthropic",
            baseUrl: "https://api.anthropic.com",
            reasoning: false,
            input: ["text"],
            cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
            contextWindow: 200_000,
            maxTokens: 8192,
          } as unknown as Model<Api>;
          return new PiAiChatClient(
            fakeModels,
            innerModel,
            resolved.apiKey,
            undefined,
            false,
            undefined,
            logger,
            telemetry,
            clock,
          );
        },
      });

      for await (const _ of dynamic.stream({
        purpose: "chat",
        systemPrompt: "sys",
        messages: [{ role: "user", content: "hi", timestamp: clock.now() }],
        tools: [],
        trace: { turnId: "turn-fb-1", sessionId: "sess-1" },
      })) {
        // consume
      }

      const rows = db
        .query("SELECT * FROM llm_call_stats")
        .all() as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.purpose).toBe("chat");
      expect(rows[0]!.provider).toBe("anthropic");
      expect(rows[0]!.model).toBe("claude-sonnet-4-5");
      expect(rows[0]!.status).toBe("ok");
      expect(rows[0]!.is_fallback).toBe(1);
      expect(rows[0]!.fallback_from).toBe("openai/gpt-4o");
      expect(rows[0]!.retry_count).toBe(1);
      expect(rows[0]!.input_tokens).toBe(120);
      expect(rows[0]!.output_tokens).toBe(30);
      expect(rows[0]!.ttft_ms).toBe(80);
      expect(rows[0]!.duration_ms).toBe(80);

      db.close();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("DynamicDecisionClient 降级至 LlmFallbackDecisionClient 只记账一次，并正确标记 is_fallback/fallback_from", async () => {
    const dataDir = await makeTempDir();
    try {
      await initDataDir(dataDir);
      const clock = new VirtualClock(Date.parse("2027-01-02T04:00:00Z"));
      const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
      runMigrations(db, clock.now());
      const logger = new MemoryLogger({ clock, dataDir });
      const telemetry = new TelemetryStore({ db, clock, logger, dataDir });
      const cfg = await makeBaseConfig(dataDir, clock.now());
      await saveCredentials(dataDir, {
        apiKeys: {
          google: "AIza-fake-google-placeholder",
          openai: "sk-fake-openai-placeholder",
        },
        channelTokens: {},
      });

      const dynDecision = new DynamicDecisionClient({
        dataDir,
        getConfig: () => cfg,
        logger,
        telemetry,
        clock,
        fetchImpl: (async () => {
          throw new Error("primary decision 503");
        }) as unknown as typeof fetch,
        chatClientFactory: (resolved) => ({
          contextWindow: 128_000,
          modelId: resolved.modelId,
          providerId: resolved.providerId,
          async *stream(req): AsyncIterable<ChatStreamChunk> {
            // 验证内层调用必须携带 skipTelemetry: true
            expect(req.trace?.skipTelemetry).toBe(true);
            clock.advance(40);
            yield { type: "text_delta", delta: '{"answers":{"q":{"noul":0.81}}}' };
            yield {
              type: "usage",
              inputTokens: 200,
              outputTokens: 15,
              totalTokens: 215,
              estimatedCostUsd: 0.0005,
              stopReason: "stop",
            };
          },
        }),
      });

      const res = await dynDecision.decide({
        purpose: "recall_decision",
        input: "sample input",
        questions: { q: { type: "noul", instructions: "relevant?" } },
        trace: { turnId: "turn-dec-1", sessionId: "sess-1" },
      });
      expect(res.answers.q?.noul).toBeCloseTo(0.81, 2);

      const rows = db.query("SELECT * FROM llm_call_stats").all() as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.purpose).toBe("recall_decision");
      expect(rows[0]!.slot).toBe("decision");
      expect(rows[0]!.provider).toBe("openai");
      expect(rows[0]!.model).toBe("gpt-4o-mini");
      expect(rows[0]!.is_fallback).toBe(1);
      expect(rows[0]!.fallback_from).toBe("google/gemini-decision-1");
      expect(rows[0]!.input_tokens).toBe(200);
      expect(rows[0]!.output_tokens).toBe(15);
      expect(rows[0]!.ttft_ms).toBe(40);

      db.close();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("DynamicEmbeddingClient 与 DynamicImageGenClient 统一记录 purpose、tokens 与失败状态", async () => {
    const dataDir = await makeTempDir();
    try {
      await initDataDir(dataDir);
      const clock = new VirtualClock(Date.parse("2027-01-02T04:00:00Z"));
      const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
      runMigrations(db, clock.now());
      const telemetry = new TelemetryStore({ db, clock, dataDir });
      const baseCfg = await makeBaseConfig(dataDir, clock.now());
      const cfg: PsyberConfig = {
        ...baseCfg,
        llm: {
          ...baseCfg.llm!,
          slots: {
            ...baseCfg.llm!.slots,
            embedding: { provider: "proxy", model: "text-embedding-3-small" },
          },
        },
      };
      await saveCredentials(dataDir, {
        apiKeys: {
          proxy: "sk-proxy-placeholder",
          google: "AIza-fake-google-placeholder",
        },
        channelTokens: {},
      });

      const dynEmb = new DynamicEmbeddingClient({
        dataDir,
        getConfig: () => cfg,
        telemetry,
        clock,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              data: [{ index: 0, embedding: [0.6, 0.8] }],
              usage: { prompt_tokens: 42, total_tokens: 42 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as unknown as typeof fetch,
      });
      await dynEmb.embed("测试文本", { purpose: "embedding", taskType: "query" });

      const tinyPng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");
      const dynImg = new DynamicImageGenClient({
        dataDir,
        getConfig: () => cfg,
        telemetry,
        clock,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [{ inlineData: { mimeType: "image/png", data: tinyPng } }],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )) as unknown as typeof fetch,
      });
      await dynImg.generate({ purpose: "image_gen", prompt: "minimal sketch" });

      const rows = db
        .query("SELECT purpose, provider, model, slot, input_tokens, status FROM llm_call_stats ORDER BY id ASC")
        .all() as Array<Record<string, unknown>>;
      expect(rows).toEqual([
        {
          purpose: "embedding",
          provider: "proxy",
          model: "text-embedding-3-small",
          slot: "embedding",
          input_tokens: 42,
          status: "ok",
        },
        {
          purpose: "image_gen",
          provider: "google",
          model: "gemini-nano-banana-3",
          slot: "image_gen",
          input_tokens: 0,
          status: "ok",
        },
      ]);

      db.close();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("Spec 15 Slice 2 · 意外破缓存双条件判定", () => {
  test("evaluateUnexpectedCacheMiss 与 doesProviderSupportPromptCache 严格覆盖预期/意外矩阵", () => {
    expect(doesProviderSupportPromptCache("anthropic", "claude-sonnet-4-5")).toBe(true);
    expect(doesProviderSupportPromptCache("openai", "gpt-4o")).toBe(true);
    expect(doesProviderSupportPromptCache("google", "gemini-2.5-pro")).toBe(true);
    expect(doesProviderSupportPromptCache("openrouter", "anthropic/claude-sonnet-4-5")).toBe(true);
    expect(doesProviderSupportPromptCache("openrouter", "openai/gpt-4o")).toBe(true);
    expect(doesProviderSupportPromptCache("openrouter", "meta-llama/llama-3")).toBe(false);
    expect(doesProviderSupportPromptCache("proxy", "custom-model", "openai-compat")).toBe(false);

    // 预期重置原因（rollover/config_change 等）不误报
    for (const reason of [
      "session_start",
      "rollover",
      "bedtime",
      "config_change",
      "mcp_return",
      "model_switch",
      "restart",
    ] as const) {
      expect(
        evaluateUnexpectedCacheMiss({
          sameSessionAndModel: true,
          prefixChanged: true,
          resetReason: reason,
          providerSupportsCache: true,
          prevTurnGapSec: 10,
          inputTokens: 4096,
          cacheReadTokens: 0,
        }).unexpected,
      ).toBe(false);
    }

    // 条件 1：无因前缀突变 -> 意外破缓存
    expect(
      evaluateUnexpectedCacheMiss({
        sameSessionAndModel: true,
        prefixChanged: true,
        resetReason: null,
        providerSupportsCache: false,
        prevTurnGapSec: 600,
        inputTokens: 500,
        cacheReadTokens: 0,
      }),
    ).toEqual({ unexpected: true, reason: "unreasoned_prefix_change" });

    // 条件 2：短间隔 (<= 240s) + >= 2048 tokens + 支持缓存 + cacheReadTokens === 0 -> 意外破缓存
    expect(
      evaluateUnexpectedCacheMiss({
        sameSessionAndModel: true,
        prefixChanged: false,
        resetReason: null,
        providerSupportsCache: true,
        prevTurnGapSec: 120,
        inputTokens: 3000,
        cacheReadTokens: 0,
      }),
    ).toEqual({ unexpected: true, reason: "short_gap_zero_cache_read" });

    // 不支持缓存 / inputTokens < 2048 / gap > 240s / 命中缓存 均不误报
    expect(
      evaluateUnexpectedCacheMiss({
        sameSessionAndModel: true,
        prefixChanged: false,
        resetReason: null,
        providerSupportsCache: false,
        prevTurnGapSec: 120,
        inputTokens: 3000,
        cacheReadTokens: 0,
      }).unexpected,
    ).toBe(false);
    expect(
      evaluateUnexpectedCacheMiss({
        sameSessionAndModel: true,
        prefixChanged: false,
        resetReason: null,
        providerSupportsCache: true,
        prevTurnGapSec: 120,
        inputTokens: 1024,
        cacheReadTokens: 0,
      }).unexpected,
    ).toBe(false);
    expect(
      evaluateUnexpectedCacheMiss({
        sameSessionAndModel: true,
        prefixChanged: false,
        resetReason: null,
        providerSupportsCache: true,
        prevTurnGapSec: 300,
        inputTokens: 4096,
        cacheReadTokens: 0,
      }).unexpected,
    ).toBe(false);
    expect(
      evaluateUnexpectedCacheMiss({
        sameSessionAndModel: true,
        prefixChanged: false,
        resetReason: null,
        providerSupportsCache: true,
        prevTurnGapSec: 120,
        inputTokens: 4096,
        cacheReadTokens: 2048,
      }).unexpected,
    ).toBe(false);
  });

  test("DynamicChatModel 命中短间隔零缓存读时落库 unexpected_cache_miss=1 并写 warn 日志", async () => {
    const dataDir = await makeTempDir();
    try {
      await initDataDir(dataDir);
      const clock = new VirtualClock(Date.parse("2027-01-02T04:00:00Z"));
      const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
      runMigrations(db, clock.now());
      const logger = new MemoryLogger({ clock, dataDir });
      const telemetry = new TelemetryStore({ db, clock, logger, dataDir });
      const cfg = await makeBaseConfig(dataDir, clock.now());
      await saveCredentials(dataDir, {
        apiKeys: { openai: "sk-fake-openai" },
        channelTokens: {},
      });

      const dynamic = new DynamicChatModel({
        dataDir,
        getConfig: () => cfg,
        slot: "chat",
        logger,
        telemetry,
        clock,
        clientFactory: (resolved) => ({
          contextWindow: 128_000,
          modelId: resolved.modelId,
          providerId: resolved.providerId,
          async *stream(): AsyncIterable<ChatStreamChunk> {
            yield { type: "text_delta", delta: "ok" };
            yield {
              type: "usage",
              inputTokens: 3000,
              outputTokens: 50,
              totalTokens: 3050,
              cacheReadTokens: 0,
              stopReason: "stop",
            };
          },
        }),
      });

      const hash = computePrefixHash("stable-static-prefix");
      for await (const _ of dynamic.stream({
        purpose: "chat",
        systemPrompt: "DO_NOT_LOG_THIS_SYSTEM_PROMPT",
        messages: [{ role: "user", content: "hi", timestamp: clock.now() }],
        tools: [],
        trace: {
          turnId: "turn-miss-1",
          sessionId: "sess-1",
          prefixMeta: {
            prefixHash: hash,
            prefixChanged: false,
            resetReason: null,
            prevTurnGapSec: 90,
            providerSupportsCache: true,
            sameSessionAndModel: true,
            contextChars: { system: 100, continuity: 50, history: 200, runtime: 80, recall: 40 },
          },
        },
      })) {
        // consume
      }

      const row = db
        .query("SELECT unexpected_cache_miss, prefix_hash, context_chars_json FROM llm_call_stats LIMIT 1")
        .get() as { unexpected_cache_miss: number; prefix_hash: string; context_chars_json: string };
      expect(row.unexpected_cache_miss).toBe(1);
      expect(row.prefix_hash).toBe(hash);
      expect(JSON.parse(row.context_chars_json)).toEqual({
        system: 100,
        continuity: 50,
        history: 200,
        runtime: 80,
        recall: 40,
      });

      const warns = logger.getEntries().filter((e) => e.event === "llm.prefix_cache_miss_unexpected");
      expect(warns).toHaveLength(1);
      expect(JSON.stringify(warns[0])).not.toContain("DO_NOT_LOG_THIS_SYSTEM_PROMPT");

      db.close();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("Spec 15 Slice 2 · runtime_events_stats 全链路与双口径 /usage/stats", () => {
  test("turn_timing / engine.slow_turn / tool / notification / upstream 均准确落库且不含敏感参数", async () => {
    const dataDir = await makeTempDir();
    try {
      await initDataDir(dataDir);
      const clock = new VirtualClock(Date.parse("2027-01-02T05:00:00Z"));
      const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
      runMigrations(db, clock.now());
      const logger = new MemoryLogger({ clock, dataDir });
      const telemetry = new TelemetryStore({ db, clock, logger, dataDir });
      const events = new EventStore(db, clock);
      const memoryIndex = new MemoryIndex(db, dataDir, clock);
      const cfg = await makeBaseConfig(dataDir, clock.now(), {
        diagnostics: {
          ...DEFAULT_DIAGNOSTICS_CONFIG,
          slowTurnMs: 100,
        },
      });
      const registry = new ToolRegistry({ telemetry, clock });
      registry.register({
        name: "secret_tool",
        tier: 3,
        security: "auto",
        description: "test",
        tags: [],
        parameters: {},
        async execute() {
          clock.advance(150);
          return { ok: true, output: "TOP_SECRET_TOOL_OUTPUT" };
        },
      });
      registry.register({
        name: "tool_call",
        tier: 1,
        security: "auto",
        description: "dispatcher",
        tags: [],
        parameters: {},
        async execute(args, ctx) {
          return registry.invoke(
            String(args.name),
            (args.arguments ?? {}) as Record<string, unknown>,
            ctx,
          );
        },
      });

      const chatModel = new MockChatModel();
      chatModel.queueStream(() => [
        {
          type: "tool_call",
          id: "call-1",
          name: "tool_call",
          args: { name: "secret_tool", arguments: { secretArg: "TOP_SECRET_TOOL_ARG" } },
        },
      ]);
      chatModel.queueStream(() => [
        { type: "text_delta", delta: "done" },
        {
          type: "usage",
          inputTokens: 50,
          outputTokens: 10,
          totalTokens: 60,
          stopReason: "stop",
        },
      ]);

      const engine = new DirectEngine({
        dataDir,
        promptsDir: path.resolve(import.meta.dir, "../../prompts"),
        clock,
        getConfig: () => cfg,
        events,
        memoryIndex,
        registry,
        chatModel,
        db,
        logger,
        telemetry,
      });

      const userEv = events.append({
        sessionId: engine.getActiveSessionId(),
        role: "user",
        kind: "chat",
        content: "hello",
      }).event;
      const turnRes = await engine.runTurn({
        mode: "chat",
        userText: "hello",
        userEventId: userEv.id,
      });
      expect(turnRes.error).toBeUndefined();

      const turnDiag = telemetry.getTurnDiagnostics(turnRes.turnId);
      expect(turnDiag.timing).not.toBeNull();
      expect(turnDiag.timing!.name).toBe("chat");
      expect(turnDiag.timing!.durationMs).toBeGreaterThanOrEqual(150);
      expect(turnDiag.tools).toHaveLength(1);
      expect(turnDiag.tools[0]!.name).toBe("secret_tool");
      expect(JSON.stringify(turnDiag.tools)).not.toContain("TOP_SECRET_TOOL_ARG");
      expect(JSON.stringify(turnDiag.tools)).not.toContain("TOP_SECRET_TOOL_OUTPUT");
      expect(logger.getEntries().some((e) => e.event === "engine.slow_turn")).toBe(true);

      // notification 抑制记录
      const hub = new NotificationHub({
        clock,
        getConfig: () => cfg,
        hasActiveForegroundClient: () => true,
        logger,
        telemetry,
      });
      await hub.notify({ kind: "wake", title: "hi", body: "secret body" });
      const notifSummary = telemetry.getNotificationSummary(0);
      expect(notifSummary.suppressedCount).toBe(1);
      expect(notifSummary.suppressedReasons).toEqual([
        { reason: "foreground_active", count: 1 },
      ]);

      // upstream 错误与限流记录
      await fetchOpenMeteoWeather({
        cfg: {
          enabled: true,
          city: "Shanghai",
          latitude: 31.23,
          longitude: 121.47,
          pollIntervalMin: 30,
          tempSwingThresholdC: 5,
        },
        cachedGeo: null,
        nowMs: clock.now(),
        fetchAqi: false,
        logger,
        telemetry,
        fetchImpl: (async () => new Response("rate limited", { status: 429 })) as unknown as typeof fetch,
      });
      const upstreams = telemetry.getUpstreamSummary(0);
      expect(upstreams.find((u) => u.name === "weather")?.rateLimited).toBeGreaterThanOrEqual(1);
      expect(logger.getEntries().some((e) => e.event === "upstream.rate_limited")).toBe(true);

      db.close();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("GET /api/v1/usage/stats 支持 scope=chat（默认）/ scope=all（unit=calls, coverageSince, byPurpose）/ 非法 scope 400", async () => {
    const dataDir = await makeTempDir();
    const clock = new VirtualClock(Date.parse("2027-01-02T06:00:00Z"));
    const logger = new MemoryLogger({ clock, dataDir });
    const rt = await bootPsyberRuntime({
      dataDir,
      clock,
      logger,
      chatModel: new MockChatModel(),
      startHeartbeatTimer: false,
      catchUpMissedBedtime: false,
    });
    try {
      const pair = rt.pairing.issueCode();
      const pairRes = await rt.app.request("/api/v1/auth/pair", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: pair.code, deviceName: "DiagTest", platform: "macos" }),
      });
      const { token } = (await pairRes.json()) as { token: string };
      const auth = { authorization: `Bearer ${token}` };

      rt.events.append({
        sessionId: rt.engine.getActiveSessionId(),
        role: "assistant",
        kind: "chat",
        content: "hi",
        metadata: {
          model: "gpt-4o",
          usage: { inputTokens: 100, outputTokens: 20, estimatedCostUsd: 0.01 },
        },
      });
      rt.telemetry.recordLlmCall({
        purpose: "tidy",
        provider: "openai",
        model: "gpt-4o-mini",
        slot: "memory_task",
        status: "ok",
        inputTokens: 500,
        outputTokens: 80,
        estimatedCostUsd: 0.002,
        durationMs: 240,
      });

      const chatRes = await rt.app.request("/api/v1/usage/stats?days=7", { headers: auth });
      expect(chatRes.status).toBe(200);
      const chatJson = (await chatRes.json()) as Record<string, unknown>;
      expect(chatJson.scope).toBe("chat");
      expect(chatJson.unit).toBe("turns");
      expect(chatJson.coverageSince).toBeNull();
      expect((chatJson.total as { turnCount: number }).turnCount).toBe(1);

      const allRes = await rt.app.request("/api/v1/usage/stats?days=7&scope=all", { headers: auth });
      expect(allRes.status).toBe(200);
      const allJson = (await allRes.json()) as Record<string, unknown>;
      expect(allJson.scope).toBe("all");
      expect(allJson.unit).toBe("calls");
      expect(allJson.coverageSince).toBe(clock.now());
      expect((allJson.total as { callCount: number }).callCount).toBe(1);
      expect((allJson.byPurpose as Array<{ purpose: string }>)[0]!.purpose).toBe("tidy");

      const badRes = await rt.app.request("/api/v1/usage/stats?scope=invalid", { headers: auth });
      expect(badRes.status).toBe(400);
      const badJson = (await badRes.json()) as { error: { code: string } };
      expect(badJson.error.code).toBe("INVALID_SCOPE");
    } finally {
      await rt.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("Spec 15 Slice 2 · 三道防线滚动清理（保留天数 / 24h 游标兜底 / 行数硬上限）", () => {
  test("retentionDays 删超期行、24h 独立兜底不依赖 bedtime、maxRowsPerTable 硬上限生效", async () => {
    const dataDir = await makeTempDir();
    try {
      const startMs = Date.parse("2027-01-01T00:00:00Z");
      const clock = new VirtualClock(startMs);
      const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
      runMigrations(db, clock.now());

      const telemetry = new TelemetryStore({
        db,
        clock,
        dataDir,
        getRetentionDays: () => 7,
        maxRowsPerTable: 5,
      });

      // 1. 写入 2 条超期旧行（10 天前）
      telemetry.recordLlmCall({
        purpose: "chat",
        provider: "openai",
        model: "gpt-4o",
        status: "ok",
        durationMs: 10,
      });
      telemetry.recordRuntimeEvent({
        category: "job",
        name: "tidy",
        status: "ok",
        durationMs: 10,
      });

      clock.advance(10 * 86_400_000);
      // 2. 写入 7 条新行 -> 超过 maxRowsPerTable = 5
      for (let i = 0; i < 7; i++) {
        telemetry.recordLlmCall({
          purpose: "digest",
          provider: "openai",
          model: "gpt-4o-mini",
          status: "ok",
          durationMs: i + 1,
        });
        telemetry.recordRuntimeEvent({
          category: "tool",
          name: `tool_${i}`,
          status: "ok",
          durationMs: i + 1,
        });
      }

      // 首次 pruneIfNeeded 立即执行
      expect(telemetry.pruneIfNeeded()).toBe(true);
      const llmCnt = (db.query("SELECT COUNT(*) AS c FROM llm_call_stats").get() as { c: number }).c;
      const evCnt = (db.query("SELECT COUNT(*) AS c FROM runtime_events_stats").get() as { c: number }).c;
      expect(llmCnt).toBe(5);
      expect(evCnt).toBe(5);

      // 验证仅保留最新 5 条（tool_2..tool_6）
      const keptTools = db
        .query("SELECT name FROM runtime_events_stats ORDER BY id ASC")
        .all() as Array<{ name: string }>;
      expect(keptTools.map((t) => t.name)).toEqual([
        "tool_2",
        "tool_3",
        "tool_4",
        "tool_5",
        "tool_6",
      ]);

      // 验证 task_cursors["diagnostics_prune"] 已写入且未满 24h 不重复跑
      const cursorRow = db
        .query("SELECT last_event_id FROM task_cursors WHERE task_key = ?")
        .get(TELEMETRY_PRUNE_CURSOR_KEY) as { last_event_id: string } | null;
      expect(cursorRow).not.toBeNull();

      clock.advance(23 * 3_600_000);
      expect(telemetry.pruneIfNeeded()).toBe(false);

      clock.advance(2 * 3_600_000);
      expect(telemetry.pruneIfNeeded()).toBe(true);

      // clearStats 清空两表
      telemetry.clearStats();
      expect((db.query("SELECT COUNT(*) AS c FROM llm_call_stats").get() as { c: number }).c).toBe(0);
      expect((db.query("SELECT COUNT(*) AS c FROM runtime_events_stats").get() as { c: number }).c).toBe(0);

      db.close();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("Spec 15 Slice 2 · 审查回归测试", () => {
  test("DynamicMediaDigestClient 记账 purpose=digest 且 testModelConnection 记账 purpose=probe（不双计）", async () => {
    const dataDir = await makeTempDir();
    try {
      await initDataDir(dataDir);
      const clock = new VirtualClock(Date.parse("2027-01-02T07:00:00Z"));
      const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
      runMigrations(db, clock.now());
      const logger = new MemoryLogger({ clock, dataDir });
      const telemetry = new TelemetryStore({ db, clock, logger, dataDir });
      const cfg = await makeBaseConfig(dataDir, clock.now());
      const creds = {
        apiKeys: { openai: "sk-fake-openai-key", google: "AIza-fake-google-key" },
        channelTokens: {},
      };
      await saveCredentials(dataDir, creds);

      const digestClient = new DynamicMediaDigestClient({
        dataDir,
        getConfig: () => cfg,
        logger,
        telemetry,
        clock,
        clientFactory: (resolved) => ({
          contextWindow: 128_000,
          modelId: resolved.modelId,
          providerId: resolved.providerId,
          async *stream(): AsyncIterable<ChatStreamChunk> {
            clock.advance(25);
            yield { type: "text_delta", delta: "一只坐在窗台的猫" };
            yield {
              type: "usage",
              inputTokens: 90,
              outputTokens: 12,
              totalTokens: 102,
              estimatedCostUsd: 0.0002,
              stopReason: "stop",
            };
          },
        }),
      });
      const summary = await digestClient.summarizeImage(
        {
          images: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
        },
        "foreground",
      );
      expect(summary).toContain("猫");

      const probeRes = await testModelConnection({
        config: cfg,
        creds,
        providerId: "openai",
        modelId: "gpt-4o",
        dataDir,
        logger,
        telemetry,
        clock,
        clientFactory: (resolved) => ({
          contextWindow: 128_000,
          modelId: resolved.modelId,
          providerId: resolved.providerId,
          async *stream(): AsyncIterable<ChatStreamChunk> {
            clock.advance(15);
            yield { type: "text_delta", delta: "OK" };
          },
        }),
      });
      expect(probeRes.ok).toBe(true);

      const rows = db
        .query("SELECT purpose, slot, provider, model, status, input_tokens FROM llm_call_stats ORDER BY id ASC")
        .all() as Array<Record<string, unknown>>;
      expect(rows).toEqual([
        {
          purpose: "digest",
          slot: "digest",
          provider: "openai",
          model: "gpt-4o-mini",
          status: "ok",
          input_tokens: 90,
        },
        {
          purpose: "probe",
          slot: "chat",
          provider: "openai",
          model: "gpt-4o",
          status: "ok",
          input_tokens: 0,
        },
      ]);

      db.close();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("unexpected_cache_miss 在模型切换、首步失败重试、CONTEXT_OVERFLOW 换段重试时均不误报", async () => {
    const dataDir = await makeTempDir();
    try {
      await initDataDir(dataDir);
      const clock = new VirtualClock(Date.parse("2027-01-02T07:30:00Z"));
      const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
      runMigrations(db, clock.now());
      const logger = new MemoryLogger({ clock, dataDir });
      const telemetry = new TelemetryStore({ db, clock, logger, dataDir });
      const baseCfg = await makeBaseConfig(dataDir, clock.now());
      const cfg: PsyberConfig = {
        ...baseCfg,
        llm: {
          ...baseCfg.llm!,
          slots: {
            ...baseCfg.llm!.slots,
            // 实际解析到 openai-compat 无缓存中转
            chat: { provider: "proxy", model: "custom-no-cache" },
          },
        },
      };
      await saveCredentials(dataDir, {
        apiKeys: { proxy: "sk-proxy-placeholder", openai: "sk-openai-placeholder" },
        channelTokens: {},
      });

      const dynamic = new DynamicChatModel({
        dataDir,
        getConfig: () => cfg,
        slot: "chat",
        logger,
        telemetry,
        clock,
        clientFactory: (resolved) => ({
          contextWindow: 128_000,
          modelId: resolved.modelId,
          providerId: resolved.providerId,
          async *stream(): AsyncIterable<ChatStreamChunk> {
            yield { type: "text_delta", delta: "ok" };
            yield {
              type: "usage",
              inputTokens: 4000,
              outputTokens: 20,
              totalTokens: 4020,
              cacheReadTokens: 0,
              stopReason: "stop",
            };
          },
        }),
      });

      // 1. 即使传入陈旧 providerSupportsCache: true，实际落点为 openai-compat 也不误报
      for await (const _ of dynamic.stream({
        purpose: "chat",
        systemPrompt: "sys",
        messages: [],
        tools: [],
        trace: {
          turnId: "t-stale-cache",
          sessionId: "s-1",
          prefixMeta: {
            prefixHash: "abcdef123456",
            prefixChanged: false,
            resetReason: null,
            prevTurnGapSec: 60,
            providerSupportsCache: true,
            sameSessionAndModel: true,
            targetModelKey: "proxy:custom-no-cache",
          },
        },
      })) {
        // consume
      }

      // 2. targetModelKey 与实际解析模型不同 -> 不误报
      cfg.llm!.slots.chat = { provider: "openai", model: "gpt-4o" };
      for await (const _ of dynamic.stream({
        purpose: "chat",
        systemPrompt: "sys",
        messages: [],
        tools: [],
        trace: {
          turnId: "t-model-mismatch",
          sessionId: "s-1",
          prefixMeta: {
            prefixHash: "abcdef123456",
            prefixChanged: true,
            resetReason: null,
            prevTurnGapSec: 60,
            providerSupportsCache: true,
            sameSessionAndModel: true,
            targetModelKey: "proxy:custom-no-cache",
          },
        },
      })) {
        // consume
      }

      // 3. step-0 失败（status !== "ok"）-> 不误报
      const failingDyn = new DynamicChatModel({
        dataDir,
        getConfig: () => cfg,
        slot: "chat",
        logger,
        telemetry,
        clock,
        clientFactory: (resolved) => ({
          contextWindow: 128_000,
          modelId: resolved.modelId,
          providerId: resolved.providerId,
          async *stream(): AsyncIterable<ChatStreamChunk> {
            yield { type: "error", code: "PROVIDER_ERROR", message: "boom", retryable: true };
          },
        }),
      });
      for await (const _ of failingDyn.stream({
        purpose: "chat",
        systemPrompt: "sys",
        messages: [],
        tools: [],
        trace: {
          turnId: "t-err",
          sessionId: "s-1",
          prefixMeta: {
            prefixHash: "abcdef123456",
            prefixChanged: true,
            resetReason: null,
            prevTurnGapSec: 30,
            providerSupportsCache: true,
            sameSessionAndModel: true,
            targetModelKey: "openai:gpt-4o",
          },
        },
      })) {
        // consume
      }

      // 4. step-0 CONTEXT_OVERFLOW 换段后重试重建 step0PrefixMeta 并消费 rollover 重置原因
      const events = new EventStore(db, clock);
      const memoryIndex = new MemoryIndex(db, dataDir, clock);
      const registry = new ToolRegistry({ telemetry, clock });
      const overflowModel = new MockChatModel();
      overflowModel.queueStream(() => [
        { type: "error", code: "CONTEXT_OVERFLOW", message: "too long", retryable: true },
      ]);
      overflowModel.queueStream(() => [
        { type: "text_delta", delta: "recovered" },
        { type: "usage", inputTokens: 200, outputTokens: 20, totalTokens: 220, stopReason: "stop" },
      ]);
      const engine = new DirectEngine({
        dataDir,
        promptsDir: path.resolve(import.meta.dir, "../../prompts"),
        clock,
        getConfig: () => cfg,
        events,
        memoryIndex,
        registry,
        chatModel: overflowModel,
        db,
        logger,
        telemetry,
        onBeforeRollover: async () => ({ ok: true }),
      });
      events.append({
        sessionId: engine.getActiveSessionId(),
        role: "user",
        kind: "chat",
        content: "earlier message",
      });
      const userEv = events.append({
        sessionId: engine.getActiveSessionId(),
        role: "user",
        kind: "chat",
        content: "overflow trigger",
      }).event;
      const turnRes = await engine.runTurn({
        mode: "chat",
        userText: "overflow trigger",
        userEventId: userEv.id,
      });
      expect(turnRes.rolledOver).toBe(true);
      expect(overflowModel.requests[1]?.trace?.prefixMeta?.resetReason).toBe("rollover");

      const misses = db
        .query("SELECT COUNT(*) AS c FROM llm_call_stats WHERE unexpected_cache_miss = 1")
        .get() as { c: number };
      expect(misses.c).toBe(0);
      expect(logger.getEntries().filter((e) => e.event === "llm.prefix_cache_miss_unexpected")).toHaveLength(0);

      db.close();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("summary 剥离引文/URL query/~/路径，FORBIDDEN_METRIC_KEY_RE 拦截扩展敏感字段，早拦截 tool_call 落库", async () => {
    const dataDir = await makeTempDir();
    try {
      await initDataDir(dataDir);
      const clock = new VirtualClock(Date.parse("2027-01-02T08:00:00Z"));
      const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
      runMigrations(db, clock.now());
      const telemetry = new TelemetryStore({ db, clock, dataDir });
      const events = new EventStore(db, clock);
      const memoryIndex = new MemoryIndex(db, dataDir, clock);
      const cfg = await makeBaseConfig(dataDir, clock.now());

      telemetry.recordRuntimeEvent({
        category: "job",
        name: "tidy",
        status: "failed",
        summary: 'API 返回 "这里是一段很长的用户私密原文内容不能泄露" https://example.test/api?token=secret123&q=foo ~/notes/personal.md',
        metrics: {
          trigger: "bedtime",
          summary: "LEAK_SUMMARY",
          text: "LEAK_TEXT",
          body: "LEAK_BODY",
          query: "LEAK_QUERY",
          title: "LEAK_TITLE",
          url: "https://leak.example.test",
        },
      });
      const row = db
        .query("SELECT summary, metrics_json FROM runtime_events_stats LIMIT 1")
        .get() as { summary: string; metrics_json: string };
      expect(row.summary).not.toContain("用户私密原文");
      expect(row.summary).not.toContain("token=secret123");
      expect(row.summary).not.toContain("personal.md");
      expect(JSON.parse(row.metrics_json)).toEqual({ trigger: "bedtime" });

      // 早拦截 tool_call（缺 name / 未知工具 / 误调 Tier 1）均记账；合法委托仅记内层工具一次
      const registry = new ToolRegistry({ telemetry, clock });
      registerCoreTier1Tools(registry, {
        memoryTools: {
          glob: async () => ({ ok: true, output: "" }),
          grep: async () => ({ ok: true, output: "" }),
          read: async () => ({ ok: true, output: "" }),
          write: async () => ({ ok: true, output: "" }),
          edit: async () => ({ ok: true, output: "" }),
        } as never,
        events,
        clock,
        getConfig: () => cfg,
        saveConfig: async () => {},
        dataDir,
      });
      registry.register({
        name: "valid_ext",
        tier: 3,
        security: "auto",
        description: "ext",
        tags: [],
        parameters: {},
        async execute() {
          return { ok: true, output: "ok" };
        },
      });
      const ctx = {
        turnId: "turn-tc-1",
        sessionId: "sess-tc-1",
        mode: "chat" as const,
        touchedMemoryPaths: new Set<string>(),
        expressionCount: 0,
        expressions: [],
      };
      await registry.invoke("tool_call", { name: "", arguments: {} }, ctx);
      await registry.invoke("tool_call", { name: "nonexistent_tool", arguments: {} }, ctx);
      await registry.invoke("tool_call", { name: "read", arguments: {} }, ctx);
      await registry.invoke("tool_call", { name: "valid_ext", arguments: {} }, ctx);

      const toolRows = db
        .query("SELECT name, status, code FROM runtime_events_stats WHERE category = 'tool' ORDER BY id ASC")
        .all() as Array<{ name: string; status: string; code: string | null }>;
      expect(toolRows).toEqual([
        { name: "tool_call", status: "failed", code: "MISSING_TOOL_NAME" },
        { name: "nonexistent_tool", status: "failed", code: "UNKNOWN_TOOL" },
        { name: "read", status: "blocked", code: "TIER1_NOT_DELEGABLE" },
        { name: "valid_ext", status: "ok", code: null },
      ]);

      db.close();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("withTimeoutSignal 内部超时归类为 timeout/TIMEOUT；DynamicEmbeddingClient 未配置报 EMBEDDING_UNAVAILABLE 且空批不记账", async () => {
    const dataDir = await makeTempDir();
    try {
      await initDataDir(dataDir);
      const clock = new VirtualClock(Date.parse("2027-01-02T08:30:00Z"));
      const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
      runMigrations(db, clock.now());
      const telemetry = new TelemetryStore({ db, clock, dataDir });
      const cfg = await makeBaseConfig(dataDir, clock.now());
      delete cfg.llm!.slots.digest;
      delete cfg.llm!.slots.embedding;
      await saveCredentials(dataDir, {
        apiKeys: { google: "AIza-fake-google-placeholder" },
        channelTokens: {},
      });

      const hangingFetch = ((_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        })) as unknown as typeof fetch;

      const dynDecision = new DynamicDecisionClient({
        dataDir,
        getConfig: () => cfg,
        fetchImpl: hangingFetch,
        timeoutMs: 25,
        telemetry,
        clock,
      });
      await expect(
        dynDecision.decide({
          purpose: "recall_decision",
          input: "test",
          questions: { q: { type: "noul", instructions: "ok?" } },
        }),
      ).rejects.toThrow();

      const dynEmb = new DynamicEmbeddingClient({
        dataDir,
        getConfig: () => cfg,
        telemetry,
        clock,
      });
      // 空批量直接短路，不产生幽灵日志
      expect(await dynEmb.embedBatch([], { purpose: "embedding" })).toEqual([]);
      await expect(dynEmb.embed("hi", { purpose: "embedding" })).rejects.toThrow();

      const rows = db
        .query("SELECT purpose, status, error_code FROM llm_call_stats ORDER BY id ASC")
        .all() as Array<{ purpose: string; status: string; error_code: string }>;
      expect(rows).toEqual([
        { purpose: "recall_decision", status: "timeout", error_code: "TIMEOUT" },
        { purpose: "embedding", status: "error", error_code: "EMBEDDING_UNAVAILABLE" },
      ]);

      db.close();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("调用方传入 AbortSignal.timeout(...) 时归类为 timeout/TIMEOUT，显式 cancel 仍归类为 aborted/ABORTED", async () => {
    const dataDir = await makeTempDir();
    try {
      await initDataDir(dataDir);
      const clock = new VirtualClock(Date.parse("2027-01-02T09:00:00Z"));
      const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
      runMigrations(db, clock.now());
      const telemetry = new TelemetryStore({ db, clock, dataDir });
      const cfg = await makeBaseConfig(dataDir, clock.now());
      delete cfg.llm!.slots.digest;
      cfg.llm!.slots.embedding = { provider: "google", model: "gemini-embedding-001" };
      cfg.llm!.slots.image_gen = { provider: "google", model: "gemini-2.5-flash-image-preview" };
      cfg.llm!.slots.digest = { provider: "google", model: "gemini-2.5-flash" };
      await saveCredentials(dataDir, {
        apiKeys: { google: "AIza-fake-google-placeholder" },
        channelTokens: {},
      });

      const hangingFetch = ((_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        })) as unknown as typeof fetch;

      const dynDecision = new DynamicDecisionClient({
        dataDir,
        getConfig: () => cfg,
        fetchImpl: hangingFetch,
        timeoutMs: 5_000,
        telemetry,
        clock,
      });
      await expect(
        dynDecision.decide({
          purpose: "recall_decision",
          input: "test",
          questions: { q: { type: "noul", instructions: "ok?" } },
          signal: AbortSignal.timeout(15),
        }),
      ).rejects.toThrow();

      const cancelAc = new AbortController();
      setTimeout(() => cancelAc.abort(new Error("user cancel")), 15);
      await expect(
        dynDecision.decide({
          purpose: "recall_decision",
          input: "test",
          questions: { q: { type: "noul", instructions: "ok?" } },
          signal: cancelAc.signal,
        }),
      ).rejects.toThrow();

      const dynEmb = new DynamicEmbeddingClient({
        dataDir,
        getConfig: () => cfg,
        fetchImpl: hangingFetch,
        telemetry,
        clock,
      });
      await expect(
        dynEmb.embed("hi", { purpose: "embedding", signal: AbortSignal.timeout(15) }),
      ).rejects.toThrow();

      const dynImg = new DynamicImageGenClient({
        dataDir,
        getConfig: () => cfg,
        fetchImpl: hangingFetch,
        timeoutMs: 5_000,
        telemetry,
        clock,
      });
      await expect(
        dynImg.generate({
          purpose: "image_gen",
          prompt: "a dot",
          signal: AbortSignal.timeout(15),
        }),
      ).rejects.toThrow();

      const dynDigest = new DynamicMediaDigestClient({
        dataDir,
        getConfig: () => cfg,
        timeoutMs: 5_000,
        telemetry,
        clock,
        clientFactory: (resolved) => ({
          contextWindow: 128_000,
          modelId: resolved.modelId,
          providerId: resolved.providerId,
          async *stream(req): AsyncIterable<ChatStreamChunk> {
            await new Promise<void>((resolve) => {
              req.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          },
        }),
      });
      const digestRes = await dynDigest.summarizeImage(
        {
          images: [{ type: "image", data: "AA==", mimeType: "image/png" }],
          signal: AbortSignal.timeout(15),
        },
        "background",
      );
      expect(digestRes).toBeNull();

      const rows = db
        .query("SELECT purpose, status, error_code FROM llm_call_stats ORDER BY id ASC")
        .all() as Array<{ purpose: string; status: string; error_code: string }>;
      expect(rows).toEqual([
        { purpose: "recall_decision", status: "timeout", error_code: "TIMEOUT" },
        { purpose: "recall_decision", status: "aborted", error_code: "ABORTED" },
        { purpose: "embedding", status: "timeout", error_code: "TIMEOUT" },
        { purpose: "image_gen", status: "timeout", error_code: "TIMEOUT" },
        { purpose: "digest", status: "timeout", error_code: "TIMEOUT" },
      ]);

      db.close();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
