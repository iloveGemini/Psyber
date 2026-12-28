import type { Clock } from "../../core/clock.ts";
import { ulid } from "../../core/ulid.ts";
import type {
  DrawerRequestCardRecord,
  ToolExecutionContext,
  ToolRegistry,
} from "../../tools/registry.ts";
import type { SpaceService } from "./service.ts";
import type { DrawerAccessDecision, DrawerAccessRequestRecord } from "./types.ts";

function emitDrawerRequestCard(ctx: ToolExecutionContext, req: DrawerAccessRequestRecord): void {
  const card: DrawerRequestCardRecord = {
    id: req.id,
    requester: req.requester,
    targetOwner: req.targetOwner,
    targetId: req.targetId,
    targetTitle: req.targetTitle,
    reason: req.reason,
    status: req.status,
    replyNote: req.replyNote,
    createdAt: req.createdAt,
    decidedAt: req.decidedAt ?? null,
    deskPath: req.deskPath ?? null,
  };
  if (!ctx.drawerRequests) ctx.drawerRequests = [];
  const idx = ctx.drawerRequests.findIndex((item) => item.id === card.id);
  if (idx >= 0) ctx.drawerRequests[idx] = card;
  else ctx.drawerRequests.push(card);
  ctx.onDrawerRequestCard?.({ ...card });
}

export interface RegisterSpaceToolsDeps {
  space: SpaceService;
  clock: Clock;
}

/**
 * 注册 Spec 09 双向对称抽屉查阅请求 Tier 3 工具：
 * - drawer_list_user：仅列出用户显式设 visible_title=true 的标题清单（绝不返回正文或隐身条目）
 * - drawer_request_access：向用户发起查阅请求（推送前端请求卡）
 * - drawer_respond_request：回应用户对 Psyber 抽屉发来的查阅请求（给看这一次 / 搬上书桌 / 婉拒）
 */
export function registerSpaceTools(
  registry: ToolRegistry,
  deps: RegisterSpaceToolsDeps,
): void {
  const { space, clock } = deps;

  registry.register({
    name: "drawer_list_user",
    tier: 3,
    security: "auto",
    description:
      "查看对方抽屉里显式允许露出标题的笔记清单（仅返回标题与 ID，绝不返回正文，也看不到对方藏在深处的私密笔记和私藏匣）。想看某篇需再调用 drawer_request_access 征求同意。",
    tags: ["drawer", "user", "private", "抽屉", "标题", "清单"],
    parameters: {
      type: "object",
      properties: {},
    },
    execute: async () => {
      const list = await space.listVisibleUserNotesForResident();
      if (list.length === 0) {
        return { ok: true, output: "对方抽屉里目前没有露出标题的笔记。" };
      }
      const lines = list.map((n) => {
        const status = n.pendingRequestId ? `（已发起查阅请求 ${n.pendingRequestId}，等待对方回应）` : "";
        return `- note_id=${n.id}｜《${n.title}》${status}`;
      });
      return { ok: true, output: lines.join("\n") };
    },
  });

  registry.register({
    name: "drawer_request_access",
    tier: 3,
    security: "auto",
    description:
      "向对方发起查阅请求，礼貌询问能不能看对方抽屉里某篇露了标题的笔记。对方可以选择给看这一次、搬上书桌永久共享，或先不给看。",
    tags: ["drawer", "request", "ask", "抽屉", "请求", "询问"],
    parameters: {
      type: "object",
      properties: {
        note_id: {
          type: "string",
          description: "必填：从 drawer_list_user 获取到的目标笔记 note_id",
        },
        reason: {
          type: "string",
          description: "可选：想看这篇的一句理由或附言",
        },
      },
      required: ["note_id"],
    },
    execute: async (args, ctx) => {
      const noteId = typeof args.note_id === "string" ? args.note_id.trim() : "";
      const reason = typeof args.reason === "string" ? args.reason.trim() : "";
      if (!noteId) {
        return { ok: false, output: "drawer_request_access 缺少 note_id。" };
      }
      try {
        const req = await space.createRequestByResident({ noteId, reason });
        ctx.onDrawerRequestUpdated?.(req as unknown as Record<string, unknown>);
        emitDrawerRequestCard(ctx, req);
        return {
          ok: true,
          output: `已向对方发出查阅请求（request_id=${req.id}），询问是否可以看《${req.targetTitle}》。结果会等对方决定后通知你。`,
        };
      } catch (err) {
        return {
          ok: false,
          output: err instanceof Error ? err.message : "发起查阅请求失败",
        };
      }
    },
  });

  registry.register({
    name: "drawer_respond_request",
    tier: 3,
    security: "guarded",
    description:
      "回应对方向你私密抽屉发来的查阅请求：approve_once（取出折成一次性分享卡给看这一次，原件留在 private/）、move_to_desk（移入共享书桌 desk/ 永久共享并直出书桌卡）或 decline（婉拒，不泄露正文）。",
    tags: ["drawer", "request", "respond", "share", "抽屉", "回应", "同意", "婉拒"],
    parameters: {
      type: "object",
      properties: {
        request_id: { type: "string", description: "必填：待处理查阅请求的 request_id" },
        decision: {
          type: "string",
          enum: ["approve_once", "move_to_desk", "decline"],
          description: "处理决定：approve_once（给看这一次）/ move_to_desk（搬上书桌）/ decline（先不给看）",
        },
        reply_note: {
          type: "string",
          description: "可选：随决定留给对方的一句简短附言",
        },
      },
      required: ["request_id", "decision"],
    },
    guard: async (args) => {
      const reqId = typeof args.request_id === "string" ? args.request_id.trim() : "";
      const decision = typeof args.decision === "string" ? args.decision.trim() : "";
      if (!reqId) return { ok: false, reason: "drawer_respond_request 缺少 request_id。" };
      if (decision !== "approve_once" && decision !== "move_to_desk" && decision !== "decline") {
        return { ok: false, reason: "decision 必须为 approve_once、move_to_desk 或 decline。" };
      }
      return { ok: true };
    },
    execute: async (args, ctx) => {
      const requestId = String(args.request_id ?? "").trim();
      const decision = String(args.decision ?? "").trim() as DrawerAccessDecision;
      const replyNote = typeof args.reply_note === "string" ? args.reply_note.trim() : "";
      try {
        const res = await space.decideRequestByResident({
          id: requestId,
          decision,
          replyNote,
        });
        ctx.onDrawerRequestUpdated?.(res.request as unknown as Record<string, unknown>);

        if (decision === "approve_once" && res.sharePayload) {
          const nowMs = clock.now();
          const shareItem = {
            id: ulid(nowMs),
            title: res.sharePayload.title.slice(0, 80),
            content: replyNote
              ? `${replyNote}\n\n---\n\n${res.sharePayload.content}`
              : res.sharePayload.content,
            ...(res.sharePayload.images && res.sharePayload.images.length > 0
              ? { images: res.sharePayload.images }
              : {}),
            createdAt: nowMs,
            fromPrivatePath: res.sharePayload.fromPrivatePath,
            requestId: res.request.id,
            oneTime: true,
          };
          ctx.shares ??= [];
          ctx.shares.push(shareItem);
          return {
            ok: true,
            output: `已同意查阅请求：从抽屉取出《${shareItem.title}》折成一次性分享卡递给对方（原件仍留在 private/${res.sharePayload.fromPrivatePath}）。`,
          };
        }

        if (decision === "move_to_desk" && res.deskCard && res.deskPath) {
          space.markDeskResidentUpdate(res.deskPath, "moved");
          ctx.deskCards ??= [];
          ctx.deskCards.push(res.deskCard);
          ctx.onDeskCard?.(res.deskCard);
          ctx.onDeskUpdated?.({ action: "moved", path: res.deskPath });
          ctx.onDrawerUpdated?.({ scope: "resident" });
          return {
            ok: true,
            output: `已同意并将《${res.deskCard.title}》移到共享书桌 desk/${res.deskPath}（永久共享，聊天流已生成书桌卡）。`,
          };
        }

        emitDrawerRequestCard(ctx, res.request);
        return {
          ok: true,
          output: `已婉拒对《${res.request.targetTitle}》的查阅请求（正文未泄露）。`,
        };
      } catch (err) {
        return {
          ok: false,
          output: err instanceof Error ? err.message : "处理查阅请求失败",
        };
      }
    },
  });
}
