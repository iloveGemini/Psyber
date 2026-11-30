import { localDay, type Clock } from "../core/clock.ts";
import { redactSecrets } from "../core/redact.ts";
import { MAX_USER_PROMPT_HISTORY, type EventStore } from "../store/events.ts";
import type { ToolRegistry } from "../tools/registry.ts";

export interface RegisterUserPromptHistoryToolDeps {
  events: EventStore;
  clock: Clock;
}

/**
 * 注册 Tier 3 只读元工具 `user_prompt_history`：
 * - 查看对方自定义提示词最近真实发送过的历史版本（最多保留最近 5 版，含版本号、生效日期、使用轮次与正文）；
 * - 固定注册为 Tier 3（security: auto），不污染 Tier 1 Static Prefix Cache。
 */
export function registerUserPromptHistoryTool(
  registry: ToolRegistry,
  deps: RegisterUserPromptHistoryToolDeps,
): void {
  const { events, clock } = deps;

  registry.register({
    name: "user_prompt_history",
    tier: 3,
    security: "auto",
    description:
      "只读查看对方自定义提示词最近实际发送过的历史版本（最多保留最近 5 个版本，含版本号、生效日期与正文），方便对比前后的变化。",
    tags: ["prompt", "user_prompt", "history", "version", "自定义提示词", "版本", "历史", "对比"],
    parameters: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          description: `可选：返回最近多少个版本（1–${MAX_USER_PROMPT_HISTORY}，默认 ${MAX_USER_PROMPT_HISTORY}）`,
        },
      },
    },
    execute: async (args) => {
      const rawLimit = args.limit;
      const limit =
        typeof rawLimit === "number" && Number.isFinite(rawLimit)
          ? Math.max(1, Math.min(MAX_USER_PROMPT_HISTORY, Math.floor(rawLimit)))
          : MAX_USER_PROMPT_HISTORY;
      const items = events.listSentUserPromptHistory(limit);
      if (items.length === 0) {
        return {
          ok: true,
          output: "目前还没有记录到任何真实发送过的自定义提示词版本。",
        };
      }
      const tz = clock.timeZone;
      const lines = items.map((item) => {
        const firstDay = localDay(item.firstSentAt, tz);
        const lastDay = localDay(item.lastSentAt, tz);
        const dateSpan = firstDay === lastDay ? firstDay : `${firstDay} ~ ${lastDay}`;
        const body = item.content
          ? redactSecrets(item.content).text
          : "（已清空自定义提示词）";
        return `- v${item.version}（${dateSpan}，生效 ${item.sentTurns} 轮）：\n${body}`;
      });
      return {
        ok: true,
        output: `对方自定义提示词最近 ${items.length} 个真实发送过的版本（按时间倒序）：\n${lines.join("\n\n")}`,
      };
    },
  });
}
