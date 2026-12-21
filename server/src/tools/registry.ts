import type { DoorState } from "../core/config.ts";
import { redactSecrets } from "../core/redact.ts";
import type { ExpressionPayload } from "../expression/express.ts";
import type { ToolResult, ToolResultAudio, ToolResultImage, ToolResultVideo } from "../memory/tools.ts";
import type { EventKind, StoredEvent } from "../store/events.ts";

export type { ExpressionPayload, ToolResult, ToolResultAudio, ToolResultImage, ToolResultVideo };

export type ToolTier = 1 | 2 | 3;
export type ToolSecurityLevel = "auto" | "guarded" | "confirm";

export interface ToolApprovalRequest {
  turnId: string;
  toolName: string;
  summary: string;
  arguments: Record<string, unknown>;
}

export interface ToolApprovalResult {
  decision: "allow" | "deny";
  scope?: "once" | "session";
  reason?: string;
}

/** 通用工具定义（由 tools/ 导出供 llm/ 消费，保持单向依赖不反向导入 llm/） */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ShareCardRecord {
  id: string;
  title: string;
  content: string;
  images?: string[];
  createdAt: number;
  openedAt?: number;
  fromPrivatePath?: string;
  requestId?: string;
  oneTime?: boolean;
}

export interface DeskCardRecord {
  path: string;
  title: string;
  action: "created" | "updated" | "moved";
  excerpt?: string;
  kind?: "note" | "checklist";
  pinned?: boolean;
  isMarkdown: boolean;
  unlockAt?: string;
  capsuleState?: "none" | "sealed" | "ready" | "unsealed";
}

export interface PendingDoorUpdate {
  from: DoorState;
  to: DoorState;
  note: string | null;
  content: string;
}

export interface PendingSystemNotice {
  kind: EventKind;
  content: string;
  metadata?: Record<string, unknown>;
}

export interface ToolExecutionContext {
  turnId: string;
  sessionId: string;
  mode: "chat" | "wake";
  touchedMemoryPaths: Set<string>;
  expressionCount: number;
  expressions: ExpressionPayload[];
  shares?: ShareCardRecord[];
  deskCards?: DeskCardRecord[];
  pendingDoorUpdates?: PendingDoorUpdate[];
  pendingSystemNotices?: PendingSystemNotice[];
  signal?: AbortSignal;
  onExpression?: (payload: ExpressionPayload) => void;
  onDeskCard?: (card: DeskCardRecord) => void;
  onDeskUpdated?: (info: { action: string; path?: string }) => void;
  onDrawerUpdated?: (info: { scope: "mine" | "resident" | "collections"; id?: string }) => void;
  onDrawerRequestUpdated?: (request: Record<string, unknown>) => void;
  onDoorUpdated?: (state: DoorState, note: string | null) => void;
  onResidentStatusUpdated?: (status: { moodText: string | null; updatedAt: number }) => void;
  onAvatarsUpdated?: (avatars: { userUrl?: string; residentUrl?: string }) => void;
  onDoorNotePersisted?: (event: StoredEvent) => void;
  onMessageRetracted?: (event: StoredEvent) => void;
  requestApproval?: (req: ToolApprovalRequest) => Promise<ToolApprovalResult>;
}

export interface RegisteredTool {
  name: string;
  tier: ToolTier;
  security: ToolSecurityLevel;
  description: string;
  tags: string[];
  parameters: Record<string, unknown>;
  guard?: (
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  execute: (args: Record<string, unknown>, ctx: ToolExecutionContext) => Promise<ToolResult>;
}

export interface ToolCatalogItem {
  name: string;
  tier: ToolTier;
  category: string;
  security: ToolSecurityLevel;
  description: string;
  tags: string[];
  /** Tier 1 元工具锁定内置，界面展示但不可关闭 */
  locked: boolean;
  enabled: boolean;
}

function resolveToolCategory(tool: RegisteredTool): string {
  if (tool.name.startsWith("mcp.")) return "外部 MCP";
  if (tool.name === "look_at_screen") return "伴生感知";
  if (tool.name.startsWith("cinema.")) return "观影伴看";
  if (tool.name.startsWith("hub.")) return "架子";
  if (tool.name.startsWith("music_") || tool.tags.includes("music")) return "唱片与音乐";
  if (tool.name === "schedule" || tool.tags.includes("schedule")) return "作息与唤醒";
  if (tool.tags.includes("memory")) return "记忆读写";
  if (tool.name === "chat_history" || tool.name === "user_prompt_history" || tool.tags.includes("history")) {
    return "历史回查";
  }
  if (tool.name === "view_media" || tool.tags.includes("media")) return "媒体与识图";
  if (tool.tags.includes("extension")) return "扩展调度";
  if (tool.tags.includes("customize") || tool.tags.includes("avatar")) return "个性与形象";
  if (tool.tags.includes("expression") || tool.tags.includes("door") || tool.tags.includes("mood")) {
    return "表达与边界";
  }
  if (tool.name.startsWith("fs_") || tool.tags.includes("system") || tool.tags.includes("bash")) {
    return "本机与系统";
  }
  if (tool.tags.includes("drawer") || tool.tags.includes("share") || tool.tags.includes("retract")) {
    return "社交与私密";
  }
  if (tool.tags.includes("web") || tool.tags.includes("network")) return "联网与浏览";
  return "其他工具";
}

/** Tier 1 常驻工具的功能分组确定性顺序（记忆 5 工具 → 表达与分享 → 书桌/抽屉文件读写 → 内置联网搜索 → 扩展调度），保护 Prompt Cache 零失效且同组 Schema 紧邻 */
const TIER1_TOOL_ORDER: ReadonlyMap<string, number> = new Map(
  [
    "glob",
    "grep",
    "read",
    "write",
    "edit",
    "express",
    "share",
    "fs_read",
    "fs_write",
    "fs_edit",
    "web_search",
    "tool_search",
    "tool_call",
  ].map((name, idx) => [name, idx]),
);

/**
 * 三层工具注册中心：
 * - Tier 1 常驻工具按功能分组固定顺序冻结在 Static Prefix，保护 Prompt Cache 零失效；
 * - Tier 2/3 工具通过 tool_search + tool_call 按需检索与调用。
 */
export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly disabledTools = new Set<string>();

  register(tool: RegisteredTool): void {
    this.tools.set(tool.name, tool);
    if (tool.tier === 1) {
      this.disabledTools.delete(tool.name);
    }
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  unregisterByPrefix(prefix: string): number {
    let removed = 0;
    for (const key of Array.from(this.tools.keys())) {
      if (key.startsWith(prefix)) {
        this.tools.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  /** 更新非核心扩展工具的停用集合（Tier 1 元工具强制忽略停用） */
  setDisabledTools(names: Iterable<string>): void {
    this.disabledTools.clear();
    for (const raw of names) {
      const name = raw.trim();
      if (!name) continue;
      const tool = this.tools.get(name);
      if (tool && tool.tier === 1) continue;
      this.disabledTools.add(name);
    }
  }

  isToolEnabled(name: string): boolean {
    const tool = this.tools.get(name);
    if (!tool) return false;
    if (tool.tier === 1) return true;
    return !this.disabledTools.has(name);
  }

  /** 返回全量已注册工具清单（供设置页展示 Psyber 全部能力，Tier 1 元工具标为 locked 不可关闭） */
  listAllTools(): ToolCatalogItem[] {
    return Array.from(this.tools.values())
      .sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name))
      .map((t) => ({
        name: t.name,
        tier: t.tier,
        category: resolveToolCategory(t),
        security: t.security,
        description: t.description,
        tags: [...t.tags],
        locked: t.tier === 1,
        enabled: t.tier === 1 ? true : !this.disabledTools.has(t.name),
      }));
  }

  /** 返回按功能分组固定顺序冻结的 Tier 1 工具定义列表 */
  getTier1Definitions(): ToolDefinition[] {
    return Array.from(this.tools.values())
      .filter((t) => t.tier === 1)
      .sort(
        (a, b) =>
          (TIER1_TOOL_ORDER.get(a.name) ?? 999) - (TIER1_TOOL_ORDER.get(b.name) ?? 999) ||
          a.name.localeCompare(b.name),
      )
      .map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
  }

  /** 按意图关键词检索 Tier 2/3 工具并返回精简规范（≤ 1200 字符） */
  searchExtendedTools(query: string, limit = 5): string {
    const q = query.trim().toLowerCase();
    const candidates = Array.from(this.tools.values()).filter(
      (t) => t.tier !== 1 && !this.disabledTools.has(t.name),
    );
    if (candidates.length === 0) {
      return "当前没有已注册的扩展工具。";
    }

    const scored = candidates
      .map((t) => {
        const hay = `${t.name} ${t.description} ${t.tags.join(" ")}`.toLowerCase();
        let score = 0;
        if (q && hay.includes(q)) score += 3;
        for (const token of q.split(/\s+/).filter(Boolean)) {
          if (hay.includes(token)) score += 1;
        }
        return { tool: t, score };
      })
      .filter((x) => !q || x.score > 0)
      .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
      .slice(0, Math.max(1, Math.min(10, limit)));

    if (scored.length === 0) {
      return `未找到匹配 "${query}" 的扩展工具。`;
    }

    const blocks = scored.map(
      ({ tool }) =>
        `- ${tool.name} (${tool.security}): ${tool.description}\n  parameters: ${JSON.stringify(tool.parameters)}`,
    );
    const joined = blocks.join("\n");
    return joined.length > 1200 ? joined.slice(0, 1190) + "\n…（已截断）" : joined;
  }

  async invoke(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { ok: false, output: `未知工具 "${name}"，可先用 tool_search 检索可用工具` };
    }
    if (tool.tier !== 1 && this.disabledTools.has(name)) {
      return { ok: false, output: `扩展工具 "${name}" 已在设置中停用` };
    }
    if (tool.guard) {
      const verdict = await tool.guard(args, ctx);
      if (!verdict.ok) {
        return { ok: false, output: verdict.reason };
      }
    }
    if (tool.security === "confirm") {
      if (!ctx.requestApproval) {
        return {
          ok: false,
          output: `工具 "${name}" 需要用户确认审批，当前非交互轮次已保守拦截`,
        };
      }
      const approval = await ctx.requestApproval({
        turnId: ctx.turnId,
        toolName: name,
        summary: `${tool.description || name}`,
        arguments: args,
      });
      if (approval.decision !== "allow") {
        return {
          ok: false,
          output: approval.reason || `用户拒绝了工具 "${name}" 的本次调用`,
        };
      }
    }
    const result = await tool.execute(args, ctx);
    // 源头防漏（Spec 01 §1.1）：除 Tier 1 原生记忆工具外，所有外部/本机/MCP/历史工具输出在返回模型前一律脱敏
    const skipOutputRedact =
      tool.tier === 1 &&
      (name === "read" || name === "grep" || name === "glob" || name === "write" || name === "edit");
    if (!skipOutputRedact && result.output) {
      const safe = redactSecrets(result.output);
      if (safe.redacted) {
        return { ...result, output: safe.text };
      }
    }
    return result;
  }
}

export { registerCoreTier1Tools } from "./core_tools.ts";
