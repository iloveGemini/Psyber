#!/usr/bin/env bun
/**
 * Spec 14 §3.3 门控枚举准确率手动验收脚本（消耗真实 Decision 额度，不进自动化 CI）：
 *   bun run eval:lesson-slots --data-dir ~/.psyber/test [--threshold 0.7] [--concurrency 6] [--timeout-ms 30000] [--retries 2] [--delay-ms 0]
 *
 * 使用 100% 纯合成中文对话夹具（每个枚举值 >= 10 正例 + 4 组易混负例边界），
 * 输出单值精确率/召回率/F1 与达标清单（单值精确率 >= 0.9 才启用该值精确匹配）。
 * 禁用运行时向 digest 槽位的静默降级，确保报告只反映真实 decision 模型。
 */
import os from "node:os";
import path from "node:path";
import { loadOrCreateConfig } from "../src/core/config.ts";
import { DynamicDecisionClient } from "../src/llm/decision.ts";
import {
  evaluateLessonSlotGate,
  formatLessonSlotEvalReport,
} from "../src/memory/lesson_slots_eval.ts";
import { LESSON_SLOT_CONFIDENCE_THRESHOLD } from "../src/memory/recall.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

function expandHome(p: string): string {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

function parseArgs(argv: string[]) {
  let dataDir = "";
  let threshold = LESSON_SLOT_CONFIDENCE_THRESHOLD;
  let precisionTarget = 0.9;
  let concurrency = 6;
  let timeoutMs = 30_000;
  let maxRetries = 2;
  let delayMs = 0;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data-dir") dataDir = expandHome(argv[++i] ?? "");
    else if (a === "--threshold") threshold = Number(argv[++i] ?? threshold);
    else if (a === "--precision-target") precisionTarget = Number(argv[++i] ?? precisionTarget);
    else if (a === "--concurrency") concurrency = Number(argv[++i] ?? concurrency);
    else if (a === "--timeout-ms") timeoutMs = Number(argv[++i] ?? timeoutMs);
    else if (a === "--retries") maxRetries = Number(argv[++i] ?? maxRetries);
    else if (a === "--delay-ms") delayMs = Number(argv[++i] ?? delayMs);
  }
  if (!dataDir) {
    console.error(
      "Usage: bun run eval:lesson-slots --data-dir <dir> [--threshold 0.7] [--precision-target 0.9] [--concurrency 6] [--timeout-ms 30000] [--retries 2] [--delay-ms 0]",
    );
    process.exit(1);
  }
  return { dataDir, threshold, precisionTarget, concurrency, timeoutMs, maxRetries, delayMs };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = await loadOrCreateConfig(args.dataDir, Date.now());
  const decisionClient = new DynamicDecisionClient({
    dataDir: args.dataDir,
    getConfig: () => cfg,
    timeoutMs: args.timeoutMs,
    disableDigestFallback: true,
  });

  console.log(
    `[eval:lesson-slots] 使用配置 ${args.dataDir} 跑 Spec 14 §3.3 门控枚举准确率验收 (threshold=${args.threshold}, concurrency=${args.concurrency}, timeoutMs=${args.timeoutMs}, retries=${args.maxRetries}, delayMs=${args.delayMs}, no-fallback)...`,
  );
  const report = await evaluateLessonSlotGate({
    decisionClient,
    promptsDir: PROMPTS_DIR,
    threshold: args.threshold,
    precisionTarget: args.precisionTarget,
    concurrency: args.concurrency,
    timeoutMs: args.timeoutMs,
    maxRetries: args.maxRetries,
    delayMs: args.delayMs,
    onProgress: (done, total) => {
      if (done % 20 === 0 || done === total) {
        console.log(`  evaluated ${done}/${total}`);
      }
    },
  });
  console.log("\n" + formatLessonSlotEvalReport(report));
}

main().catch((err) => {
  console.error("[eval:lesson-slots] failed:", err);
  process.exit(1);
});
