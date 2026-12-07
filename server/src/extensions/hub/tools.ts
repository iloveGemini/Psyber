import type { ToolRegistry } from "../../tools/registry.ts";
import type { HubService } from "./service.ts";
import {
  HUB_NOTE_TYPES,
  HUB_PARTICIPANT_STATUSES,
  HUB_STANCES,
  isValidNoteType,
  isValidParticipantStatus,
  isValidStance,
  type HubActor,
  type HubParticipantStatus,
} from "./types.ts";

const STATUS_LABEL: Record<HubParticipantStatus, string> = {
  want: "想看",
  doing: "在看",
  done: "看过",
  paused: "搁置",
  dropped: "弃坑",
};

const STANCE_LABEL: Record<string, string> = {
  loved: "很喜欢",
  liked: "不错",
  mixed: "复杂",
  meh: "一般",
};

function formatParticipantLine(label: string, p: ReturnType<HubService["getParticipant"]>): string {
  if (!p) return `- ${label}：未标记`;
  const parts = [STATUS_LABEL[p.status] ?? p.status];
  if (p.progressLabel) parts.push(p.progressLabel);
  if (p.stance) parts.push(STANCE_LABEL[p.stance] ?? p.stance);
  if (p.impression) parts.push(`「${p.impression}」`);
  return `- ${label}：${parts.join(" · ")}`;
}

/**
 * 注册架子 Tier 3 工具（全部按需搜索加载，不碰 Tier 1 Static Prefix）：
 * - hub.list / hub.get：查架子与详情（按 Psyber 自己进度自动防剧透）
 * - hub.update_progress / hub.add_note：仅允许写 actor='resident'
 * - hub.open_note：显式拆阅对方一条剧透折叠批注并记录回执
 */
export function registerHubTools(registry: ToolRegistry, hub: HubService): void {
  if (!hub.isEnabled()) return;

  const ensureHubEnabled = async () =>
    hub.isEnabled() ? ({ ok: true } as const) : ({ ok: false, reason: "架子功能已在设置中关闭" } as const);

  registry.register({
    name: "hub.list",
    tier: 3,
    security: "auto",
    guard: ensureHubEnabled,
    description:
      "查看双方共享的影视架子列表，可按状态（want/doing/done/paused/dropped）、参与者（user/resident）或片名关键词筛选。",
    tags: ["hub", "shelf", "movie", "tv", "screen", "架子", "影视", "剧", "电影", "看过的"],
    parameters: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: [...HUB_PARTICIPANT_STATUSES],
          description: "按观看状态筛选（可选）",
        },
        actor: {
          type: "string",
          enum: ["user", "resident"],
          description: "筛选谁的记录（可选）",
        },
        query: { type: "string", description: "片名、主创或类型关键词（可选）" },
        limit: { type: "integer", description: "返回条数（1..50，默认 20）" },
      },
    },
    execute: async (args) => {
      const status = isValidParticipantStatus(args.status) ? args.status : undefined;
      const actor: HubActor | undefined =
        args.actor === "user" || args.actor === "resident" ? args.actor : undefined;
      const query = typeof args.query === "string" ? args.query.trim() : undefined;
      const limit =
        typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(50, Math.floor(args.limit)))
          : 20;

      const items = hub.listItems({ kind: "screen", status, actor, query, limit });
      if (items.length === 0) {
        return { ok: true, output: "架子上目前没有符合条件的影视作品。" };
      }

      const lines = items.map((s, idx) => {
        const yr = s.item.year ? `（${s.item.year}）` : "";
        const u = s.participants.user
          ? `对方:${STATUS_LABEL[s.participants.user.status]}${s.participants.user.progressLabel ? ` ${s.participants.user.progressLabel}` : ""}`
          : "对方:未标";
        const r = s.participants.resident
          ? `自己:${STATUS_LABEL[s.participants.resident.status]}${s.participants.resident.progressLabel ? ` ${s.participants.resident.progressLabel}` : ""}`
          : "自己:未标";
        return `${idx + 1}. [${s.item.id}] 《${s.item.title}》${yr} | ${u} / ${r} | 批注 ${s.noteCount} · 剧情 ${s.plotCount}`;
      });
      return {
        ok: true,
        output: `架子影视列表（共 ${items.length} 部）：\n${lines.join("\n")}\n\n可用 hub.get(item_id="...") 查看某部作品详情与未剧透的批注/剧情。`,
      };
    },
  });

  registry.register({
    name: "hub.get",
    tier: 3,
    security: "auto",
    guard: ensureHubEnabled,
    description:
      "查看架子上某部作品的客观资料、双方进度与感想，以及按你当前进度自动防剧透后的批注与分集剧情（超出你进度的会折叠隐藏正文）。",
    tags: ["hub", "shelf", "detail", "spoiler", "架子", "作品详情", "剧情", "批注"],
    parameters: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "作品 ID（来自 hub.list）" },
      },
      required: ["item_id"],
    },
    execute: async (args) => {
      const itemId = typeof args.item_id === "string" ? args.item_id.trim() : "";
      if (!itemId) return { ok: false, output: "请提供 item_id。" };
      try {
        const detail = hub.getItemDetail(itemId, "resident");
        const { item, participants, notes, plots } = detail;
        const lines: string[] = [];
        lines.push(`《${item.title}》${item.subtitle ? `（${item.subtitle}）` : ""}${item.year ? ` · ${item.year}` : ""}`);
        if (item.creator) lines.push(`主创/导演：${item.creator}`);
        if (item.tags.length > 0) lines.push(`类型：${item.tags.join(" / ")}`);
        if (item.meta.cast && item.meta.cast.length > 0) {
          lines.push(`主演：${item.meta.cast.join("、")}`);
        }
        if (item.overview) lines.push(`简介：${item.overview}`);
        lines.push("");
        lines.push("双方状态：");
        lines.push(formatParticipantLine("对方", participants.user));
        lines.push(formatParticipantLine("自己", participants.resident));

        if (plots.length > 0) {
          lines.push("");
          lines.push("已归档分集剧情（来自伴看实录）：");
          for (const p of plots) {
            if (p.locked) {
              lines.push(`- [${p.anchorLabel}] （超出你当前进度，已自动防剧透折叠）`);
            } else {
              lines.push(`- [${p.anchorLabel}] ${p.body}`);
            }
          }
        }

        if (notes.length > 0) {
          lines.push("");
          lines.push("双方批注与摘录：");
          for (const n of notes) {
            const who = n.actor === "resident" ? "自己" : "对方";
            const loc = n.anchorLabel ? ` @${n.anchorLabel}` : "";
            if (n.locked) {
              lines.push(
                `- [${n.id}] ${who}${loc} 留了一条批注（超出你当前进度，防剧透折叠中；如确定想提前看可调 hub.open_note(item_id="${item.id}", note_id="${n.id}")）`,
              );
            } else {
              const quote = n.quoteText ? `「${n.quoteText}」— ` : "";
              lines.push(`- [${n.id}] ${who}${loc}：${quote}${n.body}`);
            }
          }
        }

        return { ok: true, output: lines.join("\n") };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : "读取作品详情失败" };
      }
    },
  });

  registry.register({
    name: "hub.update_progress",
    tier: 3,
    security: "auto",
    guard: ensureHubEnabled,
    description:
      "更新你自己（resident）在架子上某部影视作品的状态（想看/在看/看过/搁置/弃坑）、进度、态度标签或一句话感想。只能修改自己的记录，不能改对方记录。",
    tags: ["hub", "shelf", "progress", "impression", "架子", "更新进度", "写感想", "打标签"],
    parameters: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "作品 ID" },
        status: {
          type: "string",
          enum: [...HUB_PARTICIPANT_STATUSES],
          description: "你的观看状态",
        },
        season: { type: "integer", description: "当前看到的季数（剧集可选）" },
        episode: { type: "integer", description: "当前看到的集数（剧集可选）" },
        position_sec: { type: "integer", description: "当前播放秒数（可选）" },
        progress_label: { type: "string", description: "人类可读进度，如 S1E03 23:40（可选）" },
        stance: {
          type: "string",
          enum: [...HUB_STANCES],
          description: "轻量定性态度：loved / liked / mixed / meh（可选）",
        },
        impression: { type: "string", description: "你的一句话总感想（可选）" },
      },
      required: ["item_id"],
    },
    execute: async (args) => {
      const itemId = typeof args.item_id === "string" ? args.item_id.trim() : "";
      if (!itemId) return { ok: false, output: "请提供 item_id。" };
      try {
        const updated = hub.upsertParticipant(itemId, "resident", {
          ...(isValidParticipantStatus(args.status) ? { status: args.status } : {}),
          ...(typeof args.season === "number" ? { season: args.season } : {}),
          ...(typeof args.episode === "number" ? { episode: args.episode } : {}),
          ...(typeof args.position_sec === "number" ? { positionSec: args.position_sec } : {}),
          ...(typeof args.progress_label === "string" ? { progressLabel: args.progress_label } : {}),
          ...(isValidStance(args.stance) ? { stance: args.stance } : {}),
          ...(typeof args.impression === "string" ? { impression: args.impression } : {}),
        });
        return {
          ok: true,
          output: `已更新你的记录：${STATUS_LABEL[updated.status]}${updated.progressLabel ? ` · ${updated.progressLabel}` : ""}${updated.stance ? ` · ${STANCE_LABEL[updated.stance]}` : ""}${updated.impression ? ` · 「${updated.impression}」` : ""}`,
        };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : "更新进度失败" };
      }
    },
  });

  registry.register({
    name: "hub.add_note",
    tier: 3,
    security: "auto",
    guard: ensureHubEnabled,
    description:
      "为你自己（resident）在架子上某部影视作品添加一条第一人称心得批注或台词摘录（默认附当前进度锚点并对进度落后于此的对方自动防剧透折叠）。",
    tags: ["hub", "shelf", "note", "excerpt", "架子", "写批注", "心得", "台词摘录"],
    parameters: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "作品 ID" },
        body: { type: "string", description: "你的批注或心得正文" },
        note_type: {
          type: "string",
          enum: [...HUB_NOTE_TYPES],
          description: "note（批注/心得，默认）或 excerpt（台词摘录）",
        },
        quote_text: { type: "string", description: "引用的原台词（可选）" },
        season: { type: "integer", description: "锚点季数（可选，不填默认沿用你当前进度）" },
        episode: { type: "integer", description: "锚点集数（可选）" },
        anchor_label: { type: "string", description: "锚点标签，如 第 3 集 / 结局（可选）" },
        spoiler_guard: { type: "boolean", description: "是否对进度落后的对方折叠防剧透（有进度锚点时默认 true）" },
      },
      required: ["item_id", "body"],
    },
    execute: async (args) => {
      const itemId = typeof args.item_id === "string" ? args.item_id.trim() : "";
      const body = typeof args.body === "string" ? args.body.trim() : "";
      if (!itemId || !body) return { ok: false, output: "请提供 item_id 和 body。" };
      try {
        const note = hub.addNote(itemId, "resident", {
          body,
          noteType: isValidNoteType(args.note_type) ? args.note_type : "note",
          ...(typeof args.quote_text === "string" ? { quoteText: args.quote_text } : {}),
          ...(typeof args.season === "number" ? { season: args.season } : {}),
          ...(typeof args.episode === "number" ? { episode: args.episode } : {}),
          ...(typeof args.anchor_label === "string" ? { anchorLabel: args.anchor_label } : {}),
          ...(typeof args.spoiler_guard === "boolean" ? { spoilerGuard: args.spoiler_guard } : {}),
        });
        return {
          ok: true,
          output: `已记录批注 [${note.id}]${note.anchorLabel ? `（锚点：${note.anchorLabel}）` : ""}${note.spoilerGuard ? "，已开启防剧透折叠" : ""}。`,
        };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : "添加批注失败" };
      }
    },
  });

  registry.register({
    name: "hub.open_note",
    tier: 3,
    security: "auto",
    guard: ensureHubEnabled,
    description:
      "显式拆阅对方留在架子上的一条防剧透折叠批注，返回完整内容并记录拆阅回执。",
    tags: ["hub", "shelf", "spoiler", "open", "架子", "拆阅批注", "看剧透"],
    parameters: {
      type: "object",
      properties: {
        item_id: { type: "string", description: "作品 ID" },
        note_id: { type: "string", description: "批注 ID（来自 hub.get）" },
      },
      required: ["item_id", "note_id"],
    },
    execute: async (args) => {
      const itemId = typeof args.item_id === "string" ? args.item_id.trim() : "";
      const noteId = typeof args.note_id === "string" ? args.note_id.trim() : "";
      if (!itemId || !noteId) return { ok: false, output: "请提供 item_id 和 note_id。" };
      try {
        const note = hub.openNote(itemId, noteId, "resident");
        const quote = note.quoteText ? `「${note.quoteText}」\n` : "";
        return {
          ok: true,
          output: `已拆阅批注${note.anchorLabel ? `（${note.anchorLabel}）` : ""}：\n${quote}${note.body ?? ""}`,
        };
      } catch (err) {
        return { ok: false, output: err instanceof Error ? err.message : "拆阅批注失败" };
      }
    },
  });
}
