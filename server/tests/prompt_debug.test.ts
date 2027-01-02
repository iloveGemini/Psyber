import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  debugLogChatPrompt,
  debugLogDecisionPrompt,
  formatChatPromptMarkdown,
  resolvePromptDebugConfig,
  sanitizeWirePayload,
} from "../src/llm/prompt_debug.ts";

describe("LLM Prompt Debug 日志工具（prompt_debug.ts）", () => {
  test("resolvePromptDebugConfig 正确解析模式、自定义目录与工具开关", () => {
    expect(resolvePromptDebugConfig({}).mode).toBe("off");
    expect(resolvePromptDebugConfig({ PSYBER_DEBUG_PROMPT: "1" }).mode).toBe("file");
    expect(resolvePromptDebugConfig({ PSYBER_DEBUG_PROMPT: "wire" }).mode).toBe("wire");
    expect(resolvePromptDebugConfig({ PSYBER_DEBUG_PROMPT: "console" }).mode).toBe("console");

    const custom = resolvePromptDebugConfig({
      PSYBER_DEBUG_PROMPT: "file",
      PSYBER_DEBUG_PROMPT_DIR: "~/custom-prompts",
      PSYBER_DEBUG_PROMPT_TOOLS: "true",
    });
    expect(custom.dir).toBe(path.join(os.homedir(), "custom-prompts"));
    expect(custom.includeFullTools).toBe(true);
  });

  test("sanitizeWirePayload 递归脱敏 data URI 与长 base64 图片字段", () => {
    const longB64 = "A".repeat(600);
    const dataUri = `data:image/png;base64,${longB64}`;
    const sanitized = sanitizeWirePayload({
      nested: {
        image_url: { url: dataUri },
        inlineData: { mimeType: "image/jpeg", data: longB64 },
        normalText: "hello",
      },
    }) as Record<string, Record<string, unknown>>;

    expect((sanitized.nested!.image_url as { url: string }).url).toContain("chars omitted");
    expect((sanitized.nested!.inlineData as { data: string }).data).toContain("chars omitted");
    expect(sanitized.nested!.normalText).toBe("hello");
  });

  test("debugLogChatPrompt 与 debugLogDecisionPrompt 按 0600 落盘并清洗敏感 URL 参数", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "psyber-prompt-debug-"));
    const logs: string[] = [];
    try {
      const chatRes = debugLogChatPrompt(
        { provider: "openai", modelId: "gpt-5", api: "openai-responses" },
        {
          purpose: "chat",
          systemPrompt: "sys prompt",
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "看看这张图" },
                { type: "image", mimeType: "image/png", data: "AAAA" },
              ],
              timestamp: Date.parse("2026-12-03T02:00:00Z"),
            },
          ],
          tools: [{ name: "read", description: "read card", parameters: {} }],
        },
        {
          env: {
            PSYBER_DEBUG_PROMPT: "wire",
            PSYBER_DEBUG_PROMPT_DIR: tmpDir,
          },
          now: new Date("2026-12-03T02:00:00Z"),
          log: (line) => logs.push(line),
        },
      );

      expect(chatRes.filePath).toBeDefined();
      expect(typeof chatRes.wireHook).toBe("function");
      const md = await fs.readFile(chatRes.filePath!, "utf8");
      expect(md).toContain("sys prompt");
      expect(md).toContain("[image: image/png, 4 chars base64]");
      expect(md).toContain("- `read`");
      expect(md).toMatch(/- \*\*Time\*\*: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}/);
      expect(md).toMatch(/### \[1\] user \(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}\)/);

      if (process.platform !== "win32") {
        const st = await fs.stat(chatRes.filePath!);
        expect(st.mode & 0o777).toBe(0o600);
      }

      chatRes.wireHook!({ data: "B".repeat(600), text: "ok" });
      const wirePath = chatRes.filePath!.replace(/\.md$/, ".wire.json");
      const wireRaw = await fs.readFile(wirePath, "utf8");
      expect(wireRaw).toContain("chars omitted");
      expect(wireRaw).toContain('"text": "ok"');

      // Decision debug：URL query 中的 key 必须脱敏
      const decRes = debugLogDecisionPrompt(
        {
          modelId: "gemini-decision-1",
          url: "https://proxy.example.test/v1beta/decisions?key=SUPER_SECRET_KEY&foo=bar",
        },
        {
          model: "gemini-decision-1",
          input: "判断文本",
          questions: { q1: { type: "noul", instructions: "判断" } },
        },
        {
          env: {
            PSYBER_DEBUG_PROMPT: "wire",
            PSYBER_DEBUG_PROMPT_DIR: tmpDir,
          },
          now: new Date("2026-12-03T02:00:01Z"),
          log: (line) => logs.push(line),
        },
      );

      expect(decRes.filePath).toBeDefined();
      const decMd = await fs.readFile(decRes.filePath!, "utf8");
      expect(decMd).not.toContain("SUPER_SECRET_KEY");
      expect(decMd).toContain("REDACTED");
      expect(decMd).toContain("foo=bar");
      expect(logs.length).toBeGreaterThanOrEqual(3);

      // formatChatPromptMarkdown includeFullTools=true 输出完整 schema
      const fullMd = formatChatPromptMarkdown(
        { provider: "anthropic", modelId: "claude" },
        {
          purpose: "chat",
          systemPrompt: "sys",
          messages: [],
          tools: [{ name: "read", description: "read card", parameters: { type: "object" } }],
        },
        true,
        new Date("2026-12-03T02:00:02Z"),
        9,
      );
      expect(fullMd).toContain('"description": "read card"');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
