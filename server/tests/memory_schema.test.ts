import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { VirtualClock } from "../src/core/clock.ts";
import { initDataDir } from "../src/core/config.ts";
import { openDatabase, runMigrations } from "../src/core/db.ts";
import { registerMemorySchemaTool } from "../src/extensions/memory_schema.ts";
import { MemoryIndex } from "../src/memory/index.ts";
import { listMemorySubdirsSummary } from "../src/memory/radar.ts";
import { MemoryTools, sliceTextByLines } from "../src/memory/tools.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

const PROMPTS_DIR = path.resolve(import.meta.dir, "../../prompts");

async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "psyber-memory-schema-"));
}

describe("Tier 3 memory_schema 规范查阅工具与写卡轻提醒", () => {
  test("memory_schema 归属 Tier 3 记忆读写组，返回 _memory-schema.md 与已有自定义子目录", async () => {
    const dataDir = await makeTempDir();
    try {
      await initDataDir(dataDir);
      await fs.mkdir(path.join(dataDir, "memory", "favorite", "quotes"), { recursive: true });
      await fs.writeFile(
        path.join(dataDir, "memory", "favorite", "quotes", "2026-12-01-test.md"),
        "---\ntitle: 12-01 收藏·测试\nkind: note\nstatus: active\ncreated: 2026-12-01\nupdated: 2026-12-01\n---\n\n内容",
      );

      const registry = new ToolRegistry();
      registerMemorySchemaTool(registry, {
        promptsDir: PROMPTS_DIR,
        getMemorySubdirsSummary: () => listMemorySubdirsSummary(path.join(dataDir, "memory")),
      });

      // 不污染 Tier 1
      expect(registry.getTier1Definitions().some((t) => t.name === "memory_schema")).toBe(false);
      // 工具目录归入「记忆读写」
      const item = registry.listAllTools().find((t) => t.name === "memory_schema");
      expect(item?.tier).toBe(3);
      expect(item?.category).toBe("记忆读写");
      expect(item?.security).toBe("auto");

      // tool_search 可按中文意图命中
      const found = registry.searchExtendedTools("整理 写卡 规范");
      expect(found).toContain("memory_schema");

      // 调用返回完整 _memory-schema.md 与自定义子目录速览
      const res = await registry.invoke(
        "memory_schema",
        {},
        {
          turnId: "t1",
          sessionId: "s1",
          mode: "chat",
          touchedMemoryPaths: new Set(),
          expressionCount: 0,
          expressions: [],
        },
      );
      expect(res.ok).toBe(true);
      expect(res.output).toContain("[[短标题]]");
      expect(res.output).toContain("faded");
      expect(res.output).not.toContain("archived");
      expect(res.output).not.toContain("resolved");
      expect(res.output).toContain("REGISTRY.yaml");
      expect(res.output).toContain("favorite/[quotes]");
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("MemoryTools.write 缺少 Frontmatter 或 when_to_recall 时给出温和提醒，规范卡零多余提醒", async () => {
    const dataDir = await makeTempDir();
    const clock = new VirtualClock(Date.parse("2026-12-03T10:00:00+08:00"), "Asia/Shanghai");
    try {
      await initDataDir(dataDir);
      const db = openDatabase(path.join(dataDir, "psyber.sqlite"));
      runMigrations(db, clock.now());
      const index = new MemoryIndex(db, dataDir, clock);
      await index.reindexAll();
      const memoryTools = new MemoryTools(dataDir, index, clock);

      // 缺 Frontmatter 时仍允许落盘，但给出 memory_schema 提醒
      const rawWrite = await memoryTools.write(
        "favorite/2026-12-03-bare.md",
        "一段没有 frontmatter 的收藏",
      );
      expect(rawWrite.ok).toBe(true);
      expect(rawWrite.output).toContain("memory_schema");

      // lessons/ 缺少 when_to_recall 时给出提醒
      const lessonNoTrigger = await memoryTools.write(
        "lessons/sleep.md",
        "---\ntitle: 经验·晚睡\nkind: lesson\nstatus: active\ncreated: 2026-12-03\nupdated: 2026-12-03\n---\n\n晚上别喝咖啡。",
      );
      expect(lessonNoTrigger.ok).toBe(true);
      expect(lessonNoTrigger.output).toContain("when_to_recall");

      // 完整规范卡片无多余提醒
      const okCard = await memoryTools.write(
        "lessons/coffee.md",
        "---\ntitle: 经验·下午咖啡\nkind: lesson\nstatus: active\ncreated: 2026-12-03\nupdated: 2026-12-03\nwhen_to_recall: 下午讨论喝咖啡时\n---\n\n下午四点后不喝美式。",
      );
      expect(okCard.ok).toBe(true);
      expect(okCard.output).toBe("已写入 lessons/coffee.md");

      // MemoryTools.read 按 1-indexed 行号切片，不吞开头 ---，并支持翻页提示与 offset=0 宽容归一
      const page1 = await memoryTools.read("lessons/coffee.md", { offset: 1, limit: 3 });
      expect(page1.ok).toBe(true);
      expect(page1.output.startsWith("---\ntitle: 经验·下午咖啡\nkind: lesson\n")).toBe(true);
      expect(page1.output).toContain("offset=4");

      const page2 = await memoryTools.read("lessons/coffee.md", { offset: 4, limit: 20 });
      expect(page2.ok).toBe(true);
      expect(page2.output).toContain("下午四点后不喝美式。");
      expect(page2.output).not.toContain("offset=");

      const zeroOffset = await memoryTools.read("lessons/coffee.md", { offset: 0, limit: 1 });
      expect(zeroOffset.ok).toBe(true);
      expect(zeroOffset.output.startsWith("---\n")).toBe(true);

      // 单行超长截断且后续还有行时，既提示单行字符截断也提示翻页 offset
      const longFirstLine = sliceTextByLines(`${"a".repeat(50)}\nsecond line\n`, {
        offset: 1,
        limit: 10,
        defaultLimitLines: 200,
        maxLimitLines: 1000,
        maxChars: 20,
      });
      expect(longFirstLine.text).toContain("a".repeat(20));
      expect(longFirstLine.text).toContain("超出单次 20 字符上限已截断");
      expect(longFirstLine.text).toContain("offset=2");

      db.close();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("干净实例（无自定义子目录）调用 memory_schema 不抛空指针异常", async () => {
    const dataDir = await makeTempDir();
    try {
      await initDataDir(dataDir);
      const registry = new ToolRegistry();
      registerMemorySchemaTool(registry, {
        promptsDir: PROMPTS_DIR,
        getMemorySubdirsSummary: () => listMemorySubdirsSummary(path.join(dataDir, "memory")),
      });

      const res = await registry.invoke(
        "memory_schema",
        {},
        {
          turnId: "t-clean",
          sessionId: "s-clean",
          mode: "chat",
          touchedMemoryPaths: new Set(),
          expressionCount: 0,
          expressions: [],
        },
      );
      expect(res.ok).toBe(true);
      expect(res.output).toContain("[[短标题]]");
      expect(res.output).not.toContain("# 当前已有自定义子目录");
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
