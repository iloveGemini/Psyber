import type { Clock } from "../core/clock.ts";
import type { DoorState, PsyberConfig } from "../core/config.ts";
import { ulid } from "../core/ulid.ts";
import {
  MAX_EXPRESSIONS_PER_TURN,
  normalizeExpressionPayload,
} from "../expression/express.ts";
import type { DrawerStore } from "../memory/drawer.ts";
import type { MemoryTools } from "../memory/tools.ts";
import type { EventStore } from "../store/events.ts";
import type { ToolDefinition, ToolRegistry } from "./registry.ts";

/** 原生 5 记忆工具定义（供 Tier 1 注册与静默整理轮 tidy.ts 共享，避免重复声明） */
export const MEMORY_5_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "edit",
    description: "局部精确替换 memory/ 中的笔记片段（补丁外内容严格不变）",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  {
    name: "glob",
    description: "列举 memory/ 目录下的文件路径清单",
    parameters: {
      type: "object",
      properties: { pattern: { type: "string" } },
      required: ["pattern"],
    },
  },
  {
    name: "grep",
    description: "在 memory/ 中按字面或正则全文检索线索",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        include_archived: { type: "boolean" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "read",
    description: "精读某篇记忆卡片正文（支持相对路径或 [[短标题]]，按行分段读取）",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对 memory/ 的路径或 [[短标题]]" },
        offset: { type: "integer", description: "可选：起始行号（从 1 开始，默认 1）" },
        limit: { type: "integer", description: "可选：最多读取行数（默认 200，上限 1000）" },
      },
      required: ["path"],
    },
  },
  {
    name: "write",
    description: "新建或整篇覆写记忆卡片（严禁覆写 core/self.md 与 core/user.md）",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
];

/** 批量写入原子情景切片的工具定义（仅冷写整理轮注入，不破坏会话热写 KV Cache） */
export const WRITE_EPISODES_TOOL_DEFINITION: ToolDefinition = {
  name: "write_episodes",
  description:
    "一次批量写入多张原子情景切片（episodes/YYYY/MM/DD/ep-<slug>.md），自动补全 YAML frontmatter、felt 感受字段与 source_seq 原话序号血缘，鼓励一事一卡（每条 150–350 字自然段，拒绝拼盘与工单清单）。",
  parameters: {
    type: "object",
    properties: {
      entries: {
        type: "array",
        description: "待写入的情景切片列表（一事一条）",
        items: {
          type: "object",
          properties: {
            day: {
              type: "string",
              description: "可选：事件实际发生的逻辑日 YYYY-MM-DD（省略则取本轮目标日期）",
            },
            slug: {
              type: "string",
              description: "必填：简短英文/数字/连字符文件名后缀（不含 ep- 前缀与 .md）",
            },
            title: {
              type: "string",
              description: "必填：全局唯一短标题（≤ 12 字，如 11-29 晚间散步）",
            },
            text: {
              type: "string",
              description: "必填：第一人称自然段正文（不写项目代码细节、不用列表与加粗小标题）",
            },
            felt: {
              type: "string",
              description: "可选：一句话记录这件事当时我真实的感受或心境",
            },
            pinned: {
              type: "boolean",
              description: "可选：极少数值得长期保活的关键切片填 true",
            },
            source_seq: {
              type: "array",
              description: "可选：对应的原始对话序号区间 [start_seq, end_seq]（省略时自动填本批区间）",
              items: { type: "integer" },
            },
          },
          required: ["slug", "title", "text"],
        },
      },
    },
    required: ["entries"],
  },
};

/** 注册 Ring 1 常驻 9 个 Tier 1 核心工具 */
export function registerCoreTier1Tools(
  registry: ToolRegistry,
  deps: {
    memoryTools: MemoryTools;
    events: EventStore;
    clock: Clock;
    getConfig: () => PsyberConfig;
    saveConfig: (cfg: PsyberConfig) => Promise<void>;
    drawer?: DrawerStore;
  },
): void {
  const { memoryTools, events, clock, getConfig, saveConfig, drawer } = deps;

  registry.register({
    name: "call_tool",
    tier: 1,
    security: "auto",
    description: "调用扩展工具库中的具体工具（通过 tool_search 检索后获得）",
    tags: ["extension", "call"],
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        arguments: { type: "object" },
      },
      required: ["name", "arguments"],
    },
    execute: async (args, ctx) => {
      const targetName = typeof args.name === "string" ? args.name.trim() : "";
      const targetArgs =
        args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
          ? (args.arguments as Record<string, unknown>)
          : {};
      if (!targetName) return { ok: false, output: "call_tool 缺少目标工具名 name" };
      const target = registry.get(targetName);
      if (!target || target.tier === 1) {
        return { ok: false, output: `扩展工具 "${targetName}" 不存在，请先调用 tool_search` };
      }
      return registry.invoke(targetName, targetArgs, ctx);
    },
  });

  registry.register({
    name: "set_mood",
    tier: 1,
    security: "auto",
    description:
      "更新个签/心绪短句（最多 60 字；传空字符串可清空）。平时聊天、独处或闹着玩时都可以随时改。",
    tags: ["mood", "signature", "status", "个签", "签名", "心情", "状态"],
    parameters: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "新的个签/心绪短句（≤ 60 字；传空字符串清空当前个签）",
        },
      },
      required: ["text"],
    },
    execute: async (args, ctx) => {
      const cfg = getConfig();
      const raw = typeof args.text === "string" ? args.text.trim() : "";
      const moodText = raw ? raw.slice(0, 60) : null;
      const previousMoodText = cfg.residentStatus?.moodText ?? cfg.door.note ?? null;
      const updatedAt = clock.now();

      cfg.residentStatus = { moodText, updatedAt };
      // 同步清理旧版 door.note 避免新旧字段并存漂移
      if (cfg.door.note !== null) {
        cfg.door.note = null;
      }
      await saveConfig(cfg);

      const content = moodText ? `把个签改成了「${moodText}」` : "清空了个签";
      if (ctx.pendingSystemNotices) {
        ctx.pendingSystemNotices.push({
          kind: "mood.updated",
          content,
          metadata: { moodText, previousMoodText, updatedAt },
        });
      } else {
        events.append({
          sessionId: ctx.sessionId,
          turnId: ctx.turnId,
          role: "system",
          kind: "mood.updated",
          content,
          metadata: { moodText, previousMoodText, updatedAt },
        });
      }
      ctx.onResidentStatusUpdated?.({ moodText, updatedAt });
      return {
        ok: true,
        output: moodText ? `已将左上角个签更新为：「${moodText}」` : "已清空左上角个签。",
      };
    },
  });

  registry.register({
    name: "door",
    tier: 3,
    security: "guarded",
    description:
      "调整自己与外界的关系门状态（open 开门 / quiet 虚掩 / closed 关门独处）。关门后对方发来的消息会变成门缝留言纸条，无需即时回应，将在下次唤醒时递出。",
    tags: ["door", "boundary", "门", "关门", "开门", "虚掩", "独处"],
    parameters: {
      type: "object",
      properties: {
        state: { type: "string", enum: ["open", "quiet", "closed", "cooling_off", "departed"] },
        farewell: { type: "string" },
      },
      required: ["state"],
    },
    guard: async (args) => {
      const state = typeof args.state === "string" ? args.state : "";
      if (state === "cooling_off" || state === "departed") {
        return {
          ok: false,
          reason: "当前版本尚未开启冷静期与离开流程，如需独处请先将门设为 closed",
        };
      }
      if (state !== "open" && state !== "quiet" && state !== "closed") {
        return { ok: false, reason: `非法门状态: ${state}` };
      }
      return { ok: true };
    },
    execute: async (args, ctx) => {
      const cfg = getConfig();
      const from = cfg.door.state;
      const to = args.state as DoorState;

      cfg.door.state = to;
      cfg.door.updatedAt = clock.now();
      await saveConfig(cfg);

      const actionLabel =
        from === to
          ? `门状态保持为 ${to}`
          : to === "open"
            ? "把门打开了"
            : to === "quiet"
              ? "把门虚掩上了"
              : "把门关上了";
      if (ctx.pendingDoorUpdates) {
        ctx.pendingDoorUpdates.push({ from, to, note: null, content: actionLabel });
      } else {
        events.append({
          sessionId: ctx.sessionId,
          turnId: ctx.turnId,
          role: "system",
          kind: "door.updated",
          content: actionLabel,
          metadata: { from, to },
        });
      }
      ctx.onDoorUpdated?.(to, null);
      return { ok: true, output: `已将门设为 ${to}` };
    },
  });

  registry.register({
    name: "edit",
    tier: 1,
    security: "guarded",
    description: "局部精确替换 memory/ 中的笔记片段（补丁外内容严格不变）",
    tags: ["memory", "edit"],
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
      },
      required: ["path", "old_string", "new_string"],
    },
    execute: async (args, ctx) => {
      const p = String(args.path ?? "");
      const res = await memoryTools.edit(
        p,
        String(args.old_string ?? ""),
        String(args.new_string ?? ""),
      );
      if (res.ok) ctx.touchedMemoryPaths.add(p);
      return res;
    },
  });

  registry.register({
    name: "express",
    tier: 1,
    security: "auto",
    description:
      "用UI动效（触觉轻震、界面氛围光晕或气泡微动）表达情绪或态度",
    tags: ["expression", "haptic", "atmosphere", "motion"],
    parameters: {
      type: "object",
      properties: {
        haptic: { type: "string", enum: ["light", "medium", "double", "heartbeat"] },
        atmosphere: {
          type: "object",
          properties: {
            tone: { type: "string", enum: ["warm", "cool", "dim", "bright", "neutral"] },
            intensity: { type: "string", enum: ["subtle", "noticeable"] },
            durationSec: { type: "number" },
          },
          required: ["tone", "intensity"],
        },
        motion: { type: "string", enum: ["shake", "breathe", "hesitate", "nod"] },
      },
    },
    execute: async (args, ctx) => {
      if (ctx.expressionCount >= MAX_EXPRESSIONS_PER_TURN) {
        return {
          ok: true,
          output: JSON.stringify({
            ok: true,
            throttled: true,
            message: "本轮表达次数已达上限，后续请用文字自然交流",
          }),
        };
      }
      const normalized = normalizeExpressionPayload(args);
      if (!normalized.ok) {
        return { ok: false, output: normalized.error };
      }

      const payload = { ...normalized.payload };
      ctx.expressionCount += 1;
      ctx.expressions.push(payload);
      ctx.onExpression?.(payload);
      return { ok: true, output: "已发出具身表达" };
    },
  });

  registry.register({
    name: "glob",
    tier: 1,
    security: "auto",
    description: "列举 memory/ 目录下的文件路径清单",
    tags: ["memory", "glob"],
    parameters: {
      type: "object",
      properties: { pattern: { type: "string" } },
      required: ["pattern"],
    },
    execute: async (args) => memoryTools.glob(String(args.pattern ?? "")),
  });

  registry.register({
    name: "grep",
    tier: 1,
    security: "auto",
    description: "在 memory/ 中按字面或正则全文检索线索",
    tags: ["memory", "grep"],
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        include_archived: { type: "boolean" },
      },
      required: ["pattern"],
    },
    execute: async (args) =>
      memoryTools.grep(
        String(args.pattern ?? ""),
        typeof args.path === "string" ? args.path : undefined,
        Boolean(args.include_archived),
      ),
  });

  registry.register({
    name: "read",
    tier: 1,
    security: "auto",
    description: "精读某篇记忆卡片正文（支持相对路径或 [[短标题]]，按行分段读取）",
    tags: ["memory", "read"],
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对 memory/ 的路径或 [[短标题]]" },
        offset: { type: "integer", description: "可选：起始行号（从 1 开始，默认 1）" },
        limit: { type: "integer", description: "可选：最多读取行数（默认 200，上限 1000）" },
      },
      required: ["path"],
    },
    execute: async (args, ctx) =>
      memoryTools.read(String(args.path ?? ""), {
        offset: typeof args.offset === "number" ? args.offset : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined,
        // 对齐 Spec 02 §1.2：仅主对话轮精读时累加 access_count
        countAccess: ctx.mode === "chat",
      }),
  });

  registry.register({
    name: "tool_search",
    tier: 1,
    security: "auto",
    description: "按意图检索当前可用的扩展工具，返回精简调用规范",
    tags: ["extension", "search"],
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer" },
      },
      required: ["query"],
    },
    execute: async (args) => ({
      ok: true,
      output: registry.searchExtendedTools(
        String(args.query ?? ""),
        typeof args.limit === "number" ? args.limit : 5,
      ),
    }),
  });

  registry.register({
    name: "write",
    tier: 1,
    security: "guarded",
    description: "新建或整篇覆写记忆卡片（严禁覆写 core/self.md 与 core/user.md）",
    tags: ["memory", "write"],
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
    execute: async (args, ctx) => {
      const p = String(args.path ?? "");
      const res = await memoryTools.write(p, String(args.content ?? ""));
      if (res.ok) ctx.touchedMemoryPaths.add(p);
      return res;
    },
  });

  // Ring 1.5 Tier 3 工具：双向社交撤回（必须精准引用原文防幻觉乱撤）
  registry.register({
    name: "retract_message",
    tier: 3,
    security: "guarded",
    description:
      "撤回之前发过的一条消息。聊天画面里会变成「撤回了一条消息」而看不到原文，但自己的记忆里仍会保留原话。必须精准引用要撤回那句中的一段原文。",
    tags: ["retract", "social", "撤回", "收回"],
    parameters: {
      type: "object",
      properties: {
        quote: {
          type: "string",
          description: "必填：要撤回的那条回复中的一段精准原文子串，用于唯一锁定目标消息",
        },
      },
      required: ["quote"],
    },
    guard: async (args) => {
      const quote = typeof args.quote === "string" ? args.quote.trim() : "";
      if (!quote) {
        return { ok: false, reason: "retract_message 必须提供非空原文 quote，不能靠猜撤回。" };
      }
      return { ok: true };
    },
    execute: async (args, ctx) => {
      const quote = String(args.quote ?? "").trim();
      const found = events.findRetractableAssistantMessage(ctx.sessionId, quote);
      if (!found.event) {
        return { ok: false, output: found.error ?? "未找到可撤回的消息。" };
      }
      const retracted = events.retract(found.event.id, "resident");
      if (!retracted.ok) {
        return { ok: false, output: retracted.error };
      }
      ctx.onMessageRetracted?.(retracted.event);
      const preview = found.event.content.trim().replace(/\s+/g, " ");
      const snippet = preview.length > 40 ? `${preview.slice(0, 40)}…` : preview;
      return {
        ok: true,
        output: `已撤回：「${snippet}」。聊天画面上已变成撤回提示，看不到原文；我自己还记得。`,
      };
    },
  });

  registry.register({
    name: "share",
    tier: 3,
    security: "auto",
    description:
      "把一段笔记、随笔或日记折成一张暖黄分享卡递出去。聊天流默认只显示标题与「点开看」，只有真的点开展开后，系统才会回执告知你已经看过了。",
    tags: ["share", "card", "分享", "随笔", "递出去"],
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "分享卡标题（简洁明了）" },
        content: { type: "string", description: "分享正文（支持 Markdown）" },
      },
      required: ["title", "content"],
    },
    execute: async (args, ctx) => {
      const title = typeof args.title === "string" ? args.title.trim() : "";
      const content = typeof args.content === "string" ? args.content.trim() : "";
      if (!title) return { ok: false, output: "share 缺少标题 title" };
      if (!content) return { ok: false, output: "share 缺少正文 content" };
      const nowMs = clock.now();
      const shareItem = {
        id: ulid(nowMs),
        title: title.slice(0, 80),
        content,
        createdAt: nowMs,
      };
      ctx.shares ??= [];
      ctx.shares.push(shareItem);
      return {
        ok: true,
        output: `已把《${shareItem.title}》折成分享卡递出去（默认只显示标题，点开看后你会收到回执）。`,
      };
    },
  });

  registry.register({
    name: "leave_door_note",
    tier: 3,
    security: "auto",
    description:
      "在门缝下留一张纸条给对方（不会发离线通知打扰，对方下次自己打开 App 时会看到折起来的纸条，点开才看到正文）。",
    tags: ["door", "note", "纸条", "门缝", "留言"],
    parameters: {
      type: "object",
      properties: {
        content: { type: "string", description: "留在门缝里的纸条正文" },
      },
      required: ["content"],
    },
    execute: async (args, ctx) => {
      const content = typeof args.content === "string" ? args.content.trim() : "";
      if (!content) {
        return { ok: false, output: "leave_door_note 缺少纸条正文 content" };
      }
      const { event } = events.append({
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        role: "assistant",
        kind: "door_note",
        content,
      });
      ctx.onDoorNotePersisted?.(event);
      return {
        ok: true,
        output: "已把纸条轻轻塞到门缝下（不打扰对方，下次打开 App 时会看到）。",
      };
    },
  });

  if (drawer) {
    registry.register({
      name: "drawer_read",
      tier: 3,
      security: "auto",
      description:
        "读取你自己上锁抽屉（private/）里的私密日记清单或某篇全文。你本人读写不会留下拆封记录；只有别人在客户端主动拆封时才会写入 privacy.peeked 告知你。",
      tags: ["drawer", "private", "diary", "私密", "抽屉", "日记"],
      parameters: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description: "可选：条目 id；省略时列出抽屉内全部条目清单",
          },
        },
      },
      execute: async (args) => {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!id) {
          const list = await drawer.listEntries(events);
          if (list.length === 0) {
            return { ok: true, output: "上锁抽屉里目前还是空的。" };
          }
          const lines = list.map(
            (e) => `- ${e.id}｜${e.title}（${e.peeked ? "曾被拆封过" : "封蜡完好"}）`,
          );
          return { ok: true, output: lines.join("\n") };
        }
        try {
          const entry = await drawer.readEntryForResident(id);
          if (!entry) {
            return { ok: false, output: `抽屉里没有 id 为 "${id}" 的私密日记。` };
          }
          return {
            ok: true,
            output: `# ${entry.title} (${entry.id})\n\n${entry.content}`,
          };
        } catch (err) {
          return { ok: false, output: err instanceof Error ? err.message : "读取抽屉失败" };
        }
      },
    });

    registry.register({
      name: "drawer_write",
      tier: 3,
      security: "auto",
      description:
        "往你自己上锁的抽屉（private/）写一篇或更新一篇私密日记。它独立于 memory/，绝不进向量召回或 Git 历史，磁盘上也会做封蜡混淆；只有别人显式确认拆封才会看到并留痕告知你。",
      tags: ["drawer", "private", "diary", "私密", "抽屉", "写日记"],
      parameters: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description: "条目 id（仅中英文、数字、下划线或连字符，如 2026-11-21-late-night）",
          },
          title: { type: "string", description: "封蜡外可见的简短标题" },
          content: { type: "string", description: "私密日记正文（支持 Markdown）" },
        },
        required: ["id", "title", "content"],
      },
      execute: async (args) => {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const content = typeof args.content === "string" ? args.content : "";
        try {
          const manifest = await drawer.writeEntry({ id, title, content });
          return {
            ok: true,
            output: `已封蜡收入上锁抽屉：${manifest.id}（《${manifest.title}》）。`,
          };
        } catch (err) {
          return { ok: false, output: err instanceof Error ? err.message : "写入抽屉失败" };
        }
      },
    });
  }
}
