#!/usr/bin/env bun
/**
 * Spec 14 §5.1 正文层按需单卡“带卡 vs 裸跑”极简离线对照脚本（手动执行，不进 CI）：
 *   bun run eval:lesson-ab --data-dir ~/.psyber/test --lesson lessons/cowatch-pacing.md --prompt "暂停一下，这个眼神绝了！"
 *
 * 用于快速执行「删除测试」：同一句输入在带 `<pinned_lesson>` 与裸跑两种条件下并排输出，
 * 肉眼扫一眼判断这张经验卡是否真的带来了有价值的动作差值。
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadOrCreateConfig } from "../src/core/config.ts";
import { loadCredentials } from "../src/core/credentials.ts";
import { readPrompt } from "../src/core/prompts.ts";
import { redactSecrets } from "../src/core/redact.ts";
import { renderPinnedLessonsBlock } from "../src/engine/direct.ts";
import { buildPiAiChatClient, resolveByokSlotChain } from "../src/llm/router.ts";
import { parseCardMarkdown } from "../src/memory/frontmatter.ts";
import { normalizeLessonPath } from "../src/memory/lesson_lifecycle.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

function expandHome(p: string): string {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

function parseArgs(argv: string[]) {
  let dataDir = "";
  let lessonPath = "";
  const prompts: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data-dir") dataDir = expandHome(argv[++i] ?? "");
    else if (a === "--lesson") lessonPath = argv[++i] ?? "";
    else if (a === "--prompt") prompts.push(argv[++i] ?? "");
  }

  if (!dataDir || !lessonPath || prompts.length === 0) {
    console.error(
      'Usage: bun run eval:lesson-ab --data-dir <dir> --lesson lessons/<name>.md --prompt "<用户输入>" [--prompt "..."]',
    );
    process.exit(1);
  }
  return { dataDir, lessonPath, prompts };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const normLesson = normalizeLessonPath(args.lessonPath, args.dataDir);
  if (!normLesson) {
    throw new Error(`非法经验卡路径：${args.lessonPath}（须位于 lessons/*.md）`);
  }
  const absLesson = path.join(args.dataDir, "memory", normLesson);
  const [rawLesson, stat] = await Promise.all([fs.readFile(absLesson, "utf8"), fs.stat(absLesson)]);
  const cfg = await loadOrCreateConfig(args.dataDir, Date.now());
  const parsed = parseCardMarkdown(normLesson, rawLesson, stat.mtimeMs, cfg.timezone, false);
  const lessonBody = redactSecrets(parsed.body.trim()).text;
  const lessonTitle = redactSecrets(parsed.title || normLesson).text;

  const creds = await loadCredentials(args.dataDir);
  const resolved = resolveByokSlotChain(cfg, creds, "chat");
  if (!resolved.ok) {
    throw new Error(`chat 模型槽位未就绪：${resolved.reason}（可通过设置或 OAuth/BYOK 配置 chat 槽位）`);
  }
  const chatClient = buildPiAiChatClient(resolved.chain[0]!);
  const basePrompt = await readPrompt(PROMPTS_DIR, "main.md", {
    self_profile: "<self>（离线对照测试）</self>",
    user_profile: "<user>（离线对照测试）</user>",
    user_name: "对方",
    user_pronoun: "TA",
    service_device: "local",
    user_prompt: "",
  });
  const pinnedBlock = renderPinnedLessonsBlock([
    { path: normLesson, title: lessonTitle, body: lessonBody },
  ]);

  const runOnce = async (userContent: string): Promise<string> => {
    let text = "";
    for await (const chunk of chatClient.stream({
      purpose: "chat",
      systemPrompt: basePrompt.body,
      messages: [{ role: "user", content: userContent, timestamp: Date.now() }],
      tools: [],
      thinkingLevel: "off",
      maxTokens: 600,
    })) {
      if (chunk.type === "error") throw new Error(chunk.message);
      if (chunk.type === "text_delta") text += chunk.delta;
    }
    return text.trim();
  };

  console.log(`=== 单卡删除测试对照：${normLesson} (${lessonTitle}) ===\n`);
  for (let i = 0; i < args.prompts.length; i++) {
    const p = args.prompts[i]!;
    console.log(`--- 样例 #${i + 1}: ${p} ---`);
    const [withCard, bare] = await Promise.all([
      runOnce(`${pinnedBlock}\n${p}`),
      runOnce(p),
    ]);
    console.log(`\n[带卡回复]\n${withCard}\n`);
    console.log(`[裸跑回复]\n${bare}\n`);
  }
}

main().catch((err) => {
  console.error("[eval:lesson-ab] failed:", err);
  process.exit(1);
});
