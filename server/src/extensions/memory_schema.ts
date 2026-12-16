import { readPrompt } from "../core/prompts.ts";
import type { ToolRegistry } from "../tools/registry.ts";

export interface RegisterMemorySchemaToolDeps {
  promptsDir: string;
  /** 可选注入：由装配层（index.ts）提供 memory/ 自定义子目录速览，避免 extensions/ 反向依赖 memory/ */
  getMemorySubdirsSummary?: () => Promise<string | null>;
}

/**
 * 注册 Tier 3 只读记忆规范查阅工具 `memory_schema`：
 * - 单一真相源：直接读取 prompts/_memory-schema.md，避免在主对话 Static Prefix 中冗余复制或漂移；
 * - 附带当前 memory/ 已有自定义子目录速览，便于日常或独处唤醒整理记忆时按需查阅后再写卡/归档。
 */
export function registerMemorySchemaTool(
  registry: ToolRegistry,
  deps: RegisterMemorySchemaToolDeps,
): void {
  const { promptsDir, getMemorySubdirsSummary } = deps;

  registry.register({
    name: "memory_schema",
    tier: 3,
    security: "auto",
    description:
      "查阅完整的记忆整理与写卡规范（[[短标题]]、标题唯一性、Frontmatter 最小字段、warmth 冷热与 status 废止规则、长卡分块检索机制、注册表 Schema 与红线）以及当前已有的子目录结构。新建记忆卡片、建子目录、降温/废止旧卡或维护 REGISTRY.yaml 前调用。",
    tags: ["memory", "schema", "rules", "tidy", "write", "archive", "记忆", "规范", "整理", "写卡", "归档"],
    parameters: {
      type: "object",
      properties: {},
    },
    execute: async () => {
      const schemaPrompt = await readPrompt(promptsDir, "_memory-schema.md");
      const sections: string[] = [schemaPrompt.body.trim()];
      if (getMemorySubdirsSummary) {
        const subdirs = await getMemorySubdirsSummary().catch(() => null);
        if (subdirs && subdirs.trim()) {
          sections.push(`# 当前已有自定义子目录\n\n${subdirs.trim()}`);
        }
      }
      return {
        ok: true,
        output: sections.join("\n\n"),
      };
    },
  });
}
