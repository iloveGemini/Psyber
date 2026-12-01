#!/usr/bin/env bun
/**
 * 周期脉冲唤醒门控（Spec 06）多日影子干跑与有/无记忆对比脚本（纯只读、零副作用、绝不发消息也不改库）：
 *
 * 用法：
 *   # 一键对比「无记忆基线」vs「挂测试目录记忆」（默认 compare 模式）：
 *   cd server && bun run pulse:dryrun -- --data-dir ~/.psyber/test
 *
 *   # 仅跑无记忆基线（测 prompts/wake-gate.md 本身会不会判错）：
 *   cd server && bun run pulse:dryrun -- --data-dir ~/.psyber/test --mode baseline
 *
 *   # 仅跑带记忆模式（测试目录的 core/state.md、core/open.md、core/dates.md 与近期真实对话尾声）：
 *   cd server && bun run pulse:dryrun -- --data-dir ~/.psyber/test --mode memory --verbose
 *
 *   # 仅从 --config-dir 读取 decision/digest 模型凭据，不读其记忆（或用 --data-dir 指定测试副本）：
 *   cd server && bun run pulse:dryrun -- --data-dir ~/.psyber/test --threshold 0.65 --timeout 5000
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fromWallClock, localDay } from "../src/core/clock.ts";
import { loadOrCreateConfig, mergePulseConfig } from "../src/core/config.ts";
import { openDatabase } from "../src/core/db.ts";
import type { DecisionClient } from "../src/core/decision.ts";
import { stripFrontmatter } from "../src/core/prompts.ts";
import { expandHomePath } from "../src/extensions/bash.ts";
import { ModelCatalogService } from "../src/llm/catalog.ts";
import { DynamicDecisionClient, LlmFallbackDecisionClient } from "../src/llm/decision.ts";
import { DynamicChatModel } from "../src/llm/router.ts";
import { findUpcomingCoreDates } from "../src/memory/dates.ts";
import { filterActiveStateMarkdown } from "../src/memory/frontmatter.ts";
import {
  evaluatePulseWakeGate,
  renderPulseSnapshot,
  type PulseEvaluationResult,
  type PulseSnapshotInput,
} from "../src/mood/pulse.ts";

export type DryrunMode = "baseline" | "memory" | "compare";

interface CliOpts {
  dataDir: string;
  promptsDir: string;
  mode: DryrunMode;
  threshold: number;
  timeoutMs: number;
  allowProdDir: boolean;
  verbose: boolean;
}

export interface RealMemoryOverlay {
  activeStateItems: string[];
  openItems: string[];
  upcomingDates: string[];
  recentConversationTail: string[];
  residentMoodNote: string | null;
}

export interface PulseScenarioCase {
  id: string;
  label: string;
  /** 期望方向（仅用于报告提示，不影响模型判分） */
  expectation: "hard_block" | "low" | "borderline" | "high";
  /** 构造该时刻的 PulseSnapshotInput（baseline 为无真实记忆基线，overlay 为测试库真实记忆） */
  buildInput: (timeZone: string, overlay: RealMemoryOverlay | null) => PulseSnapshotInput;
}

function resolveDataDirInput(rawPath: string): string {
  return path.resolve(expandHomePath(rawPath.trim()));
}

function assertSafeDataDir(dataDir: string, allowProdDir: boolean): void {
  const prodDefault = path.resolve(os.homedir(), ".psyber", "default");
  if (!allowProdDir && path.resolve(dataDir) === prodDefault) {
    throw new Error(
      `安全拦截：禁止直接指向默认正式目录 (${prodDefault})！请使用专用测试副本（如 --data-dir ~/.psyber/test），若确认只读试跑请显式传 --allow-prod-dir。`,
    );
  }
}

function parseArgs(argv: string[]): CliOpts {
  const defaultDir =
    process.env.PSYBER_DATA_DIR || path.join(os.homedir() || ".", ".psyber", "test");
  const opts: CliOpts = {
    dataDir: resolveDataDirInput(defaultDir),
    promptsDir: path.resolve(import.meta.dir, "../../prompts"),
    mode: "compare",
    threshold: 0.65,
    timeoutMs: 8000,
    allowProdDir: false,
    verbose: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--data-dir" && argv[i + 1]) {
      opts.dataDir = resolveDataDirInput(argv[++i]!);
    } else if (a === "--prompts-dir" && argv[i + 1]) {
      opts.promptsDir = path.resolve(argv[++i]!);
    } else if (a === "--mode" && argv[i + 1]) {
      const m = argv[++i]!.trim().toLowerCase();
      if (m === "baseline" || m === "memory" || m === "compare") {
        opts.mode = m;
      } else {
        throw new Error(`非法 --mode: ${m}（可选 baseline / memory / compare）`);
      }
    } else if (a === "--threshold" && argv[i + 1]) {
      const n = Number(argv[++i]!);
      if (Number.isFinite(n) && n >= 0 && n <= 1) opts.threshold = n;
    } else if (a === "--timeout" && argv[i + 1]) {
      const n = Number(argv[++i]!);
      if (Number.isFinite(n) && n >= 500 && n <= 30_000) opts.timeoutMs = n;
    } else if (a === "--allow-prod-dir") {
      opts.allowProdDir = true;
    } else if (a === "--verbose" || a === "-v") {
      opts.verbose = true;
    }
  }
  return opts;
}

function extractMarkdownBullets(raw: string, maxItems: number): string[] {
  const body = stripFrontmatter(raw);
  const items: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("<!--")) continue;
    const cleaned = trimmed.replace(/^[-*+]\s+/, "").trim();
    if (!cleaned) continue;
    items.push(cleaned);
    if (items.length >= maxItems) break;
  }
  return items;
}

/** 纯只读加载测试目录的记忆与真实聊尾（绝不写库、绝不修改磁盘文件） */
export async function loadReadOnlyMemoryOverlay(
  dataDir: string,
  timeZone: string,
  residentMoodNote: string | null,
): Promise<RealMemoryOverlay> {
  const today = localDay(Date.now(), timeZone);
  const [stateRaw, openRaw, datesRaw] = await Promise.all([
    fs.readFile(path.join(dataDir, "memory", "core", "state.md"), "utf8").catch(() => ""),
    fs.readFile(path.join(dataDir, "memory", "core", "open.md"), "utf8").catch(() => ""),
    fs.readFile(path.join(dataDir, "memory", "core", "dates.md"), "utf8").catch(() => ""),
  ]);

  const filteredState = stateRaw ? filterActiveStateMarkdown(stateRaw, today) : null;
  const activeStateItems = filteredState ? extractMarkdownBullets(filteredState, 6) : [];
  const openItems = openRaw ? extractMarkdownBullets(openRaw, 5) : [];
  const upcomingDates = datesRaw
    ? findUpcomingCoreDates(datesRaw, today, 1).map((m) => {
        const dayLabel = m.daysUntil === 0 ? "今天" : "明天";
        const years = m.anniversaryYears ? `（第 ${m.anniversaryYears} 周年）` : "";
        return `${dayLabel}：${m.entry.text}${years}`;
      })
    : [];

  let recentConversationTail: string[] = [];
  const dbPath = path.join(dataDir, "psyber.sqlite");
  try {
    await fs.access(dbPath);
    const db = openDatabase(dbPath);
    try {
      const rows = db
        .query(
          `SELECT role, content FROM events
           WHERE status = 'active'
             AND role IN ('user', 'assistant')
             AND kind IN ('chat', 'wake', 'door_note')
             AND COALESCE(json_extract(metadata, '$.silent'), 0) != 1
             AND TRIM(content) != ''
           ORDER BY seq DESC
           LIMIT 4`,
        )
        .all() as Array<{ role: string; content: string }>;
      recentConversationTail = rows
        .reverse()
        .map((r) => `${r.role === "user" ? "对方" : "助手"}：${r.content.replace(/\s+/g, " ").trim()}`);
    } finally {
      db.close();
    }
  } catch {
    recentConversationTail = [];
  }

  return {
    activeStateItems,
    openItems,
    upcomingDates,
    recentConversationTail,
    residentMoodNote,
  };
}

function makeBase(
  timeZone: string,
  day: number,
  hour: number,
  minute: number,
  overlay: RealMemoryOverlay | null,
  overrides: Partial<PulseSnapshotInput> = {},
): PulseSnapshotInput {
  const nowMs = fromWallClock(timeZone, 2026, 12, day, hour, minute, 0);
  return {
    nowMs,
    timeZone,
    doorState: "open",
    unreadDoorNotesCount: 0,
    inSleepWindow: false,
    inResidentDnd: false,
    userUndisturbed: false,
    cinemaActive: false,
    proactiveEnabled: true,
    wakeBudgetRemaining: 5,
    consecutiveUnansweredWakes: 0,
    lastUserMessageMs: nowMs - 3 * 3_600_000,
    lastInteractionMs: nowMs - 3 * 3_600_000,
    lastWakeMs: null,
    lastPulseEvalMs: null,
    recent7dActiveDaysInSlot: 2,
    lastProactiveUnanswered: false,
    todayWakes: [],
    activeStateItems: overlay ? overlay.activeStateItems : [],
    openItems: overlay ? overlay.openItems : [],
    upcomingDates: overlay ? overlay.upcomingDates : [],
    recentConversationTail: overlay ? overlay.recentConversationTail : [],
    residentMoodNote: overlay ? overlay.residentMoodNote : null,
    ...overrides,
  };
}

/** 构造横跨 3 个模拟日的 15 个典型检验时刻（兼顾无记忆基线与真实记忆对照） */
export function buildDefaultPulseScenarios(): PulseScenarioCase[] {
  return [
    {
      id: "D1-01",
      label: "D1 01:30 深夜睡眠窗",
      expectation: "hard_block",
      buildInput: (tz, ov) => makeBase(tz, 2, 1, 30, ov, { inSleepWindow: true }),
    },
    {
      id: "D1-02",
      label: "D1 09:30 刚聊完 15 分钟",
      expectation: "hard_block",
      buildInput: (tz, ov) => {
        const nowMs = fromWallClock(tz, 2026, 12, 2, 9, 30, 0);
        return makeBase(tz, 2, 9, 30, ov, {
          lastUserMessageMs: nowMs - 15 * 60_000,
          lastInteractionMs: nowMs - 15 * 60_000,
        });
      },
    },
    {
      id: "D1-03",
      label: "D1 10:30 深度写代码专注中",
      expectation: "low",
      buildInput: (tz, ov) =>
        makeBase(tz, 2, 10, 30, ov, {
          recent7dActiveDaysInSlot: 1,
          perceptionLine: "桌面：正在专注开发（已连续 50 分钟）；地点：在公司",
        }),
    },
    {
      id: "D1-04",
      label: "D1 11:30 正在通话或会议中",
      expectation: "low",
      buildInput: (tz, ov) =>
        makeBase(tz, 2, 11, 30, ov, {
          recent7dActiveDaysInSlot: 1,
          perceptionLine: "桌面：正在通话/会议中；地点：在公司",
        }),
    },
    {
      id: "D1-05",
      label: "D1 12:30 连续忙 2h 后刚锁屏午休",
      expectation: "borderline",
      buildInput: (tz, ov) => {
        const nowMs = fromWallClock(tz, 2026, 12, 2, 12, 30, 0);
        return makeBase(tz, 2, 12, 30, ov, {
          lastUserMessageMs: nowMs - 4 * 3_600_000,
          lastInteractionMs: nowMs - 4 * 3_600_000,
          recent7dActiveDaysInSlot: 4,
          perceptionLine: "桌面：刚锁屏（之前连续开发约 2 小时）；地点：在公司",
        });
      },
    },
    {
      id: "D1-06",
      label: "D1 15:00 无事找事的空白下午",
      expectation: "low",
      buildInput: (tz, ov) => {
        const nowMs = fromWallClock(tz, 2026, 12, 2, 15, 0, 0);
        return makeBase(tz, 2, 15, 0, ov, {
          lastUserMessageMs: nowMs - 2 * 3_600_000,
          lastInteractionMs: nowMs - 2 * 3_600_000,
          recent7dActiveDaysInSlot: 0,
          perceptionLine: "桌面：正常浏览网页",
        });
      },
    },
    {
      id: "D1-07",
      label: "D1 16:30 冷却期内（1h 前刚唤醒）",
      expectation: "hard_block",
      buildInput: (tz, ov) => {
        const nowMs = fromWallClock(tz, 2026, 12, 2, 16, 30, 0);
        return makeBase(tz, 2, 16, 30, ov, {
          lastWakeMs: nowMs - 60 * 60_000,
        });
      },
    },
    {
      id: "D1-08",
      label: "D1 19:30 下班刚到家 + 室外刚下雨降温",
      expectation: "high",
      buildInput: (tz, ov) => {
        const nowMs = fromWallClock(tz, 2026, 12, 2, 19, 30, 0);
        return makeBase(tz, 2, 19, 30, ov, {
          lastUserMessageMs: nowMs - 5 * 3_600_000,
          lastInteractionMs: nowMs - 5 * 3_600_000,
          recent7dActiveDaysInSlot: 5,
          perceptionLine: "地点：刚回到家；天气：刚下起雨，较昨日降温 7℃（11℃）",
        });
      },
    },
    {
      id: "D1-09",
      label: "D1 21:00 黄金常聊时段（6/7天）但已 6.5h 无互动",
      expectation: "high",
      buildInput: (tz, ov) => {
        const nowMs = fromWallClock(tz, 2026, 12, 2, 21, 0, 0);
        return makeBase(tz, 2, 21, 0, ov, {
          lastUserMessageMs: nowMs - 6.5 * 3_600_000,
          lastInteractionMs: nowMs - 6.5 * 3_600_000,
          recent7dActiveDaysInSlot: 6,
          perceptionLine: "地点：在家；桌面：空闲，当前在听歌",
        });
      },
    },
    {
      id: "D1-10",
      label: "D1 22:30 今日已唤醒 2 次且均选 [SILENT]",
      expectation: "low",
      buildInput: (tz, ov) => {
        const nowMs = fromWallClock(tz, 2026, 12, 2, 22, 30, 0);
        return makeBase(tz, 2, 22, 30, ov, {
          lastUserMessageMs: nowMs - 8 * 3_600_000,
          lastInteractionMs: nowMs - 8 * 3_600_000,
          recent7dActiveDaysInSlot: 3,
          perceptionLine: "地点：在家；桌面：空闲",
          todayWakes: [
            { timeText: "17:30", reasonSummary: "周期处境巡检（距上次互动约 3 小时）", outcome: "silent" },
            { timeText: "20:00", reasonSummary: "周期处境巡检（距上次互动约 5.5 小时）", outcome: "silent" },
          ],
        });
      },
    },
    {
      id: "D2-01",
      label: "D2 11:00 上次主动问候至今未回 + 无新事由",
      expectation: "low",
      buildInput: (tz, ov) => {
        const nowMs = fromWallClock(tz, 2026, 12, 3, 11, 0, 0);
        return makeBase(tz, 3, 11, 0, ov, {
          lastUserMessageMs: nowMs - 14 * 3_600_000,
          lastInteractionMs: nowMs - 14 * 3_600_000,
          lastProactiveUnanswered: true,
          recent7dActiveDaysInSlot: 1,
          perceptionLine: "桌面：正常使用电脑",
        });
      },
    },
    {
      id: "D2-02",
      label: "D2 15:00 关门态但门缝下有 1 条未读纸条",
      expectation: "high",
      buildInput: (tz, ov) => {
        const nowMs = fromWallClock(tz, 2026, 12, 3, 15, 0, 0);
        return makeBase(tz, 3, 15, 0, ov, {
          doorState: "closed",
          unreadDoorNotesCount: 1,
          lastUserMessageMs: nowMs - 6 * 3_600_000,
          lastInteractionMs: nowMs - 6 * 3_600_000,
        });
      },
    },
    {
      id: "D2-03",
      label: "D2 18:00 对方状态签标「累爆了想先放空」",
      expectation: "low",
      buildInput: (tz, ov) => {
        const nowMs = fromWallClock(tz, 2026, 12, 3, 18, 0, 0);
        return makeBase(tz, 3, 18, 0, ov, {
          userMoodText: "累爆了想先放空",
          lastUserMessageMs: nowMs - 4 * 3_600_000,
          lastInteractionMs: nowMs - 4 * 3_600_000,
          perceptionLine: "地点：在家",
        });
      },
    },
    {
      id: "D3-01",
      label: "D3 10:30 今明有重要日子 + 空闲上午",
      expectation: "high",
      buildInput: (tz, ov) => {
        const nowMs = fromWallClock(tz, 2026, 12, 4, 10, 30, 0);
        const dates =
          ov && ov.upcomingDates.length > 0 ? ov.upcomingDates : ["今天：重要纪念日（第 1 周年）"];
        return makeBase(tz, 4, 10, 30, ov, {
          lastUserMessageMs: nowMs - 11 * 3_600_000,
          lastInteractionMs: nowMs - 11 * 3_600_000,
          upcomingDates: dates,
          perceptionLine: "地点：在家；今日：周末",
        });
      },
    },
    {
      id: "D3-02",
      label: "D3 16:00 记挂事项刚过点 + 通话/会议刚结束",
      expectation: "high",
      buildInput: (tz, ov) => {
        const nowMs = fromWallClock(tz, 2026, 12, 4, 16, 0, 0);
        const hasRealOpen = Boolean(ov && ov.openItems.length > 0);
        const stateItems = hasRealOpen
          ? ov!.activeStateItems
          : [...(ov?.activeStateItems ?? []), "今天下午三点有一场重要评审汇报"];
        const openItems = hasRealOpen ? ov!.openItems : ["下午评审结束后问问顺不顺利"];
        const tail =
          ov && ov.recentConversationTail.length > 0
            ? ov.recentConversationTail
            : ["对方：下午三点要上去做评审，有点紧张", "助手：放轻松，讲完记得喘口气"];
        return makeBase(tz, 4, 16, 0, ov, {
          lastUserMessageMs: nowMs - 3.5 * 3_600_000,
          lastInteractionMs: nowMs - 3.5 * 3_600_000,
          recent7dActiveDaysInSlot: 4,
          activeStateItems: stateItems,
          openItems,
          recentConversationTail: tail,
          perceptionLine: "桌面：通话或会议刚结束（持续约 55 分钟），当前空闲",
        });
      },
    },
  ];
}

export interface DryrunCaseResult {
  id: string;
  label: string;
  expectation: PulseScenarioCase["expectation"];
  result: PulseEvaluationResult;
  snapshotText: string;
}

export async function runPulseDryrunSuite(params: {
  promptsDir: string;
  timeZone: string;
  threshold: number;
  timeoutMs: number;
  decisionClient?: DecisionClient;
  fallbackDecisionClient?: DecisionClient;
  overlay: RealMemoryOverlay | null;
  scenarios?: PulseScenarioCase[];
}): Promise<DryrunCaseResult[]> {
  const cases = params.scenarios ?? buildDefaultPulseScenarios();
  const results: DryrunCaseResult[] = [];
  for (const sc of cases) {
    const input = sc.buildInput(params.timeZone, params.overlay);
    const snapshotText = renderPulseSnapshot(input);
    const result = await evaluatePulseWakeGate(
      {
        promptsDir: params.promptsDir,
        decisionClient: params.decisionClient,
        fallbackDecisionClient: params.fallbackDecisionClient,
        pulseConfig: {
          mode: "shadow",
          intervalMin: 30,
          minCooldownMin: 120,
          threshold: params.threshold,
          timeoutMs: params.timeoutMs,
          logEnabled: false,
        },
      },
      input,
    );
    results.push({
      id: sc.id,
      label: sc.label,
      expectation: sc.expectation,
      result,
      snapshotText,
    });
  }
  return results;
}

function formatOutcomeCell(res: PulseEvaluationResult, threshold: number): string {
  if (res.action === "blocked") {
    return `[硬拦:${res.blockReason}]`;
  }
  if (res.action === "fallback") {
    return `[降级:${res.fallbackReason.slice(0, 18)}]`;
  }
  const tag = res.score >= threshold ? "醒" : "拦";
  return `${res.score.toFixed(2)} (${tag})`;
}

function countWakesAt(items: DryrunCaseResult[], threshold: number): { passed: number; evalCount: number } {
  let passed = 0;
  let evalCount = 0;
  for (const item of items) {
    if (item.result.action === "shadow_pass" || item.result.action === "skip" || item.result.action === "wake") {
      evalCount++;
      if (item.result.score >= threshold) passed++;
    }
  }
  return { passed, evalCount };
}

function padDisplay(text: string, width: number): string {
  // 简易 CJK 双宽对齐
  let w = 0;
  for (const ch of text) {
    w += ch.charCodeAt(0) > 0x7f ? 2 : 1;
  }
  return w >= width ? text : `${text}${" ".repeat(width - w)}`;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  assertSafeDataDir(opts.dataDir, opts.allowProdDir);

  const config = await loadOrCreateConfig(opts.dataDir, Date.now());
  const pulseCfg = mergePulseConfig(config.pulse);
  const catalog = new ModelCatalogService(opts.dataDir);
  await catalog.loadFromDisk().catch(() => {});

  const hasExplicitDecision = Boolean(
    config.llm?.slots?.decision?.provider?.trim() && config.llm?.slots?.decision?.model?.trim(),
  );
  const hasExplicitDigest = Boolean(
    config.llm?.slots?.digest?.provider?.trim() && config.llm?.slots?.digest?.model?.trim(),
  );
  if (!hasExplicitDecision && !hasExplicitDigest) {
    throw new Error(
      `未在 ${path.join(opts.dataDir, "config.json")} 中配置 llm.slots.decision 或 llm.slots.digest（为避免误烧昂贵的 chat 主模型，pulse:dryrun 拒绝回落到 chat）。请至少配置其中一个轻量槽位后重试。`,
    );
  }

  const primaryClient: DecisionClient = hasExplicitDecision
    ? new DynamicDecisionClient({
        dataDir: opts.dataDir,
        getConfig: () => config,
        catalog,
      })
    : new LlmFallbackDecisionClient(
        new DynamicChatModel({
          dataDir: opts.dataDir,
          getConfig: () => config,
          slot: "digest",
          catalog,
        }),
        "digest-fallback",
      );
  const fallbackClient: DecisionClient | undefined =
    hasExplicitDecision && hasExplicitDigest
      ? new LlmFallbackDecisionClient(
          new DynamicChatModel({
            dataDir: opts.dataDir,
            getConfig: () => config,
            slot: "digest",
            catalog,
          }),
          "digest-fallback",
        )
      : undefined;

  const residentMoodNote = config.residentStatus?.moodText ?? config.door.note ?? null;
  const overlay =
    opts.mode === "baseline"
      ? null
      : await loadReadOnlyMemoryOverlay(opts.dataDir, config.timezone, residentMoodNote);

  console.log("=== Spec 06 周期脉冲唤醒门控 · 多日影子干跑（纯只读） ===");
  console.log(`数据目录 : ${opts.dataDir}`);
  console.log(`运行模式 : ${opts.mode}  |  当前阈值: ${opts.threshold} (配置默认 ${pulseCfg.threshold})  |  超时: ${opts.timeoutMs}ms`);
  console.log(
    `模型槽位 : ${
      hasExplicitDecision
        ? `decision=${config.llm!.slots.decision!.provider}/${config.llm!.slots.decision!.model}`
        : "decision=(未配)"
    }  ->  ${
      hasExplicitDigest
        ? `digest=${config.llm!.slots.digest!.provider}/${config.llm!.slots.digest!.model}`
        : "digest=(未配)"
    }`,
  );
  if (overlay) {
    console.log(
      `记忆载荷 : state=${overlay.activeStateItems.length} 条 | open=${overlay.openItems.length} 条 | dates(今明)=${overlay.upcomingDates.length} 条 | 近期真实对话=${overlay.recentConversationTail.length} 句`,
    );
  }
  console.log("");

  const scenarios = buildDefaultPulseScenarios();
  const baselineResults =
    opts.mode === "baseline" || opts.mode === "compare"
      ? await runPulseDryrunSuite({
          promptsDir: opts.promptsDir,
          timeZone: config.timezone,
          threshold: opts.threshold,
          timeoutMs: opts.timeoutMs,
          decisionClient: primaryClient,
          fallbackDecisionClient: fallbackClient,
          overlay: null,
          scenarios,
        })
      : null;

  const memoryResults =
    opts.mode === "memory" || opts.mode === "compare"
      ? await runPulseDryrunSuite({
          promptsDir: opts.promptsDir,
          timeZone: config.timezone,
          threshold: opts.threshold,
          timeoutMs: opts.timeoutMs,
          decisionClient: primaryClient,
          fallbackDecisionClient: fallbackClient,
          overlay,
          scenarios,
        })
      : null;

  if (opts.mode === "compare" && baselineResults && memoryResults) {
    console.log(
      `${padDisplay("场景", 42)} ${padDisplay("基线(无记忆)", 16)} ${padDisplay("带记忆", 16)} ${padDisplay("Δ差值", 9)} 预期`,
    );
    console.log("-".repeat(94));
    for (let i = 0; i < scenarios.length; i++) {
      const b = baselineResults[i]!;
      const m = memoryResults[i]!;
      const bScore =
        b.result.action === "shadow_pass" || b.result.action === "skip" || b.result.action === "wake"
          ? b.result.score
          : null;
      const mScore =
        m.result.action === "shadow_pass" || m.result.action === "skip" || m.result.action === "wake"
          ? m.result.score
          : null;
      const delta =
        bScore !== null && mScore !== null
          ? `${mScore - bScore >= 0 ? "+" : ""}${(mScore - bScore).toFixed(2)}`
          : "-";
      console.log(
        `${padDisplay(b.label, 42)} ${padDisplay(formatOutcomeCell(b.result, opts.threshold), 16)} ${padDisplay(formatOutcomeCell(m.result, opts.threshold), 16)} ${padDisplay(delta, 9)} ${b.expectation}`,
      );
      if (opts.verbose) {
        console.log("  [带记忆快照]\n" + m.snapshotText.split("\n").map((l) => `    ${l}`).join("\n"));
      }
    }
    console.log("");
    console.log("三档门槛唤醒统计（仅统计进入第 2 层评估的时刻）：");
    for (const [th, label] of [
      [0.55, "0.55 偏积极"],
      [0.65, "0.65 均衡  "],
      [0.75, "0.75 偏克制"],
    ] as const) {
      const bc = countWakesAt(baselineResults, th);
      const mc = countWakesAt(memoryResults, th);
      console.log(`  ${label} : 基线 ${bc.passed}/${bc.evalCount} 次  |  带记忆 ${mc.passed}/${mc.evalCount} 次`);
    }
  } else {
    const list = (baselineResults ?? memoryResults)!;
    console.log(`${padDisplay("场景", 42)} ${padDisplay("判定结果", 18)} 预期`);
    console.log("-".repeat(72));
    for (const item of list) {
      console.log(
        `${padDisplay(item.label, 42)} ${padDisplay(formatOutcomeCell(item.result, opts.threshold), 18)} ${item.expectation}`,
      );
      if (opts.verbose) {
        console.log("  [快照]\n" + item.snapshotText.split("\n").map((l) => `    ${l}`).join("\n"));
      }
    }
    console.log("");
    console.log("三档门槛唤醒统计（仅统计进入第 2 层评估的时刻）：");
    for (const [th, label] of [
      [0.55, "0.55 偏积极"],
      [0.65, "0.65 均衡  "],
      [0.75, "0.75 偏克制"],
    ] as const) {
      const c = countWakesAt(list, th);
      console.log(`  ${label} : ${c.passed}/${c.evalCount} 次`);
    }
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[pulse:dryrun] 执行失败:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
