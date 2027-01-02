import { SystemClock, type Clock } from "../core/clock.ts";
import type { DoorState } from "../core/config.ts";
import { redactSecrets } from "../core/redact.ts";
import type { RuntimeEventStatus, TelemetryStore } from "../core/telemetry.ts";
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

export type AskUserKind =
  | "single_choice"
  | "multi_choice"
  | "text"
  | "confirm"
  | "sensitive_fill";

export interface AskUserOption {
  id: string;
  label: string;
  description?: string;
}

export interface AskUserBrowserFillTarget {
  /** 外部 MCP 浏览器服务 ID（默认 huashu-chrome） */
  serverId?: string;
  /** 页面快照中的元素 ref（如 "e12"） */
  ref: string;
  /** 可选标签页 ID */
  tabId?: number;
  /** 填完后是否自动按回车提交 */
  pressEnter?: boolean;
  /** 可选：向用户展示的目标输入框语义标签（如“豆瓣登录密码框”） */
  fieldLabel?: string;
}

export interface AskUserRequest {
  turnId: string;
  kind: AskUserKind;
  title?: string;
  question: string;
  options?: AskUserOption[];
  allowCustomText?: boolean;
  placeholder?: string;
  confirmLabel?: string;
  /** 安全盲填模式：用户输入原文仅直达本机浏览器，绝不经大模型、不落盘、不进 SSE */
  sensitive?: boolean;
  browserFill?: AskUserBrowserFillTarget;
}

export interface AskUserResult {
  action: "submit" | "cancel" | "timeout";
  selectedOptions?: string[];
  text?: string;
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

export interface MusicHandoverCardRecord {
  id: string;
  trackId: string;
  resourceType?: "song" | "program";
  title: string;
  artist: string;
  album?: string;
  coverUrl?: string;
  durationSec?: number;
  mainTrackId?: string;
  note: string;
  status: "pending" | "accepted" | "dismissed" | "expired";
  delivery?: "hand_over" | "queue_next" | "direct";
  startedNow?: boolean;
  createdAt: number;
  expiresAt: number;
  handledAt?: number | null;
}

export interface DrawerRequestCardRecord {
  id: string;
  requester: "user" | "resident";
  targetOwner: "user" | "resident";
  targetId: string;
  targetTitle: string;
  reason: string;
  status: "pending" | "approved_once" | "moved_to_desk" | "declined" | "cancelled" | "expired";
  replyNote: string;
  createdAt: number;
  decidedAt?: number | null;
  deskPath?: string | null;
}

export interface ScheduleCardRecord {
  kind: "add_alarm" | "update_schedule";
  alarmId?: string;
  at?: number;
  atText?: string;
  mode?: "chat" | "solitude";
  note?: string;
  why?: string;
  summaryLines?: string[];
  dailyCount?: number;
  alarmsCount?: number;
  dndCount?: number;
  triggersCount?: number;
  updatedAt: number;
}

export interface CinemaProposalCardRecord {
  id: string;
  kind: "create" | "update_still" | "rename";
  drama: string;
  name: string;
  oldName?: string;
  aliases: string;
  visualTraits: string;
  currentOutfit: string;
  speechRelations: string;
  previewUrl?: string | null;
  hasExistingAvatar?: boolean;
  existingAvatarUrl?: string | null;
  sourceProgress?: string | null;
  fromPanel?: number;
  createdAt: number;
}

export interface WatchInviteSourceRecord {
  kind: "app" | "url" | "openlist";
  appName?: string | null;
  bundleId?: string | null;
  url?: string | null;
  openlistPath?: string | null;
  openlistIsDir?: boolean;
  openlistLastFile?: string | null;
}

export interface WatchInviteCardRecord {
  id: string;
  itemId?: string;
  title: string;
  year?: number;
  mediaType?: "movie" | "tv";
  creator?: string;
  coverUrl?: string;
  note: string;
  episodePath?: string;
  episodeLabel?: string;
  watchSource?: WatchInviteSourceRecord | null;
  createdAt: number;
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

export interface PendingDoorNote {
  content: string;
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
  musicHandovers?: MusicHandoverCardRecord[];
  drawerRequests?: DrawerRequestCardRecord[];
  scheduleCards?: ScheduleCardRecord[];
  cinemaProposals?: CinemaProposalCardRecord[];
  watchInvites?: WatchInviteCardRecord[];
  pendingDoorUpdates?: PendingDoorUpdate[];
  pendingSystemNotices?: PendingSystemNotice[];
  /** 延迟到本轮审计与回复事件落库后再写入 events，确保 wake_trigger / tool_step / tool_result -> wake/chat -> door_note 单调 seq 时序 */
  pendingDoorNotes?: PendingDoorNote[];
  signal?: AbortSignal;
  onExpression?: (payload: ExpressionPayload) => void;
  onDeskCard?: (card: DeskCardRecord) => void;
  onMusicHandoverCard?: (card: MusicHandoverCardRecord) => void;
  onDrawerRequestCard?: (card: DrawerRequestCardRecord) => void;
  onScheduleCard?: (card: ScheduleCardRecord) => void;
  onCinemaProposalCard?: (card: CinemaProposalCardRecord) => void;
  onWatchInviteCard?: (card: WatchInviteCardRecord) => void;
  onDeskUpdated?: (info: { action: string; path?: string }) => void;
  onDrawerUpdated?: (info: { scope: "mine" | "resident" | "collections"; id?: string }) => void;
  onDrawerRequestUpdated?: (request: Record<string, unknown>) => void;
  onDoorUpdated?: (state: DoorState, note: string | null) => void;
  onResidentStatusUpdated?: (status: { moodText: string | null; updatedAt: number }) => void;
  onAvatarsUpdated?: (avatars: { userUrl?: string; residentUrl?: string }) => void;
  onDoorNotePersisted?: (event: StoredEvent) => void;
  onMessageRetracted?: (event: StoredEvent) => void;
  requestApproval?: (req: ToolApprovalRequest) => Promise<ToolApprovalResult>;
  requestUserInput?: (req: AskUserRequest) => Promise<AskUserResult>;
}

export interface RegisteredTool {
  name: string;
  tier: ToolTier;
  security: ToolSecurityLevel;
  description: string;
  tags: string[];
  parameters: Record<string, unknown>;
  /** 可选：tool_search 同分且同安全级时的排序权重（越大越靠前，由具体扩展自行声明） */
  searchPriority?: number;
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
  if (tool.name === "ask_user") return "互动与协作";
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
  private telemetry?: TelemetryStore;
  private clock: Clock;

  constructor(opts?: { telemetry?: TelemetryStore; clock?: Clock }) {
    this.telemetry = opts?.telemetry;
    this.clock = opts?.clock ?? new SystemClock();
  }

  setTelemetry(telemetry: TelemetryStore | undefined, clock?: Clock): void {
    this.telemetry = telemetry;
    if (clock) this.clock = clock;
  }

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

  /** 按意图关键词检索 Tier 2/3 工具并返回精简规范（≤ 4000 字符）；留空或传 "*" 返回全量精简分类目录（≤ 8000 字符） */
  searchExtendedTools(query: string, limit = 8): string {
    const q = query.trim().toLowerCase();
    const candidates = Array.from(this.tools.values()).filter(
      (t) => t.tier !== 1 && !this.disabledTools.has(t.name),
    );
    if (candidates.length === 0) {
      return "当前没有已注册的扩展工具。";
    }

    const securityRank = (sec: ToolSecurityLevel): number =>
      sec === "auto" ? 2 : sec === "guarded" ? 1 : 0;

    const compareTools = (a: RegisteredTool, b: RegisteredTool): number =>
      securityRank(b.security) - securityRank(a.security) ||
      (b.searchPriority ?? 0) - (a.searchPriority ?? 0) ||
      a.name.localeCompare(b.name);

    const groupByCategory = (items: RegisteredTool[]): Array<[string, RegisteredTool[]]> => {
      const grouped = new Map<string, RegisteredTool[]>();
      for (const tool of items) {
        const cat = resolveToolCategory(tool);
        const list = grouped.get(cat);
        if (list) list.push(tool);
        else grouped.set(cat, [tool]);
      }
      const catRank = (cat: string): number => (cat === "外部 MCP" ? 1 : cat === "其他工具" ? 2 : 0);
      return Array.from(grouped.entries())
        .sort(([a], [b]) => catRank(a) - catRank(b) || a.localeCompare(b, "zh-Hans-CN"))
        .map(([cat, list]) => [cat, list.sort(compareTools)]);
    };

    const truncateSafe = (text: string, maxChars: number, suffix: string): string => {
      const cps = Array.from(text);
      if (cps.length <= maxChars) return text;
      const keep = Math.max(0, maxChars - Array.from(suffix).length);
      return cps.slice(0, keep).join("") + suffix;
    };

    const compactDesc = (raw: string, maxLen = 160): string =>
      truncateSafe(raw.trim().replace(/\s+/g, " "), maxLen, "…");

    // 空 query 或 "*"：返回全量扩展工具精简分类目录（不含 params schema，不卡 15 条上限）
    if (!q || q === "*") {
      const sections = groupByCategory(candidates).map(([cat, list]) => {
        const lines = list.map(
          (tool) => `- ${tool.name} (${tool.security}): ${compactDesc(tool.description, 56)}`,
        );
        return `[${cat}]\n${lines.join("\n")}`;
      });
      const header = `当前可用扩展工具目录（共 ${candidates.length} 个；用 tool_search(query="工具名") 查看参数规范）：`;
      const joined = `${header}\n${sections.join("\n")}`;
      const MAX_CATALOG_OUTPUT_CHARS = 8000;
      return truncateSafe(joined, MAX_CATALOG_OUTPUT_CHARS, "\n…（已截断）");
    }

    const safeLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(15, Math.floor(limit)))
      : 8;

    const scored = candidates
      .map((t) => {
        const hay = `${t.name} ${t.description} ${t.tags.join(" ")}`.toLowerCase();
        let score = 0;
        if (hay.includes(q)) score += 3;
        for (const token of q.split(/\s+/).filter(Boolean)) {
          if (hay.includes(token)) score += 1;
        }
        return { tool: t, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || compareTools(a.tool, b.tool))
      .slice(0, safeLimit);

    if (scored.length === 0) {
      const nameIndex = groupByCategory(candidates)
        .map(([cat, list]) => `- ${cat}: ${list.map((t) => t.name).join(", ")}`)
        .join("\n");
      const MAX_FALLBACK_CHARS = 2000;
      const safeIndex = truncateSafe(nameIndex, MAX_FALLBACK_CHARS, "\n…（已截断）");
      return (
        `未找到匹配 "${query}" 的扩展工具。\n` +
        `可用扩展工具速览（可传工具名查参数，或留空 query 浏览带说明的完整目录）：\n` +
        safeIndex
      );
    }

    const compactSchemaNode = (rawNode: unknown, depth = 0): unknown => {
      if (!rawNode || typeof rawNode !== "object" || Array.isArray(rawNode)) {
        return rawNode;
      }
      const p = rawNode as Record<string, unknown>;
      if (depth > 4) {
        return p.type !== undefined ? { type: p.type } : {};
      }
      const entry: Record<string, unknown> = {};
      if (p.type !== undefined) entry.type = p.type;
      if (p.enum !== undefined) entry.enum = p.enum;
      if (typeof p.description === "string" && p.description.trim()) {
        const d = p.description.trim().replace(/\s+/g, " ");
        entry.desc = d.length > 60 ? `${d.slice(0, 59)}…` : d;
      }
      if (Array.isArray(p.required)) {
        const req = p.required.filter((r): r is string => typeof r === "string");
        if (req.length > 0) entry.required = req;
      }
      if (p.properties && typeof p.properties === "object" && !Array.isArray(p.properties)) {
        const compactProps: Record<string, unknown> = {};
        for (const [key, rawVal] of Object.entries(p.properties as Record<string, unknown>)) {
          compactProps[key] = compactSchemaNode(rawVal, depth + 1);
        }
        entry.properties = compactProps;
      }
      if (p.items && typeof p.items === "object" && !Array.isArray(p.items)) {
        entry.items = compactSchemaNode(p.items, depth + 1);
      }
      return entry;
    };

    const compactParams = (params: Record<string, unknown>): string => {
      const props = params.properties;
      if (!props || typeof props !== "object" || Array.isArray(props)) {
        return JSON.stringify(params);
      }
      const required = Array.isArray(params.required)
        ? params.required.filter((r): r is string => typeof r === "string")
        : [];
      const compactProps: Record<string, unknown> = {};
      for (const [key, rawVal] of Object.entries(props as Record<string, unknown>)) {
        compactProps[key] = compactSchemaNode(rawVal, 1);
      }
      return JSON.stringify({
        ...(required.length > 0 ? { required } : {}),
        properties: compactProps,
      });
    };

    const blocks = scored.map(
      ({ tool }) =>
        `- ${tool.name} (${tool.security}): ${compactDesc(tool.description)}\n  params: ${compactParams(tool.parameters)}`,
    );
    const joined = blocks.join("\n");
    const MAX_SEARCH_OUTPUT_CHARS = 4000;
    return truncateSafe(joined, MAX_SEARCH_OUTPUT_CHARS, "\n…（已截断）");
  }

  /** 记录未进入 invoke 执行链路的早拦截/无效 tool_call 事件（绝不记录 args 或 output 正文） */
  recordToolEvent(
    name: string,
    status: RuntimeEventStatus,
    guardedBlocked: boolean,
    durationMs: number,
    ctx: ToolExecutionContext,
    code?: string,
  ): void {
    if (!this.telemetry) return;
    const tool = this.tools.get(name);
    const source = name.startsWith("mcp.") ? "mcp" : "builtin";
    this.telemetry.recordRuntimeEvent({
      category: "tool",
      name,
      status,
      durationMs: Math.max(0, durationMs),
      turnId: ctx.turnId,
      sessionId: ctx.sessionId,
      code: code ?? null,
      metrics: {
        tier: tool?.tier ?? 0,
        source,
        guardedBlocked,
      },
    });
  }

  async invoke(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ): Promise<ToolResult> {
    const startMs = this.telemetry ? this.clock.now() : 0;
    const tool = this.tools.get(name);
    const shouldRecord = Boolean(this.telemetry && name !== "tool_call");
    const recordTool = (
      status: RuntimeEventStatus,
      guardedBlocked: boolean,
      code?: string,
    ) => {
      if (!shouldRecord) return;
      this.recordToolEvent(
        name,
        status,
        guardedBlocked,
        Math.max(0, this.clock.now() - startMs),
        ctx,
        code,
      );
    };

    if (!tool) {
      recordTool("failed", false, "UNKNOWN_TOOL");
      return { ok: false, output: `未知工具 "${name}"，可先用 tool_search 检索可用工具` };
    }
    if (tool.tier !== 1 && this.disabledTools.has(name)) {
      recordTool("blocked", true, "TOOL_DISABLED");
      return { ok: false, output: `扩展工具 "${name}" 已在设置中停用` };
    }
    if (tool.guard) {
      const verdict = await tool.guard(args, ctx);
      if (!verdict.ok) {
        recordTool("blocked", true, "GUARD_BLOCKED");
        return { ok: false, output: verdict.reason };
      }
    }
    if (tool.security === "confirm") {
      if (!ctx.requestApproval) {
        recordTool("blocked", true, "APPROVAL_UNAVAILABLE");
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
        recordTool("blocked", true, "APPROVAL_DENIED");
        return {
          ok: false,
          output: approval.reason || `用户拒绝了工具 "${name}" 的本次调用`,
        };
      }
    }
    let result: ToolResult;
    try {
      result = await tool.execute(args, ctx);
    } catch (err) {
      recordTool("failed", false, err instanceof Error ? err.name : "TOOL_EXCEPTION");
      throw err;
    }
    recordTool(result.ok ? "ok" : "failed", false, result.ok ? undefined : "TOOL_ERROR");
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
